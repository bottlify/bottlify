/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Direct3D 10 and 11's shaders in Rust: compiled programs into WGSL modules and what they bind.
//! It knows neither JavaScript nor WebGPU; `shaders.mjs` asks it, `README.md` says how.
#![no_std]
extern crate alloc;

mod declare;
mod doubles;
mod dxbc;
mod fetch;
mod instructions;
#[path = "../shader-core/ir.rs"]
mod ir;
mod library;
mod link;
mod memory;
// What `drawing.rs` alone reads of it.
#[allow(dead_code)]
mod pipeline;
mod sampling;
mod scratch;
mod shader;
mod sm4;
mod stages;
mod translate;
#[path = "../shader-core/wgsl.rs"]
mod wgsl;
#[allow(dead_code)]
mod wire;

use pipeline::Refused;
use scratch::Scratch;
use shader::Shader;
use translate::Damaged;
use wire::{Reply, Request};

#[global_allocator]
static SCRATCH: Scratch = Scratch::new();

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// Begins a request: room for its words, everything of the one before let go of.
#[no_mangle]
pub extern "C" fn reserve(words: usize) -> *mut u32 {
    SCRATCH.clear();
    let mut room = alloc::vec::Vec::with_capacity(words.max(1));
    room.as_mut_ptr()
}

/// Where the reply's words lie, or null where the program is damaged. It lies still
/// until the next request begins.
fn answer(at: *const u32, count: usize,
    make: impl FnOnce(&mut Request, &mut Reply) -> Result<(), Damaged>) -> *const u32
{
    // Given by `reserve`, and filled.
    let mut request = unsafe { Request::at(at, count) };
    let mut reply = Reply::default();
    match make(&mut request, &mut reply) {
        Ok(()) => reply.0.as_ptr(),
        Err(Damaged) => core::ptr::null(),
    }
}

macro_rules! requests {
    ($($(#[$doc:meta])* $name:ident($request:ident, $reply:ident) $body:block)*) => {$(
        $(#[$doc])*
        #[no_mangle]
        pub extern "C" fn $name(at: *const u32, count: usize) -> *const u32 {
            answer(at, count, |$request, $reply| {
                $body
                Ok(())
            })
        }
    )*};
}

requests! {
    /// What a shader says of itself, for the options given.
    translate_shader(request, reply) {
        reply.facts(&request.shader()?.shader);
    }

    /// A shader's body alone, for a dump: a return is the character 1, as in `d3d10/wgsl.js`.
    shader_body(request, reply) {
        let mut text = wgsl::Text::default();
        wgsl::body(&request.shader()?.shader.ir, "icb", "\u{1}", &mut text);
        text.0.pop();
        reply.bytes(&text.0);
    }

    /// A vertex and a pixel shader, a domain shader over the tessellator's vertices, or what a
    /// geometry shader made, drawn.
    link_program(request, reply) {
        let how = request.word();
        let mut vs = request.shader()?;
        let ps = request.shader()?.shader;
        let linking = request.linking();
        let load = match how {
            0 => None,
            1 => {
                let hull = request.container()?;
                let patch = request.patch();
                let domain = vs.container.as_ref().ok_or(Damaged)?;
                Some(stages::domain_load(&vs.shader, domain, &hull, &patch, 2))
            }
            _ => {
                let (stream, registers) = (request.word(), request.word());
                let mut drawn = Shader::empty();
                drawn.outputs = vs.shader.outputs.iter().copied()
                    .filter(|one| one.stream == stream).collect();
                drawn.output_registers = registers;
                declare::read_made(&drawn.ir, registers);
                vs.shader = drawn;
                let mut text = wgsl::Text::default();
                text.add("@group(2) @binding(0) var<storage, read> gsVertices: \
                    array<vec4<u32>>;\n");
                Some(link::Load { text, params: "@builtin(vertex_index) gsVertex: u32",
                    load: wgsl::Text::default() })
            }
        };
        let linked = link::program(&vs.shader, &ps, &linking, load.as_ref());
        reply.stages(&linked);
        reply.attributes(&linked.attributes);
        reply.words(&linked.targets);
        reply.strings(&linked.unsupported);
    }

    /// Everything of a draw's pipeline but its modules made and its layout.
    describe_pipeline(request, reply) {
        let vs = request.shader()?.shader;
        let ps = request.shader()?.shader;
        let mut said = alloc::vec::Vec::new();
        let made = pipeline::describe(&vs, &ps, &mut request.pipeline(), &mut said);
        reply.strings(&said);
        match &made {
            Ok(made) => {
                reply.word(0);
                reply.pipeline(made);
            }
            Err(Refused::Shaders(why)) => {
                reply.word(1);
                reply.bytes(why.as_bytes());
            }
            Err(Refused::Other(why)) => {
                reply.word(2);
                reply.bytes(why.as_bytes());
            }
        }
    }

    link_compute(request, reply) {
        reply.module(&stages::compute(&request.shader()?.shader));
    }

    /// What a geometry shader's declarations say of it, for the registers its translation has.
    geometry_stage(request, reply) {
        let container = request.container()?;
        let (inputs, outputs) = (request.word(), request.word());
        reply.geometry(&stages::geometry_facts(&container, inputs, outputs));
    }

    link_geometry(request, reply) {
        let shader = request.shader()?.shader;
        let stage = request.geometry();
        let (limited, instanced) = (request.word() != 0, request.word() != 0);
        reply.module(&stages::geometry(&shader, &stage, limited, instanced));
    }

    link_hull(request, reply) {
        let (module, patch) = stages::hull(&request.container()?)?;
        reply.module(&module);
        reply.patch(&patch);
    }

    /// A vertex shader run ahead of a hull or a geometry shader.
    link_vertex_patches(request, reply) {
        let shader = request.shader()?.shader;
        let inputs = request.elements();
        let registers = request.word();
        reply.module(&stages::vertices(&shader, &inputs, registers, &request.layouts()));
    }

    /// A domain shader run ahead of a geometry shader.
    link_domain_positions(request, reply) {
        let given = request.shader()?;
        let hull = request.container()?;
        let patch = request.patch();
        let inputs = request.elements();
        let registers = request.word();
        let domain = given.container.as_ref().ok_or(Damaged)?;
        reply.module(&stages::positions(&given.shader, domain, &hull, &patch, &inputs,
            registers));
    }
}
