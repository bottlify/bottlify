/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The program's thread's end of the graphics worker (`worker.js`): each
 * Direct3D 7, 8, 9 and 10 root and each OpenGL root made here is a recorded
 * one whose twin the worker plays, over two rings of its own (`ring.js`), and
 * each frame the worker presents comes back as a picture that is copied into
 * a texture of this thread's device and presented as a frame drawn here would
 * be. A frame read back comes on the run's link to the worker (`attachGraphicsWorker`),
 * its bytes read where they lie in the run's memory.
 */

import { createSender, sharedNow } from './channel.js';
import { placeRings } from './ring.js';
import { bufferReaching, mayWait } from '@bottlify/cellar';
import { linkSide } from '../../../system/run-link.js';
import { errorText, toldFailure } from '../../../system/error-text.js';
import { LOW_FRAMES, placeLending } from './lending.js';
import { SHOWN_BYTES, openShown } from './shown.js';
import { apiCode } from '../api-code.js';
import { framePresenter } from './pictures.js';
import { createOrder } from './order.js';
import { createShares } from '../internal/sharing.js';

/**
 * The run's memory as this thread opened it (Cellar's `createMemory` or `openMemory`).
 *
 * @typedef {{ memory: WebAssembly.Memory, identity: import('@bottlify/cellar').Identity,
 *     place: (bytes: number, options?: { name?: string }) => number, give: (at: number) => void,
 *     entryBytes?: number,
 *     hot: number }} RunMemory  `entryBytes`: a frame table's entries over it, 4 or 8
 */

/**
 * The least time between batches of calls no call waits on: a millisecond
 * keeps the played side fed many times a frame, at a fraction of the
 * messages a batch a turn made.
 */
const BATCH_GAP_MS = 1;

/**
 * What each root's worker side keeps in the run's cache, under names of its own, by the kind of
 * names: the texels it holds past a call (`internal/texel-store.js`), or a Direct3D 10 device's
 * resource bytes, held for each resource's life (`d3d10/render.js`). Every one of them holds
 * its scratches there too, a draw's uniforms among them.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const OWNS_NAMES = Object.freeze({ opengl: 'texels', d3d7: 'texels', d3d8: 'texels',
    d3d9: 'texels', d3d10: 'resources' });

/**
 * What of a root's services crosses to its twin: the plain values -- the
 * capabilities and the knobs -- and whether a full-screen gamma ramp reaches
 * the display. What draws, what reads memory and what is told of the
 * program's state are the worker's own.
 *
 * @param {Record<string, any>} services
 */
function plainOf(services){
    /** @type {Record<string, any>} */
    const options = {};
    for (const [key, value] of Object.entries(services))
    {
        if (typeof value === 'function' || key === 'backend' || key === 'gamma')
        {
            continue;
        }
        if (value !== null && typeof value === 'object'
            && Object.values(value).some(member=>typeof member === 'function'))
        {
            continue;
        }
        options[key] = value;
    }
    options.gamma = services.gamma?.applies?.() === true;
    return options;
}

/**
 * @typedef {Object} GraphicsWorkerEnd
 * @property {(api: 'd3d7' | 'd3d8' | 'd3d9' | 'd3d10' | 'opengl', factory: (services: any) => any,
 *     services: any, cache: { join: import('../../cache/module.js').Join,
 *     serve: import('../../cache/module.js').Serve } | null) => any} root
 *     a root the program is given, whose twin the worker plays; `cache`, the run's,
 *     which the worker side keeps what no draw needs in
 * @property {() => import('../figures.js').WorkerSamples} measurements
 *     the live rows of the roots until this connection closes
 * @property {() => { roots: number, frames: number, dropped: number,
 *     waits: Record<string, { count: number, ms: number, maxMs: number }>, behind: number[],
 *     readBack: { sent: number, shared: number, asked: number, unused: number, given: number,
 *     touched: number, near: number }, lent: Record<string, any>, ringWalk: string,
 *     sent: { batches: number, bytes: number, ms: number, made: number, grown: number,
 *         copied: number, spilled: number, inPlace: number, copiedIn: number, parts: number,
 *         waited: number, waitedMs: number, waitedMost: number, waitedLong: number,
 *         waiting: number },
 *     link: { calls: number, promiseCalls: number },
 *     received: Record<string, number>,
 *     occlusion: { counted: number, ms: number, maxMs: number, polls: number, asks: number,
 *         beside: number, sentAfterMs: number, tripMs: number, under: number[], trace: any[] },
 *     calls: string, answers: string,
 *     phases: import('./channel.js').WorkerPhases | null,
 *     latency: import('./channel.js').FrameLatencyState | null,
 *     buffers: import('../../../system/buffers.js').ListedBuffer[] | null,
 *     handoff: { frames: number, waitedMs: number, worstWaitedMs: number, thereMs: number,
 *         worstThereMs: number, showMs: number, worstShowMs: number,
 *         back: { count: number, ms: number, maxMs: number } | null } | null }}
 *     diagnostics  `handoff`: the frames the worker sent here, how long they waited there
 *     for the one before to be shown, their way here, showing them, and the answers' way
 *     back (null before a frame has come with its times); `phases`: where the worker's
 *     thread spent its time on this process's
 *     batches, summed over the roots that have presented or answered a diagnostics ask
 *     (null before any has, or in a build that times nothing); `latency`: each root's bound on the
 *     frames the worker's GPU may still be drawing, with the presents that waited for it
 *     (`held`, `heldMs`), summed over the roots that have said it (null before any has);
 *     `waits`: what the program's thread waited on the worker for, by call;
 *     `readBack`: the bytes the worker wrote into guest memory, sent here to be written or
 *     written in shared memory in place, how often a place there was `asked` for, and how often
 *     one given with the call went `unused`, with the locks `given` with none asked for and of
 *     them those `touched`, and the roots held `near` for it; `lent`: the unlocked bytes lent to
 *     the worker rather than copied, those
 *     taken into the stash first, and the claims that waited; `sent`: the
 *     batches of calls sent to the worker, their bytes (no guest memory: that is lent), the
 *     milliseconds publishing them cost this thread, and the paths their records took
 *     through the ring (built in place, spilled, copied in, as parts, waiting for room);
 *     `calls`: the
 *     methods whose records fill the batches, the heaviest first
 * @property {() => boolean} takeBack
 *     blocks the program let go of and the worker still reads, waited for: whether one came back
 * @property {(deadline?: number) => Promise<void>} answered
 *     settles once every root's played device has answered the diagnostics asked of it so
 *     far, or stopped
 * @property {() => Promise<void>} dispose
 */

