/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A heap for the bridge's interfaces over an allocator that only grows: a block given back is
 * the next of its size, so that what a test let go of can be told by how far the allocator went.
 *
 * @param {(bytes: number) => number} allocate
 */
export function reusingHeap(allocate){
    /** @type {Map<number, number[]>} */
    const freed = new Map();
    /** @type {Map<number, number>} */
    const sizes = new Map();
    return {
        /** @param {number} size */
        allocate(size){
            const at = freed.get(size)?.pop() ?? allocate(size);
            sizes.set(at, size);
            return at;
        },
        /** @param {number} at */
        free(at){
            const size = /** @type {number} */ (sizes.get(at));
            const kept = freed.get(size);
            if (kept === undefined)
            {
                freed.set(size, [at]);
                return;
            }
            kept.push(at);
        },
    };
}
