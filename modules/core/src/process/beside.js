/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ThreadRunsOn, serveWhileWaiting } from '@bottlify/cellar';
import { CapturedProgram } from './image-resources.js';
import { memoryRefused } from './memories.js';
import { FIRST_PROCESS_ID } from './process-layout.js';
import { createSyncObjects } from '../layers/kernel/internal/sync.js';
import { STILL_ACTIVE } from '../layers/kernel/internal/processes.js';
import { CACHE_CALLS } from './run-cache.js';
import { countersAt, figuresOf } from './figures.js';
import { toldFailure } from '../system/error-text.js';
import { tellOpen } from '../system/link-tell.js';
import { callInParts } from '../system/answer-parts.js';
import { linkSide } from '../system/run-link.js';
import { translatorSender } from '../system/translator-loans.js';
import { comHandlers } from '../com-link.js';
import { pipeHandlers } from '../system-pipes.js';
import { dropUnclaimed } from '../layers/win32/kernel32/pipes.js';
import { objectHandlers } from '../system-objects.js';
import { askSystem, systemHandlers } from '../system-link.js';
import { sharedRecords } from '../layers/cpu/internal/translation-store.js';
import { storeHandlers } from '../layers/cpu/internal/store-link.js';
import { eventFrom, ownBytes } from '../system/events-across.js';
import { crossingFiles, handedFiles, inheritedOpen } from '../system/inherited-files.js';
import { placeGraphicsClient } from '../layers/graphics/remote/client-link.js';
import { processDisplay } from '../layers/graphics/remote/pictures.js';
import { surfacesThere } from '../layers/graphics/remote/screen-there.js';
import { openProcessWorker } from '../host/process-worker.js';
import { outlivedBy } from './outlived.js';
import { receiveResult } from './result.js';
import { LEFT_BEHIND } from './http-module.js';
import { teardown } from '../teardown.js';
import { diagnosticsSummary } from '../events.js';


/**
 * @typedef {{
 *     executable?: Uint8Array, transfer?: ArrayBuffer[],
 *     imagePlace?: import('../system/laid-image.js').BodiesPlace,
 *     imageRange?: { at: number, length: number }, built: () => void
 * }} WorkerImage
 */

/**
 * Keep a mutable file until the worker has built the process or stopped.
 * A private system program can transfer its buffer outright.
 * @template T
 * @param {Uint8Array | CapturedProgram | import('../system/laid-image.js').BodiesPlace} image
 * @param {boolean} owned
 * @param {(start: WorkerImage) => Promise<T>} use
 */
export async function withWorkerImage(image, owned, use){
    const capture = image instanceof CapturedProgram ? image : null;
    /** @type {WorkerImage} */
    const start = { built: ()=>capture?.dispose() };
    if (image instanceof CapturedProgram)
    {
        start.imageRange = { at: image.used ? image.at : 0, length: image.used };
    }
    else if (image instanceof Uint8Array)
    {
        start.executable = image;
        if (owned && image.buffer instanceof ArrayBuffer)
        {
            start.transfer = [image.buffer];
        }
    }
    else
    {
        start.imagePlace = image;
    }
    // Only a captured range needs cleanup on termination. Suspending
    // this frame for an ordinary file would retain the image parameter
    // until the worker exits, even after attach dropped start.executable.
    if (!capture)
    {
        return use(start);
    }
    try
    {
        return await use(start);
    }
    finally
    {
        capture.dispose();
    }
}

/**
 * beside - the processes a run starts beside its first: each in a worker of
 * its own or in this one, the facade speaking for whichever stands.
 */

/**
 * @param {Record<string, any>} deps  the parts of the process it works on, by the
 *     names `app.js` gives them; asked for, since they are made or set later:
 *     `audioMemory`, `current`, `imagePath`, `logSequence`, `own`, `runOptionsNow`
 */
