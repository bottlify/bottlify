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
 *
 * So on the process's own executor, and on two of it, a program each: the mode is one for the
 * process, and passes by either's call as the other is in its loop.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { createCorkHost } from './cork-host.js';
import { createBell, createRemoteExecutor } from './executor.js';
import { testAccount, testAccountCalls } from '../testing.fixture.js';

const FRAME = 0x10000;
const PORT = 0x1234;
const RAM = 2 ** 30;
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
    'to the table and back': { cork: { tableAfter: 1, tableWait: 500 } },
    'to the table and back, both on the way': { cork: { tableAfter: 1, tableWait: 300 },
        passes: ['faulted', 'moved'] },
    'both, one after the other': { cork: {}, passes: ['faulted', 'moved'] },
};

const le = (/** @type {number} */ value)=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff,
    value >>> 24];
const quad = (/** @type {number} */ value)=>[...le(value % 2 ** 32),
    ...le(Math.floor(value / 2 ** 32))];

/** @typedef {typeof LAYOUTS[keyof typeof LAYOUTS]} Layout */

/** Where a thread's program, its data and its stack lie, each thread's apart from the other's.
 * @param {Layout} layout @param {number} thread */
const placeOf = ({ bits, code, far }, thread)=>({ bits, code: code + thread * FRAME,
    near: NEAR + thread * 2 * AREA, far: far + thread * 2 * AREA,
    table: 0x600000 + thread * FRAME, stack: 0x700000 + thread * 4 * FRAME });
/** @typedef {ReturnType<typeof placeOf>} Place */

/**
 * A loop over a table of pointers, near and far, and accesses off them and at places of the
 * code's own.
 * @param {number} seed @param {Place} place @returns {{ body: number[], table: number[][] }}
 */
function programOf(seed, { bits, code, near, far }){
    const next = random(seed);
    const pick = (/** @type {number} */ of)=>Math.floor(next() * of);
    const long = bits === 64;
    const wide = long ? [0x48] : [];
    /** An operand off esi or edi. @param {number} reg */
    const at = reg=>[0x80 | reg << 3 | 6 + pick(2), ...le(pick(0x200))];
    /** One the code fixes, below 4 GiB. @param {number} reg */
    const fixed = reg=>[...long ? [4 | reg << 3, 0x25] : [5 | reg << 3],
        ...le(near + pick(0x1000))];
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
            ...long ? quad((pick(2) === 0 ? near : far) + pick(0x1000)) : le(near + pick(0x1000))],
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
            const to = (code > 2 ** 32 ? far : near) + pick(0x1000);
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
    const pointer = ()=>[near, far][sides[pick(sides.length)]]
        + (pick(4) === 0 ? FRAME - 0x300 - pick(0x80) : 0x1000 + pick(0x6000));
    return { body: [...body, 0xf4], table: Array.from({ length: 2 }, ()=>
        Array.from({ length: TURNS + 1 }, pointer)) };
}

/**
 * A process, each thread's program placed.
 * @param {Layout} layout @param {Record<string, unknown>} cork
 * @param {{ program: ReturnType<typeof programOf>, place: Place }[]} threads
 */
async function processOf({ bits, code }, cork, threads){
    const memory = await createMemory({ memory: { hot: RAM, window: 2 * RAM }, threads: 8 });
    const [{ place: { stack } }] = threads;
    /** @type {any} */
    const config = { memoryBudget: testAccount(), run: memory, memorySize: RAM,
        ...bits === 64 ? { bits: 64, space: 2 ** 33 } : { space: 2 ** 31 },
        ...code > 2 ** 32 ? { codeBase: 2 ** 32 } : {}, trapPort: PORT, entryVector: 0x7000,
        initialStack: stack + FRAME, stack: [stack, stack + 2 * FRAME], closedBelow: FRAME,
        executors: threads.length, cork: { sliceMs: Infinity, hashSlots: 1 << 16,
            hotThreshold: 1, worker: false, clock: 'virtual', ...cork } };
    const h = createCorkHost({ ...config, engine });
    assert.ok(h.back(SPARE, SPARE + 2 * FRAME));
    for (const { program: { body, table }, place } of threads)
    {
        for (const [at, length] of [[place.code - place.code % FRAME, FRAME],
            [place.stack, 2 * FRAME], [place.table, FRAME], [place.near, AREA], [place.far, AREA]])
        {
            assert.ok(h.back(at, at + length));
        }
        h.writePhysical(place.code, Uint8Array.from(body));
        table.forEach((column, k)=>h.writePhysical(place.table + k * SECOND,
            new Uint8Array(BigUint64Array.from(column, BigInt).buffer)));
        for (const [at, first] of [[place.near, 0], [place.far, 101]])
        {
            h.writePhysical(at, Uint8Array.from({ length: AREA },
                (_, i)=>i * 7 + (i >> 8) + first));
        }
    }
    return { h, memory, config };
}

