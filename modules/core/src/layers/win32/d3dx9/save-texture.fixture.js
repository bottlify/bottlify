/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bmpHeader, bmpRow, ddsHeader } from './save-texture.js';

/**
 * A DDS file of these levels.
 *
 * @param {number} format @param {{ width: number, height: number, bytes: Uint8Array }[]} levels
 * @returns {Uint8Array}
 */
export function writeDds(format, levels){
    const total = levels.reduce((sum, level)=>sum + level.bytes.length, 0);
    const out = new Uint8Array(128 + total);
    const [top] = levels;
    ddsHeader(out, format, { width: top.width, height: top.height, length: top.bytes.length },
        levels.length);
    let at = 128;
    for (const level of levels)
    {
        out.set(level.bytes, at);
        at += level.bytes.length;
    }
    return out;
}

/**
 * BMP or DIB, bottom row first. The source is BGRA or P8 with `colours`.
 * @param {Uint8Array} bgra @param {number} width @param {number} height
 * @param {boolean} alpha @param {boolean} [dib]
 * @param {import('../../../system/port.js').GuestFields} [colours]
 */
export function writeBmp(bgra, width, height, alpha, dib = false, colours){
    const bytes = alpha ? 4 : 3;
    const stride = (width * bytes + 3) & ~3;
    const header = dib ? 0 : 14;
    const out = new Uint8Array(header + 40 + stride * height);
    bmpHeader(out, width, height, alpha, header, stride);
    for (let y = 0; y < height; y++)
    {
        const row = header + 40 + (height - 1 - y) * stride;
        bmpRow(out, row, bgra, y * width, width, alpha, colours);
    }
    return out;
}
