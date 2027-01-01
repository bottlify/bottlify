/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustModule } from '../../../system/rust-module.js';
import { IMAGES_32, IMAGES_64 } from './images.bytes.js';

/** @typedef {{execute: (place: number, room: number, bytes: number) => number,
 *     room_bytes: (place: number) => number}} Commands */

/**
 * Link once per thread. Rust owns the live records in caller-provided spans.
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'memory'>} run
 */
export function createImages(run){
    const exports = rustModule(run.memory, IMAGES_32, IMAGES_64);
    const kernel = /** @type {WebAssembly.Exports & Commands} */ (exports);
    /** @type {Record<string, number>} */
    const layout = {};
    for (const [name, value] of Object.entries(exports))
    {
        if (name !== 'execute' && name !== 'room_bytes')
        {
            layout[name] = /** @type {() => number} */ (value)();
        }
    }
    if (!layout.VERSION || !layout.SLOT_WORDS || !layout.SURFACE_WORDS
        || !layout.WIC_CONVERT_SOURCE || !kernel.execute || !kernel.room_bytes)
    {
        throw new Error('Images bytes need regeneration');
    }
    // cold: one frozen layout and the two wasm exports per instance.
    return { layout: Object.freeze(layout), execute: kernel.execute, roomBytes: kernel.room_bytes };
}
