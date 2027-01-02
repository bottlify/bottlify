@group(0) @binding(0) var source: texture_2d<f32>;
@vertex fn vertexMain(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
    let uv = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
    return vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), 0.0, 1.0);
}
@fragment fn fragmentMain(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let size = vec2<i32>(textureDimensions(source));
    let at = position.xy * vec2<f32>(size) / vec2<f32>(max(size / 2, vec2<i32>(1))) - 0.5;
    let first = vec2<i32>(floor(at));
    let part = fract(at);
    let most = size - 1;
    let low = clamp(first, vec2<i32>(0), most);
    let high = clamp(first + 1, vec2<i32>(0), most);
    return mix(mix(textureLoad(source, low, 0), textureLoad(source, vec2<i32>(high.x, low.y), 0), part.x),
        mix(textureLoad(source, vec2<i32>(low.x, high.y), 0), textureLoad(source, high, 0), part.x), part.y);
}
