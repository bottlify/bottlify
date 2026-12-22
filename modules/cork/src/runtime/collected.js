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

/** @typedef {{ tell: (to: any, value: any) => void, to: any, value: any }} Told */

const registry = typeof FinalizationRegistry === 'undefined' ? null
    : new FinalizationRegistry((/** @type {Told} */ { tell, to, value })=>
        tell(to, value));

/** Whether this engine tells of a collection at all. */
export const tellsCollected = registry !== null;

/**
 * `tell(to, value)` once `target` was collected. The registry holds all three until then, so
 * none may lead to the target: `tell` is a function of its file, as a closure made in a
 * runtime holds every module that runtime does, and so the target and its memory for ever.
 *
 * @template O, T @param {object} target @param {(to: O, value: T) => void} tell @param {O} to
 * @param {T} value
 */
export function whenCollected(target, tell, to, value){
    registry?.register(target, { tell, to, value });
}
