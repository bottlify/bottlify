/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's translation store as another executor of a process reaches it:
 * the process holds the store, the executor's translator asks it across the
 * executor's Cellar link (`answerStoreAsks`'s handlers on the process's side,
 * `storeClient` on the executor's).
 *
 * With the run's own store the executor reads the same bodies in Cellar.
 * A cold record asks the process to bring that body back. A separate store
 * can instead lay an immutable module in STORE_SPACE for the executors.
 */

import { bufferReaching } from '@bottlify/cellar';
import { neededBy, reportingWrites, writeInput } from './store-writes.js';
import { cacheSpace, joinedReader, joinedSpace } from '../../cache/module.js';
import { asFramed, fileNameOf, plainWriter } from './translation-store.js';

/**
 * The names of the run's cache the process puts those records under, read by
 * every executor of the process.
 */
export const STORE_SPACE = 'translations';

/**
 * The names of the run's cache the translator's emitted functions are kept
 * under (`KeptStore`), and how: they stay however long idle - one is read
 * again only at a relink, long after it was written - and when their room is
 * wanted they go cold to the run's disk, not away: made again, each cost the
 * translator its emitting and its garbage at every relink. This run's only.
 */
export const KEPT_SPACE = 'cork';
/** A room asked for a record whose room another executor holds: its write is under way. */
export const UNDER_WAY = -2;
/** What a read answers where the cache holds no such record. */
const ABSENT = Symbol('absent');

export const KEPT_OPTIONS = Object.freeze({ idle: /** @type {const} */ ('stay'),
    disk: /** @type {const} */ ('run') });

/**
 * The process's side: the link's handlers (target `store`) that answer one
 * executor. A record looked up (`get`) is answered with a copy (the store may
 * keep the bytes it read), or, `fixed` - asked only by an executor joined to
 * the run's cache - laid into the cache's `space` from where the store reads
 * it (`withRecord`) and answered `true`. A module or function the executor writes is given
 * room in the run's cache here, held until the executor says it wrote it, or
 * until `end` once its worker can touch the memory no more.
 *
 * @param {{ store: import('../engine.js').TranslationStore | null,
 *     space?: import('../../cache/module.js').CacheSpace,
 *     kept?: import('../../cache/module.js').CacheSpace,
 *     failed: (detail: string) => void }} options
 *     `failed`: a record the store did not write, or could not read - the
 *     executor translates the region again, and the run is told (a loss)
 */
