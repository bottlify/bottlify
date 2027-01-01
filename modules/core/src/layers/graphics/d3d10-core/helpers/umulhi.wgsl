fn umulhi(a: vec4<u32>, b: vec4<u32>) -> vec4<u32> {
    let al = a & vec4<u32>(0xffffu);
    let ah = a >> vec4<u32>(16u);
    let bl = b & vec4<u32>(0xffffu);
    let bh = b >> vec4<u32>(16u);
    let middle1 = ah * bl;
    let middle2 = al * bh;
    let carry = (((al * bl) >> vec4<u32>(16u)) + (middle1 & vec4<u32>(0xffffu)) + (middle2 & vec4<u32>(0xffffu))) >> vec4<u32>(16u);
    return ah * bh + (middle1 >> vec4<u32>(16u)) + (middle2 >> vec4<u32>(16u)) + carry;
}