/** The process passes to another mode. @param {any} h @param {'faulted' | 'moved'} pass */
function passTo(h, pass){
    if (pass === 'faulted')
    {
        h.cork().readsFaulted();
        return;
    }
    // A frame laid where another lies, and not shut to flat code: the run is left.
    const own = h.shareFrames(SPARE, FRAME);
    assert.ok(own !== null && h.shareFrames(SPARE + FRAME, FRAME, own) !== null);
    const frame = (SPARE + FRAME) / FRAME;
    h.cork().pages.clearRange(frame * FRAME, FRAME, 0xff);
    h.cork().framesWritten(frame, frame + 1);
}

/** The registers a thread begins with, in the process's block. @param {any} h
 * @param {Place} place */
function begin(h, { bits, code, stack, table }){
    for (const [name, value] of Object.entries({ eax: 0x11223344, ebx: 0x55667788, ecx: TURNS,
        edx: 0x99aabbcc, esp: stack + FRAME, ebp: table, esi: 0, edi: 0 }))
    {
        h.writeReg32(name, value);
    }
    bits === 64 ? h.writeReg64('rip', BigInt(code)) : h.writeReg32('eip', code);
}

/** What a thread leaves, in its executor's block and in memory. @param {any} h
 * @param {Uint8Array} block @param {Place} place */
function leftOf(h, block, { bits, near, far }){
    const view = new DataView(block.buffer, block.byteOffset);
    const { regs, xmm } = h.blockLayout();
    return { registers: Array.from({ length: 8 }, (_, i)=>(bits === 64
        ? view.getBigUint64(regs + 8 * i, true) : view.getUint32(regs + 4 * i, true))
        .toString(16)),
    xmm: Array.from({ length: 8 }, (_, i)=>view.getUint32(xmm + 16 + 4 * i, true)),
    memory: [near, far].map(at=>Buffer.from(h.readPhysical(at, AREA)).toString('base64')) };
}

/**
 * @param {ReturnType<typeof programOf>} program @param {Layout} layout
 * @param {{ cork: Record<string, unknown>, passes?: ('faulted' | 'moved')[] }} mode
 * @param {number} [thread]
 */
async function run(program, layout, { cork, passes = [] }, thread = 0){
    const place = placeOf(layout, thread);
    const { h, memory } = await processOf(layout, cork, [{ program, place }]);
    let traps = 0;
    /** @type {string[]} */
    const passed = [];
    h.onTrap(()=>{
        const pass = passes[(traps++ - PASSES) / 2];
        if (pass)
        {
            passTo(h, pass);
            passed.push(pass);
        }
    });
    begin(h, place);
    for (let slices = 0; slices < 4000 && !h.halted(); slices++)
    {
        h.runSlice(1000);
        await h.cork().translatePending();
    }
    assert.ok(h.halted() && h.fault() === null, 'ended');
    assert.deepEqual(passed, passes);
    const { translatedShare, framesMapped, flatAgain } = h.corkDiagnostics();
    const left = { traps, ...leftOf(h, h.block(), place) };
    memory.close();
    return { left, translatedShare, framesMapped, flatAgain };
}

/**
 * A program a thread, the first on the process's own executor and the second on another.
 * @param {ReturnType<typeof programOf>[]} programs @param {Layout} layout
 * @param {{ cork: Record<string, unknown>, passes?: ('faulted' | 'moved')[] }} mode
 * @param {number} by  the thread whose calls pass the process to another mode
 */
