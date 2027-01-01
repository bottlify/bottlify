/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The syntax tree of a shader as it is written: names are names, nothing has a type yet.

use super::preprocess::Pos;
use super::prelude::*;

/// A name and where it stands.
#[derive(Clone, Copy, Debug)]
pub struct Name<'a> {
    pub text: &'a str,
    pub at: Pos,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Op {
    Add,
    Sub,
    Mul,
    Div,
    Rem,
    Shl,
    Shr,
    And,
    Or,
    Xor,
    AndAnd,
    OrOr,
    XorXor,
    Lt,
    Gt,
    Le,
    Ge,
    Eq,
    Ne,
    Not,
    Invert,
    Inc,
    Dec,
}

const OPS: [&str; 23] = [
    "+", "-", "*", "/", "%", "<<", ">>", "&", "|", "^", "&&", "||", "^^", "<", ">", "<=", ">=",
    "==", "!=", "!", "~", "++", "--",
];

impl Op {
    pub fn text(self) -> &'static str {
        OPS[self as usize]
    }

    pub fn named(text: &str) -> Option<Op> {
        use Op::*;
        const ALL: [Op; 23] = [
            Add, Sub, Mul, Div, Rem, Shl, Shr, And, Or, Xor, AndAnd, OrOr, XorXor, Lt, Gt, Le, Ge,
            Eq, Ne, Not, Invert, Inc, Dec,
        ];
        Some(ALL[OPS.iter().position(|one| *one == text)?])
    }
}

/// A literal; a double's value is the one a float's was rounded from.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Literal {
    Int(i32),
    Uint(u32),
    Float(f32),
    Double(f64),
    Bool(bool),
}

pub struct Expr<'a> {
    pub at: Pos,
    pub node: Node<'a>,
    /// How many nodes lie under it, one in another: what walks the tree recurses so deep.
    pub height: u32,
}

impl<'a> Expr<'a> {
    pub fn new(at: Pos, node: Node<'a>) -> Expr<'a> {
        let all = |list: &[Expr]| list.iter().map(|one| one.height).max().unwrap_or(0);
        let under = match &node {
            Node::Literal(_) | Node::Name(_) => 0,
            Node::Field(a, _) | Node::Length(a) | Node::Unary(_, a) | Node::Postfix(_, a) => {
                a.height
            }
            Node::Index(a, b) | Node::Binary(_, a, b) | Node::Assign(_, a, b) => {
                a.height.max(b.height)
            }
            Node::Conditional(a, b, c) => a.height.max(b.height).max(c.height),
            Node::Sequence(list)
            | Node::Construct(_, list)
            | Node::Call(_, list)
            | Node::List(list) => all(list),
        };
        Expr { at, node, height: under + 1 }
    }
}

pub enum Node<'a> {
    Literal(Literal),
    Name(&'a str),
    Field(Box<Expr<'a>>, &'a str),
    /// `x.length()`
    Length(Box<Expr<'a>>),
    Index(Box<Expr<'a>>, Box<Expr<'a>>),
    Unary(Op, Box<Expr<'a>>),
    Postfix(Op, Box<Expr<'a>>),
    Binary(Op, Box<Expr<'a>>, Box<Expr<'a>>),
    /// With the operator of `+=` and its like.
    Assign(Option<Op>, Box<Expr<'a>>, Box<Expr<'a>>),
    Conditional(Box<Expr<'a>>, Box<Expr<'a>>, Box<Expr<'a>>),
    Sequence(Vec<Expr<'a>>),
    Construct(TypeSpec<'a>, Vec<Expr<'a>>),
    Call(&'a str, Vec<Expr<'a>>),
    /// `{ a, b }`, which initializes a declaration only.
    List(Vec<Expr<'a>>),
}

/// An array dimension, None for `[]`.
pub type Dims<'a> = Vec<Option<Expr<'a>>>;

/// A type as written, its array dimensions outermost first.
pub struct TypeSpec<'a> {
    pub at: Name<'a>,
    pub kind: Spec<'a>,
    pub arrays: Dims<'a>,
}

pub enum Spec<'a> {
    /// The language's own.
    Basic(super::types::Type),
    Named(&'a str),
    Struct(StructDef<'a>),
}

pub struct StructDef<'a> {
    pub name: Option<&'a str>,
    pub members: Vec<Member<'a>>,
}

/// Members of one type in a struct or a block.
pub struct Member<'a> {
    pub qualifiers: Qualifiers<'a>,
    pub ty: TypeSpec<'a>,
    pub declarators: Vec<Declarator<'a>>,
}

pub struct Declarator<'a> {
    pub name: Name<'a>,
    pub arrays: Dims<'a>,
    pub initializer: Option<Expr<'a>>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Storage {
    Const,
    Attribute,
    Uniform,
    Varying,
    In,
    Out,
    Buffer,
    Shared,
}

impl Storage {
    pub fn text(self) -> &'static str {
        ["const", "attribute", "uniform", "varying", "in", "out", "buffer", "shared"]
            [self as usize]
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Interpolation {
    Flat,
    Smooth,
    NoPerspective,
}

impl Interpolation {
    pub fn text(self) -> &'static str {
        ["flat", "smooth", "noperspective"][self as usize]
    }
}

/// The memory qualifiers, in the order of a set's bits.
pub const MEMORY: [&str; 5] = ["coherent", "volatile", "restrict", "readonly", "writeonly"];

#[derive(Clone, Copy, PartialEq, Eq, Default, Debug)]
pub struct Memory(pub u8);

impl Memory {
    pub const READONLY: u8 = 8;
    pub const WRITEONLY: u8 = 16;

    pub fn has(self, bit: u8) -> bool {
        self.0 & bit != 0
    }
}

pub struct LayoutEntry<'a> {
    pub name: Name<'a>,
    pub value: Option<Expr<'a>>,
}

pub struct Qualifiers<'a> {
    pub at: Name<'a>,
    pub storage: Option<Storage>,
    pub invariant: bool,
    pub precise: bool,
    pub centroid: bool,
    pub sample: bool,
    pub patch: bool,
    pub interpolation: Option<Interpolation>,
    pub layout: Vec<LayoutEntry<'a>>,
    pub memory: Memory,
    /// The memory qualifier written first, for a message.
    pub first_memory: &'static str,
    /// `subroutine` alone (an empty list) or with the types it names.
    pub subroutine: Option<Vec<Name<'a>>>,
}

pub struct Variables<'a> {
    pub at: Pos,
    pub qualifiers: Qualifiers<'a>,
    pub ty: TypeSpec<'a>,
    pub declarators: Vec<Declarator<'a>>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Direction {
    In,
    Out,
    InOut,
}

pub struct Param<'a> {
    pub at: Pos,
    pub name: Option<&'a str>,
    pub ty: TypeSpec<'a>,
    pub arrays: Dims<'a>,
    pub direction: Direction,
    pub constant: bool,
    pub memory: Memory,
    pub first_memory: &'static str,
}

