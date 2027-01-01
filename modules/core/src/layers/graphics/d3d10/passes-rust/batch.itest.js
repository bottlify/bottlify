/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bufferReaching, createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { E_INVALIDARG } from '../constants.js';
import { tessellate } from '../tessellator.js';
import { SOURCE_SHA256 as EMITTER } from '../tessellator-rust/tessellator.bytes.js';
import { bindingTrials } from './binding.fixture.js';
import { PASSES_32, PASSES_64, SOURCE_SHA256 } from './passes.bytes.js';
import { createPasses } from './passes.js';
import { reference } from './reference.fixture.js';

const HIGH = 2 ** 32;
const ROOM = 3 << 20;
const LOCAL = 2 ** 31;
const ARG = E_INVALIDARG | 0;
const DOMAINS = /** @type {const} */ (['isoline', 'tri', 'quad']);
const EPS = 2 ** -17;
const SPECIAL = [NaN, -Infinity, -0, 0, 2 ** -149, 2 ** -126, 1, 1 + EPS,
    1 + EPS + 2 ** -23, 3 + 3 * EPS, 62.999, 63, 64, 87, Infinity];

/** @typedef {[number, number, number]} Span */
/** @typedef {ReturnType<typeof setup>} Side */
/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */
/** @param {number} at @param {number} n @returns {Span} */
const span = (at, n)=>[at >>> 0, Math.floor(at / HIGH), n];
const none = span(0, 0);

/** The module descriptor omits the function type. Read its type index in the binary.
 * @param {Uint8Array} code */
function signature(code){
    let at = 8;
    function number(){
        let value = 0;
        for (let scale = 1; at < code.length; scale *= 128)
        {
            const b = code[at++];
            value += (b & 127) * scale;
            if (b < 128)
            {
                return value;
            }
        }
        throw new Error('incomplete module');
    }
    /** @type {number[][][]} */
    const types = [];
    let functions = 0;
    while (at < code.length)
    {
        const section = number();
        const length = number();
        const end = at + length;
        assert.ok(![4, 9, 11, 12].includes(section), 'no table, elements or data');
        if (section === 1)
        {
            for (let n = number(); n; n--)
            {
                assert.equal(number(), 96);
                const args = Array.from({ length: number() }, number);
                types.push([args, Array.from({ length: number() }, number)]);
            }
        }
        if (section === 2)
        {
            assert.equal(number(), 4);
            for (let i = 0; i < 4; i++)
            {
                for (let name = 0; name < 2; name++)
                {
                    const bytes = number();
                    at += bytes;
                }
                const kind = number();
                if (kind === 0)
                {
                    functions++;
                    assert.deepEqual(types[number()], [new Array(13).fill(127), [127]]);
                }
                else if (kind === 2)
                {
                    const flags = number();
                    assert.ok(flags & 2);
                    number();
                    number();
                }
                else
                {
                    assert.equal(kind, 3);
                    assert.ok([126, 127].includes(number()));
                    assert.equal(number(), 0);
                }
            }
            assert.equal(at, end);
        }
        at = end;
    }
    assert.equal(functions, 1);
}

test('the only pass call crosses directly to the shared tessellator', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.passes));
    assert.equal(EMITTER, sourceDigest(PARTS.tessellator));
    for (const code of [PASSES_32, PASSES_64])
    {
        const module = new WebAssembly.Module(/** @type {BufferSource} */ (code));
        const imports = WebAssembly.Module.imports(module);
        assert.deepEqual(imports.filter(i=>i.kind === 'function'),
            [{ module: 'env', name: 'tessellate', kind: 'function' }]);
        assert.deepEqual(imports.map(i=>i.name).sort(),
            ['__memory_base', '__table_base', 'memory', 'tessellate']);
        signature(code);
    }
});