/**
 * A lender's waits of one kind added to another's: the longest of the two with its bytes.
 *
 * @typedef {{ count: number, ms: number, msPeak: number, msPeakBytes: number }} Waits
 * @param {Waits | undefined} sum @param {Waits} one @returns {Waits}
 */
const withWaits = (sum, one)=>(sum === undefined ? one
    : { ...(one.msPeak > sum.msPeak ? one : sum), count: sum.count + one.count,
        ms: sum.ms + one.ms });

/**
 * What every root's lender lent, summed, and the bytes the roots lent.
 *
 * @param {{ lender: import('./lending.js').Lender | null,
 *     lentBy: () => Record<string, number> }[]} senders
 * @returns {Record<string, any>}
 */
export const lentOf = senders=>{
    /** @type {Record<string, any>} */
    const sum = { lentBytes: 0 };
    for (const sender of senders)
    {
        const { waitedFor = null, longWaits = null, ...counts }
            = sender.lender?.diagnostics() ?? {};
        for (const [key, value] of Object.entries(counts))
        {
            sum[key] = (sum[key] ?? 0) + value;
        }
        if (waitedFor !== null)
        {
            sum.waitedFor = { read: withWaits(sum.waitedFor?.read, waitedFor.read),
                room: withWaits(sum.waitedFor?.room, waitedFor.room) };
        }
        if (typeof longWaits === 'object' && longWaits !== null)
        {
            sum.longWaits ??= { overMs: longWaits.overMs, long: 0, longest: [] };
            sum.longWaits.long += longWaits.long;
            sum.longWaits.longest.push(...longWaits.longest);
        }
        for (const bytes of Object.values(sender.lentBy()))
        {
            sum.lentBytes += bytes;
        }
    }
    return sum;
};

/**
 * Every root's fences by why, the longest time first, as one line: a report drops a deeper
 * structure.
 *
 * @param {{ fencedFor?: () => Record<string, import('./channel.js').FencedFor> }[]} senders
 */
export const fencedLine = senders=>{
    /** @type {Map<string, import('./channel.js').FencedFor>} */
    const sum = new Map();
    for (const [why, one] of senders.flatMap(sender=>Object.entries(sender.fencedFor?.() ?? {})))
    {
        const all = sum.get(why) ?? { fences: 0, ms: 0, mostMs: -1, bytes: 0, kind: '' };
        const longer = one.mostMs > all.mostMs ? one : all;
        sum.set(why, { fences: all.fences + one.fences, ms: all.ms + one.ms,
            mostMs: longer.mostMs, bytes: longer.bytes, kind: longer.kind });
    }
    return [...sum].sort(([, a], [, b])=>b.ms - a.ms).map(([why, one])=>
        `${why} ${one.fences} (${one.ms.toFixed(1)} ms, at most ${one.mostMs.toFixed(1)}`
            + ` for ${one.bytes} bytes${one.kind && ` of ${one.kind}`})`).join('; ') || 'none';
};

/**
 * The worker's phase totals summed over every root that has reported them.
 *
 * @param {{ phases: () => import('./channel.js').WorkerPhases | null }[]} senders
 * @returns {import('./channel.js').WorkerPhases | null}
 */
const phasesOf = senders=>{
    /** @type {import('./channel.js').WorkerPhases | null} */
    let sum = null;
    for (const sender of senders)
    {
        const phases = sender.phases();
        if (phases === null)
        {
            continue;
        }
        sum ??= { 'batch-read': { count: 0, ms: 0, selfMs: 0 },
            'batch-sweep': { count: 0, ms: 0 } };
        sum['batch-read'].count += phases['batch-read'].count;
        sum['batch-read'].ms += phases['batch-read'].ms;
        sum['batch-read'].selfMs += phases['batch-read'].selfMs;
        sum['batch-sweep'].count += phases['batch-sweep'].count;
        sum['batch-sweep'].ms += phases['batch-sweep'].ms;
    }
    return sum;
};

/**
 * Every root's GPU bound, as each said it last: its frames and the presents
 * it held summed, the most frames any was behind, and the bound they were
 * held to. Null before any root has said one.
 *
 * @param {{ latency: () => import('./channel.js').FrameLatencyState | null }[]} senders
 * @returns {import('./channel.js').FrameLatencyState | null}
 */
const latencyOf = senders=>{
    /** @type {import('./channel.js').FrameLatencyState | null} */
    let sum = null;
    for (const sender of senders)
    {
        const one = sender.latency();
        if (one === null)
        {
            continue;
        }
        sum = sum === null ? { ...one } : {
            limit: Math.max(sum.limit, one.limit),
            counting: sum.counting || one.counting,
            inFlight: Math.max(sum.inFlight, one.inFlight),
            peak: Math.max(sum.peak, one.peak),
            frames: sum.frames + one.frames,
            held: sum.held + one.held,
            heldMs: sum.heldMs + one.heldMs,
            waiting: sum.waiting + one.waiting,
            timed: (sum.timed ?? 0) + (one.timed ?? 0),
            toQueueMs: (sum.toQueueMs ?? 0) + (one.toQueueMs ?? 0),
            gpuMs: (sum.gpuMs ?? 0) + (one.gpuMs ?? 0),
        };
    }
    return sum;
};

/**
 * The shape of the run's link to its graphics worker: a frame told is some sixty bytes and
 * the rest is rarer still, so its rings are small and nothing is lent through its stash.
 */
const WORKER_LINK_SHAPE = Object.freeze({ capacity: 64 << 10, stash: 4 << 10 });

