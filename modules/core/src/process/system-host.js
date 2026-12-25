/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a run shares across its processes, made once: the bundle mounted, the
 * session opened, the journal and the sound output, the engine's modules
 * assembled - the host every process of the run is built on (`app.js`).
 */

import { readCapturedProgram } from './image-resources.js';
import { assembleModules } from '../core.js';
import { LAYER_NAMES } from '../layers/index.js';
import { Level } from '../layers/log/internal/journal.js';
import { createRunRegistry } from '../layers/win32/run-registry.js';
import { GRAPHICS_CHOICES } from '../layers/graphics/choice.js';
import { SETTINGS, processorName } from '../settings.js';
import { engineContractProblem } from '../layers/cpu/engine.js';
import { CORK_TSC_MHZ, processorsFor } from '../layers/cpu/machine.js';
import { createWindowDirectory } from '../layers/win32/user32/directory.js';
import { placeWindows } from '../system/placed-windows.js';
import { tellOpen } from '../system/link-tell.js';
import { furnishVolume, openSession } from './session.js';
import { mountBundle } from './bundle-mount.js';
import { createMixer, outputFormat, outputMemory } from '../layers/audio/output/mixer.js';
import { liveDumpOf } from './live-dump.js';
import { eventFrom } from '../system/events-across.js';
import { createInputRoute } from '../layers/input/route.js';
import { cacheSpace } from '../layers/cache/module.js';
import { fileBytes } from '../layers/loader/internal/pe.js';
import { describeEvent, localProgramFile, readWholeFile } from './libraries.js';
import { withZones } from '../memory-zones.js';
import { programInPlaceOf, systemProgramImage } from '../layers/win32/programs/table.js';

/**
 * Which process a page event goes to, by the run's window manager: the
 * process of the window under the pointer or holding the mouse, the keyboard
 * to the process of the window with the focus -- and `dropped` where no window
 * has it while some window shows, as on Windows: the desktop under the
 * pointer, no window in the foreground.
 *
 * Motion is never dropped: the cursor is the system's and goes wherever the
 * mouse takes it, and a cursor that reached the desktop under a locked
 * pointer, its motion dropped there, never left it. And a locked pointer
 * sends motion alone, so where it points is where the cursor is -- `cursor`,
 * which a process keeps -- or the manager went on choosing by the last place
 * the page named, the desktop after a click there, and every press went to
 * nobody.
 *
 * @param {{ inputTarget: (event: any) => number | null,
 *     topLevel: () => { visible: boolean }[] } | undefined} manager
 * @param {import('../layers/input/router.js').HostInputEvent} event
 * @param {{ x: number, y: number } | null} [cursor]  where the cursor is, for an
 *     event of a locked pointer
 * @returns {{ target: number | null, dropped: boolean }}
 */
export function inputRecipient(manager, event, cursor = null){
    const pointed = event.kind === 'pointerMove' || event.kind === 'pointerButton'
        || event.kind === 'wheel';
    const located = pointed && typeof event.x !== 'number' && cursor
        ? { ...event, x: cursor.x, y: cursor.y } : event;
    const target = manager?.inputTarget(located) ?? null;
    return {
        target,
        dropped: target === null && event.kind !== 'pointerMove'
            && (manager?.topLevel().some(state=>state.visible) ?? false),
    };
}

/**
 * Where the translator is, relative to this module: built beside a package,
 * the workspace's own source otherwise.
 */
const CORK = /** @type {{ env?: { BOTTLIFY_CORK?: string } }} */ (import.meta).env?.BOTTLIFY_CORK
    ?? '../../../cork/src/index.js';

/**
 * The translator to load for `cork`: what the caller named, else
 * the one built beside this module (see `CORK`).
 *
 * @param {{ moduleUrl?: string } | undefined} asked
 * @param {string} [here]
 */
export function corkArtifacts(asked, here = import.meta.url){
    return { moduleUrl: asked?.moduleUrl ?? new URL(CORK, here).href };
}

/**
 * The translator's version, which the processor is named after: what its
 * entry module says. The module is the one the machine loads to run, so the
 * name follows whichever translator the run has, with nothing to keep in step.
 *
 * @param {{ moduleUrl?: string } | undefined} cork
 * @returns {Promise<string | undefined>}
 */
