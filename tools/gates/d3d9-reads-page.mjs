/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a texel of each format and a vertex of each type is read as, by the Direct3D 9 specification
 * (D3DFORMAT, D3DDECLTYPE): of `d3d9-shader-kinds.mjs`'s page. A channel a format has not is one,
 * but for the colour of an alpha alone, which is zero.
 */

import { FILE, from, to, writer }
    from '../../modules/core/src/layers/graphics/d3d9-core/shader-kinds.fixture.js';
import { record } from './d3d9-record.mjs';

const { r, v, t, oPos, o, oC, s } = FILE;
const MOV = 1, DCL = 31, TEXLD = 66;
const word = new DataView(new ArrayBuffer(4));
/** @param {number} value */
const half = value=>{
    word.setFloat32(0, value);
    const bits = word.getUint32(0);
    return bits >>> 16 & 0x8000 | (bits >>> 23 & 255) - 112 << 10 | bits >>> 13 & 1023;
};
/** @param {number[]} values */
const words = values=>[...new Uint8Array(Uint16Array.from(values).buffer)];
/** @param {number[]} values */
const dwords = values=>[...new Uint8Array(Uint32Array.from(values).buffer)];
/** @param {number[]} values */
const floats = values=>[...new Uint8Array(Float32Array.from(values).buffer)];
const fourcc = (/** @type {string} */ name)=>[...name].reduce((all, one, k)=>
    (all | one.charCodeAt(0) << 8 * k) >>> 0, 0);
const of = (/** @type {number} */ value, /** @type {number} */ most)=>value / most;
/** A block of one colour: both ends the same. */
const BLOCK = [...words([0x8410, 0x8410]), 0, 0, 0, 0];
const GREY = [of(16, 31), of(32, 63), of(16, 31)];
/** A BC4 half of one value. */
const flat = (/** @type {number} */ value)=>[value, value, 0, 0, 0, 0, 0, 0];

/** `[name, D3DFORMAT, a texel's bytes, rgba as read]`; a block's where it is 8 or 16 long of 4x4.
 * @type {[string, number, number[], number[], boolean?][]} */
const FORMATS = [
    ['A8R8G8B8', 21, [32, 64, 128, 192], [of(128, 255), of(64, 255), of(32, 255), of(192, 255)]],
    ['X8R8G8B8', 22, [32, 64, 128, 0], [of(128, 255), of(64, 255), of(32, 255), 1]],
    ['R5G6B5', 23, words([8 << 11 | 32 << 5 | 24]), [of(8, 31), of(32, 63), of(24, 31), 1]],
    ['X1R5G5B5', 24, words([8 << 10 | 16 << 5 | 24]), [of(8, 31), of(16, 31), of(24, 31), 1]],
    ['A1R5G5B5', 25, words([8 << 10 | 16 << 5 | 24]), [of(8, 31), of(16, 31), of(24, 31), 0]],
    ['A4R4G4B4', 26, words([0x3c84]), [of(12, 15), of(8, 15), of(4, 15), of(3, 15)]],
    ['X4R4G4B4', 30, words([0x0c84]), [of(12, 15), of(8, 15), of(4, 15), 1]],
    ['A8', 28, [96], [0, 0, 0, of(96, 255)]],
    ['A2R10G10B10', 35, dwords([(1 << 30 | 256 << 20 | 512 << 10 | 768) >>> 0]),
        [of(256, 1023), of(512, 1023), of(768, 1023), of(1, 3)]],
    ['L8', 50, [96], [of(96, 255), of(96, 255), of(96, 255), 1]],
    ['A8L8', 51, [96, 192], [of(96, 255), of(96, 255), of(96, 255), of(192, 255)]],
    ['A4L4', 52, [0xc4], [of(4, 15), of(4, 15), of(4, 15), of(12, 15)]],
    ['V8U8', 60, [32, 96], [of(32, 127), of(96, 127), 1, 1]],
    ['L6V5U5', 61, words([40 << 10 | 12 << 5 | 6]), [of(6, 15), of(12, 15), of(40, 63), 1]],
    ['Q8W8V8U8', 63, [32, 64, 96, 120], [of(32, 127), of(64, 127), of(96, 127), of(120, 127)]],
    ['L16', 81, words([0x6000]), [0.375, 0.375, 0.375, 1]],
    ['G16R16', 34, words([0x4000, 0xc000]), [0.25, 0.75, 1, 1]],
    ['A16B16G16R16', 36, words([0x2000, 0x4000, 0x8000, 0xc000]), [0.125, 0.25, 0.5, 0.75]],
    ['R16F', 111, words([half(0.25)]), [0.25, 1, 1, 1]],
    ['G16R16F', 112, words([0.25, 0.75].map(half)), [0.25, 0.75, 1, 1]],
    ['A16B16G16R16F', 113, words([0.125, 0.25, 0.5, 0.75].map(half)), [0.125, 0.25, 0.5, 0.75]],
    ['R32F', 114, floats([0.25]), [0.25, 1, 1, 1]],
    ['G32R32F', 115, floats([0.25, 0.75]), [0.25, 0.75, 1, 1]],
    ['A32B32G32R32F', 116, floats([0.125, 0.25, 0.5, 0.75]), [0.125, 0.25, 0.5, 0.75]],
    ['DXT1', fourcc('DXT1'), BLOCK, [...GREY, 1], true],
    ['DXT2', fourcc('DXT2'), [...Array(8).fill(0x66), ...BLOCK], [...GREY, of(6, 15)], true],
    ['DXT3', fourcc('DXT3'), [...Array(8).fill(0x66), ...BLOCK], [...GREY, of(6, 15)], true],
    ['DXT4', fourcc('DXT4'), [...flat(160), ...BLOCK], [...GREY, of(160, 255)], true],
    ['DXT5', fourcc('DXT5'), [...flat(160), ...BLOCK], [...GREY, of(160, 255)], true],
    ['ATI1', fourcc('ATI1'), flat(96), Array(4).fill(of(96, 255)), true],
    // Its first half is the second channel's.
    ['ATI2', fourcc('ATI2'), [...flat(96), ...flat(192)], [of(192, 255), of(96, 255), 1, 1], true],
];
/** What a target of each format is read as once (0.25, 0.5, 0.75, 0.5) was drawn into it, and how
 * near: one of few bits is kept in eight here, finer than it is, and A2R10G10B10's alpha too.
 * @type {[string, number, number[], number?][]} */
