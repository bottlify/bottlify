/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { regionModule } from '../../../../../cork/src/region-module.js';
import { allocationPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { deflateRaw, frame, framing, inflateRaw, plain, unframe, unframeLater }
    from './record-frame.js';

/** Bytes of a kind deflate meets in translated code: repeats near and far, and noise. */
const sample = (/** @type {number} */ seed, /** @type {number} */ length)=>{
    let state = seed >>> 0 || 1;
    const next = ()=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state >>> 0;
    };
    const out = new Uint8Array(length);
    for (let i = 0; i < length;)
    {
        const kind = next() % 4;
        if (kind === 0 && i > 0)
        {
            const distance = 1 + next() % Math.min(i, 40000);
            const run = 3 + next() % 300;
            for (let k = 0; k < run && i < length; k++, i++)
            {
                out[i] = out[i - distance];
            }
        }
        else
        {
            out[i++] = kind === 1 ? next() & 0xff : next() % 16;
        }
    }
    return out;
};

test('raw deflate reads back what zlib wrote, at every level and every kind of block', ()=>{
    // Level 0 stored blocks, small inputs fixed codes, larger ones dynamic codes.
    for (const length of [0, 1, 100, 5000, 70000, 300000])
    {
        for (const level of [0, 1, 6, 9])
        {
            for (const seed of [1, 7, 99])
            {
                const raw = sample(seed + length, length);
                const packed = deflateRawSync(raw, { level });
                assert.deepEqual(inflateRaw(packed), raw, `${length} bytes, level ${level}`);
            }
        }
    }
});

test('a framed record reads back whole; a small one is kept as it is, a bad one is no record',
    async()=>{
        const big = sample(3, 200000);
        const framed = await frame(big);
        assert.equal(framed[0], 2, 'compressed, behind its length');
        assert.ok(framed.length < big.length / 2, `${framed.length} of ${big.length}`);
        assert.deepEqual(unframe(framed), big);
        assert.deepEqual(await unframeLater(framed), big, 'the platform\'s inflate the same');
        assert.equal(await unframeLater(framed.subarray(0, 9)), null, 'cut short, waited for');
        const small = sample(4, 100);
        assert.deepEqual([...await frame(small)], [0, ...small]);
        assert.deepEqual(unframe(plain(small)), small);
        assert.equal(unframe(new Uint8Array([7, 1, 2])), null, 'a frame of no known kind');
        assert.equal(unframe(framed.subarray(0, framed.length >> 1)), null, 'cut short');
        assert.equal(unframe(new Uint8Array(0)), null);
    });

test('stored, fixed and dynamic blocks agree with both inflaters', ()=>{
    const noise = new Uint8Array(100000);
    let seed = 43;
    for (let i = 0; i < noise.length; i++)
    {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        noise[i] = seed >>> 24;
    }
    const mixed = new Uint8Array(200000);
    mixed.set(noise, 65535);
    const kinds = new Set();
    for (const raw of [new Uint8Array(), Uint8Array.of(255), noise, mixed,
        new Uint8Array(2 << 20).fill(127),
        ...Array.from({ length: 30 }, (_, i)=>sample(i + 1, i * i * 233))])
    {
        const { output, length } = deflateRaw(raw);
        const packed = output.subarray(0, length);
        kinds.add((packed[0] >> 1) & 3);
        assert.deepEqual(inflateRaw(packed), raw);
        assert.deepEqual(new Uint8Array(inflateRawSync(packed)), raw);
        const framed = frame(raw);
        assert.ok(framed instanceof Uint8Array);
        assert.equal(framed[0], raw === noise || raw.length < 1024 ? 0 : 2);
        assert.deepEqual(unframe(framed), raw);
    }
    assert.deepEqual(kinds, new Set([0, 1, 2]));
});

test('cork modules round trip through the store and an independent inflater', ()=>{
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        const { wasm } = regionModule({ code: [0xe8, 16, 0, 0, 0, 0x8b, 0xc3, 0xc3],
            at: 0x400000, bits, hash: true, callReturn: true, looseStacks: true });
        const packed = frame(wasm);
        assert.ok(packed instanceof Uint8Array);
        assert.equal(packed[0], 2);
        assert.deepEqual(unframe(packed), wasm);
        assert.deepEqual(new Uint8Array(inflateRawSync(packed.subarray(5))), wasm);
    }
});

