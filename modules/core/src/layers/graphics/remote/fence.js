/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { NumberList } from '../internal/number-list.js';

/**
 * The graphics worker reads a lent range in place while its pages are held.
 * A guest write anywhere on a held page asks the lender to stash pending
 * reads and wait for active ones. The page reopens after its last reader.
 * If a store can skip the page check, as on some stacks, the lender stashes
 * the range immediately; so it does a range no longer than `SHORT` where the played side reads
 * nothing beside what it is lent (`alone`), and one the program writes again soon after each
 * lend, which spares the write its fault.
 */

/**
 * @typedef {Object} PageHold
 * @property {(address: number, length: number,
 *     reader: import('./lending.js').PageReader, anyway?: boolean, short?: boolean) =>
 *     { lend: number, untested?: boolean, rewritten?: boolean } | null} hold
 *     Hold all the aligned pages for the reader. Assign the lend to the returned
 *     handle. An untested store path returns `untested`, an unavailable page
 *     returns null, and a range written again soon, or `short`, returns `rewritten`
 *     unless it is to be held `anyway`. None of these holds any pages.
 */

/**
 * The longest range copied as it is lent where its pages cannot be held: the copies of a longer one
 * would take the room the program's own pages want, and its call waits for the reader.
 */
const COPIED_MOST = 1 << 20;
const PAST_COPIED = 'pages not held, past 1 MiB';

/**
 * A range copied as it is lent, whatever its pages: less than holding them costs, before the fault
 * of a store beside it on the page, some 75 us. Lent and read, with no store: 1 KB 425 ns to 755,
 * 16 KB 491 to 757; level between 24 and 48 KB in warm memory (node 24), so not past this.
 */
export const SHORT = 16384;

/**
 * The lending side.
 *
 * @param {Object} options
 * @param {import('./lending.js').Lender} options.lender
 * @param {PageHold} options.pages
 * @param {boolean} [options.alone]  the played side reads the bytes it is lent and none beside
 *     them: one that reads its pages again whole has the bytes beside from the hold alone
 * @returns {Locker}
 *
 * @typedef {Object} Locker
 * @property {(address: number, length: number, kind: string | undefined,
 *     into: import('../internal/number-list.js').NumberList,
 *     ahead?: boolean) => number} lendWhole
 *     the range lent as it lies (`ahead` of the call that reads it: `Lender.lend`), a lend
 *     each run of frames that lie together (`Lender.pieces`), the pages each lies on held:
 *     each lend's address, length and slot put on the caller's list, and the bytes lent
 *     answered; a piece missing where it cannot be lent or held, which the caller's call
 *     is fenced for
 * @property {() => string} why  why the last piece missing was, in a report's words
 */
export function createLocker({ lender, pages, alone = false }){
    /** The runs of the range `lendWhole` lends, kept from call to call. */
    const runs = new NumberList();
    let why = '';
    /**
     * The lend's slot, or -1 where it cannot be lent or held.
     *
     * @param {number} address @param {number} length @param {string | undefined} kind
     * @param {boolean} ahead @param {boolean} copied  where it cannot be held
     */
    const lendOne = (address, length, kind, ahead, copied)=>{
        const first = Math.floor(address / 4096) * 4096;
        const end = Math.ceil((address + length) / 4096) * 4096;
        // Held first: a store between the lend and the hold would change what is lent.
        const short = alone && length <= SHORT;
        let hold = pages.hold(first, end - first, lender.reader, false, short);
        if (hold?.rewritten)
        {
            const slot = lender.lend(address, length, kind, ahead, true);
            if (slot >= 0)
            {
                return slot;
            }
            // No room for its copy now: held, as any other.
            hold = pages.hold(first, end - first, lender.reader, true, short);
        }
        if (hold === null && !copied)
        {
            why = PAST_COPIED;
            return -1;
        }
        if (hold === null || hold.untested)
        {
            // No hold stops the program's next store there: the lend is stashed at once, the copy
            // a store's claim would have made. Fenced instead, the program waited for the other
            // thread at every draw from a page away from its home.
            return lender.lend(address, length, kind, ahead, true);
        }
        const slot = lender.lend(address, length, kind, ahead);
        if (slot >= 0)
        {
            // The hold's look at its pages is then one load until the lend is done.
            hold.lend = slot;
        }
        return slot;
    };
    return {
        lendWhole(address, length, kind, into, ahead = false){
            if (length <= 0)
            {
                return 0;
            }
            let bytes = 0;
            why = '';
            lender.pieces(address, length, runs);
            for (let at = 0; at < runs.length; at += 2)
            {
                const run = runs.at(at + 1);
                // The first begins where the range does: the number given, not one made of it.
                const start = at === 0 ? address : runs.at(at);
                const slot = lendOne(start, run, kind, ahead, length <= COPIED_MOST);
                if (slot >= 0)
                {
                    into.push(start);
                    into.push(run);
                    into.push(slot);
                    bytes += run;
                }
                else if (why === '')
                {
                    why = lender.whyRefused();
                }
            }
            return bytes;
        },
        why: ()=>why,
    };
}
