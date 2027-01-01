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
import { DXGI_FORMAT as F, FORMAT_INFO, FORMAT_KIND } from '../constants.js';
import { textureStorage } from '../gpuformats.js';
import { convertTexels, convertedTexelBytes, isSixteenBit, isThreeWords, programTexelBytes,
    sixteenBitFromFloats, threeWordsFromFour } from '../blocks.js';
import { BLOCKS_32, BLOCKS_64, SOURCE_SHA256 } from './blocks.bytes.js';
import { createBlocks } from './blocks.js';

const HIGH = 2 ** 32;
const SEEDS = 64;
const ROOM = 16384;

/** @typedef {import('../blocks.js').Conversion} Conversion */
/** @typedef {{ format: number, kind: Conversion, back: boolean }} Operation */
/** @typedef {{ decoder: ReturnType<typeof createBlocks>, src: number, dst: number,
 *     buffer: ArrayBufferLike, scratch: Uint8Array }} Side */

/** @param {number} seed */
const random = seed=>(/** @type {number} */ below)=>{
    seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
    return Math.floor(seed / HIGH * below);
};

test('both builds come from lib.rs and import only the shared memory and bases', t=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.blocks));
    for (const bytes of [BLOCKS_32, BLOCKS_64])
    {
        const module = new WebAssembly.Module(/** @type {BufferSource} */ (bytes));
        assert.deepEqual(WebAssembly.Module.imports(module).map(entry=>entry.name),
            ['memory', '__memory_base', '__table_base']);
    }
    t.diagnostic(`wasm32 ${BLOCKS_32.length} bytes, wasm64 ${BLOCKS_64.length} bytes`);
});

/** Every typed format that selects a conversion in the reference. @param {Side} side */
function operations({ decoder }){
    /** @type {Operation[]} */
    const all = [];
    for (const [id, info] of Object.entries(FORMAT_INFO))
    {
        const format = Number(id);
        const kind = info.kind !== FORMAT_KIND.TYPELESS
            && textureStorage(format, 0, { formatsTier1: false })?.conversion;
        if (!kind)
        {
            assert.equal(decoder.convertedTexelBytes(format), 0);
            continue;
        }
        assert.equal(decoder.programTexelBytes(format), programTexelBytes(kind));
        assert.equal(decoder.convertedTexelBytes(format), convertedTexelBytes(kind));
        assert.equal(decoder.blockBytes(format), info.blockEdge === 4 ? info.bytesPerPixel : 0);
        all.push({ kind, format, back: false });
        if (isThreeWords(kind) || isSixteenBit(kind))
        {
            all.push({ kind, format, back: true });
        }
    }
    assert.equal(all.length, 33);
    assert.equal(new Set(all.map(({ kind })=>kind)).size, 20);
    return all;
}

/** @param {Uint8Array} target @param {Uint8Array} tight @param {number} row
 * @param {number} pitch */
function rows(target, tight, row, pitch){
    for (let at = 0, to = 0; at < tight.length; at += row, to += pitch)
    {
        target.set(tight.subarray(at, at + row), to);
    }
}

/**
 * @param {Side} side @param {Operation} op @param {number} seed
 */
