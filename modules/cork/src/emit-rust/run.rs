/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! run - the interpreter: the tier that runs what has no translation, by the translator's own
//! reading of an instruction (`decode.rs`).
//!
//! The second root of these sources, beside `lib.rs`: a module of its own, as the threads that run
//! a program hold no translator. Built for 32-bit code, and with `long` for long mode.

#![no_std]
// The standard library names its instructions on condition still.
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]
#![allow(non_snake_case)]

#[allow(dead_code)]
mod decode;
mod entries;
mod code_room;
#[cfg(target_arch = "wasm32")]
mod flag_record;
mod hot_starts;
#[allow(dead_code)]
#[rustfmt::skip]
mod places;
#[cfg(target_arch = "wasm32")]
mod call_pairs;
mod run_integer;
mod run_machine;
mod run_read;
mod run_record;
mod met_code;
mod run_simd;
// A module of wasm64 names a table of 64-bit places, and the regions' has 32-bit ones.
#[cfg(target_arch = "wasm32")]
mod run_slice;
mod run_step;
#[cfg(target_arch = "wasm32")]
mod run_turn;
#[cfg(target_arch = "wasm32")]
mod section;
mod run_x87;
#[allow(dead_code)]
mod state;
#[allow(dead_code)]
#[rustfmt::skip]
mod tables;

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as arch;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as arch;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    arch::unreachable()
}
