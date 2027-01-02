/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// A vertex in the world, of up to four matrices by weights: the last one's share is what the others
// leave of one, and a matrix the draw has not is zero and its weight with it (D3DRS_VERTEXBLEND).
fn sharesOf(weights: vec3f, count: u32) -> vec4f {
    let given = select(vec3f(0.0), weights, vec3u(1, 2, 3) < vec3u(count));
    let last = 1.0 - given.x - given.y - given.z;
    return select(vec4f(given, 0.0), vec4f(last), vec4u(1, 2, 3, 4) == vec4u(count));
}

fn blendPosition(worlds: array<mat4x4f, 4>, shares: vec4f, v: vec4f) -> vec4f {
    let p = vec4f(v.xyz, 1.0);
    return worlds[0] * p * shares.x + worlds[1] * p * shares.y
        + worlds[2] * p * shares.z + worlds[3] * p * shares.w;
}

// `plain`: by the matrix itself, as the early versions of Direct3D light.
fn blendNormal(worlds: array<mat4x4f, 4>, shares: vec4f, v: vec3f, plain: bool) -> vec3f {
    var sum = vec3f(0.0);
    for (var i = 0; i < 4; i++) {
        if (shares[i] != 0.0) {
            let m = worlds[i];
            sum += shares[i] * select(transformNormal(m, v), (m * vec4f(v, 0.0)).xyz, plain);
        }
    }
    return sum;
}
