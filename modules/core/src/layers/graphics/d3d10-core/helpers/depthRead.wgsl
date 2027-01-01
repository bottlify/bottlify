@group(0) @binding(2) var<storage, read_write> words: array<u32>;
fn depthAt(i: u32) -> f32 {
    let size = textureDimensions(depthTexture);
    return textureLoad(depthTexture, vec2u(i % size.x, i / size.x), 0);
}
