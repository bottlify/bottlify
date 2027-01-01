/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The table tried by itself: every command given and played, every list of names, and a triangle
//! drawn from nothing but the table. For the tests of `player.mjs`; no product loads it.
#![no_std]
extern crate alloc;

#[path = "../d3d10-core/scratch.rs"]
mod scratch;
#[allow(dead_code)]
mod table;

use alloc::vec::Vec;
use table::*;

#[global_allocator]
static SCRATCH: scratch::Scratch = scratch::Scratch::new();

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// Room for a test's words; what was made before is let go of.
#[no_mangle]
pub extern "C" fn reserve(words: usize) -> *mut u32 {
    SCRATCH.clear();
    Vec::<u32>::with_capacity(words.max(1)).leak().as_mut_ptr()
}

/// The names as a text: a list a line, its own name first.
#[no_mangle]
pub extern "C" fn names() -> *const u32 {
    let mut text = Vec::<u8>::new();
    for (list, names) in LISTS {
        text.extend_from_slice(list.as_bytes());
        for name in *names {
            text.push(b' ');
            text.extend_from_slice(name.as_bytes());
        }
        text.push(b'\n');
    }
    let answer = [text.as_ptr() as u32, text.len() as u32].to_vec();
    answer.leak().as_ptr()
}

fn float(word: u32) -> f32 {
    f32::from_bits(word)
}
fn begin(word: u32) -> Begin {
    if word == 0 { Begin::Load } else { Begin::Clear }
}
fn keep(word: u32) -> Keep {
    if word == 0 { Keep::Store } else { Keep::Discard }
}
fn place(w: &[u32]) -> Place {
    let aspect = [Aspect::All, Aspect::Depth, Aspect::Stencil][w[5] as usize];
    Place { texture: w[0], level: w[1], x: w[2], y: w[3], z: w[4], aspect }
}
fn rows(w: &[u32]) -> Rows {
    Rows { offset: w[0], bytes: w[1], rows: w[2] }
}
fn size(w: &[u32]) -> Size {
    [w[0], w[1], w[2]]
}

/// A pass's words read back into what `Commands::pass` is given; where they end.
fn pass(w: &[u32], commands: &mut Commands) -> usize {
    let count = w[1] as usize;
    let colours: Vec<Option<Colour>> = w[2..2 + 9 * count].chunks(9).map(|w| {
        (w[0] != NONE).then(|| Colour { view: w[0], resolve: w[1], begin: begin(w[2]),
            keep: keep(w[3]), clear: [float(w[4]), float(w[5]), float(w[6]), float(w[7])], slice: w[8].checked_sub(1) })
    }).collect();
    let d = &w[2 + 9 * count..];
    let image = DepthImage {
        view: d[0],
        depth: (d[1] == 2).then(|| (begin(d[2]), keep(d[3]), float(d[4]))),
        stencil: (d[5] == 2).then(|| (begin(d[6]), keep(d[7]), d[8])),
        has_depth: d[1] != 0,
        has_stencil: d[5] != 0,
    };
    commands.pass(&colours, (d[0] != NONE).then_some(&image), w[0]);
    2 + 9 * count + 9
}

