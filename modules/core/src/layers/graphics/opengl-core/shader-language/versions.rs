/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What each version of GLSL, each profile and each extension has: features, keywords,
//! reserved words. Before 1.50 there are no profiles, and the compatibility features are there.

use super::types::basic_type;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Stage {
    Vertex,
    TessControl,
    TessEvaluation,
    Geometry,
    Fragment,
    Compute,
}

impl Stage {
    pub const ALL: [Stage; 6] = [
        Stage::Vertex,
        Stage::TessControl,
        Stage::TessEvaluation,
        Stage::Geometry,
        Stage::Fragment,
        Stage::Compute,
    ];

    pub fn name(self) -> &'static str {
        ["vertex", "tessControl", "tessEvaluation", "geometry", "fragment", "compute"]
            [self as usize]
    }
}

/// Each with the version it came with (`SINCE`), or an extension before it (`EXTENSIONS`).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Feature {
    /// `in` and `out` at global scope; flat, smooth and noperspective.
    InOut,
    Uint,
    /// `%`, `<<`, `>>`, `&`, `|`, `^` and `~`.
    Bitwise,
    UniformBlocks,
    Layout,
    Geometry,
    /// Blocks for a stage's inputs and outputs.
    IoBlocks,
    ExplicitLocation,
    /// A fragment output's `layout(index)`: the blend's second source.
    DualSource,
    Double,
    Tessellation,
    Subroutine,
    SampleShading,
    /// Invocations and streams, samplers indexed at run time, the best of several overloads.
    GpuShader5,
    ViewportArray,
    SeparateShaders,
    /// int converts to uint, and anything numeric to double, implicitly.
    ImplicitUint,
    Gather,
    Images,
    AtomicCounters,
    ConservativeDepth,
    Binding,
    /// const parameters, initializer lists and the `.length()` of vectors and matrices.
    ShadingLanguage420Pack,
    ShaderStorage,
    Compute,
    ArraysOfArrays,
    ExplicitUniformLocation,
    FragmentLayerViewport,
    /// offset, align, component and the xfb_ qualifiers.
    EnhancedLayouts,
    CullDistance,
}

use Feature::*;

const SINCE: [u32; 30] = [
    130, 130, 130, 140, 140, 150, 150, 330, 330, 400, 400, 400, 400, 400, 410, 410, 400, 400, 420,
    420, 420, 420, 420, 430, 430, 430, 430, 430, 440, 450,
];
const _: () = assert!(CullDistance as usize == SINCE.len() - 1);

/// What an extension brings to a version before the one that made it core: features, words it
/// makes keywords, later versions' functions.
struct Extension {
    name: &'static str,
    features: &'static [Feature],
    keywords: &'static [&'static str],
    functions: &'static [&'static str],
}

const fn gives(
    name: &'static str,
    features: &'static [Feature],
    keywords: &'static [&'static str],
    functions: &'static [&'static str],
) -> Extension {
    Extension { name, features, keywords, functions }
}

