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
 * A put's options as they cross a link: the framed record stays, as its view would cross as
 * a place given back before it is read, and the bytes are framed where they arrive.
 *
 * @param {{ needs?: string, framed?: Uint8Array } | undefined} options
 */
export const neededBy = options=>(options?.needs === undefined ? undefined
    : { needs: options.needs });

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

/**
 * Sends what is worth keeping and nobody waits for. A full arena refuses a large record before it
 * leaves: that is passed over, said once, and the executor runs on.
 * @param {(body: Uint8Array) => void} send @param {(detail: string) => void} said
 * @returns {(body: Uint8Array) => boolean} whether it went
 */
export function sentIfRoom(send, said){
    let told = false;
    return body=>{
        try
        {
            send(body);
            return true;
        }
        catch (e){
            if (!(e instanceof LinkRecordRefused))
            {
                throw e;
            }
            told || said(`what this run translated is not kept for the next: ${
                e.message.slice(0, 512)}`);
            told = true;
            return false;
        }
    };
}
