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
 * the port, and answers when the worker answers -- so `diagnostics()` is a
 * promise here, and `run()` settles when the program has ended.
 *
 * The log is asked for, not read here. The engine publishes its journal and
 * its tables into shared memory; a worker of its own -- the keeper -- is
 * handed that block, polls it before it laps, keeps the history, works out the
 * derived views, and answers every read this page makes. Nothing a reader does
 * reaches the engine's thread, and this thread holds no reader and no poll of
 * its own: it is a relay between whoever calls `app.log.*` and the keeper.
 */

import { createDomInput } from '../layers/input/dom.js';
import { attachOver, serveKeeper, MIRROR_CAPACITY } from './keeper.js';
import { NO_TIMED_FRAME, frameDrops } from '../frame-drops.js';
import { openPageEnd } from './page-link.js';
import { tellOpen } from '../system/link-tell.js';
import { errorText } from '../system/error-text.js';
import { openLink } from '@bottlify/cellar';
import { linkSide } from '../system/run-link.js';

/**
 * A file of the exit as the worker sent it, in the volume's pieces, with the
 * `bytes` a reader of the whole file asks for made only then -- a program's
 * entry, a few megabytes. A bottle is packed from the pieces, a block at a
 * time, and a gigabyte archive file is never one buffer on either side.
 *
 * @param {{ path: string, size: number, pieces: (Uint8Array | null)[] }} file
 * @returns {{ path: string, size: number, pieces: (Uint8Array | null)[], bytes: Uint8Array }}
 */
