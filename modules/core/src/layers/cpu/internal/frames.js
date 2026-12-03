/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The RAM's frames, where a 32-bit process's space is larger than its RAM
 * (`roadmap/mmu.md`, step 7.5): the space is the program's 2 GiB and the RAM
 * the bottle, so a 64 KiB frame of the space is backed by any frame of the RAM.
 * One whose own number is free takes it - the space below the RAM's end then
 * lies where it is, a stack or an image one run - and any other the lowest
 * free one. A frame given back is free again; the caller zeroes one it takes
 * again (`taken` says which were given before).
 *
 * @param {number} count  the RAM's frames
 */
export function createFrames(count){
    /** One bit a frame, set where it is given. */
    const used = new Uint32Array(Math.ceil(count / 32));
    /** Set where a frame was given once, so its bytes may not be zero. */
    const dirty = new Uint32Array(used.length);
    let free = count;
    /** Where the search for a free frame starts: none below it is free. */
    let lowest = 0;
    /** @param {Uint32Array} bits @param {number} frame */
    const isSet = (bits, frame)=>(bits[frame >>> 5] & (1 << (frame & 31))) !== 0;
    /** @param {number} frame */
    const take = frame=>{
        used[frame >>> 5] |= 1 << (frame & 31);
        free--;
        const given = isSet(dirty, frame);
        dirty[frame >>> 5] |= 1 << (frame & 31);
        return given;
    };
    return {
        /**
         * A frame for the space's frame `wanted`: that one where it is the RAM's
         * and free, else the lowest free; -1 where none is.
         *
         * @param {number} wanted
         * @returns {{ frame: number, given: boolean } | null}
         */
        take(wanted){
            if (wanted >= 0 && wanted < count && !isSet(used, wanted))
            {
                return { frame: wanted, given: take(wanted) };
            }
            for (let word = lowest >>> 5; word < used.length; word++)
            {
                if (used[word] === 0xffffffff)
                {
                    continue;
                }
                // The word's lowest clear bit: ~w & (w + 1) keeps it alone.
                const frame = word * 32 + 31 - Math.clz32(~used[word] & (used[word] + 1));
                if (frame >= count)
                {
                    break;
                }
                lowest = frame;
                return { frame, given: take(frame) };
            }
            return null;
        },
        /** Gives a frame back. @param {number} frame */
        give(frame){
            if (!isSet(used, frame))
            {
                throw new Error(`frames: 0x${frame.toString(16)} is not given`);
            }
            used[frame >>> 5] &= ~(1 << (frame & 31));
            free++;
            lowest = Math.min(lowest, frame);
        },
        /** Whether a frame is given. @param {number} frame */
        given: frame=>isSet(used, frame),
        /** How many are free. */
        free: ()=>free,
    };
}
