/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! rare - the integer instructions a compiler writes seldom or never: the flags moved whole, all
//! registers at once, a rotate through the carry, decimal digits, the processor's own tables and
//! name, and those that go to the host or do nothing here.

use crate::body::{op, EMPTY, LOAD_16U, LOAD_8U, STORE, STORE_16};
use crate::decode::{Ins, Operand, AF, ARITH_FLAGS, CF, IMM, MEM, NONE, OF, REG, ZF};
use crate::flags;
use crate::integer::load_of;
use crate::memory::{PLAIN, STORE_ONLY, THROUGH};
use crate::region::{exit, local, name, Emitter, Refused, FS_BASE, RARE as STEPPED};
use crate::tables::*;

/// The flags `lahf` and `sahf` move, less the bit that is always one.
const LOW_FLAGS: u32 = 0xd5;
const TF: i32 = 1 << 8;

/// What a store of a word the processor keeps answers.
fn system_word(op: u16) -> u32 {
    match op {
        SLDT => system::LDT,
        STR => system::TR,
        _ => system::CR0 & 0xffff,
    }
}

fn immediate(value: u32) -> Operand {
    Operand { kind: IMM, value, ..NONE }
}

impl Emitter<'_> {
    pub fn rare(&mut self, one: &Ins, live: bool) {
        let (dst, src) = (&one.ops[0], &one.ops[1]);
        let size = one.size;
        match one.op {
            // `bound` tests nothing here: what runs data comes to it and must go on.
            JECXZ | BOUND | PREFETCH | PREFETCHW | PREFETCHNTA | PREFETCHT0 | PREFETCHT1
                | PREFETCHT2 | LFENCE | MFENCE | SFENCE | CLFLUSH => {}
            LOOP | LOOPE | LOOPNE => {
                self.push_register(1);
                self.b.i32(1).op(op::SUB);
                if one.near {
                    self.b.i32(0xffff).op(op::AND);
                }
                self.write_own(1, if one.near { 2 } else { 4 }, false);
            }
            INT | INT3 | INTO => {
                // Left before it: the interpreter raises it as the fault the host delivers.
                self.exit_before(exit::UNTRANSLATED, 0);
                self.dead = true;
            }
            UD1 | UD2 => {
                self.exit_before(exit::FAULT, 6);
                self.dead = true;
            }
            XLAT => self.translate_byte(dst),
            CPUID => self.name_processor(),
            SGDT | SIDT => {
                let [limit, base] = if one.op == SGDT { system::GDT } else { system::IDT };
                let ram = self.cfg.ram_base;
                self.prepare(dst, PLAIN);
                self.note_store(6);
                self.b.get(local::ADDR).i32(limit as i32);
                self.store_guest(STORE_16, ram);
                self.b.get(local::ADDR).i32(base as i32);
                self.store_guest(STORE, ram + 2);
            }
            SLDT | STR | SMSW => {
                self.prepare(dst, THROUGH);
                self.write_op(dst, &immediate(system_word(one.op)), false);
            }
            RCL | RCR => self.rotate_carry(one, live),
            POPCNT => {
                self.prepare(src, THROUGH);
                self.read_op(src);
                self.b.op(op::POPCNT).set(local::T1).get(local::T1);
                self.write_own(dst.reg, size, false);
                if live {
                    self.eager_write(ARITH_FLAGS);
                    self.b.get(local::T1).op(op::EQZ);
                    self.or_flag(ZF);
                }
            }
            CRC32 => self.checksum(dst, src),
            MOVNTI => {
                self.prepare(dst, THROUGH);
                self.write_op(dst, src, false);
            }
            MOVBE => self.move_reversed(one),
            ARPL => {
                self.prepare(dst, THROUGH);
                self.read_op(dst);
                self.b.set(local::T1);
                self.read_op(src);
                self.b.i32(3).op(op::AND).set(local::T2);
                self.eager_write(ZF);
                self.b.get(local::T1).i32(3).op(op::AND).get(local::T2).op(op::LT_U);
                self.open_if(name::ANY, EMPTY);
                let offset = self.begin_write(dst);
                self.b.get(local::T1).i32(!3).op(op::AND).get(local::T2).op(op::OR);
                self.finish_write(dst, offset, false);
                self.b.get(local::FLAGS).i32(ZF as i32).op(op::OR).set(local::FLAGS);
                self.close();
            }
            SALC => {
                self.push_flag(CF);
                self.b.set(local::T1).i32(0).get(local::T1).op(op::SUB).i32(0xff).op(op::AND);
                self.write_own(0, 1, false);
            }
            DAA | DAS | AAA | AAS | AAM | AAD => self.decimal(one),
            PUSHAD => {
                // The whole span is tested first: a fault leaves nothing pushed.
                self.push_register(4);
                self.b.set(local::T1);
                self.push_register(4);
                self.b.i32(8 * size as i32).op(op::SUB).set(local::ADDR);
                self.check_access(8 * size, false);
                for r in 0..8 {
                    if r == 4 {
                        self.b.get(local::T1);
                    } else {
                        self.push_register(r);
                    }
                    self.push(size);
                }
            }
            POPAD => self.pop_all(size),
            ENTER if src.value != 0 => self.refuse(Refused::NoLowering),
            ENTER => {
                let width = if one.narrow { 2 } else { 4 };
                self.push_register(5);
                self.push(width);
                self.push_register(4);
                self.write_own(5, width, false);
                self.push_register(4);
                let esp = self.register(4);
                self.b.i32(dst.value as i32).op(op::SUB).set(esp);
            }
            _ => self.move_flags(one, live),
        }
    }

    /// The instructions that move flags alone: nothing where none of theirs is read.
    fn move_flags(&mut self, one: &Ins, live: bool) {
        match one.op {
            PUSHF => {
                self.materialise();
                self.b.get(local::FLAGS).i32(2).op(op::OR);
                self.push(one.size);
            }
            POPF => self.pop_flags(one.size),
            LAHF => {
                self.materialise();
                self.b.get(local::FLAGS).i32(LOW_FLAGS as i32).op(op::AND).i32(2).op(op::OR);
                self.write_reg(&Operand { kind: REG, size: 1, high: true, ..NONE }, false);
            }
            SAHF | CLC | STC | CMC if !live => {}
            SAHF => {
                self.eager_write(LOW_FLAGS);
                self.push_register(0);
                self.b.i32(8).op(op::SHR_U).i32(LOW_FLAGS as i32).op(op::AND).get(local::FLAGS)
                    .op(op::OR).set(local::FLAGS);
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
            _ => self.refuse(Refused::NoLowering),
        }
    }

    fn pop_flags(&mut self, size: u8) {
        let ram = self.cfg.ram_base;
        let writable = (USER_FLAGS & if size == 2 { 0xffff } else { u32::MAX }) as i32;
        self.materialise();
        self.stack_access(size);
        // Code is run a step at a time under the trap flag: the interpreter's.
        self.b.get(local::ADDR);
        self.load_guest(LOAD_16U, ram);
        self.b.i32(TF).op(op::AND);
        self.open_guard(name::ANY);
        self.exit_before(exit::UNTRANSLATED, STEPPED);
        self.close();
        self.b.get(local::ADDR);
        self.load_guest(load_of(size), ram);
        self.b.i32(writable).op(op::AND).get(local::FLAGS).i32(!writable).op(op::AND).op(op::OR)
            .i32(2).op(op::OR).set(local::FLAGS);
        self.add_stack(size as i32);
    }

    fn pop_all(&mut self, size: u8) {
        self.stack_access(8 * size);
        for r in (0..8).rev() {
            self.push_register(4);
            self.load_guest(load_of(size), self.cfg.ram_base);
            if r == 4 {
                self.b.drop();
            } else if size == 2 {
                self.write_own(r, 2, false);
            } else {
                let whole = self.register(r);
                self.b.set(whole);
            }
            self.add_stack(size as i32);
        }
    }

    fn translate_byte(&mut self, from: &Operand) {
        self.push_register(3);
        self.push_register(0);
        self.b.i32(0xff).op(op::AND).op(op::ADD);
        if from.fs() {
            self.at_state(FS_BASE).op(op::ADD);
        }
        self.b.set(local::ADDR);
        self.check_access(1, false);
        self.push_register(0);
        self.b.i32(!0xff).op(op::AND).get(local::ADDR);
        self.load_guest(LOAD_8U, self.cfg.ram_base);
        let whole = self.register(0);
        self.b.op(op::OR).set(whole);
    }

    /// `cpuid`: the leaves with an answer as constants, of the processors the code is made for;
    /// the one word that tells them apart is read where all of them run it.
    fn name_processor(&mut self) {
        const LOGICAL: u32 = 1 << 28;
        let (processors, own) = (self.cfg.processors, self.cfg.processor);
        let apic = self.cfg.apic;
        if apic == u32::MAX {
            self.refuse(Refused::NoLowering);
            return;
        }
        self.push_register(0);
        self.b.set(local::T1);
        self.push_register(1);
        self.b.set(local::T2);
        for r in 0..4 {
            let whole = self.register(r);
            self.b.i32(0).set(whole);
        }
        for &[leaf, part, mut eax, mut ebx, ecx, mut edx] in system::LEAVES.iter() {
            if processors > 1 && leaf == 1 {
                ebx = ebx & 0xffff | processors << 16 | own << 24;
                edx |= LOGICAL;
            } else if processors > 1 && leaf == 4 {
                eax = eax & 0x03ffffff | (processors - 1) << 26;
            }
            self.b.get(local::T1).i32(leaf as i32).op(op::EQ);
            if part != u32::MAX {
                self.b.get(local::T2).i32(part as i32).op(op::EQ).op(op::AND);
            }
            self.open_if(name::ANY, EMPTY);
            for (r, value) in [(0, eax), (1, ecx), (2, edx)] {
                let whole = self.register(r);
                self.b.i32(value as i32).set(whole);
            }
            if apic != 0 && leaf == 1 {
                self.b.i32((ebx & 0x00ffffff) as i32);
                self.at_state(apic).op(op::OR);
            } else {
                self.b.i32(ebx as i32);
            }
            let whole = self.register(3);
            self.b.set(whole);
            self.close();
        }
    }

    /// CRC-32C of the source's bytes, low first, over the destination, a bit at a time.
    fn checksum(&mut self, dst: &Operand, src: &Operand) {
        const POLYNOMIAL: u32 = 0x82f63b78;
        use local::{T1, T2};
        self.prepare(src, THROUGH);
        self.read_op(src);
        self.b.set(T2);
        self.push_register(dst.reg);
        self.b.set(T1);
        for byte in 0..src.size as i32 {
            self.b.get(T1).get(T2);
            if byte > 0 {
                self.b.i32(8 * byte).op(op::SHR_U);
            }
            self.b.i32(0xff).op(op::AND).op(op::XOR).set(T1);
            for _ in 0..8 {
                self.b.get(T1).i32(1).op(op::SHR_U).i32(0).get(T1).i32(1).op(op::AND).op(op::SUB)
                    .i32(POLYNOMIAL as i32).op(op::AND).op(op::XOR).set(T1);
            }
        }
        self.b.get(T1);
        self.write_own(dst.reg, 4, false);
    }

    /// `movbe`: a load or a store with its bytes the other way round.
    fn move_reversed(&mut self, one: &Ins) {
        use local::T1;
        let (dst, src) = (&one.ops[0], &one.ops[1]);
        self.prepare(src, PLAIN);
        if dst.kind == MEM {
            self.prepare(dst, STORE_ONLY);
        }
        let offset = self.begin_write(dst);
        self.read_op(src);
        self.b.set(T1);
        if one.size == 2 {
            self.b.get(T1).i32(8).op(op::SHR_U).i32(0xff).op(op::AND)
                .get(T1).i32(8).op(op::SHL).i32(0xff00).op(op::AND).op(op::OR);
        } else {
            self.b.get(T1).i32(24).op(op::SHR_U)
                .get(T1).i32(8).op(op::SHR_U).i32(0xff00).op(op::AND).op(op::OR)
                .get(T1).i32(8).op(op::SHL).i32(0xff0000).op(op::AND).op(op::OR)
                .get(T1).i32(24).op(op::SHL).op(op::OR);
        }
        self.finish_write(dst, offset, false);
    }

    /// `rcl` and `rcr`: a rotation of the value with the carry above it, in an i64.
    fn rotate_carry(&mut self, one: &Ins, live: bool) {
        const MASK_64: u8 = 0x83;
        const SUB_64: u8 = 0x7d;
        use local::{COUNT, FLAGS, T1, T2, T64, T64B};
        let (dst, size) = (&one.ops[0], one.size);
        let bits = size as i32 * 8;
        let left = one.op == RCL;
        self.prepare(dst, PLAIN);
        if !self.rotation_count(&one.ops[1]) {
            return;
        }
        self.push_flag(CF);
        self.b.set(T2);
        if live {
            self.materialise();
        }
        self.b.get(COUNT).i32(bits + 1).op(op::REM_U).op(op::EXTEND_U).set(T64B);
        let offset = self.begin_write(dst);
        self.read_op(dst);
        self.b.op(op::EXTEND_U).get(T2).op(op::EXTEND_U).i64(bits).op(op::SHL_64).op(op::OR_64)
            .set(T64);
        if !left {
            // Its OF is of the value before: the top bit and the carry that comes in.
            self.b.get(T64).op(op::WRAP).i32(1 << (bits - 1)).op(op::AND).i32(0).op(op::NE)
                .get(T2).op(op::XOR).set(T2);
        }
        let (first, second) = if left { (op::SHL_64, op::SHR_U_64) }
            else { (op::SHR_U_64, op::SHL_64) };
        self.b.get(T64).get(T64B).op(first);
        self.b.get(T64).i64(bits + 1).get(T64B).op(SUB_64).op(second);
        self.b.op(op::OR_64).long((1i64 << (bits + 1)) - 1).op(MASK_64).set(T64);
        self.b.get(T64).op(op::WRAP);
        self.mask(size);
        self.b.set(T1).get(T1);
        self.finish_write(dst, offset, false);
        if !live {
            return;
        }
        let carry = |e: &mut Self| {
            e.b.get(T64).i64(bits).op(op::SHR_U_64).op(op::WRAP).i32(1).op(op::AND);
        };
        self.b.get(COUNT).i32(0).op(op::NE);
        self.open_if(name::ANY, EMPTY);
        self.b.get(FLAGS).i32(!(CF | OF) as i32).op(op::AND).set(FLAGS);
        carry(self);
        self.or_flag(CF);
        if left {
            self.b.get(T1).i32(1 << (bits - 1)).op(op::AND).i32(0).op(op::NE);
            carry(self);
            self.b.op(op::XOR);
        } else {
            self.b.get(T2);
        }
        self.or_flag(OF);
        self.close();
    }

    // --- Decimal digits.

    fn push_al(&mut self) {
        self.push_register(0);
        self.b.i32(0xff).op(op::AND);
    }

    /// Writes t1 into AL, or into AX.
    fn set_low(&mut self, bits: i32) {
        let whole = self.register(0);
        self.b.get(whole).i32(!bits).op(op::AND).get(local::T1).i32(bits).op(op::AND).op(op::OR)
            .set(whole);
    }

    fn raise(&mut self, flags: u32) {
        self.b.get(local::FLAGS).i32(flags as i32).op(op::OR).set(local::FLAGS);
    }

    fn decimal(&mut self, one: &Ins) {
        use local::{FLAGS, OP1, OP2, T1, T2};
        if matches!(one.op, AAM | AAD) {
            self.by_base(one);
            return;
        }
        // The carry in decides the high digit; t2 has the low one's.
        self.push_flag(CF);
        self.b.tee(T2).set(local::CIN);
        self.push_flag(AF);
        self.b.set(OP1);
        self.eager_write(ARITH_FLAGS);
        if matches!(one.op, DAA | DAS) {
            self.adjust_packed(one.op == DAA);
        } else {
            let by = if one.op == AAA { 0x106 } else { -0x106 };
            self.push_register(0);
            self.b.i32(0xffff).op(op::AND).set(T1);
            self.push_al();
            self.b.i32(0xf).op(op::AND).i32(9).op(op::GT_U).get(OP1).op(op::OR);
            self.open_if(name::ANY, EMPTY);
            self.b.get(T1).i32(by).op(op::ADD).i32(0xffff).op(op::AND).set(T1);
            self.raise(AF | CF);
            self.close();
            self.b.get(T1).i32(0xff0f).op(op::AND).set(T1);
            self.set_low(0xffff);
        }
        // The flags of AL, with the carries kept.
        self.b.get(FLAGS).i32((CF | AF) as i32).op(op::AND).set(OP2);
        self.record_al();
        self.materialise();
        self.b.get(FLAGS).get(OP2).op(op::OR).set(FLAGS);
    }

    fn record_al(&mut self) {
        self.b.get(local::T1).i32(0xff).op(op::AND);
        self.record(flags::LOGIC, 1);
        self.b.drop();
    }

    /// `daa` and `das`.
    fn adjust_packed(&mut self, add: bool) {
        use local::{CIN, FLAGS, OP1, OP2, T1, T2};
        let sign = if add { 1 } else { -1 };
        self.push_al();
        self.b.set(OP2).get(OP2).set(T1);
        self.b.get(OP2).i32(0xf).op(op::AND).i32(9).op(op::GT_U).get(OP1).op(op::OR);
        self.open_if(name::ANY, EMPTY);
        self.b.get(T1).i32(6 * sign).op(op::ADD).set(T1);
        self.b.get(T2);
        if add {
            self.b.get(T1).i32(0xff).op(op::GT_U);
        } else {
            self.b.get(OP2).i32(6).op(op::LT_U);
        }
        self.b.op(op::OR).set(T2);
        self.raise(AF);
        self.close();
        if !add {
            self.b.get(FLAGS).get(T2).i32(CF as i32).op(op::MUL).op(op::OR).set(FLAGS);
        }
        self.b.get(OP2).i32(0x99).op(op::GT_U).get(CIN).op(op::OR);
        self.open_if(name::ANY, EMPTY);
        self.b.get(T1).i32(0x60 * sign).op(op::ADD).set(T1);
        self.raise(CF);
        self.close();
        self.set_low(0xff);
    }

    /// `aam` and `aad`, by the base in the instruction.
    fn by_base(&mut self, one: &Ins) {
        use local::T1;
        let base = one.ops[0].value as i32;
        if one.op == AAM && base == 0 {
            self.exit_before(exit::FAULT, 0);
            self.dead = true;
            return;
        }
        self.push_al();
        if one.op == AAM {
            self.b.i32(base).op(op::REM_U).set(T1);
            self.push_al();
            self.b.i32(base).op(op::DIV_U).i32(8).op(op::SHL).get(T1).op(op::OR).set(T1);
        } else {
            self.push_register(0);
            self.b.i32(8).op(op::SHR_U).i32(0xff).op(op::AND).i32(base).op(op::MUL).op(op::ADD)
                .i32(0xff).op(op::AND).set(T1);
        }
        self.set_low(0xffff);
        self.record_al();
    }
}
