/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A stage of a program as WGSL: its declarations and its functions. What starts the stage, the
//! entry point, is its renderer's to write, from what `Written` says the stage takes and gives.
//!
//! Every name of the shader is made one no WGSL word and no name of a renderer is: `vg_x` a
//! vertex shader's global, `fl12_x` a fragment shader's local, `vf3_f` a function; the first
//! letter is the stage's. Attributes, varyings and built-in variables are private variables the
//! entry point fills before `vmain()` and reads after, so that every function reaches them.
//!
//! The uniforms a stage reads are one structure, each value in whole vec4s, a matrix one a
//! column; `Plan` says what goes where. A sampler uniform is a texture and a sampler, `glt3` and
//! `gls3`, by its place in the program.
//!
//! What is an expression in GLSL and a statement in WGSL - an assignment, an increment, a call
//! that writes its arguments - goes into statements before the one that holds it, and the lazy
//! sides of `&&`, `||` and `?:` into an `if` where they have any.

use super::builtins::{self, Role};
use super::link::{LinkedStage, Program, Step};
use super::prelude::*;
use super::shader::*;
use super::tree::{Direction, Interpolation};
use super::types::*;
use super::versions::Stage;
use super::wgsl_passes::GeometryPass;

/// What was refused: something this implementation has no WGSL for.
pub type Written<T> = core::result::Result<T, String>;
/// The statements an expression put before itself.
pub type Lines = Vec<String>;

/// Where a stage has the storage blocks.
#[derive(Clone, Copy)]
pub enum Memory<'a> {
    /// In their buffers, bound from a binding on by their places.
    Bound(usize),
    /// In copies named by this and their places, as uniform blocks are: only to be read.
    Copied(&'a str),
}

pub struct Options<'a> {
    /// What the stage's uniforms are read through: a variable, or a member of one.
    pub uniforms: &'a str,
    /// What a uniform block is named by, before its place in the program: an array of vec4u.
    pub blocks: &'a str,
    /// Whether a uniform block is in a buffer of its own, `far` and its place, and not with those.
    pub far: &'a dyn Fn(usize) -> bool,
    pub storage: Memory<'a>,
    /// Whether the storage blocks in their buffers, the images and the counters are a second bind
    /// group, each block said to be only read where it is, and an image of one dimension is held a
    /// texel high; else they are as JavaScript's.
    pub apart: bool,
    /// What the text has of the texture a sampler reads and of how it does.
    pub look: &'a dyn Fn(usize) -> Look,
    /// Of a geometry stage, its pass; else the entry point is the caller's.
    pub geometry: Option<GeometryPass<'a>>,
    /// Of a tessellation stage, whether it is written as its pass runs it.
    pub tessellates: bool,
    /// The key of the function a subroutine uniform names, where the program chose.
    pub subroutine: &'a dyn Fn(&str) -> Option<Rc<str>>,
}

impl<'a> Options<'a> {
    /// What reads a word of a uniform block or of a storage one's copy, and what either is named
    /// with.
    pub(super) fn copied(&self, storage: bool, index: usize) -> (&'static str, &'a str) {
        match self.storage {
            Memory::Copied(name) if storage => ("sbw", name),
            _ if (self.far)(index) => ("ubw", "far"),
            _ => ("ubw", self.blocks),
        }
    }
}

/// Words of the program's store that go into the stage's structure.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Copy {
    pub from: u32,
    pub to: u32,
    pub words: u32,
}

/// What a stage's uniform structure holds, in 32-bit words.
#[derive(Default)]
pub struct Plan {
    pub words: u32,
    pub copies: Vec<Copy>,
    /// The state of the context it reads, each variable's first word.
    pub state: Vec<(Rc<str>, u32)>,
    /// Where the draw's first vertex, base vertex, base instance and number go, if anywhere.
    pub draw: Option<u32>,
}

/// An image a stage reads, writes, or both.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct UsedImage {
    pub image: usize,
    pub reads: bool,
    pub writes: bool,
}

/// What is known of a sampler's texture as the text is written.
#[derive(Clone, Copy, Default)]
pub struct Look {
    /// Its channels, of `rgba01`, where they are not its own.
    pub swizzle: Option<[u8; 4]>,
    /// Of whole numbers, which no sampler of WGSL's reads: how each coordinate goes on past the
    /// edge, and whether the filter takes smaller levels.
    pub whole: Option<([Turn; 3], bool)>,
    /// Of a depth compared at a level the shader names, which WGSL's samplers do at the largest
    /// alone.
    pub compared: Option<Compared>,
}

/// How a depth's smaller levels are compared with.
#[derive(Clone, Copy)]
pub struct Compared {
    /// Between the reference and the texel, or `true` or `false` of any.
    pub with: &'static str,
    /// Whether the filter weighs four texels, and two levels.
    pub linear: bool,
    pub between: bool,
    pub turns: [Turn; 3],
}

#[derive(Clone, Copy, PartialEq)]
pub enum Turn {
    Repeats,
    Mirrors,
    Stays,
}

