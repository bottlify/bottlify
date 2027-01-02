/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Shaders linked into a program: each stage's shaders made one, every function `main` reaches
//! found, what passes between the stages matched by name, and what the program uses laid out,
//! which is what it sees as its active attributes and uniforms.
//!
//! What OpenGL leaves to the implementation: only what `main` reaches is active, but for blocks, active as they are declared. An attribute
//! the program did not bind takes the lowest free location in the order declared, 0 only for
//! the first and only where gl_Vertex is not read. Uniform locations count from 0, one for each
//! element of an array. Uniform values lie in one store of 32-bit words, a matrix column by
//! column with nothing between.

use super::builtins::limits;
use super::feedback::Feedback;
use super::fold;
use super::layout::{self, Laid};
use super::link_stages::{self, Fed, Geometry, Tessellated};
use super::prelude::*;
use super::qualifiers::image_format;
use super::shader::*;
use super::tree::{Interpolation, Memory};
use super::types::*;
use super::versions::Stage;

/// A declaration of one of a stage's shaders, by the shader's place and its own.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Place {
    pub shader: usize,
    pub id: usize,
}

/// One stage, merged from its shaders.
pub struct LinkedStage {
    pub stage: Stage,
    pub shaders: Vec<Rc<Shader>>,
    /// The definitions main reaches, callees first.
    pub functions: Vec<Place>,
    pub globals: Vec<Place>,
    /// The globals and built-in variables main reaches, in the order it does.
    pub uses: Vec<Rc<str>>,
    /// The subroutine functions a call reaches, in the order they are declared.
    pub subroutine_functions: Vec<Place>,
    pub version: u32,
}

impl LinkedStage {
    pub fn symbol(&self, at: Place) -> &Symbol {
        &self.shaders[at.shader].symbols[at.id]
    }

    pub fn function(&self, at: Place) -> &Function {
        &self.shaders[at.shader].functions[at.id]
    }

    pub fn globals(&self) -> impl Iterator<Item = (&Shader, &Symbol)> {
        self.globals.iter().map(|&at| (&*self.shaders[at.shader], self.symbol(at)))
    }

    /// How gl_FragCoord is counted: from the upper left, and by whole numbers.
    pub fn pixel_places(&self) -> (bool, bool) {
        let asked = |word: &str| self.shaders.iter().any(|shader| {
            shader.builtins.iter().map(|&id| &shader.symbols[id])
                .filter(|one| &*one.name == "gl_FragCoord")
                .any(|one| one.qualifiers.as_ref().is_some_and(|q| q.layout.has(word)))
        });
        (asked("origin_upper_left"), asked("pixel_center_integer"))
    }

    pub fn uses(&self, name: &str) -> bool {
        self.uses.iter().any(|one| &**one == name)
    }

    fn used(&self, storage: Storage) -> impl Iterator<Item = &Symbol> {
        self.globals().map(|(_, symbol)| symbol)
            .filter(move |symbol| symbol.storage == storage && self.uses(&symbol.name))
    }

    /// The built-in variable of a name its shaders use.
    pub fn builtin(&self, name: &str) -> Option<&Symbol> {
        self.shaders.iter().find_map(|shader| {
            shader.builtins.iter().map(|&id| &shader.symbols[id]).find(|one| &*one.name == name)
        })
    }

    /// The blocks of a storage its globals are of, in order: those main reaches, or `idle` the ones it
    /// does not, which are active too unless they are packed (4.6 section 7.6).
    fn blocks(&self, storage: Storage, idle: bool) -> Vec<&Block> {
        let mut read: Vec<(&Block, bool)> = Vec::new();
        for (shader, symbol) in self.globals() {
            let Some(block) = symbol.block.filter(|_| symbol.storage == storage) else { continue };
            let block = &shader.blocks[block];
            let used = self.uses(&symbol.name);
            match read.iter_mut().find(|one| core::ptr::eq(one.0, block)) {
                Some(one) => one.1 |= used,
                None => read.push((block, used)),
            }
        }
        read.into_iter().filter(|one| one.1 != idle && !(idle && one.0.layout.has("packed")))
            .map(|one| one.0).collect()
    }
}

pub struct Attribute {
    pub name: Rc<str>,
    pub ty: Type,
    pub location: u32,
}

/// How a leaf is reached from its variable.
#[derive(Clone, PartialEq, Debug)]
pub enum Step {
    Field(Rc<str>),
    Element(u32),
}

/// An active uniform: a basic type or an opaque one, or an array of them.
pub struct Uniform {
    /// Without the `[0]` an array is named with: `s.f`, `a`.
    pub base: String,
    pub array: bool,
    /// The variable it is of, and the way to it from there.
    pub root: Rc<str>,
    pub path: Vec<Step>,
    /// An element's.
    pub ty: Type,
    pub size: u32,
    pub location: u32,
    /// Its first word in the store, and the words of an element.
    pub offset: u32,
    pub words: u32,
    /// Of a sampler, its first element's place in `Program::samplers`.
    pub sampler: u32,
}

/// An element of a sampler uniform.
pub struct Sampler {
    pub uniform: usize,
    pub element: u32,
    pub texture: Texture,
    /// The unit its layout gives it.
    pub binding: Option<u32>,
}

/// An element of an image uniform.
pub struct Image {
    pub uniform: usize,
    pub element: u32,
    pub texture: Texture,
    /// Its format's word, or none.
    pub format: Rc<str>,
    pub binding: u32,
    pub memory: Memory,
}

/// A value one stage passes the next; the paths are how each reaches it past its prefix.
pub struct Varying {
    pub name: String,
    pub ty: Type,
    pub from: String,
    pub to: String,
    pub interpolation: Interpolation,
    pub centroid: bool,
    pub sample: bool,
}

pub struct Output {
    pub name: Rc<str>,
    pub ty: Type,
    pub location: u32,
    /// 1 for the second source of a blend.
    pub index: u32,
}

/// The stages a resource is of, a bit each by `Stage`.
pub type Stages = u8;

/// An active uniform or shader storage block, an array of blocks one for each element.
pub struct ActiveBlock {
    /// As the program asks for it: `B`, or `B[2]`.
    pub name: String,
    pub block: Rc<str>,
    pub element: u32,
    pub instance: Option<Rc<str>>,
    /// Up to a member sized at run time.
    pub size: u32,
    pub packing: layout::Packing,
    pub members: Vec<layout::Member>,
    pub stages: Stages,
    pub binding: u32,
}

