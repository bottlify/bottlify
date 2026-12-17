/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ownedBuffer } from '../../../../system/buffers.js';

const STAGING_BYTES = 1 << 20;
const STAGING = { layer: 'graphics', purpose: 'upload staging' };
/** @type {ArrayBufferLike | undefined} */
let staging;

/** A queue refuses even a fixed view if its buffer can grow (A299). @param {ArrayBufferView} view */
function needsCopy(view){
    const buffer = /** @type {any} */ (view.buffer);
    return buffer.resizable || buffer.growable;
}

/**
 * Each queue write copies before it returns, so the next piece can reuse the same room.
 * @param {ArrayBufferView} view @param {number} offset @param {number} length
 */
function stage(view, offset, length){
    if (offset + length > view.byteLength)
    {
        throw new RangeError('upload exceeds the source view');
    }
    staging ??= ownedBuffer(STAGING, STAGING_BYTES);
    const bytes = new Uint8Array(staging, 0, length);
    bytes.set(new Uint8Array(view.buffer, view.byteOffset + offset, length));
    return bytes;
}

/**
 * @param {Pick<import('../contract.js').GpuQueueLike, 'writeBuffer'>} queue
 * @param {any} buffer @param {number} offset @param {ArrayBufferView} view
 */
export function writeBufferFrom(queue, buffer, offset, view){
    if (!needsCopy(view))
    {
        queue.writeBuffer(buffer, offset, view);
        return;
    }
    // A whole staging buffer leaves the next write four-byte aligned.
    const length = view.byteLength;
    for (let at = 0; at < length; at += STAGING_BYTES)
    {
        const count = Math.min(STAGING_BYTES, length - at);
        queue.writeBuffer(buffer, offset + at, stage(view, at, count));
    }
}

/**
 * Frame pixels are four bytes each. Other uploads supply their format's block geometry.
 * @param {Pick<import('../contract.js').GpuQueueLike, 'writeTexture'>} queue
 * @param {any} destination
 * @param {ArrayBufferView} view
 * @param {{ offset?: number, bytesPerRow: number, rowsPerImage?: number }} layout
 * @param {{ width: number, height: number, depthOrArrayLayers?: number } | number[]} size
 * @param {{ blockWidth: number, blockHeight: number, bytesPerBlock: number }} [info]
 */
export function writeTextureFrom(queue, destination, view, layout, size, info){
    if (!needsCopy(view))
    {
        queue.writeTexture(destination, view, layout, size);
        return;
    }
    const { width, height, depthOrArrayLayers = 1 } = Array.isArray(size)
        ? { width: size[0], height: size[1], depthOrArrayLayers: size[2] } : size;
    if (depthOrArrayLayers === 1 && view.byteLength <= STAGING_BYTES)
    {
        queue.writeTexture(destination, stage(view, 0, view.byteLength), layout, size);
        return;
    }
    const { blockWidth = 1, blockHeight = 1, bytesPerBlock = 4 } = info ?? {};
    const columns = width / blockWidth;
    const rows = height / blockHeight;
    const { offset = 0, bytesPerRow, rowsPerImage = rows } = layout;
    const { x = 0, y = 0, z = 0 } = destination.origin ?? {};
    const band = Math.max(1, Math.floor(STAGING_BYTES / bytesPerRow));
    const across = Math.floor(STAGING_BYTES / bytesPerBlock);
    for (let layer = 0; layer < depthOrArrayLayers; layer++)
    {
        for (let row = 0; row < rows; row += band)
        {
            const count = Math.min(band, rows - row);
            const start = offset + (layer * rowsPerImage + row) * bytesPerRow;
            // Only a single oversized row needs more than one column range.
            for (let col = 0; col < columns; col += across)
            {
                const blocks = Math.min(across, columns - col);
                const length = (count - 1) * bytesPerRow + blocks * bytesPerBlock;
                const origin = { x: x + col * blockWidth, y: y + row * blockHeight, z: z + layer };
                queue.writeTexture({ ...destination, origin },
                    stage(view, start + col * bytesPerBlock, length),
                    { ...layout, offset: 0 },
                    { width: blocks * blockWidth, height: count * blockHeight,
                        depthOrArrayLayers: 1 });
            }
        }
    }
}
