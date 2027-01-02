/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! x87 - each x87 instruction's code, and the register stack over the function
//! (`emit/x87.js`): the eight registers in f64 locals by where the tracker has them, the top and
//! the empty mask left unwritten while they are known, a way out's and an edge's moves.
//!
//! Compiled for single precision its arithmetic may be in floats (`Singles`), where what comes
//! out is what the processor makes. A region with MMX in it (`mixed`) keeps the registers' two
//! views, a double and an i64, equal at every write. What a module with nothing relaxed adds is
//! in `x87_precise.rs`.

use crate::arena::{Arena, T};
use crate::body::{op, Access, EMPTY, F32, F64, I32, I64, LOAD, LOAD_16U, LOAD_I64, STORE, STORE_16,
    STORE_I64, STORE_F64};
use crate::config::Config;
use crate::decode::{Ins, Operand, ARITH_FLAGS, CF, IMM, MEM, PF, REG, X87 as ST, ZF};
use crate::edges::Index;
use crate::flags::{self, Record};
use crate::shape::{Kind, Region};
use crate::memory::{PLAIN, THROUGH};
use crate::region::{exit, local, name, Emitter, Refused};
use crate::tables::*;
use crate::x87_plan::*;
use crate::x87_precise::Signals;
use crate::x87_stack::*;

/// The opcodes of doubles, of floats and of the i64s their bits are read in.
pub mod f64s {
    pub const EQ: u8 = 0x61;
    pub const NE: u8 = 0x62;
    pub const LT: u8 = 0x63;
    pub const LE: u8 = 0x65;
    pub const GE: u8 = 0x66;
    pub const ABS: u8 = 0x99;
    pub const NEG: u8 = 0x9a;
    pub const CEIL: u8 = 0x9b;
    pub const FLOOR: u8 = 0x9c;
    pub const TRUNC: u8 = 0x9d;
    pub const NEAREST: u8 = 0x9e;
    pub const SQRT: u8 = 0x9f;
    pub const ADD: u8 = 0xa0;
    pub const SUB: u8 = 0xa1;
    pub const MUL: u8 = 0xa2;
    pub const DIV: u8 = 0xa3;
    pub const MIN: u8 = 0xa4;
    pub const MAX: u8 = 0xa5;
    pub const COPYSIGN: u8 = 0xa6;
    pub const DEMOTE: u8 = 0xb6;
    pub const FROM_I32: u8 = 0xb7;
    pub const FROM_I64: u8 = 0xb9;
    pub const PROMOTE: u8 = 0xbb;
    pub const BITS: u8 = 0xbd;
    pub const FROM_BITS: u8 = 0xbf;
}
mod f32s {
    pub const EQ: u8 = 0x5b;
    pub const ABS: u8 = 0x8b;
    pub const NEG: u8 = 0x8c;
    pub const SQRT: u8 = 0x91;
    /// The f64's opcode less this is the f32's, of the four operations.
    pub const LESS: u8 = 0x0e;
    pub const BITS: u8 = 0xbc;
}
pub mod i64s {
    pub const EQZ: u8 = 0x50;
    pub const EQ: u8 = 0x51;
    pub const NE: u8 = 0x52;
    pub const LT_S: u8 = 0x53;
    pub const LT_U: u8 = 0x54;
    pub const GT_U: u8 = 0x56;
    pub const ADD: u8 = 0x7c;
    pub const SUB: u8 = 0x7d;
    pub const AND: u8 = 0x83;
    pub const OR: u8 = 0x84;
    pub const SHL: u8 = 0x86;
    pub const SHR_U: u8 = 0x88;
}
const GE_S: u8 = op::GE_S;
const LE_S: u8 = op::LE_S;

pub const LOAD_F32: Access = Access(0x2a, 2);
pub const LOAD_F64: Access = Access(0x2b, 3);
const LOAD_16S: Access = Access(0x2e, 1);
const LOAD_I64_16S: Access = Access(0x32, 1);
const LOAD_I64_32S: Access = Access(0x34, 2);
pub const STORE_F32: Access = Access(0x38, 2);

/// The state block's x87: the registers, sixteen bytes each, an exact quadword in the second
/// eight; the top and the empty mask side by side, the words, the exact quadwords' marks.

/// Status word bits.
pub mod status {
    pub const IE: i32 = 0x1;
    pub const ZE: i32 = 0x4;
    pub const UE: i32 = 0x10;
    pub const SF: i32 = 0x40;
    pub const C0: i32 = 0x100;
    pub const C1: i32 = 0x200;
    pub const C2: i32 = 0x400;
    pub const C3: i32 = 0x4000;
    pub const CONDITION: i32 = C0 | C1 | C2 | C3;
}
/// The status bits a program is let see that a relaxed module does not keep.
const RELAXED_STATUS: u32 = 0x02ff;
const DEFAULT_CONTROL: i32 = 0x37f;

/// What a way out says of a block it left before: the stack in another shape, the precision
/// control another.
const SHAPE: u32 = 3;
const PRECISION: u32 = 2;
/// A float result that is not the one the processor makes, or an entry's double that is no float.
const RANGE: u32 = 4;

pub const QUIET: i64 = 0x0008_0000_0000_0000;
const INDEFINITE: i64 = -QUIET;
pub const INFINITY: i64 = 0x7ff0_0000_0000_0000;
const FRACTION: i64 = 0x000f_ffff_ffff_ffff;

/// 1.5 * 2^52, whose sum with an integer below 2^51 holds the integer in its low bits.
const MAGIC: f64 = 6755399441055744.0;
const MAGIC_BITS: i64 = 0x4338_0000_0000_0000;

/// What the block's own x87 has made of the empty mask and the top, its pushes and pops left
/// unwritten: a way out, an edge and the block's end write them.
#[derive(Clone, Copy)]
struct Known {
    block: i32,
    held: i32,
    empty: i32,
    /// The registers whose bit in the mask's local is not yet written.
    stale: i32,
    top: i32,
    top_stale: bool,
}
const UNKNOWN: Known = Known { block: -1, held: 0, empty: 0, stale: 0, top: 0, top_stale: false };

/// What the block holds in the registers' f32 locals: a chain of operations runs in them, the
/// f64 local written where something else reads it.
#[derive(Clone, Copy)]
struct Singles {
    block: i32,
    floats: Floats,
    /// Those whose f64 local does not hold the value yet.
    stale: i32,
    /// Those whose range is not tested, as a sum ahead in the block takes them and nothing reads
    /// them before it: its one test stands for theirs. What each was made of is kept, and its f64
    /// local is written from that.
    owed: i32,
}
const NO_SINGLES: Singles = Singles { block: -1, floats: NO_FLOATS, stale: 0, owed: 0 };

/// What a float owed is: a product of parts 0 and 1, or a sum - or a difference, or one the other
/// way round - of parts 0 and 2, each of which may be a product too, of its part and the next.
mod owes {
    pub const PRODUCT: u8 = 1;
    pub const SUM: u8 = 2;
    pub const FIRST: u8 = 4;
    pub const SECOND: u8 = 8;
    pub const LESS: u8 = 16;
    pub const TURNED: u8 = 32;
}
/// The bits of the floats from which a sum stands, whatever was lost of what it took: 2^-98 where
/// that is products, 2^-71 where it is sums of them. A product loses only where its magnitude is
/// 2^-126 at the most. A sum of 2^-98 or more then has another operand of 2^-99 or more, and what
/// may be lost is less than half of that one's last place, so the sum rounds to it either way; and
/// a sum that is not right is less than 2^-98, of which the next one's 2^-71 is as far.
const OF_PRODUCTS: i32 = (127 - 98) << 23;
const OF_SUMS: i32 = (127 - 71) << 23;

/// A compare its branch makes itself: the locals of the two, and whether the flags' record has
/// them too.
#[derive(Clone, Copy)]
pub struct Compare {
    pub a: u32,
    pub c: u32,
    pub double: bool,
    pub recorded: bool,
}

/// The x87 of the function being written.
#[derive(Clone, Copy)]
pub struct X87State {
    pub active: bool,
    pub plan: Option<Analysis>,
    /// The first of the eight registers' locals; three scratch ones and a compare's two follow.
    base: u32,
    /// With MMX in the region, the registers its instructions wrote last, a bit each: the code
    /// reads it nowhere, but it is in the bytes both emitters write.
    form: u32,
    /// The local of the exact quadwords' marks as the code runs, or -1, and the quadwords'.
    marks: i32,
    shadow: u32,
    precision_in: T<bool>,
    carried: T<Carried>,
    /// Where the registers are here, and where the last edge left them.
    current: State,
    landed: State,
    pub stack: Shape,
    known: Known,
    /// The block whose precision control is tested since the word was last written, or -1.
    checked_precision: i32,
    /// The locals that hold a quadword as it was loaded, and those of them that may not.
    exact: i32,
    exact_nan: i32,
    pub compare: Option<Compare>,
    singles: Singles,
    /// The f32 locals beside the registers', and scratch ones, or -1: made as asked for.
    single: [i32; 8],
    float_scratch: [i32; 4],
    /// Four more beside each, of what it owes, which is what; and an f64 one for a sum's first.
    parts: [i32; 32],
    owes: [u8; 8],
    sum_scratch: i32,
    /// By block, the floats it starts with; empty where the arithmetic is not in floats.
    floats_in: T<Floats>,
    pub guards: u32,
    pub relaxed_reads: u32,
    pub fused: u32,
}

impl X87State {
    pub fn register(&self, k: u32) -> u32 {
        self.base + k
    }

    pub fn has_marks(&self) -> bool {
        self.marks >= 0
    }

    /// Of a region planned so, no function of it begun.
    pub fn of(plan: Option<Analysis>) -> Self {
        X87State {
            active: plan.is_some(), plan, base: 0, form: 0, marks: -1, shadow: 0, precision_in: T::none(),
            carried: T::none(), current: NO_STATE, landed: NO_STATE, stack: NOTHING,
            known: UNKNOWN, checked_precision: -1, exact: 0, exact_nan: 0, compare: None,
            singles: NO_SINGLES, single: [-1; 8], float_scratch: [-1; 4], floats_in: T::none(),
            parts: [-1; 32], owes: [0; 8], sum_scratch: -1,
            guards: 0, relaxed_reads: 0, fused: 0,
        }
    }

    pub fn scratch(&self, which: u32) -> u32 {
        self.base + 8 + which
    }
}

/// One instruction being lowered.
pub struct Form {
    one: Ins,
    state: State,
    next: State,
    used: Use,
    /// Its pushes and pops may stay unwritten.
    safe: bool,
    /// Nothing it does can fault: found as it is written.
    pub clear: bool,
    /// Its operands are floats: with nothing to fault it is computed in them.
    in_floats: bool,
    /// The exact quadwords it makes, those of them that may be the indefinite, and one it
    /// copies whose exactness is known as the code runs: from, to.
    made: i32,
    made_nan: i32,
    copied: Option<(i32, i32)>,
}

impl Form {
    fn top(&self) -> i32 {
        top_of(self.state)
    }

    fn local(&self, i: i32) -> i32 {
        local_of(self.state, i)
    }
}

/// The forms whose only effect on the empty mask is their pushes and pops.
fn mask_safe(op: u16) -> bool {
    matches!(op, FLD | FILD | FLD1 | FLDZ | FLDPI | FLDL2E | FLDLN2 | FLDLG2 | FLDL2T | FST | FSTP
        | FIST | FISTP | FISTTP | FADD | FSUB | FSUBR | FMUL | FDIV | FDIVR | FADDP | FSUBP
        | FSUBRP | FMULP | FDIVP | FDIVRP | FIADD | FISUB | FISUBR | FIMUL | FIDIV | FIDIVR | FCOM
        | FCOMP | FCOMPP | FUCOM | FUCOMP | FUCOMPP | FTST | FICOM | FICOMP | FCOMI | FCOMIP
        | FUCOMI | FUCOMIP | FCHS | FABS | FSQRT | FRNDINT | FXAM | FNSTSW | FNSTCW | FLDCW
        | FWAIT | FNOP)
}

/// An x87 instruction's access, for the plan of those tested together: whether it stores.
pub fn access_of(op: u16) -> Option<bool> {
    match op {
        FLD | FILD | FADD | FSUB | FSUBR | FMUL | FDIV | FDIVR | FCOM | FCOMP | FIADD | FISUB
        | FISUBR | FIMUL | FIDIV | FIDIVR | FICOM | FICOMP | FLDCW => Some(false),
        FST | FSTP | FIST | FISTP | FISTTP | FNSTCW | FNSTSW => Some(true),
        _ => None,
    }
}

/// An arithmetic form: its operation, and whether its operands are the other way round.
fn arithmetic_of(op: u16) -> Option<(u8, bool)> {
    Some(match op {
        FADD | FADDP | FIADD => (f64s::ADD, false),
        FMUL | FMULP | FIMUL => (f64s::MUL, false),
        FSUB | FSUBP | FISUB => (f64s::SUB, false),
        FSUBR | FSUBRP | FISUBR => (f64s::SUB, true),
        FDIV | FDIVP | FIDIV => (f64s::DIV, false),
        FDIVR | FDIVRP | FIDIVR => (f64s::DIV, true),
        _ => return None,
    })
}

