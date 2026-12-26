/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** math-imports - the host's functions a module imports for the transcendentals. */

import { atan2, moduleOf } from '../host-math.js';

/**
 * The host functions a module imports for the transcendentals, by name; an
 * instantiation supplies each (`mathImports()`), from `Math`.
 */
export const MATH_IMPORTS = Object.freeze([
    'sin', 'cos', 'tan', 'atan2', 'exp2m1', 'log2', 'log1p', 'libm',
]);

/** Those V8 calls as any JavaScript, each double made an object on its way in and out: 32 bytes
 * a call and twenty nanoseconds (Node 24.24.0). */
const CALLED = {
    /** @param {number} x */
    exp2m1: x=>Math.expm1(x * Math.LN2),
    log2: Math.log2, log1p: Math.log1p,
};
/** Their names: a run's helpers have each as a wasm function (`addSlotted`). */
export const SLOTTED = /** @type {(keyof typeof CALLED)[]} */ (Object.keys(CALLED));

/** The import object entries for `MATH_IMPORTS`. */
// cold: once a runtime, for all its modules
export const mathImports = ()=>({ sin: Math.sin, cos: Math.cos, tan: Math.tan, atan2, ...CALLED,
    libm: libm() });

/**
 * The same functions for a wasm one that leaves the number in memory at `at` and takes the answer
 * from there (`addSlotted`): nothing crosses, so nothing is made. The answers are theirs.
 * @param {() => DataView} view  over the memory @param {number} at
 */
// cold: once a runtime, with its helpers
export const slottedMath = (view, at)=>({
    exp2m1(){
        const memory = view();
        memory.setFloat64(at, CALLED.exp2m1(memory.getFloat64(at, true)), true);
    },
    log2(){
        const memory = view();
        memory.setFloat64(at, Math.log2(memory.getFloat64(at, true)), true);
    },
    log1p(){
        const memory = view();
        memory.setFloat64(at, Math.log1p(memory.getFloat64(at, true)), true);
    },
});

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
        libmHere = new WebAssembly.Instance(moduleOf(LIBM_BYTES),
            { Math: /** @type {any} */ (Math) }).exports.libm;
    }
    return libmHere;
}

/** `libm`'s kinds: the `crt` operations, in order; pow's base is `y`. */
export const LIBM = Object.freeze(['cisin', 'cicos', 'citan', 'ciatan', 'ciasin', 'ciacos',
    'cilog', 'cilog10', 'ciexp', 'cipow']);
