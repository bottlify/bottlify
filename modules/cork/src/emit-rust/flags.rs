/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! flags - the lazy flags (`emit/flags.js`): what a record holds and how a flag or a condition
//! is computed from it.

use crate::body::{op, Body};
use crate::decode::{AF, ARITH_FLAGS, CF, OF, PF, SF, ZF};
use crate::region::local;

pub const EAGER: u8 = 0;
pub const ADD: u8 = 1;
pub const ADC: u8 = 2;
pub const SUB: u8 = 3;
pub const SBB: u8 = 4;
pub const LOGIC: u8 = 5;
pub const INC: u8 = 6;
pub const DEC: u8 = 7;
pub const NEG: u8 = 8;
pub const SHIFT: u8 = 9;
pub const FCMP: u8 = 10;
pub const CARRY_IN_WORD: i32 = 1 << EAGER | 1 << INC | 1 << DEC | 1 << SHIFT;

pub const MASKS: [i32; 3] = [0xff, 0xffff, -1];
pub const SIGN_BITS: [i32; 3] = [0x80, 0x8000, i32::MIN];

/// What the flags were last computed from: an operation's kind and its width's code.
#[derive(Clone, Copy, PartialEq)]
pub struct Record {
    pub kind: u8,
    pub width: u8,
}

impl Record {
    pub const EAGER: Record = Record { kind: EAGER, width: 2 };

    pub fn new(kind: u8, size: u8) -> Self {
        Record { kind, width: width_code(size) }
    }

    /// The record as the local holds it.
    pub fn code(&self) -> i32 {
        (self.kind * 4 + self.width) as i32
    }
}

pub fn width_code(size: u8) -> u8 {
    size >> 1
}

/// The flags a kind keeps in the word.
pub fn eager_flags_of(kind: u8) -> u32 {
    match kind {
        EAGER => ARITH_FLAGS,
        INC | DEC => CF,
        SHIFT => CF | OF,
        _ => 0,
    }
}

fn signed_operands(b: &mut Body, width: u8) {
    let shift = 32 - 8 * (1 << width);
    for operand in [local::OP1, local::OP2] {
        b.get(operand);
        if shift > 0 {
            b.i32(shift).op(op::SHL).i32(shift).op(op::SHR_S);
        }
    }
}

/// Pushes a condition of a compare of two floats, each pushed by `push` with 0 or 1.
pub fn float_condition(b: &mut Body, push: impl Fn(&mut Body, u32), cc: u32, double: bool) {
    // A single's compares come six before a double's.
    let of = |opcode: u8| if double { opcode } else { opcode - 6 };
    const NE: u8 = 0x62;
    const LT: u8 = 0x63;
    const GT: u8 = 0x64;
    const GE: u8 = 0x66;
    let both = |b: &mut Body, opcode: u8| {
        push(b, 0);
        push(b, 1);
        b.op(of(opcode));
    };
    match cc >> 1 {
        1 => {
            both(b, GE);
            b.op(op::EQZ);
        }
        2 | 7 => {
            both(b, LT);
            both(b, GT);
            b.op(op::OR).op(op::EQZ);
        }
        3 => {
            both(b, GT);
            b.op(op::EQZ);
        }
        5 => {
            for which in [0, 1] {
                push(b, which);
                push(b, which);
                b.op(of(NE));
            }
            b.op(op::OR);
        }
        _ => {
            b.i32(0);
        }
    }
    if cc & 1 == 1 {
        b.op(op::EQZ);
    }
}

/// Pushes an operand a float compare's record holds as bits.
fn recorded(b: &mut Body, which: u32) {
    let (low, high) = if which == 0 { (local::OP1, local::RES) } else { (local::OP2, local::CIN) };
    const OR_64: u8 = 0x84;
    const FROM_BITS: u8 = 0xbf;
    b.get(low).op(op::EXTEND_U).get(high).op(op::EXTEND_U).i64(32).op(op::SHL_64).op(OR_64)
        .op(FROM_BITS);
}

/// The same of a single's.
fn recorded_single(b: &mut Body, which: u32) {
    const FROM_BITS: u8 = 0xbe;
    b.get(if which == 0 { local::OP1 } else { local::OP2 }).op(FROM_BITS);
}

fn recorded_condition(b: &mut Body, cc: u32, width: u8) {
    if width == 3 {
        float_condition(b, recorded, cc, true);
    } else {
        float_condition(b, recorded_single, cc, false);
    }
}

