/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { execFileSync } from 'node:child_process';
import { loadavg } from 'node:os';
import { fileURLToPath } from 'node:url';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint } from '../lib/cdp.mjs';
import { serveStatic } from '../lib/server.mjs';
import { isMain } from '../lib/common.mjs';

// Keep the queue paths on the engine's staging policy as it changes.
async function install(){
    if (!crossOriginIsolated || !navigator.gpu)
    {
        throw new Error('Need cross-origin isolation and WebGPU');
    }
    const path = '/src/layers/graphics/webgpu/internal/uploadable.js';
    const { writeBufferFrom, writeTextureFrom } = await import(path);
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter)
    {
        throw new Error('No WebGPU adapter');
    }
    const device = await adapter.requestDevice();
    const { queue } = device;
    const usage = GPUBufferUsage;
    const depth = 3;
    const page = /** @type {any} */ (globalThis);

    // Non-overlapping destinations let one readback check every upload.
    page.prepare = async(/** @type {string} */ kind, /** @type {number} */ size,
        /** @type {number} */ count, /** @type {string} */ arm)=>
    {
        device.pushErrorScope('validation');
        const mapped = arm === 'c' || arm === 'd';
        // Offsets into one view of the memory, made once: nothing made in JS an upload.
        const offsets = arm === 'e';
        const grows = arm === 'b' || arm === 'd';
        const mix = kind === 'mix';
        const lengths = mix ? [65640, 35008, ...Array(90).fill(1024),
            ...Array(90).fill(1200)] : Array(kind === 'buffer' ? count : 0).fill(size);
        const bufferBytes = lengths.reduce((sum, n)=>sum + n, 0);
        const buffer = device.createBuffer({ size: Math.max(4, bufferBytes),
            usage: usage.COPY_DST | usage.COPY_SRC });
        const images = mix ? 4 : kind === 'texture' ? count : 0;
        const imageBytes = mix ? 16384 : size;
        const width = Math.min(imageBytes / 4, imageBytes <= 16384 ? 64 : 1024);
        const height = imageBytes / (4 * width);
        const texture = device.createTexture({ size: [width, images * height || 1],
            format: 'rgba8unorm', usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC });
        const total = bufferBytes + images * imageBytes;
        const memory = grows ? new SharedArrayBuffer(total, { maxByteLength: total * 2 })
            : new SharedArrayBuffer(total);
        if (Boolean(memory.growable) !== grows)
        {
            throw new Error('Unexpected shared memory capacity');
        }
        const source = new Uint8Array(memory);
        for (let i = 0; i < total; i++)
        {
            source[i] = (Math.imul(i, 2654435761) >>> 24) ^ (i >>> 18);
        }
        let offset = 0;
        const parts = [...lengths, ...Array(images).fill(imageBytes)].map((length, index)=>{
            const at = offset;
            offset += length;
            const data = new Uint8Array(memory, at, length);
            const dest = index < lengths.length ? null
                : { texture, origin: { y: (index - lengths.length) * height } };
            // One short row can omit the otherwise aligned pitch.
            const layout = height === 1 ? {} : { bytesPerRow: width * 4 };
            return { at, data, dest, layout, extent: { width, height },
                placed: { ...layout, offset: at } };
        });
        const slots = Array.from({ length: depth }, ()=>({
            stage: mapped ? device.createBuffer({ size: total, mappedAtCreation: true,
                usage: usage.MAP_WRITE | usage.COPY_SRC }) : null,
            ready: Promise.resolve(),
        }));

        async function run(/** @type {number} */ frames){
            const start = performance.now();
            for (let frame = 0; frame < frames; frame++)
            {
                const slot = slots[frame % depth];
                await slot.ready;
                const { stage } = slot;
                if (stage)
                {
                    const bytes = new Uint8Array(stage.getMappedRange());
                    for (const part of parts)
                    {
                        bytes.set(part.data, part.at);
                    }
                    stage.unmap();
                    const encoder = device.createCommandEncoder();
                    for (const { at, data, dest, layout, extent } of parts)
                    {
                        if (dest)
                        {
                            encoder.copyBufferToTexture({ buffer: stage, offset: at, ...layout },
                                dest, extent);
                        }
                        else
                        {
                            encoder.copyBufferToBuffer(stage, at, buffer, at, data.length);
                        }
                    }
                    queue.submit([encoder.finish()]);
                    slot.ready = stage.mapAsync(GPUMapMode.WRITE);
                }
                else if (offsets)
                {
                    for (const { at, data, dest, placed, extent } of parts)
                    {
                        if (dest)
                        {
                            queue.writeTexture(dest, source, placed, extent);
                        }
                        else
                        {
                            queue.writeBuffer(buffer, at, source, at, data.length);
                        }
                    }
                    slot.ready = queue.onSubmittedWorkDone();
                }
                else
                {
                    for (const { at, data, dest, layout, extent } of parts)
                    {
                        if (dest)
                        {
                            writeTextureFrom(queue, dest, data, layout, extent);
                        }
                        else
                        {
                            writeBufferFrom(queue, buffer, at, data);
                        }
                    }
                    slot.ready = queue.onSubmittedWorkDone();
                }
            }
            await Promise.all(slots.map(slot=>slot.ready));
            return performance.now() - start;
        }

        page.run = run;
        page.check = async()=>{
            const read = device.createBuffer({ size: total,
                usage: usage.MAP_READ | usage.COPY_DST });
            const encoder = device.createCommandEncoder();
            for (const { at, data, dest, layout, extent } of parts)
            {
                if (dest)
                {
                    encoder.copyTextureToBuffer(dest, { buffer: read, offset: at, ...layout },
                        extent);
                }
                else
                {
                    encoder.copyBufferToBuffer(buffer, at, read, at, data.length);
                }
            }
            queue.submit([encoder.finish()]);
            await read.mapAsync(GPUMapMode.READ);
            const error = await device.popErrorScope();
            if (error)
            {
                throw new Error(error.message);
            }
            const result = new Uint8Array(read.getMappedRange());
            for (let i = 0; i < total; i++)
            {
                if (source[i] !== result[i])
                {
                    throw new Error(`Byte ${i}: expected ${source[i]}, got ${result[i]}`);
                }
            }
            read.destroy();
            buffer.destroy();
            texture.destroy();
            for (const slot of slots)
            {
                slot.stage?.destroy();
            }
            page.run = page.check = null;
            return true;
        };
        await run(depth * 2);
        // Warmup alone must not satisfy the readback.
        for (const { data } of parts)
        {
            data[0] ^= 255;
            data[data.length - 1] ^= 255;
        }
        return { total, uploads: parts.length, ringBytes: mapped ? total * depth : 0 };
    };
    const { vendor, architecture, description, isFallbackAdapter } = adapter.info;
    return { vendor, architecture, description, isFallbackAdapter, depth };
}

