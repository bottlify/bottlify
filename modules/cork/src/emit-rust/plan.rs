/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! plan - which accesses one test answers for (the planner of `emit/memory.js`): the registers'
//! values followed symbolically through a tree of blocks, accesses by the same base grouped
//! into windows, and a loop's accesses into streams.

use crate::arena::{Arena, Vek, T};
use crate::decode::{Ins, Operand, DF, IMM, MEM, REG, REL, NONE, SEG};
use crate::edges::{Edges, RESET, WINDOW};
use crate::shape::{Kind, Region};
use crate::simd;
use crate::strings::pointers;
use crate::tables::*;
use crate::x87;
use crate::x87_stack::is_x87;

/// The registers of either width.
const REGS: usize = 16;

/// The registers' values: a symbol and a distance from it.
#[derive(Clone, Copy)]
pub struct Values {
    pub sym: [i32; REGS],
    pub delta: [i64; REGS],
    /// Another symbol, times a scale, that a long mode's loop adds, or -1.
    index: [i32; REGS],
    scale: [u8; REGS],
    next: i32,
    /// How many the width has.
    regs: usize,
}

/// The registers' values kept at a walk's forks, of the width's registers alone.
struct Kept {
    sym: T<i32>,
    delta: T<i64>,
}

impl Kept {
    fn put(&mut self, at: i32, values: &Values) {
        let n = values.regs;
        let from = at as usize * n;
        self.sym.items_mut()[from..from + n].copy_from_slice(&values.sym[..n]);
        self.delta.items_mut()[from..from + n].copy_from_slice(&values.delta[..n]);
    }

    fn back(&self, at: i32, values: &mut Values) {
        let n = values.regs;
        let from = at as usize * n;
        values.sym[..n].copy_from_slice(&self.sym.items()[from..from + n]);
        values.delta[..n].copy_from_slice(&self.delta.items()[from..from + n]);
    }
}

impl Values {
    pub fn new(regs: usize) -> Self {
        let mut out = Values { sym: [0; REGS], delta: [0; REGS], index: [-1; REGS], scale: [1; REGS],
            next: 0, regs };
        out.fresh();
        out
    }

    pub fn fresh(&mut self) {
        for r in 0..self.regs {
            self.bump(r as i8);
        }
    }

    fn bump(&mut self, r: i8) {
        self.sym[r as usize] = self.next;
        self.next += 1;
        self.delta[r as usize] = 0;
        self.index[r as usize] = -1;
    }

    fn copy(&mut self, r: i8, from: i8, by: i64) {
        self.sym[r as usize] = self.sym[from as usize];
        self.delta[r as usize] = self.delta[from as usize] + by;
        self.index[r as usize] = self.index[from as usize];
        self.scale[r as usize] = self.scale[from as usize];
    }

    /// Whether a register holds what it held at the start, moved by a known amount at most.
    fn fixed(&self, r: i32) -> bool {
        r < 0 || self.sym[r as usize] == r && self.index[r as usize] < 0
    }

    fn moved(&self, r: i32) -> i64 {
        if r < 0 { 0 } else { self.delta[r as usize] }
    }

    /// A register's value cut to 32 bits: the loop's test sees to it that nothing is lost.
    fn cut(&self, r: i8, cuts: &mut Vek<Range>) {
        let r = r as usize;
        let (base, index) = (self.sym[r], self.index[r]);
        if base >= self.regs as i32 || index >= self.regs as i32 {
            return;
        }
        let scale = if index < 0 { 1 } else { self.scale[r] as i64 };
        let at = self.delta[r];
        for i in 0..cuts.n {
            let range = &mut cuts[i];
            if range.base == base && range.index == index && range.scale == scale {
                range.low = range.low.min(at);
                range.high = range.high.max(at);
                return;
            }
        }
        cuts.push(Range { base, index, scale, low: at, high: at, stride: 0, ends: false });
    }

    /// A doubleword written in long mode, or an address taken, as a loop's turn may follow it: whether
    /// it was one of those.
    fn write_cut(&mut self, one: &Ins, cuts: &mut Vek<Range>) -> bool {
        let (dst, src) = (&one.ops[0], &one.ops[1]);
        if dst.kind != REG || dst.size != 4 && !(dst.size == 8 && one.op == LEA) {
            return false;
        }
        let r = dst.reg;
        match one.op {
            INC | DEC | ADD | SUB if matches!(one.op, INC | DEC) || src.kind == IMM => {
                self.cut(r, cuts);
                self.delta[r as usize] += match one.op {
                    INC => 1,
                    DEC => -1,
                    ADD => src.value as i64,
                    _ => -(src.value as i64),
                };
                self.cut(r, cuts);
            }
            MOV if src.kind == REG && src.size == 4 => {
                self.cut(src.reg, cuts);
                self.copy(r, src.reg, 0);
            }
            LEA if src.long() && !src.rip() => {
                let (base, index) = (src.base, src.index);
                if base >= 0 && index < 0 || base < 0 && index >= 0 && src.scale == 1 {
                    self.copy(r, base.max(index), src.disp());
                } else if base >= 0 && index >= 0 && self.index[base as usize] < 0
                    && self.index[index as usize] < 0 {
                    let (from, by) = (base as usize, index as usize);
                    let at = self.delta[from] + self.delta[by] * src.scale as i64 + src.disp();
                    let (first, second) = (self.sym[from], self.sym[by]);
                    let r = r as usize;
                    (self.sym[r], self.delta[r]) = (first, at);
                    (self.index[r], self.scale[r]) = (second, src.scale as u8);
                } else {
                    self.bump(r);
                    return true;
                }
                if dst.size == 4 {
                    self.cut(r, cuts);
                }
            }
            _ => return false,
        }
        true
    }

    /// What an instruction does to them.
    pub fn effect(&mut self, one: &Ins) {
        self.effect_of(one, false);
    }

    /// The same; `forward` where the direction flag is known clear.
    fn effect_of(&mut self, one: &Ins, forward: bool) {
        if STRINGS.contains(&one.op) && !one.near {
            for &(pointer, _) in pointers(one.op) {
                if forward && !one.repeats() {
                    self.delta[pointer as usize] += one.size as i64;
                } else {
                    self.bump(pointer);
                }
            }
            if one.repeats() {
                self.bump(1);
            }
            if one.op == LODS {
                self.bump(0);
            }
            return;
        }
        let (dst, src) = (&one.ops[0], &one.ops[1]);
        // A register's width and the stack's slot: a write of another moves none by a known amount.
        let word = self.regs as u8 / 2;
        let slot = word as i64;
        let whole = one.n > 0 && dst.is_reg(word);
        match one.op {
            PUSH if dst.kind != SEG && (one.size == word || one.size == 2) => {
                self.delta[4] -= one.size as i64;
                return;
            }
            POP if whole => {
                self.delta[4] += slot;
                self.bump(dst.reg);
                return;
            }
            PUSHF if !one.narrow => {
                self.delta[4] -= slot;
                return;
            }
            POPF if !one.narrow => {
                self.delta[4] += slot;
                return;
            }
            CALL if !one.narrow => {
                self.delta[4] -= slot;
                return;
            }
            RET if !one.narrow => {
                self.delta[4] += slot + if dst.kind == IMM { dst.value as i64 } else { 0 };
                return;
            }
            ADD | SUB if whole && src.kind == IMM => {
                let by = src.value as i64;
                self.delta[dst.reg as usize] += if one.op == ADD { by } else { -by };
                return;
            }
            INC | DEC if whole => {
                self.delta[dst.reg as usize] += if one.op == INC { 1 } else { -1 };
                return;
            }
            MOV if whole && src.is_reg(word) => {
                self.copy(dst.reg, src.reg, 0);
                return;
            }
            LEA if whole => {
                if src.base >= 0 && src.index < 0 && src.reaches_whole(word) {
                    self.copy(dst.reg, src.base, src.disp());
                } else {
                    self.bump(dst.reg);
                }
                return;
            }
            POP if dst.kind == REG && dst.size != word || matches!(dst.kind, MEM | SEG) => {
                (0..self.regs as i8).for_each(|r| self.bump(r));
                return;
            }
            LEAVE if !one.narrow => {
                self.copy(4, 5, slot);
                self.bump(5);
                return;
            }
            XCHG if whole && src.is_reg(word) => {
                let (a, b) = (dst.reg as usize, src.reg as usize);
                (self.sym[a], self.sym[b]) = (self.sym[b], self.sym[a]);
                (self.delta[a], self.delta[b]) = (self.delta[b], self.delta[a]);
                (self.index[a], self.index[b]) = (self.index[b], self.index[a]);
                (self.scale[a], self.scale[b]) = (self.scale[b], self.scale[a]);
                return;
            }
            CDQ | CWDE => {
                self.bump(if one.op == CDQ { 2 } else { 0 });
                return;
            }
            IMUL if one.n > 1 => {}
            IMUL | MUL | DIV | IDIV | RDTSC => {
                self.bump(0);
                self.bump(2);
                return;
            }
            // The answer goes to ecx, no operand of theirs.
            PCMPESTRI | PCMPISTRI => {
                self.bump(1);
                return;
            }
            CLD | STD | CLC | STC | CMC | SAHF | JECXZ => return,
            CRT => {
                let routine = &ROUTINES[one.routine().kind as usize];
                (0..self.regs as i8).filter(|r| routine.writes >> r & 1 != 0).for_each(|r| self.bump(r));
                self.delta[4] += routine.pops as i64;
                return;
            }
            LOOP | LOOPE | LOOPNE if one.near => {
                self.bump(1);
                return;
            }
            LOOP | LOOPE | LOOPNE => {
                self.delta[1] -= 1;
                return;
            }
            _ if !writes_first_alone(one) => {
                (0..self.regs as i8).for_each(|r| self.bump(r));
                return;
            }
            _ => {}
        }
        if dst.kind == REG && !matches!(one.op, CMP | TEST | NOP | BT) {
            self.bump(dst.reg);
        }
    }
}

