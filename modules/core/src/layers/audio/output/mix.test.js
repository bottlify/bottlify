/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mixBlock, mixSlot, playedIn, soundMemory, soundRun } from './sound.fixture.js';
import { mixBlock as referenceBlock, playedTable, resampleInto } from './mix.fixture.js';

import {
    createTable, deviceBytes, tableViews, writerOf,
    STATE, OPENING, GENERATION, RATE, CHANNELS, BITS, GAIN, PAUSED, DROP_TO,
    STATE_OPEN, GAIN_SCALE, TABLE_BYTES, KIND, KIND_DMA, BASE,
    LENGTH, LOOPING, PLAY, PLAYS,
    FRESH, STREAM, STREAMS, POSITION, LAPS, ENDS, HELD, ENDED, GAVE_UP,
    FLOAT_SAMPLES, WHOLE, LEFT_CUT, RIGHT_CUT, sampleBytes,
    ARENA_UNIT, RING_BYTES, layRing, ringIn,
} from './table.js';
import { createMixer } from './mixer.js';
import { convert, pcmSample, sideOf } from './reference.fixture.js';
import { allocationPerCall } from '../../../../../../tools/fixtures/allocation.mjs';

/**
 * The device a test plays slot 0 of a table on: the shipped one, in Rust, and the reference.
 *
 * @type {{ name: string, open: (table: Uint8Array) => {
 *     mix: (block: Float32Array, frames: number) => number,
 *     block: (block: Float32Array, frames: number) => number,
 *     waitOut: () => void, words: () => Int32Array } }[]}
 */
const DEVICES = [
    { name: 'in Rust', open(table){
        const played = playedIn(table);
        return { mix: (block, frames)=>mixSlot(played, 0, block, frames),
            block(_block, frames){
                // Where it lies, as the worklet has it.
                played.device.clear(frames);
                return played.device.mix(played.at, frames);
            },
            waitOut: ()=>played.waitOut(0), words: ()=>played.words(0) };
    } },
    { name: 'the reference', open(table){
        const played = playedTable(table, soundRun.memory);
        const [first] = played.slots;
        return { mix: (block, frames)=>resampleInto(first, played.ram, block, frames, 48000),
            block: (block, frames)=>referenceBlock(played, block, frames),
            waitOut(){
                first.waited = Infinity;
            },
            words: ()=>first.device.words };
    } },
];
/** The one the test under way plays on. */
let on = DEVICES[0];
/** A test of each device. @param {string} name @param {() => void | Promise<void>} body */
const onEach = (name, body)=>DEVICES.forEach(device=>test(`${name}: ${device.name}`, ()=>{
    on = device;
    return body();
}));

/** @param {number[]} samples signed 16-bit, interleaved */
const pcm16 = samples=>{
    const bytes = new Uint8Array(samples.length * 2);
    const view = new DataView(bytes.buffer);
    samples.forEach((value, at)=>view.setInt16(at * 2, value, true));
    return bytes;
};

/**
 * A new table and a span of its arena for one sound, gone with the output.
 *
 * @param {number} bytes
 */
function tableWith(bytes){
    const { table, arenas = { arenaAt: 0, ringsAt: 0 } } = soundMemory();
    const { arenaAt } = arenas;
    createTable(table, 48000, arenas, 1);
    const at = soundRun.spansAt(arenaAt).place(bytes);
    return { table, at, arenaAt };
}

/**
 * Slot 0 of a new table, open, as the engine writes it (`engine`) and the
 * device plays it (`mix`).
 */
