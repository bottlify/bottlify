/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Seeded programs of memory accesses in every mode translated code runs in: over the space's one
 * run and by the frame table, its reads tested and not, and passing from one to the other as the
 * program runs - at its first fault on a closed page, as a frame of it is laid elsewhere, and a
 * region at a time, to the table and back.
 * Each leaves what the interpreter leaves. At 64 bits the data lies below 4 GiB and past it, the
 * low halves of its addresses the same, and the code on either side.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { createCorkHost } from './cork-host.js';
import { testAccount } from '../testing.fixture.js';

const FRAME = 0x10000;
const PORT = 0x1234;
const RAM = 2 ** 30;
const STACK = 0x700000;
const TABLE = 0x600000;
const SECOND = 0x4000;
const NEAR = 0x200000;
const SPARE = 0x500000;
const AREA = 2 * FRAME;
const TURNS = 400;
/** A trap each so many turns, and the one at which a mode passes to another. */
const EVERY = 32, PASSES = 5;

const LAYOUTS = {
    '32 bits': { bits: 32, code: 0x20000, far: 0x60000000 },
    '64 bits, code below 4 GiB': { bits: 64, code: 0x20000, far: 2 ** 32 + NEAR },
    '64 bits, code past 4 GiB': { bits: 64, code: 0x140001000, far: 2 ** 32 + NEAR },
};
/** @type {Record<string, { cork: Record<string, unknown>, passes?: ('faulted' | 'moved')[] }>} */
const MODES = {
    'over the run': { cork: {} },
    'over the run, reads tested': { cork: { checkReads: true } },
    'by the table': { cork: { flatSpace: false } },
    'by the table, reads tested': { cork: { flatSpace: false, checkReads: true } },
    'reads tested from a fault on': { cork: {}, passes: ['faulted'] },
    'by the table from a frame laid elsewhere on': { cork: {}, passes: ['moved'] },
    'to the table and back': { cork: { asks: false, tableAfter: 1, tableWait: 500 } },
    'to the table and back, both on the way': { passes: ['faulted', 'moved'],
        cork: { asks: false, tableAfter: 1, tableWait: 300 } },
    'both, one after the other': { cork: {}, passes: ['faulted', 'moved'] },
};

const le = (/** @type {number} */ value)=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff,
    value >>> 24];
const quad = (/** @type {number} */ value)=>[...le(value % 2 ** 32),
    ...le(Math.floor(value / 2 ** 32))];

/** @typedef {typeof LAYOUTS[keyof typeof LAYOUTS]} Layout */

/**
 * A loop over a table of pointers, near and far, and accesses off them and at places of the
 * code's own.
 * @param {number} seed @param {Layout} layout @returns {{ body: number[], table: number[][] }}
 */
