/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Shader and program objects of OpenGL, over the shading language of `../shader-language`. What
//! is here lies on the run's heap (`heap.rs`), which the contexts of a run share, as they share
//! the objects: nothing of it may point into one instance's own data.
use super::*;
use alloc::{boxed::Box, collections::BTreeMap, format, rc::Rc, string::String, vec, vec::Vec};
use core::cell::UnsafeCell;
use shader_language::builtins::limits;
use shader_language::link::{self, Asked, Program};
use shader_language::preprocess::VERSIONS;
use shader_language::shader::Shader;
use shader_language::{spirv, spirv_lift};
use shader_language::versions::Stage;
use shader_language::wgsl::passed;

#[path = "glsl_reflection.rs"]
mod reflection;
#[path = "glsl_uniforms.rs"]
mod uniforms;
#[path = "glsl_compute.rs"]
mod compute;
#[path = "glsl_kept.rs"]
mod kept;
#[path = "glsl_capture.rs"]
mod capture;
#[path = "glsl_geometry.rs"]
mod geometry;
#[path = "glsl_keep.rs"]
mod keep;
pub use keep::{makes, recall, wanted};
#[path = "glsl_tessellation.rs"]
mod tessellation;
pub use tessellation::{asked, first_room, ASKED};
pub use capture::{capture, write as write_capture, NUMBERS, SCRATCH};
pub use geometry::{accepts, fields, made, made_by_tessellator, order, routes, spread, through, vertex_fields, write_fixed};
pub use kept::{bind_kept, kept, ready_kept, words, Kept, MOST};
pub use reflection::glsl_choose_subroutines;
pub use uniforms::{command, fill, glsl_write, lead, lose, refuse, state, Derived, Layout, WRITTEN};

pub(super) const TABLE: usize = 5845;
pub const CURRENT: usize = 5846;
/// The `Running` of the program in use.
pub(super) const RUNNING: usize = 5847;
pub(super) const OBJECTS: usize = 5848;

const VERTEX: u32 = 0x8b31;
const FRAGMENT: u32 = 0x8b30;
const COMPUTE: u32 = 0x91b9;
const GEOMETRY: u32 = 0x8dd9;
const CONTROL: u32 = 0x8e88;
const EVALUATION: u32 = 0x8e87;
const PROGRAM: u32 = 0x8b40;
/// What a name has to be: either kind is 0.
const SH: u32 = 1;
const PR: u32 = 2;

const ENUM: u32 = 0x500;
const VALUE: u32 = 0x501;
const OP: u32 = 0x502;
const MEMORY: u32 = 0x505;

pub(super) const UNIFORM_COMPONENTS: usize = 1024;
pub(super) const BLOCKS_PER_STAGE: usize = 10;
pub(super) const COMBINED_BLOCKS: usize = 2 * BLOCKS_PER_STAGE;
pub(super) const BLOCK_BYTES: usize = 16384;
const PIPELINE_LIMIT: usize = 1 << 20; // as many as are named at once
/// A shader's text is not copied past this.
const SOURCE_BYTES: i32 = 1 << 24;

/// The stages of a graphics program drawn here, in the order of a program pipeline's.
const DRAWN: [Stage; 2] = [Stage::Vertex, Stage::Fragment];

/// The objects a share group has, by their names.
struct Objects {
    names: Vec<Option<Box<Object>>>,
    /// What each executable was linked from, by its number: a context's pipelines on the GPU are
    /// known by that, so one made anew of the same texts has those of the one before.
    serials: BTreeMap<u64, u32>,
}

/// What an executable is made of, as a number: each part by its length too, so that none runs into
/// the next.
struct Made(u64);

impl Made {
    fn of(what: u8) -> Made { Made(0xcbf2_9ce4_8422_2325).and(&[what]) }
    fn and(self, bytes: &[u8]) -> Made {
        let length = (bytes.len() as u32).to_le_bytes();
        Made(length.iter().chain(bytes).fold(self.0, |hash, &byte|
            (hash ^ byte as u64).wrapping_mul(0x0100_0000_01b3)))
    }
    fn word(self, word: u64) -> Made { self.and(&word.to_le_bytes()) }
}

#[derive(Default)]
struct Object {
    kind: u32,
    deleted: bool,
    /// The programs a shader is attached to, or the contexts that use a program.
    refs: u32,
    log: String,

    source: Vec<u8>,
    lengths: Vec<usize>,
    spirv: Option<Rc<spirv::Module>>,
    compiled: Option<Rc<Shader>>,
    /// What that was compiled from (`Made`).
    text: u64,

    attached: Vec<u32>,
    attributes: Vec<(String, u32)>,
    outputs: Vec<(String, u32, u32)>,
    feedback: Vec<String>,
    separate: bool,
    linked: bool,
    valid: bool,
    retrievable: bool,
    separable: bool,
    running: Option<Rc<Running>>,
}

/// What a program linked last. Contexts and pipelines hold it, so that it outlives the program's
/// name, and a new link is theirs at once.
struct Running {
    program: u32,
    exe: UnsafeCell<Option<Box<Executable>>>,
}

impl Running {
    /// The one executable of a thread's contexts: no two calls hold it.
    #[allow(clippy::mut_from_ref)]
    fn exe(&self) -> Option<&mut Executable> {
        unsafe { (*self.exe.get()).as_deref_mut() }
    }
}

pub struct Executable {
    serial: u32,
    /// What it was linked from (`Made`), which every run knows it by; 0 for stages a pipeline put
    /// together.
    made_of: u64,
    /// Whether its fragment stage is passed a value flat.
    flat: bool,
    /// What the passes before the draw at hand made for it, in the order it has them.
    made: Vec<[u32; 3]>,
    pub linked: Program,
    /// Whether its vertex stage reads gl_FogCoord, which is asked at each vertex of glBegin's.
    fog: bool,
    /// The values of its uniforms, as `Program` lays them out.
    values: Vec<u32>,
    /// The binding points of its uniform and storage blocks.
    blocks: Vec<u32>,
    storage: Vec<u32>,
    /// What glUniformSubroutinesuiv chose of each stage, by location.
    choices: [Option<Vec<u32>>; 6],
    /// What a draw gives it, known once its text was written.
    pub layout: Option<Layout>,
}

