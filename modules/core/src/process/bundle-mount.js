/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A bundle mounted as a process's volume: its index and blocks fetched by range
 * in windows that grow with the round trip, read ahead, kept in the block
 * cache, the bottle's own directories found in it - all that needs no process
 * of its own (`app.js` mounts it for one).
 */

import { Codec, openBundle } from '../layers/filesystem/internal/bundle/format.js';
import { createBlockCache, resolveBlockStore } from '../layers/filesystem/internal/bundle/cache.js';
import { BLOCK_DIRECTORY, blockCacheName } from '../layers/filesystem/internal/bundle/saved.js';
import { NOT_MEASURED } from '../memory-zones.js';
import { LOADING_BYTES, createFiller } from './bundle-filler.js';
import { createForwardReaders } from './forward-readers.js';
import { createLineMeasure } from './line-measure.js';
import { isVirtual } from './process-layout.js';
import { createUnpacker } from './unpacker.js';
import { DAMAGED } from './unpacker-desk.js';
import { BLOCK_MISS, createBundleSource } from '../layers/filesystem/internal/bundle/source.js';
import { decompressZstd } from '../zstd.js';
import { inflateRaw } from '../storage.js';
import { crc32 } from '../system/hash.js';
import { placesFrom, placesLength } from '../bundle-fetch.js';
import { createUnionSource } from '../layers/filesystem/internal/union-source.js';
import { keepOriginStorageWithin } from '../storage-budget.js';
import { URGENT, notKept } from '../layers/filesystem/internal/urgent.js';

/**
 * @typedef {{ source: any, unpacked: () => UnpackCounts,
 *     imageReader?: import('@bottlify/cellar').Reader, fetch: (needed: any[]) => Promise<void>,
 *     ranges: () => { requests: number, bytes: number }, ahead: () => number,
 *     stop: () => Promise<void> | void, refetched: () => { blocks: number, bytes: number },
 *     decoded: () => { blocks: number, bytes: number, ms: number },
 *     registry: Promise<any>,
 *     layerRegistries?: Promise<any[]> } & BlockBringer} MountedBundle
 *     `layerRegistries`: the hives the layers carry, the first layer's first.
 */

/**
 * @typedef {{ bring: (space: string, name: string) => Promise<void>,
 *     bringNow?: (space: string, name: string) => boolean,
 *     need?: (space: string, names: string[]) => () => void,
 *     refusal: (space: string, name: string) => string | null }} BlockBringer
 *     `bringNow`: `bring` done before it returns, where every bundle is on this device.
 *     `need`: where one is not, a mapped image's blocks stay until what it answers is called.
 *     `refusal`: why a block's last `bring` failed, told once: the access that asks fails
 *     with it, and the next one has the block asked for again.
 */

/** @typedef {{ blocks: number, bytes: number, requests: number, opened: number,
 *     lost: number }} UnpackCounts */

/**
 * What comes later, a block or a request's end, and those who wait for it: the promise is made
 * for the first who does. Most blocks come ahead of any read, and none waits for them.
 */
class Arrival {
    /** @type {(() => void) | null} */
    #resolve = null;
    /** @type {((e: unknown) => void) | null} */
    #reject = null;
    /** @type {Promise<void> | null} */
    #promise = null;
    #over = false;
    /** @type {{ by: unknown } | null} */
    #failed = null;

    /** @returns {Promise<void>} */
    get promise(){
        return this.#promise ??= this.#made();
    }

    #made(){
        if (this.#over)
        {
            return this.#failed ? Arrival.#refused(this.#failed.by) : Promise.resolve();
        }
        /** @type {Promise<void>} */
        const promise = new Promise((resolve, reject)=>{
            this.#resolve = resolve;
            this.#reject = reject;
        });
        promise.catch(()=>{});
        return promise;
    }

    /** @param {unknown} by */
    static #refused(by){
        const refused = Promise.reject(by);
        refused.catch(()=>{});
        return refused;
    }

    done(){
        this.#over = true;
        this.#resolve?.();
    }

    /** @param {unknown} e */
    fail(e){
        if (!this.#over)
        {
            this.#over = true;
            this.#failed = { by: e };
            this.#reject?.(e);
        }
    }
}

/**
 * One attempt at a range, aborted once nothing of it arrived for `stallMs`; half way there it
 * is asked for bytes it may hold back. Its own end is waited for even then: it may still write
 * into the places, which the next attempt or the run's cache has after it.
 *
 * @param {import('../bundle-fetch.js').BundleFetch} fetch @param {number} offset
 * @param {import('../bundle-fetch.js').Places} places @param {number} stallMs
 * @param {import('../bundle-fetch.js').FetchWatch & { left?: AbortSignal }} asked
 * @returns {Promise<import('./line-measure.js').RequestTimes>}
 */
async function unlessStalled(fetch, offset, places, stallMs, { filled, version, arrived, left }){
    const stopped = new AbortController();
    const leave = ()=>stopped.abort(left?.reason);
    left?.addEventListener('abort', leave);
    const began = performance.now();
    let last = began;
    let first = 0;
    /** @type {(() => void) | undefined} */
    let hear;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const look = ()=>{
        const silent = performance.now() - last;
        if (silent >= stallMs)
        {
            stopped.abort(new Error(`nothing arrived for ${stallMs} ms`));
            return;
        }
        const half = silent >= stallMs / 2;
        if (half)
        {
            hear?.();
        }
        timer = setTimeout(look, (half ? stallMs : stallMs / 2) - silent);
    };
    look();
    try
    {
        await fetch(offset, places, { signal: stopped.signal, filled, version,
            asks: how=>{
                hear = how;
            },
            arrived: bytes=>{
                last = performance.now();
                first ||= last;
                arrived?.(bytes);
            } });
        const ended = performance.now();
        return { bytes: placesLength(places), firstMs: (first || ended) - began,
            wholeMs: ended - began };
    }
    catch (e){
        throw stopped.signal.aborted ? stopped.signal.reason : e;
    }
    finally
    {
        clearTimeout(timer);
        left?.removeEventListener('abort', leave);
    }
}

/** `send`'s way on the virtual clock. */
const ONE_AT_ONCE = Object.freeze({ atOnce: 1 });
/** How much further a range is to be for its line to be one that works, only broken. */
const STEP_BYTES = 256 << 10;

/**
 * A range fetch that survives the network going away for a moment. A bundle's range is
 * immutable, so asking again is safe: a failure, bytes short or damaged and an attempt silent
 * for `retry.stallMs` are all asked for again, in the same places.
 *
 * One that broke is gone on with from its last byte where the source says the file is the one
 * it was; damaged bytes and another file start again. Attempts are counted in a row: one that
 * brought the range `STEP_BYTES` further begins the count again. Waits are jittered downwards,
 * or the many requests a stall strands would all meet the server that failed at once.
 *
 * @param {any} deps
 * @returns {(offset: number, places: import('../bundle-fetch.js').Places,
 *            verify?: () => string | null | Promise<string | null>,
 *            asked?: { filled?: (place: number) => void, left?: AbortSignal }) =>
 *            Promise<import('./line-measure.js').RequestTimes>}
 *     how the attempt that brought them went; `filled` may put a count in the place of a view
 *     it was told of (`FetchWatch`), which no later attempt then writes; aborted by `left`,
 *     nobody wants them any more: it fails, and is not made again
 */
