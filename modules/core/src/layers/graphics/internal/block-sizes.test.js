/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBlockSizes } from './block-sizes.js';

test('a block\'s bytes are told once, as it is let go of, whatever its address held before', ()=>{
    const sizes = createBlockSizes();
    /** What a map would say. @type {Map<number, number>} */
    const model = new Map();
    let seed = 7;
    const random = (/** @type {number} */ most)=>
        (seed = Math.imul(seed, 1103515245) + 12345 >>> 0) % most;
    for (let step = 0; step < 20000; step++)
    {
        const address = 0x80000000 + random(500) * 4096;
        if (random(2))
        {
            const bytes = random(5) * 1000;
            sizes.set(address, bytes);
            model.set(address, bytes);
        }
        else
        {
            assert.equal(sizes.take(address), model.get(address) ?? 0);
            model.delete(address);
        }
    }
    for (const [address, bytes] of model)
    {
        assert.equal(sizes.take(address), bytes);
    }
});

test('the places of blocks let go of are few, however many addresses there were', ()=>{
    const sizes = createBlockSizes();
    sizes.set(16, 4);
    for (let address = 4096; address < 4096 * 100000; address += 4096)
    {
        sizes.set(address, 4096);
        assert.equal(sizes.take(address), 4096);
        assert.ok(sizes.places <= 80, `${sizes.places} places`);
    }
    assert.equal(sizes.take(16), 4, 'the one still there is known');
});
