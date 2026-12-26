/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * need-simd - refuses an engine without SIMD: vectors, MMX beside the x87 and a process's range
 * as a parameter all rest on it, and code made another way would be code nobody runs or tests.
 *
 * @param {{ simd: boolean }} found
 */
export function needSimd({ simd }){
    if (!simd)
    {
        throw new Error('cork: this engine has no WebAssembly SIMD, which translated code needs');
    }
}
