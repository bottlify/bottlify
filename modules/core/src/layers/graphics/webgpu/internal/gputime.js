/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createTableMemory, openTable, tableBytes } from '@bottlify/cellar';

/**
 * One queue owns the pass stamps. Resolve them before the next submission
 * writes the same queries and map several frames at once. Only diagnostics
 * on devices with timestamp-query turn this on.
 */

/** Passes timed in one frame; a frame with more times its first ones. */
export const TIMED_PASSES = 64;
/** One batch can be resolving while the previous one is mapped. */
const BATCH = 8;
const STRIDE = TIMED_PASSES * 16;
/** Frames whose passes are kept as they were, newest last. */
const RECENT_FRAMES = 8;
/** A pass longer than this is two stamps that do not belong together. */
const LONGEST_NS = 1e9;
/** Labels kept in the totals; the rest are summed as one. */
const LABELS_KEPT = 64;

/**
 * @typedef {{ label: string, ms: number }} TimedPass
 * @typedef {{ frames: number, untimed: number, unpaired: number, lastUnpaired: string[],
 *     gpuMs: number,
 *     byLabel: { label: string, passes: number, ms: number }[],
 *     recent: TimedPass[][] }} GpuTimes
 */

/**
 * @param {Object} options
 * @param {any} options.device  a GPUDevice, or the test double
 * @param {import('../contract.js').BackendOptions['run']} [options.run]
 * @param {boolean} [options.enabled]  off in a production bundle
 */
export function createGpuTimer({ device, run, enabled = true }){
    const clock = enabled && run && typeof device?.createQuerySet === 'function'
        && device.features?.has?.('timestamp-query') === true
        ? startClock(device, run) : null;
    return {
        available: clock !== null,
        frame: ()=>clock?.frame() ?? null,
        stats: ()=>clock?.stats() ?? { available: false },
        dispose: ()=>clock?.dispose(),
    };
}

/**
 * @param {any} device
 * @param {NonNullable<import('../contract.js').BackendOptions['run']>} run
 */
