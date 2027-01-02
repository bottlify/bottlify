/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The graphics worker: Direct3D 7, 8 and 9 devices and OpenGL contexts played
 * on a GPU device of its own, off the thread the program runs on.
 *
 * The program's thread makes a root it records (`direct3d.js`) and sends
 * its twin here with two rings of its own (`ring.js`): its calls come in on
 * one (`channel.js`) and are played on a device that renders, and what the
 * played side says goes back on the other. What the renderer
 * presents comes back to the program's thread as a picture, for the run's
 * presenter to show as it shows every other: the canvas, the gamma ramp and
 * the cursor stay where they are.
 *
 * On the run's link (Cellar's `attach`, its side here `joined`'s `parent`), from the thread
 * that shows the frames, to `graphics`:
 *   backend(cache)                   the backend's scratch channel by place, acknowledged
 *                                    before any client of this run draws
 *   root(data)                       the root described below, with the cache, guest RAM and
 *                                    lending named by place in the run's memory
 *   showing(at)                      where that thread says which frame it took last
 *   near(id)                         a root has no more than one frame in flight from here on
 *                                    (`shown.js`), a place of the run's memory: the next
 *                                    goes once the one sent last was, read at each present
 *                                    and waited on while a frame is in flight
 *   keep()                           the page is hidden, and may be closing: what the next run is
 *                                    to have is written now
 *   leaving(at)                      where the page says that it goes for good: the devices
 *                                    are destroyed then
 *   frames(mode)                     that thread could not take a picture: 'pixels' from
 *                                    here on
 *   rust(asked)                      which APIs are played in Rust (`graphics.rust`)
 *   bring(api, shaders)              loads what plays an API's roots (`apis.js`), answered
 *                                    once it is here
 *   debug(fields)                    frame controls and queries, answered on the link
 * and to it, at `debug`, the dumps and snapshots that finish with a frame,
 * and at `display`:
 *   frame(frameIndex, source, at, bytesPerRow, width, height, dropped, serial, sentAt,
 *     waitedMs, backCount, backMs, backMaxMs, backEarly, presentedAt)
 *                                    a frame read back, its bytes at `at` of the run's
 *                                    memory, held in the run's cache and read in place
 *                                    there, let go of at its showing; `at` -1 under
 *                                    'count', every frame presented, with no picture
 *   format(name)                     the format of the frames told after it
 *   unshown(message)                 a frame read back found no room in the run's cache
 *   lost(reason, message, recent)    the GPU device went away, with the last things it made
 *   late(message)                    the GPU has owed an answer for long, said once
 *   refused(message, seen)           the GPU refused a command buffer, said the first
 *                                    time and every 256th
 *
 * Calls on the graphics link:
 *   open(options)                    `frames` 'bitmap' sends each presented
 *                                    frame back as a picture, 'pixels' as its
 *                                    bytes read back, 'count' says only that
 *                                    one was presented; anything else keeps them.
 *                                    Answered every time it is asked. `capture`
 *                                    (`CaptureAsked`) writes down everything sent
 *                                    from then on (`capture.js`), for
 *                                    `tools/read/graphics-replay.mjs`.
 *   root({ id, api, options, places, memory, lending, source, frameLatency, cache })
 *                                    `id` the number what it shares is named by,
 *                                    `api` 'd3d7', 'd3d8', 'd3d9', 'd3d10' or 'opengl',
 *                                    `options` the plain part of what the root was
 *                                    made with; `places` the offsets of its calls' and replies'
 *                                    (`RootRings`), a close of which ends it, and
 *                                    `places` where they lie in the run's memory;
 *                                    `memory` the guest's RAM where it is shared, and
 *                                    `lending` the slots and stash a Direct3D 8 or 9
 *                                    root lends guest memory through (`lending.js`),
 *                                    or the fence an OpenGL root's lends are read under
 *                                    (`fence.js`);
 *                                    `source` the process it draws for, which its
 *                                    frames carry back; `frameLatency` the frames its
 *                                    presents may leave the GPU drawing (`latency.js`;
 *                                    absent, Direct3D's three, 0 no bound); `cache` the
 *                                    run's, which an OpenGL, Direct3D 8 or 9 root keeps
 *                                    the texels it holds past a call in
 *   client(id, at)                   join the process's own link for its roots
 *   forget(id)                       close its roots before the process leaves the run
 * A message from the worker carries the bitmap once the display joins.
 *   { type: 'frame', bitmap, frameIndex, format, dropped, source, serial }
 *                                    One picture at a time. Its serial names the timing
 *                                    beside the display bell (`shown.js`) until taken.
 *                                    Readbacks carry those numbers on the run's link.
 *
 * A picture stays a message: it is an ImageBitmap, which only a message can carry,
 * and it moves between the two GPU devices without its bytes being read back.
 */

import { whenLeaving } from '../../../system/leaving.js';
import { bufferTotals, buffersHeldLine } from '../buffer-totals.js';
import {
    PLAYED_APIS, RUST_APIS, drawnInRust,
} from './apis.js';
import { createBackend } from '../webgpu/backend.js';
import { createFrameLatency } from '../webgpu/internal/latency.js';
import { deviceLoss } from '../webgpu/loss.js';
import { trackDevice } from '../webgpu/ledger.js';
import { countWork } from '../webgpu/internal/gpu-work.js';
import { divideDraws } from './divide-draws.js';
import { latePipelines } from '../webgpu/late-pipelines.js';
import { pickDraws } from './pick-draws.js';
import { readyPipelines } from '../webgpu/ready-pipelines.js';
import { recode } from '../../../system/recode.js';
import { SAID_STRINGS, createReceiver, sharedNow } from './channel.js';
import { KIND, openRingOut, ringsAt } from './ring.js';
import { openShown } from './shown.js';
import { watchDevice, watchPlayed } from './worker-watch.js';
import { createBorrower, placeOf, putOutOf } from './lending.js';
import { createPassed } from './order.js';
import { createShares } from '../internal/sharing.js';
import { QUERY, storeCount as storeCountIn } from '../seam/block.js';
import { blockTexturesOn, gpuFacts, gpuFeaturesOf, gpuLimitsOf } from '../webgpu/features.js';
import { channelSpace } from '../../cache/module.js';
import { createReserve, createScratches, heldLine } from '../../cache/scratch.js';
import { largeRooms } from '../../cache/writes.js';
import { listedFrom, watchBuffers } from '../../../system/buffers.js';
import { copyFigures } from '../../../system/byte-source.js';
import { FNV_OFFSET } from '../../../system/hash.js';
import { createParts } from '../../../system/parts.js';
import { runOver } from '../../../system/run-scratch.js';
import { errorText, toldFailure } from '../../../system/error-text.js';
import { LinkClosed, bufferReaching, linkMemoryAt, openRing } from '@bottlify/cellar';
import { tellOpen } from '../../../system/link-tell.js';
import { fittedShot } from './shot.js';
import { bitmapMaker } from './pictures.js';
import { screenHere } from './screen-here.js';
import { linkSide } from '../../../system/run-link.js';

/** How long each step of a run's end is waited for: all of them within the run's own patience with
 * this worker (`LEAVE_MS` in `host/graphics-worker.js`). */
const STEP_MS = 1000;
/** What `inTime` answers for a wait that was given up. */
const LATE = Symbol('late');
/**
 * What `work` comes to, or `LATE` once it took too long or failed, which is said.
 *
 * @template T @param {string} what @param {Promise<T>} work @returns {Promise<T | typeof LATE>}
 */
const inTime = (what, work)=>new Promise(done=>{ // cold: as a run ends
    const late = (/** @type {string} */ why)=>{ // cold: so too
        console.error(`the graphics worker, as its run ends: waiting for ${what} ${why}`);
        done(LATE);
    };
    // cold: so too
    const timer = setTimeout(()=>late(`was given up after ${STEP_MS} ms`), STEP_MS);
    // cold: so too
    work.then(done, e=>late(`failed: ${errorText(e)}`)).finally(()=>clearTimeout(timer));
});

/** What of the cache is the next run's too. */
/** The page's switches that the renderers in JavaScript alone read. */
const SCRIPTED = Object.freeze(['dumpFrames', 'dumpDigits', 'snapshot', 'freeze', 'shader',
    'maxDraws', 'skipTexture', 'skipShader', 'stageLimit', 'textureStats', 'srgb', 'occlusion',
    'bufferLocks']);
const KEPT = Object.freeze({ disk: /** @type {const} */ ('kept') });
/** A body of the cache that went cold is waited for. */
const WAITED = Object.freeze({ wait: true });

/** What a worker that opened no device lets go of. */
const NOTHING_OPENED = Object.freeze({ device: /** @type {any} */ (null) });
const NO_DEVICE = Promise.resolve(NOTHING_OPENED);

/** What OpenGL's texel digests are where no OpenGL root was ever played. */
const NO_TEXELS = Object.freeze({ compressedDigest: { count: 0, bytes: 0, hash: FNV_OFFSET },
    compressedDigests: [], pixelDigests: [], imageDigests: [] });

/**
 * @typedef {Object} CaptureAsked  a capture of what this worker is sent (`capture.js`)
 * @property {string} to  the URL each piece of it is posted to, in order
 * @property {number} [limit]  the most bytes it may be, before compression
 * @property {string} [commit]  the engine's, written into it
 */

/**
 * This side's options of the run's link (`joined`'s `calls`): a frame is told as numbers of a
 * fixed schema, so neither side encodes or makes a value for it; a call told here that fails
 * is said, and the link serves on.
 */
export const GRAPHICS_LINK = Object.freeze({
    methods: { display: { frame: {
        args: /** @type {('f64' | 'i32' | 'u32')[]} */ (['f64', 'i32', 'f64', 'u32', 'u32',
            'u32', 'u32', 'i32', 'f64', 'f64', 'u32', 'f64', 'f64', 'u32', 'f64']),
        answer: /** @type {'void'} */ ('void') } } },
    onTellFailure: (/** @type {unknown} */ e, /** @type {string} */ target,
        /** @type {string} */ method)=>console.error(`graphics worker: ${
        toldFailure(e, target, method)}`),
});

/** The dwords of a root's view of the guest's memory, or null. @param {Uint8Array | null} ram */
const wordsOver = ram=>ram && new Int32Array(ram.buffer, ram.byteOffset,
    Math.floor(ram.byteLength / 4));

/** GPUTextureUsage.COPY_SRC and COPY_DST, here without the browser's global. */
const COPY_SRC = 0x01;
const COPY_DST = 0x02;
/** GPUBufferUsage.MAP_READ and COPY_DST, and GPUMapMode.READ. */
const BUFFER_MAP_READ = 0x01;
const BUFFER_COPY_DST = 0x08;
const MAP_READ = 0x01;

/**
 * @param {{ postMessage: (message: any, transfer?: Transferable[]) => void }} scope
 * @param {{ gpu: any,
 *     canvas?: (width: number, height: number) => any,
 *     clockAt?: import('./screen-here.js').ClockAt, keptCanvas?: any,
 *     driven?: { borrow: () => import('./lending.js').Borrower,
 *         drain: () => void },
 *     hold?: import('../../cache/scratch.js').Hold,
 *     run?: Promise<import('./lending.js').BorrowerRun
 *         & import('../opengl/matrix.js').MatrixRun
 *         & { memory: WebAssembly.Memory, pages?: import('@bottlify/cellar').Pages,
 *             parent?: import('@bottlify/cellar').Link,
 *             link?: import('@bottlify/cellar').MemoryHandle['link'] }>,
 *     handlers?: Record<string, Record<string, (...args: any[]) => unknown>>,
 *     rustParts?: typeof RUST_APIS }} deps
 *     `canvas` makes the canvas a frame is copied into to become a picture; `clockAt` opens
 *     the run's frame clock, ticked here where the run's canvas is; `keptCanvas`, that canvas
 *     where the run before left it here (`leave`);
 *     `driven`, the roots' batches are played when `take` is called rather than
 *     as their bells ring: for a tool that times each batch's play on its own
 *     thread (`tools/read/graphics-replay.mjs`); `hold`, where the roots and the
 *     backend hold their memory when served on a thread that holds a cache of
 *     its own rather than by the run's names (a tool's, a test's); `run`, this thread
 *     joined to the run's memory (Cellar's `joined`), which a root that lends reads and an
 *     OpenGL root places its contexts' matrices in, its `parent` the link to the thread that
 *     shows the frames, opened with `handlers` and `GRAPHICS_LINK`; `handlers`, filled here
 *     with what this side answers on it; `rustParts`, a test's in place of `RUST_APIS`
 */
export function serveGraphics(scope, deps){
    const { gpu, canvas = (width, height)=>new OffscreenCanvas(width, height),
        driven = null, hold = null, rustParts = RUST_APIS } = deps;
    // A run that never joins this thread leaves its lending roots unplayed, said by each.
    const run = deps.run;
    run?.catch(()=>{});
    /**
     * The link to the thread that shows the frames, once the run joined this one; nothing
     * is told before, as nothing is drawn before.
     *
     * @type {import('@bottlify/cellar').Link | null}
     */
    let display = null;
    /** The memory of the run this thread joined, for a place told on the link. @type {WebAssembly.Memory | null} */
    let runMemory = null;
    /**
     * The run's account of pages, which a cache's reader asks for room that must be had.
     *
     * @type {import('@bottlify/cellar').Pages | undefined}
     */
    let runPages;
    /** @type {Promise<{ device: any, backend: any, adapter: any }> | null} */
    let opened = null;
    /** Where frames go: back to the program's thread as pictures, or nowhere. */
    let frames = 'none';
    const toBitmap = bitmapMaker(canvas);
    const { lose, watch: onDeviceLost } = deviceLoss();
    /**
     * @typedef {{ ends: Set<() => void>, pending: Set<Promise<void>>,
     *     shares: ReturnType<typeof createShares>, order: ReturnType<typeof createPassed> }} Family
     */
    /** What plays each API's roots, loaded as one is first asked for. */
    const apis = createParts('graphics worker: the API', PLAYED_APIS);
    const inRust = createParts('graphics worker: the API in Rust', rustParts);
    /** The pipelines of the bottle's last run, made while this one loads
     * (`webgpu/ready-pipelines.js`). @type {ReturnType<typeof readyPipelines> | null} */
    let ready = null;
    /** What a draw waits for while the rest goes on (`webgpu/late-pipelines.js`).
     * @type {ReturnType<typeof latePipelines> | null} */
    let late = null;
    /** Where they are kept, and under what: a device of other features is asked for others.
     * @type {import('../../cache/module.js').CacheSpace | null} */
    let pipelinesKept = null;
    let pipelinesIn = '';
    /** Nothing in the run's cache is the next run's: there is no disk. */
    let noStore = false;
    let featuresOf = '';
    /** What one body of them is kept under. @param {number} part  0 for the first, of all */
    const partOf = part=>(part === 0 ? featuresOf : `${featuresOf} and ${part}`);
    /** Another run's list (`graphics.pipelines`), made after what this bottle's own last asked for.
     * @type {Uint8Array | null} */
    let recipesGiven = null;
    /** Made from what was given. @param {Uint8Array} packed */
    const beginGiven = async packed=>{
        try
        {
            // cold: once a run.
            const body = await recode(packed, 'deflate-raw', false);
            // cold: once a run.
            await ready?.begin(body, true);
        }
        catch (e){
            // The run draws as one that was given none.
            tellDisplay('late', [`graphics.pipelines is no file of pipelines: ${errorText(e)}`]);
        }
    };
    /** Once there are both the device and the cache. */
    const beginReady = ()=>{
        // What the run asks for is listed all the same (`app.debug.pipelines`).
        noStore && ready?.unstored('no store');
        if (ready && pipelinesKept)
        {
            let part = 0;
            // cold: once a run. Read before it answers: the body is on loan till then.
            while (pipelinesKept.with(partOf(part), body=>ready?.take(body, part), WAITED))
            {
                part++;
            }
            void ready.begin();
        }
        ready && recipesGiven && void beginGiven(recipesGiven);
    };
    /** Divides the GPU's work for a measurement (`divide-draws.js`), once there is a device.
     * @type {ReturnType<typeof divideDraws> | null} */
    let divide = null;
    /** Takes a frame apart for `app.debug.pick`, once there is a device.
     * @type {ReturnType<typeof pickDraws> | null} */
    let picker = null;
    /** What the run asked to have drawn in Rust, if it said.
     * @type {import('./apis.js').RustAsked | undefined} */
    let rust;
    /** The page's switches of the Direct3D 7 to 9 renderer, as it set them (`debug`).
     * @type {{ digits?: number, srgb?: boolean }} */
    const switched = {};
    /** Sets them in the renderer, wherever it is loaded by now. */
    const setSwitches = ()=>{
        for (const api of ['d3d7', 'd3d8', 'd3d9'])
        {
            const part = apis.has(api) ? apis.get(api) : null;
            if (part?.dumpDigits && switched.digits !== undefined)
            {
                part.dumpDigits.value = switched.digits;
            }
            if (part?.srgbHonoured && switched.srgb !== undefined)
            {
                part.srgbHonoured.value = switched.srgb;
            }
        }
    };
    /**
     * Loads what plays an API's roots. One that does not load is an error: nothing else draws it.
     *
     * @param {any} api  one of `RUST_APIS`, else refused
     * @returns {Promise<import('./apis.js').PlayedPart>}
     */
    const bringPart = async api=>{
        if (drawnInRust(rust, api))
        {
            try
            {
                // cold: once a library or a root.
                await inRust.load(api);
                return inRust.get(api);
            }
            catch (e){
                throw new Error(`${api} is not drawn: its renderer in Rust did not load: ${
                    e instanceof Error ? e.message : String(e)}`, { cause: e });
            }
        }
        // cold: once a library or a root.
        await apis.load(api);
        setSwitches();
        return apis.get(api);
    };
    /** @param {any} api */
    const bring = async api=>{
        await bringPart(api);
    };
    /** What one process opened here, to end with it. @returns {Family} */
    const family = ()=>({ ends: new Set(), pending: new Set(), shares: createShares(),
        order: createPassed() });
    const own = family();
    /** @type {Map<number, { link: import('@bottlify/cellar').Link, close: () => Promise<void> }>} */
    const clients = new Map();
    /** @param {Family} group @param {Promise<void>} promise */
    const track = (group, promise)=>{
        group.pending.add(promise);
        const done = ()=>group.pending.delete(promise);
        promise.then(done, done);
    };
    /** How many roots each renderer was made for, by API and by what draws: a run asked to draw in
     * Rust does not say in its picture that it does. @type {Map<string, number>} */
    const drawnBy = new Map();
    /** The roots open, over every way in: what a gate counts down to none. */
    let rootsOpen = 0;
    /**
     * Their receivers, which `take` reads where the roots are `driven`, each
     * with what ends its root.
     *
     * @type {Map<ReturnType<typeof createReceiver>, () => void>}
     */
    const receivers = new Map();
    /**
     * What this worker is sent, written down when it was opened to (`capture`):
     * every root made after that and every batch played.
     *
     * @type {ReturnType<typeof import('./capture.js').createCapture> | null}
     */
    let capture = null;
    /** Whether it was said that the capture stopped before its end. */
    let captureEnded = false;
    /** Takes this run's listener off its device. */
    let deaf = ()=>{};
    /** What told them, for a client that comes after. @type {{ type: 'lost', reason: string, message: string, recent: string[] } | null} */
    let lostWith = null;
    /** What the device holds, weighed (`ledger.js`). @type {ReturnType<typeof trackDevice> | null} */
    let ledger = null;
    /** What it was asked to do. @type {(() => string) | null} */
    let workDone = null;
    /** What the backend's dynamic buffers hold (`dynamicHeld`). @type {(() => any) | null} */
    let heldBy = null;
    /** What the backend's bind-group cache holds (`bindGroups`). @type {(() => any) | null} */
    let groupsBy = null;
    /** What its other caches of GPU objects hold (`cached`). @type {(() => any) | null} */
    let cachedBy = null;
    /** The modules it made and how many waited their turn. @type {(() => any) | null} */
    let shadersBy = null;
    /** @type {(() => string) | null} */
    let longPassesBy = null;
    /** What its dynamic buffers uploaded (`bufferTotals`). @type {(() => any) | null} */
    let uploadsBy = null;
    /** And what they hold, by their labels (`buffersHeldLine`). @type {(() => string) | null} */
    let buffersBy = null;
    /**
     * A figure of the backend's dynamic buffers, or that it has none to give: a core in Rust
     * uploads through its own, and a zero would say nothing was.
     *
     * @param {(() => any) | null} figure
     */
    const ofBackend = figure=>([...drawnBy.keys()].every(by=>by.endsWith('in Rust'))
        ? 'not measured: what is drawn in Rust has its own buffers, in gpuHeld'
        : figure?.() ?? null);
    /** What its texture uploads had under way. @type {(() => any) | null} */
    let underWayBy = null;
    /**
     * The backend's names in the run's cache, once the run hands them
     * (`backend`): an owner of its own, numbered by the keeper, for as long
     * as the run lasts.
     *
     * @type {ReturnType<typeof channelSpace> | null}
     */
    let backendCache = null;
    /**
     * What the backend keeps between calls (the uniform ring's staging copy),
     * held under those names; refused before they come or where there is no
     * room. A room is taken at its first use, at the first draw, which comes
     * after the run handed them. The worker waits for that room on the
     * keeper's thread as a root does for its holds; it serves roots that lend
     * as well, whose thread waits on this one only while a lend is being
     * copied out of guest memory, which grows no scratch of the backend's.
     */
    /** @type {import('../../cache/scratch.js').Hold} */
    const holdBackend = (key, length, asked)=>(backendCache
        ? backendCache.space.hold(key, length, asked) : hold?.(key, length, asked) ?? null);
    /** What every root and the backend fall back on where a frame's room is refused. */
    const reserve = createReserve(holdBackend);
    const backendRooms = createScratches(holdBackend, reserve);
    /** What each root open now keeps between calls. @type {Set<typeof backendRooms>} */
    const roomsOpen = new Set();
    /**
     * Asked of the page on a running program (`app.debug.dumpFrames`): every
     * Direct3D 8, 9, 10 and 11 device and OpenGL context here writes its next
     * frames down while this is above zero.
     */
    /** The frozen frame's timer (`freeze`), while one runs. @type {ReturnType<typeof setInterval> | undefined} */
    let frozen;
    const liveDump = {
        dumpFrames: 0,
        /** How buffer locks are taken (`app.debug.bufferLocks`): '' as asked, 'rename' always renaming. */
        bufferLocks: '',
        /** Textures whose draws are dropped (`app.debug.skipTexture`), `t12,t40`; '' none. */
        skipTexture: '',
        /** Shaders whose draws are dropped (`app.debug.skipShader`), `vs12,ps40`; '' none. */
        skipShader: '',
        /** Texture stages a fixed-function draw keeps (`app.debug.stageLimit`), -1 all. */
        stageLimit: -1,
        /** Textures whose top level a dump reads out (`app.debug.textureStats`), `t12,t40`. */
        textureStats: '',
        /** How occlusion counts are answered (`app.debug.occlusion`): '' as counted, 'visible' all passed. */
        occlusion: '',
        /** Draws kept a frame (`app.debug.maxDraws`), the rest dropped; -1 all. */
        maxDraws: -1,
        /** @type {((cut?: number) => boolean) | undefined} the device that showed last's */
        replayLast: undefined,
        /** @type {(() => { lines: string[], sceneDraws: number }) | undefined} */
        shownDraws: undefined,
        /** @type {((id: string) => any) | undefined} a drawn shader's bytecode and translations */
        shaderText: undefined,
        /** A texture to read off the GPU at the next frame's end (`app.debug.snapshot`). */
        snapshot: '',
        /**
         * @param {string} id
         * @param {{ width: number, height: number, data: Uint8Array, format: string }} shot
         */
        snapped: (id, shot)=>{
            tellDisplay('snapped', [id, fittedShot(shot)], 'debug');
        },
        /** The figures of each OpenGL renderer played here (`app.debug.devices`). @type {Set<() => any>} */
        devices: new Set(),
        /** @param {string[]} lines @param {number} frame */
        written: (lines, frame)=>{
            tellDisplay('dumped', [lines, frame], 'debug');
        },
    };

    /**
     * The newest frame each process presented and not yet sent, kept in a
     * texture of its own: the renderer draws its next frame into the surface
     * it presented. One slot a process, so the screen, composed of every
     * process's picture, gets each one's: one slot for all of them let a
     * process presenting often keep another's frames from ever being sent.
     *
     * @typedef {{ device: any, texture: any, width: number, height: number, format: string,
     *     frameIndex: number, fresh: boolean, waiting: number, presentedAt: number, at: number,
     *     source: number | undefined }} Slot
     * @type {Map<number | undefined, Slot>}
     */
    const newest = new Map();
    /** When each slot began to wait, in presents: the one waiting longest goes next. */
    let presents = 0;
    /** Each root's bound on its frames in flight, by its number.
     * @type {Map<number, ReturnType<typeof createFrameLatency>>} */
    const bounds = new Map();
    /** Each process's roots still open: its slot goes with its last. @type {Map<number, number>} */
    const rootsOf = new Map();
    /**
     * The process whose frame is ending: what is presented while it does is
     * that process's.
     *
     * @type {number | undefined}
     */
    let playing;
    /** When the calls that ended that frame were sent, for one that no cut dates. */
    let playingAt = 0;

    /**
     * The backend as a root of one process draws through: the one backend,
     * whose frames, ending, say whose they were. A frame ends when its
     * replay does, which is after the calls that made it have been played,
     * so the process is known by the frame and not by the call.
     *
     * @param {any} backend @param {number | undefined} source
     * @param {() => number} sentAt  when the calls being played were sent
     */
    const drawingFor = (backend, source, sentAt)=>{
        // The backend's frame is one object, each begun in it, and so is the view of it.
        /** @type {any} */
        let begun = null;
        /** @type {any} */
        let view = null;
        /** @param {any} [options] @param {any} [owner] */
        const beginFrame = (options, owner)=>{
            const frame = backend.beginFrame(options, owner);
            if (frame !== begun)
            {
                begun = frame;
                view = Object.create(frame, {
                    end: {
                        value: ()=>{
                            const before = playing;
                            playing = source;
                            playingAt = sentAt();
                            try
                            {
                                return frame.end();
                            }
                            finally
                            {
                                playing = before;
                            }
                        },
                    },
                });
            }
            return view;
        };
        // Cut as the program presents, a frame may end long after, behind its pipelines.
        /** @param {any} [owner] @param {number} [cut] */
        const markPresent = (owner, cut)=>backend.markPresent(owner, cut, sentAt());
        return Object.create(backend, { beginFrame: { writable: true, value: beginFrame },
            markPresent: { writable: true, value: markPresent } });
    };
    /** Whether a frame sent has not yet been shown by the program's thread. */
    let sending = false;
    /** The frames sent so far: each goes with its number, which its showing answers with. */
    let sent = 0;
    /**
     * Where the thread that shows the frames says the last one it took
     * (`showing`). A present reads it and sends at once when the frame before
     * was shown; a message answer waited behind every batch before it, 5.5 ms
     * late on average on a heavy scene.
     *
     * @type {import('./shown.js').Shown | null}
     */
    let shownBy = null;
    /** Listens for the page's going no more. @type {(() => void) | null} */
    let deafToLeaving = null;
    /** Whether a wait on its bell is out. */
    let watching = false;
    /** Frames presented that a newer one replaced before they were sent. */
    let dropped = 0;
    /**
     * The frames seen shown by the wait on the bell and how long each took to
     * be said shown: one frame goes at a time, so the way there, the showing
     * and this way back together bound the frames shown a second, however
     * many are drawn. `early` counts the frames a present let go first.
     */
    const back = { count: 0, ms: 0, maxMs: 0, early: 0 };
    /**
     * Tells the showing thread `method` on the link: nothing where no run joined this thread,
     * and nothing past the run's end, which closed the link.
     *
     * @param {string} method @param {any[]} args @param {string} [target]
     */
    const tellDisplay = (method, args, target = 'display')=>{
        try
        {
            display?.tell(target, method, args);
        }
        catch (e){
            if (!(e instanceof LinkClosed))
            {
                throw e;
            }
        }
    };
    /** The arguments of a frame told (`GRAPHICS_LINK`), filled anew for each. */
    const toldFrame = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    /** The format told last: a frame of another tells its own first. */
    let toldFormat = '';
    /**
     * Tells the showing thread a frame on the link: its bytes at `at` of the run's memory,
     * or, at -1 and with no slot, one counted only.
     *
     * @param {number} frameIndex @param {number | undefined} source @param {number} at
     * @param {number} bytesPerRow @param {Slot | null} surface @param {number} serial
     */
    const tellFrame = (frameIndex, source, at, bytesPerRow, surface, serial)=>{
        if (display === null)
        {
            return;
        }
        if (surface !== null && surface.format !== toldFormat)
        {
            tellDisplay('format', [surface.format]);
            toldFormat = surface.format;
        }
        const sentAt = surface === null ? 0 : sharedNow();
        toldFrame[0] = frameIndex;
        toldFrame[1] = source ?? -1;
        toldFrame[2] = at;
        toldFrame[3] = bytesPerRow;
        toldFrame[4] = surface?.width ?? 0;
        toldFrame[5] = surface?.height ?? 0;
        toldFrame[6] = dropped;
        toldFrame[7] = serial;
        toldFrame[8] = sentAt;
        toldFrame[9] = surface === null ? 0 : Math.max(0, sentAt - surface.presentedAt);
        toldFrame[10] = back.count;
        toldFrame[11] = Math.round(back.ms * 100) / 100;
        toldFrame[12] = Math.round(back.maxMs * 100) / 100;
        toldFrame[13] = back.early;
        toldFrame[14] = surface === null ? 0 : surface.at;
        tellDisplay('frame', toldFrame);
    };
    /** Whether the frame sent last has been shown. */
    const shownAlready = ()=>shownBy !== null && ((shownBy.serial() - sent) | 0) >= 0;

    /**
     * Waits on the showing thread's bell while a frame is in flight, and sends
     * the newest presented meanwhile once it was shown.
     */
    const watchShown = ()=>{
        if (watching || !sending || !shownBy)
        {
            return;
        }
        const seen = shownBy.bell.seen();
        if (!shownAlready())
        {
            watching = true;
            shownBy.bell.waitAsync(seen).then(woken);
            return;
        }
        const took = Math.max(0, sharedNow() - shownBy.time());
        back.count++;
        back.ms += took;
        back.maxMs = Math.max(back.maxMs, took);
        letGoHeld();
        sending = false;
        send();
    };
    const woken = ()=>{
        watching = false;
        watchShown();
    };

    /**
     * A presented frame, kept to be sent back: at once when the frame before
     * it has been shown, after that otherwise -- and then the newest of what
     * came meanwhile. A program presents as often as it draws, and a picture
     * crossing to the program's thread and onto its device costs a
     * synchronisation of two devices' queues each time; one in flight keeps
     * that to the rate the program's thread shows them at, and off the
     * played device's way.
     *
     * @param {any} device
     * @param {{ surface: { texture: any, width: number, height: number, format: string },
     *     frameIndex: number, at: number }} frame  `at`: when the program presented it
     */
    const present = (device, frame)=>{
        // One that replays no recording is presented as it ends.
        const at = frame.at || playingAt;
        // A run measuring the engine on a device that draws nothing still
        // counts the program's frames: every one, without its picture.
        if (frames === 'count')
        {
            tellFrame(frame.frameIndex, playing, -1, 0, null, 0);
            return;
        }
        if (frames !== 'pixels' && frames !== 'bitmap')
        {
            return;
        }
        if (screenOn.showing())
        {
            screenOn.put({ surface: frame.surface, frameIndex: frame.frameIndex, source: playing,
                lent: true }, at, device);
            return;
        }
        const { surface } = frame;
        let slot = newest.get(playing);
        if (!slot || slot.width !== surface.width || slot.height !== surface.height
            || slot.format !== surface.format)
        {
            slot?.texture.destroy();
            slot = {
                device,
                texture: device.createTexture({ label: 'graphics-worker-newest',
                    size: [surface.width, surface.height], format: surface.format,
                    usage: COPY_SRC | COPY_DST }),
                width: surface.width, height: surface.height, format: surface.format,
                frameIndex: frame.frameIndex, fresh: false, waiting: 0, presentedAt: 0,
                at: 0,
                source: playing,
            };
            newest.set(playing, slot);
        }
        if (slot.fresh)
        {
            dropped++;
        }
        else
        {
            slot.waiting = ++presents;
        }
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToTexture({ texture: surface.texture }, { texture: slot.texture },
            [surface.width, surface.height]);
        device.queue.submit([encoder.finish()]);
        slot.fresh = true;
        slot.frameIndex = frame.frameIndex;
        slot.presentedAt = sharedNow();
        slot.at = at;
        if (sending && shownAlready())
        {
            sending = false;
            back.early++;
        }
        if (!sending)
        {
            send();
        }
    };

    /** The same behind what is kept: as it is now, its maker writing the next over it.
     * @type {typeof present} */
    const presentLater = (device, { surface, frameIndex, at })=>{
        const shown = { surface, frameIndex, at: at || playingAt }, source = playing;
        // cold: a frame that waits for a pipeline.
        late?.inOrder(()=>{
            const before = playing;
            playing = source;
            present(device, shown);
            playing = before;
        });
    };

    /** The run's canvas, once the engine has given it here. */
    const screenOn = screenHere({ scope,
        opened: async()=>{
            opened ??= open(false);
            return { run: /** @type {any} */ (await run), device: (await opened).device };
        },
        tell: (method, args)=>tellDisplay(method, args, 'screen'),
        clockAt: deps.clockAt,
        tryCanvas: canvas,
        keptCanvas: deps.keptCanvas,
    });
    const inOrder = (/** @type {(of: any) => void} */ tell, /** @type {any} */ of)=>
        (late ? late.inOrder(tell, of) : tell(of));
    /** The same, told of what is drawn in its order with what waits for a pipeline. */
    const onScreen = {
        wrote: (/** @type {any} */ texture)=>inOrder(screenOn.wrote, texture),
        overwriting: (/** @type {any} */ texture)=>inOrder(screenOn.overwriting, texture),
        submitting: (/** @type {any} */ source)=>inOrder(screenOn.submitting, source),
    };
    /** @type {Slot | null} */
    let next = null;
    /** @param {Slot} slot */
    const consider = slot=>{
        if (slot.fresh && (!next || slot.waiting < next.waiting))
        {
            next = slot;
        }
    };
    const send = ()=>{
        // The first present can overtake the link that names the bell.
        // Leave the newest picture pending until it can be acknowledged.
        if (frames === 'bitmap' && !shownBy)
        {
            return;
        }
        newest.forEach(consider);
        const surface = next;
        next = null;
        if (!surface)
        {
            return;
        }
        const { device } = surface;
        surface.fresh = false;
        sending = true;
        sent = (sent + 1) | 0;
        const serial = sent;
        watchShown();
        if (frames === 'pixels')
        {
            readPixels(surface, surface.frameIndex, serial);
            return;
        }
        const bitmap = toBitmap(device, surface);
        shownBy?.sent(serial, sharedNow(), surface.presentedAt, back);
        scope.postMessage({ type: 'frame', bitmap, frameIndex: surface.frameIndex,
            format: surface.format, dropped, source: surface.source, serial, at: surface.at },
        [bitmap]);
    };

    /**
     * A presented frame's bytes, read back and sent: no canvas, at the
     * price of a copy each way. Some adapters lose `mapAsync` on every
     * device once a WebGPU canvas context exists anywhere -- headless
     * SwiftShader does -- and a frame sent this way keeps that from
     * happening.
     *
     * @param {Slot} surface @param {number} frameIndex @param {number} serial
     */
    const readPixels = (surface, frameIndex, serial)=>{
        const { device, width, height } = surface;
        const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
        const buffer = readBackFor(device, bytesPerRow * height);
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture: surface.texture }, { buffer, bytesPerRow },
            [width, height]);
        device.queue.submit([encoder.finish()]);
        buffer.mapAsync(MAP_READ).then(()=>{
            // The one copy: a mapped range is the buffer's until it is unmapped.
            // Into memory held in the run's cache, read in place by the
            // program's thread; the frame before, one in flight at a time, was
            // shown, and the room it let go of is the keeper's again at this hold.
            letGoHeld();
            const held = backendCache?.space.hold?.('frame', bytesPerRow * height) ?? null;
            if (held === null)
            {
                buffer.unmap();
                sending = false;
                if (unshown++ === 0)
                {
                    tellDisplay('unshown', [`a frame of ${bytesPerRow * height} bytes found no`
                        + ' room in the run\'s cache, and is not shown']);
                }
                return;
            }
            held.bytes.set(new Uint8Array(buffer.getMappedRange()));
            buffer.unmap();
            heldFrame = held.release;
            // The run's cache lies in the run's memory (its keeper's arena is of its pages),
            // which the link's other side maps too: the frame goes as its place.
            tellFrame(frameIndex, surface.source, held.bytes.byteOffset, bytesPerRow, surface,
                serial);
        }, ()=>{
            readBack?.buffer.destroy();
            readBack = null;
            sending = false;
        });
    };
    /** What lets go of the frame read back last, until it is shown. @type {(() => void) | null} */
    let heldFrame = null;
    const letGoHeld = ()=>{
        heldFrame?.();
        heldFrame = null;
    };
    /** Frames read back that found no room. */
    let unshown = 0;
    /**
     * The buffer frames are read back through, kept while frames are the
     * same size on the same device: one frame is in flight at a time
     * (`sending`), so a buffer a frame was made and destroyed for nothing.
     *
     * @type {{ device: any, size: number, buffer: any } | null}
     */
    let readBack = null;
    /** @param {any} device @param {number} size */
    const readBackFor = (device, size)=>{
        if (readBack !== null && readBack.device === device && readBack.size === size)
        {
            return readBack.buffer;
        }
        readBack?.buffer.destroy();
        const buffer = device.createBuffer({ label: 'graphics-worker-readback', size,
            usage: BUFFER_MAP_READ | BUFFER_COPY_DST });
        readBack = { device, size, buffer };
        return buffer;
    };

    /** The device and all that is on it, which a browser may keep past the device. @param {any} device */
    const letGoOf = device=>{
        late?.close();
        try
        {
            ledger?.destroyAll();
        }
        finally
        {
            device?.destroy?.();
        }
    };

    /** The adapter the run asked for: `software` the browser's own (AppOptions.gpuAdapter). */
    const adapterFor = async(/** @type {boolean} */ software)=>{
        const adapter = await gpu.requestAdapter(software
            ? { forceFallbackAdapter: true } : undefined);
        if (!adapter)
        {
            throw new Error('no GPU adapter answered requestAdapter in the graphics worker');
        }
        return adapter;
    };

    /** What each root tells the thread that waits for it (`worker-watch.js`): an array, as every
     * call of the device's that may hold goes over it.
     * @type {ReturnType<typeof watchPlayed>[]} */
    const watches = [];
    /** The call being played, or played last: one at a time, whichever root's. */
    const doing = { name: '' };
    /** @param {boolean} software */
    const open = async software=>{
        const adapter = await adapterFor(software);
        const memory = await run;
        const device = await adapter.requestDevice({ requiredFeatures: gpuFeaturesOf(adapter),
            requiredLimits: gpuLimitsOf(adapter) });
        ledger = trackDevice(device);
        workDone = countWork(device);
        ready = readyPipelines(device, { keep: async(bytes, part)=>{
            // cold: once the asking for pipelines is over.
            const put = await backendCache?.putLater(pipelinesIn, partOf(part), bytes, KEPT);
            // A page is closed with no end of its run: the index naming them is written now.
            put && tellDisplay('kept', [], 'cache');
            return put === true;
        } });
        // cold: once a device.
        featuresOf = `of ${[...device.features ?? []].sort().join()}`;
        late = latePipelines(device, { soon: ready.soon, failed: why=>
            tellDisplay('late', [`commands that waited for a pipeline failed: ${why}`]) });
        beginReady();
        divide = import.meta.BOTTLIFY_DIAGNOSTICS !== false ? divideDraws(device) : null;
        picker = import.meta.BOTTLIFY_DIAGNOSTICS !== false ? pickDraws(device) : null;
        const unwatched = watchDevice(device, name=>{
            for (let k = 0; k < watches.length; k++)
            {
                watches[k].did(name);
            }
        }, ()=>doing.name);
        device.lost?.then((/** @type {{ reason?: string, message?: string }} */ info)=>{
            if (info?.reason === 'destroyed')
            {
                return;
            }
            lose();
            late?.close();
            // For the screen alone: what was drawn with this one stays lost.
            screenOn.lost(async()=>(await adapterFor(software)).requestDevice());
            lostWith = { type: 'lost', reason: info?.reason ?? 'unknown',
                message: String(info?.message ?? ''), recent: ledger?.recent() ?? [] };
            tellDisplay('lost', [lostWith.reason, lostWith.message, lostWith.recent]);
            for (const { link } of clients.values())
            {
                tellOpen(link, 'display', 'lost',
                    [lostWith.reason, lostWith.message, lostWith.recent]);
            }
        });
        const backend = createBackend({ device, queue: device.queue, run: memory,
            onScreen: { wrote: onScreen.wrote, overwriting: onScreen.overwriting,
                submitting: shows=>onScreen.submitting(shows ? playing ?? null : null),
                // A frame that may wait is copied onto the canvas once it has gone: the canvas's
                // texture is of this turn alone.
                finishing: (encoder, surface, at)=>late?.waits() || screenOn.finishing(encoder,
                    surface, playing, at || playingAt, device) },
            presentTo: (/** @type {any} */ frame)=>{
                // Given up in the frame shown, it is held again as soon as there is room.
                reserve.keep();
                picker?.presented(frame.surface);
                (late?.behind() ? presentLater : present)(device, frame);
            },
            // To every thread that draws here: any of them may be what stands.
            late: detail=>{
                tellDisplay('late', [detail]);
                for (const { link } of clients.values())
                {
                    tellOpen(link, 'display', 'late', [detail]);
                }
            },
            scratches: name=>backendRooms.scratch(name) });
        // A validation error drops the whole frame it was in and says so
        // only here, where a page's console does not reach: it goes to the
        // threads that show this worker's frames, the first time a message is
        // seen and then every 256th, as the device repeats it every frame.
        /** @type {Map<string, number>} */
        const refusals = new Map();
        const refusal = (/** @type {any} */ event)=>{
            const reason = String(event.error?.message ?? event.error).replace(/\s+/g, ' ');
            // Count refusals together across the encoder's frame slots.
            const kind = reason.replace(/\d+/g, '#');
            const seen = (refusals.get(kind) ?? 0) + 1;
            refusals.set(kind, seen);
            if (seen > 1 && seen % 256 !== 0)
            {
                return;
            }
            const message = backend.describeRefusal(reason);
            tellDisplay('refused', [message, seen]);
            for (const { link } of clients.values())
            {
                tellOpen(link, 'display', 'refused', [message, seen]);
            }
        };
        device.addEventListener?.('uncapturederror', refusal);
        // The canvas keeps the last device it was configured with, and that its listeners and
        // whatever is on it.
        deaf = ()=>{
            device.removeEventListener?.('uncapturederror', refusal);
            unwatched();
        };
        heldBy = ()=>backend.dynamicHeld();
        groupsBy = ()=>backend.bindGroups();
        cachedBy = ()=>backend.cached();
        shadersBy = ()=>backend.shaderStats();
        longPassesBy = ()=>backend.longPasses();
        uploadsBy = ()=>bufferTotals(backend.diagnostics());
        buffersBy = ()=>buffersHeldLine(backend.diagnostics());
        underWayBy = ()=>backend.uploadFigures();
        return { device, backend, adapter: gpuFacts(adapter.info, device) };
    };

    /**
     * @param {string} api @param {any} options
     * @param {import('./channel.js').RootRings} rings
     * @param {Uint8Array | null} given  the guest's RAM, where it is shared
     * @param {{ lending: import('./lending.js').Lending, frames?: number,
     *     entryBytes?: number, frameCount?: number, base?: number } | null}
     *     lending  where the engine lends guest memory rather than copying it: the lending
     *     placed in the run's memory (`lending.js`) and the frame table's place in it
     * @param {number | undefined} source  the process it draws for
     * @param {number | undefined} frameLatency  the frames its presents may leave the GPU
     *     drawing; absent, Direct3D's default
     * @param {Family} group
     * @param {number} id  the root's of its process, by which roots that share are told
     * @param {number[]} places  where its rings lie in the run's memory, given back as it
     *     ends; none for rings of their own (a tool's, a test's)
     */
    const root = async(api, options, rings, given, lending, source, frameLatency, group,
        id, places)=>
    {
        // A played device reads the program's memory where it lies, never a copy of it.
        if (!driven && (!lending || !given))
        {
            throw new Error(`remote: a ${api} root came without the run's memory to read the`
                + ' program memory in: refused');
        }
        // The guest's memory, taken again where it grew among the batches (`KIND.GREW`).
        let memory = given;
        /** The RAM's end, held: a length past 2^31 is a number made at each ask. */
        let ramEnd = given?.byteLength ?? 0;
        const [{ device, backend: shared }, part] = await Promise.all([
            /** @type {Promise<any>} */ (opened),
            bringPart(api)]);
        const useRust = drawnInRust(rust, api);
        const play = part.PLAY[api];
        // A root brings what was asked of DXT blocks; this device grants it, for every API.
        const blocks = blockTexturesOn(options.compressedTextures === true,
            device.features ?? new Set());
        // Handles are numbered by the root that made them: a capture's keeps the number.
        const { sharesAs = id, ...asked } = options;
        const granted = { ...asked, compressedTextures: blocks.on, astcTextures: blocks.astc };
        // A bound of its own, as a Direct3D device has. It counts a frame done
        // when this thread hears so from the browser's GPU process, which a
        // driver's fence does not wait on: the run's `maxFrameLatency` decides
        // how many, as it does for a device drawn on the run's own thread.
        // DirectDraw's flips are held by nothing (none ever were), so a
        // Direct3D 7 root's frames are counted and timed under no bound.
        const latency = createFrameLatency({ queue: device.queue, device,
            ends: ()=>shared.counted('the end of a frame'),
            limit: api === 'd3d7' ? 0 : frameLatency });
        bounds.set(id, latency);
        // A process may end with its devices held: what they made goes with the root.
        const backend = (source === undefined ? shared : drawingFor(shared, source,
            ()=>receiver?.sentAt() ?? sharedNow())).scope();
        if (source !== undefined)
        {
            rootsOf.set(source, (rootsOf.get(source) ?? 0) + 1);
        }
        /** What the played side says, on the root's ring back. @param {any} message */
        const post = message=>receiver?.post(message);
        // The run's cache, where the root keeps the texels it holds past a
        // call (`internal/texel-store.js`: OpenGL's levels no draw needs yet,
        // Direct3D 8 and 9's uploads waiting for their frame), under names of
        // its own it lets go of when it ends.
        const texelCache = options.cacheLink
            ? channelSpace(options.cacheLink, options.cacheLink, { pages: runPages }) : null;
        // What the root keeps between calls (its scratches) and for an
        // object's life (a Direct3D 10 resource's bytes), held under its
        // names: the worker waits for that room on the keeper's thread. The
        // program's thread, which may be that thread, waits on this one only
        // for a lend being read, and a lend is read into the played memory
        // alone (`replay.js` `createPlayer`), asking the keeper nothing.
        const rooms = createScratches(texelCache ? texelCache.space.hold : hold, reserve);
        roomsOpen.add(rooms);
        // What it shares outlives it: made on the thread's backend, not on the root's.
        const sharing = group.shares.of(sharesAs, shared);
        const roomServices = {
            scratches: (/** @type {string} */ name)=>rooms.scratch(name),
            holds: (/** @type {string} */ name, /** @type {number} */ length,
                /** @type {boolean | undefined} */ whole,
                /** @type {number | undefined} */ least)=>rooms.hold(name, length, whole, least),
        };
        /** The frame table's place in the guest's memory (`placeOf`), -1 for none. */
        const table = lending?.frames ?? -1;
        /** Its entries' bytes, a memory64's 8. */
        const entryBytes = lending?.entryBytes ?? 4;
        const frameCount = lending?.frameCount;
        /** How far past where it counts from the guest's memory begins (a space's one run). */
        let ramStart = lending?.base ?? 0;
        const countedFrom = (memory?.byteOffset ?? 0) - ramStart;
        /**
         * Where a span of guest memory lies in the shared RAM, whole and in bounds, or -1:
         * a guest address goes through the frame table (`roadmap/mmu.md`).
         *
         * @param {number} address @param {number} length
         */
        const placed = (address, length)=>{
            if (memory === null)
            {
                return -1;
            }
            const at = placeOf(memory, table, ramStart, address, length, entryBytes, frameCount);
            return at >= 0 && at + length <= ramEnd ? at : -1;
        };
        // What the engine lends, read where it lies: the borrower reaches a grown memory
        // itself, so a lend's place is not bounded by the view this root was sent.
        const here = await (run ?? Promise.reject(
            new Error('remote: a root lends to a graphics thread no run joined')));
        const borrower = driven ? driven.borrow() : createBorrower(
            /** @type {NonNullable<typeof lending>} */ (lending).lending,
            (address, length)=>placeOf(/** @type {Uint8Array} */ (memory), table, 0, address,
                length, entryBytes, frameCount), here,
            detail=>post({ type: 'divergence', api, detail, severity: 'loss' }), ramStart,
            (address, length)=>putOutOf(/** @type {Uint8Array} */ (memory), table, address,
                length, entryBytes, frameCount));
        /** The root's number in the capture, once it is written down there. */
        let captured = 0;
        if (capture)
        {
            const { reading } = capture;
            borrower.reading = inPlace=>reading(()=>captured, inPlace);
        }
        /**
         * A read-back may finish after a page was lent or remapped. Its
         * owner must settle holds before writing and translate the destination
         * at that point. A notification after a raw RAM write is too late.
         *
         * @param {number} address @param {Uint8Array} bytes
         */
        const wrote = (address, bytes)=>receiver?.writeBack(address, bytes);
        /**
         * An occlusion count straight into its query's block where guest memory is
         * shared (`storeCount` in seam/shadow.js): nothing crosses to the engine's thread.
         *
         * @param {number} block @param {number} measurement @param {number} count
         */
        let words = wordsOver(memory);
        /**
         * Whether the count the renderer settled last landed in its block:
         * the renderer stores a count, then says it has come (`occlusionCounted`),
         * and one the program reads in its own memory needs no message to its
         * thread as well: the guest answers its polls from the block, and the
         * count rides with the next one sent if the host asks after all.
         */
        let landed = false;
        const storeCount = words
            ? (/** @type {number} */ block, /** @type {number} */ measurement,
                /** @type {number} */ count)=>
            {
                const at = placed(block, QUERY.SIZE);
                landed = at >= 0 && storeCountIn(/** @type {Int32Array} */ (words), at,
                    measurement, count);
            }
            : undefined;
        const occlusionCounted = ()=>{
            if (landed)
            {
                landed = false;
                return;
            }
            receiver?.counted();
        };
        /** @param {any} submitted */
        const frameQueued = submitted=>latency.queued(submitted);
        /** @type {ReturnType<typeof createReceiver> | null} */
        let receiver = null;
        /** @type {any} */
        let played;
        if (api === 'd3d7')
        {
            played = play({
                ...granted,
                cacheLink: undefined,
                texelCache: texelCache ? { ...texelCache, run: here } : null,
                ...roomServices,
                gpuDevice: device,
                onScreen,
                liveDump,
                backend,
                createSampler: (/** @type {any} */ descriptor)=>device.createSampler(descriptor),
                writeBack: wrote,
                borrower,
                divergence: (/** @type {string} */ name, /** @type {string} */ detail,
                    /** @type {'loss' | undefined} */ severity)=>
                    post({ type: 'divergence', api: name, detail, severity }),
                frames: latency.frames,
            });
        }
        else if (api === 'd3d10')
        {
            played = play({
                ...granted,
                cacheLink: undefined,
                sharing,
                // Where a deferred context keeps what is bound.
                run: here,
                ...roomServices,
                liveDump,
                backend,
                gpuDevice: device,
                onScreen,
                occlusionCounted,
                createSampler: (/** @type {any} */ descriptor)=>device.createSampler(descriptor),
                depthClipControl: options.depthClipControl === true
                    && device.features?.has?.('depth-clip-control') === true,
                writeBack: wrote,
                borrower,
                divergence: (/** @type {string} */ name, /** @type {string} */ detail,
                    /** @type {'loss' | undefined} */ severity)=>
                    post({ type: 'divergence', api: name, detail, severity }),
                frames: latency.frames,
            });
        }
        else if (api === 'opengl')
        {
            played = play({
                ...granted,
                cacheLink: undefined,
                run: here,
                gpuDevice: device,
                texelCache,
                // The RGBA its contexts on the processor sample, held as the rooms are.
                holds: roomServices.holds,
                liveDump,
                occlusionCounted,
                backend: ()=>backend,
                createSampler: (/** @type {any} */ descriptor)=>device.createSampler(descriptor),
                writeBack: wrote,
                // What a call reads, lent where it lies until it is played.
                borrower,
                divergence: (/** @type {string} */ detail, /** @type {'loss' | undefined} */ severity)=>
                    post({ type: 'divergence', api: 'OpenGL', detail, severity }),
                unkept: ()=>post({ type: 'unkept' }),
                frameQueued,
            });
        }
        else
        {
            played = play({
                ...granted,
                cacheLink: undefined,
                texelCache: texelCache ? { ...texelCache, run: here } : null,
                ...api === 'd3d9' ? { sharing } : {},
                gpuDevice: device,
                onScreen,
                ...roomServices,
                liveDump,
                backend,
                createSampler: (/** @type {any} */ descriptor)=>device.createSampler(descriptor),
                borrower,
                writeBack: wrote,
                storeCount,
                divergence: (/** @type {string} */ name, /** @type {string} */ detail,
                    /** @type {'loss' | undefined} */ severity)=>
                    post({ type: 'divergence', api: name, detail, severity }),
                onDeviceLost,
                frames: latency.frames,
                occlusionCounted,
                gamma: options.gamma ? { applies: ()=>true, set: ()=>{} } : undefined,
            });
        }
        const by = `${api} in ${useRust ? 'Rust' : 'JavaScript'}`;
        drawnBy.set(by, (drawnBy.get(by) ?? 0) + 1);
        // Written down as made, before any of its batches can come: the
        // capture's roots are made again in its order when it is played.
        captured = capture?.root({ api, options: { ...asked, sharesAs }, source,
            lending: lending !== null, memory: ramEnd }) ?? 0;
        let watch = lending?.lending.watch === undefined ? null
            : watchPlayed(lending.lending.memory, lending.lending.watch, sharedNow);
        if (watch)
        {
            watches.push(watch);
        }
        receiver = createReceiver({ played, rings, serve: !driven, run: here,
            doing, did: (name, kind)=>watch?.did(name, kind),
            whileFull: driven?.drain, order: group.order,
            room: ()=>late?.room() ?? backend.uploadRoom(),
            latency: ()=>latency.diagnostics(),
            gpuMemory: ()=>(ledger ? { ...ledger.diagnostics(),
                // cold: for a report.
                drawnBy: [...drawnBy].map(([what, roots])=>`${what}: ${roots}`).join(', '),
                readyPipelines: ready?.figures() ?? null,
                latePipelines: late?.figures() ?? null,
                rustSpent: (inRust.has(api) ? inRust.get(api).spentLine?.() : null) ?? null,
                work: workDone && `${screenOn.figures()?.shown ?? 0} frames shown, ${workDone()}`,
                dynamic: heldBy?.() ?? null, bindGroups: groupsBy?.() ?? null,
                shaders: shadersBy?.() ?? null, cached: cachedBy?.() ?? null,
                longPass: longPassesBy?.() ?? null,
                buffersHeld: ofBackend(buffersBy), uploads: ofBackend(uploadsBy),
                uploadsUnderWay: underWayBy?.() ?? null,
                copies: copyFigures(), scratch: backendRooms.figures(),
                roomsHeld: `${heldLine([backendRooms, ...roomsOpen]
                    .map(one=>one.figures().byName))}; ${reserve.line()}`,
                largeRooms: largeRooms(),
                screen: screenOn.figures(),
                keeperCalls: backendCache?.slowCalls() ?? null } : null),
            holding: ()=>ledger?.held ?? null,
            times: latency.times,
            // The batches after it may use what the memory gained. Another thread grew it: the
            // buffer this one holds may end before it.
            grew: (at, length)=>{
                memory = new Uint8Array(bufferReaching(here.memory, at + length), at, length);
                ramEnd = length;
                ramStart = at - countedFrom;
                words = wordsOver(memory);
            },
            seen: (buffer, start, length)=>{
                if (!capture)
                {
                    return;
                }
                capture.calls(captured, buffer, length, start);
                if (!captureEnded && capture.failed() !== '')
                {
                    captureEnded = true;
                    post({ type: 'divergence', api: 'capture',
                        detail: `the capture stopped: ${capture.failed()}` });
                }
            } });
        post({ type: 'blockCompression', took: blocks });
        rootsOpen++;
        let ended = false;
        /** The root goes: by its rings' close, or with its client's process. */
        const end = ()=>{
            if (ended)
            {
                return;
            }
            ended = true;
            rootsOpen--;
            rootsOpen === 0 && ready?.keep();
            // cold: as a root ends, every key taken off below.
            receivers.delete(receiver);
            // cold: with it.
            group.ends.delete(end);
            // The process may leave only after a deferred call drops the last batch.
            track(group, new Promise(resolve=>receiver?.close(()=>{
                places.forEach(at=>here.give(at));
                resolve();
            })));
            capture?.close(captured);
            // OpenGL's, and a device's that holds more than the backend's scope gives back.
            played.root.close?.();
            backend.giveBack();
            // What it still held let go of here, then every name with it: a frame waiting
            // for its pipelines reads its uniforms and texels from there as it is submitted.
            track(group, new Promise(resolve=>backend.frames.whenSubmitted(()=>{
                rooms.releaseAll();
                // cold: as a root ends.
                roomsOpen.delete(rooms);
                texelCache?.close();
                resolve();
            })));
            if (watch)
            {
                watches.splice(watches.indexOf(watch), 1);
                watch = null;
            }
            // The engine's lender closed before the rings did: the lending goes back to the run.
            borrower.close();
            latency.close();
            // cold: as a root ends.
            bounds.delete(id);
            const left = (rootsOf.get(/** @type {number} */ (source)) ?? 1) - 1;
            if (source !== undefined && left === 0)
            {
                // cold: as a source's last root ends.
                rootsOf.delete(source);
                // A frame of it being sent was copied out of the slot by
                // work already submitted, which a destroy lets finish.
                newest.get(source)?.texture.destroy();
                // cold: with it.
                newest.delete(source);
            }
            else if (source !== undefined)
            {
                rootsOf.set(source, left);
            }
        };
        group.ends.add(end);
        receivers.set(receiver, end);
        // Driven, a root's rings are read by `take`, its close found there.
        receiver.served().then(()=>(driven ? undefined : end()), ()=>{
            group.order.broke();
            end();
        });
    };

    /** @param {any} data @param {Family} group */
    const takeRoot = (data, group)=>{
        const places = Array.isArray(data.places) ? data.places : [];
        if (places.length && !runMemory)
        {
            // A client port can deliver the first root before the run joins.
            if (!run)
            {
                throw new Error('remote: no run joined to open the graphics rings');
            }
            run.then(()=>takeRoot(data, group), e=>console.error(errorText(e)));
            return;
        }
        // Only standalone replay and test roots supply their own rings.
        const rings = runMemory && places.length ? ringsAt(runMemory, places) : data.rings;
        const started = root(data.api,
            data.cache ? { ...data.options, cacheLink: data.cache } : data.options ?? {},
            rings, data.memory ?? null, data.lending ?? null,
            typeof data.source === 'number' ? data.source : undefined,
            typeof data.frameLatency === 'number' ? data.frameLatency : undefined, group,
            Number(data.id), places).catch(async e=>{
            group.order.broke();
            // Never wait on a failed root. Its reader may already be gone.
            const here = await run?.catch(()=>null);
            // No receiver will drain calls. Wake a blocked writer even if
            // this root failed before opening its reader end.
            openRing(rings.calls).close();
            const said = openRingOut(rings.replies, { strings: SAID_STRINGS,
                identity: here?.identity, replies: here });
            try
            {
                if (!said.closed())
                {
                    said.writer.value({ type: 'failed', message: String(e?.message ?? e) },
                        ()=>undefined);
                    said.publish(KIND.VALUE, sharedNow);
                }
            }
            finally
            {
                said.close();
            }
        });
        track(group, started);
    };
    /**
     * @param {{ at: number, length: number }} range
     */
    const rangeAt = ({ at, length })=>new Uint8Array(
        bufferReaching(/** @type {WebAssembly.Memory} */ (runMemory), at + length), at, length);

    /** @param {{ at: number, length: number, prefix: string, root: number,
     *     bottle?: string | null, pipelines?: Uint8Array }} cache */
    const cacheAt = cache=>({
        shared: { memory: /** @type {WebAssembly.Memory} */ (runMemory), root: cache.root },
        channel: rangeAt(cache), prefix: cache.prefix,
    });

    /** @param {Family} group */
    const controls = group=>({
        bring,
        /** @param {any} data */
        root(data){
            const loan = data.lending;
            takeRoot({ ...data, memory: data.memory && rangeAt(data.memory),
                lending: loan && { frames: loan.frames, entryBytes: loan.entryBytes,
                    frameCount: loan.frameCount, base: loan.base,
                    lending: { memory: runMemory, at: loan.at, slots: loan.slots,
                        stash: loan.stash, watch: loan.watch } },
                cache: data.cache && cacheAt(data.cache) }, group);
        },
    });

    /** Every root of a family gone, one whose renderer is still coming once it has come: it can
     * be ended only then. @param {Family} group */
    const ended = async group=>{
        // cold: as a run or a process of it ends, all three.
        await Promise.all(group.pending);
        for (const end of group.ends) // cold: so too
        {
            end();
        }
        await Promise.all(group.pending); // cold: so too
    };

    /** What this side answers on the run's link (`handlers.graphics`). */
    const answers = {
        /** The APIs this run draws in Rust, said before any is brought. @param {any} asked */
        rust: asked=>{
            rust = asked;
        },
        /** @param {any} data */
        async open(data){
            frames = data.frames ?? 'none';
            if (listedFrom(data.watchBuffers) > 0)
            {
                watchBuffers('graphics worker', listedFrom(data.watchBuffers));
            }
            opened ??= open(data.software === true);
            const { adapter, device } = await opened;
            if (data.capture && capture === null)
            {
                const { to, ...asked } = /** @type {CaptureAsked} */ (data.capture);
                // An instrument of the tools: a run that asks for none does not load it.
                const { createCapture, postPiece } = await import('./capture.js');
                // Another open may have made it meanwhile.
                if (capture === null)
                {
                    capture = createCapture({ ...asked, out: piece=>postPiece(to, piece) });
                    capture.open(frames, device);
                }
            }
            // SwiftShader cannot back the canvas texture without Vulkan.
            if (frames === 'bitmap' && /swiftshader/i.test(
                `${adapter.architecture} ${adapter.description}`))
            {
                frames = 'pixels';
            }
            return adapter;
        },
        /** @param {Parameters<typeof cacheAt>[0]} cache */
        backend(cache){
            const space = cacheAt(cache);
            backendRooms.releaseAll();
            letGoHeld();
            backendCache?.close();
            backendCache = channelSpace(space, space, { pages: runPages });
            noStore = cache.bottle === null;
            recipesGiven = cache.pipelines ?? null;
            pipelinesIn = `pipelines/${cache.bottle}`;
            pipelinesKept = noStore ? null : backendCache.named(pipelinesIn, KEPT);
            beginReady();
        },
        ...controls(own),
        ...screenOn.answers,
        keep(){
            ready?.keep();
        },
        /**
         * Where the page says that it goes for good. Its GPU objects are destroyed then, which
         * some browsers keep past the page otherwise; the rest of the run ends with its threads.
         *
         * @param {number} at  a place of the run's memory (`system/leaving.js`)
         */
        leaving(at){
            deafToLeaving?.();
            deafToLeaving = whenLeaving(/** @type {WebAssembly.Memory} */ (runMemory), at, async()=>{
                screenOn.destroy();
                // One that did not open is none to let go of. cold: once a page.
                const { device } = await (opened ?? NO_DEVICE).catch(()=>NOTHING_OPENED);
                letGoOf(device);
            }, true);
        },
        /** @param {number} id @param {number} at */
        async client(id, at){
            const here = await run;
            if (!here?.link || clients.has(id))
            {
                throw new Error('Cannot open graphics client ' + id);
            }
            const group = family();
            const side = linkSide({ handlers: { graphics: controls(group) }, lost: console.error });
            const link = side.open(here.link(linkMemoryAt(here.memory, at).a, side.handlers));
            const serving = link.serve().catch(e=>console.error(errorText(e)));
            clients.set(id, { link, close: async()=>{
                link.close();
                await serving;
                await link.whenReleased();
                await ended(group);
            } });
            if (lostWith)
            {
                link.tell('display', 'lost', [lostWith.reason, lostWith.message, lostWith.recent]);
            }
        },
        /** @param {number} id */
        async forget(id){
            const client = clients.get(id);
            clients.delete(id);
            await client?.close();
        },
        /** @param {any} data */
        async debug(data){
            // cold: a person asks.
            const unread = rust === false ? undefined : SCRIPTED.find(name=>name in data);
            if (unread)
            {
                throw new Error(`${unread}: read by the renderers in JavaScript alone, and this run`
                    + ' draws in Rust: app.debug.pick(x, y) says which draws painted a pixel');
            }
            if ('dumpFrames' in data)
            {
                liveDump.dumpFrames = Math.max(0, Math.floor(Number(data.dumpFrames) || 0));
            }
            if ('captureFrames' in data)
            {
                capture?.mark(Number(data.captureFrames) || 1);
            }
            if (data.captured === true)
            {
                capture?.finish();
                return { counts: capture?.counts() ?? null };
            }
            if ('bufferLocks' in data)
            {
                liveDump.bufferLocks = String(data.bufferLocks ?? '');
            }
            if ('skipTexture' in data)
            {
                liveDump.skipTexture = String(data.skipTexture ?? '');
            }
            if ('textureStats' in data)
            {
                liveDump.textureStats = String(data.textureStats ?? '');
            }
            if ('snapshot' in data)
            {
                liveDump.snapshot = String(data.snapshot ?? '');
            }
            if ('stageLimit' in data)
            {
                liveDump.stageLimit = Math.floor(Number(data.stageLimit ?? -1));
            }
            if ('dumpDigits' in data)
            {
                switched.digits = Math.min(9,
                    Math.max(1, Math.floor(Number(data.dumpDigits)) || 4));
                setSwitches();
            }
            if ('srgb' in data)
            {
                switched.srgb = data.srgb !== false;
                setSwitches();
            }
            if ('divide' in data)
            {
                if (divide === null)
                {
                    throw new Error('divide: a build for diagnostics alone divides the GPU\'s work,'
                        + ' once its device is open');
                }
                divide(String(data.divide ?? ''));
            }
            if ('skipShader' in data)
            {
                liveDump.skipShader = String(data.skipShader ?? '');
            }
            if ('occlusion' in data)
            {
                liveDump.occlusion = String(data.occlusion ?? '');
            }
            if ('maxDraws' in data)
            {
                const cut = Math.floor(Number(data.maxDraws));
                liveDump.maxDraws = Number.isFinite(cut) && cut >= 0 ? cut : -1;
            }
            if ('shader' in data)
            {
                return liveDump.shaderText?.(String(data.shader)) ?? null;
            }
            if (data.pick)
            {
                if (picker === null)
                {
                    throw new Error('pick: a build for diagnostics alone takes a frame apart'
                        + ' (BOTTLIFY_DIAGNOSTICS=1 npm run build), once its device is open');
                }
                return picker.pick(data.pick.x, data.pick.y);
            }
            if (data.pipelines === true)
            {
                // cold: a page asks.
                return ready ? recode(ready.recipes(), 'deflate-raw', true) : null;
            }
            if (data.devices === true)
            {
                // What each renderer says of itself, plain data, and the digests of the
                // texels OpenGL was handed as read here, to set beside the recording's
                // (`compressedTextures`, `imageDigests`).
                const { compressedDigest, compressedDigests, pixelDigests, imageDigests }
                    = { ...NO_TEXELS, ...inRust.has('opengl') ? inRust.get('opengl') : {} };
                return { devices: [...liveDump.devices]
                    .map(figures=>figures()),
                compressed: `${compressedDigest.count}:${compressedDigest.bytes}:`
                    + compressedDigest.hash.toString(16),
                compressedList: compressedDigests, pixelList: pixelDigests,
                images: imageDigests };
            }
            if ('freeze' in data)
            {
                // With the program paused nothing new is drawn: the last
                // frame is shown again, cut where `maxDraws` says, so a
                // picture that holds still can be taken apart draw by draw.
                clearInterval(frozen);
                frozen = undefined;
                if (data.freeze)
                {
                    frozen = setInterval(()=>liveDump.replayLast?.(liveDump.maxDraws), 150);
                    // The scene texture stays with the device.
                    tellDisplay('dumped', [liveDump.shownDraws?.()?.lines ?? [], -1], 'debug');
                }
            }
            return null;
        },
        /** A root's frames are held to one in flight. @param {number} id */
        near: id=>bounds.get(id)?.near(),
        /**
         * Where the showing thread says the frame it took last, a place of the run's
         * memory; a wait on the bell before goes on with this one.
         *
         * @param {number} at
         */
        showing: at=>{
            const before = shownBy;
            shownBy = openShown(/** @type {WebAssembly.Memory} */ (runMemory), at);
            before?.bell.ring();
            if (sending)
            {
                watchShown();
            }
            else
            {
                send();
            }
        },
        /**
         * The showing thread could not take a picture: from here on the frames go as bytes.
         *
         * @param {string} mode
         */
        frames: mode=>{
            frames = mode;
        },
    };
    if (deps.handlers)
    {
        deps.handlers.graphics = answers;
    }
    run?.then(here=>{
        runMemory = here.memory;
        runPages = here.pages;
        display = here.parent ?? null;
        display?.serve().catch(e=>console.error(`graphics worker: the run's link stopped: ${
            errorText(e)}`)).finally(()=>{
            clearInterval(frozen);
            frozen = undefined;
        });
        // A GPU lost before the run joined is told as it does.
        if (lostWith)
        {
            tellDisplay('lost', [lostWith.reason, lostWith.message, lostWith.recent]);
        }
    }, ()=>{});

    /** Lets go of the bells it waits on: a wait on one holds a node thread alive. */
    const close = ()=>{
        deafToLeaving?.();
        clearInterval(frozen);
        // The device outlives this thread only where a test made it.
        opened?.then(({ backend })=>backend.dispose(), ()=>{});
        newest.forEach(slot=>slot.texture.destroy());
        newest.clear();
        readBack?.buffer.destroy();
        readBack = null;
        // It waits to write its pipelines down, and holds the run's cache by it.
        ready?.close();
        late?.close();
        backendRooms.releaseAll();
        const before = shownBy;
        shownBy = null;
        before?.bell.ring();
    };

    return {
        // Standalone replay calls these in the same thread.
        open: answers.open,
        /** @param {any} data */
        root: data=>takeRoot(data, own),
        close,
        /**
         * Ends this run's part of a thread that lives on: its processes' roots, the device and
         * all that is on it, every wait and place in the run's memory. The next run is served
         * anew (`joinGraphics`), so nothing here is reached from it but the canvas, answered.
         */
        async leave(){
            // cold: as a run ends. The GPU's memory is given back whichever of these never ends.
            await inTime('its processes to go', Promise.all([...clients.keys()].map(id=>
                answers.forget(id))));
            await inTime('its roots to end', ended(own));
            const canvasHere = await inTime('the picture to be shown', screenOn.leave());
            const opening = (opened ?? NO_DEVICE).catch(()=>NOTHING_OPENED);
            const here = await inTime('its GPU device to open', opening);
            try
            {
                close();
                letGoHeld();
                pipelinesKept = null;
                backendCache?.close();
                backendCache = null;
                deaf();
            }
            finally
            {
                here === LATE ? opening.then(({ device })=>letGoOf(device)) : letGoOf(here.device);
                runOver();
            }
            if (canvasHere === LATE)
            {
                throw new Error('the graphics worker\'s canvas did not come back from its run');
            }
            return canvasHere;
        },
        /** A replay must let a deferred user release the batch before writing again. */
        pending(){
            for (const one of receivers.keys())
            {
                const held = one.released();
                if (held)
                {
                    return held;
                }
            }
            return null;
        },
        /** The roots open now, over every way in. */
        roots: ()=>rootsOpen,
        /** The last run's pipelines made and handed over (`readyPipelines`). */
        ready: ()=>ready?.figures() ?? null,
        /** What the backend's scratches hold in the run's cache. */
        scratch: ()=>backendRooms.figures(),
        /**
         * Where the roots are `driven`: plays every batch their rings hold
         * now, and ends the roots whose rings the other side closed.
         * Answers how many records were read.
         */
        take(){
            let read = 0;
            // Attaching a root always awaits the device. Only removals can
            // happen during this synchronous pass, which Map iteration supports.
            for (const one of receivers.keys())
            {
                read += one.take();
                if (one.closed())
                {
                    receivers.get(one)?.();
                }
            }
            return read;
        },
    };
}
