/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the draws read of the buffers a program may write while they are drawn from, where it lies
 * as the graphics thread makes them, compared with its own copy, which what was lent of them is in
 * by then (`graphics.ringReads: 'compare'`, `roadmap/ring-read-in-place.md`): whether the thread
 * may read them itself, with nothing lent, and how many bytes it would look at.
 */

/** D3DUSAGE_DYNAMIC. */
export const DYNAMIC = 0x200;

export const drawReads = {
    /** Raised by the first run of a ring to be compared (`ring-reads.js`). */
    on: false,
    reads: 0,
    bytes: 0,
    /** Reads whose bytes were others, how many bytes from the first to the last, and the first. */
    others: 0,
    otherBytes: 0,
    first: '',
    /** Reads of what lay in no one place, or was out on the disk. */
    apart: 0,
    line(){
        return this.reads === 0 ? '' : `draws read ${this.reads} times ${this.bytes} bytes of`
            + ` dynamic buffers where they lie: ${this.others} others, ${this.otherBytes} bytes`
            + `${this.first && ` (${this.first})`}, ${this.apart} not in one place`;
    },
    /**
     * @param {{ view: Uint8Array, at: number } | null} lies  where the program has it
     * @param {Uint8Array} mine @param {number} at  this thread's copy, as the draw has it
     * @param {number} length @param {number} offset  in the buffer
     * @param {number} whole  the buffer's length
     */
    compare(lies, mine, at, length, offset, whole){
        this.reads++;
        this.bytes += length;
        if (lies === null)
        {
            this.apart++;
            return;
        }
        const { view, at: from } = lies;
        let first = 0;
        while (first < length && view[from + first] === mine[at + first])
        {
            first++;
        }
        if (first === length)
        {
            return;
        }
        let last = length - 1;
        while (view[from + last] === mine[at + last])
        {
            last--;
        }
        this.others++;
        this.otherBytes += last + 1 - first;
        this.first ||= `bytes ${offset + first} to ${offset + last + 1} of ${whole}, read from ${
            offset} to ${offset + length}`;
    },
};
