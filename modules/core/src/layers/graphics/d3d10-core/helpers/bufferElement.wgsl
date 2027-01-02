fn bufferElement(format: u32, w: vec4<u32>, s: u32) -> vec4<u32> {
    switch (format) {
        case 2u, 3u, 4u: { return w; }
        case 6u: { return vec4<u32>(w.xyz, 0x3f800000u); }
        case 7u, 8u: { return vec4<u32>(w.xyz, 1u); }
        case 16u: { return vec4<u32>(w.xy, 0u, 0x3f800000u); }
        case 17u, 18u: { return vec4<u32>(w.xy, 0u, 1u); }
        case 41u: { return vec4<u32>(w.x, 0u, 0u, 0x3f800000u); }
        case 42u, 43u: { return vec4<u32>(w.x, 0u, 0u, 1u); }
        case 10u: { return bitcast<vec4<u32>>(vec4<f32>(unpack2x16float(w.x), unpack2x16float(w.y))); }
        case 11u: { return bitcast<vec4<u32>>(vec4<f32>(fma(vec2<f32>(f32(extractBits(w.x, 0u, 16u)), f32(extractBits(w.x, 16u, 16u))), vec2<f32>(0.0000152587890625), vec2<f32>(f32(extractBits(w.x, 0u, 16u)), f32(extractBits(w.x, 16u, 16u))) * 2.3283419636754843e-10), fma(vec2<f32>(f32(extractBits(w.y, 0u, 16u)), f32(extractBits(w.y, 16u, 16u))), vec2<f32>(0.0000152587890625), vec2<f32>(f32(extractBits(w.y, 0u, 16u)), f32(extractBits(w.y, 16u, 16u))) * 2.3283419636754843e-10))); }
        case 13u: { return bitcast<vec4<u32>>(vec4<f32>(max(fma(vec2<f32>(f32(extractBits(bitcast<i32>(w.x), 0u, 16u)), f32(extractBits(bitcast<i32>(w.x), 16u, 16u))), vec2<f32>(0.000030517578125), vec2<f32>(f32(extractBits(bitcast<i32>(w.x), 0u, 16u)), f32(extractBits(bitcast<i32>(w.x), 16u, 16u))) * 9.31350996324909e-10), vec2<f32>(-1.0, -1.0)), max(fma(vec2<f32>(f32(extractBits(bitcast<i32>(w.y), 0u, 16u)), f32(extractBits(bitcast<i32>(w.y), 16u, 16u))), vec2<f32>(0.000030517578125), vec2<f32>(f32(extractBits(bitcast<i32>(w.y), 0u, 16u)), f32(extractBits(bitcast<i32>(w.y), 16u, 16u))) * 9.31350996324909e-10), vec2<f32>(-1.0, -1.0)))); }
        case 12u: { return vec4<u32>(w.x & 0xffffu, w.x >> 16u, w.y & 0xffffu, w.y >> 16u); }
        case 14u: { return vec4<u32>(bitcast<u32>(bitcast<i32>(w.x << 16u) >> 16u), bitcast<u32>(bitcast<i32>(w.x) >> 16u), bitcast<u32>(bitcast<i32>(w.y << 16u) >> 16u), bitcast<u32>(bitcast<i32>(w.y) >> 16u)); }
        case 34u: { return bitcast<vec4<u32>>(vec4<f32>(unpack2x16float(w.x), 0.0, 1.0)); }
        case 35u: { return bitcast<vec4<u32>>(vec4<f32>(fma(vec2<f32>(f32(extractBits(w.x, 0u, 16u)), f32(extractBits(w.x, 16u, 16u))), vec2<f32>(0.0000152587890625), vec2<f32>(f32(extractBits(w.x, 0u, 16u)), f32(extractBits(w.x, 16u, 16u))) * 2.3283419636754843e-10), 0.0, 1.0)); }
        case 37u: { return bitcast<vec4<u32>>(vec4<f32>(max(fma(vec2<f32>(f32(extractBits(bitcast<i32>(w.x), 0u, 16u)), f32(extractBits(bitcast<i32>(w.x), 16u, 16u))), vec2<f32>(0.000030517578125), vec2<f32>(f32(extractBits(bitcast<i32>(w.x), 0u, 16u)), f32(extractBits(bitcast<i32>(w.x), 16u, 16u))) * 9.31350996324909e-10), vec2<f32>(-1.0, -1.0)), 0.0, 1.0)); }
        case 36u: { return vec4<u32>(w.x & 0xffffu, w.x >> 16u, 0u, 1u); }
        case 38u: { return vec4<u32>(bitcast<u32>(bitcast<i32>(w.x << 16u) >> 16u), bitcast<u32>(bitcast<i32>(w.x) >> 16u), 0u, 1u); }
        case 54u: { return bitcast<vec4<u32>>(vec4<f32>(unpack2x16float(((w.x >> s) & 0xffffu)).x, 0.0, 0.0, 1.0)); }
        case 56u: { return bitcast<vec4<u32>>(vec4<f32>(fma(f32(extractBits(((w.x >> s) & 0xffffu), 0u, 16u)), 0.0000152587890625, f32(extractBits(((w.x >> s) & 0xffffu), 0u, 16u)) * 2.3283419636754843e-10), 0.0, 0.0, 1.0)); }
        case 58u: { return bitcast<vec4<u32>>(vec4<f32>(max(fma(f32(extractBits(bitcast<i32>(((w.x >> s) & 0xffffu)), 0u, 16u)), 0.000030517578125, f32(extractBits(bitcast<i32>(((w.x >> s) & 0xffffu)), 0u, 16u)) * 9.31350996324909e-10), -1.0), 0.0, 0.0, 1.0)); }
        case 57u: { return vec4<u32>(((w.x >> s) & 0xffffu), 0u, 0u, 1u); }
        case 59u: { return vec4<u32>(bitcast<u32>(bitcast<i32>(((w.x >> s) & 0xffffu) << 16u) >> 16u), 0u, 0u, 1u); }
        case 28u: { return bitcast<vec4<u32>>(fma(vec4<f32>(f32(extractBits(w.x, 0u, 8u)), f32(extractBits(w.x, 8u, 8u)), f32(extractBits(w.x, 16u, 8u)), f32(extractBits(w.x, 24u, 8u))), vec4<f32>(0.0039215087890625), vec4<f32>(f32(extractBits(w.x, 0u, 8u)), f32(extractBits(w.x, 8u, 8u)), f32(extractBits(w.x, 16u, 8u)), f32(extractBits(w.x, 24u, 8u))) * 5.983839201917363e-8)); }
        case 87u: { return bitcast<vec4<u32>>(fma(vec4<f32>(f32(extractBits(w.x, 0u, 8u)), f32(extractBits(w.x, 8u, 8u)), f32(extractBits(w.x, 16u, 8u)), f32(extractBits(w.x, 24u, 8u))), vec4<f32>(0.0039215087890625), vec4<f32>(f32(extractBits(w.x, 0u, 8u)), f32(extractBits(w.x, 8u, 8u)), f32(extractBits(w.x, 16u, 8u)), f32(extractBits(w.x, 24u, 8u))) * 5.983839201917363e-8).zyxw); }
        case 31u: { return bitcast<vec4<u32>>(max(fma(vec4<f32>(f32(extractBits(bitcast<i32>(w.x), 0u, 8u)), f32(extractBits(bitcast<i32>(w.x), 8u, 8u)), f32(extractBits(bitcast<i32>(w.x), 16u, 8u)), f32(extractBits(bitcast<i32>(w.x), 24u, 8u))), vec4<f32>(0.007874011993408203), vec4<f32>(f32(extractBits(bitcast<i32>(w.x), 0u, 8u)), f32(extractBits(bitcast<i32>(w.x), 8u, 8u)), f32(extractBits(bitcast<i32>(w.x), 16u, 8u)), f32(extractBits(bitcast<i32>(w.x), 24u, 8u))) * 3.75462327895093e-9), vec4<f32>(-1.0, -1.0, -1.0, -1.0))); }
        case 30u: { return (vec4<u32>(w.x) >> vec4<u32>(0u, 8u, 16u, 24u)) & vec4<u32>(0xffu); }
        case 32u: { return bitcast<vec4<u32>>(bitcast<vec4<i32>>(vec4<u32>(w.x) << vec4<u32>(24u, 16u, 8u, 0u)) >> vec4<u32>(24u)); }
        case 49u: { return bitcast<vec4<u32>>(vec4<f32>(fma(vec2<f32>(f32(extractBits(((w.x >> s) & 0xffffu), 0u, 8u)), f32(extractBits(((w.x >> s) & 0xffffu), 8u, 8u))), vec2<f32>(0.0039215087890625), vec2<f32>(f32(extractBits(((w.x >> s) & 0xffffu), 0u, 8u)), f32(extractBits(((w.x >> s) & 0xffffu), 8u, 8u))) * 5.983839201917363e-8), 0.0, 1.0)); }
        case 51u: { return bitcast<vec4<u32>>(vec4<f32>(max(fma(vec2<f32>(f32(extractBits(bitcast<i32>(((w.x >> s) & 0xffffu)), 0u, 8u)), f32(extractBits(bitcast<i32>(((w.x >> s) & 0xffffu)), 8u, 8u))), vec2<f32>(0.007874011993408203), vec2<f32>(f32(extractBits(bitcast<i32>(((w.x >> s) & 0xffffu)), 0u, 8u)), f32(extractBits(bitcast<i32>(((w.x >> s) & 0xffffu)), 8u, 8u))) * 3.75462327895093e-9), vec2<f32>(-1.0, -1.0)), 0.0, 1.0)); }
        case 50u: { return vec4<u32>(((w.x >> s) & 0xffffu) & 0xffu, ((w.x >> s) & 0xffffu) >> 8u, 0u, 1u); }
        case 52u: { return vec4<u32>(bitcast<u32>(bitcast<i32>((((w.x >> s) & 0xffffu) & 0xffu) << 24u) >> 24u), bitcast<u32>(bitcast<i32>((((w.x >> s) & 0xffffu) >> 8u) << 24u) >> 24u), 0u, 1u); }
        case 61u: { return bitcast<vec4<u32>>(vec4<f32>(fma(f32(extractBits(((w.x >> s) & 0xffu), 0u, 8u)), 0.0039215087890625, f32(extractBits(((w.x >> s) & 0xffu), 0u, 8u)) * 5.983839201917363e-8), 0.0, 0.0, 1.0)); }
        case 63u: { return bitcast<vec4<u32>>(vec4<f32>(max(fma(f32(extractBits(bitcast<i32>(((w.x >> s) & 0xffu)), 0u, 8u)), 0.007874011993408203, f32(extractBits(bitcast<i32>(((w.x >> s) & 0xffu)), 0u, 8u)) * 3.75462327895093e-9), -1.0), 0.0, 0.0, 1.0)); }
        case 62u: { return vec4<u32>(((w.x >> s) & 0xffu), 0u, 0u, 1u); }
        case 64u: { return vec4<u32>(bitcast<u32>(bitcast<i32>(((w.x >> s) & 0xffu) << 24u) >> 24u), 0u, 0u, 1u); }
        case 24u: { return bitcast<vec4<u32>>(vec4<f32>(fma(vec3<f32>(f32(extractBits(w.x, 0u, 10u)), f32(extractBits(w.x, 10u, 10u)), f32(extractBits(w.x, 20u, 10u))), vec3<f32>(0.0009775161743164062), vec3<f32>(f32(extractBits(w.x, 0u, 10u)), f32(extractBits(w.x, 10u, 10u)), f32(extractBits(w.x, 20u, 10u))) * 9.322329574956711e-10), fma(f32(w.x >> 30u), 0.33333325386047363, f32(w.x >> 30u) * 7.947286206899662e-8))); }
        case 25u: { return (vec4<u32>(w.x) >> vec4<u32>(0u, 10u, 20u, 30u)) & vec4<u32>(0x3ffu, 0x3ffu, 0x3ffu, 3u); }
        case 26u: { return bitcast<vec4<u32>>(vec4<f32>(unpack2x16float(((w.x & 0x7ffu) << 4u) | ((w.x & 0x3ff800u) << 9u)), unpack2x16float((w.x >> 22u) << 5u).x, 1.0)); }
        case 67u: { return bitcast<vec4<u32>>(vec4<f32>(vec3<f32>((w.xxx >> vec3<u32>(0u, 9u, 18u)) & vec3<u32>(0x1ffu)) * bitcast<f32>(((w.x >> 27u) + 103u) << 23u), 1.0)); }
        case 65u: { return bitcast<vec4<u32>>(vec4<f32>(0.0, 0.0, 0.0, fma(f32(extractBits(((w.x >> s) & 0xffu), 0u, 8u)), 0.0039215087890625, f32(extractBits(((w.x >> s) & 0xffu), 0u, 8u)) * 5.983839201917363e-8))); }
        case 88u: { return bitcast<vec4<u32>>(vec4<f32>(fma(vec3<f32>(f32(extractBits(w.x, 0u, 8u)), f32(extractBits(w.x, 8u, 8u)), f32(extractBits(w.x, 16u, 8u))), vec3<f32>(0.0039215087890625), vec3<f32>(f32(extractBits(w.x, 0u, 8u)), f32(extractBits(w.x, 8u, 8u)), f32(extractBits(w.x, 16u, 8u))) * 5.983839201917363e-8).zyx, 1.0)); }
        default: { return vec4<u32>(0u); }
    }
}