function slot(){
    const { table, at, arenaAt } = tableWith(RING_BYTES);
    layRing(soundRun.memory, at);
    const { ring } = ringIn(soundRun.memory, at);
    const parts = tableViews(table).slots[0];
    const played = on.open(table);
    const engine = writerOf(parts.engine);
    engine.begin();
    engine.put(STATE, STATE_OPEN);
    engine.put(OPENING, 1);
    engine.put(BASE, at / ARENA_UNIT);
    engine.put(GAIN, GAIN_SCALE);
    engine.end();
    /** @param {Float32Array} block @param {number} frames */
    const device = (block, frames)=>played.mix(block, frames);
    /** A block with the queue's lead waited out (`hasLead`): most tests feed a few frames. */
    const mix = (/** @type {Float32Array} */ block, /** @type {number} */ frames)=>{
        const heard = device(block, frames);
        if (heard > 0 || frames === 0)
        {
            return heard;
        }
        played.waitOut();
        return device(block, frames);
    };
    return { engine, ring, arenaAt, mix, device };
}

/** @param {ReturnType<typeof slot>} s @param {Uint8Array} bytes */
function feed(s, bytes){
    assert.ok(s.ring.write(bytes), 'room in the ring');
}

onEach('a queue matches convert(), sample for sample, across three buffers', ()=>{
    const format = { sampleRate: 22050, channels: 1, bitsPerSample: 16 };
    const buffers = [
        pcm16([1000, 2000, 3000, 4000, 5000]),
        pcm16([6000, 5000, 4000, 3000, 2000, 1000]),
        pcm16([500, -500, 1000, -1000]),
    ];

    // The reference: today's convert(), one call per buffer, its own state
    // carried across them.
    const referenceState = { pos: 0, tail: null };
    /** @type {number[]} */
    const expected = [];
    for (const buffer of buffers)
    {
        expected.push(...convert(buffer, format, 48000, referenceState));
    }

    // Under test: the same three buffers fed into a slot's byte ring, drained
    // through the device with a block generous enough to take each buffer
    // whole in one call -- the same one-call-per-buffer shape convert() has.
    const s = slot();
    s.engine.set(RATE, format.sampleRate);
    s.engine.set(CHANNELS, format.channels);
    s.engine.set(BITS, format.bitsPerSample);
    const block = new Float32Array(64 * 2);
    /** @type {number[]} */
    const actual = [];
    for (const buffer of buffers)
    {
        feed(s, buffer);
        block.fill(0);
        const produced = s.mix(block, 64);
        actual.push(...block.subarray(0, produced * 2));
    }

    assert.equal(actual.length, expected.length, 'the same number of samples came out');
    for (let i = 0; i < expected.length; i++)
    {
        assert.equal(actual[i], expected[i], `sample ${i}: ${actual[i]} !== ${expected[i]}`);
    }
});

onEach('a GENERATION change resets the seam', ()=>{
    const s = slot();
    s.engine.set(RATE, 24000);
    s.engine.set(CHANNELS, 1);
    s.engine.set(BITS, 16);
    const block = new Float32Array(8 * 2);

    // Leaves a fractional read position carried in the seam.
    feed(s, pcm16([1000, 2000, 3000]));
    // Six frames at half the rate from three, the last carried into the seam.
    assert.equal(s.mix(block, 8), 4, 'the assumption under this test: dry inside the block');

    // A generation bump with fresh data must not blend the old carry in.
    s.engine.set(GENERATION, s.engine.words[GENERATION] + 1);
    feed(s, pcm16([9000, 9000, 9000]));
    block.fill(0);
    s.mix(block, 8);
    assert.equal(block[0], 9000 / 32768, 'the first sample after reset starts flat, not blended');
});

