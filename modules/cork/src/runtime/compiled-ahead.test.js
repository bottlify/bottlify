/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { setFlagsFromString } from 'node:v8';
import { Worker } from 'node:worker_threads';
import { HOST, corpus } from '../../../../tools/lib/emit-corpus.mjs';
import { formRegion } from '../region.js';
import { MODE_64 } from '../decode/decoder.js';
import { compileFunctions, copiesOf, firstCallsOf } from './compiled-ahead.js';
import { emitBatch } from './emit-built.js';
import { inRun, ownLayout, placedLayout, sharedLayout } from './layout.js';

// The engine's own answer, whether it has machine code of a function yet.
setFlagsFromString('--allow-natives-syntax');
setFlagsFromString('--wasm-lazy-compilation');

/** The engine's thread, which instantiates a module it was handed. */
const ENGINE_THREAD = `
    const { workerData, parentPort } = require('worker_threads');
    const { module, memory } = workerData;
    const imports = {};
    for (const { module: from, name, kind } of WebAssembly.Module.imports(module))
    {
        (imports[from] ??= {})[name] = kind === 'memory' ? memory
            : kind === 'table' ? new WebAssembly.Table({ element: 'anyfunc', initial: 0 })
                : kind === 'global' ? new WebAssembly.Global({ value: 'i32' }, 0) : Math.sin;
    }
    const { exports } = new WebAssembly.Instance(module, imports);
    const uncompiled = new Function('fn', 'return %IsUncompiledWasmFunction(fn)');
    parentPort.postMessage(Object.keys(exports)
        .filter(name=>/^r\\d+(-copies)?$/.test(name) && uncompiled(exports[name])));`;

/**
 * The region functions of a module another thread would compile at their first call.
 * @param {WebAssembly.Module} module @param {WebAssembly.Memory} memory
 * @returns {Promise<string[]>}
 */
const leftToCompile = (module, memory)=>new Promise((resolve, reject)=>{
    new Worker(ENGINE_THREAD, { eval: true, workerData: { module, memory } })
        .once('message', resolve).once('error', reject);
});

/** What the corpus has regions both under and over. */
const LARGE = 4096;
const RANGE = 64 << 20;
const GIB = 2 ** 30;

const plain = ()=>ownLayout({ ramSize: 16 << 20, ramBase: 0, stateAt: RANGE, processors: 2 });
/** @type {[string, 32 | 64, () => any, object][]} */
const LAYOUTS = [
    ['32 bits', 32, ()=>plain(), {}],
    ['32 bits, flat over a run', 32, ()=>inRun(plain(), { at: 2 ** 31, bytes: 2 ** 31 }),
        { flat: true }],
    ['32 bits, one code for several executors', 32, ()=>sharedLayout(plain()), {}],
    ['64 bits, a space of 8 GiB', 64, ()=>ownLayout({ ramSize: 16 << 20, bits: 64, space: 8 * GIB,
        ramBase: 0, stateAt: RANGE, processors: 2 }), {}],
];

for (const [name, bits, layoutOf, options] of LAYOUTS)
{
    test(`the functions named are compiled ahead, no other, and nothing runs: ${name}`, async()=>{
        const layout = placedLayout(layoutOf());
        const memory = new WebAssembly.Memory({ initial: 2048, maximum: 65536, shared: true });
        const bytes = new Uint8Array(memory.buffer);
        bytes.fill(0xa5);
        const jobs = [...corpus(bits, 24, 60)].slice(0, 24).map(({ code, at, entry })=>({
            region: formRegion(address=>code[address - at] ?? 0xf4, entry,
                { maxBlocks: 128, ...bits === 64 ? { mode: MODE_64 } : {} }),
            entryTop: 0, checked: true, copies: true }));
        const { module: made } = emitBatch(jobs, layout, HOST, { hash: true, callReturn: true,
            memory: { shared: true, maxPages: 65536 }, ...options });
        const module = new WebAssembly.Module(/** @type {any} */ (made));
        const functions = (await leftToCompile(module, memory)).filter(one=>/^r\d+$/.test(one));
        assert.ok(functions.length >= 20, `${functions}: none compiled by the engine yet`);
        const [ahead, rest] = [functions.filter((_, at)=>at % 3 === 0),
            functions.filter((_, at)=>at % 3 !== 0)];
        // One the emitter refused has no export, and is passed over.
        assert.equal(compileFunctions(module, memory, layout, HOST, [...ahead, 'r999']),
            ahead.length);
        assert.ok(bytes.every(one=>one === 0xa5), 'nothing written');
        assert.deepEqual((await leftToCompile(module, memory)).filter(one=>/^r\d+$/.test(one)),
            rest, 'left to another thread');
    });
}