export function processesBeside(deps){
    const {
        accounts, across, besides,
        bindLogLevels, build, claimHolder, classTable, dropHolder, endServices,
        events, facade, inWorker, processGone, sharedSound, lentConfig, mainLine,
        mediaInstance, names, newProcessIds, noteLogSequence, noticeExit, options, ownSound,
        presenter, replayLogLevels, retire,
        routedInput, runDesktop, runMachine, runWindows, serverImage, servers, servicesAcross,
        serving, standing, standingAcross, standingBeside, starting, system,
        translationPool, translationStore, runCache,
    } = deps;
    const {
        audioMemory, current, logSequence, own, runOptionsNow,
    } = deps;

    /**
     * The facade speaks for this process from now on, its input routed and a
     * tool's view of the windows and the screen the run's.
     *
     * @param {any} speaking
     */
    const stand = speaking=>{
        Object.assign(facade, speaking, own());
        facade.input = routedInput(speaking.input);
        if (speaking.debug)
        {
            // The first process by its id is the page's own line's, not the
            // facade's: that speaks for the child started last, and a run whose
            // program waits on its children read the child's tables twice.
            const firstProcess = ()=>mainLine.current;
            facade.debug = { ...speaking.debug,
                windows: ()=>runWindows() ?? speaking.debug.windows(),
                desktop: ()=>runDesktop(()=>speaking.debug.desktop()),
                /** @param {string | string[]} [wanted] */
                figures: (wanted = '')=>figuresOf(wanted, facade),
                accounts: ()=>own().accounts(),
                /** @param {number[]} [seconds] */
                memoryUse: seconds=>own().memoryUse(seconds),
                /** @param {number} [limit] */
                work: limit=>own().work(limit),
                // `diagnostics` answers for this process alone, and an
                // installer's work is often in a child its launcher started:
                // the run's processes, and any one's tables by its id.
                processes: ()=>[
                    { id: options.processId ?? FIRST_PROCESS_ID, image: options.imagePath ?? '' },
                    ...[...standingAcross].map(each=>({ id: each.id, image: each.image })),
                    ...[...standingBeside].map(each=>({ id: each.id, image: each.image,
                        beside: true })),
                ],
                /** @param {number} id */
                diagnosticsOf: id=>{
                    if (id === (options.processId ?? FIRST_PROCESS_ID))
                    {
                        return firstProcess().debug.tables();
                    }
                    const child = [...standingAcross, ...standingBeside].find(each=>each.id === id);
                    return child ? child.diagnostics(true)
                        : Promise.reject(new Error(`no process ${id} stands`));
                },
                /**
                 * The counters of a process in a worker of its own, read where they
                 * lie: it is not asked. Null for any other, and before it has them.
                 *
                 * @param {number} id
                 */
                countersOf: async id=>[...standingAcross].find(each=>each.id === id)
                    ?.counters() ?? null,
                /**
                 * Bytes of a process's memory by its id, the first's, one
                 * running beside it or one in a worker of its own (asked across
                 * its link): an OVERLAPPED a program polls, a buffer it waits
                 * on, a loop a profile named.
                 *
                 * @param {number} id @param {number} address @param {number} length
                 */
                readOf: (id, address, length)=>{
                    const child = [...standingAcross, ...standingBeside].find(each=>each.id === id);
                    if (child)
                    {
                        return child.read(address, length);
                    }
                    if (id === (options.processId ?? FIRST_PROCESS_ID))
                    {
                        return firstProcess().debug.read(address, length);
                    }
                    throw new Error(`no process ${id} stands`);
                },
                /**
                 * A watch in front of a routine of a process by its id (`hook`):
                 * the first's, or one running beside it, where a compiler or a
                 * setup's helper does the work.
                 *
                 * @param {number} id @param {number} address @param {any} how
                 */
                hookOf: (id, address, how)=>{
                    if (id === (options.processId ?? FIRST_PROCESS_ID))
                    {
                        return firstProcess().debug.hook(address, how);
                    }
                    const child = [...standingBeside].find(each=>each.id === id);
                    if (!child)
                    {
                        throw new Error(`no process ${id} stands beside`);
                    }
                    return child.hook(address, how);
                } };
        }
    };

    /**
     * The events the exits of processes in workers of their own set, made
     * here, where the run's directory of processes is: nothing blocks on this
     * table itself, since every thread that waits on one of them is woken by
     * its own scheduler (`sync.js`).
     */
    const processEvents = createSyncObjects({ scheduler: {
        block(){
            throw new Error('process events: a wait here is a thread\'s own, never a block');
        },
        wake(){},
        onTimeout(){},
    } });

    /**
     * A process in a worker of its own as the run's directory lists it: what
     * OpenProcess in any process of the run finds by its id, a wait on it
     * waits for, and GetExitCodeProcess reads.
     *
     * @param {any} request
     */
    const listedAcross = request=>({ kind: 'process', id: request.id,
        threadId: request.threadId ?? request.id + 1, imagePath: request.imagePath ?? '',
        commandLine: request.commandLine ?? '', parentId: request.parentId ?? 0,
        suspended: false, started: true, completed: false, exitCode: STILL_ACTIVE,
        exited: processEvents.createEvent({ runOwned: true, manualReset: true, signalled: false,
            name: `process ${request.id}` }) });

    /**
     * Runs a child in a worker of its own: its machine there, the run's
     * system half answered from here across a link (`system-link.js`), its
     * output the run's. Its exit code is the answer.
     *
     * @param {{ readImage: (path: string) => Promise<Uint8Array
     *     | CapturedProgram | import('../system/laid-image.js').BodiesPlace | null>,
     *     sound: () => any, server?: boolean }} from
     *     Where its image is read and the sound output it shares. A COM server's
     *     exit code does not become the run's. Borrowed image buffers stay here.
     * @param {any} request @param {WorkerImage} image
     * @param {{ link: import('@bottlify/cellar').Link | null, code: number | null,
     *     opened?: () => void, left?: (code: number) => void,
     *     lastEnded?: (code: number) => void }} [reach]
     *     how its parent's TerminateProcess reaches it: given its link once
     *     there is one, and the code it was ended with before then
     * @returns {Promise<{ code: number, diagnostics?: any, accounts?: any,
     *     systemLibraries?: string[] }>}
     *     its exit code, its layers' diagnostics as it ended, and the system
     *     libraries it knew
     */
    const runAcross = async(from, request, image, reach)=>{
        // Its classes, served to and from every other process of the run.
        const com = comHandlers(/** @type {any} */ (classTable), {
            call: (method, args)=>link.call('com', method, args),
            launch: serverAcross,
        });
        // The run's pipes as it reaches them: the ends it inherits and every
        // one it makes or opens, served here among every other process's, in
        // the run's namespace.
        const { dispose: forgetPipes, described: pipeEnds, pipes, inherit: inheritPipe } =
            pipeHandlers(options.run, request.inheritedHandles, system.namedObjects,
                (api, detail)=>events.emit('divergence', { api, detail }));
        // In the run's directory of processes, where another process opens it
        // by id, unless its parent here put it there already.
        const directory = system.processDirectory;
        const listed = directory && !directory.has(request.id) ? listedAcross(request) : null;
        if (directory && listed)
        {
            directory.set(request.id, listed);
        }
        const { dispose: forgetObjects, join: joinNames, ...objects } = objectHandlers({
            table: system.namedObjects, run: options.run,
            processes: system.processDirectory,
            wake: (threadId, token)=>void tellOpen(link, 'kernel', 'wake', [threadId, token]) });
        /**
         * Its worker, once open: what the pool lends a process there through.
         *
         * @type {{ worker: import('../host/process-worker.js').ProcessWorker | null }}
         */
        const lending = { worker: null };
        /** The processes beside it in its worker the run's pool lends to, by id. */
        const lentBeside = new Set();
        /** The processes whose windows it answers for, by id: detached as it goes. @type {Set<number>} */
        const windowsAcross = new Set();
        /** Those whose memory the volume's changes are told in, by id. @type {Set<number>} */
        const changesAcross = new Set();
        // Its owners of the run's cache, numbered here and let go of with it.
        const cacheAcross = runCache.across();
        /** What it holds of the run's memory, should it be killed. */
        const outlived = outlivedBy(options.run, runCache.pageFile,
            detail=>events.emit('loss', { api: 'process',
                detail: `process ${request.id}: ${detail}` }));
        /** Settled once its worker has built its machine, or has ended without. */
        const built = settled();
        /**
         * Its side of the link the run's memory placed as it attached the worker (Cellar's
         * `attach`), answering with these handlers from then on.
         *
         * @type {import('@bottlify/cellar').Link}
         */
        let link;
        const handlers = {
            ...systemHandlers(/** @type {any} */ (system),
                (target, method, args)=>askSystem(link, options.run, target, method, args),
                windowsAcross, changesAcross),
            ...objects,
            com: com.handlers,
            pipes,
            // The run's translation store, which only this thread can hold open.
            ...translationStore ? storeHandlers(translationStore) : {},
            // The run's cache, whose keeper only this thread runs.
            ...cacheAcross.handlers,
            process: {
                space: outlived.space,
                thread: outlived.thread,
                output: (/** @type {number} */ handle, /** @type {string} */ text)=>
                    events.emit('output', { handle, text }),
                built: ()=>{
                    image.built();
                    built.settle();
                },
                /** Its program ended and left others running in its worker, which stays for
                 * them: over for whoever waits on it. @param {number} code */
                left: code=>{
                    ended = code;
                    reach?.left?.(code);
                    if (listed)
                    {
                        listed.exitCode = code >>> 0;
                        listed.completed = true;
                        processEvents.setEvent(listed.exited);
                    }
                },
                /** The last of those it left has. @param {number} code */
                lastEnded: code=>reach?.lastEnded?.(code),
                /** Where its figures lie, null once they do not. @param {unknown} places */
                tables: places=>{
                    held.tables = places;
                    events.emit('process-tables', { id: request.id, places });
                },
            },
            // Everything else that happens to it, for the page subscribed here.
            events: {
                emit: (/** @type {string} */ name, /** @type {any} */ payload)=>{
                    const heard = eventFrom(ownBytes(/** @type {any} */ (link), payload));
                    if (name === 'cursor')
                    {
                        system.cursors.report(request.id, heard);
                        return;
                    }
                    events.emit(name, heard);
                },
            },
            // A child it started beside itself in its worker, which the run had
            // no worker for: lent translators by the run's pool as any process
            // is, through its worker, named by its id.
            translators: {
                /** @param {number} id */
                add: id=>{
                    const through = lending.worker;
                    if (!translationPool || !through || lentBeside.has(id))
                    {
                        return false;
                    }
                    lentBeside.add(id);
                    translationPool.addProcess(id, translatorSender(link, through, id))
                        .catch(()=>{});
                    return true;
                },
                /** @param {number} id */
                remove: id=>{
                    if (lentBeside.delete(id))
                    {
                        translationPool?.removeProcess(id);
                    }
                },
            },
            // Its own children, which the run starts, counted with the rest.
            processes: {
                start: (/** @type {any} */ asked)=>startAcrossFor(link, asked, inheritPipe),
                terminate: (/** @type {number} */ id, /** @type {number} */ code)=>
                    terminateBeside({ id }, code),
                ask: (/** @type {number} */ id, /** @type {any} */ call)=>
                    askBeside({ id }, call),
            },
            // The parent's open files the child inherited: one position, the
            // parent's open's, which the child's reads and writes move.
            inherited: {
                /** @param {number} handle */
                position: handle=>inheritedOpen(request.inheritedHandles, handle)?.position ?? 0,
                /** @param {number} handle @param {number} at */
                setPosition: (handle, at)=>{
                    const open = inheritedOpen(request.inheritedHandles, handle);
                    if (open)
                    {
                        open.position = at;
                    }
                },
            },
        };
        // Its values whose length no protocol bounds - a report, a record of the store, a
        // value read - cross in places of the run's memory (`linkSide`).
        const side = linkSide({ handlers, lost: detail=>events.emit('loss',
            { api: 'process', detail: `process ${request.id}: ${detail}` }) });
        /** Its link served until it closes, once attached. @type {Promise<void> | null} */
        let answering = null;
        let unserve = ()=>{};
        /**
         * What the teardown lets go, as far as the start got: a start that
         * failed half-way - its worker refused - leaves nothing standing either.
         *
         * @type {{ worker: import('../host/process-worker.js').ProcessWorker | null,
         *     shown: ReturnType<typeof processDisplay> | null,
         *     client?: Awaited<ReturnType<typeof placeGraphicsClient>>,
         *     asked: any, holder?: number, attached: boolean, tables?: unknown }}
         */
        const held = { worker: null, shown: null, asked: null, attached: false };
        /** The code it exited with, once it has. @type {number | null} */
        let ended = null;
        try
        {
            // Its own way in to the run's graphics worker, where its Direct3D
            // devices draw; what they present comes back here, to the run's
            // presenter, as every root's frames do.
            if (options.device?.worker)
            {
                held.client = await placeGraphicsClient(options.run, options.device.link.link,
                    request.id);
            }
            // And the pictures of its own surfaces -- a DirectDraw primary, the
            // desktop its windows are drawn on -- which come in as the graphics
            // worker's frames do and are shown by the run's presenter.
            if (presenter && (options.device?.shows || options.device?.device))
            {
                held.shown = options.device.shows
                    ? await surfacesThere(options.run, options.device.link, request.id)
                    : processDisplay(options.run, options.device.device,
                        frame=>presenter.show(frame), request.id, presenter.uploadLayer,
                        presenter);
                side.handlers.surfaces = held.shown.handlers;
            }
            // Its sound goes onto the run's table and its arena, where the table
            // is shared memory a worker can be handed; elsewhere the run's sound
            // is mixed on this thread, and the child has none.
            const sound = from.sound();
            const worker = await openProcessWorker();
            held.worker = worker;
            lending.worker = worker;
            // The run's cache as the process reads it there: one memory, handed once.
            const joined = runCache.join();
            // The page's input reaches it as the run routes it (`routedInput`).
            // Listed from its start; asked nothing before its worker joined.
            /** @param {string} method @param {any[]} args */
            const report = (method, args)=>(link ? callInParts(link, 'report', method, args)
                : Promise.resolve(null));
            /**
             * A process's tables with this side's of its link, which only this thread has: how
             * long a send of the engine's stood for room is no layer's to say.
             *
             * @param {any[] | null | undefined} tables
             */
            const withLink = tables=>tables && link ? [...tables, { name: 'engine-link',
                status: 'ready', metrics: link.figures() }] : tables;
            let inputDropped = false;
            const asked = { image: request.imagePath, id: request.id,
                get link(){
                    return link;
                },
                /**
                 * The page's input for it, as the run routes it. Before its link
                 * is made, or after it went, the input is dropped, said once.
                 *
                 * @param {any} event @param {{ width: number, height: number } | null} size
                 */
                input: (event, size)=>{
                    if (!link || !tellOpen(link, 'input', 'send', [event, size]))
                    {
                        if (!inputDropped)
                        {
                            inputDropped = true;
                            events.emit('divergence', { api: 'input',
                                detail: `input for process ${request.id} dropped: it has no link`
                                    + ' (gone or still starting)' });
                        }
                        return false;
                    }
                    return true;
                },
                ready: built.promise,
                diagnostics: async(/** @type {boolean} */ whole)=>
                    withLink(await report('diagnostics', [whole])),
                ask: ()=>report('accounts', []),
                work: ()=>report('work', []),
                counters: ()=>(held.tables ? countersAt(held.tables, options.run.memory) : null),
                read: (/** @type {number} */ address, /** @type {number} */ length)=>
                    report('read', [address, length]),
                standing: (/** @type {number} */ journal)=>report('standing', [journal]) };
            held.asked = asked;
            standingAcross.add(asked);
            events.emit('process-started', { image: request.imagePath, sequenceBase: logSequence(),
                worker: true });
            // Its exit, listened for before it is attached: what it says comes from then on.
            const exit = new Promise((resolve, reject)=>{
                // cold: once a process
                const received = receiveResult(()=>link, data=>{
                    if (!('code' in data))
                    {
                        reject(Object.assign(new Error(data.message), {
                            diagnostics: withLink(data.diagnostics), accounts: data.accounts,
                            ...data.reason ? { reason: data.reason } : {},
                            code: data.memoryRefused ? 'MACHINE_MEMORY' : undefined,
                        }));
                        return;
                    }
                    if (held.holder !== undefined)
                    {
                        dropHolder(held.holder);
                        held.holder = undefined;
                    }
                    ended ??= data.code;
                    if (data.journal)
                    {
                        events.emit('process-journal', { image: request.imagePath,
                            id: request.id, entries: data.journal });
                    }
                    resolve({ code: data.code, diagnostics: withLink(data.diagnostics),
                        accounts: data.accounts,
                        systemLibraries: data.systemLibraries });
                });
                side.handlers.process.result = received.result;
                worker.onMessage(data=>{
                    if (data?.type === 'failed')
                    {
                        received.finish(data);
                    }
                    else if (data?.type === 'module')
                    {
                        translationStore?.hold?.(data.key, data.module, data.bytes);
                    }
                    else if (data?.type === 'retire')
                    {
                        translationStore?.retire?.(data.key);
                    }
                });
                worker.onLost(reason=>reject(new Error(reason)));
            });
            // Settled by the teardown where the attach fails first.
            exit.catch(()=>{});
            // The graphics layer's knobs, not the run's presenter or a
            // callback: neither crosses, and the child shows nothing itself.
            const knobs = Object.fromEntries(Object.entries(options.graphics ?? {})
                .filter(([key, value])=>key !== 'presenter' && typeof value !== 'function'));
            // Its holder of the machine's memory, claimed here and given back
            // here once the worker is gone, whatever ended it.
            held.holder = claimHolder();
            // Attached by the run's memory, the process's start its `extra`: the worker
            // joins it, opens the memory and its side of the link, and runs.
            ({ link } = await options.run.attach(worker.raw, { link: CACHE_CALLS,
                transfer: image.transfer,
                handlers: side.handlers,
                calls: { words: cacheAcross?.words, onTellFailure: (/** @type {unknown} */ e,
                    /** @type {string} */ target, /** @type {string} */ method)=>events.emit(
                    'loss', { api: 'process',
                        detail: `process ${request.id}: ${toldFailure(e, target, method)}` }) },
                extra: {
                    imagePlace: image.imagePlace,
                    imageRange: image.imageRange,
                    graphics: held.client?.at ?? null, display: held.shown?.at ?? null,
                    // The run's diagnostic knobs of its devices, by name: the device
                    // itself stays with the run.
                    knobs: options.device ? Object.fromEntries(DEVICE_KNOBS
                        .filter(name=>options.device[name] !== undefined)
                        .map(name=>[name, portable(options.device[name])])) : null,
                    volume: { revisions: system.volume.revisions ?? null,
                        sharing: system.volume.sharingMemory ?? null },
                    // The run's foreground window, focus and captured window,
                    // read where the run keeps them.
                    windowCells: system.windows?.cells ?? null,
                    objectNames: joinNames(),
                    processes: system.processDirectory?.join() ?? null,
                    cache: { shared: joined.shared, pageFile: joined.pageFile },
                    // Where the run's store keeps its records in that cache, if it does.
                    records: sharedRecords(translationStore, joined) ?? null,
                    options: {
                        ...portableOptions(options),
                        ...held.holder === undefined ? {} : { memoryHolder: held.holder },
                        // The run's machine, whatever this process's own width.
                        machine: runMachine,
                        executable: image.executable,
                        imagePath: request.imagePath,
                        commandLine: request.commandLine,
                        ...request.service ? { service: request.service } : {},
                        startDirectory: request.startDirectory,
                        startup: request.startup ?? null,
                        msiAt: request.msiAt ?? null,
                        parentProcessId: request.parentId ?? 0,
                        suspended: request.suspended === true,
                        ...request.parentId ? { startedBeside: true } : {},
                        ...request.environment ? { environment: request.environment } : {},
                        processId: request.id,
                        mainThreadId: request.threadId,
                        // Its open files as values: the position stays here.
                        inheritedFiles: crossingFiles(request.inheritedHandles),
                        // Its pipe ends by number, and which are its standard handles.
                        pipeEnds,
                        standardHandles: request.standardHandles,
                        consoleHandles: request.consoleHandles,
                        // The run tells the player the game is over, once.
                        exitNotice: false,
                        log: { categories: options.log?.categories,
                            capacity: options.log?.capacity, bytes: options.log?.bytes },
                        graphics: knobs,
                        audio: sound ? Object.fromEntries(Object.entries(sound)
                            .filter(([, value])=>typeof value !== 'function')) : undefined,
                        // The translator's store is the run's, asked across the
                        // link; the doorbell is this thread's.
                        // The run's translator, by the URL the run loads it from.
                        cork: { moduleUrl: options.cork?.moduleUrl,
                            config: { ...options.cork?.config, ...lentConfig,
                                store: translationStore ? 'run' : null, doorbell: undefined } },
                    },
                    run: {
                        maxTurns: runOptionsNow()?.maxTurns,
                        timeoutMs: runOptionsNow()?.timeoutMs,
                    },
                } }));
            link = side.open(link);
            held.attached = true;
            answering = link.serve();
            // It may hold a frame busy that this thread waits for the page of: every wait here
            // answers what it asks of the page file and the cache.
            unserve = serveWhileWaiting(()=>{
                link.closed() || link.pump(WORDS_ONLY);
            }, { bell: link.bell.memory });
            // Private bytes are sent. A run range waits for process.built.
            image.executable = undefined;
            image.transfer = undefined;
            if (reach)
            {
                reach.link = link;
                reach.opened?.();
                if (reach.code !== null)
                {
                    terminateAcross(link, reach.code);
                }
            }
            translationPool?.addProcess(request.id, translatorSender(link, worker)).catch(()=>{});
            return await exit;
        }
        catch (e){
            // The run can refuse the link here, or the worker can find
            // no pages while placing the child's own ranges. Publish the
            // same status to the process directory and the waiting parent.
            if (!request.parentId || !memoryRefused(e))
            {
                throw e;
            }
            ended = STATUS_NO_MEMORY;
            events.emit('divergence', { api: 'process',
                detail: `${request.imagePath}: ${/** @type {Error} */ (e).message}` });
            return { code: ended };
        }
        finally
        {
            // Each step whatever the one before did: a step that threw and
            // took the rest with it left the worker standing - its machine and
            // its memory - for the rest of the run.
            // The worker goes first.
            let runsOn = false;
            await teardown([
                // Listed no longer before it stops answering: a report asked of
                // the first process standing never meets a worker going down.
                ()=>standingAcross.delete(held.asked),
                // Gone without a word, its tables lie in nobody's memory now.
                ()=>events.emit('process-tables', { id: request.id, places: null }),
                ()=>built.settle(),
                // No word of its memory is written from here on: its frames go with it.
                ()=>windowsAcross.forEach(id=>system.windows?.unmirror(id)),
                // cold: once, as the process goes
                ()=>changesAcross.forEach(id=>system.volume.changes?.leave(id)),
                // Ended and said gone in the run's memory, its link closed, where it was
                // attached; its attach ended it otherwise.
                async()=>{
                    try
                    {
                        // cold: once, as the process goes
                        await (held.attached ? options.run.end(held.worker?.raw)
                            : held.worker?.terminate());
                    }
                    catch (e){
                        runsOn = e instanceof ThreadRunsOn;
                        throw e;
                    }
                },
                // The graphics worker lets go of its roots only now: it gives back their rings and
                // what was lent there, which this thread wrote till it ended. Before its memory: a
                // root may still have the last batch in use.
                ()=>(runsOn ? undefined : held.client?.forget()),
                // Its memory, where it had not ended its space itself.
                // Nothing of a thread that writes there yet.
                ()=>(runsOn ? undefined : outlived.end()),
                // A worker ended without saying so: what it held goes with it.
                ()=>{
                    if (held.holder !== undefined)
                    {
                        dropHolder(held.holder);
                        held.holder = undefined;
                    }
                },
                ()=>{
                    if (listed)
                    {
                        listed.exitCode = (ended ?? -1) >>> 0;
                        listed.completed = true;
                        processEvents.setEvent(listed.exited);
                    }
                },
                ()=>{
                    translationPool?.removeProcess(request.id);
                    for (const id of lentBeside)
                    {
                        translationPool?.removeProcess(id);
                    }
                    lentBeside.clear();
                },
                ()=>forgetObjects(),
                ()=>forgetPipes(),
                // Its windows, if it ended without saying so: this thread would
                // block for good asking a gone process about one.
                ()=>{
                    for (const id of windowsAcross)
                    {
                        system.windows?.detach(id);
                    }
                },
                ()=>system.cursors.ended(request.id),
                ()=>com.gone(),
                async()=>{
                    unserve();
                    link?.close();
                    await answering;
                },
                // Once its link answers no more: an owner it did not let go of
                // goes with it, said as a tail.
                ()=>(runsOn ? undefined : cacheAcross.end()),
                // Its worker gone, the sound slots it left open are closed by the
                // output's maker, which runs here.
                ()=>current()?.audio?.settle?.(),
                ()=>(runsOn ? undefined : held.shown?.dispose()),
                ()=>(runsOn ? undefined : held.client?.release()),
                ()=>presenter?.forget?.(request.id),
            ], e=>events.emit('error', { reason: 'teardown', error: e }));
        }
    };
    /**
     * The children running beside their parents, by process id, from the
     * moment each is asked for: how its parent's TerminateProcess reaches it
     * wherever it runs, holding the code until it can take it.
     *
     * @type {Map<number, { terminate: (code: number) => void,
     *     ask: (call: any) => Promise<any> }>}
     */
    const reachable = new Map();

    /**
     * Tells a process in a worker of its own its parent ended it.
     *
     * @param {import('@bottlify/cellar').Link} link @param {number} code
     */
    const terminateAcross = (link, code)=>{
        // Gone already, its link closed: its exit is on its way to its parent.
        tellOpen(link, 'control', 'terminate', [code]);
    };

    /** The code the last of the run's processes beside another exited with. */
    let lastBesideCode = /** @type {number | null} */ (null);
    /**
     * Tells the pacing the run shares how many machines take turns on this
     * thread: one of several may not block the thread to wait, which would
     * stop the others with it.
     */
    const noteMachines = ()=>{
        options.pacing?.machines?.(1 + besides.size + serving.size);
    };

    /**
     * Runs a child in a worker of its own, counted among the run's, and tells
     * `exited` its code when it is gone.
     *
     * @param {Parameters<typeof runAcross>[0]} from @param {any} request
     * @param {((code: number, ended: { systemLibraries?: string[] }) => void) | null}
     *     exited  its parent's; null for a server, whose end resumes nothing
     * @param {(ended: { code: number, diagnostics?: any }) => void} [over]
     *     told as it ends, whoever it was
     */
    const startAcross = (from, request, exited, over)=>{
        across.value++;
        /** @type {{ link: import('@bottlify/cellar').Link | null, code: number | null,
         *     opened?: () => void, left?: (code: number) => void,
         *     lastEnded?: (code: number) => void }} */
        const reach = { link: null, code: null };
        const opened = settled();
        /** Its own code, where its program ended before its worker did. @type {number | null} */
        let left = null;
        /** And the code of the last of those it left there. @type {number | null} */
        let last = null;
        reach.lastEnded = code=>{
            last = code;
        };
        reach.left = code=>{
            left = code;
            // cold: once a process
            reachable.delete(request.id);
            exited?.(code, {});
            exited && events.emit('process-resumed', { image: request.imagePath, code });
        };
        reachable.set(request.id, {
            terminate: code=>{
                reach.code = code;
                if (reach.link)
                {
                    terminateAcross(reach.link, code);
                }
            },
            // Asked across its link once there is one; null for a child that
            // went before it had one.
            ask: call=>opened.promise.then(()=>(reach.link
                ? reach.link.call('control', 'ask', [call]) : null)),
        });
        reach.opened = opened.settle;
        const running = (async()=>{
            /** @type {{ code: number, diagnostics?: any, accounts?: any,
             *     systemLibraries?: string[], failure?: any }} */
            let ended;
            try
            {
                // Only a private file read for this launch belongs to us.
                // The caller can still own the root or an explicit image.
                const owned = request.image == null;
                let image = request.image
                    ?? await from.readImage(request.imagePath).catch(e=>{
                        if (memoryRefused(e))
                        {
                            throw e;
                        }
                        return null;
                    });
                request.image = undefined;
                if (image)
                {
                    const runningWorker = withWorkerImage(image, owned,
                        program=>runAcross(from, request, program, reach));
                    image = null;
                    ended = await runningWorker;
                }
                else
                {
                    events.emit('divergence', { api: 'process',
                        detail: `${request.imagePath} is not on the volume, and did not start` });
                    ended = { code: 2 };
                }
            }
            catch (e){
                const whole = /** @type {any} */ (e)?.diagnostics;
                if (whole !== undefined)
                {
                    // Its layers' numbers in the event; the whole goes on below.
                    /** @type {any} */ (e).diagnostics = diagnosticsSummary(whole);
                }
                events.emit('error', { reason: 'process', error: e });
                ended = { code: request.parentId && memoryRefused(e) ? STATUS_NO_MEMORY : -1,
                    diagnostics: whole, accounts: /** @type {any} */ (e)?.accounts, failure: e };
            }
            finally
            {
                across.value--;
                reachable.delete(request.id);
                opened.settle();
            }
            const { code, diagnostics } = ended;
            accounts.endedAcross(request.id, request.imagePath, left ?? code, ended.accounts,
                ended.failure ? String(ended.failure.message ?? ended.failure) : undefined);
            // A server COM started - a service among them, ended with the run -
            // is nobody's game: an installer gone while the ngen service it
            // woke winds down ended with the installer's code, not the service's.
            // One whose program ended before its worker ended then: the last there is who it left.
            if (!from.server && (left === null || last !== null))
            {
                lastBesideCode = last ?? code;
            }
            over?.(ended);
            if (exited && left === null)
            {
                exited(code, ended);
                events.emit('process-resumed', { image: request.imagePath, code,
                    diagnostics: diagnosticsSummary(diagnostics) });
            }
            return code;
        })();
        besides.add(running);
        noteMachines();
        running.finally(()=>{
            besides.delete(running);
            noteMachines();
        });
    };

    /**
     * A class's server a process of the run asked COM for,
     * started in a worker of its own while the run has room for one, with
     * `-Embedding` as COM starts one; null when there is no room, and the
     * process starts it beside itself.
     *
     * @param {{ command: string, clsid: string, service?: string }} request
     * @returns {{ exited: Promise<number> } | null}
     */
    const serverAcross = request=>{
        if (!inWorker())
        {
            return null;
        }
        const exited = (async()=>{
            const found = await serverImage(current(), request.command, true);
            if (!found)
            {
                events.emit('divergence', { api: 'COM',
                    detail: `the server ${request.command} of ${request.clsid}`
                        + ' is not on the volume' });
                return -1;
            }
            const { processId, mainThreadId } = newProcessIds();
            events.emit('process-server', { image: found.path, clsid: request.clsid });
            if (request.service)
            {
                servicesAcross.set(processId, request.service);
            }
            return new Promise(resolve=>{
                // Resolving the command line already read this exact file.
                startAcross({ readImage: async()=>found.image,
                    sound: ()=>sharedSound(current()), server: true },
                { imagePath: found.path, commandLine: request.service ? request.command.trim()
                    : `${request.command.trim()} -Embedding`,
                ...request.service ? { service: request.service } : {},
                id: processId, threadId: mainThreadId }, null, ended=>{
                    servicesAcross.delete(processId);
                    events.emit('process-server-exit', { image: found.path, code: ended.code });
                    resolve(ended.code);
                });
            });
        })();
        return { exited };
    };

    /**
     * A child a process in a worker of its own asked for, started in a worker
     * of its own while the run has room for one; its parent is asked across
     * its link for the position of the files it handed on, and told when it
     * is gone. False when there is no room: the parent runs it
     * beside itself, in its own worker.
     *
     * @param {import('@bottlify/cellar').Link} link  the parent's
     * @param {any} asked  the child, as values
     * @param {(handle: number, id: number, flags?: number) => any} inheritPipe  one more
     *     handle onto an end the parent's link serves, held for the child, with the
     *     handle's flags (`system-pipes.js`)
     * @returns {boolean}
     */
    const startAcrossFor = (link, asked, inheritPipe)=>{
        if (!inWorker())
        {
            return false;
        }
        // Its open files, as its parent's worker handed them: their position
        // asked of that worker, where the parent's opens keep it. Its pipe
        // ends are the run's already, served to the parent here: the child
        // holds one more handle onto each.
        const files = handedFiles(asked.inheritedFiles,
            handle=>link.ask('parent', 'position', [asked.id, handle]),
            (handle, at)=>link.ask('parent', 'setPosition', [asked.id, handle, at]));
        const ends = (asked.inheritedPipes ?? [])
            .map((/** @type {{ handle: number, id: number, flags?: number }} */ one)=>
                inheritPipe(one.handle, one.id, one.flags))
            .filter(Boolean);
        const handed = [...files, ...ends];
        const crossed = new Set(handed.map(one=>one.handle));
        /** @param {Record<string, number> | undefined} named */
        const crossedOf = named=>named && Object.fromEntries(Object.entries(named)
            .filter(([, handle])=>crossed.has(handle)));
        const request = { ...asked, inheritedHandles: handed, inheritedFiles: undefined,
            inheritedPipes: undefined,
            standardHandles: crossedOf(asked.standardHandles),
            consoleHandles: crossedOf(asked.consoleHandles) };
        startAcross({
            // Read from the run's volume, where the parent found it: a launcher
            // that starts its game and exits is gone before the game's image
            // would come back from it.
            readImage: path=>current().readImage(path, true),
            // The run's output, where its parent plays into it: the one the run's
            // first process or its system made, made now where it is not yet.
            sound: ()=>(asked.sound ? sharedSound(current()) : null),
        }, request, code=>{
            // The parent went first, its link closed: nothing of it waits on the code.
            tellOpen(link, 'parent', 'exited', [asked.id, code]);
        });
        return true;
    };

    /**
     * The children this process, joined to the run from a worker of its own,
     * had the run start in workers of their own: by process id, each with
     * the machine that asked.
     *
     * @type {Map<number, { parent: any, request: any }>}
     */
    const childrenAcross = new Map();
    options.system?.processes?.answer({
        /** @param {number} id @param {number} handle */
        position: (id, handle)=>inheritedOpen(childrenAcross.get(id)?.request.inheritedHandles,
            handle)?.position ?? 0,
        /** @param {number} id @param {number} handle @param {number} at */
        setPosition: (id, handle, at)=>{
            const open = inheritedOpen(childrenAcross.get(id)?.request.inheritedHandles, handle);
            if (open)
            {
                open.position = at;
            }
        },
        /** @param {number} id @param {number} code */
        exited: (id, code)=>{
            const child = childrenAcross.get(id);
            if (!child)
            {
                return;
            }
            childrenAcross.delete(id);
            child.parent.childExited(child.request, code);
        },
    });

    /**
     * Starts a child at once, beside the parent that asked for it, and runs
     * it alongside every other process until it exits: concurrency's
     * CreateProcess, as on Windows. The parent goes on running; a thread of
     * its waiting on the child, polling its exit code, or waiting on an
     * object the child sets, is answered as the child goes. The page sees
     * and drives the child while it stands, as it does one run in its
     * parent's place.
     *
     * @param {any} parent @param {any} request
     */
    const startBeside = (parent, request)=>{
        // A child it debugs stays beside it, where its events reach it.
        if (inWorker() && !request.debugged)
        {
            startAcross({
                readImage: path=>parent.readImage(path, true),
                sound: ()=>sharedSound(parent),
            }, request, code=>parent.childExited(request, code));
            return;
        }
        // A process that joined the run's system from a worker of its own has
        // the run start its child, which counts the workers; it plays into
        // the run's output where this process does.
        const processesAcross = options.system?.processes;
        if (processesAcross && !request.debugged)
        {
            // Known before it is asked for: the run may ask for the position of
            // a file it was handed before the call that starts it returns.
            childrenAcross.set(request.id, { parent, request });
            const placed = processesAcross.start({
                imagePath: request.imagePath,
                commandLine: request.commandLine,
                startDirectory: request.startDirectory,
                startup: request.startup ?? null,
                msiAt: request.msiAt ?? null,
                parentId: request.parentId ?? 0,
                suspended: request.suspended === true,
                ...request.environment ? { environment: request.environment } : {},
                id: request.id,
                threadId: request.threadId,
                // Its open files as values, the position kept here, its pipe
                // ends by the number the run serves each by, and which of its
                // handles are its standard ones.
                inheritedFiles: crossingFiles(request.inheritedHandles),
                inheritedPipes: (request.inheritedHandles ?? [])
                    .filter((/** @type {any} */ one)=>one.type === 'pipe' && one.object?.standIn)
                    .map((/** @type {any} */ one)=>({ handle: one.handle, id: one.object.id,
                        flags: one.flags })),
                standardHandles: request.standardHandles,
                consoleHandles: request.consoleHandles,
                sound: sharedSound(parent) !== null,
            });
            if (placed)
            {
                // The run holds the child's handles onto its pipe ends now;
                // those this worker held for it go back.
                dropUnclaimed((request.inheritedHandles ?? [])
                    .filter((/** @type {any} */ one)=>one.type === 'pipe'));
                return;
            }
            childrenAcross.delete(request.id);
        }
        events.emit('process-child', { image: request.imagePath,
            commandLine: request.commandLine });
        // Running from the moment it is asked for, not from when its machine
        // is built: a parent that waits on it at once is waiting on something
        // that will answer, not stuck.
        starting.value++;
        /** @type {{ line: { current: any } | null, code: number | null }} */
        const reach = { line: null, code: null };
        const built = settled();
        reachable.set(request.id, {
            terminate: code=>{
                if (reach.line)
                {
                    reach.line.current.terminate(code);
                }
                else
                {
                    reach.code = code;
                }
            },
            // Answered on a later microtask, once its machine is built: never
            // inside the parent's host call, and never inside a turn of its
            // own, which runs to its end before a microtask does. Null for a
            // child that did not start.
            ask: call=>built.promise.then(()=>(reach.line
                ? Promise.resolve().then(()=>reach.line?.current.answerCall(call)) : null)),
        });
        const running = (async()=>{
            /** @type {any} */
            let child = null;
            /** The code a child that never started ends with. */
            let failed = 2;
            // One device, one table: the child takes slots of the run's, as a
            // process in a worker does, and its mixer, told it stands beside
            // another, leaves the parent's open. Before the run's output is made,
            // a table of its own, made at its own first sound device.
            // On the run's output it gives back nothing itself: its voices'
            // mirrors go with its mixer's close.
            const shared = audioMemory() ? sharedSound(parent) : null;
            const sound = shared ? { options: shared, announce(){}, giveBack(){} } : ownSound();
            /** @type {CapturedProgram | undefined} */
            let capture;
            try
            {
                const image = request.image ?? await parent.readImage(request.imagePath);
                request.image = undefined;
                if (image instanceof CapturedProgram)
                {
                    capture = image;
                }
                if (!image)
                {
                    events.emit('divergence', { api: 'process',
                        detail: `${request.imagePath} is not on the volume, and did not start` });
                }
                else
                {
                    noteLogSequence();
                    mediaInstance.value = parent.media.instance() ?? mediaInstance.value;
                    child = await build({
                        executable: capture ? capture.result() : image,
                        imagePath: request.imagePath,
                        commandLine: request.commandLine,
                        processId: request.id,
                        mainThreadId: request.threadId,
                        // Objects, which only a child on this thread can hold.
                        inheritedHandles: request.inheritedHandles,
                        standardHandles: request.standardHandles,
                        consoleHandles: request.consoleHandles,
                        startDirectory: request.startDirectory,
                        startup: request.startup ?? null,
                        msiAt: request.msiAt ?? null,
                        parentProcessId: request.parentId ?? 0,
                        suspended: request.suspended === true,
                        startedBeside: true,
                        ...request.environment ? { environment: request.environment } : {},
                        // Its parent's ear: heard while its parent debugs it, from
                        // its start or since it attached (`debug-events.js`).
                        debugger: { report: (/** @type {any} */ report)=>
                            parent.debugEvent(request, report),
                        debugged: ()=>Boolean(request.debugged),
                        object: ()=>request.debugged?.object ?? null,
                        noInherit: ()=>Boolean(request.noDebugInherit) },
                        audio: sound.options,
                    });
                    sound.announce(child);
                }
            }
            catch (e){
                // A machine with no room for it: the child fails as a process
                // Windows had no memory for does, which its parent hears.
                if (memoryRefused(e))
                {
                    failed = STATUS_NO_MEMORY;
                    events.emit('divergence', { api: 'process',
                        detail: `${request.imagePath}: ${/** @type {Error} */ (e).message}` });
                }
                else
                {
                    events.emit('error', { reason: 'process', error: e });
                }
            }
            finally
            {
                starting.value--;
                capture?.dispose();
            }
            if (!child)
            {
                reachable.delete(request.id);
                built.settle();
                sound.giveBack();
                parent.childExited(request, failed);
                events.emit('process-resumed', { image: request.imagePath, code: failed });
                return failed;
            }
            replayLogLevels();
            stand(child);
            bindLogLevels();
            events.emit('process-started', { image: request.imagePath,
                sequenceBase: logSequence() });
            const line = { current: child, main: false };
            reach.line = line;
            built.settle();
            if (reach.code !== null)
            {
                child.terminate(reach.code);
            }
            const listed = { id: request.id, image: request.imagePath, beside: /** @type {true} */ (true),
                diagnostics: (/** @type {boolean} */ whole)=>
                    (whole ? line.current.debug.tables() : line.current.diagnostics()),
                read: (/** @type {number} */ address, /** @type {number} */ length)=>
                    line.current.debug.read(address, length),
                hook: (/** @type {number} */ address, /** @type {any} */ how)=>
                    line.current.debug.hook(address, how) };
            standingBeside.add(listed);
            let code = -1;
            try
            {
                code = await runProcesses(runOptionsNow(), line, true);
            }
            catch (e){
                // A run the page ended or stopped under it is no failure of the child.
                if (!['disposed', 'stopped'].includes(/** @type {any} */ (e)?.reason))
                {
                    events.emit('error', { reason: 'process', error: e });
                }
            }
            finally
            {
                reachable.delete(request.id);
                standingBeside.delete(listed);
            }
            // Its parent is told however the teardown goes.
            try
            {
                const ended = line.current;
                const over = await retire(ended, code);
                noteLogSequence();
                mediaInstance.value = ended.media.instance() ?? mediaInstance.value;
                await ended.dispose();
                over();
                processGone(ended);
                sound.giveBack();
                // The page sees whoever stands in the main line again.
                replayLogLevels();
                stand(mainLine.current);
                bindLogLevels();
                presenter?.forget?.(request.id);
            }
            catch (e){
                events.emit('error', { reason: 'process', error: e });
            }
            finally
            {
                parent.childExited(request, code);
            }
            lastBesideCode = code;
            events.emit('process-resumed', { image: request.imagePath, code });
            return code;
        })();
        besides.add(running);
        noteMachines();
        running.finally(()=>{
            besides.delete(running);
            noteMachines();
        });
    };

    /**
     * A parent's call in a child it started (`cross-process.js`), made where
     * the child runs -- on this thread, in a worker of its own, or through
     * the run for a process that joined it from a worker -- and answered
     * there; null for a child the run does not have.
     *
     * @param {{ id: number }} request @param {any} call
     * @returns {Promise<any> | null}
     */
    function askBeside(request, call){
        const child = reachable.get(request.id);
        if (child)
        {
            return child.ask(call);
        }
        if (childrenAcross.has(request.id))
        {
            return options.system?.processes?.ask?.(request.id, call) ?? null;
        }
        return null;
    }

    /**
     * A parent's TerminateProcess on a child running beside it: ended where
     * it runs -- on this thread, in a worker of its own, or through the run
     * for a process that joined it from a worker -- and its parent told as
     * any child's exit is told. False for a child the run does not have.
     *
     * @param {{ id: number }} request @param {number} code
     * @returns {boolean}
     */
    function terminateBeside(request, code){
        const child = reachable.get(request.id);
        if (child)
        {
            child.terminate(code >>> 0);
            return true;
        }
        if (childrenAcross.has(request.id))
        {
            return options.system?.processes?.terminate?.(request.id, code) === true;
        }
        return false;
    }

    /**
     * Runs the live process, and each child that takes its place or runs
     * beside it, until one exits with nothing left to run.
     *
     * @param {any} runOptions
     * @param {{ current: any, main: boolean }} [line]  The line of processes:
     *        the page's, or a server's.
     * @param {boolean} [nested]  Run for a parent waiting on it.
     * @returns {Promise<number>} the last program's exit code
     */
    const runProcesses = async(runOptions, line = mainLine, nested = false)=>{
        /**
         * The process over: its references go back, and its servers end with it; what they
         * write before they stop is its to keep. A launcher that started its game and went
         * is not the end of the run: the game is.
         *
         * @param {number} code  the program's own
         * @returns {Promise<number | null>}  the code of the last process that ended after it,
         *     a server's not among them; null for none
         */
        const over = async code=>{
            // Run out: nothing it holds wakes another process now.
            standing.delete(line.current);
            if (!line.main || nested)
            {
                return null;
            }
            // One that ended before it, or a server it leaves, is not what the run ends with.
            lastBesideCode = null;
            const leaves = besides.size > 0;
            if (leaves)
            {
                options.system?.processes?.left?.(code);
            }
            // A step that fails keeps neither the next from its turn nor the program's own
            // fault from whoever ran it.
            await teardown([
                ()=>classTable.ended(names.get(line.current)),
                endServices,
                async()=>{
                    while (servers.size > 0)
                    {
                        await Promise.allSettled([...servers]);
                    }
                },
                async()=>{
                    while (besides.size > 0)
                    {
                        await Promise.allSettled([...besides]);
                    }
                },
            ], e=>events.emit('error', { reason: 'teardown', error: e }));
            if (leaves && lastBesideCode !== null)
            {
                options.system?.processes?.lastEnded?.(lastBesideCode);
            }
            return lastBesideCode;
        };
        /** @type {number} */
        let code;
        try
        {
            code = await line.current.run(runOptions);
        }
        catch (e){
            // A program that ended by its own fault is as gone as one that exited; one the
            // run stopped, or that ran out its time, goes with the run.
            if (/** @type {any} */ (e)?.reason === 'guest-fault')
            {
                await over(-1);
            }
            throw e;
        }
        // What it left running is the run's program after it.
        code = await over(code) ?? code;
        if (line.main && !nested)
        {
            noticeExit(code);
        }
        return code;
    };

    return {
        askBeside, noteMachines, reachable, runProcesses, serverAcross, stand, startBeside,
        terminateBeside,

    };
}


