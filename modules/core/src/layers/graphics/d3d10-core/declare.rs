/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What a stage declares about its body, in WGSL: its bindings and the layout entries they come
//! to, the functions over its memory, its immediate constants and its registers.
use crate::ir::{Base, Binary, Ir, Statement, Var, F4, NO_NUMBER};
use crate::library::{helper, texel, Texel};
use crate::memory::ATOMICS;
use crate::shader::*;
use crate::wgsl::{line, part, scalar, Text};
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

/// Where each kind of resource is bound within a stage's group, its slot added.
pub mod binding {
    pub const TEXTURE: u32 = 16;
    pub const SAMPLER: u32 = 144;
    /// The view over a buffer that is read: its format, first element, count and element's size.
    pub const BUFFER_VIEW: u32 = 160;
    pub const UAV: u32 = 288;
    pub const UAV_VIEW: u32 = 352;
    pub const UAV_COUNTER: u32 = 416;
    /// A vertex stream the vertex stage reads as words itself, and where each starts.
    pub const PULL: u32 = 480;
    pub const PULL_PARAMS: u32 = 512;
    /// The depth buffer a pixel shader tests itself against.
    pub const EARLY_DEPTH: u32 = 544;
}

/// The stages a binding is seen by, as WebGPU numbers them.
pub const VERTEX: u32 = 1;
pub const FRAGMENT: u32 = 2;
pub const COMPUTE: u32 = 4;

#[derive(Clone, Copy)]
pub enum Buffer {
    Uniform,
    Storage,
    ReadOnly,
}
#[derive(Clone, Copy)]
pub enum Sampled {
    Float,
    Unfilterable,
    Depth,
    Sint,
    Uint,
}
#[derive(Clone, Copy)]
pub enum Dimension {
    Two,
    TwoArray,
    Three,
    Cube,
    CubeArray,
}
#[derive(Clone, Copy)]
pub enum Filter {
    Filtering,
    NonFiltering,
    Comparison,
}

#[derive(Clone, Copy)]
pub enum Kind<'a> {
    /// And the bytes its declaration reads, zero where it says none.
    Buffer(Buffer, u32),
    /// Whether it is read as well as written.
    Storage(bool, Dimension, &'a str),
    Texture(Sampled, Dimension, bool),
    Sampler(Filter),
}

/// An entry of a bind group's layout.
#[derive(Clone, Copy)]
pub struct Entry<'a> {
    pub binding: u32,
    pub visibility: u32,
    pub kind: Kind<'a>,
}

impl Dimension {
    fn word(self) -> &'static str {
        match self {
            Dimension::Two => "2d",
            Dimension::TwoArray => "2d_array",
            Dimension::Three => "3d",
            Dimension::Cube => "cube",
            Dimension::CubeArray => "cube_array",
        }
    }
}

/// A one-dimensional texture is kept as one of two dimensions a row high. One of several samples
/// is a plain one here, but where the view bound says otherwise.
fn shape_of(dimension: u32) -> Option<Dimension> {
    use dimension::*;
    Some(match dimension {
        TEXTURE1D | TEXTURE2D | TEXTURE2DMS => Dimension::Two,
        TEXTURE1DARRAY | TEXTURE2DARRAY | TEXTURE2DMSARRAY => Dimension::TwoArray,
        TEXTURE3D => Dimension::Three,
        TEXTURECUBE => Dimension::Cube,
        TEXTURECUBEARRAY => Dimension::CubeArray,
        _ => return None,
    })
}

/// A stage being declared.
pub struct Stage<'a> {
    pub text: Text,
    pub entries: Vec<Entry<'a>>,
    pub unsupported: Vec<String>,
    group: u32,
    visibility: u32,
}

impl<'a> Stage<'a> {
    fn bind(&mut self, binding: u32, kind: Kind<'a>) {
        self.entries.push(Entry { binding, visibility: self.visibility, kind });
        part!(self.text, "@group({}) @binding({binding}) var", self.group);
    }

    fn view(&mut self, binding: u32, name: &str) {
        self.bind(binding, Kind::Buffer(Buffer::Uniform, 0));
        line!(self.text, "<uniform> {name}view: vec4<u32>;");
    }