export async function engineVersion(cork){
    const engine = await import(corkArtifacts(cork).moduleUrl);
    return typeof engine.version === 'string' ? engine.version : undefined;
}

/**
 * How the translator keeps its records (`RecordFrames`), which the store this side of it
 * reads and writes them by. Null for a module that is no engine of this core's: the
 * machine's own load of it says why.
 *
 * @param {{ moduleUrl?: string } | undefined} cork
 * @returns {Promise<import('../layers/cpu/engine.js').RecordFrames | null>}
 */
export async function recordFramesOf(cork){
    const { moduleUrl } = corkArtifacts(cork);
    const engine = await import(moduleUrl);
    return engineContractProblem(engine, moduleUrl) === null ? engine.recordFrames : null;
}

/**
 * A child's image: its file on the volume, or -- for a program of the system
 * folder the volume has no file for, or one a title brought that the engine
 * runs in its place -- the image the engine makes for it
 * (`win32/programs/table.js`). Every way a child is started reads it here, so
 * such a program is a process in each of them. A worker can take a cache
 * location instead of bytes. Returned byte arrays belong to the caller.
 *
 * @param {any} filesystem
 * @param {any} blocks
 * @param {string} path
 * @param {'x86' | 'amd64'} [machine]  the run's: a system program's width on it
 * @param {boolean} [worker] whether the reader can wait for the run's fetch
 * @param {import('@bottlify/cellar').Reader | null} [reader] the local run's cache
 * @param {import('../system/byte-range.js').ByteRun} [run] owns mutable files until built
 * @returns {Promise<Uint8Array | import('../system/laid-image.js').BodiesPlace
 *     | import('./image-resources.js').CapturedProgram
 *     | import('../layers/loader/internal/pe.js').FileBytes | null>}
 */
export async function readProgramImage(filesystem, blocks, path, machine, worker = false,
    reader = null, run = undefined)
{
    let handle;
    try
    {
        handle = filesystem.open(path, { shareDelete: true });
    }
    catch {
        return systemProgramImage(path, machine);
    }
    try
    {
        // Keep the original open through a cache miss. The parent can
        // unlink or replace the name before the fallback read starts.
        const local = reader && (blocks?.bringNow || blocks?.bring);
        const found = (worker || local) && blocks && filesystem.placeOf?.(path, false);
        if (found)
        {
            const { space, prefix, firstBlock, blockSize, size } = found;
            const place = { space, prefix, firstBlock, blockSize, size };
            if (worker)
            {
                return place;
            }
            const file = await localProgramFile(cacheSpace(reader, space), place, blocks);
            if (file)
            {
                const replacement = programInPlaceOf(file);
                return replacement ? fileBytes(replacement) : file;
            }
        }
        return await readCapturedProgram(filesystem, blocks, handle, run);
    }
    finally
    {
        filesystem.close(handle);
    }
}

const SEVERITY = /** @type {Record<string, number>} */ ({
    error: Level.ERROR,
    'bundle-unavailable': Level.ERROR,
    'library-missing': Level.WARN,
    'libraries-missing': Level.WARN,
    // A static import found nowhere: the process is not started.
    'libraries-not-found': Level.ERROR,
    'functions-not-found': Level.ERROR,
    divergence: Level.WARN,
    // Something the program made did not happen: a draw, a frame, data.
    loss: Level.ERROR,
    // The program's own words about why it is stopping. It is not our
    // failure, but it is never good news.
    'message-box': Level.WARN,
    // The program's own account of why it is going down.
    'program-error': Level.ERROR,
    'bundle-retry': Level.WARN,
    'bundle-prefetch-failed': Level.WARN,
    'bundle-unbacked': Level.WARN,
    'storage-full': Level.WARN,
});

/**
 * Events the bus does not write down. An event whose own source writes the
 * journal keeps a record per call while the event itself fires once, so the
 * bus must not write the first of those calls a second time: `unimplemented`,
 * whose program may call a missing import in a loop and would fill the page's
 * queue with a clone and a wake-up per call. And a position rather than a
 * happening: `cursor-moved` fires at every move of the mouse, and written down
 * it laps everything else out of the ring. Nor `bundle-fetching`, at each start and end
 * of the range requests, which the bundle's own read counts account for.
 */
