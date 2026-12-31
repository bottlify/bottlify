/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! run_read - an instruction told to who asks what lies at an address: the unwinder of our own
//! routines (`routine-frames.js`).

use crate::decode;

/// Words an operand is told in, after the operation's number and the operands' count.
const WORDS: usize = 7;

/// The instruction whose bytes lie at `from`, fifteen of them, of an address whose low half is
/// `eip`: its length, 0 for none, and what it is in `out`.
///
/// # Safety
/// `from` has 15 bytes to read, `out` 23 words to write.
#[no_mangle]
pub unsafe extern "C" fn readInstruction(from: *const u8, eip: u32, out: *mut u32) -> u32 {
    let read = &mut |at: u32| *from.add(at.wrapping_sub(eip) as usize);
    let decode::Decoded::One(one) = decode::decode_by(read, eip, cfg!(long)) else {
        return 0;
    };
    *out = one.op as u32;
    *out.add(1) = one.n as u32;
    for (k, operand) in one.operands().iter().enumerate() {
        let at = out.add(2 + k * WORDS);
        *at = operand.kind as u32;
        *at.add(1) = operand.size as u32;
        *at.add(2) = operand.reg as i32 as u32;
        *at.add(3) = operand.base as i32 as u32;
        *at.add(4) = operand.index as i32 as u32;
        *at.add(5) = operand.value;
        *at.add(6) = operand.upper;
    }
    one.length as u32
}
