/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The chunks behind a lazy import, asked for with it. A browser finds what a chunk
 * imports only once it has the chunk, and its guest code only once that has run:
 * three or four waits for the network in a row, in the middle of a program's call.
 * The build knows them all and writes the lists here (`scripts/import-ahead.mjs`);
 * the source tree, whose modules are files of their own, has none.
 */

import { widthsLoaded } from './system/guest-code.js';

/**
 * Chunks by number: those a module needs at any width, and its guest code for each.
 *
 * @typedef {{ files: readonly string[],
 *     modules: Readonly<Record<string, Readonly<Record<'any' | 32 | 64, readonly number[]>>>> }}
 *     AheadLists
 */

const LISTS = /** @type {AheadLists | undefined} */ (
    /** @type {{ env?: { BOTTLIFY_AHEAD?: unknown } }} */ (import.meta).env?.BOTTLIFY_AHEAD);

/**
 * The chunks to ask for with a module, for a thread running programs of `widths`.
 *
 * @param {AheadLists | undefined} lists @param {string} module @param {Iterable<32 | 64>} widths
 * @returns {string[]}
 */
export function chunksOf(lists, module, widths){
    const own = lists?.modules[module];
    return own === undefined ? [] : [...own.any, ...[...widths].flatMap(bits=>own[bits])]
        .map(file=>/** @type {AheadLists} */ (lists).files[file]);
}

/**
 * `load`, a lazy import of `module`, with every chunk behind it asked for at once.
 *
 * @template T @param {string} module @param {() => Promise<T>} load @returns {Promise<T>}
 */
export function importAhead(module, load){
    for (const file of chunksOf(LISTS, module, widthsLoaded()))
    {
        // One that does not come is the import's own to say.
        import(new URL(file, import.meta.url).href).catch(()=>{});
    }
    return load();
}
