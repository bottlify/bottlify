/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where a session comes from and where it goes.
 *
 * A bundle is the game and never changes. Everything a program produces --
 * saves, configuration, add-ons someone dropped in -- is the session, and it is
 * the only thing worth carrying anywhere. So the engine takes it in once,
 * before the first instruction, and reports outwards when it changes. That
 * direction is the point: nothing is pulled in behind a running program's
 * back, which is what makes a save the program wrote the save that is kept.
 *
 * A session that travels -- to localStorage, out of the device -- is packed
 * as one compressed stream rather than the per-block arrangement a bundle
 * uses, and the difference is the access pattern. A bundle is read at random
 * offsets forever, so it is cut into blocks that can be fetched alone. A
 * session travels whole and is unpacked whole, so blocks would only cost
 * ratio. Same data, opposite answer, for a reason that is visible in
 * the question rather than in the numbers.
 */

// A bundle's translations are kept beside its saves in the origin's file
// system; a launcher clears them from here, as it opens the saves.
export { clearTranslations } from './layers/cpu/internal/translation-store.js';
import { FilesUnread } from './system/files-unread.js';
import { replaceWhole } from './system/opfs-file.js';
import { utf8 } from './system/text.js';
import { fromBase64, toBase64 } from './system/base64.js';
// Everything this browser keeps of a bottle -- caches and saves -- listed and
// removed by kind, for a launcher's storage screen.
export { bottleStorage, clearBottleStorage, storageName } from './storage-budget.js';

/** Magic and version of the packed session. */
const MAGIC = 0x53544201; // "BTS", version 1

/**
 * @typedef {{ path: string, bytes: Uint8Array }} SessionFile
 * @typedef {{ owner: string, names: string[] }} SessionLink
 *     A file with more than one name: the path its bytes travel under among
 *     the files, and its other names.
 * @typedef {{ files: SessionFile[], registry: any | null, links?: SessionLink[] | null }} Session
 *     Everything a program leaves behind: the files it wrote and the registry
 *     it wrote, because a program's settings live in either and a session that
 *     carries only one of them forgets half of what was chosen -- and the
 *     hard links among the files, which a list of files cannot say.
 */

/**
 * Where the registry travels inside a packed session: as one more entry, under
 * a name no path can have. Kept out of `files` on the way in and out, so a
 * caller applying a session to a volume never writes it as a file.
 */
const REGISTRY_ENTRY = '<registry>';

/**
 * Where the hard links travel, as the registry does: one more entry, under a
 * name no path can have, and only when a file has more than one name -- a
 * session with none is written exactly as one was before links existed.
 */
const LINKS_ENTRY = '<links>';

/**
 * A session with its links, the field there only when there are some: a
 * session without them is the shape it always was.
 *
 * @param {Session} session @param {SessionLink[] | null} links
 * @returns {Session}
 */
const withLinks = (session, links)=>(links && links.length > 0 ? { ...session, links } : session);

/** The links entry's bytes, or null when there are no links to carry. @param {Session} session */
const linksBytes = session=>(session.links && session.links.length > 0
    ? utf8.encode(JSON.stringify(session.links)) : null);

/**
 * The one shape a session has inside the engine, from whatever a provider or
 * an older caller handed over: a bare list of files is a session with no
 * registry, and nothing at all is an empty one.
 *
 * @param {any} session
 * @returns {Session}
 */
export function normaliseSession(session){
    if (!session)
    {
        return { files: [], registry: null };
    }
    if (Array.isArray(session))
    {
        return { files: session, registry: null };
    }
    return withLinks({ files: session.files ?? [], registry: session.registry ?? null },
        session.links ?? null);
}

/**
 * Compression that works wherever this runs.
 *
 * The browser has `CompressionStream` and Node has `zlib`, and neither has the
 * other. Both are asked for the same thing, so the difference stays here.
 *
 * @param {Uint8Array} bytes
 * @param {'deflate-raw'} format
 * @param {boolean} compress
 * @param {Uint8Array | null} [into]  the room the result goes into, chunk by chunk as the
 *     stream answers, rather than an array of its own
 * @returns {Promise<Uint8Array>}
 */
