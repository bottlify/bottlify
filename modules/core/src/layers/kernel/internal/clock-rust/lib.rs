/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The guest's clock as JavaScript calls it (`clock.rs`).

#![no_std]

mod clock;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

#[no_mangle]
pub unsafe extern "C" fn credit(at: u32, limit: f64, machine: i32) -> i32 {
    clock::credit(at, limit, machine != 0) as i32
}

#[no_mangle]
pub unsafe extern "C" fn advance(at: u32, ms: f64) {
    clock::advance(at, ms)
}

#[no_mangle]
pub unsafe extern "C" fn skip(at: u32, target: f64, due: i32, machine: i32) -> i32 {
    clock::skip(at, target, due != 0, machine != 0)
}

/// The date made as of the uptime; 1 where the host's is to be looked at first (`hold`).
#[no_mangle]
pub unsafe extern "C" fn date(at: u32, held: i32) -> i32 {
    if held != 0 && clock::looks(at) {
        return 1;
    }
    clock::date(at);
    0
}

#[no_mangle]
pub unsafe extern "C" fn hold(at: u32, host: f64) {
    clock::hold(at, host)
}