/**
 * This thread's side of the run's link to its graphics worker, and what it answers there,
 * filled by the connections on this thread (`join`). `said`: where what is lost on it goes, the
 * console until the run has a journal; `over` once the run ends, whose link's end is no loss.
 *
 * @typedef {{ link: import('@bottlify/cellar').Link,
 *     listen?: (listener: Connection) => () => void,
 *     handlers: Record<string, Record<string, (...args: any[]) => unknown>>,
 *     said?: (detail: string) => void, over?: boolean }} WorkerLink
 */

/**
 * Attach the graphics worker and serve the link for its commands and frames.
 *
 * @param {import('../../../system/run-link.js').PlacingRun & { attach: (worker: any,
 *     options: any) => Promise<{ link: import('@bottlify/cellar').Link }> }} run
 * @param {any} worker @param {(text: string) => void} [said]
 * @param {number} [timeoutMs]
 * @returns {Promise<WorkerLink>}
 */
export async function attachGraphicsWorker(run, worker, said = console.error, timeoutMs = 10000){
    /** @type {WorkerLink['handlers']} */
    const handlers = {};
    const attached = /** @type {WorkerLink} */ ({ handlers, said });
    /** @param {string} detail */
    const lost = detail=>attached.said?.(detail);
    const side = linkSide({ handlers, lost });
    const link = side.open((await run.attach(worker, { link: WORKER_LINK_SHAPE, timeoutMs,
        handlers: side.handlers, calls: { onTellFailure: (/** @type {unknown} */ e,
            /** @type {string} */ target, /** @type {string} */ method)=>lost(toldFailure(e,
            target, method)) } })).link);
    attached.link = link;
    link.serve().then(()=>{
        if (!attached.over)
        {
            lost('the graphics worker\'s link ended while the run goes on: nothing it draws or'
                + ' shows is seen from here on');
        }
    }, e=>lost(`the graphics worker's link stopped: ${errorText(e)}`));
    return attached;
}

/**
 * The cache's index and each owner's channel live in the run. The views
 * may have been made before the last growth, so send only their places.
 *
 * @param {import('../../cache/module.js').Joined} joined
 * @param {NonNullable<ReturnType<import('../../cache/module.js').Serve>>} served
 */
function cachePlace(joined, { channel, prefix }){
    return { root: joined.shared.root, at: channel.byteOffset, length: channel.byteLength, prefix };
}

/**
 * The worker's scratches switched before a process can draw, a client's own too.
 *
 * @param {WorkerLink} worker
 * @param {{ join: import('../../cache/module.js').Join,
 *     serve: import('../../cache/module.js').Serve, persist?: () => void }} cache
 *     `persist`: what is kept is written out soon
 * @param {string | null} bottle  whose pipelines are kept there, null where there is no disk
 */
export async function lendBackend(worker, cache, bottle){
    const served = cache.serve('scratch');
    const joined = served && cache.join();
    if (!served || !joined)
    {
        return null;
    }
    // What the worker kept for the next run is on the disk soon, however this one ends.
    worker.handlers.cache = { kept: ()=>cache.persist?.() };
    // cold: once a run.
    await worker.link.call('graphics', 'backend', [{ ...cachePlace(joined, served), bottle }]);
    return { prefix: served.prefix };
}

/** @typedef {import('./shown.js').Shown} Shown */
/**
 * @typedef {Object} Connection
 * @property {() => boolean} drew   whether a root of its plays on the worker
 * @property {(data: any, timing?: ReturnType<Shown['timing']>) => void} frame
 * @property {(reason?: string, message?: string, recent?: string[]) => void} lost  the device
 * @property {(message: string, seen: number) => void} refused  GPU rejected a frame
 * @property {(message: string) => void} unshown  a frame the worker made is not shown
 * @property {(message: string) => void} unloaded  another draws than the run asked for
 * @property {(message: string) => void} late  the GPU has owed an answer for long
 */

/**
 * The connections onto each graphics worker. Every process the run starts on
 * this thread connects to the one worker, and the worker keeps one picture
 * for all of them: so each frame is shown once, by one connection, and the
 * worker told once that it was, or the next would be sent twice over and a
 * transferred picture copied after it was given back.
 *
 * @type {WeakMap<object, { connections: Connection[], listener: (event: { data: any }) => void,
 *     link: WorkerLink }>}
 */
const onWorker = new WeakMap();

/** The roots made on this thread, over every connection: the number each is named by. */
let rootsMade = 0;

/**
 * Who shows a frame: the newest connection that draws there -- a child that
 * draws beside its parent is the one on top -- or the newest of all.
 *
 * @param {Connection[]} connections
 */
const showing = connections=>{
    for (let at = connections.length - 1; at >= 0; at--)
    {
        if (connections[at].drew())
        {
            return connections[at];
        }
    }
    return connections.at(-1);
};

/**
 * Where this thread says which frame of a sender it took (`shown.js`), a place
 * of the run's memory handed to the sender once on its link. Held for this thread's life:
 * the sender may read it until it is told another.
 *
 * @param {RunMemory} run
 * @param {WorkerLink} link
 */
const shownFor = (run, link)=>{
    const at = run.place(SHOWN_BYTES, { name: 'shown' });
    const shown = openShown(run.memory, at, true);
    link.link.tell('graphics', 'showing', [at]);
    return shown;
};

/**
 * What the graphics worker tells of its frames on the run's link (`worker.js`'s
 * `display`), handed to `frame` as a frame posted is: one object of each kind, filled anew
 * for each frame, and its bytes a view of the run's memory made again only where they
 * moved.
 *
 * @param {RunMemory} run @param {(data: any) => void} frame
 */