const TARGETS = [
    ['A8R8G8B8', 21, [0.25, 0.5, 0.75, 0.5]], ['X8R8G8B8', 22, [0.25, 0.5, 0.75, 1]],
    ['R5G6B5', 23, [of(8, 31), of(32, 63), of(23, 31), 1], 4],
    ['X1R5G5B5', 24, [of(8, 31), of(16, 31), of(23, 31), 1], 4],
    ['A1R5G5B5', 25, [of(8, 31), of(16, 31), of(23, 31), 1], 127],
    ['A4R4G4B4', 26, [of(4, 15), of(8, 15), of(11, 15), of(8, 15)], 8],
    ['A2R10G10B10', 35, [0.25, 0.5, 0.75, of(2, 3)], 43],
    ['G16R16', 34, [0.25, 0.5, 1, 1]], ['A16B16G16R16', 36, [0.25, 0.5, 0.75, 0.5]],
    ['R16F', 111, [0.25, 1, 1, 1]], ['G16R16F', 112, [0.25, 0.5, 1, 1]],
    ['A16B16G16R16F', 113, [0.25, 0.5, 0.75, 0.5]], ['R32F', 114, [0.25, 1, 1, 1]],
    ['G32R32F', 115, [0.25, 0.5, 1, 1]], ['A32B32G32R32F', 116, [0.25, 0.5, 0.75, 0.5]],
];
/** `[name, D3DDECLTYPE, bytes, as v# has them]`, each below one so that a pixel shows it. UDEC3 and
 * DEC3N are no types of the device's (`DeclTypes`).
 * @type {[string, number, number[], number[]][]} */
