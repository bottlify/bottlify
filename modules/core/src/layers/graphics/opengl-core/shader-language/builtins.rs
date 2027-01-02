/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What the language has of its own, by version, profile, stage and extension: functions with
//! their overloads, variables, structs and constants.

use super::catalog::{FUNCTIONS, TYPES};
use super::prelude::*;
use super::tree::Direction;
use super::types::*;
use super::versions::{Feature, Language, Profile, Stage};

/// The implementation's limits, as the language and `glGetIntegerv` both tell them.
pub mod limits {
    pub const LIGHTS: u32 = 8;
    pub const CLIP_PLANES: u32 = 6;
    pub const TEXTURE_UNITS: u32 = 4;
    pub const TEXTURE_COORDS: u32 = 8;
    pub const DRAW_BUFFERS: u32 = 4;
    pub const CLIP_DISTANCES: u32 = 8;
    pub const PATCH_VERTICES: u32 = 32;
    pub const TEXEL_OFFSETS: [f64; 2] = [-8., 7.];
    pub const GEOMETRY_VERTICES: u32 = 256;
    pub const WORK_GROUP: [u32; 3] = [256, 256, 64];
}

/// What a program reads a built-in variable as.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Role {
    /// State of the context.
    Uniform,
    /// The vertex's.
    Attribute,
    In,
    Out,
    Const,
}

#[derive(Clone, Debug)]
pub struct Variable {
    pub ty: Type,
    pub role: Role,
    pub value: Option<Vec<f64>>,
    /// The name of a later version this is an extension's name of.
    pub alias: Option<&'static str>,
}

#[derive(Clone, Debug)]
pub struct Overload {
    pub params: Vec<(Type, Direction)>,
    pub returns: Type,
    /// The stages that have it, a bit each by `Stage`.
    pub stages: u8,
    /// What the core calls it, where an extension spells it otherwise.
    pub canonical: Option<&'static str>,
}

const ALL: u8 = 63;
const VERTEX: u8 = 1 << Stage::Vertex as u8;
const FRAGMENT: u8 = 1 << Stage::Fragment as u8;
const GEOMETRY: u8 = 1 << Stage::Geometry as u8;
const COMPUTE: u8 = 1 << Stage::Compute as u8;

/// The version a function came with, where that is not 1.10.
fn function_since(name: &str) -> u32 {
    #[rustfmt::skip]
    const SINCE: [(u32, &[&str]); 9] = [
        (120, &["outerProduct", "transpose"]),
        (130, &["sinh", "cosh", "tanh", "asinh", "acosh", "atanh", "trunc", "round", "roundEven",
            "modf", "isnan", "isinf", "texture", "textureProj", "textureLod", "textureOffset",
            "texelFetch", "texelFetchOffset", "textureProjOffset", "textureLodOffset",
            "textureProjLod", "textureProjLodOffset", "textureGrad", "textureGradOffset",
            "textureProjGrad", "textureProjGradOffset", "textureSize"]),
        (150, &["determinant", "inverse", "EmitVertex", "EndPrimitive"]),
        (330, &["floatBitsToInt", "floatBitsToUint", "intBitsToFloat", "uintBitsToFloat"]),
        (400, &["fma", "frexp", "ldexp", "packUnorm2x16", "unpackUnorm2x16", "packUnorm4x8",
            "unpackUnorm4x8", "packSnorm4x8", "unpackSnorm4x8", "packDouble2x32",
            "unpackDouble2x32", "uaddCarry", "usubBorrow", "umulExtended", "imulExtended",
            "bitfieldExtract", "bitfieldInsert", "bitfieldReverse", "bitCount", "findLSB",
            "findMSB", "textureQueryLod", "textureGather", "textureGatherOffset",
            "textureGatherOffsets", "EmitStreamVertex", "EndStreamPrimitive",
            "interpolateAtCentroid", "interpolateAtSample", "interpolateAtOffset", "barrier"]),
        (420, &["packSnorm2x16", "unpackSnorm2x16", "packHalf2x16", "unpackHalf2x16",
            "atomicCounterIncrement", "atomicCounterDecrement", "atomicCounter", "imageLoad",
            "imageStore", "imageAtomicAdd", "imageAtomicMin", "imageAtomicMax", "imageAtomicAnd",
            "imageAtomicOr", "imageAtomicXor", "imageAtomicExchange", "imageAtomicCompSwap",
            "memoryBarrier"]),
        (430, &["textureQueryLevels", "imageSize", "atomicAdd", "atomicMin", "atomicMax",
            "atomicAnd", "atomicOr", "atomicXor", "atomicExchange", "atomicCompSwap",
            "memoryBarrierAtomicCounter", "memoryBarrierBuffer", "memoryBarrierShared",
            "memoryBarrierImage", "groupMemoryBarrier"]),
        (450, &["dFdxFine", "dFdyFine", "dFdxCoarse", "dFdyCoarse", "fwidthFine", "fwidthCoarse",
            "textureSamples", "imageSamples"]),
        (460, &["atomicCounterAdd", "atomicCounterSubtract", "atomicCounterMin",
            "atomicCounterMax", "atomicCounterAnd", "atomicCounterOr", "atomicCounterXor",
            "atomicCounterExchange", "atomicCounterCompSwap", "anyInvocation", "allInvocations",
            "allInvocationsEqual"]),
    ];
    SINCE.iter().find(|(_, names)| names.contains(&name)).map_or(110, |row| row.0)
}

