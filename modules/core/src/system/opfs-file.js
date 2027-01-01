/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * opfs-file -- the one way the engine writes to the origin's private file
 * system: a file's synchronous handle taken, a write taken whole or not at
 * all, a whole file replaced, a small file appended to. Every writer below
 * goes through it, so the rules are said once:
 *
 * - A synchronous handle is taken here (`openSync`) and nowhere else: none
 *   where the thread has none (a page's own thread) or where the browser's
 *   answers with promises (WebKit before 16.4), the shared mode asked for
 *   where two holders have to stand together.
 * - A write the disk takes in part is not written (`writeAll`): it throws, as
 *   a refused one does, and the caller's failure path takes it -- a place
 *   named after it would read bytes that are not there, or zeroes once a
 *   later write past the end filled the gap.
 * - A file replaced whole (`replaceWhole`) where the caller needs the old one
 *   left whole if the write is cut short (`atomic`) is written beside it as a
 *   draft, flushed, and moved over it. Not through the browser's stream where
 *   that can be helped: WebKit writes a stream's copy over the old file in
 *   place at its close, and leaves the copy in its temporary folder for good,
 *   a file as large as the one written each time. A page has only the stream,
 *   and writes its draft by it. A stream cut short is aborted, so its copy and
 *   its lock go with it. Otherwise through a
 *   synchronous handle where the thread has one, the reader then expected to
 *   tell a file cut short from a whole one.
 * - Two writes of one file through this module go one after the other
 *   (`replaceWhole` by its directory's handle and its name, `writeAt` by the
 *   file's handle its caller holds): a sync handle is the origin's exclusive
 *   lock on its file, and a second taken while the first is held is refused.
 * - The disk full is `QuotaExceededError` as the browser names it, passed on
 *   as it is: each writer decides what it gives up (`isQuota`).
 *
 * cold: each wait and each closure here has a file opened or written behind it.
 *
 * The writers: what each writes; on which thread, through which handles;
 * when it flushes; how it survives a write cut short; what reads it back.
 *
 * - `filesystem/internal/opfs-disk.js`, the run cache's keeper's disk
 *   (`process/run-cache.js`): in the origin's store (`bottlify-cache.v<n>`)
 *   the packs of every body kept for later runs - a bundle's blocks, the
 *   translator's records - and of the run's own bodies past its memory, and
 *   its two indexes (or, where another run holds the store, the same in a
 *   folder of the run's own, gone with it). The engine's worker, an
 *   exclusive sync handle a file, kept open (a guest read cannot wait for
 *   one). Flushed by the keeper at each sweep and before each index it
 *   writes. Cut short: an index names only bodies its packs were flushed
 *   with, the newer whole of the two is read, an entry past its pack's end
 *   is skipped. Read by the keeper, this run and the next, and by a page
 *   asking what is here (`readStore`).
 * - `cache/store.js` (`forgetLater`): the prefixes a page let go of, for the
 *   next keeper; a page, a draft moved into place (`atomic`). Read and taken away by the next
 *   keeper once it saved an index without them.
 * - `filesystem/internal/page-file.js`: what a program wrote past the pieces
 *   held in memory. The engine's worker, one exclusive sync handle on a file
 *   of the run's own. Never flushed: nothing after the run reads it. Cut
 *   short: said once, nothing more written out, the pieces stay in memory.
 *   Read by itself, this run only; a file a killed run left is removed at the
 *   next start.
 * - `storage.js` (`opfsSession`): a session's entries, a file each, from
 *   whichever thread holds the session, each a draft moved into place
 *   (`atomic`); one cut short stays a draft, dropped at a later save, and the
 *   old entry stays.
 *   Read by `load`, `list` and `read` at the next start.
 *
 * - The installer (`replacePlaced`, by `@bottlify/core/bundle`): a bottle or a
 *   layer kept in this browser, its container and what describes it, on the
 *   caller's thread. A draft moved into place, as a session's entry.
 *
 * Not writers: `storage-budget.js` lists and removes
 * whole entries; `bundle-in-place.js` writes a container through a handle its
 * caller opened and hands in (a launcher's download).
 */

/**
 * The surface of a `FileSystemSyncAccessHandle` the writers use.
 *
 * @typedef {Object} SyncFile
 * @property {(into: Uint8Array, where: { at: number }) => number} read
 * @property {(from: Uint8Array, where: { at: number }) => number} write
 * @property {(size: number) => void} truncate
 * @property {() => number} getSize
 * @property {() => void} flush
 * @property {() => void} close
 */

/**
 * A file's synchronous handle, or null where this thread has none to give:
 * no such call on the file (a page's own thread), or a handle whose calls are
 * promises (WebKit before 16.4), which cannot answer a guest's read at once
 * and is closed again here. `shared`: the mode two holders stand together in
 * (`readwrite-unsafe`); a browser that has no such mode refuses it, and the
 * refusal is the caller's to take. A lock another holder has is refused with
 * the browser's `NoModificationAllowedError`.
 *
 * @param {any} file  a `FileSystemFileHandle`
 * @param {{ shared?: boolean, readOnly?: boolean }} [options]
 * @returns {Promise<SyncFile | null>}
 */
export async function openSync(file, { shared = false, readOnly = false } = {}){
    if (typeof file?.createSyncAccessHandle !== 'function')
    {
        return null;
    }
    const mode = readOnly ? 'read-only' : shared ? 'readwrite-unsafe' : undefined;
    const access = mode ? await file.createSyncAccessHandle({ mode })
        : await file.createSyncAccessHandle();
    try
    {
        if (typeof access?.getSize?.()?.then !== 'function')
        {
            return access;
        }
    }
    catch (e){
        await access.close();
        throw e;
    }
    await access.close();
    return null;
}

/**
 * Writes `bytes` at `at`, whole or not at all: a disk that takes part of them
 * throws here as one that refuses them does.
 *
 * @param {Pick<SyncFile, 'write'>} access @param {Uint8Array} bytes @param {number} at
 */
export function writeAll(access, bytes, at){
    const wrote = access.write(bytes, { at });
    if (wrote !== bytes.length)
    {
        throw new Error(`opfs: ${wrote} of ${bytes.length} bytes written at ${at}`);
    }
}

/** @template T @typedef {Iterable<T> | AsyncIterable<T>} Parts */

/** Whether a failure is the disk out of room. @param {unknown} e */
export const isQuota = e=>/** @type {any} */ (e)?.name === 'QuotaExceededError';

/**
 * The writes of each file under way through this module, by the object that
 * stands for the file: the next one waits for them.
 *
 * @type {WeakMap<object, Promise<unknown>>}
 */
const underWay = new WeakMap();

/**
 * What stands for a file named in a directory: a file's handle cannot, since
 * the browser gives a new one at every `getFileHandle`, so two replaces of one
 * name would not see each other's turn.
 *
 * @type {WeakMap<object, Map<string, object>>}
 */
const names = new WeakMap();

/** @param {object} directory @param {string} name */
function named(directory, name){
    let files = names.get(directory);
    if (files === undefined)
    {
        files = new Map();
        names.set(directory, files);
    }
    let key = files.get(name);
    if (key === undefined)
    {
        key = {};
        files.set(name, key);
    }
    return key;
}

/**
 * `write` after every write of `file` this module has under way.
 *
 * @template T
 * @param {any} file @param {() => Promise<T>} write
 * @returns {Promise<T>}
 */
function inTurn(file, write){
    const before = underWay.get(file) ?? Promise.resolve();
    const done = before.catch(()=>{}).then(write);
    const settled = done.catch(()=>{});
    underWay.set(file, settled);
    settled.then(()=>{
        if (underWay.get(file) === settled)
        {
            underWay.delete(file);
        }
    });
    return done;
}

/** @typedef {{ type: 'write', position: number, data: Uint8Array }} StreamWrite */

/**
 * Writes the parts into a stream, closed when all are in and aborted when one
 * is refused: an unclosed stream keeps its copy and the file's lock.
 *
 * @param {any} stream @param {Parts<Uint8Array | StreamWrite>} parts
 */
async function intoStream(stream, parts){
    try
    {
        for await (const part of parts)
        {
            await stream.write(part);
        }
    }
    catch (e){
        await Promise.resolve(stream.abort?.()).catch(()=>{});
        throw e;
    }
    await stream.close();
}

/** What the name of a file still being written ends with, after its file's and a number. */
const DRAFT = /\.[0-9a-f]+\.draft$/;
/** Whether a file of this name is one being written, or left so. @param {string} name */
export const isDraft = name=>DRAFT.test(name);
/** A draft not written to for so long is of a thread that is gone. Chosen, generously. */
const DRAFT_MS = 60 * 60 * 1000;

/** Bytes put at their place in the file being written. @typedef {(bytes: Uint8Array, at: number)
 *     => void | Promise<void>} PutAt */

/**
 * Hands `fill` a new file's bytes to put, each at its place: through the handle, or a stream.
 *
 * @param {SyncFile | null} access @param {any} file @param {(put: PutAt) => Promise<void>} fill
 */
async function intoPlaces(access, file, fill){
    if (access)
    {
        try
        {
            access.truncate(0);
            await fill((bytes, at)=>writeAll(access, bytes, at));
            access.flush();
        }
        finally
        {
            access.close();
        }
        return;
    }
    const stream = await file.createWritable();
    try
    {
        await fill((data, position)=>stream.write({ type: 'write', position, data }));
    }
    catch (e){
        await Promise.resolve(stream.abort?.()).catch(()=>{});
        throw e;
    }
    await stream.close();
}

/**
 * Writes the parts into an open file from its start, and flushes it.
 *
 * @param {SyncFile} access @param {Parts<Uint8Array>} parts
 */
async function intoFile(access, parts){
    try
    {
        access.truncate(0);
        let at = 0;
        for await (const part of parts)
        {
            writeAll(access, part, at);
            at += part.length;
        }
        access.flush();
    }
    finally
    {
        access.close();
    }
}

/**
 * Writes `name` of `directory` beside itself and moves it into place: until the move the old file
 * is there whole, from it on the new one. False, with nothing written, where this browser has no
 * `move`: one that swaps a stream's copy in at its close, so the stream does as well.
 *
 * @param {any} directory @param {string} name
 * @param {(access: SyncFile | null, file: any) => Promise<void>} write  all of it, and closes it
 */
async function movedIn(directory, name, write){
    // A name of its own: another holder of the same file may be writing one too.
    const own = `${name}.${Math.floor(Math.random() * 2 ** 48).toString(16)}.draft`;
    const draft = await directory.getFileHandle(own, { create: true });
    try
    {
        if (typeof draft.move === 'function')
        {
            // Refused on a file nobody else knows of, it is a browser that has the call and no
            // handles behind it (WebKit off Apple's systems): a stream, as on a page.
            const access = await openSync(draft).catch(()=>null);
            await write(access, draft);
            await draft.move(directory, name);
            return true;
        }
    }
    catch (e){
        await directory.removeEntry(own).catch(()=>{});
        throw e;
    }
    await directory.removeEntry(own);
    return false;
}

/**
 * Drops the drafts of `directory` that threads gone in the middle of a write left there.
 *
 * @param {any} directory @param {number} [olderMs]
 */
export async function dropDrafts(directory, olderMs = DRAFT_MS){
    for await (const [name, handle] of directory.entries())
    {
        if (isDraft(name) && handle.getFile)
        {
            // Moved into place, or dropped, between the listing and the look.
            const file = await handle.getFile().catch(()=>null);
            if (file && Date.now() - file.lastModified >= olderMs)
            {
                await directory.removeEntry(name).catch(()=>{});
            }
        }
    }
}

/**
 * Replaces a file of `directory` whole with `parts`, one after another, the
 * file made where it is not there.
 *
 * `atomic`: the old file whole until the new one is; for a file a write cut
 * short must not lose (a saved game). Otherwise through a synchronous handle
 * where the thread has one (cut, written, flushed, closed), the stream where it has none.
 *
 * @param {any} directory  a `FileSystemDirectoryHandle`
 * @param {string} name
 * @param {Parts<Uint8Array>} parts  made as they are written where they come from a
 *     generator: a compaction reads each record as it copies it
 * @param {{ atomic?: boolean }} [options]
 */
export function replaceWhole(directory, name, parts, { atomic = false } = {}){
    return inTurn(named(directory, name), async()=>{
        if (atomic && await movedIn(directory, name, async(access, draft)=>(access
            ? intoFile(access, parts) : intoStream(await draft.createWritable(), parts))))
        {
            return;
        }
        const file = await directory.getFileHandle(name, { create: true });
        const access = atomic ? null : await openSync(file);
        if (access === null)
        {
            await intoStream(await file.createWritable(), parts);
            return;
        }
        await intoFile(access, parts);
    });
}

/**
 * Replaces a file of `directory` whole as `replaceWhole` does with `atomic`, its bytes put by
 * `fill` in any order: a container's header is known once all behind it is written. Drafts left
 * there by threads that are gone are dropped first, each as large as a game may be.
 *
 * @param {any} directory @param {string} name @param {(put: PutAt) => Promise<void>} fill
 */
export function replacePlaced(directory, name, fill){
    return inTurn(named(directory, name), async()=>{
        await dropDrafts(directory);
        if (!await movedIn(directory, name, (access, file)=>intoPlaces(access, file, fill)))
        {
            await intoPlaces(null, await directory.getFileHandle(name, { create: true }), fill);
        }
    });
}

/**
 * Writes each of `writes` at its place in a file, kept as it is around them:
 * a synchronous handle taken for these writes, flushed and closed, where the
 * thread has one; one stream for all of them where it has none (a stream is a
 * copy of the whole file, so one for each would copy it each time).
 *
 * @param {any} file  a `FileSystemFileHandle`
 * @param {[number, Uint8Array][]} writes  where and what
 */
export function writeAt(file, writes){
    return inTurn(file, async()=>{
        const access = await openSync(file);
        if (access === null)
        {
            await intoStream(await file.createWritable({ keepExistingData: true }),
                writes.map(([position, data])=>({ type: 'write', position, data })));
            return;
        }
        try
        {
            for (const [at, bytes] of writes)
            {
                writeAll(access, bytes, at);
            }
            access.flush();
        }
        finally
        {
            access.close();
        }
    });
}
