/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { outlineMetrics } from './outline-metrics.js';
import { writeTextMetrics } from './structs.js';

const AT = 0x100;
/** Arial, 32 pixels to the em. */
const METRICS = { height: 36, ascent: 29, descent: 7, internalLeading: 4, externalLeading: 1,
    aveCharWidth: 14, maxCharWidth: 60, weight: 700, digitizedAspectX: 96, digitizedAspectY: 96,
    firstChar: 0x20, lastChar: 0xff, defaultChar: 0x1f, breakChar: 0x20, italic: 1,
    underlined: 0, struckOut: 0, pitchAndFamily: 0x23, charSet: 0 };
const FACE = { metrics: METRICS, family: 'Arial', fixed: false, roman: false };
/** sizeof(OUTLINETEXTMETRIC) and where its dwords past the PANOSE begin, by the header. */
const LAYOUTS = /** @type {const} */ ([
    { pointerSize: 4, form: 'A', size: 212, dwords: 72, names: 196 },
    { pointerSize: 4, form: 'W', size: 216, dwords: 76, names: 200 },
    { pointerSize: 8, form: 'A', size: 232, dwords: 72, names: 200 },
    { pointerSize: 8, form: 'W', size: 232, dwords: 76, names: 200 },
]);
const NAMES = ['Arial', 'Arial Bold Italic', 'Bold Italic', 'Bottlify: Arial Bold Italic'];

for (const { pointerSize, form, size, dwords, names } of LAYOUTS)
{
    /** @param {number} room */
    const answer = room=>{
        const bytes = new Uint8Array(0x1000).fill(0xaa);
        const guest = guestOver(bytes, pointerSize);
        const text = guest[form];
        const wrote = outlineMetrics(guest, AT, room, FACE, text);
        return { bytes, guest, text, wrote,
            offsets: NAMES.map((_, index)=>guest.ptr(AT + names + index * pointerSize)) };
    };
    const whole = size + NAMES.reduce((sum, name)=>sum + name.length + 1, 0)
        * (form === 'W' ? 2 : 1);
    const named = `GetOutlineTextMetrics${form}, ${pointerSize * 8}-bit`;

    test(`${named}: the structure, its names after it by their offsets`, ()=>{
        const { bytes, guest, text, wrote, offsets } = answer(whole);
        assert.equal(outlineMetrics(guest, 0, 0, FACE, text), whole, 'the size, with no buffer');
        assert.equal(wrote, whole);
        assert.equal(guest.u32(AT), whole, 'otmSize');
        writeTextMetrics(guest, 0x800, METRICS, text);
        const tm = dwords - 12 - 4;
        assert.deepEqual(bytes.slice(AT + 4, AT + 4 + tm), bytes.slice(0x800, 0x800 + tm),
            'GetTextMetrics\' own');
        assert.deepEqual([...bytes.subarray(AT + 4 + tm + 1, AT + 4 + tm + 11)],
            [2, 11, 8, 4, 2, 2, 2, 2, 2, 4], 'PANOSE, after the filler');
        const fields = Array.from({ length: 31 }, (_, index)=>guest.i32(AT + dwords + index * 4));
        assert.deepEqual(fields, [0x21, 0, 2048, 431, -120, 2048, 29, -7, 1, 23, 17,
            -11, 29, 60, -7, 29, -7, 1, 9, 21, 19, 0, 2, 21, 19, 0, 11, 2, 8, 2, -3]);
        assert.deepEqual(offsets.map(offset=>text.read(AT + offset)), NAMES);
        assert.equal(offsets[0], size);
        assert.equal(bytes[AT + whole], 0xaa, 'nothing past it');
    });

    test(`${named}: a smaller buffer is filled to its end, a name with no room null`, ()=>{
        const bare = answer(size);
        assert.equal(bare.wrote, size);
        assert.equal(bare.guest.u32(AT), size, 'otmSize');
        assert.deepEqual(bare.offsets, [0, 0, 0, 0]);
        assert.equal(bare.bytes[AT + size], 0xaa);

        const short = answer(size - pointerSize);
        assert.equal(short.wrote, size - pointerSize);
        assert.deepEqual(short.offsets.slice(0, 3), [0, 0, 0]);
        assert.ok(short.bytes.subarray(AT + size - pointerSize, AT + size)
            .every(byte=>byte === 0xaa), 'the last name\'s own place left');
        assert.equal(answer(size / 2).wrote, size / 2);
    });
}
