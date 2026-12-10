/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A turn of the thread's event loop: its timers, messages and GPU answers run
 * before the promise settles. Node's `setImmediate` where there is one (each
 * pass looks at the timers and polls I/O); elsewhere an async wait on a Cellar
 * doorbell the thread rings itself, whose waking is a task, neither clamped as
 * a nested zero timeout is nor a message.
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
