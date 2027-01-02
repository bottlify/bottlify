/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! memory - guest accesses as they are written (`emit/memory.js`): the page flags' test, a
//! store into code, a frame's delta, the windows' and the streams' tests.

use crate::body::{op, Access, EMPTY, F32, F64, I32, I64, LOAD, LOAD_16U, LOAD_8U, LOAD_I64, STORE,
    STORE_I64, V128};
use crate::counts::mechanism;
use crate::decode::{Ins, Operand, MEM, DF};
use crate::integer::ops_of;
use crate::places::frame::{self, CHECK as FRAME_CHECK, SEAM as FRAME_SEAM};
use crate::places::page::{HAS_CODE, WATCH, WRITTEN};
use crate::places::reach::{NULL_RANGE, WIDEST};
use crate::places::window::BY_TABLE;
use crate::plan::{reads_only, LoopPlan, ShortRun, READS_ONLY};
use crate::region::{exit, lazy, local, name, Emitter, MemPlan, Pushed};
use crate::Why;

/// The page flags: code there, a write watched for.
/// The bits that say a frame's bytes are not where its entry points: put out, or trimmed.
pub const AWAY: i32 = frame::OUT | frame::TRIMMED;
pub const STORE_FLAGS: i32 = HAS_CODE | WATCH;
/// A frame entry's bits under its delta.
pub use frame::ENTRY_BITS as FRAME_ENTRY_BITS;
const NOT_CLOSED: i32 = FRAME_CHECK | frame::CLOSED | AWAY;
const CLOSED: i32 = FRAME_CHECK | frame::CLOSED;
/// The bytes whose code is told together.
const GRANULE: i32 = 32;
/// An offset of a shared base is at most so far below the address it is of.
const SHARED_REACH: i64 = 4096;

/// How a window takes a frame with a closed page: its pages are tested by the caller after, here,
/// the window in two pages, or nowhere, and it leaves.
#[derive(Clone, Copy, PartialEq)]
enum Pages {
    Tested,
    Test,
    Leave,
}

/// Where an access's address is held as its page and its frame are looked for. At 32 bits it is in
/// the address local, and so is the low half of long mode's.
#[derive(Clone, Copy, PartialEq)]
pub enum Held {
    /// In the address local alone; in a space with the half above it of the last whole one.
    Low,
    /// The whole of it beside, whose pages are the space's.
    Whole,
    /// The same, and yet to be told from one past the space.
    Window,
    /// The code gives it.
    Fixed(i64),
}

/// What an exit says of an access it left before.
const HELD: u32 = 1;

fn four(bits: i32) -> i32 {
    bits.wrapping_mul(0x01010101)
}

/// An access's options: whether it stores, and whether the address may be left unwritten.
#[derive(Clone, Copy)]
pub struct Options {
    pub store: bool,
    pub through: bool,
}
pub const PLAIN: Options = Options { store: false, through: false };
pub const THROUGH: Options = Options { store: false, through: true };
pub const STORED: Options = Options { store: true, through: false };
pub const STORE_ONLY: Options = Options { store: true, through: true };

