/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// Rust's wasm32 math, linked as static code so the main device retains
// its own panic handler and does not need a JS math import.
#[no_mangle]
pub extern "C" fn pv_sqrt(x: f64) -> f64 { x.sqrt() }
#[no_mangle]
pub extern "C" fn pv_pow(x: f64, y: f64) -> f64 { x.powf(y) }
#[no_mangle]
pub extern "C" fn pv_exp(x: f64) -> f64 { x.exp() }
#[no_mangle]
pub extern "C" fn pv_cos(x: f64) -> f64 { x.cos() }
