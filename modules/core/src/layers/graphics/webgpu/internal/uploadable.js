/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ownedBuffer } from '../../../../system/buffers.js';

/**
 * The one buffer bytes of a resizable or growable buffer pass through on their way to a GPU
 * queue, grown to the largest such upload and kept. A queue takes a view of shared memory -
 * the guest's, the run's, a fixed-length SharedArrayBuffer - as it is (Chrome 159 measured,
 * 2026-12-12), and refuses only one whose buffer can change length; a queue copies what it is
 * handed before it returns (writeBuffer, writeTexture), so one buffer serves every such upload
 * and none makes an array of its own.
 */
let staging = new ArrayBuffer(0);

/** What the staging buffer is listed as (`system/buffers.js`). */
const STAGING = { layer: 'graphics', purpose: 'upload staging' };

/**
 * Bytes a GPU queue takes (writeBuffer, writeTexture): a view of a fixed-length buffer, shared
 * or not, as it is; one of a resizable or growable buffer through the staging buffer, valid
 * until the next call - each caller hands it to the queue at once. Node's fake queues take
 * anything, which is how Doom 3's engine thread failed only in a browser.
 *
 * @template {ArrayBufferView} T
 * @param {T} view
 * @returns {T}
 */
export function uploadable(view){
    const buffer = /** @type {any} */ (view.buffer);
    if (!buffer.resizable && !buffer.growable)
    {
        return view;
    }
    if (staging.byteLength < view.byteLength)
    {
        // The queue requires fixed capacity even for a fixed-size view (A299).
        staging = /** @type {ArrayBuffer} */ (ownedBuffer(STAGING,
            Math.max(view.byteLength, staging.byteLength * 2)));
    }
    new Uint8Array(staging, 0, view.byteLength)
        .set(new Uint8Array(buffer, view.byteOffset, view.byteLength));
    const Kind = /** @type {any} */ (view.constructor);
    return Kind === DataView ? /** @type {any} */ (new DataView(staging, 0, view.byteLength))
        : new Kind(staging, 0, view.byteLength / (Kind.BYTES_PER_ELEMENT ?? 1));
}
