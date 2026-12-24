/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The shared headed browser a person is using (CDP on port 9333), and the
 * launcher tab in it: what every script in this folder attaches to.
 *
 * A worker is reached through the page's auto-attach, not by attaching to the
 * worker's target directly: a cross-origin-isolated page runs its workers in a
 * process of its own, and a direct attach there answers nothing.
 *
 * `CDP_PORT=driver` attaches to the browser `drive.mjs` keeps up instead, found
 * through the DevToolsActivePort file of its profile (`DRIVE_PROFILE`,
 * dbg/chrome-profile by default).
 */
import { readFileSync } from 'node:fs';
import { CdpEndpoint } from './cdp.mjs';

const driverProfile = process.env.DRIVE_PROFILE ?? 'dbg/chrome-profile';
export const PORT = Number(process.env.CDP_PORT === 'driver'
    ? readFileSync(`${driverProfile}/DevToolsActivePort`, 'utf8').split('\n')[0]
    : process.env.CDP_PORT ?? 9333);

/**
 * @param {string} [match]  Text the launcher tab's URL contains: the local launcher's
 *     port unless CDP_TAB names another, the published site's host for one.
 */
export async function connect(match = process.env.CDP_TAB ?? '5180'){
    const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
    const cdp = new CdpEndpoint(version.webSocketDebuggerUrl);
    await cdp.open();
    const { targetInfos } = await cdp.send('Target.getTargets');
    const page = targetInfos.find((/** @type {any} */ t)=>t.type === 'page' && t.url.includes(match));
    if (!page)
    {
        throw new Error(`no tab whose address contains ${match}`);
    }
    const { sessionId } = await cdp.send('Target.attachToTarget',
        { targetId: page.targetId, flatten: true });
    /** @param {string} expression */
    const evaluate = async expression=>{
        const answer = await cdp.send('Runtime.evaluate',
            { expression, returnByValue: true, awaitPromise: true }, sessionId);
        if (answer.exceptionDetails)
        {
            throw new Error(answer.exceptionDetails.exception?.description
                ?? answer.exceptionDetails.text);
        }
        return answer.result?.value;
    };
    /**
     * The page's workers, each with its script URL, and the workers they made
     * in turn: the engine's worker starts the graphics worker and the
     * executors itself, and only an attach inside its session reaches them.
     *
     * @returns {Promise<{ sessionId: string, url: string }[]>}
     */
    const workers = async()=>{
        /** @type {{ sessionId: string, url: string }[]} */
        const found = [];
        cdp.on('Target.attachedToTarget', (/** @type {any} */ params)=>{
            if (params.targetInfo?.type === 'worker')
            {
                found.push({ sessionId: params.sessionId, url: String(params.targetInfo.url) });
                cdp.send('Target.setAutoAttach',
                    { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
                    params.sessionId).catch(()=>{});
            }
        });
        await cdp.send('Target.setAutoAttach',
            { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
        await new Promise(resolve=>setTimeout(resolve, 1500));
        return found;
    };
    /**
     * The engine's own worker, or the first worker when none is named so. Of
     * several -- a run restarted on the page can leave the last one's alive and
     * idle -- the newest, the last the page attaches.
     */
    const engineWorker = async()=>{
        const all = await workers();
        return all.filter(worker=>/engine\.worker/.test(worker.url)).at(-1) ?? all[0] ?? null;
    };
    /**
     * Every worker with the name the instruments print it by (`workerLabels`):
     * its own name (`self.name`, an executor's index), and the threads the
     * scheduler last placed on that executor, from each process's kernel.
     *
     * @returns {Promise<{ sessionId: string, url: string, label: string, threads: string[] }[]>}
     */
    const namedWorkers = async()=>{
        const all = await workers();
        const named = [];
        for (const worker of all)
        {
            const answer = await cdp.send('Runtime.evaluate',
                { expression: 'self.name', returnByValue: true }, worker.sessionId).catch(()=>null);
            named.push({ ...worker, name: String(answer?.result?.value ?? '') });
        }
        const placed = JSON.parse(await evaluate(PLACED).catch(()=>'{}'));
        return workerLabels(named, placed);
    };
    return { cdp, sessionId, evaluate, workers, engineWorker, namedWorkers };
}

/** The threads each process's scheduler last placed, by executor index. */
const PLACED = `(async()=>{
    const app = window.__bottlify__.app;
    const ids = [...new Set(((await app.debug?.processes?.()) ?? []).map(one=>one.id))];
    const all = ids.length > 0 ? await Promise.all(ids.map(id=>app.debug.diagnosticsOf(id)))
        : [await app.debug.tables()];
    const by = {};
    for (const d of all)
    {
        const kernel = (Array.isArray(d) ? d.find(x=>x.name === 'kernel') : d?.kernel)?.metrics;
        for (const line of kernel?.recentPlacements ?? [])
        {
            const m = /^(\\S+)>(\\d+) /.exec(String(line));
            if (m && !(by[m[2]] ??= []).includes(m[1])) by[m[2]].push(m[1]);
        }
    }
    return JSON.stringify(by);
})()`;

/**
 * A name for each worker: its script's (`engine`, `process`, `executor`,
 * `translator`, `graphics`, `log`), numbered in the order the page attached
 * them where there are several; an executor that names itself (`executor e2`)
 * by that, with the threads placed on that index. Indexes are each process's
 * own, so with two processes on executors the threads of both are listed.
 *
 * @param {{ sessionId: string, url: string, name?: string }[]} workers
 * @param {Record<string, string[]>} placed  thread names by executor index
 */
export function workerLabels(workers, placed){
    /** @param {string} url */
    const base = url=>url.split('/').pop()?.replace(/(\.worker)?\.js.*$/, '') || 'worker';
    /** @type {Map<string, number>} */
    const many = new Map();
    for (const worker of workers)
    {
        many.set(base(worker.url), (many.get(base(worker.url)) ?? 0) + 1);
    }
    /** @type {Map<string, number>} */
    const seen = new Map();
    return workers.map(worker=>{
        const kind = base(worker.url);
        const nth = (seen.get(kind) ?? 0) + 1;
        seen.set(kind, nth);
        const index = /^executor e(\d+)$/.exec(worker.name ?? '')?.[1];
        const label = index !== undefined ? `executor-e${index}`
            : (many.get(kind) ?? 0) > 1 ? `${kind}#${nth}` : kind;
        return { sessionId: worker.sessionId, url: worker.url, label,
            threads: index !== undefined ? placed[index] ?? [] : [] };
    });
}
