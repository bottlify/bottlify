/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! compares - SSE4.2's string compares (`stringCompare` of `emit/simd.js`): each comparison of
//! elements is a vector's with one of them in every lane, its bits gathered into a mask, the low
//! element's lowest. t0 and t1 are the elements of each operand that count, t2 the answer.

use crate::body::op;
use crate::decode::{Ins, ARITH_FLAGS, CF, OF, SF, ZF};
use crate::packed::lanes;
use crate::region::{local, Emitter};
use crate::simd::ZERO;
use crate::tables::{simd as v, *};
use crate::width::LONG_WIDE;

/// The elements' width: how many there are, and the operations on them.
#[derive(Clone, Copy)]
struct Elements {
    words: bool,
    count: i32,
    all: i32,
    equal: u32,
    bits: u32,
}

impl Elements {
    fn of(words: bool) -> Self {
        let count = if words { 8 } else { 16 };
        Elements {
            words, count, all: (1 << count) - 1,
            equal: if words { v::I16X8_EQ } else { v::I8X16_EQ },
            bits: if words { v::I16X8_BITMASK } else { v::I8X16_BITMASK },
        }
    }

    fn size(&self) -> usize {
        1 + self.words as usize
    }

    /// In each element the bit of its own place.
    fn places(&self) -> [u8; 16] {
        core::array::from_fn(|k| match (self.words, k & 1) {
            (false, _) => 1 << (k & 7),
            (true, 0) => 1 << (k >> 1),
            _ => 0,
        })
    }
}

