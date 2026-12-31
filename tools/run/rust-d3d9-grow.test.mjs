/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { instance, moduleBytes, PAGE, replay } from './d3d9-grow-bench.mjs';

const wasm = new WebAssembly.Module(moduleBytes());
const FULL = -3;
/** @param {any} e @param {number} id @param {number} n */
const vertex = (e, id, n)=>e.create_vertex_buffer(id, n, 0, 0, 0);
/** @param {any} e */
const pages = e=>e.memory.buffer.byteLength/PAGE;

test('a stream of small D3D9 mirrors has bounded spare capacity and amortizes growth', ()=>{
    for (const [lengths, steps] of [
        [[17, 16, 1, 1, 8, 9, 9, 9, 9], [32, 64, 96]],
        [Array(79).fill(1), [4, 8, 16, 32, 64, 96]],
        [[512], [512]],
    ])
    {
        const result = replay(wasm, lengths.map(x=>x*PAGE));
        assert.deepEqual(result.grows.map(s=>s.after-result.initial), steps);
        assert.ok(result.maxSpare<=31);
    }
});

test('with a live lock the reserved span is usable but growth and detach remain forbidden', ()=>{
    const { core: e, stats } = instance(wasm);
    const initial = pages(e);
    assert.equal(vertex(e, 1, PAGE), 0);
    const ptr = e.lock(1, 0, 0, 0, 0);
    const view = new Uint8Array(e.memory.buffer, ptr, PAGE);
    view[0] = 23;
    assert.equal(vertex(e, 2, 3*PAGE), 0);
    assert.equal(vertex(e, 3, 4), FULL);
    assert.equal(e.release_buffer(1), -1);
    assert.equal(view.byteLength, PAGE);
    assert.equal(view[0], 23);
    assert.equal(pages(e), initial+4);
    assert.equal(stats().created, 2);
    assert.equal(e.unlock(1, 0), 0);
    assert.equal(vertex(e, 3, 4), 0);
    assert.equal(view.byteLength, 0);
    assert.equal(new Uint8Array(e.memory.buffer)[ptr], 23);
    assert.equal(pages(e), initial+8);
});

test('released intervals zero recycled contents, including dynamic backing stores', ()=>{
    const { core: e } = instance(wasm);
    const initial = pages(e);
    assert.equal(e.create_index_buffer(3, PAGE, 0x200, 101, 0), 0);
    assert.equal(e.add_storage(3, 0x10000, 1), 0);
    assert.equal(e.add_storage(3, 0x20000, 0), 0);
    const a = e.lock(3, 0, 0, 0, 0x20000);
    new Uint8Array(e.memory.buffer, a, PAGE).fill(0x5a);
    assert.equal(e.unlock(3, 0x20000), 0);
    assert.equal(e.release_buffer(3), 0);
    assert.equal(vertex(e, 4, 3*PAGE), 0);
    const b = e.lock(4, 0, 0, 0x10, 0);
    assert.equal(b, initial*PAGE);
    assert.equal(new Uint8Array(e.memory.buffer, b, 3*PAGE).some(v=>v!==0), false);
    assert.equal(e.unlock(4, 0), 0);
    assert.equal(pages(e), initial+4);
});

/**
 * Supply a hard memory maximum in a test-only copy of section 5. All
 * executable code is untouched, including both actual memory.grow calls.
 *
 * @param {number} extra
 */
function limited(extra){
    const src = moduleBytes();
    let at = 8;
    const leb = ()=>{
        let v = 0, shift = 0;
        for (;;)
        {
            const b = src[at++];
            v |= (b&127)<<shift;
            if (!(b&128))
            {
                return v;
            }
            shift += 7;
        }
    };
    while (at<src.length)
    {
        const pos = at, tag = src[at++], len = leb(), end = at+len;
        if (tag===5)
        {
            assert.equal(leb(), 1);
            assert.equal(leb(), 0);
            const min = leb(), max = min+extra;
            assert.equal(at, end);
            assert.ok(min>=128 && max<16384);
            const descriptor =
                Buffer.from([5, 6, 1, 1, (min&127)|128, min>>7, (max&127)|128, max>>7]);
            const bytes = Buffer.concat([src.subarray(0, pos), descriptor, src.subarray(end)]);
            return instance(new WebAssembly.Module(bytes));
        }
        at = end;
    }
    assert.fail('memory section not found');
}

test('if reserve fails, exact minimum is retried and an exhausted module remains usable', ()=>{
    const { core: e, stats } = limited(3);
    const base = pages(e);
    assert.equal(vertex(e, 1, PAGE), 0);
    assert.equal(pages(e), base+1);
    assert.equal(vertex(e, 2, 3*PAGE), FULL);
    assert.equal(vertex(e, 2, 2*PAGE), 0);
    assert.equal(pages(e), base+3);
    assert.equal(vertex(e, 3, 4), FULL);
    assert.equal(stats().created, 2);
    assert.equal(e.release_buffer(1), 0);
    assert.equal(vertex(e, 3, PAGE), 0);
    assert.equal(pages(e), base+3);
});

test('256 MiB private arena ceiling is unchanged, and a request above it does not grow', ()=>{
    const { core: e, stats } = instance(wasm);
    const base = pages(e), cap = 256<<20;
    assert.equal(vertex(e, 1, cap+1), FULL);
    assert.equal(pages(e), base);
    assert.equal(vertex(e, 1, cap-4), 0);
    assert.equal(vertex(e, 2, 4), 0);
    assert.equal(vertex(e, 3, 1), FULL);
    assert.equal(pages(e), base+cap/PAGE);
    assert.equal(stats().gpuBytes, cap);
});
