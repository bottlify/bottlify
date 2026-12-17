/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ownedBytes } from '../../../system/port.js';

/**
 * A decoded private array belongs to the handler. Shared bytes can be reused
 * when that handler returns or the link closes. Give them only to methods
 * which finish reading before they return, even when their result is a promise.
 *
 * @typedef {Pick<import('../engine.js').TranslationStore, 'put' | 'append'>} Writes
 */
const IMMEDIATE = Symbol('immediate translation writes');

/**
 * Remember the methods themselves: a wrapper replacing one no longer promises
 * to finish reading that input on this turn.
 *
 * @template {Writes} T @param {T} store
 */
export function readsImmediately(store){
    return Object.assign(store, { [IMMEDIATE]: { put: store.put, append: store.append } });
}

/**
 * @param {Writes & { [IMMEDIATE]?: Writes }} store
 * @param {'put' | 'append'} method @param {Uint8Array} bytes
 */
export function writeInput(store, method, bytes){
    return bytes.buffer instanceof ArrayBuffer || store[IMMEDIATE]?.[method] === store[method]
        ? bytes : ownedBytes(bytes);
}
