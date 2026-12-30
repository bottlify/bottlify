/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// The D3D9 blend unit consumes the encoded RGB. Keep alpha linear.
fn encodeOutput(inputColor: vec4f, mode: u32) -> vec4f {
    var color = inputColor;
    if ((mode & 2u) != 0u) { color = color.rrra; }
    if ((mode & 1u) == 0u) { return color; }
    let c = saturate(color.rgb);
    return vec4f(select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055,
        12.92 * c, c <= vec3f(0.0031308)), color.a);
}
