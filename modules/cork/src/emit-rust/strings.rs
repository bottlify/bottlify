/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! strings - the string instructions (`emit/integer.js`): one element at a time, a repeated one
//! a page at once, a short one in place; and a loop that copies by them, run whole ahead of
//! itself (`emit/copy-loop.js`).

use crate::body::{op, Access, EMPTY, I32, LOAD_8U};
use crate::decode::{Ins, Operand, DF, IMM, MEM, NONE, REG};
use crate::flags;
use crate::integer::{held, load_of, ops_of, store_of};
use crate::memory::{Held, AWAY, STORE_FLAGS};
use crate::plan::registers_changed;
use crate::region::{call_stack, exit, local, name, Emitter};
use crate::shape::{Block, Kind};
use crate::tables::{simd as v, *};
use crate::width::LONG_WIDE;

const ECX: i8 = 1;
const ESI: i8 = 6;
const EDI: i8 = 7;
const PAGE: i32 = 4096;
/// The most bytes a `rep` of a count the block set is copied or filled in place.
const SHORT_BYTES: u32 = 256;
/// A unit of the budget for 16 bytes moved at once.
const WORK_SHIFT: i32 = 4;
/// The elements taken one by one between two charges of them.
const WORK_ELEMENTS: i32 = 1024;
/// The longest run of a copy loop done at once, on two pages a side at most.
const RUN_LIMIT: i32 = 4096;

/// The locals the strings of a function ask for, or -1.
#[derive(Clone, Copy)]
pub struct StringLocals {
    /// The delta of the frame taken for a pointer, by the pointer's local.
    deltas: [(u32, u32); 6],
    pointers: usize,
    to: i32,
    from: i32,
    away: i32,
    at: i32,
    end: i32,
}

impl StringLocals {
    pub const NONE: StringLocals =
        StringLocals { deltas: [(0, 0); 6], pointers: 0, to: -1, from: -1, away: -1, at: -1, end: -1 };
}

/// The pointers a string instruction moves, and whether it stores through each.
pub fn pointers(op: u16) -> &'static [(i8, bool)] {
    match op {
        MOVS => &[(ESI, false), (EDI, true)],
        CMPS => &[(ESI, false), (EDI, false)],
        LODS => &[(ESI, false)],
        STOS => &[(EDI, true)],
        SCAS => &[(EDI, false)],
        _ => &[],
    }
}

/// Whether ecx says if the instruction writes the flags.
pub fn repeats_compare(one: &Ins) -> bool {
    matches!(one.op, CMPS | SCAS) && one.repeats()
}

/// A block that is the whole of a copy loop: `movs`, a compare of a pointer with a register the
/// loop does not write, and a `jne` back.
struct CopyLoop {
    pointer: i8,
    end: i8,
}

fn copy_loop(code: &[Ins]) -> Option<CopyLoop> {
    const NOT_EQUAL: u8 = 5;
    let [copy, compare, branch] = code else { return None };
    let (a, c) = (&compare.ops[0], &compare.ops[1]);
    if copy.op != MOVS || copy.repeats() || copy.segment.is_some() || compare.op != CMP
        || branch.op != JCC || branch.cc != NOT_EQUAL || !a.is_reg(4) || !c.is_reg(4) {
        return None;
    }
    let moved = |r: i8| r == EDI || r == ESI;
    let (pointer, end) = if moved(a.reg) { (a.reg, c.reg) } else { (c.reg, a.reg) };
    (moved(pointer) && !moved(end) && end != 4).then_some(CopyLoop { pointer, end })
}

/// A block that is the whole of a byte copy by an index, as a compiler makes a memcpy's in long
/// mode: a `movzx`, a byte's store, maybe the index kept, a step of one, a compare and a `jne` back.
struct IndexedCopy {
    index: i8,
    step: i32,
    value: i8,
    /// The register the index is kept in before the step, or -1.
    copy: i8,
    /// Which of the two the compare reads, and what it reads it against.
    compared: i8,
    end: i8,
}

fn indexed_copy(code: &[Ins]) -> Option<IndexedCopy> {
    const NOT_EQUAL: u8 = 5;
    let (load, store, kept, step, compare, branch) = match code {
        [load, store, step, compare, branch] => (load, store, None, step, compare, branch),
        [load, store, kept, step, compare, branch] =>
            (load, store, Some(kept), step, compare, branch),
        _ => return None,
    };
    let whole = |operand: &Operand| if operand.is_reg(8) { operand.reg } else { -1 };
    let indexed = |operand: &Operand| operand.kind == MEM && operand.size == 1
        && operand.scale == 1 && operand.base >= 0 && operand.index >= 0 && !operand.rip()
        && operand.long();
    let (from, to) = (&load.ops[1], &store.ops[0]);
    if code.iter().any(|one| one.lock || one.repeats() || one.near || one.segment.is_some())
        || branch.op != JCC || branch.cc != NOT_EQUAL || load.op != MOVZX || store.op != MOV
        || !indexed(from) || !indexed(to) {
        return None;
    }
    let (value, index) = (load.ops[0].reg, from.index);
    let byte = &store.ops[1];
    if !load.ops[0].is_reg(4) && !load.ops[0].is_reg(8) || !byte.is_reg(1) || byte.high
        || byte.reg != value || to.index != index || value == index {
        return None;
    }
    let copy = kept.map_or(-1, |one| whole(&one.ops[0]));
    if kept.is_some_and(|one| one.op != MOV || copy < 0 || copy == index
        || whole(&one.ops[1]) != index) {
        return None;
    }
    let by = &step.ops[1];
    let (x, y) = (whole(&compare.ops[0]), whole(&compare.ops[1]));
    if !matches!(step.op, ADD | SUB) || whole(&step.ops[0]) != index || by.kind != IMM
        || by.value != 1 || compare.op != CMP || x < 0 || y < 0 {
        return None;
    }
    let counts = |r: i8| r == index || r == copy;
    let written = |r: i8| counts(r) || r == value;
    let (compared, end) = if counts(x) { (x, y) } else { (y, x) };
    if !counts(compared) || written(end) || written(from.base) || written(to.base) {
        return None;
    }
    Some(IndexedCopy { index, step: if step.op == ADD { 1 } else { -1 }, value, copy, compared, end })
}

