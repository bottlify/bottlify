/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A body (`ir.rs`) written as WGSL, and the text a module is written into.
use crate::ir::*;
use alloc::vec::Vec;
use core::fmt::{self, Write};

/// A module's text. Writing to it cannot fail: with no room left the request ends.
#[derive(Default)]
pub struct Text(pub Vec<u8>);

impl Write for Text {
    fn write_str(&mut self, text: &str) -> fmt::Result {
        self.0.extend_from_slice(text.as_bytes());
        Ok(())
    }
}

impl Text {
    pub fn add(&mut self, text: &str) {
        self.0.extend_from_slice(text.as_bytes());
    }
    pub fn text(&mut self, other: &Text) {
        self.0.extend_from_slice(&other.0);
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn as_str(&self) -> &str {
        // Only text is ever written here.
        unsafe { core::str::from_utf8_unchecked(&self.0) }
    }
}

/// A line of a module.
macro_rules! line {
    ($out:expr, $($part:tt)*) => {{
        let _ = core::fmt::Write::write_fmt(&mut $out, format_args!($($part)*));
        $out.add("\n");
    }};
}
/// A part of one.
macro_rules! part {
    ($out:expr, $($part:tt)*) => {{
        let _ = core::fmt::Write::write_fmt(&mut $out, format_args!($($part)*));
    }};
}
pub(crate) use {line, part};

pub const LANES: [char; 4] = ['x', 'y', 'z', 'w'];

pub fn scalar(base: Base) -> &'static str {
    match base {
        Base::Bool => "bool",
        Base::Uint => "u32",
        Base::Int => "i32",
        Base::Float => "f32",
    }
}

/// What a name begins and ends with, its number between.
fn name(var: Var) -> (&'static str, &'static str) {
    match var {
        Var::Temp => ("r", ""),
        Var::Input => ("v", ""),
        Var::Output => ("o", ""),
        Var::IndexableTemp => ("x", ""),
        Var::InputRange => ("vr", ""),
        Var::ConstantBuffer => ("cb", ""),
        Var::Immediates => ("icb", ""),
        // Not `t`: that is a texture's, which a `let` of the same name would hide.
        Var::Held => ("held", ""),
        Var::Returned => ("returned", ""),
        Var::Texture => ("t", ""),
        Var::Sampler => ("s", ""),
        Var::Uav => ("u", ""),
        Var::Shared => ("g", ""),
        Var::TextureView => ("t", "view"),
        Var::UavView => ("u", "view"),
        Var::SharedView => ("g", "view"),
        Var::UavCount => ("u", "count"),
        Var::Depth => ("oDepth", ""),
        Var::Mask => ("oMask", ""),
        Var::Coverage => ("vCoverage", ""),
        Var::RasterSamples => ("rasterSamples", ""),
        Var::PrimitiveId => ("primitiveId", ""),
        Var::Thread => ("csThread", ""),
        Var::Group => ("csGroup", ""),
        Var::Local => ("csLocal", ""),
        Var::Flat => ("csFlat", ""),
        Var::GeometryInputs => ("vgs", ""),
        Var::GeometryInstance => ("gsInstance", ""),
        Var::GeometryVertices => ("gsVertices", ""),
        Var::GeometryVertex => ("gsVertex", ""),
        Var::HullInputs => ("vicp", ""),
        Var::HullPoints => ("vocp", ""),
        Var::HullPointOutputs => ("cpo", ""),
        Var::HullConstantOutputs => ("pc", ""),
        Var::HullConstants => ("vpc", ""),
        Var::HullPoint => ("hsControlPoint", ""),
        Var::HullInstance => ("hsInstance", ""),
        Var::DomainPoint => ("dsDomain", ""),
    }
}

fn binary(op: Binary) -> &'static str {
    match op {
        Binary::Add => " + ",
        Binary::Subtract => " - ",
        Binary::Multiply => " * ",
        Binary::Divide => " / ",
        Binary::Modulo => " % ",
        Binary::And => " & ",
        Binary::Or => " | ",
        Binary::Xor => " ^ ",
        Binary::ShiftLeft => " << ",
        Binary::ShiftRight => " >> ",
        Binary::Equal => " == ",
        Binary::NotEqual => " != ",
        Binary::Less => " < ",
        Binary::GreaterEqual => " >= ",
        Binary::Both => " && ",
        Binary::Either => " || ",
    }
}