impl ActiveBlock {
    /// The stride of a storage block's last member where its length is the buffer's, else 0.
    pub fn open_stride(&self) -> u32 {
        self.members.last()
            .filter(|one| matches!(&one.ty, Type::Array(made) if made.1 == 0))
            .map_or(0, |one| one.place.array_stride)
    }
}

/// An active uniform of a block, as the program lists them after the others.
pub struct BlockUniform {
    pub name: String,
    pub ty: Type,
    pub size: u32,
    pub block: u32,
    pub offset: u32,
    pub array_stride: u32,
    pub matrix_stride: u32,
    pub row_major: bool,
}

pub struct Counter {
    pub name: Rc<str>,
    pub binding: u32,
    /// In bytes.
    pub offset: u32,
    pub count: u32,
    pub stages: Stages,
}

/// A stage's subroutine functions by index and its active subroutine uniforms by location.
#[derive(Default)]
pub struct Subroutines {
    pub functions: Vec<(Rc<str>, Rc<str>, u32)>,
    pub uniforms: Vec<SubroutineUniform>,
    pub locations: u32,
}

pub struct SubroutineUniform {
    pub name: Rc<str>,
    pub location: u32,
    /// The indices of the functions of its type.
    pub compatible: Vec<u32>,
}

pub struct Program {
    /// By `Stage`.
    pub stages: [Option<LinkedStage>; 6],
    pub attributes: Vec<Attribute>,
    /// The built-in attributes the vertex stage reads.
    pub builtin_attributes: Vec<Rc<str>>,
    pub uniforms: Vec<Uniform>,
    pub store_words: u32,
    /// The store's words a link sets, by place; the others are zero.
    pub defaults: Vec<(u32, u32)>,
    pub varyings: Vec<Varying>,
    pub samplers: Vec<Sampler>,
    pub images: Vec<Image>,
    /// Whether the fragment stage writes gl_FragData.
    pub writes_data: bool,
    pub outputs: Vec<Output>,
    pub blocks: Vec<ActiveBlock>,
    pub block_uniforms: Vec<BlockUniform>,
    pub storage_blocks: Vec<ActiveBlock>,
    pub counters: Vec<Counter>,
    pub subroutines: [Subroutines; 6],
    pub feedback: Option<Feedback>,
    /// A compute stage's work group.
    pub local_size: Option<[u32; 3]>,
    pub geometry: Option<Geometry>,
    pub geometry_inputs: Vec<Fed>,
    pub tessellated: Tessellated,
}

impl Program {
    pub fn stage(&self, stage: Stage) -> Option<&LinkedStage> {
        self.stages[stage as usize].as_ref()
    }
}

/// What the program said before it linked.
#[derive(Default)]
pub struct Asked<'a> {
    /// glBindAttribLocation's, and glBindFragDataLocationIndexed's.
    pub attributes: &'a [(&'a str, u32)],
    pub outputs: &'a [(&'a str, u32, u32)],
    /// glTransformFeedbackVaryings', and whether each goes to a buffer of its own.
    pub feedback: &'a [&'a str],
    pub separate: bool,
}

/// The errors of a link, each a line of its log.
#[derive(Default)]
pub struct Errors(pub Vec<String>);

macro_rules! error {
    ($errors:expr, $($message:tt)+) => { $errors.0.push(format!($($message)+)) };
}
pub(super) use error;

impl Errors {
    fn log(&self) -> String {
        self.0.iter().map(|one| format!("ERROR: {one}\n")).collect()
    }
}

pub const VERTEX_ATTRIBS: u32 = 16;
const SAMPLERS: usize = 16;
const BLOCKS_PER_STAGE: usize = 10;
const BLOCKS: usize = 20;
const BLOCK_BYTES: u32 = 16384;
const STORAGE_BLOCKS: usize = 8;
const COUNTERS: u32 = 8;
const IMAGES: usize = 4;
const INVOCATIONS: u32 = 256;
const SUBROUTINES: u32 = 256;
const SUBROUTINE_LOCATIONS: u32 = 1024;

/// Links shaders into a program, or answers the log of why not.
pub fn link(shaders: &[Rc<Shader>], asked: &Asked) -> Result<Program, String> {
    let mut errors = Errors::default();
    if shaders.is_empty() {
        error!(errors, "no shaders are attached");
        return Err(errors.log());
    }
    let stages = Stage::ALL.map(|stage| {
        let own: Vec<Rc<Shader>> =
            shaders.iter().filter(|one| one.stage == stage).cloned().collect();
        if own.is_empty() { None } else { merge(stage, own, &mut errors) }
    });
    let [vertex, control, evaluation, geometry, fragment, compute] =
        stages.each_ref().map(Option::as_ref);
    let geometry_layout = geometry.and_then(|stage| link_stages::geometry(stage, &mut errors));
    let tessellated = link_stages::tessellation(vertex, control, evaluation, &mut errors);
    if compute.is_some() && stages.iter().flatten().count() > 1 {
        error!(errors, "a compute shader is linked with shaders of other stages");
    }
    let local_size = compute.map(|stage| local_size(stage, &mut errors));
    if geometry.is_some() && vertex.is_none() {
        error!(errors, "a geometry shader is attached with no vertex shader");
    }
    if !errors.0.is_empty() {
        return Err(errors.log());
    }
    let made = evaluation.or(vertex);
    let geometry_inputs = match (made, geometry) {
        (Some(made), Some(stage)) => link_stages::geometry_inputs(made, stage, &mut errors),
        _ => Vec::new(),
    };
    // The last stage before the rasterizer.
    let last = geometry.or(made);
    let varyings = match (last, fragment) {
        (Some(last), Some(fragment)) => varyings(last, fragment, &mut errors),
        _ => Vec::new(),
    };
    let feedback = last.and_then(|stage| Feedback::of(stage, asked, &mut errors));
    // What is emitted to a stream past 0 is written to no buffer here (decisions.md A182).
    let stream = geometry.and_then(|stage| {
        stage.functions.iter().chain(&stage.subroutine_functions)
            .flat_map(|&at| &stage.function(at).streams).min()
    });
    if let Some(stream) = stream.filter(|_| feedback.is_some()) {
        error!(
            errors,
            "geometry shader: transform feedback with vertices emitted to stream {stream} is not \
             supported"
        );
    }
    let (attributes, builtin_attributes) = match vertex {
        Some(vertex) => attributes(vertex, asked, &mut errors),
        None => Default::default(),
    };
    let mut program = Program {
        attributes,
        builtin_attributes,
        uniforms: Vec::new(),
        store_words: 0,
        defaults: Vec::new(),
        varyings,
        samplers: Vec::new(),
        images: Vec::new(),
        writes_data: false,
        outputs: Vec::new(),
        blocks: Vec::new(),
        block_uniforms: Vec::new(),
        storage_blocks: Vec::new(),
        counters: Vec::new(),
        subroutines: Default::default(),
        feedback,
        local_size,
        geometry: geometry_layout,
        geometry_inputs,
        tessellated,
        stages,
    };
    program.place_uniforms(&mut errors);
    if let Some(fragment) = &program.stages[Stage::Fragment as usize] {
        program.writes_data = fragment.uses("gl_FragData");
        if program.writes_data && fragment.uses("gl_FragColor") {
            error!(errors, "fragment shader writes both gl_FragColor and gl_FragData");
        }
        program.outputs = outputs(fragment, asked, &mut errors);
    }
    program.place_blocks(&mut errors);
    program.place_storage(&mut errors);
    program.place_counters(&mut errors);
    program.check_written(&mut errors);
    for (k, stage) in program.stages.iter().enumerate() {
        if let Some(stage) = stage {
            program.subroutines[k] = subroutines(stage, &mut errors);
        }
    }
    if errors.0.is_empty() { Ok(program) } else { Err(errors.log()) }
}

