/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of ProcessVertices: seeded random devices, sources and
 * destinations down the implementation as it was -- kept here whole as the
 * oracle, a vertex at a time with its arrays and closures -- and down the
 * one in process.js, which reads the source a piece at a time and writes the
 * vertices at once. Every byte of guest memory and every answer must agree.
 *
 * Run with: node --test src/layers/graphics/d3d7/process-gate.itest.js (in modules/core)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    D3DPV_DONOTCOPYDATA, D3DVOP, openProcessor, processorFor, processVertices,
} from './process.js';
import { D3D_OK, DDERR_INVALIDPARAMS } from './constants.js';
import { D3DLIGHTTYPE, D3DMCS, D3DRS, D3DTS } from '../d3d8/constants.js';
import { IDENTITY } from '../d3d8/matrix.js';
import { decodeFvf } from '../webgpu/internal/vertexformat.js';
import { portOver } from '../../memory/pointers.fixture.js';

// --- the oracle: ProcessVertices as it was before it read and wrote in pieces ---

/** The width a depth range is taken as when it is empty or runs backwards. */
const DEGENERATE_DEPTH = 0.001;

/**
 * @typedef {Object} ProcessMemory
 * @property {import('../../../system/port.js').Port} from
 * @property {import('../../../system/port.js').Port} into
 *
 * @typedef {Object} ProcessingState  The device's state as a vertex sees it.
 * @property {ReadonlyMap<number, ArrayLike<number>>} transforms  By D3D8 number, those set.
 * @property {{ x: number, y: number, width: number, height: number,
 *   minDepth: number, maxDepth: number }} viewport
 * @property {ReadonlyMap<number, number>} renderStates  Those set.
 * @property {boolean} lit  Whether vertices are lit.
 * @property {any[]} lights    The enabled ones, as D3DLIGHT7.
 * @property {any} material
 *
 * @typedef {Object} VertexSource
 * @property {number} fvf
 * @property {(attribute: string, vertex: number) => number | null} addressOf
 *           Where one vertex's attribute is, or null for one it does not have.
 *
 * @typedef {{ r: number, g: number, b: number, a: number }} Colour
 * @typedef {[number, number, number]} Vector
 */

/** @param {ArrayLike<number>} a @param {ArrayLike<number>} b @returns {number[]} */
function multiply(a, b){
    const out = new Array(16).fill(0);
    for (let row = 0; row < 4; row++)
    {
        for (let column = 0; column < 4; column++)
        {
            for (let k = 0; k < 4; k++)
            {
                out[row * 4 + column] += a[row * 4 + k] * b[k * 4 + column];
            }
        }
    }
    return out;
}

/** @param {ArrayLike<number>} v a row vector @param {ArrayLike<number>} m @returns {number[]} */
function transform(v, m){
    return [0, 1, 2, 3].map(column=>
        v[0] * m[column] + v[1] * m[4 + column] + v[2] * m[8 + column] + v[3] * m[12 + column]);
}

/**
 * @param {ArrayLike<number>} m
 * @returns {number[] | null} the inverse, or null for a singular matrix
 */
function invert(m){
    const a = [0, 1, 2, 3].map(row=>[
        ...[0, 1, 2, 3].map(column=>m[row * 4 + column]),
        ...[0, 1, 2, 3].map(column=>(row === column ? 1 : 0)),
    ]);
    for (let column = 0; column < 4; column++)
    {
        let pivot = column;
        for (let row = column + 1; row < 4; row++)
        {
            if (Math.abs(a[row][column]) > Math.abs(a[pivot][column]))
            {
                pivot = row;
            }
        }
        if (Math.abs(a[pivot][column]) < 1e-12)
        {
            return null;
        }
        [a[column], a[pivot]] = [a[pivot], a[column]];
        const divisor = a[column][column];
        a[column] = a[column].map(value=>value / divisor);
        for (let row = 0; row < 4; row++)
        {
            if (row !== column)
            {
                const factor = a[row][column];
                a[row] = a[row].map((value, index)=>value - factor * a[column][index]);
            }
        }
    }
    return a.flatMap(row=>row.slice(4));
}

/** @param {Vector} a @param {Vector} b */
const dot = (a, b)=>a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** @param {Vector} v @returns {Vector} */
const unit = v=>{
    const length = Math.max(Math.sqrt(dot(v, v)), 1e-8);
    return [v[0] / length, v[1] / length, v[2] / length];
};

