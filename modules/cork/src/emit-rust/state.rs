/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! state - the guest's state block, as the translator and the interpreter both find it.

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
