/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The stages WebGPU has no stage for, each a compute module of its own: a compute shader, a
//! geometry shader, a hull shader, and the vertex and domain shaders run ahead of them. What one
//! writes the next reads by semantic.
use crate::declare::{self, Entry, COMPUTE};
use crate::dxbc::{system, Container, Element};
use crate::fetch::Fetch;
use crate::ir::Var;
use crate::link::{element_words, word_reader, Load};
use crate::shader::*;
use crate::sm4::{self, op};
use crate::translate::{translate, Damaged};
use crate::wgsl::{line, part, Text, LANES};
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

pub struct Module<'a> {
    pub code: Text,
    pub entries: Vec<Entry<'a>>,
    pub unsupported: Vec<String>,
}

impl<'a> Module<'a> {
    fn of(shader: &Shader<'a>) -> Self {
        let declared = declare::declare(shader, 0, COMPUTE);
        let mut unsupported = shader.unsupported.clone();
        unsupported.extend(declared.unsupported);
        Self { code: declared.text, entries: declared.entries, unsupported }
    }
    /// The module's last line.
    fn close(mut self) -> Self {
        self.code.add("}");
        self
    }
}

/// The registers a stage's functions share.
fn private(var: &str, count: u32, text: &mut Text) {
    for register in 0..count {
        line!(*text, "var<private> {var}{register}: vec4<u32>;");
    }
}

/// The body as a function over those.
fn function(name: &str, shader: &Shader, text: &mut Text) {
    line!(*text, "fn {name}() {{");
    declare::temporaries(shader, text);
    declare::body(shader, None, "", text);
    text.add("}\n");
}

pub fn compute<'a>(shader: &Shader<'a>) -> Module<'a> {
    let mut module = Module::of(shader);
    let text = &mut module.code;
    let sizes: Vec<String> =
        shader.thread_group.iter().map(|&size| format!("{}", size.max(1))).collect();
    line!(*text, "@compute @workgroup_size({})", sizes.join(", "));
    text.add("fn computeMain(@builtin(global_invocation_id) csThreadId: vec3<u32>,
    @builtin(workgroup_id) csGroupId: vec3<u32>,
    @builtin(local_invocation_id) csLocalId: vec3<u32>,
    @builtin(local_invocation_index) csFlat: u32) {
    let csThread = vec4<u32>(csThreadId, 0u);
    let csGroup = vec4<u32>(csGroupId, 0u);
    let csLocal = vec4<u32>(csLocalId, 0u);
");
    declare::registers(shader, text);
    declare::body(shader, None, "", text);
    module.close()
}

/// What a geometry shader takes and makes.
#[derive(Clone)]
pub struct Geometry {
    /// The vertices of a primitive it takes, and of one it makes: a strip is made a list.
    pub taken: u32,
    pub made: u32,
    /// The vertices it may emit to a stream.
    pub most: u32,
    pub instances: u32,
    pub streams: Vec<u32>,
    pub inputs: u32,
    pub outputs: u32,
}

/// The same, as its declarations say it.
pub fn geometry_facts(container: &Container, inputs: u32, outputs: u32) -> Geometry {
    let mut facts = Geometry { taken: 1, made: 1, most: 1, instances: 1, streams: Vec::new(),
        inputs: inputs.max(1), outputs: outputs.max(1) };
    let program = sm4::decode(&container.tokens);
    for one in &program.code {
        let first = program.extra_of(one).first().copied().unwrap_or(1).max(1);
        match one.opcode {
            op::DCL_GS_INPUT_PRIMITIVE => facts.taken = match one.control & 0x3f {
                count @ 1..=3 => count,
                6 => 4,
                7 => 6,
                // A patch of n points is numbered 7 + n.
                patch @ 8.. => patch - 7,
                _ => 1,
            },
            op::DCL_GS_OUTPUT_PRIMITIVE_TOPOLOGY => facts.made = match one.control & 0x7f {
                1 => 1,
                0..=3 => 2,
                _ => 3,
            },
            op::DCL_MAX_OUTPUT_VERTEX_COUNT => facts.most = first,
            op::DCL_GS_INSTANCE_COUNT => facts.instances = first,
            op::DCL_STREAM => facts.streams.extend(program.operand(one, 0).number()),
            _ => (),
        }
    }
    if facts.streams.is_empty() {
        facts.streams.push(0);
    }
    facts
}