impl Executable {
    fn of(linked: Program, serial: u32) -> Box<Executable> {
        let mut values = vec![0; linked.store_words as usize];
        for &(at, bits) in &linked.defaults {
            values[at as usize] = bits;
        }
        Box::new(Executable {
            serial,
            made_of: 0,
            fog: linked.builtin_attributes.iter().any(|name| &**name == "gl_FogCoord"),
            values,
            blocks: linked.blocks.iter().map(|one| one.binding).collect(),
            storage: linked.storage_blocks.iter().map(|one| one.binding).collect(),
            choices: Default::default(),
            layout: None,
            flat: passed(&linked, false, false).iter().any(|one| one.interpolate.contains("flat")),
            made: Vec::new(),
            linked,
        })
    }

    pub fn has(&self, stage: Stage) -> bool {
        self.linked.stage(stage).is_some()
    }

    pub fn reads(&self, stage: Stage, name: &str) -> bool {
        self.linked.stage(stage).is_some_and(|one| one.uses(name))
    }

    /// The image unit of a sampler by its place in the program.
    pub fn unit(&self, sampler: usize) -> usize {
        let one = &self.linked.samplers[sampler];
        self.values[(self.linked.uniforms[one.uniform].offset + one.element) as usize] as usize
    }

    /// Two samplers of different types on one unit is the one thing the state can make invalid
    /// (section 2.15.4).
    fn valid_samplers(&self) -> bool {
        let all = &self.linked.samplers;
        (0..all.len()).all(|k| {
            (0..k).all(|j| {
                let (a, b) = (&all[j].texture, &all[k].texture);
                self.unit(j) != self.unit(k) || (a.dim, a.shadow) == (b.dim, b.shadow)
            })
        })
    }

    /// The index of the function a subroutine uniform calls: the one chosen, else the first.
    fn chosen(&self, stage: Stage, one: &link::SubroutineUniform) -> Option<u32> {
        let chosen = self.choices[stage as usize].as_ref().map(|all| all[one.location as usize]);
        chosen.or(one.compatible.first().copied())
    }

    pub fn implementation(&self, stage: Stage, uniform: &str) -> Option<Rc<str>> {
        let table = &self.linked.subroutines[stage as usize];
        let one = table.uniforms.iter().find(|one| &*one.name == uniform)?;
        let index = self.chosen(stage, one)?;
        table.functions.iter().find(|f| f.2 == index).map(|f| f.1.clone())
    }
}

/// A context's program pipelines (4.1), and the one bound.
struct Table {
    names: Vec<Option<Box<Pipeline>>>,
    bound: usize,
}

#[derive(Default)]
struct Pipeline {
    /// A name only reserved is not yet one of a pipeline.
    created: bool,
    active: Option<Rc<Running>>,
    stages: [Option<Rc<Running>>; 2],
    combined: Option<Combined>,
    validated: bool,
    log: String,
}

/// A pipeline's stages linked together, and what of each stage's program that takes.
struct Combined {
    exe: Box<Executable>,
    /// The links its stages had then.
    of: [u32; 2],
    values: Vec<Given>,
    points: Vec<Given>,
}

fn enter(s: &mut State) -> bool {
    if s[immediate::ACTIVE] != 0 {
        fail(s, OP);
        return false;
    }
    true
}

/// A file's bytes as text, each a character: what a program gives need not be UTF-8.
fn text(bytes: &[u8]) -> String {
    bytes.iter().map(|&b| b as char).collect()
}

unsafe fn input<'a>(at: *const u8, bytes: usize) -> &'a [u8] {
    core::slice::from_raw_parts(at, bytes)
}

fn told(log: &str, out: *mut u8) -> i32 {
    let mut n = 0;
    for c in log.chars() {
        unsafe { *out.add(n) = c as u8 };
        n += 1;
    }
    n as i32
}

// Names of objects.

unsafe fn objects(s: &State) -> Option<&mut Objects> {
    (texture::word(s, OBJECTS) as *mut Objects).as_mut()
}

unsafe fn object<'a>(s: &State, id: u32) -> Option<&'a mut Object> {
    let all = (texture::word(s, OBJECTS) as *mut Objects).as_mut()?;
    all.names.get_mut(id as usize)?.as_deref_mut()
}

unsafe fn lookup<'a>(s: &mut State, id: u32, kind: u32) -> Option<&'a mut Object> {
    if !enter(s) {
        return None;
    }
    let Some(found) = object(s, id) else {
        fail(s, VALUE);
        return None;
    };
    if kind != 0 && (found.kind == PROGRAM) != (kind == PR) {
        fail(s, OP);
        return None;
    }
    Some(found)
}

/// A program linked, or INVALID_OPERATION.
unsafe fn linked<'a>(s: &mut State, id: u32) -> Option<&'a mut Executable> {
    let program = lookup(s, id, PR)?;
    let exe = program.executable().filter(|_| program.linked);
    if exe.is_none() {
        fail(s, OP);
    }
    exe
}

impl Object {
    /// What linked last, a failed link later or not.
    fn executable<'a>(&self) -> Option<&'a mut Executable> {
        let running = Rc::as_ptr(self.running.as_ref()?);
        unsafe { (*running).exe() }
    }
}

/// Lets a deleted object go as its last user does.
unsafe fn release(s: &State, id: u32) {
    let Some(one) = object(s, id) else { return };
    if !one.deleted || one.refs != 0 {
        return;
    }
    for shader in core::mem::take(&mut one.attached) {
        if let Some(shader) = object(s, shader) {
            shader.refs -= 1;
        }
        release(s, shader);
    }
    if let Some(all) = objects(s) {
        all.names[id as usize] = None;
    }
}

