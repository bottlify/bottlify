/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The engine's end of the wire: answers a page's requests over a port.
 *
 * Everything that is the engine lives on this side -- the CPU, the HLE,
 * the mixer's pump, the GPU device and the copy of each frame into the
 * canvas. The page keeps what only a page can do: the DOM events, the audio
 * context, the cursor style. A GPUDevice is neither transferable nor
 * cloneable, which is why the device is opened here rather than handed over,
 * and why every frame is presented from here into an OffscreenCanvas the page
 * transferred in. The page does nothing per frame.
 *
 * `serveEngine` takes the port and what it builds an application with, so a
 * test can drive it through a MessageChannel with a fake `createApp` and no
 * worker at all; `engine.worker.js` is the two lines that bind it to a real one.
 */

import { goesBy, sureCanvas } from '../layers/graphics/webgpu/internal/shown-bitmaps.js';
import { enginePacing } from './engine-pacing.js';
import { bundleReaders, rangeFetcher } from '../bundle-fetch.js';
import { linkable, openEngineEnd, placePageLink } from './page-link.js';
import { answersInParts } from '../system/answer-parts.js';
import { placeLeaving, whenLeaving } from '../system/leaving.js';
import { journalPlaces } from './journal-places.js';
import { createFrameClock } from './frame-clock.js';
import { giveCanvas } from '../layers/graphics/remote/screen-there.js';
import { tellOpen } from '../system/link-tell.js';
import { leaveRun, losesReadback, openGraphicsWorker } from './graphics-worker.js';
import { workerOver } from './page-graphics.js';
import { exitVolume } from './exit-volume.js';
import { lendingFile } from '../layers/loader/internal/pe.js';
import { gpuFacts, gpuFeaturesOf, gpuLimitsOf } from '../layers/graphics/webgpu/features.js';

/** How many presented frames are remembered for a diagnostic to read back. */
const PRESENT_HISTORY = 600;

/** How long a run waits for the relay before it starts without a network. */
const RELAY_JOIN_MS = 5000;

/**
 * @typedef {Object} ServeDeps
 * @property {(options: import('../app.js').AppOptions) => Promise<any>} createApp
 * @property {any} [gpu]   `navigator.gpu`, or a stand-in; absent means no device.
 * @property {(canvas: any) => any} [screenOf]
 *     The WebGPU context of the canvas the frames land in. Defaults to asking
 *     the canvas; a test hands in a canvas that is only a size and a context
 *     of its own.
 * @property {boolean} [threaded]
 *     Whether this end has a thread of its own. It does in a worker, where
 *     the loop holds the thread for the worker's interval between yields; on
 *     a page's thread it yields at the page's.
 * @property {(message: import('./messages.js').FromEngine) => void} [deliver]
 *     A local engine returns the link and shared objects directly.
 * @property {() => number} [now]
 */

/**
 * The watch predicate a `watch` option describes.
 *
 * `lib.dll` watches every import from it; `lib.dll#268+279` only those
 * ordinals, for a library whose every call would drown the log. The argument
 * count of a named import comes from its decoration (`_Name@N`); an
 * undecorated name is not watched, since nothing says how much it pops. An
 * import by ordinal says nothing about its arguments; six dwords are shown,
 * which is only what the trace prints -- a watch forwards into the real
 * function and never pops anything itself.
 *
 * @param {NonNullable<import('./messages.js').StartOptions['watch']>} watch
 * @returns {NonNullable<import('../app.js').AppOptions['watchImport']>}
 */
export function watchFrom({ libraries, strings }){
    return (dll, name, ordinal)=>{
        const only = libraries[String(dll).toLowerCase()];
        if (only === undefined)
        {
            return null;
        }
        if (only !== null)
        {
            return ordinal !== null && only.includes(ordinal) ? { args: 6, strings } : null;
        }
        if (!name)
        {
            return { args: 6 };
        }
        const decorated = /@(\d+)$/.exec(name);
        // A C++ name (`?init@System@FMOD@@QAG...`) says its arguments only in its mangling:
        // eight dwords are shown, `this` first under __stdcall, as for an ordinal.
        return decorated ? { args: Number(decorated[1]) / 4 }
            : name.startsWith('?') ? { args: 8, strings } : null;
    };
}

/**
 * Puts a watch in front of the routines the hooks name, in each module of
 * theirs: as it loads, and -- for the ones mapped before a process runs, its
 * own image and the libraries it imports, which announce no load -- when the
 * run starts and in each process that replaces it. A module is named by its
 * file, whatever path the program asked for it by. A diagnostic, and a
 * rewrite of the program's code.
 *
 * @param {{ on: (name: string, handler: (payload: any) => void) => unknown,
 *     debug: { hook: (address: number, spec: any) => unknown,
 *         modules: () => { name: string, base: number }[] } }} app
 * @param {import('./messages.js').HookSpec[]} hooks
 * @param {(type: string, payload: any) => void} emit
 */
