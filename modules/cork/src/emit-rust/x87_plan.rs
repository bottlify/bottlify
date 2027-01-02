/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! x87_plan - what is known of the register stack over a region's blocks (`emit/x87.js`): the
//! state each is entered in, which registers are surely held or empty there, what an entry
//! tests, and what a block may leave unwritten for those it goes on to.

use crate::arena::{Arena, Vek, T};
use crate::decode::{Ins, Operand, MEM, MM, REL, X87 as ST};
use crate::edges::{calls_out, returns_of, Edges, Index, Paths, Returns};
use crate::shape::{Kind, Region};
use crate::tables::*;
use crate::x87_stack::*;

/// What is known of the stack words: the registers held in bits 0-7, those empty in 8-15, C1
/// known clear in bit 16.
pub type Shape = i32;
pub const NOTHING: Shape = 0;
const C1_CLEAR: Shape = 1 << 16;
const EVERYTHING: Shape = 0x1ffff;

pub fn held(shape: Shape) -> i32 {
    shape & 0xff
}

pub fn empty(shape: Shape) -> i32 {
    shape >> 8 & 0xff
}

pub fn c1_clear(shape: Shape) -> bool {
    shape & C1_CLEAR != 0
}

/// What is known after an instruction of the given use. A check that fails leaves the registers
/// it read as they were, so a read teaches nothing.
pub fn advance(known: Shape, used: &Use, top: i32) -> Shape {
    let (mut full, mut none) = (held(known), empty(known));
    let mut clear = known & C1_CLEAR != 0;
    if used.pushes {
        clear = none >> ((top - 1) & 7) & 1 != 0;
    }
    for &(k, mark) in used.marks() {
        full = full & !(1 << k) | ((mark == 1) as i32) << k;
        none = none & !(1 << k) | ((mark == 0) as i32) << k;
    }
    if used.whole != Whole::Kept {
        full = 0;
        none = if used.whole == Whole::Empty { 0xff } else { 0 };
    }
    clear = match used.c1 {
        C1::Keep => clear,
        C1::Clear => true,
        C1::Lost => false,
    };
    full | none << 8 | (clear as i32) << 16
}

/// What the region's instructions are, asked before its loops are planned.
#[derive(Clone, Copy)]
pub struct Facts {
    pub active: bool,
    pub control_written: bool,
    /// A quadword is loaded as an integer and one stored: the pair copies eight bytes. The other
    /// half may lie in another region (`quadword_crosses`).
    pub exact: bool,
    /// MMX is in the region too.
    pub mixed: bool,
}

pub fn facts_of(region: &Region) -> Facts {
    let mut out = Facts { active: false, control_written: false, exact: false, mixed: false };
    for one in region.ins.items() {
        out.active |= is_x87(one);
        out.mixed |= one.names(MM);
        out.control_written |= writes_control(one);
    }
    out.exact = !out.mixed && moves_quadwords(region);
    out
}

/// Whether the region has a quadword's load, and its store.
fn quadword_halves(region: &Region) -> (bool, bool) {
    let any = |is: fn(&Ins) -> bool| region.ins.items().iter().any(is);
    (any(quadword_load), any(quadword_store))
}

pub fn moves_quadwords(region: &Region) -> bool {
    let (load, store) = quadword_halves(region);
    load && store
}

fn quadword_load(one: &Ins) -> bool {
    one.op == FILD && one.ops[1].size == 8
}

fn quadword_store(one: &Ins) -> bool {
    matches!(one.op, FISTP | FISTTP) && one.ops[0].size == 8
}

