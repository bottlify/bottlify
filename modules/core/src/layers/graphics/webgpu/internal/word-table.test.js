/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FNV_OFFSET, FNV_PRIME, fnv1aKey } from '../../../../system/hash.js';
import { createWordTable } from './word-table.js';

test('a value is made once for its words, by all of them, and says how many are held', ()=>{
    let made = 0;
    const find = createWordTable(()=>({ made: ++made }));
    const words = Int32Array.of(1, 2, 3);
    const first = find(words, 2);
    assert.equal(find(Int32Array.of(1, 2, 9), 2), first, 'a word past the count is not read');
    assert.notEqual(find(words, 3), first);
    assert.notEqual(find(Int32Array.of(1, 4), 2), first);
    words[0] = 7;
    assert.equal(find(Int32Array.of(1, 2), 2), first, 'the words are its own');
    assert.equal(find.held(), 3);
});

test('words asked for all along keep their value, however many others come and go', ()=>{
    // A game draws with some hundreds of states in every frame, and meets new ones as it goes on:
    // the table forgot them all together, and a frame made every one of its pieces again.
    let made = 0;
    const find = createWordTable(()=>++made);
    const words = new Int32Array(2);
    const lasting = Array.from({ length: 300 }, (_, k)=>{
        words[0] = k;
        words[1] = -1;
        return find(words, 2);
    });
    for (let frame = 0; frame < 3000; frame++)
    {
        for (let k = 0; k < 300; k++)
        {
            words[0] = k;
            words[1] = -1;
            assert.equal(find(words, 2), lasting[k], `frame ${frame}, state ${k}`);
        }
        words[0] = frame;
        words[1] = frame;
        find(words, 2);
    }
    assert.equal(made, 3300);
});

test('a frame of more words than a half keeps all of them', ()=>{
    let made = 0;
    const find = createWordTable(()=>++made);
    const words = new Int32Array(1);
    for (let frame = 0; frame < 10; frame++)
    {
        for (words[0] = 0; words[0] < 1500; words[0]++)
        {
            find(words, 1);
        }
    }
    assert.equal(made, 1500);
});

test('words not asked for are let go of, and found again once made again', ()=>{
    const find = createWordTable(words=>({ word: words[0] }));
    const first = find(Int32Array.of(0), 1);
    let most = 0;
    for (let word = 1; word < 10000; word++)
    {
        find(Int32Array.of(word), 1);
        most = Math.max(most, find.held());
    }
    assert.ok(most <= 2048, `${most} held`);
    const again = find(Int32Array.of(0), 1);
    assert.notEqual(again, first);
    assert.equal(find(Int32Array.of(0), 1), again);
});

test('the words of three values with one hash are told apart, in either half of the table', ()=>{
    let made = 0;
    const find = createWordTable(words=>({ said: `${words[0]},${words[1]}`, made: ++made }));
    const step = (/** @type {number} */ word)=>Math.imul(FNV_OFFSET ^ word, FNV_PRIME);
    /** The k-th three: the second word undoes what the first did to the hash. */
    const wordsOf = (/** @type {number} */ k, /** @type {number} */ which)=>{
        const first = k + which * 100000;
        return Int32Array.of(first, step(k) ^ step(first));
    };
    assert.equal(fnv1aKey(wordsOf(5, 0), 2), fnv1aKey(wordsOf(5, 1), 2));
    assert.equal(fnv1aKey(wordsOf(5, 1), 2), fnv1aKey(wordsOf(5, 2), 2));
    const lasting = [0, 1, 2].map(which=>find(wordsOf(0, which), 2));
    for (let k = 1; k < 3000; k++)
    {
        for (const which of [k % 3, (k + 1) % 3, (k + 2) % 3])
        {
            const words = wordsOf(k, which);
            assert.equal(find(words, 2).said, `${words[0]},${words[1]}`);
            assert.equal(find(wordsOf(0, which), 2), lasting[which], `at ${k}`);
        }
    }
    assert.equal(made, 9000);
});
