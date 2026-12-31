/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A long-mode switch whose table base is set before the loop it dispatches in, as Clang
 * hoists `lea r13, [rip + table]` out of an interpreter's loop: a region entered in the loop
 * does not see the `lea`, and without the base its jump is no switch, every case a region
 * of its own reached through the hash (cork-bench's x64 vm, 267 million transfers). The
 * runtime gives a region formed for the first time the register's value (`baseOf`), and its
 * record keeps it (`Region.bases`), so forming it again finds the same table.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MODE_64 } from './decode/decoder.js';
import { formRegion } from './region.js';
import { formedWith } from './region-told.js';
import { regionModule } from './region-module.js';
import { relinkBatch } from './runtime/emit-built.js';
import { relinkJob } from './runtime/relink-job.js';
import { ownLayout } from './runtime/layout.js';
import { createCorkHost } from '../../core/src/layers/cpu/internal/cork-host.js';
import { random } from './testing/sequences.js';
import { testAccount } from '../../core/src/layers/cpu/testing.fixture.js';
import * as engine from './index.js';
import { resultsOf } from './testing/batch-results.fixture.js';

const BASE = 0x401000;
/** The loop's head: the region a hot jump forms. */
const LOOP = 0x401014;
const TABLE = 0x401048;
const DATA = 0x500000;
const TURNS = 20000;
const ENTRY_VECTOR = 0x7000;

/** @param {number} value */
const le = value=>[value & 0xff, value >> 8 & 0xff, value >> 16 & 0xff, value >>> 24];

// lea r13, [rip + TABLE]; mov edi, DATA; xor eax, eax; mov r8d, TURNS
// LOOP: movzx ecx, byte [rdi]; cmp rcx, 2; ja DEFAULT
//       movsxd rcx, dword [r13 + rcx*4]; add rcx, r13; jmp rcx
// C0: add eax, 1; jmp NEXT / C1: add eax, 3; jmp NEXT / C2: shl eax, 1; jmp NEXT
// NEXT: inc rdi; dec r8d; jnz LOOP; hlt / DEFAULT: hlt / TABLE: C0, C1, C2 from TABLE
const CODE = [
    0x4c, 0x8d, 0x2d, ...le(TABLE - (BASE + 7)), 0xbf, ...le(DATA), 0x31, 0xc0,
    0x41, 0xb8, ...le(TURNS),
    0x0f, 0xb6, 0x0f, 0x48, 0x83, 0xf9, 0x02, 0x0f, 0x87, ...le(0x25),
    0x49, 0x63, 0x4c, 0x8d, 0x00, 0x4c, 0x01, 0xe9, 0xff, 0xe1,
    0x83, 0xc0, 0x01, 0xeb, 0x09, 0x83, 0xc0, 0x03, 0xeb, 0x04, 0xd1, 0xe0, 0xeb, 0x00,
    0x48, 0xff, 0xc7, 0x41, 0xff, 0xc8, 0x0f, 0x85, ...le(-0x31), 0xf4, 0xf4, 0x90,
    ...[0x40102b, 0x401030, 0x401035].flatMap(at=>le(at - TABLE)),
];

/** @param {number} address */
const read = address=>CODE[address - BASE] ?? 0;
/** The dispatch's jump, `jmp rcx`, as forming read it.
 * @param {import('./region.js').Region} region */
const dispatch = region=>region.blocks.find(block=>block.exit.kind === 'indirect')?.exit;

test('a switch whose base was set before the region is read through the base it is given,'
    + ' and formed again from its record the same', ()=>{
    const blind = formRegion(read, LOOP, { mode: MODE_64 });
    assert.equal(dispatch(blind)?.table, undefined, 'no table without the lea or a base');
    const based = formRegion(read, LOOP, { mode: MODE_64,
        baseOf: reg=>(reg === 13 ? TABLE : null) });
    assert.equal(dispatch(based)?.table?.entries.length, 3, 'the switch read through the base');
    assert.deepEqual(based.bases, [[13, TABLE]]);
    const again = formRegion(read, LOOP, { mode: MODE_64, ...formedWith({ bases: based.bases }) });
    assert.equal(again.hash, based.hash);
});

/**
 * The region of the loop where the switch's register holds `held` and `words` lie there.
 * @param {number} held @param {number[]} words
 */
