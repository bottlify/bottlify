/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The shading language as a module of its own, for the gate that compares it with the
//! JavaScript's (`shader-language.itest.js`): shaders in, and out as text all a program could
//! be told of them and every line of the WGSL.
#![no_std]
#![allow(dead_code)]
extern crate alloc;

#[path = "mod.rs"]
mod shader_language;

use alloc::{format, rc::Rc, string::String, vec::Vec};
use core::fmt::Write;
use shader_language::heap::{Blocks, Heap};
use shader_language::link::{link, ActiveBlock, Asked, Program};
use shader_language::shader::Shader;
use shader_language::versions::Stage;
use shader_language::wgsl::{self, Look, Memory, Options};
use shader_language::wgsl_blocks::STORAGE_BINDING;
use shader_language::wgsl_passes::{vertex_registers, GeometryPass};
use shader_language::{compile, preprocess::VERSIONS};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[link(wasm_import_module = "env")]
extern "C" {
    fn take(bytes: usize) -> *mut u8;
    fn give(block: *mut u8);
}

struct Host;

impl Blocks for Host {
    unsafe fn take(bytes: usize) -> *mut u8 {
        take(bytes)
    }
    unsafe fn give(block: *mut u8) {
        give(block)
    }
}

#[global_allocator]
static HEAP: Heap<Host> = Heap::new();

#[derive(Default)]
struct Gate {
    shaders: Vec<Rc<Shader>>,
    attributes: Vec<(String, u32)>,
    outputs: Vec<(String, u32, u32)>,
    feedback: Vec<String>,
    separate: bool,
    answer: String,
}

static mut GATE: Option<Gate> = None;

#[allow(static_mut_refs)]
fn gate() -> &'static mut Gate {
    unsafe { GATE.get_or_insert_with(Gate::default) }
}

unsafe fn text<'a>(at: *const u8, bytes: usize) -> &'a str {
    core::str::from_utf8(core::slice::from_raw_parts(at, bytes)).unwrap_or("")
}

/// Lets go of everything, the heap's blocks with it.
#[no_mangle]
pub extern "C" fn clear() {
    unsafe { GATE = None }
}

/// Compiles the strings of a shader, `count` lengths and then their text, and keeps what
/// compiled for a link; the answer is its log.
#[no_mangle]
pub unsafe extern "C" fn shader(at: *const u32, count: usize, stage: usize) -> bool {
    let lengths: Vec<usize> = (0..count).map(|k| *at.add(k) as usize).collect();
    let source = text(at.add(count) as *const u8, lengths.iter().sum());
    let made = compile(source, &lengths, Stage::ALL[stage], &VERSIONS);
    let gate = gate();
    gate.answer = made.log;
    let compiled = made.shader.is_some();
    gate.shaders.extend(made.shader.map(Rc::new));
    compiled
}

/// What the program says before a link: an attribute's location (0), an output's (1), a name
/// transform feedback captures, together (2) or apart (3).
#[no_mangle]
pub unsafe extern "C" fn ask(kind: u32, at: *const u8, bytes: usize, a: u32, b: u32) {
    let name = String::from(text(at, bytes));
    let gate = gate();
    match kind {
        0 => gate.attributes.push((name, a)),
        1 => gate.outputs.push((name, a, b)),
        _ => {
            gate.separate = kind == 3;
            gate.feedback.push(name);
        }
    }
}

/// Writes an entry point of a SPIR-V module as GLSL: `count` constants' numbers and as many values,
/// the module's words, the name; the answer is the text, or why there is none.
#[no_mangle]
pub unsafe extern "C" fn lift(
    at: *const u32, count: usize, words: usize, bytes: usize, stage: usize,
) -> bool {
    let all = core::slice::from_raw_parts(at, 2 * count + words);
    let (numbers, rest) = all.split_at(count);
    let given: Vec<_> = numbers.iter().copied().zip(rest.iter().copied()).collect();
    let name = text(at.add(2 * count + words) as *const u8, bytes);
    let gate = gate();
    let made = shader_language::spirv::read(&rest[count..]).ok_or("no module".into())
        .and_then(|module| {
            let stage = Stage::ALL[stage];
            let model = shader_language::spirv_lift::model_of(stage);
            let entry = module.entries.iter().find(|one| one.name == name && one.model == model)
                .ok_or("no entry point")?;
            shader_language::spirv_lift::lift(&module, entry, stage, &given)
        });
    let lifted = made.is_ok();
    gate.answer = made.unwrap_or_else(|why| why);
    lifted
}