pub(super) unsafe fn release_directory(s: &mut State) {
    let all = core::mem::take(texture::field(s, OBJECTS)) as *mut Objects;
    if !all.is_null() {
        drop(Box::from_raw(all));
    }
}

#[no_mangle]
pub unsafe extern "C" fn release_glsl(s: &mut State) {
    make_current(s, 0, None);
    let table = core::mem::take(&mut s[TABLE]) as *mut Table;
    if !table.is_null() {
        drop(Box::from_raw(table));
    }
    // A group's go with its last member (`texture::leave_group`), which may never have had a
    // drawable or a device.
    if s[OBJECTS] != 0 {
        release_directory(s);
    }
}

#[no_mangle]
pub unsafe extern "C" fn glsl_create(s: &mut State, program: bool, kind: u32) -> u32 {
    if !enter(s) {
        return 0;
    }
    if !program && !matches!(kind, VERTEX | FRAGMENT | COMPUTE | GEOMETRY | CONTROL | EVALUATION) {
        fail(s, ENUM);
        return 0;
    }
    if objects(s).is_none() {
        // Zero is no name.
        let all = Box::new(Objects { names: vec![None], serials: BTreeMap::new() });
        *texture::field(s, OBJECTS) = Box::into_raw(all) as u32;
    }
    let Some(all) = objects(s) else { return 0 };
    let made = Box::new(Object { kind: if program { PROGRAM } else { kind }, ..Object::default() });
    let free = all.names.iter().skip(1).position(Option::is_none).map(|k| k + 1);
    let id = free.unwrap_or(all.names.len());
    match free {
        Some(id) => all.names[id] = Some(made),
        None => all.names.push(Some(made)),
    }
    texture::mark_group_used(s);
    id as u32
}

#[no_mangle]
pub unsafe extern "C" fn glsl_is(s: &mut State, id: u32, program: bool) -> bool {
    enter(s) && object(s, id).is_some_and(|one| (one.kind == PROGRAM) == program)
}

#[no_mangle]
pub unsafe extern "C" fn glsl_delete(s: &mut State, id: u32, kind: u32) {
    if !enter(s) || id == 0 {
        return;
    }
    if let Some(one) = lookup(s, id, kind) {
        one.deleted = true;
        release(s, id);
    }
}

#[no_mangle]
pub unsafe extern "C" fn glsl_attach(s: &mut State, id: u32, shader: u32, detach: bool) {
    let Some(program) = lookup(s, id, PR) else { return };
    let Some(one) = lookup(s, shader, SH) else { return };
    let found = program.attached.iter().position(|&k| k == shader);
    match (found, detach) {
        (Some(at), true) => {
            program.attached.remove(at);
            one.refs -= 1;
            release(s, shader);
        }
        (None, false) => {
            program.attached.push(shader);
            one.refs += 1;
        }
        _ => {
            fail(s, OP);
        }
    }
}

// Shaders.

/// The text of a shader: `strings` lengths and then the strings, `n` bytes of them, none for a
/// negative `n`.
#[no_mangle]
pub unsafe extern "C" fn glsl_source(
    s: &mut State, id: u32, at: *const u32, strings: usize, n: i32,
) {
    if n < 0 {
        fail(s, VALUE);
        return;
    }
    let Some(one) = lookup(s, id, SH) else { return };
    if n > SOURCE_BYTES {
        fail(s, MEMORY);
        return;
    }
    one.lengths = (0..strings).map(|k| *at.add(k) as usize).collect();
    one.source = input(at.add(strings).cast(), n as usize).to_vec();
    one.spirv = None;
}

#[no_mangle]
pub unsafe extern "C" fn glsl_compile(s: &mut State, id: u32) {
    let Some(one) = lookup(s, id, SH) else { return };
    if one.spirv.is_some() {
        // One of SPIR-V is specialized, never compiled (4.6 section 7.1).
        fail(s, OP);
        return;
    }
    let mut lengths = Vec::new();
    let mut source = String::new();
    let mut at = 0;
    for &n in &one.lengths {
        let before = source.len();
        source.push_str(&text(&one.source[at..at + n]));
        lengths.push(source.len() - before);
        at += n;
    }
    one.compile(&source, &lengths);
}

impl Object {
    fn stage(&self) -> Stage {
        match self.kind {
            VERTEX => Stage::Vertex,
            FRAGMENT => Stage::Fragment,
            GEOMETRY => Stage::Geometry,
            CONTROL => Stage::TessControl,
            EVALUATION => Stage::TessEvaluation,
            _ => Stage::Compute,
        }
    }

    fn compile(&mut self, source: &str, lengths: &[usize]) {
        let made = shader_language::compile(source, lengths, self.stage(), &VERSIONS);
        self.log = made.log;
        self.compiled = made.shader.map(Rc::new);
        self.text = lengths.iter().fold(Made::of(self.spirv.is_some() as u8).word(self.kind as u64)
            .and(source.as_bytes()), |made, &length| made.word(length as u64)).0;
    }
}

#[no_mangle]
pub unsafe extern "C" fn glsl_shader_binary(
    s: &mut State, ids: *const u32, count: usize, format: u32, length: i32, bytes: usize,
) {
    if !enter(s) {
        return;
    }
    if length < 0 || format != 0x9551 {
        fail(s, if length < 0 { VALUE } else { ENUM });
        return;
    }
    let names = core::slice::from_raw_parts(ids, count);
    if names.iter().any(|&id| lookup(s, id, SH).is_none()) {
        return;
    }
    let words = core::slice::from_raw_parts(ids.add(count), bytes / 4);
    let Some(module) = spirv::read(words).filter(|_| bytes % 4 == 0) else {
        fail(s, VALUE);
        return;
    };
    let module = Rc::new(module);
    for &id in names {
        if let Some(one) = object(s, id) {
            one.spirv = Some(module.clone());
            one.source = Vec::new();
            one.lengths = Vec::new();
            one.compiled = None;
            one.log = String::new();
        }
    }
}

