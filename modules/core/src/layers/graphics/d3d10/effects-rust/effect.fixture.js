/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { FX_VERSION } from '../effect.js';
import { FX_KIND, effectBinary, expressionBinary } from '../effect-fixtures.js';
import {
    passThroughVertexShader, resourceDefinitions, solidPixelShader, triangleGeometryShader,
    withChunks,
} from '../shader-fixtures.js';

/** @param {number} x */
export const bits = x=>new Uint32Array(Float32Array.of(x).buffer)[0];

/** @type {import('../effect-fixtures.js').FixtureEffectType} */
export const FLOAT = { name: 'float', numeric: { layout: 'scalar', base: 'float' } };
const STRING = { name: 'String', object: FX_KIND.STRING };
const NOTE = { name: 'note', type: STRING, strings: ['repeated'] };

/** @param {number} seed @param {boolean} [wideIndex] */
export function fixture(seed, wideIndex = false){
    const gs = withChunks(triangleGeometryShader(), [{ name: 'RDEF',
        bytes: resourceDefinitions({ target: 0x47530400, flags: 0, bindings: [
            { name: 'cb', type: 0, bindPoint: 7 },
        ] }) }]);
    const ps = withChunks(solidPixelShader([1, 0, 0, 1]), [{ name: 'RDEF',
        bytes: resourceDefinitions({ target: 0xffff0400, flags: 0, bindings: [
            { name: 'cb', type: 0, bindPoint: 3 },
            { name: 's', type: 3, bindPoint: 1 },
            { name: 's', type: 2, bindPoint: 5 },
            { name: 'tex', type: 2, bindPoint: 2, bindCount: 2 },
        ] }) }]);
    const flag = expressionBinary({ inputs: [{ name: 'tint', register: 0 }],
        code: [[0x137, 1, false, [[2, 0]], [4, 0]]] });
    const which = wideIndex
        ? expressionBinary({ inputs: [{ name: 'which', register: 4 }], code: [
            [0x100, 17, false, [[2, 0]], [7, 0]],
            [0x100, 1, false, [[7, 16]], [4, 0]],
        ] })
        : expressionBinary({ inputs: [{ name: 'which', register: 2 }],
            code: [[0x100, 1, false, [[2, 8]], [4, 0]]] });
    const shade = expressionBinary({ inputs: [{ name: 'tint', register: 0 }],
        literals: [bits(0.5)], code: [
            [0x205, 4, true, [[1, 0], [2, 0]], [7, 0]],
            [0x101, 4, false, [[7, 0]], [4, 0]],
        ] });
    return effectBinary({
        version: seed & 1 ? FX_VERSION.FX_4_0 : FX_VERSION.FX_4_1,
        buffers: [{ name: 'cb', size: 224, annotations: [NOTE], variables: [
            { name: 'tint', semantic: 'COLOR0', offset: 0, flags: 4,
                type: { name: 'float4', numeric: { layout: 'vector', base: 'float', columns: 4 } },
                defaultValue: [0, bits(2), bits(seed), bits(4)],
                annotations: [{ name: 'weight', type: FLOAT, value: [bits(seed / 8)] }] },
            { name: 'which', offset: 16,
                type: { name: 'uint', numeric: { layout: 'scalar', base: 'uint' } } },
            { name: 'enabled', offset: 20,
                type: { name: 'bool', numeric: { layout: 'scalar', base: 'bool' } } },
            { name: 'index', offset: 24,
                type: { name: 'int', numeric: { layout: 'scalar', base: 'int' } } },
            { name: 'm', offset: 32, type: { name: 'matrix', elements: 2, numeric: {
                layout: 'matrix', rows: 2, columns: 3, rowMajor: !!(seed & 1), base: 'float',
            } }, defaultValue: Array.from({ length: 12 }, (_, i)=>bits(seed + i)) },
            { name: 'points', offset: 128, defaultValue: [bits(10), bits(-10)],
                type: { name: 'point', elements: 2, packedSize: 8, stride: 16, unpackedSize: 20,
                    members: [{ name: 'x', type: FLOAT, offset: 0, semantic: 'POSITION' }] } },
            { name: 'list', offset: 160, type: { ...FLOAT, elements: 4 } },
        ] }],
        objects: [
            { name: 'tex', type: { name: 'Texture2D', object: FX_KIND.TEXTURE2D, elements: 2 } },
            { name: 's', type: { name: 'SamplerState', object: FX_KIND.SAMPLER },
                elements: [{ assignments: [{ state: 55, variable: 'tex', element: 1 }] }] },
            { name: 'v', type: { name: 'VertexShader', object: FX_KIND.VERTEXSHADER, elements: 2 },
                elements: [{ shader: passThroughVertexShader() }, { shader: null }] },
            { name: 'r', type: { name: 'RasterizerState', object: FX_KIND.RASTERIZER },
                elements: [{ assignments: [{ state: 15, constant: [[2, -seed]] }] }] },
            { name: 'd', type: { name: 'DepthStencilState', object: FX_KIND.DEPTHSTENCIL },
                elements: [{ assignments: [{ state: 25, kind: 6, bytes: flag }] }] },
            { name: 'b', type: { name: 'BlendState', object: FX_KIND.BLEND },
                elements: [{ assignments: [{ state: 37, index: 0, constant: [[3, 1]] },
                    { state: 44, index: 5, constant: [[3, seed & 15]] }] }] },
            { name: 'msg', type: STRING, elements: [{ string: 'repeated' }] },
        ],
        techniques: [{ name: 'Render', annotations: [NOTE], passes: [
            { name: 'show', annotations: [NOTE], assignments: [
                { state: 6, kind: 5, variable: 'v', bytes: which },
                { state: 7, shader: ps }, { state: 8, shader: gs },
                { state: 0, variable: 'r' },
                { state: 9, variable: 'which' }, { state: 1, variable: 'd' },
                { state: 10, kind: 6, bytes: shade }, { state: 11, constant: [[3, 0xabcdef]] },
                { state: 2, variable: 'b' },
            ] },
            { name: 'clear', assignments: [{ state: 7, constant: [[2, 0]] },
                { state: 6, variable: 'v', indexVariable: 'which' }] },
            { name: 'empty' },
            { name: 'again', assignments: [{ state: 7, shader: null }] },
        ] }],
    });
}
