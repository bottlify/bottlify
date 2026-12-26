/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! long - what a quadword of long mode is done by that no narrower operand is (`emit/integer.js`):
//! the wide product of two and the quotient, the carry's rotations, bits, sixteen bytes exchanged.

use crate::body::{op, EMPTY};
use crate::decode::{Ins, Operand, CF, IMM, MEM, OF, REL, ZF};
use crate::integer::{held, load_of, ops_of};
use crate::memory::{Held, PLAIN, THROUGH};
use crate::region::{exit, local, name, Emitter};
use crate::tables::*;
use crate::width::LONG_WIDE;
use crate::x87_stack::is_x87;
use crate::Why;

/// The product's middle part, its high quadword and its low one.
const MIDDLE: u32 = LONG_WIDE;
const HIGH: u32 = LONG_WIDE + 1;
const LOW: u32 = LONG_WIDE + 2;
const HALF: i64 = 0xffff_ffff;

impl Emitter<'_> {
    /// The piece an instruction of long mode waits for, if any.
    pub fn long_lacks(&self, one: &Ins) -> Option<Why> {
        if !self.is_long() {
            return None;
        }
        if is_x87(one) || one.mmx || one.op == CRT || SIMD.contains(&one.op) || MMX.contains(&one.op) {
            return Some(Why::LongVectors);
        }
        if one.near && one.memory && one.op != LEA || STRINGS.contains(&one.op) {
            return Some(Why::LongMemory);
        }
        match one.op {
            CALL | RET => Some(Why::LongFunction),
            JMP if one.ops[0].kind != REL => Some(Why::LongFunction),
            _ => None,
        }
    }

    /// A doubleword turned or shifted by nothing is written all the same, the half above it gone.
    pub fn unmoved(&mut self, dst: &Operand) {
        if self.is_long() && dst.is_reg(4) {
            self.write_op(dst, dst, true);
        }
    }

    pub fn leave_whole(&mut self, size: u8) {
        let (rbp, rsp) = (self.register(5), self.register(4));
        self.b.get(rbp);
        self.keep_whole();
        self.check_held(size, false, Held::Window);
        self.b.get(rbp).i64(size as i32).op(op::ADD_64).set(rsp).get(local::ADDR);
        self.load_guest(load_of(size), self.cfg.ram_base);
        self.write_own(5, size, true);
    }

    fn count_long(&mut self) {
        self.b.get(local::COUNT).op(op::EXTEND_U);
    }

    /// The bits a count leaves of 64.
    fn rest_long(&mut self) {
        self.b.i64(64);
        self.count_long();
        self.b.op(op::SUB_64);
    }

    pub fn rotate_whole(&mut self, dst: &Operand, left: bool, live: bool) {
        use local::{COUNT, FLAGS, T64B};
        let offset = self.begin_write(dst);
        self.read_op(dst);
        self.count_long();
        self.b.op(if left { op::ROTL_64 } else { op::ROTR_64 }).tee(T64B);
        self.finish_write(dst, offset, false);
        if !live {
            return;
        }
        self.b.get(COUNT).i32(0).op(op::NE);
        self.open_if(name::ANY, EMPTY);
        self.b.get(FLAGS).i32(!(CF | OF) as i32).op(op::AND).set(FLAGS);
        self.b.get(T64B);
        if !left {
            self.b.i64(63).op(op::SHR_U_64);
        }
        self.b.op(op::WRAP).i32(1).op(op::AND);
        self.or_flag(CF);
        // The top bit beside the carry, or beside the one below it.
        self.b.get(T64B).get(T64B).i64(if left { 63 } else { 1 }).op(op::SHL_64);
        self.b.op(op::XOR_64).i64(0).op(op::LT_S_64);
        self.or_flag(OF);
        self.close();
    }

    /// The carry in is in T2. A count found to be nothing leaves the quadword and the flags.
    pub fn rotate_carry_whole(&mut self, dst: &Operand, count: &Operand, left: bool, live: bool) {
        let dynamic = count.kind != IMM;
        if dynamic {
            self.b.get(local::COUNT).i32(0).op(op::NE);
            self.open_if(name::ANY, EMPTY);
        }
        self.turn_carry(dst, left, live);
        if dynamic {
            self.close();
        }
    }

    /// 65 bits turned: the value in two parts round the carry, the far one moved in two steps, as
    /// a shift by 64 would be none.
    fn turn_carry(&mut self, dst: &Operand, left: bool, live: bool) {
        use local::{FLAGS, T0, T1, T2, T64, T64B};
        let (near, far) = if left { (op::SHL_64, op::SHR_U_64) } else { (op::SHR_U_64, op::SHL_64) };
        self.read_op(dst);
        self.b.set(T64);
        if live {
            self.b.get(T64);
            if left {
                self.rest_long();
            } else {
                self.count_long();
                self.b.i64(1).op(op::SUB_64);
            }
            self.b.op(op::SHR_U_64).op(op::WRAP).i32(1).op(op::AND).set(T1);
            if !left {
                self.b.get(T64).i64(0).op(op::LT_S_64).get(T2).op(op::XOR).set(T0);
            }
        }
        let offset = self.begin_write(dst);
        self.b.get(T64);
        self.count_long();
        self.b.op(near).get(T2).op(op::EXTEND_U);
        if left {
            self.count_long();
            self.b.i64(1).op(op::SUB_64);
        } else {
            self.rest_long();
        }
        self.b.op(op::SHL_64).op(op::OR_64).get(T64).i64(1).op(far);
        self.rest_long();
        self.b.op(far).op(op::OR_64);
        if live && left {
            self.b.tee(T64B);
        }
        self.finish_write(dst, offset, false);
        if !live {
            return;
        }
        self.b.get(FLAGS).i32(!(CF | OF) as i32).op(op::AND).set(FLAGS).get(T1);
        self.or_flag(CF);
        if left {
            self.b.get(T64B).i64(0).op(op::LT_S_64).get(T1).op(op::XOR);
        } else {
            self.b.get(T0);
        }
        self.or_flag(OF);
    }

    /// `mul` and the one-operand `imul`.
    pub fn product_whole(&mut self, one: &Ins, live: bool) {
        use local::{T64, T64B};
        let (by, signed) = (&one.ops[0], one.op == IMUL);
        self.prepare(by, PLAIN);
        let rax = self.register(0);
        self.b.get(rax).set(T64);
        self.read_op(by);
        self.b.tee(T64B).get(T64).op(op::MUL_64).set(LOW);
        self.product_high(signed);
        self.b.get(LOW);
        self.write_own(0, 8, false);
        self.b.get(HIGH);
        self.write_own(2, 8, false);
        if live {
            self.product_flags(signed);
        }
    }

    /// `imul` of two operands or three: the low quadword, the flags of the high one.
    pub fn product_low(&mut self, dst: &Operand, a: &Operand, c: &Operand, live: bool) {
        use local::{T64, T64B};
        self.read_op(a);
        self.b.set(T64);
        self.read_op(c);
        self.b.set(T64B);
        let offset = self.begin_write(dst);
        self.b.get(T64).get(T64B).op(op::MUL_64);
        if live {
            self.b.tee(LOW);
        }
        self.finish_write(dst, offset, false);
        if live {
            self.product_high(true);
            self.product_flags(true);
        }
    }

    /// The high quadword of T64 by T64B, of the four products of their halves.
    fn product_high(&mut self, signed: bool) {
        use local::{T64, T64B};
        let low = |e: &mut Self, of: u32| {
            e.b.get(of).long(HALF).op(op::AND_64);
        };
        let high = |e: &mut Self, of: u32| {
            e.b.get(of).i64(32).op(op::SHR_U_64);
        };
        low(self, T64);
        low(self, T64B);
        self.b.op(op::MUL_64).i64(32).op(op::SHR_U_64);
        high(self, T64);
        low(self, T64B);
        self.b.op(op::MUL_64).op(op::ADD_64).set(MIDDLE);
        low(self, T64);
        high(self, T64B);
        self.b.op(op::MUL_64);
        low(self, MIDDLE);
        self.b.op(op::ADD_64).i64(32).op(op::SHR_U_64);
        high(self, T64);
        high(self, T64B);
        self.b.op(op::MUL_64).op(op::ADD_64);
        high(self, MIDDLE);
        self.b.op(op::ADD_64).set(HIGH);
        if signed {
            // Less each where the other is below zero.
            self.b.get(HIGH).get(T64B).i64(0).get(T64).i64(0).op(op::LT_S_64).op(op::SELECT)
                .op(op::SUB_64);
            self.b.get(T64).i64(0).get(T64B).i64(0).op(op::LT_S_64).op(op::SELECT)
                .op(op::SUB_64).set(HIGH);
        }
    }

    fn product_flags(&mut self, signed: bool) {
        self.eager_write(CF | OF);
        self.b.get(HIGH);
        if signed {
            self.b.get(LOW).i64(63).op(op::SHR_S_64);
        } else {
            self.b.i64(0);
        }
        self.b.op(op::NE_64).set(local::T1);
        self.carry_and_overflow(local::T1);
    }

    /// A dividend of more than rax is left to the interpreter.
    pub fn divide_whole(&mut self, by: &Operand, signed: bool) {
        let divisor = LONG_WIDE;
        let (rax, rdx) = (self.register(0), self.register(2));
        self.read_op(by);
        self.b.tee(divisor).op(op::EQZ_64);
        self.divide_fault();
        self.b.get(rdx);
        if signed {
            self.b.get(rax).i64(63).op(op::SHR_S_64);
        } else {
            self.b.i64(0);
        }
        self.b.op(op::NE_64);
        self.open_guard(name::ANY);
        self.exit_before(exit::UNTRANSLATED, 0);
        self.close();
        if signed {
            self.b.get(divisor).i64(-1).op(op::EQ_64).get(rax).long(i64::MIN).op(op::EQ_64)
                .op(op::AND);
            self.divide_fault();
        }
        self.b.get(rax).get(divisor).op(if signed { op::REM_S_64 } else { op::REM_U_64 });
        self.write_own(2, 8, false);
        self.b.get(rax).get(divisor).op(if signed { op::DIV_S_64 } else { op::DIV_U_64 });
        self.write_own(0, 8, false);
    }

    pub fn scan_whole(&mut self, one: &Ins, live: bool) {
        use local::{FLAGS, T64B};
        let (dst, src) = (&one.ops[0], &one.ops[1]);
        self.prepare(src, THROUGH);
        self.read_op(src);
        self.b.set(T64B);
        if live {
            self.eager_write(ZF);
            self.b.get(T64B).op(op::EQZ_64);
            self.open_if(name::ANY, EMPTY);
            self.b.get(FLAGS).i32(ZF as i32).op(op::OR).set(FLAGS).otherwise();
        } else {
            self.b.get(T64B).i64(0).op(op::NE_64);
            self.open_if(name::ANY, EMPTY);
        }
        let offset = self.begin_write(dst);
        self.b.get(T64B);
        if one.op == BSF {
            self.b.op(op::CTZ_64);
        } else {
            self.b.op(op::CLZ_64).i64(63).op(op::XOR_64);
        }
        self.finish_write(dst, offset, true);
        self.close();
    }

    /// `bswap`: the halves the other way round, the bytes of each too.
    pub fn swap_whole(&mut self, reg: i8) {
        use local::T1;
        let whole = self.register(reg);
        for from in [0, 32] {
            self.b.get(whole).i64(from).op(op::SHR_U_64).op(op::WRAP).tee(T1).i32(24).op(op::SHR_U);
            self.b.get(T1).i32(8).op(op::SHR_U).i32(0xff00).op(op::AND).op(op::OR);
            self.b.get(T1).i32(8).op(op::SHL).i32(0xff0000).op(op::AND).op(op::OR);
            self.b.get(T1).i32(24).op(op::SHL).op(op::OR).op(op::EXTEND_U);
            if from == 0 {
                self.b.i64(32).op(op::SHL_64);
            }
        }
        self.b.op(op::OR_64).set(whole);
    }

    /// Pushes the one bit at the count.
    fn bit_at(&mut self, size: u8) {
        self.number(1, size);
        self.b.get(local::COUNT);
        if size == 8 {
            self.b.op(op::EXTEND_U);
        }
        self.b.op(ops_of(size).shl);
    }

    /// The operand that holds the bit a register names, anywhere from the address, signed.
    fn bit_whole(&mut self, dst: &Operand, which: &Operand, size: u8) {
        use local::{COUNT, T2};
        let bits = size as i32 * 8;
        self.read_op(which);
        if size == 2 {
            self.b.i32(16).op(op::SHL).i32(16).op(op::SHR_S);
        }
        if size == 8 {
            self.b.tee(LONG_WIDE).op(op::WRAP);
        } else {
            self.b.tee(T2).op(op::EXTEND_S).set(LONG_WIDE).get(T2);
        }
        self.b.i32(bits - 1).op(op::AND).set(COUNT);
        self.emit_whole_address(dst);
        self.b.get(LONG_WIDE).i64(bits.trailing_zeros() as i32).op(op::SHR_S_64)
            .i64(size.trailing_zeros() as i32).op(op::SHL_64).op(op::ADD_64);
        self.keep_whole();
        self.check_held(size, false, Held::Window);
    }

    /// `bt` and the three that write the bit, at any size of long mode's.
    pub fn bit_long(&mut self, one: &Ins, live: bool) {
        let (dst, which, size) = (&one.ops[0], &one.ops[1], one.size);
        let bits = size as i32 * 8;
        let (ops, value) = (ops_of(size), held(size));
        if dst.kind == MEM && which.kind != IMM {
            self.bit_whole(dst, which, size);
        } else {
            self.prepare(dst, PLAIN);
            self.read_op(which);
            if size == 8 && which.kind != IMM {
                self.b.op(op::WRAP);
            }
            self.b.i32(bits - 1).op(op::AND).set(local::COUNT);
        }
        self.read_op(dst);
        self.b.set(value);
        let fused = one.op == BT && live && self.fuse_bit();
        if live {
            if !fused {
                self.eager_write(CF);
            }
            self.b.get(value);
            self.bit_at(size);
            self.b.op(ops.and);
            self.number(0, size);
            self.b.op(if size == 8 { op::NE_64 } else { op::NE });
            if fused {
                self.b.set(self.carry_bit as u32);
            } else {
                self.or_flag(CF);
            }
        }
        if one.op == BT {
            return;
        }
        let offset = self.begin_write(dst);
        self.b.get(value);
        self.bit_at(size);
        match one.op {
            BTS => self.b.op(ops.or),
            BTR => {
                self.number(-1, size);
                self.b.op(ops.xor).op(ops.and)
            }
            _ => self.b.op(ops.xor),
        };
        self.finish_write(dst, offset, true);
    }
}