const TYPES = [
    ['FLOAT1', 0, floats([0.25]), [0.25, 0, 0, 1]],
    ['FLOAT2', 1, floats([0.25, 0.5]), [0.25, 0.5, 0, 1]],
    ['FLOAT3', 2, floats([0.25, 0.5, 0.75]), [0.25, 0.5, 0.75, 1]],
    ['FLOAT4', 3, floats([0.25, 0.5, 0.75, 0.125]), [0.25, 0.5, 0.75, 0.125]],
    ['D3DCOLOR', 4, [32, 64, 128, 192], [of(128, 255), of(64, 255), of(32, 255), of(192, 255)]],
    ['UBYTE4', 5, [1, 0, 1, 0], [1, 0, 1, 0]],
    ['SHORT2', 6, words([1, 0]), [1, 0, 0, 1]],
    ['SHORT4', 7, words([0, 1, 0, 1]), [0, 1, 0, 1]],
    ['UBYTE4N', 8, [32, 64, 128, 192], [of(32, 255), of(64, 255), of(128, 255), of(192, 255)]],
    ['SHORT2N', 9, words([0x2000, 0x4000]), [0.25, 0.5, 0, 1]],
    ['SHORT4N', 10, words([0x1000, 0x2000, 0x4000, 0x6000]), [0.125, 0.25, 0.5, 0.75]],
    ['USHORT2N', 11, words([0x4000, 0x8000]), [0.25, 0.5, 0, 1]],
    ['USHORT4N', 12, words([0x2000, 0x4000, 0x8000, 0xc000]), [0.125, 0.25, 0.5, 0.75]],
    ['FLOAT16_2', 15, words([0.25, 0.5].map(half)), [0.25, 0.5, 0, 1]],
    ['FLOAT16_4', 16, words([0.25, 0.5, 0.75, 0.125].map(half)), [0.25, 0.5, 0.75, 0.125]],
    ['one the declaration has not', -1, [], [0, 0, 0, 1]],
];

/** @param {'vs' | 'ps'} kind @param {number} major @param {number} minor
 * @param {(op: ReturnType<typeof writer>) => number[][]} body */
const shader = (kind, major, minor, body)=>Uint32Array.from([
    ((kind === 'vs' ? 0xfffe : 0xffff) << 16 | major << 8 | minor) >>> 0,
    ...body(writer({ major })).flat(), 0xffff]);
const as = (/** @type {number} */ usage)=>[(0x80000000 | usage) >>> 0];
const VERTEX = shader('vs', 2, 0, op=>[op(DCL, [as(0), to(v, 0)]), op(DCL, [as(5), to(v, 1)]),
    op(MOV, [to(oPos, 0), from(v, 0)]), op(MOV, [to(o, 0), from(v, 1)])]);
/** How a program reads a texture: by the fixed stages, and by a shader of each way to say its kind.
 * @type {[string, (kind: number) => Uint32Array | null][]} */
const READERS = [
    ['the fixed stages', ()=>null],
    ['ps_1_1', ()=>shader('ps', 1, 1, op=>[op(TEXLD, [to(t, 0)]),
        op(MOV, [to(r, 0), from(t, 0)])])],
    ['ps_1_4', ()=>shader('ps', 1, 4, op=>[op(TEXLD, [to(r, 0), from(t, 0)])])],
    ['ps_2_0', kind=>shader('ps', 2, 0, op=>[op(DCL, [as(0), to(t, 0)]),
        op(DCL, [[(0x80000000 | kind << 27) >>> 0], to(s, 0)]),
        op(TEXLD, [to(r, 0), from(t, 0), from(s, 0)]), op(MOV, [to(oC, 0), from(r, 0)])])],
];
/** The red read, in every colour. @param {number} control  1 divides by the fourth, `texldp` */
const shade = (control = 0)=>()=>shader('ps', 2, 0, op=>[
    op(81, [to(FILE.c, 9), Array(4).fill(dwordOf(1))]), op(DCL, [as(0), to(t, 0)]),
    op(DCL, [[0x90000000], to(s, 0)]), op(TEXLD, [to(r, 0), from(t, 0), from(s, 0)], control),
    op(MOV, [to(r, 1), from(r, 0, 0)]), op(MOV, [to(r, 1, 8), from(FILE.c, 9)]),
    op(MOV, [to(oC, 0), from(r, 1)])]);
const INTZ = fourcc('INTZ');
/** @type {[string, number][]} */
const DEPTHS = [['INTZ', INTZ], ['D24S8', 75], ['D24X8', 77], ['D16', 80]];
/** `[name, its pixel shader, what the coordinates are times, whether the alpha read is shown]`: a
 * shadow's is the same as its colour on every GPU but the oldest.
 * @type {[string, (kind: number) => Uint32Array | null, number, boolean?][]} */
