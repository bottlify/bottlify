/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { bufferPort } from '../../../../system/port.js';
import { createDevice } from '../../output/device.js';
import { createMixer, outputMemory } from '../../output/mixer.js';
import {
    BITS, CHANNELS, ENGINE_WORDS, FLOAT_SAMPLES, GAIN, GAIN_SCALE, LEFT_CUT, RATE, RIGHT_CUT,
    deviceBytes, tableViews,
} from '../../output/table.js';
import { createSoundBuffer, normaliseFormat } from '../buffers.js';
import {
    createSpatial as reference, DS3DBUFFER, DS3DLISTENER,
    IDIRECTSOUND3DBUFFER_SLOTS, IDIRECTSOUND3DLISTENER_SLOTS,
} from '../spatial.js';
import { SOURCE_SHA256, SPATIAL_32, SPATIAL_64 } from './spatial.bytes.js';
import { createSpatial } from './spatial.js';

// Physical expectations follow Microsoft Learn. Stereo law and numeric limits are local choices.
// Deferred Settings
// https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee416591(v=vs.85)
// Distance Factor
// https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee416810(v=vs.85)
// Doppler Effect
// https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee416812(v=vs.85)
// Minimum and Maximum Distances
// https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee418662(v=vs.85)
// Processing Mode
// https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee418756(v=vs.85)
// Rolloff Factor
// https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee418787(v=vs.85)

const HIGH = 2 ** 32;
const SIZE = 8192;
const IO = 2048;
const SLOT = 2600;
const PCM = 3001;
const OUT = 4096;
const INVALID = 0x80070057 | 0;
const UNITY = 65536;
const MUTE = 0x20000;
const scalar = new DataView(new ArrayBuffer(4));

/** @param {number} value */
function bits(value){
    scalar.setFloat32(0, value, true);
    return scalar.getUint32(0, true);
}

/** @typedef {Awaited<ReturnType<typeof createMemory>>} Run */
/** @typedef {ReturnType<typeof fixture>} Side */
/** @typedef {[number, number, number]} Span */

/** @param {Run} run @param {number} at */
function fixture(run, at){
    const { kernel, layout: f } = createSpatial(run);
    const all = new Uint8Array(run.memory.buffer, at, SIZE).fill(0xce);
    const bytes = kernel.state_bytes(2, 4);
    assert.equal(bytes, f.HEADER + 2 * (f.LISTENER + 4 * f.VOICE));
    assert.ok(bytes > 0 && bytes < IO);
    const data = new DataView(all.buffer, at, SIZE);
    const slot = new Int32Array(all.buffer, at + SLOT, ENGINE_WORDS);
    const io = all.subarray(IO, IO + 384);
    const word = at / 4;
    let seed = 0xa53ed91;
    /** @param {number} n */
    const pick = n=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / HIGH * n);
    };
    // cold: guarded storage and one seed per address width.
    return { all, io, data, slot, word, bytes, kernel, f, pick, at };
}

/** @param {Side} s @param {number} offset @param {number} bytes @returns {Span} */
function span(s, offset, bytes){
    const at = s.at + offset;
    return [at >>> 0, Math.floor(at / HIGH), bytes];
}

/** @param {Side} s @param {number} answer @param {() => number} invoke */
function unchanged(s, answer, invoke){
    const before = s.all.slice();
    for (let attempt = 0; attempt < 2; attempt++)
    {
        assert.equal(invoke(), answer);
        assert.deepEqual(s.all, before);
    }
}

/** @param {Side} s @param {number} [frames] @param {number} [code] @param {number} [flags] */
function start(s, frames = 64, code = 16, flags = 0){
    const { kernel: k, word, bytes, slot } = s;
    assert.equal(k.init(word, bytes, 2, 4), 0);
    assert.equal(k.open_voice(word, bytes, 1, 1, 48000, 1, code, frames, flags), 0);
    slot.fill(0x51515151);
    slot[CHANNELS] = 1;
    slot[BITS] = code;
}

/**
 * Use the real COM slot number. Zero as voice selects the primary.
 * @param {Side} s @param {number} voice @param {number} slot @param {number[]} [args]
 * @param {number} [apply] @param {number} [device] @param {number} [grant]
 */
function call(s, voice, slot, args = [], apply = 0, device = 1, grant = s.bytes){
    const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = args;
    return voice
        ? s.kernel.buffer(s.word, grant, device, voice, slot, a, b, c, d, e, f, apply)
        : s.kernel.listener(s.word, grant, device, slot, a, b, c, d, e, f, apply);
}

/** @param {Side} s @param {number} slot @param {number} value @param {number} [voice] */
function control(s, slot, value, voice = 1){
    assert.equal(s.kernel.control(s.word, s.bytes, 1, voice, slot, value, 0, 0), 0);
}

/** @param {Side} s @param {number} [voice] @param {number} [device] */
function project(s, voice = 1, device = 1){
    const before = s.all.slice();
    assert.equal(s.kernel.project(s.word, s.bytes, device, voice,
        ...span(s, SLOT, ENGINE_WORDS * 4)), 0);
    const result = [RATE, GAIN, LEFT_CUT, RIGHT_CUT].map(index=>{
        const offset = SLOT + index * 4;
        before.set(s.all.subarray(offset, offset + 4), offset);
        return s.slot[index] >>> 0;
    });
    assert.deepEqual(s.all, before);
    return result;
}

