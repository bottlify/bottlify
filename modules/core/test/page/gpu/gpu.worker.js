/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The engine of the GPU page (`gpu.js`) and its device, in a worker as the product has them: a
 * graphics worker beside it is lent the program's memory, which an engine on a page's own thread
 * has no way to do.
 */

import { createApp } from '../../../src/app.js';
import { requireGraphicsWorker } from '../../../src/host/graphics-worker.js';

/** @type {string[]} */
const errors = [];

/**
 * @typedef {Object} GpuHandle
 * @property {boolean} available
 * @property {string} [reason]
 * @property {any} [device]
 * @property {any} [adapter]
 */

/**
 * The device, or the reason there is none.
 *
 * A machine with no WebGPU is a real answer rather than a failure of this page,
 * so it is reported the same way a frame is: whoever is driving decides what to
 * make of it.
 *
 * @returns {Promise<GpuHandle>}
 */
async function openDevice(){
    if (!navigator.gpu)
    {
        return { available: false, reason: 'navigator.gpu is not defined' };
    }
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter)
    {
        return { available: false, reason: 'no adapter answered requestAdapter' };
    }
    const device = await adapter.requestDevice();
    device.addEventListener('uncapturederror', (/** @type {any} */ event)=>{
        errors.push(`gpu:${event.error.message}`);
    });
    const info = adapter.info ?? {};
    return {
        available: true,
        device,
        adapter: {
            vendor: info.vendor ?? '',
            architecture: info.architecture ?? '',
            description: info.description ?? '',
            fallback: adapter.isFallbackAdapter === true,
        },
    };
}

const opened = openDevice();

/** @param {string} text @returns {Uint8Array} */
function fromBase64(text){
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let at = 0; at < binary.length; at++)
    {
        bytes[at] = binary.charCodeAt(at);
    }
    return bytes;
}

/**
 * The presented texture, brought back as bytes.
 *
 * Copied out of exactly the surface the backend handed to `presentTo`: the one
 * the program actually presented, rather than a render target picked from the
 * side. Rows arrive padded to the copy alignment, so the padding is dropped
 * here and the caller sees a tight RGBA image.
 *
 * @param {any} device
 * @param {any} surface
 * @returns {Promise<{ width: number, height: number, pixels: Uint8Array }>}
 */
