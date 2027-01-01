/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** WebGPU's flags, spelled out so that nothing reads a global of the browser's. */

/** `GPUBufferUsage`. */
export const BufferUsage = Object.freeze({
    MAP_READ: 0x0001, MAP_WRITE: 0x0002, COPY_SRC: 0x0004, COPY_DST: 0x0008, INDEX: 0x0010,
    VERTEX: 0x0020, UNIFORM: 0x0040, STORAGE: 0x0080, INDIRECT: 0x0100, QUERY_RESOLVE: 0x0200,
});
/** `GPUTextureUsage`. */
export const TextureUsage = Object.freeze({
    COPY_SRC: 0x01, COPY_DST: 0x02, TEXTURE_BINDING: 0x04, STORAGE_BINDING: 0x08,
    RENDER_ATTACHMENT: 0x10,
});
/** `GPUShaderStage`. */
export const ShaderStage = Object.freeze({ VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 });
/** `GPUMapMode`. */
export const MapMode = Object.freeze({ READ: 0x1, WRITE: 0x2 });
