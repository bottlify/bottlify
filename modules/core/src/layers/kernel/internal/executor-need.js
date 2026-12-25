/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * When a process needs one executor more, and which of them it can do without, by load.
 *
 * Need is time a thread stood ready while every open executor was busy, or the one that fills an
 * executor was kept from it by what else that one does - graphics played between turns, short
 * visitors. It has to last, as an executor is dear to open. One goes after a long rest of its own:
 * next to nothing ran on it, nor did the threads that live there. That the others were idle says
 * nothing: a game's main thread filled one, the process's own playing its graphics, and lost it.
 */

/**
 * @typedef {Object} NeedRule
 * @property {number} windowMs
 * @property {number} share  the part of a window a thread waited that is need
 * @property {number} crowd  the part the thread that fills an executor was kept from it
 * @property {number} openAfter  for how many windows running either
 * @property {number} closeAfter  how many windows running one must rest
 * @property {number} used  the part of a window from which one is in use
 */

/** @type {Readonly<NeedRule>} Chosen, not measured yet. */
export const NEED_RULE = Object.freeze({ windowMs: 1000, share: 0.3, crowd: 0.1, openAfter: 3,
    closeAfter: 30, used: 0.01 });

/** The most executors a process has (`cpu.cores`). */
const MOST = 32;
const [FROM, WAITED, SHARE, OVER, CROWDED, CROWD, COLUMNS] = [0, 1, 2, 3, 4, 5, 6];

/** @param {Readonly<NeedRule>} [rule] */
export function createExecutorNeed(rule = NEED_RULE){
    // In an array: added to at every slice, a variable a closure moves is a number made anew.
    const now = new Float64Array(COLUMNS);
    now[FROM] = -1;
    /** By executor: the host ms used in this window, and the windows it rested. */
    const usedMs = new Float64Array(MOST);
    const rested = new Float64Array(MOST);
    // Asked at every turn, so kept as an answer and not worked out.
    let wantsMore = false;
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
         * Ends the window once it is over, over an idle stretch as many as fitted in it.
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
            now[OVER] = (now[SHARE] >= rule.share || now[CROWD] >= rule.crowd) && !opening
                ? now[OVER] + windows : 0;
            wantsMore = now[OVER] >= rule.openAfter;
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
            now[OVER] = 0;
            rested.fill(0);
            wantsMore = false;
        },
        /** The last window's share, and the filler's (`crowded`). */
        share: ()=>now[SHARE],
        crowd: ()=>now[CROWD],
    };
}
