/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! x87_precise - what a module with nothing relaxed adds to the x87's code (`precise` in
//! `emit/x87.js`): the exceptions its operations raise, the NaN the processor chooses of two, C1,
//! and the record a NaN hunt reads.

use crate::body::{op, Access, EMPTY, LOAD, LOAD_I64, STORE, STORE_16, STORE_I64};
use crate::decode::Operand;
use crate::memory::PLAIN;
use crate::region::{local, name, Emitter};
use crate::x87::{f64s, i64s, status, Form, INFINITY, LOAD_F32, LOAD_F64, QUIET, STORE_F32};
use crate::body::STORE_F64;
use crate::places::nan_record::{self, ASKER, FAULT_REGION, ORDER};
use crate::x87_plan::c1_clear;

/// An event of a NaN hunt's record in the state page (`State::nan_first`): where its first
/// instruction lies and how often it came, and its place in the order of the first ones.
#[derive(Clone, Copy)]
pub struct Event {
    at: u32,
    order: u32,
}
const FAULT: Event = Event { at: nan_record::FAULT, order: nan_record::FAULT_ORDER };
const RESULT: Event = Event { at: nan_record::RESULT, order: nan_record::RESULT_ORDER };
const LOADED: Event = Event { at: nan_record::LOAD, order: nan_record::LOAD_ORDER };
const STORED: Event = Event { at: nan_record::STORE, order: nan_record::STORE_ORDER };

const TRUNC_SAT_64: [u8; 2] = [0xfc, 0x06];
const TRUNC_SAT_32: [u8; 2] = [0xfc, 0x02];
const F32_FROM_BITS: u8 = 0xbe;

/// How a load finds a signalling NaN.
#[derive(Clone, Copy, PartialEq)]
pub enum Signals {
    /// Of the value loaded, where it is a NaN at all.
    Quick,
    /// Its bits are looked at before it is a float.
    Checked,
    /// The operation it is for finds it.
    Left,
}