async function recode(bytes, format, compress, into = null){
    const Stream = compress
        ? globalThis.CompressionStream
        : globalThis.DecompressionStream;
    if (Stream)
    {
        // Written into the stream itself, not through a Blob: WebKit keeps a
        // Blob's bytes in a file of its own on the disk until the Blob is
        // collected (BlobRegistryImpl::createDataSegment), and a bundle read
        // a deflated block at a time grew an iPhone's Safari by gigabytes a
        // run. A view of shared memory is copied, which a stream refuses.
        const stream = new Stream(format);
        const writer = stream.writable.getWriter();
        const part = bytes.buffer instanceof ArrayBuffer ? bytes : bytes.slice();
        // Their failures are the readable side's, read below.
        writer.write(/** @type {any} */ (part)).catch(()=>{});
        writer.close().catch(()=>{});
        if (into === null)
        {
            return new Uint8Array(await new Response(stream.readable).arrayBuffer());
        }
        const reader = stream.readable.getReader();
        let at = 0;
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
        {
            placeInto(into, chunk.value, at);
            at += chunk.value.length;
        }
        return into.subarray(0, at);
    }

    const zlib = await import('node:zlib');
    return new Promise((resolve, reject)=>{
        const done = (/** @type {any} */ error, /** @type {any} */ result)=>{
            if (error)
            {
                reject(error);
                return;
            }
            const out = new Uint8Array(result.buffer, result.byteOffset, result.length);
            resolve(into === null ? out : (placeInto(into, out, 0), into.subarray(0, out.length)));
        };
        if (compress)
        {
            zlib.deflateRaw(bytes, { level: 9 }, done);
        }
        else
        {
            zlib.inflateRaw(bytes, done);
        }
    });
}

/**
 * Inflates a raw deflate stream, wherever this is running.
 *
 * Exported because a bundle block written with deflate needs it, and there is
 * no synchronous way to do this in a browser -- so such a block is decoded when
 * it is fetched rather than when it is read.
 *
 * @param {Uint8Array} bytes
 * @param {Uint8Array | null} [into]  the room the bytes go into (a cache's body)
 * @returns {Promise<Uint8Array>}
 */
export const inflateRaw = (bytes, into = null)=>recode(bytes, 'deflate-raw', false, into);

/**
 * A recoded chunk where it goes in the room given, which it may not outgrow.
 *
 * @param {Uint8Array} into @param {Uint8Array} chunk @param {number} at
 */
function placeInto(into, chunk, at){
    if (at + chunk.length > into.length)
    {
        throw new Error('inflate: more bytes than the room given');
    }
    into.set(chunk, at);
}

/**
 * Packs a session into one stream.
 *
 * Framed rather than indexed: a session is read from the front every time, so
 * an index would be a second thing to keep consistent for no benefit.
 *
 * @param {Session | SessionFile[]} session
 * @returns {Promise<Uint8Array>}
 */
export async function packSession(session){
    const normal = normaliseSession(session);
    const { files, registry } = normal;
    /** @type {{ name: Uint8Array, bytes: Uint8Array }[]} */
    const parts = [];
    for (const file of files)
    {
        const lazy = /** @type {Partial<LazySessionFile>} */ (file);
        parts.push({ name: utf8.encode(file.path), bytes: await lazy.read?.() ?? file.bytes });
    }
    if (registry)
    {
        parts.push({ name: utf8.encode(REGISTRY_ENTRY),
            bytes: utf8.encode(JSON.stringify(registry)) });
    }
    const links = linksBytes(normal);
    if (links)
    {
        parts.push({ name: utf8.encode(LINKS_ENTRY), bytes: links });
    }
    const size = parts.reduce((total, part)=>total + 8 + part.name.length + part.bytes.length, 4);

    const out = new Uint8Array(size);
    const view = new DataView(out.buffer);
    view.setUint32(0, MAGIC, true);

    let at = 4;
    for (const part of parts)
    {
        view.setUint32(at, part.name.length, true);
        view.setUint32(at + 4, part.bytes.length, true);
        out.set(part.name, at + 8);
        out.set(part.bytes, at + 8 + part.name.length);
        at += 8 + part.name.length + part.bytes.length;
    }
    return recode(out, 'deflate-raw', true);
}

/**
 * @param {Uint8Array} packed
 * @returns {Promise<Session>}
 */
