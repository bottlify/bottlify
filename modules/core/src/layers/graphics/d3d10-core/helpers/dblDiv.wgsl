fn dblDiv(a: vec2<u32>, b: vec2<u32>) -> vec2<u32> {
    let sign: u32 = (a.y ^ b.y) & 0x80000000u;
    if (dblNan(a) || dblNan(b) || (dblInf(a) && dblInf(b)) || (dblZero(a) && dblZero(b))) {
        return vec2<u32>(0u, 0x7ff80000u);
    }
    if (dblInf(a) || dblZero(b)) {
        return vec2<u32>(0u, sign | 0x7ff00000u);
    }
    if (dblInf(b) || dblZero(a)) {
        return vec2<u32>(0u, sign);
    }
    let x: vec4<u32> = dblUnpack(a);
    let y: vec4<u32> = dblUnpack(b);
    var n: vec2<u32> = u64Shr(x.xy, 2u);
    let d: vec2<u32> = u64Shr(y.xy, 2u);
    var e: i32 = bitcast<i32>(x.z) - bitcast<i32>(y.z) + 1023i;
    if (u64Less(n, d)) {
        n = u64Shl(n, 1u);
        e = e - 1i;
    }
    var q: vec2<u32> = vec2<u32>(0u, 0u);
    for (var i: u32 = 0u; i < 64u; i = i + 1u) {
        q = u64Shl(q, 1u);
        if (!u64Less(n, d)) {
            n = u64Sub(n, d);
            q = vec2<u32>(q.x | 1u, q.y);
        }
        n = u64Shl(n, 1u);
    }
    return dblRound(sign, e, vec2<u32>(q.x | select(0u, 1u, !u64Zero(n)), q.y));
}
