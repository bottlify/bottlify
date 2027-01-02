/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * cache -- the run's one cache, as this process's layers see it: spaces of
 * names whose bodies every thread of the run reads in place.
 *
 * The cache itself is Cellar (`@bottlify/cellar`): its keeper is the run's, on
 * the thread that holds the run's stores, and each process reads through a
 * reader of its own, handed in by whoever builds the process
 * (`config.reader`). A layer asks for a space by name and keeps its keys
 * inside it, so two layers' names never meet.
 *
 * A process always has a cache: built without a reader, the layer is an
 * error that names the cause, and nothing stands in for one. A test or a tool
 * that builds a layer alone builds it over a real cache in memory
 * (`testing.fixture.js`).
 */

import { ChannelClosed, createReader, openClient, openKeeperClient, reserveFlags }
    from '@bottlify/cellar';
import { cacheWrites, dropCommitted, largeRooms } from './writes.js';
import { createScratches, heldLine } from './scratch.js';
import { NamesHeld } from '../../system/names-held.js';

/** @typedef {import('./scratch.js').Scratch} Scratch */
/** @typedef {import('./scratch.js').Held} Held */

/**
 * One layer's names in the cache. A whole name has one writer on a reader until
 * commit, abandonment or release. A competing put, fill or room returns false,
 * a competing hold null. Process-private holds have separate whole names.
 *
 * @typedef {import('./writes.js').CacheRoom} CacheRoom
 * @typedef {Object} CacheSpace
 * @property {(key: string, length: number) => CacheRoom | null | false} [room]
 *     A remote writer's reservation until done. Null if full, false if already out.
 * @property {(key: string) => 'hot' | 'cold' | null} look  where the body is, unread
 * @property {<T>(key: string, read: (body: Uint8Array) => T, options?: { wait?: boolean })
 *     => T | undefined} with  the body on loan until `read` returns or its promise settles;
 *     undefined on a miss
 * @property {(key: string, timeoutMs: number) => boolean} [waitFor]  blocks until the key has a
 *     body some thread commits (Cellar's `reader.waitFor`): false where the time ran out. On a
 *     thread that may not block it throws `CannotWait`
 * @property {(key: string, timeoutMs: number) => Promise<boolean>} [waitForAsync]  the same on
 *     the event loop, for a thread whose own event loop commits the body
 * @property {(key: string, bytes: Uint8Array, options?: { urgent?: boolean }) => boolean} put
 *     a copy kept: false where there was no room; `urgent`: room that must be had (Cellar's
 *     urgent room), a refusal thrown as `NoRoom` saying why
 * @property {(key: string, length: number, write: (into: Uint8Array) => void) => boolean} fill
 *     a body of `length` bytes kept as `write` lays them into the room it is given, read by
 *     no one until it returns: false where there was no room
 * @property {(key: string) => void} drop
 * @property {(prefix: string) => void} dropPrefix  committed bodies under `prefix`,
 *     whoever put it; one read now goes when its last reader leaves
 * @property {(key: string, length: number, options?: { urgent?: boolean, zero?: boolean })
 *     => { bytes: Uint8Array, release: () => void, memory?: { buffer: ArrayBufferLike } }
 *     | null} hold  memory of `length` bytes
 *     this thread writes and reads in place for as long as it holds it, counted in the run's
 *     budget under the space; null where there is no room; `urgent`: room that must be had
 *     (Cellar's urgent room), a refusal thrown as `NoRoom` saying why
 */

/**
 * What a thread is handed to read the run's cache through a reader of its
 * own (`join`): the keeper's one memory and the root of its index, which hold
 * every body placed before and after.
 *
 * @typedef {{ shared: import('@bottlify/cellar').SharedIndex, pageFile?: boolean }} Joined
 * `pageFile`: whether the run has one (`RunCache.pageFile`)
 */

/** Joins a thread to the run's cache: what it makes its reader over. @typedef {() => Joined | null} Join */

