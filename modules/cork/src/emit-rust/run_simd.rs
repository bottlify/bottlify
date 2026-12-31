/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! run_simd - MMX and SSE of the interpreter, as `ir-simd.js` models them and in its order of
//! effects, by wasm's vector instructions: a NaN result is the first NaN operand's, quieted, or
//! the negative indefinite, and a memory operand is read or written whole before anything lands.
//!
//! An `mm` register is the low quadword of a physical x87 register's place; an instruction that
//! has one leaves the stack with its top at zero and every register held.

use crate::arch::*;
use crate::run_machine::*;
use crate::run_record::*;
use crate::run_x87::{rounded, sqrt, trunc};
use crate::tables::*;

/// The operations of this file.
pub const FIRST: u16 = ADDPS;
pub const LAST: u16 = MOVDQ2Q;

type Ran<T = ()> = Result<T, u32>;

/// The processor's flags are read or written by these.
#[inline(always)]
pub const fn of_flags(op: u16) -> bool {
    matches!(op, COMISS..=UCOMISD | PTEST | PCMPESTRI..=PCMPISTRM)
}

const QUIET_32: u32 = 0x40_0000;
const QUIET_64: u64 = 1 << 51;
const INDEFINITE_32: u32 = 0xffc0_0000;
const INDEFINITE_64: u64 = 0xfff8_0000_0000_0000;
const ZERO: v128 = u64x2(0, 0);
const EACH_BYTE: v128 = u8x16(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15);
const LOW_DWORDS: v128 = u32x4(!0, 0, !0, 0);

fn dwords(v: v128) -> [u32; 4] {
    unsafe { core::mem::transmute(v) }
}
fn of_dwords(v: [u32; 4]) -> v128 {
    unsafe { core::mem::transmute(v) }
}
fn words(v: v128) -> [u16; 8] {
    unsafe { core::mem::transmute(v) }
}
fn of_words(v: [u16; 8]) -> v128 {
    unsafe { core::mem::transmute(v) }
}
fn bytes(v: v128) -> [u8; 16] {
    unsafe { core::mem::transmute(v) }
}
fn quads(v: v128) -> [u64; 2] {
    unsafe { core::mem::transmute(v) }
}
#[inline(always)]
fn low(v: v128) -> u64 {
    u64x2_extract_lane::<0>(v)
}
#[inline(always)]
fn of_low(v: u64) -> v128 {
    u64x2_replace_lane::<0>(ZERO, v)
}

/// A single as a double, a NaN's payload kept and quieted; and a double as a single, by its top.
fn widen(bits: u32) -> f64 {
    let v = f32::from_bits(bits);
    if !v.is_nan() {
        return v as f64;
    }
    f64::from_bits(((bits & 1 << 31) as u64) << 32 | 0x7ff << 52
        | ((bits | QUIET_32) as u64 & 0x7f_ffff) << 29)
}

fn narrow(v: f64) -> u32 {
    if !v.is_nan() {
        return (v as f32).to_bits();
    }
    let bits = v.to_bits();
    (bits >> 32) as u32 & 1 << 31 | 0x7fc0_0000 | (bits >> 29) as u32 & 0x7f_ffff
}

/// Rounded by MXCSR's mode, whose numbers are the x87's.
unsafe fn by_mode(m: &Machine, v: f64) -> f64 {
    rounded(v, *m.float.mxcsr >> 3)
}

/// The integer indefinite for a NaN and for what is out of range.
fn to_dword(v: f64) -> u32 {
    if v < 2147483648.0 && v > -2147483649.0 { v as i32 as u32 } else { 1 << 31 }
}

#[cfg(long)]
fn to_quadword(v: f64) -> u64 {
    if v < 9223372036854775808.0 && v >= -9223372036854775808.0 { v as i64 as u64 } else { 1 << 63 }
}

/// An integer rounded to so many bits by MXCSR's mode, so that the conversion after it rounds
/// nothing a second time.
#[cfg(long)]
unsafe fn cut_to(m: &Machine, v: i64, bits: u32) -> f64 {
    let mut magnitude = v.unsigned_abs();
    let length = 64 - magnitude.leading_zeros();
    if length > bits {
        let drop = length - bits;
        let kept = magnitude >> drop;
        let rest = magnitude - (kept << drop);
        let half = 1 << (drop - 1);
        let up = match *m.float.mxcsr >> 13 & 3 {
            0 => rest > half || rest == half && kept & 1 != 0,
            1 => v < 0 && rest != 0,
            2 => v >= 0 && rest != 0,
            _ => false,
        };
        magnitude = kept + (up as u64) << drop;
    }
    if v < 0 { -(magnitude as f64) } else { magnitude as f64 }
}

/// A result's NaN lanes made what the processor makes of these operands, the second without one
/// where the operation has one operand.
#[inline(always)]
fn mended_32(r: v128, a: v128, b: v128) -> v128 {
    let bad = f32x4_ne(r, r);
    if v128_any_true(bad) { mend_32(r, a, b, bad) } else { r }
}

#[cold]
#[inline(never)]
fn mend_32(r: v128, a: v128, b: v128, bad: v128) -> v128 {
    let quiet = u32x4_splat(QUIET_32);
    let of_b = v128_bitselect(v128_or(b, quiet), u32x4_splat(INDEFINITE_32), f32x4_ne(b, b));
    v128_bitselect(v128_bitselect(v128_or(a, quiet), of_b, f32x4_ne(a, a)), r, bad)
}

#[inline(always)]
fn mended_64(r: v128, a: v128, b: v128) -> v128 {
    let bad = f64x2_ne(r, r);
    if v128_any_true(bad) { mend_64(r, a, b, bad) } else { r }
}

#[cold]
#[inline(never)]
fn mend_64(r: v128, a: v128, b: v128, bad: v128) -> v128 {
    let quiet = u64x2_splat(QUIET_64);
    let of_b = v128_bitselect(v128_or(b, quiet), u64x2_splat(INDEFINITE_64), f64x2_ne(b, b));
    v128_bitselect(v128_bitselect(v128_or(a, quiet), of_b, f64x2_ne(a, a)), r, bad)
}

