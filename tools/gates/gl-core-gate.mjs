/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** node tools/gates/gl-core-gate.mjs [--adapter hardware] [--capture FILE] */
import { setTimeout as wait } from 'node:timers/promises';
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { playGL } from '../bench/gl-core-play.mjs';
import { join } from 'node:path';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';
import { serveStatic } from '../lib/server.mjs';
import { REPO_ROOT } from '../lib/common.mjs';
import { commitHere } from '../lib/commit.mjs';
import { series } from '../bench/gl-core-stand.mjs';

const frames = 32;
const draws = 256;
const seeds = 1000;

/** @param {any} profile */
function allocated(profile){
    let control = 0;
    const sites = /** @type {Record<string,number>} */ ({});
    /** @param {any} node @param {string} site */
    function visit(node, site){
        const { url, functionName, lineNumber } = node.callFrame;
        if (url)
        {
            const file = url.endsWith('/gl-core-draw.mjs') && functionName === 'control'
                ? 'allocation-control.fixture' : url.split('/layers/graphics/')[1];
            site = file ? file + ':' + (lineNumber + 1) + ' ' + functionName : '';
        }
        if (site.includes('allocation-control.fixture'))
        {
            control += node.selfSize;
        }
        else if (node.selfSize && site)
        {
            sites[site] = (sites[site] ?? 0) + node.selfSize;
        }
        for (const child of node.children)
        {
            visit(child, site);
        }
    }
    visit(profile.head, '');
    if (!control)
    {
        throw new Error('allocation control missing');
    }
    return { control, sites, bytes: Object.values(sites).reduce((a, b)=>a + b, 0) };
}

/**
 * Retain only the selected ring records in the marked window, in order, in RAM.
 * @param {string} path
 */
async function extract(path){
    const wanted = new Set(['glActiveTextureARB', 'glBindTexture', 'glBindBufferARB',
        'glVertexPointer', 'glVertexAttribPointerARB', 'glDepthFunc', 'glScissor']);
    const counts = /** @type {Record<string,number>} */ ({});
    const chunks = /** @type {{ words: number[], calls: number }[]} */ ([]);
    let total = 0;
    const stream = createReadStream(path).pipe(createGunzip({ chunkSize: 1 << 20 }));
    const result = await playGL(stream, { mode: 'verify',
        settle: async(turns = 2)=>{
            for (let k = 0; k < turns; k++)
            {
                await new Promise(done=>setImmediate(done));
            }
        },
        observe(name, view, at, length){
            if (!wanted.has(name))
            {
                return;
            }
            if (total % 512 === 0)
            {
                chunks.push({ words: [], calls: 0 });
            }
            counts[name] = (counts[name] ?? 0) + 1;
            total++;
            const chunk = chunks[chunks.length - 1];
            chunk.calls++;
            for (let k = at; k < at + length; k += 4)
            {
                chunk.words.push(view.getUint32(k, true));
            }
        } });
    if (!total)
    {
        throw new Error('no supported state calls');
    }
    const all = Object.values(result.calls).reduce((a, b)=>a + b, 0);
    return { chunks, counts, total, all, frames: result.counts.length };
}

const input = process.argv.indexOf('--capture');
const captured = input < 0 ? null : await extract(process.argv[input + 1]);

/** @param {(expression: string)=>Promise<any>} call */
async function compareState(call){
    if (!captured)
    {
        return null;
    }
    await call(`import('/sandbox/gl-core-draw.mjs').then(async page=>{
        window.projected = await page.projection();
    })`);
    const { chunks, total, ...info } = captured;
    for (let i = 0; i < chunks.length; i += 16)
    {
        const data = JSON.stringify(chunks.slice(i, i + 16));
        await call(`for (const batch of ${data}) projected.accept(batch.words, batch.calls)`);
    }
    const { js, rust, checked, batches } = await call('projected.measure()');
    return { ...info, total, checked, batches, jsMs: series(js), rustMs: series(rust) };
}

