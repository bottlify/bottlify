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
 * One writer, the process's thread, registers routines. The count doubles
 * as the generation readers check when an insertion moves earlier entries.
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
 * process's thread writes and every executor opens. Entries are ordered by start and
 * carry the greatest last byte up to that start, so an inner range never hides an outer
 * one. The last byte is inclusive to represent a routine ending at 2 ** 32.
 *
 * @param {import('../../../system/placed-words.js').PlacedWords} placed
 */
export function unbrokenTable(placed){
    const words = openWords(placed);
    /** First entry starting after the address. @param {number} address @param {number} high */
    const after = (address, high)=>{
        let low = 0;
        while (low < high)
        {
            const mid = (low + high) >>> 1;
            if (words.load(1 + mid * 2) >>> 0 <= address)
            {
                low = mid + 1;
            }
            else
            {
                high = mid;
            }
        }
        return low;
    };
    return {
        placed,
        /**
         * @param {number} address @param {number} length
         * @returns {boolean} false once the table is full: the range is then
         *     the process's own executor's alone
         */
        add(address, length){
            const start = address >>> 0;
            const bytes = length >>> 0;
            if (!bytes)
            {
                return true;
            }
            const count = words.load(0);
            if (count >= UNBROKEN_RANGES)
            {
                return false;
            }
            const at = after(start, count);
            const last = Math.min(start + bytes - 1, 0xffffffff);
            if (at < count)
            {
                // Keep all old ranges visible to a reader walking forwards. Duplicate
                // the tail before exposing it, then shift backwards, end before start:
                // each intermediate pair is a subset of a range still in the table.
                words.store(count * 2 + 1, words.load(count * 2 - 1));
                words.store(count * 2 + 2, words.load(count * 2));
                words.store(0, ~count);
                for (let i = (count - 1) * 2; i > at * 2; i -= 2)
                {
                    words.store(i + 2, words.load(i));
                    words.store(i + 1, words.load(i - 1));
                }
            }
            const end = at ? Math.max(words.load(at * 2) >>> 0, last) : last;
            words.store(2 + at * 2, end);
            words.store(1 + at * 2, start);
            for (let i = at * 2 + 4; i <= count * 2 + 2 && words.load(i) >>> 0 < end; i += 2)
            {
                words.store(i, end);
            }
            words.store(0, count + 1);
            return true;
        },
        /** @param {number} address */
        inside(address){
            const eip = address >>> 0;
            for (;;)
            {
                const count = words.load(0);
                if (count >= 0)
                {
                    const at = after(eip, count);
                    const found = at > 0 && eip <= words.load(at * 2) >>> 0;
                    if (words.load(0) === count)
                    {
                        return found;
                    }
                    continue;
                }
                // During a shift, walk towards the copies without waiting for
                // the writer. Retry if another insertion could have intervened.
                let at = 0;
                for (; at <= ~count; at++)
                {
                    if (words.load(at * 2 + 1) >>> 0 <= eip && eip <= words.load(at * 2 + 2) >>> 0)
                    {
                        break;
                    }
                }
                if (words.load(0) === count)
                {
                    return at <= ~count;
                }
            }
        },
        /** How many ranges it holds. */
        size(){
            const count = words.load(0);
            return count < 0 ? ~count : count;
        },
    };
}