/** @param {Side} s */
function layout(s){
    const { f } = s;
    assert.equal(IDIRECTSOUND3DLISTENER_SLOTS.length, 15);
    assert.equal(IDIRECTSOUND3DBUFFER_SLOTS.length, 18);
    assert.equal(f.ADDRESS_BYTES, s.at >= HIGH ? 8 : 4);
    assert.deepEqual([f.INVALID, f.MUTE, f.HEAD, f.DISABLE, f.DEFERRED],
        [INVALID, MUTE, 1, 2, 1]);
    assert.deepEqual([f.ENGINE_WORDS, f.RATE, f.CHANNELS, f.BITS, f.GAIN, f.LEFT_CUT,
        f.RIGHT_CUT, f.GAIN_SCALE, f.FLOAT_SAMPLES], [ENGINE_WORDS, RATE, CHANNELS, BITS,
        GAIN, LEFT_CUT, RIGHT_CUT, GAIN_SCALE, FLOAT_SAMPLES]);
    assert.equal(GAIN_SCALE, UNITY);
    assert.deepEqual([0, f.POSITION, f.VELOCITY, f.FRONT, f.TOP, f.DISTANCE, f.ROLLOFF,
        f.DOPPLER, f.SIZE], Object.values(DS3DLISTENER));
    assert.deepEqual([0, f.POSITION, f.VELOCITY, f.INSIDE, f.OUTSIDE, f.CONE, f.VOLUME,
        f.MINIMUM, f.MAXIMUM, f.MODE, f.SIZE], Object.values(DS3DBUFFER));
}

/** @param {Side} s */
function differential(s){
    start(s);
    const { kernel: k, word, bytes, f, io, pick } = s;
    assert.equal(k.open_voice(word, bytes, 1, 2, 48000, 1, 16, 64, MUTE), 0);
    const expected = io.slice();
    const view = new DataView(io.buffer, io.byteOffset, io.length);
    const js = reference({ guest: bufferPort(expected, s.at >= HIGH ? 8 : 4) });
    const objects = [{}, {}, {}];
    const vectors = [0, -0, 1, -3, 0.001, 1e30, NaN, Infinity, -Infinity, 2 ** -149];
    const number = ()=>bits(pick(3) ? pick(1001) / 8 - 30 : vectors[pick(vectors.length)]);
    /** @param {number} voice @param {number} slot @param {number[]} args
     * @param {number} [apply] @param {number} [extra] */
    function compare(voice, slot, args, apply = 0, extra = 0){
        const methods = voice ? js.bufferMethods : js.listenerMethods;
        const slots = voice ? IDIRECTSOUND3DBUFFER_SLOTS : IDIRECTSOUND3DLISTENER_SLOTS;
        const name = slots[slot - 3].split('(')[0].split(' ')[1];
        const get = name.startsWith('Get');
        const all = name.endsWith('AllParameters');
        const pointers = get || all;
        const size = all ? 64 : /Position|Velocity|Orientation/.test(name) ? 12 : 4;
        expected.set(io);
        const input = pointers ? args.flatMap(offset=>offset
            ? span(s, IO + offset, size + extra) : [0, 0, 0]) : args;
        const run = ()=>call(s, voice, slot, input, apply);
        const answer = methods[name](objects[voice], get ? args : [...args, apply]);
        if (pointers && answer === 0)
        {
            for (let i = 0; i < args.length; i++)
            {
                if (args[i])
                {
                    input[i * 3 + 2] = size - 1;
                    unchanged(s, i ? f.NEED_SECOND : f.NEED_FIRST, run);
                    input[i * 3 + 2] = size + extra;
                }
            }
        }
        const before = s.all.slice();
        assert.equal(run(), answer, name);
        assert.deepEqual(io, expected, name);
        if (get || answer !== 0)
        {
            before.set(expected, IO);
            assert.deepEqual(s.all, before, name);
        }
        else
        {
            assert.deepEqual(s.all.subarray(bytes), before.subarray(bytes), name);
        }
    }

    /** @param {number} voice */
    function inspect(voice){
        io.fill(0xaf);
        view.setUint32(7, 64, true);
        compare(voice, 3, [7]);
    }

    // Poison both destinations before every short-grant attempt, even on repeated reads.
    function pairedOutputs(){
        for (const [voice, slot, size] of [[0, 6, 12], [1, 4, 4]])
        {
            for (let delta = 1 - size; delta < size; delta++)
            {
                io.fill(0xcb);
                compare(voice, slot, [32, 32 + delta]);
            }
            // The writes are disjoint here, but the granted suffixes overlap.
            for (const delta of [size + 1, -size - 1])
            {
                io.fill(0x9d);
                compare(voice, slot, [32, 32 + delta], 0, 16);
            }
            for (const outputs of [[0, 0], [32, 0], [0, 32]])
            {
                io.fill(0x6a);
                compare(voice, slot, outputs);
            }
        }
    }

    for (let voice = 0; voice < 3; voice++)
    {
        inspect(voice);
    }
    pairedOutputs();
    for (let turn = 0; turn < 24; turn++)
    {
        for (const voice of [0, 1, 2])
        {
            const count = voice ? 9 : 7;
            for (let index = 0; index < count; index++)
            {
                const paired = index === (voice ? 1 : 3);
                const first = turn % 5 === 1 ? 0 : 13;
                const second = turn % 3 === 1 ? 0 : 105;
                io.fill(0xa6);
                view.setUint32(13, turn % 4 === 2 ? 68 : 64, true);
                compare(voice, 3 + index, paired ? [first, second] : [first]);
                let args = Array.from({ length: 6 }, number);
                if (index === 0)
                {
                    for (let i = 1; i < 16; i++)
                    {
                        view.setUint32(13 + i * 4, number(), true);
                    }
                    if (voice)
                    {
                        view.setUint32(13 + 28, turn % 6 === 0 ? 361 : pick(361), true);
                        view.setUint32(13 + 32, pick(361), true);
                        view.setUint32(13 + 60, turn % 4, true);
                    }
                    else if (turn % 2 === 0)
                    {
                        const orientation = [1, 0, 0, 0, 1, 0];
                        orientation.forEach((v, i)=>view.setFloat32(41 + i * 4, v, true));
                    }
                    args = [first];
                }
                else if (voice && index === 1)
                {
                    args = [turn % 4 ? pick(361) : -1, turn % 3 ? pick(361) : 361];
                }
                else if (voice && index === 3)
                {
                    args = [pick(HIGH)];
                }
                else if (voice && index === 6)
                {
                    args = [turn % 4];
                }
                else if (!voice && index === 3 && turn < 3)
                {
                    args = [[0, 0, 0, 1, 0, 0], [1, 2, 3, -1, -2, -3],
                        [1, 0, NaN, 0, 1, 0]][turn].map(bits);
                }
                compare(voice, 3 + count + index, args, pick(3));
                inspect(voice);
            }
        }
        compare(0, 17, []);
        unchanged(s, 0, ()=>call(s, 0, 17));
    }
    // Distinct values expose reversed write order and stale reads of the active record.
    compare(0, 13, [1, -2, 3, 4, 5, -6].map(bits), 1);
    compare(1, 13, [37, 301], 1);
    pairedOutputs();
    inspect(0);
    inspect(1);
    compare(0, 17, []);
    pairedOutputs();
}

