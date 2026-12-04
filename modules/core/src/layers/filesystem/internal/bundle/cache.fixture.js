/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A decoded block kept as the mount keeps it: written into its room in the
 * run's cache and committed, or held as it is where there is none and a read
 * waits on it (`wanted`). True where it was kept in its room.
 *
 * @param {import('./cache.js').BlockCache} cache @param {number} index
 * @param {Uint8Array} bytes @param {boolean} [wanted]
 */
export function putBlock(cache, index, bytes, wanted = false){
    const room = cache.room(index, bytes.length);
    if (room !== null)
    {
        room.set(bytes);
        if (cache.commit(index))
        {
            return true;
        }
    }
    if (wanted)
    {
        cache.hold(index, bytes.slice());
    }
    return false;
}
