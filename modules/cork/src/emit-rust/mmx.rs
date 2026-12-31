/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! mmx - the instructions on MMX registers, and `emms` (`emit/simd.js`): the eight registers in
//! i64 locals, and the x87 stack put in the MMX state - the top at zero, every register held -
//! as the processor does.
//!
//! A packed form is computed as SSE's (`packed.rs`), the register in both halves of a vector and
//! the low half taken back (`read_v`, `write_v`); here are those whose lanes or bits differ.

use crate::arena::{Arena, Vek};
use crate::body::{op, Access, EMPTY, I64, LOAD_16U, STORE_16, STORE_8};
use crate::decode::{Ins, Operand, MM};
use crate::memory::{PLAIN, STORED};
use crate::packed::lanes;
use crate::region::{local, name, Emitter, Fix, Refused};
use crate::shape::Region;
use crate::simd::{scalar, LOW_QUAD};
use crate::tables::{simd as v, *};

/// The bits of a run's mark: the registers held, the top at zero, and from `WRITTEN` on the
/// registers it wrote.
const HELD: i32 = 1;
const TOP: i32 = 2;
const WRITTEN: i32 = 8;

const LOAD_I64: Access = Access(0x29, 3);
const STORE_I64: Access = Access(0x37, 3);
const AND_64: u8 = 0x83;
const XOR_64: u8 = 0x85;

/// The state block's: the registers sixteen bytes apart, the x87 top and empty mask, the marks of
/// exact quadwords.

/// A function's MMX: its registers' locals in the order the region names them, and those it
/// writes in the order it does.
#[derive(Clone, Copy)]
pub struct Mmx {
    /// The region's registers, by the order they are first named.
    named: Vek<u8>,
    locals: [u32; 8],
    written: Vek<u8>,
}

impl Mmx {
    pub fn of(arena: &mut Arena, region: &Region) -> Self {
        let mut named: Vek<u8> = arena.list(8);
        for operand in region.blocks.items().iter().flat_map(|block| region.code(block))
            .flat_map(|one| &one.ops[..one.n as usize]).filter(|operand| operand.kind == MM) {
            if !named.items().contains(&(operand.reg as u8)) {
                named.push(operand.reg as u8);
            }
        }
        Mmx { named, locals: [0; 8], written: Vek::none() }
    }

    /// The local of a register.
    pub fn local(&self, register: i32) -> u32 {
        self.locals[register as usize]
    }

    /// Whether the region has an instruction on an MMX register.
    pub fn any(&self) -> bool {
        self.named.n > 0
    }
}

/// The shuffle of the low eight bytes that `of` picks out of two registers' for each, the lanes
/// of `size` bytes; zeros above them.
fn low_lanes(size: usize, of: impl Fn(usize) -> usize) -> [u8; 16] {
    let picked = lanes(size, of);
    core::array::from_fn(|k| if k < 8 { picked[k] } else { 0 })
}

/// The same of words, the first two bytes above them.
fn low_words(from: [usize; 4]) -> [u8; 16] {
    lanes(2, |k| if k < 4 { from[k] } else { 0 })
}

