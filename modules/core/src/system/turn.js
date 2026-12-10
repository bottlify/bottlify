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

/**
 * The count an idle wait on a link's bell starts from, taken before the link is
 * pumped and `ready` asked: what arrived before the count is read now, and what
 * arrives after it rings past it. Null where the pump handled something or
 * `ready` holds - there is nothing to wait for. Every idle wait on a link's
 * bell starts here; a count taken after the pump, or no pump, loses a wake.
 *
 * Cellar gap: a link has no wait that cannot lose a wake; replace with it when
 * it exists.
 *
 * @param {{ bell: { seen: () => number }, pump: () => number }} link
 * @param {() => boolean} [ready]
 * @returns {number | null}
 */
export const idleSeen = (link, ready = ()=>false)=>{
    const seen = link.bell.seen();
    return link.pump() > 0 || ready() ? null : seen;
};
