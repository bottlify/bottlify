/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A draw through a geometry shader, which a GPU has no stage for: compute passes ahead of the draw.
//! The vertex shader over every vertex; the geometry shader, an invocation a primitive; the sums of
//! what each made; the lists of each stream's primitives; what is streamed out. Then the draw, its
//! vertices read where the shader put them and as many as the sums say. What lies between is used by
//! one draw alone and then by the next: a pass begins as the one before it has ended.
use crate::bindings::{Bindings, Pulls};
use crate::declare::COMPUTE;
use crate::device::{Device, Draw};
use crate::frame::{any_usage, counts_usage, Frame};
use crate::link::Attribute;
use crate::making::{made_layout, Drawn};
use crate::objects::{translated, Object, Program, StreamOut, Write, SLOTS_OUT};
use crate::setting::SLOTS;
use crate::shader::Options;
use crate::stages::{self, Geometry, Module};
use crate::table::*;
use crate::wgsl::{line, part, Text};
use crate::wire::Request;
use crate::{dxbc, pipeline};
use alloc::collections::BTreeMap;
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

/// The most bytes a buffer between the passes takes: a draw that needs more is made in pieces.
const MOST: u64 = 1 << 27;
/// The words counted: what each stream wrote and would have, and then each buffer's bytes.
const COUNTERS: u32 = 16384;
pub const STREAMED: u32 = 8;
/// The bytes of a stream's counts for its draw, and where how many it made is.
const COUNTS: u32 = 32;
/// D3D11_SO_NO_RASTERIZED_STREAM, and an offset that says to go on where the last ended.
const NONE_DRAWN: u32 = u32::MAX;
const GOES_ON: u32 = u32::MAX;
/// D3D10_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP_ADJ.
const STRIP_ADJACENT: u32 = 13;

/// The vertices of a primitive of a topology, none of one there is not.
fn vertices_of(topology: u32) -> u32 {
    match topology {
        1 => 1,
        2 | 3 => 2,
        4 | 5 => 3,
        10 | 11 => 4,
        12 | 13 => 6,
        patch @ 33.. => patch - 32,
        _ => 0,
    }
}
fn is_strip(topology: u32) -> bool {
    matches!(topology, 3 | 5 | 11 | 13)
}

/// A pass: what the program has bound for its shader, where it has one of the program's, and what
/// it is given.
struct Pass {
    pipeline: Number,
    own: Option<Bindings>,
    given: Number,
    /// Of a vertex shader, the slots it reads and the strides.
    streams: Vec<(u32, u32)>,
}

/// What lies between the passes, by what it is.
#[derive(Clone, Copy)]
enum Between {
    Vertices,
    Places,
    Starts,
    Made,
    Firsts,
    Indices,
    Unbound,
}
const BETWEEN: usize = Between::Unbound as usize + SLOTS_OUT;

#[derive(Default)]
pub struct Passes {
    /// By what each is, and then the serials of what it is of.
    all: BTreeMap<Vec<u32>, Result<Pass, String>>,
    between: [(Number, u32); BETWEEN],
    /// The counts of the draw being made, and the words counted.
    counts: Number,
    counters: Number,
    /// The buffers that have a counter.
    counted: u32,
}

/// What a draw's passes made.
pub struct Made {
    pub drawn: Drawn,
    pub topology: Topology,
    pub vertices: Number,
    pub indices: Number,
    pub room: u32,
    pub counts: (Number, u32),
}

/// The kinds of a pass, the first word of what it is found by.
const VERTEX: u32 = 0;
const GEOMETRY: u32 = 1;
const SUMS: u32 = 2;
const LISTS: u32 = 3;
const OUT: u32 = 4;
const OUT_DONE: u32 = 5;
const SET: u32 = 6;
const AUTO: u32 = 7;

/// A binding a pass is given: read, written, or its words.
#[derive(Clone, Copy)]
enum Given {
    Read,
    Written,
    Words,
}
use Given::{Read, Words as Told, Written};

fn layout(given: &[Given]) -> Words {
    let entries: Vec<LayoutEntry> = given.iter().enumerate().map(|(binding, one)| LayoutEntry {
        binding: binding as u32,
        visibility: COMPUTE,
        kind: match one {
            Read => Binding::Buffer(BufferBinding::ReadOnly, 0, false),
            Written => Binding::Buffer(BufferBinding::Storage, 0, false),
            // At an offset of each draw's: the group is then the same.
            Told => Binding::Buffer(BufferBinding::Uniform, 0, true),
        },
    }).collect();
    Words::layout(&entries)
}

