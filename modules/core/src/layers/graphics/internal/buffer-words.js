/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Each buffer's words, as a run of its bytes is read: kept no longer than the buffer.
 * @type {WeakMap<ArrayBufferLike, Uint32Array>}
 */
const bufferWords = new WeakMap();

/**
 * A buffer's one view of whole words, made the first time it is asked for:
 * a growable buffer's tracks its length.
 *
 * @param {ArrayBufferLike} buffer
 */
export function wordsOf(buffer){
    let view = bufferWords.get(buffer);
    if (view === undefined)
    {
        const growing = /** @type {any} */ (buffer).resizable
            || /** @type {any} */ (buffer).growable;
        view = growing ? new Uint32Array(buffer)
            : new Uint32Array(buffer, 0, Math.floor(buffer.byteLength / 4));
        bufferWords.set(buffer, view);
    }
    return view;
}
