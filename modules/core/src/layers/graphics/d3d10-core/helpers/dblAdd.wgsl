fn dblAdd(a: vec2<u32>, b: vec2<u32>) -> vec2<u32> {
    if (dblNan(a) || dblNan(b)) {
        return vec2<u32>(0u, 0x7ff80000u);
    }
    if (dblInf(a)) {
        if (dblInf(b) && (a.y ^ b.y) >= 0x80000000u) {
            return vec2<u32>(0u, 0x7ff80000u);
        }
        return a;
    }
    if (dblInf(b)) {
        return b;
    }
    if (dblZero(a)) {
        if (dblZero(b)) {
            return vec2<u32>(0u, a.y & b.y);
        }
        return b;
    }
    if (dblZero(b)) {
        return a;
    }
    var x: vec4<u32> = dblUnpack(a);
    var y: vec4<u32> = dblUnpack(b);
    if (bitcast<i32>(y.z) > bitcast<i32>(x.z)
        || (y.z == x.z && u64Less(x.xy, y.xy))) {
        let t: vec4<u32> = x;
        x = y;
        y = t;
    }
    var e: i32 = bitcast<i32>(x.z);
    let small: vec2<u32> = u64ShrJam(y.xy, u32(e - bitcast<i32>(y.z)));
    var m: vec2<u32> = vec2<u32>(0u, 0u);
    if (x.w == y.w) {
        m = u64Add(x.xy, small);
        if (u64Less(m, x.xy)) {
            m = u64ShrJam(m, 1u);
            m = vec2<u32>(m.x, m.y | 0x80000000u);
            e = e + 1i;
        }
    } else {
        m = u64Sub(x.xy, small);
        if (u64Zero(m)) {
            return vec2<u32>(0u, 0u);
        }
        let lead: u32 = u64Clz(m);
        m = u64Shl(m, lead);
        e = e - i32(lead);
    }
    return dblRound(x.w, e, m);
}