/** @param {number} value */
const clamp1 = value=>(value < 0 ? 0 : value > 1 ? 1 : value);

/** @param {number} argb @returns {Colour} */
const colourOf = argb=>({
    r: ((argb >>> 16) & 0xff) / 255,
    g: ((argb >>> 8) & 0xff) / 255,
    b: (argb & 0xff) / 255,
    a: ((argb >>> 24) & 0xff) / 255,
});

/** @param {Colour} colour @returns {number} */
const argbOf = colour=>((Math.round(clamp1(colour.a) * 255) << 24)
    | (Math.round(clamp1(colour.r) * 255) << 16)
    | (Math.round(clamp1(colour.g) * 255) << 8)
    | Math.round(clamp1(colour.b) * 255)) >>> 0;

/**
 * How much of one light reaches a point in camera space, and from where.
 *
 * @param {any} light  D3DLIGHT7, its position and direction already in camera space
 * @param {Vector} position
 * @returns {{ toLight: Vector, scale: number }}
 */
function reach(light, position){
    if (light.Type === D3DLIGHTTYPE.DIRECTIONAL)
    {
        const travels = unit(light.cameraDirection);
        return { toLight: [-travels[0], -travels[1], -travels[2]], scale: 1 };
    }
    const offset = /** @type {Vector} */ ([0, 1, 2].map(k=>light.cameraPosition[k] - position[k]));
    const distance = Math.sqrt(dot(offset, offset));
    const toLight = unit(offset);
    let scale = 0;
    if (distance <= light.Range)
    {
        const denominator = light.Attenuation0 + light.Attenuation1 * distance
            + light.Attenuation2 * distance * distance;
        scale = denominator <= 0 ? 1 : 1 / denominator;
    }
    if (light.Type !== D3DLIGHTTYPE.SPOT)
    {
        return { toLight, scale };
    }
    const rho = -dot(unit(light.cameraDirection), toLight);
    const inner = Math.cos(light.Theta / 2);
    const outer = Math.cos(light.Phi / 2);
    const cone = rho > inner
        ? 1
        : (rho <= outer ? 0 : Math.pow((rho - outer) / (inner - outer), light.Falloff));
    return { toLight, scale: scale * cone };
}

/**
 * @param {Object} request
 * @param {ProcessMemory} request.memory
 * @param {number} request.vertexOp   D3DVOP
 * @param {any} request.dest          The vertex buffer written: base, stride, fvf, numVertices.
 * @param {number} request.destIndex
 * @param {number} request.count
 * @param {VertexSource} request.source
 * @param {ProcessingState} request.state
 * @param {number} request.flags      D3DPV
 * @returns {number} HRESULT
 */
