/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// A vertex in the world, of up to four matrices by weights: the last one's share is what the others
// leave of one (D3DRS_VERTEXBLEND). `bones`: which of the matrices, the first ones in their order
// where the vertex does not say.
struct Blended {
    position: vec4f,
    normal: vec3f,
}

fn blendVertex(at: vec3f, facing: vec3f, weights: vec3f, bones: vec4u) -> Blended {
    let given = select(weights, weights.zyx, g.blend.y != 0u);
    // Direct3D 7 and its elders light by the matrix itself.
    let plain = (g.flags & 8u) != 0u;
    var sum = Blended(vec4f(0.0), vec3f(0.0));
    var left = 1.0;
    for (var i = 0u; i < g.blend.x; i++) {
        var share = left;
        if (i + 1u < g.blend.x) { share = given[i]; }
        left -= share;
        let m = g.worlds[min(bones[i], g.blend.z)];
        sum.position += share * (m * vec4f(at, 1.0));
        sum.normal += share * select(transformNormal(m, facing), (m * vec4f(facing, 0.0)).xyz, plain);
    }
    return sum;
}