/// A geometry shader, an invocation a primitive and instance. The primitive's vertices are found as
/// the input assembler finds them - an odd triangle of a strip has its first two swapped, one that
/// holds a cut index is none - and each vertex emitted is stored at the next place of its stream.
///
/// `limited`: the draw's count is the GPU's, and an invocation past it does nothing. `instanced`:
/// so are its instances.
pub fn geometry<'a>(shader: &Shader<'a>, stage: &Geometry, limited: bool, instanced: bool)
    -> Module<'a>
{
    let mut module = Module::of(shader);
    let text = &mut module.code;
    let Geometry { taken, made, most, instances, inputs, outputs, .. } = *stage;
    let streams = stage.streams.len();
    text.add("struct GsParams { invocations: u32, prims: u32, topology: u32, points: u32,
    indexBytes: u32, indexOffset: u32, first: u32, primitiveBase: u32,
    instanceBase: u32, pad0: u32, pad1: u32, pad2: u32, }
@group(1) @binding(0) var<storage, read> gsIn: array<vec4<u32>>;
@group(1) @binding(1) var<storage, read> gsIndices: array<u32>;
@group(1) @binding(2) var<storage, read_write> gsVertices: array<vec4<u32>>;
@group(1) @binding(3) var<storage, read_write> gsStarts: array<u32>;
@group(1) @binding(4) var<storage, read_write> gsCounts: array<vec4<u32>>;
@group(1) @binding(5) var<uniform> gsParams: GsParams;
");
    if limited {
        text.add("@group(1) @binding(6) var<storage, read> gsLimit: array<u32>;\n");
    }
    line!(*text, "var<private> vgs: array<array<vec4<u32>, {inputs}>, {taken}>;");
    private("o", outputs, text);
    text.add("var<private> primitiveId: u32;
var<private> gsInstance: u32;
var<private> gsInvocation: u32;
var<private> gsEmitted: vec4<u32>;
var<private> gsMade: vec4<u32>;
var<private> gsStrip: vec4<u32>;
fn gsSlot(stream: u32) -> u32 {
    switch (stream) {
");
    for (slot, stream) in stage.streams.iter().enumerate() {
        line!(*text, "        case {stream}u: {{ return {slot}u; }}");
    }
    part!(*text, "        default: {{ return {streams}u; }}
    }}
}}
fn gsEmit(stream: u32) {{
    let s = gsSlot(stream);
    if (s >= {streams}u || gsEmitted[s] >= {most}u) {{ return; }}
    let at = (gsInvocation * {streams}u + s) * {most}u + gsEmitted[s];
");
    for register in 0..outputs {
        line!(*text, "    gsVertices[at * {outputs}u + {register}u] = o{register};");
    }
    part!(*text, "    gsStarts[at] = select(0u, 1u, gsStrip[s] == 0u);
    gsEmitted[s] += 1u;
    gsStrip[s] += 1u;
    if (gsStrip[s] >= {made}u) {{ gsMade[s] += 1u; }}
}}
fn gsCut(stream: u32) {{
    let s = gsSlot(stream);
    if (s < {streams}u) {{ gsStrip[s] = 0u; }}
}}
fn gsCutAt(position: u32) -> bool {{
    if (gsParams.indexBytes == 0u) {{ return false; }}
    let b = gsParams.indexOffset + (gsParams.first + position) * gsParams.indexBytes;
    if ((b >> 2u) >= arrayLength(&gsIndices)) {{ return false; }}
    let word = gsIndices[b >> 2u];
    if (gsParams.indexBytes == 2u) {{
        return extractBits(word, (b & 2u) * 8u, 16u) == 0xffffu;
    }}
    return word == 0xffffffffu;
}}
");
    function("gsBody", shader, text);
    // A draw cut in runs numbers its primitives on.
    part!(*text, "@compute @workgroup_size(64)
fn geometryMain(@builtin(global_invocation_id) id: vec3<u32>) {{
    if (id.x >= gsParams.invocations) {{ return; }}
    gsInvocation = id.x;
    gsInstance = id.x % {instances}u;
    let gsFlat = id.x / {instances}u;
    let gsDrawn = gsFlat / max(1u, gsParams.prims);
    let gsPrim = gsFlat % max(1u, gsParams.prims);
    primitiveId = gsPrim + gsParams.primitiveBase;
    var gsAt: array<u32, {taken}>;
    var gsWhole = true;
    let gsStripped = gsParams.topology == 3u || gsParams.topology == 5u || \
gsParams.topology == 11u || gsParams.topology == 13u;
    for (var j = 0u; j < {taken}u; j++) {{
        gsAt[j] = select(gsPrim * {taken}u + j, gsPrim + j, gsStripped);
        if (gsStripped && gsCutAt(gsAt[j])) {{ gsWhole = false; }}
    }}
");
    if limited {
        let less = taken.wrapping_sub(1);
        part!(*text, "    let gsHeld = select(gsLimit[0] / {taken}u, max(gsLimit[0], {less}u) - \
{less}u, gsStripped);
    if (gsPrim + gsParams.primitiveBase >= gsHeld) {{ gsWhole = false; }}
");
    }
    if instanced {
        text.add("    if (gsDrawn + gsParams.instanceBase >= gsLimit[1]) { gsWhole = false; }\n");
    }
    if taken == 3 {
        // The strip's first triangle: after the last cut index, or the first.
        text.add("    if (gsWhole && gsParams.topology == 5u) {
        var gsFrom = 0u;
        if (gsParams.indexBytes != 0u) {
            gsFrom = gsPrim;
            loop {
                if (gsFrom == 0u || gsCutAt(gsFrom - 1u)) { break; }
                gsFrom -= 1u;
            }
        }
        if (((gsPrim - gsFrom) & 1u) == 1u) {
            let gsFirst = gsAt[0];
            gsAt[0] = gsAt[1];
            gsAt[1] = gsFirst;
        }
    }
");
    }
    part!(*text, "    if (gsWhole) {{
        for (var j = 0u; j < {taken}u; j++) {{
            for (var reg = 0u; reg < {inputs}u; reg++) {{
                vgs[j][reg] = gsIn[(gsDrawn * gsParams.points + gsAt[j]) * {inputs}u + reg];
            }}
        }}
        gsBody();
    }}
    gsCounts[id.x * 2u] = gsMade;
    gsCounts[id.x * 2u + 1u] = gsEmitted;
");
    module.close()
}

/// What the tessellator is told of a hull shader, and how big each of its records is.
#[derive(Clone, Copy, Default)]
pub struct Patch {
    /// 0 lines, 1 triangles, 2 quads.
    pub domain: u32,
    pub partitioning: u32,
    pub output: u32,
    pub taken: u32,
    pub made: u32,
    pub inputs: u32,
    pub outputs: u32,
    pub constants: u32,
}

fn registers_of(elements: &[Element]) -> u32 {
    elements.iter().map(|one| one.register.saturating_add(1)).fold(1, u32::max)
}

struct Phase {
    kind: u32,
    from: usize,
    to: usize,
}

/// A program's phases, each from after its token to the next's, and where the first begins.
fn phases(tokens: &[u32], patch: &mut Patch) -> (Vec<Phase>, usize) {
    let mut phases: Vec<Phase> = Vec::new();
    let (mut at, mut shared) = (0usize, tokens.len());
    for one in &sm4::decode(tokens).code {
        let control = one.control;
        match one.opcode {
            op::HS_CONTROL_POINT_PHASE | op::HS_FORK_PHASE | op::HS_JOIN_PHASE => {
                match phases.last_mut() {
                    Some(last) => last.to = at,
                    None => shared = at,
                }
                phases.push(Phase { kind: one.opcode, from: at + one.length as usize,
                    to: tokens.len() });
            }
            op::DCL_INPUT_CONTROL_POINT_COUNT => patch.taken = control & 0x3f,
            op::DCL_OUTPUT_CONTROL_POINT_COUNT => patch.made = control & 0x3f,
            op::DCL_TESS_DOMAIN => patch.domain = (control & 3).checked_sub(1).unwrap_or(1),
            // The tokens are one past Direct3D's: zero is none said.
            op::DCL_TESS_PARTITIONING => patch.partitioning = (control & 7).saturating_sub(1),
            op::DCL_TESS_OUTPUT_PRIMITIVE => patch.output = (control & 7).saturating_sub(1),
            _ => (),
        }
        at = at.saturating_add(one.length as usize);
    }
    (phases, shared)
}

/// What a later phase binds past those before it.
fn merge<'a>(all: &mut Shader<'a>, one: Shader<'a>) {
    macro_rules! union {
        ($($list:ident)*) => {$(
            for item in one.$list {
                if !all.$list.iter().any(|other| other.slot == item.slot) {
                    all.$list.push(item);
                }
            }
        )*};
    }
    union!(buffers textures samplers uavs);
    for name in one.helpers {
        if !all.helpers.contains(&name) {
            all.helpers.push(name);
        }
    }
}

/// A hull shader, an invocation a patch: its control point phase once for each point made, or the
/// points taken handed on, then every fork phase and every join phase once for each instance, and
/// the points, the constants and the tessellator's record of the patch written out. Each phase is
/// a function over the stage's registers.
pub fn hull<'a>(container: &Container<'a>, with: &Options<'a>)
    -> Result<(Module<'a>, Patch), Damaged>
{
    let mut patch = Patch { domain: 1, ..Patch::default() };
    let tokens = &container.tokens;
    let (phases, shared) = phases(tokens, &mut patch);
    let shared = &tokens[..shared.min(tokens.len())];
    patch.taken = patch.taken.max(1);
    patch.made = patch.made.max(1);
    patch.inputs = registers_of(&container.inputs);
    patch.outputs = registers_of(&container.outputs);
    // An output the signature leaves out is written all the same, and the constants are read by
    // this stride.
    patch.constants = registers_of(&container.constants);
    let Patch { taken, made, inputs, outputs, .. } = patch;
    let (mut functions, mut calls) = (Text::default(), Text::default());
    let mut all: Option<Shader> = None;
    let mut unsupported = Vec::new();
    let pointed = phases.iter().any(|one| one.kind == op::HS_CONTROL_POINT_PHASE);
    let mut joined = false;
    if !pointed {
        part!(calls, "    for (var cp = 0u; cp < {}u; cp++) {{
        for (var reg = 0u; reg < {}u; reg++) {{
            vocp[cp][reg] = vicp[cp][reg];
        }}
    }}
", taken.min(made), inputs.min(outputs));
    }
    for (index, phase) in phases.iter().enumerate() {
        let points = phase.kind == op::HS_CONTROL_POINT_PHASE;
        let own = tokens.get(phase.from..phase.to).unwrap_or(&[]);
        let written = if points { Var::HullPointOutputs } else { Var::HullConstantOutputs };
        let options = Options { outputs: written, ..with.clone() };
        let mut shader = translate(container, &[shared, own].concat(), &options)?;
        if !points {
            patch.constants = patch.constants.max(shader.output_registers);
        }
        unsupported.append(&mut shader.unsupported);
        let constants = format!("icb_p{index}");
        declare::immediates(&constants, &shader.immediates, &mut functions);
        line!(functions, "fn hsPhase{index}() {{");
        declare::temporaries(&shader, &mut functions);
        crate::wgsl::body(&shader.ir, &constants, "    return;", &mut functions);
        functions.add("}\n");
        if points {
            part!(calls, "    for (var cp = 0u; cp < {made}u; cp++) {{
        hsControlPoint = cp;
        cpo = array<vec4<u32>, {outputs}>();
        hsPhase{index}();
        vocp[cp] = cpo;
    }}
");
        } else {
            if phase.kind == op::HS_JOIN_PHASE && !joined {
                joined = true;
                calls.add("    vpc = pc;\n");
            }
            let program = sm4::decode(own);
            let instances = program.code.iter().find(|one| matches!(one.opcode,
                op::DCL_HS_FORK_PHASE_INSTANCE_COUNT | op::DCL_HS_JOIN_PHASE_INSTANCE_COUNT))
                .and_then(|one| program.extra_of(one).first().copied()).unwrap_or(1);
            part!(calls, "    for (var i = 0u; i < {instances}u; i++) {{
        hsInstance = i;
        hsPhase{index}();
    }}
");
        }
        match &mut all {
            Some(all) => merge(all, shader),
            None => all = Some(shader),
        }
    }
    let constants = patch.constants;

    // The tess factors, in the order the tessellator takes them.
    let mut factors: [String; 6] = core::array::from_fn(|_| String::from("0.0"));
    for element in &container.constants {
        let slot = match element.system {
            system::QUAD_EDGE | system::TRI_EDGE => element.index as usize,
            system::QUAD_INSIDE => (element.index as usize).saturating_add(4),
            system::TRI_INSIDE => 3,
            system::LINE_DENSITY => 0,
            system::LINE_DETAIL => 1,
            _ => continue,
        };
        if let Some(factor) = factors.get_mut(slot) {
            *factor = format!("bitcast<f32>(pc[{}].{})", element.register,
                LANES[element.first() as usize]);
        }
    }

    let mut all = match all {
        Some(all) => all,
        None => {
            let options = Options { outputs: Var::HullConstantOutputs, ..with.clone() };
            translate(container, shared, &options)?
        }
    };
    all.immediates.clear();
    all.unsupported = unsupported;
    let mut module = Module::of(&all);
    let text = &mut module.code;
    part!(*text, "struct TessPatch {{ kind: vec4<u32>, f0: vec4<f32>, f1: vec4<f32>, }}
@group(1) @binding(0) var<storage, read> hsIn: array<vec4<u32>>;
@group(1) @binding(1) var<storage, read_write> hsOutPoints: array<vec4<u32>>;
@group(1) @binding(2) var<storage, read_write> hsOutConstants: array<vec4<u32>>;
@group(1) @binding(3) var<storage, read_write> hsPatches: array<TessPatch>;
@group(1) @binding(4) var<uniform> hsParams: vec4<u32>;
var<private> vicp: array<array<vec4<u32>, {inputs}>, {taken}>;
var<private> vocp: array<array<vec4<u32>, {outputs}>, {made}>;
var<private> cpo: array<vec4<u32>, {outputs}>;
var<private> pc: array<vec4<u32>, {constants}>;
var<private> vpc: array<vec4<u32>, {constants}>;
var<private> hsControlPoint: u32;
var<private> hsInstance: u32;
var<private> primitiveId: u32;
");
    text.text(&functions);
    // Patches of every instance in a row: a primitive's ID counts each instance's from zero.
    part!(*text, "@compute @workgroup_size(64)
fn hullMain(@builtin(global_invocation_id) id: vec3<u32>) {{
    if (id.x >= hsParams.x) {{ return; }}
    let hsPatch = id.x;
    primitiveId = hsPatch % max(1u, hsParams.y);
    for (var cp = 0u; cp < {taken}u; cp++) {{
        for (var reg = 0u; reg < {inputs}u; reg++) {{
            vicp[cp][reg] = hsIn[(hsPatch * {taken}u + cp) * {inputs}u + reg];
        }}
    }}
");
    text.text(&calls);
    let Patch { domain, partitioning, output, .. } = patch;
    part!(*text, "    for (var cp = 0u; cp < {made}u; cp++) {{
        for (var reg = 0u; reg < {outputs}u; reg++) {{
            hsOutPoints[(hsPatch * {made}u + cp) * {outputs}u + reg] = vocp[cp][reg];
        }}
    }}
    for (var reg = 0u; reg < {constants}u; reg++) {{
        hsOutConstants[hsPatch * {constants}u + reg] = pc[reg];
    }}
    hsPatches[hsPatch] = TessPatch(vec4<u32>({domain}u, {partitioning}u, {output}u, 0u),
        vec4<f32>({}), vec4<f32>({}, {}, 0.0, 0.0));
", factors[..4].join(", "), factors[4], factors[5]);
    Ok((module.close(), patch))
}

/// What one stage wrote copied into the registers the next reads, each element where its own
/// signature has it. One nothing was written for is left as it was.
fn copy(from: &[Element], to: &[Element], read: impl Fn(u32) -> String,
    write: impl Fn(u32) -> String, text: &mut Text)
{
    for element in to {
        let Some(source) = from.iter().find(|one| one.same(element)) else { continue };
        for lane in element.first()..4 {
            let other = source.first() + lane - element.first();
            if element.mask >> lane & 1 != 0 && other < 4 {
                line!(*text, "{}.{} = {}.{};", write(element.register), LANES[lane as usize],
                    read(source.register), LANES[other as usize]);
            }
        }
    }
}

/// What the stage wrote, at the registers the next reads it from, stored at its place.
fn hand_on(shader: &Shader, inputs: &[Element], registers: u32, name: &str, out: &str,
    text: &mut Text)
{
    let count = registers.max(1);
    line!(*text, "    var {name}: array<vec4<u32>, {count}>;");
    let written: Vec<Element> = shader.outputs.iter().copied()
        .filter(|one| one.register < shader.output_registers).collect();
    copy(&written, inputs, |register| format!("o{register}"),
        |register| format!("    {name}[{register}]"), text);
    part!(*text, "    for (var reg = 0u; reg < {count}u; reg++) {{
        {out}[id.x * {count}u + reg] = {name}[reg];
    }}
");
}

/// The vertex stage of a draw of a geometry shader's vertices: each is read whole at its place, in
/// the third group.
pub fn drawn<'a>(shader: &Shader<'a>, stream: u32, registers: u32) -> (Shader<'a>, Load) {
    let mut drawn = Shader::empty();
    drawn.outputs = shader.outputs.iter().copied().filter(|one| one.stream == stream).collect();
    drawn.output_registers = registers;
    declare::read_made(&drawn.ir, registers);
    let mut text = Text::default();
    text.add("@group(2) @binding(0) var<storage, read> gsVertices: array<vec4<u32>>;\n");
    (drawn, Load { text, params: "@builtin(vertex_index) gsVertex: u32", load: Text::default(),
        primitive: None })
}

/// The shader a vertex or a domain shader's program is as a geometry shader, to stream out what it
/// wrote: it passes each primitive on.
pub fn passed<'a>(shader: Shader<'a>, taken: u32) -> (Shader<'a>, Geometry) {
    let registers = shader.output_registers.max(1);
    let mut passes = Shader::empty();
    passes.inputs = shader.outputs.clone();
    passes.outputs = shader.outputs;
    (passes.input_registers, passes.output_registers) = (registers, registers);
    declare::pass_through(&passes.ir, taken, registers);
    (passes, passing(taken, registers))
}
/// The stage that is.
pub fn passing(taken: u32, registers: u32) -> Geometry {
    Geometry { taken, made: taken, most: taken, instances: 1, streams: [0].into(),
        inputs: registers, outputs: registers }
}

pub struct Layout<'a> {
    pub instanced: bool,
    /// Each element's location, offset and format.
    pub attributes: Vec<(u32, u32, &'a str)>,
}

/// A vertex shader, an invocation a point of a draw: its vertex found as the draw finds it, its
/// elements read out of the buffers' words and decoded, and what it wrote stored where the next
/// stage reads it.
pub fn vertices<'a>(shader: &Shader<'a>, inputs: &[Element], registers: u32, streams: &[Layout])
    -> Module<'a>
{
    let mut module = Module::of(shader);
    let mut fetch = Text::default();
    for (k, stream) in streams.iter().enumerate() {
        let element =
            if stream.instanced { "vsParams.startInstance + vsInstance" } else { "vsVertex" };
        // An element far past the end reads zero: its address is not let wrap back in.
        part!(fetch, "    let vsIn{k} = vsParams.streams[{k}].y == 0u || ({element}) <= \
arrayLength(&vsStream{k}) * 4u / vsParams.streams[{k}].y;
    let vsAt{k} = vsParams.streams[{k}].x + ({element}) * vsParams.streams[{k}].y;
");
        for (location, offset, format) in &stream.attributes {
            let Some(decoder) = Fetch::of(format) else {
                module.unsupported.push(format!("vertex format {format}"));
                continue;
            };
            let at = format!("vsAt{k} + {offset}u");
            let words = element_words(&decoder, &format!("vsWord{k}"), &at);
            part!(fetch, "    if (vsIn{k} && {at} + {}u <= arrayLength(&vsStream{k}) * 4u) {{
        v{location} = {};
    }}
", decoder.bytes(), decoder.register(&words));
        }
    }
    for element in &shader.inputs {
        match element.system {
            system::VERTEX_ID => line!(fetch, "    v{}.x = vsVertexId;", element.register),
            system::INSTANCE_ID => line!(fetch, "    v{}.x = vsInstance;", element.register),
            system::NONE => (),
            other => module.unsupported.push(format!("vertex input system value {other}")),
        }
    }
    let text = &mut module.code;
    part!(*text, "struct VsParams {{ count: u32, perInstance: u32, indexBytes: u32, \
indexOffset: u32,
    first: u32, baseVertex: i32, startInstance: u32, pad: u32,
    streams: array<vec4<u32>, {}>, }}
