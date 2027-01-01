/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! region - a region as one wasm function, with a second of its loops' blocks for the ways into
//! them (`emit/region.js`): the flags' liveness, the frame, the blocks in their loops, the ways
//! out, and what is filled in once the whole is known.

use crate::arena::{Arena, Vek, T};
use crate::body::{bit, leb_length, op, signed_length, table_end, table_start, Body, Locals, RangeAt, Wide,
    EMPTY,
    F64, I32, I64, LOAD, LOAD_8U, STORE, STORE_8, LOAD_I64, STORE_I64};
use crate::config::Config;
use crate::counts::mechanism;
use crate::decode::{Ins, ARITH_FLAGS, CF, DF, IMM, MEM, REG, ZF, Operand};
use crate::edges::{calls_out, lay_out, returns_of, Edges, Index, Layout, Paths, Returns, FLAGS as FLOW,
    JUMP, RESET, TEST as TESTS};
use crate::flags::{self, emit_condition, emit_flag, eager_flags_of, Record, CARRY_IN_WORD};
use crate::memory::{aligns_any, reads_alone, stores_any};
use crate::integer::StackRun;
use crate::mmx::Mmx;
use crate::module::Module;
use crate::numbering;
use crate::plan::{describe_accesses, plan_loop, plan_windows, registers_changed, Asked, LoopPlan,
    Selected, Sources, Values, WindowPlan, looks_at_budget, moves_stack,
    reaches_host};
use crate::roster::Roster;
use crate::shape::{guest_of, Block, Kind, Region, SITE};
use crate::simd::{Aligned, SimdState};
use crate::strings::{repeats_compare, StringLocals};
use crate::tables::*;
use crate::width::{LONG_SCRATCH, LONG_WIDE};
use crate::x87::{self, X87State};
use crate::form::Text;
use crate::{form, sites, told, Why};

/// The function's locals: the parameters first, then what every region has.
pub mod local {
    pub const LABEL: u32 = 0;
    pub const BUDGET: u32 = 1;
    pub const KIND: u32 = 10;
    pub const RES: u32 = 11;
    pub const OP1: u32 = 12;
    pub const OP2: u32 = 13;
    pub const CIN: u32 = 14;
    pub const FLAGS: u32 = 15;
    /// The budget the run began with.
    pub const ORIGIN: u32 = 16;
    pub const EIP: u32 = 17;
    pub const T0: u32 = 18;
    pub const T1: u32 = 19;
    pub const T2: u32 = 20;
    pub const ADDR: u32 = 21;
    pub const T64: u32 = 22;
    pub const T64B: u32 = 23;
    pub const COUNT: u32 = 24;
    pub const F0: u32 = 25;
    pub const F1: u32 = 26;
    /// Two doubles for a result's rounding.
    pub const D0: u32 = 27;
    pub const D1: u32 = 28;
    pub const MMX_TOUCHED: u32 = 29;
    pub const PFLAGS: u32 = 30;
    pub const STALE: u32 = 31;
    pub const X87_TOP: u32 = 32;
    pub const X87_EMPTY: u32 = 33;
    pub const X87_STATUS: u32 = 34;
    pub const X87_CONTROL: u32 = 35;
    pub const X87_DIRTY: u32 = 36;
    /// Three scratch vectors.
    pub const VECTORS: u32 = 37;
}

/// The locals a function has only once something asks for one.
pub mod lazy {
    pub const ADDRESS: usize = 0;
    pub const FRAME_ENTRY: usize = 1;
    pub const RUN_DELTA: usize = 2;
    pub const FRAME_MISS: usize = 3;
    pub const FIXED_BITS: usize = 4;
    pub const STACK_LIMIT: usize = 5;
    pub const STACK_MISSED: usize = 6;
    /// Flat over a run: where the last access may begin.
    pub const RUN_TOP: usize = 7;
    pub const STACK_WAS: usize = 8;
    pub const STACK_FROM: usize = 9;
    pub const STACK_SPAN: usize = 10;
    /// Where the state and the tables lie, read once.
    pub const STATE_BASE: usize = 11;
    pub const TABLES_BASE: usize = 12;
    /// A routine's size, as it was given.
    pub const CRT_SIZE: usize = 13;
    /// Long mode's address whole, in a space past 4 GiB.
    pub const WHOLE: usize = 14;
    /// A switch's index, where its register is written over before the jump.
    pub const SWITCH_INDEX: usize = 15;
    /// Where the process's range lies, read once in long mode.
    pub const RANGE_BASE: usize = 16;
    pub const COUNT: usize = 17;
}

pub use crate::places::call_stack;
use crate::places::{call_profile, entry_hash, reach::{NULL_RANGE, STACK_SLACK, WIDEST}, sampled};

/// The ways a check of transfers is told of, by `TransferPath`.
const PREDICTED: i32 = 3;
const BACK: i32 = 4;

/// How a run of translated code came back.
pub mod exit {
    pub const UNTRANSLATED: u32 = 0;
    pub const BUDGET: u32 = 1;
    /// Out to the host past a write to its port.
    pub const TRAP: u32 = 2;
    pub const HALT: u32 = 3;
    pub const FAULT: u32 = 4;
    pub const STALE: u32 = 5;
    /// Back at the call that waits.
    pub const RETURNED: u32 = 7;
    /// Before a store to a page a watch is kept of.
    pub const WATCH: u32 = 8;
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
    pub const SHAPED: u32 = 8;
    pub const SWITCH_PAST: u32 = 9;
    /// Within a string instruction: past it, its next run, a run ended, the way past the short
    /// one, and its loops.
    pub const STRING_DONE: u32 = 10;
    pub const STRING_AGAIN: u32 = 11;
    pub const STRING_RAN: u32 = 12;
    pub const STRING_BULK: u32 = 13;
    pub const STRING_WORDS: u32 = 14;
    pub const STRING_STOPS: u32 = 15;
    pub const STRING_PASS: u32 = 16;
    pub const COPY_LOOP: u32 = 17;
    /// A hoisted loop's pages not asked about yet, and found clean.
    pub const TESTED: u32 = 18;
    pub const CLEAN: u32 = 19;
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
    /// The dispatch's way into a block that charges the count of the ones before it.
    pub const COUNTED: u32 = 15 * EACH;
    pub const COUNT: usize = 16 * EACH as usize;
}

/// By a name: the place of its innermost open control, and one. A control closed puts back what
/// was there, so that between regions all are 0.
static mut OPEN_AT: [u16; name::COUNT] = [0; name::COUNT];

/// Every control closed, after a region that was left in the middle.
pub fn close_all() {
    unsafe { (*core::ptr::addr_of_mut!(OPEN_AT)).fill(0) }
}

// The state block's fields, from where it begins.
pub const PARAMS: u32 = 6;
/// The parameter a placed function takes its process's range in.
pub const RANGE: u32 = 5;
/// The module's global that says the same.
const RANGE_GLOBAL: u32 = 0;
/// The record's locals, as the state has its words (`State`).
const RECORD: [u32; 5] = [local::KIND, local::RES, local::OP1, local::OP2, local::CIN];

const STACK_FRAME_MISS: u32 = 7;
const FIXED_FRAME_MISS: u32 = 8;
/// A record left where the state has it: the flags of whoever came before.
const RECORD_ABSENT: i32 = 44;
/// A stack put far from where it was.
pub const RARE: u32 = 6;
/// The first of a space's 4 GiB blocks, left for from code of another.
const FAR: u32 = 9;
/// The vector of a call left to be made as it was.
pub const MADE: u32 = 5;

/// The most instructions a loop has two turns of written one after the other.
const PAIRED_MAX: usize = 32;
const TESTED_ONCE_MAX: usize = 16;

// A block's place among the copies: its number and one, or what keeps it out of them.
const ENTERED: i32 = -2;
const CLOSED: i32 = -3;
const REACHED: i32 = -1;

fn interior(index: i32) -> bool {
    index > 0 || index == CLOSED
}

/// The live flags of an instruction, and whether it writes one of them.
const LIVE: u16 = 0x8000;

/// What an exit's code comes from: the kind and the vector alone, or a value pushed.
#[derive(Clone, Copy, PartialEq)]
pub enum Pushed {
    Nothing,
    /// The code of an access of so many bytes left before.
    Held(u8),
    /// The vector in a local.
    Vector(u32),
    /// The 4 GiB block of the address in an i64 local.
    Far(u32),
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

/// The most sets of stores a function's ways out are told apart by.
const EXIT_KINDS: usize = 8;

/// Which registers a load or a store in the function is of.
#[derive(Clone, Copy, PartialEq)]
pub enum Regs {
    None,
    /// Those a transfer does not carry in the parameters.
    Uncarried,
    All,
}

/// A place the state is stored at as the function is left: the segment it is in, what was
/// written there, on some way and on every, and what it is to store.
#[derive(Clone, Copy)]
struct Point {
    /// The block and one, 0 for none, or a call's number and one, below 0.
    source: i32,
    written: u16,
    must: u16,
    stores: Stores,
}

#[derive(Clone, Copy, PartialEq)]
enum Stores {
    /// Not planned yet.
    Way,
    Return,
    /// All the function writes, where the host runs in the middle of it.
    Full,
    Bits(u32),
}

/// A call made as a wasm call that comes back: the block it ends, what was written before it,
/// and what is read again after.
#[derive(Clone, Copy)]
struct Site {
    block: usize,
    written: Locals,
    must: Locals,
    exposed: T<Locals>,
    after: T<Locals>,
    reloads: Locals,
    previous: i32,
    /// Nothing reads a flag after it before one is written: the record is emptied, not loaded.
    emptied: bool,
}

/// Code with one way in: a block's, its entry's tests, or what follows a call.
#[derive(Clone, Copy)]
struct Segment {
    block: usize,
    after: i32,
    entry: bool,
    frozen: bool,
}

/// The place in a snapshot of a local with a place in the state: ebx's own, wherever its local.
const EBX_BIT: u32 = 5;
const RECORD_BITS: u32 = 0x1f << local::KIND;

fn store_bit(local: u32) -> u32 {
    1 << if local >= 32 { EBX_BIT } else { local }
}

/// A way out, its code written when it is known how many share it.
#[derive(Clone, Copy)]
struct Out {
    at: u32,
    depth: u32,
    /// None where it is computed.
    code: Option<u32>,
    emptied: bool,
    point: i32,
    /// Which of the exits' kinds stores for it.
    entry: usize,
    /// The next of its group, then its shared tail and one.
    link: i32,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Fix {
    Exit(u32),
    Bases,
    Record,
    Load { regs: Regs, record: bool, site: i32 },
    Store { regs: Regs, chained: bool, site: i32, point: i32 },
    Open,
    Tails,
    /// The x87 registers written.
    X87,
    /// The vector registers written before a call, or all written; the MMX registers.
    Vectors(i32),
    Mmx,
    Frames,
    Fixed,
    StackEntry,
    StackProof,
    /// After a call that came back to a block, or to none it knows; and after the host's.
    StackCall(i32),
    StackHost(i32),
    Delta,
}

#[derive(Clone, Copy)]
struct Tail {
    code: u32,
    emptied: bool,
    entry: usize,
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
    pub cfg: Config,
    /// The stack goes untested in this region.
    pub loose: bool,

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
    pub has_fixed: bool,
    open_at: T<u16>,

    // One function's own.
    copy_function: bool,
    pub b: Body,
    pub roster: Roster,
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
    /// The bounds of the stack are held for the calls that come back.
    holds_bounds: bool,
    pub fixed_reach: i64,
    bases_held: bool,
    pub shared: bool,
    pub stack_run: Option<StackRun>,
    pub run_local: i32,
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

    // What the ways out store (`planPaths`).
    writes: T<Locals>,
    exposed: T<Locals>,
    kills: T<Option<Locals>>,
    sites: Vek<Site>,
    last_site: T<i32>,
    points: Vek<Point>,
    segment: Option<Segment>,
    segments_begun: bool,
    stores_outside: bool,
    record_mixed: bool,
    loop_at: i32,
    loop_points: usize,
    returned: bool,
    /// From the copies back to the region: addresses and labels.
    rejoins: Vek<(u64, i32)>,
    /// The blocks written in this function.
    emitted: T<bool>,

    // Where the emitter is.
    pub block_index: usize,
    pub block_retired: i32,
    pub block_carried: i32,
    block_depth: usize,
    pub at: usize,
    pub current: u32,
    flags_after_of: i32,
    pub flags_after: u32,
    pub pending: Option<Record>,
    /// The local a `bt` left its bit in for the block's branch alone, its flags not made, or -1;
    /// and that local, once the function has it.
    pub carry_bit: i32,
    bit_local: i32,
    /// The blocks that may leave for their own start.
    leaving: Vek<i32>,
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
    /// Every address the code made now takes lies below 4 GiB, as it was tested (`below_four`).
    pub below: bool,
    pub stack_next: bool,
    pub fixed_next: i64,
    pub mem_plan: MemPlan,
    slot: u32,
    pub access_used: bool,
    pub streams: LoopPlan,
    pub x87: X87State,
    pub simd: SimdState,
    pub aligned: Aligned,
    pub strings: StringLocals,
    pub mmx: Mmx,
    /// A call out of the region is a wasm call it goes on after: under the entry hash, and with
    /// no MMX state to carry across one.
    pub comes_back: bool,
    /// Each way out stores what a way to it wrote, and a call that came back loads what is read
    /// after it (`plan_paths`): 32-bit code's calls that come back. Long mode stores it all.
    by_path: bool,