export async function unpackSession(packed){
    if (packed.length === 0)
    {
        return { files: [], registry: null };
    }
    const raw = await recode(packed, 'deflate-raw', false);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    if (view.getUint32(0, true) !== MAGIC)
    {
        throw new Error('storage: this is not a packed session');
    }

    /** @type {SessionFile[]} */
    const files = [];
    let registry = null;
    let links = null;
    let at = 4;
    while (at < raw.length)
    {
        const nameLength = view.getUint32(at, true);
        const byteLength = view.getUint32(at + 4, true);
        const name = utf8.decode(raw.subarray(at + 8, at + 8 + nameLength));
        const start = at + 8 + nameLength;
        if (name === REGISTRY_ENTRY)
        {
            registry = JSON.parse(utf8.decode(raw.subarray(start, start + byteLength)));
        }
        else if (name === LINKS_ENTRY)
        {
            links = JSON.parse(utf8.decode(raw.subarray(start, start + byteLength)));
        }
        else
        {
            files.push({ path: name, bytes: raw.slice(start, start + byteLength) });
        }
        at = start + byteLength;
    }
    return withLinks({ files, registry }, links);
}

/** The files an error names as unread; any other error is thrown on. @param {any} error */
function unreadOf(error){
    if (error instanceof FilesUnread)
    {
        return error.files;
    }
    throw error;
}

/**
 * A session kept in the page's own local storage.
 *
 * Convenience, not architecture: it is synchronous, capped at a few megabytes,
 * stores strings so bytes cost a third more as base64, and does not exist in a
 * worker at all. It is here because for a single machine with small saves it is
 * one line for the caller, and because saying plainly where it stops is more
 * useful than leaving people to find out.
 *
 * @param {string} key
 */
export function localStorageSession(key){
    const store = ()=>{
        const local = globalThis.localStorage;
        if (!local)
        {
            throw new Error(
                'storage: "local" needs localStorage, which does not exist here '
                + '(a worker has none) -- pass a provider of your own instead');
        }
        return local;
    };

    const load = async()=>{
        const text = store().getItem(key);
        return text ? unpackSession(fromBase64(text)) : normaliseSession(null);
    };

    return {
        load,
        /** @param {Session} session */
        async save(session){
            const { files, ...rest } = normaliseSession(session);
            /** @type {SessionFile[]} */
            const whole = [];
            /** @type {FilesUnread['files']} */
            const unread = [];
            /** @type {Session | null} */
            let before = null;
            for (const file of files)
            {
                const { read } = /** @type {Partial<LazySessionFile>} */ (file);
                try
                {
                    whole.push(read ? { path: file.path, bytes: await read() } : file);
                }
                catch (e){
                    // All of it is one item: such a file goes on as it was saved last.
                    unread.push(...unreadOf(e));
                    before ??= await load();
                    whole.push(...before.files.filter(one=>one.path === file.path));
                }
            }
            store().setItem(key, toBase64(await packSession({ ...rest, files: whole })));
            if (unread.length > 0)
            {
                throw new FilesUnread(unread);
            }
        },
    };
}

/** The head of one entry of a session kept in the origin's file system: "BTE", version 1. */
const ENTRY_MAGIC = 0x45544201;

/**
 * The name an entry of a session is kept under in the origin's file system:
 * a digest of its path, which is short and safe whatever the path holds, and
 * the path itself is kept inside the entry.
 *
 * @param {string} path
 */
const entryName = async path=>{
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',
        utf8.encode(path)));
    return [...digest.subarray(0, 16)].map(byte=>byte.toString(16).padStart(2, '0')).join('');
};

/** What `entryName` makes: nothing else in a session's folder is one of its files. */
const ENTRY_NAME = /^[0-9a-f]{32}$/;

/**
 * The files of a session's folder that are its entries, each as a File.
 *
 * Another holder of the same session -- a process the run started, the
 * launcher's editor -- may be saving into the folder meanwhile, and a
 * writable stream keeps its bytes in a swap file beside the entry until it
 * closes: listed, and gone by the time it is read. Only entries' names are
 * read, and one that went between the listing and the read is passed over.
 *
 * @param {any} folder
 * @returns {AsyncGenerator<any>}
 */
async function* entryFiles(folder){
    for await (const [name, handle] of folder.entries())
    {
        if (!ENTRY_NAME.test(name))
        {
            continue;
        }
        const file = await handle.getFile().catch((/** @type {any} */ e)=>{
            if (e?.name === 'NotFoundError')
            {
                return null;
            }
            throw e;
        });
        if (file)
        {
            yield file;
        }
    }
}

