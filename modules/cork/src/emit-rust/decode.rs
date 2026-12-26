/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! decode - one instruction from its bytes (`decode/decoder.js`, 32-bit code).
//!
//! Any instruction is measured, since a leaf is looked through whatever it holds; only the
//! operands of the slice's operations are read out.

use crate::tables::*;

pub const REG: u8 = 1;
pub const MEM: u8 = 2;
pub const IMM: u8 = 3;
pub const REL: u8 = 4;
/// A segment register, by its number in `value`.
pub const SEG: u8 = 6;
/// A register of the x87 stack: ST(`reg`).
pub const X87: u8 = 7;
/// A vector register, and one of MMX.
pub const XMM: u8 = 8;
pub const MM: u8 = 9;

/// The sizes of the memory forms that name their own, from form 0x91 on.
const FIXED_SIZES: [u8; 6] = [2, 4, 8, 10, 28, 108];

pub const CF: u32 = 1;
pub const PF: u32 = 1 << 2;
pub const AF: u32 = 1 << 4;
pub const ZF: u32 = 1 << 6;
pub const SF: u32 = 1 << 7;
pub const TF: u32 = 1 << 8;
pub const DF: u32 = 1 << 10;
pub const OF: u32 = 1 << 11;
/// What a program may write of the flags (`USER_FLAGS`): NT, AC and ID too.
pub const USER_FLAGS: u32 = CF | PF | AF | ZF | SF | TF | DF | OF | 1 << 14 | 1 << 18 | 1 << 21;
pub const ARITH_FLAGS: u32 = CF | PF | AF | ZF | SF | OF;

// Segments by their number.
const ES: u8 = 0;
const SS: u8 = 2;
pub const DS: u8 = 3;
const FS: u8 = 4;
const SEGMENT: u8 = 7;
/// Of 16 bits of address, or of 64; and from the instruction's end, the displacement the address
/// itself.
const SHORT: u8 = 1 << 3;
const LONG: u8 = 1 << 4;
const RIP: u8 = 1 << 5;

/// An operand: a register and whether its high byte, an address, a value or a target.
#[derive(Clone, Copy, PartialEq)]
pub struct Operand {
    pub kind: u8,
    pub size: u8,
    pub reg: i8,
    pub high: bool,
    pub base: i8,
    pub index: i8,
    pub scale: u8,
    /// How an address is reached: its segment's number, all but `FS` lying at zero and `GS` told
    /// apart as it is, and `SHORT`, `LONG` and `RIP`. One byte, as a region has thousands.
    pub way: u8,
    pub value: u32,
    /// The value's high half: a displacement's, by its sign but for an address of its own, and an
    /// immediate's of 8 bytes.
    pub upper: u32,
}

pub const NONE: Operand = Operand {
    kind: 0, size: 0, reg: 0, high: false, base: -1, index: -1, scale: 1, way: DS, value: 0,
    upper: 0,
};

impl Operand {
    /// The value whole: a displacement, or an immediate of 8 bytes.
    pub fn disp(&self) -> i64 {
        (self.upper as i64) << 32 | self.value as i64
    }

    /// The same with another displacement of 32 bits.
    pub fn at(&self, value: u32) -> Operand {
        Operand { value, upper: (value as i32 >> 31) as u32, ..*self }
    }

    /// By as many bits of address as registers have, `word` bytes, and not from the instruction's
    /// own place.
    pub fn reaches_whole(&self, word: u8) -> bool {
        self.way & (SHORT | RIP) == 0 && (word == 4 || self.way & LONG != 0)
    }

    /// By sixteen bits of address.
    pub fn short(&self) -> bool {
        self.way & SHORT != 0
    }

    fn segment(&self) -> u8 {
        self.way & SEGMENT
    }

    pub fn is_reg(&self, size: u8) -> bool {
        self.kind == REG && self.size == size
    }

    /// From the thread block's base.
    pub fn fs(&self) -> bool {
        self.segment() == FS
    }

    /// In a segment that is told apart: no plan answers for its accesses.
    pub fn segmented(&self) -> bool {
        self.segment() >= FS
    }

