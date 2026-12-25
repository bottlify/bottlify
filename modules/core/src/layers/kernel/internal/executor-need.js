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
 * Nor while the program's code is still being made, as at a load: the new one makes it all again.
 * One goes after a long rest of its own, next to nothing run on it or by who lives there.
 */

/** @typedef {Object} NeedRule
 * @property {number} windowMs  how often it is looked at
 * @property {number} opening  host ms lost that are worth an opening
 * @property {number} fade  in how many ms what was lost falls to a third (by e)
 * @property {number} newCode  the part of all code, made in `newCodeOver` windows, that is a load
 * @property {number} newCodeOver @property {number} newCodeLeast  and the bytes it is at least
 * @property {number} newCodeWait  the windows after which what was lost decides alone
 * @property {number} closeAfter  how many windows running one must rest
 * @property {number} used  the part of a window from which one is in use
 */

/** @type {Readonly<NeedRule>} An opening made a game's load 4 to 5 s longer, measured: the new one
 * translates again what the first has. A steady loss of 8 % comes to that in the end. Of the code
 * made, ten seconds of two games' loads were 5 % and more, of their play under 2 %; a load may
 * go on for a minute after enough was lost. What it costs is bytes of code to make again: the
 * least of those ten seconds was 2.7 MB, and a program of a few hundred KB waits for nothing. */
export const NEED_RULE = Object.freeze({ windowMs: 1000, opening: 5000, fade: 60_000,
    newCode: 0.04, newCodeOver: 10, newCodeLeast: 1 << 20, newCodeWait: 120, closeAfter: 30,
    used: 0.01 });

/** The most executors a process has (`cpu.cores`). */
const MOST = 32;
const [FROM, WAITED, SHARE, LOST, CROWDED, CROWD, NEW_CODE, HELD_OFF, COLUMNS]
    = [0, 1, 2, 3, 4, 5, 6, 7, 8];

/** @param {Readonly<NeedRule>} [rule] */
export function createExecutorNeed(rule = NEED_RULE){
    // In an array: added to at every slice, a variable a closure moves is a number made anew.
    const now = new Float64Array(COLUMNS);
    now[FROM] = -1;
    /** By executor: the host ms used in this window, and the windows it rested. */
    const usedMs = new Float64Array(MOST);
    const rested = new Float64Array(MOST);
    /** The code made by each of the last windows' ends, the oldest first. */
    const madeBy = new Float64Array(rule.newCodeOver);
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
         * @param {number} [made]  the bytes of code made so far @param {number} [ready]  and
         *     those taken ready, which a program started before has nearly all of
         * @returns {boolean} whether a window ended
         */
        look(at, open, opening, made = 0, ready = 0){
            if (!this.over(at))
            {
                return false;
            }
            const took = at - now[FROM];
            const windows = Math.floor(took / rule.windowMs);
            now[SHARE] = Math.min(1, now[WAITED] / took);
            now[CROWD] = Math.min(1, now[CROWDED] / took);
            // The greater of the two: a visitor's slice that keeps the filler waiting is in both.
            now[LOST] = opening ? 0 : now[LOST] * Math.exp(-took / rule.fade)
                + took * (now[SHARE] > now[CROWD] ? now[SHARE] : now[CROWD]);
            const fresh = made - madeBy[0];
            now[NEW_CODE] = fresh >= rule.newCodeLeast ? fresh / (made + ready) : 0;
            // An idle stretch made none: its windows all end with what there is.
            madeBy.copyWithin(0, Math.min(windows, madeBy.length));
            madeBy.fill(made, Math.max(0, madeBy.length - windows));
            const enough = !opening && now[LOST] >= rule.opening;
            now[HELD_OFF] = enough ? now[HELD_OFF] + windows : 0;
            wantsMore = enough && (rule.opening <= 0 || now[NEW_CODE] < rule.newCode
                || now[HELD_OFF] > rule.newCodeWait);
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
            now[HELD_OFF] = 0;
            rested.fill(0);
            wantsMore = rule.opening <= 0;
        },
        /** Host ms lost for want of one more, faded. */
        lost: ()=>now[LOST],
        /** For how many windows an opening that was lost for waits on new code. */
        heldOff: ()=>Math.max(0, now[HELD_OFF] - 1),
        /** The part of all code that the last windows made, 0 where that is too little to matter. */
        newCode: ()=>now[NEW_CODE],
        /** The last window's share of it by threads that stood ready, and by the filler. */
        share: ()=>now[SHARE],
        crowd: ()=>now[CROWD],
    };
}
