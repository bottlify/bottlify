/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A guest stream read to its end - an IStream, a rich edit's or a cabinet
 * builder's callback, a file read for a socket - into one block of guest
 * memory that grows as it fills, as a real implementation's own buffer grows
 * by HeapReAlloc. Each chunk is read where it stays: nothing is gathered in
 * host arrays and joined. The caller reads the bytes through the port's
 * `view` and frees the block when it is done with them.
 */

/**
 * @typedef {{ at: number, length: number }} StreamBlock
 *
 * @typedef {Object} StreamHeap  guest memory the block is taken from
 * @property {(bytes: number) => number} allocate  zero when none is left
 * @property {(at: number) => void} free
 * @property {Pick<import('../../../system/port.js').Port, 'copy'>} guest
 */

/**
 * @param {StreamHeap} heap
 * @param {(at: number, want: number) => number | Promise<number>} read
 *     reads at most `want` bytes to `at`: how many, or below zero for a failure
 * @param {{ chunk: number, size?: number, limit?: number, shortEnds?: boolean }} options
 *     `size` the length when it is known, read to exactly; `limit` the most taken;
 *     `shortEnds` a read shorter than asked is the end, as IStream promises -
 *     otherwise only a read of nothing is
 * @returns {StreamBlock | null | Promise<StreamBlock | null>}  null when a read
 *     failed or no memory was left; a block of length 0 for an empty stream
 */
export function readToEnd(heap, read, { chunk, size = -1, limit = Infinity, shortEnds = false }){
    const most = size >= 0 ? size : limit;
    let room = Math.max(1, size >= 0 ? size : Math.min(chunk, limit));
    let at = heap.allocate(room) >>> 0;
    if (at === 0)
    {
        return null;
    }
    let length = 0;
    const failed = ()=>{
        heap.free(at);
        return null;
    };
    /** @param {number} got @param {number} want @returns {StreamBlock | null | undefined} */
    const took = (got, want)=>{
        if (got < 0)
        {
            return failed();
        }
        length += Math.min(got, want);
        return got === 0 || (shortEnds && got < want) ? { at, length } : undefined;
    };
    /** @returns {StreamBlock | null | Promise<StreamBlock | null>} */
    const step = ()=>{
        for (;;)
        {
            const want = Math.min(chunk, most - length);
            if (want <= 0)
            {
                return { at, length };
            }
            if (length + want > room)
            {
                // Grown as HeapReAlloc grows a block: moved within the guest.
                const larger = Math.max(room * 2, length + want);
                const grown = heap.allocate(larger) >>> 0;
                if (grown === 0)
                {
                    return failed();
                }
                heap.guest.copy(grown, at, length);
                heap.free(at);
                at = grown;
                room = larger;
            }
            const got = read(at + length, want);
            if (typeof got !== 'number')
            {
                return got.then(value=>{
                    const verdict = took(value | 0, want);
                    return verdict === undefined ? step() : verdict;
                });
            }
            const verdict = took(got | 0, want);
            if (verdict !== undefined)
            {
                return verdict;
            }
        }
    };
    return step();
}