/** The bytes a sampled heap profile's tree allocated. @param {any} node @returns {number} */
const allocated = node=>node.selfSize + node.children.reduce(
    (/** @type {number} */ sum, /** @type {any} */ child)=>sum + allocated(child), 0);

/** @param {number} pid */
function rss(pid){
    try
    {
        const kb = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)],
            { encoding: 'utf8' }));
        return kb > 0 ? kb : null;
    }
    catch {
        return null;
    }
}

async function main(){
    const server = await serveStatic({ sandboxDir: fileURLToPath(new URL('../gates/', import.meta.url)),
        srcDir: fileURLToPath(new URL('../../modules/core/src/', import.meta.url)), coi: true });
    const browser = await launchWithGpu().catch(async error=>{
        await server.close();
        throw error;
    });
    const cdp = new CdpEndpoint(browser.browserWs);
    try
    {
        await cdp.open();
        const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
        const evaluate = async(/** @type {string} */ expression)=>{
            const answer = await cdp.send('Runtime.evaluate', {
                expression, awaitPromise: true, returnByValue: true,
            }, sessionId);
            if (answer.exceptionDetails)
            {
                const detail = answer.exceptionDetails;
                throw new Error(`${expression.slice(0, 60)}: ${detail.exception?.description
                    ?? detail.text}`);
            }
            return answer.result.value;
        };
        await cdp.send('Page.enable', {}, sessionId);
        const loaded = new Promise(done=>cdp.on('Page.loadEventFired', done));
        await cdp.send('Page.navigate',
            { url: `http://127.0.0.1:${server.port}/sandbox/shader-gate.html` }, sessionId);
        await Promise.race([loaded, new Promise((_, reject)=>{
            setTimeout(()=>reject(new Error('Page load timed out')), 10000).unref();
        })]);
        const info = await evaluate(`(${install.toString()})()`);
        const { product } = await cdp.send('Browser.getVersion');
        const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
        const pid = processInfo.find((/** @type {any} */ p)=>
            /^gpu(-process)?$/i.test(p.type))?.id;
        await cdp.send('Performance.enable', {}, sessionId);
        await cdp.send('HeapProfiler.enable', {}, sessionId);
        const cpu = async()=>{
            const { metrics } = await cdp.send('Performance.getMetrics', {}, sessionId);
            const value = metrics.find((/** @type {any} */ m)=>m.name === 'ThreadTime')?.value;
            if (!Number.isFinite(value))
            {
                throw new Error(`No renderer ThreadTime: ${JSON.stringify(metrics)}`);
            }
            return value;
        };
        const frames = 48;
        const { gpu } = await cdp.send('SystemInfo.getInfo');
        console.log(JSON.stringify({ devices: gpu.devices, arms: {
            a: 'queue fixed', b: 'queue staged growable',
            c: 'ring fixed', d: 'ring growable', e: 'queue fixed, offsets over one view',
        } }));
        console.log(JSON.stringify({ product, info, pid, frames, load: loadavg() }));
        const cases = ['buffer', 'texture'].flatMap(kind=>[64, 1024, 16384, 262144, 4194304]
            .map((size, i)=>({ kind, size, count: [512, 256, 64, 8, 1][i] })));
        cases.push({ kind: 'mix', size: 0, count: 0 });
        for (const { kind, size, count } of cases)
        {
            const rows = [];
            for (const order of ['abcde', 'ebdac', 'cedba', 'dcbae'])
            {
                for (const arm of order)
                {
                    const before = pid ? rss(pid) : null;
                    const setup = await evaluate(`prepare('${kind}',${size},${count},'${arm}')`);
                    const start = await cpu();
                    // Every allocation of the run sampled, the collected ones too: what V8
                    // makes an upload, the bench's awaits a frame included.
                    await cdp.send('HeapProfiler.startSampling', { samplingInterval: 64,
                        includeObjectsCollectedByMajorGC: true,
                        includeObjectsCollectedByMinorGC: true }, sessionId);
                    const elapsed = await evaluate(`run(${frames})`);
                    const { profile } = await cdp.send('HeapProfiler.stopSampling', {},
                        sessionId);
                    const us = (await cpu() - start) * 1e6;
                    const after = pid ? rss(pid) : null;
                    const checked = await evaluate(`check() /* ${kind} ${size} ${arm} */`);
                    if (!(us > 0 && elapsed > 0) || !checked)
                    {
                        throw new Error('Missing timing or readback');
                    }
                    const row = { kind, size, arm, order, ...setup,
                        usMiB: us * 1048576 / frames / setup.total,
                        usUpload: us / frames / setup.uploads, msFrame: elapsed / frames,
                        jsBytesUpload: allocated(profile.head) / frames / setup.uploads,
                        rssKiB: before && after ? after - before : null };
                    rows.push(row);
                    console.log(JSON.stringify(row));
                }
            }
            for (const arm of 'abcde')
            {
                const runs = rows.filter(row=>row.arm === arm);
                const range = (/** @type {number[]} */ values)=>{
                    const [min, a, b, max] = values.sort((x, y)=>x - y);
                    return { min, median: (a + b) / 2, max };
                };
                console.log(JSON.stringify({ summary: arm, kind, size,
                    usMiB: range(runs.map(row=>row.usMiB)),
                    usUpload: range(runs.map(row=>row.usUpload)),
                    jsBytesUpload: range(runs.map(row=>row.jsBytesUpload)),
                    msFrame: range(runs.map(row=>row.msFrame)) }));
            }
        }
        console.log(JSON.stringify({ load: loadavg() }));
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
    await main();
}