    fn texture(&mut self, texture: &Texture) {
        let name = format!("t{}", texture.slot);
        let at = binding::TEXTURE + texture.slot;
        if texture.structure != Structure::Typed || texture.dimension == dimension::BUFFER {
            self.bind(at, Kind::Buffer(Buffer::ReadOnly, 0));
            line!(self.text, "<storage, read> {name}: array<u32>;");
            self.view(binding::BUFFER_VIEW + texture.slot, &name);
            if texture.structure != Structure::Typed {
                words(&name, false, Bounds::View, false, &mut self.text);
                return;
            }
            // The element is found here, where the binding's name is known, and decoded by the
            // helper. One past the view reads zero, as Direct3D defines it.
            part!(self.text, "fn load{name}(index: u32) -> vec4<u32> {{
    if (index >= {name}view.z) {{ return vec4<u32>(0u); }}
    let byte = ({name}view.y + index) * {name}view.w;
    let at = byte / 4u;
    let last = arrayLength(&{name}) - 1u;
    let words = vec4<u32>({name}[min(at, last)], {name}[min(at + 1u, last)], \
{name}[min(at + 2u, last)], {name}[min(at + 3u, last)]);
    return bufferElement({name}view.x, words, (byte % 4u) * 8u);
}}
");
            return;
        }
        let (base, mut sampled) = match texture.returned {
            returned::UINT => (Base::Uint, Sampled::Uint),
            returned::SINT => (Base::Int, Sampled::Sint),
            _ => (Base::Float, Sampled::Float),
        };
        let shape = shape_of(texture.dimension)
            .filter(|_| !(texture.multisampled && texture.comparison));
        let Some(mut shape) = shape else {
            self.unsupported.push(format!("texture dimension {}", texture.dimension));
            return;
        };
        let ty = if texture.multisampled {
            // A multisampled float texture is never filtered.
            if base == Base::Float {
                sampled = Sampled::Unfilterable;
            }
            shape = Dimension::Two;
            format!("texture_multisampled_2d<{}>", scalar(base))
        } else if texture.comparison || texture.depth {
            sampled = Sampled::Depth;
            format!("texture_depth_{}", shape.word())
        } else {
            if base == Base::Float && !texture.sampled {
                sampled = Sampled::Unfilterable;
            }
            format!("texture_{}<{}>", shape.word(), scalar(base))
        };
        self.bind(at, Kind::Texture(sampled, shape, texture.multisampled));
        line!(self.text, " {name}: {ty};");
    }

    fn written(&mut self, view: &Uav<'a>) {
        let name = format!("u{}", view.slot);
        let at = binding::UAV + view.slot;
        if view.words {
            self.bind(at, Kind::Buffer(Buffer::Storage, 0));
            line!(self.text, "<storage, read_write> {name}: array<atomic<u32>>;");
            // Its view: texels a row, rows a layer, width, layers.
            self.view(binding::UAV_VIEW + view.slot, &name);
            part!(self.text, "fn {name}_index(c: vec4<u32>) -> u32 {{
    if (c.x >= {name}view.z || c.y >= {name}view.y || c.z >= {name}view.w) \
{{ return 0xffffffffu; }}
    return (c.z * {name}view.y + c.y) * {name}view.x + c.x;
}}
fn {name}_load(i: u32) -> u32 {{
    if (i >= arrayLength(&{name})) {{ return 0u; }}
    return atomicLoad(&{name}[i]);
}}
fn {name}_store(i: u32, value: u32) {{
    if (i < arrayLength(&{name})) {{ atomicStore(&{name}[i], value); }}
}}
");
            if let Some(texel) = view.packed.and_then(texel) {
                packed(&name, texel, &mut self.text);
            }
            atomics(&name, &view.atomics, Bounds::Length, &mut self.text);
            return;
        }
        if view.dimension != dimension::BUFFER {
            let shape = shape_of(view.dimension).filter(|_| !matches!(view.dimension,
                dimension::TEXTURE2DMS | dimension::TEXTURE2DMSARRAY | dimension::TEXTURECUBE
                    | dimension::TEXTURECUBEARRAY));
            let (Some(shape), Some(format)) = (shape, view.format) else {
                self.unsupported.push(format!("a typed view of dimension {} in no storage format",
                    view.dimension));
                return;
            };
            self.bind(at, Kind::Storage(view.loaded, shape, format));
            line!(self.text, " {name}: texture_storage_{}<{format}, {}>;", shape.word(),
                if view.loaded { "read_write" } else { "write" });
            return;
        }
        self.bind(at, Kind::Buffer(Buffer::Storage, 0));
        line!(self.text, "<storage, read_write> {name}: array<{}>;", word_type(view.atomic));
        self.view(binding::UAV_VIEW + view.slot, &name);
        words(&name, view.atomic, Bounds::View, true, &mut self.text);
        atomics(&name, &view.atomics, Bounds::View, &mut self.text);
        if view.structure == Structure::Typed {
            part!(self.text, "fn {name}_element(index: u32) -> vec4<u32> {{
    let byte = index * {name}view.w;
    let w = byte / 4u;
    if (index >= {name}view.z) {{ return vec4<u32>(0u); }}
    return bufferElement({name}view.x, vec4<u32>({name}_word(w), {name}_word(w + 1u), \
{name}_word(w + 2u), {name}_word(w + 3u)), (byte % 4u) * 8u);
}}
");
            if let Some(one) = view.packed.and_then(texel) {
                packed_element(&name, one, view.atomic, &mut self.text);
            } else {
                part!(self.text, "fn {name}_storeElement(index: u32, value: vec4<u32>) {{
    if (index >= {name}view.z) {{ return; }}
    let e = storeElement({name}view.x, value);
    let n = storeElementCount({name}view.x);
    let w = (index * {name}view.w) / 4u;
    if (n > 0u) {{ {name}_put(w, e.x); }}
    if (n > 1u) {{ {name}_put(w + 1u, e.y); }}
    if (n > 2u) {{ {name}_put(w + 2u, e.z); }}
    if (n > 3u) {{ {name}_put(w + 3u, e.w); }}
}}
");
            }
        }
        if view.counted {
            self.bind(binding::UAV_COUNTER + view.slot, Kind::Buffer(Buffer::Storage, 0));
            line!(self.text, "<storage, read_write> {name}count: atomic<u32>;");
        }
    }
}

