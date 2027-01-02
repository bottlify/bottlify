/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PagingTimes, TimedPageFile } from './paging-times.js';

test('a frame put out and read straight back is counted once, and taken with the count', t=>{
    let now = 0;
    t.mock.method(performance, 'now', ()=>now);
    const times = new PagingTimes();
    const yes = ()=>true;
    const { byFrame } = new TimedPageFile(/** @type {any} */ ({ evict: yes, restore: yes, drop: yes,
        byFrame: { evict: yes, restore: yes, drop: yes } }), times);
    /** @param {number} frame */
    const out = frame=>byFrame?.evict('p/', frame, 1, 0, 65536);
    /** @param {number} frame */
    const back = frame=>byFrame?.restore('p/', frame, 1, 0, 65536);
    back(5);
    assert.equal(times.takeBack(), 0, 'never put out here');
    for (let round = 0; round < 20; round++)
    {
        out(5);
        back(5);
        out(0);
        back(0);
    }
    assert.deepEqual([times.takeBack(), times.takeBack()], [40, 0]);
    out(7);
    now = 1500;
    back(7);
    out(8);
    back(8);
    back(8);
    assert.equal(times.takeBack(), 1, 'the seventh was away long, and the eighth came back once');
});