#[rustfmt::skip]
static EXTENSIONS: [Extension; 41] = [
    gives("GL_ARB_uniform_buffer_object", &[UniformBlocks, Layout], &["layout"], &[]),
    gives("GL_ARB_explicit_attrib_location", &[ExplicitLocation, Layout], &["layout"], &[]),
    gives("GL_ARB_blend_func_extended", &[DualSource, Layout], &["layout"], &[]),
    gives("GL_ARB_draw_instanced", &[], &[], &[]),
    gives("GL_EXT_gpu_shader4", &[Bitwise, Uint], &["flat", "noperspective"], &[]),
    gives("GL_EXT_texture_array", &[], &["sampler1DArray", "sampler2DArray"], &[]),
    gives("GL_ARB_shader_texture_lod", &[], &[], &[]),
    gives("GL_EXT_shader_texture_lod", &[], &[], &[]),
    gives("GL_ARB_draw_buffers", &[], &[], &[]),
    gives("GL_EXT_draw_buffers", &[], &[], &[]),
    gives("GL_ATI_draw_buffers", &[], &[], &[]),
    gives("GL_OES_standard_derivatives", &[], &[], &[]),
    gives("GL_ARB_texture_rectangle", &[], &["sampler2DRect", "sampler2DRectShadow"], &[]),
    gives("GL_ARB_shading_language_packing", &[], &[], &["packSnorm2x16", "unpackSnorm2x16",
        "packUnorm2x16", "unpackUnorm2x16", "packHalf2x16", "unpackHalf2x16", "packUnorm4x8",
        "unpackUnorm4x8", "packSnorm4x8", "unpackSnorm4x8"]),
    gives("GL_ARB_gpu_shader5", &[ImplicitUint, Gather, GpuShader5], &["precise", "sample"],
        &["bitfieldReverse", "bitCount", "findLSB", "findMSB", "fma", "packUnorm2x16",
        "unpackUnorm2x16", "packUnorm4x8", "unpackUnorm4x8", "packSnorm4x8", "unpackSnorm4x8",
        "bitfieldExtract", "bitfieldInsert", "uaddCarry", "usubBorrow", "umulExtended",
        "imulExtended", "frexp", "ldexp", "textureGather", "textureGatherOffset",
        "textureGatherOffsets", "interpolateAtCentroid", "interpolateAtSample",
        "interpolateAtOffset", "EmitStreamVertex", "EndStreamPrimitive"]),
    gives("GL_ARB_texture_gather", &[Gather], &[], &["textureGather", "textureGatherOffset"]),
    gives("GL_ARB_texture_cube_map_array", &[], &["samplerCubeArray", "samplerCubeArrayShadow",
        "isamplerCubeArray", "usamplerCubeArray"], &[]),
    gives("GL_ARB_gpu_shader_fp64", &[Double], &["double", "dvec2", "dvec3", "dvec4", "dmat2",
        "dmat3", "dmat4", "dmat2x2", "dmat2x3", "dmat2x4", "dmat3x2", "dmat3x3", "dmat3x4",
        "dmat4x2", "dmat4x3", "dmat4x4"], &["packDouble2x32", "unpackDouble2x32"]),
    gives("GL_ARB_shader_subroutine", &[Subroutine], &["subroutine"], &[]),
    gives("GL_ARB_tessellation_shader", &[Tessellation], &["patch"], &["barrier"]),
    gives("GL_ARB_sample_shading", &[SampleShading], &[], &[]),
    gives("GL_ARB_viewport_array", &[ViewportArray], &[], &[]),
    gives("GL_ARB_fragment_layer_viewport", &[FragmentLayerViewport], &[], &[]),
    gives("GL_ARB_separate_shader_objects", &[SeparateShaders, Layout], &["layout"], &[]),
    gives("GL_ARB_shading_language_420pack", &[ShadingLanguage420Pack, Binding, Layout],
        &["layout"], &[]),
    gives("GL_ARB_explicit_uniform_location", &[ExplicitUniformLocation, Layout], &["layout"],
        &[]),
    gives("GL_ARB_conservative_depth", &[ConservativeDepth, Layout], &["layout"], &[]),
    gives("GL_ARB_shader_image_load_store", &[Images, Layout], &["layout", "coherent",
        "volatile", "restrict", "readonly", "writeonly"], &["imageLoad", "imageStore",
        "imageAtomicAdd", "imageAtomicMin", "imageAtomicMax", "imageAtomicAnd", "imageAtomicOr",
        "imageAtomicXor", "imageAtomicExchange", "imageAtomicCompSwap", "memoryBarrier"]),
    gives("GL_ARB_shader_atomic_counters", &[AtomicCounters, Layout], &["layout",
        "atomic_uint"], &["atomicCounterIncrement", "atomicCounterDecrement", "atomicCounter"]),
    gives("GL_ARB_shader_storage_buffer_object", &[ShaderStorage, Layout], &["layout", "buffer",
        "coherent", "volatile", "restrict", "readonly", "writeonly"], &["atomicAdd",
        "atomicMin", "atomicMax", "atomicAnd", "atomicOr", "atomicXor", "atomicExchange",
        "atomicCompSwap", "memoryBarrierBuffer"]),
    gives("GL_ARB_compute_shader", &[Compute, Layout], &["layout", "shared"], &["barrier",
        "memoryBarrierShared", "groupMemoryBarrier", "memoryBarrierAtomicCounter",
        "memoryBarrierBuffer", "memoryBarrierImage"]),
    gives("GL_ARB_arrays_of_arrays", &[ArraysOfArrays], &[], &[]),
    gives("GL_ARB_enhanced_layouts", &[EnhancedLayouts, Layout], &["layout"], &[]),
    gives("GL_ARB_cull_distance", &[CullDistance], &[], &[]),
    gives("GL_ARB_derivative_control", &[], &[], &["dFdxFine", "dFdyFine", "dFdxCoarse",
        "dFdyCoarse", "fwidthFine", "fwidthCoarse"]),
    gives("GL_ARB_texture_query_levels", &[], &[], &["textureQueryLevels"]),
    gives("GL_ARB_texture_query_lod", &[], &[], &[]),
    gives("GL_ARB_shader_draw_parameters", &[], &[], &[]),
    gives("GL_ARB_shader_bit_encoding", &[], &[], &["floatBitsToInt", "floatBitsToUint",
        "intBitsToFloat", "uintBitsToFloat"]),
    gives("GL_ARB_shader_texture_image_samples", &[], &[], &["textureSamples", "imageSamples"]),
    gives("GL_ARB_shader_group_vote", &[], &[], &[]),
];