/// The entry point's name after `count` constants' numbers and as many values.
#[no_mangle]
pub unsafe extern "C" fn glsl_specialize(
    s: &mut State, id: u32, at: *const u32, count: usize, bytes: usize,
) {
    let Some(one) = lookup(s, id, SH) else { return };
    let Some(module) = one.spirv.clone().filter(|_| one.compiled.is_none()) else {
        fail(s, OP);
        return;
    };
    let given: Vec<(u32, u32)> = core::slice::from_raw_parts(at, count).iter().copied()
        .zip(core::slice::from_raw_parts(at.add(count), count).iter().copied()).collect();
    let name = input(at.add(2 * count).cast(), bytes);
    let named = || module.entries.iter().filter(|one| one.name.as_bytes() == name);
    let stage = one.stage();
    let Some(entry) = named().find(|one| one.model == spirv_lift::model_of(stage)) else {
        let error = if named().next().is_none() { VALUE } else { OP };
        fail(s, error);
        return;
    };
    if given.iter().any(|one| !module.specializes(one.0)) {
        fail(s, VALUE);
        return;
    }
    match spirv_lift::lift(&module, entry, stage, &given) {
        Ok(source) => {
            one.compile(&source, &[source.len()]);
            if one.compiled.is_none() {
                one.log = format!("ERROR: SPIR-V: the shader written from the module did not \
                    compile:\n{}", one.log);
            }
        }
        Err(message) => one.log = format!("ERROR: SPIR-V: {message}\n"),
    }
}

// Programs.

#[no_mangle]
pub unsafe extern "C" fn glsl_bind(s: &mut State, id: u32, index: u32, at: *const u8, n: usize) {
    let Some(program) = lookup(s, id, PR) else { return };
    if index >= link::VERTEX_ATTRIBS {
        fail(s, VALUE);
        return;
    }
    let name = text(input(at, n));
    if name.starts_with("gl_") {
        fail(s, OP);
        return;
    }
    program.attributes.push((name, index));
}

#[no_mangle]
pub unsafe extern "C" fn glsl_bind_frag(
    s: &mut State, id: u32, location: u32, index: u32, at: *const u8, n: usize,
) {
    let Some(program) = lookup(s, id, PR) else { return };
    if location >= limits::DRAW_BUFFERS || index > 1 || (index == 1 && location != 0) {
        fail(s, VALUE);
        return;
    }
    let name = text(input(at, n));
    if name.starts_with("gl_") {
        fail(s, OP);
        return;
    }
    program.outputs.push((name, location, index));
}

/// The names transform feedback is to capture, each with a zero after it.
#[no_mangle]
pub unsafe extern "C" fn glsl_feedback(
    s: &mut State, id: u32, mode: u32, count: usize, at: *const u8, bytes: usize,
) {
    let Some(program) = lookup(s, id, PR) else { return };
    if !matches!(mode, reflection::INTERLEAVED | reflection::SEPARATE) {
        fail(s, ENUM);
        return;
    }
    let separate = mode == reflection::SEPARATE;
    if separate && count > 4 {
        fail(s, VALUE);
        return;
    }
    program.separate = separate;
    program.feedback = input(at, bytes).split(|&b| b == 0).take(count).map(text).collect();
}

fn named(made: u64) -> String { format!("g{made:016x}") }

/// The program in use by the name every run has for it (`named_text.rs`).
pub fn name_of(s: &State) -> Option<String> {
    current(s)?.exe().filter(|exe| exe.made_of != 0).map(|exe| named(exe.made_of))
}

fn choice(stage: Stage, location: u32) -> u32 { named_text::CHOICES + stage as u32 * 64 + location }

/// What the text depends on of a program in use and no link says: each sampler's unit, and the
/// function each subroutine uniform has, by stage and location.
pub fn named_choices(s: &State, put: &mut impl FnMut(u32, u32)) {
    let Some(exe) = active(s).filter(|_| running(s)) else { return };
    for k in 0..exe.linked.samplers.len() { put(named_text::SAMPLERS + k as u32, exe.unit(k) as u32); }
    for (stage, ..) in WRITTEN {
        for one in &exe.linked.subroutines[stage as usize].uniforms {
            put(choice(stage, one.location as u32), exe.chosen(stage, one).unwrap_or(0));
        }
    }
}

/// A program's values and choices before a name's were set in it.
pub struct Was {
    exe: *mut Executable,
    values: Vec<(usize, u32)>,
    choices: [Option<Vec<u32>>; 6],
}

impl Was {
    pub unsafe fn back(self) {
        for (at, value) in self.values { (&mut (*self.exe).values)[at] = value; }
        (*self.exe).choices = self.choices;
    }
}