fn function(func: Func) -> &'static str {
    match func {
        Func::Bitcast => "bitcast",
        Func::Make => "",
        Func::MakeArray => "array",
        Func::Select => "select",
        Func::Clamp => "clamp",
        Func::Min => "min",
        Func::Max => "max",
        Func::Abs => "abs",
        Func::Dot => "dot",
        Func::Exp2 => "exp2",
        Func::Log2 => "log2",
        Func::InverseSqrt => "inverseSqrt",
        Func::Sqrt => "sqrt",
        Func::Fract => "fract",
        Func::Round => "round",
        Func::Floor => "floor",
        Func::Ceil => "ceil",
        Func::Trunc => "trunc",
        Func::Sin => "sin",
        Func::Cos => "cos",
        Func::SlopeX => "dpdx",
        Func::SlopeY => "dpdy",
        Func::SlopeXCoarse => "dpdxCoarse",
        Func::SlopeYCoarse => "dpdyCoarse",
        Func::SlopeXFine => "dpdxFine",
        Func::SlopeYFine => "dpdyFine",
        Func::All => "all",
        Func::CountOneBits => "countOneBits",
        Func::CountLeadingZeros => "countLeadingZeros",
        Func::FirstTrailingBit => "firstTrailingBit",
        Func::ReverseBits => "reverseBits",
        Func::ExtractBits => "extractBits",
        Func::InsertBits => "insertBits",
        Func::PackHalves => "pack2x16float",
        Func::UnpackHalves => "unpack2x16float",
        Func::Sample => "textureSample",
        Func::SampleBias => "textureSampleBias",
        Func::SampleLevel => "textureSampleLevel",
        Func::SampleGrad => "textureSampleGrad",
        Func::SampleCompare => "textureSampleCompare",
        Func::SampleCompareLevel => "textureSampleCompareLevel",
        Func::Gather => "textureGather",
        Func::GatherCompare => "textureGatherCompare",
        Func::TextureLoad => "textureLoad",
        Func::TextureStore => "textureStore",
        Func::TextureSize => "textureDimensions",
        Func::TextureLevels => "textureNumLevels",
        Func::TextureLayers => "textureNumLayers",
        Func::TextureSamples => "textureNumSamples",
        Func::AtomicAdd => "atomicAdd",
        Func::AtomicSubtract => "atomicSub",
        Func::StorageBarrier => "storageBarrier",
        Func::WorkgroupBarrier => "workgroupBarrier",
        Func::EmitVertex => "gsEmit",
        Func::CutStrip => "gsCut",
        Func::MultiplyHigh => "umulhi",
        Func::MultiplyHighSigned => "imulhi",
        Func::MaskedDifference => "msad",
        Func::CubeFaceSlope => "cubeFaceSlope",
        Func::SamplePosition => "samplePosition",
        Func::DoubleAdd => "dblAdd",
        Func::DoubleMultiply => "dblMul",
        Func::DoubleDivide => "dblDiv",
        Func::DoubleFused => "dblFma",
        Func::DoubleMin => "dblMin",
        Func::DoubleMax => "dblMax",
        Func::DoubleSaturate => "dblSaturate",
        Func::DoubleEqual => "dblEqual",
        Func::DoubleLess => "dblLess",
        Func::DoubleNan => "dblNan",
        Func::DoubleToFloat => "dblToFloat",
        Func::DoubleToInt => "dblToInt",
        Func::DoubleToUint => "dblToUint",
        Func::DoubleFromFloat => "dblFromFloat",
        Func::DoubleFromInt => "dblFromInt",
        Func::DoubleFromUint => "dblFromUint",
        Func::LoadElement => "load",
        Func::Word => "_word",
        Func::Put => "_put",
        Func::Element => "_element",
        Func::PutElement => "_storeElement",
        Func::Place => "_index",
        Func::Load => "_load",
        Func::Store => "_store",
        Func::Pack => "_pack",
        Func::Unpack => "_unpack",
        Func::AtomicIadd => "_atomic_iadd",
        Func::AtomicAnd => "_atomic_and",
        Func::AtomicOr => "_atomic_or",
        Func::AtomicXor => "_atomic_xor",
        Func::AtomicExchange => "_atomic_exch",
        Func::AtomicCompareExchange => "_atomic_cmp_exch",
        Func::AtomicImax => "_atomic_imax",
        Func::AtomicImin => "_atomic_imin",
        Func::AtomicUmax => "_atomic_umax",
        Func::AtomicUmin => "_atomic_umin",
    }
}

/// A float the translation writes of itself: a whole number or a half.
fn short(out: &mut Text, value: f32) {
    if value == 0.5 {
        out.add("0.5");
        return;
    }
    if value < 0.0 {
        out.add("-");
    }
    part!(*out, "{}.0", value.abs() as u64);
}

pub struct Printer<'a> {
    nodes: &'a [Node],
    args: &'a [Id],
    /// What the immediate constants are called: each phase of a hull shader has its own.
    immediates: &'a str,
    pub out: &'a mut Text,
}

