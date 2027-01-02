/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The stages WGSL has none of, as compute passes before the draw. What a stage leaves the next
//! lies in registers, a vec4u for each scalar, vector and matrix column: of a vertex its position,
//! its point size, then what the next stage reads.

use super::feedback::Feedback;
use super::link::Program;
use super::link_stages::{Fed, Tessellation};
use super::prelude::*;
use super::types::*;
use super::versions::Stage;
use super::wgsl::{lanes, pass, prefix, Lines, Passed, Writer};

/// How a geometry stage's pass is written.
pub struct GeometryPass<'a> {
    /// What each vertex it emits has after its position (`wgsl::passed`).
    pub fields: &'a [Passed],
    /// Its primitives are the tessellator's, of which there may be fewer than invocations.
    pub limited: bool,
    /// What its numbers are read through where the caller declares them, a value of `GsParams`;
    /// else a uniform of its own.
    pub params: Option<&'a str>,
}

/// The lanes of a type a register holds, as `vec3i` has three.
pub fn width(ty: &str) -> usize {
    ty.strip_prefix("vec").and_then(|rest| rest.get(..1)?.parse().ok()).unwrap_or(1)
}

pub fn to_register(code: &str, ty: &str) -> String {
    match width(ty) {
        1 => format!("vec4u(bitcast<u32>({code}), 0u, 0u, 0u)"),
        4 => format!("bitcast<vec4u>({code})"),
        n => format!("vec4u(bitcast<vec{n}u>({code}){})", ", 0u".repeat(4 - n)),
    }
}

pub fn from_register(code: &str, ty: &str) -> String {
    match width(ty) {
        4 => format!("bitcast<{ty}>({code})"),
        n => format!("bitcast<{ty}>({code}.{})", lanes(n)),
    }
}

/// A value's parts, a register each: where it is, and its type.
pub fn leaves(source: &str, ty: &Type) -> Vec<(String, String)> {
    let mut all = Vec::new();
    pass(source, "", ty, "", &mut all);
    all.into_iter().map(|one| (one.from, one.ty)).collect()
}

/// What transform feedback captures that has registers of its own: all but the position, and the
/// point size where the vertices are the vertex stage's.
fn captured(feedback: &Option<Feedback>, vertex: bool) -> Vec<(&str, &Type)> {
    feedback.iter().flat_map(|one| &one.captured)
        .filter_map(|one| Some((&*one.path, one.ty.as_ref()?)))
        .filter(|one| one.0 != "gl_Position" && !(vertex && one.0 == "gl_PointSize"))
        .collect()
}

/// What the vertex stage's pass keeps of a vertex past its position and its size.
fn kept(program: &Program) -> Vec<(&str, &Type)> {
    let tessellated = &program.tessellated;
    let read = if program.stage(Stage::TessControl).is_some() {
        &tessellated.control
    } else if program.stage(Stage::TessEvaluation).is_some() {
        &tessellated.evaluation
    } else if program.stage(Stage::Geometry).is_some() {
        &program.geometry_inputs
    } else {
        return captured(&program.feedback, true);
    };
    read.iter().map(|one| (&*one.from, &one.ty)).collect()
}

/// The registers of a vertex the vertex stage's pass writes, each as a value.
pub fn vertex_registers(program: &Program) -> Lines {
    let p = prefix(Stage::Vertex);
    let sized = program.stage(Stage::Vertex).is_some_and(|stage| stage.uses("gl_PointSize"));
    let size = if sized { format!("{p}gl_PointSize") } else { "1.0f".into() };
    let mut all = vec![format!("bitcast<vec4u>({p}gl_Position)"), to_register(&size, "f32")];
    for (path, ty) in kept(program) {
        all.extend(leaves(&format!("{p}{path}"), ty).iter().map(|one| to_register(&one.0, &one.1)));
    }
    all
}

