/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A turn of the thread's event loop: its other tasks - timers, messages from
 * other threads, the GPU's answers - run before the promise settles.
 *
 * Node's `setImmediate` where there is one: an immediate set from inside an
 * immediate runs on the next pass, and every pass looks at the timers and
 * polls for I/O. Elsewhere an async wait on a Cellar doorbell of the thread's,
 * which it rings itself: its waking is a task, neither clamped as a nested
 * zero timeout is (4 ms and more in a browser) nor a message. A ring by
 * anyone else meanwhile only ends the turn sooner.
 */

/** @param {(value?: any) => void} resolve */
const immediate = resolve=>{
    setImmediate(resolve);
};

/**
 * The turn on `bell`, apart so a test can take it where `setImmediate` is.
 *
 * @param {import('@bottlify/cellar').Doorbell} bell
 * @returns {Promise<unknown>}
 */
export const bellTurn = bell=>{
    const woken = bell.waitAsync(bell.seen());
    bell.ring();
    return woken;
};

/** @type {(bell: import('@bottlify/cellar').Doorbell) => Promise<unknown>} */
export const nextTurn = typeof setImmediate === 'function'
    ? ()=>new Promise(immediate) : bellTurn;
