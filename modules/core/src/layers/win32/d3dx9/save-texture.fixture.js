/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ddsHeader } from './dds.js';

/**
 * A DDS file of these levels.
 *
 * @param {number} format @param {{ width: number, height: number, bytes: Uint8Array }[]} levels
 * @returns {Uint8Array}
 */
export function writeDds(format, levels){
    const out = new Uint8Array(128 + levels.reduce((sum, level)=>sum + level.bytes.length, 0));
    const [{ width, height }] = levels;
    ddsHeader(out, { format, width, height, depth: 1, mipLevels: levels.length, cube: false });
    let at = 128;
    for (const level of levels)
    {
        out.set(level.bytes, at);
        at += level.bytes.length;
    }
    return out;
}

/**
 * The bitmap file of a picture, written from the format's description alone: what the saver's
 * own is held to.
 *
 * @param {Uint8Array} bgra @param {number} width @param {number} height @param {boolean} alpha
 */
export function writeBmp(bgra, width, height, alpha){
    const bytes = alpha ? 4 : 3;
    const stride = Math.ceil(width * bytes / 4) * 4;
    const out = new Uint8Array(54 + stride * height);
    const view = new DataView(out.buffer);
    out.set([0x42, 0x4d]);
    [[2, out.length], [10, 54], [14, 40], [18, width], [22, height], [26, 1 | bytes * 8 << 16],
        [34, stride * height], [38, 2835], [42, 2835]].forEach(([at, value])=>
        view.setUint32(at, value, true));
    for (let i = 0; i < width * height; i++)
    {
        out.set(bgra.subarray(i * 4, i * 4 + bytes),
            54 + (height - 1 - Math.floor(i / width)) * stride + i % width * bytes);
    }
    return out;
}
