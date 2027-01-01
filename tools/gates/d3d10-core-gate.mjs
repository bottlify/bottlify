/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A triangle of Direct3D 10 drawn by the core in Rust alone (`graphics/d3d10-core/drawing.rs`) on a
 * real device: its shaders from bytecode, its vertices, indices, constants, texture and depth
 * test, and the pixels of the image it shows.
 *
 *   node tools/gates/d3d10-core-gate.mjs [--headed] [--chrome-flag FLAG]...
 *
 * `--chrome-flag --use-webgpu-adapter=swiftshader` runs it on the software adapter. Exits 1 where
 * a pixel is another or the GPU refused anything.
 */

import { onGatePage, sound } from './gate-page.mjs';
import { SIDE, wrongPixels } from './gpu-table-gate.mjs';
import { isMain } from '../lib/common.mjs';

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
        const at = '/src/layers/graphics/d3d10-core/';
        const { drawTriangle } = await import(`${at}triangle.fixture.js`);
        const module = await WebAssembly.compile(
            await (await fetch(`${at}drawing.wasm`)).arrayBuffer());
        const texture = await drawTriangle(module, device, side);
        const back = device.createBuffer({ size: 256 * side, usage: 0x9 });
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture }, { buffer: back, bytesPerRow: 256 }, [side, side]);
        device.queue.submit([encoder.finish()]);
        await back.mapAsync(1);
        const texels = [...new Uint8Array(back.getMappedRange())];
        const refused = await device.popErrorScope();
        device.destroy();
        return refused ? { error: refused.message } : { texels };
    };
}

if (isMain(import.meta.url))
{
    const { texels } = sound(await onGatePage([pageRunner], call=>
        call('drawTriangle', SIDE)));
    const wrong = wrongPixels(texels);
    console.log(wrong.length === 0 ? `d3d10 core: a triangle of ${SIDE} by ${SIDE} as asked`
        : `d3d10 core: ${wrong.length} pixels differ: ${wrong.slice(0, 5).join('; ')}`);
    process.exitCode = wrong.length === 0 ? 0 : 1;
}
