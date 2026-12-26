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

test('the pages of a table that grew with its memory are viewed through one buffer', async()=>{
    const run = await createMemory({ memory: { hot: 64 << 20 } });
    const table = createPagedWords(/** @type {any} */ (run));
    for (let n = 0; n < 12; n++)
    {
        // The memory grows between two pages of it, as a program takes more.
        run.place(2 << 20);
        table.add();
        table.pages[n][7] = n + 1;
    }
    assert.equal(new Set(table.pages.map(page=>page.buffer)).size, 1);
    assert.deepEqual(table.pages.map(page=>page[7]), Array.from({ length: 12 }, (_, n)=>n + 1));
    table.release();
    assert.equal(run.figures().places.small.used, 0, 'every page given back');
    run.close();
});

test('the tables of a memory view it through one buffer, however it grows between their pages',
    async()=>{
        const run = await createMemory({ memory: { hot: 64 << 20 }, threads: 2 });
        const tables = Array.from({ length: 4 }, ()=>createPagedWords(run));
        for (let step = 0; step < 40; step++)
        {
            tables[step % 4].add();
            const { pages } = tables[step % 4];
            pages[pages.length - 1][7] = step;
            // Something else makes the memory longer.
            run.place(1 << 20);
        }
        const buffers = new Set(tables.flatMap(({ pages })=>pages.map(({ buffer })=>buffer)));
        assert.equal(buffers.size, 1);
        for (let step = 0; step < 40; step++)
        {
            assert.equal(tables[step % 4].pages[Math.floor(step / 4)][7], step, 'the same words');
        }
        tables[0].release();
        tables[1].add();
        assert.equal(tables[0].pages.length, 0, 'one let go of is viewed no more');
        tables.slice(1).forEach(table=>table.release());
        run.close();
    });

test('a page the run had no room for lies in it once there is, its words kept', async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    let full = true;
    const table = createPagedWords(/** @type {any} */ (Object.create(run, { place: {
        value: (/** @type {number} */ bytes, /** @type {any} */ options)=>{
            if (full)
            {
                throw Object.assign(new RangeError('no room'), { name: 'RoomRefused' });
            }
            return run.place(bytes, options);
        } } })));
    const { pages } = table;
    table.reach(2 * PAGE_WORDS);
    pages[0][3] = 7;
    pages[1][PAGE_WORDS - 1] = 9;
    assert.equal(table.home(), false);
    assert.deepEqual(table.bytes(), { shared: 0, own: 8 * PAGE_WORDS });
    full = false;
    assert.equal(table.home(), true);
    assert.deepEqual(table.bytes(), { shared: 8 * PAGE_WORDS, own: 0 });
    assert.deepEqual([pages[0][3], pages[1][PAGE_WORDS - 1], pages[0][4]], [7, 9, 0]);
    table.release();
    run.close();
});
