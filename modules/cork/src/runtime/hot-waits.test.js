/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHotWaits } from './hot-waits.js';

test('the wait of hot code runs from its first asking to its first entry', ()=>{
    let time = 0;
    const waits = createHotWaits(()=>time);
    const standing = (/** @type {number} */ address)=>(address > 1000 ? 'in the queue' : 'gone');
    assert.deepEqual(waits.figures(standing), { waited: 0, waiting: 0, by: {} });
    // Address k is ready after k + 1 milliseconds, asked for twice and ready twice.
    for (let k = 0; k < 100; k++)
    {
        time = 1000 * k;
        waits.asked(k);
        time += k / 2;
        waits.asked(k);
        time += k / 2 + 1;
        waits.ready(k);
        waits.ready(k);
    }
    waits.ready(1000);
    waits.asked(1001);
    waits.asked(1002);
    waits.asked(5);
    const { medianMs = 0, tenthMs = 0, ...rest } = waits.figures(standing);
    assert.deepEqual(rest, { waited: 100, waiting: 3, by: { 'in the queue': 2, gone: 1 },
        longestMs: 100, slowest: { address: 99, asks: 2 } });
    // Told to a twelfth, never shorter than they were.
    assert.ok(medianMs >= 50 && medianMs <= 55, `${medianMs}`);
    assert.ok(tenthMs >= 90 && tenthMs <= 99, `${tenthMs}`);
});

test('what waits no more says why, until it is asked for again', ()=>{
    const waits = createHotWaits(()=>0);
    const by = ()=>waits.figures((_, left)=>left || 'in the queue').by;
    [0x1000, 0x1ff0, 0x2000].forEach(at=>waits.asked(at));
    waits.left(0x1000, 'another\'s');
    waits.left(0x3000, 'never asked for');
    waits.leftOn(1, 'written');
    assert.deepEqual(by(), { 'another\'s': 1, 'written': 1, 'in the queue': 1 });
    waits.asked(0x1ff0);
    assert.deepEqual(by(), { 'another\'s': 1, 'in the queue': 2 });
});
