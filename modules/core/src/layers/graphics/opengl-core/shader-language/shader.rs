/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A shader checked: every name is what it names, every expression has its type, every implicit
//! conversion is a node of its own, and what is constant has its value. It is what `check`
//! makes of `tree`, what `link` joins into a program and what a writer writes.

use super::builtins::Role;
use super::layout::Laid;
use super::prelude::*;
use super::preprocess::Pos;
use super::tree::{Direction, Interpolation, Literal, Memory, Op};
use super::types::Type;
use super::versions::{Language, Stage};

/// The components of a constant; a boolean's are 0 and 1.
pub type Constant = Rc<[f64]>;
/// A place in `Shader::symbols`, in `functions` and in `blocks`.
pub type SymbolId = usize;
pub type FunctionId = usize;
pub type BlockId = usize;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Storage {
    Uniform,
    Attribute,
    Varying,
    In,
    Out,
    Buffer,
    Shared,
    Global,
    Const,
    Local,
    Param,
    Builtin,
}

/// A declaration's layout qualifiers by their names in lower case, in the order written, each
/// with its value where it has one.
#[derive(Clone, Default, Debug)]
pub struct Layout(pub Vec<(Rc<str>, Option<u32>)>);

impl Layout {
    pub fn has(&self, name: &str) -> bool {
        self.0.iter().any(|one| &*one.0 == name)
    }

    pub fn has_any(&self, names: &[&str]) -> bool {
        self.0.iter().any(|one| names.contains(&&*one.0))
    }

    /// The value of one that has a value.
    pub fn number(&self, name: &str) -> Option<u32> {
        self.0.iter().find(|one| &*one.0 == name)?.1
    }

    pub fn set(&mut self, name: &str, value: Option<u32>) {
        match self.0.iter_mut().find(|one| &*one.0 == name) {
            Some(one) => one.1 = value,
            None => self.0.push((name.into(), value)),
        }
    }

    pub fn remove(&mut self, names: &[&str]) {
        self.0.retain(|one| !names.contains(&&*one.0));
    }
}

/// What a variable has past its storage.
#[derive(Clone, Default, Debug)]
pub struct Qualifiers {
    pub interpolation: Option<Interpolation>,
    pub centroid: bool,
    pub sample: bool,
    pub patch: bool,
    pub memory: Memory,
    pub layout: Layout,
}

pub struct Symbol {
    pub name: Rc<str>,
    pub ty: Type,
    pub storage: Storage,
    /// Unique in its shader, for the names a writer gives.
    pub id: u32,
    pub global: bool,
    pub at: Pos,
    pub direction: Direction,
    pub readonly: bool,
    pub constant: Option<Constant>,
    pub builtin: Option<Role>,
    pub invariant: bool,
    pub precise: bool,
    /// Assigned somewhere, or passed as `out`.
    pub written: bool,
    /// A global's; a local's is its declaration's.
    pub initializer: Option<Expr>,
    /// None for 1.10's and 1.20's.
    pub qualifiers: Option<Qualifiers>,
    /// The block it is a member of, or the one an instance's name names.
    pub block: Option<BlockId>,
    /// A subroutine uniform's type.
    pub subroutine: Option<Rc<str>>,
}

impl Symbol {
    /// What its layout says under a name.
    pub fn layout(&self, name: &str) -> Option<u32> {
        self.qualifiers.as_ref()?.layout.number(name)
    }
}

pub struct Param {
    pub ty: Type,
    pub direction: Direction,
    pub symbol: Option<SymbolId>,
}

pub struct Function {
    pub name: Rc<str>,
    /// The name and the parameters' types: what a prototype and its definition share, in any
    /// shader of the stage.
    pub key: Rc<str>,
    pub params: Vec<Param>,
    pub returns: Type,
    /// None for a prototype.
    pub body: Option<Vec<Stmt>>,
    /// The keys of the functions it calls, and the globals and built-in variables it names, in
    /// the order it first does.
    pub calls: Vec<Rc<str>>,
    pub uses: Vec<SymbolId>,
    pub at: Pos,
    /// The subroutine types it may be called as, and its `layout(index)`.
    pub subroutines: Vec<Rc<str>>,
    pub subroutine_index: Option<u32>,
    /// The vertex streams past 0 it emits to.
    pub streams: Vec<u32>,
}

pub struct BlockMember {
    pub name: Rc<str>,
    pub ty: Type,
    /// Its own, with the block's matrix order.
    pub qualifiers: Qualifiers,
}

/// An interface block: uniform, buffer, or a stage's inputs or outputs.
pub struct Block {
    pub name: Rc<str>,
    pub instance: Option<Rc<str>>,
    pub storage: Storage,
    /// Its members as a structure of its name.
    pub ty: Type,
    /// The instance's dimensions, outermost first; 0 unsized.
    pub arrays: Vec<u32>,
    /// Its own with the stage's defaults.
    pub layout: Layout,
    pub members: Vec<BlockMember>,
    /// A redeclaration of gl_PerVertex.
    pub per_vertex: bool,
    /// Where the members of a std140 or std430 one lie; a link chooses the places of others.
    pub laid: Option<Laid>,
    pub at: Pos,
}