#[inline(always)]
fn mended_low_32(r: f32, a: f32, b: f32) -> f32 {
    if !r.is_nan() { r } else if a.is_nan() { f32::from_bits(a.to_bits() | QUIET_32) }
        else if b.is_nan() { f32::from_bits(b.to_bits() | QUIET_32) }
        else { f32::from_bits(INDEFINITE_32) }
}

#[inline(always)]
fn mended_low_64(r: f64, a: f64, b: f64) -> f64 {
    if !r.is_nan() { r } else if a.is_nan() { f64::from_bits(a.to_bits() | QUIET_64) }
        else if b.is_nan() { f64::from_bits(b.to_bits() | QUIET_64) }
        else { f64::from_bits(INDEFINITE_64) }
}

unsafe fn vector(m: &Machine, of: u8) -> *mut v128 {
    (m.float.xmm as *mut v128).add((of & 15) as usize)
}

unsafe fn mm(m: &Machine, of: u8) -> *mut u64 {
    m.float.registers.add((of & 7) as usize * 16) as *mut u64
}

/// A register's value, one of MMX with zeros above it.
#[inline(always)]
unsafe fn held(m: &Machine, of: u8) -> v128 {
    match kind(of) {
        XMM => *vector(m, of),
        MM => of_low(*mm(m, of)),
        _ => of_low(m.reg(number(of)) as u64),
    }
}

/// Those that take sixteen bytes wherever they lie; long mode faults any other off its alignment.
fn anywhere(op: u16) -> bool {
    matches!(op, MOVUPS | MOVUPD | MOVDQU | LDDQU | PCMPESTRI..=PCMPISTRM)
}

unsafe fn aligned(m: &mut Machine, at: W, op: u16) -> Ran {
    if WIDE && at & 15 != 0 && !anywhere(op) { Err(m.fault(13)) } else { Ok(()) }
}

/// The operand in memory, `size` bytes with zeros above them.
#[inline(always)]
unsafe fn read(m: &mut Machine, r: &Record, op: u16, size: u32) -> Ran<v128> {
    let at = r.address();
    if size == 16 {
        aligned(m, at, op)?;
    }
    if !m.readable(at, size, READS) {
        return Err(m.fault(13));
    }
    Ok(match size {
        16 if !Machine::across(at, 16) => v128_load(m.at(at) as *const v128),
        16 => u64x2(m.load64(at), m.load64(at.wrapping_add(8))),
        8 => of_low(m.load64(at)),
        4 => of_low(m.load32(at) as u64),
        2 => of_low(m.load16(at) as u64),
        _ => of_low(m.load8(at) as u64),
    })
}

#[inline(always)]
unsafe fn write(m: &mut Machine, r: &Record, op: u16, size: u32, v: v128) -> Ran {
    let at = r.address();
    if size == 16 {
        aligned(m, at, op)?;
    }
    match m.writable(at, size) {
        0 => {}
        why => return Err(why),
    }
    match size {
        16 if !Machine::across(at, 16) => v128_store(m.at(at) as *mut v128, v),
        16 => {
            m.store64(at, low(v));
            m.store64(at.wrapping_add(8), u64x2_extract_lane::<1>(v));
        }
        8 => m.store64(at, low(v)),
        4 => m.store32(at, low(v) as u32),
        2 => m.store16(at, low(v) as u32),
        _ => m.store8(at, low(v) as u32),
    }
    Ok(())
}

/// The second operand: of memory as many bytes as it has, a register whole.
#[inline(always)]
unsafe fn source(m: &mut Machine, r: &Record, op: u16) -> Ran<v128> {
    if kind(r.b) == MEM { read(m, r, op, r.size_b()) } else { Ok(held(m, r.b)) }
}

/// Into a register: one of MMX holds no exact integer from then on, a general one has zeros above.
#[inline(always)]
unsafe fn put(m: &mut Machine, of: u8, v: v128) {
    match kind(of) {
        XMM => *vector(m, of) = v,
        MM => {
            *mm(m, of) = low(v);
            *m.exact_marks &= !(1 << (of & 7));
        }
        _ => m.set_reg(number(of), low(v) as W),
    }
}

