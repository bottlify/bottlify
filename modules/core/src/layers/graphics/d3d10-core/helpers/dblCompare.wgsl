fn dblEqual(a: vec2<u32>, b: vec2<u32>) -> bool {
    if (dblNan(a) || dblNan(b)) {
        return false;
    }
    return (dblZero(a) && dblZero(b)) || (a.x == b.x && a.y == b.y);
}
fn dblLess(a: vec2<u32>, b: vec2<u32>) -> bool {
    if (dblNan(a) || dblNan(b) || (dblZero(a) && dblZero(b))) {
        return false;
    }
    let negativeA: bool = (a.y & 0x80000000u) != 0u;
    let negativeB: bool = (b.y & 0x80000000u) != 0u;
    if (negativeA != negativeB) {
        return negativeA;
    }
    let ma: vec2<u32> = vec2<u32>(a.x, a.y & 0x7fffffffu);
    let mb: vec2<u32> = vec2<u32>(b.x, b.y & 0x7fffffffu);
    if (negativeA) {
        return u64Less(mb, ma);
    }
    return u64Less(ma, mb);
}
fn dblMin(a: vec2<u32>, b: vec2<u32>) -> vec2<u32> {
    if (dblNan(a)) {
        return b;
    }
    if (dblNan(b)) {
        return a;
    }
    return select(b, a, dblLess(a, b));
}
fn dblMax(a: vec2<u32>, b: vec2<u32>) -> vec2<u32> {
    if (dblNan(a)) {
        return b;
    }
    if (dblNan(b)) {
        return a;
    }
    return select(b, a, dblLess(b, a));
}
fn dblSaturate(d: vec2<u32>) -> vec2<u32> {
    if (dblNan(d) || dblLess(d, vec2<u32>(0u, 0u)) || dblZero(d)) {
        return vec2<u32>(0u, 0u);
    }
    if (dblLess(vec2<u32>(0u, 0x3ff00000u), d)) {
        return vec2<u32>(0u, 0x3ff00000u);
    }
    return d;
}
