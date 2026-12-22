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
import { formRegion, formedWith } from './region.js';
import { relinkBatch, relinkJob } from './runtime/emit-built.js';
import { ownLayout } from './runtime/layout.js';
import { createCorkHost } from '../../core/src/layers/cpu/internal/cork-host.js';
import { testAccount } from '../../core/src/layers/cpu/testing.fixture.js';
import * as engine from './index.js';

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
    const host = createCorkHost({ memoryBudget: testAccount(), engine, memorySize: 16 << 20,
        trapPort: 0xb077, entryVector: ENTRY_VECTOR, initialStack: 0x800000, bits: 64,
        cork: { countTransfers: true, sliceMs: Infinity } });
    host.writePhysical(BASE, Uint8Array.from([...CODE.slice(0, -4), ...le(third - TABLE)]));
    host.writePhysical(FAR_CASE,
        Uint8Array.from([0xd1, 0xe0, 0xe9, ...le(0x401039 - FAR_CASE - 7)]));
    host.writePhysical(DATA, Uint8Array.from({ length: TURNS }, (_, i)=>i * 7 % 3));
    const vector = new Uint8Array(4);
    new DataView(vector.buffer).setUint32(0, BASE, true);
    host.writePhysical(ENTRY_VECTOR, vector);
    host.runSlice(100_000);
    while (!host.halted())
    {
        await host.cork().translatePending();
        host.runSlice(100_000);
    }
    const { transfers = -1 } = host.cork().diagnostics();
    return { transfers, rax: host.readReg64('rax') };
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
    assert.equal(batch.results[0].ok, true);
});
