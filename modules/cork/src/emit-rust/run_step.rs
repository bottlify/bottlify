/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! run_step - the interpreter's loop: an instruction found at its address (`run_record.rs`), the
//! frequent ones run here and the rest by what they are (`run_integer.rs` and those beside it).
//! What it answers and when it leaves is `interp-wasm.c`'s, the reference it is held to.

use crate::met_code;
use crate::places::{entry_hash, entry_slot};
use crate::run_integer;
use crate::run_simd;
use crate::run_x87;
use crate::run_machine::*;
use crate::run_record::{number, what, kind, Unread, IMM, MEM, OF_TWO};

/// How an instruction ended, beside the reasons a run leaves for (`run_machine.rs`): it ran, or it
/// is to run once more, memory another thread changed meanwhile.
pub const DONE: u32 = 0;
pub const AGAIN: u32 = 16;
/// It ran and the run leaves after it, at `Cpu::target`: the reason is above.
pub const AFTER: u32 = 32;

/// Past the ring of recent starts: its next index, what `enter` retired, and how many instructions
/// were read anew, having no record.
const NEXT_AT: usize = 256;
pub const ENTERED_AT: usize = 257;
const READS_AT: usize = 258;

/// What an instruction is given of the run and changes in it, but for the registers.
pub struct Cpu {
    /// The flags word, the arithmetic ones made.
    pub fl: u32,
    /// The instruction's place and the next one's.
    pub eip: W,
    pub next: W,
    /// Where it goes, `next` where it does not.
    pub target: W,
    pub jumped: bool,
    /// What is left of the budget.
    pub left: u32,
}

const X87_FIRST: u16 = what::GENERAL + run_x87::FIRST;
const X87_LAST: u16 = what::GENERAL + run_x87::LAST;
const X87_FLAGS_FIRST: u16 = what::GENERAL + run_x87::FLAGS_FIRST;
const X87_FLAGS_LAST: u16 = what::GENERAL + run_x87::FLAGS_LAST;

const SIMD_FIRST: u16 = what::GENERAL + run_simd::FIRST;
const SIMD_LAST: u16 = what::GENERAL + run_simd::LAST;

/// The bytes of an instruction that does not lie within a frame.
static mut GATHERED: [u8; 16] = [0; 16];

/// The bytes of the instruction at `eip`, and how many of them lie where code runs, or null where
/// not one does.
#[cold]
#[inline(never)]
unsafe fn gathered(m: &mut Machine, eip: W) -> (*const u8, u32) {
    let bytes = core::ptr::addr_of_mut!(GATHERED) as *mut u8;
    let closed = INACCESSIBLE | NO_EXECUTE;
    if m.beyond(eip, 1) || m.flags_at(eip) & closed != 0 {
        return (core::ptr::null(), 0);
    }
    let room = 0x1000 - (eip as u32 & 0xfff);
    let beside = eip.wrapping_add(room as W);
    let room = if room < 16 && (m.beyond(beside, 1) || m.flags_at(beside) & closed != 0) { room }
        else { 16 };
    for k in 0..16 {
        *bytes.add(k) = if (k as u32) < room { m.load8(eip.wrapping_add(k as W)) as u8 } else { 0 };
    }
    (bytes, room)
}