/// Commands in the table's own words, each given again by the function that writes it, and run.
///
/// # Safety
/// `at` is a place `reserve` gave, with `count` words of whole commands written there.
#[no_mangle]
pub unsafe extern "C" fn give(at: *const u32, count: usize) {
    let words = core::slice::from_raw_parts(at, count);
    let mut commands = Commands::default();
    let mut i = 0;
    while i < words.len() {
        let command = words[i];
        let w = &words[i + 1..];
        i += 1 + match command {
            1 => pass(w, &mut commands),
            2 => { commands.end(); 0 }
            3 => { commands.pipeline(w[0]); 1 }
            4 => {
                let end = 3 + w[2] as usize;
                commands.group(w[0], w[1], &w[3..end]);
                end
            }
            5 => { commands.vertices(w[0], w[1], w[2], w[3]); 4 }
            6 => {
                let format = if w[1] == 1 { IndexFormat::Uint16 } else { IndexFormat::Uint32 };
                commands.indices(w[0], format, w[2], w[3]);
                4
            }
            7 => { commands.viewport(&core::array::from_fn(|k| float(w[k]))); 6 }
            8 => { commands.scissor(&core::array::from_fn(|k| w[k])); 4 }
            9 => { commands.blend(&core::array::from_fn(|k| float(w[k]))); 4 }
            10 => { commands.stencil(w[0]); 1 }
            11 => { commands.draw(w[0], w[1], w[2], w[3]); 4 }
            12 => { commands.draw_indexed(w[0], w[1], w[2], w[3] as i32, w[4]); 5 }
            13 | 14 => { commands.draw_indirect(command == 14, w[0], w[1]); 2 }
            15 => { commands.count(w[0]); 1 }
            16 => { commands.count_end(); 0 }
            17 => { commands.compute_pass(); 0 }
            18 => { commands.dispatch(size(w)); 3 }
            19 => { commands.dispatch_indirect(w[0], w[1]); 2 }
            20 => { commands.copy_buffer((w[0], w[1]), (w[2], w[3]), w[4]); 5 }
            21 => {
                commands.buffer_to_image(w[0], &rows(&w[1..]), &place(&w[4..]), size(&w[10..]));
                13
            }
            22 => {
                commands.image_to_buffer(&place(&w[4..]), w[0], &rows(&w[1..]), size(&w[10..]));
                13
            }
            23 => { commands.image_to_image(&place(w), &place(&w[6..]), size(&w[12..])); 15 }
            24 => { commands.resolve_counts(w[0], w[1], w[2], (w[3], w[4])); 5 }
            25 => { commands.clear_buffer(w[0], w[1], w[2]); 3 }
            _ => core::arch::wasm32::unreachable(),
        };
    }
    commands.run();
}

/// An object made of a description in the table's words.
///
/// # Safety
/// As `give`.
#[no_mangle]
pub unsafe extern "C" fn describe(kind: u32, number: Number, at: *const u32, count: usize) {
    const KINDS: [Kind; 10] = [Kind::Buffer, Kind::Texture, Kind::View, Kind::Sampler, Kind::Shader,
        Kind::Layout, Kind::Pipeline, Kind::Compute, Kind::Group, Kind::Counts];
    let mut words = Words::default();
    words.words(core::slice::from_raw_parts(at, count));
    make_object(KINDS[kind as usize], number, &words);
}
/// As `describe`, aside.
///
/// # Safety
/// As `give`.
#[no_mangle]
pub unsafe extern "C" fn compile_aside(_: u32, number: Number, at: *const u32, count: usize) {
    let mut words = Words::default();
    words.words(core::slice::from_raw_parts(at, count));
    compile_pipeline(Kind::Pipeline, number, &words);
}

/// What `done` was told: how many times, and the three words of each.
static mut TOLD: [u32; 1 + 3 * 8] = [0; 25];
#[no_mangle]
pub unsafe extern "C" fn done(kind: u32, number: Number, whether: u32) {
    let told = &mut *core::ptr::addr_of_mut!(TOLD);
    let at = 1 + told[0] as usize * 3;
    told[at..at + 3].copy_from_slice(&[kind, number, whether]);
    told[0] += 1;
}
#[no_mangle]
pub extern "C" fn told() -> *const u32 {
    core::ptr::addr_of!(TOLD).cast()
}

/// Where a buffer's bytes are to lie.
#[no_mangle]
pub unsafe extern "C" fn read_back(buffer: Number, offset: u32, bytes: u32) -> *const u8 {
    let room = Vec::<u8>::with_capacity(bytes as usize).leak().as_mut_ptr();
    read_buffer(buffer, offset, room, bytes);
    room
}
#[no_mangle]
pub extern "C" fn show_picture(image: Number) {
    show_image(image);
}
#[no_mangle]
pub extern "C" fn let_go(number: Number) {
    drop_object(Kind::Buffer, number);
}

