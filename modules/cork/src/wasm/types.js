/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** types - wasm's value types by their byte, for those that write no wasm themselves. */

/** Value types, by their byte. */
export const ValType = Object.freeze({
    i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c, v128: 0x7b, funcref: 0x70,
});