/// Whether a quadword may be loaded in this region and stored in another, or the other way: one
/// still held as a block ends, or one stored that its block found in the register. Where the
/// region has but one half of the pair and it does not cross, as in a float made an integer, no
/// mark is kept: every x87 instruction would pay for it.
fn quadword_crosses(region: &Region, states: T<State>) -> bool {
    for (i, block) in region.blocks.items().iter().enumerate() {
        let mut state = states[i];
        if state < 0 {
            continue;
        }
        // The registers that hold a quadword loaded here, and those that may hold one from before.
        let (mut held, mut before) = (0, 0xff);
        for one in region.code(block).iter().filter(|one| is_x87(one)) {
            let first = 1 << local_of(state, 0);
            if quadword_store(one) && before & first != 0 {
                return true;
            }
            let writes = exact_writes(one, state);
            let written = writes.map_or(0, |(written, _)| written);
            let gone = writes.map_or(0xff, |(written, popped)| written | popped);
            // A copy of a register takes with it what that holds.
            let from = match one.op {
                FLD if one.ops[1].kind == ST => 1 << local_of(state, one.ops[1].reg as i32),
                FST | FSTP if one.ops[0].kind == ST => first,
                _ => 0,
            };
            let copied = |of: i32| if of & from != 0 { written } else { 0 };
            held = held & !gone | copied(held) | if quadword_load(one) { written } else { 0 };
            before = before & !gone | copied(before);
            state = step(one, state);
            if state < 0 {
                break;
            }
        }
        if held != 0 {
            return true;
        }
    }
    false
}

pub fn writes_control(one: &Ins) -> bool {
    matches!(one.op, FLDCW | FNINIT | FNSAVE | FLDENV | FRSTOR)
}

/// The forms precision control rounds.
pub fn rounds(op: u16) -> bool {
    matches!(op, FADD | FSUB | FSUBR | FMUL | FDIV | FDIVR | FADDP | FSUBP | FSUBRP | FMULP | FDIVP
        | FDIVRP | FIADD | FISUB | FISUBR | FIMUL | FIDIV | FIDIVR | FSQRT)
}

/// The region's blocks, its successors among them, and by block the one after a call that is a
/// wasm call and the call it comes after, or -1.
#[derive(Clone, Copy)]
pub struct Ways {
    paths: Paths,
    return_of: T<i32>,
    caller_of: T<i32>,
}

pub fn ways_of(arena: &mut Arena, region: &Region, index: &Index, call_return: bool) -> Ways {
    let count = region.blocks.len();
    let returns = returns_of(arena, region, index);
    let back = |block: usize| {
        let mut row = returns.first(block as i32);
        core::iter::from_fn(move || {
            (row >= 0).then(|| {
                let (address, next) = returns.row(row);
                row = next;
                address
            })
        })
    };
    let bound: usize = region.blocks.items().iter().enumerate()
        .map(|(i, block)| block.exit.count as usize + 1 + back(i).count()).sum();
    let mut first: T<i32> = arena.table(count + 1, 0);
    let mut to: T<i32> = arena.table(bound, 0);
    let mut end = 0;
    for (i, block) in region.blocks.items().iter().enumerate() {
        first[i] = end as i32;
        let falls = matches!(block.exit.kind, Kind::Fallthrough | Kind::Jcc | Kind::Loop);
        let past = falls.then_some(block.exit.next);
        let rets = (block.exit.kind == Kind::Ret).then(|| back(i)).into_iter().flatten();
        for target in region.targets(block).iter().copied().chain(past).chain(rets) {
            let j = index.get(target);
            if j >= 0 && !to.items()[first[i] as usize..end].contains(&j) {
                to[end] = j;
                end += 1;
            }
        }
    }
    first[count] = end as i32;
    let mut out = Ways {
        paths: Paths { count, first, to },
        return_of: arena.table(count, -1),
        caller_of: arena.table(count, -1),
    };
    for (i, block) in region.blocks.items().iter().enumerate() {
        let after = index.get(block.exit.next);
        if call_return && calls_out(region, block, index) {
            out.return_of[i] = after;
        }
        let calls = block.exit.kind == Kind::Call
            || block.exit.kind == Kind::Indirect && block.exit.calls;
        if calls && after >= 0 && out.caller_of[after] < 0 {
            out.caller_of[after] = i as i32;
        }
    }
    out
}

/// The x87 of a region, planned: what its function and its copies' share.
#[derive(Clone, Copy)]
pub struct Analysis {
    pub facts: Facts,
    pub ways: Ways,
    /// By block, the state it is entered in and the one it ends in, or none.
    pub states: T<State>,
    pub ends: T<State>,
    /// The top a block is compiled for where no path settles it, or -1: it tests the machine's.
    pub guarded: T<i8>,
    pub shapes: T<Shape>,
    /// What each entry tests, or -1 where it tests nothing.
    pub needs: T<Shape>,
}