/** An entry's magic and name, which its bytes follow. @param {string} path */
const entryHeader = path=>{
    const name = utf8.encode(path);
    const out = new Uint8Array(8 + name.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, ENTRY_MAGIC, true);
    view.setUint32(4, name.length, true);
    out.set(name, 8);
    return out;
};

/**
 * A session kept in the origin's private file system, a file to each of its
 * files and one to its registry.
 *
 * The right place for one on a single machine: it is not capped at a few
 * megabytes, it holds bytes rather than strings, and it survives the tab. A
 * save writes what changed and nothing else -- a program that rewrites its
 * configuration in the middle of play must not pay for its saved games,
 * which a session written whole, packed and compressed on the thread the
 * program runs on made it do every time. Each entry is replaced whole when
 * its writer closes, so an entry is the old one or the new one. The first
 * save of a run writes what changed, the registry, and the files the folder
 * has no entry for when the run read its session from the folder; otherwise
 * it writes everything, as does a change that names no path: a run that read
 * 2 GB of a .NET setup's files back wrote all of them again before its first
 * real save, five minutes, and paced its next save nine times that later;
 * a session left in the earlier one-file form is read, and gone after the
 * first save. Saves are serialised, and one asked for while another is in
 * flight waits for it and then writes the latest.
 *
 * @param {string} key
 * @param {() => Promise<any>} [directory]
 *     Where the session lives; defaults to the origin's own root. Takes the
 *     directory handle's interface, so a test can hand in one of its own.
 */