function programOf(seed, { bits, code, far }){
    const next = random(seed);
    const pick = (/** @type {number} */ of)=>Math.floor(next() * of);
    const long = bits === 64;
    const wide = long ? [0x48] : [];
    /** An operand off esi or edi. @param {number} reg */
    const at = reg=>[0x80 | reg << 3 | 6 + pick(2), ...le(pick(0x200))];
    /** One the code fixes, below 4 GiB. @param {number} reg */
    const fixed = reg=>[...long ? [4 | reg << 3, 0x25] : [5 | reg << 3],
        ...le(NEAR + pick(0x1000))];
    const mem = (/** @type {number} */ reg)=>(pick(5) === 0 ? fixed(reg) : at(reg));
    const some = (/** @type {number[][]} */ of)=>of[pick(of.length)];
    /** @type {(() => number[])[]} */
    const forms = [
        ()=>[0x8b, ...mem(0)], ()=>[0x33, ...mem(3)], ()=>[0x89, ...mem(3)],
        ()=>[0x01, ...mem(0)], ()=>[0x03, ...mem(2)], ()=>[0xff, ...mem(0)],
        ()=>[0x8a, ...mem(0)], ()=>[0x88, ...mem(3)], ()=>[0x66, 0x89, ...mem(0)],
        ()=>[0x0f, 0xb7, ...mem(0)], ()=>[0x0f, 0xbe, ...mem(2)], ()=>[0x87, ...mem(3)],
        ()=>[0xc7, ...mem(0), ...le(pick(2 ** 31))], ()=>[0xc6, ...mem(0), pick(256)],
        ()=>[0xf0, 0x0f, 0xc1, ...mem(3)], ()=>[0x0f, 0xb1, ...mem(3)],
        ()=>[0x0f, 0xc3, ...mem(0)],                                      // movnti
        ()=>[0x0f, 0x10, ...mem(1)], ()=>[0x0f, 0x11, ...mem(1)],         // movups
        ()=>[0xf3, 0x0f, 0x6f, ...mem(2)], ()=>[0xf3, 0x0f, 0x7f, ...mem(2)],
        ()=>[0xf3, 0x0f, 0x7e, ...mem(1)], ()=>[0x66, 0x0f, 0xd6, ...mem(1)],
        ()=>[0x66, 0x0f, 0x6e, ...mem(1)], ()=>[0x66, 0x0f, 0x7e, ...mem(1)],
        ()=>[0x0f, 0x16, ...mem(1)], ()=>[0x0f, 0x17, ...mem(1)],         // movhps
        ()=>[0xdf, ...mem(5), 0xdf, ...mem(7)],                           // fild, fistp quadword
        ()=>[0xff, ...mem(6), 0x8f, ...mem(0)],                           // push m; pop m
        ()=>[0x50, 0x53, 0x58, 0x5b],
        // push ecx; mov ecx, n; rep movs or stos; pop ecx; the pointers moved on by it
        ()=>[0x51, 0xb9, ...le(1 + pick(40)), 0xf3, ...some([[0xa4], [0xa5], [0xaa], [0xab],
            ...long ? [[0x48, 0xa5], [0x48, 0xab]] : []]), 0x59],
        ()=>some([[0xa4], [0xa5], [0xaa], [0xab], [0xac], [0xad]]),
        // mov al, eax or, at 64 bits, rax and an offset of its own, both ways, on either side
        ()=>[...long && pick(3) === 0 ? [0x48] : [], 0xa0 + pick(4),
            ...long ? quad((pick(2) === 0 ? NEAR : far) + pick(0x1000)) : le(NEAR + pick(0x1000))],
        ...long ? [()=>[0x48, 0x8b, ...mem(0)], ()=>[0x48, 0x89, ...mem(3)],
            ()=>[0x48, 0x01, ...mem(3)]] : [],
    ];
    // mov esi, [ebp+ecx*8]; mov edi, [ebp+ecx*8+SECOND]
    const body = [...wide, 0x8b, 0x74, 0xcd, 0x00, ...wide, 0x8b, 0xbc, 0xcd, ...le(SECOND)];
    for (let count = 4 + pick(8); count > 0; count--)
    {
        body.push(...forms[pick(forms.length)]());
        if (long && pick(3) === 0)
        {
            // One off rip: mov eax; mov [], ebx; add [], eax; movups, both ways; mov rax.
            const op = some([[0x8b, 0x05], [0x89, 0x1d], [0x01, 0x05], [0x0f, 0x10, 0x0d],
                [0x0f, 0x11, 0x0d], [0x48, 0x8b, 0x05]]);
            const to = (code > 2 ** 32 ? far : NEAR) + pick(0x1000);
            body.push(...op, ...le(to - (code + body.length + op.length + 4) | 0));
        }
    }
    // test cl, EVERY - 1; jnz past; push edx; push eax; mov edx, PORT; out dx, al; pop eax; pop edx
    body.push(0xf6, 0xc1, EVERY - 1, 0x75, 0x0a, 0x52, 0x50, 0xba, ...le(PORT), 0xee, 0x58, 0x5a);
    // dec ecx; jnz loop
    body.push(0xff, 0xc9, 0x0f, 0x85);
    body.push(...le(-(body.length + 4)));
    // The pages of one of them in some programs alone, so a region may stay over the run.
    const sides = [[0], [0, 0, 0, 1], [0, 1], [1]][seed % 4];
    const pointer = ()=>[NEAR, far][sides[pick(sides.length)]]
        + (pick(4) === 0 ? FRAME - 0x300 - pick(0x80) : 0x1000 + pick(0x6000));
    return { body: [...body, 0xf4], table: Array.from({ length: 2 }, ()=>
        Array.from({ length: TURNS + 1 }, pointer)) };
}

/**
 * @param {ReturnType<typeof programOf>} program @param {Layout} layout
 * @param {{ cork: Record<string, unknown>, passes?: ('faulted' | 'moved')[] }} mode
 */
