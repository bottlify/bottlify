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
/** oD#, which the kinds of shaders have by their colours alone. */
const ATTROUT = 5;
const TRIANGLES = 4, INDEX16 = 101;
/** D3DDECLTYPE and D3DDECLUSAGE. */
const FLOAT4 = 3, D3DCOLOR = 4, UBYTE4N = 8, SHORT2N = 9, SHORT4N = 10,
    USHORT2N = 11, USHORT4N = 12, FLOAT16_2 = 15, FLOAT16_4 = 16, NORMAL = 3,
    POSITION = 0, TEXCOORD = 5, POSITIONT = 9, COLOR = 10;
const [LAYOUT, SECOND, PIXEL, LIT] = [911, 912, 913, 914];
const as = (/** @type {number} */ usage)=>[(0x80000000 | usage) >>> 0];
/** @param {number} kind @param {(op: ReturnType<typeof writer>) => number[][]} body */
const shader = (kind, body)=>Uint32Array.from([(kind << 16 | 0x200) >>> 0,
    ...body(writer({ major: 2 })).flat(), 0xffff]);
const VERTEX = shader(0xfffe, op=>[op(DCL, [as(POSITION), to(v, 0)]),
    op(DCL, [as(TEXCOORD), to(v, 1)]), op(MOV, [to(oPos, 0), from(v, 0)]),
    op(MOV, [to(o, 0), from(v, 1)])]);
const SHOWN = shader(0xffff, op=>[op(DCL, [as(0), to(t, 0)]), op(MOV, [to(oC, 0), from(t, 0)])]);
const words = (/** @type {number[]} */ values)=>
    [...new Uint32Array(Float32Array.from(values).buffer)];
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