function wholeOnDemand(file){
    /** @type {Uint8Array | null} */
    let whole = null;
    const unit = file.pieces.find(piece=>piece)?.length || file.size || 1;
    return /** @type {any} */ (Object.defineProperty({ ...file }, 'bytes', {
        enumerable: false,
        get: ()=>{
            if (!whole)
            {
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
 * The keeper, in a worker of its own. A test can hand in its own port instead
 * of a real worker; without `Worker` -- a thread-hosted run, a headless one --
 * the same keeper is served over a `MessageChannel` on this thread, which is
 * the engine's own fallback.
 *
 * @param {any} [given]
 * @returns {{ port: any, close: () => void }}
 */
function openKeeper(given){
    if (given)
    {
        return { port: given, close(){} };
    }
    if (typeof Worker === 'function')
    {
        const worker = new Worker(new URL('./log.worker.js', import.meta.url),
            { type: 'module' });
        return { port: worker, close: ()=>worker.terminate() };
    }
    const channel = new MessageChannel();
    const serving = serveKeeper(/** @type {any} */ (channel.port2));
    return {
        port: channel.port1,
        close(){
            serving.close();
            channel.port1.close();
            channel.port2.close();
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

/**
 * @param {RemoteAppOptions} wiring
 * @returns {Promise<any>} the controller, shaped like an AppController where
 *     it can be and answering with promises where it cannot
 */
export async function createRemoteApp(wiring){
    const { worker, options, canvas, transfer = [], keeper: givenKeeper } = wiring;
    let nextId = 1;
    /** @type {Map<number, { resolve: (value: any) => void, reject: (e: Error) => void }>} */
    const pending = new Map();
    /** What crossed, by kind: the cost of the page's own tooling, counted. */
    const traffic = { input: 0, request: 0, visibility: 0, answer: 0, event: 0, 'log-memory': 0,
        'page-link': 0 };
    /** @param {import('./messages.js').RequestMessage} message @param {any[]} [handOver] */
    const send = (message, handOver)=>{
        traffic.request++;
        worker.postMessage(message, handOver);
    };
    /**
     * The run's link to the engine (`page-link.js`), once the engine placed it;
     * what is asked or told before then waits for it, in order.
     *
     * @type {import('@bottlify/cellar').Link | null}
     */
    let pageLink = null;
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
     * @param {'input' | 'visibility'} kind @param {unknown} value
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
    /** Why the worker went, told to every request after it, not only those waiting then. */
    let goneWhy = '';

    /**
     * @param {string} method
     * @param {unknown[]} [args]
     * @param {any[]} [handOver]
     * @returns {Promise<any>}
     */
    const request = (method, args = [], handOver = [])=>new Promise((resolve, reject)=>{
        if (gone)
        {
            reject(new Error(`${method}: the worker is gone (${goneWhy})`));
            return;
        }
        // `start` and `run` are posted (`serve.js`); every other goes on the link.
        if (method !== 'start' && method !== 'run')
        {
            traffic.request++;
            onLink(link=>{
                link.call('engine', 'request', [method, args]).then(value=>{
                    traffic.answer++;
                    resolve(value);
                }, e=>reject(gone ? new Error(`${method}: ${goneWhy}`) : e));
            });
            return;
        }
        const id = nextId++;
        pending.set(id, { resolve, reject });
        send({ type: 'request', id, method, args }, handOver);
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
        goneWhy = why.message;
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
    const keeper = openKeeper(givenKeeper);
    /** The block of the current process, for a consumer wanting its own reader. */
    /** @type {any} */
    let latestLog = null;
    /**
     * The run's link to the keeper (`page-link.js`): the page's end, and the
     * keeper's, handed to it with the run's first block. What is asked before
     * it waits for it, in order.
     *
     * @type {import('@bottlify/cellar').Link | null}
     */
    let keeperLink = null;
    /** The keeper's end, handed with the first block; and the page's, which `keeperLink` opened. */
    /** @type {import('@bottlify/cellar').LinkEnd | null} */
    let keeperEnd = null;
    /** @type {import('@bottlify/cellar').LinkEnd | null} */
    let keeperPageEnd = null;
    /** @type {((link: import('@bottlify/cellar').Link) => void)[]} */
    const beforeKeeper = [];
    let keeperGone = false;

    /**
     * @param {string} name
     * @param {unknown[]} [args]
     * @returns {Promise<any>}
     */
    const ask = (name, args = [])=>new Promise((resolve, reject)=>{
        if (gone || keeperGone)
        {
            reject(new Error(`${name}: the keeper is gone`));
            return;
        }
        /** @param {import('@bottlify/cellar').Link} link */
        const go = link=>{
            link.call('keeper', 'request', [name, args]).then(resolve, e=>reject(keeperGone
                ? new Error(`${name}: the log keeper was disposed`) : e));
        };
        if (keeperLink)
        {
            go(keeperLink);
        }
        else
        {
            beforeKeeper.push(go);
        }
    });

    /**
     * The frames or the profile of the process that presents, one read for
     * `frames`, `drops` and `profile`. With concurrency each process keeps its
     * own in its worker and the run's block holds none, so the engine asks the
     * process that presents (`presentingLog`); otherwise the keeper reads them
     * from the run's block. Null where no process has a frame to read.
     *
     * @param {'frames' | 'profile'} read @param {number} arg
     * @returns {Promise<any>}
     */
    const presenting = async(read, arg)=>{
        if ((options.concurrency ?? 1) > 1)
        {
            return request('debug.presentingLog', [read, arg]);
        }
        const answer = await ask(read, [arg]);
        const none = read === 'frames' ? answer?.length === 0 : answer?.frames === 0;
        return none ? null : answer;
    };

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
    worker.onmessage = (/** @type {{ data: import('./messages.js').FromEngine }} */ { data })=>{
        const message = data;
        traffic[message.type]++;
        if (message.type === 'log-memory')
        {
            // The next block of a rebuilt process: handed to the keeper over its
            // link, in order with the page's reads on it, so a read asked after
            // is answered from this block. The keeper finishes with the old one and
            // continues from where the sequence left off; records never cross.
            latestLog = message.memory;
            const { memory, sequenceBase } = message;
            /** @param {import('@bottlify/cellar').Link} link */
            const hand = link=>{
                attachOver(link, /** @type {import('@bottlify/cellar').LinkEnd} */ (keeperPageEnd),
                    memory, sequenceBase).catch(pageLoss('the log keeper was not handed the'
                    + ' next block'));
            };
            if (keeperLink)
            {
                hand(keeperLink);
            }
            else
            {
                beforeKeeper.push(hand);
            }
            return;
        }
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
            // The run's link, placed in its memory: what the engine tells comes on it,
            // and what was asked and told before it goes now, in order.
            pageLink?.close();
            const link = openPageEnd(message.end, told);
            pageLink = link;
            for (const use of beforeLink.splice(0))
            {
                use(link);
            }
            keeperLink?.close();
            const keeperSide = linkSide({ handlers: {}, lost: pageLoss('the log keeper\'s link') });
            const toKeeper = keeperSide.open(openLink(message.keeper.a, keeperSide.handlers));
            toKeeper.serve().catch(pageLoss('the log keeper\'s link stopped'));
            keeperLink = toKeeper;
            keeperPageEnd = message.keeper.a;
            keeperEnd = message.keeper.b;
            for (const go of beforeKeeper.splice(0))
            {
                go(toKeeper);
            }
        }
    };
    worker.onerror = (/** @type {any} */ event)=>{
        abandon(new Error(`the engine worker failed: ${event?.message ?? event}`));
    };

    // Whether anybody is looking: engine pacing, never something the guest is
    // told. Posted once now and on every change, from the page that knows.
    const page = /** @type {any} */ (globalThis).document;
    /** @type {(() => void) | null} */
    let stopWatching = null;
    if (page && typeof page.addEventListener === 'function')
    {
        const tellSeen = ()=>tell('visibility', Boolean(page.hidden));
        tellSeen();
        page.addEventListener('visibilitychange', tellSeen);
        stopWatching = ()=>page.removeEventListener('visibilitychange', tellSeen);
    }

    const offscreen = canvas?.transferControlToOffscreen?.() ?? canvas ?? null;
    /** @type {import('./messages.js').Started} */
    const started = await request('start',
        [options, offscreen],
        [...transfer, ...(offscreen && offscreen !== canvas ? [offscreen] : [])]);

    // The engine subscribed for what was asked before the start: an event it
    // told while the program was loaded (`layer-needed`) is kept for its first
    // subscriber, and is heard now.
    for (const name of handlers.keys())
    {
        if (name !== 'frame')
        {
            request('on', [name]).catch(pageLoss(`the engine's ${name} events were not asked for`));
        }
    }

    // The first block, handed to the keeper.
    latestLog = started.log;
    keeper.port.postMessage({ type: 'attach', memory: started.log, sequenceBase: 0,
        link: keeperEnd });
    const capacity = options.log?.capacity || MIRROR_CAPACITY;

    /** What an exit left behind, once there has been one. @type {any} */
    let left = null;

    /** @type {ReturnType<typeof createDomInput> | null} */
    let dom = null;
    /** @type {Map<(handle: number, text: string) => void, () => void>} */
    const sinks = new Map();

    return {
        /**
         * Runs the program to completion. Resolves with its exit code once
         * this side's last relay to the keeper is done, so the keeper holds
         * the tail when this resolves.
         *
         * @param {{ maxTurns?: number }} [runOptions]
         * @returns {Promise<number>}
         */
        async run(runOptions){
            left = await request('run', [runOptions]);
            return left.code;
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
        /** @returns {Promise<{ count: number, history: import('./messages.js').Presented[] }>} */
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

            /** @param {number} [count] */
            recent: (count = 100)=>ask('recent', [count]),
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
            profile: async worst=>(await presenting('profile', worst ?? 5))
                ?? { notMeasured: NO_TIMED_FRAME },
            /** @param {number} [count] */
            frames: async count=>(await presenting('frames', count ?? 240)) ?? [],
            /**
             * The last `count` frames' drops, each told why, and the rates of
             * the slowest frames (`frame-drops.js`), read on this thread.
             *
             * @param {number} [count]
             */
            drops: async count=>frameDrops((await presenting('frames', count ?? 1000)) ?? []),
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
                const [tail, lost, own] = await Promise.all([
                    ask('recent', [1]),
                    ask('lost'),
                    ask('counters', ['log']),
                ]);
                return {
                    written: tail.length > 0 ? tail[0].sequence + 1 : 0,
                    capacity,
                    lost,
                    rejected: own.rejected ?? 0,
                };
            },
        },

        audio: {
            /** `{ table }` or `{ control, samples }`; see `Started` in messages.js. */
            memory: ()=>{
                if (!started.audio)
                {
                    throw new Error('this run has no sound output');
                }
                return started.audio.memory ?? (runTable ? { table: runTable } : null);
            },
            format: ()=>{
                if (!started.audio)
                {
                    throw new Error('this run has no sound output');
                }
                return { sampleRate: started.audio.sampleRate, channels: started.audio.channels };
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

        async dispose(){
            stopWatching?.();
            dom?.detach();
            dom = null;
            try
            {
                await request('dispose');
            }
            finally
            {
                abandon(new Error('the engine was disposed'));
                pageLink?.close();
                pageLink = null;
            }
            // The keeper is this side's to end, whatever the engine does: its
            // port is closed so a thread-hosted one stops polling, and every
            // request still waiting on it is refused rather than left hanging.
            keeperGone = true;
            keeperLink?.close();
            keeper.close();
        },
    };
}
