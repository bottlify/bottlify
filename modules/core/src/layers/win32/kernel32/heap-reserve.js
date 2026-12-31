/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the frames a heap keeps for its next blocks are worth (`KEPT_FRAMES_LEAST`), for a report:
 * how many were used again, how many had been kept since each - a reserve of fewer would have
 * given it back by then, a bound from above, as some of those were used too - and how long each
 * had lain.
 */

const DEPTHS = Object.freeze([16, 32, 64, 128, 256, Infinity]);
const DEPTH_NAMES = Object.freeze(['to 16', 'to 32', 'to 64', 'to 128', 'to 256', 'more']);
const TIMES = Object.freeze([100, 1000, 10_000, 60_000, Infinity]);
const TIME_NAMES = Object.freeze(['to 0.1 s', 'to 1 s', 'to 10 s', 'to 60 s', 'longer']);

export function createHeapReserve(){
    const depths = new Float64Array(DEPTHS.length);
    const times = new Float64Array(TIMES.length);
    const sums = { kept: 0, most: 0, given: 0, old: 0, others: 0, rests: 0 };
    const began = performance.now();
    return {
        /** Frames kept, and how many there are now. @param {number} frames @param {number} now */
        kept(frames, now){
            sums.kept += frames;
            sums.most = Math.max(sums.most, now);
        },
        /** One used again. @param {number} later  kept since @param {number} ms  it had lain */
        used(later, ms){
            depths[placeIn(DEPTHS, later + 1)]++;
            times[placeIn(TIMES, ms)]++;
        },
        /** Given back past the bound. */
        gave(){
            sums.given++;
        },
        /** The program rested: the old ones were looked for. */
        rested(){
            sums.rests++;
        },
        /** Given back as no block wanted it for long. */
        aged(){
            sums.old++;
        },
        /** Given back as no heap's block was to lie there. */
        gaveWay(){
            sums.others++;
        },
        /** @param {number} now  how many are kept @param {number} oldestMs  how long the first was
         * @returns {Record<string, string | number>} */
        diagnostics(now, oldestMs){
            const used = depths.reduce(added, 0);
            // cold: a report's
            return {
                now, oldestMs, most: sums.most, kept: sums.kept, used, givenBack: sums.given,
                rests: sums.rests,
                givenOld: sums.old,
                givenWay: sums.others, seconds: Math.round((performance.now() - began) / 1000),
                usedByDepth: lineOf(DEPTH_NAMES, depths), usedAfter: lineOf(TIME_NAMES, times),
            };
        },
    };
}

/** @param {readonly number[]} bounds @param {number} value */
function placeIn(bounds, value){
    let place = 0;
    while (value > bounds[place])
    {
        place++;
    }
    return place;
}

/** @param {number} sum @param {number} one */
const added = (sum, one)=>sum + one;

/** cold: a report's. @param {readonly string[]} names @param {Float64Array} counts */
const lineOf = (names, counts)=>names.map((name, k)=>`${name} ${counts[k]}`).join('; ');