/** @param {Side} s @param {number} voice @param {number} slot @param {number[]} values
 * @param {number} [apply] @param {number} [device] */
function set(s, voice, slot, values, apply = 0, device = 1){
    assert.equal(call(s, voice, slot, values.map(bits), apply, device), 0);
}

/** @param {Side} s */
function deferred(s){
    start(s);
    const { kernel: k, word, bytes, data } = s;
    const defaults = [48000, UNITY, 0, 0];
    assert.equal(k.open_voice(word, bytes, 1, 4, 48000, 1, 16, 64, 0), 0);
    assert.equal(k.open_voice(word, bytes, 2, 1, 48000, 1, 16, 64, 0), 0);
    unchanged(s, 0, ()=>call(s, 0, 17));
    set(s, 1, 19, [3, 0, 0], 1);
    set(s, 4, 19, [-3, 0, 0], 1);
    set(s, 0, 14, [1, 0, 0], 1);
    set(s, 1, 19, [0, 0, 8], 1, 2);
    set(s, 0, 14, [0, 0, 4], 1, 2);
    assert.equal(call(s, 1, 10, span(s, IO, 12)), 0);
    assert.equal(data.getFloat32(IO, true), 3);
    assert.deepEqual(project(s), defaults);
    assert.deepEqual(project(s, 4), defaults);
    assert.deepEqual(project(s, 1, 2), defaults);
    assert.equal(call(s, 0, 17), 0);
    assert.deepEqual(project(s), [48000, UNITY / 2, UNITY, 0]);
    assert.deepEqual(project(s, 4), [48000, UNITY / 4, 0, UNITY]);
    assert.deepEqual(project(s, 1, 2), defaults);
    unchanged(s, 0, ()=>call(s, 0, 17));
    assert.equal(call(s, 0, 17, [], 0, 2), 0);
    assert.deepEqual(project(s, 1, 2), [48000, UNITY / 4, 0, 0]);

    // Whole records followed by immediate single fields, including superseding a pending field.
    data.setUint32(IO, 64, true);
    for (const voice of [0, 1])
    {
        assert.equal(call(s, voice, 3, span(s, IO, 64)), 0);
        data.setFloat32(IO + 4, voice ? 10 : 2, true);
        data.setFloat32(IO + (voice ? 52 : 56), 2, true);
        assert.equal(call(s, voice, voice ? 12 : 10, span(s, IO, 64), 1), 0);
    }
    set(s, 1, 17, [1]);
    set(s, 0, 16, [0, 0, 1]);
    assert.deepEqual(project(s), [48000, UNITY / 2, UNITY, 0]);
    assert.equal(call(s, 0, 17), 0);
    assert.deepEqual(project(s), [48000, UNITY / 64, UNITY, 0]);
    assert.equal(k.close_voice(word, bytes, 1, 1), 0);
    assert.equal(k.close_voice(word, bytes, 1, 4), 0);
    assert.equal(k.reset_device(word, bytes, 1), 0);
    assert.equal(k.open_voice(word, bytes, 1, 1, 48000, 1, 16, 64, 0), 0);
    assert.deepEqual(project(s), defaults);
    assert.deepEqual(project(s, 1, 2), [48000, UNITY / 4, 0, 0]);

    // Immediate SetAll replaces even a pending mode. A failed replacement touches neither copy.
    assert.equal(call(s, 1, 18, [2], 1), 0);
    assert.equal(call(s, 1, 3, span(s, IO, 64)), 0);
    data.setFloat32(IO + DS3DBUFFER.vPosition, 4, true);
    data.setUint32(IO + DS3DBUFFER.dwMode, 3, true);
    unchanged(s, INVALID, ()=>call(s, 1, 12, span(s, IO, 64)));
    data.setUint32(IO + DS3DBUFFER.dwMode, 0, true);
    assert.equal(call(s, 1, 12, span(s, IO, 64)), 0);
    assert.deepEqual(project(s), [48000, UNITY / 4, UNITY, 0]);
    assert.equal(call(s, 0, 3, span(s, IO, 64)), 0);
    data.setFloat32(IO + DS3DLISTENER.vPosition, 2, true);
    data.setFloat32(IO + DS3DLISTENER.vOrientFront + 8, 0, true);
    unchanged(s, INVALID, ()=>call(s, 0, 10, span(s, IO, 64)));
    data.setFloat32(IO + DS3DLISTENER.vOrientFront + 8, 1, true);
    assert.equal(call(s, 0, 10, span(s, IO, 64)), 0);
    assert.deepEqual(project(s), [48000, UNITY / 2, UNITY, 0]);
    unchanged(s, 0, ()=>call(s, 0, 17));
}

