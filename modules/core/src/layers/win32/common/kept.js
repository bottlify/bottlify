/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A block a library keeps past the call that handed it lives in the process's
 * heap, as Windows keeps a DLL's state: copied there once, guest to guest, and
 * read in place (`guest.view`) each time it is used, so no host buffer holds
 * the program's bytes a second time. Its owner frees it when it goes.
 *
 * @param {import('./guest.js').Guest} guest
 * @param {(bytes: number) => number} allocate  the process heap; 0 where it has no room
 * @param {number} from @param {number} length
 * @returns {number} the block, 0 where the heap had no room
 */
export function keepBlock(guest, allocate, from, length){
    const at = allocate(Math.max(length, 1));
    if (at !== 0 && length > 0)
    {
        guest.copy(at, from, length);
    }
    return at;
}