export function opfsSession(key, directory){
    const base = key.replace(/[^A-Za-z0-9._-]/g, '_');
    const legacy = `${base}.session`;
    const folderName = `${base}.files`;
    const open = directory ?? (async()=>{
        const storage = globalThis.navigator?.storage;
        if (!storage?.getDirectory)
        {
            throw new Error('storage: "opfs" needs the origin private file system, '
                + 'which does not exist here -- pass a provider of your own instead');
        }
        // Asked once: storage the browser keeps "best effort" is cleared
        // whole when the disk runs low -- the saved games with the caches
        // beside them, every title's at once. Persisted, it is the person's
        // to clear. A browser may say no; the session is kept all the same.
        persisting ??= Promise.resolve(storage.persist?.()).then(granted=>granted === true,
            ()=>false);
        return storage.getDirectory();
    });
    /** Whether the browser agreed to keep the origin's storage; null before it was asked. */
    /** @type {Promise<boolean> | null} */
    let persisting = null;
    /** The writes in turn; settled whether the last one failed or not. @type {Promise<void>} */
    let writing = Promise.resolve();
    /**
     * A write after those in turn: its failure is its caller's, and the next
     * write goes on (a save refused for room must not leave every later one
     * unwritten).
     *
     * @param {() => Promise<void>} task
     */
    const inTurn = task=>{
        const done = writing.then(task);
        writing = done.catch(()=>{});
        return done;
    };
    /** Whether the folder holds this run's whole session, so a change is all a save needs. */
    let whole = false;
    /**
     * Whether this run's session was read from the folder (`load`): the folder
     * then holds every file the volume was given from it, and the first save
     * needs only what changed since and what the folder lacks.
     */
    let loadedWhole = false;
    /**
     * The files `load` handed out lazily, each its entry as the folder holds
     * it: one handed back to `save` is kept as it is, never read to be written
     * again (a session laid under the volume, `session-source.js`, hands back
     * every file the program did not touch).
     *
     * @type {WeakSet<object>}
     */
    const held = new WeakSet();
    /** The links entry as the folder holds it since this run's first save; null for none. */
    /** @type {string | null} */
    let linksSaved = null;

    /**
     * An entry: its header, then the file's bytes in the parts its store keeps
     * them in. A file an installer writes a piece at a time is in every save
     * while it grows, and joining it into one array, then into a record, made
     * two copies of all of it each time.
     *
     * @param {any} folder @param {string} path
     * @param {Uint8Array | { bytes: Uint8Array,
     *     parts?: () => Iterable<Uint8Array> | AsyncIterable<Uint8Array> }} file
     */
    const put = async(folder, path, file)=>{
        const parts = file instanceof Uint8Array ? [file] : file.parts?.() ?? [file.bytes];
        const name = await entryName(path);
        // Atomic: a save cut short (the disk full, the tab gone) leaves the
        // entry the last save wrote, never half of a saved game.
        try
        {
            await replaceWhole(folder, name, (async function* (){
                yield entryHeader(path);
                yield* parts;
            })(), { atomic: true });
        }
        catch (e){
            // Where there was none, the one made for it is empty: no entry.
            const made = await folder.getFileHandle(name).catch(()=>null);
            if (made && (await made.getFile()).size === 0)
            {
                await drop(folder, name);
            }
            throw e;
        }
    };
    /** @param {any} folder @param {string} name */
    const drop = async(folder, name)=>{
        try
        {
            await folder.removeEntry(name);
        }
        catch {
            // Not there: nothing to drop.
        }
    };
    /** @param {any} session */
    const registryBytes = session=>utf8.encode(JSON.stringify(session.registry));

    /**
     * The folder an edit writes into, a session left in the one-file form moved
     * into it first.
     */
    const folderToEdit = async()=>{
        const dir = await open();
        const existing = await dir.getDirectoryHandle(folderName).catch(()=>null);
        if (existing)
        {
            return existing;
        }
        const folder = await dir.getDirectoryHandle(folderName, { create: true });
        const handle = await dir.getFileHandle(legacy).catch(()=>null);
        if (handle)
        {
            const old = await unpackSession(new Uint8Array(await (await handle.getFile())
                .arrayBuffer()));
            for (const file of old.files)
            {
                await put(folder, file.path, file.bytes);
            }
            if (old.registry)
            {
                await put(folder, REGISTRY_ENTRY, registryBytes(old));
            }
            const links = linksBytes(old);
            if (links)
            {
                await put(folder, LINKS_ENTRY, links);
            }
            await drop(dir, legacy);
        }
        return folder;
    };

    /**
     * An entry's path and where its bytes start, read from its head alone.
     *
     * @param {any} file  A File.
     * @returns {Promise<{ path: string, start: number } | null>}
     */
    const headOf = async file=>{
        const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
        const view = new DataView(head.buffer);
        if (head.length < 8 || view.getUint32(0, true) !== ENTRY_MAGIC)
        {
            return null;
        }
        const start = 8 + view.getUint32(4, true);
        const path = utf8.decode(
            new Uint8Array(await file.slice(8, start).arrayBuffer()));
        return { path, start };
    };

    const store = {
        /**
         * Whether the browser keeps this storage rather than clearing it when
         * the disk runs low: null until the store was first opened.
         *
         * @returns {Promise<boolean | null>}
         */
        persisted: ()=>persisting ?? Promise.resolve(null),
        /**
         * The files kept, by path and size, their bytes left unread: what an
         * editor lists while no machine holds the session.
         *
         * @returns {Promise<{ path: string, size: number }[]>}
         */
        async list(){
            await writing;
            const folder = await (await open()).getDirectoryHandle(folderName).catch(()=>null);
            if (!folder)
            {
                return (await store.load()).files
                    .map(file=>({ path: file.path, size: file.bytes.length }));
            }
            /** @type {{ path: string, size: number }[]} */
            const files = [];
            for await (const file of entryFiles(folder))
            {
                const head = await headOf(file);
                if (head && head.path !== REGISTRY_ENTRY && head.path !== LINKS_ENTRY)
                {
                    files.push({ path: head.path, size: file.size - head.start });
                }
            }
            return files;
        },
        /**
         * One file's bytes, or null when the session holds none at that path.
         *
         * @param {string} path
         * @returns {Promise<Uint8Array | null>}
         */
        async read(path){
            await writing;
            const folder = await (await open()).getDirectoryHandle(folderName).catch(()=>null);
            if (!folder)
            {
                return (await store.load()).files.find(file=>file.path === path)?.bytes ?? null;
            }
            const handle = await folder.getFileHandle(await entryName(path)).catch(()=>null);
            if (!handle)
            {
                return null;
            }
            const file = await handle.getFile();
            const head = await headOf(file);
            return head ? new Uint8Array(await file.slice(head.start).arrayBuffer()) : null;
        },
        /**
         * A file put in the session, or replaced: what the program will find at
         * its next start.
         *
         * @param {string} path @param {Uint8Array} bytes
         */
        write(path, bytes){
            return inTurn(async()=>put(await folderToEdit(), path, bytes));
        },
        /**
         * A file taken out of the session.
         *
         * @param {string} path
         */
        remove(path){
            return inTurn(async()=>drop(await folderToEdit(), await entryName(path)));
        },
        /**
         * The session as it was last saved. `lazy`: each file's path, size and
         * time now and its bytes when `read` is called, a range of them or all,
         * so a session of gigabytes is read where the program reads it
         * (`session-source.js`) rather than held whole at once.
         *
         * @param {{ lazy?: boolean }} [options]
         * @returns {Promise<Session>}  Lazily, each of `files` a `LazySessionFile`.
         */
        async load(options){
            await writing;
            const dir = await open();
            const folder = await dir.getDirectoryHandle(folderName).catch(()=>null);
            if (!folder)
            {
                let handle;
                try
                {
                    handle = await dir.getFileHandle(legacy);
                }
                catch {
                    return normaliseSession(null);
                }
                const file = await handle.getFile();
                return unpackSession(new Uint8Array(await file.arrayBuffer()));
            }
            /** @type {SessionFile[]} */
            const files = [];
            let registry = null;
            let links = null;
            for await (const file of entryFiles(folder))
            {
                const head = await headOf(file);
                if (!head)
                {
                    continue;
                }
                // The body read alone, its own buffer: read whole and then cut
                // from its head, an entry's bytes were held twice.
                const body = async(offset = 0, length = file.size - head.start - offset)=>
                    new Uint8Array(await file.slice(head.start + offset,
                        head.start + offset + length).arrayBuffer());
                if (head.path === REGISTRY_ENTRY || head.path === LINKS_ENTRY)
                {
                    const read = JSON.parse(utf8.decode(await body()));
                    if (head.path === REGISTRY_ENTRY)
                    {
                        registry = read;
                    }
                    else
                    {
                        links = read;
                    }
                    continue;
                }
                if (options?.lazy)
                {
                    /** @type {LazySessionFile} */
                    const lazy = { path: head.path, size: file.size - head.start,
                        modified: file.lastModified, read: body };
                    held.add(lazy);
                    files.push(/** @type {any} */ (lazy));
                    continue;
                }
                files.push({ path: head.path, bytes: await body() });
            }
            loadedWhole = true;
            return withLinks({ files, registry }, links);
        },
        /**
         * @param {Session} session
         * @param {SessionChange[]} [changes]  what changed since the last save; none for all
         */
        save(session, changes){
            // A session is not made anew: that would read its registry.
            const given = session && !Array.isArray(session) ? session : normaliseSession(session);
            const files = given.files ?? [];
            const links = linksBytes(given);
            // Read only where it is written: reading it makes it.
            const putRegistry = async(/** @type {any} */ into)=>{
                const { registry } = given;
                if (registry)
                {
                    await put(into, REGISTRY_ENTRY, registryBytes({ registry }));
                }
                return Boolean(registry);
            };
            const linksText = links ? utf8.decode(links) : null;
            /** @type {FilesUnread['files']} */
            const unread = [];
            /** A file put, or noted as unread: the rest is stored whatever one file does.
             * @param {any} into @param {any} file */
            const putHere = async(into, file)=>{
                try
                {
                    await put(into, file.path, file);
                }
                catch (e){
                    unread.push(...unreadOf(e));
                }
            };
            return inTurn(async()=>{
                const dir = await open();
                const folder = await dir.getDirectoryHandle(folderName, { create: true });
                const full = !(whole || loadedWhole) || !changes
                    || changes.some(change=>change.kind !== 'registry'
                        && typeof change.path !== 'string');
                if (full)
                {
                    const keep = new Set();
                    for (const file of files)
                    {
                        keep.add(await entryName(file.path));
                        if (!held.has(file))
                        {
                            await putHere(folder, file);
                        }
                    }
                    if (await putRegistry(folder))
                    {
                        keep.add(await entryName(REGISTRY_ENTRY));
                    }
                    if (links)
                    {
                        keep.add(await entryName(LINKS_ENTRY));
                        await put(folder, LINKS_ENTRY, links);
                    }
                    linksSaved = linksText;
                    /** @type {string[]} */
                    const stale = [];
                    for await (const [name] of folder.entries())
                    {
                        if (!keep.has(name))
                        {
                            stale.push(name);
                        }
                    }
                    for (const name of stale)
                    {
                        await drop(folder, name);
                    }
                    if (unread.length === 0)
                    {
                        await drop(dir, legacy);
                    }
                    whole = true;
                    return;
                }
                const byPath = new Map(files.map(file=>[file.path, file]));
                if (!whole)
                {
                    // The first save of a run that read the folder: the files
                    // laid over the session at the start (`files`) that it has no
                    // entry for, and the hive the bundle's registry was laid into.
                    const here = new Set();
                    for await (const [name] of folder.entries())
                    {
                        here.add(name);
                    }
                    for (const file of files)
                    {
                        if (!held.has(file) && !here.has(await entryName(file.path)))
                        {
                            await putHere(folder, file);
                        }
                    }
                    await putRegistry(folder);
                    if (unread.length === 0)
                    {
                        await drop(dir, legacy);
                    }
                    whole = true;
                }
                for (const change of /** @type {SessionChange[]} */ (changes))
                {
                    if (change.kind === 'registry')
                    {
                        await putRegistry(folder);
                        continue;
                    }
                    // A record of the file changed, its number or its attributes,
                    // not its bytes: the links entry below carries it.
                    if (change.kind === 'named')
                    {
                        continue;
                    }
                    const path = /** @type {string} */ (change.path);
                    const file = byPath.get(path);
                    if (file && !held.has(file))
                    {
                        await putHere(folder, file);
                    }
                    else
                    {
                        await drop(folder, await entryName(path));
                    }
                }
                // A link made, renamed or taken away names a path that is
                // no file of the session: the record is compared instead.
                if (linksText !== linksSaved)
                {
                    if (links)
                    {
                        await put(folder, LINKS_ENTRY, links);
                    }
                    else
                    {
                        await drop(folder, await entryName(LINKS_ENTRY));
                    }
                    linksSaved = linksText;
                }
            }).then(()=>{
                if (unread.length > 0)
                {
                    throw new FilesUnread(unread);
                }
            });
        },
        /**
         * The whole session taken away, in whichever form it was kept: every
         * file the program wrote -- its saved games among them -- and its
         * registry. What removing a program from this machine asks.
         */
        clear(){
            return inTurn(async()=>{
                const dir = await open();
                try
                {
                    await dir.removeEntry(folderName, { recursive: true });
                }
                catch {
                    // Never saved in this form: nothing to take away.
                }
                await drop(dir, legacy);
                whole = false;
            });
        },
    };
    return store;
}

