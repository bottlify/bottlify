/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `memory` as another thread sees it once the memory was grown elsewhere: its
 * buffer the one it saw last, taken again only by a grow of its own - what V8
 * hands a thread until its next interrupt, made certain.
 *
 * @param {WebAssembly.Memory} memory
 * @returns {WebAssembly.Memory}
 */
export function staleMemory(memory){
    let seen = memory.buffer;
    return Object.create(WebAssembly.Memory.prototype, {
        buffer: { get: ()=>seen },
        grow: { value: (/** @type {number} */ pages)=>{
            const was = memory.grow(pages);
            seen = memory.buffer;
            return was;
        } },
    });
}
