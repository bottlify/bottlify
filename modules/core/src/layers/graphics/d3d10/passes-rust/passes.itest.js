/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { E_INVALIDARG } from '../constants.js';
import { streamOutWrites } from '../geometry.js';
import { createResources } from '../resources-rust/resources.js';
import { validStreamOutput } from '../streamout.js';
import { patchMost } from '../tessellation.js';
import { tessellate } from '../tessellator.js';
import { createTessellator } from '../tessellator-rust/tessellator.js';
import { PASSES_32, PASSES_64, SOURCE_SHA256 } from './passes.bytes.js';
import { createPasses } from './passes.js';
import { reference, dispatches } from './reference.fixture.js';

const HIGH = 2 ** 32;
const ROOM = 512 << 10;
const ARG = E_INVALIDARG | 0;
const NONE = 0xffffffff;
const DOMAINS = /** @type {const} */ (['isoline', 'tri', 'quad']);

/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */
/** @typedef {ReturnType<typeof harness>} Side */
/** @param {number} at @param {number} n @returns {[number, number, number]} */
const span = (at, n)=>[at >>> 0, Math.floor(at / HIGH), n];
/** @param {number} seed */
const random = seed=>(/** @type {number} */ n)=>{
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / HIGH * n);
};

test('passes builds have just the memory, bases and raw tessellator', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.passes));
    for (const bytes of [PASSES_32, PASSES_64])
    {
        const module = new WebAssembly.Module(/** @type {BufferSource} */ (bytes));
        const imports = WebAssembly.Module.imports(module);
        assert.deepEqual(imports.filter(i=>i.kind !== 'function').map(entry=>entry.name),
            ['memory', '__memory_base', '__table_base']);
        assert.deepEqual(imports.filter(i=>i.kind === 'function'),
            [{ module: 'env', name: 'tessellate', kind: 'function' }]);
        assert.deepEqual(imports.filter(i=>i.kind !== 'function'), [
            { module: 'env', name: 'memory', kind: 'memory' },
            { module: 'env', name: '__memory_base', kind: 'global' },
            { module: 'env', name: '__table_base', kind: 'global' },
        ]);
    }
});

/** @param {Uint32Array} r */
function commands(r){
    const calls = [];
    let at = r[4];
    while (at < r[2])
    {
        const size = r[at + 1];
        assert.ok(size >= 2 && size <= r[2] - at);
        assert.ok([1, 3, 5, 7].includes(r[at]));
        if (r[at] === 5)
        {
            assert.ok(size >= 3 && r[at + 2] !== 0);
        }
        calls.push([...r.subarray(at, at + size)]);
        at += size;
    }
    assert.equal(at, r[2]);
    assert.equal(calls.length, r[3]);
    return calls;
}

/** @param {Run} run @param {number} base */
function harness(run, base, storage = 1 << 27){
    const owner = createPasses(run, storage);
    const { api, word } = owner;
    assert.equal(api.request_words(), 240);
    const table = new Uint8Array(run.memory.buffer, word * 4, owner.bytes);
    const all = new Uint8Array(run.memory.buffer, base, ROOM);
    const raw = base + 64;
    const source = base + 8192;
    const out = base + 16384;
    const data = base + 98304;
    const dest = base + 147456;
    /** @param {number} at @param {number} bytes */
    const view = (at, bytes)=>new Uint8Array(run.memory.buffer, at, bytes);
    /** @param {number} at @param {number} count */
    const words = (at, count)=>new Uint32Array(run.memory.buffer, at, count);
    /** @param {number} answer @param {() => number} call */
    function refused(answer, call){
        const before = table.slice();
        const external = all.slice();
        for (let i = 0; i < 2; i++)
        {
            assert.equal(call(), answer);
            assert.deepEqual(table, before);
            assert.deepEqual(all, external);
        }
    }
    /** @param {number} op @param {number} [flags] */
    function request(op, flags = 0){
        const q = words(raw, 1024).fill(0);
        q.set([op, flags]);
        return q;
    }
    /** @param {number} [at] @param {number} [input] @param {number} [src]
     * @param {number} [len] */
    const record = (at = out, input = 4096, src = 0, len = 32768)=>
        api.record(word, ...span(raw, input), ...span(source, src), ...span(at, len));
    function emit(at = out, src = 0){
        const size = api.required(word, ...span(raw, 4096));
        assert.ok(size >= 4032 && size <= 32768);
        const guard = view(at - 4, size + 8).fill(0xac);
        refused(2, ()=>record(at, 4096, src, size - 1));
        assert.equal(record(at, 4096, src, size), 0);
        const r = words(at, words(at, 3)[2]);
        assert.equal(r[0], 0x50530001);
        assert.ok(r[2] <= size / 4);
        assert.deepEqual(r.subarray(768, 768 + r[5]), words(raw, r[5]));
        assert.ok(guard.subarray(4 + r.byteLength).every(byte=>byte === 0xac));
        assert.ok(guard.subarray(0, 4).every(byte=>byte === 0xac));
        commands(r);
        return r;
    }
    /** @param {Uint32Array} r */
    function ack(r, points = 0, indices = 0, patches = 0){
        assert.equal(api.ack(word, r[1], r[3], points, indices, patches), 0);
    }
    /** @param {Uint32Array} r @param {number} op @param {number} n @param {number} length */
    function resolve(r, op, n, length, a = 0, b = 0){
        /** @param {number} input @param {number} bytes */
        const call = (input, bytes)=>api.resolve(word, r[1], op, a, b,
            ...span(data, input), ...span(dest, bytes));
        if (n)
        {
            refused(3, ()=>call(n - 1, length));
            refused(-2, ()=>api.resolve(word, r[1], op, a, b,
                ...span(data, n), ...span(data, length)));
        }
        refused(2, ()=>call(n, length - 1));
        const before = view(data, n).slice();
        const guard = view(dest + length, 8).fill(0xa6);
        assert.equal(call(n, length), 0);
        assert.deepEqual(view(data, n), before);
        assert.ok(guard.every(byte=>byte === 0xa6));
        return words(dest, length / 4);
    }
    // cold: one gate arena per device and address width.
    return { run, api, word, owner, raw, source, out, data, dest, words, view, table, all,
        request, record, refused, emit, resolve, ack };
}

