/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! run_integer - what of the integer instructions the interpreter's loop (`run_step.rs`) has no
//! handler of its own for: by the operation, at any size, with a lock or without.
//!
//! The flags word comes made and leaves made. What reads memory to write it back changes nothing
//! of the program's before the store, as a swap another thread came before runs once more.

use crate::run_machine::*;
use crate::run_record::*;
use crate::run_x87;
use crate::run_step::{Cpu, AFTER, AGAIN, DONE};
use crate::tables::*;

/// Whether an instruction went on, `Err` with how the run leaves.
type Ran<T = ()> = Result<T, u32>;

/// What a program may write of the flags.
const USER: u32 = crate::decode::USER_FLAGS;

/// What a program reads of the system's own: the descriptor tables, the task's selector and the
/// machine's status, those of the system a width reports.
const GDT: (W, W) = if WIDE { (0x7f, 0xffff_f800_00b9_5000_u64 as W) } else { (0x3ff, 0x8003_f000) };
const IDT: (W, W) = if WIDE { (0xfff, 0xffff_f800_00b9_5080_u64 as W) } else { (0x7ff, 0x8003_f400) };
const TASK: W = if WIDE { 0x40 } else { 0x28 };
const STATUS: W = if WIDE { 0x8005_0033 } else { 0x8001_0033 };

pub unsafe fn run(m: &mut Machine, cpu: &mut Cpu, r: &Record) -> u32 {
    match one(m, cpu, r) {
        Ok(()) => DONE,
        Err(why) => why,
    }
}

unsafe fn read(m: &mut Machine, a: W, size: u32, writes: bool) -> Ran<W> {
    if m.readable(a, size, writes) { Ok(m.load(a, size)) } else { Err(m.fault(13)) }
}

unsafe fn may_write(m: &mut Machine, a: W, size: u32) -> Ran {
    match m.writable(a, size) {
        0 => Ok(()),
        why => Err(why),
    }
}

unsafe fn write(m: &mut Machine, a: W, size: u32, v: W) -> Ran {
    may_write(m, a, size)?;
    m.store(a, size, v);
    Ok(())
}

/// Pushed at a width that need not be the stack's own.
unsafe fn push(m: &mut Machine, v: W, size: u32) -> Ran {
    let at = m.reg(4).wrapping_sub(size as W);
    write(m, at, size, v)?;
    m.set_reg(4, at);
    Ok(())
}

/// An operand: a register by its number, or memory at an address.
#[derive(Clone, Copy)]
struct Place {
    memory: bool,
    at: W,
    size: u32,
}

impl Place {
    unsafe fn of(r: &Record, operand: u8, size: u32) -> Place {
        let memory = kind(operand) == MEM;
        Place { memory, at: if memory { r.address() } else { number(operand) as W }, size }
    }

    /// `writes`: read to be written back, whose fault is the store's.
    unsafe fn read(&self, m: &mut Machine, writes: bool) -> Ran<W> {
        if self.memory { read(m, self.at, self.size, writes) }
            else { Ok(m.reg_of(self.at as u32, self.size)) }
    }

    unsafe fn write(&self, m: &mut Machine, v: W) -> Ran {
        if self.memory {
            return write(m, self.at, self.size, v);
        }
        m.set_reg_of(self.at as u32, self.size, v);
        Ok(())
    }

    /// Written back over the `held` that was read: where `swaps`, only if it is there still.
    unsafe fn put(&self, m: &mut Machine, swaps: bool, held: W, v: W) -> Ran {
        if !swaps || !self.memory {
            return self.write(m, v);
        }
        may_write(m, self.at, self.size)?;
        if m.swapped(self.at, self.size, held, v) { Ok(()) } else { Err(AGAIN) }
    }
}

/// What is read alone: a register, memory or an immediate.
unsafe fn value(m: &mut Machine, r: &Record, operand: u8, size: u32) -> Ran<W> {
    if kind(operand) == IMM {
        return Ok(r.imm & mask_of(size.trailing_zeros()));
    }
    Place::of(r, operand, size).read(m, READS)
}

/// A signed product of two factors of `size` bytes, cut to it, and whether it did not fit.
#[inline(always)]
pub fn signed_product(a: W, b: W, size: u32) -> (W, bool) {
    match size {
        #[cfg(long)]
        8 => {
            let whole = a as i64 as i128 * b as i64 as i128;
            (whole as u64, whole != whole as i64 as i128)
        }
        4 => {
            let whole = a as u32 as i32 as i64 * b as u32 as i32 as i64;
            (whole as u32 as W, whole != whole as i32 as i64)
        }
        2 => {
            let whole = a as u16 as i16 as i32 * b as u16 as i16 as i32;
            (whole as u16 as W, whole != whole as i16 as i32)
        }
        _ => {
            let whole = a as u8 as i8 as i32 * b as u8 as i8 as i32;
            (whole as u8 as W, whole != whole as i8 as i32)
        }
    }
}

/// The two halves of what a multiply answers and a divide takes: the accumulator and `dx`, of a
/// byte `al` and `ah`.
unsafe fn set_halves(m: &mut Machine, size: u32, low: W, high: W) {
    if size == 1 {
        m.set_reg_of(0, 1, low);
        m.set_reg_of(HIGH, 1, high);
    } else {
        m.set_reg_of(0, size, low);
        m.set_reg_of(2, size, high);
    }
}

