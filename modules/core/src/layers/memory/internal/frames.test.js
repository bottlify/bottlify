/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFrameAllocator, frameWords } from './frames.js';

/** @param {number} count */
function allocator(count){
    const words = frameWords(count);
    return createFrameAllocator(count, new Uint32Array(words.bitmap), new Uint32Array(words.tree));
}

/**
 * The lowest (or highest) run of `frames` free in `given`, or -1.
 *
 * @param {boolean[]} given @param {number} frames @param {boolean} top
 */
function reference(given, frames, top){
    const order = top ? given.map((_, k)=>given.length - 1 - k) : given.map((_, k)=>k);
    let run = 0;
    for (const k of order)
    {
        run = given[k] ? 0 : run + 1;
        if (run === frames)
        {
            return top ? k : k - frames + 1;
        }
    }
    return -1;
}

test('runs are taken lowest first, stacks highest first, as a scan of the bits finds them', ()=>{
    for (const count of [1, 63, 64, 65, 200, 1000, 8192])
    {
        let state = count;
        const pick = (/** @type {number} */ n)=>{
            state = (Math.imul(state, 1103515245) + 12345) >>> 0;
            return (state >>> 8) % n;
        };
        const frames = allocator(count);
        const given = Array.from({ length: count }, ()=>false);
        /** @type {[number, number][]} */
        const held = [];
        for (let step = 0; step < 600; step++)
        {
            if (held.length > 0 && pick(3) === 0)
            {
                const [from, length] = held.splice(pick(held.length), 1)[0];
                frames.give(from, length);
                given.fill(false, from, from + length);
                continue;
            }
            const length = 1 + pick(Math.min(count, 1 + pick(40)));
            const top = pick(4) === 0;
            const expected = reference(given, length, top);
            const at = frames.take(length, { top });
            assert.equal(at, expected,
                `${count} frames, step ${step}: ${length}${top ? ' top' : ''}`);
            if (at >= 0)
            {
                given.fill(true, at, at + length);
                held.push([at, length]);
            }
            let longest = 0;
            let run = 0;
            for (const one of given)
            {
                run = one ? 0 : run + 1;
                longest = Math.max(longest, run);
            }
            assert.equal(frames.longest(), longest,
                `${count} frames, step ${step}: the longest run`);
        }
    }
});

test('a single frame comes from a leaf partly given, the long runs left whole', ()=>{
    const frames = allocator(256);
    assert.equal(frames.take(3), 0);
    frames.give(1, 1);
    // Leaf 0 has frame 1 free amid given ones: it is taken, not frame 64's run.
    assert.equal(frames.takeOne(), 1);
    assert.equal(frames.takeOne(), 3);
    assert.equal(frames.longest(), 252);
});