async function readBack(device, surface){
    const ALIGNMENT = 256;
    const bytesPerRow = Math.ceil(surface.width * 4 / ALIGNMENT) * ALIGNMENT;
    const staging = device.createBuffer({
        size: bytesPerRow * surface.height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder({ label: 'read-back' });
    encoder.copyTextureToBuffer(
        { texture: surface.texture },
        { buffer: staging, bytesPerRow },
        { width: surface.width, height: surface.height, depthOrArrayLayers: 1 });
    device.queue.submit([encoder.finish()]);

    await staging.mapAsync(GPUMapMode.READ);
    const mapped = new Uint8Array(staging.getMappedRange());
    const pixels = new Uint8Array(surface.width * surface.height * 4);
    for (let row = 0; row < surface.height; row++)
    {
        pixels.set(
            mapped.subarray(row * bytesPerRow, row * bytesPerRow + surface.width * 4),
            row * surface.width * 4);
    }
    staging.unmap();
    staging.destroy();

    // The back buffer is a BGRA texture, so what came back is in that order.
    // Turned into RGBA here, where the format is still known, rather than
    // leaving every reader to remember it.
    if (surface.format.startsWith('bgra'))
    {
        for (let at = 0; at < pixels.length; at += 4)
        {
            const blue = pixels[at];
            pixels[at] = pixels[at + 2];
            pixels[at + 2] = blue;
        }
    }
    return { width: surface.width, height: surface.height, pixels };
}

/**
 * @param {{ width: number, height: number, pixels: Uint8Array }} image
 * @param {{ name: string, x: number, y: number }[]} points
 */
function sample(image, points){
    return points.map(point=>{
        const at = (point.y * image.width + point.x) * 4;
        return {
            name: point.name,
            x: point.x,
            y: point.y,
            rgba: [image.pixels[at], image.pixels[at + 1],
                image.pixels[at + 2], image.pixels[at + 3]],
        };
    });
}

/**
 * The colours the frame is actually made of, most common first. A frame that
 * is one colour, or one that is empty, says so here without anyone having to
 * guess which pixel to look at.
 *
 * @param {{ pixels: Uint8Array }} image
 */
function census(image){
    /** @type {Map<number, number>} */
    const counts = new Map();
    for (let at = 0; at < image.pixels.length; at += 4)
    {
        const colour = (image.pixels[at] << 16 | image.pixels[at + 1] << 8
            | image.pixels[at + 2]) >>> 0;
        counts.set(colour, (counts.get(colour) ?? 0) + 1);
    }
    return [...counts]
        .sort((left, right)=>right[1] - left[1])
        .slice(0, 6)
        .map(([colour, count])=>({ rgb: colour, count }));
}

/**
 * Runs one guest program and reports what came out of it.
 *
 * @param {{ exe: string, samples: { name: string, x: number, y: number }[],
 *           words: number, maxTurns?: number, graphicsWorker?: boolean | string,
 *           child?: string, rust?: boolean | 'opengl-whole' }} request
 *     `child`: the program as a child, C:\\a.exe, that `exe` starts in a worker
 *     of its own and waits on
 * @returns {Promise<any>}
 */
async function run(request){
    const handle = await opened;
    if (!handle.available)
    {
        return { ok: false, reason: handle.reason, gpu: false };
    }

    // Asked for, the Direct3D devices draw in the graphics worker, on a
    // device of its own, and its frames come back to this one.
    const graphics = request.graphicsWorker
        ? requireGraphicsWorker({
            url: new URL('../../../src/host/graphics.worker.js', import.meta.url),
            frames: request.graphicsWorker === true ? 'bitmap' : request.graphicsWorker })
        : null;
    /** @type {any} */
    let presented = null;
    const app = await createApp({
        executable: fromBase64(request.exe),
        ...request.rust ? { graphics: { rust: request.rust } } : {},
        ...request.child ? {
            concurrency: 2,
            storage: { load: async()=>({
                files: [{ path: 'C:\\a.exe', bytes: fromBase64(/** @type {string} */ (request.child)) }],
            }) },
        } : {},
        screen: { width: 320, height: 240, bitsPerPixel: 32 },
        device: {
            device: handle.device,
            queue: handle.device.queue,
            openWorker: graphics ?? undefined,
            /** @param {any} frame */
            presentTo: frame=>{
                presented = frame;
            },
        },
    });

    /** @type {number[]} */
    const bytes = [];
    app.attachLog((/** @type {number} */ unused, /** @type {string} */ text)=>{
        for (const character of text)
        {
            bytes.push(character.charCodeAt(0));
        }
    });

    /** @type {any} */
    const result = { ok: false, gpu: true, adapter: handle.adapter, errors, lost: [] };
    app.on('loss', (/** @type {any} */ { api, detail })=>result.lost.push(`${api}: ${detail}`));
    try
    {
        result.exitCode = await app.run({ maxTurns: request.maxTurns ?? 200000 });
        result.ok = true;
    }
    catch (e){
        const failure = /** @type {any} */ (e);
        result.error = failure.message;
        result.reason = failure.reason;
        result.trace = failure.traceText;
    }

    // The program is answered before its frame reaches the queue -- Present
    // returns and the submission happens on the chain behind it -- so a
    // read-back taken the instant the program exits reads nothing.
    const deadline = performance.now() + 5000;
    for (;;)
    {
        if (presented || performance.now() > deadline)
        {
            break;
        }
        await new Promise(resolve=>setTimeout(resolve, 20));
    }

    // A program that dumps its answers as text is read by whoever drives.
    result.text = String.fromCharCode(...bytes.slice(0, 4096));
    result.report = [];
    for (let index = 0; index < request.words && index * 4 + 3 < bytes.length; index++)
    {
        const at = index * 4;
        result.report.push((bytes[at] | bytes[at + 1] << 8
            | bytes[at + 2] << 16 | bytes[at + 3] << 24) >>> 0);
    }

    if (presented)
    {
        // OpenGL presents the texture a frame is shown through before its
        // recording is replayed into it, once the replay's pipelines are
        // built: the picture is there when the device's frames stop coming.
        let frames = -1;
        for (let quiet = 0, tries = 0; quiet < 2 && tries < 50; tries++)
        {
            await new Promise(resolve=>setTimeout(resolve, 150));
            const now = app.debug.tables().find((/** @type {any} */ entry)=>entry.name
                === 'graphics')?.metrics?.backend?.counters?.frames ?? 0;
            quiet = now === frames ? quiet + 1 : 0;
            frames = now;
        }
        await handle.device.queue.onSubmittedWorkDone();
        const image = await readBack(handle.device, presented.surface);
        self.postMessage({ image });
        result.frame = {
            index: presented.frameIndex,
            width: image.width,
            height: image.height,
            format: presented.surface.format,
        };
        result.samples = sample(image, request.samples);
        result.colours = census(image);
    }

    const diagnostics = app.debug.tables();
    /** @param {string} name */
    const metrics = name=>diagnostics.find((/** @type {any} */ entry)=>entry.name === name)
        ?.metrics ?? null;
    result.graphics = metrics('graphics');
    result.sharedMemory = metrics('cpu')?.sharedMemory ?? null;
    const cork = metrics('cpu')?.cork;
    result.translation = cork ? { translatedShare: cork.translatedShare, worker: cork.worker,
        refused: cork.refused } : null;
    result.bridge = {
        calls: metrics('bridge')?.calls,
        lastCall: metrics('bridge')?.lastCall,
        comInterfaces: metrics('bridge')?.comInterfaces,
        comMethods: metrics('bridge')?.comMethods,
        sequence: metrics('bridge')?.sequence,
    };

    await app.dispose();
    return result;
}

self.onmessage = event=>{
    run(event.data).then(result=>self.postMessage({ result }),
        error=>self.postMessage({ result: { ok: false, error: String(error?.message ?? error) } }));
};

opened.then(({ available, reason, adapter })=>
    self.postMessage({ gpu: { available, reason, adapter } }),
error=>self.postMessage({ gpu: { available: false, reason: String(error?.message ?? error) } }));
