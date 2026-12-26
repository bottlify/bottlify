/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSetsMet } from './sets-met.js';
import { settledBytes } from '../opengl/allocation.fixture.js';

/** The words of set `n`, as many as a draw of `n % 7` textures has. @param {number} n */
const wordsOf = n=>Int32Array.from({ length: 2 + n % 7 }, (_, k)=>n * 31 + k * 7);

test('a set is found by its words alone, and one written over by another is empty', ()=>{
    const met = createSetsMet();
    /** @type {Map<number, object>} */
    const filled = new Map();
    let found = 0;
    for (let turn = 0; turn < 40000; turn++)
    {
        // Mostly of a few hundred, as a scene's; the rest of far more than there are places.
        const n = turn % 4 ? turn * 7919 % 300 : turn * 104729 % 20000;
        const words = wordsOf(n);
        const one = met.find(words, words.length);
        assert.deepEqual([...one.words.subarray(0, one.count)], [...words]);
        if (one.set !== null)
        {
            assert.equal(one.set, filled.get(n), 'its own, not another\'s');
            found++;
        }
        else
        {
            assert.equal(one.edits, -1, 'to be filled');
            one.set = { n };
            one.edits = 1;
            filled.set(n, one.set);
        }
        one.usedIn = turn;
    }
    assert.ok(found > 25000, `${found} found`);
    assert.ok(met.held() <= 2048);
});

test('a set of fewer words than another is not it', ()=>{
    const met = createSetsMet();
    const words = Int32Array.of(1, 2, 3, 0);
    met.find(words, 3).set = {};
    assert.equal(met.find(words, 4).set, null);
    assert.notEqual(met.find(words, 3).set, null);
});

test('a set no frame draws with lets go of what it holds, one drawn with keeps it', ()=>{
    const met = createSetsMet();
    const [kept, left] = [wordsOf(1), wordsOf(2)];
    for (const words of [kept, left])
    {
        const one = met.find(words, words.length);
        one.set = {};
        one.usedIn = 0;
    }
    for (let frame = 1; frame < 400; frame++)
    {
        met.find(kept, kept.length).usedIn = frame;
        met.sweep(frame);
        met.sweep(frame);
    }
    assert.notEqual(met.find(kept, kept.length).set, null);
    assert.equal(met.find(left, left.length).set, null);
    assert.equal(met.held(), 1);
});

test('more sets than are kept, going round, make nothing', async()=>{
    const met = createSetsMet();
    const all = Array.from({ length: 6000 }, (_, n)=>wordsOf(n));
    const set = {};
    let frame = 0;
    const go = ()=>{
        frame = frame + 1 & 0xffff;
        for (const words of all)
        {
            const one = met.find(words, words.length);
            one.set = set;
            one.usedIn = frame;
        }
        met.sweep(frame);
    };
    go();
    go();
    const bytes = await settledBytes(go, 6000);
    assert.ok(bytes < 6000, `${bytes / 6000} bytes a set`);
});