pub fn analyse(arena: &mut Arena, region: &Region, index: &Index, facts: Facts, entry_top: i32,
    checked: bool, call_return: bool) -> Analysis
{
    let ways = ways_of(arena, region, index, call_return);
    let (states, ends, guarded) = track(arena, region, index, &ways, entry_top);
    let (shapes, needs) = if facts.mixed {
        // An MMX instruction holds every register: nothing is known across the blocks.
        (arena.table(region.blocks.len(), NOTHING), arena.table(region.blocks.len(), -1))
    } else {
        plan_stack(arena, region, index, &ways, states, !checked)
    };
    let mut facts = facts;
    let (load, store) = quadword_halves(region);
    facts.exact |= !facts.mixed && load != store && quadword_crosses(region, states);
    Analysis { facts, ways, states, ends, guarded, shapes, needs }
}

/// The top the code after a call takes: one below the call's where it reads a register before
/// anything pushes, as a function returns its float in ST0.
pub fn top_after_call(code: &[Ins], top: i32) -> i32 {
    if reads_first(code) { (top - 1) & 7 } else { top }
}

const UNREACHED: State = -2;

/// The states of the blocks: each keeps the first that reaches it. One reached with another top,
/// or by no path that is followed, is compiled for a guessed one it tests.
fn track(arena: &mut Arena, region: &Region, index: &Index, ways: &Ways, entry_top: i32)
    -> (T<State>, T<State>, T<i8>)
{
    let count = region.blocks.len();
    let entry = index.get(region.entry as u64).max(0);
    let mut guarded: T<i8> = arena.table(count, -1);
    let mut seed: T<State> = arena.table(count, NO_STATE);
    let mut seeds: T<i32> = arena.table(count, 0);
    let mut seeded = 1;
    seed[entry] = with_top(IDENTITY, entry_top);
    seeds[0] = entry;
    let mut pending: T<State> = arena.table(count, UNREACHED);
    let mut ends: T<State> = arena.table(count, NO_STATE);
    let mut seen: T<bool> = arena.table(count, false);
    // A block is queued once for each seed and once as it is first reached.
    let mut work: T<i32> = arena.table(2 * count, 0);
    for _ in 0..=count {
        pending.fill(UNREACHED);
        ends.fill(NO_STATE);
        seen.fill(false);
        let (mut head, mut tail) = (0, 0);
        for &at in &seeds.items()[..seeded] {
            pending[at] = seed[at];
            work[tail] = at;
            tail += 1;
        }
        while head < tail {
            let i = work[head] as usize;
            head += 1;
            if seen[i] || pending[i] == UNREACHED {
                continue;
            }
            seen[i] = true;
            let state = after_block(region.code(&region.blocks[i]), pending[i]);
            ends[i] = state;
            if state < 0 {
                continue;
            }
            let after = ways.return_of[i];
            let paths = ways.paths.of(i).map(|e| ways.paths.to[e]);
            for j in paths.chain((after >= 0).then_some(after)) {
                if pending[j] == UNREACHED {
                    pending[j] = if j == after {
                        let code = region.code(&region.blocks[j]);
                        with_top(IDENTITY, top_after_call(code, top_of(state)))
                    } else {
                        state
                    };
                    work[tail] = j;
                    tail += 1;
                } else if top_of(pending[j]) != top_of(state) && seed[j] < 0 {
                    seed[j] = pending[j];
                    seeds[seeded] = j;
                    seeded += 1;
                    guarded[j] = top_of(pending[j]) as i8;
                }
            }
        }
        let mut added = false;
        for j in 0..count {
            if pending[j] >= 0 || seed[j] >= 0 || region.blocks[j].count == 0 {
                continue;
            }
            let caller = ways.caller_of[j];
            if caller >= 0 && pending[caller] < 0 && region.blocks[caller].count > 0 {
                // Its call's block is guessed in this pass or a later one, and says the top.
                continue;
            }
            let end = if caller < 0 { NO_STATE } else { ends[caller] };
            let top = if caller < 0 { entry_top } else {
                let from = if end < 0 { entry_top } else { top_of(end) };
                top_after_call(region.code(&region.blocks[j]), from)
            };
            guarded[j] = top as i8;
            seed[j] = with_top(IDENTITY, top);
            seeds[seeded] = j as i32;
            seeded += 1;
            added = true;
        }
        if !added {
            break;
        }
    }
    for state in pending.items_mut() {
        *state = (*state).max(NO_STATE);
    }
    (pending, ends, guarded)
}