impl Writer<'_> {
    /// The geometry stage's pass, an invocation for each primitive and each instance of the
    /// shader: its vertices read, the shader run, and each vertex it emits stored with all it has
    /// then, whether it starts a strip, and how many there are. What it declares goes before the
    /// stage's own.
    pub(super) fn geometry_pass(&mut self, asked: &GeometryPass, initial: &Lines) -> String {
        let Some(layout) = self.program.geometry else { return String::new() };
        let (p, linked) = (self.p, self.linked);
        let most = layout.max_vertices.max(1);
        let (vertices, runs) = (layout.input_vertices, layout.invocations);
        let mut stored: Vec<(String, String)> =
            asked.fields.iter().map(|one| (one.from.clone(), one.ty.clone())).collect();
        for (path, ty) in captured(&self.program.feedback, false) {
            stored.extend(leaves(&format!("{p}{path}"), ty));
        }
        let outputs = 1 + stored.len();
        let strip = layout.output_vertices;
        let params = asked.params.unwrap_or("gsParams");
        let own = if asked.params.is_some() {
            ""
        } else {
            "@group(1) @binding(4) var<uniform> gsParams: GsParams;\n"
        };
        let stores: String = stored.iter().enumerate()
            .map(|(k, (code, ty))| {
                let value = to_register(code, ty);
                format!("    gsVertices[at * {outputs}u + {}u] = {value};\n", k + 1)
            })
            .collect();
        self.declarations.push(format!(
            "struct GsParams {{ invocations: u32, prims: u32, pad0: u32, pad1: u32, }}\n\
             @group(1) @binding(0) var<storage, read> gsIn: array<vec4u>;\n\
             @group(1) @binding(1) var<storage, read_write> gsVertices: array<vec4u>;\n\
             @group(1) @binding(2) var<storage, read_write> gsStarts: array<u32>;\n\
             @group(1) @binding(3) var<storage, read_write> gsCounts: array<vec4u>;\n\
             {own}var<private> gsInvocation: u32;\n\
             var<private> gsEmitted: u32;\n\
             var<private> gsMade: u32;\n\
             var<private> gsStrip: u32;\n\
             fn {p}emit() {{\n    \
                 if (gsEmitted >= {most}u) {{ return; }}\n    \
                 let at = gsInvocation * {most}u + gsEmitted;\n    \
                 gsVertices[at * {outputs}u] = bitcast<vec4u>({p}gl_Position);\n\
             {stores}    \
                 gsStarts[at] = select(0u, 1u, gsStrip == 0u);\n    \
                 gsEmitted += 1u;\n    \
                 gsStrip += 1u;\n    \
                 if (gsStrip >= {strip}u) {{ gsMade += 1u; }}\n\
             }}\n\
             fn {p}cut() {{\n    \
                 gsStrip = 0u;\n\
             }}"
        ));
        let inputs: usize = 2 + self.program.geometry_inputs.iter()
            .map(|one| leaves("", &one.ty).len()).sum::<usize>();
        let mut body = Lines::new();
        if asked.limited {
            self.declarations.push(
                "@group(1) @binding(5) var<storage, read> gsLimit: array<u32>;".into(),
            );
            // Where the numbers are the caller's, of each instance as many.
            let number = match asked.params {
                Some(_) => format!("primitive % max(1u, {params}.prims)"),
                None => "primitive".into(),
            };
            body.push(format!("    if (({number} + 1u) * {vertices}u > gsLimit[0]) {{"));
            body.push("        gsCounts[id.x * 2u] = vec4u(0u);".into());
            body.push("        gsCounts[id.x * 2u + 1u] = vec4u(0u);".into());
            body.push("        return;".into());
            body.push("    }".into());
        }
        if linked.uses("gl_PrimitiveIDIn") {
            let number = format!("i32(primitive % max(1u, {params}.prims))");
            body.push(format!("    {p}gl_PrimitiveIDIn = {number};"));
        }
        if linked.uses("gl_InvocationID") {
            body.push(format!("    {p}gl_InvocationID = i32(id.x % {runs}u);"));
        }
        for j in 0..vertices {
            body.push(format!("    let in{j} = (primitive * {vertices}u + {j}u) * {inputs}u;"));
            if linked.uses("gl_in") {
                for (member, at, ty) in [("Position", "", "vec4f"), ("PointSize", " + 1u", "f32")] {
                    let value = from_register(&format!("gsIn[in{j}{at}]"), ty);
                    body.push(format!("    {p}gl_in[{j}].m_gl_{member} = {value};"));
                }
            }
            let mut at = 2;
            for input in &self.program.geometry_inputs {
                let to = format!("{p}{}", input.to.replacen("[]", &format!("[{j}]"), 1));
                for (code, ty) in leaves(&to, &input.ty) {
                    let value = from_register(&format!("gsIn[in{j} + {at}u]"), &ty);
                    body.push(format!("    {code} = {value};"));
                    at += 1;
                }
            }
        }
        body.extend(initial.iter().cloned());
        format!(
            "@compute @workgroup_size(64)\n\
             fn geometryMain(@builtin(global_invocation_id) id: vec3u) {{\n    \
                 if (id.x >= {params}.invocations) {{ return; }}\n    \
                 gsInvocation = id.x;\n    \
                 let primitive = id.x / {runs}u;\n\
             {}\n    \
                 {p}main();\n    \
                 gsCounts[id.x * 2u] = vec4u(gsMade, 0u, 0u, 0u);\n    \
                 gsCounts[id.x * 2u + 1u] = vec4u(gsEmitted, 0u, 0u, 0u);\n\
             }}",
            body.join("\n")
        )
    }
}

