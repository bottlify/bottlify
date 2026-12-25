/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! region - a region as one wasm function, with a second of its loops' blocks for the ways into
//! them (`emit/region.js`): the flags' liveness, the frame, the blocks in their loops, the ways
//! out, and what is filled in once the whole is known.

use crate::arena::{Arena, Vek, T};
use crate::body::{leb_length, op, signed_length, table_end, table_start, Body, EMPTY, F32, F64,
    I32, I64, LOAD, LOAD_8U, STORE, STORE_8};
use crate::decode::{Ins, ARITH_FLAGS, CF, DF, IMM, MEM, REG};
use crate::edges::{lay_out, returns_of, Edges, Index, Layout, Paths, Returns, FLAGS as FLOW,
    JUMP, RESET, TEST as TESTS};
use crate::flags::{self, emit_condition, emit_flag, eager_flags_of, Record, CARRY_IN_WORD};
use crate::form::{self, guest_of, Block, Kind, Region, SITE};
use crate::memory::{reads_alone, stores_any};
use crate::module::{Module, MATERIALISE};
use crate::plan::{describe_accesses, plan_loop, plan_windows, registers_changed, Asked, LoopPlan,
    Selected, Sources, Values, WindowPlan};
use crate::tables::*;
use crate::Why;

/// The function's locals: the parameters first, then what every region has.
pub mod local {
    pub const LABEL: u32 = 0;
    pub const BUDGET: u32 = 1;
    /// eax's; the seven after it are the others'.
    pub const REG: u32 = 2;
    pub const KIND: u32 = 10;
    pub const RES: u32 = 11;
    pub const OP1: u32 = 12;
    pub const OP2: u32 = 13;
    pub const CIN: u32 = 14;
    pub const FLAGS: u32 = 15;
    pub const EIP: u32 = 17;
    pub const T0: u32 = 18;
    pub const T1: u32 = 19;
    pub const T2: u32 = 20;
    pub const ADDR: u32 = 21;
    pub const T64: u32 = 22;
    pub const COUNT: u32 = 24;
    pub const MMX_TOUCHED: u32 = 29;
    pub const PFLAGS: u32 = 30;
    pub const STALE: u32 = 31;
}

/// The locals a function has only once something asks for one.
pub mod lazy {
    pub const SCRATCH: usize = 0;
    pub const ADDRESS: usize = 1;
    pub const FRAME_ENTRY: usize = 2;
    pub const RUN_DELTA: usize = 3;
    pub const FRAME_MISS: usize = 4;
    pub const FIXED_BITS: usize = 5;
    pub const STACK_LIMIT: usize = 6;
    pub const STACK_MISSED: usize = 7;
    pub const COUNT: usize = 8;
}

/// How a run of translated code came back.
pub mod exit {
    pub const UNTRANSLATED: u32 = 0;
    pub const BUDGET: u32 = 1;
    pub const HALT: u32 = 3;
    pub const FAULT: u32 = 4;
    pub const STALE: u32 = 5;
}

/// The controls a branch names, those of a block numbered on from their first.
pub mod name {
    pub const ANY: u32 = 0;
    pub const OUT: u32 = 1;
    pub const EMPTIED: u32 = 2;
    pub const DISPATCH: u32 = 3;
    pub const LOST: u32 = 4;
    pub const WINDOWS_CLEAN: u32 = 5;
    pub const WINDOW_HELD: u32 = 6;
    pub const SWITCH_OUT: u32 = 7;
    const EACH: u32 = 1024;
    pub const ENTRY: u32 = EACH;
    /// A block's code, and its entry's tests before it.
    pub const BLOCK: u32 = 2 * EACH;
    pub const BEFORE: u32 = 3 * EACH;
    /// The same in the copies' function.
    pub const COPY: u32 = 4 * EACH;
    pub const COPY_BEFORE: u32 = 5 * EACH;
    /// The same in a loop's second turn of two.
    pub const TURN: u32 = 6 * EACH;
    pub const TURN_BEFORE: u32 = 7 * EACH;
    pub const LOOP: u32 = 8 * EACH;
    pub const SELF: u32 = 9 * EACH;
    pub const SELF_DONE: u32 = 10 * EACH;
    pub const CHECKED: u32 = 11 * EACH;
    pub const UNCHECKED: u32 = 12 * EACH;
    pub const TO_CHECKED: u32 = 13 * EACH;
    pub const RETEST: u32 = 14 * EACH;
    pub const COUNT: usize = 15 * EACH as usize;
}

/// By a name: the place of its innermost open control, and one. A control closed puts back what
/// was there, so that between regions all are 0.
static mut OPEN_AT: [u16; name::COUNT] = [0; name::COUNT];

// The state block's fields, at the memory's start.
const EIP: u32 = 32;
const PREVIOUS_IP: u32 = 36;
const EFLAGS: u32 = 40;
const FLAG_RECORD: u32 = 44;
const COUNTER: u32 = 344;
const ORIGIN: u32 = 488;
const STACK_LO: u32 = 492;
const STACK_HI: u32 = 496;
const STACK_SAFE: u32 = 500;
const STACK_ROOM: u32 = 504;
// The tables' parts, from where they begin.
pub const PAGE_FLAGS: u32 = 0;
const USED: u32 = 3 << 20;
const MMU: u32 = USED + (1 << 18);
pub const STALE_LOW: u32 = MMU + (1 << 18) + (1 << 17);
pub const STALE_END: u32 = STALE_LOW + 4;
/// Where the guest's memory begins.
const RAM_BASE: u32 = 65536;
const STACK_SLACK: i32 = 0x10000;
const NULL_RANGE: i64 = 0x10000;

const PARAMS: u32 = 6;
/// The locals after the parameters: the last three would hold vectors.
const LOCALS: [u8; 34] = [I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32,
    I32, I64, I64, I32, F32, F32, F64, F64, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32];
/// The record's locals, and where its words lie in the state block.
const RECORD: [(u32, u32); 5] = [(local::KIND, 0), (local::RES, 4), (local::OP1, 8),
    (local::OP2, 12), (local::CIN, 16)];

const STACK_FRAME_MISS: u32 = 7;
const FIXED_FRAME_MISS: u32 = 8;

/// The most instructions a loop has two turns of written one after the other.
const PAIRED_MAX: usize = 32;
const TESTED_ONCE_MAX: usize = 16;

// A block's place among the copies: its number and one, or what keeps it out of them.
const ENTERED: i32 = -2;
const CLOSED: i32 = -3;

fn interior(index: i32) -> bool {
    index > 0 || index == CLOSED
}

/// The live flags of an instruction, and whether it writes one of them.
const LIVE: u16 = 0x8000;

/// What an exit's code comes from: the kind and the vector alone, or a value pushed.
#[derive(Clone, Copy, PartialEq)]
pub enum Pushed {
    Nothing,
    /// The code of an access left before.
    Held,
    /// The vector in a local.
    Vector(u32),
}

/// Whose test an instruction's access goes by.
#[derive(Clone, Copy)]
pub enum MemPlan {
    None,
    /// The region's windows, or those of one block planned alone.
    Window(usize),
    Loop,
}

/// The plans an instruction loop runs under.
const REGION_PLAN: usize = 0;
const CHECKED_PLAN: usize = 1;

/// A way out, its code written when it is known how many share it.
#[derive(Clone, Copy)]
struct Out {
    at: u32,
    depth: u32,
    code: u32,
    emptied: bool,
    /// The next of its group, then its shared tail and one.
    link: i32,
}

#[derive(Clone, Copy, PartialEq)]
enum Fix {
    Exit(u32),
    LoadRecord,
    LoadRegisters,
    Store,
    Open,
    Tails,
    Frames,
    Fixed,
    StackEntry,
    StackProof,
    Delta,
}

#[derive(Clone, Copy)]
struct Tail {
    code: u32,
    emptied: bool,
    head: i32,
    ways: i32,
}

/// A frame at an address no register moves: its delta's local and the pages asked of it.
#[derive(Clone, Copy)]
struct Fixed {
    frame: u32,
    local: u32,
    pages: Vek<u32>,
}

/// Blocks being laid out: from one to another, whether a loop's, and its parts - a block, the
/// last block, what it is.
#[derive(Clone, Copy)]
struct Range {
    lo: i32,
    hi: i32,
    looped: bool,
    items: T<Item>,
}

#[derive(Clone, Copy, PartialEq)]
enum Part {
    Block,
    Loop,
    Copy,
    Turn,
}

#[derive(Clone, Copy)]
struct Item {
    start: i32,
    end: i32,
    part: Part,
}

/// The stack windows a region's entries need: below and above the pointer, and each label's.
#[derive(Clone, Copy)]
struct Windows {
    below: T<i32>,
    above: T<i32>,
    labels: T<i32>,
    count: usize,
    reach: i32,
}

pub struct Emitter<'a> {
    pub arena: &'a mut Arena,
    module: Module,
    why: (Why, u32),
    pub ram_base: u32,
    pub ram_size: u32,
    pub tables: u32,
    pub mmu: u32,

    // What the region's function and its copies' share.
    pub region: Region,
    is_sited: bool,
    pub returns: Returns,
    pub layout: Layout,
    sources: Sources,
    pub plans: [WindowPlan; 2],
    live_in: T<i32>,
    live_after: T<u16>,
    /// The registers whose low byte each block is entered with apart, or none.
    owed_in: T<u8>,
    copy_index: T<i32>,
    copies: T<i32>,
    has_fixed: bool,
    open_at: T<u16>,

    // One function's own.
    copy_function: bool,
    pub b: Body,
    locals: Vek<u8>,
    lazy: [i32; lazy::COUNT],
    byte_locals: [i32; 4],
    controls: Vek<(u32, u16)>,
    pub guard_at: i32,
    deferred: Vek<(u32, Fix)>,
    exits: Vek<Out>,
    fixed_frames: Vek<Fixed>,
    stack_delta: i32,
    pub uses_stack_delta: bool,
    pub stack_rebased: bool,
    stack_low: i32,
    stack_high: i32,
    stack_proofs: T<bool>,
    proof_count: i32,
    stack_reached: T<bool>,
    stack_offset: T<i32>,
    tested_once: T<i32>,
    count_in: T<i32>,
    ends: T<Option<Record>>,
    ranges: Vek<Range>,
    /// The loop two turns are written of, and which.
    pairing: Option<(i32, i32, u8)>,
    copying: bool,
    copy_at: i32,
    last_emitted: i32,
    dispatched_again: bool,

    // Where the emitter is.
    pub block_index: usize,
    pub block_retired: i32,
    block_carried: i32,
    block_depth: usize,
    pub at: usize,
    pub current: u32,
    flags_after_of: i32,
    pub flags_after: u32,
    pub pending: Option<Record>,
    hint: Option<Option<Record>>,
    result_owed: Option<u8>,
    pub owes_result: bool,
    pub owed_bytes: u8,
    pub held_bytes: u8,
    pub owing: bool,
    pub dead: bool,
    pub stale_check: bool,
    self_loop: bool,
    pub noted: i32,
    /// The local that holds the next access's delta, or -1.
    pub armed: i32,
    pub stack_next: bool,
    pub fixed_next: i64,
    pub mem_plan: MemPlan,
    slot: u32,
    pub access_used: bool,
    pub streams: LoopPlan,

    // The summary.
    instructions: u32,
    loops: u32,
    folds: u32,
    relaxed: Vek<[u32; 2]>,
}