const DEPTH_READERS = [['ps_2_0', shade(), 1], ['texldp', shade(1), 2]];
const SHADOW_READERS = [...READERS.map(([name, pixel])=>
    /** @type {typeof DEPTH_READERS[0]} */ ([name, pixel, 1, true])), ...DEPTH_READERS];
const SHOWN = shader('ps', 2, 0, op=>[op(DCL, [as(0), to(t, 0)]),
    op(MOV, [to(oC, 0), from(t, 0)])]);
/** Towards the middle of a face, a slice and a texel alike. */
const TOWARDS = [0.5, 0.25, 0.25, 1];
const KINDS = /** @type {const} */ ([[2, 'flat'], [3, 'cube'], [4, 'volume']]);

const bytesOf = (/** @type {number[]} */ want)=>want.map(one=>Math.round(one * 255));

/**
 * Each, as the GPU draws it.
 *
 * @param {(name: string, picture: import('./d3d9-shader-kinds-page.mjs').Picture) =>
 *     Promise<void>} shown
 */
export async function reads(shown){
    const places = [[-1, -1], [-1, 3], [3, -1]].map(([x, y])=>floats([x, y, 0.5, 1]));
    for (const [format, id, texel, want, block] of FORMATS)
    {
        for (const [kind, called] of KINDS)
        {
            // A volume in blocks is none of the device's (`CheckDeviceFormat`).
            for (const [reader, pixel] of block && kind === 4 ? [] : READERS)
            {
                await shown(`${format}, ${called}, by ${reader}`, { vertex: VERTEX,
                    vertices: places.map(at=>[...at, ...floats(TOWARDS)]), want: bytesOf(want),
                    make: probe=>bound(probe, { id, texel, kind, block: block === true,
                        tokens: pixel(kind) }) });
            }
        }
    }
    for (const [format, id, want, near] of TARGETS)
    {
        // A volume is no target.
        for (const [kind, called] of KINDS.slice(0, 2))
        {
            for (const way of /** @type {const} */ (['drawn into', 'cleared']))
            {
                for (const [reader, pixel] of READERS)
                {
                    await shown(`${format}, ${called}, ${way}, by ${reader}`, { vertex: VERTEX,
                        vertices: places.map(at=>[...at, ...floats(TOWARDS)]), want: bytesOf(want),
                        near, make: probe=>target(probe, { id, kind, drawn: way === 'drawn into',
                            tokens: pixel(kind) }) });
                }
            }
        }
    }
    for (const [format, id] of DEPTHS)
    {
        for (const way of /** @type {const} */ (['drawn into', 'cleared']))
        {
            // INTZ is read as the depth itself; any other as whether the third coordinate is no
            // farther than it, which is how a shadow is drawn.
            for (const [asked, lit] of id === INTZ ? [[0, 0.5]] : [[0.25, 1], [0.75, 0]])
            {
                for (const [reader, pixel, by, whole]
                    of id === INTZ ? DEPTH_READERS : SHADOW_READERS)
                {
                    const at4 = [0.5, 0.25, asked, 1].map(one=>one * by);
                    await shown(`${format}, ${way}, ${asked} asked of 0.5, by ${reader}`, {
                        vertex: VERTEX, vertices: places.map(at=>[...at, ...floats(at4)]),
                        want: bytesOf([lit, lit, lit, whole ? lit : 1]),
                        make: probe=>depth(probe, { id, drawn: way === 'drawn into',
                            tokens: pixel(2) }) });
                }
            }
        }
    }
    for (const [name, type, bytes, want] of TYPES)
    {
        await shown(`a vertex's ${name}`, { vertex: VERTEX, type, want: bytesOf(want),
            vertices: places.map(at=>[...at, ...bytes, ...Array(16 - bytes.length).fill(0)]),
            make: probe=>{
                probe.createPixelShader(3, SHOWN);
                return [record('SetPixelShader', 3)];
            } });
    }
}

/** Depth of 0.5 in a texture, by the draw's own triangle or by Clear, and then read.
 * @param {any} probe @param {{ id: number, drawn: boolean, tokens: Uint32Array | null }} one */