export const toldFrames = (run, frame)=>{
    const back = { count: 0, ms: 0, maxMs: 0, early: 0 };
    /** @type {{ frameIndex: number, source: number | undefined }} */
    const counted = { frameIndex: 0, source: undefined };
    /** @type {{ pixels: Uint8Array, bytesPerRow: number, width: number, height: number,
     *     frameIndex: number, format: string, dropped: number, source: number | undefined,
     *     serial: number, sentAt: number, waitedMs: number, at: number,
     *     back: typeof back }} */
    const readBack = { pixels: new Uint8Array(0), bytesPerRow: 0, width: 0, height: 0,
        frameIndex: 0, format: '', dropped: 0, source: undefined, serial: 0, sentAt: 0,
        waitedMs: 0, at: 0, back };
    return {
        /** @param {string} name */
        format: name=>{
            readBack.format = name;
        },
        /**
         * @param {number} frameIndex @param {number} source @param {number} at
         * @param {number} bytesPerRow @param {number} width @param {number} height
         * @param {number} dropped @param {number} serial @param {number} sentAt
         * @param {number} waitedMs @param {number} backCount @param {number} backMs
         * @param {number} backMaxMs @param {number} backEarly
         * @param {number} presentedAt  by the program, on the clock the threads share
         */
        frame: (frameIndex, source, at, bytesPerRow, width, height, dropped, serial, sentAt,
            waitedMs, backCount, backMs, backMaxMs, backEarly, presentedAt)=>
        {
            if (at < 0)
            {
                counted.frameIndex = frameIndex;
                counted.source = source < 0 ? undefined : source;
                frame(counted);
                return;
            }
            const length = bytesPerRow * height;
            const { pixels } = readBack;
            // A view is right for good: a growth leaves the bytes it shows where they are.
            if (pixels.byteOffset !== at || pixels.length !== length)
            {
                readBack.pixels = new Uint8Array(bufferReaching(run.memory, at + length), at,
                    length);
            }
            readBack.bytesPerRow = bytesPerRow;
            readBack.width = width;
            readBack.height = height;
            readBack.frameIndex = frameIndex;
            readBack.dropped = dropped;
            readBack.source = source < 0 ? undefined : source;
            readBack.serial = serial;
            readBack.sentAt = sentAt;
            readBack.waitedMs = waitedMs;
            readBack.at = presentedAt;
            back.count = backCount;
            back.ms = backMs;
            back.maxMs = backMaxMs;
            back.early = backEarly;
            frame(readBack);
        },
    };
};

/**
 * @param {{ addEventListener: (type: 'message', listener: (event: { data: any }) => void) => void,
 *     removeEventListener: (type: 'message', listener: (event: { data: any }) => void) => void }}
 *     worker
 * @param {Connection} connection @param {RunMemory} run
 * @param {WorkerLink} link  the run's link to the worker
 * @returns {() => void}  leaves
 */
function join(worker, connection, run, link){
    let shared = onWorker.get(worker);
    if (!shared)
    {
        /** @type {Connection[]} */
        const connections = [];
        const shown = shownFor(run, link);
        /** @param {any} data */
        const frame = data=>{
            // The timing and any pixels belong to this serial until show.
            try
            {
                showing(connections)?.frame(data, data.bitmap ? shown.timing(data.serial) : data);
            }
            finally
            {
                if (typeof data.serial === 'number')
                {
                    shown.show(data.serial, sharedNow());
                }
            }
        };
        link.handlers.display = {
            ...toldFrames(run, frame),
            /** @param {string} reason @param {string} message @param {string[]} recent */
            lost: (reason, message, recent)=>{
                for (const each of [...connections])
                {
                    each.lost(reason, message, recent);
                }
            },
            /** @param {string} message */
            unshown: message=>showing(connections)?.unshown(message),
            /** @param {string} message */
            unloaded: message=>showing(connections)?.unloaded(message),
            /** @param {string} message */
            late: message=>showing(connections)?.late(message),
            // One GPU, told once, by whichever connection shows it.
            /** @param {string} message @param {number} seen */
            refused: (message, seen)=>showing(connections)?.refused(message, seen),
        };
        /** @param {{ data: any }} event */
        const listener = ({ data })=>{
            switch (data?.type)
            {
                case 'frame':
                    frame(data);
                    break;
                case 'lost':
                    for (const each of [...connections])
                    {
                        each.lost(data.reason, data.message, data.recent);
                    }
                    break;
                case 'unshown':
                    showing(connections)?.unshown(data.message);
                    break;
                case 'late':
                    showing(connections)?.late(data.message);
                    break;
                case 'refused':
                    // One GPU, told once, by whichever connection shows it.
                    showing(connections)?.refused(data.message, data.seen);
                    break;

                default:
                    break;
            }
        };
        shared = { connections, listener, link };
        onWorker.set(worker, shared);
        worker.addEventListener('message', listener);
    }
    const { connections, listener, link: served } = shared;
    connections.push(connection);
    return ()=>{
        const at = connections.indexOf(connection);
        if (at < 0)
        {
            return;
        }
        connections.splice(at, 1);
        if (connections.length === 0)
        {
            worker.removeEventListener('message', listener);
            delete served.handlers.display;
            onWorker.delete(worker);
        }
    };
}

