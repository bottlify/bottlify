/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openWords } from '@bottlify/cellar';
import { placeWords } from './placed-words.js';

/** A run's placer over a shared buffer: each place right after the one before. */
const runOf = ()=>{
    const memory = new SharedArrayBuffer(4096);
    let next = 64;
    return { memory, place: (/** @type {number} */ bytes)=>{
        const at = next;
        next += bytes;
        return at;
    } };
};

test('placed words are Cellar\'s: the count of waits after them overlaps no next place', ()=>{
    const run = runOf();
    const first = placeWords(run, 3);
    const second = placeWords(run, 2);
    const a = openWords(first);
    const b = openWords(second);
    assert.ok(a.sleepsByte < second.at, 'the word after the first block is its own');
    b.store(0, 7);
    assert.equal(a.view[3], 0, 'and the next block\'s first word is not it');
    a.store(2, 5);
    assert.equal(openWords(first).load(2), 5, 'a second opening at the place reads the same');
});