/// A compute shader's work group: one of its shaders declares it, every one that does the same.
fn local_size(stage: &LinkedStage, errors: &mut Errors) -> [u32; 3] {
    let mut size = None;
    for shader in &stage.shaders {
        let said = ["local_size_x", "local_size_y", "local_size_z"]
            .map(|name| shader.input.number(name));
        if said == [None; 3] {
            continue;
        }
        let here = said.map(|one| one.unwrap_or(1));
        if size.is_some_and(|size| size != here) {
            error!(
                errors,
                "compute shader: the local size is declared differently in two shaders"
            );
        }
        size = Some(here);
    }
    let Some([x, y, z]) = size else {
        error!(errors, "compute shader: no local size is declared");
        return [1; 3];
    };
    if x * y * z > INVOCATIONS {
        error!(
            errors,
            "compute shader: a work group of {x} by {y} by {z} is more than \
             GL_MAX_COMPUTE_WORK_GROUP_INVOCATIONS ({INVOCATIONS})"
        );
    }
    [x, y, z]
}

/// Whether two shaders mean one type: a structure's by its name and its members, as each shader
/// declares its own.
pub fn same(a: &Type, b: &Type) -> bool {
    match (a, b) {
        (Type::Array(a), Type::Array(b)) => a.1 == b.1 && same(&a.0, &b.0),
        (Type::Struct(a), Type::Struct(b)) => {
            a.name == b.name
                && a.fields.len() == b.fields.len()
                && a.fields.iter().zip(&b.fields)
                    .all(|(a, b)| a.name == b.name && same(&a.ty, &b.ty))
        }
        _ => a == b,
    }
}

/// A structure's members as text: what two declarations of it share.
pub fn described(ty: &Type) -> String {
    match ty {
        Type::Struct(made) => {
            made.fields.iter().map(|field| format!("{} {};", field.ty, field.name)).collect()
        }
        _ => String::new(),
    }
}

struct Merge<'a> {
    stage: LinkedStage,
    defined: Vec<Place>,
    /// Of each of `defined`: 0 not met, 1 being visited, 2 done.
    state: Vec<u8>,
    depth: u32,
    errors: &'a mut Errors,
}

fn merge(stage: Stage, shaders: Vec<Rc<Shader>>, errors: &mut Errors) -> Option<LinkedStage> {
    let word = stage.name();
    let version = shaders.iter().map(|one| one.language.version).max()?;
    let mut defined: Vec<Place> = Vec::new();
    let mut globals: Vec<Place> = Vec::new();
    let mut structs: Vec<&Type> = Vec::new();
    for (shader, one) in shaders.iter().enumerate() {
        for (id, function) in one.functions.iter().enumerate() {
            if function.body.is_none() {
                continue;
            }
            let key = &function.key;
            if defined.iter().any(|at| shaders[at.shader].functions[at.id].key == *key) {
                error!(errors, "{word} shader: function '{key}' is defined more than once");
                continue;
            }
            defined.push(Place { shader, id });
        }
    }
    let named_main = |at: &Place| &*shaders[at.shader].functions[at.id].key == "main()";
    if !defined.iter().any(named_main) {
        error!(errors, "{word} shader: no 'main' function is defined");
        return None;
    }
    for (shader, one) in shaders.iter().enumerate() {
        for &id in &one.globals {
            let symbol = &one.symbols[id];
            let other = globals.iter().map(|at| &shaders[at.shader].symbols[at.id])
                .find(|other| other.name == symbol.name);
            match other {
                None => globals.push(Place { shader, id }),
                Some(other)
                    if other.storage != symbol.storage
                        || format!("{}", other.ty) != format!("{}", symbol.ty) =>
                {
                    error!(
                        errors,
                        "{word} shader: '{}' is declared differently in two shaders",
                        symbol.name
                    );
                }
                _ => (),
            }
        }
    }
    for one in shaders.iter().flat_map(|one| &one.structs) {
        let name = format!("{one}");
        match structs.iter().find(|other| format!("{other}") == name) {
            None => structs.push(one),
            Some(other) if described(other) != described(one) => error!(
                errors,
                "{word} shader: struct '{name}' is declared differently in two shaders"
            ),
            _ => (),
        }
    }
    let state = vec![0; defined.len()];
    let (functions, uses, subroutine_functions) = Default::default();
    let stage =
        LinkedStage { stage, functions, globals, uses, subroutine_functions, version, shaders };
    let mut merge = Merge { stage, defined, state, depth: 0, errors };
    for shader in merge.stage.shaders.clone() {
        for key in &shader.init_calls {
            merge.visit(key);
        }
        for &id in &shader.init_uses {
            merge.note(&shader.symbols[id].name);
        }
    }
    merge.visit("main()");
    let Merge { mut stage, defined, state, .. } = merge;
    let reached = defined.iter().zip(state).filter(|(_, state)| *state == 2).map(|(at, _)| *at);
    stage.subroutine_functions =
        reached.filter(|&at| !stage.function(at).subroutines.is_empty()).collect();
    Some(stage)
}

