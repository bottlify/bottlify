/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The page's end of the wire: an application that runs in a worker, held
 * through the same handle a page would hold a local one by.
 *
 * What stays on the page is what only a page has: the canvas the frames land
 * in (transferred to the worker as an OffscreenCanvas once and never touched
 * per frame), the DOM events a person produces, the audio context that reads
 * the ring, and whether anybody is looking. Everything else is a request over
 * the link, and answers when the worker answers -- so `diagnostics()` is a
 * promise here, and `run()` settles when the program has ended.
 *
 * The log is asked for, not read here. The engine publishes its journal and
 * its tables into shared memory; a worker of its own -- the keeper -- is
 * handed that block, polls it before it laps, keeps the history, works out the
 * derived views, and answers every read this page makes. Nothing a reader does
 * reaches the engine's thread, and this thread holds no reader and no poll of
 * its own: it is a relay between whoever calls `app.log.*` and the keeper.
 */

import { runsJavaScriptCore } from '../layers/cpu/internal/gc-nudge.js';
import { installBitmaps } from '../layers/graphics/webgpu/internal/shown-bitmaps.js';
import { createDomInput } from '../layers/input/dom.js';
import { JOURNAL_READS, serveKeeper, MIRROR_CAPACITY } from './keeper.js';
import { journalPlaces } from './journal-places.js';
import { framesByClock, watchStalls } from './stall-watch.js';
import { NO_TIMED_FRAME, frameDrops } from '../frame-drops.js';
import { openPageEnd } from './page-link.js';
import { sayLeaving } from '../system/leaving.js';
import { sentAgain } from './crossing-files.js';
import { receivedVolume } from './exit-volume.js';
import { tellOpen } from '../system/link-tell.js';
import { measureRefresh } from './screen.js';
import { errorText } from '../system/error-text.js';
import { openLink } from '@bottlify/cellar';
import { callInParts } from '../system/answer-parts.js';
import { linkSide } from '../system/run-link.js';

/** The requests that tell of the engine, as long as a run makes it: answered in parts. */
const TELLS = /^(?:report|diagnostics|trace|presented|debug\.|guestProfile\.)/;

/**
 * A file of the exit as the worker sent it, in the volume's pieces, with the
 * `bytes` a reader of the whole file asks for made only then -- a program's
 * entry, a few megabytes. A bottle is packed from the pieces, a block at a
 * time, and a gigabyte archive file is never one buffer on either side.
 *
 * @param {import('./messages.js').ExitFile} file
 * @returns {import('./messages.js').ExitFile & { bytes: Uint8Array }}
 */
function wholeOnDemand(file){
    /** @type {Uint8Array | null} */
    let whole = null;
    const unit = file.pieceSize || file.pieces.find(piece=>piece)?.length || file.size || 1;
    return /** @type {any} */ (Object.defineProperty({ ...file }, 'bytes', {
        enumerable: false,
        get: ()=>{
            if (!whole)
            {
                const first = file.pieces[0];
                if (first && first.length >= file.size)
                {
                    whole = first.length === file.size ? first : first.subarray(0, file.size);
                    return whole;
                }
                whole = new Uint8Array(file.size);
                file.pieces.forEach((piece, index)=>{
                    if (piece)
                    {
                        const at = index * unit;
                        whole?.set(piece.subarray(0, Math.max(0,
                            Math.min(piece.length, file.size - at))), at);
                    }
                });
            }
            return whole;
        },
    }));
}

/**
 * The worker needs only its link end. Without workers the keeper opens
 * that end here, with no port or second message queue.
 *
 * @param {any} given @param {(e: any) => void} failed
 */
function openKeeper(given, failed){
    if (!given && typeof Worker !== 'function')
    {
        return serveKeeper(null);
    }
    const port = given ?? new Worker(new URL('./log.worker.js', import.meta.url),
        { type: 'module' });
    port.addEventListener?.('error', failed);
    port.addEventListener?.('messageerror', failed);
    return {
        /** @param {import('@bottlify/cellar').LinkEnd} link */
        join(link){
            port.postMessage({ type: 'join', link });
        },
        close(){
            port.removeEventListener?.('error', failed);
            port.removeEventListener?.('messageerror', failed);
            if (!given)
            {
                port.terminate();
            }
        },
    };
}

