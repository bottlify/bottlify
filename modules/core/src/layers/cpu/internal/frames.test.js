/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFrames } from './frames.js';

test('a frame of the space below the RAM\'s end takes its own number while it is free', ()=>{
    const frames = createFrames(100);
    assert.deepEqual(frames.take(7), { frame: 7, given: false });
    assert.deepEqual(frames.take(8), { frame: 8, given: false });
    assert.equal(frames.free(), 98);
});

test('one past the RAM, or whose number is taken, gets the lowest free frame', ()=>{
    const frames = createFrames(40);
    frames.take(0);
    frames.take(1);
    frames.take(33);
    assert.deepEqual(frames.take(0x8000), { frame: 2, given: false });
    assert.deepEqual(frames.take(1), { frame: 3, given: false });
    for (let k = 4; k < 33; k++)
    {
        assert.equal(frames.take(-1)?.frame, k);
    }
    assert.equal(frames.take(-1)?.frame, 34, 'past a whole word and the taken 33');
    for (let k = 35; k < 40; k++)
    {
        assert.equal(frames.take(-1)?.frame, k);
    }
    assert.equal(frames.take(-1), null, 'none past the count');
    assert.equal(frames.free(), 0);
});

test('a frame given back is free again, and says it was given before', ()=>{
    const frames = createFrames(64);
    for (let k = 0; k < 64; k++)
    {
        frames.take(k);
    }
    frames.give(17);
    assert.equal(frames.given(17), false);
    assert.deepEqual(frames.take(0x4000), { frame: 17, given: true });
    assert.throws(()=>createFrames(64).give(5), /not given/, 'one never given');
});