/// Of every version (section 3.6).
#[rustfmt::skip]
const KEYWORDS: [&str; 25] = ["attribute", "const", "uniform", "varying", "centroid", "break",
    "continue", "do", "for", "while", "if", "else", "in", "out", "inout", "true", "false",
    "invariant", "discard", "return", "struct", "lowp", "mediump", "highp", "precision"];

#[rustfmt::skip]
const LATER_KEYWORDS: [(&str, u32); 18] = [("flat", 130), ("smooth", 130),
    ("noperspective", 130), ("switch", 130), ("case", 130), ("default", 130), ("layout", 140),
    ("patch", 400), ("sample", 400), ("subroutine", 400), ("precise", 400), ("coherent", 420),
    ("volatile", 420), ("restrict", 420), ("readonly", 420), ("writeonly", 420),
    ("buffer", 430), ("shared", 430)];

/// What 1.10 and 1.20 reserve.
#[rustfmt::skip]
const RESERVED_1X: [&str; 44] = ["asm", "class", "union", "enum", "typedef", "template", "this",
    "packed", "goto", "switch", "default", "inline", "noinline", "volatile", "public", "static",
    "extern", "external", "interface", "long", "short", "double", "half", "fixed", "unsigned",
    "input", "output", "hvec2", "hvec3", "hvec4", "dvec2", "dvec3", "dvec4", "fvec2", "fvec3",
    "fvec4", "sampler2DRect", "sampler3DRect", "sampler2DRectShadow", "sizeof", "cast",
    "namespace", "using", "case"];

/// What 1.30 and later reserve for future use.
#[rustfmt::skip]
const RESERVED: [&str; 39] = ["common", "partition", "active", "asm", "class", "union", "enum",
    "typedef", "template", "this", "resource", "goto", "inline", "noinline", "public", "static",
    "extern", "external", "interface", "long", "short", "half", "fixed", "unsigned", "superp",
    "input", "output", "hvec2", "hvec3", "hvec4", "fvec2", "fvec3", "fvec4", "filter", "sizeof",
    "cast", "namespace", "using", "sampler3DRect"];

/// Words 1.30 and later reserve until the version that made them keywords or types.
#[rustfmt::skip]
const RESERVED_UNTIL: [(&str, u32); 24] = [("packed", 140), ("volatile", 420), ("double", 400),
    ("dvec2", 400), ("dvec3", 400), ("dvec4", 400), ("dmat2", 400), ("dmat3", 400),
    ("dmat4", 400), ("sampler2DRect", 140), ("sampler2DRectShadow", 140),
    ("samplerBuffer", 140), ("sampler2DMS", 150), ("image1D", 420), ("image2D", 420),
    ("image3D", 420), ("imageCube", 420), ("imageBuffer", 420), ("image1DArray", 420),
    ("image2DArray", 420), ("iimage1D", 420), ("iimage2D", 420), ("uimage1D", 420),
    ("uimage2D", 420)];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Profile {
    Core,
    Compatibility,
    /// OpenGL ES's, of the desktop version that has all of it.
    Es,
}

