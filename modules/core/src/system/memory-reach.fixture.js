/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Leaves a shared memory as this thread can see it just after another grew it: V8 hands it the
 * buffer of before until its next interrupt, or until it grows the memory itself, by nothing
 * too (Cellar's `reaches`).
 *
 * @param {WebAssembly.Memory} memory  this thread's own handle of it, which is answered
 */
export function seenAsNow(memory){
    const before = memory.buffer;
    // On the object itself, so that it still links into a module.
    Object.defineProperties(memory, {
        buffer: { configurable: true, get: ()=>before },
        grow: { configurable: true, value: (/** @type {any} */ more)=>{
            Reflect.deleteProperty(memory, 'buffer');
            Reflect.deleteProperty(memory, 'grow');
            return memory.grow(more);
        } },
    });
    return memory;
}

/**
 * Grows a shared memory as another thread does, this one seeing it as before (`seenAsNow`).
 *
 * @param {WebAssembly.Memory} memory @param {number} pages
 * @returns {{ at: number, buffer: ArrayBufferLike }}  where the new pages begin, and the whole
 */
export function growElsewhere(memory, pages){
    const other = structuredClone(memory);
    seenAsNow(memory);
    const at = other.grow(pages) * 65536;
    return { at, buffer: other.buffer };
}
