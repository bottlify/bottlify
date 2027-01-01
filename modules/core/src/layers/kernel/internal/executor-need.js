/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * When a process needs one executor more, and which of them it can do without, by load.
 *
 * Need is time a thread stood ready while every open executor was busy, as a share of a window,
 * and it has to last, as one is dear to open: most of a short window, which is a game's load
 * with its picture still, or a good share of several long ones. One goes after a long rest of its
 * own: next to nothing ran on it, nor did the threads that live there. That the others were idle
 * says nothing: a game whose own executor played its graphics between turns lost one so.
 */

/**
 * @typedef {Object} NeedRule
 * @property {number} windowMs
 * @property {number} share  the part of a window a thread waited that is need
 * @property {number} openAfter  for how many windows running
 * @property {number} atOnceMs  a short window, of which
 * @property {number} atOnceShare  such a part that a thread waited opens one at once
 * @property {number} closeAfter  how many windows running one must rest
 * @property {number} used  the part of a window from which one is in use
 */

/**
 * `used`, `share` and the windows are chosen. `atOnceShare` lies midway between the least a game's
 * load that needs one more came to, 0.64 to 0.84 (Call of Duty 4, seven loads), and the most of a
 * game that one executor is enough for, 0.35 (Warcraft 3, three runs). At 0.6 one load in six got
 * its executor two seconds late.
 * @type {Readonly<NeedRule>}
 */
export const NEED_RULE = Object.freeze({ windowMs: 1000, share: 0.3, openAfter: 3,
    atOnceMs: 250, atOnceShare: 0.5, closeAfter: 30, used: 0.01 });

/** The most executors a process has (`cpu.cores`). */
const MOST = 32;
const [FROM, WAITED, SHARE, OVER, SHORT_FROM, SHORT_WAITED, SHORT_MOST, COLUMNS]
    = [0, 1, 2, 3, 4, 5, 6, 7];

/** @param {Readonly<NeedRule>} [rule] */
export function createExecutorNeed(rule = NEED_RULE){
    // In an array: added to at every slice, a variable a closure moves is a number made anew.
    const now = new Float64Array(COLUMNS);
    now[FROM] = -1;
    now[SHORT_FROM] = -1;
    /** By executor: the host ms used in this window, and the windows it rested. */
    const usedMs = new Float64Array(MOST);
    const rested = new Float64Array(MOST);
    // Asked at every turn, so kept as an answer and not worked out.
    let wantsMore = false;
    return {
        /** Host ms a thread stood ready with every executor busy. @param {number} ms */
        waited(ms){
            now[WAITED] += ms;
            now[SHORT_WAITED] += ms;
        },
        /**
         * Host ms a thread ran on executor `index`, or one that lives there ran anywhere.
         * @param {number} index @param {number} ms
         */
        used(index, ms){
            usedMs[index] += ms;
        },
        /**
         * Ends the short window once it is over, and wants one more where a thread waited most
         * of it. @param {number} at  the host's clock @param {boolean} opening  as `look`'s
         */
        glance(at, opening){
            const took = at - now[SHORT_FROM];
            if (!opening && now[SHORT_FROM] >= 0)
            {
                if (took < rule.atOnceMs)
                {
                    return;
                }
                const waited = Math.min(1, now[SHORT_WAITED] / took);
                now[SHORT_MOST] = Math.max(now[SHORT_MOST], waited);
                if (waited >= rule.atOnceShare)
                {
                    now[SHARE] = waited;
                    // As if it had been so for as long as it takes, till a long window says else.
                    now[OVER] = rule.openAfter;
                    wantsMore = true;
                }
            }
            // While one is on its way the window begins over: what waits then waits for that one.
            now[SHORT_FROM] = at;
            now[SHORT_WAITED] = 0;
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
            now[OVER] = now[SHARE] >= rule.share && !opening ? now[OVER] + windows : 0;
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
            return true;
        },
        /** Whether one more is needed. */
        wantsMore: ()=>wantsMore,
        /** Whether executor `index` can go. @param {number} index */
        spare: index=>rested[index] >= rule.closeAfter,
        /** One was asked for or let go: all is counted afresh. */
        changed(){
            now[OVER] = 0;
            now[SHORT_WAITED] = 0;
            rested.fill(0);
            wantsMore = false;
        },
        /** The last window's share. */
        share: ()=>now[SHARE],
        /** The largest of a short window ever: how near a program came to one more, or how far
         * past it, for whoever chooses `atOnceShare`. */
        shortMost: ()=>now[SHORT_MOST],
    };
}