// A handler that folds the flags' record and then writes its own leaves the first write unread.
#[allow(unused_assignments)]
#[inline(never)]
unsafe fn run_loop(mut budget: u32) -> u32 {
    let m = machine();
    let mut eip = *m.eip;
    let mut fl = *m.eflags;
    let mut lazy = NO_LAZY;
    let mut n = 0u32;
    let records = m.records;
    let mut beside = records.find(eip);
    let reads = m.starts.add(READS_AT);
    m.code_write = NOWHERE;
    let why;
    'run: loop {
        if n >= budget {
            why = BUDGET;
            break;
        }
        m.fetched_from = eip;
        // Within a page that runs, or by way of a copy.
        let straight = eip as u32 & 0xfff <= 0xff0 && !m.beyond(eip, 16)
            && m.flags_at(eip) & (INACCESSIBLE | NO_EXECUTE) == 0;
        let (code, room) = if straight { (m.at(eip) as *const u8, 16) } else { gathered(m, eip) };
        if !straight && room == 0 {
            // Past the window there is no page to name.
            if m.beyond(eip, 1) {
                why = m.fault(14);
                break;
            }
            m.cannot_reach(eip, 1, READS);
            m.fault_at = eip as u64;
            why = m.fault(13);
            break;
        }
        let mut r = beside;
        if !(*r).is_of(eip, code) {
            r = records.find(eip);
        }
        if !(*r).is_of(eip, code) || (*r).length() > room {
            *reads = (*reads).wrapping_add(1);
            if met_code::counts() {
                met_code::read(eip as u32, (*r).is_at(eip));
            }
            let index = records.place_of(eip, r, m);
            r = records.at(index);
            match (*r).read(eip, core::ptr::read_unaligned(code as *const [u8; 16]), room) {
                Ok(()) => records.took(eip, index, m),
                Err(Unread::Beyond) => {
                    m.cannot_reach(eip.wrapping_add(room as W), 1, READS);
                    m.fault_at = eip as u64 + room as u64;
                    why = m.fault(13);
                    break;
                }
                Err(Unread::Invalid) => {
                    why = m.fault(6);
                    break;
                }
                Err(Unread::Unknown) => {
                    why = UNSUPPORTED;
                    break;
                }
            }
        }
        beside = r.add(1);
        let r = &*r;
        let next = eip.wrapping_add(r.length() as W);
        // A dword or a register's quadword, by the first operand.
        macro_rules! cut { ($v:expr) => {{
            let v: W = $v;
            #[cfg(long)]
            { if r.si() == 2 { v as u32 as W } else { v } }
            #[cfg(not(long))]
            { v }
        }}; }
        macro_rules! size { () => { if WIDE { r.size_a() } else { 4 } }; }
        macro_rules! si { () => { if WIDE { r.si() } else { 2 } }; }
        macro_rules! readable { ($a:expr, $size:expr, $writes:expr) => {
            if m.beyond($a, $size) || m.touches($a, $size, INACCESSIBLE) != 0 {
                m.cannot_reach($a, $size, $writes);
                why = m.fault(13);
                break 'run;
            }
        }; }
        macro_rules! writable { ($a:expr, $size:expr) => {{
            let left = m.writable($a, $size);
            if left != 0 {
                why = left;
                break 'run;
            }
        }}; }
        macro_rules! fold { () => {{
            fl = lazy.folded(fl);
            lazy.kind = 0;
        }}; }
        macro_rules! lazy { ($kind:expr, $si:expr, $r:expr, $a:expr, $b:expr, $carry:expr) => {
            lazy = Lazy { kind: $kind | $si, r: $r, a: $a, b: $b, carry: $carry };
        }; }
        // The result of an arithmetic operation, its flags noted.
        macro_rules! arithmetic { ($op:literal, $a:expr, $b:expr, $si:expr, $cut:expr) => {{
            let (a, b): (W, W) = ($a, $b);
            let cut = $cut;
            let v = match $op {
                0 => { let v = cut(a.wrapping_add(b)); lazy!(ADDED, $si, v, a, b, false); v }
                1 => { let v = a | b; lazy!(LOGIC, $si, v, a, b, false); v }
                2 | 3 => {
                    fold!();
                    let carry = fl & CF != 0;
                    let v = if $op == 2 { cut(a.wrapping_add(b).wrapping_add(carry as W)) }
                        else { cut(a.wrapping_sub(b).wrapping_sub(carry as W)) };
                    lazy!(if $op == 2 { ADDED } else { SUBTRACTED }, $si, v, a, b, carry);
                    v
                }
                4 => { let v = a & b; lazy!(LOGIC, $si, v, a, b, false); v }
                6 => { let v = a ^ b; lazy!(LOGIC, $si, v, a, b, false); v }
                _ => { let v = cut(a.wrapping_sub(b)); lazy!(SUBTRACTED, $si, v, a, b, false); v }
            };
            v
        }}; }
        let word = |v: W| cut!(v);
        macro_rules! to_reg { ($op:literal, $b:expr) => {{
            let d = number(r.a);
            let a = cut!(m.reg(d));
            let v = arithmetic!($op, a, $b, si!(), word);
            if $op != 7 {
                m.set_reg(d, v);
            }
        }}; }
        macro_rules! reg_mem { ($op:literal) => {{
            let at = r.address();
            readable!(at, size!(), READS);
            to_reg!($op, m.load(at, size!()))
        }}; }
        macro_rules! to_mem { ($op:literal, $b:expr) => {{
            let at = r.address();
            readable!(at, size!(), $op != 7);
            let (a, b) = (m.load(at, size!()), $b);
            if $op != 7 {
                writable!(at, size!());
            }
            let v = arithmetic!($op, a, b, si!(), word);
            if $op != 7 {
                m.store(at, size!(), v);
            }
        }}; }
        // An operand that is read, of any size.
        macro_rules! source { ($of:expr, $size:expr) => {{
            let of = $of;
            if kind(of) == MEM {
                let at = r.address();
                readable!(at, $size, READS);
                m.load(at, $size)
            } else if kind(of) == IMM {
                r.imm & mask_of($size.trailing_zeros())
            } else {
                m.reg_of(number(of), $size)
            }
        }}; }
        macro_rules! any { ($op:literal) => {{
            let size = r.size_a();
            let si = r.si();
            let mask = mask_of(si);
            let b = if kind(r.b) == MEM { source!(r.b, size) } else if kind(r.b) == IMM { r.imm & mask }
                else { m.reg_of(number(r.b), size) };
            if kind(r.a) == MEM {
                let at = r.address();
                readable!(at, size, $op != 7);
                let a = m.load(at, size);
                if $op != 7 {
                    writable!(at, size);
                }
                let v = arithmetic!($op, a, b, si, |v: W| v & mask);
                if $op != 7 {
                    m.store(at, size, v);
                }
            } else {
                let a = m.reg_of(number(r.a), size);
                let v = arithmetic!($op, a, b, si, |v: W| v & mask);
                if $op != 7 {
                    m.set_reg_of(number(r.a), size, v);
                }
            }
        }}; }
        macro_rules! push { ($v:expr) => {{
            let v: W = $v;
            let at = m.reg(4).wrapping_sub(WORD as W);
            writable!(at, WORD);
            m.store(at, WORD, v);
            m.set_reg(4, at);
        }}; }
        let mut target = next;
        let mut jumped = false;
        match r.what {
            0 => to_reg!(0, cut!(m.reg(number(r.b)))),
            1 => to_reg!(1, cut!(m.reg(number(r.b)))),
            2 => to_reg!(2, cut!(m.reg(number(r.b)))),
            3 => to_reg!(3, cut!(m.reg(number(r.b)))),
            4 => to_reg!(4, cut!(m.reg(number(r.b)))),
            5 => to_reg!(5, cut!(m.reg(number(r.b)))),
            6 => to_reg!(6, cut!(m.reg(number(r.b)))),
            7 => to_reg!(7, cut!(m.reg(number(r.b)))),
            8 => reg_mem!(0),
            9 => reg_mem!(1),
            10 => reg_mem!(2),
            11 => reg_mem!(3),
            12 => reg_mem!(4),
            13 => reg_mem!(5),
            14 => reg_mem!(6),
            15 => reg_mem!(7),
            16 => to_mem!(0, cut!(m.reg(number(r.b)))),
            17 => to_mem!(1, cut!(m.reg(number(r.b)))),
            18 => to_mem!(2, cut!(m.reg(number(r.b)))),
            19 => to_mem!(3, cut!(m.reg(number(r.b)))),
            20 => to_mem!(4, cut!(m.reg(number(r.b)))),
            21 => to_mem!(5, cut!(m.reg(number(r.b)))),
            22 => to_mem!(6, cut!(m.reg(number(r.b)))),
            23 => to_mem!(7, cut!(m.reg(number(r.b)))),
            24 => to_reg!(0, cut!(r.imm)),
            25 => to_reg!(1, cut!(r.imm)),
            26 => to_reg!(2, cut!(r.imm)),
            27 => to_reg!(3, cut!(r.imm)),
            28 => to_reg!(4, cut!(r.imm)),
            29 => to_reg!(5, cut!(r.imm)),
            30 => to_reg!(6, cut!(r.imm)),
            31 => to_reg!(7, cut!(r.imm)),
            32 => to_mem!(0, cut!(r.imm)),
            33 => to_mem!(1, cut!(r.imm)),
            34 => to_mem!(2, cut!(r.imm)),
            35 => to_mem!(3, cut!(r.imm)),
            36 => to_mem!(4, cut!(r.imm)),
            37 => to_mem!(5, cut!(r.imm)),
            38 => to_mem!(6, cut!(r.imm)),
            39 => to_mem!(7, cut!(r.imm)),
            what::MOV_REG_REG => m.set_reg(number(r.a), cut!(m.reg(number(r.b)))),
            what::MOV_REG_MEM => {
                let at = r.address();
                readable!(at, size!(), READS);
                m.set_reg(number(r.a), m.load(at, size!()));
            }
            what::MOV_MEM_REG => {
                let at = r.address();
                writable!(at, size!());
                m.store(at, size!(), m.reg(number(r.b)));
            }
            what::MOV_REG_IMM => m.set_reg(number(r.a), cut!(r.imm)),
            what::MOV_MEM_IMM => {
                let at = r.address();
                writable!(at, size!());
                m.store(at, size!(), r.imm);
            }
            // The address alone: a segment has no part in it.
            what::LEA => m.set_reg(number(r.a), cut!(r.offset())),
            what::INC | what::DEC => {
                let d = number(r.a);
                let a = cut!(m.reg(d));
                let up = r.what == what::INC;
                let v = cut!(if up { a.wrapping_add(1) } else { a.wrapping_sub(1) });
                // CF is kept: what was before is made so that the word has it.
                fold!();
                m.set_reg(d, v);
                lazy!(if up { INCREMENTED } else { DECREMENTED }, si!(), v, a, 1, false);
            }
            what::PUSH => push!(m.reg(number(r.a))),
            what::PUSH_ANY => push!(source!(r.a, WORD)),
            what::POP => {
                let at = m.reg(4);
                readable!(at, WORD, READS);
                let v = m.load(at, WORD);
                m.set_reg(4, at.wrapping_add(WORD as W));
                m.set_reg(number(r.a), v);
            }
            what::TEST => {
                let (a, b) = (cut!(m.reg(number(r.a))), cut!(m.reg(number(r.b))));
                lazy!(LOGIC, si!(), a & b, a, b, false);
            }
            what::JCC => if lazy.holds(r.imm as u32, &mut fl) {
                target = r.disp;
                jumped = true;
            },
            what::JMP => {
                target = r.disp;
                jumped = true;
            }
            what::CALL => {
                push!(next);
                target = r.disp;
                jumped = true;
            }
            what::JMP_ANY => {
                target = source!(r.a, WORD);
                jumped = true;
            }
            what::CALL_ANY => {
                let to = source!(r.a, WORD);
                push!(next);
                target = to;
                jumped = true;
            }
            what::RET => {
                let at = m.reg(4);
                readable!(at, WORD, READS);
                target = m.load(at, WORD);
                m.set_reg(4, at.wrapping_add(WORD as W)
                    .wrapping_add(if kind(r.a) == IMM { r.imm } else { 0 }));
                jumped = true;
            }
            what::SHL | what::SHR | what::SAR => {
                let si = si!();
                let count = r.imm as u32 & if si == 3 { 63 } else { 31 };
                if count != 0 {
                    let d = number(r.a);
                    let a = cut!(m.reg(d));
                    let bits = 8 << si;
                    let sign = sign_of(si);
                    let (v, carry, over) = match r.what {
                        what::SHL => {
                            let v = cut!(a << count);
                            let carry = a >> (bits - count) & 1;
                            (v, carry, (v & sign != 0) as W ^ carry)
                        }
                        what::SHR => (a >> count, a >> (count - 1) & 1, (a & sign != 0) as W),
                        _ => {
                            #[cfg(long)]
                            let whole = if si == 2 { a as u32 as i32 as i64 } else { a as i64 };
                            #[cfg(not(long))]
                            let whole = a as i32;
                            (cut!((whole >> count) as W), (whole >> (count - 1)) as W & 1, 0)
                        }
                    };
                    m.set_reg(d, v);
                    lazy.kind = 0;
                    fl = fl & !ARITH | carry as u32 | if over != 0 { OF } else { 0 }
                        | result_flags(v, si);
                } else if WIDE {
                    // Nothing moves, and a dword's register is cut.
                    m.set_reg(number(r.a), cut!(m.reg(number(r.a))));
                }
            }
            58 => any!(0),
            59 => any!(1),
            60 => any!(2),
            61 => any!(3),
            62 => any!(4),
            63 => any!(5),
            64 => any!(6),
            65 => any!(7),
            what::ANY_TEST => {
                let size = r.size_a();
                let a = source!(r.a, size);
                let b = source!(r.b, size);
                lazy!(LOGIC, r.si(), a & b, a, b, false);
            }
            what::ANY_MOV => {
                let size = r.size_a();
                let v = source!(r.b, size);
                if kind(r.a) == MEM {
                    let at = r.address();
                    writable!(at, size);
                    m.store(at, size, v);
                } else {
                    m.set_reg_of(number(r.a), size, v);
                }
            }
            what::MOVZX => {
                let v = source!(r.b, r.size_b());
                m.set_reg_of(number(r.a), r.size_a(), v);
            }
            what::MOVSX => {
                let v = source!(r.b, r.size_b());
                let v = match r.size_b() {
                    1 => v as u8 as i8 as i32,
                    2 => v as u16 as i16 as i32,
                    _ => v as u32 as i32,
                };
                #[cfg(long)]
                let v = v as i64;
                m.set_reg_of(number(r.a), r.size_a(), v as W);
            }
            what::SETCC => {
                let v = lazy.holds(r.imm as u32, &mut fl) as W;
                if kind(r.a) == MEM {
                    let at = r.address();
                    writable!(at, 1);
                    m.store8(at, v as u32);
                } else {
                    m.set_reg_of(number(r.a), 1, v);
                }
            }
            // The source is read even when nothing moves, and a dword's register is cut.
            what::CMOVCC => {
                let size = r.size_a();
                let v = source!(r.b, size);
                let d = number(r.a);
                if lazy.holds(r.imm as u32, &mut fl) {
                    m.set_reg_of(d, size, v);
                } else if WIDE && size == 4 {
                    m.set_reg_of(d, 4, m.reg(d));
                }
            }
            what::LEAVE => {
                let at = m.reg(5);
                readable!(at, WORD, READS);
                let v = m.load(at, WORD);
                m.set_reg(4, at.wrapping_add(WORD as W));
                m.set_reg(5, v);
            }
            what::IMUL => {
                let size = size!();
                let a = source!(r.b, size);
                let b = if r.says(OF_TWO) { cut!(m.reg(number(r.a))) } else { r.imm };
                let (v, wide) = run_integer::signed_product(a, b, size);
                fold!();
                m.set_reg(number(r.a), v);
                fl = fl & !(CF | OF) | if wide { CF | OF } else { 0 };
            }
            what::NOP => {}
            X87_FLAGS_FIRST..=X87_FLAGS_LAST => {
                fold!();
                m.flags = fl;
                let left = run_x87::run(m, r, r.what - what::GENERAL);
                fl = m.flags;
                if left != 0 {
                    why = left;
                    break;
                }
            }
            X87_FIRST..=X87_LAST => {
                let left = run_x87::run(m, r, r.what - what::GENERAL);
                if left != 0 {
                    why = left;
                    break;
                }
            }
            SIMD_FIRST..=SIMD_LAST => {
                let op = r.what - what::GENERAL;
                let of_flags = run_simd::of_flags(op);
                if of_flags {
                    fold!();
                    m.flags = fl;
                }
                let left = run_simd::run(m, r, op);
                if of_flags {
                    fl = m.flags;
                }
                if left != 0 {
                    why = left;
                    break;
                }
            }
            _ => {
                fold!();
                let mut cpu = Cpu { fl, eip, next, target: next, jumped: false, left: budget - n };
                m.worked_now = 0;
                let ended = run_integer::run(m, &mut cpu, r);
                fl = cpu.fl;
                // Work done inside an instruction that goes on is taken from the budget.
                if m.worked_now != 0 {
                    m.worked += m.worked_now;
                    budget = if budget - n > m.worked_now { budget - m.worked_now } else { n };
                }
                if ended == AGAIN {
                    m.code_write = NOWHERE;
                    continue;
                }
                if ended & AFTER != 0 {
                    n += 1;
                    eip = cpu.target;
                    why = ended & 15;
                    break;
                }
                if ended != DONE {
                    why = ended;
                    break;
                }
                target = cpu.target;
                jumped = cpu.jumped;
            }
        }
        n += 1;
        eip = target;
        if jumped {
            if let Some(met) = arrived(m, eip) {
                why = met;
                break;
            }
            beside = records.find(eip);
        }
        if m.code_write != NOWHERE {
            why = met_code(m);
            break;
        }
    }
    *m.eip = eip;
    *m.eflags = lazy.folded(fl);
    m.retired = n;
    why
}