/// What may stand between a compare and the branch that makes it: a move between registers.
fn keeps_compare(one: &Ins) -> bool {
    matches!(one.op, FSTP | FST | FXCH | FLD | FFREEP | FNOP)
        && one.ops[..one.n as usize].iter().all(|operand| operand.kind == ST)
}

const LOADED_REACH: usize = 16;

/// Whether a double just loaded into a local may leave as it was loaded, before an operation
/// took it or wrote its register over: the processor quiets a signalling NaN as it loads it.
fn loaded_leaves(code: &[Ins], at: usize, mut state: State, held: i32) -> bool {
    let mine = 1 << held;
    for next in code.iter().skip(at + 1).take(LOADED_REACH) {
        if next.mmx {
            return true;
        }
        if !is_x87(next) {
            continue;
        }
        let (dst, src) = (&next.ops[0], &next.ops[1]);
        let top = is_in(mine, state, 0);
        let into = if dst.kind == ST { dst.reg as i32 } else { 0 };
        let quiets = rounds(next.op);
        let moves = matches!(next.op, FST | FSTP);
        let over = if quiets { is_in(mine, state, into) }
            else { moves && dst.kind == ST && !top && is_in(mine, state, into) };
        if over {
            return false;
        }
        let kept = if moves { !top || dst.kind == MEM && dst.size == 4 }
            else if next.op == FLD { src.kind == MEM || !is_in(mine, state, src.reg as i32) }
            else {
                quiets || matches!(next.op, FXCH | FCOM | FCOMP | FCOMPP | FUCOM | FUCOMP | FUCOMPP
                    | FCOMI | FCOMIP | FUCOMI | FUCOMIP | FICOM | FICOMP | FTST | FXAM | FIST
                    | FISTP | FISTTP | FFREE | FFREEP | FNSTSW | FNSTCW | FLDCW | FLD1 | FLDZ
                    | FLDPI | FLDL2E | FLDLN2 | FLDLG2 | FLDL2T | FILD | FWAIT | FNOP | FCHS | FABS)
            };
        if !kept {
            return true;
        }
        let after = step(next, state);
        if after < 0 {
            return true;
        }
        let pops = (after - state) & 7;
        if pops == 1 && top || pops == 2 && (top || is_in(mine, state, 1)) {
            return false;
        }
        state = after;
    }
    true
}