async function run({ body, table }, { bits, code, far }, { cork, passes = [] }){
    const memory = await createMemory({ memory: { hot: RAM, window: 2 * RAM } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory, memorySize: RAM,
        ...bits === 64 ? { bits: 64, space: 2 ** 33 } : { space: 2 ** 31 },
        ...code > 2 ** 32 ? { codeBase: 2 ** 32 } : {}, trapPort: PORT, entryVector: 0x7000,
        initialStack: STACK + FRAME, stack: [STACK, STACK + 2 * FRAME], closedBelow: FRAME,
        cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 1, worker: false,
            clock: 'virtual', ...cork } });
    for (const [at, length] of [[code - code % FRAME, FRAME], [STACK, 2 * FRAME], [TABLE, FRAME],
        [NEAR, AREA], [far, AREA], [SPARE, 2 * FRAME]])
    {
        assert.ok(h.back(at, at + length));
    }
    h.writePhysical(code, Uint8Array.from(body));
    table.forEach((column, k)=>h.writePhysical(TABLE + k * SECOND,
        new Uint8Array(BigUint64Array.from(column, BigInt).buffer)));
    for (const [at, first] of [[NEAR, 0], [far, 101]])
    {
        h.writePhysical(at, Uint8Array.from({ length: AREA }, (_, i)=>i * 7 + (i >> 8) + first));
    }
    let traps = 0;
    /** @type {string[]} */
    const passed = [];
    h.onTrap(()=>{
        const pass = passes[(traps++ - PASSES) / 2];
        if (pass === 'faulted')
        {
            h.cork().readsFaulted();
        }
        else if (pass === 'moved')
        {
            // A frame laid where another lies, and not shut to flat code: the run is left.
            const own = h.shareFrames(SPARE, FRAME);
            assert.ok(own !== null && h.shareFrames(SPARE + FRAME, FRAME, own) !== null);
            const frame = (SPARE + FRAME) / FRAME;
            h.cork().pages.clearRange(frame * FRAME, FRAME, 0xff);
            h.cork().framesWritten(frame, frame + 1);
        }
        pass && passed.push(pass);
    });
    for (const [name, value] of Object.entries({ eax: 0x11223344, ebx: 0x55667788, ecx: TURNS,
        edx: 0x99aabbcc, esp: STACK + FRAME, ebp: TABLE }))
    {
        h.writeReg32(/** @type {'eax'} */ (name), value);
    }
    bits === 64 ? h.writeReg64('rip', BigInt(code)) : h.writeReg32('eip', code);
    for (let slices = 0; slices < 4000 && !h.halted(); slices++)
    {
        h.runSlice(1000);
        await h.cork().translatePending();
    }
    assert.ok(h.halted() && h.fault() === null, 'ended');
    assert.deepEqual(passed, passes);
    const { translatedShare, framesMapped, flatAgain } = h.corkDiagnostics();
    const left = { traps,
        registers: ['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di'].map(name=>(bits === 64
            ? h.readReg64(/** @type {'rax'} */ (`r${name}`)).toString(16)
            : (h.readReg32(/** @type {'eax'} */ (`e${name}`)) >>> 0).toString(16))),
        xmm: [1, 2].map(k=>[...h.readXmm(k)]),
        memory: [NEAR, far].map(at=>Buffer.from(h.readPhysical(at, AREA)).toString('base64')) };
    memory.close();
    return { left, translatedShare, framesMapped, flatAgain };
}

for (const [where, layout] of Object.entries(LAYOUTS))
{
    test(`a program cannot tell the mode its accesses are translated in, nor that it changes: ${
        where}`, { timeout: 600_000 }, async()=>{
        /** @type {Record<string, number>} */
        const shares = {};
        /** How often a region was tried flat again. @type {Record<string, number>} */
        const back = {};
        /** @type {string[]} */
        const wrong = [];
        const SEEDS = 24;
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            const program = programOf(seed, layout);
            const wanted = await run(program, layout,
                { cork: { translate: false, wasmInterpreter: false } });
            for (const [name, mode] of Object.entries(MODES))
            {
                const { left, translatedShare, framesMapped, flatAgain } = await run(program,
                    layout, mode);
                back[name] = (back[name] ?? 0) + flatAgain;
                shares[name] = (shares[name] ?? 0) + translatedShare / SEEDS;
                assert.equal(framesMapped, mode.cork.flatSpace === false
                    || mode.passes?.includes('moved') === true, `${name}: the mode it is of`);
                try
                {
                    assert.deepEqual(left, wanted.left);
                }
                catch {
                    wrong.push(`seed ${seed}, ${name}: ${
                        Buffer.from(program.body).toString('hex')}`);
                }
            }
        }
        assert.deepEqual(wrong, []);
        Object.entries(shares).forEach(([name, share])=>
            assert.ok(share > 0.2, `${name}: ${share} translated`));
        assert.deepEqual(Object.keys(back).filter(name=>back[name] > 4),
            Object.keys(MODES).filter(name=>MODES[name].cork.tableWait), JSON.stringify(back));
    });
}
