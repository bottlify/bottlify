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
import { createApp } from '../app.js';
import { createFakeDevice } from '../layers/graphics/webgpu/internal/fake-device.js';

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

/**
 * A program run to its end with its devices in such a thread: its exit code, what it
 * printed, what the run reported as lost or diverging, and the graphics layer's figures.
 *
 * @param {Uint8Array} executable
 */
export async function runInGraphicsThread(executable){
    const gpu = createFakeDevice();
    const gpuDevice = /** @type {any} */ (gpu.device);
    gpuDevice.features = new Set();
    gpuDevice.createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor });
    const { thread, openWorker } = graphicsThread({ frames: 'none' });
    try
    {
        const app = await createApp({ executable, device: { device: gpu.device, queue: gpu.queue,
            screen: gpu.screen, canvas: gpu.canvas, openWorker,
            adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
        /** @type {string[]} */
        const divergences = [];
        app.on('divergence', (/** @type {any} */ seen)=>divergences.push(seen.detail));
        /** @type {string[]} */
        const output = [];
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
            output.push(text));
        const code = await app.run({ timeoutMs: 100000 });
        const graphics = app.diagnostics().find((/** @type {any} */ layer)=>
            layer.name === 'graphics')?.metrics;
        await app.dispose();
        return { code, text: output.join(''), divergences, graphics };
    }
    finally
    {
        await thread.terminate();
    }
}
