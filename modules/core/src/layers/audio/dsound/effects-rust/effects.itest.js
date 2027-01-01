/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { parseGuid } from '../../../../system/guid.js';
import { bufferPort } from '../../../../system/port.js';
import {
    FORMAT_WaveFormatEx, MEDIASUBTYPE_IEEE_FLOAT, MEDIASUBTYPE_PCM, MEDIATYPE_Audio,
    STANDARD_EFFECTS, registerStandardEffects,
} from '../effects.js';
import { createSpatial } from '../spatial-rust/spatial.js';
import { EFFECTS_32, EFFECTS_64, SOURCE_SHA256 } from './effects.bytes.js';
import { createEffects } from './effects.js';

// Microsoft Learn contracts. Shape and timing checks below also pin local DSP choices.
// DSFXCompressor
// https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee416833(v=vs.85)
// DSFXDistortion
// https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee416834(v=vs.85)
// DSFXI3DL2Reverb
// https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee416838(v=vs.85)
// DSFXParamEq
// https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee416839(v=vs.85)
// DSFXWavesReverb
// https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee416840(v=vs.85)
// IDirectSoundFXChorus8
// https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee418208(v=vs.85)
// IDirectSoundFXEcho8::SetAllParameters
// https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee418224(v=vs.85)
// IDirectSoundFXGargle8
// https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee418228(v=vs.85)
// Standard Effects
// https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee418808(v=vs.85)

const HIGH = 2 ** 32;
const SIZE = 1 << 20;
const ROOM = 0x90000;
const IO = ROOM + 31;
const LIST = IO + 800;
const PCM = 0x91001;
const OUT = 0xb1001;
const SPACE = 0xf0000;
const RATE = 8000;
const INVALID = 0x80070057 | 0;
const POINTER = 0x80004003 | 0;
const REJECTED = 0x80040205 | 0;
const NOT_SET = 0x80040203 | 0;

/** @typedef {Awaited<ReturnType<typeof createMemory>>} Run */
/** @typedef {ReturnType<typeof fixture>} Side */
/** @typedef {[number, number, number]} Span */
/** @typedef {{ invoke: (self: object, args: number[]) => number }} Method */
/** @typedef {() => { interfaces: { methods: Method[] }[] }} Factory */
/** @type {Span} */
const NONE = [0, 0, 0];

/** @param {Run} run @param {number} at */
function fixture(run, at){
    const { kernel: k, layout: f } = createEffects(run);
    const all = new Uint8Array(run.memory.buffer, at, SIZE).fill(0xce);
    const data = new DataView(all.buffer, at, SIZE);
    const io = all.subarray(IO, IO + 768);
    const reference = io.slice();
    const guest = bufferPort(reference, at >= HIGH ? 8 : 4);
    /** @type {Map<string, Factory>} */
    const classes = new Map();
    registerStandardEffects({ registerClass: (clsid, make)=>classes.set(clsid, make) }, { guest });
    let seed = 0x62752891;
    /** @param {number} n */
    const pick = n=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / HIGH * n);
    };
    // cold: one fixture, reference COM registry and seeded generator per memory width.
    return { k, f, all, data, io, reference, guest, classes, pick, at, word: at / 4 };
}

/** @param {Side} s @param {number} offset @param {number} bytes @returns {Span} */
function span(s, offset, bytes){
    const at = s.at + offset;
    return [at >>> 0, Math.floor(at / HIGH), bytes];
}

/** @param {Side} s @param {number} offset */
function wordAt(s, offset){
    return s.data.getUint32(offset, true);
}

/** @param {Side} s @param {number} status @param {() => number} call */
function unchanged(s, status, call){
    const before = s.all.slice();
    for (let attempt = 0; attempt < 2; attempt++)
    {
        assert.equal(call(), status);
        assert.deepEqual(s.all, before);
    }
}

/** @param {Side} s @param {number} command @param {number} [arg] */
function control(s, command, arg = 0){
    assert.equal(s.k.control(s.word, ROOM, command, arg), 0);
}

/**
 * @param {Side} s @param {number[]} kinds @param {number} [frames] @param {number} [channels]
 * @param {number} [bits] @param {number} [loop] @param {number} [typed] @param {number} [rate]
 */
function start(s, kinds, frames = 64, channels = 1, bits = 32, loop = 1, typed = 1, rate = RATE){
    const { k, word, all, f } = s;
    all.set(kinds, LIST);
    const list = span(s, LIST, kinds.length);
    const result = k.init(word, ROOM, rate, channels, bits, frames, ...list, kinds.length, typed);
    assert.equal(result, 0);
    let at = f.HEADER;
    for (const kind of kinds)
    {
        const size = k.stage_bytes(kind, rate, channels);
        assert.equal(wordAt(s, at + f.KIND), kind);
        assert.equal(wordAt(s, at + f.STRIDE), size);
        at += size;
    }
    assert.equal(k.state_bytes(rate, channels, ...list, kinds.length), at);
    assert.ok(at <= ROOM);
    all.fill(0, PCM, PCM + frames * channels * bits / 8);
    all.fill(0xab, OUT - 1, SPACE);
    control(s, f.PLAY, loop);
}

/** @param {Side} s @param {number} kind @param {number[]} values @param {number} [offset] */
function writeFields(s, kind, values, offset = 11){
    const fields = STANDARD_EFFECTS[kind - 1].fields;
    assert.equal(fields.length, values.length);
    fields.forEach(({ type }, i)=>{
        const at = IO + offset + i * 4;
        if (type === 'f')
        {
            s.data.setFloat32(at, values[i], true);
        }
        else
        {
            s.data.setUint32(at, values[i], true);
        }
    });
}

/** @param {Side} s @param {number} kind @param {number[]} values @param {number} [stage] */
function set(s, kind, values, stage = 1){
    writeFields(s, kind, values);
    const binding = span(s, IO + 11, values.length * 4);
    assert.equal(s.k.parameters(s.word, ROOM, stage, 3, ...binding), 0);
}

/** @param {Side} s @param {number} sample @param {number} [value] */
function input(s, sample, value = 1){
    s.data.setFloat32(PCM + sample * 4, value, true);
}

/** @param {Side} s @param {number} n @param {number} [at] */
function samples(s, n, at = OUT){
    return Array.from({ length: n }, (_, i)=>s.data.getFloat32(at + i * 4, true));
}

/**
 * @param {Side} s @param {number} count @param {number} [flags] @param {number} [offset]
 * @param {number} [distance] @param {number} [minimum]
 */
function render(s, count, flags = 0, offset = 0, distance = 0, minimum = 0){
    const format = wordAt(s, s.f.FORMAT);
    const block = format >>> 16;
    const width = flags & s.f.FLOAT_OUT ? (format >> 8 & 255) * 4 : block;
    const n = wordAt(s, s.f.FRAMES) * block;
    const from = flags & s.f.TAIL ? NONE : span(s, PCM, n);
    const to = span(s, OUT + offset * width, count * width);
    return s.k.render(s.word, ROOM, ...from, ...to, count, flags, distance, minimum);
}

