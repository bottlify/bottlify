/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The unpacker over the run's memory (`inflate.js`) against zlib, at either width of address. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { constants, deflateRawSync, inflateRawSync } from 'node:zlib';
import { ROOM_BYTES, inflaterOf } from './inflate.js';
import { SOURCE_SHA256 } from './inflate.bytes.js';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { PARTS, sourceDigest } from '../../scripts/build-rust-bytes.mjs';

const PAGES = 64;
const [FROM, TO, ROOM] = [0x10003, 0x200005, 0x3f0000];

/** @param {boolean} wide */
function world(wide){
    const memory = new WebAssembly.Memory(/** @type {any} */ (wide
        ? { address: 'i64', initial: BigInt(PAGES), maximum: BigInt(PAGES), shared: true }
        : { initial: PAGES, maximum: PAGES, shared: true }));
    const bytes = new Uint8Array(memory.buffer);
    const inflate = inflaterOf(memory);
    return {
        bytes,
        /** @param {Uint8Array} packed @param {number} length */
        unpack(packed, length){
            // What lies round the places, and in the room, is another's.
            bytes.fill(0xee);
            bytes.set(packed, FROM);
            const made = inflate(FROM, packed.length, TO, length, ROOM);
            assert.ok(bytes.subarray(TO - 64, TO).every(one=>one === 0xee), 'before its room');
            assert.ok(bytes.subarray(TO + length, TO + length + 64).every(one=>one === 0xee),
                'past its room');
            assert.ok(bytes.subarray(ROOM + ROOM_BYTES, ROOM + ROOM_BYTES + 64)
                .every(one=>one === 0xee), 'past its tables');
            return made;
        },
    };
}

/** @param {number} seed */
const drawsOf = seed=>{
    let state = seed * 7919 + 1;
    return (/** @type {number} */ below)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 2 ** 32 * below);
    };
};

/** Bytes of one kind or another: noise, words again and again, runs, and those by turns.
 * @param {(below: number) => number} draw */
function bytesOf(draw){
    const length = [0, 1, 2, 300, 5000, 70_000, 300_000][draw(7)] + draw(7);
    const out = new Uint8Array(length);
    const few = 1 + draw(256);
    for (let at = 0; at < length;)
    {
        const kind = draw(4);
        const until = Math.min(length, at + 1 + draw(4000));
        const back = 1 + draw(Math.min(at || 1, 32768));
        const same = draw(256);
        for (; at < until; at++)
        {
            out[at] = kind === 0 ? draw(256) : kind === 1 ? draw(few)
                : kind === 2 && at >= back ? out[at - back] : same;
        }
    }
    return out;
}

test('the bytes are of the source: node modules/core/scripts/build-rust-bytes.mjs', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.inflate));
});

for (const wide of [false, true])
{
    const at = `${wide ? 64 : 32}-bit addresses`;
    test(`what zlib packs at every level and way is unpacked as it was, ${at}`, ()=>{
        const { unpack, bytes } = world(wide);
        const { Z_DEFAULT_STRATEGY, Z_FILTERED, Z_HUFFMAN_ONLY, Z_RLE, Z_FIXED } = constants;
        for (let seed = 1; seed <= 150; seed++)
        {
            const draw = drawsOf(seed);
            const plain = bytesOf(draw);
            const packed = deflateRawSync(plain, { level: draw(10), memLevel: 1 + draw(9),
                strategy: [Z_DEFAULT_STRATEGY, Z_FILTERED, Z_HUFFMAN_ONLY, Z_RLE,
                    Z_FIXED][draw(5)] });
            assert.equal(unpack(packed, plain.length), plain.length, `seed ${seed}`);
            assert.ok(Buffer.compare(bytes.subarray(TO, TO + plain.length), plain) === 0,
                `seed ${seed}: the bytes`);
            // With room to spare it makes as many; with one byte less it says it cannot.
            assert.equal(unpack(packed, plain.length + 40), plain.length);
            plain.length > 0 && assert.equal(unpack(packed, plain.length - 1), -1);
        }
    });

    test(`a stream cut or damaged ends as zlib says, and writes nothing past its room, ${at}`, ()=>{
        const { unpack, bytes } = world(wide);
        const said = { refused: 0, made: 0 };
        for (let seed = 1; seed <= 1500; seed++)
        {
            const draw = drawsOf(seed);
            const plain = bytesOf(draw).subarray(0, 3000);
            const packed = Uint8Array.from(deflateRawSync(plain, { level: draw(10) }));
            const broken = draw(3) === 0 ? packed.subarray(0, draw(packed.length)) : packed;
            for (let k = draw(4); k > 0 && broken.length > 0; k--)
            {
                broken[draw(broken.length)] ^= 1 << draw(8);
            }
            /** @type {Uint8Array | null} */
            let theirs = null;
            try
            {
                theirs = inflateRawSync(broken, { maxOutputLength: 20_000 });
            }
            catch {
                // Refused.
            }
            const made = unpack(broken, 20_000);
            if (theirs === null)
            {
                said.refused += made === -1 ? 1 : 0;
                continue;
            }
            said.made++;
            assert.equal(made, theirs.length, `seed ${seed}`);
            assert.ok(Buffer.compare(bytes.subarray(TO, TO + made), theirs) === 0, `seed ${seed}`);
        }
        assert.ok(said.refused > 300 && said.made > 300, JSON.stringify(said));
    });
}

test('a block unpacked makes no array on its way: next to nothing, whatever its length', async()=>{
    const memory = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true });
    const inflate = inflaterOf(memory);
    const plain = bytesOf(drawsOf(3)).subarray(0, 200_000);
    const packed = deflateRawSync(plain);
    new Uint8Array(memory.buffer).set(packed, FROM);
    const made = await bytesPerCall(()=>inflate(FROM, packed.length, TO, plain.length, ROOM),
        { calls: 300 });
    assert.ok(made < 100, `${made} bytes a block of ${plain.length}`);
});
