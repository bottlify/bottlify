/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a run's blocks are brought back from the disk for: how much else was read since the last
 * read of the one that comes back, so that one run says how many of those would have stayed with
 * more blocks kept in memory (`cache.hotMost`).
 */

const MIB = 1 << 20;
/** The most blocks kept in memory a report answers for, in MiB; past the last, `past`. */
const KEPT_MIB = [32, 64, 128, 256];

/** @param {number} blockCount */
export function createAgain(blockCount){
    /** When each block was last read, counted in reads that go from one block to another. */
    const readAt = new Float64Array(blockCount);
    const lengths = new Float64Array(blockCount);
    let now = 0;
    let last = -1;
    /** By `KEPT_MIB`, bytes brought back that so much kept would have had, less is in each before. */
    const within = new Float64Array(KEPT_MIB.length + 1);
    let blocks = 0;
    let bytes = 0;
    return {
        /** Whether a read of block `index` goes on in that of the one before. @param {number} index */
        goesOn: index=>index === last,
        /**
         * Block `index` of `length` bytes is read; `cold`: it came back from the disk for it.
         *
         * @param {number} index @param {number} length @param {boolean} cold
         */
        read(index, length, cold){
            const before = readAt[index];
            if (cold && before > 0)
            {
                let since = length;
                for (let k = 0; k < blockCount; k++)
                {
                    since += readAt[k] > before ? lengths[k] : 0;
                }
                let k = 0;
                while (k < KEPT_MIB.length && since > KEPT_MIB[k] * MIB)
                {
                    k++;
                }
                within[k] += length;
                blocks++;
                bytes += length;
            }
            readAt[index] = ++now;
            lengths[index] = length;
            last = index;
        },
        /** Its memory was let go of: the next read of it is another, though it be the same block's. */
        ended(){
            last = -1;
        },
        /**
         * Of what came back again, the bytes so many MiB of blocks kept would have had.
         *
         * @returns {Record<string, number>}
         */
        figures(){
            /** @type {Record<string, number>} */
            const said = { blocks, bytes };
            let sum = 0;
            KEPT_MIB.forEach((mib, k)=>{
                sum += within[k];
                said[`within${mib}`] = sum;
            });
            return said;
        },
    };
}