const UNJOURNALLED = new Set(['unimplemented', 'cursor-moved', 'bundle-fetching']);

/** Where a line of a program's output that has not ended is journalled as it is: joined anew at
 * each print, it cost the square of its length, half a minute at 60 000 prints. */
const LINE_MOST = 4096;

/**
 * Every event the run reports also goes to its journal, so that one ordered
 * stream carries the whole story. A consumer that subscribes to a name still
 * gets it exactly as before -- a watcher never answers, so it cannot take an
 * event away from a handler that would have.
 *
 * @param {{ onAny: (watcher: (name: string, payload: any) => void) => unknown }} events
 * @param {{ write: (level: number, category: string, template: string,
 *     ...args: any[]) => any }} into
 */
export function journalEvents(events, into, { shaders = false } = {}){
    // A program's console output is journalled a line at a time: a C runtime
    // writes unbuffered output a character per call, a line of the journal each.
    /** @type {Map<number, string>} */
    const unfinished = new Map();
    /** @param {number} handle @param {string} text */
    const outputLine = (handle, text)=>into.write(Level.INFO, 'output', '{0}',
        describeEvent({ handle, text }));
    events.onAny((/** @type {string} */ name, /** @type {any} */ payload)=>{
        if (UNJOURNALLED.has(name))
        {
            return;
        }
        if (name === 'output')
        {
            const lines = ((unfinished.get(payload.handle) ?? '') + payload.text).split(/\r?\n/);
            const rest = /** @type {string} */ (lines.pop());
            const long = rest.length > LINE_MOST;
            if (long)
            {
                lines.push(rest);
            }
            unfinished.set(payload.handle, long ? '' : rest);
            for (const line of lines)
            {
                outputLine(payload.handle, line);
            }
            return;
        }
        if (name === 'exit')
        {
            for (const [handle, text] of unfinished)
            {
                if (text)
                {
                    outputLine(handle, text);
                }
            }
            unfinished.clear();
        }
        if (name === 'shader-compiled')
        {
            // The source is for a shader the compiler refused, where it is the
            // thing to read; a compile that worked is a line, and only when asked.
            if (!payload?.tokens)
            {
                into.write(Level.WARN, name, '{0}', describeEvent(payload));
            }
            else if (shaders)
            {
                const defines = (payload.defines ?? []).map((/** @type {any} */ one)=>
                    (Array.isArray(one) ? one.join('=') : String(one))).join(' ');
                into.write(Level.INFO, name, '{0}', `${payload.api} ${payload.profile} `
                    + `${payload.entry}${defines ? ` defines=[${defines}]` : ''}`);
            }
            return;
        }
        into.write(SEVERITY[name] ?? Level.INFO, name, '{0}', describeEvent(payload));
    });
}

/**
 * The call areas a run's journal starts with switched off; see `buildApp`.
 */
const CALLS_OFF = Object.freeze({
    'call.cpu': 'off', 'call.gpu': 'off', 'call.audio': 'off', 'call.video': 'off',
    'call.input': 'off', 'call.net': 'off', 'call.com': 'off', 'call.hook': 'off',
});

