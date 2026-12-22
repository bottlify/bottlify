/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { Worker } from 'node:worker_threads';
import { HOST, corpus } from '../../../../tools/lib/emit-corpus.mjs';
import { formRegion } from '../region.js';
import { MODE_64 } from '../decode/decoder.js';
import { compileFunctions } from './compiled-whole.js';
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
        .filter(name=>/^r\\d+$/.test(name) && uncompiled(exports[name])).length);`;

/**
 * How many of a module's region functions another thread would compile at their first call.
 * @param {WebAssembly.Module} module @param {WebAssembly.Memory} memory
 * @returns {Promise<number>}
 */
const leftToCompile = (module, memory)=>new Promise((resolve, reject)=>{
    new Worker(ENGINE_THREAD, { eval: true, workerData: { module, memory } })
        .once('message', resolve).once('error', reject);
});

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
    test(`each function of a module is compiled ahead and none of it runs: ${name}`, async()=>{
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
        const functions = await leftToCompile(module, memory);
        assert.ok(functions >= 20, `${functions} functions, none compiled by the engine yet`);
        assert.equal(compileFunctions(module, memory, layout, HOST), functions);
        assert.ok(bytes.every(one=>one === 0xa5), 'nothing written');
        assert.equal(await leftToCompile(module, memory), 0, 'left to another thread');
    });
}
