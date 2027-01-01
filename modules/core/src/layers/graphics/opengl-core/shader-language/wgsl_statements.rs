/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Statements as WGSL. A loop is `loop` with its condition a `break`, so that what the
//! condition does before it has a place to stand.

use super::prelude::*;
use super::shader::*;
use super::tree::Op;
use super::types::*;
use super::versions::Stage;
use super::wgsl::{Lines, Writer, Written};
use super::wgsl_expressions::effects;

/// Whether control never goes on past a statement.
fn leaves(one: Option<&Stmt>) -> bool {
    match one {
        Some(Stmt::Break | Stmt::Continue | Stmt::Return(_) | Stmt::Discard) => true,
        Some(Stmt::Block(body)) => leaves(body.last()),
        Some(Stmt::If(_, then, Some(otherwise))) => leaves(Some(then)) && leaves(Some(otherwise)),
        _ => false,
    }
}

/// A statement of a switch's clause: one of the shader's, or a declaration's initializer, its
/// variable declared before the switch.
#[derive(Clone, Copy)]
enum Clause<'b> {
    Stmt(&'b Stmt),
    Initialize(SymbolId, &'b Expr),
}

fn push(out: Lines, indent: &str, lines: &mut Lines) {
    lines.extend(out.into_iter().map(|line| format!("{indent}{line}")));
}

impl Writer<'_> {
    fn declaration(&mut self, id: SymbolId) -> String {
        let symbol = self.symbol(id);
        self.declare(&symbol.ty);
        format!("var {}: {}", self.variable(symbol), self.type_of(&symbol.ty))
    }

    fn test(&mut self, test: &Test, out: &mut Lines) -> Written<String> {
        match test {
            Test::Expr(test) => self.expr(test, out),
            Test::Declares(id, value) => {
                let value = self.expr(value, out)?;
                let name = self.variable(self.symbol(*id));
                out.push(format!("var {name}: bool = {value};"));
                Ok(name)
            }
        }
    }

    pub fn statement(&mut self, one: &Stmt, indent: &str, lines: &mut Lines) -> Written<()> {
        let deeper = format!("{indent}    ");
        let mut out = Vec::new();
        match one {
            Stmt::Empty | Stmt::Case(_) | Stmt::Default => (),
            Stmt::Block(body) => {
                lines.push(format!("{indent}{{"));
                for one in body {
                    self.statement(one, &deeper, lines)?;
                }
                lines.push(format!("{indent}}}"));
            }
            Stmt::Declaration(all) => {
                for (id, initializer) in all {
                    let declared = self.declaration(*id);
                    let value = match initializer {
                        Some(value) => format!(" = {}", self.expr(value, &mut out)?),
                        None => String::new(),
                    };
                    push(core::mem::take(&mut out), indent, lines);
                    lines.push(format!("{indent}{declared}{value};"));
                }
            }
            Stmt::Expr(value) => {
                self.evaluate(value, &mut out)?;
                push(out, indent, lines);
            }
            Stmt::If(test, then, otherwise) => {
                let test = self.expr(test, &mut out)?;
                push(out, indent, lines);
                lines.push(format!("{indent}if ({test}) {{"));
                self.statement(then, &deeper, lines)?;
                if let Some(otherwise) = otherwise {
                    lines.push(format!("{indent}}} else {{"));
                    self.statement(otherwise, &deeper, lines)?;
                }
                lines.push(format!("{indent}}}"));
            }
            Stmt::While(test, body) => {
                let test = self.test(test, &mut out)?;
                lines.push(format!("{indent}loop {{"));
                push(out, &deeper, lines);
                lines.push(format!("{deeper}if (!({test})) {{ break; }}"));
                self.statement(body, &deeper, lines)?;
                lines.push(format!("{indent}}}"));
            }
            Stmt::Do(body, test) => {
                let test = self.expr(test, &mut out)?;
                lines.push(format!("{indent}loop {{"));
                self.statement(body, &deeper, lines)?;
                lines.push(format!("{deeper}continuing {{"));
                push(out, &format!("{deeper}    "), lines);
                lines.push(format!("{deeper}    break if !({test});"));
                lines.push(format!("{deeper}}}"));
                lines.push(format!("{indent}}}"));
            }
            Stmt::For(init, test, update, body) => {
                lines.push(format!("{indent}{{"));
                self.statement(init, &deeper, lines)?;
                let test = match test {
                    Some(test) => Some(self.test(test, &mut out)?),
                    None => None,
                };
                let mut after = Vec::new();
                if let Some(update) = update {
                    self.evaluate(update, &mut after)?;
                }
                let inner = format!("{deeper}    ");
                lines.push(format!("{deeper}loop {{"));
                push(out, &inner, lines);
                if let Some(test) = test {
                    lines.push(format!("{inner}if (!({test})) {{ break; }}"));
                }
                self.statement(body, &inner, lines)?;
                if !after.is_empty() {
                    lines.push(format!("{inner}continuing {{"));
                    push(after, &format!("{inner}    "), lines);
                    lines.push(format!("{inner}}}"));
                }
                lines.push(format!("{deeper}}}"));
                lines.push(format!("{indent}}}"));
            }
            Stmt::Return(None) => lines.push(format!("{indent}return;")),
            Stmt::Return(Some(value)) => {
                let value = self.expr(value, &mut out)?;
                push(out, indent, lines);
                lines.push(format!("{indent}return {value};"));
            }
            Stmt::Break => lines.push(format!("{indent}break;")),
            Stmt::Continue => lines.push(format!("{indent}continue;")),
            Stmt::Discard => lines.push(format!("{indent}discard;")),
            Stmt::Switch(test, body) => self.switch(test, body, indent, lines)?,
        }
        Ok(())
    }

    /// A switch. WGSL's does not fall through: a label's clause is its own statements and those
    /// of the labels it falls into, up to one that leaves. A declaration is the whole body's, and
    /// a label may jump past it: it stands before the switch.
    fn switch(
        &mut self,
        test: &Expr,
        body: &[Stmt],
        indent: &str,
        lines: &mut Lines,
    ) -> Written<()> {
        let mut out = Vec::new();
        let value = self.expr(test, &mut out)?;
        let mut declared = Vec::new();
        let mut groups: Vec<(Vec<String>, Vec<Clause>)> = Vec::new();
        for one in body {
            let label = match one {
                Stmt::Case(value) => {
                    let known = value.constant.as_deref().unwrap_or(&[0.]);
                    Some(self.constant(known, &test.ty))
                }
                Stmt::Default => Some("default".into()),
                _ => None,
            };
            if let Some(label) = label {
                match groups.last_mut() {
                    Some(group) if group.1.is_empty() => group.0.push(label),
                    _ => groups.push((vec![label], Vec::new())),
                }
                continue;
            }
            let Some(group) = groups.last_mut() else { continue };
            let Stmt::Declaration(all) = one else {
                group.1.push(Clause::Stmt(one));
                continue;
            };
            for (id, initializer) in all {
                declared.push(format!("{indent}{};", self.declaration(*id)));
                group.1.extend(initializer.as_ref().map(|value| Clause::Initialize(*id, value)));
            }
        }
        if groups.is_empty() {
            self.drop_value(&value, &mut out);
            push(out, indent, lines);
            return Ok(());
        }
        let mut clauses = Vec::new();
        let inner = format!("{indent}        ");
        for k in 0..groups.len() {
            clauses.push(format!("{indent}    case {}: {{", groups[k].0.join(", ")));
            for (_, group) in &groups[k..] {
                for clause in group {
                    self.clause(*clause, &inner, &mut clauses)?;
                }
                if matches!(group.last(), Some(Clause::Stmt(last)) if leaves(Some(last))) {
                    break;
                }
            }
            clauses.push(format!("{indent}    }}"));
        }
        if !groups.iter().any(|group| group.0.iter().any(|label| label == "default")) {
            clauses.push(format!("{indent}    default: {{}}"));
        }
        lines.extend(declared);
        push(out, indent, lines);
        lines.push(format!("{indent}switch ({value}) {{"));
        lines.extend(clauses);
        lines.push(format!("{indent}}}"));
        Ok(())
    }

    fn clause(&mut self, one: Clause, indent: &str, lines: &mut Lines) -> Written<()> {
        match one {
            Clause::Stmt(one) => self.statement(one, indent, lines),
            Clause::Initialize(id, value) => {
                let mut out = Vec::new();
                let value = self.expr(value, &mut out)?;
                out.push(format!("{} = {value};", self.variable(self.symbol(id))));
                push(out, indent, lines);
                Ok(())
            }
        }
    }

    /// An expression for what it does.
    fn evaluate(&mut self, node: &Expr, out: &mut Lines) -> Written<()> {
        match &node.kind {
            ExprKind::Assign(op, target, value) => {
                return self.assign(*op, target, value, &node.ty, out);
            }
            ExprKind::Postfix(op, operand) | ExprKind::Unary(op @ (Op::Inc | Op::Dec), operand)
                if !self.in_memory(operand) =>
            {
                self.increment(*op, operand, out)?;
                return Ok(());
            }
            ExprKind::Sequence(all) => {
                for one in all {
                    self.evaluate(one, out)?;
                }
                return Ok(());
            }
            ExprKind::Call { name, callee: Callee::Builtin, args } => {
                if self.control_call(name, args, out) {
                    return Ok(());
                }
                if node.ty == Type::Void {
                    // One of no value writes its `out` arguments as it is translated.
                    let value = self.expr(node, out)?;
                    self.drop_value(&value, out);
                    return Ok(());
                }
            }
            ExprKind::Call { .. } => {
                let value = self.expr(node, out)?;
                if !value.is_empty() {
                    let dropped = if node.ty == Type::Void { "" } else { "_ = " };
                    out.push(format!("{dropped}{value};"));
                }
                return Ok(());
            }
            _ => (),
        }
        if effects(node) {
            let value = self.expr(node, out)?;
            self.drop_value(&value, out);
        }
        Ok(())
    }

    /// The calls that are statements alone: a geometry shader's vertices and strips, barriers.
    fn control_call(&mut self, name: &str, args: &[Expr], out: &mut Lines) -> bool {
        let p = self.p;
        // Stream 0 is the one rasterised; another reaches only transform feedback.
        let first = args.first().and_then(|arg| arg.constant.as_ref()).is_none_or(|k| k[0] == 0.);
        let barrier = match name {
            "EmitVertex" | "EmitStreamVertex" => {
                if first {
                    out.push(format!("{p}emit();"));
                }
                return true;
            }
            "EndPrimitive" | "EndStreamPrimitive" => {
                if first {
                    out.push(format!("{p}cut();"));
                }
                return true;
            }
            "barrier" | "memoryBarrierShared" | "groupMemoryBarrier" => "workgroupBarrier",
            "memoryBarrier" | "memoryBarrierBuffer" | "memoryBarrierImage"
            | "memoryBarrierAtomicCounter" => "storageBarrier",
            _ => return false,
        };
        // Elsewhere an invocation's own accesses are in its order already.
        let stage = self.linked.stage;
        if stage == Stage::Compute || (stage == Stage::TessControl && name == "barrier") {
            out.push(format!("{barrier}();"));
        }
        true
    }
}