export function retryingFetch({ fetch, events, retry }){
    const attempts = retry?.attempts ?? 6;
    const baseDelayMs = retry?.baseDelayMs ?? 250;
    const maxDelayMs = retry?.maxDelayMs ?? 10000;
    const stallMs = retry?.stallMs ?? 20000;

    return async(offset, places, verify, asked = {})=>{
        const length = placesLength(places);
        /** @type {any} */
        let failure = null;
        // How much of the range is in its places, of which version, and the most there ever was.
        let done = 0;
        let furthest = 0;
        /** @type {string | null} */
        let held = null;
        let from = 0;
        const watch = {
            left: asked.left,
            version: (/** @type {string | null} */ version)=>{
                const other = done > 0 && version !== held;
                held = version;
                if (other)
                {
                    done = 0;
                    throw new Error('the file is another than the one its bytes came from');
                }
            },
            arrived: (/** @type {number} */ bytes = 0)=>{
                done += bytes;
            },
            filled: asked.filled && ((/** @type {number} */ place)=>{
                try
                {
                    asked.filled?.(from + place);
                }
                catch (e){
                    held = null;
                    throw e;
                }
            }),
        };
        for (let attempt = 1; attempt <= attempts; attempt++)
        {
            try
            {
                const left = placesFrom(places, done);
                from = left.from;
                const times = await unlessStalled(fetch, offset + done, left.rest, stallMs, watch);
                // Checked here rather than by the caller so that bytes which
                // arrived damaged are asked for again, like any other failure.
                // Damage is what a retry is for; a caller outside this loop
                // could only turn it into an error.
                const wrong = await verify?.();
                if (wrong)
                {
                    held = null;
                    throw new Error(wrong);
                }
                return times;
            }
            catch (e){
                asked.left?.throwIfAborted();
                failure = e;
                // A whole range that failed all the same is no use to go on with.
                done = held === null || done >= length ? 0 : done;
                if (done >= furthest + STEP_BYTES)
                {
                    furthest = done;
                    attempt = 1;
                }
                if (attempt === attempts)
                {
                    break;
                }
                const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
                const delayMs = Math.round(ceiling * (0.5 + Math.random() * 0.5));
                events.emit('bundle-retry', {
                    offset, length, attempt, attempts, delayMs,
                    reason: failure?.message ?? String(failure),
                });
                await new Promise(resolve=>setTimeout(resolve, delayMs));
            }
        }

        const reason = failure?.message ?? String(failure);
        events.emit('bundle-unavailable', { offset, length, attempts, reason });
        throw new Error(
            `bundle: ${length} bytes at ${offset} did not arrive in ${attempts} `
            + `attempts: ${reason}`);
    };
}

/**
 * How much one range request may ask for.
 *
 * The bound is not bandwidth but what a failure costs: a request that dies at
 * 95% is refetched whole, and a thread waiting on it is parked for all of it.
 *
 * This is a separate knob from the block size, and deliberately so: the block
 * decides how long one thread is held, this decides how many times the network
 * is asked. It only has to stay above one block, or a block would be split
 * across two requests and neither half could be checked against its checksum.
 * At the default block size a full request carries sixty-four blocks.
 *
 * A demand fetch never reaches this: a group is built only from blocks the read
 * actually wants, so a small read is a small request and is not made to wait
 * behind bytes it did not ask for. The cap is for the background filler and for
 * reads that genuinely span that much.
 */
const MAX_REQUEST_BYTES = 16 << 20;

/**
 * Blocks that are already here, between two that are not, are downloaded again
 * rather than split the request in two. A round trip costs more than this many
 * bytes on any connection worth having.
 */
const MAX_BRIDGED_GAP = 128 << 10;

/**
 * Requests in flight at once. Six is what a browser will open to one host over
 * HTTP/1.1; over HTTP/2 it is one connection and the limit stops mattering, but
 * asking for more would only queue behind this on the worse of the two.
 */
const MAX_CONCURRENT_REQUESTS = 6;

/**
 * Turns blocks into range requests.
 *
 * This is what decides how many times the network is asked, and it matters far
 * more than the block size does: blocks sit in the container back to back in
 * file order, so a read that spans a run of them is one request rather than one
 * per block. A game reading a hundred megabytes of an archive asks perhaps
 * thirteen times, not four hundred.
 *
 * @param {any[]} blocks  Absent, in ascending offset order.
 * @returns {{ start: number, end: number, blocks: any[] }[]}
 */
export function groupBlocks(blocks){
    /** @type {{ start: number, end: number, blocks: any[] }[]} */
    const groups = [];
    for (const block of blocks)
    {
        const open = groups.at(-1);
        const grown = block.offset + block.packed - (open?.start ?? 0);
        if (open
            && block.offset - open.end <= MAX_BRIDGED_GAP
            && grown <= MAX_REQUEST_BYTES)
        {
            open.end = block.offset + block.packed;
            open.blocks.push(block);
            continue;
        }
        groups.push({
            start: block.offset,
            end: block.offset + block.packed,
            blocks: [block],
        });
    }
    return groups;
}

/**
 * How much a miss brings in beyond what the read wanted: the aligned window of
 * the container it falls in. What a forward reader comes to next is asked for
 * apart (`createForwardReaders`).
 *
 * A miss is one round trip whatever its size, and on a real title a start is
 * a hundred of them for a few megabytes: latency, not bandwidth. Two mebibytes
 * is small against a request's ceiling and large against a block, and a
 * program that touches one block of a region it never returns to pays for this
 * much extra at most.
 */
export const READ_AHEAD_BYTES = 2 << 20;

/**
 * How much is kept ahead of a forward reader (`createForwardReaders`): four times what the
 * line carries in a round trip, so that half of it on its way fills the line. Ahead of all of
 * them together no more than half of what the blocks may hold in memory (`BLOCKS_HOT`).
 */
const MIN_AHEAD_BYTES = 4 << 20;
const MAX_AHEAD_BYTES = 16 << 20;

/**
 * The round trip below which a bundle is near: a disk, or a server on the
 * network beside the browser. A window is `READ_AHEAD_BYTES` there; each
 * multiple of this a request takes widens it by as much again, up to
 * `MAX_WINDOW_SCALE` of them.
 *
 * A miss costs one round trip whatever it brings, and a bucket a continent's
 * edge away answers in a third of a second: a game loading a level waited that
 * long for every two mebibytes, though the line carries twenty-five of them in
 * that time.
 */
export const NEAR_ROUND_TRIP_MS = 50;

const MAX_WINDOW_SCALE = 8;

/**
 * How much a miss brings in, by how far away the bundle is.
 *
 * @param {number} roundTripMs  The line's (`createLineMeasure`).
 * @returns {number} bytes
 */
export function windowFor(roundTripMs){
    return READ_AHEAD_BYTES
        * Math.min(MAX_WINDOW_SCALE, Math.max(1, Math.floor(roundTripMs / NEAR_ROUND_TRIP_MS)));
}

/**
 * Widens every miss to the aligned window of the container that holds it.
 *
 * Whatever the read wanted, the request is the window: the blocks around a
 * miss are the rest of the file it is in, or the file beside it, and a start
 * that comes back for them one miss at a time pays a round trip for each.
 * Blocks already resident are stepped over, and a window is clipped at the
 * container's end. Two misses in one window are one request.
 *
 * @param {any[]} blocks  Wanted and not resident, ascending by offset.
 * @param {{ block: (index: number) => any, blockCount: number }} bundle
 * @param {(index: number) => boolean} resident
 * @param {number} [bytes]  The window, and its alignment.
 * @returns {any[]} the same blocks and the rest of their windows, ascending
 */
export function withWindow(blocks, bundle, resident, bytes = READ_AHEAD_BYTES){
    /** @type {any[]} */
    const chosen = [...blocks];
    const seen = new Set();
    for (const block of blocks)
    {
        seen.add(block.index);
    }
    /** @param {number} index @param {any} block */
    const add = (index, block)=>{
        if (!seen.has(index) && !resident(index))
        {
            seen.add(index);
            chosen.push(block);
        }
    };
    // A neighbour by index is a neighbour in the container only while the
    // offsets keep going the same way: a bottle an installation wrote lays its
    // files where they arrived, and the block before a file's first can be
    // gigabytes away -- still "past the window's start" by offset, so a walk
    // that only checked the start took every block below it.
    for (const block of blocks)
    {
        const start = Math.floor(block.offset / bytes) * bytes;
        for (let index = block.index - 1, after = block.offset; index >= 0; index--)
        {
            const near = bundle.block(index);
            const { offset } = near;
            if (offset < start || offset >= after)
            {
                break;
            }
            add(index, near);
            after = offset;
        }
        for (let index = block.index + 1, before = block.offset; index < bundle.blockCount;
            index++)
        {
            const near = bundle.block(index);
            const { offset } = near;
            if (offset >= start + bytes || offset <= before)
            {
                break;
            }
            add(index, near);
            before = offset;
        }
    }
    return chosen.sort((left, right)=>left.offset - right.offset);
}

/**
 * The blocks a request would bring in for the second time.
 *
 * A block downloaded once must not be downloaded again, and this is where
 * that is checked rather than assumed: everything inside a request's span
 * that is already resident, whether asked for by name or bridged over as a
 * gap, is a byte paid for twice. Counted before the request goes out, so the
 * number is about what was asked, not about what arrived.
 *
 * @param {{ blocks: any[] }} group
 * @param {{ block: (index: number) => any }} bundle
 * @param {(index: number) => boolean} resident
 * @returns {{ blocks: number, bytes: number }}
 */
