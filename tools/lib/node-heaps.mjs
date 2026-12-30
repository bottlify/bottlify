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
import { MAIN } from './thread-kinds.mjs';

export { MAIN };

/**
 * Follows every worker made from here on; nothing is sampled before `begin`.
 * @param {{ interval?: number, answerMs?: number, alive?: boolean,
 *     mayEnd?: (name: string) => boolean }} [options]  `alive`: only
 *     what is still held when a window closes, collected first; `interval`: the bytes between
 *     two samples, 1064 telling boxed numbers from objects; `answerMs`: how long a worker may
 *     take to answer - one in a native call answers once that returns; `mayEnd`: a worker that
 *     ends in a window is no loss, as one let go of once it is out of work
 */
export async function sampleHeaps({ interval = 1064, answerMs = 5000, alive = false,
    mayEnd = ()=>false } = {})
{
    const session = new Session();
    session.connect();
    /** @type {Map<string, string>} */
    const workers = new Map();
    /** Workers that ended in the window, what they allocated unread. @type {string[]} */
    const ended = [];
    let open = false;
    /** @type {Map<number, (answer: any) => void>} */
    const asked = new Map();
    let last = 0;
    const sampling = { samplingInterval: interval, includeObjectsCollectedByMajorGC: !alive,
        includeObjectsCollectedByMinorGC: !alive };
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
        // Handled in the order sent; one that failed fails its reading too.
        if (open)
        {
            ask(sessionId, 'HeapProfiler.startSampling', sampling).catch(()=>{});
        }
        ask(sessionId, 'Runtime.runIfWaitingForDebugger').catch(()=>{});
    });
    on('NodeWorker.detachedFromWorker', ({ params })=>{
        const name = workers.get(params.sessionId) ?? params.sessionId;
        if (open && !mayEnd(name))
        {
            ended.push(name);
        }
        workers.delete(params.sessionId);
    });
    await session.post('NodeWorker.enable', { waitForDebuggerOnStart: true });
    /** @param {string} method @param {any} [params] */
    const askAll = (method, params)=>Promise.all([...workers].map(async([worker, name])=>
        ({ name, answer: await ask(worker, method, params) })));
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
            if (alive)
            {
                await askAll('HeapProfiler.collectGarbage');
                await session.post('HeapProfiler.collectGarbage');
            }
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
