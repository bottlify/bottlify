/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { LinkRecordRefused } from '@bottlify/cellar';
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

/**
 * A refused record never left the sender. Keep the report small enough to
 * cross the same link even when there is no arena space left.
 * @param {(method: string, args: any[]) => void} send
 * @param {(detail: string) => void} failed
 */
export function reportingWrites(send, failed){
    return (/** @type {string} */ method, /** @type {any[]} */ args)=>{
        try
        {
            send(method, args);
            return true;
        }
        catch (e){
            if (!(e instanceof LinkRecordRefused))
            {
                throw e;
            }
            const key = String(args[0]).slice(0, 256);
            failed(`the translation store refused ${method} ${key}: ${e.message.slice(0, 512)}`);
            return false;
        }
    };
}
