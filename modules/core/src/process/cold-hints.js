/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferReaching } from '@bottlify/cellar';

// One producer (the run's primary host) and one collector. Three words per
// hint. Never wait for room: missing an advisory hint just leaves a page
// for the ordinary clock. Keep no views of the guest's textures.
const SIZE = 256;
const STATS = 2 + SIZE * 3;
const WORDS = STATS + 4;

/** @param {Int32Array} words @param {Record<string, any>} figures */
export function recordPaging(words, figures){
    Atomics.store(words, STATS, figures.pagesOut);
    Atomics.store(words, STATS + 1, figures.pagesIn);
    Atomics.store(words, STATS + 2, figures.onDisk);
    Atomics.store(words, STATS + 3, figures.evictFailed);
}

/** @param {object} run @param {(index: number, value: number)=>void} write */
export function readPaging(run, write){
    const words = queues.get(run);
    if (words)
    {
        for (let i = 0; i < 4; i++)
        {
            write(i, Atomics.load(words, STATS + i) >>> 0);
        }
    }
}

/** @param {WebAssembly.Memory} memory @param {number} at */
export const queueAt = (memory, at)=>new Int32Array(bufferReaching(memory, at + WORDS * 4),
    at, WORDS);

/** @type {WeakMap<object, Int32Array>} */
const queues = new WeakMap();

/** @param {import('@bottlify/cellar').MemoryHandle} run */
export function openHints(run){
    const at = run.place(WORDS * 4, { name: 'cold' });
    const words = queueAt(run.memory, at);
    words.fill(0);
    queues.set(run, words);
    return { at, stop: ()=>queues.delete(run) };
}

/** @param {object} run @param {number} space @param {number} first @param {number} end */
export function hintCold(run, space, first, end){
    const words = queues.get(run);
    if (!words || space < 0)
    {
        return;
    }
    const write = Atomics.load(words, 1);
    const next = (write + 1) % SIZE;
    if (next !== Atomics.load(words, 0))
    {
        const at = 2 + 3 * write;
        words[at] = space;
        words[at + 1] = first;
        words[at + 2] = end;
        Atomics.store(words, 1, next);
    }
}

/**
 * @param {Int32Array} words
 * @param {(space: number, first: number, end: number)=>void} take
 */
export function takeHint(words, take){
    const read = Atomics.load(words, 0);
    if (read === Atomics.load(words, 1))
    {
        return false;
    }
    const at = 2 + 3 * read;
    take(words[at], words[at + 1], words[at + 2]);
    Atomics.store(words, 0, (read + 1) % SIZE);
    return true;
}