/// A store that met translated code told, and forgotten.
pub fn met_code(m: &mut Machine) -> u32 {
    m.exit_value = m.code_write as u32;
    #[cfg(long)]
    { m.exit_high = (m.code_write >> 32) as u32; }
    m.exit_size = m.code_write_size;
    m.code_write = NOWHERE;
    CODE_WRITE
}

/// A jump's target counted, one jump in `hot_between` + 1 standing for all: whether the run leaves
/// at it, with its count where it is to be translated and 0 where it waits. It leaves for one that
/// waits too, as the host looks there whether it has a region for another x87 top, which it then
/// makes one of its own for: left out, Doom 3's load took 74 s for 69 (WebKitGTK).
#[inline(always)]
pub unsafe fn hot(m: &mut Machine, at: u32) -> bool {
    m.jumps = m.jumps.wrapping_add(1);
    if m.jumps & m.hot_between != 0 {
        return false;
    }
    let count = m.hot_counts.add((at >> 2 & m.hot_mask) as usize);
    let c = (*count as u32 + 1).min(255);
    *count = c as u8;
    let due = c >= m.hot_threshold && c & (c - 1) == 0;
    if due {
        m.exit_value = if crate::hot_starts::still(at) { c } else { 0 };
    }
    due
}

/// A jump's target counted and looked for among the translated: why the run leaves at it, if it
/// does. The ring of recent starts, which the host reports a stuck thread with, leaves out the
/// park loop, where a thread waits.
#[inline(always)]
unsafe fn arrived(m: &mut Machine, to: W) -> Option<u32> {
    let hash = m.hash_of(to);
    if WIDE && hash.is_null() && (to as u64).wrapping_sub(m.code_base) >> 32 != 0 {
        return None;
    }
    let at = to as u32;
    if at.wrapping_sub(m.park) > 2 {
        let index = m.starts.add(NEXT_AT);
        *m.starts.add((*index & 255) as usize) = at;
        *index = (*index).wrapping_add(1);
    }
    if hot(m, at) {
        return Some(HOT);
    }
    const FACTOR: u32 = entry_hash::FACTOR as u32;
    const WITHIN: u32 = entry_hash::WITHIN as u32;
    let mut slot = (at >> entry_hash::BLOCK).wrapping_mul(FACTOR) >> m.hash_shift & !WITHIN
        | at.wrapping_mul(FACTOR) >> 22;
    let mut looks = 0;
    loop {
        // An empty slot's key is 0: a jump to address 0 meets one and has no entry.
        let key = *(hash.add((slot * entry_slot::BYTES + entry_slot::KEY) as usize) as *const u32);
        if key == 0 {
            return None;
        }
        if key == at {
            return Some(TRANSLATED);
        }
        looks += 1;
        slot = slot + if looks < entry_hash::NEAR { 1 } else { WITHIN + 2 }
            & (1 << (32 - m.hash_shift)) - 1;
    }
}

