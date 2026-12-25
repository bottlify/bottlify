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
 * Whether a view lies in a memory. A shared memory answers with another object each time it
 * grows or is asked how long it is, so the objects differ where the memory is one: Cellar
 * knows a run by the mark in its head (`copyWithinRun`, of nothing here).
 *
 * @param {ArrayBufferView} view @param {WebAssembly.Memory | ArrayBufferLike} memory
 */
export function liesIn(view, memory){
    const buffer = memory instanceof WebAssembly.Memory ? memory.buffer : memory;
    return view.buffer === buffer
        || (typeof SharedArrayBuffer === 'function' && view.buffer instanceof SharedArrayBuffer
            && copyWithinRun(new Uint8Array(view.buffer, 0, 0), 0,
                new Uint8Array(buffer, 0, 0), 0, 0));
}
