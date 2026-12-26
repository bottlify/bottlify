/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** math-imports - the host's functions a module imports for the transcendentals. */

import { atan2 } from '../host-math.js';

/**
 * The host functions a module imports for the transcendentals, by name; an
 * instantiation supplies each (`mathImports()`), from `Math`.
 */
export const MATH_IMPORTS = Object.freeze([
    'sin', 'cos', 'tan', 'atan2', 'exp2m1', 'log2', 'log1p', 'libm',
]);

/** The import object entries for `MATH_IMPORTS`. */
export function mathImports(){
    return {
        sin: Math.sin, cos: Math.cos, tan: Math.tan, atan2,
        /** @param {number} x */
        exp2m1: x=>Math.expm1(x * Math.LN2),
        log2: Math.log2, log1p: Math.log1p, libm: libm(),
    };
}

/** `libm`'s module, in base64: `Math`'s functions called by kind, in `LIBM`'s order. Bytes, as a
 * thread that emits by the Rust has no encoder here; `libm.test.js` makes the same. */
export const LIBM_BYTES =
    'AGFzbQEAAAABEwNgAXwBfGACfHwBfGADf3x8AXwCdAoETWF0aANzaW4AAARNYXRoA2NvcwAABE1hdGgDdGFu'
    + 'AAAETWF0aARhdGFuAAAETWF0aARhc2luAAAETWF0aARhY29zAAAETWF0aANsb2cAAARNYXRoBWxvZzEwAAAE'
    + 'TWF0aANleHAAAARNYXRoA3BvdwABAwIBAgYBAAcIAQRsaWJtAAoJAQAKaQFnAAJAAkACQAJAAkACQAJAAkAC'
    + 'QAJAAkAgAA4KAAECAwQFBgcICQoLIAEQAA8LIAEQAQ8LIAEQAg8LIAEQAw8LIAEQBA8LIAEQBQ8LIAEQBg8L'
    + 'IAEQBw8LIAEQCA8LIAIgARAJDwsACw==';

/** This thread's `libm`, made when first asked for. @type {WebAssembly.ExportValue | null} */
let libmHere = null;

/**
 * The C runtime's transcendentals a call to one is formed as (`emit/crt.js`): one import
 * for them all, `(kind, x, y)`, as every module imports each. A wasm function that calls
 * `Math`'s own: a JS one had each double boxed on its way in and out, 48 bytes a call
 * and four times its time (Node 24.22.3).
 */
function libm(){
    if (libmHere === null)
    {
        libmHere = new WebAssembly.Instance(new WebAssembly.Module(
            Uint8Array.from(atob(LIBM_BYTES), letter=>letter.charCodeAt(0))),
        { Math: /** @type {any} */ (Math) }).exports.libm;
    }
    return libmHere;
}

/** `libm`'s kinds: the `crt` operations, in order; pow's base is `y`. */
export const LIBM = Object.freeze(['cisin', 'cicos', 'citan', 'ciatan', 'ciasin', 'ciacos',
    'cilog', 'cilog10', 'ciexp', 'cipow']);
