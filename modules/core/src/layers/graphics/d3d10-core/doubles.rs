/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Shader Model 5's double precision: two words a value, in .xy and .zw of a register, worked out
//! in integers by the helpers (`library.rs`), as WGSL has none.
use crate::ir::*;
use crate::sm4::{op::*, Instruction, Operand, ABSOLUTE, NEGATED};
use crate::translate::Translator;
use alloc::vec::Vec;

impl Translator<'_, '_> {
    /// Two doubles, a modifier applied to the sign bit of each.
    fn double_source(&self, operand: &Operand) -> Id {
        let ir = &self.ir;
        let bits = self.bits(operand);
        let signs = || {
            let (zero, sign) = (ir.uint(0), ir.bits(1 << 31));
            ir.make(U4, &[zero, sign, zero, sign])
        };
        match operand.modifier {
            0 => bits,
            NEGATED => ir.group(Binary::Xor, bits, signs()),
            ABSOLUTE => ir.group(Binary::And, bits, ir.unary(Unary::Complement, signs())),
            _ => ir.group(Binary::Or, bits, signs()),
        }
    }

    fn held_doubles(&self, instruction: &Instruction, from: usize) -> Vec<Id> {
        self.program.operands_of(instruction).iter().skip(from).map(|operand| {
            let name = self.held();
            self.ir.emit(Statement::Let(name, self.double_source(operand)));
            name
        }).collect()
    }

    /// One of those held, its double in .xy or in .zw.
    fn half(&self, held: &[Id], at: usize, half: u8) -> Id {
        let Some(&from) = held.get(at) else {
            self.program.damaged.set(true);
            return 0;
        };
        self.ir.node(Node::Swizzle(from, 2, if half == 0 { 0x4 } else { 0xe }))
    }

    /// Two halves of a register, each made only where the mask writes it.
    fn store_halves(&self, instruction: &Instruction, one: impl Fn(u8) -> Id) {
        let ir = &self.ir;
        let dest = self.program.operand(instruction, 0);
        let halves = [0, 1].map(|half| {
            if dest.mask >> (2 * half) & 3 != 0 { one(half) } else { ir.make(U2, &[ir.uint(0)]) }
        });
        self.store(&dest, ir.make(U4, &halves));
    }

    /// A result of doubles. `dmovc`'s condition is a word a double: x for the first.
    pub fn double_result(&self, instruction: &Instruction) {
        let ir = &self.ir;
        let opcode = instruction.opcode;
        let chosen = opcode == DMOVC;
        let condition = chosen.then(|| {
            let name = self.held();
            let value = self.u(&self.program.operand(instruction, 1));
            ir.emit(Statement::Let(name, value));
            name
        });
        let held = self.held_doubles(instruction, if chosen { 2 } else { 1 });
        let (func, count, helper) = match opcode {
            DADD => (Func::DoubleAdd, 2, "dblAdd"),
            DMUL => (Func::DoubleMultiply, 2, "dblMul"),
            DDIV => (Func::DoubleDivide, 2, "dblDiv"),
            DRCP => (Func::DoubleDivide, 1, "dblDiv"),
            DFMA => (Func::DoubleFused, 3, "dblFma"),
            DMIN => (Func::DoubleMin, 2, "dblCompare"),
            DMAX => (Func::DoubleMax, 2, "dblCompare"),
            _ => (Func::Select, 0, ""),
        };
        if count != 0 {
            self.need(helper);
        }
        if instruction.saturate {
            self.need("dblCompare");
        }
        self.store_halves(instruction, |half| {
            let value = match (opcode, condition) {
                (DMOV, _) => self.half(&held, 0, half),
                (_, Some(condition)) => {
                    let test = ir.binary(Binary::NotEqual, ir.lane(condition, half), ir.uint(0));
                    ir.call(Func::Select, U2,
                        &[self.half(&held, 1, half), self.half(&held, 0, half), test])
                }
                _ => {
                    let mut args = Vec::new();
                    if opcode == DRCP {
                        args.push(ir.make(U2, &[ir.uint(0), ir.bits(0x3ff00000)]));
                    }
                    args.extend((0..count).map(|at| self.half(&held, at, half)));
                    ir.call(func, U2, &args)
                }
            };
            if instruction.saturate {
                ir.call(Func::DoubleSaturate, U2, &[value])
            } else {
                value
            }
        });
    }

    /// A word a double: the first component the mask writes takes the first.
    pub fn words_of_doubles(&self, instruction: &Instruction) {
        let ir = &self.ir;
        let held = self.held_doubles(instruction, 1);
        let converts = matches!(instruction.opcode, DTOF | DTOI | DTOU);
        self.need(if converts { "dblConvert" } else { "dblCompare" });
        let compared = |func, half| {
            let [a, b] = [0, 1].map(|at| self.half(&held, at, half));
            ir.call(func, ty(Base::Bool, 1), &[a, b])
        };
        let nan = |at, half| ir.call(Func::DoubleNan, ty(Base::Bool, 1),
            &[self.half(&held, at, half)]);
        let all = |test| ir.call(Func::Select, U1, &[ir.uint(0), ir.bits(u32::MAX), test]);
        let converted = |func, half| ir.call(func, U1, &[self.half(&held, 0, half)]);
        let one = |half| match instruction.opcode {
            DEQ => all(compared(Func::DoubleEqual, half)),
            DNE => all(ir.unary(Unary::Not, compared(Func::DoubleEqual, half))),
            DLT => all(compared(Func::DoubleLess, half)),
            DGE => {
                let either = ir.binary(Binary::Either, nan(0, half), nan(1, half));
                let less = compared(Func::DoubleLess, half);
                all(ir.unary(Unary::Not, ir.group(Binary::Either, either, less)))
            }
            DTOF if instruction.saturate => {
                let float = ir.cast(F1, converted(Func::DoubleToFloat, half));
                ir.cast(U1, ir.call(Func::Clamp, F1, &[float, ir.float(0.0), ir.float(1.0)]))
            }
            DTOF => converted(Func::DoubleToFloat, half),
            DTOI => converted(Func::DoubleToInt, half),
            _ => converted(Func::DoubleToUint, half),
        };
        let dest = self.program.operand(instruction, 0);
        let mut written = 0;
        let lanes = [0, 1, 2, 3].map(|lane| {
            if dest.mask >> lane & 1 == 0 {
                return ir.uint(0);
            }
            written += 1;
            // Two doubles are all there are.
            one((written - 1).min(1))
        });
        self.store(&dest, ir.make(U4, &lanes));
    }

    /// A double from a word: x makes the one in .xy, y the one in .zw.
    pub fn doubles_of_words(&self, instruction: &Instruction) {
        let ir = &self.ir;
        let source = self.program.operand(instruction, 1);
        self.need("dblConvert");
        let words = self.held();
        let (func, value) = match instruction.opcode {
            FTOD if source.modifier != 0 => (Func::DoubleFromFloat, ir.cast(U4, self.f(&source))),
            FTOD => (Func::DoubleFromFloat, self.u(&source)),
            ITOD => (Func::DoubleFromInt, ir.cast(U4, self.i(&source))),
            _ => (Func::DoubleFromUint, self.u(&source)),
        };
        ir.emit(Statement::Let(words, value));
        self.store_halves(instruction, |half| ir.call(func, U2, &[ir.lane(words, half)]));
    }
}
