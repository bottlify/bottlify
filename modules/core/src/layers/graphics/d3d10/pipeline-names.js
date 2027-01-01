/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What WebGPU calls the values of Direct3D's states, by their numbers there. */

import {
    D3D10_BLEND, D3D10_BLEND_OP, D3D10_COMPARISON, D3D10_CULL_MODE, D3D10_STENCIL_OP,
} from './constants.js';

/** @type {Readonly<Record<number, string>>} */
export const COMPARE = Object.freeze({
    [D3D10_COMPARISON.NEVER]: 'never',
    [D3D10_COMPARISON.LESS]: 'less',
    [D3D10_COMPARISON.EQUAL]: 'equal',
    [D3D10_COMPARISON.LESS_EQUAL]: 'less-equal',
    [D3D10_COMPARISON.GREATER]: 'greater',
    [D3D10_COMPARISON.NOT_EQUAL]: 'not-equal',
    [D3D10_COMPARISON.GREATER_EQUAL]: 'greater-equal',
    [D3D10_COMPARISON.ALWAYS]: 'always',
});

/** @type {Readonly<Record<number, string>>} */
export const STENCIL_OP = Object.freeze({
    [D3D10_STENCIL_OP.KEEP]: 'keep',
    [D3D10_STENCIL_OP.ZERO]: 'zero',
    [D3D10_STENCIL_OP.REPLACE]: 'replace',
    [D3D10_STENCIL_OP.INCR_SAT]: 'increment-clamp',
    [D3D10_STENCIL_OP.DECR_SAT]: 'decrement-clamp',
    [D3D10_STENCIL_OP.INVERT]: 'invert',
    [D3D10_STENCIL_OP.INCR]: 'increment-wrap',
    [D3D10_STENCIL_OP.DECR]: 'decrement-wrap',
});

/**
 * The dual-source factors blend by the pixel shader's second output, which
 * a device has only with its dual-source-blending feature; without it a
 * state that names one is refused at draw time by name.
 *
 * @type {Readonly<Record<number, string>>}
 */
export const BLEND_FACTOR = Object.freeze({
    [D3D10_BLEND.ZERO]: 'zero',
    [D3D10_BLEND.ONE]: 'one',
    [D3D10_BLEND.SRC_COLOR]: 'src',
    [D3D10_BLEND.INV_SRC_COLOR]: 'one-minus-src',
    [D3D10_BLEND.SRC_ALPHA]: 'src-alpha',
    [D3D10_BLEND.INV_SRC_ALPHA]: 'one-minus-src-alpha',
    [D3D10_BLEND.DEST_ALPHA]: 'dst-alpha',
    [D3D10_BLEND.INV_DEST_ALPHA]: 'one-minus-dst-alpha',
    [D3D10_BLEND.DEST_COLOR]: 'dst',
    [D3D10_BLEND.INV_DEST_COLOR]: 'one-minus-dst',
    [D3D10_BLEND.SRC_ALPHA_SAT]: 'src-alpha-saturated',
    [D3D10_BLEND.BLEND_FACTOR]: 'constant',
    [D3D10_BLEND.INV_BLEND_FACTOR]: 'one-minus-constant',
    [D3D10_BLEND.SRC1_COLOR]: 'src1',
    [D3D10_BLEND.INV_SRC1_COLOR]: 'one-minus-src1',
    [D3D10_BLEND.SRC1_ALPHA]: 'src1-alpha',
    [D3D10_BLEND.INV_SRC1_ALPHA]: 'one-minus-src1-alpha',
});

/**
 * The factors that blend by the pixel shader's second output.
 *
 * @type {ReadonlySet<number>}
 */
export const DUAL_SOURCE = new Set([D3D10_BLEND.SRC1_COLOR, D3D10_BLEND.INV_SRC1_COLOR,
    D3D10_BLEND.SRC1_ALPHA, D3D10_BLEND.INV_SRC1_ALPHA]);

/** @type {Readonly<Record<number, string>>} */
export const BLEND_OP = Object.freeze({
    [D3D10_BLEND_OP.ADD]: 'add',
    [D3D10_BLEND_OP.SUBTRACT]: 'subtract',
    [D3D10_BLEND_OP.REV_SUBTRACT]: 'reverse-subtract',
    [D3D10_BLEND_OP.MIN]: 'min',
    [D3D10_BLEND_OP.MAX]: 'max',
});

/** @type {Readonly<Record<number, string>>} */
export const CULL = Object.freeze({
    [D3D10_CULL_MODE.NONE]: 'none',
    [D3D10_CULL_MODE.FRONT]: 'front',
    [D3D10_CULL_MODE.BACK]: 'back',
});