/**
 * A promise and the means to settle it, for what waits on something that is
 * made later -- a child's machine, its link.
 *
 * @returns {{ promise: Promise<void>, settle: () => void }}
 */
function settled(){
    /** @type {() => void} */
    let settle = ()=>{};
    const promise = new Promise(resolve=>{
        settle = ()=>resolve(undefined);
    });
    return { promise, settle };
}

/**
 * A process's calls in place alone (`Link.pump`), which are its asks of the run's keeper: a page
 * put out or read back, a body reserved, raised or dropped, names of an owner. None of them waits
 * for that process, or for any: the keeper takes pages at once or refuses, and leaves a range its
 * index lacks asked for. Every other request of it, which might, is a record, and is not run.
 */
const WORDS_ONLY = { words: true };
/** What a process Windows found no memory for ends with (STATUS_NO_MEMORY). */
const STATUS_NO_MEMORY = 0xc0000017;

/**
 * What of a run's options never goes to a process in a worker of its own:
 * the system's -- its drives, session, bundle, devices and bus -- which the
 * process reaches across its link, and what a process is handed of its own.
 * `win32` goes without its network (`portableOptions`).
 */
const SYSTEM_OPTIONS = new Set(['system', 'relay', 'pacing', 'device', 'bundle', 'storage',
    'discs', 'files', 'seed', 'events', 'spawned', 'logSinks', 'watchImport', 'hooks',
    'executable', 'inheritedFiles', 'startup', 'msiAt', 'graphics', 'audio', 'cork', 'log',
    'com', 'startup', 'memoryHolder', 'run', 'turn',
    'onRunMemory']);

