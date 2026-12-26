/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** undo-log - the ring of overwritten bytes a run compared store by store keeps, as it is read. */

import { Tables } from './layout.js';

/**
 * The entries a run left in the undo ring, oldest first, and whether the
 * ring wrapped (in which case the oldest entries are gone and the reader
 * must fall back to whole-memory comparison).
 *
 * @param {WebAssembly.Memory} memory
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @returns {{ entries: { address: number, size: number, old: Uint8Array }[], wrapped: boolean }}
 */
export function readUndoLog(memory, layout){
    const view = new DataView(memory.buffer);
    const head = view.getUint32(layout.tables + Tables.UNDO_HEAD, true);
    const wrapped = head > Tables.UNDO_ENTRIES;
    const count = Math.min(head, Tables.UNDO_ENTRIES);
    const first = wrapped ? head - Tables.UNDO_ENTRIES : 0;
    const entries = [];
    for (let i = 0; i < count; i++)
    {
        const slot = layout.tables + Tables.UNDO_RING + ((first + i) & (Tables.UNDO_ENTRIES - 1))
            * Tables.UNDO_ENTRY;
        const size = view.getUint32(slot + 4, true);
        entries.push({
            address: view.getUint32(slot, true),
            size,
            old: new Uint8Array(memory.buffer.slice(slot + 8, slot + 8 + size)),
        });
    }
    return { entries, wrapped };
}

/**
 * Clears the undo ring's count.
 *
 * @param {WebAssembly.Memory} memory
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 */
export function resetUndoLog(memory, layout){
    new DataView(memory.buffer).setUint32(layout.tables + Tables.UNDO_HEAD, 0, true);
}

/**
 * The spans the entries cover, merged and sorted: what a differential run
 * compares and restores.
 *
 * @param {{ address: number, size: number }[]} entries
 * @returns {{ start: number, end: number }[]}
 */
export function spansOf(entries){
    const sorted = entries.map(({ address, size })=>({ start: address, end: address + size }))
        .sort((a, b)=>a.start - b.start);
    /** @type {{ start: number, end: number }[]} */
    const out = [];
    for (const span of sorted)
    {
        const last = out[out.length - 1];
        if (last && span.start <= last.end)
        {
            last.end = Math.max(last.end, span.end);
        }
        else
        {
            out.push({ ...span });
        }
    }
    return out;
}
