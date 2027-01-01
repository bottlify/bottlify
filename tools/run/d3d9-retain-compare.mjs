/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** node tools/run/d3d9-retain-compare.mjs [--safari=PORT] [--batch-submits] */
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';

const batchSubmits = process.argv.includes('--batch-submits');
const run = "import('/compare.js').then(m=>m.run(" + batchSubmits + '))';
const baseline = process.argv.find(arg=>arg.startsWith('--baseline='));
const page = baseline ? './d3d9-retain-perf.mjs' : './d3d9-retain-page.mjs';
const bundle = await build({ bundle: true, format: 'esm', platform: 'browser', write: false,
    external: ['node:fs/promises'],
    entryPoints: [fileURLToPath(new URL(page, import.meta.url))] });
const wasm = readFileSync(new URL('../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm',
    import.meta.url));
const csp =
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self';"
        + " object-src 'none'; base-uri 'none'";
/** @type {Map<string, any[]>} */
const files = new Map([
    ['/', ['text/html', '<!doctype html><title>D3D9 WebGPU comparison</title><body>']],
    ['/compare.js', ['text/javascript', bundle.outputFiles[0].contents]],
    ['/d3d9.wasm', ['application/wasm', wasm]],
]);
if (baseline)
{
    const origin=resolve(baseline.slice('--baseline='.length));
    const base=await build({ bundle: true, format: 'esm', platform: 'browser', write: false,
        stdin: { contents: readFileSync(new URL(page, import.meta.url), 'utf8'),
            resolveDir: resolve(origin, 'tools/run') } });
    const binary=
        readFileSync(resolve(origin, 'modules/core/src/layers/graphics/d3d9-core/d3d9.wasm'));
    if (!binary.equals(wasm))
    {
        throw new Error('Benchmark requires identical wasm');
    }
    files.set('/baseline.js', ['text/javascript', base.outputFiles[0].contents]);
}
/** @type {any} */
const server = createServer((/** @type {any} */ request, response)=>{
    const file = files.get(request.url);
    if (!file)
    {
        response.writeHead(404).end();
        return;
    }
    response.writeHead(200,
        { 'Content-Type': file[0], 'Content-Security-Policy': csp,
            'Cross-Origin-Opener-Policy': 'same-origin',
            'Cross-Origin-Embedder-Policy': 'require-corp', 'Cache-Control': 'no-store' }).end(
        file[1]);
});
await new Promise((done, reject)=>server.once('error', reject).listen(0, '127.0.0.1', done));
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
    browser = await launchWithGpu({ headed: false,
        hardware: !process.argv.includes('--software') });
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
        await new Promise(done=>setTimeout(done, 50));
    }
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
        expression: run, awaitPromise: true,
        returnByValue: true,
    }, sessionId, 60000);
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
    const report = option ? await safari(url, Number(option.slice(9)))
        : await chrome(url);
    console.log(JSON.stringify({ csp, ...report }, null, 2));
    if (report.errors.length
        || report.results.some((/** @type {any} */ row)=>row.different || row.differentBytes))
    {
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
