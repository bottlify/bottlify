/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! locked_long - long mode's locked instructions (`emitLockedLong` of `emit/locked.js`): as those
//! of `locked.rs`, every value a quadword, as the record's are, and narrowed where a register or
//! the memory takes it. Sixteen bytes no atomic spans are exchanged here too.

use crate::body::{op, EMPTY, LOAD_I64, STORE_I64};
use crate::decode::{Ins, Operand, CF, IMM, MEM, NONE, REG, ZF};
use crate::flags;
use crate::integer::{load_of, ops_of, store_of};
use crate::locked::{atomic, Push};
use crate::memory::PLAIN;
use crate::region::{exit, local, name, Emitter, Refused};
use crate::simd::PROTECTION;
use crate::tables::*;
use crate::width::LONG_WIDE;
use crate::Why;

/// Scratch no operand's address or value is made in.
const OLD: u32 = LONG_WIDE;
const NEW: u32 = LONG_WIDE + 1;

/// Every bit of an operand of `size` bytes.
fn wide_bits(size: u8) -> i64 {
    if size == 8 { -1 } else { (1 << (size * 8)) - 1 }
}

impl Emitter<'_> {
    /// The quadword on the stack as the access's own type, and back.
    fn to_access(&mut self, size: u8) {
        if size < 8 {
            self.b.op(op::WRAP);
        }
    }

    fn from_access(&mut self, size: u8) {
        if size < 8 {
            self.b.op(op::EXTEND_U);
        }
    }

    /// Keeps the quadword on the stack within the operand's bits.
    fn within_bits(&mut self, size: u8) {
        if size < 8 {
            self.b.long(wide_bits(size)).op(op::AND_64);
        }
    }

    /// The indivisible swap at the address local: `old` takes what memory held, and memory what
    /// `next` pushes from it, both quadwords within the operand's bits.
    fn swap_long(&mut self, size: u8, old: u32, next: Push) {
        if size == 1 {
            return self.swap_aligned(size, old, next);
        }
        self.b.get(local::ADDR).i32(size as i32 - 1).op(op::AND);
        self.open_guard(name::ANY);
        if size == 8 {
            self.swap_plain(size, old, next);
        } else {
            self.swap_within(size, old, next);
        }
        self.b.otherwise();
        self.swap_aligned(size, old, next);
        self.close();
    }

    fn swap_aligned(&mut self, size: u8, old: u32, next: Push) {
        self.open_loop(name::ANY);
        self.b.get(local::ADDR);
        self.atomic_guest(atomic::LOAD, size);
        self.from_access(size);
        self.b.set(old).get(local::ADDR).get(old);
        self.to_access(size);
        next(self);
        self.to_access(size);
        self.atomic_guest(atomic::CMPXCHG, size);
        self.from_access(size);
        self.b.get(old).op(op::NE_64).br_if(0);
        self.close();
    }

    /// Across two quadwords, holding the lock word.
    fn swap_plain(&mut self, size: u8, old: u32, next: Push) {
        self.lock_held(&|e| {
            e.b.get(local::ADDR);
            e.load_guest(load_of(size), e.cfg.ram_base);
            e.from_access(size);
            e.b.set(old).get(local::ADDR);
            next(e);
            e.to_access(size);
            e.store_guest(store_of(size), e.cfg.ram_base);
        });
    }

    /// Off its own boundary: a compare-exchange of the aligned quadword that holds it whole.
    fn swap_within(&mut self, size: u8, old: u32, next: Push) {
        let bits = wide_bits(size);
        let shift = |e: &mut Self| {
            e.b.get(local::ADDR).i32(7).op(op::AND).i32(3).op(op::SHL).op(op::EXTEND_U);
        };
        let quadword = |e: &mut Self| {
            e.b.get(local::ADDR).i32(-8).op(op::AND);
        };
        self.b.get(local::ADDR).i32(7).op(op::AND).i32(8 - size as i32).op(op::LE_U);
        self.open_if(name::ANY, EMPTY);
        self.open_loop(name::ANY);
        quadword(self);
        self.atomic_guest(atomic::LOAD, 8);
        self.b.set(local::T64).get(local::T64);
        shift(self);
        self.b.op(op::SHR_U_64).long(bits).op(op::AND_64).set(old);
        quadword(self);
        self.b.get(local::T64).get(local::T64).long(bits);
        shift(self);
        self.b.op(op::SHL_64).i64(-1).op(op::XOR_64).op(op::AND_64);
        next(self);
        shift(self);
        self.b.op(op::SHL_64).op(op::OR_64);
        self.atomic_guest(atomic::CMPXCHG, 8);
        self.b.get(local::T64).op(op::NE_64).br_if(0);
        self.close();
        self.b.otherwise();
        self.swap_plain(size, old, next);
        self.close();
    }

    /// Pushes an operand as a quadword within its bits.
    fn read_wide(&mut self, operand: &Operand, size: u8) {
        self.read_op(operand);
        if size < 8 {
            self.mask(size);
            self.b.op(op::EXTEND_U);
        }
    }

    /// Pushes a quadword's local as the instruction's own type.
    fn push_typed(&mut self, from: u32, size: u8) {
        self.b.get(from);
        self.to_access(size);
    }

    /// The swap, and the record of the flags it leaves, where they are read.
    fn swap_long_recorded(&mut self, size: u8, old: u32, next: Push, kind: Option<u8>) {
        self.swap_long(size, old, next);
        self.record_wide(size, next, kind);
    }

    fn record_wide(&mut self, size: u8, next: Push, kind: Option<u8>) {
        if let Some(kind) = kind {
            next(self);
            self.to_access(size);
            self.record(kind, size);
            self.b.drop();
        }
    }

    pub fn locked_long(&mut self, one: &Ins, live: bool) {
        use local::{CIN, OP1, OP2};
        let (dst, src, size) = (&one.ops[0], &one.ops[1], one.size);
        match one.op {
            XCHG => {
                let (memory, register) = if dst.kind == MEM { (dst, src) } else { (src, dst) };
                self.address_locked(memory, size);
                self.read_wide(register, size);
                self.b.set(NEW);
                self.swap_long(size, OLD, &|e| { e.b.get(NEW); });
                self.push_typed(OLD, size);
                self.finish_write(register, 0, true);
            }
            ADD | SUB | AND | OR | XOR | XADD | ADC | SBB => {
                let (opcode, kind) = match one.op {
                    ADD | XADD => (op::ADD_64, flags::ADD),
                    SUB => (op::SUB_64, flags::SUB),
                    AND => (op::AND_64, flags::LOGIC),
                    OR => (op::OR_64, flags::LOGIC),
                    XOR => (op::XOR_64, flags::LOGIC),
                    ADC => (op::ADD_64, flags::ADC),
                    _ => (op::SUB_64, flags::SBB),
                };
                let carried = matches!(one.op, ADC | SBB);
                if carried {
                    self.push_flag(CF);
                    self.b.set(CIN);
                }
                self.address_locked(dst, size);
                self.read_wide(src, size);
                self.b.set(OP2);
                let next: Push = &|e| {
                    e.b.get(OP1).get(OP2).op(opcode);
                    if carried {
                        e.b.get(CIN).op(op::EXTEND_U).op(opcode);
                    }
                    e.within_bits(size);
                };
                self.swap_long(size, OP1, next);
                if one.op == XADD {
                    self.push_typed(OP1, size);
                    self.finish_write(src, 0, false);
                }
                self.record_wide(size, next, live.then_some(kind));
            }
            INC | DEC => {
                let value = if live { OP1 } else { OLD };
                if live && self.flags_after & CF != 0 {
                    self.carry_into_word();
                }
                let (opcode, kind) = if one.op == INC { (op::ADD_64, flags::INC) }
                    else { (op::SUB_64, flags::DEC) };
                self.address_locked(dst, size);
                self.swap_long_recorded(size, value, &|e| {
                    e.b.get(value).i64(1).op(opcode);
                    e.within_bits(size);
                }, live.then_some(kind));
            }
            NEG => {
                self.address_locked(dst, size);
                self.swap_long_recorded(size, OP2, &|e| {
                    e.b.i64(0).get(OP2).op(op::SUB_64);
                    e.within_bits(size);
                }, live.then_some(flags::NEG));
            }
            NOT => {
                self.address_locked(dst, size);
                self.swap_long(size, OLD, &|e| {
                    e.b.get(OLD).long(wide_bits(size)).op(op::XOR_64);
                });
            }
            BTS | BTR | BTC => self.locked_bit_long(one, live),
            CMPXCHG => {
                self.address_locked(dst, size);
                self.read_wide(&Operand { kind: REG, reg: 0, size, ..NONE }, size);
                self.b.set(OP1);
                self.read_wide(src, size);
                self.b.set(OLD);
                // Memory keeps what it held unless it held the accumulator.
                self.swap_long(size, OP2, &|e| {
                    e.b.get(OLD).get(OP2).get(OP2).get(OP1).op(op::EQ_64).op(op::SELECT);
                });
                self.push_typed(OP1, size);
                self.push_typed(OP2, size);
                self.b.op(ops_of(size).sub);
                self.mask(size);
                self.record(flags::SUB, size);
                if size == 8 {
                    self.b.i64(0).op(op::NE_64);
                }
                self.open_if(name::ANY, EMPTY);
                self.push_typed(OP2, size);
                self.write_own(0, size, true);
                self.close();
            }
            _ => self.refuse(Refused::NoLowering),
        }
    }

    fn locked_bit_long(&mut self, one: &Ins, live: bool) {
        let (dst, which, size) = (&one.ops[0], &one.ops[1], one.size);
        if which.kind != IMM {
            // The place of a bit a register names is made with the accesses' own code.
            return self.nope(Why::LongMemory, one.eip);
        }
        self.address_locked(dst, size);
        self.read_op(which);
        self.b.i32(size as i32 * 8 - 1).op(op::AND).set(local::COUNT);
        self.swap_long(size, OLD, &|e| {
            e.b.get(OLD).i64(1).get(local::COUNT).op(op::EXTEND_U).op(op::SHL_64);
            match one.op {
                BTR => e.b.i64(-1).op(op::XOR_64).op(op::AND_64),
                BTS => e.b.op(op::OR_64),
                _ => e.b.op(op::XOR_64),
            };
        });
        if live {
            self.eager_write(CF);
            self.b.get(OLD).get(local::COUNT).op(op::EXTEND_U).op(op::SHR_U_64).op(op::WRAP)
                .i32(1).op(op::AND);
            self.or_flag(CF);
        }
    }

    /// `cmpxchg16b`: rdx:rax is what sixteen bytes should hold, rcx:rbx what they are given.
    pub fn exchange_two(&mut self, one: &Ins, live: bool) {
        self.prepare(&one.ops[0], PLAIN);
        self.b.get(local::ADDR).i32(15).op(op::AND);
        self.open_guard(name::ANY);
        self.exit_before(exit::FAULT, PROTECTION);
        self.close();
        if live {
            self.eager_write(ZF);
        }
        let swap: Push = &|e| {
            let ram = e.cfg.ram_base;
            for (into, offset) in [(OLD, ram), (NEW, ram + 8)] {
                e.b.get(local::ADDR);
                e.load_guest(LOAD_I64, offset);
                e.b.set(into);
            }
            for (held, reg) in [(OLD, 0), (NEW, 2)] {
                let wanted = e.register(reg);
                e.b.get(held).get(wanted).op(op::EQ_64);
            }
            e.b.op(op::AND);
            e.open_if(name::ANY, EMPTY);
            e.note_store(16);
            for (reg, offset) in [(3, ram), (1, ram + 8)] {
                let given = e.register(reg);
                e.b.get(local::ADDR).get(given);
                e.store_guest(STORE_I64, offset);
            }
            if live {
                e.b.get(local::FLAGS).i32(ZF as i32).op(op::OR).set(local::FLAGS);
            }
            e.b.otherwise();
            for (held, reg) in [(OLD, 0), (NEW, 2)] {
                let into = e.register(reg);
                e.b.get(held).set(into);
            }
            e.close();
        };
        if self.cfg.atomic && one.lock {
            self.lock_held(swap);
        } else {
            swap(self);
        }
    }
}
