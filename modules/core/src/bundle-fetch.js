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
 * Brings the range at `offset` that `places` cover into them; settles once
 * every view is filled, and fails where the bytes came short or long.
 *
 * @typedef {(offset: number, places: Places) => Promise<void>} BundleFetch
 */

/** How many bytes `places` cover. @param {Places} places */
export const placesLength = places=>places.reduce(
    (/** @type {number} */ sum, place)=>sum + (typeof place === 'number' ? place : place.length), 0);

/** What a byte stream is read into at a time: one buffer for a whole pour. */
const POUR_BYTES = 64 << 10;

/**
 * A stream's bytes into `places` as it answers: each read copied into the
 * views it covers, a count passed over. More or fewer bytes than the places
 * cover is a failure, the stream cancelled.
 *
 * A byte stream is read into one buffer, handed back by each read: read
 * without one, it makes an array per read, the range made again on the heap
 * before it is copied. Not into the places themselves: a read takes its
 * view's buffer away, which a view of shared memory cannot give.
 *
 * @param {ReadableStream<Uint8Array>} stream @param {Places} places
 */
export async function pour(stream, places){
    /** @type {ReadableStreamBYOBReader | null} */
    let byob = null;
    try
    {
        byob = stream.getReader({ mode: 'byob' });
    }
    catch {
        // Not a byte stream: its chunks are its own.
    }
    const reader = byob ?? stream.getReader();
    let buffer = byob && new ArrayBuffer(Math.min(POUR_BYTES, Math.max(1, placesLength(places))));
    const next = async()=>{
        if (!byob || !buffer)
        {
            return /** @type {ReadableStreamDefaultReader<Uint8Array>} */ (reader).read();
        }
        const read = await byob.read(new Uint8Array(buffer));
        buffer = /** @type {ArrayBuffer} */ (read.value?.buffer ?? buffer);
        return read;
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
    try
    {
        skipEmpty();
        for (let read = await next(); !read.done; read = await next())
        {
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
                    place.set(chunk.subarray(from, from + take), filled);
                }
                from += take;
                filled += take;
                if (filled === sizeOf(place))
                {
                    at++;
                    filled = 0;
                    skipEmpty();
                }
            }
        }
    }
    catch (e){
        reader.cancel().catch(()=>{});
        throw e;
    }
    if (at < places.length)
    {
        const arrived = places.slice(0, at).reduce(
            (/** @type {number} */ sum, place)=>sum + sizeOf(place), filled);
        throw new Error(`short read: ${arrived} of ${placesLength(places)} bytes`);
    }
}

/**
 * One byte range of a bundle, by HTTP, poured into its places as the body
 * arrives.
 *
 * A 206 is the only acceptable answer: a 200 means the server ignored the
 * range and is about to send the whole bundle, which is the one outcome this
 * transport exists to avoid.
 *
 * @param {string} url
 * @returns {BundleFetch}
 */
export function rangeFetcher(url){
    return async(offset, places)=>{
        const length = placesLength(places);
        const response = await fetch(url, {
            headers: { Range: `bytes=${offset}-${offset + length - 1}` },
        });
        if (response.status !== 206 || response.body === null)
        {
            response.body?.cancel().catch(()=>{});
            throw new Error(`range ${offset}+${length} answered ${response.status}, not 206`);
        }
        await pour(response.body, places);
    };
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
    return async(offset, places)=>{
        const length = placesLength(places);
        if (offset + length > file.size)
        {
            throw new Error(`range ${offset}+${length} is past the bundle's end at ${file.size}`);
        }
        await pour(file.slice(offset, offset + length).stream(), places);
    };
}

/**
 * A local bundle is a Blob or an OPFS FileSystemFileHandle cloned to the
 * engine worker. The latter lets the browser fill fixed Cellar views itself.
 * @typedef {Blob | { getFile: () => Promise<Blob>,
 *     createSyncAccessHandle?: (options: {mode: 'read-only'}) => Promise<any> }} LocalBundle
 */

/**
 * @param {import('./system/opfs-file.js').SyncFile} access
 * @param {{ getFile: () => Promise<Blob> }} file
 * @returns {BundleFetch}
 */
function readAccess(access, file){
    return async(offset, places)=>{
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
            // The browser refuses resizable and growable backing stores.
            // Keep the stream fallback local to this one destination.
            const memory = /** @type {any} */ (place.buffer);
            if (memory.growable || memory.resizable)
            {
                await blobFetcher(await file.getFile())(at, [place]);
                at += place.length;
                continue;
            }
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
        }
    };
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
