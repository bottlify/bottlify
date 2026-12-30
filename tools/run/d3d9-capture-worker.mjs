/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { watchPasses } from './d3d9-capture-passes.mjs';
import { playCapture } from '../read/graphics-play.mjs';
import { captureRecords, capturedBatches, CAPTURE }
    from '../../modules/core/src/layers/graphics/remote/capture.js';
import * as worker from '../../modules/core/src/layers/graphics/remote/worker.js';
import * as stamps from '../../modules/core/src/layers/graphics/remote/write-stamps.js';
import * as ring from '../../modules/core/src/layers/graphics/remote/ring.js';
import * as wire from '../../modules/core/src/layers/graphics/remote/wire.js';
import { gpuFeaturesOf,
    gpuLimitsOf } from '../../modules/core/src/layers/graphics/webgpu/features.js';
import { UPLOAD_KINDS, trackDevice } from '../../modules/core/src/layers/graphics/webgpu/ledger.js';

/** The frames the uploads are counted over, the last ones: a level's loading is before them. */
const COUNTED_FRAMES = 60;

/**
 * What a frame sent the GPU process between two looks of the ledger, by kind: calls and KB.
 *
 * @param {any} from @param {any} to @param {number} frames
 */
function uploadsAFrame(from, to, frames){
    /** @param {any} n */
    const a = n=>Number((n / frames).toFixed(2));
    return { frames, submits: a(to.submits - from.submits), ...Object.fromEntries(
        UPLOAD_KINDS.map(kind=>[kind, [a(to[kind].calls - from[kind].calls),
            a((to[kind].bytes - from[kind].bytes) / 1024)]])) };
}

/** @param {any} device @param {any} texture */
async function readback(device, texture){
    if (!texture || !['rgba8unorm', 'bgra8unorm'].includes(texture.format))
    {
        throw new Error('Expected presentable color texture, saw ' + texture?.format);
    }
    const { width, height, format } = texture;
    const bytesPerRow = Math.ceil(4 * width / 256) * 256;
    const read = device.createBuffer({ size: bytesPerRow * height,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const commands = device.createCommandEncoder();
    commands.copyTextureToBuffer({ texture }, { buffer: read, bytesPerRow }, [width, height]);
    device.queue.submit([commands.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8Array(read.getMappedRange());
    const pixels = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++)
    {
        pixels.set(bytes.subarray(y*bytesPerRow, y*bytesPerRow+width*4), y*width*4);
    }
    read.unmap();
    read.destroy();
    if (format === 'bgra8unorm')
    {
        for (let i = 0; i < pixels.length; i += 4)
        {
            const b = pixels[i];
            pixels[i] = pixels[i+2];
            pixels[i+2] = b;
        }
    }
    return { pixels, width, height, format };
}

async function run(/** @type {any} */ { frame, source, passes }){
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter || adapter.info?.isFallbackAdapter)
    {
        throw new Error('No hardware adapter');
    }
    const device = await adapter.requestDevice({ requiredFeatures: gpuFeaturesOf(adapter),
        requiredLimits: gpuLimitsOf(adapter) });
    const ledger = trackDevice(device, true);
    let countedAt = 0;
    /** @type {any} */
    let counted = null;
    const errors = [];
    device.addEventListener('uncapturederror', (/** @type {any} */ event)=>{
        if (errors.length < 10)
        {
            errors.push(event.error.message);
        }
    });
    device.pushErrorScope('validation');
    const watch = passes && watchPasses(device);
    const fake = { stats: {}, canvas: new OffscreenCanvas(1, 1), device, queue: device.queue };
    const engine = { ...worker, ...wire, ...stamps, ...ring, createFakeDevice: ()=>fake };
    const stream = /** @type {any} */
        ((await fetch(source)).body).pipeThrough(new DecompressionStream('gzip'));
    let presented = 0, image, uploads;
    async function* records(){
        for await (const record of capturedBatches(captureRecords(stream)))
        {
            if (record.cut || (record.kind === CAPTURE.ROOT && record.json.api !== 'd3d9'))
            {
                throw new Error('Expected a complete D3D9 batch');
            }
            if (watch && presented === frame - 1)
            {
                await /** @type {any} */ (globalThis).lastPresent;
                watch.start();
            }
            if (counted === null && presented >= frame - COUNTED_FRAMES)
            {
                counted = ledger.diagnostics().sentByKind;
                countedAt = presented;
            }
            presented += record.presents ?? 0;
            yield record;
            if (record.presents)
            {
                await /** @type {any} */ (globalThis).lastPresent;
            }
            if (presented >= frame)
            {
                return;
            }
        }
    }
    const result = await playCapture(engine, records(), {
        checked: true, all: true,
        async settle(turns = 2){
            for (let i = 0; i < turns; i++)
            {
                await new Promise(resolve=>setTimeout(resolve, 0));
            }
        },
        fail(message){ throw new Error(message); },
        async end(){
            if (presented !== frame)
            {
                throw new Error('No batch ending at requested frame, reached ' + presented);
            }
            await /** @type {any} */ (globalThis).lastPresent;
            uploads =
                uploadsAFrame(counted, ledger.diagnostics().sentByKind, presented - countedAt);
            image = await readback(device, /** @type {any} */ (globalThis).lastTexture);
        },
    });
    await device.queue.onSubmittedWorkDone();
    const samples = await watch?.result?.();
    const validation = await device.popErrorScope();
    if (validation)
    {
        errors.push(validation.message);
    }
    device.destroy();
    return { .../** @type {any} */ (image), samples, uploads, errors, presented,
        missing: result.missing };
}
globalThis.onmessage = (/** @type {any} */ { data })=>run(data).then(result=>{
    globalThis.postMessage(result, /** @type {any} */ ([result.pixels.buffer]));
}, error=>globalThis.postMessage({ error: String(error) + '\n' + error.stack }));
