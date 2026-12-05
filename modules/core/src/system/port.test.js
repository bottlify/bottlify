/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPort } from './port.js';

/**
 * A memory without `copyBytes` whose reads into a new array fail the test: the
 * port's `copy` has to move the bytes through windows in place.
 *
 * @param {Uint8Array} bytes
 */
const windowsOnly = bytes=>createPort({
    readU8: at=>bytes[at], readU16: ()=>0, readU32: ()=>0,
    writeU8: (at, value)=>void (bytes[at] = value), writeU16: ()=>{}, writeU32: ()=>{},
    readBytes: ()=>assert.fail('copy read the bytes into a new array'),
    window: (at, length)=>bytes.subarray(at, at + length),
    writeBytes: (at, data)=>bytes.set(data, at),
    fillBytes: ()=>{},
});

test('copy without copyBytes moves overlapping ranges in place, either way', ()=>{
    for (const [to, from, length] of [[2, 0, 20], [0, 3, 20], [1, 0, 30], [0, 1, 30], [5, 5, 4]])
    {
        const bytes = Uint8Array.from({ length: 40 }, (_, at)=>at + 1);
        const expected = bytes.slice();
        expected.copyWithin(to, from, from + length);
        windowsOnly(bytes).copy(to, from, length);
        assert.deepEqual(bytes, expected, `copy(${to}, ${from}, ${length})`);
    }
});

test('a snapshot into a block of the caller\'s reads a 4 KiB page at a time', ()=>{
    // A memory whose bytes lie in pieces - the graphics worker's mirror, partly lent and
    // partly sent - copies a window over more than one of them before handing it out.
    const bytes = Uint8Array.from({ length: 0x4000 }, (_, at)=>at * 13);
    /** @type {[number, number][]} */
    const windows = [];
    const port = createPort({
        readU8: ()=>0, readU16: ()=>0, readU32: ()=>0,
        writeU8: ()=>{}, writeU16: ()=>{}, writeU32: ()=>{},
        readBytes: ()=>assert.fail('read into a new array'),
        window: (at, length)=>{
            windows.push([at, length]);
            return bytes.subarray(at, at + length);
        },
        writeBytes: ()=>{}, fillBytes: ()=>{},
    });
    const into = new Uint8Array(0x2400);
    assert.equal(port.snapshot(0xe00, 0x2400, into), into);
    assert.deepEqual(into, bytes.subarray(0xe00, 0x3200));
    assert.deepEqual(windows, [[0xe00, 0x200], [0x1000, 0x1000], [0x2000, 0x1000],
        [0x3000, 0x200]]);
});
