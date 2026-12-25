/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** How many sizes are kept: more than the targets a frame goes between have. */
const KEPT = 16;

/**
 * What `make` makes of a size, the same again for a size met lately: a frame goes round a few
 * targets, and each time takes the whole of one. Shared, so never written into.
 *
 * @template T
 * @param {(width: number, height: number) => T} make
 * @returns {(width: number, height: number) => T}
 */
export function bySize(make){
    const sizes = new Float64Array(KEPT * 2).fill(NaN);
    const made = /** @type {T[]} */ ([]);
    let next = 0;
    return (width, height)=>{
        for (let at = 0; at < made.length; at++)
        {
            if (sizes[at * 2] === width && sizes[at * 2 + 1] === height)
            {
                return made[at];
            }
        }
        const at = next;
        made[at] = make(width, height);
        sizes[at * 2] = width;
        sizes[at * 2 + 1] = height;
        next = (at + 1) % KEPT;
        return made[at];
    };
}