pub struct Shader {
    pub stage: Stage,
    pub language: Language,
    pub symbols: Vec<Symbol>,
    /// The shader's own globals, and the built-in variables it names, in order.
    pub globals: Vec<SymbolId>,
    pub builtins: Vec<SymbolId>,
    pub functions: Vec<Function>,
    pub structs: Vec<Type>,
    /// What the globals' initializers name and call.
    pub init_uses: Vec<SymbolId>,
    pub init_calls: Vec<Rc<str>>,
    pub blocks: Vec<Block>,
    /// What `layout(...) in;` and the like declared.
    pub input: Layout,
    pub output: Layout,
    pub uniform: Layout,
    pub buffer: Layout,
    /// A signature each, by its name.
    pub subroutine_types: Vec<Function>,
}

pub struct Expr {
    pub at: Pos,
    pub ty: Type,
    pub constant: Option<Constant>,
    pub kind: ExprKind,
}

impl Expr {
    /// The expressions it is made of, in order.
    pub fn each_part<'a>(&'a self, look: &mut dyn FnMut(&'a Expr)) {
        match &self.kind {
            ExprKind::Literal(_) | ExprKind::Name(_) => (),
            ExprKind::Field(a, _)
            | ExprKind::Swizzle(a, _)
            | ExprKind::Length(a)
            | ExprKind::Unary(_, a)
            | ExprKind::Postfix(_, a)
            | ExprKind::Convert(a) => look(a),
            ExprKind::Index(a, b) | ExprKind::Binary(_, a, b) | ExprKind::Assign(_, a, b) => {
                look(a);
                look(b);
            }
            ExprKind::Conditional(a, b, c) => {
                look(a);
                look(b);
                look(c);
            }
            ExprKind::Sequence(all) | ExprKind::Construct(all) | ExprKind::Call { args: all, .. } => {
                all.iter().for_each(look);
            }
        }
    }
}

/// The components a swizzle takes, in order.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Swizzle {
    lanes: [u8; 4],
    count: u8,
}

impl Swizzle {
    /// None for one that names no components, or of two sets.
    pub fn named(text: &str) -> Option<Swizzle> {
        if text.len() > 4 {
            return None;
        }
        ["xyzw", "rgba", "stpq"].iter().find_map(|set| {
            let mut lanes = [0; 4];
            for (lane, c) in lanes.iter_mut().zip(text.chars()) {
                *lane = set.find(c)? as u8;
            }
            Some(Swizzle { lanes, count: text.len() as u8 })
        })
    }

    pub fn lanes(&self) -> &[u8] {
        &self.lanes[..self.count as usize]
    }

    pub fn repeats(&self) -> bool {
        let lanes = self.lanes();
        lanes.iter().enumerate().any(|(k, lane)| lanes[..k].contains(lane))
    }
}

/// The language's own function, a shader's, or what a subroutine uniform holds.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Callee {
    Builtin,
    User(FunctionId),
    Subroutine(SymbolId),
}

pub enum ExprKind {
    Literal(Literal),
    Name(SymbolId),
    Field(Box<Expr>, Rc<str>),
    Swizzle(Box<Expr>, Swizzle),
    Index(Box<Expr>, Box<Expr>),
    /// Of a run-time sized array: the others' are literals.
    Length(Box<Expr>),
    Unary(Op, Box<Expr>),
    Postfix(Op, Box<Expr>),
    Binary(Op, Box<Expr>, Box<Expr>),
    Assign(Option<Op>, Box<Expr>, Box<Expr>),
    Conditional(Box<Expr>, Box<Expr>, Box<Expr>),
    Sequence(Vec<Expr>),
    Construct(Vec<Expr>),
    Call { name: Rc<str>, callee: Callee, args: Vec<Expr> },
    /// An implicit conversion to the node's type.
    Convert(Box<Expr>),
}

pub enum Test {
    Expr(Expr),
    /// One that declares its variable.
    Declares(SymbolId, Expr),
}

pub enum Stmt {
    Empty,
    Block(Vec<Stmt>),
    Declaration(Vec<(SymbolId, Option<Expr>)>),
    Expr(Expr),
    If(Expr, Box<Stmt>, Option<Box<Stmt>>),
    While(Test, Box<Stmt>),
    Do(Box<Stmt>, Expr),
    For(Box<Stmt>, Option<Test>, Option<Expr>, Box<Stmt>),
    Switch(Expr, Vec<Stmt>),
    Case(Expr),
    Default,
    Return(Option<Expr>),
    Break,
    Continue,
    Discard,
}