/// Whether an instruction is known to write no register but its first operand. One not named
/// here may have done anything: a new one costs a test a turn, where the other way about it
/// would leave a loop's accesses untested.
fn writes_first_alone(one: &Ins) -> bool {
    matches!(one.op, ADD | OR | ADC | SBB | AND | SUB | XOR | CMP | TEST | MOV | MOVZX | MOVSX
        | MOVSXD | INC | DEC | NOT | NEG | SHL | SHR | SAR | IMUL | NOP | JMP | JCC | SETCC
        | CMOVCC | ROL | ROR | RCL | RCR | SHLD | SHRD | BSF | BSR | BT | BSWAP)
        || X87.contains(&one.op)
        || (SIMD.contains(&one.op) || MMX.contains(&one.op)) && simd::is_followed(one)
}

/// Whether an instruction is known to leave a register, not the stack's, as it was: of few
/// operations, and the same in both emitters (`leavesAlone` in `register-values.js`).
pub fn leaves_alone(one: &Ins, r: i8) -> bool {
    let dst = &one.ops[0];
    match one.op {
        PUSH | CMP | TEST | NOP | BT => true,
        IMUL if one.n < 2 => false,
        ADD | SUB | ADC | SBB | AND | OR | XOR | INC | DEC | NOT | NEG | SHL | SHR | SAR | ROL
            | ROR | RCL | RCR | SHLD | SHRD | MOV | MOVZX | MOVSX | MOVSXD | LEA | BSF | BSR
            | BSWAP | IMUL | SETCC | CMOVCC => one.n == 0 || dst.kind != REG || dst.reg != r,
        _ => false,
    }
}

/// The registers a block leaves otherwise than it found them.
pub fn registers_changed(code: &[Ins], regs: usize) -> u32 {
    let mut values = Values::new(regs);
    code.iter().for_each(|one| values.effect(one));
    (0..regs).filter(|&r| values.sym[r] != r as i32 || values.delta[r] != 0)
        .fold(0, |mask, r| mask | 1 << r)
}

// An access's descriptor: where its address is, whether it stores, whether a push follows it.
const STACK: u8 = 1;
/// The frame `leave` lets go of.
const SAVED: u8 = 2;
const OPERAND: u8 = 3;
const STORE: u8 = 64;
const PUSH_AFTER: u8 = 128;

fn access_count(descriptor: u8) -> usize {
    if descriptor == 0 { 0 } else { 1 + (descriptor >> 7) as usize }
}

/// `word`: a register's bytes, a push's and a pop's.
fn access_of(one: &Ins, word: u8) -> u8 {
    let (op, dst) = (one.op, &one.ops[0]);
    match op {
        CALL | RET if one.narrow => return 0,
        CALL if dst.kind == REL || dst.kind == REG => return STACK | STORE,
        RET => return STACK,
        LEAVE => return if one.narrow { 0 } else { SAVED },
        PUSH if one.size == word && (dst.kind == IMM || dst.is_reg(word)) => return STACK | STORE,
        POP if dst.is_reg(word) => return STACK,
        _ => {}
    }
    let Some(at) = one.ops[..one.n as usize].iter().position(|operand| operand.kind == MEM) else {
        return 0;
    };
    if one.repeats() || one.lock || one.ops[at].segmented() || one.ops[at].shortened(word)
        || one.ops[..one.n as usize].iter().any(|operand| operand.kind == SEG) {
        return 0;
    }
    let source = OPERAND + at as u8;
    if SIMD.contains(&op) || MMX.contains(&op) {
        return simd::access_of(one, at).map_or(0, |store| if store { source | STORE } else { source });
    }
    if X87.contains(&op) {
        return x87::access_of(op).map_or(0, |store| if store { source | STORE } else { source });
    }
    if at == 0 {
        return match op {
            SHL | SHR | SAR if one.shift_count() == 0 => 0,
            MOV | SETCC | ADD | SUB | ADC | SBB | AND | OR | XOR | INC | DEC | NOT | NEG | SHL
                | SHR | SAR | ROL | ROR | RCL | RCR | SHLD | SHRD => source | STORE,
            CMP | TEST => source,
            _ => 0,
        };
    }
    let reads = matches!(op, MOV | MOVZX | MOVSX | MOVSXD | ADD | SUB | ADC | SBB | AND | OR | XOR | CMP
        | TEST | IMUL | BSF | BSR | CMOVCC);
    if at == 1 && reads { source } else { 0 }
}

/// Whether an instruction's accesses only read.
pub fn reads_only(one: &Ins) -> bool {
    let descriptor = access_of(one, 4);
    descriptor != 0 && descriptor & STORE == 0
        || matches!(one.op, JMP | CALL | PUSH) && one.ops[0].kind == MEM
}

fn group_accesses_of(one: &Ins, word: u8) -> u8 {
    if !one.memory && !matches!(one.op, PUSH | POP | CALL | RET | LEAVE) {
        return 0;
    }
    if matches!(one.op, PUSH | CALL | JMP) && one.ops[0].kind == MEM && one.ops[0].size == word
        && !one.narrow && !one.ops[0].segmented() && !one.ops[0].shortened(word) {
        return if one.op == JMP { OPERAND } else { OPERAND | PUSH_AFTER };
    }
    access_of(one, word)
}

/// The operand an access is by, or none for the stack's own.
fn operand_of(one: &Ins, descriptor: u8, word: u8, k: usize) -> Option<Operand> {
    let source = descriptor & (STORE - 1);
    if k > 0 || source == STACK {
        None
    } else if source == SAVED {
        Some(Operand { kind: MEM, size: word, base: 5, ..NONE })
    } else {
        Some(one.ops[(source - OPERAND) as usize])
    }
}

struct Where {
    base: i8,
    index: i8,
    scale: i64,
    store: bool,
    size: i64,
    disp: i64,
}

