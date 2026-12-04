/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uploadable } from './uploadable.js';

test('a plain view goes to the queue as it is', ()=>{
    const view = new Uint8Array([1, 2, 3]);
    assert.equal(uploadable(view), view);
});

test('the guest\'s bytes cross through one buffer that every upload reuses', ()=>{
    const guest = new Uint8Array(new SharedArrayBuffer(64));
    guest.set([9, 8, 7, 6], 16);
    const first = uploadable(guest.subarray(16, 20));
    assert.ok(!(first.buffer instanceof SharedArrayBuffer));
    assert.deepEqual([...first], [9, 8, 7, 6]);
    guest.set([1, 2], 32);
    const second = uploadable(guest.subarray(32, 34));
    assert.equal(second.buffer, first.buffer, 'no array of its own per upload');
    assert.deepEqual([...second], [1, 2]);
    const words = uploadable(new Uint32Array(guest.buffer, 0, 4));
    assert.equal(words.constructor, Uint32Array);
    assert.equal(words.length, 4);
});
