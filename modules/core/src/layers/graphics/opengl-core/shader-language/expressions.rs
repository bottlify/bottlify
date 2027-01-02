/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What an expression is worth: its type, its implicit conversions, the function a call takes
//! and the value of what is constant (sections 4.1.10, 5 and 6.1).
//!
//! Implicit conversions are few and grew: an int to a float in every version, a uint to a float
//! from 1.30, an int to a uint and anything numeric to a double from 4.00. A call takes the
//! signature that matches exactly; else before 4.00 the only one that matches by conversion,
//! from 4.00 the best.

use super::builtins::{self, limits, Role};
use super::check::{Checker, Entry};
use super::fold;
use super::prelude::*;
use super::preprocess::Pos;
use super::shader::*;
use super::tree::{self, Direction, Literal, Node, Op};
use super::types::*;
use super::versions::{Feature, Language, Stage};
use super::Result;

impl Expr {
    fn new(at: Pos, ty: Type, constant: Option<Constant>, kind: ExprKind) -> Expr {
        Expr { at, ty, constant, kind }
    }

    /// The same value as `ty`, a node of its own where that converts it.
    pub fn converted(self, ty: &Type) -> Expr {
        if self.ty == *ty {
            return self;
        }
        let base = ty.base().unwrap_or(Base::Float);
        let constant =
            self.constant.as_ref().map(|all| all.iter().map(|&v| fold::cast(v, base)).collect());
        Expr::new(self.at, ty.clone(), constant, ExprKind::Convert(Box::new(self)))
    }

    /// Whether every leaf is constant.
    pub fn is_constant(&self) -> bool {
        self.constant.is_some()
            || matches!(&self.kind, ExprKind::Construct(args)
                if args.iter().all(Expr::is_constant))
    }

    /// The constants of its leaves, one after another: of a structure too, and of an array before
    /// 1.30, neither of which is a constant expression's value.
    pub fn leaves(&self) -> Option<Vec<f64>> {
        match (&self.constant, &self.kind) {
            (Some(all), _) => Some(all.to_vec()),
            (None, ExprKind::Construct(args)) => {
                args.iter().map(Expr::leaves).collect::<Option<Vec<_>>>().map(|all| all.concat())
            }
            _ => None,
        }
    }

    /// The variable it reads, or a part of.
    pub fn root(&self) -> Option<SymbolId> {
        match &self.kind {
            ExprKind::Name(id) => Some(*id),
            ExprKind::Swizzle(object, _)
            | ExprKind::Field(object, _)
            | ExprKind::Index(object, _) => object.root(),
            _ => None,
        }
    }
}

fn flag(value: bool) -> Option<Constant> {
    Some(Rc::from([value as u32 as f64]))
}

/// How good a conversion is, as section 6.1 ranks them: 0 none needed, 1 float to double, 2 an
/// integer to float, 3 an integer to double, 4 int to uint; None where there is none.
fn base_rank(from: Base, to: Base, language: &Language) -> Option<u8> {
    let integer = matches!(from, Base::Int | Base::Uint);
    match (from, to) {
        _ if from == to => Some(0),
        (Base::Int, Base::Float) => Some(2),
        (Base::Uint, Base::Float) if language.version >= 130 => Some(2),
        (_, Base::Double) if language.has(Feature::Double) => match from {
            Base::Float => Some(1),
            _ if integer => Some(3),
            _ => None,
        },
        (Base::Int, Base::Uint) if language.has(Feature::ImplicitUint) => Some(4),
        _ => None,
    }
}

fn type_rank(from: &Type, to: &Type, language: &Language) -> Option<u8> {
    let (from, to) = match (from, to) {
        _ if from == to => return Some(0),
        (Type::Scalar(a), Type::Scalar(b)) => (a, b),
        (Type::Vector(a, n), Type::Vector(b, m)) if n == m => (a, b),
        (Type::Matrix { base: a, cols: c, rows: r }, Type::Matrix { base: b, cols, rows })
            if c == cols && r == rows => (a, b),
        _ => return None,
    };
    base_rank(*from, *to, language)
}

/// Section 6.1's three rules, over two ranks.
fn better(x: u8, y: u8) -> bool {
    x != y && (x == 0 || (x == 1 && y != 0) || (x == 2 && y == 3))
}

type Signature = Vec<(Type, Direction)>;

fn wrong_operands<T>(at: Pos, op: Op, a: &Type, b: &Type) -> Result<T> {
    let op = op.text();
    fail!(
        at,
        "'{op}' : wrong operand types: no operation '{op}' exists that takes a left-hand operand \
         of type '{a}' and a right operand of type '{b}'"
    )
}

impl Checker {
    pub fn convertible(&self, from: &Type, to: &Type) -> bool {
        type_rank(from, to, &self.language).is_some()
    }

    /// A value given to what has a type: an initializer's, an assignment's.
    pub fn assigned(&self, value: Expr, ty: &Type, at: Pos) -> Result<Expr> {
        if !self.convertible(&value.ty, ty) {
            fail!(at, "'=' : cannot convert from '{}' to '{ty}'", value.ty);
        }
        Ok(value.converted(ty))
    }

    pub fn exprs(&mut self, list: &[tree::Expr]) -> Result<Vec<Expr>> {
        list.iter().map(|one| self.expr(one)).collect()
    }

