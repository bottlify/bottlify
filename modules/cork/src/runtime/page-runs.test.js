/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { random } from '../testing/sequences.js';
import { PageRuns, inRuns } from './page-runs.js';

const PAGES = 400;

for (const seed of [1, 2, 3, 4])
{
    test(`runs of pages answer as a set of them does, whatever order they are told in (seed ${
        seed})`, ()=>{
        const next = random(seed);
        const pick = (/** @type {number} */ most)=>Math.floor(next() * most);
        for (let round = 0; round < 60; round++)
        {
            const runs = new PageRuns();
            /** @type {Set<number>} */
            const pages = new Set();
            for (let count = 1 + pick(14); count > 0; count--)
            {
                const first = pick(PAGES - 40);
                const last = first + pick(pick(3) === 0 ? 40 : 6);
                runs.add(first, last);
                for (let page = first; page <= last; page++)
                {
                    pages.add(page);
                }
                for (let page = 0; page < PAGES; page++)
                {
                    assert.equal(runs.has(page), pages.has(page), `page ${page}`);
                    assert.equal(inRuns(structuredClone(runs.bounds), page), pages.has(page));
                    const end = page + pick(PAGES - page);
                    let from = page;
                    while (from <= end && !pages.has(from))
                    {
                        from++;
                    }
                    assert.equal(runs.from(page, end), from, `the first of ${page}..${end}`);
                }
                // Sorted, and none touches the next: as few as there can be.
                assert.ok(runs.bounds.every((bound, i)=>i === 0 || runs.bounds[i - 1] < bound),
                    `${runs.bounds}`);
            }
        }
    });
}

test('stacks beside each other are one run, and the last page of 4 GiB is in one', ()=>{
    const runs = new PageRuns();
    for (let stack = 19; stack >= 0; stack--)
    {
        runs.add(0x100 * stack, 0x100 * stack + 0xff);
    }
    assert.deepEqual(runs.bounds, [0, 0x1400]);
    runs.add(0xfffff, 0xfffff);
    assert.deepEqual([runs.has(0xfffff), runs.has(0xffffe), runs.from(0x1400, 0xfffff)],
        [true, false, 0xfffff]);
});
