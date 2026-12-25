/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLongAnswers, namedAnswers } from './long-answers.js';

test('long answers are summed by what was asked, the last of them kept in their order, and a host'
    + ' call named by the number it was given', ()=>{
    const long = createLongAnswers();
    for (let k = 0; k < 100; k++)
    {
        long.note(k % 4 === 0 ? 'a held page' : 5, k % 4 === 0 ? 30 : 6, 1000 + k * 60);
    }
    long.note(9, 7, 9000);
    const figures = long.figures();
    assert.deepEqual(figures.rows, [{ what: 'a held page', count: 25, ms: 750, most: 30 },
        { what: 5, count: 75, ms: 450, most: 6 }, { what: 9, count: 1, ms: 7, most: 7 }]);
    assert.equal(figures.recent.length, 32);
    assert.deepEqual(figures.recent.map(one=>one.at), [...Array.from({ length: 31 },
        (_, k)=>1000 + (69 + k) * 60), 9000]);

    const names = /** @type {string[]} */ ([]);
    names[5] = 'KERNEL32.dll!ReadFile';
    const named = /** @type {NonNullable<ReturnType<typeof namedAnswers>>} */ (
        namedAnswers(figures, names));
    assert.deepEqual(named.rows.map(row=>row.what),
        ['a held page', 'KERNEL32.dll!ReadFile', 'trap 9']);
    assert.equal(named.recent.at(-1)?.what, 'trap 9');
    assert.equal(namedAnswers(undefined, names), null);
});
