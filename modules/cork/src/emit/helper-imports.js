/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * helper-imports - what a region's module imports of the helpers (`helpers.js`), their bodies
 * apart: a thread that has another emitter has no use for those.
 */

import { ValType } from '../wasm/encoder.js';

/** @typedef {import('../wasm/encoder.js').ModuleBuilder} ModuleBuilder */

/**
 * Imports the helpers into a region module, answering the indices the
 * emitter calls through. The signatures mirror `defineHelpers`'.
 *
 * @param {ModuleBuilder} m
 * @param {boolean} [wide]  long mode's: the flag record's result and operands are i64
 * @param {boolean} [space]  a space past 4 GiB's (`spaceLayout`): a guest address the
 *     page helpers take is i64; the x87 helpers' is the wasm address, i32
 * @param {boolean} [memory64]  a memory64's: the x87 helpers' wasm address is i64
 * @returns {{ materialise: number, f80ToF64: number, f64ToF80: number,
 *     round: number, codeHit: number, f64ToBcd: number, x87Invalid: number,
 *     remainder: number, spanHit: number, windowHit: number, frameEntry: number }}
 */
export function importHelpers(m, wide = false, space = false, memory64 = false){
    const i32 = ValType.i32;
    const f64 = ValType.f64;
    const value = wide ? ValType.i64 : i32;
    const guest = space ? ValType.i64 : i32;
    const place = memory64 ? ValType.i64 : i32;
    const materialise = m.importFunction('env', 'materialise',
        m.type({ params: [i32, value, value, value, i32, i32], results: [i32] }));
    const f80ToF64 = m.importFunction('env', 'f80ToF64',
        m.type({ params: [place], results: [f64] }));
    const f64ToF80 = m.importFunction('env', 'f64ToF80',
        m.type({ params: [f64, place], results: [] }));
    const round = m.importFunction('env', 'round',
        m.type({ params: [f64, i32], results: [f64] }));
    const codeHit = m.importFunction('env', 'codeHit',
        m.type({ params: [guest], results: [i32] }));
    const f64ToBcd = m.importFunction('env', 'f64ToBcd',
        m.type({ params: [f64, place], results: [] }));
    const x87Invalid = m.importFunction('env', 'x87Invalid',
        m.type({ params: [f64, f64, place, i32], results: [i32] }));
    const remainder = m.importFunction('env', 'remainder',
        m.type({ params: [f64, f64, i32], results: [f64, i32] }));
    const spanHit = m.importFunction('env', 'spanHit',
        m.type({ params: [guest, guest], results: [i32] }));
    const windowHit = m.importFunction('env', 'windowHit',
        m.type({ params: [guest, i32, i32, i32], results: [i32] }));
    const frameEntry = m.importFunction('env', 'frameEntry',
        m.type({ params: [guest, i32, place], results: [place] }));
    return {
        materialise, f80ToF64, f64ToF80, round, codeHit, f64ToBcd, x87Invalid, remainder,
        spanHit, windowHit, frameEntry,
    };
}