/// The version an overload came with where that is later than its name's: the integer forms of
/// the common functions and the `mix` that selects.
fn overload_since(name: &str, params: &[(Type, Direction)]) -> u32 {
    let has = |base| {
        params.iter().any(|(ty, _)| !matches!(ty, Type::Matrix { .. }) && ty.base() == Some(base))
    };
    let integer = has(Base::Int) || has(Base::Uint);
    match name {
        "mix" if has(Base::Bool) => {
            if integer || params[0].0.base() == Some(Base::Bool) { 450 } else { 130 }
        }
        "abs" | "sign" | "min" | "max" | "clamp" if integer => 130,
        "lessThan" | "lessThanEqual" | "greaterThan" | "greaterThanEqual" | "equal"
        | "notEqual"
            if has(Base::Uint) => 130,
        _ => 110,
    }
}

fn function_stages(name: &str) -> u8 {
    match name {
        "EmitVertex" | "EndPrimitive" | "EmitStreamVertex" | "EndStreamPrimitive" => GEOMETRY,
        "dFdx" | "dFdy" | "fwidth" | "dFdxFine" | "dFdyFine" | "dFdxCoarse" | "dFdyCoarse"
        | "fwidthFine" | "fwidthCoarse" | "interpolateAtCentroid" | "interpolateAtSample"
        | "interpolateAtOffset" | "textureQueryLod" => FRAGMENT,
        "barrier" => COMPUTE | 1 << Stage::TessControl as u8,
        "memoryBarrierShared" | "groupMemoryBarrier" => COMPUTE,
        "ftransform" => VERTEX,
        _ => ALL,
    }
}

/// The catalogue's overloads of a name a shader has: its name is there, by the version or an
/// extension, and so is every type it names. `renamed` is an extension's spelling of it.
fn catalogued(name: &str, language: &Language, renamed: Option<&'static str>) -> Vec<Overload> {
    let Some((_, bytes)) = FUNCTIONS.iter().find(|row| row.0 == name) else {
        return Vec::new();
    };
    let brought = renamed.is_some() || language.brings(name);
    let since = function_since(name);
    let mut out = Vec::new();
    let mut rest = bytes.iter().copied();
    while let Some(flags) = rest.next() {
        let mut typed = true;
        let mut take = |index: u8| {
            let text = TYPES[index as usize];
            let element = text.strip_suffix("[]").unwrap_or(text);
            let (ty, came) = basic_type(element).unwrap_or((Type::Void, u32::MAX));
            typed &= came <= language.version || language.keyword(element);
            if element.len() == text.len() { ty } else { array(ty, 4) }
        };
        let returns = take(rest.next().unwrap_or(0));
        let count = rest.next().unwrap_or(0);
        let mut params = Vec::with_capacity(count as usize);
        for _ in 0..count {
            let mut byte = rest.next().unwrap_or(0);
            let direction = match byte {
                254 => Direction::Out,
                255 => Direction::InOut,
                _ => Direction::In,
            };
            if byte >= 254 {
                byte = rest.next().unwrap_or(0);
            }
            params.push((take(byte), direction));
        }
        let own = since.max(overload_since(name, &params));
        if (own <= language.version || brought)
            && typed
            && (flags & 2 == 0 || language.compatibility || renamed.is_some()
                || (language.deprecated && name != "ftransform"))
        {
            // A lookup with a bias takes a level from derivatives, which only fragments have.
            let stages = if flags & 1 != 0 { FRAGMENT } else { function_stages(name) };
            out.push(Overload { params, returns, stages, canonical: renamed });
        }
    }
    out
}

fn plain(params: &[Type], returns: Type, stages: u8) -> Overload {
    let params = params.iter().map(|ty| (ty.clone(), Direction::In)).collect();
    Overload { params, returns, stages, canonical: None }
}

