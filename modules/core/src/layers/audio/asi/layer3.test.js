/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { roomIn, soundRun } from '../output/sound.fixture.js';
import { decodeLayer3Frame as referenceFrame, incompleteTables } from './layer3.fixture.js';
import { LAYER3_STATE_BYTES, createLayer3, resetLayer3 } from './layer3.js';
import { makeStream, makeFrame, frameConfigurations } from './layer3-frames.fixture.js';
import { splitFrames } from './mp3.js';

/**
 * A reference decoder's samples (`tools/generators/mp3-fixtures.mjs`) for the
 * seeded streams and for any encoded ones in `fixtures/`.
 *
 * @type {{ stride: number, bound: number,
 *     random: { configuration: import('./layer3-frames.fixture.js').FrameConfiguration,
 *         seed: number, checksums: number[], samples: number[][] }[],
 *     encoded: { file: string, samples: number[][] }[] }}
 */
const FIXTURE = JSON.parse(gunzipSync(
    readFileSync(new URL('layer3.fixture.json.gz', import.meta.url))).toString());

/**
 * ISO/IEC 11172-4's full accuracy allows a decoder an RMS error of
 * 2^-15/sqrt(12) of full scale against the ideal output: two decoders that
 * each meet it are at most twice that apart, in 16-bit steps.
 */
const RMS_BOUND = 2 * 32768 * 2 ** -15 / Math.sqrt(12);

/** A decoder given a frame by itself.
 * @param {import('./layer3.js').DecodeLayer3} decode @returns {typeof referenceFrame} */
function wholeFrame(decode){
    return (state, frame, pcm)=>decode(state, frame, 0, frame.length, pcm);
}

/** The decoders held to the standard, each with the memory it reads and writes: the shipped one,
 * in Rust, over a run's, and the one it is held to. */
const DECODERS = [
    { name: 'in Rust', decode: wholeFrame(createLayer3(()=>soundRun).decode),
        room: (/** @type {number} */ bytes)=>roomIn(bytes) },
    { name: 'the reference', decode: referenceFrame,
        room: (/** @type {number} */ bytes)=>new Uint8Array(bytes) },
];
/** The one the test under way is of. */
let { decode: decodeLayer3Frame, room } = DECODERS[0];
/** A new stream's state. */
const newState = ()=>room(LAYER3_STATE_BYTES);
/** @param {number} count */
const newSamples = count=>{
    const bytes = room(count * 2);
    return new Int16Array(bytes.buffer, bytes.byteOffset, count);
};
/** A test of each decoder. @param {string} name @param {() => void} body */
const ofEach = (name, body)=>DECODERS.forEach(decoder=>test(`${name}: ${decoder.name}`, ()=>{
    ({ decode: decodeLayer3Frame, room } = decoder);
    body();
}));

/** @param {Uint8Array} bytes */
const checksum = bytes=>{
    let hash = 0x811c9dc5;
    for (const byte of bytes)
    {
        hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
    }
    return hash;
};

/**
 * Decodes `frames` in order and holds the samples kept in the fixture to
 * the bound; answers the squared differences and how many there were.
 *
 * @param {{ frame: Uint8Array, header: import('./mp3.js').FrameHeader }[]} frames
 * @param {number[][]} expected @param {string} name
 */
function compare(frames, expected, name){
    const state = newState();
    let squares = 0;
    let count = 0;
    frames.forEach(({ frame, header }, index)=>{
        const pcm = newSamples(header.samples * header.channels);
        decodeLayer3Frame(state, frame, pcm);
        expected[index].forEach((value, i)=>{
            const difference = pcm[i * FIXTURE.stride] - value;
            assert.ok(Math.abs(difference) <= FIXTURE.bound,
                `${name} frame ${index} sample ${i * FIXTURE.stride}: ${pcm[i * FIXTURE.stride]}`
                + ` where the reference has ${value}`);
            squares += difference * difference;
            count++;
        });
    });
    return { squares, count };
}

test('every Huffman code table is a complete prefix code', ()=>{
    assert.deepEqual(incompleteTables(), []);
});

