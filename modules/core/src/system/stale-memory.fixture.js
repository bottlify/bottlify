/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A shared memory as a thread can see it just after another grew it: V8 hands this thread its
 * old, shorter buffer until its next interrupt, or until it asks by growing the memory
 * (Cellar's `reaches`). A view made at a place past that end throws, or is cut there.
 * `goStale` shortens it to nothing but a word, so that every place lies past it.
 *
 * @param {WebAssembly.Memory} real
 * @returns {{ memory: WebAssembly.Memory, goStale: () => void }}
 */
export function staleMemory(real){
    /** @type {SharedArrayBuffer | null} */
    let short = null;
    // Another object over the same memory, as a thread it was sent to has: WebAssembly links it.
    const memory = structuredClone(real);
    Object.defineProperties(memory, { buffer: { get: ()=>short ?? real.buffer },
        grow: { value(/** @type {any} */ pages){
            short = null;
            return real.grow(pages);
        } } });
    return { memory, goStale: ()=>{ short = new SharedArrayBuffer(8); } };
}
