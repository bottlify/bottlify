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
 * `process/run-cache.js`), pushed out for room or past what the blocks may
 * hold in memory (`BLOCKS_HOT` there), it goes cold into the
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
 * (`store: null`) keeps none for the next run: idle or pushed out, a block goes
 * to the run's own disk (`disk: 'run'`). Where the run's cache has no disk it
 * leaves for room alone, never for idling, and is fetched again.
 */

import { reserveFlags } from '@bottlify/cellar';
import { createAgain } from './again.js';
import { BLOCK_DIRECTORY, blockPrefixOf } from './saved.js';
import { readWaited } from '../../../../system/waited.js';

/**
 * The run's cache as a bundle's blocks are kept in it: its reader; whether
 * what it keeps is the next run's (`persistent`); what writes it out with an
 * index naming it, every few seconds at most (`persist`); what is held under
 * a prefix (`under`); why its disk refused a body for room, once it has
 * (`full`); and a body that stays, in memory or on the disk (`need`).
 *
 * @typedef {{ reader: import('@bottlify/cellar').Reader, persistent: boolean, disk?: boolean,
 *     persist: () => void, under: (prefix: string) => { bodies: number, bytes: number,
 *     hotBytes: number, placedBytes: number }, full: () => string | null,
 *     need: (name: string) => void, needNoMore: (name: string) => void,
 *     join: () => { shared: { memory: any } } }} BlocksHome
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

/** A block kept for later runs, and one kept for this run alone. */
const KEPT = reserveFlags({ disk: 'kept' });
const THIS_RUN = reserveFlags({ disk: 'run' });
/** With no disk one let go for idling is fetched again: it leaves for room alone. */
const IN_MEMORY = reserveFlags({ disk: 'run', idle: 'stay' });

/**
 * @param {Object} options
 * @param {BlocksHome} options.cache  the run's
 * @param {boolean} options.kept  whether blocks go to the disk (`resolveBlockStore`)
 * @param {string} options.name       Names this bundle's blocks. Two bundles must
 *                                    not share one, so this is its identity.
 * @param {number} options.blockCount
 * @returns {BlockCache}
 */
export function createBlockCache(options){
    const { cache, name, blockCount, kept } = options;
    const { reader: blocks } = cache;
    const flags = kept ? KEPT : cache.disk ? THIS_RUN : IN_MEMORY;
    const backed = kept && cache.persistent;
    const reason = backed ? null : kept ? 'the run\'s cache keeps nothing for the next run'
        : 'no store';
    const prefix = blockPrefixOf(name);
    /** Each block's name, made once: a read looks it up by the same string. @type {string[]} */
    const names = [];
    /** @param {number} index */
    const nameOf = index=>(names[index] ??= `${prefix}${index}`);
    const orderName = `${prefix}${ORDER}`;
    const again = createAgain(blockCount);
    // Beside the blocks rather than among them: what is held under `prefix`
    // is the blocks a read finds.
    /** @param {number} index */
    const packedName = index=>`${prefix.slice(0, -1)}.packed/${index}`;
    const deskName = `unpacker/${prefix.slice(BLOCK_DIRECTORY.length + 1, -1)}`;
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
    // A cold start can persist thousands of batches. Append each first demand
    // once, reusing the tail for blocks remembered from the previous run.
    const writeOrder = backed ? new Uint32Array(ORDER_LIMIT) : new Uint32Array(0);
    let dirty = false;
    let closed = false;
    /**
     * A block a read goes on to from another, noted for `again`: once a block, 256 KiB of it.
     *
     * @template T
     * @param {number} index @param {string} held @param {(body: Uint8Array) => T} read
     * @returns {T | undefined}
     */
    const first = (index, held, read)=>{
        const cold = blocks.look(held) === 'cold';
        // cold: once a block.
        return readWaited(blocks, held, body=>{
            again.read(index, body.length, cold);
            return read(body);
        });
    };
    /** The order put beside the blocks, written out with the rest. */
    const putOrder = ()=>{
        if (dirty)
        {
            // This run's order first, then whatever the last run reached that
            // this one has not yet: a run cut short must not shed what a
            // longer one learned.
            let count = demanded.size;
            for (const index of previous)
            {
                if (count === ORDER_LIMIT)
                {
                    break;
                }
                if (!demanded.has(index))
                {
                    writeOrder[count++] = index;
                }
            }
            blocks.put(orderName, new Uint8Array(writeOrder.buffer, 0,
                count * Uint32Array.BYTES_PER_ELEMENT), KEPT);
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
                again.ended();
                blocks.coolNow(nameOf(index));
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
            const held = nameOf(index);
            if (again.goesOn(index))
            {
                return readWaited(blocks, held, read);
            }
            return first(index, held, read);
        },
        /** What came back from the disk again (`again.js`). */
        again: ()=>again.figures(),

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

        /** The block written into its `room` made readable; false where it came too late. @param {number} index */
        commit: index=>blocks.commit(nameOf(index)),

        /**
         * Block `index` kept in memory, in place, till `unpin`: false where it is not here.
         *
         * @param {number} index
         */
        pin: index=>blocks.keep(nameOf(index)),
        /** @param {number} index */
        unpin: index=>void blocks.unkeep(nameOf(index)),

        /**
         * `length` zeroed bytes of the run's memory for what a thread of the bundle's shares
         * with this one, till `deskOver`: where they lie.
         *
         * @param {number} length
         */
        desk(length){
            const room = /** @type {Uint8Array} */ (blocks.hold(deskName, length,
                { urgent: true }));
            return room.fill(0).byteOffset;
        },
        deskOver(){
            blocks.abandon(deskName);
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
                writeOrder[demanded.size] = index;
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
 * @property {() => Record<string, number>} again
 * @property {(index: number, length: number, options?: { urgent?: boolean })
 *     => Uint8Array | null} room
 * @property {(index: number) => boolean} commit
 * @property {(index: number) => boolean} pin
 * @property {(index: number) => void} unpin
 * @property {(length: number) => number} desk
 * @property {() => void} deskOver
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
