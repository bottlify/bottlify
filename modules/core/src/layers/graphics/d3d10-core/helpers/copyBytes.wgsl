@group(0) @binding(0) var<storage, read> source: array<u32>;
@group(0) @binding(1) var<storage, read_write> written: array<u32>;
@group(0) @binding(2) var<uniform> told: vec4u;

@compute @workgroup_size(64)
fn copyBytes(@builtin(global_invocation_id) id: vec3u) {
    // Where the bytes begin there and here, how many, and the word this run begins at.
    let word = told.y / 4u + told.w + id.x;
    let at = word * 4u;
    let end = told.y + told.z;
    if (at >= end) { return; }
    let first = max(told.y, at) - at;
    let last = min(end, at + 4u) - at;
    let mask = (0xffffffffu >> (32u - 8u * (last - first))) << (8u * first);
    // A word on, as the first byte of this one may lie before the source's first.
    let place = told.x + at + 4u - told.y;
    let shift = (place & 3u) * 8u;
    let low = source[(place >> 2u) - 1u];
    let bytes = select((low >> shift) | (source[place >> 2u] << (32u - shift)), low, shift == 0u);
    written[word] = (written[word] & ~mask) | (bytes & mask);
}
