/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program that gives memory back and takes it again costs the tab: the engine never gives
 * back a page once touched, so its memory is what was ever touched, not what is held. Pages given
 * back are to be taken before new ones, for a row of frames too.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost, loadHostEngine } from './cork-host.js';

const FRAME = 65536;
const RAM = 512 << 20;
/** Frames the program holds at the most, about, and the addresses it takes them of. */
const CAP = 4000;
const FIRST = 0x800;
const LAST = 0x7000;

/** @param {{ seed: number, window?: boolean }} options */
async function program({ seed, window = false }){
    const run = await createMemory({ memory: { hot: RAM, ...window ? { window: 2 ** 31 } : {} },
        threads: 4 });
    /** @type {any} */
    const config = { space: 2 ** 31, memorySize: RAM, trapPort: 0x1234, entryVector: 0x7000,
        initialStack: 0x300000, cork: { hashSlots: 1 << 16, sliceMs: Infinity } };
    await loadHostEngine({ ...config, engine, run });
    const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run });
    const before = host.framesFigures().pages;
    let state = seed;
    const below = (/** @type {number} */ n)=>{
        state = Math.imul(state, 1103515245) + 12345 >>> 0;
        return (state >>> 8) % n;
    };
    const taken = new Uint8Array(LAST);
    /** The lowest free addresses for `count` frames. @param {number} count */
    const fit = count=>{
        let free = 0;
        for (let at = FIRST; at < LAST; at++)
        {
            free = taken[at] ? 0 : free + 1;
            if (free === count)
            {
                return at - count + 1;
            }
        }
        throw new Error('no addresses left');
    };
    /** @type {[number, number][]} */
    const live = [];
    let used = 0;
    let peak = 0;
    const free = ()=>{
        const [[at, count]] = live.splice(below(live.length), 1);
        host.unback(at * FRAME, (at + count) * FRAME);
        taken.fill(0, at, at + count);
        used -= count;
    };
    const take = ()=>{
        const count = below(10) === 0 ? 16 + below(240) : 1 + below(16);
        const at = fit(count);
        assert.ok(host.back(at * FRAME, (at + count) * FRAME));
        taken.fill(1, at, at + count);
        for (let frame = at; frame < at + count; frame++)
        {
            host.writePhysical(frame * FRAME, Uint8Array.of(1));
        }
        live.push([at, count]);
        used += count;
        peak = Math.max(peak, used);
    };
    return {
        /** @param {number} steps */
        breathe(steps){
            for (let step = 0; step < steps; step++)
            {
                used < 0.7 * CAP || (used < CAP && below(2) === 0) ? take() : free();
                step % 50 === 0 && host.frames().settle();
            }
        },
        empty(){
            while (live.length > 0)
            {
                free();
            }
            host.frames().settle();
        },
        /** Pages touched for the program, and the most it held at once. */
        figures: ()=>({ touched: host.framesFigures().pages.touched - before.touched, peak }),
        close: ()=>run.close(),
    };
}

for (const window of [false, true])
{
    for (const seed of [1, 2, 3])
    {
        test(`memory given back is taken before new, seed ${seed}${window ? ', in one run' : ''}`,
            async()=>{
                const one = await program({ seed, window });
                one.breathe(6000);
                const { touched, peak } = one.figures();
                one.close();
                // A range in a row passes the holes too short for it: 1.46 by the lowest that fits.
                assert.ok(touched <= 1.5 * peak, `${touched} pages touched for ${peak}`);
            });
    }
    test(`a program that breathes on touches nothing new after its first rounds${
        window ? ', in one run' : ''}`, async()=>{
        const one = await program({ seed: 4, window });
        const seen = [];
        for (let round = 0; round < 6; round++)
        {
            one.breathe(2000);
            one.empty();
            seen.push(one.figures().touched);
        }
        one.close();
        assert.ok(seen[5] <= 1.02 * seen[1], `pages touched by the end of each: ${seen}`);
    });
}
