/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Each instruction of Shader Model 4 and 5: the declarations, the arithmetic and the flow. Those
//! that read textures are in `sampling.rs`, those over memory in `memory.rs`, the double ones in
//! `doubles.rs`.
use crate::dxbc::Stage;
use crate::ir::*;
use crate::library::texel;
use crate::shader::*;
use crate::sm4::{file, op::*, Instruction, Operand, ABSOLUTE, NEGATED};
use crate::translate::{name_of, Frame, Translator};
use alloc::{vec, vec::Vec};

/// The flag of a declaration that asks for the depth test before the shader.
const EARLY_DEPTH: u32 = 4;
/// A custom block that holds the immediate constants.
const IMMEDIATE_CONSTANTS: u32 = 3;

/// What works a number out of its sources, where a move or a choice only carries them.
fn reckons(opcode: u32) -> bool {
    matches!(opcode, ADD | MUL | DIV | MAD | MIN | MAX | DP2 | DP3 | DP4 | EXP | LOG | RSQ | SQRT | FRC
        | ROUND_NE | ROUND_NI | ROUND_PI | ROUND_Z | RCP | SINCOS | LT | GE | EQ | NE | IADD | INEG
        | IMAD | UMAD | IMAX | IMIN | UMAX | UMIN | ISHL | ISHR | USHR | IMUL | UMUL | UDIV | UADDC
        | USUBB | UBFE | IBFE | BFI | FTOI | FTOU | F32TOF16)
}

