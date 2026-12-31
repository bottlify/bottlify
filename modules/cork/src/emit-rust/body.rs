/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! body - one function's code as it is written (`wasm/encoder.js`, `Body`): the bytes, the
//! peepholes over the last ones, the branch hints, the calls and the locals used.

use crate::arena::{Arena, Vek, T};
use crate::roster::Roster;

pub const I32: u8 = 0x7f;
pub const I64: u8 = 0x7e;
pub const F32: u8 = 0x7d;
pub const F64: u8 = 0x7c;
pub const V128: u8 = 0x7b;
pub const EMPTY: u8 = 0x40;

/// The opcodes the slice writes.
pub mod op {
    pub const EQZ: u8 = 0x45;
    pub const EQ: u8 = 0x46;
    pub const NE: u8 = 0x47;
    pub const LT_S: u8 = 0x48;
    pub const LT_U: u8 = 0x49;
    pub const GT_S: u8 = 0x4a;
    pub const GT_U: u8 = 0x4b;
    pub const LE_S: u8 = 0x4c;
    pub const LE_U: u8 = 0x4d;
    pub const GE_S: u8 = 0x4e;
    pub const GE_U: u8 = 0x4f;
    pub const CLZ: u8 = 0x67;
    pub const CTZ: u8 = 0x68;
    pub const POPCNT: u8 = 0x69;
    pub const ADD: u8 = 0x6a;
    pub const SUB: u8 = 0x6b;
    pub const MUL: u8 = 0x6c;
    pub const DIV_S: u8 = 0x6d;
    pub const DIV_U: u8 = 0x6e;
    pub const REM_S: u8 = 0x6f;
    pub const REM_U: u8 = 0x70;
    pub const AND: u8 = 0x71;
    pub const OR: u8 = 0x72;
    pub const XOR: u8 = 0x73;
    pub const SHL: u8 = 0x74;
    pub const SHR_S: u8 = 0x75;
    pub const SHR_U: u8 = 0x76;
    pub const ROTL: u8 = 0x77;
    pub const ROTR: u8 = 0x78;
    pub const EXTEND8_S: u8 = 0xc0;
    pub const EXTEND16_S: u8 = 0xc1;
    pub const SELECT: u8 = 0x1b;
    pub const EQZ_64: u8 = 0x50;
    pub const EQ_64: u8 = 0x51;
    pub const NE_64: u8 = 0x52;
    pub const LT_U_64: u8 = 0x54;
    pub const GT_U_64: u8 = 0x56;
    pub const GE_U_64: u8 = 0x5a;
    pub const LT_S_64: u8 = 0x53;
    pub const GT_S_64: u8 = 0x55;
    pub const LE_S_64: u8 = 0x57;
    pub const LE_U_64: u8 = 0x58;
    pub const GE_S_64: u8 = 0x59;
    pub const CLZ_64: u8 = 0x79;
    pub const CTZ_64: u8 = 0x7a;
    pub const POPCNT_64: u8 = 0x7b;
    pub const ADD_64: u8 = 0x7c;
    pub const SUB_64: u8 = 0x7d;
    pub const MUL_64: u8 = 0x7e;
    pub const DIV_S_64: u8 = 0x7f;
    pub const DIV_U_64: u8 = 0x80;
    pub const REM_S_64: u8 = 0x81;
    pub const REM_U_64: u8 = 0x82;
    pub const AND_64: u8 = 0x83;
    pub const OR_64: u8 = 0x84;
    pub const XOR_64: u8 = 0x85;
    pub const SHL_64: u8 = 0x86;
    pub const SHR_S_64: u8 = 0x87;
    pub const SHR_U_64: u8 = 0x88;
    pub const ROTL_64: u8 = 0x89;
    pub const ROTR_64: u8 = 0x8a;
    pub const WRAP: u8 = 0xa7;
    pub const EXTEND_S: u8 = 0xac;
    pub const EXTEND_U: u8 = 0xad;
}

