/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! run_record - an instruction as the interpreter keeps it: read once by the translator's decoder
//! (`decode.rs`), kept in the run's memory and compared with the bytes it was read from at every
//! step, so that nobody has to drop it as code is written.
//!
//! Records lie in the order their instructions first ran, a ring that writes over its oldest: the
//! next one is beside the last, and code met now and then reads a line of memory for two
//! instructions. Where another way is taken, a place's record is found by a word an address.

use crate::decode::{self, Decoded, Ins, Operand};
use crate::run_machine::{HIGH, Machine, W, WIDE};
use crate::tables::*;

/// What a step runs: the frequent shapes by handlers of their own, any other by its operation,
/// past `GENERAL`.
pub mod what {
    /// An arithmetic operation, of `ARITHMETIC`'s order, by where its operands are, each of a
    /// register's size or a dword.
    pub const REG_REG: u16 = 0;
    pub const REG_MEM: u16 = 8;
    pub const MEM_REG: u16 = 16;
    pub const REG_IMM: u16 = 24;
    pub const MEM_IMM: u16 = 32;
    pub const MOV_REG_REG: u16 = 40;
    pub const MOV_REG_MEM: u16 = 41;
    pub const MOV_MEM_REG: u16 = 42;
    pub const MOV_REG_IMM: u16 = 43;
    pub const MOV_MEM_IMM: u16 = 44;
    pub const LEA: u16 = 45;
    pub const INC: u16 = 46;
    pub const DEC: u16 = 47;
    pub const PUSH: u16 = 48;
    pub const POP: u16 = 49;
    pub const TEST: u16 = 50;
    pub const JCC: u16 = 51;
    pub const JMP: u16 = 52;
    pub const CALL: u16 = 53;
    pub const RET: u16 = 54;
    pub const SHL: u16 = 55;
    pub const SHR: u16 = 56;
    pub const SAR: u16 = 57;
    /// Of any size and any operands, without a lock.
    pub const ANY_ARITHMETIC: u16 = 58;
    pub const ANY_TEST: u16 = 66;
    pub const ANY_MOV: u16 = 67;
    pub const MOVZX: u16 = 68;
    pub const MOVSX: u16 = 69;
    pub const PUSH_ANY: u16 = 70;
    pub const JMP_ANY: u16 = 71;
    pub const CALL_ANY: u16 = 72;
    pub const SETCC: u16 = 73;
    pub const CMOVCC: u16 = 74;
    pub const LEAVE: u16 = 75;
    pub const IMUL: u16 = 76;
    pub const NOP: u16 = 77;
    pub const GENERAL: u16 = 128;
}

/// The bytes kept, past which an instruction is read anew each time.
pub const KEPT: u32 = 12;
/// No register, of an address.
const NO_REG: u8 = 0xff;

/// `way`: how an address is reached, and the prefixes.
const SCALE: u8 = 3;
const FS_BASED: u8 = 1 << 2;
const GS_BASED: u8 = 1 << 3;
/// By half as many bits as a register has.
const SHORT: u8 = 1 << 4;
pub const LOCK: u8 = 1 << 5;
pub const REP: u8 = 1 << 6;
pub const REPNE: u8 = 1 << 7;

/// `more`: the length below, then what else an instruction says.
const LENGTH: u8 = 15;
/// The operand-size prefix.
pub const NARROW: u8 = 1 << 4;
pub const OF_MMX: u8 = 1 << 5;
/// Of two operands, where a product's third is its factor else.
pub const OF_TWO: u8 = 1 << 6;
/// REX.W.
pub const QUADWORD: u8 = 1 << 7;

/// An operand as a byte: its kind above, its register below; a byte's high one is a kind.
pub const NONE: u8 = 0;
pub const REG: u8 = 1 << 4;
pub const REG_HIGH: u8 = 2 << 4;
pub const MEM: u8 = 3 << 4;
pub const IMM: u8 = 4 << 4;
pub const SEG: u8 = 6 << 4;
pub const XMM: u8 = 8 << 4;
pub const MM: u8 = 9 << 4;
pub const ST: u8 = 7 << 4;
const KIND: u8 = 0xf0;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Record {
    code: [u32; 3],
    /// The address and one, so that a table of zeros has none.
    tag: u32,
    /// An address's displacement, whole; or where a branch goes.
    pub disp: W,
    pub imm: W,
    pub what: u16,
    pub a: u8,
    pub b: u8,
    way: u8,
    /// The first two operands' sizes, as `code_of` has them.
    sizes: u8,
    more: u8,
    /// The registers of an address: at 32 bits both in a byte, 15 for none.
    #[cfg(not(long))]
    held: u8,
    #[cfg(long)]
    base: u8,
    #[cfg(long)]
    index: u8,
    #[cfg(long)]
    tag_high: u32,
}