/** @param {CdpEndpoint} cdp @param {number} port */
async function compare(cdp, port){
    await cdp.open();
    const url = 'http://127.0.0.1:' + port + '/sandbox/shader-gate.html';
    const { sessionId } = await openPage(cdp, url);
    /** @param {string} method @param {any} [options] */
    const ask = (method, options = {})=>cdp.send(method, options, sessionId, 120000);
    /** @param {string} expression */
    const call = async expression=>{
        const reply = await ask('Runtime.evaluate', { expression, awaitPromise: true,
            returnByValue: true });
        if (reply.exceptionDetails)
        {
            throw new Error(reply.exceptionDetails.exception?.description ?? 'page exception');
        }
        return reply.result.value;
    };
    for (let i = 0; await call('location.href') !== url; i++)
    {
        if (i > 100)
        {
            throw new Error('page timeout');
        }
        await wait(50);
    }
    const adapter = await call(`(async()=>{
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) throw new Error('no WebGPU adapter');
        window.device = await adapter.requestDevice();
        device.pushErrorScope('validation');
        window.probe = await (await import('/sandbox/gl-core-draw.mjs')).buildProbe(device);
        return [adapter.info.vendor, adapter.info.architecture, adapter.info.description];
    })()`);
    const errors = await call(`(()=>{
        const seen = {};
        for (let i = 1; i <= ${seeds}; i++){
            const code = probe.examine(i);
            seen[code] = (seen[code] || 0) + 1;
        }
        return seen;
    })()`);
    const pictures = [];
    for (let scene = 0; scene < 6; scene++)
    {
        pictures.push(await call(`probe.check(${scene === 5 ? draws : 1}, ${scene})`));
    }
    const validation = await call('device.popErrorScope().then(e=>e?.message)');
    if (validation)
    {
        throw new Error(validation);
    }
    /** @type {Record<string, {submitted: number, completed: number}[]>} */
    const timing = { js: [], rust: [] };
    /** @type {Record<string, ReturnType<typeof allocated>[]>} */
    const profiles = { js: [], rust: [], isolated: [] };
    /** @type {('js'|'rust')[]} */
    const order = ['js', 'rust'];
    /** @param {string} side */
    const render = side=>call(`probe.render(${side === 'rust'}, ${frames})`);
    await call('device.pushErrorScope("validation")');
    for (const side of order)
    {
        await render(side);
    }
    for (let run = 0; run < 6; run++)
    {
        for (const side of order)
        {
            timing[side].push(await render(side));
        }
        order.reverse();
    }
    await ask('HeapProfiler.enable');
    const repeats = 1024;
    /** @param {string} side */
    async function sample(side){
        await ask('HeapProfiler.collectGarbage');
        await ask('HeapProfiler.startSampling', { samplingInterval: 128,
            includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
        if (side === 'isolated')
        {
            if (await call(`probe.isolated(${repeats})`) !== repeats * draws)
            {
                throw new Error('lost draws in isolated test');
            }
        }
        else
        {
            await render(side);
        }
        await call('probe.control()');
        const { profile } = await ask('HeapProfiler.stopSampling');
        profiles[side].push(allocated(profile));
    }
    for (let run = 0; run < 3; run++)
    {
        for (const side of order)
        {
            await sample(side);
        }
        order.reverse();
    }
    await call('probe.isolated(512)');
    for (let run = 0; run < 3; run++)
    {
        await sample('isolated');
    }
    await ask('HeapProfiler.disable');
    const projection = await compareState(call);
    const error = await call('device.popErrorScope().then(e=>e?.message)');
    if (error)
    {
        throw new Error(error);
    }
    /** @param {'js'|'rust'} side */
    const result = side=>({
        submitUs: series(timing[side].map(t=>1000 * t.submitted / (frames * draws))),
        completeUs: series(timing[side].map(t=>1000 * t.completed / (frames * draws))),
        sampledBytesPerFrame: series(profiles[side].map(p=>p.bytes / frames)),
        profiles: profiles[side],
    });
    return { commit: commitHere(), chrome: (await cdp.send('Browser.getVersion')).product,
        adapter, seeds, errors, pictures, draws, frames, projection, isolated: { frames: repeats,
            profiles: profiles.isolated }, js: result('js'), rust: result('rust') };
}

const server = await serveStatic({ sandboxDir: import.meta.dirname,
    srcDir: join(REPO_ROOT, 'modules/core/src'), coi: true,
    script: (_, text)=>text.replaceAll('import.meta.BOTTLIFY_DIAGNOSTICS', 'false') });
try
{
    const browser = await launchWithGpu();
    const cdp = new CdpEndpoint(browser.browserWs);
    try
    {
        console.log(JSON.stringify(await compare(cdp, server.port)));
    }
    finally
    {
        cdp.close();
        await shutdown(browser);
    }
}
finally
{
    await server.close();
}