/** @param {Side} h */
function declarations(h){
    const pick = random(3789);
    const outputs = [15, 12, 3, 5].map((mask, register)=>({
        mask, register, name: 'COLOR', index: register % 2, stream: register >> 1,
        componentType: 3, systemValue: 0, readWriteMask: 0,
    }));
    let accepted = 0;
    for (let n = 0; n < 160; n++)
    {
        const eleven = pick(3) !== 0;
        const vertex = pick(3) === 0;
        const oneStride = !eleven && pick(2) === 1;
        const rasterizedStream = eleven ? [0, 1, 3, 4, NONE][pick(5)] : 0;
        const entries = n % 17 === 0 ? null : Array.from({ length: 1 + pick(4) }, (_, i)=>({
            Stream: eleven ? pick(2) : 0, SemanticName: i && !pick(3) ? null : 'color',
            SemanticIndex: pick(2), StartComponent: pick(2), ComponentCount: 1 + pick(2),
            OutputSlot: pick(4),
        }));
        const strides = pick(2) ? null : [32, 64, 32, [15, 16, 2048, 2052][pick(4)]];
        const q = h.request(6, +eleven * 16 + +vertex * 8 + +oneStride * 32
            + (entries ? 64 : 0));
        q[14] = rasterizedStream;
        q[46] = strides?.length ?? 0;
        q.set(strides ?? [], 47);
        q.set([4, entries?.length ?? 0], 51);
        outputs.forEach((o, i)=>q.set([o.stream, 1, o.index, o.mask, i], 240 + 5 * i));
        entries?.forEach((e, i)=>q.set([e.Stream, e.SemanticName ? 1 : 0, e.SemanticIndex,
            e.StartComponent, e.ComponentCount, e.OutputSlot], 260 + 6 * i));
        if (!validStreamOutput({ outputs, entries, strides, rasterizedStream, eleven, vertex,
            oneStride }))
        {
            h.refused(ARG, ()=>h.record());
            continue;
        }
        accepted++;
        const r = h.emit();
        const js = streamOutWrites({ outputs }, entries ?? [], strides);
        assert.deepEqual([...r.subarray(24, 28)], js.strides);
        const expected = js.writes.flatMap(w=>w.words.flatMap(c=>
            [w.slot, w.stream, c.register, c.component, c.word]));
        assert.deepEqual([...r.subarray(768 + r[5], r[37])], expected);
        h.ack(r);
    }
    assert.ok(accepted > 10 && accepted < 145);
    const q = h.request(6, 32 + 64);
    q.set([1, 8], 46);
    q.set([1, 1], 51);
    q.set([0, 1, 0, 12, 0, 0, 1, 0, 0, 2, 0], 240);
    h.ack(h.emit());
    q[46] = 0;
    h.refused(ARG, ()=>h.record());
    q[250] = 2;
    h.ack(h.emit());

    // Two disjoint writes to slot 2 are legal until a second slot participates.
    const writes = [2, 2, 3].map((slot, start)=>({
        Stream: 0, SemanticName: 'color', SemanticIndex: 0, StartComponent: start,
        ComponentCount: 1, OutputSlot: slot,
    }));
    for (const count of [2, 3])
    {
        const entries = writes.slice(0, count);
        const valid = validStreamOutput({ outputs: outputs.slice(0, 1), entries, strides: null,
            rasterizedStream: 0, eleven: false, vertex: false, oneStride: true });
        assert.equal(valid, count === 2);
        q[47] = 0;
        q.set([1, count], 51);
        q.set([0, 1, 0, 15, 0], 240);
        entries.forEach((e, i)=>q.set([0, 1, 0, e.StartComponent, 1, e.OutputSlot], 245 + 6 * i));
        if (!valid)
        {
            h.refused(ARG, ()=>h.record());
            continue;
        }
        const r = h.emit();
        assert.equal(r[3], 0);
        assert.deepEqual([...r.subarray(24, 28)], [0, 0, 8, 0]);
        assert.deepEqual([...r.subarray(768 + r[5], r[37])], [2, 0, 0, 0, 0, 2, 0, 0, 1, 1]);
        h.ack(r);
    }
}