impl Emitter<'_> {
    // --- The function.

    /// Readies the x87 of a function: its locals, and what its blocks take over from each other.
    pub fn begin_x87(&mut self, copies: bool) {
        self.x87 = X87State::of(self.x87.plan);
        let Some(plan) = self.x87.plan else {
            return;
        };
        self.x87.base = self.new_local(F64);
        (1..13).for_each(|_| { self.new_local(F64); });
        if self.mixed() {
            self.x87.form = self.new_local(I32);
        }
        if plan.facts.exact {
            self.x87.marks = self.new_local(I32) as i32;
            self.x87.shadow = self.new_local(I64);
            (1..8).for_each(|_| { self.new_local(I64); });
        }
        if self.cfg.floats && !self.cfg.precise && !self.mixed() {
            let (region, edges, returns) = (self.region, self.layout.edges, self.returns);
            self.x87.floats_in = plan_floats(self.arena, &region, &edges, &returns, &plan);
        }
        if copies {
            // Entered otherwise than the region's own blocks are.
            return;
        }
        if self.cfg.wide || self.cfg.narrow {
            let (region, index) = (self.region, self.layout.edges.original);
            self.x87.precision_in =
                plan_precision(self.arena, &region, &index, &plan, self.comes_back);
        }
        if !self.mixed() {
            self.x87.carried = plan_carried(self.arena, &plan);
        }
    }

    pub fn x87_plan(&self) -> Analysis {
        self.x87.plan.unwrap_or_else(|| unreachable!())
    }

    /// The state a block is entered in, or none.
    fn state_of(&self, block: usize) -> State {
        self.x87_plan().states[block]
    }

    /// Whether the entry's state is known.
    pub fn x87_entry_known(&self) -> bool {
        let entry = self.layout.edges.get(self.region.entry as u64);
        self.x87.plan.is_none_or(|plan| entry >= 0 && plan.states[entry] >= 0)
    }

    /// Whether a block may be a loop by itself: it ends with the registers where it began.
    pub fn x87_turns(&self, block: usize) -> bool {
        self.x87.plan.is_none_or(|plan| plan.states[block] >= 0
            && plan.states[block] == plan.ends[block])
    }

    /// Whether a block is not entered from outside: its stack is not known, or is another than
    /// the entry's.
    pub fn x87_cut(&self, block: usize) -> bool {
        let Some(plan) = self.x87.plan else {
            return false;
        };
        let entry = self.layout.edges.get(self.region.entry as u64);
        plan.states[block] < 0 || entry >= 0 && plan.states[block] != plan.states[entry]
    }

    /// The labels of those, the blocks with no known stack first, in the order they are told.
    pub fn x87_cut_blocks(&self) -> impl Iterator<Item = usize> + use<> {
        let entry = self.layout.edges.get(self.region.entry as u64);
        let states = self.x87.plan.map_or(T::none(), |plan| plan.states);
        let count = states.len();
        let unknown = (0..count).filter(move |&at| states[at] < 0);
        unknown.chain((0..count).filter(move |&at| entry >= 0 && states[at] >= 0
            && states[at] != states[entry]))
    }

    fn state_word(&mut self, from: u32, offset: u32) {
        let offset = self.cfg.state + offset;
        self.push_state().get(from).at(STORE_16, offset);
    }

    fn load_word(&mut self, offset: u32) {
        let offset = self.cfg.state + offset;
        self.push_state().at(LOAD_16U, offset);
    }

    /// Loads the top, the mask and the words; the registers wait for what the body uses.
    pub fn x87_prologue(&mut self) {
        if !self.x87.active {
            return;
        }
        self.load_word(self.cfg.at().x87_top);
        self.b.tee(local::X87_EMPTY).i32(0xff).op(op::AND).set(local::X87_TOP);
        self.b.get(local::X87_EMPTY).i32(8).op(op::SHR_U).set(local::X87_EMPTY);
        self.load_word(self.cfg.at().x87_status);
        self.b.set(local::X87_STATUS);
        self.load_word(self.cfg.at().x87_control);
        self.b.set(local::X87_CONTROL);
        self.b.i32(0).set(local::X87_DIRTY);
        if self.mixed() {
            // All of them, an empty one too: MMX holds the whole stack.
            self.b.i32(0).set(self.x87.form);
            self.load_doubles(|_| true);
        }
    }

    /// Whether the region has both the x87's instructions and MMX's.
    pub fn mixed(&self) -> bool {
        self.x87.active && self.mmx.any() && !self.cfg.leaves[1]
    }

    /// Loads the registers `named` answers for, each of which the function uses.
    pub fn x87_load(&mut self, named: impl Fn(u32) -> bool) {
        if !self.x87.active || self.mixed() {
            return;
        }
        self.load_doubles(named);
        if self.x87.marks >= 0 {
            self.load_word(self.cfg.at().x87_exact);
            self.b.set(self.x87.marks as u32);
            for k in 0..8 {
                let offset = self.cfg.state + self.cfg.at().x87 + 16 * k + 8;
                let shadow = self.x87.shadow + k;
                self.push_state().at(LOAD_I64, offset).set(shadow);
            }
        }
    }

    fn load_doubles(&mut self, named: impl Fn(u32) -> bool) {
        for k in 0..8 {
            let register = self.x87.base + k;
            if named(register) {
                let offset = self.cfg.state + self.cfg.at().x87 + 16 * k;
                self.push_state().at(LOAD_F64, offset).set(register);
            }
        }
    }

    /// Stores the top, the mask and the words.
    pub fn x87_epilogue(&mut self) {
        let offset = self.cfg.state + self.cfg.at().x87_top;
        self.push_state().get(local::X87_TOP).get(local::X87_EMPTY).i32(8).op(op::SHL).op(op::OR)
            .at(STORE_16, offset);
        self.state_word(local::X87_STATUS, self.cfg.at().x87_status);
        if self.x87_plan().facts.control_written {
            self.state_word(local::X87_CONTROL, self.cfg.at().x87_control);
        }
    }

    /// Stores the registers the function wrote: with marks of exact quadwords up, those alone
    /// whose local differs, their marks taken off.
    pub fn x87_store(&mut self, named: impl Fn(u32) -> bool) {
        let base = self.x87.base;
        let written = (0..8).filter(|&k| named(base + k)).fold(0, |all, k| all | 1 << k);
        self.b.i32(0).set(local::X87_DIRTY);
        if self.x87.marks < 0 && written != 0 {
            self.load_word(self.cfg.at().x87_exact);
            self.b.i32(written).op(op::AND);
            self.open_guard(name::ANY);
            self.x87_store_changed(written);
            self.x87_drop_marks();
            self.b.otherwise();
            for k in (0..8).filter(|k| written >> k & 1 != 0) {
                let offset = self.cfg.state + self.cfg.at().x87 + 16 * k;
                self.push_state().get(base + k).at(STORE_F64, offset);
            }
            self.close();
            return;
        }
        self.x87_store_changed(written);
        if self.x87.marks < 0 {
            self.x87_drop_marks();
            return;
        }
        self.state_word(self.x87.marks as u32, self.cfg.at().x87_exact);
        for k in 0..8 {
            let offset = self.cfg.state + self.cfg.at().x87 + 16 * k + 8;
            let shadow = self.x87.shadow + k;
            self.push_state().get(shadow).at(STORE_I64, offset);
        }
    }

    fn x87_store_changed(&mut self, written: i32) {
        for k in (0..8).filter(|k| written >> k & 1 != 0) {
            let (register, offset) = (self.x87.base + k, self.cfg.state + self.cfg.at().x87 + 16 * k);
            self.b.get(register).op(f64s::BITS);
            self.push_state().at(LOAD_I64, offset).op(i64s::NE);
            self.open_if(name::ANY, EMPTY);
            self.push_state().get(register).at(STORE_F64, offset);
            self.b.get(local::X87_DIRTY).i32(1 << k).op(op::OR).set(local::X87_DIRTY);
            self.close();
        }
    }

    fn x87_drop_marks(&mut self) {
        let offset = self.cfg.state + self.cfg.at().x87_exact;
        self.push_state();
        self.push_state().at(LOAD_16U, offset).get(local::X87_DIRTY).i32(-1).op(op::XOR)
            .op(op::AND).at(STORE_16, offset);
    }

    /// Tests, as the function is entered, the shape and the precision each entry is compiled for.
    pub fn x87_entry_check(&mut self) {
        let Some(plan) = self.x87.plan else {
            return;
        };
        let count = self.region.blocks.len();
        let mut tested: T<i32> = self.arena.table(count, 0);
        let mut test_of: T<i32> = self.arena.table(count, 0);
        let mut tests = 0;
        for label in 0..count {
            if self.entered(label) && (plan.needs[label] >= 0 || self.precision_known(label)
                || self.floats_into(label).held != 0) {
                tested[tests] = label as i32;
                tests += 1;
                test_of[label] = tests as i32;
            }
        }
        if tests == 0 {
            return;
        }
        self.open(name::SHAPED, EMPTY);
        (0..tests).for_each(|_| self.open(name::ANY, EMPTY));
        let mut depths = self.by_label(test_of);
        for depth in depths.items_mut() {
            *depth = if *depth > 0 { *depth - 1 } else { tests as i32 };
        }
        self.b.get(local::LABEL).br_table(depths.items(), tests as i32);
        for k in 0..tests {
            let label = tested[k] as usize;
            let start = self.region.blocks[label].start;
            self.close();
            if self.precision_known(label) {
                self.precision_guard(start);
            }
            self.shape_guard(plan.needs[label], start);
            self.fill_floats(self.floats_into(label).held, start);
            if k + 1 < tests {
                let past = self.depth_of(name::SHAPED);
                self.b.br(past);
            }
        }
        self.close();
    }

    fn floats_into(&self, block: usize) -> Floats {
        if self.x87.floats_in.len() > 0 { self.x87.floats_in[block] } else { NO_FLOATS }
    }

    /// Fills the floats a block takes from the doubles loaded, each of which must be one.
    fn fill_floats(&mut self, floats: i32, eip: u64) {
        if floats == 0 {
            return;
        }
        let mut tested = false;
        for k in (0..8).filter(|k| floats >> k & 1 != 0) {
            let (register, single) = (self.x87.base + k, self.single(k as i32));
            self.b.get(register).op(f64s::DEMOTE).tee(single).op(f64s::PROMOTE).get(register)
                .op(f64s::EQ);
            if tested {
                self.b.op(op::AND);
            }
            tested = true;
        }
        self.b.op(op::EQZ);
        self.open_guard(name::ANY);
        self.exit_at(eip, exit::UNTRANSLATED, RANGE);
        self.close();
    }

    /// The f32 local beside a register's.
    fn single(&mut self, k: i32) -> u32 {
        if self.x87.single[k as usize] < 0 {
            self.x87.single[k as usize] = self.new_local(F32) as i32;
        }
        self.x87.single[k as usize] as u32
    }

    fn float_scratch(&mut self, which: usize) -> u32 {
        for k in 0..=which {
            if self.x87.float_scratch[k] < 0 {
                self.x87.float_scratch[k] = self.new_local(F32) as i32;
            }
        }
        self.x87.float_scratch[which] as u32
    }

    /// Writes the f64 locals left behind from their floats.
    fn write_singles(&mut self) {
        let stale = self.x87.singles.stale;
        for k in (0..8).filter(|k| stale >> k & 1 != 0) {
            let register = self.x87.base + k;
            if self.x87.singles.owed >> k & 1 != 0 {
                self.push_owed(k as i32);
            } else {
                let single = self.single(k as i32);
                self.b.get(single).op(f64s::PROMOTE);
            }
            self.b.set(register);
        }
    }

    fn part(&mut self, k: i32, n: i32) -> u32 {
        let at = (4 * k + n) as usize;
        if self.x87.parts[at] < 0 {
            self.x87.parts[at] = self.new_local(F32) as i32;
        }
        self.x87.parts[at] as u32
    }

    /// Pushes what a register owes as the processor keeps it, in a double: 24 bits at any
    /// exponent, made of its parts as the arithmetic on doubles makes it.
    fn push_owed(&mut self, k: i32) {
        let of = self.x87.owes[k as usize];
        if of == owes::PRODUCT {
            self.push_product(k, 0);
            return;
        }
        if self.x87.sum_scratch < 0 {
            self.x87.sum_scratch = self.new_local(F64) as i32;
        }
        let kept = self.x87.sum_scratch as u32;
        let [mine, theirs] = [0, 1].map(|n| self.x87.scratch(n));
        self.push_part(k, 0, of & owes::FIRST != 0);
        self.b.set(kept);
        self.push_part(k, 2, of & owes::SECOND != 0);
        self.b.set(theirs).get(kept).set(mine);
        self.push_rounded(if of & owes::LESS != 0 { f64s::SUB } else { f64s::ADD },
            of & owes::TURNED != 0);
    }

    fn push_part(&mut self, k: i32, n: i32, product: bool) {
        if product {
            self.push_product(k, n);
            return;
        }
        let part = self.part(k, n);
        self.b.get(part).op(f64s::PROMOTE);
    }

    fn push_product(&mut self, k: i32, n: i32) {
        for i in 0..2 {
            let (part, double) = (self.part(k, n + i), self.x87.scratch(i as u32));
            self.b.get(part).op(f64s::PROMOTE).set(double);
        }
        self.push_rounded(f64s::MUL, false);
    }

    /// An operation on the first two scratch doubles, rounded to 24 bits.
    fn push_rounded(&mut self, opcode: u8, turned: bool) {
        let [mine, theirs] = [0, 1].map(|n| self.x87.scratch(n));
        let (a, c) = if turned { (theirs, mine) } else { (mine, theirs) };
        self.b.get(a).get(c).op(opcode);
        self.round_single();
        self.host_nan(mine, Some(theirs));
    }

    /// Leaves for `eip` where the stack is not in the shape needed there, or none is.
    fn shape_guard(&mut self, need: Shape, eip: u64) {
        if need < 0 {
            return;
        }
        self.b.get(local::X87_EMPTY);
        if empty(need) != 0 {
            self.b.i32(empty(need)).op(op::XOR);
        }
        self.b.i32(held(need) | empty(need)).op(op::AND);
        self.open_guard(name::ANY);
        self.exit_at(eip, exit::UNTRANSLATED, SHAPE);
        self.close();
    }

    fn precision_known(&self, block: usize) -> bool {
        self.x87.precision_in.len() > 0 && self.x87.precision_in[block]
    }

    /// Leaves for `eip` where the control word's precision is not the one compiled for.
    fn precision_guard(&mut self, eip: u64) {
        self.b.get(local::X87_CONTROL).i32(0x300).op(op::AND);
        if self.cfg.wide {
            self.b.op(op::EQZ);
        }
        self.open_guard(name::ANY);
        self.exit_at(eip, exit::UNTRANSLATED, PRECISION);
        self.close();
    }

    // --- The blocks.

    /// Before a block's code or its entry's tests: where the registers are, what is known.
    pub fn x87_block_start(&mut self, index: usize) {
        let Some(plan) = self.x87.plan else {
            return;
        };
        self.x87.known = UNKNOWN;
        let floats = self.floats_into(index);
        self.x87.singles = if floats.held == 0 { NO_SINGLES } else {
            Singles { block: index as i32, floats, ..NO_SINGLES }
        };
        self.x87.exact = 0;
        self.x87.exact_nan = 0;
        let top = plan.guarded[index] as i32;
        if top >= 0 {
            self.x87.current = NO_STATE;
            self.b.get(local::X87_TOP).i32(top).op(op::NE);
            self.open_guard(name::ANY);
            self.exit_at(self.region.blocks[index].start, exit::UNTRANSLATED, 0);
            self.close();
        }
        let state = plan.states[index];
        self.x87.current = state;
        self.x87.stack = plan.shapes[index];
        let takes = self.takes(index);
        if state >= 0 && takes >= 0 {
            self.x87.known = Known {
                block: index as i32,
                held: held(self.x87.stack) & takes,
                empty: empty(self.x87.stack) & takes,
                stale: takes,
                top: top_of(state),
                top_stale: true,
            };
        } else if state >= 0 {
            self.b.i32(top_of(state)).set(local::X87_TOP);
        }
    }

    /// The code of a block begins: whether its precision was tested on every way into it.
    pub fn x87_block_code(&mut self, index: usize, copying: bool) {
        self.x87.compare = None;
        self.x87.checked_precision =
            if !copying && self.precision_known(index) { index as i32 } else { -1 };
        self.x87_block_start(index);
    }

    fn takes(&self, block: usize) -> i32 {
        if self.x87.carried.len() > 0 { self.x87.carried[block].takes } else { -1 }
    }

    /// Before a jump to another block: the registers moved where it reads them. False where it
    /// is compiled for a top that does not arrive there: the caller leaves for it.
    pub fn x87_edge(&mut self, target: usize) -> bool {
        if !self.x87.active {
            return true;
        }
        if self.precision_known(target) && self.x87.checked_precision != self.block_index as i32 {
            self.precision_guard(self.region.blocks[target].start);
        }
        let takes = self.takes(target);
        self.x87_flush(false, takes.max(0), takes >= 0);
        let (to, from) = (self.state_of(target), self.x87.current);
        if to < 0 {
            self.x87.landed = if from < 0 { NO_STATE } else { with_top(IDENTITY, from) };
            self.x87_move(self.x87.landed, false);
            return true;
        }
        if from >= 0 && top_of(to) != top_of(from) {
            return false;
        }
        self.x87.landed = if from < 0 { NO_STATE } else { to };
        self.x87_move(to, self.floats_into(target).held != 0);
        true
    }

    /// Before a way out: the registers back in their own locals, the words written.
    pub fn x87_normalise(&mut self) {
        if !self.x87.active {
            return;
        }
        self.x87_flush(false, 0, false);
        if self.x87.current >= 0 {
            self.x87_move(with_top(IDENTITY, self.x87.current), false);
        }
    }

    /// Leaves from past an edge, the registers where it put them.
    pub fn x87_after_edge(&mut self, leave: impl FnOnce(&mut Self)) {
        let held = self.x87.current;
        if self.x87.active {
            self.x87.current = self.x87.landed;
        }
        leave(self);
        self.x87.current = held;
    }

    /// Writes the mask's bits and the top left unwritten, but those of `keep`. `commit`: on the
    /// block's straight path, which goes on with them written.
    fn x87_flush(&mut self, commit: bool, keep: i32, keep_top: bool) {
        if !commit {
            self.write_singles();
        }
        let known = self.x87.known;
        let stale = known.stale & !keep;
        if stale != 0 {
            if stale == 0xff {
                self.b.i32(known.empty);
            } else {
                self.b.get(local::X87_EMPTY).i32(!stale).op(op::AND);
                if known.empty & stale != 0 {
                    self.b.i32(known.empty & stale).op(op::OR);
                }
            }
            self.b.set(local::X87_EMPTY);
        }
        let top = known.top_stale && !keep_top;
        if top {
            self.b.i32(known.top).set(local::X87_TOP);
        }
        if commit {
            self.x87.known.stale &= keep;
            self.x87.known.top_stale &= !top;
        }
    }

    /// At a block's end, what every block it goes on to does not take unwritten is written.
    pub fn x87_block_end(&mut self) {
        if !self.x87.active {
            return;
        }
        let (keeps, top) = match self.x87.carried.len() {
            0 => (0, false),
            _ => {
                let carried = self.x87.carried[self.block_index];
                (carried.keeps, carried.keeps_top)
            }
        };
        self.write_singles();
        self.x87.singles = NO_SINGLES;
        self.x87_flush(true, keeps, top);
    }

    /// Moves the registers from where they are to where `to` has them, cycle by cycle; with
    /// `floats` their f32 locals too.
    fn x87_move(&mut self, to: State, floats: bool) {
        let from = self.x87.current;
        if from < 0 || from == to {
            return;
        }
        let (base, spare) = (self.x87.base, self.x87.scratch(0));
        self.x87_cycles(to, spare, |_, k| base + k as u32);
        if floats {
            let spare = self.float_scratch(0);
            self.x87_cycles(to, spare, Self::single);
        }
        if self.x87.marks >= 0 {
            self.x87_move_exact(to);
        }
    }

    /// The exact quadwords and their marks with them: left behind, a quadword loaded before an
    /// exchange was stored after a way out as its double.
    fn x87_move_exact(&mut self, to: State) {
        let (from, shadow) = (self.x87.current, self.x87.shadow);
        let spare = self.roster.scratch(I64, false);
        self.x87_cycles(to, spare, |_, k| shadow + k as u32);
        let marks = self.x87.marks as u32;
        let moved = || (0..8).map(|k| (slot_of(from, k), slot_of(to, k)))
            .filter(|(source, dest)| source != dest);
        self.b.get(marks).i32(!moved().fold(0, |all, (_, dest)| all | 1 << dest)).op(op::AND);
        for (source, dest) in moved() {
            self.b.get(marks).i32(source).op(op::SHR_U).i32(1).op(op::AND).i32(dest).op(op::SHL)
                .op(op::OR);
        }
        self.b.set(marks);
    }

    fn x87_cycles(&mut self, to: State, spare: u32, local: impl Fn(&mut Self, i32) -> u32) {
        let from = self.x87.current;
        let mut source = [0; 8];
        let mut moved = 0;
        for k in 0..8 {
            source[slot_of(to, k) as usize] = slot_of(from, k);
            moved |= ((slot_of(to, k) != slot_of(from, k)) as i32) << slot_of(to, k);
        }
        // The destinations in the order of the registers.
        for k in 0..8 {
            let start = slot_of(to, k);
            if moved >> start & 1 == 0 {
                continue;
            }
            let saved = local(self, start);
            self.b.get(saved).set(spare);
            let mut dest = start;
            loop {
                let from = source[dest as usize];
                moved &= !(1 << dest);
                if from == start {
                    let into = local(self, dest);
                    self.b.get(spare).set(into);
                    break;
                }
                let (held, into) = (local(self, from), local(self, dest));
                self.b.get(held).set(into);
                dest = from;
            }
        }
    }

    /// Before a call made as a wasm call: the state as at any way out. Answers the top the code
    /// after it is compiled for.
    pub fn x87_before_call(&mut self, next: u64) -> i32 {
        let Some(plan) = self.x87.plan else {
            return 0;
        };
        let after = self.layout.edges.get(self.way_at(next));
        let top = if plan.states[after] >= 0 { top_of(plan.states[after]) } else {
            let region = self.region;
            let here = if self.x87.current < 0 { 0 } else { top_of(self.x87.current) };
            top_after_call(region.code(&region.blocks[after]), here)
        };
        self.x87_normalise();
        top
    }

    /// The state was taken back from the state block: nothing known of it holds.
    pub fn x87_reloaded(&mut self) {
        self.x87.current = NO_STATE;
        self.x87.known = UNKNOWN;
        self.x87.singles = NO_SINGLES;
        self.x87.stack = NOTHING;
        self.x87.exact = 0;
        self.x87.exact_nan = 0;
    }

    /// After a call: the registers are in their own locals, and the callee is to have left the top.
    /// The top the code being emitted has, or -1 where none is known.
    pub fn x87_current_top(&self) -> i32 {
        if self.x87.active && self.x87.current != NO_STATE { top_of(self.x87.current) } else { -1 }
    }

    pub fn x87_after_call(&mut self, next: u64, top: i32) {
        let Some(plan) = self.x87.plan else {
            return;
        };
        self.x87_reloaded();
        self.b.get(local::X87_TOP).i32(top).op(op::NE);
        self.open_guard(name::ANY);
        self.exit_at(next, exit::UNTRANSLATED, 0);
        self.close();
        let after = self.layout.edges.get(self.way_at(next)) as usize;
        self.shape_guard(plan.needs[after], next);
        if self.precision_known(after) {
            self.precision_guard(next);
        }
        self.x87.current = with_top(IDENTITY, top);
    }

    // --- A compare its branch makes.

    /// Pushes the condition of a compare left to its branch; false where there is none.
    pub fn x87_condition(&mut self, cc: u32) -> bool {
        let Some(Compare { a, c, double, .. }) = self.x87.compare.take() else {
            return false;
        };
        flags::float_condition(&mut self.b, |b, which| {
            b.get(if which == 0 { a } else { c });
        }, cc, double);
        self.x87.fused += 1;
        true
    }

    /// The flags of such a compare made, on a way out whose code reads them.
    pub fn x87_pay_compare(&mut self) {
        let Some(Compare { a, c, double, recorded: false }) = self.x87.compare else {
            return;
        };
        self.b.i32(0).set(local::KIND);
        self.b.get(local::FLAGS).i32(!(ARITH_FLAGS as i32)).op(op::AND).set(local::FLAGS);
        // A single's compares come six before a double's.
        let of = |opcode: u8| if double { opcode } else { opcode - 6 };
        for (flag, test) in [(PF, 0), (ZF, f64s::EQ), (CF, f64s::LT)] {
            self.b.get(a).get(a).op(of(f64s::NE)).get(c).get(c).op(of(f64s::NE)).op(op::OR);
            if test != 0 {
                self.b.get(a).get(c).op(of(test)).op(op::OR);
            }
            self.or_flag(flag);
        }
    }

    // --- The instructions.

    pub fn emit_x87(&mut self, live: bool) {
        let one = *self.current();
        let state = self.x87.current;
        let next = if state < 0 { NO_STATE } else { step(&one, state) };
        if next < 0 {
            // The tracker cannot follow it, or does not know the stack here.
            self.refuse(if state < 0 { Refused::NoState } else { Refused::NoStep });
            return;
        }
        let block = self.block_index as i32;
        if (self.cfg.wide || self.cfg.narrow) && rounds(one.op)
            && self.x87.checked_precision != block {
            self.block_retired -= 1;
            self.precision_guard(one.eip as u64);
            self.block_retired += 1;
            self.x87.checked_precision = block;
        }
        let mixed = self.mixed();
        if mixed {
            self.x87.stack = NOTHING;
        }
        let safe = mask_safe(one.op) && !mixed;
        if !safe || self.x87.known.block != block {
            self.x87_flush(true, 0, false);
            self.x87.known = Known { block, top: top_of(state), ..UNKNOWN };
        }
        if self.x87.singles.block != block {
            self.x87.singles = Singles { block, ..NO_SINGLES };
        }
        let in_floats = self.cfg.floats && !self.cfg.precise && !mixed && takes_floats(&one, state, self.x87.singles.floats);
        if !in_floats && !matches!(one.op, FXCH | FWAIT | FNOP | FNSTSW | FNSTCW | FLDCW) {
            self.leave_floats();
        }
        let mut form = Form {
            one, state, next, used: use_of(&one, top_of(state)), safe, clear: false, in_floats,
            made: 0,
            made_nan: 0, copied: None,
        };
        self.x87_form(&mut form, live);
        self.x87_finish(&form);
        if matches!(one.op, FLDENV | FRSTOR) {
            // The top it set is known only as the code runs, and a block is compiled for one.
            self.exit_at(one.next() as u64, exit::UNTRANSLATED, 0);
            self.dead = true;
        }
    }

    /// The registers' values in their f64 locals again, the floats kept beside them.
    fn leave_floats(&mut self) {
        self.write_singles();
        self.x87.singles.stale = 0;
    }

    /// Computes a form in floats where nothing it does can fault; false leaves it to the f64s.
    fn form_in_floats(&mut self, cx: &mut Form) -> bool {
        if !cx.in_floats {
            return false;
        }
        if !cx.clear {
            self.leave_floats();
            return false;
        }
        let one = cx.one;
        let (dst, src) = (&one.ops[0], &one.ops[1]);
        let numeric = |e: &Self, k: i32| e.x87.singles.floats.numeric >> k & 1 != 0;
        match one.op {
            FLD => {
                let into = cx.local(-1);
                let known = if src.kind == ST {
                    let from = cx.local(src.reg as i32);
                    let (held, single) = (self.single(from), self.single(into));
                    self.b.get(held).set(single);
                    self.copy_exact(cx, from, into);
                    numeric(self, from)
                } else {
                    self.load_single(src);
                    let single = self.single(into);
                    self.b.set(single);
                    false
                };
                self.push_float(cx, known);
            }
            FLD1 | FLDZ => {
                let single = self.single(cx.local(-1));
                self.b.f32(if one.op == FLD1 { 1.0 } else { 0.0 }).set(single);
                self.push_float(cx, true);
            }
            FST | FSTP => {
                let from = cx.local(0);
                let held = self.single(from);
                if dst.kind == ST {
                    let to = cx.local(dst.reg as i32);
                    let single = self.single(to);
                    self.b.get(held).set(single);
                    self.mark_register(cx, cx.top() + dst.reg as i32, true);
                    self.copy_exact(cx, from, to);
                    self.set_float(to, numeric(self, from));
                } else {
                    self.prepare(dst, THROUGH);
                    self.note_store(4);
                    let offset = self.access_address(dst);
                    self.b.get(held);
                    self.store_guest(STORE_F32, offset);
                }
                self.pop(cx);
            }
            FCHS | FABS => {
                let k = cx.local(0);
                let single = self.single(k);
                self.b.get(single).op(if one.op == FCHS { f32s::NEG } else { f32s::ABS })
                    .set(single);
                self.set_float(k, numeric(self, k));
            }
            FSQRT => {
                let k = cx.local(0);
                let out = self.float_scratch(0);
                let single = self.single(k);
                self.b.get(single).op(f32s::SQRT).tee(out);
                self.push_finite();
                self.unless_float();
                self.b.get(out).set(single);
                self.set_float(k, true);
            }
            _ => self.compute_floats(cx),
        }
        true
    }

    /// Whether the first of the block's later forms to read a register's local is a sum after which
    /// nothing of it is left: one it goes to, or one that pops it.
    fn taken_by_sum(&self, cx: &Form, k: i32) -> bool {
        let code = self.region.code(&self.region.blocks[self.block_index]);
        let mut state = cx.next;
        for one in code.iter().skip(self.at + 1).filter(|one| is_x87(one)) {
            if state < 0 {
                return false;
            }
            let (src, top) = (&one.ops[1], top_of(state));
            let sum = matches!(one.op, FADD | FADDP | FSUB | FSUBP | FSUBR | FSUBRP);
            if sum && (src.kind == ST || src.size == 4) {
                let into = local_of(state, target_of(one)) == k;
                if into || src.kind == ST && local_of(state, src.reg as i32) == k {
                    return into || pops(one.op) > 0;
                }
            } else if use_of(one, top).sources().iter().any(|&i| local_of(state, i as i32) == k)
                || floats_gone(one, state, false) >> k & 1 != 0 {
                return false;
            }
            state = step(one, state);
        }
        false
    }

    /// The f32 operation is the processor's 24-bit result wherever that is a normal float, and a
    /// sum's below it: any other leaves for the host, or is owed where a sum takes it next.
    fn compute_floats(&mut self, cx: &Form) {
        let one = cx.one;
        let src = &one.ops[1];
        let Some((opcode, reversed)) = arithmetic_of(one.op) else {
            return;
        };
        let into = cx.local(target_of(&one));
        let other = if src.kind == ST { Some(cx.local(src.reg as i32)) } else { None };
        let sum = !matches!(opcode, f64s::MUL | f64s::DIV);
        let owed = self.x87.singles.owed & (1 << into | other.map_or(0, |k| 1 << k));
        let sums = (0..8).any(|k| owed >> k & 1 != 0 && self.x87.owes[k] != owes::PRODUCT);
        let keeps = opcode != f64s::DIV && !sums && self.taken_by_sum(cx, into);
        // Of what is owed a product or a sum keeps its operands, a product among them by its own.
        let first = keeps && owed >> into & 1 != 0;
        let second = other.filter(|&k| keeps && owed >> k & 1 != 0);
        let single = self.single(into);
        let mine = if first { single } else if keeps { self.part(into, 0) }
            else { self.float_scratch(0) };
        let theirs = if let Some(k) = second { self.single(k) }
            else if keeps { self.part(into, if sum { 2 } else { 1 }) }
            else { self.float_scratch(1) };
        let out = if keeps { single } else { self.float_scratch(2) };
        if !first {
            self.b.get(single).set(mine);
        }
        if let Some(k) = second {
            for n in 0..2 {
                let (from, to) = (self.part(k, n), self.part(into, 2 + n));
                self.b.get(from).set(to);
            }
        } else {
            if let Some(k) = other {
                let other = self.single(k);
                self.b.get(other);
            } else {
                self.load_single(src);
            }
            self.b.set(theirs);
        }
        let (a, c) = if reversed { (theirs, mine) } else { (mine, theirs) };
        self.b.get(a).get(c).op(opcode - f32s::LESS);
        if keeps {
            self.b.set(out);
            self.set_float(into, true);
            self.x87.singles.owed |= 1 << into;
            self.x87.owes[into as usize] = if !sum { owes::PRODUCT } else {
                let bit = |on: bool, bit: u8| if on { bit } else { 0 };
                owes::SUM | bit(first, owes::FIRST) | bit(second.is_some(), owes::SECOND)
                    | bit(opcode == f64s::SUB, owes::LESS) | bit(reversed, owes::TURNED)
            };
            self.pop(cx);
            return;
        }
        self.b.tee(out);
        if !sum {
            self.push_normal();
            self.b.op(op::EQZ);
            self.open_guard(name::ANY);
            self.push_zero_out(out, a, c);
            self.unless_float();
            self.close();
        } else if owed == 0 {
            self.push_finite();
            self.unless_float();
        } else {
            let least = if sums { OF_SUMS } else { OF_PRODUCTS };
            self.b.op(f32s::BITS).i32(0x7fffffff).op(op::AND).i32(least).op(op::SUB)
                .i32(0x7f800000 - least).op(op::LT_U).op(op::EQZ);
            self.open_guard(name::ANY);
            self.b.get(out);
            self.push_finite();
            for k in (0..8).filter(|k| owed >> k & 1 != 0) {
                self.and_owed_stands(k);
            }
            self.unless_float();
            self.close();
        }
        self.b.get(out).set(single);
        self.set_float(into, true);
        self.pop(cx);
    }

    /// And whether what a register owes is the processor's.
    fn and_owed_stands(&mut self, k: i32) {
        let of = self.x87.owes[k as usize];
        if of & owes::SUM != 0 {
            let single = self.single(k);
            self.b.get(single);
            self.push_finite();
            self.b.op(op::AND);
        }
        for (n, product) in [(0, owes::PRODUCT | owes::FIRST), (2, owes::SECOND)] {
            if of & product == 0 {
                continue;
            }
            let out = self.float_scratch(3);
            let (a, c) = (self.part(k, n), self.part(k, n + 1));
            self.b.get(a).get(c).op(f64s::MUL - f32s::LESS).tee(out);
            self.push_normal();
            self.push_zero_out(out, a, c);
            self.b.op(op::OR).op(op::AND);
        }
    }

    /// Whether the f32 on the stack is above the smallest normal and at most the largest, by its
    /// magnitude's bits. The smallest normal itself is not: a value the processor rounds to just
    /// below it comes out of f32 as it.
    fn push_normal(&mut self) {
        self.b.op(f32s::BITS).i32(0x7fffffff).op(op::AND).i32(0x00800001).op(op::SUB)
            .i32(0x7effffff).op(op::LT_U);
    }

    /// Whether a result is a zero and so is an operand: the processor's too.
    fn push_zero_out(&mut self, out: u32, a: u32, c: u32) {
        self.b.get(out).f32(0.0).op(f32s::EQ);
        self.b.get(a).f32(0.0).op(f32s::EQ);
        self.b.get(c).f32(0.0).op(f32s::EQ).op(op::OR).op(op::AND);
    }

    fn load_single(&mut self, src: &Operand) {
        self.prepare(src, THROUGH);
        let offset = self.access_address(src);
        self.load_guest(LOAD_F32, offset);
    }

    fn set_float(&mut self, k: i32, numeric: bool) {
        self.x87.singles.floats.set(1 << k, numeric);
        self.x87.singles.stale |= 1 << k;
        self.x87.singles.owed &= !(1 << k);
    }

    /// Pushes a value already in the new top's float.
    fn push_float(&mut self, cx: &Form, numeric: bool) {
        self.mark_register(cx, cx.top() - 1, true);
        self.set_top(cx, cx.top() - 1);
        self.set_float(cx.local(-1), numeric);
    }

    /// Whether the f32 on the stack is no infinity and no NaN.
    fn push_finite(&mut self) {
        self.b.op(f32s::BITS).i32(0x7f800000).op(op::AND).i32(0x7f800000).op(op::NE);
    }

    /// Leaves before the instruction unless the i32 on the stack says its result stands.
    fn unless_float(&mut self) {
        self.b.op(op::EQZ);
        self.open_guard(name::ANY);
        self.block_retired -= 1;
        self.exit_at(self.current().eip as u64, exit::UNTRANSLATED, RANGE);
        self.block_retired += 1;
        self.close();
    }

    fn x87_form(&mut self, cx: &mut Form, live: bool) {
        let one = cx.one;
        let (dst, src) = (&one.ops[0], &one.ops[1]);
        let [spare, second] = [0, 1].map(|k| self.x87.scratch(k));
        match one.op {
            FWAIT | FNOP => {}
            FNCLEX => {
                self.b.get(local::X87_STATUS).i32(0x7f00).op(op::AND).set(local::X87_STATUS);
            }
            FNINIT => self.x87_reset(),
            FNSTENV | FNSAVE => self.store_environment(cx, dst),
            FLDENV | FRSTOR => self.load_environment(cx, dst),
            FLD => {
                self.guard(cx, false);
                if self.form_in_floats(cx) {
                    return;
                }
                if src.kind == ST {
                    let from = self.st(cx, src.reg as i32);
                    self.b.get(from);
                    self.copy_exact(cx, cx.local(src.reg as i32), cx.local(-1));
                } else {
                    self.load_float(src, Signals::Quick);
                    if src.size == 8 && !self.cfg.precise {
                        let region = self.region;
                        let code = region.code(&region.blocks[self.block_index]);
                        if loaded_leaves(code, self.at, cx.next, cx.local(-1)) {
                            self.quiet_top();
                        }
                    }
                }
                self.push_checked(cx);
            }
            FILD => {
                self.guard(cx, false);
                self.prepare(src, THROUGH);
                let offset = self.access_address(src);
                self.load_guest(match src.size {
                    2 => LOAD_I64_16S,
                    4 => LOAD_I64_32S,
                    _ => LOAD_I64,
                }, offset);
                if src.size == 8 && self.x87.marks >= 0 {
                    let into = cx.local(-1);
                    self.b.tee(self.x87.shadow + into as u32);
                    cx.made = 1 << into;
                    cx.made_nan = if cx.clear { 0 } else { cx.made };
                }
                self.b.op(f64s::FROM_I64);
                self.push_checked(cx);
            }
            FLD1 | FLDZ | FLDPI | FLDL2E | FLDLN2 | FLDLG2 | FLDL2T => {
                use core::f64::consts::*;
                self.guard(cx, false);
                if self.form_in_floats(cx) {
                    return;
                }
                self.b.f64(match one.op {
                    FLD1 => 1.0,
                    FLDZ => 0.0,
                    FLDPI => PI,
                    FLDL2E => LOG2_E,
                    FLDLN2 => LN_2,
                    FLDLG2 => LOG10_2,
                    _ => LOG2_10,
                });
                self.push_checked(cx);
            }
            FST | FSTP => {
                self.guard(cx, false);
                if self.form_in_floats(cx) {
                    return;
                }
                if dst.kind == ST {
                    let i = dst.reg as i32;
                    let (from, to) = (self.st(cx, 0), self.st(cx, i));
                    self.b.get(from);
                    self.or_indefinite(cx);
                    self.b.set(to);
                    self.wrote(cx, i);
                    self.mark_register(cx, cx.top() + i, true);
                    self.copy_exact(cx, cx.local(0), cx.local(i));
                } else {
                    self.store_top(cx, dst);
                }
                self.pop(cx);
            }
            FIST | FISTP | FISTTP => {
                self.guard(cx, false);
                self.store_rounded(cx, dst);
                self.pop(cx);
            }
            FBSTP => {
                self.guard(cx, false);
                self.prepare(dst, PLAIN);
                self.note_store(10);
                let from = self.st(cx, 0);
                self.b.get(from);
                self.or_indefinite(cx);
                self.b.get(local::X87_CONTROL).call(self.cfg.x87_round).set(second);
                self.b.get(second).op(f64s::ABS).f64(1e18).op(f64s::GE);
                self.b.get(second).get(second).op(f64s::NE).op(op::OR);
                self.open_guard(name::ANY);
                self.set_status(status::IE);
                self.close();
                self.b.get(second).get(local::ADDR);
                self.placed_address();
                self.b.call(self.cfg.f64_to_bcd);
                self.pop(cx);
            }
            // The tracker relabels the two registers' locals, which costs no code.
            FXCH => {
                self.guard(cx, true);
                self.clear_c1();
                self.exchange_views(cx, src.reg as i32);
            }
            FFREE | FFREEP => {
                let k = (cx.top() + dst.reg as i32) & 7;
                self.b.get(local::X87_EMPTY).i32(1 << k).op(op::OR).set(local::X87_EMPTY);
                self.pop(cx);
            }
            FINCSTP | FDECSTP => {
                self.b.i32(top_of(cx.next)).set(local::X87_TOP);
                self.clear_c1();
            }
            FCHS | FABS => {
                self.guard(cx, false);
                self.clear_c1();
                if self.form_in_floats(cx) {
                    return;
                }
                let top = self.st(cx, 0);
                self.b.get(top).op(if one.op == FABS { f64s::ABS } else { f64s::NEG });
                self.or_indefinite(cx);
                self.b.set(top);
                self.wrote(cx, 0);
            }
            FSQRT => {
                self.guard(cx, false);
                if self.form_in_floats(cx) {
                    return;
                }
                let top = self.st(cx, 0);
                self.b.get(top).tee(spare).op(f64s::SQRT);
                self.host_nan(spare, None);
                self.by_precision();
                self.or_indefinite(cx);
                self.b.set(top);
                self.wrote(cx, 0);
            }
            FLDCW => {
                let word = if one.n > 1 { src } else { dst };
                self.prepare(word, PLAIN);
                self.b.get(local::ADDR);
                self.load_guest(LOAD_16U, self.cfg.ram_base);
                self.b.set(local::X87_CONTROL);
                self.x87.checked_precision = -1;
            }
            FRNDINT => {
                self.guard(cx, false);
                let top = self.st(cx, 0);
                self.round_local(top, true);
                self.host_nan(top, None);
                self.or_indefinite(cx);
                self.b.set(top);
                self.wrote(cx, 0);
            }
            FSCALE => self.scale(cx),
            FXTRACT => self.extract(cx),
            FSIN | FCOS | FSINCOS | FPTAN => self.trigonometry(cx),
            FPATAN | F2XM1 => {
                self.guard(cx, false);
                let two = one.op == FPATAN;
                let (top, other) = (self.st(cx, 0), self.st(cx, 1));
                let to = if two { other } else { top };
                if two {
                    self.b.get(other).get(top).call(self.cfg.math[math::ATAN2]);
                    self.own_nan(other, Some(top));
                } else {
                    self.b.get(top).call(self.cfg.math[math::EXP2M1]);
                    self.own_nan(top, None);
                }
                self.or_indefinite(cx);
                self.b.set(to);
                self.wrote(cx, two as i32);
                self.pop_times(cx, two as i32);
            }
            FYL2X | FYL2XP1 => {
                self.guard(cx, false);
                let (top, other) = (self.st(cx, 0), self.st(cx, 1));
                self.b.get(top).set(spare);
                if one.op == FYL2X && self.cfg.precise {
                    self.logarithm_of_zero(cx, spare, other);
                }
                self.b.get(spare);
                if one.op == FYL2X {
                    self.b.call(self.cfg.math[math::LOG2]);
                } else {
                    self.b.call(self.cfg.math[math::LOG1P]).f64(core::f64::consts::LN_2)
                        .op(f64s::DIV);
                }
                self.b.set(second);
                // Below the domain the indefinite, not the host's NaN, whose sign is its own.
                self.indefinite();
                self.b.get(other).get(second).op(f64s::MUL);
                self.b.get(spare).f64(if one.op == FYL2X { 0.0 } else { -1.0 }).op(f64s::LT)
                    .op(op::SELECT);
                self.own_nan(other, Some(spare));
                self.or_indefinite(cx);
                self.b.set(other);
                self.wrote(cx, 1);
                self.pop_times(cx, 1);
            }
            FPREM | FPREM1 => self.remainder(cx),
            FCOM | FCOMP | FCOMPP | FUCOM | FUCOMP | FUCOMPP | FTST | FICOM | FICOMP => {
                self.guard(cx, false);
                match one.op {
                    FICOM | FICOMP => self.load_integer(src),
                    FTST => {
                        self.b.f64(0.0);
                    }
                    FCOMPP | FUCOMPP => {
                        let other = self.st(cx, 1);
                        self.b.get(other);
                    }
                    _ if src.kind == ST => {
                        let other = self.st(cx, src.reg as i32);
                        self.b.get(other);
                    }
                    // An ordered compare raises on any NaN, a signalling one included.
                    _ => self.load_float(src, Signals::Left),
                }
                self.b.set(second);
                let top = self.st(cx, 0);
                self.condition_bits(cx, top, second);
                self.pop(cx);
            }
            FCOMI | FCOMIP | FUCOMI | FUCOMIP => self.compare_flags(cx, live),
            FCMOVB | FCMOVE | FCMOVBE | FCMOVU | FCMOVNB | FCMOVNE | FCMOVNBE | FCMOVNU => {
                self.guard(cx, false);
                let (top, other) = (self.st(cx, 0), self.st(cx, src.reg as i32));
                self.b.get(other).get(top);
                self.push_condition(one.cc as u32);
                self.b.op(op::SELECT);
                self.or_indefinite(cx);
                self.b.set(top);
                self.wrote(cx, 0);
                if !cx.clear {
                    self.mark_register(cx, cx.top(), true);
                }
            }
            FXAM => self.examine(cx),
            FNSTSW => {
                if !self.cfg.precise && self.reads_relaxed(&one) {
                    self.x87.relaxed_reads += 1;
                }
                self.b.get(local::X87_STATUS).i32(!0x3800).op(op::AND).i32(cx.top() << 11)
                    .op(op::OR);
                if dst.kind == REG {
                    self.write_reg(dst, false);
                } else {
                    self.b.set(local::T1);
                    self.store_word(dst, local::T1);
                }
            }
            FNSTCW => self.store_word(dst, local::X87_CONTROL),
            op if arithmetic_of(op).is_some() => self.compute(cx),
            _ => self.refuse(Refused::NoLowering),
        }
    }

    fn x87_reset(&mut self) {
        self.b.i32(0).set(local::X87_TOP);
        self.b.i32(0xff).set(local::X87_EMPTY);
        self.b.i32(0).set(local::X87_STATUS);
        self.b.i32(DEFAULT_CONTROL).set(local::X87_CONTROL);
        self.x87.checked_precision = -1;
    }

    /// The control, status and tag words, no pointers, and with `fnsave` the eight registers in
    /// the stack's order as ten-byte values, the unit left as `fninit` does.
    fn store_environment(&mut self, cx: &Form, dst: &Operand) {
        const HIGH: i32 = 0xffff0000u32 as i32;
        let ram = self.cfg.ram_base;
        self.x87.relaxed_reads += !self.cfg.precise as u32;
        self.prepare(dst, PLAIN);
        self.note_store(dst.size);
        self.b.get(local::ADDR).get(local::X87_CONTROL).i32(HIGH).op(op::OR);
        self.store_guest(STORE, ram);
        self.b.get(local::ADDR).get(local::X87_STATUS).i32(!0x3800).op(op::AND)
            .i32(cx.top() << 11 | HIGH).op(op::OR);
        self.store_guest(STORE, ram + 4);
        // Two bits a physical register: valid 0, zero 1, infinite or NaN 2, empty 3.
        self.b.i32(HIGH).set(local::T1);
        for k in 0..8 {
            let register = self.x87.base + slot_of(cx.state, k) as u32;
            self.b.i32(3).i32(1).i32(2).i32(0);
            self.b.get(register).get(register).op(f64s::SUB).f64(0.0).op(f64s::NE).op(op::SELECT);
            self.b.get(register).f64(0.0).op(f64s::EQ).op(op::SELECT);
            self.b.get(local::X87_EMPTY).i32(1 << k).op(op::AND).op(op::SELECT);
            self.b.i32(2 * k).op(op::SHL).get(local::T1).op(op::OR).set(local::T1);
        }
        self.b.get(local::ADDR).get(local::T1);
        self.store_guest(STORE, ram + 8);
        for (offset, word) in [(12, 0), (16, 0), (20, 0), (24, HIGH)] {
            self.b.get(local::ADDR).i32(word);
            self.store_guest(STORE, ram + offset);
        }
        if cx.one.op == FNSAVE {
            for i in 0..8 {
                let register = self.st(cx, i);
                self.b.get(register).get(local::ADDR).i32(28 + 10 * i).op(op::ADD);
                self.placed_address();
                self.b.call(self.cfg.f64_to_f80);
            }
            self.x87_reset();
        }
    }

    /// The environment back, and with `frstor` the registers into their physical places.
    fn load_environment(&mut self, cx: &Form, src: &Operand) {
        let ram = self.cfg.ram_base;
        self.prepare(src, PLAIN);
        self.b.get(local::ADDR);
        self.load_guest(LOAD_16U, ram);
        self.b.set(local::X87_CONTROL);
        self.x87.checked_precision = -1;
        self.b.get(local::ADDR);
        self.load_guest(LOAD_16U, ram + 4);
        self.b.set(local::T1);
        self.b.get(local::T1).i32(!0x3800).op(op::AND).set(local::X87_STATUS);
        self.b.get(local::T1).i32(11).op(op::SHR_U).i32(7).op(op::AND).set(local::X87_TOP);
        self.b.get(local::ADDR);
        self.load_guest(LOAD_16U, ram + 8);
        self.b.set(local::T2);
        self.b.i32(0).set(local::X87_EMPTY);
        for k in 0..8 {
            self.b.get(local::T2).i32(2 * k).op(op::SHR_U).i32(3).op(op::AND).i32(3).op(op::EQ)
                .i32(k).op(op::SHL).get(local::X87_EMPTY).op(op::OR).set(local::X87_EMPTY);
        }
        if cx.one.op == FLDENV {
            return;
        }
        for k in 0..8 {
            // Physical register k holds ST((k - top) & 7).
            self.b.i32(k).get(local::X87_TOP).op(op::SUB).i32(7).op(op::AND).i32(10).op(op::MUL);
            self.b.get(local::ADDR).op(op::ADD).i32(28).op(op::ADD);
            self.placed_address();
            let register = self.x87.base + slot_of(cx.state, k) as u32;
            self.b.call(self.cfg.f80_to_f64).set(register);
            self.sync_mm(cx.state, k);
        }
        self.b.i32(0xff).set(local::X87_DIRTY);
    }

    /// Stores a word local at a plain operand.
    fn store_word(&mut self, dst: &Operand, from: u32) {
        self.prepare(dst, PLAIN);
        self.note_store(2);
        self.b.get(local::ADDR).get(from);
        self.store_guest(STORE_16, self.cfg.ram_base);
    }

    fn compute(&mut self, cx: &mut Form) {
        let one = cx.one;
        let src = &one.ops[1];
        let Some((opcode, reversed)) = arithmetic_of(one.op) else {
            return;
        };
        let [mine, theirs] = [0, 1].map(|k| self.x87.scratch(k));
        self.guard(cx, false);
        if self.form_in_floats(cx) {
            return;
        }
        let integer = matches!(one.op, FIADD | FISUB | FISUBR | FIMUL | FIDIV | FIDIVR);
        let into = self.st(cx, target_of(&one));
        self.b.get(into).set(mine);
        if src.kind == ST {
            let other = self.st(cx, src.reg as i32);
            self.b.get(other);
        } else if integer {
            self.load_integer(src);
        } else {
            self.load_float(src, Signals::Left);
        }
        self.b.set(theirs);
        let (a, c) = if reversed { (theirs, mine) } else { (mine, theirs) };
        self.b.get(a).get(c).op(opcode);
        self.by_precision();
        if self.cfg.precise {
            // A NaN of memory makes the result one: it is looked at there.
            let memory = src.kind == MEM && !integer && src.size != 10;
            self.host_nan_precise(mine, Some(theirs), memory.then_some(src));
        } else {
            self.host_nan(mine, Some(theirs));
        }
        self.or_indefinite(cx);
        self.b.set(into);
        if self.cfg.precise && opcode == f64s::DIV {
            self.divide_by_zero(cx, a, c);
        }
        self.wrote(cx, target_of(&one));
        self.pop(cx);
    }

    fn load_integer(&mut self, src: &Operand) {
        self.prepare(src, THROUGH);
        let offset = self.access_address(src);
        self.load_guest(if src.size == 2 { LOAD_16S } else { LOAD }, offset);
        self.b.op(f64s::FROM_I32);
    }

    fn load_float(&mut self, src: &Operand, how: Signals) {
        if self.cfg.precise {
            self.load_float_precise(src, how);
            return;
        }
        if src.size == 10 {
            self.prepare(src, PLAIN);
            self.b.get(local::ADDR);
            self.placed_address();
            self.b.call(self.cfg.f80_to_f64);
            return;
        }
        self.prepare(src, THROUGH);
        let offset = self.access_address(src);
        self.load_guest(if src.size == 4 { LOAD_F32 } else { LOAD_F64 }, offset);
        if src.size == 4 {
            self.b.op(f64s::PROMOTE);
        }
    }

    /// The double on the stack made quiet where it is a signalling NaN.
    fn quiet_top(&mut self) {
        let value = self.x87.scratch(2);
        self.b.tee(value).get(value).op(f64s::NE);
        self.open_guard(name::ANY);
        self.b.get(value).op(f64s::BITS).long(QUIET).op(i64s::OR).op(f64s::FROM_BITS).set(value);
        self.close();
        self.b.get(value);
    }

    fn store_top(&mut self, cx: &Form, dst: &Operand) {
        if self.cfg.precise {
            self.prepare(dst, PLAIN);
            self.note_store(dst.size);
            self.store_top_precise(cx, dst);
            return;
        }
        let top = self.st(cx, 0);
        if dst.size == 10 {
            self.prepare(dst, PLAIN);
            self.note_store(10);
            self.b.get(top);
            self.or_indefinite(cx);
            self.b.get(local::ADDR);
            self.placed_address();
            self.b.call(self.cfg.f64_to_f80);
            return;
        }
        self.prepare(dst, THROUGH);
        self.note_store(dst.size);
        let offset = self.access_address(dst);
        self.b.get(top);
        self.or_indefinite(cx);
        if dst.size == 4 {
            self.b.op(f64s::DEMOTE);
        }
        self.store_guest(if dst.size == 4 { STORE_F32 } else { STORE_F64 }, offset);
    }

    /// Stores the top as an integer: a quadword `fild` loaded goes back as it came.
    fn store_rounded(&mut self, cx: &mut Form, dst: &Operand) {
        let ram = self.cfg.ram_base;
        let held = cx.local(0);
        let top = self.st(cx, 0);
        let second = self.x87.scratch(1);
        let shadow = self.x87.shadow + held as u32;
        let truncate = cx.one.op == FISTTP;
        if dst.size == 8 && self.x87.exact >> held & 1 != 0 {
            let check = self.x87.exact_nan >> held & 1 != 0;
            self.prepare(dst, PLAIN);
            self.note_store(8);
            self.b.get(local::ADDR).get(shadow);
            if !cx.clear || check {
                self.b.long(i64::MIN);
                self.exact_held(cx, check);
                self.b.op(op::SELECT);
            }
            self.store_guest(STORE_I64, ram);
            if !cx.clear || check {
                self.exact_held(cx, check);
                self.b.op(op::EQZ);
                self.open_guard(name::ANY);
                self.set_status(status::IE);
                self.close();
            }
            return;
        }
        let run_time = dst.size == 8 && self.x87.marks >= 0;
        if run_time {
            self.b.get(self.x87.marks as u32).i32(1 << held).op(op::AND).i32(0).op(op::NE)
                .get(top).get(shadow).op(f64s::FROM_I64).op(f64s::EQ).op(op::AND);
            if !cx.clear {
                self.b.get(local::T1).op(op::EQZ).op(op::AND);
            }
            self.open_if(name::ANY, EMPTY);
            self.prepare(dst, PLAIN);
            self.note_store(8);
            self.b.get(local::ADDR).get(shadow);
            self.store_guest(STORE_I64, ram);
            self.b.otherwise();
        }
        self.b.get(top);
        self.or_indefinite(cx);
        self.b.set(second);
        self.store_int(dst, second, truncate);
        if run_time {
            self.close();
        }
    }

    /// Whether a quadword loaded is what is stored: no fault, and the top no NaN.
    fn exact_held(&mut self, cx: &Form, check: bool) {
        if !cx.clear {
            self.b.get(local::T1).op(op::EQZ);
        }
        if check {
            let top = self.st(cx, 0);
            self.b.get(top).get(top).op(f64s::EQ);
            if !cx.clear {
                self.b.op(op::AND);
            }
        }
    }

    /// Stores a register rounded by the control word, or truncated: what is out of range is the
    /// integer indefinite, chosen with no branch.
    fn store_int(&mut self, dst: &Operand, from: u32, truncate: bool) {
        let rounded = self.x87.scratch(0);
        self.prepare(dst, PLAIN);
        self.note_store(dst.size);
        if truncate {
            self.b.get(from).op(f64s::TRUNC);
        } else {
            // The narrower ones' sum with `MAGIC` rounds to nearest itself.
            self.round_local(from, dst.size == 8 || self.cfg.precise);
        }
        self.b.set(rounded);
        if self.cfg.precise {
            self.store_integral_precise(dst, rounded);
            return;
        }
        let ram = self.cfg.ram_base;
        self.b.get(local::ADDR);
        if dst.size == 8 {
            const LIMIT: f64 = 9223372036854775808.0;
            self.b.get(rounded).byte(0xfc).byte(0x06).long(i64::MIN);
            self.b.get(rounded).f64(-LIMIT).op(f64s::GE);
            self.b.get(rounded).f64(LIMIT).op(f64s::LT).op(op::AND).op(op::SELECT);
            self.store_guest(STORE_I64, ram);
            return;
        }
        let (limit, access) = if dst.size == 2 { (1i64 << 15, STORE_16) } else { (1 << 31, STORE) };
        self.b.get(rounded).f64(MAGIC).op(f64s::ADD).op(f64s::BITS).tee(local::T64).op(op::WRAP)
            .i32(if dst.size == 2 { 0x8000 } else { i32::MIN });
        self.b.get(local::T64).long(MAGIC_BITS - limit).op(i64s::SUB).long(2 * limit)
            .op(i64s::LT_U).op(op::SELECT);
        self.store_guest(access, ram);
    }

    /// Pushes a local rounded by the control word's rounding control, every mode inline.
    fn round_local(&mut self, from: u32, nearest: bool) {
        let mode = |e: &mut Self| {
            e.b.get(local::X87_CONTROL).i32(0xc00).op(op::AND);
        };
        mode(self);
        self.b.op(op::EQZ);
        self.open_if(name::ANY, F64);
        self.b.get(from);
        if nearest {
            self.b.op(f64s::NEAREST);
        }
        self.b.otherwise();
        for (control, opcode) in [(0xc00, f64s::TRUNC), (0x400, f64s::FLOOR)] {
            mode(self);
            self.b.i32(control).op(op::EQ);
            self.open_if(name::ANY, F64);
            self.b.get(from).op(opcode).otherwise();
        }
        self.b.get(from).op(f64s::CEIL);
        (0..3).for_each(|_| self.close());
    }

    fn scale(&mut self, cx: &mut Form) {
        self.guard(cx, false);
        let (top, by) = (self.st(cx, 0), self.st(cx, 1));
        self.b.get(by).op(f64s::TRUNC).f64(2100.0).op(f64s::MIN).f64(-2100.0).op(f64s::MAX)
            .byte(0xfc).byte(0x02).set(local::COUNT);
        self.b.get(top);
        for _ in 0..2 {
            // The power in two clamped steps, past a double's range where it is.
            self.b.i32(-1022).get(local::COUNT).get(local::COUNT).i32(-1022).op(LE_S)
                .op(op::SELECT).set(local::T0);
            self.b.i32(1023).get(local::T0).get(local::T0).i32(1023).op(GE_S).op(op::SELECT)
                .set(local::T0);
            self.b.get(local::T0).i32(1023).op(op::ADD).op(op::EXTEND_U).i64(52).op(i64s::SHL)
                .op(f64s::FROM_BITS).op(f64s::MUL);
            self.b.get(local::COUNT).get(local::T0).op(op::SUB).set(local::COUNT);
        }
        self.b.get(top).get(by).f64(0.0).op(f64s::MAX).op(f64s::MUL);
        self.b.get(by).op(f64s::ABS).f64(f64::INFINITY).op(f64s::LT).op(op::SELECT);
        self.own_nan(top, Some(by));
        self.or_indefinite(cx);
        self.b.set(top);
        self.wrote(cx, 0);
    }

    fn extract(&mut self, cx: &mut Form) {
        let [value, exponent] = [0, 1].map(|k| self.x87.scratch(k));
        self.guard(cx, false);
        let top = self.st(cx, 0);
        self.b.get(top).set(value);
        self.b.get(value).op(f64s::ABS).f64(f64::INFINITY).op(f64s::LT);
        self.open_if(name::ANY, EMPTY);
        self.b.get(value).f64(0.0).op(f64s::EQ);
        self.open_if(name::ANY, EMPTY);
        self.push_fault(cx);
        self.b.op(op::EQZ);
        self.open_if(name::ANY, EMPTY);
        self.set_status(status::ZE);
        self.close();
        self.b.f64(f64::NEG_INFINITY).set(exponent);
        self.b.otherwise();
        self.b.get(value).op(f64s::ABS).f64(f64::MIN_POSITIVE).op(f64s::LT);
        self.open_if(name::ANY, EMPTY);
        self.b.get(value).f64(18014398509481984.0).op(f64s::MUL).set(value);
        self.b.f64(-54.0).set(exponent);
        self.b.otherwise();
        self.b.f64(0.0).set(exponent);
        self.close();
        self.b.get(value).op(f64s::BITS).i64(52).op(i64s::SHR_U).op(op::WRAP).i32(0x7ff)
            .op(op::AND).i32(1023).op(op::SUB).op(f64s::FROM_I32);
        self.b.get(exponent).op(f64s::ADD).set(exponent);
        self.b.get(value).op(f64s::BITS).long(!INFINITY).op(i64s::AND)
            .long(0x3ff0_0000_0000_0000).op(i64s::OR).op(f64s::FROM_BITS).set(value);
        self.close();
        self.b.otherwise();
        self.b.get(value).get(value).op(f64s::ADD);
        self.host_nan(top, None);
        self.b.set(value);
        self.b.get(value).f64(f64::INFINITY).get(value).get(value).op(f64s::NE).op(op::SELECT)
            .set(exponent);
        self.close();
        self.b.get(exponent);
        self.or_indefinite(cx);
        self.b.set(top);
        self.wrote(cx, 0);
        self.b.get(value);
        self.push_checked(cx);
    }

    fn trigonometry(&mut self, cx: &mut Form) {
        let one = cx.one;
        let pushes = matches!(one.op, FSINCOS | FPTAN);
        let value = self.x87.scratch(0);
        self.guard(cx, false);
        let top = self.st(cx, 0);
        self.b.get(local::X87_STATUS).i32(!status::C2).op(op::AND).set(local::X87_STATUS);
        self.b.get(top).set(value);
        self.b.get(value).op(f64s::ABS).f64(9223372036854775808.0).op(f64s::LT);
        self.b.get(value).get(value).op(f64s::EQ).op(op::AND);
        self.push_fault(cx);
        self.b.op(op::EQZ).op(op::AND);
        self.open_if(name::ANY, EMPTY);
        let first = match one.op {
            FCOS => math::COS,
            FPTAN => math::TAN,
            _ => math::SIN,
        };
        self.b.get(value).call(self.cfg.math[first]).set(top);
        self.wrote(cx, 0);
        if pushes {
            if one.op == FSINCOS {
                self.b.get(value).call(self.cfg.math[math::COS]);
            } else {
                self.b.f64(1.0);
            }
            self.push_top(cx);
        }
        self.b.otherwise();
        self.b.get(value).op(f64s::ABS).f64(f64::INFINITY).op(f64s::LT).op(op::EQZ);
        self.push_fault(cx);
        self.b.op(op::OR);
        self.open_guard(name::ANY);
        self.b.get(value).get(value).op(f64s::SUB);
        self.host_nan(top, None);
        self.or_indefinite(cx);
        self.b.tee(value).set(top);
        self.wrote(cx, 0);
        if pushes {
            self.b.get(value);
            self.push_top(cx);
        }
        self.b.otherwise();
        self.set_status(status::C2);
        if pushes {
            // Nothing pushed, where the state after it has the push: left as it was.
            self.exit_at(one.next() as u64, exit::UNTRANSLATED, 0);
        }
        self.close();
        self.close();
    }

    fn remainder(&mut self, cx: &mut Form) {
        let [a, c, out] = [0, 1, 2].map(|k| self.x87.scratch(k));
        self.guard(cx, false);
        let (top, by) = (self.st(cx, 0), self.st(cx, 1));
        let nan = |e: &mut Self| {
            e.b.get(a).get(a).op(f64s::NE).get(c).get(c).op(f64s::NE).op(op::OR);
        };
        self.b.get(top).set(a).get(by).set(c);
        nan(self);
        self.b.get(a).op(f64s::ABS).f64(f64::INFINITY).op(f64s::EQ).op(op::OR);
        self.b.get(c).f64(0.0).op(f64s::EQ).op(op::OR);
        self.push_fault(cx);
        self.b.op(op::OR);
        self.open_guard(name::ANY);
        self.b.get(local::X87_STATUS).i32(!(status::C1 | status::C2)).op(op::AND)
            .set(local::X87_STATUS);
        nan(self);
        self.push_fault(cx);
        self.b.op(op::EQZ).op(op::AND);
        self.open_if(name::ANY, EMPTY);
        self.push_signals(a);
        self.push_signals(c);
        self.b.op(op::OR);
        self.open_if(name::ANY, EMPTY);
        self.set_status(status::IE);
        self.close();
        self.b.get(a).get(c).get(a).get(a).op(f64s::NE).op(op::SELECT).op(f64s::BITS).long(QUIET)
            .op(i64s::OR).op(f64s::FROM_BITS).set(out);
        self.two_nan(a, c, out);
        self.b.get(out).set(top);
        self.b.otherwise();
        self.set_status(status::IE);
        if self.cfg.precise {
            self.note_made(a, Some(c));
        }
        self.indefinite();
        self.b.set(top);
        self.close();
        self.b.otherwise();
        self.b.get(a).get(c).i32((cx.one.op == FPREM1) as i32).call(self.cfg.remainder)
            .set(local::T0).set(top);
        self.b.get(local::X87_STATUS).i32(!status::CONDITION).op(op::AND).get(local::T0)
            .op(op::OR).set(local::X87_STATUS);
        self.close();
        self.wrote(cx, 0);
    }

    /// Whether a local's double is a signalling NaN.
    pub fn push_signals(&mut self, from: u32) {
        self.b.get(from).op(f64s::BITS).long(INFINITY | QUIET).op(i64s::AND).long(INFINITY)
            .op(i64s::EQ);
        self.b.get(from).op(f64s::BITS).long(FRACTION).op(i64s::AND).i64(0).op(i64s::NE)
            .op(op::AND);
    }

    /// Two NaN operands' result, as the x87 chooses it: a quiet one over a signalling one, then
    /// the larger significand, then the positive; quieted.
    pub fn two_nan(&mut self, a: u32, c: u32, out: u32) {
        let bits = |e: &mut Self, from: u32| {
            e.b.get(from).op(f64s::BITS);
        };
        let quiet = |e: &mut Self, from: u32| {
            e.b.get(from).op(f64s::BITS).long(QUIET).op(i64s::AND).i64(0).op(i64s::NE);
        };
        let fraction = |e: &mut Self, from: u32| {
            e.b.get(from).op(f64s::BITS).long(FRACTION).op(i64s::AND);
        };
        self.b.get(a).get(a).op(f64s::NE).get(c).get(c).op(f64s::NE).op(op::AND);
        self.open_guard(name::ANY);
        bits(self, a);
        bits(self, c);
        quiet(self, a);
        fraction(self, a);
        fraction(self, c);
        self.b.op(i64s::GT_U);
        bits(self, a);
        self.b.i64(0).op(i64s::LT_S).op(op::EQZ);
        fraction(self, a);
        fraction(self, c);
        self.b.op(i64s::NE).op(op::SELECT);
        quiet(self, a);
        quiet(self, c);
        self.b.op(op::NE).op(op::SELECT).op(op::SELECT);
        self.b.long(QUIET).op(i64s::OR).op(f64s::FROM_BITS).set(out);
        self.close();
    }

    /// C3, C2 and C0 of a compare: `a <= c` and `a >= c`, each false for a NaN, pick them.
    fn condition_bits(&mut self, cx: &Form, a: u32, c: u32) {
        use status::{C0, C2, C3};
        self.b.get(local::X87_STATUS).i32(!status::CONDITION).op(op::AND).set(local::X87_STATUS);
        if self.cfg.precise {
            let ordered = !matches!(cx.one.op, FUCOM | FUCOMP | FUCOMPP);
            self.condition_bits_precise(cx, a, c, ordered);
            return;
        }
        self.b.get(a).get(c).op(f64s::LE);
        self.push_fault(cx);
        self.b.i32(-1).op(op::ADD).op(op::AND).set(local::T0);
        self.b.i32(C3).i32(0).get(local::T0).op(op::SELECT);
        self.b.i32(C0).i32(C3 | C2 | C0).get(local::T0).op(op::SELECT);
        self.b.get(a).get(c).op(f64s::GE);
        self.push_fault(cx);
        self.b.i32(-1).op(op::ADD).op(op::AND).op(op::SELECT);
        self.b.get(local::X87_STATUS).op(op::OR).set(local::X87_STATUS);
    }

    /// A compare into the flags. The branch after it compares the operands itself, kept aside;
    /// read past it, the flags wait in the record as the operands' bits.
    fn compare_flags(&mut self, cx: &mut Form, live: bool) {
        self.guard(cx, false);
        let other = self.st(cx, cx.one.ops[1].reg as i32);
        let (a, c) = (self.st(cx, 0), self.x87.scratch(1));
        self.b.get(other).set(c);
        self.b.get(a).get(a).op(f64s::NE).get(c).get(c).op(f64s::NE).op(op::OR);
        self.push_fault(cx);
        self.b.op(op::OR).set(local::T1);
        let branch = live && cx.clear && self.branch_reads();
        let alone = branch && self.live_out(self.block_index) & ARITH_FLAGS == 0;
        if live && cx.clear && !alone {
            self.record_compare(a, c, true);
        }
        if branch {
            let [mine, theirs] = [3, 4].map(|k| self.x87.scratch(k));
            self.b.get(a).set(mine).get(c).set(theirs);
            self.x87.compare = Some(Compare { a: mine, c: theirs, double: true, recorded: !alone });
        } else if live && !cx.clear {
            self.b.i32(0).set(local::KIND);
            self.pending = Some(Record::EAGER);
            self.b.get(local::FLAGS).i32(!(ARITH_FLAGS as i32)).op(op::AND).set(local::FLAGS);
            self.b.get(local::T1);
            self.or_flag(PF);
            for (flag, test) in [(ZF, f64s::EQ), (CF, f64s::LT)] {
                self.b.get(local::T1).get(a).get(c).op(test).op(op::OR);
                self.or_flag(flag);
            }
        }
        if self.cfg.precise {
            self.compare_invalid(a, c, matches!(cx.one.op, FCOMI | FCOMIP));
        }
        self.pop(cx);
    }

    /// Whether the block's last branch reads the flags as the instruction here leaves them.
    fn branch_reads(&self) -> bool {
        let block = &self.region.blocks[self.block_index];
        let code = self.region.code(block);
        let last = code.len() - 1;
        block.exit.kind == Kind::Jcc && self.at < last
            && code[self.at + 1..last].iter().all(keeps_compare)
    }

    fn examine(&mut self, cx: &mut Form) {
        use status::{C0, C1, C2, C3, CONDITION};
        let top = self.st(cx, 0);
        self.x87_flush(true, 0, false);
        self.b.get(local::X87_STATUS).i32(!CONDITION).op(op::AND).set(local::X87_STATUS);
        self.b.get(top).op(f64s::BITS).i64(0).op(i64s::LT_S);
        self.open_guard(name::ANY);
        self.set_status(C1);
        self.close();
        self.b.get(local::X87_EMPTY).i32(1 << cx.top()).op(op::AND);
        self.open_if(name::ANY, EMPTY);
        self.set_status(C3 | C0);
        self.b.otherwise();
        self.b.get(top).get(top).op(f64s::NE);
        self.open_guard(name::ANY);
        self.set_status(C0);
        self.b.otherwise();
        self.b.get(top).op(f64s::ABS).f64(f64::INFINITY).op(f64s::EQ);
        self.open_if(name::ANY, EMPTY);
        self.set_status(C2 | C0);
        self.b.otherwise();
        self.b.get(top).f64(0.0).op(f64s::EQ);
        self.open_if(name::ANY, EMPTY);
        self.set_status(C3);
        self.b.otherwise();
        self.set_status(C2);
        (0..4).for_each(|_| self.close());
    }

    /// Whether an `fnstsw` lets the program see bits a relaxed module does not keep: anything
    /// but the idioms that ask for a compare's answer alone.
    fn reads_relaxed(&self, one: &Ins) -> bool {
        let block = &self.region.blocks[self.block_index];
        let Some(next) = self.region.code(block).get(self.at + 1) else {
            return true;
        };
        if one.ops[0].kind != REG {
            return true;
        }
        if next.op == SAHF {
            return false;
        }
        let (target, mask) = (&next.ops[0], &next.ops[1]);
        if matches!(next.op, TEST | AND) && target.kind == REG && target.reg == 0
            && mask.kind == IMM {
            let bits = mask.value << if target.size == 1 && target.high { 8 } else { 0 };
            return bits & RELAXED_STATUS != 0;
        }
        true
    }

    // --- What the forms share.

    /// The local that holds ST(i).
    pub fn st(&self, cx: &Form, i: i32) -> u32 {
        self.x87.base + cx.local(i) as u32
    }

    pub fn set_status(&mut self, bits: i32) {
        self.b.get(local::X87_STATUS).i32(bits).op(op::OR).set(local::X87_STATUS);
    }

    fn indefinite(&mut self) {
        self.b.long(INDEFINITE).op(f64s::FROM_BITS);
    }

    /// A physical register becomes held or empty: at once, or for the flush to write.
    fn mark_register(&mut self, cx: &Form, physical: i32, full: bool) {
        let bit = 1 << (physical & 7);
        if cx.safe {
            self.x87.known.stale |= bit;
        } else {
            self.b.get(local::X87_EMPTY).i32(if full { !bit } else { bit })
                .op(if full { op::AND } else { op::OR }).set(local::X87_EMPTY);
        }
        let known = &mut self.x87.known;
        known.held = if full { known.held | bit } else { known.held & !bit };
        known.empty = if full { known.empty & !bit } else { known.empty | bit };
    }

    /// ST(i) was written: with MMX in the region it is marked, and its other view made the same.
    fn wrote(&mut self, cx: &Form, i: i32) {
        if self.mixed() {
            let physical = (cx.top() + i) & 7;
            self.b.get(local::X87_DIRTY).i32(1 << physical).op(op::OR).set(local::X87_DIRTY);
            self.sync_mm(cx.state, physical);
        }
    }

    /// Makes a physical register's MMX view its double's bits.
    fn sync_mm(&mut self, state: State, physical: i32) {
        if self.mixed() {
            let register = self.x87.base + slot_of(state, physical) as u32;
            let (view, form) = (self.mmx.local(physical), self.x87.form);
            self.b.get(register).op(f64s::BITS).set(view);
            self.b.get(form).i32(!(1 << physical)).op(op::AND).set(form);
        }
    }

    /// Makes a physical register's double the bits an MMX instruction has just written.
    pub fn sync_double(&mut self, physical: i32) {
        if !self.mixed() || self.x87.current < 0 {
            return;
        }
        let register = self.x87.base + slot_of(self.x87.current, physical) as u32;
        let (view, form) = (self.mmx.local(physical), self.x87.form);
        self.b.get(view).op(f64s::FROM_BITS).set(register);
        self.b.get(form).i32(1 << physical).op(op::OR).set(form);
    }

    /// Before the stack is put in the MMX state, or out of it: what the block knows written.
    pub fn x87_forget(&mut self) {
        self.write_singles();
        self.x87.singles = NO_SINGLES;
        self.x87_flush(true, 0, false);
        self.x87.known.block = -1;
        self.x87.stack = NOTHING;
        self.x87.exact = 0;
        self.x87.exact_nan = 0;
    }

    /// The stack as an MMX instruction leaves it: its top at zero, the registers where they are.
    pub fn x87_top_zero(&mut self) {
        if self.x87.current >= 0 {
            self.x87.current = with_top(self.x87.current, 0);
        }
    }

    /// An exchange with MMX in the region: the two registers' other views change places too.
    fn exchange_views(&mut self, cx: &Form, i: i32) {
        if !self.mixed() {
            return;
        }
        let (a, c) = (cx.top(), (cx.top() + i) & 7);
        let (first, other, form) = (self.mmx.local(a), self.mmx.local(c), self.x87.form);
        let both = 1 << a | 1 << c;
        self.b.get(local::X87_DIRTY).i32(both).op(op::OR).set(local::X87_DIRTY);
        self.b.get(first).set(local::T64).get(other).set(first).get(local::T64).set(other);
        for (at, into) in [(a, local::T1), (c, local::T2)] {
            self.b.get(form).i32(at).op(op::SHR_U).i32(1).op(op::AND).set(into);
        }
        self.b.get(form).i32(!both).op(op::AND).get(local::T1).i32(c).op(op::SHL).op(op::OR)
            .get(local::T2).i32(a).op(op::SHL).op(op::OR).set(form);
    }

    fn set_top(&mut self, cx: &Form, top: i32) {
        if cx.safe {
            self.x87.known.top = top & 7;
            self.x87.known.top_stale = true;
        } else {
            self.b.i32(top & 7).set(local::X87_TOP);
        }
    }

    /// Pushes the value on wasm's stack.
    fn push_top(&mut self, cx: &Form) {
        let into = self.st(cx, -1);
        self.b.set(into);
        self.mark_register(cx, cx.top() - 1, true);
        self.wrote(cx, -1);
        self.set_top(cx, cx.top() - 1);
    }

    /// The same, or the indefinite where the guard fired.
    fn push_checked(&mut self, cx: &Form) {
        self.or_indefinite(cx);
        self.push_top(cx);
    }

    fn pop(&mut self, cx: &Form) {
        self.pop_times(cx, pops(cx.one.op));
    }

    fn pop_times(&mut self, cx: &Form, times: i32) {
        for k in 0..times {
            self.mark_register(cx, cx.top() + k, false);
        }
        if times > 0 {
            self.set_top(cx, cx.top() + times);
        }
    }

    /// Carries an exact quadword from one local to another with its value.
    fn copy_exact(&mut self, cx: &mut Form, from: i32, to: i32) {
        if self.x87.marks < 0 {
            return;
        }
        let shadow = self.x87.shadow;
        let copy = |e: &mut Self| {
            e.b.get(shadow + from as u32).set(shadow + to as u32);
        };
        if self.x87.exact >> from & 1 == 0 {
            if from != to {
                copy(self);
                cx.copied = Some((from, to));
            }
            return;
        }
        copy(self);
        cx.made |= 1 << to;
        if self.x87.exact_nan >> from & 1 != 0 || !cx.clear {
            cx.made_nan |= 1 << to;
        }
    }

    fn x87_finish(&mut self, cx: &Form) {
        self.x87.current = cx.next;
        if self.x87.singles.floats.held != 0 {
            let gone = floats_gone(&cx.one, cx.state, cx.in_floats && cx.clear);
            self.x87.singles.floats.drop(gone);
            self.x87.singles.owed &= !gone;
        }
        if !cx.safe {
            self.x87.known.block = -1;
        }
        self.x87.stack = if self.mixed() { NOTHING }
            else { advance(self.x87.stack, &cx.used, cx.top()) };
        if self.x87.marks < 0 {
            return;
        }
        let writes = exact_writes(&cx.one, cx.state);
        let (kept, popped) = writes.map_or((0, 0), |(written, popped)| (!written, popped));
        self.x87.exact = (self.x87.exact & kept | cx.made) & !popped;
        self.x87.exact_nan = (self.x87.exact_nan & kept | cx.made_nan) & self.x87.exact;
        if kept == -1 && popped == 0 && cx.made == 0 && cx.copied.is_none() {
            return;
        }
        // The same as the code runs, a copy carrying the mark its source has.
        let marks = self.x87.marks as u32;
        self.b.get(marks).i32(kept).op(op::AND);
        if let Some((from, to)) = cx.copied {
            self.b.get(marks).i32(from).op(op::SHR_U).i32(1).op(op::AND).i32(to).op(op::SHL)
                .op(op::OR);
        }
        if cx.made != 0 && cx.made_nan & cx.made != 0 {
            self.b.i32(0).i32(cx.made);
            self.push_fault(cx);
            self.b.op(op::SELECT).op(op::OR);
        } else if cx.made != 0 {
            self.b.i32(cx.made).op(op::OR);
        }
        self.b.i32(!popped).op(op::AND).set(marks);
    }

    /// The stack's check: a source empty or a push's register held raises the fault, noted in
    /// t1. With `fill`, each register it writes that is empty is made the indefinite.
    fn guard(&mut self, cx: &mut Form, fill: bool) {
        let top = cx.top();
        let read = cx.used.sources().iter()
            .fold(0, |all, &i| all | 1 << ((top + i as i32) & 7)) & !held(self.x87.stack);
        let into = 1 << ((top - 1) & 7);
        let overflow = cx.used.pushes && empty(self.x87.stack) & into == 0;
        if cx.used.pushes {
            // It says of a push whether it overflowed.
            self.clear_c1();
        }
        if read == 0 && !overflow {
            cx.clear = true;
            return;
        }
        self.x87.guards += 1;
        // A page an operand lies on faults before the stack does.
        if let Some(operand) = cx.one.ops.iter().find(|operand| operand.kind == MEM) {
            self.prepare(operand, PLAIN);
        }
        if (read | if overflow { into } else { 0 }) & self.x87.known.stale != 0 {
            self.x87_flush(true, 0, false);
        }
        if read != 0 {
            self.b.get(local::X87_EMPTY).i32(read).op(op::AND).i32(0).op(op::NE);
        } else {
            self.b.i32(0);
        }
        if overflow {
            self.b.get(local::X87_EMPTY).i32(into).op(op::AND).op(op::EQZ).op(op::OR);
        }
        self.b.set(local::T1).get(local::T1);
        self.open_guard(name::ANY);
        self.set_status(status::IE | status::SF);
        if self.cfg.precise {
            self.note_fault();
        }
        if overflow {
            self.b.get(local::X87_EMPTY).i32(into).op(op::AND).op(op::EQZ);
            if read != 0 {
                self.b.get(local::X87_EMPTY).i32(read).op(op::AND).op(op::EQZ).op(op::AND);
            }
            self.open_guard(name::ANY);
            self.set_status(status::C1);
            self.close();
        } else if !cx.used.pushes {
            self.b.get(local::X87_STATUS).i32(!status::C1).op(op::AND).set(local::X87_STATUS);
        }
        let known = held(self.x87.stack) | self.x87.known.held;
        let written = cx.used;
        let fresh = || written.writes().iter().map(move |&i| i as i32)
            .filter(move |i| known >> ((top + i) & 7) & 1 == 0);
        if fill {
            for i in fresh() {
                self.b.get(local::X87_EMPTY).i32(1 << ((top + i) & 7)).op(op::AND);
                self.open_if(name::ANY, EMPTY);
                self.indefinite();
                let register = self.st(cx, i);
                self.b.set(register);
                self.sync_mm(cx.state, (top + i) & 7);
                self.close();
            }
        }
        self.close();
        for i in fresh() {
            self.mark_register(cx, top + i, true);
        }
    }

    pub fn push_fault(&mut self, cx: &Form) {
        if cx.clear {
            self.b.i32(0);
        } else {
            self.b.get(local::T1);
        }
    }

    /// The double on the stack, or the indefinite where the guard fired.
    pub fn or_indefinite(&mut self, cx: &Form) {
        if !cx.clear {
            self.indefinite();
            self.b.get(local::T1).op(op::EQZ).op(op::SELECT);
        }
    }

    /// Rounds the double on the stack to 24 bits where precision control says single.
    fn by_precision(&mut self) {
        if self.cfg.wide {
            return;
        }
        if self.cfg.narrow {
            self.round_single();
            return;
        }
        let value = self.x87.scratch(2);
        self.b.set(value);
        self.b.get(local::X87_CONTROL).i32(0x300).op(op::AND).op(op::EQZ);
        self.open_if(name::ANY, EMPTY);
        self.b.get(value);
        self.round_single();
        self.b.set(value);
        self.close();
        self.b.get(value);
    }

    /// Veltkamp's split: x rounded is c - (c - x) with c = x * (2^29 + 1), and x where that is
    /// no number.
    fn round_single(&mut self) {
        if self.cfg.precise {
            self.round_single_precise();
            return;
        }
        use local::{D0, D1};
        self.b.tee(D0).f64(536870913.0).op(f64s::MUL).tee(D1);
        self.b.get(D1).get(D0).op(f64s::SUB).op(f64s::SUB).tee(D1);
        self.b.get(D0).get(D1).get(D1).op(f64s::EQ).op(op::SELECT);
    }

    /// The result of what no operation of wasm's made of its operands: where one is a NaN, what
    /// wasm's sum makes of them.
    fn own_nan(&mut self, a: u32, c: Option<u32>) {
        self.b.get(a).get(c.unwrap_or(a)).op(f64s::ADD);
        self.b.get(a).get(a).op(f64s::EQ);
        if let Some(c) = c {
            self.b.get(c).get(c).op(f64s::EQ).op(op::AND);
        }
        self.b.op(op::SELECT);
        self.host_nan(a, c);
    }

    /// A NaN the operation itself made given the processor's sign, where the host's is another.
    fn host_nan(&mut self, a: u32, c: Option<u32>) {
        if self.cfg.precise {
            self.host_nan_precise(a, c, None);
            return;
        }
        if !self.cfg.signs_nan {
            return;
        }
        let value = self.x87.scratch(2);
        self.b.set(value).get(value).get(value).op(f64s::NE);
        self.open_guard(name::ANY);
        self.b.i32(1).get(a).get(a).op(f64s::EQ).op(op::AND);
        if let Some(c) = c {
            self.b.get(c).get(c).op(f64s::EQ).op(op::AND);
        }
        self.open_guard(name::ANY);
        self.b.get(value).f64(-1.0).op(f64s::COPYSIGN).set(value);
        self.close();
        self.close();
        self.b.get(value);
    }
}

/// The transcendentals by their place in `Config::math`.
pub mod math {
    pub const SIN: usize = 0;
    pub const COS: usize = 1;
    pub const TAN: usize = 2;
    pub const ATAN2: usize = 3;
    pub const EXP2M1: usize = 4;
    pub const LOG2: usize = 5;
    pub const LOG1P: usize = 6;
    pub const COUNT: usize = 7;
}

/// The plan of a region's x87, where it has any.
pub fn plan_of(arena: &mut Arena, region: &Region, cfg: &Config, comes_back: bool)
    -> Option<Analysis>
{
    let mut facts = facts_of(region);
    facts.active &= !cfg.leaves[0];
    if cfg.leaves[1] && facts.mixed {
        facts.mixed = false;
        facts.exact = moves_quadwords(region);
    }
    facts.active.then(|| {
        // Of the blocks in the order they are written.
        let index = Index::over(arena, region.blocks);
        analyse(arena, region, &index, facts, cfg.entry_top as i32, cfg.checked, comes_back)
    })
}
