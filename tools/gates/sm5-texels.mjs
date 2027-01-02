/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the commands that read a texture answer, by the specification of Direct3D 11.3: loads,
 * samples by a level or by slopes, comparisons, gathers and sizes, of every kind of texture a card
 * may be given texels of, at places within it and past its ends. A texel says where it is, so that
 * an answer is the place read: it is worked out here which that is (`sm5-gate.mjs`).
 */

import * as asm from '../../modules/core/src/layers/graphics/d3d10/shader-fixtures.js';
// reference: the values the gate compares are worked out here, and no renderer is run
import { parseDxbc, SHADER_KIND } from '../../modules/core/src/layers/graphics/d3d10/dxbc.js';
import { OPCODE, RESOURCE_DIMENSION as DIMENSION, RETURN_TYPE } from
    '../../modules/core/src/layers/graphics/d3d10/sm4.js';
import { rustShaders } from
    '../../modules/core/src/layers/graphics/d3d10-core/rust-shaders.fixture.js';

const { lu, r, s, t, u } = asm;
/** A texture: its texels across, down, its slices or layers, its levels.
 * @typedef {{ kind: string, format: string, width: number, height: number, deep: number,
 *     levels: number, volume: boolean, cube: boolean }} Texture */
/** @typedef {{ name: string, refused: string[], code: string, entries: any[], input: number[],
 *     texture: Texture, compares: boolean, wanted: (number[] | null)[] }} Read */

const held = new DataView(new ArrayBuffer(4));
/** @param {number} value */
const bitsOf = value=>(held.setFloat32(0, value), held.getUint32(0));
const COUNT = 48;
/** The elements each is run for. */
export const READS = COUNT;

/** @type {Record<string, { dimension: number, axes: number, layered?: boolean, cube?: boolean }>} */
const KINDS = {
    '1d': { dimension: DIMENSION.TEXTURE1D, axes: 1 },
    '1d array': { dimension: DIMENSION.TEXTURE1DARRAY, axes: 1, layered: true },
    '2d': { dimension: DIMENSION.TEXTURE2D, axes: 2 },
    '2d array': { dimension: DIMENSION.TEXTURE2DARRAY, axes: 2, layered: true },
    '3d': { dimension: DIMENSION.TEXTURE3D, axes: 3 },
    cube: { dimension: DIMENSION.TEXTURECUBE, axes: 2, cube: true },
    'cube array': { dimension: DIMENSION.TEXTURECUBEARRAY, axes: 2, layered: true, cube: true },
};
/** @param {string} kind @param {string} format @returns {Texture} */
function textureOf(kind, format){
    const { axes, layered = false, cube = false } = KINDS[kind];
    return { kind, format, width: 8, height: axes > 1 ? cube ? 8 : 4 : 1,
        deep: axes === 3 ? 8 : (cube ? 6 : 1) * (layered ? 3 : 1),
        // A depth is given to the GPU by the level's bytes, and one is enough.
        levels: format === 'depth16unorm' || axes === 1 ? 1 : 3, volume: axes === 3, cube };
}
/** A texel's channel: the same in the page, which fills the texture (`sm5-gate.mjs`).
 * @param {number} x @param {number} y @param {number} z @param {number} level
 * @param {number} channel */
const texel = (x, y, z, level, channel)=>x + y * 8 + z * 64 + level * 2048 + channel * 16384;
/** And a depth, of sixteen bits. @param {number} x @param {number} y @param {number} z */
const depth = (x, y, z)=>(x * 7 + y * 13 + z * 5) % 16 * 4096 / 65535;

/** @param {number} value @param {number} most */
const within = (value, most)=>Math.min(Math.max(value, 0), most);
/** @param {number} value */
const even = value=>{
    const low = Math.floor(value), part = value - low;
    return part < 0.5 || part === 0.5 && low % 2 === 0 ? low : low + 1;
};
/** @param {Texture} texture @param {number} level */
const sizeAt = (texture, level)=>[texture.width >> level, Math.max(texture.height >> level, 1),
    texture.volume ? texture.deep >> level : texture.deep];

/** The face a direction meets and where on it, from nought to one. @param {number[]} at */
function faceOf([x, y, z]){
    const size = [Math.abs(x), Math.abs(y), Math.abs(z)];
    const [face, across, down, far] = size[2] >= size[0] && size[2] >= size[1]
        ? z < 0 ? [5, -x, -y, size[2]] : [4, x, -y, size[2]]
        : size[1] >= size[0] ? y < 0 ? [3, x, -z, size[1]] : [2, x, z, size[1]]
            : x < 0 ? [1, z, -y, size[0]] : [0, -z, -y, size[0]];
    return { face, at: [(across / far + 1) / 2, (down / far + 1) / 2] };
}

