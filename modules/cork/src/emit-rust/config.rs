/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! config - what a module is emitted under (`prepareModule` of `emit/region.js`): how it reaches
//! the guest's memory and the state, and the functions it calls. JavaScript writes the words.

use crate::body::{I32, I64};
use crate::decode::{Ins, MM, XMM};
use crate::module::IMPORTED;
use crate::x87::math;
use crate::x87_stack::is_x87;
use crate::state::State;
use crate::width::{Width, WIDTH_32, WIDTH_32_PLACED, WIDTH_64};

/// The words, in the order `emit-rust-regions.js` writes them.
pub const WORDS: usize = 53;

#[derive(Clone, Copy)]
pub struct Config {
    pub width: &'static Width,
    /// Long mode's address space in bits, 32 for the 4 GiB window, and its code's 4 GiB block.
    pub space_bits: u32,
    /// Where a space keeps the span of the stores into code, as two quadwords, or 0.
    pub stale_span: u32,
    pub code_block: u32,
    /// The memory is a memory64: its addresses i64, a frame's entry 8 bytes.
    pub memory64: bool,
    /// Flat code over one run of frames; else each access goes by the frame table.
    pub flat: bool,
    /// Flat over a space's run, whose end is the word at `run_top`; else flat memory is the RAM
    /// itself, and a read past it finds the RAM (`wrap_into_ram`).
    pub run: bool,
    /// A transfer finds the next region by the entry hash, a call is a wasm call that returns.
    pub hash: bool,
    /// Accesses by the stack pointer go untested while it is on the thread's stack.
    pub loose: bool,
    /// The table's code in a process of one run: the window's helper reads the table too.
    pub by_table: bool,
    /// Every read has its pages tested too, else one instruction that only reads has not.
    pub check_reads: bool,
    /// An SSE instruction's sixteen bytes are tested to lie on their boundary: long mode's always.
    pub aligned: bool,
    /// Nothing relaxed: the x87's exceptions, flags left undefined, every read tested.
    pub precise: bool,
    /// A store leaves before a page a watch is kept of: each access is tested by itself.
    pub watch_writes: bool,
    /// The region left windows of several accesses too often: each has its own.
    pub own_windows: bool,
    /// Left to the interpreter by the run's settings: the x87's instructions, MMX's, SSE's.
    pub leaves: [bool; 3],
    /// A frame may have a closed page: its entry is then asked for (`frame_entry`).
    pub closed: bool,
    /// The state and the tables lie where the instance is told, the pages' flags in a range
    /// a parameter places.
    pub placed: bool,
    /// So for a process of one executor: the state and the tables lie in that range.
    pub moved: bool,
    /// Several executors run it, each with its own state and tables.
    pub shared: bool,
    /// The stack's frame, and the fixed ones, are not assumed.
    pub stack_rebased: bool,
    pub fixed_loose: bool,
    pub ram_base: u32,
    pub ram_size: u64,
    pub page_flags: u32,
    pub mmu: u32,
    pub used: u32,
    /// The span stores into code reached, from where the tables begin.
    pub stale: u32,
    /// The state block, from where the state begins.
    pub state: u32,
    pub run_top: u32,
    /// The word other executors store when they need an answer, or 0 with none beside.
    pub interrupt: u32,
    /// Held for an access no atomic spans, or 0 where nobody is to be kept out.
    pub lock_word: u32,
    pub state_global: u32,
    pub tables_global: u32,
    /// The page flags no access is let through with.
    pub shut: i32,
    /// The global every region sets as it is entered.
    pub entered: u32,
    /// The functions called, and the first of this region's.
    pub materialise: u32,
    pub code_hit: u32,
    pub span_hit: u32,
    pub window_hit: u32,
    pub frame_entry: u32,
    /// Told of every transfer between regions, and the global that says whose; 0 unless checked.
    pub check: u32,
    pub caller: u32,
    pub transfer: u32,
    pub guest_call: u32,
    /// The call that notes where it went, and where notes go in the state block, or 0.
    pub sampled_call: u32,
    pub profile: u32,
    /// Where a profiling run counts blocks, calls and jumps (`counts.rs`), 0 in any other.
    pub counts: u32,
    /// Where a run counts its transfers through the hash, 0 where it does not.
    pub transfers: u32,
    /// The port that is the host's call, and the function a write there calls, or 0.
    pub trap_port: u32,
    /// The host's function for a write to its port, all ones where a region leaves for it.
    pub trap: u32,
    /// Reads the clock for the time-stamp counter.
    pub rdtsc: u32,
    /// Locked instructions are the host's atomics.
    pub atomic: bool,
    /// The host has tail calls.
    pub tail_calls: bool,
    /// Room for the most a region may need: one whose own passed what most take.
    pub roomy: bool,
    /// The host's processor is an arm64.
    pub arm_host: bool,
    pub first: u32,
    /// The x87 stack's top at the entry, and whether an entry's shape is checked as it runs.
    pub entry_top: u32,
    pub checked: bool,
    /// Compiled for the wide precision controls, or for single.
    pub wide: bool,
    pub narrow: bool,
    /// Single, its arithmetic in floats.
    pub floats: bool,
    /// The host's own NaN is positive, where the processor's is not.
    pub signs_nan: bool,
    /// A scalar load leaves its value in the low lane's local, the vector owed.
    pub owes_loads: bool,
    /// The functions x87 code calls: the conversions, the rounding, the remainder, and the
    /// transcendentals by their place in `x87::math`.
    pub f80_to_f64: u32,
    pub f64_to_f80: u32,
    pub f64_to_bcd: u32,
    pub x87_round: u32,
    pub remainder: u32,
    /// The processors `cpuid` tells of and which the code runs on, and where the state has that
    /// one's word for code all of them run: 0 for nowhere, all ones where `cpuid` is another's.
    pub processors: u32,
    pub processor: u32,
    pub apic: u32,
    /// Raises the invalid operation of a NaN's operands, and notes it for a NaN hunt.
    pub x87_invalid: u32,
    pub math: [u32; math::COUNT],
    /// The host's own functions, by `does`.
    pub libm: u32,
}

