/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { testRun } from '../../../system/byte-run.fixture.js';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitGuestOver, testAtWidths } from '../common/guest.fixture.js';
import { ICDECOMPRESS, ICDECOMPRESSEX } from './structs.js';
import { fourcc, SYSTEM_CODECS, ICM_DECOMPRESS, ICM_DECOMPRESS_GET_FORMAT,
    ICM_DECOMPRESS_GET_PALETTE } from './codecs.js';
import { createRle8Encoder, decodeRle, encodeRle8 } from './rle.js';
import { decodeVideo1 } from './video1.js';
import { decodeCinepak, newCinepakState } from './cinepak.js';
import { liesIn } from '../../../system/buffer-now.js';

test('a run-length picture: runs, an absolute group padded to a word, a move and the end', ()=>{
    // 4x3, bottom row first: row 0 = 7 7 7 1; row 1 = 2 3 4 (absolute) then a move
    // one row up, to row 2 column 3, where 9 is drawn.
    const data = Uint8Array.of(3, 7, 1, 1, 0, 0, 0, 3, 2, 3, 4, 0, 0, 2, 0, 1, 1, 9, 0, 1);
    const pixels = decodeRle(data, 4, 3, 8, new Uint8Array(12).fill(0xee));
    assert.deepEqual([...pixels], [7, 7, 7, 1, 2, 3, 4, 0xee, 0xee, 0xee, 0xee, 9]);
    // Nibbles: a run alternates its two indices; an absolute group of 3 takes two bytes.
    const four = decodeRle(Uint8Array.of(4, 0x12, 0, 3, 0x34, 0x50, 0, 1), 7, 1, 4);
    assert.deepEqual([...four], [1, 2, 1, 2, 3, 4, 5]);
});

test('the encoder writes the frame msrle32 writes, an unchanged row its end of line', ()=>{
    // Wine's msvfw32 test: one row of 32 pixels and the bytes Windows answers.
    const row = new Uint8Array(32);
    row.set([1, 2, 3, 3, 3, 3, 2, 3, 1]);
    assert.deepEqual([...encodeRle8(row, 32, 1, 32, null)],
        [1, 1, 1, 2, 4, 3, 0, 3, 2, 3, 1, 0, 23, 0, 0, 0, 0, 1]);
    assert.deepEqual([...encodeRle8(row, 32, 1, 32, row)], [0, 0, 0, 1]);
    // What it writes reads back as what it was given.
    const picture = Uint8Array.from({ length: 64 }, (_, i)=>(i * 7 % 5 === 0 ? 4 : i % 3));
    assert.deepEqual([...decodeRle(encodeRle8(picture, 16, 4, 16, null), 16, 4, 8)], [...picture]);
});

test('Video 1: a skip keeps the frame before, and the one-, two- and eight-colour blocks', ()=>{
    // 8x4 at 8 bits: block 0 one colour 0x21 (code 0x8021), block 1 two colours.
    const pixels = new Uint8Array(32).fill(0xee);
    // Two colours: flags 0x00ff - the low eight pixels (rows 0-1) take the first colour.
    decodeVideo1(Uint8Array.of(0x21, 0x80, 0xff, 0x00, 5, 6), 8, 4, 8, pixels);
    for (let y = 0; y < 4; y++)
    {
        assert.deepEqual([...pixels.subarray(y * 8, y * 8 + 4)], [0x21, 0x21, 0x21, 0x21]);
        assert.deepEqual([...pixels.subarray(y * 8 + 4, y * 8 + 8)], y < 2 ? [5, 5, 5, 5] : [6, 6,
            6, 6]);
    }
    // A skip of two blocks leaves both as they were.
    const before = pixels.slice();
    decodeVideo1(Uint8Array.of(0x02, 0x84), 8, 4, 8, pixels);
    assert.deepEqual(pixels, before);
    // 16 bits, eight colours: each 2x2 quarter its own pair; flags 0 chooses each pair's second.
    const words = new Uint16Array(16);
    const colours = [0x8001, 2, 3, 4, 5, 6, 7, 8];
    const data = [0x00, 0x00, ...colours.flatMap(c=>[c & 255, c >> 8])];
    decodeVideo1(Uint8Array.from(data), 4, 4, 16, words);
    assert.deepEqual([...words], [2, 2, 4, 4, 2, 2, 4, 4, 6, 6, 8, 8, 6, 6, 8, 8]);
});

