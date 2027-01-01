@compute @workgroup_size(64)
fn computeMain(@builtin(global_invocation_id) id: vec3u) {
    let size = textureDimensions(depthTexture);
    let texels = size.x * size.y;
    let w = id.x;
    if (w >= arrayLength(&words)) { return; }
