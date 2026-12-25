/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGoneRegions } from './gone-regions.js';

test('a region that comes back is told once, by how long it was gone and the time it was', ()=>{
    let now = 0;
    const gone = createGoneRegions(()=>now);
    const [a, b] = [0x1000, 0x2000].map(entry=>({ entry, entryTop: 8 }));
    assert.equal(gone.cameBack(a), false, 'never let go');
    gone.note([a, b]);
    assert.deepEqual([gone.times(a), gone.times(b)], [1, 1]);
    now = 9_000;
    assert.equal(gone.cameBack(a, 'gathered'), true);
    assert.equal(gone.cameBack(a, 'gathered'), false, 'published anew, it was not gone');
    assert.equal(gone.times(a), 1, 'what it was let go before is kept');
    gone.note([a]);
    now = 70_000;
    assert.equal(gone.cameBack(a), true);
    now = 1_000_000;
    assert.equal(gone.cameBack(b), true);
    const { regions, afterSeconds, byTime, from } = gone.report();
    assert.deepEqual(from, { instance: 0, module: 0, gathered: 1, formed: 2 });
    assert.equal(regions, 3);
    assert.deepEqual(afterSeconds, { 10: 1, 30: 0, 60: 0, 120: 1, 300: 0, more: 1 });
    assert.deepEqual(byTime, { 1: 2, 2: 1, 3: 0, more: 0 });
});

test('no more is remembered than a run needs: past it all is forgotten', ()=>{
    const gone = createGoneRegions(()=>0, 4);
    const records = Array.from({ length: 6 }, (_, i)=>({ entry: 0x1000 * i, entryTop: 8 }));
    gone.note(records);
    assert.deepEqual(records.map(gone.times), [0, 0, 0, 0, 1, 1]);
    assert.equal(gone.cameBack(records[0]), false);
});
