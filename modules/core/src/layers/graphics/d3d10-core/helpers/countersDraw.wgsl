@compute @workgroup_size(1)
fn drawAuto() {
    let filled = counters[params[0].x];
    let skipped = min(filled, params[0].z);
    args[0] = select(0u, (filled - skipped) / params[0].y, params[0].y != 0u);
    args[1] = 1u;
    args[2] = 0u;
    args[3] = 0u;
}