/**
 * What a save is told changed: a file by its path, or the registry.
 *
 * @typedef {{ kind: string, path?: string }} SessionChange
 */

/**
 * Changes added to those noted before, each file once, by its last change.
 *
 * @param {Map<string, SessionChange>} into  by path, or by kind for a change without one
 * @param {SessionChange[]} changes
 */
export function noted(into, changes){
    for (const change of changes)
    {
        const key = change.path ?? `:${change.kind}`;
        into.delete(key);
        into.set(key, change);
    }
}

/** The most of the time saving a session may take while a program keeps writing. */
const SAVE_SHARE = 0.1;

/**
 * A file of a session loaded lazily: its path and size, its bytes read when
 * asked for.
 *
 * @typedef {{ path: string, size: number, modified?: number,
 *     read: (offset?: number, length?: number) => Promise<Uint8Array> }} LazySessionFile
 */

/**
 * One save for a burst of changes.
 *
 * A program saving a game writes its file in hundreds of pieces, and a
 * session saved on every piece packed the whole session -- every file and the
 * registry, compressed -- hundreds of times over, on the thread the program
 * runs on. Measured on a real title: the machine spent four fifths of its
 * time packing and the save took minutes. Changes are noted and the save
 * waits for them to settle; a change that arrives while a save is under way
 * is saved once that one is done, never alongside it, so the store sees one
 * session at a time and always the latest. A save names each file once, by
 * its last change: the filesystem announces once per file only within a turn
 * of the machine, a save spans as many turns as the writes took, and the store
 * puts a named file whole for every time it is named.
 *
 * A program that never stops writing - an installer laying down a framework -
 * never lets a burst settle, and each save serializes the whole registry and
 * lists every file again: measured in an installer's run, saves took a sixth
 * of the engine's thread. So a save waits, besides the settling, until the one
 * before it is at most `SAVE_SHARE` of the time since it began.
 *
 * @param {Object} options
 * @param {() => Session} options.snapshot  The session as it is now; called once per save.
 * @param {(session: Session, changes: SessionChange[]) => unknown} options.persist
 * @param {number} [options.settleMs]  How long after the last change a save begins.
 * @param {(fn: () => void, ms: number) => unknown} [options.schedule]
 *        How to wait; the default is the host's timer.
 * @param {() => number} [options.clock]  Milliseconds; the default is the host's.
 */
