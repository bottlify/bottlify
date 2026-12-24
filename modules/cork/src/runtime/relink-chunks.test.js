/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The order a relink's chunks go in (`relinkChunks`): every region once, hot and cold apart, and an
 * old module let go of as early as its regions allow, so old and new are not held side by side.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { random as seeded } from '../testing/sequences.js';
import { relinkChunks } from './relink.js';

/** @typedef {{ from: number, hot: boolean }} Region */

/** What is held past the start at the most, a region weighing one and an old module held till
 * its last is gone. @param {Region[][]} chunks */
function most(chunks){
    /** @type {Map<number, number>} */
    const left = new Map();
    for (const { from } of chunks.flat())
    {
        left.set(from, (left.get(from) ?? 0) + 1);
    }
    const weighs = new Map(left);
    let over = 0;
    let top = 0;
    for (const chunk of chunks)
    {
        over += chunk.length;
        top = Math.max(top, over);
        for (const { from } of chunk)
        {
            const now = /** @type {number} */ (left.get(from)) - 1;
            left.set(from, now);
            over -= now === 0 ? /** @type {number} */ (weighs.get(from)) : 0;
        }
    }
    assert.equal(over, 0);
    return top;
}

/** @param {Region[]} hot @param {Region[]} cold @param {number} hotSize @param {number} coldSize */
const chunksOf = (hot, cold, hotSize, coldSize)=>relinkChunks(hot, cold,
    { from: region=>region.from, hotSize, coldSize });

test('modules part hot and part cold are let go of as the relink goes, not at its end', ()=>{
    const of = (/** @type {boolean} */ hot)=>Array.from({ length: 40 }, (_, module)=>
        Array.from({ length: 8 }, ()=>({ from: module, hot }))).flat();
    const [hot, cold] = [of(true), of(false)];
    const inOrder = chunksOf(hot, cold, 64, 32);
    const coldLast = [...chunksOf(hot, [], 64, 32), ...chunksOf([], cold, 64, 32)];
    // All the hot of 640 regions, then nearly nothing gone: as they went before.
    assert.equal(most(coldLast), 352);
    assert.equal(most(inOrder), 96);
});

test('every region goes once, hot and cold in chunks of their own, the hot in their order', ()=>{
    const next = seeded(20);
    const random = (/** @type {number} */ below)=>Math.floor(next() * below);
    const sums = [0, 0];
    for (let round = 0; round < 200; round++)
    {
        const modules = 1 + random(12);
        /** @type {Region[]} */
        const all = Array.from({ length: modules }, (_, from)=>Array.from(
            { length: 1 + random(20) }, ()=>({ from, hot: random(3) === 0 }))).flat();
        const [hot, cold] = [all.filter(one=>one.hot), all.filter(one=>!one.hot)];
        const [hotSize, coldSize] = [1 + random(16), 1 + random(8)];
        const chunks = chunksOf(hot, cold, hotSize, coldSize);
        assert.equal(new Set(chunks.flat()).size, all.length);
        assert.equal(chunks.flat().length, all.length);
        assert.deepEqual(chunks.flat().filter(one=>one.hot), hot);
        for (const chunk of chunks)
        {
            assert.ok(chunk.length > 0 && chunk.length <= (chunk[0].hot ? hotSize : coldSize));
            assert.ok(chunk.every(one=>one.hot === chunk[0].hot));
        }
        assert.ok(chunks.filter(([one])=>!one.hot).slice(0, -1)
            .every(chunk=>chunk.length === coldSize), 'no more modules than their regions fill');
        const before = [...chunksOf(hot, [], hotSize, coldSize),
            ...chunksOf([], cold, hotSize, coldSize)];
        // A module may wait for a whole chunk of cold ones: that much more, never past it.
        assert.ok(most(chunks) <= most(before) + coldSize,
            `${most(chunks)} against ${most(before)}`);
        sums[0] += most(chunks);
        sums[1] += most(before);
    }
    assert.ok(sums[0] < 0.8 * sums[1], `${sums}`);
});