for (const [name, bits, layoutOf, options] of LAYOUTS)
{
    test(`once the regions named large are compiled, no large function is left: ${name}`,
        async()=>{
            const layout = placedLayout(layoutOf());
            const memory = new WebAssembly.Memory({ initial: 2048, maximum: 65536, shared: true });
            const jobs = [...corpus(bits, 60, 60)].map(({ code, at, entry })=>({
                region: formRegion(address=>code[address - at] ?? 0xf4, entry,
                    { maxBlocks: 128, ...bits === 64 ? { mode: MODE_64 } : {} }),
                entryTop: 0, checked: true, copies: true }));
            const { module: made, bodies = [] } = emitBatch(jobs, layout, HOST, { hash: true,
                callReturn: true, memory: { shared: true, maxPages: 65536 },
                firstCallBytes: LARGE, ...options });
            const module = new WebAssembly.Module(/** @type {any} */ (made));
            const sized = new Map(bodies.map(one=>[one.name, one.bytes]));
            const [done] = [...sized.keys()].filter(one=>sized.has(copiesOf(one))
                && /** @type {number} */ (sized.get(copiesOf(one))) >= LARGE);
            const { large, firstCalls } = firstCallsOf(bodies, [done], LARGE);
            assert.ok(large.length >= 3 && !large.includes(done), `${large}`);
            assert.ok(large.some(one=>(sized.get(copiesOf(one)) ?? 0) >= LARGE), 'copies too');
            const compiled = compileFunctions(module, memory, layout, HOST, [done, ...large]);
            // What V8 says another thread would compile yet, by their names.
            const left = await leftToCompile(module, memory);
            assert.deepEqual(left.filter(one=>/** @type {number} */ (sized.get(one)) >= LARGE), []);
            assert.equal(firstCalls.functions + compiled, bodies.length, 'each in one count');
            assert.ok(firstCalls.largest < LARGE);
        });
}

test('a module compiled ahead makes nothing past its instance and a trap a function', async()=>{
    const [, bits, layoutOf, options] = LAYOUTS[0];
    const layout = placedLayout(layoutOf());
    const memory = new WebAssembly.Memory({ initial: 2048, maximum: 65536, shared: true });
    const jobs = [...corpus(bits, 24, 60)].slice(0, 24).map(({ code, at, entry })=>({
        region: formRegion(address=>code[address - at] ?? 0xf4, entry, { maxBlocks: 128 }),
        entryTop: 0, checked: true, copies: true }));
    const { module: made } = emitBatch(jobs, layout, HOST, { hash: true, callReturn: true,
        memory: { shared: true, maxPages: 65536 }, ...options });
    const module = new WebAssembly.Module(/** @type {any} */ (made));
    const names = jobs.map((_, i)=>`r${i}`);
    const some = await bytesPerCall(()=>compileFunctions(module, memory, layout, HOST,
        names.slice(0, 4)), { calls: 300 });
    const all = await bytesPerCall(()=>compileFunctions(module, memory, layout, HOST, names),
        { calls: 300 });
    const each = (all - some) / 20;
    assert.ok(some < 17_000 && each < 700, `${some.toFixed(0)} bytes for four functions, ${
        each.toFixed(0)} more each`);
});
