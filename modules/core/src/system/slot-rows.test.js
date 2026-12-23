/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { SlotRows } from './slot-rows.js';

test('rows made room for ahead do not wait for it, and are asked for again', async t=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    t.after(()=>run.close());
    const { place } = run;
    let room = false;
    /** @type {(boolean | undefined)[]} */
    const waits = [];
    /** @param {number} bytes @param {{ wait?: boolean }} [options] */
    const placing = (bytes, options)=>{
        waits.push(options?.wait);
        return room ? place.call(run, bytes, options) : -1;
    };
    t.mock.method(run, 'place', placing);
    const rows = new SlotRows(run, ['value'], 8);
    rows.ahead(4);
    assert.deepEqual([rows.pages.length, waits], [0, [false]], 'refused, and nothing said');
    room = true;
    rows.ahead(4);
    assert.deepEqual([rows.pages.length, waits], [1, [false, false]]);
    rows.ahead(4);
    assert.equal(waits.length, 2, 'there is room');
    assert.equal(rows.room(), rows.pages[0]);
});
