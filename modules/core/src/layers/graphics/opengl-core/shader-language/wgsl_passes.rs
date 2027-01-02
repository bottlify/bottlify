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
            body.push(format!("    if ((primitive + 1u) * {vertices}u > gsLimit[0]) {{"));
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
