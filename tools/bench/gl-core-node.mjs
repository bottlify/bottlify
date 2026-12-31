/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** One V8 process per replay. The heap profiler never runs in a timed process. */
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { Session } from 'node:inspector/promises';
import { playGL } from './gl-core-play.mjs';

const [, , file, mode] = process.argv;
const settle = async(turns = 2)=>{
    for (let i = 0; i < turns; i++)
    {
        await new Promise(done=>setImmediate(done));
    }
};

/**
 * Charge allocations whose JS caller is the graphics layer, including the objects
 * subsequently collected. Exclude capture decoding and the stand-in GPU's own work.
 * @param {any} node @param {boolean} [graphics]
 * @returns {number}
 */
function sampled(node, graphics = false){
    const { url } = node.callFrame;
    if (/\/fake-device[^/]*\.js$/.test(url))
    {
        return 0;
    }
    const here = !url || url.startsWith('node:') ? graphics
        : url.includes('/layers/graphics/') && !url.includes('/remote/capture');
    let bytes = here ? node.selfSize : 0;
    for (const child of node.children)
    {
        bytes += sampled(child, here);
    }
    return bytes;
}

const session = new Session();
let allocated = 0;
let heap = 0;
const hooks = mode === 'heap' ? {
    begin: async()=>{
        session.connect();
        await session.post('HeapProfiler.enable');
        await session.post('HeapProfiler.startSampling', { samplingInterval: 256,
            includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
    },
    end: async()=>{
        const { profile } = await session.post('HeapProfiler.stopSampling');
        session.disconnect();
        allocated = sampled(profile.head);
    },
} : {
    end: async()=>{
        if (mode === 'time')
        {
            global.gc?.();
            heap = process.memoryUsage().heapUsed;
        }
    },
};
const result = await playGL(createReadStream(file).pipe(createGunzip({ chunkSize: 1 << 20 })),
    { mode, settle, ...hooks });
console.log(JSON.stringify({ ...result, mode, heap, allocated }));
