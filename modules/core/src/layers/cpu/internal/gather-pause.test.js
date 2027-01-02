/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGatherPause } from './gather-pause.js';

/** How long after `now` it is first due, looked at each 100 ms.
 * @param {ReturnType<typeof createGatherPause>} gather @param {number} now */
const dueAfter = (gather, now)=>{
    for (let ms = 0; ms <= 100_000; ms += 100)
    {
        if (gather.due(now + ms))
        {
            return ms;
        }
    }
    return Infinity;
};

test('a run that leaves again and again is asked later each time, and always asked', ()=>{
    const gather = createGatherPause();
    const waited = [];
    let now = 0;
    for (let round = 0; round < 12; round++)
    {
        gather.left(now);
        const ms = dueAfter(gather, now);
        waited.push(ms / 1000);
        now += ms;
        gather.whole(now);
        now += 50;
    }
    assert.deepEqual(waited, [1, 2, 4, 8, 16, 32, 64, 64, 64, 64, 64, 64]);
});

test('one refused is asked each second, and one whole for long begins at a second again', ()=>{
    const gather = createGatherPause();
    gather.left(0);
    assert.equal(dueAfter(gather, 0), 1000);
    assert.equal(dueAfter(gather, 1000), 1000);
    gather.whole(2000);
    gather.left(2100);
    assert.equal(dueAfter(gather, 2100), 2000);
    gather.whole(4100);
    gather.left(4100 + 60_000);
    assert.equal(dueAfter(gather, 64_100), 1000);
});