export function coalescedSaver({ snapshot, persist, settleMs = 250, schedule, clock }){
    const later = schedule ?? ((fn, ms)=>setTimeout(fn, ms));
    const now = clock ?? (()=>performance.now());
    /** How long the last save took, from its snapshot to the store's answer. */
    let lastMs = 0;
    const wait = ()=>Math.max(settleMs, lastMs * (1 / SAVE_SHARE - 1));
    /** @type {Map<string, SessionChange>} by path, or by kind for a change without one */
    let pending = new Map();
    /** @type {unknown} */
    let timer = null;
    /** @type {Promise<unknown> | null} */
    let inFlight = null;

    /** What is pending and the session as it stands now: called, they go to the store. */
    const taken = ()=>{
        const changes = pending;
        pending = new Map();
        const session = snapshot();
        return ()=>persist(session, [...changes.values()]);
    };

    const flush = ()=>{
        timer = null;
        if (inFlight)
        {
            return inFlight;
        }
        if (pending.size === 0)
        {
            return Promise.resolve();
        }
        const began = now();
        inFlight = Promise.resolve(taken()()).finally(()=>{
            lastMs = now() - began;
            inFlight = null;
            if (pending.size > 0 && timer === null)
            {
                timer = later(flush, wait());
            }
        });
        return inFlight;
    };

    return {
        /** @param {SessionChange[]} changes */
        note(changes){
            noted(pending, changes);
            if (timer === null && !inFlight)
            {
                timer = later(flush, wait());
            }
        },
        /** Saves what is pending now rather than after it settles. */
        flush,
        /**
         * Hands `persist` what is pending as the volume goes, a save under way or not: taken
         * once that one is done, the session would be an empty one. `persist` puts them in
         * order.
         *
         * @returns {Promise<unknown>}  once the last save is done
         */
        finish: ()=>(inFlight && pending.size > 0 ? Promise.resolve(taken()()) : flush()),
        /** Changes noted and not yet handed to the store, each file once. */
        get pending(){
            return pending.size;
        },
    };
}

