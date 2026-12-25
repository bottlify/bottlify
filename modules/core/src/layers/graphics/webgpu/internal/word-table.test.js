/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('a full table lets everything go, and finds again what is made after', ()=>{
    const find = createWordTable(words=>({ word: words[0] }));
    const first = find(Int32Array.of(0), 1);
    let most = 0;
    for (let word = 1; find.held() >= most; word++)
    {
        most = find.held();
        find(Int32Array.of(word), 1);
    }
    assert.equal(find.held(), 1);
    const again = find(Int32Array.of(0), 1);
    assert.notEqual(again, first);
    assert.equal(find(Int32Array.of(0), 1), again);
});
