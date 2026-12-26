/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { jitNames } from './jit-names.mjs';

/** A code's record as perf's format has it. @param {number} ns @param {number} place
 * @param {number} size @param {string} name @param {number} [kind] */
const record = (ns, place, size, name, kind = 0)=>{
    const bytes = Buffer.alloc(56 + name.length + 1 + size);
    bytes.writeUInt32LE(kind, 0);
    bytes.writeUInt32LE(bytes.length, 4);
    bytes.writeBigUInt64LE(BigInt(ns), 8);
    bytes.writeBigUInt64LE(BigInt(place), 32);
    bytes.writeBigUInt64LE(BigInt(size), 40);
    bytes.write(name, 56);
    return bytes;
};

test('an address is the code that lay there at the time asked', ()=>{
    const head = Buffer.alloc(40);
    head.writeUInt32LE(40, 8);
    const nameOf = jitNames(Buffer.concat([head, record(100, 0x10ff0, 64, 'JSC-DFG: first#A'),
        record(150, 0x20000, 16, 'not a code', 3), record(200, 0x11000, 16, 'JSC-FTL: second#B')]));

    assert.equal(nameOf(0x10ff0, 100), 'DFG: first#A');
    assert.equal(nameOf(0x11004, 199), 'DFG: first#A', 'over the end of a page');
    assert.equal(nameOf(0x11004, 200), 'FTL: second#B', 'laid over it later');
    assert.equal(nameOf(0x11020, 300), 'DFG: first#A');
    assert.equal(nameOf(0x11030, 300), null, 'past its end');
    assert.equal(nameOf(0x10ff0, 99), null, 'before it was made');
    assert.equal(nameOf(0x20000, 300), null);
});
