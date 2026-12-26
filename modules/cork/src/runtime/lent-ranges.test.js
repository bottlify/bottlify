/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PAGE_BYTES } from '@bottlify/cellar';
import { LENT_WORDS, answerLent, rangesFrom } from './lent-ranges.js';

/** @param {number} page */
const range = page=>new Uint8Array(new SharedArrayBuffer(8 * PAGE_BYTES), page * PAGE_BYTES);

test('a range asked for is where the answer says, or none', ()=>{
    const words = new Int32Array(new SharedArrayBuffer(16), 0, LENT_WORDS);
    const answers = [range(3), null, range(5)];
    const { lent } = rangesFrom(words, ({ turn })=>answerLent(words, turn,
        /** @type {Uint8Array | null} */ (answers.shift())));
    assert.deepEqual([lent(1), lent(1), lent(1)], [3 * PAGE_BYTES, 0, 5 * PAGE_BYTES]);
});

test('an answer that comes late is no later ask\'s', ()=>{
    const words = new Int32Array(new SharedArrayBuffer(16), 0, LENT_WORDS);
    /** @type {number[]} */
    const turns = [];
    const { lent } = rangesFrom(words, ({ turn })=>{
        turns.push(turn);
        turns.length === 2 && answerLent(words, turns[0], range(3));
        turns.length === 3 && answerLent(words, turn, range(4));
    }, 20);
    assert.equal(lent(1), 0, 'nobody answers');
    assert.equal(lent(1), 0, 'the first one\'s answer');
    assert.equal(lent(1), 4 * PAGE_BYTES);
});
