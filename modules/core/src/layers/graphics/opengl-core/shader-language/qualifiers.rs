/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Layout qualifiers (section 4.4): what each may stand on, and from which version or by which
//! extension; and the defaults a stage declares.

use super::builtins::limits;
use super::check::{replace_defaults, Checker};
use super::prelude::*;
use super::preprocess::Pos;
use super::shader::Layout;
use super::tree;
use super::types::*;
use super::versions::{Feature, Stage};
use super::Result;

pub const PACKINGS: [&str; 4] = ["std140", "std430", "shared", "packed"];
pub const MATRIX_ORDERS: [&str; 2] = ["row_major", "column_major"];

const PRIMITIVES_IN: [&str; 5] =
    ["points", "lines", "lines_adjacency", "triangles", "triangles_adjacency"];
const PRIMITIVES_OUT: [&str; 3] = ["points", "line_strip", "triangle_strip"];
const PATCHES: [&str; 3] = ["triangles", "quads", "isolines"];
const SPACINGS: [&str; 3] = ["equal_spacing", "fractional_even_spacing", "fractional_odd_spacing"];

/// What a layout stands on.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum What {
    Uniform,
    In,
    Out,
    Shared,
    Member,
    BlockUniform,
    BlockBuffer,
    BlockIn,
    BlockOut,
    DefaultsIn,
    DefaultsOut,
    DefaultsUniform,
    DefaultsBuffer,
    Subroutine,
}

/// The components an image format holds, None for a word that names none.
pub fn image_format(name: &str) -> Option<Base> {
    Some(match name {
        "rgba32f" | "rgba16f" | "rg32f" | "rg16f" | "r11f_g11f_b10f" | "r32f" | "r16f"
        | "rgba16" | "rgb10_a2" | "rgba8" | "rg16" | "rg8" | "r16" | "r8" | "rgba16_snorm"
        | "rgba8_snorm" | "rg16_snorm" | "rg8_snorm" | "r16_snorm" | "r8_snorm" => Base::Float,
        "rgba32i" | "rgba16i" | "rgba8i" | "rg32i" | "rg16i" | "rg8i" | "r32i" | "r16i"
        | "r8i" => Base::Int,
        "rgba32ui" | "rgba16ui" | "rgb10_a2ui" | "rgba8ui" | "rg32ui" | "rg16ui" | "rg8ui"
        | "r32ui" | "r16ui" | "r8ui" => Base::Uint,
        _ => return None,
    })
}

fn depth_layout(name: &str) -> bool {
    matches!(name, "depth_any" | "depth_greater" | "depth_less" | "depth_unchanged")
}

impl Checker {
    /// A declaration's layout: each qualifier's value a constant integer.
    pub fn layout_of(&mut self, q: &tree::Qualifiers) -> Result<Layout> {
        let mut layout = Layout::default();
        if !q.layout.is_empty() && !self.language.has(Feature::Layout) {
            fail!(q.at.at, "'layout' : needs version 140");
        }
        for entry in &q.layout {
            let tree::Name { text, at } = entry.name;
            let value = match &entry.value {
                None => None,
                Some(value) => {
                    let value = self.expr(value)?;
                    match &value.constant {
                        Some(known) if value.ty == INT || value.ty == UINT => {
                            if known[0] < 0. {
                                fail!(at, "'{text}' : a layout value cannot be negative");
                            }
                            Some(known[0] as u32)
                        }
                        _ => fail!(at, "'{text}' : a layout value must be a constant integer"),
                    }
                }
            };
            layout.set(&text.to_ascii_lowercase(), value);
        }
        Ok(layout)
    }

    pub fn check_layout(
        &self,
        layout: &Layout,
        at: Pos,
        what: What,
        ty: Option<&Type>,
    ) -> Result<()> {
        let leaf = ty.map(Type::innermost);
        for (name, _) in &layout.0 {
            let Some(since) = self.allowed_since(name, what, leaf) else {
                fail!(at, "'{name}' : layout qualifier not allowed here");
            };
            let brought = brings(name, since, what, leaf);
            if since > self.language.version
                && !brought.iter().any(|&feature| self.language.has(feature))
            {
                fail!(at, "'{name}' : layout qualifier needs version {since}");
            }
        }
        Ok(())
    }

