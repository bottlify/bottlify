/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The ways Direct3D 9 gives a draw its vertices, each drawn in one colour that only the right ones
 * have: of `d3d9-shader-kinds.mjs`'s page.
 */

import { FILE, from, to, writer }
    from '../../modules/core/src/layers/graphics/d3d9-core/shader-kinds.fixture.js';
import { record } from './d3d9-record.mjs';

const { v, t, oPos, o, oC } = FILE;
const MOV = 1, DCL = 31;
const TRIANGLES = 4, INDEX16 = 101;
/** D3DDECLTYPE and D3DDECLUSAGE. */
const FLOAT4 = 3, D3DCOLOR = 4, POSITION = 0, TEXCOORD = 5, POSITIONT = 9, COLOR = 10;
const [LAYOUT, SECOND, PIXEL] = [911, 912, 913];
const as = (/** @type {number} */ usage)=>[(0x80000000 | usage) >>> 0];
/** @param {number} kind @param {(op: ReturnType<typeof writer>) => number[][]} body */
const shader = (kind, body)=>Uint32Array.from([(kind << 16 | 0x200) >>> 0,
    ...body(writer({ major: 2 })).flat(), 0xffff]);
const VERTEX = shader(0xfffe, op=>[op(DCL, [as(POSITION), to(v, 0)]),
    op(DCL, [as(TEXCOORD), to(v, 1)]), op(MOV, [to(oPos, 0), from(v, 0)]),
    op(MOV, [to(o, 0), from(v, 1)])]);
const SHOWN = shader(0xffff, op=>[op(DCL, [as(0), to(t, 0)]), op(MOV, [to(oC, 0), from(t, 0)])]);
const words = (/** @type {number[]} */ values)=>[...new Uint32Array(Float32Array.from(values).buffer)];
/** A triangle over the whole target, in clip space and, `placed` already, in pixels. */
const CORNERS = [[-1, -1, 0.5, 1], [-1, 3, 0.5, 1], [3, -1, 0.5, 1]];
const PLACED = [[0, 0, 0.5, 1], [0, 16, 0.5, 1], [16, 0, 0.5, 1]];
/** What no vertex of the draw is. */
const ELSEWHERE = [9, 9, 9, 1], JUNK = [1, 0, 1, 1], WANT = [0.25, 0.5, 0.75, 0.5];
const BYTES = WANT.map(one=>Math.round(one * 255));
const COLOUR = (BYTES[3] << 24 | BYTES[0] << 16 | BYTES[1] << 8 | BYTES[2]) >>> 0;
/** D3DVERTEXELEMENT9 as two words: stream, offset, type, usage. @param {number[][]} elements */
const layout = elements=>new Uint8Array(Uint32Array.from(elements.flatMap(
    ([stream, offset, type, usage])=>[stream | offset << 16, type | usage << 16])).buffer);

/** A second stream of the colour, one vertex of junk before it. @param {any} probe
 * @param {number[]} values  a vertex's words @param {number[]} junk */
function second(probe, values, junk){
    const all = Uint32Array.from([junk, values, values, values].flat());
    probe.createVertexBuffer(SECOND, all.byteLength, 8, 0, 0);
    probe.lock(SECOND).set(new Uint8Array(all.buffer));
    probe.unlock(SECOND);
}

/** @param {(name: string, picture: import('./d3d9-shader-kinds-page.mjs').Picture) =>
 *     Promise<void>} shown */
export async function draws(shown){
    const rest = { vertex: VERTEX, vertices: CORNERS.map(()=>Array(32).fill(0)), want: BYTES };
    const up = (/** @type {number[][]} */ corners)=>record('DrawPrimitiveUP', TRIANGLES, 1, 1, 16,
        ...words(corners.flat()));
    // The first vertex is none of the draw's.
    const indexedUp = (/** @type {number[][]} */ corners)=>record('DrawIndexedPrimitiveUP', TRIANGLES,
        1, 3, 1, 1, INDEX16, 1, 16, 1 | 2 << 16, 3, ...words([ELSEWHERE, ...corners].flat()));
    for (const [how, draw, first] of /** @type {const} */ ([['DrawPrimitiveUP', up, 1],
        ['DrawIndexedPrimitiveUP', indexedUp, 0]]))
    {
        await shown(`${how} by a shader that reads a second stream`, { ...rest,
            draw: draw(CORNERS), make: probe=>{
                second(probe, words(WANT), words(JUNK));
                probe.createPixelShader(PIXEL, SHOWN);
                probe.createVertexDeclaration(LAYOUT, layout([[0, 0, FLOAT4, POSITION],
                    [1, 0, FLOAT4, TEXCOORD]]));
                return [record('SetPixelShader', PIXEL), record('SetVertexDeclaration', LAYOUT),
                    record('SetStreamSource', 1, SECOND, first * 16, 16)];
            } });
        await shown(`${how} by the fixed stages with a second stream`, { ...rest,
            draw: draw(PLACED), make: probe=>{
                second(probe, [COLOUR], [0xffff00ff]);
                probe.createVertexDeclaration(LAYOUT, layout([[0, 0, FLOAT4, POSITIONT],
                    [1, 0, D3DCOLOR, COLOR]]));
                return [record('SetPixelShader', 0), record('SetVertexShader', 0),
                    record('SetVertexDeclaration', LAYOUT),
                    record('SetStreamSource', 1, SECOND, first * 4, 4),
                    // The vertex's colour and alpha alone.
                    ...[[1, 2], [2, 0], [4, 2], [5, 0]].map(([state, value])=>
                        record('SetTextureStageState', 0, state, value))];
            } });
    }
}
