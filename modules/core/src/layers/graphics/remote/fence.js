/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a call hands the played side, lent to it where it lies rather than
 * copied into the batch, as a driver reads a source in place and fences it:
 * the range is lent (`lending.js`) as it is, and the pages it lies on held from
 * the program's stores (`PageHold`, the memory layer's). A hold is over once
 * the played side is done with its lend (`settled`, one load); a store into a
 * held page before that - the program's own data beside the range included -
 * claims the lend, which stashes it where the played side has not begun and
 * waits out a read under way.
 */

/**
 * @typedef {Object} PageHold
 * @property {(address: number, length: number, until: HoldUntil) => boolean} hold
 *     the pages, whole and page-aligned, held from the program's writes until
 *     `until` is settled; false when any of them cannot be (closed, outside the
 *     RAM), and then none is held
 */

/**
 * @typedef {Object} HoldUntil
 * @property {() => boolean} settled  whether the played side has read what is held
 * @property {() => boolean} wait     the held bytes made safe to write over: false
 *     when a read under way did not end in time
 * @property {string} [kind]  what was lent (`transport.lent`'s kind), for the waits' count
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
 * @property {(address: number, length: number, kind?: string) => { address: number,
 *     length: number, slot: number }[]} lendWhole
 *     the range lent as it lies, a lend each run of frames that lie together
 *     (`Lender.pieces`), the pages each lies on held; a piece missing where it cannot
 *     be lent or held, which the caller's call is fenced for
 */
export function createLocker({ lender, pages }){
    /** @param {number} address @param {number} length @param {string | undefined} kind */
    const lendOne = (address, length, kind)=>{
        const first = Math.floor(address / 4096) * 4096;
        const end = Math.ceil((address + length) / 4096) * 4096;
        let slot = -1;
        /** @type {HoldUntil} */
        const until = {
            settled: ()=>slot < 0 || lender.settled(slot),
            wait: ()=>slot < 0 || lender.claim(address, length),
            ...kind === undefined ? {} : { kind },
        };
        // Held first: a lend is never left unsent, which would hold the stash after it.
        if (!pages.hold(first, end - first, until))
        {
            return null;
        }
        slot = lender.lend(address, length);
        return slot < 0 ? null : { address, length, slot };
    };
    return {
        lendWhole(address, length, kind){
            /** @type {{ address: number, length: number, slot: number }[]} */
            const lent = [];
            if (length <= 0)
            {
                return lent;
            }
            const pieces = lender.pieces(address, length);
            for (let at = 0; at < pieces.length; at += 2)
            {
                const one = lendOne(pieces[at], pieces[at + 1], kind);
                if (one)
                {
                    lent.push(one);
                }
            }
            return lent;
        },
    };
}