    // The summary.
    instructions: u32,
    loops: u32,
    folds: u32,
    relaxed: Vek<[u32; 2]>,
    /// The instructions left out, each where its region leaves before it: its opcode, why, how its
    /// block is come to, and whether the region's entry has a known x87 state.
    refusals: Vek<[u32; 4]>,
    pub refused: Option<Refused>,
}

/// Forms and emits the region at `entry`, its summary put in `out` from the third word on.
pub fn translate(arena: &mut Arena, code: T<u8>, at: u32, entry: u32, ram_size: u32,
    out: &mut [u32; crate::ANSWER]) -> (Why, u32)
{
    let formed = match form::form(arena, Text::Copied { code, at }, entry, form::Asked::plain(), false) {
        Ok((region, _)) => region,
        Err(why) => return why,
    };
    // A module of its own has none of the functions x87 code calls.
    if formed.ins.items().iter().any(|one| X87.contains(&one.op)) {
        return (Why::Shape, entry);
    }
    let config = Config::plain(ram_size);
    let (mut e, function, copies) = match emit_formed(arena, &formed, config, true) {
        Ok(made) => made,
        Err(why) => return why,
    };
    let ram_pages = (config.ram_base + ram_size).div_ceil(65536);
    let wasm = e.module.encode(e.arena, ram_pages, function);
    let labels = e.entry_labels();
    let mut starts: Vek<u32> = e.arena.list(2 * formed.blocks.len());
    for block in formed.blocks.items() {
        starts.push(block.start as u32);
        starts.push(block.count);
    }
    let words = [
        wasm.address(), wasm.len() as u32, function, copies.unwrap_or(u32::MAX),
        labels.t.address(), labels.n as u32, e.instructions, e.loops, e.folds, e.proofs(),
        e.relaxed.t.address(), e.relaxed.n as u32, starts.t.address(), starts.n as u32,
    ];
    out[2..2 + words.len()].copy_from_slice(&words);
    out[38] = e.x87.fused;
    keep(&formed, out);
    (Why::Emitted, 0)
}

/// What the runtime keeps of a region, in the answer's words past the emitter's.
pub fn keep(formed: &Region, out: &mut [u32; crate::ANSWER]) {
    let words = [
        formed.bytes as u32, formed.full as u32, formed.hash[0], formed.hash[1],
        formed.pages.t.address(), formed.pages.n as u32, formed.reads.t.address(),
        formed.reads.n as u32, formed.granted.t.address(), formed.granted.n as u32,
        formed.sources.t.address(), formed.sources.n as u32, formed.source_bytes.address(),
        formed.source_bytes.len() as u32,
    ];
    out[16..16 + words.len()].copy_from_slice(&words);
}

/// Emits a region JavaScript formed, as `words` tell it, under its module's `config`: the
/// functions are left for JavaScript to take into the module (`emit-rust-regions.js`).
pub fn translate_formed(arena: &mut Arena, config: Config, words: T<u32>, code: T<u8>,
    copies: bool, out: &mut [u32; crate::ANSWER]) -> (Why, u32)
{
    let formed = match told::read_formed(arena, words, code, config.width.bits == 64) {
        Ok(region) => region,
        Err(why) => return why,
    };
    emit_region(arena, config, &formed, copies, out)
}

/// `translate_formed` of a region formed here for whoever emits it.
pub fn translate_kept(arena: &mut Arena, config: Config, formed: &Region, copies: bool,
    out: &mut [u32; crate::ANSWER]) -> (Why, u32)
{
    // One formed again on a page since shut has no code.
    if formed.blocks.len() == 0 {
        return (Why::Shape, formed.entry);
    }
    emit_region(arena, config, formed, copies, out)
}

fn emit_region(arena: &mut Arena, config: Config, formed: &Region, copies: bool,
    out: &mut [u32; crate::ANSWER]) -> (Why, u32)
{
    let (mut e, function, copies) = match emit_formed(arena, formed, config, copies) {
        Ok(made) => made,
        Err(why) => return why,
    };
    let labels = e.entry_labels();
    // What no way in from outside has: the loops' blocks where there are no copies, their labels
    // and addresses.
    let mut closed: Vek<u32> = e.arena.list(4 * e.region.blocks.len());
    for at in 0..e.copy_index.len() {
        let start = e.region.blocks[at].start;
        if e.copy_index[at] == CLOSED {
            closed.push(at as u32);
            closed.push(if start < SITE { start as u32 } else { u32::MAX });
        }
    }
    for &at in e.leaving.items() {
        let label = e.entry_label(at as usize);
        closed.push(label as u32);
        closed.push(u32::MAX);
    }
    // Nor what is compiled for an x87 stack the entry does not have, or none known.
    let mut cut: Vek<u32> = e.arena.list(e.region.blocks.len());
    e.x87_cut_blocks().for_each(|at| { cut.push(e.entry_label(at) as u32); });
    out[32..39].copy_from_slice(&[closed.t.address(), closed.n as u32, cut.t.address(),
        cut.n as u32, e.x87.guards, e.x87.relaxed_reads, e.x87.fused]);
    if e.cfg.check != 0 {
        let labels = e.private_labels();
        out[39] = labels.t.address();
        out[40] = labels.n as u32;
    }
    let head = [function, copies.unwrap_or(u32::MAX), labels.t.address(), labels.n as u32,
        e.instructions, e.loops, e.folds, e.proofs(), e.relaxed.t.address(), e.relaxed.n as u32];
    out[4..14].copy_from_slice(&head);
    out[41] = e.refusals.t.address();
    out[42] = e.refusals.n as u32;
    out[14] = e.module.functions.n as u32;
    for (k, one) in e.module.functions.items().iter().enumerate() {
        out[16 + 8 * k..24 + 8 * k].copy_from_slice(&[one.declared.address(),
            one.declared.len() as u32, one.body.bytes.address(), one.body.size as u32,
            one.body.hints.t.address(), one.body.hints.n as u32, one.body.calls.t.address(),
            one.body.calls.n as u32 | (one.body.ranged as u32) << 31]);
    }
    (Why::Emitted, 0)
}

type Made<'a> = (Emitter<'a>, u32, Option<u32>);

fn emit_formed<'a>(arena: &'a mut Arena, formed: &Region, config: Config, copied: bool)
    -> Result<Made<'a>, (Why, u32)>
{
    let index = Index::over(arena, formed.blocks);
    let region = sites::sited(arena, formed, index);
    let is_sited = region.blocks.len() != formed.blocks.len();
    let index = if is_sited { Index::over(arena, region.blocks) } else { index };
    let mut e = Emitter::new(arena, region, is_sited, index, config, copied);
    let mut copies = None;
    let mut function = config.first;
    if e.copies.len() > 0 {
        // Under the hash the copies go back into the region: its place is taken before theirs.
        copies = Some(config.first + config.hash as u32);
        function = config.first + !config.hash as u32;
        // Both functions read the ways the edges keep: made before what the first gives back.
        e.layout.edges.hints(e.arena);
        let mark = e.arena.mark();
        e.emit_function(true, None, function);
        // The region's own takes the room its working tables had.
        e.module.functions[0].settle(e.arena, mark);
    }
    e.emit_function(false, copies, function);
    if e.why.0 != Why::Emitted { Err(e.why) } else { Ok((e, function, copies)) }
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
    // The lengths and the index of the string compares are registers no operand here tells.
    let implied = match one.op {
        PCMPESTRI => 7,
        PCMPESTRM => 5,
        PCMPISTRI => 2,
        _ => 0,
    };
    let mut out = Touched { whole: implied, written: 0, changed: 0, bytes: 0 };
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
        || matches!(one.op, SHL | SHR | SAR) && one.ops[1].kind == IMM) && !one.rep && !one.lock
}

fn writes_low(one: &Ins) -> bool {
    let to = &one.ops[0];
    one.n > 0 && to.kind == REG && to.size == 1 && !to.high && to.reg < 4
}

fn live_before(one: &Ins, after: u32, precise: bool) -> u32 {
    match one.shift_count() {
        0 => after,
        count => after & !killed_by(one, count, precise) | one.reads(),
    }
}

/// With nothing relaxed a flag left undefined is still what came before made it.
fn killed_by(one: &Ins, count: i32, precise: bool) -> u32 {
    if count == -1 || repeats_compare(one) {
        0
    } else if precise {
        (one.w & !one.u) as u32
    } else {
        one.changed()
    }
}

/// The flags live into each block and after each instruction (`planFlags`).
fn plan_flags(arena: &mut Arena, region: &Region, edges: &Edges, sources: &Sources, precise: bool)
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
                let kill = killed_by(one, shift, precise);
                killed[i] |= kill;
                read[i] = read[i] & !kill | one.reads();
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
            live = live_before(one, live, precise);
        }
    }
    (live_in, after)
}

