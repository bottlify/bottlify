/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

const decoder = new TextDecoder();

/**
 * UTF-8 text from bytes that may lie in shared memory (a record in the run's
 * cache, a kept function in its store): a browser's TextDecoder refuses a view
 * of a SharedArrayBuffer, so those bytes are copied first. Node decodes them
 * in place, which is why only a browser ever met the refusal.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function decodeText(bytes){
    return decoder.decode(typeof SharedArrayBuffer === 'function'
        && bytes.buffer instanceof SharedArrayBuffer ? bytes.slice() : bytes);
}