/// What 1.30 calls a lookup an extension named by its sampler, and the sampler it is of:
/// GL_ARB_shader_texture_lod's and GL_EXT_gpu_shader4's. What a shadow's answers is another type
/// there, and is not among them.
fn renamed(name: &str, language: &Language) -> Option<(&'static str, Texture)> {
    #[rustfmt::skip]
    const LOOKUPS: [(&str, &str); 12] = [("", "texture"), ("Lod", "textureLod"),
        ("Grad", "textureGrad"), ("Offset", "textureOffset"), ("LodOffset", "textureLodOffset"),
        ("GradOffset", "textureGradOffset"), ("Proj", "textureProj"),
        ("ProjLod", "textureProjLod"), ("ProjGrad", "textureProjGrad"),
        ("ProjOffset", "textureProjOffset"), ("ProjLodOffset", "textureProjLodOffset"),
        ("ProjGradOffset", "textureProjGradOffset")];
    #[rustfmt::skip]
    const SAMPLERS: [(&str, Dim, bool); 8] = [("1DArray", Dim::D1, true),
        ("2DArray", Dim::D2, true), ("2DRect", Dim::Rect, false), ("Buffer", Dim::Buffer, false),
        ("1D", Dim::D1, false), ("2D", Dim::D2, false), ("3D", Dim::D3, false),
        ("Cube", Dim::Cube, false)];
    let whole = language.extension("GL_EXT_gpu_shader4");
    let levels = ["GL_ARB_shader_texture_lod", "GL_EXT_shader_texture_lod"];
    let by_level = levels.into_iter().any(|one| language.extension(one));
    let (rest, fixed) = [("texelFetch", "texelFetch"), ("textureSize", "textureSize")].into_iter()
        .find_map(|(head, core)| Some((name.strip_prefix(head)?, Some(core))))
        .or_else(|| Some((name.strip_prefix("texture")?, None)))?;
    let (rest, dim, array) = SAMPLERS.into_iter()
        .find_map(|(text, dim, array)| Some((rest.strip_prefix(text)?, dim, array)))?;
    let plain = rest.strip_suffix("ARB").or(rest.strip_suffix("EXT")).unwrap_or(rest);
    let core = match fixed {
        Some("texelFetch") if plain == "Offset" => "texelFetchOffset",
        Some(core) if plain.is_empty() => core,
        Some(_) => return None,
        None => LOOKUPS.into_iter().find(|one| one.0 == plain)?.1,
    };
    let there = whole || (fixed.is_none() && by_level && (plain.ends_with("Lod") || plain.ends_with("Grad")))
        || (fixed.is_none() && array && language.extension("GL_EXT_texture_array"));
    there.then_some((core, Texture { dim, shadow: false, array, ms: false, sampled: Base::Float }))
}

/// The functions extensions define themselves, in every version.
fn extended(name: &str, language: &Language) -> Vec<Overload> {
    if let Some((core, of)) = renamed(name, language) {
        let mut found = catalogued(core, language, Some(core));
        found.retain(|one| matches!(&one.params[0].0, Type::Sampler(other)
            if (other.dim, other.array, other.shadow, other.ms) == (of.dim, of.array, false, false)));
        return found;
    }
    let (core, extension) = match name {
        "textureQueryLOD" => ("textureQueryLod", "GL_ARB_texture_query_lod"),
        "anyInvocationARB" => ("anyInvocation", "GL_ARB_shader_group_vote"),
        "allInvocationsARB" => ("allInvocations", "GL_ARB_shader_group_vote"),
        "allInvocationsEqualARB" => ("allInvocationsEqual", "GL_ARB_shader_group_vote"),
        _ => ("", "GL_ARB_texture_rectangle"),
    };
    if !language.extension(extension) {
        return Vec::new();
    }
    if !core.is_empty() {
        return catalogued(core, language, Some(core));
    }
    let rect = |shadow| {
        let (dim, sampled) = (Dim::Rect, Base::Float);
        Type::Sampler(Texture { dim, shadow, array: false, ms: false, sampled })
    };
    let sizes: &[u8] = match name {
        "texture2DRect" => &[2],
        "texture2DRectProj" => &[3, 4],
        "shadow2DRect" => &[3],
        "shadow2DRectProj" => &[4],
        _ => &[],
    };
    let shadow = name.starts_with("shadow");
    sizes.iter().map(|&n| plain(&[rect(shadow), vector(Base::Float, n)], VEC4, ALL)).collect()
}