/// The operations of two operands lane by lane, of which one of MMX is one on the low halves.
#[inline(always)]
fn by_lanes(op: u16, a: v128, b: v128) -> Option<v128> {
    let min = |less: v128| v128_bitselect(a, b, less);
    Some(match op {
        PADDB => i8x16_add(a, b),
        PADDW => i16x8_add(a, b),
        PADDD => i32x4_add(a, b),
        PADDQ => i64x2_add(a, b),
        PADDSB => i8x16_add_sat(a, b),
        PADDSW => i16x8_add_sat(a, b),
        PADDUSB => u8x16_add_sat(a, b),
        PADDUSW => u16x8_add_sat(a, b),
        PSUBB => i8x16_sub(a, b),
        PSUBW => i16x8_sub(a, b),
        PSUBD => i32x4_sub(a, b),
        PSUBQ => i64x2_sub(a, b),
        PSUBSB => i8x16_sub_sat(a, b),
        PSUBSW => i16x8_sub_sat(a, b),
        PSUBUSB => u8x16_sub_sat(a, b),
        PSUBUSW => u16x8_sub_sat(a, b),
        PCMPEQB => i8x16_eq(a, b),
        PCMPEQW => i16x8_eq(a, b),
        PCMPEQD => i32x4_eq(a, b),
        PCMPEQQ => i64x2_eq(a, b),
        PCMPGTB => i8x16_gt(a, b),
        PCMPGTW => i16x8_gt(a, b),
        PCMPGTD => i32x4_gt(a, b),
        PCMPGTQ => i64x2_gt(a, b),
        PMULLW => i16x8_mul(a, b),
        PMULLD => i32x4_mul(a, b),
        PMINUB => u8x16_min(a, b),
        PMAXUB => u8x16_max(a, b),
        PMINSW => i16x8_min(a, b),
        PMAXSW => i16x8_max(a, b),
        PMINSB => i8x16_min(a, b),
        PMAXSB => i8x16_max(a, b),
        PMINSD => i32x4_min(a, b),
        PMAXSD => i32x4_max(a, b),
        PMINUW => u16x8_min(a, b),
        PMAXUW => u16x8_max(a, b),
        PMINUD => u32x4_min(a, b),
        PMAXUD => u32x4_max(a, b),
        PAVGB => u8x16_avgr(a, b),
        PAVGW => u16x8_avgr(a, b),
        PMADDWD => i32x4_dot_i16x8(a, b),
        PMULHW => i16x8_shuffle::<1, 3, 5, 7, 9, 11, 13, 15>(i32x4_extmul_low_i16x8(a, b),
            i32x4_extmul_high_i16x8(a, b)),
        PMULHUW => i16x8_shuffle::<1, 3, 5, 7, 9, 11, 13, 15>(u32x4_extmul_low_u16x8(a, b),
            u32x4_extmul_high_u16x8(a, b)),
        PMULUDQ => i64x2_mul(v128_and(a, LOW_DWORDS), v128_and(b, LOW_DWORDS)),
        PMULDQ => i64x2_extmul_low_i32x4(i32x4_shuffle::<0, 2, 0, 2>(a, a),
            i32x4_shuffle::<0, 2, 0, 2>(b, b)),
        PSADBW => {
            let apart = u8x16_sub(u8x16_max(a, b), u8x16_min(a, b));
            let sums = u32x4_extadd_pairwise_u16x8(u16x8_extadd_pairwise_u8x16(apart));
            i64x2_add(v128_and(sums, LOW_DWORDS), u64x2_shr(sums, 32))
        }
        ANDPS | ANDPD | PAND => v128_and(a, b),
        ANDNPS | ANDNPD | PANDN => v128_andnot(b, a),
        ORPS | ORPD | POR => v128_or(a, b),
        XORPS | XORPD | PXOR => v128_xor(a, b),
        PMULHRSW => {
            // The one product past the range wraps to the least, where wasm's saturates.
            let least = i16x8_splat(i16::MIN);
            v128_xor(i16x8_q15mulr_sat(a, b),
                v128_and(i16x8_eq(a, least), i16x8_eq(b, least)))
        }
        PMADDUBSW => {
            let even = i16x8_mul(v128_and(a, u16x8_splat(0xff)), i16x8_shr(i16x8_shl(b, 8), 8));
            i16x8_add_sat(even, i16x8_mul(u16x8_shr(a, 8), i16x8_shr(b, 8)))
        }
        PSIGNB => v128_andnot(v128_bitselect(i8x16_neg(a), a, i8x16_lt(b, ZERO)), i8x16_eq(b, ZERO)),
        PSIGNW => v128_andnot(v128_bitselect(i16x8_neg(a), a, i16x8_lt(b, ZERO)),
            i16x8_eq(b, ZERO)),
        PSIGND => v128_andnot(v128_bitselect(i32x4_neg(a), a, i32x4_lt(b, ZERO)),
            i32x4_eq(b, ZERO)),
        PABSB => i8x16_abs(b),
        PABSW => i16x8_abs(b),
        PABSD => i32x4_abs(b),
        PUNPCKLBW => i8x16_shuffle::<0, 16, 1, 17, 2, 18, 3, 19, 4, 20, 5, 21, 6, 22, 7, 23>(a, b),
        PUNPCKLWD => i16x8_shuffle::<0, 8, 1, 9, 2, 10, 3, 11>(a, b),
        PUNPCKLDQ | UNPCKLPS => i32x4_shuffle::<0, 4, 1, 5>(a, b),
        PUNPCKLQDQ | UNPCKLPD => i64x2_shuffle::<0, 2>(a, b),
        PUNPCKHBW => i8x16_shuffle::<8, 24, 9, 25, 10, 26, 11, 27, 12, 28, 13, 29, 14, 30, 15, 31>(a,
            b),
        PUNPCKHWD => i16x8_shuffle::<4, 12, 5, 13, 6, 14, 7, 15>(a, b),
        PUNPCKHDQ | UNPCKHPS => i32x4_shuffle::<2, 6, 3, 7>(a, b),
        PUNPCKHQDQ | UNPCKHPD => i64x2_shuffle::<1, 3>(a, b),
        PACKSSWB => i8x16_narrow_i16x8(a, b),
        PACKUSWB => u8x16_narrow_i16x8(a, b),
        PACKSSDW => i16x8_narrow_i32x4(a, b),
        PACKUSDW => u16x8_narrow_i32x4(a, b),
        PSHUFB => i8x16_swizzle(a, v128_and(b, u8x16_splat(0x8f))),
        PHADDW | PHADDSW | PHSUBW | PHSUBSW => {
            let first = i16x8_shuffle::<0, 2, 4, 6, 8, 10, 12, 14>(a, b);
            let second = i16x8_shuffle::<1, 3, 5, 7, 9, 11, 13, 15>(a, b);
            match op {
                PHADDW => i16x8_add(first, second),
                PHADDSW => i16x8_add_sat(first, second),
                PHSUBW => i16x8_sub(first, second),
                _ => i16x8_sub_sat(first, second),
            }
        }
        PHADDD | PHSUBD => {
            let first = i32x4_shuffle::<0, 2, 4, 6>(a, b);
            let second = i32x4_shuffle::<1, 3, 5, 7>(a, b);
            if op == PHADDD { i32x4_add(first, second) } else { i32x4_sub(first, second) }
        }
        // The operand chosen, bit for bit: a signalling NaN goes through as it is.
        MINPS => min(f32x4_lt(a, b)),
        MINPD => min(f64x2_lt(a, b)),
        MAXPS => min(f32x4_gt(a, b)),
        MAXPD => min(f64x2_gt(a, b)),
        ADDPS => mended_32(f32x4_add(a, b), a, b),
        SUBPS => mended_32(f32x4_sub(a, b), a, b),
        MULPS => mended_32(f32x4_mul(a, b), a, b),
        DIVPS => mended_32(f32x4_div(a, b), a, b),
        ADDPD => mended_64(f64x2_add(a, b), a, b),
        SUBPD => mended_64(f64x2_sub(a, b), a, b),
        MULPD => mended_64(f64x2_mul(a, b), a, b),
        DIVPD => mended_64(f64x2_div(a, b), a, b),
        SQRTPS => mended_32(f32x4_sqrt(b), b, ZERO),
        SQRTPD => mended_64(f64x2_sqrt(b), b, ZERO),
        RSQRTPS => mended_32(f32x4_div(f32x4_splat(1.0), f32x4_sqrt(b)), b, ZERO),
        RCPPS => mended_32(f32x4_div(f32x4_splat(1.0), b), b, ZERO),
        HADDPS | HSUBPS => {
            let first = i32x4_shuffle::<0, 2, 4, 6>(a, b);
            let second = i32x4_shuffle::<1, 3, 5, 7>(a, b);
            mended_32(if op == HADDPS { f32x4_add(first, second) }
                else { f32x4_sub(first, second) }, first, second)
        }
        HADDPD | HSUBPD => {
            let (first, second) = (i64x2_shuffle::<0, 2>(a, b), i64x2_shuffle::<1, 3>(a, b));
            mended_64(if op == HADDPD { f64x2_add(first, second) }
                else { f64x2_sub(first, second) }, first, second)
        }
        ADDSUBPS => mended_32(i32x4_shuffle::<0, 5, 2, 7>(f32x4_sub(a, b), f32x4_add(a, b)), a, b),
        ADDSUBPD => mended_64(i64x2_shuffle::<0, 3>(f64x2_sub(a, b), f64x2_add(a, b)), a, b),
        MOVSLDUP => i32x4_shuffle::<0, 0, 2, 2>(b, b),
        MOVSHDUP => i32x4_shuffle::<1, 1, 3, 3>(b, b),
        MOVDDUP => i64x2_shuffle::<0, 0>(b, b),
        PMOVSXBW => i16x8_extend_low_i8x16(b),
        PMOVSXBD => i32x4_extend_low_i16x8(i16x8_extend_low_i8x16(b)),
        PMOVSXBQ => i64x2_extend_low_i32x4(i32x4_extend_low_i16x8(i16x8_extend_low_i8x16(b))),
        PMOVSXWD => i32x4_extend_low_i16x8(b),
        PMOVSXWQ => i64x2_extend_low_i32x4(i32x4_extend_low_i16x8(b)),
        PMOVSXDQ => i64x2_extend_low_i32x4(b),
        PMOVZXBW => u16x8_extend_low_u8x16(b),
        PMOVZXBD => u32x4_extend_low_u16x8(u16x8_extend_low_u8x16(b)),
        PMOVZXBQ => u64x2_extend_low_u32x4(u32x4_extend_low_u16x8(u16x8_extend_low_u8x16(b))),
        PMOVZXWD => u32x4_extend_low_u16x8(b),
        PMOVZXWQ => u64x2_extend_low_u32x4(u32x4_extend_low_u16x8(b)),
        PMOVZXDQ => u64x2_extend_low_u32x4(b),
        PHMINPOSUW => {
            // The least word and where it first is.
            let all = words(b);
            let at = (1..8).fold(0, |at, k| if all[k] < all[at] { k } else { at });
            of_low(all[at] as u64 | (at as u64) << 16)
        }
        _ => return None,
    })
}

