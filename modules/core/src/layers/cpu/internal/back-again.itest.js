/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Code let go of and brought back: seeded programs of functions lose their translated modules
 * as they run - all at a slice's end, those not entered lately, the oldest past a bound of
 * bytes - and take them back from the store, whole, cut out of a module or by an instance still
 * here, regions relinked and formed again between. What is entered was formed apart from what
 * enters it, and before it went; the program ends as the interpreter ends it. Its functions are
 * called with the x87 stack at another depth and its precision another each time. So on the
 * process's own executor, and on another of it, alone or with the first in the same functions.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { memoryTranslationStore } from '../../../../../cork/src/runtime/cache.js';
import { CODE, DATA, functionProgram } from '../../../../../cork/src/testing/function-programs.js';
import { le } from '../../../../../cork/src/testing/frame-programs.js';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { testAccount, testAccountCalls } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';
import { createBell, createRemoteExecutor } from './executor.js';

const FRAME = 0x10000;
const BASE = 0x100000;
/** The threads: where each one's driver, its words and its stack lie. */
const THREADS = [{ driver: 0x20000, words: 0x30000, stack: 0x710000 },
    { driver: 0x40000, words: 0x50000, stack: 0x730000 }];
const STACK = /** @type {[number, number]} */ ([0x700000, 0x710000]);
const ROUNDS = 12;
/** Double, single and extended, a program's and Direct3D's among them. */
const CONTROLS = [0x027f, 0x007f, 0x037f];
const NAMES = ['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di'];

/**
 * The driver: each round takes a control word, leaves some values on the x87 stack, calls the
 * program and adds those values up into memory.
 *
 * @param {() => number} next @param {typeof THREADS[number]} thread
 */
function driverOf(next, { driver, words }){
    const pick = (/** @type {number} */ of)=>Math.floor(next() * of);
    /** @type {number[]} */
    const code = [];
    const absolute = (/** @type {number[]} */ op, /** @type {number} */ at)=>
        // At 64 bits this form is off rip: a base with none in it is of both widths.
        code.push(...op.slice(0, -1), op[op.length - 1] - 1, 0x25, ...le(at));
    for (let round = 0; round < ROUNDS; round++)
    {
        const deep = pick(4);
        code.push(0xdb, 0xe3);                                    // fninit
        absolute([0xd9, 0x2d], words + 4 * pick(CONTROLS.length)); // fldcw
        for (let i = 0; i < deep; i++)
        {
            code.push(0xd9, [0xe8, 0xeb, 0xea][pick(3)]);         // fld1, fldpi, fldl2e
        }
        code.push(0xe8, ...le(BASE + CODE - (driver + code.length + 5)));
        for (let i = 0; i < deep; i++)
        {
            absolute([0xdd, 0x1d], words + 0x100 + 8 * (round * 4 + i)); // fstp qword
        }
    }
    code.push(0xf4);
    return code;
}

/**
 * The process, its program placed and each thread's driver.
 * @param {number} seed @param {32 | 64} bits @param {boolean} window
 * @param {Record<string, unknown>} cork @param {number} [executors]
 */
async function placed(seed, bits, window, cork, executors = 1){
    const { code, data } = functionProgram(seed, bits, BASE, [0xc3]);
    const memory = await createMemory({ memory: { hot: 2 ** 30,
        ...window ? { window: 2 ** 31 } : {} }, threads: 8 });
    /** @type {any} */
    const config = { memoryBudget: testAccount(), run: memory, executors,
        memorySize: 2 ** 30, ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 },
        trapPort: 0x1234, entryVector: 0x7000, initialStack: STACK[1], stack: STACK,
        closedBelow: FRAME, cork: { sliceMs: Infinity, hashSlots: 1 << 12, hotThreshold: 1,
            worker: false, clock: 'virtual', bundleId: 'test', ...cork } };
    const h = createCorkHost({ ...config, engine });
    assert.ok(h.back(BASE, BASE + FRAME));
    h.writePhysical(BASE + CODE, Uint8Array.from(code));
    h.writePhysical(BASE + DATA, Uint8Array.from(data));
    THREADS.forEach((thread, k)=>{
        for (const at of [thread.driver, thread.words, thread.stack - FRAME])
        {
            assert.ok(h.back(at, at + FRAME));
        }
        h.writePhysical(thread.driver,
            Uint8Array.from(driverOf(random(seed * 5 + 3 + k), thread)));
        CONTROLS.forEach((word, i)=>
            h.writePhysical(thread.words + 4 * i, Uint8Array.from(le(word))));
    });
    return { h, memory, config };
}

/** The state a thread begins with, in the process's own block. @param {any} h
 * @param {typeof THREADS[number]} thread */
