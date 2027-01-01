fn u64Add(a: vec2<u32>, b: vec2<u32>) -> vec2<u32> {
    let low: u32 = a.x + b.x;
    return vec2<u32>(low, a.y + b.y + select(0u, 1u, low < a.x));
}
fn u64Sub(a: vec2<u32>, b: vec2<u32>) -> vec2<u32> {
    return vec2<u32>(a.x - b.x, a.y - b.y - select(0u, 1u, a.x < b.x));
}
fn u64Less(a: vec2<u32>, b: vec2<u32>) -> bool {
    return a.y < b.y || (a.y == b.y && a.x < b.x);
}
fn u64Zero(a: vec2<u32>) -> bool {
    return a.x == 0u && a.y == 0u;
}
fn u64Shr(a: vec2<u32>, s: u32) -> vec2<u32> {
    let k: u32 = s & 31u;
    let high: u32 = a.y >> k;
    let low: u32 = (a.x >> k) | ((a.y << 1u) << (31u - k));
    return select(select(vec2<u32>(low, high), vec2<u32>(high, 0u), s >= 32u),
        vec2<u32>(0u, 0u), s >= 64u);
}
fn u64Shl(a: vec2<u32>, s: u32) -> vec2<u32> {
    let k: u32 = s & 31u;
    let low: u32 = a.x << k;
    let high: u32 = (a.y << k) | ((a.x >> 1u) >> (31u - k));
    return select(select(vec2<u32>(low, high), vec2<u32>(0u, low), s >= 32u),
        vec2<u32>(0u, 0u), s >= 64u);
}
fn u64Clz(a: vec2<u32>) -> u32 {
    return select(32u + countLeadingZeros(a.x), countLeadingZeros(a.y), a.y != 0u);
}
fn u64ShrJam(a: vec2<u32>, s: u32) -> vec2<u32> {
    let kept: vec2<u32> = u64Shr(a, s);
    let back: vec2<u32> = u64Shl(kept, s);
    let lost: bool = back.x != a.x || back.y != a.y;
    return vec2<u32>(kept.x | select(0u, 1u, lost), kept.y);
}
fn u64RoundShr(m: vec2<u32>, s: u32) -> vec2<u32> {
    let q: vec2<u32> = u64Shr(m, s);
    let rest: vec2<u32> = u64Sub(m, u64Shl(q, s));
    let half: vec2<u32> = u64Shl(vec2<u32>(1u, 0u), s - 1u);
    let tie: bool = rest.x == half.x && rest.y == half.y;
    let up: bool = s <= 64u && (u64Less(half, rest) || (tie && (q.x & 1u) == 1u));
    return select(q, u64Add(q, vec2<u32>(1u, 0u)), up);
}
fn u32Wide(a: u32, b: u32) -> vec2<u32> {
    let a0: u32 = a & 0xffffu;
    let a1: u32 = a >> 16u;
    let b0: u32 = b & 0xffffu;
    let b1: u32 = b >> 16u;
    let p00: u32 = a0 * b0;
    let p01: u32 = a0 * b1;
    let p10: u32 = a1 * b0;
    let mid: u32 = (p00 >> 16u) + (p01 & 0xffffu) + (p10 & 0xffffu);
    return vec2<u32>((p00 & 0xffffu) | (mid << 16u),
        a1 * b1 + (p01 >> 16u) + (p10 >> 16u) + (mid >> 16u));
}
fn u64Wide(a: vec2<u32>, b: vec2<u32>) -> vec4<u32> {
    let p00: vec2<u32> = u32Wide(a.x, b.x);
    let p01: vec2<u32> = u32Wide(a.x, b.y);
    let p10: vec2<u32> = u32Wide(a.y, b.x);
    let p11: vec2<u32> = u32Wide(a.y, b.y);
    let t: vec2<u32> = u64Add(u64Add(vec2<u32>(p00.y, 0u), vec2<u32>(p01.x, 0u)),
        vec2<u32>(p10.x, 0u));
    let u: vec2<u32> = u64Add(u64Add(u64Add(vec2<u32>(t.y, 0u), vec2<u32>(p01.y, 0u)),
        vec2<u32>(p10.y, 0u)), vec2<u32>(p11.x, 0u));
    return vec4<u32>(p00.x, t.x, u.x, p11.y + u.y);
}
