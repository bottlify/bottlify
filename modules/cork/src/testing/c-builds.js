/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interpreter in C (`interp-wasm.c`) in the place of `interp-builds.js`: the reference the one
 * in Rust is held to (`interp-c.itest.js`), no part of the package.
 */

export const BUILDS = {
    '32': ()=>import('../interp-wasm.bytes.js'), '64': ()=>import('../interp-wasm64.bytes.js'),
    space: ()=>import('../interp-wasm-space.bytes.js'),
    '32m64': ()=>import('../interp-wasm-m64.bytes.js'),
    spaceM64: ()=>import('../interp-wasm-space-m64.bytes.js'),
};

/** Bytes of its data and its stack, of which the stack's are the last: the build fails past them. */
export const C_STATICS = 12288;
export const C_STACK = 8192;
export const OWN_BYTES = C_STATICS + 64;

/** It keeps none. */
export const MANY_RECORDS = 0, MANY_RECORDS_BYTES = 0;

/** @param {number} own */
export const placesOf = own=>{
    const data = Math.ceil(own / 64) * 64;
    return { data, stack: data + C_STATICS };
};
