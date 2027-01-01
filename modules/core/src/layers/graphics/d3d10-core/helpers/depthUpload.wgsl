@group(0) @binding(0) var<storage, read> words: array<u32>;
@vertex fn vertexMain(@builtin(vertex_index) v: u32) -> @builtin(position) vec4<f32> {
    let xy = vec2<f32>(f32((v << 1u) & 2u), f32(v & 2u));
    return vec4<f32>(xy * 2.0 - 1.0, 0.0, 1.0);
}
fn texelOf(position: vec4<f32>) -> u32 {
    return u32(position.y) * words[0] + u32(position.x);
}