const guessing = (held, words)=>formRegion(address=>(address >= held && address < held + 12
    ? le(words[address - held >> 2])[address - held & 3] : read(address)), LOOP,
{ mode: MODE_64, baseOf: ()=>held });

test('a register that holds something else as the region is formed is no switch\'s base', ()=>{
    const near = BASE + 0x800;
    const cases = [0x40102b, 0x401030, 0x401035];
    assert.equal(dispatch(guessing(near, cases.map(at=>at - near)))?.table?.entries.length, 3,
        'a table there is read');
    for (const [name, held, words] of /** @type {[string, number, number[]][]} */ ([
        ['zeros of a stack', 0x81fd808, [0, 0, 0]],
        ['zeros near the jump', near, [0, 0, 0]],
        ['small numbers near the jump', near, [1, 7, 11]],
        ['text near the jump', near, [0x6c6c6548, 0x6f77206f, 0x21646c72]],
        ['one case of three past the reach', near, [...cases.slice(1), BASE + 0x200000]
            .map(at=>at - near)]]))
    {
        const region = guessing(held, words);
        assert.equal(dispatch(region)?.table, undefined, name);
        assert.ok(region.blocks.every(block=>block.start < BASE + CODE.length), name);
    }
    // Known from the code itself, the cases may lie as far as they do.
    const far = [...CODE.slice(0, -1), 0x01];
    const known = formRegion(address=>far[address - BASE] ?? 0xf4, BASE, { mode: MODE_64 });
    assert.equal(dispatch(known)?.table?.entries[2], 0x2401035);
});

/** The third case moved out of the loop's code: shl eax, 1; jmp NEXT. */
const FAR_CASE = 0x700000;

/**
 * Runs the loop to its end, its third case at `third`.
 * @param {number} third
 */
async function ran(third){
    const host = open({ countTransfers: true });
    host.writePhysical(FAR_CASE,
        Uint8Array.from([0xd1, 0xe0, 0xe9, ...le(0x401039 - FAR_CASE - 7)]));
    await toItsEnd(host, [...CODE.slice(0, -4), ...le(third - TABLE)],
        Array.from({ length: TURNS }, (_, i)=>i * 7 % 3));
    const { transfers = -1 } = host.cork().diagnostics();
    return { transfers, rax: host.readReg64('rax') };
}

/** A program's registers and data at its end.
 * @param {number[]} code @param {number[]} data @param {object} cork */
async function finished(code, data, cork){
    const host = open(cork);
    await toItsEnd(host, code, data);
    const { regions = 0 } = host.cork().diagnostics();
    assert.equal(regions > 0, !('translate' in cork), `${regions} regions`);
    return { data: [...host.readPhysical(DATA, data.length)],
        regs: ['rax', 'rcx', 'rdx', 'rdi', 'r8'].map(name=>host.readReg64(name)) };
}

/** @param {object} cork */
const open = cork=>createCorkHost({ memoryBudget: testAccount(), engine, memorySize: 16 << 20,
    trapPort: 0xb077, entryVector: ENTRY_VECTOR, initialStack: 0x800000, bits: 64,
    cork: { sliceMs: Infinity, hotThreshold: 32, ...cork } });

/** @param {any} host @param {number[]} code @param {number[]} data */
async function toItsEnd(host, code, data){
    host.writePhysical(BASE, Uint8Array.from(code));
    host.writePhysical(DATA, Uint8Array.from(data));
    const vector = new Uint8Array(4);
    new DataView(vector.buffer).setUint32(0, BASE, true);
    host.writePhysical(ENTRY_VECTOR, vector);
    host.runSlice(100_000);
    while (!host.halted())
    {
        await host.cork().translatePending();
        host.runSlice(100_000);
    }
}

/** What the loop leaves in rax: its cases, in the data's order. */
const RESULT = BigInt(Array.from({ length: TURNS }, (_, i)=>i * 7 % 3).reduce((sum, which)=>
    (which === 0 ? sum + 1 : which === 1 ? sum + 3 : sum << 1) >>> 0, 0));

test('a loop dispatching through such a switch runs as one region, not a transfer a case',
    async()=>{
        const { transfers, rax } = await ran(0x401035);
        assert.equal(rax, RESULT);
        assert.ok(transfers >= 0 && transfers < TURNS / 10,
            `${transfers} transfers between regions over ${TURNS} turns`);
    });