/** @param {Side} h */
function triangle(h, flags = 16){
    const q = h.request(1, flags);
    q.set([4, 6, 1, 0, 0, 0, 1, 2], 2);
    q.set([3, 3, 3, 1, 1, 1, 1, 0], 28);
    return q;
}

/** @param {Side} h */
function lifetime(h){
    const { api, word, out, raw, refused, record, source, table, words } = h;
    const q = triangle(h, 16 + 2 + 1);
    q.set([4, 1, 32, 57, 2], 16);
    q.set([7, 1, 48, 8], 21);
    words(source, 5).set([6, 2, 3, -2, 7]);
    refused(1, ()=>record(out, 959));
    refused(3, ()=>record(out, 4096, 19));
    refused(-2, ()=>record(raw, 4096, 20));
    refused(-2, ()=>record(word * 4, 4096, 20));
    refused(-2, ()=>record(source, 4096, 20));
    refused(-2, ()=>api.record(word, NONE, NONE, 4, 0, 0, 0, 0, 0, 0));
    if (h.run.address === 'i32')
    {
        refused(-2, ()=>api.record(word, raw, 1, 4096, 0, 0, 0, ...span(out, 32768)));
    }
    refused(-3, ()=>api.record(0, ...span(raw, 4096), 0, 0, 0, 0, 0, 0));
    table[12] ^= 1;
    refused(-3, ()=>record(out, 4096, 20));
    table[12] ^= 1;
    const first = h.emit(out, 20);
    const snapshot = first.slice();
    assert.deepEqual([...first.subarray(384, 391)], [12, 6, 2, 2, 3, NONE - 1, 7]);
    words(source, 5).fill(999);
    assert.deepEqual([...first.subarray(48, 53)], [6, 2, 3, NONE - 1, 7]);
    q[17]++;
    q[20] = 3;
    refused(ARG, ()=>record(out + 40960, 4096, 20));
    q[20] = 0;
    refused(-2, ()=>record(out + 4, 4096, 20));
    refused(-4, ()=>api.ack(word, first[1], first[3] + 1, 0, 0, 0));
    refused(4, ()=>api.close(word));
    assert.throws(()=>h.owner.release(), /outstanding/);
    const second = h.emit(out + 40960, 20);
    assert.ok(second[1] > first[1]);
    assert.equal(second[9], 0);
    q.fill(0x99);
    assert.deepEqual(first, snapshot);
    assert.equal(api.held(word, 7, 1), 2);
    h.ack(second);
    assert.equal(api.held(word, 7, 1), 1);
    refused(-4, ()=>api.ack(word, second[1], second[3], 0, 0, 0));
    assert.deepEqual(first, snapshot);
    first[40]++;
    refused(-3, ()=>api.ack(word, first[1], first[3], 0, 0, 0));
    first[40]--;
    assert.equal(api.end_frame(word), 0);
    assert.equal(api.evict(word), 0);
    const indices = new Uint16Array(h.run.memory.buffer, h.data, 16);
    indices.fill(0);
    indices.set([9, 10, 11, 12, 13, 14], 4);
    const replay = h.resolve(first, 3, 32, 160);
    assert.deepEqual([...replay.subarray(0, 7)], [1, 0, 0, 0, 7, 8, 9]);
    assert.deepEqual(first, snapshot);
    h.ack(first);
    refused(-4, ()=>api.resolve(word, first[1], 3, 0, 0, 0, 0, 0, 0, 0, 0));
}

/** @param {Side} h */
function cuts(h){
    const q = triangle(h);
    q[3] = 600;
    q[4] = 3;
    q[5] = 5;
    q[7] = 9;
    // 4096 bytes hold 85 triangles, so three pieces per instance.
    for (let piece = 0; piece < 9; piece++)
    {
        q[15] = piece;
        const r = h.emit();
        assert.equal(r[7], 9);
        const base = (piece % 3) * 85;
        assert.deepEqual([...r.subarray(40, 47)], [
            Math.min(85, 200 - base) * 3, 1, 5 + base * 3, 0, 9 + Math.floor(piece / 3),
            base, Math.floor(piece / 3),
        ]);
        h.ack(r);
    }
    q[15] = 9;
    h.refused(ARG, ()=>h.record());
    q[15] = 0;
    q[2] = 5;
    h.refused(-5, ()=>h.record());
    q[3] = 32;
    q[4] = 6;
    const r = h.emit();
    assert.equal(r[41], 2);
    assert.equal(r[7], 3);
    h.ack(r);
    q[2] = 13;
    h.refused(-1, ()=>h.record());
    q[2] = 4;
    q[34] = 2;
    h.refused(ARG, ()=>h.record());
    q[34] = 1;
    q[3] = 0;
    h.refused(5, ()=>h.record());
    q[3] = 3;
    q[32] = 0;
    h.refused(ARG, ()=>h.record());
}