/// Links what was compiled; the answer is the program, or the log.
#[no_mangle]
pub extern "C" fn linked(flat: bool, two_side: bool) -> bool {
    let gate = gate();
    let attributes: Vec<(&str, u32)> = gate.attributes.iter().map(|one| (&*one.0, one.1)).collect();
    let outputs: Vec<(&str, u32, u32)> =
        gate.outputs.iter().map(|one| (&*one.0, one.1, one.2)).collect();
    let feedback: Vec<&str> = gate.feedback.iter().map(|one| &**one).collect();
    let asked = Asked {
        attributes: &attributes,
        outputs: &outputs,
        feedback: &feedback,
        separate: gate.separate,
    };
    match link(&gate.shaders, &asked) {
        Ok(program) => {
            gate.answer = String::new();
            let _ = told(&program, &mut gate.answer);
            let _ = written(&program, flat, two_side, &mut gate.answer);
            true
        }
        Err(log) => {
            gate.answer = log;
            false
        }
    }
}

#[no_mangle]
pub extern "C" fn answer() -> *const u8 {
    gate().answer.as_ptr()
}

#[no_mangle]
pub extern "C" fn answer_bytes() -> usize {
    gate().answer.len()
}

fn blocks(kind: &str, all: &[ActiveBlock], out: &mut String) -> core::fmt::Result {
    for one in all {
        writeln!(out, "{kind} {} {} {} {}", one.name, one.size, one.binding, one.stages)?;
    }
    Ok(())
}

fn told(program: &Program, out: &mut String) -> core::fmt::Result {
    for one in &program.attributes {
        writeln!(out, "attribute {} {} {}", one.name, one.ty, one.location)?;
    }
    writeln!(out, "fixed {}", program.builtin_attributes.join(" "))?;
    for one in &program.uniforms {
        let element = if one.array { "[0]" } else { "" };
        let (ty, size) = (&one.ty, one.size);
        let (location, offset, words) = (one.location, one.offset, one.words);
        writeln!(out, "uniform {}{element} {ty} {size} {location} {offset} {words}", one.base)?;
    }
    writeln!(out, "store {}", program.store_words)?;
    for (at, bits) in &program.defaults {
        writeln!(out, "default {at} {bits}")?;
    }
    for one in &program.samplers {
        writeln!(out, "sampler {} {}", program.uniforms[one.uniform].base, one.element)?;
    }
    for one in &program.images {
        let name = &program.uniforms[one.uniform].base;
        writeln!(out, "image {name} {} {} {}", one.element, one.format, one.binding)?;
    }
    writeln!(out, "data {}", program.writes_data)?;
    for one in &program.outputs {
        writeln!(out, "output {} {} {} {}", one.name, one.ty, one.location, one.index)?;
    }
    blocks("block", &program.blocks, out)?;
    for one in &program.block_uniforms {
        let (name, ty, size, block) = (&one.name, &one.ty, one.size, one.block);
        let strides = (one.array_stride, one.matrix_stride);
        let (offset, row) = (one.offset, one.row_major);
        writeln!(out, "member {name} {ty} {size} {block} {offset} {strides:?} {row}")?;
    }
    blocks("storage", &program.storage_blocks, out)?;
    for one in &program.counters {
        let (binding, offset) = (one.binding, one.offset);
        writeln!(out, "counter {} {binding} {offset} {} {}", one.name, one.count, one.stages)?;
    }
    for (stage, table) in Stage::ALL.iter().zip(&program.subroutines) {
        for (name, _, index) in &table.functions {
            writeln!(out, "subroutine {} {name} {index}", stage.name())?;
        }
        for one in &table.uniforms {
            let (name, location) = (&one.name, one.location);
            writeln!(out, "chooses {} {name} {location} {:?}", stage.name(), one.compatible)?;
        }
    }
    if let Some([x, y, z]) = program.local_size {
        writeln!(out, "group {x} {y} {z}")?;
    }
    if let Some(one) = &program.geometry {
        let (from, to) = ((one.input, one.input_vertices), (one.output, one.output_vertices));
        let (most, times) = (one.max_vertices, one.invocations);
        writeln!(out, "geometry {} {} {} {} {most} {times}", from.0, from.1, to.0, to.1)?;
    }
    let tessellated = &program.tessellated;
    if let Some(one) = &tessellated.layout {
        let (spacing, order) = (one.spacing, one.order);
        writeln!(out, "patch {} {spacing} {order} {} {}", one.mode, one.points, one.vertices)?;
    }
    for (stage, all) in [
        ("geometry", &program.geometry_inputs),
        ("control", &tessellated.control),
        ("evaluation", &tessellated.evaluation),
        ("patch", &tessellated.patch),
    ] {
        for one in all {
            writeln!(out, "fed {stage} {} {} {} {}", one.name, one.ty, one.from, one.to)?;
        }
    }
    if let Some(feedback) = &program.feedback {
        writeln!(out, "feedback {} {:?}", feedback.separate, feedback.strides)?;
        for one in &feedback.captured {
            let (name, size, path) = (&one.name, one.size, &one.path);
            writeln!(out, "captured {name} {size} {path} {} {}", one.buffer, one.word)?;
        }
    }
    Ok(())
}

