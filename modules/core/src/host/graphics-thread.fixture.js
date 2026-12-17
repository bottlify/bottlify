/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's graphics worker for a node test: `fake-graphics-worker.mjs` in a
 * worker thread, opened with `open`, seen as the browser's worker is (its
 * messages through `addEventListener`) and as a node worker by the run that
 * attaches it (`on`, `terminate`).
 */

import { requireGraphicsWorker } from './graphics-worker.js';
import { Worker } from 'node:worker_threads';

/** @param {Record<string, unknown>} open  the `open` message's options */
export function graphicsThread(open){
    const thread = new Worker(new URL('../../../../tools/fixtures/fake-graphics-worker.mjs',
        import.meta.url));
    /** @type {Map<Function, (data: any) => void>} */
    const listeners = new Map();
    const worker = {
        postMessage: (/** @type {any} */ message, /** @type {any} */ transfer)=>
            thread.postMessage(message, transfer),
        addEventListener: (/** @type {string} */ type, /** @type {Function} */ listener)=>{
            const relay = (/** @type {any} */ data)=>listener(type === 'message' ? { data } : data);
            listeners.set(listener, relay);
            thread.on(type, relay);
        },
        // As an EventTarget's: one never added is no error.
        removeEventListener: (/** @type {string} */ type, /** @type {Function} */ listener)=>{
            const relay = listeners.get(listener);
            if (relay)
            {
                listeners.delete(listener);
                thread.off(type, /** @type {any} */ (relay));
            }
        },
        on: thread.on.bind(thread),
        off: thread.off.bind(thread),
        once: thread.once.bind(thread),
        terminate: ()=>thread.terminate(),
    };
    return { thread, worker, openWorker: requireGraphicsWorker({ ...open, make: ()=>worker }) };
}