/// `code`: where the 4 GiB block its code lies in begins.
fn place_of(one: &Ins, descriptor: u8, word: u8, k: usize, code: i64) -> Where {
    let store = k > 0 || descriptor & STORE != 0;
    match operand_of(one, descriptor, word, k) {
        None => Where { base: 4, index: -1, scale: 1, store, size: word as i64,
            disp: if store { -(word as i64) } else { 0 } },
        Some(operand) => {
            // Past 2^53, where no access is let through, as the JavaScript's numbers round both ends.
            let rounded = |at: i64| at as f64 as i64;
            let disp = rounded(operand.disp() + if operand.rip() { code } else { 0 });
            Where {
                base: operand.base,
                index: operand.index,
                scale: if operand.index < 0 { 1 } else { operand.scale as i64 },
                store,
                size: rounded(disp + operand.size as i64) - disp,
                disp,
            }
        }
    }
}

/// Every instruction's access, by the block it is in.
#[derive(Clone, Copy)]
pub struct Sources {
    pub start_of: T<i32>,
    pub descriptors: T<u8>,
    pub longest: usize,
}

impl Sources {
    pub const fn none() -> Self {
        Sources { start_of: T::none(), descriptors: T::none(), longest: 0 }
    }

    /// A block's descriptors.
    pub fn part(&self, block: usize) -> T<u8> {
        let from = self.start_of[block] as usize;
        self.descriptors.part(from, self.start_of[block + 1] as usize - from)
    }
}

pub fn describe_accesses(arena: &mut Arena, region: &Region, word: u8) -> Sources {
    let count = region.blocks.len();
    let mut out = Sources { start_of: arena.table(count + 1, 0), ..Sources::none() };
    for s in 0..count {
        let length = region.blocks[s].count;
        out.start_of[s + 1] = out.start_of[s] + length as i32;
        out.longest = out.longest.max(length as usize);
    }
    out.descriptors = arena.room(out.start_of[count] as usize);
    let mut n = 0;
    for block in region.blocks.items() {
        for one in region.code(block) {
            out.descriptors[n] = group_accesses_of(one, word);
            n += 1;
        }
    }
    out
}

// An instruction's slot: how many tests begin at it, whether it stores, whether its read was
// left to the frame's own test, whether the window's delta serves it, its size, its window.
const CHECKS: u32 = 3;
const WRITE: u32 = 4;
const LOOSE: u32 = 8;
const DELTA: u32 = 16;
const SIZE: u32 = 5;
const GROUP: u32 = 12;
const DROPPED: u32 = 1;
const STORED: u32 = 2;
const FIRST: u32 = 4;
const JOIN: u32 = 3;
const MEMBER: u32 = 0xffff;
const CHILD: u32 = 16;
/// A window nothing stores through.
pub const READS_ONLY: i32 = 1 << 14;

/// A window: its registers and scale, its width, the window it came of, the next of its list,
/// its stores' span, a local, its low end and how far its registers had moved.
#[derive(Clone, Copy)]
pub struct Row {
    pub form: i32,
    pub width: i32,
    pub origin: i32,
    pub next: i32,
    pub span: i32,
    pub local: i32,
    pub low: i64,
    pub moved: [i64; 2],
}

impl Row {
    /// Its low end by the registers as they are where it is tested.
    pub fn start(&self) -> i64 {
        self.low - self.moved[0] - self.moved[1] * (self.form >> 10 & 15) as i64
    }
}

/// Bytes stored to, or (`child`) another window's spans moved by `low`.
#[derive(Clone, Copy)]
pub struct Span {
    pub low: i64,
    pub high: i64,
    pub next: i32,
}

/// Rows taken a chunk at a time, so that a small plan takes little.
#[derive(Clone, Copy)]
struct Rows<E> {
    chunks: Vek<T<E>>,
}

impl<E: Copy> Rows<E> {
    fn at(&self, id: i32) -> &E {
        // The chunk outlives the copy of its table: it lies in the arena.
        let chunk: &T<E> = &self.chunks.t.items()[id as usize >> 5];
        &chunk.items()[id as usize & 31]
    }

    fn at_mut(&mut self, id: i32) -> &mut E {
        &mut self.chunks.t.items_mut()[id as usize >> 5].items_mut()[id as usize & 31]
    }

    fn put(&mut self, arena: &mut Arena, id: i32, row: E) {
        if id as usize >> 5 == self.chunks.n {
            self.chunks.push(arena.room(32));
        }
        *self.at_mut(id) = row;
    }
}

/// The windows' ids fit the 13 bits a slot gives one: `PLAN_WORDS` ends a plan before them.
const WINDOWS: usize = 1 << 13;

/// The words a plan's rows may come to in the JavaScript's tables, past which a region goes
/// without one (`PLAN_WORDS` of `memory.js`), and those of each kind of row.
const PLAN_WORDS: usize = 65536;
const WINDOW_WORDS: usize = 12;
const SPAN_WORDS: usize = 6;
const ALIAS_WORDS: usize = 8;
const GROUP_WORDS: usize = 14;

#[derive(Clone, Copy)]
pub struct WindowPlan {
    pub slots: T<u32>,
    start_of: T<i32>,
    /// By block: its first entry test's window, and the block its windows are tested in.
    pub entry: T<i32>,
    pub inherit: T<i32>,
    skip: T<i32>,
    skips: T<i32>,
    count: i32,
    rows: Rows<Row>,
    spans: Rows<Span>,
    span_count: i32,
    /// Of the block being emitted.
    start: usize,
    pub slot: u32,
    /// What is left of `PLAN_WORDS`, and whether it did not do.
    words_left: usize,
    past: bool,
}

impl WindowPlan {
    fn new(arena: &mut Arena, start_of: T<i32>) -> Self {
        let count = start_of.len() - 1;
        WindowPlan {
            slots: arena.table(start_of[count] as usize, 0),
            start_of,
            entry: arena.table(count, 0),
            inherit: arena.table(count, -1),
            skip: arena.table(count, 0),
            skips: T::none(),
            count: 0,
            rows: Rows { chunks: arena.list(WINDOWS / 32 + 1) },
            spans: Rows { chunks: arena.list(WINDOWS / 8) },
            span_count: 0,
            start: 0,
            slot: 0,
            words_left: PLAN_WORDS,
            past: false,
        }
    }

    pub fn begin(&mut self, block: usize) {
        self.start = if self.start_of.len() == 2 { 0 } else { self.start_of[block] as usize };
    }

    pub fn has_checks(&self, i: usize) -> bool {
        self.slots[self.start + i] & CHECKS != 0
    }

    pub fn select(&mut self, i: usize) {
        self.slot = self.slots[self.start + i];
    }

    pub fn reset_locals(&mut self) {
        for id in 1..=self.count {
            self.rows.at_mut(id).local = 0;
        }
    }

    /// A window by the stack pointer alone.
    pub fn loose_stack(&self, id: i32) -> bool {
        let form = |id: i32| self.row(id).form & 1023;
        form(id) == 5 && form(self.row(id).origin) == 5
    }

    pub fn row(&self, id: i32) -> &Row {
        self.rows.at(id)
    }

    pub fn row_mut(&mut self, id: i32) -> &mut Row {
        self.rows.at_mut(id)
    }

    pub fn span(&self, id: i32) -> &Span {
        self.spans.at(id)
    }

    /// The first window tested where the selected instruction's block, or that instruction,
    /// begins.
    pub fn first_check(&self) -> i32 {
        if self.slot & CHECKS == 0 { 0 } else { (self.slot >> GROUP) as i32 }
    }

    fn charge(&mut self, words: usize) {
        self.past |= words > self.words_left;
        self.words_left = self.words_left.saturating_sub(words);
    }

    fn add(&mut self, arena: &mut Arena, base: i32, index: i32, scale: i32, origin: i32,
        low: i64, moved: [i64; 2]) -> i32
    {
        self.charge(WINDOW_WORDS);
        self.count += 1;
        let id = self.count;
        let reads = if origin != 0 { self.row(origin).form & READS_ONLY } else { 0 };
        self.rows.put(arena, id, Row {
            form: (base + 1) | (index + 1) << 5 | scale << 10 | reads,
            width: 0, origin: if origin != 0 { origin } else { id }, next: 0, span: 0, local: 0,
            low, moved,
        });
        id
    }