/** @param {Run} run @param {number} base */
function setup(run, base){
    const passes = createPasses(run);
    const { api, word, cpu, linkBytes } = passes;
    /** @param {number} at @param {number} n */
    const bytes = (at, n)=>new Uint8Array(bufferReaching(run.memory, at + n), at, n);
    /** @param {number} at @param {number} n */
    const words = (at, n)=>new Uint32Array(bufferReaching(run.memory, at + n * 4), at, n);
    const areas = [bytes(base, ROOM), bytes(word * 4, passes.bytes), bytes(cpu * 4, linkBytes)];
    /** @param {number} answer @param {() => number} call */
    function unchanged(answer, call){
        const before = areas.map(area=>area.slice());
        for (let i = 0; i < 2; i++)
        {
            assert.equal(call(), answer);
            areas.forEach((area, j)=>assert.deepEqual(area, before[j]));
        }
    }
    const q = words(base + 4096, 512);
    const record = base + 16384;
    const hull = base + 65;
    const jobs = base + 8193;
    const dst = base + 262145;
    function emit(at = record){
        const request = span(q.byteOffset, q.byteLength);
        const size = api.required(word, ...request);
        assert.ok(size > 0 && size < 32768);
        assert.equal(api.record(word, ...request, ...none, ...span(at, size)), 0);
        return words(at, words(at, 3)[2]);
    }
    /** @param {Uint32Array} r */
    function ack(r){
        const a = r[57];
        assert.equal(api.ack(word, r[1], r[3], a ? r[a + 4] : 0, a ? r[a + 5] : 0, 0), 0);
    }
    // cold: one arena and owner per width for the differential program.
    return { api, word, cpu, passes, base, run, areas, bytes, words, unchanged, q,
        record, hull, jobs, dst, emit, ack };
}

/** @param {Uint32Array} r */
function calls(r){
    const result = [];
    let at = r[4];
    while (at < r.length)
    {
        const n = r[at + 1];
        assert.ok(n >= 3 && at + n <= r.length);
        result.push([...r.subarray(at, at + n)]);
        at += n;
    }
    assert.equal(at, r[2]);
    assert.equal(result.length, r[3]);
    return result;
}

/** @param {Side} h @param {Uint32Array} r @param {number} count */
function failures(h, r, count){
    const { hull, jobs, api, word, dst, unchanged, bytes, cpu } = h;
    const input = span(hull, count * 48);
    const scan = span(jobs, 32 + count * 64);
    const size = api.cpu_batch(word, r[1], count, 0, ...input, ...scan, ...none);
    assert.ok(size > 4000);
    const grant = span(dst, size);
    const call = (src = input, schedule = scan, out = grant, n = count, phase = 1)=>
        api.cpu_batch(word, r[1], n, phase, ...src, ...schedule, ...out);
    unchanged(size, ()=>call(input, scan, none, count, 0));
    unchanged(ARG, ()=>call(input, scan, grant, r[10] + 1));
    if (r[35] && !count)
    {
        unchanged(3, ()=>call(input, scan, grant, 1));
    }
    unchanged(ARG, ()=>call(input, scan, grant, count, 2));
    unchanged(1, ()=>call(input, span(jobs, scan[2] - 1)));
    unchanged(2, ()=>call(input, scan, span(dst, size - 1)));
    unchanged(2, ()=>call(input, scan, none));
    unchanged(-2, ()=>call(input, scan, span(jobs + scan[2] - 1, size)));
    unchanged(-2, ()=>call(input, scan, span(r.byteOffset, size)));
    unchanged(-2, ()=>call(input, scan, span(cpu * 4, size)));
    unchanged(-2, ()=>call(input, scan, span(word * 4, size)));
    unchanged(-2, ()=>call(input, scan, [0xffffffff, 0xffffffff, size]));
    unchanged(-2, ()=>call(input, span(cpu * 4, scan[2])));
    unchanged(-4, ()=>api.cpu_batch(word, r[1] + 123, count, 1, ...input, ...scan, ...grant));
    if (count)
    {
        unchanged(3, ()=>call(span(hull, input[2] - 1)));
        unchanged(-2, ()=>call(span(jobs, input[2])));
        unchanged(-2, ()=>call(input, scan, span(hull, size)));
        const last = hull + input[2] - 48;
        for (const off of [0, 4, 8])
        {
            bytes(last + off, 1)[0] ^= 1;
            unchanged(ARG, ()=>call());
            bytes(last + off, 1)[0] ^= 1;
        }
    }
    for (const at of [jobs, jobs + 16, ...(count ? [jobs + scan[2] - 4,
        jobs + scan[2] - 16, jobs + scan[2] - 48] : [])])
    {
        bytes(at, 1)[0] ^= 1;
        unchanged(-4, ()=>call());
        bytes(at, 1)[0] ^= 1;
    }
    bytes(cpu * 4, 1)[0] ^= 1;
    unchanged(-3, ()=>call());
    bytes(cpu * 4, 1)[0] ^= 1;
    r[12]++;
    unchanged(-4, ()=>call());
    r[12]--;
    assert.throws(()=>h.passes.release(), /outstanding/);
}