unsafe fn halves(m: &Machine, size: u32) -> (W, W) {
    (m.reg_of(0, size), if size == 1 { m.reg_of(HIGH, 1) } else { m.reg_of(2, size) })
}

/// The quotient and the remainder, none where they are a divide error's.
fn divided(low: W, high: W, by: W, size: u32, signed: bool) -> Option<(W, W)> {
    if by == 0 {
        return None;
    }
    let bits = size * 8;
    #[cfg(long)]
    if size == 8 {
        let whole = (high as u128) << 64 | low as u128;
        return if signed {
            let (whole, by) = (whole as i128, by as i64 as i128);
            let q = whole.checked_div(by)?;
            (q == q as i64 as i128).then(|| (q as u64, whole.wrapping_rem(by) as u64))
        } else {
            (high < by).then(|| ((whole / by as u128) as u64, (whole % by as u128) as u64))
        };
    }
    let whole = (high as u64) << bits | low as u64;
    if signed {
        let up = 64 - 2 * bits;
        let whole = (whole << up) as i64 >> up;
        let by = (by as u64) << (64 - bits);
        let by = by as i64 >> (64 - bits);
        let q = whole.checked_div(by)?;
        let up = 64 - bits;
        (q == q << up >> up).then(|| (q as W, whole.wrapping_rem(by) as W))
    } else {
        let q = whole / by as u64;
        (q >> bits == 0).then(|| (q as W, (whole % by as u64) as W))
    }
}

/// One of the shifts and the rotates by a count that is not 0: the value, and the flags it writes
/// with which.
fn shifted(op: u16, a: W, count: u32, si: u32, fl: u32) -> (W, u32, u32) {
    let bits = 8 << si;
    let mask = mask_of(si);
    let sign = sign_of(si);
    let bit = |v: W, at: u32| (v >> at) as u32 & 1;
    let top = |v: W| (v & sign != 0) as u32;
    let (v, carry, over, rotates) = match op {
        SHL | SAL => {
            let v = if count < bits { a << count & mask } else { 0 };
            let carry = if count <= bits { bit(a, bits - count) } else { 0 };
            (v, carry, top(v) ^ carry, false)
        }
        SHR => (if count < bits { a >> count } else { 0 },
            if count <= bits { bit(a, count - 1) } else { 0 }, top(a), false),
        SAR => {
            // The sign above the value, so that a count past it brings no more than signs.
            let filled = if a & sign != 0 { a | !mask } else { a };
            let by = |count: u32| {
                let count = count.min(W::BITS - 1);
                filled >> count | if a & sign != 0 && count > 0 { !(W::MAX >> count) } else { 0 }
            };
            (by(count) & mask, by(count - 1) as u32 & 1, 0, false)
        }
        ROL => {
            let c = count % bits;
            let v = if c == 0 { a } else { (a << c | a >> (bits - c)) & mask };
            (v, v as u32 & 1, top(v) ^ (v as u32 & 1), true)
        }
        ROR => {
            let c = count % bits;
            let v = if c == 0 { a } else { (a >> c | a << (bits - c)) & mask };
            (v, top(v), top(v) ^ bit(v, bits - 2), true)
        }
        // Through the carry, a bit at a time.
        RCL => {
            let (mut v, mut carry) = (a, fl & CF);
            for _ in 0..count % (bits + 1) {
                (v, carry) = ((v << 1 | carry as W) & mask, top(v));
            }
            (v, carry, top(v) ^ carry, true)
        }
        _ => {
            let (mut v, mut carry) = (a, fl & CF);
            let over = top(a) ^ carry;
            for _ in 0..count % (bits + 1) {
                (v, carry) = (v >> 1 | (carry as W) << (bits - 1), v as u32 & 1);
            }
            (v, carry, over, true)
        }
    };
    let flags = carry | if over != 0 { OF } else { 0 };
    if rotates { (v, flags, CF | OF) } else { (v, flags | result_flags(v, si), ARITH) }
}

/// The flags of an adjusted `ax`.
fn adjusted(fl: u32, v: W, also: u32) -> u32 {
    fl & !ARITH | result_flags(v & 0xff, 0) | also
}

/// The program's part of the flags taken from a value of `size` bytes.
fn popped(fl: u32, v: W, size: u32) -> u32 {
    let own = if size == 2 { USER & 0xffff } else { USER };
    fl & !own | v as u32 & own | 2
}

/// The flag of the trap is looked at before the next instruction, by the host.
fn traced(cpu: &Cpu) -> Ran {
    if cpu.fl & TF != 0 { Err(AFTER | STEP) } else { Ok(()) }
}