impl Merge<'_> {
    fn note(&mut self, name: &Rc<str>) {
        if !self.stage.uses(name) {
            self.stage.uses.push(name.clone());
        }
    }

    /// A function main reaches, after those it calls; a cycle is an error.
    fn visit(&mut self, key: &str) {
        let word = self.stage.stage.name();
        let Some(k) = self.defined.iter().position(|&at| &*self.stage.function(at).key == key)
        else {
            error!(self.errors, "{word} shader: function '{key}' is called and not defined");
            return;
        };
        match self.state[k] {
            0 if self.depth < super::DEPTH => self.state[k] = 1,
            0 => {
                error!(self.errors, "{word} shader: calls are nested too deeply ('{key}')");
                return;
            }
            1 => {
                error!(self.errors, "{word} shader: recursion is not allowed ('{key}')");
                return;
            }
            _ => return,
        }
        self.depth += 1;
        let at = self.defined[k];
        let shader = self.stage.shaders[at.shader].clone();
        let function = &shader.functions[at.id];
        for callee in &function.calls {
            self.visit(callee);
        }
        for &id in &function.uses {
            let symbol = &shader.symbols[id];
            self.note(&symbol.name);
            // A call through a subroutine uniform may reach every function of its type.
            let Some(ty) = &symbol.subroutine else { continue };
            for k in 0..self.defined.len() {
                let other = self.stage.function(self.defined[k]);
                if other.subroutines.contains(ty) {
                    let key = other.key.clone();
                    self.visit(&key);
                }
            }
        }
        self.depth -= 1;
        self.state[k] = 2;
        self.stage.functions.push(at);
    }
}

/// A stage's input or output as the other stage matches it.
pub struct Passed {
    /// A variable's own name, or a block member's as `Block.member`.
    pub name: String,
    pub ty: Type,
    pub path: String,
    pub used: bool,
    pub legacy: bool,
    pub interpolation: Option<Interpolation>,
    pub centroid: bool,
    pub sample: bool,
    /// A patch's, not a vertex's.
    pub patch: bool,
}

/// A stage's inputs or outputs; `each` where they are arrays by vertex, which then are told by
/// their element, `[]` in the path. An array of blocks by anything else is an error, or is
/// listed where no errors are taken.
pub fn interface(
    stage: &LinkedStage,
    side: Storage,
    each: bool,
    mut errors: Option<&mut Errors>,
) -> Vec<Passed> {
    let mut all = Vec::new();
    for (shader, symbol) in stage.globals() {
        if symbol.storage != side && symbol.storage != Storage::Varying {
            continue;
        }
        let none = Qualifiers::default();
        let own = symbol.qualifiers.as_ref().unwrap_or(&none);
        let used = stage.uses(&symbol.name);
        let block = symbol.block.map(|id| &shader.blocks[id]);
        let (ty, vertex) = match &symbol.ty {
            Type::Array(made) if each && !own.patch => (&made.0, "[]"),
            ty => (ty, ""),
        };
        let passed = |name, ty: &Type, path, q: &Qualifiers| Passed {
            name,
            ty: ty.clone(),
            path,
            used,
            legacy: symbol.storage == Storage::Varying,
            interpolation: q.interpolation.or(own.interpolation),
            centroid: q.centroid || own.centroid,
            sample: q.sample || own.sample,
            patch: own.patch,
        };
        let name = &symbol.name;
        let path = format!("g_{name}{vertex}");
        let Some(block) = block else {
            all.push(passed(format!("{name}"), ty, path, own));
            continue;
        };
        if block.instance.as_ref() != Some(name) {
            let full = format!("{}.{name}", block.name);
            all.push(passed(full, ty, path, own));
            continue;
        }
        if let Some(errors) = errors.as_deref_mut().filter(|_| symbol.ty.is_array() && !each) {
            error!(
                errors,
                "{} shader: an array of blocks '{}' is passed between stages, which this \
                 implementation does not do",
                stage.stage.name(),
                block.name
            );
            continue;
        }
        for member in &block.members {
            let full = format!("{}.{}", block.name, member.name);
            let path = format!("{path}.m_{}", member.name);
            all.push(passed(full, &member.ty, path, &member.qualifiers));
        }
    }
    all
}

/// What the stage before gives and the fragment stage reads.
fn varyings(before: &LinkedStage, fragment: &LinkedStage, errors: &mut Errors) -> Vec<Varying> {
    let given = interface(before, Storage::Out, false, Some(errors));
    let stage = before.stage.name();
    // Before 4.30 both stages say the same interpolation; from it the fragment stage's decides.
    let late = before.version.min(fragment.version) >= 430;
    let mut all = Vec::new();
    for input in interface(fragment, Storage::In, false, Some(errors)) {
        if !input.used {
            continue;
        }
        let word = if input.legacy { "varying" } else { "input" };
        let name = &input.name;
        let Some(from) = given.iter().rev().find(|one| one.name == *name) else {
            error!(
                errors,
                "fragment shader {word} '{name}' is not declared in the {stage} shader"
            );
            continue;
        };
        if !same(&from.ty, &input.ty) {
            error!(
                errors,
                "{word} '{name}' has type {} in the {stage} shader and {} in the fragment shader",
                from.ty,
                input.ty
            );
            continue;
        }
        let smooth = Interpolation::Smooth;
        let (theirs, own) =
            (from.interpolation.unwrap_or(smooth), input.interpolation.unwrap_or(smooth));
        if !late && theirs != own {
            error!(
                errors,
                "{word} '{name}' is interpolated {} in the {stage} shader and {} in the \
                 fragment shader",
                theirs.text(),
                own.text()
            );
            continue;
        }
        let whole = matches!(
            input.ty.innermost().base(),
            Some(Base::Int | Base::Uint | Base::Double)
        );
        let interpolation = if whole {
            Interpolation::Flat
        } else {
            input.interpolation.or(from.interpolation).unwrap_or(smooth)
        };
        all.push(Varying {
            from: from.path.clone(),
            to: input.path,
            interpolation,
            centroid: input.centroid,
            sample: input.sample,
            name: input.name,
            ty: input.ty,
        });
    }
    all
}