function oracleProcessVertices(request){
    const { memory, dest, source, state } = request;
    const destIndex = request.destIndex >>> 0;
    const count = request.count >>> 0;
    if ((request.vertexOp & D3DVOP.TRANSFORM) === 0 || destIndex + count > dest.numVertices)
    {
        return DDERR_INVALIDPARAMS;
    }
    const from = decodeFvf(source.fvf);
    const to = decodeFvf(dest.fvf);
    if (from.preTransformed)
    {
        return DDERR_INVALIDPARAMS;
    }
    const has = (/** @type {import('../webgpu/internal/vertexformat.js').VertexLayout} */ layout,
        /** @type {string} */ name)=>layout.attributes.find(attribute=>attribute.name === name);
    const copying = (request.flags & D3DPV_DONOTCOPYDATA) === 0;

    /** @param {number} address @param {number} floats */
    const readFloats = (address, floats)=>{
        const bytes = memory.from.snapshot(address, floats * 4);
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return Array.from({ length: floats }, (_, k)=>view.getFloat32(k * 4, true));
    };
    /** @param {number} address */
    const readDword = address=>{
        const bytes = memory.from.snapshot(address, 4);
        return (bytes[0] | bytes[1] << 8 | bytes[2] << 16 | bytes[3] << 24) >>> 0;
    };
    /** @param {number} address @param {number[]} values */
    const writeFloats = (address, values)=>{
        const bytes = new Uint8Array(values.length * 4);
        const view = new DataView(bytes.buffer);
        values.forEach((value, k)=>view.setFloat32(k * 4, value, true));
        memory.into.setBytes(address, bytes);
    };
    /** @param {number} address @param {number} value */
    const writeDword = (address, value)=>{
        memory.into.setBytes(address, Uint8Array.of(value & 0xff, (value >>> 8) & 0xff,
            (value >>> 16) & 0xff, (value >>> 24) & 0xff));
    };

    const transformOf = (/** @type {number} */ type)=>state.transforms.get(type) ?? IDENTITY;
    const renderState = (/** @type {number} */ which)=>state.renderStates.get(which) ?? 0;
    const view = transformOf(D3DTS.VIEW);
    const projection = transformOf(D3DTS.PROJECTION);
    const blend = renderState(D3DRS.VERTEXBLEND);
    // The weights a vertex carries, up to as many as the state blends by; a
    // vertex without them is carried by the world matrix alone.
    const weights = blend >= 1 && blend <= 3 ? Math.min(blend, from.blendWeights) : 0;
    const worldViews = Array.from({ length: weights + 1 },
        (_, index)=>multiply(transformOf(D3DTS.WORLD + index), view));
    const normalMatrices = worldViews.map(matrix=>invert(matrix));

    const vp = state.viewport;
    const depthRange = vp.maxDepth > vp.minDepth ? vp.maxDepth - vp.minDepth : DEGENERATE_DEPTH;

    const lighting = (request.vertexOp & D3DVOP.LIGHT) !== 0
        && state.lit;
    const lights = state.lights.map(light=>({
        ...light,
        cameraDirection: transform([light.Direction.x, light.Direction.y, light.Direction.z, 0],
            view).slice(0, 3),
        cameraPosition: transform([light.Position.x, light.Position.y, light.Position.z, 1],
            view).slice(0, 3),
    }));
    const specularOn = renderState(D3DRS.SPECULARENABLE) !== 0;
    const normalize = renderState(D3DRS.NORMALIZENORMALS) !== 0;
    const localViewer = renderState(D3DRS.LOCALVIEWER) !== 0;
    const colorVertex = renderState(D3DRS.COLORVERTEX) !== 0;
    const sceneAmbient = colourOf(renderState(D3DRS.AMBIENT));
    const material = state.material;
    /** A state's dword as the float it holds. @param {number} which */
    const floatState = which=>new Float32Array(Uint32Array.of(renderState(which)).buffer)[0];
    // Vertex fog, which the specular alpha carries when it is on (Wine's
    // test_fog_process_vertices): by depth, or distance with range fog.
    const fogMode = renderState(D3DRS.FOGENABLE) !== 0
        ? renderState(D3DRS.FOGVERTEXMODE) : 0;
    /** @param {number[]} at a camera-space position @returns {number} */
    const fogAt = at=>{
        const d = renderState(D3DRS.RANGEFOGENABLE) !== 0
            ? Math.sqrt(at[0] * at[0] + at[1] * at[1] + at[2] * at[2]) : at[2];
        const start = floatState(D3DRS.FOGSTART);
        const end = floatState(D3DRS.FOGEND);
        const density = floatState(D3DRS.FOGDENSITY);
        /** @param {number} f */
        const clamped = f=>Math.min(1, Math.max(0, f));
        if (fogMode === 3)
        {
            return clamped(end === start ? (d < end ? 1 : 0) : (end - d) / (end - start));
        }
        return clamped(fogMode === 1 ? Math.exp(-density * d) : Math.exp(-((density * d) ** 2)));
    };

    let lastRhw = 0;
    for (let k = 0; k < count; k++)
    {
        /** @param {string} name */
        const at = name=>source.addressOf(name, k);
        const positionAt = /** @type {number} */ (at('position'));
        const position = [...readFloats(positionAt, 3), 1];
        const weightAt = at('blendWeight');
        const given = weights > 0 && weightAt !== null ? readFloats(weightAt, weights) : [];
        const shares = [...given, 1 - given.reduce((sum, weight)=>sum + weight, 0)];

        const camera = [0, 0, 0, 0];
        worldViews.forEach((matrix, index)=>{
            transform(position, matrix).forEach((value, axis)=>{
                camera[axis] += shares[index] * value;
            });
        });
        const clip = transform(camera, projection);
        const rhw = 1 / clip[3];
        lastRhw = rhw;
        const vertexAt = dest.base + (destIndex + k) * to.stride;
        const screen = [
            vp.x + (1 + clip[0] * rhw) * vp.width / 2,
            vp.y + (1 - clip[1] * rhw) * vp.height / 2,
            vp.minDepth + clip[2] * rhw * depthRange,
        ];
        writeFloats(vertexAt, to.preTransformed ? [...screen, rhw] : screen);

        const diffuseAt = at('diffuse');
        const specularAt = at('specular');
        const destDiffuse = has(to, 'diffuse');
        const destSpecular = has(to, 'specular');
        if (lighting)
        {
            const normalAt = at('normal');
            const normal = normalAt === null ? [0, 0, 0] : readFloats(normalAt, 3);
            /** @type {Vector} */
            let n = [0, 0, 0];
            normalMatrices.forEach((inverse, index)=>{
                if (inverse)
                {
                    // The inverse transpose, applied to a row vector: the
                    // inverse's rows are the transpose's columns.
                    const carried = [0, 1, 2].map(axis=>normal[0] * inverse[axis * 4]
                        + normal[1] * inverse[axis * 4 + 1] + normal[2] * inverse[axis * 4 + 2]);
                    n = [n[0] + shares[index] * carried[0], n[1] + shares[index] * carried[1],
                        n[2] + shares[index] * carried[2]];
                }
            });
            if (normalize)
            {
                n = unit(n);
            }
            const point = /** @type {Vector} */ (camera[3] !== 0 && camera[3] !== 1
                ? camera.slice(0, 3).map(value=>value / camera[3])
                : camera.slice(0, 3));
            /** @type {Vector} */
            const toEye = localViewer ? unit([-point[0], -point[1], -point[2]]) : [0, 0, -1];
            const ambient = [0, 0, 0];
            const diffuse = [0, 0, 0];
            const specular = [0, 0, 0];
            for (const light of lights)
            {
                const { toLight, scale } = reach(light, point);
                const lambert = Math.max(dot(n, toLight), 0) * scale;
                const halfway = unit([toLight[0] + toEye[0], toLight[1] + toEye[1],
                    toLight[2] + toEye[2]]);
                const highlight = specularOn
                    ? Math.pow(Math.max(dot(n, halfway), 0), material.Power) * scale
                    : 0;
                ['r', 'g', 'b'].forEach((channel, index)=>{
                    ambient[index] += light.Ambient[channel] * scale;
                    diffuse[index] += light.Diffuse[channel] * lambert;
                    specular[index] += light.Specular[channel] * highlight;
                });
            }
            /** @param {number} which D3DMCS @param {Colour} own @returns {Colour} */
            const sourceOf = (which, own)=>{
                if (colorVertex && which === D3DMCS.COLOR1 && diffuseAt !== null)
                {
                    return colourOf(readDword(diffuseAt));
                }
                if (colorVertex && which === D3DMCS.COLOR2 && specularAt !== null)
                {
                    return colourOf(readDword(specularAt));
                }
                return own;
            };
            const cd = sourceOf(renderState(D3DRS.DIFFUSEMATERIALSOURCE), material.Diffuse);
            const ca = sourceOf(renderState(D3DRS.AMBIENTMATERIALSOURCE), material.Ambient);
            const cs = sourceOf(renderState(D3DRS.SPECULARMATERIALSOURCE),
                material.Specular);
            const ce = sourceOf(renderState(D3DRS.EMISSIVEMATERIALSOURCE),
                material.Emissive);
            const channels = /** @type {const} */ (['r', 'g', 'b']);
            if (destDiffuse)
            {
                const lit = channels.map((channel, index)=>ce[channel]
                    + ca[channel] * (sceneAmbient[channel] + ambient[index])
                    + cd[channel] * diffuse[index]);
                writeDword(vertexAt + destDiffuse.offset,
                    argbOf({ r: lit[0], g: lit[1], b: lit[2], a: cd.a }));
            }
            if (destSpecular)
            {
                const high = channels.map((channel, index)=>cs[channel] * specular[index]);
                writeDword(vertexAt + destSpecular.offset,
                    specularOn ? argbOf({ r: high[0], g: high[1], b: high[2],
                        a: fogMode >= 1 && fogMode <= 3 ? fogAt(camera) : cs.a }) : 0);
            }
        }
        else if (copying)
        {
            if (destDiffuse)
            {
                writeDword(vertexAt + destDiffuse.offset,
                    diffuseAt === null ? 0xffffffff : readDword(diffuseAt));
            }
            if (destSpecular)
            {
                writeDword(vertexAt + destSpecular.offset,
                    specularAt === null ? 0 : readDword(specularAt));
            }
        }

        if (copying)
        {
            const destNormal = has(to, 'normal');
            const normalAt = at('normal');
            if (destNormal && normalAt !== null)
            {
                writeFloats(vertexAt + destNormal.offset, readFloats(normalAt, 3));
            }
            for (let set = 0; set < to.texCoordSets; set++)
            {
                const target = /** @type {any} */ (has(to, `texCoord${set}`));
                const origin = has(from, `texCoord${set}`);
                const coordinateAt = at(`texCoord${set}`);
                if (origin && coordinateAt !== null)
                {
                    const floats = Math.min(floatsOf(target.format), floatsOf(origin.format));
                    writeFloats(vertexAt + target.offset, readFloats(coordinateAt, floats));
                }
            }
        }
    }

    // A position with no reciprocal w of its own still has one written after
    // it, where the next vertex begins (Wine's ddraw7 test_process_vertices);
    // every vertex but the last has that overwritten by its successor.
    if (!to.preTransformed && count > 0 && destIndex + count < dest.numVertices)
    {
        writeFloats(dest.base + (destIndex + count) * to.stride, [lastRhw]);
    }
    return D3D_OK;
}