test('Cinepak: a key frame of V1 and V4 blocks from full colour codebooks', ()=>{
    /** @param {number} id @param {number[]} body */
    const chunk = (id, body)=>[id, 0, (body.length + 4) >> 8, (body.length + 4) & 255, ...body];
    // V4 entry 0: luma 10 20 30 40, U 0 V 0 (grey); V1 entry 0: luma 100, U 2, V -3.
    const v4 = chunk(0x20, [10, 20, 30, 40, 0, 0]);
    const v1 = chunk(0x22, [100, 100, 100, 100, 2, 0xfd]);
    // An intra image chunk, 8x4: block 0 V4 (flag bit set), block 1 V1 (clear).
    const image = chunk(0x30, [0x80, 0, 0, 0, 0, 0, 0, 0, 0]);
    const strip = [...v4, ...v1, ...image];
    const stripHeader = [0x10, 0, (strip.length + 12) >> 8, (strip.length + 12) & 255,
        0, 0, 0, 0, 0, 4, 0, 8];
    const frame = [0, 0, 0, 0, 0, 8, 0, 4, 0, 1, ...stripHeader, ...strip];
    const rgb = new Uint8Array(8 * 4 * 3);
    const state = newCinepakState(testRun);
    decodeCinepak(Uint8Array.from(frame), 8, 4, rgb, state);
    state.clear();
    const at = (/** @type {number} */ x, /** @type {number} */ y)=>[...rgb.subarray((y * 8 +
        x) * 3, (y * 8 + x) * 3 + 3)];
    // V4 block: each quarter the four lumas of entry 0, as grey.
    assert.deepEqual([at(0, 0), at(1, 0), at(0, 1), at(1, 1)],
        [[10, 10, 10], [20, 20, 20], [30, 30, 30], [40, 40, 40]]);
    assert.deepEqual(at(2, 2), [10, 10, 10]);
    // V1 block: R = Y + 2V, G = Y - U/2 - V, B = Y + 2U - every pixel the same.
    assert.deepEqual(at(4, 0), [94, 102, 104]);
    assert.deepEqual(at(7, 3), [94, 102, 104]);
});

/** @param {4 | 8} width */
function codecMachine(width, size = 0x29000){
    const ram = new Uint8Array(size);
    const from = 0xfd4;
    const to = 0x2000;
    const call = 0x3000;
    const input = 0x3fff;
    const output = 0x5fff;
    const guest = splitGuestOver(ram, width, [0x1000, 0x4000, 0x400a, 0x6000]);
    guest.view = ()=>assert.fail('staged compressed bytes or palette');
    const snapshot = guest.snapshot;
    guest.snapshot = ()=>assert.fail('copied compressed bytes or palette');
    const D = ICDECOMPRESS.at(width);
    guest.setPtr(call + D.lpbiInput, from);
    guest.setPtr(call + D.lpInput, input);
    guest.setPtr(call + D.lpbiOutput, to);
    guest.setPtr(call + D.lpOutput, output);
    /** @param {string} name */
    const open = name=>{
        const codec = SYSTEM_CODECS.find(one=>one.handler === fourcc(name));
        assert.ok(codec);
        return codec.open(guest);
    };
    return { ram, guest, from, to, call, input, output, open, snapshot };
}

