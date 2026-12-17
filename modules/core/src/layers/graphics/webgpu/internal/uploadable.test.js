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

test('a view of fixed-length shared memory - the guest\'s - goes to the queue as it is', ()=>{
    const guest = new Uint8Array(new SharedArrayBuffer(64));
    const view = guest.subarray(16, 20);
    assert.equal(uploadable(view), view);
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
    const words = new Uint32Array(memory.buffer, 0, 4);
    assert.equal(uploadable(words), words);
});

test('a growable buffer\'s bytes cross through one buffer that every upload reuses', ()=>{
    const growing = new Uint8Array(new /** @type {any} */ (SharedArrayBuffer)(64,
        { maxByteLength: 4096 }));
    growing.set([9, 8, 7, 6], 16);
    const first = uploadable(growing.subarray(16, 20));
    assert.ok(!(first.buffer instanceof SharedArrayBuffer));
    assert.deepEqual([...first], [9, 8, 7, 6]);
    growing.set([1, 2], 32);
    const second = uploadable(growing.subarray(32, 34));
    assert.equal(second.buffer, first.buffer, 'no array of its own per upload');
    assert.deepEqual([...second], [1, 2]);
    const words = uploadable(new Uint32Array(growing.buffer, 0, 4));
    assert.equal(words.constructor, Uint32Array);
    assert.equal(words.length, 4);
});

test('a resizable buffer keeps a DataView offset and length through growth and shrink', ()=>{
    const memory = new /** @type {any} */ (ArrayBuffer)(64, { maxByteLength: 256 });
    for (const size of [64, 256, 24])
    {
        memory.resize(size);
        const source = new DataView(memory, 5, 4);
        source.setUint32(0, 0x12345678);
        const view = uploadable(source);
        assert.equal(view.byteLength, 4);
        assert.equal(view.getUint32(0), 0x12345678);
        assert.equal(/** @type {any} */ (view.buffer).resizable, false);
        assert.notEqual(view.buffer, memory);
    }
});