/** @param {Side} s */
function distanceAndCone(s){
    start(s);
    set(s, 1, 17, [2]);
    set(s, 1, 16, [8]);
    for (const [z, expected] of [[0, 1], [1, 1], [2, 1], [4, 0.5], [8, 0.25], [100, 0.25]])
    {
        set(s, 1, 19, [0, 0, z]);
        assert.deepEqual(project(s), [48000, UNITY * expected, 0, 0]);
    }
    set(s, 0, 11, [0.01]);
    assert.equal(project(s)[1], UNITY / 4);
    for (const factor of [0, 0.5, 1, 1.5, 2, 10])
    {
        set(s, 0, 15, [factor]);
        assert.equal(project(s)[1], Math.round(UNITY * 4 ** -factor));
    }
    start(s, 64, 16, MUTE);
    set(s, 1, 16, [2]);
    set(s, 1, 19, [0, 0, 1.5]);
    assert.equal(project(s)[1], Math.round(UNITY / 1.5));
    for (const z of [2, 3, 1e30])
    {
        set(s, 1, 19, [0, 0, z]);
        assert.equal(project(s)[1], 0);
    }
    assert.equal(call(s, 1, 18, [2]), 0);
    assert.deepEqual(project(s), [48000, UNITY, 0, 0]);

    start(s);
    set(s, 1, 19, [0, 0, 1]);
    assert.equal(call(s, 1, 13, [60, 120]), 0);
    assert.equal(call(s, 1, 15, [-4000]), 0);
    for (const angle of [0, 20, 35, 45, 50, 90, 180])
    {
        const a = angle * Math.PI / 180;
        set(s, 1, 14, [Math.sin(a), 0, -Math.cos(a)]);
        const portion = Math.min(1, Math.max(0, (angle - 30) / 30));
        assert.equal(project(s)[1], Math.round(UNITY * 10 ** (-2 * portion)));
    }
    assert.equal(call(s, 1, 15, [-10000]), 0);
    assert.equal(project(s)[1], 0);
    set(s, 1, 14, [0, 0, 0]);
    assert.equal(project(s)[1], UNITY);
    set(s, 1, 14, [0, 0, 1]);
    set(s, 1, 19, [0, 0, 0]);
    assert.equal(project(s)[1], UNITY);
    set(s, 1, 19, [0, 0, -1]);
    assert.equal(call(s, 1, 13, [90, 0]), 0);
    assert.equal(project(s)[1], UNITY);
    set(s, 1, 19, [1, 0, 0]);
    assert.equal(project(s)[1], 0);
    assert.equal(call(s, 1, 13, [180, 180]), 0);
    assert.equal(project(s)[1], UNITY);
    set(s, 1, 19, [1, 0, 0.01]);
    assert.equal(project(s)[1], 0);
}

/** @param {Side} s */
function motion(s){
    start(s);
    set(s, 1, 19, [3, 4, 0]);
    assert.deepEqual(project(s), [48000, Math.round(UNITY / 5), Math.round(UNITY * 0.6), 0]);
    control(s, 16, -2000);
    control(s, 15, -2000);
    assert.deepEqual(project(s), [48000, Math.round(UNITY / 50),
        Math.round(UNITY * 0.6), Math.round(UNITY * 0.9)]);
    control(s, 16, 0);
    control(s, 15, 0);
    set(s, 0, 13, [0, 0, 3, 0, -2, 1]);
    assert.equal(project(s)[3], Math.round(UNITY * 0.6));
    set(s, 0, 13, [2, 0, 0, 1, 4, 0]);
    set(s, 1, 19, [0, 0, 1]);
    assert.deepEqual(project(s), [48000, UNITY, 0, UNITY]);
    set(s, 1, 20, [0, 0, -171.5]);
    assert.deepEqual(project(s), [96000, UNITY, 0, UNITY]);
    control(s, 17, 22050);
    assert.equal(project(s)[0], 44100);
    assert.equal(project(s)[0], 44100);
    control(s, 17, 0);
    set(s, 0, 16, [0, 0, 171.5]);
    assert.equal(project(s)[0], 144000);
    set(s, 0, 11, [0.5]);
    assert.equal(project(s)[0], 80000);
    set(s, 0, 12, [0]);
    assert.equal(project(s)[0], 48000);
    set(s, 0, 12, [2]);
    set(s, 1, 20, [0, 0, 171.5]);
    assert.equal(project(s)[0], 48000);
    set(s, 0, 14, [0, 0, -1]);
    assert.equal(call(s, 1, 18, [1]), 0);
    assert.deepEqual(project(s), [32000, UNITY, 0, 0]);
    set(s, 1, 19, [1, 0, 0]);
    assert.deepEqual(project(s), [48000, UNITY, UNITY, 0]);
    set(s, 1, 20, [-171.5, 0, 0]);
    assert.deepEqual(project(s), [96000, UNITY, UNITY, 0]);
    assert.equal(call(s, 1, 18, [2]), 0);
    assert.deepEqual(project(s), [48000, UNITY, 0, 0]);

    // The dry controls still follow the buffer's gain, pan and original-frequency rules.
    const dry = createSoundBuffer({ address: s.at + PCM, bytes: 128, now: ()=>0,
        format: normaliseFormat({ sampleRate: 48000, channels: 1, bitsPerSample: 16 }) });
    for (let turn = 0; turn < 64; turn++)
    {
        const volume = s.pick(14000) - 12000;
        const pan = s.pick(24000) - 12000;
        const hz = turn % 3 ? s.pick(HIGH) : 0;
        dry.setVolume(volume);
        dry.setPan(pan);
        dry.setFrequency(hz);
        control(s, 15, volume);
        control(s, 16, pan);
        control(s, 17, hz);
        assert.deepEqual(project(s), [dry.frequency, Math.round(UNITY * dry.gain),
            ...dry.balance.map(side=>Math.round(UNITY * (1 - side)))]);
        for (const [slot, value] of [[6, dry.volume], [7, dry.pan], [8, dry.frequency]])
        {
            const read = (/** @type {number} */ grant)=>s.kernel.control(s.word, s.bytes,
                1, 1, slot, ...span(s, IO, grant));
            unchanged(s, s.f.NEED_FIRST, ()=>read(3));
            assert.equal(read(4), 0);
            assert.equal(s.data.getUint32(IO, true), value >>> 0);
        }
    }
    dry.dispose();
}

