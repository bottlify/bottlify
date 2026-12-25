/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A bundle, as the read-only source of the overlay.
 *
 * Two constraints shape all of it.
 *
 * A guest read is synchronous: when a program calls `ReadFile` the engine is
 * mid-instruction and wants bytes now, so `read` cannot return a promise. It
 * therefore serves only blocks that are already here, and reports the ones that
 * are not by throwing a miss that names them. The caller above fetches those and
 * calls again. That is the whole trick by which an asynchronous fetch lives
 * above a synchronous read -- the alternative, parking the guest thread on every
 * read of every cached block, is a different engine.
 *
 * Nothing is decoded here. A block is kept decoded (`cache.js`) by whoever
 * fetched it, where waiting is allowed -- the platform's inflate answers with a
 * promise -- and a block decoded once is read in place by every read after.
 */

import { createRecent } from '../../../../system/recent.js';
import { ErrorCode, fsError } from '../errors.js';
import { foldName } from '../paths.js';
import { BLOCK_DIRECTORY } from './saved.js';

/**
 * The code on the error `read` throws when it cannot be served.
 *
 * Deliberately not one of `ErrorCode`: it is not a failure of the operation but
 * a request for bytes, and a caller that treats it as one has a bug rather than
 * an error to report to the guest.
 */
export const BLOCK_MISS = 'BLOCK_MISS';

/**
 * @typedef {Object} MissingBlock
 * @property {number} index    Position in the container's block array.
 * @property {number} offset   Where its stored bytes start in the container.
 * @property {number} packed   How many stored bytes to fetch.
 */

/**
 * Thrown by `read`; `blocks` are exactly the ones that were not resident, in
 * ascending order, so one round trip satisfies the retry.
 *
 * @typedef {Error & { code: string, blocks: MissingBlock[] }} BlockMissError
 */

/**
 * Where a bundle's blocks are kept decoded (`cache.js`).
 * @typedef {Object} KeptBlocks
 * @property {<T>(index: number, read: (body: Uint8Array) => T) => T | undefined} with
 *     the block read in place inside `read`, back from the disk first; undefined if not here
 * @property {string} [prefix]  its blocks' names in the cache's space of blocks
 * @property {(index: number) => boolean} [has]  whether a block is such a body
 * @property {(index: number) => void} [readThrough]  a read reached the block's end:
 *     the program has its bytes, so nothing keeps the block in memory for it
 */

/**
 * Bytes `from`..`to` of block `index` read from the device the bundle lies on
 * into the destination at `at`. False where the block is
 * not read so (one hot in the cache, one stored compressed).
 *
 * @typedef {(index: number, from: number, to: number,
 *     put: import('../memory-store.js').Put, at: number) => boolean} DeviceRead
 */

/** What `stat` tells of any directory. */
const DIRECTORY = Object.freeze({ directory: true, size: 0 });
/** The path separator, named so it is not confused with an escape. */
const SEPARATOR = String.fromCharCode(92);

/**
 * @param {Object} options
 * @param {import('./format.js').Bundle} options.bundle
 * @param {KeptBlocks} options.blocks  Its blocks, decoded, as they are here.
 * @param {string | null} [options.prefix]
 *        A directory the whole bundle appears under, without separators at
 *        either end. A game belongs in a directory of its own rather than at
 *        the root of the volume: a program works out where its data lives from
 *        where it is itself, and a bundle mounted at the root makes every
 *        answer to that question -- right or wrong -- happen to work. `null`:
 *        nowhere, only what `relocate` places appears (a layer, which has no
 *        program directory), and `unplaced` counts the files left out.
 * @param {Record<string, string>} [options.relocate]
 *        Directories of the bundle that appear somewhere other than under
 *        `prefix`, by their path in the bundle: what a bottle carries for
 *        `C:\WINDOWS\system32` lies in the bundle beside its registry, and is
 *        found where Windows keeps it. No separators at either end of either.
 * @param {DeviceRead} [options.device]
 *        A bundle on this device: what is not hot in the cache is read where
 *        it lies there, as Windows reads a file, rather than kept on the way.
 * @param {boolean} [options.atOnce]
 *        Whether a call that cannot park may have a missing block (`FilePlace`).
 * @param {(index: number) => void} [options.reached]
 *        Told a kept block as the program's reads come to it, once while they stay in it.
 * @param {{ bytes: number }} [options.taken]  Counts the bytes its reads took of kept blocks.
 * @returns {import('../memory-store.js').SourceStore & { unplaced: number,
 *     readInto: NonNullable<import('../memory-store.js').SourceStore['readInto']> }}
 */