async function runBoth(programs, layout, { cork, passes = [] }, by){
    const threads = programs.map((program, k)=>({ program, place: placeOf(layout, k) }));
    const { h, memory, config } = await processOf(layout, cork, threads);
    const remote = await createRemoteExecutor({ host: h, config, run: memory, index: 1,
        bell: createBell(memory), engineUrl: new URL('../../../../../cork/src/index.js',
            import.meta.url).href, account: testAccountCalls, storeFailed: assert.fail });
    try
    {
        const traps = [0, 0];
        /** @type {string[]} */
        const passed = [];
        const ended = [false, false];
        /** Whose call the host answers, and whether a mode passed with the other in its loop. */
        let thread = 1, amid = false;
        h.onTrap(()=>{
            const count = traps[thread]++;
            const pass = thread === by ? passes[(count - PASSES) / 2] : undefined;
            if (pass)
            {
                passTo(h, pass);
                passed.push(pass);
                amid ||= traps[1 - by] > 0 && !ended[1 - by];
            }
        });
        remote.onBlock(()=>begin(h, threads[1].place));
        remote.start(1000);
        begin(h, threads[0].place);
        for (let turns = 0; !(ended[0] && ended[1]) && turns < 200_000; turns++)
        {
            if (!ended[0])
            {
                thread = 0;
                h.runSlice(1000);
                thread = 1;
                await h.cork().translatePending();
                ended[0] = h.halted();
            }
            /** @type {any} */
            const slice = ended[1] ? null : remote.step();
            if (slice !== null)
            {
                assert.equal(slice.fault, null);
                ended[1] = slice.halted;
                !slice.halted && remote.start(1000);
            }
            await new Promise(resolve=>setTimeout(resolve, 0));
        }
        assert.deepEqual(ended, [true, true]);
        assert.equal(h.fault(), null);
        assert.deepEqual(passed, passes);
        const figures = await remote.diagnostics();
        assert.ok(figures);
        return { left: [h.block(), remote.block()].map((block, k)=>({ traps: traps[k],
            ...leftOf(h, block, threads[k].place) })), figures, amid };
    }
    finally
    {
        await remote.close();
        memory.close();
    }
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
            const program = programOf(seed, placeOf(layout, 0));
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

for (const [where, layout] of Object.entries(LAYOUTS))
{
    test(`nor can two on two executors, the mode passing by either's call: ${where}`,
        { timeout: 600_000 }, async()=>{
            /** @type {string[]} */
            const wrong = [];
            let share = 0, runs = 0, amid = 0;
            for (let seed = 1; seed <= 8; seed++)
            {
                const programs = [0, 1].map(k=>programOf(seed + 100 * k, placeOf(layout, k)));
                const interpreted = { cork: { translate: false, wasmInterpreter: false } };
                const wanted = [];
                for (const [k, program] of programs.entries())
                {
                    wanted.push((await run(program, layout, interpreted, k)).left);
                }
                for (const [name, mode] of Object.entries(MODES))
                {
                    for (const by of mode.passes ? [0, 1] : [0])
                    {
                        const both = await runBoth(programs, layout, mode, by);
                        const { left, figures } = both;
                        amid += Number(both.amid);
                        // The second is told, whoever's call it was.
                        const told = (/** @type {'faulted' | 'moved'} */ pass)=>
                            mode.passes?.includes(pass) === true;
                        assert.equal(figures.framesMapped, mode.cork.flatSpace === false
                            || told('moved'), `seed ${seed}, ${name}, by ${by}: the run left`);
                        assert.equal(figures.readSwitchesBy.faulted.switched,
                            Number(told('faulted')),
                            `seed ${seed}, ${name}, by ${by}: reads tested`);
                        share += figures.translatedShare;
                        runs++;
                        for (const k of [0, 1])
                        {
                            try
                            {
                                assert.deepEqual(left[k], wanted[k]);
                            }
                            catch {
                                wrong.push(`seed ${seed}, ${name}, by ${by}: thread ${k}`);
                            }
                        }
                    }
                }
            }
            assert.deepEqual(wrong, []);
            assert.ok(amid > 8, `${amid} times with the other in its loop`);
            assert.ok(share / runs > 0.4, `${share / runs} translated on the second`);
        });
}
