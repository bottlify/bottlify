/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferReaching } from '@bottlify/cellar';
import { bufferNow } from '../system/buffer-now.js';

/**
 * The journal, dictionary and counters are already in the run. Send each
 * place by offset and restore its backing from the receiving end of the link.
 * Keep a dictionary's WebAssembly.Memory so it still works after growth.
 *
 * @param {any} value
 * @param {import('@bottlify/cellar').LinkEnd['memory']} [memory] omitted when sending
 * @returns {any}
 */
export function journalPlaces(value, memory){
    if (Array.isArray(value))
    {
        return value.map(item=>journalPlaces(item, memory));
    }
    if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value))
    {
        return value;
    }
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, item] of Object.entries(value))
    {
        if ((key === 'buffer' || key === 'memory') && typeof value.at === 'number')
        {
            if (!memory)
            {
                out[key] = item instanceof WebAssembly.Memory ? 'wasm' : 'shared';
            }
            else
            {
                out[key] = item !== 'shared' ? memory : typeof value.bytes === 'number'
                    ? bufferReaching(/** @type {WebAssembly.Memory} */ (memory),
                        value.at + value.bytes) : bufferNow(memory);
            }
        }
        else
        {
            out[key] = journalPlaces(item, memory);
        }
    }
    return out;
}