/** @param {Side} s @param {number} count @param {number} [loop] @param {number} [offset]
 * @param {number} [source] @param {number} [available] @param {number} [capacity]
 * @param {number} [rate] */
function render(s, count, loop = 1, offset = OUT, source = PCM, available = 128,
    capacity = count * 8, rate = 48000)
{
    return s.kernel.render(s.word, s.bytes, 1, 1, ...span(s, source, available),
        ...span(s, offset, capacity), count, rate, loop);
}

/** @param {Side} s @param {number} count */
function samples(s, count){
    return [...new Float32Array(s.all.buffer, s.at + OUT, count * 2)];
}

/** @param {Side} s */
function impulses(s){
    const { kernel: k, word, bytes, all, data } = s;
    for (const code of [8, 16, 24, 32, FLOAT_SAMPLES | 32])
    {
        const width = (code & 255) / 8;
        start(s, 4, code);
        set(s, 1, 19, [2, 0, 0]);
        all.fill(code === 8 ? 128 : 0, PCM, PCM + width * 4);
        if (code > 32)
        {
            data.setFloat32(PCM + width, -1, true);
            data.setFloat32(PCM + width * 2, NaN, true);
            data.setFloat32(PCM + width * 3, Infinity, true);
        }
        else
        {
            all[PCM + 2 * width - 1] = code === 8 ? 0 : 128;
        }
        const before = all.slice();
        assert.equal(render(s, 7, 0, OUT, PCM, width * 4), 4);
        assert.deepEqual(samples(s, 4).map(n=>n + 0), [0, 0, 0, -0.5, 0, 0, 0, 0]);
        assert.deepEqual(all.subarray(bytes, OUT), before.subarray(bytes, OUT));
        assert.deepEqual(all.subarray(OUT + 32), before.subarray(OUT + 32));
        unchanged(s, 0, ()=>k.render(word, bytes, 1, 1, 0, 0, 0, 0, 0, 0, 4, 48000, 0));
        assert.equal(k.seek(word, bytes, 1, 1, 1), 0);
        set(s, 1, 19, [-1, 0, 0]);
        assert.equal(render(s, 1, 0, OUT, PCM, width * 4), 1);
        assert.deepEqual(samples(s, 1).map(n=>n + 0), [-1, 0]);
    }

    start(s, 4, FLOAT_SAMPLES | 32, MUTE);
    [0, 1, 0, -1].forEach((value, i)=>data.setFloat32(PCM + 4 * i, value, true));
    set(s, 1, 19, [0, 0, 1]);
    set(s, 0, 16, [0, 0, -171.5]);
    assert.equal(render(s, 3), 3);
    assert.deepEqual(samples(s, 3), [0, 0, 0.5, 0.5, 1, 1]);
    control(s, 17, 96000);
    set(s, 1, 19, [0, 0, 2], 1);
    assert.equal(render(s, 1), 1);
    assert.deepEqual(samples(s, 1), [0.5, 0.5]);
    assert.equal(call(s, 0, 17), 0);
    assert.equal(render(s, 2), 2);
    assert.deepEqual(samples(s, 2), [-0.25, -0.25, -0.25, -0.25]);
    set(s, 1, 16, [2]);
    unchanged(s, s.f.NEED_FIRST, ()=>render(s, 2, 1, OUT, PCM, 15));
    assert.equal(render(s, 2), 2);
    assert.deepEqual(samples(s, 2), [0, 0, 0, 0]);
    set(s, 1, 16, [4]);
    assert.equal(render(s, 1), 1);
    assert.deepEqual(samples(s, 1), [-0.25, -0.25]);
    control(s, 15, -10000);
    assert.equal(render(s, 1), 1);
    assert.deepEqual(samples(s, 1), [0, 0]);

    start(s, 2);
    data.setInt16(PCM, 0, true);
    data.setInt16(PCM + 2, 16384, true);
    control(s, 17, 24000);
    assert.equal(render(s, 6, 0), 4);
    assert.deepEqual(samples(s, 4), [0, 0, 0.25, 0.25, 0.5, 0.5, 0.5, 0.5]);
    assert.equal(k.seek(word, bytes, 1, 1, 0), 0);
    assert.equal(render(s, 4), 4);
    assert.deepEqual(samples(s, 4), [0, 0, 0.25, 0.25, 0.5, 0.5, 0.25, 0.25]);
}

/** @param {Side} s */
function segmented(s){
    const { all, bytes, pick, data } = s;
    for (let turn = 0; turn < 16; turn++)
    {
        for (let i = 0; i < 64; i++)
        {
            data.setInt16(PCM + 2 * i, pick(65536), true);
        }
        const velocity = pick(400) - 200;
        const hz = 8000 + pick(88000);
        const prepare = ()=>{
            start(s);
            set(s, 1, 19, [1, 2, 3]);
            set(s, 1, 20, [0, 0, velocity]);
            control(s, 17, hz);
        };
        prepare();
        const signal = all.slice(bytes, OUT);
        all.fill(0x71, OUT);
        unchanged(s, s.f.NEED_FIRST, ()=>render(s, 333, 1, OUT, PCM, 127));
        unchanged(s, s.f.NEED_SECOND, ()=>render(s, 333, 1, OUT, PCM, 128, 333 * 8 - 1));
        assert.equal(render(s, 333), 333);
        assert.deepEqual(all.subarray(bytes, OUT), signal);
        assert.ok(samples(s, 333).some(value=>Math.abs(value) > 0.05));
        const whole = all.slice();
        prepare();
        all.fill(0x71, OUT);
        let done = 0;
        while (done < 333)
        {
            const count = Math.min(333 - done, 1 + pick(37));
            const offset = OUT + done * 8;
            unchanged(s, s.f.NEED_SECOND, ()=>render(s, count, 1, offset, PCM, 128,
                count * 8 - 1));
            assert.equal(render(s, count, 1, offset), count);
            done += count;
        }
        assert.deepEqual(all, whole);
    }
}

