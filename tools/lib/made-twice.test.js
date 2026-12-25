/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeMadeTwice, madeTwice } from './made-twice.mjs';

/** @param {Partial<import('./made-twice.mjs').MadeRow>} row */
const made = row=>({ entry: 0x1000, top: 8, hash: 'a', form: '', why: /** @type {const} */ ('new'),
    spans: /** @type {[number, number][]} */ ([[0x1000, 0x1040]]), missedAt: 5, at: 10, ...row });

test('a region made again is told by why the one made first was not taken', ()=>{
    /** @type {[string, Partial<import('./made-twice.mjs').MadeRow>][]} */
    const cases = [
        ['there', { missedAt: 11 }], ['atOnce', { missedAt: 9 }], ['unasked', { missedAt: 0 }],
        ['otherForm', { form: 'flat' }], ['otherTop', { top: 3 }], ['otherCut', { hash: 'b' }],
        ['inside', { entry: 0x1010, spans: [[0x1010, 0x1050]] }],
        ['alone', { entry: 0x1030, spans: [[0x1030, 0x1080]] }],
    ];
    for (const [reason, row] of cases)
    {
        const reasons = madeTwice([[made({})], [made({ at: 20, ...row })]]);
        assert.deepEqual(Object.keys(reasons).sort(), [...new Set(['alone', reason])].sort(),
            reason);
        assert.equal(reasons[reason].new.regions, reason === 'alone' ? 2 : 1);
    }
});

test('what an executor made itself before is no other\'s, and the first of two is none\'s', ()=>{
    assert.deepEqual(madeTwice([[made({}), made({ at: 20, why: 'calls' })], []]),
        { alone: { new: { regions: 1, bytes: 64 }, calls: { regions: 1, bytes: 64 } } });
});

test('the report gives each reason its share of the code made, or says it was not measured', ()=>{
    assert.deepEqual(describeMadeTwice([{ madeLog: { rows: [made({})] } },
        { madeLog: { rows: [made({ at: 20, missedAt: 9 })] } }]),
    ['made by 2 executors: 2 regions, 0 KB of code; against what another had made before:',
        '   50 %  no other executor\'s: new 1', '   50 %  the same, made at once: new 1']);
    assert.match(describeMadeTwice([{}, {}])[0], /not measured/);
});