function begin(h, { driver, stack }){
    NAMES.forEach((name, i)=>h.writeReg32(`e${name}`, i * 0x1111));
    h.writeReg32('esp', stack - 0x100);
    h.writeReg32('eip', driver);
}

/** What a thread leaves in its block, and in memory. @param {any} h @param {Uint8Array} block
 * @param {32 | 64} bits @param {typeof THREADS[number]} thread */
function leftOf(h, block, bits, { words }){
    const view = new DataView(block.buffer, block.byteOffset);
    const { regs, eip, x87Control } = h.blockLayout();
    return { eip: view.getUint32(eip, true), control: view.getUint16(x87Control, true),
        registers: NAMES.map((_, i)=>(bits === 64 ? view.getBigUint64(regs + 8 * i, true)
            : view.getUint32(regs + 4 * i, true)).toString(16)),
        words: Buffer.from(h.readPhysical(words, 0x400)).toString('hex'),
        data: Buffer.from(h.readPhysical(BASE + DATA, 0x100)).toString('hex') };
}

/**
 * A thread on the process's own executor.
 * @param {number} seed @param {32 | 64} bits
 * @param {{ cork: Record<string, unknown>, window?: boolean, drops?: number, turns?: number }} how
 *     `drops`: how likely all of it is let go at a slice's end; `turns`: how many the translator
 *     has at the least between slices. With two, code that waits is never all made, and nothing
 *     is relinked while some waits.
 * @param {typeof THREADS[number]} [thread]
 */
async function run(seed, bits, how, thread = THREADS[0]){
    const { cork, window = false, drops = 0, turns: least = 2 } = how;
    const { h, memory } = await placed(seed, bits, window, cork);
    begin(h, thread);
    const drawn = random(seed + 77);
    let retired = 0;
    for (let slices = 0; slices < 20_000 && !h.halted(); slices++)
    {
        retired += h.runSlice(1 + Math.floor(drawn() * 3000));
        // What is asked for is taken from the store, or made, as the program's turns go.
        for (let turns = 0, made = 1; turns < least || made > 0 && turns < 24; turns++)
        {
            made = await h.cork().translatePending();
        }
        if (drawn() < drops)
        {
            h.cork().letGoModules();
        }
    }
    assert.ok(h.halted() && h.fault() === null, `ended: ${JSON.stringify(h.fault())}`);
    const left = { ...leftOf(h, h.block(), bits, thread), retired };
    const figures = h.corkDiagnostics();
    await h.cork().flush?.();
    memory.close();
    return { left, figures };
}

/**
 * The second thread on another executor, which ages its code by its own work, and the first
 * beside it on the process's own, or no one.
 * @param {number} seed @param {32 | 64} bits @param {boolean} window
 * @param {Record<string, unknown>} cork @param {boolean} beside
 */
async function runElsewhere(seed, bits, window, cork, beside){
    const store = memoryTranslationStore();
    const { h, memory, config } = await placed(seed, bits, window, { ...cork, store }, 2);
    const remote = await createRemoteExecutor({ host: h, run: memory, index: 1, store,
        config: { ...config, cork: { ...config.cork, store: undefined } },
        bell: createBell(memory), engineUrl: new URL('../../../../../cork/src/index.js',
            import.meta.url).href, account: testAccountCalls, storeFailed: assert.fail });
    try
    {
        const drawn = random(seed + 78);
        const turn = ()=>1 + Math.floor(drawn() * 3000);
        let retired = 0, there = false, here = !beside;
        remote.onBlock(()=>begin(h, THREADS[1]));
        remote.start(turn());
        beside && begin(h, THREADS[0]);
        for (let turns = 0; !(here && there) && turns < 400_000; turns++)
        {
            if (!here)
            {
                h.runSlice(turn());
                await h.cork().translatePending();
                here = h.halted();
            }
            /** @type {any} */
            const ended = there ? null : remote.step();
            if (ended !== null)
            {
                assert.equal(ended.fault, null);
                retired += ended.instructions;
                there = ended.halted;
                !there && remote.start(turn());
            }
            await new Promise(resolve=>setTimeout(resolve, 0));
        }
        assert.ok(here && there, 'ended');
        const figures = await remote.diagnostics();
        assert.ok(figures);
        return { left: { ...leftOf(h, remote.block(), bits, THREADS[1]), retired }, figures,
            here: beside ? leftOf(h, h.block(), bits, THREADS[0]) : null };
    }
    finally
    {
        await remote.close();
        await h.cork().flush?.();
        memory.close();
    }
}

/** Each region a module of its own and no callee formed into its caller: the most to let go. */
const APART = { batchRegions: 1, maxBatchRegions: 1, leafBytes: 1 };
const GATHERED = { ...APART, relinkAfter: 3, relinkQuiet: 0, relinkRegions: 4, relinkCold: 3 };
/** What the modes are of, and what has to have happened in one for it to be tested.
 * @type {Record<string, { cork: object, drops?: number, turns?: number, went: string[] }>} */