/// Puts the program of a name in use, with what the name says of it.
pub unsafe fn lend(s: &mut State, programs: &[&str], words: &[(u32, u32)]) -> Option<named_text::Lent> {
    let [name] = programs else { return None };
    let made = u64::from_str_radix(name.strip_prefix('g')?, 16).ok()?;
    let running = objects(s)?.names.iter().flatten().filter_map(|one| one.running.as_ref())
        .find(|one| one.exe().is_some_and(|exe| exe.made_of == made))?;
    let (at, id) = (Rc::as_ptr(running) as u32, running.program);
    let exe = running.exe()?;
    if exe.layout.is_none() { exe.layout = Some(exe.laid().ok()?); }
    let told = |number| words.iter().find(|one| one.0 == number).map_or(0, |one| one.1);
    let mut was = Was { exe, values: Vec::new(), choices: Default::default() };
    for k in 0..exe.linked.samplers.len() {
        let one = &exe.linked.samplers[k];
        let at = (exe.linked.uniforms[one.uniform].offset + one.element) as usize;
        was.values.push((at, exe.values[at]));
        // One of no context: its slots have sixteen units.
        exe.values[at] = told(named_text::SAMPLERS + k as u32) & 15;
    }
    for (stage, ..) in WRITTEN {
        let all = &exe.linked.subroutines[stage as usize].uniforms;
        let count = all.iter().map(|one| one.location as usize + 1).max().unwrap_or(0);
        let to = (count != 0).then(|| (0..count as u32).map(|k| told(choice(stage, k))).collect());
        was.choices[stage as usize] = core::mem::replace(&mut exe.choices[stage as usize], to);
    }
    let serial = 0x8000_0000 | exe.serial;
    let of = |stage| if exe.has(stage) { serial } else { 0 };
    let set = [(CURRENT, id), (RUNNING, at), (TABLE, 0), (PROGRAM_V, of(Stage::Vertex)),
        (PROGRAM_F, of(Stage::Fragment)), (assembly::SOURCES + 1, 0), (assembly::SOURCES + 3, 0)];
    Some(named_text::Lent { program: Some(was), ..named_text::Lent::set(s, &set) })
}

unsafe fn serial_of(s: &State, made: Made) -> u32 {
    objects(s).map_or(0, |all| {
        let next = all.serials.len() as u32 + 1;
        *all.serials.entry(made.0).or_insert(next)
    })
}

/// Whether it linked.
#[no_mangle]
pub unsafe extern "C" fn glsl_link(s: &mut State, id: u32) -> bool {
    if id != 0 && id == s[CURRENT] && buffer::feedback_running(s) {
        // Transform feedback captures what it runs (section 2.15).
        fail(s, OP);
        return false;
    }
    let Some(program) = lookup(s, id, PR) else { return false };
    reset_choices(s);
    program.valid = false;
    program.linked = false;
    let made = match program.link(s) {
        Ok(made) => made,
        Err(log) => {
            program.log = log;
            return false;
        }
    };
    let from = program.made_of(s).0;
    let mut exe = Executable::of(made, serial_of(s, Made(from)));
    exe.made_of = from;
    let running = program.running.get_or_insert_with(|| {
        Rc::new(Running { program: id, exe: UnsafeCell::new(None) })
    });
    *running.exe.get() = Some(exe);
    program.linked = true;
    program.log = String::new();
    named_text::came(&named(from));
    true
}

impl Object {
    /// All that `link` reads.
    unsafe fn made_of(&self, s: &State) -> Made {
        let mut made = Made::of(0).word(self.separate as u64).word(self.attached.len() as u64)
            .word(self.attributes.len() as u64);
        for &id in &self.attached {
            made = made.word(object(s, id).map_or(0, |one| one.text));
        }
        for (name, at) in &self.attributes {
            made = made.and(name.as_bytes()).word(*at as u64);
        }
        made = made.word(self.outputs.len() as u64);
        for (name, at, index) in &self.outputs {
            made = made.and(name.as_bytes()).word((*at as u64) << 32 | *index as u64);
        }
        self.feedback.iter().fold(made, |made, name| made.and(name.as_bytes()))
    }

    unsafe fn link(&self, s: &State) -> Result<Program, String> {
        let mut shaders = Vec::new();
        let mut wrong = String::new();
        let mut binaries = 0;
        for &id in &self.attached {
            let Some(one) = object(s, id) else { continue };
            binaries += one.spirv.is_some() as usize;
            match &one.compiled {
                Some(compiled) => shaders.push(compiled.clone()),
                None => wrong += &format!("ERROR: shader {id} is not compiled\n"),
            }
        }
        if binaries != 0 && binaries != self.attached.len() {
            return Err(
                "ERROR: SPIR-V shaders and shaders from source are attached together\n".into()
            );
        }
        if !wrong.is_empty() {
            return Err(wrong);
        }
        let attributes: Vec<_> = self.attributes.iter().map(|one| (&*one.0, one.1)).collect();
        let outputs: Vec<_> = self.outputs.iter().map(|one| (&*one.0, one.1, one.2)).collect();
        let feedback: Vec<_> = self.feedback.iter().map(|one| &**one).collect();
        link::link(&shaders, &Asked {
            attributes: &attributes,
            outputs: &outputs,
            feedback: &feedback,
            separate: self.separate,
        })
    }
}

#[no_mangle]
pub unsafe extern "C" fn glsl_create_shader_program(
    s: &mut State, kind: u32, at: *const u32, strings: usize, n: i32,
) -> u32 {
    if n < 0 {
        if enter(s) {
            fail(s, VALUE);
        }
        return 0;
    }
    let shader = glsl_create(s, false, kind);
    if shader == 0 {
        return 0;
    }
    glsl_source(s, shader, at, strings, n);
    glsl_compile(s, shader);
    let id = glsl_create(s, true, 0);
    if let (Some(program), Some(one)) = (object(s, id), object(s, shader)) {
        program.separable = true;
        if one.compiled.is_some() {
            glsl_attach(s, id, shader, false);
            glsl_link(s, id);
            glsl_attach(s, id, shader, true);
        } else {
            program.log = one.log.clone();
        }
    }
    glsl_delete(s, shader, SH);
    id
}

#[no_mangle]
pub unsafe extern "C" fn glsl_validate(s: &mut State, id: u32) {
    let Some(program) = lookup(s, id, PR) else { return };
    let exe = program.executable().filter(|_| program.linked);
    program.valid = exe.as_ref().is_some_and(|exe| exe.valid_samplers());
    program.log = if exe.is_none() {
        "ERROR: the program is not linked\n".into()
    } else if !program.valid {
        "ERROR: two samplers of different types use one texture unit\n".into()
    } else {
        String::new()
    };
}