    /// The version a qualifier came with where it is allowed, None where it is not.
    fn allowed_since(&self, name: &str, what: What, leaf: Option<&Type>) -> Option<u32> {
        use What::*;
        let stage = self.stage;
        let data = matches!(
            what,
            BlockUniform | BlockBuffer | DefaultsUniform | DefaultsBuffer
        );
        let written = matches!(what, Out | BlockOut | DefaultsOut | Member);
        let only = |on: bool, since: u32| on.then_some(since);
        match name {
            "std430" => only(matches!(what, BlockBuffer | DefaultsBuffer), 430),
            _ if PACKINGS.contains(&name) => only(data, 140),
            _ if MATRIX_ORDERS.contains(&name) => only(data || what == Member, 140),
            "binding" => {
                let opaque = what == Uniform && leaf.is_some_and(Type::holds_opaque);
                only(matches!(what, BlockUniform | BlockBuffer) || opaque, 420)
            }
            "offset" if what == Uniform => only(leaf == Some(&Type::Atomic), 420),
            "offset" => only(what == Member, 440),
            "align" => only(matches!(what, Member | BlockUniform | BlockBuffer), 440),
            "location" => match what {
                In => Some(if stage == Stage::Vertex { 330 } else { 410 }),
                Out => Some(if stage == Stage::Fragment { 330 } else { 410 }),
                BlockIn | BlockOut | Member => Some(440),
                Uniform | Subroutine => Some(430),
                _ => None,
            },
            "component" => only(matches!(what, In | Out | Member), 440),
            "index" if what == Subroutine => Some(430),
            "index" => only(what == Out && stage == Stage::Fragment, 330),
            "xfb_buffer" | "xfb_offset" | "xfb_stride" => only(written, 440),
            "stream" => only(stage == Stage::Geometry && written, 400),
            "invocations" => only(stage == Stage::Geometry && what == DefaultsIn, 400),
            "max_vertices" => only(stage == Stage::Geometry && what == DefaultsOut, 150),
            "vertices" => only(stage == Stage::TessControl && what == DefaultsOut, 400),
            "local_size_x" | "local_size_y" | "local_size_z" => {
                only(stage == Stage::Compute && what == DefaultsIn, 430)
            }
            "early_fragment_tests" => only(stage == Stage::Fragment && what == DefaultsIn, 420),
            "origin_upper_left" | "pixel_center_integer" => {
                only(stage == Stage::Fragment && what == In, 150)
            }
            "point_mode" | "cw" | "ccw" => {
                only(stage == Stage::TessEvaluation && what == DefaultsIn, 400)
            }
            _ if depth_layout(name) => only(stage == Stage::Fragment && what == Out, 420),
            _ if stage == Stage::Geometry && what == DefaultsIn => {
                only(PRIMITIVES_IN.contains(&name), 150)
            }
            _ if stage == Stage::Geometry && what == DefaultsOut => {
                only(PRIMITIVES_OUT.contains(&name), 150)
            }
            _ if PATCHES.contains(&name) || SPACINGS.contains(&name) => {
                only(stage == Stage::TessEvaluation && what == DefaultsIn, 400)
            }
            _ if image_format(name).is_some() => {
                only(what == Uniform && matches!(leaf, Some(Type::Image(_))), 420)
            }
            _ => None,
        }
    }

