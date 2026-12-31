/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! run_x87 - the x87 of the interpreter, as `ir-x87.js` models it and in its order of effects:
//! the registers doubles, a stack fault with IE and SF, C1 on a push, precision control's single
//! rounding, a NaN an operation makes the processor's negative one, and the sticky IE, ZE and UE.
//!
//! Translated code leaves some of that out unless told `precise`; here it is kept always, as code
//! met once reads it as well. A quadword `fild`'s integer lies beside the double it rounds to and
//! its register is marked, for a quadword `fistp` of it to store the eight bytes whole.

use crate::arch;
use crate::run_machine::*;
use crate::run_record::{kind, Record, MEM, ST};
use crate::tables::*;

#[link(wasm_import_module = "env")]
extern "C" {
    // The host's `Math`, as translated code's are, so that every tier computes the same.
    fn sin(v: f64) -> f64;
    fn cos(v: f64) -> f64;
    fn tan(v: f64) -> f64;
    fn atan2(y: f64, x: f64) -> f64;
    fn expm1(v: f64) -> f64;
    fn log2(v: f64) -> f64;
    fn log1p(v: f64) -> f64;
}

/// The operations of this file, and of them those that read or write the processor's flags.
pub const FIRST: u16 = FLD;
pub const LAST: u16 = FRSTOR;
pub const FLAGS_FIRST: u16 = FCOMI;
pub const FLAGS_LAST: u16 = FCMOVNU;

// The status word's.
const IE: u32 = 1;
const ZE: u32 = 1 << 2;
const UE: u32 = 1 << 4;
const FAULTED: u32 = 1 << 6;
const C0: u32 = 1 << 8;
const C1: u32 = 1 << 9;
const C2: u32 = 1 << 10;
const C3: u32 = 1 << 14;
const CONDITION: u32 = C0 | C1 | C2 | C3;
const TOP: u32 = 7 << 11;

const SIGN: u64 = 1 << 63;
const QUIET: u64 = 1 << 51;
const FRACTION: u64 = (1 << 52) - 1;
const INDEFINITE: f64 = f64::from_bits(0xfff8_0000_0000_0000);
const LN2: f64 = f64::from_bits(0x3fe6_2e42_fefa_39ef);
/// 1, log2 10, log2 e, pi, log10 2 and ln 2, as the processor's round to doubles.
const CONSTANTS: [(u16, u64); 7] = [(FLD1, 0x3ff0_0000_0000_0000), (FLDL2T, 0x400a_934f_0979_a371),
    (FLDL2E, 0x3ff7_1547_652b_82fe), (FLDPI, 0x4009_21fb_5444_2d18),
    (FLDLG2, 0x3fd3_4413_509f_79ff), (FLDLN2, 0x3fe6_2e42_fefa_39ef), (FLDZ, 0)];

type Ran<T = ()> = Result<T, u32>;

pub fn signalling(v: f64) -> bool {
    v.is_nan() && v.to_bits() & QUIET == 0
}

/// 2 to the `k`, of an exponent a double has.
fn power(k: i32) -> f64 {
    f64::from_bits(((k + 1023) as u64) << 52)
}

/// By PC 00 the double rounded to 24 bits, nearest even, in its own bits so that the range of
/// exponents stays wide.
#[inline(always)]
fn by_precision(v: f64, control: u32) -> f64 {
    if control & 0x300 != 0 || !v.is_finite() {
        return v;
    }
    let bits = v.to_bits();
    let odd = bits >> 29 & 1;
    f64::from_bits(bits.wrapping_add(odd + 0x0fff_ffff) & !0x1fff_ffff)
}

// Wasm's instruction of a double, by its vector one: the library names no other on condition, and
// the compiler makes the same of both.
macro_rules! of_double { ($($name:ident: $vector:ident;)*) => { $(
    #[inline(always)]
    pub fn $name(v: f64) -> f64 {
        arch::f64x2_extract_lane::<0>(arch::$vector(arch::f64x2_splat(v)))
    }
)* }; }
of_double! {
    nearest: f64x2_nearest;
    floor: f64x2_floor;
    ceil: f64x2_ceil;
    trunc: f64x2_trunc;
    sqrt: f64x2_sqrt;
}

/// Rounded by the control word's RC.
pub fn rounded(v: f64, control: u32) -> f64 {
    if !v.is_finite() || v == 0.0 {
        return v;
    }
    match control >> 10 & 3 {
        0 => nearest(v),
        1 => floor(v),
        2 => ceil(v),
        _ => trunc(v),
    }
}

/// The NaN of an operand, and of two the x87's choice: a quiet one over a signalling one, then the
/// larger significand, then the positive; quieted.
fn nan_of(a: f64, c: f64) -> f64 {
    let (x, y) = (a.to_bits(), c.to_bits());
    let picked = if !a.is_nan() || !c.is_nan() {
        if a.is_nan() { x } else { y }
    } else if signalling(a) != signalling(c) {
        if signalling(a) { y } else { x }
    } else if x & FRACTION != y & FRACTION {
        if x & FRACTION > y & FRACTION { x } else { y }
    } else if x & SIGN != 0 {
        y
    } else {
        x
    };
    f64::from_bits(picked | QUIET)
}