    /// The same address whatever the segment.
    pub fn unsegmented(&self) -> Operand {
        Operand { way: self.way & !SEGMENT | DS, ..*self }
    }

    /// On the stack pointer alone.
    pub fn on_stack(&self) -> bool {
        self.kind == MEM && self.base == 4 && self.index < 0
    }
}

#[derive(Clone, Copy)]
pub struct Ins {
    pub eip: u32,
    pub op: u16,
    pub length: u8,
    pub size: u8,
    pub n: u8,
    pub cc: u8,
    pub faults: u8,
    pub memory: bool,
    pub rep: bool,
    pub repne: bool,
    /// A segment's prefix, whichever.
    pub segmented: bool,
    /// The operand-size prefix.
    pub narrow: bool,
    /// The address-size prefix.
    pub near: bool,
    pub lock: bool,
    /// A call through the slot of a stub it was made to, whose jump runs with it.
    pub stub: bool,
    /// It has an mm register, or is `emms`.
    pub mmx: bool,
    pub r: u16,
    pub w: u16,
    pub u: u16,
    /// Its opcode: the byte, 256 more after 0f, and from bit 9 a group's row and one, or 9 and 10
    /// for the bytes after 0f 38 and 0f 3a; from bit 13 the prefix that names it, 66, f3 or f2; an
    /// x87 one's with bit 15, the first byte's low three bits and the second byte.
    pub opcode: u16,
    pub ops: [Operand; 3],
}

/// A call formed as something else than it is: through the slot of an import's stub it goes to, or
/// as a runtime's routine.
#[derive(Clone, Copy)]
pub struct Called {
    pub eip: u32,
    /// None: the stub's slot alone.
    pub routine: Option<Routine>,
    pub slot: u32,
}

/// A runtime routine a call is made as (`crt.rs`): which, how many instructions were formed before
/// it, the word the runtime set for it, and the import's slot it was found through, if any.
#[derive(Clone, Copy)]
pub struct Routine {
    pub kind: u8,
    pub lead: u8,
    pub word: u32,
    pub slot: u32,
    pub target: u32,
}

impl Ins {
    /// The routine as an instruction in the place of `call`: what it is lies in its operands'
    /// room, which it has none of.
    pub fn of_routine(call: &Ins, length: u8, routine: Routine) -> Ins {
        let told = Operand { size: routine.lead, reg: routine.kind as i8, value: routine.word, ..NONE };
        let slot = Operand { value: routine.slot, ..NONE };
        let target = Operand { value: routine.target, ..NONE };
        Ins { op: CRT, length, n: 0, memory: false, r: 0, w: 0, u: ARITH_FLAGS as u16, faults: 0,
            ops: [told, slot, target], ..*call }
    }

    pub fn routine(&self) -> Routine {
        let [told, slot, target] = &self.ops;
        Routine { kind: told.reg as u8, lead: told.size, word: told.value, slot: slot.value,
            target: target.value }
    }

    pub fn operands(&self) -> &[Operand] {
        &self.ops[..self.n as usize]
    }

    /// Whether an operand is of a kind.
    pub fn names(&self, kind: u8) -> bool {
        self.operands().iter().any(|operand| operand.kind == kind)
    }

    /// The XMM registers it names, and the one a string compare's mask goes to unnamed.
    pub fn vectors(&self) -> impl Iterator<Item = u8> + use<'_> {
        let implied = matches!(self.op, PCMPESTRM | PCMPISTRM).then_some(0);
        self.operands().iter().filter(|operand| operand.kind == XMM)
            .map(|operand| operand.reg as u8).chain(implied)
    }

    pub fn repeats(&self) -> bool {
        self.rep || self.repne
    }

    /// The flags it writes or leaves undefined.
    pub fn changed(&self) -> u32 {
        (self.w | self.u) as u32
    }

    /// The flags it reads: a divide all of them, which its fault's handler sees.
    pub fn reads(&self) -> u32 {
        self.r as u32 | if self.faults == 4 { ARITH_FLAGS } else { 0 }
    }

    pub fn next(&self) -> u32 {
        self.eip.wrapping_add(self.length as u32)
    }

    /// The same count of a shift: -2 for no shift, -1 where it is dynamic.
    pub fn shift_count(&self) -> i32 {
        if !matches!(self.op, SHL | SAL | SHR | SAR | ROL | ROR | RCL | RCR | SHLD
            | SHRD) {
            return -2;
        }
        let count = &self.ops[self.n as usize - 1];
        if count.kind != IMM { -1 } else { (count.value & 31) as i32 }
    }
}