    pub fn expr(&mut self, node: &tree::Expr) -> Result<Expr> {
        let at = node.at;
        match &node.node {
            Node::Literal(literal) => {
                let (ty, value) = match *literal {
                    Literal::Int(value) => (INT, value as f64),
                    Literal::Uint(value) => (UINT, value as f64),
                    Literal::Float(value) => (FLOAT, value as f64),
                    Literal::Double(value) => (DOUBLE, value),
                    Literal::Bool(value) => (BOOL, value as u32 as f64),
                };
                Ok(Expr::new(at, ty, Some(Rc::from([value])), ExprKind::Literal(*literal)))
            }
            Node::Name(name) => self.name(at, name),
            Node::Field(object, name) => {
                let object = self.expr(object)?;
                self.field(at, object, name)
            }
            Node::Index(object, index) => {
                let object = self.expr(object)?;
                let index = self.expr(index)?;
                self.index(at, object, index)
            }
            Node::Length(object) => self.length(at, object),
            Node::Unary(op, operand) => {
                let operand = self.expr(operand)?;
                self.unary(at, *op, operand)
            }
            Node::Postfix(op, operand) => {
                let operand = self.expr(operand)?;
                self.writable(&operand)?;
                if !operand.ty.numeric() {
                    fail!(at, "'{}' : wrong operand type '{}'", op.text(), operand.ty);
                }
                let ty = operand.ty.clone();
                Ok(Expr::new(at, ty, None, ExprKind::Postfix(*op, Box::new(operand))))
            }
            Node::Binary(op, left, right) => {
                let left = self.expr(left)?;
                let right = self.expr(right)?;
                self.binary(at, *op, left, right)
            }
            Node::Assign(op, target, value) => self.assign(at, *op, target, value),
            Node::Conditional(test, then, otherwise) => {
                self.conditional(at, test, then, otherwise)
            }
            Node::Sequence(list) => {
                let list = self.exprs(list)?;
                let ty = list.last().map_or(Type::Void, |last| last.ty.clone());
                Ok(Expr::new(at, ty, None, ExprKind::Sequence(list)))
            }
            Node::Construct(spec, args) => {
                let (ty, args) = self.constructed(spec, args)?;
                self.construct(at, ty, args)
            }
            Node::Call(name, args) => self.call(at, name, args),
            Node::List(_) => {
                fail!(at, "'{{' : an initializer list initializes a declaration only")
            }
        }
    }

    fn name(&mut self, at: Pos, name: &str) -> Result<Expr> {
        let id = match self.lookup(name) {
            Some(Entry::Variable(id)) => id,
            Some(_) => fail!(at, "'{name}' : is not a variable"),
            None => match self.builtin(name) {
                Some(id) => id,
                None if self.elsewhere(name) => {
                    fail!(at, "'{name}' : not available in the {} shader", self.stage.name())
                }
                None => fail!(at, "'{name}' : undeclared identifier"),
            },
        };
        self.note_use(id);
        let symbol = self.symbol(id);
        Ok(Expr::new(at, symbol.ty.clone(), symbol.constant.clone(), ExprKind::Name(id)))
    }

    /// Whether another stage has the built-in variable.
    fn elsewhere(&self, name: &str) -> bool {
        // Before 1.30 what an extension gives the other stage is not looked at.
        let early = Language::new(self.language.version, None, core::iter::empty());
        let language = if self.modern { &self.language } else { &early };
        Stage::ALL.iter().any(|&stage| {
            let there = matches!(stage, Stage::Vertex | Stage::Fragment) || self.modern;
            there
                && stage != self.stage
                && language.has_stage(stage)
                && builtins::builtin(stage, language, name).is_some()
        })
    }

    /// A member of a structure, or a swizzle.
    fn field(&mut self, at: Pos, object: Expr, name: &str) -> Result<Expr> {
        let (base, size) = match &object.ty {
            Type::Struct(made) => {
                let Some(field) = made.field(name) else {
                    fail!(at, "'{name}' : no such field in structure '{}'", made.name);
                };
                let (ty, name) = (field.ty.clone(), field.name.clone());
                return Ok(Expr::new(at, ty, None, ExprKind::Field(Box::new(object), name)));
            }
            Type::Vector(base, size) => (*base, *size),
            Type::Scalar(base) => (*base, 1),
            Type::Array(_) if name == "length" => {
                fail!(at, "'length' : is a method, call it as length()")
            }
            _ => fail!(at, "'{name}' : field selection requires a structure or a vector"),
        };
        let Some(swizzle) = Swizzle::named(name) else {
            fail!(at, "'{name}' : illegal vector field selection");
        };
        let lanes = swizzle.lanes();
        if lanes.iter().any(|&lane| lane >= size) {
            fail!(at, "'{name}' : vector field selection out of range");
        }
        let constant = object.constant.as_ref()
            .map(|all| lanes.iter().map(|&lane| all[lane as usize]).collect());
        let ty = vector(base, lanes.len() as u8);
        Ok(Expr::new(at, ty, constant, ExprKind::Swizzle(Box::new(object), swizzle)))
    }

