/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { LIBRARY_SIZES } from './library-sizes.js';

/**
 * Where each of the engine's libraries lies, before any of them is made: its
 * image in the modules' window, its routines in the engine's span, its stubs
 * in the stub table. Each has room for the most any Windows version needs, so
 * an address does not hang on the version, on what a process loads or in
 * which order, and code translated in one process runs in another.
 */

/** @typedef {[from: number, to: number]} Span */
/**
 * @typedef {Object} LibraryPlace
 * @property {Span} granules  of 64 KiB, in the modules' window
 * @property {Span} pages     of 4 KiB, in the engine's span
 * @property {Span} stubs     slots of the stub table
 */

/**
 * @param {32 | 64} bits
 * @param {Readonly<Record<string, readonly (readonly number[])[]>>} [sizes]
 */
export function libraryPlaces(bits, sizes = LIBRARY_SIZES){
    /** @type {Map<string, LibraryPlace>} */
    const places = new Map();
    const next = [0, 0, 0];
    for (const [region, widths] of Object.entries(sizes))
    {
        const [granules, pages, stubs] = widths[bits === 64 ? 1 : 0].map((size, i)=>
            /** @type {Span} */ ([next[i], next[i] += size]));
        places.set(region, { granules, pages, stubs });
    }
    return {
        /**
         * What a library took of its place, for the build that measures them.
         *
         * @type {((region: string, taken: Record<keyof LibraryPlace, number>) => void) | null}
         */
        took: null,
        /**
         * What a library is made of, for the build that lists its exports.
         *
         * @type {((region: string, table: Record<string, any>, exports: any[]) => void) | null}
         */
        made: null,
        /** @param {string} region @returns {LibraryPlace} */
        of(region){
            const place = places.get(region);
            if (!place)
            {
                throw new Error(`library layout: ${region} has no place (npm run build)`);
            }
            return place;
        },
        /** How far the places go, each in its own unit. */
        granules: next[0],
        pages: next[1],
        stubs: next[2],
    };
}
