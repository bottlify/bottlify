/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// The reference device and the Rust compiler receive identical SM1 and SM2 bytecode.
import { edge, frame, record, word } from './d3d9-scenes.mjs';
import { END_TOKEN, OPCODE, REGISTER } from '../../modules/core/src/layers/graphics/d3d9/shader.js';

/** @param {number} type @param {number} n */
const dst = (type, n)=>0x800f0000 | (type & 7) << 28 | (type & 24) << 8 | n;
/** @param {number} type @param {number} n */
const src = (type, n)=>0x80e40000 | (type & 7) << 28 | (type & 24) << 8 | n;
/** @param {number} code @param {number} count */
const op = (code, count)=>code | count << 24;
const { INPUT, CONST, RASTOUT, ATTROUT, COLOROUT } = REGISTER;
const { DCL, MUL, ADD, M4x4 } = OPCODE;
const vs = Uint32Array.of(0xfffe0200,
    op(DCL, 2), 0x80000000, dst(INPUT, 0), op(DCL, 2), 0x8000000a, dst(INPUT, 1),
    op(M4x4, 3), dst(RASTOUT, 0), src(INPUT, 0), src(CONST, 0),
    op(MUL, 3), dst(ATTROUT, 0), src(INPUT, 1), src(CONST, 5), END_TOKEN);
/** @param {number} code @param {number} index */
const ps = (code, index)=>Uint32Array.of(0xffff0200, op(DCL, 2), 0x80000000, dst(INPUT, 0),
    op(code, 3), dst(COLOROUT, 0), src(INPUT, 0), src(CONST, index), END_TOKEN);
const vertexId = 0xff001001;
const pixelId = 0xff001002;
const alternate = 0xff001003;
/** @param {any} id */
const bindVertex = id=>record('SetVertexShader', id);
/** @param {any} id */
const bindPixel = id=>record('SetPixelShader', id);
/** @param {string} stage @param {number} first @param {...number} values */
const set = (stage, first, ...values)=>record('Set' + stage + 'ShaderConstantF',
    first, 1, values.length / 4, ...values.map(word));
