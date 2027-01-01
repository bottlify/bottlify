/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The names of the table's words, by their place: `table.rs` has the same lists, a test holds them
 * equal. An empty one is none. */
export const NAMES = Object.freeze({
    format: ['', 'r8unorm', 'r8snorm', 'r8uint', 'r8sint', 'r16uint', 'r16sint', 'r16float',
        'r16unorm', 'r16snorm', 'rg8unorm', 'rg8snorm', 'rg8uint', 'rg8sint', 'r32uint',
        'r32sint', 'r32float', 'rg16uint', 'rg16sint', 'rg16float', 'rg16unorm', 'rg16snorm',
        'rgba8unorm', 'rgba8unorm-srgb', 'rgba8snorm', 'rgba8uint', 'rgba8sint', 'bgra8unorm',
        'bgra8unorm-srgb', 'rgb9e5ufloat', 'rgb10a2uint', 'rgb10a2unorm', 'rg11b10ufloat',
        'rg32uint', 'rg32sint', 'rg32float', 'rgba16uint', 'rgba16sint', 'rgba16float',
        'rgba16unorm', 'rgba16snorm', 'rgba32uint', 'rgba32sint', 'rgba32float', 'stencil8',
        'depth16unorm', 'depth24plus', 'depth24plus-stencil8', 'depth32float',
        'depth32float-stencil8', 'bc1-rgba-unorm', 'bc1-rgba-unorm-srgb', 'bc2-rgba-unorm',
        'bc2-rgba-unorm-srgb', 'bc3-rgba-unorm', 'bc3-rgba-unorm-srgb', 'bc4-r-unorm',
        'bc4-r-snorm', 'bc5-rg-unorm', 'bc5-rg-snorm', 'bc6h-rgb-ufloat', 'bc6h-rgb-float',
        'bc7-rgba-unorm', 'bc7-rgba-unorm-srgb', 'astc-4x4-unorm', 'astc-4x4-unorm-srgb'],
    vertexFormat: ['uint8', 'uint8x2', 'uint8x4', 'sint8', 'sint8x2', 'sint8x4', 'unorm8',
        'unorm8x2', 'unorm8x4', 'snorm8', 'snorm8x2', 'snorm8x4', 'uint16', 'uint16x2',
        'uint16x4', 'sint16', 'sint16x2', 'sint16x4', 'unorm16', 'unorm16x2', 'unorm16x4',
        'snorm16', 'snorm16x2', 'snorm16x4', 'float16', 'float16x2', 'float16x4', 'float32',
        'float32x2', 'float32x3', 'float32x4', 'uint32', 'uint32x2', 'uint32x3', 'uint32x4',
        'sint32', 'sint32x2', 'sint32x3', 'sint32x4', 'unorm10-10-10-2', 'unorm8x4-bgra'],
    viewDimension: ['1d', '2d', '2d-array', 'cube', 'cube-array', '3d'],
    aspect: ['all', 'depth-only', 'stencil-only'],
    address: ['clamp-to-edge', 'repeat', 'mirror-repeat'],
    filter: ['nearest', 'linear'],
    compare: ['', 'never', 'less', 'equal', 'less-equal', 'greater', 'not-equal',
        'greater-equal', 'always'],
    stencilOp: ['keep', 'zero', 'replace', 'increment-clamp', 'decrement-clamp', 'invert',
        'increment-wrap', 'decrement-wrap'],
    blendOp: ['add', 'subtract', 'reverse-subtract', 'min', 'max'],
    blendFactor: ['zero', 'one', 'src', 'one-minus-src', 'src-alpha', 'one-minus-src-alpha',
        'dst', 'one-minus-dst', 'dst-alpha', 'one-minus-dst-alpha', 'src-alpha-saturated',
        'constant', 'one-minus-constant', 'src1', 'one-minus-src1', 'src1-alpha',
        'one-minus-src1-alpha'],
    topology: ['point-list', 'line-list', 'line-strip', 'triangle-list', 'triangle-strip'],
    cull: ['none', 'front', 'back'],
    indexFormat: ['', 'uint16', 'uint32'],
    bufferBinding: ['uniform', 'storage', 'read-only-storage'],
    sampled: ['float', 'unfilterable-float', 'depth', 'sint', 'uint'],
    samplerBinding: ['filtering', 'non-filtering', 'comparison'],
    access: ['write-only', 'read-only', 'read-write'],
});
