/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { filledIndices } from '../../modules/core/src/layers/graphics/d3d8/render.js';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { coreAlone } from '../lib/d3d9-core-alone.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
/** @param {string} name @param {...any} args */
const record = (name, ...args)=>[commandSlot(name), 8 + 4 * args.length, ...args];
/** @param {number} type @param {number} base @param {number} start @param {number} n */
const draw = (type, base, start, n)=>record('DrawIndexedPrimitive', type, base, 0, 65536, start, n);

/** @param {any} indices */
function fixture(indices, { vertices = 65536, offset = 0, wide = false } = {}){
    /** @type {any[]} */
    const log = [];
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>
        [m.name, (/** @type {any[]} */ ...args)=>log.push([m.name, ...args])]));
    const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
    assert.equal(core.reset(32, 32), 0);
    /** @param {any} records */
    const send = (records, live = false)=>{
        const words = Uint32Array.from(records.flat());
        new Uint32Array(core.memory.buffer, core.input(), words.length).set(words);
        return live ? core.replay_objects(words.byteLength, 0) : core.replay(words.byteLength);
    };
    const Type = wide ? Uint32Array : Uint16Array;
    const stride = 20;
    assert.equal(core.create_vertex_buffer(17, vertices * stride, 0, 0, 0), 0);
    assert.equal(core.create_index_buffer(18, indices.length * Type.BYTES_PER_ELEMENT,
        0, wide ? 102 : 101, 0), 0);
    const ptr = core.lock(18, 0, 0, 0);
    assert.ok(ptr > 0);
    const original = new Type(core.memory.buffer, ptr, indices.length);
    original.set(indices);
    assert.equal(core.unlock(18), 0);
    assert.equal(send([record('SetFVF', 0x44), record('BeginScene'),
        record('SetStreamSource', 0, 17, offset, stride), record('SetIndices', 18)]), 4);
    log.length = 0;
    const draws = ()=>log.filter(row=>row[0] === 'draw');
    /** @param {any} row */
    const expanded = row=>{
        const [, , , , index, format, count] = row;
        assert.equal(format, 2);
        assert.equal(row.at(-3), 0, 'use the arena, not the original index buffer');
        assert.equal(row.at(-2), 0, 'the selected span starts at its first copied element');
        assert.ok(log.some(([name, , bytes, from])=>name === 'upload' &&
            index >= from && index + count * 4 <= from + bytes));
        return [...new Uint32Array(core.memory.buffer, core.input() + index, count)];
    };
    return { send, log, draws, expanded, original };
}

test('Wine triangle strip preserves vertex 65535 and the source buffer', ()=>{
    const indices = [0, 1, 65535, 2];
    const { send, draws, expanded, original } = fixture(indices);
    assert.equal(send([draw(5, 0, 0, 2)], true), 1);
    const [row] = draws();
    assert.equal(row[1] & 15, 3 | (2 << 2), 'triangle strip with uint32 pipeline format');
    assert.deepEqual(expanded(row), indices);
    assert.deepEqual([...original], indices);
    assert.equal(row.at(-1), 0);
});

test('only affected strip spans widen, even at unaligned SIMD boundaries', ()=>{
    const indices = [65535, 1, 2, 3, 4, 5, 6, 7, 8, 65535, 10, 11];
    const { send, draws, expanded } = fixture(indices);
    assert.equal(send([draw(5, 0, 1, 6), draw(3, 0, 3, 8), draw(4, 0, 0, 1)]), 3);
    const [plain, line, list] = draws();
    assert.equal(plain[1] & 15, 3 | (1 << 2));
    assert.deepEqual([plain[5], ...plain.slice(-3)], [1, 2, 1, 0]);
    assert.equal(line[1] & 15, 1 | (2 << 2));
    assert.deepEqual(expanded(line), indices.slice(3, 12));
    assert.equal(list[1] & 15, 2);
    assert.deepEqual([list[5], ...list.slice(-3)], [1, 2, 0, 0]);
});

test('positive base, stream offset and negative base are each applied once', ()=>{
    const indices = [65532, 65533, 65535, 65534];
    const { send, draws, expanded } = fixture(indices, { vertices: 65539, offset: 20 });
    assert.equal(send([draw(5, 2, 0, 2), draw(5, -65533, 0, 2), draw(6, -65533, 0, 2)]), 3);
    const [positive, negative, fan] = draws();
    assert.deepEqual(expanded(positive), indices);
    assert.equal(positive.at(-1), 3);
    assert.deepEqual(expanded(negative), [0, 1, 3, 2]);
    assert.equal(negative.at(-1), 0);
    assert.deepEqual(expanded(fan), [0, 1, 3, 0, 3, 2]);
    assert.equal(fan.at(-1), 0);
    assert.equal(fan[1] & 15, 2);
});

test('uint32 strip already treats 65535 as a vertex', ()=>{
    const { send, draws } = fixture([1, 65535, 3, 2], { wide: true });
    assert.equal(send([draw(5, 0, 0, 2)]), 1);
    const [row] = draws();
    assert.equal(row[1] & 15, 3 | (2 << 2));
    assert.deepEqual([row[5], ...row.slice(-3)], [2, 2, 0, 0]);
});