/**
 * Names of the run's cache an owner on this thread holds alone (`ownedSpace`),
 * or null where the run serves none.
 *
 * @typedef {(name: string) => ReturnType<typeof ownedSpace> | null} Owner
 */

/** @typedef {import('@bottlify/cellar').Reader} Reader */

/**
 * A channel one owner on a worker calls the run's keeper through, and the
 * prefix of the names it holds alone (`channelSpace`), or null where the run
 * has no cache to serve.
 *
 * @typedef {(name: string) => { channel: Uint8Array, prefix: string } | null} Serve
 */

/**
 * What an owner's bodies ask for (`channelSpace`): texels a GPU was given,
 * which nothing can make again while the run lasts and the next run cannot use.
 */
const OWNED = reserveFlags({ onlyCopy: true, disk: 'run' });

/** Whole names in each of a space's two generations: more than a program asks for in turns. */
const NAMES_KEPT = 256;

/**
 * The names `name/...` of the run's cache as a space, read through `reader`.
 * Whoever holds the run's reader outside a layer (the bundle's mount) takes
 * its space here, as the layer hands its own.
 *
 * @param {Reader | null | undefined} reader  the run's, which every process has: a space
 *     without one is an error
 * @param {string} name
 * @param {{ onlyCopy?: boolean, disk?: 'kept' | 'run' | 'never', idle?: 'go' | 'stay' }} [options]
 *     `onlyCopy`: bodies that cannot be made again, which never go away; `disk`:
 *     where a body may go on the disk (Cellar's `DiskPolicy`), never by default:
 *     a body the run's cache can make again is not worth a write; `idle`: `stay`
 *     for bodies read again only long after they were written (a translator's
 *     functions, at a relink), which leave only when their room is wanted
 * @returns {CacheSpace}
 */
export function cacheSpace(reader, name, { onlyCopy = false, disk = 'never', idle = 'go' } = {}){
    if (!reader)
    {
        throw new Error(`cache: the space ${name} has no reader - a process always reads the`
            + ' run\'s cache');
    }
    /** What every put of the space asks for, as the word Cellar reads. */
    const writes = cacheWrites(reader, reserveFlags({ onlyCopy, disk, idle }));
    /**
     * Each key's whole name, joined once while it is asked again and again: a hit makes
     * nothing. Two generations, as most names are read once and never again: a name met goes
     * to the younger, and what the older holds is forgotten as the younger fills.
     *
     * @type {Map<string, string>}
     */
    let younger = new Map();
    /** @type {Map<string, string>} */
    let older = new Map();
    /** @param {string} key */
    const joined = key=>{
        const whole = older.get(key) ?? `${name}/${key}`;
        if (younger.size >= NAMES_KEPT)
        {
            const forgotten = older;
            older = younger;
            forgotten.clear();
            younger = forgotten;
        }
        younger.set(key, whole);
        return whole;
    };
    /** @param {string} key */
    const named = key=>younger.get(key) ?? joined(key);
    return {
        look: key=>reader.look(named(key)),
        with: (key, read, options)=>reader.with(named(key), read, options),
        waitFor: (key, timeoutMs)=>reader.waitFor(named(key), timeoutMs),
        waitForAsync: (key, timeoutMs)=>reader.waitForAsync(named(key), timeoutMs),
        put: (key, bytes, options)=>writes.put(named(key), bytes, options),
        fill: (key, length, write)=>writes.write(named(key), length, write) === true,
        room: (key, length)=>writes.room(named(key), length),
        drop: key=>reader.drop(named(key)),
        dropPrefix: prefix=>dropCommitted(reader, `${name}/${prefix}`),
        hold: (key, length, options)=>writes.hold(`${name}/${key}`, length, options),
    };
}

/**
 * A reader of bodies already in the run's memory. Its parent handles a
 * request for a cold body, never this reader.
 * @param {Joined} joined
 */
