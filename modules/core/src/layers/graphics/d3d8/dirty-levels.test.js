/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { DirtyLevels } from './dirty-levels.js';

test('what is written is told as a set of places and a map of rectangles tells it', ()=>{
    // The two it stands in for, by the rules of Wine's add_dirty_rect_test.
    const places = 7;
    const levels = new DirtyLevels(places);
    /** @type {Set<number>} */
    const dirty = new Set();
    /** @type {Map<number, import('./dirty-levels.js').Edges>} */
    const parts = new Map();
    let seed = 3;
    const below = (/** @type {number} */ most)=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / 2 ** 32 * most);
    };
    const scratch = { left: 0, top: 0, right: 0, bottom: 0 };
    for (let step = 0; step < 4000; step++)
    {
        const what = below(12);
        const place = below(places);
        if (what === 0)
        {
            levels.clear();
            dirty.clear();
            parts.clear();
        }
        else if (what === 1 && below(4) === 0)
        {
            levels.addAll();
            parts.clear();
            Array.from({ length: places }, (_, each)=>dirty.add(each));
        }
        else if (what < 5)
        {
            levels.add(place);
            dirty.add(place);
            parts.delete(place);
        }
        else
        {
            scratch.left = below(8);
            scratch.top = below(8);
            scratch.right = scratch.left + 1 + below(8);
            scratch.bottom = scratch.top + 1 + below(8);
            levels.add(place, scratch);
            const before = parts.get(place);
            if (before || !dirty.has(place))
            {
                parts.set(place, before ? { left: Math.min(before.left, scratch.left),
                    top: Math.min(before.top, scratch.top),
                    right: Math.max(before.right, scratch.right),
                    bottom: Math.max(before.bottom, scratch.bottom) } : { ...scratch });
            }
            dirty.add(place);
        }
        const told = [];
        for (let at = levels.next(0); at >= 0; at = levels.next(at + 1))
        {
            const part = levels.part(at);
            told.push([at, part && { ...part }]);
        }
        assert.deepEqual(told, [...dirty].sort((a, b)=>a - b)
            .map(at=>[at, parts.get(at) ?? null]), `step ${step}`);
        assert.equal(levels.size, dirty.size);
    }
});

test('a level written, read and cleared again makes nothing', async()=>{
    const levels = new DirtyLevels(6);
    const part = { left: 1, top: 2, right: 3, bottom: 4 };
    let sum = 0;
    const made = await bytesPerCall(()=>{
        for (let time = 0; time < 50; time++)
        {
            levels.add(time % 6, part);
            levels.add((time + 1) % 6);
            for (let at = levels.next(0); at >= 0; at = levels.next(at + 1))
            {
                sum += levels.part(at)?.right ?? 0;
            }
            levels.clear();
        }
    }, { calls: 4000 });
    assert.ok(sum > 0);
    assert.ok(made < 100, `${made} bytes by 100 writes`);
});
