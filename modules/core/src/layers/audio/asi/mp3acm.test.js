/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMp3AcmCodec } from './mp3acm.js';
import { decodeLayer3, decodeLayer3Frame } from './layer3.fixture.js';
import { LAYER3_STATE_BYTES } from './layer3.js';
import { makeStream } from './layer3-frames.fixture.js';

/** MPEG-1 layer III, 128 kbit/s, 44.1 kHz, stereo, and nothing coded: silence. */
const FRAME = new Uint8Array(417);
FRAME.set([0xff, 0xfb, 0x90, 0x00]);
const FRAME_PCM = 1152 * 2 * 2;

/** Where a test puts the program's source, and where it is given samples. */
const SOURCE = 0x40000;
const DESTINATION = 0x80000;

/** @param {number} rate @param {number} channels @param {number} [tag] */
const format = (rate, channels, tag = 0x55)=>({
    tag, channels, rate, blockAlign: tag === 1 ? channels * 2 : 1, bits: tag === 1 ? 16 : 0,
    samplesPerBlock: 0, coefficients: [], averageBytes: 16000,
});

/**
 * A flat guest the codec reads and writes in place, and what it allocated.
 */
function guest(){
    const bytes = new Uint8Array(0x100000);
    let next = 0x10000;
    /** @type {[number, number][]} */
    const allocations = [];
    /** @type {number[]} */
    const freed = [];
    /** @type {string[]} */
    const losses = [];
    const codec = createMp3AcmCodec({
        window: (address, length)=>bytes.subarray(address, address + length),
        writeBytes: (address, data)=>bytes.set(data, address),
        allocate: (size, alignment = 16)=>{
            const address = Math.ceil(next / alignment) * alignment;
            next = address + size;
            allocations.push([size, alignment]);
            return address;
        },
        free: address=>freed.push(address),
        decode: decodeLayer3, lose: text=>losses.push(text),
    });
    return {
        bytes, codec, allocations, freed, losses,
        /**
         * One acmStreamConvert: the source put where the program has it.
         *
         * @param {ReturnType<typeof codec.open>} stream @param {Uint8Array} source
         * @param {number} room
         */
        convert: (stream, source, room)=>{
            bytes.set(source, SOURCE);
            const { consumed, produced } = stream.convert(SOURCE, source.length, DESTINATION, room);
            return { consumed, output: bytes.slice(DESTINATION, DESTINATION + produced) };
        },
    };
}

/** @param {Uint8Array} frame @param {number} count */
const repeated = (frame, count)=>{
    const bytes = new Uint8Array(frame.length * count);
    for (let index = 0; index < count; index++)
    {
        bytes.set(frame, index * frame.length);
    }
    return bytes;
};

test('the driver lists MPEG Layer-3 at the rates and channels MPEG audio has', ()=>{
    const { codec } = guest();
    assert.equal(codec.tag, 0x55);
    const listed = codec.formats.map(one=>`${one.rate}/${one.channels}`);
    assert.ok(listed.includes('22050/2') && listed.includes('44100/1') && listed.includes('8000/2'));
    const stereo = codec.formats.find(one=>one.rate === 44100 && one.channels === 2);
    const view = new DataView(/** @type {any} */ (stereo).bytes.buffer);
    assert.equal(view.getUint16(16, true), 12, 'an MPEGLAYER3WAVEFORMAT extension');
    assert.equal(view.getUint16(18, true), 1, 'MPEGLAYER3_ID_MPEG');
});

test('it decodes to 16-bit PCM of the stream\'s own rate and channels, and nothing else', ()=>{
    const { codec } = guest();
    assert.ok(codec.converts(format(44100, 2), format(44100, 2, 1)));
    assert.equal(codec.converts(format(44100, 2), format(22050, 2, 1)), false);
    assert.equal(codec.converts(format(44100, 2), format(44100, 1, 1)), false);
});

test('a stream takes every byte, keeps a cut frame and what did not fit for the next call', ()=>{
    // As the Windows codec: SndDrv streams voice lines a file read at a time
    // and never reads back how much of its source was used.
    const g = guest();
    const stream = g.codec.open(format(44100, 2), format(44100, 2, 1));
    const id3 = Uint8Array.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 2, 0, 0]);
    const source = new Uint8Array(id3.length + FRAME.length * 3 + 100);
    source.set(id3);
    source.set(repeated(FRAME, 3), id3.length);
    source.set(FRAME.subarray(0, 100), id3.length + FRAME.length * 3);
    const first = g.convert(stream, source, FRAME_PCM * 2);
    assert.equal(first.consumed, source.length, 'all of it taken');
    assert.equal(first.output.length, FRAME_PCM * 2, 'as much as the room holds');
    const rest = g.convert(stream, FRAME.subarray(100), FRAME_PCM * 4);
    assert.equal(rest.consumed, FRAME.length - 100);
    assert.equal(rest.output.length, FRAME_PCM * 2,
        'the frame that did not fit, then the one whose rest arrived');
    assert.equal(stream.size(FRAME.length * 3, true) >= FRAME_PCM * 3, true,
        'the size it asks for holds what it decodes');
});

