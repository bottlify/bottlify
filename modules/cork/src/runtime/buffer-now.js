/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * buffer-now - a memory's buffer as long as the memory is, for who gives it away or does not
 * know how far it will be read. After another thread grew a shared memory V8 hands this one the
 * shorter buffer of before for a while; asked to reach past any end, Cellar has it brought up
 * to date. Where the end is known, `reaches` with it costs a compare.
 */

import { bufferReaching, reaches } from '@bottlify/cellar';

/** @param {WebAssembly.Memory} memory
 * @param {number} [pages]  how long it is, where a wasm instance on it says so: the buffer is then
 *     the one of before until it grows, and what is kept by it stands */
export function bufferNow(memory, pages = undefined){
    if (pages !== undefined)
    {
        return bufferReaching(memory, pages * 65536);
    }
    reaches(memory, Infinity);
    return memory.buffer;
}