/// A patch's record for the tessellator (`shader-core/tessellator.rs`) from its levels, its factors
/// in the order the domain takes them.
pub const PATCH_RECORD: &str = "struct TessRecord { kind: vec4u, f0: vec4f, f1: vec4f, }
fn tessRecord(kind: vec4u, outer: vec4f, inner: vec4f) -> TessRecord {
    if (kind.x == 0u) { return TessRecord(kind, vec4f(outer.xy, 0.0, 0.0), vec4f(0.0)); }
    if (kind.x == 1u) { return TessRecord(kind, vec4f(outer.xyz, inner.x), vec4f(0.0)); }
    return TessRecord(kind, outer, vec4f(inner.xy, 0.0, 0.0));
}
";

/// The tessellator's domain, partitioning and output for a layout. The orders are named from
/// opposite sides: OpenGL's counter-clockwise is what Direct3D calls clockwise.
pub fn tessellator_kind(of: &Tessellation) -> [u32; 3] {
    let domain = match of.mode { "isolines" => 0, "triangles" => 1, _ => 2 };
    let partitioning = match of.spacing {
        "fractional_odd_spacing" => 2,
        "fractional_even_spacing" => 3,
        _ => 0,
    };
    let output = match (of.points, domain, of.order) {
        (true, ..) => 0,
        (_, 0, _) => 1,
        (_, _, "ccw") => 2,
        _ => 3,
    };
    [domain, partitioning, output]
}

fn registers(all: &[Fed]) -> usize {
    all.iter().map(|one| leaves("", &one.ty).len()).sum()
}

/// The registers of a control point an evaluation stage reads, and of a patch.
pub fn patch_registers(program: &Program) -> (usize, usize) {
    let of = &program.tessellated;
    (2 + registers(&of.evaluation), 2 + registers(&of.patch))
}

/// The registers of a vertex an evaluation stage leaves a geometry stage, each as a value.
pub fn evaluation_registers(program: &Program) -> Lines {
    let p = prefix(Stage::TessEvaluation);
    let sized = program.stage(Stage::TessEvaluation).is_some_and(|one| one.uses("gl_PointSize"));
    let size = if sized { format!("{p}gl_PointSize") } else { "1.0f".into() };
    let mut all = vec![format!("bitcast<vec4u>({p}gl_Position)"), to_register(&size, "f32")];
    let taken: Vec<(&str, &Type)> = if program.stage(Stage::Geometry).is_some() {
        program.geometry_inputs.iter().map(|one| (&*one.from, &one.ty)).collect()
    } else {
        captured(&program.feedback, true)
    };
    for (path, ty) in taken {
        all.extend(leaves(&format!("{p}{path}"), ty).iter()
            .map(|one| to_register(&one.0, &one.1)));
    }
    all
}

/// The registers of what is captured of a geometry stage's vertex, after its fields.
pub fn captured_registers(program: &Program) -> usize {
    captured(&program.feedback, false).iter().map(|one| leaves("", one.1).len()).sum()
}

/// The words transform feedback writes of a vertex into one of its buffers, each with the register
/// of the last stage's vertex it is in and the lane; `fields` is how many a geometry stage's has
/// between its position and what is captured alone.
pub fn captured_words(program: &Program, buffer: u32, fields: usize) -> Vec<(u32, u32, u32)> {
    let geometry = program.stage(Stage::Geometry).is_some();
    let mut next = 1 + if geometry { fields as u32 } else { 1 };
    let mut all = Vec::new();
    for one in program.feedback.iter().flat_map(|one| &one.captured) {
        let Some(ty) = &one.ty else { continue };
        let fixed = match &*one.path {
            "gl_Position" => Some(0),
            "gl_PointSize" if !geometry => Some(1),
            _ => None,
        };
        let mut word = one.word;
        for (k, (_, ty)) in leaves("", ty).iter().enumerate() {
            let register = fixed.unwrap_or(next + k as u32);
            for lane in 0..width(ty) as u32 {
                if one.buffer == buffer { all.push((word, register, lane)); }
                word += 1;
            }
        }
        if fixed.is_none() { next += leaves("", ty).len() as u32; }
    }
    all
}

