/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! simd - SSE's instructions (`emit/simd.js`): the vector registers' locals, the low lanes held
//! apart from them, the moves, the float arithmetic and the conversions. The packed integers and
//! the shuffles are `packed.rs`.

use crate::body::{op, Access, EMPTY, F32, F64, V128, STORE_F64};
use crate::decode::{Ins, Operand, ARITH_FLAGS, MEM, MM, XMM};
use crate::flags::{self, Record};
use crate::memory::{Options, PLAIN, STORED, STORE_ONLY, THROUGH};
use crate::plan::{on_boundary, Values};
use crate::region::{exit, local, name, Emitter, MemPlan, RARE};
use crate::shape::{Kind, Region};
use crate::tables::{simd as v, *};
use crate::x87::Compare;

const LOAD_F32: Access = Access(0x2a, 2);
const LOAD_F64: Access = Access(0x2b, 3);
const STORE_F32: Access = Access(0x38, 2);

pub const ZERO: [u8; 16] = [0; 16];
/// The processor's default NaN in every lane: sign set, quiet bit set.
const NAN_32: [u8; 16] = [0, 0, 0xc0, 0xff, 0, 0, 0xc0, 0xff, 0, 0, 0xc0, 0xff, 0, 0, 0xc0, 0xff];
const NAN_64: [u8; 16] = [0, 0, 0, 0, 0, 0, 0xf8, 0xff, 0, 0, 0, 0, 0, 0, 0xf8, 0xff];
/// The low eight bytes set.
pub const LOW_QUAD: [u8; 16] = [255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 0, 0, 0, 0, 0];
/// The low lane of the first vector over the rest of the second.
const LOW_32: [u8; 16] = [0, 1, 2, 3, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31];
const LOW_64: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 24, 25, 26, 27, 28, 29, 30, 31];
/// The odd lanes of the second among the even ones of the first.
const ODD_32: [u8; 16] = [0, 1, 2, 3, 20, 21, 22, 23, 8, 9, 10, 11, 28, 29, 30, 31];
const LOW_HALVES: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23];
const HIGH_HALVES: [u8; 16] = [24, 25, 26, 27, 28, 29, 30, 31, 8, 9, 10, 11, 12, 13, 14, 15];

/// The shuffle that picks four dwords of two vectors, 0 to 3 the first's.
pub fn dwords(picked: [u8; 4]) -> [u8; 16] {
    core::array::from_fn(|k| picked[k / 4] * 4 + k as u8 % 4)
}

/// The opcodes of a float's arithmetic, `[f32, f64]`.
pub mod scalar {
    pub const EQ: [u8; 2] = [0x5b, 0x61];
    pub const NE: [u8; 2] = [0x5c, 0x62];
    pub const LT: [u8; 2] = [0x5d, 0x63];
    pub const GT: [u8; 2] = [0x5e, 0x64];
    pub const LE: [u8; 2] = [0x5f, 0x65];
    pub const GE: [u8; 2] = [0x60, 0x66];
    pub const SQRT: [u8; 2] = [0x91, 0x9f];
    /// Of `add`, `sub`, `mul` and `div`.
    pub const ARITHMETIC: [[u8; 2]; 4] = [[0x92, 0xa0], [0x93, 0xa1], [0x94, 0xa2], [0x95, 0xa3]];
    pub const FROM_I32: [u8; 2] = [0xb2, 0xb7];
    pub const FROM_I64: [u8; 2] = [0xb4, 0xb9];
    pub const FROM_BITS: [u8; 2] = [0xbe, 0xbf];
    /// To the other width.
    pub const CONVERTED: [u8; 2] = [0xbb, 0xb6];
    /// The four roundings by the control word's number: nearest, down, up, toward zero.
    pub const ROUND: [[u8; 4]; 2] = [[0x90, 0x8e, 0x8d, 0x8f], [0x9e, 0x9c, 0x9b, 0x9d]];
}
/// The vectors' roundings in that order.
pub const ROUND: [[u32; 4]; 2] = [
    [v::F32X4_NEAREST, v::F32X4_FLOOR, v::F32X4_CEIL, v::F32X4_TRUNC],
    [v::F64X2_NEAREST, v::F64X2_FLOOR, v::F64X2_CEIL, v::F64X2_TRUNC],
];

/// A number by register, the registers in the order they were first given one.
#[derive(Clone, Copy)]
struct Registers {
    order: [u8; 16],
    n: usize,
    held: u16,
    numbers: [u32; 16],
}

impl Registers {
    const NONE: Registers = Registers { order: [0; 16], n: 0, held: 0, numbers: [0; 16] };

    fn has(&self, r: u8) -> bool {
        self.held >> r & 1 != 0
    }

    fn set(&mut self, r: u8, number: u32) {
        self.numbers[r as usize] = number;
        if !self.has(r) {
            self.order[self.n] = r;
            self.n += 1;
            self.held |= 1 << r;
        }
    }

    fn remove(&mut self, r: u8) {
        if let Some(at) = self.items().iter().position(|&held| held == r) {
            self.order.copy_within(at + 1.., at);
            self.n -= 1;
            self.held &= !(1 << r);
        }
    }

    fn items(&self) -> &[u8] {
        &self.order[..self.n]
    }
}

/// What a register's vector is owed besides its low lane: nothing, or zeros in the others.
const ALONE: u32 = 1;
const ZEROED: u32 = 2;

/// The vectors of the function being written.
#[derive(Clone, Copy)]
pub struct SimdState {
    /// The registers the region names, each with its local, and those written.
    locals: Registers,
    written: Registers,
    /// By register, the local its low lane is held in too, twice it and one for a double; -1
    /// for none.
    lows: [i32; 16],
    /// The registers whose low lane that local alone has, the vector's own behind it.
    owed: Registers,
    /// Those locals once made, a register's for a single and for a double.
    low_locals: [i32; 32],
    /// A fused compare's operands, kept while other instructions use the scratch floats.
    compared: [i32; 4],
    /// The scratch vectors named, as bits.
    scratch: u8,
}