/// Pushes a flag, 0 or 1.
pub fn emit_flag(b: &mut Body, Record { kind, width }: Record, flag: u32) {
    use local::{CIN, FLAGS, OP1, OP2, RES};
    if eager_flags_of(kind) & flag != 0 {
        b.get(FLAGS).i32(flag as i32).op(op::AND).i32(0).op(op::NE);
        return;
    }
    if kind == FCMP {
        match flag {
            CF => recorded_condition(b, 2, width),
            ZF => recorded_condition(b, 4, width),
            PF => recorded_condition(b, 10, width),
            _ => {
                b.i32(0);
            }
        }
        return;
    }
    let sign = SIGN_BITS[width as usize];
    match flag {
        ZF => {
            b.get(RES).op(op::EQZ);
        }
        SF => {
            b.get(RES).i32(sign).op(op::AND).i32(0).op(op::NE);
        }
        PF => {
            b.get(RES).i32(0xff).op(op::AND).op(op::POPCNT).i32(1).op(op::AND).op(op::EQZ);
        }
        AF if matches!(kind, LOGIC | SHIFT) => {
            b.i32(0);
        }
        AF => {
            // The carry into bit 4: of `inc` and `dec` the second operand is one, `neg`'s first zero.
            match kind {
                INC | DEC => b.get(OP1).i32(1).op(op::XOR),
                NEG => b.get(OP2),
                _ => b.get(OP1).get(OP2).op(op::XOR),
            };
            b.get(RES).op(op::XOR).i32(0x10).op(op::AND).i32(0).op(op::NE);
        }
        CF => match kind {
            ADD => {
                b.get(RES).get(OP1).op(op::LT_U);
            }
            ADC => {
                b.get(RES).get(OP1).op(op::LT_U);
                b.get(RES).get(OP1).op(op::EQ).get(CIN).op(op::AND).op(op::OR);
            }
            SUB => {
                b.get(OP1).get(OP2).op(op::LT_U);
            }
            SBB => {
                b.get(OP1).get(OP2).op(op::LT_U);
                b.get(OP1).get(OP2).op(op::EQ).get(CIN).op(op::AND).op(op::OR);
            }
            NEG => {
                b.get(OP2).i32(0).op(op::NE);
            }
            _ => {
                b.i32(0);
            }
        },
        _ => match kind {
            ADD | ADC => {
                b.get(OP1).get(RES).op(op::XOR).get(OP2).get(RES).op(op::XOR);
                b.op(op::AND).i32(sign).op(op::AND).i32(0).op(op::NE);
            }
            SUB | SBB => {
                b.get(OP1).get(OP2).op(op::XOR).get(OP1).get(RES).op(op::XOR);
                b.op(op::AND).i32(sign).op(op::AND).i32(0).op(op::NE);
            }
            INC | NEG => {
                b.get(RES).i32(sign).op(op::EQ);
            }
            DEC => {
                b.get(RES).i32(sign.wrapping_sub(1)).op(op::EQ);
            }
            _ => {
                b.i32(0);
            }
        },
    }
}

/// Pushes a condition, by its x86 code.
pub fn emit_condition(b: &mut Body, record: Record, cc: u32) {
    use local::{OP1, OP2, RES};
    if record.kind == FCMP {
        recorded_condition(b, cc, record.width);
        return;
    }
    let test = cc >> 1;
    let negate = cc & 1 == 1;
    if record.kind == SUB {
        match test {
            1 => {
                b.get(OP1).get(OP2).op(if negate { op::GE_U } else { op::LT_U });
                return;
            }
            2 => {
                b.get(RES).op(op::EQZ);
                if negate {
                    b.op(op::EQZ);
                }
                return;
            }
            3 => {
                b.get(OP1).get(OP2).op(if negate { op::GT_U } else { op::LE_U });
                return;
            }
            6 => {
                signed_operands(b, record.width);
                b.op(if negate { op::GE_S } else { op::LT_S });
                return;
            }
            7 => {
                signed_operands(b, record.width);
                b.op(if negate { op::GT_S } else { op::LE_S });
                return;
            }
            _ => {}
        }
    }
    match test {
        0 => emit_flag(b, record, OF),
        1 => emit_flag(b, record, CF),
        2 => emit_flag(b, record, ZF),
        3 => {
            emit_flag(b, record, CF);
            emit_flag(b, record, ZF);
            b.op(op::OR);
        }
        4 => emit_flag(b, record, SF),
        5 => emit_flag(b, record, PF),
        6 => {
            emit_flag(b, record, SF);
            emit_flag(b, record, OF);
            b.op(op::NE);
        }
        _ => {
            emit_flag(b, record, ZF);
            emit_flag(b, record, SF);
            emit_flag(b, record, OF);
            b.op(op::NE).op(op::OR);
        }
    }
    if negate {
        b.op(op::EQZ);
    }
}
