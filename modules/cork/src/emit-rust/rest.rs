/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! rest - the integer instructions compilers write less often: a condition's value, wide products
//! and quotients, rotates, bits, exchanges, and a frame let go.

use crate::body::{op, EMPTY, LOAD, LOAD_16U, LOAD_F64, STORE};
use crate::counts::mechanism;
use crate::decode::{Ins, Operand, CF, DF, IMM, MEM, NONE, OF, REG, TF, USER_FLAGS, ZF};
use crate::flags;
use crate::flags::SIGN_BITS;
use crate::integer::{count_mask, held, load_of, ops_of};
use crate::memory::{PLAIN, THROUGH};
use crate::plan::leaves_alone;
use crate::region::{exit, local, name, Emitter, Refused, RARE};
use crate::tables::*;
use crate::width::LONG_WIDE;

impl Emitter<'_> {
    pub fn rest(&mut self, one: &Ins, live: bool) {
        let (dst, src) = (&one.ops[0], &one.ops[1]);
        let size = one.size;
        match one.op {
            SETCC => {
                self.prepare(dst, PLAIN);
                let offset = self.begin_write(dst);
                self.push_condition(one.cc as u32);
                self.finish_write(dst, offset, false);
            }
            CMOVCC => self.move_if(one),
            CDQ if size == 8 => {
                let whole = self.register(0);
                self.b.get(whole).i64(63).op(op::SHR_S_64);
                self.write_own(2, 8, false);
            }
            CDQ if size == 2 => {
                self.push_register(0);
                self.b.op(op::EXTEND16_S).i32(31).op(op::SHR_S).i32(0xffff).op(op::AND);
                self.write_own(2, 2, false);
            }
            CDQ => {
                self.push_register(0);
                self.b.i32(31).op(op::SHR_S);
                self.write_own(2, 4, false);
            }
            CWDE if size == 8 => {
                self.push_register(0);
                self.b.op(op::EXTEND_S);
                self.write_own(0, 8, false);
            }
            CWDE if size == 2 => {
                self.push_register(0);
                self.b.op(op::EXTEND8_S).i32(0xffff).op(op::AND);
                self.write_own(0, 2, false);
            }
            CWDE => {
                self.push_register(0);
                self.b.op(op::EXTEND16_S);
                self.write_own(0, 4, false);
            }
            LEAVE if self.is_long() => self.leave_whole(if size == 2 { 2 } else { 8 }),
            LEAVE => {
                self.push_register(5);
                self.b.set(local::ADDR);
                self.check_access(size, false);
                let esp = self.register(4);
                self.b.get(local::ADDR).i32(size as i32).op(op::ADD).set(esp);
                self.b.get(local::ADDR);
                self.load_guest(load_of(size), self.cfg.ram_base);
                self.write_own(5, size, false);
            }
            MUL | IMUL if size == 8 => self.product_whole(one, live),
            MUL | IMUL => self.wide_product(one, live),
            DIV | IDIV => self.divide(one),
            ROL | ROR => self.rotate(one, live),
            SHLD | SHRD => self.shift_double(one, live),
            BSF | BSR if size == 8 => self.scan_whole(one, live),
            BSF | BSR => {
                self.prepare(src, THROUGH);
                self.read_op(src);
                self.b.set(local::T1);
                if live {
                    self.eager_write(ZF);
                    self.b.get(local::T1).op(op::EQZ);
                    self.open_if(name::ANY, EMPTY);
                    self.b.get(local::FLAGS).i32(ZF as i32).op(op::OR).set(local::FLAGS);
                    self.b.otherwise();
                } else {
                    self.b.get(local::T1);
                    self.open_if(name::ANY, EMPTY);
                }
                let offset = self.begin_write(dst);
                self.b.get(local::T1);
                if one.op == BSF {
                    self.b.op(op::CTZ);
                } else {
                    self.b.op(op::CLZ).i32(31).op(op::XOR);
                }
                self.finish_write(dst, offset, false);
                self.close();
            }
            BT | BTS | BTR | BTC if self.is_long() => self.bit_long(one, live),
            BT | BTS | BTR | BTC => self.bit(one, live),
            BSWAP if size == 8 => self.swap_whole(dst.reg),
            BSWAP => {
                self.push_register(dst.reg);
                self.b.set(local::T1);
                self.b.get(local::T1).i32(24).op(op::SHR_U);
                self.b.get(local::T1).i32(8).op(op::SHR_U).i32(0xff00).op(op::AND).op(op::OR);
                self.b.get(local::T1).i32(8).op(op::SHL).i32(0xff0000).op(op::AND).op(op::OR);
                self.b.get(local::T1).i32(24).op(op::SHL).op(op::OR);
                self.write_own(dst.reg, 4, false);
            }
            XCHG => {
                self.prepare(if dst.kind == MEM { dst } else { src }, THROUGH);
                self.read_op(dst);
                self.b.set(held(size));
                self.write_op(dst, src, true);
                let offset = self.begin_write(src);
                self.b.get(held(size));
                self.finish_write(src, offset, true);
            }
            CMPXCHG => {
                self.prepare(dst, THROUGH);
                self.read_op(&Operand { kind: REG, reg: 0, size, ..NONE });
                self.set_operand(local::OP1, size);
                self.read_op(dst);
                self.set_operand(local::OP2, size);
                self.get_operand(local::OP1, size);
                self.get_operand(local::OP2, size);
                self.b.op(ops_of(size).sub);
                self.mask(size);
                self.record(flags::SUB, size);
                self.b.op(if size == 8 { op::EQZ_64 } else { op::EQZ });
                self.open_if(name::ANY, EMPTY);
                self.write_op(dst, src, true);
                self.b.otherwise();
                self.get_operand(local::OP2, size);
                self.write_own(0, size, true);
                self.close();
            }
            CMPXCHG16B => self.exchange_two(one, live),
            CMPXCHG8B => {
                self.prepare(dst, PLAIN);
                let ram = self.cfg.ram_base;
                for (part, offset) in [(local::T1, ram), (local::T2, ram + 4)] {
                    self.b.get(local::ADDR);
                    self.load_guest(LOAD, offset);
                    self.b.set(part);
                }
                if live {
                    self.eager_write(ZF);
                }
                self.b.get(local::T1);
                self.push_register(0);
                self.b.op(op::EQ).get(local::T2);
                self.push_register(2);
                self.b.op(op::EQ).op(op::AND);
                self.open_if(name::ANY, EMPTY);
                self.note_store(8);
                for (r, offset) in [(3, ram), (1, ram + 4)] {
                    self.b.get(local::ADDR);
                    self.push_register(r);
                    self.store_guest(STORE, offset);
                }
                if live {
                    self.b.get(local::FLAGS).i32(ZF as i32).op(op::OR).set(local::FLAGS);
                }
                self.b.otherwise().get(local::T1);
                self.write_own(0, 4, false);
                self.b.get(local::T2);
                self.write_own(2, 4, false);
                self.close();
            }
            PUSHF => {
                self.materialise();
                self.b.get(local::FLAGS).i32(2).op(op::OR);
                if size == 8 {
                    self.b.op(op::EXTEND_U);
                }
                self.push(size);
            }
            POPF => {
                let writable = (USER_FLAGS & if size == 2 { 0xffff } else { u32::MAX }) as i32;
                self.materialise();
                self.stack_access(size);
                // No translated code runs with TF set: one that sets it is the interpreter's.
                self.b.get(local::ADDR);
                self.load_guest(LOAD_16U, self.cfg.ram_base);
                self.b.i32(TF as i32).op(op::AND);
                self.open_guard(name::ANY);
                self.exit_before(exit::UNTRANSLATED, RARE);
                self.close();
                self.b.get(local::ADDR);
                self.load_guest(if size == 2 { LOAD_16U } else { LOAD }, self.cfg.ram_base);
                self.b.i32(writable).op(op::AND).get(local::FLAGS).i32(!writable).op(op::AND)
                    .op(op::OR).i32(2).op(op::OR).set(local::FLAGS);
                self.add_stack(size as i32);
            }
            PUSHAD => {
                // The pointer as it was goes in its slot; the whole span is tested first.
                let esp = self.register(4);
                self.b.get(esp).set(local::T1).get(esp).i32(8 * size as i32).op(op::SUB)
                    .set(local::ADDR);
                self.check_access(8 * size, false);
                for r in 0..8 {
                    let from = if r == 4 { local::T1 } else { self.register(r) };
                    self.b.get(from);
                    self.push(size);
                }
            }
            POPAD => {
                self.stack_access(8 * size);
                let esp = self.register(4);
                for r in (0..8).rev() {
                    self.b.get(esp);
                    self.load_guest(load_of(size), self.cfg.ram_base);
                    if r == 4 {
                        self.b.drop();
                    } else {
                        self.write_own(r, size, false);
                    }
                    self.add_stack(size as i32);
                }
            }
            LAHF => {
                self.materialise();
                self.b.get(local::FLAGS).i32(0xd5).op(op::AND).i32(2).op(op::OR);
                self.write_reg(&Operand { kind: REG, reg: 0, size: 1, high: true, ..NONE }, false);
            }
            SAHF | CLC | STC | CMC if !live => {}
            SAHF => {
                self.eager_write(0xd5);
                self.push_register(0);
                self.b.i32(8).op(op::SHR_U).i32(0xd5).op(op::AND).get(local::FLAGS).op(op::OR)
                    .set(local::FLAGS);
            }
            CLC => self.eager_write(CF),
            STC => {
                self.eager_write(CF);
                self.b.i32(1);
                self.or_flag(CF);
            }
            CMC => {
                self.materialise();
                self.b.get(local::FLAGS).i32(CF as i32).op(op::XOR).set(local::FLAGS);
            }
            CLD | STD => {
                self.b.get(local::FLAGS);
                if one.op == CLD {
                    self.b.i32(!DF as i32).op(op::AND);
                } else {
                    self.b.i32(DF as i32).op(op::OR);
                }
                self.b.set(local::FLAGS);
            }
            RDTSC => {
                // The clock is told of what ran and is not charged yet too.
                self.count(mechanism::RDTSC);
                self.b.get(local::BUDGET).i32(self.block_retired).op(op::SUB).call(self.cfg.rdtsc);
                let counter = self.cfg.state + self.cfg.at().tsc;
                self.push_state().at(LOAD_F64, counter);
                // i64.trunc_sat_f64_u: the host's count is a whole double.
                self.b.raw(&[0xfc, 0x07]).set(local::T64);
                self.b.get(local::T64).op(op::WRAP);
                self.write_own(0, 4, false);
                self.b.get(local::T64).i64(32).op(op::SHR_U_64).op(op::WRAP);
                self.write_own(2, 4, false);
            }
            _ => self.refuse(Refused::NoLowering),
        }
    }

    /// Pushes a register's 32 bits, the lower ones in long mode.
    pub fn push_register(&mut self, reg: i8) {
        let whole = self.register(reg);
        self.b.get(whole);
        if self.is_long() {
            self.b.op(op::WRAP);
        }
    }

    pub fn write_own(&mut self, reg: i8, size: u8, exact: bool) {
        self.finish_write(&Operand { kind: REG, reg, size, ..NONE }, 0, exact);
    }

    pub fn write_op(&mut self, dst: &Operand, src: &Operand, exact: bool) {
        let offset = self.begin_write(dst);
        self.read_op(src);
        self.finish_write(dst, offset, exact);
    }

    /// A value read anyway is chosen; one of a register is moved where the condition holds.
    fn move_if(&mut self, one: &Ins) {
        let (dst, src) = (&one.ops[0], &one.ops[1]);
        self.prepare(src, THROUGH);
        self.read_op(src);
        let value = held(one.size);
        self.b.set(value);
        // Long mode's doubleword is written either way, as its upper half goes.
        let long = self.is_long();
        if if long { one.size == 4 } else { src.kind == MEM } {
            let offset = self.begin_write(dst);
            self.b.get(value);
            self.read_op(dst);
            self.push_condition(one.cc as u32);
            self.b.op(op::SELECT);
            self.finish_write(dst, offset, long);
            return;
        }
        self.push_condition(one.cc as u32);
        self.open_if(name::ANY, EMPTY);
        let offset = self.begin_write(dst);
        self.b.get(value);
        self.finish_write(dst, offset, long);
        self.close();
    }

    /// Puts T1, a value of twice the size, in the accumulator and the data register.
    fn wide_result(&mut self, size: u8) {
        self.b.get(local::T1);
        self.write_own(0, 2, false);
        if size > 1 {
            self.b.get(local::T1).i32(16).op(op::SHR_U);
            self.write_own(2, 2, false);
        }
    }

    pub fn carry_and_overflow(&mut self, value: u32) {
        self.b.get(value);
        self.or_flag(CF);
        self.b.get(value);
        self.or_flag(OF);
    }

    fn wide_product(&mut self, one: &Ins, live: bool) {
        let (by, size) = (&one.ops[0], one.size);
        let signed = one.op == IMUL;
        self.prepare(by, PLAIN);
        self.push_register(0);
        if size < 4 {
            let extend = if size == 1 { op::EXTEND8_S } else { op::EXTEND16_S };
            if signed {
                self.b.op(extend);
            } else {
                self.mask(size);
            }
            self.read_op(by);
            if signed {
                self.b.op(extend);
            }
            self.b.op(op::MUL).set(local::T1);
            self.wide_result(size);
            if live {
                self.eager_write(CF | OF);
                self.b.get(local::T1);
                if signed {
                    self.b.op(extend).get(local::T1).op(op::NE);
                } else {
                    self.b.i32(size as i32 * 8).op(op::SHR_U).i32(0).op(op::NE);
                }
                self.b.set(local::T2);
                self.carry_and_overflow(local::T2);
            }
            return;
        }
        let widen = if signed { op::EXTEND_S } else { op::EXTEND_U };
        self.b.op(widen);
        self.read_op(by);
        self.b.op(widen).op(op::MUL_64).set(local::T64);
        self.b.get(local::T64).op(op::WRAP);
        self.write_own(0, 4, false);
        self.b.get(local::T64).i64(32).op(if signed { op::SHR_S_64 } else { op::SHR_U_64 })
            .op(op::WRAP);
        self.write_own(2, 4, false);
        if live {
            self.eager_write(CF | OF);
            if signed {
                self.b.get(local::T64);
                self.push_register(0);
                self.b.op(op::EXTEND_S).op(op::NE_64);
            } else {
                self.push_register(2);
                self.b.i32(0).op(op::NE);
            }
            self.b.set(local::T1);
            self.carry_and_overflow(local::T1);
        }
    }

    /// Leaves with the divide fault, at the instruction, where what is pushed holds.
    pub fn divide_fault(&mut self) {
        self.open_guard(name::ANY);
        self.exit_before(exit::FAULT, 0);
        self.close();
    }

    fn divide(&mut self, one: &Ins) {
        let (by, size) = (&one.ops[0], one.size);
        let signed = one.op == IDIV;
        self.prepare(by, PLAIN);
        if size == 8 {
            return self.divide_whole(by, signed);
        }
        self.read_op(by);
        self.b.set(local::T1).get(local::T1).op(op::EQZ);
        self.divide_fault();
        let (over, rest) = if signed { (op::DIV_S, op::REM_S) } else { (op::DIV_U, op::REM_U) };
        if size < 4 {
            self.divide_narrow(size, signed, over, rest);
            return;
        }
        if self.widened_before(signed, 4) {
            // The dividend is eax widened: a dword's division.
            if signed {
                self.b.get(local::T1).i32(-1).op(op::EQ);
                self.push_register(0);
                self.b.i32(i32::MIN).op(op::EQ).op(op::AND);
                self.divide_fault();
            }
            self.push_register(0);
            self.b.set(local::T2);
            self.b.get(local::T2).get(local::T1).op(rest);
            self.write_own(2, 4, false);
            self.b.get(local::T2).get(local::T1).op(over);
            self.write_own(0, 4, false);
            return;
        }
        self.push_register(2);
        self.b.op(op::EXTEND_U).i64(32).op(op::SHL_64);
        self.push_register(0);
        self.b.op(op::EXTEND_U).op(op::OR_64).set(local::T64);
        let (over, rest, widen) = if signed { (op::DIV_S_64, op::REM_S_64, op::EXTEND_S) }
            else { (op::DIV_U_64, op::REM_U_64, op::EXTEND_U) };
        if signed {
            self.b.get(local::T1).i32(-1).op(op::EQ);
            self.b.get(local::T64).i64_parts(0, i32::MIN).op(op::EQ_64).op(op::AND);
            self.divide_fault();
        }
        self.b.get(local::T64).get(local::T1).op(widen).op(over).set(local::T64B);
        self.b.get(local::T64B);
        if signed {
            self.b.get(local::T64B).op(op::WRAP).op(op::EXTEND_S).op(op::NE_64);
        } else {
            self.b.i64_parts(-1, 0).op(op::GT_U_64);
        }
        self.divide_fault();
        self.b.get(local::T64).get(local::T1).op(widen).op(rest).op(op::WRAP);
        self.write_own(2, 4, false);
        self.b.get(local::T64B).op(op::WRAP);
        self.write_own(0, 4, false);
    }

    fn divide_narrow(&mut self, size: u8, signed: bool, over: u8, rest: u8) {
        let bits = size as i32 * 8;
        let extend = if size == 1 { op::EXTEND8_S } else { op::EXTEND16_S };
        if size == 1 {
            self.push_register(0);
            self.b.i32(0xffff).op(op::AND);
            if signed {
                self.b.op(op::EXTEND16_S);
            }
        } else {
            self.push_register(2);
            self.b.i32(16).op(op::SHL);
            self.push_register(0);
            self.b.i32(0xffff).op(op::AND).op(op::OR);
        }
        self.b.set(local::T2);
        if signed {
            self.b.get(local::T1).op(extend).set(local::T1);
            if size == 2 {
                self.b.get(local::T1).i32(-1).op(op::EQ);
                self.b.get(local::T2).i32(i32::MIN).op(op::EQ).op(op::AND);
                self.divide_fault();
            }
        }
        self.b.get(local::T2).get(local::T1).op(over).set(local::T0);
        self.b.get(local::T0);
        let most = (1 << bits) - 1;
        if signed {
            self.b.op(extend).get(local::T0).op(op::NE);
        } else {
            self.b.i32(most).op(op::GT_U);
        }
        self.divide_fault();
        self.b.get(local::T2).get(local::T1).op(rest).set(local::T2);
        self.b.get(local::T0).i32(most).op(op::AND).get(local::T2).i32(bits).op(op::SHL)
            .op(op::OR).set(local::T1);
        self.wide_result(size);
    }

    /// Whether the data register was made the accumulator's widening in this block, its sign or a
    /// zero, and neither it nor the accumulator whose sign it is has been written since.
    pub fn widened_before(&self, signed: bool, size: u8) -> bool {
        let code = self.region.code(&self.region.blocks[self.block_index]);
        for before in code[..self.at].iter().rev() {
            if if signed { before.op == CDQ && before.size == size } else { clears_data(before) } {
                return true;
            }
            if !leaves_alone(before, 2) || signed && !leaves_alone(before, 0) {
                return false;
            }
        }
        false
    }

    /// Puts a rotate's count in COUNT; false for a constant that turns nothing.
    pub fn rotation_count(&mut self, count: &Operand, size: u8) -> bool {
        if count.kind == IMM {
            let turns = count.value as i32 & count_mask(size);
            if turns != 0 {
                self.b.i32(turns).set(local::COUNT);
            }
            return turns != 0;
        }
        self.read_op(count);
        self.b.i32(count_mask(size)).op(op::AND).set(local::COUNT);
        true
    }

    fn push_turns(&mut self, size: u8) {
        self.b.get(local::COUNT);
        if size < 4 {
            self.b.i32(size as i32 * 8).op(op::REM_U);
        }
    }

    fn rotate(&mut self, one: &Ins, live: bool) {
        let (dst, size) = (&one.ops[0], one.size);
        let left = one.op == ROL;
        self.prepare(dst, PLAIN);
        if !self.rotation_count(&one.ops[1], size) {
            return self.unmoved(dst);
        }
        if live {
            self.materialise();
        }
        if size == 8 {
            return self.rotate_whole(dst, left, live);
        }
        let offset = self.begin_write(dst);
        self.read_op(dst);
        if size == 4 {
            self.push_turns(size);
            self.b.op(if left { op::ROTL } else { op::ROTR });
        } else {
            let (first, second) = if left { (op::SHL, op::SHR_U) } else { (op::SHR_U, op::SHL) };
            self.b.set(local::T2).get(local::T2);
            self.push_turns(size);
            self.b.op(first).get(local::T2).i32(size as i32 * 8);
            self.push_turns(size);
            self.b.op(op::SUB).op(second).op(op::OR);
            self.mask(size);
        }
        self.b.set(local::T1).get(local::T1);
        self.finish_write(dst, offset, false);
        if !live {
            return;
        }
        let sign = |e: &mut Self| {
            let bit = SIGN_BITS[flags::width_code(size) as usize];
            e.b.get(local::T1).i32(bit).op(op::AND).i32(0).op(op::NE);
        };
        self.b.get(local::COUNT).i32(0).op(op::NE);
        self.open_if(name::ANY, EMPTY);
        self.b.get(local::FLAGS).i32(!(CF | OF) as i32).op(op::AND).set(local::FLAGS);
        if left {
            self.b.get(local::T1).i32(1).op(op::AND);
            self.or_flag(CF);
            sign(self);
            self.b.get(local::T1).i32(1).op(op::AND).op(op::XOR);
        } else {
            sign(self);
            self.or_flag(CF);
            sign(self);
            self.b.get(local::T1).i32(1 << (size as i32 * 8 - 2)).op(op::AND).i32(0).op(op::NE)
                .op(op::XOR);
        }
        self.or_flag(OF);
        self.close();
    }

    fn shift_double(&mut self, one: &Ins, live: bool) {
        let (dst, src, count) = (&one.ops[0], &one.ops[1], &one.ops[2]);
        let size = one.size;
        let left = one.op == SHLD;
        let (first, second) = if left { (op::SHL, op::SHR_U) } else { (op::SHR_U, op::SHL) };
        self.prepare(dst, PLAIN);
        if !self.rotation_count(count, size) {
            return self.unmoved(dst);
        }
        let ops = ops_of(size);
        let dynamic = count.kind != IMM;
        if dynamic {
            if live {
                self.materialise();
            }
            self.b.get(local::COUNT).i32(0).op(op::NE);
            self.open_if(name::ANY, EMPTY);
        }
        let offset = self.begin_write(dst);
        if size == 8 {
            let (first, second) = if left { (ops.shl, ops.shr_u) } else { (ops.shr_u, ops.shl) };
            self.read_op(dst);
            self.b.set(LONG_WIDE).get(LONG_WIDE).get(local::COUNT).op(op::EXTEND_U).op(first);
            self.read_op(src);
            self.b.i64(64).get(local::COUNT).op(op::EXTEND_U).op(ops.sub).op(second).op(ops.or);
        } else if size == 4 {
            self.read_op(dst);
            self.b.set(local::T2).get(local::T2).get(local::COUNT).op(first);
            self.read_op(src);
            self.b.i32(32).get(local::COUNT).op(op::SUB).op(second).op(op::OR);
        } else {
            self.read_op(if left { dst } else { src });
            self.b.i32(16).op(op::SHL);
            self.read_op(if left { src } else { dst });
            self.b.op(op::OR).set(local::T2).get(local::T2).get(local::COUNT).op(first);
            if left {
                self.b.i32(16).op(op::SHR_U);
            }
            self.mask(size);
        }
        if live {
            self.record(flags::SHIFT, size);
        }
        self.finish_write(dst, offset, false);
        if live {
            self.b.get(local::FLAGS).i32(!(CF | OF) as i32).op(op::AND).set(local::FLAGS);
            self.b.get(if size == 8 { LONG_WIDE } else { local::T2 });
            if left && size == 8 {
                self.b.i64(64).get(local::COUNT).op(op::EXTEND_U).op(ops.sub);
            } else if left {
                self.b.i32(32).get(local::COUNT).op(op::SUB);
            } else {
                self.b.get(local::COUNT).i32(1).op(op::SUB);
                if size == 8 {
                    self.b.op(op::EXTEND_U);
                }
            }
            self.b.op(ops.shr_u);
            if size == 8 {
                self.b.op(op::WRAP);
            }
            self.b.i32(1).op(op::AND);
            self.or_flag(CF);
            if size == 8 {
                self.b.get(LONG_WIDE).i64(0).op(op::LT_S_64);
            } else {
                self.b.get(local::T2);
                if size == 2 && left {
                    self.b.i32(16).op(op::SHR_U);
                }
                self.b.i32(1 << (size as i32 * 8 - 1)).op(op::AND).i32(0).op(op::NE);
            }
            self.top_bit(local::RES, size);
            self.b.op(op::XOR);
            self.or_flag(OF);
        }
        if dynamic {
            if self.is_long() && size == 4 && dst.kind == REG {
                self.b.otherwise();
                self.unmoved(dst);
            }
            self.close();
            if live {
                self.pending = None;
            }
        }
    }

    /// The address of the bit a register names, anywhere from the operand's, signed; the register
    /// stays in `T2`.
    pub fn bit_address(&mut self, dst: &Operand, which: &Operand, size: u8) {
        self.emit_address(dst);
        self.read_op(which);
        if size == 2 {
            self.b.i32(16).op(op::SHL).i32(16).op(op::SHR_S);
        }
        self.b.tee(local::T2).i32(if size == 2 { 4 } else { 5 }).op(op::SHR_S)
            .i32(if size == 2 { 1 } else { 2 }).op(op::SHL).op(op::ADD).set(local::ADDR);
    }

    fn bit(&mut self, one: &Ins, live: bool) {
        let (dst, which, size) = (&one.ops[0], &one.ops[1], one.size);
        let bits = size as i32 * 8;
        if dst.kind == MEM && which.kind != IMM {
            self.bit_address(dst, which, size);
            self.check_access(size, false);
            self.b.get(local::T2).i32(bits - 1).op(op::AND).set(local::COUNT);
        } else {
            self.prepare(dst, PLAIN);
            self.read_op(which);
            self.b.i32(bits - 1).op(op::AND).set(local::COUNT);
        }
        self.read_op(dst);
        self.b.set(local::T1);
        if one.op == BT && live && self.fuse_bit() {
            self.b.get(local::T1).get(local::COUNT).op(op::SHR_U).i32(1).op(op::AND)
                .set(self.carry_bit as u32);
        } else if live {
            self.eager_write(CF);
            self.b.get(local::T1).get(local::COUNT).op(op::SHR_U).i32(1).op(op::AND);
            self.or_flag(CF);
        }
        if one.op == BT {
            return;
        }
        let offset = self.begin_write(dst);
        self.b.get(local::T1).i32(1).get(local::COUNT).op(op::SHL);
        match one.op {
            BTS => self.b.op(op::OR),
            BTR => self.b.i32(-1).op(op::XOR).op(op::AND),
            _ => self.b.op(op::XOR),
        };
        self.finish_write(dst, offset, false);
    }
}

/// Whether an instruction makes the data register zero, whole.
fn clears_data(one: &Ins) -> bool {
    let (dst, src) = (&one.ops[0], &one.ops[1]);
    one.n > 1 && dst.kind == REG && dst.reg == 2 && dst.size >= 4
        && (matches!(one.op, XOR | SUB) && src.kind == REG && src.reg == 2
            || one.op == MOV && dst.size == 4 && src.kind == IMM && src.value == 0)
}