/** Where a sampler looks: the texels across, down and deep of a level, unrounded, and the layer.
 * @param {Texture} texture @param {number[]} address @param {number} level */
function placed(texture, address, level){
    const size = sizeAt(texture, level);
    const { axes, layered, cube } = KINDS[texture.kind];
    if (cube)
    {
        const { face, at } = faceOf(address);
        const layer = layered ? within(even(address[3]), 2) : 0;
        return { at: [at[0] * size[0], at[1] * size[1]], layer: layer * 6 + face, size };
    }
    return { at: address.slice(0, axes).map((value, axis)=>value * size[axis]),
        layer: layered ? within(even(address[axes]), texture.deep - 1) : 0, size };
}
/** A level's texel nearest a place. @param {Texture} texture @param {number[]} address
 * @param {number} lod @param {number[]} moved @param {number} channel */
function nearest(texture, address, lod, moved, channel){
    const level = within(Math.floor(lod + 0.5), texture.levels - 1);
    const { at, layer, size } = placed(texture, address, level);
    const on = at.map((value, axis)=>within(Math.floor(value) + (moved[axis] ?? 0),
        size[axis] - 1));
    return texture.format === 'depth16unorm' ? depth(on[0], on[1] ?? 0, on[2] ?? layer)
        : texel(on[0], on[1] ?? 0, on[2] ?? layer, level, channel);
}

/** A shader of one command over the addresses given, four registers of them an element.
 * @param {string} name @param {Texture} texture @param {any} command @param {number[]} input
 * @param {(number[] | null)[]} wanted  in words; a null is a place nothing is promised of
 * @param {boolean} [compares] @returns {Read} */
function readOf(name, texture, command, input, wanted, compares = false){
    const returned = texture.format === 'rgba32uint' ? RETURN_TYPE.UINT : RETURN_TYPE.FLOAT;
    const shader = rustShaders.translateShader(/** @type {any} */ (parseDxbc(asm.assemble({
        kind: SHADER_KIND.COMPUTE, major: 5, instructions: [
            asm.dclResource(0, KINDS[texture.kind].dimension, returned),
            asm.dclSampler(0, compares ? 1 : 0), asm.dclUavRaw(0), asm.dclUavRaw(1),
            asm.dclTemps(6), asm.dclThreadGroup(1, 1, 1),
            asm.ishl(r(0), asm.vThreadID('xxxx'), lu(6)),
            ...[1, 2, 3, 4].flatMap(at=>[{ opcode: OPCODE.IADD, operands: [r(0, 'y'), r(0, 'xxxx'),
                lu(at * 16 - 16)] }, asm.ldRaw(r(at), r(0, 'yyyy'), u(0))]), command,
            asm.ishl(r(0, 'x'), asm.vThreadID('xxxx'), lu(4)),
            asm.storeRaw(u(1), r(0, 'xxxx'), r(5)), asm.ret()] }))), {});
    const { code, entries } = rustShaders.linkCompute(shader);
    return { name: `${name} of a ${texture.kind} ${texture.format}`, refused: shader.unsupported,
        code, entries, input, texture, compares, wanted };
}

/** @param {number} seed */
const rolled = seed=>()=>{
    seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
    return seed / 2 ** 32;
};
/** Registers of each element: four of four words. @param {(at: number) => number[][]} of */
const inputOf = of=>Array.from({ length: COUNT }, (_, at)=>{
    const rows = of(at);
    return [0, 1, 2, 3].flatMap(row=>[0, 1, 2, 3].map(lane=>rows[row]?.[lane] ?? 0));
}).flat();

/** Addresses in texels' middles or near them, within the texture and past its ends. */
function addressesOf(/** @type {Texture} */ texture){
    const next = rolled(texture.kind.length * 7 + texture.format.length);
    const { axes, layered, cube } = KINDS[texture.kind];
    const size = [texture.width, texture.height, texture.deep];
    return Array.from({ length: COUNT }, (_, at)=>{
        if (cube)
        {
            // On a face, off its edges: what lies over one is the card's to blend.
            const [across, down] = [0, 1].map(()=>(Math.floor(next() * 4) + 0.5 + 0.3
                * (next() - 0.5)) / 2 - 1);
            const own = [[1, across, down], [-1, across, down], [across, 1, down],
                [across, -1, down], [across, down, 1], [across, down, -1]][at % 6];
            return [...own, layered ? [0, 1.4, 1.6, 2, -3, 9][at % 5] : 0];
        }
        const place = size.slice(0, axes).map(most=>(Math.floor(next() * (most + 4)) - 2 + 0.5
            + 0.3 * (next() - 0.5)) / most);
        layered && place.push([0, 1.4, 1.6, 0.5, 1.5, -3, 9][at % 7]);
        return place;
    });
}

