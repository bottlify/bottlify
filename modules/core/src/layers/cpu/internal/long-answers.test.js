/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Doing, doingWord } from '../../../system/doing.js';
import { createLongAnswers, namedAnswers } from './long-answers.js';

test('long answers are summed by what was asked, the last of them kept in their order, and a host'
    + ' call named by the number it was given', ()=>{
    const long = createLongAnswers();
    for (let k = 0; k < 100; k++)
    {
        long.note(k % 4 === 0 ? 'a held page' : 5, k % 4 === 0 ? 30 : 6, 1000 + k * 60,
            k % 4 === 0 ? doingWord(Doing.GUEST, 1212) : doingWord(Doing.CALL, 9));
    }
    long.note(9, 7, 9000, doingWord(Doing.LOOP));
    const figures = long.figures();
    assert.deepEqual(figures.rows, [{ what: 'a held page', count: 25, ms: 750, most: 30 },
        { what: 5, count: 75, ms: 450, most: 6 }, { what: 9, count: 1, ms: 7, most: 7 }]);
    assert.equal(figures.recent.length, 32);
    assert.deepEqual(figures.recent.map(one=>one.at), [...Array.from({ length: 31 },
        (_, k)=>1000 + (69 + k) * 60), 9000]);

    const names = /** @type {string[]} */ ([]);
    names[5] = 'KERNEL32.dll!ReadFile';
    const threads = new Map([[1212, 'main']]);
    const named = /** @type {NonNullable<ReturnType<typeof namedAnswers>>} */ (
        namedAnswers(figures, { traps: names, threads }));
    assert.deepEqual(named.during.map(({ what, count, ms })=>[what, count, ms]), [
        ['the program\'s code on main', 25, 750], ['trap 9 of its own thread', 75, 450],
        ['the event loop', 1, 7]]);
    assert.equal(named.recent.at(-1)?.during, 'the event loop');
    assert.deepEqual(named.rows.map(row=>row.what),
        ['a held page', 'KERNEL32.dll!ReadFile', 'trap 9']);
    assert.equal(named.recent.at(-1)?.what, 'trap 9');
    assert.equal(namedAnswers(undefined, { traps: names, threads }), null);
    // Every thing it may be at has words of its own.
    const words = namedAnswers({ rows: [], recent: [], during: Object.values(Doing).map(kind=>
        ({ what: doingWord(kind, 3), count: 1, ms: 1, most: 1 })) }, { traps: names, threads });
    assert.equal(new Set(words?.during.map(row=>row.what)).size, Object.keys(Doing).length);
    assert.ok(words?.during.every(row=>!String(row.what).startsWith('not known')));
});
