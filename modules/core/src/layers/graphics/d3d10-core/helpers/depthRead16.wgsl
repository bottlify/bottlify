let low = u32(round(depthAt(2u * w) * 65535.0));
    var high = 0u;
    if (2u * w + 1u < texels) { high = u32(round(depthAt(2u * w + 1u) * 65535.0)); }
    words[w] = low | (high << 16u);
