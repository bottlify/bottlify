/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program of Direct3D 10 drawn by the core in Rust from its first call to its last, on whatever
 * device it is given: the image cleared to red, a triangle below the diagonal whose green comes
 * out of a texture, a constant and its vertices' colour, and behind it a red one the depth test
 * hides. Both are drawn as they are, through a geometry shader that hands them on, or streamed out
 * and then drawn as many as were. Then the program reads the depth and the stencil back. The gate
 * of both is
 * `tools/gates/d3d10-core-gate.mjs`.
 */

import { utf8 } from '../../../system/text.js';
import { D3D10_COMMANDS } from '../d3d10/commands.js';
import { SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import {
    assemble, cb, colouredGeometryShader, colouredVertexShader, dclConstantBuffer, dclInputPs,
    dclOutput, dclResource,
    dclSampler, dclTemps, mul, o, r, ret, s, sample, t, v,
} from '../d3d10/shader-fixtures.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from '../d3d10/sm4.js';
import { OBJECT, createDrawing } from './drawing.mjs';

const [VERTEX, PIXEL, LAYOUT, NEAR, FAR, INDICES, TINT, TEXTURE, COLOUR, DEPTH, SAMPLER,
    IMAGE, BACK, DEPTH_IMAGE, READ, THROUGH, OUT] = Array.from({ length: 17 }, (_, at)=>at + 1);
/** DXGI_FORMAT_R32G32B32A32_FLOAT, R8G8B8A8_UNORM, D24_UNORM_S8_UINT and R16_UINT;
 * D3D10_BIND_VERTEX_BUFFER and its like. */
const FLOATS = 2, RGBA = 28, DEPTHS = 45, SHORTS = 57;
/** Where the program keeps what it reads back. */
const PLACE = 256;
const BIND = { VERTEX: 1, INDEX: 2, CONSTANT: 4, TARGET: 32, DEPTH: 64, STREAM_OUTPUT: 16 };

const bits = (/** @type {number} */ value)=>new Uint32Array(Float32Array.of(value).buffer)[0];
const bytesOf = (/** @type {ArrayBufferView} */ of)=>new Uint8Array(of.buffer);
/** @param {string} name @param {...number} words */
const record = (name, ...words)=>[D3D10_COMMANDS.commandSlot(name), (words.length + 2) * 4,
    ...words.map(word=>word >>> 0)];

/** The colour of a texture, by a constant and by the vertices' own. */
const pixelShader = ()=>assemble({ kind: SHADER_KIND.PIXEL,
    inputs: [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 },
        { name: 'COLOR', register: 1 }],
    outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
    instructions: [dclConstantBuffer(0, 1),
        dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT), dclSampler(0),
        dclInputPs(v(1)), dclOutput(o(0)), dclTemps(1), sample(r(0), v(1, 'xy'), t(0), s(0)),
        mul(r(0), r(0), cb(0, 0)), mul(o(0), r(0), v(1)), ret()] });

/** Three corners at a depth, each with a colour.
 * @param {number} depth @param {readonly number[]} colour */
const corners = (depth, colour)=>bytesOf(Float32Array.from([[-1, 1], [1, -1], [-1, -1]]
    .flatMap(corner=>[...corner, depth, 1, ...colour])));

/**
 * @param {WebAssembly.Module} module  `drawing.wasm` @param {any} device  a GPUDevice
 * @param {number} side  the image's, in pixels
 * @param {'plain' | 'geometry' | 'streamed'} [way]
 * @returns {Promise<{ shown: any, depths: Uint32Array }>} the texture it drew and showed, and the
 *     words of its depth texture
 */