#[no_mangle]
pub unsafe extern "C" fn glsl_parameter(s: &mut State, id: u32, key: u32, value: u32) {
    let Some(program) = lookup(s, id, PR) else { return };
    let flag = match key {
        0x8257 => &mut program.retrievable,
        0x8258 => &mut program.separable,
        _ => {
            fail(s, ENUM);
            return;
        }
    };
    if value > 1 {
        fail(s, VALUE);
        return;
    }
    *flag = value != 0;
}

// As in JavaScript, no format of a program's binary is offered: neither call reads or writes the
// program's memory or its executable.
#[no_mangle]
pub unsafe extern "C" fn glsl_binary(s: &mut State, id: u32, upload: bool) {
    if lookup(s, id, PR).is_some() {
        fail(s, if upload { ENUM } else { OP });
    }
}

/// The compiler stays. The hint still may not stand between glBegin and glEnd.
#[no_mangle]
pub extern "C" fn glsl_release_compiler(s: &mut State) {
    enter(s);
}

// The program in use.

/// Counts a context out of the program it used and into another.
unsafe fn make_current(s: &mut State, id: u32, running: Option<Rc<Running>>) {
    let old = core::mem::replace(&mut s[CURRENT], id);
    let next = running.map_or(0, |one| Rc::into_raw(one) as u32);
    let before = core::mem::replace(&mut s[RUNNING], next) as *const Running;
    if !before.is_null() {
        drop(Rc::from_raw(before));
    }
    if let Some(program) = object(s, id) {
        program.refs += 1;
    }
    if let Some(program) = object(s, old) {
        program.refs -= 1;
        release(s, old);
    }
}

pub unsafe fn use_program(s: &mut State, id: u32) {
    if buffer::feedback_running(s) {
        fail(s, OP);
        return;
    }
    reset_choices(s);
    if id == 0 {
        make_current(s, 0, None);
        return;
    }
    let Some(program) = lookup(s, id, PR) else { return };
    if !program.linked {
        fail(s, OP);
        return;
    }
    make_current(s, id, program.running.clone());
}

fn current(s: &State) -> Option<&Running> {
    unsafe { (s[RUNNING] as *const Running).as_ref() }
}

fn bound(s: &State) -> Option<&mut Pipeline> {
    let table = unsafe { (s[TABLE] as *mut Table).as_mut()? };
    table.names.get_mut(table.bound)?.as_deref_mut()
}

/// What runs now, where it is known: a pipeline's stages are linked together by a draw.
fn runs(s: &State) -> Option<&mut Executable> {
    match current(s) {
        Some(one) => one.exe(),
        None => bound(s)?.combined.as_mut().map(|one| &mut *one.exe),
    }
}

pub fn active(s: &State) -> Option<&Executable> {
    runs(s).map(|exe| &*exe)
}

/// Whether the colours of a draw are a program's.
pub fn gives_colours(s: &State) -> bool {
    running(s) && active(s).is_none_or(|exe| exe.has(Stage::Fragment))
}

pub fn running(s: &State) -> bool {
    s[CURRENT] != 0 || bound(s).is_some_and(|one| one.stages.iter().any(Option::is_some))
}

/// Walks a shader in the stack for that, where a call that is not known to walk one comes to it:
/// a draw's own stack ends at the module's constants.
fn deeply<R>(walk: impl FnOnce() -> R) -> R {
    let mut walk = Some(walk);
    let mut answer = None;
    let mut once = || answer = walk.take().map(|walk| walk());
    let call: Walk = &mut once;
    unsafe { emit(98, (&raw const call).cast(), 0, 0) };
    answer.expect("the adapter calls it")
}

type Walk<'a> = &'a mut dyn FnMut();

/// What the adapter calls for 98, its stack changed.
#[no_mangle]
pub unsafe extern "C" fn glsl_walk(call: *mut Walk) -> u32 {
    (*call)();
    0
}

/// The program in use, or the bound pipeline's stages linked.
unsafe fn ready<'a>(s: &mut State) -> Option<&'a mut Executable> {
    if s[RUNNING] == 0 {
        let pipeline = bound(s)? as *mut Pipeline;
        if !(*pipeline).link(s) {
            return None;
        }
    }
    runs(s).map(|exe| &mut *(exe as *mut Executable))
}

/// The bytes of a vertex in each buffer transform feedback captures to.
pub unsafe fn feedback_strides(s: &mut State) -> Option<[u32; 4]> {
    let feedback = ready(s)?.linked.feedback.as_ref().filter(|one| !one.captured.is_empty())?;
    let mut strides = [0; 4];
    for (bytes, words) in strides.iter_mut().zip(&feedback.strides) {
        *bytes = 4 * words;
    }
    Some(strides)
}

pub fn reads_vertex_id(s: &State) -> bool {
    active(s).is_some_and(|exe| exe.reads(Stage::Vertex, "gl_VertexID"))
}

pub fn flat(s: &State) -> bool {
    s[RUNNING] | s[TABLE] != 0 && active(s).is_some_and(|exe| exe.flat)
}

pub fn reads_fog(s: &State) -> bool {
    s[RUNNING] | s[TABLE] != 0 && active(s).is_some_and(|exe| exe.fog)
}

/// Whether a draw takes its point's size from the shader.
pub fn sizes_points(s: &State) -> bool {
    active(s).is_some_and(|exe| exe.reads(Stage::Vertex, "gl_PointSize"))
}

/// Readies what runs for a draw: it is known by what its text was made for.
pub unsafe fn select(s: &mut State) -> bool {
    let Some(exe) = ready(s) else {
        fail(s, OP);
        return false;
    };
    if exe.has(Stage::Compute) || !exe.valid_samplers() {
        fail(s, OP);
        return false;
    }
    if !exe.prepare(s) {
        return false;
    }
    let serial = 0x8000_0000 | exe.serial;
    s[PROGRAM_V] = if exe.has(Stage::Vertex) { serial } else { 0 };
    s[PROGRAM_F] = if exe.has(Stage::Fragment) { serial } else { 0 };
    s[5841] = 0;
    s[5843] = 0;
    true
}

