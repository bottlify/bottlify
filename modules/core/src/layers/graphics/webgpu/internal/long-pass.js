/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether a browser keeps a render pass's stencil reference to its end. Safari 26 begins a pass
 * anew by itself at its 511th draw by indices just written, and gives the reference back to
 * neither that draw nor those after it (`tools/run/webkit-probe/stencil-reference.html`).
 */

import { errorText } from '../../../../system/error-text.js';

const COLUMNS = 32;
/** Past where Safari turns, with room for one that turns a little later. */
const DRAWS = 600;
const REFERENCE = 128;
/** A cell's pixels, across and down. */
const CELL = 2;
const WIDTH = COLUMNS * CELL;
/** One cell more, for the draw that must not be seen. */
const HEIGHT = Math.ceil((DRAWS + 1) / COLUMNS) * CELL;
const ROW_BYTES = 256;

const CODE = `@vertex fn vertexMain(@location(0) at: vec2f) -> @builtin(position) vec4f {
    return vec4f(at, 0.0, 1.0); }
@fragment fn fragmentMain() -> @location(0) vec4f { return vec4f(1.0); }`;

/**
 * Asks the device: each draw lights a cell of its own where the stencil equals the reference,
 * which is set once.
 *
 * @param {any} device @param {any} queue
 * @param {ReturnType<typeof import('./device-answers.js').createDeviceAnswers>} answers
 * @returns {Promise<string>} `kept`, `forgotten`, or why it is not known
 */
export async function keepsLongPass(device, queue, answers){
    /** @type {any[]} */
    const made = [];
    /** @param {any} one */
    const keep = one=>{
        made.push(one);
        return one;
    };
    try
    {
        const module = device.createShaderModule({ label: 'long-pass', code: CODE });
        const face = { compare: 'equal' };
        const pipeline = await answers.of(device.createRenderPipelineAsync({ label: 'long-pass',
            layout: device.createPipelineLayout({ bindGroupLayouts: [] }),
            vertex: { module, entryPoint: 'vertexMain', buffers: [{ arrayStride: 8,
                attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] }] },
            fragment: { module, entryPoint: 'fragmentMain', targets: [{ format: 'rgba8unorm' }] },
            depthStencil: { format: 'depth24plus-stencil8', depthWriteEnabled: false,
                depthCompare: 'always', stencilFront: face, stencilBack: face } }),
        'its long pass');
        const corners = new Float32Array((DRAWS + 1) * 8);
        const indices = new Uint32Array((DRAWS + 1) * 6);
        for (let k = 0; k <= DRAWS; k++)
        {
            const left = k % COLUMNS * CELL / WIDTH * 2 - 1;
            const top = 1 - Math.floor(k / COLUMNS) * CELL / HEIGHT * 2;
            const right = left + CELL / WIDTH * 2;
            const bottom = top - CELL / HEIGHT * 2;
            corners.set([left, top, right, top, left, bottom, right, bottom], k * 8);
            indices.set([k * 4, k * 4 + 1, k * 4 + 2, k * 4 + 2, k * 4 + 1, k * 4 + 3], k * 6);
        }
        const [vertexBuffer, indexBuffer] = [[corners, 0x20], [indices, 0x10]].map(
            ([data, usage])=>{
                const { byteLength } = /** @type {Float32Array} */ (data);
                const buffer = keep(device.createBuffer({ label: 'long-pass', size: byteLength,
                    usage: /** @type {number} */ (usage) | 0x08 }));
                queue.writeBuffer(buffer, 0, data);
                return buffer;
            });
        const [colour, depth] = [['rgba8unorm', 0x11], ['depth24plus-stencil8', 0x10]].map(
            ([format, usage])=>keep(device.createTexture({ label: 'long-pass', format, usage,
                size: { width: WIDTH, height: HEIGHT } })));
        const read = keep(device.createBuffer({ label: 'long-pass', size: ROW_BYTES * HEIGHT,
            usage: 0x09 }));
        // A refusal here is an answer, not a frame lost.
        device.pushErrorScope('validation');
        const encoder = device.createCommandEncoder({ label: 'long-pass' });
        const pass = encoder.beginRenderPass({ label: 'long-pass',
            colorAttachments: [{ view: colour.createView(), loadOp: 'clear', storeOp: 'store',
                clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
            depthStencilAttachment: { view: depth.createView(), depthLoadOp: 'clear',
                depthClearValue: 1, depthStoreOp: 'store', stencilLoadOp: 'clear',
                stencilClearValue: REFERENCE, stencilStoreOp: 'store' } });
        pass.setPipeline(pipeline);
        pass.setVertexBuffer(0, vertexBuffer);
        pass.setIndexBuffer(indexBuffer, 'uint32');
        // With the reference a new pass has: seen, it says that nothing here can be believed.
        pass.drawIndexed(6, 1, DRAWS * 6);
        pass.setStencilReference(REFERENCE);
        for (let k = 0; k < DRAWS; k++)
        {
            pass.drawIndexed(6, 1, k * 6);
        }
        pass.end();
        encoder.copyTextureToBuffer({ texture: colour }, { buffer: read, bytesPerRow: ROW_BYTES },
            { width: WIDTH, height: HEIGHT });
        queue.submit([encoder.finish()]);
        const refused = await answers.of(device.popErrorScope(), 'its long pass');
        if (refused)
        {
            return `not measured: refused: ${refused.message}`;
        }
        await answers.of(read.mapAsync(1), 'its long pass');
        const pixels = new Uint8Array(read.getMappedRange());
        for (let k = 0; k <= DRAWS; k++)
        {
            const at = Math.floor(k / COLUMNS) * CELL * ROW_BYTES + k % COLUMNS * CELL * 4;
            if (pixels[at] > 127 !== k < DRAWS)
            {
                return k < DRAWS ? 'forgotten' : 'not measured: a draw was seen that must not be';
            }
        }
        return 'kept';
    }
    catch (e){
        return `not measured: ${errorText(e)}`;
    }
    finally
    {
        made.forEach(one=>one.destroy());
    }
}