ofEach('every version, rate, channel mode and block kind decodes as the reference does', ()=>{
    const configurations = frameConfigurations();
    assert.equal(FIXTURE.random.length, configurations.length, 'one stream for each');
    let squares = 0;
    let count = 0;
    for (const { configuration, seed, checksums, samples } of FIXTURE.random)
    {
        const frames = makeStream(configuration, seed, checksums.length);
        assert.deepEqual(frames.map(({ frame })=>checksum(frame)), checksums,
            'the frames the reference decoded, made again');
        const result = compare(frames, samples, JSON.stringify(configuration));
        squares += result.squares;
        count += result.count;
    }
    assert.ok(Math.sqrt(squares / count) <= RMS_BOUND,
        `RMS ${Math.sqrt(squares / count)} against ${RMS_BOUND}`);
});

ofEach('encoded streams decode as the reference does', ()=>{
    for (const { file, samples } of FIXTURE.encoded)
    {
        const bytes = new Uint8Array(readFileSync(new URL(`fixtures/${file}`, import.meta.url)));
        const frames = splitFrames(bytes).map(({ offset, header })=>
            ({ frame: bytes.subarray(offset, offset + header.length), header }));
        const { squares, count } = compare(frames, samples, file);
        assert.ok(Math.sqrt(squares / count) <= RMS_BOUND, `${file}: RMS ${Math.sqrt(squares / count)}`);
    }
});

/** MPEG-1 mono: one channel, two granules, the side information's fields at known bits. */
const MONO = { version: 3, rate: 0, mode: 3, extension: 0, kind: 'long' };

/** @param {Uint8Array} bytes @param {number} at @param {number} count @param {number} value */
const setBits = (bytes, at, count, value)=>{
    for (let i = 0; i < count; i++)
    {
        const bit = at + i;
        const mask = 0x80 >>> (bit & 7);
        bytes[bit >>> 3] = (value >>> (count - 1 - i)) & 1 ? bytes[bit >>> 3] | mask
            : bytes[bit >>> 3] & ~mask;
    }
};

ofEach('a frame reaching back past what is held is silence, and its bytes are kept', ()=>{
    const reaching = makeFrame(MONO, 4, 20).frame;
    const state = newState();
    const pcm = newSamples(1152).fill(7);
    // A stream's first frame reaching back, as after a seek: nothing is held.
    assert.equal(decodeLayer3Frame(state, reaching, pcm), false);
    assert.ok(pcm.every(sample=>sample === 0), 'written as silence');
    // Its main data is held all the same, for the next frame to reach into.
    assert.equal(decodeLayer3Frame(state, makeFrame(MONO, 5, 20).frame, pcm), true);
    assert.ok(pcm.some(sample=>sample !== 0));
    // And after a frame of its own, the same frame decodes.
    const after = newState();
    decodeLayer3Frame(after, makeFrame(MONO, 3).frame, pcm);
    assert.equal(decodeLayer3Frame(after, reaching, pcm), true);
});

ofEach('a reset decoder answers as a new one does', ()=>{
    const frames = makeStream({ version: 2, rate: 0, mode: 1, extension: 2, kind: 'short' }, 9, 3);
    const used = newState();
    const pcm = newSamples(1152);
    for (const { frame } of frames)
    {
        decodeLayer3Frame(used, frame, pcm);
    }
    resetLayer3(used);
    const fresh = newState();
    const a = newSamples(1152);
    const b = newSamples(1152);
    assert.equal(decodeLayer3Frame(used, frames[0].frame, a), true);
    assert.equal(decodeLayer3Frame(fresh, frames[0].frame, b), true);
    assert.deepEqual(a, b);
    assert.deepEqual(used, fresh);
});

ofEach('a granule whose scalefactors take more bits than it has is a broken frame: silence', ()=>{
    const broken = makeFrame(MONO, 3).frame.slice();
    // Granule 0: part2_3_length at bit 50 (after the header, main_data_begin,
    // private bits and scfsi), scalefac_compress at bit 79.
    setBits(broken, 50, 12, 1);
    setBits(broken, 79, 4, 15);
    const pcm = newSamples(1152).fill(5);
    assert.equal(decodeLayer3Frame(newState(), broken, pcm), false);
    assert.ok(pcm.every(sample=>sample === 0));
});

test('a frame longer than any is refused, and the numbers go back with the decoder', ()=>{
    const before = soundRun.figures().places.runs;
    const layer3 = createLayer3(()=>soundRun);
    assert.equal(soundRun.figures().places.runs, before, 'none placed before a frame');
    const state = roomIn(LAYER3_STATE_BYTES);
    assert.throws(()=>layer3.decode(state, new Uint8Array(4609), 0, 4609, new Int16Array(0)),
        RangeError);
    layer3.release();
    soundRun.give(state.byteOffset);
    assert.equal(soundRun.figures().places.runs, before);
});
