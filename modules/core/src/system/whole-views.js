/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferReaching } from '@bottlify/cellar';

/**
 * whole-views - the views of whole buffers a thread shares, so that no reader has one of its own.
 * A shared memory has another buffer each time it grows, and JavaScriptCore counts each one kept
 * alive at its whole length. Two askers, and neither keeps a buffer for itself:
 *
 * - `wholeViews`: code handed bytes that reads them wider. The buffer is the caller's, one of
 *   several of a memory by turns; its view goes with it, as a key held weakly goes.
 * - `tableViews`: tables of a run's memory that live long. They keep their places, and read them
 *   through the newest buffer any of them needed.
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

/**
 * The views a thread's long-lived tables in a run's memory are read through, one of each kind for
 * all of them. A table with a view of its own kept the buffer of the moment it was placed for as
 * long as it lived: it keeps its place, and reads `views.doubles[place + i]` anew each time.
 *
 * A table asks `reach` once, as it is placed: the views never grow shorter.
 */
class TableViews {
    /** @param {{ readonly buffer: ArrayBufferLike }} memory */
    constructor(memory){
        this.memory = memory;
        /** How far the views reach, in bytes. */
        this.end = 0;
        this.signed = new Int8Array(memory.buffer, 0, 0);
        this.words = new Int32Array(memory.buffer, 0, 0);
        this.doubles = new Float64Array(memory.buffer, 0, 0);
    }

    /**
     * The views made to reach `end`, the one place they are made again.
     *
     * @param {number} end  a multiple of 8, or short of the memory's last eight bytes
     * @returns {this}
     */
    reach(end){
        if (end > this.end)
        {
            const buffer = bufferReaching(this.memory, end);
            this.end = Math.floor(buffer.byteLength / 8) * 8;
            this.signed = new Int8Array(buffer, 0, this.end);
            this.words = new Int32Array(buffer, 0, this.end / 4);
            this.doubles = new Float64Array(buffer, 0, this.end / 8);
        }
        return this;
    }
}

/** This thread's, by the memory. @type {WeakMap<object, TableViews>} */
const made = new WeakMap();

/** The views of `memory`'s tables on this thread. @param {{ readonly buffer: ArrayBufferLike }} memory */
export function tableViews(memory){
    let views = made.get(memory);
    if (views === undefined)
    {
        views = new TableViews(memory);
        made.set(memory, views);
    }
    return views;
}