/** @param {Uint32Array} r */
function trace(r){
    /** @type {any[]} */
    const result = [];
    /** @type {number[][][]} */
    let groups = [];
    let program = 0;
    for (const c of commands(r))
    {
        if (c[0] !== 5)
        {
            continue;
        }
        const op = c[2];
        if (op === 2)
        {
            result.push([2, c[3], c[5], c[6], c[8], c[9]]);
        }
        if (op === 20)
        {
            program = c[3];
            groups = [];
        }
        if (op === 10 && c[3] < 2)
        {
            const bindings = [];
            for (let i = 5; i < c.length; i += 8)
            {
                assert.ok(c[i + 3] > 0);
                bindings.push([c[i], c[i + 2], c[i + 4], c[i + 5]]);
            }
            assert.equal(bindings.length, c[4]);
            groups[c[3]] = bindings;
        }
        if (op === 21 || op === 22)
        {
            result.push([20, program, op === 21 ? c.slice(3) : [c[3], c[5]], groups]);
        }
    }
    return result;
}

/** @param {Side} h */
function linked(h){
    const js = reference();
    const pick = random(0xa6c76);
    const local = 2 ** 31;
    const set = h.request(3);
    set.set([101, 1, 256, 24], 64);
    const first = h.emit();
    const counterGeneration = first[1];
    assert.deepEqual(trace(first), js.bind(24));
    assert.deepEqual(first.slice(384, 768), js.uploads.get(local + 3));
    h.ack(first);
    for (let i = 0; i < 40; i++)
    {
        if (i === 24)
        {
            js.pipelines.clear();
            assert.equal(h.api.evict(h.word), 0);
        }
        const mode = [1, 2, 3, 6, 7, 9, 10, 14][i % 8];
        const patches = (mode & 1) !== 0;
        const output = (mode & 4) !== 0;
        const gpu = (mode & 8) !== 0;
        const indexed = pick(2) === 1;
        const q = triangle(h, 16 + +indexed + (gpu ? 260 : 0) + (output ? 64 : 0));
        q[2] = patches ? 33 : 4 + pick(2);
        q.set([3 + pick(16), 1 + pick(3), pick(4), indexed ? -2 : 0, pick(7)], 3);
        q.set([104, 1, 256, pick(2) ? 42 : 57, 4], 16);
        q.set([103, 1, 256, 16 + 4 * pick(3), 4 * pick(4)], 80);
        q.set([1, 1], 53);
        q[57] = 1;
        let row = 240;
        if (output)
        {
            q.set([101, 1, 256, NONE], 64);
            q.set([1, 24], 46);
            q.set([1, 1], 51);
            q.set([0, 5, 0, 15, 0, 0, 5, 0, 0, 4, 0], row);
            row += 11;
        }
        q.set([1, 0, 0, 0, 1, 0, 2, 0, 0, 0, 0], row);
        const source = h.words(h.source, 5);
        source.set([0, 2, 3, indexed ? -4 : 7, 8]);
        if (gpu)
        {
            q.set([102, 1, 256, 12, 16, 15], 21);
            q.fill(0, 3, 8);
        }
        const expected = js.draw(q, source, mode);
        const r = h.emit(h.out, gpu && !patches ? 20 : 0);
        assert.equal(r[9], expected.misses, `misses at draw ${i}`);
        assert.deepEqual(trace(r), expected.result, `dispatches at draw ${i}`);
        const calls = commands(r);
        for (const [id, words] of expected.uploads)
        {
            const upload = calls.find(c=>c[0] === 3 && c[2] === id);
            assert.ok(upload);
            assert.equal(upload[6], words.byteLength);
            assert.deepEqual(r.slice(upload[5], upload[5] + words.length), words);
        }
        for (const [id, size, usage] of expected.sizes)
        {
            assert.ok(calls.some(c=>c[0] === 1 && c[2] === 1 && c[3] === id
                && c[5] === size && c[6] === usage), `buffer ${id} at draw ${i}`);
        }
        if (patches)
        {
            assert.equal(r[13], expected.positions);
        }
        if (expected.argsAt !== undefined)
        {
            assert.equal(r[29], expected.argsAt);
        }
        h.ack(r);
    }
    const auto = h.request(4);
    auto[2] = 4;
    auto.set([101, 2, 256, 16, 8], 80);
    auto[8] = 1;
    const r = h.emit();
    assert.deepEqual(trace(r), js.auto());
    assert.deepEqual(r.slice(384, 768), js.uploads.get(local + 3));
    for (const filled of [0, 8, 23, 24, 255])
    {
        h.words(h.data, 1)[0] = filled;
        assert.deepEqual([...h.resolve(r, 5, 4, 16)],
            [Math.floor(Math.max(0, filled - 8) / 16), 1, 0, 0]);
    }
    h.ack(r);
    auto[1] = 8;
    auto[9] = 52;
    const through = h.emit();
    assert.equal(through[8], 4);
    assert.equal(commands(through).at(-1)?.[2], 23);
    h.ack(through);
    auto[14] = NONE;
    const noRaster = h.emit();
    assert.equal(commands(noRaster).at(-1)?.[2], 5);
    h.ack(noRaster);
    h.request(5);
    const stats = h.emit();
    const read = commands(stats).at(-1);
    assert.deepEqual(read, [7, 7, local + 2, counterGeneration, 0, 32, stats[1]]);
    h.ack(stats);
    const end = js.end();
    assert.equal(end.ranges.length, 25);
    assert.equal(h.api.end_frame(h.word), 0);
}

