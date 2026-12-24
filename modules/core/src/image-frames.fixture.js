/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's cache and a process's executors as `image-frames.itest.js` maps an image over
 * them, and the scenarios it runs on a thread of their own, where a wait that never ends
 * is a worker that never answers rather than a test file that never ends.
 */

import { createMemory } from '@bottlify/cellar';
import { createCorkHost } from './layers/cpu/internal/cork-host.js';
import { testAccount } from './layers/cpu/testing.fixture.js';
import { parsePe } from './layers/loader/internal/pe.js';
import { imageLayout } from './layers/loader/internal/image.js';
import { layOutWhole } from './layers/loader/internal/lay-out-whole.fixture.js';
import { syntheticImage } from './layers/loader/internal/synthetic-image.fixture.js';

export const RAM = 64 << 20;
export const BLOCK = 0x4000;

/**
 * The run cache's space of blocks for a test: a file's blocks as bodies by key, each
 * read counted; those in `cold` not there until warmed (`warm`).
 *
 * @param {Uint8Array} file @param {Set<string>} [cold]
 */
export function blocksOf(file, cold = new Set()){
    /** @type {Map<string, Uint8Array>} */
    const bodies = new Map();
    for (let at = 0; at < file.length; at += BLOCK)
    {
        bodies.set(`f/${at / BLOCK}`, file.slice(at, at + BLOCK));
    }
    /** @type {string[]} */
    const reads = [];
    const space = {
        /**
         * @template T @param {string} key @param {(body: Uint8Array) => T} read
         * @returns {T | undefined}
         */
        with: (key, read)=>{
            reads.push(key);
            const body = cold.has(key) ? undefined : bodies.get(key);
            return body === undefined ? undefined : read(body);
        },
        /**
         * The wait for a body another thread commits (Cellar's `reader.waitFor`): here
         * that thread commits it as the wait begins.
         *
         * @param {string} key
         */
        waitFor: key=>{
            waited.push(key);
            cold.delete(key);
            return true;
        },
        /**
         * The same on the event loop (`waitForAsync`): settled as `commit` makes the body.
         *
         * @param {string} key @returns {Promise<boolean>}
         */
        waitForAsync: key=>(cold.has(key) ? new Promise(resolve=>{
            commits.set(key, [...commits.get(key) ?? [], resolve]);
        }) : Promise.resolve(true)),
    };
    /** The waits for each body on the event loop. @type {Map<string, ((here: boolean) => void)[]>} */
    const commits = new Map();
    /** Another thread's commit of a body: here now, its waits settled. @param {string} key */
    const commit = key=>{
        cold.delete(key);
        for (const settle of commits.get(key) ?? [])
        {
            settle(true);
        }
        commits.delete(key);
    };
    /** @type {string[]} */
    const waited = [];
    /** @type {string[]} */
    const warmed = [];
    /** @param {string} _space @param {string} key */
    const warm = (_space, key)=>{
        warmed.push(key);
        return cold.delete(key);
    };
    return { reads, cacheSpace: ()=>space, warm, warmed, waited, commit };
}

/**
 * A process's executor over cork (`engine`, the translator's module, handed in: this
 * tree names no module outside it).
 *
 * @param {any} engine @param {Record<string, any>} config
 */
export const host = (engine, config)=>createCorkHost({ memoryBudget: testAccount(), engine,
    memorySize: RAM,
    trapPort: 0x1234, entryVector: 0x7000, initialStack: 0x300000, space: 2 ** 31,
    executors: 2, cork: { hashSlots: 1 << 16, sliceMs: Infinity }, ...config });

/**
 * A host call on the process's own executor reading an image whose blocks all left the
 * run's cache, where only that thread's event loop fetches them again (`warmBody` asks,
 * nothing waits): what the read answered and its code, the losses said, the blocks asked
 * for.
 *
 * @param {number} seed  the synthetic image's @param {any} engine  cork's module
 */
export async function hostReadOfGoneBlocks(seed, engine){
    const { file } = syntheticImage(seed);
    const image = parsePe(file, { wide: true });
    const base = 0x40000000;
    const layout = imageLayout(image, base, file.length);
    const whole = layOutWhole(file, base);
    const run = await createMemory({ memory: { hot: RAM } });
    /** @type {Set<string>} */
    const gone = new Set();
    const { cacheSpace } = blocksOf(file, gone);
    /** @type {string[]} */
    const asked = [];
    /** @type {string[]} */
    const losses = [];
    await engine.loadInterpreter();
    const first = host(engine, { run, cacheSpace,
        onLoss: (/** @type {string} */ detail)=>losses.push(detail),
        warmBody: (/** @type {string} */ _space, /** @type {string} */ key)=>{
            asked.push(key);
            return false;
        }, ...image.bits === 64 ? { bits: 64, space: 2 ** 34 } : {} });
    const place = { space: 'blocks', prefix: 'f/', firstBlock: 0, blockSize: BLOCK,
        size: file.length };
    if (!first.mapFile(base, base + whole.length, { layout, place }))
    {
        throw new Error('the image was not mapped');
    }
    for (let block = 0; block * BLOCK < file.length; block++)
    {
        gone.add(`f/${block}`);
    }
    let threw = '';
    /** @type {unknown} */
    let code;
    try
    {
        first.readPhysical(base, 0x1000);
    }
    catch (e){
        threw = /** @type {Error} */ (e).message;
        code = /** @type {{ code?: unknown }} */ (e).code;
    }
    return { threw, code, losses, asked };
}