const SIZES: [u8; 8] = [0, 1, 2, 4, 8, 16, 10, 0];

const fn code_of(size: u8) -> u8 {
    match size {
        1 => 1,
        2 => 2,
        4 => 3,
        8 => 4,
        16 => 5,
        10 => 6,
        _ => 0,
    }
}

/// A count in `cl`, where `imm` has it else.
pub const BY_CL: W = 256;

fn operand(of: &Operand) -> u8 {
    match of.kind {
        decode::REG if of.high => REG_HIGH | of.reg as u8,
        decode::REG => REG | of.reg as u8,
        decode::MEM => MEM,
        decode::IMM => IMM,
        decode::SEG => SEG | of.value as u8,
        decode::X87 => ST | of.reg as u8,
        decode::XMM => XMM | of.reg as u8,
        decode::MM => MM | of.reg as u8,
        _ => NONE,
    }
}

/// `HANDLERS[op]`: the first handler of an operation's shapes, and which shapes it has.
#[derive(Clone, Copy, PartialEq)]
#[repr(u8)]
enum Family { Any, Arithmetic, Mov, Lea, Step, Push, Pop, Test, Jump, Shift, Wider, Set, Move,
    Alone, Multiply }

const OPS: usize = long::OPS.len();
static FAMILIES: [(Family, u8); OPS] = {
    let mut of = [(Family::Any, 0); OPS];
    let arithmetic = [ADD, OR, ADC, SBB, AND, SUB, XOR, CMP];
    let mut k = 0;
    while k < 8 {
        of[arithmetic[k] as usize] = (Family::Arithmetic, k as u8);
        k += 1;
    }
    let rest = [(MOV, Family::Mov, 0), (LEA, Family::Lea, what::LEA), (INC, Family::Step, what::INC),
        (DEC, Family::Step, what::DEC), (PUSH, Family::Push, 0), (POP, Family::Pop, 0),
        (TEST, Family::Test, 0), (JCC, Family::Set, what::JCC), (JMP, Family::Jump, 0),
        (CALL, Family::Jump, 1), (RET, Family::Alone, what::RET), (SHL, Family::Shift, what::SHL),
        (SAL, Family::Shift, what::SHL), (SHR, Family::Shift, what::SHR),
        (SAR, Family::Shift, what::SAR), (MOVZX, Family::Wider, what::MOVZX),
        (MOVSX, Family::Wider, what::MOVSX), (MOVSXD, Family::Wider, what::MOVSX), (SETCC, Family::Set, what::SETCC),
        (CMOVCC, Family::Move, what::CMOVCC), (LEAVE, Family::Alone, what::LEAVE),
        (IMUL, Family::Multiply, what::IMUL), (NOP, Family::Alone, what::NOP)];
    k = 0;
    while k < rest.len() {
        of[rest[k].0 as usize] = (rest[k].1, rest[k].2 as u8);
        k += 1;
    }
    of
};

/// Of the instructions read again, their records another's by then, one run of so many in
/// `KEPT_OF` is kept and pushes others out, the rest are run and forgotten: in a loop longer than
/// the ring each would push out the one wanted next, and none was ever found.
const RUN: u32 = 64;
const KEPT_OF: u32 = 4;

/// The ring of records and where in it an address's lies.
#[derive(Clone, Copy)]
pub struct Records {
    /// A power of two of them, and two past them that are never any instruction's to be found by:
    /// one not kept is read into the first, and the second is beside it.
    ring: *mut Record,
    count: u32,
    /// A word an address, by its low bits: twice as many as there are records.
    places: *mut u16,
}

impl Records {
    pub const NONE: Records = Records { ring: core::ptr::null_mut(), count: 0,
        places: core::ptr::null_mut() };

    /// In memory of zeros: `count` records and two, and the places after them.
    pub unsafe fn lying(at: *mut u8, count: u32) -> Records {
        let ring = at as *mut Record;
        Records { ring, count, places: ring.add(count as usize + 2) as *mut u16 }
    }

