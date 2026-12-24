/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A page of WebAssembly memory. */
const PAGE = 65536;

/**
 * Has `memory` grow on this thread to a multiple of `step` bytes, never past `most` for the
 * rounding's sake: few lengths, where it grows by a few pages at a time as it is taken.
 *
 * JavaScriptCore counts as alive the buffer of every length a view is still held of, each at
 * its whole length, and puts its collections off by the sum. A bottle of 512 MB in Doom 3's
 * load counted 258 GB so, and 2.1 in steps of 128 MB (Bun 1.5.0).
 *
 * @param {WebAssembly.Memory} memory @param {number} step @param {number} most
 */
export function growInSteps(memory, step, most){
    const grow = memory.grow.bind(memory);
    memory.grow = pages=>{
        const now = memory.buffer.byteLength / PAGE;
        const end = Math.min(Math.ceil((now + pages) * PAGE / step) * step, most) / PAGE;
        if (pages > 0 && end > now + pages)
        {
            try
            {
                return grow(end - now);
            }
            catch {
                // No room for the rounding: what was asked may still have it.
            }
        }
        return grow(pages);
    };
}
