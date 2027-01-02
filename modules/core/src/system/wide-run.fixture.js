/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';

const PAGE = 1 << 16;
const WIDE_BYTES = 256 << 20;

/** The two widths a run's memory may have, for a gate of a module built for both. */
export const RUN_WIDTHS = Object.freeze(/** @type {const} */ (['a memory32', 'a memory64']));

/**
 * A run's memory of either width. Cellar makes a memory64 only for a run past 4 GiB, and a limit it
 * does not allow it lowers: a gate that asked for one by the limit alone ran in a memory32.
 *
 * @param {typeof RUN_WIDTHS[number]} width @param {number} hot
 * @returns {Promise<Pick<import('@bottlify/cellar').MemoryHandle, 'memory' | 'place' | 'give'>
 *     & { close: () => unknown }>}
 */
export async function runOf(width, hot){
    if (width === 'a memory32')
    {
        return createMemory({ memory: { hot } });
    }
    const pages = BigInt(WIDE_BYTES / PAGE);
    const memory = new WebAssembly.Memory(/** @type {any} */ ({ address: 'i64', initial: pages,
        maximum: pages, shared: true }));
    let end = PAGE;
    return {
        memory,
        place(bytes){
            const at = end;
            end = Math.ceil((at + bytes) / 64) * 64;
            assert.ok(end <= WIDE_BYTES, 'the gate has room');
            return at;
        },
        // What is given back is not placed again: a gate is over before the room is.
        give: ()=>{},
        close: ()=>{},
    };
}