pub struct StageText {
    /// Everything but the entry point.
    pub code: String,
    /// The uniform structure's members, in `code` already where it has any.
    pub plan: Option<Plan>,
    /// The entry point of a stage that is a pass.
    /// A pass's own, or of an evaluation stage what its entry point does.
    pub entry: Option<String>,
    /// The globals' initializers, which the entry point runs before `main`.
    pub initial: Lines,
    /// The program's samplers, uniform blocks, storage blocks, images and counter buffers it
    /// uses, by place, in the order it first does.
    pub samplers: Vec<usize>,
    pub blocks: Vec<usize>,
    pub storage: Vec<usize>,
    pub written: Vec<usize>,
    pub images: Vec<UsedImage>,
    pub counters: Vec<u32>,
    /// The samplers that compare at a level the shader names (`Look::compared`).
    pub coarse: Vec<usize>,
}

/// A value's parts with a location each, by which one stage passes it to the next.
pub struct Passed {
    /// `f32`, `vec3i` and the like.
    pub ty: String,
    pub from: String,
    pub to: String,
    pub interpolate: &'static str,
}

/// The names of the uniform structures, by stage.
fn structure(stage: Stage) -> &'static str {
    match stage {
        Stage::Vertex => "VertexBlock",
        Stage::TessControl => "ControlBlock",
        Stage::TessEvaluation => "EvaluationBlock",
        Stage::Geometry => "GeometryBlock",
        Stage::Fragment => "FragmentBlock",
        Stage::Compute => "ComputeBlock",
    }
}

/// The letter a stage's names start with. A compute shader links alone, so it never shares a
/// module with a control shader.
pub fn prefix(stage: Stage) -> &'static str {
    match stage {
        Stage::Vertex => "v",
        Stage::TessControl | Stage::Compute => "c",
        Stage::TessEvaluation => "e",
        Stage::Geometry => "y",
        Stage::Fragment => "f",
    }
}

pub(super) struct Writer<'a> {
    pub program: &'a Program,
    pub linked: &'a LinkedStage,
    /// The shader of what is being written, whose places its symbols are.
    pub shader: &'a Shader,
    pub options: &'a Options<'a>,
    pub p: &'static str,
    pub declarations: Lines,
    loaders: Lines,
    structs: Vec<Type>,
    padded: Vec<Type>,
    members: Lines,
    slot: u32,
    plan: Plan,
    pub uniforms: Vec<(Rc<str>, String)>,
    pub temps: u32,
    /// The element of an array of blocks that a variable index stands for now (`from_block`).
    pub(super) picked: Option<u32>,
    functions: Vec<(Rc<str>, String)>,
    pub used: Used,
    /// The storage blocks an atomic function changes a member of, and such shared variables.
    pub atomic_blocks: Vec<Rc<str>>,
    pub atomic_shared: Vec<Rc<str>>,
}

/// What a stage was seen to use, each in the order first met.
#[derive(Default)]
pub(super) struct Used {
    pub samplers: Vec<usize>,
    pub blocks: Vec<usize>,
    pub storage: Vec<usize>,
    pub written: Vec<usize>,
    pub images: Vec<UsedImage>,
    pub counters: Vec<u32>,
    pub coarse: Vec<usize>,
    /// The uniform blocks read at an offset found at run time, and such copies of storage ones.
    pub dynamic: Vec<(bool, usize)>,
    pub inverses: Vec<u8>,
    pub wide: Vec<String>,
    pub doubles: bool,
}

pub(super) fn note<T: PartialEq>(list: &mut Vec<T>, one: T) {
    if !list.contains(&one) {
        list.push(one);
    }
}

/// A base as it is computed: a double's value is carried as a float.
pub(super) fn base_of(ty: &Type) -> Base {
    match ty.base() {
        None | Some(Base::Double) => Base::Float,
        Some(base) => base,
    }
}

pub(super) fn scalar_name(base: Base) -> &'static str {
    match base {
        Base::Float | Base::Double => "f32",
        Base::Int => "i32",
        Base::Uint => "u32",
        Base::Bool => "bool",
    }
}

/// The letter a vector of it ends in.
pub(super) fn suffix(base: Base) -> &'static str {
    match base {
        Base::Float | Base::Double => "f",
        Base::Int => "i",
        Base::Uint | Base::Bool => "u",
    }
}

pub(super) const LANES: [&str; 4] = ["x", "y", "z", "w"];

/// The first `n` lanes of a vector.
pub fn lanes(n: usize) -> &'static str {
    ["", "x", "xy", "xyz", "xyzw"][n]
}

/// The WGSL name of a type a value may have.
pub(super) fn type_name(p: &str, ty: &Type) -> String {
    match ty {
        Type::Scalar(base) => scalar_name(*base).into(),
        Type::Vector(Base::Bool, size) => format!("vec{size}<bool>"),
        Type::Vector(base, size) => format!("vec{size}{}", suffix(*base)),
        Type::Matrix { cols, rows, .. } => format!("mat{cols}x{rows}f"),
        Type::Struct(made) => format!("{p}s_{}", made.name),
        Type::Array(made) => format!("array<{}, {}>", type_name(p, &made.0), made.1),
        _ => format!("{ty}"),
    }
}

/// The vec4s a value takes in a uniform structure.
fn slots(ty: &Type) -> u32 {
    match ty {
        Type::Matrix { cols, .. } => *cols as u32,
        Type::Array(made) => made.1 * slots(&made.0),
        Type::Struct(made) => made.fields.iter().map(|field| slots(&field.ty)).sum(),
        _ => 1,
    }
}