impl SimdState {
    const NONE: SimdState = SimdState { locals: Registers::NONE, written: Registers::NONE,
        lows: [-1; 16], owed: Registers::NONE, low_locals: [-1; 32], compared: [-1; 4], scratch: 0 };

    /// Whether the region names any vector register.
    pub fn any(&self) -> bool {
        self.locals.n > 0
    }

    /// The registers in the order the region's code names them.
    pub fn of(region: &Region) -> Self {
        let mut out = Self::NONE;
        for block in region.blocks.items() {
            for one in region.code(block) {
                for r in one.vectors() {
                    out.locals.set(r, 0);
                }
            }
        }
        out
    }
}

/// Whether a float form works in doubles, and whether on the low lane alone, by its place in
/// its family of four: `ps`, `pd`, `ss`, `sd`.
fn form_of(op: u16, family: u16) -> (bool, bool) {
    ((op - family) & 1 != 0, (op - family) & 2 != 0)
}

fn moves_whole(op: u16) -> bool {
    matches!(op, MOVAPS | MOVUPS | MOVAPD | MOVUPD | MOVDQA | MOVDQU)
}

/// Whether an instruction works on its registers' owed low lanes as they are.
fn owes(one: &Ins) -> bool {
    match one.op {
        ADDSS | ADDSD | SUBSS | SUBSD | MULSS | MULSD | DIVSS | DIVSD | SQRTSS | SQRTSD | MOVSS
            | MOVSD | COMISS | UCOMISS | COMISD | UCOMISD | CVTSS2SD | CVTSD2SS => true,
        op => to_integer(op) || moves_whole(op) && one.ops[0].kind == XMM && one.ops[1].kind == XMM,
    }
}

fn to_integer(op: u16) -> bool {
    matches!(op, CVTTSS2SI | CVTSS2SI | CVTTSD2SI | CVTSD2SI)
}

/// Whether the planner knows what an instruction does to the registers.
pub fn is_followed(one: &Ins) -> bool {
    one.names(XMM) || to_integer(one.op) || one.op == PMOVMSKB
}

/// An instruction's access, for the plan of those tested together: whether it stores.
pub fn access_of(one: &Ins, at: usize) -> Option<bool> {
    if to_integer(one.op) {
        return Some(false);
    }
    if !one.names(XMM) || one.names(MM) {
        return None;
    }
    let stores = moves_whole(one.op) || matches!(one.op, MOVSS | MOVSD | MOVLPS | MOVLPD | MOVHPS
        | MOVHPD | MOVQ | MOVD | MOVNTPS | MOVNTPD | MOVNTDQ);
    if at > 0 { Some(false) } else { stores.then_some(true) }
}

/// Whether an instruction may stand between a compare and the branch that makes it.
fn keeps_flags(one: &Ins) -> bool {
    (one.r as u32 | one.changed()) & ARITH_FLAGS == 0
}

/// The processor's fault for sixteen bytes off their boundary.
pub const PROTECTION: u32 = 13;
const ALIGNED_KEPT: usize = 8;

/// What a block's code has shown to lie on a boundary of sixteen (`alignedAlready`).
#[derive(Clone, Copy)]
pub struct Aligned {
    /// The registers against the block's start, as its instructions before `up_to` leave them.
    values: Values,
    up_to: usize,
    count: usize,
    places: [Place; ALIGNED_KEPT],
}

/// An address by what its registers held, -1 for none, and by how it is made of them.
#[derive(Clone, Copy, PartialEq)]
struct Place {
    base: i32,
    index: i32,
    scale: u8,
    segment: u8,
    low: i64,
}

impl Aligned {
    pub fn new(regs: usize) -> Self {
        const NOWHERE: Place = Place { base: -1, index: -1, scale: 0, segment: 0, low: 0 };
        Aligned { values: Values::new(regs), up_to: 0, count: 0, places: [NOWHERE; ALIGNED_KEPT] }
    }

    fn met(&mut self, operand: &Operand) -> bool {
        let of = |r: i8| if r < 0 { (-1, 0) } else {
            (self.values.sym[r as usize], self.values.delta[r as usize])
        };
        let ((base, first), (index, second)) = (of(operand.base), of(operand.index));
        let place = Place {
            base, index, scale: if operand.index < 0 { 0 } else { operand.scale },
            segment: if operand.segmented() { operand.segment() } else { 0 },
            low: (first + second * operand.scale as i64 + operand.disp()).rem_euclid(16),
        };
        if self.places[..self.count.min(ALIGNED_KEPT)].contains(&place) {
            return true;
        }
        self.places[self.count % ALIGNED_KEPT] = place;
        self.count += 1;
        false
    }
}

