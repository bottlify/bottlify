/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! locked - instructions no other executor may come between, as the host's atomics; what no atomic
//! spans is made holding the process's lock word.

use crate::body::{op, Access, EMPTY, I32, I64, LOAD_I64, STORE_I64};
use crate::decode::{Ins, Operand, CF, IMM, MEM, ZF};
use crate::flags;
use crate::integer::{load_of, store_of};
use crate::memory::Options;
use crate::region::{local, name, Emitter, Refused};
use crate::long::HALF;
use crate::tables::*;

/// The atomic accesses, by the opcode of the 32-bit one.
pub mod atomic {
    pub const LOAD: u8 = 0x10;
    pub const STORE: u8 = 0x17;
    pub const ADD: u8 = 0x1e;
    pub const SUB: u8 = 0x25;
    pub const AND: u8 = 0x2c;
    pub const OR: u8 = 0x33;
    pub const XOR: u8 = 0x3a;
    pub const XCHG: u8 = 0x41;
    pub const CMPXCHG: u8 = 0x48;
}

/// Tested as a store's, and the address written: an atomic takes no displacement of its own.
const STORED: Options = Options { through: false, store: true };

pub type Push<'a> = &'a dyn Fn(&mut Emitter);

fn all_bits(size: u8) -> i32 {
    match size {
        1 => 0xff,
        2 => 0xffff,
        _ => -1,
    }
}

