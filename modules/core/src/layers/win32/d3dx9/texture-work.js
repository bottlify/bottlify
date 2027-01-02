/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { roomDenied } from '../../../system/byte-range.js';
import { asyncImageWork } from '../common/image-work.js';
import { layoutOf } from './formats.js';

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
 * Where a level lies: at an address of the program's, or in bytes of ours.
 *
 * @typedef {{ pitch: number, slicePitch: number } & ({ bits: number, held?: undefined }
 *     | { held: Uint8Array, bits?: undefined })} Place
 */
/** @typedef {import('./convert-level.js').Shape} Shape */

/**
 * A level's texels, packed: in place where they lie so and need not outlive their lock.
 *
 * @param {Guest} guest @param {Place} place @param {Shape} shape @param {Work} work
 * @param {boolean} kept  Whether they are to be there after it.
 */
export function readPlace(guest, { bits, held, pitch, slicePitch }, shape, work, kept){
    const { width, height, format, depth = 1 } = shape;
    const layout = layoutOf(format, width, height);
    const { rowBytes, rows } = layout;
    const slice = rowBytes * rows;
    const packed = (rows === 1 || pitch === rowBytes) && (depth === 1 || slicePitch === slice);
    if (held)
    {
        if (packed)
        {
            return held.subarray(0, slice * depth);
        }
        const out = work.allocate(slice * depth);
        for (let row = 0; row < rows * depth; row++)
        {
            const at = Math.floor(row / rows) * slicePitch + row % rows * pitch;
            out.set(held.subarray(at, at + rowBytes), row * rowBytes);
        }
        return out;
    }
    const there = packed && !kept ? guest.contiguous(bits, slice * depth) : null;
    if (there)
    {
        return there;
    }
    const out = work.allocate(slice * depth);
    for (let z = 0; z < depth; z++)
    {
        readRows(guest, bits + z * slicePitch, rows === 1 ? rowBytes : pitch, layout,
            out.subarray(z * slice, (z + 1) * slice));
    }
    return out;
}

/**
 * @param {Guest} guest @param {Place} place  The program's. @param {Shape} shape
 * @param {Uint8Array} bytes
 */
export function writePlace(guest, { bits, pitch, slicePitch }, { width, height, format, depth = 1 },
    bytes)
{
    const { rows } = layoutOf(format, width, height);
    const slice = bytes.length / depth;
    for (let z = 0; z < depth; z++)
    {
        writeRows(guest, /** @type {number} */ (bits) + z * slicePitch, pitch, rows,
            bytes.subarray(z * slice, (z + 1) * slice));
    }
}
