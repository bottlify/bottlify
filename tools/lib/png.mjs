/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Pixels as a PNG, for every tool that writes a picture.
 *
 * A frame is written opaque: the page shows it so, whatever alpha the program
 * left in its back buffer, and a viewer would show that alpha as white.
 */

import { deflateSync } from 'node:zlib';
import { crc32 } from '../../modules/core/src/system/hash.js';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** @param {string} type @param {Buffer} body */
const chunk = (type, body)=>{
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, 'latin1');
    const check = Buffer.alloc(4);
    check.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
    return Buffer.concat([head, body, check]);
};

/**
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} pixels  Four bytes a pixel.
 * @param {{ order: 'rgba' | 'bgra', alpha: boolean, pitch?: number }} layout
 *   The pixels' byte order, whether the fourth byte is an alpha to keep
 *   (a texture's) or not (a frame's, a DIB's), and the bytes from one row to
 *   the next where that is more than a row's own.
 * @returns {Buffer}
 */
export function toPng(width, height, pixels, { order, alpha, pitch = width * 4 }){
    const [red, blue] = order === 'rgba' ? [0, 2] : [2, 0];
    const stride = width * 4 + 1;
    const rows = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y++)
    {
        for (let x = 0; x < width; x++)
        {
            const from = y * pitch + x * 4;
            const to = y * stride + 1 + x * 4;
            rows[to] = pixels[from + red];
            rows[to + 1] = pixels[from + 1];
            rows[to + 2] = pixels[from + blue];
            rows[to + 3] = alpha ? pixels[from + 3] : 0xff;
        }
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    // Eight bits a channel, colour with alpha.
    header[8] = 8;
    header[9] = 6;
    return Buffer.concat([SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(rows)),
        chunk('IEND', Buffer.alloc(0))]);
}