function compare({ decoder, buffer, src, dst, scratch }, { format, kind, back }, seed){
    const pick = random(seed * 7919 + format);
    const width = seed <= 8 ? seed : 1 + pick(23);
    const height = seed <= 8 ? 9 - seed : 1 + pick(19);
    const { blockEdge: edge, bytesPerPixel } = FORMAT_INFO[format];
    const program = Math.ceil(width / edge) * bytesPerPixel;
    const sampled = width * convertedTexelBytes(kind);
    const inputRow = back ? sampled : program;
    const inputRows = back ? height : Math.ceil(height / edge);
    const outputRow = back ? program : sampled;
    const from = inputRow + (seed % 3 ? pick(24) : 0);
    const to = outputRow + (seed % 4 ? pick(24) : 0);
    const input = (inputRows - 1) * from + inputRow;
    const output = (height - 1) * to + outputRow;
    const bytes = Uint8Array.from({ length: inputRow * inputRows }, ()=>pick(256));
    if (back && isSixteenBit(kind) && bytes.length >= 32)
    {
        bytes.set(new Uint8Array(Float32Array.of(NaN, Infinity, -Infinity, -0.5,
            0.5, 0, -1, 1).buffer));
    }
    /** @type {Uint8Array | null} */
    let expected;
    if (!back)
    {
        assert.equal(convertTexels(kind, bytes.subarray(0, -1), width, height), null);
        expected = convertTexels(kind, bytes, width, height);
    }
    else
    {
        expected = isSixteenBit(kind) ? sixteenBitFromFloats(kind, bytes)
            : threeWordsFromFour(bytes);
    }
    assert.ok(expected);
    assert.equal(expected.length, outputRow * height);
    const label = `${kind} ${back ? 'back' : 'forward'} seed ${seed}, ${width}x${height}`;
    const left = 9 + pick(8);
    const right = 9 + pick(8);
    const source = new Uint8Array(buffer, src, input + 32).fill(0xc9);
    const target = new Uint8Array(buffer, dst, output + 32).fill(0xa7);
    rows(source.subarray(left), bytes, inputRow, from);
    const before = source.slice();
    const untouched = target.slice();
    const room = scratch.slice();
    const srcPitch = seed % 3 ? from : 0;
    const dstPitch = seed % 4 ? to : 0;
    const reverse = Number(back);
    const a = src + left;
    const b = dst + right;
    /** @param {number} n @param {number} m */
    const call = (n, m)=>decoder.convert(format, reverse, width, height, a >>> 0,
        Math.floor(a / HIGH), n, srcPitch, b >>> 0, Math.floor(b / HIGH), m, dstPitch);
    // A caller can also start with neither span present.
    assert.equal(decoder.convert(format, reverse, width, height, 0, 0, 0, srcPitch,
        0, 0, 0, dstPitch), 1, label);
    assert.deepEqual(scratch, room, label);
    const needed = decoder.required(format, reverse, width, height, srcPitch);
    const roomNeeded = decoder.required(format, 1 - reverse, width, height, dstPitch);
    assert.equal(needed, input, label);
    assert.equal(roomNeeded, output, label);
    for (const [n, m, answer] of [[input - 1, output - 1, 1], [input - 1, output, 1],
        [input, output - 1, 2]])
    {
        assert.equal(call(n, m), answer, label);
        assert.deepEqual(source, before, label);
        assert.deepEqual(target, untouched, label);
        assert.deepEqual(scratch, room, label);
    }
    const result = untouched.slice();
    rows(result.subarray(right), expected, outputRow, to);
    assert.equal(call(needed, roomNeeded), 0, label);
    assert.deepEqual(target, result, label);
    assert.deepEqual(source, before, label);
    const after = scratch.slice();
    target.set(untouched);
    assert.equal(call(input, output), 0, label);
    assert.deepEqual(target, result, label);
    assert.deepEqual(source, before, label);
    assert.deepEqual(scratch, after, label);
}

/** Every 16-bit code in each direction, including both representations of -1.
 * @param {Side} side */
function allCodes({ decoder, buffer, src, dst }){
    const count = 2048;
    const codes = new Uint16Array(buffer, src, count);
    const packed = new Uint8Array(buffer, src, count * 2);
    const floats = new Uint8Array(buffer, dst, count * 4);
    for (const signed of [false, true])
    {
        const format = signed ? F.R16_SNORM : F.R16_UNORM;
        const kind = signed ? 'r16snorm' : 'r16unorm';
        for (let first = 0; first < 65536; first += count)
        {
            for (let i = 0; i < count; i++)
            {
                codes[i] = first + i;
            }
            const expected = convertTexels(kind, packed, count, 1);
            assert.equal(decoder.convert(format, 0, count, 1, src, 0, packed.length, 0,
                dst, 0, floats.length, 0), 0);
            assert.deepEqual(floats, expected);
            const back = sixteenBitFromFloats(kind, floats);
            packed.fill(0xcc);
            assert.equal(decoder.convert(format, 1, count, 1, dst, 0, floats.length, 0,
                src, 0, packed.length, 0), 0);
            assert.deepEqual(packed, back);
        }
    }
}

