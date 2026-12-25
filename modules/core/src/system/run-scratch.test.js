/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { atRunsEnd, runOver } from './run-scratch.js';
import { lastingSpanWords } from '../layers/graphics/internal/span-words.js';

test('what a module keeps is let go of at every run\'s end, not at the first alone', ()=>{
    let forgot = 0;
    atRunsEnd(()=>{
        forgot++;
    });
    runOver();
    runOver();
    assert.equal(forgot, 2);
});

test('a lasting reader reads nothing of a run that is over, and the next run\'s words after', ()=>{
    /** @param {number} value @returns {any} */
    const guest = value=>({ placedWords: ()=>false,
        i32s: (/** @type {number} */ _at, /** @type {number} */ count,
            /** @type {Int32Array} */ into)=>into.fill(value, 0, count) });
    const words = lastingSpanWords();
    assert.equal(words.lay(guest(7), 0, 64).at(3), 7);
    runOver();
    assert.equal(words.guest, null);
    assert.equal(words.at(3), 0);
    assert.equal(words.lay(guest(9), 0, 64).at(3), 9);
});
