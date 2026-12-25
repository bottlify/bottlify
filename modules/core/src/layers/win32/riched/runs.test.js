/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { between, changed, replaced, valueAt, wholeRun } from './runs.js';

test('runs hold what a value kept for every character would, through any changes', ()=>{
    let seed = 7;
    /** @param {number} below */
    const random = below=>{
        seed = Math.imul(seed, 1103515245) + 12345 >>> 0;
        return (seed >>> 8) % below;
    };
    const LONG = 400;
    /** @type {number[]} */
    let each = new Array(LONG).fill(0);
    let runs = wholeRun(0);
    for (let step = 0; step < 2000; step++)
    {
        const from = random(40);
        const to = from + random(12);
        const value = random(4);
        const before = runs;
        const held = JSON.stringify(before);
        if (random(2) === 0)
        {
            const length = random(9);
            runs = replaced(runs, from, to, length, value);
            each = [...each.slice(0, from), ...new Array(length).fill(value), ...each.slice(to),
                ...new Array(LONG).fill(0)].slice(0, LONG);
        }
        else
        {
            runs = changed(runs, from, to, was=>(was + value) % 4);
            each = each.map((was, at)=>(at >= from && at < to ? (was + value) % 4 : was));
        }
        assert.equal(JSON.stringify(before), held, 'the list an undo keeps is not changed');
        for (let at = 0; at < 60; at++)
        {
            assert.equal(valueAt(runs, at), each[at], `step ${step}, character ${at}`);
        }
        assert.ok(runs.every(({ value: one }, i)=>i === 0 || one !== runs[i - 1].value),
            'neighbours of one value are one run');
        assert.equal(runs.at(-1)?.length, Infinity);
    }
    assert.deepEqual(between(replaced(wholeRun('a'), 2, 2, 3, 'b'), 1, 4),
        [{ length: 1, value: 'a' }, { length: 2, value: 'b' }]);
});
