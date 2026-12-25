/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a flat region that asks (`FrameFallback.ASKS` in cork): code over the space's one
 * run that goes on where a page lies off its home, the frame table telling its place. A loop for
 * each kind of access, its pointers at home, in a frame laid elsewhere, near the seams between
 * them and past the memory the run is made of; one frame goes elsewhere midway in half the
 * programs, others are put out and come back. Registers and memory are as interpreted, and no
 * region goes to the frame table.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { le, random } from '../../../../../cork/src/testing/frame-programs.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000;
const RAM = 2 ** 30;
const PORT = 0x1234;
const CODE = 0x20000;
const STACK = [0x700000, 0x720000];
const TABLE = 0x600000;
/** Four frames at home but the second, which lies where `SPARE` does. */
const NEAR = 0x200000;
const SPARE = 0x500000;
/** Past what the run is made of. */
const PAST = 0x60000000;
const TURNS = 1900;
const EVERY = 64;
/** The page the program may not reach, in the frame past the run. */
const CLOSED = 0x8000;

/** The accesses, each off esi or edi with a displacement (`at`), by what they do.
 * @type {Record<string, (at: (reg: number, past?: number) => number[],
 *     wide: number[]) => number[]>} */
const KINDS = {
    'reads of a register': at=>[0x8b, ...at(0), 0x33, ...at(3), 0x0f, 0xb7, ...at(2)],
    'stores': at=>[0x89, ...at(3), 0x88, ...at(0), 0x66, 0x89, ...at(0)],
    'a constant stored': at=>[0xc7, ...at(0), ...le(0x12345678), 0xc6, ...at(0), 7],
    'read, changed and written': at=>[0x01, ...at(0), 0xff, ...at(0), 0xc1, ...at(0), 3],
    'exchanged, locked and not': at=>[0x87, ...at(3), 0xf0, 0x0f, 0xc1, ...at(3), 0x0f, 0xb1,
        ...at(3)],
    'bits of memory': at=>[0x0f, 0xba, ...at(5), 9, 0x0f, 0xba, ...at(4), 30, 0x0f, 0xb0,
        ...at(3)],
    'pushed from, popped into': at=>[0xff, ...at(6), 0x8f, ...at(0)],
    'pushed from a group\'s memory': at=>[0x0f, 0x10, ...at(1), 0xff, ...at(6), 0x8f, ...at(0)],
    'SSE': at=>[0x0f, 0x10, ...at(1), 0x0f, 0x11, ...at(1), 0xf3, 0x0f, 0x6f, ...at(2), 0x66, 0x0f,
        0xd6, ...at(1), 0x0f, 0x16, ...at(1)],
    // No quadword: one loaded whole and left with is a double's from then on, in every mode.
    'x87': at=>[0xdb, ...at(0), 0xdb, ...at(3), 0xdf, ...at(0), 0xdf, ...at(3), 0xdb, ...at(5),
        0xdb, ...at(7)],
    'x87 state': at=>[0x9b, 0xd9, ...at(7), 0xd9, ...at(5)],
    // Two windows of one register, the later in the next frame at times.
    'windows apart': at=>[0x8b, ...at(0), 0x03, ...at(0, 0x9000), 0x89, ...at(3),
        0x89, ...at(0, 0x9000)],
    // One pointer in two registers, or two: a block entered past the copy looks at both.
    'a pointer copied, or not': (at, wide)=>{
        // mov edi, esi; mov eax, [esi+16]
        const copied = [...wide, 0x89, 0xf7, 0x8b, 0x46, 0x10];
        // test cl, 1; jnz past; and two reads and two stores off either
        return [0xf6, 0xc1, 1, 0x75, copied.length, ...copied,
            0x03, 0x46, 0x20, 0x03, 0x5f, 0x30, 0x89, 0x46, 0x40, 0x89, 0x5f, 0x50];
    },
    'a pointer copied, or not, read': (at, wide)=>{
        const copied = [...wide, 0x89, 0xf7, 0x8b, 0x46, 0x10];
        return [0xf6, 0xc1, 1, 0x75, copied.length, ...copied,
            0x03, 0x46, 0x20, 0x03, 0x5f, 0x30];
    },
    'windows apart, read': at=>[0x8b, ...at(0), 0x03, ...at(0, 0x9000), 0x33, ...at(3),
        0x03, ...at(3, 0x9000)],
    'groups': at=>[0x8b, ...at(0), 0x03, ...at(0), 0x89, ...at(0), 0x89, ...at(3), 0x03, ...at(0),
        0x8b, ...at(3), 0x01, ...at(3)],
};