/// A load or a store: its opcode and its natural alignment.
#[derive(Clone, Copy)]
pub struct Access(pub u8, pub u8);
pub const LOAD: Access = Access(0x28, 2);
pub const LOAD_8U: Access = Access(0x2d, 0);
pub const LOAD_16U: Access = Access(0x2f, 1);
pub const LOAD_I64: Access = Access(0x29, 3);
pub const LOAD_F64: Access = Access(0x2b, 3);
pub const STORE: Access = Access(0x36, 2);
pub const STORE_8: Access = Access(0x3a, 0);
pub const STORE_16: Access = Access(0x3b, 1);
pub const STORE_I64: Access = Access(0x37, 3);
pub const STORE_F64: Access = Access(0x39, 3);

pub fn leb_length(value: u32) -> usize {
    match value {
        0..=0x7f => 1,
        0x80..=0x3fff => 2,
        0x4000..=0x1fffff => 3,
        0x200000..=0xfffffff => 4,
        _ => 5,
    }
}

/// The number at the start of `bytes`.
pub fn number(bytes: &[u8]) -> u32 {
    let (mut value, mut at) = (0, 0);
    loop {
        value |= (bytes[at] as u32 & 0x7f) << (7 * at);
        if bytes[at] < 0x80 {
            return value;
        }
        at += 1;
    }
}

pub fn signed_length(low: i32, high: i32) -> usize {
    let sign = high >> 31;
    let bits = if high == sign { 32 - (low ^ sign).leading_zeros() }
        else { 64 - (high ^ sign).leading_zeros() };
    1 + bits as usize / 7
}

/// Where a branch table's cases end, the fallback's own left out.
pub fn table_end(depths: &[i32], fallback: i32) -> usize {
    let mut end = depths.len();
    while end > 0 && depths[end - 1] == fallback {
        end -= 1;
    }
    end
}

/// Where they start, where leaving the first out is worth the subtraction.
pub fn table_start(depths: &[i32], fallback: i32, end: usize) -> usize {
    let mut first = 0;
    while first < end && depths[first] == fallback {
        first += 1;
    }
    if first > 4 { first } else { 0 }
}

/// A bit for each place in a body.
#[derive(Clone, Copy)]
pub struct Marks(T<u64>);

impl Marks {
    const NONE: Marks = Marks(T::none());

    fn new(arena: &mut Arena, places: usize) -> Self {
        // One word more than the places have: what is taken over may reach into it.
        Marks(arena.table(places / 64 + 2, 0))
    }

    #[inline(always)]
    fn mark(&mut self, place: usize) {
        self.0[place / 64] |= 1 << (place % 64);
    }

    fn clear(&mut self, place: usize) {
        self.0[place / 64] &= !(1 << (place % 64));
    }

    /// Those of `other` over `count` places from `from`, at `to`, where there are none yet.
    fn take(&mut self, other: &Marks, from: usize, count: usize, to: usize) {
        let mut done = 0;
        while done < count {
            let (word, bit) = ((from + done) / 64, (from + done) % 64);
            let some = (count - done).min(64 - bit);
            let marks = other.0[word] >> bit & (u64::MAX >> (64 - some));
            let (at, shift) = ((to + done) / 64, (to + done) % 64);
            self.0[at] |= marks << shift;
            self.0[at + 1] |= (marks >> 1) >> (63 - shift);
            done += some;
        }
    }

    /// Each place marked below `end`, in order.
    #[inline(always)]
    pub fn each(&self, end: usize, mut then: impl FnMut(usize)) {
        for (k, &word) in self.0.items()[..end / 64 + 1].iter().enumerate() {
            let mut left = word;
            while left != 0 {
                then(64 * k + left.trailing_zeros() as usize);
                left &= left - 1;
            }
        }
    }
}

/// The words of the locals a function may have, two bits each: read, written.
const TOUCHED: usize = 64;

/// Where a process's range lies, as a memory64's body reads it.
#[derive(Clone, Copy)]
pub enum RangeAt {
    Local(u32),
    Global(u32),
}

/// A memory64's: every access takes an i64 address. The code's own stay i32 and are widened as each
/// access is made, from where the range lies where they are offsets from it.
#[derive(Clone, Copy)]
pub struct Wide {
    /// What the values over an address are parked in.
    pub roster: Roster,
    pub range: Option<RangeAt>,
}

