/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where a fetched block lives between the network and a guest read: a body of
 * the run's cache (`process/run-cache.js`), `blocks/<bundle>/<index>`, read
 * where it lies.
 *
 * A body is the block as a read hands it out -- decoded, a deflate block
 * inflated and a zstd one unpacked as it is fetched -- so a read copies a
 * block once, from where the keeper holds it into what the program asked for,
 * and decodes nothing. Hot, it is in the run cache's shared memory, within its
 * one budget beside every other body of the run; idle 10 s (`IDLE_MS` of
 * `process/run-cache.js`), or pushed out for room, it goes cold into the
 * origin's store (`layers/cache/store.js`), a body
 * kept for later runs (`disk: 'kept'`), and a read brings it back from there
 * at once, as it waits for nothing but the disk. The run's cache saves the
 * index naming it every few seconds and at the end (`persist`), and the next
 * run's keeper reads it back. A body the disk lost is a block fetched again,
 * never another's bytes: the keeper reads back only what an index it wrote
 * names, within the pack as long as it is.
 *
 * A run whose cache keeps nothing for the next (no store, or one another run
 * holds) keeps its blocks the same way, cold in the run's own folder where it
 * has one, and the next run fetches them again. A bundle asked to keep none
 * (`store: null`) keeps none for the next run: pushed out for room, never for
 * idling, a block goes to the run's own disk (`disk: 'run'`) and is fetched
 * again only where the run's cache has no disk.
 */

import { reserveFlags } from '@bottlify/cellar';
import { BLOCK_DIRECTORY, blockPrefixOf } from './saved.js';

/**
 * The run's cache as a bundle's blocks are kept in it: its reader; whether
 * what it keeps is the next run's (`persistent`); what writes it out with an
 * index naming it, every few seconds at most (`persist`); what is held under
 * a prefix (`under`); and why its disk refused a body for room, once it has
 * (`full`).
 *
 * @typedef {{ reader: import('@bottlify/cellar').Reader, persistent: boolean, disk?: boolean,
 *     persist: () => void, under: (prefix: string) => { bodies: number, bytes: number,
 *     hotBytes: number, placedBytes: number }, full: () => string | null }} BlocksHome
 */

/**
 * Checks what a caller asked blocks be kept in: the run's cache's store
 * (`'local'`, the default) or nothing for the next run (`null`, `false`). A
 * directory of the caller's is the run cache's (`pageFile: { root }`), not a
 * bundle's: a bundle that names one is refused, not quietly kept elsewhere.
 *
 * @param {any} spec
 * @returns {boolean}  whether blocks go to the disk
 */
export function resolveBlockStore(spec){
    if (spec === undefined || spec === 'local')
    {
        return true;
    }
    if (!spec)
    {
        return false;
    }
    throw new TypeError('bundle.store: blocks are kept in the run\'s cache, whose directory is'
        + ' `pageFile: { root }`; a bundle takes \'local\' or null');
}

/** The body the order of a run's first reads is kept in, beside the blocks. */
const ORDER = 'order';

/**
 * How many blocks the record of a run's reads holds. A start reads a few
 * hundred blocks before its first frame; a few thousand covers that with room
 * for what a run reads afterwards.
 */
const ORDER_LIMIT = 4096;

/**
 * A block kept for later runs; one kept for this run alone, never let go for
 * idling. Let go of for room with nothing kept, a start fetched its bundle
 * three times over in a cache a third its size.
 */
const KEPT = reserveFlags({ disk: 'kept' });
const THIS_RUN = reserveFlags({ disk: 'run', idle: 'stay' });

/**
 * How many blocks of a bundle stay in memory, 32 MiB of them: those used last. A level's
 * loading reads faster than the keeper lets idle bodies go, and the memory it filled meanwhile
 * (194 MiB of Doom 3's demo) stays the tab's: a wasm memory's page touched is never given back.
 */
const HOT_BLOCKS = 128;

/** A read's options, made once: a cold block is brought back for it. */
const WAIT = Object.freeze({ wait: true });

/**
 * @param {Object} options
 * @param {BlocksHome} options.cache  the run's
 * @param {boolean} options.kept  whether blocks go to the disk (`resolveBlockStore`)
 * @param {string} options.name       Names this bundle's blocks. Two bundles must
 *                                    not share one, so this is its identity.
 * @param {number} options.blockCount
 * @param {number} [options.hotBlocks]  how many stay in memory, `HOT_BLOCKS` by default
 * @returns {BlockCache}
 */
