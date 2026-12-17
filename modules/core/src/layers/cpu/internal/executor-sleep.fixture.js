/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { getEnvironmentData } from 'node:worker_threads';
import { openWords } from '@bottlify/cellar';

/**
 * The executor worker as it is, broken the first time the process hands it a
 * slice while it sleeps between slices: `go` runs when its sleep on its
 * doorbell (`Atomics.waitAsync`) is woken, by a slice asked for. The process
 * then holds a slice out on a worker that went or failed, its thread on it.
 *
 * For the gates of a lost executor (node's worker_threads only).
 *
 * @param {() => void} go
 */
export async function breakInSleep(go){
    // Only a caller coordinating the first sleep supplies a readiness word.
    const signal = getEnvironmentData('executor-test-sleep');
    const ready = signal === undefined ? null : openWords(/** @type {any} */ (signal));
    const waitAsync = /** @type {any} */ (Atomics).waitAsync.bind(Atomics);
    /**
     * @param {Int32Array} word @param {number} index @param {number} value @param {number} ms
     */
    const waitOrGo = (word, index, value, ms)=>{
        const waiting = waitAsync(word, index, value, ms);
        if (!waiting.async)
        {
            return waiting;
        }
        ready?.store(0, 1);
        ready?.wake(0);
        return { async: true, value: waiting.value.then((/** @type {string} */ how)=>{
            if (how === 'ok')
            {
                go();
            }
            return how;
        }) };
    };
    /** @type {any} */ (Atomics).waitAsync = waitOrGo;
    await import('./executor.worker.js');
}

/**
 * The executor worker as it is, broken as it first sleeps on its event loop - between
 * slices, nothing asked of it: `go` runs as that wait begins.
 *
 * @param {() => void} go
 */
export async function breakAsleep(go){
    const waitAsync = /** @type {any} */ (Atomics).waitAsync.bind(Atomics);
    let broken = false;
    /** @type {any} */ (Atomics).waitAsync = (/** @type {any[]} */ ...args)=>{
        const waiting = waitAsync(...args);
        if (!waiting.async || broken)
        {
            return waiting;
        }
        broken = true;
        return { async: true, value: Promise.resolve().then(()=>{
            go();
            return waiting.value;
        }) };
    };
    await import('./executor.worker.js');
}