/// Whether a value lies in a uniform structure as it is.
fn lies_whole(ty: &Type) -> bool {
    match ty {
        Type::Vector(base, size) => *size == 4 && *base != Base::Bool,
        Type::Matrix { rows, .. } => *rows != 2,
        Type::Array(made) => lies_whole(&made.0),
        _ => false,
    }
}

/// A number as the shortest text that reads back as it, in the form WGSL and JavaScript share.
pub(super) fn number(value: f64) -> String {
    let text = format!("{value:e}");
    let (mantissa, power) = text.split_once('e').unwrap_or((&text, "0"));
    let power: i32 = power.parse().unwrap_or(0);
    let (sign, mantissa) = match mantissa.strip_prefix('-') {
        Some(rest) => ("-", rest),
        None => ("", mantissa),
    };
    let mut digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    // Halfway between two as short, JavaScript takes the even one.
    let exact: String = format!("{:.40e}", value.abs()).chars().filter(char::is_ascii_digit).collect();
    if let Some((kept, rest)) = exact.split_at_checked(digits.len()) {
        let half = rest.starts_with('5') && rest[1..41 - digits.len()].bytes().all(|c| c == b'0');
        let even = kept.ends_with(['0', '2', '4', '6', '8']);
        if half && even && format!("{}.{}e{power}", &kept[..1], &kept[1..]).parse() == Ok(value.abs()) {
            digits = kept.into();
        }
    }
    let count = digits.len() as i32;
    let zeros = |n: i32| "0".repeat(n.max(0) as usize);
    if !(-7..21).contains(&power) {
        let (first, rest) = digits.split_at(1);
        let point = if rest.is_empty() { "" } else { "." };
        let plus = if power > 0 { "+" } else { "" };
        return format!("{sign}{first}{point}{rest}e{plus}{power}");
    }
    if power < 0 {
        return format!("{sign}0.{}{digits}", zeros(-power - 1));
    }
    if count <= power + 1 {
        return format!("{sign}{digits}{}", zeros(power + 1 - count));
    }
    let (whole, fraction) = digits.split_at(power as usize + 1);
    format!("{sign}{whole}.{fraction}")
}

fn float_literal(value: f64) -> String {
    let value = value as f32;
    if value.is_nan() {
        return "bitcast<f32>(0x7fc00000u)".into();
    }
    if value.is_infinite() {
        return format!("bitcast<f32>({:#x}u)", value.to_bits());
    }
    // A negative zero is written as a zero, as the sign of one is not kept.
    let text = number(value as f64 + 0.);
    let point = if text.contains(['.', 'e']) { "" } else { ".0" };
    format!("{text}{point}f")
}

fn int_literal(value: i32) -> String {
    match value {
        i32::MIN => "(-2147483647i - 1i)".into(),
        _ if value < 0 => format!("({value}i)"),
        _ => format!("{value}i"),
    }
}

pub(super) fn scalar_literal(value: f64, base: Base) -> String {
    match base {
        Base::Float | Base::Double => float_literal(value),
        Base::Int => int_literal(super::fold::to_bits(value) as i32),
        Base::Uint => format!("{}u", super::fold::to_bits(value)),
        Base::Bool => if value != 0. { "true" } else { "false" }.into(),
    }
}

/// What is as cheap read twice as once: a name, a member, a number.
fn simple(code: &str) -> bool {
    let bytes = code.as_bytes();
    let Some(first) = bytes.first() else { return false };
    if first.is_ascii_digit() {
        let body = code.strip_suffix(['f', 'i']).unwrap_or(code);
        return body.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'+'));
    }
    (first.is_ascii_alphabetic() || *first == b'_')
        && bytes.iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.'))
}

pub(super) fn joined(parts: &[String]) -> String {
    parts.join(", ")
}

/// Lines a level deeper.
pub(super) fn indented(lines: Lines) -> impl Iterator<Item = String> {
    lines.into_iter().map(|line| format!("    {line}"))
}

/// Writes a stage of a program.
pub fn write(program: &Program, stage: Stage, options: &Options) -> Written<StageText> {
    let Some(linked) = program.stage(stage) else {
        return Err(format!("the program has no {} shader", stage.name()));
    };
    let Some(shader) = linked.shaders.first() else {
        return Err("the stage has no shader".into());
    };
    let mut w = Writer {
        program,
        linked,
        shader,
        options,
        p: prefix(stage),
        declarations: Vec::new(),
        loaders: Vec::new(),
        structs: Vec::new(),
        padded: Vec::new(),
        members: Vec::new(),
        slot: 0,
        plan: Plan::default(),
        uniforms: Vec::new(),
        temps: 0,
        picked: None,
        functions: Vec::new(),
        used: Used::default(),
        atomic_blocks: Vec::new(),
        atomic_shared: Vec::new(),
    };
    w.place_uniforms();
    w.find_atomics();
    let privates = w.privates();
    for (k, &at) in linked.functions.iter().enumerate() {
        let function = linked.function(at);
        let name = if &*function.name == "main" {
            format!("{}main", w.p)
        } else {
            format!("{}f{k}_{}", w.p, function.name)
        };
        w.functions.push((function.key.clone(), name));
    }
    let mut functions = Vec::new();
    for &at in &linked.functions {
        w.shader = &linked.shaders[at.shader];
        functions.push(w.function(linked.function(at))?);
    }
    let initial = w.initial()?;
    w.finish(stage, privates, functions, initial)
}

