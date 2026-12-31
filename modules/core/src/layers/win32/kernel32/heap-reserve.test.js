/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHeapAllocator } from './heap.js';
import { heapWorld } from './heap-world.fixture.js';

const F = 0x10000;

test('which kept frames a heap used again, how many had been kept since, and which went', ()=>{
    const heap = createHeapAllocator({ base: F, size: 512 * F, keep: 40, back: ()=>true,
        unback: ()=>{}, clean: ()=>true });
    const own = { owner: 0x5000, alignment: F };
    /** @param {number} frames */
    const take = frames=>/** @type {number} */ (heap.allocate(frames * F, own));
    const [first, second, last] = [take(1), take(20), take(30)];
    take(1);
    heap.free(first);
    heap.free(second);
    assert.equal(heap.reserve().kept, 21);
    assert.equal(take(1), first);
    heap.free(last); // 50 kept: past the bound the oldest ten go
    const said = heap.reserve();
    assert.deepEqual([said.now, said.most, said.kept, said.used, said.givenBack, said.givenWay],
        [40, 50, 51, 1, 10, 0]);
    assert.equal(said.usedByDepth, 'to 16 0; to 32 1; to 64 0; to 128 0; to 256 0; more 0');
    heap.allocate(100 * F, { owner: Symbol('view'), alignment: F });
    assert.equal(heap.reserve().givenWay, 0, 'it lies past them');
    // As long as the second was, whose last ten frames are kept still.
    assert.equal(heap.allocate(20 * F, { owner: Symbol('view'), alignment: F }), second);
    assert.equal(heap.reserve().givenWay, 10);
});

test('what lies in the slabs of the small blocks: the program\'s, the caches\', the free', ()=>{
    const { small, heap } = heapWorld(false, 8);
    const hcb = small.createHeap();
    small.placement();
    const cells = Array.from({ length: 1500 }, ()=>heap.allocate(24, hcb));
    const full = small.cells();
    assert.equal(full.live, 1500 * 24);
    // 682 cells of 24 bytes to a slab, all but its last 16 bytes.
    assert.deepEqual([full.slabs, full.live + full.cached + full.free], [3, 3 * 682 * 24]);
    assert.equal(full.bytes, full.slabs * 16384);
    cells.slice(0, 1400).forEach(cell=>heap.free(cell));
    const left = small.cells();
    assert.equal(left.live, 100 * 24);
    assert.ok(left.slabs <= full.slabs && left.live + left.cached + left.free <= left.bytes);
});
