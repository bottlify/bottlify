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
 * called with the x87 stack at another depth and its precision another each time.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { memoryTranslationStore } from '../../../../../cork/src/runtime/cache.js';
import { CODE, DATA, functionProgram } from '../../../../../cork/src/testing/function-programs.js';
import { le } from '../../../../../cork/src/testing/frame-programs.js';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000;
const BASE = 0x100000, DRIVER = 0x20000, WORDS = 0x30000;
const STACK = /** @type {[number, number]} */ ([0x700000, 0x710000]);
const ROUNDS = 12;
/** Double, single and extended, a program's and Direct3D's among them. */
const CONTROLS = [0x027f, 0x007f, 0x037f];
const NAMES = ['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di'];

/**
 * The driver: each round takes a control word, leaves some values on the x87 stack, calls the
 * program and adds those values up into memory.
 *
 * @param {() => number} next
 */
function driverOf(next){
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
        absolute([0xd9, 0x2d], WORDS + 4 * pick(CONTROLS.length)); // fldcw
        for (let i = 0; i < deep; i++)
        {
            code.push(0xd9, [0xe8, 0xeb, 0xea][pick(3)]);         // fld1, fldpi, fldl2e
        }
        code.push(0xe8, ...le(BASE + CODE - (DRIVER + code.length + 5)));
        for (let i = 0; i < deep; i++)
        {
            absolute([0xdd, 0x1d], WORDS + 0x100 + 8 * (round * 4 + i)); // fstp qword
        }
    }
    code.push(0xf4);
    return code;
}

/**
 * @param {number} seed @param {32 | 64} bits
 * @param {{ cork: Record<string, unknown>, window?: boolean, drops?: number }} how
 *     `drops`: how likely all of it is let go at a slice's end
 */
async function run(seed, bits, { cork, window = false, drops = 0 }){
    const { code, data } = functionProgram(seed, bits, BASE, [0xc3]);
    const memory = await createMemory({ memory: { hot: 2 ** 30,
        ...window ? { window: 2 ** 31 } : {} } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory,
        memorySize: 2 ** 30, ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 },
        trapPort: 0x1234, entryVector: 0x7000, initialStack: STACK[1], stack: STACK,
        closedBelow: FRAME, cork: { sliceMs: Infinity, hashSlots: 1 << 12, hotThreshold: 1,
            worker: false, clock: 'virtual', ...cork } });
    for (const at of [DRIVER, WORDS, BASE, STACK[0]])
    {
        assert.ok(h.back(at, at + FRAME));
    }
    h.writePhysical(BASE + CODE, Uint8Array.from(code));
    h.writePhysical(BASE + DATA, Uint8Array.from(data));
    h.writePhysical(DRIVER, Uint8Array.from(driverOf(random(seed * 5 + 3))));
    CONTROLS.forEach((word, i)=>h.writePhysical(WORDS + 4 * i, Uint8Array.from(le(word))));
    h.writePhysical(DRIVER + 0x8000, Uint8Array.of(0xf4));
    NAMES.forEach((name, i)=>h.writeReg32(/** @type {'eax'} */ (`e${name}`), i * 0x1111));
    h.writeReg32('esp', STACK[1] - 0x100);
    h.writeReg32('eip', DRIVER);
    const drawn = random(seed + 77);
    let retired = 0, dropped = 0;
    for (let slices = 0; slices < 20_000 && !h.halted(); slices++)
    {
        retired += h.runSlice(1 + Math.floor(drawn() * 3000));
        // What is asked for is taken from the store, or made, as the program's turns go.
        for (let turns = 0, made = 1; turns < 2 || made > 0 && turns < 24; turns++)
        {
            made = await h.cork().translatePending();
        }
        if (drawn() < drops)
        {
            dropped += h.cork().letGoModules();
        }
    }
    assert.ok(h.halted() && h.fault() === null, `ended: ${JSON.stringify(h.fault())}`);
    const block = new DataView(h.block().buffer, h.block().byteOffset);
    const at = h.blockLayout();
    const left = { retired, eip: h.readReg32('eip'), flags: h.readReg32('eflags'),
        registers: NAMES.map(name=>(bits === 64
            ? h.readReg64(/** @type {'rax'} */ (`r${name}`)).toString(16)
            : (h.readReg32(/** @type {'eax'} */ (`e${name}`)) >>> 0).toString(16))),
        control: block.getUint16(at.x87Control, true),
        words: Buffer.from(h.readPhysical(WORDS, 0x400)).toString('hex'),
        data: Buffer.from(h.readPhysical(BASE + DATA, 0x100)).toString('hex') };
    const figures = h.corkDiagnostics();
    await h.cork().flush?.();
    memory.close();
    return { left, dropped, figures };
}

/** Each region a module of its own and no callee formed into its caller: the most to let go. */
const APART = { batchRegions: 1, maxBatchRegions: 1, leafBytes: 1 };
const GATHERED = { ...APART, relinkAfter: 3, relinkQuiet: 0, relinkRegions: 4, relinkCold: 3 };
/** What the modes are of, and what has to have happened in one for it to be tested.
 * @type {Record<string, { cork: object, drops?: number, went: string[] }>} */
const MODES = {
    'all of it at once': { cork: { ...APART, relinkAfter: 0, coldMs: 0 }, drops: 0.01,
        went: ['evictions', 'module', 'formed'] },
    'whole batches at once': { cork: { coldMs: 0 }, drops: 0.01, went: ['evictions', 'module',
        'cut'] },
    'what is cold': { cork: { ...APART, relinkAfter: 0, coldMs: 0.2 },
        went: ['evictedCold', 'module'] },
    'what is cold, relinked between': { cork: { ...GATHERED, coldMs: 0.2 },
        went: ['evictedCold', 'module', 'relinked'] },
    'all of it at once, relinked between': { cork: { ...GATHERED, coldMs: 0 }, drops: 0.002,
        went: ['evictions', 'module', 'relinked'] },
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
                for (const [name, { cork, drops }] of Object.entries(MODES))
                {
                    const { left, figures } = await run(seed, bits, { window, drops,
                        cork: { ...cork, store: memoryTranslationStore() } });
                    assert.deepEqual(left, wanted.left, `seed ${seed}, ${name}`);
                    const { evictions, evictedCold, relinked, translatedShare, returns } = figures;
                    const all = met[name] ??= {};
                    for (const [what, count] of Object.entries({ evictions, evictedCold, relinked,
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
