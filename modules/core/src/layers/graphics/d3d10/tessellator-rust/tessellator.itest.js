/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { rustModule } from '../../../../system/rust-module.js';
import { OUTPUT, PARTITIONING, tessellate } from '../tessellator.js';
import { SOURCE_SHA256, TESSELLATOR_32, TESSELLATOR_64 } from './tessellator.bytes.js';
import { createTessellator } from './tessellator.js';

const HIGH = 2 ** 32;
const ROOM = 256 << 10;
const DOMAINS = /** @type {const} */ (['isoline', 'tri', 'quad']);
const SEEDS = 64;

/** @typedef {typeof DOMAINS[number]} Domain */
/** @typedef {{ domain: Domain, partitioning: number, output: number, factors: string[],
 *     points: string, indices: string }} Oracle */
/** @typedef {{ cpu: ReturnType<typeof createTessellator>, buffer: ArrayBufferLike,
 *     scratch: Uint8Array, near: number, wide: boolean }} Side */

/** @type {{ cases: Oracle[] }} */
const corpus = JSON.parse(gunzipSync(readFileSync(new URL('../tess-corpus.json.gz',
    import.meta.url))).toString());

test('both builds match lib.rs and import just the run memory and bases', t=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.tessellator));
    for (const bytes of [TESSELLATOR_32, TESSELLATOR_64])
    {
        const module = new WebAssembly.Module(/** @type {BufferSource} */ (bytes));
        assert.deepEqual(WebAssembly.Module.imports(module).map(entry=>entry.name),
            ['memory', '__memory_base', '__table_base']);
    }
    t.diagnostic(`wasm32 ${TESSELLATOR_32.length} bytes, wasm64 ${TESSELLATOR_64.length} bytes`);
});

/** @param {number} at @returns {[number, number]} */
const address = at=>[at >>> 0, Math.floor(at / HIGH)];

/** Keep even a maximum patch's first difference readable.
 * @param {Uint8Array} got @param {Uint8Array} expected @param {string} label */
function equalBytes(got, expected, label){
    if (Buffer.compare(got, expected))
    {
        const at = got.findIndex((byte, i)=>byte !== expected[i]);
        assert.fail(`${label} byte ${at} got ${got[at]}, expected ${expected[at]}`);
    }
}

/** @param {Side} side @param {number} n @param {Domain} domain @param {number} partition
 * @param {number} output @param {number[]} factors @param {Oracle} [oracle] */
function compare({ cpu, buffer, scratch, near, wide }, n, domain, partition, output,
    factors, oracle)
{
    const label = `${oracle ? 'corpus' : 'seed'} ${n} ${domain} ${partition}/${output} `
        + `[${factors.join(', ')}]`;
    const kind = DOMAINS.indexOf(domain);
    const input = Float32Array.from(factors);
    const made = tessellate(domain, partition, output, factors);
    const src = input.byteLength;
    const xy = made.points.byteLength;
    const list = made.indices.byteLength;
    const size = 96 + xy + list;
    assert.ok(size + 4 < ROOM);
    // Rotate the low-word carry through each span, including the input float itself.
    const base = wide ? [HIGH + 4, HIGH - 18, HIGH - 51, HIGH - 69 - xy, near][n % 5]
        : near + n % 4;
    const memory = new Uint8Array(buffer, base, size).fill(0xa7);
    memory.set(new Uint8Array(input.buffer), 16);
    const before = memory.slice();
    const room = scratch.slice();
    const a = address(base + 16);
    const p = address(base + 48);
    const i = address(base + 64 + xy);
    /** @param {number} s @param {number} x @param {number} l */
    const call = (s, x, l)=>cpu.tessellate(kind, partition, output, ...a, s, ...p, x, ...i, l);
    function untouched(){
        equalBytes(memory, before, label);
        equalBytes(scratch, room, label);
    }
    assert.equal(cpu.count(kind, partition, output, ...a, src - 1), src + 1, label);
    untouched();
    assert.equal(call(src - 1, xy, list), src + 1, label);
    untouched();
    if (xy)
    {
        assert.equal(cpu.tessellate(kind, partition, output, ...a, src, 0, 0, 0, 0, 0, 0),
            xy + 2, label);
        untouched();
        assert.equal(call(src, xy - 1, list - 1), xy + 2, label);
        untouched();
        assert.equal(call(src, xy - 1, list), xy + 2, label);
        untouched();
        assert.equal(call(src, xy, list - 1), list + 3, label);
        untouched();
    }
    const counts = [xy / 8, list / 4];
    const expected = before.slice();
    expected.set(new Uint8Array(made.points.buffer), 48);
    expected.set(new Uint8Array(made.indices.buffer), 64 + xy);
    assert.equal(call(src, xy, list), 0, label);
    assert.deepEqual([...cpu.counts], counts, label);
    equalBytes(memory, expected, label);
    const after = scratch.slice();
    assert.equal(cpu.count(kind, partition, output, ...a, src), 0, label);
    assert.deepEqual([...cpu.counts], counts, label);
    equalBytes(memory, expected, label);
    equalBytes(scratch, after, label);
    if (oracle)
    {
        // Read the Wasm result directly, including on unaligned addresses.
        const view = new DataView(buffer, base, size);
        const pairs = [];
        for (let at = 48; at < 48 + xy; at += 8)
        {
            const u = view.getUint32(at, true).toString(16);
            const v = view.getUint32(at + 4, true).toString(16);
            pairs.push(`${u},${v}`);
        }
        const entries = [];
        for (let at = 64 + xy; at < 64 + xy + list; at += 4)
        {
            entries.push(view.getInt32(at, true));
        }
        assert.equal(pairs.join(' '), oracle.points, label);
        assert.equal(entries.join(' '), oracle.indices, label);
    }
    memory.set(before);
    assert.equal(call(src, xy, list), 0, label);
    equalBytes(memory, expected, label);
    equalBytes(scratch, after, label);
    memory.set(before);
    assert.equal(call(src + 4, xy + 8, list + 4), 0, label);
    equalBytes(memory, expected, label);
    equalBytes(scratch, after, label);
}

