fn imulhi(a: vec4<u32>, b: vec4<u32>) -> vec4<u32> {
    let aNegative = (a >> vec4<u32>(31u)) != vec4<u32>(0u);
    let bNegative = (b >> vec4<u32>(31u)) != vec4<u32>(0u);
    return umulhi(a, b) - select(vec4<u32>(0u), b, aNegative) - select(vec4<u32>(0u), a, bNegative);
}
