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
 * again (`given` says which were given before).
 *
 * The bits are the process's, in memory every executor shares, and taken with
 * Atomics: whichever executor backs a frame takes it from the same RAM.
 *
 * @param {number} count  the RAM's frames
 * @param {{ used: Int32Array, dirty: Int32Array }} [bits]  a bit a frame each,
 *     shared: given now, and given once; arrays of this thread's own without
 */
export function createFrames(count, bits){
    const words = Math.ceil(count / 32);
    const used = bits?.used ?? new Int32Array(words);
    const dirty = bits?.dirty ?? new Int32Array(words);
    /** @param {Int32Array} set @param {number} frame */
    const isSet = (set, frame)=>(Atomics.load(set, frame >>> 5) & (1 << (frame & 31))) !== 0;
    /**
     * Takes `frame` where it is free: whether it was.
     * @param {number} frame
     */
    const claim = frame=>{
        const bit = 1 << (frame & 31);
        return (Atomics.or(used, frame >>> 5, bit) & bit) === 0;
    };
    /** @param {number} frame */
    const taken = frame=>({ frame,
        given: (Atomics.or(dirty, frame >>> 5, 1 << (frame & 31)) & (1 << (frame & 31))) !== 0 });
    return {
        /**
         * A frame for the space's frame `wanted`: that one where it is the RAM's
         * and free, else the lowest free; null where none is.
         *
         * @param {number} wanted
         * @returns {{ frame: number, given: boolean } | null}
         */
        take(wanted){
            if (wanted >= 0 && wanted < count && claim(wanted))
            {
                return taken(wanted);
            }
            for (let word = 0; word < words; word++)
            {
                for (let value = Atomics.load(used, word); value !== -1;
                    value = Atomics.load(used, word))
                {
                    // The word's lowest clear bit: ~w & (w + 1) keeps it alone.
                    const frame = word * 32 + 31 - Math.clz32(~value & (value + 1));
                    if (frame >= count)
                    {
                        return null;
                    }
                    if (claim(frame))
                    {
                        return taken(frame);
                    }
                }
            }
            return null;
        },
        /** Gives a frame back. @param {number} frame */
        give(frame){
            const bit = 1 << (frame & 31);
            if ((Atomics.and(used, frame >>> 5, ~bit) & bit) === 0)
            {
                throw new Error(`frames: 0x${frame.toString(16)} is not given`);
            }
        },
        /** Whether a frame is given. @param {number} frame */
        given: frame=>isSet(used, frame),
        /** How many are free. */
        free: ()=>{
            let given = 0;
            for (let word = 0; word < words; word++)
            {
                let value = Atomics.load(used, word);
                while (value !== 0)
                {
                    value &= value - 1;
                    given++;
                }
            }
            return count - given;
        },
    };
}
