@compute @workgroup_size(1)
fn setFilled() {
    for (var i = 0u; i < 4u; i++) {
        if (params[i].z != 0u) {
            counters[params[i].x] = params[i].y;
        }
    }
}
