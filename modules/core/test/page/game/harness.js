/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The harness that points the engine at a real title, on a real GPU.
 *
 * Runs wherever it is created: on the page's own thread, or inside a worker
 * the page hands an OffscreenCanvas to. Whoever owns the GPU device has to be
 * whoever assembles the module graph, so the device is opened here, and the
 * frame is read back here -- both are the same code on either thread, and
 * `game.js` and `worker.js` are only the two ways of reaching it.
 *
 * The bundle is never copied in. It stays on the server and arrives one byte
 * range at a time, because a title's bundle is larger than anything a page
 * should hold and the guest only ever reads a small part of it. That makes the
 * range request the transport, and a server that answers 200 to a range is a
 * failure rather than a slow path -- it would mean pulling the whole file.
 *
 * Nothing here decides whether the run went well. The harness collects what
 * the engine says about itself and leaves the judgement to whoever is driving.
 */

import { createApp } from '../../../src/app.js';
import { placeHooks, watchFrom } from '../../../src/host/serve.js';
import { enginePacing } from '../../../src/host/engine-pacing.js';
import { openEngineEnd, openPageEnd, placePageLink } from '../../../src/host/page-link.js';
import { rangeFetcher } from '../../../src/bundle-fetch.js';
import { leaveRun, losesReadback, requireGraphicsWorker } from '../../../src/host/graphics-worker.js';
import { measureRefresh } from '../../../src/host/screen.js';
import { giveCanvas } from '../../../src/layers/graphics/remote/screen-there.js';
import { executorsOut } from '../../../src/process/figures.js';
import { gpuFeaturesOf, gpuLimitsOf } from '../../../src/layers/graphics/webgpu/features.js';
import { createFakeDevice } from '../../../src/layers/graphics/webgpu/internal/fake-device.fixture.js';
import { createLogReader } from '../../../src/layers/log/reader.js';
import { tellOpen } from '../../../src/system/link-tell.js';
import { createInputRoute } from '../../../src/layers/input/route.js';
import { drainOutput, packCapture, toBase64 } from './sound-drain.js';

/** The run's look at its display (`measureRefresh`). */
let stopMeasuring = ()=>{};

/** How much of each unbounded collection survives the trip back out. */
const LIMITS = {
    // Output whole: a conformance test prints three pieces per failed check,
    // and 400 ended Wine's d3d8 visual at its 130th.
    events: 400, output: 20000, calls: 200, shaders: 2000, divergences: 2000,
    // Whole files, not a tail. A game of this age writes its own crash report,
    // and it names the exception, the address and the module -- all of which
    // are at the top of the file, which is exactly what a tail throws away.
    file: 1 << 20,
    samples: 200000,
    // The head of a run, because what a program decides it decides early. A
    // caller after something that happens later says how much more to keep:
    // the cap is what stops a long run turning into hundreds of megabytes of
    // text, not a judgement about which end matters.
    log: 400000,
    lifetimes: 20000,
};

/**
 * Where the guest was, and how much it retired while it was there.
 *
 * Weighted, because a sample per scheduler turn counts a parked thread that
 * retired two instructions the same as a working one that retired a hundred
 * thousand -- and an unweighted profile of this machine therefore reads as
 * though it spends a seventh of its life in the park loop.
 *
 * Folded in as the samples arrive rather than kept as a list. A title at a low
 * quantum samples hundreds of thousands of times a second, so a list is capped
 * within a second or two and stops measuring the window at all; the addresses
 * the guest runs are bounded by the code that exists, which is the right thing
 * to keep.
 *
 * @type {Map<number, { retired: number, count: number }>}
 */
const samples = new Map();

/**
 * One retirement at one address, folded into the running account by module
 * and offset rather than kept as a list -- a title at a low quantum samples
 * hundreds of thousands of times a second, and a list stops measuring the
 * window at all once it is capped.
 *
 * @param {number} eip
 * @param {number} retired
 */
export function recordSample(eip, retired){
    const at = samples.get(eip);
    if (at)
    {
        at.retired += retired;
        at.count++;
    }
    else
    {
        samples.set(eip, { retired, count: 1 });
    }
}

/** Begins the sampled account afresh, the way a new window of it should. */
export function resetSamples(){
    samples.clear();
}

/** Written out rather than escaped, so no tooling can mangle it. */
const NEWLINE = String.fromCharCode(10);

/**
 * Count a placed watch even after ordinary calls fill the log. Otherwise an
 * empty search cannot tell a missed call from a routine that never ran.
 *
 * @param {string[]} lines
 * @param {{ logLines?: number, logMatch?: string, logTimes?: boolean }} request
 */
export function createCallLog(lines, request){
    const limit = request.logLines || LIMITS.log;
    const match = request.logMatch ? new RegExp(request.logMatch) : null;
    const hooks = new Map();

    /** @param {string} line @param {any} hook */
    const keep = (line, hook)=>{
        if (match && !match.test(line))
        {
            if (hook)
            {
                hook.filtered++;
            }
        }
        else if (lines.length < limit)
        {
            lines.push(line);
        }
        else if (hook)
        {
            hook.omitted++;
        }
    };
    return {
        hooks,
        /** @param {string} label */
        placed(label){
            if (!hooks.has(label))
            {
                hooks.set(label, { label, calls: 0, answers: 0, filtered: 0, omitted: 0 });
            }
        },
        /** @param {any} call */
        onCall(call){
            const hook = call.kind === 'forwarded' && hooks.get(call.name);
            if (hook)
            {
                hook.calls++;
            }
            if (lines.length < limit || hook)
            {
                keep(request.logTimes
                    ? `${performance.now().toFixed(1)} ${formatCall(call)}`
                    : formatCall(call), hook);
            }
        },
        /** @param {any} back */
        onReturn(back){
            const hook = hooks.get(back.name);
            if (hook)
            {
                hook.answers++;
            }
            keep(`${back.name} -> ${JSON.stringify(back.result)} `
                + (back.strings ?? []).join(' '), hook);
        },
    };
}

/**
 * One host call as a line, the same shape the command-line probe prints.
 *
 * @param {any} call
 * @returns {string}
 */
function formatCall(call){
    const args = (call.args ?? []).map((/** @type {number} */ value,
        /** @type {number} */ index)=>(
        call.strings?.[index]
            ? `${JSON.stringify(call.strings[index])}@0x${(value >>> 0).toString(16)}`
            : `0x${(value >>> 0).toString(16)}`)).join(', ');
    const from = `0x${(call.from >>> 0).toString(16).padStart(8, '0')}`;
    const left = call.error ? `  [err ${call.error}]` : '';
    // Whose call: every process of a run writes to one log, and two copies of
    // one program share every address.
    const who = call.process === undefined ? ''
        : `${String(call.image ?? '').split('\\').pop()}#${call.process.toString(16)}`
            + `${call.thread === undefined ? '' : `/${call.thread}`}  `;
    return `${who}${from}  ${call.name}(${args}) = ${call.result}${left}`;
}

/**
 * The guest's regions, lowest first, as the memory layer reports them.
 *
 * @param {string[]} layout
 */
function regionsOf(layout){
    return layout.map(entry=>{
        const [name, extent] = entry.split(' ');
        const [base, size] = extent.split('+').map(Number);
        return { name, base, end: base + size };
    }).sort((left, right)=>left.base - right.base);
}

/**
 * Where the guest spent its instructions, by module and offset.
 *
 * Counted here rather than sent out raw: a couple of hundred thousand addresses
 * is megabytes over the wire, and the only thing anyone reads is the top of the
 * histogram. A page says which function; an exact address says which loop, and
 * a program that has stopped making progress is sitting in one.
 *
 * @param {string[]} layout  As the memory layer reports it.
 * @returns {(address: number, mask?: number) => string}
 */
function symboliser(layout){
    const regions = regionsOf(layout);

    return (address, mask = 0xffffffff)=>{
        const region = regions.find(entry=>address >= entry.base && address < entry.end);
        return region
            ? `${region.name}+0x${((address - region.base) & mask).toString(16)}`
            : '<unmapped>';
    };
}

/**
 * Instructions credited to each module, heaviest first.
 *
 * The same walk the histograms make, kept at module granularity: a title's own
 * code is one region and the CRT it links another, so this is the number that
 * says whether the guest's time is the game or the library under it.
 *
 * @param {{ address: number, weight: number }[]} entries
 * @param {string[]} layout
 */
export function byModule(entries, layout){
    const regions = regionsOf(layout);
    /** @type {Map<string, number>} */
    const counts = new Map();
    let total = 0;
    for (const { address, weight } of entries)
    {
        const region = regions.find(entry=>address >= entry.base && address < entry.end);
        const name = region ? region.name : '<unmapped>';
        counts.set(name, (counts.get(name) ?? 0) + weight);
        total += weight;
    }
    return [...counts].sort((left, right)=>right[1] - left[1])
        .map(([at, count])=>({ at, count, share: count / Math.max(1, total) }));
}

/**
 * @param {string[]} layout  As the memory layer reports it.
 */
export function profile(layout){
    if (samples.size === 0)
    {
        return null;
    }
    const where = symboliser(layout);
    let turns = 0;
    let retired = 0;
    for (const one of samples.values())
    {
        turns += one.count;
        retired += one.retired;
    }
    /** @param {number} mask @param {number} keep */
    const histogram = (mask, keep)=>{
        /** @type {Map<string, number>} */
        const counts = new Map();
        for (const [eip, one] of samples)
        {
            const key = where(eip, mask);
            counts.set(key, (counts.get(key) ?? 0) + one.retired);
        }
        return [...counts].sort((left, right)=>right[1] - left[1]).slice(0, keep)
            .map(([at, count])=>({ at, count, share: count / Math.max(1, retired) }));
    };

    return {
        samples: turns,
        retired,
        // The window's own modules, from the same samples the pages are.
        modules: byModule([...samples].map(([address, one])=>(
            { address, weight: one.retired })), layout),
        pages: histogram(~0xfff, 16),
        exact: histogram(~0, 32),
    };
}

/**
 * The `cpu` layer's always-on sampler, named against the memory layer's
 * module layout the same way a bridge call's own `from` address is
 * (`result.bridge.recent`'s `fromName`). The engine reports raw address
 * buckets on purpose and leaves this
 * resolving step to whoever reads them.
 *
 * @param {{ slices: number, overflow: number, top: { address: number,
 *     instructions: number, ms: number, samples: number }[] } | undefined} sampler
 * @param {string[]} layout  As the memory layer reports it.
 */
export function guestSamples(sampler, layout){
    if (!sampler)
    {
        return null;
    }
    const where = symboliser(layout);
    return {
        slices: sampler.slices,
        overflow: sampler.overflow,
        top: sampler.top.map(bucket=>({
            at: where(bucket.address),
            instructions: bucket.instructions,
            samples: bucket.samples,
        })),
    };
}

/**
 * @typedef {Object} GpuHandle
 * @property {boolean} available
 * @property {string} [reason]
 * @property {any} [device]  once `open` made it
 * @property {() => Promise<any>} [open]  the device, made by the first who needs one here
 * @property {any} [adapter]
 */

/**
 * The adapter, or the reason there is none.
 *
 * A machine with no WebGPU is an answer rather than a failure of this page, so
 * it travels back the same way a run does.
 *
 * @param {string[]} errors
 * @returns {Promise<GpuHandle>}
 */
async function openGpu(errors){
    if (!navigator.gpu)
    {
        return { available: false, reason: 'navigator.gpu is not defined' };
    }
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter)
    {
        return { available: false, reason: 'no adapter answered requestAdapter' };
    }
    /** @type {Promise<any> | null} */
    let opening = null;
    const info = adapter.info ?? {};
    /** @type {GpuHandle} */
    const handle = {
        available: true,
        // The product's device, so a run here draws as the launcher's does.
        open: ()=>opening ??= adapter.requestDevice({ requiredFeatures: gpuFeaturesOf(adapter),
            requiredLimits: gpuLimitsOf(adapter) }).then(device=>{
            device.addEventListener('uncapturederror', (/** @type {any} */ event)=>{
                errors.push(`gpu:${event.error.message}`);
            });
            handle.device = device;
            return device;
        }),
        adapter: {
            vendor: info.vendor ?? '',
            architecture: info.architecture ?? '',
            description: info.description ?? '',
            fallback: adapter.isFallbackAdapter === true,
        },
    };
    return handle;
}

/**
 * A device that takes every call and draws nothing (`fakeGpu`), for a run that
 * measures the engine alone: a software rasteriser shares the machine's cores
 * with it and holds it waiting for frames, which a person's GPU does not.
 *
 * @param {string[]} features  the optional features it says it has
 * @returns {GpuHandle}
 */