/**
 * Turns whatever a caller passed as `storage` into the one shape the engine
 * uses. A provider object, the string `local` or `opfs`, a function that loads and
 * nothing else, or nothing at all.
 *
 * @param {any} spec
 * @param {string} key  Names the session when the caller did not.
 * @returns {{ load: () => Promise<any>, save: ((session: Session, changes: any[]) => any) | null,
 *     readsWithinSave?: boolean }}
 *     A store that can answers `load` lazily (`LazySessionFile`): the volume is
 *     laid a file at a time. `readsWithinSave`: the store has read every file
 *     it was handed by the time its save settles, which a provider of the
 *     caller's says of itself; one that does not may read them later, and
 *     they are kept as long as it holds them.
 */
export function resolveStorage(spec, key){
    if (!spec)
    {
        return { load: async()=>normaliseSession(null), save: null };
    }
    if (spec === 'local')
    {
        return { ...localStorageSession(`bottlify:${key}`), readsWithinSave: true };
    }
    if (spec === 'opfs')
    {
        const session = opfsSession(key);
        return { load: ()=>session.load({ lazy: true }), save: session.save,
            readsWithinSave: true };
    }
    // A bare function is the common case: fetch the session from somewhere and
    // hand it over. Nothing goes back out, which is a legitimate thing to want.
    if (typeof spec === 'function')
    {
        return { load: async()=>normaliseSession(await spec()), save: null };
    }
    return {
        load: async()=>(await spec.load?.()) ?? [],
        save: spec.save ? (files, changes)=>spec.save(files, changes) : null,
        readsWithinSave: spec.readsWithinSave === true,
    };
}