    #[inline(always)]
    unsafe fn place(&self, eip: W) -> *mut u16 {
        self.places.add(((eip as u32 ^ eip as u32 >> 15) & self.count * 2 - 1) as usize)
    }

    /// Where an address's record is if it has one, which the record says (`is_of`).
    #[inline(always)]
    pub unsafe fn find(&self, eip: W) -> *mut Record {
        self.ring.add(*self.place(eip) as usize)
    }

    #[inline(always)]
    pub unsafe fn at(&self, index: u32) -> *mut Record {
        self.ring.add(index as usize)
    }

    /// Where an instruction is read to for want of a record, `met` being the one found for it.
    pub unsafe fn place_of(&self, eip: W, met: *mut Record, m: &mut Machine) -> u32 {
        // Other bytes lie at its address now.
        if (*met).is_at(eip) {
            return met.offset_from(self.ring) as u32;
        }
        // It had one.
        if *self.place(eip) != 0 {
            m.read_again = m.read_again.wrapping_add(1);
            if m.read_again / RUN % KEPT_OF != 0 {
                return self.count;
            }
        }
        m.next_record
    }

    /// The record at `index` is `eip`'s from now on, where it is to be found again.
    pub unsafe fn took(&self, eip: W, index: u32, m: &mut Machine) {
        if index == self.count {
            (*self.at(index)).tag = 0;
        // One longer than what is kept has no address, and gives its place to the next.
        } else if (*self.at(index)).tag != 0 {
            *self.place(eip) = index as u16;
            if index == m.next_record {
                m.next_record = index + 1 & self.count - 1;
            }
        }
    }
}

impl Record {
    #[inline(always)]
    pub fn length(&self) -> u32 {
        (self.more & LENGTH) as u32
    }

    /// Whether this is of an instruction that lay at `eip`, whatever lies there now.
    pub fn is_at(&self, eip: W) -> bool {
        #[cfg(long)]
        if self.tag_high != (eip >> 32) as u32 {
            return false;
        }
        self.tag == (eip as u32).wrapping_add(1)
    }

    /// Whether this is the instruction at `eip`, whose bytes lie at `code`, `KEPT` of them.
    #[inline(always)]
    pub unsafe fn is_of(&self, eip: W, code: *const u8) -> bool {
        #[cfg(long)]
        if self.tag_high != (eip >> 32) as u32 {
            return false;
        }
        let kept = self.code.as_ptr() as *const u64;
        let head = core::ptr::read_unaligned(code as *const u64) ^ core::ptr::read_unaligned(kept);
        let length = self.length();
        self.tag == (eip as u32).wrapping_add(1) && if length <= 8 {
            head << (64 - 8 * length & 63) == 0
        } else {
            head == 0 && (core::ptr::read_unaligned(code.add(8) as *const u32) ^ self.code[2])
                << (96 - 8 * length & 31) == 0
        }
    }

    /// The instruction at `eip` read into this record from its bytes, `room` of them that run. One
    /// longer than what is kept is no address's. The bytes are the caller's own copy: read here
    /// from the program's memory, what is kept could be another thread's write past what is decoded.
    #[inline(never)]
    pub unsafe fn read(&mut self, eip: W, code: [u8; 16], room: u32) -> Result<(), Unread> {
        self.tag = 0;
        let from = eip as u32;
        let mut past = false;
        let one = match decode::decode_as::<_, WIDE>(&mut |at: u32| {
            let at = at.wrapping_sub(from);
            past |= at >= room;
            if at < room { code[(at & 15) as usize] } else { 0 }
        }, from) {
            _ if past => return Err(Unread::Beyond),
            Decoded::One(one) => one,
            Decoded::Refused(_) => {
                // A lock before what takes none is no instruction, whatever follows.
                let locked = code.iter().take(room.min(14) as usize)
                    .take_while(|&&byte| is_prefix(byte)).any(|&byte| byte == 0xf0);
                return Err(if locked { Unread::Invalid } else { Unread::Unknown });
            }
        };
        let (family, first) = FAMILIES[one.op as usize];
        self.fill(eip, &one);
        self.what = self.handler(&one, family, first as u16);
        if one.length as u32 <= KEPT {
            let words: [u32; 4] = core::mem::transmute(code);
            self.code.copy_from_slice(&words[..3]);
            self.tag = from.wrapping_add(1);
            #[cfg(long)]
            { self.tag_high = (eip >> 32) as u32; }
        }
        Ok(())
    }