/// Of MMX: the operation on two low halves, by the one of whole registers.
fn by_halves(op: u16, a: v128, b: v128) -> Option<v128> {
    match op {
        // The high dwords are moved down, to be unpacked as the low ones are.
        PUNPCKHBW => by_lanes(PUNPCKLBW, u64x2_shr(a, 32), u64x2_shr(b, 32)),
        PUNPCKHWD => by_lanes(PUNPCKLWD, u64x2_shr(a, 32), u64x2_shr(b, 32)),
        PUNPCKHDQ => by_lanes(PUNPCKLDQ, u64x2_shr(a, 32), u64x2_shr(b, 32)),
        // What makes one element of two takes both operands as one register.
        PACKSSWB | PACKUSWB | PACKSSDW | PHADDW | PHADDSW | PHSUBW | PHSUBSW | PHADDD | PHSUBD => {
            let both = i64x2_shuffle::<0, 2>(a, b);
            by_lanes(op, both, both)
        }
        PSHUFB => by_lanes(op, a, v128_and(b, u8x16_splat(0x87))),
        _ => by_lanes(op, a, b),
    }
}

/// Every element shifted by one count, which past its bits leaves zeros or the sign's.
fn shifted(op: u16, v: v128, by: u64) -> v128 {
    let bits = match op {
        PSLLW | PSRLW | PSRAW => 16,
        PSLLD | PSRLD | PSRAD => 32,
        _ => 64,
    };
    let past = by >= bits;
    let by = if past { bits as u32 - 1 } else { by as u32 };
    match op {
        PSRAW => i16x8_shr(v, by),
        PSRAD => i32x4_shr(v, by),
        _ if past => ZERO,
        PSLLW => i16x8_shl(v, by),
        PSLLD => i32x4_shl(v, by),
        PSLLQ => i64x2_shl(v, by),
        PSRLW => u16x8_shr(v, by),
        PSRLD => u32x4_shr(v, by),
        _ => u64x2_shr(v, by),
    }
}

/// The bytes from `from` on, zeros past either end.
fn moved(v: v128, from: i32) -> v128 {
    i8x16_swizzle(v, i8x16_add(EACH_BYTE, i8x16_splat(from.clamp(-16, 16) as i8)))
}

/// A compare's lanes, all ones where it holds.
macro_rules! compared { ($how:expr, $a:expr, $b:expr, $eq:ident, $lt:ident, $le:ident) => {{
    let (a, b, how) = ($a, $b, $how);
    let holds = match how & 3 {
        0 => $eq(a, b),
        1 => $lt(a, b),
        2 => $le(a, b),
        _ => v128_not(v128_and($eq(a, a), $eq(b, b))),
    };
    if how & 4 != 0 { v128_not(holds) } else { holds }
}}; }