    fn index(&mut self, at: Pos, object: Expr, index: Expr) -> Result<Expr> {
        if index.ty != INT && !(self.modern && index.ty == UINT) {
            fail!(at, "'[]' : an index must be an integer expression");
        }
        let (bound, element) = match &object.ty {
            Type::Array(made) => (made.1, made.0.clone()),
            Type::Vector(base, size) => (*size as u32, vector(*base, 1)),
            Type::Matrix { base, cols, rows } => (*cols as u32, vector(*base, *rows)),
            _ => fail!(at, "'[]' : only arrays, vectors and matrices can be indexed"),
        };
        let known = index.constant.as_ref().map(|constant| constant[0]);
        if let Some(k) = known {
            if k < 0. || (bound > 0 && k >= bound as f64) {
                fail!(at, "'{k}' : index out of range");
            }
        }
        // An array of samplers is indexed by a constant before 4.00.
        if self.modern
            && known.is_none()
            && object.ty.is_array()
            && element.holds_opaque()
            // What is no sampler of a structure with one in it may be.
            && !matches!(element.innermost(), Type::Struct(_))
            && !self.language.has(Feature::GpuShader5)
        {
            fail!(
                at,
                "'[]' : an array of samplers is indexed by a constant expression only before \
                 version 400"
            );
        }
        let constant = match (&object.constant, known) {
            (Some(all), Some(k)) if !object.ty.is_array() => {
                let size = element.components();
                Some(all[k as usize * size..][..size].into())
            }
            _ => None,
        };
        Ok(Expr::new(at, element, constant, ExprKind::Index(Box::new(object), Box::new(index))))
    }

    fn length(&mut self, at: Pos, object: &tree::Expr) -> Result<Expr> {
        let object = self.expr(object)?;
        let packed = self.language.has(Feature::ShadingLanguage420Pack);
        let length = match &object.ty {
            // A run-time sized array's length is the buffer's.
            Type::Array(made) if made.1 == 0 => {
                return Ok(Expr::new(at, INT, None, ExprKind::Length(Box::new(object))));
            }
            Type::Array(made) => made.1,
            Type::Vector(_, size) if packed => *size as u32,
            Type::Matrix { cols, .. } if packed => *cols as u32,
            _ => fail!(at, "'length' : only an array has a length"),
        };
        let literal = ExprKind::Literal(Literal::Int(length as i32));
        Ok(Expr::new(at, INT, Some(Rc::from([length as f64])), literal))
    }

    /// The variable a writable expression ends at: what may be assigned, incremented or passed
    /// as `out`; an error for one that is not.
    fn writable(&self, node: &Expr) -> Result<SymbolId> {
        let id = match &node.kind {
            ExprKind::Name(id) => *id,
            ExprKind::Swizzle(object, swizzle) => {
                if swizzle.repeats() {
                    fail!(
                        node.at,
                        "l-value required: a swizzle that repeats a component cannot be written"
                    );
                }
                return self.writable(object);
            }
            ExprKind::Field(object, _) | ExprKind::Index(object, _) => {
                return self.writable(object);
            }
            _ => fail!(node.at, "l-value required"),
        };
        let symbol = self.symbol(id);
        let what = match symbol.storage {
            Storage::Const => "const",
            Storage::Uniform => "uniform",
            Storage::Attribute => "attribute",
            Storage::In => "shader input",
            Storage::Varying if self.stage == Stage::Fragment => "varying",
            Storage::Param if symbol.readonly => "param",
            Storage::Builtin if symbol.builtin != Some(Role::Out) => "read-only built-in",
            Storage::Buffer
                if symbol.qualifiers.as_ref()
                    .is_some_and(|q| q.memory.has(tree::Memory::READONLY)) => "buffer",
            _ => "",
        };
        let name = &symbol.name;
        if !what.is_empty() {
            fail!(node.at, "'{name}' : l-value required (can't modify a {what} variable)");
        }
        if self.modern && symbol.ty.holds_opaque() && !symbol.ty.is_array() {
            fail!(node.at, "'{name}' : l-value required (an opaque variable cannot be written)");
        }
        Ok(id)
    }

    fn write(&mut self, node: &Expr) -> Result<()> {
        let id = self.writable(node)?;
        self.shader.symbols[id].written = true;
        Ok(())
    }

    fn unary(&mut self, at: Pos, op: Op, operand: Expr) -> Result<Expr> {
        let ty = operand.ty.clone();
        let text = op.text();
        let base = ty.base().unwrap_or(Base::Float);
        let all = operand.constant.as_ref();
        let map = |f: &dyn Fn(f64) -> f64| -> Option<Constant> {
            all.map(|all| all.iter().map(|&v| fold::cast(f(v), base)).collect())
        };
        let constant = match op {
            Op::Add | Op::Sub => {
                if !ty.numeric() {
                    fail!(at, "'{text}' : wrong operand type '{ty}'");
                }
                if op == Op::Sub { map(&|v| -v) } else { operand.constant.clone() }
            }
            Op::Not => {
                if ty != BOOL {
                    fail!(at, "'!' : wrong operand type '{ty}'");
                }
                map(&|v| (v == 0.) as u32 as f64)
            }
            Op::Invert => {
                if !self.language.has(Feature::Bitwise) {
                    fail!(at, "'~' : reserved operator");
                }
                if !ty.integral() {
                    fail!(at, "'~' : wrong operand type '{ty}'");
                }
                map(&|v| !fold::to_bits(v) as f64)
            }
            _ => {
                self.writable(&operand)?;
                if !ty.numeric() {
                    fail!(at, "'{text}' : wrong operand type '{ty}'");
                }
                None
            }
        };
        Ok(Expr::new(at, ty, constant, ExprKind::Unary(op, Box::new(operand))))
    }

