/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The stages between the vertex and the fragment one (3.2 section 2.12, 4.0 section 2.12): the
//! primitives their shaders declare, and what each reads of the stage before it, an element a
//! vertex or a control point.

use super::link::{error, interface, same, Errors, LinkedStage, Passed};
use super::prelude::*;
use super::shader::{Layout, Shader, Storage};
use super::types::Type;

/// A value a stage reads of the one before; `[]` in a path stands for the vertex.
pub struct Fed {
    pub name: String,
    /// An element's.
    pub ty: Type,
    pub from: String,
    pub to: String,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Geometry {
    pub input: &'static str,
    /// The vertices of a primitive of either side.
    pub input_vertices: u32,
    pub output: &'static str,
    pub output_vertices: u32,
    pub max_vertices: u32,
    pub invocations: u32,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Tessellation {
    pub mode: &'static str,
    pub spacing: &'static str,
    pub order: &'static str,
    pub points: bool,
    /// The control stage's output vertices, 0 with no such stage: the patch's own are passed on.
    pub vertices: u32,
}

const GEOMETRY_INPUTS: [(&str, u32); 5] = [
    ("points", 1),
    ("lines", 2),
    ("lines_adjacency", 4),
    ("triangles", 3),
    ("triangles_adjacency", 6),
];
const GEOMETRY_OUTPUTS: [(&str, u32); 3] =
    [("points", 1), ("line_strip", 2), ("triangle_strip", 3)];
const INVOCATIONS: u32 = 32;
/// GL_MAX_PATCH_VERTICES.
const PATCH_VERTICES: u32 = 32;
const MODES: [&str; 3] = ["triangles", "quads", "isolines"];
const SPACINGS: [&str; 3] = ["equal_spacing", "fractional_even_spacing", "fractional_odd_spacing"];
const ORDERS: [&str; 2] = ["cw", "ccw"];

/// What the shaders of a stage say under any of some names, by its place among them and its
/// number: the last one, and an error for each that says another than the one before.
fn said(
    shaders: &[Rc<Shader>],
    side: fn(&Shader) -> &Layout,
    names: &[&'static str],
    other: &str,
    errors: &mut Errors,
) -> Option<(usize, Option<u32>)> {
    let mut value = None;
    for (name, number) in shaders.iter().flat_map(|one| &side(one).0) {
        let Some(k) = names.iter().position(|one| *one == &**name) else { continue };
        let here = (k, *number);
        if value.is_some_and(|value| value != here) {
            error!(errors, "{other}");
        }
        value = Some(here);
    }
    value
}

fn input(shader: &Shader) -> &Layout {
    &shader.input
}

fn output(shader: &Shader) -> &Layout {
    &shader.output
}

pub fn geometry(stage: &LinkedStage, errors: &mut Errors) -> Option<Geometry> {
    let shaders = &stage.shaders;
    let (in_differs, out_differs) = (
        "geometry shader: two shaders declare different input layouts",
        "geometry shader: two shaders declare different output layouts",
    );
    let from = said(shaders, input, &GEOMETRY_INPUTS.map(|one| one.0), in_differs, errors);
    let to = said(shaders, output, &GEOMETRY_OUTPUTS.map(|one| one.0), out_differs, errors);
    let most = said(shaders, output, &["max_vertices"], out_differs, errors);
    let times = said(shaders, input, &["invocations"], in_differs, errors);
    let invocations = times.map_or(1, |one| one.1.unwrap_or(0));
    if !(1..=INVOCATIONS).contains(&invocations) {
        error!(errors, "geometry shader: invocations must be 1 to {INVOCATIONS}");
    }
    for (found, what) in [
        (from, "no input primitive is declared"),
        (to, "no output primitive is declared"),
        (most, "max_vertices is not declared"),
    ] {
        if found.is_none() {
            error!(errors, "geometry shader: {what}");
        }
    }
    let (input, input_vertices) = GEOMETRY_INPUTS[from?.0];
    let (output, output_vertices) = GEOMETRY_OUTPUTS[to?.0];
    let max_vertices = most?.1?;
    Some(Geometry { input, input_vertices, output, output_vertices, max_vertices, invocations })
}

/// What tessellation links to: its layout, and what the control stage reads, the evaluation stage
/// by control point and by patch.
#[derive(Default)]
pub struct Tessellated {
    pub layout: Option<Tessellation>,
    pub control: Vec<Fed>,
    pub evaluation: Vec<Fed>,
    pub patch: Vec<Fed>,
}

pub fn tessellation(
    vertex: Option<&LinkedStage>,
    control: Option<&LinkedStage>,
    evaluation: Option<&LinkedStage>,
    errors: &mut Errors,
) -> Tessellated {
    let mut made = Tessellated::default();
    let Some(evaluation) = evaluation else {
        if control.is_some() {
            error!(
                errors,
                "a tessellation control shader is attached with no tessellation evaluation shader"
            );
        }
        return made;
    };
    let Some(vertex) = vertex else {
        error!(errors, "a tessellation shader is attached with no vertex shader");
        return made;
    };
    let vertices = control.map_or(Some(0), |stage| control_vertices(stage, errors));
    let layout = evaluation_layout(evaluation, errors);
    let (Some(vertices), Some(layout)) = (vertices, layout) else { return made };
    made.layout = Some(Tessellation { vertices, ..layout });
    let given = interface(vertex, Storage::Out, false, None);
    let (before, given) = match control {
        None => ("vertex", given),
        Some(control) => {
            let inputs = interface(control, Storage::In, true, None);
            let named = "tessellation control";
            made.control = fed("vertex", named, "[]", &given, inputs, errors)
                .into_iter().map(|one| one.1).collect();
            (named, interface(control, Storage::Out, true, None))
        }
    };
    let inputs = interface(evaluation, Storage::In, true, None);
    for (patch, one) in fed(before, "tessellation evaluation", "", &given, inputs, errors) {
        if patch { made.patch.push(one) } else { made.evaluation.push(one) }
    }
    made
}

fn control_vertices(stage: &LinkedStage, errors: &mut Errors) -> Option<u32> {
    let word = "tessellation control shader";
    let differ = format!("{word}: two shaders declare different output vertices");
    let found = said(&stage.shaders, output, &["vertices"], &differ, errors);
    let Some(vertices) = found.and_then(|one| one.1) else {
        error!(errors, "{word}: no output vertices are declared");
        return None;
    };
    if !(1..=PATCH_VERTICES).contains(&vertices) {
        error!(
            errors,
            "{word}: {vertices} output vertices, past the {PATCH_VERTICES} a patch may have"
        );
        return None;
    }
    Some(vertices)
}

fn evaluation_layout(stage: &LinkedStage, errors: &mut Errors) -> Option<Tessellation> {
    let word = "tessellation evaluation shader";
    let mut one = |names: &[&'static str], what: &str| {
        let differ = format!("{word}: two shaders declare different {what}");
        said(&stage.shaders, input, names, &differ, errors).map(|one| names[one.0])
    };
    let mode = one(&MODES, "primitive modes");
    let spacing = one(&SPACINGS, "spacings").unwrap_or("equal_spacing");
    let order = one(&ORDERS, "vertex orders").unwrap_or("ccw");
    let points = stage.shaders.iter().any(|one| one.input.has("point_mode"));
    let Some(mode) = mode else {
        error!(errors, "{word}: no primitive mode is declared");
        return None;
    };
    Some(Tessellation { mode, spacing, order, points, vertices: 0 })
}

/// What a geometry stage reads of the stage before it.
pub fn geometry_inputs(
    before: &LinkedStage,
    stage: &LinkedStage,
    errors: &mut Errors,
) -> Vec<Fed> {
    let given = interface(before, Storage::Out, false, Some(errors));
    let inputs = interface(stage, Storage::In, true, Some(errors));
    fed(before.stage.name(), "geometry", "[]", &given, inputs, errors)
        .into_iter().map(|one| one.1).collect()
}

/// The inputs a stage uses matched with what is given, each with whether it is the patch's.
/// `each` is what its type is told with past an element's.
fn fed(
    before: &str,
    stage: &str,
    each: &str,
    given: &[Passed],
    inputs: Vec<Passed>,
    errors: &mut Errors,
) -> Vec<(bool, Fed)> {
    let mut all = Vec::new();
    for input in inputs.into_iter().filter(|one| one.used) {
        let name = &input.name;
        let from = given.iter().rev().find(|one| one.name == *name);
        let Some(from) = from.filter(|one| one.patch == input.patch) else {
            let (own, theirs) = if input.patch { ("patch ", "patch out ") } else { ("", "") };
            error!(
                errors,
                "{stage} shader {own}input '{name}' is not declared {theirs}in the {before} shader"
            );
            continue;
        };
        if !same(&from.ty, &input.ty) {
            error!(
                errors,
                "input '{name}' has type {} in the {before} shader and {}{each} in the {stage} \
                 shader",
                from.ty,
                input.ty
            );
            continue;
        }
        let from = from.path.clone();
        all.push((input.patch, Fed { name: input.name, ty: input.ty, from, to: input.path }));
    }
    all
}
