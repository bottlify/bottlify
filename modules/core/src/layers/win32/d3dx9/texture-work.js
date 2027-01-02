/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { roomDenied } from '../../../system/byte-range.js';
import { asyncImageWork } from '../common/image-work.js';
import { FMT, layoutOf } from './formats.js';
import { texelsOf } from '../images-rust/texels.js';

/** @typedef {import('../common/image-work.js').Work} Work */
/** @typedef {import('../common/guest.js').Guest} Guest */
/** @typedef {{ rowBytes: number, rows: number }} Layout */

const E_OUTOFMEMORY = 0x8007000e;

/** @param {Guest} guest @param {(work: Work) => Promise<number>} use */
export async function textureWork(guest, use){
    try
    {
        return await asyncImageWork(guest.run, use);
    }
    catch (e){
        if (roomDenied(e))
        {
            return E_OUTOFMEMORY;
        }
        throw e;
    }
}

/**
 * Pack exactly the active bytes while the surface is locked.
 * @param {Guest} guest @param {number} bits @param {number} pitch
 * @param {Layout} layout @param {Uint8Array} into
 */
export function readRows(guest, bits, pitch, { rowBytes, rows }, into){
    if (pitch === rowBytes)
    {
        return guest.snapshot(bits, rows * rowBytes, into);
    }
    for (let row = 0; row < rows; row++)
    {
        guest.snapshot(bits + row * pitch, rowBytes,
            into.subarray(row * rowBytes, (row + 1) * rowBytes));
    }
    return into;
}

/**
 * @param {Guest} guest @param {number} bits @param {number} pitch
 * @param {number} rows @param {Uint8Array} bytes
 */
export function writeRows(guest, bits, pitch, rows, bytes){
    const rowBytes = bytes.length / rows;
    if (pitch === rowBytes)
    {
        guest.setBytes(bits, bytes);
        return;
    }
    for (let row = 0; row < rows; row++)
    {
        guest.setBytes(bits + row * pitch, bytes.subarray(row * rowBytes, (row + 1) * rowBytes));
    }
}

/**
 * A surface copy keeps the original bits. Conversion consumes the lock
 * synchronously and keeps only the decoded plane through subsequent calls.
 * @param {Guest} guest @param {Work} work @param {number} bits @param {number} pitch
 * @param {{ format: number, width: number, height: number }} area @param {boolean} [copy]
 */
export function readLevel(guest, work, bits, pitch, { format, width, height }, copy = false){
    const layout = layoutOf(format, width, height);
    const { rowBytes, rows } = layout;
    if (copy || format === FMT.A8R8G8B8)
    {
        return readRows(guest, bits, pitch, layout, work.allocate(rows * rowBytes));
    }
    const pixels = work.allocate(width * height * 4);
    const level = { format, width, height };
    const to = { format: FMT.A8R8G8B8, width, height };
    const length = pitch * (rows - 1) + rowBytes;
    const there = pitch >= rowBytes ? guest.contiguous(bits, length) : null;
    const texels = texelsOf(guest.run);
    if (there)
    {
        return texels.transfer(there, level, pitch, pixels, to, width * 4);
    }
    // Its pages lie apart, or its rows run upwards: packed first.
    const mark = work.head;
    const packed = readRows(guest, bits, pitch, layout, work.allocate(rows * rowBytes));
    texels.transfer(packed, level, rowBytes, pixels, to, width * 4);
    work.rewind(mark);
    return pixels;
}
