fn u128Add(a: vec4<u32>, b: vec4<u32>) -> vec4<u32> {
    let low: vec2<u32> = u64Add(a.xy, b.xy);
    let high: vec2<u32> = u64Add(u64Add(a.zw, b.zw),
        vec2<u32>(select(0u, 1u, u64Less(low, a.xy)), 0u));
    return vec4<u32>(low.x, low.y, high.x, high.y);
}
fn u128Sub(a: vec4<u32>, b: vec4<u32>) -> vec4<u32> {
    let low: vec2<u32> = u64Sub(a.xy, b.xy);
    let high: vec2<u32> = u64Sub(u64Sub(a.zw, b.zw),
        vec2<u32>(select(0u, 1u, u64Less(a.xy, b.xy)), 0u));
    return vec4<u32>(low.x, low.y, high.x, high.y);
}
fn u128Less(a: vec4<u32>, b: vec4<u32>) -> bool {
    return u64Less(a.zw, b.zw) || (a.z == b.z && a.w == b.w && u64Less(a.xy, b.xy));
}
fn u128Zero(a: vec4<u32>) -> bool {
    return u64Zero(a.xy) && u64Zero(a.zw);
}
fn u128Clz(a: vec4<u32>) -> u32 {
    return select(64u + u64Clz(a.xy), u64Clz(a.zw), !u64Zero(a.zw));
}
fn u128Shl(a: vec4<u32>, s: u32) -> vec4<u32> {
    let whole: bool = s >= 64u;
    let r: u32 = select(s, s - 64u, whole);
    let low: vec2<u32> = select(a.xy, vec2<u32>(0u, 0u), whole);
    let high: vec2<u32> = select(a.zw, a.xy, whole);
    let shiftedLow: vec2<u32> = u64Shl(low, r);
    let shiftedHigh: vec2<u32> = u64Shl(high, r);
    let carried: vec2<u32> = u64Shr(low, 64u - r);
    return vec4<u32>(shiftedLow.x, shiftedLow.y, shiftedHigh.x | carried.x,
        shiftedHigh.y | carried.y);
}
fn u128ShrJam(a: vec4<u32>, s: u32) -> vec4<u32> {
    let t: u32 = min(s, 128u);
    let whole: bool = t >= 64u;
    let r: u32 = select(t, t - 64u, whole);
    let low: vec2<u32> = select(a.xy, a.zw, whole);
    let high: vec2<u32> = select(a.zw, vec2<u32>(0u, 0u), whole);
    let dropped: bool = whole && !u64Zero(a.xy);
    let shiftedLow: vec2<u32> = u64ShrJam(low, r);
    let carried: vec2<u32> = u64Shl(high, 64u - r);
    let shiftedHigh: vec2<u32> = u64Shr(high, r);
    return vec4<u32>(shiftedLow.x | carried.x | select(0u, 1u, dropped),
        shiftedLow.y | carried.y, shiftedHigh.x, shiftedHigh.y);
}
