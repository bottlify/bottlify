/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The functions a shader's WGSL calls for what WGSL has none of. `@` is the stage's letter and
//! `$` a type.

use super::prelude::*;

/// `inverse()` of a matrix of `n`: the adjugate over the determinant.
pub fn inverse(p: &str, n: u8) -> String {
    [INVERSE_2, INVERSE_3, INVERSE_4][n as usize - 2].replace('@', p)
}

/// The high word of an unsigned product, WGSL having no integer of 64 bits: of 16-bit halves,
/// their carries gathered.
pub fn multiply_high(p: &str, ty: &str) -> String {
    MULTIPLY_HIGH.replace('@', p).replace('$', ty)
}

/// A double's words as the float that carries it, and back: rounded to nearest where the double
/// has more than a float holds, past its range infinity, below it zero.
pub fn double_bits(p: &str) -> String {
    DOUBLE_BITS.replace('@', p)
}

const INVERSE_2: &str = "fn @inverse2(m: mat2x2f) -> mat2x2f {
    return mat2x2f(m[1][1], -m[0][1], -m[1][0], m[0][0]) * (1.0f / determinant(m));
}";

const INVERSE_3: &str = "fn @inverse3(m: mat3x3f) -> mat3x3f {
    return transpose(mat3x3f(cross(m[1], m[2]), cross(m[2], m[0]), cross(m[0], m[1])))
        * (1.0f / determinant(m));
}";

const INVERSE_4: &str = "fn @inverse4(m: mat4x4f) -> mat4x4f {
    let a00 = m[0][0];
    let a01 = m[0][1];
    let a02 = m[0][2];
    let a03 = m[0][3];
    let a10 = m[1][0];
    let a11 = m[1][1];
    let a12 = m[1][2];
    let a13 = m[1][3];
    let a20 = m[2][0];
    let a21 = m[2][1];
    let a22 = m[2][2];
    let a23 = m[2][3];
    let a30 = m[3][0];
    let a31 = m[3][1];
    let a32 = m[3][2];
    let a33 = m[3][3];
    let b00 = a00 * a11 - a01 * a10;
    let b01 = a00 * a12 - a02 * a10;
    let b02 = a00 * a13 - a03 * a10;
    let b03 = a01 * a12 - a02 * a11;
    let b04 = a01 * a13 - a03 * a11;
    let b05 = a02 * a13 - a03 * a12;
    let b06 = a20 * a31 - a21 * a30;
    let b07 = a20 * a32 - a22 * a30;
    let b08 = a20 * a33 - a23 * a30;
    let b09 = a21 * a32 - a22 * a31;
    let b10 = a21 * a33 - a23 * a31;
    let b11 = a22 * a33 - a23 * a32;
    let d = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
    return mat4x4f(
        a11 * b11 - a12 * b10 + a13 * b09, a02 * b10 - a01 * b11 - a03 * b09,
        a31 * b05 - a32 * b04 + a33 * b03, a22 * b04 - a21 * b05 - a23 * b03,
        a12 * b08 - a10 * b11 - a13 * b07, a00 * b11 - a02 * b08 + a03 * b07,
        a32 * b02 - a30 * b05 - a33 * b01, a20 * b05 - a22 * b02 + a23 * b01,
        a10 * b10 - a11 * b08 + a13 * b06, a01 * b08 - a00 * b10 - a03 * b06,
        a30 * b04 - a31 * b02 + a33 * b00, a21 * b02 - a20 * b04 - a23 * b00,
        a11 * b07 - a10 * b09 - a12 * b06, a00 * b09 - a01 * b07 + a02 * b06,
        a31 * b01 - a30 * b03 - a32 * b00, a20 * b03 - a21 * b01 + a22 * b00) * (1.0f / d);
}";

const MULTIPLY_HIGH: &str = "fn @mulHigh_$(a: $, b: $) -> $ {
    let m = $(0xffffu);
    let s = $(16u);
    let al = a & m; let ah = a >> s; let bl = b & m; let bh = b >> s;
    let low = al * bl; let cross1 = al * bh; let cross2 = ah * bl;
    let middle = (low >> s) + (cross1 & m) + (cross2 & m);
    return ah * bh + (cross1 >> s) + (cross2 >> s) + (middle >> s);
}";

const DOUBLE_BITS: &str = "fn @doubleToFloat(lo: u32, hi: u32) -> f32 {
    let sign = hi & 0x80000000u;
    let exponent = i32((hi >> 20u) & 0x7ffu);
    if (exponent == 0x7ff) {
        let nan = (hi & 0xfffffu) != 0u || lo != 0u;
        return bitcast<f32>(sign | select(0x7f800000u, 0x7fc00000u, nan));
    }
    let e = exponent - 1023 + 127;
    if (exponent == 0 || e < -23) {
        return bitcast<f32>(sign);
    }
    if (e >= 255) {
        return bitcast<f32>(sign | 0x7f800000u);
    }
    // 52 fraction bits to 23, the 29 dropped rounding to nearest, ties to even.
    var fraction = ((hi & 0xfffffu) << 3u) | (lo >> 29u);
    let dropped = lo & 0x1fffffffu;
    if (e <= 0) {
        // Below an f32's normal range: its subnormal, the implicit bit shown.
        let value = ldexp(1.0f + f32(fraction) / 8388608.0f, exponent - 1023);
        return bitcast<f32>(sign | bitcast<u32>(value));
    }
    var bits = (u32(e) << 23u) | fraction;
    if (dropped > 0x10000000u || (dropped == 0x10000000u && (bits & 1u) == 1u)) {
        bits = bits + 1u;
    }
    return bitcast<f32>(sign | bits);
}

fn @floatToDouble(v: f32) -> vec2u {
    let bits = bitcast<u32>(v);
    let sign = bits & 0x80000000u;
    let exponent = (bits >> 23u) & 0xffu;
    var fraction = bits & 0x7fffffu;
    if (exponent == 0xffu) {
        return vec2u(fraction << 29u, sign | 0x7ff00000u | (fraction >> 3u));
    }
    if (exponent == 0u) {
        if (fraction == 0u) {
            return vec2u(0u, sign);
        }
        // A subnormal f32 is a normal double: its leading bit made implicit.
        let lead = firstLeadingBit(fraction);
        let shift = 23u - lead;
        fraction = (fraction << shift) & 0x7fffffu;
        let e = u32(1023 - 126) - shift;
        return vec2u(fraction << 29u, sign | (e << 20u) | (fraction >> 3u));
    }
    let e = exponent - 127u + 1023u;
    return vec2u(fraction << 29u, sign | (e << 20u) | (fraction >> 3u));
}";
