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

import { reaches } from '@bottlify/cellar';

/** @param {WebAssembly.Memory} memory */
export function bufferNow(memory){
    reaches(memory, Infinity);
    return memory.buffer;
}
