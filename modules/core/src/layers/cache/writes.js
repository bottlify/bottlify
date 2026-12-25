/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** @typedef {import('@bottlify/cellar').Reader} Reader */
/** @typedef {{ view: Uint8Array, done: (written: boolean) => boolean }} CacheRoom */

/** Spaces on one reader can reach the same whole name.
 * @type {WeakMap<Reader, Set<string>>} */
const reservations = new WeakMap();

/**
 * A second reserve on one reader frees the first writer's bytes. Claim the name before
 * calling the reader, which can service another request while waiting for the keeper.
 *
 * @param {Reader} reader @param {number} flags
 */
export function cacheWrites(reader, flags){
    const out = reservations.get(reader) ?? new Set();
    reservations.set(reader, out);
    /** @param {string} body */
    const begin = body=>{
        if (out.has(body))
        {
            return false;
        }
        out.add(body);
        return true;
    };
    /**
     * @param {string} body @param {number} length @param {boolean} held
     * @param {{ urgent?: boolean, zero?: boolean }} [options]
     * @returns {Uint8Array | null | false}  null for no room, false for a name being written here
     */
    const reserve = (body, length, held, options)=>{
        if (!begin(body))
        {
            return false;
        }
        let view = null;
        try
        {
            view = held ? reader.hold(body, length, options) : reader.reserve(body, length, flags);
            return view;
        }
        finally
        {
            if (!view)
            {
                out.delete(body);
            }
        }
    };
    /** @param {string} body @param {boolean} written */
    const finish = (body, written)=>{
        try
        {
            if (written)
            {
                try
                {
                    return reader.commit(body);
                }
                catch (e){
                    reader.abandon(body);
                    throw e;
                }
            }
            reader.abandon(body);
            return false;
        }
        finally
        {
            out.delete(body);
        }
    };
    /**
     * Cellar can reuse the very same view on the next reserve. Only the handle
     * handed to this writer knows whether it already finished.
     * @param {string} body @param {boolean} held
     */
    const completion = (body, held)=>{
        let live = true;
        /** @param {boolean} [written] */
        return (written = false)=>{
            if (!live)
            {
                return false;
            }
            live = false;
            return finish(body, !held && written);
        };
    };
    return {
        /**
         * True once the body is there to read; null where the cache had no room for it; false
         * where another writer of the name is at it, or was given it meanwhile.
         *
         * @param {string} body @param {number} length @param {(view: Uint8Array) => void} write
         * @returns {boolean | null}
         */
        write(body, length, write){
            const view = reserve(body, length, false);
            if (!view)
            {
                return view;
            }
            try
            {
                write(view);
            }
            catch (e){
                finish(body, false);
                throw e;
            }
            return finish(body, true);
        },
        /** @param {string} body @param {Uint8Array} bytes @param {{ urgent?: boolean }} [options] */
        put(body, bytes, options){
            if (!begin(body))
            {
                return false;
            }
            try
            {
                return reader.put(body, bytes, flags, options);
            }
            finally
            {
                out.delete(body);
            }
        },
        /** @param {string} body @param {number} length @returns {CacheRoom | null | false} */
        room(body, length){
            const view = reserve(body, length, false);
            return view ? { view, done: completion(body, false) } : view;
        },
        /** @param {string} body @param {number} length @param {{ urgent?: boolean, zero?: boolean }} [options] */
        hold(body, length, options){
            const bytes = reserve(body, length, true, options);
            return bytes ? { bytes, release: completion(body, true),
                memory: reader.shared?.memory } : null;
        },
    };
}

/**
 * Cellar's bulk release takes back unfinished reservations on every reader.
 * Dropping by name leaves the bytes with the writer even if it replaced a
 * published body during the walk.
 *
 * @param {Reader} reader @param {string} prefix
 */
export function dropCommitted(reader, prefix){
    for (const name of reader.names(prefix))
    {
        reader.drop(name);
    }
}
