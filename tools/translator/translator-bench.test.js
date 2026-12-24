/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FLOOR, ROWS, geomean, verdictOf } from './translator-bench.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('a row is judged by its count, and by its time where the count says nothing', ()=>{
    assert.equal(verdictOf({ all: 1 + FLOOR / 2 }), 'level');
    assert.equal(verdictOf({ all: 1 - 2 * FLOOR }), 'better');
    assert.equal(verdictOf({ all: 1 + 2 * FLOOR }), 'worse');
    assert.equal(verdictOf({ all: 1, time: 0.9, itself: 1 }), 'better');
    assert.equal(verdictOf({ all: 0.9, time: 0.995, itself: 1 }), 'better');
    assert.equal(verdictOf({ all: 0.9, time: 1.05, itself: 1 }), 'count and time part');
    // The base against itself says how far a time is to be believed.
    assert.equal(verdictOf({ all: 0.9, time: 1.05, itself: 0.94 }), 'better');
});

test('the rows are both widths, each by its own name, of builds that are there', ()=>{
    assert.equal(new Set(ROWS.map(({ name })=>name)).size, ROWS.length);
    assert.equal(ROWS.filter(({ name })=>name.endsWith('64')).length, 10);
    for (const { variant } of ROWS)
    {
        assert.ok(variant === undefined
            || existsSync(`${ROOT}modules/cork/bench/bin/bench-${variant}.exe`), variant);
    }
    assert.equal(Math.round(geomean([0.5, 2]) * 1e9), 1e9);
});