export function refetchedIn(group, bundle, resident){
    let blocks = 0;
    let bytes = 0;
    const first = group.blocks[0]?.index ?? 0;
    const last = group.blocks[group.blocks.length - 1]?.index ?? -1;
    for (let index = first; index <= last; index++)
    {
        if (resident(index))
        {
            blocks++;
            bytes += bundle.block(index).packed;
        }
    }
    return { blocks, bytes };
}

/** The system directory, on the volume, without its drive or a trailing separator. */
const SYSTEM_DIRECTORY = 'WINDOWS\\system32';

/**
 * Runs `work` over `items`, at most `limit` at a time.
 *
 * Bounded rather than all at once: the point of issuing requests together is to
 * overlap their latency, and past the connection limit they queue anyway, with
 * the ones that queue holding their errors until the end.
 *
 * @template T
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<void>} work
 */
export async function inParallel(items, limit, work){
    let next = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async()=>{
        while (next < items.length)
        {
            await work(items[next++]);
        }
    });
    await Promise.all(runners);
}

/**
 * Where a mounted game appears inside the guest's volume: its files sit
 * directly in this directory, the way an installation's do.
 *
 * A directory of its own rather than the root, because a program of this era
 * finds its own data by asking where it is itself and looking beside that. At
 * the root those two places coincide, so a wrong answer to that question still
 * works and stays hidden until something depends on it being right.
 */
const BUNDLE_DIRECTORY = 'App';

/**
 * Where in a bottle the registry its installation left is kept: beside the
 * files, as one of them, so an unpacked bottle describes itself. The installer
 * writes it there (`@bottlify/installer`'s `REGISTRY_PATH`).
 */
export const BOTTLE_REGISTRY_PATH = '.bottlify\\registry.json';

/**
 * Where in a bottle the files its installation added to `C:\WINDOWS\system32`
 * are kept -- the libraries its DirectX setup installed, say -- beside the
 * registry, and mounted back where Windows keeps them. The installer puts
 * them there (`@bottlify/installer`'s `SYSTEM_PATH`, the same path).
 */
export const BOTTLE_SYSTEM_PATH = '.bottlify\\system32';

/**
 * Where in a bottle what its installation wrote elsewhere on C: is kept, by its
 * path from the drive's root -- a shared runtime in Common Files, a settings
 * file beside Windows -- and mounted back there (`@bottlify/installer`'s
 * `DRIVE_PATH`, the same path).
 */
export const BOTTLE_DRIVE_PATH = '.bottlify\\drive_c';

/**
 * The check that makes every block's checksum worth something.
 *
 * The index carries them, so nothing inside the container can vouch for the
 * index itself: a bundle replaced wholesale would arrive with an index that
 * agrees with its own blocks perfectly. The digest that settles it has to come
 * from somewhere else, and the manifest -- fetched to decide whether to
 * download at all -- is that somewhere.
 *
 * The whole-bundle digest in the manifest answers the same question, but over
 * gigabytes. This one is over the index alone, which is already being fetched,
 * so it is affordable on every launch rather than on request.
 *
 * @param {string | undefined} expected
 * @returns {((stored: Uint8Array) => Promise<string | null>) | undefined}
 */
function expectIndex(expected){
    if (!expected)
    {
        return undefined;
    }
    return async stored=>{
        // WebCrypto takes no view of shared memory: a copy only for that.
        const digest = await crypto.subtle.digest('SHA-256',
            /** @type {Uint8Array<ArrayBuffer>} */ (stored.buffer instanceof ArrayBuffer
                ? stored : stored.slice()));
        const found = Array.from(new Uint8Array(digest),
            byte=>byte.toString(16).padStart(2, '0')).join('');
        return found === expected.toLowerCase()
            ? null
            : `its digest is ${found}, not ${expected}`;
    };
}

/** Whether a bundle is on this device, read before the call returns. @param {any} spec */
const readAtOnce = spec=>spec.local === true && spec.fetch.now !== undefined;

/**
 * Mounts the run's bundle and the layers it stands on (`bundle.layers`) as the
 * read-only half of the volume: one source, the bundle's file over a layer's
 * of the same path (`union-source.js`), each bundle with a block cache of its
 * own, named by its own id - a layer shared by bottles is cached once.
 *
 * A miss names the blocks of one bundle, a layer's tagged with its number
 * (`layer`, from 1), and the run's `fetch` hands each to its bundle. The
 * blocks are kept decoded in the bundle's cache (`bundle/cache.js`), once
 * for every process of the run.
 *
 * @param {any} deps  `framesOf`: the engine's codec (`recordFramesOf`), whose inflate reads a
 *     block of a bundle on this device before the read returns; `openWorker`:
 *     `createUnpacker`'s `open`
 * @returns {Promise<MountedBundle | null>}
 */
export async function mountBundle({ options, events, translationStore, home, framesOf,
    openWorker })
{
    // A run with no bundle of its own - an installer writing its whole
    // volume - may still stand on layers (`layers`): a setup whose wizard is
    // a managed program needs the Framework while it installs.
    const hasOwn = typeof options.bundle?.fetch === 'function';
    /** @type {any[]} */
    const layers = (hasOwn ? options.bundle?.layers : options.layers) ?? [];
    if (!hasOwn && layers.length === 0)
    {
        return null;
    }
    const id = options.bundle?.id ?? options.id ?? 'bundle';
    for (const layer of layers)
    {
        if (typeof layer?.id !== 'string' || typeof layer.fetch !== 'function')
        {
            throw new TypeError('bundle.layers: each layer needs an id and a fetch');
        }
    }
    const specs = [...hasOwn ? [{ spec: options.bundle, id, layer: false }] : [],
        ...layers.map(layer=>({ spec: layer, id: layer.id, layer: true }))];

    // Every cache of the run named before any opens: the origin is kept under
    // its budget with all of them kept, and a full store lets none of them go.
    /** @type {string[]} */
    const held = [];
    /** @type {() => void} */
    let allNamed = ()=>{};
    /** @type {(reason: any) => void} */
    let noneNamed = ()=>{};
    const named = new Promise((resolve, reject)=>{
        allNamed = ()=>resolve(undefined);
        noneNamed = reject;
    });
    // Nobody may be waiting on it when one bundle fails.
    named.catch(()=>{});
    /** @param {string} name */
    const opened = name=>{
        held.push(name);
        if (held.length === specs.length)
        {
            // Absent means local; `store: null` is no cache, so not `??`.
            if ([undefined, 'local'].includes(options.bundle?.store)
                && options.bundle?.evictOthers !== false)
            {
                // The origin's caches kept under its budget, the oldest let
                // go: in the background, as nothing of this run's own is touched.
                keepOriginStorageWithin({ blocks: [...held], translations: id })
                    .then(result=>events.emit('storage-budget', result));
            }
            allNamed();
        }
        return named;
    };
    const atOnceWanted = specs.some(({ spec })=>readAtOnce(spec));
    const frames = atOnceWanted ? await framesOf() : null;
    if (atOnceWanted && frames === null)
    {
        events.emit('divergence', { api: 'bundle', detail: 'no engine is loaded to inflate a block'
            + ' before a read of it returns: a read of this device\'s bundle waits for one' });
    }
    // One bundle that fails fails the run: the others stop waiting for its
    // cache's name, and those already mounted stop fetching and close theirs.
    const outcomes = await Promise.allSettled(specs.map(one=>mountOneBundle({ ...one,
        opened, home, frames, openWorker, untimed: isVirtual(options),
        // A layer's events say whose they are.
        events: one.layer ? { emit: (/** @type {string} */ name, /** @type {any} */ payload)=>
            events.emit(name, { ...payload, layer: one.id }) } : events,
        translationStore: one.layer ? undefined : translationStore })
        .catch(e=>{
            noneNamed(e);
            throw e;
        })));
    const failed = outcomes.find(one=>one.status === 'rejected');
    if (failed)
    {
        for (const one of outcomes)
        {
            if (one.status === 'fulfilled')
            {
                one.value.stop();
            }
        }
        throw failed.reason;
    }
    const layered = outcomes.map(one=>/** @type {PromiseFulfilledResult<MountedBundle>} */ (one).value);
    if (hasOwn && layered.length === 1)
    {
        return layered[0];
    }
    // With no bundle of its own, the bottle's place over the layers is empty.
    const mounted = hasOwn ? layered : [NO_BOTTLE, ...layered];

    /** @param {(one: MountedBundle) => Record<string, number | string>} get */
    const added = get=>{
        /** @type {Record<string, number | string>} */
        const out = {};
        for (const one of mounted)
        {
            for (const [key, value] of Object.entries(get(one)))
            {
                const before = out[key] ?? 0;
                out[key] = typeof value === 'number' && typeof before === 'number'
                    ? before + value : NOT_MEASURED;
            }
        }
        return out;
    };
    const [bottle, ...under] = mounted;
    const atOnce = mounted.every(one=>one === NO_BOTTLE || one.bringNow !== undefined);
    const source = createUnionSource([bottle.source,
        ...under.map((one, at)=>missesNamed(one.source, at + 1))]);
    return {
        imageReader: home.reader,
        source: atOnce ? source : { ...source,
            // One bundle here has to be waited for, so none is said to come at once.
            placeOf(/** @type {string} */ path, /** @type {boolean} */ scan){
                const place = source.placeOf?.(path, scan);
                return place && { ...place, atOnce };
            } },
        ...atOnce ? { bringNow: (/** @type {string} */ space, /** @type {string} */ name)=>
            mounted.some(one=>one.bringNow?.(space, name) === true) } : {},
        fetch: needed=>Promise.all(mounted.map((one, at)=>{
            const own = needed.filter(block=>(block.layer ?? 0) === at);
            return own.length === 0 ? null : one.fetch(own);
        })).then(()=>{}),
        need(space, names){
            const letGo = mounted.map(one=>one.need?.(space, names));
            return ()=>letGo.forEach(one=>one?.());
        },
        bring: (space, name)=>Promise.all(mounted.map(one=>one.bring(space, name)))
            .then(()=>{}),
        refusal: (space, name)=>mounted.reduce((/** @type {string | null} */ why, one)=>
            why ?? one.refusal(space, name), null),
        registry: bottle.registry,
        layerRegistries: Promise.all(under.map(one=>one.registry)),
        ahead: ()=>mounted.reduce((sum, one)=>sum + one.ahead(), 0),
        refetched: ()=>/** @type {any} */ (added(one=>one.refetched())),
        decoded: ()=>/** @type {any} */ (added(one=>one.decoded())),
        unpacked: ()=>/** @type {any} */ (added(one=>one.unpacked())),
        ranges: ()=>/** @type {any} */ (added(one=>one.ranges())),
        async stop(){
            await Promise.all(mounted.map(one=>one.stop()));
        },
    };
}

