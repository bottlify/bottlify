/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { BufferUsage, MapMode, TextureUsage } from '../webgpu/gpu-flags.js';

// Overshoot the normalized range, then use the signed WebGPU clamp to
// specify the exact D3D9 offset. This only works for a constant term.
// A floating depth backend can have an arbitrarily small step near z=0.
export const clampSteps = 1 << 30;
const positive = 1, negative = 2;
const capabilities = new WeakMap();

/**
 * Only run on first use of a nonzero constant offset, once per device
 * and actual depth format. Stay on the shader path while the read is pending.
 *
 * @param {any} device @param {any} format @param {number} bias
 */
export function supportsDepthClamp(device, format, bias){
    let table = capabilities.get(device);
    if (!table)
    {
        capabilities.set(device, table = new Map());
    }
    if (!table.has(format))
    {
        table.set(format, 0);
        check(device, format).then(ok=>table.set(format, ok), ()=>{});
    }
    return Boolean(table.get(format) & (bias > 0 ? positive : negative));
}

/**
 * A 2 by 1 target probes both signs. The first pair must distinguish
 * z=0 from z=0.25, including backends that back depth24plus with float.
 * The second pair rejects an ignored or incorrectly signed clamp.
 *
 * @param {any} device @param {string} format
 */
async function check(device, format){
    let color, depth, buffer, error;
    try
    {
        device.pushErrorScope('validation');
        try
        {
            const size = [2, 1];
            color = device.createTexture({ size, format: 'rgba8unorm',
                usage: TextureUsage.RENDER_ATTACHMENT | TextureUsage.COPY_SRC });
            depth = device.createTexture({ size, format, usage: TextureUsage.RENDER_ATTACHMENT });
            buffer = device.createBuffer({ size: 512,
                usage: BufferUsage.MAP_READ | BufferUsage.COPY_DST });
            const module = device.createShaderModule({ code: `
                @vertex fn vertex(@builtin(vertex_index) n: u32,
                        @builtin(instance_index) i: u32) -> @builtin(position) vec4f {
                    let p = vec2f(f32(n & 1u), f32(n >> 1u)) * 4.0 - 1.0;
                    return vec4f(p, f32(i) * 0.25, 1.0);
                }
                @fragment fn pixel() -> @location(0) vec4f { return vec4f(1.0); }
            ` });
            const pair = [1, -1].map(sign=>device.createRenderPipeline({
                layout: 'auto', vertex: { module, entryPoint: 'vertex' },
                fragment: { module, entryPoint: 'pixel', targets: [{ format: 'rgba8unorm' }] },
                depthStencil: { format, depthWriteEnabled: false, depthCompare: 'less',
                    depthBias: sign * clampSteps, depthBiasClamp: sign * 0.25 },
            }));
            const encoder = device.createCommandEncoder();
            const view = depth.createView();
            const target = color.createView();
            for (let row = 0; row < 2; row++)
            {
                const pass = encoder.beginRenderPass({
                    colorAttachments: [{ view: target, loadOp: 'clear', storeOp: 'store',
                        clearValue: [0, 0, 0, 0] }],
                    depthStencilAttachment: { view, depthLoadOp: 'clear', depthStoreOp: 'discard',
                        stencilReadOnly: format === 'depth24plus-stencil8',
                        depthClearValue: row ? 0.625 : 0.125 },
                });
                for (let x = 0; x < 2; x++)
                {
                    pass.setPipeline(pair[x]);
                    pass.setScissorRect(x, 0, 1, 1);
                    // (0+.25, .25-.25) vs .125, then (.25+.25, 1-.25) vs .625.
                    pass.draw(3, 1, 0, row ? 1 + x * 3 : x);
                }
                pass.end();
                encoder.copyTextureToBuffer({ texture: color },
                    { buffer, offset: row * 256, bytesPerRow: 256 }, size);
            }
            device.queue.submit([encoder.finish()]);
        }
        finally
        {
            // Pop synchronously so the application's work cannot enter this scope.
            error = device.popErrorScope();
        }
        if (await error)
        {
            return 0;
        }
        await buffer.mapAsync(MapMode.READ);
        const words = new Uint32Array(buffer.getMappedRange());
        // With floating depth the maximum representable bias step can
        // vanish at zero. A negative overshoot still reaches the required
        // min(abs(bias), z): 2^30 units exceed z even for 23 mantissa bits.
        // Positive bias has no such bound, so require a pass at z=0 too.
        const up = words[0] === 0 && words[64] === 0xffffffff;
        const down = words[1] === 0xffffffff && words[65] === 0;
        return (up ? positive : 0) | (down ? negative : 0);
    }
    finally
    {
        buffer?.destroy();
        depth?.destroy();
        color?.destroy();
    }
}
