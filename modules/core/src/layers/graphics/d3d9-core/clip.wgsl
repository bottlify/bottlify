/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// Shared by the fixed and translated stages when user clipping is active.
// D3D9 planes are homogeneous. Disabled planes contain zeros and retain
// every finite vertex. Both distance vectors always interpolate smoothly.
fn clipFirst(p: vec4f, planes: array<vec4f, 6>) -> vec4f {
    return vec4f(dot(planes[0], p), dot(planes[1], p),
        dot(planes[2], p), dot(planes[3], p));
}

fn clipLast(p: vec4f, planes: array<vec4f, 6>) -> vec2f {
    return vec2f(dot(planes[4], p), dot(planes[5], p));
}

fn clipFragment(first: vec4f, last: vec2f) {
    if (any(first < vec4f(0.0)) || any(last < vec2f(0.0))) {
        discard;
    }
}