test('fed in pieces that cut frames, a stream gives every frame once', ()=>{
    const g = guest();
    const stream = g.codec.open(format(44100, 2), format(44100, 2, 1));
    const frames = 20;
    const source = repeated(FRAME, frames);
    let produced = 0;
    for (let at = 0; at < source.length; at += 836)
    {
        produced += g.convert(stream, source.subarray(at, at + 836), 0x2000).output.length;
    }
    for (let drained = -1; drained !== 0;)
    {
        drained = g.convert(stream, new Uint8Array(0), 0x2000).output.length;
        produced += drained;
    }
    assert.equal(produced, frames * FRAME_PCM);
});

/** MPEG-1 layer III, 64 kbit/s, 44.1 kHz, mono, no padding: the 208 bytes every frame of it is. */
const MONO_FRAME = new Uint8Array(208);
MONO_FRAME.set([0xff, 0xfb, 0x50, 0xc0]);
const MONO_FRAME_PCM = 1152 * 2;

test('the source a destination is asked for decodes into it, so a caller that feeds that much '
    + 'each time and never drains the stream is given every frame', ()=>{
    // SndDrv's voice lines: acmStreamSize from 0x2000 destination bytes once,
    // then that many source bytes into each acmStreamConvert, reading back
    // only cbDstLengthUsed -- and nothing more is asked once the file ends.
    const extra = new Uint8Array(12);
    const view = new DataView(extra.buffer);
    view.setUint16(0, 1, true);
    view.setUint32(2, 2, true);
    view.setUint16(6, MONO_FRAME.length, true);
    view.setUint16(8, 1, true);
    for (const [from, frame, pcm] of /** @type {[any, Uint8Array, number][]} */ ([
        [{ ...format(44100, 1), averageBytes: 8000, extra }, MONO_FRAME, MONO_FRAME_PCM],
        [format(44100, 2), FRAME, FRAME_PCM],
    ]))
    {
        const g = guest();
        const stream = g.codec.open(from, format(44100, from.channels, 1));
        const chunk = stream.size(0x2000, false);
        assert.ok(chunk >= frame.length, 'a frame at least');
        const frames = 40;
        const source = repeated(frame, frames);
        let produced = 0;
        for (let at = 0; at < source.length; at += chunk)
        {
            const { output } = g.convert(stream, source.subarray(at, at + chunk), 0x2000);
            assert.ok(output.length <= 0x2000);
            produced += output.length;
        }
        assert.equal(produced, frames * pcm, `every frame of ${from.channels} channels`);
    }
});

test('a stream decodes in place what the decoder decodes from the frames themselves', ()=>{
    const frames = makeStream({ version: 2, rate: 0, mode: 0, extension: 0, kind: 'short' }, 7, 8);
    const g = guest();
    const stream = g.codec.open(format(22050, 2), format(22050, 2, 1));
    const file = new Uint8Array(frames.reduce((sum, { frame })=>sum + frame.length, 0));
    let at = 0;
    for (const { frame } of frames)
    {
        file.set(frame, at);
        at += frame.length;
    }
    // Cut across frames, with less room than a call's frames give.
    const parts = [];
    for (let from = 0; from < file.length; from += 500)
    {
        parts.push(g.convert(stream, file.subarray(from, from + 500), 3000).output);
    }
    for (let drained = -1; drained !== 0;)
    {
        const { output } = g.convert(stream, new Uint8Array(0), 3000);
        drained = output.length;
        parts.push(output);
    }
    const got = new Uint8Array(parts.reduce((sum, part)=>sum + part.length, 0));
    at = 0;
    for (const part of parts)
    {
        got.set(part, at);
        at += part.length;
    }
    const state = new Uint8Array(LAYER3_STATE_BYTES);
    const expected = new Int16Array(frames.length * 1152);
    frames.forEach(({ frame }, index)=>{
        decodeLayer3Frame(state, frame, expected.subarray(index * 1152, (index + 1) * 1152));
    });
    assert.deepEqual(new Int16Array(got.buffer), expected);
    assert.deepEqual(g.losses, []);
});

test('a stream holds one aligned region in the guest, more only for what a caller hands in past'
    + ' its room, and gives it all back when closed', ()=>{
    const g = guest();
    const stream = g.codec.open(format(44100, 2), format(44100, 2, 1));
    assert.deepEqual(g.allocations, [[0x8000, 0x8000]]);
    // Forty frames for the room of one: the rest is held, in the guest.
    assert.equal(g.convert(stream, repeated(FRAME, 40), FRAME_PCM).output.length, FRAME_PCM);
    assert.equal(g.allocations.length, 2);
    assert.ok(g.allocations[1][0] >= FRAME.length * 39);
    let produced = FRAME_PCM;
    for (let drained = -1; drained !== 0;)
    {
        drained = g.convert(stream, new Uint8Array(0), FRAME_PCM * 8).output.length;
        produced += drained;
    }
    assert.equal(produced, 40 * FRAME_PCM, 'none of it lost');
    stream.close?.();
    assert.equal(g.freed.length, 2);
});
