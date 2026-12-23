/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * run-strays - when a flat process's code gives way to the frame table, by what it leaves to
 * the interpreter for accesses its one run does not have (`flatSpace`).
 *
 * A frame whose home another holds lies elsewhere until that one goes, and then comes home:
 * worth waiting for. Memory with no home - past the run, or a page's second address - never
 * will be found, and nothing is waited for.
 */

/** What may be left within a second, in the interpreter's instructions: a fifth of the time,
 * where the table's reads take a tenth. An exit and coming back count as so many. */
export const STRAYED_MOST = 2_000_000;
export const STRAY_EXIT = 8;
const SECOND_MS = 1000;
/** How long so much may be left while some frame may yet come home. */
export const HOMES_WAIT_MS = 5000;

/**
 * @param {() => number} now  milliseconds
 * @param {() => number} strays  the frames off their homes that go there as those come free
 * @returns {{ note(ran: number): string | null }}  told of each access left, by the
 *     instructions the interpreter ran for it: why the run is to be left now, or null
 */
export function createRunStrays(now, strays){
    /** What was left since `since`, less than `STRAYED_MOST` of it. */
    let left = 0;
    let since = 0;
    /** Since when every second had too much, and the last that had. */
    let from = 0;
    let last = -Infinity;
    return {
        note(ran){
            if (left === 0)
            {
                since = now();
            }
            left += STRAY_EXIT + ran;
            if (left < STRAYED_MOST)
            {
                return null;
            }
            left = 0;
            const at = now();
            if (at - since >= SECOND_MS)
            {
                return null;
            }
            if (since - last >= SECOND_MS)
            {
                from = since;
            }
            last = at;
            const away = strays();
            if (away === 0)
            {
                return 'too many accesses within a second to memory that has no place in its run';
            }
            return at - from < HOMES_WAIT_MS ? null
                : `too many accesses within a second, for ${Math.round((at - from) / 1000)} s, with`
                    + ` ${away} of its frames kept from their homes by what others have there`;
        },
    };
}
