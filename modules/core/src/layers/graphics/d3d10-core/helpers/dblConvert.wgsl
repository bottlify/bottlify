fn dblToFloat(d: vec2<u32>) -> u32 {
    let sign: u32 = d.y & 0x80000000u;
    if (dblNan(d)) {
        return 0x7fc00000u;
    }
    if (dblInf(d)) {
        return sign | 0x7f800000u;
    }
    if (dblZero(d)) {
        return sign;
    }
    let x: vec4<u32> = dblUnpack(d);
    let e: i32 = bitcast<i32>(x.z) - 896i;
    if (e >= 255i) {
        return sign | 0x7f800000u;
    }
    var shift: u32 = 40u;
    var biased: i32 = e;
    if (e <= 0i) {
        shift = 40u + u32(min(1i - e, 64i));
        biased = 1i;
    }
    let r: vec2<u32> = u64RoundShr(x.xy, shift);
    return sign | ((u32(biased - 1i) << 23u) + r.x);
}
fn dblToInt(d: vec2<u32>) -> u32 {
    let negative: bool = (d.y & 0x80000000u) != 0u;
    if (dblNan(d) || dblZero(d)) {
        return 0u;
    }
    let limit: u32 = select(0x7fffffffu, 0x80000000u, negative);
    if (dblInf(d)) {
        return limit;
    }
    let x: vec4<u32> = dblUnpack(d);
    let e: i32 = bitcast<i32>(x.z);
    if (e < 1023i) {
        return 0u;
    }
    if (e >= 1054i) {
        return limit;
    }
    let whole: u32 = u64Shr(x.xy, u32(1086i - e)).x;
    return select(whole, 0u - whole, negative);
}
fn dblToUint(d: vec2<u32>) -> u32 {
    if (dblNan(d) || dblZero(d) || (d.y & 0x80000000u) != 0u) {
        return 0u;
    }
    if (dblInf(d)) {
        return 0xffffffffu;
    }
    let x: vec4<u32> = dblUnpack(d);
    let e: i32 = bitcast<i32>(x.z);
    if (e < 1023i) {
        return 0u;
    }
    if (e >= 1055i) {
        return 0xffffffffu;
    }
    return u64Shr(x.xy, u32(1086i - e)).x;
}
fn dblFromMagnitude(sign: u32, magnitude: u32) -> vec2<u32> {
    if (magnitude == 0u) {
        return vec2<u32>(0u, sign);
    }
    let lead: u32 = countLeadingZeros(magnitude);
    return dblRound(sign, 1054i - i32(lead), vec2<u32>(0u, magnitude << lead));
}
fn dblFromInt(i: u32) -> vec2<u32> {
    let sign: u32 = i & 0x80000000u;
    return dblFromMagnitude(sign, select(i, 0u - i, sign != 0u));
}
fn dblFromUint(u: u32) -> vec2<u32> {
    return dblFromMagnitude(0u, u);
}
fn dblFromFloat(f: u32) -> vec2<u32> {
    let sign: u32 = f & 0x80000000u;
    let field: u32 = (f >> 23u) & 0xffu;
    let fraction: u32 = f & 0x7fffffu;
    if (field == 0xffu) {
        if (fraction != 0u) {
            return vec2<u32>(0u, 0x7ff80000u);
        }
        return vec2<u32>(0u, sign | 0x7ff00000u);
    }
    if (field == 0u) {
        if (fraction == 0u) {
            return vec2<u32>(0u, sign);
        }
        let lead: u32 = countLeadingZeros(fraction);
        return dblRound(sign, 905i - i32(lead), vec2<u32>(0u, fraction << lead));
    }
    return vec2<u32>(fraction << 29u, sign | ((field + 896u) << 20u) | (fraction >> 3u));
}
