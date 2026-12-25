/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! memory - guest accesses as they are written (`emit/memory.js`): the page flags' test, a
//! store into code, a frame's delta, the windows' and the streams' tests.

use crate::body::{op, Access, EMPTY, I32, LOAD, LOAD_16U, LOAD_8U, STORE};
use crate::decode::{Ins, Operand, MEM};
use crate::module::{CODE_HIT, SPAN_HIT, WINDOW_HIT};
use crate::plan::{reads_only, LoopPlan, READS_ONLY};
use crate::region::{exit, lazy, local, name, Emitter, MemPlan, Pushed, PAGE_FLAGS, STALE_END,
    STALE_LOW};
use crate::Why;

/// The page flags: no access, code there, a write watched for.
const SHUT: i32 = 1;
const STORE_FLAGS: i32 = 2 | 4;
const HAS_CODE: i32 = 2;
const WATCH: i32 = 4;
/// A frame entry's bits under its delta.
const FRAME_ENTRY_BITS: i32 = 0xffff;
const FRAME_CHECK: i32 = 1;
const FRAME_SEAM: i32 = 2;
const NOT_CLOSED: i32 = FRAME_CHECK | 4 | 8 | 16;
const CLOSED: i32 = FRAME_CHECK | 4;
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
pub const STORE_ONLY: Options = Options { store: true, through: true };