impl<'a> Writer<'a> {
    pub fn symbol(&self, id: SymbolId) -> &'a Symbol {
        &self.shader.symbols[id]
    }

    pub fn type_of(&self, ty: &Type) -> String {
        match ty {
            Type::Array(made) => format!("array<{}, {}>", self.type_of(&made.0), made.1),
            Type::Struct(made) => {
                // A block of the inputs and one of the outputs may share a name, not members.
                let before = self.structs.iter()
                    .filter(|one| matches!(one, Type::Struct(one) if one.name == made.name))
                    .position(|one| Self::twins(one, ty));
                match before {
                    None | Some(0) => type_name(self.p, ty),
                    Some(k) => format!("{}s{k}_{}", self.p, made.name),
                }
            }
            _ => type_name(self.p, ty),
        }
    }

    pub fn function_name(&self, key: &str) -> Option<&str> {
        self.functions.iter().find(|one| &*one.0 == key).map(|one| &*one.1)
    }

    /// A value kept under a name of its own.
    pub fn temp(&mut self, out: &mut Lines, code: &str, ty: &str) -> String {
        let name = self.temp_name();
        out.push(format!("let {name}: {ty} = {code};"));
        name
    }

    pub fn temp_name(&mut self) -> String {
        self.temps += 1;
        format!("t{}", self.temps - 1)
    }

    /// A value that is to be read more than once.
    pub fn once(&mut self, out: &mut Lines, code: String, ty: &Type) -> String {
        if simple(&code) {
            return code;
        }
        let ty = self.type_of(ty);
        self.temp(out, &code, &ty)
    }

    pub fn constant(&self, constant: &[f64], ty: &Type) -> String {
        let base = base_of(ty);
        if matches!(ty, Type::Scalar(_)) {
            return scalar_literal(constant[0], base);
        }
        let all: Vec<String> = constant.iter().map(|&v| scalar_literal(v, base)).collect();
        format!("{}({})", self.type_of(ty), joined(&all))
    }

    /// Two shaders of a stage may each declare a structure: one name, one declaration.
    fn declared(list: &[Type], ty: &Type) -> bool {
        list.iter().any(|one| Self::twins(one, ty))
    }

    /// Whether two structures are one in WGSL: by name and by members.
    fn twins(a: &Type, b: &Type) -> bool {
        a == b
            || (format!("{a}") == format!("{b}")
                && super::link::described(a) == super::link::described(b))
    }

    pub fn declare(&mut self, ty: &Type) {
        let made = match ty {
            Type::Array(made) => return self.declare(&made.0),
            Type::Struct(made) if !Self::declared(&self.structs, ty) => made,
            _ => return,
        };
        for field in &made.fields {
            self.declare(&field.ty);
        }
        self.structs.push(ty.clone());
        let fields: Vec<String> = made.fields.iter()
            .map(|field| format!("    m_{}: {},", field.name, self.held_as(&field.ty)))
            .collect();
        self.declarations
            .push(format!("struct {} {{\n{}\n}};", self.type_of(ty), fields.join("\n")));
    }

    /// The type of a structure's member: a sampler there is a number nothing reads, as what names
    /// it is the uniform.
    fn held_as(&self, ty: &Type) -> String {
        match ty {
            Type::Sampler(_) | Type::Image(_) | Type::Atomic => "i32".into(),
            Type::Array(made) => format!("array<{}, {}>", self.held_as(&made.0), made.1),
            _ => self.type_of(ty),
        }
    }

    /// The type a value has in a uniform structure.
    fn padded_name(&self, ty: &Type) -> String {
        match ty {
            Type::Scalar(_) | Type::Vector(..) => {
                let base = base_of(ty);
                format!("vec4{}", if base == Base::Bool { "i" } else { suffix(base) })
            }
            Type::Matrix { cols, rows: 2, .. } => format!("array<vec4f, {cols}>"),
            Type::Matrix { cols, rows, .. } => format!("mat{cols}x{rows}f"),
            Type::Array(made) => format!("array<{}, {}>", self.padded_name(&made.0), made.1),
            Type::Struct(made) => format!("{}su_{}", self.p, made.name),
            _ => "vec4i".into(),
        }
    }

    fn declare_padded(&mut self, ty: &Type) {
        let made = match ty {
            Type::Array(made) => return self.declare_padded(&made.0),
            Type::Struct(made) if !Self::declared(&self.padded, ty) => made,
            _ => return,
        };
        self.declare(ty);
        for field in &made.fields {
            self.declare_padded(&field.ty);
        }
        self.padded.push(ty.clone());
        let padded = self.padded_name(ty);
        let fields: Vec<String> = made.fields.iter()
            .map(|field| format!("    m_{}: {},", field.name, self.padded_name(&field.ty)))
            .collect();
        self.declarations.push(format!("struct {padded} {{\n{}\n}};", fields.join("\n")));
        // A whole structure read out of the uniforms becomes its value here.
        let read: Vec<String> = made.fields.iter()
            .map(|field| self.read_padded(format!("u.m_{}", field.name), &field.ty))
            .collect();
        let value = self.type_of(ty);
        self.loaders.push(format!(
            "fn {}load_{}(u: {padded}) -> {value} {{\n    return {value}({});\n}}",
            self.p,
            made.name,
            joined(&read)
        ));
    }

    /// What lies in a uniform structure as the value it holds.
    pub fn read_padded(&self, code: String, ty: &Type) -> String {
        match ty {
            Type::Scalar(Base::Bool) => format!("({code}.x != 0i)"),
            Type::Scalar(_) | Type::Sampler(_) | Type::Image(_) | Type::Atomic => {
                format!("{code}.x")
            }
            Type::Vector(base, size) => {
                let part = match size {
                    4 => String::new(),
                    _ => format!(".{}", lanes(*size as usize)),
                };
                if *base == Base::Bool {
                    format!("({code}{part} != vec{size}i(0i))")
                } else {
                    format!("{code}{part}")
                }
            }
            Type::Matrix { cols, rows: 2, .. } => {
                let columns: Vec<String> = (0..*cols).map(|c| format!("{code}[{c}].xy")).collect();
                format!("mat{cols}x2f({})", joined(&columns))
            }
            Type::Struct(made) => format!("{}load_{}({code})", self.p, made.name),
            Type::Array(made) if !lies_whole(ty) => {
                let all: Vec<String> = (0..made.1)
                    .map(|k| self.read_padded(format!("{code}[{k}]"), &made.0))
                    .collect();
                format!("{}({})", self.held_as(ty), joined(&all))
            }
            _ => code,
        }
    }

    fn add_member(&mut self, name: &Rc<str>, kind: &str, ty: &Type) {
        self.declare_padded(ty);
        let member = format!("{kind}_{name}");
        self.members.push(format!("    {member}: {},", self.padded_name(ty)));
        self.uniforms.push((name.clone(), format!("{}.{member}", self.options.uniforms)));
    }

    fn place_uniforms(&mut self) {
        let (linked, program) = (self.linked, self.program);
        for (_, symbol) in linked.globals() {
            let opaque =
                symbol.ty.holds_opaque() && !matches!(symbol.ty.innermost(), Type::Struct(_));
            if symbol.storage != Storage::Uniform
                || !linked.uses(&symbol.name)
                || symbol.block.is_some()
                || symbol.subroutine.is_some()
                || opaque
            {
                continue;
            }
            self.add_member(&symbol.name, "u", &symbol.ty);
            for leaf in program.uniforms.iter().filter(|one| one.root == symbol.name) {
                let at = self.slot + slot_of(&symbol.ty, &leaf.path);
                let (columns, rows) = match &leaf.ty {
                    Type::Matrix { cols, rows, .. } => (*cols as u32, *rows as u32),
                    _ => (1, leaf.words.max(1)),
                };
                for k in 0..leaf.size * columns {
                    let (from, to) = (leaf.offset + k * rows, (at + k) * 4);
                    self.copy(Copy { from, to, words: rows });
                }
            }
            self.slot += slots(&symbol.ty);
        }
        for name in &linked.uses {
            let Some(ty) = builtins::state(name) else { continue };
            self.add_member(name, "s", &ty);
            self.plan.state.push((name.clone(), self.slot * 4));
            self.slot += slots(&ty);
        }
        let numbers = ["gl_VertexID", "gl_BaseVertex", "gl_BaseInstance", "gl_DrawID"];
        if linked.stage == Stage::Vertex && numbers.iter().any(|name| linked.uses(name)) {
            self.members.push("    id_bias: vec4i,".into());
            self.plan.draw = Some(self.slot * 4);
            self.slot += 1;
        }
    }

    /// Runs that lie end to end in the store and in the structure are one.
    fn copy(&mut self, copy: Copy) {
        if let Some(last) = self.plan.copies.last_mut() {
            if last.from + last.words == copy.from && last.to + last.words == copy.to {
                last.words += copy.words;
                return;
            }
        }
        self.plan.copies.push(copy);
    }

    /// What the stage changes atomically, which its declarations have to say.
    fn find_atomics(&mut self) {
        let mut found = Vec::new();
        for &at in &self.linked.functions {
            let shader = &self.linked.shaders[at.shader];
            let body = self.linked.function(at).body.as_deref().unwrap_or(&[]);
            each_expr(body, &mut |node| {
                let ExprKind::Call { name, callee: Callee::Builtin, args } = &node.kind else {
                    return;
                };
                if super::wgsl_calls::atomic(name) {
                    if let Some(root) = args[0].root() {
                        found.push((shader, root));
                    }
                }
            });
        }
        for (shader, root) in found {
            let symbol = &shader.symbols[root];
            match (symbol.storage, symbol.block) {
                (Storage::Buffer, Some(block)) => {
                    note(&mut self.atomic_blocks, shader.blocks[block].name.clone());
                }
                (Storage::Shared, _) => note(&mut self.atomic_shared, symbol.name.clone()),
                _ => (),
            }
        }
    }

    fn atomic_type(ty: &Type) -> String {
        match ty {
            Type::Array(made) => format!("array<{}, {}>", Self::atomic_type(&made.0), made.1),
            _ => format!("atomic<{}>", scalar_name(base_of(ty))),
        }
    }

    /// The variables of the module: the globals, the built-in ones, and what the entry point
    /// reads whether main wrote it or not.
    fn privates(&mut self) -> Lines {
        let (linked, p) = (self.linked, self.p);
        let control = linked.stage == Stage::TessControl;
        // A control shader's outputs are its work group's: an invocation reads another's.
        let space = |shared| if shared { "workgroup" } else { "private" };
        let mut lines = Vec::new();
        for (_, symbol) in linked.globals() {
            if matches!(symbol.storage, Storage::Uniform | Storage::Buffer) {
                continue;
            }
            self.declare(&symbol.ty);
            let shared =
                symbol.storage == Storage::Shared || (control && symbol.storage == Storage::Out);
            let ty = if self.atomic_shared.contains(&symbol.name) {
                Self::atomic_type(&symbol.ty)
            } else {
                self.type_of(&symbol.ty)
            };
            lines.push(format!("var<{}> {p}g_{}: {ty};", space(shared), symbol.name));
        }
        for name in &linked.uses {
            let Some(symbol) = linked.builtin(name) else { continue };
            if matches!(symbol.builtin, Some(Role::Const | Role::Uniform)) {
                continue;
            }
            self.declare(&symbol.ty);
            let shared = control
                && matches!(&**name, "gl_out" | "gl_TessLevelOuter" | "gl_TessLevelInner");
            lines.push(format!("var<{}> {p}{name}: {};", space(shared), self.type_of(&symbol.ty)));
        }
        if linked.stage == Stage::Geometry {
            let sized = self.program.feedback.iter().flat_map(|one| &one.captured)
                .any(|one| one.path == "gl_PointSize");
            let number = ("gl_PrimitiveID", "i32");
            let all = [("gl_Position", "vec4f"), number, ("gl_PointSize", "f32")];
            for (name, ty) in &all[..2 + sized as usize] {
                if !linked.uses(name) {
                    lines.push(format!("var<private> {p}{name}: {ty};"));
                }
            }
            return lines;
        }
        let read = match linked.stage {
            Stage::Vertex | Stage::TessEvaluation => ("gl_Position", "vec4f"),
            Stage::Fragment if self.program.writes_data => ("gl_FragData", "array<vec4f, 4>"),
            Stage::Fragment => ("gl_FragColor", "vec4f"),
            _ => return lines,
        };
        if !linked.uses(read.0) {
            lines.push(format!("var<private> {p}{}: {};", read.0, read.1));
        }
        lines
    }

    fn function(&mut self, function: &Function) -> Written<String> {
        self.temps = 0;
        let mut params = Vec::new();
        let mut lines = Vec::new();
        for param in &function.params {
            let name = match param.symbol {
                Some(id) => format!("{}_{}", self.symbol(id).id, self.symbol(id).name),
                None => {
                    self.temps += 1;
                    format!("{0}_unnamed{0}", self.temps - 1)
                }
            };
            self.declare(&param.ty);
            if let Type::Sampler(texture) = &param.ty {
                params.push(format!("pt{name}: {}", texture_type(texture)));
                params.push(format!("ps{name}: {}", sampler_type(texture)));
                continue;
            }
            let ty = self.type_of(&param.ty);
            if param.direction == Direction::In {
                params.push(format!("a{name}: {ty}"));
                lines.push(format!("    var l{name}: {ty} = a{name};"));
            } else {
                params.push(format!("pp{name}: ptr<function, {ty}>"));
            }
        }
        self.declare(&function.returns);
        let returns = self.type_of(&function.returns);
        let valued = function.returns != Type::Void;
        for one in function.body.as_deref().unwrap_or(&[]) {
            self.statement(one, "    ", &mut lines)?;
        }
        if valued {
            lines.push(format!("    return {returns}();"));
        }
        let arrow = if valued { format!(" -> {returns}") } else { String::new() };
        let name = self.function_name(&function.key).unwrap_or("");
        Ok(format!("fn {name}({}){arrow} {{\n{}\n}}", joined(&params), lines.join("\n")))
    }

    /// The globals' initializers, in the order declared.
    fn initial(&mut self) -> Written<Lines> {
        self.temps = 0;
        let mut lines = Vec::new();
        for &at in &self.linked.globals {
            self.shader = &self.linked.shaders[at.shader];
            let symbol = self.symbol(at.id);
            let Some(value) = &symbol.initializer else { continue };
            if symbol.storage == Storage::Uniform {
                continue;
            }
            let mut out = Vec::new();
            let value = self.expr(value, &mut out)?;
            lines.extend(indented(out));
            lines.push(format!("    {}g_{} = {value};", self.p, symbol.name));
        }
        Ok(lines)
    }

    fn finish(
        mut self,
        stage: Stage,
        privates: Lines,
        functions: Lines,
        initial: Lines,
    ) -> Written<StageText> {
        let p = self.p;
        let asked = self.options.geometry.as_ref();
        let entry = match stage {
            Stage::TessControl if self.options.tessellates => Some(self.control_pass(&initial)),
            Stage::TessEvaluation if self.options.tessellates => {
                Some(self.evaluation_run(&initial))
            }
            _ => asked.map(|asked| self.geometry_pass(asked, &initial)),
        };
        let mut parts = self.memory()?;
        parts.append(&mut self.declarations);
        let plan = (!self.members.is_empty()).then(|| {
            self.plan.words = self.slot * 4;
            parts.push(format!(
                "struct {} {{\n{}\n}};",
                structure(stage),
                self.members.join("\n")
            ));
            self.plan
        });
        parts.extend(privates);
        parts.append(&mut self.loaders);
        self.used.inverses.sort_unstable();
        parts.extend(self.used.inverses.iter().map(|&n| super::wgsl_text::inverse(p, n)));
        self.used.wide.sort_unstable();
        parts.extend(self.used.wide.iter().map(|ty| super::wgsl_text::multiply_high(p, ty)));
        if self.used.doubles {
            parts.push(super::wgsl_text::double_bits(p));
        }
        self.used.dynamic.sort_unstable();
        let options = self.options;
        parts.extend(self.used.dynamic.iter().map(|&(storage, b)| {
            let (name, kept) = options.copied(storage, b);
            format!(
                "fn {p}{name}{b}(o: u32) -> u32 {{\n    \
                 return {kept}{b}[o >> 4u][(o >> 2u) & 3u];\n}}"
            )
        }));
        parts.extend(functions);
        let Used { samplers, blocks, storage, written, images, counters, coarse, .. } = self.used;
        let code = parts.join("\n\n");
        Ok(StageText {
            code,
            plan,
            entry,
            initial,
            samplers,
            blocks,
            storage,
            written,
            images,
            counters,
            coarse,
        })
    }
}