/** @param {Side} side */
function fromCorpus(side){
    assert.equal(corpus.cases.length, 1500);
    for (const [n, one] of corpus.cases.entries())
    {
        const bits = Uint32Array.from(one.factors, hex=>Number.parseInt(hex, 16));
        const values = [...new Float32Array(bits.buffer)];
        compare(side, n, one.domain, one.partitioning, one.output, values, one);
    }
}

/** @param {number} seed */
function random(seed){
    return ()=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / HIGH;
    };
}

const epsilon = 2 ** -17;
const SPECIAL = [0, -0, -1, NaN, -Infinity, Infinity, 2 ** -149, 2 ** -126, 3.4e38,
    1, 1 + epsilon, 1 + epsilon + 2 ** -23, 3 + 3 * epsilon, 7 + 7 * epsilon,
    2 - epsilon, 2 + epsilon, 31.5, 62.999, 63, 63.5, 64, 65];

const FIXED = [
    [1, 1, 1, 1, 1, 1],
    [64, 64, 64, 64, 64, 64],
    [Infinity, 2 ** -149, 7, 1, NaN, -Infinity],
    [1, 2, 63, 64, 2, 64],
    [64, 1, 2, 3, 64, 2],
    [1, 64, 1, 1, 3, 63],
    [63, 5, 32, 4, 64, 3],
    [1, 1, 1, 1, 1 + epsilon, 1 + epsilon],
    [1, 1, 1, 1, 1 + epsilon + 2 ** -23, 1],
    [1 + epsilon, 3 + 3 * epsilon, 7 + 7 * epsilon, 2, 1, 1],
    [1, 1, 1, NaN, 1, 1],
    [1, 1, NaN, 1, 1, 1],
    [1, NaN, 1, 1, 1, 1],
    [NaN, 1, 1, 1, 1, 1],
];

/** @param {Side} side */
function seeded(side){
    for (let seed = 0; seed < SEEDS; seed++)
    {
        const next = random(0x7e55 ^ (seed * 65537));
        for (const [kind, domain] of DOMAINS.entries())
        {
            for (const partition of Object.values(PARTITIONING))
            {
                const f = FIXED[seed] ?? Array.from({ length: 6 }, ()=>
                    next() < 0.3 ? SPECIAL[Math.floor(next() * SPECIAL.length)] : next() * 66);
                for (const output of Object.values(OUTPUT))
                {
                    compare(side, seed, domain, partition, output, f.slice(0, 2 + kind * 2));
                }
            }
        }
    }
}

