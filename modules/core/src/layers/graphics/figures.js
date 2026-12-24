/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { FRAME, LAST_FRAME_COLUMNS } from './remote/ring.js';

/**
 * The graphics layer's live figures: the few numbers a view that follows a
 * run reads once a second -- frames shown, draws, the GPU's time, the graphics
 * worker's -- published into the log's tables once a frame, so the log keeper
 * answers that view and the engine's thread is never asked.
 *
 * Every figure is one the layer keeps as it happens (a presenter's count, a
 * renderer's counter, the totals the graphics worker sends with every present);
 * the sampler copies a few dozen numbers and walks nothing. `diagnostics()`
 * stays the report's: everything, built on request.
 */

/** @typedef {import('./remote/ring.js').LastFrame} LastFrame */

/**
 * What a device that draws offers a live view, cumulative since it was made:
 * its draws, the frames whose GPU time it measured and that time, and its
 * last frame (null before one). Read these in place. A renderer may
 * keep counting into them while the next frame is made.
 *
 * @typedef {Object} FrameFigures
 * @property {number} draws
 * @property {number} gpuFrames
 * @property {number} gpuMs
 * @property {LastFrame | null} last
 */

/**
 * The layer's counters row. `device` and `worker` are 1 when the figures after
 * them were said at all: a device that keeps none (Direct3D 7, OpenGL, a build
 * without a GPU) and a run without a graphics worker leave them 0, which a
 * reader says as "not measured" rather than as zero.
 */
/** The layer's counters; times in nanoseconds (`log.metrics`). */
const GRAPHICS_COUNTERS = [
    'shown', 'device', 'draws', 'gpuFrames', 'gpuNs',
    'worker', 'workerBatches', 'workerReadSelfNs', 'workerSweepNs',
];

/** @typedef {readonly { sample: Float64Array | null }[]} WorkerSamples */

/**
 * Mark the start at each root, or give the journal the difference at the
 * end. A root first heard from inside the frame starts from zero.
 * @param {WorkerSamples} roots
 * @param {{ note: (name: string, value: number) => void }} [journal]
 */
export function markWorkerFrame(roots, journal){
    let measured = false;
    let frames = 0;
    let queue = 0;
    let gpu = 0;
    let replay = 0;
    for (let k = 0; k < roots.length; k++)
    {
        const row = roots[k].sample;
        if (!row || row[FRAME.FRAMES] < 0)
        {
            continue;
        }
        if (!journal)
        {
            row[FRAME.START_FRAMES] = row[FRAME.FRAMES];
            row[FRAME.START_QUEUE] = row[FRAME.QUEUE];
            row[FRAME.START_GPU] = row[FRAME.GPU];
            row[FRAME.START_REPLAY] = row[FRAME.REPLAY];
            continue;
        }
        measured = true;
        frames += row[FRAME.FRAMES] - row[FRAME.START_FRAMES];
        queue += row[FRAME.QUEUE] - row[FRAME.START_QUEUE];
        gpu += row[FRAME.GPU] - row[FRAME.START_GPU];
        replay += row[FRAME.REPLAY] - row[FRAME.START_REPLAY];
    }
    if (journal && measured)
    {
        journal.note('gfxFrames', frames);
        journal.note('gfxToQueueMs', Math.round(queue));
        journal.note('gfxGpuMs', Math.round(gpu));
        journal.note('gfxReplayMs', Math.round(replay));
    }
}

/** The surfaces the canvas copies are counted by: a run shows a handful. */
const SHOWN_ROWS = 32;

/**
 * Registers the layer's tables and answers the sampler that fills them, for
 * `log.metrics.onFrame`.
 *
 * @param {Object} options
 * @param {{ counters: (layer: string, names: string[]) => import('@bottlify/cellar').Table,
 *     table: (layer: string, name: string, spec: { rows: number, columns: string[] }) =>
 *         { set: (row: number, column: number, value: number) => void,
 *             use: (count: number) => void } }} options.metrics
 *     The log's registry (`log.metrics`).
 * @param {(text: string) => number} options.intern
 * @param {() => { count: number, by: Readonly<Record<string, number>> } | null} options.shown
 *     The presenter's canvas copies, or null without one.
 * @param {() => FrameFigures | null} options.figures
 *     The local device, or null where none says.
 * @param {() => WorkerSamples | null} options.worker
 *     The worker's measurements, or null when the device draws here.
 * @returns {() => void}
 */
export function publishFigures({ metrics, intern, shown, figures, worker }){
    const counters = metrics.counters('graphics', GRAPHICS_COUNTERS);
    const shownBy = metrics.table('graphics', 'shownBy',
        { rows: SHOWN_ROWS, columns: ['name', 'count'] });
    const last = metrics.table('graphics', 'lastFrame', { rows: 1, columns: LAST_FRAME_COLUMNS });
    return ()=>{
        const canvas = shown();
        counters.set(0, 0, canvas?.count ?? 0);
        if (canvas)
        {
            let row = 0;
            for (const name in canvas.by)
            {
                if (row === SHOWN_ROWS)
                {
                    break;
                }
                shownBy.set(row, 0, intern(name));
                shownBy.set(row, 1, canvas.by[name]);
                row++;
            }
            shownBy.use(row);
        }
        const roots = worker();
        const device = roots ? null : figures();
        let batches = 0;
        let self = 0;
        let sweep = 0;
        let measured = false;
        let drawn = null;
        if (roots)
        {
            for (let k = 0; k < roots.length; k++)
            {
                const sample = roots[k].sample;
                if (!sample)
                {
                    continue;
                }
                // A root made just to query the hardware never presents.
                if (!drawn && sample[FRAME.DRAWS] >= 0)
                {
                    drawn = sample;
                }
                if (sample[FRAME.BATCHES] >= 0)
                {
                    measured = true;
                    batches += sample[FRAME.BATCHES];
                    self += sample[FRAME.SELF];
                    sweep += sample[FRAME.SWEEP];
                }
            }
        }
        counters.set(0, 1, drawn || device ? 1 : 0);
        counters.set(0, 2, drawn ? drawn[FRAME.DRAWS] : device?.draws ?? 0);
        counters.set(0, 3, drawn ? drawn[FRAME.GPU_FRAMES] : device?.gpuFrames ?? 0);
        counters.set(0, 4, (drawn ? drawn[FRAME.DEVICE] : device?.gpuMs ?? 0) * 1e6);
        const frame = device?.last;
        const have = drawn ? drawn[FRAME.HAS_LAST] !== 0 : !!frame;
        if (have)
        {
            for (let column = 0; column < LAST_FRAME_COLUMNS.length; column++)
            {
                last.set(0, column, drawn ? drawn[FRAME.LAST + column]
                    : /** @type {LastFrame} */ (frame)[LAST_FRAME_COLUMNS[column]]);
            }
        }
        last.use(have ? 1 : 0);
        counters.set(0, 5, measured ? 1 : 0);
        counters.set(0, 6, batches);
        counters.set(0, 7, self * 1e6);
        counters.set(0, 8, sweep * 1e6);
    };
}