/** @param {string} format a WebGPU float vertex format */
function floatsOf(format){
    return format === 'float32' ? 1 : Number(format.slice(-1));
}

// --- the gate ---

/** A seeded generator, so a failing round names a case that comes again. @param {number} seed */
function seeded(seed){
    let state = seed >>> 0;
    return ()=>{
        state = (state * 1103515245 + 12345) >>> 0;
        return state / 0x100000000;
    };
}

/**
 * Bits 16 up, two a texture coordinate set: each set's size.
 *
 * @param {() => number} random @param {number} sets
 */
function coordinateSizes(random, sets){
    let bits = 0;
    for (let set = 0; set < sets; set++)
    {
        bits |= Math.floor(random() * 4) << (16 + set * 2);
    }
    return bits;
}

/** @param {() => number} random */
function sourceFvf(random){
    const position = [0x002, 0x006, 0x008, 0x00a][Math.floor(random() * 4)];
    const sets = Math.floor(random() * 4);
    return (position | (random() < 0.5 ? 0x010 : 0) | (random() < 0.2 ? 0x020 : 0)
        | (random() < 0.5 ? 0x040 : 0) | (random() < 0.5 ? 0x080 : 0) | sets << 8
        | coordinateSizes(random, sets)) >>> 0;
}

/** @param {() => number} random */
function destFvf(random){
    const position = random() < 0.7 ? 0x004 : 0x002;
    const sets = Math.floor(random() * 4);
    return (position | (random() < 0.3 ? 0x010 : 0) | (random() < 0.6 ? 0x040 : 0)
        | (random() < 0.5 ? 0x080 : 0) | sets << 8 | coordinateSizes(random, sets)) >>> 0;
}

