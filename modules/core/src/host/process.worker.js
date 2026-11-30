/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A process in a worker of its own: its machine, its
 * memory and its translator here, and the run's system half -- registry,
 * volume, windows, ids -- asked across a link to the thread that started it.
 *
 * The thread is the process's alone, so it waits by blocking: on the link's
 * doorbell when it has nothing to run, and in every call it makes to the
 * system, answering what it is asked meanwhile. Its pacing is the engine's
 * ring pacing, read from the link rather than from a page's ring.
 *
 * The same file runs under a page's `Worker` and Node's `worker_threads`. It
 * is told `{ type: 'start', end, volume, graphics, display, memories, options, run }` --
 * its side of the link, the run's volume memory (`volume-link.js`), its way in
 * to the run's graphics worker and the port its surfaces' pictures go out on
 * (or null), the memories of gone processes it may run in, the process as
 * `createApp` takes it, how long it may run -- and answers
 * `{ type: 'exited', code, diagnostics, memories }` (the memories it leaves, for the
 * run's next process), or `{ type: 'failed', message, diagnostics }`.
 */

import { createApp, createMacrotask } from '../app.js';
import { openLink } from '@bottlify/cellar';
import { remoteSystem } from '../system-link.js';
import { remoteStore } from '../layers/cpu/internal/store-link.js';
import { ringPacing } from './ring-pacing.js';
import { traceOpfsRejections } from './opfs-trace.js';
import { portEnd } from '../layers/graphics/remote/connect.js';
import { FRAME, openFrameLineOut } from '../layers/graphics/remote/frame-line.js';
import { sharedNow } from '../layers/graphics/remote/channel.js';
import { plainEvent } from '../system/events-across.js';
import { handedFiles } from '../system/inherited-files.js';
import { remoteCache } from '../process/run-cache.js';
import { ownedSpace, relayedJoin } from '../layers/cache/module.js';

if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
{
    traceOpfsRejections(globalThis);
}

/** How often a process with work to do gives its event loop a turn, as the engine's worker does. */
const YIELD_MS = 4;

/**
 * This worker's own JavaScript heap, in MiB: a worker that runs out of it is
 * ended by its host with nothing said by the program, so its growth is the
 * only warning. Node answers for the worker's isolate, Chrome for the page's;
 * where neither does, `measured: false`, never a zero.
 */
const heapNow = ()=>{
    const mb = (/** @type {number} */ bytes)=>Math.round(bytes / 1048576);
    const usage = /** @type {any} */ (globalThis).process?.memoryUsage?.();
    if (usage)
    {
        return { measured: true, usedMb: mb(usage.heapUsed), totalMb: mb(usage.heapTotal),
            externalMb: mb(usage.external), arrayBuffersMb: mb(usage.arrayBuffers) };
    }
    const memory = /** @type {any} */ (globalThis.performance)?.memory;
    return memory ? { measured: true, usedMb: mb(memory.usedJSHeapSize),
        totalMb: mb(memory.totalJSHeapSize), limitMb: mb(memory.jsHeapSizeLimit) }
        : { measured: false };
};

/**
 * The pictures of this process's surfaces, for the thread with the GPU to
 * show: each written into memory held in the run's cache (`hold`), and
 * written on the frame line that thread gave (`frame-line.js`), which it
 * reads in place, and let go of once that thread says on the line it was
 * shown, which is not waited on - this thread blocks while it idles. A
 * memory a picture lies in crosses once, on `port`, the first time one does.
 * A frame in flight is held under the lowest free `frame/<n>`, so a run of
 * frames names as many as are in flight at once, not one each; the room a
 * shown one let go of is the keeper's again at the next hold. One with no
 * room is not sent, and said once (`lost`).
 *
 * @param {MessagePort} port
 * @param {import('../layers/graphics/remote/frame-line.js').FrameLine} line
 * @param {import('../layers/cache/scratch.js').Hold | null} hold  the process's frame names
 * @param {(detail: string) => void} lost
 */
export const sendFrames = (port, line, hold, lost)=>{
    /**
     * The frames sent and not yet shown, the oldest first, by the serial
     * their answers name.
     *
     * @type {{ slot: number, release: () => void, serial: number }[]}
     */
    const shown = [];
    /** @type {{ slot: number, release: () => void, bytes: Uint8Array } | null} */
    let writing = null;
    let frameIndex = 0;
    let refused = 0;
    const out = openFrameLineOut(line, {
        shown: serial=>{
            while (shown.length > 0 && ((serial - shown[0].serial) | 0) >= 0)
            {
                /** @type {{ release: () => void }} */ (shown.shift()).release();
            }
            if (shown.length > 0)
            {
                out.watch(shown[0].serial);
            }
        },
        announce: (number, memory)=>port.postMessage({ type: 'frameMemory', number, memory }),
    });
    return {
        /** @param {number} length @returns {Uint8Array | null} */
        bytes: length=>{
            writing?.release();
            let slot = 0;
            while (shown.some(frame=>frame.slot === slot))
            {
                slot++;
            }
            const held = hold?.(`frame/${slot}`, length) ?? null;
            writing = held && { slot, ...held };
            if (held === null && refused++ === 0)
            {
                lost(`a picture of ${length} bytes found no room in the run's cache, and is`
                    + ' not shown');
            }
            return held?.bytes ?? null;
        },
        /** @param {{ pixels: Uint8Array, width: number, height: number, bytesPerRow: number,
         *     format: string }} frame */
        send: frame=>{
            const sending = /** @type {NonNullable<typeof writing>} */ (writing);
            writing = null;
            frameIndex++;
            const { record } = out;
            record.serial = frameIndex;
            record.frameIndex = frameIndex;
            record.source = -1;
            record.dropped = 0;
            record.width = frame.width;
            record.height = frame.height;
            record.bytesPerRow = frame.bytesPerRow;
            record.format = frame.format;
            record.bytes = frame.pixels;
            record.sentAt = sharedNow();
            record.waitedMs = 0;
            shown.push({ slot: sending.slot, release: sending.release, serial: frameIndex });
            out.write(FRAME.PIXELS);
            if (shown.length === 1)
            {
                out.watch(frameIndex);
            }
        },
        figures: ()=>({ held: shown.length, refused }),
    };
};

/**
 * The frame line a display port's pictures go on, which comes with it.
 *
 * @param {import('../layers/graphics/remote/frame-line.js').FrameLine | null} line
 */
const displayLineOf = line=>{
    if (!line)
    {
        throw new Error('a display port came with no frame line (displayLine) for its pictures');
    }
    return line;
};

/**
 * What a report reads, as data that crosses to another thread; where reading
 * it fails or it holds something that does not cross, what `failed` makes of
 * the error -- null by default.
 *
 * @param {() => any} read
 * @param {(message: string) => any} [failed]
 */
export const plainOf = (read, failed = ()=>null)=>{
    try
    {
        return JSON.parse(JSON.stringify(read()));
    }
    catch (e){
        return failed(e instanceof Error ? e.message : String(e));
    }
};

/**
 * Runs one process to its end.
 *
 * @param {{ end: import('@bottlify/cellar').LinkEnd,
 *     volume?: import('../layers/filesystem/internal/volume-link.js').VolumeMemory | null,
 *     graphics?: MessagePort | null,
 *     display?: MessagePort | null,
 *     displayLine?: import('../layers/graphics/remote/frame-line.js').FrameLine | null,
 *     options: any, run?: any,
 *     windowCells?: Int32Array | null, memories?: any[],
 *     cache: { shared: any, segments: (SharedArrayBuffer | null)[] } }} start
 *     `memories`: the run's memories of gone processes (`SpareMemory`) the
 *     process takes from, and puts its own back into as it goes
 * @returns {Promise<{ code: number, diagnostics: any, systemLibraries: any,
 *     journal?: { time: number, text: string }[] | null }>} its exit
 *     code, its layers' diagnostics as it ended and the system libraries it knew, as
 *     plain data, or null
 */
export async function serveProcess(start){
    const { end, volume, graphics, display, displayLine = null, options, run,
        windowCells = null, memories = [], cache } = start;
    /** @type {Record<string, Record<string, (...args: any[]) => any>>} */
    const handlers = {};
    const link = openLink(end, handlers);
    /** @type {any} */
    let app = null;
    /**
     * The code its parent ended it with before it was made, to end it with
     * once it is.
     *
     * @type {number | null}
     */
    let terminated = null;
    /** Settled once the process is made, or failed to be: what an ask waits on. */
    /** @type {(value?: unknown) => void} */
    let madeNow = ()=>{};
    const made = new Promise(resolve=>{
        madeNow = resolve;
    });
    // What the page asks of the process it drives, as it would of a machine on
    // its own thread: pausing it, and looking inside it; and its parent's
    // TerminateProcess, which may come while it is still being made -- in
    // the first call it makes to the system, below.
    handlers.control = {
        pause: ()=>app?.pause(),
        resume: ()=>app?.resume(),
        stop: ()=>app?.stop(),
        terminate: (/** @type {number} */ code)=>{
            terminated ??= code;
            app?.terminate(code);
        },
        // A call its parent makes in it, answered once it is made.
        ask: (/** @type {any} */ call)=>made.then(()=>app?.answerCall(call) ?? null),
    };
    /** @param {string} target @param {string} method @param {any[]} args */
    const ask = (target, method, args)=>link.ask(target, method, args);
    // The run's cache, read here in place, its keeper asked across the link,
    // its owners' names numbered by the keeper as every owner of the run is.
    if (!cache)
    {
        throw new Error('a process in a worker of its own is started without the run\'s cache');
    }
    const cacheOwners = remoteCache(cache, link, toRun);
    const cacheReader = cacheOwners.reader;
    // And passed on to the process's executors, each a reader of its own.
    const cacheRelay = relayedJoin(cache);
    cacheReaders.add(cacheReader);
    cacheReaders.add(cacheRelay);
    // The names its pictures are held under while the run's thread shows them.
    const framesOwned = display ? cacheOwners.own('frames') : null;
    const frames = framesOwned ? ownedSpace(/** @type {any} */ (cacheReader), framesOwned)
        : null;
    const system = remoteSystem(ask, handlers, (target, method, args)=>
        link.call(target, method, args), volume, windowCells);
    // A wait on another process's object ended there: its word comes in
    // with whatever else the link carries, at a turn's end or while idle.
    handlers.kernel = { wake: (/** @type {number} */ token, /** @type {number} */ result)=>
        system.objects.deliver(token, result) };
    /** What the translator raises with each batch it posts. */
    const posted = { buffer: new SharedArrayBuffer(4), index: 0 };
    // The page's input, while this process stands, measured on the canvas
    // the run shows it on when the run says how large that is.
    const viewport = { width: 0, height: 0 };
    let measured = false;
    handlers.input = {
        send: (/** @type {any} */ event, /** @type {{ width: number, height: number } | null} */ size)=>{
            if (size && app)
            {
                viewport.width = size.width;
                viewport.height = size.height;
                if (!measured)
                {
                    app.input.attach(viewport, { listen: false });
                    measured = true;
                }
            }
            return app?.input.send(event);
        },
    };
    /** The machine's tables, and what it waited on the system for. */
    const tables = ()=>[...app.diagnostics(),
        { name: 'link', status: 'ready', metrics: link.figures() },
        { name: 'heap', status: 'ready', metrics: heapNow() }];
    /** The tables as data, or a table that says why they could not be read: a
     * report that loses them unsaid looks like a process that had none. */
    const plainTables = ()=>plainOf(tables, message=>[{ name: 'diagnostics', status: 'error',
        metrics: { error: message } }]);
    handlers.report = {
        diagnostics: ()=>(app ? plainTables() : null),
        // The last frames its process presented, each with its phases: what a
        // tool reads of a slow frame, from the worker that made it.
        frames: (/** @type {number} */ count)=>(app ? plainOf(()=>app.log.frames(count),
            ()=>null) : null),
        // Bytes of its memory: what a tool reads of a loop a profile named.
        read: (/** @type {number} */ address, /** @type {number} */ length)=>
            (app ? app.debug.read(address, length) : null),
        // Every process standing in this worker, its own first with the
        // worker's tables: a child started beside it here runs on this
        // thread, and a status of the worker alone says nothing of it.
        standing: async(/** @type {number} */ journal = 0)=>{
            if (!app)
            {
                return null;
            }
            const [own, ...beside] = await app.standing({ journal });
            /** @param {any} each */
            const lines = each=>(each.journal ? { journal: plainOf(()=>each.journal) } : {});
            // Its own process's tables, not the facade's: the facade speaks for
            // the child started last.
            const ownTables = plainOf(()=>[...own.diagnostics,
                { name: 'link', status: 'ready', metrics: link.figures() },
                { name: 'heap', status: 'ready', metrics: heapNow() }],
            message=>[{ name: 'diagnostics', status: 'error', metrics: { error: message } }]);
            return [{ image: own.image, diagnostics: ownTables, ...lines(own) },
                ...beside.map((/** @type {any} */ each)=>({
                    image: each.image, diagnostics: plainOf(()=>each.diagnostics,
                        message=>[{ name: 'diagnostics', status: 'error',
                            metrics: { error: message } }]), ...lines(each) }))];
        },
    };
    handlers.facade = {
        /** @param {string} path  a member of the machine, `debug.read` @param {any[]} args */
        call: async(path, args)=>{
            const names = path.split('.');
            const method = /** @type {string} */ (names.pop());
            const owner = names.reduce((at, name)=>at?.[name], app);
            if (typeof owner?.[method] !== 'function')
            {
                throw new Error(`${path}: no such call on a process`);
            }
            return plainEvent(await owner[method](...args));
        },
    };
    // The link is served on the event loop for as long as the process
    // stands, beside the program's turns, which look at it too: while the
    // machine is built nothing runs turns, and a block of the bundle a
    // library is read from is answered there; and once the program is over,
    // what it waits on as it ends -- a class it served taken out of the run's
    // table, a release sent to another process's object -- is answered there.
    const serving = link.serve();
    try
    {
        app = await createApp({
            ...options,
            spareMemories: memories,
            // The open files it inherited, at the position the parent's opens
            // hold, which a read or write here reads and moves across the link.
            inheritedFiles: handedFiles(options.inheritedFiles,
                handle=>ask('inherited', 'position', [handle]),
                (handle, at)=>ask('inherited', 'setPosition', [handle, at])),
            graphics: { ...options.graphics, worker: graphics ? portEnd(graphics) : undefined,
                display: display ? sendFrames(display, displayLineOf(displayLine),
                    frames?.space.hold ?? null,
                    detail=>link.call('events', 'emit', ['loss', { api: 'graphics', detail }])
                        .catch(()=>{})) : undefined },
            system,
            // Its output is written in order with its calls, below; the rest is
            // told as it happens, and not waited on.
            relay: (/** @type {string} */ name, /** @type {any} */ payload)=>{
                if (name !== 'output')
                {
                    link.call('events', 'emit', [name, plainEvent(payload)]).catch(()=>{});
                }
            },
            // The translator rings the link's bell after each batch it posts, so
            // the batch is taken at the next turn rather than at the next timed
            // yield, as the engine's thread takes its own.
            cache: { reader: cacheReader, join: cacheRelay.join, own: cacheOwners.own,
                serve: cacheOwners.serve, room: cacheOwners.room },
            cork: { ...options.cork, config: { ...options.cork?.config,
                // The run's store, kept by the system's thread.
                store: options.cork?.config?.store === 'run'
                    ? remoteStore({ ask: (method, args)=>ask('store', method, args),
                        call: (method, args)=>link.call('store', method, args),
                        post: toRun ?? undefined })
                    : options.cork?.config?.store,
                doorbell: { posted, bell: link.bell.memory } } },
            pacing: ringPacing({ inbound: { bell: link.bell, drain: link.pump },
                macrotask: createMacrotask(), now: ()=>performance.now(), intervalMs: YIELD_MS,
                posted }),
        });
    }
    catch (e){
        madeNow();
        await frames?.close();
        cacheReaders.delete(cacheRelay);
        cacheReaders.delete(cacheReader);
        link.close();
        await serving;
        throw e;
    }
    madeNow();
    app.attachLog((/** @type {number} */ handle, /** @type {string} */ text)=>
        ask('process', 'output', [handle, text]));
    if (terminated !== null)
    {
        app.terminate(terminated);
    }
    lendings.apply = ()=>{
        // Each to the process it names: this worker's own, or a child
        // beside it here.
        for (const { type, port, token, process } of lendings.splice(0))
        {
            if (type === 'translator')
            {
                app.lendTranslatorTo(process, port, token);
            }
            else
            {
                app.recallTranslatorFrom(process, token);
            }
        }
    };
    lendings.apply();
    try
    {
        let code;
        try
        {
            code = await app.run(run ?? {});
        }
        catch (e){
            // A run that failed is read as one that ended: what it did up to
            // the failure is what is asked of it next.
            throw Object.assign(e instanceof Error ? e : new Error(String(e)),
                { diagnostics: plainTables() });
        }
        return { code, diagnostics: plainTables(),
            // What an installer's output is sorted against, read while the
            // machine that knows it still stands.
            systemLibraries: plainOf(()=>app.systemLibraries?.() ?? []),
            journal: journalOf(app, options) };
    }
    finally
    {
        await app.dispose();
        await frames?.close();
        cacheReaders.delete(cacheRelay);
        cacheReaders.delete(cacheReader);
        link.close();
        await serving;
        graphics?.postMessage({ type: 'close' });
        graphics?.close();
        display?.close();
    }
}

/**
 * The tail of the process's own journal, where the run asked for calls to be
 * traced: its ring is this worker's, and the run's journal holds none of its
 * calls, so a trace of a process that failed in a worker of its own would say
 * nothing of what it called. Null when nothing is traced.
 *
 * @param {any} app @param {any} options
 * @returns {{ time: number, text: string }[] | null}
 */
const journalOf = (app, options)=>{
    const traced = Object.values(options.log?.categories ?? {}).includes('trace');
    return traced ? plainOf(()=>app.log.recent(options.log?.capacity ?? 4096)
        .map((/** @type {any} */ entry)=>({ time: entry.time, text: String(entry.text) }))) : null;
};

/**
 * The pool's lendings and recalls, in the order they came, and what hands them
 * to the machine once it stands.
 * @type {any[] & { apply?: () => void }}
 */
const lendings = [];

/**
 * What posts a message to the thread that started this worker, the run's,
 * once bound: a message, unlike the link, can carry a compiled module.
 *
 * @type {((message: any) => void) | null}
 */
let toRun = null;

/** The readers of the run's cache in this worker, and what passes it on to its executors, each told of the segments the keeper makes and lets go. @type {Set<{ adopt: (message: any) => void }>} */
const cacheReaders = new Set();

/**
 * @param {(handler: (data: any) => void) => void} listen
 * @param {(message: any) => void} send
 */
const bind = (listen, send)=>{
    toRun = send;
    listen(data=>{
        // A worker of the run's translation pool, lent to this process or asked
        // back: taken by the machine, or kept until the machine is built.
        if (data?.type === 'cache')
        {
            for (const reader of cacheReaders)
            {
                reader.adopt(data.message);
            }
            return;
        }
        if (data?.type === 'translator' || data?.type === 'recall')
        {
            lendings.push(data);
            lendings.apply?.();
            return;
        }
        if (data?.type !== 'start')
        {
            return;
        }
        // What the process ran in and left goes back with its exit: the run's
        // next process takes it rather than a memory of its own.
        const memories = Array.isArray(data.memories) ? data.memories : [];
        serveProcess({ ...data, memories }).then(
            ({ code, diagnostics, systemLibraries, journal })=>
                send({ type: 'exited', code, diagnostics, systemLibraries, journal,
                    memories: memories.splice(0) }),
            (/** @type {any} */ e)=>send({ type: 'failed', message: String(e?.stack ?? e),
                diagnostics: e?.diagnostics ?? null }));
    });
};

if (typeof self !== 'undefined' && typeof (/** @type {any} */ (self)).postMessage === 'function')
{
    const scope = /** @type {any} */ (self);
    bind(handler=>{
        scope.onmessage = (/** @type {{ data: any }} */ event)=>handler(event.data);
    }, message=>scope.postMessage(message));
}
else
{
    const { parentPort, isMainThread } = await import('node:worker_threads');
    if (!isMainThread && parentPort)
    {
        bind(handler=>parentPort.on('message', handler),
            message=>parentPort.postMessage(message));
    }
}