export function answerStoreAsks({ store, space, kept, failed }){
    // A relay that lays records for its executors lays every one: a store that cannot
    // is refused here, not copied for them.
    if (space !== undefined && store !== null && (typeof store.layRecord !== 'function'
        || typeof space.fill !== 'function'))
    {
        throw new Error('cpu: the translation store lays no record into the cache of the run'
            + ' (`layRecord`, `fill`), and its executors read their modules there');
    }
    /** @param {string} what @returns {(e: unknown) => null} */
    const said = what=>e=>{
        failed(`the translation store ${what}: ${/** @type {any} */ (e)?.message ?? e}`);
        return null;
    };
    /** How the records asked for crossed, by way. */
    const counts = { cached: 0, cachedBytes: 0, copied: 0, copiedBytes: 0 };
    /** @param {string} key */
    const noRoom = key=>failed(`the translation store did not write ${key}: no room in the`
        + ' run\'s cache');
    /**
     * A module and a function can have the same key. Keep their outstanding
     * reservations separate until the executor finishes or is gone.
     * @param {import('../engine.js').TranslationStore['roomFor']} reserve
     */
    const reservations = reserve=>{
        /** @type {Map<string, import('../../cache/module.js').CacheRoom>} */
        const rooms = new Map();
        return {
            /** @param {string} key @param {number} length */
            room(key, length){
                const room = reserve?.(key, length) ?? null;
                if (room === false)
                {
                    return UNDER_WAY;
                }
                if (room === null)
                {
                    noRoom(key);
                    return -1;
                }
                rooms.set(key, room);
                return room.view.byteOffset;
            },
            /** @param {string} key @param {boolean} written */
            recorded(key, written){
                const room = rooms.get(key);
                rooms.delete(key);
                if (room !== undefined && !room.done(written) && written)
                {
                    noRoom(key);
                }
            },
            end(){
                for (const room of rooms.values())
                {
                    room.done(false);
                }
                rooms.clear();
            },
        };
    };
    const modules = reservations(store?.roomFor?.bind(store));
    const functions = reservations(kept?.room);
    /**
     * A record as the store hands it: a copy, the caller's own.
     *
     * @param {import('../engine.js').TranslationStore} from @param {string} key
     */
    const copyOf = async(from, key)=>{
        const now = from.getNow?.(key);
        return now !== undefined ? now : from.get(key);
    };
    /**
     * A record laid into the run's cache where the store reads it, inflated straight
     * into the body the cache reserves. Its length, or where the cache had no room its
     * bytes to send, null for none.
     *
     * @param {import('../engine.js').TranslationStore} from
     * @param {import('../../cache/module.js').CacheSpace} into @param {string} key
     * @returns {Promise<number | Uint8Array | null>}
     */
    const lay = async(from, into, key)=>{
        let length = 0;
        const laid = await /** @type {NonNullable<typeof from.layRecord>} */ (from.layRecord)(key,
            (size, write)=>{
                length = size;
                return into.fill(key, size, write);
            });
        return laid === true ? length : laid === false ? from.get(key) : null;
    };
    return {
        counts,
        /** The rooms the executor did not finish, let go of: called once it is gone. */
        end(){
            modules.end();
            functions.end();
        },
        handlers: {
            failed,
            room: modules.room,
            recorded: modules.recorded,
            keepRoom: functions.room,
            kept: functions.recorded,
            /** A function of the executor's on the run's disk, asked back into memory: only
             * the process's reader has the keeper bring one back. Whether it is there now.
             * @param {string} name @returns {boolean} */
            keptBack: name=>kept?.with(name, ()=>true) === true,
            /** Only the process can reserve a body in the executor's cache.
             * @param {string} key @param {string} room */
            async inflate(key, room){
                try
                {
                    return await store?.layRecord?.(key, (size, write)=>
                        space?.fill(room, size, write) ?? false) ?? false;
                }
                catch (e){
                    said(`could not inflate ${key}`)(e);
                    return false;
                }
            },
            /** @param {string} room */
            release: room=>space?.drop(room),
            /** @param {string} key */
            async warm(key){
                try
                {
                    return await store?.warm?.(key) ?? false;
                }
                catch (e){
                    said(`could not warm ${key}`)(e);
                    return false;
                }
            },
            /**
             * A record: its bytes, null for none, or `true` where it was laid in the
             * run's cache for an ask `fixed`. A read that failed is answered as none -
             * the executor translates the region itself - and said.
             *
             * @param {string} key @param {boolean} fixed
             * @returns {Promise<Uint8Array | null | true>}
             */
            get: async(key, fixed)=>{
                if (store === null)
                {
                    return null;
                }
                // A fixed ask with no space to lay it in is a broken executor, said as a
                // failed read.
                const got = await Promise.resolve(fixed === true
                    ? lay(store, /** @type {NonNullable<typeof space>} */ (space), key)
                    : copyOf(store, key)).catch(said(`could not read ${key}`));
                if (typeof got !== 'number')
                {
                    if (got)
                    {
                        counts.copied++;
                        counts.copiedBytes += got.length;
                    }
                    return got ?? null;
                }
                counts.cached++;
                counts.cachedBytes += got;
                return true;
            },
            /** @param {string} key @param {Uint8Array} bytes @param {any} [options] */
            async put(key, bytes, options){
                try
                {
                    await store?.put(key, writeInput(store, 'put', bytes), options ?? undefined);
                }
                catch (e){
                    said(`did not write ${key}`)(e);
                }
            },
            /** @param {string} key @param {Uint8Array} bytes */
            async append(key, bytes){
                try
                {
                    await store?.append?.(key, writeInput(store, 'append', bytes));
                }
                catch (e){
                    said(`did not append to ${key}`)(e);
                }
            },
            /** @param {string} key */
            touch(key){
                store?.touch?.(key);
            },
        },
    };
}

/**
 * The executor asks the process for room synchronously while it borrows
 * a function. Other requests can wait for the process's next turn.
 *
 * @param {{ call: (method: string, args: any[]) => Promise<any>,
 *     ask: (method: string, args: any[]) => number,
 *     tell: (method: string, args: any[]) => void }} link
 * @param {import('../engine.js').RecordFrames} frames
 */