/** @param {Side} side */
function corpus({ decoder, buffer, src, dst }){
    const { cases } = JSON.parse(gunzipSync(readFileSync(new URL('../bc67-corpus.json.gz',
        import.meta.url))).toString());
    /** @type {Record<string, number>} */
    const formats = { bc6hu: F.BC6H_UF16, bc6hs: F.BC6H_SF16, bc7: F.BC7_UNORM };
    assert.equal(cases.length, 3000);
    for (const [index, { kind, block, decoded }] of cases.entries())
    {
        const bytes = new Uint8Array(buffer, src, 16);
        bytes.set(Buffer.from(block, 'hex'));
        const length = kind === 'bc7' ? 64 : 128;
        const out = new Uint8Array(buffer, dst, length).fill(0xac);
        assert.equal(decoder.convert(formats[kind], 0, 4, 4, src >>> 0, Math.floor(src / HIGH),
            16, 0, dst >>> 0, Math.floor(dst / HIGH), length, 0), 0);
        const label = `${kind} block ${index} ${block}`;
        assert.deepEqual(out, convertTexels(kind, bytes, 4, 4), label);
        if (kind === 'bc7')
        {
            assert.equal(Buffer.from(out).toString('hex'), decoded, label);
        }
        else
        {
            const halves = new Uint16Array(buffer, dst, 64);
            const rgb = halves.filter((_, i)=>i % 4 !== 3);
            assert.equal(Array.from(rgb, v=>v.toString(16).padStart(4, '0')).join(''),
                decoded, label);
        }
    }
}

/** @param {Side} side */
function invalid({ decoder, buffer, src, dst, scratch }){
    const room = decoder.word * 4;
    const raw = new Uint8Array(buffer, src, 512).fill(0xdd);
    const out = new Uint8Array(buffer, dst, 512).fill(0x56);
    const source = raw.slice();
    const untouched = out.slice();
    const before = scratch.slice();
    const last = buffer.byteLength - 1;
    /** @param {number} answer @param {number} [format] @param {number} [back]
     * @param {number} [w] @param {number} [h] @param {number} [a] @param {number} [b]
     * @param {number} [from] @param {number} [to] @param {number} [length] */
    function check(answer, format = F.BC7_UNORM, back = 0, w = 5, h = 5, a = src,
        b = dst, from = 0, to = 0, length = 64)
    {
        assert.equal(decoder.convert(format, back, w, h, a >>> 0, Math.floor(a / HIGH),
            length, from, b >>> 0, Math.floor(b / HIGH), 100, to), answer);
        assert.deepEqual(raw, source);
        assert.deepEqual(out, untouched);
        assert.deepEqual(scratch, before);
    }
    const bc = F.BC7_UNORM;
    assert.equal(decoder.required(6, 1, 16384, 8192, 0), 0x80000000);
    assert.equal(decoder.required(F.A8_UNORM, 0, 1, 2, 0xfffffffe), 0xffffffff);
    assert.equal(decoder.required(F.A8_UNORM, 0, 1, 2, 0xffffffff), 0);
    assert.equal(decoder.required(bc, 1, 1, 2, 3), 0);
    check(-1, F.BC1_TYPELESS);
    check(-1, 0xffffffff);
    check(-1, F.A8_UNORM, 1);
    check(-1, bc, 1);
    check(-1, F.R16_SNORM, 2);
    check(0, bc, 0, 0);
    check(0, bc, 0, 7, 0);
    check(-2, bc, 0, 0xffffffff, 2);
    check(-2, bc, 0, 1, 0xffffffff);
    check(-2, F.R32G32B32_FLOAT, 0, 0x10000000, 1);
    for (const [from, to] of [[31, 0], [0, 19], [0xffffffff, 0], [32, 0xffffffff]])
    {
        check(-2, bc, 0, 5, 5, src, dst, from, to);
    }
    // Strict containment in both directions, with enough space on both sides.
    check(-2, bc, 0, 5, 5, dst + 1, dst);
    check(-2, bc, 0, 5, 5, src, src + 1, 0, 0, 128);
    for (const [a, b] of [[src, src], [src, src + 63], [dst + 99, dst], [src, last],
        [last, dst], [0, dst], [src, 0], [room, dst], [src, room + decoder.bytes - 1],
        [src + 2 * HIGH, dst], [src, dst + 2 * HIGH]])
    {
        check(-2, bc, 0, 5, 5, a, b);
    }
    assert.equal(decoder.convert(bc, 0, 5, 5, -8, -1, 64, 0, dst >>> 0,
        Math.floor(dst / HIGH), 100, 0), -2);
    assert.deepEqual(out, untouched);
    assert.deepEqual(scratch, before);
    scratch[0] ^= 1;
    assert.equal(decoder.convert(bc, 0, 5, 5, src >>> 0, Math.floor(src / HIGH), 64, 0,
        dst >>> 0, Math.floor(dst / HIGH), 100, 0), -3);
    scratch[0] ^= 1;
    assert.deepEqual(scratch, before);
    assert.deepEqual(out, untouched);
}

