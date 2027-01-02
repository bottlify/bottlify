/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** node tools/run/d3d9-coverage.mjs capture.gz [--chrome]
 * Translate shader creations in capture order. No game code is written to disk.
 */
import { createReadStream, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createGunzip } from 'node:zlib';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';
import { CAPTURE, captureRecords } from '../../modules/core/src/layers/graphics/remote/capture.js';
import { OP, createReader } from '../../modules/core/src/layers/graphics/remote/wire.js';
import { OPCODE } from '../../modules/core/src/layers/graphics/d3d9/shader.js';
import { coreAlone } from '../lib/d3d9-core-alone.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(i=>[i.name, ()=>{
    throw new Error('Unexpected GPU command during compilation');
}]));
const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
const input = new Uint32Array(core.memory.buffer, core.token_input(), core.token_limit());
/** @type {any} */
const meta = new Uint32Array(core.memory.buffer, core.wgsl_meta(), 40);
const decoder = new TextDecoder();
const codes = new Map(Object.entries(OPCODE).map(([k, v])=>[v, k]));
const ops = new Set();
const check = process.argv.includes('--chrome');
/** @type {any[]} */
const programs = [];
const stage = ()=>({ seen: 0, compiled: 0, instructions: 0, bytes: 0, textured: 0 });
/** @type {any} */
const report = { vertex: stage(), pixel: stage(), failures: {} };
/** @param {any} c */
function translate(c){
    if (c.op !== OP.CALL || (c.m !== 'CreateVertexShader' && c.m !== 'CreatePixelShader'))
    {
        return;
    }
    const stats = c.m === 'CreateVertexShader' ? report.vertex : report.pixel;
    const tokens = c.a[0];
    stats.seen++;
    if (tokens.length <= input.length)
    {
        input.set(tokens);
    }
    const size = core.compile_shader(tokens.length, 0);
    if (size <= 0)
    {
        const key = size + '/' + (codes.get(meta[1]) ?? meta[1]);
        report.failures[key] = (report.failures[key] ?? 0) + 1;
        return;
    }
    stats.compiled++;
    stats.instructions += meta[2];
    stats.bytes += size;
    stats.textured += Number(meta[1] > 0);
    for (let /** @type {any} */ op = 0; op < 128; op++)
    {
        if (meta[4 + (op >> 5)] & (1 << (op & 31)))
        {
            ops.add(codes.get(op) ?? op);
        }
    }
    if (check)
    {
        programs.push(decoder.decode(new Uint8Array(core.memory.buffer, core.wgsl(), size)));
    }
}

async function validate(){
    // Load only a blank secure-context document. Send modules in small batches
    // directly to the new browser session, never via an HTTP endpoint.
    /** @type {any} */
    const server = createServer((req, res)=>res.writeHead(200,
        { 'Content-Type': 'text/html' }).end('<!doctype html><title>WGSL checks</title>'));
    await new Promise((resolve, reject)=>server.once('error', reject)
        .listen(0, '127.0.0.1', resolve));
    let browser;
    /** @type {any} */
    let cdp;
    try
    {
        browser = await launchWithGpu({ headed: false, hardware: true });
        cdp = new CdpEndpoint(browser.browserWs);
        await cdp.open();
        const url = 'http://127.0.0.1:' + server.address().port + '/';
        const { sessionId } = await openPage(cdp, url);
        /** @param {any} expression */
        const run = async expression=>{
            const { result, exceptionDetails } = await cdp.send('Runtime.evaluate',
                { expression, awaitPromise: true, returnByValue: true }, sessionId, 60000);
            if (exceptionDetails)
            {
                throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
            }
            return result.value;
        };
        for (let i = 0; i < 100 && await run('location.href') !== url; i++)
        {
            await new Promise(resolve=>setTimeout(resolve, 50));
        }
        await run('navigator.gpu.requestAdapter().then(a=>a.requestDevice())'
            + '.then(d=>{ globalThis.device = d; })');
        /** @type {any} */
        const result = { adapter: browser.adapter, validated: 0, errors: {}, warnings: 0 };
        for (let i = 0; i < programs.length; i += 8)
        {
            const batch = JSON.stringify(programs.slice(i, i + 8));
            const messages = await run('Promise.all(' + batch + '.map(async code=>{'
                + 'const m = device.createShaderModule({code});'
                + 'return (await m.getCompilationInfo()).messages.map(x=>[x.type,x.message]); }))');
            for (const list of messages)
            {
                const error = list.find((/** @type {any} */ entry)=>entry[0] === 'error');
                if (error)
                {
                    const key = error[1].split('\n')[0].slice(0, 100);
                    result.errors[key] = (result.errors[key] ?? 0) + 1;
                }
                else
                {
                    result.validated++;
                }
                result.warnings += list.filter((/** @type {any} */ entry)=>entry[0] === 'warning').length;
            }
        }
        return result;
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
}
const roots = new Map();
for await (const r of captureRecords(createReadStream(process.argv[2]).pipe(
    createGunzip({ chunkSize: 1 << 20 }))))
{
    if (r.kind === CAPTURE.ROOT)
    {
        roots.set(r.root, createReader({ ref: n=>n, service: ()=>null }));
    }
    else if (r.kind === CAPTURE.CALLS)
    {
        roots.get(r.root).read(r.buffer, translate);
    }
}
report.operations = Array.from(ops).sort();
if (check)
{
    report.chrome = await validate();
}
console.log(JSON.stringify(report, null, 2));
if (!ops.size || Object.keys(report.failures).length
    || (check && report.chrome.validated !== programs.length))
{
    process.exitCode = 1;
}