/** The fixed stages show the vertex's colour and alpha alone. */
const VERTEX_COLOUR = [[1, 2], [2, 0], [4, 2], [5, 0]].map(([state, value])=>
    record('SetTextureStageState', 0, state, value));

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
                    ...VERTEX_COLOUR];
            } });
    }
    // D3DFVF_XYZW and XYZRHW, each with a colour: no declaration is set.
    const XYZW_COLOUR = 0x4042, PLACED_COLOUR = 0x44, POINTS = 1;
    const coloured = (/** @type {number[][]} */ corners)=>corners.flatMap(one=>[...words(one), COLOUR]);
    await shown('a vertex shader over SetFVF, by the fixed stages', { ...rest,
        draw: record('DrawPrimitiveUP', TRIANGLES, 1, 1, 20, ...coloured(CORNERS)), make: probe=>{
            probe.createVertexShader(LIT, shader(0xfffe, op=>[op(DCL, [as(POSITION), to(v, 0)]),
                op(DCL, [as(COLOR), to(v, 1)]), op(MOV, [to(oPos, 0), from(v, 0)]),
                op(MOV, [to(ATTROUT, 0), from(v, 1)])]));
            return [record('SetPixelShader', 0), record('SetFVF', XYZW_COLOUR),
                record('SetVertexShader', LIT), ...VERTEX_COLOUR];
        } });
    for (const [how, bind] of /** @type {[string, (probe: any) => number[]][]} */ ([
        ['SetFVF', ()=>record('SetFVF', PLACED_COLOUR)],
        ['a declaration', probe=>{
            probe.createVertexDeclaration(LAYOUT, layout([[0, 0, FLOAT4, POSITIONT],
                [0, 16, D3DCOLOR, COLOR]]));
            return record('SetVertexDeclaration', LAYOUT);
        }],
        ['a declaration no FVF is', probe=>{
            probe.createVertexDeclaration(LAYOUT, layout([[0, 0, FLOAT4, POSITIONT],
                [0, 16, D3DCOLOR, COLOR], [0, 16, UBYTE4N, TEXCOORD | 3 << 8]]));
            return record('SetVertexDeclaration', LAYOUT);
        }]]))
    {
        for (const [pixels, tokens] of /** @type {[string, Uint32Array | null][]} */ ([
            ['a pixel shader', shader(0xffff, op=>[op(DCL, [as(0), to(v, 0)]),
                op(MOV, [to(oC, 0), from(v, 0)])])], ['the fixed stages', null]]))
        {
            // D3DRS_POINTSIZE, and D3DRS_POINTSPRITEENABLE, under which a colour stays as it is.
            for (const [size, sprite] of [[1, 0], [3, 0], [3, 1]])
            {
                await shown(`a point of ${size} by ${how}, by ${pixels}${
                    sprite ? ', a sprite' : ''}`, { ...rest,
                    // The pixel looked at is the second of the second row.
                    draw: record('DrawPrimitiveUP', POINTS, 1, 1, 20,
                        ...coloured([[1, 1, 0.5, 1]])),
                    make: probe=>{
                        tokens && probe.createPixelShader(PIXEL, tokens);
                        return [record('SetPixelShader', tokens ? PIXEL : 0),
                            record('SetVertexShader', 0), bind(probe), ...VERTEX_COLOUR,
                            record('SetRenderState', 154, ...words([size])),
                            record('SetRenderState', 156, sprite)];
                    } });
            }
        }
    }
    // Declarations no FVF describes, by the fixed stages: one more set of coordinates, an order of
    // its own, a type no FVF has.
    const ODD = { 'coordinates of set 3 alone': [[0, 0, FLOAT4], [0, 16, D3DCOLOR, COLOR],
        [0, 16, UBYTE4N, TEXCOORD | 3 << 8]], 'the colour first': [[0, 4, FLOAT4],
        [0, 0, D3DCOLOR, COLOR]], 'a colour of four bytes': [[0, 0, FLOAT4],
        [0, 16, UBYTE4N, COLOR]] };
    for (const [what, elements] of Object.entries(ODD))
    {
        for (const [usage, corners] of /** @type {[number, number[][]][]} */ ([
            [POSITIONT, PLACED], [POSITION, CORNERS]]))
        {
            const colour = what === 'a colour of four bytes'
                ? (BYTES[3] << 24 | BYTES[2] << 16 | BYTES[1] << 8 | BYTES[0]) >>> 0 : COLOUR;
            const all = corners.flatMap(one=>(what === 'the colour first'
                ? [colour, ...words(one)] : [...words(one), colour]));
            await shown(`the fixed stages over ${what}, ${
                usage === POSITION ? 'to be placed' : 'placed'}`, { ...rest,
                draw: record('DrawPrimitiveUP', TRIANGLES, 1, 1, 20, ...all), make: probe=>{
                    probe.createVertexDeclaration(LAYOUT, layout(elements.map(
                        ([stream, offset, type, used = usage])=>[stream, offset, type, used])));
                    return [record('SetPixelShader', 0), record('SetVertexShader', 0),
                        record('SetVertexDeclaration', LAYOUT), record('SetRenderState', 137, 0),
                        ...VERTEX_COLOUR];
                } });
        }
    }
    // What picks the second of four texels: 0.375 of each type, by coordinates of set 3, and by a
    // normal as the camera has it (D3DTSS_TCI_CAMERASPACENORMAL).
    const SIGNED = 12288, UNSIGNED = 24576, HALF = 0x3600;
    const TEXELS = [0xffff00ff, COLOUR, 0xff00ff00, 0xffffffff];
    for (const [name, type, word] of /** @type {[string, number, number][]} */ ([
        ['FLOAT4', FLOAT4, words([0.375])[0]], ['UBYTE4N', UBYTE4N, 96],
        ['SHORT2N', SHORT2N, SIGNED], ['SHORT4N', SHORT4N, SIGNED],
        ['USHORT2N', USHORT2N, UNSIGNED], ['USHORT4N', USHORT4N, UNSIGNED],
        ['FLOAT16_2', FLOAT16_2, HALF], ['FLOAT16_4', FLOAT16_4, HALF]]))
    {
        for (const [what, usage, index] of /** @type {[string, number, number][]} */ ([
            ['coordinates', TEXCOORD | 3 << 8, 3], ['a normal', NORMAL, 0x10000]]))
        {
            // A normal has three components.
            if (usage === NORMAL && [SHORT2N, USHORT2N, FLOAT16_2].includes(type))
            {
                continue;
            }
            await shown(`the fixed stages by ${what} of ${name}`, { ...rest,
                draw: record('DrawPrimitiveUP', TRIANGLES, 1, 1, 32,
                    ...CORNERS.flatMap(one=>[...words(one), word, 0, 0, 0])), make: probe=>{
                    probe.createTexture(1, 4, 1, 1, 0, 21, 1);
                    probe.uploadTexture(1, 0,
                        new Uint8Array(Uint32Array.from(TEXELS).buffer), 16, 0);
                    probe.createVertexDeclaration(LAYOUT, layout([[0, 0, FLOAT4, POSITION],
                        [0, 16, type, usage]]));
                    return [record('SetPixelShader', 0), record('SetVertexShader', 0),
                        record('SetVertexDeclaration', LAYOUT), record('SetRenderState', 137, 0),
                        record('SetTexture', 0, 1),
                        ...[[1, 2], [2, 2], [4, 2], [5, 2], [11, index]].map(([state, value])=>
                            record('SetTextureStageState', 0, state, value))];
                } });
        }
    }
    // D3DSTREAMSOURCE_INDEXEDDATA and INSTANCEDATA: a second stream by the index or the instance.
    const INDEXED = 0x40000000, INSTANCE = 0x80000000, PLACES = 915, INDICES = 916;
    for (const [what, first, other] of /** @type {[string, number, number][]} */ ([
        ['by the index alike', 1, 1], ['said to be by the index', (INDEXED | 1) >>> 0,
            (INDEXED | 1) >>> 0], ['so said of the second alone', 1, (INDEXED | 1) >>> 0],
        ['by the instance', (INDEXED | 2) >>> 0, (INSTANCE | 1) >>> 0]]))
    {
        await shown(`a second stream ${what}`, { ...rest,
            draw: record('DrawIndexedPrimitive', TRIANGLES, 0, 0, 3, 0, 1), make: probe=>{
                second(probe, words(WANT), words(JUNK));
                const places = Float32Array.from(CORNERS.flat());
                probe.createVertexBuffer(PLACES, places.byteLength, 8, 0, 0);
                probe.lock(PLACES).set(new Uint8Array(places.buffer));
                probe.unlock(PLACES);
                probe.createIndexBuffer(INDICES, 8, 0, INDEX16, 0);
                probe.lock(INDICES).set(new Uint8Array(Uint16Array.of(0, 1, 2, 0).buffer));
                probe.unlock(INDICES);
                probe.createPixelShader(PIXEL, SHOWN);
                probe.createVertexDeclaration(LAYOUT, layout([[0, 0, FLOAT4, POSITION],
                    [1, 0, FLOAT4, TEXCOORD]]));
                return [record('SetPixelShader', PIXEL), record('SetVertexDeclaration', LAYOUT),
                    record('SetStreamSource', 0, PLACES, 0, 16), record('SetIndices', INDICES),
                    record('SetStreamSource', 1, SECOND, 16, 16),
                    record('SetStreamSourceFreq', 0, first),
                    record('SetStreamSourceFreq', 1, other)];
            } });
    }
    // A format with no alpha is read as one in it, whatever was copied there: StretchRect of a
    // target with an alpha of its own, as it is, scaled, and into a part.
    const [HALF_RED, FROM, INTO, FACES] = [0x80ff0000, 921, 922, 923];
    for (const [format, id] of /** @type {[string, number][]} */ ([['X8R8G8B8', 22],
        ['R5G6B5', 23], ['X1R5G5B5', 24]]))
    {
        for (const [how, size, part] of /** @type {[string, number, number[]][]} */ ([
            ['whole', 4, []], ['scaled', 8, []], ['in part', 4, [0, 0, 2, 2, 0, 0, 2, 2]]]))
        {
            await shown(`${format} copied into from A8R8G8B8, ${how}`, { ...rest,
                want: [255, 0, 0, 255], draw: record('DrawPrimitiveUP', TRIANGLES, 1, 1, 16,
                    ...words(PLACED.flat())), make: probe=>{
                    probe.setDefaultSurfaces(FACES, FACES + 1);
                    probe.createRenderTarget(FROM, size, size, 21);
                    probe.createTexture(1, 4, 4, 1, 1, id, 0);
                    probe.getSurfaceLevel(INTO, 1, 0);
                    return [record('SetRenderTarget', 0, FROM),
                        record('Clear', 0, 0, 1, HALF_RED, ...words([1]), 0),
                        record('StretchRect', FROM, +!!part.length, INTO, +!!part.length, 1,
                            ...part),
                        record('SetRenderTarget', 0, FACES), record('SetPixelShader', 0),
                        record('SetVertexShader', 0), record('SetFVF', 4),
                        record('SetTexture', 0, 1),
                        ...[[1, 2], [2, 2], [4, 2], [5, 2]].map(([state, value])=>
                            record('SetTextureStageState', 0, state, value))];
                } });
        }
    }
    for (const [format, id] of /** @type {[string, number][]} */ ([['X8R8G8B8', 22],
        ['R5G6B5', 23], ['X1R5G5B5', 24]]))
    {
        for (const [how, area] of /** @type {[string, number[] | null][]} */ ([['whole', null],
            ['in part', [0, 0, 3, 3]]]))
        {
            await shown(`${format} filled by ColorFill with no alpha, ${how}`, { ...rest,
                want: [255, 0, 0, 255], draw: record('DrawPrimitiveUP', TRIANGLES, 1, 1, 16,
                    ...words(PLACED.flat())), make: probe=>{
                    probe.createTexture(1, 4, 4, 1, 1, id, 0);
                    probe.getSurfaceLevel(INTO, 1, 0);
                    probe.colorFill(INTO, area, 0x00ff0000);
                    return [record('SetPixelShader', 0), record('SetVertexShader', 0),
                        record('SetFVF', 4), record('SetTexture', 0, 1),
                        ...[[1, 2], [2, 2], [4, 2], [5, 2]].map(([state, value])=>
                            record('SetTextureStageState', 0, state, value))];
                } });
        }
    }
    // The back buffer is a target as well: a frame copied out of it to be worked on, and the
    // alpha it is read with drawn as a colour.
    for (const [back, kept, format, id] of /** @type {[string, number, string, number][]} */ ([
        ['A8R8G8B8', 21, 'X8R8G8B8', 22], ['X8R8G8B8', 22, 'X8R8G8B8', 22],
        ['X8R8G8B8', 22, 'A8R8G8B8', 21],
        ['A8R8G8B8', 21, 'A8R8G8B8', 21]]))
    {
        for (const [how, edge] of /** @type {[string, number][]} */ ([['whole', 4], ['scaled', 8]]))
        {
            // Of one with no alpha nothing but the draw says so: the frame is not cleared.
            await shown(`a back buffer of ${back} copied into ${format}, ${how}`, { ...rest,
                first: kept === 21 ? record('Clear', 0, 0, 1, HALF_RED, ...words([1]), 0) : [],
                want: id === 21 && kept === 21 ? [128, 128, 128, 128] : [255, 255, 255, 255],
                draw: record('DrawPrimitiveUP', TRIANGLES, 1, 1, 16, ...words(PLACED.flat())),
                make: probe=>{
                    probe.setDefaultSurfaces(FACES, FACES + 1, kept);
                    probe.createTexture(1, edge, edge, 1, 1, id, 0);
                    probe.getSurfaceLevel(INTO, 1, 0);
                    return [record('StretchRect', FACES, 0, INTO, 0, 1),
                        record('SetPixelShader', 0), record('SetVertexShader', 0),
                        record('SetFVF', 4), record('SetTexture', 0, 1),
                        ...[[1, 2], [2, 2 | 0x20], [4, 2], [5, 2]].map(([state, value])=>
                            record('SetTextureStageState', 0, state, value))];
                } });
        }
    }
    await shown('a back buffer of X8R8G8B8 filled by ColorFill, copied into A8R8G8B8', { ...rest,
        want: [255, 255, 255, 255],
        draw: record('DrawPrimitiveUP', TRIANGLES, 1, 1, 16, ...words(PLACED.flat())),
        make: probe=>{
            probe.setDefaultSurfaces(FACES, FACES + 1, 22);
            probe.createTexture(1, 4, 4, 1, 1, 21, 0);
            probe.getSurfaceLevel(INTO, 1, 0);
            probe.colorFill(FACES, null, 0x00ff0000);
            return [record('StretchRect', FACES, 0, INTO, 0, 1), record('SetPixelShader', 0),
                record('SetVertexShader', 0), record('SetFVF', 4), record('SetTexture', 0, 1),
                ...[[1, 2], [2, 2 | 0x20], [4, 2], [5, 2]].map(([state, value])=>
                    record('SetTextureStageState', 0, state, value))];
        }, first: [] });
}