#[derive(Clone, Copy)]
pub struct Body {
    pub bytes: T<u8>,
    pub size: usize,
    span_start: usize,
    span_hint: usize,
    span_call: usize,
    /// Past the last `local.set`, whose local and constant follow: a read right after it is a tee.
    set_end: usize,
    set_local: u32,
    set_constant: Option<(i32, bool)>,
    constant_end: usize,
    constant: Option<(i32, bool)>,
    /// The last push that can be lifted from under what follows.
    push_at: usize,
    push_end: usize,
    if_end: usize,
    leap_end: usize,
    leap_depth: u32,
    pub depth: u32,
    touched: T<u64>,
    /// A bit a byte of the code: a local's number begins there.
    pub named: Marks,
    /// By local, how often the code and its draft name it.
    pub times: T<u32>,
    /// What the block being written writes, and what it reads before it writes it: a word of
    /// the emitter's each, or none. `must` is what every way through the segment writes.
    pub written: T<Locals>,
    pub exposed: T<Locals>,
    pub must: Locals,
    /// The depth at which a write is on every way, or `NOWHERE` outside a segment.
    pub must_depth: u32,
    /// Reads where the process's range lies.
    pub ranged: bool,
    pub wide: Option<Wide>,
    pub hints: Vek<u32>,
    pub calls: Vek<u32>,
}

/// A set of a function's first locals: those with a place in the state block are among them.
pub type Locals = u128;

pub fn bit(local: u32) -> Locals {
    if local < Locals::BITS { 1 << local } else { 0 }
}

/// No place in a body.
const NOWHERE: usize = usize::MAX;

impl Body {
    pub const fn none() -> Self {
        Body {
            bytes: T::none(), size: 0, span_start: 0, span_hint: 0, span_call: 0,
            set_end: NOWHERE, set_local: 0, set_constant: None, constant_end: NOWHERE,
            constant: None, push_at: 0, push_end: NOWHERE, if_end: NOWHERE, leap_end: NOWHERE,
            leap_depth: 0, depth: 0, touched: T::none(), named: Marks::NONE, times: T::none(), written: T::none(), exposed: T::none(),
            must: 0, must_depth: u32::MAX, ranged: false, wide: None,
            hints: Vek::none(), calls: Vek::none(),
        }
    }

    /// Plain bytes to write to, no function's code.
    pub fn over(bytes: T<u8>) -> Self {
        Body { bytes, ..Body::none() }
    }

    pub fn new(arena: &mut Arena, room: usize, marks: usize) -> Self {
        let bytes = arena.room(room);
        let times = arena.table(TOUCHED * 32, 0);
        Body::with(arena, bytes, marks, times)
    }

    /// A body its draft, `self`, is written over into, `room` bytes at most. Where the draft's
    /// own room is as large the two share it, the draft moved to the end: `span` sees to it that
    /// what is written never passes what is still to be read.
    pub fn follow(&mut self, arena: &mut Arena, room: usize, marks: usize) -> Self {
        if room > self.bytes.len() {
            let bytes = arena.room(room);
            return Body { wide: self.wide, ..Body::with(arena, bytes, marks, self.times) };
        }
        let from = room - self.size;
        self.bytes.items_mut().copy_within(..self.size, from);
        let shared = self.bytes.part(0, room);
        self.bytes = self.bytes.part(from, self.size);
        Body { wide: self.wide, ..Body::with(arena, shared, marks, self.times) }
    }

    fn with(arena: &mut Arena, bytes: T<u8>, marks: usize, times: T<u32>) -> Self {
        Body {
            bytes,
            touched: arena.table(TOUCHED, 0),
            named: Marks::new(arena, bytes.len()),
            times,
            hints: arena.list(marks),
            calls: arena.list(marks),
            ..Body::none()
        }
    }

    /// The size, as a place something is put at later: no peephole reaches over it.
    pub fn place(&mut self) -> usize {
        self.set_end = NOWHERE;
        self.push_end = NOWHERE;
        self.if_end = NOWHERE;
        self.leap_end = NOWHERE;
        self.size
    }

    pub fn uses(&self, local: u32) -> bool {
        self.touched[local >> 5] >> ((local & 31) * 2) & 1 != 0
    }

    pub fn writes(&self, local: u32) -> bool {
        self.touched[local >> 5] >> ((local & 31) * 2) & 2 != 0
    }

