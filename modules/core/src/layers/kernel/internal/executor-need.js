/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * When a process needs one executor more and when it can do with one fewer, by load.
 *
 * Need is time a thread stood ready while every open executor was busy, as a share of a window,
 * and it has to last: an executor is dear to open and a burst is over before one runs. One goes
 * after a long rest in which all were seldom busy at once - the time a thread would have waited
 * without it, the same need from the other side. How much ran says nothing: a thread that never
 * rests fills one executor and has no use for a second.
 */

/**
 * @typedef {Object} NeedRule
 * @property {number} windowMs
 * @property {number} share  the part of a window a thread waited that is need
 * @property {number} openAfter  for how many windows running
 * @property {number} closeAfter  how many windows running one must be spare
 * @property {number} keep  the part of `share` all may be busy at once then
 */

/** @type {Readonly<NeedRule>} `share` and `openAfter` are chosen, not measured yet. */
export const NEED_RULE = Object.freeze({ windowMs: 1000, share: 0.3, openAfter: 3,
    closeAfter: 30, keep: 0.5 });

const [FROM, WAITED, ALL_BUSY, SHARE, OVER, RESTED, COLUMNS] = [0, 1, 2, 3, 4, 5, 6];

/** @param {Readonly<NeedRule>} [rule] */
export function createExecutorNeed(rule = NEED_RULE){
    // In an array: added to at every slice, a variable a closure moves is a number made anew.
    const now = new Float64Array(COLUMNS);
    now[FROM] = -1;
    // Asked at every turn, so kept as an answer and not worked out.
    let wantsMore = false;
    return {
        /** Host ms a thread stood ready with every executor busy. @param {number} ms */
        waited(ms){
            now[WAITED] += ms;
        },
        /** Host ms every open executor ran a thread at once. @param {number} ms */
        allBusy(ms){
            now[ALL_BUSY] += ms;
        },
        /**
         * Ends the window once it is over, over an idle stretch as many as fitted in it.
         *
         * @param {number} at  the host's clock @param {number} open  executors, the process's own
         *     among them @param {boolean} opening  one asked for is on its way: what waits
         *     meanwhile is waiting for that one
         * @returns {boolean} whether a window ended
         */
        look(at, open, opening){
            if (now[FROM] < 0)
            {
                now[FROM] = at;
            }
            const took = at - now[FROM];
            const windows = Math.floor(took / rule.windowMs);
            if (windows < 1)
            {
                return false;
            }
            now[SHARE] = Math.min(1, now[WAITED] / took);
            now[OVER] = now[SHARE] >= rule.share && !opening ? now[OVER] + windows : 0;
            const spare = open > 1 && !opening
                && now[WAITED] + now[ALL_BUSY] < took * rule.share * rule.keep;
            wantsMore = now[OVER] >= rule.openAfter;
            now[RESTED] = spare ? now[RESTED] + windows : 0;
            now[FROM] = at;
            now[WAITED] = now[ALL_BUSY] = 0;
            return true;
        },
        /** Whether one more is needed. */
        wantsMore: ()=>wantsMore,
        /** Whether one can go. */
        wantsFewer: ()=>now[RESTED] >= rule.closeAfter,
        /** One was asked for or let go: both are counted afresh. */
        changed(){
            now[OVER] = now[RESTED] = 0;
            wantsMore = false;
        },
        /** The last window's share. */
        share: ()=>now[SHARE],
    };
}