/** @param {() => number} random */
const colour = random=>({ r: random() * 1.2 - 0.1, g: random(), b: random(), a: random() });
/** @param {() => number} random */
const vector = random=>({ x: random() * 20 - 10, y: random() * 20 - 10, z: random() * 20 - 10 });

/** @param {() => number} random @returns {ProcessingState} */
function deviceState(random){
    /** @type {Record<number, number[]>} */
    const transforms = {};
    for (const type of [D3DTS.VIEW, D3DTS.PROJECTION, D3DTS.WORLD, D3DTS.WORLD + 1,
        D3DTS.WORLD + 2, D3DTS.WORLD + 3])
    {
        // Now and then a singular matrix: the inverse a lit normal needs is null.
        transforms[type] = Array.from({ length: 16 },
            ()=>(random() < 0.15 ? 0 : random() * 4 - 2));
    }
    const minDepth = random();
    /** @type {Record<number, number>} */
    const states = {
        [D3DRS.LIGHTING]: random() < 0.7 ? 1 : 0,
        [D3DRS.VERTEXBLEND]: Math.floor(random() * 5),
        [D3DRS.SPECULARENABLE]: random() < 0.5 ? 1 : 0,
        [D3DRS.NORMALIZENORMALS]: random() < 0.5 ? 1 : 0,
        [D3DRS.LOCALVIEWER]: random() < 0.5 ? 1 : 0,
        [D3DRS.COLORVERTEX]: random() < 0.6 ? 1 : 0,
        [D3DRS.AMBIENT]: Math.floor(random() * 0x100000000),
        [D3DRS.DIFFUSEMATERIALSOURCE]: Math.floor(random() * 3),
        [D3DRS.AMBIENTMATERIALSOURCE]: Math.floor(random() * 3),
        [D3DRS.SPECULARMATERIALSOURCE]: Math.floor(random() * 3),
        [D3DRS.EMISSIVEMATERIALSOURCE]: Math.floor(random() * 3),
        // Vertex fog over every mode and range, the start, end and density as floats.
        [D3DRS.FOGENABLE]: random() < 0.5 ? 1 : 0,
        [D3DRS.FOGVERTEXMODE]: Math.floor(random() * 5),
        [D3DRS.RANGEFOGENABLE]: random() < 0.5 ? 1 : 0,
        [D3DRS.FOGSTART]: floatBits(random() * 4 - 1),
        [D3DRS.FOGEND]: floatBits(random() < 0.1 ? 0 : random() * 8),
        [D3DRS.FOGDENSITY]: floatBits(random() * 2),
    };
    const lights = Array.from({ length: Math.floor(random() * 4) }, ()=>({
        Type: [D3DLIGHTTYPE.POINT, D3DLIGHTTYPE.SPOT, D3DLIGHTTYPE.DIRECTIONAL][
            Math.floor(random() * 3)],
        Diffuse: colour(random), Specular: colour(random), Ambient: colour(random),
        Position: vector(random), Direction: vector(random),
        Range: random() < 0.2 ? random() : random() * 100,
        Falloff: random() * 2, Theta: random() * 2, Phi: 1 + random() * 2,
        Attenuation0: random() < 0.2 ? 0 : random(), Attenuation1: random() * 0.1,
        Attenuation2: random() < 0.5 ? 0 : random() * 0.01,
    }));
    return {
        transforms: new Map(Object.entries(transforms).map(([type, matrix])=>
            [Number(type), matrix])),
        viewport: { x: Math.floor(random() * 64), y: Math.floor(random() * 64),
            width: 1 + Math.floor(random() * 1280), height: 1 + Math.floor(random() * 960),
            minDepth, maxDepth: random() < 0.2 ? minDepth - random() * 0.1 : minDepth + random() },
        renderStates: new Map(Object.entries(states).map(([state, value])=>
            [Number(state), value])),
        lit: (states[D3DRS.LIGHTING] ?? 0) !== 0,
        lights,
        material: { Diffuse: colour(random), Ambient: colour(random), Specular: colour(random),
            Emissive: colour(random), Power: random() * 20 },
    };
}

