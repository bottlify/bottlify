/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { trackedRun } from '../../../system/byte-range.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver, testRange } from '../common/guest.fixture.js';
import { compress as encode, createCompressionFunctions, decompress as decode } from './lznt1.js';

const compress = (/** @type {Uint8Array} */ data)=>encode(data, testRange());
/** @param {Uint8Array} data @param {number} room @param {number} [offset]
 * @param {boolean} [fragment] */
const decompress = (data, room, offset, fragment)=>
    decode(data, room, testRange(), offset, fragment);

const text = (/** @type {string} */ value)=>Uint8Array.from([...value].map(ch=>ch.charCodeAt(0)));

test('a chunk of repeats is a copy token; one that would not shrink is stored as it is', ()=>{
    // "abcabcabc...": three literals, then one copy reaching back three.
    const packed = compress(text('abcabcabcabcabcabc'));
    const header = packed[0] | packed[1] << 8;
    assert.equal(header & 0xf000, 0xb000, 'compressed, signature 3');
    assert.equal((header & 0xfff) + 3, packed.length, 'the size counts the header');
    assert.deepEqual(decompress(packed, 100), { bytes: text('abcabcabcabcabcabc') });

    let seed = 0x12345678;
    const noise = Uint8Array.from({ length: 300 }, ()=>{
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        return seed & 0xff;
    });
    const raw = compress(noise);
    assert.equal((raw[0] | raw[1] << 8) & 0x8000, 0, 'stored raw');
    assert.equal(raw.length, noise.length + 2);
    assert.deepEqual(decompress(raw, 300), { bytes: noise });
});

test('a buffer of several chunks comes back whole, and cut where the room ends', ()=>{
    const data = Uint8Array.from({ length: 10000 }, (_, i)=>(i % 97 < 50 ? 0x41 : i & 0xff));
    const packed = compress(data);
    assert.ok(packed.length < data.length);
    assert.deepEqual(decompress(packed, data.length), { bytes: data });
    assert.deepEqual(decompress(packed, 5000), { bytes: data.subarray(0, 5000) });
    // A header of zero ends the stream before the input does.
    assert.deepEqual(decompress(Uint8Array.of(...packed, 0, 0, 0xff, 0xff), data.length),
        { bytes: data });
    assert.deepEqual(decompress(packed.subarray(0, 10), data.length), { bad: true });
});

test('the Rtl calls: formats, room, fragments', ()=>{
    const memory = new Uint8Array(0x10000);
    const view = new DataView(memory.buffer);
    const fns = createCompressionFunctions({
        guest: guestOver(memory),
    });
    const IN = 0x1000;
    const PACKED = 0x4000;
    const OUT = 0x8000;
    const FINAL = 0x100;
    const data = text('hello hello hello hello world, world, world!');
    memory.set(data, IN);

    assert.equal(fns.RtlGetCompressionWorkSpaceSize.handler([2, 0x110, 0x114]), 0);
    assert.ok(view.getUint32(0x110, true) > 0 && view.getUint32(0x114, true) > 0);
    assert.equal(fns.RtlGetCompressionWorkSpaceSize.handler([0, 0x110, 0x114]), 0xc000000d);
    assert.equal(fns.RtlGetCompressionWorkSpaceSize.handler([3, 0x110, 0x114]), 0xc000025f,
        'XPRESS is a format this system does not have');

    assert.equal(fns.RtlCompressBuffer.handler([0x102, IN, data.length, PACKED, 4, 4096, FINAL,
        0]), 0xc0000023, 'too little room');
    assert.equal(fns.RtlCompressBuffer.handler([0x102, IN, data.length, PACKED, 0x1000, 4096,
        FINAL, 0]), 0);
    const size = view.getUint32(FINAL, true);
    assert.equal(fns.RtlDecompressBuffer.handler([2, OUT, 0x1000, PACKED, size, FINAL]), 0);
    assert.equal(view.getUint32(FINAL, true), data.length);
    assert.deepEqual(memory.subarray(OUT, OUT + data.length), data);

    memory.fill(0, OUT, OUT + 0x100);
    assert.equal(fns.RtlDecompressFragment.handler([2, OUT, 5, PACKED, size, 6, FINAL, 0]), 0);
    assert.deepEqual(memory.subarray(OUT, OUT + 5), text('hello'));
    assert.equal(view.getUint32(FINAL, true), 5);

    memory.set([0x05, 0xb0, 0x01, 0x41, 0x10, 0x00], PACKED);
    assert.equal(fns.RtlDecompressBuffer.handler([2, OUT, 0x100, PACKED, 6, FINAL]), 0xc0000242,
        'a copy before anything was written');
});

