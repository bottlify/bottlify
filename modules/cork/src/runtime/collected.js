/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * collected - told of what the engine collected, by one registry for the thread's life. V8
 * 12.4 and 13.6 (Node 22 and 24) run no finalizer of a thread again once a registry with a
 * dead target is itself collected before its turn: one a runtime, gone with it, ended every
 * other's on the thread, a page file's among them.
 */

/** @typedef {{ tell: (value: any) => void, value: any }} Told */

const registry = typeof FinalizationRegistry === 'undefined' ? null
    : new FinalizationRegistry((/** @type {Told} */ { tell, value })=>tell(value));

/** Whether this engine tells of a collection at all. */
export const tellsCollected = registry !== null;

/**
 * `tell(value)` once `target` was collected; neither may hold it.
 *
 * @template T @param {object} target @param {(value: T) => void} tell @param {T} value
 */
export function whenCollected(target, tell, value){
    registry?.register(target, { tell, value });
}
