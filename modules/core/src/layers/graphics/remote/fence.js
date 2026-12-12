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
 * any more opens.
 */

/**
 * @typedef {Object} PageHold
 * @property {(address: number, length: number,
 *     reader: import('./lending.js').PageReader) => { lend: number } | null} hold
 *     the pages, whole and page-aligned, held from the program's writes while `reader`
 *     reads them: the hold, told the lend it is for (`lend`); null when any of them
 *     cannot be (closed, outside the RAM), and then none is held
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
 * @property {(address: number, length: number, kind?: string, ahead?: boolean) => {
 *     address: number, length: number, slot: number }[]} lendWhole
 *     the range lent as it lies, a lend each run of frames that lie together
 *     (`Lender.pieces`), the pages each lies on held; a piece missing where it cannot
 *     be lent or held, which the caller's call is fenced for. `ahead`: lent ahead of the
 *     call that reads it (`Lender.lend`)
 */
export function createLocker({ lender, pages }){
    /**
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
            return null;
        }
        const slot = lender.lend(address, length, kind, ahead);
        if (slot < 0)
        {
            return null;
        }
        // The hold's look at its pages is then one load until the lend is done.
        hold.lend = slot;
        return { address, length, slot };
    };
    return {
        lendWhole(address, length, kind, ahead = false){
            /** @type {{ address: number, length: number, slot: number }[]} */
            const lent = [];
            if (length <= 0)
            {
                return lent;
            }
            const pieces = lender.pieces(address, length);
            for (let at = 0; at < pieces.length; at += 2)
            {
                const one = lendOne(pieces[at], pieces[at + 1], kind, ahead);
                if (one)
                {
                    lent.push(one);
                }
            }
            return lent;
        },
    };
}
