/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

struct Scale {
    transform: vec4f,
}
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var filtering: sampler;
@group(0) @binding(2) var<uniform> rect: Scale;

@vertex fn blitVertex(@builtin(vertex_index) n: u32) -> @builtin(position) vec4f {
    let v = array(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
    return vec4f(v[n], 0.0, 1.0);
}
@fragment fn blitPixel(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    return textureSample(source, filtering, pos.xy * rect.transform.xy + rect.transform.zw);
}

// A single layer and level are bound as the source for each reduction.
// Interpolated normalized coordinates also cover non-power-of-two extents.
struct MipCorner {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
}
@vertex fn mipVertex(@builtin(vertex_index) n: u32) -> MipCorner {
    let p = array(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0))[n];
    return MipCorner(vec4f(p, 0.0, 1.0), p * vec2f(0.5, -0.5) + 0.5);
}
@fragment fn mipPixel(input: MipCorner) -> @location(0) vec4f {
    return textureSampleLevel(source, filtering, input.uv, 0.0);
}
