/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uploadable } from './uploadable.js';

test('a resizable or shared buffer\'s view goes as a plain copy, as a browser queue wants', ()=>{
    const resizable = new /** @type {any} */ (ArrayBuffer)(16, { maxByteLength: 64 });
    new Uint8Array(resizable).set([1, 2, 3, 4, 5, 6, 7, 8], 4);
    const fromResizable = uploadable(new Uint16Array(resizable, 4, 4));
    assert.equal(/** @type {any} */ (fromResizable.buffer).resizable, false);
    assert.ok(fromResizable instanceof Uint16Array);
    assert.deepEqual([...new Uint8Array(fromResizable.buffer)], [1, 2, 3, 4, 5, 6, 7, 8]);

    const shared = new SharedArrayBuffer(8);
    new Uint8Array(shared).set([9, 8, 7]);
    const fromShared = uploadable(new Uint8Array(shared, 0, 3));
    assert.ok(!(fromShared.buffer instanceof SharedArrayBuffer));
    assert.deepEqual([...fromShared], [9, 8, 7]);
});

test('a plain view goes as it is', ()=>{
    const view = new Float32Array([1, 2]);
    assert.equal(uploadable(view), view);
});
