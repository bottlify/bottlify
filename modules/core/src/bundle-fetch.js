/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { openSync } from './system/opfs-file.js';

/**
 * A bundle's bytes put where they go (`bundle.fetch`): a range of the
 * container is asked for with the places its bytes land in, in order - a view
 * for each block the run's cache has a room for, a count of bytes to pass over
 * for one it already holds - so no array of the range is made on our side. A
 * byte stream (a fetch's body, a Blob's) is read into one buffer of the pour's
 * own and copied into the places it covers (`pour`); a stream of another kind
 * hands chunks of its own. A source with random access reads each view where
 * it is (`fileFetcher` in `bundle-node.js`).
 */

/**
 * Where a range's bytes go, back to back from its start: a view filled whole,
 * or a count of bytes passed over.
 *
 * @typedef {(Uint8Array | number)[]} Places
 */

/**
 * How a fetch is watched: `arrived` is told how many bytes more are in their places, `filled`
 * the number of each view as it is whole; `signal` aborted, it fails and writes nothing after.
 * One that tells `version` first is gone on with where it broke; `asks` is given what has it
 * say what bytes it holds back. What `filled` or `version` throws fails it.
 *
 * @typedef {{ signal?: AbortSignal, arrived?: (bytes?: number) => void,
 *     filled?: (place: number) => void, version?: (version: string | null) => void,
 *     asks?: (hear: () => void) => void }} FetchWatch
 */

/**
 * Brings the range at `offset` that `places` cover into them; settles once every view is
 * filled, and fails where the bytes came short or long. A file read at once also answers
 * `now`: the bytes read into `into` before it returns, false where it cannot read into that
 * (growable) memory. One of a server's names its whole `url`: another thread may then bring
 * a range in its stead.
 *
 * @typedef {((offset: number, places: Places, watch?: FetchWatch) => Promise<void>)
 *     & { now?: (offset: number, into: Uint8Array) => boolean, url?: string }} BundleFetch
 */

/**
 * What the first read waits for, and how soon a read is to be over for the next to wait for
 * twice as much: the program waits for a slow line's bytes, which are handed on as they come.
 */
const FIRST_BYTES = 4 << 10;
const SOON_MS = 250;

/** How many bytes `places` cover. @param {Places} places */
export const placesLength = places=>places.reduce(
    (/** @type {number} */ sum, place)=>sum + (typeof place === 'number' ? place : place.length), 0);

/**
 * What is left of `places` past their first `done` bytes, and the number of the first of them.
 *
 * @param {Places} places @param {number} done
 * @returns {{ rest: Places, from: number }}
 */
export function placesFrom(places, done){
    let from = 0;
    let before = 0;
    for (; from < places.length; from++)
    {
        const place = places[from];
        const length = typeof place === 'number' ? place : place.length;
        if (before + length > done)
        {
            break;
        }
        before += length;
    }
    const rest = places.slice(from);
    if (done > before)
    {
        const cut = rest[0];
        rest[0] = typeof cut === 'number' ? cut - (done - before) : cut.subarray(done - before);
    }
    return { rest, from };
}

/**
 * A stream's bytes into `places`: each read copied into the views it covers,
 * a count passed over; more or fewer bytes is a failure, the stream cancelled.
 * A byte stream is read into one buffer of its own, not an array a read and
 * not the places: a read takes its view's buffer, which shared memory cannot give.
 *
 * @param {ReadableStream<Uint8Array>} stream @param {Places} places
 * @param {FetchWatch} [watch]
 */
