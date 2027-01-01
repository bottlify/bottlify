@group(0) @binding(0) var<storage, read> counts: array<vec4u>;
@group(0) @binding(1) var<storage, read_write> offsets: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> args: array<u32>;
@group(0) @binding(3) var<uniform> params: vec4u;

var<workgroup> sums: array<vec4u, 256>;

@compute @workgroup_size(256)
fn scanGeometry(@builtin(local_invocation_index) t: u32) {
    let n = params.x;
    let per = (n + 255u) / 256u;
    let first = min(t * per, n);
    let last = min(first + per, n);
    var sum = vec4u(0u);
    for (var i = first; i < last; i++) {
        sum += counts[i * 2u];
    }
    sums[t] = sum;
    workgroupBarrier();
    for (var d = 1u; d < 256u; d <<= 1u) {
        var add = vec4u(0u);
        if (t >= d) {
            add = sums[t - d];
        }
        workgroupBarrier();
        sums[t] += add;
        workgroupBarrier();
    }
    var run = vec4u(0u);
    if (t > 0u) {
        run = sums[t - 1u];
    }
    for (var i = first; i < last; i++) {
        offsets[i] = run;
        run += counts[i * 2u];
    }
    if (t == 0u) {
        let total = sums[255u];
        for (var s = 0u; s < 4u; s++) {
            let kept = min(total[s], params.y);
            args[s * 8u] = kept * params.z;
            args[s * 8u + 1u] = 1u;
            args[s * 8u + 2u] = s * params.y * params.z;
            args[s * 8u + 3u] = 0u;
            args[s * 8u + 4u] = 0u;
            args[s * 8u + 5u] = total[s];
        }
    }
}