@group(1) @binding(0) var<storage, read> vsIndices: array<u32>;
@group(1) @binding(1) var<storage, read_write> vsOut: array<vec4<u32>>;
@group(1) @binding(2) var<uniform> vsParams: VsParams;
", streams.len().max(1));
    for k in 0..streams.len() {
        line!(*text, "@group(1) @binding({}) var<storage, read> vsStream{k}: array<u32>;", 3 + k);
    }
    private("v", shader.input_registers, text);
    private("o", shader.output_registers, text);
    for k in 0..streams.len() {
        word_reader(&format!("vsWord{k}"), &format!("vsStream{k}"), text);
    }
    text.add("fn vsIndex(i: u32) -> u32 {
    let b = vsParams.indexOffset + i * vsParams.indexBytes;
    if ((b >> 2u) >= arrayLength(&vsIndices)) { return 0u; }
    let word = vsIndices[b >> 2u];
    if (vsParams.indexBytes == 2u) { return extractBits(word, (b & 2u) * 8u, 16u); }
    return word;
}
");
    function("vsBody", shader, text);
    // Direct3D's vertex ID has neither the first vertex nor the base vertex in it.
    text.add("@compute @workgroup_size(64)
fn vertexPatches(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x >= vsParams.count) { return; }
    let vsInstance = id.x / max(1u, vsParams.perInstance);
    let vsPoint = id.x % max(1u, vsParams.perInstance);
    var vsVertex = vsParams.first + vsPoint;
    var vsVertexId = vsPoint;
    if (vsParams.indexBytes != 0u) {
        vsVertexId = vsIndex(vsParams.first + vsPoint);
        vsVertex = bitcast<u32>(bitcast<i32>(vsVertexId) + vsParams.baseVertex);
    }
");
    text.text(&fetch);
    text.add("    vsBody();\n");
    hand_on(shader, inputs, registers, "hs", "vsOut", text);
    module.close()
}

