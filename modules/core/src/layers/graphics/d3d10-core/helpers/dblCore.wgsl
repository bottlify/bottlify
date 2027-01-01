fn dblNan(d: vec2<u32>) -> bool {
    return (d.y & 0x7ff00000u) == 0x7ff00000u && ((d.y & 0xfffffu) != 0u || d.x != 0u);
}
fn dblInf(d: vec2<u32>) -> bool {
    return (d.y & 0x7fffffffu) == 0x7ff00000u && d.x == 0u;
}
fn dblZero(d: vec2<u32>) -> bool {
    return (d.y & 0x7fffffffu) == 0u && d.x == 0u;
}
fn dblRound(sign: u32, e: i32, m: vec2<u32>) -> vec2<u32> {
    let denormal: bool = e <= 0i;
    let shift: u32 = select(11u, 11u + u32(min(1i - e, 64i)), denormal);
    let biased: i32 = select(e, 1i, denormal);
    let r: vec2<u32> = u64RoundShr(m, shift);
    return select(vec2<u32>(r.x, sign | ((u32(biased - 1i) << 20u) + r.y)),
        vec2<u32>(0u, sign | 0x7ff00000u), e >= 2047i);
}
fn dblUnpack(d: vec2<u32>) -> vec4<u32> {
    let sign: u32 = d.y & 0x80000000u;
    let field: u32 = (d.y >> 20u) & 0x7ffu;
    let fraction: vec2<u32> = vec2<u32>(d.x, d.y & 0xfffffu);
    let normal: bool = field != 0u;
    let lead: u32 = select(u64Clz(fraction), 11u, normal);
    let m: vec2<u32> = u64Shl(vec2<u32>(fraction.x, fraction.y | select(0u, 0x100000u, normal)),
        lead);
    return vec4<u32>(m.x, m.y, select(bitcast<u32>(12i - i32(lead)), field, normal), sign);
}
