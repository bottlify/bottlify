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
 * The same file runs under a page's `Worker` and Node's `worker_threads`. The
 * run attaches it (Cellar's `attach`): the run's memory, its side of the link and
 * `{ volume, options, run, ... }` -- the run's volume memory
 * (`volume-link.js`), the process as
 * `createApp` takes it, how long it may run, its way in to the run's graphics worker and
 * where the engine acknowledges the frames from its surfaces. The result,
 * journal, diagnostics and layouts return on the link.
 */

// Its machine's layers with it: this worker builds one at once.
import { haveMachine } from '../layers/index.js';
import * as machine from '../layers/machine.js';
import { fileBytes } from '../layers/loader/internal/pe.js';
import { programInPlaceOf } from '../layers/win32/programs/table.js';
import { programFile } from '../process/libraries.js';
import { recordFramesOf } from '../process/system-host.js';
import { plainOf } from '../process/report.js';
import { publishResult } from '../process/result.js';
import { memoryRefused } from '../process/memories.js';
import { createApp } from '../app.js';
import { bufferReaching, joined } from '@bottlify/cellar';
import { askSystem, remoteSystem } from '../system-link.js';
import { createSharedViews } from '../layers/win32/kernel32/shared-views.js';
import { linkSide } from '../system/run-link.js';
import { translatorInbox } from '../system/translator-loans.js';
import { remoteStore } from '../layers/cpu/internal/store-link.js';
import { recordsIn } from '../layers/cpu/internal/translation-store.js';
import { ringPacing } from './ring-pacing.js';
import { traceOpfsRejections } from './opfs-trace.js';
import { joinGraphicsClient } from '../layers/graphics/remote/client-link.js';
import { SHOWN_BYTES, openShown } from '../layers/graphics/remote/shown.js';
import { plainEvent } from '../system/events-across.js';
import { handedFiles } from '../system/inherited-files.js';
import { remoteCache } from '../process/run-cache.js';
import { cacheSpace, ownedSpace } from '../layers/cache/module.js';
import { STOPPED_CODE } from '../process/process-layout.js';
import { listedFrom, watchBuffers } from '../system/buffers.js';
import { errorText, toldFailure } from '../system/error-text.js';
import { tellOpen } from '../system/link-tell.js';

haveMachine(machine);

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
 * The pictures of this process's surfaces, sent over the process link for the thread with
 * the GPU to show: each written into memory held in the run's cache (`hold`),
 * whose place the link carries for that thread to read in place, and let go
 * of once that thread says it took it (`shown.js`), read at the next frame -
 * this thread blocks while it idles.
 * A frame in flight is held under the lowest free `frame/<n>`, so a run of
 * frames names as many as are in flight at once, not one each; the room a
 * shown one let go of is the keeper's again at the next hold. One with no
 * room is not sent, and said once (`lost`).
 *
 * @param {import('@bottlify/cellar').Link} link
 * @param {WebAssembly.Memory} memory @param {number} at
 * @param {import('../layers/cache/scratch.js').Hold | null} hold  the process's frame names
 * @param {(detail: string) => void} lost
 */
export const sendFrames = (link, memory, at, hold, lost)=>{
    /**
     * The frames sent and not yet seen shown, the oldest first.
     *
     * @type {{ slot: number, release: () => void, serial: number }[]}
     */
    const shown = [];
    /** @type {{ slot: number, release: () => void, bytes: Uint8Array } | null} */
    let writing = null;
    let frameIndex = 0;
    let refused = 0;
    const shownBy = openShown(/** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (
        bufferReaching(memory, at + SHOWN_BYTES))), at);
    const letGoShown = ()=>{
        const taken = shownBy.serial();
        while (shown.length && ((taken - shown[0].serial) | 0) >= 0)
        {
            shown.shift()?.release();
        }
    };
    return {
        /** @param {number} length @returns {Uint8Array | null} */
        bytes: length=>{
            writing?.release();
            letGoShown();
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
            frameIndex++;
            const held = writing;
            if (!held || frame.pixels.byteOffset !== held.bytes.byteOffset
                || frame.pixels.buffer !== held.bytes.buffer
                || frame.pixels.length > held.bytes.length)
            {
                throw new Error('a process frame must use its held pixels');
            }
            writing = null;
            let sent = false;
            try
            {
                sent = tellOpen(link, 'surfaces', 'frame', [frame.pixels.byteOffset,
                    frame.pixels.length, frame.width, frame.height, frame.bytesPerRow,
                    frame.format, frameIndex]);
                if (sent)
                {
                    shown.push({ slot: held.slot, release: held.release, serial: frameIndex });
                }
            }
            finally
            {
                if (!sent)
                {
                    held.release();
                }
            }
        },
        figures: ()=>{
            letGoShown();
            return { held: shown.length, refused };
        },
    };
};

/**
 * Runs one process to its end.
 *
 * @param {{ volume?: import('../layers/filesystem/internal/volume-link.js').VolumeMemory | null,
 *     imagePlace?: import('../system/laid-image.js').BodiesPlace,
 *     imageRange?: { at: number, length: number },
 *     graphics?: number | null,
 *     display?: number | null, options: any, run?: any,
 *     windowCells?: import('../layers/win32/user32/manager.js').WindowCells | null,
 *     objectNames?: import('../system/object-names.js').NameMemory | null,
 *     records?: string | null, cache: import('../layers/cache/module.js').Joined,
 *     knobs?: Record<string, any> | null }} start
 * @param {import('@bottlify/cellar').MemoryHandle & { parent: import('@bottlify/cellar').Link }}
 *     here  the run's memory as this worker joined it, and its side of the link
 * @param {Record<string, Record<string, (...args: any[]) => any>>} handlers  what that side
 *     answers with, filled here
 * @param {import('@bottlify/cellar').Link} link  that side as core uses it (`linkSide`)
 *     `records`: where the
 *     run's translation store keeps its records in the run's cache, read here in place
 * @param {() => void} [built] Marks the end of startup for failure reporting.
 * @param {ReturnType<typeof translatorInbox>} [loans]
 * @returns {Promise<{ code: number, diagnostics: any, systemLibraries: any,
 *     journal?: { time: number, text: string }[] | null }>} its exit
 *     code, its layers' diagnostics as it ended and the system libraries it knew, as
 *     plain data, or null
 */
export async function serveProcess(start, here, handlers, link, built, loans){
    const { volume, graphics, display, options, run, windowCells = null,
        cache, records = null, knobs = null } = start;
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
    const ask = (target, method, args)=>askSystem(link, here, target, method, args);
    /**
     * Told the run, needing no answer; a link closed under it means the process is
     * ending, with nobody left to tell.
     *
     * @param {string} target @param {string} method @param {any[]} args
     */
    const tell = (target, method, args)=>{
        tellOpen(link, target, method, args);
    };
    // The run's cache, read here in place, its keeper asked across the link,
    // its owners' names numbered by the keeper as every owner of the run is.
    if (!cache)
    {
        throw new Error('a process in a worker of its own is started without the run\'s cache');
    }
    const cacheOwners = remoteCache(cache, link);
    // Its tables are placed before it has a space: room for them is made by this thread, as
    // those that hold the RAM may all sleep, its parent among them.
    await here.givesRoom(cacheOwners.pageFile);
    const cacheReader = cacheOwners.reader;
    // The names its pictures are held under while the run's thread shows them.
    const shownAt = display ?? null;
    const framesOwned = shownAt !== null ? cacheOwners.own('frames') : null;
    const frames = framesOwned ? ownedSpace(/** @type {any} */ (cacheReader), framesOwned)
        : null;
    const closeFrames = async()=>{
        if (frames)
        {
            try
            {
                if (!link.closed())
                {
                    await link.call('surfaces', 'drain', []);
                }
            }
            finally
            {
                await frames.close();
            }
        }
    };
    // What it reads of the run's volume is kept in the run's cache, read in
    // place by every process standing on the drive.
    const volumeKept = volume ? { revisions: volume.revisions, sharing: volume.sharing,
        identity: here.identity, chunks: cacheSpace(cacheReader, 'volume') } : null;
    const system = { ...remoteSystem(ask, handlers, link, volumeKept, windowCells,
        start.objectNames),
    // Views of one section or file agree among the processes on this thread.
    sharedViews: createSharedViews(here) };
    // A wait on another process's object ended there: its word comes in
    // with whatever else the link carries, at a turn's end or while idle.
    handlers.kernel = { wake: (/** @type {number} */ token, /** @type {number} */ result)=>
        system.objects.deliver(token, result) };
    /** What the translator raises with each batch it posts. */
    const postedAt = here.place(4);
    const posted = { index: postedAt / 4,
        buffer: /** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (here.memory.buffer)) };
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
    const plainTables = (final = false)=>plainOf(tables, message=>[
        { name: 'diagnostics', status: 'error', metrics: { error: message } },
    ], final);
    handlers.report = {
        diagnostics: ()=>(app ? plainTables() : null),
        // The last frames its process presented, each with its phases: what a
        // tool reads of a slow frame, from the worker that made it.
        frames: (/** @type {number} */ count)=>(app ? plainOf(()=>app.log.frames(count),
            ()=>null) : null),
        // Its phase profile over those frames, read the same way.
        profile: (/** @type {number} */ worst)=>(app ? plainOf(()=>app.log.profile(worst),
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
    // Named as a worker before the app is: its first process may carry the
    // engine thread's id (the run's root), and the run's list takes each
    // realm's name once, so a shared name lost this thread's whole list.
    if (listedFrom(options.watchBuffers) > 0)
    {
        watchBuffers(`process worker of process ${options.processId}`,
            listedFrom(options.watchBuffers));
    }
    const client = graphics === null || graphics === undefined ? null
        : joinGraphicsClient(here, graphics,
            detail=>tell('events', 'emit', ['loss', { api: 'graphics', detail }]));
    try
    {
        const place = start.imagePlace;
        if (start.imageRange)
        {
            const { at, length } = start.imageRange;
            // A mutable program file, lent until process.built. Expose a
            // reader so diagnostics never count the whole run as a file.
            options.executable = fileBytes(new Uint8Array(
                bufferReaching(here.memory, at + length), at, length));
        }
        else if (place)
        {
            const file = programFile(cacheSpace(cacheReader, place.space), place,
                name=>ask('bundle', 'bring', [place.space, name]));
            const replacement = programInPlaceOf(file);
            options.executable = replacement ? fileBytes(replacement) : file;
        }
        // The run's store, kept by the system's thread, its records read in place here.
        const recordFrames = records && options.cork?.config?.store === 'run'
            ? await recordFramesOf(options.cork) : null;
        app = await createApp({
            ...options,
            // The run's memory as this worker opened it.
            run: here,
            // The open files it inherited, at the position the parent's opens
            // hold, which a read or write here reads and moves across the link.
            inheritedFiles: handedFiles(options.inheritedFiles,
                handle=>ask('inherited', 'position', [handle]),
                (handle, at)=>ask('inherited', 'setPosition', [handle, at])),
            graphics: { ...options.graphics, worker: client, clientLink: client,
                knobs,
                display: shownAt !== null ? sendFrames(link, here.memory, shownAt,
                    frames?.space.hold ?? null,
                    detail=>tell('events', 'emit', ['loss', { api: 'graphics', detail }]))
                    : undefined },
            system,
            // Its output is written in order with its calls, below; the rest is
            // told as it happens, and not waited on.
            relay: (/** @type {string} */ name, /** @type {any} */ payload)=>{
                if (name !== 'output')
                {
                    tell('events', 'emit', [name, plainEvent(payload)]);
                }
            },
            // The translator rings the link's bell after each batch it posts, so
            // the batch is taken at the next turn rather than at the next timed
            // yield, as the engine's thread takes its own.
            cpu: { ...options.cpu, outlived: {
                space: (/** @type {number[]} */ ...range)=>tell('process', 'space', range),
                thread: (/** @type {number} */ id)=>tell('process', 'thread', [id]) } },
            cache: { reader: cacheReader, join: ()=>cache, own: cacheOwners.own,
                serve: cacheOwners.serve, room: cacheOwners.room, pageFile: cacheOwners.pageFile },
            cork: { ...options.cork, config: { ...options.cork?.config,
                store: options.cork?.config?.store === 'run'
                    ? remoteStore({ rooms: link, ask: (method, args)=>ask('store', method, args),
                        call: (method, args)=>link.call('store', method, args),
                        tell: (method, args)=>tell('store', method, args),
                        post: toRun ?? undefined }, undefined,
                    records && recordFrames ? { ...recordsIn(cacheReader, records, recordFrames),
                        recordIndex: cache.shared } : null,
                    detail=>tell('events', 'emit', ['divergence', { api: 'cork', detail }]))
                    : options.cork?.config?.store,
                doorbell: { posted, bell: link.bell.memory } } },
            onRunMemory: (/** @type {any} */ _run, /** @type {() => Promise<void>} */ macrotask)=>({
                pacing: ringPacing({ inbound: link, macrotask,
                    now: ()=>performance.now(), intervalMs: YIELD_MS, posted }) }),
        });
        // Its image lies in its memory now: the file it was handed is let go
        // of here and in the message it came in (decision A13).
        options.executable = undefined;
        // Its machine stands: what only a process answers (a report) can now be asked.
        built?.();
        tell('process', 'built', []);
    }
    catch (e){
        madeNow();
        await client?.close();
        await closeFrames();
        throw e;
    }
    madeNow();
    app.attachLog((/** @type {number} */ handle, /** @type {string} */ text)=>
        ask('process', 'output', [handle, text]));
    if (terminated !== null)
    {
        app.terminate(terminated);
    }
    loans?.start({
        lend: (port, token, process)=>app.lendTranslatorTo(process, port, token),
        recall: (token, process)=>app.recallTranslatorFrom(process, token),
    });
    try
    {
        let code;
        try
        {
            code = await app.run(run ?? {});
        }
        catch (e){
            if (/** @type {any} */ (e)?.reason === 'stopped')
            {
                // The run stopped it, and says so itself.
                return { code: STOPPED_CODE, diagnostics: plainTables(true), systemLibraries: [],
                    journal: journalOf(app, options) };
            }
            // A run that failed is read as one that ended: what it did up to
            // the failure is what is asked of it next.
            throw Object.assign(e instanceof Error ? e : new Error(String(e)),
                { diagnostics: plainTables(true) });
        }
        return { code, diagnostics: plainTables(true),
            // What an installer's output is sorted against, read while the
            // machine that knows it still stands.
            systemLibraries: plainOf(()=>app.systemLibraries?.() ?? []),
            journal: journalOf(app, options) };
    }
    finally
    {
        await app.dispose();
        await closeFrames();
        await client?.close();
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
 * What posts a message to the thread that started this worker, the run's,
 * once bound: a message, unlike the link, can carry a compiled module.
 *
 * @type {((message: any) => void) | null}
 */
let toRun = null;


/**
 * @param {(handler: (data: any) => void) => void} listen
 * @param {(message: any) => void} send
 */
const bind = (listen, send)=>{
    toRun = send;
    const loans = translatorInbox();
    /**
     * What its side of the link answers with, filled by `serveProcess`.
     *
     * @type {Record<string, Record<string, (...args: any[]) => any>>}
     */
    const handlers = { translator: loans.handlers };
    // Before its own listener: the run's attach is the first message (Cellar's `joined`).
    // What the run tells it that fails here, and what its link met that no caller could be
    // told, is said there, as a loss.
    /** @type {import('@bottlify/cellar').Link | null} */
    let parent = null;
    /** @param {string} detail */
    const lost = detail=>{
        if (parent)
        {
            tellOpen(parent, 'events', 'emit', ['loss', { api: 'process', detail }]);
        }
    };
    const side = linkSide({ handlers, lost });
    joined({ handlers: side.handlers, calls: { onTellFailure: (e, target, method)=>lost(
        toldFailure(e, target, method)) } }).then(here=>{
        parent = side.open(here.parent);
        const data = here.extra;
        const graphics = data.graphics ?? null;
        const display = data.display ?? null;
        let starting = true;
        const channel = parent;
        const running = serveProcess({ ...data, graphics, display }, here, handlers,
            channel, ()=>{
                starting = false;
            }, loans);
        // Keep answering through application disposal and the result acknowledgement.
        const serving = channel.serve();
        return Promise.race([running, serving.then(()=>running)]).then(
            report=>publishResult(channel, report),
            (/** @type {any} */ e)=>publishResult(channel, { message: errorText(e), reason: e?.reason,
                memoryRefused: starting && memoryRefused(e),
                diagnostics: e?.diagnostics ?? null })).finally(async()=>{
            channel.close();
            await serving;
        });
    }).catch((/** @type {any} */ e)=>{
        // A failed join or a lost link must still end the parent's wait.
        send({ type: 'failed', message: errorText(e), memoryRefused: memoryRefused(e),
            diagnostics: null });
    });
    listen(loans.receive);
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