/// Forms and emits the region at `entry`, its summary put in `out` from the third word on.
pub fn translate(arena: &mut Arena, code: T<u8>, at: u32, entry: u32, ram_size: u32,
    out: &mut [u32; 32]) -> (Why, u32)
{
    let formed = match form::form(arena, code, at, entry) {
        Ok(region) => region,
        Err(why) => return why,
    };
    let index = Index::over(arena, formed.blocks);
    let region = form::sited(arena, &formed, index);
    if region.blocks.items().iter().map(|block| block.count as usize).sum::<usize>() > CODE_MOST {
        return (Why::Room, entry);
    }
    let is_sited = region.blocks.len() != formed.blocks.len();
    let index = if is_sited { Index::over(arena, region.blocks) } else { index };
    let mut e = Emitter::new(arena, region, is_sited, index, ram_size);
    let copies = if e.copies.len() > 0 { Some(e.emit_function(None)) } else { None };
    let function = e.emit_function(copies);
    if e.why.0 != Why::Emitted {
        return e.why;
    }
    let ram_pages = (RAM_BASE + ram_size).div_ceil(65536);
    let wasm = e.module.encode(e.arena, ram_pages, function);
    let count = region.blocks.len();
    let mut labels: Vek<u32> = e.arena.list(2 * count);
    let mut starts: Vek<u32> = e.arena.list(2 * formed.blocks.len());
    for at in 0..count {
        let start = e.region.blocks[at].start;
        if start < SITE {
            labels.push(start as u32);
            labels.push(e.entry_label(at) as u32);
        }
    }
    for block in formed.blocks.items() {
        starts.push(block.start as u32);
        starts.push(block.count);
    }
    let words = [
        wasm.address(), wasm.len() as u32, function, copies.map_or(u32::MAX, |copies| copies),
        labels.t.address(), labels.n as u32, e.instructions, e.loops, e.folds,
        if e.stack_rebased { u32::MAX } else { e.proof_count as u32 },
        e.relaxed.t.address(), e.relaxed.n as u32, starts.t.address(), starts.n as u32,
        formed.bytes as u32, formed.full as u32, formed.hash[0], formed.hash[1],
        formed.pages.t.address(), formed.pages.n as u32, formed.reads.t.address(),
        formed.reads.n as u32, formed.granted.t.address(), formed.granted.n as u32,
        formed.sources.t.address(), formed.sources.n as u32, formed.source_bytes.address(),
        formed.source_bytes.len() as u32,
    ];
    out[2..2 + words.len()].copy_from_slice(&words);
    (Why::Emitted, 0)
}

/// The registers' low bytes each block may be entered with apart from the registers, or none
/// (`owedInto` of `emit/low-bytes.js`).
fn owed_into(arena: &mut Arena, region: &Region, edges: &Edges) -> T<u8> {
    let count = region.blocks.len();
    if !region.blocks.items().iter().any(|block| region.code(block).iter().any(writes_low)) {
        return T::none();
    }
    let mut gives: T<u8> = arena.table(count, 0);
    let mut passes: T<u8> = arena.table(count, 0);
    let mut any = 0;
    for i in 0..count {
        let (mut owed, mut through) = (0, 15);
        for one in region.code(&region.blocks[i]) {
            if !owes_bytes(one) {
                (owed, through) = (0, 0);
                continue;
            }
            let touched = touch(one);
            owed = owed & !(touched.whole | touched.written) | touched.bytes;
            through &= !(touched.whole | touched.written | touched.bytes);
        }
        gives[i] = owed;
        passes[i] = through;
        any |= owed;
    }
    if any == 0 {
        return T::none();
    }
    let ways = edges.lists(arena, FLOW | JUMP | RESET, true);
    let mut into: T<u8> = arena.table(count, 0);
    let mut found = 0;
    let mut changed = true;
    while changed {
        changed = false;
        for i in 0..count {
            let (mut back, mut before, mut loops) = (15, 15, false);
            for k in ways.of(i) {
                let from = ways.to[k];
                let left = gives[from] | into[from] & passes[from];
                if from >= i as i32 {
                    loops = true;
                    back &= left;
                } else {
                    before &= left;
                }
            }
            let owed = if loops { back } else if ways.of(i).is_empty() { 0 } else { before };
            if owed != into[i] {
                into[i] = owed;
                found |= owed;
                changed = true;
            }
        }
    }
    if found == 0 { T::none() } else { into }
}

/// What an instruction does to the first four registers: which it reads whole, writes whole,
/// writes in part, or writes the low byte of.
struct Touched {
    whole: u8,
    written: u8,
    changed: u8,
    bytes: u8,
}

fn touch(one: &Ins) -> Touched {
    let mut out = Touched { whole: 0, written: 0, changed: 0, bytes: 0 };
    let bit = |reg: i8| if (0..4).contains(&reg) { 1 << reg } else { 0 };
    for (k, operand) in one.ops[..one.n as usize].iter().enumerate() {
        if operand.kind == MEM {
            out.whole |= bit(operand.base) | bit(operand.index);
            continue;
        }
        if operand.kind != REG {
            continue;
        }
        let own = bit(operand.reg);
        let writes = k == 0 && !matches!(one.op, CMP | TEST | PUSH | NOP | JMP);
        if operand.size == 1 && !operand.high {
            out.bytes |= if writes { own } else { 0 };
            continue;
        }
        if writes {
            out.changed |= own;
        }
        if writes && operand.size == 4 {
            out.written |= own;
            if !matches!(one.op, MOV | MOVZX | MOVSX | LEA) {
                out.whole |= own;
            }
        } else {
            out.whole |= own;
        }
    }
    out
}

/// Whether low bytes may stay apart over an instruction.
fn owes_bytes(one: &Ins) -> bool {
    (matches!(one.op, MOV | MOVZX | MOVSX | LEA | ADD | SUB | AND | OR | XOR | CMP | TEST | INC
        | DEC | NOT | NEG | PUSH | NOP | JMP | JCC)
        || matches!(one.op, SHL | SHR | SAR) && one.ops[1].kind == IMM) && !one.rep
}

fn writes_low(one: &Ins) -> bool {
    let to = &one.ops[0];
    one.n > 0 && to.kind == REG && to.size == 1 && !to.high && to.reg < 4
}

fn live_before(one: &Ins, after: u32) -> u32 {
    match one.shift_count() {
        0 => after,
        count => after & !killed_by(one, count) | one.r as u32,
    }
}

fn killed_by(one: &Ins, count: i32) -> u32 {
    if count == -1 { 0 } else { one.changed() }
}

/// The flags live into each block and after each instruction (`planFlags`).
fn plan_flags(arena: &mut Arena, region: &Region, edges: &Edges, sources: &Sources)
    -> (T<i32>, T<u16>)
{
    let count = region.blocks.len();
    let mut after: T<u16> = arena.room(sources.start_of[count] as usize);
    let mut killed: T<u32> = arena.table(count, 0);
    let mut read: T<u32> = arena.table(count, 0);
    for i in 0..count {
        for one in region.code(&region.blocks[i]).iter().rev() {
            let shift = one.shift_count();
            if shift != 0 {
                let kill = killed_by(one, shift);
                killed[i] |= kill;
                read[i] = read[i] & !kill | one.r as u32;
            }
        }
    }
    let mut live_in: T<i32> = arena.table(count, 0);
    let mut out: T<u32> = arena.table(count, 0);
    let mut changed = true;
    while changed {
        changed = false;
        for i in (0..count).rev() {
            let from = edges.order[i];
            let mut live = 0;
            if edges.exposed[from] != 0 {
                live = ARITH_FLAGS | DF;
            } else {
                for e in edges.first[from]..edges.first[from + 1] {
                    if edges.uses[e] & FLOW != 0 {
                        live |= live_in[edges.placed[edges.to[e]]] as u32;
                    }
                }
            }
            out[i] = live;
            live = live & !killed[i] | read[i];
            if live as i32 != live_in[i] {
                live_in[i] = live as i32;
                changed = true;
            }
        }
    }
    for i in 0..count {
        let mut live = out[i];
        for (k, one) in region.code(&region.blocks[i]).iter().enumerate().rev() {
            let writes = one.changed() & live != 0 && one.shift_count() != 0;
            after[sources.start_of[i] as usize + k] = live as u16 | if writes { LIVE } else { 0 };
            live = live_before(one, live);
        }
    }
    (live_in, after)
}

/// Whether an instruction puts the stack pointer elsewhere than a small step away.
fn moves_stack_anywhere(one: &Ins) -> bool {
    if matches!(one.op, PUSH | CALL | RET) || !is_stack_pointer(one) {
        return false;
    }
    let by = &one.ops[1];
    let small = one.n > 1 && by.kind == IMM && match one.op {
        AND => by.value as i32 >> 16 == -1,
        ADD | SUB => (by.value as i32 as i64).abs() < NULL_RANGE,
        _ => false,
    };
    !small
}

fn is_stack_pointer(one: &Ins) -> bool {
    one.n > 0 && one.ops[0].kind == REG && one.ops[0].reg == 4 && one.ops[0].size >= 2
}

/// How far a block's accesses reach by the stack pointer it is entered with, and after the
/// pointer is moved; where it leaves the pointer.
#[derive(Clone, Copy)]
struct StackWindow {
    reset: bool,
    before: [i64; 2],
    after: [i64; 2],
    left: i64,
}

fn stack_window(code: &[Ins]) -> Option<StackWindow> {
    let mut values = Values::new();
    let mut entry = values.sym[4];
    let mut reach = [0i64; 2];
    let mut out = StackWindow { reset: false, before: [0; 2], after: [0; 2], left: 0 };
    for one in code {
        for operand in &one.ops[..one.n as usize] {
            if operand.on_stack() {
                let from = values.delta[4] + operand.disp();
                reach = [reach[0].min(from), reach[1].max(from + operand.size as i64)];
            }
        }
        let (sym, delta) = (values.sym[4], values.delta[4]);
        if one.op != HLT {
            values.effect(one);
        }
        if !matches!(one.op, PUSH | POP | CALL | RET) && !is_stack_pointer(one) {
            values.sym[4] = sym;
            values.delta[4] = delta;
        }
        if moves_stack_anywhere(one) {
            if !out.reset {
                out.before = reach;
                reach = [0; 2];
                out.reset = true;
            }
            values.fresh();
            entry = values.sym[4];
            continue;
        }
        if values.sym[4] != entry {
            return None;
        }
        reach = [reach[0].min(values.delta[4]), reach[1].max(values.delta[4])];
    }
    if out.reset {
        out.after = reach;
    } else {
        out.before = reach;
    }
    out.left = values.delta[4];
    Some(out)
}

/// The record a block's last flags are kept as.
fn record_at_end(code: &[Ins]) -> Option<Record> {
    let one = code.iter().rev().find(|one| one.changed() != 0)?;
    let kind = match one.op {
        ADD => flags::ADD,
        ADC => flags::ADC,
        SUB | CMP => flags::SUB,
        SBB => flags::SBB,
        AND | OR | XOR | TEST => flags::LOGIC,
        INC => flags::INC,
        DEC => flags::DEC,
        NEG => flags::NEG,
        _ => return None,
    };
    Some(Record::new(kind, one.size))
}

/// The most instructions a region is taken with. The JavaScript goes on without a window plan
/// once the planner's tables pass 256 KB; a region of 515 instructions and 257 blocks takes 83,
/// so one of these stays short of it.
const CODE_MOST: usize = 1024;

/// Room in a function for the ways out, the fix-ups and the marks a region may need.
fn rows_for(region: &Region) -> usize {
    let code: usize = region.blocks.items().iter().map(|block| block.count as usize).sum();
    16 * code + 16 * region.blocks.len() + 4 * region.table_entries.n + 1024
}

