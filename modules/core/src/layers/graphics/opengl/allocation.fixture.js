/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { Session } from 'node:inspector/promises';

/**
 * Bytes `work` allocated, by V8's sampling heap profiler with the objects the
 * collector took meanwhile counted too: what a draw path leaves for the
 * collector, which a heap snapshot after it no longer shows. Sampled, so a
 * figure is a multiple of about `interval`; a path that allocates nothing
 * comes out at nothing or a sample or two.
 *
 * With `windows` above one, `work` is measured that many times and the least answers:
 * code still being optimised allocates where its optimised form does not, and on a
 * loaded machine the compiler may not have finished by the first window. What a path
 * makes at every call it makes in every window; what tier-up makes, not in the last.
 *
 * @param {() => unknown} work  awaited where it answers a promise
 * @param {{ interval?: number, within?: string, windows?: number }} [options]  `within`:
 *     only what functions of files whose URL holds it made themselves
 * @returns {Promise<number>}
 */
export async function bytesAllocatedBy(work, options = {}){
    const { interval = 1024, within = '', windows = 1 } = options;
    const session = new Session();
    session.connect();
    try
    {
        await session.post('HeapProfiler.enable');
        let least = Infinity;
        for (let window = 0; window < windows && least > 0; window++)
        {
            await session.post('HeapProfiler.startSampling', { samplingInterval: interval,
                includeObjectsCollectedByMajorGC: true,
                includeObjectsCollectedByMinorGC: true });
            await work();
            const { profile } = await session.post('HeapProfiler.stopSampling');
            let bytes = 0;
            /** @param {any} node */
            const walk = node=>{
                if (node.callFrame.url.includes(within))
                {
                    bytes += node.selfSize;
                }
                node.children.forEach(walk);
            };
            walk(profile.head);
            least = Math.min(least, bytes);
        }
        return least;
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
 * @param {{ interval?: number, within?: string }} [options]  as `bytesAllocatedBy` takes it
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