/** @param {Side} h */
async function compute(h){
    const expected = await dispatches();
    const grids = [];
    for (let i = 0; i < 12; i++)
    {
        const q = h.request(2);
        q[12] = 7;
        q.set([i, 2, 1], 3);
        if (!i)
        {
            h.refused(5, ()=>h.record());
        }
        else
        {
            const r = h.emit();
            grids.push(trace(r)[0][2]);
            h.ack(r);
        }
        q[1] = 4;
        q.set([30, 7, 64, 4 * i, 16], 21);
        const r = h.emit();
        grids.push(trace(r)[0][2].slice(1));
        h.ack(r);
    }
    assert.deepEqual(grids, expected);
    const q = h.request(2, 2);
    q[12] = 7;
    q.set([30, 8, 64, 52, 16], 21);
    h.words(h.source, 3).set([7, 5, 2]);
    q[55] = 2;
    q.set([12, 288, 5, 31, 4, 1, 0, 0, 91, 28,
        12, 16, 1, 32, 4, 512, 256, 256, 92, 0], 240);
    const a = h.emit(h.out, 12);
    assert.equal(a[9], 1);
    assert.deepEqual(trace(a), [[20, 1, [7, 5, 2],
        [[[288, 31, 0, 0], [16, 32, 256, 256]]]]]);
    h.ack(a);
    q[244]++;
    const b = h.emit(h.out, 12);
    assert.equal(b[9], 0);
    h.ack(b);
    q[249] = 41;
    const changed = h.emit(h.out, 12);
    assert.equal(changed[9], 1);
    h.ack(changed);
    q[257] = 260;
    h.refused(-5, ()=>h.record(h.out, 4096, 12));
    q[257] = 256;
    q[24] = 53;
    h.refused(ARG, ()=>h.record(h.out, 4096, 12));
    q[24] = 52;
    q[1] = 4;
    q[25] = 0;
    h.refused(-1, ()=>h.record());
    q[1] = 0;
    q.set([65536, 1, 1], 3);
    h.refused(-5, ()=>h.record());
}

/** @param {Side} h */
function strips(h){
    for (const step of [2, 4])
    {
        const q = triangle(h, 17);
        q.set([5, 9, 2, 1, -3, 5], 2);
        q.set([23, 3, 12 * step, step === 2 ? 57 : 42, step], 16);
        q[31] = 2;
        const r = h.emit();
        const values = [0, 0, 1, 2, 3, 4, NONE, 8, 9, 10, 11, 0];
        const indices = step === 2 ? Uint16Array.from(values) : Uint32Array.from(values);
        h.view(h.data, indices.byteLength).set(new Uint8Array(indices.buffer));
        const rows = h.resolve(r, 3, indices.byteLength, 28 * 40);
        const positions = [[1, 2, 3], [3, 2, 4], null, null, null, [8, 9, 10], [10, 9, 11]];
        for (let i = 0; i < 28; i++)
        {
            const prim = (i >> 1) % 7;
            const vertices = positions[prim];
            assert.deepEqual([...rows.subarray(10 * i, 10 * i + 10)], [
                vertices ? 1 : 0, prim, Math.floor(i / 14), i % 2,
                ...(vertices?.map(x=>(x - 3) >>> 0) ?? [0, 0, 0]), 0, 0, 0,
            ]);
        }
        h.ack(r);
    }
    const q = triangle(h, 16 + 4 + 256 + 512);
    q.set([41, 5, 64, 0, 16, 9, 2], 21);
    h.words(h.source, 4).set([0, 1, 2, 0]);
    const r = h.emit(h.out, 16);
    const rows = h.resolve(r, 3, 0, 6 * 40, 6, 1);
    assert.deepEqual([...rows.filter((_, i)=>i % 10 === 0)], [1, 1, 0, 0, 0, 0]);
    h.ack(r);
}