fn word_type(atomic: bool) -> &'static str {
    if atomic { "atomic<u32>" } else { "u32" }
}

/// Where a memory ends: where its view does, where its array does, or at so many dwords.
#[derive(Clone, Copy)]
enum Bounds {
    View,
    Length,
    Words(u32),
}

/// The lines that find a dword `at`, leaving by `out` past the end.
fn bounds(name: &str, bounds: Bounds, out: &str, text: &mut Text) {
    match bounds {
        Bounds::View => part!(*text, "    if (i >= ({name}view.z * {name}view.w) / 4u) {{ {out} }}
    let at = ({name}view.y * {name}view.w) / 4u + i;
    if (at >= arrayLength(&{name})) {{ {out} }}
"),
        Bounds::Length => part!(*text, "    if (i >= arrayLength(&{name})) {{ {out} }}
    let at = i;
"),
        Bounds::Words(count) => part!(*text, "    if (i >= {count}u) {{ {out} }}
    let at = i;
"),
    }
}

/// A memory read and written by the dword: past its end a read answers zero and a write is
/// dropped, as Direct3D defines it.
fn words(name: &str, atomic: bool, end: Bounds, written: bool, text: &mut Text) {
    line!(*text, "fn {name}_word(i: u32) -> u32 {{");
    bounds(name, end, "return 0u;", text);
    if atomic {
        line!(*text, "    return atomicLoad(&{name}[at]);\n}}");
    } else {
        line!(*text, "    return {name}[at];\n}}");
    }
    if !written {
        return;
    }
    line!(*text, "fn {name}_put(i: u32, value: u32) {{");
    bounds(name, end, "return;", text);
    if atomic {
        line!(*text, "    atomicStore(&{name}[at], value);\n}}");
    } else {
        line!(*text, "    {name}[at] = value;\n}}");
    }
}

/// The atomic operations made on a memory, each answering the value it held. A signed minimum or
/// maximum is a loop over the unsigned dword, and an exchange retries WGSL's weak one until it
/// swapped or found another value.
fn atomics(name: &str, made: &[u8], end: Bounds, text: &mut Text) {
    for &which in made {
        let (_, op) = ATOMICS[which as usize];
        line!(*text, "fn {name}_atomic_{op}(i: u32, value: u32, compare: u32) -> u32 {{");
        bounds(name, end, "return 0u;", text);
        let plain = match op {
            "iadd" => "Add",
            "and" => "And",
            "or" => "Or",
            "xor" => "Xor",
            "umax" => "Max",
            "umin" => "Min",
            "exch" => "Exchange",
            _ => "",
        };
        if !plain.is_empty() {
            line!(*text, "    return atomic{plain}(&{name}[at], value);");
        } else if op == "cmp_exch" {
            part!(*text, "    loop {{
        let r = atomicCompareExchangeWeak(&{name}[at], compare, value);
        if (r.exchanged || r.old_value != compare) {{ return r.old_value; }}
    }}
");
        } else {
            let which = &op[1..];
            part!(*text, "    loop {{
        let old = atomicLoad(&{name}[at]);
        let next = bitcast<u32>({which}(bitcast<i32>(old), bitcast<i32>(value)));
        let r = atomicCompareExchangeWeak(&{name}[at], old, next);
        if (r.exchanged) {{ return old; }}
    }}
");
        }
        text.add("}\n");
    }
}

/// The store and load of a view whose texels are packed in its words, by a texel's place. One
/// narrower than a word is cleared and set in its part of one, each an atomic, so that its
/// neighbours stored at once are kept. Past the view a load reads zeros.
fn packed(name: &str, texel: &Texel, text: &mut Text) {
    let (lanes, bits) = (4 / texel.bytes, texel.bytes * 8);
    let mask = if lanes == 1 {
        String::from("0xffffffffu")
    } else {
        format!("{}u", (1u32 << bits) - 1)
    };
    let place = if lanes == 1 {
        String::from("    let w = i;\n    let shift = 0u;")
    } else {
        format!("    let w = i / {lanes}u;\n    let shift = (i % {lanes}u) * {bits}u;")
    };
    part!(*text, "fn {name}_pack(i: u32, v: vec4<u32>) {{
    if (i == 0xffffffffu) {{ return; }}
{place}
    if (w >= arrayLength(&{name})) {{ return; }}
    let bits = ({}) & {mask};
", texel.pack);
    if lanes == 1 {
        line!(*text, "    atomicStore(&{name}[w], bits);");
    } else {
        line!(*text, "    atomicAnd(&{name}[w], ~({mask} << shift));");
        line!(*text, "    atomicOr(&{name}[w], bits << shift);");
    }
    part!(*text, "}}
fn {name}_unpack(i: u32) -> vec4<u32> {{
    if (i == 0xffffffffu) {{ return vec4<u32>(0u); }}
{place}
    if (w >= arrayLength(&{name})) {{ return vec4<u32>(0u); }}
    let b = (atomicLoad(&{name}[w]) >> shift) & {mask};
    return {};
}}
", texel.unpack);
}

/// The store of a buffer's typed view whose format is packed in a word or a part of one.
fn packed_element(name: &str, texel: &Texel, atomic: bool, text: &mut Text) {
    let (lanes, bits) = (4 / texel.bytes, texel.bytes * 8);
    let mask = if lanes == 1 {
        String::from("0xffffffffu")
    } else {
        format!("{}u", (1u32 << bits) - 1)
    };
    part!(*text, "fn {name}_storeElement(index: u32, v: vec4<u32>) {{
    if (index >= {name}view.z) {{ return; }}
    let i = {name}view.y + index;
    let w = i / {lanes}u;
    if (w >= arrayLength(&{name})) {{ return; }}
    let bits = ({}) & {mask};
", texel.pack);
    if lanes > 1 {
        part!(*text, "    let shift = (i % {lanes}u) * {bits}u;
    atomicAnd(&{name}[w], ~({mask} << shift));
    atomicOr(&{name}[w], bits << shift);
}}
");
    } else if atomic {
        line!(*text, "    atomicStore(&{name}[w], bits);\n}}");
    } else {
        line!(*text, "    {name}[w] = bits;\n}}");
    }
}

/// The immediate constants as an array called `name`.
pub fn immediates(name: &str, rows: &[[u32; 4]], text: &mut Text) {
    if rows.is_empty() {
        return;
    }
    part!(*text, "const {name} = array<vec4<u32>, {}>(", rows.len());
    for (at, [x, y, z, w]) in rows.iter().enumerate() {
        let comma = if at == 0 { "" } else { ", " };
        part!(*text, "{comma}vec4<u32>({x}u, {y}u, {z}u, {w}u)");
    }
    text.add(");\n");
}

/// A stage's bindings in one group, its memory's functions, its constants and its helpers.
pub fn declare<'a>(shader: &Shader<'a>, group: u32, visibility: u32) -> Stage<'a> {
    let mut stage = Stage {
        text: Text::default(),
        entries: Vec::new(),
        unsupported: Vec::new(),
        group,
        visibility,
    };
    for buffer in &shader.buffers {
        let size = buffer.size.max(1);
        stage.bind(buffer.slot, Kind::Buffer(Buffer::Uniform, size.saturating_mul(16)));
        line!(stage.text, "<uniform> cb{}: array<vec4<u32>, {size}>;", buffer.slot);
    }
    shader.textures.iter().for_each(|texture| stage.texture(texture));
    for sampler in &shader.samplers {
        let filter = if sampler.comparison {
            Filter::Comparison
        } else if sampler.non_filtering {
            Filter::NonFiltering
        } else {
            Filter::Filtering
        };
        stage.bind(binding::SAMPLER + sampler.slot, Kind::Sampler(filter));
        line!(stage.text, " s{}: sampler{};", sampler.slot,
            if sampler.comparison { "_comparison" } else { "" });
    }
    shader.uavs.iter().for_each(|view| stage.written(view));
    for shared in &shader.shared {
        let name = format!("g{}", shared.slot);
        line!(stage.text, "var<workgroup> {name}: array<{}, {}>;", word_type(shared.atomic),
            shared.words.max(1));
        let end = Bounds::Words(shared.words);
        words(&name, shared.atomic, end, true, &mut stage.text);
        atomics(&name, &shared.atomics, end, &mut stage.text);
    }
    immediates("icb", &shader.immediates, &mut stage.text);
    for name in &shader.helpers {
        stage.text.add(helper(name).text);
    }
    stage
}

/// The registers a body works in, but its outputs.
pub fn temporaries(shader: &Shader, text: &mut Text) {
    for register in 0..shader.temps {
        line!(*text, "    var r{register}: vec4<u32>;");
    }
    for (register, size) in &shader.arrays {
        line!(*text, "    var x{register}: array<vec4<u32>, {size}>;");
    }
}

/// The same, and its outputs.
pub fn registers(shader: &Shader, text: &mut Text) {
    temporaries(shader, text);
    for register in 0..shader.output_registers {
        line!(*text, "    var o{register}: vec4<u32>;");
    }
}

/// The body, `before` made at each return and `result` returned.
pub fn body(shader: &Shader, result: Option<&str>, before: &str, text: &mut Text) {
    let mut leave = Text::default();
    leave.add("    ");
    if !before.is_empty() {
        part!(leave, "{{ {before} ");
    }
    leave.add("return");
    if let Some(result) = result {
        part!(leave, " {result}");
    }
    leave.add(if before.is_empty() { ";" } else { "; }" });
    crate::wgsl::body(&shader.ir, "icb", leave.as_str(), text);
}

/// A body that hands each vertex of a primitive on as it came: a vertex shader's bytecode made a
/// geometry shader, to stream its vertices out.
pub fn pass_through(ir: &Ir, vertices: u32, registers: u32) {
    use crate::ir::Func;
    for vertex in 0..vertices {
        for register in 0..registers {
            let from = ir.index(ir.one(Var::GeometryInputs), ir.int(vertex as i32));
            ir.emit(Statement::Assign(ir.var(Var::Output, register),
                ir.index(from, ir.int(register as i32))));
        }
        ir.emit(Statement::Do(ir.call(Func::EmitVertex, F4, &[ir.uint(0)])));
    }
    ir.emit(Statement::Return);
}

/// A body that reads a vertex a geometry shader made into the registers its outputs are.
pub fn read_made(ir: &Ir, registers: u32) {
    for register in 0..registers {
        let first = ir.binary(Binary::Multiply, ir.var(Var::GeometryVertex, NO_NUMBER),
            ir.uint(registers));
        let at = ir.binary(Binary::Add, first, ir.uint(register));
        ir.emit(Statement::Assign(ir.var(Var::Output, register),
            ir.index(ir.one(Var::GeometryVertices), at)));
    }
    ir.emit(Statement::Return);
}
