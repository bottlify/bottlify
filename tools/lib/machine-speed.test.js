/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeMachine, watchMachine } from './machine-speed.mjs';

const steady = { sums: 25, near: 24, far: 56 };

test('the machine is one line, loud where the same work did not cost the same', ()=>{
    const even = describeMachine({ readings: [steady, { ...steady, near: 26 }, steady],
        stolen: 0.0012 }, 'Some CPU');
    assert.equal(even, 'the machine\'s own speed, 3 readings: arithmetic 25 ms (25-25), a walk of'
        + ' 1 MB 24 ms (24-26), one of 64 MB 56 ms (56-56); 0.1 % stolen; Some CPU');
    const uneven = describeMachine({ readings: [steady, { ...steady, near: 48 }], stolen: null },
        'Some CPU');
    assert.match(uneven, /^!!! UNEVEN MACHINE, the same work cost up to 2\.0 times as much/);
    assert.match(uneven, /stolen time not told/);
    assert.equal(describeMachine({ readings: [], stolen: 0 }),
        'the machine\'s own speed: not measured');
});

test('it is read beside a run, and stops with it', async()=>{
    const watch = watchMachine({ every: 20 });
    await new Promise(done=>setTimeout(done, 4000));
    const { readings, stolen } = await watch.end();
    assert.ok(readings.length > 1, `${readings.length} readings`);
    assert.ok(readings.every(({ sums, near, far })=>sums > 0 && near > 0 && far > 0));
    assert.ok(stolen === null || stolen >= 0 && stolen <= 1);
});