export async function drawTriangle(module, device, side, way = 'plain'){
    /** @type {any} */
    let shown = null;
    const memory = new Uint8Array(PLACE + 4 * side * side);
    const drawing = createDrawing(module, device, {
        // All a read back asks of the program's memory.
        guest: /** @type {any} */ ({ memory: {
            setBytes: (/** @type {number} */ at, /** @type {Uint8Array} */ bytes)=>
                memory.set(bytes, at) } }),
        say(detail){
            throw new Error(detail);
        },
        show: texture=>{
            shown = texture;
        },
    });
    /** A texture of one sample, and it drawn into. @param {number} number @param {number} image
     * @param {number} format @param {number} bind */
    const target = (number, image, format, bind)=>{
        drawing.make(OBJECT.TEXTURE, image, 3, side, side, 1, 1, 1, format, 1, bind);
        drawing.make(OBJECT.TEXTURE_TARGET, number, image, format, 0, 0, 1, 0);
    };
    target(COLOUR, BACK, RGBA, BIND.TARGET);
    target(DEPTH, DEPTH_IMAGE, DEPTHS, BIND.DEPTH);
    // Two levels of yellow, the constant leaving the green of them: the first's rows apart.
    drawing.make(OBJECT.TEXTURE, IMAGE, 3, 2, 2, 1, 2, 1, RGBA, 1, 8);
    drawing.updateTexture(IMAGE, 0, null, Uint8Array.from({ length: 24 },
        (_, at)=>(at % 12 < 8 ? [255, 255, 0, 255][at % 4] : 9)), 12, 0);
    drawing.updateTexture(IMAGE, 1, null, Uint8Array.of(255, 255, 0, 255), 4, 0);
    // D3D10_SRV_DIMENSION_TEXTURE2D, all its levels.
    drawing.make(OBJECT.TEXTURE_VIEW, TEXTURE, IMAGE, RGBA, 4, 0, 0xffffffff, 0, 1);
    drawing.make(OBJECT.SHADER, VERTEX, colouredVertexShader());
    drawing.make(OBJECT.SHADER, PIXEL, pixelShader());
    drawing.make(OBJECT.LAYOUT, LAYOUT, 2, utf8.encode('POSITION'), 0, FLOATS, 0, 0, 0,
        0, utf8.encode('COLOR'), 0, FLOATS, 0, 16, 0, 0);
    // D3D10_SAMPLER_DESC: linear, wrapped.
    drawing.make(OBJECT.SAMPLER, SAMPLER, 0x15, 1, 1, 1, 0, 1, 8, 0, 0, 0, 0, 0, bits(1000));
    /** @param {number} number @param {number} bind @param {Uint8Array} bytes */
    const buffer = (number, bind, bytes)=>{
        drawing.make(OBJECT.BUFFER, number, bytes.length, 0, bind);
        drawing.update(number, 0, bytes);
    };
    buffer(NEAR, BIND.VERTEX, corners(0.25, [1, 1, 1, 1]));
    buffer(FAR, BIND.VERTEX, corners(0.75, [1, 1, 1, 1]));
    buffer(INDICES, BIND.INDEX, bytesOf(Uint16Array.of(0, 1, 2, 0)));
    buffer(TINT, BIND.CONSTANT, bytesOf(Float32Array.of(0, 1, 1, 1)));
    if (way !== 'plain')
    {
        drawing.make(OBJECT.SHADER, THROUGH, colouredGeometryShader());
    }
    if (way === 'streamed')
    {
        buffer(OUT, BIND.VERTEX | BIND.STREAM_OUTPUT, new Uint8Array(192));
        // No stream drawn, no strides said; each output whole: its stream, index, first component,
        // components and slot.
        drawing.streamsOut(THROUGH, 0xffffffff, 0, 0, 0, 0, 2, utf8.encode('SV_POSITION'),
            0, 0, 0, 4, 0, utf8.encode('COLOR'), 0, 0, 0, 4, 0);
    }
    /** @param {number} vertices */
    const draw = vertices=>{
        drawing.play(Uint32Array.from([...record('IASetVertexBuffers', 0, 1, vertices, 32, 0),
            ...record('GSSetShader', way === 'plain' ? 0 : THROUGH)]));
        way === 'streamed' && drawing.streamTo([OUT], [0]);
        drawing.play(Uint32Array.from(record('DrawIndexed', 3, 0, 0)));
        if (way === 'streamed')
        {
            drawing.play(Uint32Array.from([...record('GSSetShader', 0),
                ...record('IASetVertexBuffers', 0, 1, OUT, 32, 0)]));
            drawing.drawAuto();
        }
    };
    drawing.play(Uint32Array.from([
        ...record('OMSetRenderTargets', 1, DEPTH, COLOUR),
        ...record('RSSetViewports', 1, 0, 0, side, side, bits(0), bits(1)),
        ...record('ClearRenderTargetView', COLOUR, bits(1), bits(0), bits(0), bits(1)),
        ...record('ClearDepthStencilView', DEPTH, 3, bits(1), 7),
        ...record('VSSetShader', VERTEX), ...record('PSSetShader', PIXEL),
        ...record('IASetInputLayout', LAYOUT), ...record('IASetPrimitiveTopology', 4),
        ...record('IASetIndexBuffer', INDICES, SHORTS, 0),
        ...record('PSSetConstantBuffers', 0, 1, TINT),
        ...record('PSSetShaderResources', 0, 1, TEXTURE),
        ...record('PSSetSamplers', 0, 1, SAMPLER),
    ]));
    draw(NEAR);
    // Behind what is drawn, and another colour: only the depth test keeps it from being seen.
    drawing.update(TINT, 0, bytesOf(Float32Array.of(1, 0, 0, 1)));
    draw(FAR);
    await drawing.present(BACK);
    drawing.make(OBJECT.STAGED, READ, 3, side, side, 1, 1, 1, DEPTHS, PLACE, 0);
    drawing.copyAll(READ, DEPTH_IMAGE);
    await drawing.landed(READ);
    return { shown, depths: new Uint32Array(memory.buffer, PLACE) };
}
