/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A film's luma and colour differences as a bitmap GDI draws, by the crate beside (`yuv-rust`). */

import { rustModule } from '../../../system/rust-module.js';
import { fourcc } from '../mfplat/formats.js';
import { YUV_32, YUV_64 } from './yuv-rust/yuv.bytes.js';

/** The number the crate knows each subtype by. @type {Readonly<Record<string, number>>} */
export const KINDS = Object.freeze({ [fourcc('YV12')]: 0, [fourcc('I420')]: 1,
    [fourcc('IYUV')]: 1, [fourcc('NV12')]: 2, [fourcc('YUY2')]: 3, [fourcc('UYVY')]: 4 });

/** @typedef {(kind: number, from: number, to: number, width: number, height: number) => void}
 *     Converter  from a picture of even sides at an address to its bitmap at another */
/** One for a run's memory. @type {WeakMap<object, Converter>} */
const linked = new WeakMap();

/** @param {{ memory: WebAssembly.Memory }} run @returns {Converter} */
export function yuvOf(run){
    const known = linked.get(run.memory);
    if (known)
    {
        return known;
    }
    const { convert } = /** @type {{ convert: (...numbers: number[]) => void }} */ (
        /** @type {unknown} */ (rustModule(run.memory, YUV_32, YUV_64)));
    /** @type {Converter} */
    const made = (kind, from, to, width, height)=>convert(kind, from >>> 0, from / 2 ** 32,
        to >>> 0, to / 2 ** 32, width, height);
    linked.set(run.memory, made);
    return made;
}