/// What a domain shader reads for the tessellator's index `dsVertex`: its patch, found among the
/// patches' first indices, its domain point, and the points and constants the hull shader wrote.
pub fn domain_load(shader: &Shader, domain: &Container, hull: &Container, patch: &Patch, group: u32)
    -> Load
{
    let Patch { made, outputs, constants, .. } = *patch;
    let (mut text, mut load) = (Text::default(), Text::default());
    part!(text, "@group({group}) @binding(0) var<storage, read> dsPoints: array<vec4<u32>>;
@group({group}) @binding(1) var<storage, read> dsConstants: array<vec4<u32>>;
@group({group}) @binding(2) var<storage, read> dsUv: array<vec2<f32>>;
@group({group}) @binding(3) var<storage, read> dsIndices: array<u32>;
@group({group}) @binding(4) var<storage, read> dsOffsets: array<vec2<u32>>;
@group({group}) @binding(5) var<uniform> dsParams: vec4<u32>;
var<private> vicp: array<array<vec4<u32>, {}>, {made}>;
var<private> vpc: array<vec4<u32>, {}>;
var<private> dsDomain: vec4<u32>;
var<private> primitiveId: u32;
", registers_of(&shader.inputs), registers_of(&domain.constants));
    // The last patch whose indices start at or before this one: one that made none starts where
    // the next does.
    part!(load, "    var dsLow = 0u;
    var dsHigh = max(dsParams.x, 1u) - 1u;
    loop {{
        if (dsLow >= dsHigh) {{ break; }}
        let dsMid = (dsLow + dsHigh + 1u) / 2u;
        if (dsOffsets[dsMid].y <= dsVertex) {{ dsLow = dsMid; }} else {{ dsHigh = dsMid - 1u; }}
    }}
    let dsPatch = dsLow;
    let dsAt = dsUv[dsOffsets[dsPatch].x + dsIndices[dsVertex]];
    dsDomain = bitcast<vec4<u32>>(vec4<f32>(dsAt.x, dsAt.y, {}, 0.0));
    primitiveId = dsPatch % max(1u, dsParams.y);
    for (var cp = 0u; cp < {made}u; cp++) {{
", if patch.domain == 1 { "1.0 - dsAt.x - dsAt.y" } else { "0.0" });
    copy(&hull.outputs, &shader.inputs,
        |register| format!("dsPoints[(dsPatch * {made}u + cp) * {outputs}u + {register}u]"),
        |register| format!("        vicp[cp][{register}]"), &mut load);
    load.add("    }\n");
    copy(&hull.constants, &domain.constants,
        |register| format!("dsConstants[dsPatch * {constants}u + {register}u]"),
        |register| format!("    vpc[{register}]"), &mut load);
    Load { text, params: "@builtin(vertex_index) dsVertex: u32", load, primitive: Some("primitiveId") }
}

/// A domain shader, an invocation an index the tessellator wrote, for the geometry shader or the
/// stream output after it: what it wrote is stored at the index's place.
pub fn positions<'a>(shader: &Shader<'a>, domain: &Container, hull: &Container, patch: &Patch,
    inputs: &[Element], registers: u32) -> Module<'a>
{
    let mut module = Module::of(shader);
    let load = domain_load(shader, domain, hull, patch, 1);
    let text = &mut module.code;
    text.text(&load.text);
    text.add("@group(1) @binding(6) var<storage, read_write> dsOut: array<vec4<u32>>;
@group(1) @binding(7) var<storage, read> dsCount: array<u32>;
");
    private("o", shader.output_registers, text);
    function("dsBody", shader, text);
    text.add("@compute @workgroup_size(64)
fn domainPositions(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x >= dsCount[0]) { return; }
    let dsVertex = id.x;
");
    text.text(&load.load);
    text.add("    dsBody();\n");
    hand_on(shader, inputs, registers, "next", "dsOut", text);
    module.close()
}
