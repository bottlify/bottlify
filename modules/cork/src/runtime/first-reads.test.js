/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a look at the guest's code makes before the engine has optimised it, as a load's first
 * thousands of looks run: a number put on the heap for each byte was a quarter of all that the
 * intake of a translated region made. A file of its own, as optimising is off for all of it.
 */

import v8 from 'node:v8';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { createEntries } from './entries.js';
import { ownLayout, pagesFor, tablesSize } from './layout.js';
import { baseState } from './state.js';

v8.setFlagsFromString('--no-opt');
v8.setFlagsFromString('--no-maglev');

test('a byte of the guest\'s code read by code not yet optimised puts no number on the heap',
    async()=>{
        const layout = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16 });
        const pages = pagesFor(layout, tablesSize(layout));
        const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
        const { readsHere } = baseState({ memory, layout, config: {}, read: ()=>0,
            imports: { trap: ()=>0, rdtsc: ()=>0 } });
        const BYTES = 512;
        const made = await bytesPerCall(()=>{
            const now = readsHere();
            for (let at = 0x3000; at < 0x3000 + BYTES; at++)
            {
                now(at);
            }
        }, { calls: 500 });
        assert.ok(made / BYTES < 2, `${(made / BYTES).toFixed(1)} bytes a byte read`);
    });

test('the heat of a region\'s entries is taken with nothing made for each', async()=>{
    const entries = createEntries();
    const slots = Array.from({ length: 200 }, (_, i)=>entries.add(0x400000 + i * 16, ()=>0, i));
    slots.forEach((slot, i)=>i % 2 === 0 && entries.enter(slot));
    assert.equal(entries.takeHeat(slots), 100);
    assert.equal(entries.takeHeat(slots), 0, 'taken once');
    const made = await bytesPerCall(()=>entries.takeHeat(slots), { calls: 500 });
    assert.ok(made / slots.length < 8, `${(made / slots.length).toFixed(1)} bytes an entry`);
});
