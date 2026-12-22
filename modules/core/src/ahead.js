/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The chunks behind a lazy import, asked for with it. A browser finds what a chunk
 * imports only once it has the chunk, and its guest code only once that has run:
 * three or four waits for the network in a row, in the middle of a program's call.
 * The build knows them all and has each such import say its own
 * (`scripts/import-ahead.mjs`); in the source tree an import is as it is written.
 */

import { widthsLoaded } from './system/guest-code.js';

/**
 * The files behind one import: what it needs at any width, and its guest code for each.
 *
 * @typedef {Readonly<Record<'any' | 32 | 64, readonly string[]>>} ChunksBehind
 */

/**
 * The chunks to ask for with an import, on a thread running programs of `widths`.
 *
 * @param {ChunksBehind} behind @param {Iterable<32 | 64>} widths @returns {string[]}
 */
export const chunksOf = (behind, widths)=>[...behind.any,
    ...[...widths].flatMap(bits=>behind[bits])];

/**
 * `load`, a lazy import, with every chunk behind it asked for at once.
 *
 * @template T @param {ChunksBehind} behind @param {() => Promise<T>} load @returns {Promise<T>}
 */
export function importAhead(behind, load){
    for (const file of chunksOf(behind, widthsLoaded()))
    {
        // One that does not come is the import's own to say.
        import(new URL(file, import.meta.url).href).catch(()=>{});
    }
    return load();
}