unsafe fn one(m: &mut Machine, cpu: &mut Cpu, r: &Record) -> Ran {
    let op = r.what - what::GENERAL;
    let size = r.size_a();
    // `xchg` with memory locks by itself.
    let swaps = m.atomic && (r.has(LOCK) || op == XCHG);
    let flags = |cpu: &mut Cpu, lazy: Lazy| cpu.fl = lazy.fold(cpu.fl);
    match op {
        ADD | OR | ADC | SBB | AND | SUB | XOR | CMP | INC | DEC | NEG | NOT | XADD => {
            let to = Place::of(r, r.a, size);
            let a = to.read(m, op != CMP)?;
            let si = r.si();
            let b = match op {
                INC | DEC => 1,
                NEG | NOT => 0,
                _ => value(m, r, r.b, size)?,
            };
            let carry = matches!(op, ADC | SBB) && cpu.fl & CF != 0;
            let (kind, v, a_was, b_was) = match op {
                ADD | ADC | XADD => (ADDED, a.wrapping_add(b).wrapping_add(carry as W), a, b),
                SUB | SBB | CMP => (SUBTRACTED, a.wrapping_sub(b).wrapping_sub(carry as W), a, b),
                INC => (INCREMENTED, a.wrapping_add(1), a, 1),
                DEC => (DECREMENTED, a.wrapping_sub(1), a, 1),
                NEG => (SUBTRACTED, (0 as W).wrapping_sub(a), 0, a),
                NOT => (0, !a, 0, 0),
                OR => (LOGIC, a | b, a, b),
                AND => (LOGIC, a & b, a, b),
                _ => (LOGIC, a ^ b, a, b),
            };
            let v = v & mask_of(si);
            // The register takes what was before the sum lands: of itself it leaves the sum.
            if op == XADD && !to.memory {
                m.set_reg_of(number(r.b), size, a);
            }
            if op != CMP {
                to.put(m, swaps, a, v)?;
            }
            if op == XADD && to.memory {
                m.set_reg_of(number(r.b), size, a);
            }
            if kind != 0 {
                flags(cpu, Lazy { kind: kind | si, r: v, a: a_was, b: b_was, carry });
            }
        }
        XCHG => {
            let to = Place::of(r, r.a, size);
            let a = to.read(m, WRITES)?;
            let b = m.reg_of(number(r.b), size);
            to.put(m, swaps, a, b)?;
            m.set_reg_of(number(r.b), size, a);
        }
        CMPXCHG => {
            let to = Place::of(r, r.a, size);
            let held = to.read(m, WRITES)?;
            let acc = m.reg_of(0, size);
            if acc == held {
                let v = m.reg_of(number(r.b), size);
                to.put(m, swaps, held, v)?;
            } else {
                // Long mode's writes back what memory held.
                if WIDE && to.memory {
                    to.put(m, swaps, held, held)?;
                }
                m.set_reg_of(0, size, held);
            }
            flags(cpu, Lazy { kind: SUBTRACTED | r.si(), r: acc.wrapping_sub(held) & mask_of(r.si()),
                a: acc, b: held, carry: false });
        }
        CMPXCHG8B => {
            let at = r.address();
            read(m, at, 8, WRITES)?;
            let old = m.reg_of(0, 4) as u64 | (m.reg_of(2, 4) as u64) << 32;
            let v = m.reg_of(3, 4) as u64 | (m.reg_of(1, 4) as u64) << 32;
            let held;
            if swaps {
                may_write(m, at, 8)?;
                held = m.swap_quad(at, old, v);
                if held != old && !WIDE {
                    m.code_write = NOWHERE;
                }
            } else {
                if WIDE {
                    may_write(m, at, 8)?;
                }
                held = m.load64(at);
                if held == old {
                    may_write(m, at, 8)?;
                    m.store64(at, v);
                }
            }
            if held == old {
                cpu.fl |= ZF;
            } else {
                m.set_reg_of(0, 4, held as u32 as W);
                m.set_reg_of(2, 4, (held >> 32) as W);
                cpu.fl &= !ZF;
            }
        }
        #[cfg(long)]
        CMPXCHG16B => {
            let at = r.address();
            if at & 15 != 0 {
                return Err(m.fault(13));
            }
            may_write(m, at, 16)?;
            let old = [m.reg(0), m.reg(2)];
            let held = m.swap_wide(at, old, [m.reg(3), m.reg(1)]);
            if held == old {
                cpu.fl |= ZF;
            } else {
                m.set_reg(0, held[0]);
                m.set_reg(2, held[1]);
                cpu.fl &= !ZF;
            }
        }
        SHL | SAL | SHR | SAR | ROL | ROR | RCL | RCR => {
            let to = Place::of(r, r.a, size);
            let a = to.read(m, WRITES)?;
            let count = counted(m, r, size);
            if count == 0 {
                // A dword's register is cut in long mode all the same.
                return if WIDE { to.write(m, a) } else { Ok(()) };
            }
            let (v, made, written) = shifted(op, a, count, r.si(), cpu.fl);
            to.write(m, v)?;
            cpu.fl = cpu.fl & !written | made;
        }
        SHLD | SHRD => {
            let to = Place::of(r, r.a, size);
            let count = counted(m, r, size);
            if count == 0 && !WIDE {
                return Ok(());
            }
            let a = to.read(m, WRITES)?;
            if count == 0 {
                return to.write(m, a);
            }
            let b = m.reg_of(number(r.b), size);
            let si = r.si();
            let bits = size * 8;
            // A word's count past sixteen shifts the source on through it.
            let past = count > bits;
            let (v, carry) = if op == SHLD {
                (if past { b << (count - bits) }
                    else { (if count < bits { a << count } else { 0 }) | b >> (bits - count) },
                if !past { a >> (bits - count) } else if WIDE { 0 } else { b >> (2 * bits - count) })
            } else {
                (if past { b >> (count - bits) }
                    else { (if count < bits { a >> count } else { 0 }) | b << (bits - count) },
                if !past || WIDE { a >> (count - 1) } else { b >> (count - bits - 1) })
            };
            let v = v & mask_of(si);
            to.write(m, v)?;
            cpu.fl = cpu.fl & !ARITH | carry as u32 & 1 | result_flags(v, si)
                | if (a ^ v) & sign_of(si) != 0 { OF } else { 0 };
        }
        BT | BTS | BTR | BTC => {
            let mut to = Place::of(r, r.a, size);
            let bits = size as W * 8;
            let mut bit = if kind(r.b) == IMM { r.imm } else { m.reg_of(number(r.b), size) };
            if to.memory && kind(r.b) != IMM {
                // A register's offset reaches past the operand, a signed number of them away.
                let up = W::BITS - bits as u32;
                #[cfg(long)]
                let whole = (bit << up) as i64 >> up;
                #[cfg(not(long))]
                let whole = (bit << up) as i32 >> up;
                let away = (whole >> (3 + r.si())) as W * size as W;
                let from = r.offset().wrapping_add(away);
                to.at = if r.short() && !WIDE { from & 0xffff } else { from }
                    .wrapping_add(r.segment_base());
            }
            bit &= bits - 1;
            let a = to.read(m, op != BT)?;
            let one: W = 1 << bit;
            match op {
                BT => {}
                BTS => to.put(m, swaps, a, a | one)?,
                BTR => to.put(m, swaps, a, a & !one)?,
                _ => to.put(m, swaps, a, a ^ one)?,
            }
            cpu.fl = cpu.fl & !CF | (a >> bit) as u32 & 1;
        }
        BSF | BSR => {
            let v = value(m, r, r.b, size)?;
            if v == 0 {
                cpu.fl |= ZF;
            } else {
                let at = if op == BSF { v.trailing_zeros() } else { W::BITS - 1 - v.leading_zeros() };
                m.set_reg_of(number(r.a), size, at as W);
                cpu.fl &= !ZF;
            }
        }
        POPCNT => {
            let v = value(m, r, r.b, size)?;
            m.set_reg_of(number(r.a), size, v.count_ones() as W);
            cpu.fl = cpu.fl & !ARITH | if v == 0 { ZF } else { 0 };
        }
        CRC32 => {
            let v = value(m, r, r.b, r.size_b())?;
            let mut crc = m.reg(number(r.a)) as u32;
            for k in 0..r.size_b() {
                crc ^= (v >> (8 * k)) as u32 & 0xff;
                for _ in 0..8 {
                    crc = crc >> 1 ^ if crc & 1 != 0 { 0x82f6_3b78 } else { 0 };
                }
            }
            m.set_reg(number(r.a), crc as W);
        }
        BSWAP => {
            let k = number(r.a);
            #[cfg(long)]
            if size == 8 {
                m.set_reg(k, m.reg(k).swap_bytes());
                return Ok(());
            }
            // Of a word it is undefined: the dword's, as the model has it.
            m.set_reg(k, (m.reg(k) as u32).swap_bytes() as W);
        }
        MOVBE => {
            let v = value(m, r, r.b, size)?.swap_bytes() >> (W::BITS - 8 * size);
            Place::of(r, r.a, size).write(m, v)?;
        }
        MUL | IMUL if kind(r.b) == NONE => {
            let b = value(m, r, r.a, size)?;
            let a = m.reg_of(0, size);
            let bits = size * 8;
            let (low, high, wide);
            #[cfg(long)]
            if size == 8 {
                let whole = if op == MUL { a as u128 * b as u128 }
                    else { (a as i64 as i128 * b as i64 as i128) as u128 };
                (low, high) = (whole as u64, (whole >> 64) as u64);
                wide = if op == MUL { high != 0 } else { high != (low as i64 >> 63) as u64 };
                set_halves(m, 8, low, high);
                cpu.fl = cpu.fl & !(CF | OF) | if wide { CF | OF } else { 0 };
                return Ok(());
            }
            let up = 64 - bits;
            let whole = if op == MUL { a as u64 * b as u64 } else {
                (((a as u64) << up) as i64 >> up).wrapping_mul(((b as u64) << up) as i64 >> up) as u64
            };
            low = whole as W & mask_of(r.si());
            high = (whole >> bits) as W & mask_of(r.si());
            wide = if op == MUL { high != 0 } else { signed_product(a, b, size).1 };
            set_halves(m, size, low, high);
            cpu.fl = cpu.fl & !(CF | OF) | if wide { CF | OF } else { 0 };
        }
        // Of a word: the other sizes have a handler.
        IMUL => {
            let a = value(m, r, r.b, size)?;
            let b = if r.says(OF_TWO) { m.reg_of(number(r.a), size) } else { r.imm };
            let (v, wide) = signed_product(a, b, size);
            m.set_reg_of(number(r.a), size, v);
            cpu.fl = cpu.fl & !(CF | OF) | if wide { CF | OF } else { 0 };
        }
        DIV | IDIV => {
            let by = value(m, r, r.a, size)?;
            let (low, high) = halves(m, size);
            let Some((q, rest)) = divided(low, high, by, size, op == IDIV) else {
                return Err(m.fault(0));
            };
            set_halves(m, size, q, rest);
        }
        CDQ => {
            let filled = if m.reg_of(0, size) & sign_of(r.si()) != 0 { W::MAX } else { 0 };
            m.set_reg_of(2, size, filled);
        }
        CWDE => {
            let half = size / 2;
            let up = 32 - 8 * half;
            let v = ((m.reg_of(0, half) as u32) << up) as i32 >> up;
            #[cfg(long)]
            let v = v as i64;
            m.set_reg_of(0, size, v as W);
        }
        MOV => {
            // Of a segment's register, which is flat whatever is loaded.
            if kind(r.a) == SEG {
                value(m, r, r.b, 2)?;
                m.shadowed |= r.a & 15 == 2;
            } else {
                system_word(m, r, SELECTORS[(r.b & 15) as usize] as W)?;
            }
        }
        // Of a word: the address alone, a segment having no part in it.
        LEA => m.set_reg_of(number(r.a), size, r.offset()),
        SLDT => system_word(m, r, 0)?,
        STR => system_word(m, r, TASK)?,
        SMSW => system_word(m, r, STATUS)?,
        SGDT | SIDT => {
            let at = r.address();
            let (limit, base) = if op == SGDT { GDT } else { IDT };
            if WIDE {
                // Two stores, the second's fault after the first.
                write(m, at, 2, limit)?;
                write(m, at.wrapping_add(2), 8, base)?;
            } else {
                may_write(m, at, 6)?;
                m.store(at, 2, limit);
                m.store(at.wrapping_add(2), 4, base);
            }
        }
        PUSH => {
            let v = if kind(r.a) == SEG { SELECTORS[(r.a & 15) as usize] as W }
                else { value(m, r, r.a, r.width())? };
            push(m, v, r.width())?;
        }
        POP => {
            let width = r.width();
            let at = m.reg(4);
            let past = at.wrapping_add(width as W);
            let v = read(m, at, width, READS)?;
            if kind(r.a) == MEM {
                // Memory is addressed with the pointer moved, and one that faults leaves the pop
                // undone.
                m.set_reg(4, past);
                let to = r.address();
                m.set_reg(4, at);
                write(m, to, width, v)?;
            }
            m.set_reg(4, past);
            if kind(r.a) == SEG {
                m.shadowed |= r.a & 15 == 2;
            } else if kind(r.a) != MEM {
                m.set_reg_of(number(r.a), width, v);
            }
        }
        PUSHF => push(m, cpu.fl as W, r.width())?,
        POPF => {
            let width = r.width();
            let at = m.reg(4);
            let v = read(m, at, width, READS)?;
            m.set_reg(4, at.wrapping_add(width as W));
            cpu.fl = popped(cpu.fl, v, width);
            traced(cpu)?;
        }
        PUSHAD => {
            // All eight stores are tested before any, so that a fault leaves the registers; the
            // first that faults is the highest.
            let was = m.reg(4);
            let at = was.wrapping_sub(8 * size as W);
            if m.touches(at, 8 * size, INACCESSIBLE) != 0 {
                for k in 1..=8 {
                    may_write(m, was.wrapping_sub(size as W * k), size)?;
                }
            }
            may_write(m, at, 8 * size)?;
            for k in 0..8 {
                let v = if k == 4 { was } else { m.reg(k) };
                m.store(was.wrapping_sub(size as W * (k as W + 1)), size, v);
            }
            m.set_reg(4, at);
        }
        POPAD => {
            let at = m.reg(4);
            read(m, at, 8 * size, READS)?;
            for k in (0..8).filter(|&k| k != 3) {
                m.set_reg_of(7 - k, size, m.load(at.wrapping_add((size * k) as W), size));
            }
            m.set_reg(4, at.wrapping_add(8 * size as W));
        }
        // Of a word, as the other widths have a handler: it takes its half of esp from bp.
        LEAVE => {
            let at = if WIDE { m.reg(5) } else { m.reg(4) & !0xffff | m.reg_of(5, 2) };
            let v = read(m, at, 2, READS)?;
            m.set_reg(4, at.wrapping_add(2));
            m.set_reg_of(5, 2, v);
        }
        ENTER => {
            // Every access before esp and ebp move.
            let width = r.width();
            let (frame, level) = (r.imm & 0xffff, r.imm >> 16 & 31);
            let (mut sp, mut bp) = (m.reg(4).wrapping_sub(width as W), m.reg(5));
            let made = sp;
            write(m, sp, width, bp)?;
            for k in 1..=level {
                bp = bp.wrapping_sub(width as W);
                let v = if k != level { read(m, bp, width, READS)? } else { made };
                sp = sp.wrapping_sub(width as W);
                write(m, sp, width, v)?;
            }
            m.set_reg_of(5, width, made);
            m.set_reg(4, sp.wrapping_sub(frame));
        }
        // Transfers of sixteen bits: a word pushed, popped or gone to.
        CALL | JMP => {
            let to = if kind(r.a) == NONE { r.disp } else { value(m, r, r.a, 2)? };
            if op == CALL {
                push(m, cpu.next, 2)?;
            }
            (cpu.target, cpu.jumped) = (to, true);
        }
        RET => {
            let width = if WIDE { WORD } else { r.width() };
            let at = m.reg(4);
            let to = read(m, at, width, READS)?;
            let more = if kind(r.a) == IMM { r.imm } else { 0 };
            m.set_reg(4, at.wrapping_add(width as W).wrapping_add(more));
            (cpu.target, cpu.jumped) = (to, true);
        }
        IRET => {
            // To the same privilege: the flat code selector, and no other. In long mode the stack
            // pointer comes off the stack whatever the privilege.
            let at = m.reg(4);
            let word = |k: u32| at.wrapping_add((size * k) as W);
            read(m, at, if WIDE { 4 } else { 3 } * size, READS)?;
            if m.load(word(1), size) as u32 & 0xffff != CODE_SELECTOR {
                return Err(m.fault(13));
            }
            (cpu.target, cpu.jumped) = (m.load(at, size), true);
            cpu.fl = popped(cpu.fl, m.load(word(2), size), size);
            m.set_reg(4, if WIDE { m.load(word(3), size) } else { word(3) });
            traced(cpu)?;
        }
        LOOP | LOOPE | LOOPNE | JECXZ => {
            // By `cx` or `ecx` under the address-size prefix, whose high half stays only there.
            let narrow = if WIDE { 4 } else { 2 };
            let width = if r.short() { narrow } else { WORD };
            let mut count = m.reg_of(1, width);
            if op != JECXZ {
                count = count.wrapping_sub(1) & mask_of(width.trailing_zeros());
                m.set_reg_of(1, width, count);
            }
            let equal = cpu.fl & ZF != 0;
            if match op {
                JECXZ => count == 0,
                LOOP => count != 0,
                LOOPE => count != 0 && equal,
                _ => count != 0 && !equal,
            } {
                (cpu.target, cpu.jumped) = (r.disp, true);
            }
        }
        XLAT => {
            let at = m.reg(3).wrapping_add(m.reg_of(0, 1));
            let at = if !r.short() { at } else if WIDE { at as u32 as W } else { at & 0xffff };
            let v = read(m, at.wrapping_add(r.segment_base()), 1, READS)?;
            m.set_reg_of(0, 1, v);
        }
        MOVS | CMPS | STOS | LODS | SCAS => string(m, cpu, r, op)?,
        IN => {
            let port = if kind(r.b) == IMM { r.imm } else { m.reg_of(2, 2) } as u32;
            let v = port_in(port, size.min(4));
            m.set_reg_of(0, size.min(4), v as W);
        }
        OUT => {
            let port = if kind(r.a) == IMM { r.imm } else { m.reg_of(2, 2) } as u32;
            let size = r.size_b().min(4);
            m.exit_value = m.reg_of(0, size) as u32;
            // The trap's port: the host answers it after this instruction.
            if port == m.trap_port || m.trap_port > 0xffff {
                return Err(AFTER | TRAP);
            }
            port_out(port, size, m.exit_value);
        }
        INT3 | INT | INTO => {
            // A trap: the instruction ran.
            if op != INTO || cpu.fl & OF != 0 {
                m.exit_value = if op == INT3 { 3 } else if op == INTO { 4 } else { r.imm as u32 };
                return Err(AFTER | FAULT);
            }
        }
        HLT => return Err(AFTER | HALT),
        UD1 | UD2 => return Err(m.fault(6)),
        CMC => cpu.fl ^= CF,
        CLC => cpu.fl &= !CF,
        STC => cpu.fl |= CF,
        CLD => cpu.fl &= !DF,
        STD => cpu.fl |= DF,
        SAHF => cpu.fl = cpu.fl & !0xd5 | m.reg_of(HIGH, 1) as u32 & 0xd5,
        LAHF => m.set_reg_of(HIGH, 1, (cpu.fl & 0xd5 | 2) as W),
        RDTSC => {
            rdtsc(cpu.left);
            let count = *m.tsc as u64;
            m.set_reg_of(0, 4, count as u32 as W);
            m.set_reg_of(2, 4, (count >> 32) as W);
        }
        CPUID => cpuid(),
        RDRAND => {
            if kind(r.a) == MEM {
                return Err(m.fault(6));
            }
            let low = random() as W;
            #[cfg(long)]
            let low = if size == 8 { low | (random() as u64) << 32 } else { low };
            m.set_reg_of(number(r.a), size, low);
            cpu.fl = cpu.fl & !ARITH | CF;
        }
        ARPL => {
            let to = Place::of(r, r.a, 2);
            let a = to.read(m, READS)?;
            let asked = m.reg(number(r.b)) & 3;
            if a & 3 < asked {
                to.write(m, a & !3 | asked)?;
                cpu.fl |= ZF;
            } else {
                cpu.fl &= !ZF;
            }
        }
        DAA | DAS => {
            let al = m.reg_of(0, 1);
            let was = cpu.fl & CF;
            let (mut v, mut carry, mut aux) = (al, was, cpu.fl & AF);
            if al & 0xf > 9 || aux != 0 {
                v = if op == DAA { v + 6 } else { v.wrapping_sub(6) };
                if if op == DAA { v > 0xff } else { al < 6 } {
                    carry = CF;
                }
                aux = AF;
            }
            if al > 0x99 || was != 0 {
                v = if op == DAA { v.wrapping_add(0x60) } else { v.wrapping_sub(0x60) };
                carry = CF;
            }
            m.set_reg_of(0, 1, v);
            cpu.fl = adjusted(cpu.fl, v, carry | aux);
        }
        AAA | AAS => {
            let v = m.reg_of(0, 2);
            let adjusts = v & 0xf > 9 || cpu.fl & AF != 0;
            let v = if !adjusts { v } else if op == AAA { v.wrapping_add(0x106) }
                else { v.wrapping_sub(0x106) } & 0xff0f;
            m.set_reg_of(0, 2, v);
            cpu.fl = adjusted(cpu.fl, v, if adjusts { CF | AF } else { 0 });
        }
        AAM | AAD => {
            // By whatever base the byte names.
            let base = r.imm & 0xff;
            let al = m.reg_of(0, 1);
            if op == AAM && base == 0 {
                return Err(m.fault(0));
            }
            let v = if op == AAM { al / base << 8 | al % base }
                else { al.wrapping_add(m.reg_of(HIGH, 1).wrapping_mul(base)) & 0xff };
            m.set_reg_of(0, 2, v);
            cpu.fl = adjusted(cpu.fl, v, 0);
        }
        SALC => m.set_reg_of(0, 1, if cpu.fl & CF != 0 { 0xff } else { 0 }),
        // Nothing is raised by a bound, as the model has it; a hint reads nothing.
        BOUND | PREFETCH | PREFETCHW | PREFETCHNTA | PREFETCHT0 | PREFETCHT1 | PREFETCHT2 | LFENCE
            | MFENCE | SFENCE | CLFLUSH => {}
        MOVNTI => write(m, r.address(), size, m.reg(number(r.b)))?,
        FXSAVE | FXRSTOR => match run_x87::run(m, r, op) {
            0 => {}
            why => return Err(why),
        },
        _ => return Err(UNSUPPORTED),
    }
    Ok(())
}