onEach('a DROP_TO ahead of READ is honoured before reading', ()=>{
    const s = slot();
    s.engine.set(RATE, 48000); // the direct-copy path, no resampling
    s.engine.set(CHANNELS, 1);
    s.engine.set(BITS, 16);

    feed(s, pcm16([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
    s.engine.set(DROP_TO, 10); // skip the first 5 frames (10 bytes)
    s.engine.set(GENERATION, s.engine.words[GENERATION] + 1);

    const block = new Float32Array(10 * 2);
    const produced = s.mix(block, 10);

    assert.equal(produced, 5, 'only the frames past DROP_TO');
    assert.equal(block[0], 6 / 32768, 'the first frame read is the one DROP_TO pointed at');
    assert.equal(s.ring.consumed(), 20, 'READ caught up to WRITTEN');
});

onEach('gain scales the samples and a paused slot contributes nothing', ()=>{
    const s = slot();
    s.engine.set(RATE, 48000);
    s.engine.set(CHANNELS, 1);
    s.engine.set(BITS, 16);
    s.engine.set(GAIN, GAIN_SCALE / 2);

    feed(s, pcm16([16384]));
    const block = new Float32Array(2);
    let produced = s.mix(block, 1);
    assert.equal(produced, 1);
    assert.ok(Math.abs(block[0] - 0.25) < 1e-9, `half of half scale, got ${block[0]}`);
    assert.ok(Math.abs(block[1] - 0.25) < 1e-9,
        'a header written without a balance, zeroed, plays both sides');

    s.engine.set(PAUSED, 1);
    feed(s, pcm16([16384]));
    const before = s.ring.consumed();
    block.fill(0);
    produced = s.mix(block, 1);
    assert.equal(produced, 0, 'a paused slot contributes nothing');
    assert.equal(block[0], 0);
    assert.equal(s.ring.consumed(), before, 'and keeps what it had');
});

onEach('what arrives at an empty queue plays once 80 ms are behind it, or 80 ms after it'
    + ' came', ()=>{
    // Played as it arrived, a stream of 10 ms chunks went short whenever its second was late.
    const [BLOCK, LEAD] = [128, 48 * 80];
    const open = ()=>{
        const s = slot();
        s.engine.set(RATE, 48000);
        s.engine.set(CHANNELS, 1);
        s.engine.set(BITS, 16);
        return s;
    };
    const tone = (/** @type {number} */ frames)=>pcm16(new Array(frames).fill(8192));
    /** Blocks of silence before `s` is heard. @param {ReturnType<typeof slot>} s */
    const silent = s=>{
        let blocks = 0;
        while (s.device(new Float32Array(BLOCK * 2), BLOCK) === 0 && blocks < 1000)
        {
            blocks++;
        }
        return blocks;
    };
    const long = open();
    feed(long, tone(LEAD));
    assert.equal(silent(long), 0, 'a whole lead at once: at once');

    const short = open();
    assert.equal(short.device(new Float32Array(BLOCK * 2), BLOCK), 0, 'empty, it waits for none');
    feed(short, tone(480));
    assert.equal(silent(short), LEAD / BLOCK, 'a chunk alone: 80 ms after it came');

    const whole = open();
    whole.engine.set(WHOLE, 1);
    feed(whole, tone(480));
    assert.equal(silent(whole), 0, 'a sound at hand whole waits for nothing');

    // A chunk every 10 ms, the second 40 ms late: heard whole.
    const late = open();
    let heard = 0;
    let gaps = 0;
    for (let block = 0; block * BLOCK < 48 * 300; block++)
    {
        const ms = block * BLOCK / 48;
        const due = ms < 50 ? 1 : 2 + Math.floor((ms - 50) / 5);
        while (late.ring.written() / 2 < Math.min(due, 20) * 480)
        {
            feed(late, tone(480));
        }
        const got = late.device(new Float32Array(BLOCK * 2), BLOCK);
        gaps += heard > 0 && got < BLOCK && heard + got < 20 * 480 ? 1 : 0;
        heard += got;
    }
    assert.deepEqual([heard, gaps], [20 * 480, 0]);

    // Run dry, it waits for a lead again.
    while (short.device(new Float32Array(BLOCK * 2), BLOCK) > 0)
    {
        // To its end.
    }
    feed(short, tone(480));
    assert.equal(silent(short), LEAD / BLOCK);
});

test('a mixer over the table stays within TABLE_BYTES', ()=>{
    const mixer = createMixer({ made: soundMemory(), sampleRate: 48000 });
    assert.equal(mixer.table.byteLength, TABLE_BYTES);
});

test('a sound placed in a step the memory grew by since the device took its table is heard', ()=>{
    const PAGE = 65536;
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 64, shared: true });
    const table = new Uint8Array(memory.buffer, 0, TABLE_BYTES);
    createTable(table, 48000, { arenaAt: ARENA_UNIT, ringsAt: ARENA_UNIT }, 1);
    const played = playedIn(table, { memory, place: ()=>TABLE_BYTES + 64 - TABLE_BYTES % 64 });
    assert.ok(2 * TABLE_BYTES + deviceBytes() < PAGE);
    memory.grow(8);
    const at = 7 * PAGE;
    new Int16Array(memory.buffer, at, 2).fill(0x4000);
    const engine = writerOf(tableViews(table).slots[0].engine);
    for (const [field, value] of [[KIND, KIND_DMA], [BASE, at / ARENA_UNIT], [LENGTH, 4],
        [RATE, 48000], [CHANNELS, 1], [BITS, 16], [GAIN, GAIN_SCALE], [LOOPING, 1], [PLAYS, 1],
        [PLAY, 1], [OPENING, 1], [STATE, STATE_OPEN]])
    {
        engine.words[field] = value;
    }
    engine.publish();
    const block = new Float32Array(8);
    assert.equal(mixBlock(played, block, 4), 4);
    assert.deepEqual([...block], new Array(8).fill(0.5));
});

/**
 * A DMA voice over a whole table: slot 0's words, and `samples` (signed
 * 16-bit mono) as its mirror, playing.
 *
 * @param {number[]} samples
 * @param {{ looping?: boolean, rate?: number, channels?: number }} [options]
 */
function voice(samples, { looping = true, rate = 48000, channels = 1 } = {}){
    const { table, at } = tableWith(Math.max(ARENA_UNIT, samples.length * 2));
    new Uint8Array(soundRun.memory.buffer).set(pcm16(samples), at);
    const played = on.open(table);
    const engine = writerOf(tableViews(table).slots[0].engine);
    for (const [field, value] of /** @type {[number, number][]} */ ([
        [KIND, KIND_DMA], [BASE, at / ARENA_UNIT], [LENGTH, samples.length * 2], [RATE, rate],
        [CHANNELS, channels], [BITS, 16], [GAIN, GAIN_SCALE], [LOOPING, looping ? 1 : 0],
        [PLAYS, 1], [PLAY, 1], [OPENING, 1], [STATE, STATE_OPEN],
    ]))
    {
        engine.words[field] = value;
    }
    engine.publish();
    /** The device's words, as they stand at each look. @type {Int32Array} */
    const device = new Proxy(new Int32Array(0), { get: (_, word)=>
        played.words()[/** @type {any} */ (word)] });
    /** @param {number} frames */
    const mix = frames=>{
        const block = new Float32Array(frames * 2);
        const produced = played.mix(block, frames);
        const left = [...block].filter((_, k)=>k % 2 === 0).map(v=>Math.round(v * 32768));
        const right = [...block].filter((_, k)=>k % 2 === 1).map(v=>Math.round(v * 32768));
        return { produced, left, right };
    };
    const playing = ()=>engine.words[PLAY] !== 0 && device[ENDED] !== engine.words[PLAY];
    /** A stream the engine says, numbered as the mixer numbers one. */
    const stream = ()=>{
        engine.set(STREAMS, engine.words[STREAMS] + 1);
        engine.set(STREAM, engine.words[STREAMS]);
    };
    const streaming = ()=>engine.words[STREAM] !== 0 && device[GAVE_UP] !== engine.words[STREAM];
    return { engine, device, mix, playing, stream, streaming };
}

onEach('a DMA voice reads its mirror on the device\'s own clock, round and round', ()=>{
    // A sound card plays the buffer whatever the program is doing: nothing
    // here is written by the engine while the device reads.
    const samples = [100, 200, 300, 400, 500];
    const { device, mix, playing } = voice(samples);
    const first = mix(3);
    assert.deepEqual(first.left, [100, 200, 300]);
    assert.equal(device[POSITION], 3 * 2, 'the play cursor, in bytes');
    const second = mix(4);
    assert.deepEqual(second.left, [400, 500, 100, 200], 'on round the end to the start');
    assert.equal(device[LAPS], 1);
    assert.equal(device[POSITION], 2 * 2);
    assert.equal(playing(), true, 'a loop keeps playing');
});

onEach('a 5.1 voice is folded into stereo: its centre and surrounds are heard, its LFE is'
    + ' not', ()=>{
    // A film mixed into 5.1 keeps its voice in the centre; heard through the
    // first two channels only, it was silence.
    const frames = [
        [0, 0, 10000, 0, 0, 0],
        [1000, 0, 0, 0, 0, 0],
        [0, 0, 0, 0, 2000, 0],
        [0, 0, 0, 0, 0, 2000],
        [0, 0, 0, 30000, 0, 0],
    ];
    const { mix } = voice(frames.flat(), { channels: 6, looping: false });
    const out = mix(5);
    assert.deepEqual(out.left, [7071, 1000, 1414, 0, 0]);
    assert.deepEqual(out.right, [7071, 0, 0, 1414, 0]);
    const stereo = voice([300, -300, 500, -500], { channels: 2, looping: false }).mix(2);
    assert.deepEqual([stereo.left, stereo.right], [[300, 500], [-300, -500]], 'stereo as it is');
});

onEach('a DMA voice that does not loop stops itself at the end, as a sound card does', ()=>{
    const { device, mix, playing } = voice([100, 200, 300], { looping: false });
    const out = mix(8);
    assert.equal(out.produced, 3, 'the three frames it has, then silence');
    assert.deepEqual(out.left.slice(0, 3), [100, 200, 300]);
    assert.equal(playing(), false);
    assert.equal(device[POSITION], 0, 'its cursor reads the start again');
    assert.equal(device[ENDS], 1);
    assert.equal(mix(4).produced, 0, 'and it is quiet until played again');
});

onEach('a DMA voice at half the output rate moves half a frame an output frame', ()=>{
    const { device, mix } = voice([0, 1000, 2000, 3000], { rate: 24000 });
    const out = mix(4);
    assert.deepEqual(out.left, [0, 500, 1000, 1500], 'interpolated between its frames');
    assert.equal(device[POSITION], 2 * 2);
});

onEach('a stream is played up to what was written of it and waits there, silent', ()=>{
    // Round the circle past that, the device would replay the lap before.
    const { engine, device, mix, stream } = voice([100, 200, 300, 400, 500]);
    stream();
    engine.set(FRESH, 3 * 2);
    assert.deepEqual(mix(5).left, [100, 200, 300, 0, 0]);
    assert.equal(device[POSITION], 3 * 2, 'held where the writing ends');
    assert.equal(device[HELD], 2);
    engine.set(FRESH, (5 + 2) * 2);
    assert.deepEqual(mix(4).left, [400, 500, 100, 200], 'and on once it is written, round the end');
    assert.equal(device[LAPS], 1);
});

onEach('a stream nobody writes for a quarter of a second is played on round the circle', ()=>{
    // Its writer has stopped, not fallen behind: the hardware loops the buffer.
    const { engine, mix, stream, streaming } = voice([100, 200, 300, 400, 500]);
    stream();
    engine.set(FRESH, 0);
    assert.equal(mix(12001).produced, 0);
    assert.equal(streaming(), false);
    assert.deepEqual(mix(2).left, [100, 200]);
});

test('a sample is read at its own width and kind, a float as a float', ()=>{
    // SDL2 hands DirectSound thirty-two-bit floats: read as sixteen-bit
    // integers, a sine was noise.
    const bytes = new Uint8Array(16);
    const view = new DataView(bytes.buffer);
    view.setFloat32(0, 0.25, true);
    view.setInt32(4, -0x40000000, true);
    view.setInt16(8, 0x4000, true);
    bytes[10] = 0x00;
    bytes[11] = 0x00;
    bytes[12] = 0xc0;
    bytes[13] = 0xc0;
    assert.equal(pcmSample(bytes, 0, 32 | FLOAT_SAMPLES, -1), 0.25, 'float');
    assert.equal(pcmSample(bytes, 4, 32, -1), -0.5, 'thirty-two-bit integer');
    assert.equal(pcmSample(bytes, 8, 16, -1), 0.5, 'sixteen-bit');
    assert.equal(pcmSample(bytes, 10, 24, -1), -0.5, 'twenty-four-bit');
    assert.equal(pcmSample(bytes, 13, 8, -1), (0xc0 - 128) / 128, 'eight-bit unsigned');
    // Round a ring: a sample whose bytes cross its end reads from its start.
    const ring = new Uint8Array(4);
    new DataView(ring.buffer).setFloat32(0, -1, true);
    const wrapped = new Uint8Array([ring[2], ring[3], ring[0], ring[1]]);
    assert.equal(pcmSample(wrapped, 2, 32 | FLOAT_SAMPLES, 3), -1, 'across the ring\'s end');
});

/** Whole numbers below `n`, the same in every run. @param {number} seed */
function numbers(seed){
    let state = seed;
    return (/** @type {number} */ n)=>{
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 8) % n;
    };
}