/** @param {Side} s */
function extremes(s){
    start(s, 1);
    set(s, 1, 19, [NaN, -Infinity, Infinity]);
    set(s, 1, 20, [Infinity, NaN, -Infinity]);
    set(s, 0, 13, [Infinity, 0, 0, 0, 1, 0]);
    set(s, 0, 11, [NaN]);
    set(s, 0, 12, [Infinity]);
    set(s, 0, 15, [-Infinity]);
    set(s, 1, 17, [-3]);
    set(s, 1, 16, [-1]);
    assert.deepEqual(project(s), [48000, UNITY, 0, 0]);
    set(s, 1, 19, [3.4e38, 0, 0]);
    set(s, 1, 20, [-3.4e38, 0, 0]);
    set(s, 0, 16, [3.4e38, 0, 0]);
    set(s, 0, 11, [3.4e38]);
    control(s, 17, 0xffffffff);
    assert.deepEqual(project(s), [0xffffffff, UNITY, UNITY, 0]);
    s.data.setInt16(PCM, 16384, true);
    assert.equal(render(s, 4, 1, OUT, PCM, 2, 32, 1), 4);
    assert.deepEqual(samples(s, 4), [0, 0.5, 0, 0.5, 0, 0.5, 0, 0.5]);
    set(s, 1, 20, [3.4e38, 0, 0]);
    set(s, 0, 16, [-3.4e38, 0, 0]);
    set(s, 1, 17, [2 ** -149]);
    set(s, 1, 16, [3.4e38]);
    set(s, 0, 15, [10]);
    control(s, 17, 1);
    assert.deepEqual(project(s), [1, 0, UNITY, 0]);
}

/** @param {Side} s */
function refusals(s){
    const { kernel: k, word, bytes, f, data } = s;
    assert.equal(k.state_bytes(0, 1), f.BAD_STATE);
    assert.equal(k.state_bytes(-1, -1), f.BAD_STATE);
    unchanged(s, f.NEED_STATE, ()=>k.init(word, bytes - 1, 2, 4));
    unchanged(s, f.BAD_STATE, ()=>k.init(0xffffffff, bytes, 2, 4));
    start(s);
    unchanged(s, f.BAD_STATE, ()=>k.reset_device(word, bytes, 1));
    unchanged(s, f.BAD_STATE, ()=>k.render(word, bytes, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0));
    unchanged(s, INVALID, ()=>k.control(word, bytes, 1, 1, 8, 0, 0, 0));
    unchanged(s, f.BAD_RANGE, ()=>k.control(word, bytes, 1, 1, 6, ...span(s, 0, 4)));
    unchanged(s, f.UNSUPPORTED, ()=>k.control(word, bytes, 1, 1, 18, 0, 0, 0));
    unchanged(s, f.BAD_STATE, ()=>call(s, 0, 17, [], 0, 0));
    unchanged(s, f.BAD_STATE, ()=>call(s, 5, 19));
    unchanged(s, f.BAD_STATE, ()=>call(s, 2, 19));
    unchanged(s, f.UNSUPPORTED, ()=>call(s, 1, 21));
    unchanged(s, f.UNSUPPORTED, ()=>call(s, 0, 2));
    unchanged(s, f.BAD_STATE, ()=>k.open_voice(word, bytes, 1, 1, 48000, 1, 16, 4, 0));
    unchanged(s, f.UNSUPPORTED, ()=>k.open_voice(word, bytes, 1, 4, 48000, 2, 16, 4, 0));
    unchanged(s, f.UNSUPPORTED, ()=>k.open_voice(word, bytes, 1, 4, 48000, 1, 12, 4, 0));
    unchanged(s, INVALID, ()=>k.open_voice(word, bytes, 1, 4, 48000, 1, 32, -1, 0));
    unchanged(s, f.NEED_STATE, ()=>k.open_voice(word, bytes - 1, 1, 4, 48000, 1, 16, 4, 0));
    assert.equal(k.open_voice(word, bytes, 1, 4, 48000, 1, 16, 4, 0), 0);
    set(s, 1, 19, [0, 0, 2], 1);
    set(s, 4, 19, [0, 0, 4], 1);
    set(s, 0, 15, [2], 1);
    const last = f.HEADER + f.LISTENER + 3 * f.VOICE;
    for (const offset of [0, 4, 8, 12, f.HEADER + f.SIZE, last, last + f.FRAME])
    {
        const old = data.getUint32(offset, true);
        data.setUint32(offset, 999, true);
        unchanged(s, f.BAD_STATE, ()=>call(s, 0, 17));
        data.setUint32(offset, old, true);
    }
    data.setUint32(last + f.ID, 0, true);
    unchanged(s, f.BAD_STATE, ()=>call(s, 0, 17));
    data.setUint32(last + f.ID, 4, true);
    const phase = f.HEADER + f.LISTENER + f.FRACTION;
    for (const invalid of [-1, 1, Infinity, NaN])
    {
        data.setFloat64(phase, invalid, true);
        unchanged(s, f.BAD_STATE, ()=>render(s, 1));
        unchanged(s, f.BAD_STATE, ()=>call(s, 0, 17));
    }
    data.setFloat64(phase, 0, true);
    for (const grant of [0, f.HEADER - 1, bytes - 1])
    {
        unchanged(s, f.NEED_STATE, ()=>call(s, 0, 17, [], 0, 1, grant));
    }
    assert.equal(call(s, 0, 17), 0);
    assert.equal(project(s)[1], UNITY / 4);
    assert.equal(project(s, 4)[1], UNITY / 16);
    unchanged(s, f.BAD_RANGE, ()=>call(s, 1, 10, span(s, 0, 12)));
    unchanged(s, f.BAD_RANGE, ()=>call(s, 1, 12, span(s, bytes - 1, 64)));
    for (const [voice, slot, size] of [[0, 6, 12], [1, 4, 4]])
    {
        const valid = span(s, IO, size);
        const protectedSpan = span(s, bytes - 1, IO + size - bytes + 1);
        unchanged(s, f.BAD_RANGE, ()=>call(s, voice, slot, [...valid, ...protectedSpan]));
        unchanged(s, f.BAD_RANGE, ()=>call(s, voice, slot, [...protectedSpan, ...valid]));
        unchanged(s, f.BAD_RANGE, ()=>call(s, voice, slot, [...valid, -1, -1, size]));
        unchanged(s, f.BAD_RANGE, ()=>call(s, voice, slot, [...valid, ...span(s, IO, -1)]));
    }
    unchanged(s, f.BAD_RANGE, ()=>call(s, 0, 7, [-1, -1, 12]));
    unchanged(s, f.NEED_FIRST, ()=>call(s, 1, 12, span(s, IO, 3)));
    data.setUint32(IO, 4, true);
    unchanged(s, INVALID, ()=>call(s, 1, 12, span(s, IO, 4)));
    unchanged(s, f.NEED_FIRST, ()=>k.project(word, bytes, 1, 1,
        ...span(s, SLOT, ENGINE_WORDS * 4 - 1)));
    unchanged(s, f.BAD_RANGE, ()=>k.project(word, bytes, 1, 1, ...span(s, 4, ENGINE_WORDS * 4)));
    s.slot[BITS] = 8;
    unchanged(s, f.UNSUPPORTED, ()=>k.project(word, bytes, 1, 1,
        ...span(s, SLOT, ENGINE_WORDS * 4)));
    s.slot[BITS] = 16;
    s.slot[CHANNELS] = 2;
    unchanged(s, f.UNSUPPORTED, ()=>k.project(word, bytes, 1, 1,
        ...span(s, SLOT, ENGINE_WORDS * 4)));
    s.slot[CHANNELS] = 1;
    assert.equal(project(s)[1], UNITY / 4);
    unchanged(s, INVALID, ()=>k.seek(word, bytes, 1, 1, 64));
    unchanged(s, 0, ()=>k.render(word, bytes, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0));
    unchanged(s, INVALID, ()=>render(s, 1, 0, OUT, PCM, 128, 8, 0));
    unchanged(s, INVALID, ()=>render(s, 0x20000000));
    unchanged(s, f.BAD_RANGE, ()=>render(s, 1, 1, PCM + 127));
    unchanged(s, f.BAD_RANGE, ()=>render(s, 1, 1, bytes - 4));
    unchanged(s, f.BAD_RANGE, ()=>render(s, 1, 1, OUT, bytes - 1));
    unchanged(s, f.NEED_STATE, ()=>k.close_voice(word, bytes - 1, 1, 4));
    assert.equal(k.close_voice(word, bytes, 1, 4), 0);
    unchanged(s, f.BAD_STATE, ()=>k.close_voice(word, bytes, 1, 4));
}

