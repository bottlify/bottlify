/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Bytes a GPU queue takes (writeBuffer, writeTexture): a browser refuses a view
 * of a resizable or shared buffer - the guest's memory is both - so such a view
 * is copied out first; node's fake queues take anything, which is how Doom 3's
 * engine thread failed only in a browser. A plain view goes as it is.
 *
 * ponytail: a copy per upload of guest bytes; a staging buffer the queue owns
 * would drop it if uploads of guest memory turn out hot.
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
    const bytes = new Uint8Array(view.byteLength);
    bytes.set(new Uint8Array(buffer, view.byteOffset, view.byteLength));
    const Kind = /** @type {any} */ (view.constructor);
    return Kind === DataView ? /** @type {any} */ (new DataView(bytes.buffer))
        : new Kind(bytes.buffer, 0, view.byteLength / (Kind.BYTES_PER_ELEMENT ?? 1));
}