export function joinedReader(joined){
    return createReader({
        shared: joined.shared,
        keeper: {
            ownThread: false,
            reserve: ()=>false,
            raise: ()=>false,
            raiseLater: ()=>{},
            drop: ()=>{},
        },
    });
}

/**
 * The names `name/...` of the run's cache, read from a thread that only reads
 * them (an executor's): a reader over what `join` handed it, which asks the
 * keeper nothing. A cold body or a name past what it was told is a miss, and
 * `put` keeps nothing: what such a thread wants kept, it asks of whoever
 * joined it.
 *
 * @param {Joined} joined @param {string} name
 * @returns {{ space: CacheSpace }}
 */
export function joinedSpace(joined, name){
    const reader = joinedReader(joined);
    const space = cacheSpace(reader, name);
    return {
        space: { ...space, room: undefined, put: ()=>false, fill: ()=>false, drop: ()=>{},
            dropPrefix: ()=>{}, hold: ()=>null },
    };
}

/**
 * What an owner left behind it in the run's cache: bodies under its names
 * past what it said it held when it went (`release`), or all it held where it
 * went without saying (its channel closed with its names still out).
 *
 * @typedef {{ prefix: string, bodies: number, bytes: number, held: number,
 *     why: 'unknown' | 'unreleased' }} OwnerTail
 */

/**
 * Names of the run's cache that one owner holds alone, read and written from
 * a worker of the thread that holds the keeper (the graphics worker), its
 * keeper calls across its channel (Cellar's remote keeper, `RunCache.serve`): `name/<n>/...`, the
 * number the run's, so two owners of one kind (two roots' texels) never
 * share a name. Room is asked for ahead and not waited on (`ask` answers when it is
 * granted, `put` then writes the body in place and makes it readable), and a
 * cold body is brought back by a call the worker waits on. One channel is one
 * owner's. `close` lets go of every name the
 * owner held, saying how many it held, so that the keeper's side counts what
 * it finds past them as a tail (`OwnerTail`).
 *
 * Memory the owner writes and reads in place for as long as it holds it
 * (`space.hold`: a played device's resource bytes, its scratches) is room the
 * worker waits for, as for a cold body: the keeper's thread answers it on its
 * event loop, so the wait ends as long as that thread never waits on the
 * worker for one. A page may not wait at all; a thread that may waits on a
 * graphics worker only for a Direct3D 8 or 9 lend being read, which goes into
 * the played memory alone and asks the keeper nothing (`remote/replay.js`
 * `createPlayer`). The keeper never takes it back, cools it or
 * moves it; `release` lets go of it without a word across the channel (its
 * room the keeper's at its next sweep), and the owner's going takes back what
 * it still held (Cellar's `release`), counted in what it says it held, so it
 * is no tail.
 *
 * @param {Joined} joined
 * @param {{ channel: Uint8Array, prefix: string }} served  the owner's channel and
 *     the prefix of its names, as the keeper's side served them (`RunCache.serve`)
 * @param {{ pages?: import('@bottlify/cellar').Pages, identity?:
 *     import('@bottlify/cellar').Identity }} [run]  the run's memory as this thread joined it:
 *     `pages`, whose programs' frames are asked for room that must be had; `identity`, by which
 *     its end of the channel is taken over, and closed, once it is said gone
 */