    /// Both operands at their common base (section 5.9), each of the shape it had.
    fn meet(&self, at: Pos, op: Op, left: Expr, right: Expr) -> Result<(Expr, Expr)> {
        let common = left.ty.base().zip(right.ty.base()).and_then(|(a, b)| {
            if base_rank(a, b, &self.language).is_some() {
                Some(b)
            } else {
                base_rank(b, a, &self.language).map(|_| a)
            }
        });
        let Some(base) = common else { return wrong_operands(at, op, &left.ty, &right.ty) };
        let lift = |side: Expr| {
            let to = match side.ty {
                Type::Matrix { cols, rows, .. } => matrix(base, cols, rows),
                _ => vector(base, side.ty.components() as u8),
            };
            side.converted(&to)
        };
        Ok((lift(left), lift(right)))
    }

    fn binary(&mut self, at: Pos, op: Op, left: Expr, right: Expr) -> Result<Expr> {
        let made = |left: Expr, right: Expr, constant| {
            let kind = ExprKind::Binary(op, Box::new(left), Box::new(right));
            Ok(Expr::new(at, BOOL, constant, kind))
        };
        let both = |left: &Expr, right: &Expr, op: &dyn Fn(f64, f64) -> bool| {
            left.constant.as_ref().zip(right.constant.as_ref())
                .and_then(|(a, b)| flag(op(a[0], b[0])))
        };
        match op {
            Op::AndAnd | Op::OrOr | Op::XorXor => {
                if left.ty != BOOL || right.ty != BOOL {
                    fail!(
                        at,
                        "'{}' : wrong operand types: both must be scalar booleans",
                        op.text()
                    );
                }
                let constant = both(&left, &right, &|a, b| {
                    let (a, b) = (a != 0., b != 0.);
                    match op {
                        Op::AndAnd => a && b,
                        Op::OrOr => a || b,
                        _ => a != b,
                    }
                });
                made(left, right, constant)
            }
            Op::Lt | Op::Gt | Op::Le | Op::Ge => {
                let ordered = |ty: &Type| matches!(ty, Type::Scalar(base) if *base != Base::Bool);
                if !ordered(&left.ty) || !ordered(&right.ty) {
                    return wrong_operands(at, op, &left.ty, &right.ty);
                }
                let (left, right) = self.meet(at, op, left, right)?;
                let constant = both(&left, &right, &|a, b| match op {
                    Op::Lt => a < b,
                    Op::Gt => a > b,
                    Op::Le => a <= b,
                    _ => a >= b,
                });
                made(left, right, constant)
            }
            Op::Eq | Op::Ne => {
                let (left, right) = self.compared(at, op, left, right)?;
                if left.ty.holds_opaque() {
                    fail!(at, "'{}' : samplers cannot be compared", op.text());
                }
                let constant = left.constant.as_ref().zip(right.constant.as_ref())
                    .and_then(|(a, b)| flag((a == b) == (op == Op::Eq)));
                made(left, right, constant)
            }
            _ => self.arithmetic(at, op, left, right),
        }
    }

    /// The operands of `==` at one type.
    fn compared(&self, at: Pos, op: Op, left: Expr, right: Expr) -> Result<(Expr, Expr)> {
        if left.ty == right.ty {
            return Ok((left, right));
        }
        if self.convertible(&right.ty, &left.ty) {
            let right = right.converted(&left.ty);
            return Ok((left, right));
        }
        if self.convertible(&left.ty, &right.ty) {
            let left = left.converted(&right.ty);
            return Ok((left, right));
        }
        if !(left.ty.numeric() && right.ty.numeric() && self.modern) {
            return wrong_operands(at, op, &left.ty, &right.ty);
        }
        let (left, right) = self.meet(at, op, left, right)?;
        if left.ty != right.ty {
            return wrong_operands(at, op, &left.ty, &right.ty);
        }
        Ok((left, right))
    }

    fn arithmetic(&mut self, at: Pos, op: Op, left: Expr, right: Expr) -> Result<Expr> {
        let shift = matches!(op, Op::Shl | Op::Shr);
        let bitwise = shift || matches!(op, Op::Rem | Op::And | Op::Or | Op::Xor);
        if bitwise && !self.language.has(Feature::Bitwise) {
            fail!(at, "'{}' : reserved operator", op.text());
        }
        // A shift keeps its left operand's type, whatever the right's signedness.
        let (left, right) = if shift {
            let (a, b) = (&left.ty, &right.ty);
            let sizes = (a.components(), b.components());
            let fits = sizes.1 == 1 || sizes.0 == sizes.1;
            if !a.integral() || !b.integral() || !fits {
                return wrong_operands(at, op, a, b);
            }
            (left, right)
        } else {
            if !left.ty.numeric() || !right.ty.numeric() {
                return wrong_operands(at, op, &left.ty, &right.ty);
            }
            self.meet(at, op, left, right)?
        };
        let (a, b) = (&left.ty, &right.ty);
        if bitwise && (!a.integral() || !b.integral()) {
            return wrong_operands(at, op, a, b);
        }
        let product = op == Op::Mul;
        let ty = match (a, b) {
            _ if shift => a.clone(),
            (Type::Matrix { base, cols, rows }, Type::Matrix { cols: c, rows: r, .. })
                if product && cols == r => matrix(*base, *c, *rows),
            (Type::Matrix { base, cols, rows }, Type::Vector(_, size))
                if product && cols == size => vector(*base, *rows),
            (Type::Vector(base, size), Type::Matrix { cols, rows, .. })
                if product && size == rows => vector(*base, *cols),
            (Type::Matrix { .. }, Type::Matrix { .. }) if product => {
                return wrong_operands(at, op, a, b);
            }
            _ if a == b => a.clone(),
            (Type::Scalar(_), _) => b.clone(),
            (_, Type::Scalar(_)) => a.clone(),
            _ => return wrong_operands(at, op, a, b),
        };
        let matrices = matches!(a, Type::Matrix { .. }) || matches!(b, Type::Matrix { .. });
        let constant = match (&left.constant, &right.constant) {
            (Some(a), Some(b)) if !matrices => {
                Some(fold::binary(op, ty.base().unwrap_or(Base::Float), a, b))
            }
            _ => None,
        };
        let kind = ExprKind::Binary(op, Box::new(left), Box::new(right));
        Ok(Expr::new(at, ty, constant, kind))
    }