/// The vec4 a path reaches from a variable's first.
fn slot_of(ty: &Type, path: &[Step]) -> u32 {
    let mut at = 0;
    let mut ty = ty;
    for step in path {
        match (step, ty) {
            (Step::Field(name), Type::Struct(made)) => {
                for field in &made.fields {
                    if field.name == *name {
                        ty = &field.ty;
                        break;
                    }
                    at += slots(&field.ty);
                }
            }
            (Step::Element(k), Type::Array(made)) => {
                at += k * slots(&made.0);
                ty = &made.0;
            }
            _ => (),
        }
    }
    at
}

/// The texture a sampler reads. A 1D texture is a 2D one a texel high, a rectangle and a buffer
/// 2D ones, and a multisample one is kept with one sample a texel.
pub fn texture_type(texture: &Texture) -> String {
    let (cube, array) = (texture.dim == Dim::Cube, texture.array);
    let shape = match (texture.dim, array) {
        (Dim::D3, _) => "3d",
        (_, true) if cube => "cube_array",
        _ if cube => "cube",
        (_, true) => "2d_array",
        _ => "2d",
    };
    if texture.shadow {
        // A comparison reads a depth texture.
        return format!("texture_depth_{shape}");
    }
    format!("texture_{shape}<{}>", scalar_name(texture.sampled))
}