/// GL_VERTEX_PROGRAM_TWO_SIDE: a fragment that faces away takes the back's colours.
pub fn two_sided(s: &State) -> bool {
    raster::switched(s, 0x8643)
}

/// What the text of a program depends on of what may change without a link: the units of its
/// samplers, the functions it chose, the sides it lights.
pub fn choice_key(s: &mut State, mut end: usize) -> usize {
    let two_side = two_sided(s);
    // It lies on the heap, and no word of the key is in it.
    let Some(exe) = runs(s).map(|exe| unsafe { &*(exe as *const Executable) }) else {
        return end;
    };
    let mut word = two_side as u32;
    let mut bits = 1;
    let mut put = |value: u32, width: u32| {
        if bits + width > 32 {
            s[end] = word;
            end += 1;
            (word, bits) = (0, 0);
        }
        word |= value << bits;
        bits += width;
    };
    for k in 0..exe.linked.samplers.len() {
        put(exe.unit(k) as u32, 4);
    }
    for (stage, ..) in WRITTEN {
        for one in &exe.linked.subroutines[stage as usize].uniforms {
            put(exe.chosen(stage, one).unwrap_or(0), 8);
        }
    }
    s[end] = word;
    end + 1
}

unsafe fn reset_choices(s: &State) {
    if let Some(exe) = runs(s) {
        exe.choices = Default::default();
    }
}

// Program pipelines: names of a context's own, not of its group.

unsafe fn table(s: &mut State) -> &mut Table {
    if s[TABLE] == 0 {
        s[TABLE] = Box::into_raw(Box::new(Table { names: vec![None], bound: 0 })) as u32;
    }
    &mut *(s[TABLE] as *mut Table)
}

#[no_mangle]
pub unsafe extern "C" fn gen_program_pipelines(
    s: &mut State, count: i32, out: *mut u32, create: bool,
) -> bool {
    if !enter(s) {
        return false;
    }
    if count < 0 {
        fail(s, VALUE);
        return false;
    }
    let names = &mut table(s).names;
    let taken = names.iter().flatten().count();
    if count as usize + taken >= PIPELINE_LIMIT {
        fail(s, MEMORY);
        return false;
    }
    let mut at = 1;
    for k in 0..count as usize {
        while names.get(at).is_some_and(Option::is_some) {
            at += 1;
        }
        if at == names.len() {
            names.push(None);
        }
        names[at] = Some(Box::new(Pipeline { created: create, ..Pipeline::default() }));
        *out.add(k) = at as u32;
    }
    true
}

#[no_mangle]
pub unsafe extern "C" fn is_program_pipeline(s: &mut State, id: usize) -> bool {
    enter(s)
        && (s[TABLE] as *const Table).as_ref()
            .and_then(|table| table.names.get(id)?.as_ref())
            .is_some_and(|one| one.created)
}

pub unsafe fn pipeline_binding(s: &State) -> u32 {
    (s[TABLE] as *const Table).as_ref().map_or(0, |table| table.bound as u32)
}

/// A pipeline by its name: a query makes one reserved a pipeline too.
unsafe fn pipeline_named<'a>(s: &mut State, id: usize) -> Option<&'a mut Pipeline> {
    let table = (s[TABLE] as *mut Table).as_mut();
    let Some(one) = table.and_then(|table| table.names.get_mut(id)?.as_deref_mut()) else {
        fail(s, OP);
        return None;
    };
    one.created = true;
    Some(one)
}

#[no_mangle]
pub unsafe extern "C" fn bind_program_pipeline(s: &mut State, id: usize) {
    if buffer::feedback_running(s) {
        fail(s, OP);
        return;
    }
    reset_choices(s);
    if enter(s) && (id == 0 || pipeline_named(s, id).is_some()) && s[TABLE] != 0 {
        table(s).bound = id;
    }
}

#[no_mangle]
pub unsafe extern "C" fn active_shader_program(s: &mut State, id: usize, program: u32) {
    if !enter(s) {
        return;
    }
    let running = if program == 0 { None } else {
        if linked(s, program).is_none() {
            return;
        }
        object(s, program).and_then(|one| one.running.clone())
    };
    if let Some(pipeline) = pipeline_named(s, id) {
        pipeline.active = running;
    }
}