impl Printer<'_> {
    fn ty(&mut self, ty: Ty) {
        if ty.lanes == 1 {
            self.out.add(scalar(ty.base));
        } else {
            part!(*self.out, "vec{}<{}>", ty.lanes, scalar(ty.base));
        }
    }

    fn list(&mut self, first: u32, count: usize) {
        for at in 0..count {
            if at > 0 {
                self.out.add(", ");
            }
            self.expression(self.args[first as usize + at]);
        }
    }

    fn call(&mut self, func: Func, ty: Ty, mut first: u32, count: u8) {
        let mut count = count as usize;
        let word = function(func);
        match func {
            Func::Bitcast => {
                self.out.add("bitcast<");
                self.ty(ty);
                self.out.add(">");
            }
            Func::Make => self.ty(ty),
            Func::MakeArray => {
                self.out.add("array<");
                self.ty(ty);
                part!(*self.out, ", {count}>");
            }
            Func::LoadElement => {
                self.out.add(word);
                self.expression(self.args[first as usize]);
                (first, count) = (first + 1, count - 1);
            }
            _ if word.starts_with('_') => {
                self.expression(self.args[first as usize]);
                self.out.add(word);
                (first, count) = (first + 1, count - 1);
            }
            _ => self.out.add(word),
        }
        self.out.add("(");
        self.list(first, count);
        self.out.add(")");
    }

    pub fn expression(&mut self, id: Id) {
        match self.nodes[id as usize] {
            Node::Name(Var::Immediates, _) => self.out.add(self.immediates),
            Node::Name(var, number) => {
                let (before, after) = name(var);
                self.out.add(before);
                if number != NO_NUMBER {
                    part!(*self.out, "{number}");
                }
                self.out.add(after);
            }
            Node::Uint(value) => part!(*self.out, "{value}u"),
            Node::Bits(value) => part!(*self.out, "0x{value:x}u"),
            Node::Int(value) => part!(*self.out, "{value}"),
            Node::Float(value) => short(self.out, value),
            Node::FloatBits(value) => part!(*self.out, "bitcast<f32>({value}u)"),
            Node::True => self.out.add("true"),
            Node::False => self.out.add("false"),
            Node::Default => self.out.add("default"),
            Node::Index(from, at) => {
                self.expression(from);
                self.out.add("[");
                self.expression(at);
                self.out.add("]");
            }
            Node::Swizzle(from, count, order) => {
                self.expression(from);
                self.out.add(".");
                for lane in 0..count {
                    self.out.0.push(LANES[(order >> (lane * 2) & 3) as usize] as u8);
                }
            }
            Node::Unary(op, a) => {
                self.out.add(match op {
                    Unary::Negate => "-",
                    Unary::Not => "!",
                    Unary::Complement => "~",
                    Unary::Address => "&",
                });
                self.expression(a);
            }
            Node::Binary(op, a, b) => {
                self.expression(a);
                self.out.add(binary(op));
                self.expression(b);
            }
            Node::Whole(a) => {
                self.out.add("(");
                self.expression(a);
                self.out.add(")");
            }
            Node::Call(func, ty, first, count) => self.call(func, ty, first, count),
        }
    }

    fn with(&mut self, before: &str, id: Id, after: &str) {
        self.out.add(before);
        self.expression(id);
        self.out.add(after);
    }

    fn named(&mut self, before: &str, name: Id, value: Id) {
        self.with(before, name, " = ");
        self.with("", value, ";\n");
    }

    fn statement(&mut self, statement: Statement) {
        match statement {
            Statement::Let(name, value) => self.named("let ", name, value),
            Statement::Var(name, value) => self.named("var ", name, value),
            Statement::Assign(place, value) => self.named("", place, value),
            Statement::Drop(value) => self.with("_ = ", value, ";\n"),
            Statement::Do(value) => self.with("", value, ";\n"),
            Statement::If(test) => self.with("if (", test, ") {\n"),
            Statement::Else => self.out.add("} else {\n"),
            Statement::End => self.out.add("}\n"),
            Statement::Loop => self.out.add("loop {\n"),
            Statement::Switch(value) => self.with("switch (", value, ") {\n"),
            Statement::Case(first, count) => {
                let label = self.nodes[self.args[first as usize] as usize];
                if !(count == 1 && matches!(label, Node::Default)) {
                    self.out.add("case ");
                }
                self.list(first, count as usize);
                self.out.add(": {\n");
            }
            Statement::NoOther => self.out.add("default: {}\n"),
            Statement::Break => self.out.add("break;\n"),
            Statement::Continue => self.out.add("continue;\n"),
            Statement::BreakIf(test) => self.with("if (", test, ") { break; }\n"),
            Statement::ContinueIf(test) => self.with("if (", test, ") { continue; }\n"),
            Statement::DiscardIf(test) => self.with("if (", test, ") { discard; }\n"),
            Statement::Return => (),
        }
    }
}

/// The body's statements, a line each, `returned` the line of a return.
pub fn body(ir: &Ir, immediates: &str, returned: &str, out: &mut Text) {
    let (nodes, args) = (ir.nodes.borrow(), ir.args.borrow());
    let mut printer = Printer { nodes: &nodes, args: &args, immediates, out };
    let mut depth = 1usize;
    for &statement in ir.code.borrow().iter() {
        if let Statement::Return = statement {
            line!(*printer.out, "{returned}");
            continue;
        }
        if matches!(statement, Statement::Else | Statement::End) {
            depth -= 1;
        }
        for _ in 0..depth {
            printer.out.add("    ");
        }
        printer.statement(statement);
        if matches!(statement, Statement::If(_) | Statement::Else | Statement::Loop
            | Statement::Switch(_) | Statement::Case(..))
        {
            depth += 1;
        }
    }
}