impl Emitter<'_> {
    fn string_local(&mut self, kind: u8, of: impl Fn(&mut StringLocals) -> &mut i32) -> u32 {
        if *of(&mut self.strings) < 0 {
            let made = self.new_local(kind) as i32;
            *of(&mut self.strings) = made;
        }
        *of(&mut self.strings) as u32
    }

    // --- The frames of the runs.

    /// The delta of the frame taken for the pointer in a local.
    fn pointer_delta(&mut self, pointer: u32) -> u32 {
        let count = self.strings.pointers;
        if let Some(held) = self.strings.deltas[..count].iter().find(|held| held.0 == pointer) {
            return held.1;
        }
        let made = self.new_local(self.cfg.delta_type());
        self.strings.deltas[count] = (pointer, made);
        self.strings.pointers += 1;
        made
    }

    /// Takes the frame a pointer lies in, and pushes whether it is away.
    pub fn take_frame(&mut self, pointer: u32) {
        if self.cfg.flat {
            self.b.i32(0);
            return;
        }
        let entry = self.pointer_delta(pointer);
        self.b.get(pointer);
        self.frame_slot();
        self.load_mmu();
        self.b.tee(entry);
        self.entry_low();
        self.b.i32(AWAY).op(op::AND).get(entry);
        self.mask_entry();
        self.b.set(entry);
    }

    /// The same for the bytes from it on: whether a frame they reach is away or lies elsewhere.
    pub fn take_frames(&mut self, pointer: u32, bytes: u32) {
        self.take_frame(pointer);
        if self.cfg.flat {
            return;
        }
        let away = self.string_local(I32, |locals| &mut locals.away);
        let at = self.string_local(I32, |locals| &mut locals.at);
        let last = self.string_local(I32, |locals| &mut locals.end);
        self.b.set(away).get(pointer).i32(16).op(op::SHR_U).set(at);
        self.b.get(pointer).get(bytes).op(op::ADD).i32(1).op(op::SUB).i32(16).op(op::SHR_U).set(last);
        self.b.block(EMPTY).loops();
        self.b.get(at).get(last).op(op::GE_U).br_if(1);
        self.b.get(at).i32(1).op(op::ADD).tee(at);
        self.entry_place();
        self.load_mmu();
        let entry = self.pointer_delta(pointer);
        self.b.get(entry);
        if self.cfg.memory64 {
            self.b.op(op::XOR_64).i64(!0xffff | AWAY).op(op::AND_64).i64(0).op(op::NE_64);
        } else {
            self.b.op(op::XOR).i32(!0xffff | AWAY).op(op::AND);
        }
        self.b.get(away).op(op::OR).tee(away).op(op::EQZ).br_if(0);
        self.b.end().end().get(away);
    }

    pub fn arm_pointer(&mut self, pointer: u32) {
        if !self.cfg.flat {
            self.armed = self.pointer_delta(pointer) as i32;
        }
    }

    /// The address on the stack, in a pointer's frame, made its place in the memory.
    pub fn placed_in(&mut self, pointer: u32) {
        self.arm_pointer(pointer);
        self.placed_address();
        self.armed = -1;
    }

    /// Pushes how far the place of one pointer lies past that of another.
    fn lead_of(&mut self, to: u32, from: u32) {
        for pointer in [to, from] {
            self.b.get(pointer);
            if !self.cfg.flat {
                self.placed_in(pointer);
            }
        }
        if self.cfg.memory64 {
            self.b.op(op::SUB_64).op(op::WRAP);
        } else {
            self.b.op(op::SUB);
        }
    }

    // --- The instructions.

    /// The local that holds what a turn adds to the pointers: at 64 bits a quadword.
    fn step_local(&self) -> u32 {
        if self.is_long() { LONG_WIDE + 2 } else { local::T2 }
    }

    pub fn string(&mut self, one: &Ins) {
        let size = one.size as i32;
        let long = self.is_long();
        let word = if long { 8 } else { 4 };
        let (ops, step) = (ops_of(word), self.step_local());
        let ecx = self.register(ECX);
        self.number(-size, word);
        self.number(size, word);
        self.b.get(local::FLAGS).i32(DF as i32).op(op::AND).i32(0).op(op::NE).op(op::SELECT)
            .set(step);
        let compare = matches!(one.op, CMPS | SCAS);
        let scans = !long && compare && !one.ops[0].fs();
        if one.repeats() {
            self.open(name::STRING_DONE, EMPTY);
            let moves = !compare && one.op != LODS;
            let bulky = moves && !long && !one.ops[1].fs();
            if bulky {
                self.short_string(one);
            }
            self.open_loop(name::STRING_AGAIN);
            self.b.get(ecx).op(ops.eqz);
            self.branch_if(name::STRING_DONE);
            self.open(name::STRING_RAN, EMPTY);
            if bulky {
                self.bulk_string(one);
            }
            if moves && long {
                self.bulk_whole(one);
            }
            if scans {
                self.bulk_scan(one);
            }
        }
        if compare {
            self.pending = None;
        }
        let accumulator = Operand { kind: REG, size: one.size, reg: 0, ..NONE };
        match one.op {
            MOVS => {
                self.load_element(one, ESI);
                self.b.set(held(one.size));
                self.begin_element(one, EDI);
                self.b.get(held(one.size));
                self.store_guest(store_of(one.size), self.cfg.ram_base);
            }
            STOS => {
                self.begin_element(one, EDI);
                self.read_op(&accumulator);
                self.store_guest(store_of(one.size), self.cfg.ram_base);
            }
            LODS => {
                self.load_element(one, ESI);
                self.write_reg(&accumulator, true);
            }
            CMPS => {
                self.load_element(one, ESI);
                self.b.set(held(one.size));
                self.load_element(one, EDI);
                self.set_operand(local::OP2, one.size);
                self.b.get(held(one.size));
                if long {
                    self.set_operand(local::OP1, one.size);
                    self.get_operand(local::OP1, one.size);
                } else {
                    self.b.tee(local::OP1);
                }
                self.compare_elements(one);
            }
            _ => {
                self.read_op(&accumulator);
                self.set_operand(local::OP1, one.size);
                self.load_element(one, EDI);
                self.set_operand(local::OP2, one.size);
                self.get_operand(local::OP1, one.size);
                self.compare_elements(one);
            }
        }
        for &(pointer, _) in pointers(one.op) {
            let r = self.register(pointer);
            self.b.get(r).get(step).op(ops.add).set(r);
        }
        if !one.repeats() {
            return;
        }
        self.b.get(ecx);
        self.number(1, word);
        self.b.op(ops.sub).set(ecx);
        if compare {
            // `repe` stops on a difference, `repne` on an equal pair.
            self.b.get(local::RES).op(ops.eqz);
            if one.rep {
                self.b.op(op::EQZ);
            }
            self.branch_if(name::STRING_DONE);
        }
        self.b.get(ecx);
        if long {
            self.b.op(op::WRAP);
        }
        self.b.i32(WORK_ELEMENTS - 1).op(op::AND);
        if scans {
            self.b.i32(0).op(op::NE).get(local::BUDGET).i32(0).op(op::GT_S).op(op::AND);
        }
        self.branch_if(name::STRING_AGAIN);
        self.b.i32(WORK_ELEMENTS).set(local::T1);
        self.close();
        self.go_on_charged();
        self.close();
        self.close();
        self.pending = None;
    }

    /// Pushes the element a pointer is at, its access tested by itself.
    fn load_element(&mut self, one: &Ins, pointer: i8) {
        let r = self.register(pointer);
        self.b.get(r);
        if self.is_long() {
            self.keep_whole();
            self.check_held(one.size, false, Held::Window);
            self.b.get(local::ADDR);
            self.load_guest(load_of(one.size), self.cfg.ram_base);
            return;
        }
        if pointer == ESI && one.operands().iter().any(|operand| operand.fs()) {
            self.at_state(self.cfg.at().fs_base).op(op::ADD);
        }
        self.b.set(local::ADDR);
        self.check_access(one.size, false);
        self.b.get(local::ADDR);
        self.load_guest(load_of(one.size), self.cfg.ram_base);
    }

    /// Readies a store of one, its value still to be pushed.
    fn begin_element(&mut self, one: &Ins, pointer: i8) {
        let r = self.register(pointer);
        self.b.get(r);
        if self.is_long() {
            self.keep_whole();
            self.check_held(one.size, true, Held::Window);
        } else {
            self.b.set(local::ADDR);
            self.check_access(one.size, true);
        }
        self.note_store(one.size);
        self.b.get(local::ADDR);
    }

    /// The flags of the element whose first value is on the stack less the second.
    fn compare_elements(&mut self, one: &Ins) {
        self.get_operand(local::OP2, one.size);
        self.b.op(ops_of(one.size).sub);
        self.mask(one.size);
        self.record(flags::SUB, one.size);
        self.b.drop();
    }

    /// Past a run: done, or the units in T1 charged and the turn ended where the budget is
    /// spent, the instruction going on in the next.
    fn go_on_charged(&mut self) {
        let ecx = self.register(ECX);
        self.b.get(ecx).op(ops_of(self.cfg.width.slot as u8).eqz);
        self.branch_if(name::STRING_DONE);
        self.charge_work(local::T1);
        self.b.get(local::BUDGET).i32(0).op(op::LE_S);
        self.open_guard(name::ANY);
        self.exit_before(exit::BUDGET, 0);
        self.close();
        self.branch(name::STRING_AGAIN);
    }

    /// Takes work done within an instruction off the budget, counted apart from instructions.
    fn charge_work(&mut self, units: u32) {
        let origin = self.cfg.state + self.cfg.at().origin;
        let work = self.cfg.state + call_stack::WORK;
        self.b.get(local::BUDGET).get(units).op(op::SUB).set(local::BUDGET);
        self.push_state();
        self.at_state(self.cfg.at().origin).get(units).op(op::SUB).at(crate::body::STORE, origin);
        self.push_state();
        self.at_state(call_stack::WORK).get(units).op(op::ADD).at(crate::body::STORE, work);
    }

    // --- A page at once.

    /// T0: the elements ecx and each pointer's page allow, the way the step goes.
    fn bulk_run(&mut self, size: i32, pointers: &[u32]) {
        let ecx = self.register(ECX);
        self.b.get(ecx).set(local::T0);
        for &pointer in pointers {
            self.bulk_room(size, pointer);
        }
    }

    /// Holds T0 to the whole elements on a pointer's page.
    fn bulk_room(&mut self, size: i32, pointer: u32) {
        let shift = size.trailing_zeros() as i32;
        self.b.i32(PAGE).get(pointer).i32(PAGE - 1).op(op::AND).op(op::SUB).i32(shift)
            .op(op::SHR_U);
        self.b.get(pointer).i32(PAGE - 1).op(op::AND).i32(shift).op(op::SHR_U).i32(1).op(op::ADD);
        if size > 1 {
            self.b.i32(0).get(pointer).i32(PAGE - 1).op(op::AND).i32(PAGE - size).op(op::LE_U)
                .op(op::SELECT);
        }
        self.goes_up(size);
        self.b.op(op::SELECT).set(local::T1).get(local::T1).get(local::T0).get(local::T1)
            .get(local::T0).op(op::LT_U).op(op::SELECT).set(local::T0);
    }

    /// Pushes whether the step goes up: at 64 bits T2 says it.
    fn goes_up(&mut self, size: i32) {
        self.b.get(local::T2);
        if !self.is_long() {
            self.b.i32(size).op(op::EQ);
        }
    }

    /// Pushes whether a pointer's page has none of some flags and its frame is not away.
    fn page_clear(&mut self, pointer: u32, bits: i32) {
        self.page_unclear(pointer, bits);
        self.b.op(op::EQZ);
    }

    fn page_unclear(&mut self, pointer: u32, bits: i32) {
        self.b.get(pointer).i32(12).op(op::SHR_U);
        self.page_flags_apart(LOAD_8U);
        self.b.i32(bits).op(op::AND);
        self.take_frame(pointer);
        self.b.op(op::OR);
    }

    /// The run's lowest byte in the memory, the way the step goes.
    fn lowest(&mut self, pointer: u32, size: i32) {
        self.b.get(pointer).get(pointer).i32(size).op(op::ADD).get(local::T1).op(op::SUB);
        self.goes_up(size);
        self.b.op(op::SELECT);
        self.placed_in(pointer);
    }

    /// Pushes whether the destination does not lie within the run just ahead of the source, the
    /// way the copy goes: a processor reads there what it has written.
    fn apart(&mut self, to: u32, from: u32, size: i32) {
        self.lead_of(to, from);
        self.lead_of(from, to);
        self.goes_up(size);
        self.b.op(op::SELECT).i32(1).op(op::SUB).get(local::T1).i32(1).op(op::SUB).op(op::GE_U);
    }

    /// The run is made: its bytes' units in T1.
    fn ran_bulk(&mut self) {
        self.b.get(local::T1).i32(WORK_SHIFT).op(op::SHR_U).set(local::T1);
        self.branch(name::STRING_RAN);
    }

    /// `rep movs` and `rep stos`: what lies on the pointers' pages, by a copy or a fill. What
    /// is left - an element across pages, a page flagged, a copy onto what it still reads -
    /// goes on one by one.
    fn bulk_string(&mut self, one: &Ins) {
        let size = one.size as i32;
        let shift = size.trailing_zeros() as i32;
        let movs = one.op == MOVS;
        let [esi, edi] = [ESI, EDI].map(|r| self.register(r));
        let both = [edi, esi];
        let pointers = if movs { &both[..] } else { &both[..1] };
        self.bulk_run(size, pointers);
        self.b.get(local::T0).i32(shift).op(op::SHL).set(local::T1).get(local::T0).i32(0)
            .op(op::NE);
        self.page_clear(edi, self.cfg.shut | STORE_FLAGS);
        self.b.op(op::AND);
        if movs {
            self.page_clear(esi, self.cfg.shut);
            self.b.op(op::AND);
            self.apart(edi, esi, size);
            self.b.op(op::AND);
        }
        self.open_if(name::ANY, EMPTY);
        let eax = self.register(0);
        if movs {
            self.lowest(edi, size);
            self.lowest(esi, size);
            self.b.get(local::T1).copy_bytes();
        } else {
            // One byte repeated is a fill; any other value goes an element at a time.
            let lanes = [1, 0x0101, 0x01010101][shift as usize];
            self.b.get(eax).i32(0xff).op(op::AND).i32(lanes).op(op::MUL).get(eax);
            self.mask(one.size);
            self.b.op(op::EQ);
            self.open_if(name::ANY, EMPTY);
            self.lowest(edi, size);
            self.b.get(eax).get(local::T1).fill_bytes().otherwise();
            self.lowest(edi, size);
            if self.cfg.memory64 {
                // Its place is an i64, which the address local does not hold: the bytes left are
                // counted instead.
                let to = self.string_local(self.cfg.delta_type(), |locals| &mut locals.to);
                self.b.set(to).get(local::T1).set(local::PFLAGS);
                self.open_loop(name::STRING_WORDS);
                self.b.get(to).get(eax).at_place(store_of(one.size), 0);
                self.b.get(to).i64(size).op(op::ADD_64).set(to);
                self.b.get(local::PFLAGS).i32(size).op(op::SUB).tee(local::PFLAGS);
            } else {
                self.b.tee(local::ADDR).get(local::T1).op(op::ADD).set(local::PFLAGS);
                self.open_loop(name::STRING_WORDS);
                self.b.get(local::ADDR).get(eax).at(store_of(one.size), 0);
                self.b.get(local::ADDR).i32(size).op(op::ADD).tee(local::ADDR).get(local::PFLAGS)
                    .op(op::NE);
            }
            self.branch_if(name::STRING_WORDS);
            self.close();
            self.close();
        }
        for &pointer in pointers {
            self.b.get(pointer).get(local::T0).get(local::T2).op(op::MUL).op(op::ADD).set(pointer);
        }
        let ecx = self.register(ECX);
        self.b.get(ecx).get(local::T0).op(op::SUB).set(ecx);
        self.ran_bulk();
        self.close();
    }

    /// The same in long mode, for pointers below 4 GiB: their low words in ADDR and PFLAGS, neither
    /// read again before an access sets it. A value of more than one byte goes one by one.
    fn bulk_whole(&mut self, one: &Ins) {
        let size = one.size as i32;
        let shift = size.trailing_zeros() as i32;
        let movs = one.op == MOVS;
        let [rax, rcx, rsi, rdi] = [0, ECX, ESI, EDI].map(|r| self.register(r));
        let step = self.step_local();
        let (to, from) = (local::ADDR, local::PFLAGS);
        let both = [(rdi, to), (rsi, from)];
        let sides = if movs { &both[..] } else { &both[..1] };
        self.b.get(rdi);
        if movs {
            self.b.get(rsi).op(op::OR_64);
        }
        self.b.i64(32).op(op::SHR_U_64).op(op::EQZ_64);
        self.open_if(name::ANY, EMPTY);
        self.below_four(|e| {
            for &(pointer, low) in sides {
                e.b.get(pointer).op(op::WRAP).set(low);
            }
            e.b.get(step).i64(size).op(op::EQ_64).set(local::T2);
            e.b.get(rcx).i64(PAGE).get(rcx).i64(PAGE).op(op::LT_U_64).op(op::SELECT).op(op::WRAP)
                .set(local::T0);
            for &(_, low) in sides {
                e.bulk_room(size, low);
            }
            e.b.get(local::T0).i32(shift).op(op::SHL).set(local::T1).get(local::T0).i32(0)
                .op(op::NE);
            e.page_clear(to, e.cfg.shut | STORE_FLAGS);
            e.b.op(op::AND);
            if movs {
                e.page_clear(from, e.cfg.shut);
                e.b.op(op::AND);
                e.apart(to, from, size);
                e.b.op(op::AND);
            } else {
                let ones = u64::MAX >> (64 - 8 * size);
                e.b.get(rax).i64(0xff).op(op::AND_64).long((ones / 255) as i64).op(op::MUL_64)
                    .get(rax).long(ones as i64).op(op::AND_64).op(op::EQ_64).op(op::AND);
            }
            e.open_if(name::ANY, EMPTY);
            e.lowest(to, size);
            if movs {
                e.lowest(from, size);
                e.b.get(local::T1).copy_bytes();
            } else {
                e.b.get(rax).op(op::WRAP).get(local::T1).fill_bytes();
            }
            for &(pointer, _) in sides {
                e.b.get(pointer).get(local::T0).op(op::EXTEND_U).get(step).op(op::MUL_64)
                    .op(op::ADD_64).set(pointer);
            }
            e.b.get(rcx).get(local::T0).op(op::EXTEND_U).op(op::SUB_64).set(rcx);
            e.ran_bulk();
            e.close();
        });
        self.close();
    }

    /// `rep cmps` and `rep scas`: passes over the elements on the pages that do not stop it, all
    /// but the last, which the instruction's own turn takes for its flags.
    fn bulk_scan(&mut self, one: &Ins) {
        let size = one.size as i32;
        let shift = size.trailing_zeros() as i32;
        let cmps = one.op == CMPS;
        let [eax, ecx, esi, edi] = [0, ECX, ESI, EDI].map(|r| self.register(r));
        let both = [edi, esi];
        self.bulk_run(size, if cmps { &both[..] } else { &both[..1] });
        self.b.get(local::T0).i32(1).op(op::GT_U);
        self.page_clear(edi, self.cfg.shut);
        self.b.op(op::AND);
        if cmps {
            self.page_clear(esi, self.cfg.shut);
            self.b.op(op::AND);
        }
        self.open_if(name::ANY, EMPTY);
        self.b.get(edi).tee(local::ADDR).get(local::T0).i32(1).op(op::SUB).get(local::T2)
            .op(op::MUL).op(op::ADD).set(local::PFLAGS);
        if cmps {
            self.b.get(esi).get(edi).op(op::SUB).set(local::T1);
        } else {
            self.b.get(eax);
            self.mask(one.size);
            self.b.set(local::COUNT);
        }
        self.open(name::STRING_STOPS, EMPTY);
        self.open_loop(name::STRING_PASS);
        let (load, base) = (load_of(one.size), self.cfg.ram_base);
        if cmps {
            self.arm_pointer(esi);
            self.b.get(local::ADDR).get(local::T1).op(op::ADD);
            self.load_guest(load, base);
        } else {
            self.b.get(local::COUNT);
        }
        self.arm_pointer(edi);
        self.b.get(local::ADDR);
        self.load_guest(load, base);
        self.armed = -1;
        self.b.op(if one.rep { op::NE } else { op::EQ });
        self.branch_if(name::STRING_STOPS);
        self.b.get(local::ADDR).get(local::T2).op(op::ADD).tee(local::ADDR).get(local::PFLAGS)
            .op(op::NE);
        self.branch_if(name::STRING_PASS);
        self.close();
        self.b.get(local::T0).i32(WORK_ELEMENTS / 4).op(op::GE_U);
        self.open_guard(name::ANY);
        self.charge_work(local::T0);
        self.close();
        self.close();
        self.b.get(local::ADDR).get(edi).op(op::SUB).set(local::T0);
        if cmps {
            self.b.get(esi).get(local::T0).op(op::ADD).set(esi);
        }
        self.b.get(local::ADDR).set(edi);
        // The bytes passed, their sign the step's taken off.
        self.b.get(local::T0).get(local::T2).i32(31).op(op::SHR_S).tee(local::T1).op(op::XOR)
            .get(local::T1).op(op::SUB).set(local::T0);
        self.b.get(ecx).get(local::T0).i32(shift).op(op::SHR_U).op(op::SUB).set(ecx);
        self.close();
    }

    // --- In place.

    /// The count the block set in ecx for the instruction, by a `mov` with nothing written to
    /// ecx since.
    fn count_set(&self) -> Option<u32> {
        let block = &self.region.blocks[self.block_index];
        for one in self.region.code(block)[..self.at].iter().rev() {
            let (to, from) = (&one.ops[0], &one.ops[1]);
            if one.op == MOV && to.is_reg(4) && to.reg == ECX && from.kind == IMM {
                return Some(from.value);
            }
            if registers_changed(core::slice::from_ref(one), self.cfg.width.regs) >> ECX & 1 != 0 {
                return None;
            }
        }
        None
    }

    /// A short run on one page a side, by loads and stores; anything else goes to the loop.
    fn short_string(&mut self, one: &Ins) {
        let size = one.size as u32;
        let count = self.count_set().unwrap_or(0) as u64;
        if count == 0 || count * size as u64 > SHORT_BYTES as u64 {
            return;
        }
        let bytes = count as u32 * size;
        let movs = one.op == MOVS;
        let [ecx, esi, edi] = [ECX, ESI, EDI].map(|r| self.register(r));
        self.open(name::STRING_BULK, EMPTY);
        self.b.get(local::FLAGS).i32(DF as i32).op(op::AND);
        self.branch_if(name::STRING_BULK);
        self.on_one_page(edi, bytes, self.cfg.shut | STORE_FLAGS);
        if movs {
            self.on_one_page(esi, bytes, self.cfg.shut);
            self.lead_of(edi, esi);
            self.b.i32(1).op(op::SUB).i32(bytes as i32 - 1).op(op::LT_U);
            self.branch_if(name::STRING_BULK);
        } else {
            let lanes = match size {
                1 => 0x0101_0101_0101_0101,
                2 => 0x0001_0001_0001_0001,
                _ => 0x0000_0001_0000_0001i64,
            };
            let eax = self.register(0);
            self.b.get(eax);
            self.mask(one.size);
            self.b.op(op::EXTEND_U).long(lanes).op(op::MUL_64).set(local::T64);
            if bytes >= 16 {
                let held = self.scratch(0);
                self.b.get(local::T64).simd(v::I64X2_SPLAT).set(held);
            }
        }
        let to = self.string_local(self.cfg.delta_type(), |locals| &mut locals.to);
        self.place_pointer(edi, to);
        let mut from = 0;
        if movs {
            from = self.string_local(self.cfg.delta_type(), |locals| &mut locals.from);
            self.place_pointer(esi, from);
        }
        let mut at = 0;
        while at + 16 <= bytes {
            self.b.get(to);
            if movs {
                self.b.get(from).vector_place(v::LOAD, 0, at, None);
            } else {
                let held = self.scratch(0);
                self.b.get(held);
            }
            self.b.vector_place(v::STORE, 0, at, None);
            at += 16;
        }
        for (width, load, store) in [(8, 0x29, 0x37), (4, 0x35, 0x3e), (2, 0x33, 0x3d),
            (1, 0x31, 0x3c)] {
            let align = (width as u32).trailing_zeros() as u8;
            while at + width <= bytes {
                self.b.get(to);
                if movs {
                    self.b.get(from).at_place(Access(load, align), at);
                } else {
                    self.b.get(local::T64);
                }
                self.b.at_place(Access(store, align), at);
                at += width;
            }
        }
        let both = [edi, esi];
        for &pointer in if movs { &both[..] } else { &both[..1] } {
            self.b.get(pointer).i32(bytes as i32).op(op::ADD).set(pointer);
        }
        self.b.i32(0).set(ecx);
        self.branch(name::STRING_DONE);
        self.close();
    }

    fn on_one_page(&mut self, pointer: u32, bytes: u32, bits: i32) {
        self.b.get(pointer).i32(PAGE - 1).op(op::AND).i32(PAGE - bytes as i32).op(op::GT_U);
        self.branch_if(name::STRING_BULK);
        self.page_unclear(pointer, bits);
        self.branch_if(name::STRING_BULK);
    }

    fn place_pointer(&mut self, pointer: u32, into: u32) {
        self.b.get(pointer);
        self.placed_in(pointer);
        self.b.set(into);
    }

    // --- A loop that copies.

    /// The whole run of a copy loop ahead of its own code, where it is short, on pages that let
    /// it, not onto what it still reads, and the budget pays for every turn.
    pub fn copy_at_once(&mut self, block: &Block, index: usize) {
        if self.is_long() {
            return self.copy_indexed(block, index);
        }
        let region = self.region;
        let code = region.code(block);
        let Some(CopyLoop { pointer, end }) = copy_loop(code) else { return };
        if block.exit.kind != Kind::Jcc {
            return;
        }
        let size = code[0].size as i32;
        let shift = size.trailing_zeros() as i32;
        let [bytes, left, at, charge] = [0; 4].map(|_| self.new_local(I32));
        let [esi, edi, moved, last] = [ESI, EDI, pointer, end].map(|r| self.register(r));
        self.open(name::COPY_LOOP, EMPTY);
        self.b.get(last).get(moved).op(op::SUB).tee(bytes).i32(1).op(op::SUB).i32(RUN_LIMIT)
            .op(op::GE_U);
        if size > 1 {
            self.b.get(bytes).i32(size - 1).op(op::AND).op(op::OR);
        }
        self.b.get(local::FLAGS).i32(DF as i32).op(op::AND).op(op::OR);
        self.branch_if(name::COPY_LOOP);
        self.b.get(local::BUDGET).get(bytes).i32(shift).op(op::SHR_U).i32(code.len() as i32)
            .op(op::MUL).tee(charge).op(op::SUB);
        self.spent_limit();
        self.b.op(op::LE_S);
        self.branch_if(name::COPY_LOOP);
        self.range_flags(esi, bytes);
        self.b.i32(self.cfg.shut).op(op::AND);
        self.range_flags(edi, bytes);
        self.b.i32(self.cfg.shut | STORE_FLAGS).op(op::AND).op(op::OR);
        self.branch_if(name::COPY_LOOP);
        self.take_frames(esi, bytes);
        self.take_frames(edi, bytes);
        self.b.op(op::OR);
        self.lead_of(edi, esi);
        self.b.i32(1).op(op::SUB).i32(7).op(op::LT_U).op(op::OR);
        self.branch_if(name::COPY_LOOP);
        self.copy_run([edi, esi], bytes, at, left, size);
        for r in [esi, edi] {
            self.b.get(r).get(bytes).op(op::ADD).set(r);
        }
        self.b.get(local::BUDGET).get(charge).op(op::SUB).set(local::BUDGET);
        if self.cfg.counts != 0 {
            self.b.get(bytes).i32(shift).op(op::SHR_U).set(left);
            self.count_block(block.start, Some(left));
        }
        // The flags as the last turn's compare leaves them.
        self.emit_apart(block, index, 1);
        self.branch(name::SELF_DONE + index as u32);
        self.close();
    }

    /// The same of long mode's copy by an index, whose turns come to a page at most: the bytes of
    /// either side in the first 4 GiB, and apart.
    fn copy_indexed(&mut self, block: &Block, at: usize) {
        let region = self.region;
        let code = region.code(block);
        let Some(copy) = indexed_copy(code) else { return };
        if block.exit.kind != Kind::Jcc {
            return;
        }
        let [turns, from, to, offset, left, charge] = [0; 6].map(|_| self.new_local(I32));
        let [index, end, value] = [copy.index, copy.end, copy.value].map(|r| self.register(r));
        self.open(name::COPY_LOOP, EMPTY);
        let (more, less) = if copy.step > 0 { (end, index) } else { (index, end) };
        self.b.get(more).get(less).op(op::SUB_64);
        if copy.compared == copy.index {
            self.b.i64(1).op(op::SUB_64);
        }
        self.b.tee(local::T64).i64(RUN_LIMIT).op(op::GE_U_64);
        self.branch_if(name::COPY_LOOP);
        self.b.get(local::T64).op(op::WRAP).i32(1).op(op::ADD).set(turns);
        self.lowest_byte(&copy, &code[0].ops[1], turns, from);
        self.lowest_byte(&copy, &code[1].ops[0], turns, to);
        self.b.get(local::BUDGET).get(turns).i32(code.len() as i32).op(op::MUL).tee(charge)
            .op(op::SUB);
        self.spent_limit();
        self.b.op(op::LE_S);
        self.branch_if(name::COPY_LOOP);
        self.range_flags(from, turns);
        self.b.i32(self.cfg.shut).op(op::AND);
        self.range_flags(to, turns);
        self.b.i32(self.cfg.shut | STORE_FLAGS).op(op::AND).op(op::OR);
        self.branch_if(name::COPY_LOOP);
        self.below_four(|e| {
            e.take_frames(from, turns);
            e.take_frames(to, turns);
            e.b.op(op::OR);
            e.lead_of(to, from);
            e.b.get(turns).op(op::ADD).i32(1).op(op::SUB).get(turns).i32(1).op(op::SHL).i32(1)
                .op(op::SUB).op(op::LT_U).op(op::OR);
            e.branch_if(name::COPY_LOOP);
            e.copy_run([to, from], turns, offset, left, 1);
        });
        // The registers as the last turn leaves them.
        if copy.copy != copy.value {
            self.b.get(from);
            if copy.step > 0 {
                self.b.get(turns).op(op::ADD).i32(1).op(op::SUB);
            }
            self.arm_pointer(from);
            self.load_guest(LOAD_8U, self.cfg.ram_base);
            self.armed = -1;
            self.b.op(op::EXTEND_U).set(value);
        }
        self.b.get(turns).op(op::EXTEND_U).i64(copy.step).op(op::MUL_64).get(index).op(op::ADD_64)
            .set(index);
        if copy.copy >= 0 {
            let held = self.register(copy.copy);
            self.b.get(index).i64(copy.step).op(op::SUB_64).set(held);
        }
        self.b.get(local::BUDGET).get(charge).op(op::SUB).set(local::BUDGET);
        self.count_block(block.start, Some(turns));
        self.emit_apart(block, at, code.len() - 2);
        self.branch(name::SELF_DONE + at as u32);
        self.close();
    }

    /// A side's lowest byte, its whole run looked at to lie below 4 GiB.
    fn lowest_byte(&mut self, copy: &IndexedCopy, side: &Operand, turns: u32, lowest: u32) {
        let [base, index] = [side.base, side.index].map(|r| self.register(r));
        self.b.get(base).get(index).op(op::ADD_64).long(side.disp()).op(op::ADD_64);
        if copy.step < 0 {
            self.b.get(turns).op(op::EXTEND_U).op(op::SUB_64).i64(1).op(op::ADD_64);
        }
        self.b.tee(local::T64).get(local::T64).get(turns).op(op::EXTEND_U).op(op::ADD_64).i64(1)
            .op(op::SUB_64).op(op::OR_64).i64(32).op(op::SHR_U_64).op(op::WRAP);
        self.branch_if(name::COPY_LOOP);
        self.b.get(local::T64).op(op::WRAP).set(lowest);
    }

    /// Pushes the flags of the first and the last page of a run.
    fn range_flags(&mut self, pointer: u32, bytes: u32) {
        self.b.get(pointer);
        self.range_page();
        self.b.get(pointer).get(bytes).op(op::ADD).i32(1).op(op::SUB);
        self.range_page();
        self.b.op(op::OR);
    }

    fn range_page(&mut self) {
        self.b.i32(12).op(op::SHR_U);
        self.page_flags_or(LOAD_8U);
    }

    /// Eight bytes at a time, two moves ahead of the loop, then what is left.
    fn copy_run(&mut self, sides: [u32; 2], bytes: u32, at: u32, left: u32, size: i32) {
        self.b.i32(0).set(at).get(bytes).set(left);
        self.open(name::STRING_WORDS, EMPTY);
        for k in 0..3 {
            self.b.get(left).i32(8).op(op::LT_U);
            self.branch_if(name::STRING_WORDS);
            if k < 2 {
                self.move_word(sides, at, left);
            }
        }
        self.open_loop(name::STRING_PASS);
        self.move_word(sides, at, left);
        self.b.get(left).i32(8).op(op::GE_U);
        self.branch_if(name::STRING_PASS);
        self.close();
        self.close();
        let mut step = 4;
        while step >= size {
            self.b.get(left).i32(step).op(op::AND);
            self.open_if(name::ANY, EMPTY);
            self.move_element(sides, at, load_of(step as u8), store_of(step as u8));
            if step > 1 {
                self.b.get(at).i32(step).op(op::ADD).set(at);
            }
            self.close();
            step >>= 1;
        }
    }

    fn move_word(&mut self, sides: [u32; 2], at: u32, left: u32) {
        self.move_element(sides, at, Access(0x29, 0), Access(0x37, 0));
        self.b.get(at).i32(8).op(op::ADD).set(at).get(left).i32(8).op(op::SUB).set(left);
    }

    fn move_element(&mut self, [to, from]: [u32; 2], at: u32, load: Access, store: Access) {
        let base = self.cfg.ram_base;
        self.b.get(to).get(at).op(op::ADD);
        self.arm_pointer(from);
        self.b.get(from).get(at).op(op::ADD);
        self.load_guest(Access(load.0, 0), base);
        self.arm_pointer(to);
        self.store_guest(Access(store.0, 0), base);
        self.armed = -1;
    }
}