test('a strip of no vertex there is, or past its indices, rolls the batch back', ()=>{
    const { send, log } = fixture([0, 1, 65535, 2]);
    for (const bad of [draw(5, 65536, 0, 2), draw(5, -65536, 0, 2), draw(5, 0, 1, 2)])
    {
        assert.equal(send([draw(5, 0, 0, 2), bad], true), -1);
        assert.deepEqual(log, []);
    }
});

test('live replay accounts for widened strips when splitting the upload arena', ()=>{
    const indices = Array(16384).fill(1);
    indices[8191] = 65535;
    const { send, log, draws } = fixture(indices);
    const records = Array(36).fill(draw(5, 0, 0, indices.length - 2));
    assert.equal(send([...records, [0xffffffff, 8]], true), -2);
    assert.deepEqual(log, []);
    assert.equal(send(records, true), records.length);
    assert.equal(draws().length, records.length);
    assert.ok(log.filter(row=>row[0] === 'submit').length >= 2);
    for (const row of draws())
    {
        assert.deepEqual([row[5], row[6], ...row.slice(-3)], [2, indices.length, 0, 0, 0]);
    }
});

test('FLAT strips and fans preserve first colors, winding and signed base', ()=>{
    const indices = [42, 65532, 65533, 65535, 65534];
    const { send, draws, expanded, original } = fixture(indices);
    /** @param {any} value */
    const mode = value=>record('SetRenderState', 9, value);
    assert.equal(send([mode(1), draw(5, -65532, 1, 2), draw(6, -65532, 1, 2),
        record('DrawPrimitive', 5, 3, 2), mode(2), draw(5, 0, 1, 2),
        mode(3), draw(5, 0, 1, 2)], true), 8);
    const [strip, fan, direct, smooth, phong] = draws();
    for (const row of [strip, fan, direct])
    {
        assert.equal(row[1] & 15, 2);
        assert.equal(row.at(-1), 0);
        assert.ok(row[1] & (1 << 28));
    }
    assert.deepEqual(expanded(strip), [0, 1, 3, 1, 2, 3]);
    assert.deepEqual(expanded(fan), [1, 3, 0, 3, 2, 0]);
    assert.deepEqual(expanded(direct), [3, 4, 5, 4, 6, 5]);
    assert.deepEqual([...original], indices);
    assert.equal(smooth[1], phong[1]);
    assert.equal(smooth[1] & (1 << 28), 0);
    assert.equal(smooth[1] & 15, 3 | (2 << 2));
});

test('FLAT UP preserves the first vertex of each strip triangle for all index widths', ()=>{
    const { send, draws, expanded } = fixture([0, 1, 2, 3]);
    const vertices = Array(4 * 5).fill(0);
    const ids = [3, 1, 0, 2];
    const narrow = new Uint32Array(Uint16Array.from(ids).buffer);
    /** @param {number} type @param {any} indices */
    const indexed = (type, indices)=>record('DrawIndexedPrimitiveUP', 5, 0, 4, 2,
        1, type, 1, 20, ...indices, ...vertices);
    assert.equal(send([record('SetRenderState', 9, 1),
        record('DrawPrimitiveUP', 5, 2, 1, 20, ...vertices),
        indexed(101, narrow), indexed(102, ids)]), 4);
    const [plain, short, wide] = draws();
    assert.deepEqual(expanded(plain), [0, 1, 2, 1, 3, 2]);
    assert.deepEqual(expanded(short), [3, 1, 0, 1, 2, 0]);
    assert.deepEqual(expanded(wide), expanded(short));
});

test('triangles filled as lines or points are the list JavaScript makes of them', ()=>{
    const indices = [9, 4, 7, 2, 8, 5, 3];
    const { send, draws, expanded, log } = fixture(indices);
    // D3DFILL_POINT and _WIREFRAME, each in the pipeline key's topology bits.
    for (const [fill, topology] of [[1, 3 << 2], [2, 0]])
    {
        for (const [type, count, named] of [[4, 2, 6], [5, 5, 7], [6, 5, 7]])
        {
            log.length = 0;
            assert.equal(send([record('SetRenderState', 8, fill), draw(type, 0, 0, count)]), 2);
            const [row] = draws();
            assert.equal(row[1] & 15, topology);
            assert.deepEqual(expanded(row),
                [...filledIndices(type, Uint16Array.from(indices.slice(0, named)), fill)]);
        }
    }
    log.length = 0;
    assert.equal(send([draw(3, 0, 0, 4)]), 1);
    assert.equal(draws()[0][5], 1, 'a line is no triangle: drawn by its own indices');
});

test('bytes brought for a mirror are put over it from the first that differs to the last', ()=>{
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>[m.name, ()=>0]));
    const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
    const memory = new Uint8Array(core.memory.buffer);
    const from = core.texels(), to = core.input();
    for (const length of [1, 15, 16, 17, 47, 64])
    {
        const was = Uint8Array.from({ length }, (_, k)=>k * 7);
        for (let first = 0; first < length; first++)
        {
            for (let last = first; last < length; last++)
            {
                memory.set(was, to);
                memory.set(was, from);
                memory[from + first] ^= 1;
                memory[from + last] ^= 2;
                assert.equal(core.merge_bytes(to, from, length), first);
                assert.equal(core.merged_end(), last + 1);
                assert.deepEqual(memory.slice(to, to + length), memory.slice(from, from + length));
                assert.equal(core.merge_bytes(to, from, length), -1);
            }
        }
    }
});
