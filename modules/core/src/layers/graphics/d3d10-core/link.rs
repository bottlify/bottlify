/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A vertex and a pixel stage made into two modules, the interface between them numbered once.
//!
//! Direct3D hands register n of one stage to register n of the next: a pair whose names disagree
//! reads what the register carries. So a body reads and writes numbered registers and the entry
//! points around it, with their locations, are the pair's.
use crate::declare::{self, binding, Buffer, Dimension, Entry, Kind, Sampled};
use crate::dxbc::{system, Element};
use crate::fetch::Fetch;
use crate::ir::Base;
use crate::shader::*;
use crate::wgsl::{line, part, scalar, Text, LANES};
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

/// A rasterizer's depth bias the fragment stage applies itself: floats, by their bits.
pub struct Bias {
    pub units: u32,
    pub slope: u32,
    pub clamp: u32,
}

/// The one of `count` layers or viewports this drawing of a draw goes to.
pub struct Pass {
    pub index: u32,
    pub count: u32,
}

pub struct Stream {
    pub instanced: bool,
    /// The instances each element serves; zero serves them all.
    pub rate: u32,
}

pub struct Pulled<'a> {
    pub semantic: &'a [u8],
    pub index: u32,
    pub stream: u32,
    pub offset: u32,
    pub format: &'a str,
}

/// Streams the vertex stage reads as words itself, where WebGPU cannot fetch them as buffers: a
/// stride or an offset it does not align, or a step once every several instances.
pub struct Pull<'a> {
    pub streams: Vec<Stream>,
    pub attributes: Vec<Pulled<'a>>,
    /// The vertex ID is the index less the draw's first vertex, which Direct3D does not count.
    pub based: bool,
}

/// The depth test a pixel shader makes itself before it runs.
pub struct Early<'a> {
    pub compare: &'a str,
    pub multisampled: bool,
}

pub struct Linking<'a> {
    /// The locations with a target bound; none told, every one the shader writes.
    pub targets: Option<Vec<u32>>,
    /// Each bound target's scalar, which its output is whatever the signature says: Direct3D
    /// writes an output's bits as they are.
    pub scalars: Vec<(u32, Base)>,
    pub bias: Option<Bias>,
    pub pull: Option<Pull<'a>>,
    pub layer: Option<Pass>,
    pub viewport: Option<Pass>,
    /// Alpha to coverage on one sample, which WebGPU has with several only.
    pub alpha_coverage: bool,
    pub samples: u32,
    pub early: Option<Early<'a>>,
    /// The first target is blended by the second output as well.
    pub dual_source: bool,
    /// The device clips by the distances a vertex writes.
    pub clips: bool,
    /// The device numbers a draw's primitives for the fragment stage (`primitive-index`).
    pub numbers: bool,
}

/// How the vertex stage fills its registers where no vertex buffer does.
pub struct Load {
    pub text: Text,
    pub params: &'static str,
    pub load: Text,
    /// The primitive the vertex is of, where what is drawn is not what the program has: a patch.
    pub primitive: Option<&'static str>,
}

pub struct Attribute<'a> {
    pub location: u32,
    pub semantic: &'a [u8],
    pub index: u32,
    pub component: u32,
}

pub struct Linked<'a> {
    pub vertex: Text,
    pub fragment: Text,
    pub groups: [Vec<Entry<'a>>; 2],
    pub attributes: Vec<Attribute<'a>>,
    pub targets: Vec<u32>,
    pub unsupported: Vec<String>,
    /// What the pixel shader reads and no stage before it writes: it is zero.
    pub unwritten: Vec<String>,
}

pub fn base_of(component: u32) -> Base {
    match component {
        1 => Base::Uint,
        2 => Base::Int,
        _ => Base::Float,
    }
}

/// A register's words as a vector of a target or a varying.
fn of_words(value: &str, base: Base) -> String {
    if base == Base::Uint {
        String::from(value)
    } else {
        format!("bitcast<vec4<{}>>({value})", scalar(base))
    }
}
/// And back.
fn to_words(value: &str, base: Base) -> String {
    if base == Base::Uint { String::from(value) } else { format!("bitcast<vec4<u32>>({value})") }
}