/**
 * @typedef {Object} RemoteAppOptions
 * @property {any} worker
 *     The worker running `engine.worker.js`, or any port that answers like it.
 *     The caller's to end: disposing the application leaves the worker ready
 *     for another, in the same canvas.
 * @property {import('./messages.js').StartOptions} options
 * @property {any} [canvas]
 *     The canvas the frames land in. Its control is transferred to the worker,
 *     so nothing on the page may draw to it afterwards -- and it can be
 *     transferred once, so a later program in the same canvas is started with
 *     the same worker and no canvas at all.
 * @property {any[]} [transfer]
 *     Buffers in `options` to hand over rather than copy: the image, the
 *     decoder's binary.
 * @property {any} [keeper]
 *     The log keeper's port, when a test supplies one. Absent, a worker is
 *     created the way the engine's is.
 * @property {Record<string, (payload: any) => void>} [on]
 *     Events subscribed before the start: what the engine tells while it
 *     starts (`bundle-preload`).
 */

// A canvas may outlive a run and receive its last transferred volume late.
let nextId = 1;

/**
 * @param {RemoteAppOptions} wiring
 * @returns {Promise<any>} the controller, shaped like an AppController where
 *     it can be and answering with promises where it cannot
 */
export async function createRemoteApp(wiring){
    const { worker, options, canvas, transfer = [], keeper: givenKeeper } = wiring;
    /** @type {Map<number, { resolve: (value: any) => void, reject: (e: Error) => void }>} */
    const pending = new Map();
    // A controller lives as long as its canvas. Do not retain the input file
    // through the callbacks that only need the run's export mode.
    const collect = Boolean(options.collectOnExit);
    /** What crossed, by kind: the cost of the page's own tooling, counted. */
    const traffic = { input: 0, request: 0, visibility: 0, refreshes: 0, answer: 0, event: 0,
        'log-memory': 0,
        'page-link': 0 };
    /** @param {import('./messages.js').RequestMessage} message @param {any[]} [handOver] */
    const send = (message, handOver)=>{
        traffic.request++;
        if (worker.startLocal && !handOver?.length)
        {
            worker.startLocal(message);
            return;
        }
        const target = worker.startLocal ? worker.moveStart() : worker;
        try
        {
            target.postMessage(message, handOver);
        }
        catch (e){
            worker.cancelMove?.();
            throw e;
        }
    };
    /**
     * The run's link to the engine (`page-link.js`), once the engine placed it;
     * what is asked or told before then waits for it, in order.
     *
     * @type {import('@bottlify/cellar').Link | null}
     */
    let pageLink = null;
    /** Says that the page goes for good, once there is a run to say it in. @type {(() => void) | null} */
    let leaving = null;
    /** @type {((link: import('@bottlify/cellar').Link) => void)[]} */
    const beforeLink = [];
    /** @param {(link: import('@bottlify/cellar').Link) => void} use */
    const onLink = use=>{
        if (pageLink)
        {
            use(pageLink);
        }
        else
        {
            beforeLink.push(use);
        }
    };
    /**
     * Tells the engine on the link, waiting for nothing.
     *
     * @param {'input' | 'visibility' | 'refreshes'} kind @param {unknown} value
     */
    const tell = (kind, value)=>{
        traffic[kind]++;
        onLink(link=>{
            tellOpen(link, 'engine', kind, [value]);
        });
    };
    /**
     * Subscribed before the start, for what the engine tells while it starts
     * (`bundle-preload`), which a subscription made on the app it answers with
     * would come too late for.
     *
     * @type {Map<string, Set<(payload: any) => void>>}
     */
    const handlers = new Map(Object.entries(wiring.on ?? {})
        .map(([name, handler])=>[name, new Set([handler])]));
    /** The frame's own pixels, which is the space a pointer position lives in. */
    let frame = { width: canvas?.width ?? 0, height: canvas?.height ?? 0 };
    let frames = 0;
    let gone = false;
    /** @type {() => void} */
    let over = ()=>{};
    /** Settles once the app is disposed of, or its engine failed. @type {Promise<void>} */
    const disposed = new Promise(resolve=>{
        over = resolve;
    });
    /** Why the worker went, told to every request after it, not only those waiting then. */
    let goneWhy = /** @type {Error & { reason?: string }} */ (new Error(''));
    /** What is asked once it went, refused with why. @param {string} what */
    const refused = what=>Object.assign(
        new Error(`${what}: the worker is gone (${goneWhy.message})`),
        goneWhy.reason === undefined ? {} : { reason: goneWhy.reason });

    /**
     * @param {string} method
     * @param {unknown[]} [args]
     * @param {any[]} [handOver]
     * @returns {Promise<any>}
     */
    const request = (method, args = [], handOver = [])=>new Promise((resolve, reject)=>{
        if (gone)
        {
            reject(refused(method));
            return;
        }
        // Only start precedes the run's link.
        if (method !== 'start')
        {
            traffic.request++;
            onLink(link=>{
                (TELLS.test(method) ? callInParts(link, 'engine', 'told', [method, args])
                    : link.call('engine', 'request', [method, args])).then(value=>{
                    traffic.answer++;
                    resolve(value);
                }, e=>reject(gone ? refused(method) : e));
            });
            return;
        }
        const id = nextId++;
        pending.set(id, { resolve, reject });
        try
        {
            send({ type: 'request', id, method, args }, handOver);
        }
        catch (e){
            // cold: a start the browser would not send.
            pending.delete(id);
            throw e;
        }
    });

    /** @param {import('./messages.js').Failure} failure */
    const rebuild = failure=>Object.assign(new Error(failure.message), {
        reason: failure.reason,
        traceText: failure.traceText,
        stack: failure.stack ?? undefined,
    });

    /** @param {Error} why */
    const abandon = why=>{
        gone = true;
        goneWhy = why;
        if (!/disposed/.test(why.message))
        {
            // The engine's own thread failed while the page goes on: said, not only
            // handed to whatever request happened to be waiting.
            console.error(why);
        }
        for (const [id, waiting] of pending)
        {
            pending.delete(id);
            waiting.reject(why);
        }
        // What waits on the link fails with it.
        pageLink?.close();
    };

    /**
     * What the page asked of the engine and did not happen, said as the engine says a
     * loss: to the page's `loss` handlers, or on the console where none listens. Not once
     * the worker is gone: that was said (`abandon`).
     *
     * @param {string} what @returns {(e: unknown) => void}
     */
    const pageLoss = what=>e=>{
        if (gone)
        {
            return;
        }
        const payload = { api: 'page', detail: `${what}: ${errorText(e)}` };
        const listening = handlers.get('loss');
        if (listening === undefined || listening.size === 0)
        {
            console.error(`bottlify: ${payload.detail}`);
            return;
        }
        for (const handler of listening)
        {
            handler(payload);
        }
    };

    // The log keeper: a worker that owns the log, so this thread holds no
    // reader and polls nothing. Every read below is a request to it, and the
    // memory the engine publishes crosses to it as a share, not a copy.
    /** The block of the current process, for a consumer wanting its own reader. */
    /** @type {any} */
    let latestLog = null;
    /** @type {import('@bottlify/cellar').Link | null} */
    let keeperLink = null;
    let keeperGone = false;
    /** Ends the watch for stops (`sleeps`). @type {(() => void) | null} */
    let watching = null;
    /** The run's tables, read where they lie on this thread: it keeps no record. */
    const near = serveKeeper(null, { records: false });
    /**
     * The keeper, once the journal's records were read: none while nobody reads them. In Safari
     * a thread that sleeps keeps every function's first machine code, and this one slept all of
     * a game.
     *
     * @type {ReturnType<typeof openKeeper> | null}
     */
    let keeper = null;
    /** What it is handed as it opens: both ends of its link, the block, the processes' tables. */
    /** @type {{ a: any, b: any } | null} */
    let keeperEnds = null;
    /** @type {unknown[] | null} */
    let block = null;
    /** @type {Map<number, unknown>} */
    const tables = new Map();
    /** The keeper opened, and its link, over what the run is by now. */
    const openLog = ()=>{
        if (keeperLink !== null || keeperEnds === null || keeperGone)
        {
            return;
        }
        keeper ??= openKeeper(givenKeeper, e=>{
            keeperGone = true;
            keeperLink?.close();
            pageLoss('the log keeper failed')(e?.message ?? e);
        });
        keeper.join(keeperEnds.b);
        const side = linkSide({ handlers: {}, lost: pageLoss('the log keeper\'s link') });
        const link = side.open(openLink(keeperEnds.a, side.handlers));
        link.serve().catch(pageLoss('the log keeper\'s link stopped'));
        keeperLink = link;
        const failed = pageLoss('the log keeper took no block');
        block && link.call('keeper', 'attach', block).catch(failed);
        // cold: once a run.
        for (const handed of tables)
        {
            link.call('keeper', 'process', handed).catch(failed);
        }
    };

    /**
     * @param {string} name
     * @param {unknown[]} [args]
     * @returns {Promise<any>}
     */
    const ask = (name, args = [])=>new Promise((resolve, reject)=>{
        if (gone)
        {
            reject(refused(`log.${name}`));
            return;
        }
        if (!JOURNAL_READS.has(name))
        {
            resolve(near.read(name, args));
            return;
        }
        openLog();
        if (keeperGone || keeperLink === null)
        {
            reject(new Error(`${name}: the keeper is gone`));
            return;
        }
        keeperLink.call('keeper', 'request', [name, args]).then(resolve, e=>reject(keeperGone
            ? new Error(`${name}: the log keeper was disposed`) : e));
    });

    /** The run's sound table, where it came after the start (`sound-table`, `id: 'run'`). @type {Uint8Array | null} */
    let runTable = null;
    /** @param {string} name @param {unknown} payload */
    const told = (name, payload)=>{
        traffic.event++;
        const table = /** @type {{ id?: unknown, table?: Uint8Array }} */ (payload);
        if (name === 'sound-table' && table?.id === 'run' && table.table)
        {
            runTable = table.table;
        }
        if (name === 'frame')
        {
            const shown = /** @type {import('./messages.js').FramePayload} */ (payload);
            frame = { width: shown.width, height: shown.height };
            frames = shown.presented;
        }
        for (const handler of handlers.get(name) ?? [])
        {
            handler(payload);
        }
    };
    const receive = (/** @type {{ data: import('./messages.js').FromEngine }} */ { data })=>{
        const message = data;
        traffic[message.type]++;
        if (message.type === 'answer')
        {
            const waiting = pending.get(message.id);
            if (!waiting)
            {
                return;
            }
            pending.delete(message.id);
            if (message.error)
            {
                waiting.reject(rebuild(message.error));
            }
            else
            {
                waiting.resolve(message.result);
            }
            return;
        }
        if (message.type === 'event')
        {
            // One holding shared memory, posted so it arrives as that memory.
            told(message.name, message.payload);
            return;
        }
        if (message.type === 'page-link')
        {
            const memory = /** @type {WebAssembly.Memory} */ (message.end.memory);
            leaving = ()=>sayLeaving(memory, message.leaving);
            watching?.();
            watching = message.sleeps ? watchStalls({ memory, at: message.sleeps,
                work: limit=>request('debug.work', [limit]),
                shown: framesByClock(memory, message.sleeps), say: line=>{
                    console.warn(`stall: ${line}`);
                    request('note', ['stall', line]).catch(()=>{});
                } }) : null;
            // The first journal can already be waiting when the page begins serving.
            keeperLink?.close();
            keeperLink = null;
            keeperEnds = message.keeper;
            block = null;
            // cold: once a run.
            tables.clear();
            /** @param {unknown} places @param {number} base */
            const journal = async(places, base)=>{
                latestLog = journalPlaces(places, message.end.memory);
                near.attach(places, base, message.end.memory);
                if (block !== null)
                {
                    // Another block over one nobody read: what that holds is read out first.
                    traffic['log-memory']++;
                    openLog();
                }
                block = [places, base, message.sleeps];
                keeperGone || await keeperLink?.call('keeper', 'attach', block);
            };
            /** @param {number} id @param {unknown} places  null as it goes */
            const process = async(id, places)=>{
                // cold: as a process comes or goes.
                places ? tables.set(id, places) : tables.delete(id);
                near.process(id, places, message.end.memory);
                keeperGone || await keeperLink?.call('keeper', 'process', [id, places]);
            };
            pageLink?.close();
            const link = openPageEnd(message.end, told, pageLoss('the engine link'), journal,
                process);
            pageLink = link;
            for (const use of beforeLink.splice(0))
            {
                use(link);
            }
        }
    };
    const failed = (/** @type {any} */ event)=>{
        release(new Error(`the engine worker failed: ${event?.message ?? event}`));
    };

    // Whether anybody is looking: engine pacing, never something the guest is
    // told. Posted once now and on every change, from the page that knows.
    const page = /** @type {any} */ (globalThis).document;
    /** @type {(() => void) | null} */
    let stopWatching = null;
    /** @type {ReturnType<typeof createDomInput> | null} */
    let dom = null;
    /** @type {Map<(handle: number, text: string) => void, () => void>} */
    const sinks = new Map();

    /** @type {import('./messages.js').Started['audio']} */
    let audio = null;
    const sound = ()=>{
        if (!audio)
        {
            throw gone ? refused('audio') : new Error('this run has no sound output');
        }
        return audio;
    };
    const stopInput = ()=>{
        stopWatching?.();
        stopWatching = null;
        dom?.detach();
        dom = null;
    };
    // The worker stays with its canvas. Leaving either handler installed
    // would keep the previous run's links and log reachable for that long.
    /** @param {Error} why */
    const release = why=>{
        if (gone)
        {
            return;
        }
        if (worker.onmessage === receive)
        {
            worker.onmessage = null;
        }
        if (worker.onerror === failed)
        {
            worker.onerror = null;
        }
        stopInput();
        keeperGone = true;
        try
        {
            abandon(why);
        }
        finally
        {
            watching?.();
            watching = null;
            keeperLink?.close();
            keeper?.close();
            near.close();
            keeperEnds = block = null;
            // cold: once a run.
            tables.clear();
            pageLink = null;
            // It holds the memory of the run, which a page may keep the app of.
            leaving = null;
            keeperLink = null;
            latestLog = null;
            runTable = null;
            audio = null;
            beforeLink.length = 0;
            handlers.clear();
            sinks.clear();
            over();
        }
    };
    worker.onmessage = receive;
    worker.onerror = failed;
    /** @type {import('./messages.js').Started} */
    let started;
    let running = false;
    try
    {
        if (page && typeof page.addEventListener === 'function')
        {
            let stopMeasuring = ()=>{};
            const tellRefreshes = (/** @type {number} */ ms)=>tell('refreshes', ms);
            const tellSeen = ()=>{
                tell('visibility', Boolean(page.hidden));
                // Measured each time it is seen: it may be on another display by then.
                stopMeasuring();
                stopMeasuring = measureRefresh(page.hidden ? null : page.defaultView,
                    tellRefreshes);
            };
            tellSeen();
            page.addEventListener('visibilitychange', tellSeen);
            // A browser's graphics process may keep what no one destroyed after the tab is gone.
            // Nothing else of the run is let go of: the browser ends its threads meanwhile. A page
            // it keeps to come back to is told of no end after this, so its device goes as well,
            // and a run come back to is over.
            const view = page.defaultView;
            const left = ()=>leaving?.();
            const back = (/** @type {any} */ event)=>{
                event.persisted && release(Object.assign(new Error('the page was left, and the'
                    + ' picture of its program let go of then: it is to be started again'),
                { reason: 'page-left' }));
            };
            view?.addEventListener('pagehide', left);
            view?.addEventListener('pageshow', back);
            stopWatching = ()=>{
                stopMeasuring();
                page.removeEventListener('visibilitychange', tellSeen);
                view?.removeEventListener('pagehide', left);
                view?.removeEventListener('pageshow', back);
            };
        }

        // How the page shows them is the page's alone.
        const { shownBy = runsJavaScriptCore() ? 'bitmap' : 'canvas', ...device }
            = options.device ?? {};
        const asked = options.device ? { ...options, device } : options;
        const pictures = canvas && shownBy === 'bitmap' ? installBitmaps(canvas) : null;
        const port = pictures?.port ?? null;
        const offscreen = pictures?.canvas ?? canvas?.transferControlToOffscreen?.() ?? canvas
            ?? null;
        const moved = [...transfer, ...((!worker.startLocal || transfer.length)
            && offscreen && offscreen !== canvas ? [offscreen, ...port ? [port] : []] : [])];
        started = await sentAgain(given=>request('start', [given, offscreen, port], moved), asked);

        running = true;
        // The engine subscribed for what was asked before the start: an event it
        // told while the program was loaded (`layer-needed`) is kept for its first
        // subscriber, and is heard now.
        for (const name of handlers.keys())
        {
            if (name !== 'frame')
            {
                request('on', [name])
                    .catch(pageLoss(`the engine's ${name} events were not asked for`));
            }
        }

        audio = started.audio;
    }
    catch (e){
        // If attaching the keeper failed after a successful start, retire
        // the program before giving this worker back to the next start.
        if (running && pageLink && !gone)
        {
            await request('dispose').catch(pageLoss('disposing after a refused start'));
        }
        release(new Error('the failed start was disposed'));
        throw e;
    }
    const capacity = options.log?.capacity || MIRROR_CAPACITY;

    /** What an exit left behind, once there has been one. @type {any} */
    let left = null;

    return {
        disposed,
        /**
         * Runs the program to completion. Resolves with its exit code once
         * this side's last relay to the keeper is done, so the keeper holds
         * the tail when this resolves.
         *
         * @param {{ maxTurns?: number, timeoutMs?: number | null }} [runOptions]
         * @returns {Promise<number>}
         */
        async run(runOptions){
            if (!collect)
            {
                left = await request('run', [runOptions]);
                return left.code;
            }
            // The link and a transferred volume can arrive in either order. Listen
            // before asking, and release both waits on disposal or a failed run.
            const id = nextId++;
            const volume = new Promise((resolve, reject)=>pending.set(id, { resolve, reject }));
            try
            {
                const report = request('run', [runOptions, id]).then(result=>{
                    if (!result.transferred)
                    {
                        pending.get(id)?.resolve([]);
                    }
                    return result;
                });
                const [result, buffers] = await Promise.all([report, volume]);
                left = { ...result, files: receivedVolume(result.files, buffers) };
                return left.code;
            }
            finally
            {
                pending.delete(id);
            }
        },
        pause: ()=>request('pause'),
        resume: ()=>request('resume'),
        stop: ()=>request('stop'),
        /**
         * Answers the message box the page was shown, with the id of the
         * button the person pressed. The thread parked inside MessageBox
         * resumes with it; a box nobody answers stays up.
         *
         * @param {number} id @param {number} button
         * @returns {Promise<boolean>} whether a box was standing under that id.
         */
        answerMessageBox: (id, button)=>request('answerMessageBox', [id, button]),
        /**
         * Every layer's table, or one layer's by name: the cold description of
         * where the engine stands, and the only way to see a layer that
         * publishes no table of its own.
         *
         * Deliberately a request, and deliberately not for a poll -- answering
         * it is the engine's thread describing itself instead of running the
         * program. What a poll wants is under `log`, read here.
         *
         * @param {string} [layer]
         * @returns {Promise<any[]>}
         */
        diagnostics: layer=>request('diagnostics', layer === undefined ? [] : [layer]),
        /**
         * Everything the engine can say about the run in one answer -- every
         * layer's diagnostics, the phase profile, the last frames, where the
         * machine stands, the threads, the guest's time by module and its code
         * around the hottest addresses -- for a report saved with one click.
         * A request, not for polling.
         *
         * @returns {Promise<any>}
         */
        report: ()=>request('report'),
        /** Messages by kind since the start, both ways. */
        traffic: ()=>({ ...traffic }),
        /** @returns {Promise<string>} */
        trace: ()=>request('trace'),
        /** The volume as the program sees it (the local controller's `files`), asked of the worker. */
        files: {
            /** @param {string} path @returns {Promise<any[]>} */
            list: path=>request('files.list', [path]),
            /** @param {string} path @returns {Promise<Uint8Array>} */
            read: path=>request('files.read', [path]),
            /** @param {string} path @returns {Promise<boolean>} */
            createDirectory: path=>request('files.createDirectory', [path]),
            /** @param {string} path @returns {Promise<boolean>} */
            remove: path=>request('files.remove', [path]),
            /** @param {string} path @param {Uint8Array} bytes @returns {Promise<void>} */
            write: (path, bytes)=>request('files.write', [path, bytes]),
        },
        /**
         * The engine's debugging aids (its `app.debug`), every one of them,
         * asked of the worker by name: one written there is here as it is,
         * `app.debug.pick()` or `app.debug.maxDraws(400)`, each answering a
         * promise of what it answers there.
         *
         * @type {Record<string, (...args: any[]) => Promise<any>>}
         */
        debug: new Proxy({}, {
            get: (_, name)=>(typeof name === 'string' && name !== 'then'
                ? (/** @type {any[]} */ ...args)=>request(`debug.${name}`, args)
                : undefined),
        }),
        /** @returns {Promise<{ count: number, history: import('./messages.js').Presented[] | null,
         *     notRecorded?: string }>}  no history where the graphics worker shows the frames */
        presented: ()=>request('presented'),
        frameClock: ()=>request('frameClock'),

        /**
         * An engine's account of where the guest ran, by address, weighted by
         * the instructions retired there, where it keeps one. The same surface
         * the local controller offers, because the run worth profiling is the
         * one a page drives.
         *
         * Costs a call per compiled block while it is kept, so it is started for
         * a measurement and stopped after.
         */
        guestProfile: {
            /** @returns {Promise<boolean>} */
            available: ()=>request('guestProfile.available'),
            /** @returns {Promise<{ counters: Record<string, number>,
             *     opcodes: { kind: string, is0f: boolean, opcode: number, isMem: boolean,
             *         group: number, count: number }[] } | null>} */
            instructionStats: ()=>request('guestProfile.instructionStats'),
            /**
             * @param {{ keepCode?: boolean }} [how] Kept code makes the account
             *     the interpreter's own instructions.
             * @returns {Promise<boolean>}
             */
            start: how=>request('guestProfile.start', [how]),
            /** @returns {Promise<{ entries: { address: number, instructions: number,
             *     hits: number }[], dropped: number } | null>} */
            read: ()=>request('guestProfile.read'),
            /** @returns {Promise<void>} */
            stop: ()=>request('guestProfile.stop'),
        },
        /** Frames shown, as of the last frame event. */
        frames: ()=>frames,

        /**
         * @param {string} name
         * @param {(payload: any) => void} handler
         * @returns {() => void}
         */
        on(name, handler){
            let set = handlers.get(name);
            if (!set)
            {
                set = new Set();
                handlers.set(name, set);
                if (name !== 'frame')
                {
                    request('on', [name]).catch(
                        pageLoss(`the engine's ${name} events were not asked for`));
                }
            }
            set.add(handler);
            return ()=>set?.delete(handler);
        },

        /**
         * What the program writes to its standard handles, as it writes it.
         *
         * @param {(handle: number, text: string) => void} sink
         */
        attachLog(sink){
            /** @param {{ handle: number, text: string }} payload */
            const handler = payload=>sink(payload.handle, payload.text);
            sinks.set(sink, this.on('output', handler));
        },
        /** @param {(handle: number, text: string) => void} sink */
        detachLog(sink){
            sinks.get(sink)?.();
            sinks.delete(sink);
        },

        log: {
            /**
             * The block of the current process, for a consumer that wants a
             * reader of its own. It follows a replacement: the page is handed
             * the next block and forwards it to the keeper, and this is the
             * latest one.
             *
             * A consumer that wants to follow the log rather than build a
             * reader over one block asks the keeper instead.
             */
            memory: ()=>latestLog,

            /**
             * The newest `count` records, asked for in as many answers as they take: one is no
             * longer than the link gathers with no room elsewhere.
             *
             * @param {number} [count]
             */
            async recent(count = 100){
                /** @type {any[]} */
                let records = await ask('recent', [count]);
                for (let more = records; more.length > 0 && records.length < count;)
                {
                    more = await ask('recent', [count - records.length, records[0].sequence]);
                    records = [...more, ...records];
                }
                return records;
            },
            /** @param {number} [since] @param {number} [limit] */
            drain: (since = 0, limit = 1000)=>ask('drain', [since, limit]),
            /**
             * A level is the writer's gate, so changing one is a request to
             * the engine: only the thread that keeps a record can be told what
             * to keep.
             *
             * @param {string} category @param {string | number} level
             */
            setLevel: (category, level)=>request('log.setLevel', [category, level]),
            /** @param {string | number} level */
            setDefaultLevel: level=>request('log.setDefaultLevel', [level]),
            // The same list the engine answers with. Kept here because the
            // page offers the filter before a run exists to be asked.
            areas: ()=>[
                ...['cpu', 'gpu', 'audio', 'video', 'input', 'net', 'com']
                    .map(area=>`call.${area}`),
                'input.press',
                'input.message',
            ],

            /** @param {number} [worst] */
            profile: async worst=>{
                const profile = await ask('profile', [worst ?? 5]);
                return profile.frames > 0 ? profile : { notMeasured: NO_TIMED_FRAME };
            },
            /** @param {number} [count] */
            frames: count=>ask('frames', [count ?? 240]),
            /**
             * The last `count` frames' drops, each told why, and the rates of
             * the slowest frames (`frame-drops.js`), read on this thread.
             *
             * @param {number} [count]
             */
            drops: async count=>frameDrops(await ask('frames', [count ?? 1000])),
            /** @param {string} layer */
            counters: layer=>ask('counters', [layer]),
            /**
             * The run's memory by zone - the guest's, the translation's, the
             * heaps' - read where the run keeps it: null before the engine has
             * published any (`docs/core/api.md`).
             */
            zones: ()=>ask('zones'),
            /**
             * One published table, as the keeper read it: a snapshot of the
             * rows at the moment asked, not a view that keeps moving.
             *
             * @param {string} layer @param {string} name
             */
            table: (layer, name)=>ask('table', [layer, name]),
            /**
             * What a word id in a table means.
             *
             * @param {number} id
             */
            word: id=>ask('word', [id]),
            threads: ()=>ask('threads'),
            guestByModule: ()=>ask('guestByModule'),
            /**
             * What a view that follows the run reads once a second -- the
             * guest's instructions, every phase, the threads, the regions, the
             * hottest code, the hooks and the graphics figures -- cumulative
             * since the start, answered by the keeper from the published
             * tables (`docs/core/api.md`). Never a request to the engine.
             */
            live: ()=>ask('live'),
            /**
             * The journal itself: how much has been written, how much it
             * holds, how much was lapped before the keeper saw it, and how
             * much a level refused.
             */
            async stats(){
                // `written` is the last record's sequence plus one rather than
                // a counter of its own: the sequence is what the ring
                // publishes, and one decoded record is the cost of asking.
                const [tail, lost, rejected] = await Promise.all([
                    ask('recent', [1]),
                    ask('lost'),
                    ask('rejected'),
                ]);
                return {
                    written: tail.length > 0 ? tail[0].sequence + 1 : 0,
                    capacity,
                    lost,
                    rejected,
                };
            },
        },

        soundOutput(){
            const { output } = sound();
            if (!output)
            {
                throw new Error('this run has no sound output');
            }
            return output;
        },
        audio: {
            /** `{ table }` or `{ control, samples }`; see `Started` in messages.js. */
            memory: ()=>sound().memory ?? (runTable ? { table: runTable } : null),
            format: ()=>{
                const { sampleRate, channels } = sound();
                return { sampleRate, channels };
            },
        },
        adapter: started.adapter,

        /**
         * Input: the page captures, the worker consumes. Keyboard and mouse
         * are the only browser signals that cross, and they cross as the
         * router's own events; the worker never sees a DOM event.
         */
        input: {
            /**
             * @param {any} viewport
             * @param {{ pointerLock?: boolean }} [mode]
             */
            attach(viewport, mode){
                dom?.detach();
                dom = createDomInput({
                    canvas: viewport,
                    pointerLock: mode?.pointerLock ?? false,
                    send: event=>tell('input', event),
                    // The page's canvas is a placeholder once its control is
                    // transferred, and its size attributes stay where the
                    // page left them; the frame's size is what the worker said.
                    resolution: ()=>frame,
                });
                request('input.attach').catch(pageLoss('the input was not attached'));
                return dom;
            },
            detach(){
                dom?.detach();
                dom = null;
                request('input.detach').catch(pageLoss('the input was not detached'));
            },
            /** @param {import('../layers/input/router.js').HostInputEvent} event */
            send(event){
                tell('input', event);
            },
            poll: ()=>dom?.poll(),
            showKeyboard: ()=>dom?.showKeyboard() ?? false,
            hideKeyboard: ()=>dom?.hideKeyboard(),
            keyboardShown: ()=>dom?.keyboardShown() ?? false,
        },

        /**
         * What the program wrote, as of its exit. Synchronous, like the local
         * controller's, because it is read the moment the run reports an
         * exit; before that there is nothing to read.
         */
        session: {
            export(){
                if (!left)
                {
                    throw new Error('the program has not exited yet');
                }
                return left.files.map(wholeOnDemand);
            },
        },
        registry: ()=>({
            toJSON(){
                if (!left)
                {
                    throw new Error('the program has not exited yet');
                }
                return left.registry;
            },
        }),
        /** The libraries the engine synthesises as Windows' own, as of the exit. */
        systemLibraries(){
            if (!left)
            {
                throw new Error('the program has not exited yet');
            }
            return left.systemLibraries ?? [];
        },

        /** @returns {Promise<boolean>}  whether its worker has nothing of the canvas to keep */
        async dispose(){
            if (gone)
            {
                return false;
            }
            try
            {
                stopInput();
                return await request('dispose');
            }
            finally
            {
                release(Object.assign(new Error('the engine was disposed'),
                    { reason: 'disposed' }));
            }
        },
    };
}