/// The attributes a vertex stage may read of the fixed pipeline's, in the order it is told.
const FIXED: [&str; 13] = [
    "gl_Vertex",
    "gl_Color",
    "gl_SecondaryColor",
    "gl_Normal",
    "gl_FogCoord",
    "gl_MultiTexCoord0",
    "gl_MultiTexCoord1",
    "gl_MultiTexCoord2",
    "gl_MultiTexCoord3",
    "gl_MultiTexCoord4",
    "gl_MultiTexCoord5",
    "gl_MultiTexCoord6",
    "gl_MultiTexCoord7",
];

/// The attribute's number a built-in one aliases.
pub fn fixed_location(name: &str) -> u32 {
    match name {
        "gl_Normal" => 2,
        "gl_Color" => 3,
        "gl_SecondaryColor" => 4,
        "gl_FogCoord" => 5,
        _ => name.strip_prefix("gl_MultiTexCoord").map_or(0, |n| 8 + n.parse().unwrap_or(0)),
    }
}

/// The locations an attribute takes, an array's for each of its elements.
pub fn slots(ty: &Type) -> u32 {
    let columns = match ty {
        Type::Array(made) => return made.1 * slots(&made.0),
        Type::Matrix { cols, .. } => *cols as u32,
        _ => 1,
    };
    columns * ty.column_slots() as u32
}

fn attributes(
    stage: &LinkedStage,
    asked: &Asked,
    errors: &mut Errors,
) -> (Vec<Attribute>, Vec<Rc<str>>) {
    let fixed: Vec<&str> = FIXED.into_iter().filter(|name| stage.uses(name)).collect();
    let active: Vec<&Symbol> =
        stage.used(Storage::Attribute).chain(stage.used(Storage::In)).collect();
    // The shader's own location wins over the program's.
    let bound = |symbol: &Symbol| {
        let asked = asked.attributes.iter().rev().find(|one| *one.0 == *symbol.name);
        symbol.layout("location").or(asked.map(|one| one.1))
    };
    let aliased = fixed.iter().fold(0u32, |mask, name| mask | 1 << fixed_location(name));
    let run = |at: u32, count: u32| ((1u64 << count) - 1 << at) as u32;
    let mut taken = 0u32;
    let mut all = Vec::new();
    for symbol in &active {
        let Some(at) = bound(symbol) else { continue };
        let count = slots(&symbol.ty);
        let name = &symbol.name;
        if at >= VERTEX_ATTRIBS || at + count > VERTEX_ATTRIBS {
            error!(errors, "attribute '{name}' is bound past the last location");
            continue;
        }
        for k in at..at + count {
            if taken & 1 << k != 0 && symbol.layout("location").is_some() {
                error!(
                    errors,
                    "attribute '{name}' is given location {k}, which another attribute has in \
                     the shader too"
                );
            }
            taken |= 1 << k;
        }
        all.push(Attribute { name: name.clone(), ty: symbol.ty.clone(), location: at });
    }
    let mut first = !fixed.contains(&"gl_Vertex");
    for symbol in active.iter().filter(|symbol| bound(symbol).is_none()) {
        let count = slots(&symbol.ty);
        let fits =
            |&at: &u32| at + count <= VERTEX_ATTRIBS && run(at, count) & (taken | aliased) == 0;
        let from = if first { 0 } else { 1 };
        first = false;
        let Some(at) = (from..VERTEX_ATTRIBS).find(fits) else {
            error!(errors, "too many vertex attributes: '{}' has no location left", symbol.name);
            continue;
        };
        taken |= run(at, count);
        all.push(Attribute {
            name: symbol.name.clone(),
            ty: symbol.ty.clone(),
            location: at,
        });
    }
    (all, fixed.into_iter().map(Rc::from).collect())
}

/// The leaves of a uniform: what has a location of its own, an array of a basic type as one.
fn leaves(
    name: String,
    ty: &Type,
    path: &mut Vec<Step>,
    each: &mut dyn FnMut(String, &[Step], &Type, u32, bool),
) {
    match ty {
        Type::Struct(made) => {
            for field in &made.fields {
                path.push(Step::Field(field.name.clone()));
                leaves(format!("{name}.{}", field.name), &field.ty, path, each);
                path.pop();
            }
        }
        Type::Array(made) => match &made.0 {
            Type::Struct(_) | Type::Array(_) => {
                for k in 0..made.1 {
                    path.push(Step::Element(k));
                    leaves(format!("{name}[{k}]"), &made.0, path, each);
                    path.pop();
                }
            }
            element => each(name, path, element, made.1, true),
        },
        _ => each(name, path, ty, 1, false),
    }
}

/// A fragment shader's own outputs and their colour numbers: those its layout places, those the
/// program does, then the lowest free in the order declared. One main never reaches takes none
/// unless its layout gives it one.
fn outputs(stage: &LinkedStage, asked: &Asked, errors: &mut Errors) -> Vec<Output> {
    let declared: Vec<&Symbol> = stage.globals().map(|(_, symbol)| symbol)
        .filter(|one| {
            one.storage == Storage::Out
                && one.block.is_none()
                && (stage.uses(&one.name) || one.layout("location").is_some())
        })
        .collect();
    let mut all: Vec<Output> = Vec::new();
    let mut taken = [0u32; 2];
    let slots = |ty: &Type| if let Type::Array(made) = ty { made.1 } else { 1 };
    let mut place = |symbol: &Symbol, location: u32, index: u32, taken: &mut [u32; 2]| {
        let count = slots(&symbol.ty);
        let end = location.saturating_add(count);
        let name = &symbol.name;
        if end > limits::DRAW_BUFFERS || index > 1 || (index == 1 && end > 1) {
            error!(
                errors,
                "fragment output '{name}' is at location {location} index {index}, past the {} \
                 draw buffers",
                limits::DRAW_BUFFERS
            );
            return;
        }
        for k in location..end {
            if taken[index as usize] & 1 << k != 0 {
                error!(
                    errors,
                    "fragment output '{name}' is at location {k}, which another output has"
                );
                return;
            }
            taken[index as usize] |= 1 << k;
        }
        all.push(Output { name: name.clone(), ty: symbol.ty.clone(), location, index });
    };
    let bound = |symbol: &Symbol| {
        let asked = asked.outputs.iter().rev().find(|one| *one.0 == *symbol.name);
        match symbol.layout("location") {
            Some(location) => Some((location, symbol.layout("index").unwrap_or(0))),
            None => asked.map(|one| (one.1, one.2)),
        }
    };
    for symbol in &declared {
        if let Some((location, index)) = bound(symbol) {
            place(symbol, location, index, &mut taken);
        }
    }
    for symbol in declared.iter().filter(|symbol| bound(symbol).is_none()) {
        let count = slots(&symbol.ty).min(31);
        let free = |&at: &u32| taken[0] & ((1 << count) - 1) << at == 0;
        let location =
            (0..limits::DRAW_BUFFERS).find(free).unwrap_or(limits::DRAW_BUFFERS);
        place(symbol, location, 0, &mut taken);
    }
    all
}

