/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * cork-emitter - which emitter a run's translator has: the one in Rust, on its translation workers
 * alone, unless its configuration names another or asks for what that one does not do. Decided
 * once, at a run's entry, as its pool, its engine's file, its store and its processes all go by it.
 */

/** The settings the Rust has no part in, each an instrument's or a test's: a count of blocks, a
 * check, forming another way. A run that names one has the emitter in JavaScript. */
export const JAVASCRIPT_ONLY = Object.freeze(['blockProfile', 'functionStarts', 'functionStops',
    'leaveOut', 'translateFirst', 'workerUrl']);

/** @param {unknown} value */
const asked = value=>Array.isArray(value) ? value.length > 0 : !!value;

/** Whether a run's own configuration leaves it no translation worker, or what one by the Rust
 * alone does not do.
 * @param {Record<string, any>} config */
const needsJavaScript = config=>config.worker === false
    || config.worker === undefined && config.feed === 'slice'
    || JAVASCRIPT_ONLY.some(name=>asked(config[name]));

/**
 * The run's translator with its emitter named.
 *
 * @template {{ config?: Record<string, any> }} T
 * @param {T | undefined} cork @returns {T}
 */
export function withEmitter(cork){
    const config = cork?.config ?? {};
    return /** @type {T} */ (config.emitRust !== undefined ? cork : { ...cork,
        config: { ...config, ...needsJavaScript(config) ? { emitRust: false }
            : { emitRust: 'alone', worker: true } } });
}