    fn assign(
        &mut self,
        at: Pos,
        op: Option<Op>,
        target: &tree::Expr,
        value: &tree::Expr,
    ) -> Result<Expr> {
        let target = self.expr(target)?;
        self.write(&target)?;
        let value = self.expr(value)?;
        let ty = target.ty.clone();
        let (target, value) = match op {
            None => {
                let value = self.assigned(value, &ty, at)?;
                if ty.holds_opaque() {
                    fail!(at, "'=' : a sampler cannot be assigned");
                }
                (Box::new(target), Box::new(value))
            }
            Some(op) => {
                let combined = self.arithmetic(at, op, target, value)?;
                if combined.ty != ty {
                    fail!(
                        at,
                        "'{}=' : cannot convert from '{}' to '{ty}'",
                        op.text(),
                        combined.ty
                    );
                }
                let ExprKind::Binary(_, target, value) = combined.kind else {
                    fail!(at, "syntax error");
                };
                (target, value)
            }
        };
        Ok(Expr::new(at, ty, None, ExprKind::Assign(op, target, value)))
    }

    fn conditional(
        &mut self,
        at: Pos,
        test: &tree::Expr,
        then: &tree::Expr,
        otherwise: &tree::Expr,
    ) -> Result<Expr> {
        let test = self.expr(test)?;
        if test.ty != BOOL {
            fail!(at, "'?:' : the condition must be a boolean");
        }
        let mut then = self.expr(then)?;
        let mut otherwise = self.expr(otherwise)?;
        if self.convertible(&then.ty, &otherwise.ty) {
            then = then.converted(&otherwise.ty);
        } else if self.convertible(&otherwise.ty, &then.ty) {
            otherwise = otherwise.converted(&then.ty);
        } else {
            fail!(at, "'?:' : both branches must have the same type");
        }
        let ty = then.ty.clone();
        if (ty.is_array() && !self.language.has(Feature::ShadingLanguage420Pack))
            || ty.holds_opaque()
        {
            fail!(at, "'?:' : arrays and samplers cannot be selected");
        }
        let constant = match (&test.constant, &then.constant, &otherwise.constant) {
            (Some(test), Some(a), Some(b)) => Some(if test[0] != 0. { a } else { b }.clone()),
            _ => None,
        };
        let kind =
            ExprKind::Conditional(Box::new(test), Box::new(then), Box::new(otherwise));
        Ok(Expr::new(at, ty, constant, kind))
    }

    pub fn construct(&mut self, at: Pos, ty: Type, args: Vec<Expr>) -> Result<Expr> {
        if args.is_empty() {
            fail!(at, "'{ty}' : constructor does not have any arguments");
        }
        for arg in &args {
            if arg.ty.holds_opaque() || arg.ty == Type::Void {
                fail!(arg.at, "'{ty}' : cannot construct from a {}", arg.ty);
            }
        }
        let wanted: Option<Vec<Type>> = match &ty {
            Type::Struct(made) => Some(made.fields.iter().map(|f| f.ty.clone()).collect()),
            // As long as the arguments, or the count is wrong.
            Type::Array(made) if made.1 as usize == args.len() => {
                Some(vec![made.0.clone(); args.len()])
            }
            Type::Array(made) => {
                fail!(
                    at,
                    "'{ty}' : wrong number of arguments: {} given, {} expected",
                    args.len(),
                    made.1
                )
            }
            _ => None,
        };
        if let Some(wanted) = wanted {
            return self.aggregate(at, ty, args, &wanted);
        }
        if ty.holds_opaque() || ty == Type::Void {
            fail!(at, "'{ty}' : cannot be constructed");
        }
        for arg in &args {
            if matches!(arg.ty, Type::Struct(_) | Type::Array(_)) {
                fail!(arg.at, "'{ty}' : cannot construct from a {}", arg.ty);
            }
        }
        let scalar = matches!(ty, Type::Scalar(_));
        if scalar && args.len() > 1 {
            fail!(at, "'{ty}' : too many arguments");
        }
        let is_matrix = |ty: &Type| matches!(ty, Type::Matrix { .. });
        if is_matrix(&ty) && args.len() > 1 && args.iter().any(|arg| is_matrix(&arg.ty)) {
            fail!(
                at,
                "'{ty}' : a matrix argument must be the only argument of a matrix constructor"
            );
        }
        let size = ty.components();
        let single = args.len() == 1
            && (matches!(args[0].ty, Type::Scalar(_)) || (is_matrix(&ty) && is_matrix(&args[0].ty)));
        if !scalar && !single {
            let mut total = 0;
            for arg in &args {
                if total >= size {
                    fail!(arg.at, "'{ty}' : too many arguments");
                }
                total += arg.ty.components();
            }
            if total < size {
                fail!(at, "'{ty}' : not enough data provided for construction");
            }
        }
        let constant = constructed(&ty, &args);
        Ok(Expr::new(at, ty, constant, ExprKind::Construct(args)))
    }

