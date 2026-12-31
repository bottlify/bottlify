/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { letGoOf } from './held-bytes.js';

/**
 * The texels a device keeps past the call that made them - a level no draw
 * has needed yet, an upload that waits for its frame's replay - as bodies of
 * the run's cache under the device's own names (`texels/<n>/`, the owner's
 * channel, `cache/module.js` `channelSpace`), not as arrays of the drawing
 * thread's heap: one budget, one eviction, and the page file on the disk
 * where they go idle. Every device that keeps texels keeps them here.
 *
 * A body is handed over (`put`) and is the store's from then on: readable at
 * once, in place (`with`), or taken back as the caller's own (`take`), until
 * it is dropped. Every body goes to the cache, where it takes its length in
 * grains (Cellar's one packing rule); it lies as it was handed over
 * while the cache has not granted its room (room is asked for without
 * waiting), and stays so where the cache refuses it. Each body is the only copy of
 * what it holds for this run (a level's texels as the program made them, an
 * upload's as they stood when it was recorded), which is why
 * the owner's names go to the disk when idle (`disk: 'run'`) and never away;
 * what a device can make again from guest memory at once (an upload that goes
 * to the GPU in the same call) is never kept here.
 *
 * A body the cache took and cannot give back is a loss: said
 * once a body (`divergence(detail, 'loss')`), counted, and read as zeros of
 * its length, so the level draws blank instead of the device stopping.
 */

/**
 * What a store keeps its bodies in: an owner's names in the run's cache
 * (`channelSpace`), room asked for ahead without waiting (`ask`), a body
 * written into granted room (`put`), granted room let go of unwritten
 * (`forgo`).
 *
 * @typedef {{ space: import('../../cache/module.js').CacheSpace,
 *     ask: (key: string, length: number) => Promise<boolean>,
 *     put: (key: string, bytes: Uint8Array) => boolean,
 *     forgo: (key: string, length: number) => void,
 *     fill?: import('../../cache/module.js').CacheSpace['fill'],
 *     run?: import('../../../system/byte-range.js').ByteRun,
 *     inFlightLimit?: number }} TexelCache  `inFlightLimit`: the bytes waiting for room the
 *     store stages at once (`IN_FLIGHT_LIMIT` where not said)
 */

/**
 * One body: its bytes while they are in plain memory, null once they are in
 * the cache under `name`; `name` null while none was asked for.
 *
 * `restore`: where an offered body goes back if the cache gives it no room (`offer`).
 *
 * @typedef {{ bytes: Uint8Array | null, length: number, name: string | null, number?: number,
 *     staging?: ByteRange,
 *     restore: ((bytes: Uint8Array) => void) | null }} Body
 */

/**
 * @typedef {ReturnType<typeof createTexelStore>} TexelStore
 */

/** The bytes of bodies handed over and not yet in the cache, at most, for the offers. */
export const IN_FLIGHT_LIMIT = 32 << 20;

/**
 * @param {{ cache?: TexelCache | null,
 *     divergence?: ((detail: string, severity: 'loss') => void) | null }} [options]
 *     `cache`: the owner's names, none and every body stays here; `divergence`: where a
 *     loss is said
 */
