/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

#![no_std]

// The recorder needs just the synchronous numerical kernel. It has no GPU
// device and never owns the playback thread's WebAssembly.Memory.
use core::ptr::{addr_of, addr_of_mut};
include!("record-codes.rs");
mod process;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

const INVALID: i32 = -1;
const FULL: i32 = -3;
const MAX_INPUT: usize = 65536;
static mut WORD_ARENA: [u32; MAX_INPUT] = [0; MAX_INPUT];
struct Numeric { render: [u32; N_RS] }
struct Device { view: [u32; 6] }
static mut NUMERIC: Numeric = Numeric { render: [0; N_RS] };
static mut DEVICE: Device = Device { view: [0; 6] };

// Six viewport words, 17 material words, view, projection and four worlds,
// then up to 512 enabled D3DLIGHT9 records with the enable word appended.
// The caller provides the lights in ascending ID order.
const MATRIX: usize = 6 + 17;
const LIGHT: usize = MATRIX + 6 * 16;
static mut FIXED: [u32; LIGHT + 27 * 512] = [0; LIGHT + 27 * 512];
static mut IDS: [u32; 512] = [0; 512];
static mut TOTAL: usize = 0;

mod stages {
    // The device rejects an active vertex shader before entering this helper.
    pub fn bound_shader(_: u32) -> u32 { 0 }
}
mod fixed {
    use super::*;
    pub unsafe fn fixed_words(kind: u32, id: u32) -> *const u32 {
        let offset = match kind {
            0 => MATRIX + 16 * match id {
                2 => 0,
                3 => 1,
                256..=259 => (id - 254) as usize,
                _ => core::arch::wasm32::unreachable(),
            },
            2 => 6,
            3 if id < 512 => LIGHT + 27 * id as usize,
            _ => core::arch::wasm32::unreachable(),
        };
        addr_of!(FIXED).cast::<u32>().add(offset)
    }
    pub unsafe fn fixed_keys(_: u32) -> *const u32 { addr_of!(IDS).cast() }
    pub unsafe fn fixed_count(_: u32) -> usize { TOTAL }
}
#[no_mangle]
pub extern "C" fn capacity() -> usize { MAX_INPUT * 4 }
#[no_mangle]
pub extern "C" fn input() -> *mut u32 { addr_of_mut!(WORD_ARENA).cast() }
#[no_mangle]
pub extern "C" fn fixed() -> *mut u32 { addr_of_mut!(FIXED).cast() }
#[no_mangle]
pub unsafe extern "C" fn render() -> *mut u32 { addr_of_mut!(NUMERIC.render).cast() }
#[no_mangle]
pub extern "C" fn states() -> usize { N_RS }
#[no_mangle]
pub unsafe extern "C" fn prepare(count: usize) -> i32 {
    if count > 512 { return INVALID; }
    for i in TOTAL..count { IDS[i] = i as u32; }
    TOTAL = count;
    (*addr_of_mut!(DEVICE)).view.copy_from_slice(&(&*addr_of!(FIXED))[..6]);
    0
}
