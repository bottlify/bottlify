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

const DRAWS = new Set(['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect']);
const gpu = createFakeDevice(workerData?.card?.empty ? { quiet: true, empty: true } : {});
if (workerData?.look)
{
    /** @type {Buffer[]} */
    const look = workerData.look.map((/** @type {Uint8Array} */ bytes)=>Buffer.from(bytes));
    const seen = look.map(()=>false);
    /** Which of them begin with a word: all are looked for in one pass. @type {Map<number, number[]>} */
    const byWord = new Map();
    look.forEach((bytes, i)=>{
        const word = bytes.readUInt32LE(0);
        byWord.set(word, [...byWord.get(word) ?? [], i]);
    });
    /** Marks those that lie at a multiple of four of what the device has. @param {Uint8Array} bytes */
    const find = bytes=>{
        const held = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const words = bytes.byteOffset % 4 === 0
            ? new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2)
            : new Uint32Array(bytes.slice().buffer, 0, bytes.byteLength >>> 2);
        let last = -1;
        for (let at = 0; at < words.length; at++)
        {
            const word = words[at];
            if (word === last)
            {
                continue;
            }
            last = word;
            for (const i of byWord.get(word) ?? [])
            {
                // Of a run of one word, the last could begin it too.
                for (let from = at; !seen[i] && words[from] === word; from++)
                {
                    // A shorter one that begins alike does not hold them.
                    const end = from * 4 + look[i].length;
                    seen[i] = end <= held.length && look[i].compare(held, from * 4, end) === 0;
                }
            }
        }
    };
    let draws = 0;
    // The calls looked through: what was written is looked for once, where all of it at every
    // submit made the worker later with each frame. A buffer's bytes may change after its call.
    let read = 0;
    /** @type {any[]} */
    const buffers = [];
    // What a program filled as one is written in as many runs as its frames lie in: a write
    // that begins where the one before it ended is looked through with it.
    /** @type {{ buffer: any, end: number, bytes: Uint8Array }} */
    let written = { buffer: null, end: 0, bytes: new Uint8Array() };
    const submit = gpu.queue.submit.bind(gpu.queue);
    gpu.queue.submit = (/** @type {any} */ commands)=>{
        for (; read < gpu.calls.length; read++)
        {
            const call = /** @type {any} */ (gpu.calls[read]);
            if (call.op === 'createBuffer' && call.createBuffer)
            {
                buffers.push(call.createBuffer);
            }
            else if (call.op === 'writeBuffer' && call.bytes)
            {
                const follows = written.buffer === call.buffer && written.end === call.bufferOffset;
                written = { buffer: call.buffer, end: call.bufferOffset + call.bytes.length,
                    bytes: follows ? Buffer.concat([written.bytes, call.bytes]) : call.bytes };
                find(written.bytes);
            }
            else if (call.op === 'writeTexture' && call.bytes)
            {
                find(call.bytes);
            }
            draws += Number(DRAWS.has(call.op));
        }
        for (const { bytes } of buffers)
        {
            if (bytes)
            {
                find(bytes);
            }
        }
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