/// A shift's count, by `cl` or a byte.
unsafe fn counted(m: &Machine, r: &Record, size: u32) -> u32 {
    let by_cl = r.imm == BY_CL || kind(r.b) == REG && r.says(OF_TWO);
    let count = if by_cl { m.reg(1) } else { r.imm } as u32;
    count & if size == 8 { 63 } else { 31 }
}

/// What the system tells of itself: a register is written whole, memory a word, and with the
/// operand-size prefix a register's too.
unsafe fn system_word(m: &mut Machine, r: &Record, v: W) -> Ran {
    let whole = kind(r.a) != MEM && !r.says(NARROW);
    let size = if whole { 4 } else { 2 };
    Place::of(r, r.a, size).write(m, if whole { v } else { v & 0xffff })
}

/// Work done inside an instruction that goes on, in the units of an instruction: sixteen bytes
/// moved at once, or an element.
const WORK_SHIFT: u32 = 4;
const WORK_ELEMENTS: u32 = 1024;

/// The work is charged to the budget: with it spent the instruction is left where it stands, not
/// counted, and the next run goes on at it.
fn charge(m: &mut Machine, cpu: &mut Cpu, units: u32) -> Ran {
    m.worked_now += units;
    cpu.left = cpu.left.saturating_sub(units);
    if units != 0 && cpu.left == 0 { Err(BUDGET) } else { Ok(()) }
}

