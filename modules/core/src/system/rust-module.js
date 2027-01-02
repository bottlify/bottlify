/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Our modules in Rust as a thread takes them up.
 *
 * cold: a module once a thread
 */

/** What a module imports that asks for the memory alone. @type {Record<string, () => void>} */
const NOTHING_MORE = Object.freeze({});

/**
 * A module of ours in Rust (`build-rust-bytes.mjs`) over the run's memory: of its two builds, the
 * one whose addresses are as wide as the memory's.
 *
 * @param {WebAssembly.Memory} memory  shared, of either width
 * @param {Uint8Array} narrow @param {Uint8Array} wide
 * @param {Record<string, () => void>} [more]  functions it imports beside
 * @returns {WebAssembly.Exports}
 */
export function rustModule(memory, narrow, wide, more = NOTHING_MORE){
    /** @type {unknown} */
    let refused;
    for (const bytes of [narrow, wide])
    {
        try
        {
            return linkedTo(memory, new WebAssembly.Module(
                /** @type {BufferSource} */ (bytes)), more);
        }
        catch (e){
            refused = e;
        }
    }
    throw refused;
}

/**
 * One compiled already, as another thread handed it over.
 *
 * @param {WebAssembly.Memory} memory @param {WebAssembly.Module} module  of the memory's width
 * @param {Record<string, () => void>} [more]
 */
export function linkedTo(memory, module, more = NOTHING_MORE){
    // Where its statics and its table would be, had it any: a number of the memory's width.
    /** @type {any[]} */
    const zeros = [0, 0n];
    /** @type {unknown} */
    let refused;
    for (const zero of zeros)
    {
        try
        {
            return new WebAssembly.Instance(module, { env: { ...more, memory,
                __memory_base: zero, __table_base: zero } }).exports;
        }
        catch (e){
            refused = e;
        }
    }
    throw refused;
}