pub fn sampler_type(texture: &Texture) -> &'static str {
    if texture.shadow { "sampler_comparison" } else { "sampler" }
}

fn interpolate(kind: Interpolation, centroid: bool, sample: bool) -> &'static str {
    match (kind, sample, centroid) {
        (Interpolation::Flat, ..) => "@interpolate(flat) ",
        (Interpolation::Smooth, true, _) => "@interpolate(perspective, sample) ",
        (Interpolation::Smooth, _, true) => "@interpolate(perspective, centroid) ",
        (Interpolation::Smooth, ..) => "",
        (_, true, _) => "@interpolate(linear, sample) ",
        (_, _, true) => "@interpolate(linear, centroid) ",
        _ => "@interpolate(linear) ",
    }
}

/// What the last stage before the rasterizer passes the fragment stage, a location each, where both
/// are the program's: its own varyings, then the built-in ones the fragment stage reads. Of
/// `twoSide` colours the back's follows the front's, and the front's is `to` alone. A geometry
/// stage's last are where its vertices go, `route` of the viewport and `route` of the layer.
pub fn passed(program: &Program, flat: bool, two_side: bool) -> Vec<Passed> {
    let mut all = Vec::new();
    let Some(last) = [Stage::Geometry, Stage::TessEvaluation, Stage::Vertex].into_iter()
        .find_map(|stage| program.stage(stage))
    else {
        return all;
    };
    let fragment = program.stage(Stage::Fragment);
    if let Some(fragment) = fragment {
        passed_to(program, last, fragment, [flat, two_side], &mut all);
    }
    if last.stage == Stage::TessEvaluation && fragment.is_some_and(|one| one.uses("gl_PrimitiveID")) {
        // The patch's (`evaluation_run`).
        let from = "i32(tePatch % max(1u, teParams[0].y))".into();
        let to = "fgl_PrimitiveID".into();
        all.push(Passed { ty: "i32".into(), from, to, interpolate: "@interpolate(flat) " });
    }
    if last.stage == Stage::Geometry {
        let p = prefix(last.stage);
        let number = fragment.is_some_and(|one| one.uses("gl_PrimitiveID"));
        for (name, to, goes) in [
            ("gl_PrimitiveID", "fgl_PrimitiveID", number),
            ("gl_ViewportIndex", "route x", last.uses("gl_ViewportIndex")),
            ("gl_Layer", "route y", last.uses("gl_Layer")),
        ] {
            if goes {
                let (ty, from) = ("i32".into(), format!("{p}{name}"));
                let interpolate = "@interpolate(flat) ";
                all.push(Passed { ty, from, to: to.into(), interpolate });
            }
        }
    }
    all
}

