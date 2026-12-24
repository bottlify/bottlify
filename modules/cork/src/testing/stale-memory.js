/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Grows a shared memory as another thread does, as this one can see it just after: V8 hands
 * this thread the buffer of before until its next interrupt, or until it grows the memory
 * itself, by nothing too (Cellar's `reaches`).
 *
 * @param {WebAssembly.Memory} memory @param {number} pages
 * @returns {{ at: number, buffer: ArrayBufferLike }}  where the new pages begin, and the whole
 */
export function growElsewhere(memory, pages){
    const before = memory.buffer;
    const at = memory.grow(pages) * 65536;
    const { buffer } = memory;
    // On the object itself, so that it still links into a module.
    Object.defineProperties(memory, {
        buffer: { configurable: true, get: ()=>before },
        grow: { configurable: true, value: (/** @type {number} */ more)=>{
            Reflect.deleteProperty(memory, 'buffer');
            Reflect.deleteProperty(memory, 'grow');
            return memory.grow(more);
        } },
    });
    return { at, buffer };
}