/** @param {number} value @returns {number} the float's bits */
function floatBits(value){
    return new Uint32Array(Float32Array.of(value).buffer)[0];
}

test('JS and Rust ProcessVertices match the scalar oracle byte for byte', async()=>{
    const random = seeded(7);
    const size = 1 << 16;
    const rust = new Uint8Array(size);
    const port = portOver(rust);
    await openProcessor(port, assert.fail);
    assert.ok(processorFor(port));
    for (let round = 0; round < 1500; round++)
    {
        const ram = new Uint8Array(size);
        const view = new DataView(ram.buffer);
        for (let at = 0; at < size; at += 4)
        {
            // Mostly ordinary numbers, now and then any bits at all.
            if (random() < 0.97)
            {
                view.setFloat32(at, random() * 8 - 4, true);
            }
            else
            {
                view.setUint32(at, Math.floor(random() * 0x100000000), true);
            }
        }
        const fromFvf = sourceFvf(random);
        const toFvf = destFvf(random);
        const layout = decodeFvf(fromFvf);
        const count = Math.floor(random() * 25);
        const sourceIndex = Math.floor(random() * 4);
        // An interleaved buffer, or each attribute a stream of its own.
        const strided = random() < 0.4;
        /** @type {Map<string, { base: number, stride: number }>} */
        const streams = new Map(layout.attributes.map((attribute, index)=>[attribute.name,
            { base: 0x2000 + index * 0x1000, stride: 16 + Math.floor(random() * 4) * 4 }]));
        /** @type {VertexSource} */
        const source = {
            fvf: fromFvf,
            addressOf: (name, k)=>{
                const attribute = layout.attributes.find(entry=>entry.name === name);
                if (!attribute)
                {
                    return null;
                }
                const stream = /** @type {{ base: number, stride: number }} */ (streams.get(name));
                return strided ? stream.base + k * stream.stride
                    : 0x100 + (sourceIndex + k) * layout.stride + attribute.offset;
            },
        };
        const numVertices = 1 + Math.floor(random() * 40);
        const dest = { base: 0x9000, fvf: toFvf, numVertices, stride: decodeFvf(toFvf).stride };
        const destIndex = Math.floor(random() * numVertices);
        const vertexOp = (random() < 0.95 ? D3DVOP.TRANSFORM : 0)
            | (random() < 0.5 ? D3DVOP.LIGHT : 0) | (random() < 0.5 ? D3DVOP.CLIP : 0);
        const flags = random() < 0.3 ? D3DPV_DONOTCOPYDATA : 0;
        const state = deviceState(random);
        /**
         * @param {Uint8Array} memory
         * @param {(request: any) => number} process
         */
        const run = (memory, process)=>process({
            memory: { from: portOver(memory), into: portOver(memory) },
            vertexOp, dest, destIndex, count, source, state, flags,
        });
        const before = ram.slice();
        const after = ram.slice();
        const expected = run(before, oracleProcessVertices);
        const answer = run(after, processVertices);
        const differs = before.findIndex((byte, at)=>byte !== after[at]);
        const what = JSON.stringify({ round, fromFvf: fromFvf.toString(16),
            toFvf: toFvf.toString(16), count, destIndex, numVertices, vertexOp, flags, strided,
            differs });
        rust.set(ram);
        const hr = processVertices({ memory: { from: port, into: port }, vertexOp, dest,
            destIndex, count, source, state, flags });
        assert.equal(hr, answer, what);
        assert.equal(rust.findIndex((byte, i)=>byte !== after[i]), -1, what);
        assert.equal(answer, expected, what);
        assert.equal(differs, -1, what);
    }
});

