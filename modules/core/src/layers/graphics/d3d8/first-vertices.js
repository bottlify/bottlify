/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * first-vertices - what the first vertices of a shader's draw hold, for a frame dump: a picture
 * drawn black under right shaders is a constant or a vertex's element that came as zero.
 */

import { D3DDECLTYPE, DECLTYPE_BYTES } from '../d3d9/declaration.js';

/** Vertices a line shows. */
const SHOWN = 4;

/** @param {Uint8Array} bytes */
export function hexOf(bytes){
    let text = '';
    for (let at = 0; at < bytes.length; at++)
    {
        text += bytes[at].toString(16).padStart(2, '0');
    }
    return text;
}

/** An element as it lies: floats as numbers, anything else in hex.
 * @param {Uint8Array} bytes @param {number} type  D3DDECLTYPE */
function valueOf(bytes, type){
    if (type > D3DDECLTYPE.FLOAT4)
    {
        return hexOf(bytes);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    let text = '';
    for (let at = 0; at < bytes.length; at += 4)
    {
        text += `${at > 0 ? ',' : ''}${Number(view.getFloat32(at, true).toPrecision(4))}`;
    }
    return text;
}

/**
 * The vertex a draw's index-th is: from `first` on, or the one its index names.
 *
 * @param {any} guest  the program's memory's port
 * @param {{ first: number, indices?: number, size?: number }} order  `indices`, where they lie,
 *     each of `size` bytes, counted from `first`
 * @param {number} index
 */
function vertexAt(guest, { first, indices, size = 2 }, index){
    if (indices === undefined)
    {
        return first + index;
    }
    return first + (size === 2 ? guest.u16(indices + index * 2) : guest.u32(indices + index * 4));
}

/**
 * @param {any} guest @param {readonly any[] | null} elements  the declaration's
 * @param {(stream: number) => { base: number, length: number, start: number, stride: number }
 *     | null} streamOf  where a stream's bytes lie, null for none in the program's memory
 * @param {number} count  the draw's vertices @param {Parameters<typeof vertexAt>[1]} order
 */
export function firstVertices(guest, elements, streamOf, count, order){
    if (elements === null)
    {
        return '-';
    }
    let text = '';
    // cold: a frame dump's.
    for (let index = 0; index < Math.min(SHOWN, count); index++)
    {
        const vertex = vertexAt(guest, order, index);
        let held = '';
        for (let k = 0; k < elements.length; k++)
        {
            const { Stream, Offset, Type, Usage, UsageIndex } = elements[k];
            const stream = streamOf(Stream);
            const length = DECLTYPE_BYTES[Type] ?? 0;
            const at = stream ? stream.start + vertex * stream.stride + Offset : -1;
            const there = stream !== null && length > 0 && at >= 0 && at + length <= stream.length;
            held += `${k > 0 ? ' ' : ''}u${Usage}/${UsageIndex}=${there
                ? valueOf(guest.snapshot(stream.base + at, length), Type) : '?'}`;
        }
        text += `(${held})`;
    }
    return text || '-';
}