function startClock(device, run){
    // One row per frame, through recording, mapping and the recent history.
    // The label ids stay in the row while the device fills in the times.
    const rows = BATCH * 2 + RECENT_FRAMES;
    const shape = { rows, local: true, columns: ['count',
        ...Array.from({ length: TIMED_PASSES }, (_, i)=>`pass${i}`),
        ...Array.from({ length: TIMED_PASSES }, (_, i)=>`ns${i}`)] };
    // The device opens before the backend cache and outlives its rooms.
    // A diagnostic must never wait for memory the program needs.
    const base = run.place(tableBytes(shape), { wait: false, name: 'gpu' });
    if (base < 0)
    {
        return null;
    }
    const history = openTable(createTableMemory({ ...shape, memory: run.memory, at: base }));
    /** @type {{ name: string, width: number, height: number, label: string,
     *           passes: number, ms: number }[]} */
    const totals = [];
    const other = { label: '(other)', passes: 0, ms: 0 };
    /** Names beyond the totals still belong in the recent rows. @type {Map<number, string>} */
    const extra = new Map();
    let frames = 0;
    let untimed = 0;
    let unpaired = 0;
    /** @type {string[]} */
    let lastUnpaired = [];
    let gpuMs = 0;
    let first = 0;
    let mapped = 0;
    let ready = 0;
    let used = 0;
    let copied = false;
    let disposed = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let due = null;
    /** @type {any} */
    let resolved = null;
    /** @type {any} */
    let buffer = null;
    // beginRenderPass consumes the WebGPU dictionary before the next pass.
    const writes = { querySet: /** @type {any} */ (null),
        beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 };

    /** @param {string} name @param {number} width @param {number} height @param {number} at */
    const identify = (name, width, height, at)=>{
        for (let id = 0; id < totals.length; id++)
        {
            const entry = totals[id];
            if (entry.name === name && entry.width === width && entry.height === height)
            {
                return id;
            }
        }
        const label = width ? `${name} ${width}x${height}` : name;
        if (totals.length === LABELS_KEPT)
        {
            extra.set(at, label);
            return -1;
        }
        return totals.push({ name, width, height, label, passes: 0, ms: 0 }) - 1;
    };

    /** @param {number} row @param {number} at @param {number} id */
    const labelOf = (row, at, id)=>id < 0
        ? /** @type {string} */ (extra.get(row * TIMED_PASSES + at)) : totals[id].label;

    /** @param {number} row @param {Uint32Array} words @param {number} start */
    const take = (row, words, start)=>{
        const count = history.get(row, 0);
        // Some drivers omit beginning stamps. The previous end is the start
        // of the next pass. Subtract the halves before converting to ms.
        for (let at = 0; at < count; at++)
        {
            const id = history.get(row, at + 1);
            const end = start + at * 4 + 2;
            const from = at ? end - 4 : start;
            const ns = (words[end + 1] - words[from + 1]) * 2 ** 32
                + words[end] - words[from];
            const column = TIMED_PASSES + at + 1;
            if (!(words[from] || words[from + 1]) || !(words[end] || words[end + 1])
                || ns < 0 || ns > LONGEST_NS)
            {
                const stamps = new BigUint64Array(words.buffer);
                lastUnpaired = [labelOf(row, at, id), String(stamps[from / 2]),
                    String(stamps[end / 2])];
                unpaired++;
                history.set(row, column, -1);
                continue;
            }
            history.set(row, column, ns);
            const entry = id < 0 ? other : totals[id];
            entry.passes++;
            entry.ms += ns / 1e6;
            gpuMs += ns / 1e6;
        }
        frames++;
    };

    const failed = ()=>{
        // Destroying a buffer can reject its map after the room has changed hands.
        if (disposed)
        {
            return;
        }
        untimed += mapped;
        for (let k = 0; k < mapped; k++)
        {
            history.set((first + k) % rows, 0, -1);
        }
        first += mapped;
        mapped = 0;
    };
    const read = ()=>{
        if (disposed)
        {
            return;
        }
        try
        {
            const words = new Uint32Array(buffer.getMappedRange());
            for (let k = 0; k < mapped; k++)
            {
                take((first + k) % rows, words, k * STRIDE / 4);
            }
            first += mapped;
            mapped = 0;
        }
        finally
        {
            buffer.unmap();
        }
    };
    const map = ()=>{
        if (due !== null)
        {
            clearTimeout(due);
            due = null;
        }
        mapped = ready;
        ready = 0;
        buffer.mapAsync(1).then(read, failed);
    };

    // An idle queue may never submit enough frames to fill the last batch.
    const drain = ()=>{
        due = null;
        if (mapped)
        {
            due = setTimeout(drain, 250);
            return;
        }
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToBuffer(resolved, 0, buffer, 0, ready * STRIDE);
        device.queue.submit([encoder.finish()]);
        map();
    };

    const timing = {
        /** @param {string} name @param {number} [width] @param {number} [height] */
        pass(name, width = 0, height = 0){
            if (disposed || used === TIMED_PASSES)
            {
                return undefined;
            }
            writes.querySet ??= device.createQuerySet({ label: 'pass-times', type: 'timestamp',
                count: TIMED_PASSES * 2 });
            const row = (first + mapped + ready) % rows;
            history.set(row, used + 1, identify(name, width, height, row * TIMED_PASSES + used));
            writes.beginningOfPassWriteIndex = used * 2;
            writes.endOfPassWriteIndex = used * 2 + 1;
            used++;
            return writes;
        },

        /** @param {any} encoder */
        resolve(encoder){
            if (!used || disposed)
            {
                return;
            }
            // QUERY_RESOLVE | COPY_SRC, then MAP_READ | COPY_DST.
            resolved ??= device.createBuffer({ label: 'pass-times-resolve',
                size: BATCH * STRIDE, usage: 0x0200 | 0x0004 });
            buffer ??= device.createBuffer({ label: 'pass-times',
                size: BATCH * STRIDE, usage: 0x0001 | 0x0008 });
            history.set((first + mapped + ready) % rows, 0, used);
            encoder.resolveQuerySet(writes.querySet, 0, used * 2, resolved, ready * STRIDE);
            ready++;
            // A single frame can be the whole run. Later frames travel in batches.
            copied = !mapped && (first === 0 || ready === BATCH);
            if (copied)
            {
                encoder.copyBufferToBuffer(resolved, 0, buffer, 0, ready * STRIDE);
            }
        },

        settle(){
            if (!used || disposed)
            {
                return;
            }
            if (copied)
            {
                map();
            }
            else
            {
                due ??= setTimeout(drain, 250);
            }
        },
    };

    return {
        frame(){
            if (disposed || ready === BATCH)
            {
                untimed++;
                return null;
            }
            used = 0;
            return timing;
        },

        dispose(){
            if (disposed)
            {
                return;
            }
            disposed = true;
            if (due !== null)
            {
                clearTimeout(due);
            }
            buffer?.destroy();
            resolved?.destroy();
            writes.querySet?.destroy();
            run.give(base);
        },

        /** @returns {{ available: true } & GpuTimes} */
        stats(){
            /** @type {TimedPass[][]} */
            const recent = [];
            const kept = disposed ? 0 : Math.min(first, rows - mapped - ready);
            for (let k = 1; k <= kept && recent.length < RECENT_FRAMES; k++)
            {
                const row = (first - k) % rows;
                const count = history.get(row, 0);
                if (count < 0)
                {
                    continue;
                }
                /** @type {TimedPass[]} */
                const passes = [];
                for (let at = 0; at < count; at++)
                {
                    const ns = history.get(row, TIMED_PASSES + at + 1);
                    if (ns >= 0)
                    {
                        passes.push({ label: labelOf(row, at, history.get(row, at + 1)),
                            ms: ns / 1e6 });
                    }
                }
                recent.unshift(passes);
            }
            const byLabel = [...totals, other].filter(entry=>entry.passes > 0)
                .map(({ label, passes, ms })=>({ label, passes, ms: Math.round(ms * 1000) / 1000 }))
                .sort((a, b)=>b.ms - a.ms);
            return { available: true, frames, untimed, unpaired, lastUnpaired,
                gpuMs: Math.round(gpuMs * 1000) / 1000, byLabel, recent };
        },
    };
}
