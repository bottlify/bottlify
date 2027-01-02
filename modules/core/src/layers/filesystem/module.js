/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { FilesUnread } from '../../system/files-unread.js';
import { createRecent } from '../../system/recent.js';
import { ErrorCode, fsError } from './internal/errors.js';
import { fetchToSave } from './internal/fetch-to-save.js';
import {
    Disposition, SeekFrom, createFileTable, createSharing, flagsOf,
} from './internal/handles.js';
import { BLOCK_MISS } from './internal/bundle/source.js';
import { PIECE_SIZE, bytesOf, piecesOf } from './internal/memory-store.js';
import { createPageFileStore } from './internal/page-file.js';
import { watchReads } from './internal/read-watch.js';
import { createOverlay } from './internal/tree.js';
import { changeKindOf, createChangeWords } from './internal/change-words.js';
import {
    createDirectoryState,
    foldName,
    formatPath,
    splitPattern,
} from './internal/paths.js';

/** How much of a file to move at a time when renaming across the overlay. */
const MOVE_CHUNK = 1 << 20;

/** What this layer publishes as numbers (`log.metrics`): the files opened, each as it is, so
 * that whoever tells a load from the play after it asks nothing of this thread. */
const FILE_COUNTERS = ['opened'];

/**
 * A store path back into the components the rest of this layer works in.
 *
 * @param {string} path
 * @returns {string[]}
 */
const splitComponents = path=>path.split(/[\\/]/).filter(Boolean);

/**
 * A store path on its drive, as a program writes it.
 *
 * @param {string} drive @param {string} path
 */
const onDrive = (drive, path)=>(path.includes('/') || path.startsWith('\\')
    || path.endsWith('\\') || path.includes('\\\\')
    ? formatPath(drive, splitComponents(path)) : `${drive}:\\${path}`);

/**
 * Whether a path is written as `formatPath` writes the place it leads to: most are, and asking
 * after a file then makes no path anew.
 *
 * @param {string} path @param {string} drive @param {readonly string[]} components
 */
function leadsBy(path, drive, components){
    if (!path.startsWith(drive) || !path.startsWith(':\\', drive.length))
    {
        return false;
    }
    let at = drive.length + 2;
    for (let i = 0; i < components.length; i++)
    {
        if (i > 0 && !path.startsWith('\\', at++))
        {
            return false;
        }
        if (!path.startsWith(components[i], at))
        {
            return false;
        }
        at += components[i].length;
    }
    return at === path.length;
}

/**
 * What a tree said of a name, this caller's own, with its places on the drive.
 *
 * @param {any} entry @param {string} drive @param {readonly string[]} components
 * @param {string} [name]  of an entry in the folder they lead to
 * @param {string} [asked]  the path as it was asked for
 */
function onVolume(entry, drive, components, name, asked = ''){
    const path = leadsBy(asked, drive, components) ? asked : formatPath(drive, components);
    entry.path = name === undefined ? path : components.length === 0 ? path + name
        : `${path}\\${name}`;
    // A file of one name is known by it.
    entry.identity = entry.links > 1 ? onDrive(drive, entry.identity) : entry.path;
    return entry;
}

/** How often a read asks again for blocks it had fetched, before it fails. */
const MISS_FETCHES = 5;

/**
 * `read`'s answer, the blocks of each miss it throws fetched and it asked again.
 *
 * @template T @param {() => T} read @param {(blocks: any[]) => Promise<void>} fetch
 * @returns {Promise<T>}
 */
async function fetched(read, fetch){
    for (let fetches = 0; ; fetches++)
    {
        try
        {
            return read();
        }
        catch (e){
            const miss = /** @type {any} */ (e);
            if (miss?.code !== BLOCK_MISS || fetches === MISS_FETCHES)
            {
                throw e;
            }
            await fetch(miss.blocks);
        }
    }
}

/**
 * A file of the writable layer as `export` and `changesSince` hand it on: its
 * contents as the store keeps them, which a volume of the same kind takes in
 * `apply` without copying -- a child process's volume is its parent's -- and
 * its bytes whole, made only when something reads them: a session written
 * out, a bottle packed.
 *
 * One part of which is its source's still has `size` and `read` as well, which
 * fetches what is missing as a session's own unread file does (`LazySessionFile`):
 * `bytes` throws the source's miss where it is not all here.
 *
 * @param {any} tree @param {string[]} components @param {string} path
 * @param {(blocks: any[]) => Promise<void>} fetch  a source's miss
 * @returns {{ path: string, bytes: Uint8Array, size?: number,
 *     read?: (offset?: number, length?: number) => Promise<Uint8Array>,
 *     contents?: import('./internal/memory-store.js').FileContents }}
 */
const handedOut = (tree, components, path, fetch)=>{
    const contents = tree.contentsOf(components);
    if (!contents)
    {
        return { path, bytes: tree.share(components) };
    }
    /** @type {Uint8Array | null} */
    let whole = contents.flat;
    const entry = /** @type {{ path: string, bytes: Uint8Array,
        contents?: import('./internal/memory-store.js').FileContents }} */ ({ path });
    Object.defineProperty(entry, 'bytes', {
        enumerable: true,
        get: ()=>(whole ??= bytesOf(contents)),
    });
    // Not enumerable: a copy of the entry, or one posted to another thread,
    // carries the bytes and not the store's pieces.
    Object.defineProperty(entry, 'contents', { value: contents });
    // The bytes as the store keeps them, for a writer that takes them in parts.
    // Named apart from an installation's `pieces` (`@bottlify/installer`), an
    // array a reader takes this entry's for when it has one.
    Object.defineProperty(entry, 'parts', { configurable: true,
        value: ()=>(whole ? [whole] : piecesOf(contents)) });
    const { size, paged } = contents;
    if (paged && !whole)
    {
        /** @param {number} [offset] @param {number} [length] @param {Uint8Array} [into] */
        const read = (offset = 0, length = size - offset, into)=>
            fetched(()=>paged.read(offset, length, into), fetch).catch(e=>{
                throw new FilesUnread([{ path, error: e }]);
            });
        // Only a writer that finishes each part before asking for the next can
        // borrow it. Ordinary parts and reads still give the caller its own bytes.
        Object.defineProperty(entry, 'writeParts', {
            /** @param {{ spare?: Uint8Array }} pool */
            value: async function* (pool){
                if (!size)
                {
                    return;
                }
                const buffer = pool.spare ?? new Uint8Array(PIECE_SIZE);
                pool.spare = undefined;
                try
                {
                    for (let at = 0; at < size; at += PIECE_SIZE)
                    {
                        const length = Math.min(PIECE_SIZE, size - at);
                        // cold: a piece of a saved file, a disk's write behind each
                        yield paged.sourced ? await read(at, length, buffer)
                            : paged.read(at, length, buffer);
                    }
                }
                finally
                {
                    pool.spare = buffer;
                }
            },
        });
        if (!paged.sourced)
        {
            return entry;
        }
        Object.defineProperties(entry, {
            size: { value: size, enumerable: true },
            read: { value: read, enumerable: true },
            parts: { value: async function* (){
                for (let at = 0; at < size; at += PIECE_SIZE)
                {
                    // cold: a piece of a saved file, a disk's write behind each
                    yield await read(at, Math.min(PIECE_SIZE, size - at));
                }
            } },
        });
    }
    return entry;
};

