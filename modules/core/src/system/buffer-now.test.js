/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { bufferNow, growthOf, liesIn } from './buffer-now.js';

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
    for (const view of [new Uint8Array(16), new Uint8Array(new SharedArrayBuffer(4096)),
        new Uint8Array(other.memory.buffer, 4096, 16)])
    {
        assert.equal(liesIn(view, memory), false);
    }
});

test('a memory that grew is told once, and one that did not is not', ()=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true });
    const grew = growthOf(memory);
    assert.deepEqual([grew(), grew()], [true, false]);
    memory.grow(1);
    assert.deepEqual([grew(), grew()], [true, false]);
});
