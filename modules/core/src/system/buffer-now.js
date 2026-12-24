/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { reaches } from '@bottlify/cellar';

/**
 * A shared memory's buffer as long as it truly is, for whoever cannot say how far it needs it
 * (`bufferReaching`, which asks nothing where the buffer reaches). The memory is asked every
 * time: for a place opened once, not for a call or a draw.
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
