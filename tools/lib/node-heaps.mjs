/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * V8's sampling heap profiler on every thread of a node run - this one and each worker,
 * caught before its first instruction - garbage included, over windows of the run: what
 * each thread allocated between `begin` and `end`. The workers are reached through this
 * thread's inspector and are not changed.
 */

import { Session } from 'node:inspector/promises';

/** This thread's name among the readings. */
export const MAIN = 'main';

/**
 * This thread's inspector and that of every worker made from here on, each caught before its
 * first instruction and named.
 *
 * @param {{ answerMs?: number, attached?: (ask: (method: string, params?: any) => Promise<any>) =>
 *     void, left?: (name: string) => void }} [options]  `attached`: asked of a worker before it
 *     runs, in the order sent; `left`: one that ended; `answerMs`: how long a worker may take to
 *     answer - one in a native call answers once that returns
 */
export async function followThreads({ answerMs = 5000, attached, left } = {}){
    const session = new Session();
    session.connect();
    /** @type {Map<string, string>} */
    const workers = new Map();
    /** @type {Map<number, (answer: any) => void>} */
    const asked = new Map();
    let last = 0;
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
    /**
     * Node hands an event over in the midst of the code that runs, its own as well, and a
     * handler that clears a timer there breaks node's queue of them: handled once that code
     * has ended, in the order they came.
     *
     * @param {any} event @param {(message: any) => void} handle
     */
    const on = (event, handle)=>session.on(event, message=>
        queueMicrotask(()=>handle(message)));
    on('NodeWorker.receivedMessageFromWorker', ({ params })=>{
        const answer = JSON.parse(params.message);
        asked.get(answer.id)?.(answer);
    });
    on('NodeWorker.attachedToWorker', ({ params })=>{
        const { sessionId, workerInfo } = params;
        // One opened without a name is titled WorkerThread, and known by its script.
        const title = workerInfo.title.replace(/^\[worker \d+\] ?/, '');
        workers.set(sessionId, title === '' || title === 'WorkerThread'
            ? workerInfo.url.replace(/^.*\//, '') : title);
        attached?.((method, asks)=>ask(sessionId, method, asks));
        ask(sessionId, 'Runtime.runIfWaitingForDebugger').catch(()=>{});
    });
    on('NodeWorker.detachedFromWorker', ({ params })=>{
        left?.(workers.get(params.sessionId) ?? params.sessionId);
        workers.delete(params.sessionId);
    });
    await session.post('NodeWorker.enable', { waitForDebuggerOnStart: true });
    /** @param {string} method @param {any} [params] */
    const askAll = (method, params)=>Promise.all([...workers].map(async([worker, name])=>
        ({ name, answer: await ask(worker, method, params) })));
    return { session, askAll };
}

/**
 * Follows every worker made from here on; nothing is sampled before `begin`.
 * @param {{ interval?: number, answerMs?: number }} [options]  `interval`: the bytes between
 *     two samples, 1064 telling boxed numbers from objects; `answerMs`: `followThreads`'
 */
export async function sampleHeaps({ interval = 1064, answerMs } = {}){
    /** Workers that ended in the window, what they allocated unread. @type {string[]} */
    const ended = [];
    let open = false;
    const sampling = { samplingInterval: interval, includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: true };
    const { session, askAll } = await followThreads({ answerMs,
        attached: ask=>{
            // One that failed fails its reading too.
            if (open)
            {
                ask('HeapProfiler.startSampling', sampling).catch(()=>{});
            }
        },
        left: name=>{
            if (open)
            {
                ended.push(name);
            }
        } });
    // This thread's sampler starts last and stops first, so that what handing over the
    // workers' profiles allocates here is in no window.
    return {
        /** Opens a window: every thread sampled from here. */
        async begin(){
            ended.length = 0;
            open = true;
            await askAll('HeapProfiler.startSampling', sampling);
            await session.post('HeapProfiler.startSampling', sampling);
        },
        /**
         * Closes it: what each thread allocated since `begin`.
         * @returns {Promise<{ name: string, profile: any }[]>}
         */
        async end(){
            const { profile } = await session.post('HeapProfiler.stopSampling');
            open = false;
            if (ended.length > 0)
            {
                throw new Error(`not measured: ${ended.join(', ')} ended before it was read`);
            }
            const of = await askAll('HeapProfiler.stopSampling');
            return [{ name: MAIN, profile },
                ...of.map(({ name, answer })=>({ name, profile: answer.profile }))];
        },
        /**
         * What each thread holds now, after a full collection: its heap's bytes in use, and
         * those of the buffers it holds outside.
         * @returns {Promise<{ name: string, heap: number, buffers: number }[]>}
         */
        async live(){
            await askAll('HeapProfiler.collectGarbage');
            await session.post('HeapProfiler.collectGarbage');
            const of = await askAll('Runtime.getHeapUsage');
            const main = /** @type {any} */ (await session.post('Runtime.getHeapUsage'));
            return [{ name: MAIN, answer: main }, ...of].map(({ name, answer })=>({ name,
                heap: answer.usedSize, buffers: answer.backingStorageSize ?? 0 }));
        },
        /** Lets the workers go. */
        stop: ()=>session.disconnect(),
    };
}

/**
 * Counts every call of every function on each thread, a worker's from its start.
 *
 * @returns {Promise<{ take: () => Promise<{ name: string, scripts: any[] }[]> }>}  `take`: the
 *     calls since it was asked last
 */
export async function countCalls(){
    const counting = { callCount: true, detailed: false };
    const { session, askAll } = await followThreads({ attached: ask=>{
        ask('Profiler.enable').catch(()=>{});
        ask('Profiler.startPreciseCoverage', counting).catch(()=>{});
    } });
    await session.post('Profiler.enable');
    await session.post('Profiler.startPreciseCoverage', counting);
    return {
        async take(){
            const { result } = /** @type {any} */ (
                await session.post('Profiler.takePreciseCoverage'));
            const of = await askAll('Profiler.takePreciseCoverage');
            return [{ name: MAIN, scripts: result },
                ...of.map(({ name, answer })=>({ name, scripts: answer.result }))];
        },
    };
}
