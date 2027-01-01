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

/** The labels told apart in `buffersHeldLine`, the greatest first; the rest are one. */
const LABELS = 12;

/**
 * What a backend's dynamic buffers hold on the device, by their labels with the numbers aside: how
 * many, the bytes their owners have, the room past that and the spare backings of renames.
 *
 * @param {{ buffers: any[] } | null | undefined} backend  its `diagnostics`
 */
export function buffersHeldLine(backend){
    /** @type {Map<string, { count: number, asked: number, held: number, spare: number }>} */
    const kinds = new Map();
    for (const { label, asked, capacity, pooled } of backend?.buffers ?? [])
    {
        const name = label.replace(/\d+/g, 'N');
        const kind = kinds.get(name) ?? { count: 0, asked: 0, held: 0, spare: 0 };
        kinds.set(name, kind);
        kind.count++;
        kind.asked += asked;
        kind.held += capacity;
        kind.spare += pooled * capacity;
    }
    const sorted = [...kinds].sort(([, a], [, b])=>b.held + b.spare - a.held - a.spare);
    const MB = (/** @type {number} */ bytes)=>(bytes / 1048576).toFixed(2);
    const line = (/** @type {string} */ name, /** @type {typeof sorted} */ of)=>{
        const sum = (/** @type {'count' | 'asked' | 'held' | 'spare'} */ what)=>
            of.reduce((all, [, kind])=>all + kind[what], 0);
        return `${name} ${sum('count')}: ${MB(sum('asked'))} MiB asked, ${
            MB(sum('held') - sum('asked'))} past it, ${MB(sum('spare'))} spare`;
    };
    return [line('all', sorted), ...sorted.slice(0, LABELS).map(one=>line(one[0], [one])),
        ...sorted.length > LABELS ? [line('the rest', sorted.slice(LABELS))] : []].join('; ');
}

/**
 * The totals a report prints: the graphics worker's where it draws, whose buffers this thread
 * has none of, or that it has not said them - a zero would say nothing was uploaded.
 *
 * @param {{ buffers: any[] } | null} backend  this thread's `diagnostics`
 * @param {{ gpuMemory?: { uploads?: BufferTotals | string | null } | null } | null} worker
 *     what the worker's roots said last, a reason it has none, or null where none is drawn there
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
            : typeof said === 'string' ? said : count + said[/** @type {keyof BufferTotals} */ (name)]])));
}
