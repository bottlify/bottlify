/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's translation store as another executor of a process reaches it:
 * the process holds the store, the executor's translator asks it across the
 * executor's worker (`answerStoreAsks` on the process's side, `storeClient` on
 * the executor's).
 *
 * A record looked up crosses as a copy to the executor that asked for it. A
 * record whose bytes never change under its key - a batch's module, named by
 * what its bytes hash to, which the translator reads in place (`withRecord`) -
 * is laid once into the run's cache instead (`STORE_SPACE`), and every
 * executor of the process reads it there in place, the second and later ones
 * without asking the process at all.
 */

import { joinedSpace } from '../../cache/module.js';

/**
 * The names of the run's cache the process puts those records under, read by
 * every executor of the process.
 */
export const STORE_SPACE = 'translations';

/**
 * The names of the run's cache the translator's emitted functions are kept
 * under (`KeptStore`), and how: they stay however long idle - one is read
 * again only at a relink, long after it was written - and leave when their
 * room is wanted, never to a disk, since one is made again by emitting it.
 */
export const KEPT_SPACE = 'cork';
export const KEPT_OPTIONS = Object.freeze({ idle: /** @type {const} */ ('stay') });

/**
 * What goes across with bytes the sender no longer needs: their buffer, where
 * they are the whole of one that is not shared; nothing otherwise, and they
 * are copied.
 *
 * @param {Uint8Array} bytes @returns {ArrayBuffer[]}
 */
const handedOver = bytes=>(bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0
    && bytes.byteLength === bytes.buffer.byteLength ? [bytes.buffer] : []);

/**
 * What an executor's translator asks of the store. `fixed`: a record it reads in
 * place (`withRecord`), whose bytes never change under its key.
 *
 * @typedef {{ id?: number, method: string, key: string, bytes?: Uint8Array,
 *     options?: { needs?: string }, fixed?: boolean }} StoreAsk
 */

/**
 * The process's side: each ask of one executor answered through `post`. A
 * record looked up is answered with a copy (the store may keep the bytes it
 * read), or, `fixed` - asked only by an executor joined to the run's cache -
 * laid into the cache's `space` from where the store reads it (`withRecord`)
 * and answered `cached`; one put or touched is the store's from here on.
 *
 * @param {{ store: import('../engine.js').TranslationStore | null,
 *     space?: import('../../cache/module.js').CacheSpace,
 *     post: (message: any) => void, failed: (detail: string) => void }} options
 *     `failed`: a record the store did not write, or could not read - the
 *     executor translates the region again, and the run is told (a loss)
 */
export function answerStoreAsks({ store, space, post, failed }){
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
    /** @param {StoreAsk} ask @param {Uint8Array | null} bytes */
    const send = (ask, bytes)=>{
        if (bytes)
        {
            counts.copied++;
            counts.copiedBytes += bytes.length;
        }
        post({ type: 'store', id: ask.id, bytes });
    };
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
     * @param {import('../../cache/module.js').CacheSpace} space @param {string} key
     * @returns {Promise<number | Uint8Array | null>}
     */
    const lay = async(from, space, key)=>{
        let length = 0;
        const laid = await /** @type {NonNullable<typeof from.layRecord>} */ (from.layRecord)(key,
            (size, write)=>{
                length = size;
                return space.fill(key, size, write);
            });
        return laid === true ? length : laid === false ? from.get(key) : null;
    };
    return {
        counts,
        /** @param {StoreAsk} ask */
        answer(ask){
            if (store === null)
            {
                if (ask.method === 'get')
                {
                    post({ type: 'store', id: ask.id, bytes: null });
                }
                return;
            }
            if (ask.method === 'put' && ask.bytes instanceof Uint8Array)
            {
                Promise.resolve(store.put(ask.key, ask.bytes, ask.options))
                    .catch(said(`did not write ${ask.key}`));
                return;
            }
            if (ask.method === 'append' && ask.bytes instanceof Uint8Array)
            {
                Promise.resolve(store.append?.(ask.key, ask.bytes))
                    .catch(said(`did not append to ${ask.key}`));
                return;
            }
            if (ask.method === 'touch')
            {
                store.touch?.(ask.key);
                return;
            }
            // A fixed ask with no space to lay it in is a broken executor, said as a failed read.
            const read = ask.fixed === true
                ? lay(store, /** @type {NonNullable<typeof space>} */ (space), ask.key)
                : copyOf(store, ask.key);
            // An answer to an executor closed meanwhile goes nowhere.
            // A read that failed is answered as none - the executor translates
            // the region itself - and said; one the answer failed to cross, said.
            Promise.resolve(read).catch(said(`could not read ${ask.key}`))
                .then(got=>{
                    if (typeof got !== 'number')
                    {
                        send(ask, got);
                        return;
                    }
                    counts.cached++;
                    counts.cachedBytes += got;
                    post({ type: 'store', id: ask.id, cached: true });
                })
                .catch(said(`read ${ask.key}, and its answer did not cross`));
        },
    };
}