    /// `how` 1 for a read, 3 for a write.
    #[inline(always)]
    pub fn touch(&mut self, local: u32, how: u64) {
        self.touched[local >> 5] |= how << ((local & 31) * 2);
        if how == 3 {
            if self.written.len() > 0 {
                self.written[0] |= bit(local);
            }
            if self.depth == self.must_depth {
                self.must |= bit(local);
            }
        } else if self.must_depth != u32::MAX && self.must & bit(local) == 0 {
            self.exposed[0] |= bit(local);
        }
    }

    pub fn unlikely(&mut self) -> &mut Self {
        self.hints.push(self.size as u32);
        self
    }

    #[inline(always)]
    pub fn byte(&mut self, value: u8) -> &mut Self {
        if self.size == self.bytes.len() {
            crate::out_of_room();
        }
        self.bytes[self.size] = value;
        self.size += 1;
        self
    }

    #[inline(always)]
    pub fn op(&mut self, value: u8) -> &mut Self {
        self.byte(value)
    }

    pub fn u32(&mut self, mut value: u32) -> &mut Self {
        while value >= 0x80 {
            self.byte(value as u8 | 0x80);
            value >>= 7;
        }
        self.byte(value as u8)
    }

    pub fn s32(&mut self, mut value: i32) -> &mut Self {
        loop {
            let byte = value as u8 & 0x7f;
            value >>= 7;
            if value == 0 && byte & 0x40 == 0 || value == -1 && byte & 0x40 != 0 {
                return self.byte(byte);
            }
            self.byte(byte | 0x80);
        }
    }

    pub fn raw(&mut self, bytes: &[u8]) -> &mut Self {
        if self.size + bytes.len() > self.bytes.len() {
            crate::out_of_room();
        }
        self.bytes.items_mut()[self.size..self.size + bytes.len()].copy_from_slice(bytes);
        self.size += bytes.len();
        self
    }

    /// Bytes that may lie further on in this body's own room (`follow`).
    fn take(&mut self, from: T<u8>) {
        let passed = self.bytes.part(0, self.size).holds(from);
        if passed || self.size + from.len() > self.bytes.len() {
            crate::out_of_room();
        }
        self.bytes.put(self.size, from);
        self.size += from.len();
    }

    /// Takes what `source` holds from where the last one ended to `end`, its hints and calls with
    /// it.
    pub fn span(&mut self, source: &mut Body, end: usize) {
        let start = source.span_start;
        let shift = self.size.wrapping_sub(start);
        self.named.take(&source.named, start, end - start, self.size);
        self.take(source.bytes.part(start, end - start));
        while source.span_hint < source.hints.n && (source.hints[source.span_hint] as usize) < end {
            self.hints.push(source.hints[source.span_hint].wrapping_add(shift as u32));
            source.span_hint += 1;
        }
        while source.span_call < source.calls.n && (source.calls[source.span_call] as usize) < end {
            self.calls.push(source.calls[source.span_call].wrapping_add(shift as u32));
            source.span_call += 1;
        }
        source.span_start = end;
        self.ranged |= source.ranged;
        self.place();
        self.constant_end = NOWHERE;
    }

    pub fn block(&mut self, kind: u8) -> &mut Self {
        self.depth += 1;
        self.byte(0x02).byte(kind)
    }

    pub fn loops(&mut self) -> &mut Self {
        self.depth += 1;
        self.byte(0x03).byte(EMPTY)
    }

    pub fn when(&mut self, kind: u8) -> &mut Self {
        self.depth += 1;
        self.byte(0x04).byte(kind);
        self.if_end = if kind == EMPTY { self.size } else { NOWHERE };
        self
    }

    pub fn otherwise(&mut self) -> &mut Self {
        self.byte(0x05)
    }

    pub fn end(&mut self) -> &mut Self {
        self.depth -= 1;
        if self.leap_end == self.size {
            // An `if` of a branch alone is a `br_if`.
            self.size = self.if_end - 2;
            self.leap_end = NOWHERE;
            self.if_end = NOWHERE;
            return self.br_if(self.leap_depth - 1);
        }
        self.byte(0x0b)
    }

    pub fn br(&mut self, depth: u32) -> &mut Self {
        let alone = self.if_end == self.size && depth > 0;
        self.byte(0x0c).u32(depth);
        self.leap_end = if alone { self.size } else { NOWHERE };
        self.leap_depth = depth;
        self
    }

    pub fn br_if(&mut self, depth: u32) -> &mut Self {
        self.byte(0x0d).u32(depth)
    }

