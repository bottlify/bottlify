/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The fixed-function tessellator as passes, whatever language the shaders round it were written in:
//! how many points and indices each patch makes, the running sums of those, then the points and the
//! indices, each patch's at its place. The texts are WGSL files beside this one.
use alloc::string::String;

/// A patch for it: a domain (isoline, triangle, quad), a partitioning (integer, powers of two,
/// fractional odd, fractional even) and an output (points, lines, triangles either way round) as
/// Direct3D numbers them, a word to spare, then the factors, six at the most of eight.
pub const PATCH_BYTES: u32 = 48;
/// A patch's points and its indices, either counted or the first of its own.
pub const COUNTS_BYTES: u32 = 8;
/// The words the sums leave: a draw's four, and the points and indices all the patches asked for.
pub const DRAWN: u32 = 8;
/// Where in them what was asked for is, in bytes.
pub const ASKED_AT: u32 = 16;

/// The counts where the second of `params` is 0, else what was counted. Bound in the order: the
/// patches, the counts, the offsets, the points, the indices. `params`, a uniform of `Params`, is
/// declared by the caller.
pub fn divide(group: u32, params: &str) -> String {
    bound(include_str!("tessellator.wgsl"), group,
        "@group(0) @binding(5) var<uniform> params: Params;", params)
}

/// The sums between the two: the counts, the offsets, the patches, the draw. A patch past the room
/// there is makes nothing. Of `params`: the patches, a word to spare, the room in points and in
/// indices.
pub fn sums(group: u32, params: &str) -> String {
    bound(include_str!("tessellatorSums.wgsl"), group,
        "@group(0) @binding(4) var<uniform> params: vec4u;", params)
}

fn bound(text: &str, group: u32, own: &str, params: &str) -> String {
    let named = ["@group(0)", "@group(1)", "@group(2)", "@group(3)"][group as usize];
    text.replacen(own, "@@", 1).replace("@group(0)", named).replacen("@@", params, 1)
}

/// The most points and indices a patch makes, at the largest factors.
pub fn most(domain: u32, partitioning: u32, output: u32) -> (u32, u32) {
    MOST[domain as usize][partitioning as usize][output.min(2) as usize]
}

const MOST: [[[(u32, u32); 3]; 4]; 3] = [
    [[(4160, 4160), (4160, 8192), (4160, 8192)], [(4160, 4160), (4160, 8192), (4160, 8192)],
        [(4096, 4096), (4096, 8064), (4096, 8064)], [(4160, 4160), (4160, 8192), (4160, 8192)]],
    [[(3169, 3169), (3169, 6336), (3169, 18432)], [(3169, 3169), (3169, 6336), (3169, 18432)],
        [(3072, 3072), (3072, 6142), (3072, 17859)], [(3169, 3169), (3169, 6336), (3169, 18432)]],
    [[(4225, 4225), (4225, 8448), (4225, 24576)], [(4225, 4225), (4225, 8448), (4225, 24576)],
        [(4096, 4096), (4096, 8190), (4096, 23814)], [(4225, 4225), (4225, 8448), (4225, 24576)]],
];