/** @param {Side} h */
function streamed(h){
    const q = triangle(h, 16 + 64);
    q.set([1, 1, 1], 2);
    q[14] = 1;
    q.set([1, 3, 5, 1, 1, 1, 2, 3, 1], 28);
    q.set([2, 12, 4], 46);
    q.set([2, 3], 51);
    q.set([111, 1, 64, 0, 112, 2, 24, 0], 64);
    q.set([3, 9, 0, 15, 0, 1, 9, 0, 15, 0,
        3, 9, 0, 0, 1, 0, 3, 0, 0, 0, 2, 0, 1, 9, 0, 3, 1, 1], 240);
    const r = h.emit();
    assert.equal(r[18], 3);
    assert.equal(r[20], 1);
    const draw = commands(r).find(c=>c[0] === 5 && c[2] === 24);
    assert.equal(draw?.[5], r[29] + 32);
    const input = h.words(h.data, 18).fill(0);
    input.set([2, 1, 0, 0, 5, 5, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 0, 0]);
    h.words(h.dest, 54).fill(NONE);
    const lists = h.resolve(r, 4, 72, 216);
    assert.deepEqual([...lists.subarray(0, 6)], [6, 1, 0, 0, 0, 2]);
    assert.deepEqual([...lists.subarray(8, 14)], [3, 1, 9, 0, 0, 1]);
    assert.deepEqual([...lists.subarray(32, 42)], [0, 0, 0, 0, 0, 1, 2, 2, 1, 3]);
    assert.deepEqual([...lists.subarray(45, 48)], [7, 8, 9]);
    const stream = h.words(h.data, 90);
    stream.set(lists.subarray(0, 32));
    stream.set(lists.subarray(36), 32);
    for (let i = 0; i < 40; i++)
    {
        stream[50 + i] = 100 + i;
    }
    const before = h.words(h.dest, 34).fill(0xabababab);
    before.fill(0, 0, 12);
    before[8] = 4;
    before[9] = 12;
    const expected = before.slice();
    expected.set([1, 1], 2);
    expected.set([1, 2, 40, 24], 6);
    expected[13] = 100;
    expected[16] = 104;
    expected[19] = 108;
    expected.set([131, 135, 139], 31);
    stream[32] = 10;
    h.refused(ARG, ()=>h.api.resolve(h.word, r[1], 6, 0, 0,
        ...span(h.data, 360), ...span(h.dest, 136)));
    stream[32] = 0;
    assert.deepEqual(h.resolve(r, 6, 360, 136), expected);
    h.ack(r);
    q[34] = 1;
    h.refused(ARG, ()=>h.record());
    q[34] = 2;
    q[68] = q[64];
    h.refused(ARG, ()=>h.record());
}

/** @param {Side} h */
function indirectPatches(h){
    const q = h.request(1, 5);
    q.set([35, 0, 0, 0, 0, 0, 1, 0, 4, 5], 2);
    q.set([7, 2, 64, 42, 4, 8, 3, 64, 16, 16], 16);
    q.set([3, 4, 1, 1, 2, 2, 0], 39);
    q[56] = 2;
    const r = h.emit();
    const source = h.words(h.data, 5);
    source.set([13, 2, 5, -2, 7]);
    h.words(h.dest, 384).fill(0xa7);
    const block = h.resolve(r, 1, 20, 1536);
    assert.deepEqual([...block.subarray(0, 8)], [24, 12, 4, 4, 5, NONE - 1, 7, 0]);
    assert.deepEqual([...block.subarray(128, 132)], [8, 4, 33800, 196608]);
    assert.deepEqual([...block.subarray(320, 327)], [1, 1, 1, 0xa7, 1, 1, 1]);
    assert.equal(block[336], 8);
    source.fill(NONE);
    h.resolve(r, 1, 20, 1536);
    assert.equal(block[128], 1024);
    assert.equal(block[336], NONE);
    h.ack(r, 90000, 400000, 1500);
    const next = h.emit();
    assert.deepEqual([...next.subarray(32, 35)], [131072, 524288, 2048]);
    h.ack(next);
    q[9] = 3;
    h.refused(-1, ()=>h.record());
}