export function channelSpace(joined, { channel, prefix }, { pages, identity } = {}){
    const carrier = openClient(channel, identity === undefined ? {} : { identity });
    const client = openKeeperClient(carrier);
    /**
     * Room the keeper granted, by whole name, for the next reserve of it: the
     * place's words (Cellar's `PLACE_WORDS`).
     *
     * @type {Map<string, Int32Array>}
     */
    const granted = new Map();
    /** Room asked for and not answered yet, a reservation the keeper may be holding. */
    let asking = 0;
    let closed = false;
    const reader = createReader({
        shared: joined.shared,
        keeper: { ...client.keeper,
            reserve: (whole, length, flags, place)=>{
                const given = granted.get(whole);
                if (given === undefined)
                {
                    return client.keeper.reserve(whole, length, flags, place);
                }
                granted.delete(whole);
                place.set(given);
                return true;
            } },
        pages,
    });
    const writes = cacheWrites(reader, OWNED);
    const { space, held, holds, releaseHolds } = ownerNames(reader, prefix, ()=>!closed);
    return {
        space,
        /** This owner's names' prefix in the run's cache. */
        prefix,
        /** The run's page file through this channel (`RunCache.pageFile`), null where it has none. */
        pageFile: joined.pageFile ? client.pageFile : null,
        /**
         * Names of the run's that are no owner's, read and written through this channel: what
         * any of its threads makes for the others, or for the next run (`disk: 'kept'`).
         *
         * @param {string} name @param {Parameters<typeof cacheSpace>[2]} [options]
         */
        named: (name, options)=>cacheSpace(reader, name, options),
        /**
         * A body of those names kept with no wait for the keeper, whose thread may answer nothing
         * any more as the run ends: false where there was no room, rejected where it went.
         *
         * @param {string} name @param {string} key @param {Uint8Array} bytes
         * @param {Parameters<typeof cacheSpace>[2]} [options]
         */
        async putLater(name, key, bytes, options){
            const whole = `${name}/${key}`;
            // cold: once a run or so.
            const place = await client.reserveLater(whole, bytes.length, reserveFlags(options));
            if (place === null)
            {
                return false;
            }
            granted.set(whole, place);
            return cacheSpace(reader, name, options).put(key, bytes);
        },
        /** The bodies this owner holds, as it counts them. */
        held: ()=>held.size,
        /** Its calls the keeper's thread was a second and more to answer (Cellar's). */
        slowCalls: ()=>client.pageCalls(),
        /** The memory it holds (`space.hold`), as it counts it. */
        holding: ()=>holdingOf(holds),
        /**
         * Room for `key`'s body of `length` bytes, asked for without waiting:
         * true once it is granted (a reserve then takes it at once), false where
         * the keeper had none.
         *
         * @param {string} key @param {number} length @returns {Promise<boolean>}
         */
        ask: async(key, length)=>{
            const whole = `${prefix}${key}`;
            asking++;
            const place = await client.reserveLater(whole, length, OWNED)
                .finally(()=>{
                    asking--;
                });
            if (place === null)
            {
                return false;
            }
            granted.set(whole, place);
            return true;
        },
        /** @param {string} key @param {Uint8Array} bytes */
        put: (key, bytes)=>space.put(key, bytes),
        /**
         * Room granted for `key` (`ask`) let go of unwritten, where what it was
         * asked for went before it came: taken as a reserve takes it and
         * abandoned, so the keeper has it back at its next sweep rather than
         * at the owner's end, and nothing is written into it to be dropped.
         *
         * @param {string} key @param {number} length
         */
        forgo: (key, length)=>{
            const whole = `${prefix}${key}`;
            if (granted.has(whole))
            {
                const room = writes.room(whole, length);
                if (room)
                {
                    room.done(false);
                }
            }
        },
        /**
         * The owner goes: every name it held let go of (`released`).
         *
         * @returns {Promise<{ bodies: number, bytes: number, waiting: number } | null>}
         */
        close: async()=>{
            if (closed)
            {
                return null;
            }
            closed = true;
            // A reservation granted and not written is the owner's too, and
            // so is the memory it holds, which the keeper's release takes back:
            // let go of after the calls sent before (a channel answers in
            // order), the channel closed once it has answered. Null where the
            // channel was gone first.
            try
            {
                return await client.releaseLater(prefix,
                    held.size + holds.size + granted.size + asking);
            }
            catch (e){
                if (e instanceof ChannelClosed)
                {
                    return null;
                }
                throw e;
            }
            finally
            {
                releaseHolds();
                carrier.close();
            }
        },
    };
}