    /// A structure or an array of its parts.
    fn aggregate(
        &mut self,
        at: Pos,
        ty: Type,
        args: Vec<Expr>,
        wanted: &[Type],
    ) -> Result<Expr> {
        if args.len() != wanted.len() {
            fail!(
                at,
                "'{ty}' : wrong number of arguments: {} given, {} expected",
                args.len(),
                wanted.len()
            );
        }
        let mut converted = Vec::with_capacity(args.len());
        for (arg, wanted) in args.into_iter().zip(wanted) {
            if !self.convertible(&arg.ty, wanted) {
                fail!(arg.at, "'{ty}' : cannot convert from '{}' to '{wanted}'", arg.ty);
            }
            converted.push(arg.converted(wanted));
        }
        // An array of scalars, vectors or matrices keeps its value.
        let flat = self.modern && matches!(&ty, Type::Array(made) if made.0.base().is_some());
        let mut all = Some(Vec::new()).filter(|_| flat);
        for arg in &converted {
            all = all.zip(arg.constant.as_ref()).map(|(mut all, part)| {
                all.extend_from_slice(part);
                all
            });
        }
        let constant = all.map(Rc::from);
        Ok(Expr::new(at, ty, constant, ExprKind::Construct(converted)))
    }

    /// An initializer list as the constructor of what it initializes (section 4.1.11), an
    /// unsized array sized by its items.
    pub fn from_list(&mut self, list: &tree::Expr, ty: &Type) -> Result<Expr> {
        let Node::List(items) = &list.node else {
            let value = self.expr(list)?;
            return self.assigned(value, ty, list.at);
        };
        let mut ty = ty.clone();
        let parts: Vec<Type> = match &ty {
            Type::Array(made) => {
                let element = made.0.clone();
                let length = if made.1 == 0 { items.len() as u32 } else { made.1 };
                ty = array(element.clone(), length);
                // As many as the items are enough to tell a wrong count.
                vec![element; (length as usize).min(items.len() + 1)]
            }
            Type::Struct(made) => made.fields.iter().map(|f| f.ty.clone()).collect(),
            Type::Matrix { base, cols, rows } => vec![vector(*base, *rows); *cols as usize],
            Type::Vector(base, size) => vec![vector(*base, 1); *size as usize],
            _ if items.len() == 1 => return self.from_list(&items[0], &ty),
            _ => vec![ty.clone()],
        };
        if items.len() != parts.len() {
            let expected = match &ty {
                Type::Array(made) => made.1 as usize,
                _ => parts.len(),
            };
            fail!(
                list.at,
                "'{{' : wrong number of initializers: {} given, {expected} expected",
                items.len()
            );
        }
        let args = items.iter().zip(&parts).map(|(item, part)| self.from_list(item, part))
            .collect::<Result<Vec<Expr>>>()?;
        self.construct(list.at, ty, args)
    }

    fn call(&mut self, at: Pos, name: &str, args: &[tree::Expr]) -> Result<Expr> {
        let found = self.lookup(name);
        let args = self.exprs(args)?;
        match found {
            Some(Entry::Struct(ty)) => self.construct(at, ty, args),
            Some(Entry::Variable(id)) => match self.symbol(id).subroutine.clone() {
                Some(ty) => self.subroutine_call(at, name, id, &ty, args),
                None => fail!(at, "'{name}' : is not a function"),
            },
            Some(Entry::Functions(list)) => {
                // A shader's own hides the built-in ones of its name; drivers still find those
                // where no own one fits.
                let fits = |id: &FunctionId| {
                    let params = &signature(&self.shader.functions[*id]);
                    params.len() == args.len() && params.iter().zip(&args).all(|((ty, _), arg)| {
                        type_rank(&arg.ty, ty, &self.language).is_some()
                    })
                };
                if !list.iter().any(fits) && !builtins::overloads(name, &self.language).is_empty() {
                    return self.builtin_call(at, name, args);
                }
                self.user_call(at, name, &list, args)
            }
            None => self.builtin_call(at, name, args),
        }
    }

    fn user_call(
        &mut self,
        at: Pos,
        name: &str,
        list: &[FunctionId],
        args: Vec<Expr>,
    ) -> Result<Expr> {
        let signatures: Vec<Signature> =
            list.iter().map(|&id| signature(&self.shader.functions[id])).collect();
        let chosen = self.choose(at, name, &signatures, &args)?;
        let args = self.passed(args, &signatures[chosen], true)?;
        let id = list[chosen];
        let function = &self.shader.functions[id];
        let (key, ty) = (function.key.clone(), function.returns.clone());
        let calls = match self.current {
            Some(current) => &mut self.shader.functions[current].calls,
            None => &mut self.shader.init_calls,
        };
        if !calls.contains(&key) {
            calls.push(key);
        }
        let kind = ExprKind::Call { name: name.into(), callee: Callee::User(id), args };
        Ok(Expr::new(at, ty, None, kind))
    }

