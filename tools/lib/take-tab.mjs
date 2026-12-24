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
    // The graphics worker says what it holds in an answer that comes after the first ask.
    await ask();
    await new Promise(done=>setTimeout(done, 1000));
    const { result, exceptionDetails } = await ask();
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
        /** @type {Map<number, string>} */
        const scripts = new Map();
        /** @param {any} parsed @param {string} [from] */
        const named = (parsed, from)=>{
            if (from === session)
            {
                scripts.set(Number(parsed.scriptId), String(parsed.url));
            }
        };
        const off = cdp.on('Debugger.scriptParsed', named);
        const file = `${path}-${thread.replace(/\W+/g, '-')}.heapsnapshot`;
        await cdp.send('Debugger.enable', {}, session, 60_000);
        // Not left on: a function runs slower where a debugger may ask.
        await cdp.send('Debugger.disable', {}, session);
        off();
        if (!await heapSnapshot(cdp, session, file))
        {
            throw new Error(`the ${thread} gave no heap snapshot`);
        }
        const { modules } = heapByModule(JSON.parse(readFileSync(file, 'utf8')), id=>{
            const url = scripts.get(id);
            return url ? { lines: [{ line: 0, module: new URL(url).pathname }],
                names: new Map() } : null;
        });
        heaps.push({ thread, modules });
    }
    const largest = (/** @type {string} */ name)=>processes.filter(one=>one.name.startsWith(name))
        .sort((a, b)=>(b.footprint ?? 0) - (a.footprint ?? 0))[0];
    const renderer = largest('Renderer');
    return [...tabLines(tabAccount(accountedOf(renderer), held, heaps, BOTTLE,
        renderer.accounted?.isolates ?? []), held, largest('GPU')?.footprint ?? null),
    `files: ${path}-*`];
}