    #[inline(always)]
    fn fill(&mut self, eip: W, one: &Ins) {
        let [a, b, c] = &one.ops;
        self.a = operand(a);
        self.b = operand(b);
        self.sizes = code_of(if one.n == 0 { one.size } else { a.size }) | code_of(b.size) << 3;
        self.more = one.length | if one.narrow { NARROW } else { 0 } | if one.mmx { OF_MMX } else { 0 }
            | if one.n == 2 { OF_TWO } else { 0 } | if one.rex & 8 != 0 { QUADWORD } else { 0 };
        self.way = if one.near { SHORT } else { 0 } | if one.lock { LOCK } else { 0 }
            | if one.rep { REP } else { 0 } | if one.repne { REPNE } else { 0 };
        self.disp = 0;
        self.imm = one.cc as W;
        self.held(NO_REG, NO_REG);
        if !one.memory {
            // Of memory no operand names, by edi alone.
            self.way |= based(one.segment.unwrap_or(0));
        }
        for (k, one) in [a, b, c].into_iter().take(one.n as usize).enumerate() {
            match one.kind {
                decode::MEM => {
                    self.disp = whole(eip, one);
                    self.way |= one.scale.trailing_zeros() as u8 | based(one.segment());
                    self.held(one.base as u8, one.index as u8);
                }
                // `enter` has two, a word and a byte.
                decode::IMM if k == 1 && a.kind == decode::IMM => {
                    self.imm |= (one.value as W) << 16;
                }
                decode::IMM => self.imm = one.disp() as W,
                decode::REL => self.disp = target(eip, one),
                decode::REG if k == 2 => self.imm = BY_CL,
                _ => {}
            }
        }
    }

    /// Which handler runs it: by the operands' kinds and sizes, 32 bits or a register's.
    #[inline(always)]
    fn handler(&mut self, one: &Ins, family: Family, first: u16) -> u16 {
        let general = what::GENERAL + one.op;
        if self.way & LOCK != 0 {
            return general;
        }
        let (a, b) = (self.a & KIND, self.b & KIND);
        let plain = one.ops[0].size == 4 || WIDE && one.ops[0].size == 8;
        let own = !one.narrow;
        let any = matches!(a, REG | REG_HIGH | MEM) && matches!(b, REG | REG_HIGH | MEM | IMM | NONE);
        match family {
            Family::Arithmetic => match (a, b) {
                (REG, REG) if plain => what::REG_REG + first,
                (REG, MEM) if plain => what::REG_MEM + first,
                (REG, IMM) if plain => what::REG_IMM + first,
                (MEM, REG) if plain => what::MEM_REG + first,
                (MEM, IMM) if plain => what::MEM_IMM + first,
                _ => what::ANY_ARITHMETIC + first,
            },
            Family::Mov => match (a, b) {
                (REG, REG) if plain => what::MOV_REG_REG,
                (REG, MEM) if plain => what::MOV_REG_MEM,
                (REG, IMM) if plain => what::MOV_REG_IMM,
                (MEM, REG) if plain => what::MOV_MEM_REG,
                (MEM, IMM) if plain => what::MOV_MEM_IMM,
                _ if any => what::ANY_MOV,
                _ => general,
            },
            Family::Lea if plain => first,
            Family::Step if a == REG && plain => first,
            Family::Push if own && a == REG => what::PUSH,
            Family::Push if own && matches!(a, MEM | IMM) => what::PUSH_ANY,
            Family::Pop if own && a == REG => what::POP,
            Family::Test if (a, b) == (REG, REG) && plain => what::TEST,
            Family::Test => what::ANY_TEST,
            // A branch of 16 bits is cut to them, which the decoder has done.
            Family::Jump if one.ops[0].kind == decode::REL => {
                if first == 0 { what::JMP } else if own || WIDE { what::CALL } else { general }
            }
            Family::Jump if own || WIDE => {
                if first == 0 { what::JMP_ANY } else { what::CALL_ANY }
            }
            Family::Shift if a == REG && plain && b == IMM => first,
            Family::Wider | Family::Set => first,
            Family::Move => first,
            Family::Alone if first == what::NOP || own => first,
            Family::Multiply if one.n > 1 && plain => first,
            _ => general,
        }
    }

    #[cfg(not(long))]
    fn held(&mut self, base: u8, index: u8) {
        self.held = base & 15 | index << 4;
    }

