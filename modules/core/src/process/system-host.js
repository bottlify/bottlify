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
import { Level } from '../layers/log/internal/journal.js';
import { engineContractProblem } from '../layers/cpu/engine.js';
import { cacheSpace } from '../layers/cache/module.js';
import { fileBytes } from '../layers/loader/internal/pe.js';
import { describeEvent, localProgramFile } from './libraries.js';
import { programInPlaceOf, systemProgramImage } from '../layers/win32/programs/table.js';
import { RUST_ONLY } from './cork-emitter.js';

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
    ?? '../../../cork/src/';

/**
 * The translator to load for `cork`: what the caller named, else
 * the one built beside this module (see `CORK`): that with no emitter in JavaScript where the
 * run emits by the Rust alone. A package has no other (`build.mjs`): a run that asks for one there
 * is refused, and told by what.
 *
 * @param {{ moduleUrl?: string, config?: { emitRust?: unknown } } | undefined} asked
 * @param {string} [here]
 */
export function corkArtifacts(asked, here = import.meta.url){
    if (RUST_ONLY && asked?.moduleUrl === undefined && asked?.config?.emitRust !== 'alone')
    {
        throw new Error('cork.config asks for the emitter in JavaScript, which this package does'
            + ` not have: it names ${Object.keys(asked?.config ?? {}).join(', ')}`);
    }
    return { moduleUrl: asked?.moduleUrl ?? new URL(CORK
        + (asked?.config?.emitRust === 'alone' ? 'index-rust.js' : 'index.js'), here).href };
}

/**
 * The translator's version, which the processor is named after: what its
 * entry module says. The module is the one the machine loads to run, so the
 * name follows whichever translator the run has, with nothing to keep in step.
 *
 * @param {Parameters<typeof corkArtifacts>[0]} cork
 * @returns {Promise<string | undefined>}
 */
export async function engineVersion(cork){
    const engine = await import(corkArtifacts(cork).moduleUrl);
    return typeof engine.version === 'string' ? engine.version : undefined;
}

/**
 * What is wrong with the translator's settings, by the translator that is to run: one of another
 * version may read others. cold: once a run
 *
 * @param {Parameters<typeof corkArtifacts>[0]} cork
 * @returns {Promise<string[]>}  none where its machine's own load of it is to say why it has none
 */
export async function settingProblemsOf(cork){
    const { moduleUrl } = corkArtifacts(cork);
    const engine = await import(moduleUrl).catch(()=>null); // cold: the same
    return engine?.settingProblems?.(cork?.config, 'cork.config.') ?? [];
}

/**
 * How the translator keeps its records (`RecordFrames`), which the store this side of it
 * reads and writes them by. Null for a module that is no engine of this core's: the
 * machine's own load of it says why.
 *
 * @param {Parameters<typeof corkArtifacts>[0]} cork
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
