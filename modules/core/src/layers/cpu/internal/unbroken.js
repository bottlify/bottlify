/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The routines of the host's that no slice ends inside (the kernel's
 * `atomicCode`), as every executor of a process reads them. A thread taken off
 * an executor in the middle of one -- a command record reserved and not yet
 * finished -- holds back every record after it until it runs again, for good
 * if it is suspended there; so an executor that ends a thread's run inside one
 * runs it on to the routine's end first, as the process's own does.
 *
 * One writer, the process's thread, appends; the executors read. A range is
 * written before the count that shows it.
 */

import { openWords } from '@bottlify/cellar';

/** Ranges the table holds: a routine block per device and per library, and room to spare. */
const UNBROKEN_RANGES = 4096;
/** Its words: the count, then each range's start and end. */
export const UNBROKEN_WORDS = 1 + UNBROKEN_RANGES * 2;

/**
 * How a run that ended inside one goes on: a step at a time, each ending at the
 * first place translated code looks at its budget -- a back edge, a region's
 * exit -- so it stops at the routine's `ret` rather than run past it into the
 * next call to one, a program's setters coming one after another (a step of
 * hundreds, and even of 32 past a routine with a loop, ended inside the next);
 * as many steps as the longest such routine's loop takes, a bound should one
 * ever wait.
 */
export const UNBROKEN_STEP = 1;
export const UNBROKEN_STEPS = 4096;

/**
 * The table over its place in the run's memory (`placeWords`, `UNBROKEN_WORDS`), which the
 * process's thread writes and every executor's opens: Cellar's words, the ranges a body
 * written plain before the count (word 0) that shows them is stored.
 *
 * @param {import('../../../system/placed-words.js').PlacedWords} placed
 */
export function unbrokenTable(placed){
    const words = openWords(placed);
    // [count, start, end, start, end, ...], unsigned addresses read as such.
    const { view } = words;
    const count = ()=>words.load(0);
    return {
        placed,
        /**
         * @param {number} address @param {number} length
         * @returns {boolean} false once the table is full: the range is then
         *     the process's own executor's alone
         */
        add(address, length){
            const at = count();
            if (at >= UNBROKEN_RANGES)
            {
                return false;
            }
            view[1 + at * 2] = address;
            view[2 + at * 2] = (address >>> 0) + (length >>> 0);
            words.store(0, at + 1);
            return true;
        },
        /** @param {number} address */
        inside(address){
            const eip = address >>> 0;
            const ranges = count();
            for (let at = 0; at < ranges; at++)
            {
                if (eip >= view[1 + at * 2] >>> 0 && eip < view[2 + at * 2] >>> 0)
                {
                    return true;
                }
            }
            return false;
        },
        /** How many ranges it holds. */
        size: count,
    };
}