const TABLES: u32 = 65536;

impl Config {
    /// A module of its own under the plainest options, `ram_size` bytes of guest memory in it.
    pub fn plain(ram_size: u32) -> Self {
        let tables = TABLES + ram_size;
        let mmu = tables + (3 << 20) + (1 << 18);
        Config {
            width: &WIDTH_32, space_bits: 32, stale_span: 0, code_block: 0, memory64: false,
            flat: false, run: false, hash: false, loose: false, by_table: false, check_reads: false, aligned: false, precise: false,
            watch_writes: false, own_windows: false, leaves: [false; 3], closed: false, placed: false, moved: false, shared: false,
            stack_rebased: false, fixed_loose: false, ram_base: TABLES, ram_size: ram_size as u64,
            page_flags: tables, mmu, used: tables + (3 << 20), stale: mmu + (3 << 17), state: 0,
            run_top: 0, interrupt: 0, lock_word: 0, state_global: 0, tables_global: 0, shut: 1, entered: 0,
            materialise: 9, code_hit: 13,
            span_hit: 17, window_hit: 18, frame_entry: 19, check: 0, caller: 0,
            transfer: 0, guest_call: 0, sampled_call: 0,
            profile: 0, counts: 0, transfers: 0, trap_port: 0, trap: u32::MAX, rdtsc: 0, atomic: false, tail_calls: true, roomy: true, arm_host: false,
            first: IMPORTED, entry_top: 0, checked: true, wide: false,
            narrow: false, floats: false, signs_nan: false, owes_loads: false,
            f80_to_f64: 0, f64_to_f80: 0, f64_to_bcd: 0,
            x87_round: 0, remainder: 0, x87_invalid: 0, processors: 1, processor: 0, apic: 0,
            math: [0; math::COUNT], libm: 0,
        }
    }