/// The index lists of what each invocation made: each primitive at the place the sums gave it, a
/// strip's as a list, an odd triangle's first two swapped.
fn lists(stage: &Geometry) -> Text {
    let Geometry { made, most, .. } = *stage;
    let streams = stage.streams.len();
    let mut text = Text::default();
    part!(text, "@group(0) @binding(0) var<storage, read> starts: array<u32>;
@group(0) @binding(1) var<storage, read> counts: array<vec4u>;
@group(0) @binding(2) var<storage, read> offsets: array<vec4u>;
@group(0) @binding(3) var<storage, read_write> indices: array<u32>;
@group(0) @binding(4) var<uniform> params: vec4u;

@compute @workgroup_size(64)
fn listGeometry(@builtin(global_invocation_id) id: vec3u) {{
    let inv = id.x;
    if (inv >= params.x) {{ return; }}
    let emitted = counts[inv * 2u + 1u];
    let first = offsets[inv];
    for (var s = 0u; s < {streams}u; s++) {{
        var p = first[s];
        var strip = 0u;
        for (var v = 0u; v < min(emitted[s], {most}u); v++) {{
            let at = (inv * {streams}u + s) * {most}u + v;
            if (starts[at] == 1u) {{ strip = 0u; }}
            strip += 1u;
            if (strip < {made}u) {{ continue; }}
            if (p < params.y) {{
                let odd = ((strip - {made}u) & 1u) == 1u;
                let base = (s * params.y + p) * {made}u;
");
    let all: &[&str] = match made {
        2 => &["at - 1u", "at"],
        3 => &["select(at - 2u, at - 1u, odd)", "select(at - 1u, at - 2u, odd)", "at"],
        _ => &["at"],
    };
    for (at, index) in all.iter().enumerate() {
        line!(text, "                indices[base + {at}u] = {index};");
    }
    text.add("            }
            p += 1u;
        }
    }
}
");
    text
}

/// What is streamed out of the lists: the primitives that fit, whole, into every buffer their stream
/// writes, after what each holds. `done`: the counters moved on after them instead.
fn streamed(stage: &Geometry, writes: &[Write], done: bool) -> Text {
    let Geometry { made, outputs, .. } = *stage;
    let mut text = Text::default();
    text.add("struct SoParams { slots: array<vec4u, 4>, room: vec4u, }
@group(0) @binding(0) var<storage, read> vertices: array<vec4u>;
@group(0) @binding(1) var<storage, read> indices: array<u32>;
@group(0) @binding(2) var<storage, read> args: array<u32>;
@group(0) @binding(3) var<storage, read_write> counters: array<u32>;
@group(0) @binding(4) var<uniform> params: SoParams;
");
    for slot in 0..SLOTS_OUT {
        line!(text, "@group(0) @binding({}) var<storage, read_write> so{slot}: array<u32>;", 5 + slot);
    }
    text.add(if done {
        "\n@compute @workgroup_size(1)\nfn streamOutDone() {\n"
    } else {
        "\n@compute @workgroup_size(64)
fn streamOut(@builtin(global_invocation_id) id: vec3u) {\n    let q = id.x;\n"
    });
    let mut streams: Vec<u32> = Vec::new();
    for one in writes.iter().filter(|one| stage.streams.contains(&one.stream)) {
        if !streams.contains(&one.stream) {
            streams.push(one.stream);
        }
    }
    for stream in streams {
        // A stream's counts and list are at its place among the shader's.
        let place = stage.streams.iter().position(|&one| one == stream).unwrap_or(0);
        let of = || writes.iter().filter(|one| one.stream == stream);
        let bound: Vec<String> = of().map(|one| format!("params.slots[{}].w != 0u", one.slot))
            .collect();
        part!(text, "    let total{stream} = args[{place}u * 8u + 5u];
    var fit{stream} = select(0u, min(total{stream}, params.room.x), {});
", bound.join(" || "));
        for Write { slot, .. } in of() {
            part!(text, "    let filled{slot} = min(counters[params.slots[{slot}].x], \
params.slots[{slot}].y);
    if (params.slots[{slot}].w != 0u) {{
        fit{stream} = min(fit{stream}, (params.slots[{slot}].y - filled{slot}) / max(1u, {made}u * \
params.slots[{slot}].z));
    }}
");
        }
        if done {
            for Write { slot, .. } in of() {
                part!(text, "    if (params.slots[{slot}].w != 0u) {{
        counters[params.slots[{slot}].x] = filled{slot} + fit{stream} * {made}u * \
params.slots[{slot}].z;
    }}
");
            }
            part!(text, "    counters[{}u] += fit{stream};
    counters[{}u] += total{stream};
", stream * 2, stream * 2 + 1);
            continue;
        }
        part!(text, "    if (q < fit{stream} * {made}u) {{
        let v = indices[{place}u * params.room.x * {made}u + q];
");
        for Write { slot, words, .. } in of() {
            part!(text, "        if (params.slots[{slot}].w != 0u) {{
            let base = (filled{slot} + q * params.slots[{slot}].z) / 4u;
");
            for [register, component, word] in words {
                line!(text, "            so{slot}[base + {word}u] = vertices[v * {outputs}u + \
                    {register}u][{component}];");
            }
            text.add("        }\n");
        }
        text.add("    }\n");
    }
    text.add("}\n");
    text
}

/// A draw cut to some of its instances or of its primitives, which the shader goes on numbering.
#[derive(Clone, Copy)]
struct Cut {
    draw: Draw,
    primitive: u32,
    instance: u32,
}

/// What a draw's passes are sized by.
struct Sizes {
    points: u32,
    primitives: u32,
    invocations: u64,
    /// The bytes of the vertices taken, of those made, and of the lists.
    taken: u64,
    places: u64,
    lists: u64,
    /// The primitives a stream has room for.
    room: u64,
}
impl Sizes {
    fn of(stage: &Geometry, instances: u32, points: u32, primitives: u32) -> Self {
        let invocations = instances as u64 * primitives as u64 * stage.instances as u64;
        let (streams, made) = (stage.streams.len() as u64, stage.made as u64);
        let room = invocations * (stage.most as u64 + 1).saturating_sub(made).max(1);
        Self { points, primitives, invocations, room,
            taken: instances as u64 * points as u64 * stage.inputs as u64 * 16,
            places: invocations * streams * stage.most as u64 * stage.outputs as u64 * 16,
            lists: streams * room * made * 4 }
    }
    fn most(&self) -> u64 {
        self.taken.max(self.places).max(self.lists)
    }
}

impl Passes {
    /// A buffer between the passes of at least so many bytes. What it held is nobody's.
    fn between(&mut self, at: usize, bytes: u64, frame: &mut Frame) -> Number {
        let (number, room) = &mut self.between[at];
        if (*room as u64) < bytes {
            if *number != NONE {
                frame.rest(*number, *room);
            }
            *room = (bytes as u32).next_power_of_two().max(256);
            *number = frame.buffer(*room);
        }
        *number
    }
    fn counts(&mut self, frame: &mut Frame) -> Number {
        if self.counts == NONE {
            self.counts = frame.numbers.make(Kind::Buffer, &Words::buffer(256, counts_usage()));
        }
        self.counts
    }
    fn counters(&mut self, frame: &mut Frame) -> Number {
        if self.counters == NONE {
            self.counters = frame.numbers.make(Kind::Buffer,
                &Words::buffer(COUNTERS * 4, any_usage()));
        }
        self.counters
    }
}

impl Device {
    fn program_of(&self, number: u32) -> Option<&Program> {
        match &self.objects[number as usize].object {
            Object::Program(program) => Some(program),
            _ => None,
        }
    }

    /// A draw through the geometry shader bound, and what it streams out. What of it is drawn is
    /// handed to `then`, once a piece: those before it are drawn first.
    pub fn through(&mut self, draw: &Draw, format: IndexFormat,
        then: &mut dyn FnMut(&mut Device, &Draw, Option<&Made>))
    {
        let whole = Cut { draw: *draw, primitive: 0, instance: 0 };
        for cut in self.pieces(whole) {
            let made = self.make_piece(&cut, format);
            then(self, &cut.draw, made.as_ref());
        }
    }

    /// The stage the geometry shader bound is for primitives of so many vertices.
    fn stage_bound(&self, taken: u32) -> Option<Geometry> {
        let program = self.program_of(self.now.geometry.program)?;
        Some(match &program.geometry {
            Ok(stage) => stage.clone(),
            Err(registers) => stages::passing(taken.min(3), (*registers).max(1)),
        })
    }

    /// The draw in pieces whose buffers each fit: its instances apart, or a list's primitives in
    /// runs. A strip stays whole.
    fn pieces(&self, whole: Cut) -> Vec<Cut> {
        let (draw, topology) = (whole.draw, self.now.topology);
        let taken = vertices_of(topology);
        let Some(stage) = self.stage_bound(taken).filter(|one| one.taken == taken) else {
            return [whole].into();
        };
        let strip = is_strip(topology);
        let primitives = primitives_of(topology, draw.count);
        let of = |instances, points, primitives| Sizes::of(&stage, instances, points, primitives)
            .most();
        if of(draw.instances, draw.count, primitives) <= MOST {
            return [whole].into();
        }
        let one = of(1, draw.count, primitives);
        if one <= MOST {
            let each = (MOST / one).max(1) as u32;
            return (0..draw.instances).step_by(each as usize).map(|at| Cut { instance: at,
                draw: Draw { instances: each.min(draw.instances - at),
                    first_instance: draw.first_instance + at, ..draw }, ..whole }).collect();
        }
        if strip {
            return [whole].into();
        }
        let run = (MOST / of(1, taken, 1)).max(1) as u32;
        (0..draw.instances).flat_map(|instance| {
            (0..primitives).step_by(run as usize).map(move |at| Cut { primitive: at, instance,
                draw: Draw { instances: 1, first_instance: draw.first_instance + instance,
                    first: draw.first + at * taken, count: run.min(primitives - at) * taken,
                    ..draw } })
        }).collect()
    }

    /// The passes of one piece. None where it makes nothing that is drawn.
    fn make_piece(&mut self, cut: &Cut, format: IndexFormat) -> Option<Made> {
        let Cut { draw, .. } = *cut;
        let (topology, taken) = (self.now.topology, vertices_of(self.now.topology));
        let stage = self.stage_bound(taken)?;
        self.program_of(self.now.vertex.program)?;
        if taken != stage.taken {
            self.said.lose(&format!("a draw of primitives of {taken} vertices through a geometry \
                shader that takes {} is not drawn, as Direct3D draws none", stage.taken));
            return None;
        }
        if topology == STRIP_ADJACENT {
            self.said.lose("a triangle strip with adjacency through a geometry shader is not drawn");
            return None;
        }
        let sizes = Sizes::of(&stage, draw.instances, draw.count,
            primitives_of(topology, draw.count));
        if sizes.invocations == 0 {
            return None;
        }
        if sizes.most() > MOST {
            self.said.lose(&format!("a draw of {} geometry shader invocations is not drawn: what \
                they could make is past the room a buffer between the passes has",
                sizes.invocations));
            return None;
        }
        let first = self.vertex_pass(&stage);
        let second = self.geometry_pass(&stage);
        for why in [&first, &second].into_iter().filter_map(|key| {
            self.geometry.all[key].as_ref().err().cloned()
        }).collect::<Vec<_>>() {
            self.said.lose(&format!("a draw through a geometry shader is not drawn: {why}"));
            return None;
        }
        self.ready_textures(&[0, 2]);
        self.pass_vertices(&first, cut, format, &sizes);
        let invocations = sizes.invocations as u32;
        let groups = invocations.div_ceil(64);
        let index = self.index_bytes(&draw, format);

        // The geometry shader.
        let words = [invocations, sizes.primitives, topology, sizes.points, index,
            self.now.index_offset, if draw.indexed { draw.first } else { 0 }, cut.primitive,
            cut.instance, 0, 0, 0];
        let taken = self.lie(Between::Vertices, sizes.taken);
        let places = self.lie(Between::Places, sizes.places);
        let starts = self.lie(Between::Starts, sizes.places / stage.outputs as u64 / 4);
        let made = self.lie(Between::Made, sizes.invocations * 32);
        let firsts = self.lie(Between::Firsts, sizes.invocations * 16);
        let lists = self.lie(Between::Indices, sizes.lists);
        let indices = self.indices_read(&draw);
        self.pass(&second, 2, &[taken, indices, places, starts, made], &words, groups);

        // The sums of what each made, and the lists by them.
        let counts = self.geometry.counts(&mut self.frame);
        let room = sizes.room as u32;
        let sums = self.fixed_pass(&[SUMS], &[Read, Written, Written, Told], || {
            include_str!("helpers/geometrySums.wgsl").into()
        });
        self.pass(&sums, 0, &[made, firsts, counts], &[invocations, room, stage.made, 0], 1);
        let key = [LISTS, stage.streams.len() as u32, stage.most, stage.made];
        let listing = self.fixed_pass(&key, &[Read, Read, Read, Written, Told],
            || self::lists(&stage).as_str().into());
        self.pass(&listing, 0, &[starts, made, firsts, lists], &[invocations, room, 0, 0], groups);
        self.stream_out(&stage, [places, lists, counts], room);

        let program = self.program_of(self.now.geometry.program)?;
        let stream = program.out.as_ref().map_or(0, |out| out.drawn);
        let place = stage.streams.iter().position(|&one| one == stream && one != NONE_DRAWN)?;
        program.geometry.is_ok().then(|| Made {
            drawn: Drawn { program: self.now.geometry.program, stream, registers: stage.outputs },
            topology: match stage.made {
                1 => Topology::Points,
                2 => Topology::Lines,
                _ => Topology::Triangles,
            },
            vertices: places,
            indices: lists,
            room: sizes.lists as u32,
            counts: (counts, place as u32 * COUNTS),
        })
    }

    fn lie(&mut self, of: Between, bytes: u64) -> Number {
        self.geometry.between(of as usize, bytes, &mut self.frame)
    }
    fn index_bytes(&self, draw: &Draw, format: IndexFormat) -> u32 {
        match format {
            _ if !draw.indexed => 0,
            IndexFormat::Uint16 => 2,
            _ => 4,
        }
    }
    /// A buffer of the program's read as words, or zeros where there is none.
    fn words_of(&mut self, number: u32) -> Number {
        match &mut self.objects[number as usize].object {
            Object::Buffer(buffer) if buffer.gpu != NONE => {
                buffer.touched = self.frame.number;
                buffer.gpu
            }
            _ => self.frame.zeros(16),
        }
    }
    fn indices_read(&mut self, draw: &Draw) -> Number {
        self.words_of(if draw.indexed { self.now.indices } else { 0 })
    }

    /// The vertex shader over every vertex of the draw.
    fn pass_vertices(&mut self, key: &[u32], cut: &Cut, format: IndexFormat, sizes: &Sizes) {
        let draw = cut.draw;
        let count = draw.instances * sizes.points;
        let mut words = [0; 8 + 4 * SLOTS];
        words[..7].copy_from_slice(&[count, sizes.points, self.index_bytes(&draw, format),
            self.now.index_offset, draw.first, draw.base as u32, draw.first_instance]);
        let Ok(pass) = &self.geometry.all[key] else { return };
        let streams = pass.streams.clone();
        let mut given = Vec::with_capacity(2 + streams.len());
        given.push(self.indices_read(&draw));
        given.push(self.lie(Between::Vertices, sizes.taken));
        for (at, &(slot, stride)) in streams.iter().enumerate() {
            let stream = self.now.streams[slot as usize];
            words[8 + 4 * at] = stream.offset;
            words[9 + 4 * at] = stride;
            given.push(self.words_of(stream.buffer));
        }
        let told = 8 + 4 * streams.len().max(1);
        self.pass_told(key, 0, &given, 2, &words[..told], count.div_ceil(64));
    }

    /// A pass whose words are its last binding.
    fn pass(&mut self, key: &[u32], stage: usize, given: &[Number], words: &[u32], groups: u32) {
        self.pass_told(key, stage, given, given.len(), words, groups);
    }
    /// A pass over so many groups: what it is given, its words bound at `told` among them. `stage`:
    /// of the program's shaders, whose bindings are its.
    fn pass_told(&mut self, key: &[u32], stage: usize, given: &[Number], told: usize,
        words: &[u32], groups: u32)
    {
        let Ok(pass) = &self.geometry.all[key] else { return };
        // Words are bytes one after another.
        let bytes = unsafe {
            core::slice::from_raw_parts(words.as_ptr().cast(), words.len() * 4)
        };
        let (page, offset) = self.frame.lay(bytes, bytes.len());
        let mut entries: Vec<(u32, Bound)> = Vec::with_capacity(given.len() + 1);
        for (at, &number) in given.iter().enumerate() {
            entries.push(((at + (at >= told) as usize) as u32, Bound::Buffer(number, 0, 0)));
        }
        entries.insert(told, (told as u32, Bound::Buffer(page, 0, bytes.len() as u32)));
        let given = self.groups.group(Words::group(pass.given, &entries), &mut self.frame);
        let Some(own) = &pass.own else {
            self.frame.compute(pass.pipeline, &[(given, &[offset])], groups);
            return;
        };
        let bound = if stage == 0 { &self.now.vertex } else { &self.now.geometry };
        let (group, offsets) = self.groups.gather(own, bound, &Pulls { words: &[], buffers: &[] },
            &mut self.objects, &mut self.frame, &mut self.said);
        self.frame.compute(pass.pipeline, &[(group, offsets), (given, &[offset])], groups);
    }

    // What they are, each made once.

    fn serial(&self, number: u32) -> u32 {
        self.objects[number as usize].serial
    }
    fn fixed_pass(&mut self, key: &[u32], given: &[Given], text: impl FnOnce() -> String)
        -> Vec<u32>
    {
        if !self.geometry.all.contains_key(key) {
            let given = self.groups.layout(layout(given), &mut self.frame.numbers);
            let pipeline = self.compile(&text(), &[given]);
            self.geometry.all.insert(key.into(), Ok(Pass { pipeline, own: None, given,
                streams: Vec::new() }));
        }
        key.into()
    }
    fn compile(&mut self, text: &str, layouts: &[Number]) -> Number {
        let module = self.frame.numbers.make(Kind::Shader, &Words::shader(text));
        let number = self.pipelines.ask(Kind::Compute, &Words::compute(layouts, module),
            &mut self.frame);
        self.frame.numbers.let_go(Kind::Shader, module);
        number
    }
    fn of_shader(&mut self, module: Module, given: &[Given], streams: Vec<(u32, u32)>)
        -> Result<Pass, String>
    {
        if !module.unsupported.is_empty() {
            return Err(format!("the shaders cannot be translated: {}",
                module.unsupported.join("; ")));
        }
        let own = Bindings::of(&module.entries, 16, &mut self.groups, &mut self.frame.numbers);
        let given = self.groups.layout(layout(given), &mut self.frame.numbers);
        let pipeline = self.compile(module.code.as_str(), &[own.layout, given]);
        Ok(Pass { pipeline, own: Some(own), given, streams })
    }

    fn vertex_pass(&mut self, stage: &Geometry) -> Vec<u32> {
        let now = &self.now;
        let mut key: Vec<u32> = [VERTEX, self.serial(now.vertex.program),
            self.serial(now.geometry.program), self.serial(now.layout), stage.taken].into();
        if let Object::Layout(layout) = &self.objects[now.layout as usize].object {
            key.extend(layout.slots.iter().map(|&slot| {
                now.streams.get(slot as usize).map_or(0, |one| one.stride)
            }));
        }
        if !self.geometry.all.contains_key(&key) {
            let made = self.link_vertices(stage);
            self.geometry.all.insert(key.clone(), made);
        }
        key
    }
    fn link_vertices(&mut self, stage: &Geometry) -> Result<Pass, String> {
        let damaged = || String::from("a shader whose program is damaged");
        let bytes = |number: u32| self.program_of(number).map(|one| one.bytes.clone())
            .ok_or_else(damaged);
        let (vertex, geometry) = (bytes(self.now.vertex.program)?, bytes(self.now.geometry.program)?);
        let [vertex, geometry] = [dxbc::read(&vertex).ok_or_else(damaged)?,
            dxbc::read(&geometry).ok_or_else(damaged)?];
        let options = Options::default();
        let vs = translated(&vertex, &options).ok_or_else(damaged)?;
        let mut next = translated(&geometry, &options).ok_or_else(damaged)?;
        if geometry.stage != dxbc::Stage::Geometry {
            next = stages::passed(next, stage.taken).0;
        }
        let attributes: Vec<Attribute> = vs.inputs.iter()
            .filter(|one| one.system == dxbc::system::NONE && one.register < vs.input_registers)
            .map(|one| Attribute { location: one.register, semantic: one.name, index: one.index,
                component: one.component }).collect();
        let strides: Vec<u32> = self.now.streams.iter().map(|one| one.stride).collect();
        let streams = match &self.objects[self.now.layout as usize].object {
            Object::Layout(layout) => pipeline::streams(&layout.named(), &strides, &attributes)?,
            _ if !attributes.is_empty() => return Err("no input layout is bound".into()),
            _ => Vec::new(),
        };
        if streams.iter().any(|one| one.1.rate > 1) {
            self.said.diverge("per-instance data stepping once every several instances steps every \
                instance: WebGPU steps an instance buffer by one");
        }
        let mut given = alloc::vec![Read, Written, Told];
        given.resize(3 + streams.len(), Read);
        let read = streams.iter().map(|(slot, of)| (*slot, of.stride)).collect();
        let layouts: Vec<stages::Layout> = streams.into_iter().map(|(_, of)| stages::Layout {
            instanced: of.instanced, attributes: of.attributes }).collect();
        let module = stages::vertices(&vs, &next.inputs, stage.inputs, &layouts);
        self.of_shader(module, &given, read)
    }

    fn geometry_pass(&mut self, stage: &Geometry) -> Vec<u32> {
        let key = [GEOMETRY, self.serial(self.now.geometry.program), stage.taken];
        if !self.geometry.all.contains_key(&key[..]) {
            let made = self.link_geometry(stage);
            self.geometry.all.insert(key.into(), made);
        }
        key.into()
    }
    fn link_geometry(&mut self, stage: &Geometry) -> Result<Pass, String> {
        let damaged = || String::from("a shader whose program is damaged");
        let bytes = self.program_of(self.now.geometry.program).ok_or_else(damaged)?.bytes.clone();
        let container = dxbc::read(&bytes).ok_or_else(damaged)?;
        let mut shader = translated(&container, &Options::default()).ok_or_else(damaged)?;
        if container.stage != dxbc::Stage::Geometry {
            shader = stages::passed(shader, stage.taken).0;
        }
        let module = stages::geometry(&shader, stage, false, false);
        self.of_shader(module, &[Read, Read, Written, Written, Written, Told], Vec::new())
    }

    // What is streamed out.

    fn stream_out(&mut self, stage: &Geometry, [places, lists, counts]: [Number; 3], room: u32) {
        let number = self.now.geometry.program;
        let Some(StreamOut { writes, strides, .. }) =
            self.program_of(number).and_then(|one| one.out.as_ref())
        else {
            return;
        };
        if writes.is_empty() {
            return;
        }
        let strides = *strides;
        let key = |kind| [kind, self.serial(number), stage.taken];
        let keys = [key(OUT), key(OUT_DONE)];
        let made = keys.each_ref().map(|key| {
            (!self.geometry.all.contains_key(&key[..]))
                .then(|| streamed(stage, writes, key[0] == OUT_DONE))
        });
        for (key, text) in keys.iter().zip(made) {
            let given = [Read, Read, Read, Written, Told, Written, Written, Written, Written];
            self.fixed_pass(key, &given, || text.map_or(String::new(), |text| text.as_str().into()));
        }
        let mut words = [0; 20];
        let mut given = [places, lists, counts, self.geometry.counters(&mut self.frame), NONE, NONE,
            NONE, NONE];
        for slot in 0..SLOTS_OUT {
            let bound = self.out(self.now.outs[slot]);
            given[4 + slot] = match bound {
                Some((buffer, counter, size)) => {
                    words[slot * 4..][..4].copy_from_slice(&[counter, size, strides[slot], 1]);
                    buffer
                }
                // One of its own: what two bindings write is not one buffer.
                None => self.geometry.between(Between::Unbound as usize + slot, 16,
                    &mut self.frame),
            };
        }
        words[16] = room;
        self.pass_told(&keys[0], 0, &given, 4, &words, (room * stage.made).div_ceil(64));
        self.pass_told(&keys[1], 0, &given, 4, &words, 1);
    }

    /// A buffer vertices are streamed into: on the GPU, where its bytes are counted, and how many it
    /// has.
    fn out(&mut self, number: u32) -> Option<(Number, u32, u32)> {
        let Object::Buffer(buffer) = &mut self.objects[number as usize].object else { return None };
        if buffer.gpu == NONE {
            return None;
        }
        if buffer.counter == 0 {
            if self.geometry.counted + STREAMED >= COUNTERS {
                self.said.lose("a stream-output buffer past the most this device counts is not \
                    written");
                return None;
            }
            self.geometry.counted += 1;
            buffer.counter = self.geometry.counted;
        }
        buffer.touched = self.frame.number;
        Some((buffer.gpu, STREAMED + buffer.counter - 1, buffer.size & !3))
    }

    /// What a shader streams out, by its declaration.
    pub fn set_stream_out(&mut self, number: u32, words: &[u32]) -> bool {
        // The words lie in the room till the next call.
        let mut request = unsafe { Request::at(words.as_ptr(), words.len()) };
        let Object::Program(program) = &mut self.objects[number as usize].object else {
            return false;
        };
        program.out = StreamOut::of(program, &mut request);
        program.out.is_some()
    }

    /// The buffers vertices are streamed into from here on, and where in each, or after what it
    /// has.
    pub fn stream_to(&mut self, buffers: &[u32], offsets: &[u32]) {
        self.now.outs = [0; SLOTS_OUT];
        let mut words = [0; 4 * SLOTS_OUT];
        let mut any = false;
        for (slot, (&number, &offset)) in buffers.iter().zip(offsets).take(SLOTS_OUT).enumerate() {
            self.now.outs[slot] = number;
            // Its counter is its own from the first time on, whether it is set or not.
            let out = self.out(number);
            if let Some((_, counter, _)) = out.filter(|_| offset != GOES_ON) {
                words[slot * 4..][..3].copy_from_slice(&[counter, offset, 1]);
                any = true;
            }
        }
        if any {
            self.count_pass(SET, &words, include_str!("helpers/countersSet.wgsl"));
        }
    }
    fn count_pass(&mut self, kind: u32, words: &[u32], text: &str) -> Number {
        let key = self.fixed_pass(&[kind], &[Written, Told, Written], || {
            format!("{}\n{text}", include_str!("helpers/counters.wgsl"))
        });
        let counters = self.geometry.counters(&mut self.frame);
        let counts = self.geometry.counts(&mut self.frame);
        self.pass_told(&key, 0, &[counters, counts], 1, words, 1);
        counts
    }
    /// The counts of a draw of what was last streamed into the first stream's buffer. None where
    /// nothing is bound there.
    pub fn streamed_counts(&mut self) -> Option<Number> {
        let stream = self.now.streams[0];
        let (_, counter, _) = self.out(stream.buffer).filter(|_| stream.stride != 0)?;
        let mut words = [0; 4 * SLOTS_OUT];
        words[..3].copy_from_slice(&[counter, stream.stride, stream.offset]);
        Some(self.count_pass(AUTO, &words, include_str!("helpers/countersDraw.wgsl")))
    }
    /// What the streams counted so far, into a buffer on its way back.
    pub fn streams_read(&mut self, to: Number) {
        let counters = self.geometry.counters(&mut self.frame);
        self.frame.copy_part((counters, 0), (to, 0), STREAMED * 4);
    }

    /// The passes of an object that is gone.
    pub fn forget_passes(&mut self, serial: u32) {
        let (pipelines, frame) = (&mut self.pipelines, &mut self.frame);
        self.geometry.all.retain(|key, pass| {
            let of = match key[0] {
                VERTEX => &key[1..4],
                GEOMETRY | OUT | OUT_DONE => &key[1..2],
                _ => &[],
            };
            let gone = of.contains(&serial);
            if let (true, Ok(pass)) = (gone, pass) {
                pipelines.leave(Kind::Compute, pass.pipeline, frame);
            }
            !gone
        });
    }
    /// The group a draw of what was made reads its vertices by.
    pub fn made_group(&mut self, vertices: Number) -> Number {
        let layout = self.groups.layout(made_layout(), &mut self.frame.numbers);
        self.groups.group(Words::group(layout, &[(0, Bound::Buffer(vertices, 0, 0))]),
            &mut self.frame)
    }
}

/// The primitives of so many vertices.
fn primitives_of(topology: u32, points: u32) -> u32 {
    let taken = vertices_of(topology);
    if taken == 0 {
        0
    } else if is_strip(topology) {
        (points + 1).saturating_sub(taken)
    } else {
        points / taken
    }
}
