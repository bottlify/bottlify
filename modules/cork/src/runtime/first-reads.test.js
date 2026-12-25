/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a look at translated regions makes before the engine has optimised it, as a load's first
 * thousands of looks run. A file of its own, as optimising is off for all of it.
 */

import v8 from 'node:v8';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { createEntries } from './entries.js';

v8.setFlagsFromString('--no-opt');
v8.setFlagsFromString('--no-maglev');

test('the heat of a region\'s entries is taken with nothing made for each', async()=>{
    const entries = createEntries();
    const slots = Array.from({ length: 200 }, (_, i)=>entries.add(0x400000 + i * 16, ()=>0, i));
    slots.forEach((slot, i)=>i % 2 === 0 && entries.enter(slot));
    assert.equal(entries.takeHeat(slots), 100);
    assert.equal(entries.takeHeat(slots), 0, 'taken once');
    const made = await bytesPerCall(()=>entries.takeHeat(slots), { calls: 500 });
    assert.ok(made / slots.length < 8, `${(made / slots.length).toFixed(1)} bytes an entry`);
});