/** @param {Side} h @param {Uint32Array} r @param {number[][]} factors
 * @param {boolean} supplied @param {boolean} edges */
function complete(h, r, factors, supplied, edges){
    const { api, word, bytes, dst, hull, jobs, cpu, unchanged } = h;
    const count = factors.length;
    const q = r.subarray(768);
    const domain = q[44];
    const partition = q[45];
    const output = q[56];
    const rows = new Uint32Array(12 * count).fill(0xdeadbeef);
    const expected = factors.map((f, i)=>{
        rows.set([domain, partition, output, i], 12 * i);
        rows.set(new Uint32Array(Float32Array.from(f).buffer), 12 * i + 4);
        return tessellate(DOMAINS[domain], partition, output, f);
    });
    bytes(hull, rows.byteLength).set(new Uint8Array(rows.buffer));
    const input = span(hull, rows.byteLength);
    const schedule = span(jobs, 32 + 64 * count);
    assert.equal(api.resolve(word, r[1], 2, count, 0, ...input, ...schedule), 0);
    if (edges)
    {
        failures(h, r, count);
    }
    const before = r.slice();
    const scan = bytes(jobs, schedule[2]).slice();
    const size = api.cpu_batch(word, r[1], count, 0, ...input, ...schedule, ...none);
    assert.equal(api.cpu_batch(word, r[1], count, 0, ...input, ...none, ...none), size);
    assert.ok(size > 4032 && size < ROOM - 262160);
    const area = bytes(dst - 1, size + 8).fill(0xb7);
    const room = h.words(cpu * 4, 33);
    const scratch = room.slice();
    const commit = ()=>api.cpu_batch(word, r[1], count, 1, ...input,
        ...(supplied ? schedule : none), ...span(dst, size));
    assert.equal(commit(), 0);
    assert.deepEqual(r, before);
    assert.deepEqual(bytes(jobs, schedule[2]), scan);
    assert.deepEqual(bytes(hull, input[2]), new Uint8Array(rows.buffer));
    assert.equal(area[0], 0xb7);
    assert.ok(area.subarray(size + 1).every(b=>b === 0xb7));
    const out = new Uint32Array(bytes(dst, size).slice().buffer);
    assert.equal(out[1], r[1]);
    assert.equal(out[2], size / 4);
    assert.equal(out[53], count + 1);
    assert.equal(out[57], r[4]);
    assert.equal(out[56], r[4] + 8);
    assert.equal(out[54], out[56] + 2 * count);
    assert.deepEqual(out.subarray(768, r[4]), r.subarray(768, r[4]));
    let points = 0;
    let indices = 0;
    let kept = 0;
    let drawn = 0;
    for (const [i, patch] of expected.entries())
    {
        const offsets = out[56] + i * 2;
        assert.deepEqual([...out.subarray(offsets, offsets + 2)], [points, indices]);
        points += patch.points.length / 2;
        indices += patch.indices.length;
        if (points <= r[12] && indices <= r[13])
        {
            assert.deepEqual(bytes(dst + out[54] * 4 + kept * 8, patch.points.byteLength),
                new Uint8Array(patch.points.buffer));
            assert.deepEqual(bytes(dst + out[55] * 4 + drawn * 4, patch.indices.byteLength),
                new Uint8Array(patch.indices.buffer));
            if (patch.points.length)
            {
                scratch[1] = patch.points.length / 2;
                scratch[2] = patch.indices.length;
            }
            kept = points;
            drawn = indices;
        }
    }
    assert.deepEqual(room.subarray(0, 3), scratch.subarray(0, 3));
    if (!kept)
    {
        assert.deepEqual(room, scratch);
    }
    assert.equal(out[58], kept);
    assert.equal(out[55], out[54] + kept * 2);
    assert.equal(out[4], out[55] + drawn);
    assert.deepEqual([...out.subarray(out[57], out[57] + 8)],
        [drawn, 1, 0, 0, points, indices, 0, 0]);
    const old = calls(r);
    const now = calls(out);
    const groups = old.find(c=>c[0] === 5 && c[2] === 10 && c[4] === 6 && c[7] === LOCAL + 22);
    assert.ok(groups);
    const uploads = now.filter(c=>c[0] === 5 && c[2] === 25);
    assert.deepEqual(uploads, [
        [5, 8, 25, LOCAL + 28, r[1], 0, out[57], 24],
        [5, 8, 25, LOCAL + 24, groups[24], 0, out[56], count * 8],
        [5, 8, 25, LOCAL + 25, groups[32], 0, out[54], kept * 8],
        [5, 8, 25, LOCAL + 26, groups[40], 0, out[55], drawn * 4],
    ].filter(c=>c[7]));
    const begin = (/** @type {number[][]} */ list)=>list.filter(c=>c[0] === 5 && c[2] === 20)
        .map(c=>c[3]);
    assert.deepEqual(begin(now), begin(old).filter(id=>id !== 14 && id !== 15));
    assert.ok(now.findIndex(c=>c[2] === 20 && c[3] === 13) < now.indexOf(uploads[0]));
    assert.deepEqual(now.find(c=>c[0] === 7), [7, 7, LOCAL + 28, r[1], 16, 8, r[1]]);
    if (q[9])
    {
        const args = now.filter(c=>c[0] === 5 && c[2] === 10)
            .flatMap(c=>Array.from({ length: c[4] }, (_, i)=>c.slice(5 + i * 8, 13 + i * 8)))
            .filter(b=>b[2] === LOCAL + 28);
        assert.equal(args.length, 2);
        assert.ok(args.every(b=>b[3] === r[1] && b[4] === 0 && b[5] === 16));
        assert.equal(begin(now).includes(7), !!q[52]);
    }
    else
    {
        assert.deepEqual(now.find(c=>c[0] === 5 && c[2] === 23),
            [5, 6, 23, LOCAL + 28, r[1], 0]);
    }
    if (edges)
    {
        unchanged(-4, commit);
        unchanged(-4, ()=>api.ack(word, r[1], r[3], 0, 0, 0));
        const first = bytes(dst + out[57] * 4, 1);
        first[0] ^= 1;
        unchanged(-3, ()=>api.ack(word, out[1], out[3], 0, 0, 0));
        first[0] ^= 1;
        assert.equal(h.words(cpu * 4, 1)[0], 0x54450001);
    }
    h.ack(out);
    assert.equal(commit(), -4);
}