test('a switch with a case past the reach goes where the program says, by transfers', async()=>{
    const { transfers, rax } = await ran(FAR_CASE);
    assert.equal(rax, RESULT);
    assert.ok(transfers > TURNS / 2, `${transfers} transfers: the table was not read`);
});

test('a case is picked by the index as the load used it, whichever register the target takes',
    ()=>{
        const { wasm } = regionModule({ code: CODE, at: BASE, bits: 64 });
        // br_table of three cases in the entries' order and the way out past them.
        const picks = Buffer.from(wasm).indexOf(Uint8Array.of(0x0e, 3, 0, 1, 2, 3));
        assert.ok(picks > 0, 'no br_table over the cases');
    });

const TURNED = 4000;
/**
 * A loop of `seed`: an index of four drawn at each turn, the target loaded over it or beside
 * it, cases that add a constant of theirs and some that write an entry of the table anew, to
 * another case or to one no entry named as the region was formed.
 * @param {number} seed
 */
function rewriting(seed){
    const draw = random(seed);
    const pick = (/** @type {number} */ n)=>Math.floor(draw() * n);
    const over = seed % 2 === 0;
    const loop = [
        0x69, 0xff, ...le(0x41c64e6d), 0x81, 0xc7, ...le(12345), // imul edi, edi, a; add edi, c
        0x89, 0xf9, 0xc1, 0xe9, 0x10, 0x83, 0xe1, 0x03, // mov ecx, edi; shr ecx, 16; and ecx, 3
        // movsxd r, [r13 + rcx*4]; add r, r13; jmp r
        ...over ? [0x49, 0x63, 0x4c, 0x8d, 0x00, 0x4c, 0x01, 0xe9, 0xff, 0xe1]
            : [0x49, 0x63, 0x54, 0x8d, 0x00, 0x4c, 0x01, 0xea, 0xff, 0xe2],
    ];
    const start = [0x4c, 0x8d, 0x2d, ...le(DATA - (BASE + 7)), 0xbf, ...le(pick(2 ** 31)),
        0x31, 0xc0, 0x41, 0xb8, ...le(TURNED)];
    // Each of five cases as long as the others: add eax, k; mov dword [r13 + n], to; jmp NEXT.
    const CASE = 18;
    const caseAt = (/** @type {number} */ k)=>BASE + start.length + loop.length + k * CASE;
    const code = [...start, ...loop];
    for (let k = 0; k < 5; k++)
    {
        code.push(0x05, ...le(pick(2 ** 31)));
        code.push(...pick(2) === 0
            ? [0x41, 0xc7, 0x45, pick(4) * 4, ...le(caseAt(pick(5)) - DATA)]
            : [0x0f, 0x1f, 0x84, 0x00, 0, 0, 0, 0]);
        code.push(0xe9, ...le((4 - k) * CASE));
    }
    code.push(0x41, 0xff, 0xc8);                                //  NEXT: dec r8d; jnz LOOP; hlt
    code.push(0x0f, 0x85, ...le(start.length - code.length - 6), 0xf4);
    return { code, table: [0, 1, 2, 3].flatMap(k=>le(caseAt(k) - DATA)) };
}

test('a table written while its switch runs sends the jump where it says', async()=>{
    for (let seed = 1; seed <= 24; seed++)
    {
        const { code, table } = rewriting(seed);
        const [translated, model] = await Promise.all([{}, { translate: false }]
            .map(cork=>finished(code, table, cork)));
        assert.deepEqual(translated, model, `seed ${seed}`);
    }
});

test('a running switch retains its table base in the job sent to the relinker', ()=>{
    const region = formRegion(read, LOOP, { mode: MODE_64, baseOf: r=>(r === 13 ? TABLE : null) });
    const first = relinkJob(region, { entryTop: 0 }, {});
    const record = { ...region, entryTop: 0 };
    const again = relinkJob(record, record, {});
    assert.deepEqual(again, first);
    assert.deepEqual(again.bases, [[13, TABLE]]);
    const page = new Uint8Array(4096);
    page.set(CODE);
    const layout = ownLayout({ ramSize: 16 << 20, bits: 64 });
    const form = { mode: MODE_64, maxBlocks: 128, maxBytes: 8192 };
    const batch = relinkBatch({ jobs: [again], form, pages: [[BASE >>> 12, page]] },
        layout, { simd: true, tailCalls: true });
    assert.equal(resultsOf(batch)[0].ok, true);
});
