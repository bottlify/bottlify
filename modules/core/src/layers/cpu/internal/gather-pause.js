/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * When a run a page of which was away is asked whether all are home again. Its code reads slower
 * till then, for the rest of the game where nobody asks; and each change has it translated anew,
 * so a run that leaves again and again is asked later each time, and never given up.
 */

/** From its leaving to the first ask, and from an ask refused to the next, ms. */
const ASK_MS = 1000;
/** The longest a run that keeps leaving waits. */
const MOST_MS = 64_000;
/** A run whole for this many of its pauses has settled: its next leaving is as a first one. */
const SETTLED_PAUSES = 8;

export function createGatherPause(){
    let pause = ASK_MS;
    let leftAt = 0;
    let askedAt = 0;
    let wholeAt = -Infinity;
    return {
        /** A page of the run may be away from now on. @param {number} now */
        left(now){
            pause = now - wholeAt < pause * SETTLED_PAUSES ? Math.min(pause * 2, MOST_MS) : ASK_MS;
            leftAt = askedAt = now;
        },
        /** Whether to ask now, the ask counted as made. @param {number} now */
        due(now){
            if (now - leftAt < pause || now - askedAt < ASK_MS)
            {
                return false;
            }
            askedAt = now;
            return true;
        },
        /** Every page is home. @param {number} now */
        whole(now){
            wholeAt = now;
        },
    };
}
