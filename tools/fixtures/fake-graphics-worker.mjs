/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A graphics worker for node: `serveGraphics` in a worker thread, over the
 * fake GPU device, for a test that plays a device's calls on another thread
 * as the browser's graphics worker does, joined to the run's memory by its
 * attach. Dev tooling; no package imports it.
 */

import { parentPort } from 'node:worker_threads';
import { joined } from '@bottlify/cellar';
import { GRAPHICS_LINK, serveGraphics }
    from '../../modules/core/src/layers/graphics/remote/worker.js';
import { createFakeDevice } from '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.js';

const gpu = createFakeDevice();
// The fake keeps every call it was given, bytes and all, for a test to look
// at; a run minutes long would hold gigabytes of it and hide what the code
// under it holds. Nothing reads the log here.
setInterval(()=>{
    gpu.calls.length = 0;
}, 1000).unref();
Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
    createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
/** @type {{ postMessage: (message: any, transfer?: any[]) => void, onmessage: any }} */
const scope = {
    postMessage: (message, transfer)=>parentPort?.postMessage(message, transfer),
    onmessage: null,
};
/**
 * What this side answers on the run's link, filled by `serveGraphics`.
 *
 * @type {Record<string, Record<string, (...args: any[]) => any>>}
 */
const handlers = {};
serveGraphics(/** @type {any} */ (scope), /** @type {any} */ ({
    // The run that attaches this thread joins it to its memory, as the browser's worker,
    // over a link its frames go back on.
    handlers,
    run: joined({ handlers, calls: GRAPHICS_LINK }),
    gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
        requestDevice: async()=>gpu.device }) },
    canvas: (/** @type {number} */ width, /** @type {number} */ height)=>Object.assign(gpu.canvas,
        { width, height, transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
}));
parentPort?.on('message', data=>scope.onmessage?.({ data }));
