/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a batch and its answer say of the run's memory, by places. A shared buffer in a message is
 * another object for whoever gets it, which an engine counts at the memory's whole length until it
 * is collected: a worker of a program of 512 MiB had one more at every batch. Both sides have the
 * memory, so a buffer crosses as its length and a view of it as its place, and each is viewed
 * through the buffers that side has of it.
 */

import { bufferReaching } from '@bottlify/cellar';

/** @typedef {{ at: number, length: number }} Place */

/** @param {unknown} buffer @returns {buffer is SharedArrayBuffer} */
const isShared = buffer=>typeof SharedArrayBuffer === 'function'
    && buffer instanceof SharedArrayBuffer;

/** @param {any} buffer  the memory's, or its length already */
const sentBuffer = buffer=>(isShared(buffer) ? buffer.byteLength : buffer);
/** @param {any} sent @param {WebAssembly.Memory} memory */
const bufferOf = (sent, memory)=>(typeof sent === 'number' ? bufferReaching(memory, sent) : sent);
/** @param {any} one  something with a `buffer`, or none @param {(buffer: any) => any} how */
const over = (one, how)=>one && { ...one, buffer: how(one.buffer) };

/** @param {any} view  bytes, of the memory or their own, or none */
const sentBytes = view=>(isShared(view?.buffer)
    ? { at: view.byteOffset, length: view.byteLength } : view);
/** @param {any} sent @param {WebAssembly.Memory} memory */
const bytesOf = (sent, memory)=>(sent && !ArrayBuffer.isView(sent)
    ? new Uint8Array(bufferReaching(memory, sent.at + sent.length), sent.at, sent.length) : sent);

/** @param {any} words  a view of whole words of the memory */
const sentWords = words=>(isShared(words?.buffer)
    ? { at: words.byteOffset, words: words.length } : words);
/** @param {any} sent @param {WebAssembly.Memory} memory */
const wordsOf = (sent, memory)=>(sent && !ArrayBuffer.isView(sent)
    ? new Int32Array(bufferReaching(memory, sent.at + 4 * sent.words), sent.at, sent.words) : sent);

/** A batch's parts that name the memory, each by `how` a buffer, `bytes` a view and `words` one
 * of words. @param {any} batch @param {(buffer: any) => any} how @param {(view: any) => any} bytes
 * @param {(view: any) => any} words */
const batchBy = ({ record, first, room, ...rest }, how, bytes, words)=>({ ...rest,
    record: { ...record, ram: over(record.ram, how) },
    room: room && room.map(bytes),
    ...first === undefined ? {} : { first: { ...first, ram: over(first.ram, how),
        around: { ...over(first.around, how), held: over(first.around.held, how),
            claimed: over(first.around.claimed, how), images: first.around.images
                ?.map((/** @type {any} */ image)=>({ ...image, changed: words(image.changed) }))
        } } } });

/** A batch as it is posted. @param {any} batch */
export const sentBatch = batch=>batchBy(batch, sentBuffer, sentBytes, sentWords);
/** And as it is read. @param {any} batch @param {WebAssembly.Memory} memory */
export const batchOf = (batch, memory)=>batchBy(batch, sent=>bufferOf(sent, memory),
    sent=>bytesOf(sent, memory), sent=>wordsOf(sent, memory));

/** An answer's record as it is posted: the module and what is stored of it.
 * @template {{ module: any, packed?: any, framed?: any }} R @param {R} record @returns {R} */
export const sentAnswer = record=>({ ...record, module: sentBytes(record.module),
    packed: sentBytes(record.packed), framed: sentBytes(record.framed) });
/** And as it is read.
 * @template {{ module: any, packed?: any, framed?: any }} R
 * @param {R} record @param {WebAssembly.Memory} memory @returns {R} */
export const answerOf = (record, memory)=>({ ...record, module: bytesOf(record.module, memory),
    packed: bytesOf(record.packed, memory), framed: bytesOf(record.framed, memory) });