/// The functions of 1.10 and 1.20, whose lookups differ from the catalogue's: the forms with a
/// bias are the fragment's, those with a level the vertex's.
fn early(name: &str) -> Vec<Overload> {
    let mut out = Vec::new();
    let float = |n: u8| vector(Base::Float, n);
    let mut add = |params: &[Type], returns: Type, stages: u8| {
        out.push(plain(params, returns, stages));
    };
    match name {
        "radians" | "degrees" | "sin" | "cos" | "tan" | "asin" | "acos" | "atan" | "exp"
        | "log" | "exp2" | "log2" | "sqrt" | "inversesqrt" | "abs" | "sign" | "floor" | "ceil"
        | "fract" | "normalize" | "dFdx" | "dFdy" | "fwidth" => {
            let stages = function_stages(name);
            (1..5).for_each(|n| add(&[float(n)], float(n), stages));
            if name == "atan" {
                (1..5).for_each(|n| add(&[float(n), float(n)], float(n), ALL));
            }
        }
        "pow" | "reflect" => (1..5).for_each(|n| add(&[float(n), float(n)], float(n), ALL)),
        "mod" | "min" | "max" | "clamp" | "mix" | "step" | "smoothstep" => {
            for n in 1..5 {
                let g = float(n);
                // With scalars for all but one, and with every argument as long.
                for other in [FLOAT, g.clone()].iter().take(if n == 1 { 1 } else { 2 }) {
                    let (g, o) = (g.clone(), other.clone());
                    let params = match name {
                        "clamp" => vec![g, o.clone(), o],
                        "mix" => vec![g.clone(), g, o],
                        "step" => vec![o, g],
                        "smoothstep" => vec![o.clone(), o, g],
                        _ => vec![g, o],
                    };
                    add(&params, float(n), ALL);
                }
            }
        }
        "length" => (1..5).for_each(|n| add(&[float(n)], FLOAT, ALL)),
        "distance" | "dot" => (1..5).for_each(|n| add(&[float(n), float(n)], FLOAT, ALL)),
        "faceforward" => {
            (1..5).for_each(|n| add(&[float(n), float(n), float(n)], float(n), ALL));
        }
        "refract" => (1..5).for_each(|n| add(&[float(n), float(n), FLOAT], float(n), ALL)),
        "noise1" | "noise2" | "noise3" | "noise4" => {
            let size = name.as_bytes()[5] - b'0';
            (1..5).for_each(|n| add(&[float(n)], float(size), ALL));
        }
        "cross" => add(&[VEC3, VEC3], VEC3, ALL),
        "ftransform" => add(&[], VEC4, VERTEX),
        "matrixCompMult" | "transpose" | "outerProduct" => {
            for (cols, rows) in (2..5).flat_map(|c| (2..5).map(move |r| (c, r))) {
                let m = matrix(Base::Float, cols, rows);
                match name {
                    "matrixCompMult" => add(&[m.clone(), m.clone()], m, ALL),
                    "transpose" => add(&[m], matrix(Base::Float, rows, cols), ALL),
                    _ => add(&[float(rows), float(cols)], m, ALL),
                }
            }
        }
        "lessThan" | "lessThanEqual" | "greaterThan" | "greaterThanEqual" | "equal"
        | "notEqual" => {
            let bases: &[Base] = if name.ends_with("qual") && !name.contains("Than") {
                &[Base::Float, Base::Int, Base::Bool]
            } else {
                &[Base::Float, Base::Int]
            };
            for n in 2..5 {
                for &base in bases {
                    add(&[vector(base, n), vector(base, n)], vector(Base::Bool, n), ALL);
                }
            }
        }
        "any" | "all" => (2..5).for_each(|n| add(&[vector(Base::Bool, n)], BOOL, ALL)),
        "not" => {
            (2..5).for_each(|n| add(&[vector(Base::Bool, n)], vector(Base::Bool, n), ALL));
        }
        _ => {
            let level = name.strip_suffix("Lod");
            let (sampler, coords): (&str, &[u8]) = match level.unwrap_or(name) {
                "texture1D" => ("sampler1D", &[1]),
                "texture1DProj" => ("sampler1D", &[2, 4]),
                "texture2D" => ("sampler2D", &[2]),
                "texture2DProj" => ("sampler2D", &[3, 4]),
                "texture3D" => ("sampler3D", &[3]),
                "texture3DProj" => ("sampler3D", &[4]),
                "textureCube" => ("samplerCube", &[3]),
                "shadow1D" => ("sampler1DShadow", &[3]),
                "shadow2D" => ("sampler2DShadow", &[3]),
                "shadow1DProj" => ("sampler1DShadow", &[4]),
                "shadow2DProj" => ("sampler2DShadow", &[4]),
                _ => return out,
            };
            let sampler = basic_type(sampler).map_or(Type::Void, |found| found.0);
            for &n in coords {
                if level.is_some() {
                    add(&[sampler.clone(), float(n), FLOAT], VEC4, VERTEX);
                } else {
                    add(&[sampler.clone(), float(n)], VEC4, ALL);
                    add(&[sampler.clone(), float(n), FLOAT], VEC4, FRAGMENT);
                }
            }
        }
    }
    out
}

/// The overloads of a built-in function a shader has, in any stage: whether its stage is among
/// them (`Overload::stages`) is the caller's to check, and to say.
pub fn overloads(name: &str, language: &Language) -> Vec<Overload> {
    // An extension's lookup has all of the version's own of the name, in every stage.
    if renamed(name, language).is_some() { return extended(name, language); }
    let mut found =
        if language.version >= 130 { catalogued(name, language, None) } else { early(name) };
    found.extend(extended(name, language));
    found
}

