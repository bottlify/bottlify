/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The page a gate runs its shaders and scenes in, and the browser and server under it: opened
 * once, asked by function, closed whatever happened. Cross-origin isolated, as the product is
 * served: the engine keeps its memory shared (roadmap/decisions.md A290).
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint } from '../lib/cdp.mjs';
import { serveStatic } from '../lib/server.mjs';

const GATES = fileURLToPath(new URL('.', import.meta.url));
/** The longest one call may take: a batch of patches is 16 s on a software GPU at rest. */
const CALL_MS = 120_000;

/** @typedef {(name: string, ...args: any[]) => Promise<any>} Call  a function the page has, by
 *     name, with arguments JSON holds; answers what it resolves to, and throws what it threw */

/**
 * What the page answered, its own `error` thrown: for a gate that has nothing to say of one.
 *
 * @param {any} answer
 */
export function sound(answer){
    if (answer?.error)
    {
        throw new Error(answer.error);
    }
    return answer;
}

/**
 * The blank page the gates run in, opened and loaded.
 *
 * @param {CdpEndpoint} cdp @param {number} port  a server's with this folder at `at`
 * @param {string} [at]
 * @returns {Promise<((expression: string) => Promise<any>) & { sessionId: string }>} evaluates in
 *     it, a promise waited for; throws what the page threw
 */
export async function openGatePage(cdp, port, at = '/sandbox/'){
    const path = `${at}shader-gate.html`;
    const { targetId } = await cdp.send('Target.createTarget',
        { url: `http://127.0.0.1:${port}${path}` });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    /** @param {string} expression */
    const evaluate = async expression=>{
        const answer = await cdp.send('Runtime.evaluate',
            { expression, awaitPromise: true, returnByValue: true }, sessionId, CALL_MS);
        if (answer.exceptionDetails)
        {
            throw new Error(`the page threw: ${answer.exceptionDetails.exception?.description
                ?? JSON.stringify(answer.exceptionDetails)}`);
        }
        return answer.result.value;
    };
    await cdp.send('Runtime.enable', {}, sessionId);
    // A new target answers on about:blank first, where there is no navigator.gpu.
    for (let tries = 0; await evaluate(`location.pathname === '${path}'`
        + ' && document.readyState === \'complete\'') !== true; tries++)
    {
        if (tries > 100)
        {
            throw new Error('the gate page did not load');
        }
        await new Promise(done=>setTimeout(done, 100));
    }
    return Object.assign(evaluate, { sessionId });
}

/**
 * Opens the page, runs `runners` in it - each puts functions on the page's global - and hands
 * `gate` the way to call them. `--headed` and each `--chrome-flag FLAG` of the command line
 * go to the browser (`--use-webgpu-adapter=swiftshader`: the software adapter);
 * `--adapter hardware` is `launchWithGpu`'s.
 *
 * @template T
 * @param {(string | (() => void))[]} runners  each on its own: nothing of its file is in reach
 *     there; or a page's module built whole (`bundlePage`), its exports put on the global
 * @param {(call: Call, collect: () => Promise<void>) => Promise<T>} gate  `collect`: the page's
 *     garbage collected
 * @param {string[]} [argv]
 * @returns {Promise<T>}
 */
export async function onGatePage(runners, gate, argv = process.argv){
    const server = await serveStatic({ sandboxDir: GATES,
        srcDir: resolve(GATES, '../../modules/core/src'), coi: true });
    /** @type {Awaited<ReturnType<typeof launchWithGpu>> | null} */
    let browser = null;
    /** @type {CdpEndpoint | null} */
    let cdp = null;
    try
    {
        browser = await launchWithGpu({ headed: argv.includes('--headed'),
            extraFlags: argv.flatMap((arg, at)=>(arg === '--chrome-flag' ? [argv[at + 1]] : [])) });
        const opened = cdp = new CdpEndpoint(browser.browserWs);
        await opened.open();
        const evaluate = await openGatePage(opened, server.port);
        for (const runner of runners)
        {
            await evaluate(typeof runner === 'string'
                ? `import(URL.createObjectURL(new Blob([${JSON.stringify(runner)}],`
                    + ' { type: \'text/javascript\' })))'
                    + '.then(made=>void Object.assign(globalThis, made))'
                : `(${runner.toString()})(); null`);
        }
        return await gate(async(name, ...args)=>{
            const given = args.map(arg=>JSON.stringify(arg)).join(', ');
            return JSON.parse(await evaluate(
                `${name}(${given}).then(r => JSON.stringify(r ?? null))`));
        }, async()=>{
            // Twice, a turn apart: what the first let go of may hold more.
            for (let turn = 0; turn < 2; turn++)
            {
                await opened.send('HeapProfiler.collectGarbage', {}, evaluate.sessionId);
                await evaluate('new Promise(done=>setTimeout(done, 100))');
            }
        });
    }
    finally
    {
        cdp?.close();
        if (browser)
        {
            await shutdown(browser);
        }
        await server.close();
    }
}
