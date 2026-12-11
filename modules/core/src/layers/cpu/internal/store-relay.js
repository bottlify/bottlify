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
 * The process's side: the link's handlers (target `store`) that answer one
 * executor. A record looked up (`get`) is answered with a copy (the store may
 * keep the bytes it read), or, `fixed` - asked only by an executor joined to
 * the run's cache - laid into the cache's `space` from where the store reads
 * it (`withRecord`) and answered `true`; one put or touched is the store's
 * from here on, and a function the executor's translator keeps (`keep`) goes
 * to `kept`.
 *
 * @param {{ store: import('../engine.js').TranslationStore | null,
 *     space?: import('../../cache/module.js').CacheSpace,
 *     kept?: (entries: { name: string, bytes: Uint8Array }[]) => void,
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
        handlers: {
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
            // Bytes a handler is handed lie in the link's stash until it returns
            // (Cellar's lent bytes): what the store keeps past that is its own copy.
            /** @param {string} key @param {Uint8Array} bytes @param {any} [options] */
            put(key, bytes, options){
                if (store !== null)
                {
                    Promise.resolve(store.put(key, bytes.slice(), options ?? undefined))
                        .catch(said(`did not write ${key}`));
                }
            },
            /** @param {string} key @param {Uint8Array} bytes */
            append(key, bytes){
                Promise.resolve(store?.append?.(key, bytes.slice()))
                    .catch(said(`did not append to ${key}`));
            },
            /** @param {string} key */
            touch(key){
                store?.touch?.(key);
            },
            /** @param {string} name @param {Uint8Array} bytes */
            keep(name, bytes){
                kept?.([{ name, bytes }]);
            },
        },
    };
}

/**
 * The executor's side: the store its translator is given (`store`), which
 * calls the process's handlers (`answerStoreAsks`) through `call`, its link's
 * `call` to target `store`. The run's cache, where the process joined the
 * executor to it, is read through `joinedSpace` once the executor starts
 * (`join`).
 *
 * @param {(method: string, args: any[]) => Promise<any>} call
 */
export function storeClient(call){
    /** A call whose answer is not waited for. @param {string} method @param {any[]} args */
    const tell = (method, args)=>{
        call(method, args).catch(()=>{});
    };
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
        // Cellar gap: a link value's bytes are copied into the ring and out again, where a
        // transfer moved them; replace with bytes handed over in place when the link has it.
        put(key, bytes, options){
            tell('put', [key, bytes, options]);
            return Promise.resolve();
        },
        append(key, bytes){
            tell('append', [key, bytes]);
            return Promise.resolve();
        },
        touch: key=>tell('touch', [key]),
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
                        tell('keep', [name, bytes]);
                        return true;
                    },
                },
                prefix: `${KEPT_SPACE}/`,
                join: ()=>joined,
            };
        },
    };
}
