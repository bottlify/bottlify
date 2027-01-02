/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An executor whose worker fails while its thread sleeps there by itself, in a queue
 * (`executor.worker.js`, `sleepHere`).
 */

const wait = Atomics.wait.bind(Atomics);
/** @type {any} */ (Atomics).wait = (/** @type {[Int32Array, number, number, number]} */ ...at)=>{
    if (/** @type {string} */ (new Error().stack).includes('sleepHere'))
    {
        throw new Error('broken as its thread slept');
    }
    return wait(...at);
};
await import('./executor.worker.js');