/**
 * The bottle's place over its layers in a run that has no bundle: nothing
 * there, nothing to fetch, no hive.
 *
 * @type {MountedBundle}
 */
const NO_BOTTLE = Object.freeze({
    source: Object.freeze({
        list: ()=>[],
        stat: ()=>null,
        read: ()=>{
            throw new Error('the run has no bundle of its own to read from');
        },
    }),
    fetch: ()=>Promise.resolve(),
    bring: ()=>Promise.resolve(),
    refusal: ()=>null,
    stop: ()=>{},
    ahead: ()=>0,
    refetched: ()=>({ blocks: 0, bytes: 0 }),
    ranges: ()=>({ requests: 0, bytes: 0 }),
    decoded: ()=>({ blocks: 0, bytes: 0, ms: 0 }),
    unpacked: ()=>({ blocks: 0, bytes: 0, requests: 0, opened: 0, lost: 0 }),
    registry: Promise.resolve(null),
});

/**
 * A layer's source whose misses say whose blocks they want: each block tagged
 * with the layer's number, which crosses a link to another thread with it.
 *
 * @param {any} source @param {number} layer
 */
function missesNamed(source, layer){
    return {
        list: ()=>source.list(),
        /** @param {string} path */
        stat: path=>source.stat(path),
        /** @param {string} path */
        placeOf(path){
            const place = source.placeOf?.(path) ?? null;
            for (const block of place?.missing ?? [])
            {
                /** @type {any} */ (block).layer = layer;
            }
            return place;
        },
        /** @param {string} path @param {number} offset @param {number} length */
        read(path, offset, length){
            try
            {
                return source.read(path, offset, length);
            }
            catch (e){
                const miss = /** @type {any} */ (e);
                if (miss?.code === BLOCK_MISS)
                {
                    for (const block of miss.blocks)
                    {
                        block.layer = layer;
                    }
                }
                throw miss;
            }
        },
    };
}

/**
 * Mounts one bundle as (part of) the read-only half of the volume.
 *
 * The blocks that have been brought in are held here rather than inside the
 * source, because what fetches them is the caller's business -- a file, a range
 * request, a cache -- and the source only has to know whether a block is
 * resident. A read of an absent block reports which ones it needs; this is what
 * goes and gets them.
 *
 * They are held in storage rather than in the heap. A bundle can be larger than
 * any single buffer a browser will hand out, and a program that plays a lot of
 * a large game eventually touches nearly all of it, so blocks accumulating in
 * memory is not a cost that levels off -- it is the run failing later instead
 * of sooner. The source keeps its own bounded cache of decoded blocks in front
 * of this, which is what a repeated read actually hits.
 *
 * A layer (`bundle.layers`) is mounted the same way, and only its system files
 * are: `prefix` is null for it, and nothing seeds the translator from it.
 *
 * @param {{ spec: any, id: string, layer: boolean, events: any, translationStore?: any,
 *     opened: (name: string) => Promise<void>, untimed?: boolean,
 *     home: import('../layers/filesystem/internal/bundle/cache.js').BlocksHome,
 *     openWorker?: typeof import('../system/open-worker.js').openWorker,
 *     frames: import('../layers/cpu/engine.js').RecordFrames | null }} deps
 *     `spec`: the bundle's options. `opened`: told this bundle's cache's
 *     name once its index is read, and waited on before the cache is opened.
 *     `home`: the run's cache, which its blocks are bodies of. `untimed`: nothing it
 *     fetches is by how long requests take (`clock: 'virtual'`): one at a time, all
 *     waited for. `openWorker`: `createUnpacker`'s `open`.
 * @returns {Promise<MountedBundle>}
 */
