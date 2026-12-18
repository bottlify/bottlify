/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { frame, inflateRaw, plain, unframe, unframeLater } from './record-frame.js';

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

test('a compressed record is copied once, its pieces straight behind the kind byte', async()=>{
    const big = sample(5, 300000);
    const joined = Response.prototype.arrayBuffer;
    const set = Uint8Array.prototype.set;
    let joins = 0;
    let copied = 0;
    Response.prototype.arrayBuffer = function(){
        joins++;
        return joined.call(this);
    };
    /** @type {ArrayBufferLike[]} */
    const targets = [];
    /** @type {(this: Uint8Array, source: ArrayLike<number>, at?: number) => void} */
    const counted = function(source, at){
        targets.push(this.buffer);
        copied += source.length;
        return set.call(this, source, at);
    };
    Uint8Array.prototype.set = /** @type {any} */ (counted);
    /** @type {Uint8Array} */
    let framed;
    try
    {
        framed = await frame(big);
    }
    finally
    {
        Response.prototype.arrayBuffer = joined;
        Uint8Array.prototype.set = set;
    }
    assert.equal(framed[0], 2, 'compressed');
    assert.equal(joins, 0, 'no join of the stream before the frame is laid');
    assert.ok(copied >= framed.length - 1 && targets.includes(framed.buffer), 'laid by set');
    assert.deepEqual(unframe(framed), big);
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