    pub fn br_table(&mut self, depths: &[i32], fallback: i32) -> &mut Self {
        let end = table_end(depths, fallback);
        let first = table_start(depths, fallback, end);
        if first > 0 {
            self.i32(first as i32).byte(op::SUB);
        }
        self.byte(0x0e).u32((end - first) as u32);
        for &depth in &depths[first..end] {
            self.u32(depth as u32);
        }
        self.u32(fallback as u32)
    }

    pub fn call(&mut self, function: u32) -> &mut Self {
        self.byte(0x10);
        self.calls.push(self.size as u32);
        self.u32(function)
    }

    pub fn return_call(&mut self, function: u32) -> &mut Self {
        self.byte(0x12);
        self.calls.push(self.size as u32);
        self.u32(function)
    }

    pub fn drop(&mut self) -> &mut Self {
        self.byte(0x1a)
    }

    pub fn get(&mut self, local: u32) -> &mut Self {
        self.touch(local, 1);
        if self.set_end == self.size && self.set_local == local {
            self.bytes[self.size - leb_length(local) - 1] = 0x22;
            self.set_end = NOWHERE;
            return self;
        }
        self.push_at = self.size;
        self.name(0x20, local);
        self.push_end = self.size;
        self
    }

    pub fn set(&mut self, local: u32) -> &mut Self {
        self.touch(local, 3);
        self.set_constant = if self.constant_end == self.size { self.constant } else { None };
        self.name(0x21, local);
        self.set_end = self.size;
        self.set_local = local;
        self
    }

    pub fn tee(&mut self, local: u32) -> &mut Self {
        self.touch(local, 3);
        self.name(0x22, local)
    }

    #[inline(always)]
    fn name(&mut self, opcode: u8, local: u32) -> &mut Self {
        self.byte(opcode);
        self.named.mark(self.size);
        self.times[local] += 1;
        self.u32(local)
    }

    /// Takes the last push off, where it is the last thing written: its bytes and how many.
    pub fn lift(&mut self) -> ([u8; 6], usize) {
        let mut out = [0; 6];
        if self.push_end != self.size {
            return (out, 0);
        }
        let count = self.size - self.push_at;
        out[..count].copy_from_slice(&self.bytes.items()[self.push_at..self.size]);
        self.size = self.push_at;
        if out[0] == 0x20 {
            self.named.clear(self.size + 1);
            self.times[number(&out[1..])] -= 1;
        }
        self.set_end = NOWHERE;
        self.constant_end = NOWHERE;
        self.push_end = NOWHERE;
        (out, count)
    }

    /// A push taken off, written again.
    pub fn put_back(&mut self, (push, count): ([u8; 6], usize)) {
        if count > 0 && push[0] == 0x20 {
            self.named.mark(self.size + 1);
            self.times[number(&push[1..])] += 1;
        }
        self.raw(&push[..count]);
    }

    /// The value of a global.
    pub fn global_get(&mut self, global: u32) -> &mut Self {
        self.byte(0x23).u32(global)
    }

    pub fn leave(&mut self) -> &mut Self {
        self.byte(0x0f)
    }

    pub fn global_set(&mut self, global: u32) -> &mut Self {
        self.byte(0x24).u32(global)
    }

    /// An access at the i32 address on the stack, under the value where it stores one.
    pub fn at(&mut self, access: Access, offset: u32) -> &mut Self {
        self.widen(match access.0 {
            0x37 | 0x3c..=0x3e => Some(I64),
            0x38 => Some(F32),
            0x39 => Some(F64),
            0x36 | 0x3a | 0x3b => Some(I32),
            _ => None,
        }, false);
        self.at_place(access, offset)
    }

    /// Makes the i32 address on the stack a memory64's, under a value of a type, or `twice` two.
    pub fn widen(&mut self, above: Option<u8>, twice: bool) -> &mut Self {
        let Some(Wide { mut roster, range }) = self.wide else { return self };
        let top = above.map(|kind| roster.scratch(kind, false));
        let under = above.filter(|_| twice).map(|kind| roster.scratch(kind, true));
        for held in [top, under].into_iter().flatten() {
            self.set(held);
        }
        self.byte(op::EXTEND_U);
        if let Some(range) = range {
            self.ranged = true;
            match range {
                RangeAt::Local(local) => self.get(local),
                RangeAt::Global(global) => self.global_get(global),
            }.byte(op::ADD_64);
        }
        for held in [under, top].into_iter().flatten() {
            self.get(held);
        }
        self
    }