/// The language a shader is in: its version, its profile and the extensions it enabled.
#[derive(Clone, Copy, Debug)]
pub struct Language {
    pub version: u32,
    /// None before 1.50.
    pub profile: Option<Profile>,
    /// Whether the compatibility profile's features are there.
    pub compatibility: bool,
    /// Whether what 1.30 deprecated and 4.20 took from the core profile is there: `attribute`,
    /// `varying`, gl_FragColor, gl_FragData and the lookups named by their samplers.
    pub deprecated: bool,
    /// By their places in `EXTENSIONS`.
    extensions: u64,
    features: u32,
}

impl Language {
    pub fn new<'a>(
        version: u32,
        profile: Option<Profile>,
        enabled: impl Iterator<Item = &'a str>,
    ) -> Language {
        let mut extensions = 0;
        let mut features = 0;
        for name in enabled {
            if let Some(k) = EXTENSIONS.iter().position(|extension| extension.name == name) {
                extensions |= 1 << k;
                for &feature in EXTENSIONS[k].features {
                    features |= 1 << feature as u32;
                }
            }
        }
        for (k, &since) in SINCE.iter().enumerate() {
            if since <= version {
                features |= 1 << k;
            }
        }
        Language {
            version,
            profile: profile.or((version >= 150).then_some(Profile::Core)),
            compatibility: version < 150 || profile == Some(Profile::Compatibility),
            deprecated: version < 420 || profile == Some(Profile::Compatibility),
            extensions,
            features,
        }
    }

    pub fn has(&self, feature: Feature) -> bool {
        self.features & 1 << feature as u32 != 0
    }

    fn enabled(&self) -> impl Iterator<Item = &'static Extension> + '_ {
        EXTENSIONS.iter().enumerate().filter(|(k, _)| self.extensions & 1 << k != 0)
            .map(|(_, extension)| extension)
    }

    pub fn extension(&self, name: &str) -> bool {
        self.enabled().any(|extension| extension.name == name)
    }

    /// Whether an extension brought a built-in function of a later version.
    pub fn brings(&self, function: &str) -> bool {
        self.enabled().any(|extension| extension.functions.contains(&function))
    }

    /// Whether a word is not a name: a keyword, or a type of the version or an extension.
    pub fn keyword(&self, word: &str) -> bool {
        KEYWORDS.contains(&word)
            || LATER_KEYWORDS.iter().any(|&(one, since)| one == word && since <= self.version)
            || self.names_type(word)
            || self.enabled().any(|extension| extension.keywords.contains(&word))
    }

    /// Whether a word is a basic type here.
    pub fn names_type(&self, word: &str) -> bool {
        basic_type(word).is_some_and(|(ty, since)| {
            since <= self.version
                || (since <= 140 && self.extension("GL_EXT_gpu_shader4"))
                || self.enabled().any(|extension| extension.keywords.contains(&word))
                || (matches!(ty, super::types::Type::Image(_))
                    && self.extension("GL_ARB_shader_image_load_store"))
        })
    }

    /// Whether no shader of the version may use a word.
    pub fn reserved(&self, word: &str) -> bool {
        let listed = if self.version < 130 {
            RESERVED_1X.contains(&word)
        } else {
            RESERVED.contains(&word)
                || RESERVED_UNTIL.iter().any(|&(one, until)| one == word && self.version < until)
        };
        listed && !self.keyword(word)
    }

    pub fn has_stage(&self, stage: Stage) -> bool {
        match stage {
            Stage::Geometry => self.has(Geometry),
            Stage::TessControl | Stage::TessEvaluation => self.has(Tessellation),
            Stage::Compute => self.has(Compute),
            Stage::Vertex | Stage::Fragment => true,
        }
    }
}

/// Extensions a shader may enable that the context does not name: one is of OpenGL ES, or is not
/// whole here.
const UNNAMED: [&str; 3] = ["GL_EXT_gpu_shader4", "GL_EXT_texture_array", "GL_ATI_draw_buffers"];
const OF_ES: [&str; 3] =
    ["GL_OES_standard_derivatives", "GL_EXT_shader_texture_lod", "GL_EXT_draw_buffers"];

/// Whether an extension is a macro of its name from the start (section 3.3).
pub fn named(extension: &str, es: bool) -> bool {
    if es { OF_ES.contains(&extension) } else {
        !UNNAMED.contains(&extension) && !OF_ES.contains(&extension)
    }
}

/// The extensions a shader may enable.
pub fn extensions() -> [&'static str; EXTENSIONS.len()] {
    core::array::from_fn(|k| EXTENSIONS[k].name)
}
