/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a call hands the played side, lent to it where it lies rather than
 * copied into the batch, as a driver reads a source in place and fences it:
 * the range is lent (`lending.js`) as it is, and the pages it lies on held from
 * the program's stores (`PageHold`, the memory layer's). A store into a held
 * page - the program's own data beside the range included - asks the lender
 * whether a lend reads it in place and claims it, which stashes it where the
 * played side has not begun and waits out a read under way; a page nothing reads
 * any more opens. Pages whose stores no hold would stop (a thread's stack while
 * stores through esp go untested) are not held: a range there is stashed at once.
 */

/**
 * @typedef {Object} PageHold
 * @property {(address: number, length: number,
 *     reader: import('./lending.js').PageReader) => { lend: number, untested?: boolean }
 *     | null} hold
 *     the pages, whole and page-aligned, held from the program's writes while `reader`
 *     reads them: the hold, told the lend it is for (`lend`); one `untested` where a store
 *     there would not stop at a hold (a thread's stack while stores through esp test no
 *     page), none held; null when any of them cannot be (closed, outside the RAM), and
 *     then none is held
 */

/**
 * The lending side.
 *
 * @param {Object} options
 * @param {import('./lending.js').Lender} options.lender
 * @param {PageHold} options.pages
 * @returns {Locker}
 *
 * @typedef {Object} Locker
 * @property {(address: number, length: number, kind: string | undefined,
 *     into: number[], ahead?: boolean) => number} lendWhole
 *     the range lent as it lies (`ahead` of the call that reads it: `Lender.lend`), a lend
 *     each run of frames that lie together (`Lender.pieces`), the pages each lies on held:
 *     each lend's address, length and slot put on the caller's array, and the bytes lent
 *     answered; a piece missing where it cannot be lent or held, which the caller's call
 *     is fenced for
 */
export function createLocker({ lender, pages }){
    /** The runs of the range `lendWhole` lends, kept from call to call. @type {number[]} */
    const runs = [];
    /**
     * The lend's slot, or -1 where it cannot be lent or held.
     *
     * @param {number} address @param {number} length @param {string | undefined} kind
     * @param {boolean} ahead
     */
    const lendOne = (address, length, kind, ahead)=>{
        const first = Math.floor(address / 4096) * 4096;
        const end = Math.ceil((address + length) / 4096) * 4096;
        // Held first: a store between the lend and the hold would change what is lent.
        const hold = pages.hold(first, end - first, lender.reader);
        if (hold === null)
        {
            return -1;
        }
        if (hold.untested)
        {
            // No hold would stop the program's next store there: the lend is stashed at
            // once, the copy a store's claim would have made.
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
            const pieces = lender.pieces(address, length, runs);
            for (let at = 0; at < pieces.length; at += 2)
            {
                const slot = lendOne(pieces[at], pieces[at + 1], kind, ahead);
                if (slot >= 0)
                {
                    into.push(pieces[at], pieces[at + 1], slot);
                    bytes += pieces[at + 1];
                }
            }
            return bytes;
        },
    };
}
