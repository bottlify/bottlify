fn storeElement(format: u32, v: vec4<u32>) -> vec4<u32> {
    switch (format) {
        case 2u, 3u, 4u: { return v; }
        case 6u, 7u, 8u: { let w = v; return vec4<u32>(w.x, w.y, w.z, 3u); }
        case 16u, 17u, 18u: { let w = v; return vec4<u32>(w.x, w.y, w.z, 2u); }
        case 41u, 42u, 43u: { let w = v; return vec4<u32>(w.x, w.y, w.z, 1u); }
        case 28u: { let w = vec4<u32>(pack4x8unorm(bitcast<vec4<f32>>(v)), 0u, 0u, 0u); return vec4<u32>(w.x, w.y, w.z, 1u); }
        case 31u: { let w = vec4<u32>(pack4x8snorm(select(vec4<f32>(0.0), bitcast<vec4<f32>>(v), bitcast<vec4<f32>>(v) == bitcast<vec4<f32>>(v))), 0u, 0u, 0u); return vec4<u32>(w.x, w.y, w.z, 1u); }
        case 30u: { let w = vec4<u32>(dot(min(v, vec4<u32>(255u)), vec4<u32>(1u, 256u, 65536u, 16777216u)), 0u, 0u, 0u); return vec4<u32>(w.x, w.y, w.z, 1u); }
        case 32u: { let w = vec4<u32>(dot((bitcast<vec4<u32>>(clamp(bitcast<vec4<i32>>(v), vec4<i32>(-128), vec4<i32>(127))) & vec4<u32>(255u)), vec4<u32>(1u, 256u, 65536u, 16777216u)), 0u, 0u, 0u); return vec4<u32>(w.x, w.y, w.z, 1u); }
        case 10u: { let w = vec4<u32>(pack2x16float(bitcast<vec4<f32>>(v).xy), pack2x16float(bitcast<vec4<f32>>(v).zw), 0u, 0u); return vec4<u32>(w.x, w.y, w.z, 2u); }
        case 11u: { let w = vec4<u32>(pack2x16unorm(bitcast<vec4<f32>>(v).xy), pack2x16unorm(bitcast<vec4<f32>>(v).zw), 0u, 0u); return vec4<u32>(w.x, w.y, w.z, 2u); }
        case 13u: { let w = vec4<u32>(pack2x16snorm(select(vec4<f32>(0.0), bitcast<vec4<f32>>(v), bitcast<vec4<f32>>(v) == bitcast<vec4<f32>>(v)).xy), pack2x16snorm(select(vec4<f32>(0.0), bitcast<vec4<f32>>(v), bitcast<vec4<f32>>(v) == bitcast<vec4<f32>>(v)).zw), 0u, 0u); return vec4<u32>(w.x, w.y, w.z, 2u); }
        case 12u: { let w = vec4<u32>(min(v, vec4<u32>(65535u)).xz | (min(v, vec4<u32>(65535u)).yw << vec2<u32>(16u)), 0u, 0u); return vec4<u32>(w.x, w.y, w.z, 2u); }
        case 14u: { let w = vec4<u32>((bitcast<vec4<u32>>(clamp(bitcast<vec4<i32>>(v), vec4<i32>(-32768), vec4<i32>(32767))) & vec4<u32>(65535u)).xz | ((bitcast<vec4<u32>>(clamp(bitcast<vec4<i32>>(v), vec4<i32>(-32768), vec4<i32>(32767))) & vec4<u32>(65535u)).yw << vec2<u32>(16u)), 0u, 0u); return vec4<u32>(w.x, w.y, w.z, 2u); }
        case 34u: { let w = vec4<u32>(pack2x16float(bitcast<vec4<f32>>(v).xy), 0u, 0u, 0u); return vec4<u32>(w.x, w.y, w.z, 1u); }
        case 36u: { let w = vec4<u32>(min(v, vec4<u32>(65535u)).xz | (min(v, vec4<u32>(65535u)).yw << vec2<u32>(16u)), 0u, 0u); return vec4<u32>(w.x, w.y, w.z, 1u); }
        case 38u: { let w = vec4<u32>((bitcast<vec4<u32>>(clamp(bitcast<vec4<i32>>(v), vec4<i32>(-32768), vec4<i32>(32767))) & vec4<u32>(65535u)).xz | ((bitcast<vec4<u32>>(clamp(bitcast<vec4<i32>>(v), vec4<i32>(-32768), vec4<i32>(32767))) & vec4<u32>(65535u)).yw << vec2<u32>(16u)), 0u, 0u); return vec4<u32>(w.x, w.y, w.z, 1u); }
        default: { return vec4<u32>(0u); }
    }
}
fn storeElementCount(format: u32) -> u32 {
    switch (format) {
        case 2u, 3u, 4u: { return 4u; }
        default: { return storeElement(format, vec4<u32>(0u)).w; }
    }
}