function depth(probe, { id, drawn, tokens }){
    const [BACK, DEPTH, FACE, ZENABLE, ZWRITE, ZFUNC] = [50, 51, 60, 7, 14, 23];
    probe.setDefaultSurfaces(BACK, DEPTH);
    probe.createTexture(1, 4, 4, 1, 2, id, 0);
    probe.getSurfaceLevel(FACE, 1, 0);
    probe.createPixelShader(4, PAINT);
    return [record('SetDepthStencilSurface', FACE),
        record('Clear', 0, 0, 2, 0, dwordOf(drawn ? 1 : 0.5), 0),
        ...drawn ? [record('SetRenderState', ZENABLE, 1), record('SetRenderState', ZWRITE, 1),
            record('SetRenderState', ZFUNC, 4), record('SetPixelShader', 4),
            record('DrawPrimitive', 4, 0, 1), record('SetRenderState', ZENABLE, 0)] : [],
        record('SetDepthStencilSurface', DEPTH), ...binding(probe, tokens)];
}
/** ps_2_0: mov oC0, c0. */
const PAINT = shader('ps', 2, 0, op=>[op(MOV, [to(oC, 0), from(FILE.c, 0)])]);
/**
 * A texture that is a target first, each of its faces, and then is read.
 *
 * @param {any} probe @param {{ id: number, kind: 2 | 3 | 4, drawn: boolean,
 *     tokens: Uint32Array | null }} one
 */
function target(probe, { id, kind, drawn, tokens }){
    const [BACK, DEPTH, FACE, edge, RENDERED] = [50, 51, 60, 4, 1];
    probe.setDefaultSurfaces(BACK, DEPTH);
    kind === 3 ? probe.createCubeTexture(1, edge, 1, RENDERED, id, 0)
        : probe.createTexture(1, edge, edge, 1, RENDERED, id, 0);
    const faces = kind === 3 ? 6 : 1;
    for (let face = 0; face < faces; face++)
    {
        probe.getSurfaceLevel(FACE + face, 1, 0, face);
    }
    probe.createPixelShader(4, PAINT);
    const colour = [0.25, 0.5, 0.75, 0.5].map(one=>dwordOf(one));
    return [record('SetPixelShader', 4), record('SetPixelShaderConstantF', 0, 0, 1, ...colour),
        ...Array.from({ length: faces }, (_, face)=>[record('SetRenderTarget', 0, FACE + face),
            drawn ? record('DrawPrimitive', 4, 0, 1)
                : record('Clear', 0, 0, 1, 0x804080bf, dwordOf(1), 0)]).flat(),
        record('SetRenderTarget', 0, BACK), ...binding(probe, tokens)];
}
/** @param {number} value */
function dwordOf(value){
    word.setFloat32(0, value);
    return word.getUint32(0);
}

/**
 * Makes a texture of one texel over and over, and answers what binds it.
 *
 * @param {any} probe @param {{ id: number, texel: number[], kind: 2 | 3 | 4, block: boolean,
 *     tokens: Uint32Array | null }} one
 */
function bound(probe, { id, texel, kind, block, tokens }){
    const edge = 4, across = block ? 1 : edge, pitch = texel.length * across;
    const level = Uint8Array.from({ length: pitch * across * (kind === 4 ? edge : 1) },
        (_, k)=>texel[k % texel.length]);
    ({ 2: ()=>probe.createTexture(1, edge, edge, 1, 0, id, 1),
        3: ()=>probe.createCubeTexture(1, edge, 1, 0, id, 1),
        4: ()=>probe.createVolumeTexture(1, edge, edge, edge, 1, 0, id, 1) })[kind]();
    for (let face = 0; face < (kind === 3 ? 6 : 1); face++)
    {
        probe.uploadTexture(1, 0, level, pitch, face, pitch * across);
    }
    return binding(probe, tokens);
}
/** Texture 1 read at stage 0 by a program, or by the fixed stages. @param {any} probe
 * @param {Uint32Array | null} tokens */
function binding(probe, tokens){
    tokens && probe.createPixelShader(3, tokens);
    return [record('SetPixelShader', tokens ? 3 : 0), record('SetTexture', 0, 1),
        // The texture's colour and alpha alone, and no stage past it.
        ...[[1, 2], [2, 2], [4, 2], [5, 2]].map(([state, value])=>
            record('SetTextureStageState', 0, state, value)),
        record('SetTextureStageState', 1, 1, 1)];
}
