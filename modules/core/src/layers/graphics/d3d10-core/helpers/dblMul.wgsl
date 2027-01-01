fn dblMul(a: vec2<u32>, b: vec2<u32>) -> vec2<u32> {
    let sign: u32 = (a.y ^ b.y) & 0x80000000u;
    if (dblNan(a) || dblNan(b)) {
        return vec2<u32>(0u, 0x7ff80000u);
    }
    if (dblInf(a) || dblInf(b)) {
        if (dblZero(a) || dblZero(b)) {
            return vec2<u32>(0u, 0x7ff80000u);
        }
        return vec2<u32>(0u, sign | 0x7ff00000u);
    }
    if (dblZero(a) || dblZero(b)) {
        return vec2<u32>(0u, sign);
    }
    let x: vec4<u32> = dblUnpack(a);
    let y: vec4<u32> = dblUnpack(b);
    let p: vec4<u32> = u64Wide(x.xy, y.xy);
    var e: i32 = bitcast<i32>(x.z) + bitcast<i32>(y.z) - 1022i;
    var top: vec2<u32> = p.zw;
    var sticky: bool = !u64Zero(p.xy);
    if ((p.w & 0x80000000u) == 0u) {
        top = vec2<u32>((p.z << 1u) | (p.y >> 31u), (p.w << 1u) | (p.z >> 31u));
        sticky = (p.y & 0x7fffffffu) != 0u || p.x != 0u;
        e = e - 1i;
    }
    return dblRound(sign, e, vec2<u32>(top.x | select(0u, 1u, sticky), top.y));
}
