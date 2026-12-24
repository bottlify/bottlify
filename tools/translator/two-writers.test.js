/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { outOfDate, rowsOf } from './two-writers.mjs';

test('rows from long before the report are named, and a closed executor has none', ()=>{
    const cork = { regionRows: [] };
    const report = [{ index: 0, cork }, { index: 1, answeredMsAgo: 900, cork },
        { index: 2, answeredMsAgo: 60_000, cork }, { index: 3, answeredMsAgo: null, cork },
        // Closed idle, its last figures kept; and closed, but opened again since.
        { index: 4, answeredMsAgo: null, closed: true, cork },
        { index: 1, answeredMsAgo: null, closed: true, cork: { regionRows: [{}] } }];
    assert.deepEqual(outOfDate(report), ['2 (60 s)', '3 (no word of when)']);
    assert.deepEqual([...rowsOf(report).keys()], [0, 1, 2, 3]);
    assert.deepEqual(rowsOf(report).get(1), []);
    // A cpu layer's own metrics, the process's figures beside the others'.
    const metrics = { cork, executors: [{ index: 1, cork }] };
    assert.deepEqual(outOfDate(metrics), ['1 (no word of when)']);
    assert.deepEqual([...rowsOf(metrics).keys()], [0, 1]);
});
