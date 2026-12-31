/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHeapHanded } from './heap-handed.js';
import { CACHE, CONTROL } from './guest-heap.js';
import { heapWorld } from './heap-world.fixture.js';

test('why the guest handed a heap call over, by its words as they are, and how long it took', ()=>{
    const { small, heap, guest } = heapWorld(true, 8);
    const hcb = small.createHeap();
    const { classMap } = /** @type {import('./guest-heap.js').Placement} */ (small.placement());
    const handed = createHeapHanded();
    /** @param {0 | 1} call @param {number} value @param {number} [flags] @param {number} [of] */
    const note = (call, value, flags = 0, of = hcb)=>handed.note(call,
        small.whyHanded(call === 1, of, flags, value), small.handedBytes(), 2);
    const [cls] = guest.readBytes(classMap + 3, 1);
    const count = hcb + CONTROL.CLASSES + (cls << CONTROL.CLASS_SHIFT);
    note(0, 24);
    note(0, 24, 0x100);
    note(0, 5000);
    const cell = heap.allocate(24, hcb);
    const block = heap.allocate(70000, hcb);
    note(0, 24);
    note(1, block);
    note(1, 8);
    note(1, cell, 0x100);
    guest.writeU32(count, CACHE);
    note(1, cell);
    guest.writeU32(hcb + CONTROL.LOCK, 1);
    note(1, cell);
    note(0, 24, 0, hcb + 8);
    handed.given(0x40000, 5);
    handed.given(0x50000, 1);
    /** @param {string[]} kinds */
    const once = (...kinds)=>kinds.map(kind=>`${kind} 1 in 2 ms, 2.0 at most`).join('; ');
    assert.deepEqual(handed.diagnostics(), {
        alloc: once('to 16 KB', 'cache empty or full', 'flags', 'no such block', 'raced'),
        free: once('to 1 MB', 'lock taken', 'cache empty or full', 'no such block', 'raced'),
        'frames given back': 'to 1 MB 2 in 6 ms, 5.0 at most',
    });
});