export function createBlockCache(options){
    const { cache, name, blockCount, kept, hotBlocks = HOT_BLOCKS } = options;
    const { reader: blocks } = cache;
    const flags = kept ? KEPT : THIS_RUN;
    const backed = kept && cache.persistent;
    const reason = backed ? null : kept ? 'the run\'s cache keeps nothing for the next run'
        : 'no store';
    const prefix = blockPrefixOf(name);
    /** Each block's name, made once: a read looks it up by the same string. @type {string[]} */
    const names = [];
    /** @param {number} index */
    const nameOf = index=>(names[index] ??= `${prefix}${index}`);
    const orderName = `${prefix}${ORDER}`;
    // Beside the blocks rather than among them: what is held under `prefix`
    // is the blocks a read finds.
    /** @param {number} index */
    const packedName = index=>`${prefix.slice(0, -1)}.packed/${index}`;
    // One at a time: a read on this thread holds it only inside its call.
    const passingName = `${prefix.slice(0, -1)}.passing`;

    /**
     * The order the last run first asked for its blocks in: what a filler
     * should bring in before anything else, because a start reads the same
     * things in the same order every time.
     *
     * @type {number[]}
     */
    const previous = blocks.with(orderName, body=>Array.from(
        new Uint32Array(body.slice().buffer)).filter(index=>index < blockCount), { wait: true })
        ?? [];
    /** This run's first demands, in order. @type {Set<number>} */
    const demanded = new Set();
    let dirty = false;
    let closed = false;
    /** When each block was last used, 0 for one not counted among the hot. */
    const usedAt = new Float64Array(blockCount);
    let uses = 0;
    let hot = 0;

    /**
     * Block `index` used: with too many hot, the one used longest ago goes to the disk.
     *
     * @param {number} index
     */
    const used = index=>{
        if (!cache.disk)
        {
            return;
        }
        hot += usedAt[index] === 0 ? 1 : 0;
        usedAt[index] = ++uses;
        if (hot <= hotBlocks)
        {
            return;
        }
        let oldest = index;
        for (let at = 0; at < blockCount; at++)
        {
            if (usedAt[at] !== 0 && usedAt[at] < usedAt[oldest])
            {
                oldest = at;
            }
        }
        // One being read now stays and is counted again when it is next used.
        blocks.coolNow(nameOf(oldest));
        usedAt[oldest] = 0;
        hot--;
    };

    /** The order put beside the blocks, written out with the rest. */
    const putOrder = ()=>{
        if (dirty)
        {
            // This run's order first, then whatever the last run reached that
            // this one has not yet: a run cut short must not shed what a
            // longer one learned.
            const order = new Uint32Array([...demanded,
                ...previous.filter(index=>!demanded.has(index))].slice(0, ORDER_LIMIT));
            blocks.put(orderName, new Uint8Array(order.buffer), KEPT);
            dirty = false;
        }
    };

    return {
        backed,
        reason,
        // Within the run cache's space of blocks (`BLOCK_DIRECTORY`).
        prefix: prefix.slice(BLOCK_DIRECTORY.length + 1),

        /**
         * Whether block `index` is here, a body of the run's cache in memory or
         * on the disk, which any thread reads where it lies.
         *
         * @param {number} index
         */
        has: index=>blocks.look(nameOf(index)) !== null,

        /** Whether block `index` is a body in memory now, read in place. @param {number} index */
        hot: index=>blocks.look(nameOf(index)) === 'hot',

        /**
         * A read reached block `index`'s end: cold now, to its disk, rather
         * than in memory beside the bytes the program has. Stays where it is
         * when it is read now or there is no disk: cooled, it would be gone.
         *
         * @param {number} index
         */
        readThrough(index){
            if (cache.disk)
            {
                blocks.coolNow(nameOf(index));
                hot -= usedAt[index] === 0 ? 0 : 1;
                usedAt[index] = 0;
            }
        },

        /**
         * Memory in the run's cache for bytes on their way from the device to
         * a read, let go with `passed` before the read returns; null where
         * there is none.
         *
         * @param {number} length @returns {Uint8Array | null}
         */
        passing: length=>blocks.hold(passingName, length),

        /** What `passing` gave let go. */
        passed(){
            blocks.abandon(passingName);
        },

        /**
         * Block `index` read in place inside `read`, brought back from the
         * disk first where it is cold; undefined where it is not here.
         *
         * @template T
         * @param {number} index @param {(body: Uint8Array) => T} read
         * @returns {T | undefined}
         */
        with(index, read){
            const answer = blocks.with(nameOf(index), read, WAIT);
            if (answer !== undefined)
            {
                used(index);
            }
            return answer;
        },

        /**
         * Block `index`'s room in the run's cache, filled where it lies, then
         * `commit`, or `abandon` where its bytes did not arrive whole. Null where
         * the cache has no room; asked with `URGENT` (`urgent.js`), room that must
         * be had, a refusal thrown as Cellar's `NoRoom`.
         *
         * @param {number} index @param {number} length
         * @param {{ urgent?: boolean }} [asked] @returns {Uint8Array | null}
         */
        room: (index, length, asked)=>blocks.reserve(nameOf(index), length, flags, asked),

        /**
         * Wait only while a producer holds the name. Abandoning a reservation
         * wakes the reader just as committing it does.
         *
         * @param {number} index
         */
        made: index=>blocks.madeAsync(nameOf(index), Infinity),

        /** The block written into its `room` made readable; false where it came too late. @param {number} index */
        commit(index){
            const readable = blocks.commit(nameOf(index));
            if (readable)
            {
                used(index);
            }
            return readable;
        },

        /** Its `room` let go, nothing kept. @param {number} index */
        abandon(index){
            blocks.abandon(nameOf(index));
        },

        /**
         * Memory in the run's cache for block `index` as it is stored - a
         * compressed block's packed bytes, between their arrival and their
         * decoding - let go with `release`. Null where there is none; asked
         * with `URGENT` as `room` is.
         *
         * @param {number} index @param {number} packed
         * @param {{ urgent?: boolean }} [asked]
         * @returns {Uint8Array | null}
         */
        packed: (index, packed, asked)=>blocks.hold(packedName(index), packed, asked),

        /** A block's `packed` memory let go. @param {number} index */
        release(index){
            blocks.abandon(packedName(index));
        },

        /**
         * A read wanted this block. Only the first time counts, and only the
         * order: what is recorded is the sequence a start reads in.
         *
         * @param {number} index
         */
        demanded(index){
            if (backed && demanded.size < ORDER_LIMIT && !demanded.has(index))
            {
                demanded.add(index);
                dirty = true;
            }
        },

        /** What the last run asked for, in the order it asked. */
        order: ()=>previous,

        /**
         * Called when a batch of blocks has been brought in: the order put, and
         * what is hot and not on the disk written out by the run's cache with
         * an index naming it, for the next run, every few seconds at most.
         */
        async persist(){
            if (backed && !closed)
            {
                putOrder();
                cache.persist();
            }
        },

        /** Why the disk refused a body for room, once it has: the store is full. */
        full: ()=>(backed ? cache.full() : null),

        diagnostics(){
            const held = cache.under(prefix);
            const order = blocks.look(orderName) === null ? 0 : 1;
            // In memory, the blocks' part of the run cache's segments; the
            // rest is on the disk.
            return { backed, resident: held.bodies - order, blocks: blockCount,
                hotBytes: held.hotBytes, placedBytes: held.placedBytes, bytes: held.bytes,
                ...backed && cache.full() !== null ? { full: cache.full() } : {},
                ...backed ? {} : { reason } };
        },

        /** The order put, saved by the run's cache with everything else as it closes. */
        close(){
            if (closed)
            {
                return;
            }
            closed = true;
            if (backed)
            {
                putOrder();
            }
        },
    };
}

