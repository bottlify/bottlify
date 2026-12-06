/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A view of a shared memory another thread may grow. V8 hands a thread the
 * shorter buffer it saw before another thread grew the memory, even after an
 * atomic handshake with the grower, until that thread's next interrupt: a view
 * made from it is cut at the old end. Every such view is made through here.
 *
 * Temporary: Cellar 1.3 has these as `reaches` and `bufferReaching`
 * (`src/bytes.js`) and does not export them; with Cellar 1.3.1 these go and
 * its own are imported.
 */

/**
 * Whether `memory`'s buffer reaches `end`, a stale one taken again first.
 *
 * @param {{ buffer: ArrayBufferLike, grow?: (pages: number) => number }} memory
 * @param {number} end
 */
export function reaches(memory, end){
    if (memory.buffer.byteLength >= end)
    {
        return true;
    }
    // Only a shared one: grow(0) of another detaches every view of it.
    if (memory instanceof WebAssembly.Memory && typeof SharedArrayBuffer === 'function'
        && memory.buffer instanceof SharedArrayBuffer)
    {
        memory.grow(0);
    }
    return memory.buffer.byteLength >= end;
}

/**
 * `memory`'s buffer as far as `end` at least, never a shorter one; a place past
 * the memory throws.
 *
 * @template {ArrayBufferLike} B
 * @param {{ buffer: B }} memory @param {number} end
 * @returns {B}
 */
export function bufferReaching(memory, end){
    if (!reaches(memory, end))
    {
        throw new RangeError(`memory: ${end} bytes asked of a memory of`
            + ` ${memory.buffer.byteLength}`);
    }
    return memory.buffer;
}