function fakeDevice(features){
    // Quiet: nothing reads a log of the calls here, and keeping one costs
    // what the run is there to measure. Empty: a GPU's memory is not the tab's.
    const gpu = createFakeDevice({ quiet: true, empty: true, features });
    Object.assign(gpu.device, { queue: gpu.queue, features: new Set(features),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    return { available: true, device: gpu.device,
        adapter: { vendor: 'fake', architecture: '', description: 'draws nothing',
            fallback: false } };
}

/**
 * The same pixels with the first and third byte of each exchanged.
 *
 * @param {Uint8Array} bytes
 * @returns {Uint8Array}
 */
function swapRedAndBlue(bytes){
    const swapped = new Uint8Array(bytes);
    for (let at = 0; at < swapped.length; at += 4)
    {
        const first = swapped[at];
        swapped[at] = swapped[at + 2];
        swapped[at + 2] = first;
    }
    return swapped;
}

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
 * Files a run puts on the volume before the program's first instruction, in
 * the shape `createApp`'s `storage` loader answers with: what an earlier run
 * wrote (a recorded demo, a saved profile) handed to the next one, so a title
 * can be started on something only it knows how to produce.
 *
 * @param {{ path: string, base64: string }[]} files
 * @returns {{ path: string, bytes: Uint8Array }[]}
 */
export function seedFiles(files){
    return files.map(file=>({ path: file.path, bytes: fromBase64(file.base64) }));
}

/**
 * The presented texture, brought back as bytes.
 *
 * Rows arrive padded to the copy alignment, so the padding is dropped here and
 * the caller sees a tight RGBA image.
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
    const image = tightRgba(new Uint8Array(staging.getMappedRange()), bytesPerRow, surface);
    staging.unmap();
    staging.destroy();
    return image;
}

/**
 * A picture's rows without what pads them, red first.
 *
 * @param {Uint8Array} padded @param {number} bytesPerRow
 * @param {{ width: number, height: number, format: string }} surface
 */
function tightRgba(padded, bytesPerRow, surface){
    const pixels = new Uint8Array(surface.width * surface.height * 4);
    for (let row = 0; row < surface.height; row++)
    {
        pixels.set(
            padded.subarray(row * bytesPerRow, row * bytesPerRow + surface.width * 4),
            row * surface.width * 4);
    }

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
 * Reads what the graphics worker shows, which has the canvas (`remote/screen-watch.js`), and hears
 * of each picture presented there.
 *
 * @param {{ worker: any, link: any }} drawing
 * @param {(presents: number, frameIndex: number) => void} presented
 */
async function screenReader({ worker, link }, presented){
    /** @type {Map<number, (image: any, reason?: string) => void>} */
    const asked = new Map();
    let asks = 0;
    worker.addEventListener('message', (/** @type {{ data: any }} */ { data })=>{
        if (data?.type !== 'seen')
        {
            return;
        }
        const { id, reason, pixels, bytesPerRow, width, height, format, frameIndex,
            presents } = data;
        asked.get(id)?.(pixels ? { ...tightRgba(pixels, bytesPerRow, { width, height, format }),
            format, frameIndex, presents } : null, reason);
    });
    link.handlers.screen.presented = presented;
    await link.link.call('graphics', 'screenWatch', []);
    return {
        /** The picture on the screen now. @returns {Promise<any>} */
        now: ()=>new Promise((resolve, reject)=>{
            const id = ++asks;
            asked.set(id, (image, reason)=>{
                asked.delete(id);
                if (image)
                {
                    resolve(image);
                    return;
                }
                reject(new Error(reason));
            });
            link.link.tell('graphics', 'screenRead', [id, 0]);
        }),
        /**
         * The next pictures, each as it is shown; null for one that could not be read.
         *
         * @param {number} count @param {(image: any) => void} take
         */
        next(count, take){
            const id = ++asks;
            asked.set(id, take);
            link.link.tell('graphics', 'screenRead', [id, count]);
        },
    };
}

/**
 * The colours the frame is made of, most common first. A frame that is one
 * colour says so here without anyone having to guess which pixel to look at.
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
 * How opaque the presented frame is.
 *
 * A back buffer whose Direct3D format carries no alpha still has one in the
 * texture it is rendered into, and whatever the draws left there decides how
 * much of the page shows through when the frame is painted. A frame that is
 * not fully opaque is being composited against something the program never
 * knew about, and nothing in the colours says so.
 *
 * @param {{ pixels: Uint8Array }} image
 */
function opacity(image){
    let low = 255;
    let high = 0;
    let belowFull = 0;
    for (let at = 3; at < image.pixels.length; at += 4)
    {
        const alpha = image.pixels[at];
        low = Math.min(low, alpha);
        high = Math.max(high, alpha);
        if (alpha < 255)
        {
            belowFull++;
        }
    }
    return { low, high, belowFull, of: image.pixels.length / 4 };
}

/**
 * @param {any} canvas   A canvas or an OffscreenCanvas; a 2D context either way.
 * @param {{ width: number, height: number, pixels: Uint8Array }} image
 */
function show(canvas, image){
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    context.putImageData(
        new ImageData(new Uint8ClampedArray(image.pixels), image.width, image.height), 0, 0);
}

/**
 * Reads the other end of the sound output, at the rate a device would.
 *
 * A real page on shared memory hands the far end to an audio worklet running
 * on the browser's own audio-rendering thread; this harness has no `<audio>`
 * a person is meant to hear, so rather than create a real one it stands in
 * for it here instead -- which is deliberately not a no-op: `READ` only ever
 * moves as a block is mixed, so with nothing ever calling it a track's
 * backlog policy (`DROP_TO`) would mark where to skip to but `playedBytes()`
 * would stay at zero forever, and a program waiting on a buffer position
 * would wait forever with it. Unlike a real worklet it is not audible, and
 * unlike a real worklet it is not what a shipped page does -- the launcher's
 * own page creates the real one, on its own thread. This one is not: in the
 * harness's own worker mode this file runs *inside* the engine worker, the
 * same thread a profile of the engine measures, so a run through this stand-
 * in still carries the mixing's cost in that profile, just
 * moved off the per-turn `pump()` call into this timer instead of gone --
 * see `dbg/opengl/report-next-2.md` for what that costs in practice.
 *
 * @param {any} app
 * @param {{ fromMs: number, toMs: number, blocks: Int16Array[] } | null} [capture]
 *     what was mixed between two moments of the run, kept to be written out
 * @param {((output: any, sampleRate: number) => void) | undefined} [elsewhere]
 *     who plays the output instead, on a thread of its own: the page, when the
 *     engine runs in a worker, as a launcher's worklet reads it off the engine's
 * @returns {string} how the sound is read
 */
function drainSound(app, capture = null, elsewhere = undefined){
    const drain = ()=>{
        const { sampleRate } = app.audio.format();
        return elsewhere ? elsewhere(app.soundOutput(), sampleRate)
            : drainOutput(app.soundOutput(), sampleRate, capture);
    };
    if (app.audio.table?.())
    {
        drain();
    }
    else
    {
        // Made at the program's first sound device, and told then.
        app.on('sound-table', (/** @type {{ id: unknown, table: Uint8Array }} */ event)=>{
            if (event.id === 'run')
            {
                drain();
            }
        });
    }
    return elsewhere ? 'table, on the page' : 'table';
}

/**
 * How a request's warm-store fields become the bundle option `createApp`
 * reads. Nothing durable by default: the page is thrown away with the
 * browser, and a cache here would only measure how fast this machine writes.
 * A run measuring a warm store asks for `store: 'local'` itself, in a browser
 * profile that survives the shutdown that would otherwise throw the cache
 * away with everything else.
 *
 * @param {{ store?: string, prefetch?: boolean, bundleId?: string }} request
 */
export function bundleStoreOptions(request){
    return {
        store: request.store ?? null,
        prefetch: request.prefetch === true,
        id: request.bundleId ?? undefined,
    };
}

/**
 * Everything the engine will say about itself while it runs, kept bounded.
 *
 * @param {any} app
 * @param {any} collected
 */
export function listen(app, collected){
    // Each shader the program compiled, source and bytecode, for the driver
    // to write out beside the report.
    // Every divergence and loss, in a list of its own: the events' cap is spent on
    // the libraries a program loads first, and what it was refused later was lost.
    for (const name of ['divergence', 'loss', 'unimplemented', 'warning'])
    {
        app.on(name, (/** @type {any} */ payload)=>{
            if (collected.divergences.length < LIMITS.divergences)
            {
                collected.divergences.push({ kind: name, payload });
            }
        });
    }
    app.on('shader-compiled', (/** @type {any} */ record)=>{
        if (collected.shaders.length < LIMITS.shaders)
        {
            collected.shaders.push({ api: record.api, profile: record.profile,
                entry: record.entry, defines: record.defines, flags: record.flags,
                source: record.source, included: record.included, messages: record.messages,
                tokens: record.tokens ? toBase64(new Uint8Array(record.tokens.buffer,
                    record.tokens.byteOffset, record.tokens.byteLength)) : null });
        }
    });
    app.on('error', (/** @type {any} */ payload)=>{
        collected.failures.push({
            reason: payload.reason ?? payload.error?.reason,
            message: payload.error?.message ?? payload.message,
            // Deep enough to name the host call that faulted, past the memory
            // layer's own frames.
            stack: String(payload.error?.stack ?? payload.stack ?? '').split('\n')
                .slice(0, 24).join('\n'),
            trace: payload.traceText ?? payload.text ?? payload.error?.traceText,
        });
    });
    app.on('resolved', (/** @type {any} */ asked)=>{
        if (asked.found === 0)
        {
            collected.missing.push(`${asked.module}!${asked.name}`);
        }
    });
    app.attachLog((/** @type {number} */ stream, /** @type {string} */ text)=>{
        if (collected.opens && !collected.openedLine && collected.opens.test(text))
        {
            collected.openedLine = { at: performance.now(), line: text.trim().slice(0, 80) };
        }
        if (collected.output.length < LIMITS.output)
        {
            collected.output.push(`[${stream}] ${text}`);
        }
    });
    // A run whose processes start others -- an installer's redistributable, a
    // launcher's game -- has more than one image. Without these a report from
    // such a run looks like one process throughout, which is the one thing it
    // was not.
    for (const name of ['libraries', 'libraries-missing', 'libraries-attached',
        'library-loaded', 'library-missing', 'unimplemented', 'warning', 'debug',
        'bundle', 'bundle-unavailable', 'divergence', 'process-started', 'process-child',
        'hooks-bound', 'hook-error', 'process-create', 'process-resumed', 'process-server',
        'process-server-exit', 'exit', 'error'])
    {
        app.on(name, (/** @type {any} */ payload)=>{
            if (collected.events.length < LIMITS.events)
            {
                // An error is kept whole enough to read, its message and stack
                // first (an Error's own are not enumerable, so JSON drops
                // them): what a child's failure leaves nowhere else.
                const error = payload?.error;
                const told = name === 'error' ? { message: error?.message ?? payload?.message,
                    stack: String(error?.stack ?? '').slice(0, 3000), ...payload } : payload;
                // A last chance's dump - registers, the stack above esp - is
                // a debug line, and the frames it names are the lead.
                collected.events.push(`[${name}] ${JSON.stringify(told)
                    .slice(0, name === 'error' || name === 'debug' ? 12000 : 300)}`);
            }
        });
    }
    // A message box parks the guest thread until somebody presses a button,
    // and nothing on this page ever will. The box's own default is pressed for
    // it, which is the answer the engine gave before a box waited at all, so a
    // run that ends on one still ends.
    app.on('message-box', (/** @type {any} */ payload)=>{
        if (collected.events.length < LIMITS.events)
        {
            collected.events.push(`[message-box] ${JSON.stringify({
                caption: payload.caption, text: payload.text, type: payload.type,
            }).slice(0, 300)}`);
        }
        app.answerMessageBox?.(payload.id, payload.defaultButton ?? 1);
    });
}

/**
 * Types a key or clicks at a wall-clock moment, not a presented frame: a
 * screen that stops presenting while it waits for a key or a click -- a
 * dialog box, a film waiting on its first frame -- cannot be reached by a
 * frame number, because the frame it would be sent on never comes.
 *
 * @param {any} app
 * @param {{ keyTimes?: { code: string, atMs: number, holdMs?: number }[],
 *     clickTimes?: { x: number, y: number, atMs: number, holdMs?: number }[],
 *     moveTimes?: { x: number, y: number, atMs: number }[],
 *     pointer?: { x: number, y: number } | null }} request
 */
export function scheduleKeyTimes(app, request){
    for (const move of request.moveTimes ?? [])
    {
        setTimeout(()=>{
            // A held pointer is put where it was moved to, frame after frame.
            if (request.pointer)
            {
                request.pointer.x = move.x;
                request.pointer.y = move.y;
            }
            app.input.send({ kind: 'pointerMove', x: move.x, y: move.y, dx: 0, dy: 0 });
        }, move.atMs);
    }
    for (const click of request.clickTimes ?? [])
    {
        setTimeout(()=>{
            app.input.send({ kind: 'pointerMove', x: click.x, y: click.y, dx: 0, dy: 0 });
            app.input.send({ kind: 'pointerButton', button: 'left', down: true });
        }, click.atMs);
        setTimeout(()=>app.input.send({ kind: 'pointerButton', button: 'left', down: false }),
            click.atMs + (click.holdMs ?? 120));
    }
    for (const key of request.keyTimes ?? [])
    {
        setTimeout(()=>app.input.send({ kind: 'key', code: key.code, down: true }),
            key.atMs);
        setTimeout(()=>app.input.send({ kind: 'key', code: key.code, down: false }),
            key.atMs + (key.holdMs ?? 120));
    }
}

/**
 * Presses the buttons a wizard shows, by their labels, as a person reading
 * the screen would: whenever the windows shown change, once they have had
 * `settleMs` to paint, the first label of the list that an enabled button on
 * the screen carries is clicked at the button's centre. An installer's pages
 * come at moments no wall clock or frame count foretells -- a copy takes as
 * long as it takes -- and a page names its way on.
 *
 * Labels compare without their mnemonic `&` and without regard to case. A
 * check box or a radio button is pressed once, as it toggles. Returns the
 * function that stops it.
 *
 * @param {any} app
 * @param {{ presses?: string[], pressSettleMs?: number, pressEveryMs?: number }} request
 * @param {(line: string) => void} [say]  each press, as it is made
 */
export function schedulePresses(app, request, say = ()=>{}){
    const labels = (request.presses ?? []).map(label=>label.replace(/&/g, '').toLowerCase());
    if (labels.length === 0)
    {
        return ()=>{};
    }
    /** @param {any} window */
    const labelOf = window=>String(window.title ?? '').replace(/&/g, '').trim().toLowerCase();
    /** The windows on the screen, and a key that changes when they do. */
    const current = ()=>{
        /** @type {any[]} */
        let windows;
        try
        {
            windows = app.debug?.windows?.() ?? [];
        }
        catch {
            windows = [];
        }
        const byHwnd = new Map(windows.map(window=>[window.hwnd, window]));
        /** @param {any} window @returns {boolean} */
        const shown = window=>window.visible && (!window.child
            || (byHwnd.has(window.parent) && shown(byHwnd.get(window.parent))));
        const showing = windows.filter(shown);
        // A button takes a click only while every window it is inside does:
        // a modal box disables its owner, and the owner's buttons with it.
        /** @param {any} window @returns {boolean} */
        const usable = window=>window.enabled !== false && (!window.child
            || (byHwnd.has(window.parent) && usable(byHwnd.get(window.parent))));
        return { showing: showing.map(window=>({ ...window, enabled: usable(window) })),
            key: showing.map(window=>`${window.hwnd}:${window.title}:${usable(window)}`)
                .join('|') };
    };
    const toggled = new Set();
    let seenKey = '';
    let settling = false;
    let stopped = false;
    const look = ()=>{
        if (settling || stopped)
        {
            return;
        }
        const { key } = current();
        if (key === seenKey)
        {
            return;
        }
        seenKey = key;
        settling = true;
        setTimeout(()=>{
            settling = false;
            const now = current();
            // A screen that changed while it settled settles again first.
            if (stopped || now.key !== key)
            {
                return;
            }
            const buttons = now.showing.filter(window=>/button$/i.test(String(window.className))
                && window.enabled !== false && window.rect && !toggled.has(window.hwnd));
            for (const label of labels)
            {
                const button = buttons.find(window=>labelOf(window) === label);
                if (!button)
                {
                    continue;
                }
                const style = parseInt(String(button.style ?? '0'), 16) & 0xf;
                // BS_CHECKBOX through BS_AUTORADIOBUTTON toggle; a push
                // button is pressed again whenever it shows again.
                if (style >= 2 && style <= 9)
                {
                    toggled.add(button.hwnd);
                }
                const x = (button.rect.left + button.rect.right) >> 1;
                const y = (button.rect.top + button.rect.bottom) >> 1;
                say(`press "${button.title}" at ${x},${y}`);
                app.input.send({ kind: 'pointerMove', x, y, dx: 0, dy: 0 });
                app.input.send({ kind: 'pointerButton', button: 'left', down: true });
                setTimeout(()=>app.input.send(
                    { kind: 'pointerButton', button: 'left', down: false }), 100);
                // Looked at afresh: a press the program did not take is made
                // again once the screen has settled.
                seenKey = '';
                return;
            }
        }, request.pressSettleMs ?? 1500);
    };
    const timer = setInterval(look, request.pressEveryMs ?? 250);
    return ()=>{
        stopped = true;
        clearInterval(timer);
    };
}

/**
 * @typedef {Object} PresentState
 * @property {any} presented          The last frame this run presented.
 * @property {boolean} pointerDown    Whether the held pointer's button is down.
 * @property {{ x: number, y: number }} pointerAt  Where the last click left it.
 * @property {any[]} [inputs]          The pointer and key messages sent, each with its present.
 * @property {ReturnType<typeof createInputRoute>} [route]  The clicks and keys still to send.
 * @property {number[]} gaps          Milliseconds between one present and the next.
 * @property {number[]} times         Each present's wall-clock time (ms since the epoch), so a
 *                                    driver can count the frames inside a window of its own.
 * @property {number} lastPresent     `performance.now()` at the previous present, or 0.
 * @property {number} firstPresent    `performance.now()` at the first present, or 0.
 * @property {number} presents        How many frames this harness has presented, ever.
 * @property {Int32Array} [counted]     The same count in a shared word, for the page.
 * @property {number} [sinceStall]    Frames presented since the last gap of 1.5 s or more.
 * @property {any} [steady]            The log's frame averages, taken once `sinceStall` first
 *                                    reached the request's `steadyFrames`, and the
 *                                    translator's counters a frame over the same frames.
 * @property {any} [steadyFrom]        The translator's counters 240 frames before that.
 * @property {any[]} [series]           A row every `series` presents (see `seriesRow`).
 * @property {Map<number, any>} [frameRecords]  Every frame of the run the profiler recorded, by
 *                                    its number (`keepFrames`).
 */

/**
 * The profiler's frames taken into the run's own record, each once by its
 * number: the engine keeps the last 240, and a run reads them every 200
 * presents, so every frame of a run is told why if it dropped (frame-drops.js).
 *
 * @param {any} app @param {PresentState} state
 */
function keepFrames(app, state){
    state.frameRecords ??= new Map();
    for (const frame of app.log.frames?.(240) ?? [])
    {
        if (state.frameRecords.size >= LIMITS.samples)
        {
            return;
        }
        // A later window can revise a frame's counters. Keep its latest
        // values, including only the notes used by the drop report.
        const notes = /** @type {Record<string, number | undefined>} */ ({
            interpreted: frame.notes?.interpreted ?? 0,
            instructions: frame.notes?.instructions ?? 0,
            translateMs: frame.notes?.translateMs ?? 0,
            exits: frame.notes?.exits ?? 0,
            heapDelta: frame.notes?.heapDelta,
        });
        for (const name in frame.notes)
        {
            if ((name.startsWith('idle-') || name.startsWith('gfx'))
                && Object.hasOwn(frame.notes, name))
            {
                notes[name] = frame.notes[name];
            }
        }
        state.frameRecords.set(frame.index, { index: frame.index, startedAt: frame.startedAt,
            // `byKind` leaves with the guest the crossings nobody timed; `sampled` is what they
            // are estimated to have cost, to be taken from it and given to the host.
            ms: frame.ms, byKind: frame.byKind, sampled: frame.sampled, idleMs: frame.idleMs,
            waits: frame.waits,
            compiles: frame.compiles, instructions: frame.instructions, notes,
            longest: frame.longest });
    }
}

/**
 * The counts in a list of `name count ...` lines (the kernel's `byThread`, the
 * bridge's `byFunction`), and the ms the second figure carries where it ends in
 * `ms`: what a series row keeps so a window's share of each can be read by
 * subtracting the row before.
 *
 * @param {string[]} lines
 * @returns {Record<string, number[]>}
 */
function countsOf(lines){
    /** @type {Record<string, number[]>} */
    const counts = {};
    for (const line of lines)
    {
        const [name, count, ms] = line.split(' ');
        counts[name] = [Number(count), ms?.endsWith('ms') ? Number(ms.slice(0, -2)) : 0];
    }
    return counts;
}

/**
 * One row of the run's frame series: the log's frame split averaged over the
 * frames since the last row, and the counters a reader turns into rates per
 * frame by subtracting the row before -- the draws the backend encoded, the
 * host calls the bridge dispatched, the guest instructions retired on every
 * executor, each thread's, and each host function's calls and ms. A long run's
 * totals hide how the cost of a frame moves with what the frame draws, and a
 * load's host calls bury a level's; this is what shows them.
 *
 * @param {any} app
 * @param {number} count  frames since the last row
 * @param {number} at     milliseconds since the first present
 */
function seriesRow(app, count, at){
    const frames = app.log.profile(0).recentFrames.slice(-count);
    let ms = 0;
    let host = 0;
    let guest = 0;
    for (const frame of frames)
    {
        ms += frame.ms;
        host += frame.byKind.host + frame.sampled.host;
        guest += frame.byKind.guest + frame.sampled.guest;
    }
    const layers = Object.fromEntries(app.debug.tables()
        .map((/** @type {any} */ layer)=>[layer.name, layer.metrics ?? {}]));
    const counters = layers.graphics?.backend?.counters ?? {};
    const per = frames.length > 0 ? 1 / frames.length : 0;
    return {
        at, frames: frames.length,
        frameMs: ms * per, hostMs: host * per, guestMs: guest * per,
        draws: counters.draws ?? 0, submits: counters.submits ?? 0,
        uploadBytes: (counters.bufferUploadBytes ?? 0) + (counters.textureUploadBytes ?? 0),
        calls: layers.bridge?.calls ?? 0,
        heapMb: (/** @type {any} */ (globalThis).performance?.memory?.usedJSHeapSize ?? 0) / 1048576,
        instructions: layers.cpu?.instructions ?? null,
        byThread: countsOf(String(layers.kernel?.byThread ?? '').split(' | ').filter(Boolean)),
        byFunction: countsOf(layers.bridge?.byFunction ?? []),
        // Each thread's totals (the kernel's `threadTimes`) and each executor's
        // time, so a window shows which thread ran how fast and what it waited for.
        threadTimes: typeof layers.kernel?.threadTimes === 'string'
            ? JSON.parse(layers.kernel.threadTimes) : null,
        // The host's waits by what was waited on and how each ended, and the
        // semaphores' releases and wakes (the kernel's `sync`): which of a
        // window's waits guest code could answer.
        sync: layers.kernel?.sync ?? null,
        executors: {
            own: typeof layers.kernel?.sharedTime === 'string'
                ? JSON.parse(layers.kernel.sharedTime) : null,
            remotes: (layers.cpu?.executors ?? []).map((/** @type {any} */ one)=>({
                index: one.index, retired: one.retired ?? null,
                slicesMs: one.spent?.slicesMs ?? null,
                answerWaitMs: one.spent?.answerWaitMs ?? null,
                idleMs: one.spent?.idleMs ?? null, traps: one.spent?.traps ?? null })),
        },
    };
}

/**
 * One presented frame: counts it, records the gap since the last one, and
 * forwards whatever the request asked to happen at this frame number -- a
 * held pointer, a click a frame long, a key held the same way. The counter is
 * on the harness rather than the run, so it keeps counting across the
 * processes of a run: a launcher's last frame and its game's first are one
 * count.
 *
 * An action's `after` is a frame number, or -- given as `afterSeconds` --
 * a time since the first presented frame, resolved to the first frame
 * presented at or past it: a frame count drifts with the frame rate, so a
 * route timed by frames stops reaching its screens when the program's
 * frames come faster, while the screens themselves arrive on the clock.
 *
 * @param {any} app
 * @param {{ pointer?: { x: number, y: number, dx?: number, dy?: number, down?: boolean },
 *           clicks?: { x: number, y: number, after: number, afterSeconds?: number }[],
 *           keys?: { code: string, after: number, afterSeconds?: number, frames?: number }[],
 *           looks?: { dx: number, dy: number, after: number, afterSeconds?: number,
 *               frames: number }[],
 *           typed?: { text: string, after: number, afterSeconds?: number }[],
 *           pasted?: { text: string, after: number, afterSeconds?: number }[],
 *           steadyFrames?: number, series?: number, snapFrame?: number, snapEvery?: number,
 *           sleeps?: boolean,
 *           snapCount?: number, snapFromStart?: boolean }} request
 * @param {PresentState} state
 * @param {any} frame
 */
export function presentFrame(app, request, state, frame){
    state.presented = frame;
    state.presents++;
    state.counted && Atomics.add(state.counted, 0, 1);
    const now = performance.now();
    if (request.steadyFrames || request.snapFrame)
    {
        // A load stalls for seconds at a time and play does not: the count
        // starts over at every such stall, so the averages taken at it cover
        // the same frames of play in every run of a program that advances one
        // step a frame.
        const stalled = state.lastPresent > 0 && now - state.lastPresent >= 1500;
        state.sinceStall = stalled ? 0 : (state.sinceStall ?? 0) + 1;
        if (stalled)
        {
            // A load's own screens can draw that many frames before the map
            // loads: whatever was taken before the last stall is taken again.
            state.steady = undefined;
            state.steadyFrom = undefined;
        }
        // The translator's counters at both ends of the same 240 frames the
        // log's averages cover: what those frames retired, left for the host
        // by and transferred through, a frame.
        const counters = ()=>{
            const cpu = app.debug.tables().find((/** @type {any} */ one)=>one.name === 'cpu');
            const cork = cpu?.metrics?.cork;
            return cork ? { retired: cork.retired, transfers: cork.transfers, exits: cork.exits }
                : null;
        };
        if (!state.steady && state.sinceStall === request.steadyFrames - 240)
        {
            state.steadyFrom = counters();
        }
        if (!state.steady && state.sinceStall === request.steadyFrames)
        {
            const diagnostics = app.debug.tables();
            const log = diagnostics.find((/** @type {any} */ one)=>one.name === 'log');
            const { averageFrameMs, averageGuestMs, averageHostMs } = log?.metrics ?? {};
            state.steady = { frames: request.steadyFrames, averageFrameMs, averageGuestMs,
                averageHostMs };
            const from = state.steadyFrom;
            const to = counters();
            if (from && to)
            {
                /** @param {number} a @param {number} b */
                const per = (a, b)=>(a - b) / 240;
                state.steady.cork = {
                    retired: per(to.retired, from.retired),
                    // Absent where the run did not count them (countTransfers).
                    ...to.transfers === undefined ? {}
                        : { transfers: per(to.transfers, from.transfers ?? 0) },
                    exits: Object.fromEntries(Object.keys(to.exits ?? {}).map(kind=>[kind,
                        per(to.exits[kind], from.exits?.[kind] ?? 0)])),
                };
            }
        }
    }
    if (state.presents % 200 === 0)
    {
        keepFrames(app, state);
    }
    if (request.series && state.presents % request.series === 0)
    {
        state.series ??= [];
        if (state.series.length < LIMITS.samples)
        {
            state.series.push(seriesRow(app, request.series, now - state.firstPresent));
        }
    }
    if (state.lastPresent > 0 && state.gaps.length < LIMITS.samples)
    {
        state.gaps.push(now - state.lastPresent);
    }
    if (state.times.length < LIMITS.samples)
    {
        state.times.push(performance.timeOrigin + now);
    }
    if (state.firstPresent === 0)
    {
        state.firstPresent = now;
    }
    state.lastPresent = now;
    for (const timed of [request.clicks, request.keys, request.typed, request.pasted,
        request.looks])
    {
        // In their order, each on a present after the one before it has
        // finished: a load that holds the screen for longer than the gap
        // between two of them would otherwise have them all come due on the
        // same present -- two presses and then two releases, one click.
        let free = 0;
        for (const action of timed ?? [])
        {
            if (action.afterSeconds !== undefined && action.after < 0
                && now - state.firstPresent >= action.afterSeconds * 1000
                && state.presents >= free)
            {
                action.after = state.presents;
            }
            if (action.after < 0)
            {
                break;
            }
            // A click takes four presents (`clicks` below), a key its frames
            // and one to let go, anything else one.
            const span = timed === request.clicks ? 4
                : 'frames' in action ? (action.frames ?? 1) + 1 : 2;
            free = Math.max(free, action.after + span);
        }
    }
    // Every pointer and key message this harness sends, with the present it
    // went on: a route that did not do what it should says here whether the
    // press, the release or the motion never left.
    const send = (/** @type {any} */ message)=>{
        state.inputs ??= [];
        if (state.inputs.length < LIMITS.samples)
        {
            state.inputs.push({ present: state.presents, ...message });
        }
        app.input.send(message);
    };
    // A pointer the run asked to hold somewhere, put there every frame: a
    // program that hit-tests the cursor against its own controls draws a
    // different cursor over one than over none, and this page has no mouse
    // of its own to hold still.
    if (request.pointer)
    {
        send({ kind: 'pointerMove',
            x: request.pointer.x, y: request.pointer.y,
            dx: request.pointer.dx ?? 0, dy: request.pointer.dy ?? 0 });
        if (request.pointer.down && !state.pointerDown)
        {
            state.pointerDown = true;
            send({ kind: 'pointerButton', button: 'left', down: true });
        }
    }
    // A click, a frame long, once the program has drawn a number of frames:
    // pressed on one presented frame and released on the next, which is how a
    // person's click reaches a program that reads the button once a frame.
    // Clicks and key taps, each queued on the present it comes due and sent a
    // step a present (`createInputRoute`): a click pushes a cursor a program
    // keeps by relative motion into the corner before it moves to its point,
    // and a key is held for its frames. What comes due together goes in turn.
    state.route ??= createInputRoute(send);
    for (const click of request.clicks ?? [])
    {
        if (state.presents === click.after)
        {
            state.route.click(click.x, click.y);
            state.pointerAt = { x: click.x, y: click.y };
        }
    }
    for (const key of request.keys ?? [])
    {
        if (state.presents === key.after)
        {
            state.route.key(key.code, key.frames ?? 1);
        }
    }
    state.route.tick();
    // Mouse motion without a button, the same every frame for a stretch: how
    // a program that turns its view by relative motion is turned.
    for (const turn of request.looks ?? [])
    {
        if (turn.after >= 0 && state.presents >= turn.after
            && state.presents < turn.after + turn.frames)
        {
            send({ kind: 'pointerMove', x: state.pointerAt.x, y: state.pointerAt.y,
                dx: turn.dx, dy: turn.dy });
        }
    }
    // Typed text: one character a frame, each a key press with its character
    // as the page's keyboard delivers one, released the frame after.
    for (const typed of request.typed ?? [])
    {
        if (typed.after < 0)
        {
            continue;
        }
        const index = state.presents - typed.after;
        if (index >= 0 && index < typed.text.length)
        {
            const character = typed.text[index];
            send({ kind: 'key', code: codeOf(character), down: true });
            send({ kind: 'text', text: character });
        }
        if (index >= 1 && index <= typed.text.length)
        {
            send({ kind: 'key', code: codeOf(typed.text[index - 1]), down: false });
        }
    }
    // Pasted text: on the clipboard first, then the Control-V a program
    // pastes on, released the frame after -- the order the page's own paste
    // gesture arrives in.
    for (const pasted of request.pasted ?? [])
    {
        if (state.presents === pasted.after)
        {
            send({ kind: 'paste', text: pasted.text });
            send({ kind: 'key', code: 'ControlLeft', down: true });
            send({ kind: 'key', code: 'KeyV', down: true });
        }
        else if (state.presents === pasted.after + 1)
        {
            send({ kind: 'key', code: 'KeyV', down: false });
            send({ kind: 'key', code: 'ControlLeft', down: false });
        }
    }
}

/**
 * The KeyboardEvent.code a character is typed with, for the letters, digits
 * and the few punctuation marks a name or a password carries.
 *
 * @param {string} character
 */
function codeOf(character){
    if (/^[a-z]$/i.test(character))
    {
        return `Key${character.toUpperCase()}`;
    }
    if (/^[0-9]$/.test(character))
    {
        return `Digit${character}`;
    }
    return { ' ': 'Space', '.': 'Period', '-': 'Minus', '_': 'Minus', '@': 'Digit2', '/': 'Slash',
        ',': 'Comma', ':': 'Semicolon' }[character] ?? 'KeyA';
}

/** The most fields of a flat table a report keeps: the largest a layer counts in has 18. */
const FLAT_FIELDS = 24;

/**
 * The diagnostics table, reduced to what survives JSON without carrying a ring
 * buffer per layer along with it.
 *
 * @param {any[]} layers
 */
export function scalars(layers){
    return layers.map(layer=>{
        /** @type {Record<string, string | number>} */
        const metrics = {};
        /** @type {string[]} */
        const left = [];
        for (const [name, value] of Object.entries(layer.metrics ?? {}))
        {
            if (typeof value === 'number' || typeof value === 'string')
            {
                metrics[name] = value;
                continue;
            }
            // A small flat structure of numbers is a measurement too, and
            // dropping it is how a counter added to a layer never appears in
            // any report. What this refuses is the thing it was written to
            // refuse: a ring buffer, a table, anything with a shape.
            // A short list of names or numbers is a measurement too: which
            // phases were unbalanced, which stacks were escaped. What is still
            // refused is a list long enough to be a log.
            if (Array.isArray(value) && value.length <= 16
                && value.every(held=>typeof held === 'number' || typeof held === 'string'))
            {
                metrics[name] = /** @type {any} */ (value);
                continue;
            }
            if (value !== null && typeof value === 'object' && !Array.isArray(value))
            {
                // Some counters share a table with nested state. Keep just the
                // measured values when the whole table would not pass below.
                const fields = layer.name === 'cpu' && name === 'frames'
                    ? ['pinned', 'pinsNow', 'badReleases', 'pinsAtGone']
                    : layer.name === 'filesystem' && name === 'pageFile'
                        ? ['holds', 'outstanding', 'copied', 'diskFull', 'unread'] : null;
                if (fields)
                {
                    metrics[name] = /** @type {any} */ (Object.fromEntries(fields
                        .filter(key=>typeof value[key] === 'number').map(key=>[key, value[key]])));
                    // Who holds the homes of the frames away, by kind and name: null, no homes.
                    if (name === 'frames' && value.away !== undefined)
                    {
                        /** @type {any} */ (metrics[name]).away = value.away;
                    }
                    continue;
                }
                const entries = Object.entries(value);
                if (entries.length <= FLAT_FIELDS
                    && entries.every(([, held])=>typeof held === 'number'
                        || typeof held === 'string'))
                {
                    metrics[name] = /** @type {any} */ (value);
                    continue;
                }
            }
            // Named, or a counter grown too large reads as one nobody has.
            value !== null && value !== undefined && typeof value !== 'boolean' && left.push(name);
        }
        if (left.length > 0)
        {
            metrics.leftOut = left.join(' ');
        }
        return { name: layer.name, status: layer.status, metrics };
    });
}

/** How long before a run's time is up its executors are asked for their regions. */
const ASK_BEFORE_MS = 4000;

/** What the report keeps of an executor's row (`executorRow` of the cpu layer). @param {any} one */
export const executorKept = one=>({ index: one.index, retired: one.retired ?? null,
    spent: one.spent ?? null, said: one.said ?? null, interpretedFrom: one.interpretedFrom ?? null,
    // Why its last report was not answered, where it was not; and what it said of itself unasked.
    answer: one.answer ?? null, unanswered: one.unanswered ?? null, brief: one.brief ?? null,
    answeredMsAgo: one.answeredMsAgo ?? null, closed: one.closed === true,
    // Its own translator's account, less the lists a profile run fills.
    cork: one.cork ? { ...one.cork, blockCounts: undefined, storeTrace: undefined } : null });

/** The long calls by this page's clock: the engine's began with its own thread. @param {any} told */
const onThisClock = told=>{
    const moved = (/** @type {any[]} */ calls)=>calls.map(one=>(
        { ...one, at: one.at + told.origin - performance.timeOrigin }));
    return told && { ...told, calls: moved(told.calls), asked: moved(told.asked) };
};

/**
 * Asks the processes for their diagnostics until every executor has answered since this began:
 * they answer between slices, which on a busy game took longer than a moment, and one that had
 * not was missing from the run's report, or in it with what it had said as the run began.
 *
 * @param {() => Promise<(any[] | null)[]>} ask  each process's layer tables, asked anew
 * @param {{ forMs?: number, everyMs?: number }} [limits]
 * @returns {Promise<number>}  the executors still without an answer
 */
export async function executorsAnswered(ask, { forMs = 5000, everyMs = 250 } = {}){
    const began = performance.now();
    for (;;)
    {
        const found = await ask();
        const waited = performance.now() - began;
        const waiting = found.reduce((sum, tables)=>sum + executorsOut(tables, waited), 0);
        if (waiting === 0 || waited >= forMs)
        {
            return waiting;
        }
        await new Promise(resolve=>setTimeout(resolve, everyMs));
    }
}

/**
 * The process a run's report is read from: the one that presented the most
 * frames. The facade speaks for the process started last, and a benchmark
 * that starts helpers after itself (a system scanner beside 3DMark) would
 * otherwise report the helper's empty graphics and none of its own. The
 * facade's own stays chosen while no other presented more.
 *
 * @param {{ image: string, diagnostics: any[] | null, worker?: boolean }[]} found
 *     every process standing (`app.standing()`)
 * @param {number} facadeFrames  the frames the facade's process presented
 * @param {string[]} [facadeCreated]  the graphics APIs the facade's process opened
 * @returns {{ diagnostics: any[] | null,
 *     processes: { image: string, frames: number | null, worker: boolean, chosen: boolean,
 *         created: string[] }[] }}
 *     `diagnostics`: the chosen process's tables, null for the facade's own
 */
export function presentingProcess(found, facadeFrames, facadeCreated = []){
    /** @param {any[] | null} diagnostics */
    const createdOf = diagnostics=>{
        const created = (diagnostics ?? []).find(table=>table.name === 'graphics')
            ?.metrics?.created;
        return Array.isArray(created) ? created.map(String) : [];
    };
    const processes = found.map(({ image, diagnostics, worker })=>{
        const frames = (diagnostics ?? []).find(table=>table.name === 'log')?.metrics?.frames;
        return { image, frames: typeof frames === 'number' ? frames : null,
            worker: worker === true, chosen: false, created: createdOf(diagnostics) };
    });
    let best = -1;
    for (const [index, one] of processes.entries())
    {
        if ((one.frames ?? 0) > Math.max(facadeFrames, best < 0 ? 0 : processes[best].frames ?? 0))
        {
            best = index;
        }
    }
    // Nobody presented, but a process other than the facade's opened a graphics
    // API (a title that draws before its first present, or into a surface only):
    // its account is the run's graphics, which the facade's empty one is not.
    if (best < 0 && facadeCreated.length === 0)
    {
        best = processes.findIndex(one=>one.created.length > 0);
    }
    if (best >= 0)
    {
        processes[best].chosen = true;
    }
    return { diagnostics: best >= 0 ? found[best].diagnostics : null, processes };
}

/**
 * A readout asked across a link that was not answered, as the report says it.
 *
 * @param {unknown} error
 */
const notAnswered = error=>({ notAnswered: `not answered: ${error instanceof Error
    ? `${error.name}: ${error.message}` : String(error)}` });

/**
 * What `standing` reports of each process: the few metrics a stopped run is
 * read from, small enough to cross from a worker every few seconds.
 *
 * @param {any} app
 */
async function standingOf(app, journal = 0){
    return (await app.standing({ journal })).map((/** @type {any} */ { image, diagnostics,
        journal: entries })=>{
        /** @param {string} layer */
        // A process in a worker of its own that ended while asked answers
        // nothing.
        const metrics = layer=>(diagnostics ?? []).find((/** @type {any} */ entry)=>
            entry.name === layer)?.metrics ?? {};
        const kernel = metrics('kernel');
        const bridge = metrics('bridge');
        const win32 = metrics('win32');
        const cpu = metrics('cpu');
        const log = metrics('log');
        // What the process's layers say they hold, by zone (`memory-zones.js`):
        // what the tab's memory is measured against.
        /** @type {Record<string, number>} */
        const held = {};
        for (const entry of diagnostics ?? [])
        {
            for (const [zone, pools] of Object.entries(entry.metrics?.bytesHeld ?? {}))
            {
                for (const [pool, bytes] of Object.entries(pools ?? {}))
                {
                    if (typeof bytes === 'number')
                    {
                        held[`${zone}.${entry.name}.${pool}`] = bytes;
                    }
                }
            }
        }
        return {
            image,
            held,
            phases: (log.topPhases ?? []).slice(0, 8),
            threads: kernel.byState, waiting: kernel.waiting, turns: kernel.turns,
            calls: bridge.calls, lastCall: bridge.lastCall, suspended: bridge.suspendedCalls,
            callingBack: bridge.callingBack ?? null,
            messages: win32.messages,
            windows: (win32.windows ?? []).filter((/** @type {any} */ window)=>window.visible)
                .map((/** @type {any} */ window)=>({ hwnd: window.hwnd, parent: window.parent,
                    className: window.className, title: String(window.title ?? '').slice(0, 60),
                    x: window.x, y: window.y, width: window.width, height: window.height })),
            cpu: { recent: (cpu.recent ?? []).slice(-4), top: (cpu.samples?.top ?? []).slice(0, 8),
                traps: cpu.traps, trapCapacity: cpu.trapCapacity,
                machineMemory: cpu.machineMemory ?? null, tabMemory: cpu.tabMemory ?? null,
                // Where a child's instructions ran, which the report gives of the
                // facade's process alone: two looks make a window's rates.
                instructions: cpu.instructions ?? null,
                cork: cpu.cork ? {
                    translatedShare: cpu.cork.translatedShare, retired: cpu.cork.retired,
                    interpreted: cpu.cork.interpreted,
                    interpretedByScript: cpu.cork.interpretedByScript,
                    forcedSteps: cpu.cork.forcedSteps, forcedAt: cpu.cork.forcedAt,
                    exits: cpu.cork.exits, untranslatedBy: cpu.cork.untranslatedBy,
                } : null },
            com: win32.com ?? null,
            ...entries ? { journal: entries } : {},
        };
    });
}

/**
 * The desktop the facade's process paints into, as the 32-bit pixels and the
 * size: what a person would see of a program that draws with GDI, which the
 * presented frames do not carry.
 *
 * @param {any} app
 * @returns {{ width: number, height: number, pitch: number, pixels: string } | null}
 */
function desktopOf(app){
    const desktop = app.debug?.desktop?.();
    if (!desktop)
    {
        return null;
    }
    return { width: desktop.width, height: desktop.height, pitch: desktop.pitch,
        pixels: toBase64(new Uint8Array(desktop.bytes.buffer, desktop.bytes.byteOffset,
            desktop.bytes.byteLength)) };
}

/**
 * A file's bytes as text: UTF-16 when it opens with that order mark, as a
 * Windows log often does, and one byte a character otherwise; its last
 * `tail` characters.
 *
 * @param {Uint8Array} bytes @param {number} tail
 */
function textTail(bytes, tail){
    const wide = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe;
    const text = new TextDecoder(wide ? 'utf-16le' : 'latin1')
        .decode(wide ? bytes.subarray(2) : bytes);
    return tail > 0 && text.length > tail ? text.slice(text.length - tail) : text;
}

/**
 * Every file under a directory of the volume, as the program sees it: what an
 * install has laid down so far.
 *
 * @param {any} app @param {string} directory
 * @returns {{ path: string, size: number }[]}
 */
function filesUnder(app, directory){
    /** @type {{ path: string, size: number }[]} */
    const out = [];
    /** @param {string} at */
    const walk = at=>{
        for (const entry of app.files.list(at))
        {
            if (entry.directory)
            {
                walk(entry.path);
            }
            else
            {
                out.push({ path: entry.path, size: entry.size });
            }
        }
    };
    try
    {
        walk(directory);
    }
    catch {
        // Not there yet: nothing laid down.
    }
    return out;
}

/**
 * @typedef {Object} Harness
 * @property {Promise<{ available: boolean, reason?: string, adapter?: any }>} gpu
 * @property {(request: any) => Promise<any>} run   One title, and what came out of it.
 * @property {(from: number, count: number) => string} drainLog
 *     The call log in pieces: a quarter of a million lines is twenty
 *     megabytes, more than one evaluation carries back, so the driver asks
 *     repeatedly until it is told there is no more.
 * @property {() => number} logLines
 * @property {() => boolean} clearLog
 *     Drops what the call log holds, so a window measured after it is the
 *     window's own calls rather than whatever filled the cap getting there.
 * @property {() => string} frameReport
 * @property {() => import('../../../../../tools/lib/tab-account.mjs').TabHeld | null} tabHeld
 * @property {() => Promise<{ width: number, height: number, format: string,
 *     pixels: string, frameIndex: number, presents: number } | null>} frameShot
 *     Where a frame's time goes, asked while the run is still going. A report
 *     at the end of a run answers what a whole run cost; this answers what one
 *     frame costs, which is the question a frame rate is.
 * @property {(list?: string, journal?: number) => Promise<{ processes: any[], events: string[],
 *     lifetimes: string[], desktop: any,
 *     files: { path: string, size: number }[] }>} standing
 *     Every process standing, read while the run goes on: its threads and
 *     what they wait on, its parked calls, its windows, and where its
 *     processor last ran -- what an installer several processes deep that
 *     has stopped is diagnosed from, which the frames it presents do not say.
 * @property {string[]} errors
 * @property {{ count: number, gaps: number[] }} presents
 *     When each frame was presented, as the gaps between them in
 *     milliseconds: the shape a picture that stutters has.
 */

/**
 * A stretch of the run recorded some time into it (`debug.stretch`), the run ended once it is.
 *
 * @param {any} app
 * @param {{ afterSeconds: number, instructions: number, proof?: number, to: string }} how
 *     to: where the driver takes the record
 * @param {() => void} ended
 * @returns {() => any}  what came of it, asked at the run's end
 */
function recordStretch(app, { afterSeconds, to, ...asked }, ended){
    /** @type {any} */
    let said = { failed: `not begun: the run ended before its ${afterSeconds} s` };
    setTimeout(()=>{
        said = { failed: 'not finished when the run ended' };
        app.debug.stretch({ ...asked, post: new URL(to, location.href).href })
            .catch((/** @type {any} */ error)=>({ failed: String(error?.message ?? error) }))
            .then((/** @type {any} */ answer)=>{
                said = answer;
                ended();
            });
    }, afterSeconds * 1000);
    return ()=>said;
}

/**
 * A run's waits and its input as the engine's own worker has them (`serve.js`): one pacing
 * (`enginePacing`) over a link with a page, whose end is here too. Measured on a pacing of the
 * harness's own, a run said nothing of the sleep an idle machine takes for a player.
 *
 * @param {Pick<import('../../../src/host/engine-pacing.js').PacingDeps,
 *     'run' | 'turn' | 'concurrency' | 'cork'>} deps
 */
export function asPlayed(deps){
    const memory = placePageLink(deps.run);
    /** @type {((event: any) => void) | null} */
    let take = null;
    const engine = openEngineEnd(memory.a, { engine: {
        input: event=>take?.(event),
    } }, console.error, deps.run);
    const page = openPageEnd(memory.b, ()=>{});
    return {
        options: enginePacing({ ...deps, link: engine.link, threaded: true, hidden: ()=>false }),
        /** Puts what the harness sends on the link. @param {{ send: (event: any) => void }} input */
        inputTo(input){
            const { send } = input;
            take = event=>send(event);
            input.send = event=>page.tell('engine', 'input', [event]);
        },
        close(){
            page.close();
            engine.close();
        },
    };
}

/**
 * Whether the page's canvas shows each frame as it comes (`--headed`). Not over the stand-in GPU
 * (`--fake-gpu`): it draws nothing, and a canvas takes no device but the browser's own.
 *
 * @param {{ live?: boolean, fakeGpu?: boolean }} request
 */
export const showsLive = request=>request.live === true && request.fakeGpu !== true;

/**
 * @param {any} canvas   Where the last frame is shown: the page's, or an
 *     OffscreenCanvas of it inside a worker.
 * @param {{ drainElsewhere?: (table: Uint8Array, ram: WebAssembly.Memory,
 *     sampleRate: number) => void, presented?: Int32Array,
 *     sleeps?: (memory: WebAssembly.Memory, at: number) => void }} [how]
 *     `drainElsewhere`: where the
 *     sound is read, when not on this thread; `presented`: a shared word the presents are
 *     counted in, for a page that has to know when this thread answers nothing
 * @returns {Harness}
 */
export function createHarness(canvas, how = {}){
    /** @type {any} */
    let liveContext = null;
    let liveFormat = '';
    /**
     * A presented frame onto the page's canvas as it comes, for a run a person watches
     * (`--headed`): a copy on the GPU, the canvas in the frame's own format and size.
     *
     * @param {any} device @param {any} frame
     */
    const showLive = (device, frame)=>{
        const surface = frame?.surface;
        if (!surface?.texture
            || (surface.format !== 'bgra8unorm' && surface.format !== 'rgba8unorm'))
        {
            return;
        }
        liveContext ??= canvas.getContext('webgpu');
        if (canvas.width !== surface.width || canvas.height !== surface.height
            || liveFormat !== surface.format)
        {
            canvas.width = surface.width;
            canvas.height = surface.height;
            liveContext.configure({ device, format: surface.format, alphaMode: 'opaque',
                usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
            liveFormat = surface.format;
        }
        const encoder = device.createCommandEncoder({ label: 'live view' });
        encoder.copyTextureToTexture({ texture: surface.texture },
            { texture: liveContext.getCurrentTexture() },
            { width: surface.width, height: surface.height, depthOrArrayLayers: 1 });
        device.queue.submit([encoder.finish()]);
    };
    /** @type {string[]} */
    const errors = [];
    /** @type {string[]} */
    const callLog = [];
    const opened = openGpu(errors);
    /** @type {(() => string) | null} */
    let frameReport = null;
    /** What the run holds, for the tab's account (`tools/lib/tab-account.mjs`).
     * @type {(() => import('../../../../../tools/lib/tab-account.mjs').TabHeld | null) | null} */
    let tabHeld = null;
    /** A line put into the running program's journal.
     * @type {((category: string, text: string) => void) | null} */
    let noted = null;
    /** The memory of the run going on. @type {any} */
    let theRun = null;
    /** @type {any} */
    let running = null;
    /** The run's seconds so far (`run-opening.mjs`). @type {{ at: number, frames: number, files: number }[]} */
    let secondsSoFar = [];
    /** Ends the run being made now, as though its time were up. @type {(() => void) | null} */
    let endRun = null;
    /** What the run in progress has said so far, for `standing`. @type {string[]} */
    let runningEvents = [];
    /**
     * Every process the run started and ended, with when: kept past the cap on
     * events, since an install starts hundreds and the one that never ended is
     * what a stopped run is read from.
     *
     * @type {string[]}
     */
    let runningLifetimes = [];
    /** The frames `snapFrame` asked for, being read back, by frame. @type {Map<number, Promise<any>>} */
    const snaps = new Map();
    /**
     * The frames `frameSeries` asked for: how many presents are still to be
     * read back, those read and not yet taken, and how many are being read.
     *
     * @type {{ left: number, ready: any[], reading: number } | null}
     */
    let series = null;
    /** What is seen where the graphics worker shows it, by asking there; null where it does not.
     * @type {Awaited<ReturnType<typeof screenReader>> | null} */
    let screenRead = null;
    /** @type {PresentState} */
    const presentState = {
        presented: null, pointerDown: false, pointerAt: { x: 0, y: 0 },
        gaps: [], times: [], lastPresent: 0, firstPresent: 0, presents: 0,
        counted: how.presented,
    };

    /**
     * Runs one title and reports what came out of it.
     *
     * @param {{ exe?: string, exeUrl?: string, bundleUrl: string, discUrl?: string,
     *           bundlePrefix?: string,
     *           imagePath: string,
     *           commandLine?: string,
     *           concurrency?: import('../../../src/concurrency.js').Concurrency,
     *           windows?: 'win2000' | 'winxp' | 'win7' | 'win10',
     *           gpuProfile?: 'sm1' | 'sm2' | 'sm3' | 'sm4' | 'sm5' | 'host',
     *           sidecarHooks?: { spec: any, source: string },
     *           logCategories?: Record<string, string>,
     *           logCapacity?: number, logBytes?: number, journalLines?: number,
     *           maxTurns?: number, maxMs?: number | null, trace?: boolean,
     *           screen?: { width: number, height: number, bitsPerPixel: number } | null,
     *           clicks?: { x: number, y: number, after: number }[],
     *           keys?: { code: string, after: number }[],
     *           typed?: { text: string, after: number }[],
     *           pasted?: { text: string, after: number }[],
     *           logMatch?: string,
     *           network?: { module: string, url: string, room: string },
     *           steamClientUrls?: Record<string, string>,
     *           steamTickets?: Record<string, string>,
     *           keyTimes?: { code: string, atMs: number, holdMs?: number }[],
     *           clickTimes?: { x: number, y: number, atMs: number, holdMs?: number }[],
     *           moveTimes?: { x: number, y: number, atMs: number }[],
     *           files?: { path: string, base64: string }[],
     *           wholeFiles?: boolean, session?: 'opfs',
     *           store?: string, prefetch?: boolean, bundleId?: string, fakeGpu?: boolean,
     *           fakeFeatures?: string[],
     *           watch?: { libraries: Record<string, number[] | null>,
     *               strings: number[] }, record?: number, memorySize?: number, openedBy?: string,
     *           residentMemory?: number, machineMemory?: number, watchLeft?: boolean }} request
     * @returns {Promise<any>}
     */
    async function run(request){
        // A desktop's GPU, whose textures of DXT stay compressed.
        const fakeFeatures = request.fakeFeatures ?? ['texture-compression-bc'];
        const handle = request.fakeGpu ? fakeDevice(fakeFeatures) : await opened;
        if (!handle.available)
        {
            return { ok: false, gpu: false, reason: handle.reason };
        }
        // The player draws in a graphics worker of its own and keeps only the
        // devices' state on the program's thread; a run asked to measure what
        // a player's machine does takes the same split.
        // With the fake device the devices are played in a worker of their own
        // over another fake, as the player's split has them.
        // `captureGraphics` has the worker write down everything it is sent,
        // for `tools/read/graphics-replay.mjs` to play again in node: posted as it
        // is made to the driver's server, at the path `to`.
        const captureGraphics = request.captureGraphics ? { ...request.captureGraphics,
            to: new URL(request.captureGraphics.to, location.href).href } : null;
        const graphicsWorker = request.fakeGpu
            ? requireGraphicsWorker({ frames: 'count', capture: captureGraphics,
                url: new URL(`./fake-graphics.worker.js?pipelineMs=${request.fakePipelineMs ?? 0}`
                    + `&features=${fakeFeatures.join(',')}`, import.meta.url) })
            : request.graphicsWorker
                ? requireGraphicsWorker({ capture: captureGraphics,
                    frames: request.graphicsWorker === 'pixels' ? 'pixels' : 'bitmap' })
                : null;
        // The player's way: the worker has the canvas and nothing comes back but what is asked.
        // `snapFrame` names a frame by what the page counts, so its frames are sent here.
        const onCanvas = [true, 'canvas'].includes(request.graphicsWorker) && !request.fakeGpu
            && !request.snapFrame && typeof OffscreenCanvas === 'function'
            && canvas instanceof OffscreenCanvas;
        /** The run's graphics worker and the memory it joined. @type {any} */
        let drawing = null;
        /** @param {any} memory  the run's */
        const openWorker = async memory=>{
            const answer = await /** @type {any} */ (graphicsWorker)(memory);
            drawing = { memory, worker: answer.worker };
            if (onCanvas && (request.graphicsWorker === 'canvas'
                || !losesReadback(answer.adapter))
                && await giveCanvas(answer.worker, answer.link, canvas, null, {
                    shown(){},
                    failed: message=>errors.push(`present:${message}`),
                }))
            {
                // As the player's page does, by this worker's own animation frames.
                stopMeasuring();
                stopMeasuring = measureRefresh(/** @type {any} */ (globalThis), ms=>{
                    tellOpen(answer.link.link, 'graphics', 'refreshes', [ms]);
                });
                screenRead = await screenReader(answer, (presents, frameIndex)=>
                    presentFrame(app, request, presentState, { surface: null, frameIndex }));
                return { ...answer, shows: true };
            }
            const device = handle.device ?? await handle.open?.();
            return { ...answer, device, queue: device.queue };
        };
        screenRead = null;
        if (!graphicsWorker)
        {
            await handle.open?.();
        }
        // A run without a cinematic never needs the decoder. Pass a URL
        // through worker startup, so the first clip loads it in its own process.
        const decoder = request.video === false ? null
            : new URL('../../../vendor/prebuilt/video-decoder.wasm', import.meta.url).href;

        // Reset per run: the frame this run presents is its own, but the
        // counter and the gaps it feeds keep counting across a run -- see
        // `presentFrame`.
        presentState.presented = null;
        presentState.pointerDown = false;
        presentState.pointerAt = { x: 0, y: 0 };
        presentState.inputs = [];
        presentState.route = undefined;
        /** @type {any} */
        const collected = { opens: request.openedBy ? new RegExp(request.openedBy) : null,
            openedLine: null, failures: [], missing: [], output: [], events: [], shaders: [],
            divergences: [] };

        noted = (category, text)=>app.log.write('warn', category, text);
        tabHeld = ()=>{
            if (!running || !theRun)
            {
                return null;
            }
            const layers = Object.fromEntries(running.diagnostics()
                .map((/** @type {any} */ layer)=>[layer.name, layer.metrics ?? {}]));
            const { pages, places } = theRun.figures();
            const cache = running.runCache();
            // The first program's names: a child's in a worker of its own are not among them.
            const named = [['program\'s side', layers.cache?.scratch?.byName],
                ['drawing side', layers.graphics?.worker?.gpuMemory?.scratch?.byName]]
                .flatMap(([side, byName])=>Object.entries(byName ?? {}).map(([name, one])=>
                    [`${side}, ${name}`, one.bytes]));
            // The names above are all of the space `scratch`; the other spaces are whole.
            const spaces = Object.entries(cache.spaces ?? {}).map(([name, one])=>[
                name === 'scratch' ? 'scratch, nobody\'s above' : `the space ${name}`,
                name === 'scratch' ? Math.max(0, one.placedBytes
                    - named.reduce((sum, [, bytes])=>sum + bytes, 0)) : one.placedBytes]);
            const { cork } = layers.cpu ?? {};
            return { length: theRun.memory.buffer.byteLength, touchedPages: pages.touched,
                freePages: pages.touchedFree, programPages: pages.held,
                places: places.runBytes + places.small.bytes,
                cache: { placed: cache.placedBytes, segments: cache.segmentBytes,
                    index: cache.indexBytes },
                byName: Object.fromEntries([...named, ...spaces]),
                wasm: cork ? { held: cork.heldBytes, adopted: cork.adoptedBytes ?? 0 } : null,
                gpu: layers.graphics?.worker?.gpuMemory ?? null,
                d3d10: layers.graphics?.d3d10Held ?? null };
        };
        frameReport = ()=>{
            if (!running)
            {
                return JSON.stringify({ ready: false });
            }
            const seen = running.log.profile(8);
            const layers = Object.fromEntries(running.debug.tables()
                .map((/** @type {any} */ layer)=>[layer.name, layer.metrics ?? {}]));
            return JSON.stringify({
                ready: true,
                // What has already gone wrong, if anything. Asked for while the run
                // is still going: a tool driving the page needs to know at the step
                // that caused a failure, not when the whole run finally answers.
                failure: collected.failures.at(-1) ?? null,
                // A hook's own bugs are a fall-through, not a failure, so they
                // do not belong in `failure` above; a run watching one still
                // wants to see them as they happen.
                recentEvents: collected.events.slice(-5),
                // The last divergences, every process's: a run whose page stops
                // answering leaves only this to say what it was refused.
                divergences: collected.divergences.slice(-20),
                frames: seen.frames,
                averageFrameMs: seen.averageFrameMs,
                hostShare: seen.hostShare,
                // Every phase that took part in a frame, by the time that was its
                // own rather than its children's.
                phases: seen.phases.slice(0, 24).map((/** @type {any} */ row)=>({
                    name: row.name, kind: row.kind, count: row.count,
                    selfMs: row.selfMs, worstMs: row.worstMs,
                })),
                worstFrames: seen.worstFrames.map((/** @type {any} */ frame)=>({
                    index: frame.index, ms: frame.ms, byKind: frame.byKind,
                    sampled: frame.sampled,
                    longest: frame.longest, longestGuest: frame.longestGuest,
                    waits: frame.waits, compiles: frame.compiles, notes: frame.notes,
                })),
                // Whole enough for a drop to be told why (frame-drops.js), and
                // numbered, so a reader polling every few seconds keeps each once.
                recentFrames: seen.recentFrames.map((/** @type {any} */ frame)=>({
                    index: frame.index, ms: frame.ms, byKind: frame.byKind,
                    sampled: frame.sampled,
                    idleMs: frame.idleMs, waits: frame.waits, compiles: frame.compiles,
                    instructions: frame.instructions, notes: frame.notes, longest: frame.longest,
                })),
                messages: layers.win32?.messages ?? null,
                // Where the guest itself is spending its turns. The only account
                // there is of a program's own code, which makes no host call to
                // record what it decided.
                profile: profile(layers.memory?.layout ?? []),
                // Whether the engine honoured the slice it was given. A quantum
                // that is not kept is time one thread holds the machine while a
                // frame waits, and it is invisible in every other number here.
                slices: {
                    quantum: layers.kernel?.quantum ?? 0,
                    turns: layers.kernel?.turns ?? 0,
                    overruns: layers.kernel?.overruns ?? 0,
                    worst: layers.kernel?.worstSlice ?? 0,
                },
                // What reached the screen, and what was refused on the way. A film
                // that decodes and is never seen is the difference between these
                // two and nothing else.
                presenter: layers.graphics?.presenter ?? null,
                // What the graphics worker's device holds, weighed (`webgpu/ledger.js`).
                gpuMemory: layers.graphics?.worker?.gpuMemory ?? null,
                // Every layer's own metrics, for a run that never answers: what
                // it waits on is in the kernel's and the bridge's.
                layers,
                media: layers.media ?? null,
                // The translator's account, when the engine has one.
                cork: layers.cpu?.cork ?? null,
                // The whole path a sound takes, stage by stage. A silent run and a
                // working one used to produce the same report.
                audio: layers.audio ?? null,
                // The other way a program makes a sound. A title of this era plays
                // its music through a middleware library that writes wave buffers,
                // not through DirectSound, so a report that shows only the second
                // one can say "silent" about a machine that is playing.
                wave: layers.win32?.waveDevices ?? null,
                film: layers.app?.film ?? null,
                instructions: layers.cpu?.instructions ?? 0,

                traps: layers.cpu?.traps ?? 0,
                // Host calls so far: a per-call cost is only per call if a run
                // can count them, and a sampling profile cannot.
                calls: layers.bridge?.calls ?? 0,
                // A slot hook's own counters, when a sidecar bound one: how
                // often it ran, how often it answered the call itself versus
                // the guest's own code, and -- in oracle mode -- how often the
                // two disagreed.
                hooks: layers.bridge?.hooks ?? [],
                // Calls a site kernel issued through `frame.gl`: never a bridge
                // crossing, so not one of the rows above -- read next to them.
                kernelGlCalls: layers.app?.kernelGlCalls ?? 0,
                trapCapacity: layers.cpu?.trapCapacity ?? 0,
                // The always-on sampler's own raw buckets, cumulative since
                // boot -- a caller wanting one window's own top list takes two
                // readings a window apart and deltas them by bucket key, the
                // overlay's own pattern.
                samples: layers.cpu?.samples ?? null,
                // Which guest address belongs to which module, so a driver
                // can name the sampler's addresses without waiting for the
                // final result (`result.bridge.recent` already does this
                // resolution itself, but only after the run ends).
                memoryLayout: layers.memory?.layout ?? [],
                presents: presentState.presents,
                // What we send to the card against what the program actually
                // wrote. A buffer uploaded whole for a lock of a few hundred bytes
                // is traffic nobody asked for, and it scales with the buffer rather
                // than with the change.
                uploads: layers.graphics?.backend ?? null,
                graphics: layers.graphics?.seam?.device
                    ? {
                        frames: layers.graphics.seam.device.frames,
                        draws: layers.graphics.seam.device.draws,
                        pipelines: layers.graphics.seam.device.pipelines,
                        prepared: layers.graphics.seam.device.prepared,
                        preparedReused: layers.graphics.seam.device.preparedReused,
                        refused: layers.graphics.seam.device.refused,
                        skipped: layers.graphics.seam.device.skipped,
                    }
                    : null,
            });
        };

        // The relay Winsock reaches the world through, opened here the way
        // the launcher's worker opens its own: by the client module's URL.
        const network = request.network
            ? await (await import(/* @vite-ignore */ request.network.module))
                .connectRelay({ url: request.network.url, room: request.network.room })
            : null;
        const log = request.log ? createCallLog(callLog, request) : null;
        // The Steam client's own files, as a launcher keeps them in its
        // storage: fetched from the harness, which cached Valve's.
        const clientFiles = request.steamClientUrls ? Object.fromEntries(await Promise.all(
            Object.entries(request.steamClientUrls).map(async([name, url])=>
                [name, new Uint8Array(await (await fetch(url)).arrayBuffer())]))) : null;
        const ownershipTickets = Object.fromEntries(Object.entries(request.steamTickets ?? {})
            .map(([app, ticket])=>[app, fromBase64(ticket)]));
        const win32 = request.win32?.steam ? { ...request.win32, steam: { ...request.win32.steam,
            ...clientFiles ? { clientFiles } : {}, ownershipTickets } } : request.win32;
        /** @type {ReturnType<typeof asPlayed> | null} */
        let player = null;
        /** @type {NonNullable<import('../../../src/app-options.js').AppOptions['onRunMemory']>} */
        const onRunMemory = (memory, turn)=>{
            theRun = memory;
            player = asPlayed({ run: memory, turn,
                concurrency: request.concurrency ?? undefined, cork: request.cork || undefined });
            return player.options;
        };
        const app = await createApp({
            sleeps: request.sleeps ? how.sleeps ?? true : undefined,
            win32: network || win32 ? { ...win32, ...network ? { network } : {} }
                : undefined,
            executable: request.exe ? fromBase64(request.exe)
                : new Uint8Array(await (await fetch(request.exeUrl)).arrayBuffer()),
            // What the program believes it was started with, so a run can set
            // a command-line-only cvar without touching the bundle.
            commandLine: request.commandLine,
            // The Windows the bottle runs under, from its manifest; absent is
            // the engine's default, and a name it does not know fails the run.
            windows: request.windows,
            // The card the adapter is shown as, from the bottle's shader profile.
            gpuProfile: request.gpuProfile,
            // A bundle's own hooks.json/hooks.mjs, read by the tool that
            // started this run from beside the bundle -- never from the
            // bundle itself.
            sidecarHooks: request.sidecarHooks,
            // Imports from the libraries `--watch-import` named, each call and
            // its answer in the log, as the launcher's `?watch=` puts them.
            watchImport: request.watch ? watchFrom(request.watch) : undefined,
            record: request.record || 0,
            ...(request.memorySize ? { memorySize: request.memorySize } : {}),
            ...(request.residentMemory ? { residentMemory: request.residentMemory } : {}),
            ...(request.machineMemory ? { machineMemory: request.machineMemory } : {}),
            ...(request.watchLeft ? { watchLeft: true } : {}),
            // Journal categories on from the first instruction -- a call area
            // a run wants to read back afterwards through `journalRecent`.
            // `logCapacity`/`logBytes` raise the ring above its default when
            // the category asked for is one a frame makes thousands of calls
            // under (`call.gpu`, `call.cpu`): the default (4096 records, 1 MiB)
            // is sized for occasional diagnostics, not a dense capture.
            log: request.logCategories
                ? { categories: request.logCategories, capacity: request.logCapacity,
                    bytes: request.logBytes }
                : undefined,
            media: decoder ? { wasmUrl: decoder } : undefined,
            imagePath: request.imagePath,
            discs: request.discUrl
                ? [{ image: await (await fetch(request.discUrl)).blob() }] : undefined,
            concurrency: request.concurrency ?? undefined,
            screen: request.screen ?? undefined,
            // The graphics layer's own configuration, whatever fields the run
            // names: a switch the layer defaults off is turned on per run here.
            graphics: request.pipelines ? { ...request.graphics,
                pipelines: fromBase64(request.pipelines) } : request.graphics ?? undefined,
            // The bottle's graphics choice, as the launcher passes it.
            graphicsApi: request.graphicsApi ?? undefined,
            // Peeks every pointer argument on every call, which the launcher
            // never pays for. A run that wants the strings (read afterwards,
            // which is exactly when a stack one is gone) asks for them; a
            // measurement run should not pay for them unasked.
            traceStrings: request.trace === true,
            profileCalls: request.profileCalls === true,
            // Every buffer of a megabyte or more each thread made, by owner.
            watchBuffers: request.watchBuffers ?? false,
            onCall: log?.onCall,
            // The translator's own settings for the run.
            cork: request.cork || undefined,
            quantum: request.quantum || undefined,
            // The program's cores (past one, its threads run at once), where they
            // run when a run names it (the kernel's `placement`), and the rest of
            // createApp's `cpu` a run passes.
            ...request.cores || request.placement || request.cpu
                ? { cpu: { ...request.cores ? { cores: request.cores } : {},
                    ...request.placement ? { placement: request.placement } : {},
                    ...request.cpu } }
                : {},
            sample: request.profile || request.quantum ? recordSample : undefined,
            onRunMemory: typeof window === 'undefined' ? onRunMemory : undefined,
            device: {
                device: handle.device,
                queue: handle.device?.queue,
                // For a program that draws on this thread though the worker shows.
                openDevice: ()=>handle.open?.() ?? handle.device,
                own: ()=>handle.device ?? null,
                ...graphicsWorker ? { openWorker } : {},
                // Who made the hardware, for the program that asks before deciding
                // how much to ask of it.
                adapter: handle.adapter,
                // Where every draw of the last frame landed, when the run asked
                // for it. A frame is the only thing that says which draw painted a
                // given patch of the picture, and working that out costs a
                // transform of every vertex -- so it is off unless asked for.
                dumpDraws: Boolean(request.dumpDraws),
                dumpEvery: request.dumpEvery ?? 0,
                // Cutting a frame short is what turns "one of these draws painted
                // this" into "this one did": the region is either there or not.
                maxDraws: request.maxDraws ?? -1,
                // A draw's index in a frame moves between runs; the texture it
                // binds does not, so this is what removes the same draw twice.
                skipTexture: request.skipTexture ?? null,
                // Fog off is the other half of a pair of runs: a wash that goes
                // with it was fog, and one that stays was not.
                probeTexture: request.probeTexture ?? null,
                keepImages: request.keepImages ?? [],
                digestTexels: request.digestTexels === true,
                fog: request.fog !== false,
                mips: request.mips !== false,
                /** @param {any} frame */
                presentTo: frame=>{
                    presentFrame(app, request, presentState, frame);
                    if (showsLive(request))
                    {
                        showLive(handle.device, frame);
                    }
                    // The frame `snapFrame` frames after the last long stall, read
                    // back as it was presented; a later stall takes it again, so a
                    // demo's frame N is the same frame in every run.
                    // Counted from the first present instead, when a program whose
                    // clock steps once per frame is to be caught at the same game
                    // moment by two runs whose stalls fall in different places.
                    const counted = request.snapFromStart
                        ? presentState.presents : presentState.sinceStall ?? 0;
                    if (request.snapFrame && !request.snapFromStart && counted === 0)
                    {
                        snaps.clear();
                    }
                    // `snapCount` frames from it, `snapEvery` apart: a series
                    // tells a scene that changes by itself from one drawn wrong.
                    const since = counted - (request.snapFrame ?? 0);
                    const every = request.snapEvery ?? 1;
                    if (request.snapFrame && since >= 0 && since % every === 0
                        && since / every < (request.snapCount ?? 1))
                    {
                        snaps.set(counted,
                            readBack(handle.device, frame.surface));
                    }
                    // Every present while a series is asked for, read back as
                    // it was presented: a defect that comes and goes for a
                    // few frames is in the series, and a shot now and then
                    // falls between its frames.
                    if (series && series.left > 0 && !screenRead)
                    {
                        const taking = series;
                        taking.left--;
                        taking.reading++;
                        const index = frame.frameIndex;
                        const presents = presentState.presents;
                        readBack(handle.device, frame.surface).then(image=>{
                            taking.ready.push({ width: image.width, height: image.height,
                                pixels: toBase64(image.pixels), frameIndex: index, presents });
                        }, ()=>{}).finally(()=>{
                            taking.reading--;
                        });
                    }
                },
            },
            bundle: {
                fetch: rangeFetcher(request.bundleUrl),
                prefix: request.bundlePrefix,
                ...bundleStoreOptions(request),
            },
            // Seeded from the request when it carries files; nothing goes
            // back out either way, the result carries what was written --
            // unless the run saves its session where a launcher does
            // (`session: 'opfs'`), which a fresh profile starts empty.
            storage: request.session
                ?? (request.files?.length ? ()=>seedFiles(request.files) : null),
            // This page has a device, in the only sense the engine cares about:
            // something reads the other end of the ring at the rate a device would.
            audio: { drained: true, ...request.audio ?? {} },
        });
        if (log && (request.hooks?.length || request.watch))
        {
            app.on('guest-return', log.onReturn);
        }
        if (request.hooks?.length)
        {
            placeHooks(app, request.hooks, (type, line)=>{
                if (line.address !== undefined)
                {
                    log?.placed(line.label);
                }
                if (collected.events.length < LIMITS.events)
                {
                    collected.events.push(`[${type}] ${JSON.stringify(line).slice(0, 300)}`);
                }
            });
        }

        // What the device mixed, between two moments of the run, when asked.
        const capture = request.captureAudio
            ? { fromMs: request.captureAudio.fromMs, toMs: request.captureAudio.toMs,
                blocks: /** @type {Int16Array[]} */ ([]) }
            : null;
        const drain = drainSound(app, capture, how.drainElsewhere);

        listen(app, collected);
        runningEvents = collected.events;
        runningLifetimes = [];
        const lifetimes = runningLifetimes;
        const lifetimesFrom = Date.now();
        for (const name of ['process-child', 'process-server', 'process-started',
            'process-resumed', 'process-server-exit'])
        {
            app.on(name, (/** @type {any} */ told)=>{
                if (lifetimes.length < LIMITS.lifetimes)
                {
                    const image = String(told?.image ?? '').split('\\').pop();
                    const at = ((Date.now() - lifetimesFrom) / 1000).toFixed(1);
                    const code = told?.code !== undefined ? ` code ${told.code}` : '';
                    const command = told?.commandLine
                        ? ` ${String(told.commandLine).slice(0, 160)}` : '';
                    lifetimes.push(`${at} s ${name} ${image}${code}${command}`);
                }
            });
        }
        scheduleKeyTimes(app, request);
        const stopPresses = schedulePresses(app, request, line=>{
            if (collected.events.length < LIMITS.events)
            {
                collected.events.push(`[press] ${line}`);
            }
        });

        /** @type {any} */
        const result = { ok: false, gpu: true, adapter: handle.adapter };
        const loaded = app.debug.tables()
            .find((/** @type {any} */ layer)=>layer.name === 'loader');
        result.unresolved = loaded?.metrics?.unresolved ?? app.image?.unresolved ?? [];

        // Published before the run, not after: the whole point of the frame report
        // is to be asked while the frames are still happening.
        running = app;
        player?.inputTo(app.input);
        // The pointer spec, reachable from outside so a driver can change the
        // intended turn mid-run rather than holding one velocity for the whole
        // run. Null when no pointer was asked for.
        /** @type {any} */ (globalThis).__bottlifyPointer__ = request.pointer ?? null;

        const started = performance.now();
        // The process a report is of may be another than the facade's: each is asked.
        const askAll = async()=>[app.debug.tables(),
            ...(await app.standing().catch(()=>[])).map((/** @type {any} */ one)=>
                one.diagnostics)];
        // An executor cut off in a slice by the run's time answers nothing after it. Its regions
        // are asked for shortly before the end, and in no other run: the look takes a frame's time.
        // What tells a load from the play after it (`tools/lib/run-opening.mjs`): the frames so
        // far, and the files opened, read where the layer publishes them.
        /** @type {{ at: number, frames: number, files?: number }[]} */
        const seconds = [];
        const figures = createLogReader({ memory: app.log.memory() });
        secondsSoFar = seconds;
        const eachSecond = setInterval(()=>{
            seconds.push({ at: performance.now() - started, frames: presentState.presents,
                files: figures.counters('filesystem').opened });
        }, 1000);
        const nearEnd = request.cork?.config?.regionRows === true && request.maxMs > ASK_BEFORE_MS
            ? setTimeout(()=>{
                executorsAnswered(askAll, { forMs: ASK_BEFORE_MS }).catch(()=>{});
            }, request.maxMs - ASK_BEFORE_MS) : null;
        const stretched = request.stretch
            ? recordStretch(app, request.stretch, ()=>endRun?.()) : null;
        try
        {
            // A driver's stop ends the run here, as its time running out
            // would, whatever the machine does with being stopped.
            const stopped = new Promise(done=>{
                endRun = ()=>done(-1);
            });
            result.exitCode = await Promise.race([app.run({
                maxTurns: request.maxTurns,
                timeoutMs: request.maxMs ?? null,
            }), stopped]);
            result.stopped = `exited with ${result.exitCode}`;
            result.ok = true;
        }
        catch (e){
            const failure = /** @type {any} */ (e);
            result.stopped = failure.message;
            result.error = failure.message;
            result.reason = failure.reason;
            // A failure of the host's own, a DOMException among them, carries no guest
            // trace: its stack says where it was thrown.
            result.trace = failure.traceText ?? failure.stack;
        }
        clearTimeout(nearEnd ?? undefined);
        clearInterval(eachSecond);
        result.elapsedMs = Math.round(performance.now() - started);
        result.began = started;
        result.seconds = seconds;
        result.openedLine = collected.openedLine
            ? { ...collected.openedLine, at: collected.openedLine.at - started } : null;
        result.stretch = stretched?.() ?? null;
        if (request.exportTranslations)
        {
            // The run's translations as the seed a bundle carries, for the
            // driver to write out (`--export-translations`).
            const seed = await app.exportTranslations().catch(()=>null);
            result.translations = seed === null ? null : toBase64(seed);
        }

        result.snaps = [];
        for (const [frameAfter, pending] of snaps)
        {
            const image = await pending;
            result.snaps.push({ frame: frameAfter, width: image.width, height: image.height,
                rgba: toBase64(image.pixels) });
        }
        // A frame counted without its picture (the fake GPU's) has none to read back.
        // A device lost by now (the GPU process gone) has no last frame to
        // give, and the run's account -- its series above all -- is not lost
        // with it: the report says the frame was not read.
        const last = presentState.presented?.surface ?? null;
        /** @type {any} */
        const image = last || screenRead
            ? await (screenRead ? screenRead.now() : readBack(handle.device, last)).catch(e=>{
                result.frameError = String(e?.message ?? e);
                return null;
            })
            : null;
        // Which way the frames took: numbers of one are not compared with another's.
        result.framesShown = screenRead ? 'by the graphics worker, on the canvas'
            : graphicsWorker ? 'sent back to the engine\'s thread' : 'on the engine\'s thread';
        if (image)
        {
            // A live canvas is WebGPU's already and has the frame; a 2D context cannot be had.
            if (!showsLive(request) && !screenRead)
            {
                show(canvas, image);
            }
            result.frame = {
                index: presentState.presented.frameIndex,
                width: image.width,
                height: image.height,
                format: last?.format ?? image.format,
            };
            result.colours = census(image);
            result.opacity = opacity(image);
            // The frame itself, for the driver to write out as an image: a
            // census says whether there is a picture, not what it is.
            result.frameRgba = toBase64(image.pixels);
        }
        result.presents = presentState.presents;
        result.drain = drain;
        if (capture && capture.blocks.length > 0)
        {
            result.audioCapture = packCapture(capture, app.audio.format().sampleRate);
        }
        if (captureGraphics && graphicsWorker)
        {
            const captured = await app.debug.captured().catch(notAnswered);
            result.graphicsCapture = { counts: captured.counts ?? null,
                notAnswered: captured.notAnswered ?? null };
        }

        // A first ask, and a moment for the answers, so what is read is of the run's end; then
        // until every executor has answered.
        app.debug.tables();
        await app.standing().catch(()=>[]);
        await new Promise(resolve=>setTimeout(resolve, 500));
        // A failed look at the processes is said below, where it is read.
        await executorsAnswered(askAll);
        const facadeLayers = app.debug.tables();
        const facadeFrames = facadeLayers.find((/** @type {any} */ entry)=>entry.name === 'log')
            ?.metrics?.frames ?? 0;
        // A failed look at the processes is said in the report, not turned into
        // a run with none.
        let found = [];
        let standingFailed = null;
        try
        {
            found = await app.standing();
        }
        catch (e){
            standingFailed = String(/** @type {any} */ (e)?.message ?? e);
        }
        const facadeCreated = facadeLayers.find((/** @type {any} */ entry)=>
            entry.name === 'graphics')?.metrics?.created ?? [];
        const presenting = presentingProcess(found, facadeFrames, facadeCreated);
        const layers = presenting.diagnostics ?? facadeLayers;
        result.processes = presenting.processes;
        result.processesFailed = standingFailed;
        // What each process made its processor do, those over by now too.
        result.accounts = await app.debug.accounts().catch(notAnswered);
        // The run's, read once: its keeper is on the run's thread, whichever
        // process the report is of.
        result.runCache = app.runCache?.() ?? 'not measured: this engine reports no run cache';
        // What the run's memory holds beside the cache and the frames, its longest ranges.
        const places = app.runPlaces?.() ?? null;
        result.runPlaces = places && { ...places, ranges: places.ranges.slice(0, 16) };
        // What the watch of memory given back looked at (`watchLeft`): nothing said of a run is
        // an answer only beside it.
        result.watchedLeft = request.watchLeft
            ? { rooms: result.runCache.watched ?? null, pages: places?.watched ?? null } : null;
        result.storeModules = app.storeModules?.()
            ?? 'not measured: this engine reports no modules kept for its processes';
        // Every thread's buffers by owner, where the run listed them (`watchBuffers`).
        if (request.watchBuffers)
        {
            result.buffers = (await app.report().catch((/** @type {any} */ e)=>({
                buffers: { status: 'failed', metrics: { reason: String(e?.message ?? e) } } })))
                .buffers ?? null;
        }
        /** @param {string} name */
        const metrics = name=>layers.find((/** @type {any} */ entry)=>entry.name === name)
            ?.metrics ?? {};
        result.layers = scalars(layers);
        // The run's accounts as the cpu layer reads them (`machineMemory`, `tabMemory`): by
        // kind and holder.
        result.machineMemory = metrics('cpu').machineMemory ?? null;
        const { fileMappings: mappings = null, roomWaits = null } = metrics('cpu');
        result.fileMappings = mappings && { mappings, roomWaits };
        // Beside the tables, which keep nothing nested (`scalars`).
        result.guestHeld = metrics('win32').guestHeld ?? null;
        result.tabMemory = metrics('cpu').tabMemory ?? null;
        // When the sound played a lap it had played before, host times: a
        // list longer than the table keeps, read beside the translator's stalls.
        result.staleAt = layers.find((/** @type {any} */ one)=>one.name === 'audio')
            ?.metrics?.staleAt ?? [];
        result.staleTrail = layers.find((/** @type {any} */ one)=>one.name === 'audio')
            ?.metrics?.staleTrail ?? [];
        // The address space as the run left it: a fault's address read against it.
        result.layout = metrics('memory').layout ?? [];
        result.instructions = metrics('cpu').instructions ?? null;
        // Whether its threads would have had work for one executor more, or have it now.
        result.executorNeed = metrics('kernel').executorNeed ?? null;
        result.executorRoom = metrics('cpu').executorRoom ?? null;
        result.wakes = metrics('kernel').wakes ?? null;
        result.together = metrics('kernel').parallel ? { ...metrics('kernel').parallel,
            threads: typeof metrics('kernel').threadTimes === 'string'
                ? JSON.parse(metrics('kernel').threadTimes) : {} } : null;
        // Whether the run had the executors it was given: how many slices ran
        // on the others, the most threads at once, and why none ran if they did not.
        result.executors = {
            refused: metrics('cpu').executorsRefused ?? null,
            opened: metrics('cpu').executorsOpened ?? [],
            others: (metrics('cpu').executors ?? []).length,
            slices: metrics('kernel').executorSlices ?? null,
            mostAtOnce: metrics('kernel').mostAtOnce ?? null,
            // Where each executor's time went: the process's own from the
            // scheduler's account, the others' as each last answered.
            placement: typeof metrics('kernel').placement === 'string'
                ? JSON.parse(metrics('kernel').placement) : null,
            own: typeof metrics('kernel').sharedTime === 'string'
                ? JSON.parse(metrics('kernel').sharedTime) : metrics('kernel').sharedTime ?? null,
            // Those closed by the end among them, each with why no newer report is here.
            remotes: [...metrics('cpu').executors ?? [], ...metrics('cpu').executorsGone ?? []]
                .map(executorKept),
        };
        result.threads = {
            byState: metrics('kernel').byState ?? {},
            waiting: metrics('kernel').waiting ?? [],
        };
        // Resolved here rather than in the engine, because the module map lives in
        // the memory layer and the bridge is below it. A bare address says a call
        // came from somewhere; `Game.dll+0x63075a` says which code wanted it, which
        // is the difference between a trace and a list of numbers.
        const layout = metrics('memory').layout ?? [];
        const where = symboliser(layout);
        // For the driver to name translated regions (`r004ea329`) in a CPU profile.
        result.memoryLayout = layout;
        result.bridge = {
            sequence: metrics('bridge').sequence ?? [],
            hot: metrics('bridge').hot ?? [],
            // Of the calls an executor waited 5 ms or more for: how many, how long.
            awaitedAnswers: metrics('bridge').awaitedAnswers ?? null,
            longCalls: onThisClock(metrics('bridge').longCalls),
            // Every host function by the time its calls took since the start, with
            // how many: the ring above is the last few thousand calls, which a
            // thread waiting in a loop fills by itself.
            byFunction: metrics('bridge').byFunction ?? [],
            recent: (metrics('bridge').recentDetailed ?? []).slice(-LIMITS.calls)
                .map((/** @type {any} */ call)=>({ ...call, fromName: where(call.from >>> 0) })),
            // Named rather than left to `scalars`, which keeps only numbers and
            // strings and drops an array of objects whole: a sidecar hook's own
            // counters (calls, handled, fellThrough, mismatches) are exactly
            // that shape, and without this a bound hook's report says only that
            // it bound, never whether it did anything once it was running.
            hooks: metrics('bridge').hooks ?? [],
            // Calls a site kernel issued through `frame.gl`: these never cross
            // the bridge, so they are not one of the rows above -- read next
            // to them, from the app layer's own diagnostics.
            kernelGlCalls: metrics('app').kernelGlCalls ?? 0,
        };
        result.profile = profile(layout);
        result.samples = guestSamples(metrics('cpu').samples, layout);
        // Named rather than left to `scalars`: the translator's report is an
        // object of objects (`exitsByTarget`, `refused`, `refusedWhy`), so the
        // `[ready]` table drops it whole and a cork run would say nothing about
        // why its loops stayed interpreted.
        result.cork = metrics('cpu').cork ?? null;

        // Named rather than left to `scalars`, which keeps only numbers and strings
        // -- every metric this layer reports is an object, so all of them were
        // dropped and a run said nothing whatever about what it drew.
        // Named rather than left to `scalars`, for the same reason the graphics
        // metrics are: the phase totals are an array, and an array is what a
        // question about where a frame went is answered with.
        const timing = metrics('log');
        result.phases = {
            hostShare: timing.hostShare ?? null,
            frames: timing.frames ?? null,
            top: timing.topPhases ?? [],
        };

        const graphics = metrics('graphics');
        // What the graphics worker answers across its link, or why it did not: a readout
        // refused there (a record its link cannot carry) is said, not the report lost.
        const played = graphicsWorker ? await app.debug.devices().catch(notAnswered) : null;
        // The list for another's first run, for the tool to put beside the bottle.
        const listed = graphicsWorker && request.keepPipelines
            ? await app.debug.pipelines().catch(notAnswered) : null;
        result.pipelines = listed instanceof Uint8Array ? toBase64(listed) : null;
        result.graphics = {
            created: graphics.created ?? [],
            // count:bytes:hash of every compressed block handed to OpenGL.
            compressedTextures: graphics.seam?.compressedTextures ?? null,
            // Of OpenGL's host time, what playing each call's ring took and
            // what the calls themselves did; and what posting the batches took.
            openglDrawsLeft: graphics.seam?.openglDrawsLeft ?? null,
            glslPrograms: graphics.seam?.glslPrograms ?? null,
            openglMs: graphics.seam ? { ring: graphics.seam.openglRingMs,
                calls: graphics.seam.openglCallMs } : null,
            // Whose time a host call's was, and what it mapped (`seam/d3d10.js`).
            direct3d10: graphics.seam?.direct3d10 ? {
                playedFor: graphics.seam.direct3d10.playedFor,
                hostMaps: graphics.seam.direct3d10.hostMaps,
                rings: graphics.d3d10Rings ?? null } : null,
            sentToWorker: graphics.worker?.sent ?? null,
            ringWalk: graphics.ringWalk ?? null,
            ringNames: graphics.ringNames ?? null,
            bufferRules: graphics.bufferRules ?? null,
            fencedForWorker: graphics.worker?.fencedFor ?? null,
            linkToWorker: graphics.worker?.link ?? null,
            // The messages the worker posted back by type, and the calls this
            // thread waited on it for: with the batches, its messages both ways.
            receivedFromWorker: graphics.worker?.received ?? null,
            readBackFromWorker: graphics.worker?.readBack ?? null,
            waitsOnWorker: graphics.worker?.waits ?? null,
            // Of those bytes, the guest memory copied in by what copied it, and
            // the calls whose records the batches hold, heaviest first.
            shippedToWorker: graphics.worker?.shipped ?? null,
            callsToWorker: graphics.worker?.calls ?? null,
            // What the lenders lent and refused, by why (`lending.js`), summed over the roots.
            lentToWorker: graphics.worker?.lent ?? null,
            // A diagnostic's (`checkDraws`): draws whose bytes the worker had otherwise.
            drawChecks: graphics.worker?.drawChecks ?? null,
            // The frames' way from the worker to the screen and the holds for
            // its GPU: what bounds the frames shown a second beside the drawing.
            handoff: graphics.worker?.handoff ?? null,
            dropped: graphics.worker?.dropped ?? null,
            latency: graphics.worker?.latency ?? null,
            // What the worker's device holds, by kind (`webgpu/ledger.js`).
            gpuMemory: graphics.worker?.gpuMemory ?? null,
            // Direct3D 8/9's guest block: why locks and routines reached the host.
            shadow: graphics.shadow ?? null,
            imageDigests: graphics.seam?.imageDigests ?? [],
            keptImages: graphics.seam?.keptImages ?? [],
            imageTimes: graphics.seam?.imageTimes ?? [],
            libraries: graphics.libraries ?? [],
            // `lastFrame` is dropped: it is the recorded commands, kept for a test
            // that replays them here, and it holds backend objects and a uniform
            // block per draw. Neither survives the trip out and both are megabytes.
            device: graphics.seam?.device
                ? {
                    ...graphics.seam.device,
                    lastFrame: undefined,
                    // Bytes do not survive JSON, so they leave as base64 and are
                    // written out as images by whoever is driving.
                    textures: await Promise.all(
                        (graphics.seam.device.textures ?? []).map(
                            async(/** @type {any} */ texture)=>({
                                ...texture,
                                texels: undefined,
                                gpu: undefined,
                                bgra: toBase64(texture.texels),
                                // What the device holds, against what it was
                                // given. `readBack` hands back RGBA whatever the
                                // storage order was, so it is put back into the
                                // engine's own BGRA before it travels -- one order
                                // in the report, or a red/blue swap reads as a
                                // difference that is not there.
                                deviceBgra: toBase64(
                                    swapRedAndBlue((await readBack(handle.device, texture.gpu))
                                        .pixels)),
                            }))),
                }
                // An OpenGL device played in the graphics worker answers there.
                : played?.devices?.[0] ?? null,
            // The texels OpenGL was handed as the graphics worker read them, beside
            // `compressedTextures` and `imageDigests`, the recording's.
            playedTextures: played?.notAnswered ? played : played ? { compressed: played.compressed,
                images: played.images, compressedList: played.compressedList,
                pixelList: played.pixelList } : null,
            compressedList: graphics.seam?.compressedList ?? [],
            pixelList: graphics.seam?.pixelList ?? [],
            presenter: graphics.presenter ?? null,
            // How the textures travelled: a staged upload is a block-compressed
            // one or a render-target-ordered one on the Direct3D path, so this
            // count alone does not say the BC path was taken -- read it beside
            // `compressedTextures` in the run's own configuration.
            uploads: graphics.backend?.counters
                ? {
                    textures: graphics.backend.counters.textureUploads ?? 0,
                    staged: graphics.backend.counters.stagedTextureUploads ?? 0,
                    bytes: graphics.backend.counters.textureUploadBytes ?? 0,
                }
                : null,
        };

        // What the program wrote. A game of this age keeps its own log, and it says
        // in plain words what it thought went wrong.
        // A file of a session laid under the writable layer that the program
        // did not touch comes as `{ path, size, read }`, not its bytes: it is
        // the session's, not what the program wrote, and is left out.
        result.files = app.session.export().filter((/** @type {any} */ file)=>file.bytes)
            .map((/** @type {any} */ file)=>({
                path: file.path,
                bytes: file.bytes.length,
                truncated: file.bytes.length > LIMITS.file,
                text: new TextDecoder('latin1')
                    .decode(file.bytes.subarray(0, LIMITS.file)),
                // The bytes themselves, whole, for a run that will feed a file
                // back in: the text above is a reading of it, not the file.
                base64: request.wholeFiles ? toBase64(file.bytes) : undefined,
            }));

        result.failures = collected.failures;
        // The journal's tail, taken before the layer is disposed with the
        // rest of the machine: a category a run switched on has its last
        // records here and nowhere else once the run is over.
        result.journal = app.log.recent(request.journalLines ?? 200);
        result.missing = [...new Set(collected.missing)];
        result.output = collected.output;
        result.events = collected.events;
        if (log?.hooks.size)
        {
            result.hookLog = [...log.hooks.values()];
        }
        result.shaders = collected.shaders;
        result.recorded = request.record ? app.recordedSession?.().events ?? [] : [];
        result.divergences = collected.divergences;
        result.errors = errors;
        result.inputs = presentState.inputs ?? [];
        result.presentGaps = presentState.gaps.slice();
        result.presentTimes = presentState.times.slice();
        result.steady = presentState.steady ?? null;
        result.series = presentState.series ?? [];
        keepFrames(app, presentState);
        result.frameRecords = [...(presentState.frameRecords ?? new Map()).values()]
            .sort((one, two)=>one.index - two.index);
        // Guest memory as the run left it, where `--peek` asked: a flag or a
        // counter a program decides on without calling anything is otherwise
        // invisible from outside it.
        // One that reaches past what is mapped says so in its own line
        // rather than costing the run its report.
        result.peeks = (request.peeks ?? []).map((/** @type {any} */ peek)=>{
            try
            {
                return {
                    address: peek.address,
                    bytes: [...app.debug.read(peek.address, peek.length)]
                        .map(byte=>byte.toString(16).padStart(2, '0')).join(' '),
                };
            }
            catch (e){
                return { address: peek.address, bytes: `unreadable: ${/** @type {any} */ (e).message}` };
            }
        });

        stopPresses();
        // The report is whole by now: a teardown that fails is said in it, and does not take it.
        await app.dispose().catch((/** @type {any} */ e)=>{
            result.teardown = String(e?.message ?? e);
        });
        // As the player's page does: what the GPU had of the run goes with it.
        const left = drawing && await leaveRun(drawing.memory, drawing.worker);
        left?.terminate();
        player?.close();
        // Nothing is running any more, and a report asked for now must say
        // so: left set, `frameReport` reaches into a disposed machine and
        // throws, which a driver polling it reads as a page that hangs.
        running = null;
        return result;
    }

    return {
        gpu: opened.then(handle=>({
            available: handle.available,
            reason: handle.reason,
            adapter: handle.adapter,
        })),
        run,
        drainLog: (from, count)=>callLog.slice(from, from + count).join(NEWLINE),
        logLines: ()=>callLog.length,
        // A window measured by holding a view still wants the calls that view
        // made, not the calls that got there -- the cap is a count of lines,
        // not of time, and a loading screen alone can spend it.
        clearLog: ()=>{
            callLog.length = 0;
            return true;
        },
        tabHeld: ()=>tabHeld?.() ?? null,
        /** A line of the page's own in the journal. @param {string} category @param {string} text */
        note: (category, text)=>noted?.(category, text),
        // Asked as the run goes on: a profile of the load ends as they tell its end.
        seconds: ()=>secondsSoFar,
        frameReport: ()=>frameReport ? frameReport() : JSON.stringify({ ready: false }),
        // What a driver sends while the run goes on (`game.mjs --control`):
        // a pointer move, a button or a key, as the page's own input sends it.
        /** @param {any} event */
        input: event=>{
            running?.input.send(event);
            return running !== null;
        },
        // The run ended now, as though its time were up: the report follows.
        stop: ()=>{
            endRun?.();
            return running !== null;
        },
        // The frame presented last, read back from the device while the run
        // goes on: what a person sees at this present, so two runs can be
        // compared at the same one. The pixels are the surface's own bytes,
        // in its format, as base64.
        frameShot: async()=>{
            if (running && screenRead)
            {
                const image = await screenRead.now().catch(()=>null);
                return image && { ...image, pixels: toBase64(image.pixels),
                    frameIndex: presentState.presented?.frameIndex ?? -1 };
            }
            if (!running || !presentState.presented?.surface)
            {
                return null;
            }
            const surface = presentState.presented.surface;
            const image = await readBack((await opened).device, surface);
            // Which frame it is, and how many the page has been handed: a
            // picture that stays the same while the count goes on is a
            // program drawing the same thing, one whose index stays too is
            // frames that stopped reaching the page.
            return { width: image.width, height: image.height, format: surface.format,
                pixels: toBase64(image.pixels), frameIndex: presentState.presented.frameIndex,
                presents: presentState.presents };
        },
        // The next frames with draws written down by the running devices
        // (`app.debug.dumpFrames`): a frame of a level, where a dump from the
        // start of the run catches only the loading screen. `lastDumped` is
        // the last of them once the graphics worker has sent it.
        /** @param {number} frames */
        dumpFrames: frames=>(running ? running.debug.dumpFrames(frames) : 0),
        lastDumped: ()=>(running ? running.debug.dumped() : null),
        // Any switch of the running engine by its name (`app.debug.<name>`):
        // `pick`, `shader`, `snapshot`, `skipShader`... answered as the
        // switch answers, for a driver on the control port.
        /** @param {string} name @param {...any} args */
        debug: (name, ...args)=>(running ? running.debug[name](...args) : null),
        // The next `count` presents read back one by one (`series`), taken a
        // few at a time by `takeFrames` so that the page keeps only what the
        // driver has not fetched yet. With a graphics worker these are the
        // frames it hands the page, which it replaces while the page is behind.
        /** @param {number} count */
        frameSeries: count=>{
            const taking = { left: Math.max(0, count | 0), ready: /** @type {any[]} */ ([]),
                reading: 0 };
            series = taking;
            screenRead?.next(taking.left, image=>{
                taking.left--;
                if (image)
                {
                    taking.ready.push({ ...image, pixels: toBase64(image.pixels) });
                }
            });
            return taking.left;
        },
        /** @param {number} [most] */
        takeFrames: (most = 2)=>(series
            ? { frames: series.ready.splice(0, most), left: series.left,
                reading: series.reading, running: running !== null }
            : null),
        // The tail of the engine's journal, formatted: what a category a run
        // switched on has recorded, read while the run is still going.
        /** @param {number} [count] */
        journalRecent: count=>running ? running.log.recent(count) : [],
        // A text file of the volume read while the run goes on - the log a
        // setup or a tool keeps of what it decided - its last `tail`
        // characters, or null when there is no run or no such file.
        /** @param {string} path @param {number} [tail] */
        readFile: (path, tail = 65536)=>{
            if (!running)
            {
                return null;
            }
            try
            {
                return textTail(running.files.read(path), tail);
            }
            catch {
                return null;
            }
        },
        standing: async(list, journal = 0)=>(running
            ? { processes: await standingOf(running, journal), events: runningEvents,
                lifetimes: runningLifetimes, desktop: desktopOf(running),
                files: list ? filesUnder(running, list) : [] }
            : { processes: [], events: runningEvents, lifetimes: runningLifetimes, desktop: null,
                files: [] }),
        errors,
        get presents(){
            return { count: presentState.presents, gaps: presentState.gaps.slice() };
        },
    };
}
