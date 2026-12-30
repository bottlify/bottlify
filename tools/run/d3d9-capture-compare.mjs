/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * node tools/run/d3d9-capture-compare.mjs path/to/capture.gz frame [pair.png]
 *
 * `uploads` of each side is what a frame sent the GPU process over the last 60, by kind: calls and
 * KB (`webgpu/ledger.js`). The recording is to be one gzip stream (`zcat a.gz | gzip > b.gz`).
 */
import { build } from 'esbuild';
import { createReadStream, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';
import { liveHooks } from './rust-d3d9-live.mjs';

const [, , capture, number, output] = process.argv;
const passes = process.argv.includes('--passes');
const frame = Number(number);
if (!capture || !(frame > 0) || !Number.isSafeInteger(frame))
{
    throw new Error('Expected file.gz and a positive Present number');
}
/** @param {any} path */
const here = path=>fileURLToPath(new URL(path, import.meta.url));
const core = '../../modules/core/src/layers/graphics/d3d9-core/';
/**
 * A recorded batch runs on the keeper's own thread. Give each played root
 * an owner on that run's Cellar, just as a live root owns its texel space.
 * Without a cache, replay substitutes zeros for every ordered mip upload.
 *
 * @param {string} contents @param {string} before @param {string} after
 */
function replaceHook(contents, before, after){
    if (!contents.includes(before))
    {
        throw new Error('D3D9 capture hook changed: ' + before);
    }
    return contents.replace(before, after);
}

/** @param {boolean} rust */
async function bundle(rust){
    const hooks = { name: 'capture', setup(/** @type {any} */ builder){
        builder.onLoad({ filter: /\/(graphics-play\.mjs|layers\/graphics\/.*\.m?js)$/ }, (/** @type {any} */ { path })=>{
            let contents = readFileSync(path, 'utf8');
            if (path.endsWith('/graphics-play.mjs'))
            {
                const start = contents.indexOf('Object.assign(gpu.device,');
                const end = contents.indexOf('});', start);
                if (start < 0 || !contents.slice(start, end).includes('createSampler'))
                {
                    throw new Error('Test device changed');
                }
                contents = contents.slice(0, start) + contents.slice(end + 3);
                contents = replaceHook(contents, 'import { cacheSpace }',
                    'import { cacheSpace, createCacheModule }');
                contents = replaceHook(contents, 'driven: { borrow,',
                    'driven: { localCache: await createCacheModule().create('
                        + '{ reader: run.reader }), borrow,');
            }
            if (path.endsWith('/internal/texel-store.js'))
            {
                contents = replaceHook(contents, 'counts.lost++;',
                    "throw new Error('Capture lost an ordered texel upload');");
            }
            if (rust)
            {
                contents = liveHooks.script(path, contents);
                if (path.endsWith('/live/entry.mjs'))
                {
                    contents = contents.replace("'../d3d9.wasm'", "'./d3d9.wasm'");
                }
                if (path.endsWith('/d3d9/shader.js'))
                {
                    contents = contents.replace("'../d3d9-core/bytecode-probe.wasm'",
                        "'./bytecode-probe.wasm'");
                }
            }
            if (!rust && path.endsWith('/d3d9/device.js'))
            {
                contents = contents.replace('shown ? renderer?.present(',
                    'globalThis.lastPresent = shown ? renderer?.present(');
            }
            if (path.endsWith('/remote/worker.js'))
            {
                contents = replaceHook(contents, 'const texelCache = options.cacheLink',
                    'const texelCache = driven?.localCache ? driven.localCache.owner('
                        + "'capture') : options.cacheLink");
                const tap = 'return present(device, frame);';
                if (!contents.includes(tap))
                {
                    throw new Error('Present hook changed');
                }
                contents = contents.replace(tap,
                    'globalThis.lastTexture=frame.surface.texture;'+tap);
            }
            return { contents };
        });
    } };
    const built = await build({ entryPoints: [here('./d3d9-capture-worker.mjs')], bundle: true,
        format: 'esm', platform: 'browser', write: false, plugins: [hooks],
        define: { 'import.meta.BOTTLIFY_DIAGNOSTICS': 'false' } });
    return built.outputFiles[0].contents;
}
const source = '/' + crypto.randomUUID();
/** @type {Map<string, any[]>} */
const files = new Map(/** @type {[string, any[]][]} */ ([
    ['/', ['text/html', '<!doctype html><title>D3D9 capture</title><body>']],
    ['/js.js', ['text/javascript', await bundle(false)]],
    ['/rust.js', ['text/javascript', await bundle(true)]],
    ...['d3d9.wasm', 'bytecode-probe.wasm'].map(name=>[
        '/' + name, ['application/wasm', readFileSync(here(core + name))]]),
]));
/** @type {any} */
const server = createServer((/** @type {any} */ request, response)=>{
    /** @type {any} */
    const file = files.get(request.url);
    const stream = request.url === source && request.headers['sec-fetch-site'] === 'same-origin';
    if (!file && !stream)
    {
        response.writeHead(request.method === 'POST' ? 204 : 404).end();
        return;
    }
    response.writeHead(200, { 'Content-Type': file?.[0] ?? 'application/octet-stream',
        'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin' });
    if (stream)
    {
        const input = createReadStream(capture);
        response.once('close', ()=>input.destroy());
        input.on('error', ()=>response.destroy()).pipe(response);
    }
    else
    {
        response.end(file[1]);
    }
});
/** @param {any} args */
async function compare(args){
    /** @param {string} name */
    function play(name){
        const thread = new Worker('/'+name+'.js', { type: 'module' });
        return new Promise((resolve, reject)=>{
            thread.onmessage = ({ data })=>data.error ? reject(new Error(name+' '+data.error))
                : resolve(data);
            thread.onerror = e=>reject(new Error(name+' '+e.message+' '+e.filename+':'+e.lineno));
            thread.postMessage(args);
        }).finally(()=>thread.terminate());
    }
    if (!args.reference)
    {
        const { pixels, ...js } = await play('js');
        /** @type {any} */
        const reader = new FileReader();
        const raw = await new Promise((resolve, reject)=>{
            reader.onload = ()=>resolve(reader.result.split(',')[1]);
            reader.onerror = ()=>reject(reader.error);
            reader.readAsDataURL(new Blob([pixels]));
        });
        return { js, raw };
    }
    const { pixels: b, ...rust } = await play('rust');
    const { width, height } = rust;
    const a = new Uint8Array(await (await fetch(args.reference)).arrayBuffer());
    if (args.width !== width || args.height !== height || a.length !== b.length
        || a.length !== width * height * 4)
    {
        throw new Error('Backbuffer sizes differ');
    }
    let different = 0, rgb = 0, max = 0, sum = 0;
    // Bin by the largest channel error of each pixel. This separates rounding
    // differences from conspicuous differences despite a similar mean.
    const histogram = new Uint32Array(256);
    for (let i = 0; i < a.length; i += 4)
    {
        const r = Math.abs(a[i]-b[i]), g = Math.abs(a[i+1]-b[i+1]), d = Math.abs(a[i+2]-b[i+2]);
        sum += r+g+d;
        const delta = Math.max(r, g, d);
        histogram[delta]++;
        max = Math.max(max, delta);
        rgb += Number(Boolean(r+g+d));
        different += Number(Boolean(r+g+d || a[i+3] !== b[i+3]));
        a[i+3] = b[i+3] = 255;
    }
    const canvas = new OffscreenCanvas(width*2, height);
    /** @type {any} */
    const ctx = canvas.getContext('2d');
    for (const [i, pixels] of [a, b].entries())
    {
        const data = new Uint8ClampedArray(pixels.buffer);
        ctx.putImageData(new ImageData(data, width, height), width*i, 0);
    }
    const image = await canvas.convertToBlob();
    /** @type {any} */
    const reader = new FileReader();
    const preview = await new Promise(resolve=>{
        reader.onload = ()=>resolve(reader.result.split(',')[1]);
        reader.readAsDataURL(image);
    });
    return { rust, pixels: width*height, different, rgb, max,
        mae: sum/(3*width*height), histogram: [...histogram.subarray(0, max+1)], preview };
}
/**
 * Each replay maps large guest windows. Terminating a worker does not
 * guarantee Chrome has reclaimed them before the next allocation.
 *
 * @param {string} url @param {any} [extra]
 */
async function replay(url, extra){
    const browser = await launchWithGpu({ headed: false, hardware: true });
    const cdp = new CdpEndpoint(browser.browserWs);
    try
    {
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
            expression: '('+compare+')('+JSON.stringify({ frame, source, passes, ...extra })+')',
            awaitPromise: true, returnByValue: true,
        }, sessionId, 240000);
        if (exceptionDetails)
        {
            throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        }
        return { adapter: browser.adapter, ...result.value };
    }
    finally
    {
        cdp.close();
        await shutdown(browser);
    }
}
try
{
    await new Promise((resolve, reject)=>
        server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    const { js, raw, adapter } = await replay(url);
    const reference = '/' + crypto.randomUUID();
    files.set(reference, ['application/octet-stream', Buffer.from(raw, 'base64')]);
    const { preview, ...report } = await replay(url, { reference,
        width: js.width, height: js.height });
    if (adapter.vendor !== report.adapter.vendor
        || adapter.architecture !== report.adapter.architecture)
    {
        throw new Error('GPU adapter changed between replays');
    }
    if (output)
    {
        writeFileSync(output, Buffer.from(preview, 'base64'));
    }
    console.log(JSON.stringify({ js, ...report }, null, 2));
    if (report.different
        || [js, report.rust].some(r=>r.errors.length || r.missing?.reads !== 0))
    {
        process.exitCode = 1;
    }
}
finally
{
    await new Promise(resolve=>{
        server.close(resolve);
        server.closeAllConnections();
    });
}
