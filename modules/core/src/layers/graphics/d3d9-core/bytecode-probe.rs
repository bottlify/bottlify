/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Offline ABI for the differential tests. The device can use the decoder
//! directly and doesn't need either of these static staging areas.
#![no_std]
mod bytecode;
use bytecode::{Decoder, Fault, Operand};
const LIMIT: usize = 65536;
const WIDTH: usize = 20;
static mut INPUT: [u32; LIMIT] = [0; LIMIT];
static mut OUTPUT: [[u32; WIDTH]; LIMIT] = [[0; WIDTH]; LIMIT];

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[no_mangle]
pub extern "C" fn input() -> *mut u32 {
    core::ptr::addr_of_mut!(INPUT).cast()
}
#[no_mangle]
pub extern "C" fn output() -> *const u32 {
    core::ptr::addr_of!(OUTPUT).cast()
}
#[no_mangle]
pub extern "C" fn width() -> usize {
    WIDTH
}
#[no_mangle]
pub extern "C" fn limit() -> usize {
    LIMIT
}

fn pair(dst: &mut [u32; WIDTH], i: usize, op: Operand) {
    dst[i] = op.register;
    dst[i + 1] = op.relative;
}

fn status(e: bytecode::Error) -> i32 {
    let code = match e.why {
        Fault::Version => 1,
        Fault::Opcode => 2,
        Fault::Length => 3,
        Fault::Operand => 4,
        Fault::End => 5,
        Fault::Capacity => 6,
    };
    -((e.at as i32) * 8 + code)
}

// This module has no imports, threads or reentrant calls.
#[no_mangle]
pub unsafe extern "C" fn decode(length: usize) -> i32 {
    if length > LIMIT {
        return -6;
    }
    let words = core::slice::from_raw_parts(input(), length);
    let mut code = match Decoder::new(words) {
        Ok(r) => r,
        Err(e) => return status(e),
    };
    let mut count = 0;
    loop {
        let inst = match code.next() {
            Ok(Some(i)) => i,
            Ok(None) => return count as i32,
            Err(e) => return status(e),
        };
        let row = &mut OUTPUT[count];
        row[0] = inst.token & 0x50ffffff;
        row[1] =
            inst.count as u32 | ((inst.literal_count as u32) << 8) | ((inst.has_dest as u32) << 16);
        pair(row, 2, inst.dest);
        pair(row, 4, inst.predicate);
        for (i, p) in inst.sources.iter().enumerate() {
            pair(row, 6 + 2 * i, *p);
        }
        row[14..18].copy_from_slice(&inst.literals);
        row[18] = inst.declaration;
        row[19] = inst.at as u32;
        count += 1;
    }
}