/// What two shaders' declarations of a block have in common, or the link fails.
fn shape(block: &Block) -> String {
    let mut words: Vec<&str> = block.layout.0.iter().map(|one| &*one.0).collect();
    words.sort_unstable();
    let mut text = format!("{:?}|{}|", block.arrays, words.join(","));
    for member in &block.members {
        let row = if member.qualifiers.layout.has("row_major") { " r" } else { "" };
        let _ = write!(text, "{} {}{row};", member.ty, member.name);
    }
    text
}

/// Where a block's members lie; a shared or a packed one's as std140's.
fn laid(block: &Block) -> (Laid, layout::Packing) {
    let packing = if block.layout.has("std430") {
        layout::Packing::Std430
    } else {
        layout::Packing::Std140
    };
    if let Some(laid) = &block.laid {
        return (laid.clone(), packing);
    }
    let asked = block.members.iter().map(|m| layout::Asked {
        name: &m.name,
        ty: &m.ty,
        row_major: m.qualifiers.layout.has("row_major"),
        offset: None,
        align: None,
    });
    let empty = Laid { members: Vec::new(), size: 0 };
    (layout::block(asked, layout::Packing::Std140).unwrap_or(empty), packing)
}

impl Program {
    fn each_stage(&self) -> impl Iterator<Item = &LinkedStage> {
        self.stages.iter().flatten()
    }

    fn place_uniforms(&mut self, errors: &mut Errors) {
        let mut roots: Vec<&Symbol> = Vec::new();
        for symbol in self.stages.iter().flatten().flat_map(|stage| stage.used(Storage::Uniform)) {
            // A counter is a place in a buffer, not a value in the store.
            if symbol.block.is_some() || *symbol.ty.innermost() == Type::Atomic {
                continue;
            }
            match roots.iter().find(|other| other.name == symbol.name) {
                None => roots.push(symbol),
                Some(other) if !same(&other.ty, &symbol.ty) => error!(
                    errors,
                    "uniform '{}' has a different type in the two shaders",
                    symbol.name
                ),
                _ => (),
            }
        }
        let (uniforms, samplers) = (&mut self.uniforms, &mut self.samplers);
        let (images, defaults) = (&mut self.images, &mut self.defaults);
        let mut location = 0;
        let mut words = 0;
        for symbol in roots {
            let name = format!("{}", symbol.name);
            // How much of its first value the leaves before have.
            let mut given = 0;
            let first = symbol.initializer.as_ref().and_then(|made| made.leaves());
            leaves(name, &symbol.ty, &mut Vec::new(), &mut |base, path, ty, size, array| {
                let uniform = uniforms.len();
                let sampler = samplers.len() as u32;
                // A subroutine uniform's type is void: it takes a location and no word.
                let element = if ty.holds_opaque() { 1 } else { ty.components() as u32 };
                let none = Qualifiers::default();
                let q = symbol.qualifiers.as_ref().unwrap_or(&none);
                let binding = q.layout.number("binding");
                match ty {
                    Type::Sampler(texture) => samplers.extend((0..size).map(|element| Sampler {
                        uniform,
                        element,
                        texture: *texture,
                        binding: binding.map(|first| first + element),
                    })),
                    Type::Image(texture) => {
                        let format = q.layout.0.iter().map(|one| &one.0)
                            .find(|word| image_format(word).is_some());
                        images.extend((0..size).map(|element| Image {
                            uniform,
                            element,
                            texture: *texture,
                            format: format.cloned().unwrap_or("".into()),
                            binding: binding.unwrap_or(0) + element,
                            memory: q.memory,
                        }));
                    }
                    _ => (),
                }
                if let Some(all) = &first {
                    let float = matches!(ty.base(), Some(Base::Float | Base::Double));
                    let own = all.iter().skip(given).take((element * size) as usize);
                    given += (element * size) as usize;
                    for (k, &value) in own.enumerate() {
                        let bits =
                            if float { (value as f32).to_bits() } else { fold::to_bits(value) };
                        defaults.push((words + k as u32, bits));
                    }
                }
                uniforms.push(Uniform {
                    base,
                    array,
                    root: symbol.name.clone(),
                    path: path.to_vec(),
                    ty: ty.clone(),
                    size,
                    location,
                    offset: words,
                    words: element,
                    sampler,
                });
                location += size;
                words += element * size;
            });
        }
        self.store_words = words;
        // An image's or a sampler's default is its `layout(binding)`.
        for image in &self.images {
            let at = self.uniforms[image.uniform].offset + image.element;
            self.defaults.push((at, image.binding));
        }
        for sampler in &self.samplers {
            let Some(unit) = sampler.binding else { continue };
            let at = self.uniforms[sampler.uniform].offset + sampler.element;
            self.defaults.push((at, unit));
        }
        if self.samplers.len() > SAMPLERS {
            error!(errors, "too many samplers: {}, at most {SAMPLERS}", self.samplers.len());
        }
    }

    /// The stages for what each reads of a kind, then again for what it declares alone: that comes
    /// last, is of no stage, and nothing of it is refused.
    fn listing(&self) -> impl Iterator<Item = (bool, &LinkedStage)> {
        [false, true].into_iter().flat_map(|idle| self.each_stage().map(move |one| (idle, one)))
    }

