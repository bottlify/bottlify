/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A value as the GPU was asked it, comparable across two runs: the device's
 * objects by their ids, their bytes as numbers.
 *
 * @param {any} value @param {number} [depth]
 * @returns {any}
 */
export function plain(value, depth = 0){
    if (value === null || typeof value !== 'object')
    {
        return value;
    }
    if (ArrayBuffer.isView(value))
    {
        return [...new Uint8Array(value.buffer, value.byteOffset, value.byteLength)].join(',');
    }
    if (typeof value.id === 'string' && typeof value.kind === 'string' && depth > 0)
    {
        return value.id;
    }
    if (depth > 6)
    {
        return '...';
    }
    if (Array.isArray(value))
    {
        return value.map(item=>plain(item, depth + 1));
    }
    /** @type {Record<string, any>} */
    const out = {};
    for (const key of Object.keys(value).sort())
    {
        if (typeof value[key] !== 'function')
        {
            out[key] = plain(value[key], depth + 1);
        }
    }
    return out;
}