const SHADER: &str = "struct Out { @builtin(position) at: vec4<f32>, @location(0) colour: vec4<f32> }
@group(0) @binding(0) var<uniform> tint: vec4<f32>;
@vertex fn vertexMain(@location(0) at: vec2<f32>, @location(1) colour: vec4<f32>) -> Out {
    return Out(vec4<f32>(at, 0.5, 1.0), colour * tint);
}
@fragment fn fragmentMain(in: Out) -> @location(0) vec4<f32> { return in.colour; }
";

/// A triangle over the lower left half of `view`, of rgba8unorm: green, by a tint at an offset, over
/// a red clear. `texture` is then copied into `back`, 256 bytes a row.
#[no_mangle]
pub extern "C" fn triangle(view: Number, texture: Number, back: Number, side: u32) {
    const VERTICES: Number = 1;
    const TINTS: Number = 2;
    const MODULE: Number = 3;
    const LAYOUT: Number = 4;
    const PIPELINE: Number = 5;
    const GROUP: Number = 6;
    const COPY_DST: u32 = 8;
    let corners: [f32; 18] = [-1.0, -1.0, 1.0, 1.0, 1.0, 1.0, 1.0, -1.0, 1.0, 1.0, 1.0, 1.0,
        -1.0, 1.0, 1.0, 1.0, 1.0, 1.0];
    let bytes = |floats: &[f32]| -> Vec<u8> {
        floats.iter().flat_map(|one| one.to_le_bytes()).collect()
    };
    make_object(Kind::Buffer, VERTICES, &Words::buffer(72, 0x20 | COPY_DST));
    make_object(Kind::Buffer, TINTS, &Words::buffer(512, 0x40 | COPY_DST));
    write_buffer(VERTICES, 0, &bytes(&corners));
    write_buffer(TINTS, 256, &bytes(&[0.0, 1.0, 0.0, 1.0]));
    make_object(Kind::Shader, MODULE, &Words::shader(SHADER));
    make_object(Kind::Layout, LAYOUT, &Words::layout(&[LayoutEntry { binding: 0, visibility: 1,
        kind: Binding::Buffer(BufferBinding::Uniform, 16, true) }]));
    make_object(Kind::Pipeline, PIPELINE, &Words::pipeline(&Pipeline {
        layouts: &[LAYOUT],
        vertex: MODULE,
        fragment: MODULE,
        streams: &[Stream { stride: 24, instanced: false, attributes: &[
            Attribute { location: 0, offset: 0, format: VertexFormat::Float32x2 },
            Attribute { location: 1, offset: 8, format: VertexFormat::Float32x4 }] }],
        targets: &[Some(Target { format: Format::Rgba8Unorm, mask: 15, blend: None })],
        topology: Topology::Triangles,
        strip: IndexFormat::None,
        cull: Cull::None,
        counter_clockwise: false,
        unclipped: false,
        depth: None,
        samples: 1,
        sample_mask: u32::MAX,
        alpha_to_coverage: false,
    }));
    make_object(Kind::Group, GROUP,
        &Words::group(LAYOUT, &[(0, Bound::Buffer(TINTS, 0, 16))]));

    let mut commands = Commands::default();
    let colour = Colour { view, resolve: NONE, begin: Begin::Clear, keep: Keep::Store,
        clear: [1.0, 0.0, 0.0, 1.0], slice: None };
    commands.pass(&[Some(colour)], None, NONE);
    commands.pipeline(PIPELINE);
    commands.group(0, GROUP, &[256]);
    commands.vertices(0, VERTICES, 0, 72);
    commands.viewport(&[0.0, 0.0, side as f32, side as f32, 0.0, 1.0]);
    commands.draw(3, 1, 0, 0);
    commands.end();
    let from = Place { texture, level: 0, x: 0, y: 0, z: 0, aspect: Aspect::All };
    commands.image_to_buffer(&from, back, &Rows { offset: 0, bytes: 256, rows: side },
        [side, side, 1]);
    commands.run();
}