impl Emitter<'_> {
    pub fn compare_strings(&mut self, one: &Ins, live: bool) {
        use local::{T0, T1, T2};
        let how = one.ops[2].value;
        let of = Elements::of(how & 1 != 0);
        let [left, right] = [self.scratch(0), self.scratch(1)];
        for (operand, into) in [(&one.ops[0], left), (&one.ops[1], right)] {
            self.read_v(operand, 16);
            self.b.set(into);
        }
        self.valid_elements(one, of, left, 0, T0);
        self.valid_elements(one, of, right, 2, T1);
        match how >> 2 & 3 {
            0 => self.equal_any(of, left, right),
            1 => self.in_ranges(of, left, right, how & 2 != 0),
            2 => {
                // Each with its own, two that do not count alike.
                self.b.get(left).get(right).simd(of.equal).simd(of.bits).get(T0).op(op::AND)
                    .get(T1).op(op::AND).get(T0).get(T1).op(op::OR).i32(of.all).op(op::XOR)
                    .op(op::OR).set(T2);
            }
            _ => self.equal_ordered(of, left, right),
        }
        match how >> 4 & 3 {
            1 => {
                self.b.get(T2).i32(of.all).op(op::XOR).set(T2);
            }
            3 => {
                self.b.get(T2).get(T1).op(op::XOR).set(T2);
            }
            _ => {}
        }
        if live {
            // Before the output, whose writes may take the locals.
            self.eager_write(ARITH_FLAGS);
            for (from, bound, flag) in [(T2, 0, CF), (T1, of.all, ZF), (T0, of.all, SF)] {
                self.b.get(from).i32(bound).op(op::NE);
                self.or_flag(flag);
            }
            self.b.get(T2).i32(1).op(op::AND);
            self.or_flag(OF);
        }
        let high = how & 0x40 != 0;
        if matches!(one.op, PCMPESTRI | PCMPISTRI) {
            self.answer_index(of, high);
        } else {
            self.answer_mask(of, high, left);
        }
    }

    /// The least set element's place, or the greatest's; the count of them for none.
    fn answer_index(&mut self, of: Elements, high: bool) {
        self.b.i32(of.count);
        if high {
            self.b.i32(31).get(local::T2).op(op::CLZ).op(op::SUB);
        } else {
            self.b.get(local::T2).op(op::CTZ);
        }
        self.b.get(local::T2).op(op::EQZ).op(op::SELECT);
        self.write_own(1, 4, false);
    }

    /// The mask itself, or spread over the elements.
    fn answer_mask(&mut self, of: Elements, spread: bool, held: u32) {
        if spread {
            self.b.get(local::T2).simd(v::I16X8_SPLAT);
            if !of.words {
                self.b.tee(held).get(held).shuffle(&core::array::from_fn(|k| (k >= 8) as u8));
            }
            let places = of.places();
            self.b.v128(&places).simd(v::AND).v128(&places).simd(of.equal);
        } else {
            self.b.v128(&ZERO).get(local::T2).lane(v::I32X4_REPLACE_LANE, 0);
        }
        let into = self.vector_local(0, true);
        self.b.set(into);
    }

    /// Pushes the vector in a local with one of its elements in every lane.
    fn push_spread(&mut self, of: Elements, vector: u32, element: i32) {
        self.b.get(vector).get(vector).shuffle(&lanes(of.size(), |_| element as usize));
    }

    /// Each of the second's equal to any of the first's.
    fn equal_any(&mut self, of: Elements, left: u32, right: u32) {
        use local::{T0, T1, T2};
        self.b.i32(0).set(T2);
        for i in 0..of.count {
            self.push_spread(of, left, i);
            self.b.get(right).simd(of.equal).simd(of.bits).i32(0).get(T0).i32(i).op(op::SHR_U)
                .i32(1).op(op::AND).op(op::SELECT).get(T2).op(op::OR).set(T2);
        }
        self.b.get(T2).get(T1).op(op::AND).set(T2);
    }

    /// Each of the second's within any pair of the first's.
    fn in_ranges(&mut self, of: Elements, left: u32, right: u32, signed: bool) {
        use local::{T0, T1, T2};
        let [from, to] = match (of.words, signed) {
            (true, true) => [v::I16X8_GE_S, v::I16X8_LE_S],
            (true, false) => [v::I16X8_GE_U, v::I16X8_LE_U],
            (false, true) => [v::I8X16_GE_S, v::I8X16_LE_S],
            (false, false) => [v::I8X16_GE_U, v::I8X16_LE_U],
        };
        self.b.i32(0).set(T2);
        for k in (0..of.count).step_by(2) {
            for (bound, test) in [(k, from), (k + 1, to)] {
                self.b.get(right);
                self.push_spread(of, left, bound);
                self.b.simd(test);
            }
            self.b.simd(v::AND).simd(of.bits).i32(0).get(T0).i32(k).op(op::SHR_U).i32(3)
                .op(op::AND).i32(3).op(op::EQ).op(op::SELECT).get(T2).op(op::OR).set(T2);
        }
        self.b.get(T2).get(T1).op(op::AND).set(T2);
    }

    /// Where the first begins in the second: past its own end it matches anything, past the
    /// second's nothing.
    fn equal_ordered(&mut self, of: Elements, left: u32, right: u32) {
        use local::{T0, T1, T2};
        self.b.i32(of.all).set(T2);
        for i in 0..of.count {
            self.push_spread(of, left, i);
            self.b.get(right).simd(of.equal).simd(of.bits).get(T1).op(op::AND);
            if i > 0 {
                self.b.i32(i).op(op::SHR_U).i32(of.all & !((1 << (of.count - i)) - 1)).op(op::OR);
            }
            self.b.i32(of.all).get(T0).i32(i).op(op::SHR_U).i32(1).op(op::AND).op(op::SELECT)
                .get(T2).op(op::AND).set(T2);
        }
    }

    /// The elements of an operand that count, as a mask: as many as a register says, or those
    /// before the first zero.
    fn valid_elements(&mut self, one: &Ins, of: Elements, vector: u32, length: i8, into: u32) {
        if matches!(one.op, PCMPISTRI | PCMPISTRM) {
            self.b.get(vector).v128(&ZERO).simd(of.equal).simd(of.bits).i32(1 << of.count)
                .op(op::OR).tee(into).i32(0).get(into).op(op::SUB).op(op::AND).i32(1).op(op::SUB)
                .set(into);
            return;
        }
        // Its magnitude, held to the count: the least number's is past any.
        if one.rex & 8 != 0 {
            // A quadword held to a doubleword's range, whose ends are past any count too.
            let (whole, held) = (self.register(length), LONG_WIDE);
            let (least, most) = (i32::MIN as i64, i32::MAX as i64);
            self.b.get(whole).long(least).get(whole).long(least).op(op::GT_S_64).op(op::SELECT);
            self.b.tee(held).long(most).get(held).long(most).op(op::LT_S_64).op(op::SELECT)
                .op(op::WRAP);
        } else {
            self.push_register(length);
        }
        self.b.set(into);
        self.b.get(into).get(into).i32(31).op(op::SHR_S).op(op::XOR).get(into).i32(31)
            .op(op::SHR_S).op(op::SUB).set(into);
        self.b.get(into).i32(of.count).get(into).i32(of.count).op(op::LE_U).op(op::SELECT)
            .set(into);
        self.b.i32(1).get(into).op(op::SHL).i32(1).op(op::SUB).set(into);
    }
}
