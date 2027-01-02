/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A shader's body as tables: expressions and statements, with no word in them of the bytecode
//! they came from or of the language they are written in. A front end writes them, a printer
//! (`wgsl.rs`) reads them.
//!
//! An expression is a node named by its place; it reads nodes made before it, and more than one
//! may read it. Nodes are made through a shared reference, so that one call can hold another.
use alloc::vec::Vec;
use core::cell::RefCell;

/// A node, by its place in `Ir::nodes`.
pub type Id = u32;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Base {
    Bool,
    Uint,
    Int,
    Float,
}

/// A scalar, or a vector of two to four.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Ty {
    pub base: Base,
    pub lanes: u8,
}

pub const fn ty(base: Base, lanes: u8) -> Ty {
    Ty { base, lanes }
}
pub const U1: Ty = ty(Base::Uint, 1);
pub const U2: Ty = ty(Base::Uint, 2);
pub const U4: Ty = ty(Base::Uint, 4);
pub const I1: Ty = ty(Base::Int, 1);
pub const I2: Ty = ty(Base::Int, 2);
pub const I3: Ty = ty(Base::Int, 3);
pub const I4: Ty = ty(Base::Int, 4);
pub const F1: Ty = ty(Base::Float, 1);
pub const F2: Ty = ty(Base::Float, 2);
pub const F3: Ty = ty(Base::Float, 3);
pub const F4: Ty = ty(Base::Float, 4);

/// What a name stands for. Most are numbered, as the shader numbers them.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Var {
    Temp,
    Input,
    Output,
    IndexableTemp,
    InputRange,
    ConstantBuffer,
    Immediates,
    /// A value the translation holds, and whether a subroutine has returned.
    Held,
    Returned,
    Texture,
    Sampler,
    Uav,
    Shared,
    TextureView,
    UavView,
    SharedView,
    UavCount,
    Depth,
    Mask,
    Coverage,
    RasterSamples,
    PrimitiveId,
    Thread,
    Group,
    Local,
    Flat,
    GeometryInputs,
    GeometryInstance,
    GeometryVertices,
    GeometryVertex,
    HullInputs,
    HullPoints,
    HullPointOutputs,
    HullConstantOutputs,
    HullConstants,
    HullPoint,
    HullInstance,
    DomainPoint,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Unary {
    Negate,
    Not,
    Complement,
    Address,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Binary {
    Add,
    Subtract,
    Multiply,
    Divide,
    Modulo,
    And,
    Or,
    Xor,
    ShiftLeft,
    ShiftRight,
    Equal,
    NotEqual,
    Less,
    GreaterEqual,
    Both,
    Either,
}

/// What a call calls. Those of `Word` to `AtomicUmin` belong to the memory their first argument
/// names.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Func {
    /// The same bits as another type, and a value made of values: both of the node's type.
    Bitcast,
    Make,
    /// An array of the node's type, as long as its arguments are many.
    MakeArray,
    Select,
    Clamp,
    Min,
    Max,
    Abs,
    Dot,
    Exp2,
    Log2,
    InverseSqrt,
    Sqrt,
    Fract,
    Round,
    Floor,
    Ceil,
    Trunc,
    Sin,
    Cos,
    SlopeX,
    SlopeY,
    SlopeXCoarse,
    SlopeYCoarse,
    SlopeXFine,
    SlopeYFine,
    All,
    CountOneBits,
    CountLeadingZeros,
    FirstTrailingBit,
    ReverseBits,
    ExtractBits,
    InsertBits,
    PackHalves,
    UnpackHalves,
    Sample,
    SampleBias,
    SampleLevel,
    SampleGrad,
    SampleCompare,
    SampleCompareLevel,
    Gather,
    GatherCompare,
    TextureLoad,
    TextureStore,
    TextureSize,
    TextureLevels,
    TextureLayers,
    TextureSamples,
    AtomicAdd,
    AtomicSubtract,
    StorageBarrier,
    WorkgroupBarrier,
    EmitVertex,
    CutStrip,
    // Written out by the module that needs them (Direct3D's: `d3d10-core/library.rs`).
    MultiplyHigh,
    MultiplyHighSigned, MaskedDifference,
    CubeFaceSlope,
    SamplePosition,
    DoubleAdd,
    DoubleMultiply,
    DoubleDivide,
    DoubleFused,
    DoubleMin,
    DoubleMax,
    DoubleSaturate,
    DoubleEqual,
    DoubleLess,
    DoubleNan,
    DoubleToFloat,
    DoubleToInt,
    DoubleToUint,
    DoubleFromFloat,
    DoubleFromInt,
    DoubleFromUint,
    // A memory's own.
    Word,
    Put,
    Element,
    PutElement,
    LoadElement,
    Place,
    Load,
    Store,
    Pack,
    Unpack,
    AtomicIadd,
    AtomicAnd,
    AtomicOr,
    AtomicXor,
    AtomicExchange,
    AtomicCompareExchange,
    AtomicImax,
    AtomicImin,
    AtomicUmax,
    AtomicUmin,
}

