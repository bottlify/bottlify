fn stencilAt(i: u32) -> u32 {
    let size = textureDimensions(stencilTexture);
    return textureLoad(stencilTexture, vec2u(i % size.x, i / size.x), 0).x & 0xffu;
}