testAtWidths('split palette and frame decode straight into multi-chunk RGB rows', width=>{
    const { guest, from, to, call, input, output, open } = codecMachine(width);
    const send = open('mrle');
    const pixels = 32769;
    guest.set32s(from, [40, pixels, 1, 0x80001, 1, 260, 0, 0, 2, 0, 0, 0x7f112233]);
    assert.equal(send(ICM_DECOMPRESS_GET_FORMAT, from, 0), 48);
    assert.equal(send(ICM_DECOMPRESS_GET_FORMAT, from, to), 0);
    assert.equal(guest.u32(to + 44), 0x7f112233);
    guest.set32(to + 44, 0);
    assert.equal(send(ICM_DECOMPRESS_GET_PALETTE, from, to), 0);
    assert.equal(guest.u32(to + 44), 0x7f112233);
    for (let at = 0; at < 258; at += 2)
    {
        guest.set16(input + at, 0x100 | (at === 256 ? 129 : 255));
    }
    guest.set16(input + 258, 0x100);
    guest.setBytes = ()=>assert.fail('staged palette expansion');
    for (const size of [3, 4])
    {
        guest.set32s(to, [40, pixels, 1, (size * 8 << 16) | 1, 0]);
        guest.fill(output, 0xee, pixels * size + 1);
        assert.equal(send(ICM_DECOMPRESS, call, 0), 0);
        for (const x of [0, 16384, 21845, 32768])
        {
            assert.equal(guest.u32(output + x * size) & 0xffffff, 0x112233);
            if (size === 4)
            {
                assert.equal(guest.u8(output + x * size + 3), 0);
            }
        }
        assert.equal(guest.u8(output + pixels * size), 0xee);
    }
});

testAtWidths('an output over its own palette preserves only the table in run memory', width=>{
    const { guest, from, to, call, input, open, snapshot } = codecMachine(width);
    const send = open('mrle');
    guest.set32s(from, [40, 4, 1, 0x80001, 1, 4, 0, 0, 2, 0, 0, 0x7f112233]);
    guest.set32s(to, [40, 4, 1, 0x200001, 0]);
    guest.set32(input, 0x01000104);
    guest.setPtr(call + ICDECOMPRESS.at(width).lpOutput, from + 44);
    let saves = 0;
    guest.snapshot = (at, length, into)=>{
        assert.equal(at, from + 40);
        assert.equal(length, 8);
        assert.ok(into && liesIn(into, guest.run?.memory));
        saves++;
        return snapshot(at, length, into);
    };
    assert.equal(send(ICM_DECOMPRESS, call, 0), 0);
    assert.equal(saves, 1);
    for (let x = 0; x < 4; x++)
    {
        assert.equal(guest.u32(from + 44 + x * 4), 0x112233);
    }
});

testAtWidths('4-bit DIB output preserves neighbours on both edges of an Ex rectangle', width=>{
    const { guest, from, to, call, input, output, open } = codecMachine(width);
    const send = open('mrle');
    guest.set32s(from, [40, 4, 1, 0x40001, 2, 4]);
    guest.set32s(to, [40, 4, 1, 0x40001, 0]);
    guest.set32(input, 0x01001204);
    guest.fill(output, 0xee, 12);
    assert.equal(send(ICM_DECOMPRESS, call, 0), 0);
    assert.equal(guest.u32(output), 0x1212);
    guest.set32s(to, [40, 8, 3, 0x40001, 0]);
    guest.set32s(call + ICDECOMPRESSEX.at(width).xDst, [1, 0, 4, 1, 0, 0, 4, 1]);
    assert.equal(send(0x403e, call, 0), 0);
    assert.equal(guest.u32(output + 4), 0xeeeeeeee);
    assert.equal(guest.u32(output + 8), 0xee2e21e1);
});

testAtWidths('split Video 1 and Cinepak read their frame without staging it', width=>{
    const { guest, from, to, call, input, output, open } = codecMachine(width);
    guest.set32s(from, [40, 4, 4, 0x100001, fourcc('MSVC'), 2]);
    guest.set32s(to, [40, 4, 4, 0x200001, 0]);
    guest.set16(input, 0xfc00);
    assert.equal(open('msvc')(ICM_DECOMPRESS, call, 0), 0);
    assert.equal(guest.u32(output), 0xff0000);
    const stream = Uint8Array.of(0, 0, 0, 35, 0, 4, 0, 4, 0, 1,
        0x10, 0, 0, 25, 0, 0, 0, 0, 0, 4, 0, 4,
        0x26, 0, 0, 8, 7, 7, 7, 7, 0x32, 0, 0, 5, 0);
    guest.set32s(from, [40, 4, 4, 0x180001, fourcc('cvid'), stream.length]);
    guest.setBytes(input, stream);
    assert.equal(open('cvid')(ICM_DECOMPRESS, call, 0), 0);
    assert.equal(guest.u32(output), 0x070707);
});

