/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A triangle of Direct3D 10 drawn by the core in Rust alone (`graphics/d3d10-core/drawing.rs`) on a
 * real device: its shaders from bytecode, its vertices, indices, constants, texture and depth
 * test, and the pixels of the image it shows; the same through a geometry shader, and streamed out
 * and drawn again; and its depth texture read back, a word a texel. And bytes that are no whole
 * words, written and copied between buffers; and what compute shaders and clears write.
 *
 *   node tools/gates/d3d10-core-gate.mjs [--headed] [--chrome-flag FLAG]...
 *
 * `--chrome-flag --use-webgpu-adapter=swiftshader` runs it on the software adapter. Exits 1 where
 * a pixel or a word is another or the GPU refused anything.
 */

import { onGatePage, sound } from './gate-page.mjs';
import { SIDE, wrongPixels } from './gpu-table-gate.mjs';
import { isMain } from '../lib/common.mjs';

/** What runs in the page. */
function pageRunner(){
    const page = /** @type {any} */ (globalThis);
    /** @param {number} side @param {'plain' | 'geometry' | 'streamed'} way */
    page.drawTriangle = async(side, way)=>{
        const adapter = await /** @type {any} */ (navigator).gpu?.requestAdapter();
        if (!adapter)
        {
            return { error: 'no adapter' };
        }
        const device = await adapter.requestDevice();
        device.pushErrorScope('validation');
        const at = '/src/layers/graphics/d3d10-core/';
        const { drawTriangle } = await import(`${at}triangle.fixture.js`);
        const module = await WebAssembly.compile(
            await (await fetch(`${at}drawing.wasm`)).arrayBuffer());
        const { shown: texture, depths } = await drawTriangle(module, device, side, way);
        const back = device.createBuffer({ size: 256 * side, usage: 0x9 });
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture }, { buffer: back, bytesPerRow: 256 }, [side, side]);
        device.queue.submit([encoder.finish()]);
        await back.mapAsync(1);
        const texels = [...new Uint8Array(back.getMappedRange())];
        const refused = await device.popErrorScope();
        device.destroy();
        return refused ? { error: refused.message } : { texels, depths: [...depths] };
    };
    /** What of a fixture comes out otherwise. @param {string} file @param {string} name
     * @param {...any} args */
    page.wrongOf = async(file, name, ...args)=>{
        const adapter = await /** @type {any} */ (navigator).gpu?.requestAdapter();
        if (!adapter)
        {
            return { error: 'no adapter' };
        }
        const device = await adapter.requestDevice();
        device.pushErrorScope('validation');
        const at = '/src/layers/graphics/d3d10-core/';
        const { [name]: made } = await import(`${at}${file}`);
        const wrong = await made(await WebAssembly.compile(
            await (await fetch(`${at}drawing.wasm`)).arrayBuffer()), device, ...args);
        const refused = await device.popErrorScope();
        device.destroy();
        return refused ? { error: refused.message } : { wrong };
    };
}

/** DXGI_FORMAT_D24_UNORM_S8_UINT: the near triangle's depth or the clear's, under the stencil.
 * @param {number[]} depths @returns {string[]} the words that are others */
export function wrongDepths(depths){
    const [NEAR, FAR, STENCIL] = [0.25 * 0xffffff, 0xffffff, 7];
    /** @type {string[]} */
    const wrong = [];
    for (let at = 0; at < SIDE * SIDE; at++)
    {
        const [x, y] = [at % SIDE, Math.floor(at / SIDE)];
        const word = depths[at] ?? 0;
        // A GPU may keep 24 bits or a float: the last bit is its own.
        if (x !== y && (word >>> 24 !== STENCIL
            || Math.abs((word & 0xffffff) - (x < y ? NEAR : FAR)) > 1))
        {
            wrong.push(`the depth of ${x},${y} is ${word.toString(16)}`);
        }
    }
    return wrong;
}

if (isMain(import.meta.url))
{
    const ways = /** @type {const} */ (['plain', 'geometry', 'streamed']);
    const ROUNDS = 40;
    /** @type {Record<string, string[]>} */
    const otherwise = {};
    const drawn = await onGatePage([pageRunner], async call=>{
        /** @type {any[]} */
        const all = [];
        otherwise[`${ROUNDS} rounds of copies`] = sound(await call('wrongOf', 'bytes.fixture.js',
            'copyBytes', ROUNDS)).wrong;
        otherwise['compute shaders and clears'] = sound(await call('wrongOf',
            'computing.fixture.js', 'compute')).wrong;
        otherwise.patches = sound(await call('wrongOf', 'dividing.fixture.js', 'divide')).wrong;
        for (const way of ways)
        {
            all.push(sound(await call('drawTriangle', SIDE, way)));
        }
        return all;
    });
    for (const [what, wrong] of Object.entries(otherwise))
    {
        console.log(`d3d10 core, ${what}: ${wrong.length === 0 ? 'as asked'
            : `${wrong.length} differ: ${wrong.slice(0, 3).join('\n')}`}`);
        process.exitCode ||= wrong.length === 0 ? 0 : 1;
    }
    drawn.forEach(({ texels, depths }, at)=>{
        const wrong = [...wrongPixels(texels), ...wrongDepths(depths)];
        console.log(wrong.length === 0 ? `d3d10 core, ${ways[at]}: a triangle of ${SIDE} by ${SIDE}`
            + ' as asked, and its depths'
            : `d3d10 core, ${ways[at]}: ${wrong.length} texels differ: ${
                wrong.slice(0, 5).join('; ')}`);
        process.exitCode ||= wrong.length === 0 ? 0 : 1;
    });
}