impl Emitter<'_> {
    pub fn load_guest(&mut self, access: Access, offset: u32) {
        if !self.cfg.flat {
            self.framed(None, offset - self.cfg.ram_base);
        }
        self.b.at_place(access, offset);
    }

    pub fn store_guest(&mut self, access: Access, offset: u32) {
        if !self.cfg.flat {
            let kind = match access.0 {
                0x37 => I64,
                0x38 => F32,
                0x39 => F64,
                _ => I32,
            };
            self.framed(Some(kind), offset - self.cfg.ram_base);
        }
        self.b.at_place(access, offset);
    }

    /// A vector's load or store at the address on the stack, or a lane's: the vector is over the
    /// address for all but a whole load.
    pub fn vector_guest(&mut self, opcode: u32, align: u32, lane: Option<u8>) {
        if !self.cfg.flat {
            let above = lane.is_some() || opcode == crate::tables::simd::STORE;
            self.framed(above.then_some(V128), 0);
        }
        self.b.vector_place(opcode, align, self.cfg.ram_base, lane);
    }

    /// Adds the frame's delta to the address on the stack, under the value to store of the type
    /// `above`.
    pub fn framed(&mut self, above: Option<u8>, displacement: u32) {
        let lifted = if above.is_some() && self.armed >= 0 { self.b.lift() } else { ([0; 6], 0) };
        let top = above.filter(|_| lifted.1 == 0).map(|kind| self.roster.scratch(kind, false));
        if let Some(top) = top {
            self.b.set(top);
        }
        self.add_delta(displacement);
        if let Some(top) = top {
            self.b.get(top);
        }
        self.b.put_back(lifted);
    }

    /// The same under the two values a compare-exchange takes.
    pub fn framed_twice(&mut self, wide: bool) {
        let kind = if wide { I64 } else { I32 };
        let (top, under) = (self.roster.scratch(kind, false), self.roster.scratch(kind, true));
        self.b.set(top).set(under);
        self.add_delta(0);
        self.b.get(under).get(top);
    }

    /// Adds its frame's delta to the address on the stack.
    fn add_delta(&mut self, displacement: u32) {
        let wide = self.cfg.memory64;
        if self.armed >= 0 {
            if wide {
                self.b.op(op::EXTEND_U).get(self.armed as u32).op(op::ADD_64);
            } else {
                self.b.get(self.armed as u32).op(op::ADD);
            }
        } else {
            let address = self.lazy(lazy::ADDRESS);
            self.b.tee(address);
            if wide {
                self.b.op(op::EXTEND_U);
            }
            self.b.get(address);
            if displacement != 0 {
                self.b.i32(displacement as i32).op(op::ADD);
            }
            self.frame_place();
            self.load_mmu();
            self.mask_entry();
            self.b.op(if wide { op::ADD_64 } else { op::ADD });
            if wide {
                self.add_high(Held::Whole);
            }
        }
    }

    /// Pushes the base of an address in the process's range, and answers its offset.
    pub fn fixed_place(&mut self, address: u32) -> u32 {
        if self.cfg.placed {
            self.push_range();
            return address;
        }
        self.b.i32(address as i32);
        0
    }

    /// The guest address on the stack made the place in the memory a helper is given.
    pub fn placed_address(&mut self) {
        if !self.cfg.flat {
            self.framed(None, 0);
        }
        if self.cfg.ram_base != 0 {
            self.b.i32(self.cfg.ram_base as i32).op(op::ADD);
        }
    }

    /// The address on the stack as its frame's place in the table.
    pub fn frame_slot(&mut self) {
        self.b.i32(16).op(op::SHR_U);
        self.entry_place();
    }

    /// A frame's number as its entry's place in the table.
    pub fn entry_place(&mut self) {
        self.b.i32(self.cfg.entry_bytes().trailing_zeros() as i32).op(op::SHL);
    }

    /// Takes the bits off the entry on the stack: the delta an access adds to its address, a
    /// memory64's of the whole address.
    pub fn mask_entry(&mut self) {
        if self.cfg.memory64 {
            self.b.i64(!FRAME_ENTRY_BITS).op(op::AND_64);
        } else {
            self.b.i32(!FRAME_ENTRY_BITS).op(op::AND);
        }
    }

    /// The entry on the stack made its low 32 bits, where its bits are.
    pub fn entry_low(&mut self) {
        if self.cfg.memory64 {
            self.b.op(op::WRAP);
        }
    }

    /// Adds the high half of a space's address to a memory64's delta on the stack, where the
    /// address may have one.
    fn add_high(&mut self, held: Held) {
        const HIGH: i64 = -1 << 32;
        if !self.takes_high(held) {
            return;
        }
        if let Held::Fixed(at) = held {
            self.b.long(at & HIGH).op(op::ADD_64);
            return;
        }
        let whole = self.lazy(lazy::WHOLE);
        self.b.get(whole).long(HIGH).op(op::AND_64).op(op::ADD_64);
    }

    fn takes_high(&self, held: Held) -> bool {
        self.cfg.memory64 && self.finds_high()
            && !matches!(held, Held::Fixed(at) if at < 1 << 32)
    }

    /// The same to the delta in a local.
    fn finish_delta(&mut self, delta: u32, held: Held) {
        if self.takes_high(held) {
            self.b.get(delta);
            self.add_high(held);
            self.b.set(delta);
        }
    }

    /// A space past 4 GiB, whose addresses a local holds whole beside the address local.
    pub fn in_space(&self) -> bool {
        self.cfg.space_bits > 32
    }

    /// Such a space, its code not of one run below 4 GiB: the half above says which page.
    fn reaches_high(&self) -> bool {
        self.in_space() && !self.cfg.flat
    }

    /// Whether an access's frame is found by the whole address.
    fn finds_high(&self) -> bool {
        self.reaches_high() && !self.below
    }

    /// Emits code every address of which lies below 4 GiB, as it was tested: its frames are found by
    /// the address alone, not by the half above of one another access left.
    pub fn below_four(&mut self, emit: impl FnOnce(&mut Self)) {
        self.below = true;
        emit(self);
        self.below = false;
    }

    /// The local an address of long mode is whole in.
    fn whole_address(&mut self) -> u32 {
        if self.in_space() { self.lazy(lazy::WHOLE) } else { local::T64 }
    }

    /// Makes the address on the stack the space's whole one, as a helper takes it: with the half
    /// above of the last one held whole, written so that one and the same is seen to be.
    pub fn widen_address(&mut self) {
        if !self.in_space() {
            return;
        }
        if !self.finds_high() {
            self.b.op(op::EXTEND_U);
            return;
        }
        let whole = self.lazy(lazy::WHOLE);
        self.b.get(whole).op(op::WRAP).op(op::XOR).op(op::EXTEND_U).get(whole).op(op::XOR_64);
    }

    /// How far a whole address goes down to its frame's place in the table.
    fn frame_shift(&self) -> i32 {
        16 - self.cfg.entry_bytes().trailing_zeros() as i32
    }

    /// Makes the address on the stack its frame's place in the table.
    fn frame_place(&mut self) {
        if !self.finds_high() {
            self.frame_slot();
            return;
        }
        self.widen_address();
        let shift = self.frame_shift();
        self.b.i64(shift).op(op::SHR_U_64).op(op::WRAP).i32(self.cfg.frames_mask()).op(op::AND);
    }

    /// Pushes the index of the page `delta` bytes past the access's address.
    fn page_index(&mut self, delta: i32, held: Held) {
        if let (true, Held::Fixed(at)) = (self.in_space(), held) {
            self.b.i32(((at + delta as i64) / 4096) as i32 & self.cfg.pages_mask());
            return;
        }
        if self.reaches_high() && held != Held::Low {
            let whole = self.lazy(lazy::WHOLE);
            self.b.get(whole);
            if delta != 0 {
                self.b.i64(delta).op(op::ADD_64);
            }
            self.b.i64(12).op(op::SHR_U_64).op(op::WRAP).i32(self.cfg.pages_mask()).op(op::AND);
            return;
        }
        self.b.get(local::ADDR);
        if delta != 0 {
            self.b.i32(delta).op(op::ADD);
        }
        if self.reaches_high() {
            // The whole address's page, and what the address local lies from its low half by.
            let whole = self.lazy(lazy::WHOLE);
            self.b.get(whole).op(op::WRAP).op(op::XOR).i32(12).op(op::SHR_U);
            self.b.get(whole).i64(12).op(op::SHR_U_64).op(op::WRAP).i32(self.cfg.pages_mask())
                .op(op::AND).op(op::XOR);
            return;
        }
        self.b.i32(12).op(op::SHR_U);
    }

    /// Pushes the bits of the whole address past the space, of its upper half on the stack.
    fn past_space(&mut self) {
        self.b.op(op::WRAP);
        if self.reaches_high() {
            self.b.i32(-1 << (self.cfg.space_bits - 32)).op(op::AND);
        }
    }

    fn beyond(&mut self) {
        let whole = self.whole_address();
        self.b.get(whole).i64(32).op(op::SHR_U_64);
        self.past_space();
    }

    /// Leaves with the fault where an access not looked at by its pages ends past the space.
    fn window_test(&mut self, size: u8) {
        let whole = self.whole_address();
        let bits = if self.reaches_high() { self.cfg.space_bits } else { 32 };
        self.b.get(whole).long((1i64 << bits) - (size as i64).max(1)).op(op::GT_U_64);
        self.open_access_guard(name::ANY, EMPTY);
        self.fault_here();
        self.close();
    }

    /// Takes long mode's address, the i64 on the stack, to the address local and keeps the whole.
    pub fn keep_whole(&mut self) {
        let whole = self.whole_address();
        self.b.tee(whole).op(op::WRAP).set(local::ADDR);
    }

    /// Loads the frame table's entry whose place is on the stack.
    pub fn load_mmu(&mut self) {
        self.add_range();
        self.b.at(if self.cfg.memory64 { LOAD_I64 } else { LOAD }, self.cfg.mmu);
    }

    /// Adds where the process's range lies, for what lies in it.
    fn add_range(&mut self) {
        // Each access to a memory64 adds it.
        if self.cfg.placed && !self.cfg.memory64 {
            self.push_range();
            self.b.op(op::ADD);
        }
    }

    /// The flags of the page whose index is on the stack, one looked at in the common case.
    fn page_flags(&mut self, access: Access) {
        let table = self.cfg.page_flags;
        if self.cfg.arm_host && !self.cfg.placed && table & 0xfffff == 0 {
            // An arm64 takes such an address in one `orr`, as an offset in two instructions.
            self.b.i32(table as i32).op(op::OR).at(access, 0);
            return;
        }
        self.page_flags_apart(access);
    }

    /// The same with the table's place in the index where that is known, on any host.
    pub fn page_flags_or(&mut self, access: Access) {
        let table = self.cfg.page_flags;
        if self.cfg.placed || table & 0xfffff != 0 {
            self.page_flags_apart(access);
        } else {
            self.b.i32(table as i32).op(op::OR).at(access, 0);
        }
    }

    /// The same past a first look.
    pub fn page_flags_apart(&mut self, access: Access) {
        self.add_range();
        self.b.at(access, self.cfg.page_flags);
    }

    fn wraps_read(&self, store: bool) -> bool {
        !store && !self.cfg.check_reads && reads_only(&self.current())
    }

    /// The address an operand has whatever the registers hold, or -1.
    fn fixed_address(&self, operand: &Operand) -> i64 {
        if operand.base >= 0 || operand.index >= 0 || operand.segmented() || operand.short() {
            return -1;
        }
        if !self.is_long() {
            return operand.value as i64;
        }
        let at = self.whole_disp(operand);
        if (0..1i64 << 32).contains(&at) { at } else { -1 }
    }

    /// An operand's displacement, from the block its code lies in where it is `rip`'s; past 2^53,
    /// where the access faults, as the JavaScript's numbers round it.
    pub fn whole_disp(&self, operand: &Operand) -> i64 {
        let block = if operand.rip() { (self.cfg.code_block as i64) << 32 } else { 0 };
        (operand.disp() + block) as f64 as i64
    }

    /// An operand's place by the stack pointer, where the plan answers for the access.
    fn stack_offset(&self, operand: &Operand) -> Option<u32> {
        let disp = operand.disp();
        (!self.is_long() && operand.on_stack() && !operand.segmented() && self.selected().size() > 0 && (0..0x10000).contains(&disp))
            .then_some(disp as u32)
    }

    /// Writes a memory operand's address and tests the access; nothing for any other operand.
    pub fn prepare(&mut self, operand: &Operand, options: Options) {
        if operand.kind != MEM {
            return;
        }
        self.stack_next = operand.on_stack() && !operand.segmented()
            && operand.reaches_whole(self.cfg.width.slot as u8);
        self.fixed_next = self.fixed_address(operand);
        self.shared = options.through && self.shares_base(operand);
        if self.shared && self.address_unasked(operand.size, options.store) {
            self.check_access(operand.size, options.store);
            return;
        }
        if self.is_long() {
            let held = self.hold_address(operand, options.store);
            self.check_held(operand.size, options.store, held);
            return;
        }
        if !options.through || self.stack_offset(operand).is_none()
            || !self.address_unasked(operand.size, options.store) {
            self.emit_address(operand);
            self.b.set(local::ADDR);
        }
        self.check_access(operand.size, options.store);
    }

    /// Writes long mode's address where the access's test and the access look for it.
    fn hold_address(&mut self, operand: &Operand, store: bool) -> Held {
        let size = (operand.size as i64).max(1);
        let wraps = self.wraps_read(store);
        // Neither page nor frame of the whole is asked for where a delta known serves a read.
        let unasked = wraps && self.arms_known(size as u8);
        let grouped = self.selected().size() > 0;
        if operand.base < 0 && operand.index < 0 && !operand.segmented() {
            let disp = self.whole_disp(operand);
            if disp < 0 || disp + size > 1i64 << self.cfg.space_bits {
                self.exit_before(exit::FAULT, 13);
            }
            self.b.i32(disp as i32).set(local::ADDR);
            if !self.in_space() {
                return Held::Low;
            }
            // The local is there where it is left as it was, too.
            let whole = self.lazy(lazy::WHOLE);
            if !unasked {
                self.b.long(disp).set(whole);
            }
            return if self.cfg.flat && disp + size > 1i64 << 32 { Held::Window } else { Held::Whole };
        }
        let delta = if self.cfg.flat || !grouped || !store && self.selected().loose() { -1 }
            else { self.plan_delta() };
        if self.in_space() && delta < 0 && (grouped || wraps) {
            if !unasked {
                self.emit_whole_address(operand);
            }
            let whole = self.lazy(lazy::WHOLE);
            if !unasked {
                self.b.set(whole);
            }
            self.emit_address(operand);
            self.b.set(local::ADDR);
            return Held::Whole;
        }
        if wraps || grouped {
            self.emit_address(operand);
            self.b.set(local::ADDR);
            return Held::Low;
        }
        self.emit_whole_address(operand);
        self.keep_whole();
        Held::Window
    }

    /// Pushes the address a load or a store takes; answers its offset.
    pub fn access_address(&mut self, operand: &Operand) -> u32 {
        if let Some(disp) = self.stack_offset(operand) {
            let esp = self.register(4);
            self.b.get(esp);
            return self.cfg.ram_base + disp;
        }
        if !self.shared {
            self.b.get(local::ADDR);
            return self.cfg.ram_base;
        }
        let own = operand.disp();
        let near = if (0..NULL_RANGE).contains(&own) { 0 }
            else { own.div_euclid(SHARED_REACH) * SHARED_REACH };
        let sum = operand.at(near as u32);
        self.emit_address(&sum);
        self.cfg.ram_base.wrapping_add((own - near) as u32)
    }

    /// Whether an access of the run's flat code pushes its base again in place of the address
    /// local, so that accesses by one base are seen to be.
    fn shares_base(&self, operand: &Operand) -> bool {
        self.cfg.flat && self.selected().size() > 0 && operand.size <= 8 && !operand.segmented()
            && (operand.base >= 0 || operand.index >= 0)
            && operand.reaches_whole(self.cfg.width.slot as u8)
            && (operand.base != 4 || operand.index >= 0
                || (0..NULL_RANGE).contains(&operand.disp()))
    }

    /// Pushes whether the address local's access is past the run, or below it. One wider than all the
    /// run holds is past it wherever it begins, which the one compare took for the opposite: what
    /// the run holds less the width had gone below 0. None of a null range's width or less is.
    fn past_run(&mut self, width: i64, held: Held) {
        let top = self.lazy(lazy::RUN_TOP);
        if self.is_long() {
            if matches!(held, Held::Low | Held::Fixed(_)) {
                self.b.get(local::ADDR).op(op::EXTEND_U);
            } else {
                let whole = self.whole_address();
                self.b.get(whole);
            }
            self.b.i64(NULL_RANGE as i32).op(op::SUB_64).get(top);
            if width > WIDEST {
                self.b.i64((width - WIDEST) as i32).op(op::SUB_64);
            }
            self.b.op(op::GE_U_64);
            if width > NULL_RANGE as i64 {
                self.b.get(top).i64((width - WIDEST) as i32).op(op::LT_U_64).op(op::OR);
            }
            return;
        }
        self.b.get(local::ADDR).i32(NULL_RANGE as i32).op(op::SUB).get(top);
        if width > WIDEST {
            self.b.i32((width - WIDEST) as i32).op(op::SUB);
        }
        self.b.op(op::GE_U);
        if width > NULL_RANGE as i64 {
            self.b.get(top).i32((width - WIDEST) as i32).op(op::LT_U).op(op::OR);
        }
    }

    /// Whether an access at an address of its own is looked at as the function is entered.
    pub fn reaches(&mut self, end: i64) -> bool {
        if !self.has_fixed || !self.cfg.flat || end > self.cfg.ram_size as i64 {
            return false;
        }
        self.fixed_reach = self.fixed_reach.max(end);
        true
    }

    /// A vector as the exit says it: with the region's mark in code flat over a run.
    fn miss_vector(&self, vector: u32) -> u32 {
        if !self.cfg.flat {
            return vector;
        }
        let entry = self.region.entry;
        let mark = (entry ^ entry >> 15) & 0x7fff;
        vector | if mark == 0 { 1 } else { mark } << 8
    }

    fn address_unasked(&self, size: u8, store: bool) -> bool {
        let selected = self.selected();
        if selected.size() == 0 {
            return false;
        }
        let tested = store || !selected.loose();
        if self.cfg.flat {
            return tested;
        }
        (self.plan_delta() >= 0 || self.arms_known(size)) && (tested || self.wraps_read(store))
    }

    fn arms_known(&self, size: u8) -> bool {
        if self.cfg.flat {
            false
        } else if self.stack_next {
            !self.stack_rebased
        } else {
            self.fixed_next >= 0 && !self.cfg.fixed_loose
                && self.fixed_next & 0xffff <= 0x10000 - size as i64
        }
    }

    /// The local the plan holds the selected access's delta in, or -1.
    fn plan_delta(&self) -> i32 {
        let selected = self.selected();
        match self.mem_plan {
            MemPlan::None => -1,
            MemPlan::Window(which) => {
                let plan = &self.plans[which];
                let own = selected.delta()
                    && !(self.loose && plan.loose_stack(selected.group()));
                let held = if own { plan.row(selected.group()).local } else { 0 };
                if held != 0 { held } else { -1 }
            }
            MemPlan::Loop => {
                let at = selected.group();
                if at > 0 { self.streams.streams[at - 1].local } else { -1 }
            }
        }
    }

    /// Whether the plan's test answers for this access.
    fn planned(&mut self, store: bool) -> bool {
        let selected = self.selected();
        if selected.size() == 0 {
            return false;
        }
        self.access_used = true;
        if self.cfg.flat {
            return true;
        }
        self.armed = self.plan_delta();
        store || !selected.loose()
    }

    /// Tests the access at the address local: its page's flags, its frame.
    pub fn check_access(&mut self, size: u8, store: bool) {
        self.check_held(size, store, Held::Low);
    }

    /// The same by where its address is held.
    pub fn check_held(&mut self, size: u8, store: bool, held: Held) {
        let (stack, fixed) = (self.stack_next, self.fixed_next);
        self.stack_next = false;
        self.fixed_next = -1;
        self.armed = -1;
        let window = held == Held::Window;
        let held = if self.in_space() && fixed >= 0 { Held::Fixed(fixed) } else { held };
        let planned = self.planned(store);
        if self.armed < 0 && !self.cfg.flat {
            if stack {
                self.arm_stack();
            } else if fixed >= 0 && !self.cfg.fixed_loose && fixed & 0xffff <= 0x10000 - size as i64 {
                self.armed = self.fixed_frame_delta(fixed as u32, size);
            }
        }
        if planned {
            return;
        }
        if self.wraps_read(store) {
            if window && !self.cfg.flat {
                self.window_test(size);
            }
            if !self.cfg.flat {
                if self.armed < 0 {
                    self.take_frame_entry(size, Pages::Test, held);
                }
            } else if !(stack && self.loose)
                && !(fixed >= NULL_RANGE && self.reaches(fixed + size as i64)) {
                self.past_run(size as i64, if window { Held::Window } else { held });
                self.open_access_guard(name::ANY, EMPTY);
                self.fault_here();
                self.close();
            }
            return;
        }
        let watch = if self.cfg.watch_writes { WATCH } else { 0 };
        let bits = self.cfg.shut | watch | if store { STORE_FLAGS } else { 0 };
        self.page_index(0, held);
        self.page_flags(if size > 1 { LOAD_16U } else { LOAD_8U });
        self.b.tee(local::PFLAGS).i32(if size > 1 { four(bits) } else { bits }).op(op::AND);
        if window {
            self.beyond();
            self.b.op(op::OR);
        }
        self.open_access_guard(name::ANY, EMPTY);
        if window {
            self.beyond();
            self.open_guard(name::ANY);
            self.fault_here();
            self.close();
        }
        if size > 1 {
            self.page_index(0, held);
            self.page_flags_apart(LOAD_8U);
            self.page_index(size as i32 - 1, held);
            self.page_flags_apart(LOAD_8U);
            self.b.op(op::OR).set(local::PFLAGS);
        }
        self.b.get(local::PFLAGS).i32(self.cfg.shut).op(op::AND);
        self.open_guard(name::ANY);
        self.fault_here();
        self.close();
        if self.cfg.watch_writes {
            const ARMED: i32 = WATCH | WRITTEN;
            self.b.get(local::PFLAGS).i32(ARMED).op(op::AND).i32(ARMED).op(op::EQ);
            self.open_guard(name::ANY);
            self.leave_before(exit::WATCH, 0);
            self.close();
        }
        if store {
            self.b.get(local::PFLAGS).i32(STORE_FLAGS).op(op::AND);
            self.open_guard(name::ANY);
            self.note_code_store(size);
            self.close();
            self.noted = self.current as i32;
        }
        self.close();
        if self.armed < 0 && !self.cfg.flat {
            self.take_frame_entry(size, Pages::Tested, held);
        }
    }

    fn fault_here(&mut self) {
        let vector = self.miss_vector(13);
        self.leave_before(exit::FAULT, vector);
    }

    /// Leaves before the instruction, which is not counted.
    fn leave_before(&mut self, kind: u32, vector: u32) {
        self.block_retired -= 1;
        self.exit_at(self.current().eip as u64, kind, vector);
        self.block_retired += 1;
    }

    fn arm_stack(&mut self) {
        if !self.stack_rebased && !self.cfg.flat && self.armed < 0 {
            self.uses_stack_delta = true;
            self.armed = self.stack_delta() as i32;
        }
    }

    /// Takes an access by the stack pointer as it is, where the stack is known to be the
    /// thread's: its own delta, not one an earlier access of the instruction left.
    pub fn loose_access(&mut self, store: bool) {
        self.armed = -1;
        self.planned(store);
        self.arm_stack();
    }

    fn load_entry(&mut self, held: Held) {
        match held {
            Held::Fixed(at) => {
                self.b.i32((at / 0x10000 * self.cfg.entry_bytes() as i64) as i32
                    & self.cfg.frames_mask());
            }
            Held::Whole | Held::Window if self.in_space() => {
                let whole = self.lazy(lazy::WHOLE);
                let shift = self.frame_shift();
                self.b.get(whole).i64(shift).op(op::SHR_U_64).op(op::WRAP).i32(self.cfg.frames_mask())
                    .op(op::AND);
            }
            _ => {
                self.b.get(local::ADDR);
                self.frame_place();
            }
        }
        self.load_mmu();
    }

    /// Pushes the address the closed pages' helper takes.
    fn push_guest(&mut self, held: Held) {
        match held {
            _ if !self.in_space() => {
                self.b.get(local::ADDR);
            }
            Held::Fixed(at) => {
                self.b.long(at);
            }
            Held::Whole | Held::Window if !self.cfg.flat => {
                let whole = self.lazy(lazy::WHOLE);
                self.b.get(whole);
            }
            _ => {
                self.b.get(local::ADDR).op(op::EXTEND_U);
            }
        }
    }

    fn take_frame_entry(&mut self, size: u8, pages: Pages, held: Held) {
        let entry = self.lazy(lazy::FRAME_ENTRY);
        self.load_entry(held);
        self.b.tee(entry);
        self.entry_low();
        self.b.i32(FRAME_CHECK | FRAME_SEAM).op(op::AND);
        self.open_access_guard(name::ANY, EMPTY);
        self.settle_entry(size as i64, entry, pages, held);
        self.open_guard(name::ANY);
        let eip = self.current().eip;
        self.block_retired -= 1;
        self.charge();
        self.b.i32(eip as i32).set(local::EIP);
        let live = self.flags_live_at(eip as u64);
        self.exit_with_kind(exit::FAULT, 0, live, Pushed::Held(size));
        self.block_retired += 1;
        self.close();
        self.close();
        self.finish_delta(entry, held);
        self.armed = entry as i32;
    }

    /// Pushes whether the frame may not be read as one, and takes the seam's bit off its delta.
    /// A frame with a closed page is asked for its delta, where the region is made for one: the
    /// answer's low bit says no.
    fn settle_entry(&mut self, width: i64, entry: u32, pages: Pages, held: Held) {
        self.b.get(entry);
        self.entry_low();
        self.b.i32(FRAME_CHECK).op(op::AND);
        if pages == Pages::Leave || !self.cfg.closed {
            if width > 1 {
                self.crosses_frame(width);
                self.b.op(op::OR);
            }
            self.b.get(entry);
            self.unseam();
            self.b.set(entry);
            return;
        }
        let last = width as i32 - 1;
        self.b.when(self.cfg.delta_type());
        self.push_guest(held);
        self.b.i32(if pages == Pages::Test { !last } else { last }).get(entry).call(self.cfg.frame_entry)
            .otherwise().get(entry);
        self.unseam();
        if width > 1 {
            self.crosses_frame(width);
            if self.cfg.memory64 {
                self.b.op(op::EXTEND_U).op(op::OR_64);
            } else {
                self.b.op(op::OR);
            }
        }
        self.b.end().tee(entry);
        self.entry_low();
        self.b.i32(1).op(op::AND);
    }

    /// The seam's bit off the entry on the stack, which has it.
    fn unseam(&mut self) {
        if self.cfg.memory64 {
            self.b.i64(FRAME_SEAM).op(op::XOR_64);
        } else {
            self.b.i32(FRAME_SEAM).op(op::XOR);
        }
    }

    /// Pushes whether so many bytes at the address local run past the end of its frame.
    fn crosses_frame(&mut self, width: i64) {
        self.b.get(local::ADDR).i32(16).op(op::SHL)
            .i32(((0x10000 - width) << 16) as i32).op(op::GT_U);
    }

    /// Pushes the code of an access left before it for its frame: held, or a fault where the
    /// page it lies in is known to be the closed one.
    pub fn push_held(&mut self, size: u8) {
        const LEFT: i32 = (exit::UNTRANSLATED | HELD << 8) as i32;
        const FAULTED: i32 = (exit::FAULT | 13 << 8) as i32;
        if !self.cfg.closed {
            self.b.i32(LEFT);
        } else if size == 1 {
            self.b.i32(FAULTED);
        } else {
            self.b.i32(LEFT).i32(FAULTED)
                .get(local::ADDR).i32(20).op(op::SHL).i32((0x1000 - size as i32) << 20)
                .op(op::GT_U).op(op::SELECT);
        }
    }

    fn open_window(&mut self, width: i64, first: u32, kind: u8, pages: Pages) {
        self.load_entry(Held::Whole);
        self.b.tee(first);
        self.entry_low();
        self.b.i32(FRAME_CHECK | FRAME_SEAM).op(op::AND);
        self.open_access_guard(name::ANY, kind);
        self.settle_entry(width, first, pages, Held::Whole);
    }

    /// The end of its branch.
    fn close_window(&mut self, first: u32) {
        self.close();
        self.finish_delta(first, Held::Whole);
    }

    /// Tests, after a store no plan answers for, whether it was into code.
    pub fn note_store(&mut self, size: u8) {
        if self.selected().0 != 0 && self.access_used {
            return;
        }
        if self.noted == self.current as i32 {
            self.noted = -1;
            return;
        }
        self.b.get(local::PFLAGS);
        if size > WIDEST as u8 {
            // A state's store was looked at as a read: its last page's flags are asked here.
            self.page_index(size as i32 - 1, Held::Low);
            self.page_flags_apart(LOAD_8U);
            self.b.op(op::OR);
        }
        self.b.i32(four(STORE_FLAGS)).op(op::AND);
        self.open_guard(name::ANY);
        self.note_code_store(size);
        self.close();
    }

    fn note_code_store(&mut self, size: u8) {
        self.b.get(local::ADDR);
        self.widen_address();
        self.b.call(self.cfg.code_hit);
        // To the granule: its first byte, its last, and one in every granule between.
        let last = size as i32 - 1;
        for at in (GRANULE..last).step_by(GRANULE as usize).chain((size > 1).then_some(last)) {
            self.b.get(local::ADDR).i32(at).op(op::ADD);
            self.widen_address();
            self.b.call(self.cfg.code_hit).op(op::OR);
        }
        self.open_guard(name::ANY);
        self.b.i32(1).set(local::STALE);
        if self.cfg.stale_span != 0 {
            self.higher_whole(0, self.cfg.stale_span);
            self.higher_whole(size as i32, self.cfg.stale_span + 8);
        } else {
            self.higher(0, self.cfg.stale);
            self.higher(size as i32, self.cfg.stale + 4);
        }
        self.close();
        self.stale_check = true;
    }

    /// Keeps the higher of a word of the tables and the store's end, or its start's complement.
    fn higher(&mut self, size: i32, offset: u32) {
        let bound = if size == 0 { (-1, op::XOR) } else { (size, op::ADD) };
        self.at_tables();
        for _ in 0..2 {
            self.b.get(local::ADDR).i32(bound.0).op(bound.1);
            self.at_tables().at(LOAD, offset);
        }
        self.b.op(op::GT_U).op(op::SELECT).at(STORE, offset);
    }

    /// The same of a space's addresses, in quadwords at a place of their own.
    fn higher_whole(&mut self, size: i32, at: u32) {
        let offset = self.span_place(at);
        for _ in 0..2 {
            self.b.get(local::ADDR);
            self.widen_address();
            if size == 0 {
                self.b.i64(-1).op(op::XOR_64);
            } else {
                self.b.i64(size).op(op::ADD_64);
            }
            self.span_place(at);
            self.b.at(LOAD_I64, offset);
        }
        self.b.op(op::GT_U_64).op(op::SELECT).at(STORE_I64, offset);
    }

    /// Pushes the base of a place the layout fixes, in the process's range where that is placed.
    fn span_place(&mut self, at: u32) -> u32 {
        if self.cfg.placed {
            self.push_range();
        } else {
            self.b.i32(0);
        }
        at
    }

    /// Tests the windows that begin at the selected instruction, or, `block` given, those a
    /// block's entry brings.
    pub fn emit_group_checks(&mut self, which: usize, entered: Option<(usize, u64)>) {
        let plan = self.plans[which];
        let first = match entered {
            Some((block, _)) => plan.entry[block],
            None => plan.first_check(),
        };
        if first == 0 {
            return;
        }
        let at = entered.map(|(_, at)| at);
        let (mut count, mut shared, mut id) = (0, false, first);
        while id != 0 {
            let row = plan.row(id);
            if !(self.loose && plan.loose_stack(id)) {
                count += 1;
                // Long mode's window leaves past its space too.
                shared |= count > 1 || row.span != 0 || self.is_long();
            }
            id = row.next;
        }
        if count == 0 {
            return;
        }
        if shared {
            self.open(name::WINDOWS_CLEAN, EMPTY);
            self.open(name::WINDOW_HELD, EMPTY);
        }
        let mut previous = -1;
        let mut id = first;
        while id != 0 {
            let row = *plan.row(id);
            let next = row.next;
            let reads = row.form & READS_ONLY != 0;
            let loose = self.loose && plan.loose_stack(id);
            id = next;
            if loose {
                continue;
            }
            let own = if self.is_long() { row.start() } else { row.start() as u32 as i64 };
            if self.cfg.flat && reads && row.form & 1023 == 0 && own >= NULL_RANGE
                && self.reaches(own + row.width as i64) {
                continue;
            }
            if self.is_long() {
                self.window_whole(&row, self.cfg.flat && reads);
            } else {
                self.window_address(&row);
            }
            if self.cfg.flat {
                if reads {
                    self.past_run(row.width as i64, Held::Whole);
                } else {
                    self.window_pages(which, &row, at, shared);
                }
                self.leave_window_if(at, shared);
                if !reads {
                    self.close();
                    self.close();
                }
                continue;
            }
            if self.is_long() && reads {
                self.leave_window_if(at, shared);
            }
            let origin = plan.row(row.origin);
            let mut delta = origin.local;
            if delta == 0 {
                delta = self.new_local(self.cfg.delta_type()) as i32;
                self.plans[which].row_mut(row.origin).local = delta;
            }
            let window = if previous == delta { self.lazy(lazy::RUN_DELTA) } else { delta as u32 };
            let pages = if reads { Pages::Test } else { Pages::Tested };
            self.open_window(row.width as i64, window, EMPTY, pages);
            self.leave_window_if(at, shared);
            self.close_window(window);
            if window != delta as u32 {
                self.b.get(window).get(delta as u32)
                    .op(if self.cfg.memory64 { op::NE_64 } else { op::NE });
                self.leave_window_if(at, shared);
            }
            previous = delta;
            if !reads {
                self.window_pages(which, &row, at, shared);
                self.leave_window_if(at, shared);
                self.close();
                self.close();
            }
        }
        if shared {
            let clean = self.depth_of(name::WINDOWS_CLEAN);
            self.b.br(clean);
            self.close();
            self.exit_window(at);
            self.close();
        }
    }

    /// The window's low end to the address local.
    fn window_address(&mut self, row: &crate::plan::Row) {
        let (base, index) = ((row.form & 31) - 1, (row.form >> 5 & 31) - 1);
        let scale = row.form >> 10 & 15;
        let start = row.start() as i32;
        if base >= 0 {
            let base = self.register(base as i8);
            self.b.get(base);
        } else {
            self.b.i32(0);
        }
        if index >= 0 {
            let index = self.register(index as i8);
            self.b.get(index).i32(scale).op(op::MUL).op(op::ADD);
        }
        if start != 0 {
            self.b.i32(start).op(op::ADD);
        }
        self.b.set(local::ADDR);
    }

    /// The same in long mode: the whole sum kept, its upper half in T64 and what of it is past the
    /// space on the stack; or, `alone`, for the one compare with the run's top. The low half is a sum
    /// of its own, as the accesses' addresses are.
    fn window_whole(&mut self, row: &crate::plan::Row, alone: bool) {
        self.group_sum(row, true);
        if self.in_space() {
            let whole = self.lazy(lazy::WHOLE);
            self.b.tee(whole);
        }
        if alone {
            let whole = self.whole_address();
            self.b.set(whole);
        } else {
            self.b.i64(32).op(op::SHR_U_64).set(local::T64);
        }
        self.group_sum(row, false);
        self.b.set(local::ADDR);
        if !alone {
            self.b.get(local::T64);
            self.past_space();
        }
    }

    /// Pushes the sum of a window's registers and its start, of quadwords or of their low halves.
    fn group_sum(&mut self, row: &crate::plan::Row, whole: bool) {
        let size = if whole { 8 } else { 4 };
        let ops = ops_of(size);
        let start = if whole { row.start() } else { row.start() as i32 as i64 };
        let scale = (row.form >> 10 & 15) as u32;
        let mut moved = false;
        for (r, scale) in [((row.form & 31) - 1, 1), ((row.form >> 5 & 31) - 1, scale)] {
            if r < 0 {
                continue;
            }
            if whole {
                let register = self.register(r as i8);
                self.b.get(register);
            } else {
                self.push_register(r as i8);
            }
            if scale > 1 {
                self.number(scale.trailing_zeros() as i32, size);
                self.b.op(ops.shl);
            }
            if moved {
                self.b.op(ops.add);
            }
            moved = true;
        }
        if moved && start == 0 {
            return;
        }
        if whole { self.b.long(start) } else { self.b.i32(start as i32) };
        if moved {
            self.b.op(ops.add);
        }
    }

    /// Opens the test of the pages of a window something stores through, down to its helper's
    /// answer.
    fn window_pages(&mut self, which: usize, row: &crate::plan::Row, at: Option<u64>, shared: bool) {
        let bits = self.cfg.shut | if row.span != 0 { STORE_FLAGS } else { 0 };
        let width = row.width;
        self.page_index(0, Held::Whole);
        self.page_flags(LOAD_16U);
        self.b.tee(local::PFLAGS).i32(four(bits)).op(op::AND);
        if self.is_long() {
            self.b.op(op::OR);
        }
        self.open_access_guard(name::ANY, EMPTY);
        if self.is_long() {
            self.b.get(local::T64);
            self.past_space();
            self.leave_window_if(at, shared);
        }
        self.b.get(local::PFLAGS).i32(bits).op(op::AND);
        self.b.get(local::ADDR).i32(20).op(op::SHL).i32((0x1000 - width) << 20).op(op::GT_U)
            .op(op::OR);
        self.open_guard(name::ANY);
        self.count(mechanism::WINDOW_HIT);
        self.b.get(local::ADDR);
        self.widen_address();
        self.b.i32(width - 1 | if self.cfg.by_table { BY_TABLE } else { 0 });
        if row.span == 0 {
            self.b.i32(1).i32(0).call(self.cfg.window_hit);
            return;
        }
        let plan = self.plans[which];
        let span = plan.span(row.span.abs());
        if row.span > 0 && span.next == 0 {
            self.b.i32((span.low - row.low) as i32).i32((span.high - row.low - 1) as i32)
                .call(self.cfg.window_hit);
            return;
        }
        let mut covered = [0u32; 4096 / 32];
        plan.cover(&mut covered, row.span, -row.low);
        let held = |i: i32| i < width && covered[i as usize >> 5] >> (i & 31) & 1 != 0;
        let (mut first, mut i) = (true, 0);
        while i < width {
            if !held(i) {
                i += 1;
                continue;
            }
            let from = i;
            while held(i + 1) {
                i += 1;
            }
            if first {
                self.b.i32(from).i32(i).call(self.cfg.window_hit);
                first = false;
            } else {
                for end in [from, i] {
                    self.b.get(local::ADDR).i32(end).op(op::ADD);
                    self.widen_address();
                }
                self.b.call(self.cfg.span_hit).op(op::OR);
            }
            i += 1;
        }
    }

    fn leave_window_if(&mut self, at: Option<u64>, shared: bool) {
        if shared {
            if self.guard_at < 0 {
                self.b.unlikely();
            }
            let held = self.depth_of(name::WINDOW_HELD);
            self.b.br_if(held);
            return;
        }
        self.open_access_guard(name::ANY, EMPTY);
        self.exit_window(at);
        self.close();
    }

    fn exit_window(&mut self, at: Option<u64>) {
        let vector = self.miss_vector(HELD);
        if let Some(at) = at {
            self.exit_at(at, exit::UNTRANSLATED, vector);
            return;
        }
        self.block_retired -= 1;
        self.exit_at(self.current().eip as u64, exit::UNTRANSLATED, vector);
        self.block_retired += 1;
    }

    /// Pushes whether every byte a loop's streams reach in so many turns may be read and stored
    /// to as they are.
    /// Leaves 1 where the loop runs few turns.
    pub fn push_short(&mut self, ShortRun { from, less, limit }: ShortRun) {
        let long = self.is_long();
        if from >= 0 {
            let whole = self.register(from as i8);
            self.b.get(whole);
        } else if long {
            self.b.long(0);
        } else {
            self.b.i32(0);
        }
        if less >= 0 {
            let whole = self.register(less as i8);
            self.b.get(whole).op(if long { op::SUB_64 } else { op::SUB });
        }
        if long {
            self.b.long(limit).op(op::LE_S_64);
        } else {
            self.b.i32(limit as i32).op(op::LE_S);
        }
    }

    pub fn emit_stream_window(&mut self, turns: i64) {
        if self.streams.forward {
            self.b.get(local::FLAGS).i32(DF as i32).op(op::AND);
        } else {
            self.b.i32(0);
        }
        for k in 0..self.streams.streams.n {
            let stream = self.streams.streams[k];
            let span = (turns - 1) * stream.stride;
            let from = stream.low + span.min(0);
            let width = stream.high - stream.low + span.abs();
            if width > 0x10000 && !self.cfg.flat {
                self.nope(Why::Shape, 0);
                return;
            }
            self.loop_value(stream.base, stream.index, stream.scale);
            if self.is_long() {
                self.b.long(from).op(op::ADD_64).tee(local::T64).get(local::T64).long(width - 1)
                    .op(op::ADD_64).op(op::OR_64).i64(32).op(op::SHR_U_64);
                self.past_space();
                self.b.op(op::OR).get(local::T64).op(op::WRAP).set(local::ADDR);
                self.stream_aligned(stream.align, from);
                if self.in_space() {
                    let whole = self.lazy(lazy::WHOLE);
                    self.b.get(local::T64).set(whole);
                }
            } else {
                self.b.i32(from as i32).op(op::ADD).set(local::ADDR);
                self.stream_aligned(stream.align, from);
            }
            let whole = self.is_long() || stream.store || stream.tested || self.cfg.check_reads
                || width > self.cfg.ram_size as i64;
            if self.cfg.flat && !whole {
                self.past_run(width, Held::Low);
                self.b.op(op::OR);
                continue;
            }
            if whole {
                if width - 1 > 8192 {
                    self.nope(Why::Shape, 0);
                    return;
                }
                self.stream_pages(width as i32, stream.store);
            }
            if !self.cfg.flat {
                self.stream_frame(k, width, if whole { Pages::Tested } else { Pages::Leave });
                self.b.op(op::OR);
            }
        }
        for k in 0..self.streams.ranges.n {
            let range = self.streams.ranges[k];
            let span = (turns - 1) * range.stride;
            self.loop_value(range.base, range.index, range.scale);
            let bits = if self.reaches_high() { self.cfg.space_bits } else { 32 };
            self.b.tee(local::T64).long(range.low + if range.ends { 0 } else { span.min(0) }).op(op::ADD_64).get(local::T64)
                .long(range.high + span.max(0)).op(op::ADD_64).op(op::OR_64).i64(bits as i32)
                .op(op::SHR_U_64).op(op::WRAP).op(op::OR);
        }
        self.b.op(op::EQZ);
    }

    /// Joins to the word on the stack the low bits by which a stream lies off the boundary its accesses
    /// are to lie on: its window begins at the address local, `from` past its registers.
    fn stream_aligned(&mut self, align: i32, from: i64) {
        if align < 0 {
            return;
        }
        let past = (align as i64 - from).rem_euclid(16) as i32;
        self.b.get(local::ADDR);
        if past != 0 {
            self.b.i32(past).op(op::ADD);
        }
        self.b.i32(15).op(op::AND).op(op::OR);
    }

    /// Pushes a register and another times a scale, as a loop's turn finds them.
    fn loop_value(&mut self, base: i32, index: i32, scale: i64) {
        let word = self.cfg.width.slot as u8;
        let ops = ops_of(word);
        if base >= 0 {
            let base = self.register(base as i8);
            self.b.get(base);
        } else {
            self.number(0, word);
        }
        if index >= 0 {
            let index = self.register(index as i8);
            self.b.get(index);
            self.number(scale as i32, word);
            self.b.op(if word == 8 { op::MUL_64 } else { op::MUL }).op(ops.add);
        }
    }

    fn stream_pages(&mut self, width: i32, store: bool) {
        let reaches = [0, (width - 1).min(4096), width - 1];
        for (k, reach) in reaches.into_iter().enumerate() {
            self.page_index(reach, Held::Whole);
            self.page_flags(LOAD_8U);
            if k > 0 {
                self.b.op(op::OR);
            }
        }
        if store {
            self.b.tee(local::PFLAGS).i32(WATCH).op(op::AND);
            self.b.unlikely().when(EMPTY);
            for reach in reaches {
                self.b.get(local::ADDR);
                if reach != 0 {
                    self.b.i32(reach).op(op::ADD);
                }
                self.widen_address();
                self.b.call(self.cfg.code_hit).drop();
            }
            self.b.end().get(local::PFLAGS);
        }
        self.b.i32(self.cfg.shut | if store { HAS_CODE } else { 0 }).op(op::AND).op(op::OR);
    }

    fn stream_frame(&mut self, k: usize, width: i64, pages: Pages) {
        if self.streams.streams[k].local < 0 {
            let made = self.new_local(self.cfg.delta_type());
            self.streams.streams[k].local = made as i32;
        }
        let first = self.streams.streams[k].local as u32;
        self.open_window(width, first, I32, pages);
        self.b.otherwise().i32(0);
        self.close_window(first);
    }

    /// Pushes whether a fixed frame, its entry in a local, may not be read as the code assumes.
    pub fn fixed_frame_miss(&mut self, entry: u32, pages: &[u32]) {
        self.b.get(entry);
        self.entry_low();
        self.b.i32(FRAME_CHECK).op(op::AND).unlikely().when(I32).get(entry);
        self.entry_low();
        self.b.i32(NOT_CLOSED).op(op::AND).i32(CLOSED).op(op::NE);
        for (k, &page) in pages.iter().enumerate() {
            self.b.i32(page as i32);
            self.page_flags(LOAD_8U);
            if k > 0 {
                self.b.op(op::OR);
            }
        }
        if !pages.is_empty() {
            self.b.i32(self.cfg.shut).op(op::AND).op(op::OR);
        }
        self.b.otherwise().i32(0).end();
    }

    /// A stack access of a `ret` or a `pop`, at the stack pointer.
    pub fn stack_access(&mut self, size: u8) {
        let esp = self.register(4);
        let low = self.selected().size() > 0 || self.loose;
        if !self.is_long() {
            self.b.get(esp).set(local::ADDR);
        } else if low {
            self.stack_low(0);
        } else {
            self.b.get(esp);
            self.keep_whole();
        }
        if self.loose {
            self.loose_access(false);
            return;
        }
        self.stack_next = true;
        self.check_held(size, false, match (self.is_long(), low) {
            (false, _) => Held::Low,
            (_, true) => Held::Whole,
            _ => Held::Window,
        });
    }

    /// Long mode's stack address left untested, so many bytes below the pointer: its low half, and
    /// in a space the whole of it where anything looks for it.
    pub fn stack_low(&mut self, below: u8) {
        let rsp = self.register(4);
        if self.in_space() && (self.stack_rebased || !self.loose) {
            self.b.get(rsp);
            if below != 0 {
                self.b.i64(below as i32).op(op::SUB_64);
            }
            let whole = self.lazy(lazy::WHOLE);
            self.b.set(whole);
        }
        self.b.get(rsp).op(op::WRAP);
        if below != 0 {
            self.b.i32(below as i32).op(op::SUB);
        }
        self.b.set(local::ADDR);
    }

    pub fn emit_stale_exit(&mut self, next: u64) {
        self.b.get(local::STALE);
        self.open_guard(name::ANY);
        self.exit_at(next, exit::STALE, 0);
        self.close();
    }
}

/// Whether a window of the streams asks a boundary of one (`Stream::align`).
pub fn aligns_any(plan: &LoopPlan) -> bool {
    plan.streams.items().iter().any(|stream| stream.align >= 0)
}

/// Whether a loop's streams store.
pub fn stores_any(plan: &LoopPlan) -> bool {
    plan.streams.items().iter().any(|stream| stream.store)
}

/// Whether a loop's instructions only read memory and count, none left to the host.
pub fn reads_alone(code: &[Ins]) -> bool {
    use crate::tables::*;
    code.iter().all(|one| !one.repeats() && !one.lock && !one.near && !one.ops.iter().any(|operand| operand.segmented())
        && (one.op != IMUL || one.n > 0) && matches!(one.op, MOV | MOVZX | MOVSX | ADD | SUB | ADC | SBB
        | AND | OR | XOR | CMP | TEST | INC | DEC | NEG | NOT | LEA | SHL | SHR | SAR | ROL | ROR | IMUL
        | JCC | LODS | SCAS | CMPS))
}
