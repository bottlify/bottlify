/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { deflateSync } from 'node:zlib';

/** @param {string} type @param {number[] | Uint8Array} body */
function chunk(type, body){
    const out = new Uint8Array(12 + body.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, body.length);
    out.set([...type].map(c=>c.charCodeAt(0)), 4);
    out.set(body, 8);
    // The CRC is not checked by the reader; zero stands in for it.
    return out;
}

/**
 * A PNG of the given header fields and filtered rows (each row its filter byte first).
 *
 * @param {{ width: number, height: number, depth: number, colour: number, interlace?: number,
 *     palette?: number[], trns?: number[] }} h
 * @param {number[]} raw @param {number} [split]
 */
export function png(h, raw, split = 5){
    const ihdr = new Uint8Array(13);
    const view = new DataView(ihdr.buffer);
    view.setUint32(0, h.width);
    view.setUint32(4, h.height);
    ihdr.set([h.depth, h.colour, 0, 0, h.interlace ?? 0], 8);
    const parts = [Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
        chunk('IHDR', ihdr)];
    if (h.palette)
    {
        parts.push(chunk('PLTE', h.palette));
    }
    if (h.trns)
    {
        parts.push(chunk('tRNS', h.trns));
    }
    const z = deflateSync(Uint8Array.from(raw));
    parts.push(chunk('IDAT', z.subarray(0, split)), chunk('IDAT', z.subarray(split)),
        chunk('IEND', []));
    return Uint8Array.from(parts.flatMap(p=>[...p]));
}
