/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! emit-rust - the integer part of the 32-bit translator, from a region's bytes to its wasm
//! module, with nothing done in JavaScript in between.
//!
//! A trial of the emitter written in Rust: it forms, lays out, plans and emits a region as
//! `region.js` and `emit/` do under their plainest options, byte for byte. A region with an
//! instruction or a shape outside the slice is answered as not its own, with the reason.
//!
//! It runs in the guest's own memory, its statics, its stack and its tables' room where it is
//! told, and reads the code where it lies. A region's tables are taken from one arena by moving
//! an index, which the next region sets back.

#![no_std]

mod arena;
mod body;
mod decode;
mod edges;
mod flags;
mod form;
mod integer;
mod memory;
mod module;
mod plan;
mod region;
#[rustfmt::skip]
mod tables;

use arena::{Arena, T};
use core::ptr::{addr_of, addr_of_mut};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// Why a region is not this emitter's, the answer's first word: 0 when it is.
#[derive(Clone, Copy, PartialEq)]
#[repr(u32)]
pub enum Why {
    Emitted = 0,
    /// An operation outside the slice; the second word names it.
    Operation = 1,
    /// Bytes that decode to nothing, or run past an instruction's length.
    Undecodable = 2,
    /// Forming met what it leaves to the other: a far branch, a cut, an overlap, an import's slot.
    Forming = 3,
    /// The call's target may be a runtime helper.
    Helper = 4,
    /// A form of an operation of the slice that is outside it.
    Form = 5,
    /// A shape of the region or its flow outside the slice.
    Shape = 6,
    /// A table past its room.
    Room = 7,
}

/// The answer's words, which JavaScript reads: why, the operation or the place it was refused
/// at, the module's place and length, then the summary.
const ANSWER: usize = 32;
static mut OUT: [u32; ANSWER] = [0; ANSWER];
static mut ARENA: Arena = Arena::new();

/// Gives the emitter the room its tables are taken from.
#[no_mangle]
pub extern "C" fn place(at: *mut u8, bytes: usize) {
    unsafe { (*addr_of_mut!(ARENA)).place(at, bytes) }
}

/// Where the answer's words are.
#[no_mangle]
pub extern "C" fn answer_at() -> *const u32 {
    addr_of!(OUT) as *const u32
}

/// The most the arena has held.
#[no_mangle]
pub extern "C" fn arena_most() -> usize {
    unsafe { (*addr_of!(ARENA)).most }
}

/// Emits the region at `entry` of the `length` bytes of code at `from`, whose guest address is
/// `at`; answers `Why`, the answer's words written.
#[no_mangle]
pub extern "C" fn emit(from: *mut u8, length: usize, at: u32, entry: u32, ram_size: u32) -> u32 {
    // One thread, one call at a time, and nothing here calls back in: the only borrows of these.
    let (arena, out) = unsafe { (&mut *addr_of_mut!(ARENA), &mut *addr_of_mut!(OUT)) };
    arena.clear();
    let code = T::over(from, length);
    let (why, detail) = region::translate(arena, code, at, entry, ram_size, out);
    out[0] = why as u32;
    out[1] = detail;
    out[0]
}
