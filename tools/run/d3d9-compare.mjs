/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** node tools/run/d3d9-compare.mjs [--safari=PORT] [--preview=out.png] [--batch-submits] [--software] */
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';
import { unexpected } from '../lib/known-differences.mjs';

const legacy = process.argv.includes('--legacy');
const page = legacy ? './d3d87-page.mjs' : './d3d9-page.mjs';
const batchSubmits = process.argv.includes('--batch-submits');
/** On a machine with no card: slower many times. */
const software = process.argv.includes('--software');
const run = "import('/compare.js').then(m=>m.run(" + batchSubmits + '))';
const bundle = await build({ bundle: true, format: 'esm', platform: 'browser', write: false,
    external: ['node:fs/promises'],
    entryPoints: [fileURLToPath(new URL(page, import.meta.url))] });
const wasm = readFileSync(new URL('../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm',
    import.meta.url));
/** @type {Map<string, any[]>} */
const files = new Map([
    ['/', ['text/html', '<!doctype html><title>D3D9 WebGPU comparison</title><body>']],
    ['/compare.js', ['text/javascript', bundle.outputFiles[0].contents]],
    ['/d3d9.wasm', ['application/wasm', wasm]],
]);
/** @type {any} */
const server = createServer((/** @type {any} */ request, response)=>{
    const file = files.get(request.url);
    if (!file)
    {
        response.writeHead(404).end();
        return;
    }
    response.writeHead(200, { 'Content-Type': file[0], 'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp', 'Cache-Control': 'no-store' }).end(file[1]);
});
await new Promise((resolve, reject)=>server.once('error', reject).listen(0, '127.0.0.1', resolve));
/** @param {string} url @param {any} port */
async function safari(url, port){
    if (!Number.isInteger(port) || port < 1 || port > 65535)
    {
        throw new RangeError('Expected --safari=PORT');
    }
    /** @param {string} path @param {any} [body] */
    const request = async(path, body)=>{
        const response = await fetch('http://127.0.0.1:' + port + '/session' + path, {
            method: body ? 'POST' : 'DELETE', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body), signal: AbortSignal.timeout(60000),
        });
        const { value } = await response.json();
        if (!response.ok)
        {
            throw new Error(value.message);
        }
        return value;
    };
    const { sessionId, capabilities } = await request('', {
        capabilities: { alwaysMatch: { browserName: 'safari' } } });
    const id = '/' + sessionId;
    try
    {
        await request(id + '/url', { url });
        const reply = await request(id + '/execute/async', {
            script: 'const done=arguments[0]; ' + run
                + ".then(done, e=>done({error:String(e)+'\\n'+e.stack}));",
            args: [],
        });
        if (reply.error)
        {
            throw new Error(reply.error);
        }
        return { version: capabilities.browserVersion, ...reply };
    }
    finally
    {
        await request(id);
    }
}

let browser, /** @type {any} */ cdp;
/** @param {string} url */
async function chrome(url){
    browser = await launchWithGpu({ headed: false, hardware: !software });
    cdp = new CdpEndpoint(browser.browserWs);
    await cdp.open();
    const { sessionId } = await openPage(cdp, url);
    for (let i = 0; i < 100; i++)
    {
        const { result } = await cdp.send('Runtime.evaluate',
            { expression: 'location.href', returnByValue: true }, sessionId);
        if (result.value === url)
        {
            break;
        }
        await new Promise(resolve=>setTimeout(resolve, 50));
    }
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
        expression: run, awaitPromise: true,
        returnByValue: true,
    }, sessionId, software ? 1_200_000 : 60_000);
    if (exceptionDetails)
    {
        throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    return { adapter: browser.adapter, batchSubmits, ...result.value };
}
try
{
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    const option = process.argv.find(arg=>arg.startsWith('--safari='));
    const { preview, ...report } = option ? await safari(url, Number(option.slice(9)))
        : await chrome(url);
    const output = process.argv.find(arg=>arg.startsWith('--preview='));
    if (output)
    {
        writeFileSync(output.slice('--preview='.length), Buffer.from(preview, 'base64'));
    }
    console.log(JSON.stringify(report, null, 2));
    const wrong = unexpected(report.results, report.adapter?.architecture);
    if (wrong.length)
    {
        console.error(wrong.join('\n'));
        process.exitCode = 1;
    }
}
finally
{
    cdp?.close();
    server.close();
    if (browser)
    {
        await shutdown(browser);
    }
}
