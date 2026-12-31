/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLockTimes } from './lock-times.js';

/** @param {object} desc */
const surface = desc=>({ GetDesc: (/** @type {any} */ out)=>{
    out.desc = desc;
} });

test('locks are summed by what is locked, the dearest first, with the flags asked for', ()=>{
    const times = createLockTimes();
    const video = { Pool: 0, Usage: 0x200, Format: 50, Width: 1280, Height: 736 };
    const [one, other] = [surface(video), surface({ ...video })];
    let holds = 0;
    const level = { ...surface({ Pool: 1, Usage: 0, Format: 21, Width: 64, Height: 64 }),
        release: ()=>void holds-- };
    const font = { GetSurfaceLevel: (/** @type {number} */ _level, /** @type {any} */ out)=>{
        holds++;
        out.surface = level;
    } };
    times.took(font, 0, 0, 1);
    times.took(one, 0x2000, 1, 3);
    times.took(other, 0x2000, 0.5, 4);
    assert.equal(holds, 0, 'the level asked is let go of');
    times.took(one, 0, 0, 0);
    assert.deepEqual(times.lines(), [
        'pool 0 usage 0x200 format 50 1280x736: 3 locks, ring 1.5 ms, lock 7.0 ms, worst 4.5 ms,'
            + ' flags 0x2000:2 0x0:1',
        'pool 1 usage 0x0 format 21 64x64: 1 locks, ring 0.0 ms, lock 1.0 ms, worst 1.0 ms,'
            + ' flags 0x0:1',
    ]);
});

test('kinds past those told apart are counted together', ()=>{
    const times = createLockTimes();
    for (let size = 1; size <= 100; size++)
    {
        times.took(surface({ Pool: 0, Usage: 0, Format: 21, Width: size, Height: 1 }), size, 0,
            size > 40 ? 1 : 0);
    }
    assert.match(times.lines()[0], /^others: 69 locks/);
});