/** @param {number[]} floats */
const words = floats=>floats.map(bitsOf);
/** What a texture answers, in its words. @param {Texture} texture @param {number[]} values */
const answer = (texture, values)=>(texture.format === 'rgba32uint' ? values : words(values));

/** @param {string} kind @param {string} format @returns {Read[]} */
function loads(kind, format){
    const texture = textureOf(kind, format);
    const { axes, layered } = KINDS[kind];
    const next = rolled(17);
    const at = Array.from({ length: COUNT }, (_, one)=>{
        const level = [0, 0, 1, 2, 0, 5, 1][one % 7];
        const size = sizeAt(texture, Math.min(level, 2));
        const place = size.slice(0, axes).map(most=>Math.floor(next() * (most + 2))
            - (one % 9 === 0 ? 1 : 0));
        layered && place.push(Math.floor(next() * 4));
        return [...place, 0, 0, 0].slice(0, 3).concat(level);
    });
    return [[0, 0, 0], [1, -2, 3]].map(offset=>{
        const moved = offset.some(Boolean);
        const wanted = at.map(([x, y, z, level])=>{
            const size = level < texture.levels ? sizeAt(texture, level) : [0, 0, 0];
            const on = [x, y, z].slice(0, axes).map((one, axis)=>one + offset[axis]);
            const layer = layered ? [x, y, z][axes] : 0;
            const inside = on.every((one, axis)=>one >= 0 && one < size[axis])
                && layer >= 0 && (!layered || layer < texture.deep) && level < texture.levels;
            return answer(texture, [0, 1, 2, 3].map(channel=>(inside
                ? texel(on[0], on[1] ?? 0, on[2] ?? layer, level, channel) : 0)));
        });
        return readOf(moved ? 'ld by an offset' : 'ld', texture, { opcode: OPCODE.LD,
            operands: [r(5), r(1), t(0)], ...moved ? { offset } : {} },
        inputOf(one=>[at[one].map(word=>word >>> 0)]), wanted);
    });
}

/** @param {string} kind @returns {Read[]} */
function samples(kind){
    const texture = textureOf(kind, 'rgba32float');
    const { axes, cube } = KINDS[kind];
    const at = addressesOf(texture);
    const levels = at.map((_, one)=>[0, 1, 2, 0.4, 0.6, -3, 9][one % 7]);
    const input = inputOf(one=>[words(at[one]), words([levels[one]]),
        // Slopes of whole levels: a texel's, two's, four's.
        words([2 ** (one % 3) / texture.width, 0, 0]), words([0, 0, 0])]);
    const offsets = cube ? [[0, 0, 0]] : [[0, 0, 0], [1, -2, 3]];
    return offsets.flatMap(offset=>{
        const moved = offset.some(Boolean) ? { offset } : {};
        const said = moved.offset ? ' by an offset' : '';
        /** @param {(one: number) => number} lod */
        const wanted = lod=>at.map((address, one)=>words([0, 1, 2, 3].map(channel=>
            nearest(texture, address, lod(one), offset, channel))));
        return [
            readOf(`sample_l${said}`, texture, { opcode: OPCODE.SAMPLE_L, operands: [r(5), r(1),
                t(0), s(0), r(2, 'x')], ...moved }, input, wanted(one=>levels[one])),
            readOf(`sample_l${said}, its channels in another order`, texture, {
                opcode: OPCODE.SAMPLE_L, operands: [r(5), r(1), t(0, 'wzxy'), s(0), r(2, 'x')],
                ...moved }, input, wanted(one=>levels[one]).map(([x, y, z, w])=>[w, z, x, y])),
            ...cube || axes === 1 ? [] : [readOf(`sample_d${said}`, texture, {
                opcode: OPCODE.SAMPLE_D, operands: [r(5), r(1), t(0), s(0), r(3), r(4)],
                ...moved }, input, wanted(one=>one % 3))],
        ];
    });
}

