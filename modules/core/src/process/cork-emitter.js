/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * cork-emitter - which emitter a run's translator has: the one in Rust, on its translation workers
 * alone, where the run has such workers and asks for nothing that one does not do. Decided once, at
 * a run's entry, as its pool, its engine's file, its store and its processes all go by it.
 */

/** Whether the build this is in has the emitter in Rust alone, as a package has (`build.mjs`). */
export const RUST_ONLY = /** @type {{ env?: { BOTTLIFY_RUST_ONLY?: boolean } }} */ (import.meta)
    .env?.BOTTLIFY_RUST_ONLY === true;

/** By setting, the values the Rust does not answer to: emitting on the thread that runs the code,
 * calls that do not come back by a stack of their own, and forming by other measures than its own.
 * `cork-emitter.itest.js` holds each setting of cork's against it.
 * @type {Readonly<Record<string, (value: any) => boolean>>} */
export const JAVASCRIPT_ONLY = Object.freeze({
    translateFirst: value=>value === true, leafCalls: value=>value === false,
    formDepth: ()=>true, coldReach: ()=>true, leafBytes: ()=>true,
    maxRegionBlocks: value=>value > 128 });

/** Whether a run translates on workers: as it says, else where there are a page's, and always in a
 * package. The sources in Node have none unasked: a test is over before one has loaded, and would
 * be interpreted whole.
 * @param {Record<string, any>} config */
export const onWorkers = config=>config.worker
    ?? (config.feed !== 'slice' && (RUST_ONLY || typeof globalThis.Worker === 'function'));

/** What a run in Node whose configuration names no emitter is given (`emitByRustHere`).
 * @type {Record<string, any> | null} */
let inNode = null;

/** Has this thread's runs translate by the Rust on their own thread, unless they ask otherwise: the
 * suites' second pass (`tools/run/test-stages.mjs --rust`). @param {boolean} [on] */
export function emitByRustHere(on = true){
    inNode = on ? { emitRust: 'alone', worker: 'here' } : null;
}

/** Whether a run names a setting the Rust does not answer to. @param {Record<string, any>} config */
const needsJavaScript = config=>Object.entries(JAVASCRIPT_ONLY).some(([name, needs])=>
    config[name] !== undefined && needs(config[name]));

/**
 * The run's translator with its emitter named.
 *
 * @template {{ config?: Record<string, any> }} T
 * @param {T | undefined} cork @returns {T}
 */
export function withEmitter(cork){
    const config = cork?.config ?? {};
    if (config.emitRust !== undefined)
    {
        return /** @type {T} */ (cork);
    }
    const answers = !needsJavaScript(config);
    if (answers && inNode !== null && config.worker === undefined)
    {
        return /** @type {any} */ ({ ...cork, config: { ...config, ...inNode } });
    }
    const emitter = answers && onWorkers(config)
        ? { emitRust: 'alone', worker: config.worker ?? true } : { emitRust: false };
    return /** @type {any} */ ({ ...cork, config: { ...config, ...emitter } });
}