#[no_mangle]
pub unsafe extern "C" fn use_program_stages(s: &mut State, id: usize, mask: u32, program: u32) {
    reset_choices(s);
    if !enter(s) {
        return;
    }
    // All six stages' bits are right even where a program has but two.
    if mask != u32::MAX && mask & !0x3f != 0 {
        fail(s, VALUE);
        return;
    }
    let running = if program == 0 { None } else {
        let Some(one) = lookup(s, program, PR) else { return };
        if !one.linked || !one.separable {
            fail(s, OP);
            return;
        }
        one.running.clone()
    };
    let Some(pipeline) = pipeline_named(s, id) else { return };
    pipeline.validated = false;
    for (k, stage) in DRAWN.into_iter().enumerate() {
        if mask & (1 << k) != 0 {
            pipeline.stages[k] =
                running.clone().filter(|one| one.exe().is_some_and(|exe| exe.has(stage)));
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn pipeline_info(s: &mut State, id: usize, key: u32) -> i32 {
    if !enter(s) {
        return -1;
    }
    let Some(pipeline) = pipeline_named(s, id) else { return -1 };
    let name = |one: &Option<Rc<Running>>| one.as_ref().map_or(0, |one| one.program as i32);
    match key {
        0x8259 => name(&pipeline.active),
        VERTEX => name(&pipeline.stages[0]),
        FRAGMENT => name(&pipeline.stages[1]),
        0x8dd9 => 0,
        0x8b83 => pipeline.validated as i32,
        0x8b84 => reflection::log_length(&pipeline.log) as i32,
        _ => {
            fail(s, ENUM);
            -1
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn pipeline_log(s: &mut State, id: usize, out: *mut u8) -> i32 {
    if !enter(s) {
        return -1;
    }
    pipeline_named(s, id).map_or(-1, |one| told(&one.log, out))
}

#[no_mangle]
pub unsafe extern "C" fn validate_pipeline(s: &mut State, id: usize) {
    if !enter(s) {
        return;
    }
    let Some(pipeline) = pipeline_named(s, id) else { return };
    if pipeline.stages.iter().all(Option::is_none) {
        pipeline.validated = false;
        if pipeline.log.is_empty() {
            pipeline.log = "ERROR: the pipeline has no stage\n".into();
        }
    } else {
        pipeline.validated = pipeline.link(s);
    }
}

#[no_mangle]
pub unsafe extern "C" fn delete_program_pipelines(s: &mut State, ids: *const u32, count: usize) {
    if !enter(s) || s[TABLE] == 0 {
        return;
    }
    let table = table(s);
    for k in 0..count {
        let id = *ids.add(k) as usize;
        if table.bound == id {
            table.bound = 0;
        }
        if let Some(one) = table.names.get_mut(id) {
            *one = None;
        }
    }
}

/// What each of a pipeline's stages linked last.
fn owners(stages: &[Option<Rc<Running>>; 2]) -> [Option<&Executable>; 2] {
    stages.each_ref().map(|stage| stage.as_ref().and_then(|one| one.exe()).map(|exe| &*exe))
}

impl Pipeline {

    /// Links its stages together where they are not yet, each name where its own link put it,
    /// and takes the values of their uniforms.
    unsafe fn link(&mut self, s: &State) -> bool {
        let serials = owners(&self.stages).map(|one| one.map_or(0, |one| one.serial));
        if self.combined.as_ref().is_none_or(|one| one.of != serials) {
            self.combined = None;
            let mut shaders = Vec::new();
            let mut attributes = Vec::new();
            let mut outputs = Vec::new();
            for (owner, stage) in owners(&self.stages).into_iter().zip(DRAWN) {
                let Some(program) = owner.map(|one| &one.linked) else { continue };
                shaders.extend(program.stage(stage).iter().flat_map(|one| one.shaders.clone()));
                if stage == Stage::Vertex {
                    let all = program.attributes.iter();
                    attributes.extend(all.map(|one| (one.name.clone(), one.location)));
                } else {
                    let all = program.outputs.iter();
                    outputs.extend(all.map(|one| (one.name.clone(), one.location, one.index)));
                }
            }
            let attributes: Vec<_> = attributes.iter().map(|one| (&*one.0, one.1)).collect();
            let outputs: Vec<_> = outputs.iter().map(|one| (&*one.0, one.1, one.2)).collect();
            let asked =
                Asked { attributes: &attributes, outputs: &outputs, ..Asked::default() };
            match deeply(|| link::link(&shaders, &asked)) {
                Ok(made) => {
                    self.log = String::new();
                    let [values, points] = given(&made, &owners(&self.stages));
                    let from = serials.iter().fold(Made::of(1), |from, &one| from.word(one as u64));
                    let exe = Executable::of(made, serial_of(s, from));
                    self.combined = Some(Combined { exe, of: serials, values, points });
                }
                Err(log) => {
                    self.log = log;
                    return false;
                }
            }
        }
        self.gather();
        true
    }

    /// The uniforms' values and the blocks' binding points from the stages' programs.
    fn gather(&mut self) {
        let owners = owners(&self.stages);
        let Some(Combined { exe, values, points, .. }) = &mut self.combined else { return };
        for &Given { owner, from, to, count } in values.iter() {
            let Some(owner) = &owners[owner] else { continue };
            exe.values[to..to + count].copy_from_slice(&owner.values[from..from + count]);
        }
        for &Given { owner, from, to, count: storage } in points.iter() {
            let Some(owner) = &owners[owner] else { continue };
            if storage == 0 {
                exe.blocks[to] = owner.blocks[from];
            } else {
                exe.storage[to] = owner.storage[from];
            }
        }
    }
}

/// A value a pipeline's executable has of its stage's own: `count` words of the store, or a
/// block's binding point, `count` 1 for a storage block's.
struct Given {
    owner: usize,
    from: usize,
    to: usize,
    count: usize,
}

/// Every uniform and every block of the stages linked together, each from the first stage's
/// program that has it.
fn given(program: &Program, owners: &[Option<&Executable>; 2]) -> [Vec<Given>; 2] {
    let first = |find: &dyn Fn(&Program) -> Option<usize>| {
        owners.iter().enumerate()
            .find_map(|(k, owner)| Some((k, find(&(*owner)?.linked)?)))
    };
    let mut values = Vec::new();
    for leaf in &program.uniforms {
        let found = first(&|other| {
            let same = other.uniforms.iter().find(|one| {
                one.base == leaf.base && one.words == leaf.words && one.size == leaf.size
            })?;
            Some(same.offset as usize)
        });
        let (to, count) = (leaf.offset as usize, (leaf.words * leaf.size) as usize);
        values.extend(found.map(|(owner, from)| Given { owner, from, to, count }));
    }
    let mut points = Vec::new();
    for (to, block) in program.blocks.iter().enumerate() {
        let found =
            first(&|other| other.blocks.iter().position(|one| one.name == block.name));
        points.extend(found.map(|(owner, from)| Given { owner, from, to, count: 0 }));
    }
    for (to, block) in program.storage_blocks.iter().enumerate() {
        let found =
            first(&|other| other.storage_blocks.iter().position(|one| one.name == block.name));
        points.extend(found.map(|(owner, from)| Given { owner, from, to, count: 1 }));
    }
    [values, points]
}
