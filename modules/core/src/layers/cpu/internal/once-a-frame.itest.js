/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the rule of hot code (`hot_starts.rs`, `decayHot`) makes of code that runs once a frame, and
 * of a load's. The counts are halved by what is interpreted: a row says how much its frame
 * interprets, and the halving is made shorter as its places are fewer than that.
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
/** The translated rest of a frame is made so many times shorter. */
const SHORTER = 32;
const HALVED_EVERY = 2 ** 26;
/** Frames before it is looked at, past two times the 64 a start is to be hot, and looked at. */
const WARM = 260, LOOKED = 10;
/** What a place's own instructions are, on the average. */
const PLACE_RUNS = 8.5;
const ALL = [97, 103];

/** @type {{ why: string, places: number, frame: number, interprets?: number, executors?: 1 | 2,
 *     changing?: boolean, warmWhile?: number,
 *     left: number[] }[]} */
const ROWS = [
    { why: 'a short frame', places: 200, frame: 1e6, left: [0, 1] },
    { why: 'a short frame on each of two executors', places: 400, frame: 1e6, executors: 2,
        left: [0, 1] },
    { why: 'a frame of a large game', places: 200, frame: 2e7, left: [0, 1] },
    { why: 'a frame 2 in 100 of whose time they are', places: 400, frame: 2e7, interprets: 10_000,
        left: [0, 1] },
    { why: 'a frame with 250,000 instructions of such', places: 400, frame: 2e7,
        interprets: 250_000, left: [0, 1] },
    // At 5 frames of 67 M a second, as Mono's code in a game of the kind: 15 times a second.
    { why: 'a third of a slow game\'s frame', places: 3000, frame: 2.2e7, interprets: 100_000,
        left: [0, 1] },
    // More than the 16,384 instructions the interpreter keeps, each read again: one of 220.
    { why: 'a frame that reads them again, as much as is asked', places: 3000, frame: 2.2e7,
        interprets: 100_000, warmWhile: 8192, left: [0, 1] },
    { why: 'a frame that reads them again, and more is asked', places: 3000, frame: 2.2e7,
        interprets: 100_000, warmWhile: 128, left: ALL },
    { why: 'a frame that keeps them read', places: 1000, frame: 2.2e7, interprets: 100_000,
        warmWhile: 8192, left: ALL },
    { why: 'a frame so long that the counts are halved by what all ran', places: 400,
        frame: 2e8, interprets: 250_000, left: ALL },
    { why: 'a frame that the halving outruns', places: 400, frame: 2e7, interprets: 1_200_000,
        left: ALL },
    { why: 'a short frame whose places two executors take in turns', places: 400, frame: 1e6,
        executors: 2, changing: true, left: [0, 1] },
    { why: 'a frame of little else', places: 12_000, frame: 0, left: [0, 1] },
];

for (const { why, left: [from, to], frame, places, interprets, warmWhile, ...of } of ROWS)
{
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        test(`${places} places run once in ${why}, ${bits}-bit: ${to < 2 ? 'translated'
            : 'interpreted for good'}`, async()=>{
            // A frame of fewer such places than the row's is as much shorter, and the halving.
            const part = interprets === undefined ? 1 : places * PLACE_RUNS / interprets;
            const island = await createIsland({ engineUrl, places, bits, ...of,
                frame: Math.round(interprets === undefined ? frame / SHORTER : frame * part),
                cork: { hotDecay: HALVED_EVERY * part, warmWhile } });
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

test('without `warmCode` a large game\'s frame outruns the halving', async()=>{
    const island = await createIsland({ engineUrl, places: 200, frame: 2e7 / SHORTER,
        cork: { warmCode: false, hotDecay: 2 ** 27 / SHORTER } });
    try
    {
        await island.run(WARM);
        const { by: [{ interpreted }] } = await island.run(LOOKED);
        assert.ok(interpreted > 0.97 * 200 * PLACE_RUNS, `${interpreted}`);
    }
    finally
    {
        await island.close();
    }
});