/// The constants of 1.30 and later, by what brings them where that is not a feature its name
/// says (`constant_here`).
#[rustfmt::skip]
const CONSTANTS: [(&str, i32); 75] = [
    ("gl_MaxVertexAttribs", 16), ("gl_MaxVertexUniformVectors", 256),
    ("gl_MaxVertexUniformComponents", 1024), ("gl_MaxVertexOutputComponents", 64),
    ("gl_MaxVaryingComponents", 32), ("gl_MaxVaryingVectors", 15),
    ("gl_MaxVertexTextureImageUnits", 16), ("gl_MaxVertexImageUniforms", 0),
    ("gl_MaxVertexAtomicCounters", 0), ("gl_MaxVertexAtomicCounterBuffers", 0),
    ("gl_MaxTessPatchComponents", 120), ("gl_MaxPatchVertices", 32), ("gl_MaxTessGenLevel", 64),
    ("gl_MaxTessControlInputComponents", 128), ("gl_MaxTessControlOutputComponents", 128),
    ("gl_MaxTessControlTextureImageUnits", 16), ("gl_MaxTessControlUniformComponents", 1024),
    ("gl_MaxTessControlTotalOutputComponents", 4096), ("gl_MaxTessControlImageUniforms", 0),
    ("gl_MaxTessControlAtomicCounters", 0), ("gl_MaxTessControlAtomicCounterBuffers", 0),
    ("gl_MaxTessEvaluationInputComponents", 128),
    ("gl_MaxTessEvaluationOutputComponents", 128),
    ("gl_MaxTessEvaluationTextureImageUnits", 16),
    ("gl_MaxTessEvaluationUniformComponents", 1024), ("gl_MaxTessEvaluationImageUniforms", 0),
    ("gl_MaxTessEvaluationAtomicCounters", 0), ("gl_MaxTessEvaluationAtomicCounterBuffers", 0),
    ("gl_MaxGeometryInputComponents", 64), ("gl_MaxGeometryOutputComponents", 128),
    ("gl_MaxGeometryImageUniforms", 0), ("gl_MaxGeometryTextureImageUnits", 16),
    ("gl_MaxGeometryOutputVertices", 256), ("gl_MaxGeometryTotalOutputComponents", 1024),
    ("gl_MaxGeometryUniformComponents", 1024), ("gl_MaxGeometryVaryingComponents", 64),
    ("gl_MaxGeometryAtomicCounters", 0), ("gl_MaxGeometryAtomicCounterBuffers", 0),
    ("gl_MaxFragmentImageUniforms", 8), ("gl_MaxFragmentInputComponents", 128),
    ("gl_MaxFragmentUniformVectors", 256), ("gl_MaxFragmentUniformComponents", 1024),
    ("gl_MaxFragmentAtomicCounters", 8), ("gl_MaxFragmentAtomicCounterBuffers", 1),
    ("gl_MaxDrawBuffers", 4), ("gl_MaxTextureImageUnits", 16),
    ("gl_MinProgramTexelOffset", -8), ("gl_MaxProgramTexelOffset", 7), ("gl_MaxImageUnits", 8),
    ("gl_MaxSamples", 4), ("gl_MaxImageSamples", 0), ("gl_MaxClipDistances", 8),
    ("gl_MaxCullDistances", 8), ("gl_MaxViewports", 16), ("gl_MaxComputeImageUniforms", 8),
    ("gl_MaxComputeUniformComponents", 1024), ("gl_MaxComputeTextureImageUnits", 16),
    ("gl_MaxComputeAtomicCounters", 8), ("gl_MaxComputeAtomicCounterBuffers", 8),
    ("gl_MaxCombinedTextureImageUnits", 16), ("gl_MaxCombinedImageUniforms", 48),
    ("gl_MaxCombinedImageUnitsAndFragmentOutputs", 8),
    ("gl_MaxCombinedShaderOutputResources", 16), ("gl_MaxCombinedAtomicCounters", 8),
    ("gl_MaxCombinedAtomicCounterBuffers", 1), ("gl_MaxCombinedClipAndCullDistances", 8),
    ("gl_MaxAtomicCounterBindings", 1), ("gl_MaxAtomicCounterBufferSize", 32),
    ("gl_MaxTransformFeedbackBuffers", 4),
    ("gl_MaxTransformFeedbackInterleavedComponents", 64), ("gl_MaxTextureUnits", 4),
    ("gl_MaxTextureCoords", 8), ("gl_MaxClipPlanes", 6), ("gl_MaxVaryingFloats", 32),
    ("gl_MaxLights", 8),
];

fn constant_here(name: &str, language: &Language) -> bool {
    let at = language.version;
    let has = |words: &[&str]| words.iter().any(|word| name.contains(word));
    match name {
        "gl_MaxVaryingComponents" | "gl_MaxClipDistances" | "gl_MinProgramTexelOffset"
        | "gl_MaxProgramTexelOffset" => at >= 130,
        "gl_MaxVertexOutputComponents" | "gl_MaxFragmentInputComponents" => at >= 150,
        "gl_MaxTransformFeedbackBuffers" | "gl_MaxTransformFeedbackInterleavedComponents" => {
            at >= 400
        }
        "gl_MaxVertexUniformVectors" | "gl_MaxFragmentUniformVectors"
        | "gl_MaxVaryingVectors" => at >= 410 || language.profile == Some(Profile::Es),
        "gl_MaxViewports" => at >= 410 || language.has(Feature::ViewportArray),
        "gl_MaxCullDistances" | "gl_MaxCombinedClipAndCullDistances" => {
            language.has(Feature::CullDistance)
        }
        "gl_MaxSamples" => at >= 450,
        "gl_MaxTextureUnits" | "gl_MaxTextureCoords" | "gl_MaxClipPlanes"
        | "gl_MaxVaryingFloats" | "gl_MaxLights" => language.compatibility,
        _ if has(&["Tess", "PatchVertices"]) => language.has(Feature::Tessellation),
        _ if has(&["Geometry"]) => language.has(Feature::Geometry),
        _ if has(&["Compute"]) => language.has(Feature::Compute),
        _ if has(&["TextureImage"]) => true,
        _ if has(&["Image", "ShaderOutputResources"]) => language.has(Feature::Images),
        _ if has(&["AtomicCounter"]) => language.has(Feature::AtomicCounters),
        _ => true,
    }
}