/**
 * A slot of random sound beside a model of it that reads each side of each frame by itself
 * (`sideOf`): a voice round its mirror, or a queue fed in pieces.
 *
 * @param {(n: number) => number} pick @param {boolean} looped  A voice, else a queue.
 */
function beside(pick, looped){
    const s = slot();
    const code = [8, 16, 24, 32, 40, 64, 32 | FLOAT_SAMPLES][pick(7)];
    const channels = 1 + pick(8);
    const width = sampleBytes(code);
    const stride = width * channels;
    const rate = [48000, 44100, 22050, 8000, 96000, 200000, 47999][pick(7)];
    const cuts = [LEFT_CUT, RIGHT_CUT].map(word=>[word, pick(GAIN_SCALE + 1)]);
    const gain = pick(GAIN_SCALE + 1);
    /** @param {number} frames */
    const noise = frames=>{
        const bytes = new Uint8Array(frames * stride).map(()=>pick(256));
        return code < FLOAT_SAMPLES ? bytes : new Uint8Array(Float32Array.from(
            { length: bytes.length / 4 }, ()=>(pick(65536) - 32768) / 30000).buffer);
    };
    const frames = 1 + pick(pick(3) ? 300 : 5);
    const mirror = looped ? noise(frames) : new Uint8Array(0);
    const mirrorAt = looped ? soundRun.spansAt(s.arenaAt)
        .place(Math.max(ARENA_UNIT, mirror.length)) : 0;
    new Uint8Array(soundRun.memory.buffer).set(mirror, mirrorAt);
    for (const [word, value] of [[RATE, rate], [CHANNELS, channels], [BITS, code], [GAIN, gain],
        [WHOLE, 1], ...cuts, ...looped ? [[KIND, KIND_DMA],
            [BASE, mirrorAt / ARENA_UNIT], [LOOPING, 1], [PLAY, 1], [LENGTH, mirror.length]] : []])
    {
        s.engine.set(word, value);
    }
    const step = rate / 48000;
    const gains = cuts.map(([, cut])=>gain / GAIN_SCALE * (1 - cut / GAIN_SCALE));
    const read = { bytes: mirror, mask: -1, origin: 0, start: 0, wrap: looped ? frames : 0,
        limit: 0, stride, width, code, tail: /** @type {Float32Array | null} */ (null) };
    let at = 0;
    return {
        what: `${looped ? 'a voice' : 'a queue'}, ${channels} channels, bits ${code}, ${rate} Hz`,
        s,
        feed(){
            const bytes = noise(pick(260));
            if (bytes.length > 0 && s.ring.write(bytes))
            {
                read.bytes = new Uint8Array([...read.bytes, ...bytes]);
            }
        },
        /** The model's block. @param {number} blockFrames */
        expected(blockFrames){
            const out = new Float32Array(blockFrames * 2);
            const there = read.bytes.length / stride;
            if (there === 0)
            {
                return out;
            }
            const plain = !looped && step === 1;
            const held = looped ? Infinity : there - 1;
            const last = looped || plain ? held : held - 1;
            read.limit = there - 1;
            at = plain ? 0 : at;
            for (let frame = 0; frame < blockFrames && Math.floor(at) <= last; frame++, at += step)
            {
                const whole = Math.floor(at);
                const blend = at - whole;
                for (const side of [0, 1])
                {
                    const one = sideOf(read, whole, side, channels);
                    const two = sideOf(read, Math.min(whole + 1, held), side, channels);
                    out[frame * 2 + side] += (blend === 0 ? one : one * (1 - blend) + two * blend)
                        * gains[side];
                }
            }
            const dry = !looped && !plain && at >= there - 1;
            const used = dry ? there : Math.max(0, Math.floor(at));
            if (dry)
            {
                read.tail = new Float32Array([0, 1].map(side=>sideOf(read, there - 1, side,
                    channels)));
            }
            at = plain ? 0 : at - used;
            if (looped)
            {
                read.start = (read.start + used) % frames;
            }
            else
            {
                read.bytes = read.bytes.subarray(used * stride);
            }
            return out;
        },
    };
}