pub struct Function<'a> {
    pub name: Name<'a>,
    pub returns: TypeSpec<'a>,
    pub params: Vec<Param<'a>>,
    pub body: Option<Vec<Stmt<'a>>>,
    pub qualifiers: Qualifiers<'a>,
}

/// An interface block.
pub struct Block<'a> {
    pub at: Pos,
    pub qualifiers: Qualifiers<'a>,
    pub name: Name<'a>,
    pub members: Vec<Member<'a>>,
    pub instance: Option<Declarator<'a>>,
}

pub enum Decl<'a> {
    Variables(Variables<'a>),
    Function(Function<'a>),
    Block(Block<'a>),
    /// `layout(...) in;`
    Defaults(Pos, Qualifiers<'a>),
    Invariant(Pos, Vec<Name<'a>>),
    Precise(Vec<Name<'a>>),
    /// A `precision` statement.
    Empty,
}

pub struct Stmt<'a> {
    pub at: Pos,
    pub kind: StmtKind<'a>,
}

/// A loop's or an `if`'s condition.
pub enum Test<'a> {
    Expr(Expr<'a>),
    /// `while (bool b = f())`
    Declares { at: Pos, ty: TypeSpec<'a>, name: Name<'a>, value: Expr<'a> },
}

pub enum StmtKind<'a> {
    Empty,
    Block(Vec<Stmt<'a>>),
    Declaration(Decl<'a>),
    Expr(Expr<'a>),
    If(Expr<'a>, Box<Stmt<'a>>, Option<Box<Stmt<'a>>>),
    While(Test<'a>, Box<Stmt<'a>>),
    Do(Box<Stmt<'a>>, Expr<'a>),
    For(Box<Stmt<'a>>, Option<Test<'a>>, Option<Expr<'a>>, Box<Stmt<'a>>),
    Switch(Expr<'a>, Vec<Stmt<'a>>),
    Case(Expr<'a>),
    Default,
    Return(Option<Expr<'a>>),
    Break,
    Continue,
    Discard,
}