/**
 * Names of the run's cache an owner was given (`Own`): the prefix the keeper
 * numbered, and how it lets go of them when it goes, saying how many bodies
 * and holds it held (what the keeper finds past them is a tail); what the
 * keeper found, or null where it could not be asked.
 *
 * @typedef {{ prefix: string,
 *     release: (held: number) => { bodies: number, bytes: number, waiting: number } | null }} Owned
 */

/**
 * Names of the run's cache for one owner on this thread, numbered by the
 * keeper (`RunCache.own`, or across a process's link), or null where the run
 * serves none.
 *
 * @typedef {(name: string) => Owned | null} Own
 */

/**
 * Names of the run's cache one owner on this thread holds alone (an
 * in-thread graphics root's texels, a process's scratches), as
 * `channelSpace`'s are a worker's: the same prefix, numbered by the keeper,
 * so no two owners of the run share a name, and the same release when it
 * goes. Its bodies are read and written through this thread's own reader,
 * which reaches the keeper itself, plainly on the keeper's thread or across
 * a process's link: room is taken when a body is put, so nothing is asked
 * ahead (`ask` grants at once, `forgo` has nothing to let go of), and only
 * the release is the owner's own call (`Owned.release`). Memory it holds
 * (`space.hold`) is held through that reader too, under the same contract as
 * a worker's.
 *
 * @param {Reader} reader @param {Owned} owned
 */
export function ownedSpace(reader, { prefix, release }){
    let closed = false;
    const { space, held, holds, releaseHolds } = ownerNames(reader, prefix, ()=>!closed);
    return {
        space,
        prefix,
        held: ()=>held.size,
        holding: ()=>holdingOf(holds),
        /**
         * Granted at once while the owner is out: `put` takes the room.
         *
         * @type {(key: string, length: number) => Promise<boolean>}
         */
        ask: async()=>!closed,
        /** @param {string} key @param {Uint8Array} bytes */
        put: (key, bytes)=>!closed && space.put(key, bytes),
        /** @type {CacheSpace['fill']} */
        fill: (key, length, write)=>!closed && space.fill(key, length, write),
        /** @type {(key: string, length: number) => void} */
        forgo: ()=>{},
        /** @returns {Promise<{ bodies: number, bytes: number, waiting: number } | null>} */
        close: async()=>{
            if (closed)
            {
                return null;
            }
            closed = true;
            try
            {
                return release(held.size + holds.size);
            }
            finally
            {
                releaseHolds();
            }
        },
    };
}

/**
 * An owner's names over `reader`, with the keys it put and has not let go of
 * counted, as its release says them. Bodies an owner hands over are the only
 * copy of them for this run: to the disk when idle, never away, and nothing
 * the next run reads. Memory it holds (`hold`) is its own as well, counted
 * apart (`holds`) and let go of with it: the keeper's release takes it back.
 *
 * @param {Reader} reader @param {string} prefix @param {() => boolean} out  whether the
 *     owner has not gone yet: a hold after it went is refused
 * @returns {{ space: CacheSpace, held: Set<string>, holds: NamesHeld<{ length: number }>,
 *     releaseHolds: () => void }}
 */
function ownerNames(reader, prefix, out){
    const names = cacheSpace(reader, prefix.slice(0, -1), { onlyCopy: true, disk: 'run' });
    /** @type {Set<string>} */
    const held = new Set();
    /** @type {NamesHeld<{ length: number, release: () => void }>} */
    const holds = new NamesHeld();
    return {
        held,
        holds,
        releaseHolds(){
            // A standalone owner has no keeper release. On a run's reader
            // the names still need freeing after the keeper took the bytes back.
            holds.forEach(hold=>hold.release());
            holds.clear();
        },
        space: {
            look: names.look,
            with: names.with,
            dropPrefix: names.dropPrefix,
            hold: (key, length, options)=>{
                const got = out() ? names.hold(key, length, options) : null;
                if (got === null)
                {
                    return null;
                }
                const { bytes, release, memory } = got;
                const mine = { length, release };
                holds.set(key, mine);
                // Of the hold its release alone is kept: its view may be made anew (`scratch.js`).
                return { bytes, memory, release: ()=>{
                    if (holds.get(key) === mine && out())
                    {
                        holds.delete(key);
                        release();
                    }
                } };
            },
            put: (key, bytes)=>{
                const kept = names.put(key, bytes);
                if (kept)
                {
                    held.add(key);
                }
                return kept;
            },
            fill: (key, length, write)=>{
                const kept = names.fill(key, length, write);
                if (kept)
                {
                    held.add(key);
                }
                return kept;
            },
            drop: key=>{
                held.delete(key);
                names.drop(key);
            },
        },
    };
}