#[derive(Clone, Copy)]
pub enum Node {
    /// A name; `NO_NUMBER` for one of a kind.
    Name(Var, u32),
    Uint(u32),
    /// The same, one whose bits are what is meant.
    Bits(u32),
    Int(i32),
    /// A float of the translation's own, short to write down.
    Float(f32),
    /// Any float, exactly: by its bits.
    FloatBits(u32),
    True,
    False,
    /// The label of a switch's other cases.
    Default,
    Index(Id, Id),
    /// The lanes of a vector: how many, and two bits for each from the lowest.
    Swizzle(Id, u8, u8),
    Unary(Unary, Id),
    Binary(Binary, Id, Id),
    /// An expression one written around it does not take apart.
    Whole(Id),
    /// The function, the node's type, the first argument in `Ir::args` and their count.
    Call(Func, Ty, u32, u8),
}

pub const NO_NUMBER: u32 = u32::MAX;

#[derive(Clone, Copy)]
pub enum Statement {
    /// A value named once, and a place that may be written again.
    Let(Id, Id),
    Var(Id, Id),
    Assign(Id, Id),
    /// A value made for what making it does.
    Drop(Id),
    Do(Id),
    If(Id),
    Else,
    /// The end of an `If`, a `Loop`, a `Switch` or a `Case`.
    End,
    Loop,
    Switch(Id),
    /// The labels: the first in `Ir::args` and their count.
    Case(u32, u32),
    /// The other cases, doing nothing.
    NoOther,
    Break,
    Continue,
    BreakIf(Id),
    ContinueIf(Id),
    DiscardIf(Id),
    /// What the entry point returns is its linker's to say.
    Return,
}

#[derive(Default)]
pub struct Ir {
    pub nodes: RefCell<Vec<Node>>,
    pub args: RefCell<Vec<Id>>,
    pub code: RefCell<Vec<Statement>>,
}

impl Ir {
    pub fn node(&self, node: Node) -> Id {
        let mut nodes = self.nodes.borrow_mut();
        nodes.push(node);
        nodes.len() as Id - 1
    }
    pub fn emit(&self, statement: Statement) {
        self.code.borrow_mut().push(statement);
    }
    /// A list of nodes, by its place in `args`.
    pub fn list(&self, ids: &[Id]) -> u32 {
        let mut args = self.args.borrow_mut();
        args.extend_from_slice(ids);
        (args.len() - ids.len()) as u32
    }

    pub fn var(&self, var: Var, number: u32) -> Id {
        self.node(Node::Name(var, number))
    }
    /// One of a kind.
    pub fn one(&self, var: Var) -> Id {
        self.var(var, NO_NUMBER)
    }
    pub fn uint(&self, value: u32) -> Id {
        self.node(Node::Uint(value))
    }
    pub fn bits(&self, value: u32) -> Id {
        self.node(Node::Bits(value))
    }
    pub fn int(&self, value: i32) -> Id {
        self.node(Node::Int(value))
    }
    pub fn float(&self, value: f32) -> Id {
        self.node(Node::Float(value))
    }
    pub fn index(&self, from: Id, at: Id) -> Id {
        self.node(Node::Index(from, at))
    }
    pub fn unary(&self, op: Unary, a: Id) -> Id {
        self.node(Node::Unary(op, a))
    }
    pub fn binary(&self, op: Binary, a: Id, b: Id) -> Id {
        self.node(Node::Binary(op, a, b))
    }
    pub fn whole(&self, a: Id) -> Id {
        self.node(Node::Whole(a))
    }
    /// A binary operation as a whole.
    pub fn group(&self, op: Binary, a: Id, b: Id) -> Id {
        self.whole(self.binary(op, a, b))
    }
    pub fn call(&self, func: Func, ty: Ty, args: &[Id]) -> Id {
        let first = self.list(args);
        self.node(Node::Call(func, ty, first, args.len() as u8))
    }
    pub fn make(&self, ty: Ty, args: &[Id]) -> Id {
        self.call(Func::Make, ty, args)
    }
    pub fn cast(&self, ty: Ty, a: Id) -> Id {
        self.call(Func::Bitcast, ty, &[a])
    }
    /// The first `count` lanes of a vector.
    pub fn lanes(&self, a: Id, count: u8) -> Id {
        self.node(Node::Swizzle(a, count, 0xe4))
    }
    pub fn lane(&self, a: Id, lane: u8) -> Id {
        self.node(Node::Swizzle(a, 1, lane))
    }
    /// All four, in an order.
    pub fn swizzle(&self, a: Id, order: u8) -> Id {
        self.node(Node::Swizzle(a, 4, order))
    }
}