const MODES = {
    'all of it at once': { cork: { ...APART, relinkAfter: 0, coldMs: 0 }, drops: 0.01,
        went: ['evictions', 'module', 'formed'] },
    'whole batches at once': { cork: { coldMs: 0 }, drops: 0.01, went: ['evictions', 'module',
        'cut'] },
    // Made anew each time: a loop's way in, formed with copies, is met again and again.
    'whole batches at once, made anew': { cork: { relinkAfter: 0, coldMs: 0, store: null },
        drops: 0.003, went: ['evictions'] },
    'what is cold': { cork: { ...APART, relinkAfter: 0, coldMs: 0.2 },
        went: ['evictedCold', 'module'] },
    'what is cold, relinked between': { cork: { ...GATHERED, coldMs: 0.2 }, turns: 8,
        went: ['evictedCold', 'module', 'relinked'] },
    'all of it at once, relinked between': { cork: { ...GATHERED, coldMs: 0 }, drops: 0.002,
        turns: 8, went: ['evictions', 'module', 'relinked'] },
    // What runs of a module gathered into another and the rest let go, again and again.
    'what is idle in modules that run': { cork: { relinkAfter: 0, coldMs: 0.02, enteredMs: 0.01,
        idleShare: 0.2, moduleBytes: 0, lightenEvery: 0, relinkQuiet: 0, relinkPauseMs: 0 },
    turns: 8, went: ['idle', 'module', 'relinked'] },
};
const SEEDS = { 32: 12, 64: 6 };

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const window of [false, true])
    {
        test(`code let go of and brought back runs as it did: ${bits} bits, ${
            window ? 'over one run' : 'by the frame table'}`, { timeout: 600_000 }, async()=>{
            /** @type {Record<string, Record<string, number>>} */
            const met = {};
            for (let seed = 1; seed <= SEEDS[bits]; seed++)
            {
                const wanted = await run(seed, bits, { window,
                    cork: { translate: false, wasmInterpreter: false } });
                for (const [name, { cork, drops, turns }] of Object.entries(MODES))
                {
                    const { left, figures } = await run(seed, bits, { window, drops, turns,
                        cork: { store: memoryTranslationStore(), ...cork } });
                    assert.deepEqual(left, wanted.left, `seed ${seed}, ${name}`);
                    const { evictions, evictedCold, relinked, translatedShare, returns,
                        lightened: { idle } } = figures;
                    const all = met[name] ??= {};
                    for (const [what, count] of Object.entries({ evictions, evictedCold,
                        relinked, idle,
                        translatedShare, ...returns.from }))
                    {
                        all[what] = (all[what] ?? 0) + Number(count);
                    }
                }
            }
            for (const [name, { went }] of Object.entries(MODES))
            {
                for (const what of went)
                {
                    assert.ok(met[name][what] > SEEDS[bits], `${name}: ${what} ${
                        JSON.stringify(met[name])}`);
                }
                assert.ok(met[name].translatedShare / SEEDS[bits] > 0.3, `${name}: ${
                    JSON.stringify(met[name])}`);
            }
        });
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const beside of [false, true])
    {
        test(`code let go of and brought back on another executor runs as it did: ${bits} bits, ${
            beside ? 'the first in the same functions' : 'alone'}`, { timeout: 600_000 }, async()=>{
            const met = { evictedCold: 0, module: 0, translatedShare: 0 };
            const seeds = SEEDS[bits] / 2;
            for (let seed = 1; seed <= seeds; seed++)
            {
                const window = seed % 2 === 0;
                const interpreted = { window, cork: { translate: false, wasmInterpreter: false } };
                const wanted = await run(seed, bits, interpreted, THREADS[1]);
                const first = await run(seed, bits, interpreted);
                for (const cork of [{ ...APART, relinkAfter: 0 }, GATHERED])
                {
                    const { left, here, figures } = await runElsewhere(seed, bits, window,
                        { ...cork, coldMs: 0.2 }, beside);
                    assert.deepEqual(left, wanted.left, `seed ${seed}`);
                    if (here !== null)
                    {
                        assert.deepEqual({ ...here, retired: first.left.retired }, first.left,
                            `seed ${seed}, the first`);
                    }
                    met.evictedCold += figures.evictedCold;
                    met.module += figures.returns.from.module;
                    met.translatedShare += figures.translatedShare / seeds / 2;
                }
            }
            assert.ok(met.evictedCold > seeds && met.module > 0 && met.translatedShare > 0.5,
                JSON.stringify(met));
        });
    }
}