/**
 * Each drive backed by a page file counts the whole file. Only its
 * first letter contributes, even when another process remounts a drive.
 * @param {Map<string, any>} writables
 */
const writableBytes = writables=>{
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let total = 0;
    for (let k = 0; k < letters.length; k++)
    {
        const store = writables.get(letters[k]);
        if (!store)
        {
            continue;
        }
        let first = true;
        if (store.pageFile)
        {
            for (let i = 0; i < k; i++)
            {
                if (writables.get(letters[i])?.pageFile === store.pageFile)
                {
                    first = false;
                    break;
                }
            }
        }
        if (first)
        {
            total += store.heldBytes?.() ?? 0;
        }
    }
    return total;
};

/**
 * filesystem -- the volume a Win32 program sees: drive letters, Windows path
 * rules, a read-only source under a writable layer, and open files.
 *
 * Nothing here knows what a HANDLE is or which error number an API returns.
 * That belongs to whoever implements CreateFile; this layer answers in named
 * failures and hands back handle objects, so the same volume can serve a
 * console program, a file dialog and a save routine without any of them
 * agreeing on numbering first.
 *
 * The backing stores are injected. A build with persistence supplies its own;
 * a build without one gets a writable layer here: on the run's page file
 * (`page-file.js`) where it was handed one, in memory otherwise, and either
 * behaves identically until it is closed.
 */