/**
 * The device options a process in a worker of its own takes as they are: what a run
 * asks its devices to write down or leave out (`layers/graphics/module.js` `knobs`).
 */
const DEVICE_KNOBS = ['dumpDraws', 'dumpEvery', 'maxDraws', 'skipTexture', 'probeTexture',
    'keepImages', 'digestTexels', 'fog', 'mips', 'nanProbe', 'verifyBlock'];

/**
 * A value as it crosses to another thread's start: data -- numbers, strings,
 * bytes, arrays and plain objects of those -- and nothing that is a function
 * or an object of a class, which a structured clone refuses or empties.
 *
 * @param {any} value @param {number} [depth]
 * @returns {any}
 */
function portable(value, depth = 0){
    if (value === null || typeof value !== 'object')
    {
        return typeof value === 'function' || typeof value === 'symbol' ? undefined : value;
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer
        || (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer))
    {
        return value;
    }
    if (depth > 8)
    {
        return undefined;
    }
    if (Array.isArray(value))
    {
        return value.map(item=>portable(item, depth + 1) ?? null);
    }
    if (Object.getPrototypeOf(value) !== Object.prototype)
    {
        return undefined;
    }
    return Object.fromEntries(Object.entries(value).map(([key, item])=>
        [key, portable(item, depth + 1)]).filter(([, item])=>item !== undefined));
}

/**
 * The run's options a process in a worker of its own starts with: the
 * engine, the mode, the Windows, the display, the knobs, the decoders'
 * binaries, and win32's data - the Steam account a game's Steamworks is
 * answered for, the trusted roots - but not its network, a transport the
 * run holds and the process reaches across its link. WinINet's and WinHTTP's (`http`) goes as the
 * module that makes it; a function in its place is said to have stayed.
 *
 * @param {import('../app-options.js').AppOptions} options
 */
export function portableOptions(options){
    const http = options.win32?.http;
    const win32 = options.win32 && { ...options.win32, network: undefined,
        http: typeof http === 'function' ? LEFT_BEHIND : http };
    return portable(Object.fromEntries(Object.entries({ ...options, win32 })
        .filter(([key, value])=>value !== undefined && !SYSTEM_OPTIONS.has(key))));
}