    /// A call through a subroutine uniform (section 6.1.2).
    fn subroutine_call(
        &mut self,
        at: Pos,
        name: &str,
        id: SymbolId,
        ty: &str,
        args: Vec<Expr>,
    ) -> Result<Expr> {
        let Some(known) = self.shader.subroutine_types.iter().find(|one| &*one.name == ty) else {
            fail!(at, "'{name}' : is not a function");
        };
        let (signature, returns) = (signature(known), known.returns.clone());
        let signatures = [signature];
        self.choose(at, name, &signatures, &args)?;
        self.note_use(id);
        let args = self.passed(args, &signatures[0], false)?;
        let kind = ExprKind::Call { name: name.into(), callee: Callee::Subroutine(id), args };
        Ok(Expr::new(at, returns, None, kind))
    }

    /// A call's arguments converted to what the function takes; an `out` one is written.
    fn passed(&mut self, args: Vec<Expr>, signature: &Signature, writes: bool) -> Result<Vec<Expr>> {
        let mut passed = Vec::with_capacity(args.len());
        for (arg, (ty, direction)) in args.into_iter().zip(signature) {
            if *direction == Direction::In {
                passed.push(arg.converted(ty));
                continue;
            }
            if writes {
                self.write(&arg)?;
            }
            passed.push(arg);
        }
        Ok(passed)
    }

    fn builtin_call(&mut self, at: Pos, name: &str, args: Vec<Expr>) -> Result<Expr> {
        let overloads = builtins::overloads(name, &self.language);
        if overloads.is_empty() {
            fail!(at, "'{name}' : no matching overloaded function found");
        }
        let signatures: Vec<Signature> = overloads.iter().map(|one| one.params.clone()).collect();
        let chosen = self.choose(at, name, &signatures, &args)?;
        let target = &overloads[chosen];
        if target.stages & 1 << self.stage as u8 == 0 {
            let stages: Vec<&str> = Stage::ALL.iter()
                .filter(|&&stage| target.stages & 1 << stage as u8 != 0)
                .map(|stage| stage.name())
                .collect();
            fail!(
                at,
                "'{name}' : no matching overloaded function found: this form is available in the \
                 {} shader only",
                stages.join(" and ")
            );
        }
        let args = self.passed(args, &signatures[chosen], true)?;
        if name == "ftransform" {
            if let Some(vertex) = self.builtin("gl_Vertex") {
                self.note_use(vertex);
            }
        }
        if self.modern {
            self.builtin_rules(at, name, &args)?;
        }
        // An extension's spelling of a core function is a call of the core's.
        let name = target.canonical.unwrap_or(name);
        let ty = target.returns.clone();
        let values: Option<Vec<&[f64]>> = args.iter().map(|arg| arg.constant.as_deref()).collect();
        let constant = match (values, ty.base()) {
            (Some(values), Some(base)) if name != "length" || ty == FLOAT => {
                fold::call(name, &values, base)
            }
            _ => None,
        };
        let kind = ExprKind::Call { name: name.into(), callee: Callee::Builtin, args };
        Ok(Expr::new(at, ty, constant, kind))
    }

    /// The one signature a call takes, by its place.
    fn choose(
        &self,
        at: Pos,
        name: &str,
        signatures: &[Signature],
        args: &[Expr],
    ) -> Result<usize> {
        let long = || signatures.iter().enumerate().filter(|(_, one)| one.len() == args.len());
        let exact = long().find(|(_, one)| one.iter().zip(args).all(|(p, arg)| p.0 == arg.ty));
        if let Some((k, _)) = exact {
            return Ok(k);
        }
        let best_of = self.language.has(Feature::GpuShader5);
        // An out parameter converts back to its argument; before 4.00 it has to match.
        let rank = |(ty, direction): &(Type, Direction), arg: &Expr| match direction {
            Direction::In => type_rank(&arg.ty, ty, &self.language),
            Direction::Out if best_of => type_rank(ty, &arg.ty, &self.language),
            _ => (*ty == arg.ty).then_some(0),
        };
        let loose: Vec<(usize, Vec<u8>)> = long()
            .filter_map(|(k, one)| {
                let ranks: Option<Vec<u8>> =
                    one.iter().zip(args).map(|(p, arg)| rank(p, arg)).collect();
                Some((k, ranks?))
            })
            .collect();
        match &loose[..] {
            [] => {
                let given: Vec<String> = args.iter().map(|arg| format!("{}", arg.ty)).collect();
                let given = if given.is_empty() { "no arguments".into() } else { given.join(", ") };
                fail!(at, "'{name}' : no matching overloaded function found (given {given})");
            }
            [(k, _)] => return Ok(*k),
            _ if !best_of => fail!(at, "'{name}' : ambiguous overloaded function call"),
            _ => (),
        }
        let beats = |a: &[u8], b: &[u8]| a.iter().zip(b).any(|(&x, &y)| better(x, y));
        let mut best = loose.iter().filter(|(k, ranks)| {
            loose.iter().all(|(other, others)| {
                other == k || (beats(ranks, others) && !beats(others, ranks))
            })
        });
        match (best.next(), best.next()) {
            (Some((k, _)), None) => Ok(*k),
            _ => fail!(at, "'{name}' : ambiguous overloaded function call"),
        }
    }