fn compared_32(how: u32, a: v128, b: v128) -> v128 {
    compared!(how, a, b, f32x4_eq, f32x4_lt, f32x4_le)
}

fn compared_64(how: u32, a: v128, b: v128) -> v128 {
    compared!(how, a, b, f64x2_eq, f64x2_lt, f64x2_le)
}

/// Rounded to an integer by the immediate's mode, or by MXCSR's where it says so.
unsafe fn rounded_by(m: &Machine, how: u32, v: f64) -> f64 {
    if how & 4 != 0 { by_mode(m, v) } else { rounded(v, (how & 3) << 10) }
}

/// The products the immediate's high bits choose, summed in pairs in the processor's order, which
/// two NaNs show, into the lanes its low bits choose.
fn dot_product(op: u16, a: v128, b: v128, how: u32) -> v128 {
    if op == DPPD {
        let chosen = |bits: u32| i64x2_ne(v128_and(u64x2_splat(bits as u64), u64x2(1, 2)), ZERO);
        let p = v128_and(mended_64(f64x2_mul(a, b), a, b), chosen(how >> 4));
        let other = i64x2_shuffle::<1, 0>(p, p);
        return v128_and(mended_64(f64x2_add(p, other), p, other), chosen(how));
    }
    let chosen = |bits: u32| i32x4_ne(v128_and(u32x4_splat(bits), u32x4(1, 2, 4, 8)), ZERO);
    let p = v128_and(mended_32(f32x4_mul(a, b), a, b), chosen(how >> 4));
    let other = i32x4_shuffle::<1, 0, 3, 2>(p, p);
    let sums = mended_32(f32x4_add(other, p), other, p);
    let across = i32x4_shuffle::<2, 3, 0, 1>(sums, sums);
    v128_and(mended_32(f32x4_add(sums, across), sums, across), chosen(how))
}

/// A string compare's: how it reads its operands' elements.
struct Strings {
    how: u32,
    count: u32,
}

impl Strings {
    fn element(&self, v: &[u8; 16], k: u32) -> i32 {
        let k = k as usize;
        match self.how & 3 {
            0 => v[k] as i32,
            2 => v[k] as i8 as i32,
            1 => u16::from_le_bytes([v[2 * k], v[2 * k + 1]]) as i32,
            _ => i16::from_le_bytes([v[2 * k], v[2 * k + 1]]) as i32,
        }
    }

    /// Valid elements: up to a zero one, or as many as a register's magnitude.
    fn length(&self, v: &[u8; 16], given: Option<W>) -> u32 {
        match given {
            #[cfg(long)]
            Some(length) => (length as i64).unsigned_abs().min(self.count as u64) as u32,
            #[cfg(not(long))]
            Some(length) => (length as i32).unsigned_abs().min(self.count),
            None => (0..self.count).find(|&k| self.element(v, k) == 0).unwrap_or(self.count),
        }
    }

    /// A bit for each element of the second that the immediate asks for, and the flags.
    fn compare(&self, a: v128, b: v128, given: Option<(W, W)>) -> (u32, u32) {
        let (a, b) = (bytes(a), bytes(b));
        let la = self.length(&a, given.map(|both| both.0));
        let lb = self.length(&b, given.map(|both| both.1));
        let (count, all) = (self.count, (1u32 << self.count) - 1);
        let mut result = 0;
        for j in 0..count {
            let bit = match self.how >> 2 & 3 {
                // Equal to any, and within any of the ranges, a pair's ends.
                0 => j < lb && (0..la).any(|i| self.element(&a, i) == self.element(&b, j)),
                1 => j < lb && (0..la / 2).any(|i| {
                    let y = self.element(&b, j);
                    y >= self.element(&a, 2 * i) && y <= self.element(&a, 2 * i + 1)
                }),
                2 => if j >= la || j >= lb { j >= la && j >= lb }
                    else { self.element(&a, j) == self.element(&b, j) },
                // The first from here on in the second, as far as the operand goes.
                _ => (0..la.min(count - j)).all(|i| i + j < lb
                    && self.element(&a, i) == self.element(&b, i + j)),
            };
            result |= (bit as u32) << j;
        }
        result = match self.how >> 4 & 3 {
            1 => !result & all,
            3 => (result ^ (1 << lb) - 1) & all,
            _ => result,
        };
        let flag = |holds: bool, flag: u32| if holds { flag } else { 0 };
        (result, flag(result != 0, CF) | flag(lb < count, ZF) | flag(la < count, SF)
            | flag(result & 1 != 0, OF))
    }
}

/// `pcmpestri` and the rest: the place of a bit in `ecx`, or the bits or a mask of the elements in
/// the first vector register.
unsafe fn compare_strings(m: &mut Machine, r: &Record, op: u16, a: v128, b: v128) {
    let how = r.imm as u32;
    let count = if how & 1 != 0 { 8 } else { 16 };
    // Without REX.W the lengths are dwords.
    let given = matches!(op, PCMPESTRI | PCMPESTRM).then(|| {
        let of = |k: u32| {
            #[cfg(long)]
            if !r.says(QUADWORD) {
                return m.reg(k) as u32 as i32 as i64 as W;
            }
            m.reg(k)
        };
        (of(0), of(2))
    });
    let (result, made) = Strings { how, count }.compare(a, b, given);
    m.flags = m.flags & !ARITH | made;
    if matches!(op, PCMPESTRI | PCMPISTRI) {
        m.set_reg(1, if result == 0 { count } else if how & 0x40 != 0 { 31 - result.leading_zeros() }
            else { result.trailing_zeros() } as W);
        return;
    }
    let bits = of_low(result as u64);
    *(m.float.xmm as *mut v128) = if how & 0x40 == 0 {
        bits
    } else if count == 8 {
        let own = u16x8(1, 2, 4, 8, 16, 32, 64, 128);
        i16x8_eq(v128_and(i16x8_shuffle::<0, 0, 0, 0, 0, 0, 0, 0>(bits, bits), own), own)
    } else {
        let own = u8x16(1, 2, 4, 8, 16, 32, 64, 128, 1, 2, 4, 8, 16, 32, 64, 128);
        let each = i8x16_shuffle::<0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1>(bits, bits);
        i8x16_eq(v128_and(each, own), own)
    };
}