    fn include(&mut self, arena: &mut Arena, id: i32, off: i64, size: i64, store: bool) {
        let row = self.rows.at_mut(id);
        let high = (row.low + row.width as i64).max(off + size);
        row.low = row.low.min(off);
        row.width = (high - row.low) as i32;
        if store {
            self.add_store(arena, id, off, size, 0);
        }
    }

    fn add_store(&mut self, arena: &mut Arena, id: i32, off: i64, size: i64, mut child: i32) {
        let head = self.row(id).span;
        let (mut low, mut high) = (off, off + size);
        if child > 0 {
            let from = *self.span(child);
            if from.next == 0 {
                high = low + from.high;
                low += from.low;
                child = 0;
            }
        }
        if child == 0 && head > 0 {
            let row = self.spans.at_mut(head);
            if low <= row.high && high >= row.low {
                row.low = row.low.min(low);
                row.high = row.high.max(high);
                return;
            }
        }
        self.charge(SPAN_WORDS);
        self.span_count += 1;
        let span = self.span_count;
        self.spans.put(arena, span,
            Span { low, high: if child != 0 { child as i64 } else { high }, next: head });
        self.row_mut(id).span = if child != 0 { -span } else { span };
    }

    /// Marks the bytes a window's stores reach.
    pub fn cover(&self, bits: &mut [u32; 4096 / 32], mut head: i32, shift: i64) {
        crate::deeper();
        while head != 0 {
            let span = *self.span(head.abs());
            let low = shift + span.low;
            if head < 0 {
                self.cover(bits, span.high as i32, low);
            } else {
                for i in low..shift + span.high {
                    bits[i as usize >> 5] |= 1 << (i & 31);
                }
            }
            head = span.next;
        }
    }

    /// Whether the way from `p` to `t` comes with `t`'s windows tested.
    pub fn takes(&self, t: usize, p: i32) -> bool {
        let mut at = self.skip[t];
        while at != 0 {
            if self.skips[at] == p {
                return true;
            }
            at = self.skips[at + 1];
        }
        false
    }

    /// The registers a block's entry tests are by.
    pub fn registers(&self, t: usize) -> u32 {
        let mut mask = 0;
        let mut id = self.entry[t];
        while id != 0 {
            let row = self.row(id);
            let (base, index) = ((row.form & 31) - 1, (row.form >> 5 & 31) - 1);
            if base >= 0 {
                mask |= 1 << base;
            }
            if index >= 0 {
                mask |= 1 << index;
            }
            id = row.next;
        }
        mask
    }
}

/// The plan an instruction's access goes by.
#[derive(Clone, Copy)]
pub struct Selected(pub u32);

impl Selected {
    pub fn size(self) -> u32 {
        self.0 >> SIZE & 127
    }

    pub fn loose(self) -> bool {
        self.0 & LOOSE != 0
    }

    pub fn delta(self) -> bool {
        self.0 & DELTA != 0
    }

    pub fn group(self) -> i32 {
        (self.0 >> GROUP) as i32
    }
}

/// What the plan is made with besides the blocks.
pub struct Asked<'a> {
    /// The width's registers.
    pub regs: usize,
    /// Where the 4 GiB block of the code begins.
    pub code: i64,
    pub sources: Sources,
    /// None for a block planned alone.
    pub edges: Option<&'a Edges>,
    /// The blocks whose windows start anew: the loops' heads.
    pub heads: T<i32>,
    /// A read's pages are tested as a store's are.
    pub check_reads: bool,
    /// No access is tested with another.
    pub alone: bool,
}

/// A group of accesses open in the walk: the symbols its address is of, the block it began in,
/// the group its bucket held before, its form, its window once it has one, the slots waiting for
/// one, its length (below 0 where nothing stores), its start and its registers' distances.
#[derive(Clone, Copy)]
struct Open {
    base: i32,
    index: i32,
    block: i32,
    previous: i32,
    scale: i32,
    form: i32,
    kept: i32,
    at: i32,
    length: i64,
    start: i64,
    moved: [i64; 2],
}

const NO_GROUP: Open = Open { base: 0, index: 0, block: 0, previous: 0, scale: 0, form: 0,
    kept: 0, at: 0, length: 0, start: 0, moved: [0; 2] };

/// Two symbols one value has since a fork: the new, the old, the distance, the depth.
#[derive(Clone, Copy)]
struct Alias {
    own: i32,
    of: i32,
    by: i64,
    depth: i32,
}

struct Planner<'a> {
    arena: &'a mut Arena,
    region: Region,
    descriptors: T<u8>,
    /// Reads of the region are left to their frames' tests: only a store has its pages tested. A
    /// block planned alone tests them all.
    masked: bool,
    /// Where the 4 GiB block of its code begins.
    code: i64,
    plan: WindowPlan,
    values: Values,
    child: T<i32>,
    sibling: T<i32>,
    depth: T<i32>,
    first: T<i32>,
    least: T<i32>,
    save: T<i32>,
    forks: i32,
    /// The registers' values as a fork or a block a way comes from left them.
    kept: Kept,
    /// The ways into each block, below 0 where the block's windows may be tested before.
    into: Option<(T<i32>, T<i32>)>,
    /// The slots of the pushes after an access.
    extra: T<u32>,
    buckets: T<i32>,
    groups: Vek<Open>,
    aliases: Vek<Alias>,
    tail: i32,
    initial: i32,
    /// The block the entry tests are being found for.
    s: usize,
}

