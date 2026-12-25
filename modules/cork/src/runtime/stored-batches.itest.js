/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of taking stored batches (`takeModules`, store.js): starts of one program over one
 * store, each asking for its regions in a seeded order and in steps of its own. A start that
 * wants the program makes next to none of it again and leaves the store no worse for the next;
 * one that wants a few regions of every batch does not hold the batches for them; and none makes
 * more modules, or bytes of them, than the same start over an empty store.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownLayout, pagesFor, tablesSize } from './layout.js';
import { createCorkRuntime } from './runtime.js';
import { random } from '../testing/sequences.js';

const FUNCTIONS = 128;
const BATCH = 16;
const ALL = Array.from({ length: FUNCTIONS }, (_, i)=>i);
/** @param {number} i */
const startOf = i=>0x100000 + i * 0x100;

/** @param {number[]} list @param {number} seed */
const shuffled = (list, seed)=>{
    const next = random(seed);
    return list.map(one=>({ one, at: next() })).sort((a, b)=>a.at - b.at).map(({ one })=>one);
};

/**
 * One start: the functions translated `step` at a time and each run.
 *
 * @param {Map<string, Uint8Array>} records  the store
 * @param {number[]} wanted @param {number} step @param {object} [config]
 */
async function start(records, wanted, step, config = {}){
    const layout = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 16 });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    const ram = new Uint8Array(memory.buffer, layout.ramBase);
    const state = new DataView(memory.buffer);
    state.setUint8(layout.x87Empty, 0xff);
    state.setUint16(layout.x87Control, 0x37f, true);
    for (const i of ALL)
    {
        // mov eax, i; mov ecx, 100; L: add eax, ecx; dec ecx; jnz L; hlt
        ram.set([0xb8, i, 0, 0, 0, 0xb9, 100, 0, 0, 0, 0x01, 0xc8, 0x49, 0x75, 0xfb, 0xf4],
            startOf(i));
    }
    const store = {
        get: async(/** @type {string} */ key)=>records.get(key) ?? null,
        put: async(/** @type {string} */ key, /** @type {Uint8Array} */ bytes)=>{
            records.set(key, bytes.slice());
        },
        getManyNow: (/** @type {string[]} */ keys)=>keys.map(key=>records.get(key) ?? null),
    };
    const runtime = createCorkRuntime({ memory, layout, read: address=>ram[address] ?? 0,
        imports: { trap: ()=>0, rdtsc: ()=>0 },
        // A batch here is a few kilobytes: by what a module costs beside them, all are taken.
        config: { store, bundleId: 'gate', batchRegions: BATCH, maxBatchRegions: BATCH,
            moduleBytes: 0, ...config } });
    for (let at = 0; at < wanted.length; at += step)
    {
        const now = wanted.slice(at, at + step);
        now.forEach(i=>runtime.noteHot(startOf(i), 0, 64));
        while (now.some(i=>runtime.entryOf(startOf(i), 0) < 0))
        {
            await runtime.translatePending();
            await new Promise(resolve=>setImmediate(resolve));
        }
    }
    for (const i of wanted)
    {
        state.setUint32(layout.eip, startOf(i), true);
        assert.equal(runtime.run(runtime.entryOf(startOf(i), 0), 1_000_000).kind, 'halt');
        assert.equal(state.getUint32(layout.regs, true), i + 5050, `function ${i}`);
    }
    await runtime.flush();
    const { cacheHits = 0, cacheMisses = 0, heldBytes = 0, heldModules = 0 }
        = runtime.diagnostics();
    return { hits: cacheHits, made: cacheMisses, held: heldBytes, modules: heldModules };
}