/// One element of a vector, `size` bytes of it, by an immediate that wraps in it.
fn element(v: v128, size: u32, k: u32) -> u64 {
    match size {
        1 => bytes(v)[(k & 15) as usize] as u64,
        2 => words(v)[(k & 7) as usize] as u64,
        4 => dwords(v)[(k & 3) as usize] as u64,
        _ => quads(v)[(k & 1) as usize],
    }
}

/// The same put there.
fn with_element(v: v128, size: u32, k: u32, to: u64) -> v128 {
    let mut all = bytes(v);
    let at = (k & 16 / size - 1) * size;
    for j in 0..size {
        all[(at + j) as usize] = (to >> (8 * j)) as u8;
    }
    unsafe { core::mem::transmute(all) }
}

/// The scalar arithmetic: the low lane of the first operand is the result's, the rest stays.
#[inline(always)]
unsafe fn low_lane(m: &mut Machine, r: &Record, op: u16) -> Ran {
    let b = source(m, r, op)?;
    let to = vector(m, r.a);
    let a = *to;
    if r.size_a() == 4 {
        let (x, y) = (f32x4_extract_lane::<0>(a), f32x4_extract_lane::<0>(b));
        let v = match op {
            ADDSS => mended_low_32(x + y, x, y),
            SUBSS => mended_low_32(x - y, x, y),
            MULSS => mended_low_32(x * y, x, y),
            DIVSS => mended_low_32(x / y, x, y),
            MINSS => return Ok(*to = if x < y { a } else { i32x4_shuffle::<4, 1, 2, 3>(a, b) }),
            MAXSS => return Ok(*to = if x > y { a } else { i32x4_shuffle::<4, 1, 2, 3>(a, b) }),
            SQRTSS => mended_low_32(f32x4_extract_lane::<0>(f32x4_sqrt(b)), y, 0.0),
            RSQRTSS => mended_low_32(1.0 / f32x4_extract_lane::<0>(f32x4_sqrt(b)), y, 0.0),
            _ => mended_low_32(1.0 / y, y, 0.0),
        };
        *to = f32x4_replace_lane::<0>(a, v);
    } else {
        let (x, y) = (f64x2_extract_lane::<0>(a), f64x2_extract_lane::<0>(b));
        let v = match op {
            ADDSD => mended_low_64(x + y, x, y),
            SUBSD => mended_low_64(x - y, x, y),
            MULSD => mended_low_64(x * y, x, y),
            DIVSD => mended_low_64(x / y, x, y),
            MINSD => return Ok(*to = if x < y { a } else { i64x2_shuffle::<2, 1>(a, b) }),
            MAXSD => return Ok(*to = if x > y { a } else { i64x2_shuffle::<2, 1>(a, b) }),
            _ => mended_low_64(sqrt(y), y, 0.0),
        };
        *to = f64x2_replace_lane::<0>(a, v);
    }
    Ok(())
}

/// Two halves of a register or of memory, the other half staying.
unsafe fn move_half(m: &mut Machine, r: &Record, op: u16, high: bool) -> Ran {
    if kind(r.a) == MEM {
        let v = held(m, r.b);
        return write(m, r, op, 8, if high { i64x2_shuffle::<1, 1>(v, v) } else { v });
    }
    // Between registers it is the other half that is taken.
    let from_register = kind(r.b) != MEM;
    let b = source(m, r, op)?;
    let b = if from_register && !high { i64x2_shuffle::<1, 1>(b, b) } else { b };
    let a = held(m, r.a);
    put(m, r.a, if high { i64x2_shuffle::<0, 2>(a, b) } else { i64x2_shuffle::<2, 1>(a, b) });
    Ok(())
}

unsafe fn convert(m: &mut Machine, r: &Record, op: u16) -> Ran {
    let b = source(m, r, op)?;
    let mode = matches!(op, CVTSS2SI | CVTSD2SI | CVTPS2DQ | CVTPD2DQ | CVTPS2PI | CVTPD2PI);
    let whole = |v: f64| if mode { by_mode(m, v) } else { trunc(v) };
    let singles = dwords(b);
    let double = |k: usize| f64::from_bits(quads(b)[k]);
    let v = match op {
        CVTSI2SS | CVTSI2SD => {
            #[cfg(long)]
            if r.size_b() == 8 {
                let v = low(b) as i64;
                let a = held(m, r.a);
                let v = if op == CVTSI2SS { with_element(a, 4, 0, narrow(cut_to(m, v, 24)) as u64) }
                    else { with_element(a, 8, 0, cut_to(m, v, 53).to_bits()) };
                put(m, r.a, v);
                return Ok(());
            }
            let v = low(b) as u32 as i32;
            let a = held(m, r.a);
            if op == CVTSI2SS { f32x4_replace_lane::<0>(a, v as f32) }
                else { f64x2_replace_lane::<0>(a, v as f64) }
        }
        CVTSS2SI | CVTTSS2SI | CVTSD2SI | CVTTSD2SI => {
            let v = whole(if matches!(op, CVTSS2SI | CVTTSS2SI) { widen(singles[0]) }
                else { double(0) });
            #[cfg(long)]
            if r.size_a() == 8 {
                put(m, r.a, of_low(to_quadword(v)));
                return Ok(());
            }
            of_low(to_dword(v) as u64)
        }
        CVTSS2SD => with_element(held(m, r.a), 8, 0, widen(singles[0]).to_bits()),
        CVTSD2SS => with_element(held(m, r.a), 4, 0, narrow(double(0)) as u64),
        CVTDQ2PS => f32x4_convert_i32x4(b),
        CVTPS2PD => u64x2(widen(singles[0]).to_bits(), widen(singles[1]).to_bits()),
        CVTPD2PS => of_dwords([narrow(double(0)), narrow(double(1)), 0, 0]),
        CVTPS2DQ | CVTTPS2DQ => of_dwords(singles.map(|v| to_dword(whole(widen(v))))),
        CVTPD2DQ | CVTTPD2DQ | CVTPD2PI | CVTTPD2PI => of_dwords([to_dword(whole(double(0))),
            to_dword(whole(double(1))), 0, 0]),
        CVTPS2PI | CVTTPS2PI => of_dwords([to_dword(whole(widen(singles[0]))),
            to_dword(whole(widen(singles[1]))), 0, 0]),
        CVTPI2PS => i64x2_shuffle::<0, 3>(f32x4_convert_i32x4(b), held(m, r.a)),
        _ => f64x2_convert_low_i32x4(b),
    };
    put(m, r.a, v);
    Ok(())
}