pub enum Decoded {
    One(Ins),
    /// None: its opcode as an instruction's (`Ins::opcode`), or `NAMELESS`.
    Refused(u16),
}

struct Cursor<'a, R: FnMut(u32) -> u8> {
    read: &'a mut R,
    from: u32,
    at: u32,
    long: bool,
    modrm: i32,
}

/// What is longer than fifteen bytes has no opcode to name.
pub const NAMELESS: u16 = 0xffff;

impl<R: FnMut(u32) -> u8> Cursor<'_, R> {
    fn name(&self, text: u16) -> u16 {
        if self.long { NAMELESS } else { text }
    }

    fn next(&mut self) -> u32 {
        if self.at.wrapping_sub(self.from) >= 15 {
            self.long = true;
            return 0;
        }
        let byte = (self.read)(self.at);
        self.at = self.at.wrapping_add(1);
        byte as u32
    }

    fn modrm(&mut self) -> u32 {
        if self.modrm < 0 {
            self.modrm = self.next() as i32;
        }
        self.modrm as u32
    }

    fn word(&mut self) -> u32 {
        self.next() | self.next() << 8
    }

    fn dword(&mut self) -> u32 {
        self.word() | self.word() << 16
    }

    /// The address of a ModRM byte that names memory; a 16-bit one is only passed over.
    fn memory(&mut self, wide: bool) -> Operand {
        let m = self.modrm();
        let (mode, rm) = (m >> 6, m & 7);
        let mut out = Operand { kind: MEM, ..NONE };
        if !wide {
            const FROM: [(i8, i8); 8] = [(3, 6), (3, 7), (5, 6), (5, 7), (-1, 6), (-1, 7), (5, -1),
                (3, -1)];
            out.way = SHORT;
            if mode == 0 && rm == 6 {
                out.value = self.word();
                return out;
            }
            (out.base, out.index) = FROM[rm as usize];
            if mode == 1 {
                out.value = self.next() as i8 as i32 as u32;
            } else if mode == 2 {
                out.value = self.word() as i16 as i32 as u32;
            }
            return out.at(out.value);
        }
        if rm == 4 {
            let sib = self.next();
            out.scale = 1 << (sib >> 6);
            out.index = (sib >> 3 & 7) as i8;
            if out.index == 4 {
                out.index = -1;
            }
            out.base = (sib & 7) as i8;
            if out.base == 5 && mode == 0 {
                out.base = -1;
                out.value = self.dword();
            }
        } else if rm == 5 && mode == 0 {
            out.value = self.dword();
        } else {
            out.base = rm as i8;
        }
        if mode == 1 {
            out.value = self.next() as i8 as i32 as u32;
        } else if mode == 2 {
            out.value = self.dword();
        }
        out.at(out.value)
    }
}

/// A vector register or, by the form's fourth bit, one of MMX.
fn vector(form: u8, reg: u32, size: u8) -> Operand {
    Operand { kind: if form & 8 != 0 { MM } else { XMM }, size, reg: reg as i8, ..NONE }
}

fn register(index: u32, size: u8) -> Operand {
    if size == 1 {
        Operand { kind: REG, size, reg: (index & 3) as i8, high: index >= 4, ..NONE }
    } else {
        Operand { kind: REG, size, reg: index as i8, ..NONE }
    }
}