export function placeHooks(app, hooks, emit){
    // A module loaded at run time may also have been mapped when the process
    // was; a second watch at one address would wrap the first.
    let placed = new Set();
    const place = (/** @type {string} */ name, /** @type {number} */ base)=>{
        const file = String(name).toLowerCase().split(/[\\/]/).pop();
        for (const spec of hooks)
        {
            const address = (base + spec.offset) >>> 0;
            if (file !== spec.module || placed.has(address))
            {
                continue;
            }
            placed.add(address);
            try
            {
                app.debug.hook(address, spec);
                emit('hook', { label: spec.label, address });
            }
            catch (e){
                emit('hook', { label: spec.label, refused: describe(e).message });
            }
        }
    };
    const mapped = ()=>{
        for (const module of app.debug.modules())
        {
            place(module.name, module.base);
        }
    };
    app.on('library-loaded', ({ name, base })=>place(name, base));
    // A new machine: the old one's watches went with it.
    app.on('process-started', ()=>{
        placed = new Set();
        mapped();
    });
    mapped();
}

/**
 * A failure as it travels. The properties a page shows are copied by name
 * because a structured clone of an Error keeps none of its own.
 *
 * @param {any} e
 * @returns {import('./messages.js').Failure}
 */
function describe(e){
    return {
        message: e?.message ?? String(e),
        reason: e?.reason,
        traceText: e?.traceText,
        stack: e?.stack,
    };
}

/**
 * Post first. Testing with a separate clone would copy every payload twice.
 * When a callback or a GPU object prevents cloning, keep only the data fields
 * and retain byte views and memory handles. Volume transfers have their own
 * path. A refused volume must never retry as a copy of the entire install.
 *
 * `transfer` is moved where it can be and copied where it cannot -- a buffer
 * that is not detachable, a wasm memory's. A message whose clone fails is not
 * sent and detaches nothing, so each attempt starts from the same message.
 *
 * @param {any} port  The worker's global scope, or a MessagePort.
 * @param {unknown} message
 * @param {ArrayBuffer[]} [transfer]
 * @param {boolean} [fallback] whether non-data fields can be omitted
 * @returns {boolean} whether `transfer` was moved
 */
export function postAsItIs(port, message, transfer = [], fallback = true){
    for (const moving of transfer.length > 0 ? [transfer, []] : [[]])
    {
        try
        {
            port.postMessage(message, moving);
            return moving.length > 0;
        }
        catch (e){
            // A native handle cannot be replaced by its data fields.
            if (!moving.length && !fallback)
            {
                throw e;
            }
        }
    }
    port.postMessage(plain(message));
    return false;
}

/**
 * A diagnostics table as it can be posted: the same shape, with what a clone
 * refuses left out -- a function, a GPU handle, anything without data of its
 * own. Byte arrays cross as they are; they are the reader's to want or not,
 * and the reader that wants counters asks for one layer.
 *
 * Walked rather than passed through JSON: JSON writes the whole table out as
 * text and reads it back, which for a graphics table with the last frame's
 * commands in it cost tens of milliseconds of the engine's thread per call.
 *
 * A live object a layer left in its table -- a texture holding its surfaces,
 * each holding the texture -- would walk for ever; what refers back to an
 * object still being copied is left out.
 *
 * @param {unknown} value
 * @param {Set<object>} [within]  the objects being copied around this one
 * @returns {unknown}
 */
export function plain(value, within = new Set()){
    if (value === null || typeof value !== 'object')
    {
        return typeof value === 'function' || typeof value === 'symbol' ? undefined : value;
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Date
        || value instanceof WebAssembly.Memory
        || (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer))
    {
        return value;
    }
    if (within.has(value))
    {
        return undefined;
    }
    within.add(value);
    /** @param {unknown} held */
    const inner = held=>plain(held, within);
    /** @type {unknown} */
    let copy;
    if (Array.isArray(value))
    {
        copy = value.map(inner);
    }
    else if (value instanceof Map)
    {
        copy = new Map([...value].map(([key, held])=>[key, inner(held)]));
    }
    else if (value instanceof Set)
    {
        copy = new Set([...value].map(inner));
    }
    else
    {
        /** @type {Record<string, unknown>} */
        const fields = {};
        for (const [key, held] of Object.entries(value))
        {
            const kept = inner(held);
            if (kept !== undefined)
            {
                fields[key] = kept;
            }
        }
        copy = fields;
    }
    within.delete(value);
    return copy;
}

/**
 * @param {any} port   The worker's global scope, or a MessagePort.
 * @param {ServeDeps} deps
 */