/**
 * @param {Object} options
 * @param {{ addEventListener: (type: 'message', listener: (event: { data: any }) => void) => void,
 *     removeEventListener: (type: 'message', listener: (event: { data: any }) => void) => void }}
 *     options.worker  a graphics worker that has answered `open`
 * @param {WorkerLink} options.link  the run's link or a process's own link to the worker
 * @param {any} [options.device]  this thread's GPU device, which a frame is copied onto
 * @param {(frame: { surface: any, frameIndex: number, source?: number }) => void}
 *     [options.presentTo]  where a frame goes, as the backend of this thread hands its
 *     own on, with the process that drew it where the worker was told
 * @param {import('./pictures.js').UploadLayer} [options.uploadLayer]
 *     writes a named picture into its retained layer
 * @param {() => void} [options.framePlayed]  where this thread shows no frames (no
 *     `presentTo`): told each time the worker has played one of its presents, where
 *     its frame ends for the journal
 * @param {4 | 8} [options.pointerSize]  the process's, which its roots' twins read its
 *     memory at
 * @param {number} [options.source]  the process this connection's roots draw for: its
 *     frames say so, for the screen composed of every process's picture
 * @param {import('../../../system/port.js').Port} [options.guest]
 *     the program's memory, where the worker wrote for a call the program waited on:
 *     pixels read back
 * @param {() => number} [options.framesAt]  where the frame table lies in that RAM's
 *     buffer, -1 where there is none: a lend goes where it puts the range
 * @param {() => number} [options.frameCount]  how many frames it has
 * @param {() => number} [options.ramStart]  how far past where it counts from the RAM begins
 * @param {() => Uint8Array | null} [options.sharedMemory]  the guest's RAM over a
 *     SharedArrayBuffer, which the worker then writes such pixels into itself; asked
 *     when a root is made, once the machine has memory
 * @param {() => boolean} [options.ramInRun]  whether that RAM lies in the run's memory, as
 *     a process in a space has it: a lending lends only from the memory it lies in, so a
 *     RAM that is a memory of its own is never lent and its roots are refused
 * @param {RunMemory} options.run  the run's memory (`runMemoryOf`): every root's rings and
 *     where the sender learns its frames were shown (`shown.js`) are placed there; where
 *     the RAM lies in it, as a process in a space has it, a Direct3D 8 or 9 or an OpenGL
 *     root lends from it, its lending placed there too (`lending.js`)
 * @param {{ reads: (read: () => unknown) => () => void }} [options.arrivals]  where what
 *     reads a root's answers is called at every turn of the run loop; what it answers ends that
 * @param {(listener: () => void) => void} [options.memoryGrown]  told each time the
 *     guest's memory grows (the memory layer's `onGrow`): a root that lends from it is
 *     told where it lies now, ahead of any batch that may lend from what it gained
 * @param {import('./read-back.js').OpenWrite} [options.openWrite]
 * @param {(address: number, length: number) => void} [options.adoptMemory]
 *     told where the worker wrote the shared RAM, which this thread takes as its own write
 * @param {import('./fence.js').PageHold['hold']} [options.holdPages]  the memory layer's
 *     hold of whole pages from the program's writes: a root lends what its calls read where
 *     it lies through it
 * @param {import('./given-locks.js').Touches} [options.touches]  the memory layer's word of a
 *     range's first touch, for a lock of a target given before its pixels are there
 * @param {import('./read-back.js').Outside} [options.outsideFrames]  the memory layer's: every
 *     wait of this thread for the worker is made through it
 * @param {import('./read-back.js').KeepFrames} [options.keepFrames]  and its frames kept for the
 *     worker to read through such a wait
 * @param {number} [options.ringBytes]  a root's ring of calls (`CALLS_BYTES`), for a gate that
 *     has its writer wait often
 * @param {number} [options.maxFrameLatency]  the frames a root's presents may leave the
 *     worker's GPU drawing (`graphics.maxFrameLatency`); absent, Direct3D's three, 0 no bound
 * @param {boolean} [options.countsInGuest]  false: a lent root's occlusion counts come as
 *     answers, stored by this thread, rather than from the worker as each is known
 * @param {(api: string, detail: string, severity?: 'loss') => void} [options.divergence]
 * @param {() => void} [options.lost]    the worker's GPU went away
 * @param {(message: string) => void} [options.failed]  a root's calls could not be played
 * @returns {GraphicsWorkerEnd}
 */
