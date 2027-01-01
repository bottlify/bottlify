/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alike, regionsOf, spared } from './two-runs.mjs';

/** @param {number} entry @param {number} at @param {object} [more] @returns {any} */
const row = (entry, at, more = {})=>({ entry, top: 0, hash: `${entry}`, form: '', why: 'new',
    spans: [[entry, entry + 32]], missedAt: 0, at, ...more });

test('a run\'s regions are told once, by when they were first made, whoever made them', ()=>{
    const run = [{ rows: [row(0x200, 5), row(0x100, 9)], interpreted: [] },
        { rows: [row(0x100, 2), row(0x100, 3, { top: 1 })], interpreted: [] }];
    assert.deepEqual(regionsOf(run).map(({ entry, top, at })=>[entry, top, at]),
        [[0x100, 0, 2], [0x100, 1, 3], [0x200, 0, 5]]);
});

test('what two runs made alike is counted by address, bytes and form', ()=>{
    const before = [row(0x100, 1), row(0x200, 2), row(0x300, 3)];
    const now = [row(0x100, 1), row(0x200, 2, { form: 'flat' }), row(0x300, 3, { hash: 'other' }),
        row(0x400, 4)];
    assert.deepEqual(alike(before, now), [4, 3, 2, 1].map(regions=>
        ({ regions, bytes: 32 * regions })));
});

test('what a list would have spared is what it covers of code not made yet, as far as it is read',
    ()=>{
        const before = [{ rows: [1, 2, 3, 4].map(k=>row(k * 0x100, k)), interpreted: [] }];
        const now = [{ rows: [row(0x100, 15_000), row(0x400, 25_000)], interpreted:
        /** @type {any} */ ([[10_000, [[0x100, 7], [0x900, 1]]],
            [20_000, [[0x110, 5], [0x200, 3], [0x410, 2]]]]) }];
        assert.deepEqual(spared(before, now, [1, 3]), [
            { at: 10_000, all: 8, unmade: 8, listed: 7, ahead: [7, 7] },
            // The first is made by then, so the list is read from it on.
            { at: 20_000, all: 10, unmade: 5, listed: 5, ahead: [3, 5] }]);
    });
