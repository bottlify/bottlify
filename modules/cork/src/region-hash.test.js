/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashText, hexWord, highOf, lowOf, sameHash } from './region-hash.js';
import { formRegion } from './region.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';

await placeTestWorkspace();

test('a hash is the same by its words and by its text', ()=>{
    for (const [high, low, text] of /** @type {[number, number, string][]} */ ([
        [0, 0, '0000000000000000'], [1, 0x80000000, '0000000180000000'],
        [0xffffffff, 0x0a, 'ffffffff0000000a'], [-1, 0x0a, 'ffffffff0000000a']]))
    {
        assert.equal(hashText(high, low), text);
        assert.deepEqual([hexWord(text, 0), hexWord(text, 8)], [high | 0, low | 0]);
        const words = { hashHigh: high | 0, hashLow: low | 0, get hash(){ return 'unasked'; } };
        assert.ok(sameHash(words, { hash: text }) && sameHash({ hash: text }, words));
        assert.ok(!sameHash(words, { hash: hashText(high, low ^ 1) }));
        assert.ok(!sameHash(words, { hash: hashText(high ^ 1, low) }));
    }
});

test('a region formed in a kept record hashes as one with a record of its own', ()=>{
    const code = [0x05, 1, 0, 0, 0, 0x75, 0xf9, 0xf4];
    const read = (/** @type {number} */ address)=>code[address - 0x1000] ?? 0xf4;
    const own = formRegion(read, 0x1000);
    const kept = formRegion(read, 0x1000, { once: true, records: false });
    assert.equal(own.hashHigh, undefined, 'its text alone');
    assert.notEqual(kept.hashHigh, undefined);
    assert.equal(kept.hash, own.hash);
    assert.deepEqual([highOf(kept), lowOf(kept)], [highOf(own), lowOf(own)]);
});