/**
 * The run's system where every process of it stands in a worker of its own
 * (`concurrency` above 1): this thread runs no program. What a process's
 * machine is to the page -- its log, its sound, its input, its files and
 * registry, the calls that look inside a running program -- this answers in
 * that shape. The journal, the sound output, the volume, the bundle and the
 * registry are the system's own, made here before any process (the sound
 * output once a process plays); what only a
 * process has is asked of the run's first process across its link, and the
 * page's input goes to the process started last of those standing, as it
 * goes to a child the moment it starts.
 *
 * @param {{ options: import('../app-options.js').AppOptions, events: any, system: any,
 *     soundOpened: (memory: { table: Uint8Array }) => void,
 *     translationStore: any, reader: import('@bottlify/cellar').Reader | null,
 *     now: () => number,
 *     across: () => { image: string, id: number, ready?: Promise<void>,
 *         link: ReturnType<typeof import('@bottlify/cellar').openLink> | null,
 *         diagnostics: (whole?: boolean) => Promise<any>,
 *         input: (event: any, size: { width: number, height: number } | null) => boolean }[],
 *     libraries: () => string[],
 *     home: import('../layers/filesystem/internal/bundle/cache.js').BlocksHome }} deps
 *     `across`: the processes standing in workers, oldest first, each listed from its
 *     start and linked only once its worker joined (`diagnostics` null before); `libraries`:
 *     the system libraries the run's own program knew, once it is over; `reader`:
 *     the run's cache, which the session's pieces are kept in; `home`: the
 *     same cache as the bundles' blocks are kept in
 */
