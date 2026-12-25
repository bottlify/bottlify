/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The tab's account taken from a run going on (`tab-account.mjs`): what the page says of itself,
 * the browser's dump at the same moment, then the heaps of the two threads that hold the engine,
 * one after the other. The page loads the source as it is written, so a script is a module.
 */

import { readFileSync } from 'node:fs';
import { heapByModule } from '../read/heap-by-module.mjs';
import { dumpMemory } from './memory-dump.mjs';
import { heapSnapshot } from './profile.mjs';
import { accountedOf, tabAccount, tabLines } from './tab-account.mjs';

const BOTTLE = 'the bottle';
/** The threads read by module, by their script. @type {[string, RegExp][]} */
const THREADS = [['engine\'s thread', /\/game\/worker\.js/],
    ['graphics worker', /graphics\.worker\.js/]];

/**
 * @param {{ cdp: import('./cdp.mjs').CdpEndpoint, sessionId: string,
 *     page: { session: string, workers: Map<string, string> }, path: string }} run
 *     `path`: what the files left beside the report begin with
 * @returns {Promise<string[]>}
 */
export async function takeTab({ cdp, sessionId, page, path }){
    const ask = ()=>cdp.send('Runtime.evaluate', { awaitPromise: true, returnByValue: true,
        expression: 'window.__bottlify__.tabHeld()' }, sessionId, 120_000);
    // The graphics worker says what it holds in an answer that comes after an ask, a busy one's
    // later: a run without one is not waited for longer.
    let answer = await ask();
    for (let tries = 0; tries < 10 && answer.result?.value && !answer.result.value.gpu; tries++)
    {
        await new Promise(done=>setTimeout(done, 1000));
        answer = await ask();
    }
    const { result, exceptionDetails } = answer;
    /** @type {any} */
    const held = result?.value ?? null;
    if (held === null || 'error' in held)
    {
        throw new Error(held?.error ?? exceptionDetails?.exception?.description
            ?? 'the page has no run to account for (it needs --worker)');
    }
    const processes = await dumpMemory(cdp, `${path}-memory.json`, { session: page.session,
        workers: page.workers, memories: [{ name: BOTTLE, bytes: held.length }] });
    const heaps = [];
    for (const [thread, script] of THREADS)
    {
        const [session] = [...page.workers].find(([, url])=>script.test(url)) ?? [];
        if (session === undefined)
        {
            throw new Error(`no ${thread}`);
        }
        const file = `${path}-${thread.replace(/\W+/g, '-')}.heapsnapshot`;
        if (!await heapSnapshot(cdp, session, file))
        {
            throw new Error(`the ${thread} gave no heap snapshot`);
        }
        const { modules } = heapByModule(JSON.parse(readFileSync(file, 'utf8')), url=>(url
            ? { lines: [{ line: 0, module: new URL(url).pathname }], names: new Map() } : null));
        heaps.push({ thread, modules });
    }
    const largest = (/** @type {string} */ name)=>processes.filter(one=>one.name.startsWith(name))
        .sort((a, b)=>(b.footprint ?? 0) - (a.footprint ?? 0))[0];
    const renderer = largest('Renderer');
    return [...tabLines(tabAccount(accountedOf(renderer), held, heaps, BOTTLE,
        renderer.accounted?.isolates ?? []), held, largest('GPU')?.footprint ?? null),
    `files: ${path}-*`];
}
