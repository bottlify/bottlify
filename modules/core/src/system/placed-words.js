/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Words the host shares between its threads - a published flag, a count, a lock word
 * (`lockOwned`) - placed in the run's memory (`run.place`), under its one budget and
 * report, rather than in a buffer of their own. What crosses to another thread is the
 * place, `{ memory, at }`, and the thread opens its view there (`wordsAt`).
 */

import { bufferReaching, wordsBytes } from '@bottlify/cellar';

/**
 * A place of `count` words, zeros, the placing thread's until `run.give(at)`: Cellar's
 * words (`openWords`), the count of waits asleep on them in the word after.
 * @typedef {{ memory: WebAssembly.Memory | SharedArrayBuffer, at: number, count: number }}
 *     PlacedWords
 * @param {{ memory: WebAssembly.Memory | SharedArrayBuffer,
 *     place: (bytes: number, options?: { name?: string }) => number }} run
 * @param {number} count
 * @returns {PlacedWords}
 */
export function placeWords(run, count){
    return { memory: run.memory, at: run.place(wordsBytes({ count }), { name: 'words' }), count };
}

/**
 * The words of a place, viewed on this thread over as much of the memory as reaches them.
 *
 * @param {PlacedWords} placed
 * @returns {Int32Array}
 */
export function wordsAt({ memory, at, count }){
    const buffer = memory instanceof WebAssembly.Memory ? bufferReaching(memory, at + count * 4)
        : memory;
    return new Int32Array(buffer, at, count);
}

/**
 * The run's memory as words, for those each named by its index from the memory's start:
 * a view that reaches `index`, made again only as the memory grows past it.
 *
 * @param {{ memory: WebAssembly.Memory | SharedArrayBuffer }} run
 * @returns {(index: number) => Int32Array}
 */
export function runWords({ memory }){
    /** @type {Int32Array} */
    let view = new Int32Array(0);
    return index=>{
        if (index >= view.length)
        {
            view = new Int32Array(memory instanceof WebAssembly.Memory
                ? bufferReaching(memory, (index + 1) * 4) : memory);
        }
        return view;
    };
}
