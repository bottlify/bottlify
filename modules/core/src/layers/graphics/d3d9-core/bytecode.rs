/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Borrowed D3D9 shader stream. No allocation, JS callbacks or game-specific tables.
//! A translator can consume one Instruction at a time without retaining the input.
const END: u32 = 0xffff;
const RELATIVE: u32 = 1 << 13;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Version {
    pub pixel: bool,
    pub major: u8,
    pub minor: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fault {
    Version,
    Opcode,
    Length,
    Operand,
    End,
    Capacity,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Error {
    pub why: Fault,
    pub at: usize,
}
type Result<T> = core::result::Result<T, Error>;

#[derive(Default, Clone, Copy)]
pub struct Operand {
    // Split register type in bits 31..27, register index in 26..16.
    // The low twelve bits carry the D3D swizzle/write mask and modifiers.
    pub register: u32,
    pub relative: u32,
}
impl Operand {
    fn unpack(t: u32) -> u32 {
        let kind = ((t >> 28) & 7) | ((t >> 8) & 24);
        (kind << 27) | ((t & 0x7ff) << 16) | ((t >> 16) & 0xfff)
    }
}
#[derive(Default, Clone, Copy)]
pub struct Instruction {
    pub at: usize,
    pub token: u32,
    pub dest: Operand,
    pub predicate: Operand,
    pub sources: [Operand; 4],
    pub count: u8,
    pub literal_count: u8,
    pub has_dest: bool,
    pub literals: [u32; 4],
    pub declaration: u32,
}

// Before SM2 the opcode, rather than a length field, specifies operand count.
fn shape(op: u32) -> Option<(bool, usize)> {
    Some(match op {
        0 | 28 | 29 | 39 | 42..=44 | 0xfffd => (false, 0),
        25 | 30 | 38 | 40 | 96 => (false, 1),
        26 | 27 | 41 | 45 => (false, 2),
        31 | 47 | 48 | 64..=66 | 81 | 87 => (true, 0),
        1 | 6 | 7 | 14..=16 | 19 | 35 | 36 | 46 | 67..=74 | 77..=79 | 82..=86 | 91 | 92 => {
            (true, 1)
        }
        2 | 3 | 5 | 8..=13 | 17 | 20..=24 | 32 | 33 | 76 | 89 | 94 | 95 => (true, 2),
        4 | 18 | 34 | 37 | 80 | 88 | 90 => (true, 3),
        93 => (true, 4),
        _ => return None,
    })
}

#[derive(Clone, Copy)]
pub struct Decoder<'a> {
    words: &'a [u32],
    pos: usize,
    pub version: Version,
    ended: bool,
}
impl<'a> Decoder<'a> {
    pub fn new(words: &'a [u32]) -> Result<Self> {
        let t = words.first().copied().unwrap_or(0);
        let major = (t >> 8) as u8;
        if !matches!(t >> 16, 0xfffe | 0xffff) || !(1..=3).contains(&major) {
            return Err(Error {
                why: Fault::Version,
                at: 0,
            });
        }
        Ok(Self {
            words,
            pos: 1,
            version: Version {
                pixel: (t >> 16) == 0xffff,
                major,
                minor: t as u8,
            },
            ended: false,
        })
    }
    /// Where the next instruction is: a subroutine's first, after its label.
    pub fn place(&self) -> usize {
        self.pos
    }
    /// Goes on from such a place.
    pub fn goes_to(&mut self, place: usize) {
        self.pos = place;
    }
    fn error(&self, why: Fault) -> Error {
        Error { why, at: self.pos }
    }
    fn word(&mut self, limit: usize) -> Result<u32> {
        if self.pos >= limit {
            return Err(self.error(Fault::Length));
        }
        let token = self.words[self.pos];
        self.pos += 1;
        Ok(token)
    }
    fn operand(&mut self, limit: usize) -> Result<Operand> {
        let token = self.word(limit)?;
        if token >> 31 == 0 {
            return Err(self.error(Fault::Operand));
        }
        let mut register = Operand::unpack(token);
        let relative = if token & RELATIVE == 0 {
            0
        } else {
            register |= 1 << 12;
            if self.version.major == 1 {
                3 << 27
            } else {
                let t = self.word(limit)?;
                if t >> 31 == 0 {
                    return Err(self.error(Fault::Operand));
                }
                Operand::unpack(t)
            }
        };
        Ok(Operand { register, relative })
    }
    pub fn next(&mut self) -> Result<Option<Instruction>> {
        if self.ended {
            return Ok(None);
        }
        let total = self.words.len();
        loop {
            if self.pos == total {
                return Err(self.error(Fault::End));
            }
            let at = self.pos;
            let token = self.word(total)?;
            if token == END {
                self.ended = true;
                return Ok(None);
            }
            let op = token & 0xffff;
            if op == 0xfffe {
                let n = ((token >> 16) & 0x7fff) as usize;
                if n > total - self.pos {
                    return Err(self.error(Fault::Length));
                }
                self.pos += n;
                continue;
            }
            let (has_dest, arity) = shape(op).ok_or(Error {
                why: Fault::Opcode,
                at,
            })?;
            let mut inst = Instruction {
                at,
                token,
                has_dest,
                ..Instruction::default()
            };
            if op == 0xfffd {
                inst.token = op;
                return Ok(Some(inst));
            }
            let sm2 = self.version.major >= 2;
            let limit = if sm2 {
                self.pos + ((token >> 24) & 15) as usize
            } else {
                total
            };
            if limit > total {
                return Err(self.error(Fault::Length));
            }
            let decl = if op == 31 { self.word(limit)? } else { 0 };
            if has_dest {
                inst.dest = self.operand(limit)?;
            }
            match op {
                31 => {
                    inst.declaration = if inst.dest.register >> 27 == 10 {
                        0x80000000 | ((decl >> 27) & 15)
                    } else {
                        (decl & 31) | ((decl >> 16) & 15) << 8
                    };
                }
                47 | 48 | 81 => {
                    inst.literal_count = if op == 47 { 1 } else { 4 };
                    for v in &mut inst.literals[..inst.literal_count as usize] {
                        *v = self.word(limit)?;
                    }
                }
                _ => {
                    if token & (1 << 28) != 0 {
                        inst.predicate = self.operand(limit)?;
                    }
                    let count =
                        if self.version.pixel && self.version.minor >= 4 && matches!(op, 64 | 66) {
                            1
                        } else {
                            arity
                        };
                    while if sm2 {
                        self.pos < limit
                    } else {
                        (inst.count as usize) < count
                    } {
                        if inst.count == 4 {
                            return Err(self.error(Fault::Capacity));
                        }
                        inst.sources[inst.count as usize] = self.operand(limit)?;
                        inst.count += 1;
                    }
                }
            }
            if sm2 && self.pos != limit {
                return Err(self.error(Fault::Length));
            }
            return Ok(Some(inst));
        }
    }
}