/// Whether an instruction puts the stack pointer elsewhere than a small step away.
fn moves_stack_anywhere(one: &Ins) -> bool {
    if one.op == LEAVE || matches!(one.op, XCHG | XADD) && is_pointer(&one.ops[1]) {
        return true;
    }
    if matches!(one.op, PUSH | CALL | RET | ENTER | PUSHF | POPF) || !is_stack_pointer(one) {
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

/// Whether it puts the pointer back by the frame's.
fn lets_frame_go(one: &Ins) -> bool {
    let (to, from) = (&one.ops[0], &one.ops[1]);
    one.op == LEAVE || one.n > 1 && to.kind == REG && to.size != 2 && match one.op {
        MOV => from.kind == REG && from.reg == 5,
        LEA => from.kind == MEM && from.base == 5 && from.index < 0,
        _ => false,
    }
}

fn is_record(local: u32) -> bool {
    RECORD_BITS >> local.min(31) & 1 != 0
}

/// Whether a call's store takes a local: of a record written whole, only what was written.
fn record_takes(must: Locals, written: Locals, local: u32) -> bool {
    must & bit(local::KIND) == 0 || !is_record(local) || written & bit(local) != 0
}

fn is_stack_pointer(one: &Ins) -> bool {
    one.n > 0 && is_pointer(&one.ops[0])
}

fn is_pointer(operand: &Operand) -> bool {
    operand.kind == REG && operand.reg == 4 && operand.size >= 2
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

fn stack_window(code: &[Ins], regs: usize) -> Option<StackWindow> {
    let mut values = Values::new(regs);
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
        if !moves_stack(one) && !is_stack_pointer(one)
            && !(matches!(one.op, XCHG | XADD | CMPXCHG) && is_pointer(&one.ops[1])) {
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
        ADD | XADD => flags::ADD,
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

/// The blocks a stack's proofs may reach, a block once for each that does, past which it is not
/// bounded (`STACK_REACHES` of `region.js`).
const STACK_REACHES: usize = 4096;
/// The ways out and the points a function notes at most: the JavaScript emits past them another
/// way (`WAYS_WORDS`), and they are left to it.
const EXITS_MOST: usize = 32768 / 6;
const POINTS_MOST: usize = 32768 / 3;

/// What a function's tables are sized by: its instructions and blocks, three times over where
/// that was not enough.
fn units_of(region: &Region, roomy: bool) -> usize {
    let code: usize = region.blocks.items().iter().map(|block| block.count as usize).sum();
    let units = code + 2 * region.blocks.len() + 2 * region.table_entries.n + 64;
    if roomy { 3 * units } else { units }
}

impl<'a> Emitter<'a> {
    fn new(arena: &'a mut Arena, sited: Region, is_sited: bool, index: Index, cfg: Config,
        copied: bool) -> Self
    {
        let returns = returns_of(arena, &sited, &index);
        let mmx = Mmx::of(arena, &sited);
        let comes_back = cfg.hash && (cfg.leaves[1] || !mmx.any());
        let edges = Edges::over(arena, &sited, index, &returns, comes_back);
        let layout = lay_out(arena, &sited, edges, comes_back);
        let count = sited.blocks.len();
        let mut region = sited;
        if layout.reordered {
            region.blocks = arena.room(count);
            for i in 0..count {
                region.blocks[i] = sited.blocks[layout.edges.order[i]];
            }
        }
        // Their locals are in the order of the code as it was formed.
        let simd = SimdState::of(&sited);
        let x87 = X87State::of(x87::plan_of(arena, &region, &cfg, comes_back));
        let sources = describe_accesses(arena, &region, cfg.width.slot as u8);
        let heads = if layout.looped { layout.loops } else { T::none() };
        let plan = plan_windows(arena, &region,
            Asked { regs: cfg.width.regs, code: (cfg.code_block as i64) << 32, sources, edges: Some(&layout.edges), heads,
                check_reads: cfg.check_reads,
                alone: cfg.watch_writes || cfg.own_windows });
        let owed_in = if cfg.width.bits == 64 { T::none() }
            else { owed_into(arena, &region, &layout.edges) };
        let (live_in, live_after) = plan_flags(arena, &region, &layout.edges, &sources, cfg.precise);
        // Flat over a run, addresses of the code's own are looked at at once where it reads many.
        let fixed = |from: usize| region.blocks.items().iter().flat_map(|block| region.code(block))
            .flat_map(|one| &one.ops[from..one.n.max(from as u8) as usize])
            .filter(|operand| operand.kind == MEM && operand.base < 0 && operand.index < 0).count();
        // Each case of a switch reads its own word of the table.
        let switches = cfg.width.bits == 32
            && region.blocks.items().iter().any(|block| block.exit.table != 0);
        let has_fixed = !cfg.fixed_loose && if cfg.flat {
            !cfg.check_reads && (fixed(1) >= 3 || switches)
        } else { fixed(0) > 0 };
        let (copy_index, copies) = copies_of(arena, &region, &layout, copied, comes_back);
        let leaving = arena.list(region.blocks.len());
        Emitter {
            module: Module::new(arena),
            why: (Why::Emitted, 0),
            aligned: Aligned::new(cfg.width.regs),
            cfg,
            loose: false,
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
            roster: Roster::NONE,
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
            holds_bounds: false,
            fixed_reach: 0,
            bases_held: false,
            shared: false,
            stack_run: None,
            run_local: -1,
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
            writes: T::none(),
            exposed: T::none(),
            kills: T::none(),
            sites: Vek::none(),
            last_site: T::none(),
            points: Vek::none(),
            segment: None,
            segments_begun: false,
            stores_outside: false,
            record_mixed: false,
            loop_at: -1,
            loop_points: 0,
            returned: false,
            rejoins: Vek::none(),
            emitted: T::none(),
            block_index: 0,
            block_retired: 0,
            block_carried: 0,
            block_depth: 0,
            at: 0,
            current: 0,
            flags_after_of: -1,
            flags_after: ARITH_FLAGS | DF,
            pending: None,
            carry_bit: -1,
            bit_local: -1,
            leaving,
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
            below: false,
            stack_next: false,
            fixed_next: -1,
            mem_plan: MemPlan::None,
            slot: 0,
            access_used: false,
            streams: LoopPlan { slots: T::none(), streams: Vek::none(), ranges: Vek::none(), turns: 0, short: None,
                forward: false },
            x87,
            simd,
            strings: StringLocals::NONE,
            mmx,
            comes_back,
            by_path: comes_back && cfg.width.bits == 32,
            instructions: 0,
            loops: 0,
            folds: 0,
            relaxed: Vek::none(),
            refusals: Vek::none(),
            refused: None,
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
        let units = units_of(&self.region, self.cfg.roomy);
        // By a unit of code, what nine functions in ten of large regions keep within: the most seen
        // is 280 bytes, 6 calls, 2 hints and 2.5 ways out, which the roomy have.
        let bytes = if self.x87.plan.is_some() || self.mmx.any() { 192 } else { 112 };
        self.copy_function = copies;
        self.b = Body::new(self.arena, bytes * units, 4 * units);
        self.roster = Roster::new(self.arena, PARAMS, 256 + units / 2);
        self.b.wide = self.cfg.memory64.then_some(Wide { roster: self.roster, range: None });
        for &kind in self.cfg.width.locals.iter().chain(self.cfg.width.upper) {
            self.roster.push(kind);
        }
        self.strings = StringLocals::NONE;
        self.begin_simd();
        self.begin_mmx();
        self.begin_x87(copies);
        self.bit_local = -1;
        self.lazy = [-1; lazy::COUNT];
        self.byte_locals = [-1; 4];
        self.controls = self.arena.list(4 * count + 64 + self.region.table_entries.n);
        self.guard_at = -1;
        self.deferred = self.arena.list(units + units / 4);
        self.exits = self.arena.list((units + units / 8 + 32).min(EXITS_MOST));
        self.fixed_frames = self.arena.list(units.min(1024));
        self.stack_delta = -1;
        self.uses_stack_delta = false;
        self.stack_proofs = self.arena.table(count, false);
        self.proof_count = 0;
        self.stack_low = 0;
        self.stack_high = 0;
        self.stack_rebased = self.cfg.stack_rebased || !self.cfg.flat && !self.bounded_stack();
        self.loose = self.cfg.loose && !self.stack_rebased;
        self.holds_bounds = false;
        self.fixed_reach = 0;
        self.bases_held = false;
        self.shared = false;
        self.stack_run = None;
        self.run_local = -1;
        self.writes = self.arena.table(count, 0);
        self.exposed = self.arena.table(count, 0);
        self.kills = self.arena.table(count, None);
        self.sites = self.arena.list(count + 1);
        self.last_site = self.arena.table(count, -1);
        self.points = self.arena.list((units + units / 8 + 32).min(POINTS_MOST));
        self.segment = None;
        self.segments_begun = false;
        self.stores_outside = false;
        self.record_mixed = false;
        self.loop_at = -1;
        self.returned = false;
        self.rejoins = self.arena.list(count + 1);
        self.emitted = self.arena.table(count, false);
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
        self.leaving.n = 0;
        // One each time a block is emitted: a loop's turns may be, tested and not.
        self.refusals = self.arena.list(units);
        self.refused = None;
    }

    pub fn current(&self) -> &Ins {
        &self.region.ins.t.items()[self.current as usize]
    }

    /// The slot of the plan the current access goes by.
    pub fn selected(&self) -> Selected {
        Selected(self.slot)
    }

    pub fn new_local(&mut self, kind: u8) -> u32 {
        self.roster.push(kind)
    }

    pub fn lazy(&mut self, which: usize) -> u32 {
        if self.lazy[which] < 0 {
            self.lazy[which] = self.new_local(match which {
                lazy::WHOLE => I64,
                lazy::RANGE_BASE if self.cfg.memory64 => I64,
                lazy::FRAME_ENTRY | lazy::RUN_DELTA => self.cfg.delta_type(),
                lazy::RUN_TOP | lazy::STACK_FROM | lazy::STACK_SPAN | lazy::STACK_WAS =>
                    self.cfg.width.register,
                _ => I32,
            }) as i32;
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

    pub fn open_loop(&mut self, id: u32) {
        if self.segment.is_some() && self.loop_at < 0 {
            self.loop_at = self.controls.n as i32;
            self.loop_points = self.points.n;
        }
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
        if self.controls.n as i32 == self.loop_at {
            self.close_loop();
        }
        self.b.end();
    }

    pub fn depth_of(&self, id: u32) -> u32 {
        self.controls.n as u32 - self.open_at[id] as u32
    }

    pub fn branch(&mut self, id: u32) {
        let depth = self.depth_of(id);
        self.b.br(depth);
    }

    /// The same where what is on the stack is not zero.
    pub fn branch_if(&mut self, id: u32) {
        let depth = self.depth_of(id);
        self.b.br_if(depth);
    }

    /// Whether what is written here is on every later way through the block.
    pub fn straight(&self) -> bool {
        self.controls.n == self.block_depth
    }

    // --- The registers.

    /// A register's local, a low byte kept apart from it put back first.
    pub fn register(&mut self, r: i8) -> u32 {
        if self.owed_bytes >> r & 1 != 0 {
            self.pay_byte(r);
        }
        self.cfg.register(r as u32)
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
        let whole = self.cfg.register(r as u32);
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
        let whole = self.cfg.register(r as u32);
        self.b.get(whole).i32(0xff).op(op::AND);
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
            self.stack_delta = self.new_local(self.cfg.delta_type()) as i32;
        }
        self.stack_delta as u32
    }

    fn load_stack_delta(&mut self) {
        if !self.stack_rebased && !self.cfg.flat {
            self.defer(Fix::Delta);
            let delta = self.stack_delta();
            self.b.touch(delta, 3);
        }
    }

    pub fn fixed_frame_delta(&mut self, address: u32, size: u8) -> i32 {
        let frame = address >> 16;
        let held = self.fixed_frames.items().iter().position(|fixed| fixed.frame == frame);
        let at = held.unwrap_or_else(|| {
            let (local, pages) = (self.new_local(self.cfg.delta_type()), self.arena.list(16));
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

    /// Emits the function of the loops' blocks (`copy`), or the region's, which enters the other
    /// at `copies`. `function` is the region's index, which the copies go back to.
    fn emit_function(&mut self, copy: bool, copies: Option<u32>, function: u32) {
        self.begin(copy);
        let count = self.region.blocks.len();
        if let Some(copies) = copies {
            self.plans[REGION_PLAN].reset_locals();
            self.b.get(local::LABEL).i32(2 * count as i32).op(op::GE_U);
            self.open_guard(name::ANY);
            (0..PARAMS).for_each(|param| { self.b.get(param); });
            if self.cfg.tail_calls {
                self.b.return_call(copies);
            } else {
                self.b.call(copies).leave();
            }
            self.close();
        }
        self.defer(Fix::Bases);
        if self.cfg.memory64 && self.cfg.placed {
            let range = if self.is_long() { self.lazy(lazy::RANGE_BASE) } else { RANGE };
            self.b.wide = Some(Wide { roster: self.roster, range: Some(RangeAt::Local(range)) });
        }
        self.prologue();
        self.defer(Fix::Open);
        self.open(name::OUT, EMPTY);
        self.open(name::EMPTIED, EMPTY);
        self.x87_entry_check();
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
        let entry = self.region.entry as i32;
        self.push_state().i32(entry);
        self.b.at(STORE, self.cfg.state + self.cfg.at().eip).byte(0);
        self.close();
        if !self.dispatched_again {
            self.b.bytes[dispatch] = 0x02;
        }
        self.close();
        self.clear_record(|_| true);
        self.close();
        self.defer(Fix::Tails);
        if self.cfg.hash {
            self.store_wide(-1);
            let chained = self.by_path;
            self.defer(Fix::Store { regs: Regs::Uncarried, chained, site: -1, point: -1 });
            self.transfer(function);
            self.defer(Fix::Store { regs: Regs::All, chained: true, site: -1, point: -1 });
            self.store_ip();
        } else {
            self.defer(Fix::Store { regs: Regs::All, chained: false, site: -1, point: -1 });
            self.store_ip();
            self.store_wide(-1);
        }
        self.b.get(local::T0);
        self.fill_deferred();
        let mut kinds = self.roster.kinds().t;
        let count = self.roster.kinds().n;
        let kept = numbering::number_locals(self.arena, PARAMS as usize,
            &mut kinds.items_mut()[..count], &mut self.b);
        self.module.function(self.arena, &kinds.items()[..kept], self.b);
    }

    /// Goes on to the next region where the run may: back into the region's own from a copy, else
    /// through the entry hash.
    fn transfer(&mut self, function: u32) {
        self.b.get(local::T0).i32(exit::UNTRANSLATED as i32).op(op::EQ).get(local::BUDGET).i32(0)
            .op(op::GT_S).op(op::AND);
        self.open_if(name::ANY, EMPTY);
        for k in 0..self.rejoins.n {
            let (address, label) = self.rejoins[k];
            self.b.get(local::EIP).i32(address as i32).op(op::EQ);
            if self.x87.active {
                self.b.get(local::X87_TOP).i32(self.cfg.entry_top as i32).op(op::EQ).op(op::AND);
            }
            self.open_if(name::ANY, EMPTY);
            if self.cfg.check != 0 {
                // With its own top: a module may hold the region at several.
                self.check_transfer(BACK, address, label as i64 | (self.cfg.entry_top as i64) << 32);
            }
            self.b.i32(label);
            (1..PARAMS).for_each(|param| { self.b.get(param); });
            self.b.return_call(function);
            self.close();
        }
        self.pass_on();
        self.close();
    }

    /// Says whose the transfer that follows is, where transfers are checked.
    fn note_caller(&mut self) {
        if self.cfg.check != 0 {
            self.b.i32(self.region.entry as i32).global_set(self.cfg.caller);
        }
    }

    /// Tells of a way taken inside the module, with the label it goes by: where to is in EIP, or
    /// in COUNT for a call's prediction.
    fn check_transfer(&mut self, path: i32, address: u64, label: i64) {
        self.b.i32(path).i32(self.region.entry as i32);
        if path == BACK {
            self.b.get(local::EIP);
            if self.x87.active { self.b.get(local::X87_TOP) } else { self.b.i32(-1) };
        } else {
            let top = self.x87_current_top();
            if self.is_long() {
                self.b.get(LONG_WIDE).op(op::WRAP);
            } else {
                self.b.get(local::COUNT);
            }
            self.b.i32(top);
        }
        self.b.i32(address as u32 as i32).long(label).call(self.cfg.check);
    }

    /// Calls the module's transfer in this function's place, the state carried in its parameters.
    fn pass_on(&mut self) {
        self.note_caller();
        self.b.get(local::EIP);
        (1..PARAMS).for_each(|param| { self.b.get(param); });
        self.b.return_call(self.cfg.transfer);
    }

    /// Leaves by a `ret`: through the hash without coming back to the function's own way out.
    pub fn return_out(&mut self) {
        if self.cfg.counts != 0 {
            // As one that left, till it is known to answer a call.
            self.count(mechanism::RET_LEFT);
            self.push_state().i32(1);
            self.b.at(STORE, self.cfg.state + call_stack::COUNTED);
        }
        // Long mode's goes by the shared way out: its stores in line cost a hot loop its registers.
        if !self.cfg.hash || self.is_long() {
            self.exit_dynamic(exit::UNTRANSLATED);
            return;
        }
        self.charge();
        self.x87_normalise();
        self.store_wide(-1);
        self.b.place();
        let point = if self.by_path { self.note_point(Stores::Return, false) } else { -1 };
        self.defer(Fix::Store { regs: Regs::Uncarried, chained: false, site: -1, point });
        self.pass_on();
    }

    /// Makes a call to code outside the region as a wasm call, and goes on after it where the
    /// callee came back to it. `target` is none where it lies in the count local.
    pub fn call_and_return(&mut self, next: u64, target: Option<u32>, noted: Option<u32>) {
        self.count(if target.is_some() { mechanism::CALL_REL } else { mechanism::CALL_INDIRECT });
        self.count_apart();
        self.charge();
        match target {
            Some(target) => self.b.i32(target as i32),
            None => self.b.get(local::COUNT),
        };
        self.b.set(local::EIP);
        if self.stale_check {
            self.stale_check = false;
            self.b.get(local::STALE);
            self.open_guard(name::ANY);
            self.exit_dynamic(exit::STALE);
            self.close();
        }
        let top = self.x87_before_call(next);
        let block = self.block_index;
        let exposed = match self.segment {
            Some(segment) => self.exposed_of(&segment),
            None => T::none(),
        };
        let emptied = !self.by_path && self.flags_live_at(next) & ARITH_FLAGS == 0;
        let site = self.sites.push(Site {
            block, written: self.b.written[0], must: if self.by_path { self.b.must } else { 0 },
            exposed, after: self.arena.table(1, 0), emptied,
            reloads: if self.by_path { 0 } else { Locals::MAX }, previous: self.last_site[block],
        }) as i32;
        self.last_site[block] = site;
        self.store_wide(site);
        self.defer(Fix::Store { regs: Regs::Uncarried, chained: false, site, point: -1 });
        self.note_caller();
        self.push_state().i32(next as u32 as i32);
        self.b.at(STORE, self.cfg.state + call_stack::NEXT);
        let noted = noted.filter(|_| self.samples());
        if let Some(site) = noted {
            self.push_state().i32(site as i32);
            self.b.at(STORE, self.cfg.state + call_stack::SITE);
        }
        self.b.get(local::EIP);
        (1..PARAMS).for_each(|param| { self.b.get(param); });
        self.b.call(if noted.is_some() { self.cfg.sampled_call } else { self.cfg.guest_call });
        self.b.tee(local::T0).i32(exit::RETURNED as i32).op(op::NE);
        self.open_guard(name::ANY);
        self.count(mechanism::CALL_ELSEWHERE);
        self.b.get(local::T0).leave();
        self.close();
        self.at_state(call_stack::BUDGET).set(local::BUDGET);
        self.defer(Fix::Load { regs: Regs::None, record: true, site });
        self.load_vectors();
        self.mmx_load();
        self.x87_prologue();
        self.defer(Fix::Load { regs: Regs::All, record: false, site });
        if !self.cfg.flat {
            self.defer(Fix::Frames);
        }
        self.open_segment(block, site, false);
        self.x87_after_call(next, top);
        self.check_frames_after(next);
        self.returned = true;
    }

    /// Whether the block's way out is noted for the runtime, which forms again what it sees.
    pub fn samples(&self) -> bool {
        self.cfg.profile > 0 && !self.region.blocks[self.block_index].exit.quiet
    }

    /// Notes where a way out went, one in `CALL_STRIDE`: its site, and its target or what COUNT holds.
    pub fn sample(&mut self, site: u32, target: Option<u32>) {
        if !self.samples() {
            return;
        }
        let at = self.cfg.profile;
        self.push_state().at(LOAD, at + call_profile::ASKED);
        self.b.when(EMPTY);
        self.push_state();
        self.push_state().at(LOAD, at + call_profile::COUNT).tee(local::T1).i32(1).op(op::ADD).at(STORE, at + call_profile::COUNT);
        self.b.get(local::T1).i32(sampled::HASH).op(op::MUL).i32(32 - sampled::SHIFT).op(op::SHR_U).op(op::EQZ);
        self.b.when(EMPTY);
        self.b.get(local::T1).i32(sampled::SHIFT).op(op::SHR_U).i32(15).op(op::AND).i32(3).op(op::SHL);
        self.add_state().tee(local::T1);
        self.b.i32(site as i32).at(STORE, at + call_profile::SITE);
        self.b.get(local::T1);
        match target {
            Some(target) => self.b.i32(target as i32),
            None => self.b.get(local::COUNT),
        };
        self.b.at(STORE, at + call_profile::TARGET).end().end();
    }

    /// Notes a branch to code left out as cold.
    fn sample_cold(&mut self, target: u64) {
        let block = self.region.blocks[self.block_index];
        let cold = self.region.targets(&block).iter().enumerate()
            .any(|(k, &to)| k < 8 && to == target && block.exit.cold >> k & 1 != 0);
        if cold {
            let site = self.region.ins[block.first + block.count - 1].eip;
            self.sample(site, Some(target as u32));
        }
    }

    /// Compares an indirect call's target with the callees it was seen to go to.
    pub fn go_to_predicted(&mut self) {
        let block = self.region.blocks[self.block_index];
        if !block.exit.predicted {
            return;
        }
        let mut callees: Vek<u64> = self.arena.list(block.exit.count as usize);
        for &target in self.region.targets(&block) {
            if self.layout.edges.get(target) >= 0 {
                callees.push(target);
            }
        }
        if callees.n == 0 {
            return;
        }
        self.charge();
        if self.stale_check {
            self.b.get(local::STALE).op(op::EQZ);
            self.open_if(name::ANY, EMPTY);
        }
        // By address: the same code for the same callees, however they were named.
        for k in 1..callees.n {
            let mut at = k;
            while at > 0 && callees[at - 1] > callees[at] {
                callees.t.items_mut().swap(at - 1, at);
                at -= 1;
            }
        }
        self.compare_callees(callees, 0, callees.n);
        if self.stale_check {
            self.close();
        }
    }

    /// Pushes how a call's target compares with a callee, long mode's the whole quadwords.
    fn push_callee(&mut self, callee: u64, narrow: u8, whole: u8) {
        if self.is_long() {
            self.b.get(LONG_WIDE);
            self.code_address(callee as u32);
            self.b.op(whole);
        } else {
            self.b.get(local::COUNT).i32(callee as u32 as i32).op(narrow);
        }
    }

    fn compare_callees(&mut self, callees: Vek<u64>, from: usize, to: usize) {
        /// The most compared one after another; more are halved first.
        const CHAIN: usize = 8;
        if to - from > CHAIN {
            let middle = (from + to) / 2;
            self.push_callee(callees[middle], op::LT_U, op::LT_U_64);
            self.open_if(name::ANY, EMPTY);
            self.compare_callees(callees, from, middle);
            self.b.otherwise();
            self.compare_callees(callees, middle, to);
            self.close();
            return;
        }
        for k in (from..to).rev() {
            self.push_callee(callees[k], op::EQ, op::EQ_64);
            self.open_if(name::ANY, EMPTY);
            if self.cfg.check != 0 {
                let label = self.entry_label(self.layout.edges.get(callees[k]) as usize);
                self.check_transfer(PREDICTED, callees[k], label as i64);
            }
            self.count(mechanism::CALL_PREDICTED);
            self.jump_to(callees[k]);
            self.close();
        }
    }

    /// Tests, once a call came back, that the frames the function assumes serve it still.
    fn check_frames_after(&mut self, next: u64) {
        let block = self.layout.edges.get(next);
        self.check_frames_past(next, Fix::StackCall(block));
    }

    fn check_frames_past(&mut self, next: u64, proof: Fix) {
        if self.cfg.flat {
            return;
        }
        let stack = !self.stack_rebased && (self.stack_low != 0 || self.stack_high != 0);
        for (asked, fix, vector) in [(stack, proof, STACK_FRAME_MISS),
            (self.has_fixed, Fix::Fixed, FIXED_FRAME_MISS)] {
            if asked {
                self.defer(fix);
                self.open_guard(name::ANY);
                self.exit_at(next, exit::UNTRANSLATED, vector);
                self.close();
            }
        }
    }

    // --- The state.

    /// Pushes where a part of the runtime's memory lies, kept in a local of the function's.
    fn push_base(&mut self, global: u32, which: usize) {
        let held = if self.bases_held { self.lazy[which] } else { self.lazy(which) as i32 };
        if held < 0 {
            self.b.global_get(global);
        } else {
            self.b.get(held as u32);
        }
    }

    /// Pushes where the process's range lies: a parameter, in long mode the module's global, whose
    /// registers take the parameters.
    pub fn push_range(&mut self) {
        self.b.ranged = true;
        if self.cfg.memory64 {
            // The code's addresses are offsets from the range, which each access adds: a zero in its
            // place, never one with a constant stored before it.
            self.b.byte(0x41).byte(0);
        } else if self.is_long() {
            self.push_base(RANGE_GLOBAL, lazy::RANGE_BASE);
        } else {
            self.b.get(RANGE);
        }
    }

    /// Pushes where the state begins.
    pub fn push_state(&mut self) -> &mut Body {
        if self.cfg.moved {
            self.push_range();
        } else if self.cfg.shared {
            self.push_base(self.cfg.state_global, lazy::STATE_BASE);
        } else {
            self.b.i32(0);
        }
        &mut self.b
    }

    /// Pushes where the tables begin.
    pub fn at_tables(&mut self) -> &mut Body {
        if self.cfg.moved {
            self.push_range();
        } else if self.cfg.shared {
            self.push_base(self.cfg.tables_global, lazy::TABLES_BASE);
        } else {
            self.b.i32(0);
        }
        &mut self.b
    }

    /// Loads a word of the state block.
    pub fn at_state(&mut self, offset: u32) -> &mut Body {
        let offset = self.cfg.state + offset;
        self.push_state().at(LOAD, offset)
    }

    /// A distance into the state on the stack becomes its place.
    fn add_state(&mut self) -> &mut Body {
        if self.cfg.shared || self.cfg.moved && !self.cfg.memory64 {
            self.push_state().op(op::ADD);
        }
        &mut self.b
    }

    /// Loads a word of the state block, the distance to it on the stack.
    pub fn into_state(&mut self, offset: u32) -> &mut Body {
        self.add_state();
        let offset = self.cfg.state + offset;
        self.b.at(LOAD, offset)
    }

    pub fn is_long(&self) -> bool {
        self.cfg.width.bits == 64
    }

    /// Whether a local with a place in the state holds a quadword: long mode's registers and its
    /// record's result and operands.
    fn is_wide(&self, local: u32) -> bool {
        self.is_long() && (matches!(local, local::RES | local::OP1 | local::OP2)
            || self.cfg.width.locals_of.contains(&(local as u8)))
    }

    /// Stores a local to the state block.
    fn store_state(&mut self, local: u32, offset: u32) {
        let access = if self.is_wide(local) { STORE_I64 } else { STORE };
        let offset = self.cfg.state + offset;
        self.push_state().get(local).at(access, offset);
    }

    /// Loads one from there.
    fn load_local(&mut self, local: u32, offset: u32) {
        let access = if self.is_wide(local) { LOAD_I64 } else { LOAD };
        let offset = self.cfg.state + offset;
        self.push_state().at(access, offset).set(local);
    }

    /// Makes the quadword on the stack a doubleword where registers are quadwords, and back.
    pub fn narrow(&mut self) {
        if self.is_long() {
            self.b.op(op::WRAP);
        }
    }

    fn widen(&mut self) {
        if self.is_long() {
            self.b.op(op::EXTEND_U);
        }
    }

    /// Pushes the stack pointer's low half.
    fn push_stack_low(&mut self) {
        let esp = self.cfg.register(4);
        self.b.get(esp);
        self.narrow();
    }

    /// Adds to what says the pointer may not be on its stack: one past 4 GiB is on none.
    fn or_stack_high(&mut self) {
        if self.is_long() {
            let esp = self.cfg.register(4);
            self.b.get(esp).i64(32).op(op::SHR_U_64).op(op::WRAP).op(op::OR);
        }
    }

    pub fn defer(&mut self, fix: Fix) {
        let at = self.b.place();
        self.deferred.push((at as u32, fix));
    }

    /// Stores the vectors and the x87 where the state goes back to its block, at a call's `site`
    /// those written before it. They wait for the whole body: a way out in a loop has what the
    /// loop writes further on.
    fn store_wide(&mut self, site: i32) {
        if self.x87.active && !self.mixed() {
            self.defer(Fix::X87);
        } else {
            self.b.place();
        }
        if self.simd.any() {
            self.defer(Fix::Vectors(site));
        }
        if self.x87.active {
            self.x87_epilogue();
        }
        self.mmx_store();
    }

    fn prologue(&mut self) {
        let used = self.cfg.used + (self.region.entry.wrapping_mul(entry_hash::FACTOR as u32) >> entry_hash::USED_SHIFT);
        let placed = self.cfg.placed;
        let offset = if placed { used } else { 0 };
        let base = |e: &mut Self| {
            if placed {
                e.push_range();
            } else {
                e.b.i32(used as i32);
            }
        };
        base(self);
        self.b.at(LOAD_8U, offset).i32(1).op(op::AND).op(op::EQZ).when(EMPTY);
        base(self);
        base(self);
        self.b.at(LOAD_8U, offset).i32(1).op(op::OR).at(STORE_8, offset).end();
        self.b.i32(1).global_set(self.cfg.entered);
        self.defer(Fix::Load { regs: Regs::None, record: true, site: -1 });
        self.load_vectors();
        self.mmx_load();
        self.x87_prologue();
        self.defer(Fix::Load { regs: Regs::Uncarried, record: false, site: -1 });
        if !self.cfg.flat {
            self.load_stack_delta();
            self.defer(Fix::Frames);
        }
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
        let stack = !self.cfg.flat && !self.stack_rebased
            && (self.stack_low != 0 || self.stack_high != 0);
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
    pub fn by_label(&mut self, of: T<i32>) -> T<i32> {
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
        for offset in [self.cfg.at().eip, self.cfg.at().previous_ip] {
            if self.is_long() {
                let offset = self.cfg.state + offset;
                self.push_state().get(local::EIP).op(op::EXTEND_U);
                if self.cfg.code_block != 0 {
                    self.b.long((self.cfg.code_block as i64) << 32).op(op::OR_64);
                }
                self.b.at(STORE_I64, offset);
            } else {
                self.store_state(local::EIP, offset);
            }
        }
        self.push_state();
        self.at_state(self.cfg.at().counter);
        self.at_state(self.cfg.at().origin).op(op::ADD).get(local::BUDGET).op(op::SUB);
        self.b.at(STORE, self.cfg.state + self.cfg.at().counter);
    }

    // --- What was put off till the whole was known.

    fn fill_deferred(&mut self) {
        let mut main = self.b;
        let on_entry = if self.by_path || self.sites.n > 0 { self.written_on_entry() } else { T::none() };
        let kinds = if self.by_path { self.plan_paths(&main, on_entry) } else { Vek::none() };
        let tails = self.exit_tails();
        let shared = if tails.n > 0 { tails.n as u32 + 1 } else { 0 };
        let windows = self.plan_fixup_locals();
        let marks = main.hints.n + main.calls.n + self.deferred.n + 256;
        let most = if self.cfg.roomy { 3 } else { 1 };
        // Eight stores, each of an address and an offset.
        let vectors = self.deferred.items().iter()
            .filter(|(_, fix)| matches!(fix, Fix::Vectors(_) | Fix::Mmx)).count();
        let room = main.size + 1536 + 128 * self.fixed_frames.n + 128 * vectors
            + most * (28 * self.deferred.n + 24 * self.region.blocks.len())
            + if self.x87.active { 1024 * (self.deferred.items().iter()
                .filter(|(_, fix)| matches!(fix, Fix::X87 | Fix::Load { .. })).count()) } else { 0 };
        self.b = main.follow(self.arena, room, marks);
        for k in 0..self.deferred.n {
            let (at, fix) = self.deferred[k];
            if let Fix::Exit(row) = fix {
                let out = self.exits[row];
                self.b.span(&mut main, out.at as usize);
                if out.link > 0 {
                    self.b.br(out.depth + out.link as u32);
                    continue;
                }
                if let Some(code) = out.code {
                    self.exit_code(code, out.emptied && self.by_path);
                }
                self.b.br(if !self.by_path && out.emptied { out.depth - 1 }
                    else if out.entry == 0 { out.depth }
                    else { out.depth + shared + out.entry as u32 });
                continue;
            }
            self.b.span(&mut main, at as usize);
            match fix {
                Fix::Exit(_) => {}
                Fix::Bases => self.fill_bases(),
                Fix::Record => self.fill_record(),
                Fix::StackEntry => self.fill_stack_check(windows.as_ref(), fix),
                Fix::StackProof | Fix::StackCall(_) | Fix::StackHost(_) =>
                    self.fill_stack_check(None, fix),
                Fix::Fixed if self.fixed_reach > 0 => {
                    let past = (self.fixed_reach - WIDEST - NULL_RANGE).max(0);
                    self.b.i32(past as i32);
                    self.at_state(self.cfg.run_top).op(op::GE_U);
                }
                Fix::Fixed if self.fixed_frames.n > 0 => {
                    let bits = self.lazy(lazy::FIXED_BITS);
                    self.b.get(bits);
                }
                Fix::Fixed => {
                    self.b.i32(0);
                }
                Fix::Frames => self.fill_frames(),
                Fix::Delta => self.fill_stack_delta(),
                Fix::Open => {
                    if self.lazy[lazy::RUN_TOP] >= 0 {
                        let top = self.lazy[lazy::RUN_TOP] as u32;
                        self.at_state(self.cfg.run_top);
                        self.widen();
                        self.b.set(top);
                    }
                    let kinds = if kinds.n > 1 { kinds.n as u32 } else { 0 };
                    (0..kinds + shared).for_each(|_| { self.b.byte(0x02).byte(EMPTY); });
                }
                Fix::Tails => {
                    self.fill_tails(&tails);
                    self.fill_kinds(&kinds);
                }
                Fix::X87 => self.x87_store(|local| main.writes(local)),
                Fix::Vectors(site) => {
                    let due = if site < 0 { 0 } else {
                        let Site { block, written, .. } = self.sites[site as usize];
                        written | on_entry[block]
                    };
                    self.store_vectors(|local| site < 0 || due & bit(local) != 0);
                }
                Fix::Mmx => self.fill_mmx(),
                Fix::Load { regs, record, site } => self.fill_load(&main, regs, record, site),
                Fix::Store { regs, chained, site, point } =>
                    self.fill_store(&main, regs, chained, site, point, on_entry),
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
            self.exit_code(tail.code, tail.emptied);
            if k + 1 < count || tail.entry > 0 {
                self.b.br(count - 1 - k + tail.entry as u32);
            }
        }
        self.b.byte(0x0b);
    }

    fn fill_kinds(&mut self, kinds: &Vek<Locals>) {
        for j in 0..kinds.n {
            if j > 0 {
                self.b.byte(0x0b);
            }
            let width = self.cfg.width;
            for r in (0..width.regs as u32).filter(|&r| !width.carried.contains(&(r as u8))) {
                let local = self.cfg.register(r);
                if kinds[j] & bit(local) != 0 {
                    self.store_state(local, self.cfg.width.slot * r);
                }
            }
            for (k, local) in RECORD.into_iter().enumerate() {
                if kinds[j] & bit(local) != 0 {
                    self.store_state(local, self.cfg.at().record[k]);
                }
            }
            if kinds[j] & bit(local::FLAGS) != 0 {
                self.store_state(local::FLAGS, self.cfg.at().eflags);
            }
            if j + 1 < kinds.n {
                self.b.br((kinds.n - 1 - j) as u32);
            }
        }
        if kinds.n > 1 {
            self.b.byte(0x0b);
        }
    }

    fn fill_bases(&mut self) {
        self.bases_held = true;
        for (which, global) in [(lazy::RANGE_BASE, RANGE_GLOBAL), (lazy::STATE_BASE, self.cfg.state_global),
            (lazy::TABLES_BASE, self.cfg.tables_global)] {
            if self.lazy[which] >= 0 {
                self.b.global_get(global).set(self.lazy[which] as u32);
            }
        }
    }

    /// Reads the record whoever came before left in the state block, where the function was
    /// entered without it.
    fn fill_record(&mut self) {
        if self.record_mixed {
            return;
        }
        self.b.get(local::KIND).i32(RECORD_ABSENT).op(op::EQ).unlikely().when(EMPTY);
        for (k, local) in RECORD.into_iter().enumerate() {
            self.load_local(local, self.cfg.at().record[k]);
        }
        self.b.end();
    }

    fn record_here(&mut self) {
        if self.by_path {
            self.b.touch(local::KIND, 1);
            self.defer(Fix::Record);
        }
    }

    /// Loads what the function uses of the state: all as it is entered, what is read again
    /// after a call (`site`).
    fn fill_load(&mut self, main: &Body, regs: Regs, record: bool, site: i32) {
        let reloads = if site < 0 { Locals::MAX } else { self.sites[site].reloads };
        let wanted = |local: u32| main.uses(local) && reloads & bit(local) != 0;
        for r in 0..self.cfg.width.regs as u32 {
            let local = self.cfg.register(r);
            let due = if self.cfg.carried(r) { regs == Regs::All && reloads & bit(local) != 0 }
                else { regs != Regs::None && wanted(local) };
            if due {
                self.load_local(local, self.cfg.width.slot * r);
            }
        }
        if regs != Regs::None {
            self.x87_load(|local| main.uses(local));
        }
        if !record {
            return;
        }
        if self.by_path && !self.record_mixed {
            if RECORD.iter().any(|&local| wanted(local)) {
                self.b.i32(RECORD_ABSENT).set(local::KIND);
            }
        } else if site >= 0 && self.sites[site].emptied {
            self.clear_record(|local| main.uses(local));
        } else {
            for (k, local) in RECORD.into_iter().enumerate() {
                if wanted(local) {
                    self.load_local(local, self.cfg.at().record[k]);
                }
            }
        }
        if wanted(local::FLAGS) {
            self.at_state(self.cfg.at().eflags).set(local::FLAGS);
        }
    }

    /// Stores to the state what a way out planned (`point`), what a call's callee may read
    /// (`site`), or all; `chained`, what the ways out left to be stored once for them all.
    fn fill_store(&mut self, main: &Body, regs: Regs, chained: bool, site: i32, point: i32,
        on_entry: T<Locals>)
    {
        let planned = if point < 0 { None } else {
            match self.points[point].stores {
                Stores::Bits(bits) => Some(bits),
                _ => Some(0),
            }
        };
        let held = if site < 0 { None } else { Some(self.sites[site]) };
        let cfg = self.cfg;
        let due = |local: u32, carried: bool| match (planned, held) {
            (Some(bits), _) => bits & store_bit(local) != 0,
            _ if chained => carried,
            (_, Some(site)) => (site.written | on_entry[site.block]) & bit(local) != 0,
            _ => true,
        };
        for r in 0..cfg.width.regs as u32 {
            let local = cfg.register(r);
            let carried = cfg.carried(r);
            let asked = if carried { regs == Regs::All } else { main.writes(local) };
            if asked && due(local, carried) {
                self.store_state(local, cfg.width.slot * r);
            }
        }
        for (k, local) in RECORD.into_iter().enumerate() {
            let taken = held.is_none_or(|site| planned.is_some()
                || record_takes(site.must, site.written, local));
            if main.writes(local) && due(local, false) && taken {
                self.store_state(local, self.cfg.at().record[k]);
            }
        }
        if main.writes(local::FLAGS) && due(local::FLAGS, false) {
            self.store_state(local::FLAGS, self.cfg.at().eflags);
        }
    }

    fn fill_stack_delta(&mut self) {
        if !self.uses_stack_delta {
            return;
        }
        let delta = self.stack_delta();
        self.push_stack_low();
        self.b.i32(1).op(op::SUB);
        self.frame_slot();
        self.load_mmu();
        self.mask_entry();
        self.b.set(delta);
    }

    fn fill_frames(&mut self) {
        let bits = self.lazy(lazy::FIXED_BITS);
        self.b.i32(0).set(bits);
        for k in 0..self.fixed_frames.n {
            let Fixed { frame, local, pages } = self.fixed_frames[k];
            self.b.i32(self.cfg.entry_bytes() as i32 * frame as i32);
            self.load_mmu();
            self.b.set(local);
            self.fixed_frame_miss(local, pages.items());
            self.b.get(bits).op(op::OR).set(bits);
            self.b.get(local);
            self.mask_entry();
            if self.cfg.memory64 {
                // Its frame's high half, none below 4 GiB, where every fixed one lies.
                self.b.i64(0).op(op::ADD_64);
            }
            self.b.set(local);
        }
    }

    /// The way out's stores of the x87 to a memory64 park their values, before any check does.
    fn plan_x87_scratch(&mut self) {
        if !self.x87.active || self.mmx.any() {
            return;
        }
        if (0..8).any(|k| self.b.writes(self.x87.register(k))) {
            self.roster.scratch(F64, false);
        }
        if self.x87.has_marks() && self.cfg.at().x87_exact != 0 {
            self.roster.scratch(I64, false);
        }
    }

    /// The locals the fills need, and the entries' stack windows.
    fn plan_fixup_locals(&mut self) -> Option<Windows> {
        if self.cfg.memory64 {
            self.plan_x87_scratch();
        }
        let mut windows = None;
        for k in (0..self.deferred.n).rev() {
            let fix = self.deferred[k].1;
            if fix == Fix::Frames || fix == Fix::Fixed && self.fixed_frames.n > 0 {
                self.lazy(lazy::FIXED_BITS);
            }
            if matches!(fix, Fix::StackEntry | Fix::StackProof | Fix::StackCall(_)
                | Fix::StackHost(_))
                && self.uses_stack_delta {
                if fix == Fix::StackEntry {
                    let entries = self.entry_windows();
                    if entries.count > 1 {
                        self.lazy(lazy::STACK_MISSED);
                    }
                    windows = Some(entries);
                }
                self.lazy(lazy::STACK_LIMIT);
                self.holds_bounds |= matches!(fix, Fix::StackCall(_));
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
    /// After a call it is the pointer the caller left, or one not known; after the host's, the
    /// one the block expects.
    fn fill_stack_check(&mut self, windows: Option<&Windows>, how: Fix) {
        if !self.uses_stack_delta {
            self.b.i32(0);
            return;
        }
        let (mut low, mut high) = (-self.stack_low, self.stack_high);
        if let Fix::StackCall(block) | Fix::StackHost(block) = how {
            let known = block >= 0 && self.stack_reached[block];
            let offset = if known { self.stack_offset[block] } else { 0 };
            if known && how == Fix::StackCall(block) {
                self.fill_return_check(offset);
                return;
            }
            if known {
                (low, high) = (offset + low, high - offset);
            } else {
                low += high;
                high = low;
            }
        }
        if self.holds_bounds && matches!(how, Fix::StackEntry | Fix::StackHost(_)) {
            self.hold_stack_bounds();
        }
        let reach = windows.map_or(low.max(high), |windows| windows.reach);
        let quick = reach as i64 <= STACK_SLACK;
        if quick {
            self.push_stack_low();
            self.at_state(self.cfg.at().stack_safe).op(op::SUB);
            self.at_state(self.cfg.at().stack_room).op(op::GT_U).when(I32);
        }
        self.stack_bounds(windows, low, high);
        if quick {
            self.b.otherwise().i32(0).end();
        }
        self.or_stack_high();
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
        self.at_state(self.cfg.at().stack_hi);
        self.at_state(self.cfg.at().stack_lo).op(op::SUB)
            .i32(below.wrapping_add(above)).op(op::SUB).tee(limit).i32(0).op(op::LT_S);
        self.push_stack_low();
        self.b.i32(below).op(op::SUB);
        self.at_state(self.cfg.at().stack_lo).op(op::SUB).get(limit).op(op::GT_U).op(op::OR);
    }

    /// Where a callee came back with the pointer: at the distance the block expects.
    fn fill_return_check(&mut self, offset: i32) {
        let (from, span) = (self.lazy(lazy::STACK_FROM), self.lazy(lazy::STACK_SPAN));
        let esp = self.cfg.register(4);
        // The whole of the pointer, so that one past 4 GiB is out too.
        if self.is_long() {
            self.b.get(esp).get(from).op(op::SUB_64);
            if offset != 0 {
                self.b.i64(offset).op(op::SUB_64);
            }
            self.b.get(span).op(op::GT_U_64);
            return;
        }
        self.b.get(esp).get(from).op(op::SUB);
        if offset != 0 {
            self.b.i32(offset).op(op::SUB);
        }
        self.b.get(span).op(op::GT_U);
    }

    fn hold_stack_bounds(&mut self) {
        let (low, span) = (-self.stack_low, self.stack_high - self.stack_low);
        self.at_state(self.cfg.at().stack_lo).i32(low).op(op::ADD);
        self.widen();
        let from = self.lazy(lazy::STACK_FROM);
        self.b.set(from);
        self.at_state(self.cfg.at().stack_hi);
        self.at_state(self.cfg.at().stack_lo).op(op::SUB).i32(span).op(op::SUB);
        self.widen();
        let room = self.lazy(lazy::STACK_SPAN);
        self.b.set(room);
    }

    /// Pushes whether the stack pointer left the thread's stack.
    fn off_stack(&mut self, frame_gone: bool) {
        let esp = self.register(4);
        if frame_gone {
            let was = self.lazy(lazy::STACK_WAS);
            self.b.get(esp).get(was);
            if self.is_long() {
                self.b.op(op::SUB_64).i64(NULL_RANGE as i32).op(op::GE_U_64);
            } else {
                self.b.op(op::SUB).i32(NULL_RANGE as i32).op(op::GE_U);
            }
            return;
        }
        self.push_stack_low();
        self.at_state(self.cfg.at().stack_lo).op(op::SUB);
        self.at_state(self.cfg.at().stack_hi);
        self.at_state(self.cfg.at().stack_lo).op(op::SUB).op(op::GT_U);
        self.or_stack_high();
    }

    // --- What each way out stores.

    fn exposed_of(&self, segment: &Segment) -> T<Locals> {
        if segment.after >= 0 { self.sites[segment.after].after }
            else { self.exposed.part(segment.block, 1) }
    }

    /// Begins code with one way in: a block's, its entry's tests (`entry`), or what follows the
    /// call `after`.
    fn open_segment(&mut self, block: usize, after: i32, entry: bool) {
        if !self.by_path {
            return;
        }
        self.close_segment();
        let segment = Segment { block, after, entry, frozen: false };
        self.segments_begun = true;
        self.loop_at = -1;
        self.b.exposed = self.exposed_of(&segment);
        self.b.must = 0;
        self.b.must_depth = self.b.depth;
        self.segment = Some(segment);
    }

    fn close_segment(&mut self) {
        if self.segment.is_some() {
            self.freeze_kill();
            self.segment = None;
            self.b.exposed = T::none();
            self.b.must_depth = u32::MAX;
        }
    }

    /// Notes what a block writes on every way, at its first way out.
    fn freeze_kill(&mut self) {
        let must = self.b.must;
        if let Some(segment) = &mut self.segment {
            if !segment.frozen && !segment.entry && segment.after < 0 {
                segment.frozen = true;
                let held = &mut self.kills[segment.block];
                *held = Some(held.map_or(must, |before| before & must));
            }
        }
    }

    /// A loop's code may have run before a way out inside it: what it writes further down too.
    fn close_loop(&mut self) {
        self.loop_at = -1;
        if self.segment.is_none_or(|segment| segment.entry) {
            return;
        }
        let written = self.snapshot(self.b.written[0]);
        for at in self.loop_points..self.points.n {
            self.points[at].written |= written;
        }
    }

    /// The locals with a place in the state, as 16 bits.
    fn snapshot(&self, set: Locals) -> u16 {
        let ebx = set & bit(self.cfg.register(3)) != 0;
        (set as u32 & 0xffff & !(1 << EBX_BIT) | (ebx as u32) << EBX_BIT) as u16
    }

    fn note_point(&mut self, stores: Stores, emptied: bool) -> i32 {
        let point = match self.segment {
            None => {
                self.stores_outside |= self.segments_begun;
                Point { source: 0, written: 0, must: 0, stores }
            }
            Some(segment) => Point {
                source: if segment.after < 0 { segment.block as i32 + 1 } else { !segment.after },
                written: if segment.entry { 0 } else { self.snapshot(self.b.written[0]) },
                must: self.snapshot(self.b.must),
                stores,
            },
        };
        let zeroed = if emptied { RECORD_BITS as u16 } else { 0 };
        if self.points.n == POINTS_MOST {
            crate::leave(Why::Ways);
        }
        self.points.push(Point { must: point.must | zeroed, ..point }) as i32
    }

    /// What the function may have written by the time each block is entered.
    fn written_on_entry(&mut self) -> T<Locals> {
        let count = self.region.blocks.len();
        let mut into: T<Locals> = self.arena.table(count, 0);
        let ways = self.layout.successors;
        let mut changed = true;
        while changed {
            changed = false;
            for i in 0..count {
                let block = &self.region.blocks[i];
                if !self.emitted[i] || self.last_site[i] >= 0
                    || calls_out(&self.region, block, &self.layout.edges.original) {
                    continue;
                }
                let out = into[i] | self.writes[i];
                for k in ways.of(i) {
                    let to = &mut into[ways.to[k]];
                    changed |= *to | out != *to;
                    *to |= out;
                }
            }
        }
        into
    }

    /// The locals stored on the ways out: with a place in the state, not carried, written.
    fn stored_of(&self, main: &Body) -> ([u32; 16], usize) {
        let (mut out, mut n) = ([0; 16], 0);
        let own = (4 - self.cfg.placed as u32..8).map(|r| self.cfg.register(r));
        for local in own.chain(RECORD).chain([local::FLAGS]) {
            if main.writes(local) {
                out[n] = local;
                n += 1;
            }
        }
        (out, n)
    }

    /// Which of them a way out must store: a bit each.
    fn dirty_at(&self, point: &Point, returning: bool, stored: &[u32], on_entry: T<Locals>)
        -> u32
    {
        let entered = if point.source > 0 { on_entry[point.source - 1] } else { Locals::MAX };
        // A `ret` that wrote the kind leaves no field of an older record to store.
        let mine = returning && point.must >> local::KIND & 1 != 0;
        stored.iter().enumerate().filter(|&(_, &local)| {
            point.written as u32 & store_bit(local) != 0
                || entered & bit(local) != 0 && !(mine && is_record(local))
        }).fold(0, |due, (k, _)| due | 1 << k)
    }

    /// A store reads its local: where the segment did not write it on every way, the local is to
    /// hold it as the segment is entered.
    fn note_read(&mut self, mut exposed: T<Locals>, local: u32, must: u16) {
        self.record_mixed |= is_record(local) && must >> local::KIND & 1 == 0;
        if must as u32 & store_bit(local) == 0 && exposed.len() > 0 {
            exposed[0] |= bit(local);
        }
    }

    /// Plans what each way out stores, the sets most of them share written once, and what is
    /// read again after each call; answers the sets.
    fn plan_paths(&mut self, main: &Body, on_entry: T<Locals>) -> Vek<Locals> {
        let (stored, n) = self.stored_of(main);
        let stored = &stored[..n];
        let carried = self.cfg.width.carried.iter()
            .fold(0, |bits, &r| bits | 1 << self.cfg.register(r as u32));
        let all = (1u32 << n) - 1;
        let mut ways: T<i32> = self.arena.table(all as usize + 1, 0);
        for row in 0..self.exits.n {
            let point = self.points[self.exits[row].point];
            let need = self.dirty_at(&point, false, stored, on_entry);
            self.exits[row].link = need as i32;
            ways[need] += 1;
        }
        // All of them first, then the sets most ways out have, the most first.
        let mut masks = [0; EXIT_KINDS];
        masks[0] = all;
        let mut kinds = 1;
        ways[all] = -ways[all];
        for row in 0..self.exits.n {
            let need = self.exits[row].link as u32;
            let count = ways[need];
            if count <= 0 {
                continue;
            }
            ways[need] = -count;
            let mut at = kinds;
            while at > 1 && count > -ways[masks[at - 1]] {
                if at < EXIT_KINDS {
                    masks[at] = masks[at - 1];
                }
                at -= 1;
            }
            if at < EXIT_KINDS {
                masks[at] = need;
            }
            kinds = (kinds + 1).min(EXIT_KINDS);
        }
        let stores_of = |mask: u32| stored.iter().enumerate()
            .filter(|&(k, _)| mask >> k & 1 != 0).fold(carried, |bits, (_, &l)| bits | store_bit(l));
        for row in 0..self.exits.n {
            let need = self.exits[row].link as u32;
            let mut entry = 0;
            for j in 1..kinds {
                if masks[j].count_ones() < masks[entry].count_ones() && need & !masks[j] == 0 {
                    entry = j;
                }
            }
            self.exits[row].link = 0;
            self.exits[row].entry = entry;
            self.points[self.exits[row].point].stores = Stores::Bits(stores_of(masks[entry]));
        }
        for k in 0..self.points.n {
            let point = self.points[k];
            let exposed = match point.source {
                0 => T::none(),
                source if source < 0 => self.sites[!source].after,
                source => self.exposed.part(source as usize - 1, 1),
            };
            let bits = match point.stores {
                Stores::Bits(bits) => bits,
                Stores::Full => stores_of(masks[0]),
                _ => stores_of(self.dirty_at(&point, true, stored, on_entry)),
            };
            self.points[k].stores = Stores::Bits(bits);
            for at in 0..32 {
                if bits >> at & 1 != 0 {
                    let local = if at == EBX_BIT { self.cfg.register(3) } else { at };
                    self.note_read(exposed, local, point.must);
                }
            }
        }
        for k in 0..self.sites.n {
            let site = self.sites[k];
            for &local in stored {
                if (site.written | on_entry[site.block]) & bit(local) != 0
                    && record_takes(site.must, site.written, local) {
                    self.note_read(site.exposed, local, self.snapshot(site.must));
                }
            }
        }
        if self.sites.n > 0 {
            self.plan_reloads();
        }
        let mut out = self.arena.list(kinds);
        for &mask in &masks[..kinds] {
            out.push(stored.iter().enumerate().filter(|&(k, _)| mask >> k & 1 != 0)
                .fold(0, |set, (_, &local)| set | bit(local)));
        }
        out
    }

    /// What is read after each call before it is written.
    fn plan_reloads(&mut self) {
        let count = self.region.blocks.len();
        let mut live: T<Locals> = self.arena.table(count, 0);
        let ways = self.layout.successors;
        let mut changed = true;
        while changed {
            changed = false;
            for i in (0..count).rev().filter(|&i| self.emitted[i]) {
                let mut own = live[i] | self.exposed[i];
                let after = self.layout.edges.get(self.region.blocks[i].exit.next);
                let mut site = self.last_site[i];
                if site < 0 {
                    let kill = self.kills[i].unwrap_or(0);
                    own = ways.of(i).fold(own, |own, k| own | live[ways.to[k]] & !kill);
                }
                while site >= 0 {
                    let on = if after >= 0 { live[after] } else { 0 };
                    let one = &mut self.sites[site];
                    one.reloads |= on | one.after[0];
                    site = one.previous;
                }
                changed |= own != live[i];
                live[i] = own;
            }
        }
        if self.stores_outside {
            let all = (0..self.cfg.width.regs as u32).fold(bit(local::FLAGS) | RECORD_BITS as Locals,
                |set, r| set | bit(self.cfg.register(r)));
            self.sites.t.items_mut()[..self.sites.n].iter_mut().for_each(|one| one.reloads = all);
        }
    }

    /// Groups the ways out by their code: one that enough of them share is written once, after
    /// the function's body.
    fn exit_tails(&mut self) -> Vek<Tail> {
        let returns = |block: &Block| self.region.code(block).last().is_some_and(|one| one.op == RET);
        if self.cfg.hash && self.is_long() && self.region.blocks.items().iter().any(returns) {
            return Vek::none();
        }
        let mut groups: Vek<Tail> = self.arena.list(self.exits.n);
        for row in 0..self.exits.n {
            let Out { code, emptied, entry, .. } = self.exits[row];
            let Some(code) = code else {
                continue;
            };
            let at = groups.items().iter().position(|tail| tail.code == code
                && tail.emptied == emptied && tail.entry == entry).unwrap_or_else(|| {
                    groups.push(Tail { code, emptied, entry, head: -1, ways: 0 })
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
        let mark = self.arena.mark();
        let mut windows: T<Option<StackWindow>> = self.arena.table(count, None);
        let mut order: Vek<i32> = self.arena.list(count);
        let bounded = loop {
            let walk = self.arena.mark();
            let reach = self.stack_offsets(&mut windows, &order);
            self.arena.back_to(walk);
            match reach {
                Reach::Bounded => break true,
                Reach::Unbounded => break false,
                Reach::Conflict(at) if self.stack_proofs[at] => break false,
                Reach::Conflict(at) => {
                    self.stack_proofs[at] = true;
                    order.push(at);
                    self.proof_count += 1;
                }
            }
        };
        self.arena.back_to(mark);
        bounded
    }

    fn stack_offsets(&mut self, windows: &mut T<Option<StackWindow>>, order: &Vek<i32>) -> Reach {
        let count = self.region.blocks.len();
        let (mut lowest, mut highest) = (0, 0);
        self.stack_reached.fill(false);
        let mut walk = StackWalk { heads: self.arena.table(count, 0),
            rows: self.arena.list_within(STACK_REACHES + 1), pending: 0, full: false };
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
                windows[at] = stack_window(self.region.code(&self.region.blocks[at]),
                    self.cfg.width.regs);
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
            // A call that came back leaves the pointer as its callee had it: proved anew.
            let own = &self.region.blocks[at];
            let returned = if self.comes_back && calls_out(&self.region, own,
                &self.layout.edges.original) { own.exit.next } else { u64::MAX };
            for m in ways.of(at as usize) {
                let index = ways.to[m];
                if self.stack_proofs[index] {
                    continue;
                }
                let back = self.region.blocks[index].start == returned;
                let (from, offset) = if back { (-2 - at, 0) } else { (origin, moved as i32) };
                if !self.walk_to(&mut walk, index, from, offset) {
                    return if walk.full { Reach::Unbounded } else { Reach::Conflict(index) };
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
        if walk.rows.n > STACK_REACHES {
            walk.full = true;
            return false;
        }
        let at = walk.rows.push(Way { block, from, offset, head, pending: walk.pending }) as i32;
        walk.heads[block] = at;
        walk.pending = at;
        true
    }

    // --- The flags.

    fn push_record(&mut self) {
        self.b.get(local::KIND).get(local::RES).get(local::OP1).get(local::OP2).get(local::CIN)
            .get(local::FLAGS).call(self.cfg.materialise);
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
            self.record_here();
        }
        self.push_record();
        if unknown {
            self.close();
        }
        self.pending = Some(Record::EAGER);
    }

    fn carry_from(&mut self, record: Record) {
        self.b.get(local::FLAGS).i32(!(CF as i32)).op(op::AND);
        emit_flag(&mut self.b, record, CF, self.cfg.width.bits == 64);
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
        self.b.get(T2).i32(flags::FCMP as i32)
            .op(if self.by_path { op::GE_U } else { op::EQ });
        self.open_if(name::ANY, EMPTY);
        self.record_here();
        self.push_record();
        self.b.otherwise();
        let (less, same) = if self.is_long() { (op::LT_U_64, op::EQ_64) } else { (op::LT_U, op::EQ) };
        let long = self.is_long();
        let b = &mut self.b;
        b.get(local::FLAGS).i32(!(CF as i32)).op(op::AND);
        for (kind, a, c, with) in [(flags::SUB, OP1, OP2, flags::SBB),
            (flags::ADD, RES, OP1, flags::ADC)] {
            b.get(T2).i32(kind as i32).op(op::SUB).i32(2).op(op::LT_U);
            b.get(a).get(c).op(less).get(a).get(c).op(same).get(CIN).op(op::AND)
                .get(T2).i32(with as i32).op(op::EQ).op(op::AND);
            b.op(op::OR).op(op::AND);
        }
        b.op(op::OR).get(T2).i32(flags::NEG as i32).op(op::EQ);
        b.get(OP2);
        if long {
            b.i64(0).op(op::NE_64);
        } else {
            b.i32(0).op(op::NE);
        }
        b.op(op::AND).op(op::OR).op(op::OR).set(local::FLAGS);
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

    pub fn push_condition(&mut self, cc: u32) {
        if self.result_owed.is_some() && cc >> 1 == 2
            && self.pending.is_some_and(|record| record.kind == flags::SUB) {
            // Narrower operands of long mode as the i32s they were.
            let whole = self.is_long() && self.result_owed == Some(8);
            for operand in [local::OP1, local::OP2] {
                self.b.get(operand);
                if !whole {
                    self.narrow();
                }
            }
            self.b.op(match (whole, cc & 1 == 0) {
                (true, true) => op::EQ_64,
                (true, false) => op::NE_64,
                (false, true) => op::EQ,
                (false, false) => op::NE,
            });
            return;
        }
        if self.carry_bit >= 0 {
            self.b.get(self.carry_bit as u32);
            if cc & 1 == 1 {
                self.b.op(op::EQZ);
            }
            self.carry_bit = -1;
            self.x87.fused += 1;
            return;
        }
        if self.x87_condition(cc) {
            return;
        }
        self.push_read(cc, true);
    }

    fn push_read(&mut self, what: u32, condition: bool) {
        let read = if condition { emit_condition } else { emit_flag };
        let long = self.is_long();
        if self.pending.is_none() {
            if let Some(hint) = self.block_hint() {
                self.b.get(local::KIND).i32(hint.code()).op(op::EQ);
                self.open_if(name::ANY, I32);
                read(&mut self.b, hint, what, long);
                self.b.otherwise();
                self.record_here();
                self.push_record();
                read(&mut self.b, Record::EAGER, what, long);
                self.close();
                return;
            }
            self.materialise();
        }
        let record = self.pending.unwrap_or(Record::EAGER);
        read(&mut self.b, record, what, long);
    }

    pub fn record(&mut self, kind: u8, size: u8) {
        let record = Record::new(kind, size);
        if self.is_long() && size < 8 {
            // A narrower result goes on as the i32 it is.
            self.b.tee(LONG_SCRATCH).get(LONG_SCRATCH).op(op::EXTEND_U).set(local::RES);
        } else {
            self.b.tee(local::RES);
        }
        self.b.i32(record.code()).set(local::KIND);
        self.pending = Some(record);
    }

    /// Empties the record's locals that `used` answers for: by type, so that each zero after the
    /// first is the one before teed.
    fn clear_record(&mut self, used: impl Fn(u32) -> bool) {
        for wide in [false, true] {
            for local in RECORD {
                if self.is_wide(local) == wide && used(local) {
                    if wide { self.b.i64(0) } else { self.b.i32(0) }.set(local);
                }
            }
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
            if self.is_long() && size == 8 {
                self.b.get(local::OP1).get(local::OP2).op(op::SUB_64).set(local::RES);
                return;
            }
            for operand in [local::OP1, local::OP2] {
                self.b.get(operand);
                self.narrow();
            }
            self.b.op(op::SUB);
            self.mask(size);
            self.widen();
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
        matches!(block.exit.kind, Kind::Jcc | Kind::Loop)
            && self.region.targets(block)[0] == block.start
            && self.x87_turns(index)
    }

    fn entry_label(&self, index: usize) -> i32 {
        let at = if self.copy_index.len() > 0 { self.copy_index[index] } else { 0 };
        if at > 0 { 2 * self.region.blocks.len() as i32 + at - 1 } else { index as i32 }
    }

    fn copied(&self, index: i32) -> i32 {
        if self.copy_index.len() > 0 { self.copy_index[index] } else { 0 }
    }

    /// Whether the function's dispatch enters a block.
    pub fn entered(&self, index: usize) -> bool {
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
                || !matches!(block.exit.kind, Kind::Fallthrough | Kind::Jump | Kind::Jcc | Kind::Loop)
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
            self.open_counted();
            self.b.get(local::LABEL);
            let table = self.dispatch_table(items);
            let lost = self.depth_of(name::LOST);
            self.b.br_table(table.items(), lost as i32);
            self.close_counted(items);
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

    /// Whether the dispatch enters a block that charges the count of the ones before it too.
    fn counted(&self, t: i32) -> bool {
        !self.copy_function && self.count_in[t] > 0 && self.entered(t as usize)
    }

    /// Opens a way in from the dispatch of each such block.
    fn open_counted(&mut self) {
        for t in (0..self.region.blocks.len() as i32).rev() {
            if self.counted(t) {
                self.open(name::COUNTED + t as u32, EMPTY);
            }
        }
    }

    /// Those ways: what the block charges for the ones before it is given back where none of
    /// them ran.
    fn close_counted(&mut self, items: T<Item>) {
        for &Item { start, end, part } in items.items() {
            for t in start..=end {
                if !self.counted(t) {
                    continue;
                }
                self.close();
                self.block_retired = -self.count_in[t];
                self.charge();
                self.block_retired = 0;
                let tested = part != Part::Loop && self.entry_tested(t);
                self.branch(if tested { name::BEFORE } else { name::BLOCK } + start as u32);
            }
        }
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
                table[t] = if self.counted(t) {
                    self.depth_of(name::COUNTED + t as u32) as i32
                } else if self.entry_tested(t) && t == start && part != Part::Loop {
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
                changed[s] = if code.iter().any(|one| reaches_host(one)) { -1 }
                    else { registers_changed(code, self.cfg.width.regs) as i64 };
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
                self.tested_once[t] = self.roster.push(I32) as i32;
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

    /// The instructions a block may be entered with uncharged, for it to charge with its own.
    fn plan_counts(&mut self) {
        let count = self.region.blocks.len();
        let ways = self.layout.edges.lists(self.arena, FLOW, true);
        let blocks = self.region.blocks;
        let region = self.region;
        let stops = |t: i32| region.code(&blocks[t]).iter().any(|one| looks_at_budget(one));
        for t in 0..count {
            let at = t as i32;
            if self.layout.loops[t] >= 0 || self.loops_onto_itself(t) || stops(at) {
                continue;
            }
            let mut likeliest = -1;
            for k in ways.of(t) {
                let s = ways.to[k];
                let kind = blocks[s].exit.kind;
                if s >= at {
                    likeliest = -1;
                    break;
                }
                if (likeliest < 0 || s == at - 1 && kind != Kind::Jump)
                    && matches!(kind, Kind::Fallthrough | Kind::Jump | Kind::Jcc | Kind::Loop)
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
        self.open_segment(index, -1, true);
        self.block_retired = if self.copying { 0 } else { self.count_in[index] };
        self.block_carried = self.block_retired;
        self.stale_check = false;
        self.start_bytes(index);
        self.current = block.first;
        self.x87_block_start(index);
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
        if !self.x87_edge(index as usize) {
            self.exit_at(self.region.blocks[index].start, exit::UNTRANSLATED, 0);
            return;
        }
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
        self.open_segment(index, -1, false);
        self.emit_block_code(index);
        self.close_segment();
    }

    fn emit_block_code(&mut self, index: usize) {
        let block = self.region.blocks[index];
        if self.last_emitted >= 0 {
            self.ends[self.last_emitted] = self.pending;
        }
        self.last_emitted = index as i32;
        self.hint = None;
        self.pending = None;
        self.carry_bit = -1;
        self.dead = false;
        self.block_retired = if self.copying { 0 } else { self.count_in[index] };
        self.block_carried = self.block_retired;
        self.block_depth = self.controls.n;
        self.block_index = index;
        self.start_bytes(index);
        self.b.written = self.writes.part(index, 1);
        self.emitted[index] = true;
        if self.tested_once[index] >= 0 && !self.copying {
            self.b.i32(1).set(self.tested_once[index] as u32);
        }
        if block.count == 0 {
            // It only leaves, for its own start: entered there it would without end.
            self.no_way_in(index as i32);
        }
        self.x87_block_code(index, self.copying);
        self.self_loop = self.loops_onto_itself(index);
        if !self.cfg.precise {
            self.relaxed_flag_reads(&block);
        }
        if self.self_loop {
            let region = self.region;
            let code = region.code(&block);
            let planned = if self.x87.active || self.cfg.watch_writes { None } else {
                plan_loop(self.arena, code, self.sources.part(index), self.cfg.width.regs,
                    (self.cfg.code_block as i64) << 32, self.cfg.aligned)
            };
            if let Some(streams) = planned {
                let stores = stores_any(&streams);
                if !stores && !self.is_long() && !self.cfg.check_reads && self.cfg.interrupt == 0
                    && reads_alone(code) {
                    self.streams = streams;
                    self.emit_read_loop(&block, index);
                    return;
                }
                if stores || self.cfg.check_reads || aligns_any(&streams) {
                    self.streams = streams;
                    self.emit_hoisted_loop(&block, index);
                    return;
                }
            }
            self.open_loop(name::SELF + index as u32);
            self.loops += 1;
            self.block_depth = self.controls.n;
            if self.segment.is_some() {
                self.b.must_depth = self.b.depth;
            }
        }
        if self.emit_instructions(&block, index, MemPlan::Window(REGION_PLAN)) {
            self.x87_block_end();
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
            Asked { regs: self.cfg.width.regs, code: (self.cfg.code_block as i64) << 32, sources, edges: None, heads: T::none(),
                check_reads: self.cfg.check_reads,
                alone: self.cfg.own_windows || self.is_long() });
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

    /// The turns the streams' test answered for, their count in a local: the budget is looked at
    /// each turn, as another executor may ask for an answer.
    fn counted_turns(&mut self, block: &Block, index: usize, turns: u32) {
        let counted = self.instructions;
        self.emit_instructions(block, index, MemPlan::Loop);
        self.instructions = counted;
        self.charge();
        self.turn_back(block);
        self.b.get(turns).i32(1).op(op::SUB).tee(turns);
        let on = self.depth_of(name::UNCHECKED + index as u32);
        self.b.br_if(on);
        self.branch(name::SELF + index as u32);
        self.turn_end(block, index);
    }

    /// The turns the streams' test answered for, two written one after the other where they are
    /// short; then back to `again` for the next test.
    fn unchecked_turns(&mut self, block: &Block, index: usize, turns: u32, paired: bool,
        again: u32)
    {
        let counted = self.instructions;
        self.emit_instructions(block, index, MemPlan::Loop);
        let turn = self.block_retired;
        if turn != block.count as i32 {
            // An access that always faults left on the way: charged less than its bound was made
            // for, a turn would run past the pages the test cleared.
            self.nope(Why::Shape, block.start as u32);
            return;
        }
        if paired {
            self.push_branch_condition(block);
            self.open_if(name::ANY, EMPTY);
            self.pay_result_for(block.start);
            self.result_owed = None;
            self.pending = None;
            self.carry_bit = -1;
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
        let depth = self.controls.n;
        self.loops += 1;
        self.open(name::SELF_DONE + at, EMPTY);
        self.copy_at_once(block, index);
        self.open_loop(name::SELF + at);
        self.open(name::CLEAN, EMPTY);
        self.open(name::TESTED, EMPTY);
        if let Some(short) = self.streams.short {
            self.push_short(short);
            self.branch_if(name::TESTED);
        }
        self.emit_stream_window(many);
        self.branch_if(name::CLEAN);
        self.close();
        self.open_loop(name::CHECKED + at);
        self.block_depth = self.controls.n;
        self.block_retired = 0;
        self.plan_checked(index);
        if !self.emit_instructions(block, index, MemPlan::Window(CHECKED_PLAN)) {
            self.run_once(block, index, depth);
            return;
        }
        self.charge();
        self.turn_back(block);
        self.branch(name::CHECKED + at);
        self.turn_end(block, index);
        self.close();
        self.close();
        // With other executors the turns are counted by themselves, one at a time.
        let paired = self.cfg.interrupt == 0 && !self.cfg.precise && many >= 2 && block.count as usize <= PAIRED_MAX;
        if self.cfg.interrupt != 0 {
            self.b.i32(many as i32).set(turns);
        } else {
            self.turns_local(turns, if paired { many & !1 } else { many }, block);
        }
        self.open_loop(name::UNCHECKED + at);
        self.block_depth = self.controls.n;
        self.block_retired = 0;
        self.pending = None;
        self.carry_bit = -1;
        self.dead = false;
        if self.cfg.interrupt != 0 {
            self.counted_turns(block, index, turns);
        } else {
            self.unchecked_turns(block, index, turns, paired, name::SELF + at);
        }
        self.close();
        self.close();
        self.close();
        self.after_loop(block, index);
    }

    /// The block of a loop that ends at an instruction left out: its checked turn never comes
    /// back, and a run whose streams' pages were clean goes past it to the same way out.
    fn run_once(&mut self, block: &Block, index: usize, depth: usize) {
        while self.controls.n > depth {
            self.close();
        }
        self.self_loop = false;
        self.block_retired = 0;
        self.block_depth = self.controls.n;
        self.pending = None;
        self.carry_bit = -1;
        self.result_owed = None;
        self.dead = false;
        let counted = self.instructions;
        self.emit_instructions(block, index, MemPlan::Window(REGION_PLAN));
        self.instructions = counted;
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
        // Flat, a megabyte: as many turns as a window ever clears at strides to 16 bytes, and
        // little enough that it is seldom wider than what the run holds, or past its end.
        let room = if self.cfg.flat { (self.cfg.ram_size as i64 / 4).min(1 << 20) } else { 0x10000 };
        let many = if ranged { own.max((1 << 16).min((room - reach) / widest.max(1))) }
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
        self.stack_run = None;
        self.forget_lows();
        if self.cfg.aligned {
            self.aligned = Aligned::new(self.cfg.width.regs);
        }
        self.start_bytes(index);
        self.count_block(block.start, None);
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
            self.shared = false;
            if i + 1 == count && block.exit.kind != Kind::Fallthrough {
                self.settle_lows(true);
                self.freeze_kill();
            }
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
            self.owing = !self.is_long() && (self.owed_bytes | self.held_bytes != 0 || writes_low(&one))
                && owes_bytes(&one);
            if !self.owing && self.owed_bytes != 0 {
                self.pay_bytes();
                self.owed_bytes = 0;
            }
            self.keep_switch_index(&one);
            let loose_move = self.cfg.flat && self.loose && moves_stack_anywhere(&one);
            let frame_gone = loose_move && lets_frame_go(&one);
            if frame_gone {
                let esp = self.register(4);
                let was = self.lazy(lazy::STACK_WAS);
                self.b.get(esp).set(was);
            }
            if self.cfg.leaves_out(&one) {
                self.refuse(Refused::NoLowering);
            } else {
                self.emit_instruction(after & LIVE != 0);
            }
            if self.owing {
                let changed = touch(&one).changed;
                self.owed_bytes &= !changed;
                self.held_bytes &= !changed;
                self.owing = false;
            } else {
                self.held_bytes = 0;
            }
            self.armed = -1;
            if !self.cfg.flat && moves_stack_anywhere(&one) && !self.stack_rebased {
                self.load_stack_delta();
                self.check_stack(one.eip as u64 + one.length as u64);
            }
            self.owes_result = false;
            self.mem_plan = MemPlan::None;
            self.slot = 0;
            if let Some(why) = self.refused.take() {
                self.note_refusal(&one, why, index);
                self.instructions -= 1;
                self.exit_before(exit::UNTRANSLATED, 0);
                self.dead = true;
            }
            if self.dead {
                self.forget_lows();
                return false;
            }
            if self.stale_check {
                self.stale_check = false;
                self.emit_stale_exit(one.eip as u64 + one.length as u64);
            }
            if loose_move {
                self.off_stack(frame_gone);
                self.open_guard(name::ANY);
                self.exit_at(one.eip as u64 + one.length as u64, exit::UNTRANSLATED, RARE);
                self.close();
            } else if self.cfg.space_bits > 32 && self.loose && moves_stack_anywhere(&one) {
                // Accesses through rsp go untested only while the stack is below 4 GiB: one moved
                // past it leaves, and the runtime tests stacks from then on.
                let esp = self.register(4);
                self.b.get(esp).i64(32).op(op::SHR_U_64).op(op::WRAP);
                self.open_guard(name::ANY);
                self.exit_at(one.eip as u64 + one.length as u64, exit::UNTRANSLATED, RARE);
                self.close();
            }
        }
        self.settle_lows(true);
        if self.loops_onto_itself(index) {
            self.bring_bytes(index);
        }
        true
    }

    fn spent_test(&mut self) {
        self.b.get(local::BUDGET);
        self.spent_limit();
        self.b.op(op::LE_S);
    }

    /// Pushes what a budget spent is no more than: 0, or the word an interrupt is told by.
    pub fn spent_limit(&mut self) {
        if self.cfg.interrupt != 0 {
            self.at_state(self.cfg.interrupt);
        } else {
            self.b.i32(0);
        }
    }

    /// Emits one instruction of a loop's block ahead of the loop, no plan answering for it.
    pub fn emit_apart(&mut self, block: &Block, index: usize, at: usize) {
        let after = self.live_after[self.sources.start_of[index] as usize + at];
        self.current = block.first + at as u32;
        self.flags_after = (after & !LIVE) as u32;
        self.mem_plan = MemPlan::None;
        self.slot = 0;
        self.emit_instruction(after & LIVE != 0);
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
        self.freeze_kill();
        if self.returned {
            self.returned = false;
            self.charge();
            self.jump_to(block.exit.next);
            return;
        }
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
            Kind::Jcc | Kind::Loop => {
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
                if falls >= 0 && self.fuses_switch(block, falls) {
                    self.charge();
                    self.emit_fused_switch(taken, not_taken, falls);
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
            // The host was called from here and the program went on past it.
            Kind::Trap if region.code(block).last().is_some_and(|one| one.op == OUT) => {
                self.charge();
                self.jump_to(block.exit.next);
            }
            // Of the others one that did not leave with its instruction leaves past it.
            _ => {
                self.charge();
                self.exit_at(block.exit.next, exit::UNTRANSLATED, 0);
            }
        }
    }

    /// Whether a block's bound test is that of the switch it falls into, the jump alone there,
    /// so that one `br_table` does for both.
    fn fuses_switch(&mut self, block: &Block, falls: i32) -> bool {
        const ABOVE: u8 = 7;
        let region = self.region;
        let next = &region.blocks[falls];
        let code = region.code(block);
        if self.is_long() || self.x87.active || self.cfg.check_reads || next.exit.table == 0 || next.count != 1 || code.len() < 2 {
            return false;
        }
        let table = region.tables[next.exit.table - 1];
        let (compare, branch) = (&code[code.len() - 2], &code[code.len() - 1]);
        let (into, by) = (&compare.ops[0], &compare.ops[1]);
        branch.op == JCC && branch.cc == ABOVE && compare.op == CMP
            && self.fixed_open(table.address as u64 + 4 * table.count as u64)
            && into.is_reg(4) && into.reg == table.index as i8 && by.kind == IMM
            && by.value as u64 + 1 == table.count as u64
            && region.entries(next.exit.table).iter()
                .any(|&entry| self.layout.edges.get(entry as u64) >= 0)
    }

    /// Whether what the code reads at addresses of its own up to `end` may be read with no look of
    /// its own: flat over a run, that is where the function's entry looks. Past the run's top the
    /// memory may hold nothing, and a read there is a trap that ends the engine.
    pub fn fixed_open(&mut self, end: u64) -> bool {
        if self.cfg.flat { self.reaches(end as i64) } else { end <= self.fixed_end() }
    }

    /// Where the addresses of the code's own the guest's memory holds end.
    pub fn fixed_end(&self) -> u64 {
        if self.cfg.flat { self.cfg.ram_size as u64 } else { 1 << 32 }
    }

    fn emit_fused_switch(&mut self, taken: u64, not_taken: u64, falls: i32) {
        let number = self.region.blocks[falls].exit.table;
        let table = self.region.tables[number - 1];
        let region = self.region;
        let entries = region.entries(number);
        let edges = self.layout.edges;
        let here = |entry: u32| edges.get(entry as u64) >= 0;
        self.open(name::SWITCH_OUT, EMPTY);
        self.open(name::SWITCH_PAST, EMPTY);
        for k in (0..entries.iter().filter(|&&entry| here(entry)).count()).rev() {
            self.open(name::ENTRY + k as u32, EMPTY);
        }
        let mut depths = self.arena.room(entries.len());
        let mut arm = 0;
        for (i, &entry) in entries.iter().enumerate() {
            depths[i] = self.depth_of(if here(entry) { arm += 1; name::ENTRY + arm - 1 }
                else { name::SWITCH_OUT }) as i32;
        }
        let index = self.register(table.index as i8);
        let past = self.depth_of(name::SWITCH_PAST);
        self.b.get(index).br_table(depths.items(), past as i32);
        for (i, &entry) in entries.iter().enumerate() {
            if !here(entry) {
                continue;
            }
            self.close();
            let address = table.address.wrapping_add(4 * i as u32);
            if !self.cfg.fixed_loose && !self.cfg.flat && self.armed < 0
                && address & 0xffff <= 0xfffc {
                self.armed = self.fixed_frame_delta(address, 4);
            }
            self.b.i32(address as i32);
            self.load_guest(LOAD, self.cfg.ram_base);
            self.b.i32(entry as i32).op(op::EQ);
            self.open_if(name::ANY, EMPTY);
            // The switch's jump, retired here.
            self.b.get(local::BUDGET).i32(1).op(op::SUB).set(local::BUDGET);
            self.count_block(self.region.blocks[falls].start, None);
            self.pay_result_for(entry as u64);
            self.jump_to(entry as u64);
            self.close();
            let on = self.depth_of(name::SWITCH_OUT);
            self.b.br(on);
        }
        self.close();
        self.pay_result_for(taken);
        self.jump_to(taken);
        self.close();
        self.pay_result_for(not_taken);
        self.freeze_kill();
        self.fall_into(falls);
    }

    fn push_branch_condition(&mut self, block: &Block) {
        let last = self.region.ins[block.first + block.count - 1];
        if last.op == JCC {
            self.push_condition(last.cc as u32);
            return;
        }
        // By ecx, or cx; a `loop` counted it down as it ran.
        let ecx = self.register(1);
        self.b.get(ecx);
        // Long mode's by the whole of rcx, or by ecx.
        let whole = self.is_long() && !last.near;
        if last.near && self.is_long() {
            self.b.op(op::WRAP);
        } else if last.near {
            self.b.i32(0xffff).op(op::AND);
        }
        if last.op == JECXZ {
            self.b.op(if whole { op::EQZ_64 } else { op::EQZ });
            return;
        }
        if whole {
            self.b.op(op::EQZ_64).op(op::EQZ);
        } else {
            self.b.i32(0).op(op::NE);
        }
        if last.op != LOOP {
            self.push_flag(ZF);
            if last.op == LOOPNE {
                self.b.op(op::EQZ);
            }
            self.b.op(op::AND);
        }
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
        self.freeze_kill();
        let label = self.layout.edges.get(target);
        if label < 0 {
            self.sample_cold(target);
            self.exit_at(target, exit::UNTRANSLATED, 0);
            return;
        }
        self.bring_bytes(label as usize);
        if !self.x87_edge(label as usize) {
            self.exit_at(target, exit::UNTRANSLATED, 0);
            return;
        }
        if self.copying && self.copied(label) - 1 > self.copy_at {
            self.bring_count(0);
            let past = self.takes_from(label) || !self.entry_tested(label);
            self.branch(if past { name::COPY } else { name::COPY_BEFORE } + label as u32);
            return;
        }
        if self.pairing.is_some_and(|(lo, _, turn)| turn == 1 && label == lo) {
            self.bring_count(0);
            self.count(mechanism::JUMP_LOOP);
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
        self.x87_after_edge(|e| e.spent_exit(target));
        let at = self.copied(label);
        if if self.copy_function { at <= 0 } else { interior(at) } {
            self.count(mechanism::JUMP_OUT);
            if self.copy_function && self.cfg.hash && !self.x87_cut(label as usize) {
                let held = self.rejoins.items().iter().any(|&(address, _)| address == target);
                if !held {
                    self.rejoins.push((target, label));
                }
            }
            self.x87_after_edge(|e| e.exit_at(target, exit::UNTRANSLATED, 0));
            return;
        }
        self.count(if around { mechanism::JUMP_LOOP } else { mechanism::JUMP_DISPATCH });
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

    /// The current instruction is another's to run, nothing of it written.
    pub fn refuse(&mut self, why: Refused) {
        self.refused = Some(why);
    }

    fn note_refusal(&mut self, one: &Ins, why: Refused, index: usize) {
        const ENTRY: u32 = 1;
        const RETURNS: u32 = 2;
        const FALLS: u32 = 4;
        const BRANCH: u32 = 8;
        let start = self.region.blocks[index].start;
        let mut ways = if start == self.region.entry as u64 { ENTRY } else { 0 };
        let blocks = self.region.blocks.items();
        for block in blocks[..index].iter().chain(&blocks[index + 1..]) {
            let next = block.exit.next == start;
            ways |= match block.exit.kind {
                Kind::Call | Kind::Trap if next => RETURNS,
                Kind::Fallthrough | Kind::Jcc | Kind::Loop if next => FALLS,
                _ => 0,
            };
            if self.region.targets(block).contains(&start) {
                ways |= BRANCH;
            }
        }
        let known = self.x87_entry_known();
        self.refusals.push([one.opcode as u32, why as u32, ways, known as u32]);
    }

    /// Leaves for the instruction at `eip`.
    pub fn exit_at(&mut self, eip: u64, kind: u32, vector: u32) {
        self.charge();
        self.b.i32(guest_of(eip) as i32).set(local::EIP);
        let live = self.flags_live_at(eip);
        self.exit_with_kind(kind, vector, live, Pushed::Nothing);
    }

    pub fn no_way_in(&mut self, block: i32) {
        if !self.leaving.items().contains(&block) {
            self.leaving.push(block);
        }
    }

    /// Leaves for the current instruction itself, which another runs. A block that begins with it
    /// has run nothing then, and is no way in: entered there it would leave for its own start.
    pub fn exit_before(&mut self, kind: u32, vector: u32) {
        if kind == exit::UNTRANSLATED && vector != RARE && vector != MADE
            && self.block_retired - self.block_carried == 1 {
            self.no_way_in(self.block_index as i32);
        }
        let eip = self.current().eip as u64;
        self.block_retired -= 1;
        self.exit_at(eip, kind, vector);
        self.block_retired += 1;
    }

    /// Calls the host with eax, the state whole in the state block and taken back after it, and
    /// goes on past the instruction unless the host put the program elsewhere.
    pub fn call_host(&mut self) {
        let next = self.current().next();
        if self.mixed() || self.cfg.trap == u32::MAX {
            // Past it: the host's loop answers the write the same.
            self.exit_at(next as u64, exit::TRAP, 0);
            self.dead = true;
            return;
        }
        self.charge();
        self.b.i32(next as i32).set(local::EIP);
        self.x87_normalise();
        let point = if self.by_path { self.note_point(Stores::Full, false) } else { -1 };
        self.defer(Fix::Store { regs: Regs::All, chained: false, site: -1, point });
        self.store_ip();
        self.store_wide(-1);
        self.b.get(local::BUDGET).set(local::ORIGIN);
        self.store_state(local::BUDGET, self.cfg.at().origin);
        self.b.i32(0).set(local::MMX_TOUCHED).i32(0).set(local::STALE);
        self.push_register(0);
        self.b.call(self.cfg.trap).set(local::T1);
        self.defer(Fix::Load { regs: Regs::None, record: true, site: -1 });
        self.pending = None;
        self.load_vectors();
        self.mmx_load();
        self.x87_prologue();
        self.defer(Fix::Load { regs: Regs::All, record: false, site: -1 });
        if !self.cfg.flat {
            self.load_stack_delta();
            self.defer(Fix::Frames);
        }
        if self.x87.active {
            // The handler may leave another stack than the code after it is compiled for.
            self.x87_reloaded();
            self.leave_from_host();
            self.dead = true;
            return;
        }
        self.b.get(local::T1);
        self.open_guard(name::ANY);
        self.leave_from_host();
        self.close();
        let block = self.layout.edges.get(next as u64);
        self.check_frames_past(next as u64, Fix::StackHost(block));
    }

    /// Leaves for where the host's handler left EIP, the turn ended if it answered so in T1.
    fn leave_from_host(&mut self) {
        const END_TURN: i32 = 2;
        self.at_state(self.cfg.at().eip).set(local::EIP);
        self.b.get(local::T1).i32(END_TURN).op(op::EQ);
        self.open_if(name::ANY, EMPTY);
        self.push_state();
        self.at_state(self.cfg.at().origin).get(local::BUDGET).op(op::SUB);
        let origin = self.cfg.state + self.cfg.at().origin;
        self.b.at(STORE, origin).i32(0).set(local::BUDGET);
        self.close();
        self.exit_dynamic(exit::UNTRANSLATED);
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

    /// The flags read past a block's last instruction.
    pub fn live_out(&self, block: usize) -> u32 {
        (self.live_after[self.sources.start_of[block + 1] - 1] & !LIVE) as u32
    }

    /// The local a `bt` leaves its bit in, where the block's branch alone reads its carry.
    pub fn fuse_bit(&mut self) -> bool {
        let block = self.region.blocks[self.block_index];
        let code = self.region.code(&block);
        let last = code.len() - 1;
        let between = |one: &Ins| (one.reads() | one.changed()) & ARITH_FLAGS == 0;
        let alone = block.exit.kind == Kind::Jcc && self.at < last && code[last].cc >> 1 == 1
            && code[self.at + 1..last].iter().all(between)
            && self.live_out(self.block_index) & ARITH_FLAGS == 0;
        if alone {
            if self.bit_local < 0 {
                self.bit_local = self.new_local(I32) as i32;
            }
            self.carry_bit = self.bit_local;
        }
        alone
    }

    /// The flags of such a `bt` made, on a way out whose code reads them.
    fn pay_bit(&mut self) {
        if self.carry_bit < 0 {
            return;
        }
        if self.pending.is_none() {
            self.record_here();
        }
        for part in [local::KIND, local::RES, local::OP1, local::OP2, local::CIN, local::FLAGS] {
            self.b.get(part);
        }
        self.b.call(self.cfg.materialise).i32(!(CF as i32)).op(op::AND)
            .get(self.carry_bit as u32).op(op::OR).set(local::FLAGS).i32(0).set(local::KIND);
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
                return live_before(of, self.flags_after, self.cfg.precise);
            }
            if eip == of.eip as u64 + of.length as u64 {
                return self.flags_after;
            }
        }
        ARITH_FLAGS | DF
    }

    pub fn exit_with_kind(&mut self, kind: u32, vector: u32, live: u32, pushed: Pushed) {
        self.x87_normalise();
        let emptied = live & ARITH_FLAGS == 0;
        if !emptied {
            self.pay_result();
            self.x87_pay_compare();
            self.pay_bit();
        }
        let code = kind | vector << 8;
        let known = !self.stale_check && pushed == Pushed::Nothing;
        if emptied && self.by_path && !known {
            self.clear_record(|_| true);
        }
        // The block's way on still owes them.
        self.settle_lows(false);
        self.pay_bytes();
        if known {
            if emptied && self.by_path {
                RECORD.iter().for_each(|&local| self.b.touch(local, 3));
            }
            self.b.touch(local::T0, 3);
            self.note_exit(Some(code), emptied);
            return;
        }
        match pushed {
            Pushed::Nothing => {
                self.b.i32(exit::STALE as i32).i32(code as i32);
            }
            Pushed::Held(size) => self.push_held(size),
            Pushed::Vector(from) => {
                self.b.get(from).i32(8).op(op::SHL).i32(exit::UNTRANSLATED as i32).op(op::OR);
            }
            Pushed::Far(target) => {
                self.b.get(target).i64(32).op(op::SHR_U_64).op(op::WRAP).i32(FAR as i32).op(op::ADD)
                    .i32(8).op(op::SHL).i32(exit::UNTRANSLATED as i32).op(op::OR);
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
        if self.by_path {
            self.note_exit(None, emptied);
            return;
        }
        self.branch(if emptied { name::EMPTIED } else { name::OUT });
    }

    /// Puts off a way out till it is known what its code and its stores are shared with.
    fn note_exit(&mut self, code: Option<u32>, emptied: bool) {
        let point = if self.by_path { self.note_point(Stores::Way, emptied) } else { -1 };
        let at = self.b.place() as u32;
        let depth = self.depth_of(name::OUT);
        if self.exits.n == EXITS_MOST {
            crate::leave(Why::Ways);
        }
        let row = self.exits.push(Out { at, depth, code, emptied, point, entry: 0, link: 0 });
        self.deferred.push((at, Fix::Exit(row as u32)));
    }

    fn exit_code(&mut self, code: u32, emptied: bool) {
        if emptied {
            self.clear_record(|_| true);
        }
        self.b.i32(code as i32).set(local::T0);
    }

    /// The copies' labels with their guest addresses, which only a check of transfers asks.
    fn private_labels(&mut self) -> Vek<u32> {
        let count = self.region.blocks.len();
        let mut labels = self.arena.list(2 * count);
        for at in 0..count {
            let start = self.region.blocks[at].start;
            if start >= SITE {
                labels.push(self.entry_label(at) as u32);
                labels.push(start as u32);
            }
        }
        labels
    }

    fn entry_labels(&mut self) -> Vek<u32> {
        let count = self.region.blocks.len();
        let mut labels = self.arena.list(2 * count);
        for at in 0..count {
            let start = self.region.blocks[at].start;
            if start < SITE {
                labels.push(start as u32);
                labels.push(self.entry_label(at) as u32);
            }
        }
        labels
    }

    fn proofs(&self) -> u32 {
        if self.stack_rebased { u32::MAX } else { self.proof_count as u32 }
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
            if matches!(one.shift_count(), 0 | -1) || repeats_compare(one) {
                continue;
            }
            undefined = undefined & !(one.w as u32) | one.u as u32;
        }
    }
}

/// Why an instruction is left out, by its place in `REFUSED` of `emit-rust-regions.js`.
#[derive(Clone, Copy)]
pub enum Refused {
    /// What it does to the x87 stack is not followed.
    NoStep = 0,
    /// Where the stack is is not known.
    NoState = 1,
    /// There is no code for it, or its class is left to the interpreter by the run's settings.
    NoLowering = 2,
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
    /// Past `STACK_REACHES`.
    full: bool,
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
/// blocks by those numbers. A region compiled for the first time (not `copied`) has only those a
/// call comes back to and what they reach.
fn copies_of(arena: &mut Arena, region: &Region, layout: &Layout, copied: bool, call_return: bool)
    -> (T<i32>, T<i32>)
{
    let count = region.blocks.len();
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
    if !copied {
        reached_in_loops(arena, region, layout, &mut index, call_return);
    }
    let mut copies: Vek<i32> = arena.list(count);
    for at in 0..count {
        if index[at] == REACHED || copied && index[at] == CLOSED {
            copies.push(at as i32);
            index[at] = copies.n as i32;
        }
    }
    (index, copies.t.part(0, copies.n))
}

/// Marks the blocks inside loops that the entry or a call coming back enters, and all they reach.
fn reached_in_loops(arena: &mut Arena, region: &Region, layout: &Layout, index: &mut T<i32>,
    call_return: bool)
{
    let edges = &layout.edges;
    let mut work: Vek<i32> = arena.list(region.blocks.len());
    let mut reach = |at: i32, work: &mut Vek<i32>| {
        if at >= 0 && index[at] == CLOSED {
            index[at] = REACHED;
            work.push(at);
        }
    };
    reach(edges.get(region.entry as u64), &mut work);
    for block in region.blocks.items() {
        let sited = matches!(block.exit.kind, Kind::Call | Kind::Indirect)
            && region.targets(block).iter().any(|&target| target >= SITE);
        let away = block.start < SITE && (block.exit.predicted && block.exit.calls
            || call_return && calls_out(region, block, &edges.original));
        if sited {
            reach(edges.get(guest_of(block.exit.next) as u64), &mut work);
        } else if away {
            reach(edges.get(block.exit.next), &mut work);
        }
    }
    let mut i = 0;
    while i < work.n {
        for k in layout.successors.of(work[i] as usize) {
            reach(layout.successors.to[k], &mut work);
        }
        i += 1;
    }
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
