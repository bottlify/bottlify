/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** check-no-room.mjs's reading of what a library registers, and its baseline. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { against, untold } from './check-no-room.mjs';

test('a function whose type or `noRoom` tells its answer is left, any other counted', ()=>{
    const found = untold([
        { name: 'A.dll!Told', sig: 'BOOL Told(void)' },
        { name: 'A.dll!Said', sig: 'LONG Said(void)', noRoom: 8 },
        { name: 'A.dll!Long', sig: 'LONG Long(void)' },
        { name: 'B.dll!Bare' },
        { name: 'B.dll!Hooked', hook: true },
        { name: '<heap-alloc>' },
    ]);
    assert.deepEqual([...found], [['A.dll', ['Long']], ['B.dll', ['Bare']]]);
    assert.deepEqual(against(found, { 'A.dll': 1, 'B.dll': 1 }), []);
    assert.match(against(found, { 'A.dll': 1 })[0], /B\.dll: 1 functions do not tell/);
    assert.match(against(found, { 'A.dll': 2, 'B.dll': 1 })[0], /fewer than the 2/);
});