/** @param {Side} h */
function subdivision(h){
    const cpu = createTessellator(h.run);
    const pick = random(712315);
    const xy = h.dest + 4096;
    const list = h.dest + 65536;
    const count = 9;
    try
    {
        for (let n = 0; n < 48; n++)
        {
            const domain = Math.floor(n / 16);
            const partition = (n >> 2) % 4;
            const output = n % 4;
            const q = h.request(1);
            q.set([33, count, 1, 0, 0, 0, 1, 0, 2, 3], 2);
            q.set([1, 1, 1, 1, 2, domain, partition], 39);
            q[56] = output;
            const r = h.emit();
            const most = patchMost(DOMAINS[domain], partition, output);
            assert.deepEqual([...r.subarray(14, 16)], [most.points, most.indices]);
            const input = h.words(h.data, 12 * count).fill(0);
            const patches = [];
            for (let i = 0; i < count; i++)
            {
                const f = Array.from({ length: 6 }, ()=>pick(64) / 8);
                if (i === 0)
                {
                    f[0] = NaN;
                }
                input.set([domain, partition, output], 12 * i);
                input.set(new Uint32Array(Float32Array.from(f).buffer), 12 * i + 4);
                patches.push(tessellate(DOMAINS[domain], partition, output, f));
            }
            const jobs = h.resolve(r, 2, 48 * count, 32 + 64 * count, count);
            input.fill(0xffffffff);
            let p = 0;
            let k = 0;
            for (const [i, patch] of patches.entries())
            {
                const at = 8 + i * 16;
                assert.deepEqual([...jobs.subarray(at + 12, at + 16)],
                    [patch.points.length / 2, patch.indices.length, p, k]);
                assert.equal(cpu.tessellate(domain, partition, output,
                    ...span(h.dest + at * 4 + 16, 24), ...span(xy + p * 8, patch.points.byteLength),
                    ...span(list + k * 4, patch.indices.byteLength)), 0);
                assert.deepEqual(h.view(xy + p * 8, patch.points.byteLength),
                    new Uint8Array(patch.points.buffer));
                assert.deepEqual(h.view(list + k * 4, patch.indices.byteLength),
                    new Uint8Array(patch.indices.buffer));
                p += patch.points.length / 2;
                k += patch.indices.length;
            }
            assert.deepEqual([...jobs.subarray(0, 6)], [k, 1, 0, 0, p, k]);
            h.ack(r);
        }
        const q = h.request(1);
        q.set([33, 20, 1, 0, 0, 0, 1, 0, 2, 3], 2);
        q.set([1, 1, 1, 1, 2, 2, 0], 39);
        q[56] = 2;
        const r = h.emit();
        const input = h.words(h.data, 240).fill(0x42800000);
        for (let i = 0; i < 20; i++)
        {
            input.set([2, 0, 2], i * 12);
        }
        const jobs = h.resolve(r, 2, 960, 1312, 20);
        assert.equal(jobs[0], 10 * 24576);
        assert.equal(jobs[5], 20 * 24576);
        assert.equal(jobs[8 + 16 * 9 + 4], 0x42800000);
        assert.equal(jobs[8 + 16 * 10 + 4], 0);
        h.ack(r);
    }
    finally
    {
        cpu.release();
    }
}

/** @param {Side} h */
function identities(h){
    const pool = h.run.place(1024, { name: 'pool' });
    const owner = createResources(h.run, { pool, slots: 4, size: 1024, api: 11, level: 0xb000 });
    try
    {
        h.words(h.source, 6).set([64, 0, 2, 0, 0, 0]);
        assert.equal(owner.create(1, ...span(h.source, 24), 0, 64), 0);
        const id = owner.lastId();
        const q = h.request(1, 1);
        q.set([4, 3, 1, 2, -1, 5, 1], 2);
        q.set([id, owner.revision(id), 64, 57, 0], 16);
        const first = h.emit();
        assert.deepEqual(commands(first).at(-1), [5, 8, 15, 3, 1, 2, NONE, 5]);
        const before = first.slice();
        h.words(h.source, 16).fill(7);
        assert.equal(owner.update(id, 0, 0, 0, 0, ...span(h.source, 64), 64, 64), 0);
        q[17] = owner.revision(id);
        const second = h.emit(h.out + 40960);
        assert.deepEqual(commands(first).at(-2), [5, 7, 13, id, 1, 57, 0]);
        assert.deepEqual(commands(second).at(-2), [5, 7, 13, id, 2, 57, 0]);
        assert.deepEqual(first, before);
        assert.equal(h.api.held(h.word, id, 1), 1);
        assert.equal(h.api.held(h.word, id, 2), 1);
        h.ack(first);
        assert.equal(h.api.held(h.word, id, 1), 0);
        assert.equal(h.api.held(h.word, id, 2), 1);
        h.ack(second);
        assert.equal(owner.reference(id, 2), 0);
    }
    finally
    {
        owner.dispose();
        h.run.give(pool);
    }
}