    /// `layout(...) in;` and the like: the stage's primitives, sizes and modes, or what later
    /// blocks take.
    pub fn defaults(&mut self, at: Pos, q: &tree::Qualifiers) -> Result<()> {
        use tree::Storage as S;
        let layout = self.layout_of(q)?;
        let word = q.storage.map_or("null", |storage| storage.text());
        if layout.0.is_empty() {
            fail!(at, "'{word}' : syntax error, a declaration needs a name");
        }
        let what = match q.storage {
            Some(S::Uniform) => What::DefaultsUniform,
            Some(S::Buffer) => What::DefaultsBuffer,
            Some(S::In) => What::DefaultsIn,
            Some(S::Out) => What::DefaultsOut,
            _ => fail!(at, "'{word}' : a layout declaration takes in, out, uniform or buffer"),
        };
        self.check_layout(&layout, at, what, None)?;
        let stage = self.stage;
        let input = what == What::DefaultsIn;
        let into = match what {
            What::DefaultsUniform => {
                replace_defaults(&mut self.shader.uniform, &layout);
                return Ok(());
            }
            What::DefaultsBuffer => {
                replace_defaults(&mut self.shader.buffer, &layout);
                return Ok(());
            }
            What::DefaultsIn => &mut self.shader.input,
            _ => &mut self.shader.output,
        };
        for (name, value) in &layout.0 {
            let name = &**name;
            if into.0.iter().any(|one| &*one.0 == name && one.1 != *value) {
                fail!(at, "'{name}' : declared again with a different value");
            }
            let exclusive: &[&str] = match stage {
                Stage::Geometry if input => &PRIMITIVES_IN,
                Stage::Geometry => &PRIMITIVES_OUT,
                Stage::TessEvaluation if PATCHES.contains(&name) => &PATCHES,
                Stage::TessEvaluation if SPACINGS.contains(&name) => &SPACINGS,
                _ => &[],
            };
            if exclusive.contains(&name)
                && into.0.iter().any(|one| &*one.0 != name && exclusive.contains(&&*one.0))
            {
                fail!(at, "'{name}' : a different primitive was declared already");
            }
            into.set(name, *value);
        }
        if stage == Stage::Geometry
            && !input
            && into.number("max_vertices").is_some_and(|n| n > limits::GEOMETRY_VERTICES)
        {
            fail!(at, "'max_vertices' : more than gl_MaxGeometryOutputVertices");
        }
        if stage == Stage::Compute {
            let sizes = ["local_size_x", "local_size_y", "local_size_z"];
            for (name, limit) in sizes.iter().zip(limits::WORK_GROUP) {
                if into.number(name).is_some_and(|n| n == 0 || n > limit) {
                    fail!(at, "'{name}' : must be 1 to {limit}");
                }
            }
        }
        Ok(())
    }
}

/// The features that bring a layout qualifier to a version before its own.
fn brings(name: &str, since: u32, what: What, leaf: Option<&Type>) -> &'static [Feature] {
    match name {
        "std430" => &[Feature::ShaderStorage],
        _ if PACKINGS.contains(&name) || MATRIX_ORDERS.contains(&name) => {
            &[Feature::UniformBlocks]
        }
        "binding" => match leaf {
            Some(Type::Atomic) => &[Feature::Binding, Feature::AtomicCounters],
            _ if what == What::BlockBuffer => &[Feature::Binding, Feature::ShaderStorage],
            Some(Type::Image(_)) => &[Feature::Binding, Feature::Images],
            _ => &[Feature::Binding],
        },
        "offset" if since == 420 => &[Feature::AtomicCounters],
        "offset" | "align" | "component" | "xfb_buffer" | "xfb_offset" | "xfb_stride" => {
            &[Feature::EnhancedLayouts]
        }
        "location" => match since {
            330 => &[Feature::ExplicitLocation, Feature::EnhancedLayouts],
            410 => &[Feature::SeparateShaders],
            430 => &[Feature::ExplicitUniformLocation],
            _ => &[Feature::EnhancedLayouts],
        },
        "index" if since == 430 => &[Feature::ExplicitUniformLocation],
        "index" => &[Feature::DualSource],
        "stream" | "invocations" => &[Feature::GpuShader5],
        "vertices" | "point_mode" | "cw" | "ccw" => &[Feature::Tessellation],
        "local_size_x" | "local_size_y" | "local_size_z" => &[Feature::Compute],
        "early_fragment_tests" => &[Feature::Images],
        _ if depth_layout(name) => &[Feature::ConservativeDepth],
        _ if PATCHES.contains(&name) || SPACINGS.contains(&name) => &[Feature::Tessellation],
        _ if image_format(name).is_some() => &[Feature::Images],
        _ => &[],
    }
}
