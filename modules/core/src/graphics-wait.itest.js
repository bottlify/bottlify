/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread of the program's that waits for the graphics worker is a thread that waits: the
 * others and the sound go on. The worker stands two seconds in one of its device's writes, as
 * a browser's queue does while its GPU process makes pipelines, and the main thread runs out of
 * room for the copies of what it lent meanwhile (`graphics-wait-program.mjs`), at a store or in
 * a call, on the process's executor or beside it. A thread of priority 15 has to go on waking
 * each 20 ms, and the run loop has to come round, where it pumps the sound.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { enginePacing } from './host/engine-pacing.js';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';
import { openEngineEnd, placePageLink } from './host/page-link.js';
import { graphicsWaitProgram } from '../../../tools/fixtures/graphics-wait-program.mjs';

/** The worker's stall, ms, in its second write of a round's texels. */
const STALL = { ms: 2000, nth: 2, bytes: 1 << 20 };
/** The most a wake may be late, and the loop away: a tenth of it, past what the machine adds. */
const MOST_MS = 200;

/** The longest from one of `times` to the next. @param {number[]} times */
const longest = times=>times.reduce((most, at, k)=>(
    k === 0 ? 0 : Math.max(most, at - times[k - 1])), 0);

/** By what the program waits, how that is said, and its rounds to a frame: 0 for one frame that
 * never ends, as a level's load may be. */
const CASES = /** @type {const} */ ([['stores', 'at a store into pages lent', 8],
    ['updates', 'in a call that writes over them', 8],
    ['updates', 'in a call of a frame that never ends', 0]]);

for (const [by, where, frame] of CASES)
{
    for (const cores of [1, 2])
    {
        test(`a thread that waits for the graphics worker ${where} holds up no other, executors`
            + ` ${cores}`, { timeout: 60_000 }, async t=>{
            /** @type {number[]} */
            const rounds = [];
            const began = performance.now();
            const { code, saidAt, divergences } = await runInGraphicsThread(
                graphicsWaitProgram({ by, frame }), undefined, 0, { cpu: { cores },
                    card: { stall: STALL },
                    onRunMemory: (/** @type {any} */ run, /** @type {any} */ turn)=>{
                        const { link } = openEngineEnd(placePageLink(run).a, {}, undefined, run);
                        t.after(()=>link.close());
                        const paced = enginePacing({ run, turn, threaded: true,
                            hidden: ()=>false, link });
                        const pacing = /** @type {any} */ (paced.pacing);
                        const turnYield = pacing.yield;
                        pacing.yield = (/** @type {any} */ pending)=>{
                            rounds.push(performance.now());
                            return turnYield(pending);
                        };
                        return paced;
                    } });
            assert.equal(code, 0);
            // The texels' cache may count a body over as the run ends: no matter of the wait's.
            assert.deepEqual(divergences.filter(said=>!said.startsWith('texels/')), []);
            assert.ok(performance.now() - began > STALL.ms, 'the worker stood');
            assert.ok(saidAt.length > 5, `${saidAt.length} wakes`);
            const [woken, round] = [longest(saidAt), longest(rounds)].map(Math.round);
            assert.ok(woken < MOST_MS && round < MOST_MS,
                `the thread of priority 15 stood ${woken} ms, the loop was away ${round}`);
        });
    }
}
