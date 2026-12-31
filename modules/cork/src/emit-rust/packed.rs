/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! packed - SSE's and MMX's packed integers, its shuffles and what SSSE3 and SSE4.1 add
//! (`emit/simd.js`).

use crate::body::op;
use crate::decode::{Ins, Operand, ARITH_FLAGS, CF, IMM, REG, XMM, ZF};
use crate::memory::PLAIN;
use crate::region::{local, Emitter, Refused};
use crate::simd::{dwords, general, ROUND, ZERO};
use crate::tables::{simd as v, *};

const EVEN_DWORDS: [u8; 16] = [255, 255, 255, 255, 0, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0];
/// The low lane of the second vector over the first.
const OVER_LOW_32: [u8; 16] = [16, 17, 18, 19, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
const OVER_LOW_64: [u8; 16] = [16, 17, 18, 19, 20, 21, 22, 23, 8, 9, 10, 11, 12, 13, 14, 15];

/// The forms that are one operation of wasm's.
fn single(op: u16) -> Option<u32> {
    Some(match op {
        PADDB => v::I8X16_ADD,
        PADDW => v::I16X8_ADD,
        PADDD => v::I32X4_ADD,
        PADDQ => v::I64X2_ADD,
        PADDSB => v::I8X16_ADD_SAT_S,
        PADDSW => v::I16X8_ADD_SAT_S,
        PADDUSB => v::I8X16_ADD_SAT_U,
        PADDUSW => v::I16X8_ADD_SAT_U,
        PSUBB => v::I8X16_SUB,
        PSUBW => v::I16X8_SUB,
        PSUBD => v::I32X4_SUB,
        PSUBQ => v::I64X2_SUB,
        PSUBSB => v::I8X16_SUB_SAT_S,
        PSUBSW => v::I16X8_SUB_SAT_S,
        PSUBUSB => v::I8X16_SUB_SAT_U,
        PSUBUSW => v::I16X8_SUB_SAT_U,
        PCMPEQB => v::I8X16_EQ,
        PCMPEQW => v::I16X8_EQ,
        PCMPEQD => v::I32X4_EQ,
        PCMPGTB => v::I8X16_GT_S,
        PCMPGTW => v::I16X8_GT_S,
        PCMPGTD => v::I32X4_GT_S,
        PMULLW => v::I16X8_MUL,
        PMINUB => v::I8X16_MIN_U,
        PMAXUB => v::I8X16_MAX_U,
        PMINSW => v::I16X8_MIN_S,
        PMAXSW => v::I16X8_MAX_S,
        PAVGB => v::I8X16_AVGR_U,
        PAVGW => v::I16X8_AVGR_U,
        PMADDWD => v::I32X4_DOT_I16X8_S,
        ANDPS | ANDPD | PAND => v::AND,
        ORPS | ORPD | POR => v::OR,
        XORPS | XORPD | PXOR => v::XOR,
        PACKSSWB => v::I8X16_NARROW_I16X8_S,
        PACKUSWB => v::I8X16_NARROW_I16X8_U,
        PACKSSDW => v::I16X8_NARROW_I32X4_S,
        _ => return None,
    })
}

/// The same of SSE4's.
fn single_extension(op: u16) -> Option<u32> {
    Some(match op {
        PCMPEQQ => v::I64X2_EQ,
        PCMPGTQ => v::I64X2_GT_S,
        PACKUSDW => v::I16X8_NARROW_I32X4_U,
        PMINSB => v::I8X16_MIN_S,
        PMINSD => v::I32X4_MIN_S,
        PMINUW => v::I16X8_MIN_U,
        PMINUD => v::I32X4_MIN_U,
        PMAXSB => v::I8X16_MAX_S,
        PMAXSD => v::I32X4_MAX_S,
        PMAXUW => v::I16X8_MAX_U,
        PMAXUD => v::I32X4_MAX_U,
        PMULLD => v::I32X4_MUL,
        _ => return None,
    })
}

/// The shuffle of the lanes of `size` bytes that `of` picks out of two vectors' for each.
pub fn lanes(size: usize, of: impl Fn(usize) -> usize) -> [u8; 16] {
    core::array::from_fn(|k| (of(k / size) * size + k % size) as u8)
}

/// All ones in the lanes of `size` bytes whose bit of `bits` is set.
fn lane_mask(bits: u32, size: usize) -> [u8; 16] {
    core::array::from_fn(|k| if bits >> (k / size) & 1 != 0 { 0xff } else { 0 })
}

/// The low or the high halves of two vectors' lanes of `size` bytes, one after the other.
fn interleaved(size: usize, high: bool) -> [u8; 16] {
    let from = if high { 8 / size } else { 0 };
    lanes(size, |k| from + k / 2 + if k & 1 != 0 { 16 / size } else { 0 })
}

/// The two pairs of dwords an immediate picks, the second pair of the second vector.
fn picked(how: u32, second: u32) -> [u8; 16] {
    dwords([0, 2, 4, 6].map(|at| ((how >> at & 3) + if at > 2 { second } else { 0 }) as u8))
}

impl Emitter<'_> {
    pub fn emit_packed(&mut self, one: &Ins, live: bool) {
        let (dst, src) = (&one.ops[0], &one.ops[1]);
        let how = one.ops[2].value;
        if let Some(opcode) = single(one.op) {
            self.read_pair(dst, src);
            self.b.simd(opcode);
            self.write_v(dst);
            return;
        }
        match one.op {
            ANDNPS | ANDNPD | PANDN => {
                self.read_pair(src, dst);
                self.b.simd(v::ANDNOT);
            }
            SHUFPS => {
                self.read_pair(dst, src);
                self.b.shuffle(&picked(how, 4));
            }
            SHUFPD => {
                self.read_pair(dst, src);
                self.b.shuffle(&lanes(8, |k| (how as usize >> k & 1) + 2 * k));
            }
            UNPCKLPS | UNPCKLPD | UNPCKHPS | UNPCKHPD | PUNPCKLBW | PUNPCKLWD | PUNPCKLDQ
                | PUNPCKLQDQ | PUNPCKHBW | PUNPCKHWD | PUNPCKHDQ | PUNPCKHQDQ => {
                let size = match one.op {
                    PUNPCKLBW | PUNPCKHBW => 1,
                    PUNPCKLWD | PUNPCKHWD => 2,
                    UNPCKLPD | UNPCKHPD | PUNPCKLQDQ | PUNPCKHQDQ => 8,
                    _ => 4,
                };
                let high = matches!(one.op, UNPCKHPS | UNPCKHPD | PUNPCKHBW | PUNPCKHWD
                    | PUNPCKHDQ | PUNPCKHQDQ);
                self.read_pair(dst, src);
                self.b.shuffle(&interleaved(size, high));
            }
            PMULHW | PMULHUW => {
                let [low, high] = if one.op == PMULHW {
                    [v::I32X4_EXTMUL_LOW_I16X8_S, v::I32X4_EXTMUL_HIGH_I16X8_S]
                } else {
                    [v::I32X4_EXTMUL_LOW_I16X8_U, v::I32X4_EXTMUL_HIGH_I16X8_U]
                };
                let [b, a] = self.hold_pair(dst, src);
                for half in [low, high] {
                    self.b.get(a).get(b).simd(half).i32(16).simd(v::I32X4_SHR_S);
                }
                self.b.simd(v::I16X8_NARROW_I32X4_S);
            }
            PMULUDQ => {
                let [b, a] = self.hold_pair(dst, src);
                self.even_products(a, b, v::I64X2_EXTMUL_LOW_I32X4_U);
            }
            PSADBW => {
                let [b, a] = self.hold_pair(dst, src);
                self.b.get(a).get(b).simd(v::I8X16_MAX_U).get(a).get(b).simd(v::I8X16_MIN_U)
                    .simd(v::I8X16_SUB).simd(v::I16X8_EXTADD_PAIRWISE_I8X16_U)
                    .simd(v::I32X4_EXTADD_PAIRWISE_I16X8_U);
                // The two sums of each half brought into its low dword.
                self.b.set(b).get(b).get(b).v128(&ZERO).shuffle(&dwords([1, 4, 3, 4]))
                    .simd(v::I32X4_ADD).v128(&EVEN_DWORDS).simd(v::AND);
            }
            PSLLW | PSLLD | PSLLQ | PSRLW | PSRLD | PSRLQ | PSRAW | PSRAD => {
                self.shift_lanes(dst, src, one.op);
            }
            PSLLDQ | PSRLDQ => {
                let n = src.value.min(16) as usize;
                self.read_v(dst, 16);
                self.b.v128(&ZERO).shuffle(&if one.op == PSLLDQ {
                    lanes(1, |k| if k < n { 16 } else { k - n })
                } else {
                    lanes(1, |k| (k + n).min(16))
                });
            }
            PMOVMSKB => {
                self.read_v(src, 16);
                self.b.simd(v::I8X16_BITMASK);
                self.write_reg(dst, false);
                return;
            }
            PEXTRW if dst.kind == REG => {
                self.read_v(src, 16);
                self.b.lane(v::I16X8_EXTRACT_LANE_U, how as u8 & 7);
                self.write_reg(dst, false);
                return;
            }
            PINSRW => {
                self.prepare_v(src, PLAIN);
                self.read_v(dst, 16);
                self.read_op(src);
                self.b.lane(v::I16X8_REPLACE_LANE, how as u8 & 7);
            }
            PSHUFD => self.shuffle_one(src, &picked(how, 0)),
            PSHUFLW | PSHUFHW => {
                let base = if one.op == PSHUFLW { 0 } else { 4 };
                self.shuffle_one(src, &lanes(2, |k| {
                    if k & 4 == base { base + (how as usize >> (2 * (k & 3)) & 3) } else { k }
                }));
            }
            MASKMOVDQU if one.segment.is_some() => {
                self.refuse(Refused::NoLowering);
                return;
            }
            MASKMOVDQU => {
                // The line is read, its bytes picked and the whole of it stored.
                let edi = self.register(7);
                self.b.get(edi).set(local::ADDR);
                self.check_access(16, false);
                self.note_store(16);
                self.b.get(local::ADDR);
                self.read_v(dst, 16);
                self.b.get(local::ADDR);
                self.vector_guest(v::LOAD, 4, None);
                self.read_v(src, 16);
                self.b.i32(7).simd(v::I8X16_SHR_S).simd(v::BITSELECT);
                self.vector_guest(v::STORE, 4, None);
                return;
            }
            _ => {
                self.emit_extension(one, live);
                return;
            }
        }
        self.write_v(dst);
    }

    fn read_pair(&mut self, first: &Operand, second: &Operand) {
        self.read_v(first, 16);
        self.read_v(second, 16);
    }

    /// The two operands in scratches: the second's in the first of them.
    pub fn hold_pair(&mut self, dst: &Operand, src: &Operand) -> [u32; 2] {
        let [b, a] = [self.scratch(0), self.scratch(1)];
        self.read_pair(dst, src);
        self.b.set(b).set(a);
        [b, a]
    }

    pub fn shuffle_one(&mut self, src: &Operand, bytes: &[u8; 16]) {
        self.read_v(src, 16);
        let held = self.scratch(0);
        self.b.set(held).get(held).get(held).shuffle(bytes);
    }

    /// The products of the two vectors' even dwords.
    fn even_products(&mut self, a: u32, b: u32, opcode: u32) {
        for one in [a, b] {
            self.b.get(one).get(one).shuffle(&dwords([0, 2, 0, 2]));
        }
        self.b.simd(opcode);
    }

    /// A shift by a constant or by a vector's low quadword: past the width everything goes, or
    /// is the sign.
    fn shift_lanes(&mut self, dst: &Operand, count: &Operand, op: u16) {
        let (width, opcode) = match op {
            PSLLW => (16, v::I16X8_SHL),
            PSRLW => (16, v::I16X8_SHR_U),
            PSRAW => (16, v::I16X8_SHR_S),
            PSLLD => (32, v::I32X4_SHL),
            PSRLD => (32, v::I32X4_SHR_U),
            PSRAD => (32, v::I32X4_SHR_S),
            PSLLQ => (64, v::I64X2_SHL),
            _ => (64, v::I64X2_SHR_U),
        };
        let signed = matches!(op, PSRAW | PSRAD);
        let limit = if signed { width - 1 } else { width };
        if count.kind == IMM {
            self.b.i32(count.value.min(limit as u32) as i32);
        } else {
            const LT_U_64: u8 = 0x54;
            if count.kind == XMM {
                self.read_v(count, 16);
                self.b.lane(v::I64X2_EXTRACT_LANE, 0);
            } else {
                self.read_mm(count);
            }
            self.b.set(local::T64).get(local::T64).i64(limit).get(local::T64).i64(limit)
                .op(LT_U_64).op(op::SELECT).op(op::WRAP);
        }
        self.b.set(local::COUNT);
        self.read_v(dst, 16);
        self.b.get(local::COUNT).simd(opcode);
        if !signed {
            // wasm takes the count modulo the width: a count of the width clears here.
            self.b.i32(0).get(local::COUNT).i32(width).op(op::LT_U).op(op::SUB)
                .simd(v::I32X4_SPLAT).simd(v::AND);
        }
    }

    // --- SSSE3 and SSE4.1.

    fn emit_extension(&mut self, one: &Ins, live: bool) {
        let (dst, src) = (&one.ops[0], &one.ops[1]);
        let how = one.ops[2].value;
        // The JavaScript names all three before it looks which it uses.
        let [t0, t1, t2] = [0, 1, 2].map(|which| self.scratch(which));
        if let Some(opcode) = single_extension(one.op) {
            self.read_pair(dst, src);
            self.b.simd(opcode);
            self.write_v(dst);
            return;
        }
        match one.op {
            PSHUFB => {
                self.read_pair(dst, src);
                self.b.v128(&[if one.mmx { 0x87 } else { 0x8f }; 16]).simd(v::AND).simd(v::SWIZZLE);
            }
            PHADDW..=PHSUBSW => {
                let (size, opcode) = match one.op {
                    PHADDW => (2, v::I16X8_ADD),
                    PHADDD => (4, v::I32X4_ADD),
                    PHADDSW => (2, v::I16X8_ADD_SAT_S),
                    PHSUBW => (2, v::I16X8_SUB),
                    PHSUBD => (4, v::I32X4_SUB),
                    _ => (2, v::I16X8_SUB_SAT_S),
                };
                self.pair_up(dst, src, [t0, t1]);
                // The second's pairs follow the first's: past an MMX register's four bytes.
                let half = if one.mmx { 4 / size } else { 16 / size };
                let pair = |k: usize| {
                    if k < half { 2 * k } else { (16 / size + 2 * (k - half)) % (32 / size) }
                };
                for odd in [0, 1] {
                    self.b.get(t0).get(t1).shuffle(&lanes(size, |k| pair(k) + odd));
                }
                self.b.simd(opcode);
            }
            PMADDUBSW => {
                const EVEN_BYTES: [u8; 16] = [255, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255,
                    0, 255, 0];
                self.pair_up(dst, src, [t0, t1]);
                self.b.get(t0).v128(&EVEN_BYTES).simd(v::AND);
                self.b.get(t1).i32(8).simd(v::I16X8_SHL).i32(8).simd(v::I16X8_SHR_S)
                    .simd(v::I16X8_MUL);
                self.b.get(t0).i32(8).simd(v::I16X8_SHR_U);
                self.b.get(t1).i32(8).simd(v::I16X8_SHR_S).simd(v::I16X8_MUL)
                    .simd(v::I16X8_ADD_SAT_S);
            }
            PSIGNB | PSIGNW | PSIGND => {
                let [negated, less, equal] = match one.op {
                    PSIGNB => [v::I8X16_NEG, v::I8X16_LT_S, v::I8X16_EQ],
                    PSIGNW => [v::I16X8_NEG, v::I16X8_LT_S, v::I16X8_EQ],
                    _ => [v::I32X4_NEG, v::I32X4_LT_S, v::I32X4_EQ],
                };
                self.pair_up(dst, src, [t0, t1]);
                self.b.get(t0).simd(negated).get(t0).get(t1).v128(&ZERO).simd(less)
                    .simd(v::BITSELECT);
                self.b.get(t1).v128(&ZERO).simd(equal).simd(v::ANDNOT);
            }
            PMULHRSW => {
                const LEAST: [u8; 16] = [0, 0x80, 0, 0x80, 0, 0x80, 0, 0x80, 0, 0x80, 0, 0x80, 0,
                    0x80, 0, 0x80];
                // wasm saturates the one product the processor lets wrap.
                self.pair_up(dst, src, [t0, t1]);
                self.b.get(t0).get(t1).simd(v::I16X8_Q15MULR_SAT_S);
                self.b.get(t0).v128(&LEAST).simd(v::I16X8_EQ);
                self.b.get(t1).v128(&LEAST).simd(v::I16X8_EQ).simd(v::AND).simd(v::XOR);
            }
            PABSB | PABSW | PABSD => {
                self.read_pair(dst, src);
                self.b.set(t1).drop().get(t1).simd(match one.op {
                    PABSB => v::I8X16_ABS,
                    PABSW => v::I16X8_ABS,
                    _ => v::I32X4_ABS,
                });
            }
            PALIGNR => {
                let shift = how as usize & 0xff;
                self.pair_up(dst, src, [t0, t1]);
                let width = if one.mmx { 8 } else { 16 };
                self.b.get(t1).get(t0).shuffle(&lanes(1, |k| match k + shift {
                    at if at < width => at,
                    at if at < 2 * width => 16 + at - width,
                    _ => 0,
                }));
                self.b.v128(&core::array::from_fn(|k| if k + shift < 2 * width { 0xff } else { 0 }))
                    .simd(v::AND);
            }
            PBLENDVB | BLENDVPS | BLENDVPD => {
                self.read_pair(src, dst);
                self.read_v(&one.ops[2], 16);
                match one.op {
                    PBLENDVB => self.b.v128(&ZERO).simd(v::I8X16_LT_S),
                    BLENDVPS => self.b.i32(31).simd(v::I32X4_SHR_S),
                    _ => self.b.i32(63).simd(v::I64X2_SHR_S),
                };
                self.b.simd(v::BITSELECT);
            }
            BLENDPS | BLENDPD | PBLENDW => {
                let size = match one.op {
                    PBLENDW => 2,
                    BLENDPD => 8,
                    _ => 4,
                };
                self.read_pair(dst, src);
                self.b.shuffle(&lanes(size, |k| {
                    k + if how >> k & 1 != 0 { 16 / size } else { 0 }
                }));
            }
            PTEST => {
                self.read_v(dst, 16);
                self.b.set(t0);
                self.read_v(src, 16);
                self.b.set(t1);
                if live {
                    self.eager_write(ARITH_FLAGS);
                    self.b.get(t0).get(t1).simd(v::AND).simd(v::ANY_TRUE).op(op::EQZ);
                    self.or_flag(ZF);
                    self.b.get(t1).get(t0).simd(v::ANDNOT).simd(v::ANY_TRUE).op(op::EQZ);
                    self.or_flag(CF);
                }
                return;
            }
            PMOVSXBW..=PMOVZXDQ => self.widen_lanes(src, one.op),
            PMULDQ => {
                self.pair_up(dst, src, [t0, t1]);
                self.even_products(t0, t1, v::I64X2_EXTMUL_LOW_I32X4_S);
            }
            PHMINPOSUW => self.least_word(src, [t0, t1]),
            MOVNTDQA => self.read_v(src, 16),
            ROUNDPS..=ROUNDSD => {
                let which = one.op - ROUNDPS;
                let (double, scalar) = (which & 1 != 0, which & 2 != 0);
                self.read_v(src, if !scalar { 16 } else if double { 8 } else { 4 });
                let ways = ROUND[double as usize];
                self.b.set(t2);
                if how & 4 != 0 {
                    self.round_by_control(t2, |b, at| {
                        b.simd(ways[at]);
                    });
                } else {
                    self.b.get(t2).simd(ways[how as usize & 3]).set(t2);
                }
                if scalar {
                    self.read_v(dst, 16);
                    self.b.get(t2).shuffle(if double { &OVER_LOW_64 } else { &OVER_LOW_32 });
                } else {
                    self.b.get(t2);
                }
            }
            DPPS | DPPD => self.dot(one, [t0, t1]),
            MPSADBW => self.differences(one, [t0, t1, t2]),
            PEXTRB | PEXTRW | PEXTRD | EXTRACTPS => {
                self.extract_lane(one);
                return;
            }
            PINSRB | PINSRD => {
                let (opcode, size) = if one.op == PINSRB { (v::I8X16_REPLACE_LANE, 1) }
                    else { (general(v::I32X4_REPLACE_LANE, src.size), src.size) };
                self.prepare_v(src, PLAIN);
                self.read_v(dst, 16);
                self.read_op(src);
                self.b.lane(opcode, how as u8 & (16 / size - 1));
            }
            INSERTPS => {
                self.read_v(dst, 16);
                if src.kind == XMM {
                    self.read_v(src, 16);
                    self.b.lane(v::I32X4_EXTRACT_LANE, (how >> 6 & 3) as u8);
                } else {
                    self.prepare_v(src, PLAIN);
                    self.b.get(local::ADDR);
                    self.load_guest(crate::body::LOAD, self.cfg.ram_base);
                }
                self.b.lane(v::I32X4_REPLACE_LANE, (how >> 4 & 3) as u8);
                if how & 15 != 0 {
                    self.b.v128(&lane_mask(!how, 4)).simd(v::AND);
                }
            }
            PCMPESTRI..=PCMPISTRM => {
                self.compare_strings(one, live);
                return;
            }
            _ => {
                self.refuse(Refused::NoLowering);
                return;
            }
        }
        self.write_v(dst);
    }

    /// The two operands in the locals given, the first's in the first.
    fn pair_up(&mut self, dst: &Operand, src: &Operand, [first, second]: [u32; 2]) {
        self.read_pair(dst, src);
        self.b.set(second).set(first);
    }

    /// `pmovsx` and `pmovzx`: by the place among their twelve, the signed six first.
    fn widen_lanes(&mut self, src: &Operand, op: u16) {
        const STEPS: [[u32; 2]; 3] = [
            [v::I16X8_EXTEND_LOW_I8X16_S, v::I16X8_EXTEND_LOW_I8X16_U],
            [v::I32X4_EXTEND_LOW_I16X8_S, v::I32X4_EXTEND_LOW_I16X8_U],
            [v::I64X2_EXTEND_LOW_I32X4_S, v::I64X2_EXTEND_LOW_I32X4_U],
        ];
        // bw, bd, bq, wd, wq, dq: the first step and the one past the last.
        const FROM: [(usize, usize); 6] = [(0, 1), (0, 2), (0, 3), (1, 2), (1, 3), (2, 3)];
        let at = (op - PMOVSXBW) as usize;
        let (from, to) = FROM[at % 6];
        self.read_v(src, 16 >> (to - from));
        for step in &STEPS[from..to] {
            self.b.simd(step[at / 6]);
        }
    }

    /// `phminposuw`: the least word by halving the vector against itself, then its place.
    fn least_word(&mut self, src: &Operand, [t0, t1]: [u32; 2]) {
        const CTZ: u8 = 0x68;
        self.read_v(src, 16);
        self.b.set(t0).get(t0);
        for half in [4, 2, 1] {
            self.b.tee(t1).get(t1).get(t1).shuffle(&lanes(2, |k| (k ^ half) & (2 * half - 1)))
                .simd(v::I16X8_MIN_U);
        }
        self.b.lane(v::I16X8_EXTRACT_LANE_U, 0).set(local::T1);
        self.b.get(t0).get(local::T1).simd(v::I16X8_SPLAT).simd(v::I16X8_EQ)
            .simd(v::I16X8_BITMASK).op(CTZ);
        self.b.i32(16).op(op::SHL).get(local::T1).op(op::OR).set(local::T1);
        self.b.v128(&ZERO).get(local::T1).lane(v::I32X4_REPLACE_LANE, 0);
    }

    /// `dpps` and `dppd`: the products the immediate's high bits pick, summed as the processor
    /// does, into the lanes its low bits pick.
    fn dot(&mut self, one: &Ins, [t0, t1]: [u32; 2]) {
        let double = one.op == DPPD;
        let how = one.ops[2].value;
        let (size, all) = if double { (8, 3) } else { (4, 15) };
        self.read_pair(&one.ops[0], &one.ops[1]);
        self.b.simd(if double { v::F64X2_MUL } else { v::F32X4_MUL });
        self.b.v128(&lane_mask(how >> 4 & all, size)).simd(v::AND).set(t0);
        if double {
            self.b.get(t0).get(t0).get(t0).shuffle(&lanes(8, |k| k ^ 1)).simd(v::F64X2_ADD);
        } else {
            self.b.get(t0).get(t0).shuffle(&lanes(4, |k| k ^ 1)).get(t0).simd(v::F32X4_ADD);
            self.b.tee(t1).get(t1).get(t1).shuffle(&lanes(4, |k| k ^ 2)).simd(v::F32X4_ADD);
        }
        self.b.v128(&lane_mask(how & all, size)).simd(v::AND);
    }

    /// `mpsadbw`: eight sums of four differences, a step of the four at a time.
    fn differences(&mut self, one: &Ins, [t0, t1, t2]: [u32; 3]) {
        let how = one.ops[2].value;
        let from = 4 * (how as usize >> 2 & 1);
        let block = 4 * (how as u8 & 3);
        self.read_v(&one.ops[0], 16);
        self.b.set(t0);
        self.read_v(&one.ops[1], 16);
        self.b.set(t1);
        for j in 0..4 {
            self.b.get(t0).get(t0).shuffle(&lanes(1, |k| if k < 8 { from + k + j } else { 0 }))
                .simd(v::I16X8_EXTEND_LOW_I8X16_U).set(t2);
            for of in [v::I16X8_MAX_U, v::I16X8_MIN_U] {
                self.b.get(t2).get(t1).lane(v::I8X16_EXTRACT_LANE_U, block + j as u8)
                    .simd(v::I16X8_SPLAT).simd(of);
            }
            self.b.simd(v::I16X8_SUB);
            if j > 0 {
                self.b.simd(v::I16X8_ADD);
            }
        }
    }

    fn extract_lane(&mut self, one: &Ins) {
        let (dst, src) = (&one.ops[0], &one.ops[1]);
        let (size, opcode, stored) = match one.op {
            PEXTRB => (1, v::I8X16_EXTRACT_LANE_U, v::STORE8_LANE),
            PEXTRW => (2, v::I16X8_EXTRACT_LANE_U, v::STORE16_LANE),
            PEXTRD if dst.size == 8 => (8, v::I64X2_EXTRACT_LANE, v::STORE64_LANE),
            _ => (4, v::I32X4_EXTRACT_LANE, v::STORE32_LANE),
        };
        let lane = one.ops[2].value as u8 & (16 / size - 1);
        if dst.kind == REG {
            self.read_v(src, 16);
            self.b.lane(opcode, lane);
            self.write_reg(dst, false);
            return;
        }
        self.begin_v(dst, size);
        self.read_v(src, 16);
        self.vector_guest(stored, 0, Some(lane));
    }
}