/**
 * The memory an owner holds, as it counts it: how many holds, and their bytes.
 *
 * @param {NamesHeld<{ length: number }>} holds
 */
function holdingOf(holds){
    let bytes = 0;
    holds.forEach(({ length })=>{
        bytes += length;
    });
    return { holds: holds.size, bytes };
}

// Standalone modules may share one reader. A leading zero separates their
// names from the keeper's positive, unpadded owner numbers on that reader.
let standaloneOwners = 0;

/** The cache layer's module for one graph; see `bringLayers`. */
export function createCacheModule(){
    /** @type {Reader | null} */
    let reader = null;
    let made = false;
    /**
     * The scratches of this process's layers (`scratch.js`): held in the run's
     * cache under names of the process's own (`scratch/<n>/...`).
     *
     * @type {ReturnType<typeof createScratches> | null}
     */
    let scratches = null;
    /** The names they are held under, let go of with the process. @type {ReturnType<typeof ownedSpace> | null} */
    let scratchOwner = null;

    return {
        name: 'cache',
        version: '0.1.0',
        requires: /** @type {readonly string[]} */ (['log']),

        /**
         * @param {{ reader?: Reader | null, join?: Join | null,
         *     serve?: Serve | null, own?: Own | null,
         *     room?: ((bytes: number) => boolean) | null,
         *     pageFile?: import('@bottlify/cellar').PageFile | null,
         *     bring?: ((space: string, name: string) => string | Promise<void> | null) | null,
         *     need?: ((space: string, names: string[]) => (() => void) | null) | null,
         *     bringNow?: ((space: string, name: string) => boolean) | null } | null} config
         *     `join`: how another thread of this process (an executor) is joined to
         *     the run's cache, to read it in place too; `serve`: a channel a worker
         *     that writes the cache calls the keeper through (`channelSpace`);
         *     `own`: names an owner on this thread holds alone (`owner`, and the
         *     process's scratches), numbered by the keeper. A reader with no `own`
         *     (a test's cache) uses local owner numbers and releases by prefix;
         *     `room`: room made in the run's account for `bytes` more, its cold
         *     bodies let go for it (`RunCache.room`, or its keeper's across a link);
         *     `pageFile`: where a space's cold frames go and come back from, the run's
         *     keeper's over the guest memory (`RunCache.pageFile`); none, no frame goes out;
         *     `bring`: a body a thread found no longer in the run's cache made again as it
         *     was first made (a bundle's block fetched again), not waited for: why it
         *     cannot be, where it was asked for before and refused, else a promise settled
         *     once it is here or refused;
         *     `need`: bodies that stay, in memory or on the disk, until what it answers is
         *     called, where only this thread's event loop makes them again;
         *     `bringNow`: the same as `bring`, waited for on this thread where another makes
         *     it, what the thread is asked answered meanwhile: false where only this thread's
         *     event loop makes it, and nothing was asked
         * @returns {Promise<{ space: (name: string, options?: { onlyCopy?: boolean,
         *     disk?: 'kept' | 'run' | 'never', idle?: 'go' | 'stay' }) => CacheSpace,
         *     join: Join,
         *     serve: Serve,
         *     owner: Owner,
         *     scratch: (name: string) => Scratch,
         *     hold: (name: string, length: number, whole?: boolean, least?: number) => Held,
         *     room: ((bytes: number) => boolean) | null,
         *     pageFile: import('@bottlify/cellar').PageFile | null,
         *     bring: (space: string, name: string) => string | Promise<void> | null,
         *     need: (space: string, names: string[]) => (() => void) | null,
         *     bringNow: (space: string, name: string) => boolean }>}
         *     `scratch`: memory a layer keeps between calls, held in the run's cache
         *     (`scratch.js`); `hold`: memory of one length an object keeps for its
         *     life, likewise
         */
        async create(config){
            const given = config?.reader ?? null;
            if (given === null)
            {
                throw new Error('cache: built without a reader - a process always reads the'
                    + ' run\'s cache; a test or a tool builds it over one in memory (testCache)');
            }
            reader = given;
            made = true;
            /** @type {Own} */
            const own = config?.own ?? (name=>{
                const prefix = `${name}/0${++standaloneOwners}/`;
                return { prefix, release: ()=>{
                    dropCommitted(given, prefix);
                    return null;
                } };
            });
            /** @param {string} name */
            const owner = name=>{
                const owned = own(name);
                return owned ? ownedSpace(given, owned) : null;
            };
            scratchOwner = owner('scratch');
            const hold = scratchOwner?.space.hold;
            const rooms = createScratches(hold ?? null);
            scratches = rooms;
            const join = config?.join ?? null;
            const serve = config?.serve ?? null;
            return {
                /** @param {string} name @param {{ onlyCopy?: boolean,
                 *     disk?: 'kept' | 'run' | 'never', idle?: 'go' | 'stay' }} [options] */
                space(name, options){
                    // Published bodies are shared. A mutable hold belongs to
                    // this process, even when two processes on one reader
                    // choose the same key. Scratch keys end in a number.
                    const space = cacheSpace(given, name, options);
                    space.hold = (key, length, asked)=>
                        hold?.(`${name.length}/${name}/${key}/held`, length, asked) ?? null;
                    return space;
                },
                join: ()=>join?.() ?? null,
                serve: name=>serve?.(name) ?? null,
                owner,
                /** @param {string} name */
                scratch: name=>rooms.scratch(name),
                /** @param {string} name @param {number} length @param {boolean} [whole]
                 * @param {number} [least] */
                hold: (name, length, whole, least)=>rooms.hold(name, length, whole, least),
                room: config?.room ?? null,
                pageFile: config?.pageFile ?? null,
                bring: (space, name)=>config?.bring?.(space, name) ?? null,
                need: (space, names)=>config?.need?.(space, names) ?? null,
                bringNow: (space, name)=>config?.bringNow?.(space, name) === true,
            };
        },

        diagnostics(){
            return {
                name: 'cache',
                version: '0.1.0',
                status: /** @type {'created' | 'ready'} */ (made && reader !== null ? 'ready' : 'created'),
                metrics: {
                    // The bodies are the run's, held by its keeper and counted
                    // there; this process holds none of its own.
                    bytesHeld: {},
                    reader: reader?.figures() ?? 'not built',
                    // What the layers keep between calls and for an object's life,
                    // held in the run's cache; the rooms it refused counted.
                    scratch: scratches?.figures() ?? 'not built',
                    // The same by name on one line, which a report keeps where it drops
                    // a deeper structure.
                    heldByName: heldLine([scratches?.figures().byName ?? {}]),
                    // Rooms over 1 MiB asked in one piece on this thread, all its processes'.
                    largeRooms: largeRooms(),
                },
                issues: [],
            };
        },

        async dispose(){
            // A scratch its layer did not let go of is the process's: it goes
            // with it, its room the cache's again.
            scratches?.releaseAll();
            await scratchOwner?.close();
            scratchOwner = null;
            reader = null;
        },
    };
}

/** One graph's worth, for the boundary check and for a test that builds this layer alone. */
export const cacheModule = createCacheModule();
