/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { grown, leftNow } from './left-behind.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('a map that keeps what was let go of is found by its line, one kept to a number is not, nor'
    + ' one that is gone', async()=>{
    const kept = new Map();
    const cache = new Set();
    const before = await leftNow();
    for (let k = 0; k < 500; k++)
    {
        kept.set(k, {});
        cache.add(k);
        new Map([[k, k]]).clear();
    }
    const now = await leftNow();
    const lines = Object.keys(now.entries).filter(at=>at.includes('left-behind.test.js'));
    assert.equal(lines.length, 2);
    const [, cached] = lines;
    const all = grown(before.entries, now.entries, { most: 100 });
    assert.deepEqual(all, { largest: 500, grown: lines.map(at=>[at, 500]) });
    const bounded = [{ at: new RegExp(cached.replace(/[.:]/g, '\\$&')), most: 600 }];
    assert.deepEqual(grown(before.entries, now.entries, { most: 100, bounded }).grown,
        [[lines[0], 500]]);
    assert.equal(kept.size + cache.size, 1000);
});
