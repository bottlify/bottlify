/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExpander, expandedName, readHeader } from './expand.js';

/** @param {number} length @param {number} lastCharacter @param {number[]} body */
const compressed = (length, lastCharacter, body)=>Uint8Array.from([
    0x53, 0x5a, 0x44, 0x44, 0x88, 0xf0, 0x27, 0x33, 0x41, lastCharacter,
    length & 0xff, length >>> 8 & 0xff, length >>> 16 & 0xff, length >>> 24 & 0xff,
    ...body,
]);

/** What `bytes` expand to, pushed `step` at a time. @param {Uint8Array} bytes @param {number} [step] */
const expand = (bytes, step = bytes.length)=>{
    /** @type {number[]} */
    const out = [];
    const expander = createExpander(piece=>piece.forEach(byte=>out.push(byte)));
    for (let at = 0; at < bytes.length; at += step)
    {
        expander.push(bytes.subarray(at, at + step));
    }
    assert.equal(expander.end(), out.length);
    return Uint8Array.from(out);
};

test('a compressed file expands through a ring that overlaps its own output', ()=>{
    // Two literals, then a reference back to them eight bytes long: the copy
    // reads bytes it is writing, which is how a repeated pair is encoded.
    const bytes = compressed(10, 'l'.charCodeAt(0), [
        0b00000011, 0x61, 0x62, 0xf0, 0xf5,
    ]);
    assert.equal(new TextDecoder().decode(expand(bytes)), 'ababababab');
    assert.deepEqual(readHeader(bytes), { lastCharacter: 0x6c, length: 10 });
    assert.equal(expandedName('SETUP.DL_', readHeader(bytes)), 'SETUP.DLl');
});

test('the ring starts full of spaces, and the header length bounds the output', ()=>{
    // A reference into the untouched ring is spaces; a control byte with more
    // items than the length allows stops at the length.
    const bytes = compressed(3, 0, [0b00000000, 0x00, 0x00, 0x00, 0x00]);
    assert.equal(new TextDecoder().decode(expand(bytes)), '   ');
    assert.equal(expandedName('a.b_', readHeader(bytes)), 'a.b_', 'no last character known');
});

test('a file with no header is its own expansion', ()=>{
    const plain = Uint8Array.from([0x4d, 0x5a, 0x90, 0x00]);
    assert.deepEqual(expand(plain), plain);
    assert.equal(readHeader(plain), null);
    assert.equal(expandedName('x.ex_', null), 'x.ex_');
});

test('a compressed file fed a byte at a time expands as it does whole, in pieces', ()=>{
    // LZCopy and VerInstallFile expand a file as the volume hands it: a
    // reference split between two pieces is the same reference.
    const data = Uint8Array.from({ length: (1 << 20) + 37 }, (_, at)=>(at * 31 >>> 3) & 0xff);
    const body = [0b11111110, 0x00, 0x00, 0x61, 0x62, 0x63, 0x64, 0x65, 0x66, 0x67];
    for (let at = 0; at < data.length; at += 8)
    {
        body.push(0xff, ...data.subarray(at, at + 8));
    }
    const length = 3 + 7 + data.length;
    const bytes = compressed(length, 0, body);
    const whole = expand(bytes);
    /** @type {Uint8Array[]} */
    const pieces = [];
    const expander = createExpander(piece=>pieces.push(piece.slice()));
    for (let at = 0; at < bytes.length; at += at < 64 ? 1 : 4093)
    {
        expander.push(bytes.subarray(at, at < 64 ? at + 1 : at + 4093));
    }
    assert.equal(expander.end(), length);
    assert.ok(pieces.every(piece=>piece.length <= 0x10000), 'handed on a piece at a time');
    const joined = new Uint8Array(length);
    pieces.reduce((at, piece)=>(joined.set(piece, at), at + piece.length), 0);
    assert.deepEqual(joined, whole);
    assert.deepEqual(joined.subarray(10), data);
    const plain = createExpander(piece=>pieces.push(piece));
    plain.push(Uint8Array.of(1, 2, 3));
    assert.equal(plain.end(), 3, 'a file shorter than a header is itself');
});
