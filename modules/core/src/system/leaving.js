/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The page says that it goes for good, straight to the thread that has the GPU device: some
 * browsers keep what is on a device no one destroyed past the page. By a bell in the run's
 * memory and not by the engine's thread, which sleeps or works while the browser is already
 * ending the page's threads. The page waits a moment for the thread that has the device: Safari
 * ends the process of an isolated page as soon as it is closed, whatever its threads are at.
 *
 * cold: once a page.
 */

import { bufferReaching, createDoorbell, doorbellBytes, openDoorbell } from '@bottlify/cellar';

/** The bell, then the words it is rung for. */
export const LEAVING_BYTES = doorbellBytes() + 64;

/** Of its words: whether the page goes, and how many hold something it waits for. */
const [GOES, HOLDERS] = [0, 1];
/** How long the page waits for them: the tab stands so long as it is closed, and no longer. */
const LEAVING_MS = 100;

/** @param {WebAssembly.Memory} memory @param {number} at */
const opened = (memory, at)=>{
    // Placed by another thread, which may have grown the memory for it.
    const buffer = /** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (
        bufferReaching(memory, at + LEAVING_BYTES)));
    return { bell: openDoorbell({ buffer, index: at / 4 }),
        word: new Int32Array(buffer, at + doorbellBytes(), 2) };
};

/**
 * @param {{ memory: WebAssembly.Memory,
 *     place: (bytes: number, options?: { name?: string }) => number }} run
 * @returns {number} where in the run's memory it lies, for the run's life
 */
export function placeLeaving(run){
    const at = run.place(LEAVING_BYTES, { name: 'leave' });
    const buffer = /** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (
        bufferReaching(run.memory, at + LEAVING_BYTES)));
    createDoorbell({ memory: buffer, at });
    const { word } = opened(run.memory, at);
    Atomics.store(word, GOES, 0);
    Atomics.store(word, HOLDERS, 0);
    return at;
}

/**
 * The page goes for good. A page's thread may not sleep, so it looks till those that hold
 * something have let go of it, or its time is up.
 *
 * @param {WebAssembly.Memory} memory @param {number} at @param {number} [most]  ms at the most
 * @returns {boolean} whether all had let go
 */
export function sayLeaving(memory, at, most = LEAVING_MS){
    const { bell, word } = opened(memory, at);
    Atomics.store(word, GOES, 1);
    bell.ring();
    const end = performance.now() + most;
    while (Atomics.load(word, HOLDERS) > 0)
    {
        if (performance.now() >= end)
        {
            return false;
        }
    }
    return true;
}

/**
 * @param {WebAssembly.Memory} memory @param {number} at
 * @param {() => unknown} done  once, as the page goes, or at once where it went before
 * @param {boolean} [holds]  whether the page waits till `done` has settled: for a thread that
 *     never sleeps in a wait, as one that does would keep every page for its whole limit
 * @returns {() => void}  listens no more: a wait on a bell holds a node thread alive
 */
export function whenLeaving(memory, at, done, holds = false){
    const { bell, word } = opened(memory, at);
    let listening = true;
    const letGo = ()=>{
        holds && Atomics.sub(word, HOLDERS, 1);
    };
    holds && Atomics.add(word, HOLDERS, 1);
    const listen = async()=>{
        while (listening)
        {
            const seen = bell.seen();
            if (Atomics.load(word, GOES) === 1)
            {
                listening = false;
                try
                {
                    await done();
                }
                finally
                {
                    letGo();
                }
                return;
            }
            await bell.waitAsync(seen);
        }
    };
    listen().catch(e=>console.error('letting go as the page goes', e));
    return ()=>{
        if (listening)
        {
            listening = false;
            letGo();
            bell.ring();
        }
    };
}