test('a stream needs a whole first chunk, and a fragment reads chunks as 4096 bytes', ()=>{
    const BAD = { bad: true };
    assert.deepEqual(decompress(new Uint8Array(0), 100), BAD, 'no chunk at all');
    assert.deepEqual(decompress(Uint8Array.of(0x01), 100), BAD, 'half a header');
    assert.deepEqual(decompress(Uint8Array.of(0x07, 0x30, 0x57), 0), BAD,
        'an incomplete first chunk, even with no room');
    assert.deepEqual(decompress(Uint8Array.of(0x00, 0xb0, 0x02, 0x00, 0xb0), 0),
        { bytes: new Uint8Array(0) }, 'no room: the chunks after the first are not read');

    const stored = Uint8Array.of(0x03, 0x30, ...text('Wine'));
    assert.deepEqual(decompress(stored, 100), { bytes: text('Wine') }, 'a short stored chunk');
    assert.deepEqual(decompress(stored, 100, 0, true), BAD,
        'a fragment refuses a stored chunk shorter than 4096');
    const packed = Uint8Array.of(0x04, 0xb0, 0x00, ...text('Wine'));
    assert.deepEqual(decompress(packed, 100, 1, true), { bytes: text('ine') });
    assert.deepEqual(decompress(packed, 100, 4095, true), { bytes: new Uint8Array(1) },
        'past the data: the rest of the chunk, zeros');
    assert.deepEqual(decompress(packed, 100, 4096, true), { bytes: new Uint8Array(0) });
    assert.deepEqual(decompress(Uint8Array.of(...packed, 0x08, 0xb0), 100, 4096, true), BAD,
        'a chunk passed over must still be whole');
});

test('split input and overlapping output use one temporary Cellar result', async()=>{
    const memory = new Uint8Array(0x6000);
    const guest = guestOver(memory);
    const run = await trackedRun();
    guest.run = run;
    guest.view = ()=>assert.fail('joined a compression input');
    const direct = guest.contiguous;
    guest.contiguous = (at, size)=>size <= 4096 - at % 4096 ? direct(at, size) : null;
    const fns = createCompressionFunctions({ guest });
    const data = new Uint8Array(9000).fill(0x53);
    memory.set(data, 0xfff);
    assert.equal(fns.RtlCompressBuffer.handler([2, 0xfff, data.length, 0xfff, 256, 4096,
        0x100, 0]), 0);
    const size = guest.u32(0x100);
    assert.equal(run.count(), 0);
    assert.equal(fns.RtlDecompressBuffer.handler([2, 0xfff, 0xffffffff, 0xfff, size, 0x100]), 0);
    assert.equal(guest.u32(0x100), data.length);
    assert.deepEqual(memory.subarray(0xfff, 0xfff + data.length), data);
    assert.equal(run.count(), 0);
    memory.set([0, 0x30, 0x70, 5, 0xb0], 0xfff);
    assert.equal(fns.RtlDecompressBuffer.handler([2, 0x4000, 100, 0xfff, 5, 0x100]), 0xc0000242);
    assert.equal(memory[0x4000], 0, 'bad later chunk leaves the output untouched');
    run.close();
});
