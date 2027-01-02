/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Expressions as WGSL: values, and what is written.

use super::builtins::Role;
use super::prelude::*;
use super::shader::*;
use super::tree::{Direction, Op};
use super::types::*;
use super::wgsl::{base_of, indented, joined, lanes, scalar_name, Lines, Writer, Written, LANES};

/// Whether a value being made changes anything: an assignment, an increment, a call of the
/// shader's own functions or of one that writes memory.
pub fn effects(node: &Expr) -> bool {
    match &node.kind {
        ExprKind::Assign(..) | ExprKind::Postfix(..) | ExprKind::Unary(Op::Inc | Op::Dec, _) => {
            return true;
        }
        ExprKind::Call { callee: Callee::User(_), .. } => return true,
        ExprKind::Call { name, .. } if name.starts_with("atomic")
            || name.starts_with("imageAtomic")
            || &**name == "imageStore" => {
            return true;
        }
        _ => (),
    }
    let mut found = false;
    node.each_part(&mut |part| found |= effects(part));
    found
}

fn step(op: Op) -> &'static str {
    if op == Op::Inc { "+" } else { "-" }
}

impl Writer<'_> {
    /// A variable's reference.
    pub fn variable(&self, symbol: &Symbol) -> String {
        let (p, name, id) = (self.p, &symbol.name, symbol.id);
        match symbol.storage {
            Storage::Builtin => format!("{p}{name}"),
            Storage::Param if symbol.direction != Direction::In => format!("(*pp{id}_{name})"),
            Storage::Param => format!("l{id}_{name}"),
            Storage::Local | Storage::Const if !symbol.global => format!("l{id}_{name}"),
            _ => format!("{p}g_{name}"),
        }
    }

    /// The uniform an expression reads a part of, where it lies in the stage's structure.
    fn in_uniforms(&mut self, node: &Expr, out: &mut Lines) -> Written<Option<String>> {
        Ok(match &node.kind {
            ExprKind::Name(id) => {
                let symbol = self.symbol(*id);
                let state = symbol.builtin == Some(Role::Uniform);
                let held = symbol.storage == Storage::Uniform || state;
                let found = self.uniforms.iter().find(|one| held && one.0 == symbol.name);
                found.map(|one| one.1.clone())
            }
            ExprKind::Field(object, name) => {
                self.in_uniforms(object, out)?.map(|inner| format!("{inner}.m_{name}"))
            }
            ExprKind::Index(object, index) if object.ty.is_array() => {
                match self.in_uniforms(object, out)? {
                    Some(inner) => Some(format!("{inner}[{}]", self.expr(index, out)?)),
                    None => None,
                }
            }
            _ => None,
        })
    }

    fn shared_atomic(&self, node: &Expr) -> bool {
        node.root().is_some_and(|id| {
            let symbol = self.symbol(id);
            symbol.storage == Storage::Shared && self.atomic_shared.contains(&symbol.name)
        })
    }

    /// Whether what is written is no WGSL reference: a storage block's, a shared atomic.
    pub fn in_memory(&self, node: &Expr) -> bool {
        node.root().is_some_and(|id| self.symbol(id).storage == Storage::Buffer)
            || self.shared_atomic(node)
    }

    pub fn exprs(&mut self, list: &[Expr], out: &mut Lines) -> Written<Vec<String>> {
        list.iter().map(|one| self.expr(one, out)).collect()
    }

    /// A value, what has to happen before it added to `out`.
    pub fn expr(&mut self, node: &Expr, out: &mut Lines) -> Written<String> {
        if let (Some(constant), true) = (&node.constant, node.ty.base().is_some()) {
            return Ok(self.constant(constant, &node.ty));
        }
        let scalar = matches!(node.ty, Type::Scalar(_));
        if scalar
            && matches!(node.kind, ExprKind::Name(_) | ExprKind::Index(..))
            && self.shared_atomic(node)
        {
            return Ok(format!("atomicLoad(&{})", self.reference(node, out)?));
        }
        if matches!(
            node.kind,
            ExprKind::Name(_) | ExprKind::Field(..) | ExprKind::Index(..)
        ) {
            if let Some(value) = self.from_block(node, out)? {
                return Ok(value);
            }
            if let Some(held) = self.in_uniforms(node, out)? {
                return Ok(self.read_padded(held, &node.ty));
            }
        }
        match &node.kind {
            ExprKind::Literal(_) => Err("a literal has no value".into()),
            ExprKind::Name(id) => {
                let symbol = self.symbol(*id);
                if symbol.builtin == Some(Role::Uniform) {
                    return Err(format!("the built-in '{}' has no translation", symbol.name));
                }
                Ok(self.variable(symbol))
            }
            ExprKind::Field(object, name) => {
                Ok(format!("{}.m_{name}", self.expr(object, out)?))
            }
            ExprKind::Swizzle(object, swizzle) => {
                let value = self.expr(object, out)?;
                let taken = swizzle.lanes();
                if matches!(object.ty, Type::Scalar(_)) {
                    return Ok(match taken.len() {
                        1 => value,
                        _ => format!("{}({value})", self.type_of(&node.ty)),
                    });
                }
                let taken: String = taken.iter().map(|&lane| LANES[lane as usize]).collect();
                Ok(format!("{value}.{taken}"))
            }
            ExprKind::Index(object, index) => {
                if matches!(object.ty, Type::Matrix { rows: 2, .. }) {
                    if let Some(held) = self.in_uniforms(object, out)? {
                        return Ok(format!("{held}[{}].xy", self.expr(index, out)?));
                    }
                }
                let object = self.expr(object, out)?;
                Ok(format!("{object}[{}]", self.expr(index, out)?))
            }
            ExprKind::Convert(operand) => {
                let value = self.expr(operand, out)?;
                Ok(format!("{}({value})", self.type_of(&node.ty)))
            }
            ExprKind::Unary(op, operand) => self.unary(*op, operand, &node.ty, out),
            ExprKind::Postfix(op, operand) => {
                let ty = self.type_of(&node.ty);
                let one = self.one(&node.ty);
                if self.in_memory(operand) {
                    let old = self.expr(operand, out)?;
                    let old = self.temp(out, &old, &ty);
                    self.store(operand, format!("({old} {} {one})", step(*op)), out)?;
                    return Ok(old);
                }
                let target = self.reference(operand, out)?;
                let old = self.temp(out, &target, &ty);
                out.push(format!("{target} = {old} {} {one};", step(*op)));
                Ok(old)
            }
            ExprKind::Length(object) => self.run_time_length(object, out),
            ExprKind::Binary(op, left, right) => self.binary(*op, left, right, &node.ty, out),
            ExprKind::Assign(op, target, value) => {
                self.assign(*op, target, value, &node.ty, out)?;
                if self.in_memory(target) {
                    self.expr(target, out)
                } else {
                    self.reference(target, out)
                }
            }
            ExprKind::Conditional(test, then, otherwise) => {
                self.conditional(test, then, otherwise, &node.ty, out)
            }
            ExprKind::Sequence(list) => {
                let mut parts = self.exprs(list, out)?;
                let last = parts.pop().unwrap_or_default();
                for part in parts {
                    self.drop_value(&part, out);
                }
                Ok(last)
            }
            ExprKind::Construct(args) => self.construct(&node.ty, args, out),
            ExprKind::Call { name, callee, args } => {
                self.call(name, *callee, args, &node.ty, out)
            }
        }
    }

    /// One, for an increment.
    fn one(&self, ty: &Type) -> String {
        let one = match base_of(ty) {
            Base::Int => "1i",
            Base::Uint => "1u",
            _ => "1.0f",
        };
        match ty {
            Type::Scalar(_) => one.into(),
            Type::Vector(..) => format!("{}({one})", self.type_of(ty)),
            _ => {
                let all = vec![String::from("1.0f"); ty.components()];
                format!("{}({})", self.type_of(ty), joined(&all))
            }
        }
    }

    /// Makes a value and drops it: nothing to do for a name or a member.
    pub fn drop_value(&mut self, code: &str, out: &mut Lines) {
        let named = code.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b')' | b'*')
        }) && code.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_');
        if !code.is_empty() && !named {
            out.push(format!("_ = {code};"));
        }
    }

    /// What a swizzle written is of, and its lanes there: one of a swizzle is one swizzle.
    fn taken<'e>(object: &'e Expr, lanes: &[u8]) -> (&'e Expr, Vec<u8>) {
        match &object.kind {
            ExprKind::Swizzle(inner, outer) => {
                let lanes: Vec<u8> = lanes.iter().map(|&k| outer.lanes()[k as usize]).collect();
                Self::taken(inner, &lanes)
            }
            _ => (object, lanes.to_vec()),
        }
    }

    /// A value written component by component, under a name of its own where a component written
    /// first may be read after: `v.xy = v.yx`.
    fn apart(&mut self, out: &mut Lines, code: String, ty: &Type, parts: usize) -> String {
        let named = code.strip_prefix('t').is_some_and(|k| k.bytes().all(|b| b.is_ascii_digit()));
        if parts < 2 || named {
            return code;
        }
        let ty = self.type_of(ty);
        self.temp(out, &code, &ty)
    }

    /// The reference of what is written.
    pub fn reference(&mut self, node: &Expr, out: &mut Lines) -> Written<String> {
        match &node.kind {
            ExprKind::Name(id) => Ok(self.variable(self.symbol(*id))),
            ExprKind::Field(object, name) => {
                Ok(format!("{}.m_{name}", self.reference(object, out)?))
            }
            ExprKind::Index(object, index) => {
                if let ExprKind::Swizzle(inner, swizzle) = &object.kind {
                    let (object, lanes) = Self::taken(inner, swizzle.lanes());
                    let lanes: Vec<String> = lanes.iter().map(|k| format!("{k}u")).collect();
                    let object = self.reference(object, out)?;
                    let index = self.expr(index, out)?;
                    return Ok(format!("{object}[array({})[{index}]]", joined(&lanes)));
                }
                let object = self.reference(object, out)?;
                Ok(format!("{object}[{}]", self.expr(index, out)?))
            }
            ExprKind::Swizzle(object, swizzle) => {
                let (object, lanes) = Self::taken(object, swizzle.lanes());
                let [lane] = *lanes else {
                    return Err("a swizzle of several components has no reference".into());
                };
                let scalar = matches!(object.ty, Type::Scalar(_));
                let object = self.reference(object, out)?;
                let lane = LANES[lane as usize];
                Ok(if scalar { object } else { format!("{object}.{lane}") })
            }
            _ => Err("a value is written that is no variable".into()),
        }
    }

    /// Writes a value, a swizzle of several components one at a time.
    pub fn store(&mut self, target: &Expr, value: String, out: &mut Lines) -> Written<()> {
        let (object, swizzle) = match &target.kind {
            ExprKind::Swizzle(object, swizzle) => {
                let (object, lanes) = Self::taken(object, swizzle.lanes());
                (object, Some(lanes))
            }
            _ => (target, None),
        };
        if let Some(spot) = self.storage_spot(object, out)? {
            let Some(swizzle) = swizzle else { return self.write_block(&spot, value, out) };
            let from = self.once(out, value, &target.ty);
            let taken = swizzle;
            let from = self.apart(out, from, &target.ty, taken.len());
            for (k, &lane) in taken.iter().enumerate() {
                let part = if taken.len() == 1 {
                    from.clone()
                } else {
                    format!("{from}.{}", LANES[k])
                };
                let to = spot.component(lane as usize);
                self.write_block(&to, part, out)?;
            }
            return Ok(());
        }
        if matches!(target.ty, Type::Scalar(_)) && self.shared_atomic(target) {
            let target = self.reference(target, out)?;
            out.push(format!("atomicStore(&{target}, {value});"));
            return Ok(());
        }
        if let Some(taken) = swizzle.filter(|taken| taken.len() > 1) {
            let from = self.once(out, value, &target.ty);
            let from = self.apart(out, from, &target.ty, taken.len());
            let object = self.reference(object, out)?;
            for (k, &lane) in taken.iter().enumerate() {
                out.push(format!("{object}.{} = {from}.{};", LANES[lane as usize], LANES[k]));
            }
            return Ok(());
        }
        let target = self.reference(target, out)?;
        out.push(format!("{target} = {value};"));
        Ok(())
    }

    pub fn assign(
        &mut self,
        op: Option<Op>,
        target: &Expr,
        value: &Expr,
        ty: &Type,
        out: &mut Lines,
    ) -> Written<()> {
        let made = match op {
            None => self.expr(value, out)?,
            Some(op) => {
                let current = self.expr(target, out)?;
                let operand = self.expr(value, out)?;
                self.combined(op, (current, &target.ty), (operand, &value.ty), ty, out)
            }
        };
        self.store(target, made, out)
    }

    /// An increment made the statement it is.
    pub fn increment(&mut self, op: Op, target: &Expr, out: &mut Lines) -> Written<String> {
        let one = self.one(&target.ty);
        let target = self.reference(target, out)?;
        out.push(format!("{target} = {target} {} {one};", step(op)));
        Ok(target)
    }

    fn unary(
        &mut self,
        op: Op,
        operand: &Expr,
        ty: &Type,
        out: &mut Lines,
    ) -> Written<String> {
        if matches!(op, Op::Inc | Op::Dec) {
            if !self.in_memory(operand) {
                return self.increment(op, operand, out);
            }
            let value = self.expr(operand, out)?;
            let code = format!("({value} {} {})", step(op), self.one(ty));
            let name = self.type_of(ty);
            let value = self.temp(out, &code, &name);
            self.store(operand, value.clone(), out)?;
            return Ok(value);
        }
        let value = self.expr(operand, out)?;
        Ok(match op {
            Op::Add => value,
            // WGSL negates no unsigned value; GLSL's wraps.
            Op::Sub if base_of(ty) == Base::Uint => format!("({}() - {value})", self.type_of(ty)),
            Op::Sub if matches!(ty, Type::Matrix { .. }) => format!("({value} * -1.0f)"),
            _ => format!("({}{value})", op.text()),
        })
    }

    /// An arithmetic or bitwise operator over two values.
    fn combined(
        &mut self,
        op: Op,
        (a, at): (String, &Type),
        (b, bt): (String, &Type),
        ty: &Type,
        out: &mut Lines,
    ) -> String {
        let text = op.text();
        let is_scalar = |ty: &Type| matches!(ty, Type::Scalar(_));
        match op {
            // A count is unsigned and of the value's shape.
            Op::Shl | Op::Shr => {
                let size = at.components();
                let count = if base_of(bt) == Base::Uint && (!is_scalar(bt) || size == 1) {
                    b
                } else if size == 1 {
                    format!("u32({b})")
                } else if is_scalar(bt) && base_of(bt) != Base::Uint {
                    format!("vec{size}u(u32({b}))")
                } else {
                    format!("vec{size}u({b})")
                };
                return format!("({a} {text} {count})");
            }
            // A scalar beside a vector is made one.
            Op::And | Op::Or | Op::Xor => {
                let wide = |code: String, ty: &Type, other: &Type, w: &Self| {
                    if is_scalar(ty) && !is_scalar(other) {
                        format!("{}({code})", w.type_of(other))
                    } else {
                        code
                    }
                };
                return format!("({} {text} {})", wide(a, at, bt, self), wide(b, bt, at, self));
            }
            _ => (),
        }
        let Type::Matrix { cols, .. } = ty else { return format!("({a} {text} {b})") };
        if op == Op::Mul || (matches!(op, Op::Add | Op::Sub) && at == bt) {
            return format!("({a} {text} {b})");
        }
        if op == Op::Div && is_scalar(bt) {
            return format!("({a} * (1.0f / {b}))");
        }
        // WGSL has a matrix with a scalar, or divided by another, column by column alone.
        let left = self.once(out, a, at);
        let right = self.once(out, b, bt);
        let column = |code: &str, ty: &Type, c: u8| {
            if is_scalar(ty) { code.into() } else { format!("{code}[{c}]") }
        };
        let columns: Vec<String> = (0..*cols)
            .map(|c| format!("({} {text} {})", column(&left, at, c), column(&right, bt, c)))
            .collect();
        format!("{}({})", self.type_of(ty), joined(&columns))
    }

    /// Two values compared whole.
    fn equal(&mut self, a: String, b: String, ty: &Type, out: &mut Lines) -> String {
        match ty {
            Type::Scalar(_) => return format!("({a} == {b})"),
            Type::Vector(..) => return format!("all({a} == {b})"),
            _ => (),
        }
        let l = self.once(out, a, ty);
        let r = self.once(out, b, ty);
        let mut part = |step: String, ty: &Type| {
            self.equal(format!("{l}{step}"), format!("{r}{step}"), ty, out)
        };
        let parts: Vec<String> = match ty {
            Type::Matrix { cols, rows, .. } => {
                let column = vector(Base::Float, *rows);
                (0..*cols).map(|c| part(format!("[{c}]"), &column)).collect()
            }
            Type::Struct(made) => {
                made.fields.iter().map(|one| part(format!(".m_{}", one.name), &one.ty)).collect()
            }
            Type::Array(made) => (0..made.1).map(|k| part(format!("[{k}]"), &made.0)).collect(),
            _ => vec!["false".into()],
        };
        format!("({})", parts.join(" && "))
    }

    fn binary(
        &mut self,
        op: Op,
        left: &Expr,
        right: &Expr,
        ty: &Type,
        out: &mut Lines,
    ) -> Written<String> {
        let text = op.text();
        let a = self.expr(left, out)?;
        if matches!(op, Op::AndAnd | Op::OrOr) {
            let mut inner = Vec::new();
            let b = self.expr(right, &mut inner)?;
            if inner.is_empty() {
                return Ok(format!("({a} {text} {b})"));
            }
            let name = self.temp_name();
            let not = if op == Op::AndAnd { "" } else { "!" };
            out.push(format!("var {name}: bool = {a};"));
            out.push(format!("if ({not}{name}) {{"));
            out.extend(indented(inner));
            out.push(format!("    {name} = {b};"));
            out.push("}".into());
            return Ok(name);
        }
        let b = self.expr(right, out)?;
        Ok(match op {
            Op::XorXor => format!("({a} != {b})"),
            Op::Eq => self.equal(a, b, &left.ty, out),
            Op::Ne => format!("(!{})", self.equal(a, b, &left.ty, out)),
            Op::Lt | Op::Gt | Op::Le | Op::Ge => format!("({a} {text} {b})"),
            _ => self.combined(op, (a, &left.ty), (b, &right.ty), ty, out),
        })
    }

    fn conditional(
        &mut self,
        test: &Expr,
        then: &Expr,
        otherwise: &Expr,
        ty: &Type,
        out: &mut Lines,
    ) -> Written<String> {
        let test = self.expr(test, out)?;
        let (mut first, mut second) = (Vec::new(), Vec::new());
        let a = self.expr(then, &mut first)?;
        let b = self.expr(otherwise, &mut second)?;
        let plain = first.is_empty() && second.is_empty() && !effects(then) && !effects(otherwise);
        if plain && matches!(ty, Type::Scalar(_) | Type::Vector(..)) {
            return Ok(format!("select({b}, {a}, {test})"));
        }
        let name = self.temp_name();
        out.push(format!("var {name}: {};", self.type_of(ty)));
        out.push(format!("if ({test}) {{"));
        out.extend(indented(first));
        out.push(format!("    {name} = {a};"));
        out.push("} else {".into());
        out.extend(indented(second));
        out.push(format!("    {name} = {b};"));
        out.push("}".into());
        Ok(name)
    }

    /// A value's scalars, a matrix's column by column.
    fn scalars(&mut self, code: String, ty: &Type, out: &mut Lines) -> Vec<String> {
        if matches!(ty, Type::Scalar(_)) {
            return vec![code];
        }
        let value = self.once(out, code, ty);
        match ty {
            Type::Matrix { cols, rows, .. } => (0..*cols)
                .flat_map(|c| (0..*rows as usize).map(move |r| (c, r)))
                .map(|(c, r)| format!("{value}[{c}].{}", LANES[r]))
                .collect(),
            _ => (0..ty.components()).map(|k| format!("{value}.{}", LANES[k])).collect(),
        }
    }

    fn construct(&mut self, ty: &Type, args: &[Expr], out: &mut Lines) -> Written<String> {
        let values = self.exprs(args, out)?;
        let name = self.type_of(ty);
        if matches!(ty, Type::Struct(_) | Type::Array(_)) {
            self.declare(ty);
            return Ok(format!("{name}({})", joined(&values)));
        }
        let base = base_of(ty);
        let cast = |code: String, from: Base| {
            if from == base { code } else { format!("{}({code})", scalar_name(base)) }
        };
        let first = &args[0].ty;
        let from = base_of(first);
        let value = values[0].clone();
        if matches!(ty, Type::Scalar(_)) {
            let value = match first {
                Type::Scalar(_) => value,
                Type::Vector(..) => format!("{value}.x"),
                _ => format!("{value}[0].x"),
            };
            return Ok(cast(value, from));
        }
        let size = ty.components();
        if args.len() == 1 && matches!(first, Type::Scalar(_)) {
            let value = cast(value, from);
            let Type::Matrix { rows, .. } = ty else { return Ok(format!("{name}({value})")) };
            let value = self.once(out, value, &FLOAT);
            let rows = *rows as usize;
            let all: Vec<String> = (0..size)
                .map(|k| if k / rows == k % rows { value.clone() } else { "0.0f".into() })
                .collect();
            return Ok(format!("{name}({})", joined(&all)));
        }
        if let (Type::Matrix { cols, rows, .. }, Type::Matrix { cols: c, rows: r, .. }) =
            (ty, first)
        {
            let from = self.once(out, value, first);
            let cell = |col: u8, row: u8| {
                if col < *c && row < *r {
                    format!("{from}[{col}].{}", LANES[row as usize])
                } else if col == row {
                    "1.0f".into()
                } else {
                    "0.0f".into()
                }
            };
            let columns: Vec<String> = (0..*cols)
                .map(|col| {
                    let cells: Vec<String> = (0..*rows).map(|row| cell(col, row)).collect();
                    format!("vec{rows}f({})", joined(&cells))
                })
                .collect();
            return Ok(format!("{name}({})", joined(&columns)));
        }
        // Whole vectors where they fit, and scalars where not.
        let whole = !matches!(ty, Type::Matrix { .. });
        let mut pieces = Vec::new();
        let mut count = 0;
        for (arg, value) in args.iter().zip(values) {
            let n = arg.ty.components();
            let from = base_of(&arg.ty);
            let wanted = n.min(size - count);
            count += wanted;
            if whole && matches!(arg.ty, Type::Vector(..)) && (wanted == n || wanted > 1) {
                let part = match wanted {
                    _ if wanted == n => value,
                    _ => format!("{value}.{}", lanes(wanted)),
                };
                pieces.push(if from == base {
                    part
                } else {
                    format!("{}({part})", self.type_of(&vector(base, wanted as u8)))
                });
                continue;
            }
            let scalars = self.scalars(value, &arg.ty, out);
            pieces.extend(scalars.into_iter().take(wanted).map(|one| cast(one, from)));
        }
        Ok(format!("{name}({})", joined(&pieces)))
    }
}
