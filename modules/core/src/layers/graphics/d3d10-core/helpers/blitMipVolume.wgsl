@group(0) @binding(0) var source: texture_3d<f32>;
@group(0) @binding(1) var linear: sampler;
struct Out { @builtin(position) position: vec4<f32>, @location(0) uv: vec2<f32>,
    @location(1) @interpolate(flat) slice: u32 };
@vertex fn vertexMain(@builtin(vertex_index) index: u32,
    @builtin(instance_index) slice: u32) -> Out {
    let uv = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
    var out: Out;
    out.slice = slice;
    out.position = vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), 0.0, 1.0);
    out.uv = uv;
    return out;
}
@fragment fn fragmentMain(in: Out) -> @location(0) vec4<f32> {
    let slices = f32(max(1u, textureDimensions(source).z / 2u));
    let at = vec3<f32>(in.uv, (f32(in.slice) + 0.5) / slices);
    return textureSampleLevel(source, linear, at, 0.0);
}