test('overlapping streams use the guest port and keep unread vertices across growth', async()=>{
    const expected = new Uint8Array(131072);
    const actual = new Uint8Array(expected.length);
    const from = 4096;
    const count = 4096;
    const data = new Float32Array(expected.buffer, from, count * 3);
    for (let i = 0; i < data.length; i++)
    {
        data[i] = Math.sin(i);
    }
    const original = expected.slice();
    const state = { ...deviceState(seeded(5)), renderStates: new Map(), lit: false };
    const source = {
        fvf: 2,
        addressOf: (/** @type {string} */ name, /** @type {number} */ k)=>
            name === 'position' ? from + k * 12 : null,
    };
    const dest = { base: from + 4, fvf: 4, numVertices: count };
    /** @param {ProcessMemory['from']} port */
    const run = port=>processVertices({ memory: { from: port, into: port },
        vertexOp: D3DVOP.TRANSFORM, dest, destIndex: 0, count, source, state, flags: 0 });
    assert.equal(run(portOver(expected)), D3D_OK);
    let faults = 0, reads = 0;
    const raw = portOver(actual);
    const guest = { ...raw,
        snapshot: ()=>assert.fail('staged guest data'),
        u32: (/** @type {number} */ at)=>{
            if (at === from + 4096)
            {
                faults++;
                actual.set(original.subarray(at, at + 4096), at);
            }
            reads++;
            return raw.u32(at);
        },
    };
    await openProcessor(guest, assert.fail);
    for (let round = 1; round <= 2; round++)
    {
        actual.set(original);
        actual.fill(0, from + 4096, from + 8192);
        assert.equal(run(guest), D3D_OK);
        assert.equal(faults, round);
        assert.equal(reads, round * count * 3);
        assert.deepEqual(actual, expected);
    }
    dest.base = 0xfffffff8;
    assert.equal(run(guest), DDERR_INVALIDPARAMS);
    assert.deepEqual(actual, expected);
});
