/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The pages a runtime keeps its tables in for its whole life (`paged-words.js`): none is held as
 * a page on its way, which a program's frame at its home there is made to wait for.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { PAGE_MASK, PAGE_SHIFT, PAGE_WORDS, createPagedWords } from './paged-words.js';

/** The pages taken and not placed. @param {any} run */
const onTheirWay = run=>[...run.pages.holders().taken.values()].reduce((sum, n)=>sum + n, 0);

test('a table\'s pages are placed in the run, zeros, and given back', async()=>{
    const run = /** @type {any} */ (await createMemory({ memory: { hot: 64 << 20 } }));
    const before = { free: run.pages.free(), taken: onTheirWay(run) };
    const table = createPagedWords(run);
    table.reach(20 * PAGE_WORDS);
    assert.equal(table.pages.length, 20);
    assert.ok(table.bytes().own === 0 && table.bytes().shared === 80 * PAGE_WORDS,
        'every page lies in the run');
    assert.equal(onTheirWay(run), before.taken, 'and none is on its way');
    for (let i = 0; i < 20 * PAGE_WORDS; i += 101)
    {
        assert.equal(table.pages[i >>> PAGE_SHIFT][i & PAGE_MASK], 0);
        table.pages[i >>> PAGE_SHIFT][i & PAGE_MASK] = i;
    }
    for (let i = 0; i < 20 * PAGE_WORDS; i += 101)
    {
        assert.equal(table.pages[i >>> PAGE_SHIFT][i & PAGE_MASK], i);
    }
    table.release();
    assert.ok(run.pages.free() >= before.free - 16, `${run.pages.free()} of ${before.free} free`);
    // Taken again they are zeros again.
    const again = createPagedWords(run);
    again.reach(20 * PAGE_WORDS);
    assert.ok(again.pages.every(words=>words.every(word=>word === 0)));
    again.release();
    run.close();
});
