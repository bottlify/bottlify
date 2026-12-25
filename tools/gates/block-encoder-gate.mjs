/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The GPU's S3TC encoder on a real device: seeded pictures of every kind - flat, gradients,
 * noise, sharp edges, holes, alpha, odd sides - through the compute pass
 * (`webgpu/internal/block-encoder.js`), each block compared with the reference's
 * (`media/internal/s3tc.js`).
 *
 *   node tools/gates/block-encoder-gate.mjs [--headed] [--chrome-flag FLAG]...
 *
 * `--chrome-flag --use-webgpu-adapter=swiftshader` runs it on the software adapter, as a machine
 * without a GPU has it. Exits 1 on any difference.
 */

import { onGatePage, sound } from './gate-page.mjs';
import { ENCODE_HEAD }
    from '../../modules/core/src/layers/graphics/webgpu/internal/textures.js';
import { compressedBytes, encodeS3tc }
    from '../../modules/core/src/layers/media/internal/s3tc.js';
import { isMain } from '../lib/common.mjs';

/** @typedef {{ name: string, kind: 'dxt1' | 'dxt3' | 'dxt5', width: number, height: number,
 *     texels: Uint8Array }} Picture */

/** @param {number} seed @returns {() => number} 0 up to 2^32 */
const random = seed=>{
    let state = seed;
    return ()=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state >>> 0;
    };
};

/** What each kind of picture gives a texel. @type {Record<string,
 *     (x: number, y: number, next: () => number, seed: number) => number[]>} */
const KINDS = {
    flat: (x, y, next, seed)=>[seed * 7, seed * 31, seed * 57, 255].map(v=>v & 255),
    gradient: (x, y, next, seed)=>[x * seed, y * 3, x + y, 255 - x].map(v=>v & 255),
    falling: (x, y)=>[x * 2, 255 - x * 2, y, x * 4].map(v=>v & 255),
    noise: (x, y, next)=>[next(), next(), next(), next()].map(v=>v & 255),
    edges: (x, y, next, seed)=>((x * seed + y >> 2) % 3 === 0 ? [250, 20, 0, 255]
        : [0, 30, 240, 0]),
    holes: (x, y, next)=>[next() & 255, 80, x * 3 & 255, next() & 1 ? 255 : 127],
    empty: (x, y, next)=>[next() & 255, next() & 255, 9, 0],
    // Two colours RGB565 holds, and alpha at its ends.
    pair: (x, y)=>((x ^ y) & 1 ? [255, 0, 0, 255] : [0, 0, 255, 0]),
    normals: (x, y, next, seed)=>{
        const [a, b] = [Math.sin(x / seed) * 90, Math.cos((x + y) / seed) * 90];
        return [0, b + 128, 200, a + 128].map(v=>Math.round(v) & 255);
    },
};
/** Sides that are of whole blocks, of parts of one, less than one, and wider than a group. */
const SIDES = [[64, 64], [37, 21], [1, 1], [2, 8], [132, 4], [4, 132]];

/** @returns {Picture[]} */
function pictures(){
    return Object.entries(KINDS).flatMap(([name, texel])=>SIDES.flatMap(([width, height], at)=>
        /** @type {const} */ (['dxt1', 'dxt3', 'dxt5']).map(kind=>{
            const next = random(at * 77 + 13);
            const texels = new Uint8Array(width * height * 4);
            for (let k = 0; k < width * height; k++)
            {
                texels.set(texel(k % width, Math.floor(k / width), next, at + 2), k * 4);
            }
            return { name, kind, width, height, texels };
        })));
}