/// A string instruction, one whatever the count: a fault partway leaves what the elements before
/// it did.
unsafe fn string(m: &mut Machine, cpu: &mut Cpu, r: &Record, op: u16) -> Ran {
    let size = r.size_a();
    let si = r.si();
    let seg = r.segment_base();
    // The pointers' and the count's width.
    let width = if !r.short() { WORD } else { WORD / 2 };
    let repeats = r.has(REP) || r.has(REPNE);
    let down = cpu.fl & DF != 0;
    let step = if down { (0 as W).wrapping_sub(size as W) } else { size as W };
    let whole = seg == 0 && !r.short() && repeats && !m.stepping;
    let masked = |v: W| v & mask_of(width.trailing_zeros());
    let (loads, stores) = (matches!(op, MOVS | CMPS | LODS), matches!(op, MOVS | STOS));
    loop {
        if repeats && m.reg_of(1, width) == 0 {
            return Ok(());
        }
        if whole && stores {
            let moved = store_many(m, op == MOVS, size, down);
            if moved != 0 {
                if m.reg(1) != 0 {
                    charge(m, cpu, moved * size >> WORK_SHIFT)?;
                }
                continue;
            }
        } else if whole && op != LODS {
            let passed = pass_many(m, op == CMPS, size, down, r.has(REPNE));
            charge(m, cpu, passed)?;
        }
        let from = m.reg_of(6, width).wrapping_add(seg);
        let to = m.reg_of(7, width);
        if loads && !m.readable(from, size, READS) {
            return Err(m.fault(13));
        }
        if stores {
            may_write(m, to, size)?;
        } else if op != LODS && !m.readable(to, size, READS) {
            return Err(m.fault(13));
        }
        let a = if loads { m.load(from, size) } else { m.reg_of(0, size) };
        let mut last = !repeats;
        if stores {
            m.store(to, size, a);
        } else if op == LODS {
            m.set_reg_of(0, size, a);
        } else {
            let b = m.load(to, size);
            cpu.fl = Lazy { kind: SUBTRACTED | si, r: a.wrapping_sub(b) & mask_of(si), a, b,
                carry: false }.fold(cpu.fl);
            last |= (a == b) != r.has(REP);
        }
        if loads {
            m.set_reg_of(6, width, masked(m.reg_of(6, width).wrapping_add(step)));
        }
        if op != LODS {
            m.set_reg_of(7, width, masked(to.wrapping_add(step)));
        }
        if !repeats {
            return Ok(());
        }
        let left = masked(m.reg_of(1, width).wrapping_sub(1));
        m.set_reg_of(1, width, left);
        if last || left == 0 {
            return Ok(());
        }
        // A store into translated code ends the run here: the host drops it, and the repeat goes
        // on from the registers as they stand.
        if m.code_write != NOWHERE {
            return Err(crate::run_step::met_code(m));
        }
        if m.stepping {
            cpu.target = cpu.eip;
            return Err(AFTER | BUDGET);
        }
        if left as u32 & (WORK_ELEMENTS - 1) == 0 {
            charge(m, cpu, WORK_ELEMENTS)?;
        }
    }
}

