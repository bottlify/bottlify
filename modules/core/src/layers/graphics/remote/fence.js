/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The program's memory an OpenGL call reads, lent to the played side where it
 * lies rather than copied into the batch, as a driver reads a source in place
 * and fences it: the whole pages of the read are lent (`lending.js`) and held
 * from the program's writes (`PageHold`, the memory layer's). A hold is over
 * once the played side is done with its lend (`settled`, one load); a write of
 * the program into a held page before that claims the lend, which stashes it
 * where the played side has not begun and waits out a read under way.
 */

/**
 * The fewest bytes of whole pages a read must cover to be lent: a smaller
 * one is copied, as are the parts of a read before its first whole page and
 * after its last. The pages a lend holds are the program's own data and
 * nothing beside it -- a heap block's header, the stack -- which it would
 * claim as often as it writes there.
 */
export const LEND_PAGES_LEAST = 16 << 10;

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
 */

/**
 * The lending side.
 *
 * @param {Object} options
 * @param {import('./lending.js').Lender} options.lender
 * @param {PageHold} options.pages
 * @param {number} [options.least]  `LEND_PAGES_LEAST`
 * @returns {Locker}
 *
 * @typedef {Object} Locker
 * @property {(address: number, length: number) => { address: number, length: number,
 *     slot: number }[] | null} lend
 *     the whole pages of the range, lent and held; null when they are fewer than
 *     the least or cannot be lent or held, and the range's bytes go as before. The
 *     parts of the range outside them are the caller's to send
 * @property {(address: number, length: number) => { address: number, length: number,
 *     slot: number } | null} lendWhole
 *     the range lent as it is, the pages it lies on held: the program's stores
 *     beside it on those pages wait for the read too. Null where it cannot be lent
 *     or held
 */
export function createLocker({ lender, pages, least = LEND_PAGES_LEAST }){
    /**
     * `[first, end)` held until the lend of `[address, address + length)` is read.
     *
     * @param {number} first @param {number} end @param {number} address @param {number} length
     */
    const held = (first, end, address, length)=>{
        let slot = -1;
        /** @type {HoldUntil} */
        const until = {
            settled: ()=>slot < 0 || lender.settled(slot),
            wait: ()=>slot < 0 || lender.claim(address, length),
        };
        // Held first: a lend is never left unsent, which would hold the stash after it.
        if (!pages.hold(first, end - first, until))
        {
            return -1;
        }
        slot = lender.lend(address, length);
        return slot;
    };
    return {
        lendWhole(address, length){
            if (length <= 0)
            {
                return null;
            }
            const slot = held(Math.floor(address / 4096) * 4096,
                Math.ceil((address + length) / 4096) * 4096, address, length);
            return slot < 0 ? null : { address, length, slot };
        },
        lend(address, length){
            const first = Math.ceil(address / 4096) * 4096;
            const end = Math.floor((address + length) / 4096) * 4096;
            if (end - first < least)
            {
                return null;
            }
            const slot = held(first, end, first, end - first);
            return slot < 0 ? null : [{ address: first, length: end - first, slot }];
        },
    };
}