impl Emitter<'_> {
    // --- The function.

    /// Makes the registers' locals.
    pub fn begin_mmx(&mut self) {
        if self.mmx.any() && self.x87.plan.is_some() {
            // The x87's code reaches any of them.
            self.mmx.named = self.arena.list(8);
            (0..8).for_each(|register| { self.mmx.named.push(register); });
        }
        for k in 0..self.mmx.named.n {
            let register = self.mmx.named[k] as usize;
            self.mmx.locals[register] = self.new_local(I64);
        }
        self.mmx.written = self.arena.list(8);
    }

    /// Loads the registers from the state block.
    pub fn mmx_load(&mut self) {
        for k in 0..self.mmx.named.n {
            let register = self.mmx.named[k] as u32;
            let (into, offset) = (self.mmx.locals[register as usize], self.cfg.at().x87 + 16 * register);
            let offset = self.cfg.state + offset;
            self.push_state().at(LOAD_I64, offset).set(into);
        }
    }

    /// Stores the registers written, and where an MMX instruction ran the state it leaves the x87
    /// stack in: apart, as an `emms` after it lets the hold go and leaves the top.
    pub fn mmx_store(&mut self) {
        if self.mixed() {
            self.mixed_store();
            return;
        }
        if !self.mmx.any() {
            return;
        }
        self.defer(Fix::Mmx);
        for (bit, offset) in [(TOP, self.cfg.at().x87_top), (HELD, self.cfg.at().x87_empty)] {
            self.b.get(local::MMX_TOUCHED).i32(bit).op(op::AND).when(EMPTY);
            self.state_byte(0, offset);
            self.b.end();
        }
    }

    /// The registers the function writes, where a way out left their stores for later.
    pub fn fill_mmx(&mut self) {
        if self.mmx.written.n == 0 {
            return;
        }
        // One written on another way still holds what it came in with.
        self.drop_marks(false);
        for k in 0..self.mmx.written.n {
            let register = self.mmx.written[k] as u32;
            let held = self.mmx.locals[register as usize];
            let offset = self.cfg.state + self.cfg.at().x87 + 16 * register;
            self.push_state().get(held).at(STORE_I64, offset);
        }
    }

    /// Stores the registers either class wrote, each from its i64: the double's bits are the same.
    fn mixed_store(&mut self) {
        self.drop_marks(true);
        for register in 0..8 {
            let held = self.mmx.local(register);
            self.b.get(local::X87_DIRTY);
            if self.mmx.written.items().contains(&(register as u8)) {
                self.b.get(local::MMX_TOUCHED).i32(WRITTEN).op(op::SHR_U).op(op::OR);
            }
            self.b.i32(1 << register).op(op::AND);
            self.open_if(name::ANY, EMPTY);
            let offset = self.cfg.state + self.cfg.at().x87 + 16 * register as u32;
            self.push_state().get(held).at(STORE_I64, offset);
            self.close();
        }
    }

    /// Takes the marks of exact quadwords off the registers this run's MMX wrote, and its x87.
    fn drop_marks(&mut self, both: bool) {
        let offset = self.cfg.state + self.cfg.at().x87_exact;
        self.push_state();
        self.push_state().at(LOAD_16U, offset);
        if both {
            self.b.get(local::X87_DIRTY);
        }
        self.b.get(local::MMX_TOUCHED).i32(WRITTEN).op(op::SHR_U);
        if both {
            self.b.op(op::OR);
        }
        self.b.i32(-1).op(op::XOR).op(op::AND).at(STORE_16, offset);
    }

    fn state_byte(&mut self, value: i32, offset: u32) {
        let offset = self.cfg.state + offset;
        self.push_state().i32(value).at(STORE_8, offset);
    }

    // --- The operands.

    fn mm(&self, operand: &Operand) -> u32 {
        self.mmx.locals[operand.reg as usize]
    }

    fn mm_written(&mut self, operand: &Operand) -> u32 {
        if !self.mmx.written.items().contains(&(operand.reg as u8)) {
            self.mmx.written.push(operand.reg as u8);
        }
        self.mm(operand)
    }

    /// Pushes a register, or eight bytes of memory.
    pub fn read_mm(&mut self, operand: &Operand) {
        if operand.kind == MM {
            let register = self.mm(operand);
            self.b.get(register);
            return;
        }
        self.prepare_v(operand, PLAIN);
        self.b.get(local::ADDR);
        self.load_guest(LOAD_I64, self.cfg.ram_base);
    }

    /// Before an i64 is pushed that `finish_mm` writes: a store's address.
    fn begin_mm(&mut self, operand: &Operand) {
        if operand.kind == MM {
            self.mm_written(operand);
            return;
        }
        self.prepare_v(operand, STORED);
        self.note_store(8);
        self.b.get(local::ADDR);
    }

    pub fn finish_mm(&mut self, operand: &Operand) {
        if operand.kind != MM {
            self.store_guest(STORE_I64, self.cfg.ram_base);
            return;
        }
        let register = self.mm_written(operand);
        self.b.set(register).get(local::MMX_TOUCHED).i32(1 << (WRITTEN + operand.reg as i32))
            .op(op::OR).set(local::MMX_TOUCHED);
        self.sync_double(operand.reg as i32);
    }

    // --- The instructions.

    pub fn emit_mmx(&mut self, one: &Ins, live: bool) {
        self.mmx_form(one, live);
        if !one.names(MM) || self.refused.is_some() {
            return;
        }
        if self.x87.active {
            // Into the x87's own locals: the x87 after it is compiled for them.
            self.x87_forget();
            self.b.i32(0).set(local::X87_TOP).i32(0).set(local::X87_EMPTY);
            self.x87_top_zero();
        } else {
            self.b.get(local::MMX_TOUCHED).i32(HELD | TOP).op(op::OR).set(local::MMX_TOUCHED);
        }
    }

    fn mmx_form(&mut self, one: &Ins, live: bool) {
        let (dst, src, imm) = (&one.ops[0], &one.ops[1], one.ops[2].value as usize);
        match one.op {
            EMMS => self.leave_mmx(),
            MOVD if dst.kind == MM => {
                self.prepare_v(src, PLAIN);
                self.read_op(src);
                if src.size < 8 {
                    self.b.op(op::EXTEND_U);
                }
                self.finish_mm(dst);
            }
            MOVD => {
                self.prepare_v(dst, PLAIN);
                let offset = self.begin_write(dst);
                self.read_mm(src);
                if dst.size < 8 {
                    self.b.op(op::WRAP);
                }
                self.finish_write(dst, offset, false);
            }
            MOVQ | MOVNTQ => {
                self.begin_mm(dst);
                self.read_mm(src);
                self.finish_mm(dst);
            }
            PAND | POR | PXOR | PANDN => {
                self.begin_mm(dst);
                self.read_mm(dst);
                if one.op == PANDN {
                    self.b.i64(-1).op(XOR_64);
                }
                self.read_mm(src);
                self.b.op(match one.op {
                    POR => op::OR_64,
                    PXOR => XOR_64,
                    _ => AND_64,
                });
                self.finish_mm(dst);
            }
            PMOVMSKB => {
                self.read_v(src, 16);
                self.b.simd(v::I8X16_BITMASK).i32(0xff).op(op::AND);
                self.write_reg(dst, false);
            }
            PEXTRW => {
                self.read_v(src, 16);
                self.b.lane(v::I16X8_EXTRACT_LANE_U, imm as u8 & 3);
                self.write_reg(dst, false);
            }
            PINSRW => {
                self.prepare_v(src, PLAIN);
                self.read_v(dst, 16);
                self.read_op(src);
                self.b.lane(v::I16X8_REPLACE_LANE, imm as u8 & 3);
                self.write_v(dst);
            }
            PSHUFW => {
                self.shuffle_one(src, &low_words(core::array::from_fn(|k| imm >> (2 * k) & 3)));
                self.write_v(dst);
            }
            PUNPCKLBW | PUNPCKLWD | PUNPCKLDQ | PUNPCKHBW | PUNPCKHWD | PUNPCKHDQ => {
                let size = match one.op {
                    PUNPCKLBW | PUNPCKHBW => 1,
                    PUNPCKLWD | PUNPCKHWD => 2,
                    _ => 4,
                };
                let from = if matches!(one.op, PUNPCKLBW | PUNPCKLWD | PUNPCKLDQ) { 0 }
                    else { 4 / size };
                self.read_v(dst, 16);
                self.read_v(src, 16);
                self.b.shuffle(&low_lanes(size, |k| from + k / 2 + (k & 1) * 16 / size));
                self.write_v(dst);
            }
            PACKSSWB | PACKUSWB | PACKSSDW => {
                let [held, first] = self.hold_pair(dst, src);
                self.b.get(first).get(held).simd(match one.op {
                    PACKSSWB => v::I8X16_NARROW_I16X8_S,
                    PACKUSWB => v::I8X16_NARROW_I16X8_U,
                    _ => v::I16X8_NARROW_I32X4_S,
                });
                // Each operand's lanes are the low half of its own: brought together.
                self.b.tee(held).get(held).shuffle(&if one.op == PACKSSDW { low_words([0, 1, 4, 5]) }
                    else { low_lanes(4, |k| 2 * k) });
                self.write_v(dst);
            }
            // Its store is at edi, in a segment no operand tells.
            MASKMOVQ if one.segment.is_some() => self.refuse(Refused::NoLowering),
            MASKMOVQ => {
                // Eight bytes are read, those whose mask byte is negative picked, all stored.
                let edi = self.register(7);
                self.b.get(edi).set(local::ADDR);
                self.check_access(8, false);
                self.note_store(8);
                self.b.get(local::ADDR);
                self.read_v(dst, 16);
                self.b.get(local::ADDR);
                self.vector_guest(v::LOAD64_ZERO, 3, None);
                self.read_v(src, 16);
                self.b.i32(7).simd(v::I8X16_SHR_S).simd(v::BITSELECT);
                self.vector_guest(v::STORE64_LANE, 3, Some(0));
            }
            CVTPI2PS | CVTPI2PD => {
                self.read_mm(src);
                self.b.simd(v::I64X2_SPLAT);
                if one.op == CVTPI2PD {
                    self.b.simd(v::F64X2_CONVERT_LOW_I32X4_S);
                } else {
                    // The two lanes above are kept.
                    self.b.simd(v::F32X4_CONVERT_I32X4_S);
                    self.read_v(dst, 16);
                    self.b.v128(&LOW_QUAD).simd(v::BITSELECT);
                }
                self.write_v(dst);
            }
            MOVQ2DQ => {
                self.read_v(src, 16);
                self.b.v128(&LOW_QUAD).simd(v::AND);
                self.write_v(dst);
            }
            MOVDQ2Q => {
                self.read_v(src, 16);
                self.write_v(dst);
            }
            CVTPS2PI | CVTTPS2PI => {
                self.prepare_v(src, PLAIN);
                self.read_v(src, 8);
                if one.op == CVTPS2PI {
                    self.round_lanes(1, false);
                }
                self.packed_to_int();
                self.write_v(dst);
            }
            CVTPD2PI | CVTTPD2PI => self.doubles_to_ints(one.op == CVTPD2PI, dst, src),
            _ => self.emit_packed(one, live),
        }
    }

    /// `emms`: every register empty and the top at zero, the hold let go.
    fn leave_mmx(&mut self) {
        if self.x87.active {
            self.x87_forget();
            self.b.i32(0xff).set(local::X87_EMPTY).i32(0).set(local::X87_TOP);
            self.x87_top_zero();
        } else {
            self.state_byte(0xff, self.cfg.at().x87_empty);
            self.state_byte(0, self.cfg.at().x87_top);
        }
        self.b.get(local::MMX_TOUCHED).i32(!HELD).op(op::AND).set(local::MMX_TOUCHED);
    }

    /// Two doubles to two dwords, one after the other.
    fn doubles_to_ints(&mut self, rounds: bool, dst: &Operand, src: &Operand) {
        self.prepare_v(src, PLAIN);
        self.read_v(src, 16);
        let held = self.scratch(0);
        self.b.set(held);
        for (lane, into) in [(0, local::T1), (1, local::T2)] {
            self.b.get(held).lane(v::F64X2_EXTRACT_LANE, lane).set(local::D0);
            if rounds {
                self.round_by_control(local::D0, |b, how| {
                    b.op(scalar::ROUND[1][how]);
                });
            }
            self.scalar_to_int(true, 4);
            self.b.set(into);
        }
        self.begin_mm(dst);
        self.b.get(local::T2).op(op::EXTEND_U).i64(32).op(op::SHL_64).get(local::T1)
            .op(op::EXTEND_U).op(op::OR_64);
        self.finish_mm(dst);
    }
}
