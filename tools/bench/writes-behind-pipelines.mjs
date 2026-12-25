/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How long one write to the GPU stands while pipelines are made, by how they are asked for: the
 * page beside this file, which opens as a file too, run in the browser found here.
 *
 *     node tools/bench/writes-behind-pipelines.mjs [pipelines=300] [writes=300] [kb=1024]
 *         [pause=10] [lines=60] [rounds=3] [arms=engine,dose4]
 */

import { loadavg } from 'node:os';
import { fileURLToPath } from 'node:url';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint } from '../lib/cdp.mjs';
import { isMain } from '../lib/common.mjs';
import { serveStatic } from '../lib/server.mjs';

const PAGE = 'writes-behind-pipelines.html';
const MINUTES = 40;

/** @param {string[]} asked  the page's own words, `name=value` */
async function main(asked){
    const server = await serveStatic({ sandboxDir: fileURLToPath(new URL('./', import.meta.url)),
        srcDir: fileURLToPath(new URL('../../modules/core/src/', import.meta.url)), coi: true });
    const browser = await launchWithGpu().catch(async error=>{
        await server.close();
        throw error;
    });
    const cdp = new CdpEndpoint(browser.browserWs);
    try
    {
        await cdp.open();
        const { targetId } = await cdp.send('Target.createTarget', {
            url: `http://127.0.0.1:${server.port}/sandbox/${PAGE}?${asked.join('&')}` });
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
        const until = Date.now() + MINUTES * 60_000;
        for (;;)
        {
            const { result } = await cdp.send('Runtime.evaluate', { returnByValue: true,
                expression: '({ text: document.getElementById("out")?.textContent,'
                    + ' over: !!window.result?.done || !!window.result?.failed,'
                    + ' failed: window.result?.failed ?? null })' }, sessionId);
            const { text, over, failed } = result.value ?? {};
            if (over || Date.now() > until)
            {
                console.log(text);
                console.log(`load ${loadavg().map(one=>one.toFixed(1)).join(' ')}`);
                if (failed || !over)
                {
                    throw new Error(failed ?? `not done in ${MINUTES} minutes`);
                }
                return;
            }
            await new Promise(resolve=>setTimeout(resolve, 1000));
        }
    }
    finally
    {
        cdp.close();
        await shutdown(browser);
        await server.close();
    }
}

if (isMain(import.meta.url))
{
    await main(process.argv.slice(2));
}