/** @param {Side} side @param {number[][]} reports */
function guards({ cpu, buffer, scratch, near, wide }, reports){
    const room = cpu.word * 4;
    const memory = new Uint8Array(buffer, near, 512).fill(0xbd);
    new Float32Array(buffer, near, 6).fill(1);
    const before = memory.slice();
    const saved = scratch.slice();
    const last = buffer.byteLength - 1;
    const p = near + 64;
    const i = near + 192;
    /** @param {number} a @param {number} b @param {number} c
     * @param {number} [kind] @param {number} [partition] @param {number} [output]
     * @param {number} [answer] */
    function check(a, b, c, kind = 2, partition = 0, output = 2, answer = -2){
        assert.equal(cpu.tessellate(kind, partition, output, ...address(a), 32,
            ...address(b), 96, ...address(c), 64), answer);
        assert.deepEqual(memory, before);
        assert.deepEqual(scratch, saved);
    }
    for (const bad of [0, room, room + cpu.bytes - 1, last, near + (wide ? 2 : 1) * HIGH])
    {
        check(bad, p, i);
        check(near, bad, i);
        check(near, p, bad);
        assert.equal(cpu.count(2, 0, 2, ...address(bad), 32), -2);
        assert.deepEqual(scratch, saved);
    }
    for (const [a, b, c] of [[near, near + 31, i], [near, p, near + 31], [near, p, p + 95],
        [p + 1, p, i], [i + 1, p, i], [near, p, p + 2], [near, i + 63, i]])
    {
        check(a, b, c);
    }
    assert.deepEqual(reports, []);
    for (const bad of [-1, 0xffffffff, 4])
    {
        check(near, p, i, bad, 0, 2, -1);
        check(near, p, i, 2, bad, 2, -1);
        check(near, p, i, 2, 0, bad, -1);
        assert.deepEqual(reports.splice(0), [[bad, 0, 2], [2, bad, 2], [2, 0, bad]]);
    }
    assert.equal(cpu.count(3, 0, 2, near, 0, 24), -1);
    assert.equal(cpu.count(2, 4, 2, near, 0, 24), -1);
    assert.equal(cpu.count(2, 0, 4, near, 0, 24), -1);
    assert.deepEqual(reports.splice(0), [[3, 0, 2], [2, 4, 2], [2, 0, 4]]);
    assert.equal(cpu.count(2, 0, 2, 0, 0, 0), 25);
    assert.equal(cpu.count(2, 0, 2, -8, -1, 32), -2);
    assert.equal(cpu.tessellate(2, 0, 2, near, 0, 32, -8, -1, 96, i, 0, 64), -2);
    assert.equal(cpu.tessellate(2, 0, 2, near, 0, 32, p, 0, 96, -8, -1, 64), -2);
    assert.deepEqual(scratch, saved);
    scratch[0] ^= 1;
    assert.equal(cpu.count(2, 0, 2, near, 0, 24), -3);
    assert.equal(cpu.tessellate(2, 0, 2, near, 0, 32, p, 0, 96, i, 0, 64), -3);
    scratch[0] ^= 1;
    assert.deepEqual(scratch, saved);
    assert.deepEqual(memory, before);
}

/** Place a second room between canaries, next to the input and both outputs.
 * @param {WebAssembly.Memory} memory @param {Side} side */
function adjacent(memory, { cpu, buffer, scratch, near, wide }){
    const exports = rustModule(memory, TESSELLATOR_32, TESSELLATOR_64);
    const kernel = /** @type {import('./tessellator.js').Kernel} */
        (/** @type {unknown} */ (exports));
    const saved = scratch.slice();
    const start = (wide ? HIGH : near) + 128;
    const word = start / 4;
    const src = start + cpu.bytes;
    const xy = src + 24;
    const indices = xy + 32;
    const bytes = new Uint8Array(buffer, start - 8, cpu.bytes + 96).fill(0xb7);
    const untouched = bytes.slice();
    assert.equal(kernel.open(0), -3);
    assert.equal(kernel.open(0xffffffff), -3);
    assert.equal(kernel.count(word, 2, 0, 3, ...address(src), 24), -3);
    assert.deepEqual(bytes, untouched);
    assert.equal(kernel.open(word), 0);
    new Float32Array(buffer, src, 6).fill(1);
    const before = bytes.slice();
    assert.equal(kernel.tessellate(word, 2, 0, 3, ...address(src - 1), 24,
        ...address(xy), 32, ...address(indices), 24), -2);
    assert.deepEqual(bytes, before);
    assert.equal(kernel.count(word, 2, 0, 3, ...address(src), 24), 0);
    const counts = new Uint32Array(buffer, start + kernel.counts_offset(), 2);
    assert.deepEqual([...counts], [4, 6]);
    assert.equal(kernel.tessellate(word, 2, 0, 3, ...address(src), 24,
        ...address(xy), 32, ...address(indices), 24), 0);
    assert.deepEqual([...new Float32Array(buffer, xy, 8)], [0, 0, 1, 0, 1, 1, 0, 1]);
    assert.deepEqual([...new Int32Array(buffer, indices, 6)], [0, 3, 1, 1, 3, 2]);
    assert.deepEqual(bytes.slice(0, 8), untouched.slice(0, 8));
    assert.deepEqual(bytes.slice(-8), untouched.slice(-8));
    assert.deepEqual(scratch, saved);
}

