/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which 4 KiB pages of the program's memory a played device was handed as
 * written, and when: what its watch (`watchWrites`) answers, as the engine's
 * write watch does for guest memory, so a dynamic buffer's upload is those
 * pages, not a comparison. Counts only, no bytes.
 *
 * Kept by MiB: each of its 4 KiB pages' last write, numbered from 1, and from
 * `LATEST` on each of its 64 KiB pages' latest, so a watch looks at a 64 KiB
 * page's sixteen only when that has moved since it last looked at all of
 * them. A draw reaches hundreds of a buffer's pages, nearly always none of
 * them written since the draw before. By MiB rather than one array over the
 * address space, which a 64-bit process's memory past 4 GiB would make most
 * of it.
 */

import { wholeAddress } from '../../../system/address.js';

/** Where in a MiB's stamps its 64 KiB pages' latest begin. */
const LATEST = 256;

export function createWriteStamps(){
    /** @type {Map<number, Uint32Array>} */
    const stamps = new Map();
    /** How many 64 KiB pages were ever written. */
    let reached = 0;
    let stamp = 0;
    return {
        /**
         * A write of `length` bytes at `address`, one stamp for all its pages.
         *
         * @param {number} address @param {number} length
         */
        mark(address, length){
            if (length <= 0)
            {
                return;
            }
            stamp++;
            const first = Math.floor(address / 0x1000);
            const last = Math.floor((address + length - 1) / 0x1000);
            const lastMiB = Math.floor(last / 256);
            for (let mib = Math.floor(first / 256); mib <= lastMiB; mib++)
            {
                let own = stamps.get(mib);
                if (!own)
                {
                    own = new Uint32Array(LATEST + 16);
                    stamps.set(mib, own);
                }
                const base = mib * 256;
                const low = Math.max(first, base) - base;
                const high = Math.min(last, base + 255) - base;
                own.fill(stamp, low, high + 1);
                for (let large = low >>> 4; large <= high >>> 4; large++)
                {
                    reached += own[LATEST + large] === 0 ? 1 : 0;
                    own[LATEST + large] = stamp;
                }
            }
        },
        /** The latest write to a 64 KiB page, 0 for none. @param {number} page */
        latestOf: page=>stamps.get(Math.floor(page / 16))?.[LATEST + page % 16] ?? 0,
        /** The stamp of the last write. */
        now: ()=>stamp,
        /** The bytes of every 64 KiB page ever written. */
        reached: ()=>reached * 0x10000,
        /** What the stamps take of the heap. */
        bytes: ()=>stamps.size * (LATEST + 16) * 4,
        /**
         * A watch over a range: its `take` answers the pages written since its
         * own last look at them, every page ever written at its first.
         *
         * @param {number} signed @param {number} length
         * @returns {{ take: (from: number, bytes: number) => number[] }}
         */
        watch(signed, length){
            const address = wholeAddress(signed);
            const first = Math.floor(address / 0x1000);
            const end = Math.floor((address + Math.max(length, 1) - 1) / 0x1000);
            const firstLarge = Math.floor(first / 16);
            /** The stamp of each page of the range when this watch last took it. */
            const seen = new Uint32Array(end - first + 1);
            /**
         * Each 64 KiB page's stamp when this watch last looked at all of
         * its pages in the range: one whose stamp still says that has
         * nothing new.
         */
            const looked = new Uint32Array(Math.floor(end / 16) - firstLarge + 1);
            return {
                take(signedFrom, bytes){
                    const from = wholeAddress(signedFrom);
                    /** @type {number[]} */
                    const taken = [];
                    const low = Math.max(first, Math.floor(from / 0x1000));
                    const high = Math.min(end,
                        Math.floor((from + Math.max(bytes, 1) - 1) / 0x1000));
                    const lastMiB = Math.floor(high / 256);
                    for (let mib = Math.floor(low / 256); mib <= lastMiB; mib++)
                    {
                        const own = stamps.get(mib);
                        // Never written: nothing to take.
                        if (own === undefined)
                        {
                            continue;
                        }
                        const base = mib * 256;
                        const lowHere = Math.max(low, base) - base;
                        const highHere = Math.min(high, base + 255) - base;
                        for (let large = lowHere >>> 4; large <= highHere >>> 4; large++)
                        {
                            const now = own[LATEST + large];
                            const at = mib * 16 + large - firstLarge;
                            if (now === looked[at])
                            {
                                continue;
                            }
                            const lowPage = Math.max(lowHere, large << 4);
                            const highPage = Math.min(highHere, (large << 4) + 15);
                            for (let page = lowPage; page <= highPage; page++)
                            {
                                const written = own[page];
                                if (written !== 0 && written !== seen[base + page - first])
                                {
                                    seen[base + page - first] = written;
                                    taken.push(base + page);
                                }
                            }
                            if (base + lowPage === Math.max(first, base + (large << 4))
                            && base + highPage === Math.min(end, base + (large << 4) + 15))
                            {
                                looked[at] = now;
                            }
                        }
                    }
                    return taken;
                },
            };
        },
    };
}
