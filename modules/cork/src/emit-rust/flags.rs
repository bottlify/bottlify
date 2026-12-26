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

/// 0 to 3, of a byte to a quadword.
pub fn width_code(size: u8) -> u8 {
    size.trailing_zeros() as u8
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

/// The record's fields as a formula reads them: `long` where they are quadwords (`Width`), `whole`
/// where the operation was a quadword's, else an i32 in the lower half.
struct Fields<'a> {
    b: &'a mut Body,
    long: bool,
    whole: bool,
    width: u8,
}

impl Fields<'_> {
    fn get(&mut self, field: u32) -> &mut Self {
        self.b.get(field);
        if self.long && !self.whole {
            self.b.op(op::WRAP);
        }
        self
    }

    /// A field's lower 32 bits.
    fn low(&mut self, field: u32) -> &mut Body {
        self.b.get(field);
        if self.long {
            self.b.op(op::WRAP);
        }
        self.b
    }

    fn op(&mut self, narrow: u8, whole: u8) -> &mut Self {
        self.b.op(if self.whole { whole } else { narrow });
        self
    }

    fn op_or(&mut self, negate: bool, no: (u8, u8), yes: (u8, u8)) {
        let (narrow, whole) = if negate { no } else { yes };
        self.op(narrow, whole);
    }

    fn number(&mut self, value: i32) -> &mut Self {
        if self.whole { self.b.i64(value) } else { self.b.i32(value) };
        self
    }

    fn compare(&mut self, first: u32, second: u32, narrow: u8, whole: u8) {
        self.get(first).get(second).op(narrow, whole);
    }

    /// Whether the value pushed has its sign's bit.
    fn sign(&mut self) {
        if self.whole {
            self.b.i64(0).op(op::LT_S_64);
        } else {
            self.b.i32(SIGN_BITS[self.width as usize]).op(op::AND).i32(0).op(op::NE);
        }
    }

    /// Whether the value pushed is the least a signed one can be, or `most` the greatest.
    fn is_least(&mut self, most: bool) {
        let less = most as i32;
        if self.whole {
            self.b.long(i64::MIN.wrapping_sub(less as i64)).op(op::EQ_64);
        } else {
            self.b.i32(SIGN_BITS[self.width as usize].wrapping_sub(less)).op(op::EQ);
        }
    }

    fn signed_operands(&mut self) {
        let shift = if self.whole { 0 } else { 32 - 8 * (1 << self.width) };
        for operand in [local::OP1, local::OP2] {
            self.get(operand);
            if shift > 0 {
                self.b.i32(shift).op(op::SHL).i32(shift).op(op::SHR_S);
            }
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

/// Pushes an operand a float compare's record holds as bits: a double's in two fields, or in one of
/// long mode.
fn recorded(b: &mut Body, which: u32, long: bool) {
    let (low, high) = if which == 0 { (local::OP1, local::RES) } else { (local::OP2, local::CIN) };
    const FROM_BITS: u8 = 0xbf;
    b.get(low);
    if !long {
        b.op(op::EXTEND_U).get(high).op(op::EXTEND_U).i64(32).op(op::SHL_64).op(op::OR_64);
    }
    b.op(FROM_BITS);
}

/// The same of a single's.
fn recorded_single(b: &mut Body, which: u32, long: bool) {
    const FROM_BITS: u8 = 0xbe;
    b.get(if which == 0 { local::OP1 } else { local::OP2 });
    if long {
        b.op(op::WRAP);
    }
    b.op(FROM_BITS);
}

fn recorded_condition(b: &mut Body, cc: u32, width: u8, long: bool) {
    if width == 3 {
        float_condition(b, |b, which| recorded(b, which, long), cc, true);
    } else {
        float_condition(b, |b, which| recorded_single(b, which, long), cc, false);
    }
}

/// Pushes a flag, 0 or 1. `long`: the record's fields are quadwords.
pub fn emit_flag(b: &mut Body, Record { kind, width }: Record, flag: u32, long: bool) {
    use local::{CIN, FLAGS, OP1, OP2, RES};
    if eager_flags_of(kind) & flag != 0 {
        b.get(FLAGS).i32(flag as i32).op(op::AND).i32(0).op(op::NE);
        return;
    }
    if kind == FCMP {
        match flag {
            CF => recorded_condition(b, 2, width, long),
            ZF => recorded_condition(b, 4, width, long),
            PF => recorded_condition(b, 10, width, long),
            _ => {
                b.i32(0);
            }
        }
        return;
    }
    let mut f = Fields { b, long, whole: width == 3, width };
    let none = matches!(kind, LOGIC | SHIFT);
    match flag {
        ZF => {
            f.get(RES).op(op::EQZ, op::EQZ_64);
        }
        SF => f.get(RES).sign(),
        PF => {
            f.low(RES).i32(0xff).op(op::AND).op(op::POPCNT).i32(1).op(op::AND).op(op::EQZ);
        }
        _ if none => {
            f.b.i32(0);
        }
        AF => {
            // The carry into bit 4: of `inc` and `dec` the second operand is one, `neg`'s first zero.
            match kind {
                INC | DEC => f.get(OP1).number(1).op(op::XOR, op::XOR_64),
                NEG => f.get(OP2),
                _ => f.get(OP1).get(OP2).op(op::XOR, op::XOR_64),
            };
            f.get(RES).op(op::XOR, op::XOR_64);
            if f.whole {
                f.b.op(op::WRAP);
            }
            f.b.i32(0x10).op(op::AND).i32(0).op(op::NE);
        }
        CF => match kind {
            ADD | ADC | SUB | SBB => {
                let (a, c) = if matches!(kind, ADD | ADC) { (RES, OP1) } else { (OP1, OP2) };
                f.compare(a, c, op::LT_U, op::LT_U_64);
                if matches!(kind, ADC | SBB) {
                    f.compare(a, c, op::EQ, op::EQ_64);
                    f.b.get(CIN).op(op::AND).op(op::OR);
                }
            }
            _ => {
                f.get(OP2).number(0).op(op::NE, op::NE_64);
            }
        },
        _ => match kind {
            ADD | ADC => {
                f.compare(OP1, RES, op::XOR, op::XOR_64);
                f.compare(OP2, RES, op::XOR, op::XOR_64);
                f.op(op::AND, op::AND_64).sign();
            }
            SUB | SBB => {
                f.compare(OP1, OP2, op::XOR, op::XOR_64);
                f.compare(OP1, RES, op::XOR, op::XOR_64);
                f.op(op::AND, op::AND_64).sign();
            }
            _ => f.get(RES).is_least(kind == DEC),
        },
    }
}

/// Pushes a condition, by its x86 code.
pub fn emit_condition(b: &mut Body, record: Record, cc: u32, long: bool) {
    use local::{OP1, OP2, RES};
    if record.kind == FCMP {
        recorded_condition(b, cc, record.width, long);
        return;
    }
    let test = cc >> 1;
    let negate = cc & 1 == 1;
    if record.kind == SUB {
        let mut f = Fields { b: &mut *b, long, whole: record.width == 3, width: record.width };
        match test {
            1 | 3 => {
                f.get(OP1).get(OP2);
                if test == 1 {
                    f.op_or(negate, (op::GE_U, op::GE_U_64), (op::LT_U, op::LT_U_64));
                } else {
                    f.op_or(negate, (op::GT_U, op::GT_U_64), (op::LE_U, op::LE_U_64));
                }
                return;
            }
            2 => {
                f.get(RES).op(op::EQZ, op::EQZ_64);
                if negate {
                    b.op(op::EQZ);
                }
                return;
            }
            6 | 7 => {
                f.signed_operands();
                if test == 6 {
                    f.op_or(negate, (op::GE_S, op::GE_S_64), (op::LT_S, op::LT_S_64));
                } else {
                    f.op_or(negate, (op::GT_S, op::GT_S_64), (op::LE_S, op::LE_S_64));
                }
                return;
            }
            _ => {}
        }
    }
    let mut flag = |flag: u32| emit_flag(b, record, flag, long);
    match test {
        0 => flag(OF),
        1 => flag(CF),
        2 => flag(ZF),
        3 => {
            flag(CF);
            flag(ZF);
            b.op(op::OR);
        }
        4 => flag(SF),
        5 => flag(PF),
        6 => {
            flag(SF);
            flag(OF);
            b.op(op::NE);
        }
        _ => {
            flag(ZF);
            flag(SF);
            flag(OF);
            b.op(op::NE).op(op::OR);
        }
    }
    if negate {
        b.op(op::EQZ);
    }
}
