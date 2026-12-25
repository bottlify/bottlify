/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEntries } from './entries.js';
import { createEntryTable } from './entry-table.js';

test('what an entry has goes with it, and is not the next entry\'s of its row', ()=>{
    const entries = createEntries();
    const table = createEntryTable();
    const fn = ()=>0;
    const [first, second, third] = [0x1000, 0x2000, 0x3000].map(eip=>entries.add(eip, fn, 0));
    const [a, c] = [{ of: 'first' }, { of: 'third' }];
    assert.equal(table.get(-1), undefined, 'no entry has none');
    table.set(third, c);
    table.set(first, a);
    assert.equal(table.get(first), a);
    assert.equal(table.get(second), undefined, 'a row passed over');
    assert.equal(table.get(third), c);
    entries.remove(first);
    const again = entries.add(0x4000, fn, 0);
    assert.notEqual(again, first);
    assert.equal(table.get(again), undefined, 'the row\'s next entry has none of it');
    const b = { of: 'again' };
    table.set(again, b);
    assert.equal(table.get(first), undefined);
    table.delete(first);
    assert.equal(table.get(again), b, 'the entry gone takes nothing of the next with it');
    table.delete(again);
    assert.equal(table.get(again), undefined);
    assert.equal(table.get(-1), undefined);
});
