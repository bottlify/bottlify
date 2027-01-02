/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What a module writes out beside a shader's own code: functions WGSL has none for, and how the
//! formats WebGPU stores no texel of are packed in words.

/// A group of functions: its name, the groups it calls and its text.
pub struct Helper {
    pub name: &'static str,
    pub needs: &'static [&'static str],
    pub text: &'static str,
}

macro_rules! helpers {
    ($($name:literal: [$($need:literal),*],)*) => {
        const HELPERS: &[Helper] = &[$(Helper {
            name: $name,
            needs: &[$($need),*],
            text: include_str!(concat!("helpers/", $name, ".wgsl")),
        },)*];
    };
}

helpers! {
    "u64": [],
    "u128": ["u64"],
    "dblCore": ["u64"],
    "dblAdd": ["dblCore"],
    "dblMul": ["dblCore"],
    "dblDiv": ["dblCore"],
    "dblFma": ["dblCore", "u128"],
    "dblCompare": ["dblCore"],
    "dblConvert": ["dblCore"],
    "unsignedFloat": [],
    "cubeFaceSlope": [],
    "samplePosition": [],
    "umulhi": [],
    "bufferElement": [],
    "storeElement": [],
    "imulhi": ["umulhi"],
    "msad": [],
}

/// Asked only of the names the translator has.
pub fn helper(name: &str) -> &'static Helper {
    HELPERS.iter().find(|one| one.name == name).unwrap_or(&HELPERS[0])
}

/// A format written through a view as packed words: its bytes, how a register's four components
/// `v` are packed and how a texel `b` is read. Floats round to nearest even and lose their sign
/// where the format has none, normalised numbers round to nearest, integers clamp; what a format
/// lacks reads as 0, its alpha as 1.
pub struct Texel {
    pub format: &'static str,
    pub bytes: u32,
    pub pack: &'static str,
    pub unpack: &'static str,
}

pub fn texel(format: &str) -> Option<&'static Texel> {
    TEXELS.iter().find(|one| one.format == format)
}