impl<'a> Translator<'_, 'a> {
    /// A float function of one value, or of the two a minimum and a maximum are of.
    fn float(&self, instruction: &Instruction, func: Func) {
        let count = if matches!(func, Func::Min | Func::Max) { 2 } else { 1 };
        let args: Vec<Id> = (1..=count)
            .map(|at| self.f(&self.program.operand(instruction, at))).collect();
        self.store_float(instruction, self.ir.call(func, F4, &args));
    }
    fn store_float(&self, instruction: &Instruction, value: Id) {
        let dest = self.program.operand(instruction, 0);
        self.store(&dest, self.of_float(value, instruction.saturate));
    }
    fn float_pair(&self, instruction: &Instruction, op: Binary) {
        let [a, b] = [1, 2].map(|at| self.f(&self.program.operand(instruction, at)));
        self.store_float(instruction, self.ir.group(op, a, b));
    }
    fn dot(&self, instruction: &Instruction, lanes: u8) {
        let [a, b] = [1, 2].map(|at| {
            let operand = self.program.operand(instruction, at);
            if lanes == 4 { self.f(&operand) } else { self.floats(&operand, lanes) }
        });
        let dot = self.ir.call(Func::Dot, F1, &[a, b]);
        self.store_float(instruction, self.ir.make(F4, &[dot]));
    }
    /// A comparison of floats, signed or unsigned: all ones or all zeros a lane.
    fn compare(&self, instruction: &Instruction, ty: Ty, op: Binary) {
        let [a, b] = self.sources(instruction, ty);
        let test = self.ir.group(op, a, b);
        self.store(&self.program.operand(instruction, 0), self.of_bool(test));
    }
    fn sources<const N: usize>(&self, instruction: &Instruction, ty: Ty) -> [Id; N] {
        core::array::from_fn(|k| self.typed(&self.program.operand(instruction, k + 1), ty))
    }
    fn typed(&self, operand: &Operand, ty: Ty) -> Id {
        match ty.base {
            Base::Float => self.f(operand),
            Base::Int => self.i(operand),
            _ => self.u(operand),
        }
    }
    /// A result of integers, its bits kept.
    fn store_whole(&self, instruction: &Instruction, ty: Ty, value: Id) {
        let value = if ty.base == Base::Uint { value } else { self.ir.cast(U4, value) };
        self.store(&self.program.operand(instruction, 0), value);
    }
    fn whole_pair(&self, instruction: &Instruction, ty: Ty, op: Binary) {
        let [a, b] = self.sources(instruction, ty);
        self.store_whole(instruction, ty, self.ir.group(op, a, b));
    }
    fn whole_call(&self, instruction: &Instruction, ty: Ty, func: Func, count: usize) {
        let args: Vec<Id> = (1..=count)
            .map(|at| self.typed(&self.program.operand(instruction, at), ty)).collect();
        self.store_whole(instruction, ty, self.ir.call(func, ty, &args));
    }
    /// Only the low five bits of a count shift.
    fn shift(&self, instruction: &Instruction, ty: Ty, op: Binary) {
        let a = self.typed(&self.program.operand(instruction, 1), ty);
        let b = self.u(&self.program.operand(instruction, 2));
        let count = self.ir.group(Binary::And, b, self.all(31));
        self.store_whole(instruction, ty, self.ir.group(op, a, count));
    }
    /// A product and a sum, as one value.
    fn fused(&self, instruction: &Instruction, ty: Ty) -> Id {
        let [a, b, c] = self.sources(instruction, ty);
        let ir = &self.ir;
        ir.whole(ir.binary(Binary::Add, ir.binary(Binary::Multiply, a, b), c))
    }
    /// A word in every lane.
    pub fn all(&self, word: u32) -> Id {
        self.ir.make(U4, &[self.ir.uint(word)])
    }
    /// The same, of bits.
    fn ones(&self) -> Id {
        self.ir.make(U4, &[self.ir.bits(u32::MAX)])
    }
    fn zero_test(&self, value: Id, op: Binary) -> Id {
        self.ir.binary(op, value, self.all(0))
    }

    /// The high and low halves of a product, of no helper where the high one is not kept.
    fn multiply(&self, instruction: &Instruction, signed: bool) {
        let ir = &self.ir;
        if self.program.operand(instruction, 0).file != file::NULL {
            self.need(if signed { "imulhi" } else { "umulhi" });
        }
        let [b, c] = [2, 3].map(|at| self.program.operand(instruction, at));
        if signed {
            let (x, y) = (self.i(&b), self.i(&c));
            let high = ir.call(Func::MultiplyHighSigned, U4, &[ir.cast(U4, x), ir.cast(U4, y)]);
            self.store_pair(instruction, high, ir.cast(U4, ir.group(Binary::Multiply, x, y)));
        } else {
            let (x, y) = (self.u(&b), self.u(&c));
            let high = ir.call(Func::MultiplyHigh, U4, &[x, y]);
            self.store_pair(instruction, high, ir.group(Binary::Multiply, x, y));
        }
    }

    /// Division by zero answers all ones in both halves; WGSL's the dividend and zero.
    fn divide(&self, instruction: &Instruction) {
        let ir = &self.ir;
        let [b, c] = [2, 3].map(|at| self.u(&self.program.operand(instruction, at)));
        let by_zero = self.zero_test(c, Binary::Equal);
        let [quotient, rest] = [Binary::Divide, Binary::Modulo].map(|op| {
            ir.call(Func::Select, U4, &[ir.group(op, b, c), self.ones(), by_zero])
        });
        self.store_pair(instruction, quotient, rest);
    }

    /// WGSL saturates to the largest integer a float holds below the type's top; Direct3D to the
    /// top itself.
    fn to_whole(&self, instruction: &Instruction, signed: bool) {
        let ir = &self.ir;
        let value = self.hold(self.f(&self.program.operand(instruction, 1)));
        let (ty, top, limit) = if signed {
            (I4, ir.make(I4, &[ir.int(i32::MAX)]), 2147483648.0)
        } else {
            (U4, self.ones(), 4294967296.0)
        };
        let past = ir.binary(Binary::GreaterEqual, value, ir.make(F4, &[ir.float(limit)]));
        // What is no number is nought, where a card's own clamp takes it for the least.
        let number = ir.binary(Binary::Equal, value, value);
        let nought = ir.make(ty, &[if signed { ir.int(0) } else { ir.uint(0) }]);
        let whole = ir.call(Func::Select, ty, &[nought, ir.make(ty, &[value]), number]);
        let whole = ir.call(Func::Select, ty, &[whole, top, past]);
        self.store_whole(instruction, ty, whole);
    }

    /// Each lane by a function of scalars, the sources each made once.
    fn by_lane(&self, instruction: &Instruction, count: usize, each: impl Fn(&[Id]) -> Id) {
        self.lanes_of(instruction, (1..=count)
            .map(|at| self.u(&self.program.operand(instruction, at))).collect(), each);
    }
    fn lanes_of(&self, instruction: &Instruction, sources: Vec<Id>, each: impl Fn(&[Id]) -> Id) {
        let held: Vec<Id> = sources.into_iter().map(|value| self.hold(value)).collect();
        let lanes: Vec<Id> = (0..4).map(|lane| {
            let of: Vec<Id> = held.iter().map(|&value| self.ir.lane(value, lane)).collect();
            each(&of)
        }).collect();
        self.store(&self.program.operand(instruction, 0), self.ir.make(U4, &lanes));
    }
    fn low_bits(&self, value: Id) -> Id {
        self.ir.binary(Binary::And, value, self.ir.uint(31))
    }

    fn carry(&self, instruction: &Instruction, add: bool) {
        let ir = &self.ir;
        let [left, right] = [2, 3].map(|at| self.program.operand(instruction, at));
        let names = [self.held(), self.held()];
        ir.emit(Statement::Let(names[0], self.u(&left)));
        ir.emit(Statement::Let(names[1], self.u(&right)));
        let [x, y] = names;
        let op = if add { Binary::Add } else { Binary::Subtract };
        let result = self.hold(ir.binary(op, x, y));
        self.store(&self.program.operand(instruction, 0), result);
        let (a, b) = if add { (result, x) } else { (x, y) };
        self.store(&self.program.operand(instruction, 1), ir.call(Func::Select, U4,
            &[self.all(0), self.all(1), ir.binary(Binary::Less, a, b)]));
    }

    fn swap(&self, instruction: &Instruction) {
        let ir = &self.ir;
        let [first, second, condition, left, right] =
            core::array::from_fn(|at| self.program.operand(instruction, at));
        let [test, x, y] = [self.held(), self.held(), self.held()];
        ir.emit(Statement::Let(test, self.zero_test(self.u(&condition), Binary::NotEqual)));
        ir.emit(Statement::Let(x, self.moved(&left)));
        ir.emit(Statement::Let(y, self.moved(&right)));
        self.store(&first, ir.call(Func::Select, U4, &[x, y, test]));
        self.store(&second, ir.call(Func::Select, U4, &[y, x, test]));
    }

    /// The highest bit that differs from the sign, counted from the top; none is all ones.
    fn first_high(&self, instruction: &Instruction, signed: bool) {
        let ir = &self.ir;
        let mut value = self.u(&self.program.operand(instruction, 1));
        if signed {
            let held = self.hold(value);
            let sign = ir.binary(Binary::ShiftRight, ir.cast(I4, held), self.all(31));
            value = ir.group(Binary::Xor, held, ir.cast(U4, sign));
        }
        let count = ir.call(Func::CountLeadingZeros, U4, &[value]);
        let none = self.zero_test(value, Binary::Equal);
        self.store(&self.program.operand(instruction, 0),
            ir.call(Func::Select, U4, &[count, self.ones(), none]));
    }

    /// A vertex of a geometry shader's stream, and the end of the strip it builds.
    fn emit_vertex(&self, instruction: &Instruction) {
        let opcode = instruction.opcode;
        if self.stage != Stage::Geometry {
            self.unsupported(name_of(opcode));
            return;
        }
        let stream = if opcode >= EMIT_STREAM {
            self.program.number(&self.program.operand(instruction, 0))
        } else {
            0
        };
        let call = |func| {
            self.ir.emit(Statement::Do(self.ir.call(func, U1, &[self.ir.uint(stream)])));
        };
        if !matches!(opcode, CUT | CUT_STREAM) {
            call(Func::EmitVertex);
        }
        if !matches!(opcode, EMIT | EMIT_STREAM) {
            call(Func::CutStrip);
        }
    }

    fn declare_input(&self, instruction: &Instruction) {
        let dest = self.program.operand(instruction, 0);
        if dest.file != file::INPUT {
            return;
        }
        let first = self.program.number(&dest);
        let register = match dest.places() {
            [_, second, ..] if self.stage == Stage::Geometry => second.value,
            _ => first,
        };
        let mut shader = self.shader.borrow_mut();
        shader.input_registers = shader.input_registers.max(register.saturating_add(1));
        if instruction.opcode != DCL_INPUT_PS_SGV {
            let mode = instruction.control & 0xf;
            match shader.interpolation.iter_mut().find(|one| one.0 == first) {
                Some(one) => one.1 = mode,
                None => shader.interpolation.push((first, mode)),
            }
        }
    }

    fn declare_resource(&self, instruction: &Instruction) {
        let slot = self.program.number(&self.program.operand(instruction, 0));
        let extra = self.program.extra_of(instruction).first().copied().unwrap_or(0);
        let typed = instruction.opcode == DCL_RESOURCE;
        let structured = instruction.opcode == DCL_RESOURCE_STRUCTURED;
        let dimension = if typed { instruction.control & 0x1f } else { dimension::BUFFER };
        let options = self.options;
        self.shader.borrow_mut().textures.push(Texture {
            slot,
            dimension,
            returned: if typed { extra & 0xf } else { returned::UINT },
            comparison: false,
            sampled: false,
            multisampled: typed && dimension == dimension::TEXTURE2DMS
                && options.multisampled.contains(&slot),
            depth: typed && options.depth.contains(&slot),
            stencil: typed && options.stencil.contains(&slot),
            structure: if typed {
                Structure::Typed
            } else if structured {
                Structure::Structured
            } else {
                Structure::Raw
            },
            stride: if structured { extra } else { 0 },
        });
        if typed && dimension == dimension::BUFFER {
            self.need("bufferElement");
        }
    }

    fn declare_view(&self, instruction: &Instruction) {
        let slot = self.program.number(&self.program.operand(instruction, 0));
        let extra = self.program.extra_of(instruction).first().copied().unwrap_or(0);
        let typed = instruction.opcode == DCL_UAV_TYPED;
        let structured = instruction.opcode == DCL_UAV_STRUCTURED;
        let dimension = if typed { instruction.control & 0x1f } else { dimension::BUFFER };
        let texture = typed && dimension != dimension::BUFFER;
        let format = of_slot(&self.options.formats, slot).filter(|_| typed);
        let packed = format.filter(|format| texel(format).is_some());
        // Two elements of one word are stored at once, and neither loses the other.
        let narrow = !texture && packed.and_then(texel).is_some_and(|one| one.bytes < 4);
        if packed == Some("rg11b10ufloat") {
            self.need("unsignedFloat");
        }
        self.shader.borrow_mut().uavs.push(Uav {
            slot,
            structure: if typed {
                Structure::Typed
            } else if structured {
                Structure::Structured
            } else {
                Structure::Raw
            },
            dimension,
            returned: if typed { extra & 0xf } else { returned::UINT },
            stride: if structured { extra } else { 0 },
            counter: structured && instruction.control >> 12 & 1 == 1,
            counted: false,
            atomic: narrow,
            loaded: false,
            format: format.filter(|_| packed.is_none()),
            words: texture && (self.atomic_views.contains(&slot) || packed.is_some()),
            packed,
            atomics: Vec::new(),
        });
        if typed && !texture {
            self.need("bufferElement");
            if packed.is_none() {
                self.need("storeElement");
            }
        }
    }

    fn declare_shared(&self, instruction: &Instruction) {
        let slot = self.program.number(&self.program.operand(instruction, 0));
        let extra = self.program.extra_of(instruction);
        let of = |at: usize| extra.get(at).copied().unwrap_or(0) as u64;
        let structured = instruction.opcode == DCL_TGSM_STRUCTURED;
        let bytes = if structured { of(0).saturating_mul(of(1)) } else { of(0) };
        self.shader.borrow_mut().shared.push(Shared {
            slot,
            words: bytes.div_ceil(4) as u32,
            stride: if structured { of(0) as u32 } else { 0 },
            atomic: false,
            atomics: Vec::new(),
        });
    }

    /// A declaration, or false for what is not one.
    fn declare(&self, instruction: &Instruction) -> bool {
        let extra = self.program.extra_of(instruction);
        match instruction.opcode {
            DCL_GLOBAL_FLAGS => {
                if instruction.control & EARLY_DEPTH != 0 {
                    self.shader.borrow_mut().early_depth = true;
                }
            }
            // What a tessellation or geometry stage is, which its linker reads of the stream.
            HS_DECLS..=HS_JOIN_PHASE
            | DCL_INPUT_CONTROL_POINT_COUNT..=DCL_HS_JOIN_PHASE_INSTANCE_COUNT
            | DCL_OUTPUT_SGV | DCL_GS_OUTPUT_PRIMITIVE_TOPOLOGY..=DCL_MAX_OUTPUT_VERTEX_COUNT
            | DCL_GS_INSTANCE_COUNT | DCL_STREAM | NOP | DCL_FUNCTION_BODY => (),
            DCL_TEMPS => {
                self.shader.borrow_mut().temps = extra.first().copied().unwrap_or(0);
            }
            DCL_INDEXABLE_TEMP => {
                let [number, size] = [0, 1].map(|at| self.program.extra(instruction, at));
                self.shader.borrow_mut().arrays.push((number, size));
            }
            DCL_CONSTANT_BUFFER => {
                let dest = self.program.operand(instruction, 0);
                let slot = self.program.number(&dest);
                let declared = dest.places().get(1).map_or(0, |place| place.value);
                let size = declared.max(of_slot(&self.options.sizes, slot).unwrap_or(0));
                self.shader.borrow_mut().buffers.push(ConstantBuffer { slot, size,
                    indexed: false });
            }
            DCL_SAMPLER => {
                let slot = self.program.number(&self.program.operand(instruction, 0));
                self.shader.borrow_mut().samplers.push(Sampler { slot,
                    comparison: instruction.control & 0xf == 1, non_filtering: false });
            }
            DCL_RESOURCE | DCL_RESOURCE_RAW | DCL_RESOURCE_STRUCTURED =>
                self.declare_resource(instruction),
            DCL_INPUT..=DCL_INPUT_PS_SIV => self.declare_input(instruction),
            DCL_OUTPUT | DCL_OUTPUT_SIV => {
                let dest = self.program.operand(instruction, 0);
                if dest.file == file::OUTPUT {
                    let end = self.program.number(&dest).saturating_add(1);
                    let mut shader = self.shader.borrow_mut();
                    shader.output_registers = shader.output_registers.max(end);
                }
            }
            DCL_THREAD_GROUP => {
                self.shader.borrow_mut().thread_group = extra.iter().take(3).copied().collect();
            }
            DCL_UAV_TYPED..=DCL_UAV_STRUCTURED => self.declare_view(instruction),
            DCL_TGSM_RAW | DCL_TGSM_STRUCTURED => self.declare_shared(instruction),
            DCL_INDEX_RANGE => self.declare_range(instruction),
            DCL_FUNCTION_TABLE => self.declare_table(instruction),
            DCL_INTERFACE => self.declare_pointer(instruction),
            CUSTOMDATA => {
                if instruction.control == IMMEDIATE_CONSTANTS {
                    let rows = extra.chunks_exact(4).map(|row| [row[0], row[1], row[2], row[3]]);
                    self.shader.borrow_mut().immediates.extend(rows);
                }
            }
            _ => return false,
        }
        true
    }

    /// The flow of the program, or false for what is none of it.
    fn flow(&self, instruction: &Instruction, frame: Frame) -> bool {
        let ir = &self.ir;
        match instruction.opcode {
            IF => self.open(Statement::If(self.test(instruction))),
            ELSE => {
                if self.depth.get() < 2 {
                    self.program.damaged.set(true);
                }
                ir.emit(Statement::Else);
            }
            ENDIF => self.close(),
            LOOP => self.open(Statement::Loop),
            ENDLOOP => {
                self.close();
                self.carry_return(frame);
            }
            SWITCH => {
                let value = self.u(&self.program.operand(instruction, 0));
                self.begin_switch(ir.lane(value, 0));
            }
            CASE | DEFAULT => self.label(instruction),
            ENDSWITCH => self.end_switch(frame),
            CALL | CALLC => {
                let conditional = instruction.opcode == CALLC;
                let named = self.program.operand(instruction, conditional as usize);
                let name = (false, named.number().map_or(-1, i64::from));
                if conditional {
                    self.open(Statement::If(self.test(instruction)));
                }
                self.call(name);
                if conditional {
                    self.close();
                }
            }
            INTERFACE_CALL => self.interface_call(instruction),
            BREAK => ir.emit(Statement::Break),
            BREAKC => ir.emit(Statement::BreakIf(self.test(instruction))),
            CONTINUE => ir.emit(Statement::Continue),
            CONTINUEC => ir.emit(Statement::ContinueIf(self.test(instruction))),
            DISCARD if self.stage != Stage::Pixel =>
                self.unsupported("discard outside a pixel shader"),
            DISCARD => ir.emit(Statement::DiscardIf(self.test(instruction))),
            RET => self.leave(frame),
            RETC => {
                self.open(Statement::If(self.test(instruction)));
                self.leave(frame);
                self.close();
            }
            _ => return false,
        }
        true
    }

    /// The arithmetic, or false for what is none.
    fn arithmetic(&self, instruction: &Instruction) -> bool {
        let ir = &self.ir;
        let operand = |at| self.program.operand(instruction, at);
        match instruction.opcode {
            // A move copies bits; a source's modifier makes it a float's.
            MOV => {
                let source = operand(1);
                let value = if instruction.saturate || source.modifier != 0 {
                    self.of_float(self.f(&source), instruction.saturate)
                } else {
                    self.u(&source)
                };
                self.store(&operand(0), value);
            }
            MOVC => {
                let (other, one) = (self.moved(&operand(3)), self.moved(&operand(2)));
                let test = self.zero_test(self.u(&operand(1)), Binary::NotEqual);
                let chosen = ir.call(Func::Select, U4, &[other, one, test]);
                self.store(&operand(0), if instruction.saturate {
                    self.of_float(ir.cast(F4, chosen), true)
                } else {
                    chosen
                });
            }
            ADD => self.float_pair(instruction, Binary::Add),
            MUL => self.float_pair(instruction, Binary::Multiply),
            DIV => self.float_pair(instruction, Binary::Divide),
            MAD => self.store_float(instruction, self.fused(instruction, F4)),
            MIN => self.float(instruction, Func::Min),
            MAX => self.float(instruction, Func::Max),
            DP2 => self.dot(instruction, 2),
            DP3 => self.dot(instruction, 3),
            DP4 => self.dot(instruction, 4),
            EXP => self.float(instruction, Func::Exp2),
            LOG => self.float(instruction, Func::Log2),
            RSQ => self.float(instruction, Func::InverseSqrt),
            SQRT => self.float(instruction, Func::Sqrt),
            FRC => self.float(instruction, Func::Fract),
            ROUND_NE => self.float(instruction, Func::Round),
            ROUND_NI => self.float(instruction, Func::Floor),
            ROUND_PI => self.float(instruction, Func::Ceil),
            ROUND_Z => self.float(instruction, Func::Trunc),
            RCP => {
                let one = ir.make(F4, &[ir.float(1.0)]);
                let value = ir.group(Binary::Divide, one, self.f(&operand(1)));
                self.store_float(instruction, value);
            }
            SINCOS => {
                let source = operand(2);
                let [sin, cos] = [Func::Sin, Func::Cos].map(|func| {
                    self.of_float(ir.call(func, F4, &[self.f(&source)]), instruction.saturate)
                });
                self.store_pair(instruction, sin, cos);
            }
            DERIV_RTX => self.float(instruction, Func::SlopeX),
            DERIV_RTY => self.float(instruction, Func::SlopeY),
            DERIV_RTX_COARSE => self.float(instruction, Func::SlopeXCoarse),
            DERIV_RTX_FINE => self.float(instruction, Func::SlopeXFine),
            DERIV_RTY_COARSE => self.float(instruction, Func::SlopeYCoarse),
            DERIV_RTY_FINE => self.float(instruction, Func::SlopeYFine),
            LT => self.compare(instruction, F4, Binary::Less),
            GE => self.compare(instruction, F4, Binary::GreaterEqual),
            EQ => self.compare(instruction, F4, Binary::Equal),
            // What is no number is unequal to all: Vulkan's `!=` has it equal.
            NE => {
                let [a, b] = self.sources(instruction, F4);
                let test = ir.unary(Unary::Not, ir.group(Binary::Equal, a, b));
                self.store(&operand(0), self.of_bool(test));
            }
            MSAD => {
                self.need("msad");
                let sources: [Id; 3] = self.sources(instruction, U4);
                self.store(&operand(0), ir.call(Func::MaskedDifference, U4, &sources));
            }
            IEQ => self.compare(instruction, I4, Binary::Equal),
            INE => self.compare(instruction, I4, Binary::NotEqual),
            IGE => self.compare(instruction, I4, Binary::GreaterEqual),
            ILT => self.compare(instruction, I4, Binary::Less),
            UGE => self.compare(instruction, U4, Binary::GreaterEqual),
            ULT => self.compare(instruction, U4, Binary::Less),
            IADD => self.whole_pair(instruction, I4, Binary::Add),
            AND => self.whole_pair(instruction, U4, Binary::And),
            OR => self.whole_pair(instruction, U4, Binary::Or),
            XOR => self.whole_pair(instruction, U4, Binary::Xor),
            IMAD => self.store_whole(instruction, I4, self.fused(instruction, I4)),
            UMAD => self.store_whole(instruction, U4, self.fused(instruction, U4)),
            IMUL => self.multiply(instruction, true),
            UMUL => self.multiply(instruction, false),
            UDIV => self.divide(instruction),
            IMAX => self.whole_call(instruction, I4, Func::Max, 2),
            IMIN => self.whole_call(instruction, I4, Func::Min, 2),
            UMAX => self.whole_call(instruction, U4, Func::Max, 2),
            UMIN => self.whole_call(instruction, U4, Func::Min, 2),
            COUNTBITS => self.whole_call(instruction, U4, Func::CountOneBits, 1),
            FIRSTBIT_LO => self.whole_call(instruction, U4, Func::FirstTrailingBit, 1),
            BFREV => self.whole_call(instruction, U4, Func::ReverseBits, 1),
            FIRSTBIT_HI => self.first_high(instruction, false),
            FIRSTBIT_SHI => self.first_high(instruction, true),
            INEG | NOT => {
                let (ty, op) = if instruction.opcode == INEG {
                    (I4, Unary::Negate)
                } else {
                    (U4, Unary::Complement)
                };
                let value = ir.whole(ir.unary(op, self.typed(&operand(1), ty)));
                self.store_whole(instruction, ty, value);
            }
            ISHL => self.shift(instruction, U4, Binary::ShiftLeft),
            ISHR => self.shift(instruction, I4, Binary::ShiftRight),
            USHR => self.shift(instruction, U4, Binary::ShiftRight),
            ITOF => self.store_float(instruction, ir.make(F4, &[self.i(&operand(1))])),
            UTOF => self.store_float(instruction, ir.make(F4, &[self.u(&operand(1))])),
            FTOI => self.to_whole(instruction, true),
            FTOU => self.to_whole(instruction, false),
            UBFE => self.by_lane(instruction, 3, |of| ir.call(Func::ExtractBits, U1,
                &[of[2], self.low_bits(of[1]), self.low_bits(of[0])])),
            IBFE => self.by_lane(instruction, 3, |of| ir.cast(U1, ir.call(Func::ExtractBits, I1,
                &[ir.cast(I1, of[2]), self.low_bits(of[1]), self.low_bits(of[0])]))),
            BFI => self.by_lane(instruction, 4, |of| ir.call(Func::InsertBits, U1,
                &[of[3], of[2], self.low_bits(of[1]), self.low_bits(of[0])])),
            F32TOF16 => self.lanes_of(instruction, vec![self.moved(&operand(1))], |of| {
                let pair = ir.make(F2, &[ir.cast(F1, of[0]), ir.float(0.0)]);
                let halves = ir.call(Func::PackHalves, U1, &[pair]);
                ir.group(Binary::And, halves, ir.bits(0xffff))
            }),
            F16TOF32 => {
                // A modifier is of the half's own sign.
                let source = operand(1);
                let size = if source.modifier & ABSOLUTE != 0 { 0x7fff } else { 0xffff };
                let bits = self.bits(&source);
                self.lanes_of(instruction, vec![bits], |of| {
                    let low = if source.modifier & NEGATED == 0 {
                        ir.binary(Binary::And, of[0], ir.bits(size))
                    } else {
                        ir.group(Binary::Xor, ir.group(Binary::And, of[0], ir.bits(size)),
                            ir.bits(0x8000))
                    };
                    ir.cast(U1, ir.lane(ir.call(Func::UnpackHalves, F2, &[low]), 0))
                });
            }
            UADDC => self.carry(instruction, true),
            USUBB => self.carry(instruction, false),
            SWAPC => self.swap(instruction),
            _ => return false,
        }
        true
    }

    /// The instructions over doubles, textures and memory, or false for what is none of them.
    fn access(&self, instruction: &Instruction) -> bool {
        match instruction.opcode {
            DADD..=DMUL | DMOV | DMOVC | DDIV..=DRCP => self.double_result(instruction),
            DEQ..=DNE | DTOF | DTOI | DTOU => self.words_of_doubles(instruction),
            FTOD | ITOD | UTOD => self.doubles_of_words(instruction),
            SAMPLE => self.sample(instruction),
            SAMPLE_L => self.sample_level(instruction),
            SAMPLE_B => self.sample_bias(instruction),
            SAMPLE_D => self.sample_gradients(instruction),
            SAMPLE_C | SAMPLE_C_LZ => self.sample_compare(instruction),
            LD | LD_MS => self.load_texel(instruction),
            LOD => self.level_of_detail(instruction),
            EVAL_CENTROID | EVAL_SAMPLE_INDEX | EVAL_SNAPPED => self.evaluate(instruction),
            SAMPLE_INFO | SAMPLE_POS => self.sample_facts(instruction),
            RESINFO => self.resource_size(instruction),
            GATHER4 | GATHER4_C | GATHER4_PO | GATHER4_PO_C => self.gather(instruction),
            LD_RAW | LD_STRUCTURED => self.load_words(instruction),
            STORE_RAW | STORE_STRUCTURED => self.store_words(instruction),
            LD_UAV_TYPED => self.load_typed(instruction),
            STORE_UAV_TYPED => self.store_typed(instruction),
            ATOMIC_AND..=ATOMIC_UMIN | IMM_ATOMIC_IADD..=IMM_ATOMIC_UMIN =>
                self.atomic(instruction),
            IMM_ATOMIC_ALLOC | IMM_ATOMIC_CONSUME => self.count(instruction),
            BUFINFO => self.buffer_size(instruction),
            SYNC => self.sync(instruction),
            EMIT | EMITTHENCUT | CUT | EMIT_STREAM | CUT_STREAM | EMITTHENCUT_STREAM =>
                self.emit_vertex(instruction),
            _ => return false,
        }
        true
    }

    pub(crate) fn instruction(&self, instruction: &Instruction, frame: Frame) {
        if !matches!(instruction.opcode, CASE | DEFAULT | ENDSWITCH) {
            self.open_case();
        }
        if reckons(instruction.opcode) {
            self.name_written(instruction);
        }
        if !(self.declare(instruction) || self.flow(instruction, frame)
            || self.arithmetic(instruction) || self.access(instruction))
        {
            self.unsupported(name_of(instruction.opcode));
        }
        self.written.borrow_mut().clear();
    }
}