export function connectGraphicsWorker(options){
    const { worker, link, device, presentTo, framePlayed, guest, sharedMemory, framesAt, frameCount,
        ramStart, ramInRun, run, memoryGrown, adoptMemory, openWrite, holdPages, outsideFrames,
        touches, keepFrames, ringBytes, divergence, lost, arrivals,
        failed, source, maxFrameLatency, pointerSize = 4, countsInGuest = true } = options;
    /**
     * A root's lending placed in the run's memory; null, said, where it has no room: the
     * root is then refused.
     *
     * @param {RunMemory} into
     */
    const lendingIn = into=>{
        try
        {
            return placeLending(into);
        }
        catch (e){
            if (!(e instanceof RangeError))
            {
                throw e;
            }
            divergence?.('graphics', `${e.message}: nothing is lent, and the root is refused`);
            return null;
        }
    };
    /** Whether this thread may wait on the worker, which a lend's claim may have to. */
    let mayBlock = /** @type {boolean | null} */ (null);
    /** Whether a RAM outside the run's memory was said refused: once a connection. */
    let saidApart = false;
    /**
     * Whether the RAM lies where a lending placed in the run's memory reads it: a place
     * the frame table gives is one of the memory the RAM is in, and a lend of another
     * memory's place reads the run's bytes there. Said once where it does not.
     */
    const lendable = ()=>{
        if (ramInRun?.() === true)
        {
            return true;
        }
        if (!saidApart)
        {
            saidApart = true;
            divergence?.('graphics', 'the program\'s RAM is a memory of its own, not the run\'s:'
                + ' nothing of it is lent, and a root in the graphics worker is refused', 'loss');
        }
        return false;
    };
    /** The roots made, numbered as the worker is told of them. */
    let roots = 0;
    /** What its roots share, and the order of their calls once they do. */
    const order = createOrder();
    const shares = createShares(order.keep);
    /** @type {ReturnType<typeof createSender>[]} */
    const senders = [];
    const readBack = { sent: 0, shared: 0, asked: 0, unused: 0, given: 0, touched: 0, near: 0 };
    /**
     * The roots the program let go of whose played side is still catching up, each with its
     * end. One the program has makes 19 MB of the run's memory its own (`placeRings`,
     * `placeLending`), so it ends as it is let go of, not with the process.
     *
     * @type {Map<ReturnType<typeof createSender>, Promise<void>>}
     */
    const ending = new Map();
    /** Ends the reading of each root's answers by turns. @type {WeakMap<object, () => void>} */
    const unheard = new WeakMap();
    /** The walks of Direct3D 8's and 9's rings, and each root's rooms of them.
     * @typedef {ReturnType<typeof import('./ring-walk.js').ringWalks>} RingWalks */
    /** @type {RingWalks | null} */
    let walks = null;
    /** @type {Map<object, ReturnType<RingWalks['root']>>} */
    const walked = new Map();
    /** @param {ReturnType<typeof createSender>} sender */
    const finish = async sender=>{
        // cold: once a root, as it ends.
        await sender.finish();
        walked.get(sender)?.close();
        // cold: once a root, as it ends.
        walked.delete(sender);
    };
    /** @param {ReturnType<typeof createSender>} sender */
    const end = async sender=>{
        // Not inside the call that let it go, whose record is not written yet.
        await Promise.resolve();
        // Its rings are given back as it ends.
        unheard.get(sender)?.();
        await finish(sender);
        ending.delete(sender);
        lentTo.delete(sender);
        // The last let go of stays in the reports: often the program's only one.
        const before = senders.findIndex(one=>one !== sender && one.ended());
        if (before >= 0)
        {
            senders.splice(before, 1);
        }
    };
    /**
     * The roots that lend, told of each growth.
     *
     * @type {Set<ReturnType<typeof createSender>>}
     */
    const lentTo = new Set();
    memoryGrown?.(()=>{
        const now = sharedMemory?.() ?? null;
        if (now === null)
        {
            return;
        }
        for (const sender of lentTo)
        {
            if (!sender.closed())
            {
                // A lending root's RAM lies in the run's memory (`lendable`).
                sender.grew(now.byteOffset, now.byteLength);
            }
        }
    });

    const presentation = framePresenter(device, presentTo, ()=>{
        link.link.tell('graphics', 'frames', ['pixels']);
    }, options.uploadLayer);

    /** Frames the worker presented and replaced before they were sent. */
    let dropped = 0;
    /**
     * The way of the frames the worker sent: how long each waited there,
     * once presented, for the one before it to be shown (`waited`), its
     * way here (`there`), taking it onto this thread's device and the
     * presenter (`show`), and, as the worker timed it, the answer's way
     * back (`back`). The worker sends one at a time, so these bound the
     * frames shown a second whatever it draws: a frame is dropped there
     * when a newer one comes before the answer.
     */
    const handoff = { frames: 0, waitedMs: 0, worstWaitedMs: 0, thereMs: 0, worstThereMs: 0,
        showMs: 0, worstShowMs: 0 };
    // A second process can receive the next frame on the same display.
    // This connection's diagnostics end at the last frame it showed.
    let backCount = -1;
    let backMs = 0;
    let backMax = 0;
    /** @type {number | undefined} */
    let early;
    /** @param {any} data @param {number} arrived @param {number} took */
    const handed = (data, arrived, took)=>{
        const waited = Math.max(0, Number(data.waitedMs) || 0);
        const there = Math.max(0, arrived - data.sentAt);
        handoff.frames++;
        handoff.waitedMs += waited;
        handoff.worstWaitedMs = Math.max(handoff.worstWaitedMs, waited);
        handoff.thereMs += there;
        handoff.worstThereMs = Math.max(handoff.worstThereMs, there);
        handoff.showMs += took;
        handoff.worstShowMs = Math.max(handoff.worstShowMs, took);
        if (data.back)
        {
            backCount = data.back.count;
            backMs = data.back.ms;
            backMax = data.back.maxMs;
            early = data.back.early;
        }
    };
    /** @param {number} ms */
    const rounded = ms=>Math.round(ms * 100) / 100;

    /** @type {Connection} */
    const connection = {
        drew: ()=>roots > 0,
        frame: (data, timing = data)=>{
            const arrived = sharedNow();
            dropped = data.dropped ?? dropped;
            presentation.present(data);
            if (typeof timing?.sentAt === 'number')
            {
                handed(timing, arrived, sharedNow() - arrived);
            }
        },
        // Said with WebGPU's reason and message: a device lost is every frame
        // after it lost, and why is the whole question.
        lost: (reason, message, recent)=>{
            divergence?.('graphics', `the GPU device was lost (${reason ?? 'unknown'})`
                + (message ? `: ${message}` : '')
                + (recent?.length ? `; last made: ${recent.join('; ')}` : ''), 'loss');
            lost?.();
        },
        unshown: message=>divergence?.('graphics', message, 'loss'),
        unloaded: message=>divergence?.('graphics', message, 'loss'),
        late: message=>divergence?.('graphics', message),
        refused: (message, seen)=>divergence?.('graphics', `the GPU refused a frame: ${message}`
            + (seen > 1 ? ` (x${seen})` : ''), 'loss'),
    };
    const leave = link.listen ? link.listen(connection) : join(worker, connection, run, link);

    return {
        /**
         * @param {string} api @param {any} factory @param {any} services
         * @param {{ join: import('../../cache/module.js').Join,
         *     serve: import('../../cache/module.js').Serve } | null} cache  the run's cache,
         *     which the worker side of a root keeps its texels (OpenGL's idle levels,
         *     Direct3D 7 to 9's uploads waiting for their frame), its resources' bytes
         *     (Direct3D 10) and its scratches in, names of its own (`OWNS_NAMES`); null where
         *     there is none, said and never left out: with none a root holds no room, and
         *     loses every frame that draws
         */
        root(api, factory, services, cache){
            // Numbered across every connection on this thread's worker, as
            // what it shares is named by it.
            const id = ++rootsMade;
            roots++;
            // Joined to the run's cache, its one memory handed on by message. The
            // root is the owner of its names, let go of when it goes.
            const served = cache?.serve(OWNS_NAMES[api]) ?? null;
            const joined = served === null ? null : cache?.join() ?? null;
            const memory = sharedMemory?.() ?? null;
            const table = framesAt?.() ?? -1;
            const tableShape = { frames: table, frameCount: frameCount?.() ?? LOW_FRAMES,
                base: ramStart?.() ?? 0,
                entryBytes: run.entryBytes };
            // What a Direct3D 8 or 9 unlock or an OpenGL read lets the worker read, lent
            // where it lies, placed in the run's memory beside the RAM it lends from.
            const lending = memory && table >= 0 && holdPages && lendable()
                && (mayBlock ??= mayWait()) ? lendingIn(run) : null;
            // The worker returns the rings and permission word as the root ends there.
            const { places, ...rings } = placeRings(run,
                { calls: ringBytes, write: !!lending && !!openWrite });
            const plain = { ...plainOf(services), pointerSize };
            const sharing = shares.of(id);
            const root = { id, api, options: plain, places, source, frameLatency: maxFrameLatency };
            // Nothing drawn or sent yet, it may still ask for GLSL: who draws OpenGL hangs on it.
            /** @type {import('./apis.js').GlslSeen} */
            const asked = { shaders: false, left: null };
            const about = { lending: lending && { at: lending.at, slots: lending.slots,
                stash: lending.stash, watch: lending.watch, ...tableShape },
            cache: joined && served ? cachePlace(joined, served) : null };
            /** @param {{ at: number, length: number } | null} grown  the memory since */
            const tell = grown=>link.link.tell('graphics', 'root', [Object.assign(about, root, {
                options: api === 'opengl' ? Object.assign(plain, asked) : plain,
                memory: lending && memory ? grown
                    ?? { at: memory.byteOffset, length: memory.byteLength } : null })]);
            if (api !== 'opengl')
            {
                tell(null);
            }
            let near = false;
            const sender = createSender({
                rings,
                run,
                order,
                on: {
                    ...openWrite ? { openWrite } : {},
                    shared: bytes=>{ readBack.shared += bytes; },
                    placeAsked: ()=>{ readBack.asked++; },
                    placeUnused: ()=>{ readBack.unused++; },
                    lockGiven: ()=>{
                        // What its locks held the program to, its presents do; where the run
                        // names a bound, that one.
                        if (!near && maxFrameLatency === undefined)
                        {
                            near = true;
                            readBack.near++;
                            sender.near();
                            link.link.tell('graphics', 'near', [id]);
                        }
                        readBack.given++;
                    },
                    lockTouched: ()=>{ readBack.touched++; },
                    wrote: (address, bytes)=>{
                        readBack.sent += bytes.length;
                        guest?.setBytes(address, bytes);
                    },
                    adopted: (address, length)=>{
                        readBack.shared += length;
                        adoptMemory?.(address, length);
                    },
                    // Where this thread shows none of its frames (a process in
                    // a worker of its own), a frame ends where it was played.
                    presented: ()=>{
                        if (!presentTo)
                        {
                            framePlayed?.();
                        }
                    },
                    divergence, lost, failed,
                },
                gapMs: BATCH_GAP_MS,
                opens: api === 'opengl' ? tell : null,
                outside: outsideFrames,
                keepFrames,
                lending: lending
                    ? { lending, identity: run.identity, ...tableShape,
                        ramAt: /** @type {Uint8Array} */ (memory).byteOffset }
                    : null,
            });
            if (lending)
            {
                lentTo.add(sender);
            }
            senders.push(sender);
            if (arrivals)
            {
                unheard.set(sender, arrivals.reads(sender.listen));
            }
            // Where the walk of a Direct3D 8 or 9 ring works, for as long as the root records.
            const rooms = lending && (api === 'd3d8' || api === 'd3d9')
                ? (walks ??= apiCode.get('direct3d').ringWalks(run)).root() : null;
            rooms && walked.set(sender, rooms);
            const letGo = ()=>void ending.set(sender, end(sender));
            switch (api)
            {
                case 'opengl':
                    return apiCode.get('opengl').recordedOpengl(factory, { ...services,
                        keepsVertices: ()=>{
                            sender.opened();
                            return services.keepsVertices?.(asked) ?? true;
                        },
                        shadersAsked: ()=>{
                            if (asked.shaders || sender.told())
                            {
                                return null;
                            }
                            asked.shaders = true;
                            // Before the program goes on, as a library's is (`bring`).
                            return link.link.call('graphics', 'bring', ['opengl', asked]);
                        },
                        leftUndrawn: what=>{
                            if (!sender.told())
                            {
                                asked.left ??= what;
                            }
                            return services.keepsVertices?.(asked) ?? true;
                        } }, sender,
                    lending ? holdPages : undefined);
                case 'd3d7':
                    return apiCode.get('direct3d').recordedDirect3D7(services.ddraw,
                        { ...services, gone: letGo,
                            holdPages: lending ? holdPages : undefined }, sender);
                case 'd3d10':
                    return apiCode.get('direct3d10').recordedDirect3D10(factory,
                        { ...services, sharing, holdPages: lending ? holdPages : undefined },
                        sender);
                default:
                    // Where the worker shares the guest's memory it writes the
                    // occlusion counts into the query blocks itself.
                    return apiCode.get('direct3d').recordedDirect3D(factory,
                        { ...services,
                            ...api === 'd3d9' ? { sharing } : {},
                            gone: letGo,
                            walkRoom: rooms?.room,
                            countsInGuest: Boolean(lending) && countsInGuest,
                            touches: lending ? touches : undefined,
                            holdPages: lending ? holdPages : undefined }, sender);
            }
        },
        takeBack: ()=>senders.map(sender=>sender.takeBack()).includes(true),
        /** @param {number} [deadline] */
        answered: deadline=>Promise.all(senders.map(sender=>sender.answered(deadline)))
            .then(()=>{}),
        measurements: ()=>senders,
        diagnostics: ()=>{
            /** @type {Record<string, { count: number, ms: number, maxMs: number, queuedMs: number,
             *     heldMs: number, backMs: number }>} */
            const waits = {};
            for (const sender of senders)
            {
                for (const [name, held] of Object.entries(sender.waits()))
                {
                    const sum = waits[name] ??= { count: 0, ms: 0, maxMs: 0, queuedMs: 0, heldMs: 0,
                        backMs: 0 };
                    sum.count += held.count;
                    sum.ms += held.ms;
                    sum.maxMs = Math.max(sum.maxMs, held.maxMs);
                    sum.queuedMs += held.queuedMs ?? 0;
                    sum.heldMs += held.heldMs ?? 0;
                    sum.backMs += held.backMs ?? 0;
                }
            }
            const { calls, promiseCalls } = link.link.figures();
            return { roots, frames: presentation.frames(), dropped, waits,
                ringWalk: walks?.told() ?? 'none: no Direct3D 8 or 9 root has lent its memory',
                link: { calls, promiseCalls },
                handoff: handoff.frames === 0 ? null : {
                    frames: handoff.frames,
                    waitedMs: rounded(handoff.waitedMs),
                    worstWaitedMs: rounded(handoff.worstWaitedMs),
                    thereMs: rounded(handoff.thereMs),
                    worstThereMs: rounded(handoff.worstThereMs),
                    showMs: rounded(handoff.showMs),
                    worstShowMs: rounded(handoff.worstShowMs),
                    back: backCount < 0 ? null : { count: backCount, ms: backMs, maxMs: backMax,
                        ...early === undefined ? {} : { early } },
                },
                behind: senders.map(sender=>sender.behind()), readBack: { ...readBack },
                phases: phasesOf(senders),
                latency: latencyOf(senders),
                // One device serves the worker's roots: the first that said.
                gpuMemory: senders.map(sender=>sender.gpuMemory()).find(held=>held) ?? null,
                // The same device's bytes as the root that presented last heard them: read, not
                // asked for.
                deviceBytes: senders.map(sender=>sender.deviceBytes()).reduce((last, one)=>
                    (one !== null && (last === null || one.at > last.at) ? one : last), null),
                // What it took of DXT blocks, as the first root that said.
                blockCompression: senders.map(sender=>sender.blockCompression())
                    .find(took=>took) ?? null,
                // The worker's buffers, one thread's: the first root that listed them.
                buffers: senders.map(sender=>sender.buffers()).find(listed=>listed) ?? null,
                answers: senders.map(sender=>sender.answers()).join(' '),
                occlusion: senders.reduce((sum, sender)=>{
                    const one = sender.occlusion();
                    return { counted: sum.counted + one.counted, ms: sum.ms + one.ms,
                        maxMs: Math.max(sum.maxMs, one.maxMs), polls: sum.polls + one.polls,
                        asks: sum.asks + one.asks, beside: sum.beside + one.beside,
                        sentAfterMs: sum.sentAfterMs + one.sentAfterMs,
                        tripMs: sum.tripMs + one.tripMs, trace: [...sum.trace, ...one.trace],
                        under: one.under.map((count, index)=>count + (sum.under[index] ?? 0)),
                        abandoned: one.abandoned ? {
                            count: sum.abandoned.count + one.abandoned.count,
                            ms: sum.abandoned.ms + one.abandoned.ms,
                            maxMs: Math.max(sum.abandoned.maxMs, one.abandoned.maxMs),
                            polls: sum.abandoned.polls + one.abandoned.polls,
                            asks: sum.abandoned.asks + one.abandoned.asks,
                            trace: [...sum.abandoned.trace, ...one.abandoned.trace],
                        } : sum.abandoned };
                }, { counted: 0, ms: 0, maxMs: 0, polls: 0, asks: 0, beside: 0, sentAfterMs: 0,
                    tripMs: 0, trace: /** @type {any[]} */ ([]),
                    under: /** @type {number[]} */ ([]),
                    abandoned: { count: 0, ms: 0, maxMs: 0, polls: 0, asks: 0,
                        trace: /** @type {any[]} */ ([]) } }),
                // Everything the worker's side of a root said back, by type:
                // with `sent.batches`, the records a frame costs both ways.
                received: senders.reduce((sum, sender)=>{
                    for (const [type, count] of Object.entries(sender.received()))
                    {
                        sum[type] = (sum[type] ?? 0) + count;
                    }
                    return sum;
                }, /** @type {Record<string, number>} */ ({})),
                /** Why calls waited for the played side to read what was not lent. */
                fencedFor: fencedLine(senders),
                sent: senders.reduce((sum, sender)=>{
                    /** @type {Record<string, number>} */
                    const one = sender.sent();
                    /** @type {Record<string, number>} */
                    const out = {};
                    for (const [key, value] of Object.entries(sum))
                    {
                        out[key] = value + (one[key] ?? 0);
                    }
                    out.waitedMost = Math.max(sum.waitedMost, one.waitedMost ?? 0);
                    out.ms = Math.round(out.ms);
                    out.fenceMs = Math.round(out.fenceMs);
                    return /** @type {typeof sum} */ (out);
                }, { batches: 0, bytes: 0, ms: 0, fences: 0, fenceMs: 0, unlent: 0,
                    openFlushes: 0, aheadTextures: 0, aheadBytes: 0,
                    made: 0, grown: 0,
                    copied: 0, spilled: 0,
                    inPlace: 0, copiedIn: 0, parts: 0, waited: 0, waitedMs: 0, waitedMost: 0,
                    waitedLong: 0, waiting: 0 }),
                // A diagnostic's (`checkDraws`): draws whose bytes the played
                // side had otherwise, with the first of them.
                ...(senders.some(sender=>(sender.drawChecks?.() ?? []).length > 0)
                    ? { drawChecks: senders.flatMap(sender=>sender.drawChecks?.() ?? []) }
                    : {}),
                // What the calls read that was lent where it lies, not copied,
                // by what they read it for (`fence.js`).
                lentReads: senders.reduce((sum, sender)=>{
                    for (const [kind, bytes] of Object.entries(sender.lentBy()))
                    {
                        sum[kind] = (sum[kind] ?? 0) + bytes;
                    }
                    return sum;
                }, /** @type {Record<string, number>} */ ({})),
                // The methods whose records fill the batches, the heaviest
                // first, as "name calls bytes".
                calls: (()=>{
                    /** @type {Map<string, { count: number, bytes: number }>} */
                    const sum = new Map();
                    for (const sender of senders)
                    {
                        for (const { name, count, bytes } of sender.methodBytes())
                        {
                            const entry = sum.get(name) ?? { count: 0, bytes: 0 };
                            entry.count += count;
                            entry.bytes += bytes;
                            sum.set(name, entry);
                        }
                    }
                    return [...sum].sort(([, a], [, b])=>b.bytes - a.bytes).slice(0, 24)
                        .map(([name, { count, bytes }])=>`${name} ${count} ${bytes}`).join(' | ');
                })(),
                lent: lentOf(senders),
                // Every process's connection onto this worker that has not
                // left it: one a process that ended still counts here holds
                // that process's memory through its frames' handlers.
                joined: onWorker.get(worker)?.connections.length ?? 0 };
        },
        async dispose(){
            leave();
            // Their rings closed, the worker's side of each root plays what is in them and ends.
            /** @type {Promise<void>[]} */
            const ends = [];
            for (const sender of senders)
            {
                ends.push(ending.get(sender) ?? finish(sender));
            }
            await Promise.all(ends);
            presentation.dispose();
        },
    };
}
