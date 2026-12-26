/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The graphics devices' command rings, played between the engine's turns, and whether the next
 * turn is to end the sooner for them: a program on another executor fills its ring with no word
 * to this thread, which sleeps through it. Only a program whose ring was played pays for that.
 */

/** How many turns after one that played a ring look at it soon again: a frame's work. */
export const RING_TURNS = 32;

/** @param {() => number} drain  plays the rings that hold much, and answers how many it played */
export function createRingLooks(drain){
    let left = 0;
    return {
        play(){
            left = drain() > 0 ? RING_TURNS : Math.max(0, left - 1);
        },
        /** Whether a ring was played lately (`runOnce`'s `soon`). */
        soon: ()=>left > 0,
    };
}