/** @param {Side} h */
function maximumRows(h){
    // Stress the record format independently of limits on real shader signatures.
    const n = 512;
    const q = h.words(h.dest, 240 + n * (5 + 6 + 4 + 7 + 10)).fill(0);
    q.set(triangle(h, 16 + 64).subarray(0, 240));
    q[13] = 77;
    q.fill(n, 51, 56);
    q[57] = 1;
    for (let i = 0; i < n; i++)
    {
        q.set([0, i + 1, 0, 15, 0], 240 + 5 * i);
        q.set([0, i + 1, 0, 0, 4, i % 4], 240 + 5 * n + 6 * i);
        q.set([i + 1, 0, 0, 0], 240 + 11 * n + 4 * i);
        q.set([i + 1, 0, 41, i % 30, 0, 0, 0], 240 + 15 * n + 7 * i);
        q.set([8 + (i % 2), i >> 1, 1, i + 1, 1, 16, 0, 16, 0, 0], 240 + 22 * n + 10 * i);
    }
    const input = span(h.dest, q.byteLength);
    const size = h.api.required(h.word, ...input);
    assert.equal(size, 151488);
    const at = h.dest + q.byteLength + 4;
    const guard = h.view(at - 4, size + 8).fill(0xac);
    /** @param {number} bytes */
    const record = bytes=>h.api.record(h.word, ...input, ...span(h.source, 0), ...span(at, bytes));
    q[55]++;
    assert.equal(h.api.required(h.word, ...input), 0);
    h.refused(-5, ()=>record(size));
    q[55]--;
    h.refused(2, ()=>record(size - 1));
    assert.equal(record(size), 0);
    const r = h.words(at, h.words(at, 3)[2]);
    assert.ok(r.byteLength <= size);
    assert.deepEqual(r.subarray(768, 768 + r[5]), q);
    assert.equal(r[23], 4 * n);
    assert.equal(r[36], n);
    assert.equal(r[4], 768 + q.length + 24 * n);
    const groups = commands(r).filter(c=>c[0] === 5 && c[2] === 10 && c[3] === 0);
    assert.deepEqual(groups.map(c=>c[4]).slice(0, 2), [256, 256]);
    assert.ok(guard.subarray(0, 4).every(byte=>byte === 0xac));
    assert.ok(guard.subarray(4 + r.byteLength).every(byte=>byte === 0xac));
    h.ack(r);
}

/** @param {Side} h */
function pressure(h){
    const q = h.request(3);
    q.set([451, 1, 512, NONE], 64);
    const slots = [];
    for (let i = 0; i < 32; i++)
    {
        const at = h.dest + i * 8192;
        assert.equal(h.record(at), 0);
        const r = h.words(at, 4);
        assert.equal(r[3], 0);
        slots.push(r);
    }
    h.refused(4, ()=>h.record());
    for (const r of slots.reverse())
    {
        h.ack(r);
    }
    q[67] = 0;
    const set = h.emit();
    assert.equal(set[386], 1);
    h.ack(set);
}

/** @param {Side} h */
function passThrough(h){
    const q = triangle(h, 16 + 8 + 64);
    q.set([2, 8, 2, 14, 0, 3], 2);
    q[9] = 56;
    q[13] = 39;
    q.set([1, 1, 1, 2], 51);
    q[57] = 1;
    q.set([102, 3, 32, 4], 64);
    q.set([91, 4, 64, 32, 2], 85);
    q.set([0, 1, 0, 15, 0, 0, 1, 0, 0, 4, 0, 2, 0, 0, 0,
        3, 0, 61, 1, 4, 0, 0, 2, 0, 2, 1, NONE, 1, 0], 240);
    const a = h.emit();
    assert.deepEqual([...a.subarray(16, 23)], [8, 4, 8, 2, NONE, 2, 2]);
    assert.deepEqual([...a.subarray(a[37], a[37] + 4)], [1, 0, 8, 2]);
    assert.deepEqual([...a.subarray(392, 394)], [2, 0]);
    assert.deepEqual(commands(a).at(-1), [5, 7, 14, 8, 2, 14, 3]);
    h.ack(a);
    q[83] = 48;
    const b = h.emit();
    assert.equal(b[9], 0);
    h.ack(b);
    q[2] = 1;
    const c = h.emit();
    assert.ok(c[9] >= 4);
    h.ack(c);
    q[14] = NONE;
    const silent = h.emit();
    assert.equal(silent[19], 0);
    assert.equal(trace(silent).length, 6);
    h.ack(silent);
    q[262] = 7;
    h.refused(ARG, ()=>h.record());
}

for (const width of ['i32', 'i64'])
{
    test(`D3D passes on Cellar ${width}, link, record, play and retire`, async()=>{
        const wide = width === 'i64';
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 } });
        try
        {
            assert.equal(run.address, width);
            let base = run.place(ROOM, { name: 'trial' });
            if (wide)
            {
                const far = run.place(HIGH - 65536, { reaching: true });
                run.reach(far, HIGH - far - ROOM, HIGH - far + ROOM);
                base = HIGH - 512;
            }
            const h = harness(run, base);
            declarations(h);
            linked(h);
            lifetime(h);
            await compute(h);
            strips(h);
            passThrough(h);
            streamed(h);
            subdivision(h);
            indirectPatches(h);
            identities(h);
            pressure(h);
            maximumRows(h);
            h.owner.release();
            h.owner.release();
            assert.equal(h.api.end_frame(h.word), -3);
            const small = harness(run, base, 4096);
            cuts(small);
            small.owner.release();
        }
        finally
        {
            run.close();
        }
    });
}