    /// The uniform blocks the stages read, one each however many stages declare it.
    fn place_blocks(&mut self, errors: &mut Errors) {
        let mut blocks: Vec<ActiveBlock> = Vec::new();
        let mut uniforms = Vec::new();
        let mut known: Vec<(&Block, usize)> = Vec::new();
        for (idle, stage) in self.listing() {
            let word = stage.stage.name();
            let read = stage.blocks(Storage::Uniform, idle);
            if !idle && count(&read) > BLOCKS_PER_STAGE {
                error!(errors, "{word} shader: more than {BLOCKS_PER_STAGE} uniform blocks");
            }
            for block in read {
                let name = &block.name;
                if let Some((other, first)) = known.iter().find(|one| one.0.name == *name) {
                    if idle {
                        continue;
                    }
                    if shape(other) != shape(block) {
                        error!(
                            errors,
                            "uniform block '{name}' is declared differently in two shaders"
                        );
                        continue;
                    }
                    for one in &mut blocks[*first..*first + count(&[other])] {
                        one.stages |= 1 << stage.stage as u8;
                    }
                    continue;
                }
                let (laid, packing) = laid(block);
                if idle && laid.size > BLOCK_BYTES {
                    continue;
                }
                if laid.size > BLOCK_BYTES {
                    error!(
                        errors,
                        "uniform block '{name}' takes {} bytes, more than {BLOCK_BYTES}",
                        laid.size
                    );
                    continue;
                }
                let first = blocks.len();
                known.push((block, first));
                let prefix = match block.instance {
                    Some(_) => format!("{name}."),
                    None => String::new(),
                };
                for member in &laid.members {
                    let name = format!("{prefix}{}", member.name);
                    let (at, row) = (member.offset, member.place.row_major);
                    variables(name, &member.ty, at, row, packing, first as u32, &mut uniforms);
                }
                push_blocks(&mut blocks, block, laid, packing, if idle { 0 } else { 1 << stage.stage as u8 });
            }
        }
        if blocks.iter().filter(|one| one.stages != 0).count() > BLOCKS {
            error!(errors, "more than {BLOCKS} uniform blocks");
        }
        self.blocks = blocks;
        self.block_uniforms = uniforms;
    }

    fn place_storage(&mut self, errors: &mut Errors) {
        let mut blocks: Vec<ActiveBlock> = Vec::new();
        let mut known: Vec<(&Block, usize)> = Vec::new();
        for (idle, stage) in self.listing() {
            let word = stage.stage.name();
            let read = stage.blocks(Storage::Buffer, idle);
            if read.is_empty() {
                continue;
            }
            if !idle && !matches!(stage.stage, Stage::Fragment | Stage::Compute) {
                error!(
                    errors,
                    "{word} shader: a shader storage block is used where this implementation \
                     has none (GL_MAX_*_SHADER_STORAGE_BLOCKS is 0 there)"
                );
                continue;
            }
            if !idle && count(&read) > STORAGE_BLOCKS {
                error!(errors, "{word} shader: more than {STORAGE_BLOCKS} shader storage blocks");
            }
            for block in read {
                let name = &block.name;
                if let Some((other, first)) = known.iter().find(|one| one.0.name == *name) {
                    if idle {
                        continue;
                    }
                    if shape(other) != shape(block) {
                        error!(
                            errors,
                            "shader storage block '{name}' is declared differently in two shaders"
                        );
                        continue;
                    }
                    for one in &mut blocks[*first..*first + count(&[other])] {
                        one.stages |= 1 << stage.stage as u8;
                    }
                    continue;
                }
                let (mut laid, packing) = laid(block);
                if let Some(last) = laid.members.last() {
                    if matches!(&last.ty, Type::Array(made) if made.1 == 0) {
                        laid.size = last.offset;
                    }
                }
                known.push((block, blocks.len()));
                push_blocks(&mut blocks, block, laid, packing, if idle { 0 } else { 1 << stage.stage as u8 });
            }
        }
        if blocks.iter().filter(|one| one.stages != 0).count() > STORAGE_BLOCKS {
            error!(errors, "more than {STORAGE_BLOCKS} shader storage blocks in a program");
        }
        self.storage_blocks = blocks;
    }

    fn place_counters(&mut self, errors: &mut Errors) {
        let mut all: Vec<Counter> = Vec::new();
        for stage in self.each_stage() {
            let word = stage.stage.name();
            // The next free offset of each binding, in the order declared.
            let mut next: Vec<(u32, u32)> = Vec::new();
            let mut here = 0;
            for (_, symbol) in stage.globals() {
                if symbol.storage != Storage::Uniform || *symbol.ty.innermost() != Type::Atomic {
                    continue;
                }
                let name = &symbol.name;
                let binding = symbol.layout("binding").unwrap_or(0);
                let after = next.iter().rev().find(|one| one.0 == binding).map_or(0, |one| one.1);
                let offset = symbol.layout("offset").unwrap_or(after);
                let count = if let Type::Array(made) = &symbol.ty { made.1 } else { 1 };
                let end = offset.saturating_add(4 * count);
                next.push((binding, end));
                if !stage.uses(name) {
                    continue;
                }
                if !matches!(stage.stage, Stage::Fragment | Stage::Compute) {
                    error!(
                        errors,
                        "{word} shader: an atomic counter is used where this implementation has \
                         none (GL_MAX_*_ATOMIC_COUNTERS is 0 there)"
                    );
                    continue;
                }
                if binding >= 1 || offset % 4 != 0 {
                    error!(
                        errors,
                        "atomic counter '{name}': binding {binding} offset {offset} is past \
                         GL_MAX_ATOMIC_COUNTER_BUFFER_BINDINGS or not a multiple of 4"
                    );
                    continue;
                }
                here += count;
                let bit = 1 << stage.stage as u8;
                if let Some(known) = all.iter_mut().find(|one| one.name == *name) {
                    if (known.binding, known.offset, known.count) != (binding, offset, count) {
                        error!(
                            errors,
                            "atomic counter '{name}' is declared differently in two shaders"
                        );
                    }
                    known.stages |= bit;
                    continue;
                }
                if all.iter().any(|one| {
                    one.binding == binding
                        && one.offset < end
                        && offset < one.offset + 4 * one.count
                }) {
                    error!(errors, "atomic counter '{name}' overlaps another on binding {binding}");
                }
                all.push(Counter { name: name.clone(), binding, offset, count, stages: bit });
            }
            if here > COUNTERS {
                error!(errors, "{word} shader: more than {COUNTERS} atomic counters");
            }
        }
        self.counters = all;
    }

