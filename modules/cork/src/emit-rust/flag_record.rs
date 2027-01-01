//! flag_record - the record of the last arithmetic result a region leaves in the state block, made
//! the flags word it stands for (`eflagsOf` of `emit/flags.js`, the reference).

use crate::run_machine::{AF, ARITH, CF, OF, PF, SF, ZF};

// The kinds of `Kind` there, a width's code in the two bits below.
const ADD: u32 = 1;
const ADC: u32 = 2;
const SUB: u32 = 3;
const SBB: u32 = 4;
const LOGIC: u32 = 5;
const INC: u32 = 6;
const DEC: u32 = 7;
const NEG: u32 = 8;
const SHIFT: u32 = 9;
const FCMP: u32 = 10;

/// A record folded into `flags`: its kind, the result, the two operands and the carry in.
fn folded(kind: u32, res: u64, a: u64, b: u64, carry: u32, flags: u32, long: bool) -> u32 {
    let width = kind & 3;
    let kind = kind >> 2;
    if kind == FCMP && width >= 2 {
        let (x, y) = if width == 2 {
            (f32::from_bits(a as u32) as f64, f32::from_bits(b as u32) as f64)
        } else if long {
            (f64::from_bits(a), f64::from_bits(b))
        } else {
            (f64::from_bits(a & 0xffff_ffff | res << 32),
                f64::from_bits(b & 0xffff_ffff | (carry as u64) << 32))
        };
        return flags & !ARITH | if x >= y { 0 } else { CF } | if x < y || x > y { 0 } else { ZF }
            | if x != x || y != y { PF } else { 0 };
    }
    if !(ADD..FCMP).contains(&kind) || width == 3 && !long {
        return flags;
    }
    // A narrower one's fields are read as dwords.
    let (res, a, b) = if width == 3 { (res, a, b) }
        else { (res & 0xffff_ffff, a & 0xffff_ffff, b & 0xffff_ffff) };
    let sign = 1u64 << ((8 << width) - 1);
    let flag = |set: bool, bit: u32| if set { bit } else { 0 };
    let carried = match kind {
        ADD => flag(res < a, CF),
        ADC => flag(res < a || res == a && carry & 1 != 0, CF),
        SUB => flag(a < b, CF),
        SBB => flag(a < b || a == b && carry & 1 != 0, CF),
        NEG => flag(b != 0, CF),
        INC | DEC | SHIFT => flags & CF,
        _ => 0,
    };
    let over = match kind {
        ADD | ADC => flag((a ^ res) & (b ^ res) & sign != 0, OF),
        SUB | SBB => flag((a ^ b) & (a ^ res) & sign != 0, OF),
        INC | NEG => flag(res == sign, OF),
        DEC => flag(res == sign - 1, OF),
        SHIFT => flags & OF,
        _ => 0,
    };
    let half = match kind {
        LOGIC | SHIFT => 0,
        INC | DEC => a ^ 1 ^ res,
        NEG => b ^ res,
        _ => a ^ b ^ res,
    } as u32 & AF;
    flags & !ARITH | carried | over | half | flag(res == 0, ZF) | flag(res & sign != 0, SF)
        | flag((res as u32 & 0xff).count_ones() & 1 == 0, PF)
}

/// Folds the record at `at`, null for a state without one, into the flags word.
pub unsafe fn fold(at: *mut u32, flags: *mut u32) {
    if at.is_null() || *at == 0 {
        return;
    }
    let (res, a, b, carry) = if cfg!(long) {
        let wide = at as *const u64;
        (*wide.add(1), *wide.add(2), *wide.add(3), *at.add(1))
    } else {
        (*at.add(1) as u64, *at.add(2) as u64, *at.add(3) as u64, *at.add(4))
    };
    *flags = folded(*at, res, a, b, carry, *flags, cfg!(long));
    *at = 0;
}

/// The same for the gate against the reference.
#[no_mangle]
pub unsafe extern "C" fn foldRecord(at: *mut u32, flags: *mut u32) {
    fold(at, flags);
}
