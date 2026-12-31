/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHeapAllocator } from './heap.js';
import { guestHeld } from './guest-held.js';

const F = 0x10000;

test('the pages of the program\'s memory by whose they are: a reservation holds its commits alone,'
    + ' and what no block names is slack', ()=>{
    const base = 0x100000;
    const heap = createHeapAllocator({ base, size: 64 * F });
    const views = Symbol('views');
    const reserved = heap.allocate(16 * F, { owner: views, reserving: true, alignment: F });
    const large = heap.allocate(4 * F, { owner: 0x5000, alignment: F });
    const small = heap.allocate(256, { owner: null });
    const backed = new Set([1, 2, 3, reserved / F, reserved / F + 1,
        ...[0, 1, 2, 3].map(k=>large / F + k), Math.floor(small / F), 79]);
    const held = guestHeld({ reserve: F, cells: null,
        regions: [{ name: 'game.exe', base: F, size: 3 * F, kind: 'image' },
            { name: 'heap', base, size: 64 * F, kind: 'arena' },
            { name: 'alias', base: F, size: 3 * F, kind: 'reserved' }],
        blockAbove: address=>heap.blockAbove(address),
        inMemory: (from, to)=>[...backed].reduce((sum, frame)=>sum
            + Math.max(0, Math.min(to, (frame + 1) * F) - Math.max(from, frame * F)), 0) });
    assert.deepEqual(held.kinds,
        { image: 3 * F, views: 2 * F, heaps: 4 * F, 'the engine': 256 });
    assert.equal(held.bytes, backed.size * F);
    assert.equal(held.slack, 2 * F - 256);
    assert.deepEqual([held.asked, held.reserve, held.cells], [4 * F, F, null]);
    assert.deepEqual(held.areas.map(({ what, at, held: bytes })=>[what, at, bytes]).slice(0, 3),
        [['heaps', large, 4 * F], ['game.exe', F, 3 * F], ['views', reserved, 2 * F]]);
    assert.equal(held.areas.find(({ what })=>what === 'views')?.bytes, 16 * F, 'as reserved');
});