async function mountOneBundle(deps){
    const { spec, id, layer, events, translationStore, opened, home, frames,
        openWorker, untimed = false } = deps;
    // Everything below fetches through this, the index included: the first
    // range of the run is as exposed to a dropped connection as the last.
    /** Brings a range on the unpacker's thread, once it is open; null where it does not.
     * @type {(offset: number, places: import('../bundle-fetch.js').Places,
     *     watch?: import('../bundle-fetch.js').FetchWatch) => Promise<void> | null} */
    let apart = ()=>null;
    const retrying = retryingFetch({
        fetch: (/** @type {number} */ offset, /** @type {any} */ places, /** @type {any} */ watch)=>
            apart(offset, places, watch) ?? spec.fetch(offset, places, watch),
        events,
        retry: spec.retry,
    });
    const line = createLineMeasure();
    /** @type {(...asked: Parameters<typeof retrying>) => Promise<void>} */
    const fetchInto = async(...asked)=>line.tell(await retrying(...asked));
    /**
     * A range as an array of its own, for what is parsed or handed on whole
     * rather than kept in the cache: the header, the index, a member read
     * before the program runs.
     *
     * @param {number} offset @param {number} length
     * @param {(bytes: Uint8Array) => string | null} [verify]
     */
    const fetchRange = async(offset, length, verify)=>{
        const bytes = new Uint8Array(length);
        await fetchInto(offset, [bytes], verify && (()=>verify(bytes)));
        return bytes;
    };

    /**
     * A block, turned back into bytes as it is fetched, which is already an
     * asynchronous step: deflate by the platform's inflate, zstd by this
     * project's own decoder (`zstd.js`). A read finds it decoded.
     *
     * A compressed block is decoded into `into` where it is given, the
     * block's body in the run's cache, with no array of its own between.
     *
     * @param {number} codec
     * @param {Uint8Array} bytes
     * @param {number | null} expectedLength
     * @param {Uint8Array | null} [into]
     * @returns {Promise<Uint8Array>}
     */
    const decode = async(codec, bytes, expectedLength, into = null)=>(codec === Codec.DEFLATE_RAW
        ? inflateRaw(bytes, into) : decodeNow(codec, bytes, expectedLength, into));
    /**
     * `decode` before it returns, deflate by the translator's own inflate.
     *
     * @param {number} codec
     * @param {Uint8Array} bytes
     * @param {number | null} expectedLength
     * @param {Uint8Array | null} [into]
     * @returns {Uint8Array}
     */
    const decodeNow = (codec, bytes, expectedLength, into = null)=>{
        if (codec === Codec.DEFLATE_RAW)
        {
            return /** @type {NonNullable<typeof frames>} */ (frames).inflateRaw(bytes,
                into ?? undefined);
        }
        if (codec === 2)
        {
            // Counted: the decoding on the engine's thread a pool worker
            // would take off it.
            const startedAt = performance.now();
            const plain = decompressZstd(bytes, expectedLength ?? 0, into);
            decoded.blocks++;
            decoded.bytes += plain.length;
            decoded.ms += performance.now() - startedAt;
            return plain;
        }
        if (into === null || into === bytes)
        {
            return bytes;
        }
        into.set(bytes);
        return into;
    };
    const decoded = { blocks: 0, bytes: 0, ms: 0 };
    // By how long another thread takes, which a run on the virtual clock does not go by.
    const unpacker = untimed ? null : createUnpacker({
        memory: home.join().shared.memory, place: bytes=>cache.desk(bytes),
        give: ()=>cache.deskOver(), open: openWorker });

    // The index is deflated, and opening is asynchronous anyway, so it may use
    // the decoder a guest read cannot.
    const bundle = await openBundle(
        fetchRange,
        (codec, bytes)=>decode(codec, bytes, null),
        { verifyIndex: expectIndex(spec.indexSha256) });

    // Checked before anything is fetched past the index: a bundle naming a
    // directory of its own is refused, not quietly kept in the run's cache.
    const kept = resolveBlockStore(spec.store);
    await opened(blockCacheName(id, bundle.fingerprint));
    // Its blocks are bodies of the run's cache, within its one budget, kept for
    // later runs in its store; a full store lets its least recently used
    // packs go (Cellar), said by the run's cache (`storage-full`).
    const cache = createBlockCache({ cache: home, kept,
        // A cache of this bundle as it was packed before stays in the store
        // until its packs go for room.
        name: blockCacheName(id, bundle.fingerprint),
        blockCount: bundle.blockCount });
    // The unpacker's words lie in the cache: what was fetched before it came here.
    const { url } = spec.fetch;
    if (unpacker !== null && url !== undefined)
    {
        apart = (offset, places, watch)=>unpacker.bring(url, offset, places, watch);
    }

    // A stored block on this device needs no second copy in the cache.
    const now = frames && readAtOnce(spec) ? spec.fetch.now : undefined;
    /** @type {import('../layers/filesystem/internal/bundle/source.js').DeviceRead | undefined} */
    const device = now && ((index, from, to, put, at)=>{
        const block = bundle.block(index);
        if (block.codec !== Codec.STORED || cache.hot(index))
        {
            return false;
        }
        const length = to - from;
        const offset = block.offset + from;
        const view = put.adopted && put.into?.(at, length);
        if (view)
        {
            // A short read can throw after changing part of the destination.
            let written = true;
            try
            {
                written = now(offset, view);
            }
            finally
            {
                put.adopted?.(at, written ? length : 0);
            }
            if (written)
            {
                return true;
            }
        }
        const room = cache.passing(length);
        if (room === null)
        {
            return false;
        }
        try
        {
            if (!now(offset, room))
            {
                return false;
            }
            put(room, at);
            return true;
        }
        finally
        {
            cache.passed();
        }
    });

    const taken = { bytes: 0 };
    const source = createBundleSource({
        bundle,
        device,
        atOnce: now !== undefined,
        blocks: cache,
        taken,
        reached(index){
            filler.read(index);
            readers?.read(index);
        },
        // A game lives in a directory of its own, the way an installation does.
        // At the root of the volume a program's own directory and the system
        // root are the same place, so every answer to "where do I live" happens
        // to work and a wrong one is invisible until it is not.
        // A layer has no program directory: its system files are all of it.
        prefix: layer ? null : spec.prefix ?? BUNDLE_DIRECTORY,
        // What the installation left in system32 is found there again, read
        // from the bundle a block at a time like any of its files.
        // So is what it wrote anywhere else on C:, at the drive's root.
        relocate: { [BOTTLE_SYSTEM_PATH]: SYSTEM_DIRECTORY, [BOTTLE_DRIVE_PATH]: '' },
    });

    /**
     * A member's bytes, read before the program runs: one request for its run
     * of blocks, each checked against the index and decoded as a guest read's
     * block is. Not kept in the block cache, where nothing would read it
     * again: whoever asked keeps what it takes.
     *
     * @param {import('../layers/filesystem/internal/bundle/format.js').BundleMember} of
     * @param {string} what  named in a damaged block's report
     */
    const readMember = async(of, what)=>{
        const first = bundle.block(of.firstBlock);
        const last = bundle.block(of.firstBlock + of.blocks - 1);
        const whole = await fetchRange(first.offset, last.offset + last.packed - first.offset,
            bytes=>{
                for (let at = of.firstBlock; at < of.firstBlock + of.blocks; at++)
                {
                    const block = bundle.block(at);
                    const from = block.offset - first.offset;
                    if (block.crc !== null
                        && crc32(bytes.subarray(from, from + block.packed)) !== block.crc)
                    {
                        return `block ${at} of ${what} arrived damaged`;
                    }
                }
                return null;
            });
        const out = new Uint8Array(of.size);
        let written = 0;
        for (let at = of.firstBlock; at < of.firstBlock + of.blocks; at++)
        {
            const block = bundle.block(at);
            const from = block.offset - first.offset;
            const raw = whole.subarray(from, from + block.packed);
            written += (await decode(block.codec, raw, block.length,
                out.subarray(written, written + block.length))).length;
        }
        return written === of.size ? out : null;
    };

    // The bundle's translation seed goes into the translator's store before
    // the program's first instruction, and every lookup waits for it, so the
    // first run of the bundle on this machine starts from the regions a run
    // elsewhere made instead of from none. Once a store has taken this seed
    // it is not fetched again. Only an engine with the translator has a use
    // for it, the default among them.
    const member = bundle.translations;
    if (member !== null && typeof translationStore?.seed === 'function')
    {
        const seeding = (async()=>(await translationStore.seededWith() === member.sha256
            ? null : readMember(member, 'the translations'))
        )();
        translationStore.seed(seeding, member.sha256).then((/** @type {any} */ result)=>{
            events.emit('bundle-translations', { size: member.size, ...result });
        });
    }

    // The registry the installation left, which travels in the bottle beside
    // its files: read now, while nothing else is, and parsed once.
    const registryFile = bundle.find(BOTTLE_REGISTRY_PATH);
    const registry = registryFile === null ? Promise.resolve(null)
        : readMember(registryFile, 'the registry').then(bytes=>(bytes === null ? null
            : JSON.parse(new TextDecoder().decode(bytes)))).catch((/** @type {any} */ e)=>{
            events.emit('bundle-registry-unreadable', { reason: e?.message ?? String(e) });
            return null;
        });

    // What a layer holds outside its system files is not on the volume.
    const stray = layer ? source.unplaced - (registryFile === null ? 0 : 1) : 0;
    if (stray > 0)
    {
        events.emit('layer-files-unmounted', { files: stray });
    }

    events.emit('bundle', {
        files: bundle.files.length,
        blockSize: bundle.blockSize,
        blocks: bundle.blockCount,
        cached: cache.diagnostics().resident,
        backed: cache.backed,
        remembered: cache.order().length,
    });
    if (!cache.backed)
    {
        // Said out loud, in the words of the setting it defeats: a store that
        // quietly failed to open reads from outside as a cache that never
        // worked, and every block of this run will be fetched again next time.
        events.emit('bundle-unbacked', {
            reason: cache.reason,
            effect: 'fetched blocks are not kept on this machine',
        });
    }

    /**
     * The requests out now, `over` once each has let go of what it held; `stuck` while one
     * waits for another's room.
     *
     * @type {Set<{ over: Arrival, stuck: boolean }>}
     */
    const requests = new Set();
    /** Aborted, it ends what nobody waits for: its room is wanted (`roomWanted`). */
    let spared = new AbortController();
    /**
     * Room for a read that found none: what nobody waits for is let go of, and what the
     * requests out hold waited for. False where there are none but those that wait so too.
     */
    const makeWay = async()=>{
        const others = [...requests].filter(one=>!one.stuck);
        spared.abort();
        spared = new AbortController();
        await Promise.all(others.map(one=>one.over.promise));
        return others.length > 0;
    };

    /**
     * A block's room in the run's cache, or its `packed` bytes' memory there: null, or
     * thrown where it was asked as `URGENT`, where there is none.
     *
     * @param {{ block: any, length: number }} one @param {boolean} packed
     * @param {{ urgent?: boolean }} [asked]
     */
    const roomOf = ({ block, length }, packed, asked)=>(packed
        ? cache.packed(block.index, block.packed, asked)
        : cache.room(block.index, length, asked));

    /**
     * Room a read waits on, which must be had (Cellar's urgent room, which pages cold frames
     * out for it). A request's own rooms leave for nobody, so where they take the cache way
     * is made (`makeWay`). Refused with none left it is lost: said as a loss and thrown, so
     * the read fails as a read error - never held elsewhere.
     * Answered at once where there is room: what is waited for goes out before the rest.
     *
     * @param {{ block: any, length: number }} one @param {boolean} packed
     * @param {{ stuck: boolean }} request
     * @returns {Uint8Array | Promise<Uint8Array>}
     */
    const roomWanted = (one, packed, request)=>{
        /** @type {unknown} */
        let refusal = null;
        try
        {
            const room = roomOf(one, packed, URGENT);
            if (room !== null)
            {
                return room;
            }
        }
        catch (e){
            refusal = e;
        }
        return roomMade(one, packed, request, refusal);
    };
    /**
     * `roomWanted` past a refusal.
     *
     * @param {{ block: any, length: number }} one @param {boolean} packed
     * @param {{ stuck: boolean }} request @param {unknown} refusal
     * @returns {Promise<Uint8Array>}
     */
    const roomMade = async(one, packed, request, refusal)=>{
        const lost = notKept(refusal, `block ${one.block.index} of bundle ${id}${packed
            ? `, its ${one.block.packed} packed bytes,` : ` (${one.length} bytes)`}`);
        if (lost === refusal)
        {
            throw lost;
        }
        request.stuck = true;
        const made = await makeWay();
        request.stuck = false;
        if (!made)
        {
            events.emit('loss', { api: 'bundle',
                detail: /** @type {Error} */ (lost).message });
            throw lost;
        }
        return roomWanted(one, packed, request);
    };

    /**
     * Brings in one run of blocks: one request, each block's bytes landing
     * where they are kept.
     *
     * Before the request goes out, each block is given its room in the run's
     * cache and its place: a stored block's is its room, a zstd one's memory
     * in the cache for its packed bytes (`packed`), a deflated one's an array
     * of its own, which the platform's inflate takes as it is; a compressed
     * block is decoded into its room once its bytes are in. A block a read
     * waits on is given room first,
     * room that must be had (`roomWanted`), and one refused even so fails the
     * request, a loss: a room given ahead of it first would be this request's
     * own, which no wait lets go of. One fetched ahead with no room is passed
     * over, and not asked for at either end of the request: it is fetched
     * when wanted. So no array of the range is made, and a stored block is
     * written once, by its source.
     *
     * A block is checked, decoded and committed as its own bytes are in, the rest
     * of the request still on its way, so a read waits for its block alone. One bad
     * block has the range asked for again once it is in, those committed passed over.
     *
     * A block's room is one request's: a read that wants a block on its way
     * in another waits for that request's commit of it (`inFlight`).
     *
     * @param {{ start: number, end: number, blocks: any[] }} group
     * @param {AbortSignal} [left]  aborted where nobody wants them any more
     */
    const fetchGroup = async(group, left)=>{
        const landings = group.blocks.map(block=>{
            const { codec, length, crc } = bundle.block(block.index);
            if (codec === Codec.STORED && block.packed !== length)
            {
                // The bundle is wrong, not the read: a short block would
                // otherwise be handed out as zeroes.
                throw new Error(`Block ${block.index} of this bundle is stored in `
                    + `${block.packed} bytes, not ${length}`);
            }
            // A file on this device is the only copy of the bottle: read again, a block is the
            // same bytes, so its blocks are taken as they are.
            return { block, codec, length, crc: spec.local === true ? null : crc,
                wanted: waitedOn.has(block.index),
                /** @type {Uint8Array | null} */ room: null, held: false, done: false,
                /** @type {Uint8Array | null} */ into: null,
                /** @type {Promise<string | null> | null} */ landing: null, pinned: false };
        });
        const request = { over: new Arrival(), stuck: false };
        requests.add(request);
        try
        {
            // Two passes, those a read waits for first.
            for (let pass = 0; pass < landings.length * 2; pass++)
            {
                const one = landings[pass % landings.length];
                if (one.wanted !== pass < landings.length)
                {
                    continue;
                }
                const { block } = one;
                if (has(block.index))
                {
                    // Brought at once meanwhile (`bringNow`).
                    one.done = true;
                    continue;
                }
                coming.set(block.index, one);
                const room = one.wanted ? roomWanted(one, false, request) : roomOf(one, false);
                one.room = room instanceof Promise ? await room : room;
                if (one.room === null || one.codec === Codec.STORED)
                {
                    one.into = one.room;
                    continue;
                }
                if (one.codec === Codec.DEFLATE_RAW)
                {
                    // In the run's memory for the unpacker's thread; for this one's, or with
                    // no room there, an array of the block's own, which its inflate takes.
                    one.into = unpacker?.takes(one.wanted) ? roomOf(one, true) : null;
                    one.held = one.into !== null;
                    one.into ??= new Uint8Array(block.packed);
                    continue;
                }
                const into = one.wanted ? roomWanted(one, true, request) : roomOf(one, true);
                one.into = into instanceof Promise ? await into : into;
                one.held = one.into !== null;
                if (one.into === null)
                {
                    // Fetched ahead with nowhere to land its packed bytes: passed over.
                    cache.abandon(block.index);
                    one.room = null;
                }
            }
            const first = landings.findIndex(one=>one.into !== null);
            if (first < 0)
            {
                return;
            }
            let end = landings.length;
            while (landings[end - 1].into === null)
            {
                end--;
            }
            const start = landings[first].block.offset;
            const last = landings[end - 1].block;
            /** @type {import('../bundle-fetch.js').Places} */
            const places = [];
            /** The landing each place is of. @type {Map<number, any>} */
            const placed = new Map();
            let at = start;
            for (let i = first; i < end; i++)
            {
                const { block, into } = landings[i];
                if (block.offset > at)
                {
                    places.push(block.offset - at);
                }
                if (into !== null)
                {
                    placed.set(places.length, landings[i]);
                }
                places.push(into ?? block.packed);
                at = block.offset + block.packed;
            }
            const twice = refetchedIn({ blocks: [landings[first].block, last] }, bundle, has);
            refetched.blocks += twice.blocks;
            refetched.bytes += twice.bytes;
            ranges.requests++;
            ranges.bytes += last.offset + last.packed - start;
            await fetchInto(start, places, async()=>{
                landings.filter(one=>one.into !== null && one.landing === null).forEach(landed);
                /** @type {string | null} */
                let wrong = null;
                for (const [place, one] of placed)
                {
                    // One that would not unpack is no fault of the fetch: said below.
                    const damage = await one.landing.catch(()=>null);
                    if (damage !== null)
                    {
                        wrong ??= damage;
                        one.landing = null;
                        places[place] = one.into;
                    }
                }
                return wrong;
            }, { left, filled: place=>{
                // Its room is the program's to read from here on, but for damage found in it.
                const one = placed.get(place);
                places[place] = one.block.packed;
                landed(one);
            } });
            await Promise.all(landings.map(one=>one.landing));
        }
        finally
        {
            // A decoder writes into its block's room until it settles.
            await Promise.allSettled(landings.map(one=>one.landing));
            for (const one of landings)
            {
                if (one.room !== null && !one.done)
                {
                    cache.abandon(one.block.index);
                }
                if (one.pinned)
                {
                    cache.unpin(one.block.index);
                }
                if (coming.get(one.block.index) === one)
                {
                    coming.delete(one.block.index);
                }
                unpacked(one);
            }
            requests.delete(request);
            request.over.done();
        }
    };

    /**
     * A block's bytes in, where they landed: its room committed, whoever waits
     * for it told. A commit too late (the keeper took the room back) leaves the
     * block absent: a read that wants it fetches it again.
     *
     * @param {{ block: any, done: boolean }} one
     */
    const keep = one=>{
        const { index } = one.block;
        if (one.done)
        {
            return;
        }
        one.done = true;
        cache.commit(index);
        const waited = inFlight.get(index);
        inFlight.delete(index);
        waited?.done();
    };

    /** The memory a block's packed bytes lay in let go. @param {any} one */
    const unpacked = one=>{
        if (one.held)
        {
            one.held = false;
            cache.release(one.block.index);
        }
    };

    /**
     * A block's bytes are in: kept, once they are checked and decoded, on the unpacker's
     * thread where it takes them. What is wrong with the bytes, or null.
     *
     * @param {any} one @returns {Promise<string | null>}
     */
    const land = async one=>{
        const { block, codec, into, length, room, crc } = one;
        const stored = codec === Codec.STORED;
        if (stored && crc === null)
        {
            keep(one);
            return null;
        }
        let made = await unpacker?.unpack({ codec, crc, from: into, into: room,
            wanted: waitedOn.has(block.index) }) ?? null;
        if (made === null && crc !== null)
        {
            made = crc32(into) === crc ? null : DAMAGED;
        }
        if (made === DAMAGED)
        {
            return `block ${block.index} arrived damaged (its checksum is not ${crc})`;
        }
        if (!stored && made !== length)
        {
            const bytes = await decode(codec, into, length, room);
            if (bytes.length !== length)
            {
                // The bundle or the decoder is wrong, not the read.
                throw new Error(`Block ${block.index} of this bundle decoded to `
                    + `${bytes.length} bytes, not ${length}`);
            }
        }
        unpacked(one);
        keep(one);
        return null;
    };
    /** The blocks whose bytes are in and are not kept yet: `stop` waits for them.
     * @type {Set<Promise<any>>} */
    const settling = new Set();
    /** `land` begun. Its failure is the request's, which waits for it last. @param {any} one */
    const landed = one=>{
        const landing = land(one);
        one.landing = landing;
        settling.add(landing);
        const settled = ()=>void settling.delete(landing);
        landing.then(settled, settled);
    };

    /**
     * Asks for `blocks`, none here or on its way: each is on its way from here on
     * until it is kept or its request is over. Settles with the last request.
     *
     * @param {any[]} blocks
     * @param {{ atOnce?: number, spare?: boolean, left?: AbortSignal }} [how]  how many
     *     requests; `spare`: nobody waits for them, and their room is a read's that does
     */
    const send = async(blocks, { atOnce = MAX_CONCURRENT_REQUESTS, spare = false, left } = {})=>{
        const gone = !spare ? undefined
            : left ? AbortSignal.any([left, spared.signal]) : spared.signal;
        /** @type {Map<number, Arrival>} */
        const sent = new Map();
        for (const { index } of blocks)
        {
            const one = new Arrival();
            sent.set(index, one);
            inFlight.set(index, one);
        }
        /** @type {any} */
        let failure = null;
        await inParallel(groupBlocks(blocks), atOnce, async group=>{
            try
            {
                // One failed, the rest go on to their end, and no more are made.
                if (failure !== null)
                {
                    throw failure;
                }
                gone?.throwIfAborted();
                await fetchGroup(group, gone);
            }
            catch (e){
                failure ??= e;
            }
            for (const { index } of group.blocks)
            {
                const one = sent.get(index);
                if (one !== undefined && inFlight.get(index) === one)
                {
                    inFlight.delete(index);
                    failure === null ? one.done() : one.fail(failure);
                }
            }
        });
        if (failure !== null)
        {
            throw failure;
        }
        await cache.persist();
    };

    /** The block a body of the cache is, -1 for one not of this bundle.
     * @param {string} space @param {string} name */
    const blockNamed = (space, name)=>{
        const index = space === BLOCK_DIRECTORY && name.startsWith(cache.prefix)
            ? Number(name.slice(cache.prefix.length)) : -1;
        return Number.isInteger(index) && index < bundle.blockCount ? index : -1;
    };

    /**
     * Block `name` read from this device and committed before this returns, or false: not
     * this bundle's, or refused, said as a loss.
     *
     * @type {((space: string, name: string) => boolean) | undefined}
     */
    const bringNow = now && ((space, name)=>{
        const index = blockNamed(space, name);
        if (index < 0 || cache.has(index))
        {
            return index >= 0;
        }
        const { codec, length, offset, packed } = bundle.block(index);
        const late = coming.get(index);
        // On its way: into the room it has there, which stays till its request is over, as
        // that writes the same bytes in it yet.
        const one = late?.room ? late
            : { block: { index, offset, packed }, length, room: null, done: false, pinned: false };
        try
        {
            const room = one.room ?? roomOf(one, false, URGENT);
            if (room === null)
            {
                throw notKept(null, 'the block');
            }
            const plain = codec === Codec.STORED;
            const into = plain ? room : new Uint8Array(packed);
            // A browser reads into no growable memory: an array of the block's own then.
            const bytes = now(offset, into) ? into : new Uint8Array(packed);
            if (bytes !== into && !now(offset, bytes))
            {
                return false;
            }
            const made = decodeNow(codec, bytes, length, room);
            if (made.length !== length)
            {
                throw new Error(`it decoded to ${made.length} bytes, not ${length}`);
            }
            ranges.requests++;
            ranges.bytes += packed;
            keep(one);
            if (one === late)
            {
                one.pinned = cache.pin(index);
            }
            readers?.read(index, { missed: true });
            return true;
        }
        catch (e){
            events.emit('loss', { api: 'bundle', detail: `block ${index} not read again for`
                + ` a page mapped from it: ${/** @type {any} */ (e)?.message ?? e}` });
            return false;
        }
        finally
        {
            if (!one.done && one !== late)
            {
                cache.abandon(index);
            }
        }
    });

    /** Blocks a page asked back and did not get, by why (`refusal`). @type {Map<number, string>} */
    const refusals = new Map();
    /** Blocks a read waits on now (`demand`). @type {Set<number>} */
    const waitedOn = new Set();
    /** @param {number} index */
    const has = index=>cache.has(index);
    /** Blocks a request went out for that were already here. */
    const refetched = { blocks: 0, bytes: 0 };
    /**
     * What went over the wire: range requests and the bytes they spanned. The
     * count of reads that waited is a different number -- one read may be
     * several requests, and a request may serve a read that never waited.
     */
    const ranges = { requests: 0, bytes: 0 };
    /**
     * Blocks a request is out for right now, each with the promise of it kept. A
     * second read that wants one of them waits for that rather than sending a
     * request of its own: two threads reading neighbouring files would otherwise
     * fetch the same window twice, once each.
     *
     * @type {Map<number, Arrival>}
     */
    const inFlight = new Map();
    /** Those of them a request has begun with (`fetchGroup`). @type {Map<number, any>} */
    const coming = new Map();

    /** Blocks brought in ahead of a read, ever. */
    let ahead = 0;
    /** @param {any[]} needed */
    const demand = async needed=>{
        for (const block of needed)
        {
            cache.demanded(block.index);
        }
        if (needed.some(({ index })=>cache.has(index) && cache.with(index, ()=>true) !== true))
        {
            // On the disk, and no room to bring it back to.
            await makeWay();
        }
        const absent = [];
        const asked = new Set();
        for (const block of needed)
        {
            if (!asked.has(block.index) && !cache.has(block.index))
            {
                asked.add(block.index);
                absent.push(block);
                // A view's reads are seen here alone.
                taken.bytes += block.packed;
            }
        }
        absent.sort((left, right)=>left.offset - right.offset);

        // Wide only where the blocks are kept: a cache in the heap is a few
        // windows, and windows of 16 MiB evicted each other's blocks before
        // the read that wanted them came back for them -- a start fetched
        // four times its bundle and never got going.
        const window = cache.backed && !untimed ? windowFor(line.roundTrip())
            : READ_AHEAD_BYTES;
        // A read waits for its own blocks, not for what comes with them. Over a line
        // they lead one request with what follows them; what its window has before
        // them is another. A file on this device costs no round trip: they alone are
        // asked for, and the rest comes in behind.
        const lead = untimed ? 0 : spec.local === true ? Infinity : absent[0]?.offset ?? 0;
        /** @type {any[]} */
        const first = [];
        /** @type {any[]} */
        const behind = [];
        // Each block has its room before its bytes come, past what the blocks here are held to
        // (`BLOCKS_HOT`): what a read wants always goes, what comes with it as far as the
        // blocks on their way leave of `MAX_AHEAD_BYTES`.
        let spare = Math.floor(MAX_AHEAD_BYTES / bundle.blockSize) - inFlight.size - asked.size;
        /** What a read here waits for: its own blocks, of this request or on their way. */
        const own = [];
        for (const block of withWindow(absent, bundle, has, window))
        {
            const { index } = block;
            const wanted = asked.has(index);
            // A stored block of a bottle read from the device is read there when it
            // is wanted: brought in ahead, it would be a body no read takes.
            if (!wanted && device && bundle.block(index).codec === Codec.STORED)
            {
                continue;
            }
            const under = inFlight.get(index);
            if (under !== undefined)
            {
                // Another read's request that fails is that read's failure to
                // report; this one comes back for the block if it is still absent.
                wanted && own.push(under.promise.catch(()=>{}));
            }
            else if (wanted)
            {
                first.push(block);
            }
            else if (block.offset <= lead)
            {
                behind.push(block);
            }
            else if (spare > 0)
            {
                spare--;
                ahead++;
                first.push(block);
            }
        }
        behind.length = Math.min(behind.length, Math.max(0, spare));
        ahead += behind.length;
        for (const index of asked)
        {
            waitedOn.add(index);
        }
        filler.readWaits();
        try
        {
            const missed = first.filter(block=>asked.has(block.index));
            const request = first.length === 0 ? null : send(first, untimed ? ONE_AT_ONCE : {});
            if (untimed && request)
            {
                own.push(request);
            }
            for (const { index } of untimed ? [] : missed)
            {
                own.push(/** @type {Arrival} */ (inFlight.get(index)).promise);
            }
            // What nobody waits for is asked for again by the read that wants it.
            request?.catch(()=>{});
            if (behind.length > 0)
            {
                send(behind, { spare: true }).catch(()=>{});
            }
            for (const block of readers ? absent : [])
            {
                // One on its way already is late, not missed.
                readers?.read(block.index, { missed: missed.includes(block),
                    end: first.at(-1)?.index });
            }
            await Promise.all(own);
        }
        finally
        {
            filler.readGoesOn();
            for (const index of asked)
            {
                waitedOn.delete(index);
            }
        }
    };

    /** The bundle's files by where their blocks begin, one with none left out. */
    const inOrder = bundle.files.filter(file=>file.blocks > 0)
        .sort((left, right)=>left.firstBlock - right.firstBlock);
    /** The last block of the file block `index` is of. @param {number} index */
    const lastOf = index=>{
        let low = 0;
        for (let high = inOrder.length; low < high;)
        {
            const middle = low + high >> 1;
            if (inOrder[middle].firstBlock <= index)
            {
                low = middle + 1;
            }
            else
            {
                high = middle;
            }
        }
        const file = inOrder[low - 1];
        return file ? Math.max(index, file.firstBlock + file.blocks - 1) : index;
    };
    // By how long requests take, which a run on the virtual clock does not go by.
    const readers = untimed ? null : createForwardReaders({
        block: index=>bundle.block(index),
        // A stored block of a bottle on this device is read there, not brought.
        absent: index=>!has(index) && !inFlight.has(index)
            && !(device && bundle.block(index).codec === Codec.STORED),
        lastOf,
        // Where blocks go cold to no disk, one ahead has another let go of for it; from this
        // device they come at once.
        depth: ()=>((cache.backed || home.disk) && spec.local !== true
            ? Math.max(MIN_AHEAD_BYTES, 4 * line.carried()) : READ_AHEAD_BYTES),
        most: MAX_AHEAD_BYTES,
        ask(blocks, left){
            ahead += blocks.length;
            // One that fails is asked for again by the read that wants it.
            send(blocks, { spare: true, left }).catch(()=>{});
        },
    });

    const filler = createFiller({
        count: bundle.blockCount,
        block: index=>bundle.block(index),
        // The translation seed's blocks are the store's business, read once.
        absent: index=>!has(index) && !inFlight.has(index) && (member === null
            || index < member.firstBlock || index >= member.firstBlock + member.blocks),
        requestBytes: ()=>2 * windowFor(line.roundTrip()),
        full: ()=>cache.full(),
        taken: ()=>taken.bytes,
        // A slow line is a load's at less: half of what it brings.
        loading: ()=>Math.min(LOADING_BYTES, line.speed() * 500 || LOADING_BYTES),
        order: cache.order(),
        async bring(blocks){
            const { signal } = spared;
            await send(blocks, { atOnce: 1, spare: true }).catch(e=>{
                // Let go of for a read's room: that read's to bring.
                if (!signal.aborted)
                {
                    throw e;
                }
            });
            events.emit('bundle-prefetch', {
                resident: cache.diagnostics().resident,
                blocks: bundle.blockCount,
            });
        },
    });

    /**
     * Fills the rest of the cache while the program reads nothing (`createFiller`).
     *
     * Off when the blocks have nowhere to go: filling a bounded heap cache with
     * a whole bundle would evict as fast as it fills, and pay for every byte of
     * it twice.
     */
    const fill = ()=>{
        // A bottle read from the device has nothing to bring: filled, it was a
        // second copy of itself in the store.
        if (!cache.backed || spec.prefetch === false || device || untimed)
        {
            return;
        }
        // A run that cannot be filled in the background is still a run: what is
        // missing is asked for again in front of a read, where the failure belongs.
        filler.run().catch(e=>events.emit('bundle-prefetch-failed',
            { reason: e?.message ?? String(e) }));
    };

    /**
     * The whole bundle before the program starts (`bundle.preload`): every
     * block not kept yet, as many requests at once as a read may have, each
     * kept and recorded as it lands, so a preload cut short is resumed where it
     * stopped. Not the translation seed, which the translator's store reads.
     */
    const preload = async()=>{
        const progress = spec.progress ?? (()=>{});
        if (!cache.backed)
        {
            progress({ unbacked: cache.reason ?? 'nowhere to keep the blocks' });
            return;
        }
        const all = Array.from({ length: bundle.blockCount }, (unused, index)=>bundle.block(index))
            .filter(block=>member === null || block.index < member.firstBlock
                || block.index >= member.firstBlock + member.blocks);
        const total = all.reduce((sum, block)=>sum + block.packed, 0);
        const missing = all.filter(block=>!has(block.index));
        let bytes = total - missing.reduce((sum, block)=>sum + block.packed, 0);
        progress({ bytes, total });
        await inParallel(groupBlocks(missing), MAX_CONCURRENT_REQUESTS, async group=>{
            if (cache.full())
            {
                return;
            }
            await fetchGroup(group);
            await cache.persist();
            bytes += group.blocks.reduce((sum, block)=>sum + block.packed, 0);
            progress({ bytes, total });
        });
        // Past the origin's quota the rest is not kept: the game loads as it
        // plays, which the page says in the words it has for that.
        const full = cache.full();
        if (full)
        {
            progress({ unbacked: full });
        }
    };
    if (spec.preload === true)
    {
        await preload();
    }
    else
    {
        // Deliberately not awaited: it runs for as long as the bundle has
        // blocks left, which is the whole session.
        fill();
    }
    return {
        /** The bundle's files as a drive's read-only layer, for each machine to mount. */
        source,
        imageReader: home.reader,
        fetch: demand,
        /**
         * Block `name` of the cache's space of blocks fetched again as a body,
         * one let go of for room, for a thread reading it in place. Settled once
         * it is there or lost.
         *
         * @param {string} space @param {string} name @returns {Promise<void>}
         */
        bring(space, name){
            const index = blockNamed(space, name);
            if (index < 0 || cache.has(index) || bringNow?.(space, name))
            {
                return Promise.resolve();
            }
            const block = bundle.block(index);
            return demand([{ index, offset: block.offset, packed: block.packed }]).catch(e=>{
                refusals.set(index, String(e?.message ?? e));
                events.emit('loss', { api: 'bundle', detail: `block ${index} not fetched again`
                    + ` for an image read where it lies: ${e?.message ?? e}` });
            });
        },
        ...bringNow ? { bringNow } : {
            /** @param {string} space @param {string[]} names */
            need(space, names){
                const own = names.filter(name=>blockNamed(space, name) >= 0)
                    .map(name=>`${space}/${name}`);
                own.forEach(home.need);
                return ()=>own.forEach(home.needNoMore);
            },
        },
        /** @param {string} space @param {string} name */
        refusal(space, name){
            const index = blockNamed(space, name);
            const why = refusals.get(index) ?? null;
            refusals.delete(index);
            return why;
        },
        registry,
        /** How many blocks were brought in ahead of a read, ever. */
        ahead: ()=>ahead,
        /** Blocks a request went out for that were already here: the number
         *  that has to stay at zero. */
        refetched: ()=>({ ...refetched }),
        decoded: ()=>({ ...decoded }),
        unpacked: ()=>unpacker?.counts()
            ?? { blocks: 0, bytes: 0, requests: 0, opened: 0, lost: 0 },
        /** Range requests made and bytes asked for, ever. */
        ranges: ()=>({ ...ranges }),
        async stop(){
            filler.stop();
            cache.close();
            await unpacker?.close();
            // What came is kept for the next run, though this one asked for no more of it.
            await Promise.allSettled(settling);
        },
    };
}