/** The filesystem layer's module for one graph; see `bringLayers`. */
export function createFilesystemModule(){
    /**
     * The instance this module object made last, for `diagnostics()` and
     * `dispose()`. Every graph is given module objects of its own
     * (`bringLayers`), so a child's graph built beside its parent's has
     * its own and neither one's going reaches the other's.
     *
     * The module contract puts both on the module rather than on the api, so
     * something outside a `create()` call has to be able to see in. That is
     * the only reason this exists, and it holds a reference rather than the
     * state itself -- the drives, the open files and the current directory
     * belong to the closure `create()` returns, so a second instance in one
     * realm cannot take the first one's volume. Disposing marks the instance
     * closed, so a call still in flight when the volume went away answers
     * "not found" instead of dereferencing what is gone.
     *
     * @type {any}
     */
    let current = null;

    return {
        name: 'filesystem',
        version: '0.1.0',
        requires: /** @type {readonly string[]} */ (['log']),

        /**
         * @param {any} config
         * @param {any} host  the module host, whose log is told what an export left out
         * @returns {Promise<any>}
         */
        async create(config, host){
            const log = host.requireApi('log');
            const counters = log.metrics.counters('filesystem', FILE_COUNTERS, FILE_COUNTERS);
            const toSave = fetchToSave(config?.fetchBlocks ?? (()=>Promise.resolve()));
            /** Names `export` could not read, each said once. @type {Set<string>} */
            const unreadable = new Set();
            /**
             * One file as `export` hands it on, or null where the tree lists a
             * name its store has nothing at: left out of the session, and said.
             *
             * @param {any} tree @param {string[]} components @param {string} path
             */
            const exported = (tree, components, path)=>{
                try
                {
                    return handedOut(tree, components, path, toSave.fetch);
                }
                catch (e){
                    if (/** @type {any} */ (e)?.code !== ErrorCode.NOT_FOUND)
                    {
                        throw e;
                    }
                    if (!unreadable.has(path))
                    {
                        unreadable.add(path);
                        log.warn('filesystem', `"${path}" is listed and has nothing to`
                            + ' read: left out of what was exported');
                    }
                    return null;
                }
            };
            /**
             * Every file under a directory, as `export` hands each on, into
             * `out`: what a junction shows, taken as files of its own. A chain
             * of junctions deeper than any a program makes is a loop, and stops.
             *
             * @param {any} tree @param {string} key @param {string[]} components
             * @param {({ path: string, bytes: Uint8Array }
             *     | { path: string, size: number, read: () => Promise<Uint8Array> })[]} out
             * @param {number} depth
             */
            const filesUnder = (tree, key, components, out, depth)=>{
                if (depth > 64)
                {
                    return;
                }
                for (const entry of tree.list(components))
                {
                    const child = [...components, entry.name];
                    if (entry.directory)
                    {
                        filesUnder(tree, key, child, out, depth + 1);
                        continue;
                    }
                    const file = exported(tree, child, formatPath(key, child));
                    if (file)
                    {
                        out.push(file);
                    }
                }
            };
            /**
             * The drives every process of a run shares, where this one was
             * handed them: one volume, as one Windows has. What each drive
             * changes is told to every process standing on it; the open
             * files and the current directory stay this process's.
             *
             * @type {{ drives: Map<string, any>, volumes: Map<string, any>,
             *     writables: Map<string, any>,
             *     watchers: import('../../system/walked.js').Walked<
             *         (key: string, path: string, kind: string) => void>,
             *     sharing?: import('./internal/handles.js').Sharing,
             *     revisions?: Int32Array,
             *     changes?: Pick<import('./internal/change-words.js').ChangeWords, 'lend' | 'leave'>
             *         & Partial<import('./internal/change-words.js').ChangeWords>,
             *     pageFile?: import('./internal/page-file.js').PageFile | null } | null}
             */
            const shared = config?.volume ?? null;
            /**
             * Where a writable layer made here keeps its pieces: the run's page
             * file, in the run's cache. A volume handed none has nowhere to keep
             * what a program writes, and a writable layer is refused.
             *
             * @type {import('./internal/page-file.js').PageFile | null}
             */
            const pageFile = shared?.pageFile ?? config?.pageFile ?? null;
            const newWritable = ()=>{
                if (!pageFile)
                {
                    throw new Error('filesystem: no page file to keep a writable layer in');
                }
                return createPageFileStore(pageFile);
            };
            // Every process's open files, which sharing is settled against:
            // a file one process holds on terms that share nothing is refused
            // to every other, as CreateFile's terms are the system's.
            if (shared && !shared.sharing)
            {
                shared.sharing = createSharing();
            }
            if (shared && !shared.changes)
            {
                shared.changes = createChangeWords();
            }
            const changeWords = shared?.changes ?? createChangeWords();
            const inherited = (shared?.drives.size ?? 0) > 0;
            /**
             * Everything this instance owns, and whether it is still open.
             *
             * The calls an api hands out close over this object rather than over
             * module-level bindings, because `create()` may run more than once in
             * one realm -- a process replacement does, and the plan for more than
             * one machine in a worker needs two at once -- so each run keeps its
             * own open files, and its own drives unless it was handed the run's.
             *
             * @type {{ drives: Map<string, any>, writables: Map<string, any>,
             *     volumes: Map<string, any>, directories: any, files: any, disposed: boolean,
             *     toSave: ReturnType<typeof fetchToSave>,
             *     reads: ReturnType<typeof watchReads> | null,
             *     unwatch: () => void,
             *     view: ((drive: string, components: string[]) => string[] | null) | null,
             *     bypass: number }}
             */
            const state = {
                drives: shared?.drives ?? new Map(),
                // What each drive says of itself as a volume: a disc names its
                // kind, its label and its serial; a drive that says nothing is
                // the machine's own disk.
                volumes: shared?.volumes ?? new Map(),
                // Each drive's writable layer, kept across a remount: mounting a
                // bundle on a drive puts its files under what is already written
                // there -- the machine's own directories, made before the game
                // was mounted -- rather than giving the drive a blank disk.
                writables: shared?.writables ?? new Map(),
                directories: null,
                files: createFileTable({ sharing: shared?.sharing,
                    onOpened: ()=>counters.add(0, 0, 1) }),
                reads: null,
                disposed: false,
                toSave,
                unwatch: ()=>{},
                /**
                 * The process's view of the volume where it is not the volume's
                 * own (`redirect`): a path's components as the process reaches
                 * them, or null for the path as named.
                 *
                 * @type {((drive: string, components: string[]) => string[] | null) | null}
                 */
                view: /** @type {((drive: string, components: string[]) => string[] | null) | null} */ (null),
                // Calls made as the system rather than the process, through no view.
                bypass: 0,
            };
            // What the writable layers hold of the heaps, into the run's memory once
            // a frame: their pieces are counted by each store as it keeps them.
            const heaps = log.metrics.held('filesystem', 'heaps', ['writable']);
            log.metrics.onFrame(()=>{
                if (!state.disposed)
                {
                    heaps.set('writable', writableBytes(state.writables));
                }
            });
            /**
             * A path resolved against the current directories, then through
             * the process's view.
             *
             * @param {string} path
             */
            const resolveInView = path=>{
                const resolved = state.directories.resolve(path);
                const seen = state.bypass > 0 ? null
                    : state.view?.(resolved.drive, resolved.components) ?? null;
                return seen === null ? resolved : { ...resolved, components: seen };
            };

            // Every writable path that changed, by drive, with the generation of its
            // last change: a copy of this volume kept elsewhere needs only what moved
            // since it was last brought up to date. 0 for one changed only through a
            // quiet `apply`, which is that copy's own. `kind` is what is still to be
            // announced of it, null for nothing.
            /** @typedef {{ key: string, path: string, generation: number,
             *     kind: string | null }} Touched */
            /** @type {Map<string, Map<string, Touched>>} */
            const touched = new Map();
            // Those to be announced. Paths and not a log: a program writes one save in
            // hundreds of writes, and the useful answer is "this file is different now", once.
            /** @type {Touched[]} */
            const changes = [];
            let generation = 0;
            let quiet = false;
            // A batch `apply` puts in as what the session already holds:
            // nothing about it is announced.
            let saved = false;
            /** @type {((changes: any[]) => void) | null} */
            let listener = config?.onChanged ?? null;
            let notifying = false;

            // Announced on a microtask so a burst of writes to one file becomes one
            // notification, and so nothing is announced from inside a guest call
            // that has not finished making the change it is announcing.
            const notify = ()=>{
                if (notifying || !listener)
                {
                    return;
                }
                notifying = true;
                queueMicrotask(()=>{
                    notifying = false;
                    const batch = changes.splice(0).map(entry=>{
                        const kind = /** @type {string} */ (entry.kind);
                        entry.kind = null;
                        return { path: formatPath(entry.key, splitComponents(entry.path)), kind };
                    });
                    if (batch.length > 0 && !state.disposed)
                    {
                        listener?.(batch);
                    }
                });
            };

            /**
             * @param {string} letter
             * @param {any} stores
             */
            const mount = (letter, stores)=>{
                const key = String(letter).toUpperCase();
                if (!/^[A-Z]$/.test(key))
                {
                    throw fsError(ErrorCode.INVALID_PATH, `"${letter}" is not a drive letter`);
                }
                const readOnly = stores?.readOnly === true;
                // Read-only media has a writable layer only because the overlay
                // is built around one; nothing ever lands in it, and it is not
                // the one a later writable mount of the letter finds.
                const writable = readOnly ? newWritable()
                    : stores?.writable ?? state.writables.get(key) ?? newWritable();
                if (!readOnly)
                {
                    state.writables.set(key, writable);
                }
                state.volumes.set(key, { ...stores?.volume, readOnly });
                // The run's word for the letter, which a drive mounted over
                // another raises too: what was read of the one before is not
                // this one's.
                const revision = shared?.revisions
                    ? { words: shared.revisions, index: key.charCodeAt(0) - 0x41 } : null;
                if (revision)
                {
                    Atomics.add(revision.words, revision.index, 1);
                }
                state.drives.set(key, createOverlay({
                    source: stores?.source ?? null,
                    writable,
                    readOnly,
                    revision,
                    changes: 'changed' in changeWords
                        ? /** @type {import('./internal/change-words.js').ChangeWords} */ (changeWords)
                        : null,
                    now: config?.now,
                    onChanged: shared
                        ? (path, kind)=>{
                            const { list } = shared.watchers;
                            for (let index = 0; index < list.length; index++)
                            {
                                list[index](key, path, kind);
                            }
                        }
                        : (path, kind)=>changed(key, path, kind),
                }));
            };
            /**
             * A write to a drive this process stands on, whichever process
             * made it.
             *
             * @param {string} key @param {string} path @param {string} kind
             */
            const changed = (key, path, kind)=>{
                // A record of the file changed, not its bytes: nothing to hand out.
                const counted = !quiet && kind !== 'named';
                if (!counted && saved)
                {
                    return;
                }
                let drive = touched.get(key);
                if (!drive)
                {
                    touched.set(key, drive = new Map());
                }
                let entry = drive.get(path);
                if (!entry)
                {
                    drive.set(path, entry = { key, path, generation: 0, kind: null });
                }
                if (counted)
                {
                    entry.generation = ++generation;
                }
                if (saved)
                {
                    return;
                }
                if (entry.kind === null)
                {
                    changes.push(entry);
                }
                else if (kind === 'named')
                {
                    // No bytes changed by it: what did change them is still to be announced.
                    return;
                }
                entry.kind = kind;
                notify();
            };
            shared?.watchers.add(changed);
            state.unwatch = ()=>shared?.watchers.delete(changed);

            for (const [letter, stores] of Object.entries(config?.drives ?? {}))
            {
                mount(letter, stores);
            }
            if (state.drives.size === 0)
            {
                mount('C', {});
            }

            // The process starts on the first drive it has, at its root, so that a
            // relative path resolves to something even before anyone sets it.
            state.directories = createDirectoryState({ drive: [...state.drives.keys()][0] });

            /** Where the last paths resolved lie, for the next question of each.
             * @type {ReturnType<typeof createRecent<object, any>>} */
            const located = createRecent(4);
            /**
             * @param {string} path
             * @param {boolean} [allowWildcard]
             */
            const locate = (path, allowWildcard = false)=>{
                const resolved = resolveInView(path);
                const known = located.get(resolved);
                if (known !== undefined && known.tree === state.drives.get(resolved.drive))
                {
                    return known;
                }
                if (resolved.device)
                {
                    throw Object.assign(
                        fsError(ErrorCode.IS_DEVICE,
                            `"${path}" names the ${resolved.device} device`),
                        { device: resolved.device });
                }
                if (resolved.wildcard && !allowWildcard)
                {
                    // Only enumeration expands a wildcard; an open takes the name
                    // literally, and a name cannot contain one.
                    throw fsError(ErrorCode.INVALID_PATH,
                        `"${path}" is a pattern, not a file name`);
                }
                const tree = state.drives.get(resolved.drive);
                if (!tree)
                {
                    throw fsError(ErrorCode.NO_SUCH_DRIVE,
                        `No drive ${resolved.drive}: is mounted`);
                }
                const at = {
                    tree,
                    drive: resolved.drive,
                    components: resolved.components,
                    key: `${foldName(resolved.drive)}:${foldName(resolved.components.join('\\'))}`,
                };
                // Not a pattern's: only an enumeration may ask of one.
                if (!resolved.wildcard)
                {
                    located.keep(resolved, at);
                    tree.remember?.(at.components);
                }
                return at;
            };

            /**
             * Refuses to remove or rename the process's current directory. A
             * Win32 process holds it open, without sharing deletion, from the
             * moment it becomes current until another one does, so Windows
             * answers its RemoveDirectory or MoveFile with a sharing violation.
             * Only the current drive's: another drive's is remembered, not held.
             *
             * @param {{ drive: string, key: string }} where @param {string} path
             */
            const mustNotBeCurrent = (where, path)=>{
                const drive = state.directories.drive();
                const held = state.directories.directoryOf(drive).join('\\');
                if (where.drive === drive
                    && where.key === `${foldName(drive)}:${foldName(held)}`)
                {
                    throw fsError(ErrorCode.SHARING_VIOLATION,
                        `"${path}" is the current directory, held open`);
                }
            };

            /**
             * Whether this instance is still open. A call that was in flight when
             * the machine was disposed must not find the volume gone: after
             * disposal every method answers the way it would for a file that is
             * not there, rather than dereferencing what disposal took away.
             */
            const live = ()=>!state.disposed;

            /** @param {any} handle @param {number} length @returns {Uint8Array} */
            const read = (handle, length)=>(live() ? state.files.read(handle, length)
                : new Uint8Array(0));
            state.reads = config?.watchReads === true ? watchReads(read) : null;

            current = state;
            return {
                ErrorCode,
                Disposition,
                SeekFrom,

                /**
                 * Whether the drives came from a process before this one,
                 * mounted and written already: what a mount, a save or a seed
                 * would put on a fresh volume is on it, and newer.
                 */
                inherited: ()=>inherited,

                /** The run's drives this process stands on, or null for drives of its own. */
                runVolume: ()=>shared,

                /** @param {string} letter @param {any} stores */
                mount: (letter, stores)=>{
                    if (live())
                    {
                        mount(letter, stores);
                    }
                },

                /**
                 * Says what has changed, once per file, after the writes settle.
                 *
                 * One way out, on purpose: nothing pulls files in behind a running
                 * program's back. What arrives from outside arrives through
                 * `apply`, and only when the caller asks for it.
                 *
                 * @param {(changes: { path: string, kind: string }[]) => void} handler
                 */
                onChanged(handler){
                    if (live())
                    {
                        listener = handler;
                    }
                },

                /**
                 * Puts files in from outside: a save restored from elsewhere, a
                 * config, an add-on.
                 *
                 * Through the overlay rather than into the store beneath it,
                 * because the overlay indexes the store once, at mount -- a write
                 * that went behind its back would be invisible until the next one.
                 *
                 * Refuses the whole batch if any of it names a file the guest holds
                 * open. Half an applied save is worse than none: the program reads
                 * a header from the new one and a body from the old.
                 *
                 * @param {{ path: string, bytes?: Uint8Array, delete?: boolean,
                 *     contents?: import('./internal/memory-store.js').FileContents }[]} batch
                 * @param {{ quiet?: boolean, saved?: boolean }} [options]  `quiet`:
                 *        what arrives is another copy's, and `changesSince` does not
                 *        report it back. `saved`: it is what the session already
                 *        holds, restored - quiet, and not announced to `onChanged`,
                 *        so nothing saves it again.
                 * @returns {number} how many entries were applied
                 */
                apply(batch, options){
                    if (!live())
                    {
                        return 0;
                    }
                    saved = options?.saved === true;
                    quiet = saved || options?.quiet === true;
                    // Changes from outside name the volume's own paths, through no
                    // process's view of it.
                    state.bypass++;
                    try
                    {
                        for (const entry of batch)
                        {
                            // Held open by this process or any other on the volume.
                            if (state.files.isOpen(locate(entry.path).key))
                            {
                                throw fsError(ErrorCode.SHARING_VIOLATION,
                                    `"${entry.path}" is open; the batch was not applied`);
                            }
                        }

                        for (const entry of batch)
                        {
                            const { tree, components } = locate(entry.path);
                            if (entry.delete)
                            {
                                if (tree.stat(components))
                                {
                                    tree.removeFile(components);
                                }
                                continue;
                            }

                            // The parent may not exist yet: what arrives from outside
                            // carries its own shape, and a save lives in a directory
                            // the program has not created yet on a fresh install.
                            for (let depth = 1; depth < components.length; depth++)
                            {
                                const parent = components.slice(0, depth);
                                if (!tree.stat(parent))
                                {
                                    tree.createDirectory(parent);
                                }
                            }
                            if (!tree.stat(components))
                            {
                                tree.createFile(components);
                            }
                            if (entry.contents)
                            {
                                tree.replace(components, null, entry.contents);
                            }
                            else
                            {
                                tree.replace(components, entry.bytes ?? new Uint8Array(0));
                            }
                        }
                        return batch.length;
                    }
                    finally
                    {
                        state.bypass--;
                        quiet = false;
                        saved = false;
                    }
                },

                /** Moves with every change to a writable file; `changesSince` takes it. */
                generation: ()=>generation,

                /**
                 * The files changed after `mark`, as they stand now: the bytes of
                 * one that exists, a deletion for one that does not.
                 *
                 * @param {number} mark  A `generation` read earlier.
                 * @returns {{ path: string, bytes?: Uint8Array, delete?: boolean }[]}
                 */
                changesSince(mark){
                    /** @type {{ path: string, bytes?: Uint8Array, delete?: boolean }[]} */
                    const out = [];
                    if (!live())
                    {
                        return out;
                    }
                    for (const entry of [...touched.values()].flatMap(drive=>[...drive.values()]))
                    {
                        if (entry.generation <= mark)
                        {
                            continue;
                        }
                        const tree = state.drives.get(entry.key);
                        const components = splitComponents(entry.path);
                        const path = formatPath(entry.key, components);
                        const found = tree?.stat(components);
                        out.push(!tree || !found || found.directory
                            ? { path, delete: true }
                            : handedOut(tree, components, path, toSave.fetch));
                    }
                    return out;
                },

                /**
                 * Everything the writable layer holds: what a session is made of.
                 *
                 * The source is not in it. A bundle is named by its own digest and
                 * fetched, never uploaded, so what travels is only what the program
                 * itself produced. A session laid under the writable layer is
                 * (`session-source.js`): a file of it the program has not written
                 * is in it as the session handed it - `{ path, size, read }`,
                 * its bytes read when `read` is called.
                 *
                 * A file with more than one name is in it once, under the path
                 * its bytes are kept at, and `exportLinks` gives its other
                 * names -- unless `everyName` asks for each name as a file of
                 * its own: what a reader that keeps no links takes, a bottle's
                 * read-only files among them.
                 *
                 * @param {string} [letter]
                 * @param {{ everyName?: boolean }} [options]
                 * @returns {({ path: string, bytes: Uint8Array }
                 *     | { path: string, size: number, read: () => Promise<Uint8Array> })[]}
                 */
                export(letter, options){
                    if (!live())
                    {
                        return [];
                    }
                    /** @type {({ path: string, bytes: Uint8Array }
                     *     | { path: string, size: number, read: () => Promise<Uint8Array> })[]} */
                    const out = [];
                    for (const [key, tree] of state.drives)
                    {
                        if (letter && key !== String(letter).toUpperCase())
                        {
                            continue;
                        }
                        for (const entry of tree.writableFiles())
                        {
                            const components = splitComponents(entry.path);
                            const file = exported(tree, components, formatPath(key, components));
                            if (file)
                            {
                                out.push(file);
                            }
                        }
                        // The session under the writable layer, the files the
                        // program has not touched, as the session handed them.
                        out.push(.../** @type {any[]} */ (tree.keptFiles?.() ?? []));
                        for (const record of options?.everyName ? tree.links() : [])
                        {
                            // A reparse point's file is its own owner, already out.
                            if (record.reparse && !record.junction)
                            {
                                continue;
                            }
                            // A junction's files go under its name as well:
                            // a reader that keeps no links keeps no junction.
                            if (record.junction)
                            {
                                for (const name of record.names)
                                {
                                    filesUnder(tree, key, splitComponents(name), out, 0);
                                }
                                continue;
                            }
                            for (const name of record.names)
                            {
                                const components = splitComponents(name);
                                const file = exported(tree, components,
                                    formatPath(key, components));
                                if (file)
                                {
                                    out.push(file);
                                }
                            }
                        }
                    }
                    return out;
                },

                /**
                 * The empty directories the writable layer holds, as full paths:
                 * the part of a session `export` cannot carry.
                 *
                 * @param {string} [letter]
                 * @returns {string[]}
                 */
                exportDirectories(letter){
                    if (!live())
                    {
                        return [];
                    }
                    /** @type {string[]} */
                    const out = [];
                    for (const [key, tree] of state.drives)
                    {
                        if (letter && key !== String(letter).toUpperCase())
                        {
                            continue;
                        }
                        for (const path of tree.writableDirectories())
                        {
                            out.push(onDrive(key, path));
                        }
                    }
                    return out;
                },

                /** @returns {string[]} */
                drives: ()=>live() ? [...state.drives.keys()] : [],

                /**
                 * What a drive says of itself as a volume, as it was mounted:
                 * `readOnly`, and for a disc its `kind` (`'cdrom'`), `label`,
                 * `serial`, `size` in bytes and whether its names are `unicode`.
                 * Null for a letter nothing is mounted under.
                 *
                 * @param {string} letter
                 * @returns {Record<string, any> | null}
                 */
                volume(letter){
                    if (!live())
                    {
                        return null;
                    }
                    return state.volumes.get(String(letter).slice(0, 1).toUpperCase()) ?? null;
                },

                /**
                 * The device a path names, if it names one: `resolve` for that alone.
                 *
                 * @param {string} path @returns {string | null}
                 */
                deviceOf: path=>(live() ? resolveInView(path).device ?? null : null),

                /**
                 * Resolves a path without touching the volume. This is what a
                 * caller uses to find out that a path names a device before it
                 * tries to open a file by that name.
                 *
                 * @param {string} path
                 */
                resolve(path){
                    if (!live())
                    {
                        return { drive: '', components: [], device: null, wildcard: false,
                            path: '' };
                    }
                    const resolved = resolveInView(path);
                    return { ...resolved, path: formatPath(resolved.drive, resolved.components) };
                },

                /**
                 * Sets the process's view of the volume: every path it names -
                 * an open, a search, a resolve - goes through `view` after it is
                 * made absolute, and reaches the components it answers, or the
                 * path as named for null. What a 32-bit process on a 64-bit
                 * Windows reaches of the system folder is win32's to say
                 * (file system redirection); the volume knows nothing of it.
                 *
                 * @param {((drive: string, components: string[]) => string[] | null) | null} view
                 */
                redirect(view){
                    state.view = view;
                },

                /**
                 * Runs `fn` with the volume as the system sees it, through no
                 * view: what the embedder reads, the machine's own folders, a
                 * 64-bit service's files.
                 *
                 * @template T @param {() => T} fn @returns {T}
                 */
                unredirected(fn){
                    state.bypass++;
                    try
                    {
                        return fn();
                    }
                    finally
                    {
                        state.bypass--;
                    }
                },

                /** @returns {string} the current directory, as a full path. */
                currentDirectory(){
                    if (!live())
                    {
                        return '';
                    }
                    const drive = state.directories.drive();
                    return formatPath(drive, state.directories.directoryOf(drive));
                },

                /**
                 * Moves the current directory, refusing a directory that is not
                 * there -- the check is the point, since everything relative
                 * afterwards is resolved against it.
                 *
                 * @param {string} path
                 */
                setCurrentDirectory(path){
                    if (!live())
                    {
                        return;
                    }
                    const { tree, drive, components } = locate(path);
                    const entry = tree.stat(components);
                    if (!entry)
                    {
                        throw fsError(ErrorCode.PATH_NOT_FOUND, `No directory at "${path}"`);
                    }
                    if (!entry.directory)
                    {
                        throw fsError(ErrorCode.NOT_A_DIRECTORY, `"${path}" is not a directory`);
                    }
                    state.directories.setCurrent(drive, components);
                },

                /** @param {string} path @returns {any} */
                stat(path, into = undefined){
                    if (!live())
                    {
                        return null;
                    }
                    const { tree, drive, components } = locate(path);
                    const entry = into && tree.look ? tree.look(components, into)
                        : tree.stat(components);
                    return entry && onVolume(entry, drive, components, undefined, path);
                },

                /**
                 * The number of the file at `path` on its volume, the same
                 * under every name and across renames (the tree's `fileId`).
                 *
                 * @param {string} path @returns {number}
                 */
                fileId(path){
                    if (!live())
                    {
                        return 0;
                    }
                    const { tree, components } = locate(path);
                    return tree.fileId(components);
                },

                /**
                 * Where the file at `path` lies in the run's cache, read there in place by
                 * any thread (the tree's `placeOf`): its bundle blocks' names, and those
                 * not there yet. Null for a file the program wrote, or kept elsewhere.
                 *
                 * @param {string} path
                 * @param {boolean} [scan] list missing blocks for a prefetch
                 * @returns {import('./internal/memory-store.js').FilePlace | null}
                 */
                placeOf(path, scan = true){
                    if (!live())
                    {
                        return null;
                    }
                    const { tree, components } = locate(path);
                    return tree.placeOf?.(components, scan) ?? null;
                },

                /**
                 * The full path `path` reaches, as the volume spells it, every
                 * junction on the way taken; the last name is not followed.
                 *
                 * @param {string} path @returns {string}
                 */
                finalPath(path){
                    if (!live())
                    {
                        return path;
                    }
                    const { tree, drive, components } = locate(path);
                    return formatPath(drive, tree.finalPath(components));
                },

                /**
                 * Where the file numbered `id` is on the volume `path` is on,
                 * as a full path: null for a number no file there has.
                 *
                 * @param {string} path @param {number} id @returns {string | null}
                 */
                pathOfFileId(path, id){
                    if (!live())
                    {
                        return null;
                    }
                    const { tree, drive } = locate(path);
                    const components = tree.pathOfId(id);
                    return components ? formatPath(drive, components) : null;
                },

                /**
                 * Every name the file at `path` has, as full paths: its own
                 * alone unless it is linked.
                 *
                 * @param {string} path @returns {string[]}
                 */
                namesOf(path){
                    if (!live())
                    {
                        return [];
                    }
                    const { tree, drive } = locate(path);
                    return tree.namesOf(locate(path).components).map(
                        (/** @type {string} */ name)=>onDrive(drive, name));
                },

                /**
                 * Stamps a file with a modification time of the caller's choosing.
                 *
                 * @param {string} path @param {number} modified  Milliseconds since the epoch.
                 */
                setModified(path, modified){
                    if (!live())
                    {
                        return;
                    }
                    const { tree, components } = locate(path);
                    tree.setModified(components, modified);
                },

                /**
                 * Lists a directory. A trailing wildcard component is taken as the
                 * filter, so a search path can be passed whole.
                 *
                 * @param {string} path @param {string} [pattern]
                 * @returns {any[]}
                 */
                list(path, pattern){
                    if (!live())
                    {
                        return [];
                    }
                    const split = pattern === undefined
                        ? splitPattern(path)
                        : { directory: path, pattern };
                    const { tree, drive, components } = locate(split.directory);
                    return tree.list(components, split.pattern ?? undefined).map(
                        (/** @type {any} */ entry)=>onVolume(entry, drive, components, entry.name));
                },

                /** @param {string} path @returns {boolean} true when it was created. */
                createDirectory(path){
                    if (!live())
                    {
                        return false;
                    }
                    const { tree, components } = locate(path);
                    return tree.createDirectory(components);
                },

                /** @param {string} path */
                removeDirectory(path){
                    if (!live())
                    {
                        return;
                    }
                    const where = locate(path);
                    mustNotBeCurrent(where, path);
                    where.tree.removeDirectory(where.components);
                },

                /** @param {string} path */
                deleteFile(path){
                    if (!live())
                    {
                        return;
                    }
                    const { tree, components, key } = locate(path);
                    if (tree.stat(components))
                    {
                        state.files.mayRemove(key, path);
                    }
                    tree.removeFile(components);
                },

                /**
                 * Whether the file at `path` may be renamed or deleted as its
                 * opens stand: SHARING_VIOLATION thrown when one that holds
                 * access does not share deletion.
                 *
                 * @param {string} path
                 */
                mayRemove(path){
                    if (live())
                    {
                        const where = locate(path);
                        mustNotBeCurrent(where, path);
                        state.files.mayRemove(where.key, path);
                    }
                },

                /**
                 * Holds the directory at `path` open on `access` and `share`,
                 * as CreateFile with FILE_FLAG_BACKUP_SEMANTICS opens one:
                 * its number, or SHARING_VIOLATION thrown when the opens
                 * already there do not allow it (NOT_FOUND for no directory).
                 *
                 * @param {string} path
                 * @param {import('./internal/handles.js').AccessFlags} access
                 * @param {import('./internal/handles.js').AccessFlags} share
                 * @returns {number}
                 */
                holdDirectory(path, access, share){
                    const where = locate(path);
                    const entry = where.tree.stat(where.components);
                    if (!entry?.directory)
                    {
                        throw fsError(ErrorCode.NOT_FOUND, `No directory at "${path}"`);
                    }
                    return state.files.holdDirectory({ key: where.key, path: entry.path,
                        access: { read: !!access.read, write: !!access.write,
                            delete: !!access.delete },
                        share: { read: !!share.read, write: !!share.write,
                            delete: !!share.delete } });
                },

                /** @param {number} token */
                releaseDirectory(token){
                    if (live())
                    {
                        state.files.releaseDirectory(token);
                    }
                },

                /** @param {string} path @returns {boolean} whether any process holds it open */
                isOpen: path=>live() && state.files.isOpen(locate(path).key),

                /**
                 * How a section of this process maps the file, or null.
                 *
                 * @param {string} path
                 * @returns {'readonly' | 'readwrite' | 'image' | null}
                 */
                mappedAs: path=>(live() ? state.files.mappedAs(locate(path).key) : null),

                /**
                 * A section's own hold on the file an open handle has: the same
                 * file, read (and written, for a read-write section) through
                 * it, held on the section's terms once the handle is closed.
                 *
                 * @param {any} handle @param {'readonly' | 'readwrite' | 'image'} kind
                 */
                reopenSection(handle, kind){
                    if (!live())
                    {
                        return null;
                    }
                    return state.files.open({ tree: handle.tree, key: handle.key,
                        components: handle.components,
                        access: { read: true, write: kind === 'readwrite' },
                        disposition: Disposition.OPEN_EXISTING, section: kind });
                },

                /**
                 * Gives the file at `existing` the further name `name`, a hard
                 * link: one file under both, a write through either seen
                 * through the other, its bytes gone with its last name. Both
                 * have to be on one drive.
                 *
                 * @param {string} name @param {string} existing
                 */
                link(name, existing){
                    if (!live())
                    {
                        return;
                    }
                    const from = locate(existing);
                    const to = locate(name);
                    if (from.tree !== to.tree)
                    {
                        throw fsError(ErrorCode.NOT_SAME_DEVICE,
                            `"${existing}" and "${name}" are on different drives`);
                    }
                    from.tree.link(from.components, to.components);
                },

                /**
                 * Sets a reparse point on the file or directory at `path`, what
                 * FSCTL_SET_REPARSE_POINT does; null takes it off. `target`,
                 * the place a mount point or a symbolic link names, makes it
                 * stand for that place when it is on the same drive - a
                 * directory's contents reached and listed through it; one on
                 * another drive is kept and stands for nothing here. Taking
                 * it off leaves the target as it was.
                 *
                 * @param {string} path
                 * @param {{ tag: number, data: Uint8Array | null, target: string | null }
                 *     | null} point
                 * @returns {boolean | undefined}  whether the target was on the same drive
                 */
                setReparse(path, point){
                    if (!live())
                    {
                        return;
                    }
                    const at = locate(path);
                    if (point === null)
                    {
                        at.tree.setReparse(at.components, null);
                        return true;
                    }
                    const to = point.target === null ? null : locate(point.target);
                    const here = to !== null && to.tree === at.tree;
                    at.tree.setReparse(at.components, { tag: point.tag, data: point.data,
                        target: here ? to.components : null });
                    return to === null || here;
                },

                /**
                 * Sets the attribute bits of the file or directory at `path`,
                 * or forgets them with null: kept on the volume for every name
                 * of the file, and in the session.
                 *
                 * @param {string} path @param {number | null} attributes
                 */
                setAttributes(path, attributes){
                    if (!live())
                    {
                        return;
                    }
                    const at = locate(path);
                    at.tree.setAttributes(at.components, attributes);
                },

                /**
                 * The reparse point at `path` as it was set, null for none.
                 *
                 * @param {string} path
                 * @returns {{ tag: number, data: Uint8Array | null } | null}
                 */
                reparseOf(path){
                    if (!live())
                    {
                        return null;
                    }
                    const at = locate(path);
                    return at.tree.reparseOf(at.components);
                },

                /**
                 * The files with more than one name, as full paths: the path
                 * each one's bytes travel under in `export`, and its other
                 * names - the part of a session `export` cannot carry. A
                 * junction is one too: the directory it stands for as the
                 * owner, the junction as its name, `junction` set.
                 *
                 * @param {string} [letter]
                 * @returns {import('./internal/tree.js').LinkRecord[]}
                 */
                exportLinks(letter){
                    if (!live())
                    {
                        return [];
                    }
                    /** @type {import('./internal/tree.js').LinkRecord[]} */
                    const out = [];
                    for (const [key, tree] of state.drives)
                    {
                        if (letter && key !== String(letter).toUpperCase())
                        {
                            continue;
                        }
                        for (const record of tree.links())
                        {
                            out.push({ owner: onDrive(key, record.owner),
                                names: record.names.map((/** @type {string} */ path)=>
                                    onDrive(key, path)),
                                ...record.junction ? { junction: true } : {},
                                ...record.reparse ? { reparse: record.reparse } : {},
                                ...record.id !== undefined ? { id: record.id } : {},
                                ...record.attributes !== undefined
                                    ? { attributes: record.attributes } : {},
                                ...record.target
                                    ? { target: onDrive(key, record.target) }
                                    : {} });
                        }
                    }
                    return out;
                },

                /**
                 * Gives files the further names `exportLinks` recorded, once
                 * `apply` has put the files themselves in. A record whose names
                 * span drives, or whose file is not there, is passed over.
                 *
                 * @param {import('./internal/tree.js').LinkRecord[]} records
                 * @param {{ saved?: boolean }} [options]  as `apply` takes it
                 */
                applyLinks(records, options){
                    if (!live())
                    {
                        return;
                    }
                    saved = options?.saved === true;
                    quiet = saved;
                    try
                    {
                        for (const record of records)
                        {
                            const owner = locate(record.owner);
                            const names = record.names.map(path=>locate(path))
                                .filter(at=>at.tree === owner.tree);
                            const target = record.target ? locate(record.target) : null;
                            owner.tree.restoreLinks([{ owner: owner.components.join('\\'),
                                names: names.map(at=>at.components.join('\\')),
                                ...record.junction ? { junction: true } : {},
                                ...record.reparse ? { reparse: record.reparse } : {},
                                ...record.id !== undefined ? { id: record.id } : {},
                                ...record.attributes !== undefined
                                    ? { attributes: record.attributes } : {},
                                ...target && target.tree === owner.tree
                                    ? { target: target.components.join('\\') } : {} }]);
                        }
                    }
                    finally
                    {
                        quiet = false;
                        saved = false;
                    }
                },

                /**
                 * Has every change of a file of the volume, by any process on it, raise a word
                 * of the process's until it leaves (`change-words.js`).
                 *
                 * @param {number} process @param {Int32Array} words  `CHANGE_WORDS` of them
                 */
                lendChanges: (process, words)=>changeWords.lend(process, words),
                /** @param {number} process */
                leaveChanges: process=>changeWords.leave(process),
                /** Which of those words an open file's changes raise. @param {any} handle */
                changeKind: handle=>changeKindOf(handle.tree.stat(handle.components)?.identity
                    ?? handle.path),
                /**
                 * What tells the file an open's name is of from another that had the name before:
                 * where it is kept, its length and when it was written. Empty where there is none.
                 *
                 * @param {any} handle
                 */
                versionOf(handle){
                    const found = handle.tree.stat(handle.components);
                    return found ? `${found.identity} ${found.size} ${found.modified}` : '';
                },

                /**
                 * Opens a file.
                 *
                 * @param {string} path
                 * @param {Object} [options]
                 * @param {boolean} [options.read]
                 * @param {boolean} [options.write]
                 * @param {boolean} [options.shareRead]
                 * @param {boolean} [options.shareWrite]
                 * @param {boolean} [options.delete]  DELETE access.
                 * @param {boolean} [options.shareDelete]  FILE_SHARE_DELETE.
                 * @param {string} [options.disposition]  One of Disposition.
                 * @param {boolean} [options.inherited]  A handle another process
                 *     opened and handed on: the same open file, its terms agreed.
                 * @param {boolean} [options.asksWhetherThere]  A file that is not there is
                 *     answered `undefined` and not thrown.
                 */
                open(path, options = {}){
                    if (!live())
                    {
                        return null;
                    }
                    const { tree, components, key } = locate(path);
                    return state.files.open({
                        tree,
                        key,
                        components,
                        access: flagsOf(options.read !== false, options.write === true,
                            options.delete === true),
                        share: flagsOf(options.shareRead !== false, options.shareWrite === true,
                            options.shareDelete === true),
                        disposition: options.disposition ?? Disposition.OPEN_EXISTING,
                        inherited: options.inherited === true,
                        asksWhetherThere: options.asksWhetherThere === true,
                    });
                },

                read: state.reads?.read ?? read,
                /**
                 * @param {any} handle @param {number} length
                 * @param {(bytes: Uint8Array, at: number) => void} put
                 * @returns {number}
                 */
                readInto: (handle, length, put)=>live()
                    ? state.files.readInto(handle, length, put)
                    : 0,
                /**
                 * @param {any} handle @param {Uint8Array} bytes
                 * @param {boolean} [urgent]  room is made of the programs' own frames where
                 *     need be: only by a caller that borrows no guest memory
                 * @returns {number}
                 */
                write: (handle, bytes, urgent)=>
                    live() ? state.files.write(handle, bytes, urgent) : 0,
                /**
                 * One open file's bytes made another's on its drive, by the drive itself
                 * (`tree.js`): false where that did not do it whole.
                 *
                 * @param {any} from @param {any} to
                 */
                copyWithin: (from, to)=>live() && from.tree === to.tree
                    && from.tree.copyWithin(from.components, to.components) === true,
                /** @param {any} handle @param {number} offset @param {string} [from] */
                seek: (handle, offset, from)=>{
                    if (live())
                    {
                        state.files.seek(handle, offset, from);
                    }
                },
                /** @param {any} handle */
                position: handle=>live() ? state.files.position(handle) : 0,
                /** @param {any} handle */
                size: handle=>live() ? state.files.size(handle) : 0,
                /** @param {any} handle */
                setEndOfFile: handle=>{
                    if (live())
                    {
                        state.files.setEnd(handle);
                    }
                },
                /** @param {any} handle */
                close: handle=>{
                    if (live())
                    {
                        state.files.close(handle);
                    }
                },
                openFiles: ()=>live() ? state.files.list() : [],

                /**
                 * Moves a name to another name.
                 *
                 * A file moved within its drive is given the new name and keeps
                 * its bytes: an installer writes every file it unpacks under a
                 * temporary name and renames it, a gigabyte at a time. One the
                 * read-only source holds, where nothing can be renamed, is copied
                 * up first (`tree.js`), and its old name left the tombstone that
                 * keeps it from coming back from the source. A file moved to
                 * another drive is a copy followed by a delete.
                 *
                 * A file renamed through a handle that holds it for deletion
                 * (`held`) is not asked again whether its opens let it go:
                 * every other open was admitted against that handle's right to
                 * delete it, as Windows renames through a file object.
                 *
                 * @param {string} from
                 * @param {string} to
                 * @param {{ held?: boolean }} [options]
                 */
                rename(from, to, { held = false } = {}){
                    if (!live())
                    {
                        return;
                    }
                    const entry = this.stat(from);
                    if (!entry)
                    {
                        throw fsError(ErrorCode.NOT_FOUND, `${from} does not exist`);
                    }
                    const leavingName = locate(from);
                    const arrivingName = locate(to);
                    if (leavingName.key === arrivingName.key
                        && leavingName.tree === arrivingName.tree)
                    {
                        // The same name: nothing to do, or only its spelling
                        // to change, which goes by way of another name.
                        if (entry.name === arrivingName.components.at(-1))
                        {
                            return;
                        }
                        let step = 0;
                        while (this.stat(`${to}.~${step}`))
                        {
                            step++;
                        }
                        this.rename(from, `${to}.~${step}`, { held });
                        this.rename(`${to}.~${step}`, to, { held });
                        return;
                    }
                    if (this.stat(to))
                    {
                        throw fsError(ErrorCode.ALREADY_EXISTS, `${to} already exists`);
                    }
                    if (!entry.directory && !held)
                    {
                        state.files.mayRemove(locate(from).key, from);
                    }

                    if (entry.directory)
                    {
                        // Refused before a child moves, not by the last step.
                        mustNotBeCurrent(locate(from), from);
                        // Into its own subtree it would never finish: each
                        // name moved makes another under the one being moved.
                        // Windows refuses it. A reparse point is moved by itself.
                        const { tree } = leavingName;
                        const here = tree === arrivingName.tree;
                        if (here && !entry.reparseTag
                            && tree.holds(leavingName.components, arrivingName.components))
                        {
                            throw fsError(ErrorCode.SHARING_VIOLATION,
                                `${from} cannot be moved into itself, to ${to}`);
                        }
                        this.createDirectory(to);
                        if (here)
                        {
                            tree.carryFile(leavingName.components, arrivingName.components);
                        }
                        if (entry.reparseTag)
                        {
                            // What it stands for stays where it is.
                            const point = tree.reparseOf(leavingName.components);
                            arrivingName.tree.setReparse(arrivingName.components,
                                { ...point, target: here && entry.junction
                                    ? splitComponents(entry.junction) : null });
                            this.removeDirectory(from);
                            return;
                        }
                        for (const child of this.list(from))
                        {
                            this.rename(`${from}\\${child.name}`, `${to}\\${child.name}`);
                        }
                        this.removeDirectory(from);
                        return;
                    }

                    const leaving = locate(from);
                    const arriving = locate(to);
                    if (leaving.tree === arriving.tree
                        && leaving.tree.moveFile(leaving.components, arriving.components))
                    {
                        // A file renamed while open stays the file its
                        // handles have: an NGen worker renames the native
                        // image it wrote and goes on asking its size.
                        state.files.moved({ tree: leaving.tree, from: leaving.key,
                            to: arriving.key, components: arriving.components,
                            path: leaving.tree.stat(arriving.components)?.path ?? to });
                        return;
                    }

                    const source = this.open(from, { read: true });
                    const destination = this.open(to, {
                        write: true,
                        disposition: Disposition.CREATE_NEW,
                    });
                    try
                    {
                        // Each piece written from where the source holds it, in
                        // order: what a program moves is as large as what it
                        // shipped, and no array of its own sits between the two.
                        while (state.files.readInto(source, MOVE_CHUNK,
                            (/** @type {Uint8Array} */ piece)=>state.files.write(destination,
                                piece)) > 0)
                        {
                            // Until the source has no more.
                        }
                    }
                    finally
                    {
                        state.files.close(source);
                        state.files.close(destination);
                    }
                    this.deleteFile(from);
                },
            };
        },

        /** @returns {import('../../system/contract.js').ModuleDiagnostics} */
        diagnostics(){
            const instance = current;
            if (!instance || instance.disposed)
            {
                return { name: 'filesystem', version: '0.1.0', status: 'created', metrics: {} };
            }
            /** @type {Record<string, any>} */
            const volumes = {};
            for (const [letter, tree] of instance.drives)
            {
                const described = instance.volumes.get(letter);
                volumes[`${letter}:`] = {
                    ...tree.diagnostics(),
                    ...described?.readOnly ? { readOnly: true } : {},
                    ...described?.kind ? { kind: described.kind, label: described.label } : {},
                };
            }
            let pageFile;
            for (const store of instance.writables.values())
            {
                pageFile = store?.pageFile ?? pageFile;
            }
            const bytesHeld = { heaps: { writable: writableBytes(instance.writables) } };
            return {
                name: 'filesystem',
                version: '0.1.0',
                status: 'ready',
                metrics: {
                    // The writable layers' pieces in memory of their own
                    // (`memory-zones.js`); the page file's, beside them.
                    bytesHeld,
                    ...pageFile ? { pageFile: pageFile.diagnostics() } : {},
                    volumes,
                    handles: instance.files.diagnostics(),
                    // The arrays `read` answered, by who asked (`read-watch.js`).
                    readArrays: instance.reads?.diagnostics() ?? 'not measured',
                    // A relative path that resolves somewhere unexpected is one
                    // of the harder failures to see from the outside.
                    current: formatPath(
                        instance.directories.drive(),
                        instance.directories.directoryOf(instance.directories.drive())),
                },
            };
        },

        async dispose(){
            if (current)
            {
                current.disposed = true;
                // The drives outlive this process when they are the run's;
                // what it held open does not.
                current.files.closeAll();
                current.toSave.end();
                current.unwatch();
            }
            current = null;
        },
    };
}

/** One graph's worth, for the boundary check and for a test that builds this layer alone. */
export const filesystemModule = createFilesystemModule();