/** What runs in the page: the encoder itself, over one picture, its blocks read back. */
function pageRunner(){
    const page = /** @type {any} */ (globalThis);
    /** @type {Promise<any> | null} */
    let opened = null;
    /**
     * @param {string} kind @param {number} width @param {number} height @param {string} texels
     * @param {number} head  the bytes of it, `ENCODE_HEAD`
     */
    page.encodeBlocks = async(kind, width, height, texels, head)=>{
        opened ??= (async()=>{
            const adapter = await /** @type {any} */ (navigator).gpu?.requestAdapter();
            const device = await adapter?.requestDevice();
            const { createBlockEncoder } = await import(
                /** @type {any} */ ('/src/layers/graphics/webgpu/internal/block-encoder.js'));
            return device ? { device, encoder: createBlockEncoder(device),
                info: { vendor: adapter.info?.vendor, architecture: adapter.info?.architecture } }
                : { error: 'no adapter' };
        })();
        const { device, encoder, info, error } = await opened;
        if (error)
        {
            return { error };
        }
        device.pushErrorScope('validation');
        const bytes = Uint8Array.from(atob(texels), one=>one.charCodeAt(0));
        const pitch = Math.ceil(width * 4 / 256) * 256;
        const [columns, rows] = [Math.ceil(width / 4), Math.ceil(height / 4)];
        const outPitch = Math.ceil(columns * (kind === 'dxt1' ? 8 : 16) / 256) * 256;
        // Not at the buffer's start: another upload lies before it.
        const at = 512;
        const source = device.createBuffer({ size: at + head + pitch * height,
            usage: 0x80 | 0x40 | 0x4, mappedAtCreation: true });
        const mapped = source.getMappedRange();
        for (let row = 0; row < height; row++)
        {
            new Uint8Array(mapped, at + head + row * pitch, width * 4)
                .set(bytes.subarray(row * width * 4, (row + 1) * width * 4));
        }
        const blocks = device.createBuffer({ size: outPitch * rows, usage: 0x80 | 0x4 });
        const out = device.createBuffer({ size: outPitch * rows, usage: 0x8 | 0x1 });
        const commands = device.createCommandEncoder();
        encoder.head({ buffer: source, offset: at, words: new Uint32Array(mapped) },
            { width, height, encode: kind }, columns, rows, pitch, outPitch);
        source.unmap();
        encoder.encode(commands, source, at, blocks, columns, rows);
        commands.copyBufferToBuffer(blocks, 0, out, 0, outPitch * rows);
        device.queue.submit([commands.finish()]);
        await out.mapAsync(1);
        const read = new Uint8Array(out.getMappedRange().slice(0));
        const invalid = await device.popErrorScope();
        const wide = columns * (kind === 'dxt1' ? 8 : 16);
        return invalid ? { error: `validation: ${invalid.message}` } : { info,
            blocks: Array.from({ length: rows }, (_, row)=>
                [...read.subarray(row * outPitch, row * outPitch + wide)]).flat() };
    };
}

async function main(){
    const all = pictures();
    let failed = 0;
    let compared = 0;
    let adapter = null;
    await onGatePage([pageRunner], async call=>{
        for (const { name, kind, width, height, texels } of all)
        {
            const { info, blocks } = sound(await call('encodeBlocks', kind, width, height,
                Buffer.from(texels).toString('base64'), ENCODE_HEAD));
            adapter = info;
            const expected = new Uint8Array(compressedBytes(kind, width, height));
            encodeS3tc(texels, kind, width, height, expected);
            const size = kind === 'dxt1' ? 8 : 16;
            for (let at = 0; at < expected.length; at += size)
            {
                compared++;
                if (blocks.length !== expected.length
                    || expected.subarray(at, at + size).some((one, k)=>one !== blocks[at + k]))
                {
                    failed++;
                    if (failed <= 10)
                    {
                        console.log(`differs: ${name} ${kind} ${width}x${height} block ${
                            at / size}: ${blocks.slice(at, at + size)} against ${
                            expected.subarray(at, at + size)}`);
                    }
                }
            }
        }
    });
    console.log(`${compared - failed}/${compared} blocks of ${all.length} pictures as the`
        + ` reference; adapter ${JSON.stringify(adapter)}`);
    process.exitCode = failed === 0 && compared > 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    await main();
}
