/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isMain } from '../lib/common.mjs';
import { coreAlone } from '../lib/d3d9-core-alone.mjs';

const path = new URL('../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url);
export const PAGE = 65536;
export function moduleBytes(){ return readFileSync(path); }
/** @param {WebAssembly.Module} mod */
export function instance(mod){
    /** @type {any} */
    const imports =
        Object.fromEntries(WebAssembly.Module.imports(mod).map(({ name })=>[name, ()=>0]));
    let created = 0, uploaded = 0, released = 0, gpuBytes = 0, written = 0;
    imports.make_buffer =
        (/** @type {any} */ _slot, /** @type {number} */ n)=>{ created++; gpuBytes += n; };
    imports.write_buffer =
        (/** @type {any} */ _slot, /** @type {any} */ _offset, /** @type {any} */ _ptr,
            /** @type {number} */ n)=>
        {
            uploaded++;
            written += n;
        };
    imports.drop_buffer = ()=>{ released++; };
    const core = /** @type {any} */ (coreAlone(mod, imports).exports);
    return { core, stats: ()=>({ created, uploaded, released, gpuBytes, written }) };
}

/** @param {WebAssembly.Module} mod @param {any} byteLengths */
export function replay(mod, byteLengths){
    const { core: e, stats } = instance(mod);
    const pages = ()=>e.memory.buffer.byteLength/PAGE;
    const initial = pages(), grows = [], addresses = [];
    let maxSpare = 0, used = 0, priorPages = 0, index = 0;
    for (const n of byteLengths)
    {
        assert.ok(Number.isInteger(n) && n>0);
        const id = ++index, before = pages(), old = e.memory.buffer;
        const hr =
            id%2?e.create_vertex_buffer(id, n, 0, 0, 0):e.create_index_buffer(id, n, 0, 101, 0);
        assert.equal(hr, 0, 'create #'+id);
        const after = pages();
        if (after!==before)
        {
            assert.equal(old.byteLength, 0);
            grows.push({ id, before, after, added: after-before });
            priorPages += before;
        }
        const ptr = e.lock(id, 0, 0, 0, 0);
        assert.equal(ptr, initial*PAGE+used);
        assert.equal(e.locked_size(), n);
        const view = new Uint8Array(e.memory.buffer, ptr, n);
        assert.equal(view[0]|view[n-1], 0);
        view.fill(id%255+1);
        assert.equal(e.unlock(id, 0), 0);
        addresses.push(ptr);
        used += Math.ceil(n/4)*4;
        maxSpare = Math.max(maxSpare, after-initial-Math.ceil(used/PAGE));
    }
    for (let i = 0;i<index;i++)
    {
        const ptr = e.lock(i+1, 0, 0, 0x10, 0);
        assert.equal(ptr, addresses[i]);
        const n = byteLengths[i], view = new Uint8Array(e.memory.buffer, ptr, n);
        for (let offset = 0;offset<n;offset += 4096)assert.equal(view[offset], (i+1)%255+1);
        assert.equal(view[n-1], (i+1)%255+1);
        assert.equal(e.unlock(i+1, 0), 0);
        assert.equal(e.release_buffer(i+1), 0);
    }
    assert.deepEqual(stats(),
        { created: index, uploaded: index, released: index, gpuBytes: used, written: used });
    return { initial, final: pages(), calls: grows.length, priorPages, ifCopyBytes: priorPages*PAGE,
        ifCopy16KPages: priorPages*4, maxSpare, extraPages: pages()-initial-Math.ceil(used/PAGE),
        ...stats(), grows };
}
if (isMain(import.meta.url))
{
    const bytes = moduleBytes(), mod = new WebAssembly.Module(bytes);
    /** @type {any} */
    const sizes = {
        approximate: [17, 16, 1, 1, 8, 9, 9, 9, 9].map(n=>n*PAGE),
        small79: Array(79).fill(PAGE),
        small256: Array(256).fill(PAGE),
        single: [512*PAGE],
        irregular: [32, 78, 129, 169, 513, 619, 729, 744, 911, 1033, 1701, 5281].map(n=>n*64),
    };
    if (process.argv[2])
    {
        sizes.trace = JSON.parse(readFileSync(process.argv[2], 'utf8'));
    }
    const output =
        Object.fromEntries(Object.entries(sizes).map(([name, array])=>[name, replay(mod, array)]));
    console.log(JSON.stringify({ sha256: createHash('sha256').update(bytes).digest('hex'),
        engine: process.versions.v8, node: process.version, output }, null, 2));
}