export function createBundleSource({
    bundle, blocks, prefix = '', relocate = {}, device, atOnce = false, reached = ()=>{},
    taken = { bytes: 0 },
})
{
    /** @type {import('../memory-store.js').StoredEntry[]} */
    const entries = [];
    /** @type {Map<string, import('./format.js').BundleFile>} */
    const byPath = new Map();

    const under = prefix === '' || prefix === null ? '' : prefix + SEPARATOR;
    const moved = Object.entries(relocate).map(([from, to])=>({ from: foldName(from), to }));
    /** @param {string} path @returns {string | null} */
    const outward = path=>{
        const folded = foldName(path);
        for (const { from, to } of moved)
        {
            if (folded === from)
            {
                return to;
            }
            if (folded.startsWith(from + SEPARATOR))
            {
                // An empty `to` is the volume's root, which takes no separator.
                return to === '' ? path.slice(from.length + 1) : `${to}${path.slice(from.length)}`;
            }
        }
        return prefix === null ? null : `${under}${path}`;
    };

    let unplaced = 0;
    for (const file of bundle.files)
    {
        const path = outward(file.path);
        if (path === null)
        {
            unplaced++;
            continue;
        }
        byPath.set(foldName(path), file);
        entries.push({ path, directory: false, size: file.size });
    }
    // A directory only appears here when it is empty: every other one is implied
    // by the paths under it, and the overlay puts those back on its own.
    /** @type {Set<string>} */
    const directories = new Set();
    for (const path of bundle.directories.map(outward))
    {
        if (path !== null)
        {
            directories.add(foldName(path));
            entries.push({ path, directory: true, size: 0 });
        }
    }
    // The prefix's own components are directories nothing else declares: they
    // hold the bundle rather than coming from it. So are a relocated
    // directory's.
    for (const holder of [prefix ?? '', ...moved.map(({ to })=>to)])
    {
        const parts = holder.split(SEPARATOR).filter(Boolean);
        for (const part of parts.map((_, at)=>parts.slice(0, at + 1).join(SEPARATOR)))
        {
            if (!directories.has(foldName(part)))
            {
                directories.add(foldName(part));
                entries.push({ path: part, directory: true, size: 0 });
            }
        }
    }

    /** The blocks the read under way found not here. @type {MissingBlock[] | null} */
    let notHere = null;
    /** The block `reached` was told last. */
    let lastReached = -1;
    /** The part of a kept block being handed over, for `handPart`: a function made for each
     * would be garbage at every read. */
    const part = { from: 0, to: 0, into: 0,
        put: /** @type {import('../memory-store.js').Put | null} */ (null) };
    /** @param {Uint8Array} body */
    const handPart = body=>{
        // Taken before `put` is called: a read made inside it sets its own.
        const { from, to, into, put } = part;
        part.put = null;
        put?.(body.subarray(from, to), into);
        return true;
    };
    /**
     * One block's part of a read to `put`, or the block among those missing.
     *
     * @param {import('../memory-store.js').Put} put
     * @param {import('./format.js').BlockRange['block']} block
     * @param {number} from @param {number} to @param {number} into
     */
    const handOver = (put, block, from, to, into)=>{
        if (device?.(block.index, from, to, put, into))
        {
            return;
        }
        part.from = from;
        part.to = to;
        part.into = into;
        part.put = put;
        if (blocks.with(block.index, handPart) !== true)
        {
            (notHere ??= []).push({ index: block.index, offset: block.offset,
                packed: block.packed });
        }
        else
        {
            taken.bytes += to - from;
            if (block.index !== lastReached)
            {
                lastReached = block.index;
                reached(block.index);
            }
            if (to === block.length)
            {
                blocks.readThrough?.(block.index);
            }
        }
    };
    /** @param {string} path @param {MissingBlock[]} lacking */
    const missed = (path, lacking)=>Object.assign(/** @type {BlockMissError} */ (new Error(
        `${lacking.length} block(s) of "${path}" are not resident yet`)),
    { code: BLOCK_MISS, blocks: lacking });

    /** What was asked for last, by the path asked, and what `stat` tells of it: a read of a
     * file asks for both each time.
     * @type {ReturnType<typeof createRecent<string, { file: import('./format.js').BundleFile
     *     | undefined, told: Readonly<import('../memory-store.js').StoredStat> | null }>>} */
    const recent = createRecent(4);
    /** @param {string} path */
    const look = path=>{
        const name = foldName(path);
        const file = byPath.get(name);
        return recent.keep(path, { file, told: file
            ? Object.freeze({ directory: false, size: file.size })
            : directories.has(name) ? DIRECTORY : null });
    };
    /** @param {string} path */
    const fileAt = path=>(recent.get(path) ?? look(path)).file;

    const source = {
        unplaced,

        list: ()=>entries.map(entry=>({ ...entry })),

        /** @param {string} path */
        stat: path=>(recent.get(path) ?? look(path)).told,

        /**
         * Serves a read from resident blocks, each block's part handed to
         * `put` where it lies (a kept block inside its `with`), or throws a
         * miss naming the blocks that would make it serviceable once every
         * part here was handed: a retry after the fetch hands them all again.
         *
         * @param {string} path @param {number} offset @param {number} length
         * @param {import('../memory-store.js').Put} put
         * @returns {number}
         */
        readInto(path, offset, length, put){
            const file = fileAt(path);
            if (!file)
            {
                throw fsError(ErrorCode.NOT_FOUND, `No file "${path}" in this bundle`);
            }
            // A read may be made inside another's `put`, which touches a page a file lies under.
            const outer = notHere;
            notHere = null;
            try
            {
                const count = bundle.eachRange(file, offset, length, handOver, put);
                if (notHere !== null)
                {
                    throw missed(path, notHere);
                }
                return count;
            }
            finally
            {
                notHere = outer;
            }
        },

        /**
         * Where a file lies in the run's cache (`FilePlace`); null where its
         * blocks are not bodies of it.
         *
         * @param {string} path @param {boolean} [scan]
         * @returns {import('../memory-store.js').FilePlace | null}
         */
        placeOf(path, scan = true){
            const file = fileAt(path);
            if (!file || blocks.prefix === undefined || !blocks.has)
            {
                return null;
            }
            /** @type {MissingBlock[]} */
            const missing = [];
            const end = file.firstBlock + (scan ? file.blocks : 0);
            for (let index = file.firstBlock; index < end; index++)
            {
                if (!blocks.has(index))
                {
                    const block = bundle.block(index);
                    missing.push({ index, offset: block.offset, packed: block.packed });
                }
            }
            return { space: BLOCK_DIRECTORY, prefix: blocks.prefix, firstBlock: file.firstBlock,
                blockSize: bundle.blockSize, size: file.size, atOnce, missing };
        },

        /**
         * readInto, copied out: whoever gets these bytes may keep or write
         * them, and a kept block is valid only inside its `with`.
         *
         * @param {string} path @param {number} offset @param {number} length
         * @returns {Uint8Array}
         */
        read(path, offset, length){
            const file = fileAt(path);
            const out = new Uint8Array(file
                ? bundle.eachRange(file, offset, length, ()=>{}, null) : 0);
            source.readInto(path, offset, length, (bytes, into)=>out.set(bytes, into));
            return out;
        },
    };
    return source;
}