test('a burst needs no streams and delayed writers survive reuse of the workspace', async t=>{
    const original = globalThis.CompressionStream;
    t.after(()=>{ globalThis.CompressionStream = original; });
    let streams = 0;
    globalThis.CompressionStream = new Proxy(original, { construct(target, args){
        streams++;
        return Reflect.construct(target, args);
    } });
    const records = Array.from({ length: 200 }, (_, i)=>sample(i + 1, 1024 + i));
    const frames = await Promise.all(records.map(framing));
    assert.equal(streams, 0);
    for (const [i, framed] of frames.entries())
    {
        const out = new Uint8Array(framed.length);
        framed.write(out);
        assert.equal(out[0], 2);
        assert.deepEqual(unframe(out), records[i]);
    }
    const body = new Uint8Array(2048);
    let index = 0;
    const { heap, buffers } = await allocationPerCall(()=>{
        const next = framing(records[index++ % records.length]);
        next.write(body);
    }, { calls: 200 });
    t.diagnostic(`bytes per record: ${heap} heap, ${buffers} buffers`);
    assert.ok(heap < 256 && buffers < 1);

    // Exclude the caller's length and writer to measure the compressor alone.
    const large = sample(35, 65536);
    const raw = await allocationPerCall(()=>{ deflateRaw(large); }, { calls: 200 });
    t.diagnostic(`bytes per deflate: ${raw.heap} heap, ${raw.buffers} buffers`);
    assert.ok(raw.heap < 32 && raw.buffers < 1);
});

test('a large record\'s output goes once written, and it is written again whole', ()=>{
    // Noise barely compresses: its output passes what a thread keeps between records.
    const noise = new Uint8Array(3 << 20);
    let state = 7;
    for (let i = 0; i < noise.length; i++)
    {
        state = Math.imul(state, 1664525) + 1013904223 | 0;
        noise[i] = i % 8 === 0 ? 0 : state >>> 24;
    }
    const framed = framing(noise);
    assert.ok(framed.length > 1 << 20 && framed.length < noise.length);
    for (let write = 0; write < 2; write++)
    {
        const out = new Uint8Array(framed.length);
        framed.write(out);
        assert.ok(Buffer.from(noise).equals(unframe(out) ?? out), `write ${write}`);
    }
    assert.ok(deflateRaw(new Uint8Array(2000)).output.length <= 1 << 20, 'the output kept');
});

test('a record compressed before it carried its length still reads back', async()=>{
    const big = sample(6, 50000);
    const old = new Uint8Array([1, ...deflateRawSync(big)]);
    assert.deepEqual(unframe(old), big);
    assert.deepEqual(await unframeLater(old), big);
});

test('a compressed record is read into one array of its length, its codes in tables made once',
    async()=>{
        const big = sample(8, 400000);
        const framed = await frame(big);
        unframe(framed);
        // Every typed array made while a second record is read, by its bytes.
        let made = 0;
        const kinds = /** @type {const} */ (['Uint8Array', 'Uint16Array', 'Int32Array']);
        const saved = kinds.map(name=>globalThis[name]);
        kinds.forEach((name, i)=>{
            globalThis[name] = /** @type {any} */ (new Proxy(saved[i], { construct(target, args){
                const array = Reflect.construct(target, args);
                made += array.byteLength;
                return array;
            } }));
        });
        /** @type {Uint8Array | null} */
        let read;
        try
        {
            read = unframe(framed);
        }
        finally
        {
            kinds.forEach((name, i)=>{
                globalThis[name] = /** @type {any} */ (saved[i]);
            });
        }
        assert.deepEqual(read, big);
        assert.equal(made, big.length, 'the record\'s own array and nothing more');
        const longer = framed.slice();
        longer[1]--;
        assert.equal(unframe(longer), null, 'more bytes than the record says is no record');
    });

test('a worker reserves decode tables only for the codes it reads', async()=>{
    const original = Int32Array;
    const input = new Uint8Array(5000).fill(7);
    const compressed = deflateRawSync(input);
    assert.equal(compressed[0] & 6, 4, 'dynamic codes');
    let bytes = 0;
    globalThis.Int32Array = new Proxy(original, {
        construct(target, args){
            const made = Reflect.construct(target, args);
            bytes += made.byteLength;
            return made;
        },
    });
    try
    {
        const fresh = await import(new URL('./record-frame.js?fresh', import.meta.url).href);
        assert.equal(bytes, 0);
        const out = new Uint8Array(input.length);
        assert.deepEqual(fresh.inflateRaw(compressed, out), input);
        const first = bytes;
        assert.ok(first > 0 && first < 2 * (1 << 15) * 4);
        assert.deepEqual(fresh.inflateRaw(compressed, out), input);
        assert.equal(bytes, first);
    }
    finally
    {
        globalThis.Int32Array = original;
    }
});