/// Those with an immediate, of the first operand and the second.
unsafe fn chosen(m: &Machine, op: u16, a: v128, b: v128, how: u32, halves: bool) -> Option<v128> {
    let at = |k: u32| (how >> (2 * k) & 3) as usize;
    Some(match op {
        PSHUFD => {
            let v = dwords(b);
            of_dwords([v[at(0)], v[at(1)], v[at(2)], v[at(3)]])
        }
        PSHUFLW | PSHUFW => {
            let v = words(b);
            of_words([v[at(0)], v[at(1)], v[at(2)], v[at(3)], v[4], v[5], v[6], v[7]])
        }
        PSHUFHW => {
            let v = words(b);
            of_words([v[0], v[1], v[2], v[3], v[4 + at(0)], v[4 + at(1)], v[4 + at(2)],
                v[4 + at(3)]])
        }
        SHUFPS => {
            let (a, b) = (dwords(a), dwords(b));
            of_dwords([a[at(0)], a[at(1)], b[at(2)], b[at(3)]])
        }
        SHUFPD => u64x2(quads(a)[how as usize & 1], quads(b)[how as usize >> 1 & 1]),
        CMPPS => compared_32(how, a, b),
        CMPPD => compared_64(how, a, b),
        CMPSS => i32x4_shuffle::<4, 1, 2, 3>(a, compared_32(how, a, b)),
        CMPSD => i64x2_shuffle::<2, 1>(a, compared_64(how, a, b)),
        ROUNDPS | ROUNDSS => {
            let each = dwords(b).map(|v| rounded_by(m, how, widen(v)) as f32);
            let made = mended_32(core::mem::transmute::<[f32; 4], v128>(each), b, ZERO);
            if op == ROUNDPS { made } else { i32x4_shuffle::<4, 1, 2, 3>(a, made) }
        }
        ROUNDPD | ROUNDSD => {
            let [x, y] = quads(b).map(|v| rounded_by(m, how, f64::from_bits(v)));
            let made = mended_64(f64x2(x, y), b, ZERO);
            if op == ROUNDPD { made } else { i64x2_shuffle::<2, 1>(a, made) }
        }
        BLENDPS | BLENDPD | PBLENDW => {
            let element = match op { BLENDPS => 4, BLENDPD => 8, _ => 2 };
            (0..16 / element).filter(|k| how >> k & 1 != 0)
                .fold(a, |v, k| with_element(v, element, k, self::element(b, element, k)))
        }
        PALIGNR if halves => moved(i64x2_shuffle::<0, 2>(b, a), how as i32),
        PALIGNR => v128_or(moved(b, how as i32), moved(a, how as i32 - 16)),
        DPPS | DPPD => dot_product(op, a, b, how),
        MPSADBW => {
            let (a, b) = (bytes(a), bytes(b));
            let (from, block) = (how as usize & 4, (how as usize & 3) * 4);
            of_words(core::array::from_fn(|k| (0..4)
                .map(|j| a[from + k + j].abs_diff(b[block + j]) as u16).sum()))
        }
        _ => return None,
    })
}

