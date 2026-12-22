/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchNumbers, valueAt, valueBytes } from './values.js';

test('a value comes back as JSON would keep it, its numbers exact past 32 bits', ()=>{
    const value = { labels: [[0x140001000, 0], [-1, 2 ** 52 - 1]], cut: [], top: -0.5,
        name: 'clé', empty: '', nested: [{ a: null, b: true, c: false }, 'x', 1.25], none: [] };
    assert.deepEqual(valueAt(valueBytes(value), 0), value);
    assert.deepEqual(valueAt(valueBytes([1, -2, 2 ** 40]), 0), [1, -2, 2 ** 40]);
    assert.ok(Object.is(valueAt(valueBytes(-0), 0), -0), '-0 kept');
    // A field JSON leaves out is left out.
    assert.deepEqual(valueAt(valueBytes({ a: 1, b: undefined }), 0), { a: 1 });
});

test('bytes that are no value throw, never read on past them', ()=>{
    const bytes = valueBytes([1, 2, 3]);
    assert.throws(()=>valueAt(new Uint8Array([5, 0xff, 0xff, 0x7f]), 0), RangeError);
    assert.throws(()=>valueAt(new Uint8Array([42]), 0), /unknown tag/);
    assert.throws(()=>valueAt(valueBytes(1.25).subarray(0, -1), 0), RangeError);
    assert.throws(()=>valueAt(valueBytes('clé').subarray(0, -1), 0), RangeError);
    assert.throws(()=>valueBytes(()=>{}), TypeError);
    assert.deepEqual(valueAt(bytes, 0), [1, 2, 3]);
});

test('a value written over an earlier one\'s bytes is its own alone, and one too long has a new'
    + ' buffer', ()=>{
    const long = valueBytes({ a: [1, 2, 3], b: 'text' });
    const short = valueBytes({ a: [4] }, long);
    assert.equal(short.buffer, long.buffer);
    assert.deepEqual([...short], [...valueBytes({ a: [4] })]);
    // The buffer's room is what counts, not the last value's length.
    const again = valueBytes({ a: [1, 2, 3], b: 'text' }, short);
    assert.equal(again.buffer, long.buffer);
    assert.deepEqual(valueAt(again, 0), { a: [1, 2, 3], b: 'text' });
    const longer = valueBytes({ a: [1, 2, 3], b: 'a longer text' }, again);
    assert.notEqual(longer.buffer, long.buffer);
    assert.deepEqual(valueAt(longer, 0), { a: [1, 2, 3], b: 'a longer text' });
});

test('numeric lists match in place through the last target and wide base', ()=>{
    const targets = [[123, [1, 2]], [456, []]];
    const bases = [[5, 0x140001000], [6, 2 ** 52]];
    const lists = [[1025], targets, undefined, bases];
    const bytes = valueBytes(lists);
    const entry = new Uint8Array(bytes.length + 20);
    entry.set(bytes, 7);
    assert.equal(matchNumbers(entry, 7, lists), 7 + bytes.length);
    assert.equal(matchNumbers(bytes.subarray(0, -1), 0, lists), -1);
    assert.equal(matchNumbers(bytes, 0, [[1025], targets, [], bases]), -1);
    targets[0][1] = [2, 1];
    assert.equal(matchNumbers(bytes, 0, lists), -1);
    targets[0][1] = [1, 2];
    bases[0][1] = 0x40001000;
    assert.equal(matchNumbers(bytes, 0, lists), -1);
});