impl Emitter<'_> {
    /// An atomic access of guest memory, of so many bytes.
    pub fn atomic_guest(&mut self, kind: u8, size: u8) {
        if !self.cfg.flat {
            match kind {
                atomic::LOAD => self.framed(None, 0),
                atomic::CMPXCHG => self.framed_twice(size == 8),
                _ => self.framed(Some(I32), 0),
            }
        }
        let offset = self.cfg.ram_base;
        self.atomic_place(kind, size, offset);
    }

    /// An atomic access of so many bytes at the i32 address under its values.
    fn atomic(&mut self, kind: u8, size: u8, offset: u32) {
        let value = if size == 8 { I64 } else { I32 };
        self.b.widen((kind != atomic::LOAD).then_some(value), kind == atomic::CMPXCHG);
        self.atomic_place(kind, size, offset);
    }

    fn atomic_place(&mut self, kind: u8, size: u8, offset: u32) {
        let (width, align) = match size {
            1 => (2, 0),
            2 => (3, 1),
            4 => (0, 2),
            _ => (1, 3),
        };
        self.b.byte(0xfe).at_place(Access(kind + width, align), offset);
    }

    /// The indivisible swap at the address local: `old` takes what memory held, and memory what
    /// `next` pushes from it. `native` is the same as one atomic, where the host has it.
    fn swap(&mut self, size: u8, old: u32, next: Push, native: Option<Push>) {
        if size > 1 {
            self.b.get(local::ADDR).i32(size as i32 - 1).op(op::AND);
            self.open_guard(name::ANY);
            self.swap_unaligned(size, old, next);
            self.b.otherwise();
        }
        match native {
            Some(native) => native(self),
            None => {
                self.open_loop(name::ANY);
                self.b.get(local::ADDR);
                self.atomic_guest(atomic::LOAD, size);
                self.b.set(old).get(local::ADDR).get(old);
                next(self);
                self.atomic_guest(atomic::CMPXCHG, size);
                self.b.get(old).op(op::NE).br_if(0);
                self.close();
            }
        }
        if size > 1 {
            self.close();
        }
    }

    /// Inside one aligned quadword, a compare-exchange of that; across two, a plain read and
    /// write holding the lock word.
    fn swap_unaligned(&mut self, size: u8, old: u32, next: Push) {
        let bits = if size == 4 { 0xffff_ffff } else { all_bits(size) as i64 };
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
        self.b.op(op::SHR_U_64).op(op::WRAP).i32(all_bits(size)).op(op::AND).set(old);
        quadword(self);
        self.b.get(local::T64).get(local::T64).long(bits);
        shift(self);
        self.b.op(op::SHL_64).i64(-1).op(op::XOR_64).op(op::AND_64);
        next(self);
        self.b.op(op::EXTEND_U);
        if size < 4 {
            self.b.long(bits).op(op::AND_64);
        }
        shift(self);
        self.b.op(op::SHL_64).op(op::OR_64);
        self.atomic_guest(atomic::CMPXCHG, 8);
        self.b.get(local::T64).op(op::NE_64).br_if(0);
        self.close();
        self.b.otherwise();
        self.lock_held(&|e| {
            e.b.get(local::ADDR);
            e.load_guest(load_of(size), e.cfg.ram_base);
            e.b.set(old).get(local::ADDR);
            next(e);
            e.store_guest(store_of(size), e.cfg.ram_base);
        });
        self.close();
    }

    /// `body`'s plain accesses, indivisible against every other such: they leave no way out.
    pub fn lock_held(&mut self, body: Push) {
        if self.cfg.lock_word == 0 {
            body(self);
            return;
        }
        self.open_loop(name::ANY);
        let word = self.fixed_place(self.cfg.lock_word);
        self.b.i32(0).i32(1);
        self.atomic(atomic::CMPXCHG, 4, word);
        self.b.br_if(0);
        self.close();
        body(self);
        let word = self.fixed_place(self.cfg.lock_word);
        self.b.i32(0);
        self.atomic(atomic::STORE, 4, word);
    }

    pub fn address_locked(&mut self, operand: &Operand, size: u8) {
        self.prepare(operand, STORED);
        self.note_store(size);
    }

    /// Two registers as one quadword.
    fn push_pair(&mut self, high: i8, low: i8) {
        let (high, low, long) = (self.register(high), self.register(low), self.is_long());
        self.b.get(high);
        if !long {
            self.b.op(op::EXTEND_U);
        }
        self.b.i64(32).op(op::SHL_64).get(low);
        if long {
            self.b.long(HALF).op(op::AND_64);
        } else {
            self.b.op(op::EXTEND_U);
        }
        self.b.op(op::OR_64);
    }

    pub fn locked(&mut self, one: &Ins, live: bool) {
        let (dst, src, size) = (&one.ops[0], &one.ops[1], one.size);
        match one.op {
            CMPXCHG8B => self.locked_quadword(dst, live),
            CMPXCHG16B => self.exchange_two(one, live),
            _ if self.is_long() => self.locked_long(one, live),
            XCHG => {
                let (memory, register) = if dst.kind == MEM { (dst, src) } else { (src, dst) };
                self.address_locked(memory, size);
                self.read_op(register);
                self.b.set(local::T2);
                self.swap(size, local::T1, &|e| { e.b.get(local::T2); }, Some(&|e| {
                    e.b.get(local::ADDR).get(local::T2);
                    e.atomic_guest(atomic::XCHG, size);
                    e.b.set(local::T1);
                }));
                self.b.get(local::T1);
                self.finish_write(register, 0, false);
            }
            ADD | SUB | AND | OR | XOR | XADD | ADC | SBB => self.locked_pair(one, live),
            INC | DEC => {
                let value = if live { local::OP1 } else { local::T1 };
                if live && self.flags_after & CF != 0 {
                    self.carry_into_word();
                }
                let (plain, native, kind) = if one.op == INC {
                    (op::ADD, atomic::ADD, flags::INC)
                } else {
                    (op::SUB, atomic::SUB, flags::DEC)
                };
                self.address_locked(dst, size);
                self.swap_recorded(size, value, &|e| {
                    e.b.get(value).i32(1).op(plain);
                    e.mask(size);
                }, Some(&|e| {
                    e.b.get(local::ADDR).i32(1);
                    e.atomic_guest(native, size);
                    e.b.set(value);
                }), live.then_some(kind));
            }
            NEG => {
                self.address_locked(dst, size);
                self.swap_recorded(size, local::OP2, &|e| {
                    e.b.i32(0).get(local::OP2).op(op::SUB);
                    e.mask(size);
                }, None, live.then_some(flags::NEG));
            }
            NOT => {
                self.address_locked(dst, size);
                self.swap(size, local::T1, &|e| {
                    e.b.get(local::T1).i32(all_bits(size)).op(op::XOR);
                    e.mask(size);
                }, Some(&|e| {
                    e.b.get(local::ADDR).i32(all_bits(size));
                    e.atomic_guest(atomic::XOR, size);
                    e.b.set(local::T1);
                }));
            }
            BTS | BTR | BTC => self.locked_bit(one, live),
            CMPXCHG => {
                self.address_locked(dst, size);
                let eax = self.register(0);
                self.b.get(eax);
                self.mask(size);
                self.b.set(local::OP1);
                self.read_op(src);
                self.b.set(local::T2);
                // Memory keeps what it held unless it held the accumulator.
                self.swap(size, local::OP2, &|e| {
                    e.b.get(local::T2).get(local::OP2).get(local::OP2).get(local::OP1).op(op::EQ)
                        .op(op::SELECT);
                }, Some(&|e| {
                    e.b.get(local::ADDR).get(local::OP1).get(local::T2);
                    e.atomic_guest(atomic::CMPXCHG, size);
                    e.b.set(local::OP2);
                }));
                self.b.get(local::OP1).get(local::OP2).op(op::SUB);
                self.mask(size);
                self.record(flags::SUB, size);
                self.open_if(name::ANY, EMPTY);
                self.b.get(local::OP2);
                self.write_own(0, size, false);
                self.close();
            }
            _ => self.refuse(Refused::NoLowering),
        }
    }

    /// The swap, and the record of the flags it leaves, where they are read.
    fn swap_recorded(&mut self, size: u8, old: u32, next: Push, native: Option<Push>,
        kind: Option<u8>)
    {
        self.swap(size, old, next, native);
        if let Some(kind) = kind {
            next(self);
            self.record(kind, size);
            self.b.drop();
        }
    }

    fn locked_pair(&mut self, one: &Ins, live: bool) {
        let (dst, src, size) = (&one.ops[0], &one.ops[1], one.size);
        let (plain, native, kind) = match one.op {
            ADD | XADD => (op::ADD, atomic::ADD, flags::ADD),
            SUB => (op::SUB, atomic::SUB, flags::SUB),
            AND => (op::AND, atomic::AND, flags::LOGIC),
            OR => (op::OR, atomic::OR, flags::LOGIC),
            XOR => (op::XOR, atomic::XOR, flags::LOGIC),
            ADC => (op::ADD, 0, flags::ADC),
            _ => (op::SUB, 0, flags::SBB),
        };
        let carried = native == 0;
        if carried {
            self.push_flag(CF);
            self.b.set(local::CIN);
        }
        self.address_locked(dst, size);
        self.read_op(src);
        self.b.set(local::OP2);
        let next: Push = &|e| {
            e.b.get(local::OP1).get(local::OP2).op(plain);
            if carried {
                e.b.get(local::CIN).op(plain);
            }
            e.mask(size);
        };
        let at_once: Push = &|e| {
            e.b.get(local::ADDR).get(local::OP2);
            e.atomic_guest(native, size);
            e.b.set(local::OP1);
        };
        self.swap(size, local::OP1, next, if carried { None } else { Some(at_once) });
        if one.op == XADD {
            self.b.get(local::OP1);
            self.finish_write(src, 0, false);
        }
        if live {
            next(self);
            self.record(kind, size);
            self.b.drop();
        }
    }

    fn locked_bit(&mut self, one: &Ins, live: bool) {
        let (dst, which, size) = (&one.ops[0], &one.ops[1], one.size);
        if which.kind != IMM {
            self.bit_address(dst, which, size);
            self.check_access(size, true);
            self.note_store(size);
            self.b.get(local::T2);
        } else {
            self.address_locked(dst, size);
            self.read_op(which);
        }
        self.b.i32(size as i32 * 8 - 1).op(op::AND).set(local::COUNT);
        let (plain, native) = match one.op {
            BTS => (op::OR, atomic::OR),
            BTR => (op::AND, atomic::AND),
            _ => (op::XOR, atomic::XOR),
        };
        let clears = one.op == BTR;
        self.swap(size, local::T1, &|e| {
            e.b.get(local::T1);
            bit_of(e, clears);
            e.b.op(plain);
            e.mask(size);
        }, Some(&|e| {
            e.b.get(local::ADDR);
            bit_of(e, clears);
            e.atomic_guest(native, size);
            e.b.set(local::T1);
        }));
        if live {
            self.eager_write(CF);
            self.b.get(local::T1).get(local::COUNT).op(op::SHR_U).i32(1).op(op::AND);
            self.or_flag(CF);
        }
    }

    /// `cmpxchg8b`: edx:eax is what memory should hold, ecx:ebx what it is given.
    fn locked_quadword(&mut self, dst: &Operand, live: bool) {
        self.address_locked(dst, 8);
        self.push_pair(2, 0);
        self.b.set(local::T64B).get(local::ADDR).i32(7).op(op::AND);
        self.open_guard(name::ANY);
        self.lock_held(&|e| {
            e.b.get(local::ADDR);
            e.load_guest(LOAD_I64, e.cfg.ram_base);
            e.b.set(local::T64).get(local::T64).get(local::T64B).op(op::EQ_64);
            e.open_if(name::ANY, EMPTY);
            e.b.get(local::ADDR);
            e.push_pair(1, 3);
            e.store_guest(STORE_I64, e.cfg.ram_base);
            e.close();
        });
        self.b.otherwise().get(local::ADDR).get(local::T64B);
        self.push_pair(1, 3);
        self.atomic_guest(atomic::CMPXCHG, 8);
        self.b.set(local::T64);
        self.close();
        if live {
            self.eager_write(ZF);
        }
        self.b.get(local::T64).get(local::T64B).op(op::EQ_64);
        self.open_if(name::ANY, EMPTY);
        if live {
            self.b.get(local::FLAGS).i32(ZF as i32).op(op::OR).set(local::FLAGS);
        }
        self.b.otherwise();
        let (eax, edx) = (self.register(0), self.register(2));
        if self.is_long() {
            self.b.get(local::T64).long(HALF).op(op::AND_64).set(eax);
            self.b.get(local::T64).i64(32).op(op::SHR_U_64).set(edx);
        } else {
            self.b.get(local::T64).op(op::WRAP).set(eax);
            self.b.get(local::T64).i64(32).op(op::SHR_U_64).op(op::WRAP).set(edx);
        }
        self.close();
    }
}

/// Pushes the mask of the bit the count local names, or of all the others.
fn bit_of(e: &mut Emitter, others: bool) {
    e.b.i32(1).get(local::COUNT).op(op::SHL);
    if others {
        e.b.i32(-1).op(op::XOR);
    }
}