export function serveEngine(port, { createApp, gpu, screenOf, threaded = false, now, deliver }){
    const clock = now ?? (()=>performance.now());
    const contextOf = screenOf ?? ((/** @type {any} */ canvas)=>canvas.getContext('webgpu'));
    /** @type {any} */
    let app = null;
    const readers = bundleReaders();
    let starting = false;
    /** The relay transport opened for the run, closed with it. @type {any} */
    let transport = null;
    let hidden = false;
    /** How long a refresh of the page's display is, 0 until it measured one. */
    let refresh = 0;
    /** The thread that has the canvas is told. */
    const tellRefresh = ()=>{
        if (refresh > 0 && canvasGiven && drawingLink)
        {
            tellOpen(/** @type {any} */ (drawingLink).link, 'graphics', 'refreshes', [refresh]);
        }
    };
    /** @type {import('./messages.js').Presented[]} */
    const presented = [];
    // Every frame on this worker's canvas, read by the page's fps meter
    // straight from the run's memory; the count a program's run reports is the
    // frames since it started, a clock a run.
    /**
     * The run's clock, made with its memory: none before a program starts.
     *
     * @type {ReturnType<typeof createFrameClock> | null}
     */
    let frameClock = null;
    const frames = ()=>frameClock?.count() ?? 0;
    let collectOnExit = false;
    /**
     * The OffscreenCanvas the frames land in. Kept across programs: a canvas
     * can be transferred once, so a page that runs a second program in the
     * same viewport starts it in the same worker and does not hand the canvas
     * over again.
     *
     * @type {any}
     */
    let viewport = null;
    /** Whether it went to a graphics worker, and the size of what is shown there. */
    let canvasGiven = false;
    /** @type {{ width: number, height: number } | null} */
    let shownSize = null;
    /** This thread's own GPU device for the running program, if it has one. @type {any} */
    let device = null;
    /** The programs over so far: a device made too late is of one that is. */
    let runs = 0;
    /**
     * The run's graphics worker: made for each run, joined to its memory by the
     * run (`attach`), and ended with it, but for one that was given the canvas: that
     * cannot be taken back, so the worker leaves the run and waits for the next. One the page
     * opened (`handed`) is the page's to end, and waits for the next with a canvas or none.
     *
     * @type {any}
     */
    let drawing = null;
    let handed = false;
    /** The memory of the run it is in. @type {import('@bottlify/cellar').MemoryHandle | null} */
    let drawingRun = null;
    /** This side's end of their link. @type {any} */
    let drawingLink = null;

    /**
     * Each distinct refusal of the device and how often it has been made. A
     * frame that fails does so in a cycle of a few messages, so the count is
     * by message rather than against the previous one.
     * @type {Map<string, number>}
     */
    const gpuErrors = new Map();
    /** @param {import('./messages.js').FromEngine} message */
    const post = message=>{
        if (deliver)
        {
            deliver(message);
            return;
        }
        postAsItIs(port, message, [], message.type !== 'page-link');
    };
    /** @param {number} id @param {ArrayBufferLike[]} buffers */
    const handOver = (id, buffers)=>{
        const message = { type: /** @type {const} */ ('answer'), id, result: buffers };
        if (deliver)
        {
            deliver(message);
            return true;
        }
        const moving = buffers.every(b=>b instanceof ArrayBuffer) ? buffers
            : buffers.filter(b=>b instanceof ArrayBuffer);
        // No clone fallback. One refused transfer used to copy every other file too.
        port.postMessage(message, moving);
        return moving.length > 0;
    };
    /**
     * The run's link to the page (`page-link.js`), from the moment the run's
     * memory is made; what is told before waits for it, in order.
     *
     * @type {ReturnType<typeof openEngineEnd> | null}
     */
    let pageLink = null;
    /** Where the run's threads say what they sleep on (`sleeps`), 0 for nowhere. */
    let sleepsAt = 0;
    /** Where the page says that it goes for good (`leaving.js`), in the run's memory. */
    let leavingAt = 0;
    /** Listens for it no more. @type {(() => void) | null} */
    let deafToLeaving = null;
    /** @param {number} base */
    const publishJournal = async base=>{
        if (!pageLink)
        {
            throw new Error('no page link for the journal');
        }
        await pageLink.link.call('page', 'journal', [journalPlaces(app.log.memory()), base]);
    };
    /** @type {[string, unknown][]} */
    const toldEarly = [];
    /** @param {string} name @param {unknown} payload */
    const emit = (name, payload)=>{
        if (!pageLink)
        {
            toldEarly.push([name, payload]);
        }
        else if (!pageLink.event(name, payload))
        {
            post({ type: 'event', name, payload });
        }
    };
    /**
     * Places the page's link in a run's memory and hands the page its end, once.
     *
     * @param {import('../system/run-link.js').PlacingRun} run
     */
    const linkPage = run=>{
        const memory = placePageLink(run);
        pageLink?.close();
        pageLink = openEngineEnd(memory.a, linkHandlers, text=>{
            if (app)
            {
                app.log.write('error', 'page-link', text);
            }
            else
            {
                console.error(text);
            }
        }, run);
        // Disposal answers on this link. Let the page read the answer and
        // close its end before dropping the worker's last reference to the run.
        const placed = pageLink;
        placed.link.whenReleased()?.then(()=>{
            inParts.end();
            if (pageLink === placed)
            {
                pageLink = null;
            }
        });
        // And the page's link to its log keeper, both ends the page's to hand on.
        leavingAt = placeLeaving(run);
        deafToLeaving?.();
        // For a device of this thread's: the graphics worker listens for its own.
        deafToLeaving = whenLeaving(run.memory, leavingAt, ()=>{
            // A canvas given to the graphics worker is that one's to let go of.
            device && !canvasGiven && contextOf(viewport)?.unconfigure?.();
            device?.destroy?.();
        });
        post({ type: 'page-link', end: memory.b, keeper: placePageLink(run),
            leaving: leavingAt, ...sleepsAt ? { sleeps: sleepsAt } : {} });
        for (const [name, payload] of toldEarly)
        {
            emit(name, payload);
        }
        toldEarly.length = 0;
        return pageLink;
    };
    /**
     * Whether the volume went to the page with the exit's answer: its bytes
     * are the page's now, and a read here would find them detached.
     */
    let volumeMoved = false;
    const volume = ()=>{
        if (volumeMoved)
        {
            throw new Error('the volume went to the page with the exit: '
                + 'the page\'s session.export() holds it');
        }
        return app.files;
    };

    /**
     * The device, or a refusal that says which part was missing.
     *
     * Block compression is asked for when the adapter has it: the art of this
     * era is DXT, and a device without the feature makes the engine refuse
     * every compressed texture -- which a program answers by decompressing on
     * its own CPU, in emulated x86, and handing over surfaces four times the
     * size. Depth clip control is asked for the same way: without it a
     * Direct3D 10 rasterizer state that turns depth clipping off still clips.
     */
    /** @param {{ gpuAdapter?: 'software' }} options */
    const openDevice = async options=>{
        // Not before a device is wanted here: in Safari a thread that only reads it has a thread
        // and a queue of its own in the graphics process, and most runs draw in another.
        const adapters = gpu ?? /** @type {any} */ (globalThis.navigator)?.gpu;
        if (!adapters)
        {
            throw Object.assign(new Error('this worker exposes no navigator.gpu, so there '
                + 'is no device to draw on'), { reason: 'no WebGPU' });
        }
        const adapter = await adapters.requestAdapter(options.gpuAdapter === 'software'
            ? { forceFallbackAdapter: true } : undefined);
        if (!adapter)
        {
            throw Object.assign(new Error('WebGPU is present but no adapter answered '
                + 'requestAdapter'), { reason: 'no GPU adapter' });
        }
        const opened = await adapter.requestDevice({ requiredFeatures: gpuFeaturesOf(adapter),
            requiredLimits: gpuLimitsOf(adapter) });
        // A validation error the engine did not catch drops the whole frame
        // it was in, silently. It goes into the run's own journal, beside the
        // frame it dropped, where the person reading the run looks; the
        // console gets it only while there is no journal yet. The device
        // repeats each refusal every frame, so a repeat is counted, not written.
        opened.addEventListener('uncapturederror', (/** @type {any} */ event)=>{
            if (device !== opened)
            {
                return;
            }
            const message = String(event.error?.message ?? event.error).replace(/\s+/g, ' ');
            const seen = (gpuErrors.get(message) ?? 0) + 1;
            gpuErrors.set(message, seen);
            if (seen > 1 && seen % 256 !== 0)
            {
                return;
            }
            const line = seen > 1 ? `${message} (x${seen})` : message;
            if (app)
            {
                app.log.write('error', 'gpu', line);
            }
            else
            {
                console.error('WebGPU:', line);
            }
        });
        // A lost device takes every frame after it with it, and nothing else
        // notices: the engine keeps recording and counting. A device destroyed
        // at the end of the run is its end, not a loss.
        opened.lost?.then((/** @type {{ reason?: string, message?: string }} */ info)=>{
            if (device !== opened || info?.reason === 'destroyed')
            {
                return;
            }
            const line = `the GPU device was lost (${info?.reason ?? 'unknown'}): `
                + `${String(info?.message ?? '').replace(/\s+/g, ' ')} -- nothing drawn from here on`
                + ' reaches the screen';
            if (app)
            {
                app.log.write('error', 'gpu', line);
            }
            else
            {
                console.error('WebGPU:', line);
            }
        });
        return { device: opened, adapter: gpuFacts(adapter.info, opened) };
    };

    /** Shown on the graphics thread, each frame's record is not kept: said, not left empty. */
    const presentedNow = ()=>(shownSize ? { count: frames(), history: null,
        notRecorded: 'the frames are shown on the graphics thread' }
        : { count: frames(), history: presented.slice() });

    /** @type {Record<string, (...args: any[]) => unknown>} */
    const methods = {
        /**
         * @param {import('./messages.js').StartOptions} options
         * @param {any} canvas   Absent, the one a previous start was given;
         *     none at all is a run without a display, as a headless test wants.
         * @param {any} [pictures]  the port by which its pictures go to the page
         * @returns {Promise<import('./messages.js').Started>}
         */
        async start(options, canvas, pictures){
            // Before anything waits: what is held then is held for the run in Safari. No parameter
            // has a default: V8 would keep the values they came with beside them for as long.
            options = lendingFile(options);
            if (canvas)
            {
                pictures && goesBy(canvas, pictures);
                // Another canvas: a worker that has the one before is of no use to it.
                if (!handed || canvasGiven)
                {
                    drawing?.terminate();
                    drawing = null;
                }
                drawingRun = drawingLink = shownSize = null;
                canvasGiven = false;
                viewport = canvas;
            }
            frameClock = null;
            presented.length = 0;
            const { graphicsWorker = true, ...deviceKnobs } = options.device ?? {};
            if (viewport && canvasGiven && (!drawing || !graphicsWorker
                || graphicsWorker === 'pixels'))
            {
                throw Object.assign(new Error(drawing
                    ? 'this canvas is with a graphics worker since the program before: another'
                        + ' in it cannot be drawn without one or have its frames sent back'
                    : 'the graphics worker that had this canvas is gone: a program needs a'
                        + ' canvas of its own'), { reason: 'gpu' });
            }
            // The canvas is the graphics worker's once that has answered with a device; asked
            // for a context here it could not be sent there any more.
            const waits = viewport && (graphicsWorker === true || graphicsWorker === 'canvas')
                && !screenOf && typeof OffscreenCanvas === 'function'
                && (canvasGiven || viewport instanceof OffscreenCanvas);
            /** What the frames shown there said of their size, for the pointer's scale. */
            const picture = viewport && { width: (shownSize ?? viewport).width,
                height: (shownSize ?? viewport).height };
            /** The GPU that draws, the graphics worker's or this thread's. */
            let facts = gpuFacts(null, null);
            const thisRun = runs;
            // Not the options whole: what waits to be asked would keep the program's image.
            const { gpuAdapter } = options;
            /** @type {Promise<{ device: any,
             *     adapter: import('../layers/graphics/webgpu/features.js').GpuFacts }> | null} */
            let opening = null;
            /**
             * This thread's own device, made once: a run that draws and shows in the graphics
             * worker has it only if a program asks for what is drawn here.
             */
            const openOwn = ()=>opening ??= openDevice({ gpuAdapter }).then(opened=>{
                if (thisRun !== runs)
                {
                    opened.device.destroy?.();
                    throw new Error('the run is over');
                }
                device = opened.device;
                return opened;
            }).catch(e=>{
                // The next who asks may be answered.
                opening = null;
                throw e;
            });
            if (viewport && !waits)
            {
                facts = (await openOwn()).adapter;
            }
            /** Why this thread draws on the page's own canvas (`sureCanvas`). @type {string | null} */
            let instead = null;
            /** The canvas's context, where this thread shows. */
            const openScreen = async()=>{
                // cold: once a start
                ({ canvas: viewport, instead } = await sureCanvas(viewport, device));
                return contextOf(viewport);
            };
            // cold: once a start
            const screen = viewport && !waits ? await openScreen() : null;
            if (viewport && !screen && !waits)
            {
                throw Object.assign(new Error('the canvas would not give a WebGPU context'),
                    { reason: 'gpu' });
            }
            const { bundle, storage, watch, hooks, network: relay,
                ...rest } = options;
            // Neither worker setup nor pacing needs to keep the image after loading.
            const { concurrency, cork, watchBuffers } = rest;
            const software = rest.gpuAdapter === 'software';
            const returned = graphicsWorker === 'pixels' ? 'pixels' : 'bitmap';
            /** An answer of the graphics worker's that leaves the showing, or all, to this thread. */
            const withOwn = async(/** @type {any} */ answer)=>{
                const { device: own, adapter } = await openOwn();
                facts = answer.worker ? facts : adapter;
                const shown = await openScreen(); // cold: once a start
                return { ...answer, adapter: facts, screen: shown, canvas: viewport, instead,
                    device: own, queue: own.queue };
            };
            /** @param {import('@bottlify/cellar').MemoryHandle} run */
            const openWorker = async run=>{
                const before = drawing;
                drawing = null;
                const answer = await openGraphicsWorker(run, { frames: returned,
                    software, watchBuffers: watchBuffers ?? false,
                    ...before ? { make: ()=>before } : {} });
                if (answer.worker)
                {
                    drawing = answer.worker;
                    drawingRun = run;
                    drawingLink = answer.link;
                    drawingLink?.link.tell('graphics', 'leaving', [leavingAt]);
                    facts = answer.adapter;
                }
                else if (canvasGiven)
                {
                    throw Object.assign(new Error(`the graphics worker has the canvas and did`
                        + ` not join the next program: ${answer.reason}`), { reason: 'gpu' });
                }
                else
                {
                    console.warn(`graphics worker: ${answer.reason}. Drawing on the engine thread`);
                }
                if (!waits)
                {
                    return answer;
                }
                // Unless a page says otherwise.
                if (!answer.worker || !canvasGiven && graphicsWorker !== 'canvas'
                    && losesReadback(answer.adapter))
                {
                    return withOwn(answer);
                }
                const ticked = frameClock && { at: frameClock.memory.byteOffset,
                    length: frameClock.memory.byteLength };
                canvasGiven = await giveCanvas(answer.worker, /** @type {any} */ (answer.link),
                    canvasGiven ? null : viewport, ticked, {
                        shown(width, height, count){
                            picture.width = width;
                            picture.height = height;
                            emit('frame', { width, height, presented: count });
                        },
                        failed: message=>emit('present-failed', { index: -1, message }),
                    });
                tellRefresh();
                return canvasGiven ? { ...answer, shows: true,
                    instead: /** @type {any} */ (answer.link).instead }
                    : withOwn(answer);
            };
            if (relay)
            {
                // A relay that is down, or a client that will not load, is a
                // machine with no network, not a program that cannot start:
                // Winsock then fails each connect as an unreachable network.
                try {
                    const { connectRelay } = await import(/* @vite-ignore */ relay.module);
                    transport = await connectRelay({
                        url: relay.url, room: relay.room, token: relay.token,
                        joinTimeoutMs: RELAY_JOIN_MS,
                    });
                } catch (e){
                    console.warn(`network: ${/** @type {any} */ (e)?.message ?? e};`
                        + ' the program runs without one');
                    transport = null;
                }
            }
            const soundOptions = rest.audio ?? {};
            /**
             * @param {import('../system/run-link.js').PlacingRun} run
             * @param {() => Promise<void>} turn
             */
            const onRunMemory = (run, turn)=>{
                const { link } = linkPage(run);
                frameClock = createFrameClock(run);
                return { ...deviceOptions ? { device: { ...deviceOptions, frameClock } } : {},
                    ...enginePacing({ run, link, turn, concurrency, threaded,
                        hidden: ()=>hidden, now: clock, cork,
                        networked: Boolean(transport ?? rest.win32?.network) }) };
            };
            /**
             * A layer read as the bundle is, its preload told as its own: the
             * bundle's (`bundle.layers`) and a run's with no bundle (`layers`).
             *
             * @param {any} layer
             */
            const readLayer = async layer=>({
                ...layer,
                fetch: layer.file ? await readers.open(layer.file)
                    : rangeFetcher(/** @type {string} */ (layer.url)),
                local: Boolean(layer.file),
                progress: (/** @type {object} */ state)=>emit('bundle-preload',
                    { ...state, layer: layer.id }),
            });
            // A refused open must not leave other opens racing disposal.
            /** @param {any[] | undefined} layers */
            const readLayers = async layers=>{
                if (!layers)
                {
                    return undefined;
                }
                const ready = [];
                for (const layer of layers)
                {
                    ready.push(await readLayer(layer));
                }
                return ready;
            };
            // The frame clock joins these as the run's memory is made (`onRunMemory`).
            const deviceOptions = viewport
                ? {
                    ...deviceKnobs,
                    openWorker: graphicsWorker === false ? undefined : openWorker,
                    // None yet where the graphics worker is asked first (`openWorker`).
                    device,
                    queue: device?.queue,
                    adapter: facts,
                    openDevice: async()=>(await openOwn()).device,
                    own: ()=>device,
                    // The canvas and its context cross to the presenter the
                    // app makes. The copy itself belongs to the run's
                    // presenter -- configured once, surviving a replacement
                    // -- while the account a page reads stays here, where
                    // the port to that page is.
                    canvas: viewport,
                    screen,
                    instead,
                    now: clock,
                    /** @param {any} payload */
                    onFrame: payload=>{
                        emit('frame', {
                            width: payload.width, height: payload.height,
                            presented: payload.presented,
                        });
                    },
                    // A diagnostic's ring, which a production bundle keeps
                    // none of.
                    onPresented: import.meta.BOTTLIFY_DIAGNOSTICS !== false
                        ? (/** @type {any} */ record)=>{
                            presented.push(record);
                            if (presented.length > PRESENT_HISTORY)
                            {
                                presented.shift();
                            }
                        }
                        : undefined,
                    /** @param {any} payload */
                    onPresentFailed: payload=>emit('present-failed', payload),
                }
                : undefined;
            app = await createApp({
                ...rest,
                sleeps: rest.sleeps && ((/** @type {unknown} */ _, /** @type {number} */ at)=>{
                    sleepsAt = at;
                }),
                onRunMemory,
                audio: rest.audio ? soundOptions : undefined,
                win32: { ...rest.win32, network: transport ?? rest.win32?.network },

                bundle: bundle ? {
                    ...bundle,
                    fetch: bundle.file ? await readers.open(bundle.file)
                        : rangeFetcher(/** @type {string} */ (bundle.url)),
                    local: Boolean(bundle.file),
                    // A preload happens inside the start, before the page has
                    // an app to subscribe through: told as an event at once.
                    progress: (/** @type {unknown} */ state)=>emit('bundle-preload', state),
                    layers: await readLayers(bundle.layers),
                } : undefined,
                layers: await readLayers(rest.layers),
                storage: storage && typeof storage === 'object'
                    ? { load: async()=>storage.files }
                    : storage,
                watchImport: watch ? watchFrom(watch) : undefined,
                pageHidden: ()=>hidden,
                device: deviceOptions,
            });
            collectOnExit = Boolean(options.collectOnExit);
            volumeMoved = false;
            // A machine rebuilt on a child's image publishes a fresh block.
            // The page's keeper is reading the parent's, so it is handed the
            // next one the moment it exists -- the journal's sequence is
            // continuous, so the cursors it already holds still resolve.
            app.on('process-started',
                (/** @type {{ image: string, sequenceBase: number }} */ payload)=>{
                    publishJournal(payload.sequenceBase).catch(e=>emit('loss', {
                        api: 'journal', detail: describe(e).message }));
                });
            app.on('process-tables',
                (/** @type {{ id: number, places: unknown }} */ { id, places })=>{
                    pageLink?.link.call('page', 'process', [id, places]).catch(e=>emit('loss',
                        { api: 'journal', detail: describe(e).message }));
                });
            if (hooks && hooks.length > 0)
            {
                placeHooks(app, hooks, emit);
            }
            // Confined to the canvas the frames land in: its pixels are the
            // picture, so they are the space a pointer position lives in. The
            // events themselves come from the page, through `input`.
            if (viewport)
            {
                app.input.attach(canvasGiven ? picture : viewport, { listen: false });
                shownSize = canvasGiven ? picture : null;
            }

            /** @type {import('./messages.js').Started['audio']} */
            let audio = null;
            try
            {
                audio = { memory: app.audio.memory(), ...app.audio.format() };
            }
            catch {
                // No mixer in this build: a run without sound is a run.
            }

            if (audio)
            {
                audio.output = app.soundOutput();
            }

            await publishJournal(0);
            const { vendor, architecture, description } = facts;
            return { audio, adapter: { vendor, architecture, description } };
        },

        /**
         * Runs to the end, and answers with what an exit leaves behind: the
         * registry always, and the volume when asked for -- an installer's
         * output is the whole point of having run it, and the process it was
         * written on is what the page disposes of next.
         *
         * @param {{ maxTurns?: number, timeoutMs?: number | null }} [runOptions]
         * @param {number} [volumeId]
         */
        async run(runOptions, volumeId){
            const code = await app.run(runOptions);
            /** @type {unknown} */
            let registry = null;
            try
            {
                registry = app.registry().toJSON();
            }
            catch {
                // A build without a registry has none to hand over.
            }
            if (!collectOnExit)
            {
                return { code, registry, systemLibraries: [], files: [] };
            }
            const { files, buffers } = await exitVolume(app.session.export());
            const systemLibraries = await app.systemLibraries?.() ?? [];
            if (buffers.length)
            {
                if (volumeId === undefined)
                {
                    throw new Error('an exit volume needs a transfer id');
                }
                volumeMoved = handOver(volumeId, buffers) || volumeMoved;
            }
            return { code, registry, systemLibraries, files, transferred: buffers.length > 0 };
        },
        pause: ()=>app.pause(),
        resume: ()=>app.resume(),
        stop: ()=>app.stop(),
        /**
         * The button a person pressed in a message box, which resumes the
         * thread parked inside MessageBox. A box nobody answers keeps that
         * thread parked, as a program waiting on a person should.
         *
         * @param {number} id @param {number} button
         */
        answerMessageBox: (id, button)=>app.answerMessageBox(id, button),
        /**
         * Ends the program and frees its device, and keeps the canvas for
         * the next one: the worker is the page's to end. Whether it has nothing of the canvas
         * to keep, a graphics worker of the page's having it all.
         */
        async dispose(){
            try
            {
                try
                {
                    await app?.dispose();
                }
                finally
                {
                    readers.close();
                }
            }
            finally
            {
                app = null;
                collectOnExit = false;
                frameClock = null;
                presented.length = 0;
                toldEarly.length = 0;
                gpuErrors.clear();
                const worker = drawing;
                const relay = transport;
                const gpuDevice = device;
                const run = drawingRun;
                drawing = drawingRun = drawingLink = transport = device = null;
                deafToLeaving?.();
                deafToLeaving = null;
                runs++;
                try
                {
                    // Out of the run first, which destroys its device: ended with one, some
                    // browsers keep all that was on it.
                    const left = worker && run ? await leaveRun(run, worker) : null;
                    if (canvasGiven || handed)
                    {
                        drawing = left;
                    }
                    else
                    {
                        await left?.terminate();
                    }
                }
                finally
                {
                    try
                    {
                        relay?.dispose?.();
                    }
                    finally
                    {
                        gpuDevice?.destroy?.();
                    }
                }
            }
            return handed && canvasGiven && drawing !== null;
        },
        /**
         * Every layer's table, or one layer's: a reader after a few counters
         * pays for the one table it reads rather than for all of them.
         *
         * @param {string} [layer]
         */
        diagnostics: layer=>{
            // With the page link's, which only this side holds: the events it lost.
            const tables = [...app.diagnostics(layer), ...pageLink
                ? [{ name: 'page-link', status: 'ready', metrics: pageLink.figures() }] : []];
            return plain(layer === undefined
                ? tables
                : tables.filter((/** @type {{ name: string }} */ table)=>table.name === layer));
        },
        trace: ()=>app.trace(),
        // The engine's whole account in one answer, with what only this side
        // reads: the threads and the guest's time by module.
        report: async()=>plain({
            ...await app.report(),
            presented: presentedNow(),
        }),
        'files.list': (/** @type {string} */ path)=>volume().list(path),
        'files.read': (/** @type {string} */ path)=>volume().read(path),
        'files.createDirectory': (/** @type {string} */ path)=>volume().createDirectory(path),
        'files.remove': (/** @type {string} */ path)=>volume().remove(path),
        'files.write': (/** @type {string} */ path, /** @type {Uint8Array} */ bytes)=>
            volume().write(path, bytes),
        // Guest memory as it stands, and where each image is: a queue or a
        // flag a program waits on without calling anything shows nowhere
        // else, and a running title is the one worth looking at. A copy, so
        // what crosses is what was there.
        // Awaited: a program in a worker of its own answers across its link.
        // The layers' tables whole: data for the page, whatever a layer left in one.
        'debug.tables': async(/** @type {string | undefined} */ layer)=>
            plain(await app.debug.tables(layer)),
        'debug.read': async(/** @type {number} */ address, /** @type {number} */ length)=>
            (await app.debug.read(address, length)).slice(),
        /** A line of the page's own in the journal. @param {string} category @param {string} text */
        note: (category, text)=>app.log.write('warn', category, text),
        presented: ()=>presentedNow(),
        // The clock's range of the run's memory, which the link carries as the
        // range: the page reads every frame's time without asking again
        // (`host/frame-clock.js`); null before a program starts.
        frameClock: ()=>frameClock?.memory ?? null,
        /*
         * An engine's account of where the guest ran, by address. Only the
         * engine's own thread can start it, and the run worth taking an account
         * of is the one the page drives -- so without these there is no way to
         * ask for one where it matters. Requests rather than shared memory: it
         * is started for a measurement and read twice, not polled.
         */
        'guestProfile.available': ()=>app.guestProfile.available(),
        'guestProfile.instructionStats': ()=>app.guestProfile.instructionStats(),
        // The options object crosses whole, because `keepCode` is what makes the
        // account the interpreter's own instructions rather than the compiler's.
        'guestProfile.start': (/** @type {{ keepCode?: boolean }} */ how)=>
            app.guestProfile.start(how),
        'guestProfile.read': ()=>app.guestProfile.read(),
        'guestProfile.stop': ()=>app.guestProfile.stop(),
        // The writer's gate, which is the engine's to change: a level says
        // what is kept, and only the thread doing the keeping can be told.
        'log.setLevel': (/** @type {string} */ category, /** @type {string | number} */ level)=>
            app.log.setLevel(category, level),
        'log.setDefaultLevel': (/** @type {string | number} */ level)=>
            app.log.setDefaultLevel(level),
        'input.attach': ()=>viewport
            && app.input.attach(shownSize ?? viewport, { listen: false }),
        'input.detach': ()=>app.input.detach(),
        /**
         * Subscribes the page to an event. Observing only: a handler on the
         * other side of a port cannot answer, so nothing it returns is waited for.
         *
         * @param {string} name
         */
        on: name=>{
            app.on(name, (/** @type {unknown} */ payload)=>{
                emit(name, payload);
            });
        },
    };

    /**
     * A page's request, by method: `debug.<name>` is the engine's
     * `app.debug.<name>`, whatever it is, written once there.
     *
     * @param {string} name @param {unknown[]} args
     */
    const handle = async(name, args)=>{
        const debugName = name.startsWith('debug.') ? name.slice('debug.'.length) : null;
        const method = methods[name] ?? (debugName !== null
            ? (/** @type {any[]} */ ...given)=>{
                const aid = /** @type {any} */ (app)?.debug?.[debugName];
                if (typeof aid !== 'function')
                {
                    throw new Error(`no such debugging aid: ${debugName}`);
                }
                return aid(...given);
            }
            : undefined);
        if (!method)
        {
            throw new Error(`no such method: ${name}`);
        }
        if (name === 'start')
        {
            if (app || starting)
            {
                throw new Error('this worker is already running a program');
            }
            starting = true;
            try
            {
                return await method(...args);
            }
            catch (e){
                // Even a refused start may have placed the links, opened
                // the device or built a program before its last step failed.
                // The page-link message can still be in transit. The page
                // closes its end when it receives the failure that follows.
                try
                {
                    await methods.dispose();
                }
                catch (_e){
                    console.error('disposing after a refused start', _e);
                }
                throw e;
            }
            finally
            {
                starting = false;
            }
        }
        if (!app && name !== 'dispose')
        {
            throw new Error(`${name}: nothing has been started`);
        }
        return method(...args);
    };
    /**
     * What the page asks and tells on the run's link (`page-link.js`): a request,
     * answered with its result or its failure as `describe` gives it, input, and
     * whether the page is seen.
     */
    const inParts = answersInParts();
    /** @param {string} name @param {unknown[]} args */
    const request = async(name, args)=>{
        try
        {
            return linkable(await handle(name, args));
        }
        catch (e){
            const failure = describe(e);
            throw Object.assign(new Error(failure.message), failure);
        }
    };
    const linkHandlers = { parts: inParts.handlers, engine: {
        request,
        /** The same, answered in parts: what tells of the engine is as long as a run made it.
         * @param {string} name @param {unknown[]} args */
        told: async(name, args)=>inParts.answer(await request(name, args)), // cold: a report
        /** @param {import('../layers/input/router.js').HostInputEvent} event */
        input: event=>{
            app?.input.send(event);
        },
        /** @param {boolean} pageHidden */
        visibility: pageHidden=>{
            hidden = pageHidden;
            // It may be closing: what the next run is to have is written while there is time.
            pageHidden && drawingLink?.link.tell('graphics', 'keep', []);
        },
        /** How long a refresh of its display is. @param {number} ms */
        refreshes: ms=>{
            refresh = ms;
            tellRefresh();
        },
    } };
    // Only start precedes the link. The run request itself always uses it.
    const start = async(/** @type {{ data: import('./messages.js').ToEngine }} */ { data })=>{
        if (data?.type === 'graphics')
        {
            // Before the first start: what the page opened, and the canvas it has by then.
            drawing = workerOver(data);
            handed = true;
            canvasGiven = data.canvas !== null;
            viewport = data.canvas;
            return;
        }
        if (data?.type !== 'request' || data.method !== 'start')
        {
            return;
        }
        try
        {
            const result = await handle(data.method, data.args);
            post({ type: 'answer', id: data.id, result });
        }
        catch (e){
            post({ type: 'answer', id: data.id, error: describe(e) });
        }
    };

    if (port)
    {
        port.onmessage = start;
    }
    return {
        start,
        close(){
            if (port)
            {
                port.onmessage = null;
            }
            deafToLeaving?.();
            pageLink?.close();
        },
    };
}