export async function pour(stream, places, { signal, arrived, filled: whole, asks } = {}){
    /** @type {ReadableStreamBYOBReader | null} */
    let byob = null;
    try
    {
        byob = stream.getReader({ mode: 'byob' });
    }
    catch {
        // Not a byte stream: its chunks are its own.
    }
    let reader = byob ?? stream.getReader();
    // What a byte stream is read into at a time: one buffer for a whole pour. A read waits for
    // it full where the line keeps up: Safari counts the whole of it as made anew by each read.
    let buffer = byob && new ArrayBuffer(32 << 10);
    let left = placesLength(places);
    let wanted = FIRST_BYTES;
    // A read waiting for more than a byte says nothing of those it has. Let go of, it leaves
    // them in the stream, and one that waits for any byte hears the next that comes.
    let waiting = false;
    let letGo = false;
    asks?.(()=>{
        if (waiting)
        {
            letGo = true;
            byob?.releaseLock();
        }
    });
    const asked = new Float64Array(1);
    /** @typedef {{ done: boolean, value?: Uint8Array }} Read */
    // The next read's promise, and what is known once it is over: awaited in the loop itself,
    // as an async function around each read was 700 bytes of garbage, 9 MB in Doom 3's load.
    /** @returns {Promise<Read>} */
    const ask = ()=>{
        if (!byob || !buffer)
        {
            return /** @type {ReadableStreamDefaultReader<Uint8Array>} */ (reader).read();
        }
        const min = Math.max(1, Math.min(left, wanted, buffer.byteLength));
        asked[0] = performance.now();
        waiting = min > 1;
        return /** @type {any} */ (byob).read(new Uint8Array(buffer), { min });
    };
    /** Asked again by a reader of its own, where the wait was let go of. @returns {Promise<Read>} */
    const askAnew = ()=>{
        letGo = waiting = false;
        reader = byob = stream.getReader({ mode: 'byob' });
        buffer = new ArrayBuffer(32 << 10);
        return byob.read(new Uint8Array(buffer));
    };
    /** @param {Read} read */
    const over = read=>{
        waiting = false;
        if (byob)
        {
            buffer = /** @type {ArrayBuffer} */ (read.value?.buffer ?? buffer);
            left -= read.value?.length ?? 0;
            wanted = performance.now() - asked[0] < SOON_MS ? wanted * 2 : 1;
        }
    };
    let at = 0;
    let filled = 0;
    const sizeOf = (/** @type {Uint8Array | number} */ place)=>(
        typeof place === 'number' ? place : place.length);
    const skipEmpty = ()=>{
        while (at < places.length && sizeOf(places[at]) === 0)
        {
            at++;
        }
    };
    // A read waiting for bytes ends with the stream, and the pour as one stopped.
    const stop = ()=>void reader.cancel(signal?.reason).catch(()=>{});
    signal?.addEventListener('abort', stop);
    try
    {
        signal?.throwIfAborted();
        skipEmpty();
        for (;;)
        {
            /** @type {Read} */
            let read;
            try
            {
                read = await ask();
            }
            catch (e){
                if (!letGo)
                {
                    throw e;
                }
                read = await askAnew();
            }
            over(read);
            // A stream that ends short of `min` hands over what it had as it says it is done.
            if (read.done && !(read.value && read.value.length > 0))
            {
                break;
            }
            signal?.throwIfAborted();
            const chunk = /** @type {Uint8Array} */ (read.value);
            for (let from = 0; from < chunk.length;)
            {
                if (at === places.length)
                {
                    throw new Error(`long read: more than the ${placesLength(places)} bytes asked`);
                }
                const place = places[at];
                const take = Math.min(sizeOf(place) - filled, chunk.length - from);
                if (typeof place !== 'number')
                {
                    place.set(take === chunk.length ? chunk : chunk.subarray(from, from + take),
                        filled);
                }
                from += take;
                filled += take;
                if (filled === sizeOf(place))
                {
                    if (typeof place !== 'number')
                    {
                        whole?.(at);
                    }
                    at++;
                    filled = 0;
                    skipEmpty();
                }
            }
            arrived?.(chunk.length);
        }
    }
    catch (e){
        reader.cancel().catch(()=>{});
        throw e;
    }
    finally
    {
        signal?.removeEventListener('abort', stop);
    }
    signal?.throwIfAborted();
    if (at < places.length)
    {
        const count = places.slice(0, at).reduce(
            (/** @type {number} */ sum, place)=>sum + sizeOf(place), filled);
        throw new Error(`short read: ${count} of ${placesLength(places)} bytes`);
    }
}

/**
 * One byte range of a bundle, by HTTP, poured into its places as the body arrives. Only a 206
 * is taken: a 200 is the whole bundle on its way. Its version is the server's tag of it, or its
 * date, and its length; none where the server, or another origin's, does not show them.
 *
 * @param {string} url
 * @returns {BundleFetch}
 */
export function rangeFetcher(url){
    /** @type {BundleFetch} */
    const fetchRange = async(offset, places, watch)=>{
        const length = placesLength(places);
        const response = await fetch(url, {
            signal: watch?.signal,
            headers: { Range: `bytes=${offset}-${offset + length - 1}` },
        });
        if (response.status !== 206 || response.body === null)
        {
            response.body?.cancel().catch(()=>{});
            throw new Error(`range ${offset}+${length} answered ${response.status}, not 206`);
        }
        const { headers } = response;
        const tag = headers.get('etag') ?? headers.get('last-modified');
        try
        {
            watch?.version?.(tag && `${tag} ${headers.get('content-range')?.split('/')[1]}`);
        }
        catch (e){
            response.body.cancel().catch(()=>{});
            throw e;
        }
        watch?.arrived?.();
        await pour(response.body, places, watch);
    };
    const base = globalThis.location?.href;
    if (URL.canParse(url, base))
    {
        fetchRange.url = new URL(url, base).href;
    }
    return fetchRange;
}

