/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How long a page's worker ended by force may still write: a turn it is in, or a wait it wakes
 * from, goes on past `terminate()` for 2.0 s (Chrome 159, ten of ten), and a second is to spare.
 */
export const LAST_TURN_MS = 3000;

/**
 * A worker, as a page's `Worker` or Node's `worker_threads` makes one, named
 * (`executor e2`) so a profiler attached to the page tells it apart.
 * `lastTurn` is over once it writes nothing more, `terminate` having been asked.
 *
 * @param {URL} url @param {string} name
 */
export async function openWorker(url, name){
    if (typeof globalThis.Worker === 'function')
    {
        const worker = new globalThis.Worker(url, { type: 'module', name });
        return {
            raw: worker,
            post: (/** @type {any} */ message, /** @type {any[]} */ transfer = [])=>
                worker.postMessage(message, transfer),
            // cold: heard from once, as it is opened
            onMessage: (/** @type {(data: any) => void} */ handler)=>worker.addEventListener(
                'message', /* cold: the same */ (/** @type {any} */ event)=>handler(event.data)),
            // What its worker threw and nothing caught is its loss, not the run's: unhandled,
            // a page's worker hands it on to the thread that made it, which it ended.
            onLost: (/** @type {(reason: string) => void} */ handler)=>worker.addEventListener(
                'error', (/** @type {any} */ event)=>{
                    event?.preventDefault?.();
                    handler(event?.message || 'the worker failed');
                }),
            terminate: async()=>worker.terminate(),
            // No event tells its exit.
            lastTurn: ()=>new Promise(resolve=>setTimeout(resolve, LAST_TURN_MS)),
        };
    }
    const { Worker } = await import('node:worker_threads');
    const worker = new Worker(url, { name });
    return {
        raw: worker,
        post: (/** @type {any} */ message, /** @type {any[]} */ transfer = [])=>
            worker.postMessage(message, transfer),
        onMessage: (/** @type {(data: any) => void} */ handler)=>void worker.on('message', handler),
        onLost: (/** @type {(reason: string) => void} */ handler)=>{
            worker.on('error', error=>handler(error?.stack ?? String(error)));
            worker.on('exit', code=>handler(`the worker exited (${code})`));
        },
        terminate: async()=>{
            await worker.terminate();
        },
        lastTurn: async()=>{
            await worker.terminate();
        },
    };
}
