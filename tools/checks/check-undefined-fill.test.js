/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { undefinedFills } from './check-undefined-fill.mjs';

test('a kept list filled whole with undefined is found, a new one, a range or a value is not', ()=>{
    assert.deepEqual(undefinedFills(`const a = [], table = { rows: [] };
a.fill(undefined);
table.rows.fill();
new Array(8).fill(undefined);
a.fill(undefined, 0, 4);
a.fill(null);
a.fill(0);
fill(undefined);`), [2, 3]);
});