testAtWidths('split RLE literals, pairs and delta rows go straight to the output', width=>{
    const { guest, ram, input, output } = codecMachine(width);
    const previous = 0x8ffb;
    const encoder = createRle8Encoder(guest);
    const row = Uint8Array.from({ length: 528 }, (_, i)=>i & 255);
    guest.setBytes(input, row);
    guest.setBytes(previous, row);
    guest.set8(input + 7, 0xff);
    guest.set8(input + 8, 0xff);
    const { key, length } = encoder.write(input, output, previous, 263, 2, 264, false);
    assert.equal(key, false);
    const expected = encodeRle8(ram.subarray(input, input + 528), 263, 2, 264, row);
    assert.deepEqual(ram.subarray(output, output + length), expected);
    const delta = decodeRle(expected, 263, 2, 8);
    assert.deepEqual(delta.subarray(0, 263), ram.subarray(input, input + 263));
    assert.ok(delta.subarray(263).every(value=>value === 0));
});

testAtWidths('a bad input range cannot replace the last valid delta frame', width=>{
    const { guest, from, to, call, input, output, open, ram } = codecMachine(width);
    const send = open('msvc');
    const format = (/** @type {number} */ columns, /** @type {number} */ size)=>{
        guest.set32s(from, [40, columns, 4, 0x100001, fourcc('MSVC'), size]);
        guest.set32s(to, [40, columns, 4, 0x200001, 0]);
    };
    format(4, 2);
    guest.set16(input, 0xfc00);
    assert.equal(send(ICM_DECOMPRESS, call, 0), 0);
    assert.equal(guest.u32(output), 0xff0000);
    format(8, ram.length - input + 1);
    assert.throws(()=>send(ICM_DECOMPRESS, call, 0), { code: 'GUEST_ACCESS' });
    format(4, 2);
    guest.set16(input, 0x8401);
    guest.fill(output, 0, 64);
    assert.equal(send(ICM_DECOMPRESS, call, 0), 0);
    assert.equal(guest.u32(output), 0xff0000);
});

test('both small and page-backed Video 1 frame placements are aligned for RGB555', async()=>{
    const run = await trackedRun();
    const guard = run.place(3);
    const { guest, from, to, call, input, output, open } = codecMachine(4, 0x90000);
    const place = run.place;
    const sizes = /** @type {number[]} */ ([]);
    run.place = size=>{
        const at = place(size);
        assert.equal(at % Uint16Array.BYTES_PER_ELEMENT, 0);
        sizes.push(size);
        return at;
    };
    guest.run = run;
    const send = open('msvc');
    for (const [width, height] of [[4, 4], [1024, 256]])
    {
        guest.set32s(from, [40, width, height, 0x100001, fourcc('MSVC'), 2]);
        guest.set32s(to, [40, width, height, 0x100001, 0]);
        guest.set16(input, 0xfc00);
        assert.equal(send(ICM_DECOMPRESS, call, 0), 0);
        assert.equal(guest.u16(output), 0x7c00);
    }
    assert.deepEqual(sizes, [32, 524288]);
    assert.equal(send(0x400e, 0, 0), 0);
    run.give(guard);
    run.close();
});

test('split RLE pairs share one validated source across interleaved writes', ()=>{
    const { guest, input, output } = codecMachine(4);
    const encoder = createRle8Encoder(guest);
    const span = 2048;
    for (let i = 0; i < span; i++)
    {
        guest.set8(input + i, i >> 1);
    }
    let windows = 0;
    const borrow = guest.contiguous;
    guest.contiguous = (at, length)=>{
        windows++;
        return borrow(at, length);
    };
    const { length } = encoder.write(input, output, 0x8000, span, 1, span, true);
    assert.equal(length, span + 4);
    assert.equal(windows, 0, 'no field view for each pair');
    for (let i = 0; i < span; i += 2)
    {
        assert.equal(guest.u16(output + i), 2 | ((i >> 1) & 255) << 8);
    }
});