/// The instruction at `eip`, its bytes asked of `read` in order.
pub fn decode<R: FnMut(u32) -> u8>(read: &mut R, eip: u32) -> Decoded {
    let mut c = Cursor { read, from: eip, at: eip, long: false, modrm: -1 };
    let (mut lock, mut rep, mut repne, mut narrow, mut near) = (false, false, false, false, false);
    let mut segment = None;
    let mut opcode = c.next();
    loop {
        match opcode {
            0x66 => narrow = true,
            0x67 => near = true,
            0xf0 => lock = true,
            0xf2 => (repne, rep) = (true, false),
            0xf3 => (rep, repne) = (true, false),
            0x26 | 0x2e | 0x36 | 0x3e => segment = Some((opcode >> 3 & 3) as u8),
            0x64 | 0x65 => segment = Some((opcode & 7) as u8),
            _ => break,
        }
        if c.long {
            return Decoded::Refused(NAMELESS);
        }
        opcode = c.next();
    }
    let mut operand_size: u8 = if narrow { 2 } else { 4 };
    let mut z = opcode & 7;
    let mut text = opcode as u16;
    let mut entry;
    if (0xd8..=0xdf).contains(&opcode) {
        let m = c.modrm();
        let map = (opcode - 0xd8) as usize;
        // Named by its two bytes, as the JavaScript's text of it is.
        text = (0x8000 | map << 8) as u16 | m as u16;
        entry = if m < 0xc0 { X87_MEM[map * 8 + (m >> 3 & 7) as usize] }
            else { X87_REG[map * 64 + (m & 63) as usize] };
    } else if opcode == 0x0f {
        let second = c.next();
        z = second & 7;
        text = 256 | second as u16;
        let mut sized = false;
        if second == 0x38 || second == 0x3a {
            let third = c.next();
            z = third & 7;
            text = 256 | third as u16 | if second == 0x38 { 9 } else { 10 } << 9;
            entry = if second == 0x38 { THREE_38[third as usize] } else { THREE_3A[third as usize] };
            sized = second == 0x38 && (third == 0xf0 || third == 0xf1);
        } else {
            entry = TWO[second as usize];
        }
        if entry & 0xc000 == 0x8000 {
            let key = if rep { 2 } else if repne { 3 } else if narrow && !sized { 1 } else { 0 };
            entry = PREFIXED[(entry & 0x3fff) as usize][key];
            text |= (key as u16) << 13;
            if key != 0 {
                (rep, repne) = (false, false);
                if !sized {
                    narrow = false;
                }
            }
            if sized && narrow {
                operand_size = 2;
            }
        }
    } else {
        entry = ONE[opcode as usize];
    }
    if entry & 0xc000 == 0x4000 {
        let row = c.modrm() >> 3 & 7;
        entry = GROUPS[(entry & 0x3fff) as usize][row as usize];
        text |= (row as u16 + 1) << 9;
    }
    if entry & 0xc000 == 0xc000 {
        let row = (c.modrm() >= 0xc0) as usize;
        entry = BY_MOD[(entry & 0x3fff) as usize][row];
    }
    if entry < 2 || c.long {
        return Decoded::Refused(c.name(text));
    }
    let row = &ENTRIES[entry as usize - 2];
    if row.modrm {
        c.modrm();
    }
    let sized = |code: u8| [0, 1, 2, operand_size, 4, 8, 16, 0][(code & 7) as usize];
    let mut ops = [NONE; 3];
    let mut memory = false;
    let mut mmx = text == 0x177;
    let reach = if near { SHORT } else { 0 };
    let mut main = 0;
    for k in 0..row.n as usize {
        let form = row.forms[k];
        let size = sized(form);
        let one = match form >> 4 {
            class @ (1 | 2 | 0xb | 0xc) => {
                let m = c.modrm();
                if m >= 0xc0 {
                    if class == 2 {
                        return Decoded::Refused(c.name(text));
                    }
                    if class == 1 { register(m & 7, size) } else { vector(form, m & 7, size) }
                } else if class == 0xc {
                    // Its address is read all the same, as the JavaScript does.
                    c.memory(!near);
                    return Decoded::Refused(c.name(text));
                } else {
                    Operand { size, ..c.memory(!near) }
                }
            }
            3 => register(c.modrm() >> 3 & 7, size),
            4 => register(z, size),
            5 => {
                let (size, value) = match form & 15 {
                    1 => (1, c.next()),
                    2 => {
                        let value = c.next() as i8 as i32 as u32;
                        (operand_size, if operand_size == 2 { value & 0xffff } else { value })
                    }
                    3 => (2, c.word()),
                    _ => (operand_size, if operand_size == 2 { c.word() } else { c.dword() }),
                };
                Operand { kind: IMM, size, value, ..NONE }
            }
            6 => {
                let value = if form & 15 == 1 {
                    let value = c.next() as i8 as i32 as u32;
                    if operand_size == 2 { value & 0xffff } else { value }
                } else if operand_size == 2 {
                    c.word() as i16 as i32 as u32
                } else {
                    c.dword()
                };
                Operand { kind: REL, size: 4, value, ..NONE }
            }
            7 => {
                let value = if near { c.word() } else { c.dword() };
                Operand { kind: MEM, size, value, way: reach, ..NONE }
            }
            8 => match form & 7 {
                0 => register(0, 1),
                1 => register(1, 1),
                2 => register(0, 2),
                3 => register(2, 2),
                4 => register(0, operand_size),
                n => register(n as u32 - 5, 4),
            },
            9 if form == 0x90 => Operand { kind: IMM, size: 1, value: 1, ..NONE },
            9 => {
                Operand { size: FIXED_SIZES[(form & 15) as usize - 1], ..c.memory(!near) }
            }
            0xa if form & !1 == 0xa8 => {
                let reg = if form & 1 != 0 { c.modrm() as i8 & 7 } else { 0 };
                Operand { kind: X87, size: 10, reg, ..NONE }
            }
            0xa => vector(form, if form == 0xa0 { 0 } else { c.modrm() >> 3 & 7 }, size),
            0xd => {
                if c.modrm() >> 3 & 7 > 5 {
                    return Decoded::Refused(c.name(text));
                }
                Operand { kind: SEG, value: c.modrm() >> 3 & 7, ..NONE }
            }
            0xe => Operand { kind: SEG, value: form as u32 & 15, ..NONE },
            0xf if form == 0xf0 => {
                Operand { kind: MEM, size: 1, base: 3, index: 0, way: reach, ..NONE }
            }
            0xf => {
                // The source by esi takes a segment, the destination by edi none.
                let source = form & 8 == 0;
                Operand { kind: MEM, size, base: if source { 6 } else { 7 }, way: reach, ..NONE }
            }
            _ => NONE,
        };
        // The destination by edi is in ES whatever the prefix.
        let one = Operand { way: one.way & !SEGMENT | match one.kind {
            MEM if form >> 3 == 0x1f => ES,
            MEM => segment.unwrap_or(if matches!(one.base, 4 | 5) { SS } else { DS }),
            _ => DS,
        }, ..one };
        memory |= one.kind == MEM;
        mmx |= one.kind == MM;
        if k == 0 && one.kind != SEG {
            main = one.size;
        }
        ops[k] = one;
    }
    if c.long {
        return Decoded::Refused(NAMELESS);
    }
    let length = c.at.wrapping_sub(eip);
    if row.n > 0 && ops[0].kind == REL {
        ops[0].value = eip.wrapping_add(length).wrapping_add(ops[0].value);
    }
    let lockable = matches!(row.op, ADD | ADC | AND | DEC | INC | NEG | NOT | OR | SBB | SUB | XOR
        | BTC | BTR | BTS | CMPXCHG | CMPXCHG8B | XADD | XCHG);
    if lock && (!lockable || ops[0].kind != MEM) || lock && !memory
        || ops[0].kind == SEG && ops[0].value == 1 && row.op == MOV {
        return Decoded::Refused(c.name(text));
    }
    Decoded::One(Ins {
        eip,
        op: row.op,
        length: length as u8,
        size: if main != 0 { main } else { operand_size },
        n: row.n,
        cc: row.cc,
        faults: row.faults,
        memory,
        rep,
        repne,
        segmented: segment.is_some(),
        narrow,
        near,
        lock,
        stub: false,
        mmx,
        r: row.r,
        w: row.w,
        u: row.u,
        opcode: text,
        ops,
    })
}
