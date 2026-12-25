/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two of the renderer's shaders as a fake device runs them (`fake-device.fixture.js`
 * `options.programs`), by their modules' labels: the clear (`wgsl.js`
 * generateClear), which fills the scissor with its colour through the
 * pipeline's write mask, and the blit (generateBlit), where each target texel
 * takes the source texel its centre maps to, read nearest as the shader with a
 * nearest sampler does. Targets hold RGBA bytes or half floats.
 */

import { fromHalf, toHalf } from '../../../system/floats.js';
import { GL } from './constants.js';
import { decodeS3tc } from './texture.js';

/** The S3TC format a BC device format holds. @type {Record<string, number>} */
const S3TC_OF = {
    'bc1-rgba-unorm': GL.COMPRESSED_RGBA_S3TC_DXT1_EXT,
    'bc2-rgba-unorm': GL.COMPRESSED_RGBA_S3TC_DXT3_EXT,
    'bc3-rgba-unorm': GL.COMPRESSED_RGBA_S3TC_DXT5_EXT,
};

/**
 * A level's texels as RGBA bytes or half floats.
 *
 * @param {{ format: string, width: number, height: number, bytes: Uint8Array | null }} level
 */
function texelsOf(level){
    if (!level.bytes)
    {
        throw new Error(`a draw read a ${level.format} level the fake keeps nothing of`);
    }
    if (level.format === 'rgba8unorm')
    {
        return level.bytes;
    }
    if (level.format === 'rgba16float')
    {
        return new Uint16Array(level.bytes.buffer, level.bytes.byteOffset, level.bytes.length / 2);
    }
    const s3tc = S3TC_OF[level.format];
    const texels = s3tc === undefined ? null
        : decodeS3tc(level.bytes, s3tc, level.width, level.height);
    if (!texels)
    {
        throw new Error(`a draw read a level of ${level.format}, which this model does not`);
    }
    return texels;
}

/**
 * The target's texels a draw writes, inside its scissor, each from `texel(x, y)`.
 *
 * @param {any} draw @param {(x: number, y: number) => ArrayLike<number>} texel
 */
function fill(draw, texel){
    const { target } = draw;
    const half = target.format === 'rgba16float';
    if ((!half && target.format !== 'rgba8unorm') || !target.bytes)
    {
        throw new Error(`a draw into ${target.format}, which this model does not make`);
    }
    const pixels = half ? new Uint16Array(target.bytes.buffer, target.bytes.byteOffset,
        target.bytes.length / 2) : target.bytes;
    const mask = draw.pipeline?.descriptor?.fragment?.targets?.[0]?.writeMask ?? 0xf;
    const [x0, y0, width, height] = draw.scissor ?? [0, 0, target.width, target.height];
    for (let y = y0; y < Math.min(y0 + height, target.height); y++)
    {
        for (let x = x0; x < Math.min(x0 + width, target.width); x++)
        {
            const value = texel(x, y);
            for (let channel = 0; channel < 4; channel++)
            {
                if (mask & 1 << channel)
                {
                    const v = value[channel];
                    pixels[(y * target.width + x) * 4 + channel] = half ? toHalf(v)
                        : Math.round(Math.max(0, Math.min(1, v)) * 255);
                }
            }
        }
    }
}

/** @param {any} draw @param {number} binding */
const bound = (draw, binding)=>draw.bindings.find((/** @type {any} */ entry)=>
    entry.binding === binding);

/** @param {any} draw  what the fake hands a program */
function clear(draw){
    const uniforms = bound(draw, 0)?.bytes;
    if (!uniforms)
    {
        throw new Error('a clear with no colour bound');
    }
    const colour = new Float32Array(uniforms.slice(0, 16).buffer);
    fill(draw, ()=>colour);
}

/** @param {any} draw  what the fake hands a program */
function blit(draw){
    const uniforms = bound(draw, 0)?.bytes;
    const source = bound(draw, 1)?.texture;
    const sampler = bound(draw, 2)?.resource;
    if (sampler?.descriptor?.magFilter === 'linear' || sampler?.descriptor?.minFilter === 'linear')
    {
        throw new Error('a filtered blit, which this model does not draw');
    }
    if (!source || !uniforms)
    {
        throw new Error('a blit with nothing bound to read');
    }
    const u = new Float32Array(uniforms.slice(0, 64).buffer);
    const from = texelsOf(source);
    const half = from instanceof Uint16Array;
    const colour = new Float32Array(4);
    const height = draw.target.height;
    fill(draw, (x, y)=>{
        const windowY = u[14] > 0 ? height - (y + 0.5) : y + 0.5;
        const atX = u[0] + (x + 0.5 - u[4]) / (u[6] - u[4]) * (u[2] - u[0]);
        const atY = u[1] + (windowY - u[5]) / (u[7] - u[5]) * (u[3] - u[1]);
        const v = (u[10] > 0 ? u[9] - atY : atY) / u[9];
        const sx = Math.min(source.width - 1, Math.max(0, Math.floor(atX / u[8] * source.width)));
        const sy = Math.min(source.height - 1, Math.max(0, Math.floor(v * source.height)));
        const at = (sy * source.width + sx) * 4;
        for (let channel = 0; channel < 4; channel++)
        {
            const value = from[at + channel];
            colour[channel] = half ? fromHalf(value) : value / 255;
        }
        return colour;
    });
}

/** The programs, by their modules' labels. */
export const glPrograms = { 'gl:clear': clear, 'gl:blit': blit };
