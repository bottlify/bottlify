/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The loops of D3DX's conversions as a thread has them (`levels-rust`), over planes of four floats
 * a texel, which lie in the run's memory.
 */

import { liesIn } from '../../../system/buffer-now.js';
import { rustModule } from '../../../system/rust-module.js';
import { FMT } from './formats.js';
import { LEVELS_32, LEVELS_64 } from './levels-rust/levels.bytes.js';
import { CXV8U8, lacking, rangeBetween, texelForm } from './texel-floats.js';

/** @typedef {import('../common/image-work.js').Work} Work */
/** @typedef {(...args: number[]) => void} Loop */
/** @typedef {{ read_texels: Loop, write_texels: Loop, read_blocks: Loop, scale: Loop,
 *     weigh: Loop }} Loops */

/** A channel of a form, as the crate reads it: where its bits begin, how many, how they are held
 * and what there is without them. */
const FORM = Object.freeze({ bytes: 16, kinds: [null, 'unorm', 'snorm', 'half', 'float'] });

/** One for a run's memory. @type {WeakMap<object, Loops>} */
const linked = new WeakMap();

/** @param {Work} work */
function loopsOf({ run }){
    if (!run)
    {
        throw new Error('levels: a level is converted in the run\'s memory, and there is no run');
    }
    const known = linked.get(run.memory)
        ?? /** @type {any} */ (rustModule(run.memory, LEVELS_32, LEVELS_64));
    linked.set(run.memory, known);
    return /** @type {Loops} */ (known);
}

/** A plane of so many floats, zero or not. @param {Work} work @param {number} count */
export function planeOf(work, count){
    const room = work.allocate(count * 4 + 4);
    return new Float32Array(room.buffer, room.byteOffset + (-room.byteOffset & 3), count);
}

/** Where bytes lie for the crate: in place, or copied where they are not the run's.
 * @param {Work} work @param {Uint8Array} bytes */
function placed(work, bytes){
    if (work.run && liesIn(bytes, work.run.memory))
    {
        return bytes.byteOffset;
    }
    const copy = work.allocate(bytes.length);
    copy.set(bytes);
    return copy.byteOffset;
}

/** @param {Work} work @param {number} format */
function formAt(work, format){
    const form = /** @type {import('./texel-floats.js').TexelForm} */ (texelForm(format));
    const out = work.allocate(4 * FORM.bytes);
    const view = new DataView(out.buffer, out.byteOffset, out.length);
    form.channels.forEach((field, channel)=>{
        const at = channel * FORM.bytes;
        view.setUint32(at, field?.from ?? 0, true);
        view.setUint32(at + 4, field?.count ?? 0, true);
        view.setUint32(at + 8, FORM.kinds.indexOf(field?.stored ?? null), true);
        view.setFloat32(at + 12, lacking(format, channel), true);
    });
    return { at: out.byteOffset, size: form.bytes, grey: Number(form.grey),
        spare: form.spare ? (2 ** form.spare.count - 1) * 2 ** form.spare.from : 0 };
}

/**
 * Packed texels as floats, in the range each channel is held in.
 *
 * @param {Work} work @param {number} format @param {Uint8Array} bytes @param {Float32Array} rgba
 */
export function readTexels(work, format, bytes, rgba){
    const mark = work.head;
    const { at, size } = formAt(work, format);
    loopsOf(work).read_texels(at, size, placed(work, bytes), rgba.byteOffset, rgba.length / 4);
    work.rewind(mark);
    if (format === CXV8U8)
    {
        for (let i = 0; i < rgba.length; i += 4)
        {
            const rest = Math.fround(1 - Math.fround(rgba[i] ** 2))
                - Math.fround(rgba[i + 1] ** 2);
            rgba[i + 2] = Math.sqrt(Math.max(0, rest));
        }
    }
}

/**
 * Floats packed as a format's texels: each channel in the range the format holds it in.
 *
 * @param {Work} work @param {number} format @param {Float32Array} rgba @param {Uint8Array} out
 * @param {{ width: number, height: number } | null} [dither]  A slice's size, to dither it.
 */
export function writeTexels(work, format, rgba, out, dither = null){
    const mark = work.head;
    const { at, size, grey, spare } = formAt(work, format);
    loopsOf(work).write_texels(at, size, grey, spare, rgba.byteOffset, out.byteOffset,
        rgba.length / 4, dither?.width ?? 0, dither?.height ?? 0);
    work.rewind(mark);
}

/** The blocks of a format as their colours are held. @type {Map<number, number>} */
const BLOCKS = new Map([[FMT.DXT1, 1], [FMT.DXT2, 3], [FMT.DXT3, 3], [FMT.DXT4, 5],
    [FMT.DXT5, 5]]);

/**
 * @param {Work} work @param {number} format @param {Uint8Array} blocks @param {number} width
 * @param {number} height @param {Float32Array} rgba
 */
export function readBlocks(work, format, blocks, width, height, rgba){
    const mark = work.head;
    loopsOf(work).read_blocks(/** @type {number} */ (BLOCKS.get(format)), placed(work, blocks),
        rgba.byteOffset, width, height);
    work.rewind(mark);
}

/**
 * Channels brought from the range one format holds them in to another's.
 *
 * @param {Work} work @param {Float32Array} rgba @param {number} from @param {number} to
 */
export function changeRange(work, rgba, from, to){
    for (let channel = 0; channel < 4; channel++)
    {
        const [by, more] = rangeBetween(from, to, channel);
        by === 1 || loopsOf(work).scale(rgba.byteOffset, rgba.length / 4, channel, by, more);
    }
}

/**
 * A plane made another size along one side, as `resample.js` asks it.
 *
 * @param {Work} work @returns {import('./resample.js').Along}
 */
export const alongOf = work=>(rgba, sizes, axis, taps)=>{
    const run = sizes.slice(0, axis).reduce((product, size)=>product * size, 4);
    const above = sizes.slice(axis + 1).reduce((product, size)=>product * size, 1);
    const out = planeOf(work, run * taps.length * above);
    const mark = work.head;
    const starts = work.allocate((taps.length + 1) * 4);
    const count = taps.reduce((sum, some)=>sum + some.length, 0);
    const picks = work.allocate(count * 16);
    const [words, doubles] = [starts, picks].map(({ buffer, byteOffset, length })=>
        new DataView(buffer, byteOffset, length));
    let next = 0;
    taps.forEach((some, to)=>{
        words.setUint32(to * 4, next, true);
        for (const [index, weight] of some)
        {
            doubles.setFloat64(next * 16, index, true);
            doubles.setFloat64(next * 16 + 8, weight, true);
            next++;
        }
    });
    words.setUint32(taps.length * 4, next, true);
    loopsOf(work).weigh(rgba.byteOffset, out.byteOffset, starts.byteOffset, picks.byteOffset, run,
        sizes[axis], taps.length, above);
    work.rewind(mark);
    return out;
};