impl Emitter<'_> {
    // --- The record.

    /// Stores a word of the record: `push` pushes it.
    fn record_word(&mut self, at: u32, push: impl FnOnce(&mut Self)) {
        self.push_state();
        push(self);
        let offset = self.cfg.state + self.cfg.at().nan_first + at;
        self.b.at(STORE, offset);
    }

    fn count_up(&mut self, at: u32) {
        let offset = self.cfg.state + self.cfg.at().nan_first + at;
        self.push_state();
        self.push_state().at(LOAD, offset).i32(1).op(op::ADD).at(STORE, offset);
    }

    /// Notes an event at the current instruction, with `first` what is kept of the first.
    fn note_event(&mut self, event: Event, first: impl FnOnce(&mut Self)) {
        let eip = self.current().eip as i32;
        let base = self.cfg.state + self.cfg.at().nan_first;
        self.count_up(event.at + nan_record::COUNT);
        self.push_state().at(LOAD, base + event.at).op(op::EQZ).when(EMPTY);
        self.record_word(event.at, |e| { e.b.i32(eip); });
        self.count_up(ORDER);
        self.record_word(event.order, |e| { e.push_state().at(LOAD, base + ORDER); });
        first(self);
        self.b.end();
    }

    /// Notes the value on the stack where it is a NaN, with the address it was read from or goes
    /// to, and leaves it in a scratch local and on the stack.
    fn note_nan(&mut self, event: Event) -> u32 {
        let value = self.x87.scratch(2);
        self.b.tee(value).get(value).op(f64s::NE).when(EMPTY);
        self.note_event(event, |e| e.record_word(event.at + nan_record::ADDRESS, |e| { e.b.get(local::ADDR); }));
        self.b.end().get(value);
        value
    }

    /// Notes a stack fault: the region, the top it was entered at, the stack as it is.
    pub fn note_fault(&mut self) {
        let (entry, top) = (self.region.entry as i32, self.cfg.entry_top as i32);
        self.note_event(FAULT, |e| {
            e.record_word(FAULT_REGION, |e| { e.b.i32(entry); });
            e.record_word(nan_record::FAULT_ENTRY_TOP, |e| { e.b.i32(top); });
            e.record_word(nan_record::FAULT_EMPTY, |e| { e.b.get(local::X87_EMPTY); });
            e.record_word(nan_record::FAULT_TOP, |e| { e.b.get(local::X87_TOP); });
        });
    }

    /// Which instruction asks the helper of invalid operations.
    fn note_asker(&mut self) {
        let eip = self.current().eip as i32;
        self.record_word(ASKER, |e| { e.b.i32(eip); });
    }

    /// Pushes the place of an operand that is in none, of the memory's addresses.
    fn no_place(&mut self) {
        if self.cfg.memory64 { self.b.i64(0) } else { self.b.i32(0) };
    }

    /// Has the helper note a NaN made of numbers, its flag raised already.
    pub fn note_made(&mut self, a: u32, c: Option<u32>) {
        self.note_asker();
        self.push_operands(a, c);
        self.no_place();
        self.b.i32(0).call(self.cfg.x87_invalid).drop();
    }

    fn push_operands(&mut self, a: u32, c: Option<u32>) {
        self.b.get(a);
        match c {
            Some(c) => self.b.get(c),
            None => self.b.f64(0.0),
        };
    }

    // --- The status word.

    pub fn clear_c1(&mut self) {
        if self.cfg.precise && !c1_clear(self.x87.stack) {
            self.b.get(local::X87_STATUS).i32(!status::C1).op(op::AND).set(local::X87_STATUS);
        }
    }

    /// Raises the invalid operation where the i32 on the stack is not zero.
    fn invalid_if(&mut self) {
        self.open_guard(name::ANY);
        self.set_status(status::IE);
        self.close();
    }

    /// Whether either local is a NaN with its quiet bit clear.
    fn push_signalling(&mut self, a: u32, c: u32) {
        for held in [a, c] {
            self.b.get(held).get(held).op(f64s::NE).get(held).op(f64s::BITS).long(QUIET)
                .op(i64s::AND).op(i64s::EQZ).op(op::AND);
        }
        self.b.op(op::OR);
    }

    /// `fcomi`'s invalid operation: unordered, in t1, and for `fucomi` by a signalling NaN;
    /// C1 cleared.
    pub fn compare_invalid(&mut self, a: u32, c: u32, ordered: bool) {
        self.b.get(local::T1);
        if !ordered {
            self.push_signalling(a, c);
            self.b.op(op::AND);
        }
        self.invalid_if();
        self.b.get(local::X87_STATUS).i32(!status::C1).op(op::AND).set(local::X87_STATUS);
    }

    /// C3, C2 and C0 of a compare, past the bits cleared, and its invalid operation.
    pub fn condition_bits_precise(&mut self, cx: &Form, a: u32, c: u32, ordered: bool) {
        use status::{C0, C2, C3, IE};
        self.b.get(a).get(a).op(f64s::NE).get(c).get(c).op(f64s::NE).op(op::OR);
        self.push_fault(cx);
        self.b.op(op::OR).set(local::T1).get(local::T1);
        self.open_guard(name::ANY);
        self.set_status(C3 | C2 | C0);
        if ordered {
            self.set_status(IE);
        } else {
            self.push_signalling(a, c);
            self.invalid_if();
        }
        self.b.otherwise();
        self.b.get(a).get(c).op(f64s::EQ).i32(C3).op(op::MUL);
        self.b.get(a).get(c).op(f64s::LT).i32(C0).op(op::MUL);
        self.b.op(op::OR).get(local::X87_STATUS).op(op::OR).set(local::X87_STATUS);
        self.close();
    }

    /// A division of a finite number by zero, the operands not at fault.
    pub fn divide_by_zero(&mut self, cx: &Form, a: u32, c: u32) {
        self.b.get(c).f64(0.0).op(f64s::EQ).get(a).f64(0.0).op(f64s::NE);
        self.b.get(a).op(f64s::ABS).f64(f64::INFINITY).op(f64s::LT).op(op::AND).op(op::AND);
        if !cx.clear {
            self.b.get(local::T1).op(op::EQZ).op(op::AND);
        }
        self.open_if(name::ANY, EMPTY);
        self.set_status(status::ZE);
        self.close();
    }

    /// `fyl2x` of zero, by a finite number that is not.
    pub fn logarithm_of_zero(&mut self, cx: &Form, value: u32, by: u32) {
        self.b.get(value).f64(0.0).op(f64s::EQ);
        self.b.get(by).op(f64s::ABS).f64(f64::INFINITY).op(f64s::LT).op(op::AND);
        self.b.get(by).f64(0.0).op(f64s::NE).op(op::AND);
        self.push_fault(cx);
        self.b.op(op::EQZ).op(op::AND);
        self.open_if(name::ANY, EMPTY);
        self.set_status(status::ZE);
        self.close();
    }

    // --- A result.

    /// The result on the stack: a NaN of two chosen as the processor does, one made given its
    /// sign, the invalid operation raised. `memory`: the operand loaded with no look of its own.
    pub fn host_nan_precise(&mut self, a: u32, c: Option<u32>, memory: Option<&Operand>) {
        let value = self.x87.scratch(2);
        self.b.set(value).get(value).get(value).op(f64s::NE);
        self.open_guard(name::ANY);
        self.note_event(RESULT, |_| {});
        if let Some(c) = c {
            self.two_nan(a, c, value);
        }
        if !self.cfg.signs_nan {
            // The rare branch as one call: what it does inline is dear beside the compare.
            self.note_asker();
            self.push_operands(a, c);
            match memory {
                Some(memory) => {
                    self.b.get(local::ADDR);
                    self.placed_address();
                    self.b.i32(memory.size as i32);
                }
                None => {
                    self.no_place();
                    self.b.i32(0);
                }
            }
            self.b.call(self.cfg.x87_invalid).get(local::X87_STATUS).op(op::OR)
                .set(local::X87_STATUS);
            self.close();
            self.b.get(value);
            return;
        }
        if let Some(memory) = memory {
            self.push_signalling_at(memory.size);
            self.invalid_if();
        }
        self.b.i32(0);
        for held in [Some(a), c].into_iter().flatten() {
            self.b.get(held).op(f64s::BITS).long(i64::MAX).op(i64s::AND).long(INFINITY + 1)
                .op(i64s::SUB).long(QUIET - 1).op(i64s::LT_U).op(op::OR);
        }
        self.invalid_if();
        self.b.i32(1).get(a).get(a).op(f64s::EQ).op(op::AND);
        if let Some(c) = c {
            self.b.get(c).get(c).op(f64s::EQ).op(op::AND);
        }
        self.open_guard(name::ANY);
        self.b.get(value).f64(-1.0).op(f64s::COPYSIGN).set(value);
        self.set_status(status::IE);
        self.note_made(a, c);
        self.close();
        self.close();
        self.b.get(value);
    }

    /// The double on the stack to 24 bits in its own bits, an infinity and a NaN as they are.
    pub fn round_single_precise(&mut self) {
        use local::T64;
        self.b.op(f64s::BITS).set(T64).get(T64);
        self.b.get(T64).get(T64).i64(29).op(i64s::SHR_U).i64(1).op(i64s::AND).op(i64s::ADD)
            .i64(0x0fffffff).op(i64s::ADD).i64(-0x20000000).op(i64s::AND);
        self.b.get(T64).long(INFINITY).op(i64s::AND).long(INFINITY).op(i64s::EQ).op(op::SELECT)
            .op(f64s::FROM_BITS);
    }

    // --- Memory.

    /// Whether the float at the address local is a signalling NaN.
    fn push_signalling_at(&mut self, size: u8) {
        let ram = self.cfg.ram_base;
        self.b.get(local::ADDR);
        if size == 4 {
            self.load_guest(LOAD, ram);
            self.b.i32(0x7fc00000).op(op::AND).i32(0x7f800000).op(op::EQ).get(local::ADDR);
            self.load_guest(LOAD, ram);
            self.b.i32(0x3fffff).op(op::AND).i32(0).op(op::NE).op(op::AND);
            return;
        }
        self.load_guest(LOAD_I64, ram);
        self.b.long(INFINITY | QUIET).op(i64s::AND).long(INFINITY).op(i64s::EQ).get(local::ADDR);
        self.load_guest(LOAD_I64, ram);
        self.b.long(QUIET - 1).op(i64s::AND).i64(0).op(i64s::NE).op(op::AND);
    }

    /// Pushes the float an operand names, a signalling NaN made quiet and told.
    pub fn load_float_precise(&mut self, src: &Operand, how: Signals) {
        self.prepare(src, PLAIN);
        if src.size == 10 {
            self.b.get(local::ADDR);
            self.placed_address();
            self.b.call(self.cfg.f80_to_f64);
        } else if how == Signals::Checked {
            self.load_checked(src);
        } else {
            let offset = self.access_address(src);
            self.load_guest(if src.size == 4 { LOAD_F32 } else { LOAD_F64 }, offset);
            if src.size == 4 {
                self.b.op(f64s::PROMOTE);
            }
            if how == Signals::Quick {
                self.quiet_loaded(src);
            }
        }
        self.note_nan(LOADED);
    }

    fn quiet_loaded(&mut self, src: &Operand) {
        let value = self.x87.scratch(2);
        self.b.tee(value).get(value).op(f64s::NE);
        self.open_guard(name::ANY);
        self.push_signalling_at(src.size);
        self.open_guard(name::ANY);
        self.set_status(status::IE);
        if src.size == 8 {
            self.quiet(value);
        }
        self.close();
        self.close();
        self.b.get(value);
    }

    fn quiet(&mut self, value: u32) {
        self.b.get(value).op(f64s::BITS).long(QUIET).op(i64s::OR).op(f64s::FROM_BITS).set(value);
    }

    fn load_checked(&mut self, src: &Operand) {
        use local::{ADDR, T2, T64};
        let ram = self.cfg.ram_base;
        self.b.get(ADDR);
        if src.size == 4 {
            self.load_guest(LOAD, ram);
            self.b.set(T2).get(T2).i32(0x7fc00000).op(op::AND).i32(0x7f800000).op(op::EQ);
            self.open_guard(name::ANY);
            self.b.get(T2).i32(0x3fffff).op(op::AND);
            self.open_guard(name::ANY);
            self.set_status(status::IE);
            self.b.get(T2).i32(0x400000).op(op::OR).set(T2);
        } else {
            self.load_guest(LOAD_I64, ram);
            self.b.set(T64).get(T64).long(INFINITY | QUIET).op(i64s::AND).long(INFINITY)
                .op(i64s::EQ);
            self.open_guard(name::ANY);
            self.b.get(T64).long(QUIET - 1).op(i64s::AND).i64(0).op(i64s::NE);
            self.open_guard(name::ANY);
            self.set_status(status::IE);
            self.b.get(T64).long(QUIET).op(i64s::OR).set(T64);
        }
        self.close();
        self.close();
        if src.size == 4 {
            self.b.get(T2).op(F32_FROM_BITS).op(f64s::PROMOTE);
        } else {
            self.b.get(T64).op(f64s::FROM_BITS);
        }
    }

    /// Stores the top, the store looked at already: a signalling NaN goes out quiet, a number too
    /// small for a single underflows.
    pub fn store_top_precise(&mut self, cx: &Form, dst: &Operand) {
        let top = self.st(cx, 0);
        self.b.get(top);
        self.or_indefinite(cx);
        // Noted, the value is read again from the scratch.
        self.note_nan(STORED);
        if dst.size == 10 {
            self.b.get(local::ADDR);
            self.placed_address();
            self.b.call(self.cfg.f64_to_f80);
            return;
        }
        let value = self.x87.scratch(0);
        self.b.set(value);
        self.push_signals(value);
        self.open_guard(name::ANY);
        self.set_status(status::IE);
        self.quiet(value);
        self.close();
        if dst.size == 8 {
            let offset = self.access_address(dst);
            self.b.get(value);
            self.store_guest(STORE_F64, offset);
            return;
        }
        // The JavaScript writes the local onto itself here.
        self.b.get(value).set(value);
        self.b.get(value).op(f64s::ABS).f64(f32::MIN_POSITIVE as f64).op(f64s::LT);
        self.b.get(value).f64(0.0).op(f64s::NE).op(op::AND);
        self.open_guard(name::ANY);
        self.set_status(status::UE);
        self.close();
        self.b.get(local::ADDR).get(value).op(f64s::DEMOTE);
        self.store_guest(STORE_F32, self.cfg.ram_base);
    }

    /// Stores an integral double, the access tested: out of range the indefinite, and invalid.
    pub fn store_integral_precise(&mut self, dst: &Operand, rounded: u32) {
        let ram = self.cfg.ram_base;
        let limit = (1u64 << (8 * dst.size as u32 - 1)) as f64;
        let access: Access = match dst.size {
            2 => STORE_16,
            4 => STORE,
            _ => STORE_I64,
        };
        self.b.get(rounded).f64(-limit).op(f64s::GE).get(rounded).f64(limit).op(f64s::LT)
            .op(op::AND).op(op::EQZ);
        self.open_guard(name::ANY);
        self.set_status(status::IE);
        self.b.get(local::ADDR);
        match dst.size {
            2 => self.b.i32(0x8000),
            4 => self.b.i32(i32::MIN),
            _ => self.b.long(i64::MIN),
        };
        self.store_guest(access, ram);
        self.b.otherwise();
        self.b.get(local::ADDR).get(rounded)
            .raw(if dst.size == 8 { &TRUNC_SAT_64 } else { &TRUNC_SAT_32 });
        self.store_guest(access, ram);
        self.close();
    }
}
