/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { copyWithinRun, reaches, viewReaching } from '@bottlify/cellar';

/**
 * A shared memory's buffer as long as it truly is, for whoever cannot say how far it needs it
 * (`bufferReaching`, which asks nothing where the buffer reaches). The memory is asked every
 * time, and answers each time with another object: for what is opened once in a process, never
 * for what a call or a draw copies into.
 *
 * @param {WebAssembly.Memory | SharedArrayBuffer} memory
 * @returns {SharedArrayBuffer}
 */
export function bufferNow(memory){
    if (!(memory instanceof WebAssembly.Memory))
    {
        return memory;
    }
    reaches(memory, Infinity);
    return /** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (memory.buffer));
}

/**
 * Fixed shared buffers change identity on growth. A growable buffer can keep
 * its identity while a fixed-length typed view over it goes stale. Only read
 * the length on that path. True on the first observation.
 *
 * @param {{ buffer: ArrayBufferLike }} memory
 * @returns {() => boolean}
 */
export function growthOf(memory){
    /** @type {ArrayBufferLike | null} */
    let seen = null;
    let tracksLength = false;
    let length = 0;
    return ()=>{
        const buffer = memory.buffer;
        if (buffer === seen)
        {
            // cold: the length of a growable buffer alone, which no engine gives a run yet
            if (!tracksLength || buffer.byteLength === length)
            {
                return false;
            }
        }
        else
        {
            seen = buffer;
            const source = /** @type {any} */ (buffer);
            tracksLength = source.growable === true || source.resizable === true;
        }
        if (tracksLength)
        {
            length = buffer.byteLength; // cold: at a growth
        }
        return true;
    };
}

/**
 * A memory whole as one view, for a caller that reads it at each call: made again where that grew,
 * and a view a call was garbage of each.
 *
 * @template {Uint8Array | Int32Array} V
 * @param {new (length: number) => V} Kind
 * @param {() => WebAssembly.Memory} memory  asked at each, as a core's is there once it is
 * @returns {(end?: number) => V}  `end`: the byte it is to reach, all there is unless given
 */
export function wholeView(Kind, memory){
    let view = new Kind(0);
    return end=>{
        const its = memory();
        view = /** @type {V} */ (viewReaching(view, its, end ?? its.buffer.byteLength));
        return view;
    };
}

/**
 * `liesIn` of one memory for a caller that asks at each call: the last buffer of it that is not its
 * own object, and the last that is a stranger's, are not asked of again.
 *
 * @param {{ buffer: ArrayBufferLike }} memory
 * @returns {(view: { buffer: ArrayBufferLike | undefined }) => boolean}  false of what has none
 */
export function partOf(memory){
    /** @type {ArrayBufferLike | undefined} */
    let older;
    /** @type {ArrayBufferLike | undefined} */
    let another;
    return view=>{
        const { buffer } = view;
        if (buffer === memory.buffer)
        {
            return true;
        }
        if (buffer === undefined || buffer === older || buffer === another)
        {
            return buffer !== undefined && buffer === older;
        }
        // cold: as a buffer is met
        const its = liesIn(/** @type {{ buffer: ArrayBufferLike }} */ (view), memory);
        older = its ? buffer : older;
        another = its ? another : buffer;
        return its;
    };
}

/**
 * Whether a view lies in a memory. A shared memory has many buffers, one more each time it grows
 * or is asked how long it is, so the objects differ where the memory is one: Cellar knows a run
 * by the mark in its head (`copyWithinRun`, of nothing here).
 *
 * @param {{ buffer: ArrayBufferLike }} view
 * @param {{ buffer: ArrayBufferLike } | ArrayBufferLike | undefined} memory
 */
export function liesIn(view, memory){
    const buffer = memory === undefined || !('buffer' in memory) ? memory : memory.buffer;
    return view.buffer === buffer || (buffer !== undefined
        && typeof SharedArrayBuffer === 'function' && view.buffer instanceof SharedArrayBuffer
        && copyWithinRun(view instanceof Uint8Array ? view : new Uint8Array(view.buffer, 0, 0), 0,
            new Uint8Array(buffer, 0, 0), 0, 0));
}
