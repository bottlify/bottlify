/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listBytes, valueAt, valueBytes } from './values.js';

test('a value comes back as JSON would keep it, its numbers exact past 32 bits', ()=>{
    const value = { labels: [[0x140001000, 0], [-1, 2 ** 52 - 1]], cut: [], top: -0.5,
        name: 'clé', empty: '', nested: [{ a: null, b: true, c: false }, 'x', 1.25], none: [] };
    assert.deepEqual(valueAt(valueBytes(value), 0), value);
    // Twice: the second reads the texts the first decoded.
    assert.deepEqual(valueAt(valueBytes(value), 0), value);
    assert.deepEqual(valueAt(listBytes([1, -2, 2 ** 40]), 0), [1, -2, 2 ** 40]);
    assert.ok(Object.is(valueAt(valueBytes(-0), 0), -0), '-0 kept');
    // A field JSON leaves out is left out.
    assert.deepEqual(valueAt(valueBytes({ a: 1, b: undefined }), 0), { a: 1 });
});

test('bytes that are no value throw, never read on past them', ()=>{
    const bytes = valueBytes([1, 2, 3]);
    assert.throws(()=>valueAt(new Uint8Array([5, 0xff, 0xff, 0x7f]), 0), RangeError);
    assert.throws(()=>valueAt(new Uint8Array([42]), 0), /unknown tag/);
    assert.throws(()=>valueBytes(()=>{}), TypeError);
    assert.deepEqual(valueAt(bytes, 0), [1, 2, 3]);
});
