/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The page says that it goes for good, straight to the thread that has the GPU device: some
 * browsers keep what is on a device no one destroyed past the page. By a bell in the run's
 * memory and not by the engine's thread, which sleeps or works while the browser is already
 * ending the page's threads.
 */

import { bufferReaching, createDoorbell, doorbellBytes, openDoorbell } from '@bottlify/cellar';

/** The bell, then the word it is rung for: 1 once the page goes. */
export const LEAVING_BYTES = doorbellBytes() + 64;

/** @param {WebAssembly.Memory | SharedArrayBuffer} memory @param {number} at */
const opened = (memory, at)=>{
    // Placed by another thread, which may have grown the memory for it.
    const buffer = /** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (
        memory instanceof WebAssembly.Memory
            ? bufferReaching(memory, at + LEAVING_BYTES) : memory));
    return { bell: openDoorbell({ buffer, index: at / 4 }),
        word: new Int32Array(buffer, at + doorbellBytes(), 1) };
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
    return initialiseLeaving(buffer, at);
}

/** @param {SharedArrayBuffer} buffer @param {number} at */
export function initialiseLeaving(buffer, at){
    createDoorbell({ memory: buffer, at });
    Atomics.store(opened(buffer, at).word, 0, 0);
    return at;
}

/** The page goes for good. @param {WebAssembly.Memory | SharedArrayBuffer} memory @param {number} at */
export function sayLeaving(memory, at){
    const { bell, word } = opened(memory, at);
    Atomics.store(word, 0, 1);
    bell.ring();
}

/**
 * @param {WebAssembly.Memory | SharedArrayBuffer} memory @param {number} at
 * @param {() => void} done  once, as the page goes, or at once where it went before
 * @returns {() => void}  listens no more: a wait on a bell holds a node thread alive
 */
export function whenLeaving(memory, at, done){
    const { bell, word } = opened(memory, at);
    let listening = true;
    const listen = async()=>{
        while (listening)
        {
            const seen = bell.seen();
            if (Atomics.load(word, 0) === 1)
            {
                listening = false;
                done();
                return;
            }
            await bell.waitAsync(seen);
        }
    };
    void listen();
    return ()=>{
        if (listening)
        {
            listening = false;
            bell.ring();
        }
    };
}