/**
 * @param {string} kind @param {number} seed @param {32 | 64} bits
 * @returns {{ body: number[], table: number[][], moved: boolean, deeds: number[],
 *     held?: number, routine?: number[], at?: number }}
 */
function programOf(kind, seed, bits){
    const pick = random(seed);
    const wide = bits === 64 ? [0x48] : [];
    const at = (/** @type {number} */ reg, past = 0)=>
        [0x80 | reg << 3 | 6 + pick(2), ...le(past + pick(0x100))];
    // mov esi, [ebp+ecx*8]; mov edi, [ebp+ecx*8+0x4000]
    const body = [...wide, 0x8b, 0x74, 0xcd, 0x00, ...wide, 0x8b, 0xbc, 0xcd, ...le(0x4000),
        ...KINDS[kind](at, wide), ...KINDS[kind](at, wide)];
    // test cl, EVERY - 1; jnz past; push edx; push eax; mov edx, PORT; out dx, al; pop eax; pop edx
    body.push(0xf6, 0xc1, EVERY - 1, 0x75, 0x0a, 0x52, 0x50, 0xba, ...le(PORT), 0xee, 0x58, 0x5a);
    body.push(0xff, 0xc9, 0x0f, 0x85);
    body.push(...le(-(body.length + 4)), 0xf4);
    const pointer = ()=>{
        const from = [NEAR, NEAR + FRAME, NEAR + 2 * FRAME, PAST][pick(4)];
        // About a seam now and then, the access or its group over it.
        return pick(40) === 0 ? from + FRAME - pick(0x140) : from + 0x1000 + pick(0x6000);
    };
    const table = Array.from({ length: 2 }, ()=>Array.from({ length: TURNS + 1 }, pointer));
    return { body, table, moved: seed % 2 === 0,
        deeds: Array.from({ length: TURNS / EVERY + 1 | 0 }, ()=>pick(4)) };
}

