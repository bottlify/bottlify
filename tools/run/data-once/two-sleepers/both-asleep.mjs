/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two threads asleep for each other: one serves a channel and waits for room in a ring; the other
 * reads that ring, and asks the channel a thousand times before it frees any. Says what an ask
 * took, and fails where the median is a poll's and not a ring's.
 *
 *     CELLAR=<a checkout's src/index.js> node both-asleep.mjs
 */

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const { createChannel, createRingMemory, openClient, openRing, openServer, serveWhileWaiting }
    = await import(process.env.CELLAR ?? '@bottlify/cellar');
const ASKS = 1000;
/** Of a wake, which takes some 0.02 ms; a poll of 1 ms gives 1.12. */
const MOST_MS = 0.3;

if (isMainThread)
{
    const memory = new WebAssembly.Memory({ initial: 32, maximum: 64, shared: true });
    const channel = createChannel({ memory, at: 65536, slots: 4, slotBytes: 256 });
    const ring = createRingMemory({ capacity: 4096, memory, at: 262144 });
    const ended = ['waits for room', 'asks'].map(role=>new Promise((resolve, reject)=>{
        new Worker(new URL(import.meta.url), { workerData: { role, channel, ring } })
            .on('message', resolve).on('error', reject);
    }));
    const [served, median] = await Promise.all(ended);
    console.log(`${served} served by the thread asleep for room, ${median.toFixed(3)} ms an ask`);
    process.exit(served === ASKS && median < MOST_MS ? 0 : 1);
}
else if (workerData.role === 'asks')
{
    const client = openClient(workerData.channel);
    const ring = openRing(workerData.ring);
    // The other fills the ring first, and sleeps.
    await new Promise(resolve=>{ setTimeout(resolve, 200); });
    const took = Array.from({ length: ASKS }, ()=>{
        const since = performance.now();
        client.ask(new Uint8Array(16));
        return performance.now() - since;
    });
    ring.close();
    parentPort?.postMessage(took.sort((a, b)=>a - b)[ASKS >> 1]);
}
else
{
    const server = openServer(workerData.channel);
    const { record } = openRing(workerData.ring);
    let served = 0;
    serveWhileWaiting(()=>{
        server.waiting() > 0 && server.serve(request=>{
            served++;
            return request;
        });
    });
    try
    {
        for (;;)
        {
            record.reserveWaiting(1000, Infinity, 1000);
            record.wrote(1000);
            record.end();
        }
    }
    catch (e){
        if (/** @type {Error} */ (e).name !== 'RingClosed')
        {
            throw e;
        }
    }
    parentPort?.postMessage(served);
}
