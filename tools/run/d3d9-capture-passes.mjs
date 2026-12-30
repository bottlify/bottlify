/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Diagnostic only. Run in a disposable, isolated worker so the instrumented
 * prototypes cannot affect any other device. Sample a central color patch before
 * each render target is reused. Keep only the statistics, never game textures.
 *
 * @param {any} device
 */
export function watchPasses(device){
    const views = new WeakMap();
    /** @type {any[]} */
    const passes = [];
    let watching = false, draw = 0;
    const view = GPUTexture.prototype.createView;
    GPUTexture.prototype.createView = function(/** @type {any} */ descriptor){
        const result = view.call(this, descriptor);
        views.set(result, { texture: this, mipLevel: descriptor?.baseMipLevel ?? 0,
            layer: descriptor?.baseArrayLayer ?? 0 });
        return result;
    };
    const begin = GPUCommandEncoder.prototype.beginRenderPass;
    GPUCommandEncoder.prototype.beginRenderPass = function(/** @type {any} */ descriptor){
        const pass = begin.call(this, descriptor);
        if (!watching)
        {
            return pass;
        }
        const { texture, mipLevel, layer } = views.get(descriptor.colorAttachments[0]?.view) ?? {};
        /** @type {any} */
        let viewport;
        const set = pass.setViewport;
        pass.setViewport = function(/** @type {any[]} */ ...args){
            viewport = args;
            set.apply(this, args);
        };
        const first = draw;
        const encoder = this;
        const end = pass.end;
        let vertices = 0;
        for (const name of ['draw', 'drawIndexed'])
        {
            const next = pass[name];
            pass[name] = function(/** @type {any[]} */ ...args){
                draw++;
                vertices += args[0]*(args[1] ?? 1);
                return next.apply(this, args);
            };
        }
        pass.end = function(){
            end.call(this);
            /** @type {any} */
            const summary = { first, draw, vertices, viewport };
            passes.push(summary);
            if (!texture || texture.sampleCount !== 1 || passes.length > 1000)
            {
                return;
            }
            const { format, usage } = texture;
            const width = Math.max(1, texture.width >> mipLevel);
            const height = Math.max(1, texture.height >> mipLevel);
            Object.assign(summary, { width, height, format });
            const bytes = /** @type {any} */ ({ rgba8unorm: 4, bgra8unorm: 4, rgba16float: 8,
                rg16float: 4, r32float: 4 })[format];
            if (!bytes || !(usage & GPUTextureUsage.COPY_SRC))
            {
                return;
            }
            const vw = Math.min(width, viewport?.[2] || width);
            const vh = Math.min(height, viewport?.[3] || height);
            const w = Math.min(64, vw), h = Math.min(64, vh);
            const bytesPerRow = Math.ceil(w * bytes / 256) * 256;
            const buffer = device.createBuffer({ size: bytesPerRow * h,
                usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            const origin = [(vw-w) >> 1, (vh-h) >> 1, layer];
            encoder.copyTextureToBuffer({ texture, mipLevel, origin },
                { buffer, bytesPerRow }, [w, h]);
            summary.sample = async()=>{
                await buffer.mapAsync(GPUMapMode.READ);
                const memory = buffer.getMappedRange();
                const data = format.endsWith('8unorm') ? new Uint8Array(memory)
                    : format.endsWith('16float') ? new Float16Array(memory)
                        : new Float32Array(memory);
                const channels = bytes / data.BYTES_PER_ELEMENT;
                const means = new Array(channels).fill(0);
                for (let y = 0; y < h; y++)
                {
                    for (let x = 0; x < w * channels; x++)
                    {
                        means[x % channels] += data[y * bytesPerRow / data.BYTES_PER_ELEMENT + x];
                    }
                }
                if (format === 'bgra8unorm')
                {
                    [means[0], means[2]] = [means[2], means[0]];
                }
                const scale = data.BYTES_PER_ELEMENT === 1 ? 255 : 1;
                summary.mean = means.map(v=>Number((v/(scale*w*h)).toFixed(5)));
                buffer.unmap();
                buffer.destroy();
                delete summary.sample;
            };
        };
        return pass;
    };
    return {
        start(){ watching = true; },
        async result(){
            watching = false;
            await Promise.all(passes.map(pass=>pass.sample?.()));
            return passes;
        },
    };
}
