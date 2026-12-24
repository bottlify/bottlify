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
    const memory = new Proxy(real, { get(target, key){
        if (key === 'buffer' && short !== null)
        {
            return short;
        }
        if (key === 'grow')
        {
            return (/** @type {any} */ pages)=>{
                short = null;
                return target.grow(pages);
            };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
    } });
    return { memory, goStale: ()=>{ short = new SharedArrayBuffer(8); } };
}
