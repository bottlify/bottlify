/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the rule of hot code (`hot_starts.rs`, `decayHot`) makes of code that runs once a frame, and
 * of a load's. A frame is held against the counts' halving, which is made 32 times shorter here
 * and the frame with it: a frame of 1 M instructions is written 1 M and is 31 250 long.
 *
 * `left` is the share of the places' instructions still interpreted for good, in hundredths, from
 * and to. Code of every frame is worth a translation however long the frame and however many its
 * places, so each row that is not 0 is a fault of the rule, held here to be seen going: a rule that
 * mends one has its row say so.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createIsland } from '../island.fixture.js';

const engineUrl = new URL('../../../../../cork/src/index.js', import.meta.url).href;
const SHORTER = 32;
const HALVED_EVERY = 2 ** 27;
/** Frames before it is looked at, past two times the 64 a start is to be hot, and looked at. */
const WARM = 260, LOOKED = 10;
/** What a place's own instructions are, on the average. */
const PLACE_RUNS = 8.5;
const ALL = [97, 103];

/** @type {{ why: string, places: number, frame: number, executors?: 1 | 2, changing?: boolean,
 *     left: number[] }[]} */
const ROWS = [
    { why: 'a short frame', places: 200, frame: 1e6, left: [0, 1] },
    { why: 'a short frame on each of two executors', places: 400, frame: 1e6, executors: 2,
        left: [0, 1] },
    { why: 'a frame that the halving outruns', places: 200, frame: 3e6, left: ALL },
    { why: 'a frame of a large game', places: 200, frame: 2e7, left: ALL },
    { why: 'a short frame whose places two executors take in turns', places: 400, frame: 1e6,
        executors: 2, changing: true, left: ALL },
    { why: 'more places than wait to be hot again', places: 12_000, frame: 0, left: ALL },
];

for (const { why, left: [from, to], frame, places, ...of } of ROWS)
{
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        test(`${places} places run once in ${why}, ${bits}-bit: ${to < 2 ? 'translated'
            : 'interpreted for good'}`, async()=>{
            const island = await createIsland({ engineUrl, places, bits, ...of,
                frame: Math.round(frame / SHORTER), cork: { hotDecay: HALVED_EVERY
                    / (frame === 0 ? 1 : SHORTER) } });
            try
            {
                await island.run(WARM);
                const { by } = await island.run(LOOKED);
                const own = places / by.length * PLACE_RUNS / 100;
                for (const { interpreted } of by)
                {
                    const left = interpreted / own;
                    assert.ok(left >= from && left <= to, `${left.toFixed(1)} of a hundred`);
                }
            }
            finally
            {
                await island.close();
            }
        });
    }
}

/** A load's places, and the regions made of them that are let pass: where a slice ends amid one's
 * calls, it was hot in two. */
const LOADED = 2000, LET_PASS = LOADED / 100;

/** @type {[string, (island: Awaited<ReturnType<typeof createIsland>>) => Promise<unknown>][]} */
const LOADS = [
    ['calls 64 times on end', island=>island.load(64)],
    ['calls 500 times on end', island=>island.load(500)],
    ['goes through 60 times', island=>island.run(60)],
];
for (const [what, load] of LOADS)
{
    test(`code a load ${what} and never again is not translated`, async()=>{
        const island = await createIsland({ engineUrl, places: LOADED, frame: 0 });
        try
        {
            await load(island);
            const [{ regions, interpreted }] = await island.figures();
            assert.ok(interpreted > LOADED * 60 * PLACE_RUNS, 'the load ran');
            assert.ok(regions <= LET_PASS, `${regions} regions`);
        }
        finally
        {
            await island.close();
        }
    });
}
