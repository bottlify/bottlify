/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! memory - guest accesses as they are written (`emit/memory.js`): the page flags' test, a
//! store into code, a frame's delta, the windows' and the streams' tests.

use crate::body::{op, Access, EMPTY, F32, F64, I32, I64, LOAD, LOAD_16U, LOAD_8U, STORE, V128};
use crate::decode::{Ins, Operand, MEM, DF};
use crate::plan::{reads_only, LoopPlan, READS_ONLY};
use crate::region::{exit, lazy, local, name, Emitter, MemPlan, Pushed, RANGE};
use crate::Why;

/// The page flags: code there, a write watched for.
/// The bits that say a frame's bytes are not where its entry points: put out, or trimmed.
pub const AWAY: i32 = 8 | 16;
pub const STORE_FLAGS: i32 = 2 | 4;
const HAS_CODE: i32 = 2;
const WATCH: i32 = 4;
const WRITTEN: i32 = 64;
/// A frame entry's bits under its delta.
pub const FRAME_ENTRY_BITS: i32 = 0xffff;
const FRAME_CHECK: i32 = 1;
const FRAME_SEAM: i32 = 2;
const NOT_CLOSED: i32 = FRAME_CHECK | 4 | 8 | 16;
const CLOSED: i32 = FRAME_CHECK | 4;
/// The window's helper reads the frame table for a page off the run.
const BY_TABLE: i32 = 4096;
/// Below it no run begins, and an access this wide needs no more than the run's top.
const NULL_RANGE: i64 = 0x10000;
const WIDEST: i64 = 16;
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
        self.b.at(access, offset);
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
        self.b.at(access, offset);
    }

    /// A vector's load or store at the address on the stack, or a lane's: the vector is over the
    /// address for all but a whole load.
    pub fn vector_guest(&mut self, opcode: u32, align: u32, lane: Option<u8>) {
        if !self.cfg.flat {
            let above = lane.is_some() || opcode == crate::tables::simd::STORE;
            self.framed(above.then_some(V128), 0);
        }
        self.b.vector(opcode, align, self.cfg.ram_base, lane);
    }

    /// Adds the frame's delta to the address on the stack, under the value to store of the type
    /// `above`.
    pub fn framed(&mut self, above: Option<u8>, displacement: u32) {
        let (lifted, count) = if above.is_some() && self.armed >= 0 { self.b.lift() } else { ([0; 6], 0) };
        let top = above.filter(|_| count == 0).map(|kind| self.lazy(match kind {
            I64 => lazy::SCRATCH_I64,
            F32 => lazy::SCRATCH_F32,
            F64 => lazy::SCRATCH_F64,
            V128 => lazy::SCRATCH_V128,
            _ => lazy::SCRATCH,
        }));
        if let Some(top) = top {
            self.b.set(top);
        }
        self.add_delta(displacement);
        if let Some(top) = top {
            self.b.get(top);
        }
        self.b.raw(&lifted[..count]);
    }

    /// The same under the two values a compare-exchange takes.
    pub fn framed_twice(&mut self, wide: bool) {
        let (top, under) = if wide { (lazy::SCRATCH_I64, lazy::SECOND_I64) }
            else { (lazy::SCRATCH, lazy::SECOND) };
        let (top, under) = (self.lazy(top), self.lazy(under));
        self.b.set(top).set(under);
        self.add_delta(0);
        self.b.get(under).get(top);
    }

    /// Adds its frame's delta to the address on the stack.
    fn add_delta(&mut self, displacement: u32) {
        if self.armed >= 0 {
            self.b.get(self.armed as u32).op(op::ADD);
        } else {
            let address = self.lazy(lazy::ADDRESS);
            self.b.tee(address).get(address);
            if displacement != 0 {
                self.b.i32(displacement as i32).op(op::ADD);
            }
            self.frame_slot();
            self.load_mmu();
            self.b.i32(!FRAME_ENTRY_BITS).op(op::AND).op(op::ADD);
        }
    }

    /// Pushes the base of an address in the process's range, and answers its offset.
    pub fn fixed_place(&mut self, address: u32) -> u32 {
        if self.cfg.placed {
            self.b.ranged = true;
            self.b.get(RANGE);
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
        self.b.i32(16).op(op::SHR_U).i32(2).op(op::SHL);
    }

    fn page_index(&mut self, delta: i32) {
        self.b.get(local::ADDR);
        if delta != 0 {
            self.b.i32(delta).op(op::ADD);
        }
        self.b.i32(12).op(op::SHR_U);
    }

    /// Loads the frame table's entry whose place is on the stack.
    pub fn load_mmu(&mut self) {
        self.add_range();
        self.b.at(LOAD, self.cfg.mmu);
    }

    /// Adds where the process's range lies, for what lies in it.
    fn add_range(&mut self) {
        if self.cfg.placed {
            self.b.ranged = true;
            self.b.get(RANGE).op(op::ADD);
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
    fn fixed_address(operand: &Operand) -> i64 {
        if operand.base >= 0 || operand.index >= 0 || operand.segmented() || operand.short() { -1 } else { operand.value as i64 }
    }

    /// An operand's place by the stack pointer, where the plan answers for the access.
    fn stack_offset(&self, operand: &Operand) -> Option<u32> {
        let disp = operand.disp();
        (operand.on_stack() && !operand.segmented() && self.selected().size() > 0 && (0..0x10000).contains(&disp))
            .then_some(disp as u32)
    }

    /// Writes a memory operand's address and tests the access; nothing for any other operand.
    pub fn prepare(&mut self, operand: &Operand, options: Options) {
        if operand.kind != MEM {
            return;
        }
        self.stack_next = operand.on_stack() && !operand.segmented();
        self.fixed_next = Self::fixed_address(operand);
        self.shared = options.through && self.shares_base(operand);
        if self.shared && self.address_unasked(operand.size, options.store) {
            self.check_access(operand.size, options.store);
            return;
        }
        if !options.through || self.stack_offset(operand).is_none()
            || !self.address_unasked(operand.size, options.store) {
            self.emit_address(operand);
            self.b.set(local::ADDR);
        }
        self.check_access(operand.size, options.store);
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
            && (operand.base != 4 || operand.index >= 0
                || (0..NULL_RANGE).contains(&operand.disp()))
    }

    /// Pushes whether the address local's access is past the run, or below it.
    fn past_run(&mut self, width: i64) {
        let top = self.lazy(lazy::RUN_TOP);
        self.b.get(local::ADDR).i32(NULL_RANGE as i32).op(op::SUB).get(top);
        if width > WIDEST {
            self.b.i32((width - WIDEST) as i32).op(op::SUB);
        }
        self.b.op(op::GE_U);
    }

    /// Whether an access at an address of its own is looked at as the function is entered.
    fn reaches(&mut self, end: i64) -> bool {
        if !self.has_fixed || !self.cfg.flat || end > self.cfg.ram_size as i64 {
            return false;
        }
        self.fixed_reach = self.fixed_reach.max(end);
        true
    }

    /// A vector as the exit says it: flat code's with the region's mark.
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
        if self.stack_next {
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
        if self.cfg.width.bits == 64 {
            return self.nope(Why::LongMemory, self.current().eip);
        }
        let (stack, fixed) = (self.stack_next, self.fixed_next);
        self.stack_next = false;
        self.fixed_next = -1;
        self.armed = -1;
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
            if !self.cfg.flat {
                if self.armed < 0 {
                    self.take_frame_entry(size, Pages::Test);
                }
            } else if !(stack && self.loose)
                && !(fixed >= NULL_RANGE && self.reaches(fixed + size as i64)) {
                self.past_run(size as i64);
                self.open_access_guard(name::ANY, EMPTY);
                self.fault_here();
                self.close();
            }
            return;
        }
        let watch = if self.cfg.watch_writes { WATCH } else { 0 };
        let bits = self.cfg.shut | watch | if store { STORE_FLAGS } else { 0 };
        self.page_index(0);
        self.page_flags(if size > 1 { LOAD_16U } else { LOAD_8U });
        self.b.tee(local::PFLAGS).i32(if size > 1 { four(bits) } else { bits }).op(op::AND);
        self.open_access_guard(name::ANY, EMPTY);
        if size > 1 {
            self.page_index(0);
            self.page_flags_apart(LOAD_8U);
            self.page_index(size as i32 - 1);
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
            self.take_frame_entry(size, Pages::Tested);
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

    fn load_entry(&mut self) {
        self.b.get(local::ADDR);
        self.frame_slot();
        self.load_mmu();
    }

    fn take_frame_entry(&mut self, size: u8, pages: Pages) {
        let entry = self.lazy(lazy::FRAME_ENTRY);
        self.load_entry();
        self.b.tee(entry).i32(FRAME_CHECK | FRAME_SEAM).op(op::AND);
        self.open_access_guard(name::ANY, EMPTY);
        self.settle_entry(size as i64, entry, pages);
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
        self.armed = entry as i32;
    }

    /// Pushes whether the frame may not be read as one, and takes the seam's bit off its delta.
    /// A frame with a closed page is asked for its delta, where the region is made for one: the
    /// answer's low bit says no.
    fn settle_entry(&mut self, width: i64, entry: u32, pages: Pages) {
        self.b.get(entry).i32(FRAME_CHECK).op(op::AND);
        if pages == Pages::Leave || !self.cfg.closed {
            if width > 1 {
                self.crosses_frame(width);
                self.b.op(op::OR);
            }
            self.b.get(entry).i32(FRAME_SEAM).op(op::XOR).set(entry);
            return;
        }
        let last = width as i32 - 1;
        self.b.when(I32).get(local::ADDR).i32(if pages == Pages::Test { !last } else { last })
            .get(entry).call(self.cfg.frame_entry)
            .otherwise().get(entry).i32(FRAME_SEAM).op(op::XOR);
        if width > 1 {
            self.crosses_frame(width);
            self.b.op(op::OR);
        }
        self.b.end().tee(entry).i32(1).op(op::AND);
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
        self.load_entry();
        self.b.tee(first).i32(FRAME_CHECK | FRAME_SEAM).op(op::AND);
        self.open_access_guard(name::ANY, kind);
        self.settle_entry(width, first, pages);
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
            self.page_index(size as i32 - 1);
            self.page_flags_apart(LOAD_8U);
            self.b.op(op::OR);
        }
        self.b.i32(four(STORE_FLAGS)).op(op::AND);
        self.open_guard(name::ANY);
        self.note_code_store(size);
        self.close();
    }

    fn note_code_store(&mut self, size: u8) {
        self.b.get(local::ADDR).call(self.cfg.code_hit);
        // To the granule: its first byte, its last, and one in every granule between.
        let last = size as i32 - 1;
        for at in (GRANULE..last).step_by(GRANULE as usize).chain((size > 1).then_some(last)) {
            self.b.get(local::ADDR).i32(at).op(op::ADD).call(self.cfg.code_hit).op(op::OR);
        }
        self.open_guard(name::ANY);
        self.b.i32(1).set(local::STALE);
        self.higher(0, self.cfg.stale);
        self.higher(size as i32, self.cfg.stale + 4);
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
                shared |= count > 1 || row.span != 0;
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
            let own = row.start() as u32 as i64;
            if self.cfg.flat && reads && row.form & 1023 == 0 && own >= NULL_RANGE
                && self.reaches(own + row.width as i64) {
                continue;
            }
            self.window_address(&row);
            if self.cfg.flat {
                if reads {
                    self.past_run(row.width as i64);
                } else {
                    self.window_pages(which, &row);
                }
                self.leave_window_if(at, shared);
                if !reads {
                    self.close();
                    self.close();
                }
                continue;
            }
            let origin = plan.row(row.origin);
            let mut delta = origin.local;
            if delta == 0 {
                delta = self.new_local(I32) as i32;
                self.plans[which].row_mut(row.origin).local = delta;
            }
            let window = if previous == delta { self.lazy(lazy::RUN_DELTA) } else { delta as u32 };
            let pages = if reads { Pages::Test } else { Pages::Tested };
            self.open_window(row.width as i64, window, EMPTY, pages);
            self.leave_window_if(at, shared);
            self.close();
            if window != delta as u32 {
                self.b.get(window).get(delta as u32).op(op::NE);
                self.leave_window_if(at, shared);
            }
            previous = delta;
            if !reads {
                self.window_pages(which, &row);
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

    /// Opens the test of the pages of a window something stores through, down to its helper's
    /// answer.
    fn window_pages(&mut self, which: usize, row: &crate::plan::Row) {
        let bits = self.cfg.shut | if row.span != 0 { STORE_FLAGS } else { 0 };
        let width = row.width;
        self.page_index(0);
        self.page_flags(LOAD_16U);
        self.b.tee(local::PFLAGS).i32(four(bits)).op(op::AND);
        self.open_access_guard(name::ANY, EMPTY);
        self.b.get(local::PFLAGS).i32(bits).op(op::AND);
        self.b.get(local::ADDR).i32(20).op(op::SHL).i32((0x1000 - width) << 20).op(op::GT_U)
            .op(op::OR);
        self.open_guard(name::ANY);
        self.b.get(local::ADDR)
            .i32(width - 1 | if self.cfg.by_table { BY_TABLE } else { 0 });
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
                self.b.get(local::ADDR).i32(from).op(op::ADD).get(local::ADDR).i32(i).op(op::ADD)
                    .call(self.cfg.span_hit).op(op::OR);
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
            if stream.base >= 0 {
                let base = self.register(stream.base as i8);
                self.b.get(base);
            } else {
                self.b.i32(0);
            }
            if stream.index >= 0 {
                let index = self.register(stream.index as i8);
                self.b.get(index).i32(stream.scale as i32).op(op::MUL).op(op::ADD);
            }
            self.b.i32(from as i32).op(op::ADD).set(local::ADDR);
            let whole = stream.store || stream.tested || self.cfg.check_reads
                || width > self.cfg.ram_size as i64;
            if self.cfg.flat && !whole {
                self.past_run(width);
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
        self.b.op(op::EQZ);
    }

    fn stream_pages(&mut self, width: i32, store: bool) {
        let reaches = [0, (width - 1).min(4096), width - 1];
        for (k, reach) in reaches.into_iter().enumerate() {
            self.page_index(reach);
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
                self.b.call(self.cfg.code_hit).drop();
            }
            self.b.end().get(local::PFLAGS);
        }
        self.b.i32(self.cfg.shut | if store { HAS_CODE } else { 0 }).op(op::AND).op(op::OR);
    }

    fn stream_frame(&mut self, k: usize, width: i64, pages: Pages) {
        if self.streams.streams[k].local < 0 {
            let made = self.new_local(I32);
            self.streams.streams[k].local = made as i32;
        }
        let first = self.streams.streams[k].local as u32;
        self.open_window(width, first, I32, pages);
        self.b.otherwise().i32(0);
        self.close();
    }

    /// Pushes whether a fixed frame, its entry in a local, may not be read as the code assumes.
    pub fn fixed_frame_miss(&mut self, entry: u32, pages: &[u32]) {
        self.b.get(entry).i32(FRAME_CHECK).op(op::AND).unlikely().when(I32);
        self.b.get(entry).i32(NOT_CLOSED).op(op::AND).i32(CLOSED).op(op::NE);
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
        self.b.get(esp).set(local::ADDR);
        if self.loose {
            self.loose_access(false);
            return;
        }
        self.stack_next = true;
        self.check_access(size, false);
    }

    pub fn emit_stale_exit(&mut self, next: u64) {
        self.b.get(local::STALE);
        self.open_guard(name::ANY);
        self.exit_at(next, exit::STALE, 0);
        self.close();
    }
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
