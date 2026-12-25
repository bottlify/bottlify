/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Places kept of blocks let go of, beside as many as there are blocks. */
const SPARE_PLACES = 64;

/**
 * How many bytes each block of a device's has, by its address. The heap hands the same addresses
 * out again and again, so one let go of keeps its place: a map whose entries come and go at every
 * frame makes its table, and each address past 2^30 a number, anew.
 */
export function createBlockSizes(){
    /** 0 for a block let go of. @type {Map<number, number>} */
    const sizes = new Map();
    let held = 0;
    return {
        /** @param {number} address @param {number} bytes */
        set(address, bytes){
            held += (bytes > 0 ? 1 : 0) - ((sizes.get(address) ?? 0) > 0 ? 1 : 0);
            sizes.set(address, bytes);
        },
        /** The bytes of one let go of, 0 for none there. @param {number} address */
        take(address){
            const bytes = sizes.get(address) ?? 0;
            if (bytes > 0)
            {
                held--;
                sizes.set(address, 0);
                if (sizes.size > held * 2 + SPARE_PLACES)
                {
                    prune();
                }
            }
            return bytes;
        },
        /** Places it keeps, of blocks there and let go of. */
        get places(){
            return sizes.size;
        },
    };

    /** Apart from `take`, which made what this closes over at every block. */
    function prune(){
        for (const [address, bytes] of sizes)
        {
            bytes === 0 && sizes.delete(address);
        }
    }
}