impl Planner<'_> {
    fn word(&self) -> u8 {
        self.values.regs as u8 / 2
    }

    fn bucket(&self, base: i32, index: i32, scale: i32) -> usize {
        base.wrapping_mul(31).wrapping_add(index.wrapping_mul(7)).wrapping_add(scale) as usize
            & (self.buckets.len() - 1)
    }

    fn find(&self, base: i32, index: i32, scale: i32) -> i32 {
        let mut g = self.buckets[self.bucket(base, index, scale)];
        while g != 0 {
            let group = &self.groups[g];
            if group.base == base && group.index == index && group.scale == scale {
                return g;
            }
            g = group.previous;
        }
        0
    }

    /// Two registers of one value go apart at a fork, each under a symbol of its own.
    fn split(&mut self, t: usize) {
        for r in 1..self.values.regs {
            if (0..r).any(|q| self.values.sym[q] == self.values.sym[r]) {
                self.plan.charge(ALIAS_WORDS);
                let own = self.values.next;
                self.values.next += 1;
                self.aliases.push(Alias { own, of: self.values.sym[r], by: self.values.delta[r],
                    depth: self.depth[t] });
                self.values.sym[r] = own;
                self.values.delta[r] = 0;
            }
        }
    }

    /// Gives the slots waiting for a group's window that window, or none.
    fn bind(&mut self, g: i32, id: i32) {
        let group = self.groups[g];
        let mut at = group.at;
        while at != 0 {
            let next = if at < 0 { 0 } else { self.plan.slots[at - 1] as i32 };
            let slot = if id != 0 {
                (id as u32) << JOIN | if next != 0 { 0 } else { FIRST }
                    | if group.length > 0 { STORED } else { 0 }
            } else {
                0
            };
            if at < 0 {
                self.extra[!at] = slot;
            } else {
                self.plan.slots[at - 1] = slot;
            }
            at = next;
        }
    }

    fn pop(&mut self) {
        let g = self.groups.n as i32 - 1;
        let group = self.groups[g];
        if group.kept == 0 {
            self.bind(g, 0);
        }
        let bucket = self.bucket(group.base, group.index, group.scale);
        self.buckets[bucket] = group.previous;
        self.groups.n -= 1;
    }

    fn walk(&mut self, t: usize, fork: i32) {
        crate::deeper();
        let mark = self.groups.n;
        let old = self.aliases.n;
        if self.plan.inherit[t] >= 0 {
            self.split(t);
        }
        let mut a = self.first[t];
        let block = self.region.blocks[t];
        for i in 0..block.count {
            if self.plan.past {
                return;
            }
            let one = self.region.ins[block.first + i];
            let n = self.plan.start_of[t] + i as i32;
            let descriptor = self.descriptors[n];
            for k in 0..access_count(descriptor) {
                let at = if k > 0 { a += 1; !(a - 1) } else { n };
                self.group(t, &place_of(&one, descriptor, self.word(), k, self.code), at);
            }
            self.values.effect(&one);
            while self.groups.n > mark {
                let group = &self.groups[self.groups.n - 1];
                let sym = &self.values.sym;
                if (group.base < 0 || sym.contains(&group.base))
                    && (group.index < 0 || sym.contains(&group.index)) {
                    break;
                }
                self.pop();
            }
        }
        if self.save[t] >= 0 {
            self.kept.put(self.forks + self.save[t], &self.values);
        }
        self.each_child(t, fork, |planner, c, fork| planner.walk(c, fork), |_, _| true);
        self.aliases.n = old;
        while self.groups.n > mark {
            self.pop();
        }
    }

    /// Goes to a block's children, the registers' values as the block left them for each.
    fn each_child(&mut self, t: usize, fork: i32, go: fn(&mut Self, usize, i32),
        wanted: fn(&Self, usize) -> bool)
    {
        let mut c = self.child[t];
        while c >= 0 {
            let branch = self.sibling[c] >= 0;
            if wanted(self, c as usize) {
                if branch {
                    self.kept.put(fork, &self.values);
                }
                go(self, c as usize, fork + branch as i32);
                if branch {
                    // Symbols are numbered on: only the values go back.
                    self.kept.back(fork, &mut self.values);
                }
            }
            c = self.sibling[c];
        }
    }

    /// Puts one access with the group its address is of, or in a new one.
    fn group(&mut self, t: usize, w: &Where, at: i32) {
        let values = &self.values;
        let (base, index) = (w.base as i32, w.index as i32);
        let b = if base < 0 { -1 } else { values.sym[base as usize] };
        let j = if index < 0 { -1 } else { values.sym[index as usize] };
        let db = if base < 0 { 0 } else { values.delta[base as usize] };
        let di = if index < 0 { 0 } else { values.delta[index as usize] };
        let own = w.disp + db + di * w.scale;
        let scale = w.scale as i32;
        let mut off = own;
        let mut g = self.find(b, j, scale);
        let mut by = off;
        let mut alias = b;
        for m in (0..self.aliases.n).rev() {
            if g != 0 {
                break;
            }
            let held = self.aliases[m];
            if held.own == alias {
                alias = held.of;
                by += held.by;
                let older = self.find(alias, j, scale);
                if older != 0 && self.depth[self.groups[older].block] < held.depth {
                    g = older;
                    off = by;
                }
            }
        }
        let mut id = if g != 0 { self.groups[g].kept } else { 0 };
        let mut reuse = 0;
        if g != 0 {
            let group = self.groups[g];
            let low = if id != 0 { self.plan.row(id).low } else { group.start };
            let width = if id != 0 { self.plan.row(id).width as i64 } else { group.length.abs() };
            if (low + width).max(off + w.size) - low.min(off) > 4096 {
                if group.block == t as i32 && group.base == b {
                    reuse = g;
                    if id == 0 {
                        self.bind(g, 0);
                    }
                }
                g = 0;
                id = 0;
            }
        }
        let fresh = g == 0;
        if fresh {
            off = own;
            let bucket = self.bucket(b, j, scale);
            let previous = if reuse != 0 { self.groups[reuse].previous } else { self.buckets[bucket] };
            let group = Open { base: b, index: j, block: t as i32, previous, scale,
                form: (base + 1) | (index + 1) << 5, kept: 0, at: 0,
                length: if w.store { w.size } else { -w.size }, start: off, moved: [db, di] };
            if reuse != 0 {
                g = reuse;
                self.groups[g] = group;
            } else {
                self.plan.charge(GROUP_WORDS);
                g = self.groups.push(group) as i32;
                self.buckets[bucket] = g;
            }
        }
        // A frame's delta is held for a fixed address below 4 GiB alone.
        let fixed = b < 0 && j < 0 && (self.word() == 4 || (0..1 << 32).contains(&off))
            && off & 0xffff <= 0x10000 - w.size;
        let wanted = if self.masked { w.store || !fresh && !fixed } else { !fresh };
        if id == 0 && wanted {
            let group = self.groups[g];
            id = self.plan.add(self.arena, (group.form & 31) - 1, (group.form >> 5 & 31) - 1,
                scale, 0, group.start, group.moved);
            self.groups[g].kept = id;
            let row = self.plan.row_mut(id);
            row.origin = group.base;
            row.next = group.block;
            if !fresh {
                self.bind(g, id);
                self.plan.include(self.arena, id, group.start, group.length.abs(),
                    group.length > 0);
            }
        } else if id == 0 {
            let held = &mut self.groups[g];
            if !fresh {
                let low = held.start;
                held.start = low.min(off);
                held.length = held.start - (low - held.length).max(off + w.size);
                if at >= 0 {
                    self.plan.slots[at] = held.at as u32;
                }
            }
            held.at = if at < 0 { at } else { at + 1 };
        }
        if id != 0 {
            self.plan.include(self.arena, id, off, w.size, w.store);
            let slot = (id as u32) << JOIN | if fresh { FIRST } else { 0 }
                | if w.store { STORED } else { 0 };
            if at < 0 {
                self.extra[!at] = slot;
            } else {
                self.plan.slots[at] = slot;
            }
        }
    }

    /// A way into `s` past the block its windows are tested in keeps them tested only where an
    /// access before it had them.
    fn check_ways(&mut self, from: i32, by: i32, off: i64, size: i64, n: i32, second: i32) {
        let Some((first, mut ways)) = self.into else {
            return;
        };
        for w in first[self.s]..first[self.s + 1] {
            if ways[w] >= 0 {
                continue;
            }
            let p = !ways[w];
            let mut inside = false;
            let accesses = if from >= 0 && by < 0 { access_count(self.descriptors[n]) } else { 0 };
            for k in 0..accesses {
                let kept = (self.forks + self.save[p]) as usize * self.values.regs + from as usize;
                let g = ((if k > 0 { self.extra[second] } else { self.plan.slots[n] }) & MEMBER)
                    >> JOIN;
                if g == 0 || inside {
                    continue;
                }
                let row = self.plan.row(g as i32);
                let at = self.kept.delta[kept] + off;
                inside = row.form & 992 == 0 && row.origin == self.kept.sym[kept]
                    && self.depth[row.next] <= self.depth[p] && at >= row.low
                    && at + size <= row.low + row.width as i64;
            }
            if !inside {
                ways[w] = 0;
            }
        }
    }

    /// Lists the windows from before `s` that `s` and the blocks under it use, by the registers
    /// as `s` is entered.
    fn visit(&mut self, t: usize, fork: i32) {
        crate::deeper();
        let block = self.region.blocks[t];
        let mut a = self.first[t];
        for i in 0..block.count {
            let one = self.region.ins[block.first + i];
            let n = self.plan.start_of[t] + i as i32;
            let descriptor = self.descriptors[n];
            if self.plan.past {
                return;
            }
            let begin = a;
            for k in 0..access_count(descriptor) {
                let joined = if k > 0 { a += 1; self.extra[a - 1] } else { self.plan.slots[n] };
                let g = ((joined & MEMBER) >> JOIN) as i32;
                if g == 0 || self.depth[self.plan.row(g).next] >= self.depth[self.s] {
                    continue;
                }
                let w = place_of(&one, descriptor, self.word(), k, self.code);
                let from = if w.base < 0 { -1 }
                    else { self.values.sym[w.base as usize] - self.initial };
                let by = if w.index < 0 { -1 }
                    else { self.values.sym[w.index as usize] - self.initial };
                if from >= self.values.regs as i32 || by >= self.values.regs as i32 {
                    self.plan.slots[n] |= DROPPED;
                    continue;
                }
                let off = w.disp + if w.base < 0 { 0 } else { self.values.delta[w.base as usize] }
                    + if w.index < 0 { 0 } else { self.values.delta[w.index as usize] * w.scale };
                self.check_ways(from, by, off, w.size, n, begin);
                let id = self.entry_window(g, from, by, w.scale as i32, off);
                self.plan.include(self.arena, id, off, w.size, false);
                if w.store {
                    self.store_through(id, joined, off, w.size);
                    let link = joined & MEMBER | (id as u32) << CHILD;
                    if k > 0 {
                        self.extra[a - 1] = link;
                    } else {
                        self.plan.slots[n] = link;
                    }
                }
            }
            self.values.effect(&one);
        }
        self.each_child(t, fork, |planner, c, fork| planner.visit(c, fork),
            |planner, c| planner.least[c] < planner.depth[planner.s]);
    }

    /// The entry test of `s` a window is reached by with these registers.
    fn entry_window(&mut self, g: i32, from: i32, by: i32, scale: i32, off: i64) -> i32 {
        let pair = (from + 1) | (by + 1) << 5;
        let mut id = self.plan.row(g).local;
        let mut last = 0;
        while id != 0 && self.plan.row(id).origin == g && self.plan.row(id).form & 1023 != pair {
            last = id;
            id = self.plan.row(id).next;
        }
        if id != 0 && self.plan.row(id).origin == g {
            return id;
        }
        let made = self.plan.add(self.arena, from, by, scale, g, off, [0; 2]);
        if last == 0 {
            self.plan.row_mut(g).local = made;
            last = self.tail;
        }
        if last != 0 {
            self.plan.row_mut(last).next = made;
        } else {
            self.plan.entry[self.s] = made;
        }
        self.plan.row_mut(made).next = id;
        if id == 0 {
            self.tail = made;
        }
        made
    }

    fn store_through(&mut self, id: i32, joined: u32, off: i64, size: i64) {
        let owner = (joined >> CHILD) as i32;
        if self.plan.row(id).span == 0 {
            self.plan.row_mut(id).local = off as i32;
        }
        if owner == 0 {
            self.plan.add_store(self.arena, id, off, size, 0);
        } else if self.plan.row(owner).local >= 0 {
            let held = *self.plan.row(owner);
            self.plan.add_store(self.arena, id, off - (held.low + held.local as i64), 0,
                held.span);
            self.plan.row_mut(owner).local = -1;
        }
    }

    /// The tree of blocks: each under the block its windows are tested in.
    fn tree(&mut self) -> i32 {
        let count = self.region.blocks.len();
        for t in (0..count).rev() {
            let p = self.plan.inherit[t];
            if p >= 0 {
                self.sibling[t] = self.child[p];
                self.child[p] = t as i32;
            }
        }
        let mut saves = 0;
        for t in 0..count {
            let p = self.plan.inherit[t];
            self.depth[t] = if p < 0 { 0 } else { self.depth[p] + 1 };
            self.least[t] = if p < 0 { 0 }
                else { self.least[p] + (self.sibling[t] >= 0) as i32 };
            self.forks = self.forks.max(self.least[t]);
            let from = self.plan.start_of[t]..self.plan.start_of[t + 1];
            self.first[t + 1] = self.first[t]
                + from.map(|n| (self.descriptors[n] >> 7) as i32).sum::<i32>();
            let Some((first, mut ways)) = self.into else {
                continue;
            };
            if p < 0 {
                continue;
            }
            for w in first[t]..first[t + 1] {
                let from = ways[w] >> 1;
                if ways[w] & 1 == 0 || from == p || from >= t as i32
                    || loops_onto(&self.region, from as usize) {
                    continue;
                }
                let mut c = p;
                while c >= 0 && c != from && !self.region.code(&self.region.blocks[c]).iter()
                    .any(|one| reaches_host(one) || is_x87(one)) {
                    c = self.plan.inherit[c];
                }
                if c == from {
                    ways[w] = !from;
                    if self.save[from] < 0 {
                        self.save[from] = saves;
                        saves += 1;
                    }
                }
            }
        }
        saves
    }

    fn run(&mut self) {
        let count = self.region.blocks.len();
        self.plan.charge(16 * count + self.plan.start_of[count] as usize);
        let saves = self.tree();
        self.plan.charge((self.forks + saves) as usize * self.values.regs * 3 + self.first[count] as usize);
        for t in 0..count {
            self.least[t] = self.depth[t];
        }
        let kept = (self.forks + saves) as usize * self.values.regs;
        self.kept = Kept { sym: self.arena.room(kept), delta: self.arena.room(kept) };
        self.extra = self.arena.table(self.first[count] as usize, 0);
        for t in 0..count {
            if self.plan.inherit[t] < 0 {
                self.values.fresh();
                self.walk(t, 0);
            }
        }
        if self.plan.past {
            return;
        }
        let origins = self.plan.count;
        for g in 1..=origins {
            let row = self.plan.row_mut(g);
            if self.masked && row.span == 0 {
                row.form |= READS_ONLY;
            }
        }
        for t in (0..count).rev() {
            let mut a = self.first[t];
            for n in self.plan.start_of[t]..self.plan.start_of[t + 1] {
                for k in 0..access_count(self.descriptors[n]) {
                    let slot = if k > 0 { a += 1; self.extra[a - 1] } else { self.plan.slots[n] };
                    let g = (slot >> JOIN) as i32;
                    if g != 0 {
                        self.least[t] = self.least[t].min(self.depth[self.plan.row(g).next]);
                    }
                }
            }
            let p = self.plan.inherit[t];
            if p >= 0 {
                self.least[p] = self.least[p].min(self.least[t]);
            }
        }
        self.entries(count);
        if self.plan.past {
            return;
        }
        for g in 1..=origins {
            let row = self.plan.row_mut(g);
            row.origin = g;
            row.next = 0;
        }
        self.settle(count);
    }

    /// Each block's entry tests, and the ways that come with them made.
    fn entries(&mut self, count: usize) {
        let mut skips = 0;
        for s in (0..count).rev() {
            if self.least[s] >= self.depth[s] {
                continue;
            }
            self.s = s;
            self.tail = 0;
            self.initial = self.values.next;
            self.values.fresh();
            self.visit(s, 0);
            let mut id = self.plan.entry[s];
            while id != 0 {
                let row = *self.plan.row(id);
                self.plan.row_mut(row.origin).local = 0;
                self.plan.row_mut(id).local = (row.local as i64 - row.low) as i32 & 4095;
                id = row.next;
            }
            if let (Some((first, ways)), true) = (self.into, self.tail != 0) {
                skips += (first[s]..first[s + 1]).filter(|&w| ways[w] < 0).count();
            }
        }
        let Some((first, ways)) = self.into else {
            return;
        };
        if skips == 0 {
            return;
        }
        self.plan.skips = self.arena.table(2 * skips + 1, 0);
        let mut at = 1;
        for t in 0..count {
            if self.plan.entry[t] == 0 {
                continue;
            }
            for w in first[t]..first[t + 1] {
                if ways[w] < 0 {
                    self.plan.skips[at] = !ways[w];
                    self.plan.skips[at + 1] = self.plan.skip[t];
                    self.plan.skip[t] = at;
                    at += 2;
                }
            }
        }
    }

    /// The slots as the emitter reads them.
    fn settle(&mut self, count: usize) {
        for t in 0..count {
            let block = self.region.blocks[t];
            let mut a = self.first[t];
            for i in 0..block.count {
                let one = self.region.ins[block.first + i];
                let n = self.plan.start_of[t] + i as i32;
                let descriptor = self.descriptors[n];
                let made = access_count(descriptor);
                if made == 0 {
                    continue;
                }
                let group = (self.plan.slots[n] & MEMBER) >> JOIN;
                let (mut check, mut checks, mut flags) = (0, 0, 0);
                let (mut all, mut same) = (true, true);
                for k in 0..made {
                    let joined = if k > 0 { a += 1; self.extra[a - 1] } else { self.plan.slots[n] };
                    let g = (joined & MEMBER) >> JOIN;
                    all &= g != 0 && joined & DROPPED == 0;
                    same &= g == group;
                    if g != 0 && joined & FIRST != 0 {
                        if check != 0 {
                            self.plan.row_mut(check as i32).next = g as i32;
                        } else {
                            check = g;
                        }
                        checks += 1;
                    }
                    if joined & STORED != 0 {
                        flags |= WRITE;
                    }
                    if g != 0 && self.plan.row(g as i32).form & READS_ONLY != 0 {
                        flags |= LOOSE;
                    }
                }
                if all {
                    flags |= operand_of(&one, descriptor, self.word(), 0)
                        .map_or(self.word() as u32, |operand| operand.size as u32) << SIZE;
                    if same && !moves_stack(&one) {
                        flags |= DELTA;
                        check = group;
                    }
                }
                self.plan.slots[n] = check << GROUP | checks | if all { flags } else { 0 };
            }
        }
    }
}