/// The constants 1.10 and 1.20 have.
#[rustfmt::skip]
const EARLY_CONSTANTS: [&str; 12] = ["gl_MaxLights", "gl_MaxClipPlanes", "gl_MaxTextureUnits",
    "gl_MaxTextureCoords", "gl_MaxVertexAttribs", "gl_MaxVertexUniformComponents",
    "gl_MaxVaryingFloats", "gl_MaxVertexTextureImageUnits", "gl_MaxCombinedTextureImageUnits",
    "gl_MaxTextureImageUnits", "gl_MaxFragmentUniformComponents", "gl_MaxDrawBuffers"];

fn constant(name: &str, language: &Language) -> Option<Variable> {
    let early = language.version < 130;
    let size = match name {
        "gl_MaxComputeWorkGroupCount" => Some([65535.; 3]),
        "gl_MaxComputeWorkGroupSize" => Some(limits::WORK_GROUP.map(f64::from)),
        _ => None,
    };
    if let Some(size) = size {
        let ty = Type::Vector(Base::Int, 3);
        return (!early && language.has(Feature::Compute))
            .then(|| Variable { value: Some(size.to_vec()), ..variable(ty, Role::Const) });
    }
    let &(_, value) = CONSTANTS.iter().find(|row| row.0 == name)?;
    let here =
        if early { EARLY_CONSTANTS.contains(&name) } else { constant_here(name, language) };
    here.then(|| Variable { value: Some(vec![value as f64]), ..variable(INT, Role::Const) })
}

fn variable(ty: Type, role: Role) -> Variable {
    Variable { ty, role, value: None, alias: None }
}

fn structure(name: &str, id: i32, fields: &[(&str, Type)]) -> Type {
    let fields =
        fields.iter().map(|(name, ty)| Field { name: (*name).into(), ty: ty.clone() }).collect();
    Type::Struct(Rc::new(Struct { name: name.into(), fields, id }))
}

/// The fixed-function state a shader reads: every uniform of the compatibility profile.
pub fn state(name: &str) -> Option<Type> {
    let coords = |ty| array(ty, limits::TEXTURE_COORDS);
    for suffix in ["InverseTranspose", "Inverse", "Transpose", ""] {
        let Some(matrix_name) = name.strip_suffix(suffix) else { continue };
        let mat4 = matrix(Base::Float, 4, 4);
        match matrix_name {
            "gl_ModelViewMatrix" | "gl_ProjectionMatrix" | "gl_ModelViewProjectionMatrix" => {
                return Some(mat4);
            }
            "gl_TextureMatrix" => return Some(coords(mat4)),
            _ => (),
        }
    }
    Some(match name {
        "gl_NormalMatrix" => matrix(Base::Float, 3, 3),
        "gl_NormalScale" => FLOAT,
        "gl_DepthRange" => structure(
            "gl_DepthRangeParameters",
            -1,
            &[("near", FLOAT), ("far", FLOAT), ("diff", FLOAT)],
        ),
        "gl_ClipPlane" => array(VEC4, limits::CLIP_PLANES),
        "gl_Point" => structure(
            "gl_PointParameters",
            -2,
            &[
                ("size", FLOAT),
                ("sizeMin", FLOAT),
                ("sizeMax", FLOAT),
                ("fadeThresholdSize", FLOAT),
                ("distanceConstantAttenuation", FLOAT),
                ("distanceLinearAttenuation", FLOAT),
                ("distanceQuadraticAttenuation", FLOAT),
            ],
        ),
        "gl_FrontMaterial" | "gl_BackMaterial" => structure(
            "gl_MaterialParameters",
            -3,
            &[
                ("emission", VEC4),
                ("ambient", VEC4),
                ("diffuse", VEC4),
                ("specular", VEC4),
                ("shininess", FLOAT),
            ],
        ),
        "gl_LightSource" => {
            let light = structure(
                "gl_LightSourceParameters",
                -4,
                &[
                    ("ambient", VEC4),
                    ("diffuse", VEC4),
                    ("specular", VEC4),
                    ("position", VEC4),
                    ("halfVector", VEC4),
                    ("spotDirection", VEC3),
                    ("spotExponent", FLOAT),
                    ("spotCutoff", FLOAT),
                    ("spotCosCutoff", FLOAT),
                    ("constantAttenuation", FLOAT),
                    ("linearAttenuation", FLOAT),
                    ("quadraticAttenuation", FLOAT),
                ],
            );
            array(light, limits::LIGHTS)
        }
        "gl_LightModel" => structure("gl_LightModelParameters", -5, &[("ambient", VEC4)]),
        "gl_FrontLightModelProduct" | "gl_BackLightModelProduct" => {
            structure("gl_LightModelProducts", -6, &[("sceneColor", VEC4)])
        }
        "gl_FrontLightProduct" | "gl_BackLightProduct" => {
            let fields = [("ambient", VEC4), ("diffuse", VEC4), ("specular", VEC4)];
            array(structure("gl_LightProducts", -7, &fields), limits::LIGHTS)
        }
        "gl_TextureEnvColor" => array(VEC4, limits::TEXTURE_UNITS),
        "gl_EyePlaneS" | "gl_EyePlaneT" | "gl_EyePlaneR" | "gl_EyePlaneQ"
        | "gl_ObjectPlaneS" | "gl_ObjectPlaneT" | "gl_ObjectPlaneR" | "gl_ObjectPlaneQ" => {
            coords(VEC4)
        }
        "gl_Fog" => structure(
            "gl_FogParameters",
            -8,
            &[
                ("color", VEC4),
                ("density", FLOAT),
                ("start", FLOAT),
                ("end", FLOAT),
                ("scale", FLOAT),
            ],
        ),
        _ => return None,
    })
}