fn written(program: &Program, flat: bool, sides: bool, out: &mut String) -> core::fmt::Result {
    let fields = wgsl::passed(program, flat, sides);
    let has = |stage| program.stage(stage).is_some();
    let between = has(Stage::Geometry) || has(Stage::TessEvaluation);
    for stage in Stage::ALL {
        if program.stage(stage).is_none() {
            continue;
        }
        let options = Options {
            uniforms: &format!("{}u", wgsl::prefix(stage)),
            blocks: "glb",
            far: &|_| false,
            storage: Memory::Bound(STORAGE_BINDING),
            apart: false,
            tessellates: false,
            look: &|_| Look::default(),
            geometry: (stage == Stage::Geometry)
                .then_some(GeometryPass { fields: &fields, limited: has(Stage::TessEvaluation), params: None }),
            subroutine: &|_| None,
        };
        let made = match wgsl::write(program, stage, &options) {
            Ok(made) => made,
            Err(message) => {
                writeln!(out, "{} refused: {message}", stage.name())?;
                continue;
            }
        };
        if stage == Stage::Vertex && between {
            for (k, one) in vertex_registers(program).iter().enumerate() {
                writeln!(out, "register {k} {one}")?;
            }
        }
        if stage == Stage::Vertex {
            for (k, one) in fields.iter().enumerate() {
                writeln!(out, "passed {}i{k}: {} = {}", one.interpolate, one.ty, one.from)?;
            }
        }
        writeln!(out, "== {}\n{}", stage.name(), made.code)?;
        match &made.entry {
            Some(entry) => writeln!(out, "\n{entry}\n==")?,
            None => {
                writeln!(out, "==")?;
                for line in &made.initial {
                    writeln!(out, "initial {line}")?;
                }
            }
        }
        if let Some(plan) = &made.plan {
            writeln!(out, "plan {} {:?}", plan.words, plan.draw)?;
            for one in &plan.copies {
                writeln!(out, "copy {} {} {}", one.from, one.to, one.words)?;
            }
            for (name, at) in &plan.state {
                writeln!(out, "state {name} {at}")?;
            }
        }
        let (samplers, blocks) = (&made.samplers, &made.blocks);
        writeln!(out, "uses {samplers:?} {blocks:?} {:?} {:?}", made.storage, made.written)?;
        writeln!(out, "counters {:?}", made.counters)?;
        for one in &made.images {
            writeln!(out, "imaged {} {} {}", one.image, one.reads, one.writes)?;
        }
    }
    Ok(())
}