    /// What a stage may bind of what it writes: images and storage buffers in the fragment and
    /// compute stages alone, as many as WebGPU binds.
    fn check_written(&self, errors: &mut Errors) {
        for stage in self.each_stage() {
            let word = stage.stage.name();
            let named = self.images.iter()
                .filter(|image| stage.uses(&self.uniforms[image.uniform].root))
                .count();
            let writes = matches!(stage.stage, Stage::Fragment | Stage::Compute);
            if named > 0 && !writes {
                error!(
                    errors,
                    "{word} shader: an image is used where this implementation has none \
                     (GL_MAX_*_IMAGE_UNIFORMS is 0 there)"
                );
            }
            if named > IMAGES {
                error!(errors, "{word} shader: more than {IMAGES} image uniforms");
            }
        }
        for stage in self.each_stage() {
            let bit = 1 << stage.stage as u8;
            let blocks = self.storage_blocks.iter().filter(|one| one.stages & bit != 0).count();
            let counters = self.counters.iter().any(|one| one.stages & bit != 0) as usize;
            if blocks + counters > STORAGE_BLOCKS {
                error!(
                    errors,
                    "{} shader: {} storage blocks and atomic counter buffers, more than the \
                     {STORAGE_BLOCKS} a stage binds",
                    stage.stage.name(),
                    blocks + counters
                );
            }
        }
    }
}

/// How many blocks a list names, an array of them each of its elements.
fn count(blocks: &[&Block]) -> usize {
    blocks.iter().map(|one| one.arrays.first().copied().unwrap_or(1) as usize).sum()
}

fn push_blocks(
    into: &mut Vec<ActiveBlock>,
    block: &Block,
    laid: Laid,
    packing: layout::Packing,
    stages: Stages,
) {
    let name = &block.name;
    let binding = block.layout.number("binding");
    for element in 0..block.arrays.first().copied().unwrap_or(1) {
        into.push(ActiveBlock {
            name: if block.arrays.is_empty() {
                format!("{name}")
            } else {
                format!("{name}[{element}]")
            },
            block: name.clone(),
            element,
            instance: block.instance.clone(),
            size: laid.size,
            packing,
            members: laid.members.clone(),
            stages,
            binding: binding.map_or(0, |at| at + element),
        });
    }
}

/// The active variables of a block's member as a program lists them (section 7.3.1.1).
pub fn variables(
    name: String,
    ty: &Type,
    offset: u32,
    row_major: bool,
    packing: layout::Packing,
    block: u32,
    into: &mut Vec<BlockUniform>,
) {
    if let Type::Struct(made) = ty {
        for m in layout::struct_members(made, packing, row_major) {
            let name = format!("{name}.{}", m.name);
            variables(name, &m.ty, offset + m.offset, row_major, packing, block, into);
        }
        return;
    }
    let place = layout::type_place(ty, packing, row_major);
    let (leaf, size, name) = match ty {
        Type::Array(made) if matches!(made.0, Type::Struct(_) | Type::Array(_)) => {
            for k in 0..made.1.max(1) {
                let at = offset + k * place.array_stride;
                variables(format!("{name}[{k}]"), &made.0, at, row_major, packing, block, into);
            }
            return;
        }
        Type::Array(made) => (&made.0, made.1, format!("{name}[0]")),
        _ => (ty, 1, name),
    };
    into.push(BlockUniform {
        name,
        ty: leaf.clone(),
        size,
        block,
        offset,
        array_stride: place.array_stride,
        matrix_stride: place.matrix_stride,
        row_major: matches!(leaf, Type::Matrix { .. }) && row_major,
    });
}

/// Numbers for a stage's subroutine functions and uniforms: those their layouts give first,
/// then the lowest free in order.
fn numbered(
    word: &str,
    what: &str,
    items: &[(&Rc<str>, Option<u32>)],
    most: u32,
    errors: &mut Errors,
) -> Vec<u32> {
    let mut taken: Vec<u32> = Vec::new();
    for (name, given) in items {
        let Some(given) = *given else { continue };
        if taken.contains(&given) || given >= most {
            error!(
                errors,
                "{word} shader: {what} {given} of '{name}' is taken or past the last ({most})"
            );
        }
        taken.push(given);
    }
    let mut next = 0;
    items.iter().map(|(_, given)| given.unwrap_or_else(|| {
        while taken.contains(&next) {
            next += 1;
        }
        if next >= most {
            error!(errors, "{word} shader: more {what}s than the {most} there are");
        }
        taken.push(next);
        next
    })).collect()
}

fn subroutines(stage: &LinkedStage, errors: &mut Errors) -> Subroutines {
    let word = stage.stage.name();
    let functions: Vec<&Function> =
        stage.subroutine_functions.iter().map(|&at| stage.function(at)).collect();
    let uniforms: Vec<&Symbol> =
        stage.used(Storage::Uniform).filter(|one| one.subroutine.is_some()).collect();
    let asked: Vec<_> = functions.iter().map(|one| (&one.name, one.subroutine_index)).collect();
    let indices = numbered(word, "subroutine index", &asked, SUBROUTINES, errors);
    let asked: Vec<_> = uniforms.iter().map(|one| (&one.name, one.layout("location"))).collect();
    let what = "subroutine uniform location";
    let locations = numbered(word, what, &asked, SUBROUTINE_LOCATIONS, errors);
    let uniforms = uniforms.iter().zip(&locations).map(|(one, &location)| SubroutineUniform {
        name: one.name.clone(),
        location,
        compatible: functions.iter().zip(&indices)
            .filter(|(f, _)| one.subroutine.as_ref().is_some_and(|ty| f.subroutines.contains(ty)))
            .map(|(_, &index)| index)
            .collect(),
    });
    Subroutines {
        uniforms: uniforms.collect(),
        functions: functions.iter().zip(&indices)
            .map(|(one, &index)| (one.name.clone(), one.key.clone(), index))
            .collect(),
        locations: locations.iter().map(|at| at + 1).max().unwrap_or(0),
    }
}
