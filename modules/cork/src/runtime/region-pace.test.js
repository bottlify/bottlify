/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRegionPace } from './region-pace.js';

/** @param {number} ms @param {number} [hostMs] */
const took = (ms, hostMs = 0)=>Float64Array.of(ms, hostMs);

test('a region\'s pace is of the slices that ended in it and were its kind of code alone', ()=>{
    const pace = createRegionPace(3, true);
    const [fast, slow, other, past] = [{ entry: 1 }, { entry: 2 }, { entry: 3 }, { entry: 4 }];
    for (let i = 0; i < 10; i++)
    {
        pace.slice(fast, took(1), 2e6, 0, 0);
        pace.slice(slow, took(5), 1e6, 99_999, 0);
    }
    // Crossed into the host, interpreted for a tenth, ended in none, retired nothing.
    pace.slice(fast, took(100), 1e6, 0, 1);
    pace.slice(fast, took(100), 1e6, 1e5, 0);
    pace.slice(null, took(100), 1e6, 0, 0);
    pace.slice(fast, took(100), 0, 0, 0);
    pace.slice(other, took(1), 1e6, 0, 0);
    pace.slice(past, took(1), 1e6, 0, 0);
    const { regions, ...all } = pace.report(2, region=>({ entry: region.entry }));
    assert.deepEqual(regions, [
        { entry: 1, slices: 10, instructions: 2e7, ms: 10, nsAnInstruction: 0.5 },
        { entry: 2, slices: 10, instructions: 1e7, ms: 50, nsAnInstruction: 5 }]);
    assert.deepEqual(all, { slices: 21, instructions: 3.1e7, ms: 61, lost: 1 });
});

test('slices are timed for whoever looks and no longer, each look after a pause anew', ()=>{
    const pace = createRegionPace();
    const region = { entry: 1 };
    const told = ()=>pace.report(20, ()=>({})).slices;
    assert.equal(pace.wanted(), false);
    pace.ask();
    let timed = 0;
    for (; pace.wanted(); timed++)
    {
        pace.slice(region, took(1), 100, 0, 0);
        // Looked at again meanwhile: longer, and nothing of it lost.
        timed === 1000 && pace.ask();
    }
    assert.equal(timed, 1001 + 2 ** 19);
    assert.equal(told(), timed);
    pace.ask();
    assert.equal(told(), 0);
});

test('what was run between two looks is told with the region most of its time went to', ()=>{
    const pace = createRegionPace();
    const [busy, slow] = [{ entry: 0x401000 }, { entry: 0x402000 }];
    assert.equal(pace.over(), null, 'nothing was timed before the first');
    pace.slice(busy, took(1), 1e6, 0, 0);
    assert.ok(pace.over() !== null);
    pace.slice(busy, took(2), 4e6, 0, 0);
    pace.slice(slow, took(9), 1e6, 0, 0);
    pace.slice(slow, took(100), 1e6, 0, 3);
    // A call of 60 ms, 20 of them guest code it ran as a slice of its own; and one interpreted.
    pace.slice(busy, took(20), 1000, 0, 1, true);
    pace.slice(null, took(100, 40), 1000, 0, 1);
    pace.slice(null, took(7), 1000, 500, 0);
    assert.deepEqual(pace.over(), { translatedMs: 171, interpretedMs: 7, hostMs: 40,
        instructions: 5e6, ms: 11, entry: slow.entry, own: 1e6, ownMs: 9 });
    assert.equal(pace.over(), null);
});
