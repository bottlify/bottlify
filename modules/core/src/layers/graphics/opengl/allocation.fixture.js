/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { Session } from 'node:inspector/promises';

/**
 * Bytes `work` allocated, all of them, by V8's sampling heap profiler with the objects the
 * collector took meanwhile counted too: what a path leaves for the collector, which a heap
 * snapshot after it no longer shows. Sampled, so a figure is a multiple of about `interval`; a
 * path that allocates nothing comes out at nothing or a sample or two. What the test and its
 * fakes make counts: which file made it only `allocation-by-file.fixture.js` can tell.
 *
 * With `windows` above one, `work` is measured that many times and the least answers:
 * code still being optimised allocates where its optimised form does not, and on a
 * loaded machine the compiler may not have finished by the first window. What a path
 * makes at every call it makes in every window; what tier-up makes, not in the last.
 *
 * @param {() => unknown} work  awaited where it answers a promise
 * @param {{ interval?: number, windows?: number }} [options]
 * @returns {Promise<number>}
 */
export async function bytesAllocatedBy(work, options = {}){
    let least = Infinity;
    await profiledWindows(work, options, head=>{
        let bytes = 0;
        /** @param {any} node */
        const walk = node=>{
            bytes += node.selfSize;
            node.children.forEach(walk);
        };
        walk(head);
        least = Math.min(least, bytes);
        return bytes;
    });
    return least;
}

/**
 * Runs `work` under the sampling heap profiler up to `windows` times, and hands `read` the
 * profile's head each time, until it answers that nothing was made.
 *
 * @param {() => unknown} work @param {{ interval?: number, windows?: number }} options
 * @param {(head: any) => number} read
 */
export async function profiledWindows(work, options, read){
    const { interval = 1024, windows = 1 } = options;
    if ('within' in options)
    {
        throw new Error('`within` read nothing where a function was compiled into another'
            + ' file\'s: bytesMadeIn (allocation-by-file.fixture.js)');
    }
    const session = new Session();
    session.connect();
    try
    {
        await session.post('HeapProfiler.enable');
        for (let window = 0, made = Infinity; window < windows && made > 0; window++)
        {
            await session.post('HeapProfiler.startSampling', { samplingInterval: interval,
                includeObjectsCollectedByMajorGC: true,
                includeObjectsCollectedByMinorGC: true });
            await work();
            const { profile } = await session.post('HeapProfiler.stopSampling');
            made = read(profile.head);
            if (made > 0 && window + 1 < windows)
            {
                // Code not compiled yet makes a number on the heap for every fraction it hands on,
                // and windows one right after another left V8's compiler no turn on a loaded
                // machine: six of them read 47 KB of a path that makes nothing.
                await new Promise(resolve=>setTimeout(resolve, 10 * (window + 1)));
            }
        }
    }
    finally
    {
        session.disconnect();
    }
}

/**
 * The bytes `work` allocates once its code is compiled for good: measured until it makes no
 * more than `enough`, or many times over. On a loaded machine the compiler's threads get to it
 * late, and code not compiled yet makes a number on the heap for every fraction it hands on.
 *
 * @param {() => unknown} work @param {number} enough
 * @param {{ interval?: number }} [options]  as `bytesAllocatedBy` takes it
 * @returns {Promise<number>}  the least any measure came to
 */
export async function settledBytes(work, enough, options = {}){
    let least = Infinity;
    for (let round = 0; round < 12 && least > enough; round++)
    {
        if (round > 0)
        {
            await new Promise(resolve=>setTimeout(resolve, 10 * round));
        }
        least = Math.min(least, await bytesAllocatedBy(work, { ...options, windows: 4 }));
    }
    return least;
}
