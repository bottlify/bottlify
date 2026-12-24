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
 *
 * Given `look`, lists of bytes, and a `port`, it looks for each in what every submit finds
 * in the device's buffers and textures, and answers a message on the port with which it saw
 * and how many draws were submitted. Given `card`, its adapter has that name and those features;
 * an `empty` one keeps no bytes and no calls, for a run whose memory is counted.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { joinGraphics } from '../../modules/core/src/host/graphics-service.js';
import { createFakeDevice } from '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js';

const gpu = createFakeDevice(workerData?.card?.empty ? { quiet: true, empty: true } : {});
if (workerData?.look)
{
    /** @type {Buffer[]} */
    const look = workerData.look.map((/** @type {Uint8Array} */ bytes)=>Buffer.from(bytes));
    const seen = look.map(()=>false);
    let draws = 0;
    const submit = gpu.queue.submit.bind(gpu.queue);
    gpu.queue.submit = (/** @type {any} */ commands)=>{
        const held = [...gpu.of('createBuffer').map((/** @type {any} */ call)=>
            call.createBuffer?.bytes), ...['writeBuffer', 'writeTexture'].flatMap(op=>
            gpu.of(op).map((/** @type {any} */ call)=>call.bytes))].filter(Boolean)
            .map(bytes=>Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        look.forEach((bytes, i)=>{
            seen[i] ||= held.some(one=>one.includes(bytes));
        });
        draws = gpu.of('draw').length + gpu.of('drawIndexed').length;
        return submit(commands);
    };
    workerData.port.on('message', ()=>workerData.port.postMessage({ seen, draws }));
}
// The fake keeps every call it was given, bytes and all, for a test to look
// at; a run minutes long would hold gigabytes of it and hide what the code
// under it holds. Nothing reads the log here but `look`, for a short program.
if (!workerData?.look)
{
    setInterval(()=>{
        gpu.calls.length = 0;
    }, 1000).unref();
}
/** @type {{ vendor?: string, features?: string[] }} */
const { vendor, features = [] } = workerData?.card ?? {};
Object.assign(gpu.device, { queue: gpu.queue, features: new Set(features),
    createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
joinGraphics({ postMessage: (message, transfer)=>parentPort?.postMessage(message, transfer) }, {
    gpu: { requestAdapter: async()=>({ features: new Set(features), info: { vendor },
        requestDevice: async()=>gpu.device }) },
    canvas: (/** @type {number} */ width, /** @type {number} */ height)=>Object.assign(gpu.canvas,
        { width, height, transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
});