/** @param {import('node:test').TestContext} t
 * @param {import('@bottlify/cellar').MemoryHandle} run @param {Side} side */
function reuse(t, run, { decoder, buffer, src, dst, scratch }){
    const give = t.mock.method(run, 'give');
    const { convert, release } = decoder;
    const source = new Uint8Array(buffer, src, 16).fill(0x55);
    const target = new Uint8Array(buffer, dst, 64).fill(0xa7);
    const before = source.slice();
    const untouched = target.slice();
    /** @type {Parameters<typeof convert>} */
    const args = [F.BC7_UNORM, 0, 4, 4, src >>> 0, Math.floor(src / HIGH), 16, 0,
        dst >>> 0, Math.floor(dst / HIGH), 64, 0];
    function stale(){
        const room = scratch.slice();
        release();
        assert.equal(give.mock.callCount(), 1);
        assert.equal(convert(...args), -3);
        assert.equal(decoder.convert(...args), -3);
        assert.deepEqual(source, before);
        assert.deepEqual(target, untouched);
        assert.deepEqual(scratch, room);
    }
    release();
    assert.equal(give.mock.callCount(), 1);
    stale();
    const next = createBlocks(run);
    try
    {
        assert.equal(next.word, decoder.word);
        stale();
        const room = scratch.slice();
        args[1] = 1;
        assert.throws(()=>next.convert(...args),
            /unsupported DXGI conversion 98, reverse=1/);
        args[1] = 0;
        assert.deepEqual(source, before);
        assert.deepEqual(target, untouched);
        assert.deepEqual(scratch, room);
        assert.equal(next.convert(...args), 0);
        assert.deepEqual(target, convertTexels('bc7', before, 4, 4));
    }
    finally
    {
        next.release();
    }
    assert.equal(give.mock.callCount(), 2);
}

for (const address of ['i32', 'i64'])
{
    test(`shared ${address} memory, pitched conversions, retries and all BC6H/7 modes`, async t=>{
        const wide = address === 'i64';
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 } });
        assert.equal(run.address, address);
        /** @type {number[][]} */
        const reports = [];
        const decoder = createBlocks(run, (format, reverse)=>reports.push([format, reverse]));
        const near = run.place(2 * ROOM, { name: 'test' });
        try
        {
            // Reserve addresses only. Charge the two pages around the low word's carry.
            const far = wide ? run.place(HIGH - 65536, { reaching: true }) : 0;
            if (wide)
            {
                run.reach(far, HIGH - far - 65536, HIGH - far + 65536);
            }
            const buffer = run.memory.buffer;
            const scratch = new Uint8Array(buffer, decoder.word * 4, decoder.bytes);
            const side = { decoder, buffer, scratch, src: near, dst: near + ROOM };
            const all = operations(side);
            invalid(side);
            allCodes(side);
            for (let seed = 1; seed <= SEEDS; seed++)
            {
                if (wide)
                {
                    side.src = [HIGH, HIGH - 21, near, HIGH + ROOM][seed % 4];
                    side.dst = [HIGH + ROOM, near, HIGH - 23, HIGH][seed % 4];
                }
                for (const op of all)
                {
                    compare(side, op, seed);
                }
            }
            corpus(side);
            reuse(t, run, side);
            assert.deepEqual(reports, [[F.BC1_TYPELESS, 0], [0xffffffff, 0], [F.A8_UNORM, 1],
                [F.BC7_UNORM, 1], [F.R16_SNORM, 2]]);
            t.diagnostic(`${SEEDS * all.length} pitched cases, 3000 blocks, `
                + `${decoder.bytes} bytes per decoder`);
        }
        finally
        {
            decoder.release();
            run.give(near);
            run.close();
        }
    });
}