impl Emitter<'_> {
    pub fn load_guest(&mut self, access: Access, offset: u32) {
        self.framed(false, offset - self.ram_base);
        self.b.at(access, offset);
    }

    pub fn store_guest(&mut self, access: Access, offset: u32) {
        self.framed(true, offset - self.ram_base);
        self.b.at(access, offset);
    }

    /// Adds the frame's delta to the address on the stack, under the value to store (`above`).
    fn framed(&mut self, above: bool, displacement: u32) {
        let (lifted, count) = if above && self.armed >= 0 { self.b.lift() } else { ([0; 6], 0) };
        let top = if above && count == 0 { Some(self.lazy(lazy::SCRATCH)) } else { None };
        if let Some(top) = top {
            self.b.set(top);
        }
        if self.armed >= 0 {
            self.b.get(self.armed as u32).op(op::ADD);
        } else {
            let address = self.lazy(lazy::ADDRESS);
            self.b.tee(address).get(address);
            if displacement != 0 {
                self.b.i32(displacement as i32).op(op::ADD);
            }
            self.frame_slot();
            self.b.at(LOAD, self.mmu).i32(!FRAME_ENTRY_BITS).op(op::AND).op(op::ADD);
        }
        if let Some(top) = top {
            self.b.get(top);
        }
        self.b.raw(&lifted[..count]);
    }

    /// The address on the stack as its frame's place in the table.
    fn frame_slot(&mut self) {
        self.b.i32(16).op(op::SHR_U).i32(2).op(op::SHL);
    }

    fn page_index(&mut self, delta: i32) {
        self.b.get(local::ADDR);
        if delta != 0 {
            self.b.i32(delta).op(op::ADD);
        }
        self.b.i32(12).op(op::SHR_U);
    }

    fn page_flags(&mut self, access: Access) {
        self.b.at(access, self.tables + PAGE_FLAGS);
    }

    fn wraps_read(&self, store: bool) -> bool {
        !store && reads_only(&self.current())
    }

    /// The address an operand has whatever the registers hold, or -1.
    fn fixed_address(operand: &Operand) -> i64 {
        if operand.base >= 0 || operand.index >= 0 { -1 } else { operand.value as i64 }
    }

    /// An operand's place by the stack pointer, where the plan answers for the access.
    fn stack_offset(&self, operand: &Operand) -> Option<u32> {
        let disp = operand.disp();
        (operand.on_stack() && self.selected().size() > 0 && (0..0x10000).contains(&disp))
            .then_some(disp as u32)
    }

    /// Writes a memory operand's address and tests the access; nothing for any other operand.
    pub fn prepare(&mut self, operand: &Operand, options: Options) {
        if operand.kind != MEM {
            return;
        }
        self.stack_next = operand.on_stack();
        self.fixed_next = Self::fixed_address(operand);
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
            return self.ram_base + disp;
        }
        self.b.get(local::ADDR);
        self.ram_base
    }

    fn address_unasked(&self, size: u8, store: bool) -> bool {
        let selected = self.selected();
        if selected.size() == 0 {
            return false;
        }
        let tested = store || !selected.loose();
        (self.plan_delta() >= 0 || self.arms_known(size)) && (tested || self.wraps_read(store))
    }

    fn arms_known(&self, size: u8) -> bool {
        if self.stack_next {
            !self.stack_rebased
        } else {
            self.fixed_next >= 0 && self.fixed_next & 0xffff <= 0x10000 - size as i64
        }
    }

    /// The local the plan holds the selected access's delta in, or -1.
    fn plan_delta(&self) -> i32 {
        let selected = self.selected();
        match self.mem_plan {
            MemPlan::None => -1,
            MemPlan::Window(which) => {
                let held = if selected.delta() { self.plans[which].row(selected.group()).local }
                    else { 0 };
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
        self.armed = self.plan_delta();
        store || !selected.loose()
    }

    /// Tests the access at the address local: its page's flags, its frame.
    pub fn check_access(&mut self, size: u8, store: bool) {
        let (stack, fixed) = (self.stack_next, self.fixed_next);
        self.stack_next = false;
        self.fixed_next = -1;
        self.armed = -1;
        let planned = self.planned(store);
        if self.armed < 0 {
            if stack {
                if !self.stack_rebased {
                    self.uses_stack_delta = true;
                    self.armed = self.stack_delta() as i32;
                }
            } else if fixed >= 0 && fixed & 0xffff <= 0x10000 - size as i64 {
                self.armed = self.fixed_frame_delta(fixed as u32, size);
            }
        }
        if planned {
            return;
        }
        if self.wraps_read(store) {
            if self.armed < 0 {
                self.take_frame_entry(size);
            }
            return;
        }
        let bits = SHUT | if store { STORE_FLAGS } else { 0 };
        self.page_index(0);
        self.page_flags(if size > 1 { LOAD_16U } else { LOAD_8U });
        self.b.tee(local::PFLAGS).i32(if size > 1 { four(bits) } else { bits }).op(op::AND);
        self.open_access_guard(name::ANY, EMPTY);
        if size > 1 {
            self.page_index(0);
            self.page_flags(LOAD_8U);
            self.page_index(size as i32 - 1);
            self.page_flags(LOAD_8U);
            self.b.op(op::OR).set(local::PFLAGS);
        }
        self.b.get(local::PFLAGS).i32(SHUT).op(op::AND);
        self.open_guard(name::ANY);
        self.block_retired -= 1;
        self.exit_at(self.current().eip as u64, exit::FAULT, 13);
        self.block_retired += 1;
        self.close();
        if store {
            self.b.get(local::PFLAGS).i32(STORE_FLAGS).op(op::AND);
            self.open_guard(name::ANY);
            self.note_code_store(size);
            self.close();
            self.noted = self.current as i32;
        }
        self.close();
        if self.armed < 0 {
            self.take_frame_entry(size);
        }
    }

    fn load_entry(&mut self) {
        self.b.get(local::ADDR);
        self.frame_slot();
        self.b.at(LOAD, self.mmu);
    }

    fn take_frame_entry(&mut self, size: u8) {
        let entry = self.lazy(lazy::FRAME_ENTRY);
        self.load_entry();
        self.b.tee(entry).i32(FRAME_CHECK | FRAME_SEAM).op(op::AND);
        self.open_access_guard(name::ANY, EMPTY);
        self.settle_entry(size as i64, entry);
        self.open_guard(name::ANY);
        let eip = self.current().eip;
        self.block_retired -= 1;
        self.charge();
        self.b.i32(eip as i32).set(local::EIP);
        let live = self.flags_live_at(eip as u64);
        self.exit_with_kind(exit::FAULT, 0, live, Pushed::Held);
        self.block_retired += 1;
        self.close();
        self.close();
        self.armed = entry as i32;
    }

    /// Pushes whether the frame may not be read as one, and takes the seam's bit off its delta.
    fn settle_entry(&mut self, width: i64, entry: u32) {
        self.b.get(entry).i32(FRAME_CHECK).op(op::AND);
        if width > 1 {
            self.b.get(local::ADDR).i32(16).op(op::SHL)
                .i32(((0x10000 - width) << 16) as i32).op(op::GT_U).op(op::OR);
        }
        self.b.get(entry).i32(FRAME_SEAM).op(op::XOR).set(entry);
    }

    fn open_window(&mut self, width: i64, first: u32, kind: u8) {
        self.load_entry();
        self.b.tee(first).i32(FRAME_CHECK | FRAME_SEAM).op(op::AND);
        self.open_access_guard(name::ANY, kind);
        self.settle_entry(width, first);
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
        self.b.get(local::PFLAGS).i32(four(STORE_FLAGS)).op(op::AND);
        self.open_guard(name::ANY);
        self.note_code_store(size);
        self.close();
    }

    fn note_code_store(&mut self, size: u8) {
        self.b.get(local::ADDR).call(CODE_HIT);
        if size > 1 {
            self.b.get(local::ADDR).i32(size as i32 - 1).op(op::ADD).call(CODE_HIT).op(op::OR);
        }
        self.open_guard(name::ANY);
        self.b.i32(1).set(local::STALE);
        self.higher(0, self.tables + STALE_LOW);
        self.higher(size as i32, self.tables + STALE_END);
        self.close();
        self.stale_check = true;
    }

    /// Keeps the higher of a word of the tables and the store's end, or its start's complement.
    fn higher(&mut self, size: i32, offset: u32) {
        let b = &mut self.b;
        let bound = if size == 0 { (-1, op::XOR) } else { (size, op::ADD) };
        b.i32(0);
        b.get(local::ADDR).i32(bound.0).op(bound.1);
        b.i32(0).at(LOAD, offset);
        b.get(local::ADDR).i32(bound.0).op(bound.1);
        b.i32(0).at(LOAD, offset).op(op::GT_U);
        b.op(op::SELECT).at(STORE, offset);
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
        let shared = plan.row(first).next != 0 || plan.row(first).span != 0;
        if shared {
            self.open(name::WINDOWS_CLEAN, EMPTY);
            self.open(name::WINDOW_HELD, EMPTY);
        }
        let mut previous = -1;
        let mut id = first;
        while id != 0 {
            let row = *plan.row(id);
            let next = row.next;
            self.window_address(&row);
            let origin = plan.row(row.origin);
            let mut delta = origin.local;
            if delta == 0 {
                delta = self.new_local(I32) as i32;
                self.plans[which].row_mut(row.origin).local = delta;
            }
            let window = if previous == delta { self.lazy(lazy::RUN_DELTA) } else { delta as u32 };
            self.open_window(row.width as i64, window, EMPTY);
            self.leave_window_if(at, shared);
            self.close();
            if window != delta as u32 {
                self.b.get(window).get(delta as u32).op(op::NE);
                self.leave_window_if(at, shared);
            }
            previous = delta;
            if row.form & READS_ONLY == 0 {
                self.window_pages(which, &row);
                self.leave_window_if(at, shared);
                self.close();
                self.close();
            }
            id = next;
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
        let start = (row.low - row.moved[0] - row.moved[1] * scale as i64) as i32;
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
        let bits = SHUT | if row.span != 0 { STORE_FLAGS } else { 0 };
        let width = row.width;
        self.page_index(0);
        self.page_flags(LOAD_16U);
        self.b.tee(local::PFLAGS).i32(four(bits)).op(op::AND);
        self.open_access_guard(name::ANY, EMPTY);
        self.b.get(local::PFLAGS).i32(bits).op(op::AND);
        self.b.get(local::ADDR).i32(20).op(op::SHL).i32((0x1000 - width) << 20).op(op::GT_U)
            .op(op::OR);
        self.open_guard(name::ANY);
        self.b.get(local::ADDR).i32(width - 1);
        if row.span == 0 {
            self.b.i32(1).i32(0).call(WINDOW_HIT);
            return;
        }
        let plan = self.plans[which];
        let span = plan.span(row.span.abs());
        if row.span > 0 && span.next == 0 {
            self.b.i32((span.low - row.low) as i32).i32((span.high - row.low - 1) as i32)
                .call(WINDOW_HIT);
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
                self.b.i32(from).i32(i).call(WINDOW_HIT);
                first = false;
            } else {
                self.b.get(local::ADDR).i32(from).op(op::ADD).get(local::ADDR).i32(i).op(op::ADD)
                    .call(SPAN_HIT).op(op::OR);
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
        if let Some(at) = at {
            self.exit_at(at, exit::UNTRANSLATED, HELD);
            return;
        }
        self.block_retired -= 1;
        self.exit_at(self.current().eip as u64, exit::UNTRANSLATED, HELD);
        self.block_retired += 1;
    }

    /// Pushes whether every byte a loop's streams reach in so many turns may be read and stored
    /// to as they are.
    pub fn emit_stream_window(&mut self, turns: i64) {
        self.b.i32(0);
        for k in 0..self.streams.streams.n {
            let stream = self.streams.streams[k];
            let span = (turns - 1) * stream.stride;
            let from = stream.low + span.min(0);
            let width = stream.high - stream.low + span.abs();
            if width > 0x10000 {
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
            if stream.store || stream.tested || width > self.ram_size as i64 {
                if width - 1 > 8192 {
                    self.nope(Why::Shape, 0);
                    return;
                }
                self.stream_pages(width as i32, stream.store);
            }
            self.stream_frame(k, width);
            self.b.op(op::OR);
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
                self.b.call(CODE_HIT).drop();
            }
            self.b.end().get(local::PFLAGS);
        }
        self.b.i32(SHUT | if store { HAS_CODE } else { 0 }).op(op::AND).op(op::OR);
    }

    fn stream_frame(&mut self, k: usize, width: i64) {
        if self.streams.streams[k].local < 0 {
            let made = self.new_local(I32);
            self.streams.streams[k].local = made as i32;
        }
        let first = self.streams.streams[k].local as u32;
        self.open_window(width, first, I32);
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
            self.b.i32(SHUT).op(op::AND).op(op::OR);
        }
        self.b.otherwise().i32(0).end();
    }

    /// A stack access of a `ret` or a `pop`, at the stack pointer.
    pub fn stack_access(&mut self, size: u8) {
        let esp = self.register(4);
        self.b.get(esp).set(local::ADDR);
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
    code.iter().all(|one| !one.rep && matches!(one.op, MOV | MOVZX | MOVSX | ADD | SUB | ADC | SBB
        | AND | OR | XOR | CMP | TEST | INC | DEC | NEG | NOT | LEA | SHL | SHR | SAR | IMUL | JCC))
}
