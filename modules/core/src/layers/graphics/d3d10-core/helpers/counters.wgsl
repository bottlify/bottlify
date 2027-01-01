@group(0) @binding(0) var<storage, read_write> counters: array<u32>;
@group(0) @binding(1) var<uniform> params: array<vec4u, 4>;
@group(0) @binding(2) var<storage, read_write> args: array<u32>;
