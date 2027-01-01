fn packedUf(x: u32, m: u32) -> u32 {
    let a: u32 = x & 0x7fffffffu;
    let top: u32 = 31u << m;
    if (a > 0x7f800000u) { return top | 1u; }
    if ((x >> 31u) != 0u) { return 0u; }
    if (a == 0x7f800000u) { return top; }
    let drop: u32 = 23u - m;
    let e: i32 = i32(a >> 23u) - 112i;
    var v: u32 = 0u;
    var r: u32 = 0u;
    var half: u32 = 0u;
    if (e >= 1i) {
        v = (u32(min(e, 63i)) << m) | ((a & 0x7fffffu) >> drop);
        r = a & ((1u << drop) - 1u);
        half = 1u << (drop - 1u);
    } else {
        let shift: u32 = drop + u32(1i - e);
        if (shift > 24u) { return 0u; }
        let mm: u32 = (a & 0x7fffffu) | 0x800000u;
        v = mm >> shift;
        r = mm & ((1u << shift) - 1u);
        half = 1u << (shift - 1u);
    }
    if (r > half || (r == half && (v & 1u) == 1u)) { v = v + 1u; }
    return min(v, top);
}
fn unpackedUf(b: u32, m: u32) -> u32 {
    let e: u32 = (b >> m) & 31u;
    let f: u32 = b & ((1u << m) - 1u);
    if (e == 31u) { return select(0x7f800000u, 0x7fc00000u, f != 0u); }
    if (e != 0u) { return ((e + 112u) << 23u) | (f << (23u - m)); }
    if (f == 0u) { return 0u; }
    let top: u32 = 31u - countLeadingZeros(f);
    return ((top + 113u - m) << 23u) | ((f << (23u - top)) & 0x7fffffu);
}