    /// `memory.copy` of the places and the i32 length on the stack.
    pub fn copy_bytes(&mut self) -> &mut Self {
        self.widen_length().raw(&[0xfc, 0x0a, 0, 0])
    }

    /// `memory.fill` of the place, the byte and the i32 length on the stack.
    pub fn fill_bytes(&mut self) -> &mut Self {
        self.widen_length().raw(&[0xfc, 0x0b, 0])
    }

    fn widen_length(&mut self) -> &mut Self {
        if self.wide.is_some() { self.byte(op::EXTEND_U) } else { self }
    }

    /// The same at an address that is the memory's already.
    pub fn at_place(&mut self, Access(opcode, align): Access, offset: u32) -> &mut Self {
        self.byte(opcode).u32(align as u32).u32(offset)
    }

    /// A constant just stored is teed rather than written again.
    fn tees(&mut self, constant: (i32, bool)) -> bool {
        let fused = self.set_end == self.size && self.set_constant == Some(constant);
        if fused {
            self.bytes[self.size - leb_length(self.set_local) - 1] = 0x22;
            self.set_end = NOWHERE;
        }
        self.constant = Some(constant);
        fused
    }

    fn constant(&mut self, opcode: u8, value: i32) -> &mut Self {
        if !self.tees((value, opcode == 0x42)) {
            self.push_at = self.size;
            self.byte(opcode).s32(value);
            self.push_end = self.size;
        }
        self.constant_end = self.size;
        self
    }

    pub fn i32(&mut self, value: i32) -> &mut Self {
        self.constant(0x41, value)
    }

    pub fn i64(&mut self, value: i32) -> &mut Self {
        self.constant(0x42, value)
    }

    /// An `i64.const` of two words, which no peephole knows.
    pub fn i64_parts(&mut self, low: i32, high: i32) -> &mut Self {
        let mut rest = (high as i64) << 32 | low as u32 as i64;
        self.byte(0x42);
        for _ in 1..signed_length(low, high) {
            self.byte(rest as u8 | 0x80);
            rest >>= 7;
        }
        self.byte(rest as u8 & 0x7f)
    }

    /// An `i64.const` of any value.
    pub fn long(&mut self, value: i64) -> &mut Self {
        match i32::try_from(value) {
            Ok(value) => self.i64(value),
            _ => self.i64_parts(value as i32, (value >> 32) as i32),
        }
    }

    pub fn f32(&mut self, value: f32) -> &mut Self {
        self.byte(0x43).raw(&value.to_bits().to_le_bytes())
    }

    pub fn f64(&mut self, value: f64) -> &mut Self {
        self.byte(0x44).raw(&value.to_bits().to_le_bytes())
    }

    /// A vector operation, by its number after the prefix.
    pub fn simd(&mut self, opcode: u32) -> &mut Self {
        self.byte(0xfd).u32(opcode)
    }

    /// One on a lane.
    pub fn lane(&mut self, opcode: u32, lane: u8) -> &mut Self {
        self.simd(opcode).byte(lane)
    }

    /// The bytes of two vectors by their numbers, 16 on the second's.
    pub fn shuffle(&mut self, bytes: &[u8; 16]) -> &mut Self {
        self.simd(13).raw(bytes)
    }

    pub fn v128(&mut self, bytes: &[u8; 16]) -> &mut Self {
        self.simd(12).raw(bytes)
    }

    /// A vector's load or store, or a lane's, at the i32 address on the stack.
    pub fn vector(&mut self, opcode: u32, align: u32, offset: u32, lane: Option<u8>)
        -> &mut Self
    {
        let above = lane.is_some() || opcode == crate::tables::simd::STORE;
        self.widen(above.then_some(V128), false);
        self.vector_place(opcode, align, offset, lane)
    }

    /// The same at an address that is the memory's already.
    pub fn vector_place(&mut self, opcode: u32, align: u32, offset: u32, lane: Option<u8>)
        -> &mut Self
    {
        self.simd(opcode).u32(align).u32(offset);
        match lane {
            Some(lane) => self.byte(lane),
            None => self,
        }
    }
}
