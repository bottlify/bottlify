/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWalk } from './walk.js';
import { allocationPerCall } from '../../../../../../tools/fixtures/allocation.mjs';

/** @param {number} seed @returns {(below: number) => number} */
const numbers = seed=>below=>{
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    return Math.floor((seed >>> 8) / 2 ** 24 * below);
};

test('a walk is a Set\'s, whoever comes and goes while it is walked', ()=>{
    const pick = numbers(3);
    const buffers = Array.from({ length: 40 }, (_, id)=>({ id, walkedAt: -1 }));
    const walk = createWalk();
    /** @type {Set<any>} */
    const set = new Set();
    for (let round = 0; round < 2000; round++)
    {
        /** What is done as the walk stands at its nth: who comes, who goes. */
        const moves = Array.from({ length: 60 }, ()=>({ come: pick(5) ? -1 : pick(40),
            gone: pick(4) ? -1 : pick(40), self: pick(3) === 0 }));
        const [walked, expected] = [walk, set].map(each=>{
            /** @type {number[]} */
            const seen = [];
            each.forEach((/** @type {any} */ buffer)=>{
                const { come, gone, self } = moves[seen.length % moves.length];
                seen.push(buffer.id);
                self && each.delete(buffer);
                gone >= 0 && each.delete(buffers[gone]);
                // One that comes back is walked again, as a Set has it.
                come >= 0 && seen.length < 200 && each.add(buffers[come]);
            });
            return seen;
        });
        assert.deepEqual(walked, expected, `round ${round}`);
        assert.equal(walk.size, set.size);
        walk.close();
        const come = buffers[pick(40)];
        walk.add(come);
        set.add(come);
    }
});

test('buffers that come and go make nothing', async()=>{
    const walk = createWalk();
    const buffers = Array.from({ length: 30 }, ()=>({ walkedAt: -1 }));
    const gone = (/** @type {any} */ buffer)=>walk.delete(buffer);
    const { heap, buffers: made } = await allocationPerCall(()=>{
        for (let index = 0; index < buffers.length; index++)
        {
            walk.add(buffers[index]);
        }
        walk.forEach(gone);
        walk.close();
    }, { calls: 4000 });
    assert.ok(heap + made < 16, `${heap + made} bytes a pump`);
});
