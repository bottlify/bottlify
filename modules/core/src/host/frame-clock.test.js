/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';

import { SLOTS, createFrameClock, openFrameClock } from './frame-clock.js';

const run = await createMemory({ memory: { hot: 4 << 20 } });

test('the clock lies in the run\'s memory, and a reader of it sees every frame ticked', ()=>{
    const clock = createFrameClock(run);
    const { memory } = clock;
    // A store through the run's memory is seen in the clock's range: one memory.
    const bytes = new Uint8Array(run.memory.buffer);
    const was = bytes[memory.byteOffset];
    bytes[memory.byteOffset] = was ^ 0xff;
    assert.equal(memory[0], was ^ 0xff, 'the clock\'s range is the run\'s');
    bytes[memory.byteOffset] = was;
    const reader = openFrameClock(memory);
    /** @type {number[]} */
    const times = [7];
    assert.equal(reader.read(0, times), 0);
    assert.deepEqual(times, [], 'the caller\'s array, emptied');
    clock.tick(10);
    clock.tick(26.5);
    clock.tick(43);
    assert.equal(reader.read(0, times), 3);
    assert.deepEqual(times, [10, 26.5, 43]);
    assert.equal(reader.read(2, times), 3);
    assert.deepEqual(times, [43], 'only the frames after a count read before');
});

test('past the ring the newest frames are kept, the count goes on', ()=>{
    const clock = createFrameClock(run);
    for (let n = 0; n < SLOTS + 5; n++)
    {
        clock.tick(n);
    }
    /** @type {number[]} */
    const times = [];
    assert.equal(openFrameClock(clock.memory).read(0, times), SLOTS + 5);
    assert.equal(times.length, SLOTS - 1, 'the slot being written next is not read');
    assert.equal(times[0], 6);
    assert.equal(times.at(-1), SLOTS + 4);
});
