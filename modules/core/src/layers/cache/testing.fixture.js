/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's cache as a test makes it: a Cellar keeper on this thread over a
 * small budget, a clock the test moves, and a reader of the run's, so a test
 * of a layer that keeps something in the cache sees it kept, read in place,
 * let go when idle or short of room.
 */

import { createReader, openKeeper } from '@bottlify/cellar';
import { createRenderer as direct3dRenderer } from '../graphics/d3d8/render.js';
import { cacheSpace, createCacheModule } from './module.js';

/**
 * @param {{ budget?: number, segmentBytes?: number, coldAfterMs?: number,
 *     memory?: import('@bottlify/cellar').MemoryHandle['arena'],
 *     disk?: import('@bottlify/cellar').Disk }} [made]
 *     `disk`: where idle bodies go that may, brought back at the next look; none by default
 */
export async function testCache(made = {}){
    const { budget = 64 << 20, segmentBytes = 16 << 20, coldAfterMs = 1000 } = made;
    const clock = { time: 0 };
    const keeper = await openKeeper({ budget, segmentBytes, coldAfterMs,
        memory: made.memory, now: ()=>clock.time, ...made.disk ? { disk: made.disk } : {} });
    await keeper.ready();
    const openReader = ()=>createReader({ shared: keeper.shared,
        keeper: {
            ownThread: true,
            reserve: keeper.reserve,
            raise: name=>keeper.raise(name),
            raiseLater: name=>{
                if (made.disk)
                {
                    keeper.raise(name);
                }
            },
            drop: name=>{
                keeper.drop(name);
            },
            release: prefix=>keeper.release(prefix),
        } });
    const opened = openReader();
    return {
        keeper, clock, reader: opened,
        /** A second process with its own reader on this keeper. @param {string} name */
        anotherSpace: name=>cacheSpace(openReader(), name),
        /**
         * The cache layer's api over this cache, as a process's layers are
         * handed it: its spaces, and the scratches and holds it keeps.
         */
        api: await createCacheModule().create({ reader: opened }),
        /** @param {string} name @param {{ onlyCopy?: boolean, idle?: 'go' | 'stay' }} [options] */
        space: (name, options)=>cacheSpace(opened, name, options),
        /**
         * Another thread joined, as the run's `join` joins one.
         * @type {import('./module.js').Join}
         */
        join: ()=>({ shared: keeper.shared }),
        /** The clock moved and the keeper's idle sweep run. @param {number} ms */
        idle(ms){
            clock.time += ms;
            keeper.sweep();
        },
    };
}

/**
 * One roomy cache a test file's layers share, made when the file first imports
 * this: what a layer built for a test is handed where the test is not about
 * the cache itself, so that it runs over the real one, as in a run.
 */
export const roomy = await testCache({ budget: 2 ** 30, segmentBytes: 64 << 20 });

let spaces = 0;

/**
 * A space of `roomy` no other made here shares, so that what one test keeps
 * is not another's hit.
 *
 * @param {string} name @param {{ onlyCopy?: boolean, idle?: 'go' | 'stay' }} [options]
 */
export const freshSpace = (name, options)=>roomy.api.space(`${name}/${++spaces}`, options);

/**
 * The scratches `testScratch` handed out by name, oldest first: a test's backend
 * lives for one test and keeps its scratch (a uniform ring's 4 MiB copy) for
 * its life, and a file of them would otherwise fill `roomy`.
 *
 * @type {Map<string, import('./scratch.js').Scratch[]>}
 */
const scratchesOut = new Map();

/** Scratches of a name out at once, at most: past them the oldest is let go of. */
const SCRATCHES_AT_ONCE = 64;
/**
 * And of a buffer each: a device has hundreds alive, and the room of one let go of under it is
 * another's next; a test's devices let go of by nobody have a megabyte each, and must end too.
 */
const BUFFERS_AT_ONCE = 512;

/**
 * A scratch of `roomy`'s, as a layer's are of the run's cache: the oldest
 * of those out let go of past `SCRATCHES_AT_ONCE` (its next `bytes` holds
 * anew), so a file of tests holds a bounded part of the cache.
 *
 * @param {string} name @returns {import('./scratch.js').Scratch}
 */
export const testScratch = name=>{
    const one = roomy.api.scratch(name);
    const out = scratchesOut.get(name) ?? [];
    scratchesOut.set(name, out);
    while (out.length >= (name === 'webgpu/dynamic-buffer' ? BUFFERS_AT_ONCE : SCRATCHES_AT_ONCE))
    {
        out.shift()?.release();
    }
    out.push(one);
    return one;
};

/**
 * What a device that draws is handed from `roomy`: names of its own for the texels it keeps, and
 * the cache's scratches and holds. And for Direct3D 7 to 9 the renderer in JavaScript, which only
 * tests draw by.
 */
export const deviceRooms = ()=>({
    direct3dRenderer,
    texelCache: /** @type {NonNullable<ReturnType<typeof roomy.api.owner>>} */ (
        roomy.api.owner('texels')),
    scratches: testScratch,
    holds: (/** @type {string} */ name, /** @type {number} */ length)=>roomy.api.hold(name, length),
});

/** Memory an object keeps for its life, held in `roomy` (the cache's `hold`). */
export const testHold = (/** @type {string} */ name, /** @type {number} */ length)=>
    roomy.api.hold(name, length);
