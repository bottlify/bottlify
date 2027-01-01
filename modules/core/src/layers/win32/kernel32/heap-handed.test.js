/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CALL, countedCall, createHeapHanded } from './heap-handed.js';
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

test('a call of the C runtime\'s, and a block made another size, each by its own reason', ()=>{
    const { small, heap } = heapWorld(true, 8);
    const hcb = small.createHeap();
    small.placement();
    const handed = createHeapHanded();
    /** @type {number[][]} */
    const answered = [];
    const handler = (/** @type {number[]} */ args)=>{
        answered.push(args);
        return 7;
    };
    const malloc = countedCall(handler, CALL.MALLOC,
        ([bytes])=>small.whyHanded(false, hcb, 0, bytes), small, handed);
    const realloc = countedCall(handler, CALL.REALLOC,
        ([block, bytes])=>small.whyResized(hcb, block, bytes), small, handed);
    assert.equal(malloc([20000]), 7);
    malloc([24]);
    const cell = heap.allocate(24, hcb);
    const block = heap.allocate(70000, hcb);
    realloc([cell, 40]);
    realloc([cell, 24]);
    realloc([cell, 9000]);
    realloc([block, 100]);
    realloc([0, 24]);
    realloc([cell, 0]);
    realloc([8, 24]);
    assert.deepEqual(answered.slice(0, 2), [[20000], [24]], 'the call goes on as it was made');
    const said = handed.diagnostics();
    /** The kinds of a line and how many. @param {string} line */
    const kinds = line=>line.split('; ').map(kind=>kind.replace(/ in .*/, '')).sort();
    assert.deepEqual(kinds(said.malloc), ['cache empty or full 1', 'to 64 KB 1']);
    assert.deepEqual(kinds(said['realloc of C']), ['no such block 1', 'past its cell 1', 'raced 3',
        'to 1 MB 1', 'to 16 KB 1']);
});