export function storeClient({ ask: request, call, tell }, frames){
    /** @type {ReturnType<typeof joinedSpace> | null} */
    let cache = null;
    /**
     * Writes a record into the room the process gives it in the run's cache, where the
     * process's store keeps its records: only its key and place cross the link. Null
     * before the executor is joined to that cache.
     *
     * @type {((key: string, bytes: Uint8Array, framed?: Uint8Array) => Promise<void>) | null}
     */
    let record = null;
    /**
     * The translator's emitted functions as this executor reads them, and the
     * run's cache passed on to its translation workers (`kept`).
     * @type {{ read: ReturnType<typeof joinedSpace>,
     *     joined: import('../../cache/module.js').Joined } | null}
     */
    let functions = null;
    /** How the records asked for came: from the cache unasked, from it once laid there, or copied. */
    const counts = { cacheHits: 0, cachePut: 0, copied: 0, copiedBytes: 0,
        reads: 0, borrowedBytes: 0, inflatedBytes: 0, refused: 0 };
    const write = reportingWrites(tell, detail=>{
        counts.refused++;
        tell('failed', [detail]);
    });
    /**
     * The owner must learn when the writer is through even if filling fails.
     * A name already under way has its writer and needs no second one.
     *
     * @param {WebAssembly.Memory} memory @param {number} at @param {number} length
     * @param {(into: Uint8Array) => void} fill @param {string} done @param {string} key
     */
    const writeRoom = (memory, at, length, fill, done, key)=>{
        if (at < 0)
        {
            counts.refused += at === UNDER_WAY ? 0 : 1;
            return at === UNDER_WAY;
        }
        let written = false;
        try
        {
            // Placed on the process's thread, which may have grown the memory for it.
            fill(new Uint8Array(bufferReaching(memory, at + length), at, length));
            written = true;
            return true;
        }
        finally
        {
            tell(done, [key, written]);
        }
    };
    /**
     * Asks the process for a record; `answer` is told its bytes, or that it was laid in
     * the run's cache (`cached`).
     *
     * @template T @param {string} key @param {boolean} fixed
     * @param {(bytes: Uint8Array | null, cached: boolean) => T} answer
     * @returns {Promise<T>}
     */
    const ask = (key, fixed, answer)=>call('get', [key, fixed])
        // A link closed meanwhile is a miss: the region is translated here.
        .catch(()=>null)
        .then(got=>{
            if (got === true)
            {
                // Laid in the run's cache for this ask: read there. Gone already
                // (let go under the cache's budget) is a miss, formed here.
                counts.cachePut++;
            }
            else if (got)
            {
                counts.copied++;
                counts.copiedBytes += got.byteLength;
            }
            return answer(got === true ? null : got, got === true);
        });

    /**
     * The run's translation store as this executor reaches it: through the
     * process, which holds it and its index. A lookup is answered when the
     * process next pumps the link, and the runtime interprets meanwhile as it
     * does while any store answers late; a record goes and is not waited on.
     *
     * @type {import('../engine.js').TranslationStore}
     */
    const store = {
        // Made for this executor's runtime, the only one its thread has.
        alone: true,
        lent: true,
        get: key=>ask(key, false, bytes=>bytes),
        // A record read in place lies in the run's cache once this executor or
        // another asked for it: read there, the process not asked; else asked
        // and laid there, and read once it is.
        withRecord(key, read){
            const now = cache?.space.with(key, read);
            if (now !== undefined)
            {
                counts.cacheHits++;
                return now;
            }
            return ask(key, cache !== null, (bytes, cached)=>(cached
                ? /** @type {NonNullable<typeof cache>} */ (cache).space.with(key, read) ?? null
                : bytes === null ? null : read(bytes)));
        },
        // Elsewhere a record's bytes are lent through the link's stash, read there once.
        put(key, bytes, options){
            if (record !== null)
            {
                return record(key, bytes, options?.framed);
            }
            // A view of the run's memory would cross as its place, which the caller gives
            // back before the process reads it.
            write('put', [key, writeInput(store, 'put', bytes), neededBy(options)]);
            return Promise.resolve();
        },
        append(key, bytes){
            write('append', [key, bytes]);
            return Promise.resolve();
        },
        touch: key=>tell('touch', [key]),
    };

    return {
        store,
        counts,
        /** @param {import('../../cache/module.js').Joined | null | undefined} joined
         * @param {string} [records] */
        join(joined, records){
            if (!joined)
            {
                return;
            }
            functions = { read: joinedSpace(joined, KEPT_SPACE), joined };
            if (!records)
            {
                cache = joinedSpace(joined, STORE_SPACE);
                return;
            }
            const reader = joinedReader(joined);
            const scratch = cacheSpace(reader, STORE_SPACE);
            const { memory } = joined.shared;
            record = async(key, bytes, framed)=>{
                const frame = framed ? asFramed(framed) : frames.framing(bytes);
                // A link closed meanwhile writes nothing: the run is ending.
                const at = await call('room', [key, frame.length]).catch(()=>-1);
                writeRoom(memory, at, frame.length, frame.write, 'recorded', key);
            };
            // Each read gets its own name. A replaceable record can change
            // while another executor is still compiling from its room.
            const prefix = `inflate/${crypto.randomUUID()}/`;
            let sequence = 0;
            /** @template T @param {string} key
             * @param {(bytes: Uint8Array, lent: boolean) => T} take */
            const inflated = async(key, take)=>{
                const room = prefix + sequence++;
                try
                {
                    if (!await call('inflate', [key, room]))
                    {
                        return null;
                    }
                }
                catch {
                    // A link closed meanwhile is a miss.
                    return null;
                }
                try
                {
                    return await scratch.with(room, bytes=>{
                        counts.reads++;
                        counts.inflatedBytes += bytes.length;
                        return take(bytes, true);
                    }) ?? null;
                }
                finally
                {
                    tell('release', [room]);
                }
            };
            /** The record under `name` as the cache holds it, `ABSENT` where it does not.
             * @template T @param {string} name @param {string} key
             * @param {(bytes: Uint8Array, lent: boolean) => T} take */
            const read = (name, key, take)=>{
                let found = false;
                let compressed = false;
                const result = reader.with(name, body=>{
                    found = true;
                    if (body[0] !== 0)
                    {
                        compressed = true;
                        return null;
                    }
                    counts.reads++;
                    counts.borrowedBytes += body.length - 1;
                    return take(body.subarray(1), true);
                });
                return compressed ? inflated(key, take) : found ? result ?? null : ABSENT;
            };
            /** @template T @param {string} name @param {string} key
             * @param {(bytes: Uint8Array, lent: boolean) => T} take
             * @returns {Promise<T | null>} */
            const warmed = async(name, key, take)=>{
                if (!await call('warm', [key]).catch(()=>false))
                {
                    return null;
                }
                counts.cachePut++;
                const result = read(name, key, take);
                return result === ABSENT ? null : result;
            };
            /** @template T @param {string} key
             * @param {(bytes: Uint8Array, lent: boolean) => T} take
             * @returns {T | null | Promise<T | null>} */
            const current = (key, take)=>{
                const name = records + fileNameOf(key);
                const result = read(name, key, take);
                if (result === ABSENT)
                {
                    return warmed(name, key, take);
                }
                counts.cacheHits++;
                return result;
            };
            store.readCurrent = current;
            store.withRecord = current;
        },
        /**
         * The run's cache as this executor's translator keeps its functions in
         * it (`KeptStore`). After joining it reads and writes in place, with
         * the process reserving and committing each function.
         *
         * @returns {import('../engine.js').KeptStore | null}
         */
        kept(){
            if (functions === null)
            {
                return null;
            }
            const { read, joined } = functions;
            const { memory } = joined.shared;
            /**
             * Cork lends the builder's bytes only until this call returns.
             * Ask for the final body while the loan holds, even for a small function.
             * @param {string} name @param {number} length
             * @param {(into: Uint8Array) => void} writeBody
             */
            const fill = (name, length, writeBody)=>{
                const at = request('keepRoom', [name, length]);
                return writeRoom(memory, at, length, writeBody, 'kept', name);
            };
            /** The names asked back and not answered yet. @type {Set<string>} */
            const coming = new Set();
            /** @param {string} name */
            const askBack = name=>{
                if (read.space.look(name) === 'cold' && !coming.has(name))
                {
                    coming.add(name);
                    // A link closed meanwhile brings none: the function is emitted again.
                    call('keptBack', [name]).catch(()=>false).then(()=>coming.delete(name));
                }
            };
            return {
                space: {
                    with(name, take){
                        const taken = read.space.with(name, take);
                        if (taken === undefined)
                        {
                            askBack(name);
                        }
                        return taken;
                    },
                    look: read.space.look,
                    fill,
                    put: (name, bytes)=>fill(name, bytes.length, plainWriter(bytes)),
                },
                prefix: `${KEPT_SPACE}/`,
                join: ()=>joined,
            };
        },
    };
}