for (const step of [1, 3, 8, BATCH])
{
    test(`a program started again ${step} regions at a time makes next to none again, and the`
        + ' third such start is no worse than the second', async()=>{
        for (const seed of [1, 2, 3])
        {
            const records = new Map();
            const cold = await start(records, ALL, FUNCTIONS);
            assert.equal(cold.made, FUNCTIONS);
            // Asked alike, the second and third differ by what the store holds alone.
            const order = shuffled(ALL, seed);
            const second = await start(records, order, step);
            const third = await start(records, order, step);
            const other = await start(records, shuffled(ALL, seed + 100), step);
            const said = `seed ${seed}: cold held ${cold.held}; second made ${second.made}, held`
                + ` ${second.held}; third made ${third.made}, held ${third.held}; in another`
                + ` order made ${other.made}, held ${other.held}`;
            assert.ok(second.made <= FUNCTIONS / 16 && other.made <= FUNCTIONS / 16, said);
            assert.ok(third.made <= second.made && third.held <= second.held, said);
            // The cuts before a batch is taken cost less than it does.
            assert.ok(Math.max(second.held, other.held) <= 2 * cold.held, said);
        }
    });
}

test('a start that wants a few regions of every batch holds little more than those', async()=>{
    // Four of these regions one by one cost as much as their batch: there the rest of it comes
    // along (`createTaken`), and what is held is within twice the better, as above.
    for (const few of [1, 2, 3])
    {
        const records = new Map();
        const whole = await start(records, ALL, FUNCTIONS);
        const some = ALL.filter(i=>i % BATCH < few);
        const alone = await start(new Map(), some, 1, { batchRegions: 1, maxBatchRegions: 1 });
        for (const step of [1, 3, some.length])
        {
            const one = await start(new Map(records), shuffled(some, few * 10 + step), step);
            assert.ok(one.held <= alone.held * 1.1, `${few} of ${BATCH}, ${step} at a time: held`
                + ` ${one.held}, made alone ${alone.held}, all the batches ${whole.held}`);
        }
    }
});

test('told to take batches whole, a start that wants a few regions of a batch takes it'
    + ' whole', async()=>{
    const records = new Map();
    const cold = await start(records, ALL, FUNCTIONS);
    const some = ALL.filter(i=>i % BATCH < 2);
    for (const cutStored of [true, false])
    {
        const one = await start(new Map(records), some, 1, { cutStored });
        assert.equal(one.made, 0);
        assert.equal(one.modules, cutStored ? some.length : FUNCTIONS / BATCH);
        assert.equal(one.held === cold.held, !cutStored, `${one.held} of ${cold.held}`);
    }
});

/** The modules compiled while `run` goes, and their bytes. @template T
 * @param {() => Promise<T>} run @returns {Promise<{ made: T, modules: number, bytes: number }>} */
async function compiling(run){
    const { Module, compile } = WebAssembly;
    let modules = 0;
    let bytes = 0;
    const note = (/** @type {BufferSource} */ wasm)=>{
        modules++;
        bytes += wasm.byteLength;
    };
    WebAssembly.Module = /** @type {any} */ (new Proxy(Module, { construct(target, args){
        note(args[0]);
        return Reflect.construct(target, args);
    } }));
    WebAssembly.compile = wasm=>{
        note(/** @type {BufferSource} */ (wasm));
        return compile(/** @type {BufferSource} */ (wasm));
    };
    try
    {
        return { made: await run(), modules, bytes };
    }
    finally
    {
        WebAssembly.Module = Module;
        WebAssembly.compile = compile;
    }
}

test('a start over a full store compiles no more modules than over an empty one, nor bytes',
    async()=>{
        // The tab's process for Doom 3 in WebKit made 943 over an empty store and 1 795 over a
        // full one: a step's regions lie in many batches, and each gave it a module.
        for (const stored of [BATCH, 5])
        {
            for (const step of [1, 3, 7, BATCH, 40])
            {
                for (const moduleBytes of [0, 2048, 16 << 10])
                {
                    const records = new Map();
                    await start(records, ALL, stored);
                    const order = shuffled(ALL, step + stored);
                    const full = await compiling(()=>start(records, order, step, { moduleBytes }));
                    const empty = await compiling(()=>start(new Map(), order, step,
                        { moduleBytes }));
                    const said = `stored ${stored} at a time, asked ${step}, a module for`
                        + ` ${moduleBytes}: ${full.modules} and ${full.bytes} bytes, empty`
                        + ` ${empty.modules} and ${empty.bytes}`;
                    assert.equal(full.made.made, 0, said);
                    assert.ok(full.modules <= empty.modules, said);
                    // The rest of a batch comes along before it is asked for.
                    assert.ok(full.bytes <= empty.bytes * 1.02, said);
                }
            }
        }
    });