impl Emitter<'_> {
    // --- The function's vectors.

    pub fn begin_simd(&mut self) {
        let mut locals = self.simd.locals;
        for r in 0..locals.n {
            locals.numbers[locals.order[r] as usize] = self.new_local(V128);
        }
        self.simd = SimdState { locals, ..SimdState::NONE };
    }

    /// The scratch vectors named, by their place.
    pub fn scratch_named(&self) -> impl Iterator<Item = usize> + use<> {
        let named = self.simd.scratch;
        (0..3).filter(move |which| named >> which & 1 != 0)
    }

    fn vector_state(&mut self, opcode: u32, local: u32, r: u8) {
        let offset = self.cfg.state + self.cfg.at().xmm + 16 * r as u32;
        let b = self.push_state();
        if opcode == v::STORE {
            b.get(local).vector(opcode, 4, offset, None);
        } else {
            b.vector(opcode, 4, offset, None).set(local);
        }
    }

    pub fn load_vectors(&mut self) {
        let locals = self.simd.locals;
        locals.items().iter().for_each(|&r| {
            self.vector_state(v::LOAD, locals.numbers[r as usize], r);
        });
    }

    /// Stores those written, where `due` says of the local that the state has not its value.
    pub fn store_vectors(&mut self, due: impl Fn(u32) -> bool) {
        let SimdState { locals, written, .. } = self.simd;
        for &r in written.items() {
            let local = locals.numbers[r as usize];
            if due(local) {
                self.vector_state(v::STORE, local, r);
            }
        }
    }

    // --- The low lanes.

    /// A register's local, read or written whole: its owed lane is put back first.
    pub fn vector_local(&mut self, r: u8, write: bool) -> u32 {
        let straight = self.straight();
        self.settle_low(r, straight);
        if write {
            self.simd.written.set(r, 0);
            self.simd.lows[r as usize] = -1;
        }
        self.simd.locals.numbers[r as usize]
    }

    /// The local a register's low lane is in at a width.
    fn held_low(&self, r: u8, double: bool) -> Option<u32> {
        let low = self.simd.lows[r as usize];
        (low >= 0 && (low & 1 != 0) == double).then_some(low as u32 >> 1)
    }

    fn low_local(&mut self, r: u8, double: bool) -> u32 {
        let at = 2 * r as usize + double as usize;
        if self.simd.low_locals[at] < 0 {
            self.simd.low_locals[at] = self.new_local(if double { F64 } else { F32 }) as i32;
        }
        self.simd.low_locals[at] as u32
    }

    /// Puts the owed lanes back into their vectors; `clear` where every later way has them.
    pub fn settle_lows(&mut self, clear: bool) {
        let owed = self.simd.owed;
        owed.items().iter().for_each(|&r| self.settle_low(r, clear));
    }

    fn settle_low(&mut self, r: u8, clear: bool) {
        let low = self.simd.lows[r as usize];
        if !self.simd.owed.has(r) || low < 0 {
            return;
        }
        let vector = self.simd.locals.numbers[r as usize];
        if self.simd.owed.numbers[r as usize] == ZEROED {
            self.b.v128(&ZERO);
        } else {
            self.b.get(vector);
        }
        self.b.get(low as u32 >> 1).lane(replaced(low & 1 != 0), 0).set(vector);
        if clear {
            self.simd.owed.remove(r);
        }
    }

    /// Forgets what the block held, `owed` where nothing after its last way out runs.
    pub fn forget_lows(&mut self) {
        self.simd.lows = [-1; 16];
        self.simd.owed = Registers::NONE;
    }

    /// Puts back a lane owed at the other width.
    fn owe_other_width(&mut self, r: u8, double: bool) {
        if self.simd.lows[r as usize] >= 0 && self.held_low(r, double).is_none() {
            self.settle_low(r, true);
            self.simd.lows[r as usize] = -1;
        }
    }

    /// Takes the float on the stack as a register's low lane, its vector's own owed.
    fn owe_low(&mut self, r: u8, double: bool, how: u32) {
        let low = self.low_local(r, double);
        self.b.set(low);
        self.simd.lows[r as usize] = (2 * low + double as u32) as i32;
        self.simd.written.set(r, 0);
        if how == ZEROED || !self.simd.owed.has(r) {
            self.simd.owed.set(r, how);
        }
    }

    /// Copies a register whose low lane a local holds: the vector and the local both, the copy
    /// owed what the source is.
    fn copy_held(&mut self, to: u8, from: u8) {
        let SimdState { locals, lows, owed, .. } = self.simd;
        let held = lows[from as usize] as u32;
        self.simd.owed.remove(to);
        self.b.get(locals.numbers[from as usize]).set(locals.numbers[to as usize]);
        let low = self.low_local(to, held & 1 != 0);
        self.b.get(held >> 1).set(low);
        self.simd.written.set(to, 0);
        self.simd.lows[to as usize] = (2 * low + (held & 1)) as i32;
        if owed.has(from) {
            self.simd.owed.set(to, owed.numbers[from as usize]);
        }
    }

    // --- The operands.

    pub fn scratch(&mut self, which: u32) -> u32 {
        self.simd.scratch |= 1 << which;
        local::VECTORS + which
    }

    /// `prepare`, and the test of sixteen bytes that are to lie on their own boundary, which 32-bit
    /// code goes without unless asked. Every operand of the vectors' code is readied by it.
    pub fn prepare_v(&mut self, operand: &Operand, options: Options) {
        let aligned = self.cfg.aligned && operand.kind == MEM && operand.size == 16
            && on_boundary(self.current().op);
        let tested = aligned && !self.aligned_stream() && !self.aligned_already(operand);
        // The test asks for the address in its local, which `through` may leave unwritten.
        self.prepare(operand, Options { through: options.through && !tested, ..options });
        if !tested {
            return;
        }
        self.b.get(local::ADDR).i32(15).op(op::AND);
        self.open_guard(name::ANY);
        self.exit_before(exit::FAULT, PROTECTION);
        self.close();
    }

    /// Whether the loop's window said of the access's stream that it lies on its boundary at every
    /// turn it answers for (`Stream::align`).
    fn aligned_stream(&self) -> bool {
        let at = self.selected().group();
        matches!(self.mem_plan, MemPlan::Loop) && at > 0 && self.streams.streams[at - 1].align >= 0
    }

    /// Whether an address is known to lie on a boundary of sixteen: the code fixes it there, or one
    /// of the same registers, moved since by a known amount, was tested in this block. If not, the
    /// test to come is remembered.
    fn aligned_already(&mut self, operand: &Operand) -> bool {
        let fixed = if self.is_long() { self.whole_disp(operand) } else { operand.value as i64 };
        if operand.base < 0 && operand.index < 0 && !operand.segmented()
            && (0..1 << 32).contains(&fixed) && fixed % 16 == 0 {
            return true;
        }
        let at = (self.block_index, self.at);
        let code = self.region.code(&self.region.blocks[at.0]);
        let known = &mut self.aligned;
        code[known.up_to..at.1].iter().for_each(|one| known.values.effect(one));
        known.up_to = at.1;
        known.met(operand)
    }

    /// Pushes an operand as a vector: a register's, or `width` bytes of memory over zeros; MMX's
    /// in both halves.
    pub fn read_v(&mut self, operand: &Operand, width: u8) {
        if operand.kind == MM
            || operand.kind == MEM && operand.size == 8 && width == 16 && self.current().mmx {
            self.read_mm(operand);
            self.b.simd(v::I64X2_SPLAT);
            return;
        }
        if operand.kind == XMM {
            let vector = self.vector_local(operand.reg as u8, false);
            self.b.get(vector);
            return;
        }
        self.prepare_v(operand, PLAIN);
        self.b.get(local::ADDR);
        match width {
            16 => self.vector_guest(v::LOAD, 4, None),
            8 => self.vector_guest(v::LOAD64_ZERO, 3, None),
            2 => {
                self.b.v128(&ZERO);
                self.vector_guest(v::LOAD16_LANE, 1, Some(0));
            }
            _ => self.vector_guest(v::LOAD32_ZERO, 2, None),
        }
    }

    /// Readies a write of `width` bytes, before its value is pushed.
    pub fn begin_v(&mut self, operand: &Operand, width: u8) {
        if operand.kind == XMM {
            return;
        }
        self.prepare_v(operand, STORED);
        self.note_store(width);
        self.b.get(local::ADDR);
    }

    pub fn finish_v(&mut self, operand: &Operand, width: u8) {
        if operand.kind == XMM {
            let vector = self.vector_local(operand.reg as u8, true);
            self.b.set(vector);
            return;
        }
        if operand.kind == MM {
            self.b.lane(v::I64X2_EXTRACT_LANE, 0);
            self.finish_mm(operand);
            return;
        }
        match width {
            16 => self.vector_guest(v::STORE, 4, None),
            8 => self.vector_guest(v::STORE64_LANE, 3, Some(0)),
            _ => self.vector_guest(v::STORE32_LANE, 2, Some(0)),
        }
    }

    /// Writes the vector on the stack to a register.
    pub fn write_v(&mut self, operand: &Operand) {
        self.finish_v(operand, 16);
    }

    /// Pushes a register's low lane, or a float of memory. `again`: its address is written and
    /// tested.
    fn push_low(&mut self, operand: &Operand, double: bool, again: bool) {
        if operand.kind != XMM {
            if !again {
                self.prepare_v(operand, THROUGH);
            }
            let offset = self.access_address(operand);
            self.load_guest(if double { LOAD_F64 } else { LOAD_F32 }, offset);
            return;
        }
        let r = operand.reg as u8;
        if let Some(low) = self.held_low(r, double) {
            self.b.get(low);
            return;
        }
        let vector = self.vector_local(r, false);
        self.b.get(vector).lane(extracted(double), 0);
        if self.straight() {
            let low = self.low_local(r, double);
            self.b.tee(low);
            self.simd.lows[r as usize] = (2 * low + double as u32) as i32;
        }
    }

    // --- The instructions.

    pub fn emit_simd(&mut self, live: bool) {
        let one = *self.current();
        if !owes(&one) {
            for r in one.vectors() {
                self.settle_low(r, true);
            }
        }
        if one.mmx || MMX.contains(&one.op) {
            self.emit_mmx(&one, live);
            return;
        }
        let (dst, src) = (&one.ops[0], &one.ops[1]);
        let imm = one.ops[2].value;
        match one.op {
            MOVAPS | MOVUPS | MOVAPD | MOVUPD | MOVDQA | MOVDQU | LDDQU | MOVNTPS | MOVNTPD
                | MOVNTDQ => {
                if moves_whole(one.op) && dst.kind == XMM && src.kind == XMM && self.straight()
                    && self.simd.lows[src.reg as usize] >= 0 {
                    self.copy_held(dst.reg as u8, src.reg as u8);
                    return;
                }
                self.begin_v(dst, 16);
                self.read_v(src, 16);
                self.finish_v(dst, 16);
            }
            MOVSS | MOVSD => self.move_low(dst, src, one.op == MOVSD),
            MOVLPS | MOVLPD | MOVHPS | MOVHPD => {
                self.move_half(dst, src, matches!(one.op, MOVHPS | MOVHPD));
            }
            MOVD => {
                self.prepare_v(src, PLAIN);
                if dst.kind == XMM {
                    self.b.v128(&ZERO);
                    self.read_op(src);
                    self.b.lane(general(v::I32X4_REPLACE_LANE, src.size), 0);
                    self.write_v(dst);
                    return;
                }
                self.prepare_v(dst, PLAIN);
                let offset = self.begin_write(dst);
                self.read_v(src, 16);
                self.b.lane(general(v::I32X4_EXTRACT_LANE, dst.size), 0);
                self.finish_write(dst, offset, false);
            }
            MOVQ => {
                self.begin_v(dst, 8);
                if dst.kind == XMM && src.kind == XMM {
                    self.read_v(src, 16);
                    self.b.v128(&LOW_QUAD).simd(v::AND);
                } else {
                    self.read_v(src, 8);
                }
                self.finish_v(dst, 8);
            }
            MOVDDUP | MOVSLDUP | MOVSHDUP => {
                let picked = match one.op {
                    MOVDDUP => [0, 1, 0, 1],
                    MOVSLDUP => [0, 0, 2, 2],
                    _ => [1, 1, 3, 3],
                };
                self.read_v(src, if one.op == MOVDDUP { 8 } else { 16 });
                let held = self.scratch(0);
                self.b.tee(held).get(held).shuffle(&dwords(picked));
                self.write_v(dst);
            }
            HADDPS | HADDPD | HSUBPS | HSUBPD => self.horizontal(dst, src, one.op),
            ADDSUBPS | ADDSUBPD => self.alternate(dst, src, one.op == ADDSUBPD),
            STMXCSR => {
                self.prepare_v(dst, STORED);
                self.note_store(4);
                self.b.get(local::ADDR);
                self.at_state(self.cfg.at().mxcsr);
                self.store_guest(crate::body::STORE, self.cfg.ram_base);
            }
            LDMXCSR => {
                self.prepare_v(dst, PLAIN);
                self.push_state().get(local::ADDR);
                self.load_guest(crate::body::LOAD, self.cfg.ram_base);
                self.b.at(crate::body::STORE, self.cfg.state + self.cfg.at().mxcsr);
            }
            ADDPS..=DIVSD => {
                let family = (one.op - ADDPS) / 4;
                let (double, scalar) = form_of(one.op, ADDPS);
                if scalar {
                    let opcode = scalar::ARITHMETIC[family as usize][double as usize];
                    self.scalar_float(Some(dst), src, dst, opcode, double);
                    return;
                }
                self.read_v(dst, 16);
                self.read_v(src, 16);
                self.keep_inputs(2);
                let first = if double { v::F64X2_ADD } else { v::F32X4_ADD };
                self.b.simd(first + family as u32);
                self.default_nan(double, 2);
                self.write_v(dst);
            }
            SQRTPS..=SQRTSD => {
                let (double, scalar) = form_of(one.op, SQRTPS);
                if scalar {
                    self.scalar_float(None, src, dst, scalar::SQRT[double as usize], double);
                    return;
                }
                self.read_v(src, 16);
                self.keep_inputs(1);
                self.b.simd(if double { v::F64X2_SQRT } else { v::F32X4_SQRT });
                self.default_nan(double, 1);
                self.write_v(dst);
            }
            RSQRTPS | RSQRTSS | RCPPS | RCPSS => self.reciprocal(dst, src, one.op),
            MINPS..=MAXSD => {
                let (double, scalar) = form_of(one.op, MINPS);
                let min = one.op < MAXPS;
                if scalar {
                    self.scalar_select(dst, src, double, min);
                    return;
                }
                self.read_v(dst, 16);
                self.read_v(src, 16);
                let [b, a] = [self.scratch(0), self.scratch(1)];
                self.b.set(b).set(a).get(a).get(b).get(a).get(b)
                    .simd(match (double, min) {
                        (true, true) => v::F64X2_LT,
                        (true, false) => v::F64X2_GT,
                        (false, true) => v::F32X4_LT,
                        (false, false) => v::F32X4_GT,
                    })
                    .simd(v::BITSELECT);
                self.write_v(dst);
            }
            CMPPS..=CMPSD => {
                let (double, scalar) = form_of(one.op, CMPPS);
                self.read_v(dst, 16);
                self.read_v(src, if !scalar { 16 } else if double { 8 } else { 4 });
                self.compare_lanes(imm & 7, double);
                self.merge_low(dst, scalar, double);
            }
            COMISS | UCOMISS => self.compare_low(dst, src, false, live),
            COMISD | UCOMISD => self.compare_low(dst, src, true, live),
            MOVMSKPS | MOVMSKPD => {
                self.read_v(src, 16);
                if one.op == MOVMSKPD {
                    let held = self.scratch(0);
                    self.b.tee(held).get(held).shuffle(&dwords([1, 3, 1, 3]))
                        .simd(v::I32X4_BITMASK).i32(3).op(op::AND);
                } else {
                    self.b.simd(v::I32X4_BITMASK);
                }
                self.write_reg(dst, false);
            }
            CVTSI2SS | CVTSI2SD => {
                let double = one.op == CVTSI2SD;
                if src.size == 8 {
                    self.nearest_alone();
                }
                self.prepare_v(src, PLAIN);
                self.read_v(dst, 16);
                self.read_op(src);
                let from = if src.size == 8 { scalar::FROM_I64 } else { scalar::FROM_I32 };
                self.b.op(from[double as usize]).lane(replaced(double), 0);
                self.write_v(dst);
            }
            CVTTSS2SI | CVTSS2SI | CVTTSD2SI | CVTSD2SI => {
                let double = matches!(one.op, CVTTSD2SI | CVTSD2SI);
                self.prepare_v(src, PLAIN);
                self.push_low(src, double, true);
                let held = if double { local::D0 } else { local::F0 };
                self.b.set(held);
                if matches!(one.op, CVTSS2SI | CVTSD2SI) {
                    self.round_by_control(held, |b, how| {
                        b.op(scalar::ROUND[double as usize][how]);
                    });
                }
                self.scalar_to_int(double, dst.size);
                self.write_reg(dst, false);
            }
            CVTSS2SD | CVTSD2SS => {
                let wide = one.op == CVTSS2SD;
                if !self.straight() {
                    self.read_v(dst, 16);
                    // The address twice, as the JavaScript writes it here.
                    self.prepare_v(src, PLAIN);
                    self.read_v(src, if wide { 4 } else { 8 });
                    self.b.lane(extracted(!wide), 0).op(scalar::CONVERTED[!wide as usize])
                        .lane(replaced(wide), 0);
                    self.write_v(dst);
                    return;
                }
                self.push_low(src, !wide, false);
                self.b.op(scalar::CONVERTED[!wide as usize]);
                self.owe_other_width(dst.reg as u8, wide);
                self.owe_low(dst.reg as u8, wide, ALONE);
            }
            CVTDQ2PS | CVTPS2PD | CVTPD2PS | CVTDQ2PD => {
                self.read_v(src, 16);
                self.b.simd(match one.op {
                    CVTDQ2PS => v::F32X4_CONVERT_I32X4_S,
                    CVTPS2PD => v::F64X2_PROMOTE_LOW_F32X4,
                    CVTPD2PS => v::F32X4_DEMOTE_F64X2_ZERO,
                    _ => v::F64X2_CONVERT_LOW_I32X4_S,
                });
                self.write_v(dst);
            }
            CVTTPS2DQ | CVTPS2DQ => {
                self.read_v(src, 16);
                if one.op == CVTPS2DQ {
                    self.round_lanes(1, false);
                }
                self.packed_to_int();
                self.write_v(dst);
            }
            CVTTPD2DQ | CVTPD2DQ => {
                self.read_v(src, 16);
                let held = self.scratch(0);
                self.b.set(held);
                if one.op == CVTPD2DQ {
                    self.round_by_control(held, |b, how| {
                        b.simd(ROUND[1][how]);
                    });
                }
                self.doubles_to_int();
                self.write_v(dst);
            }
            _ => self.emit_packed(&one, live),
        }
    }

    /// `movss` and `movsd`.
    fn move_low(&mut self, dst: &Operand, src: &Operand, double: bool) {
        let width = if double { 8 } else { 4 };
        let straight = self.straight();
        if dst.kind == XMM && src.kind == XMM && !straight {
            self.read_v(src, 16);
            self.read_v(dst, 16);
            self.b.shuffle(if double { &LOW_64 } else { &LOW_32 });
            self.write_v(dst);
            return;
        }
        if dst.kind == XMM {
            let r = dst.reg as u8;
            if src.kind == XMM {
                self.owe_other_width(r, double);
                self.push_low(src, double, false);
                self.owe_low(r, double, ALONE);
                return;
            }
            // A load leaves the other lanes zero, whatever was owed.
            if straight {
                self.simd.owed.remove(r);
                self.simd.lows[r as usize] = -1;
            }
            if straight && self.cfg.owes_loads {
                self.push_low(src, double, false);
                self.owe_low(r, double, ZEROED);
                return;
            }
            self.read_v(src, width);
            self.write_v(dst);
            return;
        }
        if let Some(low) = self.held_low(src.reg as u8, double).filter(|_| straight) {
            self.prepare_v(dst, STORE_ONLY);
            self.note_store(width);
            let offset = self.access_address(dst);
            self.b.get(low);
            self.store_guest(if double { STORE_F64 } else { STORE_F32 }, offset);
            return;
        }
        self.begin_v(dst, width);
        self.read_v(src, 16);
        self.finish_v(dst, width);
    }

    /// `movlps`, `movhps` and their doubles, `movhlps` and `movlhps` between registers.
    fn move_half(&mut self, dst: &Operand, src: &Operand, high: bool) {
        if dst.kind == MEM {
            self.begin_v(dst, 8);
            self.read_v(src, 16);
            self.vector_guest(v::STORE64_LANE, 3, Some(high as u8));
            return;
        }
        if src.kind == MEM {
            self.prepare_v(src, PLAIN);
            self.b.get(local::ADDR);
            self.read_v(dst, 16);
            self.vector_guest(v::LOAD64_LANE, 3, Some(high as u8));
        } else {
            self.read_v(dst, 16);
            self.read_v(src, 16);
            self.b.shuffle(if high { &LOW_HALVES } else { &HIGH_HALVES });
        }
        self.write_v(dst);
    }

    fn horizontal(&mut self, dst: &Operand, src: &Operand, op: u16) {
        let double = matches!(op, HADDPD | HSUBPD);
        let [a, b] = [self.scratch(0), self.scratch(1)];
        self.read_v(dst, 16);
        self.b.set(a);
        self.read_v(src, 16);
        self.b.set(b);
        let [even, odd] = if double { [[0, 1, 4, 5], [2, 3, 6, 7]] }
            else { [[0, 2, 4, 6], [1, 3, 5, 7]] };
        self.b.get(a).get(b).shuffle(&dwords(even)).get(a).get(b).shuffle(&dwords(odd));
        self.b.simd(match op {
            HADDPS => v::F32X4_ADD,
            HSUBPS => v::F32X4_SUB,
            HADDPD => v::F64X2_ADD,
            _ => v::F64X2_SUB,
        });
        self.write_v(dst);
    }

    /// `addsubps`: the even lanes the difference, the odd ones the sum.
    fn alternate(&mut self, dst: &Operand, src: &Operand, double: bool) {
        let [a, b, difference] = [0, 1, 2].map(|which| self.scratch(which));
        self.read_v(dst, 16);
        self.b.set(a);
        self.read_v(src, 16);
        self.b.set(b);
        self.b.get(a).get(b).simd(if double { v::F64X2_SUB } else { v::F32X4_SUB })
            .set(difference);
        self.b.get(a).get(b).simd(if double { v::F64X2_ADD } else { v::F32X4_ADD }).set(b);
        self.b.get(difference).get(b).shuffle(if double { &LOW_64 } else { &ODD_32 });
        self.write_v(dst);
    }

    /// `rcpps` and `rsqrtps`, exact.
    fn reciprocal(&mut self, dst: &Operand, src: &Operand, op: u16) {
        let scalar = matches!(op, RSQRTSS | RCPSS);
        self.read_v(src, if scalar { 4 } else { 16 });
        self.keep_inputs(1);
        let held = self.scratch(1);
        self.b.set(held).f32(1.0).simd(v::F32X4_SPLAT).get(held);
        if matches!(op, RSQRTPS | RSQRTSS) {
            self.b.simd(v::F32X4_SQRT);
        }
        self.b.simd(v::F32X4_DIV);
        self.default_nan(false, 1);
        self.merge_low(dst, scalar, false);
    }

    /// Writes the vector on the stack, or its low lane alone.
    fn merge_low(&mut self, dst: &Operand, scalar: bool, double: bool) {
        if scalar {
            self.read_v(dst, 16);
            self.b.shuffle(if double { &LOW_64 } else { &LOW_32 });
        }
        self.write_v(dst);
    }

    /// An operation of floats in the low lane, its vector's own left owed on the block's straight
    /// line and put back at once in a loop's second turn; of `first` too where it has two operands.
    fn scalar_float(&mut self, first: Option<&Operand>, src: &Operand, dst: &Operand, opcode: u8,
        double: bool)
    {
        let r = dst.reg as u8;
        let straight = self.straight();
        if straight {
            self.owe_other_width(r, double);
        } else {
            let vector = self.vector_local(r, false);
            self.b.get(vector);
        }
        if let Some(first) = first {
            self.push_low(first, double, false);
        }
        self.push_low(src, double, false);
        self.b.op(opcode);
        if self.cfg.signs_nan {
            self.scalar_nan(first, src, double);
        }
        if straight {
            self.owe_low(r, double, ALONE);
            return;
        }
        let low = self.low_local(r, double);
        self.b.tee(low).lane(replaced(double), 0);
        self.write_v(dst);
    }

    /// Gives a NaN no operand brought the processor's sign.
    fn scalar_nan(&mut self, first: Option<&Operand>, src: &Operand, double: bool) {
        let result = if double { local::D0 } else { local::F0 };
        self.b.set(result).get(result).get(result).op(scalar::NE[double as usize]);
        self.open_guard(name::ANY);
        for operand in first.into_iter().chain([src]) {
            self.push_low(operand, double, true);
            self.push_low(operand, double, true);
            self.b.op(scalar::EQ[double as usize]);
        }
        if first.is_some() {
            self.b.op(op::AND);
        }
        self.open_if(name::ANY, EMPTY);
        if double {
            self.b.long(0xfff8_0000_0000_0000u64 as i64);
        } else {
            self.b.i32(0xffc0_0000u32 as i32);
        }
        self.b.op(scalar::FROM_BITS[double as usize]).set(result);
        self.close();
        self.close();
        self.b.get(result);
    }

    /// Keeps a form's inputs, on the stack, for `default_nan`.
    fn keep_inputs(&mut self, inputs: u32) {
        if !self.cfg.signs_nan {
            return;
        }
        let first = self.scratch(0);
        if inputs == 1 {
            self.b.tee(first);
            return;
        }
        let second = self.scratch(1);
        self.b.set(second).tee(first).get(second);
    }

    /// Gives each lane that is a NaN no input brought the processor's sign.
    fn default_nan(&mut self, double: bool, inputs: u32) {
        if !self.cfg.signs_nan {
            return;
        }
        let result = self.scratch(2);
        let (eq, ne) = if double { (v::F64X2_EQ, v::F64X2_NE) } else { (v::F32X4_EQ, v::F32X4_NE) };
        self.b.set(result).v128(if double { &NAN_64 } else { &NAN_32 }).get(result);
        self.b.get(result).get(result).simd(ne);
        for which in 0..inputs {
            let input = self.scratch(which);
            self.b.get(input).get(input).simd(eq).simd(v::AND);
        }
        self.b.simd(v::BITSELECT);
    }

    /// `minss` to `maxsd`: src's lane whenever the compare is false.
    fn scalar_select(&mut self, dst: &Operand, src: &Operand, double: bool, min: bool) {
        let [a, c] = if double { [local::D0, local::D1] } else { [local::F0, local::F1] };
        let vector = self.vector_local(dst.reg as u8, false);
        self.b.get(vector);
        self.push_low(dst, double, false);
        self.b.tee(a);
        self.push_low(src, double, false);
        self.b.tee(c).get(a).get(c);
        self.b.op(if min { scalar::LT } else { scalar::GT }[double as usize]).op(op::SELECT);
        self.b.lane(replaced(double), 0);
        self.write_v(dst);
    }

    /// `cmpps`'s predicates on the two vectors on the stack.
    fn compare_lanes(&mut self, predicate: u32, double: bool) {
        let [eq, lt, le, ne] = if double { [v::F64X2_EQ, v::F64X2_LT, v::F64X2_LE, v::F64X2_NE] }
            else { [v::F32X4_EQ, v::F32X4_LT, v::F32X4_LE, v::F32X4_NE] };
        match predicate {
            0 => self.b.simd(eq),
            1 | 5 => self.b.simd(lt),
            2 | 6 => self.b.simd(le),
            4 => self.b.simd(ne),
            _ => {
                let [b, a] = [self.scratch(0), self.scratch(1)];
                self.b.set(b).set(a).get(a).get(a).simd(ne).get(b).get(b).simd(ne).simd(v::OR)
            }
        };
        if predicate > 4 {
            self.b.simd(v::NOT);
        }
    }

    /// `comiss`: the block's branch compares the operands itself where it reads the flags;
    /// elsewhere they wait in the record as bits.
    fn compare_low(&mut self, dst: &Operand, src: &Operand, double: bool, live: bool) {
        let [mut a, mut c] = if double { [local::D0, local::D1] } else { [local::F0, local::F1] };
        self.prepare_v(src, PLAIN);
        self.push_low(dst, double, false);
        self.b.set(a);
        self.push_low(src, double, true);
        self.b.set(c);
        if !live {
            return;
        }
        let block = &self.region.blocks[self.block_index];
        let code = self.region.code(block);
        let last = code.len() - 1;
        let branch = block.exit.kind == Kind::Jcc && self.at < last
            && code[self.at + 1..last].iter().all(keeps_flags);
        let adjacent = self.at + 1 == last;
        let alone = branch && self.live_out(self.block_index) & ARITH_FLAGS == 0;
        if !alone {
            self.record_compare(a, c, double);
        }
        if !branch {
            return;
        }
        if !adjacent {
            let kept = [0, 1].map(|which| self.compared_local(which, double));
            self.b.get(a).set(kept[0]).get(c).set(kept[1]);
            [a, c] = kept;
        }
        self.x87.compare = Some(Compare { a, c, double, recorded: !alone });
    }

    fn compared_local(&mut self, which: usize, double: bool) -> u32 {
        let held = 2 * which + double as usize;
        if self.simd.compared[held] < 0 {
            self.simd.compared[held] = self.new_local(if double { F64 } else { F32 }) as i32;
        }
        self.simd.compared[held] as u32
    }

    /// The operands' bits as the record: a double's in the four fields of 32-bit code, or in long
    /// mode's two.
    pub fn record_compare(&mut self, a: u32, c: u32, double: bool) {
        const BITS_F32: u8 = 0xbc;
        const BITS_F64: u8 = 0xbd;
        for (from, low, high) in [(a, local::OP1, local::RES), (c, local::OP2, local::CIN)] {
            if !double || self.is_long() {
                self.b.get(from).op(if double { BITS_F64 } else { BITS_F32 });
                self.set_operand(low, if double { 8 } else { 4 });
                continue;
            }
            self.b.get(from).op(BITS_F64).op(op::WRAP).set(low);
            self.b.get(from).op(BITS_F64).i64(32).op(op::SHR_U_64).op(op::WRAP).set(high);
        }
        let record = Record { kind: flags::FCMP, width: if double { 3 } else { 2 } };
        self.b.i32(record.code()).set(local::KIND);
        self.pending = Some(record);
    }

    // --- The conversions.

    /// Rounds a local by the control word: `round` writes the operation of its number.
    pub fn round_by_control(&mut self, held: u32,
        round: impl Fn(&mut crate::body::Body, usize))
    {
        self.at_state(self.cfg.at().mxcsr).i32(13).op(op::SHR_U).i32(3).op(op::AND).set(local::COUNT);
        for how in 0..3 {
            self.b.get(local::COUNT);
            if how == 0 { self.b.op(op::EQZ) } else { self.b.i32(how).op(op::EQ) };
            self.open_if(name::ANY, EMPTY);
            self.b.get(held);
            round(&mut self.b, how as usize);
            self.b.set(held).otherwise();
        }
        self.b.get(held);
        round(&mut self.b, 3);
        self.b.set(held);
        (0..3).for_each(|_| self.close());
    }

    /// Rounds the vector on the stack by the control word, through a scratch.
    pub fn round_lanes(&mut self, which: u32, double: bool) {
        let held = self.scratch(which);
        self.b.set(held);
        self.round_by_control(held, |b, how| {
            b.simd(ROUND[double as usize][how]);
        });
        self.b.get(held);
    }

    /// Leaves before the instruction where the control word rounds otherwise than to nearest: the
    /// host's conversion of a quadword does not read it.
    fn nearest_alone(&mut self) {
        self.at_state(self.cfg.at().mxcsr).i32(0x6000).op(op::AND);
        self.open_guard(name::ANY);
        self.exit_before(exit::UNTRANSLATED, RARE);
        self.close();
    }

    /// Pushes the scratch float as an integer of `size` bytes: the indefinite for a NaN or one out
    /// of range, the first past it on each side and how it is compared.
    pub fn scalar_to_int(&mut self, double: bool, size: u8) {
        let (which, whole) = (double as usize, size == 8);
        let held = if double { local::D0 } else { local::F0 };
        let (above, below, under) = match (whole, double) {
            (false, true) => (2147483648.0, -2147483649.0, scalar::LE),
            (false, false) => (2147483648.0, -2147483904.0, scalar::LE),
            _ => (9223372036854775808.0, -9223372036854775808.0, scalar::LT),
        };
        if whole { self.b.long(i64::MIN) } else { self.b.i32(i32::MIN) };
        self.b.get(held).raw(&[0xfc, 4 * whole as u8 + 2 * double as u8]);
        self.b.get(held).get(held).op(scalar::NE[which]).get(held);
        if double { self.b.f64(above) } else { self.b.f32(above as f32) };
        self.b.op(scalar::GE[which]).op(op::OR).get(held);
        if double { self.b.f64(below) } else { self.b.f32(below as f32) };
        self.b.op(under[which]).op(op::OR).op(op::SELECT);
    }

    /// The same of the four floats on the stack.
    pub fn packed_to_int(&mut self) {
        let [held, bad] = [self.scratch(0), self.scratch(1)];
        self.b.set(held).get(held).get(held).simd(v::F32X4_NE);
        self.b.get(held).f32(2147483648.0).simd(v::F32X4_SPLAT).simd(v::F32X4_GE).simd(v::OR);
        self.b.get(held).f32(-2147483904.0).simd(v::F32X4_SPLAT).simd(v::F32X4_LE).simd(v::OR);
        self.b.set(bad).i32(i32::MIN).simd(v::I32X4_SPLAT);
        self.b.get(held).simd(v::I32X4_TRUNC_SAT_F32X4_S).get(bad).simd(v::BITSELECT);
    }

    /// The same of the two doubles in the first scratch, over zeros.
    fn doubles_to_int(&mut self) {
        let [held, bad] = [self.scratch(0), self.scratch(1)];
        self.b.get(held).get(held).simd(v::F64X2_NE);
        self.b.get(held).f64(2147483648.0).simd(v::F64X2_SPLAT).simd(v::F64X2_GE).simd(v::OR);
        self.b.get(held).f64(-2147483649.0).simd(v::F64X2_SPLAT).simd(v::F64X2_LE).simd(v::OR);
        self.b.v128(&ZERO).shuffle(&dwords([0, 2, 4, 4])).set(bad);
        self.b.i32(i32::MIN).simd(v::I32X4_SPLAT);
        self.b.get(held).simd(v::I32X4_TRUNC_SAT_F64X2_SZERO).get(bad).simd(v::BITSELECT);
    }
}

/// The lane operation of a general register's size, by the doubleword's.
pub fn general(opcode: u32, size: u8) -> u32 {
    match opcode {
        v::I32X4_REPLACE_LANE if size == 8 => v::I64X2_REPLACE_LANE,
        v::I32X4_EXTRACT_LANE if size == 8 => v::I64X2_EXTRACT_LANE,
        _ => opcode,
    }
}

fn replaced(double: bool) -> u32 {
    if double { v::F64X2_REPLACE_LANE } else { v::F32X4_REPLACE_LANE }
}

fn extracted(double: bool) -> u32 {
    if double { v::F64X2_EXTRACT_LANE } else { v::F32X4_EXTRACT_LANE }
}
