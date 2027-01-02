/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Seeded random Direct3D 9 shaders, each with what the reference machine says
 * it computes and the WGSL the translator makes of it -- the two sides of the
 * shader gate (`shader-gate.mjs`), which runs the WGSL on a real GPU and
 * compares.
 *
 * A program is grown an instruction at a time and every candidate is put
 * through the assembler's validation, so what comes out is a shader the
 * version allows; one the version refuses is simply not taken. Every
 * temporary is written in full before anything reads it, because the
 * reference machine refuses an unwritten read rather than guessing.
 */

import { assemble, execute } from '../../modules/core/src/layers/win32/d3dx9/d3d9-machine.fixture.js';
import {
    D3DFMT, FORMAT_INFO,
} from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { fromHalf, toHalf } from '../../modules/core/src/system/floats.js';
import { D3DTADDRESS, D3DTEXF } from '../../modules/core/src/layers/graphics/d3d8/constants.js';
import { D3DSAMP } from '../../modules/core/src/layers/graphics/d3d9/samplerstates.js';

/** @param {number} seed */
export function generator(seed){
    let state = seed >>> 0;
    return ()=>{
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** @template T @param {() => number} next @param {readonly T[]} list @returns {T} */
const pick = (next, list)=>list[Math.floor(next() * list.length)];

/** @param {() => number} next @param {number} low @param {number} high */
const between = (next, low, high)=>Math.fround(low + next() * (high - low));

/** What a sampler's 1x1 texture holds: bytes, so the GPU and the machine read the same number. */
export const SAMPLER_BYTES = [[64, 128, 192, 255], [255, 32, 96, 160], [16, 240, 128, 8],
    [200, 100, 50, 25]];

/** The format each sampler's texture may be: four channels of bytes, or a wide one of one or two
 * channels, whose missing ones Direct3D reads as one. */
const SAMPLER_FORMATS = [D3DFMT.A8R8G8B8, D3DFMT.R16F, D3DFMT.G16R16F];

/**
 * @typedef {Object} SamplerTexel
 * @property {number} format     D3DFMT of the texture.
 * @property {number} size       Its width and height.
 * @property {number[][]} levels  Each level's texels, as the program writes them.
 * @property {'2d' | 'cube' | 'volume'} [dimension]  Flat where none is given; a cube's faces,
 *     one colour each, and a volume's layers are its `levels` of one.
 * @property {[number, number][]} states  What its sampler is set to: D3DSAMP and the value.
 * @property {number[]} [values]  What Direct3D reads of a texture of one colour.
 * @property {number[][]} [colours]  A 'lod' profile's: each level's one colour.
 * @property {number} [lodBias]
 * @property {number[]} [image]  An address profile's: its one level, texel by texel, red first.
 * @property {number[]} [modes]  An address profile's: D3DTADDRESS of u and v.
 * @property {number} [border]   An address profile's: D3DSAMP_BORDERCOLOR, a D3DCOLOR.
 */

/** Red, green, blue and alpha as D3DFMT_A8R8G8B8 lays them. @param {number[]} bytes */
const argb = bytes=>bytes.map((_, at)=>bytes[(at & ~3) + [2, 1, 0, 3][at & 3]]);

/**
 * Each sampler's texture for a case, by sampler number. Drawn from a generator
 * of its own, so a seed's program is the one it always was.
 *
 * @param {number} seed
 * @returns {SamplerTexel[]}
 */
export function samplerTexels(seed){
    const next = generator(seed ^ 0x2f6b9c4d);
    return Array.from({ length: SAMPLER_BYTES.length }, (_, sampler)=>{
        const bytes = SAMPLER_BYTES[sampler];
        const format = pick(next, SAMPLER_FORMATS);
        const channels = FORMAT_INFO[format].wide?.channels ?? 4;
        const halves = bytes.slice(0, channels).map(byte=>toHalf(byte / 255));
        return {
            format, size: 1, states: [],
            levels: [channels === 4 ? argb(bytes)
                : [...new Uint8Array(Uint16Array.from(halves).buffer)]],
            values: channels === 4 ? bytes.map(byte=>Math.fround(byte / 255))
                : [0, 1, 2, 3].map(at=>(at < channels ? fromHalf(halves[at]) : 1)),
        };
    });
}

/** The colour of each level of a sampling profile's textures, distinct from level to level. */
const LEVEL_BYTES = [[250, 20, 40, 255], [30, 240, 60, 200], [10, 50, 230, 120],
    [200, 200, 20, 60]];
/** The level-of-detail biases a sampling profile's samplers are given. */
const LOD_BIASES = [-1.5, -0.75, 0.25, 1.25, 2.5];
/** How near a level of detail may come to the half between two levels and be compared. */
const LEVEL_MARGIN = 0.02;

/** The address modes an address profile's samplers are given, the two WebGPU lacks twice. */
const ADDRESS_MODES = [D3DTADDRESS.WRAP, D3DTADDRESS.MIRROR, D3DTADDRESS.CLAMP,
    D3DTADDRESS.BORDER, D3DTADDRESS.BORDER, D3DTADDRESS.MIRRORONCE, D3DTADDRESS.MIRRORONCE];
/** An address profile's textures: four texels by four. */
const ADDRESS_SIZE = 4;
/** A volume of as many layers, and how near two axes of a direction may be and a cube be compared. */
const FACES = 6;
const AXIS_MARGIN = 0.02;
/** How near a texel's edge, in texels, a point read may come and be compared. */
const TEXEL_MARGIN = 0.02;
const FAR = 1000;

/**
 * Each sampler's texture and state for a profile that samples under a state
 * the GPU sampler alone cannot express: 'lod', a level-of-detail bias, over a
 * texture of three levels of one colour each, read through a point mip filter
 * -- the GPU's nearest level -- so a level is told by its colour exactly; or
 * 'address', each axis's address mode with border and mirror-once among them,
 * over a texture of sixteen texels of their own read through point filters.
 *
 * @param {number} seed @param {'lod' | 'address'} kind
 * @returns {SamplerTexel[]}
 */
export function samplingTexels(seed, kind){
    const next = generator(seed ^ 0x51ed270b);
    if (kind === 'address')
    {
        return Array.from({ length: SAMPLER_BYTES.length }, (_, sampler)=>{
            const image = Array.from({ length: ADDRESS_SIZE * ADDRESS_SIZE * 4 },
                (__, at)=>(37 * at + 61 * sampler + 11) & 0xff);
            const modes = [pick(next, ADDRESS_MODES), pick(next, ADDRESS_MODES)];
            const border = Math.floor(next() * 0x100000000) >>> 0;
            return {
                format: D3DFMT.A8R8G8B8, size: ADDRESS_SIZE, levels: [argb(image)], image, modes,
                border, states: [[D3DSAMP.MAGFILTER, D3DTEXF.POINT],
                    [D3DSAMP.MINFILTER, D3DTEXF.POINT], [D3DSAMP.MIPFILTER, D3DTEXF.NONE],
                    [D3DSAMP.ADDRESSU, modes[0]], [D3DSAMP.ADDRESSV, modes[1]],
                    [D3DSAMP.BORDERCOLOR, border]],
            };
        });
    }
    return Array.from({ length: SAMPLER_BYTES.length }, (_, sampler)=>{
        const colours = [0, 1, 2]
            .map(level=>LEVEL_BYTES[(level + sampler) % LEVEL_BYTES.length]);
        const lodBias = pick(next, LOD_BIASES);
        return {
            format: D3DFMT.A8R8G8B8, size: 4, colours, lodBias,
            levels: colours.map((colour, level)=>Array.from({ length: (4 >> level) ** 2 },
                ()=>argb(colour)).flat()),
            states: [[D3DSAMP.MAGFILTER, D3DTEXF.LINEAR], [D3DSAMP.MINFILTER, D3DTEXF.LINEAR],
                [D3DSAMP.MIPFILTER, D3DTEXF.POINT],
                [D3DSAMP.MIPMAPLODBIAS, new Uint32Array(Float32Array.of(lodBias).buffer)[0]]],
        };
    });
}

/**
 * A texture of each kind a shader declares, its texels all of their own, read through point
 * filters and repeated: what is read says where.
 *
 * @param {number} seed @param {('2d' | 'cube' | 'volume')[]} dimensions  by sampler
 * @returns {SamplerTexel[]}
 */
function textureKinds(seed, dimensions){
    return dimensions.map((dimension, sampler)=>{
        const layers = dimension === '2d' ? 1 : dimension === 'cube' ? FACES : ADDRESS_SIZE;
        const size = dimension === 'cube' ? 1 : ADDRESS_SIZE;
        const image = Array.from({ length: size * size * layers * 4 },
            (_, at)=>(37 * at + 61 * sampler + 11 * seed + (at >> 6) * 7) & 0xff);
        const each = size * size * 4;
        return {
            format: D3DFMT.A8R8G8B8, size, image, dimension,
            levels: Array.from({ length: layers }, (_, layer)=>
                argb(image.slice(layer * each, (layer + 1) * each))),
            modes: dimension === 'cube' ? [] : [1, 1, 1].slice(0, dimension === '2d' ? 2 : 3),
            border: 0, states: [[D3DSAMP.MAGFILTER, D3DTEXF.POINT],
                [D3DSAMP.MINFILTER, D3DTEXF.POINT], [D3DSAMP.ADDRESSW, D3DTADDRESS.WRAP]],
        };
    });
}

/** The face of a cube a direction names, null where two axes are too near to say.
 * @param {number[]} direction */
function faceOf(direction){
    const sizes = direction.slice(0, 3).map(Math.abs);
    const most = Math.max(...sizes);
    const axis = sizes.indexOf(most);
    const near = sizes.some((size, at)=>at !== axis && size > most * (1 - AXIS_MARGIN));
    return near || most === 0 || !Number.isFinite(most) ? null
        : axis * 2 + Number(direction[axis] < 0);
}

/**
 * What a sampling profile's texture answers a read, as Direct3D reads it: the
 * level the read's level of detail names with the sampler's bias added, the
 * nearest of the three, the top one at or below zero. A derived level is none
 * here -- every varying is the same at the three corners, so every derivative
 * is zero -- and its read is the top level whatever the bias. Null where the
 * level lies too near the half between two for the GPU's rounding to be known.
 *
 * @param {SamplerTexel} texel @param {{ kind: string, value?: number }} mode
 * @returns {number[] | null}
 */
function sampledLevel(texel, mode){
    const levels = /** @type {number[][]} */ (texel.colours);
    if (mode.kind !== 'lod')
    {
        return levels[0].map(byte=>byte / 255);
    }
    const lod = Math.fround(/** @type {number} */ (mode.value) + (texel.lodBias ?? 0));
    if (lod > 0 && lod < levels.length - 0.5
        && Math.abs(lod - Math.floor(lod) - 0.5) < LEVEL_MARGIN)
    {
        return null;
    }
    const level = lod <= 0 ? 0 : Math.min(levels.length - 1, Math.floor(lod + 0.5));
    return levels[level].map(byte=>byte / 255);
}

/**
 * One coordinate as a point read of an address profile's texture takes it:
 * the texel it falls in on that axis, 'border' outside [0, 1] under the
 * border mode, or null where it lies too near an edge -- of a texel, or of
 * the border -- for the GPU's rounding to be known.
 *
 * @param {number} coordinate @param {number} mode  D3DTADDRESS
 * @returns {number | 'border' | null}
 */
function addressedTexel(coordinate, mode){
    const near = (/** @type {number} */ value, /** @type {number} */ edge)=>
        Math.abs(value - edge) < TEXEL_MARGIN / ADDRESS_SIZE;
    // Far out a float is coarser than the margin.
    if (!(Math.abs(coordinate) < FAR))
    {
        return null;
    }
    if (mode === D3DTADDRESS.BORDER && (near(coordinate, 0) || near(coordinate, 1)))
    {
        return null;
    }
    if (mode === D3DTADDRESS.BORDER && (coordinate < 0 || coordinate > 1))
    {
        return 'border';
    }
    let at;
    switch (mode)
    {
        case D3DTADDRESS.WRAP:
            at = coordinate - Math.floor(coordinate);
            break;
        case D3DTADDRESS.MIRROR: {
            const folded = coordinate - 2 * Math.floor(coordinate / 2);
            at = folded <= 1 ? folded : 2 - folded;
            break;
        }
        case D3DTADDRESS.MIRRORONCE:
            at = Math.min(1, Math.abs(coordinate));
            break;
        default:
            at = Math.min(1, Math.max(0, coordinate));
    }
    const texels = at * ADDRESS_SIZE;
    const edge = Math.round(texels);
    // A clamped or mirrored end is the same texel from either side; a wrapped
    // one is the first or the last.
    const settled = (edge === 0 || edge === ADDRESS_SIZE) && mode !== D3DTADDRESS.WRAP;
    if (!settled && Math.abs(texels - edge) < TEXEL_MARGIN)
    {
        return null;
    }
    return Math.min(ADDRESS_SIZE - 1, Math.max(0, Math.floor(texels)));
}

/**
 * What an address profile's texture answers a read at `coord`, as Direct3D
 * addresses it: the border colour if an axis is outside under the border
 * mode, else the texel the axes name; null where one is unsettled.
 *
 * @param {SamplerTexel} texel @param {number[]} coord
 * @returns {number[] | null}
 */
function addressedRead(texel, coord){
    const modes = /** @type {number[]} */ (texel.modes);
    const at = texel.dimension === 'cube' ? [faceOf(coord)]
        : modes.map((mode, axis)=>addressedTexel(Math.fround(coord[axis]), mode));
    if (at.includes(null))
    {
        return null;
    }
    if (at.includes('border'))
    {
        const colour = /** @type {number} */ (texel.border);
        return [16, 8, 0, 24].map(shift=>((colour >>> shift) & 0xff) / 255);
    }
    const first = 4 * at.reduceRight((/** @type {number} */ sum, one)=>
        sum * ADDRESS_SIZE + Number(one), 0);
    return /** @type {number[]} */ (texel.image).slice(first, first + 4).map(byte=>byte / 255);
}

/**
 * @typedef {Object} Profile
 * @property {string} name
 * @property {boolean} vertex
 * @property {string[]} head         dcl lines.
 * @property {string[]} init         Writes every temporary in full.
 * @property {string[]} temps
 * @property {string[]} reads        Sources besides the temporaries.
 * @property {string[]} masks
 * @property {string[]} swizzles
 * @property {string[]} scalars      Replicate swizzles for the scalar instructions.
 * @property {string[]} unary
 * @property {string[]} scalar
 * @property {string[]} binary
 * @property {string[]} ternary
 * @property {string[]} dmods        Destination modifiers.
 * @property {((next: () => number, r: string, s: string) => string)[]} sourceForms
 * @property {string[]} tail         Writes the outputs.
 * @property {number} [samplers]
 * @property {string[]} [special]    Instructions with forms of their own, by name.
 * @property {boolean} [flow]        Whether to try if, rep and loop blocks.
 * @property {boolean} [predicated]  Whether p0 exists: setp, predicated writes, if p0, breakp.
 * @property {'lod' | 'address'} [sampling]  The samplers' state the GPU sampler
 *     cannot hold (`samplingTexels`).
 * @property {(next: () => number, minor: number) => Shape} [shape]  The lines that read textures,
 *     at random: what of them the rest of the program goes on with.
 * @property {number} [clip]  How many user clip planes cut what is drawn.
 */

/**
 * @typedef {Object} Shape
 * @property {string[]} head @property {string[]} init @property {string[]} [reads]
 * @property {('2d' | 'cube' | 'volume')[]} dimensions  Of each sampler's texture.
 */

/** @param {() => number} next @param {string} r @param {string} s */
const plain = (next, r, s)=>`${r}${s}`;
/** @param {() => number} next @param {string} r @param {string} s */
const negated = (next, r, s)=>`-${r}${s}`;
/** @param {() => number} next @param {string} r @param {string} s */
const absolute = (next, r, s)=>`|${r}${s}|`;

const SWIZZLES = ['', '.x', '.y', '.z', '.w', '.yzxw', '.wzyx', '.xxyy', '.zwxy'];
const SCALARS = ['.x', '.y', '.z', '.w'];
const MASKS = ['', '.x', '.y', '.xy', '.xz', '.yzw', '.w', '.xyz'];

/** The documented D3DSINCOSCONST1 and 2 a 2.x sincos names as its extra operands. */
const SINCOS_DEFS = ['def c20, -1.5500992e-006, -2.1701389e-005, 0.0026041667, 0.00026041668',
    'def c21, -0.020833334, -0.125, 1.0, 0.5'];

/** @type {Record<string, Profile>} */
export const PROFILES = {
    vs_1_1: {
        name: 'vs_1_1', vertex: true, special: ['lit', 'm4x4', 'm3x3'],
        head: ['dcl_position v0', 'dcl_texcoord0 v1', 'dcl_color v2', 'dcl_texcoord1 v3'],
        init: ['mov r0, v0', 'mov r1, v1', 'mov r2, c0', 'mov r3, v2'],
        temps: ['r0', 'r1', 'r2', 'r3'], reads: ['v0', 'v1', 'v2', 'c1', 'c2', 'c3', 'c9'],
        masks: MASKS, swizzles: SWIZZLES, scalars: SCALARS,
        unary: ['mov', 'frc'], scalar: ['rcp', 'rsq', 'exp', 'log', 'expp', 'logp'],
        binary: ['add', 'sub', 'mul', 'min', 'max', 'dp3', 'dp4', 'slt', 'sge', 'dst'],
        ternary: ['mad'], dmods: [''], sourceForms: [plain, plain, negated],
        tail: ['mov oPos, v3', 'mov oT1, r0', 'mov oT0, r1', 'mov oD0, r3'],
    },
    vs_2_0: {
        name: 'vs_2_0', vertex: true, flow: true,
        special: ['pow', 'lit', 'm4x4', 'm3x3', 'sincos2'],
        head: [...SINCOS_DEFS, 'dcl_position v0', 'dcl_texcoord0 v1', 'dcl_color v2',
            'dcl_texcoord1 v3'],
        init: ['mov r0, v0', 'mov r1, v1', 'mov r2, c0', 'mov r3, v2'],
        temps: ['r0', 'r1', 'r2', 'r3'], reads: ['v0', 'v1', 'v2', 'c1', 'c2', 'c3', 'c9'],
        masks: MASKS, swizzles: SWIZZLES, scalars: SCALARS,
        unary: ['mov', 'frc', 'abs', 'nrm'], scalar: ['rcp', 'rsq', 'exp', 'log', 'expp', 'logp'],
        binary: ['add', 'sub', 'mul', 'min', 'max', 'dp3', 'dp4', 'slt', 'sge', 'dst', 'crs'],
        ternary: ['mad', 'lrp'], dmods: [''], sourceForms: [plain, plain, negated],
        tail: ['mov oPos, v3', 'mov oT1, r0', 'mov oT0, r1', 'mov oD0, r3'],
    },
    vs_3_0: {
        name: 'vs_3_0', vertex: true, flow: true, predicated: true,
        special: ['pow', 'lit', 'm4x4', 'm3x3', 'sincos3', 'texldl'],
        head: ['dcl_position v0', 'dcl_texcoord0 v1', 'dcl_color v2', 'dcl_texcoord1 v3',
            'dcl_position o0', 'dcl_texcoord0 o1', 'dcl_color o2', 'dcl_texcoord1 o3',
            'dcl_2d s0', 'dcl_2d s1'],
        init: ['mov r0, v0', 'mov r1, v1', 'mov r2, c0', 'mov r3, v2'],
        temps: ['r0', 'r1', 'r2', 'r3'], reads: ['v0', 'v1', 'v2', 'c1', 'c2', 'c3', 'c9'],
        masks: MASKS, swizzles: SWIZZLES, scalars: SCALARS,
        unary: ['mov', 'frc', 'abs', 'nrm'], scalar: ['rcp', 'rsq', 'exp', 'log'],
        binary: ['add', 'sub', 'mul', 'min', 'max', 'dp3', 'dp4', 'slt', 'sge', 'crs'],
        ternary: ['mad', 'lrp'], dmods: ['', '_sat'],
        sourceForms: [plain, plain, negated, absolute],
        tail: ['mov o0, v3', 'mov o3, r0', 'mov o1, r1', 'mov o2, r3'],
    },
    ps_2_0: {
        name: 'ps_2_0', vertex: false, samplers: 2, special: ['pow', 'sincos2', 'texkill'],
        head: [...SINCOS_DEFS, 'dcl t0', 'dcl t1', 'dcl v0', 'dcl_2d s0', 'dcl_2d s1'],
        init: ['texld r0, t0, s0', 'mov r1, t1', 'mov r2, c0', 'texld r3, t1, s1',
            'add r3, r3, v0'],
        temps: ['r0', 'r1', 'r2', 'r3'], reads: ['t0', 't1', 'v0', 'c1', 'c2', 'c3', 'c9'],
        masks: MASKS, swizzles: ['', '.x', '.y', '.z', '.w', '.yzxw', '.wzyx'], scalars: SCALARS,
        unary: ['mov', 'frc', 'abs', 'nrm'], scalar: ['rcp', 'rsq', 'exp', 'log'],
        binary: ['add', 'sub', 'mul', 'min', 'max', 'dp3', 'dp4', 'crs'],
        ternary: ['mad', 'lrp', 'cmp', 'dp2add'], dmods: ['', '_sat'],
        sourceForms: [plain, plain, negated], tail: ['mov oC0, r0'],
    },
    ps_3_0: {
        name: 'ps_3_0', vertex: false, samplers: 2, flow: true, predicated: true,
        special: ['pow', 'sincos3', 'texkill', 'dsx', 'dsy', 'vpos', 'vface'],
        head: ['dcl_texcoord0 v0', 'dcl_texcoord1 v1', 'dcl_color0 v2', 'dcl vPos.xy', 'dcl vFace',
            'dcl_2d s0', 'dcl_2d s1'],
        init: ['texld r0, v0, s0', 'mov r1, v1', 'mov r2, c0', 'texld r3, v1, s1',
            'add r3, r3, v2'],
        temps: ['r0', 'r1', 'r2', 'r3'], reads: ['v0', 'v1', 'v2', 'c1', 'c2', 'c3', 'c9'],
        masks: MASKS, swizzles: SWIZZLES, scalars: SCALARS,
        unary: ['mov', 'frc', 'abs', 'nrm'], scalar: ['rcp', 'rsq', 'exp', 'log'],
        binary: ['add', 'sub', 'mul', 'min', 'max', 'dp3', 'dp4', 'crs'],
        ternary: ['mad', 'lrp', 'cmp', 'dp2add'], dmods: ['', '_sat'],
        sourceForms: [plain, plain, negated, absolute], tail: ['mov oC0, r0'],
    },
};

/**
 * The ps_1_x source modifiers, written between the register and its selector.
 *
 * @type {((next: () => number, r: string, s: string) => string)[]}
 */
const PS1_FORMS = [
    (next, r, s)=>`${r}${s}`,
    (next, r, s)=>`-${r}${s}`, (next, r, s)=>`1-${r}${s}`, (next, r, s)=>`${r}_bias${s}`,
    (next, r, s)=>`${r}_bx2${s}`, (next, r, s)=>`-${r}_bx2${s}`,
];

for (const minor of [1, 2, 3])
{
    PROFILES[`ps_1_${minor}`] = {
        name: `ps_1_${minor}`, vertex: false, samplers: 2,
        head: ['tex t0', 'tex t1'],
        init: ['mov r0, v0', 'mov r1, t1'],
        temps: ['r0', 'r1'], reads: ['t0', 't1', 'v0', 'v1', 'c0', 'c1', 'c2', 'c7'],
        masks: ['', '.rgb', '.a'], swizzles: ['', '.a', '.b'], scalars: [],
        unary: ['mov'], scalar: [],
        binary: ['add', 'sub', 'mul', 'dp3', ...(minor >= 2 ? ['dp4'] : [])],
        ternary: ['mad', 'lrp', 'cnd', ...(minor >= 2 ? ['cmp'] : [])],
        dmods: ['', '_sat', '_x2', '_x4', '_d2'], sourceForms: PS1_FORMS, tail: [],
    };
}
PROFILES.ps_1_4 = {
    name: 'ps_1_4', vertex: false, samplers: 2,
    head: ['texld r0, t0', 'texld r1, t1', 'texcrd r2.rgb, t1'],
    init: ['mov r2.a, c0', 'mov r3, v0', 'mov r4, c1', 'mov r5, r1', 'mov r0, r0'],
    temps: ['r0', 'r1', 'r2', 'r3', 'r4', 'r5'], reads: ['v0', 'v1', 'c0', 'c1', 'c2', 'c7'],
    masks: ['', '.rgb', '.a', '.r', '.g', '.rg'], swizzles: ['', '.a', '.b', '.r', '.g'],
    scalars: [], unary: ['mov'], scalar: [],
    binary: ['add', 'sub', 'mul', 'dp3', 'dp4'], ternary: ['mad', 'lrp', 'cnd', 'cmp'],
    dmods: ['', '_sat', '_x2', '_x4', '_d2'], sourceForms: PS1_FORMS, tail: [],
};

// The level-of-detail bias, through texldl, whose level the bias moves where
// every derivative is zero, in each stage that has it.
PROFILES.ps_3_0_lod = { ...PROFILES.ps_3_0, name: 'ps_3_0', sampling: 'lod',
    special: ['texldl', 'texldl', 'pow'], flow: false, predicated: false };
PROFILES.vs_3_0_lod = { ...PROFILES.vs_3_0, name: 'vs_3_0', sampling: 'lod',
    special: ['texldl', 'texldl', 'm4x4'], flow: false, predicated: false };
// Border and mirror-once beside the modes WebGPU has, at coordinates in and
// out of [0, 1]: a pixel shader's second coordinate set and a vertex's inputs
// range over [-3, 3].
PROFILES.ps_3_0_address = { ...PROFILES.ps_3_0, name: 'ps_3_0', sampling: 'address',
    special: ['texldl', 'pow'], flow: false, predicated: false };
PROFILES.vs_3_0_address = { ...PROFILES.vs_3_0, name: 'vs_3_0', sampling: 'address',
    special: ['texldl', 'texldl', 'm4x4'], flow: false, predicated: false };
// Under user clip planes, which cut what is drawn whatever the program is.
PROFILES.vs_1_1_clip = { ...PROFILES.vs_1_1, clip: 3 };
PROFILES.vs_2_0_clip = { ...PROFILES.vs_2_0, clip: 6 };
PROFILES.ps_2_0_clip = { ...PROFILES.ps_2_0, clip: 5 };

const KINDS = /** @type {const} */ (['2d', 'cube', 'volume']);

/**
 * The texture instructions ps_1_1 to ps_1_3 have beside tex: bumps, dependent reads and the rows
 * of a matrix.
 *
 * @param {() => number} next @param {number} minor @returns {Shape}
 */
function oldReads(next, minor){
    /** @type {('2d' | 'cube' | 'volume')[]} */
    const dimensions = [pick(next, KINDS), '2d', '2d', '2d'];
    const signed = pick(next, ['', '_bx2']);
    const pad = (/** @type {number} */ n)=>`texm3x3pad t${n}, t0${signed}`;
    const forms = [
        ()=>[`texbem t1, t0${signed}`, 'tex t2'],
        ()=>[`texbeml t1, t0${signed}`, 'texcoord t2'],
        ()=>['texreg2ar t1, t0', 'texreg2gb t2, t0'],
        ()=>[`texm3x2pad t1, t0${signed}`, `texm3x2tex t2, t0${signed}`],
        ...['tex', 'spec', 'vspec'].map(kind=>()=>{
            dimensions[3] = pick(next, ['cube', 'volume']);
            return [pad(1), pad(2),
                `texm3x3${kind} t3, t0${signed}${kind === 'spec' ? ', c5' : ''}`];
        }),
        ...(minor < 2 ? [] : [
            ()=>[`texdp3tex t1, t0${signed}`, `texdp3 t2, t0${signed}`],
            ()=>[pad(1), pad(2), `texm3x3 t3, t0${signed}`],
            ()=>{
                dimensions[1] = pick(next, KINDS);
                return ['texreg2rgb t1, t0', 'tex t2'];
            },
        ]),
    ];
    const head = ['tex t0', ...pick(next, forms)()];
    const left = head.filter(line=>!line.includes('pad')).map(line=>/** @type {string} */ (
        /t\d/.exec(line)?.[0]));
    return { head, init: [`mov r0, ${left[left.length - 1]}`, `mov r1, ${left[1]}`],
        reads: [...left, 'v0', 'v1', 'c0', 'c1'], dimensions };
}

/** ps_1_4's two phases: coordinates reckoned in the first, read by in the second.
 * @param {() => number} next @returns {Shape} */
function phasedReads(next){
    /** @type {('2d' | 'cube' | 'volume')[]} */
    const dimensions = ['2d', pick(next, KINDS), pick(next, KINDS), pick(next, KINDS)];
    return { head: ['texld r0, t0', 'texcrd r1.rgb, t1', `texld r2, t${pick(next, [0, 1])}`,
        pick(next, ['add r1.rgb, r1, r0', 'mad r1.rgb, r0_bx2, c1, r1', 'mov r1.rgb, r2_bx2']),
        pick(next, ['mul r4.rgb, r1, c2', 'bem r4.rg, r1, r0_bx2', 'mov r4.rgb, 1-r1']),
        'mov r4.b, r0', 'phase', 'texld r1, r1', 'texld r3, r4',
        pick(next, ['texld r2, t2', 'texcrd r2.rgb, t2'])],
    init: ['mov r0, r1', 'mov r2.a, r3', 'mov r4, r3', 'mov r5, v0'], dimensions };
}

/** A cube, a volume or a flat texture at each of two samplers. @param {string[]} head
 * @param {string[]} init @returns {(next: () => number) => Shape} */
const declared = (head, init)=>next=>{
    const dimensions = [pick(next, KINDS), pick(next, KINDS)];
    return { head: [...head.filter(line=>!line.startsWith('dcl_2d')),
        ...dimensions.map((kind, at)=>`dcl_${kind} s${at}`)], init, dimensions };
};
for (const minor of [1, 2, 3])
{
    PROFILES[`ps_1_${minor}_reads`] = { ...PROFILES[`ps_1_${minor}`], shape: oldReads };
}
PROFILES.ps_1_4_reads = { ...PROFILES.ps_1_4, shape: phasedReads };
for (const [name, reads] of /** @type {[string, string[]][]} */ ([
    ['ps_2_0', ['texld', 'texldp', 'texldb']],
    ['ps_3_0', ['texld', 'texldp', 'texldb', 'texldd', 'texldl']],
    ['vs_3_0', ['texldl']]]))
{
    const base = PROFILES[name];
    PROFILES[`${name}_reads`] = { ...base, special: [...reads, ...reads, 'm3x2'], flow: false,
        shape: declared(base.head, base.init) };
}
for (const name of ['vs_1_1', 'vs_2_0', 'vs_3_0'])
{
    PROFILES[`${name}_indexed`] = { ...PROFILES[name], flow: false,
        special: ['indexed', 'indexed', 'm4x3', 'm3x4', 'm3x2',
            ...name === 'vs_1_1' ? [] : ['sgn']] };
}

/**
 * One instruction, at random from what the profile names.
 *
 * @param {Profile} p @param {() => number} next
 * @returns {string[]}
 */
function instruction(p, next){
    const source = (/** @type {boolean} */ scalar)=>{
        const r = pick(next, next() < 0.6 ? p.temps : p.reads);
        const s = scalar ? pick(next, p.scalars.length ? p.scalars : p.swizzles)
            : pick(next, p.swizzles);
        return pick(next, p.sourceForms)(next, r, s);
    };
    const dest = ()=>`${pick(next, p.temps)}${pick(next, p.masks)}`;
    const kinds = [
        ...(p.unary.length ? ['unary'] : []), ...(p.scalar.length ? ['scalar'] : []),
        'binary', 'binary', 'ternary',
    ];
    if (p.special && next() < 0.2)
    {
        return special(p, next, pick(next, p.special), source, dest);
    }
    if (p.flow && next() < 0.12)
    {
        return block(p, next);
    }
    if (p.predicated && next() < 0.15)
    {
        // Under the predicate, or a fresh comparison into some of it.
        if (next() < 0.3)
        {
            return [`setp_${pick(next, ['gt', 'lt', 'ge', 'le', 'eq', 'ne'])}`
                + ` p0${pick(next, MASKS)}, ${source(false)}, ${source(false)}`];
        }
        const guard = `(${next() < 0.4 ? '!' : ''}p0${pick(next, ['', '.x', '.y', '.z', '.w',
            '.wzyx', '.xxyy'])})`;
        return instruction({ ...p, predicated: false, flow: false, special: [] }, next)
            .filter(line=>!line.startsWith('+')).map(line=>`${guard} ${line}`);
    }
    const kind = pick(next, kinds);
    const op = pick(next, /** @type {any} */ (p)[kind]);
    const mod = pick(next, p.dmods);
    const count = kind === 'ternary' ? 3 : kind === 'binary' ? 2 : 1;
    const sources = Array.from({ length: count }, ()=>source(kind === 'scalar'));
    const coissue = p.name.startsWith('ps_1_') && next() < 0.15;
    const line = `${op}${mod} ${dest()}, ${sources.join(', ')}`;
    const paired = `+${pick(next, ['mov', 'add', 'mul'])} r0.a, ${source(false)}`;
    return coissue ? [line, paired] : [line];
}

/**
 * An instruction with a form of its own.
 *
 * @param {Profile} p @param {() => number} next @param {string} name
 * @param {(scalar: boolean) => string} source @param {() => string} dest
 * @returns {string[]}
 */
function special(p, next, name, source, dest){
    const temp = ()=>pick(next, p.temps);
    switch (name)
    {
        case 'pow':
            return [`pow ${temp()}${pick(next, ['.x', '.y', ''])}, ${source(true)},`
                + ` ${source(true)}`];
        case 'lit': return [`lit ${dest()}, ${source(false)}`];
        case 'm4x4': return [`m4x4 ${temp()}, ${source(false)}, c${pick(next, [4, 8])}`];
        case 'm3x3': return [`m3x3 ${temp()}.xyz, ${source(false)}, c${pick(next, [4, 8])}`];
        case 'm4x3': return [`m4x3 ${temp()}.xyz, ${source(false)}, c${pick(next, [4, 8])}`];
        case 'm3x4': return [`m3x4 ${temp()}, ${source(false)}, c${pick(next, [4, 8])}`];
        case 'm3x2': return [`m3x2 ${temp()}.xy, ${source(false)}, c${pick(next, [4, 8])}`];
        case 'sgn': return [`sgn ${dest()}, ${source(false)}, r0, r1`];
        // By a constant, which keeps what is read among the registers there are.
        case 'indexed': {
            const lane = pick(next, p.name === 'vs_1_1' ? ['.x'] : SCALARS);
            return [`${p.name === 'vs_1_1' ? 'mov' : 'mova'} a0${lane},`
                + ` c${pick(next, [1, 2, 3])}${pick(next, SCALARS)}`,
            `add ${dest()}, c[a0${lane} + ${10 + Math.floor(next() * 20)}], ${source(false)}`];
        }
        case 'texld': case 'texldp': case 'texldb':
            return [`${name} ${dest()}, ${source(false)}, s${Math.floor(next() * 2)}`];
        case 'texldd':
            return [`texldd ${dest()}, ${source(false)}, s${Math.floor(next() * 2)}, c1, c2`];
        case 'sincos2':
            return [`sincos ${temp()}${pick(next, ['.x', '.y', '.xy'])}, ${source(true)},`
                + ' c20, c21'];
        case 'sincos3':
            return [`sincos ${temp()}${pick(next, ['.x', '.y', '.xy'])}, ${source(true)}`];
        case 'texkill': return [`texkill ${pick(next, p.temps)}`];
        case 'texldl': return [`texldl ${dest()}, ${source(false)}, s${Math.floor(next() * 2)}`];
        case 'dsx': return [`dsx ${dest()}, ${source(false)}`];
        case 'dsy': return [`dsy ${dest()}, ${source(false)}`];
        case 'vpos': return [`add ${dest()}, vPos.xyxy, ${source(false)}`];
        case 'vface': return [`mul ${dest()}, vFace, ${source(false)}`];
        default: return [];
    }
}

/**
 * A block of flow control around a few ordinary instructions: a branch on a
 * boolean or on a comparison, a counted repeat, or a loop whose counter
 * addresses the constants.
 *
 * @param {Profile} p @param {() => number} next
 * @returns {string[]}
 */
function block(p, next){
    const inner = ()=>{
        const lines = [];
        const count = 1 + Math.floor(next() * 3);
        for (let k = 0; k < count; k++)
        {
            const one = instruction({ ...p, flow: false, special: [] }, next);
            lines.push(...one.filter(line=>!line.startsWith('+')));
        }
        return lines;
    };
    const temp = pick(next, p.temps);
    switch (Math.floor(next() * 7))
    {
        case 5:
            if (p.predicated && next() < 0.5)
            {
                const component = pick(next, ['.x', '.y', '.z', '.w']);
                return next() < 0.5
                    ? [`if ${next() < 0.5 ? '!' : ''}p0${component}`, ...inner(), 'endif']
                    : ['rep i0', ...inner(), `breakp ${next() < 0.5 ? '!' : ''}p0${component}`,
                        ...inner(), 'endrep'];
            }
            return [`call l${Math.floor(next() * SUBROUTINES)}`];
        case 6: return [`callnz l${Math.floor(next() * SUBROUTINES)}, ${next() < 0.5 ? '!' : ''}`
            + `b${Math.floor(next() * 4)}`];
        case 0: return [`if b${Math.floor(next() * 4)}`, ...inner(), 'endif'];
        case 1: return [`if b${Math.floor(next() * 4)}`, ...inner(), 'else', ...inner(), 'endif'];
        case 2:
            return [`if_${pick(next, ['gt', 'lt', 'ge', 'le', 'eq', 'ne'])} ${temp}.x, c1.y`,
                ...inner(), 'endif'];
        case 3: return ['rep i0', ...inner(), ...next() < 0.5 ? [] : pick(next, [
            [`break_${pick(next, ['gt', 'lt', 'ge', 'le', 'eq', 'ne'])} ${temp}.y, c2.x`,
                ...inner()],
            [`if_lt ${temp}.x, c1.y`, 'break', 'endif', ...inner()]]), 'endrep'];
        default:
            return ['loop aL, i1', `add ${temp}, ${temp}, c[aL + 10]`, ...inner(), 'endloop'];
    }
}

/** The subroutines a profile with flow control has, l0 and l1. */
const SUBROUTINES = 2;

/**
 * The bodies of the subroutines: a few instructions, a ret from inside a
 * branch or a loop now and then, and l1 calling l0.
 *
 * @param {Profile} p @param {() => number} next
 * @returns {string[][]}
 */
function subroutines(p, next){
    const plainOne = ()=>instruction({ ...p, flow: false, special: [] }, next)
        .filter(line=>!line.startsWith('+'));
    return Array.from({ length: SUBROUTINES }, (_, k)=>{
        const lines = [...plainOne(), ...plainOne()];
        const temp = pick(next, p.temps);
        const roll = next();
        if (roll < 0.3)
        {
            lines.splice(1, 0, `if b${Math.floor(next() * 4)}`, ...plainOne(), 'ret', 'endif');
        }
        else if (roll < 0.6)
        {
            lines.push('rep i0', ...plainOne(), `if_gt ${temp}.x, c1.y`, 'ret', 'endif',
                ...plainOne(), 'endrep');
        }
        if (k > 0 && next() < 0.5)
        {
            lines.push('call l0');
        }
        return lines;
    });
}

/**
 * @param {Profile} p @param {string[]} body @param {string[][]} [subs]
 */
const programText = (p, body, subs = [])=>[p.name, ...p.head, ...p.init, ...body, ...p.tail,
    ...(subs.length > 0
        ? ['ret', ...subs.flatMap((lines, k)=>[`label l${k}`, ...lines, 'ret'])]
        : []),
].join('\n');

/**
 * @typedef {Object} GateCase
 * @property {string} profile
 * @property {number} seed
 * @property {string} text
 * @property {boolean} vertex
 * @property {number[]} tokens
 * @property {SamplerTexel[]} texels  Each sampler's texture, by sampler number, none where the
 *     profile reads none.
 * @property {{ m00: number, m01: number, m10: number, m11: number, lscale: number,
 *     loffset: number }[]} bump  Each stage's bump matrix and luminance.
 * @property {number[]} constants  The float constants, flat.
 * @property {number[]} ints @property {number[]} bools
 * @property {Record<string, number[]>} inputs   By register name: v0, t1 ...
 * @property {number[][]} planes  The user clip planes.
 * @property {Record<string, number[]>} expected  By output name, unwritten components NaN.
 * @property {Record<string, number>} written
 * @property {Record<string, { usage: string, index: number }>} semantics  Of a vertex shader's.
 * @property {boolean} killed
 * @property {boolean} unsettled  A read lay where the GPU's rounding decides it
 *     (`sampledLevel`): not compared.
 */

/** Where every pixel compared lies, in clip space: the middle of the target. */
export const DRAWN_AT = [0, 0, 0.5, 1];
/** And its place among the target's pixels. */
export const DRAWN_PIXEL = 2;
/** How near a plane may pass to it and the pixel still be compared. */
const PLANE_MARGIN = 0.02;

/**
 * A random shader of the profile and both sides of the gate for it.
 *
 * @param {string} profile @param {number} seed @param {number} [length]
 * @returns {GateCase}
 */
export function buildCase(profile, seed, length = 10){
    const next = generator(seed);
    const asked = PROFILES[profile];
    const shape = asked.shape?.(next, Number(asked.name.slice(-1)));
    const p = { ...asked, ...shape };
    // Subroutines only where the version has them and the bodies assemble.
    let subs = p.flow ? subroutines(p, next) : [];
    try
    {
        assemble(programText(p, [], subs));
    }
    catch {
        subs = [];
    }
    /** @type {string[]} */
    const body = p.predicated ? [`setp_${pick(next, ['gt', 'lt', 'ge'])} p0, r0, c1`] : [];
    for (let tries = 0; body.length < length && tries < length * 20; tries++)
    {
        const candidate = instruction(p, next);
        // Every varying is the same at the three corners, so the machine
        // takes each derivative as zero; vPos is the one input that moves.
        const lines = [...body, ...candidate, ...subs.flat()].join('\n');
        if (/\bds[xy]\b/.test(lines) && /vPos/.test(lines))
        {
            continue;
        }
        try
        {
            assemble(programText(p, [...body, ...candidate], subs));
            body.push(...candidate);
        }
        catch {
            // Not a shader this version allows: not taken.
        }
    }
    const text = programText(p, body, subs);
    const tokens = assemble(text);

    const ps1 = profile.startsWith('ps_1_');
    const reach = ps1 ? 1.5 : 2;
    const constants = Array.from({ length: 64 * 4 }, ()=>between(next, -reach, reach));
    // Counts up to 7, starts and steps up to 3: a loop's c[aL + 10] stays below c32.
    const ints = Array.from({ length: 16 * 4 },
        (_, at)=>Math.floor(next() * (at % 4 === 0 ? 8 : 4)));
    const bools = Array.from({ length: 16 }, ()=>(next() < 0.5 ? 1 : 0));
    /** @type {Record<string, number[]>} */
    const inputs = {};
    for (const name of ['v0', 'v1', 'v2', 't0', 't1'])
    {
        const unit = ps1 || name.startsWith('t') || (!p.vertex && name === 'v0');
        inputs[name] = Array.from({ length: 4 }, ()=>between(next, unit ? 0 : -3, unit ? 1 : 3));
    }
    for (const name of ['t2', 't3'])
    {
        inputs[name] = Array.from({ length: 4 }, ()=>between(next, 0, 1));
    }
    const bump = Array.from({ length: 6 }, ()=>({ m00: between(next, -1, 1),
        m01: between(next, -1, 1), m10: between(next, -1, 1), m11: between(next, -1, 1),
        lscale: between(next, 0, 1), loffset: between(next, 0, 1) }));
    const texels = shape ? textureKinds(seed, shape.dimensions)
        : p.sampling ? samplingTexels(seed, p.sampling) : samplerTexels(seed);
    let unsettled = false;
    const result = execute(tokens, {
        constants: { f: constants, i: ints, b: bools },
        inputs: { v: [inputs.v0, inputs.v1, inputs.v2, DRAWN_AT],
            t: [inputs.t0, inputs.t1, inputs.t2, inputs.t3] },
        bump, dimensions: shape?.dimensions,
        position: [DRAWN_PIXEL, DRAWN_PIXEL],
        frontFacing: true,
        sample: (sampler, dimension, coord, mode)=>{
            const texel = texels[sampler % texels.length];
            if (texel.values)
            {
                return texel.values;
            }
            const read = texel.image ? addressedRead(texel, coord) : sampledLevel(texel, mode);
            unsettled ||= read === null;
            return read ?? [0, 0, 0, 0];
        },
        derivative: ()=>[0, 0, 0, 0],
    });
    const nextPlane = generator(seed ^ 0x6c1f3a09);
    const planes = Array.from({ length: p.clip ?? 0 }, ()=>[between(nextPlane, -1, 1),
        between(nextPlane, -1, 1), between(nextPlane, -1, 1), between(nextPlane, -0.2, 1)]);
    const distances = planes.map(plane=>plane.reduce((sum, value, axis)=>
        sum + value * DRAWN_AT[axis], 0));
    unsettled ||= distances.some(distance=>Math.abs(distance) < PLANE_MARGIN);
    return {
        profile, seed, text, vertex: p.vertex, tokens: Array.from(tokens),
        texels: p.samplers || /dcl_(2d|cube|volume)/.test(text) ? texels : [], bump,
        constants, ints, bools, inputs, planes,
        expected: Object.fromEntries(Object.entries(result.outputs)
            .map(([name, values])=>[name, Array.from(values, Number)])),
        written: { ...result.written }, semantics: result.semantics,
        killed: result.killed || distances.some(distance=>distance < 0), unsettled,
    };
}