/** @param {Side} s @param {Run} run */
function realMixer(s, run){
    start(s, 64, 16, MUTE);
    const made = outputMemory(run);
    assert.ok(made);
    const mixer = createMixer({ made, sampleRate: 48000, now: ()=>0 });
    const room = run.place(deviceBytes(), { name: 'sound' });
    const device = createDevice(run.memory, room);
    const table = made.table.byteOffset;
    device.open(table);
    try
    {
        const voice = mixer.openVoice({ sampleRate: 48000, channels: 1,
            bitsPerSample: 16, bytes: 128 });
        assert.ok(voice);
        for (let i = 0; i < 64; i++)
        {
            s.data.setInt16(PCM + i * 2, s.pick(65536) - 32768, true);
        }
        voice.writeMade(0, 128, (_from, n, into, at)=>{
            into.set(s.all.subarray(PCM, PCM + n), at);
        });
        voice.play(true);
        const engine = tableViews(made.table).slots[voice.slot].engine;
        let heard = 0;
        let turn = 0;
        /** @param {number} rate @param {number} gain
         * @param {number} left @param {number} right */
        const block = (rate, gain, left, right)=>{
            assert.ok(engine.tryRead(s.slot) >= 0);
            const expected = s.slot.slice();
            expected[RATE] = rate;
            expected[GAIN] = gain;
            expected[LEFT_CUT] = left;
            expected[RIGHT_CUT] = right;
            assert.deepEqual(project(s), [rate, gain, left, right], `projection ${turn}`);
            // The test is the sole engine writer while it publishes the staged image.
            engine.write(s.slot);
            s.slot.fill(-1);
            assert.ok(engine.tryRead(s.slot) >= 0);
            assert.deepEqual(s.slot, expected, `published slot ${turn}`);
            const count = 37;
            device.clear(count);
            assert.equal(device.mix(table, count), count);
            assert.equal(render(s, count), count);
            const direct = samples(s, count);
            for (let i = 0; i < direct.length; i++)
            {
                const mixed = device.sides[i % 2][i >> 1];
                assert.equal(mixed, direct[i] + 0, `turn ${turn} sample ${i}`);
                heard += Math.abs(mixed);
            }
            turn++;
        };
        const dry = GAIN_SCALE * 10 ** (-600 / 2000);
        const half = Math.round(dry / 2);
        assert.equal(call(s, 1, 7, span(s, IO, 4)), 0);
        assert.equal(s.data.getFloat32(IO, true), 1e9);
        assert.equal(call(s, 0, 9, span(s, IO, 12)), 0);
        assert.equal(s.data.getFloat32(IO + 8, true), 0);
        block(48000, UNITY, 0, 0);
        set(s, 1, 19, [2, 0, 0]);
        set(s, 1, 20, [-171.5, 0, 0]);
        control(s, 15, -600);
        block(96000, half, UNITY, 0);
        // Change just the listener, then just the dry frequency on the same playing voice.
        set(s, 0, 13, [0, 0, -1, 0, 1, 0]);
        block(96000, half, 0, UNITY);
        control(s, 17, 12000);
        block(24000, half, 0, UNITY);
        assert.equal(s.kernel.control(s.word, s.bytes, 1, 1, 8, ...span(s, IO, 4)), 0);
        assert.equal(s.data.getUint32(IO, true), 12000);
        set(s, 1, 16, [2], 1);
        assert.equal(call(s, 1, 7, span(s, IO, 4)), 0);
        assert.equal(s.data.getFloat32(IO, true), 2);
        block(24000, half, 0, UNITY);
        assert.equal(call(s, 0, 17), 0);
        block(24000, 0, 0, UNITY);
        assert.equal(call(s, 1, 18, [2]), 0);
        block(12000, Math.round(dry), 0, 0);
        set(s, 1, 19, [0, 0, 1]);
        assert.equal(call(s, 1, 18, [0]), 0);
        block(12000, Math.round(dry), 0, 0);
        set(s, 0, 16, [0, 0, 171.5], 1);
        assert.equal(call(s, 0, 9, span(s, IO, 12)), 0);
        assert.equal(s.data.getFloat32(IO + 8, true), 171.5);
        block(12000, Math.round(dry), 0, 0);
        assert.equal(call(s, 0, 17), 0);
        block(18000, Math.round(dry), 0, 0);
        assert.ok(heard > 1);
        assert.ok(voice.laps > 0);
    }
    finally
    {
        mixer.close();
        device.clear(1);
        device.mix(table, 1);
        mixer.settle();
        mixer.release();
        run.give(room);
    }
}