    pub fn of(words: &[u32; WORDS]) -> Self {
        let flag = |bit: u32| words[0] >> bit & 1 != 0;
        // Nothing relaxed: every read is tested, a closed page's too.
        let precise = flag(29);
        Config {
            width: if flag(30) { &WIDTH_64 } else if flag(4) { &WIDTH_32_PLACED } else { &WIDTH_32 },
            space_bits: words[47], stale_span: words[50], code_block: words[48], memory64: flag(31),
            flat: flag(0), hash: flag(1), loose: flag(2), by_table: flag(3) && !flag(0),
            run: flag(3) && flag(0), placed: flag(4),
            moved: flag(7), shared: flag(18),
            stack_rebased: flag(5), fixed_loose: flag(6),
            ram_base: words[1], ram_size: words[2] as u64 | (words[49] as u64) << 32, page_flags: words[3], mmu: words[4],
            used: words[5], stale: words[6], state: words[7], run_top: words[8],
            state_global: words[9], tables_global: words[10], materialise: words[11],
            code_hit: words[12], span_hit: words[13], window_hit: words[14],
            transfer: words[15], guest_call: words[16], first: words[17],
            shut: words[18] as i32, entered: words[19], sampled_call: words[20],
            profile: words[21], counts: words[51], transfers: words[52], entry_top: words[22], checked: flag(8), wide: flag(9),
            narrow: flag(10), signs_nan: flag(11), floats: flag(12),
            owes_loads: flag(20),
            f80_to_f64: words[23], f64_to_f80: words[24],
            f64_to_bcd: words[25], x87_round: words[26], remainder: words[27],
            math: core::array::from_fn(|k| words[28 + k]),
            trap_port: words[35], trap: words[36], rdtsc: words[37], atomic: flag(13),
            tail_calls: flag(14), roomy: flag(15), check_reads: flag(16) || precise, aligned: flag(21) || flag(30),
            precise, x87_invalid: words[44],
            processors: words[45] & 0xff, processor: words[45] >> 8, apic: words[46],
            watch_writes: flag(17), interrupt: words[38],
            closed: flag(24) || precise, own_windows: flag(25), leaves: [flag(26), flag(27), flag(28)], frame_entry: words[39], lock_word: words[40],
            check: words[41], caller: words[42], libm: words[43],
            arm_host: flag(19),
        }
    }

    /// The space's pages less one, which keeps an index in their flags.
    pub fn pages_mask(&self) -> i32 {
        ((1u64 << (self.space_bits - 12)) - 1) as i32
    }

    /// A frame's entry: four bytes, a memory64's eight.
    pub fn entry_bytes(&self) -> u64 {
        if self.memory64 { 8 } else { 4 }
    }

    /// The type of a frame's delta.
    pub fn delta_type(&self) -> u8 {
        if self.memory64 { I64 } else { I32 }
    }

    /// The same of a frame's place in the table.
    pub fn frames_mask(&self) -> i32 {
        (((1u64 << (self.space_bits - 16)) - 1) * self.entry_bytes()) as i32
    }

    /// Whether an instruction is of a class the run leaves out, the first it is of: x87, MMX, SSE.
    pub fn leaves_out(&self, one: &Ins) -> bool {
        let class = if is_x87(one) { 0 } else if one.names(MM) { 1 } else { 2 };
        self.leaves[class] && (class < 2 || one.names(XMM))
    }

    /// Where the state block's fields lie from its start.
    pub fn at(&self) -> &'static State {
        self.width.at
    }

    /// A guest register's local.
    #[inline(always)]
    pub fn register(&self, r: u32) -> u32 {
        self.width.locals_of[r as usize & 15] as u32
    }

    /// Whether a transfer carries the register in a parameter.
    pub fn carried(&self, r: u32) -> bool {
        self.width.carried.contains(&(r as u8))
    }
}
