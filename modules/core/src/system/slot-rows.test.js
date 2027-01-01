/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testRun } from './byte-run.fixture.js';
import { SlotRows, slotLayout } from './slot-rows.js';

test('a number that may be absent is null where it is, and is itself whole where it is not', ()=>{
    const layout = slotLayout({ state: ['off', 'on'] }, ['had', 'back'], {}, ['back']);
    const rows = new SlotRows(testRun, layout.columns, 4, layout.fractions);
    const record = /** @type {any} */ ({ id: 7, state: 'on', had: 1.5, back: undefined });
    layout.bind(rows, record);
    assert.deepEqual([record.state, record.had, record.back], ['on', 1.5, null]);
    // Zero is an address and an answer; one past 4 GiB keeps every bit.
    for (const value of [0, 1, 0x7fff_ffff_f123, null, 2 ** 52 + 1, undefined])
    {
        record.back = value;
        assert.equal(record.back, value ?? null);
    }
    assert.deepEqual(Object.keys(record), ['id', 'state', 'had', 'back']);
    assert.equal(layout.numbers(record).length, 2);
    layout.release(record);
    rows.dispose();
});