/**
 * A bundle's bytes out of a file the page already holds -- one kept in the
 * origin's file system, one a person chose -- a range at a time: the `Blob`
 * crossed by reference, and each range is streamed out of it into its places.
 *
 * @param {Blob} file
 * @returns {BundleFetch}
 */
export function blobFetcher(file){
    return async(offset, places, watch)=>{
        const length = placesLength(places);
        if (offset + length > file.size)
        {
            throw new Error(`range ${offset}+${length} is past the bundle's end at ${file.size}`);
        }
        await pour(file.slice(offset, offset + length).stream(), places, watch);
    };
}

/**
 * A local bundle is a Blob, an OPFS FileSystemFileHandle, or the names that lead to
 * one from the origin's root, for a browser that clones no handle to the engine's worker
 * (`host/crossing-files.js`). The last two let the browser fill fixed Cellar views itself.
 * @typedef {Blob | { opfs: string[] } | { getFile: () => Promise<Blob>,
 *     createSyncAccessHandle?: (options: {mode: 'read-only'}) => Promise<any> }} LocalBundle
 */

/**
 * @param {import('./system/opfs-file.js').SyncFile} access
 * @param {{ getFile: () => Promise<Blob> }} file
 * @returns {BundleFetch}
 */
function readAccess(access, file){
    /** @param {number} at @param {Uint8Array} place */
    const readWhole = (at, place)=>{
        let done = 0;
        while (done < place.length)
        {
            const remaining = done ? place.subarray(done) : place;
            const read = access.read(remaining, { at });
            if (read <= 0 || read > remaining.length)
            {
                throw new Error(`short read at ${at} in a local bundle`);
            }
            at += read;
            done += read;
        }
    };
    // The browser refuses resizable and growable backing stores.
    /** @param {Uint8Array} place */
    const fixed = place=>!(/** @type {any} */ (place.buffer).growable
        || /** @type {any} */ (place.buffer).resizable);
    /** @type {BundleFetch} */
    const fetch = async(offset, places, watch)=>{
        const size = access.getSize();
        const length = placesLength(places);
        if (offset + length > size)
        {
            throw new Error(`range ${offset}+${length} is past the bundle's end at ${size}`);
        }
        let at = offset;
        for (const place of places)
        {
            if (typeof place === 'number')
            {
                at += place;
                continue;
            }
            // Keep the stream fallback local to this one destination.
            if (!fixed(place))
            {
                await blobFetcher(await file.getFile())(at, [place], watch);
            }
            else
            {
                readWhole(at, place);
            }
            at += place.length;
        }
    };
    fetch.now = (offset, into)=>{
        if (!fixed(into))
        {
            return false;
        }
        readWhole(offset, into);
        return true;
    };
    return fetch;
}

/** A file of the origin's, by the names that lead to it. @param {string[]} names */
async function originFile(names){
    let folder = await /** @type {any} */ (globalThis.navigator).storage.getDirectory();
    for (const name of names.slice(0, -1))
    {
        folder = await folder.getDirectoryHandle(name);
    }
    return folder.getFileHandle(names[names.length - 1]);
}

/**
 * One owner's bundle and layers. Hold the read handles until the app has
 * finished even on a failed start. A page thread or an older browser can
 * still stream a snapshot through the existing Blob path.
 */
export function bundleReaders(){
    /** @type {import('./system/opfs-file.js').SyncFile[]} */
    const readers = [];
    return {
        /** @param {LocalBundle} file @returns {Promise<BundleFetch>} */
        async open(file){
            if ('opfs' in file)
            {
                return this.open(await originFile(file.opfs));
            }
            if (!('getFile' in file))
            {
                return blobFetcher(file);
            }
            let access;
            try
            {
                access = await openSync(file, { readOnly: true });
            }
            catch (e){
                const name = /** @type {Error} */ (e).name;
                if (!(e instanceof TypeError) && name !== 'NotSupportedError'
                    && name !== 'NoModificationAllowedError')
                {
                    throw e;
                }
            }
            if (!access)
            {
                return blobFetcher(await file.getFile());
            }
            readers.push(access);
            return readAccess(access, file);
        },
        close(){
            let failure;
            for (const access of readers)
            {
                try
                {
                    access.close();
                }
                catch (e){
                    failure ??= e;
                }
            }
            readers.length = 0;
            if (failure)
            {
                throw failure;
            }
        },
    };
}