/// The attribute of the vertex a built-in one reads, by the fixed pipeline's names.
pub fn attribute(name: &str) -> Option<&'static str> {
    Some(match name {
        "gl_Vertex" => "position",
        "gl_Color" => "color",
        "gl_SecondaryColor" => "secondary",
        "gl_Normal" => "normal",
        "gl_FogCoord" => "fogCoord",
        "gl_MultiTexCoord0" => "texCoord0",
        "gl_MultiTexCoord1" => "texCoord1",
        "gl_MultiTexCoord2" => "texCoord2",
        "gl_MultiTexCoord3" => "texCoord3",
        "gl_MultiTexCoord4" => "texCoord4",
        "gl_MultiTexCoord5" => "texCoord5",
        "gl_MultiTexCoord6" => "texCoord6",
        "gl_MultiTexCoord7" => "texCoord7",
        _ => return None,
    })
}

/// The fields of gl_PerVertex: what a vertex has for the fixed stages.
fn per_vertex_fields(language: &Language) -> Vec<(&'static str, Type)> {
    let distances = array(FLOAT, limits::CLIP_DISTANCES);
    let mut fields = vec![
        ("gl_Position", VEC4),
        ("gl_PointSize", FLOAT),
        ("gl_ClipDistance", distances.clone()),
    ];
    if language.has(Feature::CullDistance) {
        fields.push(("gl_CullDistance", distances));
    }
    if language.compatibility {
        fields.extend([
            ("gl_ClipVertex", VEC4),
            ("gl_FrontColor", VEC4),
            ("gl_BackColor", VEC4),
            ("gl_FrontSecondaryColor", VEC4),
            ("gl_BackSecondaryColor", VEC4),
            ("gl_TexCoord", array(VEC4, limits::TEXTURE_COORDS)),
            ("gl_FogFragCoord", FLOAT),
        ]);
    }
    fields
}

pub fn per_vertex(language: &Language) -> Type {
    structure("gl_PerVertex", -100, &per_vertex_fields(language))
}

/// A built-in variable of a stage by its name; gl_in and gl_out are arrays with no length where
/// the stage's layout gives it.
pub fn builtin(stage: Stage, language: &Language, name: &str) -> Option<Variable> {
    if !name.starts_with("gl_") {
        return None;
    }
    let found = constant(name, language).or_else(|| {
        let here = language.compatibility || name == "gl_DepthRange";
        state(name).filter(|_| here).map(|ty| variable(ty, Role::Uniform))
    });
    if found.is_some() {
        return found;
    }
    let v = language.version;
    if v < 130 {
        early_variable(stage, language, name)
    } else if name == "gl_NumSamples" && language.has(Feature::SampleShading) {
        // Every target here has one sample a pixel.
        Some(Variable { value: Some(vec![1.]), ..variable(INT, Role::Const) })
    } else {
        stage_variable(stage, language, name)
    }
    .or_else(|| extension_variable(stage, language, name))
}

fn extension_variable(stage: Stage, language: &Language, name: &str) -> Option<Variable> {
    let (extension, alias) = match name {
        "gl_VertexID" | "gl_InstanceID" => ("GL_EXT_gpu_shader4", None),
        "gl_InstanceIDARB" => ("GL_ARB_draw_instanced", Some("gl_InstanceID")),
        "gl_BaseVertexARB" => ("GL_ARB_shader_draw_parameters", Some("gl_BaseVertex")),
        "gl_BaseInstanceARB" => ("GL_ARB_shader_draw_parameters", Some("gl_BaseInstance")),
        "gl_DrawIDARB" => ("GL_ARB_shader_draw_parameters", Some("gl_DrawID")),
        _ => return None,
    };
    (stage == Stage::Vertex && language.extension(extension))
        .then(|| Variable { alias, ..variable(INT, Role::In) })
}

/// The attributes every vertex shader of the compatibility profile reads.
fn vertex_attribute(name: &str) -> Option<Variable> {
    let ty = match name {
        "gl_Normal" => VEC3,
        "gl_FogCoord" => FLOAT,
        _ => VEC4,
    };
    attribute(name).map(|_| variable(ty, Role::Attribute))
}