fn passed_to(
    program: &Program,
    last: &LinkedStage,
    fragment: &LinkedStage,
    [flat, two_side]: [bool; 2],
    all: &mut Vec<Passed>,
) {
    let p = prefix(last.stage);
    for one in &program.varyings {
        let interpolate = interpolate(one.interpolation, one.centroid, one.sample);
        pass(&format!("{p}{}", one.from), &format!("f{}", one.to), &one.ty, interpolate, all);
    }
    let shade = if flat { "@interpolate(flat) " } else { "" };
    let colours = [
        ("gl_Color", ["gl_FrontColor", "gl_BackColor"]),
        ("gl_SecondaryColor", ["gl_FrontSecondaryColor", "gl_BackSecondaryColor"]),
    ];
    for (colour, sides) in colours {
        if !fragment.uses(colour) {
            continue;
        }
        for (k, side) in sides.into_iter().take(1 + two_side as usize).enumerate() {
            // Clamped as every vertex's colour is.
            let from = if last.uses(side) {
                format!("clamp({p}{side}, vec4f(0.0f), vec4f(1.0f))")
            } else {
                "vec4f(0.0f)".into()
            };
            let to = if k == 0 { format!("f{colour}") } else { format!("back {colour}") };
            all.push(Passed { ty: "vec4f".into(), from, to, interpolate: shade });
        }
    }
    if fragment.uses("gl_TexCoord") {
        for k in 0..8 {
            let from = if last.uses("gl_TexCoord") {
                format!("{p}gl_TexCoord[{k}]")
            } else {
                "vec4f(0.0f)".into()
            };
            let to = format!("fgl_TexCoord[{k}]");
            all.push(Passed { ty: "vec4f".into(), from, to, interpolate: "" });
        }
    }
    for name in ["gl_ClipDistance", "gl_CullDistance"] {
        let sized = |stage: &LinkedStage| match stage.builtin(name).map(|one| &one.ty) {
            Some(Type::Array(made)) if stage.uses(name) => made.1,
            _ => 0,
        };
        for k in 0..sized(last).min(sized(fragment)) {
            let (from, to) = (format!("{p}{name}[{k}]"), format!("f{name}[{k}]"));
            all.push(Passed { ty: "f32".into(), from, to, interpolate: "" });
        }
    }
    if fragment.uses("gl_FogFragCoord") {
        let fog = last.uses("gl_FogFragCoord");
        let from = if fog { format!("{p}gl_FogFragCoord") } else { "0.0f".into() };
        all.push(Passed {
            ty: "f32".into(),
            from,
            to: "fgl_FogFragCoord".into(),
            interpolate: "",
        });
    }
}

