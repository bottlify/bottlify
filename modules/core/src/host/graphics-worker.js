/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ThreadRunsOn, deadlineOf } from '@bottlify/cellar';
import { timerAt } from '@bottlify/cellar/advanced';
import { attachGraphicsWorker } from '../layers/graphics/remote/connect.js';

/**
 * @typedef {Object} DrawingOptions
 * @property {URL | string} [url]
 * @property {number} [timeoutMs]
 * @property {string} [frames]
 * @property {boolean} [software]
 * @property {import('../layers/graphics/remote/worker.js').CaptureAsked | null} [capture]
 * @property {boolean | number} [watchBuffers]
 * @property {(url: URL | string) => any} [make]
 */

/**
 * Joining and requesting a device share the startup deadline. If the device
 * fails or times out, detach the worker before drawing on the engine.
 *
 * @param {import('@bottlify/cellar').MemoryHandle} run
 * @param {DrawingOptions} [options]
 */
export async function openGraphicsWorker(run, options = {}){
    const url = options.url ?? new URL('./graphics.worker.js', import.meta.url);
    const make = options.make ?? ((/** @type {URL | string} */ at)=>
        new Worker(at, { type: 'module' }));
    /** @type {any} */
    let worker;
    /** @type {ReturnType<typeof timerAt> | undefined} */
    let timer;
    let joined = false;
    try
    {
        const timeout = options.timeoutMs ?? 10000;
        const deadline = deadlineOf(timeout);
        worker = make(url);
        const link = await attachGraphicsWorker(run, worker, console.error, timeout);
        joined = true;
        const opening = link.link.call('graphics', 'open', [{
            frames: options.frames ?? 'bitmap', software: options.software,
            capture: options.capture, watchBuffers: options.watchBuffers,
        }]);
        const adapter = deadline === Infinity ? await opening : await Promise.race([
            opening,
            new Promise((_, reject)=>{
                timer = timerAt(deadline, ()=>reject(
                    new Error('the graphics worker did not open a device in time')));
            }),
        ]);
        return { worker, adapter, link };
    }
    catch (e){
        const reason = e instanceof Error ? e.message : String(e);
        if (joined)
        {
            try
            {
                await run.end(worker);
            }
            catch (_e){
                // Cellar may already have detached a worker that failed during open. One that runs
                // on is ended already, and keeps what it has.
                _e instanceof ThreadRunsOn || await worker.terminate();
                return { worker: null, reason: `${reason} (worker teardown: ${_e})` };
            }
        }
        else
        {
            await worker?.terminate?.();
        }
        return { worker: null, reason };
    }
    finally
    {
        timer?.clear();
    }
}

/**
 * Whether a GPU loses `mapAsync` where a canvas has a context, as SwiftShader does: its frames are
 * sent back and shown on the engine's thread.
 *
 * @param {{ vendor?: string, architecture?: string, description?: string } | null} [adapter]
 */
export const losesReadback = adapter=>/swiftshader/i.test(
    `${adapter?.vendor} ${adapter?.architecture} ${adapter?.description}`);

/** What a worker has to let go of a run whose processes are over. Chosen, generously. */
const LEAVE_MS = 5000;

/**
 * Takes a worker out of a run that is over, its GPU device destroyed. One that does not come out
 * is ended with it, and with the canvas it may have: said, and null.
 *
 * @param {import('@bottlify/cellar').MemoryHandle} run @param {any} worker
 */
export async function leaveRun(run, worker){
    const open = await run.leave(worker, { withinMs: LEAVE_MS }).catch(e=>
        (e instanceof Error ? e.message : String(e)));
    if (open === null)
    {
        return worker;
    }
    console.error('the graphics worker did not leave its run, and is ended with it:'
        + ` ${open}`);
    try
    {
        await run.end(worker);
    }
    catch (e){
        if (e instanceof ThreadRunsOn)
        {
            console.error(`the graphics worker: ${e.message}`);
            return null;
        }
        // It died before, and the run let go of it then.
        await worker.terminate();
    }
    return null;
}

/**
 * Test pages and tools that explicitly request a worker need the run to fail
 * if it could only draw locally.
 *
 * @param {DrawingOptions} options
 */
export const requireGraphicsWorker = options=>
    /** @param {import('@bottlify/cellar').MemoryHandle} run */
    async run=>{
        const opened = await openGraphicsWorker(run, options);
        if (!opened.worker)
        {
            throw new Error(`graphics worker: ${opened.reason}`);
        }
        return opened;
    };