fn semantic(element: &Element) -> String {
    let mut name: String =
        element.name.iter().map(|&byte| byte.to_ascii_uppercase() as char).collect();
    let _ = core::fmt::Write::write_fmt(&mut name, format_args!("{}", element.index));
    name
}

fn add(list: &mut String, value: &str) {
    if !list.is_empty() {
        list.push_str(", ");
    }
    list.push_str(value);
}

/// The member a primitive's layer or viewport travels as.
/// What one stage may hand the next as it does any value of its own.
fn handed(value: u32) -> bool {
    matches!(value, system::NONE | system::CLIP_DISTANCE | system::CULL_DISTANCE
        | system::VERTEX_ID | system::PRIMITIVE_ID | system::INSTANCE_ID | system::FRONT_FACE)
}

fn route(value: u32) -> Option<&'static str> {
    match value {
        system::TARGET_LAYER => Some("rtLayer"),
        system::VIEWPORT => Some("rtViewport"),
        _ => None,
    }
}

/// WGSL's interpolation of a float, by Direct3D's mode.
fn interpolation(mode: u32) -> &'static str {
    match mode {
        1 => " @interpolate(flat)",
        3 => " @interpolate(perspective, centroid)",
        4 => " @interpolate(linear)",
        5 => " @interpolate(linear, centroid)",
        6 => " @interpolate(perspective, sample)",
        7 => " @interpolate(linear, sample)",
        _ => "",
    }
}

#[derive(Clone, Copy)]
struct Varying {
    location: usize,
    base: Base,
    interpolate: &'static str,
}

/// Reads the four bytes at `b` of stream `k`, called `name`, whatever `b` is a multiple of.
pub fn word_reader(function: &str, name: &str, text: &mut Text) {
    part!(*text, "fn {function}(b: u32) -> u32 {{
    let w = b >> 2u;
    let n = arrayLength(&{name});
    if (w >= n) {{ return 0u; }}
    let s = (b & 3u) * 8u;
    let lo = {name}[w];
    if (s == 0u) {{ return lo; }}
    let hi = select(0u, {name}[min(w + 1u, n - 1u)], w + 1u < n);
    return (lo >> s) | (hi << (32u - s));
}}
");
}

/// The words an element is read from, one a call of `function`.
pub fn element_words(fetch: &Fetch, function: &str, at: &str) -> Vec<String> {
    (0..fetch.bytes().div_ceil(4)).map(|word| format!("{function}({at} + {}u)", word * 4)).collect()
}