/// A value's scalars and vectors, one after another.
pub(super) fn pass(
    from: &str,
    to: &str,
    ty: &Type,
    interpolate: &'static str,
    all: &mut Vec<Passed>,
) {
    let mut part = |step: String, ty: &Type| {
        pass(&format!("{from}{step}"), &format!("{to}{step}"), ty, interpolate, all);
    };
    match ty {
        Type::Array(made) => (0..made.1).for_each(|k| part(format!("[{k}]"), &made.0)),
        Type::Matrix { cols, rows, .. } => {
            let column = vector(Base::Float, *rows);
            (0..*cols).for_each(|c| part(format!("[{c}]"), &column));
        }
        Type::Struct(made) => {
            made.fields.iter().for_each(|field| part(format!(".m_{}", field.name), &field.ty));
        }
        _ => all.push(Passed {
            ty: type_name("", ty),
            from: from.into(),
            to: to.into(),
            interpolate,
        }),
    }
}

/// Every expression of some statements, each before those in it.
pub(super) fn each_expr<'b>(list: &'b [Stmt], look: &mut dyn FnMut(&'b Expr)) {
    for one in list {
        let test = |test: &'b Test, look: &mut dyn FnMut(&'b Expr)| match test {
            Test::Expr(test) | Test::Declares(_, test) => under(test, look),
        };
        match one {
            Stmt::Block(body) => each_expr(body, look),
            Stmt::Declaration(all) => {
                all.iter().filter_map(|one| one.1.as_ref()).for_each(|value| under(value, look));
            }
            Stmt::Expr(value) | Stmt::Case(value) => under(value, look),
            Stmt::If(test, then, otherwise) => {
                under(test, look);
                each_expr(core::slice::from_ref(then), look);
                if let Some(otherwise) = otherwise {
                    each_expr(core::slice::from_ref(otherwise), look);
                }
            }
            Stmt::While(condition, body) => {
                test(condition, look);
                each_expr(core::slice::from_ref(body), look);
            }
            Stmt::Do(body, condition) => {
                each_expr(core::slice::from_ref(body), look);
                under(condition, look);
            }
            Stmt::For(init, condition, update, body) => {
                each_expr(core::slice::from_ref(init), look);
                if let Some(condition) = condition {
                    test(condition, look);
                }
                if let Some(update) = update {
                    under(update, look);
                }
                each_expr(core::slice::from_ref(body), look);
            }
            Stmt::Switch(test, body) => {
                under(test, look);
                each_expr(body, look);
            }
            Stmt::Return(Some(value)) => under(value, look),
            _ => (),
        }
    }
}

fn under<'b>(node: &'b Expr, look: &mut dyn FnMut(&'b Expr)) {
    look(node);
    node.each_part(&mut |part| under(part, look));
}
