/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgain } from './again.js';

const BLOCK = 1 << 20;

test('a block brought back is told by what else was read since the last read of it', ()=>{
    const again = createAgain(400);
    /** @param {number} from @param {number} to @param {boolean} [cold] */
    const readAll = (from, to, cold = true)=>{
        for (let index = from; index < to; index++)
        {
            again.read(index, BLOCK, cold);
        }
    };
    readAll(0, 40);
    assert.equal(again.figures().bytes, 0, 'the first time is no other\'s fault');
    // 40 MiB round and round: 64 kept have them all, 32 none.
    readAll(0, 40);
    assert.deepEqual(again.figures(), { blocks: 40, bytes: 40 * BLOCK, within32: 0,
        within64: 40 * BLOCK, within128: 40 * BLOCK, within256: 40 * BLOCK });
    // One in memory is counted read, and brought nothing back.
    readAll(0, 40, false);
    assert.equal(again.figures().blocks, 40);
    // Read to its end and at once again, whatever was kept.
    again.read(39, BLOCK, true);
    assert.equal(again.figures().within32, BLOCK);
    // 300 others since: more than any.
    readAll(100, 400);
    again.read(0, BLOCK, true);
    const { bytes, within256 } = again.figures();
    assert.equal(bytes - within256, BLOCK);
});

test('a read that goes on in its block is known without a look', ()=>{
    const again = createAgain(4);
    assert.equal(again.goesOn(2), false);
    again.read(2, BLOCK, false);
    assert.deepEqual([again.goesOn(2), again.goesOn(3)], [true, false]);
    again.ended();
    assert.equal(again.goesOn(2), false, 'let go of at its end, it is brought back');
});
