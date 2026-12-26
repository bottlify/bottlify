/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! width - the register width a region is emitted for (`emit/width.js`): what of the emitter
//! depends on whether the guest runs 32-bit code or long mode's, decided once a module. In long
//! mode a doubleword operation is i32 over a register's low half, wrapped on the way in and
//! extended on the way out.

use crate::body::{F32, F64, I32, I64};
use crate::tables::{STATE_32, STATE_64};

/// Where the state block's fields lie from its start, the same in every layout of a width
/// (`runtime/layout.js`, which `tables.rs` has them from).
pub struct State {
    pub eip: u32,
    pub previous_ip: u32,
    pub eflags: u32,
    /// The flag record: its kind, result, operands and carry in.
    pub record: [u32; 5],
    pub x87: u32,
    pub x87_top: u32,
    pub x87_empty: u32,
    pub x87_control: u32,
    pub x87_status: u32,
    pub x87_exact: u32,
    pub xmm: u32,
    pub mxcsr: u32,
    pub fs_base: u32,
    /// Long mode's alone.
    #[expect(dead_code, reason = "the accesses of long mode")]
    pub gs_base: u32,
    pub counter: u32,
    pub origin: u32,
    pub stack_lo: u32,
    pub stack_hi: u32,
    pub stack_safe: u32,
    pub stack_room: u32,
    pub nan_first: u32,
    pub tsc: u32,
}

pub struct Width {
    pub bits: u32,
    /// The general registers, and a register's bytes in the state block, a push's and a pop's.
    pub regs: usize,
    pub slot: u32,
    /// A register local's type, and the flag record's result's and operands'.
    #[expect(dead_code, reason = "the functions of long mode")]
    pub register: u8,
    /// The registers a region's parameters carry, in order from the third.
    pub carried: &'static [u8],
    /// By register, its local.
    pub locals_of: [u8; 16],
    /// The locals past the parameters every function has, the last three for vectors.
    pub locals: [u8; 34],
    /// And those after them.
    pub upper: &'static [u8],
    pub at: &'static State,
}

/// Long mode's scratch past its upper registers: an i32, then three i64.
#[expect(dead_code, reason = "the integers of long mode")]
pub const LONG_SCRATCH: u32 = 48;
#[expect(dead_code, reason = "the integers of long mode")]
pub const LONG_WIDE: u32 = 49;

const LOCALS_32: [u8; 34] = [I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32,
    I32, I32, I64, I64, I32, F32, F32, F64, F64, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32,
    I32];

/// The same with rax, rbx, rsp and rbp, then the record's, the flags and the budget begun with.
const LOCALS_64: [u8; 34] = {
    let first = [I64, I64, I64, I64, I32, I64, I64, I64, I32];
    let mut out = LOCALS_32;
    let mut k = 0;
    while k < first.len() {
        out[k] = first[k];
        k += 1;
    }
    out
};

pub static WIDTH_32: Width = Width {
    bits: 32, regs: 8, slot: 4, register: I32, carried: &[0, 1, 2, 3],
    locals_of: [2, 3, 4, 5, 6, 7, 8, 9, 0, 0, 0, 0, 0, 0, 0, 0],
    locals: LOCALS_32, upper: &[], at: &STATE_32,
};

/// A process's own range comes in the last parameter, and ebx lies past the vectors.
pub static WIDTH_32_PLACED: Width = Width {
    carried: &[0, 1, 2], locals_of: [2, 3, 4, 40, 6, 7, 8, 9, 0, 0, 0, 0, 0, 0, 0, 0],
    upper: &[I32], bits: 32, regs: 8, slot: 4, register: I32, locals: LOCALS_32, at: &STATE_32,
};

/// Long mode's: the parameters carry Win64's arguments, rcx, rdx, r8 and r9.
pub static WIDTH_64: Width = Width {
    bits: 64, regs: 16, slot: 8, register: I64, carried: &[1, 2, 8, 9],
    locals_of: [6, 2, 3, 7, 8, 9, 40, 41, 4, 5, 42, 43, 44, 45, 46, 47],
    locals: LOCALS_64, upper: &[I64, I64, I64, I64, I64, I64, I64, I64, I32, I64, I64, I64],
    at: &STATE_64,
};