/// What a block reads or pushes into that it has not set itself, what it sets, and the state it
/// ends in: none where it never gets to its end.
#[derive(Clone, Copy)]
struct Own {
    held: i32,
    empty: i32,
    set: i32,
    end: State,
}

fn walk_own(code: &[Ins], mut state: State) -> Own {
    let mut out = Own { held: 0, empty: 0, set: 0, end: NO_STATE };
    if state < 0 {
        return Own { set: 0xff, ..out };
    }
    for one in code {
        let next = step(one, state);
        if next < 0 {
            return Own { set: 0xff, ..out };
        }
        if !is_x87(one) {
            out.set |= if one.mmx { 0xff } else { 0 };
            state = next;
            continue;
        }
        let top = top_of(state);
        let used = use_of(one, top);
        for &i in used.sources() {
            out.held |= 1 << ((top + i as i32) & 7) & !out.set;
        }
        if used.pushes {
            out.empty |= 1 << ((top - 1) & 7) & !out.set;
        }
        used.marks().iter().for_each(|&(k, _)| out.set |= 1 << k);
        if used.whole != Whole::Kept {
            out.set = 0xff;
        }
        state = next;
    }
    out.end = state;
    out
}

/// What a block leaves known from what is known at its start.
fn walk_after(code: &[Ins], mut state: State, mut known: Shape) -> Shape {
    if state < 0 {
        return NOTHING;
    }
    for one in code {
        let next = step(one, state);
        if next < 0 {
            return NOTHING;
        }
        if is_x87(one) {
            known = advance(known, &use_of(one, top_of(state)), top_of(state));
        } else if one.mmx {
            known = NOTHING;
        }
        state = next;
    }
    known
}

/// Lists the other way round: by block, those that go to it.
fn turned(arena: &mut Arena, count: usize, ways: impl Iterator<Item = (usize, i32)> + Clone)
    -> Paths
{
    let mut first: T<i32> = arena.table(count + 2, 0);
    let mut total = 0;
    for (_, to) in ways.clone() {
        first[to + 2] += 1;
        total += 1;
    }
    for i in 0..count {
        first[i + 2] += first[i + 1];
    }
    let mut list: T<i32> = arena.table(total, 0);
    for (from, to) in ways {
        list[first[to + 1]] = from as i32;
        first[to + 1] += 1;
    }
    Paths { count, first, to: list }
}