/**
 * The executor's side: the store its translator is given (`store`), which
 * asks through `send`, and what it is told back (`take`). The run's cache,
 * where the process joined the executor to it, is read through `joinedSpace`
 * once the executor starts (`join`).
 *
 * @param {(message: any, transfer?: any[]) => void} send
 */
export function storeClient(send){
    /** The answers awaited, by the ask's id.
     * @type {Map<number, (bytes: Uint8Array | null, cached: boolean) => void>} */
    const answers = new Map();
    let asks = 0;
    /** @type {ReturnType<typeof joinedSpace> | null} */
    let cache = null;
    /**
     * The translator's emitted functions as this executor reads them, and the
     * run's cache passed on to its translation workers (`kept`).
     * @type {{ read: ReturnType<typeof joinedSpace>,
     *     joined: import('../../cache/module.js').Joined } | null}
     */
    let functions = null;
    /** How the records asked for came: from the cache unasked, from it once laid there, or copied. */
    const counts = { cacheHits: 0, cachePut: 0, copied: 0 };
    /**
     * Asks the process for a record; `answer` is told its bytes, or that it was laid in
     * the run's cache (`cached`).
     *
     * @template T @param {string} key @param {boolean} fixed
     * @param {(bytes: Uint8Array | null, cached: boolean) => T} answer
     * @returns {Promise<T>}
     */
    const ask = (key, fixed, answer)=>new Promise((done, failed)=>{
        const id = ++asks;
        answers.set(id, (bytes, cached)=>{
            try
            {
                done(answer(bytes, cached));
            }
            catch (e){
                failed(e);
            }
        });
        send({ type: 'store', id, method: 'get', key, ...fixed ? { fixed: true } : {} });
    });

    /**
     * The run's translation store as this executor reaches it: through the
     * process, which holds it and its index. A lookup is answered on the
     * process's event loop, a turn or a few later, and the runtime interprets
     * meanwhile as it does while any store answers late; a record goes and is
     * not waited on.
     *
     * @type {import('../engine.js').TranslationStore}
     */
    const store = {
        // Made for this executor's runtime, the only one its thread has.
        alone: true,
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
        // The bytes of a put or an addition are the store's from the call on
        // (`TranslationStore`): one that is the whole of its buffer goes without a copy.
        put(key, bytes, options){
            send({ type: 'store', method: 'put', key, bytes, options }, handedOver(bytes));
            return Promise.resolve();
        },
        append(key, bytes){
            send({ type: 'store', method: 'append', key, bytes }, handedOver(bytes));
            return Promise.resolve();
        },
        touch: key=>send({ type: 'store', method: 'touch', key }),
    };

    return {
        store,
        counts,
        /** @param {import('../../cache/module.js').Joined | null | undefined} joined */
        join(joined){
            if (!joined)
            {
                return;
            }
            cache = joinedSpace(joined, STORE_SPACE);
            functions = { read: joinedSpace(joined, KEPT_SPACE), joined };
        },
        /**
         * The run's cache as this executor's translator keeps its functions in
         * it (`KeptStore`): read here in place, a function emitted here sent to
         * the process to put, which writes the run's cache; null before the
         * executor is joined, or where it is not.
         *
         * @returns {import('../engine.js').KeptStore | null}
         */
        kept(){
            if (functions === null)
            {
                return null;
            }
            const { read, joined } = functions;
            return {
                space: {
                    with: (name, take)=>read.space.with(name, take),
                    put(name, bytes){
                        send({ type: 'kept', entries: [{ name, bytes }] }, handedOver(bytes));
                        return true;
                    },
                },
                prefix: `${KEPT_SPACE}/`,
                join: ()=>joined,
            };
        },
        /**
         * A message from the process meant for the store: an answer. False for any other.
         *
         * @param {any} data
         */
        take(data){
            if (data?.type !== 'store')
            {
                return false;
            }
            const asked = answers.get(data.id);
            answers.delete(data.id);
            if (data.cached === true)
            {
                // Laid in the run's cache for this ask: read there. Gone already
                // (let go under the cache's budget) is a miss, formed here.
                counts.cachePut++;
            }
            else if (data.bytes)
            {
                counts.copied++;
            }
            asked?.(data.bytes ?? null, data.cached === true);
            return true;
        },
    };
}
