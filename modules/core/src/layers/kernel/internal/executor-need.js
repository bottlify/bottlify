/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * When a process needs one executor more, and which of them it can do without, by load.
 *
 * One is opened once the time lost for want of it, by a thread that stood ready or by the one that
 * fills an executor, comes to what an opening costs. It fades, so scattered moments never add up.
 * One goes after a long rest of its own, next to nothing run on it or by who lives there.
 */

/** @typedef {Object} NeedRule
 * @property {number} windowMs  how often it is looked at
 * @property {number} opening  host ms lost that are worth an opening
 * @property {number} fade  in how many ms what was lost falls to a third (by e)
 * @property {number} closeAfter  how many windows running one must rest
 * @property {number} used  the part of a window from which one is in use
 */

/** @type {Readonly<NeedRule>} One opens in some 0.4 s. In play two games lost 20 to 60 % of each
 * second for want of it, from a level's first second on. At 5 s lost, and not while code was being
 * made, one came 26 s into the level. */
export const NEED_RULE = Object.freeze({ windowMs: 1000, opening: 400, fade: 10_000,
    closeAfter: 30, used: 0.01 });

/** The most executors a process has (`cpu.cores`). */
const MOST = 32;
const [FROM, WAITED, SHARE, LOST, CROWDED, CROWD, COMING, COLUMNS]
    = [0, 1, 2, 3, 4, 5, 6, 7];

/** @param {Readonly<NeedRule>} [rule] */
export function createExecutorNeed(rule = NEED_RULE){
    // In an array: added to at every slice, a variable a closure moves is a number made anew.
    const now = new Float64Array(COLUMNS);
    now[FROM] = -1;
    /** By executor: the host ms used in this window, and the windows it rested. */
    const usedMs = new Float64Array(MOST);
    const rested = new Float64Array(MOST);
    // Asked at every turn, so kept as an answer and not worked out. One that costs nothing is
    // wanted before anything was lost.
    let wantsMore = rule.opening <= 0;
    return {
        /** Host ms a thread stood ready with every executor busy. @param {number} ms */
        waited(ms){
            now[WAITED] += ms;
        },
        /** Host ms the thread that fills an executor could run and did not. @param {number} ms */
        crowded(ms){
            now[CROWDED] += ms;
        },
        /**
         * Host ms a thread ran on executor `index`, or one that lives there ran anywhere.
         * @param {number} index @param {number} ms
         */
        used(index, ms){
            usedMs[index] += ms;
        },
        /** Whether the window is over at `at`. @param {number} at */
        over(at){
            if (now[FROM] < 0)
            {
                now[FROM] = at;
            }
            return at - now[FROM] >= rule.windowMs;
        },
        /**
         * Ends the window once it is over; an idle stretch is as many as fitted in it.
         *
         * @param {number} at  the host's clock @param {{ index: number }[]} open  the executors
         *     past the process's own @param {boolean} opening  one asked for is on its way: what
         *     waits meanwhile is waiting for that one
         * @returns {boolean} whether a window ended
         */
        look(at, open, opening){
            if (!this.over(at))
            {
                return false;
            }
            const took = at - now[FROM];
            const windows = Math.floor(took / rule.windowMs);
            now[SHARE] = Math.min(1, now[WAITED] / took);
            now[CROWD] = Math.min(1, now[CROWDED] / took);
            // The greater of the two: a visitor's slice that keeps the filler waiting is in both.
            // What was lost while one was on its way was that one's, in the window it came in too.
            const coming = opening || now[COMING] === 1;
            now[COMING] = opening ? 1 : 0;
            now[LOST] = coming ? 0 : now[LOST] * Math.exp(-took / rule.fade)
                + took * (now[SHARE] > now[CROWD] ? now[SHARE] : now[CROWD]);
            wantsMore = !opening && now[LOST] >= rule.opening;
            for (let which = 0; which < open.length; which++)
            {
                const { index } = open[which];
                rested[index] = opening || usedMs[index] >= took * rule.used ? 0
                    : rested[index] + windows;
            }
            usedMs.fill(0);
            now[FROM] = at;
            now[WAITED] = 0;
            now[CROWDED] = 0;
            return true;
        },
        /** Whether one more is needed. */
        wantsMore: ()=>wantsMore,
        /** Whether executor `index` can go. @param {number} index */
        spare: index=>rested[index] >= rule.closeAfter,
        /** One was asked for or let go: all is counted afresh. */
        changed(){
            now[LOST] = 0;
            now[COMING] = 1;
            rested.fill(0);
            wantsMore = rule.opening <= 0;
        },
        /** Host ms lost for want of one more, faded. */
        lost: ()=>now[LOST],
        /** The last window's share of it by threads that stood ready, and by the filler. */
        share: ()=>now[SHARE],
        crowd: ()=>now[CROWD],
    };
}
