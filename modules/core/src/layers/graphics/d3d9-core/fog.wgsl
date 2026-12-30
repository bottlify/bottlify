// Between the vertex stage and a pre-SM3 fragment, x carries the
// vertex factor and y carries clip z * w. Interpolation followed by
// multiplication by the pixel's reciprocal w recovers unbiased z.
fn legacyFog(color: vec4f, amount: vec4f, reciprocalW: f32, curve: vec4f, tint: vec4f) -> vec4f {
    let mode = u32(curve.w);
    var factor = amount.x;
    if ((mode & 3u) != 0u) {
        let d = select(1.0 / reciprocalW, amount.y * reciprocalW, (mode & 4u) != 0u);
        let scaled = d * curve.z;
        switch (mode & 3u) {
            case 1u: { factor = exp(-scaled); }
            case 2u: { factor = exp(-scaled * scaled); }
            default: {
                if (curve.x == curve.y) {
                    factor = select(1.0, 0.0, d >= curve.y);
                } else {
                    factor = (curve.y - d) / (curve.y - curve.x);
                }
            }
        }
    }
    return vec4f(mix(tint.rgb, color.rgb, saturate(factor)), color.a);
}
