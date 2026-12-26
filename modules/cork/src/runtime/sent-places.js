/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * sent-places - what of the run's memory a message between the engine's thread and a translator
 * names, as where it lies: both hold the memory since the first message, and a view or a buffer
 * sent is one more buffer over all of it on the other side, which JavaScriptCore counts whole.
 */

import { bufferReaching } from '@bottlify/cellar';
import { bufferNow } from './buffer-now.js';

/** Bytes in the run's memory, or an array of the sender's own, which is handed over.
 * @typedef {{ at: number, length: number } | Uint8Array} Sent */

/** @param {ArrayBufferLike} buffer */
const shared = buffer=>typeof SharedArrayBuffer === 'function'
    && buffer instanceof SharedArrayBuffer;

/** @template {Uint8Array | undefined} V @param {V} view  if shared, of the run's memory
 * @returns {Sent | (V & undefined)} */
export const bytesSent = view=>(view !== undefined && shared(view.buffer)
    ? { at: view.byteOffset, length: view.length } : /** @type {any} */ (view));

/** @template {Sent | undefined} V @param {V} sent @param {WebAssembly.Memory} memory
 * @returns {Uint8Array | (V & undefined)} */
export const bytesHere = (sent, memory)=>(sent === undefined || sent instanceof Uint8Array
    ? /** @type {any} */ (sent)
    : new Uint8Array(bufferReaching(memory, sent.at + sent.length), sent.at, sent.length));

/** `of` as it is sent: its buffer left out where it is the run's (`own`), which the receiver
 * has. Told by the memory and not by its buffer, as the run may grow before the message goes.
 * @template {{ buffer: ArrayBufferLike }} T @param {T} of @param {boolean} own
 * @returns {Omit<T, 'buffer'> & { buffer: ArrayBufferLike | null }} */
export const placeSent = (of, own)=>({ ...of, buffer: own ? null : of.buffer });

/** @template {{ buffer: ArrayBufferLike | null }} T
 * @param {T} sent @param {WebAssembly.Memory} memory
 * @returns {Omit<T, 'buffer'> & { buffer: ArrayBufferLike }} */
export const placeHere = (sent, memory)=>({ ...sent, buffer: sent.buffer ?? bufferNow(memory) });

/** @typedef {import('./state.js').FirstAsk['request']} FirstRequest */

/**
 * What a translator is asked to form, as it is sent: the claims and the tables lie in the run,
 * the program's pages and the marks where the runtime's own memories are the run's.
 *
 * @param {FirstRequest} request @param {{ ram: boolean, around: boolean }} own
 */
export const firstSent = ({ ram, around, ...rest }, own)=>({ ...rest, ram: placeSent(ram, own.ram),
    around: { ...placeSent(around, own.around),
        claimed: around.claimed && placeSent(around.claimed, true),
        held: around.held && placeSent(around.held, true) } });

/** @param {ReturnType<typeof firstSent>} sent @param {WebAssembly.Memory} memory
 * @returns {FirstRequest} */
export const firstHere = ({ ram, around, ...rest }, memory)=>({ ...rest,
    ram: placeHere(ram, memory), around: { ...placeHere(around, memory),
        claimed: around.claimed && placeHere(around.claimed, memory),
        held: around.held && placeHere(around.held, memory) } });