const TEXELS: &[Texel] = &[
    Texel {
        format: "rg11b10ufloat",
        bytes: 4,
        pack: "packedUf(bitcast<u32>(bitcast<vec4<f32>>(v).x), 6u) | \
            (packedUf(bitcast<u32>(bitcast<vec4<f32>>(v).y), 6u) << 11u) | \
            (packedUf(bitcast<u32>(bitcast<vec4<f32>>(v).z), 5u) << 22u)",
        unpack: "vec4<u32>(unpackedUf(b & 0x7ffu, 6u), unpackedUf((b >> 11u) & 0x7ffu, 6u), \
            unpackedUf(b >> 22u, 5u), 0x3f800000u)",
    },
    Texel {
        format: "rgb10a2unorm",
        bytes: 4,
        pack: "dot(vec4<u32>(round(clamp(select(vec4<f32>(0.0), bitcast<vec4<f32>>(v), \
            bitcast<vec4<f32>>(v) == bitcast<vec4<f32>>(v)), vec4<f32>(0.0), vec4<f32>(1.0)) * \
            vec4<f32>(1023.0, 1023.0, 1023.0, 3.0))), vec4<u32>(1u, 1024u, 1048576u, \
            1073741824u))",
        unpack: "bitcast<vec4<u32>>(vec4<f32>(fma(vec3<f32>(f32(extractBits(b, 0u, 10u)), \
            f32(extractBits(b, 10u, 10u)), f32(extractBits(b, 20u, 10u))), \
            vec3<f32>(0.0009775161743164062), vec3<f32>(f32(extractBits(b, 0u, 10u)), \
            f32(extractBits(b, 10u, 10u)), f32(extractBits(b, 20u, 10u))) * \
            9.322329574956711e-10), fma(f32(b >> 30u), 0.33333325386047363, f32(b >> 30u) * \
            7.947286206899662e-8)))",
    },
    Texel {
        format: "rgb10a2uint",
        bytes: 4,
        pack: "(min(v.x, 1023u) | (min(v.y, 1023u) << 10u) | (min(v.z, 1023u) << 20u) | (min(v.w, \
            3u) << 30u))",
        unpack: "vec4<u32>(b & 1023u, (b >> 10u) & 1023u, (b >> 20u) & 1023u, b >> 30u)",
    },
    Texel {
        format: "rg16float",
        bytes: 4,
        pack: "pack2x16float(bitcast<vec4<f32>>(v).xy)",
        unpack: "vec4<u32>(bitcast<vec2<u32>>(unpack2x16float(b)), 0u, 0x3f800000u)",
    },
    Texel {
        format: "rg16unorm",
        bytes: 4,
        pack: "pack2x16unorm(bitcast<vec4<f32>>(v).xy)",
        unpack: "vec4<u32>(bitcast<vec2<u32>>(fma(vec2<f32>(f32(extractBits(b, 0u, 16u)), \
            f32(extractBits(b, 16u, 16u))), vec2<f32>(0.0000152587890625), \
            vec2<f32>(f32(extractBits(b, 0u, 16u)), f32(extractBits(b, 16u, 16u))) * \
            2.3283419636754843e-10)), 0u, 0x3f800000u)",
    },
    Texel {
        format: "rg16snorm",
        bytes: 4,
        pack: "pack2x16snorm(select(vec4<f32>(0.0), bitcast<vec4<f32>>(v), bitcast<vec4<f32>>(v) \
            == bitcast<vec4<f32>>(v)).xy)",
        unpack: "vec4<u32>(bitcast<vec2<u32>>(max(fma(vec2<f32>(f32(extractBits(bitcast<i32>(b), \
            0u, 16u)), f32(extractBits(bitcast<i32>(b), 16u, 16u))), \
            vec2<f32>(0.000030517578125), vec2<f32>(f32(extractBits(bitcast<i32>(b), 0u, \
            16u)), f32(extractBits(bitcast<i32>(b), 16u, 16u))) * 9.31350996324909e-10), \
            vec2<f32>(-1.0, -1.0))), 0u, 0x3f800000u)",
    },
    Texel {
        format: "rg16uint",
        bytes: 4,
        pack: "(min(v.x, 65535u) << 0u) | (min(v.y, 65535u) << 16u)",
        unpack: "vec4<u32>((b >> 0u) & 65535u, (b >> 16u) & 65535u, 0u, 1u)",
    },
    Texel {
        format: "rg16sint",
        bytes: 4,
        pack: "((bitcast<u32>(clamp(bitcast<vec4<i32>>(v).x, -32768, 32767)) & 65535u) << 0u) | \
            ((bitcast<u32>(clamp(bitcast<vec4<i32>>(v).y, -32768, 32767)) & 65535u) << 16u)",
        unpack: "bitcast<vec4<u32>>(vec4<i32>(extractBits(bitcast<i32>(b), 0u, 16u), \
            extractBits(bitcast<i32>(b), 16u, 16u), 0, 1))",
    },
    Texel {
        format: "r16float",
        bytes: 2,
        pack: "(pack2x16float(vec2<f32>(bitcast<vec4<f32>>(v).x, 0.0)) & 0xffffu)",
        unpack: "vec4<u32>(bitcast<u32>(unpack2x16float(b).x), 0u, 0u, 0x3f800000u)",
    },
    Texel {
        format: "r16unorm",
        bytes: 2,
        pack: "(pack2x16unorm(vec2<f32>(bitcast<vec4<f32>>(v).x, 0.0)) & 0xffffu)",
        unpack: "vec4<u32>(bitcast<u32>(fma(f32(extractBits(b, 0u, 16u)), 0.0000152587890625, \
            f32(extractBits(b, 0u, 16u)) * 2.3283419636754843e-10)), 0u, 0u, 0x3f800000u)",
    },
    Texel {
        format: "r16snorm",
        bytes: 2,
        pack: "(pack2x16snorm(vec2<f32>(select(vec4<f32>(0.0), bitcast<vec4<f32>>(v), \
            bitcast<vec4<f32>>(v) == bitcast<vec4<f32>>(v)).x, 0.0)) & 0xffffu)",
        unpack: "vec4<u32>(bitcast<u32>(max(fma(f32(extractBits(bitcast<i32>(b), 0u, 16u)), \
            0.000030517578125, f32(extractBits(bitcast<i32>(b), 0u, 16u)) * \
            9.31350996324909e-10), -1.0)), 0u, 0u, 0x3f800000u)",
    },
    Texel {
        format: "r16uint",
        bytes: 2,
        pack: "(min(v.x, 65535u) << 0u)",
        unpack: "vec4<u32>((b >> 0u) & 65535u, 0u, 0u, 1u)",
    },
    Texel {
        format: "r16sint",
        bytes: 2,
        pack: "((bitcast<u32>(clamp(bitcast<vec4<i32>>(v).x, -32768, 32767)) & 65535u) << 0u)",
        unpack: "bitcast<vec4<u32>>(vec4<i32>(extractBits(bitcast<i32>(b), 0u, 16u), 0, 0, 1))",
    },
    Texel {
        format: "rg8unorm",
        bytes: 2,
        pack: "(pack4x8unorm(vec4<f32>(bitcast<vec4<f32>>(v).xy, 0.0, 0.0)) & 0xffffu)",
        unpack: "vec4<u32>(bitcast<vec2<u32>>(fma(vec2<f32>(f32(extractBits(b, 0u, 8u)), \
            f32(extractBits(b, 8u, 8u))), vec2<f32>(0.0039215087890625), \
            vec2<f32>(f32(extractBits(b, 0u, 8u)), f32(extractBits(b, 8u, 8u))) * \
            5.983839201917363e-8)), 0u, 0x3f800000u)",
    },
    Texel {
        format: "rg8snorm",
        bytes: 2,
        pack: "(pack4x8snorm(vec4<f32>(select(vec4<f32>(0.0), bitcast<vec4<f32>>(v), \
            bitcast<vec4<f32>>(v) == bitcast<vec4<f32>>(v)).xy, 0.0, 0.0)) & 0xffffu)",
        unpack: "vec4<u32>(bitcast<vec2<u32>>(max(fma(vec2<f32>(f32(extractBits(bitcast<i32>(b), \
            0u, 8u)), f32(extractBits(bitcast<i32>(b), 8u, 8u))), \
            vec2<f32>(0.007874011993408203), vec2<f32>(f32(extractBits(bitcast<i32>(b), 0u, \
            8u)), f32(extractBits(bitcast<i32>(b), 8u, 8u))) * 3.75462327895093e-9), \
            vec2<f32>(-1.0, -1.0))), 0u, 0x3f800000u)",
    },
    Texel {
        format: "rg8uint",
        bytes: 2,
        pack: "(min(v.x, 255u) << 0u) | (min(v.y, 255u) << 8u)",
        unpack: "vec4<u32>((b >> 0u) & 255u, (b >> 8u) & 255u, 0u, 1u)",
    },
    Texel {
        format: "rg8sint",
        bytes: 2,
        pack: "((bitcast<u32>(clamp(bitcast<vec4<i32>>(v).x, -128, 127)) & 255u) << 0u) | \
            ((bitcast<u32>(clamp(bitcast<vec4<i32>>(v).y, -128, 127)) & 255u) << 8u)",
        unpack: "bitcast<vec4<u32>>(vec4<i32>(extractBits(bitcast<i32>(b), 0u, 8u), \
            extractBits(bitcast<i32>(b), 8u, 8u), 0, 1))",
    },
    Texel {
        format: "r8unorm",
        bytes: 1,
        pack: "(pack4x8unorm(vec4<f32>(bitcast<vec4<f32>>(v).x, 0.0, 0.0, 0.0)) & 0xffu)",
        unpack: "vec4<u32>(bitcast<u32>(fma(f32(extractBits(b, 0u, 8u)), 0.0039215087890625, \
            f32(extractBits(b, 0u, 8u)) * 5.983839201917363e-8)), 0u, 0u, 0x3f800000u)",
    },
    Texel {
        format: "r8snorm",
        bytes: 1,
        pack: "(pack4x8snorm(vec4<f32>(select(vec4<f32>(0.0), bitcast<vec4<f32>>(v), \
            bitcast<vec4<f32>>(v) == bitcast<vec4<f32>>(v)).x, 0.0, 0.0, 0.0)) & 0xffu)",
        unpack: "vec4<u32>(bitcast<u32>(max(fma(f32(extractBits(bitcast<i32>(b), 0u, 8u)), \
            0.007874011993408203, f32(extractBits(bitcast<i32>(b), 0u, 8u)) * \
            3.75462327895093e-9), -1.0)), 0u, 0u, 0x3f800000u)",
    },
    Texel {
        format: "r8uint",
        bytes: 1,
        pack: "(min(v.x, 255u) << 0u)",
        unpack: "vec4<u32>((b >> 0u) & 255u, 0u, 0u, 1u)",
    },
    Texel {
        format: "r8sint",
        bytes: 1,
        pack: "((bitcast<u32>(clamp(bitcast<vec4<i32>>(v).x, -128, 127)) & 255u) << 0u)",
        unpack: "bitcast<vec4<u32>>(vec4<i32>(extractBits(bitcast<i32>(b), 0u, 8u), 0, 0, 1))",
    },
];
