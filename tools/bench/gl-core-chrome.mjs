/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { setTimeout as wait } from 'node:timers/promises';
import { launch, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';
import { serveReplay } from './gl-core-browser.mjs';

/**
 * CDP gives locations in the single worker bundle. Recover the original JS functions
 * before charging their allocations. A native built-in inherits its caller's site.
 * @param {any} profile @param {Pick<import('node:module').SourceMap, 'findEntry'>} source
 */
export function graphicsProfile(profile, source){
    const sites = new Map();
    let control = 0;
    let allocated = 0;
    let total = 0;
    /** @param {any} node @param {string} caller @param {boolean} fake */
    const visit = (node, caller, fake)=>{
        const { url, lineNumber, columnNumber, functionName } = node.callFrame;
        let site = caller;
        if (url)
        {
            site = '';
            if (url.endsWith('/play.js') && lineNumber >= 0)
            {
                const entry = source.findEntry(lineNumber, Math.max(0, columnNumber));
                if ('originalSource' in entry)
                {
                    const path = entry.originalSource.split('/layers/graphics/')[1];
                    if (path && !path.startsWith('remote/capture'))
                    {
                        site = `${path}:${entry.originalLine + 1} ${functionName}`;
                    }
                }
            }
        }
        const device = fake || site.includes('/fake-device');
        const bytes = node.selfSize;
        total += bytes;
        if (site.startsWith('opengl/allocation-control.fixture.js:'))
        {
            control += bytes;
        }
        else if (bytes && site && !device)
        {
            allocated += bytes;
            sites.set(site, (sites.get(site) ?? 0) + bytes);
        }
        for (const child of node.children)
        {
            visit(child, site, device);
        }
    };
    visit(profile.head, '', false);
    if (!control)
    {
        throw new Error('Chrome allocation control missing from the worker profile');
    }
    return { allocated, allocationProfile: { control, total,
        sites: Object.fromEntries([...sites].sort((a, b)=>b[1] - a[1])) } };
}

/** @param {string} file @param {boolean} diagnostics */
export async function chromeReplay(file, diagnostics){
    const page = await serveReplay(file, true, diagnostics);
    const browser = await launch().catch(e=>{
        page.close();
        throw e;
    });
    const cdp = new CdpEndpoint(browser.browserWs);
    const close = async()=>{
        cdp.close();
        page.close();
        await shutdown(browser);
    };
    try
    {
        await cdp.open();
        const { sessionId } = await openPage(cdp, page.url);
        const source = page.source;
        if (!source)
        {
            throw new Error('no worker source map');
        }
        /** @param {string} expression */
        const evaluate = async expression=>{
            const reply = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true,
                returnByValue: true }, sessionId, 300000);
            if (reply.exceptionDetails)
            {
                throw new Error(reply.exceptionDetails.exception?.description ?? 'page error');
            }
            return reply.result.value;
        };
        for (let i = 0; !await evaluate('typeof window.run === "function"'); i++)
        {
            if (i === 100)
            {
                throw new Error('Chrome replay page did not load');
            }
            await wait(50);
        }
        let worker = '';
        cdp.on('Target.attachedToTarget', (event, parent)=>{
            if (parent === sessionId && event.targetInfo.type === 'worker')
            {
                worker = event.sessionId;
            }
        });
        /** @param {string} method @param {any} [options] */
        const ask = (method, options = {})=>cdp.send(method, options, worker);
        const heap = async()=>Number((await ask('Runtime.getHeapUsage')).usedSize);
        /** @param {string} mode */
        const run = async mode=>{
            worker = '';
            if (mode === 'heap')
            {
                await cdp.send('Target.setAutoAttach', { autoAttach: true,
                    waitForDebuggerOnStart: false, flatten: true }, sessionId);
            }
            const next = async(/** @type {string} */ start)=>{
                const message = await evaluate(start + '; window.next()');
                if (message.error)
                {
                    throw new Error(message.error);
                }
                return message;
            };
            const first = await next(`window.run(${JSON.stringify(mode)})`);
            if (mode !== 'heap')
            {
                return first.result;
            }
            if (!worker || first.phase !== 'begin')
            {
                throw new Error('missing Chrome worker at capture mark');
            }
            await ask('HeapProfiler.enable');
            await ask('HeapProfiler.collectGarbage');
            const workerHeapAtMark = await heap();
            await ask('HeapProfiler.startSampling', { samplingInterval: 256,
                includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
            if ((await next('window.resume()')).phase !== 'end')
            {
                throw new Error('missing end of Chrome profile');
            }
            const { profile } = await ask('HeapProfiler.stopSampling');
            const workerHeapBeforeGC = await heap();
            await ask('HeapProfiler.collectGarbage');
            const workerHeapAfterGC = await heap();
            const { result } = await next('window.resume()');
            return { ...result, ...graphicsProfile(profile, source),
                workerHeapAtMark, workerHeapBeforeGC, workerHeapAfterGC };
        };
        return { version: (await cdp.send('Browser.getVersion')).product, run, close };
    }
    catch (e){
        await close();
        throw e;
    }
}
