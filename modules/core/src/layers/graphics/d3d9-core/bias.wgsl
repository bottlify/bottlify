/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// Bias in D3D9 window depth units, independent of the WebGPU depth format.
// Evaluate derivatives at fragment entry, before any alpha test or discard.
override biasUnits: f32;
override biasSlope: f32;
fn biasedDepth(z: f32) -> f32 {
    let gradient = max(abs(dpdx(z)), abs(dpdy(z)));
    return saturate(z + (biasUnits + biasSlope * gradient));
}