export function createTexelStore({ cache = null, divergence = null } = {}){
    const inFlightLimit = cache?.inFlightLimit ?? IN_FLIGHT_LIMIT;
    /** @type {Map<string, Body>} */
    const bodies = new Map();
    /** The cache's names, one a body put: a key put again while its room is asked is another. */
    let names = 0;
    const counts = {
        put: 0, putBytes: 0,
        moved: 0, movedBytes: 0,
        asking: 0, refused: 0, forgone: 0,
        offered: 0, deferred: 0, declined: 0, inFlightBytes: 0, peakInFlightBytes: 0,
        peakPlainBytes: 0,
        taken: 0, takenBytes: 0,
        lost: 0,
        plainBytes: 0, cachedBytes: 0,
    };

    /**
     * A body gone from the store; the hold its bytes lie in goes with them
     * (`held-bytes.js`) unless they are `handedBack` to the caller (`take`).
     *
     * @param {Body} body @param {boolean} [handedBack]
     */
    const letGo = (body, handedBack = false)=>{
        if (body.bytes !== null)
        {
            counts.plainBytes -= body.length;
            body.staging?.dispose();
            if (!handedBack)
            {
                letGoOf(body.bytes);
            }
        }
        else
        {
            counts.cachedBytes -= body.length;
            if (body.name !== null)
            {
                cache?.space.drop(body.name);
            }
        }
    };

    /**
     * Room for a body, asked for without waiting: the body moves into it once
     * granted, unless it was dropped or taken meanwhile, when the room is let
     * go of unwritten.
     *
     * @param {string} key @param {Body} body @param {TexelCache} into
     */
    const move = (key, body, into)=>{
        const name = String(++names);
        body.name = name;
        counts.asking++;
        counts.inFlightBytes += body.length;
        counts.peakInFlightBytes = Math.max(counts.peakInFlightBytes, counts.inFlightBytes);
        into.ask(name, body.length).finally(()=>{
            counts.asking--;
            counts.inFlightBytes -= body.length;
        }).then(granted=>{
            if (bodies.get(key) !== body)
            {
                if (granted)
                {
                    into.forgo(name, body.length);
                }
                counts.forgone++;
                return;
            }
            // Still held under its key, a body has not moved: its bytes are here.
            if (granted && into.put(name, /** @type {Uint8Array} */ (body.bytes)))
            {
                gone(body);
                counts.moved++;
                counts.movedBytes += body.length;
                return;
            }
            refuse(key, body);
        }, ()=>{
            if (bodies.get(key) === body)
            {
                refuse(key, body);
                return;
            }
            counts.refused++;
        });
    };

    /** A body's bytes gone from this heap: in the cache, or lost. @param {Body} body */
    const gone = body=>{
        body.staging?.dispose();
        body.staging = undefined;
        letGoOf(body.bytes);
        body.bytes = null;
        // Its closure may hold the very bytes that went.
        body.restore = null;
        counts.plainBytes -= body.length;
        counts.cachedBytes += body.length;
    };

    /**
     * A body the cache refused room for, or that has no cache under it: it stays here, the only
     * copy there is, till it is let go of; an offered body goes back to the one who offered it
     * instead. Not in the run's memory, which is what there is none of.
     *
     * @param {string} key @param {Body} body
     */
    const refuse = (key, body)=>{
        const { bytes, restore } = body;
        if (restore !== null && bytes !== null)
        {
            // An offer: the caller still has a use for what it handed over, so
            // it gets it back and nothing is lost.
            bodies.delete(key);
            counts.plainBytes -= body.length;
            counts.declined++;
            restore(bytes);
            return;
        }
        if (body.staging && bytes !== null)
        {
            body.bytes = bytes.slice();
            body.staging.dispose();
            body.staging = undefined;
        }
        body.name = null;
        counts.refused++;
    };

    /**
     * A body's bytes read in place inside `read`; zeros of its length where
     * the cache lost them, and the loss said. Undefined for a key not held.
     *
     * @template T
     * @param {string} key @param {Body} body @param {(bytes: Uint8Array) => T} read
     * @returns {T}
     */
    const readBody = (key, body, read)=>{
        if (body.bytes !== null)
        {
            return read(body.bytes);
        }
        let found = false;
        /** @type {T | undefined} */
        const value = body.name === null ? undefined : cache?.space.with(body.name, bytes=>{
            found = true;
            return read(bytes);
        }, { wait: true });
        if (found)
        {
            return /** @type {T} */ (value);
        }
        counts.lost++;
        counts.cachedBytes -= body.length;
        bodies.delete(key);
        divergence?.(`texels handed to the run's cache (${body.length} bytes) could not be read`
            + ' back: they read as zeros', 'loss');
        return read(new Uint8Array(body.length));
    };

    /** @param {string} key @param {Body} body */
    const replace = (key, body)=>{
        const held = bodies.get(key);
        if (held)
        {
            letGo(held);
        }
        // At the end of the map's order, a key put again too: the first is the oldest.
        bodies.delete(key);
        bodies.set(key, body);
        body.number = ++counts.put;
        counts.putBytes += body.length;
    };

    /** @param {string} key @param {Uint8Array} bytes @param {Body['restore']} restore
     * @param {ByteRange} [staging] */
    const enter = (key, bytes, restore, staging)=>{
        const body = { bytes, length: bytes.byteLength, name: null, restore, staging };
        replace(key, body);
        counts.plainBytes += body.length;
        counts.peakPlainBytes = Math.max(counts.peakPlainBytes, counts.plainBytes);
        // No names in the cache under the store: refused, as no room is.
        if (cache)
        {
            move(key, body, cache);
            return;
        }
        refuse(key, body);
    };

    return {
        /** Whether bodies go into the run's cache: without one, each stays in this heap. */
        cached: cache !== null,

        /**
         * Write straight into a local cache reservation. Across a channel, the
         * keeper may share the caller's event loop: stage in the run until the
         * asynchronous grant, or until a frame no longer needs those bytes.
         * @param {string} key @param {number} length @param {(into: Uint8Array) => void} write
         */
        fill(key, length, write){
            if (cache && !cache.fill)
            {
                const staging = new ByteRange(cache.run);
                try
                {
                    staging.reserve(length);
                }
                catch (e){
                    if (!roomDenied(e))
                    {
                        throw e;
                    }
                }
                if (staging.bytes.length === length)
                {
                    try
                    {
                        write(staging.bytes);
                    }
                    catch (e){
                        staging.dispose();
                        throw e;
                    }
                    enter(key, staging.bytes, null, staging);
                    return;
                }
            }
            const name = String(++names);
            if (cache?.fill?.(name, length, write))
            {
                replace(key, { name, bytes: null, length, restore: null });
                counts.cachedBytes += length;
                counts.moved++;
                counts.movedBytes += length;
                return;
            }
            const bytes = new Uint8Array(length);
            write(bytes);
            replace(key, { name: null, bytes, length, restore: null });
            counts.plainBytes += length;
            counts.peakPlainBytes = Math.max(counts.peakPlainBytes, counts.plainBytes);
            counts.refused++;
        },

        /**
         * Hands `bytes` over under `key`, replacing what it held: the caller
         * writes them no more.
         *
         * @param {string} key @param {Uint8Array} bytes
         */
        put(key, bytes){
            enter(key, bytes, null);
        },

        /**
         * `put` for bytes the caller keeps a use for (a level no draw needs
         * yet): taken only while the bodies waiting for their room stay under
         * the in-flight limit, and handed back to `restore` where the cache
         * gives them none, never lost. False, nothing taken, where there is no
         * cache or the limit is reached: the bytes stay the caller's own, and
         * it offers them again later.
         *
         * @param {string} key @param {Uint8Array} bytes
         * @param {(bytes: Uint8Array) => void} restore
         * @returns {boolean}
         */
        offer(key, bytes, restore){
            if (counts.inFlightBytes + bytes.byteLength > inFlightLimit)
            {
                counts.deferred++;
                return false;
            }
            counts.offered++;
            enter(key, bytes, restore);
            return true;
        },

        /**
         * `key`'s bytes read in place inside `read`, never kept past it;
         * undefined for a key not held.
         *
         * @template T
         * @param {string} key @param {(bytes: Uint8Array) => T} read
         * @returns {T | undefined}
         */
        with(key, read){
            const body = bodies.get(key);
            return body ? readBody(key, body, read) : undefined;
        },

        /**
         * `key`'s bytes back as the caller's own, the key let go of: the bytes
         * themselves where they are in plain memory, one copy out where they
         * are in the cache, whose memory is not the caller's to keep or write.
         * Null for a key not held.
         *
         * @param {string} key @returns {Uint8Array | null}
         */
        take(key){
            const body = bodies.get(key);
            if (!body)
            {
                return null;
            }
            const plain = body.staging ? null : body.bytes;
            const bytes = plain ?? readBody(key, body, read=>read.slice());
            if (bodies.get(key) === body)
            {
                letGo(body, plain !== null);
                bodies.delete(key);
            }
            counts.taken++;
            counts.takenBytes += plain === null ? body.length : 0;
            return bytes;
        },

        clear(){
            for (const body of bodies.values())
            {
                letGo(body);
            }
            bodies.clear();
        },

        /** @param {string} key */
        drop(key){
            const body = bodies.get(key);
            if (body)
            {
                letGo(body);
                bodies.delete(key);
            }
        },

        /** @param {string} key */
        has: key=>bodies.has(key),

        /** @param {string} key @returns {number} its bytes, 0 for a key not held */
        lengthOf: key=>bodies.get(key)?.length ?? 0,

        /**
         * What the store holds and has done: bodies and their bytes in plain
         * memory and in the cache; room asked for and not answered yet
         * (`asking`); those put, moved into the cache, refused
         * room, whose room was let go of because they went first (`forgone`),
         * taken back (`takenBytes` copied out of the cache) and lost.
         */
        figures: ()=>({ bodies: bodies.size, cache: cache !== null, ...counts }),
        /**
         * What is kept now, as one line; `puts ago` is how many bodies were put since the oldest
         * of those kept: many, for one that no frame to come will let go of.
         */
        line(){
            const mib = (/** @type {number} */ bytes)=>(bytes / (1 << 20)).toFixed(2);
            const [oldest] = bodies.values();
            return `${bodies.size}: ${mib(counts.plainBytes + counts.cachedBytes)} MiB of`
                + ` ${counts.put} put, ${mib(counts.putBytes)} MiB in all`
                + (oldest ? `; the oldest ${counts.put - (oldest.number ?? 0)} puts ago` : '');
        },
    };
}