/** @param {import('@bottlify/cellar').MemoryHandle} run @param {Side} side */
function reuse(run, { cpu, scratch, near, buffer }){
    const { count, tessellate: write, release } = cpu;
    const memory = new Uint8Array(buffer, near, 512);
    const before = memory.slice();
    function stale(){
        const saved = scratch.slice();
        assert.throws(()=>count(2, 0, 2, near, 0, 24), TypeError);
        assert.throws(()=>write(2, 0, 2, near, 0, 24, near + 64, 0, 96, near + 192, 0, 64),
            TypeError);
        assert.deepEqual(scratch, saved);
        assert.deepEqual(memory, before);
    }
    release();
    release();
    stale();
    const next = createTessellator(run);
    try
    {
        assert.equal(next.word, cpu.word);
        stale();
        const saved = scratch.slice();
        assert.throws(()=>next.count(3, 0, 2, near, 0, 24),
            /unsupported tessellation domain=3, partition=0, output=2/);
        assert.throws(()=>next.tessellate(2, 4, 2, near, 0, 24,
            near + 64, 0, 96, near + 192, 0, 64),
        /unsupported tessellation domain=2, partition=4, output=2/);
        assert.throws(()=>next.tessellate(2, 0, 4, near, 0, 24,
            near + 64, 0, 96, near + 192, 0, 64),
        /unsupported tessellation domain=2, partition=0, output=4/);
        assert.deepEqual(memory, before);
        assert.deepEqual(scratch, saved);
        assert.equal(next.count(2, 0, 2, near, 0, 24), 0);
        assert.deepEqual([...next.counts], [4, 6]);
    }
    finally
    {
        next.release();
    }
}

for (const width of ['i32', 'i64'])
{
    test(`shared ${width} direct writes update both counts across culling`, async()=>{
        const reserve = width === 'i64' ? HIGH : 0;
        const run = await createMemory({ memory: { hot: 32 << 20, reserve } });
        assert.equal(run.address, width);
        const cpu = createTessellator(run);
        const src = run.place(192, { name: 'test' });
        try
        {
            const factors = new Float32Array(run.memory.buffer, src, 6).fill(1);
            const emitted = new Uint8Array(run.memory.buffer, src + 24, 168).fill(0xbd);
            /** @param {number} points @param {number} indices */
            const draw = (points, indices)=>cpu.tessellate(2, PARTITIONING.INTEGER,
                OUTPUT.TRIANGLE_CW, ...address(src), 24, ...address(src + 24), points,
                ...address(src + 96), indices);
            assert.deepEqual([...cpu.counts], [0, 0]);
            assert.equal(draw(32, 24), 0);
            assert.deepEqual([...cpu.counts], [4, 6]);
            const before = emitted.slice();
            factors[0] = 0;
            assert.equal(draw(32, 24), 0);
            assert.deepEqual([...cpu.counts], [0, 0]);
            assert.deepEqual(emitted, before);
            factors.fill(2);
            assert.equal(draw(72, 96), 0);
            assert.deepEqual([...cpu.counts], [9, 24]);
        }
        finally
        {
            cpu.release();
            run.give(src);
            run.close();
        }
    });

    test(`shared ${width} memory, exact tessellation, bounds and retry`, async t=>{
        const wide = width === 'i64';
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 } });
        assert.equal(run.address, width);
        /** @type {number[][]} */
        const reports = [];
        const cpu = createTessellator(run, (d, p, o)=>reports.push([d, p, o]));
        assert.ok(cpu.counts.buffer === run.memory.buffer);
        const near = run.place(ROOM, { name: 'test' });
        try
        {
            if (wide)
            {
                const far = run.place(HIGH - 65536, { reaching: true });
                run.reach(far, HIGH - far - ROOM, HIGH - far + ROOM);
            }
            const buffer = run.memory.buffer;
            const scratch = new Uint8Array(buffer, cpu.word * 4, cpu.bytes);
            const side = { cpu, buffer, scratch, near, wide };
            assert.ok(cpu.counts.byteOffset >= scratch.byteOffset + 4);
            assert.ok(cpu.counts.byteOffset + 8 <= scratch.byteOffset + cpu.bytes);
            fromCorpus(side);
            seeded(side);
            adjacent(run.memory, side);
            guards(side, reports);
            reuse(run, side);
            assert.deepEqual(reports, []);
            t.diagnostic(`${corpus.cases.length} corpus and ${SEEDS * 48} generated patches, `
                + `${cpu.bytes} bytes per room`);
        }
        finally
        {
            cpu.release();
            run.give(near);
            run.close();
        }
    });
}