impl Writer<'_> {
    /// A control point read into `gl_in` and each input's element at `index`, from the registers
    /// of `buffer` at `at`.
    fn load_point(&self, inputs: &[Fed], buffer: &str, index: &str, at: &str) -> Lines {
        let p = self.p;
        let mut lines = Lines::new();
        if self.linked.uses("gl_in") {
            for (member, on, ty) in [("Position", 0, "vec4f"), ("PointSize", 1, "f32")] {
                let value = from_register(&format!("{buffer}[{at} + {on}u]"), ty);
                lines.push(format!("        {p}gl_in[{index}].m_gl_{member} = {value};"));
            }
        }
        let mut k = 2;
        for input in inputs {
            let to = format!("{p}{}", input.to.replacen("[]", &format!("[{index}]"), 1));
            for (code, ty) in leaves(&to, &input.ty) {
                let value = from_register(&format!("{buffer}[{at} + {k}u]"), &ty);
                lines.push(format!("        {code} = {value};"));
                k += 1;
            }
        }
        lines
    }

    /// The control stage's pass, a workgroup for a patch and an invocation for each control point
    /// it makes: what is left is stored once each has returned, the patch's by the first. Its
    /// numbers, `tcGiven()` of `TcParams`, are the caller's.
    pub(super) fn control_pass(&mut self, initial: &Lines) -> String {
        let (p, program) = (self.p, self.program);
        let Some(layout) = program.tessellated.layout else { return String::new() };
        let [domain, partitioning, output] = tessellator_kind(&layout);
        let (points, patches) = patch_registers(program);
        let (makes, taken) = (layout.vertices, 2 + registers(&program.tessellated.control));
        self.declarations.push(format!("{PATCH_RECORD}\
            struct TcParams {{ patches: u32, perInstance: u32, points: u32, pad: u32, }}\n\
            @group(1) @binding(0) var<storage, read> tcIn: array<vec4u>;\n\
            @group(1) @binding(1) var<storage, read_write> tcPoints: array<vec4u>;\n\
            @group(1) @binding(2) var<storage, read_write> tcConstants: array<vec4u>;\n\
            @group(1) @binding(3) var<storage, read_write> tcPatches: array<TessRecord>;"));
        let uses = |name: &str| self.linked.uses(name);
        let mut body = self.load_point(&program.tessellated.control, "tcIn", "tcJ", "tcFrom");
        body.push("    }".into());
        for (name, value) in [
            ("gl_PatchVerticesIn", "i32(tcGiven().points)"),
            ("gl_PrimitiveID", "i32(tcPatch % max(1u, tcGiven().perInstance))"),
            ("gl_InvocationID", "i32(tcInvocation)"),
        ] {
            if uses(name) { body.push(format!("    {p}{name} = {value};")); }
        }
        body.extend(initial.iter().cloned());
        body.push(format!("    {p}main();\n    workgroupBarrier();\n    \
            let tcPoint = (tcPatch * {makes}u + tcInvocation) * {points}u;"));
        let own = format!("{p}gl_out[tcInvocation].m_gl_");
        let (at, size) = if uses("gl_out") {
            (format!("bitcast<vec4u>({own}Position)"), to_register(&format!("{own}PointSize"), "f32"))
        } else {
            ("vec4u(0u)".into(), to_register("1.0f", "f32"))
        };
        body.push(format!("    tcPoints[tcPoint] = {at};\n    tcPoints[tcPoint + 1u] = {size};"));
        let mut k = 2;
        for input in &program.tessellated.evaluation {
            let from = format!("{p}{}", input.from.replacen("[]", "[tcInvocation]", 1));
            for (code, ty) in leaves(&from, &input.ty) {
                body.push(format!("    tcPoints[tcPoint + {k}u] = {};", to_register(&code, &ty)));
                k += 1;
            }
        }
        let levels = |name: &str, n: usize| {
            let one = |k: usize| {
                if k < n && uses(name) { format!("{p}{name}[{k}]") } else { "0.0f".into() }
            };
            format!("vec4f({}, {}, {}, {})", one(0), one(1), one(2), one(3))
        };
        body.push(format!("    if (tcInvocation == 0u) {{\n        \
            let tcAt = tcPatch * {patches}u;\n        let tcOuter = {};\n        \
            let tcInner = {};\n        tcConstants[tcAt] = bitcast<vec4u>(tcOuter);\n        \
            tcConstants[tcAt + 1u] = bitcast<vec4u>(tcInner);",
            levels("gl_TessLevelOuter", 4), levels("gl_TessLevelInner", 2)));
        let mut k = 2;
        for input in &program.tessellated.patch {
            for (code, ty) in leaves(&format!("{p}{}", input.from), &input.ty) {
                body.push(format!("        tcConstants[tcAt + {k}u] = {};", to_register(&code, &ty)));
                k += 1;
            }
        }
        format!("@compute @workgroup_size({makes})\n\
            fn controlMain(@builtin(workgroup_id) tcGroup: vec3u,\n    \
                @builtin(local_invocation_index) tcInvocation: u32) {{\n    \
                let tcPatch = tcGroup.x + tcGroup.y * 65535u;\n    \
                if (tcPatch >= tcGiven().patches) {{ return; }}\n    \
                let tcCount = min(tcGiven().points, 32u);\n    \
                for (var tcJ = 0u; tcJ < tcCount; tcJ++) {{\n        \
                let tcFrom = (tcPatch * tcGiven().points + tcJ) * {taken}u;\n\
            {}\n        \
                tcPatches[tcPatch] = tessRecord(vec4u({domain}u, {partitioning}u, {output}u, 0u), \
                    tcOuter, tcInner);\n    }}\n}}", body.join("\n"))
    }

    /// What an evaluation stage's entry point does for `teVertex`, an index the tessellator wrote,
    /// up to and with main's call: its patch is found by where each patch's indices start. Of
    /// `teParams`, two vec4u of the caller's: the patches, those of an instance; the control points
    /// of a patch.
    pub(super) fn evaluation_run(&mut self, initial: &Lines) -> String {
        let (p, program) = (self.p, self.program);
        let Some(layout) = program.tessellated.layout else { return String::new() };
        let (points, patches) = patch_registers(program);
        self.declarations.push("@group(1) @binding(0) var<storage, read> tePoints: array<vec4u>;\n\
            @group(1) @binding(1) var<storage, read> teConstants: array<vec4u>;\n\
            @group(1) @binding(2) var<storage, read> teUv: array<vec2f>;\n\
            @group(1) @binding(3) var<storage, read> teIndices: array<u32>;\n\
            @group(1) @binding(4) var<storage, read> teOffsets: array<vec2u>;".into());
        let uses = |name: &str| self.linked.uses(name);
        // A patch that made none starts where the next one does.
        let mut body = vec![format!("    var teLow = 0u;
    var teHigh = max(teParams[0].x, 1u) - 1u;
    loop {{
        if (teLow >= teHigh) {{ break; }}
        let teMid = (teLow + teHigh + 1u) / 2u;
        if (teOffsets[teMid].y <= teVertex) {{ teLow = teMid; }} else {{ teHigh = teMid - 1u; }}
    }}
    let tePatch = teLow;
    let teAt = teUv[teOffsets[tePatch].x + teIndices[teVertex]];
    let tePerPatch = teParams[1].x;
    let teCount = min(tePerPatch, 32u);
    for (var teJ = 0u; teJ < teCount; teJ++) {{
        let teFrom = (tePatch * tePerPatch + teJ) * {points}u;")];
        body.extend(self.load_point(&program.tessellated.evaluation, "tePoints", "teJ", "teFrom"));
        body.push("    }".into());
        let third = if layout.mode == "triangles" { "1.0f - teAt.x - teAt.y" } else { "0.0f" };
        for (name, value) in [
            ("gl_TessCoord", format!("vec3f(teAt.x, teAt.y, {third})")),
            ("gl_PatchVerticesIn", "i32(tePerPatch)".into()),
            ("gl_PrimitiveID", "i32(tePatch % max(1u, teParams[0].y))".into()),
        ] {
            if uses(name) { body.push(format!("    {p}{name} = {value};")); }
        }
        body.push(format!("    let teAtPatch = tePatch * {patches}u;"));
        for (name, at, n) in [("gl_TessLevelOuter", 0, 4), ("gl_TessLevelInner", 1, 2)] {
            for k in 0..if uses(name) { n } else { 0 } {
                body.push(format!("    {p}{name}[{k}] = \
                    bitcast<f32>(teConstants[teAtPatch + {at}u][{k}]);"));
            }
        }
        let mut k = 2;
        for input in &program.tessellated.patch {
            for (code, ty) in leaves(&format!("{p}{}", input.to), &input.ty) {
                let value = from_register(&format!("teConstants[teAtPatch + {k}u]"), &ty);
                body.push(format!("    {code} = {value};"));
                k += 1;
            }
        }
        body.extend(initial.iter().cloned());
        body.push(format!("    {p}main();"));
        body.join("\n")
    }
}