/** @param {number} actual @param {number} expected @param {number} [tolerance] */
function near(actual, expected, tolerance = 1e-6){
    assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} vs ${expected}`);
}

/** @param {Side} s @param {number} kind */
function referenceMethods(s, kind){
    const factory = s.classes.get(STANDARD_EFFECTS[kind - 1].clsid);
    assert.ok(factory);
    return factory().interfaces;
}

/**
 * Preset 17 is readable and audible, but its own bytes fail SetAllParameters.
 * @param {Side} s @param {Method} process
 * @param {(slot: number, arg: number, expected: number) => void} compare
 */
function presetException(s, process, compare){
    const { f, k, word, all, io, data, reference } = s;
    const at = 101;
    const size = k.parameter_bytes(f.I3DL2);
    const late = IO + at + 28;
    const read = ()=>{
        io.fill(0xce, 61, 65);
        io.fill(0xce, at, at + size);
        compare(6, 61, 0);
        compare(4, at, 0);
    };
    compare(5, 17, 0);
    read();
    assert.equal(wordAt(s, IO + 61), 17);
    assert.equal(wordAt(s, late), 2217);
    const snapshot = io.slice(at, at + size);

    // JS Process acknowledges the block and leaves it dry. Check the Rust response separately.
    input(s, 0);
    const dry = all.slice(PCM, PCM + 600);
    reference.set(dry, 161);
    assert.equal(process.invoke({}, [600, 161, 0, 0, 0]), 0);
    assert.deepEqual(reference.subarray(161, 761), dry);
    assert.equal(render(s, 150), 150);
    assert.deepEqual(all.subarray(PCM, PCM + 600), dry);
    const out = samples(s, 150);
    const shelf = 1 - Math.exp(-0.98 * Math.PI) * (1 - 10 ** -0.4);
    assert.ok(out.every(Number.isFinite));
    assert.equal(out[0], 1);
    near(out[56], shelf * 10 ** ((-1000 - 2273) / 2000));
    near(out[144], shelf * 0.35 ** 2 * 10 ** ((2217 - 1000) / 2000));

    assert.deepEqual(io.subarray(at, at + size), snapshot);
    const before = all.slice();
    compare(3, at, INVALID);
    assert.deepEqual(all, before);
    compare(5, 30, INVALID);
    compare(7, 4, INVALID);
    assert.deepEqual(all, before);
    read();
    assert.equal(wordAt(s, IO + 61), 17);
    assert.deepEqual(io.subarray(at, at + size), snapshot);
    compare(7, 3, 0);
    compare(8, 203, 0);
    assert.equal(wordAt(s, IO + 203), 3);

    // Neither the ID alone nor a near match to the preset authorizes an out-of-range field.
    const params = f.HEADER + f.PARAMS;
    for (let offset = 0; offset < size; offset += 4)
    {
        const old = wordAt(s, params + offset);
        data.setUint32(params + offset, old ^ 1, true);
        unchanged(s, f.BAD_STATE, ()=>render(s, 1));
        data.setUint32(params + offset, old, true);
    }
    data.setUint32(f.HEADER + f.PRESET, 16, true);
    unchanged(s, f.BAD_STATE, ()=>k.parameters(word, ROOM, 1, 4, ...span(s, IO + at, size)));
    data.setUint32(f.HEADER + f.PRESET, 17, true);
    compare(5, 18, 0);
    read();
    assert.equal(wordAt(s, IO + 61), 18);
    assert.equal(data.getInt32(late, true), -2014);
    assert.equal(render(s, 1), 1);

    compare(5, 17, 0);
    read();
    data.setInt32(late, 2000, true);
    compare(3, at, 0);
    data.setInt32(late, 2001, true);
    compare(3, at, INVALID);
    read();
    assert.equal(wordAt(s, IO + 61), 17);
    assert.equal(wordAt(s, late), 2000);
    assert.equal(render(s, 1), 1);
}

/** @param {Side} s */
function differential(s){
    const { f, k, word, io, reference, pick } = s;
    assert.equal(f.ADDRESS_BYTES, s.guest.pointerSize);
    assert.deepEqual([f.INVALID, f.POINTER, f.REJECTED, f.NOT_SET],
        [INVALID, POINTER, REJECTED, NOT_SET]);
    assert.deepEqual([f.GARGLE, f.CHORUS, f.FLANGER, f.ECHO, f.DISTORTION, f.COMPRESSOR,
        f.PARAM_EQ, f.I3DL2, f.WAVES], STANDARD_EFFECTS.map((_, i)=>i + 1));
    assert.equal(s.classes.size, 9);
    for (const [i, effect] of STANDARD_EFFECTS.entries())
    {
        const kind = i + 1;
        start(s, [kind], 256);
        const { fields } = effect;
        const interfaces = referenceMethods(s, kind);
        const methods = interfaces[2].methods;
        const size = fields.length * 4;
        assert.equal(k.parameter_bytes(kind), size);
        /** @param {number} slot @param {number} arg @param {number} [expected] */
        function compare(slot, arg, expected){
            reference.set(io);
            const n = slot <= 4 ? size : 4;
            const scalar = slot === 5 || slot === 7;
            const actual = scalar || !arg
                ? k.parameters(word, ROOM, 1, slot, arg, 0, 0)
                : k.parameters(word, ROOM, 1, slot, ...span(s, IO + arg, n));
            const answer = methods[slot - 3].invoke({}, [arg]);
            assert.equal(actual, answer, `${effect.name} slot ${slot}`);
            if (expected !== undefined)
            {
                assert.equal(actual, expected);
            }
            assert.deepEqual(io, reference);
        }
        compare(4, 101, 0);
        compare(3, 0, POINTER);
        compare(4, 0, POINTER);
        for (const slot of [3, 4])
        {
            const short = span(s, IO + 101, size - 1);
            unchanged(s, f.NEED_FIRST, ()=>k.parameters(word, ROOM, 1, slot, ...short));
            compare(slot, 101, 0);
        }
        for (const [j, field] of fields.entries())
        {
            const { min, max } = field;
            const edges = field.type === 'f'
                ? [NaN, Infinity, -Infinity, -0, min - 5e-7, min - 1e-6, min - 2e-6,
                    max + 5e-7, max + 1e-6, max + 2e-6]
                : [0x80000000, 0x7fffffff, 0xffffffff];
            for (const value of [min, max, min - 1, max + 1, ...edges])
            {
                const values = fields.map(entry=>entry.value);
                values[j] = value;
                writeFields(s, kind, values);
                compare(3, 11);
                compare(4, 101, 0);
            }
        }
        for (let trial = 0; trial < 80; trial++)
        {
            const values = fields.map(({ type, min, max })=>type === 'f'
                ? min + pick(65537) / 65536 * (max - min) : min + pick(max - min + 1));
            if (trial % 4 === 3)
            {
                const bad = pick(fields.length);
                values[bad] = fields[bad].max + 10;
            }
            writeFields(s, kind, values);
            compare(3, 11, trial % 4 === 3 ? INVALID : 0);
            compare(4, 101, 0);
        }
        if (kind === f.I3DL2)
        {
            compare(6, 199, 0);
            compare(8, 203, 0);
            compare(6, 0, POINTER);
            compare(8, 0, POINTER);
            presetException(s, interfaces[1].methods[0], compare);
            for (let preset = -1; preset <= 30; preset++)
            {
                compare(5, preset, preset < 0 || preset > 29 ? INVALID : 0);
                compare(4, 101, 0);
                compare(6, 199, 0);
                if (preset >= 0 && preset <= 29)
                {
                    compare(3, 101, preset === 17 ? INVALID : 0);
                    compare(4, 101, 0);
                    compare(6, 199, 0);
                }
                compare(7, preset % 6);
                compare(8, 203, 0);
            }
            writeFields(s, kind, fields.map(entry=>entry.value));
            compare(3, 11, 0);
            compare(6, 199, 0);
            compare(8, 203, 0);
        }
    }
}

/** @param {Side} s */
function media(s){
    const { k, word, f, reference, guest, io, data } = s;
    start(s, [f.ECHO], 64, 1, 32, 1, 0);
    const interfaces = referenceMethods(s, f.ECHO);
    const width = guest.pointerSize;
    const type = 19;
    const wave = 147;
    const size = width === 8 ? 88 : 72;
    const pointer = type + size - width;
    const binding = span(s, IO + type, size);
    /** @param {number} bits @param {number} [channels] @param {number} [hz] */
    function propose(bits, channels = 1, hz = RATE){
        io.fill(0, type, wave + 18);
        const subtype = bits === 32 ? MEDIASUBTYPE_IEEE_FLOAT : MEDIASUBTYPE_PCM;
        io.set(/** @type {Uint8Array} */ (parseGuid(MEDIATYPE_Audio)), type);
        io.set(/** @type {Uint8Array} */ (parseGuid(subtype)), type + 16);
        io.set(/** @type {Uint8Array} */ (parseGuid(FORMAT_WaveFormatEx)), type + 44);
        data.setUint32(IO + type + (width === 8 ? 72 : 64), 18, true);
        const [lo, hi] = span(s, IO + wave, 16);
        data.setUint32(IO + pointer, lo, true);
        if (width === 8)
        {
            data.setUint32(IO + pointer + 4, hi, true);
        }
        data.setUint16(IO + wave, bits === 32 ? 3 : 1, true);
        data.setUint16(IO + wave + 2, channels, true);
        data.setUint32(IO + wave + 4, hz, true);
        data.setUint16(IO + wave + 12, channels * bits / 8, true);
        data.setUint16(IO + wave + 14, bits, true);
    }
    /** @param {number} slot @param {number} [flags] @param {number} [stream] */
    function negotiate(slot, flags = 0, stream = 0){
        reference.set(io);
        guest.setPtr(pointer, wave);
        const args = [stream, type, flags];
        const expected = interfaces[0].methods[slot - 3].invoke({}, args);
        const actual = k.set_type(word, ROOM, 1, slot, stream, flags, ...binding, 16, width);
        assert.equal(actual, expected);
        reference.set(io.subarray(pointer, pointer + width), pointer);
        assert.deepEqual(io, reference);
        return actual;
    }
    /** @param {number} slot @param {number} [stream] */
    function query(slot, stream = 0){
        reference.set(io);
        const args = [201, 212, 219];
        const method = slot >= 24
            ? interfaces[1].methods[slot - 23] : interfaces[0].methods[slot - 3];
        const params = slot === 3 || slot >= 24 ? args : [stream, ...args];
        const expected = method.invoke({}, params);
        const [a, b, c] = args.map(offset=>span(s, IO + offset, 8));
        const actual = k.media(word, ROOM, 1, slot, stream, ...a, ...b, ...c);
        assert.equal(actual, expected, `media ${slot}`);
        assert.deepEqual(io, reference);
    }
    for (const slot of [3, 4, 5, 6, 7, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22,
        23, 24, 25])
    {
        query(slot);
        query(slot, 1);
    }
    unchanged(s, NOT_SET, ()=>render(s, 1));
    for (const bits of [8, 16, 32, 24, 0])
    {
        propose(bits);
        negotiate(8, 0, 1);
        negotiate(9, 0, 1);
        negotiate(8, 1);
        negotiate(9);
        negotiate(8);
        negotiate(9, 1);
        negotiate(9);
        for (const slot of [10, 11, 12, 13])
        {
            query(slot);
        }
    }
    for (const offset of [0, 16, 44, 59])
    {
        propose(16);
        io[type + offset] ^= 1;
        assert.equal(negotiate(8), REJECTED);
    }
    propose(16, 3);
    assert.equal(negotiate(8), REJECTED);
    propose(16, 1, 0);
    assert.equal(negotiate(8), REJECTED);
    propose(32);
    const short = span(s, IO + type, size - 1);
    unchanged(s, f.NEED_FIRST, ()=>k.set_type(word, ROOM, 1, 8, 0, 0, ...short, 16, width));
    unchanged(s, f.NEED_SECOND, ()=>k.set_type(word, ROOM, 1, 8, 0, 0, ...binding, 15, width));
    const [stateLo, stateHi] = span(s, f.HEADER, 16);
    data.setUint32(IO + pointer, stateLo, true);
    if (width === 8)
    {
        data.setUint32(IO + pointer + 4, stateHi, true);
    }
    unchanged(s, f.BAD_RANGE, ()=>k.set_type(word, ROOM, 1, 8, 0, 0, ...binding, 16, width));
    propose(32);
    assert.equal(negotiate(8), 0);
    assert.equal(negotiate(9), 0);
    const first = span(s, IO + 201, 4);
    const second = span(s, IO + 212, 4);
    const third = span(s, IO + 219, 3);
    const small = span(s, IO + 212, 3);
    unchanged(s, f.NEED_FIRST, ()=>k.media(word, ROOM, 1, 13, 0, ...small, ...second, ...NONE));
    unchanged(s, f.NEED_SECOND, ()=>k.media(word, ROOM, 1, 13, 0, ...first, ...small, ...NONE));
    query(13);
    unchanged(s, f.NEED_THIRD, ()=>k.media(word, ROOM, 1, 12, 0, ...first, ...second, ...third));
    query(12);
    input(s, 0);
    assert.equal(render(s, 1), 1);
    propose(8);
    const before = s.all.slice();
    assert.equal(negotiate(8, 1), 0);
    assert.equal(negotiate(9, 1), REJECTED);
    assert.deepEqual(s.all, before);
    assert.equal(negotiate(8), 0);
    unchanged(s, REJECTED, ()=>render(s, 1));
    assert.equal(negotiate(9), 0);
    unchanged(s, REJECTED, ()=>render(s, 1));
    assert.equal(negotiate(8, 3), 0);
    query(12);
    query(13);
    unchanged(s, NOT_SET, ()=>render(s, 1));
    propose(32);
    data.setUint16(IO + wave + 12, 7, true);
    assert.equal(negotiate(8), 0);
    assert.equal(negotiate(9), 0);
    query(12);
    unchanged(s, REJECTED, ()=>render(s, 1));
    propose(32);
    assert.equal(negotiate(8), 0);
    assert.equal(negotiate(9), 0);
    assert.equal(render(s, 1), 1);
    query(17, 0);
    negotiate(9, 2);
    unchanged(s, NOT_SET, ()=>render(s, 1));
}

/** @param {Side} s */
function continuity(s){
    const { f, k, all, word, pick, data } = s;
    for (let kind = 1; kind <= 9; kind++)
    {
        const size = k.stage_bytes(kind, RATE, 2);
        const frames = 127;
        const count = 16523;
        const source = span(s, PCM, frames * 8);
        const to = span(s, OUT, count * 8);
        start(s, [kind], frames, 2);
        const list = span(s, LIST, 1);
        unchanged(s, f.NEED_STATE, ()=>k.init(word, f.HEADER + size - 1, RATE, 2, 32,
            frames, ...list, 1, 1));
        unchanged(s, f.NEED_FIRST, ()=>k.init(word, ROOM, RATE, 2, 32, frames,
            ...span(s, LIST, 0), 1, 1));
        assert.equal(k.init(word, f.HEADER + size, RATE, 2, 32, frames, ...list, 1, 1), 0);
        const sequence = Array.from({ length: frames * 2 }, ()=>pick(1024) / 512 - 1);
        const prepare = ()=>{
            start(s, [kind], frames, 2);
            sequence.forEach((value, i)=>input(s, i, value));
            if (kind === f.PARAM_EQ)
            {
                set(s, kind, [1500, 6, 8]);
            }
            control(s, f.SEEK, 121);
        };
        prepare();
        const signal = all.slice(ROOM, OUT);
        assert.equal(render(s, count), count);
        assert.deepEqual(all.subarray(ROOM, OUT), signal);
        assert.equal(all[OUT + count * 8], 0xab);
        assert.equal(wordAt(s, f.CURSOR), (121 + count) % frames);
        const heard = samples(s, count * 2);
        assert.ok(heard.every(Number.isFinite));
        assert.ok(heard.some((v, i)=>Math.abs(v - sequence[(242 + i) % 254]) > 0.001));
        const whole = all.slice();
        prepare();
        assert.equal(render(s, 119), 119);
        unchanged(s, 0, ()=>k.control(word, ROOM, f.PLAY, 1));
        control(s, f.PAUSE);
        unchanged(s, 0, ()=>render(s, 9));
        control(s, f.PLAY, 1);
        const short = span(s, PCM, frames * 8 - 1);
        const tail = span(s, OUT + 119 * 8, 79);
        const next = span(s, OUT + 119 * 8, 80);
        unchanged(s, f.NEED_FIRST, ()=>k.render(word, ROOM, ...short, ...next, 10, 0, 0, 0));
        unchanged(s, f.NEED_SECOND, ()=>k.render(word, ROOM, ...source, ...tail, 10, 0, 0, 0));
        unchanged(s, f.NEED_STATE, ()=>k.render(word, ROOM - 1, ...source, ...next, 10, 0, 0, 0));
        unchanged(s, f.BAD_RANGE, ()=>k.render(word, ROOM, ...source, ...source, 10, 0, 0, 0));
        unchanged(s, f.BAD_RANGE, ()=>k.render(word, ROOM, ...source, ...span(s, 3, 80),
            10, 0, 0, 0));
        const n = k.parameter_bytes(kind);
        const params = span(s, IO + 11, n);
        assert.equal(k.parameters(word, ROOM, 1, 4, ...params), 0);
        const old = all.slice(IO + 11, IO + 11 + n);
        data.setUint32(IO + 11, 0x7fc00000, true);
        unchanged(s, INVALID, ()=>k.parameters(word, ROOM, 1, 3, ...params));
        all.set(old, IO + 11);
        assert.equal(k.parameters(word, ROOM, 1, 3, ...params), 0);
        all.set(whole.subarray(IO, IO + 100), IO);
        const pos = f.HEADER + f.HISTORY;
        const head = wordAt(s, pos);
        data.setUint32(pos, -1, true);
        unchanged(s, f.BAD_STATE, ()=>render(s, 1));
        data.setUint32(pos, head, true);
        assert.equal(k.render(word, ROOM, ...source, ...next, 10, 0, 0, 0), 10);
        let done = 129;
        while (done < count)
        {
            const take = Math.min(count - done, 1 + pick(333));
            assert.equal(render(s, take, 0, done), take);
            done += take;
        }
        assert.deepEqual(all, whole);
        control(s, f.SEEK, 121);
        assert.equal(render(s, 37), 37);
        assert.deepEqual(all.subarray(OUT, OUT + 296), whole.subarray(OUT, OUT + 296));
        control(s, f.DISCONTINUITY);
        const cursor = wordAt(s, f.CURSOR);
        assert.equal(cursor, 31);
        assert.equal(render(s, 64), 64);
        const flushed = all.slice(OUT, OUT + 512);
        prepare();
        control(s, f.SEEK, cursor);
        assert.equal(render(s, 64), 64);
        assert.deepEqual(all.subarray(OUT, OUT + 512), flushed);
        control(s, f.RESET);
        assert.equal(wordAt(s, f.CURSOR), 0);
        assert.equal(wordAt(s, f.PLAYING), 0);
        assert.ok(all.subarray(f.HEADER + f.HISTORY, f.HEADER + size).every(v=>v === 0));
        assert.equal(k.render(word, ROOM, ...source, ...to, count, 0, 0, 0), 0);
    }
}

/** @param {Side} s */
function changes(s){
    const { f, k, word, all } = s;
    for (const [i, effect] of STANDARD_EFFECTS.entries())
    {
        const kind = i + 1;
        const end = f.HEADER + k.stage_bytes(kind, RATE, 1);
        const history = all.subarray(f.HEADER + f.HISTORY, end);
        start(s, [kind], 3);
        input(s, 0, 0.125);
        input(s, 1, -0.5);
        assert.equal(render(s, 503), 503);
        const warm = history.slice();
        assert.ok(warm.some(x=>x !== 0));
        if (kind === f.I3DL2)
        {
            assert.equal(k.parameters(word, ROOM, 1, 5, 23, 0, 0), 0);
            assert.equal(k.parameters(word, ROOM, 1, 7, 3, 0, 0), 0);
            assert.deepEqual(history, warm);
        }
        const values = effect.fields.map(({ max })=>max);
        set(s, kind, values);
        const n = values.length * 4;
        const snapshot = all.slice(IO + 11, IO + 11 + n);
        all.fill(0x71, IO + 11, IO + 11 + n);
        const output = span(s, IO + 101, n);
        assert.equal(k.parameters(word, ROOM, 1, 4, ...output), 0);
        assert.deepEqual(all.subarray(IO + 101, IO + 101 + n), snapshot);
        assert.deepEqual(history, warm);
        assert.equal(k.bypass(word, ROOM, 1, 1), 0);
        assert.equal(render(s, 3), 3);
        assert.deepEqual(samples(s, 3), [0, 0.125, -0.5]);
        assert.deepEqual(history, warm);
        assert.equal(k.bypass(word, ROOM, 1, 0), 0);
        assert.equal(render(s, 128), 128);
        assert.ok(samples(s, 128).every(Number.isFinite));
        const hot = history.slice();
        assert.equal(k.media(word, ROOM, 1, 17, 1, ...NONE, ...NONE, ...NONE), f.STREAM);
        assert.deepEqual(history, hot);
        assert.equal(k.media(word, ROOM, 1, 17, 0, ...NONE, ...NONE, ...NONE), 0);
        assert.ok(history.every(x=>x === 0));
        assert.equal(k.parameters(word, ROOM, 1, 4, ...output), 0);
        assert.deepEqual(all.subarray(IO + 101, IO + 101 + n), snapshot);
        assert.equal(render(s, 10), 10);
        assert.equal(k.media(word, ROOM, 1, 16, 0, ...NONE, ...NONE, ...NONE), 0);
        assert.ok(history.every(x=>x === 0));
    }
}

/** @param {Side} s */
function formats(s){
    const { k, word, f, all, data } = s;
    for (let kind = 1; kind <= 9; kind++)
    {
        for (const channels of [1, 2])
        {
            for (const bits of [8, 16, 32])
            {
                const n = 512 * channels;
                const bytes = n * bits / 8;
                start(s, [kind], 512, channels, bits, 0);
                if (kind === f.PARAM_EQ)
                {
                    set(s, kind, [1000, 12, 6]);
                }
                if (kind === f.ECHO)
                {
                    set(s, kind, [50, 25, 1, 2, 0]);
                }
                const source = all.subarray(PCM, PCM + bytes);
                for (let i = 0; i < n; i++)
                {
                    const x = i % channels === 0 && i < 80 * channels ? 0.5 : 0;
                    if (bits === 8)
                    {
                        source[i] = 128 + x * 128;
                    }
                    else if (bits === 16)
                    {
                        data.setInt16(PCM + i * 2, x * 32768, true);
                    }
                    else
                    {
                        input(s, i, x);
                    }
                }
                const dry = source.slice();
                assert.equal(k.bypass(word, ROOM, 1, 1), 0);
                assert.equal(render(s, 515), 512);
                assert.deepEqual(all.subarray(OUT, OUT + bytes), dry);
                assert.equal(all[OUT + bytes], 0xab);
                unchanged(s, 0, ()=>render(s, 1));
                assert.equal(k.bypass(word, ROOM, 1, 0), 0);
                control(s, f.PLAY);
                assert.equal(render(s, 512, f.FLOAT_OUT), 512);
                const floats = samples(s, n);
                assert.ok(floats.every(Number.isFinite));
                assert.ok(floats.some(x=>Math.abs(x) > 0.001));
                if (channels === 2)
                {
                    assert.ok(floats.every((x, i)=>i % 2 === 0 || x === 0));
                }
                control(s, f.PLAY);
                assert.equal(render(s, 512), 512);
                assert.deepEqual(source, dry);
                const native = all.slice(OUT, OUT + bytes);
                for (let i = 0; i < n; i++)
                {
                    const value = floats[i];
                    if (bits === 32)
                    {
                        assert.equal(data.getFloat32(OUT + i * 4, true), value);
                    }
                    else
                    {
                        const scale = 2 ** (bits - 1);
                        const got = bits === 8
                            ? native[i] - 128 : data.getInt16(OUT + 2 * i, true);
                        near(got, Math.min(scale - 1, Math.max(-scale, value * scale)), 0.503);
                    }
                }
                control(s, f.PLAY);
                const part = span(s, PCM, bytes);
                assert.equal(k.render(word, ROOM, ...part, ...part, 512, 0, 0, 0), 512);
                assert.deepEqual(source, native);
            }
        }
    }
    const dryKinds = [f.ECHO, f.CHORUS, f.FLANGER, f.PARAM_EQ, f.COMPRESSOR, f.WAVES];
    start(s, dryKinds, 4);
    set(s, f.ECHO, [0, 100, 1, 1, 0]);
    set(s, f.CHORUS, [0, 100, 99, 10, 0, 20, 4], 2);
    set(s, f.FLANGER, [0, 100, -99, 10, 1, 4, 0], 3);
    set(s, f.COMPRESSOR, [0, 1, 50, -20, 1, 0], 5);
    set(s, f.WAVES, [0, -96, 500, 0.5], 6);
    [0x80000000, 0x7fa12345, 0xff800000, 0x40000000].forEach((value, i)=>{
        data.setUint32(PCM + 4 * i, value, true);
    });
    assert.equal(render(s, 4), 4);
    assert.deepEqual(all.subarray(OUT, OUT + 16), all.subarray(PCM, PCM + 16));
}

/** @param {Side} s */
function modulation(s){
    const { f } = s;
    start(s, [f.GARGLE], 1);
    input(s, 0);
    set(s, f.GARGLE, [1000, 0]);
    assert.equal(render(s, 9), 9);
    assert.deepEqual(samples(s, 9), [1, 0.75, 0.5, 0.25, 0, 0.25, 0.5, 0.75, 1]);
    set(s, f.GARGLE, [1000, 1]);
    assert.equal(render(s, 8), 8);
    assert.deepEqual(samples(s, 8), [1, 1, 1, 0, 0, 0, 0, 1]);
    for (const kind of [f.CHORUS, f.FLANGER])
    {
        const delay = kind === f.CHORUS ? 12 : 2;
        const t = delay * 8;
        start(s, [kind], 512, 2);
        input(s, 0);
        input(s, 1);
        set(s, kind, [100, 50, -50, 0, 1, delay, 3]);
        assert.equal(render(s, 4 * t), 4 * t);
        const out = samples(s, 8 * t);
        for (let i = 0; i < 4 * t; i++)
        {
            const right = t * 1.5;
            near(out[2 * i], i && i % t === 0 ? (-0.5) ** (i / t - 1) : 0);
            near(out[2 * i + 1], i && i % right === 0 ? (-0.5) ** (i / right - 1) : 0);
        }
        control(s, f.SEEK, 0);
        set(s, kind, [100, 0, 0, 1, 0, 1.0625, 2]);
        assert.equal(render(s, 10), 10);
        assert.deepEqual(samples(s, 4, OUT + 64), [0.5, 0.5, 0.5, 0.5]);
        for (const shape of [0, 1])
        {
            control(s, f.SEEK, 0);
            set(s, kind, [100, 100, 0, 10, shape, 2, 2]);
            for (let i = 0; i < 512; i++)
            {
                input(s, i * 2, i);
            }
            assert.equal(render(s, 201), 201);
            const ramp = samples(s, 402);
            const lfo = shape ? Math.SQRT1_2 : 0.5;
            near(ramp[200], 100 - 16 * (1 + lfo), 0.00001);
            near(ramp[400], 168, 0.00001);
        }
    }
}

/** @param {Side} s */
function playback(s){
    const { f, k, word, all } = s;
    for (const reverse of [false, true])
    {
        const chain = reverse ? [f.ECHO, f.GARGLE] : [f.GARGLE, f.ECHO];
        start(s, chain, 17);
        set(s, f.GARGLE, [1000, 1], reverse ? 2 : 1);
        set(s, f.ECHO, [100, 0, 1.5, 1.5, 0], reverse ? 1 : 2);
        control(s, f.SEEK, 14);
        // Unlock writes the head before the tail. The voice first hears frame 14, then 2.
        input(s, 2, 0.5);
        input(s, 14);
        const dry = all.slice(PCM, PCM + 68);
        assert.equal(render(s, 3), 3);
        assert.equal(wordAt(s, f.CURSOR), 0);
        unchanged(s, 0, ()=>k.control(word, ROOM, f.PLAY, 1));
        assert.equal(render(s, 15, 0, 3), 15);
        const out = samples(s, 18);
        assert.deepEqual(out.slice(0, 12), new Array(12).fill(0));
        assert.equal(out[12], reverse ? 0 : 1);
        assert.equal(out[17], reverse ? 0.5 : 0);
        assert.deepEqual(all.subarray(PCM, PCM + 68), dry);
    }
    start(s, [f.ECHO], 64, 2);
    set(s, f.ECHO, [100, 50, 1, 2, 1]);
    input(s, 0);
    assert.equal(render(s, 48), 48);
    const ping = samples(s, 96);
    assert.equal(ping[33], 1);
    assert.equal(ping[48], 0.5);
    assert.equal(ping[81], 0.25);
    assert.equal(ping.filter(x=>x !== 0).length, 3);

    start(s, [f.ECHO], 32);
    set(s, f.ECHO, [0, 50, 1, 1, 0]);
    input(s, 0);
    assert.equal(render(s, 4), 4);
    set(s, f.ECHO, [100, 50, 1, 1, 0]);
    assert.equal(k.parameters(word, ROOM, 1, 4, ...span(s, IO + 101, 20)), 0);
    assert.equal(s.data.getFloat32(IO + 101, true), 100);
    control(s, f.PAUSE);
    unchanged(s, 0, ()=>render(s, 20));
    control(s, f.PLAY, 1);
    assert.equal(render(s, 13), 13);
    assert.equal(samples(s, 13)[4], 1);
    assert.equal(samples(s, 13)[12], 0.5);
    control(s, f.DISCONTINUITY);
    assert.equal(render(s, 10), 10);
    assert.ok(samples(s, 10).every(x=>x === 0));
    control(s, f.SEEK, 0);
    assert.equal(render(s, 1), 1);
    assert.equal(samples(s, 1)[0], 0);
    control(s, f.SEEK, 1);
    assert.equal(render(s, 10), 10);
    assert.ok(samples(s, 10).every(x=>x === 0));
}

/** @param {Side} s */
function dynamics(s){
    const { f } = s;
    start(s, [f.COMPRESSOR], 1);
    set(s, f.COMPRESSOR, [0, 10, 50, -20, 2, 0]);
    input(s, 0);
    assert.equal(render(s, 800), 800);
    const attack = samples(s, 800);
    assert.equal(attack[0], 1);
    near(attack[79], Math.sqrt(0.1 / (1 - Math.exp(-1))));
    near(attack[799], Math.sqrt(0.1 / (1 - Math.exp(-10))));
    input(s, 0, 0.05);
    assert.equal(render(s, 1600), 1600);
    const release = samples(s, 1600);
    near(release[399], 0.05 * Math.sqrt(0.1 / (0.05 + (0.95 - Math.exp(-10)) / Math.E)));
    assert.ok(release[0] < release[399] && release[399] < release[1599]);
    near(release[1599], 0.05);

    start(s, [f.COMPRESSOR], 64, 2);
    set(s, f.COMPRESSOR, [6, 1, 50, -20, 1, 4]);
    input(s, 0);
    assert.equal(render(s, 33), 33);
    assert.ok(samples(s, 64).every(x=>x === 0));
    near(samples(s, 66)[64], 10 ** 0.3);
    assert.equal(samples(s, 66)[65], 0);
    start(s, [f.COMPRESSOR, f.COMPRESSOR], 1, 1, 16);
    s.data.setInt16(PCM, 24576, true);
    set(s, f.COMPRESSOR, [20, 1, 100, -20, 1, 0]);
    set(s, f.COMPRESSOR, [-20, 1, 100, -20, 1, 0], 2);
    assert.equal(render(s, 1), 1);
    assert.equal(s.data.getInt16(OUT, true), 24576);
    assert.equal(s.k.bypass(s.word, ROOM, 2, 1), 0);
    assert.equal(render(s, 1, f.FLOAT_OUT), 1);
    near(samples(s, 1)[0], 7.5);
    assert.equal(render(s, 1), 1);
    assert.equal(s.data.getInt16(OUT, true), 32767);
}

/** @param {Side} s */
function filters(s){
    const { f } = s;
    // A four-sample probe at one quarter of the sample rate isolates centre gain.
    for (const gain of [-12, 0, 12])
    {
        start(s, [f.PARAM_EQ], 4);
        input(s, 1, 0.5);
        input(s, 3, -0.5);
        set(s, f.PARAM_EQ, [2000, 12, gain]);
        assert.equal(render(s, 512), 512);
        const probe = samples(s, 512);
        near(probe[508], 0);
        near(probe[509], 0.5 * 10 ** (gain / 20));
        near(probe[511], -probe[509]);
    }
    for (const bandwidth of [1, 24])
    {
        start(s, [f.PARAM_EQ], 256);
        input(s, 0);
        set(s, f.PARAM_EQ, [2000, bandwidth, 12]);
        assert.equal(render(s, 256), 256);
        const a = 10 ** 0.3;
        const alpha = Math.sinh(Math.LN2 * bandwidth / 24);
        const impulse = samples(s, 256);
        near(impulse[0], (1 + alpha * a) / (1 + alpha / a));
        assert.ok(Math.abs(impulse[254]) < Math.abs(impulse[2]) * 0.04);
    }
    for (const edge of [0, 100])
    {
        start(s, [f.DISTORTION], 128, 2);
        set(s, f.DISTORTION, [-6, edge, 2000, 1000, 1000]);
        input(s, 0, 0.25);
        input(s, 1, -0.25);
        assert.equal(render(s, 128), 128);
        const response = samples(s, 256);
        const low = 0.25 * (1 - Math.exp(-Math.PI / 4));
        const shaped = low * (1 + 0.3 * edge) / (1 + 0.3 * edge * low);
        near(response[0], shaped * 0.2 * 10 ** -0.3);
        assert.ok(response.some(x=>x > 0) && response[4] < 0);
        for (let i = 0; i < response.length; i += 2)
        {
            near(response[i], -response[i + 1]);
        }
        assert.ok(Math.abs(response[254]) < 1e-8);
        control(s, f.SEEK, 0);
        for (let i = 0; i < 128; i++)
        {
            input(s, i * 2);
        }
        assert.equal(render(s, 128), 128);
        near(samples(s, 256)[254], 0);
    }
}

/** @param {number[]} signal @param {number} from @param {number} end */
function energy(signal, from, end){
    let sum = 0;
    for (let i = from; i < end; i++)
    {
        sum += signal[i] * signal[i];
    }
    return sum;
}

/** @param {Side} s */
function rooms(s){
    const { f, k, word } = s;
    const early = [0, 0, 1, 0.4, 1, -600, 0.01, -1200, 0.02, 0, 100, 2000];
    start(s, [f.I3DL2], 2048);
    set(s, f.I3DL2, early);
    input(s, 0);
    for (const distance of [0, 1, 4])
    {
        control(s, f.SEEK, 0);
        assert.equal(render(s, 512, 0, 0, distance, 1), 512);
        const out = samples(s, 512);
        const scale = 1 / Math.max(distance, 1);
        assert.equal(out[0], 1);
        assert.ok(out.slice(1, 80).every(x=>x === 0));
        near(out[80], scale * 10 ** -0.3);
        assert.ok(out.slice(81, 240).every(x=>x === 0));
        near(out[240], scale * 10 ** -0.6);
        near(out[360], scale * 10 ** -0.6 * 10 ** (-3 * 120 / (RATE * 0.4)) / 3);
    }
    for (let quality = 0; quality <= 3; quality++)
    {
        control(s, f.SEEK, 0);
        assert.equal(k.parameters(word, ROOM, 1, 7, quality, 0, 0), 0);
        assert.equal(render(s, 512), 512);
        const out = samples(s, 512);
        near(out[360], 10 ** (-0.6 - 3 * 120 / (RATE * 0.4)) / (1 + quality));
    }
    control(s, f.SEEK, 0);
    assert.equal(k.parameters(word, ROOM, 1, 5, 4, 0, 0), 0);
    assert.equal(render(s, 512), 512);
    const bathroom = samples(s, 512);
    assert.ok(bathroom.slice(1, 56).every(x=>x === 0));
    assert.ok(bathroom[56] > 0 && bathroom[56] < 0.3);
    /** @param {number} time @param {number} ratio */
    function waves(time, ratio){
        start(s, [f.WAVES], 8192);
        set(s, f.WAVES, [-6, -6, time, ratio]);
        input(s, 0);
        assert.equal(render(s, 8192), 8192);
        return samples(s, 8192);
    }
    const short = waves(100, 0.8);
    const long = waves(1200, 0.8);
    const damped = waves(1200, 0.01);
    near(long[0], 10 ** -0.3);
    assert.ok(long.slice(1, 120).every(x=>x === 0));
    assert.ok(long[120] > 0 && long[120] > damped[120]);
    assert.ok(energy(short, 120, 800) > 1e-6);
    assert.ok(energy(short, 4000, 8000) < energy(long, 4000, 8000) * 0.001);
    assert.ok(energy(long, 4000, 8000) > 0);
    assert.ok(energy(long, 4000, 8000) < energy(long, 120, 800));
}

/** @param {Side} s */
function tails(s){
    const { f, all, k, word, pick } = s;
    for (let kind = 1; kind <= 9; kind++)
    {
        const begin = ()=>{
            start(s, [kind], 1, 1, 32, 0);
            if (kind === f.PARAM_EQ)
            {
                set(s, kind, [1500, 12, 9]);
            }
            input(s, 0);
            assert.equal(render(s, 1), 1);
            assert.equal(wordAt(s, f.CURSOR), 1);
        };
        begin();
        assert.equal(render(s, 8192, f.TAIL), 8192);
        const out = samples(s, 8192);
        assert.ok(out.every(Number.isFinite));
        if (kind === f.GARGLE)
        {
            assert.ok(out.every(x=>x === 0));
        }
        else
        {
            assert.ok(energy(out, 0, out.length) > 1e-12);
        }
        if (kind === f.ECHO)
        {
            near(out[3999], 0.5);
            near(out[7999], 0.25);
        }
        const whole = all.slice();
        begin();
        let done = 0;
        while (done < 8192)
        {
            const take = Math.min(8192 - done, 1 + pick(401));
            if (done === 0)
            {
                const short = span(s, OUT, take * 4 - 1);
                unchanged(s, f.NEED_SECOND, ()=>k.render(word, ROOM, ...NONE, ...short,
                    take, f.TAIL, 0, 0));
            }
            assert.equal(render(s, take, f.TAIL, done), take);
            done += take;
        }
        assert.deepEqual(all, whole);
        control(s, f.DISCONTINUITY);
        assert.equal(render(s, 8192, f.TAIL), 8192);
        assert.ok(samples(s, 8192).every(x=>x === 0));
    }
}

/** @param {Side} s */
function rates(s){
    const { f, all, k, word } = s;
    for (const rate of [11025, 22050])
    {
        start(s, [f.ECHO], 1, 1, 32, 0, 1, rate);
        input(s, 0);
        set(s, f.ECHO, [100, 100, 2000, 2000, 0]);
        assert.equal(render(s, 1), 1);
        for (let bounce = 0; bounce < 2; bounce++)
        {
            const delay = 2 * rate;
            assert.equal(render(s, delay, f.TAIL), delay);
            assert.ok(samples(s, delay - 1).every(x=>x === 0));
            assert.equal(samples(s, 1, OUT + 4 * (delay - 1))[0], 1);
        }
        control(s, f.SEEK, 0);
        set(s, f.ECHO, [100, 0, 1, 1, 0]);
        assert.equal(render(s, 1), 1);
        assert.equal(render(s, 24, f.TAIL), 24);
        const t = Math.floor(rate / 1000);
        const out = samples(s, 24);
        near(out[t - 1], 1 - (rate / 1000 - t));
        near(out[t], rate / 1000 - t);
    }
    for (const rate of [44100, 48000])
    {
        start(s, [f.I3DL2], 64, 1, 32, 1, 1, rate);
        set(s, f.I3DL2, [0, 0, 0, 20, 2, 0, 0.3, 0, 0.1, 0, 0, 20000]);
        input(s, 0);
        assert.equal(render(s, 1), 1);
        assert.equal(render(s, rate * 0.4, f.TAIL), rate * 0.4);
        const out = samples(s, rate * 0.4);
        near(out[rate * 0.3 - 1], 1);
        near(out[rate * 0.4 - 1], 1);
    }
    const kinds = STANDARD_EFFECTS.map((_, i)=>i + 1);
    start(s, kinds, 11, 2);
    input(s, 20, 0.25);
    control(s, f.SEEK, 10);
    assert.equal(render(s, 1001), 1001);
    const result = samples(s, 2002);
    assert.ok(result.every(Number.isFinite));
    assert.ok(energy(result, 0, result.length) > 0);
    const before = all.slice();
    control(s, f.SEEK, 10);
    assert.equal(render(s, 1), 1);
    assert.equal(render(s, 1000, 0, 1), 1000);
    assert.deepEqual(all, before);
    const last = span(s, IO + 300, 16);
    assert.equal(k.parameters(word, ROOM, kinds.length, 4, ...last), 0);
    assert.equal(s.data.getFloat32(IO + 308, true), 1000);
}

/** @param {Side} s @param {Run} run */
function spatial(s, run){
    const { f } = s;
    start(s, [f.ECHO], 32);
    set(s, f.ECHO, [100, 0, 1, 1, 0]);
    input(s, 30);
    control(s, f.SEEK, 30);
    assert.equal(render(s, 16, f.FLOAT_OUT, 0, 2, 1), 16);
    const { kernel: k, layout } = createSpatial(run);
    const bytes = k.state_bytes(1, 1);
    const word = s.word + SPACE / 4;
    assert.equal(k.init(word, bytes, 1, 1), 0);
    assert.equal(k.open_voice(word, bytes, 1, 1, RATE, 1, layout.FLOAT_SAMPLES | 32, 16, 0), 0);
    // At +2 on X, hard right at half amplitude. Approach at 171.5 m/s doubles playback rate.
    s.data.setFloat32(IO, -171.5, true);
    assert.equal(k.buffer(word, bytes, 1, 1, 19, 0x40000000, 0, 0, 0, 0, 0, 0), 0);
    assert.equal(k.buffer(word, bytes, 1, 1, 20, wordAt(s, IO), 0, 0, 0, 0, 0, 0), 0);
    const src = span(s, OUT, 64);
    const dst = span(s, OUT + 80, 64);
    assert.equal(k.render(word, bytes, 1, 1, ...src, ...dst, 8, RATE, 0), 8);
    const mixed = samples(s, 16, OUT + 80);
    assert.deepEqual(mixed, Array.from({ length: 16 }, (_, i)=>i === 9 ? 0.5 : 0));
    assert.equal(wordAt(s, f.CURSOR), 14);
}

/** @param {Side} s */
function refusals(s){
    const { k, word, f, all, data } = s;
    start(s, [f.CHORUS, f.ECHO]);
    const list = span(s, LIST, 2);
    const source = span(s, PCM, 256);
    const dest = span(s, OUT, 256);
    assert.equal(k.stage_bytes(f.ECHO, -1, 2), f.BAD_RANGE);
    unchanged(s, f.BAD_RANGE, ()=>k.init(word, ROOM, RATE, 1, 32, 64,
        ...span(s, 4, 2), 2, 1));
    all[LIST + 1] = 10;
    unchanged(s, f.UNSUPPORTED, ()=>k.init(word, ROOM, RATE, 1, 32, 64, ...list, 2, 1));
    all[LIST + 1] = f.ECHO;
    unchanged(s, REJECTED, ()=>k.init(word, ROOM, RATE, 1, 24, 64, ...list, 2, 1));
    unchanged(s, INVALID, ()=>k.init(word, ROOM, RATE, 1, 32, -1, ...list, 2, 1));
    unchanged(s, f.BAD_RANGE, ()=>k.parameters(word, ROOM, 1, 4, ...span(s, ROOM - 1, 48)));
    unchanged(s, f.BAD_RANGE, ()=>k.parameters(word, ROOM, 1, 3, 0, -1, 28));
    unchanged(s, f.BAD_STATE, ()=>k.parameters(word, ROOM, 0, 4, ...dest));
    unchanged(s, f.UNSUPPORTED, ()=>k.parameters(word, ROOM, 1, 5, 0, 0, 0));
    unchanged(s, f.BAD_STATE, ()=>k.bypass(word, ROOM, 3, 1));
    unchanged(s, INVALID, ()=>k.bypass(word, ROOM, 1, 2));
    unchanged(s, INVALID, ()=>k.control(word, ROOM, f.SEEK, 64));
    unchanged(s, INVALID, ()=>k.control(word, ROOM, f.PLAY, 2));
    unchanged(s, INVALID, ()=>render(s, 1, 0, 0, Infinity, 1));
    unchanged(s, INVALID, ()=>render(s, 1, 0, 0, 1, 0));
    unchanged(s, f.BAD_RANGE, ()=>k.render(word, ROOM, ...source, ...dest, 1, f.TAIL, 0, 0));
    unchanged(s, f.BAD_RANGE, ()=>k.render(word, ROOM, ...source, ...dest, 1 << 30, 0, 0, 0));
    unchanged(s, f.BAD_RANGE, ()=>k.render(word, ROOM, ...source, ...span(s, PCM + 255, 4),
        1, 0, 0, 0));
    unchanged(s, 0, ()=>k.render(word, ROOM, ...NONE, ...NONE, 0, 0, 0, 0));
    const second = f.HEADER + k.stage_bytes(f.CHORUS, RATE, 1);
    for (const offset of [0, f.COUNT, f.FORMAT, second + f.KIND, second + f.STRIDE,
        second + f.BYPASS, second + f.PARAMS, second + f.PHASE + 4])
    {
        const old = wordAt(s, offset);
        data.setUint32(offset, -1, true);
        unchanged(s, f.BAD_STATE, ()=>render(s, 1));
        data.setUint32(offset, old, true);
    }
    start(s, [], 2, 1, 16);
    data.setInt16(PCM, 12345, true);
    assert.equal(render(s, 1), 1);
    assert.equal(data.getInt16(OUT, true), 12345);
    if (s.at < HIGH)
    {
        unchanged(s, f.BAD_RANGE, ()=>k.render(word, ROOM, PCM + s.at, 1, 4,
            ...dest, 1, 0, 0, 0));
    }
}

/** @param {Side} s */
function crossing(s){
    const { k, word, f } = s;
    start(s, [f.PARAM_EQ], 2, 1, 16);
    const window = new Uint8Array(s.all.buffer, HIGH - 16, 48).fill(0x71);
    const zero = span(s, HIGH - s.at, 12);
    assert.deepEqual(zero, [0, 1, 12]);
    assert.equal(k.parameters(word, ROOM, 1, 4, ...zero), 0);
    const view = new DataView(window.buffer, HIGH - 16, 48);
    assert.equal(view.getFloat32(16, true), 8000);
    view.setInt16(15, 16384, true);
    view.setInt16(17, -32768, true);
    const before = window.slice();
    const src = span(s, HIGH - s.at - 1, 4);
    const dst = span(s, OUT, 8);
    unchanged(s, f.NEED_FIRST, ()=>k.render(word, ROOM, src[0], src[1], 3,
        ...dst, 2, f.FLOAT_OUT, 0, 0));
    assert.equal(k.render(word, ROOM, ...src, ...dst, 2, f.FLOAT_OUT, 0, 0), 2);
    assert.deepEqual(samples(s, 2), [0.5, -1]);
    assert.deepEqual(window, before);
    s.data.setInt16(PCM, 8192, true);
    const inputSpan = span(s, PCM, 4);
    unchanged(s, f.NEED_SECOND, ()=>k.render(word, ROOM, ...inputSpan, src[0], src[1], 7,
        2, f.FLOAT_OUT, 0, 0));
    assert.deepEqual(window, before);
    assert.equal(k.render(word, ROOM, ...inputSpan, src[0], src[1], 8, 2, f.FLOAT_OUT, 0, 0), 2);
    assert.equal(view.getFloat32(15, true), 0.25);
    assert.equal(view.getFloat32(19, true), 0);
    assert.deepEqual(window.subarray(0, 15), before.subarray(0, 15));
    assert.deepEqual(window.subarray(23), before.subarray(23));
}

for (const wide of [false, true])
{
    test(`DirectSound effects over Cellar memory${wide ? 64 : 32}`, async()=>{
        assert.equal(SOURCE_SHA256, sourceDigest(PARTS.effects));
        const build = /** @type {BufferSource} */ (wide ? EFFECTS_64 : EFFECTS_32);
        const module = new WebAssembly.Module(build);
        assert.deepEqual(WebAssembly.Module.imports(module).map(i=>i.name),
            ['memory', '__memory_base', '__table_base']);
        const run = await createMemory({ memory: { hot: 128 << 20, reserve: wide ? HIGH : 0 },
            threads: 2, small: 1 << 16 });
        const low = run.place(SIZE + 65536, { name: 'effect' });
        const high = wide ? run.place(HIGH, { name: 'effect', reaching: true }) : 0;
        try
        {
            assert.equal(run.address, wide ? 'i64' : 'i32');
            const at = wide ? HIGH + low : low;
            if (wide)
            {
                assert.ok(high > 0 && high <= HIGH - 16 && at + SIZE <= high + HIGH);
                run.reach(high, HIGH - high - 16, HIGH - high + 32);
                run.reach(high, at - high, at - high + SIZE);
            }
            const guard = new Uint8Array(run.memory.buffer, low, SIZE).fill(0x71);
            const s = fixture(run, at);
            differential(s);
            media(s);
            continuity(s);
            changes(s);
            formats(s);
            modulation(s);
            playback(s);
            dynamics(s);
            filters(s);
            rooms(s);
            tails(s);
            rates(s);
            spatial(s, run);
            refusals(s);
            if (wide)
            {
                crossing(s);
                assert.ok(guard.every(value=>value === 0x71));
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
