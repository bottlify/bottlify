/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interpreter's modules, and where an instance of one keeps what is its own: apart from
 * `interp-wasm.js`, which hands any of them the machine, so that the tests run the same tier over
 * other modules (`testing/rust-builds.js`).
 */

/** The builds, by name, each in a file of its own: a process runs one of them. */
export const BUILDS = {
    '32': ()=>import('./interp-wasm.bytes.js'), '64': ()=>import('./interp-wasm64.bytes.js'),
    space: ()=>import('./interp-wasm-space.bytes.js'),
    // A memory64's (MEMORY64, wasm64): its places i64.
    '32m64': ()=>import('./interp-wasm-m64.bytes.js'),
    spaceM64: ()=>import('./interp-wasm-space-m64.bytes.js'),
};

/** Bytes an instance keeps in the tier's area, past the counts. */
export const OWN_BYTES = 0;

/**
 * Where an instance's data begins and its stack ends; where it keeps the instructions it has read,
 * and how many, for a module that does.
 *
 * @param {number} own  its `OWN_BYTES`
 * @param {{ from: number, to: number }} statics  what an executor keeps for it by its state block
 * @returns {{ data: number, stack: number, records?: number, count?: number }}
 */
export const placesOf = (own, statics)=>({ data: statics.from, stack: statics.to });