#[inline(always)]
unsafe fn one(m: &mut Machine, r: &Record, op: u16) -> Ran {
    match op {
        MOVAPS..=MOVNTDQA => {
            // Whole registers, either way.
            if kind(r.a) == MEM {
                let v = held(m, r.b);
                return write(m, r, op, 16, v);
            }
            let v = source(m, r, op)?;
            put(m, r.a, v);
        }
        MOVSS | MOVSD => {
            let size = r.size_a();
            if kind(r.a) == MEM {
                let v = held(m, r.b);
                return write(m, r, op, size, v);
            }
            // From memory with zeros above, between registers the low lane alone.
            let b = source(m, r, op)?;
            let v = if kind(r.b) == MEM { b } else if size == 4 {
                i32x4_shuffle::<4, 1, 2, 3>(held(m, r.a), b)
            } else {
                i64x2_shuffle::<2, 1>(held(m, r.a), b)
            };
            put(m, r.a, v);
        }
        ADDSS | ADDSD | SUBSS | SUBSD | MULSS | MULSD | DIVSS | DIVSD | SQRTSS | SQRTSD | MINSS
            | MINSD | MAXSS | MAXSD | RSQRTSS | RCPSS => low_lane(m, r, op)?,
        COMISS | UCOMISS | COMISD | UCOMISD => {
            let b = source(m, r, op)?;
            let a = held(m, r.a);
            let (x, y) = if matches!(op, COMISS | UCOMISS) {
                (f32x4_extract_lane::<0>(a) as f64, f32x4_extract_lane::<0>(b) as f64)
            } else {
                (f64x2_extract_lane::<0>(a), f64x2_extract_lane::<0>(b))
            };
            let made = if x.is_nan() || y.is_nan() { ZF | PF | CF } else if x == y { ZF }
                else if x < y { CF } else { 0 };
            m.flags = m.flags & !ARITH | made;
        }
        MOVLPS | MOVLPD => move_half(m, r, op, false)?,
        MOVHPS | MOVHPD => move_half(m, r, op, true)?,
        MOVD | MOVQ => {
            // A vector register is named whole.
            let size = r.size_a().min(r.size_b());
            if kind(r.a) == MEM {
                let v = held(m, r.b);
                write(m, r, op, size, v)?;
            } else {
                let v = low(source(m, r, op)?);
                put(m, r.a, of_low(if size == 4 { v as u32 as u64 } else { v }));
            }
        }
        MOVNTQ => {
            let v = held(m, r.b);
            write(m, r, op, 8, v)?;
        }
        MOVQ2DQ | MOVDQ2Q => {
            let v = held(m, r.b);
            put(m, r.a, of_low(low(v)));
        }
        CVTSI2SS..=CVTPD2DQ | CVTPS2PI..=CVTPI2PD => convert(m, r, op)?,
        PSLLW..=PSRAD => {
            // Of a count in memory the low eight bytes count, of sixteen aligned as any.
            let by = if kind(r.b) == IMM {
                r.imm as u64
            } else if kind(r.b) == MEM {
                if r.size_b() == 16 {
                    aligned(m, r.address(), op)?;
                }
                low(read(m, r, op, 8)?)
            } else {
                low(held(m, r.b))
            };
            let v = shifted(op, held(m, r.a), by);
            put(m, r.a, v);
        }
        PSLLDQ | PSRLDQ => {
            let by = r.imm as i32;
            let v = moved(held(m, r.a), if op == PSRLDQ { by } else { -by });
            put(m, r.a, v);
        }
        PMOVMSKB => {
            let v = held(m, r.b);
            let mask = u8x16_bitmask(v) as u64;
            m.set_reg(number(r.a), mask as W);
        }
        MOVMSKPS | MOVMSKPD => {
            let v = held(m, r.b);
            let mask = if op == MOVMSKPS { u32x4_bitmask(v) } else { u64x2_bitmask(v) };
            m.set_reg(number(r.a), mask as W);
        }
        PEXTRB | PEXTRW | PEXTRD | EXTRACTPS => {
            // A register is written whole, zeros above.
            let size = match op {
                PEXTRB => 1,
                PEXTRW => 2,
                _ if op == PEXTRD => r.size_a(),
                _ => 4,
            };
            let halves = kind(r.b) == MM;
            let how = r.imm as u32 & if halves { 3 } else { 15 };
            let v = of_low(element(held(m, r.b), size, how));
            if kind(r.a) == MEM {
                write(m, r, op, size, v)?;
            } else {
                m.set_reg(number(r.a), low(v) as W);
            }
        }
        PINSRB | PINSRW | PINSRD => {
            let size = match op {
                PINSRB => 1,
                PINSRW => 2,
                _ => r.size_b(),
            };
            let v = if kind(r.b) == MEM { read(m, r, op, size)? } else { held(m, r.b) };
            let how = r.imm as u32 & if kind(r.a) == MM { 3 } else { 15 };
            let v = with_element(held(m, r.a), size, how, low(v));
            put(m, r.a, v);
        }
        INSERTPS => {
            // A register's dword by the top bits, memory's only one.
            let how = r.imm as u32;
            let b = source(m, r, op)?;
            let from = if kind(r.b) == MEM { 0 } else { how >> 6 };
            let v = with_element(held(m, r.a), 4, how >> 4, element(b, 4, from));
            let v = (0..4).filter(|k| how >> k & 1 != 0).fold(v, |v, k| with_element(v, 4, k, 0));
            put(m, r.a, v);
        }
        PBLENDVB | BLENDVPS | BLENDVPD => {
            // By the top bits of the first register's elements.
            let b = source(m, r, op)?;
            let mask = *(m.float.xmm as *const v128);
            let mask = match op {
                PBLENDVB => i8x16_shr(mask, 7),
                BLENDVPS => i32x4_shr(mask, 31),
                _ => i64x2_shr(mask, 63),
            };
            let v = v128_bitselect(b, held(m, r.a), mask);
            put(m, r.a, v);
        }
        PTEST => {
            let b = source(m, r, op)?;
            let a = held(m, r.a);
            let made = if v128_any_true(v128_and(a, b)) { 0 } else { ZF }
                | if v128_any_true(v128_andnot(b, a)) { 0 } else { CF };
            m.flags = m.flags & !ARITH | made;
        }
        PCMPESTRI..=PCMPISTRM => {
            let b = source(m, r, op)?;
            let a = held(m, r.a);
            compare_strings(m, r, op, a, b);
        }
        MASKMOVDQU | MASKMOVQ => {
            // The bytes whose mask's top bit is set, at the line edi names, tested whole.
            let size = if op == MASKMOVDQU { 16 } else { 8 };
            let (v, mask) = (bytes(held(m, r.a)), u8x16_bitmask(held(m, r.b)));
            let at = m.reg(7);
            let at = if !r.short() { at } else if WIDE { at as u32 as W } else { at & 0xffff };
            let at = at.wrapping_add(r.segment_base());
            match m.writable(at, size) {
                0 => {}
                why => return Err(why),
            }
            for k in (0..size).filter(|k| mask >> k & 1 != 0) {
                m.store8(at.wrapping_add(k as W), v[k as usize] as u32);
            }
        }
        STMXCSR => {
            let v = of_low(*m.float.mxcsr as u64);
            write(m, r, op, 4, v)?;
        }
        LDMXCSR => {
            let v = read(m, r, op, 4)?;
            *m.float.mxcsr = low(v) as u32;
        }
        EMMS => {
            *m.float.top = 0;
            *m.float.empty = 0xff;
            return Ok(());
        }
        _ => {
            let halves = r.says(OF_MMX);
            let b = source(m, r, op)?;
            let a = held(m, r.a);
            let made = if halves { by_halves(op, a, b) } else { by_lanes(op, a, b) };
            let Some(v) = made.or_else(|| chosen(m, op, a, b, r.imm as u32, halves)) else {
                return Err(UNSUPPORTED);
            };
            put(m, r.a, v);
        }
    }
    if r.says(OF_MMX) {
        *m.float.top = 0;
        *m.float.empty = 0;
    }
    Ok(())
}

/// One instruction: 0, or how the run leaves.
#[inline(never)]
pub unsafe fn run(m: &mut Machine, r: &Record, op: u16) -> u32 {
    one(m, r, op).err().unwrap_or(0)
}