/// A pair being linked: the parts of its two modules.
struct Pair<'a, 's> {
    vs: &'s Shader<'a>,
    ps: &'s Shader<'a>,
    linking: &'s Linking<'a>,
    unsupported: Vec<String>,
    attributes: Vec<Attribute<'a>>,
    vertex_entries: Vec<Entry<'a>>,
    vertex_text: Text,
    vertex_in: Text,
    vertex_load: Text,
    vertex_out: Text,
    vertex_result: String,
    registers: Vec<(u32, Varying)>,
    semantics: Vec<(Element<'a>, Varying)>,
    /// What travels past the varyings: distances, and where a primitive goes.
    extra: usize,
    routes: Vec<(&'static str, String)>,
    cut_in: Text,
    cut_load: Text,
    clip_count: usize,
    /// The primitive a patch's vertex is of.
    primitive: Option<&'static str>,
    /// The fragment stage reads the device's own number of it.
    numbered: bool,
    unwritten: Vec<String>,
    pixel_in: Text,
    pixel_load: Text,
    /// The member the fragment's position comes as.
    position: Option<String>,
    pixel_out: Text,
    pixel_result: String,
    targets: Vec<u32>,
}

impl<'a> Pair<'a, '_> {
    /// The streams the stage reads itself, filling the registers of the inputs they carry.
    fn pull(&mut self, pull: &Pull<'a>) -> Vec<u32> {
        let count = (pull.streams.len() + pull.based as usize).max(1);
        let text = &mut self.vertex_text;
        line!(*text, "@group(0) @binding({}) var<uniform> vsPulls: array<vec4<u32>, {count}>;",
            binding::PULL_PARAMS);
        let entry = |binding, buffer| Entry { binding, visibility: declare::VERTEX,
            kind: Kind::Buffer(buffer, 0) };
        self.vertex_entries.push(entry(binding::PULL_PARAMS, Buffer::Uniform));
        // The streams find their element by indices a struct may name once each.
        self.vertex_in.add("    @builtin(vertex_index) vsVertexIndex: u32,
    @builtin(instance_index) vsInstanceIndex: u32,
");
        for (k, stream) in pull.streams.iter().enumerate() {
            let binding = binding::PULL + k as u32;
            line!(*text, "@group(0) @binding({binding}) var<storage, read> vsPull{k}: \
                array<u32>;");
            word_reader(&format!("vsPullWord{k}"), &format!("vsPull{k}"), text);
            self.vertex_entries.push(entry(binding, Buffer::ReadOnly));
            // Per-instance elements are counted from the first instance, which the index leaves
            // out.
            let element = if !stream.instanced {
                String::from("in.vsVertexIndex")
            } else if stream.rate == 0 {
                format!("vsPulls[{k}].w")
            } else {
                format!("(vsPulls[{k}].w + in.vsInstanceIndex / {}u)", stream.rate)
            };
            line!(self.vertex_load,
                "    let vsPullAt{k} = vsPulls[{k}].x + {element} * vsPulls[{k}].y;");
        }
        let mut pulled = Vec::new();
        for element in &self.vs.inputs {
            if element.system != system::NONE || element.register >= self.vs.input_registers {
                continue;
            }
            let Some(attribute) = pull.attributes.iter().find(|one| {
                one.index == element.index && one.semantic.eq_ignore_ascii_case(element.name)
            }) else {
                continue;
            };
            pulled.push(element.register);
            let Some(fetch) = Fetch::of(attribute.format) else {
                self.unsupported.push(format!("vertex format {}", attribute.format));
                continue;
            };
            let k = attribute.stream;
            let at = format!("vsPullAt{k} + {}u", attribute.offset);
            let words = element_words(&fetch, &format!("vsPullWord{k}"), &at);
            // Past the buffer's end an element reads zeros.
            line!(self.vertex_load, "    if ({at} + {}u <= vsPulls[{k}].z) {{", fetch.bytes());
            line!(self.vertex_load, "        v{} = {};\n    }}", element.register,
                fetch.register(&words));
        }
        pulled
    }

    fn vertex_inputs(&mut self, load: Option<&Load>) {
        for register in 0..self.vs.input_registers {
            line!(self.vertex_load, "    var v{register}: vec4<u32> = vec4<u32>(0u);");
        }
        if let Some(load) = load {
            self.vertex_load.text(&load.load);
            self.vertex_text.text(&load.text);
            return;
        }
        let linking = self.linking;
        let pull = linking.pull.as_ref().filter(|pull| !pull.streams.is_empty() || pull.based);
        let pulled = pull.map(|pull| self.pull(pull));
        for element in &self.vs.inputs {
            let register = element.register;
            if register >= self.vs.input_registers
                || pulled.as_ref().is_some_and(|pulled| pulled.contains(&register))
            {
                continue;
            }
            match element.system {
                system::VERTEX_ID | system::INSTANCE_ID => {
                    let vertex = element.system == system::VERTEX_ID;
                    let Some(pull) = pull else {
                        line!(self.vertex_in, "    @builtin({}) v{register}: u32,",
                            if vertex { "vertex_index" } else { "instance_index" });
                        line!(self.vertex_load, "    v{register}.x = in.v{register};");
                        continue;
                    };
                    part!(self.vertex_load, "    v{register}.x = in.{}",
                        if vertex { "vsVertexIndex" } else { "vsInstanceIndex" });
                    if vertex && pull.based {
                        part!(self.vertex_load, " - vsPulls[{}].x", pull.streams.len());
                    }
                    self.vertex_load.add(";\n");
                }
                system::NONE => {
                    let base = base_of(element.component);
                    line!(self.vertex_in, "    @location({register}) v{register}: vec4<{}>,",
                        scalar(base));
                    line!(self.vertex_load, "    v{register} = {};",
                        to_words(&format!("in.v{register}"), base));
                    self.attributes.push(Attribute { location: register, semantic: element.name,
                        index: element.index, component: element.component });
                }
                other => self.unsupported.push(format!("vertex input system value {other}")),
            }
        }
    }

    /// Four distances a location, tested in the fragment stage.
    fn travelling(&mut self, values: &[String], name: &str, test: &str) {
        for (group, four) in values.chunks(4).enumerate() {
            let location = self.registers.len() + self.extra;
            self.extra += 1;
            let mut all = String::new();
            for lane in 0..4 {
                add(&mut all, four.get(lane).map_or("1.0", String::as_str));
            }
            let member = format!("    @location({location}) {name}{group}: vec4<f32>,\n");
            self.vertex_out.add(&member);
            add(&mut self.vertex_result, &format!("vec4<f32>({all})"));
            self.cut_in.add(&member);
            line!(self.cut_load, "    if (any(in.{name}{group} {test})) {{ discard; }}");
        }
    }

    fn vertex_outputs(&mut self) {
        let mut positioned = false;
        let (mut clips, mut culls) = (Vec::new(), Vec::new());
        for element in &self.vs.outputs {
            let register = element.register;
            let value = if register < self.vs.output_registers {
                format!("o{register}")
            } else {
                String::from("vec4<u32>(0u)")
            };
            if matches!(element.system, system::CLIP_DISTANCE | system::CULL_DISTANCE) {
                let clips_it = element.system == system::CLIP_DISTANCE;
                let into = if clips_it { &mut clips } else { &mut culls };
                into.extend((0..4).filter(|lane| element.mask >> lane & 1 != 0)
                    .map(|lane| format!("bitcast<f32>({value}.{})", LANES[lane])));
                // Read by the pixel shader, it is handed on as well.
                if !self.ps.inputs.iter().any(|one| one.system == element.system
                    && one.index == element.index)
                {
                    continue;
                }
            }
            if element.system == system::POSITION {
                positioned = true;
                // Invariant: a mesh drawn for its depth and then at EQUAL under another pixel
                // shader has the same position in both pipelines.
                self.vertex_out.add("    @builtin(position) @invariant position: vec4<f32>,\n");
                add(&mut self.vertex_result, &format!("bitcast<vec4<f32>>({value})"));
                continue;
            }
            if let Some(name) = route(element.system) {
                let value = format!("{value}.{}", LANES[element.first() as usize]);
                match self.routes.iter_mut().find(|one| one.0 == name) {
                    Some(one) => one.1 = value,
                    None => self.routes.push((name, value)),
                }
                continue;
            }
            if !handed(element.system) {
                self.unsupported.push(format!("vertex output system value {}", element.system));
                continue;
            }
            if self.semantics.iter().any(|(other, _)| other.same(element)) {
                continue;
            }
            // Two semantics in one register are one varying.
            if let Some(&(_, varying)) = self.registers.iter().find(|one| one.0 == register) {
                self.semantics.push((*element, varying));
                continue;
            }
            let base = base_of(element.component);
            // An integer is not interpolated; a float is as the pixel shader declares the input it
            // arrives as, both stages saying it alike as WebGPU requires.
            let interpolate = if base == Base::Float {
                let declared = self.ps.inputs.iter().any(|one| one.register == register);
                interpolation(of_slot(&self.ps.interpolation, register).filter(|_| declared)
                    .unwrap_or(0))
            } else {
                " @interpolate(flat)"
            };
            let varying = Varying { location: self.registers.len(), base, interpolate };
            self.semantics.push((*element, varying));
            self.registers.push((register, varying));
            line!(self.vertex_out, "    @location({}){interpolate} o{register}: vec4<{}>,",
                varying.location, scalar(base));
            add(&mut self.vertex_result, &of_words(&value, base));
        }
        if !positioned {
            self.unsupported.push("a vertex shader that writes no SV_Position".into());
        }
        // Where the device does not clip by them, clip distances travel and the fragment stage
        // discards where one is negative: the same cut, a distance being linear across a
        // primitive. A cull distance travels as whether each vertex is kept: a primitive none of
        // whose vertices are reads zero throughout.
        if self.linking.clips && !clips.is_empty() {
            self.clip_count = clips.len();
            line!(self.vertex_out, "    @builtin(clip_distances) clipDistances: array<f32, {}>,",
                clips.len());
            add(&mut self.vertex_result,
                &format!("array<f32, {}>({})", clips.len(), clips.join(", ")));
        } else {
            self.travelling(&clips, "clipDistance", "< vec4<f32>(0.0)");
        }
        let kept: Vec<String> =
            culls.iter().map(|value| format!("select(0.0, 1.0, {value} >= 0.0)")).collect();
        self.travelling(&kept, "cullKept", "== vec4<f32>(0.0)");
        let patch = self.primitive.filter(|_| {
            self.ps.inputs.iter().any(|one| one.system == system::PRIMITIVE_ID)
        });
        if let Some(value) = patch {
            self.routes.push(("primitive", value.into()));
        }
        self.vertex_routes();
    }

    /// The layer and viewport of a primitive, by its first vertex. WebGPU draws a pass into one
    /// layer through one viewport, so a draw that says which is drawn once for each, keeping the
    /// fragments that go there.
    fn vertex_routes(&mut self) {
        for (name, value) in &self.routes {
            let location = self.registers.len() + self.extra;
            self.extra += 1;
            let member = format!("    @location({location}) @interpolate(flat) {name}: u32,\n");
            self.vertex_out.add(&member);
            add(&mut self.vertex_result, value);
            self.cut_in.add(&member);
        }
        for (name, pass) in [("rtLayer", &self.linking.layer),
            ("rtViewport", &self.linking.viewport)]
        {
            let Some(Pass { index, count }) = pass else { continue };
            if !self.routed(name) {
                continue;
            }
            // A layer past the views' goes to the first; a viewport past the viewports to none.
            part!(self.cut_load, "    if (in.{name} != {index}u");
            if name == "rtLayer" {
                part!(self.cut_load, " && ({index}u != 0u || in.{name} < {count}u)");
            }
            self.cut_load.add(") { discard; }\n");
        }
    }
    fn routed(&self, name: &str) -> bool {
        self.routes.iter().any(|one| one.0 == name)
    }

    fn pixel_inputs(&mut self) {
        for register in 0..self.ps.input_registers {
            line!(self.pixel_load, "    var v{register}: vec4<u32> = vec4<u32>(0u);");
        }
        // The member each location comes as.
        let mut arrived: Vec<(usize, u32)> = Vec::new();
        for element in &self.ps.inputs {
            let register = element.register;
            if register >= self.ps.input_registers {
                continue;
            }
            let lane = LANES[element.first() as usize];
            let passed = self.semantics.iter().any(|one| one.0.same(element));
            let of_patch = self.routed("primitive");
            let (input, load) = (&mut self.pixel_in, &mut self.pixel_load);
            match element.system {
                system::POSITION => {
                    line!(*input, "    @builtin(position) v{register}: vec4<f32>,");
                    line!(*load, "    v{register} = bitcast<vec4<u32>>(in.v{register});");
                    self.position.get_or_insert_with(|| format!("v{register}"));
                    continue;
                }
                system::FRONT_FACE if !passed => {
                    line!(*input, "    @builtin(front_facing) v{register}: bool,");
                    line!(*load, "    v{register}.{lane} = select(0u, 0xffffffffu, in.v{register});");
                    continue;
                }
                // Reading it runs the shader once a sample, as in Direct3D.
                system::SAMPLE_INDEX => {
                    line!(*input, "    @builtin(sample_index) v{register}: u32,");
                    line!(*load, "    v{register}.{lane} = in.v{register};");
                    continue;
                }
                system::PRIMITIVE_ID if !passed => {
                    if of_patch {
                        line!(*load, "    v{register}.{lane} = in.primitive;");
                    } else if self.linking.numbers {
                        self.numbered = true;
                        line!(*input, "    @builtin(primitive_index) v{register}: u32,");
                        line!(*load, "    v{register}.{lane} = in.v{register};");
                    } else {
                        self.unsupported.push("SV_PrimitiveID in a pixel shader without \
                            primitive-index".into());
                    }
                    continue;
                }
                other if handed(other) => (),
                other => {
                    if let Some(name) = route(other) {
                        // What the vertices did not write reads zero.
                        let value = if self.routed(name) {
                            format!("in.{name}")
                        } else {
                            String::from("0u")
                        };
                        line!(self.pixel_load, "    v{register}.{lane} = {value};");
                    } else {
                        self.unsupported.push(format!("pixel input system value {other}"));
                    }
                    continue;
                }
            }
            // By its register, as the hardware passes it; one not written there, by its name.
            let varying = self.registers.iter().find(|one| one.0 == register).map(|one| one.1)
                .or_else(|| self.semantics.iter().find(|one| one.0.same(element)).map(|one| one.1));
            let Some(varying) = varying else {
                // One the shader never reads needs no output; one it reads is zero.
                if element.used != 0 {
                    self.unwritten.push(semantic(element));
                }
                continue;
            };
            let member = match arrived.iter().find(|one| one.0 == varying.location) {
                Some(&(_, member)) => member,
                None => {
                    arrived.push((varying.location, register));
                    line!(*input, "    @location({}){} v{register}: vec4<{}>,", varying.location,
                        varying.interpolate, scalar(varying.base));
                    register
                }
            };
            line!(*load, "    v{register} = {};",
                to_words(&format!("in.v{member}"), varying.base));
        }
    }

    /// The member the fragment's position comes as, one of its own where there is none.
    fn positioned(&mut self, name: &str) -> String {
        if let Some(member) = &self.position {
            return member.clone();
        }
        line!(self.pixel_in, "    @builtin(position) {name}: vec4<f32>,");
        self.position = Some(name.into());
        name.into()
    }

    fn writes(&mut self, member: &str, value: &str) {
        self.pixel_out.add("    ");
        self.pixel_out.add(member);
        self.pixel_out.add(",\n");
        add(&mut self.pixel_result, value);
    }

    fn pixel_outputs(&mut self) {
        for element in &self.ps.outputs {
            let value = if element.register < self.ps.output_registers {
                format!("o{}", element.register)
            } else {
                String::from("vec4<u32>(0u)")
            };
            // A compiler writes the depth outputs with no system value, only their names.
            let system = if element.system != system::NONE {
                element.system
            } else if element.named("SV_DEPTH") {
                system::DEPTH
            } else if element.named("SV_DEPTHGREATEREQUAL") {
                system::DEPTH_GREATER_EQUAL
            } else if element.named("SV_DEPTHLESSEQUAL") {
                system::DEPTH_LESS_EQUAL
            } else if element.named("SV_COVERAGE") {
                system::COVERAGE
            } else {
                system::NONE
            };
            let depth_like = element.name.get(..8)
                .is_some_and(|name| name.eq_ignore_ascii_case(b"SV_DEPTH"));
            match system {
                // One with none is the target its register names.
                system::TARGET | system::NONE if system == system::TARGET || !depth_like => {
                    let slot =
                        if system == system::TARGET { element.index } else { element.register };
                    self.targets.push(slot);
                    let base = of_slot(&self.linking.scalars, slot)
                        .unwrap_or_else(|| base_of(element.component));
                    let ty = scalar(base);
                    if self.linking.dual_source && slot <= 1 {
                        self.writes(&format!(
                            "@location(0) @blend_src({slot}) target{slot}: vec4<{ty}>"),
                            &of_words(&value, base));
                    } else if self.linking.targets.as_ref()
                        .is_none_or(|targets| targets.contains(&slot))
                    {
                        self.writes(&format!("@location({slot}) target{slot}: vec4<{ty}>"),
                            &of_words(&value, base));
                    }
                }
                system::DEPTH => self.writes("@builtin(frag_depth) depth: f32", "oDepth"),
                // The samples the fragment covers, with the rasterizer's.
                system::COVERAGE => self.writes("@builtin(sample_mask) mask: u32",
                    if self.ps.writes_mask { "oMask" } else { "0xffffffffu" }),
                // A depth with a promise of its direction keeps it.
                system::DEPTH_GREATER_EQUAL | system::DEPTH_LESS_EQUAL => {
                    let member = self.positioned("depthPosition");
                    let keep = if system == system::DEPTH_GREATER_EQUAL { "max" } else { "min" };
                    self.writes("@builtin(frag_depth) depth: f32",
                        &format!("{keep}(oDepth, in.{member}.z)"));
                }
                other => self.unsupported.push(format!("pixel output system value {other}")),
            }
        }
    }

    /// Direct3D's bias on the rasterized depth, by its slope across the primitive. One the shader
    /// writes itself no bias touches.
    fn bias(&mut self) -> Text {
        let mut load = Text::default();
        let Some(Bias { units, slope, clamp }) =
            self.linking.bias.as_ref().filter(|_| !self.ps.writes_depth)
        else {
            return load;
        };
        let member = self.positioned("biasPosition");
        let limit = f32::from_bits(*clamp);
        part!(load, "    let biasZ = in.{member}.z;
    let biasRaw = bitcast<f32>({units}u) + bitcast<f32>({slope}u) * \
max(abs(dpdx(biasZ)), abs(dpdy(biasZ)));
    let biasedDepth = biasZ + ");
        if limit > 0.0 {
            line!(load, "min(biasRaw, bitcast<f32>({clamp}u));");
        } else if limit < 0.0 {
            line!(load, "max(biasRaw, bitcast<f32>({clamp}u));");
        } else {
            load.add("biasRaw;\n");
        }
        self.writes("@builtin(frag_depth) depth: f32", "biasedDepth");
        load
    }
}

fn structure(name: &str, members: &Text, text: &mut Text) {
    if !members.is_empty() {
        line!(*text, "struct {name} {{");
        text.text(members);
        text.add("};\n");
    }
}

pub fn program<'a>(vs: &Shader<'a>, ps: &Shader<'a>, linking: &Linking<'a>, load: Option<&Load>)
    -> Linked<'a>
{
    let vertex_stage = declare::declare(vs, 0, declare::VERTEX);
    let mut pixel_stage = declare::declare(ps, 1, declare::FRAGMENT);
    let mut unsupported = vs.unsupported.clone();
    unsupported.extend(ps.unsupported.iter().cloned());
    unsupported.extend(vertex_stage.unsupported);
    unsupported.append(&mut pixel_stage.unsupported);
    let mut pair = Pair {
        vs, ps, linking, unsupported,
        attributes: Vec::new(),
        vertex_entries: vertex_stage.entries,
        vertex_text: vertex_stage.text,
        vertex_in: Text::default(),
        vertex_load: Text::default(),
        vertex_out: Text::default(),
        vertex_result: String::new(),
        registers: Vec::new(),
        semantics: Vec::new(),
        extra: 0,
        routes: Vec::new(),
        cut_in: Text::default(),
        cut_load: Text::default(),
        clip_count: 0,
        primitive: load.and_then(|load| load.primitive),
        numbered: false,
        unwritten: Vec::new(),
        pixel_in: Text::default(),
        pixel_load: Text::default(),
        position: None,
        pixel_out: Text::default(),
        pixel_result: String::new(),
        targets: Vec::new(),
    };
    pair.vertex_inputs(load);
    pair.vertex_outputs();
    pair.pixel_inputs();
    pair.pixel_outputs();
    let bias = pair.bias();
    pair.pixel_in.text(&pair.cut_in);

    let mut vertex = Text::default();
    if pair.clip_count > 0 {
        vertex.add("enable clip_distances;\n");
    }
    vertex.text(&pair.vertex_text);
    structure("VertexIn", &pair.vertex_in, &mut vertex);
    vertex.add("struct VertexOut {\n");
    vertex.text(&pair.vertex_out);
    let params = load.map_or(if pair.vertex_in.is_empty() { "" } else { "in: VertexIn" },
        |load| load.params);
    line!(vertex, "}};\n@vertex fn vertexMain({params}) -> VertexOut {{");
    vertex.text(&pair.vertex_load);
    declare::registers(vs, &mut vertex);
    declare::body(vs, Some(&format!("VertexOut({})", pair.vertex_result)), "", &mut vertex);
    vertex.add("}");

    // On one sample Direct3D covers the pixel by the first target's alpha: the fragment is kept
    // where that reaches half.
    let first = ps.outputs.iter().filter(|_| linking.alpha_coverage).find(|element| {
        element.register < ps.output_registers && match element.system {
            system::TARGET => element.index == 0,
            system::NONE => element.register == 0,
            _ => false,
        }
    });
    let coverage = first.map_or(String::new(), |element| {
        format!("if (bitcast<f32>(o{}.w) < 0.5) {{ discard; }}", element.register)
    });
    if ps.reads_mask {
        pair.pixel_in.add("    @builtin(sample_mask) coverage: u32,\n");
        pair.pixel_load.add("    let vCoverage = in.coverage;\n");
    }
    let mut early = Text::default();
    if let Some(Early { compare, multisampled }) = &linking.early {
        let member = pair.positioned("earlyPosition");
        line!(pixel_stage.text, "@group(1) @binding({}) var earlyDepth: texture_depth{}_2d;",
            binding::EARLY_DEPTH, if *multisampled { "_multisampled" } else { "" });
        pixel_stage.entries.push(Entry {
            binding: binding::EARLY_DEPTH,
            visibility: declare::FRAGMENT,
            kind: Kind::Texture(Sampled::Depth, Dimension::Two, *multisampled),
        });
        line!(early, "    if (!(in.{member}.z {compare} textureLoad(earlyDepth, \
            vec2<i32>(in.{member}.xy), 0))) {{ discard; }}");
    }

    let mut fragment = Text::default();
    if linking.dual_source {
        fragment.add("enable dual_source_blending;\n");
    }
    if pair.numbered {
        fragment.add("enable primitive_index;\n");
    }
    // Direct3D leaves a slope taken in divergent flow undefined and does not refuse the shader;
    // compilers sample inside branches WGSL's analysis would reject.
    fragment.add("diagnostic(off, derivative_uniformity);\n");
    if ps.raster_samples {
        line!(fragment, "const rasterSamples: u32 = {}u;", linking.samples);
    }
    fragment.text(&pixel_stage.text);
    structure("FragmentIn", &pair.pixel_in, &mut fragment);
    structure("FragmentOut", &pair.pixel_out, &mut fragment);
    // A stage with nothing to write still runs, for what it discards.
    let writes = !pair.pixel_out.is_empty();
    line!(fragment, "@fragment fn fragmentMain({}){} {{",
        if pair.pixel_in.is_empty() { "" } else { "in: FragmentIn" },
        if writes { " -> FragmentOut" } else { "" });
    for part in [&early, &pair.cut_load, &bias, &pair.pixel_load] {
        fragment.text(part);
    }
    declare::registers(ps, &mut fragment);
    if ps.writes_depth {
        fragment.add("    var oDepth: f32 = 0.0;\n");
    }
    if ps.writes_mask {
        fragment.add("    var oMask: u32 = 0xffffffffu;\n");
    }
    let result = format!("FragmentOut({})", pair.pixel_result);
    declare::body(ps, writes.then_some(&*result), &coverage, &mut fragment);
    fragment.add("}");

    Linked {
        vertex,
        fragment,
        groups: [pair.vertex_entries, pixel_stage.entries],
        attributes: pair.attributes,
        targets: pair.targets,
        unsupported: pair.unsupported,
        unwritten: pair.unwritten,
    }
}
