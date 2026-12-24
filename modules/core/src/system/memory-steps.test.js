/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { growInSteps } from './memory-steps.js';

const MB = 1 << 20;
/** @param {number} bytes */
const pages = bytes=>bytes / 65536;
/** A shared memory of 1 MB, `most` at the most. @param {number} most */
const memoryOf = most=>new WebAssembly.Memory({ initial: pages(MB), maximum: pages(most),
    shared: true });

test('a memory taken a page at a time has few lengths, each a multiple of the step', ()=>{
    const memory = memoryOf(64 * MB);
    growInSteps(memory, 16 * MB, 40 * MB);
    const lengths = new Set();
    for (let taken = MB; taken < 40 * MB; taken += 65536)
    {
        if (memory.buffer.byteLength < taken + 65536)
        {
            const before = pages(memory.buffer.byteLength);
            assert.equal(memory.grow(1), before, 'what it was, as a grow answers');
        }
        lengths.add(memory.buffer.byteLength / MB);
    }
    assert.deepEqual([...lengths], [16, 32, 40]);
});

test('past what it is rounded to it grows by what is asked, and refuses what is past its maximum',
    ()=>{
        const memory = memoryOf(44 * MB);
        growInSteps(memory, 16 * MB, 32 * MB);
        memory.grow(pages(32 * MB));
        assert.equal(memory.buffer.byteLength, 33 * MB);
        assert.throws(()=>memory.grow(pages(12 * MB)), RangeError);
        assert.equal(memory.buffer.byteLength, 33 * MB);
        memory.grow(0);
        assert.equal(memory.buffer.byteLength, 33 * MB, 'none asked, none made');
    });

test('where the rounding has no room, what was asked is made', ()=>{
    const memory = memoryOf(20 * MB);
    growInSteps(memory, 16 * MB, 64 * MB);
    memory.grow(pages(16 * MB));
    assert.equal(memory.buffer.byteLength, 17 * MB);
});
