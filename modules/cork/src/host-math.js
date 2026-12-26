/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */
/**
 * The host's math library where a browser's answers are not the processor's: what the model, the
 * interpreter in wasm and translated code take in place of `Math`'s own.
 */

import { Body, EMPTY, ModuleBuilder } from './wasm/encoder.js';
import { ValType } from './wasm/types.js';

/** The wasm opcodes it is made of. */
const F64_EQ = 0x61, F64_LT = 0x63, I32_AND = 0x71;

/**
 * `host`, or over it where it loses the sign of a result that underflows - Chrome 159 answers
 * +0 for atan2(-5e-324, 3) - an atan2 that keeps it, as `fpatan` does. The host's own otherwise:
 * an engine calls it from wasm with no JavaScript between. So is the one that keeps the sign, a
 * wasm function: a JavaScript one had each number made an object on its way, 36 bytes a call.
 *
 * @param {(y: number, x: number) => number} host
 * @returns {(y: number, x: number) => number}
 */
export const signedAtan2 = host=>(Object.is(host(-5e-324, 3), -0) ? host : keepingSign(host));

/** @param {(y: number, x: number) => number} host @returns {(y: number, x: number) => number} */
export function keepingSign(host){
    const { f64 } = ValType;
    const m = new ModuleBuilder();
    const type = m.type({ params: [f64, f64], results: [f64] });
    const atan2 = m.importFunction('Math', 'atan2', type);
    const y = 0, x = 1, angle = 2;
    const b = new Body();
    b.localGet(y).localGet(x).call(atan2).localTee(angle);
    // Of x above zero alone: past it the angle is near pi, and no zero.
    b.f64const(0).op(F64_EQ).localGet(y).f64const(0).op(F64_LT).op(I32_AND);
    b.if(EMPTY).f64const(-0).return().end();
    b.localGet(angle);
    m.function(type, [f64], b, { exportAs: 'atan2' });
    return /** @type {any} */ (new WebAssembly.Instance(new WebAssembly.Module(
        /** @type {Uint8Array<ArrayBuffer>} */ (m.toBytes())), { Math: { atan2: host } }).exports
        .atan2);
}

/** This host's, with the sign. */
export const atan2 = signedAtan2(Math.atan2);
