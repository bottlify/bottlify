/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The passes the Direct3D 10 and 11 core in Rust makes, as a gate runs one by itself: their texts
 * out of the core, and what each binds. */

import { readFileSync } from 'node:fs';
import { parseDxbc, SHADER_KIND } from '../../modules/core/src/layers/graphics/d3d10/dxbc.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from '../../modules/core/src/layers/graphics/d3d10/sm4.js';
import { assemble, dclTemps, dclThreadGroup, dclUavTyped, ldUavTyped, lu, r, ret,
    storeUavTyped, u } from '../../modules/core/src/layers/graphics/d3d10/shader-fixtures.js';
import { rustShaders } from
    '../../modules/core/src/layers/graphics/d3d10-core/rust-shaders.fixture.js';

const textOf = (/** @type {string} */ path)=>readFileSync(
    new URL(`../../modules/core/src/layers/graphics/${path}`, import.meta.url), 'utf8');

/** The tessellator (`shader-core/tessellator.rs`): a patch's bytes, its text and bindings. */
export const PATCH_BYTES = 48;
export const TESSELLATOR_WGSL = textOf('shader-core/tessellator.wgsl');
export const TESSELLATOR_BINDINGS = { patches: 0, counts: 1, offsets: 2, points: 3, indices: 4,
    params: 5 };
/** The sums between its two passes, and the words they leave. */
export const TESS_SCAN_WGSL = textOf('shader-core/tessellatorSums.wgsl');
export const TESS_SCAN_BINDINGS = { counts: 0, offsets: 1, patches: 2, args: 3, params: 4 };
export const TESS_ARGS_WORDS = 8;
/** A hull shader's pass, and a vertex shader's before it. */
export const HULL_BINDING = { inputs: 0, points: 1, constants: 2, patches: 3, params: 4 };
export const VERTEX_PATCH_BINDING = { indices: 0, out: 1, params: 2, streams: 3 };

/** How a typed buffer's element is read. */
export const BUFFER_ELEMENT = textOf('d3d10-core/helpers/bufferElement.wgsl');

/** The formats a texture is kept in as words, normalised ones. */
const PACKED = ['rgb10a2unorm', 'rg16unorm', 'rg16snorm', 'r16unorm', 'r16snorm', 'rg8unorm',
    'rg8snorm', 'r8unorm', 'r8snorm'];

/**
 * How a texel of each is unpacked, as the core writes it into a shader that loads one: an
 * expression of its word `b`.
 *
 * @returns {[string, string][]}
 */
export function packedTexels(){
    const loads = parseDxbc(assemble({ kind: SHADER_KIND.COMPUTE, major: 5, instructions: [
        dclUavTyped(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT), dclTemps(1),
        dclThreadGroup(1, 1, 1), ldUavTyped(r(0), lu(0, 0, 0, 0), u(0)),
        storeUavTyped(u(0), lu(0, 0, 0, 0), r(0)), ret()] }));
    return PACKED.map(format=>{
        const { code } = rustShaders.linkCompute(rustShaders.translateShader(
            /** @type {any} */ (loads), { uavFormats: { 0: format } }));
        const unpack = /_unpack\(i: u32\)[^]*?let b = [^]*?return ([^]*?);\n\}/.exec(code)?.[1];
        if (!unpack)
        {
            throw new Error(`the core does not unpack ${format}`);
        }
        return [format, unpack];
    });
}