/// An operation's result, given its operands (one twice where it has one): where it is a NaN, the
/// operand's by its bits, as a call into the host carries none of them, a signalling one raising
/// IE; or the invalid operation's and IE where neither is one.
#[inline(always)]
fn answer(r: f64, a: f64, c: f64, status: &mut u32) -> f64 {
    if r.is_nan() { answer_nan(a, c, status) } else { r }
}

#[cold]
#[inline(never)]
fn answer_nan(a: f64, c: f64, status: &mut u32) -> f64 {
    let operand = a.is_nan() || c.is_nan();
    if !operand || signalling(a) || signalling(c) {
        *status |= IE;
    }
    if operand { nan_of(a, c) } else { INDEFINITE }
}

/// `fprem`, or `fprem1` which rounds to the nearest, of a finite dividend by what is neither zero
/// nor a NaN: the exact remainder, and C2 for a partial reduction, else the quotient's low bits in
/// C0, C3 and C1. The model's `remainder`, a long division of the significands eleven bits a step;
/// past a difference of 63 by the divisor times a power of two that leaves 32 and the difference
/// mod 32 of it.
fn remainder(a: f64, c: f64, nearest: bool) -> (f64, u32) {
    if a == 0.0 || c.is_infinite() {
        return (a, 0);
    }
    let parts = |v: f64| {
        let (mantissa, exponent) = (v.to_bits() & FRACTION, (v.to_bits() >> 52 & 0x7ff) as i32);
        if exponent != 0 {
            return (mantissa | 1 << 52, exponent - 1023);
        }
        let shift = mantissa.leading_zeros() as i32 - 11;
        (mantissa << shift, -1022 - shift)
    };
    let ((mut ma, ea), (mc, ec)) = (parts(a), parts(c));
    let mut n = ea - ec;
    if n < 0 {
        // The quotient of a dividend past half the divisor rounds to 1.
        return if nearest && n == -1 && a.abs() * 2.0 > c.abs() { (a - c.abs().copysign(a), C1) }
            else { (a, 0) };
    }
    let partial = n >= 64;
    if partial {
        n = 32 + (n & 31);
    }
    let e = ea - n - 52;
    let mut q = 0u64;
    loop {
        let k = n.min(11);
        ma <<= k;
        let step = ma / mc;
        q = (q << k) + step & 7;
        ma -= step * mc;
        n -= k;
        if n <= 0 {
            break;
        }
    }
    let mut sign = a;
    if nearest && !partial && (ma * 2 > mc || ma * 2 == mc && q & 1 != 0) {
        ma = mc - ma;
        q = q + 1 & 7;
        sign = -a;
    }
    let k = e.max(-1022);
    let bits = if partial { C2 } else {
        (if q & 4 != 0 { C0 } else { 0 }) | (if q & 2 != 0 { C3 } else { 0 })
            | if q & 1 != 0 { C1 } else { 0 }
    };
    ((ma as f64 * power(k) * power(e - k)).copysign(sign), bits)
}

/// Ten bytes of the extended format as a double: a NaN keeps the top of its payload, by its lowest
/// bit where that is all clear, and a zero its sign.
fn from_extended(low: u64, high: u32) -> f64 {
    let sign = ((high & 0x8000) as u64) << 48;
    if high & 0x7fff == 0x7fff {
        let fraction = low >> 11 & FRACTION;
        let special = if low & !SIGN == 0 { 0 } else { fraction.max(1) };
        return f64::from_bits(sign | 0x7ff << 52 | special);
    }
    if low == 0 {
        return f64::from_bits(sign);
    }
    let mut v = low as f64;
    let mut e = (high & 0x7fff) as i32 - 16446;
    for _ in 0..2 {
        let k = e.clamp(-1022, 1023);
        v *= power(k);
        e -= k;
    }
    if sign != 0 { -v } else { v }
}

fn to_extended(v: f64) -> (u64, u32) {
    let word = v.to_bits();
    let fraction = word & FRACTION;
    let sign = (word >> 63) as u32 * 0x8000;
    match (word >> 52 & 0x7ff) as u32 {
        0x7ff => (fraction << 11 | SIGN, sign | 0x7fff),
        0 if fraction == 0 => (0, sign),
        0 => {
            let count = fraction.leading_zeros();
            (fraction << count, sign | 15372 - count)
        }
        exponent => (fraction << 11 | SIGN, sign | exponent + 15360),
    }
}