impl<'a> Emitter<'a> {
    fn new(arena: &'a mut Arena, sited: Region, is_sited: bool, index: Index, ram_size: u32)
        -> Self
    {
        let returns = returns_of(arena, &sited, &index);
        let edges = Edges::over(arena, &sited, index, &returns);
        let layout = lay_out(arena, &sited, edges);
        let count = sited.blocks.len();
        let mut region = sited;
        if layout.reordered {
            region.blocks = arena.room(count);
            for i in 0..count {
                region.blocks[i] = sited.blocks[layout.edges.order[i]];
            }
        }
        let sources = describe_accesses(arena, &region);
        let heads = if layout.looped { layout.loops } else { T::none() };
        let plan = plan_windows(arena, &region,
            Asked { sources, edges: Some(&layout.edges), heads });
        let owed_in = owed_into(arena, &region, &layout.edges);
        let (live_in, live_after) = plan_flags(arena, &region, &layout.edges, &sources);
        let has_fixed = region.blocks.items().iter().any(|block| region.code(block).iter()
            .any(|one| one.ops.iter().any(|operand| operand.kind == MEM && operand.base < 0
                && operand.index < 0)));
        let (copy_index, copies) = copies_of(arena, &layout, count);
        let tables = RAM_BASE + ram_size;
        let why = if plan.past { (Why::Room, 0) } else { (Why::Emitted, 0) };
        Emitter {
            module: Module::new(arena),
            why,
            ram_base: RAM_BASE,
            ram_size,
            tables,
            mmu: tables + MMU,
            region,
            is_sited,
            returns,
            layout,
            sources,
            plans: [plan; 2],
            live_in,
            live_after,
            owed_in,
            copy_index,
            copies,
            has_fixed,
            open_at: T::over(core::ptr::addr_of_mut!(OPEN_AT) as *mut u16, name::COUNT),
            copy_function: false,
            b: Body::none(),
            locals: Vek::none(),
            lazy: [-1; lazy::COUNT],
            byte_locals: [-1; 4],
            controls: Vek::none(),
            guard_at: -1,
            deferred: Vek::none(),
            exits: Vek::none(),
            fixed_frames: Vek::none(),
            stack_delta: -1,
            uses_stack_delta: false,
            stack_rebased: false,
            stack_low: 0,
            stack_high: 0,
            stack_proofs: T::none(),
            proof_count: 0,
            stack_reached: T::none(),
            stack_offset: T::none(),
            tested_once: T::none(),
            count_in: T::none(),
            ends: T::none(),
            ranges: Vek::none(),
            pairing: None,
            copying: false,
            copy_at: -1,
            last_emitted: -1,
            dispatched_again: false,
            block_index: 0,
            block_retired: 0,
            block_carried: 0,
            block_depth: 0,
            at: 0,
            current: 0,
            flags_after_of: -1,
            flags_after: ARITH_FLAGS | DF,
            pending: None,
            hint: None,
            result_owed: None,
            owes_result: false,
            owed_bytes: 0,
            held_bytes: 0,
            owing: false,
            dead: false,
            stale_check: false,
            self_loop: false,
            noted: -1,
            armed: -1,
            stack_next: false,
            fixed_next: -1,
            mem_plan: MemPlan::None,
            slot: 0,
            access_used: false,
            streams: LoopPlan { slots: T::none(), streams: Vek::none(), turns: 0 },
            instructions: 0,
            loops: 0,
            folds: 0,
            relaxed: Vek::none(),
            arena,
        }
    }

    /// The region is the other emitter's: the first reason stands, and the function is written
    /// to its end all the same.
    pub fn nope(&mut self, why: Why, detail: u32) {
        if self.why.0 == Why::Emitted {
            self.why = (why, detail);
        }
    }

    /// Readies a function's own state: the region's, or its loops' blocks' (`copies`).
    fn begin(&mut self, copies: bool) {
        let count = self.region.blocks.len();
        let rows = rows_for(&self.region);
        self.copy_function = copies;
        self.b = Body::new(self.arena, 64 * rows, rows);
        self.locals = self.arena.list(4096);
        LOCALS.iter().for_each(|&kind| { self.locals.push(kind); });
        self.lazy = [-1; lazy::COUNT];
        self.byte_locals = [-1; 4];
        self.controls = self.arena.list(4 * count + 64 + self.region.table_entries.n);
        self.guard_at = -1;
        self.deferred = self.arena.list(rows);
        self.exits = self.arena.list(rows);
        self.fixed_frames = self.arena.list(1024);
        self.stack_delta = -1;
        self.uses_stack_delta = false;
        self.stack_proofs = self.arena.table(count, false);
        self.proof_count = 0;
        self.stack_low = 0;
        self.stack_high = 0;
        self.stack_rebased = !self.bounded_stack();
        self.tested_once = self.arena.table(count, -1);
        self.count_in = self.arena.table(count, 0);
        self.ends = self.arena.table(count, None);
        self.ranges = self.arena.list(count + 2);
        self.pairing = None;
        self.copying = false;
        self.copy_at = -1;
        self.last_emitted = -1;
        self.dispatched_again = false;
        self.block_retired = 0;
        self.block_carried = 0;
        self.block_depth = 0;
        self.block_index = 0;
        self.current = self.region.blocks[0].first;
        self.flags_after_of = -1;
        self.flags_after = ARITH_FLAGS | DF;
        self.pending = None;
        self.hint = None;
        self.result_owed = None;
        self.owed_bytes = 0;
        self.held_bytes = 0;
        self.owing = false;
        self.dead = false;
        self.stale_check = false;
        self.noted = -1;
        self.armed = -1;
        self.mem_plan = MemPlan::None;
        self.instructions = 0;
        self.loops = 0;
        self.folds = 0;
        self.relaxed = self.arena.list(256);
    }

    pub fn current(&self) -> &Ins {
        &self.region.ins.t.items()[self.current as usize]
    }

    /// The slot of the plan the current access goes by.
    pub fn selected(&self) -> Selected {
        Selected(self.slot)
    }

    pub fn new_local(&mut self, kind: u8) -> u32 {
        self.locals.push(kind) as u32 + PARAMS
    }

    pub fn lazy(&mut self, which: usize) -> u32 {
        if self.lazy[which] < 0 {
            self.lazy[which] = self.new_local(I32) as i32;
        }
        self.lazy[which] as u32
    }

    // --- The controls.

    fn mark(&mut self, id: u32) {
        let at = self.controls.push((id, self.open_at[id]));
        self.open_at[id] = at as u16 + 1;
    }

    pub fn open(&mut self, id: u32, kind: u8) {
        self.mark(id);
        self.b.block(kind);
    }

    fn open_loop(&mut self, id: u32) {
        self.mark(id);
        self.b.loops();
    }

    pub fn open_if(&mut self, id: u32, kind: u8) {
        self.mark(id);
        self.b.when(kind);
    }

    fn open_guard_of(&mut self, id: u32, kind: u8) {
        if self.guard_at < 0 {
            self.guard_at = self.controls.n as i32;
        }
        self.open_if(id, kind);
    }

    /// Opens a way seldom taken.
    pub fn open_guard(&mut self, id: u32) {
        self.open_guard_of(id, EMPTY);
    }

    /// The same, hinted as unlikely where it is not inside another.
    pub fn open_access_guard(&mut self, id: u32, kind: u8) {
        if self.guard_at < 0 {
            self.b.unlikely();
        }
        self.open_guard_of(id, kind);
    }

    pub fn close(&mut self) {
        self.controls.n -= 1;
        let (id, before) = self.controls[self.controls.n];
        self.open_at[id] = before;
        if self.controls.n as i32 == self.guard_at {
            self.guard_at = -1;
        }
        self.b.end();
    }

    pub fn depth_of(&self, id: u32) -> u32 {
        self.controls.n as u32 - self.open_at[id] as u32
    }

    fn branch(&mut self, id: u32) {
        let depth = self.depth_of(id);
        self.b.br(depth);
    }

    // --- The registers.

    /// A register's local, a low byte kept apart from it put back first.
    pub fn register(&mut self, r: i8) -> u32 {
        if self.owed_bytes >> r & 1 != 0 {
            self.pay_byte(r);
        }
        local::REG + r as u32
    }

    pub fn has_byte(&self, r: i8) -> bool {
        (self.owed_bytes | self.held_bytes) >> r & 1 != 0
    }

    pub fn byte_local(&mut self, r: i8) -> u32 {
        if self.byte_locals[r as usize] < 0 {
            self.byte_locals[r as usize] = self.new_local(I32) as i32;
        }
        self.byte_locals[r as usize] as u32
    }

    fn pay_byte(&mut self, r: i8) {
        let whole = local::REG + r as u32;
        let byte = self.byte_local(r);
        self.b.get(whole).i32(!0xff).op(op::AND).get(byte).op(op::OR).set(whole);
        if self.controls.n == self.block_depth {
            self.owed_bytes &= !(1 << r);
            self.held_bytes |= 1 << r;
        }
    }

    fn pay_bytes(&mut self) {
        for r in 0..4 {
            if self.owed_bytes >> r & 1 != 0 {
                self.pay_byte(r);
            }
        }
    }

    fn take_byte(&mut self, r: i8) {
        self.b.get(local::REG + r as u32).i32(0xff).op(op::AND);
        let byte = self.byte_local(r);
        self.b.set(byte);
        if self.controls.n == self.block_depth {
            self.held_bytes |= 1 << r;
        }
    }

    fn owed_at(&self, label: usize) -> u8 {
        if self.owed_in.len() == 0 { 0 } else { self.owed_in[label] }
    }

    /// Leaves the low bytes as the block at `label` is entered with them.
    fn bring_bytes(&mut self, label: usize) {
        let wanted = self.owed_at(label);
        for r in 0..4 {
            let bit = 1 << r;
            if wanted & bit != 0 && !self.has_byte(r) {
                self.take_byte(r);
            } else if wanted & bit == 0 && self.owed_bytes & bit != 0 {
                self.pay_byte(r);
            }
        }
    }

    fn start_bytes(&mut self, index: usize) {
        self.owed_bytes = self.owed_at(index);
        self.held_bytes = 0;
    }

    // --- The frames.

    pub fn stack_delta(&mut self) -> u32 {
        if self.stack_delta < 0 {
            self.stack_delta = self.new_local(I32) as i32;
        }
        self.stack_delta as u32
    }

    fn load_stack_delta(&mut self) {
        if !self.stack_rebased {
            self.defer(Fix::Delta);
            let delta = self.stack_delta();
            self.b.touch(delta, 3);
        }
    }

    pub fn fixed_frame_delta(&mut self, address: u32, size: u8) -> i32 {
        let frame = address >> 16;
        let held = self.fixed_frames.items().iter().position(|fixed| fixed.frame == frame);
        let at = held.unwrap_or_else(|| {
            let (local, pages) = (self.new_local(I32), self.arena.list(16));
            self.fixed_frames.push(Fixed { frame, local, pages })
        });
        for page in [address >> 12, (address + (size as u32 - 1)) >> 12] {
            if !self.fixed_frames[at].pages.items().contains(&page) {
                self.fixed_frames[at].pages.push(page);
            }
        }
        self.fixed_frames[at].local as i32
    }

    // --- The function.

    /// Emits the region's function, `copies` the one its loops' blocks are entered through, or
    /// that one; answers its index.
    fn emit_function(&mut self, copies: Option<u32>) -> u32 {
        let copy = self.copies.len() > 0 && copies.is_none();
        self.begin(copy);
        let count = self.region.blocks.len();
        if let Some(copies) = copies {
            self.plans[REGION_PLAN].reset_locals();
            self.b.get(local::LABEL).i32(2 * count as i32).op(op::GE_U);
            self.open_guard(name::ANY);
            (0..PARAMS).for_each(|param| { self.b.get(param); });
            self.b.return_call(copies);
            self.close();
        }
        self.b.place();
        self.prologue();
        self.defer(Fix::Open);
        self.open(name::OUT, EMPTY);
        self.open(name::EMPTIED, EMPTY);
        self.check_frames();
        let dispatch = self.b.place();
        self.open_loop(name::DISPATCH);
        if !copy {
            self.plan_tested_once();
            self.plan_counts();
        }
        self.open(name::LOST, EMPTY);
        self.emit_range(0, count as i32 - 1, false);
        self.close();
        self.b.i32(0).i32(self.region.entry as i32).at(STORE, EIP);
        self.b.byte(0);
        self.close();
        if !self.dispatched_again {
            self.b.bytes[dispatch] = 0x02;
        }
        self.close();
        self.clear_record();
        self.close();
        self.defer(Fix::Tails);
        self.defer(Fix::Store);
        self.store_ip();
        self.b.place();
        self.b.get(local::T0);
        self.fill_deferred();
        let locals = self.locals;
        self.module.function(self.arena, locals.items(), self.b)
    }

    fn defer(&mut self, fix: Fix) {
        let at = self.b.place();
        self.deferred.push((at as u32, fix));
    }

    fn prologue(&mut self) {
        let used = (self.tables + USED
            + (self.region.entry.wrapping_mul(0x9e3779b1) >> 14)) as i32;
        self.b.i32(used).at(LOAD_8U, 0).i32(1).op(op::AND).op(op::EQZ).when(EMPTY);
        self.b.i32(used).i32(used).at(LOAD_8U, 0).i32(1).op(op::OR).at(STORE_8, 0).end();
        self.b.i32(1).global_set(0);
        self.defer(Fix::LoadRecord);
        self.defer(Fix::LoadRegisters);
        self.load_stack_delta();
        self.defer(Fix::Frames);
        self.b.i32(0).set(local::MMX_TOUCHED).i32(0).set(local::STALE);
        let owed = self.owed_in.items().iter().fold(0, |all, &owed| all | owed);
        for r in 0..4 {
            if owed >> r & 1 != 0 {
                self.take_byte(r);
            }
        }
    }

    /// Tests, where the stack pointer was put elsewhere, that its frame serves what follows.
    fn check_stack(&mut self, next: u64) {
        if self.stack_low == 0 && self.stack_high == 0 {
            return;
        }
        self.defer(Fix::StackProof);
        self.open_guard(name::ANY);
        self.exit_at(next, exit::UNTRANSLATED, STACK_FRAME_MISS);
        self.close();
    }

    /// Tests, as the function is entered, that the frames it assumes serve it.
    fn check_frames(&mut self) {
        let stack = !self.stack_rebased && (self.stack_low != 0 || self.stack_high != 0);
        if stack && self.has_fixed {
            let vector = self.lazy(lazy::FRAME_MISS);
            self.b.i32(STACK_FRAME_MISS as i32).i32(FIXED_FRAME_MISS as i32).i32(0);
            self.defer(Fix::Fixed);
            self.b.op(op::SELECT);
            self.defer(Fix::StackEntry);
            self.b.op(op::SELECT).tee(vector);
            self.open_guard(name::ANY);
            self.exit_frame_entry(0, Pushed::Vector(vector));
            self.close();
            return;
        }
        for (asked, fix, vector) in [(stack, Fix::StackEntry, STACK_FRAME_MISS),
            (self.has_fixed, Fix::Fixed, FIXED_FRAME_MISS)] {
            if asked {
                self.defer(fix);
                self.open_guard(name::ANY);
                self.exit_frame_entry(vector, Pushed::Nothing);
                self.close();
            }
        }
    }

    /// A value a block, as a table by the labels the function is entered with.
    fn by_label(&mut self, of: T<i32>) -> T<i32> {
        let count = self.region.blocks.len();
        if self.copy_function {
            let mut table = self.arena.table(2 * count + self.copies.len(), 0);
            for i in 0..self.copies.len() {
                table[2 * count + i] = of[self.copies[i]];
            }
            return table;
        }
        let mut table = self.arena.table(count, 0);
        for i in 0..count {
            table[i] = if self.entered(i) { of[i] } else { 0 };
        }
        table
    }

    /// Leaves for the block the label names, nothing of it run.
    fn exit_frame_entry(&mut self, vector: u32, pushed: Pushed) {
        let count = self.region.blocks.len();
        let entry = self.region.entry;
        let mut case_of = self.arena.table(count, 0);
        let mut deltas = self.arena.table(count + 1, 0);
        let mut used = 0;
        for i in 0..count {
            // Blocks lie in the labels' order: each is its own case.
            let start = self.region.blocks[i].start;
            if start != entry as u64 {
                deltas[used] = guest_of(start).wrapping_sub(entry) as i32;
                used += 1;
                case_of[i] = used as i32;
            }
        }
        let table = self.by_label(case_of);
        entry_switch(self.arena, &mut self.b, table, deltas, used);
        self.b.i32(entry as i32).op(op::ADD).set(local::EIP);
        self.charge();
        self.exit_with_kind(exit::UNTRANSLATED, vector, ARITH_FLAGS, pushed);
    }

    fn store_ip(&mut self) {
        for offset in [EIP, PREVIOUS_IP] {
            self.b.i32(0).get(local::EIP).at(STORE, offset);
        }
        self.b.i32(0).i32(0).at(LOAD, COUNTER).i32(0).at(LOAD, ORIGIN).op(op::ADD)
            .get(local::BUDGET).op(op::SUB).at(STORE, COUNTER);
    }

    // --- What was put off till the whole was known.

    fn fill_deferred(&mut self) {
        let mut main = self.b;
        let tails = self.exit_tails();
        let shared = if tails.n > 0 { tails.n as u32 + 1 } else { 0 };
        let windows = self.plan_fixup_locals();
        let marks = main.hints.n + main.calls.n + self.deferred.n + 256;
        let room = main.size + 64 * self.deferred.n + 128 * self.region.blocks.len()
            + 4096 + 128 * self.fixed_frames.n;
        self.b = Body::new(self.arena, room, marks);
        for k in 0..self.deferred.n {
            let (at, fix) = self.deferred[k];
            if let Fix::Exit(row) = fix {
                let out = self.exits[row];
                self.b.span(&mut main, out.at as usize);
                if out.link > 0 {
                    self.b.br(out.depth + out.link as u32);
                } else {
                    self.b.i32(out.code as i32).set(local::T0);
                    self.b.br(if out.emptied { out.depth - 1 } else { out.depth });
                }
                continue;
            }
            self.b.span(&mut main, at as usize);
            match fix {
                Fix::Exit(_) => {}
                Fix::StackEntry => self.fill_stack_check(windows.as_ref()),
                Fix::StackProof => self.fill_stack_check(None),
                Fix::Fixed if self.fixed_frames.n > 0 => {
                    let bits = self.lazy(lazy::FIXED_BITS);
                    self.b.get(bits);
                }
                Fix::Fixed => {
                    self.b.i32(0);
                }
                Fix::Frames => self.fill_frames(),
                Fix::Delta => self.fill_stack_delta(),
                Fix::Open => (0..shared).for_each(|_| { self.b.byte(0x02).byte(EMPTY); }),
                Fix::Tails => self.fill_tails(&tails),
                Fix::LoadRecord => self.fill_load(&main, true),
                Fix::LoadRegisters => self.fill_load(&main, false),
                Fix::Store => self.fill_store(&main),
            }
        }
        let end = main.size;
        self.b.span(&mut main, end);
    }

    fn fill_tails(&mut self, tails: &Vek<Tail>) {
        let count = tails.n as u32;
        if count == 0 {
            return;
        }
        self.b.br(count);
        for k in 0..count {
            let tail = tails[k];
            self.b.byte(0x0b);
            if tail.emptied {
                self.clear_record();
            }
            self.b.i32(tail.code as i32).set(local::T0);
            if k + 1 < count {
                self.b.br(count - 1 - k);
            }
        }
        self.b.byte(0x0b);
    }

    fn fill_load(&mut self, main: &Body, record: bool) {
        if !record {
            for r in 4..8 {
                if main.uses(local::REG + r) {
                    self.b.i32(0).at(LOAD, 4 * r).set(local::REG + r);
                }
            }
            return;
        }
        for (local, offset) in RECORD {
            if main.uses(local) {
                self.b.i32(0).at(LOAD, FLAG_RECORD + offset).set(local);
            }
        }
        if main.uses(local::FLAGS) {
            self.b.i32(0).at(LOAD, EFLAGS).set(local::FLAGS);
        }
    }

    fn fill_store(&mut self, main: &Body) {
        for r in 0..8 {
            if r < 4 || main.writes(local::REG + r) {
                self.b.i32(0).get(local::REG + r).at(STORE, 4 * r);
            }
        }
        for (local, offset) in RECORD {
            if main.writes(local) {
                self.b.i32(0).get(local).at(STORE, FLAG_RECORD + offset);
            }
        }
        if main.writes(local::FLAGS) {
            self.b.i32(0).get(local::FLAGS).at(STORE, EFLAGS);
        }
    }

    fn fill_stack_delta(&mut self) {
        if !self.uses_stack_delta {
            return;
        }
        let delta = self.stack_delta();
        self.b.get(local::REG + 4).i32(1).op(op::SUB).i32(16).op(op::SHR_U).i32(2).op(op::SHL)
            .at(LOAD, self.mmu).i32(!0xffff).op(op::AND).set(delta);
    }

    fn fill_frames(&mut self) {
        let bits = self.lazy(lazy::FIXED_BITS);
        self.b.i32(0).set(bits);
        for k in 0..self.fixed_frames.n {
            let Fixed { frame, local, pages } = self.fixed_frames[k];
            self.b.i32(4 * frame as i32).at(LOAD, self.mmu).set(local);
            self.fixed_frame_miss(local, pages.items());
            self.b.get(bits).op(op::OR).set(bits);
            self.b.get(local).i32(!0xffff).op(op::AND).set(local);
        }
    }

    /// The locals the fills need, and the entries' stack windows.
    fn plan_fixup_locals(&mut self) -> Option<Windows> {
        let mut windows = None;
        for k in (0..self.deferred.n).rev() {
            let fix = self.deferred[k].1;
            if fix == Fix::Frames || fix == Fix::Fixed && self.fixed_frames.n > 0 {
                self.lazy(lazy::FIXED_BITS);
            }
            if matches!(fix, Fix::StackEntry | Fix::StackProof) && self.uses_stack_delta {
                if fix == Fix::StackEntry {
                    let entries = self.entry_windows();
                    if entries.count > 1 {
                        self.lazy(lazy::STACK_MISSED);
                    }
                    windows = Some(entries);
                }
                self.lazy(lazy::STACK_LIMIT);
            }
        }
        windows
    }

    fn entry_windows(&mut self) -> Windows {
        let n = self.region.blocks.len();
        let window_of = self.arena.table(n, 0);
        let (below, above) = (self.arena.table(n, 0), self.arena.table(n, 0));
        let mut out = Windows { below, above, labels: window_of, count: 0, reach: 0 };
        let span = self.stack_high - self.stack_low;
        for i in 0..n {
            let (mut low, mut high) = (span, span);
            if self.stack_reached[i] {
                low = self.stack_offset[i] - self.stack_low;
                high = self.stack_high - self.stack_offset[i];
            }
            let mut k = 0;
            while k < out.count && (out.below[k] != low || out.above[k] != high) {
                k += 1;
            }
            if k == out.count {
                out.below[k] = low;
                out.above[k] = high;
                out.reach = out.reach.max(low).max(high);
                out.count += 1;
            }
            out.labels[i] = k as i32;
        }
        out.labels = self.by_label(window_of);
        out
    }

    /// Pushes whether the stack's frame may not serve every access the region makes by the
    /// pointer: the pointer as the function is entered (`windows`), or as it was just put.
    fn fill_stack_check(&mut self, windows: Option<&Windows>) {
        if !self.uses_stack_delta {
            self.b.i32(0);
            return;
        }
        let (low, high) = (-self.stack_low, self.stack_high);
        let reach = windows.map_or(low.max(high), |windows| windows.reach);
        let quick = reach <= STACK_SLACK;
        if quick {
            self.b.get(local::REG + 4).i32(0).at(LOAD, STACK_SAFE).op(op::SUB);
            self.b.i32(0).at(LOAD, STACK_ROOM).op(op::GT_U).when(I32);
        }
        self.stack_bounds(windows, low, high);
        if quick {
            self.b.otherwise().i32(0).end();
        }
    }

    fn stack_bounds(&mut self, windows: Option<&Windows>, low: i32, high: i32) {
        let Some(windows) = windows else {
            self.leaves_stack(low, high);
            return;
        };
        if windows.count == 1 {
            self.leaves_stack(windows.below[0], windows.above[0]);
            return;
        }
        let missed = self.lazy(lazy::STACK_MISSED);
        for _ in 0..=windows.count {
            self.b.block(EMPTY);
        }
        self.b.get(local::LABEL).br_table(windows.labels.items(), 0);
        for i in 0..windows.count {
            self.b.end();
            self.leaves_stack(windows.below[i], windows.above[i]);
            self.b.set(missed).br((windows.count - 1 - i) as u32);
        }
        self.b.end().get(missed);
    }

    fn leaves_stack(&mut self, below: i32, above: i32) {
        let limit = self.lazy(lazy::STACK_LIMIT);
        self.b.i32(0).at(LOAD, STACK_HI).i32(0).at(LOAD, STACK_LO).op(op::SUB)
            .i32(below.wrapping_add(above)).op(op::SUB).tee(limit).i32(0).op(op::LT_S);
        self.b.get(local::REG + 4).i32(below).op(op::SUB).i32(0).at(LOAD, STACK_LO).op(op::SUB)
            .get(limit).op(op::GT_U).op(op::OR);
    }

    /// Groups the ways out by their code: one that enough of them share is written once, after
    /// the function's body.
    fn exit_tails(&mut self) -> Vek<Tail> {
        let mut groups: Vek<Tail> = self.arena.list(self.exits.n);
        for row in 0..self.exits.n {
            let Out { code, emptied, .. } = self.exits[row];
            let at = groups.items().iter().position(|tail| tail.code == code
                && tail.emptied == emptied).unwrap_or_else(|| {
                    groups.push(Tail { code, emptied, head: -1, ways: 0 })
                });
            self.exits[row].link = groups[at].head;
            groups[at].head = row as i32;
            groups[at].ways += 1;
        }
        let mut tails: Vek<Tail> = self.arena.list(groups.n);
        for _ in 0..groups.n {
            let mut at = 0;
            for other in 1..groups.n {
                if groups[other].ways > groups[at].ways {
                    at = other;
                }
            }
            let tail = groups[at];
            let own = if tail.code < 64 { 4 } else { 5 } + if tail.emptied { 11 } else { 0 };
            let share = (tail.ways - 1) * own - 6 >= 10;
            if share {
                tails.push(tail);
            }
            groups[at].ways = -1;
            let mut row = tail.head;
            while row >= 0 {
                let next = self.exits[row].link;
                self.exits[row].link = if share { tails.n as i32 } else { 0 };
                row = next;
            }
        }
        tails
    }

    // --- The stack's window.

    /// Finds how far the region reaches by the stack pointer it is entered with; false where
    /// that has no bound.
    fn bounded_stack(&mut self) -> bool {
        let count = self.region.blocks.len();
        self.stack_reached = self.arena.table(count, false);
        self.stack_offset = self.arena.table(count, 0);
        let mut windows: T<Option<StackWindow>> = self.arena.table(count, None);
        let mut order: Vek<i32> = self.arena.list(count);
        loop {
            match self.stack_offsets(&mut windows, &order) {
                Reach::Bounded => return true,
                Reach::Unbounded => return false,
                Reach::Conflict(at) if self.stack_proofs[at] => return false,
                Reach::Conflict(at) => {
                    self.stack_proofs[at] = true;
                    order.push(at);
                    self.proof_count += 1;
                }
            }
        }
    }

    fn stack_offsets(&mut self, windows: &mut T<Option<StackWindow>>, order: &Vek<i32>) -> Reach {
        let count = self.region.blocks.len();
        let (mut lowest, mut highest) = (0, 0);
        self.stack_reached.fill(false);
        let mut walk = StackWalk { heads: self.arena.table(count, 0),
            rows: self.arena.list(8 * count + 64), pending: 0 };
        // Row 0 is none.
        walk.rows.push(Way { block: 0, from: 0, offset: 0, head: 0, pending: 0 });
        let entry = self.layout.edges.get(self.region.entry as u64);
        if !self.stack_proofs[entry] {
            self.walk_to(&mut walk, entry, -1, 0);
        }
        for &proof in order.items() {
            self.walk_to(&mut walk, proof, count as i32 + proof, 0);
        }
        while walk.pending != 0 {
            let way = walk.rows[walk.pending];
            walk.pending = way.pending;
            let at = way.block;
            if windows[at].is_none() {
                windows[at] = stack_window(self.region.code(&self.region.blocks[at]));
            }
            let Some(window) = windows[at] else {
                return Reach::Unbounded;
            };
            let offset = way.offset as i64;
            lowest = lowest.min(offset + window.before[0]).min(window.after[0]);
            highest = highest.max(offset + window.before[1]).max(window.after[1]);
            let origin = if window.reset { at } else { way.from };
            let moved = if window.reset { 0 } else { offset } + window.left;
            if moved as i32 as i64 != moved {
                return Reach::Unbounded;
            }
            let ways = self.layout.successors;
            for m in ways.of(at as usize) {
                let index = ways.to[m];
                if self.stack_proofs[index] {
                    continue;
                }
                if walk.rows.n == walk.rows.t.len() {
                    self.nope(Why::Room, 0);
                    return Reach::Unbounded;
                }
                if !self.walk_to(&mut walk, index, origin, moved as i32) {
                    return Reach::Conflict(index);
                }
            }
        }
        self.stack_low = lowest as i32;
        self.stack_high = highest as i32;
        Reach::Bounded
    }

    /// Notes a way to a block with the pointer so far from where it was proved; false where it
    /// was reached from there with another distance.
    fn walk_to(&mut self, walk: &mut StackWalk, block: i32, from: i32, offset: i32) -> bool {
        let head = walk.heads[block];
        let mut at = head;
        while at != 0 {
            let way = &walk.rows[at];
            if way.from == from {
                return way.offset == offset;
            }
            at = way.head;
        }
        if head == 0 {
            self.stack_offset[block] = offset;
            self.stack_reached[block] = true;
        }
        let at = walk.rows.push(Way { block, from, offset, head, pending: walk.pending }) as i32;
        walk.heads[block] = at;
        walk.pending = at;
        true
    }

    // --- The flags.

    fn push_record(&mut self) {
        self.b.get(local::KIND).get(local::RES).get(local::OP1).get(local::OP2).get(local::CIN)
            .get(local::FLAGS).call(MATERIALISE);
        self.folds += 1;
        self.b.set(local::FLAGS).i32(0).set(local::KIND);
    }

    /// Folds the record into the flags word.
    pub fn materialise(&mut self) {
        if self.pending.is_some_and(|record| record.kind == flags::EAGER) {
            return;
        }
        let unknown = self.pending.is_none();
        if unknown {
            self.b.get(local::KIND);
            self.open_if(name::ANY, EMPTY);
        }
        self.push_record();
        if unknown {
            self.close();
        }
        self.pending = Some(Record::EAGER);
    }

    fn carry_from(&mut self, record: Record) {
        self.b.get(local::FLAGS).i32(!(CF as i32)).op(op::AND);
        emit_flag(&mut self.b, record, CF);
        self.b.op(op::OR).set(local::FLAGS);
    }

    /// Puts the carry in the flags word, where a record that keeps it there is to follow.
    pub fn carry_into_word(&mut self) {
        let Some(pending) = self.pending else {
            let hint = self.block_hint().filter(|hint| eager_flags_of(hint.kind) & CF == 0);
            if let Some(hint) = hint {
                self.b.get(local::KIND).i32(hint.code()).op(op::EQ);
                self.open_if(name::ANY, EMPTY);
                self.carry_from(hint);
                self.b.otherwise();
                self.unknown_carry_into_word();
                self.close();
            } else {
                self.unknown_carry_into_word();
            }
            return;
        };
        if eager_flags_of(pending.kind) & CF == 0 {
            self.carry_from(pending);
        }
    }

    fn unknown_carry_into_word(&mut self) {
        use local::{CIN, KIND, OP1, OP2, RES, T2};
        self.b.get(KIND).i32(2).op(op::SHR_U).set(T2);
        self.b.i32(CARRY_IN_WORD).get(T2).op(op::SHR_U).i32(1).op(op::AND).op(op::EQZ);
        self.open_if(name::ANY, EMPTY);
        self.b.get(T2).i32(flags::FCMP as i32).op(op::EQ);
        self.open_if(name::ANY, EMPTY);
        self.push_record();
        self.b.otherwise();
        let b = &mut self.b;
        b.get(local::FLAGS).i32(!(CF as i32)).op(op::AND);
        for (kind, a, c, with) in [(flags::SUB, OP1, OP2, flags::SBB),
            (flags::ADD, RES, OP1, flags::ADC)] {
            b.get(T2).i32(kind as i32).op(op::SUB).i32(2).op(op::LT_U);
            b.get(a).get(c).op(op::LT_U).get(a).get(c).op(op::EQ).get(CIN).op(op::AND)
                .get(T2).i32(with as i32).op(op::EQ).op(op::AND);
            b.op(op::OR).op(op::AND);
        }
        b.op(op::OR).get(T2).i32(flags::NEG as i32).op(op::EQ);
        b.get(OP2).i32(0).op(op::NE).op(op::AND).op(op::OR).op(op::OR).set(local::FLAGS);
        self.close();
        self.close();
    }

    /// The record the block is most likely entered with.
    fn block_hint(&mut self) -> Option<Record> {
        if let Some(hint) = self.hint {
            return hint;
        }
        let index = self.block_index as i32;
        let ways = self.layout.edges.hints(self.arena);
        let of = ways.of(self.block_index);
        let before = ways.to.items()[of.clone()].iter().filter(|&&i| i < index)
            .find_map(|&i| self.ends[i].filter(|end| end.kind != flags::EAGER));
        let hint = before.or_else(|| ways.to.items()[of].iter().filter(|&&i| i >= index)
            .find_map(|&i| record_at_end(self.region.code(&self.region.blocks[i]))));
        self.hint = Some(hint);
        hint
    }

    pub fn push_flag(&mut self, flag: u32) {
        self.push_read(flag, false);
    }

    fn push_condition(&mut self, cc: u32) {
        if self.result_owed.is_some() && cc >> 1 == 2
            && self.pending.is_some_and(|record| record.kind == flags::SUB) {
            self.b.get(local::OP1).get(local::OP2).op(if cc & 1 == 0 { op::EQ } else { op::NE });
            return;
        }
        self.push_read(cc, true);
    }

    fn push_read(&mut self, what: u32, condition: bool) {
        let read = if condition { emit_condition } else { emit_flag };
        if self.pending.is_none() {
            if let Some(hint) = self.block_hint() {
                self.b.get(local::KIND).i32(hint.code()).op(op::EQ);
                self.open_if(name::ANY, I32);
                read(&mut self.b, hint, what);
                self.b.otherwise();
                self.push_record();
                read(&mut self.b, Record::EAGER, what);
                self.close();
                return;
            }
            self.materialise();
        }
        let record = self.pending.unwrap_or(Record::EAGER);
        read(&mut self.b, record, what);
    }

    pub fn record(&mut self, kind: u8, size: u8) {
        let record = Record::new(kind, size);
        self.b.tee(local::RES).i32(record.code()).set(local::KIND);
        self.pending = Some(record);
    }

    fn clear_record(&mut self) {
        for (local, _) in RECORD {
            self.b.i32(0).set(local);
        }
    }

    /// Whether a block's last compare may leave its result unwritten: its branch reads the
    /// operands.
    fn owes_to(&self, block: &Block) -> bool {
        const ANSWER: u32 = 1 << 1 | 1 << 2 | 1 << 3 | 1 << 6 | 1 << 7;
        block.exit.kind == Kind::Jcc
            && ANSWER >> (self.region.ins[block.first + block.count - 1].cc >> 1) & 1 != 0
    }

    pub fn owe_result(&mut self, size: u8) {
        let record = Record::new(flags::SUB, size);
        self.b.i32(record.code()).set(local::KIND);
        self.pending = Some(record);
        self.result_owed = Some(size);
    }

    fn pay_result(&mut self) {
        if let Some(size) = self.result_owed {
            self.b.get(local::OP1).get(local::OP2).op(op::SUB);
            self.mask(size);
            self.b.set(local::RES);
        }
    }

    fn pay_result_for(&mut self, eip: u64) {
        if self.flags_live_at(eip) & ARITH_FLAGS != 0 {
            self.pay_result();
        }
    }

    pub fn or_flag(&mut self, flag: u32) {
        self.b.i32(flag as i32).op(op::MUL).get(local::FLAGS).op(op::OR).set(local::FLAGS);
    }

    // --- The blocks.

    /// A block that is a loop by itself.
    fn loops_onto_itself(&self, index: usize) -> bool {
        let block = &self.region.blocks[index];
        block.exit.kind == Kind::Jcc && self.region.targets(block)[0] == block.start
    }

    fn entry_label(&self, index: usize) -> i32 {
        let at = if self.copy_index.len() > 0 { self.copy_index[index] } else { 0 };
        if at > 0 { 2 * self.region.blocks.len() as i32 + at - 1 } else { index as i32 }
    }

    fn copied(&self, index: i32) -> i32 {
        if self.copy_index.len() > 0 { self.copy_index[index] } else { 0 }
    }

    /// Whether the function's dispatch enters a block.
    fn entered(&self, index: usize) -> bool {
        let at = self.copied(index as i32);
        if self.copy_function { at > 0 } else { !interior(at) }
    }

    /// Whether a loop's turn is written twice: small, with no loop of its own.
    fn pairs(&self, lo: i32, hi: i32) -> bool {
        if self.copy_function || self.copying || hi <= lo || self.copied(lo) == ENTERED
            || self.entry_tested(lo) {
            return false;
        }
        let mut instructions = 0;
        for i in lo..=hi {
            let block = &self.region.blocks[i];
            instructions += block.count as usize;
            if i > lo && self.layout.loops[i] >= 0
                || !matches!(block.exit.kind, Kind::Fallthrough | Kind::Jump | Kind::Jcc)
                || self.loops_onto_itself(i as usize) {
                return false;
            }
            for &target in self.region.targets(block) {
                let at = self.layout.edges.get(target);
                if at > lo && at <= hi && at <= i {
                    return false;
                }
            }
        }
        instructions <= PAIRED_MAX
    }

    fn emit_paired_range(&mut self, lo: i32, hi: i32) {
        let count = (hi - lo) as usize;
        let mut first = self.arena.room(count);
        let mut second = self.arena.room(count + 1);
        for i in lo..=hi {
            second[i - lo] = Item { start: i, end: i, part: Part::Turn };
            if i > lo {
                first[i - lo - 1] = Item { start: i, end: i, part: Part::Block };
            }
        }
        let range = self.ranges.push(Range { lo, hi, looped: true, items: first });
        for i in (lo..=hi).rev() {
            self.open_tested(name::TURN, name::TURN_BEFORE, i);
        }
        for i in (lo + 1..=hi).rev() {
            self.open_tested(name::BLOCK, name::BEFORE, i);
        }
        self.pairing = Some((lo, hi, 1));
        self.emit_block(lo as usize);
        for i in lo + 1..=hi {
            self.emit_paired(i as usize);
        }
        self.pairing = Some((lo, hi, 2));
        self.ranges[range].items = second;
        for i in lo..=hi {
            self.emit_paired(i as usize);
        }
        self.pairing = None;
        self.ranges.n -= 1;
    }

    fn open_tested(&mut self, past: u32, before: u32, index: i32) {
        self.open(past + index as u32, EMPTY);
        if self.entry_tested(index) {
            self.open(before + index as u32, EMPTY);
        }
    }

    fn emit_paired(&mut self, index: usize) {
        self.close();
        if self.entry_tested(index as i32) {
            self.emit_entry_tests(index);
            self.close();
        }
        self.emit_block(index);
    }

    /// The parts of a range: its loops whole, its other blocks one by one.
    fn items_of(&mut self, lo: i32, hi: i32, looped: bool) -> T<Item> {
        if self.copy_function {
            let mut items = self.arena.room(self.copies.len());
            for k in 0..self.copies.len() {
                let start = self.copies[k];
                items[k] = Item { start, end: start, part: Part::Copy };
            }
            return items;
        }
        let mut items = self.arena.list((hi - lo + 1) as usize);
        let mut i = lo + looped as i32;
        while i <= hi {
            let end = self.layout.loops[i];
            let whole = end >= 0 && end <= hi;
            items.push(Item { start: i, end: if whole { end } else { i },
                part: if whole { Part::Loop } else { Part::Block } });
            i = if whole { end } else { i } + 1;
        }
        items.t.part(0, items.n)
    }

    fn emit_range(&mut self, lo: i32, hi: i32, looped: bool) {
        let items = self.items_of(lo, hi, looped);
        self.ranges.push(Range { lo, hi, looped, items });
        for item in items.items().iter().rev() {
            let copy = item.part == Part::Copy;
            self.open(if copy { name::COPY } else { name::BLOCK } + item.start as u32, EMPTY);
            if item.part != Part::Loop && self.entry_tested(item.start) {
                self.open(if copy { name::COPY_BEFORE } else { name::BEFORE } + item.start as u32,
                    EMPTY);
            }
        }
        if looped {
            if self.copied(lo) == ENTERED {
                self.enter_inner_loop(lo, items);
            }
            self.emit_block(lo as usize);
        } else {
            self.b.get(local::LABEL);
            let table = self.dispatch_table(items);
            let lost = self.depth_of(name::LOST);
            self.b.br_table(table.items(), lost as i32);
        }
        for k in 0..items.len() {
            let Item { start, end, part } = items[k];
            self.close();
            if part == Part::Loop {
                if start == end && self.loops_onto_itself(start as usize) {
                    self.open(name::LOOP + start as u32, EMPTY);
                } else {
                    self.open_loop(name::LOOP + start as u32);
                }
                if self.pairs(start, end) {
                    self.emit_paired_range(start, end);
                } else {
                    self.emit_range(start, end, true);
                }
                self.close();
                continue;
            }
            self.copying = part == Part::Copy;
            self.copy_at = if self.copying { self.copied(start) - 1 } else { -1 };
            if self.entry_tested(start) {
                self.emit_entry_tests(start as usize);
                self.close();
            }
            self.emit_block(start as usize);
            self.copying = false;
            self.copy_at = -1;
        }
        self.ranges.n -= 1;
    }

    /// A label of a loop inside this one goes to it, past this one's head.
    fn enter_inner_loop(&mut self, lo: i32, items: T<Item>) {
        self.b.get(local::LABEL).i32(lo).op(op::NE);
        self.open_guard(name::ANY);
        self.b.get(local::LABEL);
        let mut table = self.arena.table(self.region.blocks.len(), 0);
        for item in items.items().iter().filter(|item| item.part == Part::Loop) {
            for t in item.start..=item.end {
                table[t] = if self.entered(t as usize) {
                    self.depth_of(name::BLOCK + item.start as u32) as i32
                } else {
                    0
                };
            }
        }
        self.b.br_table(table.items(), 0);
        self.close();
    }

    /// Where each label goes: to a block's entry tests, or past them for the labels after the
    /// blocks'.
    fn dispatch_table(&mut self, items: T<Item>) -> T<i32> {
        let n = self.region.blocks.len();
        let lost = self.depth_of(name::LOST) as i32;
        if self.copy_function {
            let mut table = self.arena.table(2 * n + self.copies.len(), lost);
            for i in 0..self.copies.len() {
                let block = self.copies[i];
                let to = if self.entry_tested(block) { name::COPY_BEFORE } else { name::COPY };
                table[2 * n + i] = self.depth_of(to + block as u32) as i32;
            }
            return table;
        }
        let past = (0..n).rev().find(|&t| self.entered(t) && self.entry_tested(t as i32))
            .map_or(n, |t| n + t + 1);
        let mut table = self.arena.table(past, lost);
        for &Item { start, end, part } in items.items() {
            let depth = self.depth_of(name::BLOCK + start as u32) as i32;
            for t in start..=end {
                if !self.entered(t as usize) {
                    continue;
                }
                table[t] = if self.entry_tested(t) && t == start && part != Part::Loop {
                    self.depth_of(name::BEFORE + t as u32) as i32
                } else {
                    depth
                };
                if n + (t as usize) < past {
                    table[n + t as usize] = depth;
                }
            }
        }
        table
    }

    fn entry_tested(&self, index: i32) -> bool {
        self.plans[REGION_PLAN].entry[index] != 0
    }

    /// Whether the current block's own tests answer for the block at `index`.
    fn takes_from(&self, index: i32) -> bool {
        let plan = &self.plans[REGION_PLAN];
        self.entry_tested(index) && (plan.inherit[index] == self.block_index as i32
            || plan.takes(index as usize, self.block_index as i32))
    }

    /// Gives a local to each block whose entry tests hold for as long as a loop round it goes on.
    fn plan_tested_once(&mut self) {
        let plan = self.plans[REGION_PLAN];
        let blocks = self.region.blocks;
        let count = blocks.len();
        if plan.entry.items().iter().all(|&first| first == 0) {
            return;
        }
        let mut changed: T<i64> = self.arena.table(count, -2);
        let region = self.region;
        let mut keeps = |s: i32, registers: u32| {
            if changed[s] == -2 {
                let code = region.code(&blocks[s]);
                changed[s] = if code.iter().any(|one| matches!(one.op, CALL | HLT)) { -1 }
                    else { registers_changed(code) as i64 };
            }
            changed[s] != -1 && changed[s] as u32 & registers == 0
        };
        let ways = self.layout.edges.lists(self.arena, TESTS, false);
        let from = self.layout.edges.lists(self.arena, TESTS, true);
        let mut work: T<i32> = self.arena.table(count, 0);
        let mut seen: T<u8> = self.arena.table(count, 0);
        let mut found = 0;
        for t in 0..count {
            if found == TESTED_ONCE_MAX {
                break;
            }
            if plan.entry[t] == 0 {
                continue;
            }
            let registers = plan.registers(t);
            seen.fill(0);
            let mut back = false;
            let mut n = 0;
            for k in from.of(t) {
                let s = from.to[k];
                if s != plan.inherit[t] && s != t as i32 {
                    work[n] = s;
                    n += 1;
                    seen[s] = 1;
                    back = back || blocks[s].start >= blocks[t].start && keeps(s, registers);
                }
            }
            if !back {
                continue;
            }
            reaching(work, n, &from, seen, 1, t as i32);
            work[0] = t as i32;
            seen[t] |= 2;
            let total = reaching(work, 1, &ways, seen, 2, -1);
            if (0..total).all(|k| seen[work[k]] != 3 || keeps(work[k], registers)) {
                self.tested_once[t] = self.locals.push(I32) as i32 + PARAMS as i32;
                found += 1;
            }
        }
    }

    fn pass_tested(&mut self, index: i32) {
        let own = self.tested_once[index];
        if own >= 0 && !self.copying && self.pairing.is_none() {
            let depth = self.depth_of(name::BLOCK + index as u32);
            self.b.get(own as u32).br_if(depth);
        }
    }

    /// The instructions a block inside a loop may be entered with uncharged.
    fn plan_counts(&mut self) {
        let count = self.region.blocks.len();
        if self.copies.len() == 0 {
            return;
        }
        let ways = self.layout.edges.lists(self.arena, FLOW, true);
        let blocks = self.region.blocks;
        let region = self.region;
        let stops = |t: i32| region.code(&blocks[t]).iter().any(|one| one.op == HLT);
        for t in 0..count {
            let at = t as i32;
            if !interior(self.copied(at)) || self.layout.loops[t] >= 0
                || self.loops_onto_itself(t) || stops(at) {
                continue;
            }
            let mut likeliest = -1;
            for k in ways.of(t) {
                let s = ways.to[k];
                if s < at && (likeliest < 0 || s == at - 1 && blocks[s].exit.kind != Kind::Jump)
                    && !self.loops_onto_itself(s as usize) && !stops(s) {
                    likeliest = s;
                }
            }
            if likeliest >= 0 {
                self.count_in[t] = self.count_in[likeliest] + blocks[likeliest].count as i32;
            }
        }
    }

    fn count_into(&self, target: u64) -> i32 {
        let at = self.layout.edges.get(target);
        if self.copying || at < 0 { 0 } else { self.count_in[at] }
    }

    fn bring_count(&mut self, left: i32) {
        self.block_retired -= left;
        self.charge();
        self.block_retired = left;
        self.block_carried = self.block_carried.min(left);
    }

    fn go_on(&mut self, target: u64, falls: i32) {
        if falls >= 0 {
            self.fall_into(falls);
        } else {
            self.jump_to(target);
        }
    }

    fn emit_entry_tests(&mut self, index: usize) {
        let block = self.region.blocks[index];
        self.block_retired = if self.copying { 0 } else { self.count_in[index] };
        self.block_carried = self.block_retired;
        self.stale_check = false;
        self.start_bytes(index);
        self.current = block.first;
        self.emit_group_checks(REGION_PLAN, Some((index, block.start)));
    }

    /// The block written right after this one, or -1.
    fn following(&self, index: usize) -> i32 {
        if self.copying {
            let next = self.copy_at as usize + 1;
            return if next < self.copies.len() { self.copies[next] } else { -1 };
        }
        if self.pairing.is_some_and(|(_, hi, turn)| turn == 1 && index as i32 == hi) {
            return -1;
        }
        if index + 1 < self.region.blocks.len() { index as i32 + 1 } else { -1 }
    }

    fn fall_into(&mut self, index: i32) {
        self.bring_bytes(index as usize);
        let count = if self.copying { 0 } else { self.count_in[index] };
        self.bring_count(count);
        if self.takes_from(index) {
            let past = if self.copying { name::COPY }
                else if self.pairing.is_some_and(|(_, hi, turn)| turn == 2 && index <= hi) {
                    name::TURN
                } else { name::BLOCK };
            self.branch(past + index as u32);
        } else if self.entry_tested(index) {
            self.pass_tested(index);
        }
    }

    fn emit_block(&mut self, index: usize) {
        let block = self.region.blocks[index];
        if self.last_emitted >= 0 {
            self.ends[self.last_emitted] = self.pending;
        }
        self.last_emitted = index as i32;
        self.hint = None;
        self.pending = None;
        self.dead = false;
        self.block_retired = if self.copying { 0 } else { self.count_in[index] };
        self.block_carried = self.block_retired;
        self.block_depth = self.controls.n;
        self.block_index = index;
        self.start_bytes(index);
        if self.tested_once[index] >= 0 && !self.copying {
            self.b.i32(1).set(self.tested_once[index] as u32);
        }
        self.self_loop = self.loops_onto_itself(index);
        self.relaxed_flag_reads(&block);
        if self.self_loop {
            let region = self.region;
            let code = region.code(&block);
            let planned = plan_loop(self.arena, code, self.sources.part(index));
            if let Some(streams) = planned {
                let stores = stores_any(&streams);
                if !stores && reads_alone(code) {
                    self.streams = streams;
                    self.emit_read_loop(&block, index);
                    return;
                }
                if stores {
                    self.streams = streams;
                    self.emit_hoisted_loop(&block, index);
                    return;
                }
            }
            self.open_loop(name::SELF + index as u32);
            self.loops += 1;
            self.block_depth = self.controls.n;
        }
        if self.emit_instructions(&block, index, MemPlan::Window(REGION_PLAN)) {
            self.emit_exit(&block, index);
            self.result_owed = None;
        }
        if self.self_loop {
            self.close();
            self.self_loop = false;
        }
    }

    /// Plans a loop's block alone, for its turns no one test answers for.
    fn plan_checked(&mut self, index: usize) {
        let region = Region { blocks: self.region.blocks.part(index, 1), ..self.region };
        let descriptors = self.sources.part(index);
        let mut start_of = self.arena.table(2, 0);
        start_of[1] = descriptors.len() as i32;
        let sources = Sources { start_of, descriptors, longest: descriptors.len() };
        self.plans[CHECKED_PLAN] = plan_windows(self.arena, &region,
            Asked { sources, edges: None, heads: T::none() });
    }

    /// Opens a turn's way back: the budget is looked at, the result owed is paid.
    fn turn_back(&mut self, block: &Block) {
        self.push_branch_condition(block);
        self.open_if(name::ANY, EMPTY);
        self.spent_exit(block.start);
        self.pay_result_for(block.start);
    }

    fn spent_exit(&mut self, start: u64) {
        self.spent_test();
        self.open_guard(name::ANY);
        self.exit_at(start, exit::BUDGET, 0);
        self.close();
    }

    /// Closes it: the loop is left for the block after.
    fn turn_end(&mut self, block: &Block, index: usize) {
        self.close();
        self.leave_loop(block, index);
        self.result_owed = None;
    }

    fn leave_loop(&mut self, block: &Block, index: usize) {
        let after = self.region.targets(block)[1];
        self.pay_result_for(after);
        self.branch(name::SELF_DONE + index as u32);
    }

    /// The turns between two tests of a loop's streams, as the budget reaches them.
    fn turns_local(&mut self, turns: u32, cleared: i64, block: &Block) {
        self.b.get(local::BUDGET).i32((cleared * block.count as i64) as i32).op(op::SUB)
            .tee(turns).i32(0).get(turns).i32(0).op(op::GT_S).op(op::SELECT).set(turns);
    }

    /// The turns the streams' test answered for, two written one after the other where they are
    /// short; then back to `again` for the next test.
    fn unchecked_turns(&mut self, block: &Block, index: usize, turns: u32, paired: bool,
        again: u32)
    {
        let counted = self.instructions;
        self.emit_instructions(block, index, MemPlan::Loop);
        let turn = self.block_retired;
        if paired {
            self.push_branch_condition(block);
            self.open_if(name::ANY, EMPTY);
            self.pay_result_for(block.start);
            self.result_owed = None;
            self.pending = None;
            self.emit_instructions(block, index, MemPlan::Loop);
        }
        self.charge();
        self.instructions = counted;
        self.block_retired = 0;
        self.push_branch_condition(block);
        self.open_if(name::ANY, EMPTY);
        self.b.get(local::BUDGET).get(turns).op(op::LE_S);
        self.open_guard(name::ANY);
        self.spent_exit(block.start);
        self.pay_result_for(block.start);
        self.branch(again);
        self.close();
        self.pay_result_for(block.start);
        self.branch(name::UNCHECKED + index as u32);
        self.close();
        self.leave_loop(block, index);
        if paired {
            self.close();
            self.dead = false;
            self.block_retired = turn;
            self.charge();
            self.leave_loop(block, index);
        }
        self.result_owed = None;
    }

    /// A loop that stores: its streams tested for many turns at once, or each turn's accesses.
    fn emit_hoisted_loop(&mut self, block: &Block, index: usize) {
        let at = index as u32;
        let many = self.streams.turns;
        let turns = self.new_local(I32);
        self.loops += 1;
        self.open(name::SELF_DONE + at, EMPTY);
        self.open_loop(name::SELF + at);
        self.emit_stream_window(many);
        self.b.op(op::EQZ);
        self.open_guard(name::ANY);
        self.open_loop(name::CHECKED + at);
        self.block_depth = self.controls.n;
        self.block_retired = 0;
        self.plan_checked(index);
        self.emit_instructions(block, index, MemPlan::Window(CHECKED_PLAN));
        self.charge();
        self.turn_back(block);
        self.branch(name::CHECKED + at);
        self.turn_end(block, index);
        self.close();
        self.close();
        let paired = many >= 2 && block.count as usize <= PAIRED_MAX;
        self.turns_local(turns, if paired { many & !1 } else { many }, block);
        self.open_loop(name::UNCHECKED + at);
        self.block_depth = self.controls.n;
        self.block_retired = 0;
        self.pending = None;
        self.dead = false;
        self.unchecked_turns(block, index, turns, paired, name::SELF + at);
        self.close();
        self.close();
        self.close();
        self.after_loop(block, index);
    }

    /// A loop that only reads: the same, its turns with each access tested written after.
    fn emit_read_loop(&mut self, block: &Block, index: usize) {
        let at = index as u32;
        let turns = self.new_local(I32);
        let (mut ranged, mut widest, mut reach) = (true, 0, 0);
        for stream in self.streams.streams.items() {
            ranged &= !stream.tested;
            widest = widest.max(stream.stride.abs());
            reach = reach.max(stream.high - stream.low);
        }
        let own = self.streams.turns;
        let many = if ranged { own.max((1 << 16).min((0x10000 - reach) / widest.max(1))) }
            else { own };
        self.loops += 1;
        self.open(name::SELF_DONE + at, EMPTY);
        self.open(name::TO_CHECKED + at, EMPTY);
        self.open_loop(name::RETEST + at);
        self.emit_stream_window(many);
        self.b.op(op::EQZ);
        let checked = self.depth_of(name::TO_CHECKED + at);
        self.b.br_if(checked);
        let paired = many >= 2 && block.count as usize <= PAIRED_MAX;
        self.turns_local(turns, if paired { many & !1 } else { many }, block);
        self.open_loop(name::UNCHECKED + at);
        self.block_depth = self.controls.n;
        self.block_retired = 0;
        self.unchecked_turns(block, index, turns, paired, name::RETEST + at);
        self.close();
        self.close();
        self.close();
        self.open_loop(name::CHECKED + at);
        self.block_depth = self.controls.n;
        self.block_retired = 0;
        self.pending = None;
        self.dead = false;
        let counted = self.instructions;
        self.plan_checked(index);
        self.emit_instructions(block, index, MemPlan::Window(CHECKED_PLAN));
        self.instructions = counted;
        self.charge();
        self.turn_back(block);
        self.branch(name::CHECKED + at);
        self.close();
        let after = self.region.targets(block)[1];
        self.pay_result_for(after);
        self.result_owed = None;
        self.branch(name::SELF_DONE + at);
        self.close();
        self.close();
        self.after_loop(block, index);
    }

    fn after_loop(&mut self, block: &Block, index: usize) {
        self.self_loop = false;
        let not_taken = self.region.targets(block)[1];
        let falls = self.falls_to(index, not_taken);
        self.go_on(not_taken, falls);
    }

    /// The block after, where it is the one at `start`, or -1.
    fn falls_to(&self, index: usize, start: u64) -> i32 {
        let after = self.following(index);
        if after >= 0 && self.region.blocks[after].start == start { after } else { -1 }
    }

    /// Emits a block's instructions; false where the last of them left for good.
    fn emit_instructions(&mut self, block: &Block, index: usize, plan: MemPlan) -> bool {
        if let MemPlan::Window(which) = plan {
            self.plans[which].begin(index);
        }
        self.start_bytes(index);
        if self.stack_proofs[index] && !self.stack_rebased {
            self.load_stack_delta();
            self.check_stack(block.start);
        }
        let count = block.count as usize;
        for i in 0..count {
            self.current = block.first + i as u32;
            let one = *self.current();
            let after = self.live_after[self.sources.start_of[index] as usize + i];
            self.flags_after = (after & !LIVE) as u32;
            self.flags_after_of = self.current as i32;
            self.at = i;
            self.owes_result = i + 2 == count && self.owes_to(block);
            self.stale_check = false;
            self.block_retired += 1;
            self.instructions += 1;
            self.mem_plan = plan;
            self.access_used = false;
            self.b.place();
            match plan {
                MemPlan::Window(which) => {
                    self.plans[which].select(i);
                    self.slot = self.plans[which].slot;
                    if self.plans[which].has_checks(i) {
                        self.emit_group_checks(which, None);
                    }
                }
                _ => self.slot = self.streams.slots[i],
            }
            self.owing = (self.owed_bytes | self.held_bytes != 0 || writes_low(&one))
                && owes_bytes(&one);
            if !self.owing && self.owed_bytes != 0 {
                self.pay_bytes();
                self.owed_bytes = 0;
            }
            self.emit_instruction(after & LIVE != 0);
            if self.owing {
                let changed = touch(&one).changed;
                self.owed_bytes &= !changed;
                self.held_bytes &= !changed;
                self.owing = false;
            } else {
                self.held_bytes = 0;
            }
            self.armed = -1;
            if moves_stack_anywhere(&one) && !self.stack_rebased {
                self.load_stack_delta();
                self.check_stack(one.eip as u64 + one.length as u64);
            }
            self.owes_result = false;
            self.mem_plan = MemPlan::None;
            self.slot = 0;
            if self.dead {
                return false;
            }
            if self.stale_check {
                self.stale_check = false;
                self.emit_stale_exit(one.eip as u64 + one.length as u64);
            }
        }
        if self.loops_onto_itself(index) {
            self.bring_bytes(index);
        }
        true
    }

    fn spent_test(&mut self) {
        self.b.get(local::BUDGET).i32(0).op(op::LE_S);
    }

    /// Takes what was run since the last charge off the budget.
    pub fn charge(&mut self) {
        if self.block_retired == 0 {
            return;
        }
        self.b.get(local::BUDGET).i32(self.block_retired).op(op::SUB).set(local::BUDGET);
        if self.controls.n == self.block_depth {
            self.block_retired = 0;
            self.block_carried = 0;
        }
    }

    fn emit_exit(&mut self, block: &Block, index: usize) {
        let region = self.region;
        let targets = region.targets(block);
        match block.exit.kind {
            Kind::Fallthrough => {
                let falls = self.falls_to(index, targets[0]);
                self.go_on(targets[0], falls);
            }
            Kind::Jump => self.go_on(targets[0], -1),
            Kind::Call => {
                self.charge();
                self.jump_to(targets[0]);
            }
            Kind::Jcc => {
                let (taken, not_taken) = (targets[0], targets[1]);
                let falls = self.falls_to(index, not_taken);
                if self.self_loop {
                    self.charge();
                    self.turn_back(block);
                    self.branch(name::SELF + index as u32);
                    self.close();
                    self.close();
                    self.self_loop = false;
                    self.pay_result_for(not_taken);
                    self.go_on(not_taken, falls);
                    return;
                }
                if self.count_into(taken) == 0 && self.count_into(not_taken) == 0 {
                    self.charge();
                }
                self.push_branch_condition(block);
                self.open_if(name::ANY, EMPTY);
                self.pay_result_for(taken);
                self.jump_to(taken);
                self.close();
                self.pay_result_for(not_taken);
                self.go_on(not_taken, falls);
            }
            // The others left with their instruction.
            _ => self.nope(Why::Shape, block.start as u32),
        }
    }

    fn push_branch_condition(&mut self, block: &Block) {
        let last = self.region.ins[block.first + block.count - 1];
        self.push_condition(last.cc as u32);
    }

    pub fn jump_to(&mut self, target: u64) {
        let (retired, carried) = (self.block_retired, self.block_carried);
        self.leave_for(target);
        if self.controls.n != self.block_depth {
            self.block_retired = retired;
            self.block_carried = carried;
        }
    }

    fn leave_for(&mut self, target: u64) {
        let label = self.layout.edges.get(target);
        if label < 0 {
            self.exit_at(target, exit::UNTRANSLATED, 0);
            return;
        }
        self.bring_bytes(label as usize);
        if self.copying && self.copied(label) - 1 > self.copy_at {
            self.bring_count(0);
            let past = self.takes_from(label) || !self.entry_tested(label);
            self.branch(if past { name::COPY } else { name::COPY_BEFORE } + label as u32);
            return;
        }
        if self.pairing.is_some_and(|(lo, _, turn)| turn == 1 && label == lo) {
            self.bring_count(0);
            self.branch(name::TURN + label as u32);
            return;
        }
        if !self.copying && label > self.block_index as i32 && self.jump_forward(label) {
            return;
        }
        // A jump back is looked at against the budget: only it can close a loop.
        let around = !self.copying
            && self.ranges.items().iter().any(|range| range.looped && range.lo == label);
        self.bring_count(0);
        self.spent_exit(target);
        let at = self.copied(label);
        if if self.copy_function { at <= 0 } else { interior(at) } {
            self.exit_at(target, exit::UNTRANSLATED, 0);
            return;
        }
        if !around || at == ENTERED {
            let to = self.label_for(label);
            self.b.i32(to).set(local::LABEL);
        }
        self.dispatched_again |= !around;
        self.branch(if around { name::LOOP + label as u32 } else { name::DISPATCH });
    }

    /// Branches to a block still to be written, where one of the ranges it is in holds it.
    fn jump_forward(&mut self, label: i32) -> bool {
        for k in (0..self.ranges.n).rev() {
            let range = self.ranges[k];
            let held = range.items.items().iter().find(|item| item.part != Part::Copy
                && item.start <= label && label <= item.end);
            let Some(&Item { start, part, .. }) = held else {
                continue;
            };
            if label < range.lo || label > range.hi || part == Part::Loop && start != label {
                continue;
            }
            let count = self.count_in[label];
            self.bring_count(count);
            let takes = self.takes_from(label);
            let tested = self.entry_tested(label);
            if part == Part::Block && !takes && tested {
                self.pass_tested(label);
            }
            let past = part == Part::Loop || takes || !tested;
            self.branch(match (part, past) {
                (Part::Turn, true) => name::TURN + start as u32,
                (Part::Turn, false) => name::TURN_BEFORE + start as u32,
                (_, true) => name::BLOCK + start as u32,
                (_, false) => name::BEFORE + label as u32,
            });
            return true;
        }
        false
    }

    fn label_for(&self, index: i32) -> i32 {
        if self.copied(index) > 0 {
            self.entry_label(index as usize)
        } else if self.takes_from(index) {
            index + self.region.blocks.len() as i32
        } else {
            index
        }
    }

    // --- The ways out.

    /// Leaves for the instruction at `eip`.
    pub fn exit_at(&mut self, eip: u64, kind: u32, vector: u32) {
        self.charge();
        self.b.i32(guest_of(eip) as i32).set(local::EIP);
        let live = self.flags_live_at(eip);
        self.exit_with_kind(kind, vector, live, Pushed::Nothing);
    }

    /// The block an address of the current block's own copy is.
    pub fn way_at(&self, address: u64) -> u64 {
        if !self.is_sited || address >= SITE {
            return address;
        }
        let block = &self.region.blocks[self.block_index];
        let here = |key: u64| key >= SITE && key % SITE == address;
        if here(block.start) {
            return block.start;
        }
        if here(block.exit.next) {
            return block.exit.next;
        }
        if let Some(&key) = self.region.targets(block).iter().find(|&&key| here(key)) {
            return key;
        }
        let mut row = self.returns.first(self.layout.edges.original.get(block.start));
        while row >= 0 {
            let (key, next) = self.returns.row(row);
            if here(key) {
                return key;
            }
            row = next;
        }
        address
    }

    pub fn flags_live_at(&self, eip: u64) -> u32 {
        let at = self.layout.edges.get(eip);
        let mine = eip >= SITE || self.way_at(eip) != eip
            || self.region.blocks[self.block_index].start < SITE;
        if mine && at >= 0 {
            return self.live_in[at] as u32;
        }
        if self.flags_after_of == self.current as i32 {
            let of = self.current();
            if eip == of.eip as u64 {
                return live_before(of, self.flags_after);
            }
            if eip == of.eip as u64 + of.length as u64 {
                return self.flags_after;
            }
        }
        ARITH_FLAGS | DF
    }

    pub fn exit_with_kind(&mut self, kind: u32, vector: u32, live: u32, pushed: Pushed) {
        let emptied = live & ARITH_FLAGS == 0;
        if !emptied {
            self.pay_result();
        }
        self.pay_bytes();
        let code = kind | vector << 8;
        if !self.stale_check && pushed == Pushed::Nothing {
            self.b.touch(local::T0, 3);
            let at = self.b.place() as u32;
            let depth = self.depth_of(name::OUT);
            let row = self.exits.push(Out { at, depth, code, emptied, link: 0 });
            self.deferred.push((at, Fix::Exit(row as u32)));
            return;
        }
        match pushed {
            Pushed::Nothing => {
                self.b.i32(exit::STALE as i32).i32(code as i32);
            }
            Pushed::Held => {
                self.b.i32((exit::UNTRANSLATED | 1 << 8) as i32);
            }
            Pushed::Vector(from) => {
                self.b.get(from).i32(8).op(op::SHL).i32(exit::UNTRANSLATED as i32).op(op::OR);
            }
        }
        if self.stale_check {
            if pushed != Pushed::Nothing {
                self.b.tee(local::T0).i32(!0xff).op(op::AND).i32(exit::STALE as i32).op(op::OR)
                    .get(local::T0);
            }
            self.b.get(local::STALE).op(op::SELECT);
        }
        self.b.set(local::T0);
        self.branch(if emptied { name::EMPTIED } else { name::OUT });
    }

    /// Counts the instructions that read a flag the one before left undefined, by their opcode.
    fn relaxed_flag_reads(&mut self, block: &Block) {
        let region = self.region;
        let mut undefined = 0;
        for one in region.code(block) {
            if one.r as u32 & undefined != 0 {
                let opcode = one.opcode as u32;
                let held = self.relaxed.items().iter().position(|row| row[0] == opcode);
                let at = held.unwrap_or_else(|| self.relaxed.push([opcode, 0]));
                self.relaxed[at][1] += 1;
            }
            if matches!(one.shift_count(), 0 | -1) {
                continue;
            }
            undefined = undefined & !(one.w as u32) | one.u as u32;
        }
    }
}

enum Reach {
    Bounded,
    Unbounded,
    /// A block reached with two distances: it is to prove the pointer itself.
    Conflict(i32),
}

/// A way a block is reached with the pointer: proved at a block, so far from there.
#[derive(Clone, Copy)]
struct Way {
    block: i32,
    from: i32,
    offset: i32,
    head: i32,
    pending: i32,
}

struct StackWalk {
    heads: T<i32>,
    rows: Vek<Way>,
    pending: i32,
}

/// Marks what the blocks in `work` reach by `ways`, past none that is the `barrier`; answers how
/// many they are.
fn reaching(mut work: T<i32>, mut count: usize, ways: &Paths, mut seen: T<u8>, bit: u8,
    barrier: i32) -> usize
{
    let mut i = 0;
    while i < count {
        let t = work[i];
        i += 1;
        if t == barrier {
            continue;
        }
        for k in ways.of(t as usize) {
            let s = ways.to[k];
            if seen[s] & bit == 0 {
                seen[s] |= bit;
                work[count] = s;
                count += 1;
            }
        }
    }
    count
}

/// The blocks inside loops, which a second function enters: each one's number and one, and the
/// blocks by those numbers.
fn copies_of(arena: &mut Arena, layout: &Layout, count: usize) -> (T<i32>, T<i32>) {
    if !layout.looped {
        return (T::none(), T::none());
    }
    let mut index: T<i32> = arena.table(count, 0);
    for lo in 0..count {
        let hi = layout.loops[lo];
        for at in lo as i32 + 1..=hi {
            if layout.loops[at] >= 0 {
                index[lo] = ENTERED;
            } else {
                index[at] = CLOSED;
            }
        }
    }
    let mut copies: Vek<i32> = arena.list(count);
    for at in 0..count {
        if index[at] == CLOSED {
            copies.push(at as i32);
            index[at] = copies.n as i32;
        }
    }
    (index, copies.t.part(0, copies.n))
}

/// The bytes a switch of so many constants takes; `table`'s cases, one up, are put down to
/// where none is `count`.
fn switch_size(table: &mut T<i32>, low: T<i32>, high: Option<T<i32>>, count: usize) -> usize {
    let none = count as i32;
    table.items_mut().iter_mut().for_each(|at| *at = if *at != 0 { *at - 1 } else { none });
    let end = table_end(table.items(), none);
    let first = table_start(table.items(), none, end);
    let mut size = leb_length((end - first) as u32) + leb_length(count as u32);
    if first > 0 {
        size += 2 + signed_length(first as i32, 0);
    }
    size += table.items()[first..end].iter().map(|&at| leb_length(at as u32)).sum::<usize>();
    size + (0..count).map(|i| {
        let high = high.map_or(low[i] >> 31, |high| high[i]);
        5 + signed_length(low[i], high) + leb_length((count - i) as u32)
    }).sum::<usize>()
}

/// Pushes the constant the label's case names, 0 for none: a constant a case, or four short
/// ones to a word where that is shorter.
fn entry_switch(arena: &mut Arena, b: &mut Body, mut table: T<i32>, mut deltas: T<i32>,
    mut count: usize)
{
    let plain = switch_size(&mut table, deltas, None, count);
    let mut high = None;
    let short = deltas.items()[..count].iter().all(|&delta| delta == delta as i16 as i32);
    if plain > 15 && short {
        let words = table.len().div_ceil(4);
        let mut lows = arena.table(words, 0);
        let mut highs = arena.table(words, 0);
        let mut cases = arena.table(words, 0);
        let mut kept = 0;
        let lane = |at: usize| if at < table.len() { deltas[table[at]] } else { 0 };
        for i in 0..words {
            let at = 4 * i;
            let lo = lane(at) & 0xffff | lane(at + 1) << 16;
            let hi = lane(at + 2) & 0xffff | lane(at + 3) << 16;
            if lo == 0 && hi == 0 {
                continue;
            }
            let mut k = 0;
            while k < kept && (lows[k] != lo || highs[k] != hi) {
                k += 1;
            }
            if k == kept {
                lows[k] = lo;
                highs[k] = hi;
                kept += 1;
            }
            cases[i] = k as i32 + 1;
        }
        if switch_size(&mut cases, lows, Some(highs), kept) + 15 < plain {
            high = Some(highs);
            deltas = lows;
            count = kept;
            table = cases;
        }
    }
    b.block(if high.is_some() { I64 } else { I32 });
    for _ in 0..=count {
        b.block(EMPTY);
    }
    b.get(local::LABEL);
    if high.is_some() {
        b.i32(2).op(op::SHR_U);
    }
    b.br_table(table.items(), count as i32);
    for i in 0..count {
        b.end();
        match high {
            Some(high) => b.i64_parts(deltas[i], high[i]),
            None => b.i32(deltas[i]),
        };
        b.br((count - i) as u32);
    }
    b.end();
    if high.is_some() {
        b.i64(0).end();
        b.get(local::LABEL).i32(3).op(op::AND).i32(4).op(op::SHL).op(op::EXTEND_U)
            .op(op::SHR_U_64).op(op::WRAP).op(op::EXTEND16_S);
    } else {
        b.i32(0).end();
    }
}
