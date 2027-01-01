fn dblFma(a: vec2<u32>, b: vec2<u32>, c: vec2<u32>) -> vec2<u32> {
    let productSign: u32 = (a.y ^ b.y) & 0x80000000u;
    if (dblNan(a) || dblNan(b) || dblNan(c)) {
        return vec2<u32>(0u, 0x7ff80000u);
    }
    if (dblInf(a) || dblInf(b)) {
        if (dblZero(a) || dblZero(b)
            || (dblInf(c) && (c.y & 0x80000000u) != productSign)) {
            return vec2<u32>(0u, 0x7ff80000u);
        }
        return vec2<u32>(0u, productSign | 0x7ff00000u);
    }
    if (dblInf(c)) {
        return c;
    }
    if (dblZero(a) || dblZero(b)) {
        if (dblZero(c)) {
            return vec2<u32>(0u, productSign & c.y);
        }
        return c;
    }
    let x: vec4<u32> = dblUnpack(a);
    let y: vec4<u32> = dblUnpack(b);
    // A zero addend is placed far below the product, where it adds nothing.
    var z: vec4<u32> = vec4<u32>(0u, 0u, bitcast<u32>(-2000i), 0u);
    if (!dblZero(c)) {
        z = dblUnpack(c);
    }
    var big: vec4<u32> = u64Wide(x.xy, y.xy);
    var bigE: i32 = bitcast<i32>(x.z) + bitcast<i32>(y.z) - 1022i;
    var bigSign: u32 = productSign;
    if ((big.w & 0x80000000u) == 0u) {
        big = u128Shl(big, 1u);
        bigE = bigE - 1i;
    }
    var small: vec4<u32> = vec4<u32>(0u, 0u, z.x, z.y);
    var smallE: i32 = bitcast<i32>(z.z);
    var smallSign: u32 = z.w;
    if (smallE > bigE || (smallE == bigE && u128Less(big, small))) {
        let t: vec4<u32> = big;
        big = small;
        small = t;
        let te: i32 = bigE;
        bigE = smallE;
        smallE = te;
        let ts: u32 = bigSign;
        bigSign = smallSign;
        smallSign = ts;
    }
    let aligned: vec4<u32> = u128ShrJam(small, u32(bigE - smallE));
    var sum: vec4<u32> = vec4<u32>(0u, 0u, 0u, 0u);
    var e: i32 = bigE;
    if (bigSign == smallSign) {
        sum = u128Add(big, aligned);
        if (u128Less(sum, big)) {
            sum = u128ShrJam(sum, 1u);
            sum = vec4<u32>(sum.x, sum.y, sum.z, sum.w | 0x80000000u);
            e = e + 1i;
        }
    } else {
        sum = u128Sub(big, aligned);
        if (u128Zero(sum)) {
            return vec2<u32>(0u, 0u);
        }
        let lead: u32 = u128Clz(sum);
        sum = u128Shl(sum, lead);
        e = e - i32(lead);
    }
    return dblRound(bigSign, e, vec2<u32>(sum.z | select(0u, 1u, !u64Zero(sum.xy)), sum.w));
}
