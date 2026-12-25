/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * whole-views - views of whole buffers, one a buffer for as long as the buffer lives: for code
 * that is handed bytes and reads them wider, many times a frame. By buffer and not the last one
 * alone, as a run's memory has several, and what is read and written lie on two of them by turns.
 * The buffer is the caller's, and its view goes with it, as a key held weakly goes. A table that
 * lives long in a run's memory keeps its place instead, read through Cellar's `viewsTo`.
 */

/**
 * The views of kind `Type`, each over its buffer from the first byte, `most` elements at the most.
 *
 * @template {ArrayBufferView} V
 * @param {{ new(buffer: ArrayBufferLike, at: number, length: number): V,
 *     BYTES_PER_ELEMENT: number }} Type
 * @param {number} [most]
 * @returns {(buffer: ArrayBufferLike) => V}
 */
export function wholeViews(Type, most = Infinity){
    /** @type {WeakMap<ArrayBufferLike, V>} */
    const made = new WeakMap();
    return buffer=>{
        let view = made.get(buffer);
        if (view === undefined)
        {
            view = new Type(buffer, 0,
                Math.min(most, Math.floor(buffer.byteLength / Type.BYTES_PER_ELEMENT)));
            made.set(buffer, view);
        }
        return view;
    };
}
