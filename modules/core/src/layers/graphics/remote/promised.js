/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program wrote under a map it promised not to write again: Direct3D 10's and 11's
 * WRITE_DISCARD and WRITE_NO_OVERWRITE. It is lent where it lies with no page held and no copy
 * made, its frames alone kept in the memory: nobody writes there before it is read, the program
 * by its promise, a DISCARD because a storage is no buffer's next before that
 * (`seam/d3d10-ring.js`). A program may break its promise:
 * with the draw check on, a mark of what was lent is compared while it is unread, and a buffer
 * whose bytes changed is said, and lent as any other memory from then on.
 */

import { NumberList } from '../internal/number-list.js';

/** FNV-1a over a run of bytes, on from the one before. @param {number} mark @param {number} _done
 * @param {Uint8Array} bytes */
const marked = (mark, _done, bytes)=>{
    for (let at = 0; at < bytes.length; at++)
    {
        mark = Math.imul(mark ^ bytes[at], 0x01000193);
    }
    return mark;
};
const SEED = 0x811c9dc5;

/**
 * @param {{ lender: import('./lending.js').Lender, guest: import('../../../system/port.js').Port,
 *     checked: () => boolean, broken: (detail: string) => void }} options  `checked`: whether what
 *     is lent is compared
 */
export function createPromised({ lender, guest, checked, broken }){
    /** The ranges of the call being made, and those of their runs of frames. */
    const ranges = new NumberList();
    const runs = new NumberList();
    /** Whose promise is not believed. @type {WeakSet<object>} */
    const unkept = new WeakSet();
    /** What is compared: its owner, where it lies and the mark of what it held.
     * @type {{ of: object, address: number, length: number, mark: number }[]} */
    const kept = [];
    /** @param {number} address @param {number} length */
    const markOf = (address, length)=>guest.foldBytes(address, length, marked, SEED);
    /** Those read by now looked at no more, and those written over before it said. */
    const look = ()=>{
        for (let at = kept.length - 1; at >= 0; at--)
        {
            const { of, address, length, mark } = kept[at];
            const unread = lender.reader.reads(address, length) >= 0;
            if (unread && markOf(address, length) === mark)
            {
                continue;
            }
            kept[at] = kept[kept.length - 1];
            kept.pop();
            if (unread && !unkept.has(of))
            {
                unkept.add(of);
                broken(`${length} bytes at 0x${address.toString(16)} mapped with a promise not to`
                    + ' write them again were written before they were read: the pages of this'
                    + ' buffer are held from here on');
            }
        }
    };
    return {
        /**
         * A range a call reads, of a buffer.
         *
         * @param {object} of @param {number} address @param {number} length
         * @returns {boolean} false for a buffer whose promise was broken: lent as any other then
         */
        read(of, address, length){
            kept.length > 0 && look();
            if (unkept.has(of))
            {
                return false;
            }
            if (checked())
            {
                // cold: the draw check's.
                kept.push({ of, address, length, mark: markOf(address, length) });
            }
            const last = ranges.length - 2;
            if (last >= 0 && address >= ranges.at(last)
                && address <= ranges.at(last) + ranges.at(last + 1) + 0x1000)
            {
                // Storages one after another go as one.
                ranges.set(last + 1, Math.max(ranges.at(last + 1),
                    address + length - ranges.at(last)));
                return true;
            }
            ranges.push(address);
            ranges.push(length);
            return true;
        },
        /**
         * The call's ranges lent: each lend's address, length and slot on the caller's list.
         *
         * @param {NumberList} into @param {(address: number, length: number) => void} refused
         *     told each run that could not be: no slot is free, or its frame is out
         * @returns {number} the bytes lent
         */
        lend(into, refused){
            let bytes = 0;
            for (let at = 0; at < ranges.length; at += 2)
            {
                lender.pieces(ranges.at(at), ranges.at(at + 1), runs);
                for (let run = 0; run < runs.length; run += 2)
                {
                    const address = runs.at(run);
                    const length = runs.at(run + 1);
                    const slot = lender.lendKept(address, length, 'promised');
                    if (slot < 0)
                    {
                        refused(address, length);
                        continue;
                    }
                    into.push(address);
                    into.push(length);
                    into.push(slot);
                    bytes += length;
                }
            }
            ranges.clear();
            return bytes;
        },
        /** Whether the call reads any. */
        any: ()=>ranges.length > 0,
    };
}
