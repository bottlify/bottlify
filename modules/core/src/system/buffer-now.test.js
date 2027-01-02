/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { bufferNow, growthOf, liesIn, partOf } from './buffer-now.js';

test('a view lies in its memory, whichever of the memory\'s buffers it was made over', async()=>{
    const { memory } = await createMemory({ memory: { hot: 4 << 20 } });
    const before = new Uint8Array(memory.buffer, 4096, 16);
    const now = bufferNow(memory);
    assert.notEqual(now, before.buffer, 'the memory asked: another object of it');
    const after = new Uint8Array(now, 4096, 16);
    bufferNow(memory);
    assert.ok(liesIn(before, memory) && liesIn(after, memory));
    assert.ok(liesIn(before, now) && liesIn(after, before.buffer));
    const other = await createMemory({ memory: { hot: 4 << 20 } });
    const strangers = [new Uint8Array(16), new Uint8Array(new SharedArrayBuffer(4096)),
        new Uint8Array(other.memory.buffer, 4096, 16)];
    for (const view of strangers)
    {
        assert.equal(liesIn(view, memory), false);
    }
    const ours = partOf(memory);
    // Each twice over, as a caller's views come one among another.
    for (const view of [before, ...strangers, after, before, ...strangers, after])
    {
        assert.equal(ours(view), !strangers.includes(view));
    }
    assert.equal(ours(/** @type {any} */ ({ buffer: undefined })), false);
});

test('a memory that grew is told once, and one that did not is not', ()=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true });
    const grew = growthOf(memory);
    assert.deepEqual([grew(), grew()], [true, false]);
    memory.grow(1);
    assert.deepEqual([grew(), grew()], [true, false]);
});

test('growth on the same buffer invalidates fixed-length RAM views once', t=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true });
    const handle = /** @type {any} */ (memory);
    if (!handle.toResizableBuffer)
    {
        t.skip('no growth-tracking buffers');
        return;
    }
    const buffer = handle.toResizableBuffer();
    const fixed = new Uint8Array(buffer, 0, buffer.byteLength);
    const grew = growthOf(memory);
    assert.deepEqual([grew(), grew()], [true, false]);
    memory.grow(1);
    assert.equal(memory.buffer, buffer);
    assert.equal(fixed.length, 65536);
    assert.equal(buffer.byteLength, 131072);
    assert.deepEqual([grew(), grew()], [true, false]);
});
