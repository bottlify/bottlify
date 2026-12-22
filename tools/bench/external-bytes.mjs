/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the heap sampler of `emit-stages.mjs` cannot see: the bytes of the buffers behind
 * `Uint8Array`s, made and copied, counted exactly by the line of the product that did it.
 * A loop writing byte by byte is not counted.
 */

import { createMemory } from '@bottlify/cellar';
import { createCacheTranslationStore } from '../../modules/core/src/layers/cpu/internal/translation-store.js';
import { cacheSpace } from '../../modules/core/src/layers/cache/module.js';
import { openRunCache } from '../../modules/core/src/process/run-cache.js';
import { createBatchRooms, piecesOf } from '../../modules/cork/src/runtime/batch-rooms.js';
import { CACHE_VERSION, moduleDigest, packRegion } from '../../modules/cork/src/runtime/cache.js';
import { keptEmitCache, putAll, readingSpace } from '../../modules/cork/src/runtime/kept.js';
import * as recordFrames from '../../modules/cork/src/runtime/record-frame.js';

/** @typedef {{ made: number, copied: number, sites: Record<string, number> }} External */

/**
 * @param {() => Promise<void>} work
 * @returns {Promise<External>}
 */
export async function countExternal(work){
    const Real = globalThis.Uint8Array;
    const shared = Object.getPrototypeOf(Real.prototype);
    const { set, slice } = shared;
    /** @type {External} */
    const counted = { made: 0, copied: 0, sites: {} };
    /** @param {'made' | 'copied'} kind @param {number} bytes */
    const note = (kind, bytes)=>{
        counted[kind] += bytes;
        const line = new Error().stack?.split('\n')
            .find(text=>text.includes('/src/') && !text.includes('node:')) ?? 'tool';
        const site = `${kind} ${/([^/]+\/src\/[^)]+?)(?::\d+)?\)?$/.exec(line)?.[1] ?? 'tool'}`;
        counted.sites[site] = (counted.sites[site] ?? 0) + bytes;
    };
    globalThis.Uint8Array = new Proxy(Real, { construct(target, args){
        const made = Reflect.construct(target, args);
        // A view over a buffer makes nothing. A list or another array is copied.
        const over = args[0]?.byteLength !== undefined && args[0].BYTES_PER_ELEMENT === undefined;
        if (!over && made.length > 0)
        {
            note('made', made.length);
            if (typeof args[0] === 'object')
            {
                note('copied', made.length);
            }
        }
        return made;
    } });
    shared.set = function(/** @type {ArrayLike<number>} */ from, /** @type {number} */ at){
        if (this instanceof Real)
        {
            note('copied', from.length);
        }
        return set.call(this, from, at);
    };
    shared.slice = function(/** @type {number} */ from, /** @type {number} */ to){
        const out = slice.call(this, from, to);
        if (this instanceof Real)
        {
            note('made', out.length);
            note('copied', out.length);
        }
        return out;
    };
    try
    {
        await work();
    }
    finally
    {
        globalThis.Uint8Array = Real;
        shared.set = set;
        shared.slice = slice;
    }
    if (counted.made === 0 || counted.copied === 0)
    {
        throw new Error('external bytes not measured - no array was made or copied');
    }
    return counted;
}

/**
 * Batches from emitting to stored in a run's cache, as each caller makes them: `worker`, in
 * the range its executor lent, the functions handed over and put; `inline`, on the thread
 * that stores.
 *
 * @template T
 * @param {T[]} batches
 * @param {(batch: T, room: (length: number) => Uint8Array,
 *     cache: import('../../modules/cork/src/runtime/emit-built.js').EmitCache)
 *     => import('../../modules/cork/src/runtime/emit-built.js').BuiltBatch} emit
 * @param {(batch: T) => number} jobsOf
 * @returns {Promise<Record<'worker' | 'inline', External & { wasm: number, modules: number }>>}
 */
export async function externalOf(batches, emit, jobsOf){
    // A machine with pages to spare: a batch is lent a share of those free.
    const rooms = createBatchRooms(await createMemory({ memory: { hot: 256 << 20 } }), reason=>{
        throw new Error(`external bytes not measured - ${reason}`);
    });
    /** @param {boolean} worker */
    const measure = async worker=>{
        let wasm = 0;
        const pass = async()=>{
            const run = await openRunCache({ budget: 64 << 20 });
            const store = createCacheTranslationStore(run, 'bench', recordFrames);
            const space = cacheSpace(run.reader, 'cork');
            wasm = 0;
            const counted = await countExternal(async()=>{
                for (const batch of batches)
                {
                    const ranges = worker ? rooms.forBatch(jobsOf(batch)) : null;
                    const pieces = piecesOf(ranges);
                    const handing = readingSpace(space.with, undefined, pieces.take);
                    const { module, results } = emit(batch, worker ? pieces.take : rooms.here,
                        keptEmitCache(worker ? handing
                            : { with: space.with, put: space.put, fill: space.fill }));
                    if (results.some(result=>!result.ok))
                    {
                        throw new Error('external bytes not measured - failed job');
                    }
                    wasm += module.length;
                    const record = packRegion({ module, labels: [], cut: [], entryTop: 0,
                        instructions: 0 }, CACHE_VERSION, true);
                    if (putAll(space, handing.taken()) !== 0)
                    {
                        throw new Error('external bytes not measured - the cache is full');
                    }
                    rooms.readUntil(module, store.put(`module/${moduleDigest(module)}`, record));
                    rooms.answered(ranges, jobsOf(batch), pieces);
                    await new Promise(resolve=>setImmediate(resolve));
                }
            });
            if (store.stats().refused > 0)
            {
                throw new Error('external bytes not measured - the store refused a module');
            }
            run.close();
            return counted;
        };
        // The first pass makes the buffers a thread keeps.
        await pass();
        return { ...await pass(), wasm, modules: batches.length };
    };
    return { worker: await measure(true), inline: await measure(false) };
}