/**
 * @typedef {Object} BlockCache
 * @property {boolean} backed  whether blocks are kept for the next run
 * @property {string | null} reason  why not, where they are not
 * @property {string} prefix  what its blocks are named under in the run cache's space of
 *     blocks (`BLOCK_DIRECTORY`)
 * @property {(index: number) => boolean} has
 * @property {(index: number) => boolean} hot
 * @property {(index: number) => void} readThrough
 * @property {(length: number) => Uint8Array | null} passing
 * @property {() => void} passed
 * @property {<T>(index: number, read: (body: Uint8Array) => T) => T | undefined} with
 * @property {(index: number, length: number, options?: { urgent?: boolean })
 *     => Uint8Array | null} room
 * @property {(index: number) => ReturnType<import('@bottlify/cellar').Reader['madeAsync']>} made
 * @property {(index: number) => boolean} commit
 * @property {(index: number) => void} abandon
 * @property {(index: number, packed: number, options?: { urgent?: boolean })
 *     => Uint8Array | null} packed
 * @property {(index: number) => void} release
 * @property {(index: number) => void} demanded
 * @property {() => number[]} order
 * @property {() => Promise<void>} persist
 * @property {() => string | null} full
 * @property {() => Record<string, any>} diagnostics
 * @property {() => void} close
 */