/// Plans the accesses of a region's blocks, or of one block alone.
pub fn plan_windows(arena: &mut Arena, region: &Region, asked: Asked) -> WindowPlan {
    let count = region.blocks.len();
    let kept = arena.mark();
    let mut plan = WindowPlan::new(arena, asked.sources.start_of);
    if asked.alone {
        return plan;
    }
    let into = match asked.edges {
        Some(edges) if count > 1 =>
            Some(inheritance(arena, region, edges, asked.heads, &mut plan.inherit)),
        _ => None,
    };
    let accesses = asked.sources.descriptors.len() * 2;
    let mark = arena.aside_mark();
    let groups = Vek { t: arena.aside(accesses + 2), n: 0 };
    let mut planner = Planner {
        region: *region,
        descriptors: asked.sources.descriptors,
        masked: asked.edges.is_some() && !asked.check_reads,
        code: asked.code,
        plan,
        values: Values::new(asked.regs),
        child: arena.aside_table(count, -1),
        sibling: arena.aside_table(count, -1),
        depth: arena.aside_table(count, 0),
        first: arena.aside_table(count + 1, 0),
        least: arena.aside_table(count, 0),
        save: arena.aside_table(count, -1),
        forks: 0,
        kept: Kept { sym: T::none(), delta: T::none() },
        into,
        extra: T::none(),
        buckets: arena.aside_table((count * 2).max(8).next_power_of_two(), 0),
        groups,
        aliases: Vek { t: arena.aside((count + 1) * asked.regs), n: 0 },
        tail: 0,
        initial: 0,
        s: count,
        arena,
    };
    // Group 0 is none.
    planner.groups.push(NO_GROUP);
    planner.run();
    let plan = planner.plan;
    arena.aside_to(mark);
    if plan.past {
        arena.back_to(kept);
        return WindowPlan::new(arena, asked.sources.start_of);
    }
    plan
}

