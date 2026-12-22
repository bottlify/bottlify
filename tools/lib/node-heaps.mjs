/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * V8's sampling heap profiler on every thread of a node run - this one and each worker,
 * caught before its first instruction - garbage included, read while they run: what
 * was allocated between `begin` and `end` is `heapSites(end, begin)` (`heap-sites.mjs`).
 * The workers are reached through this thread's inspector and are not changed.
 */

import { Session } from 'node:inspector/promises';

/** This thread's name among the readings. */
export const MAIN = 'main';

/**
 * Samples this thread and every worker made from here on.
 * @param {{ interval?: number, answerMs?: number }} [options]  `interval`: the bytes between
 *     two samples; `answerMs`: how long a worker may take to answer - one in a native call
 *     answers once that returns
 */
export async function sampleHeaps({ interval = 512, answerMs = 5000 } = {}){
    const session = new Session();
    session.connect();
    /** @type {Map<string, string>} */
    const workers = new Map();
    /** Workers that ended with what they allocated since the start unread. @type {string[]} */
    const ended = [];
    /** @type {Map<number, (answer: any) => void>} */
    const asked = new Map();
    let last = 0;
    const sampling = { samplingInterval: interval, includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: true };
    /** @param {string} worker @param {string} method @param {any} [params] @returns {Promise<any>} */
    const ask = (worker, method, params = {})=>new Promise((resolve, reject)=>{
        const id = ++last;
        const name = workers.get(worker);
        const timer = setTimeout(()=>{
            asked.delete(id);
            reject(new Error(`not measured: ${name} did not answer in ${answerMs} ms`));
        }, answerMs);
        asked.set(id, answer=>{
            clearTimeout(timer);
            asked.delete(id);
            if (answer.error)
            {
                reject(new Error(`not measured: ${name}: ${answer.error.message}`));
                return;
            }
            resolve(answer.result);
        });
        session.post('NodeWorker.sendMessageToWorker', { sessionId: worker,
            message: JSON.stringify({ id, method, params }) }).catch(reject);
    });
    session.on('NodeWorker.receivedMessageFromWorker', ({ params })=>{
        const answer = JSON.parse(params.message);
        asked.get(answer.id)?.(answer);
    });
    session.on('NodeWorker.attachedToWorker', ({ params })=>{
        const { sessionId, workerInfo } = params;
        workers.set(sessionId, workerInfo.title.replace(/^\[worker \d+\] ?/, '') || workerInfo.url);
        // Handled in the order sent; one that failed fails its reading too.
        ask(sessionId, 'HeapProfiler.enable').catch(()=>{});
        ask(sessionId, 'HeapProfiler.startSampling', sampling).catch(()=>{});
        ask(sessionId, 'Runtime.runIfWaitingForDebugger').catch(()=>{});
    });
    session.on('NodeWorker.detachedFromWorker', ({ params })=>{
        ended.push(workers.get(params.sessionId) ?? params.sessionId);
        workers.delete(params.sessionId);
    });
    await session.post('NodeWorker.enable', { waitForDebuggerOnStart: true });
    await session.post('HeapProfiler.enable');
    await session.post('HeapProfiler.startSampling', sampling);
    const mine = async()=>({ name: MAIN,
        profile: (await session.post('HeapProfiler.getSamplingProfile')).profile });
    const theirs = ()=>{
        if (ended.length > 0)
        {
            throw new Error(`not measured: ${ended.join(', ')} ended before it was read`);
        }
        return Promise.all([...workers].map(async([worker, name])=>({ name,
            profile: (await ask(worker, 'HeapProfiler.getSamplingProfile')).profile })));
    };
    return {
        /**
         * Every thread's profile so far, the samplers left running: a window's beginning.
         * This thread's is taken last, what reading the workers' allocated here before it.
         * @returns {Promise<{ name: string, profile: any }[]>}
         */
        async begin(){
            const of = await theirs();
            return [await mine(), ...of];
        },
        /** The same at a window's end, this thread's taken first for the same reason. */
        async end(){
            const own = await mine();
            return [own, ...await theirs()];
        },
        /** Ends the sampling and lets the workers go. */
        stop: ()=>session.disconnect(),
    };
}