    /// What a built-in function's arguments must be beyond their types.
    fn builtin_rules(&mut self, at: Pos, name: &str, args: &[Expr]) -> Result<()> {
        if name.ends_with("Offset") && name != "textureGatherOffset" {
            let offset = if name == "texelFetchOffset" {
                args.last()
            } else {
                args.iter().skip(2).find(|arg| arg.ty.integral())
            };
            if let Some(offset) = offset {
                let Some(known) = &offset.constant else {
                    fail!(offset.at, "'{name}' : the offset must be a constant expression");
                };
                let [low, high] = limits::TEXEL_OFFSETS;
                if known.iter().any(|&v| v < low || v > high) {
                    fail!(offset.at, "'{name}' : an offset must be within [{low}, {high}]");
                }
            }
        }
        if name == "textureGatherOffsets" {
            if let Some(offsets) = args.iter().find(|arg| arg.ty.is_array()) {
                if !offsets.is_constant() {
                    fail!(
                        offsets.at,
                        "'textureGatherOffsets' : the offsets must be a constant expression"
                    );
                }
            }
        }
        if let (true, [sampler, _, .., last]) = (name.starts_with("textureGather"), args) {
            let shadow = matches!(sampler.ty, Type::Sampler(texture) if texture.shadow);
            let component = last.ty == INT && (name != "textureGatherOffset" || args.len() == 4);
            let known = last.constant.as_ref().is_some_and(|k| k[0] >= 0. && k[0] <= 3.);
            if !shadow && component && !known {
                fail!(last.at, "'{name}' : the component must be a constant 0 to 3");
            }
        }
        if matches!(name, "atomicAdd" | "atomicMin" | "atomicMax" | "atomicAnd" | "atomicOr"
            | "atomicXor" | "atomicExchange" | "atomicCompSwap")
        {
            let root = self.writable(&args[0])?;
            if !matches!(self.symbol(root).storage, Storage::Buffer | Storage::Shared) {
                fail!(
                    args[0].at,
                    "'{name}' : the memory must be a buffer or shared variable"
                );
            }
        }
        if name.starts_with("interpolateAt") {
            let root = args[0].root().map(|id| self.symbol(id).storage);
            if !matches!(root, Some(Storage::In | Storage::Varying)) {
                fail!(args[0].at, "'{name}' : the interpolant must be a shader input");
            }
            if matches!(args[0].kind, ExprKind::Swizzle(..)) && self.language.version < 440 {
                fail!(args[0].at, "'{name}' : the interpolant cannot be a swizzle");
            }
        }
        if name.starts_with("image") {
            let memory = args[0].root()
                .and_then(|id| self.symbol(id).qualifiers.as_ref())
                .map_or(tree::Memory::default(), |q| q.memory);
            let atomic = name.starts_with("imageAtomic");
            let (reads, writes) = (name == "imageLoad" || atomic, name == "imageStore" || atomic);
            if reads && memory.has(tree::Memory::WRITEONLY) {
                fail!(args[0].at, "'{name}' : the image is writeonly");
            }
            if writes && memory.has(tree::Memory::READONLY) {
                fail!(args[0].at, "'{name}' : the image is readonly");
            }
        }
        if matches!(name, "EmitStreamVertex" | "EndStreamPrimitive") {
            let Some(stream) = args[0].constant.as_ref().map(|known| known[0] as u32) else {
                fail!(args[0].at, "'{name}' : the stream must be a constant expression");
            };
            if let Some(current) = self.current.filter(|_| stream != 0) {
                let streams = &mut self.shader.functions[current].streams;
                if !streams.contains(&stream) {
                    streams.push(stream);
                }
            }
        }
        if name == "barrier" && self.stage == Stage::TessControl {
            let main = self.current.is_some_and(|id| &*self.shader.functions[id].name == "main");
            if !main || self.control > 0 || self.returned {
                fail!(
                    at,
                    "'barrier' : in a tessellation control shader only in main, outside control \
                     flow and before any return"
                );
            }
        }
        Ok(())
    }
}

fn signature(function: &Function) -> Signature {
    function.params.iter().map(|param| (param.ty.clone(), param.direction)).collect()
}

/// The value of a scalar, a vector or a matrix made of constants.
fn constructed(ty: &Type, args: &[Expr]) -> Option<Constant> {
    let base = ty.base()?;
    let size = ty.components();
    let mut all = Vec::with_capacity(size);
    for arg in args {
        all.extend(arg.constant.as_ref()?.iter().map(|&v| fold::cast(v, base)));
    }
    let rows = match ty {
        Type::Matrix { rows, .. } => *rows as usize,
        _ => size,
    };
    let diagonal = |k: usize| k / rows == k % rows;
    let made = match &args[0].ty {
        // A scalar fills a vector, and a matrix's diagonal.
        Type::Scalar(_) if args.len() == 1 => {
            let matrix = matches!(ty, Type::Matrix { .. });
            (0..size).map(|k| if !matrix || diagonal(k) { all[0] } else { 0. }).collect()
        }
        // A matrix of another takes what it has, and the rest from the identity.
        Type::Matrix { cols, rows: from, .. } if matches!(ty, Type::Matrix { .. }) => {
            let (cols, from) = (*cols as usize, *from as usize);
            (0..size)
                .map(|k| {
                    let (col, row) = (k / rows, k % rows);
                    if col < cols && row < from {
                        all[col * from + row]
                    } else {
                        (col == row) as u32 as f64
                    }
                })
                .collect()
        }
        _ => {
            all.truncate(size);
            all.into()
        }
    };
    Some(made)
}