/** @param {number} sx @param {number} x */
const matrix = (sx, x)=>set('Vertex', 0,
    sx, 0, 0, x, 0, 0.75, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
/** @param {...number} v */
const vertexColor = (...v)=>set('Vertex', 5, ...v);
/** @param {...number} v */
const pixelColor = (...v)=>set('Pixel', 2, ...v);
const geometry = [-1, -1, 0.5, 1, -1, 0.5, 0, 1, 0.5].map(word);
const draw = record('DrawPrimitiveUP', 4, 1, 1, 16,
    ...geometry.slice(0, 3), 0xffe06020, ...geometry.slice(3, 6), 0xff30d060,
    ...geometry.slice(6), 0xff4080f0);
const format = record('SetFVF', 0x42);
/** @param {any} device @param {string} name @param {Uint32Array} tokens */
function shader(device, name, tokens){
    /** @type {any} */
    const out = {};
    if (device[name](tokens, out) !== 0)
    {
        throw new Error('D3D9 refused ' + name);
    }
    return out.shader;
}
/** @param {any} device @param {any} rust */
export function stageScenes(device, rust){
    const vertex = shader(device, 'CreateVertexShader', vs);
    const multiply = shader(device, 'CreatePixelShader', ps(MUL, 2));
    const add = shader(device, 'CreatePixelShader', ps(ADD, 3));
    rust.createVertexShader(vertexId, vs, 0x42);
    rust.createPixelShader(pixelId, ps(MUL, 2));
    rust.createPixelShader(alternate, ps(ADD, 3));
    const legacy = Uint32Array.of(0xfffe0101,
        DCL, 0x80000000, dst(INPUT, 0), DCL, 0x8000000a, dst(INPUT, 1),
        M4x4, dst(RASTOUT, 0), src(INPUT, 0), src(CONST, 0),
        MUL, dst(ATTROUT, 0), src(INPUT, 1), src(CONST, 5), END_TOKEN);
    const pixel = Uint32Array.of(0xffff0101,
        MUL, dst(0, 0), src(INPUT, 0), src(CONST, 2), END_TOKEN);
    rust.createVertexShader(alternate + 1, legacy);
    rust.createPixelShader(alternate + 2, pixel);
    // The FVF can change while a shader is live, including fields it ignores.
    const padded = record('DrawPrimitiveUP', 4, 1, 1, 32,
        ...geometry.slice(0, 3), 0, 0, word(1), 0xffe06020, 0,
        ...geometry.slice(3, 6), 0, 0, word(1), 0xff30d060, 0,
        ...geometry.slice(6), 0, 0, word(1), 0xff4080f0, 0);
    const solid = Uint32Array.of(0xfffe0101, DCL, 0x80000000, dst(INPUT, 0),
        OPCODE.MOV, dst(RASTOUT, 0), src(INPUT, 0),
        OPCODE.MOV, dst(ATTROUT, 0), src(CONST, 0), END_TOKEN);
    rust.createVertexShader(alternate + 3, solid);
    const solidVS = shader(device, 'CreateVertexShader', solid);
    const legacyVS = shader(device, 'CreateVertexShader', legacy);
    const legacyPS = shader(device, 'CreatePixelShader', pixel);
    /**
     * Both devices receive the same descending range. The effective depth
     * interval is [0.75, 0.751]. Only the left triangle passes the midpoint.
     *
     * @param {any} programmable
     */
    const reverse = programmable=>{
        const name = 'reversed-depth-' + (programmable ? 'vs' : 'fixed');
        /** @param {number} x @param {number} z @param {number} color */
        const triangle = (x, z, color)=>record('DrawPrimitiveUP', 4, 1, 1, 16,
            ...[[x-0.4, -0.75], [x+0.4, -0.75], [x, 0.75]].flatMap(([a, b])=>
                [word(a), word(b), word(z), color]));
        const rows = [format,
            record('SetViewport', 1, 0, 0, edge, edge, word(0.75), word(0.25)),
            record('SetRenderState', 23, 4), record('Clear', 0, 0, 2, 0, word(0.7505), 0)];
        if (programmable)
        {
            rows.push(bindVertex(alternate+3), set('Vertex', 0, 0, 0.75, 1, 1));
        }
        rows.push(triangle(-0.5, 0.25, 0xffff0000), triangle(0.5, 0.75, 0xff00ff00));
        if (programmable)
        {
            rows.push(bindVertex(0));
        }
        return { ...frame(name, ...rows),
            ids: programmable ? [alternate+3, 0] : [],
            objects: programmable ? [solidVS, null] : [] };
    };
    return [
        { ...frame('vs-ps-constants', format, bindVertex(vertexId), bindPixel(pixelId),
            matrix(0.75, 0), vertexColor(1, 0.5, 1, 1), pixelColor(0.5, 1, 1, 1), draw),
        objects: [vertex, multiply], ids: [vertexId, pixelId] },
        frame('vs-ps-partial', format, matrix(0.375, -0.5), draw,
            set('Vertex', 0, 0.375, 0, 0, 0.5), pixelColor(1, 1, 0.25, 1), draw),
        { ...frame('ps-rebind-viewport', format, bindPixel(alternate),
            set('Pixel', 3, 0.125, 0, 0, 0), matrix(0.875, 0), draw,
            record('SetViewport', 1, 0, 0, 64, 64, 0, word(1)), bindPixel(pixelId),
            draw, bindPixel(0), bindVertex(0)), objects: [add, multiply, null, null],
        ids: [alternate, pixelId, 0, 0] },
        { ...frame('sm1-implicit-output', format, bindVertex(alternate + 1),
            bindPixel(alternate + 2),
            matrix(0.75, 0), vertexColor(1, 0.5, 1, 1), pixelColor(0.5, 1, 1, 1), draw,
            bindPixel(0), bindVertex(0)), objects: [legacyVS, legacyPS, null, null],
        ids: [alternate + 1, alternate + 2, 0, 0] },
        { ...frame('vs-only-fvf', record('SetFVF', 2), bindVertex(alternate + 3),
            set('Vertex', 0, 0.125, 0.625, 0.875, 1), draw,
            bindVertex(0)), objects: [solidVS, null], ids: [alternate + 3, 0] },
        { ...frame('shader-fvf-rebind', bindVertex(alternate + 1), bindPixel(alternate + 2),
            matrix(0.375, -0.5), format, draw, record('SetFVF', 0xd2),
            matrix(0.375, 0.5), padded, bindPixel(0), bindVertex(0)),
        objects: [legacyVS, legacyPS, null, null],
        ids: [alternate + 1, alternate + 2, 0, 0] },
        reverse(false), reverse(true),
    ];
}