    #[cfg(long)]
    fn held(&mut self, base: u8, index: u8) {
        self.base = base;
        self.index = index;
    }

    #[inline(always)]
    fn base(&self) -> u32 {
        #[cfg(not(long))]
        { (self.held & 15) as u32 }
        #[cfg(long)]
        { self.base as u32 }
    }

    #[inline(always)]
    fn index(&self) -> u32 {
        #[cfg(not(long))]
        { (self.held >> 4) as u32 }
        #[cfg(long)]
        { self.index as u32 }
    }

    /// The operand's address without its segment's base.
    #[inline(always)]
    pub unsafe fn offset(&self) -> W {
        let m = crate::run_machine::machine();
        let mut at = self.disp;
        if self.base() < 16 - !WIDE as u32 {
            at = at.wrapping_add(m.reg(self.base()));
        }
        if self.index() < 16 - !WIDE as u32 {
            at = at.wrapping_add(m.reg(self.index()) << (self.way & SCALE));
        }
        if self.way & SHORT != 0 { if WIDE { at as u32 as W } else { at & 0xffff } } else { at }
    }

    #[inline(always)]
    pub unsafe fn segment_base(&self) -> W {
        if self.way & (FS_BASED | GS_BASED) == 0 { 0 } else { self.based() }
    }

    #[cold]
    #[inline(never)]
    unsafe fn based(&self) -> W {
        let m = crate::run_machine::machine();
        if self.way & FS_BASED != 0 { *m.fs_base } else { *m.gs_base }
    }

    #[inline(always)]
    pub unsafe fn address(&self) -> W {
        self.offset().wrapping_add(self.segment_base())
    }

    #[inline(always)]
    pub fn size_a(&self) -> u32 {
        SIZES[(self.sizes & 7) as usize] as u32
    }

    #[inline(always)]
    pub fn size_b(&self) -> u32 {
        SIZES[(self.sizes >> 3 & 7) as usize] as u32
    }

    /// A size of up to 8 bytes by its place: 0 for one.
    #[inline(always)]
    pub fn si(&self) -> u32 {
        (self.sizes as u32 & 7).wrapping_sub(1)
    }

    #[inline(always)]
    pub fn has(&self, prefix: u8) -> bool {
        self.way & prefix != 0
    }

    /// By half as many bits of address as a register has.
    #[inline(always)]
    pub fn short(&self) -> bool {
        self.way & SHORT != 0
    }

    #[inline(always)]
    pub fn says(&self, more: u8) -> bool {
        self.more & more != 0
    }

    /// The width an instruction of no operand, or of the stack, works at.
    #[inline(always)]
    pub fn width(&self) -> u32 {
        if self.more & NARROW != 0 { 2 } else { crate::run_machine::WORD }
    }
}

/// The segments that have a base.
fn based(segment: u8) -> u8 {
    match segment {
        4 => FS_BASED,
        5 if WIDE => GS_BASED,
        _ => 0,
    }
}

/// A register's number as `reg_of` takes it, of an operand that names one.
#[inline(always)]
pub fn number(of: u8) -> u32 {
    of as u32 & 15 | if of & KIND == REG_HIGH { HIGH } else { 0 }
}

#[inline(always)]
pub fn kind(of: u8) -> u8 {
    of & KIND
}

/// Why an instruction was not read: it goes on where nothing runs, it is none (`#UD`), or it is
/// one nobody has code for.
pub enum Unread { Beyond, Invalid, Unknown }

fn is_prefix(byte: u8) -> bool {
    matches!(byte, 0x66 | 0x67 | 0xf0 | 0xf2 | 0xf3 | 0x26 | 0x2e | 0x36 | 0x3e | 0x64 | 0x65)
        || WIDE && byte & 0xf0 == 0x40
}

/// An operand's displacement whole: one from the instruction's end was made an address in its
/// block of 4 GiB, and is moved into the instruction's.
#[inline(always)]
fn whole(eip: W, of: &Operand) -> W {
    #[cfg(long)]
    if of.rip() {
        return (of.disp() as u64).wrapping_add(eip & !0xffff_ffff);
    }
    let _ = eip;
    of.disp() as W
}

#[inline(always)]
fn target(eip: W, of: &Operand) -> W {
    #[cfg(long)]
    return (of.disp() as u64).wrapping_add(eip & !0xffff_ffff);
    #[cfg(not(long))]
    { let _ = eip; of.value }
}