/** @param {Side} h */
function trials(h){
    let seed = 0x4af205f;
    /** @param {number} n */
    function pick(n){
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / HIGH * n);
    }
    const { q, api, word } = h;
    const js = reference();
    for (const mode of [1, 3, 7, 9])
    {
        q.fill(0);
        const indirect = mode === 9;
        q.set([1, 16 + (mode === 7 ? 64 : 0) + (indirect ? 4 : 0), 33, 3, 2]);
        q.set([3, 3, 3, 1, 1, 1, 1, 0], 28);
        q.set([103, 1, 256, 16, 4], 80);
        q.set([1, 1], 53);
        q[57] = 1;
        if (mode === 7)
        {
            q.set([101, 1, 256, 0xffffffff], 64);
            q.set([1, 24], 46);
            q.set([1, 1], 51);
            q.set([0, 5, 0, 15, 0, 0, 5, 0, 0, 4, 0], 240);
        }
        q.set([1, 0, 0, 0, 1, 0, 2, 0, 0, 0, 0], mode === 7 ? 251 : 240);
        if (indirect)
        {
            q.set([102, 1, 256, 12, 16, 15], 21);
            q.fill(0, 3, 8);
        }
        const expected = js.draw(q, new Uint32Array(5), mode);
        const r = h.emit();
        assert.equal(r[13], expected.positions);
        assert.deepEqual(calls(r).filter(c=>c[0] === 5 && c[2] === 20).map(c=>c[3]),
            expected.result.filter(c=>c[0] === 20).map(c=>c[1]));
        if (indirect)
        {
            const src = h.base + 12288;
            h.words(src, 4).fill(0);
            assert.equal(api.resolve(word, r[1], 1, 0, 0,
                ...span(src, 16), ...span(src + 16, 1536)), 0);
            assert.equal(h.words(src + 16, 129)[128], 0);
        }
        if (mode === 1)
        {
            q[3] = 100;
            const later = h.emit(h.base + 65536);
            assert.equal(later[1], r[1] + 1);
            h.ack(later);
            assert.equal(api.end_frame(word), 0);
            assert.equal(api.evict(word), 0);
        }
        complete(h, r, Array.from({ length: indirect ? 0 : 6 }, ()=>[3, 3, 3, 3, 3, 3]),
            true, mode === 7 || indirect);
    }
    for (let mode = 0; mode < 48; mode++)
    {
        const count = 8 + pick(5);
        q.fill(0);
        q.set([1, 16, 35, count * 3 + 2, 1, 0, 0, 0, 1, 0, 2, 3]);
        q.set([3, 4, 1, 1, 2, mode >> 4, (mode >> 2) & 3], 39);
        q[56] = mode & 3;
        const factors = Array.from({ length: count }, ()=>Array.from({ length: 6 },
            ()=>pick(3) ? pick(500) / 16 : SPECIAL[pick(SPECIAL.length)]));
        factors[0] = [1, 1, 1, 1, 1 + EPS + 2 ** -23, 1];
        factors[1] = [Infinity, 2 ** -149, 7, 1, NaN, -Infinity];
        factors[2] = [64, 1, 2, 3, 64, 2];
        factors[3] = [NaN, 1, 1, 1, 1, 1];
        complete(h, h.emit(), factors, !!(mode & 4), mode === 47);
    }
    q[3] = 60;
    q[45] = 0;
    q[56] = 2;
    const full = h.emit();
    assert.equal(full[13], 262144);
    complete(h, full, Array.from({ length: 20 }, ()=>[64, 64, 64, 64, 64, 64]), true, true);
    const grown = h.emit();
    assert.equal(grown[13], 20 * 24576);
    complete(h, grown, Array.from({ length: 20 }, ()=>[0, 1, 1, 1, 1, 1]), false, false);
    q[3] = 2;
    h.unchanged(5, ()=>api.record(word, ...span(q.byteOffset, q.byteLength), ...none,
        ...span(h.record, 32768)));
}

for (const width of ['i32', 'i64'])
{
    test(`D3D CPU batches and engine bindings in Cellar ${width}`, async()=>{
        const wide = width === 'i64';
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 } });
        try
        {
            assert.equal(run.address, width);
            let base = run.place(ROOM, { name: 'trial' });
            if (wide)
            {
                const far = run.place(HIGH - 65536, { name: 'far', reaching: true });
                run.reach(far, HIGH - far - ROOM, HIGH - far + ROOM);
                base = HIGH - 84;
            }
            const h = setup(run, base);
            trials(h);
            await bindingTrials(h, complete);
            h.passes.release();
            assert.equal(h.api.cpu_batch(h.word, 1, 0, 1, ...none, ...none, ...none), -3);
        }
        finally
        {
            run.close();
        }
    });
}