fn early_variable(stage: Stage, language: &Language, name: &str) -> Option<Variable> {
    let coords = array(VEC4, limits::TEXTURE_COORDS);
    if stage == Stage::Vertex {
        if name == "gl_ClipDistance" {
            return None;
        }
        let fields = per_vertex_fields(language);
        let field = fields.into_iter().find(|field| field.0 == name);
        return field.map(|(_, ty)| variable(ty, Role::Out)).or_else(|| vertex_attribute(name));
    }
    let (ty, role) = match name {
        "gl_FragCoord" | "gl_Color" | "gl_SecondaryColor" => (VEC4, Role::In),
        "gl_FrontFacing" => (BOOL, Role::In),
        "gl_PointCoord" => (VEC2, Role::In),
        "gl_TexCoord" => (coords, Role::In),
        "gl_FogFragCoord" => (FLOAT, Role::In),
        "gl_FragColor" => (VEC4, Role::Out),
        "gl_FragData" => (array(VEC4, limits::DRAW_BUFFERS), Role::Out),
        "gl_FragDepth" => (FLOAT, Role::Out),
        _ => return None,
    };
    Some(variable(ty, role))
}

fn stage_variable(stage: Stage, language: &Language, name: &str) -> Option<Variable> {
    let v = language.version;
    let has = |feature| language.has(feature);
    let input = |ty| Some(variable(ty, Role::In));
    let output = |ty| Some(variable(ty, Role::Out));
    let levels = |n| array(FLOAT, n);
    let uvec3 = Type::Vector(Base::Uint, 3);
    let per_vertex_output = || {
        let field = per_vertex_fields(language).into_iter().find(|field| field.0 == name);
        field.map(|(_, ty)| variable(ty, Role::Out))
    };
    match stage {
        Stage::Vertex => match name {
            "gl_VertexID" => input(INT),
            "gl_InstanceID" if v >= 140 => input(INT),
            "gl_DrawID" | "gl_BaseVertex" | "gl_BaseInstance" if v >= 460 => input(INT),
            _ => per_vertex_output().or_else(|| {
                vertex_attribute(name).filter(|_| language.compatibility)
            }),
        },
        Stage::TessControl | Stage::TessEvaluation => {
            let control = stage == Stage::TessControl;
            let level = if control { Role::Out } else { Role::In };
            match name {
                "gl_in" => input(array(per_vertex(language), limits::PATCH_VERTICES)),
                "gl_PatchVerticesIn" | "gl_PrimitiveID" => input(INT),
                "gl_TessLevelOuter" => Some(variable(levels(4), level)),
                "gl_TessLevelInner" => Some(variable(levels(2), level)),
                "gl_InvocationID" if control => input(INT),
                "gl_out" if control => output(array(per_vertex(language), 0)),
                "gl_TessCoord" if !control => input(VEC3),
                _ if control => None,
                _ => per_vertex_output(),
            }
        }
        Stage::Geometry => match name {
            "gl_in" => input(array(per_vertex(language), 0)),
            "gl_PrimitiveIDIn" => input(INT),
            "gl_InvocationID" if has(Feature::GpuShader5) => input(INT),
            "gl_PrimitiveID" | "gl_Layer" => output(INT),
            "gl_ViewportIndex" if has(Feature::ViewportArray) => output(INT),
            _ => per_vertex_output(),
        },
        Stage::Fragment => match name {
            "gl_FragCoord" => input(VEC4),
            "gl_FrontFacing" => input(BOOL),
            "gl_ClipDistance" => input(levels(limits::CLIP_DISTANCES)),
            "gl_CullDistance" if has(Feature::CullDistance) => {
                input(levels(limits::CLIP_DISTANCES))
            }
            "gl_HelperInvocation" if v >= 450 => input(BOOL),
            "gl_PointCoord" => input(VEC2),
            "gl_PrimitiveID" if v >= 150 => input(INT),
            "gl_SampleID" if has(Feature::SampleShading) => input(INT),
            "gl_SamplePosition" if has(Feature::SampleShading) => input(VEC2),
            "gl_SampleMask" if has(Feature::SampleShading) => output(array(INT, 1)),
            "gl_SampleMaskIn" if has(Feature::GpuShader5) => input(array(INT, 1)),
            "gl_Layer" | "gl_ViewportIndex" if has(Feature::FragmentLayerViewport) => input(INT),
            "gl_FragDepth" => output(FLOAT),
            _ if language.compatibility
                || (language.deprecated && matches!(name, "gl_FragColor" | "gl_FragData")) =>
            {
                early_variable(stage, language, name)
            }
            _ => None,
        },
        Stage::Compute => match name {
            "gl_NumWorkGroups" | "gl_WorkGroupID" | "gl_LocalInvocationID"
            | "gl_GlobalInvocationID" => input(uvec3),
            "gl_WorkGroupSize" => {
                Some(Variable { value: Some(vec![1.; 3]), ..variable(uvec3, Role::Const) })
            }
            "gl_LocalInvocationIndex" => input(UINT),
            _ => None,
        },
    }
}
