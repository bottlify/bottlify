/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** @typedef {import('@bottlify/cellar').Reader} Reader */
/** @typedef {{ view: Uint8Array, done: (written: boolean) => boolean }} CacheRoom */

/** The names being written, a few at once: a list, as each body of a load has a name of its own
 * and a table of them grew and was swept. Spaces on one reader can reach the same whole name.
 * @type {WeakMap<Reader, string[]>} */
const reservations = new WeakMap();

/** A room longer than this has to be found in one piece, which a cache nearly full may not have
 * though several times as much is free. */
const LARGE = 1 << 20;
/** Names told apart; those met after them are one. */
const LARGE_NAMES = 64;

/**
 * The rooms longer than `LARGE` this thread asked of the cache, by name, whichever space or
 * reader asked: each time, and each time there was none. One asked again after its holder gave
 * something up for it is counted again.
 *
 * @type {Map<string, { asked: number, largest: number, refused: number }>}
 */
const large = new Map();

/** @param {string} body @param {number} length @param {boolean} got */
function countLarge(body, length, got){
    // Without what tells one body of a kind from another: a number, or a digest.
    let name = body.replace(/\b[0-9a-f]{8,}\b|\d+/g, '#');
    if (!large.has(name) && large.size >= LARGE_NAMES)
    {
        name = 'others';
    }
    const one = large.get(name) ?? { asked: 0, largest: 0, refused: 0 };
    large.set(name, one);
    one.asked++;
    one.largest = Math.max(one.largest, length);
    one.refused += got ? 0 : 1;
}

/** Those rooms on one line, the largest first: a report drops a deeper structure. */
export const largeRooms = ()=>[...large].sort(([, one], [, two])=>two.largest - one.largest)
    .map(([name, { asked, largest, refused }])=>
        `${name} ${asked}: largest ${(largest / (1 << 20)).toFixed(2)} MiB`
            + `${refused > 0 ? `, refused ${refused}` : ''}`).join('; ') || 'none';

/**
 * A second reserve on one reader frees the first writer's bytes. Claim the name before
 * calling the reader, which can service another request while waiting for the keeper.
 *
 * @param {Reader} reader @param {number} flags
 */
export function cacheWrites(reader, flags){
    const out = reservations.get(reader) ?? [];
    reservations.set(reader, out);
    /** @param {string} body */
    const over = body=>{
        const at = out.indexOf(body);
        if (at < 0)
        {
            return;
        }
        const last = /** @type {string} */ (out.pop());
        if (at < out.length)
        {
            out[at] = last;
        }
    };
    /** @param {string} body */
    const begin = body=>{
        if (out.includes(body))
        {
            return false;
        }
        out.push(body);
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
            view = held ? reader.hold(body, length, options)
                : reader.reserve(body, length, flags, options);
            return view;
        }
        finally
        {
            if (!view)
            {
                over(body);
            }
            if (length > LARGE)
            {
                countLarge(body, length, Boolean(view));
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
            over(body);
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
         * @param {{ urgent?: boolean }} [options]
         * @returns {boolean | null}
         */
        write(body, length, write, options){
            const view = reserve(body, length, false, options);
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
            let kept = false;
            try
            {
                kept = reader.put(body, bytes, flags, options);
                return kept;
            }
            finally
            {
                over(body);
                if (bytes.byteLength > LARGE)
                {
                    countLarge(body, bytes.byteLength, kept);
                }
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
