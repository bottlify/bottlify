/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { URGENT } from '../urgent.js';

/**
 * A decoded block kept as the mount keeps it: written into its room in the
 * run's cache and committed, a room that must be had where a read waits on it
 * (`wanted`, a refusal thrown as Cellar's `NoRoom`). True where it was kept.
 *
 * @param {import('./cache.js').BlockCache} cache @param {number} index
 * @param {Uint8Array} bytes @param {boolean} [wanted]
 */
export function putBlock(cache, index, bytes, wanted = false){
    const room = cache.room(index, bytes.length, wanted ? URGENT : undefined);
    if (room === null)
    {
        return false;
    }
    room.set(bytes);
    return cache.commit(index);
}