/** @param {string} kind @param {string} format @returns {Read[]} */
function gathers(kind, format){
    const texture = textureOf(kind, format);
    const compares = format === 'depth16unorm';
    const at = addressesOf(texture);
    const offsets = at.map((_, one)=>[one % 5 - 2, one % 3 - 1]);
    const references = at.map((_, one)=>(one % 8) / 8 + 0.03);
    const input = inputOf(one=>[words(at[one]), offsets[one].map(word=>word >>> 0),
        words([references[one]])]);
    /** @param {number[]} address @param {number[]} moved @param {number} channel
     * @param {number} reference */
    const four = (address, moved, channel, reference)=>{
        const { at: on, layer, size } = placed(texture, address, 0);
        const [x, y] = on.map((value, axis)=>Math.floor(value - 0.5) + moved[axis]);
        // Over a cube's edge the next face's are read: which, is not worked out here.
        if (texture.cube && (x < 0 || y < 0 || x > size[0] - 2 || y > size[1] - 2))
        {
            return null;
        }
        return answer(texture, [[0, 1], [1, 1], [1, 0], [0, 0]].map(([across, down])=>{
            const place = /** @type {[number, number, number]} */ ([within(x + across, size[0] - 1),
                within(y + down, size[1] - 1), layer]);
            return compares ? Number(reference < depth(...place)) : texel(...place, 0, channel);
        }));
    };
    const plain = at.map(()=>[0, 0]);
    /** @param {number[][]} moved @param {number} channel */
    const all = (moved, channel)=>at.map((address, one)=>four(address, moved[one], channel,
        references[one]));
    const sampler = (/** @type {number} */ channel)=>({ ...s(0),
        swizzle: 'xyzw'[channel] });
    if (compares)
    {
        return [readOf('gather4_c', texture, { opcode: OPCODE.GATHER4_C, operands: [r(5), r(1),
            t(0), s(0), r(3, 'x')] }, input, all(plain, 0), true),
        ...texture.cube ? [] : [readOf('gather4_po_c', texture, { opcode: OPCODE.GATHER4_PO_C,
            operands: [r(5), r(1), r(2), t(0), s(0), r(3, 'x')] }, input, all(offsets, 0), true)]];
    }
    return [0, 2].flatMap(channel=>[readOf(`gather4 of channel ${channel}`, texture, {
        opcode: OPCODE.GATHER4, operands: [r(5), r(1), t(0), sampler(channel)] }, input,
    all(plain, channel)),
    ...texture.cube ? [] : [readOf(`gather4_po of channel ${channel}`, texture, {
        opcode: OPCODE.GATHER4_PO, operands: [r(5), r(1), r(2), t(0), sampler(channel)] }, input,
    all(offsets, channel))]]);
}

/** @param {string} kind @returns {Read[]} */
function comparisons(kind){
    const texture = textureOf(kind, 'depth16unorm');
    const at = addressesOf(texture);
    const references = at.map((_, one)=>(one % 8) / 8 + 0.03);
    return [readOf('sample_c_lz', texture, { opcode: OPCODE.SAMPLE_C_LZ, operands: [r(5), r(1),
        t(0), s(0), r(2, 'x')] }, inputOf(one=>[words(at[one]), words([references[one]])]),
    at.map((address, one)=>words([0, 1, 2, 3].map(()=>Number(references[one]
        < nearest(texture, address, 0, [0, 0, 0], 0))))), true)];
}

/** @param {string} kind @returns {Read[]} */
function sizes(kind){
    const texture = textureOf(kind, 'rgba32float');
    const { axes, layered, cube } = KINDS[kind];
    return [0, 1, 2].map(control=>readOf(['resinfo', 'resinfo_rcpFloat', 'resinfo_uint'][control],
        texture, { opcode: OPCODE.RESINFO, operands: [r(5), r(1, 'x'), t(0)], control },
        inputOf(one=>[[one % 5]]), Array.from({ length: COUNT }, (_, one)=>{
            const level = one % 5;
            const size = level < texture.levels ? sizeAt(texture, level) : [0, 0, 0];
            const all = size.slice(0, axes).map(value=>(control === 1 ? 1 / value : value));
            layered && all.push(cube ? texture.deep / 6 : texture.deep);
            const four = [...all, 0, 0].slice(0, 3).concat(texture.levels);
            return control === 2 ? four : words(four);
        })));
}

/** @returns {Read[]} */
export function textureReads(){
    const all = Object.keys(KINDS);
    const flat = all.filter(kind=>!KINDS[kind].cube);
    const square = all.filter(kind=>KINDS[kind].axes === 2);
    return [...flat.flatMap(kind=>['rgba32float', 'rgba32uint'].flatMap(
        format=>loads(kind, format))), ...all.flatMap(samples),
    ...square.flatMap(kind=>['rgba32float', 'rgba32uint', 'depth16unorm'].flatMap(
        format=>gathers(kind, format))), ...square.flatMap(comparisons), ...all.flatMap(sizes)];
}

/** The first answer otherwise than wanted, in words; null for none.
 * @param {Read} read @param {number[]} got */
export function misread(read, got){
    for (const [at, wanted] of read.wanted.entries())
    {
        const own = got.slice(at * 4, at * 4 + 4);
        if (wanted && own.some((word, lane)=>word !== wanted[lane]))
        {
            const shown = (/** @type {number[]} */ all)=>all.map(word=>(held.setUint32(0, word),
            read.texture.format === 'rgba32uint' ? word : held.getFloat32(0))).join(', ');
            const input = read.input.slice(at * 16, at * 16 + 12);
            return `at ${shown(input.slice(0, 4))} (${input.slice(4, 9).join(' ')}): ${
                shown(own)} and not ${shown(wanted)}`;
        }
    }
    return null;
}
