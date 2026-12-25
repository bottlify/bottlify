/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The figures `bufferTotals` answers, by what a buffer's own diagnostics call each. */
const FIGURES = Object.freeze({ bufferWrites: 'writes', bufferBytes: 'written',
    bufferDiscards: 'discards', bufferHazards: 'hazards', bufferLocks: 'locks',
    bufferWholeLocks: 'wholeLocks', bufferLocked: 'locked' });

/** @typedef {Record<keyof typeof FIGURES | 'dynamicBuffers', number>} BufferTotals */

/**
 * What every dynamic buffer of a backend uploaded, summed: writes to the queue, bytes, and the
 * renames a DISCARD asked for or a hazard forced.
 *
 * @param {{ buffers: any[] } | null | undefined} backend  its `diagnostics`
 * @returns {BufferTotals}
 */
export function bufferTotals(backend){
    const buffers = backend?.buffers ?? [];
    const totals = Object.fromEntries(Object.entries(FIGURES).map(([name, key])=>
        [name, buffers.reduce((sum, one)=>sum + (one[key] ?? 0), 0)]));
    return /** @type {BufferTotals} */ ({ ...totals, dynamicBuffers: buffers.length });
}

/**
 * The totals a report prints: the graphics worker's where it draws, whose buffers this thread
 * has none of, or that it has not said them - a zero would say nothing was uploaded.
 *
 * @param {{ buffers: any[] } | null} backend  this thread's `diagnostics`
 * @param {{ gpuMemory?: { uploads?: BufferTotals | null } | null } | null} worker
 *     what the worker's roots said last, or null where none is drawn there
 * @returns {Record<keyof BufferTotals, number | string>}
 */
export function reportedBufferTotals(backend, worker){
    const own = bufferTotals(backend);
    if (worker === null)
    {
        return own;
    }
    const said = worker.gpuMemory?.uploads ?? null;
    return /** @type {Record<keyof BufferTotals, number | string>} */ (Object.fromEntries(
        Object.entries(own).map(([name, count])=>[name, said === null
            ? 'not said: no root in the graphics worker has answered'
            : count + said[/** @type {keyof BufferTotals} */ (name)]])));
}