/// The instructions that push or pop, beside what their operands name.
pub fn moves_stack(one: &Ins) -> bool {
    matches!(one.op, PUSH | POP | CALL | RET | ENTER | LEAVE | PUSHF | POPF | PUSHAD | POPAD
        | IRET)
}

/// The instructions that may reach the host and come back into the function: the pages may be
/// others then than a test found.
pub fn reaches_host(one: &Ins) -> bool {
    one.op == CALL || looks_at_budget(one)
}

/// Those that look at the budget before they charge it.
pub fn looks_at_budget(one: &Ins) -> bool {
    matches!(one.op, HLT | OUT | INT | INT3 | INTO) || one.op == IN
}

/// Whether a block's branch goes back to its own start.
fn loops_onto(region: &Region, block: usize) -> bool {
    let block = &region.blocks[block];
    matches!(block.exit.kind, Kind::Jcc | Kind::Jump | Kind::Loop) && region.targets(block)[0] == block.start
}

/// The block each one's windows may be tested in, and the ways into each: from a block, by an
/// edge windows are carried over or not.
fn inheritance(arena: &mut Arena, region: &Region, edges: &Edges, heads: T<i32>,
    inherit: &mut T<i32>) -> (T<i32>, T<i32>)
{
    let count = region.blocks.len();
    let mut loops: T<bool> = arena.table(count, false);
    for s in 0..count {
        loops[s] = loops_onto(region, s);
    }
    let mut first: T<i32> = arena.table(count + 1, 0);
    for e in 0..edges.first[count] {
        if edges.uses[e] & (WINDOW | RESET) != 0 {
            first[edges.placed[edges.to[e]] + 1] += 1;
        }
    }
    for s in 0..count {
        first[s + 1] += first[s];
    }
    let mut ways: T<i32> = arena.table(first[count] as usize, 0);
    for p in 0..count {
        let from = edges.order[p];
        for e in edges.first[from]..edges.first[from + 1] {
            if edges.uses[e] & (WINDOW | RESET) != 0 {
                let to = edges.placed[edges.to[e]];
                ways[first[to]] = 2 * p as i32 + (edges.uses[e] & WINDOW != 0) as i32;
                first[to] += 1;
            }
        }
    }
    for s in (1..=count).rev() {
        first[s] = first[s - 1];
    }
    first[0] = 0;
    for s in 0..count {
        if first[s] == first[s + 1] || loops[s] || heads.len() > 0 && heads[s] >= 0
            || region.blocks[s].start == region.entry as u64 {
            continue;
        }
        let at = s as i32;
        let (mut one, mut later, mut before, mut lowest) = (true, false, -1, -1);
        for w in first[s]..first[s + 1] {
            let way = ways[w];
            let p = way >> 1;
            one &= p == ways[first[s]] >> 1;
            later |= p >= at;
            if way & 1 == 1 && p != at && !loops[p] && p < at {
                before = if p == at - 1 { p } else { before };
                lowest = if lowest < 0 || p < lowest { p } else { lowest };
            }
        }
        if lowest < 0 {
            continue;
        }
        if one {
            inherit[s] = lowest;
        } else if !later {
            inherit[s] = if before >= 0 { before } else { lowest };
        }
    }
    (first, ways)
}

/// A loop's accesses by one address form: how far apart they lie, how far a turn moves them.
#[derive(Clone, Copy)]
pub struct Stream {
    pub base: i32,
    pub index: i32,
    pub scale: i64,
    pub low: i64,
    pub high: i64,
    pub stride: i64,
    pub store: bool,
    pub tested: bool,
    /// Where in sixteen bytes its accesses lie that are to lie on a boundary, `NOWHERE` where none
    /// is and `APART` where not all can, or not at every turn.
    pub align: i32,
    id: i32,
    /// The local that holds its frame's delta, or -1.
    pub local: i32,
}

/// The values a long mode's turn cuts to 32 bits, off registers as it found them.
#[derive(Clone, Copy)]
pub struct Range {
    pub base: i32,
    pub index: i32,
    pub scale: i64,
    pub low: i64,
    pub high: i64,
    pub stride: i64,
    /// The loop ends as it comes to nothing: no turn has it lower than the first.
    pub ends: bool,
}

#[derive(Clone, Copy)]
pub struct LoopPlan {
    pub ranges: Vek<Range>,
    pub slots: T<u32>,
    pub streams: Vek<Stream>,
    /// The turns one test answers for.
    pub turns: i64,
    /// It moves by string instructions, the direction flag clear.
    pub forward: bool,
    pub short: Option<ShortRun>,
}

/// A loop has few turns to run where the register `from` less the register `less`, either -1 for
/// none, is no more than `limit`, all signed.
#[derive(Clone, Copy)]
pub struct ShortRun {
    pub from: i32,
    pub less: i32,
    pub limit: i64,
}

/// The most turns of a loop that cost less with each access tested than its pages asked about at
/// once: an unpacker's copies of a few bytes.
const SHORT_TURNS: i64 = 2;
/// The conditions a loop goes on by while a count or a pointer is short of its end, a bit a code:
/// `jb`, `jae`, `jne`, `jbe`, `ja`, `jl`, `jge`, `jle` and `jg`.
const GOES_ON: u32 = 0xf0ec;

/// The place in a loop's block of the instruction its last branch goes by, where that is a
/// register against a number or another register.
fn end_of(code: &[Ins]) -> Option<usize> {
    let (last, before) = code.split_last()?;
    let at = before.iter().rposition(|one| one.w != 0)?;
    let one = &before[at];
    let (from, by) = (&one.ops[0], &one.ops[1]);
    let ends = match one.op {
        CMP => by.kind == IMM || by.kind == REG,
        SUB | ADD => by.kind == IMM,
        INC | DEC => true,
        _ => false,
    };
    (GOES_ON >> last.cc & 1 != 0 && ends && from.kind == REG && from.size >= 4).then_some(at)
}

