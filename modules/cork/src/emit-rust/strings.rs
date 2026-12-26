/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! strings - the string instructions (`emit/integer.js`): one element at a time, a repeated one
//! a page at once, a short one in place; and a loop that copies by them, run whole ahead of
//! itself (`emit/copy-loop.js`).

use crate::body::{op, Access, EMPTY, I32, LOAD_8U};
use crate::decode::{Ins, Operand, DF, IMM, NONE, REG};
use crate::flags;
use crate::integer::{load_of, store_of};
use crate::memory::{AWAY, STORE_FLAGS};
use crate::plan::registers_changed;
use crate::region::{call_stack, exit, local, name, Emitter};
use crate::shape::{Block, Kind};
use crate::tables::{simd as v, *};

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
    if copy.op != MOVS || copy.repeats() || copy.segmented || compare.op != CMP
        || branch.op != JCC || branch.cc != NOT_EQUAL || !a.is_reg(4) || !c.is_reg(4) {
        return None;
    }
    let moved = |r: i8| r == EDI || r == ESI;
    let (pointer, end) = if moved(a.reg) { (a.reg, c.reg) } else { (c.reg, a.reg) };
    (moved(pointer) && !moved(end) && end != 4).then_some(CopyLoop { pointer, end })
}

impl Emitter<'_> {
    fn string_local(&mut self, of: impl Fn(&mut StringLocals) -> &mut i32) -> u32 {
        if *of(&mut self.strings) < 0 {
            let made = self.new_local(I32) as i32;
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
        let made = self.new_local(I32);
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
        self.b.tee(entry).i32(AWAY).op(op::AND);
        self.b.get(entry).i32(!0xffff).op(op::AND).set(entry);
    }

    /// The same for the bytes from it on: whether a frame they reach is away or lies elsewhere.
    pub fn take_frames(&mut self, pointer: u32, bytes: u32) {
        self.take_frame(pointer);
        if self.cfg.flat {
            return;
        }
        let away = self.string_local(|locals| &mut locals.away);
        let at = self.string_local(|locals| &mut locals.at);
        let last = self.string_local(|locals| &mut locals.end);
        self.b.set(away).get(pointer).i32(16).op(op::SHR_U).set(at);
        self.b.get(pointer).get(bytes).op(op::ADD).i32(1).op(op::SUB).i32(16).op(op::SHR_U).set(last);
        self.b.block(EMPTY).loops();
        self.b.get(at).get(last).op(op::GE_U).br_if(1);
        self.b.get(at).i32(1).op(op::ADD).tee(at).i32(2).op(op::SHL);
        self.load_mmu();
        let entry = self.pointer_delta(pointer);
        self.b.get(entry).op(op::XOR).i32(!0xffff | AWAY).op(op::AND);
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
    fn lead_of(&mut self, to: i8, from: i8) {
        for pointer in [to, from] {
            let r = self.register(pointer);
            self.b.get(r);
            if !self.cfg.flat {
                let held = self.register(pointer);
                self.placed_in(held);
            }
        }
        self.b.op(op::SUB);
    }

    // --- The instructions.

    pub fn string(&mut self, one: &Ins) {
        let size = one.size as i32;
        let [ecx, esi, edi] = [ECX, ESI, EDI].map(|r| self.register(r));
        self.b.i32(-size).i32(size).get(local::FLAGS).i32(DF as i32).op(op::AND).i32(0)
            .op(op::NE).op(op::SELECT).set(local::T2);
        let compare = matches!(one.op, CMPS | SCAS);
        let scans = compare && !one.ops[0].fs();
        if one.repeats() {
            self.open(name::STRING_DONE, EMPTY);
            let bulky = !compare && one.op != LODS && !one.ops[1].fs();
            if bulky {
                self.short_string(one);
            }
            self.open_loop(name::STRING_AGAIN);
            self.b.get(ecx).op(op::EQZ);
            self.branch_if(name::STRING_DONE);
            self.open(name::STRING_RAN, EMPTY);
            if bulky {
                self.bulk_string(one);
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
                self.b.set(local::T1);
                self.begin_element(one, EDI);
                self.b.get(local::T1);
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
                self.b.set(local::T1);
                self.load_element(one, EDI);
                self.b.set(local::OP2).get(local::T1).tee(local::OP1).get(local::OP2);
                self.compare_elements(one);
            }
            _ => {
                self.read_op(&accumulator);
                self.b.set(local::OP1);
                self.load_element(one, EDI);
                self.b.set(local::OP2).get(local::OP1).get(local::OP2);
                self.compare_elements(one);
            }
        }
        for &(pointer, _) in pointers(one.op) {
            let r = if pointer == ESI { esi } else { edi };
            self.b.get(r).get(local::T2).op(op::ADD).set(r);
        }
        if !one.repeats() {
            return;
        }
        self.b.get(ecx).i32(1).op(op::SUB).set(ecx);
        if compare {
            // `repe` stops on a difference, `repne` on an equal pair.
            self.b.get(local::RES).op(op::EQZ);
            if one.rep {
                self.b.op(op::EQZ);
            }
            self.branch_if(name::STRING_DONE);
        }
        self.b.get(ecx).i32(WORK_ELEMENTS - 1).op(op::AND);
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
        self.b.get(r).set(local::ADDR);
        self.check_access(one.size, true);
        self.note_store(one.size);
        self.b.get(local::ADDR);
    }

    fn compare_elements(&mut self, one: &Ins) {
        self.b.op(op::SUB);
        self.mask(one.size);
        self.record(flags::SUB, one.size);
        self.b.drop();
    }

    /// Past a run: done, or the units in T1 charged and the turn ended where the budget is
    /// spent, the instruction going on in the next.
    fn go_on_charged(&mut self) {
        let ecx = self.register(ECX);
        self.b.get(ecx).op(op::EQZ);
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
    fn bulk_run(&mut self, size: i32, pointers: &[i8]) {
        let shift = size.trailing_zeros() as i32;
        let ecx = self.register(ECX);
        self.b.get(ecx).set(local::T0);
        for &pointer in pointers {
            let r = self.register(pointer);
            self.b.i32(PAGE).get(r).i32(PAGE - 1).op(op::AND).op(op::SUB).i32(shift).op(op::SHR_U);
            self.b.get(r).i32(PAGE - 1).op(op::AND).i32(shift).op(op::SHR_U).i32(1).op(op::ADD);
            if size > 1 {
                self.b.i32(0).get(r).i32(PAGE - 1).op(op::AND).i32(PAGE - size).op(op::LE_U)
                    .op(op::SELECT);
            }
            self.goes_up(size);
            self.b.op(op::SELECT).set(local::T1).get(local::T1).get(local::T0).get(local::T1)
                .get(local::T0).op(op::LT_U).op(op::SELECT).set(local::T0);
        }
    }

    fn goes_up(&mut self, size: i32) {
        self.b.get(local::T2).i32(size).op(op::EQ);
    }

    /// Pushes whether a pointer's page has none of some flags and its frame is not away.
    fn page_clear(&mut self, pointer: i8, bits: i32) {
        self.page_unclear(pointer, bits);
        self.b.op(op::EQZ);
    }

    fn page_unclear(&mut self, pointer: i8, bits: i32) {
        let r = self.register(pointer);
        self.b.get(r).i32(12).op(op::SHR_U);
        self.page_flags_apart(LOAD_8U);
        self.b.i32(bits).op(op::AND);
        let held = self.register(pointer);
        self.take_frame(held);
        self.b.op(op::OR);
    }

    /// The run's lowest byte in the memory, the way the step goes.
    fn lowest(&mut self, pointer: i8, size: i32) {
        let r = self.register(pointer);
        self.b.get(r).get(r).i32(size).op(op::ADD).get(local::T1).op(op::SUB);
        self.goes_up(size);
        self.b.op(op::SELECT);
        let held = self.register(pointer);
        self.placed_in(held);
    }

    /// `rep movs` and `rep stos`: what lies on the pointers' pages, by a copy or a fill. What
    /// is left - an element across pages, a page flagged, a copy onto what it still reads -
    /// goes on one by one.
    fn bulk_string(&mut self, one: &Ins) {
        const COPY: [u8; 4] = [0xfc, 0x0a, 0, 0];
        const FILL: [u8; 3] = [0xfc, 0x0b, 0];
        let size = one.size as i32;
        let shift = size.trailing_zeros() as i32;
        let movs = one.op == MOVS;
        let pointers: &[i8] = if movs { &[EDI, ESI] } else { &[EDI] };
        self.bulk_run(size, pointers);
        self.b.get(local::T0).i32(shift).op(op::SHL).set(local::T1).get(local::T0).i32(0)
            .op(op::NE);
        self.page_clear(EDI, self.cfg.shut | STORE_FLAGS);
        self.b.op(op::AND);
        if movs {
            self.page_clear(ESI, self.cfg.shut);
            self.b.op(op::AND);
            self.lead_of(EDI, ESI);
            self.lead_of(ESI, EDI);
            self.goes_up(size);
            self.b.op(op::SELECT).i32(1).op(op::SUB).get(local::T1).i32(1).op(op::SUB)
                .op(op::GE_U).op(op::AND);
        }
        self.open_if(name::ANY, EMPTY);
        let eax = self.register(0);
        if movs {
            self.lowest(EDI, size);
            self.lowest(ESI, size);
            self.b.get(local::T1).raw(&COPY);
        } else {
            // One byte repeated is a fill; any other value goes an element at a time.
            let lanes = [1, 0x0101, 0x01010101][shift as usize];
            self.b.get(eax).i32(0xff).op(op::AND).i32(lanes).op(op::MUL).get(eax);
            self.mask(one.size);
            self.b.op(op::EQ);
            self.open_if(name::ANY, EMPTY);
            self.lowest(EDI, size);
            self.b.get(eax).get(local::T1).raw(&FILL).otherwise();
            self.lowest(EDI, size);
            self.b.tee(local::ADDR).get(local::T1).op(op::ADD).set(local::PFLAGS);
            self.open_loop(name::STRING_WORDS);
            self.b.get(local::ADDR).get(eax).at(store_of(one.size), 0);
            self.b.get(local::ADDR).i32(size).op(op::ADD).tee(local::ADDR).get(local::PFLAGS)
                .op(op::NE);
            self.branch_if(name::STRING_WORDS);
            self.close();
            self.close();
        }
        for &pointer in pointers {
            let r = self.register(pointer);
            self.b.get(r).get(local::T0).get(local::T2).op(op::MUL).op(op::ADD).set(r);
        }
        let ecx = self.register(ECX);
        self.b.get(ecx).get(local::T0).op(op::SUB).set(ecx);
        self.b.get(local::T1).i32(WORK_SHIFT).op(op::SHR_U).set(local::T1);
        self.branch(name::STRING_RAN);
        self.close();
    }

    /// `rep cmps` and `rep scas`: passes over the elements on the pages that do not stop it, all
    /// but the last, which the instruction's own turn takes for its flags.
    fn bulk_scan(&mut self, one: &Ins) {
        let size = one.size as i32;
        let shift = size.trailing_zeros() as i32;
        let cmps = one.op == CMPS;
        self.bulk_run(size, if cmps { &[EDI, ESI] } else { &[EDI] });
        self.b.get(local::T0).i32(1).op(op::GT_U);
        self.page_clear(EDI, self.cfg.shut);
        self.b.op(op::AND);
        if cmps {
            self.page_clear(ESI, self.cfg.shut);
            self.b.op(op::AND);
        }
        self.open_if(name::ANY, EMPTY);
        let [eax, ecx, esi, edi] = [0, ECX, ESI, EDI].map(|r| self.register(r));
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
            let held = self.register(ESI);
            self.arm_pointer(held);
            self.b.get(local::ADDR).get(local::T1).op(op::ADD);
            self.load_guest(load, base);
        } else {
            self.b.get(local::COUNT);
        }
        let held = self.register(EDI);
        self.arm_pointer(held);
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
        self.open(name::STRING_BULK, EMPTY);
        self.b.get(local::FLAGS).i32(DF as i32).op(op::AND);
        self.branch_if(name::STRING_BULK);
        self.on_one_page(EDI, bytes, self.cfg.shut | STORE_FLAGS);
        if movs {
            self.on_one_page(ESI, bytes, self.cfg.shut);
            self.lead_of(EDI, ESI);
            self.b.i32(1).op(op::SUB).i32(bytes as i32 - 1).op(op::LT_U);
            self.branch_if(name::STRING_BULK);
        } else {
            const MUL_64: u8 = 0x7e;
            let lanes = match size {
                1 => 0x0101_0101_0101_0101,
                2 => 0x0001_0001_0001_0001,
                _ => 0x0000_0001_0000_0001i64,
            };
            let eax = self.register(0);
            self.b.get(eax);
            self.mask(one.size);
            self.b.op(op::EXTEND_U).long(lanes).op(MUL_64).set(local::T64);
            if bytes >= 16 {
                let held = self.scratch(0);
                self.b.get(local::T64).simd(v::I64X2_SPLAT).set(held);
            }
        }
        let to = self.string_local(|locals| &mut locals.to);
        self.place_pointer(EDI, to);
        let mut from = 0;
        if movs {
            from = self.string_local(|locals| &mut locals.from);
            self.place_pointer(ESI, from);
        }
        let mut at = 0;
        while at + 16 <= bytes {
            self.b.get(to);
            if movs {
                self.b.get(from).vector(v::LOAD, 0, at, None);
            } else {
                let held = self.scratch(0);
                self.b.get(held);
            }
            self.b.vector(v::STORE, 0, at, None);
            at += 16;
        }
        for (width, load, store) in [(8, 0x29, 0x37), (4, 0x35, 0x3e), (2, 0x33, 0x3d),
            (1, 0x31, 0x3c)] {
            let align = (width as u32).trailing_zeros() as u8;
            while at + width <= bytes {
                self.b.get(to);
                if movs {
                    self.b.get(from).at(Access(load, align), at);
                } else {
                    self.b.get(local::T64);
                }
                self.b.at(Access(store, align), at);
                at += width;
            }
        }
        for &pointer in if movs { &[EDI, ESI][..] } else { &[EDI] } {
            let r = self.register(pointer);
            self.b.get(r).i32(bytes as i32).op(op::ADD).set(r);
        }
        let ecx = self.register(ECX);
        self.b.i32(0).set(ecx);
        self.branch(name::STRING_DONE);
        self.close();
    }

    fn on_one_page(&mut self, pointer: i8, bytes: u32, bits: i32) {
        let r = self.register(pointer);
        self.b.get(r).i32(PAGE - 1).op(op::AND).i32(PAGE - bytes as i32).op(op::GT_U);
        self.branch_if(name::STRING_BULK);
        self.page_unclear(pointer, bits);
        self.branch_if(name::STRING_BULK);
    }

    fn place_pointer(&mut self, pointer: i8, into: u32) {
        let r = self.register(pointer);
        self.b.get(r);
        let held = self.register(pointer);
        self.placed_in(held);
        self.b.set(into);
    }

    // --- A loop that copies.

    /// The whole run of a copy loop ahead of its own code, where it is short, on pages that let
    /// it, not onto what it still reads, and the budget pays for every turn.
    pub fn copy_at_once(&mut self, block: &Block, index: usize) {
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
        let held = self.register(ESI);
        self.take_frames(held, bytes);
        let held = self.register(EDI);
        self.take_frames(held, bytes);
        self.b.op(op::OR);
        self.lead_of(EDI, ESI);
        self.b.i32(1).op(op::SUB).i32(7).op(op::LT_U).op(op::OR);
        self.branch_if(name::COPY_LOOP);
        self.copy_run(bytes, at, left, size);
        for r in [esi, edi] {
            self.b.get(r).get(bytes).op(op::ADD).set(r);
        }
        self.b.get(local::BUDGET).get(charge).op(op::SUB).set(local::BUDGET);
        // The flags as the last turn's compare leaves them.
        self.emit_apart(block, index, 1);
        self.branch(name::SELF_DONE + index as u32);
        self.close();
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
    fn copy_run(&mut self, bytes: u32, at: u32, left: u32, size: i32) {
        self.b.i32(0).set(at).get(bytes).set(left);
        self.open(name::STRING_WORDS, EMPTY);
        for k in 0..3 {
            self.b.get(left).i32(8).op(op::LT_U);
            self.branch_if(name::STRING_WORDS);
            if k < 2 {
                self.move_word(at, left);
            }
        }
        self.open_loop(name::STRING_PASS);
        self.move_word(at, left);
        self.b.get(left).i32(8).op(op::GE_U);
        self.branch_if(name::STRING_PASS);
        self.close();
        self.close();
        let mut step = 4;
        while step >= size {
            self.b.get(left).i32(step).op(op::AND);
            self.open_if(name::ANY, EMPTY);
            self.move_element(at, load_of(step as u8), store_of(step as u8));
            if step > 1 {
                self.b.get(at).i32(step).op(op::ADD).set(at);
            }
            self.close();
            step >>= 1;
        }
    }

    fn move_word(&mut self, at: u32, left: u32) {
        self.move_element(at, Access(0x29, 0), Access(0x37, 0));
        self.b.get(at).i32(8).op(op::ADD).set(at).get(left).i32(8).op(op::SUB).set(left);
    }

    fn move_element(&mut self, at: u32, load: Access, store: Access) {
        let [esi, edi] = [ESI, EDI].map(|r| self.register(r));
        let base = self.cfg.ram_base;
        self.b.get(edi).get(at).op(op::ADD);
        let held = self.register(ESI);
        self.arm_pointer(held);
        self.b.get(esi).get(at).op(op::ADD);
        self.load_guest(Access(load.0, 0), base);
        let held = self.register(EDI);
        self.arm_pointer(held);
        self.store_guest(Access(store.0, 0), base);
        self.armed = -1;
    }
}