/// Facts shared by every way into a block survive there; an entry knows what it tests.
fn plan_stack(arena: &mut Arena, region: &Region, index: &Index, ways: &Ways, states: T<State>,
    speculate: bool) -> (T<Shape>, T<Shape>)
{
    let count = region.blocks.len();
    let paths = &ways.paths;
    let code = |i: usize| region.code(&region.blocks[i]);
    let entry_state = states[index.get(region.entry as u64).max(0)];
    let before = turned(arena, count,
        (0..count).flat_map(|i| paths.of(i).map(move |e| (i, paths.to[e]))));
    let returned = turned(arena, count, (0..count)
        .filter(|&i| ways.return_of[i] >= 0).map(|i| (i, ways.return_of[i])));
    let mut own: T<Own> = arena.room(count);
    for i in 0..count {
        own[i] = walk_own(code(i), states[i]);
    }
    let entries = |i: usize| states[i] >= 0 && states[i] == entry_state;
    let mut needs: T<Shape> = arena.table(count, -1);
    if speculate {
        // What some path from the block needs before the path itself sets the register.
        let mut ahead: T<(i32, i32)> = arena.table(count, (0, 0));
        let mut changed = true;
        while changed {
            changed = false;
            for i in (0..count).rev() {
                let (mut full, mut none) = (0, 0);
                if own[i].end >= 0 {
                    for e in paths.of(i) {
                        let j = paths.to[e];
                        if states[j] >= 0 && top_of(states[j]) == top_of(own[i].end) {
                            full |= ahead[j].0;
                            none |= ahead[j].1;
                        }
                    }
                }
                let next = (own[i].held | full & !own[i].set, own[i].empty | none & !own[i].set);
                changed |= next != ahead[i];
                ahead[i] = next;
            }
        }
        for i in 0..count {
            let (full, none) = ahead[i];
            let both = full & none;
            if (entries(i) || !returned.of(i).is_empty()) && full | none != both {
                needs[i] = full & !both | (none & !both) << 8;
            }
        }
    }
    let mut runs: T<bool> = arena.table(count, false);
    (0..count).for_each(|i| runs[i] = entries(i));
    let reached = |list: &Paths, i: usize, runs: &T<bool>| {
        list.of(i).any(|e| runs[list.to[e]] && own[list.to[e]].end >= 0)
    };
    let mut changed = true;
    while changed {
        changed = false;
        for i in 0..count {
            if !runs[i] && (reached(&before, i, &runs) || reached(&returned, i, &runs)) {
                runs[i] = true;
                changed = true;
            }
        }
    }
    // The greatest fixed point: a loop keeps what its body keeps.
    let mut known: T<Shape> = arena.table(count, EVERYTHING);
    let mut after: T<Shape> = arena.table(count, EVERYTHING);
    changed = true;
    while changed {
        changed = false;
        for i in 0..count {
            let need = needs[i].max(NOTHING);
            let mut shape = if entries(i) { need } else if runs[i] { EVERYTHING } else { NOTHING };
            for e in before.of(i) {
                let p = before.to[e];
                if runs[p] && own[p].end >= 0 {
                    shape &= after[p];
                }
            }
            if reached(&returned, i, &runs) {
                shape &= need;
            }
            let left = walk_after(code(i), states[i], shape);
            changed |= shape != known[i] || left != after[i];
            known[i] = shape;
            after[i] = left;
        }
    }
    for shape in known.items_mut() {
        // A block no run reaches may be left knowing a register both ways.
        let (full, none) = (held(*shape), empty(*shape));
        *shape = full & !none | (none & !full) << 8 | *shape & C1_CLEAR;
    }
    (known, needs)
}

/// By block, whether every way into it tested the control word for it: a rounding form is met
/// from there before the word is written.
pub fn plan_precision(arena: &mut Arena, region: &Region, index: &Index, all: &Analysis,
    call_return: bool) -> T<bool>
{
    const ROUNDS: u8 = 1;
    const WRITES: u8 = 2;
    const AFTER: u8 = 4;
    let count = region.blocks.len();
    let paths = &all.ways.paths;
    let mut own: T<u8> = arena.table(count, 0);
    let mut ahead: T<bool> = arena.table(count, false);
    for (i, block) in region.blocks.items().iter().enumerate() {
        for one in region.code(block) {
            if writes_control(one) {
                own[i] = own[i] & !AFTER | WRITES;
            } else if rounds(one.op) {
                own[i] |= AFTER | if own[i] & WRITES == 0 { ROUNDS } else { 0 };
            }
        }
        ahead[i] = all.states[i] >= 0 && own[i] & ROUNDS != 0;
    }
    // The return of a wasm call tests its own control word.
    let returns = |i: usize| call_return && calls_out(region, &region.blocks[i], index);
    let mut changed = true;
    while changed {
        changed = false;
        for i in (0..count).rev() {
            if !ahead[i] && all.states[i] >= 0 && own[i] & WRITES == 0 && !returns(i)
                && paths.of(i).any(|e| ahead[paths.to[e]]) {
                ahead[i] = true;
                changed = true;
            }
        }
    }
    for i in 0..count {
        // A loop onto itself has no edge code for the test.
        let loops = paths.of(i).any(|e| paths.to[e] == i as i32);
        ahead[i] &= !(loops && own[i] & (WRITES | AFTER) == WRITES && !returns(i));
    }
    ahead
}

/// What a block takes on unwritten: the empty mask's bits, or -1 where it takes nothing, not
/// the top either. And what its end may leave so for every block it goes on to.
#[derive(Clone, Copy)]
pub struct Carried {
    pub takes: i32,
    pub keeps: i32,
    pub keeps_top: bool,
}