onEach('every width, kind, fold and rate is mixed as its frames read one by one say, to the sample',
    ()=>{
        const pick = numbers(7);
        let heard = 0;
        for (let round = 0; round < 240; round++)
        {
            const model = beside(pick, round % 2 === 0);
            for (let turn = 0; turn < 8; turn++)
            {
                if (round % 2 === 1)
                {
                    model.feed();
                }
                const frames = pick(3) ? 128 : 1 + pick(400);
                const block = new Float32Array(frames * 2);
                heard += model.s.device(block, frames);
                assert.deepEqual(block, model.expected(frames), `${model.what}, block ${turn}`);
            }
        }
        assert.ok(heard > 100000, `${heard} frames compared`);
    });

onEach('a block of many voices and a queue makes nothing on the audio thread', async()=>{
    const { table, at: ringAt } = tableWith(RING_BYTES);
    const { arenaAt } = tableViews(table);
    const mirrorAt = soundRun.spansAt(arenaAt).place(4800);
    layRing(soundRun.memory, ringAt);
    const { ring } = ringIn(soundRun.memory, ringAt);
    const views = tableViews(table);
    const played = on.open(table);
    for (let at = 0; at < 8; at++)
    {
        const engine = writerOf(views.slots[at].engine);
        for (const [word, value] of [[OPENING, at + 1], [RATE, at % 2 ? 48000 : 22050],
            [CHANNELS, 1 + at], [BITS, 16], [GAIN, GAIN_SCALE - at], [KIND, KIND_DMA],
            [BASE, mirrorAt / ARENA_UNIT], [LENGTH, 4800], [LOOPING, 1], [PLAYS, 1], [PLAY, 1],
            [STATE, STATE_OPEN]])
        {
            engine.words[word] = value;
        }
        engine.publish();
    }
    const queue = writerOf(views.slots[8].engine);
    queue.words.set([STATE_OPEN, 9, 1, 44100, 2, 16, GAIN_SCALE]);
    queue.words[WHOLE] = 1;
    queue.words[BASE] = ringAt / ARENA_UNIT;
    queue.publish();
    const bytes = new Uint8Array(480);
    const block = new Float32Array(256);
    let heard = 0;
    const { heap, buffers } = await allocationPerCall(()=>{
        ring.write(bytes);
        heard += played.block(block, 128);
    }, { calls: 4000 });
    assert.ok(heard >= 128 * 4000, 'the voices sounded');
    // One boxed number a frame of one voice would be 2048.
    assert.ok(heap + buffers < 64, `${heap} bytes of objects and ${buffers} of buffers a block`);
});