/// The unit as an instruction has it: its words out of the state block, put back at its end.
struct Unit<'a> {
    m: &'a mut Machine,
    top: u32,
    /// A bit for each register that holds nothing, and for each whose integer lies beside it.
    empty: u32,
    exact: u32,
    status: u32,
    control: u32,
}

impl Unit<'_> {
    /// The register `k` below the top.
    #[inline(always)]
    fn place(&self, k: u32) -> u32 {
        self.top + k & 7
    }

    #[inline(always)]
    unsafe fn slot(&self, p: u32) -> *mut f64 {
        self.m.float.registers.add(p as usize * 16) as *mut f64
    }

    #[inline(always)]
    unsafe fn beside(&self, p: u32) -> *mut i64 {
        self.m.float.registers.add(p as usize * 16 + 8) as *mut i64
    }

    #[inline(always)]
    unsafe fn st(&self, k: u32) -> f64 {
        *self.slot(self.place(k))
    }

    /// Written, and held after it: one whose source was empty takes the indefinite.
    #[inline(always)]
    unsafe fn set(&mut self, k: u32, v: f64) {
        let p = self.place(k);
        *self.slot(p) = v;
        self.empty &= !(1 << p);
        self.exact &= !(1 << p);
    }

    #[inline(always)]
    unsafe fn push(&mut self, v: f64) {
        self.top = self.top.wrapping_sub(1) & 7;
        self.set(0, v);
    }

    #[inline(always)]
    fn pop(&mut self) {
        self.empty |= 1 << self.top;
        self.exact &= !(1 << self.top);
        self.top = self.top + 1 & 7;
    }

    /// The register's integer, beside it from now on.
    unsafe fn hold(&mut self, k: u32, integer: i64) {
        let p = self.place(k);
        *self.beside(p) = integer;
        self.exact |= 1 << p;
    }

    unsafe fn held(&self, k: u32) -> Option<i64> {
        let p = self.place(k);
        (self.exact >> p & 1 != 0).then(|| *self.beside(p))
    }

    /// Whether the stack faults: a source of `sources`, a bit each, is empty, or a push finds its
    /// register held. C1 is set by a push that overflows, cleared by one that does not and by an
    /// underflow, which comes first.
    #[inline(always)]
    fn guard(&mut self, sources: u32, pushes: bool) -> bool {
        let under = self.empty & (sources << self.top | sources >> (8 - self.top)) & 0xff != 0;
        let over = pushes && self.empty >> (self.top + 7 & 7) & 1 == 0;
        if under || pushes {
            self.status &= !C1;
        }
        if over && !under {
            self.status |= C1;
        }
        if under || over {
            self.status |= IE | FAULTED;
        }
        under || over
    }

    /// C3, C2 and C0 of a compare, C1 cleared; an ordered one raises IE for any NaN.
    #[inline(always)]
    fn compare(&mut self, a: f64, c: f64, ordered: bool, faulted: bool) {
        self.status &= !CONDITION;
        if a.is_nan() || c.is_nan() || faulted {
            self.status |= C3 | C2 | C0;
            if ordered || signalling(a) || signalling(c) {
                self.status |= IE;
            }
        } else {
            self.status |= if a == c { C3 } else { 0 } | if a < c { C0 } else { 0 };
        }
    }

    fn word(&self) -> u32 {
        self.status & !TOP | self.top << 11
    }

    unsafe fn may_read(&mut self, at: W, size: u32) -> Ran {
        if self.m.readable(at, size, READS) { Ok(()) } else { Err(self.m.fault(13)) }
    }

    unsafe fn may_write(&mut self, at: W, size: u32) -> Ran {
        match self.m.writable(at, size) {
            0 => Ok(()),
            why => Err(why),
        }
    }

    /// The same of more bytes than a granule of code has.
    unsafe fn may_write_across(&mut self, at: W, size: u32) -> Ran {
        self.may_write(at, size)?;
        if self.m.code_write == NOWHERE
            && (0..size).step_by(32).any(|k| self.m.code_hit(at.wrapping_add(k as W))) {
            self.m.code_write = at;
            self.m.code_write_size = size;
        }
        Ok(())
    }

    /// A float in memory: a signalling NaN raises IE and comes quiet.
    #[inline(always)]
    unsafe fn load(&mut self, at: W, size: u32) -> Ran<f64> {
        self.may_read(at, size)?;
        if size == 4 {
            let mut bits = self.m.load32(at);
            if bits & 0x7fff_ffff > 0x7f80_0000 && bits & 0x40_0000 == 0 {
                self.status |= IE;
                bits |= 0x40_0000;
            }
            return Ok(f32::from_bits(bits) as f64);
        }
        let v = f64::from_bits(self.m.load64(at));
        if signalling(v) {
            self.status |= IE;
            return Ok(f64::from_bits(v.to_bits() | QUIET));
        }
        Ok(v)
    }

    #[inline(always)]
    unsafe fn load_integer(&mut self, at: W, size: u32) -> Ran<i64> {
        self.may_read(at, size)?;
        Ok(match size {
            2 => self.m.load16(at) as u16 as i16 as i64,
            4 => self.m.load32(at) as i32 as i64,
            _ => self.m.load64(at) as i64,
        })
    }

    unsafe fn load_extended(&self, at: W) -> f64 {
        from_extended(self.m.load64(at), self.m.load16(at.wrapping_add(8)))
    }

    unsafe fn store_extended(&self, at: W, v: f64) {
        let (low, high) = to_extended(v);
        self.m.store64(at, low);
        self.m.store16(at.wrapping_add(8), high);
    }

    /// The operand that is read: a register of the stack, a float or an integer in memory.
    #[inline(always)]
    unsafe fn source(&mut self, r: &Record, integers: bool) -> Ran<f64> {
        if kind(r.b) == ST {
            Ok(self.st((r.b & 7) as u32))
        } else if integers {
            Ok(self.load_integer(r.address(), r.size_b())? as f64)
        } else {
            self.load(r.address(), r.size_b())
        }
    }

    unsafe fn unary(&mut self, result: impl Fn(f64) -> f64) {
        let v = self.st(0);
        let faulted = self.guard(1, false);
        let made = answer(result(v), v, v, &mut self.status);
        self.set(0, if faulted { INDEFINITE } else { made });
        self.exact = 0;
    }

    /// Of the two at the top the one below takes the result, and the top goes.
    unsafe fn binary(&mut self, result: impl Fn(f64, f64) -> f64) {
        let (x, y) = (self.st(0), self.st(1));
        let faulted = self.guard(3, false);
        let made = answer(result(y, x), y, x, &mut self.status);
        self.set(1, if faulted { INDEFINITE } else { made });
        self.pop();
        self.exact = 0;
    }

    #[inline(always)]
    unsafe fn arithmetic(&mut self, r: &Record, op: u16) -> Ran {
        use Sum::*;
        let (sum, reversed, pops, integers) = match op {
            FADD => (Add, false, false, false),
            FSUB => (Sub, false, false, false),
            FSUBR => (Sub, true, false, false),
            FMUL => (Mul, false, false, false),
            FDIV => (Div, false, false, false),
            FDIVR => (Div, true, false, false),
            FADDP => (Add, false, true, false),
            FSUBP => (Sub, false, true, false),
            FSUBRP => (Sub, true, true, false),
            FMULP => (Mul, false, true, false),
            FDIVP => (Div, false, true, false),
            FDIVRP => (Div, true, true, false),
            FIADD => (Add, false, false, true),
            FISUB => (Sub, false, false, true),
            FISUBR => (Sub, true, false, true),
            FIMUL => (Mul, false, false, true),
            FIDIV => (Div, false, false, true),
            _ => (Div, true, false, true),
        };
        let to = (r.a & 7) as u32;
        let c = self.source(r, integers)?;
        let a = self.st(to);
        let read = if kind(r.b) == ST { 1 << (r.b & 7) } else { 0 };
        let faulted = self.guard(1 << to | read, false);
        let (x, y) = if reversed { (c, a) } else { (a, c) };
        let v = match sum {
            Add => x + y,
            Sub => x - y,
            Mul => x * y,
            Div => {
                if y == 0.0 && x != 0.0 && x.is_finite() && !faulted {
                    self.status |= ZE;
                }
                x / y
            }
        };
        let v = if faulted { INDEFINITE }
            else { answer(by_precision(v, self.control), a, c, &mut self.status) };
        self.set(to, v);
        if pops {
            self.pop();
        }
        Ok(())
    }

    unsafe fn store(&mut self, r: &Record, pops: bool) -> Ran {
        if kind(r.a) != MEM {
            let to = (r.a & 7) as u32;
            let integer = self.held(0);
            let faulted = self.guard(1, false);
            let v = self.st(0);
            self.set(to, if faulted { INDEFINITE } else { v });
            if let (Some(integer), false) = (integer, faulted) {
                self.hold(to, integer);
            }
        } else {
            let (at, size) = (r.address(), r.size_a());
            let mut v = if self.guard(1, false) { INDEFINITE } else { self.st(0) };
            // To the extended format it goes as it is.
            if size != 10 && signalling(v) {
                self.status |= IE;
                v = f64::from_bits(v.to_bits() | QUIET);
            }
            if size == 4 && v.abs() < f32::MIN_POSITIVE as f64 && v != 0.0 {
                self.status |= UE;
            }
            self.may_write(at, size)?;
            match size {
                4 => self.m.store32(at, (v as f32).to_bits()),
                8 => self.m.store64(at, v.to_bits()),
                _ => self.store_extended(at, v),
            }
        }
        if pops {
            self.pop();
        }
        Ok(())
    }

    /// Rounded to an integer of the operand's width: the integer indefinite and IE for a NaN and
    /// what is out of range.
    unsafe fn store_integer(&mut self, r: &Record, op: u16) -> Ran {
        let (at, size) = (r.address(), r.size_a());
        let held = self.held(0);
        let faulted = self.guard(1, false);
        let v = if faulted { INDEFINITE } else { self.st(0) };
        let whole = if op == FISTTP { trunc(v) } else { rounded(v, self.control) };
        let limit = power(size as i32 * 8 - 1);
        let bits = match held {
            // The compare is a second guard on what the marks promise.
            Some(integer) if size == 8 && !faulted && v == integer as f64 => integer as u64,
            _ if whole >= -limit && whole < limit => whole as i64 as u64,
            _ => {
                self.status |= IE;
                SIGN >> (64 - size * 8)
            }
        };
        self.may_write(at, size)?;
        match size {
            2 => self.m.store16(at, bits as u32),
            4 => self.m.store32(at, bits as u32),
            _ => self.m.store64(at, bits),
        }
        if op != FIST {
            self.pop();
        }
        Ok(())
    }

    /// Eighteen packed decimal digits, the sign the tenth byte's.
    unsafe fn load_decimal(&mut self, at: W) -> Ran<f64> {
        self.may_read(at, 10)?;
        let digits = (0..9).rev().fold(0u64, |digits, k| {
            let pair = self.m.load8(at.wrapping_add(k));
            digits * 100 + ((pair >> 4) * 10 + (pair & 15)) as u64
        });
        let negative = self.m.load8(at.wrapping_add(9)) & 0x80 != 0;
        Ok(if negative { -(digits as f64) } else { digits as f64 })
    }

    unsafe fn store_decimal(&mut self, at: W) -> Ran {
        let v = if self.guard(1, false) { INDEFINITE } else { self.st(0) };
        self.may_write(at, 10)?;
        let size = rounded(v, self.control).abs();
        if size < 1e18 {
            let mut rest = size as u64;
            for k in 0..9 {
                let pair = (rest % 100) as u32;
                rest /= 100;
                self.m.store8(at.wrapping_add(k), pair / 10 << 4 | pair % 10);
            }
            self.m.store8(at.wrapping_add(9), (v.to_bits() >> 63) as u32 * 0x80);
        } else {
            self.status |= IE;
            self.m.store64(at, 0xc000_0000_0000_0000);
            self.m.store16(at.wrapping_add(8), 0xffff);
        }
        self.pop();
        Ok(())
    }

    fn reset(&mut self) {
        (self.top, self.empty, self.status, self.control) = (0, 0xff, 0, 0x37f);
    }

    /// `fnstenv`, `fnsave`, `fldenv` and `frstor`. The control word stays after the first, where
    /// the processor masks every exception, as the model's does.
    unsafe fn image(&mut self, at: W, op: u16) -> Ran {
        let whole = matches!(op, FNSAVE | FRSTOR);
        let size = if whole { 108 } else { 28 };
        let put = |k: u32| at.wrapping_add(k as W);
        if matches!(op, FNSTENV | FNSAVE) {
            self.may_write_across(at, size)?;
            let tags = (0..8).fold(0, |tags, p| {
                let v = *self.slot(p);
                tags | if self.empty >> p & 1 != 0 { 3 } else if !v.is_finite() { 2 }
                    else { (v == 0.0) as u32 } << 2 * p
            });
            let words = [self.control | !0xffff, self.word() | !0xffff, tags | !0xffff, 0, 0, 0,
                !0xffff];
            for (k, word) in words.into_iter().enumerate() {
                self.m.store32(put(4 * k as u32), word);
            }
            if whole {
                for k in 0..8 {
                    self.store_extended(put(28 + 10 * k), self.st(k));
                }
                self.reset();
                self.exact = 0;
            }
            return Ok(());
        }
        self.may_read(at, size)?;
        self.control = self.m.load16(at);
        self.set_word(self.m.load16(put(4)));
        let tags = self.m.load16(put(8));
        self.empty = (0..8).filter(|p| tags >> 2 * p & 3 == 3).fold(0, |empty, p| empty | 1 << p);
        if whole {
            for k in 0..8 {
                *self.slot(self.place(k)) = self.load_extended(put(28 + 10 * k));
            }
        }
        self.exact = 0;
        Ok(())
    }

    fn set_word(&mut self, word: u32) {
        self.status = word & !TOP;
        self.top = word >> 11 & 7;
    }

    /// `fxsave` and `fxrstor`: the image is aligned, of as many XMM registers as the mode has.
    unsafe fn whole_image(&mut self, at: W, op: u16) -> Ran {
        const VECTORS: u32 = if WIDE { 16 } else { 8 };
        const SIZE: u32 = 512;
        let put = |k: u32| at.wrapping_add(k as W);
        if at & 15 != 0 {
            return Err(self.m.fault(13));
        }
        if op == FXRSTOR {
            self.may_read(at, SIZE)?;
            self.control = self.m.load16(at);
            self.set_word(self.m.load16(put(2)));
            self.empty = !self.m.load8(put(4)) & 0xff;
            *self.m.float.mxcsr = self.m.load32(put(24));
            self.exact = 0;
            for k in 0..8 {
                *self.slot(self.place(k)) = self.load_extended(put(32 + 16 * k));
            }
            for k in 0..VECTORS * 2 {
                let v = self.m.load64(put(160 + 8 * k));
                *(self.m.float.xmm as *mut u64).add(k as usize) = v;
            }
            return Ok(());
        }
        self.may_write_across(at, SIZE)?;
        // MXCSR's bits there are.
        let words = [self.control | self.word() << 16, !self.empty & 0xff, 0, 0, 0, 0,
            *self.m.float.mxcsr, 0xffbf];
        for (k, word) in words.into_iter().enumerate() {
            self.m.store32(put(4 * k as u32), word);
        }
        for k in 0..8 {
            let (low, high) = to_extended(self.st(k));
            self.m.store64(put(32 + 16 * k), low);
            self.m.store64(put(40 + 16 * k), high as u64);
        }
        for k in 0..VECTORS * 2 {
            let v = *(self.m.float.xmm as *const u64).add(k as usize);
            self.m.store64(put(160 + 8 * k), v);
        }
        Ok(())
    }

    /// `fptan`, `fsincos`, `fsin` and `fcos`: out of range leaves the top and sets C2.
    unsafe fn trigonometry(&mut self, op: u16) {
        let pushes = matches!(op, FPTAN | FSINCOS);
        let faulted = self.guard(1, pushes);
        self.status &= !C2;
        let v = self.st(0);
        if v.abs() < power(63) && !faulted {
            let (first, second) = match op {
                FSINCOS => (sin(v), cos(v)),
                FPTAN => (tan(v), 1.0),
                FSIN => (sin(v), 0.0),
                _ => (cos(v), 0.0),
            };
            self.set(0, first);
            if pushes {
                self.push(second);
            }
        } else if faulted || !v.is_finite() {
            // A NaN itself; of an infinity there is none, and that is invalid.
            let made = answer(v - v, v, v, &mut self.status);
            let made = if faulted { INDEFINITE } else { made };
            self.set(0, made);
            if pushes {
                self.push(made);
            }
        } else {
            self.status |= C2;
        }
        self.exact = 0;
    }

    unsafe fn extract(&mut self) {
        let faulted = self.guard(1, true);
        let v = self.st(0);
        self.exact = 0;
        // An infinity is its own significand with an exponent of an infinity, a NaN both.
        if !v.is_finite() {
            let own = if faulted { INDEFINITE } else { answer(v, v, v, &mut self.status) };
            self.set(0, if own.is_nan() { own } else { f64::INFINITY });
            self.push(own);
            return;
        }
        let (exponent, significand) = if v == 0.0 {
            // What an empty register still holds is no operand.
            if !faulted {
                self.status |= ZE;
            }
            (f64::NEG_INFINITY, v)
        } else {
            let small = v.abs() < f64::MIN_POSITIVE;
            let word = if small { v * power(54) } else { v }.to_bits();
            let exponent = (word >> 52 & 0x7ff) as i32 - 1023 - if small { 54 } else { 0 };
            (exponent as f64, f64::from_bits(word & (SIGN | FRACTION) | 1023 << 52))
        };
        self.set(0, if faulted { INDEFINITE } else { exponent });
        self.push(if faulted { INDEFINITE } else { significand });
    }

    unsafe fn partial_remainder(&mut self, op: u16) {
        let faulted = self.guard(3, false);
        let (a, c) = (self.st(0), self.st(1));
        self.exact = 0;
        if a.is_nan() || c.is_nan() || a.is_infinite() || c == 0.0 || faulted {
            // No reduction, and no number: C1 and C2 cleared, C0 and C3 as they were.
            self.status &= !(C1 | C2);
            let made = answer(INDEFINITE, a, c, &mut self.status);
            self.set(0, if faulted { INDEFINITE } else { made });
            return;
        }
        let (v, bits) = remainder(a, c, op == FPREM1);
        self.set(0, v);
        self.status = self.status & !CONDITION | bits;
    }

    unsafe fn scale(&mut self) {
        let faulted = self.guard(3, false);
        let (v, by) = (self.st(0), self.st(1));
        let made = if by.is_finite() {
            let mut count = trunc(by).clamp(-2100.0, 2100.0) as i32;
            let mut made = v;
            for _ in 0..2 {
                let k = count.clamp(-1022, 1023);
                made *= power(k);
                count -= k;
            }
            made
        } else {
            // By zero or by an infinity, as 2 to the power is: 0 by one and an infinity by the
            // other are invalid.
            v * if by < 0.0 { 0.0 } else { by }
        };
        let made = answer(made, v, by, &mut self.status);
        self.set(0, if faulted { INDEFINITE } else { made });
        self.exact = 0;
    }

    unsafe fn exchange(&mut self, k: u32) {
        let (a, c) = (self.top, self.place(k));
        // An empty one takes the indefinite before the exchange, and both are held after it, as
        // the processor answers the stack fault.
        if self.guard(1 | 1 << k, false) {
            for p in [a, c] {
                if self.empty >> p & 1 != 0 {
                    *self.slot(p) = INDEFINITE;
                }
            }
            self.empty &= !(1 << a | 1 << c);
        }
        core::ptr::swap(self.slot(a), self.slot(c));
        self.status &= !C1;
        // An integer goes with its double.
        if (self.exact >> a | self.exact >> c) & 1 != 0 {
            core::ptr::swap(self.beside(a), self.beside(c));
            if (self.exact >> a ^ self.exact >> c) & 1 != 0 {
                self.exact ^= 1 << a | 1 << c;
            }
        }
    }

    /// `fcomi` and its like: ZF, PF and CF, the others cleared.
    unsafe fn compare_flags(&mut self, r: &Record, op: u16) {
        let ordered = matches!(op, FCOMI | FCOMIP);
        let k = (r.b & 7) as u32;
        let faulted = self.guard(1 | 1 << k, false);
        let (a, c) = (self.st(0), self.st(k));
        let unordered = faulted || a.is_nan() || c.is_nan();
        if unordered && (ordered || signalling(a) || signalling(c)) {
            self.status |= IE;
        }
        self.status &= !C1;
        let made = if unordered { ZF | PF | CF }
            else { (if a == c { ZF } else { 0 }) | if a < c { CF } else { 0 } };
        self.m.flags = self.m.flags & !ARITH | made;
        if matches!(op, FCOMIP | FUCOMIP) {
            self.pop();
        }
    }

    unsafe fn move_if(&mut self, r: &Record, op: u16) {
        // Carry, zero, either of them, and parity.
        const CONDITIONS: [u32; 4] = [2, 4, 6, 10];
        let k = op - FCMOVB;
        let cc = CONDITIONS[(k & 3) as usize] + (k >> 2) as u32;
        let from = (r.b & 7) as u32;
        // A stack fault leaves the indefinite, held, whatever the condition.
        if self.guard(1 | 1 << from, false) {
            self.set(0, INDEFINITE);
        } else if holds(cc, self.m.flags) {
            *self.slot(self.top) = self.st(from);
        }
        self.exact = 0;
    }

    #[inline(always)]
    unsafe fn run(&mut self, r: &Record, op: u16) -> Ran {
        match op {
            FADD..=FIDIVR => self.arithmetic(r, op)?,
            FLD => {
                let mut integer = None;
                let v = if kind(r.b) == ST {
                    integer = self.held((r.b & 7) as u32);
                    self.st((r.b & 7) as u32)
                } else if r.size_b() == 10 {
                    // A signalling NaN of this format raises nothing.
                    let at = r.address();
                    self.may_read(at, 10)?;
                    self.load_extended(at)
                } else {
                    self.load(r.address(), r.size_b())?
                };
                let read = if kind(r.b) == ST { 1 << (r.b & 7) } else { 0 };
                let faulted = self.guard(read, true);
                self.push(if faulted { INDEFINITE } else { v });
                if let (Some(integer), false) = (integer, faulted) {
                    self.hold(0, integer);
                }
            }
            FILD => {
                let v = self.load_integer(r.address(), r.size_b())?;
                let faulted = self.guard(0, true);
                self.push(if faulted { INDEFINITE } else { v as f64 });
                if r.size_b() == 8 && !faulted {
                    self.hold(0, v);
                }
            }
            FST => self.store(r, false)?,
            FSTP => self.store(r, true)?,
            FIST | FISTP | FISTTP => self.store_integer(r, op)?,
            FCOM | FCOMP | FICOM | FICOMP | FUCOM | FUCOMP => {
                let c = self.source(r, matches!(op, FICOM | FICOMP))?;
                let read = if kind(r.b) == ST { 1 << (r.b & 7) } else { 0 };
                let faulted = self.guard(1 | read, false);
                self.compare(self.st(0), c, !matches!(op, FUCOM | FUCOMP), faulted);
                if matches!(op, FCOMP | FICOMP | FUCOMP) {
                    self.pop();
                }
            }
            FCOMPP | FUCOMPP => {
                let faulted = self.guard(3, false);
                self.compare(self.st(0), self.st(1), op == FCOMPP, faulted);
                self.pop();
                self.pop();
            }
            FTST => {
                let faulted = self.guard(1, false);
                self.compare(self.st(0), 0.0, true, faulted);
            }
            FXCH => self.exchange((r.b & 7) as u32),
            FLD1..=FLDL2T => {
                let faulted = self.guard(0, true);
                let bits = CONSTANTS.iter().find(|one| one.0 == op).map_or(0, |one| one.1);
                self.push(if faulted { INDEFINITE } else { f64::from_bits(bits) });
            }
            FCOMI..=FUCOMIP => self.compare_flags(r, op),
            FCMOVB..=FCMOVNU => self.move_if(r, op),
            FNSTSW => {
                let word = self.word();
                if kind(r.a) == MEM {
                    let at = r.address();
                    self.may_write(at, 2)?;
                    self.m.store16(at, word);
                } else {
                    self.m.set_reg_of(0, 2, word as W);
                }
            }
            FLDCW => {
                let at = r.address();
                self.may_read(at, 2)?;
                self.control = self.m.load16(at);
            }
            FNSTCW => {
                let at = r.address();
                self.may_write(at, 2)?;
                self.m.store16(at, self.control);
            }
            // These two clear C1, as an exchange and a move of the stack do.
            FCHS | FABS => {
                let v = if op == FCHS { -self.st(0) } else { self.st(0).abs() };
                let faulted = self.guard(1, false);
                self.set(0, if faulted { INDEFINITE } else { v });
                self.status &= !C1;
                self.exact = 0;
            }
            FXAM => {
                let v = self.st(0);
                // The sign of what the register holds, empty or not.
                self.status = self.status & !CONDITION | if v.to_bits() & SIGN != 0 { C1 } else { 0 }
                    | if self.empty >> self.top & 1 != 0 { C3 | C0 } else if v.is_nan() { C0 }
                        else if v.is_infinite() { C2 | C0 } else if v == 0.0 { C3 } else { C2 };
            }
            FSQRT => {
                let v = self.st(0);
                let faulted = self.guard(1, false);
                let made = by_precision(sqrt(v), self.control);
                let made = answer(made, v, v, &mut self.status);
                self.set(0, if faulted { INDEFINITE } else { made });
                self.exact = 0;
            }
            FRNDINT => {
                let v = self.st(0);
                let faulted = self.guard(1, false);
                let made = answer(rounded(v, self.control), v, v, &mut self.status);
                self.set(0, if faulted { INDEFINITE } else { made });
                self.exact = 0;
            }
            F2XM1 => self.unary(|v| expm1(v * LN2)),
            // Out of the logarithm's domain the host's is a NaN of no operand's: invalid.
            FYL2X => {
                let (x, y) = (self.st(0), self.st(1));
                let under = self.empty & (1 << self.top | 1 << self.place(1)) != 0;
                if x == 0.0 && y.is_finite() && y != 0.0 && !under {
                    self.status |= ZE;
                }
                self.binary(|y, x| y * log2(x));
            }
            FYL2XP1 => self.binary(|y, x| y * (log1p(x) / LN2)),
            FPATAN => self.binary(|y, x| atan2(y, x)),
            FSIN | FCOS | FSINCOS | FPTAN => self.trigonometry(op),
            FXTRACT => self.extract(),
            FPREM | FPREM1 => self.partial_remainder(op),
            FSCALE => self.scale(),
            FINCSTP | FDECSTP => {
                self.top = self.top + if op == FINCSTP { 1 } else { 7 } & 7;
                self.status &= !C1;
                self.exact = 0;
            }
            FFREE | FFREEP => {
                self.empty |= 1 << self.place((r.a & 7) as u32);
                if op == FFREEP {
                    self.pop();
                }
                self.exact = 0;
            }
            FBLD => {
                let v = self.load_decimal(r.address())?;
                let faulted = self.guard(0, true);
                self.push(if faulted { INDEFINITE } else { v });
                self.exact = 0;
            }
            FBSTP => {
                self.store_decimal(r.address())?;
                self.exact = 0;
            }
            FNINIT => {
                self.reset();
                self.exact = 0;
            }
            FNCLEX => self.status &= 0x7f00,
            FNSTENV | FNSAVE | FLDENV | FRSTOR => self.image(r.address(), op)?,
            FXSAVE | FXRSTOR => self.whole_image(r.address(), op)?,
            // No exception is ever pending.
            FNOP | FWAIT => {}
            _ => return Err(UNSUPPORTED),
        }
        Ok(())
    }
}

enum Sum { Add, Sub, Mul, Div }

/// One instruction of the unit: 0, or how the run leaves. What a stack fault raised stands, even
/// where the instruction's access faults after it.
#[inline(never)]
pub unsafe fn run(m: &mut Machine, r: &Record, op: u16) -> u32 {
    let float = m.float;
    let marks = m.exact_marks;
    let mut unit = Unit { top: *float.top as u32 & 7, empty: *float.empty as u32,
        exact: *marks as u32, status: *float.status as u32, control: *float.control as u32, m };
    let ran = unit.run(r, op);
    *float.top = unit.top as u8;
    *float.empty = unit.empty as u8;
    *marks = unit.exact as u8;
    *float.status = unit.status as u16;
    *float.control = unit.control as u16;
    ran.err().unwrap_or(0)
}