pub fn plan_carried(arena: &mut Arena, all: &Analysis) -> T<Carried> {
    let paths = &all.ways.paths;
    let mut out: T<Carried> =
        arena.table(paths.count, Carried { takes: -1, keeps: 0xff, keeps_top: true });
    for i in 0..paths.count {
        if all.states[i] >= 0 && all.guarded[i] < 0 {
            out[i].takes = held(all.shapes[i]) | empty(all.shapes[i]);
        }
    }
    for i in 0..paths.count {
        for e in paths.of(i) {
            let takes = out[paths.to[e]].takes;
            out[i].keeps &= takes.max(0);
            out[i].keeps_top &= takes >= 0;
        }
    }
    out
}

/// The registers' locals whose value is held as a float too, and those of them known to be no
/// NaN.
#[derive(Clone, Copy, PartialEq)]
pub struct Floats {
    pub held: i32,
    pub numeric: i32,
}
pub const NO_FLOATS: Floats = Floats { held: 0, numeric: 0 };

impl Floats {
    pub fn set(&mut self, locals: i32, numeric: bool) {
        self.held |= locals;
        self.numeric = if numeric { self.numeric | locals } else { self.numeric & !locals };
    }

    pub fn drop(&mut self, locals: i32) {
        self.held &= !locals;
        self.numeric &= !locals;
    }
}

/// The four operations on two floats, a register's or one in memory.
pub fn computes_floats(op: u16) -> bool {
    matches!(op, FADD | FSUB | FSUBR | FMUL | FDIV | FDIVR | FADDP | FSUBP | FSUBRP | FMULP | FDIVP
        | FDIVRP)
}

/// The register an operation on two writes.
pub fn target_of(one: &Ins) -> i32 {
    if one.ops[0].kind == ST { one.ops[0].reg as i32 } else { 0 }
}

/// Whether a form with these operands is computed in floats.
pub fn takes_floats(one: &Ins, state: State, floats: Floats) -> bool {
    let (dst, src) = (&one.ops[0], &one.ops[1]);
    let held = |i: i32| is_in(floats.held, state, i);
    let float = |from: &Operand| from.kind == MEM && from.size == 4
        || from.kind == ST && held(from.reg as i32);
    match one.op {
        FLD => float(src),
        FLD1 | FLDZ => true,
        FST | FSTP => held(0) && (dst.kind == ST
            || dst.kind == MEM && dst.size == 4 && is_in(floats.numeric, state, 0)),
        FCHS | FABS | FSQRT => held(0),
        op => computes_floats(op) && held(target_of(one)) && float(src),
    }
}

/// The floats a form leaves behind: one computed in them wrote its own.
pub fn floats_gone(one: &Ins, state: State, taken: bool) -> i32 {
    match exact_writes(one, state) {
        None => if taken { 0 } else { 0xff },
        Some((written, popped)) => if taken { popped } else { written | popped },
    }
}

/// The floats a block ends with and its state there, from those it starts with.
fn floats_across(code: &[Ins], mut state: State, mut floats: Floats, mut stack: Shape)
    -> (Floats, State)
{
    for one in code.iter().filter(|one| is_x87(one)) {
        let next = step(one, state);
        if next < 0 {
            return (floats, NO_STATE);
        }
        let top = top_of(state);
        let used = use_of(one, top);
        let read = used.sources().iter().fold(0, |all, &i| all | 1 << ((top + i as i32) & 7));
        let clear = read & !held(stack) == 0
            && !(used.pushes && empty(stack) >> ((top - 1) & 7) & 1 == 0);
        let taken = takes_floats(one, state, floats) && clear;
        if taken {
            let bit = |i: i32| 1 << local_of(state, i);
            let numeric = |i: i8| is_in(floats.numeric, state, i as i32);
            let (dst, src) = (&one.ops[0], &one.ops[1]);
            match one.op {
                FLD => floats.set(bit(-1), src.kind == ST && numeric(src.reg)),
                FLD1 | FLDZ => floats.set(bit(-1), true),
                FST | FSTP if dst.kind == ST => floats.set(bit(dst.reg as i32), numeric(0)),
                FSQRT => floats.numeric |= bit(0),
                op if computes_floats(op) => floats.set(bit(target_of(one)), true),
                _ => {}
            }
        }
        floats.drop(floats_gone(one, state, taken));
        stack = advance(stack, &used, top);
        state = next;
    }
    (floats, state)
}

