/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { handPictures } from './pictures.js';
import { SHOWN_BYTES } from './shown.js';

test('a picture seen through the buffer the memory had before it grew is the one held, and one of'
    + ' other bytes is refused', async()=>{
    const run = await createMemory({ memory: { hot: 64 << 20 } });
    const at = run.place(256);
    const before = run.memory.buffer;
    run.memory.grow(16);
    assert.notEqual(run.memory.buffer, before);
    const shown = run.place(SHOWN_BYTES);
    let released = 0;
    const pictures = handPictures(run.memory, shown, ()=>({
        bytes: new Uint8Array(run.memory.buffer, at, 256), release(){
            released++;
        } }), assert.fail);
    /** @type {number[]} */
    const told = [];
    const tell = (/** @type {number} */ serial)=>told.push(serial) > 0;
    assert.ok(pictures.bytes(256));
    pictures.send(new Uint8Array(before, at, 256), tell);
    assert.deepEqual([told, released], [[1], 0]);
    assert.ok(pictures.bytes(256));
    assert.throws(()=>pictures.send(new Uint8Array(before, at + 8, 128), tell), /its held pixels/);
    const other = new SharedArrayBuffer(at + 256);
    assert.throws(()=>pictures.send(new Uint8Array(other, at, 256), tell), /its held pixels/);
});