/// How many elements lie wholly on `a`'s page from it on, the way the direction goes.
fn on_page(a: W, size: u32, down: bool) -> u32 {
    let offset = a as u32 & 0xfff;
    if !down {
        (0x1000 - offset) / size
    } else if offset > 0x1000 - size {
        0
    } else {
        offset / size + 1
    }
}

/// How many elements a repeat may take at once: those on the pages of its pointers.
unsafe fn at_once(m: &Machine, by_two: bool, size: u32, down: bool) -> u32 {
    let (to, from) = (m.reg(7), m.reg(6));
    if m.beyond(to, 1) || by_two && m.beyond(from, 1) {
        return 0;
    }
    let mut n = on_page(to, size, down);
    if by_two {
        n = n.min(on_page(from, size, down));
    }
    if m.reg(1) < n as W { m.reg(1) as u32 } else { n }
}

/// The elements of a `rep movs` or `rep stos` that lie on the pointers' current pages stored at
/// once, as translated code does it: none where a page is closed or its stores are watched, or
/// where a copy lies just ahead of its source, as the processor reads what it has just written.
unsafe fn store_many(m: &mut Machine, copies: bool, size: u32, down: bool) -> u32 {
    let n = at_once(m, copies, size, down);
    let (to, from) = (m.reg(7), m.reg(6));
    if n == 0 || m.flags_at(to) & (INACCESSIBLE | HAS_CODE | WATCH) != 0 {
        return 0;
    }
    let bytes = n * size;
    // The lowest byte: going down, the pointer less the bytes before its own element.
    let lowest = |a: W| if down { a.wrapping_add(size as W).wrapping_sub(bytes as W) } else { a };
    let moved = if down { (0 as W).wrapping_sub(bytes as W) } else { bytes as W };
    let low = lowest(to);
    if copies {
        if m.flags_at(from) & INACCESSIBLE != 0 {
            return 0;
        }
        // The source brought back may put the destination out.
        let mut t = m.at(low);
        let f = loop {
            let f = m.at(lowest(from));
            let again = m.at(low);
            if again == t {
                break f;
            }
            t = again;
        } as usize;
        let ahead = if down { f.wrapping_sub(t as usize) } else { (t as usize).wrapping_sub(f) };
        if ahead.wrapping_sub(1) < bytes as usize - 1 {
            return 0;
        }
        core::ptr::copy(f as *const u8, t, bytes as usize);
        m.set_reg(6, from.wrapping_add(moved));
    } else {
        let v = m.reg_of(0, size);
        let byte = v & 0xff;
        if v == byte * (mask_of(size.trailing_zeros()) / 0xff) {
            core::ptr::write_bytes(m.at(low), byte as u8, bytes as usize);
        } else {
            for k in 0..n {
                m.store(low.wrapping_add((k * size) as W), size, v);
            }
        }
    }
    m.set_reg(7, to.wrapping_add(moved));
    m.set_reg(1, m.reg(1) - n as W);
    n
}

/// The elements of a repeated `cmps` or `scas` before the one that may end it, passed over on the
/// pointers' current pages: how many. The flags are the last element's, which the loop runs.
unsafe fn pass_many(m: &mut Machine, compares: bool, size: u32, down: bool, on_equal: bool) -> u32 {
    let n = at_once(m, compares, size, down);
    let (to, from) = (m.reg(7), m.reg(6));
    if n < 2 || m.flags_at(to) & INACCESSIBLE != 0
        || compares && m.flags_at(from) & INACCESSIBLE != 0 {
        return 0;
    }
    let step = if down { (0 as W).wrapping_sub(size as W) } else { size as W };
    let apart = from.wrapping_sub(to);
    let value = m.reg_of(0, size);
    let mut k = 0;
    let mut a = to;
    while k < n - 1 {
        let other = if compares { m.load(a.wrapping_add(apart), size) } else { value };
        if (m.load(a, size) == other) == on_equal {
            break;
        }
        k += 1;
        a = a.wrapping_add(step);
    }
    m.set_reg(7, a);
    if compares {
        m.set_reg(6, a.wrapping_add(apart));
    }
    m.set_reg(1, m.reg(1) - k as W);
    k
}