/// Locals at an edge's end as those of the block it goes to.
fn moved(mask: i32, end: State, to: State) -> i32 {
    (0..8).filter(|&k| mask >> slot_of(end, k) & 1 != 0)
        .fold(0, |there, k| there | 1 << slot_of(to, k))
}

/// The floats each block starts with: what every edge into it from the region leaves there,
/// settled from all of them down. After a call, out of an indirect jump or onto another top, none.
pub fn plan_floats(arena: &mut Arena, region: &Region, edges: &Edges, returns: &Returns,
    all: &Analysis) -> T<Floats>
{
    let count = region.blocks.len();
    let bound: usize = region.blocks.items().iter()
        .map(|block| block.exit.count as usize + 1).sum::<usize>() + returns.count();
    // Each edge: from, to, and whether the floats go along.
    let mut ways: Vek<(u32, u32, bool)> = arena.list(bound);
    let mut entered: T<bool> = arena.table(count, false);
    for (from, block) in region.blocks.items().iter().enumerate() {
        let exit = &block.exit;
        let mut edge = |target: u64, goes: bool| {
            let to = edges.get(target);
            if to >= 0 {
                ways.push((from as u32, to as u32, goes));
                entered[to] = true;
            }
        };
        if exit.kind == Kind::Ret {
            let mut row = returns.first(edges.original.get(block.start));
            while row >= 0 {
                let (target, next) = returns.row(row);
                edge(target, true);
                row = next;
            }
            continue;
        }
        let targets = region.targets(block);
        if matches!(exit.kind, Kind::Fallthrough | Kind::Jump | Kind::Jcc | Kind::Loop) {
            targets.iter().for_each(|&target| edge(target, true));
            continue;
        }
        let direct = region.code(block).last()
            .is_some_and(|last| last.op == CALL && last.ops[0].kind == REL);
        if exit.kind == Kind::Call && !exit.predicted && direct && edges.get(targets[0]) >= 0 {
            edge(targets[0], true);
            continue;
        }
        targets.iter().for_each(|&target| edge(target, false));
        edge(exit.next, false);
    }
    // Only a register known held at the block's start is a float there.
    let mut holds: T<i32> = arena.table(count, 0);
    let mut start: T<Floats> = arena.table(count, NO_FLOATS);
    for i in 0..count {
        let state = all.states[i];
        if state < 0 {
            continue;
        }
        holds[i] = (0..8).filter(|&k| held(all.shapes[i]) >> k & 1 != 0)
            .fold(0, |mask, k| mask | 1 << slot_of(state, k));
        if entered[i] && all.guarded[i] < 0 {
            start[i] = Floats { held: holds[i], numeric: holds[i] };
        }
    }
    let mut end: T<(Floats, State)> = arena.table(count, (NO_FLOATS, NO_STATE));
    let mut into: T<Floats> = arena.table(count, NO_FLOATS);
    let mut changed = true;
    let mut passes = 0;
    while changed && passes < 16 * count + 16 {
        changed = false;
        passes += 1;
        for i in 0..count {
            end[i] = if all.states[i] < 0 { (NO_FLOATS, NO_STATE) } else {
                floats_across(region.code(&region.blocks[i]), all.states[i], start[i],
                    all.shapes[i])
            };
            into[i] = Floats { held: holds[i], numeric: holds[i] };
        }
        for &(from, to, goes) in ways.items() {
            let (floats, state) = end[from];
            let there = all.states[to];
            let goes = goes && state >= 0 && there >= 0 && top_of(state) == top_of(there);
            into[to].held &= if goes { moved(floats.held, state, there) } else { 0 };
            into[to].numeric &= if goes { moved(floats.numeric, state, there) } else { 0 };
        }
        for i in 0..count {
            let now = Floats { held: into[i].held, numeric: into[i].numeric & into[i].held };
            if start[i].held != 0 && now != start[i] {
                start[i] = now;
                changed = true;
            }
        }
    }
    start
}
