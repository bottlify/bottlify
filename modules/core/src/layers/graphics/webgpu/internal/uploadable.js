/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ownedBuffer } from '../../../../system/buffers.js';

/**
 * The one buffer the guest's bytes pass through on their way to a GPU queue,
 * grown to the largest upload and kept. A browser refuses a queue a view of a
 * resizable or shared buffer - the guest's memory is both - so its bytes cross
 * once, through here; a queue copies what it is handed before it returns
 * (writeBuffer, writeTexture), so one buffer serves every upload and none
 * makes an array of its own (Doom 3: 340 MB of them in 200 s, a texture per
 * present).
 */
let staging = new ArrayBuffer(0);

/** What the staging buffer is listed as (`system/buffers.js`). */
const STAGING = { layer: 'graphics', purpose: 'upload staging' };

/**
 * Bytes a GPU queue takes (writeBuffer, writeTexture): a plain view as it is, one
 * of shared or resizable memory through the staging buffer, valid until the next
 * call - each caller hands it to the queue at once. Node's fake queues take
 * anything, which is how Doom 3's engine thread failed only in a browser.
 *
 * @template {ArrayBufferView} T
 * @param {T} view
 * @returns {T}
 */
export function uploadable(view){
    const buffer = /** @type {any} */ (view.buffer);
    const shared = typeof SharedArrayBuffer === 'function' && buffer instanceof SharedArrayBuffer;
    if (!shared && !buffer.resizable && !buffer.growable)
    {
        return view;
    }
    if (staging.byteLength < view.byteLength)
    {
        // Not shared: what a queue is handed must not be.
        staging = /** @type {ArrayBuffer} */ (ownedBuffer(STAGING,
            Math.max(view.byteLength, staging.byteLength * 2)));
    }
    new Uint8Array(staging, 0, view.byteLength)
        .set(new Uint8Array(buffer, view.byteOffset, view.byteLength));
    const Kind = /** @type {any} */ (view.constructor);
    return Kind === DataView ? /** @type {any} */ (new DataView(staging, 0, view.byteLength))
        : new Kind(staging, 0, view.byteLength / (Kind.BYTES_PER_ELEMENT ?? 1));
}
