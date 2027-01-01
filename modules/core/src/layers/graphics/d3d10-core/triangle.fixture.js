/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program of Direct3D 10 drawn by the core in Rust from its first call to its last, on whatever
 * device it is given: the image cleared to red, a triangle below the diagonal whose green comes
 * out of a texture, a constant and its vertices' colour, and behind it a red one the depth test
 * hides. The gate of the picture is `tools/gates/d3d10-core-gate.mjs`.
 */

import { utf8 } from '../../../system/text.js';
import { D3D10_COMMANDS } from '../d3d10/commands.js';
import { SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import {
    assemble, cb, colouredVertexShader, dclConstantBuffer, dclInputPs, dclOutput, dclResource,
    dclSampler, dclTemps, mul, o, r, ret, s, sample, t, v,
} from '../d3d10/shader-fixtures.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from '../d3d10/sm4.js';
import { NAMES } from '../gpu-core/names.mjs';
import { OBJECT, createDrawing } from './drawing.mjs';

const [VERTEX, PIXEL, LAYOUT, NEAR, FAR, INDICES, TINT, TEXTURE, COLOUR, DEPTH, SAMPLER,
    IMAGE] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
/** DXGI_FORMAT_R32G32B32A32_FLOAT, R8G8B8A8_UNORM and R16_UINT; D3D10_BIND_VERTEX_BUFFER and its
 * like. */
const FLOATS = 2, RGBA = 28, SHORTS = 57;
const BIND = { VERTEX: 1, INDEX: 2, CONSTANT: 4 };
/** GPUTextureUsage's. */
const COPY_SRC = 1, DRAWN = 16;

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
 * @returns {Promise<any>} the texture it drew and showed
 */
export async function drawTriangle(module, device, side){
    /** @type {any} */
    let shown = null;
    const drawing = createDrawing(module, device, {
        say(detail){
            throw new Error(detail);
        },
        show: image=>{
            shown = image;
        },
    });
    const colour = device.createTexture({ format: 'rgba8unorm', size: [side, side],
        usage: DRAWN | COPY_SRC });
    const depth = device.createTexture({ format: 'depth24plus-stencil8', size: [side, side],
        usage: DRAWN });
    /** @param {number} number @param {any} of @param {number} id */
    const target = (number, of, id)=>drawing.make(OBJECT.TARGET, number,
        drawing.adopt(number, of.createView()), NAMES.format.indexOf(of.format), side, side, 1, 15,
        id, 0, 1, 0, 1, 0);
    target(COLOUR, colour, 1);
    target(DEPTH, depth, 2);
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
    /** @param {number} vertices */
    const draw = vertices=>[...record('IASetVertexBuffers', 0, 1, vertices, 32, 0),
        ...record('DrawIndexed', 3, 0, 0)];
    drawing.play(Uint32Array.from([
        ...record('OMSetRenderTargets', 1, DEPTH, COLOUR),
        ...record('RSSetViewports', 1, 0, 0, side, side, bits(0), bits(1)),
        ...record('ClearRenderTargetView', COLOUR, bits(1), bits(0), bits(0), bits(1)),
        ...record('ClearDepthStencilView', DEPTH, 3, bits(1), 0),
        ...record('VSSetShader', VERTEX), ...record('PSSetShader', PIXEL),
        ...record('IASetInputLayout', LAYOUT), ...record('IASetPrimitiveTopology', 4),
        ...record('IASetIndexBuffer', INDICES, SHORTS, 0),
        ...record('PSSetConstantBuffers', 0, 1, TINT),
        ...record('PSSetShaderResources', 0, 1, TEXTURE),
        ...record('PSSetSamplers', 0, 1, SAMPLER), ...draw(NEAR),
    ]));
    // Behind what is drawn, and another colour: only the depth test keeps it from being seen.
    drawing.update(TINT, 0, bytesOf(Float32Array.of(1, 0, 0, 1)));
    drawing.play(Uint32Array.from(draw(FAR)));
    await drawing.finish(drawing.adopt(COLOUR + 100, colour));
    return shown;
}