/// The register the loop's end is told by less the one it is compared with, when the compare is
/// made: what is added to both as the turn found them, in `limit`.
fn distance_of(one: &Ins, values: &Values) -> Option<ShortRun> {
    let held = |r: i8| {
        let root = values.sym[r as usize];
        (root < values.regs as i32 && values.index[r as usize] < 0).then_some(root)
    };
    let (r, by) = (one.ops[0].reg, &one.ops[1]);
    let from = held(r)?;
    let at = values.delta[r as usize];
    Some(if one.op != CMP {
        ShortRun { from, less: -1, limit: at }
    } else if by.kind == IMM {
        ShortRun { from, less: -1, limit: at - by.value as i32 as i64 }
    } else {
        ShortRun { from, less: held(by.reg)?, limit: at - values.delta[by.reg as usize] }
    })
}

/// How a loop that runs few turns is told before it runs, `values` as the turn leaves them.
fn short_run(values: &Values, distance: ShortRun) -> Option<ShortRun> {
    let ShortRun { from, less, limit: by } = distance;
    if !values.fixed(from) || !values.fixed(less) {
        return None;
    }
    let step = values.moved(from) - values.moved(less);
    let reach = (SHORT_TURNS - 1) * step.abs();
    if step == 0 || by.abs() + reach > 1 << 30 {
        None
    } else if step < 0 {
        Some(ShortRun { from, less, limit: reach - by })
    } else {
        Some(ShortRun { from: less, less: from, limit: reach + by })
    }
}

/// `jne`.
const NOT_EQUAL: u8 = 5;

const NOWHERE: i32 = -1;
const APART: i32 = -2;

/// Whether an instruction's 16-byte operand is to lie on its boundary (`onBoundary`).
pub fn on_boundary(op: u16) -> bool {
    !matches!(op, MOVUPS | MOVUPD | MOVDQU | LDDQU | PCMPESTRI | PCMPESTRM | PCMPISTRI | PCMPISTRM
        | CMPXCHG16B)
}

/// A loop's streams, or none where no access has a form of its own over the turns.
pub fn plan_loop(arena: &mut Arena, code: &[Ins], descriptors: T<u8>, regs: usize, code_block: i64,
    aligned: bool) -> Option<LoopPlan>
{
    let mut slots: T<u32> = arena.table(code.len(), 0);
    let mut met: Vek<Stream> = arena.list(2 * code.len());
    // At most two an instruction.
    let mut cuts: Vek<Range> = arena.list(2 * code.len());
    let mut values = Values::new(regs);
    let forward = code.iter().all(|one| one.w as u32 & DF == 0);
    let end = end_of(code);
    let mut distance = None;
    for (i, one) in code.iter().enumerate() {
        let descriptor = descriptors[i];
        let string = pointers(one.op);
        let streams = forward && !one.repeats() && !one.lock && !one.near
            && !one.operands().iter().any(|operand| operand.segmented());
        let made = if string.is_empty() { access_count(descriptor) }
            else if streams { string.len() } else { 0 };
        let (mut ids, mut flags, mut found) = (0u32, 0u32, 0);
        for k in 0..made {
            let w = match string.get(k) {
                Some(&(base, store)) => Where { base, index: -1, scale: 1, store,
                    size: one.size as i64, disp: 0 },
                None => place_of(one, descriptor, regs as u8 / 2, k, code_block),
            };
            let extra = if w.base < 0 { -1 } else { values.index[w.base as usize] };
            if w.index >= 0 && (extra >= 0 || values.index[w.index as usize] >= 0) {
                continue;
            }
            let root = if w.base < 0 { -1 } else { values.sym[w.base as usize] };
            let by = if w.index < 0 { extra } else { values.sym[w.index as usize] };
            if root >= regs as i32 || by >= regs as i32 {
                continue;
            }
            let scale = if extra < 0 { w.scale } else { values.scale[w.base as usize] as i64 };
            let off = w.disp + if w.base < 0 { 0 } else { values.delta[w.base as usize] }
                + if w.index < 0 { 0 } else { values.delta[w.index as usize] * w.scale };
            let id = met.items().iter().position(|stream| stream.base == root
                && stream.index == by && stream.scale == scale).unwrap_or_else(|| {
                    met.push(Stream { base: root, index: by, scale, low: off,
                        high: off + w.size, stride: 0, store: false, tested: false,
                        align: NOWHERE, id: 0,
                        local: -1 })
                });
            let stream = &mut met[id];
            stream.low = stream.low.min(off);
            stream.high = stream.high.max(off + w.size);
            stream.store |= w.store;
            stream.tested |= !reads_only(one);
            if aligned && w.size == 16 && on_boundary(one.op) {
                let low = off.rem_euclid(16) as i32;
                stream.align = if stream.align == NOWHERE || stream.align == low { low } else { APART };
            }
            ids |= (id as u32 + 1) << (k * 11);
            flags = (w.size as u32) << 1 | if w.store { 1 } else { flags & 1 };
            found += 1;
        }
        if found == made {
            slots[i] = ids << 8 | flags;
        }
        if regs == 8 || !values.write_cut(one, &mut cuts) {
            values.effect_of(one, forward);
        }
        // A compare changes no register: after it is as good as before.
        if end == Some(i) {
            distance = distance_of(one, &values);
        }
    }
    let mut widest = 0;
    let mut streams: Vek<Stream> = arena.list(met.n);
    for i in 0..met.n {
        let stream = &mut met[i];
        if !values.fixed(stream.base) || !values.fixed(stream.index) {
            continue;
        }
        let stride = values.moved(stream.base) + values.moved(stream.index) * stream.scale;
        if stream.high - stream.low <= 4096 && stride.abs() <= 4096 {
            if stride % 16 != 0 {
                stream.align = APART;
            }
            stream.stride = stride;
            widest = widest.max(stride.abs());
            stream.id = streams.n as i32 + 1;
            streams.push(*stream);
        }
    }
    if streams.n == 0 {
        return None;
    }
    for slot in slots.items_mut() {
        let pair = *slot >> 8;
        if pair == 0 {
            continue;
        }
        let one = met[(pair & 2047) - 1].id as u32;
        let two = if pair >> 11 != 0 { met[(pair >> 11) - 1].id as u32 } else { one };
        let flags = *slot & 255;
        *slot = if one != 0 && two != 0 {
            (if one == two { one << GROUP } else { 0 }) | (flags >> 1) << SIZE
                | if flags & 1 != 0 { WRITE } else { 0 }
        } else {
            0
        };
    }
    let turns = if widest == 0 { 1 << 16 } else { 1 + 4096 / widest };
    let strings = code.iter().any(|one| STRINGS.contains(&one.op));
    // One of a value no register held at the start says nothing of the streams, nor does one off
    // registers none goes by: a count beside them.
    let used = |r: i32| r >= 0 && streams.items().iter().any(|one| one.base == r || one.index == r);
    let counted = distance.filter(|one| end.is_some_and(|at| one.less < 0 && values.fixed(one.from)
        && values.moved(one.from) == -1 && code[at].ops[0].size == 4)
        && code.last().is_some_and(|last| last.cc == NOT_EQUAL));
    let mut ranges = 0;
    for i in 0..cuts.n {
        let range = cuts[i];
        if values.fixed(range.base) && values.fixed(range.index)
            && (used(range.base) || used(range.index)) {
            let end = counted.filter(|one| range.index < 0 && range.base == one.from
                && range.low >= one.limit);
            cuts[ranges] = Range { ends: end.is_some(), low: end.map_or(range.low, |one| one.limit),
                stride: values.moved(range.base)
                + values.moved(range.index) * range.scale, ..range };
            ranges += 1;
        }
    }
    cuts.n = ranges;
    Some(LoopPlan { ranges: cuts, slots, streams, turns, forward: forward && strings,
        short: distance.and_then(|one| short_run(&values, one)) })
}
