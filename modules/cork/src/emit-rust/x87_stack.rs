/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! x87_stack - what an x87 or MMX instruction does to the register stack (`emit/x87-stack.js`,
//! `exactWrites` of `ir-x87.js`): where it moves the top, which registers `fxch` swaps, which
//! stack words it reads and leaves, which locals it writes.

use crate::decode::{Ins, X87 as ST};
use crate::tables::*;

/// Of the class x87.js emits: `fwait` too.
pub fn is_x87(one: &Ins) -> bool {
    one.opcode == 0x9b || one.opcode & 0x8000 != 0
}

/// A stack state: the top in bits 0-2, register k's local in bits 3k+3 to 3k+5. -1 is no state.
pub type State = i32;
pub const NO_STATE: State = -1;
pub const IDENTITY: State = 0o76543210 << 3;

/// The local that holds register k.
pub fn slot_of(state: State, k: i32) -> i32 {
    state >> (3 * k + 3) & 7
}

pub fn top_of(state: State) -> i32 {
    state & 7
}

pub fn with_top(state: State, top: i32) -> State {
    state & !7 | top & 7
}

/// The local that holds ST(i).
pub fn local_of(state: State, i: i32) -> i32 {
    slot_of(state, (state + i) & 7)
}

/// Whether ST(i)'s local is in a mask of locals.
pub fn is_in(locals: i32, state: State, i: i32) -> bool {
    locals >> local_of(state, i) & 1 != 0
}

/// Those that push, pop or swap; every other leaves the top and the registers' places alone.
enum Moves {
    Top(i32),
    Swap(i32),
    Reset,
    Stop,
}

fn moves_of(one: &Ins) -> Moves {
    if !is_x87(one) {
        // An MMX one puts the stack in its own state, as the processor does: the top at zero.
        return if one.mmx { Moves::Reset } else { Moves::Top(0) };
    }
    match one.op {
        FBLD => Moves::Stop,
        FLD | FILD | FLD1 | FLDZ | FLDPI | FLDL2E | FLDLN2 | FLDLG2 | FLDL2T | FXTRACT | FSINCOS
        | FPTAN | FDECSTP => Moves::Top(7),
        FPATAN | FYL2X | FYL2XP1 | FSTP | FISTP | FISTTP | FBSTP | FADDP | FSUBP | FSUBRP | FMULP
        | FDIVP | FDIVRP | FCOMP | FUCOMP | FCOMIP | FUCOMIP | FFREEP | FICOMP | FINCSTP => {
            Moves::Top(1)
        }
        FCOMPP | FUCOMPP => Moves::Top(2),
        FXCH => Moves::Swap(one.ops[1].reg as i32 & 7),
        FNINIT | FNSAVE => Moves::Reset,
        _ => Moves::Top(0),
    }
}

/// The state after an instruction, or none where it cannot be followed.
pub fn step(one: &Ins, state: State) -> State {
    match moves_of(one) {
        Moves::Top(by) => with_top(state, top_of(state) + by),
        Moves::Reset => with_top(state, 0),
        Moves::Stop => NO_STATE,
        Moves::Swap(i) => {
            let a = top_of(state);
            let c = (a + i) & 7;
            let (held, other) = (slot_of(state, a), slot_of(state, c));
            state & !(7 << (3 * a + 3) | 7 << (3 * c + 3)) | other << (3 * a + 3)
                | held << (3 * c + 3)
        }
    }
}

/// The state a block leaves from the one it starts in, or none.
pub fn after_block(code: &[Ins], mut state: State) -> State {
    for one in code {
        state = step(one, state);
        if state < 0 {
            break;
        }
    }
    state
}

/// What an instruction leaves of every register.
#[derive(Clone, Copy, PartialEq)]
pub enum Whole {
    Kept,
    Empty,
    Unknown,
}

/// What it leaves of C1, beside its push's clear.
#[derive(Clone, Copy, PartialEq)]
pub enum C1 {
    Keep,
    Clear,
    Lost,
}

/// What one instruction does to the stack words: the ST(i) it reads, those it writes, whether
/// it pushes, and the physical registers it leaves held (1), empty (0) or either (-1), in order.
#[derive(Clone, Copy)]
pub struct Use {
    sources: [i8; 4],
    source_count: usize,
    writes: [i8; 2],
    write_count: usize,
    pub pushes: bool,
    marks: [(i8, i8); 8],
    mark_count: usize,
    pub whole: Whole,
    pub c1: C1,
}

impl Use {
    pub fn sources(&self) -> &[i8] {
        &self.sources[..self.source_count]
    }

    pub fn writes(&self) -> &[i8] {
        &self.writes[..self.write_count]
    }

    pub fn marks(&self) -> &[(i8, i8)] {
        &self.marks[..self.mark_count]
    }

    fn mark(&mut self, physical: i32, held: i8) {
        self.marks[self.mark_count] = ((physical & 7) as i8, held);
        self.mark_count += 1;
    }

    fn source(&mut self, i: i8) {
        self.sources[self.source_count] = i;
        self.source_count += 1;
    }

    fn push(&mut self, top: i32, held: i8) {
        self.pushes = true;
        self.mark(top - 1, held);
    }

    fn pop(&mut self, top: i32, times: i32) {
        (0..times).for_each(|k| self.mark(top + k, 0));
    }

    /// Reads ST(a), and ST(b) where there is one, and writes them: held from then on. The
    /// sources are left each once.
    fn write(&mut self, top: i32, a: i8, b: Option<i8>) {
        let before = self.source_count;
        let read = self.sources;
        self.source_count = 0;
        for i in read[..before].iter().copied().chain([a]).chain(b) {
            if !self.sources().contains(&i) {
                self.source(i);
            }
        }
        self.write_count = 0;
        for i in [a].into_iter().chain(b) {
            self.writes[self.write_count] = i;
            self.write_count += 1;
            self.mark(top + i as i32, 1);
        }
    }
}

/// How many registers its last letters say it pops.
pub fn pops(op: u16) -> i32 {
    match op {
        FCOMPP | FUCOMPP => 2,
        FADDP | FSUBP | FSUBRP | FMULP | FDIVP | FDIVRP | FCOMP | FUCOMP | FICOMP | FCOMIP
        | FUCOMIP | FSTP | FISTP | FISTTP | FBSTP | FFREEP => 1,
        _ => 0,
    }
}

pub fn use_of(one: &Ins, top: i32) -> Use {
    let (dst, src) = (&one.ops[0], &one.ops[1]);
    let mut all = Use {
        sources: [0; 4], source_count: 0, writes: [0; 2], write_count: 0, pushes: false,
        marks: [(0, 0); 8], mark_count: 0, whole: Whole::Kept, c1: C1::Keep,
    };
    let out = &mut all;
    match one.op {
        FWAIT | FNOP | FNCLEX | FLDCW | FNSTSW | FNSTCW | FNSTENV => {}
        FINCSTP | FDECSTP => out.c1 = C1::Clear,
        FNINIT | FNSAVE => {
            out.whole = Whole::Empty;
            out.c1 = C1::Clear;
        }
        FLD => {
            if src.kind == ST {
                out.source(src.reg);
            }
            out.push(top, 1);
        }
        FILD | FLD1 | FLDZ | FLDPI | FLDL2E | FLDLN2 | FLDLG2 | FLDL2T => out.push(top, 1),
        FST | FSTP => {
            out.source(0);
            if dst.kind == ST {
                out.mark(top + dst.reg as i32, 1);
            }
            out.pop(top, pops(one.op));
        }
        FIST | FISTP | FISTTP | FBSTP => {
            out.source(0);
            out.pop(top, pops(one.op));
        }
        FXCH => {
            out.write(top, 0, Some(src.reg));
            out.c1 = C1::Clear;
        }
        FCMOVB | FCMOVE | FCMOVBE | FCMOVU | FCMOVNB | FCMOVNE | FCMOVNBE | FCMOVNU => {
            out.source(0);
            out.source(src.reg);
            out.write(top, 0, None);
        }
        FFREE | FFREEP => {
            out.mark(top + dst.reg as i32, 0);
            out.pop(top, pops(one.op));
        }
        FCHS | FABS => {
            out.write(top, 0, None);
            out.c1 = C1::Clear;
        }
        FSQRT | FRNDINT | F2XM1 | FSIN | FCOS => out.write(top, 0, None),
        FSINCOS | FPTAN => {
            // The push is on the paths that compute.
            out.write(top, 0, None);
            out.push(top, -1);
        }
        FXTRACT => {
            out.write(top, 0, None);
            out.push(top, 1);
        }
        FSCALE | FPREM | FPREM1 => {
            out.source(0);
            out.source(1);
            out.write(top, 0, None);
            if one.op != FSCALE {
                out.c1 = C1::Lost;
            }
        }
        FPATAN | FYL2X | FYL2XP1 => {
            out.source(0);
            out.source(1);
            out.write(top, 1, None);
            out.pop(top, 1);
        }
        FADD | FSUB | FSUBR | FMUL | FDIV | FDIVR | FADDP | FSUBP | FSUBRP | FMULP | FDIVP | FDIVRP
        | FIADD | FISUB | FISUBR | FIMUL | FIDIV | FIDIVR => {
            let target = if dst.kind == ST { dst.reg } else { 0 };
            out.source(target);
            if src.kind == ST {
                out.source(src.reg);
            }
            out.write(top, target, None);
            out.pop(top, pops(one.op));
        }
        FCOM | FCOMP | FCOMPP | FUCOM | FUCOMP | FUCOMPP | FTST | FICOM | FICOMP => {
            out.source(0);
            if matches!(one.op, FCOMPP | FUCOMPP) {
                out.source(1);
            } else if !matches!(one.op, FTST | FICOM | FICOMP) && src.kind == ST {
                out.source(src.reg);
            }
            out.pop(top, pops(one.op));
            out.c1 = C1::Clear;
        }
        FCOMI | FCOMIP | FUCOMI | FUCOMIP => {
            out.source(0);
            out.source(src.reg);
            out.pop(top, pops(one.op));
            out.c1 = C1::Clear;
        }
        FXAM => out.c1 = C1::Lost,
        _ => {
            // The environment taken back: nothing is known after it.
            out.whole = Whole::Unknown;
            out.c1 = C1::Lost;
        }
    }
    all
}

/// Whether the first of a block's x87 instructions to read or settle a register reads: a call
/// before it is then taken to have returned a float.
pub fn reads_first(code: &[Ins]) -> bool {
    for one in code.iter().filter(|one| is_x87(one)) {
        let used = use_of(one, 0);
        if used.source_count > 0 {
            return true;
        }
        if used.pushes || used.whole != Whole::Kept || used.mark_count > 0 {
            return false;
        }
    }
    false
}

/// The locals an instruction writes and those whose register it pops, or none for a form after
/// which nothing is taken as known (`exactWrites`).
pub fn exact_writes(one: &Ins, state: State) -> Option<(i32, i32)> {
    let dst = &one.ops[0];
    let bit = |i: i32| 1 << local_of(state, i);
    let popped = (0..pops(one.op)).fold(0, |all, k| all | bit(k));
    let written = match one.op {
        FWAIT | FNOP | FNCLEX | FLDCW | FNSTSW | FNSTCW | FNSTENV | FXCH | FCOM | FUCOM | FTST
        | FICOM | FXAM | FCOMI | FUCOMI | FIST | FCOMP | FUCOMP | FICOMP | FCOMIP | FUCOMIP
        | FISTP | FISTTP | FCOMPP | FUCOMPP => 0,
        FLD | FILD | FLD1 | FLDZ | FLDPI | FLDL2E | FLDLN2 | FLDLG2 | FLDL2T => bit(-1),
        FST | FSTP => if dst.kind == ST { bit(dst.reg as i32) } else { 0 },
        FADD | FSUB | FSUBR | FMUL | FDIV | FDIVR | FADDP | FSUBP | FSUBRP | FMULP | FDIVP | FDIVRP
        | FIADD | FISUB | FISUBR | FIMUL | FIDIV | FIDIVR => {
            bit(if dst.kind == ST { dst.reg as i32 } else { 0 })
        }
        _ => return None,
    };
    Some((written, popped))
}
