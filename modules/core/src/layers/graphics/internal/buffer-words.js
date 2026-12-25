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
 * A buffer's one view of whole words, made the first time it is asked for.
 *
 * @param {ArrayBufferLike} buffer
 */
export function wordsOf(buffer){
    let view = bufferWords.get(buffer);
    if (view === undefined)
    {
        view = new Uint32Array(buffer, 0, Math.floor(buffer.byteLength / 4));
        bufferWords.set(buffer, view);
    }
    return view;
}

/** @type {WeakMap<ArrayBufferLike, Uint16Array>} */
const bufferHalves = new WeakMap();

/** The same view of words of 16 bits. @param {ArrayBufferLike} buffer */
export function halvesOf(buffer){
    let view = bufferHalves.get(buffer);
    if (view === undefined)
    {
        view = new Uint16Array(buffer, 0, Math.floor(buffer.byteLength / 2));
        bufferHalves.set(buffer, view);
    }
    return view;
}

/** @type {WeakMap<ArrayBufferLike, Int32Array>} */
const bufferInts = new WeakMap();

/** The same view of signed words. @param {ArrayBufferLike} buffer */
export function intsOf(buffer){
    let view = bufferInts.get(buffer);
    if (view === undefined)
    {
        // `wordsOf`'s length where it is a fixed one: where the buffer grows, so does this.
        const growing = /** @type {any} */ (buffer).resizable
            || /** @type {any} */ (buffer).growable;
        view = growing ? new Int32Array(buffer)
            : new Int32Array(buffer, 0, Math.floor(buffer.byteLength / 4));
        bufferInts.set(buffer, view);
    }
    return view;
}