#[no_mangle]
pub unsafe extern "C" fn run(budget: u32) -> u32 {
    let m = machine();
    m.fault_kind = 0;
    m.shadowed = false;
    m.exit_high = 0;
    m.worked = 0;
    m.own_marks = 0;
    let from = *m.eip as u32;
    let why = run_loop(budget);
    if met_code::counts() {
        met_code::note(from, m.retired);
    }
    *m.work = (*m.work).wrapping_add(m.worked);
    why
}

/// One instruction, or one round of a repeated string's.
#[no_mangle]
pub unsafe extern "C" fn step() -> u32 {
    machine().stepping = true;
    let why = run(1);
    machine().stepping = false;
    why
}

/// The run translated code makes where an untranslated exit's target has no region, rather than
/// leave for the host: the state block holds the state, the flag record folded. The target is a
/// jump's, counted as the host counts one it is sent to, a hot one leaving at once for the host to
/// note; what the run retires is added to the counter word and answered above the exit code.
#[no_mangle]
pub unsafe extern "C" fn enter(budget: u32) -> u32 {
    let m = machine();
    let at = *m.eip;
    m.retired = 0;
    // A start past the window is the host's to fault. And a block closed in a translated loop has
    // no entry until the runtime forms the region's copies, which it does once translated code has
    // left for it often enough: a miss there is the host's to count.
    if m.beyond(at, 1) || m.flags_only(at) & CLOSED != 0 {
        return 0;
    }
    m.exit_high = 0;
    // Code outside the blocks that have a hash has no count and no region: it is run as it is.
    if !m.hash_of(at).is_null() {
        if hot(m, at as u32) {
            return HOT;
        }
    }
    // What it retired must fit above the code's byte.
    let why = run(budget.min(0xffffff));
    *m.counter = (*m.counter).wrapping_add(m.retired);
    let entered = m.starts.add(ENTERED_AT);
    *entered = (*entered).wrapping_add(m.retired);
    why | m.retired << 8
}
