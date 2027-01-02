fn msad(wanted: vec4<u32>, given: vec4<u32>, before: vec4<u32>) -> vec4<u32> {
    var sum = before;
    for (var shift = 0u; shift < 32u; shift += 8u) {
        let a = (wanted >> vec4<u32>(shift)) & vec4<u32>(255u);
        let b = (given >> vec4<u32>(shift)) & vec4<u32>(255u);
        let apart = select(max(a, b) - min(a, b), vec4<u32>(0u), a == vec4<u32>(0u));
        sum = sum + min(apart, vec4<u32>(0xffffffffu) - sum);
    }
    return sum;
}
