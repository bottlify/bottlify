/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { copyWithinRun, reaches } from '@bottlify/cellar';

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
 * Whether a memory has another buffer, as this thread sees it, than at the last ask: it grew, and
 * its views are to be taken again. By the object, as a shared memory's length is a number made at
 * every ask. True the first time.
 *
 * @param {{ buffer: ArrayBufferLike }} memory
 * @returns {() => boolean}
 */
export function growthOf(memory){
    /** @type {ArrayBufferLike | null} */
    let seen = null;
    return ()=>{
        if (memory.buffer === seen)
        {
            return false;
        }
        seen = memory.buffer;
        return true;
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
