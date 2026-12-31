/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rowsOf } from './shared-views.mjs';

test('views are told a step, the most first, and a program that made no step is no answer', ()=>{
    const told = rowsOf({ made: [['a', 5], ['b', 20]], start: [['c', 3]], live: [['a', 1]],
        steps: 10 }, 5);
    assert.deepEqual(told, { perStep: 2.5, started: 3, kept: 1,
        made: [{ site: 'b', perStep: 2 }, { site: 'a', perStep: 0.5 }],
        start: [{ site: 'c', made: 3 }], live: [{ site: 'a', kept: 1 }] });
    assert.throws(()=>rowsOf({ made: [], start: [], live: [], steps: 0 }, 5), /nothing measured/);
});