export async function buildSystemHost(deps){
    const { options, events, system, translationStore, reader, now, across, libraries,
        home } = deps;
    const core = await assembleModules({
        ...Object.fromEntries(LAYER_NAMES.map(name=>[name, false])),
        log: { categories: { ...CALLS_OFF, ...options.log?.categories },
            capacity: options.log?.capacity, bytes: options.log?.bytes, now, run: options.run },
        // What a file read as it is saved misses of the bundle under it, mounted below.
        filesystem: { volume: system.volume,
            fetchBlocks: (/** @type {any[]} */ needed)=>system.bundle?.fetch(needed)
                ?? Promise.resolve() },
    });
    const filesystem = core.api('filesystem');
    const journal = core.api('log');
    journalEvents(events, journal.journal?.() ?? journal, { shaders: options.log?.shaders });
    system.registry = createRunRegistry({
        windows: options.windows,
        // A 64-bit Windows keeps its machine keys in both views: a volume laid
        // out by one has them so whatever machine runs it.
        machine: options.layout ?? options.machine,
        directx: options.graphicsApi
            ? GRAPHICS_CHOICES[options.graphicsApi].directx ?? undefined : undefined,
        processorMhz: CORK_TSC_MHZ,
        processorName: processorName(SETTINGS, await engineVersion(options.cork)),
        // The keys a process in a worker reads are these: they name as many
        // processors as its cpu layer will say it has.
        processors: processorsFor({ executors: options.cpu?.cores }),
    });
    const run = /** @type {NonNullable<typeof options.run>} */ (options.run);
    system.windows = createWindowDirectory({ run, placed: placeWindows(run),
        onLoss: detail=>events.emit('loss', { api: 'user32', detail }) });
    const { seeded, stopSaving } = await openSession({ options, events,
        filesystem, registry: system.registry, inherited: false, system });
    // Cork's own decoder reads the bundle's blocks: no processor is asked.
    const blocks = await furnishVolume({ options, events, filesystem,
        blocks: await mountBundle({ options, events, translationStore, home,
            framesOf: ()=>recordFramesOf(options.cork) }), seeded, reader,
        registry: system.registry });
    system.bundle = blocks;
    // The output every process plays into, each placing its voices' mirrors in
    // its arena; the page's worklet reads the table. One the page did not hand in
    // is placed in the run's memory, for the run's life, from the first process
    // that plays (`open`), and the page told of it then; null while there is no room.
    const given = options.audio?.memory;
    /** @type {any} */
    let output = given && 'table' in given
        ? createMixer({ sampleRate: options.audio?.sampleRate, memory: given, run: options.run })
        : null;
    const openOutput = ()=>{
        if (output)
        {
            return output;
        }
        const made = outputMemory(options.run);
        if (made === null)
        {
            return null;
        }
        output = createMixer({ sampleRate: options.audio?.sampleRate, made });
        deps.soundOpened({ table: output.table });
        return output;
    };

    /** The run's own program: the first process standing. */
    const first = ()=>across()[0] ?? null;
    /**
     * What only a process has, asked of the run's own program: the first process
     * standing, which is the one that replaced it where it has gone.
     *
     * @param {string} path  a member of its machine, `debug.read`
     * @param {any[]} [args]
     */
    const ask = async(path, args = [])=>{
        for (;;)
        {
            const process = first();
            if (!process)
            {
                throw new Error(`${path}: no process of the run stands`);
            }
            try
            {
                // A worker still building its machine answers nothing yet.
                await process.ready;
                if (process.link === null)
                {
                    throw new Error(`${path}: process ${process.id} never joined its worker`);
                }
                return eventFrom(await process.link.call('facade', 'call', [path, args]));
            }
            catch (e){
                // A launcher gone while its game runs: the run's program is the
                // process that stands now, and the one that went answers nothing.
                if (across().includes(process))
                {
                    throw e;
                }
            }
        }
    };
    /** Every process standing, told the same. @param {string} method */
    const tellAll = method=>{
        for (const process of across())
        {
            // None before its worker joined, and none after it never did.
            if (process.link)
            {
                tellOpen(process.link, 'control', method, []);
            }
        }
    };
    /** Whether the run was last told to pause, for a tool that must draw a frame. */
    let pausedByCaller = false;
    /** The canvas the page's pointer is measured on, once attached. @type {any} */
    let viewport = null;
    /**
     * The run's own program's tables, as it last answered or as it ended:
     * what a reader of the run's diagnostics wants of its processor, its
     * pacing and its devices is there, not on this thread.
     *
     * @type {any[]}
     */
    let programTables = [];
    /**
     * The process whose tables are being asked for. It is asked again only once it answered:
     * looks more frequent than its answers would queue at it, each answer older than the last.
     *
     * @type {any}
     */
    let tablesAsked = null;
    /**
     * The tables this thread keeps for the run -- its journal, its sound
     * output, the window manager -- under the names a program's own tables
     * have where it runs on this thread. The program's journal and sound
     * (its phases, frames, pumps, buffers) are what a reader of a run wants
     * under those names, as with one process; this thread's go beside them,
     * always under the name given here, so a name says whose table it is.
     */
    const ownTables = new Map([['log', 'system-log'], ['audio', 'system-audio'],
        ['windows', 'windows']]);

    /**
     * The program's tables beside what this thread keeps for the run, and `whole` with what
     * takes a walk (`core.js`).
     *
     * @param {any[]} program @param {boolean} whole
     */
    const withProgram = (program, whole)=>{
        const own = [...core.diagnostics(null, whole),
            { name: 'audio', status: 'ready', metrics: output?.diagnostics() ?? {} },
            { name: 'windows', status: 'ready',
                metrics: system.windows.manager.diagnostics() },
            // The bundle, mounted here for every process to read.
            { name: 'system-bundle', status: 'ready',
                metrics: { bytesHeld: { heaps: blocks?.held?.() ?? {} } } },
            // The run's translation store, which only this thread holds, and the
            // compiled modules it keeps alive for the processes in workers.
            { name: 'system-store', status: 'ready',
                metrics: (whole ? translationStore?.stats?.() : null) ?? { measured: false,
                    reason: whole ? 'the run has no translation store'
                        : 'a walk of its records: debug.tables has it' } }];
        const theirs = program.filter(table=>ownTables.get(table.name) !== table.name);
        const named = new Set(theirs.map(table=>table.name));
        // The zones' sums over both threads' tables, the process's own sums
        // made again with what this thread holds.
        return withZones([...own.map(table=>({ ...table,
            name: ownTables.get(table.name) ?? table.name }))
            .filter(table=>!named.has(table.name)), ...theirs]);
    };
    return {
        log: {
            /** @param {'error' | 'warn' | 'info'} level @param {string} category @param {string} text */
            write: (level, category, text)=>journal[level](category, '{0}', text),
            /** @param {number} [since] @param {number} [limit] */
            drain: (since, limit)=>journal.drain(since, limit),
            /** @param {number} [count] */
            recent: count=>journal.recent(count),
            journal: ()=>journal.journal?.() ?? null,
            /** @param {string} category @param {string | number} level */
            setLevel: (category, level)=>journal.setLevel(category, level),
            /** @param {string | number} level */
            setDefaultLevel: level=>journal.setDefaultLevel(level),
            /** @param {number} [worst] */
            profile: worst=>journal.profile(worst),
            /** @param {number} [count] */
            frames: count=>journal.frames(count),
            memory: ()=>journal.memory(),
        },
        audio: {
            /** The output made where it does not stand yet: its memory, or null where no room. */
            open: ()=>openOutput()?.memory ?? null,
            /** What the output's slots need of this thread now: a gone process's closed. */
            settle: ()=>output?.settle(),
            table: ()=>output?.table ?? null,
            memory: ()=>output?.memory ?? null,
            format: ()=>outputFormat(options.audio?.sampleRate),
        },
        media: { instance: ()=>null },
        input: {
            /** @param {any} canvas */
            attach: canvas=>{
                viewport = canvas;
                return null;
            },
            detach: ()=>{
                viewport = null;
            },
            /** @param {any} event */
            send: event=>{
                // To the process of the window the run's manager says should
                // have it (`inputTarget`, where `routedInput` explains the rest).
                const standing = across();
                const { target, dropped } = inputRecipient(system.windows?.manager, event);
                if (dropped)
                {
                    return false;
                }
                const process = standing.find(each=>each.id === target) ?? standing.at(-1);
                return process ? process.input(event, viewport
                    ? { width: viewport.width, height: viewport.height } : null) : false;
            },
            poll: ()=>{},
            // The page's half has the keyboard's field; this thread has no page.
            showKeyboard: ()=>false,
            hideKeyboard: ()=>{},
            keyboardShown: ()=>false,
            /** @returns {ReturnType<typeof createInputRoute>} */
            route(){
                return createInputRoute(event=>this.send(event));
            },
        },
        pause: ()=>{
            pausedByCaller = true;
            tellAll('pause');
        },
        resume: ()=>{
            pausedByCaller = false;
            tellAll('resume');
        },
        paused: ()=>pausedByCaller,
        stop: ()=>tellAll('stop'),
        answerMessageBox: ()=>false,
        on: (/** @type {string} */ name, /** @type {(payload: any) => any} */ handler)=>
            events.on(name, handler),
        off: (/** @type {string} */ name, /** @type {(payload: any) => any} */ handler)=>
            events.off(name, handler),
        /** @param {(handle: number, text: string) => void} sink */
        attachLog(sink){
            events.on('output', (/** @type {any} */ payload)=>sink(payload.handle, payload.text));
        },
        guestProfile: {
            instructionStats: ()=>ask('guestProfile.instructionStats'),
            available: ()=>ask('guestProfile.available'),
            /** @param {any} how */
            start: how=>ask('guestProfile.start', [how]),
            stop: ()=>ask('guestProfile.stop'),
            read: ()=>ask('guestProfile.read'),
        },
        debug: {
            /**
             * The program's tables and the run's, whole: asked of the process where it stands.
             * @param {string} [layer]
             */
            tables: async layer=>{
                const program = await first()?.diagnostics(true).catch(()=>null);
                const tables = withProgram(Array.isArray(program) ? program : programTables, true);
                return layer === undefined ? tables
                    : tables.filter((/** @type {any} */ table)=>table.name === layer);
            },
            /** @param {number} address @param {number} length */
            read: (address, length)=>ask('debug.read', [address, length]),
            letGoModules: ()=>ask('debug.letGoModules'),
            /** @param {string} commandLine */
            start: commandLine=>ask('debug.start', [commandLine]),
            /** @param {number} [count] */
            ringTrace: count=>ask('debug.ringTrace', count === undefined ? [] : [count]),
            /** @param {boolean} [on] */
            ringPlay: on=>ask('debug.ringPlay', on === undefined ? [] : [on]),
            /** @param {{ instructions: number, from?: number, proof?: number, post?: string }} asked */
            stretch: asked=>ask('debug.stretch', [asked]),
            /** @param {boolean} on */
            checkDraws: on=>ask('debug.checkDraws', [on === true]),
            /** @param {boolean} on */
            handleWords: on=>ask('debug.handleWords', [on !== false]),
            modules: ()=>ask('debug.modules'),
            /** @param {number} address */
            moduleAt: address=>ask('debug.moduleAt', [address]),
            windows: ()=>ask('debug.windows'),
            desktop: ()=>ask('debug.desktop'),
            /** @param {number} address @param {any} how */
            hook: (address, how)=>ask('debug.hook', [address, how]),
            /** @param {string} [names] */
            callRingSkip: names=>ask('debug.callRingSkip', [names ?? '']),
            /**
             * Every process of the run standing, oldest first: the run's own
             * program is the first, and `diagnostics` answers for it alone --
             * an installer's real work is in the child its launcher started.
             */
            processes: ()=>across().map(each=>({ id: each.id, image: each.image })),
            /**
             * One standing process's tables, with what takes a walk (`debug.tables`).
             *
             * @param {number} id
             */
            diagnosticsOf: id=>{
                const process = across().find(each=>each.id === id);
                return process ? process.diagnostics(true)
                    : Promise.reject(new Error(`no process ${id} stands`));
            },
            ...liveDumpOf(options.device?.link, {
                pauseForPick: async()=>{
                    pausedByCaller = true;
                    // Wait for every pause before a failure can trigger resume.
                    const replies = await Promise.allSettled(across().map(async process=>{
                        await process.ready;
                        if (process.link)
                        {
                            await process.link.call('control', 'pause', []);
                        }
                    }));
                    for (const reply of replies)
                    {
                        if (reply.status === 'rejected')
                        {
                            throw reply.reason;
                        }
                    }
                },
                pause: ()=>{
                    pausedByCaller = true;
                    tellAll('pause');
                },
                resume: ()=>{
                    pausedByCaller = false;
                    tellAll('resume');
                },
                paused: ()=>pausedByCaller,
            }),
        },
        trace: ()=>ask('trace'),
        /**
         * The program's report while it stands; once it is over, the tables
         * it ended with (`diagnostics`), which is all a report after the run
         * can have of it - its buffers' list among them.
         */
        report(){
            return first() ? ask('report') : Promise.resolve({ diagnostics: this.diagnostics() });
        },
        recordedSession: ()=>ask('recordedSession'),
        registry: ()=>system.registry,
        // Asked while the program stands; once it is over, what it knew.
        systemLibraries: ()=>(across().length > 0 ? ask('systemLibraries') : libraries()),
        session: {
            export: ()=>filesystem.export(undefined, { everyName: true }),
            directories: ()=>filesystem.exportDirectories(),
            /** @param {any[]} changes @param {{ quiet?: boolean }} [how] */
            apply: (changes, how)=>filesystem.apply(changes, how),
            generation: ()=>filesystem.generation(),
            /** @param {number} mark */
            changesSince: mark=>filesystem.changesSince(mark),
            runVolume: ()=>filesystem.runVolume(),
        },
        files: {
            /** @param {string} path */
            list: path=>filesystem.list(path).map((/** @type {any} */ entry)=>({
                name: entry.name, path: entry.path, directory: entry.directory === true,
                size: entry.size ?? 0, modified: entry.modified ?? 0 })),
            /** @param {string} path */
            read: path=>readWholeFile(filesystem, blocks, path),
        },
        /** @param {string} path */
        readImage: (path, worker = false)=>readProgramImage(filesystem, blocks, path,
            options.layout ?? options.machine, worker, reader, options.run),
        /**
         * The program's tables as it last answered - asked again for the next
         * reader, unless an answer is still awaited - with the journal and the
         * sound output this thread keeps for the run.
         */
        diagnostics: ()=>{
            const process = first();
            if (process && process !== tablesAsked)
            {
                tablesAsked = process;
                // A process still joining its worker answers null, a gone one refuses.
                process.diagnostics().catch(()=>null).then(tables=>{
                    if (tablesAsked !== process)
                    {
                        return;
                    }
                    tablesAsked = null;
                    if (Array.isArray(tables))
                    {
                        programTables = tables;
                    }
                });
            }
            return withProgram(programTables, false);
        },
        /** The program's tables as it ended. @param {any[] | undefined} tables */
        ended: tables=>{
            // An answer still on its way is older than these.
            tablesAsked = null;
            if (Array.isArray(tables))
            {
                programTables = tables;
            }
        },
        dispose(){
            tellAll('stop');
            stopSaving();
            return core.dispose();
        },
    };
}
