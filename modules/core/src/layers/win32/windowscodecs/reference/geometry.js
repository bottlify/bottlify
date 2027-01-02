/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A picture turned and scaled in JavaScript, a pixel at a time: what the crate (`images-rust`) is
 * compared with, in no package.
 */

import { rowBytes } from '../formats.js';
import { codecOf } from './codecs.js';

/** @typedef {import('../formats.js').PixelFormat} PixelFormat */
/** @typedef {{ width: number, height: number }} Size */
/** @typedef {import('../sources.js').Rect} Rect */

/** @param {Uint8Array} out @param {number} target @param {number} x @param {Uint8Array} bytes
 * @param {number} from @param {number} col @param {number} bpp */
function movePixel(out, target, x, bytes, from, col, bpp){
    const to = target + Math.floor(x * bpp / 8);
    const at = from + Math.floor(col * bpp / 8);
    if (bpp < 8)
    {
        const value = bytes[at] >>> (8 - bpp - (col * bpp & 7));
        out[to] |= (value & ((1 << bpp) - 1)) << (8 - bpp - (x * bpp & 7));
        return;
    }
    for (let i = 0; i < bpp / 8; i++)
    {
        out[to + i] = bytes[at + i];
    }
}

/**
 * @param {PixelFormat} f @param {Uint8Array} bytes @param {number} pitch @param {Size} size
 * @param {number} options  WICBitmapTransformOptions @param {Rect} rect  of the picture turned
 */
export function turned(f, bytes, pitch, size, options, rect){
    const turns = options & 3;
    const swap = (turns & 1) === 1;
    const reverseX = !!(options & 8) !== (turns === 1 || turns === 2);
    const reverseY = !!(options & 16) !== (turns >= 2);
    const [width, height] = swap ? [size.height, size.width] : [size.width, size.height];
    const row = rowBytes(f, rect.width);
    const out = new Uint8Array(row * rect.height);
    for (let y = 0; y < rect.height; y++)
    {
        for (let x = 0; x < rect.width; x++)
        {
            const u = reverseX ? width - 1 - rect.x - x : rect.x + x;
            const v = reverseY ? height - 1 - rect.y - y : rect.y + y;
            const [col, line] = swap ? [v, u] : [u, v];
            movePixel(out, y * row, x, bytes, line * pitch, col, f.bpp);
        }
    }
    return out;
}

/**
 * @param {PixelFormat} f @param {Uint8Array} bytes @param {number} pitch @param {Size} size
 * @param {Size} target @param {number} mode  WICBitmapInterpolationMode @param {Rect} rect
 */
export function scaled(f, bytes, pitch, size, target, mode, rect){
    const sx = size.width / target.width;
    const sy = size.height / target.height;
    const row = rowBytes(f, rect.width);
    const out = new Uint8Array(row * rect.height);
    if (mode === 0 || f.indexed || !f.codec)
    {
        for (let y = 0; y < rect.height; y++)
        {
            const line = Math.min(size.height - 1, Math.floor((rect.y + y + 0.5) * sy));
            for (let x = 0; x < rect.width; x++)
            {
                const col = Math.min(size.width - 1, Math.floor((rect.x + x + 0.5) * sx));
                movePixel(out, y * row, x, bytes, line * pitch, col, f.bpp);
            }
        }
        return out;
    }
    const { read, write } = codecOf(f);
    for (let y = 0; y < rect.height; y++)
    {
        const line = new Float64Array(rect.width * 4);
        const totals = new Float64Array(rect.width);
        const top = (rect.y + y) * sy;
        const bottom = top + sy;
        for (let v = Math.floor(top); v < Math.min(size.height, Math.ceil(bottom)); v++)
        {
            const decoded = read(bytes.subarray(v * pitch, v * pitch + rowBytes(f, size.width)),
                size.width, null);
            const wy = Math.min(bottom, v + 1) - Math.max(top, v);
            for (let x = 0; x < rect.width; x++)
            {
                const left = (rect.x + x) * sx;
                const right = left + sx;
                for (let u = Math.floor(left); u < Math.min(size.width, Math.ceil(right)); u++)
                {
                    const w = wy * (Math.min(right, u + 1) - Math.max(left, u));
                    const alpha = decoded[u * 4 + 3];
                    // Weight by alpha so transparent neighbours do not bleed.
                    for (let c = 0; c < 3; c++)
                    {
                        line[x * 4 + c] += decoded[u * 4 + c] * w * alpha;
                    }
                    line[x * 4 + 3] += alpha * w;
                    totals[x] += w;
                }
            }
        }
        for (let x = 0; x < rect.width; x++)
        {
            const alpha = line[x * 4 + 3];
            for (let c = 0; c < 3; c++)
            {
                line[x * 4 + c] = alpha > 0 ? line[x * 4 + c] / alpha : 0;
            }
            line[x * 4 + 3] = totals[x] > 0 ? alpha / totals[x] : 0;
        }
        write(line, rect.width, f.linear, null, out.subarray(y * row, (y + 1) * row));
    }
    return out;
}