/** @param {Side} s */
function crossing(s){
    start(s, 2);
    const offset = HIGH - s.at;
    const window = new Uint8Array(s.all.buffer, HIGH - 4, 20).fill(0x71);
    const at = span(s, offset, 12);
    assert.deepEqual(at, [0, 1, 12]);
    set(s, 1, 19, [0, 0, 1]);
    assert.equal(call(s, 1, 10, at), 0);
    assert.equal(new DataView(window.buffer, HIGH, 12).getFloat32(8, true), 1);
    const view = new DataView(window.buffer, HIGH - 1, 4);
    view.setInt16(0, 16384, true);
    view.setInt16(2, -32768, true);
    const before = window.slice();
    unchanged(s, s.f.NEED_FIRST, ()=>render(s, 2, 0, OUT, offset - 1, 3));
    assert.deepEqual(window, before);
    assert.equal(render(s, 2, 0, OUT, offset - 1, 4), 2);
    assert.deepEqual(samples(s, 2), [0.5, 0.5, -1, -1]);
    assert.deepEqual(window, before);
    assert.equal(s.kernel.seek(s.word, s.bytes, 1, 1, 0), 0);
    s.data.setInt16(PCM, 8192, true);
    unchanged(s, s.f.NEED_SECOND, ()=>render(s, 1, 0, offset - 1, PCM, 4, 7));
    assert.deepEqual(window, before);
    assert.equal(render(s, 1, 0, offset - 1, PCM, 4), 1);
    const out = new DataView(window.buffer, HIGH - 1, 8);
    assert.deepEqual([out.getFloat32(0, true), out.getFloat32(4, true)], [0.25, 0.25]);
    assert.deepEqual(window.subarray(0, 3), before.subarray(0, 3));
    assert.deepEqual(window.subarray(11), before.subarray(11));
}

for (const wide of [false, true])
{
    test(`DirectSound3D state, projection and PCM over Cellar memory${wide ? 64 : 32}`, async()=>{
        assert.equal(SOURCE_SHA256, sourceDigest(PARTS.spatial));
        const build = /** @type {BufferSource} */ (wide ? SPATIAL_64 : SPATIAL_32);
        const module = new WebAssembly.Module(build);
        assert.deepEqual(WebAssembly.Module.imports(module).map(i=>i.name),
            ['memory', '__memory_base', '__table_base']);
        const run = await createMemory({ memory: { hot: 128 << 20, reserve: wide ? HIGH : 0 },
            threads: 2, small: 1 << 16 });
        const low = run.place(196608, { name: 'spat' });
        const high = wide ? run.place(HIGH, { name: 'spat', reaching: true }) : 0;
        try
        {
            assert.equal(run.address, wide ? 'i64' : 'i32');
            const at = wide ? HIGH + low : low;
            if (wide)
            {
                assert.ok(high > 0 && high <= HIGH - 4 && at + SIZE <= high + HIGH);
                run.reach(high, HIGH - high - 4, HIGH - high + 16);
                run.reach(high, at - high, at - high + SIZE);
            }
            const guard = new Uint8Array(run.memory.buffer, low, SIZE).fill(0x71);
            const s = fixture(run, at);
            layout(s);
            differential(s);
            deferred(s);
            distanceAndCone(s);
            motion(s);
            impulses(s);
            segmented(s);
            extremes(s);
            refusals(s);
            realMixer(s, run);
            if (wide)
            {
                crossing(s);
                assert.ok(guard.every(value=>value === 0x71));
            }
            else
            {
                unchanged(s, s.f.BAD_RANGE, ()=>call(s, 1, 10, [low + IO, 1, 12]));
            }
        }
        finally
        {
            run.give(low);
            if (wide)
            {
                run.give(high);
            }
            run.close();
        }
    });
}