/** @param {ReturnType<typeof programOf>} program @param {32 | 64} bits @param {object} cork */
async function run({ body, table, deeds, moved, held, routine, at }, bits, cork){
    const memory = await createMemory({ memory: { hot: RAM, window: 2 * RAM } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory, memorySize: RAM,
        ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 }, trapPort: PORT,
        entryVector: 0x7000, initialStack: STACK[1] - 0x100, stack: /** @type {any} */ (STACK),
        closedBelow: FRAME, pageFile: testPageFile(),
        cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 1, worker: false,
            clock: 'virtual', tableWait: 0, ...cork } });
    const data = [[NEAR, NEAR + 4 * FRAME], [PAST, PAST + 2 * FRAME]];
    for (const [from, to] of [[CODE, CODE + FRAME], STACK, [TABLE, TABLE + FRAME],
        [SPARE, SPARE + FRAME], ...data])
    {
        assert.ok(h.back(from, to));
    }
    /** The second near frame laid where `SPARE` lies, off its home. */
    const share = ()=>{
        const own = h.shareFrames(SPARE, FRAME);
        assert.ok(own !== null && h.shareFrames(NEAR + FRAME, FRAME, own) !== null);
    };
    moved || share();
    // A page closed beside those the program reaches, in the frame past the run.
    h.pageAccess(PAST + CLOSED, 0x1000, false);
    h.writePhysical(CODE, Uint8Array.from(body));
    table.forEach((column, k)=>h.writePhysical(TABLE + k * 0x4000,
        new Uint8Array(BigUint64Array.from(column, BigInt).buffer)));
    for (const [from, to] of data)
    {
        h.writePhysical(from, Uint8Array.from({ length: to - from }, (_, i)=>i * 7 + (i >> 8)));
    }
    routine !== undefined && h.writePhysical(at, Uint8Array.from(routine));
    let traps = 0;
    /** The held page as another thread began to read it. @type {string | null} */
    let reading = null;
    const heldNow = ()=>Buffer.from(h.readPhysical(PAST + 0x1000, 0x1000)).toString('base64');
    h.onHeldPage(()=>{
        waited.push(heldNow() === reading);
        reading = null;
        h.holdPages(PAST + 0x1000, 0x1000, false);
        return true;
    });
    /** @type {boolean[]} */
    const waited = [];
    h.onTrap(()=>{
        if (held !== undefined && reading === null && traps >= held)
        {
            assert.ok(h.holdPages(PAST + 0x1000, 0x1000, true));
            reading = heldNow();
        }
        const deed = deeds[traps++];
        traps === 6 && moved && share();
        if (deed === 1)
        {
            // Given anew, on whatever page is free.
            h.unback(PAST, PAST + FRAME);
            assert.ok(h.back(PAST, PAST + FRAME));
        }
        // Put out, to come back where they may.
        deed === 2 && h.frames().evictNow(PAST, FRAME);
        deed === 3 && h.frames().evictNow(NEAR, FRAME);
    });
    for (const [name, value] of Object.entries({ eax: 0x11223344, ebx: 0x55667788, ecx: TURNS,
        edx: 0x99aabbcc, ebp: TABLE, eip: CODE }))
    {
        h.writeReg32(/** @type {'eax'} */ (name), value);
    }
    /** @type {any} */
    let fault = null;
    h.onFault((/** @type {any} */ { eip, address })=>{
        fault = { eip, address };
        return true;
    });
    for (let slices = 0; slices < 8000 && !h.halted(); slices++)
    {
        h.runSlice(1000);
        await h.cork().translatePending();
    }
    assert.ok(h.halted(), 'ended');
    const { asking, tabled, runMisses, framesMapped, translatedShare, regions }
        = h.corkDiagnostics();
    const left = { fault, traps,
        registers: ['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di'].map(name=>(bits === 64
            ? h.readReg64(/** @type {'rax'} */ (`r${name}`)).toString(16)
            : (h.readReg32(/** @type {'eax'} */ (`e${name}`)) >>> 0).toString(16))),
        xmm: [1, 2].map(k=>[...h.readXmm(k)]),
        memory: [...data, [SPARE, SPARE + FRAME]].map(([from, to])=>
            Buffer.from(h.readPhysical(from, to - from)).toString('base64')) };
    memory.close();
    return { left, asks: asking > 0, tabled, runMisses, framesMapped, translatedShare, regions,
        waited };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const checkReads of [undefined, true])
    {
        test(`a page off its home is found and the region goes on: ${bits} bits${
            checkReads ? ', reads tested' : ''}`, { timeout: 600_000 }, async()=>{
            for (const kind of Object.keys(KINDS))
            {
                for (let seed = 1; seed <= 4; seed++)
                {
                    const program = programOf(kind, seed, bits);
                    const wanted = await run(program, bits,
                        { translate: false, wasmInterpreter: false });
                    const met = await run(program, bits, { checkReads });
                    const where = `${kind}, seed ${seed}: ${JSON.stringify({ ...met, left: 0 })}`;
                    assert.deepEqual(met.left, wanted.left, where);
                    assert.deepEqual([met.asks, met.tabled, met.framesMapped], [true, 0, false],
                        where);
                    // Left for a frame put out, and before it asks: not turn after turn.
                    assert.ok(met.runMisses < 120 && met.translatedShare > 0.5, where);
                }
            }
        });
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a loop whose page is always away is made again once, and asks: ${bits} bits`, async()=>{
        const program = programOf('groups', 1, bits);
        program.table = program.table.map(column=>column.map((_, k)=>PAST + 0x1000 + 8 * k));
        program.deeds.fill(0);
        const { left } = await run(program, bits, { translate: false, wasmInterpreter: false });
        const met = await run(program, bits, {});
        assert.deepEqual(met.left, left);
        assert.deepEqual([met.asks, met.tabled], [true, 0]);
        // One entered in the middle of a block, after a leave, may stand beside it.
        assert.ok(met.regions <= 2 && met.runMisses < 20, `${met.regions} ${met.runMisses}`);
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a store the region asks for waits while its page is held: ${bits} bits`, async()=>{
        for (const kind of ['stores', 'groups'])
        {
            const program = programOf(kind, 1, bits);
            program.table = program.table.map(column=>column.map((_, k)=>PAST + 0x1000 + 2 * k));
            program.deeds.fill(0);
            const { left } = await run(program, bits, { translate: false, wasmInterpreter: false });
            // From the seventh trap on, by when the region asks.
            const met = await run({ ...program, held: 6 }, bits, {});
            assert.deepEqual(met.left, left, kind);
            assert.ok(met.asks && met.waited.length > 3 && met.waited.every(Boolean),
                `${kind}: ${met.asks} ${met.waited}`);
        }
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`frames put out, time after time, send no region to the table: ${bits} bits`, async()=>{
        for (const kind of ['stores', 'groups'])
        {
            const program = programOf(kind, 1, bits);
            program.table = program.table.map(column=>column.map((_, k)=>PAST + 0x1000 + 2 * k));
            program.deeds.fill(2);
            const { left } = await run(program, bits, { translate: false, wasmInterpreter: false });
            const met = await run(program, bits, {});
            assert.deepEqual(met.left, left, kind);
            assert.deepEqual([met.asks, met.tabled], [true, 0], kind);
        }
    });

    test(`a closed page is no more read past the run than in it: ${bits} bits`, async()=>{
        for (const kind of ['reads of a register', 'windows apart, read'])
        {
            const program = programOf(kind, 1, bits);
            // Counted down: the last turns' pointers reach the page.
            program.table = program.table.map(column=>column.map((_, k)=>
                PAST + (k < 40 ? CLOSED + 0x100 : 0x1000 + 2 * k)));
            program.deeds.fill(0);
            const { left } = await run(program, bits, { translate: false, wasmInterpreter: false });
            const met = await run(program, bits, {});
            assert.ok(left.fault !== null && met.asks, kind);
            assert.deepEqual(met.left, left, kind);
        }
    });

    test(`code off its home that a group's stores write runs as written: ${bits} bits`, async()=>{
        const program = programOf('stores', 1, bits);
        const load = program.body.slice(0, bits === 64 ? 13 : 11);
        // mov [esi+2], ecx; mov [esi+0x40], ebx; call esi; dec ecx; jnz; hlt
        const body = [...load, 0x89, 0x4e, 2, 0x89, 0x5e, 0x40, 0xff, 0xd6, 0xff, 0xc9, 0x0f, 0x85];
        body.push(...le(-(body.length + 4)), 0xf4);
        const at = PAST + 0x2000;
        const table = program.table.map(column=>column.map(()=>at));
        // add ebx, 0; ret
        const written = { ...program, body, table, routine: [0x81, 0xc3, 0, 0, 0, 0, 0xc3], at };
        const { left } = await run(written, bits, { translate: false, wasmInterpreter: false });
        const met = await run(written, bits, {});
        assert.deepEqual(met.left, left);
        assert.ok(met.asks, 'asked');
    });
}
