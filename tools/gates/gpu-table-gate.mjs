/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The table under the drawing cores in Rust (`graphics/gpu-core`) on a real device: its probe
 * draws a triangle from nothing but the table, and the pixels read back are the triangle's.
 *
 *   node tools/gates/gpu-table-gate.mjs [--headed] [--chrome-flag FLAG]...
 *
 * `--chrome-flag --use-webgpu-adapter=swiftshader` runs it on the software adapter. Exits 1 where
 * a pixel is another or the GPU refused anything.
 */

import { onGatePage, sound } from './gate-page.mjs';
import { isMain } from '../lib/common.mjs';

/** The picture's, in pixels. */
export const SIDE = 64;
const [RED, GREEN] = ['255,0,0,255', '0,255,0,255'];

/** What runs in the page. */
function pageRunner(){
    const page = /** @type {any} */ (globalThis);
    /** @param {number} side */
    page.drawTriangle = async side=>{
        const adapter = await /** @type {any} */ (navigator).gpu?.requestAdapter();
        if (!adapter)
        {
            return { error: 'no adapter' };
        }
        const device = await adapter.requestDevice();
        device.pushErrorScope('validation');
        const at = '/src/layers/graphics/gpu-core/';
        const { probeOver } = await import(`${at}probe.fixture.js`);
        const module = await WebAssembly.compile(
            await (await fetch(`${at}probe.wasm`)).arrayBuffer());
        const { player, probe } = probeOver(module, device);
        const texture = device.createTexture({ format: 'rgba8unorm', size: [side, side],
            usage: 0x11 });
        const back = device.createBuffer({ size: 256 * side, usage: 0x9 });
        probe.triangle(player.adopt(1, texture.createView()), player.adopt(2, texture),
            player.adopt(3, back), side);
        await back.mapAsync(1);
        const texels = [...new Uint8Array(back.getMappedRange())];
        const refused = await device.popErrorScope();
        device.destroy();
        return refused ? { error: refused.message } : { texels };
    };
}

/** What of a picture is not the triangle: below its long side green, above it red. The pixels the
 * side itself goes through are either's. @param {number[]} texels */
export function wrongPixels(texels){
    /** @type {string[]} */
    const wrong = [];
    for (let y = 0; y < SIDE; y++)
    {
        for (let x = 0; x < SIDE; x++)
        {
            const at = y * 256 + x * 4;
            const is = texels.slice(at, at + 4).join();
            if (x !== y && is !== (x < y ? GREEN : RED))
            {
                wrong.push(`${x},${y} is ${is}`);
            }
        }
    }
    return wrong;
}

if (isMain(import.meta.url))
{
    const { texels } = sound(await onGatePage([pageRunner], call=>
        call('drawTriangle', SIDE)));
    const wrong = wrongPixels(texels);
    console.log(wrong.length === 0 ? `gpu table: a triangle of ${SIDE} by ${SIDE} as asked`
        : `gpu table: ${wrong.length} pixels differ: ${wrong.slice(0, 5).join('; ')}`);
    process.exitCode = wrong.length === 0 ? 0 : 1;
}
