/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Copies of index lists in the run's memory, for the renderer in Rust: one a list kept across
 * frames (`kept-ranges.js`). A program that draws by new lists each frame lets a frame's worth of
 * them go at once and takes as many, and each was taken from the run's memory and given back. So
 * those let go of rest here for the next, by their size, a power of two.
 */

/** The bytes that rest at most. */
export const MOST_RESTED = 2 << 20;
const SHORTEST = 64;

/** A list's copy, and where the encoder has it: whose index room, from which index, of which use. */
class IndexCopy {
    /** @param {number} address @param {number} size */
    constructor(address, size){
        this.address = address;
        this.size = size;
        /** @type {any} */
        this.owner = null;
        this.first = 0;
        this.generation = 0;
        /** The one of its size that rested before it. @type {IndexCopy | undefined} */
        this.before = undefined;
    }
}

/**
 * @param {{ place: (bytes: number, options?: { name?: string }) => number,
 *     give: (address: number) => void }} run
 */
export function createIndexCopies(run){
    /** The last to rest of each size. @type {Map<number, IndexCopy | undefined>} */
    const rested = new Map();
    let bytes = 0;
    return {
        /**
         * Room for a list. Byte and short ones can end mid-word: a draw's storage is whole words.
         * @param {number} length  its bytes
         */
        take(length){
            const size = Math.max(SHORTEST, 2 ** Math.ceil(Math.log2(length)));
            const copy = rested.get(size);
            if (copy === undefined)
            {
                return new IndexCopy(run.place(size, { name: 'gl' }), size);
            }
            rested.set(size, copy.before);
            copy.before = undefined;
            bytes -= size;
            return copy;
        },
        /** @param {IndexCopy} copy  nobody's from here on */
        rest(copy){
            if (bytes + copy.size > MOST_RESTED)
            {
                run.give(copy.address);
                return;
            }
            copy.owner = null;
            copy.before = rested.get(copy.size);
            rested.set(copy.size, copy);
            bytes += copy.size;
        },
        /** All that rest go back to the run. */
        close(){
            // cold: once, as the context goes
            for (let copy of rested.values())
            {
                for (; copy; copy = copy.before)
                {
                    run.give(copy.address);
                }
            }
            // cold: once, as the context goes
            rested.clear();
            bytes = 0;
        },
    };
}
