/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * IDirect3DVertexBuffer7::ProcessVertices and ProcessVerticesStrided: the
 * device's transform and lighting, run on the processor into a vertex buffer
 * the program reads back or draws later.
 *
 * Positions go through the world matrices -- blended by the vertex's weights
 * under D3DRENDERSTATE_VERTEXBLEND -- then the view, the projection and the
 * viewport, and come out as screen x and y, a depth in the viewport's range
 * and the reciprocal of w. Lighting happens in camera space, with each normal
 * carried by the inverse transpose of its world-view matrix, the whole four by
 * four: under a matrix that is not affine that is not the same as its upper
 * three rows, and Wine's ddraw7 test_lighting has such a matrix leave a lit
 * vertex black. A normal is used at the length it arrives with unless
 * D3DRENDERSTATE_NORMALIZENORMALS asks otherwise.
 */

import { D3D_OK, DDERR_INVALIDPARAMS } from './constants.js';
import { D3DFOG, D3DLIGHTTYPE, D3DMCS, D3DRS, D3DTS } from '../d3d8/constants.js';
import { decodeFvf } from '../webgpu/internal/vertexformat.js';
import { IDENTITY } from '../d3d8/matrix.js';
import { bitsFloat } from '../../../system/floats.js';

/** @typedef {ReturnType<typeof import('../d3d9-core/processor.mjs').makeProcessor>} Processor */
// The recording port is shared with D3D8. Only a D3D7 open opts this guest in.
/** @type {WeakMap<object, any> | undefined} */
let processors;

/** @param {any} guest @param {any} [tell] */
export async function openProcessor(guest, tell){
    processors ??= new WeakMap();
    if (processors.has(guest))
    {
        return;
    }
    const entry = { kernel: /** @type {Processor | null} */ (null), tell };
    processors.set(guest, entry);
    try
    {
        // cold: only at a Direct3D open with the Rust option.
        const { processor } = await import('../d3d9-core/processor.mjs');
        // cold: one compilation per guest, shared by all of its devices.
        entry.kernel = await processor();
    }
    catch (e){
        tell?.('Direct3D 7', 'CPU processing in JavaScript: '
            + (e instanceof Error ? e.message : String(e)));
        entry.tell = null;
    }
}

/** @param {any} guest */
export function processorFor(guest){
    const entry = processors?.get(guest);
    if (entry && !entry.kernel && entry.tell)
    {
        entry.tell('Direct3D 7', 'CPU processing in JavaScript while Rust loads');
        entry.tell = null;
    }
    return entry?.kernel;
}

/** D3DVOP: what ProcessVertices is asked to do. */
export const D3DVOP = Object.freeze({
    LIGHT: 0x400,
    TRANSFORM: 0x1,
    CLIP: 0x4,
    EXTENTS: 0x8,
});

/** D3DPV_DONOTCOPYDATA: leave alone what the operation does not compute. */
export const D3DPV_DONOTCOPYDATA = 0x1;

/** The width a depth range is taken as when it is empty or runs backwards. */
const DEGENERATE_DEPTH = 0.001;

/**
 * @typedef {Object} ProcessMemory
 * @property {import('../../../system/port.js').Port} from  the program's memory, the source vertices read from it
 * @property {import('../../../system/port.js').Port} into  where the processed vertices go: the program's memory,
 *     or an execute buffer's own array of them
 *
 * @typedef {Object} ProcessingState  The device's state as a vertex sees it.
 *     Data alone: an object with functions is a device's to what records one (`remote/replay.js`).
 * @property {ReadonlyMap<number, ArrayLike<number>>} transforms  By D3D8 number, those set.
 * @property {{ x: number, y: number, width: number, height: number,
 *   minDepth: number, maxDepth: number }} viewport
 * @property {ReadonlyMap<number, number>} renderStates  Those set.
 * @property {boolean} lit  Whether vertices are lit, which each version says its own way.
 * @property {boolean} [normalsByWorld]  A device of Direct3D 1 to 6: a normal moves
 *           by the world and view matrices themselves, not their inverse transpose.
 * @property {any[]} lights    The enabled ones, as D3DLIGHT7.
 * @property {any} material
 *
 * @typedef {Object} VertexSource
 * @property {number} fvf
 * @property {(attribute: string, vertex: number) => number | null} addressOf
 *           Where one vertex's attribute is, or null for one it does not have; an
 *           attribute's addresses step evenly from one vertex to the next.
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
    if (distance <= light.Range && light.Legacy === true)
    {
        // A Direct3D 1-6 light falls off over the share of its range left.
        const left = (light.Range - distance) / light.Range;
        scale = light.Attenuation0 + light.Attenuation1 * left + light.Attenuation2 * left * left;
    }
    else if (distance <= light.Range)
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
 * One attribute of the source for every vertex processed: its bytes read in
 * one piece, and how far apart two vertices' are -- a source's addresses step
 * evenly from one vertex to the next (`VertexSource`). Null where the source
 * has no such attribute.
 *
 * @param {ProcessMemory} memory @param {VertexSource} source @param {string} name
 * @param {number} count @param {number} bytes  what is read of each vertex's
 * @param {number} [skip]  bytes past the attribute's start where the read begins
 * @returns {{ view: DataView, step: number } | null}
 */
function streamOf(memory, source, name, count, bytes, skip = 0){
    const at = count > 0 ? source.addressOf(name, 0) : null;
    if (at === null)
    {
        return null;
    }
    const first = at + skip;
    const step = count > 1 ? /** @type {number} */ (source.addressOf(name, 1)) - at : 0;
    // A copy: the source may be the destination's own buffer, written as it is read.
    const span = memory.from.snapshot(first, (count - 1) * step + bytes);
    return { view: new DataView(span.buffer, span.byteOffset, span.byteLength), step };
}

/**
 * Whether the fields a vertex has written cover it whole, so the vertices can
 * go to memory in one piece rather than field by field.
 *
 * @param {[number, number][]} fields  each as [offset, bytes]
 * @param {number} stride
 */
function coversVertex(fields, stride){
    let next = 0;
    for (const [offset, bytes] of [...fields].sort((a, b)=>a[0] - b[0]))
    {
        if (offset !== next)
        {
            return false;
        }
        next = offset + bytes;
    }
    return next === stride;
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
export function processVertices(request){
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

    const transformOf = (/** @type {number} */ type)=>state.transforms.get(type) ?? IDENTITY;
    const renderState = (/** @type {number} */ which)=>state.renderStates.get(which) ?? 0;
    const view = transformOf(D3DTS.VIEW);
    const projection = transformOf(D3DTS.PROJECTION);
    const blend = renderState(D3DRS.VERTEXBLEND);
    // The weights a vertex carries, up to as many as the state blends by. A
    // format with none is read as if it had them right after the position,
    // whatever bytes are there (Wine's test_process_vertices, as Windows
    // answers it).
    const carriedWeights = from.blendWeights;
    const weights = blend >= 1 && blend <= 3
        ? (carriedWeights > 0 ? Math.min(blend, carriedWeights) : blend) : 0;
    const worldViews = Array.from({ length: weights + 1 },
        (_, index)=>multiply(transformOf(D3DTS.WORLD + index), view));

    const vp = state.viewport;
    const depthRange = vp.maxDepth > vp.minDepth ? vp.maxDepth - vp.minDepth : DEGENERATE_DEPTH;

    const lighting = (request.vertexOp & D3DVOP.LIGHT) !== 0
        && state.lit;
    // What only lighting reads, made only for a lit draw: inverting matrices
    // and carrying lights into camera space for an unlit one was work nothing
    // saw, every call.
    // A matrix laid out as the inverse is read below: for Direct3D 1 to 6
    // the transpose of the matrix itself, which moves a row vector as the
    // matrix moves a direction (`normalMatrixFor`).
    const normalMatrices = !lighting ? [] : state.normalsByWorld
        ? worldViews.map(matrix=>Array.from({ length: 16 },
            (_, at)=>matrix[(at % 4) * 4 + Math.floor(at / 4)]))
        : worldViews.map(matrix=>invert(matrix));
    const lights = lighting ? state.lights.map(light=>({
        ...light,
        cameraDirection: transform([light.Direction.x, light.Direction.y, light.Direction.z, 0],
            view).slice(0, 3),
        cameraPosition: transform([light.Position.x, light.Position.y, light.Position.z, 1],
            view).slice(0, 3),
    })) : [];
    const specularOn = renderState(D3DRS.SPECULARENABLE) !== 0;
    // The vertex fog factor, which Direct3D writes as the specular colour's
    // alpha, by the camera-space depth -- or the distance, with range fog --
    // under the vertex fog mode; the table mode plays no part (Wine's
    // test_fog_process_vertices). Without vertex fog the alpha is the
    // material's.
    const fogMode = renderState(D3DRS.FOGENABLE) !== 0
        ? renderState(D3DRS.FOGVERTEXMODE) : D3DFOG.NONE;
    const fogStart = bitsFloat(renderState(D3DRS.FOGSTART));
    const fogEnd = bitsFloat(renderState(D3DRS.FOGEND));
    const fogDensity = bitsFloat(renderState(D3DRS.FOGDENSITY));
    const rangeFog = renderState(D3DRS.RANGEFOGENABLE) !== 0;
    /** @param {number} x @param {number} y @param {number} z @returns {number} 0 to 1 */
    const fogOf = (x, y, z)=>{
        const d = rangeFog ? Math.hypot(x, y, z) : z;
        const f = fogMode === D3DFOG.LINEAR
            ? (fogEnd === fogStart ? (d < fogEnd ? 1 : 0) : (fogEnd - d) / (fogEnd - fogStart))
            : fogMode === D3DFOG.EXP ? Math.exp(-fogDensity * d)
                : Math.exp(-((fogDensity * d) ** 2));
        return Math.min(1, Math.max(0, f));
    };
    const vertexFog = fogMode === D3DFOG.LINEAR || fogMode === D3DFOG.EXP
        || fogMode === D3DFOG.EXP2;
    const normalize = renderState(D3DRS.NORMALIZENORMALS) !== 0;
    const localViewer = renderState(D3DRS.LOCALVIEWER) !== 0;
    const colorVertex = renderState(D3DRS.COLORVERTEX) !== 0;
    const sceneAmbient = colourOf(renderState(D3DRS.AMBIENT));
    const material = state.material;

    const destDiffuse = has(to, 'diffuse');
    const destSpecular = has(to, 'specular');
    const destNormal = has(to, 'normal');

    const kernel = processorFor(memory.from);
    if (kernel)
    {
        return kernel.process({ request, count, destIndex, worldViews, normalMatrices, weights,
            projection, vp, depthRange, lighting, lights, normalize, localViewer, specularOn,
            colorVertex, sceneAmbient, vertexFog, fogOf, destDiffuse, destSpecular, destNormal,
            copying, from, to, has, floatsOf });
    }

    // The source read once a call, an attribute a piece, rather than a few
    // bytes a vertex at a time.
    const positions = /** @type {{ view: DataView, step: number }} */ (
        streamOf(memory, source, 'position', count, 12));
    const weighting = weights === 0 ? null : carriedWeights > 0
        ? streamOf(memory, source, 'blendWeight', count, weights * 4)
        : streamOf(memory, source, 'position', count, weights * 4, 12);
    const diffuses = streamOf(memory, source, 'diffuse', count, 4);
    const speculars = streamOf(memory, source, 'specular', count, 4);
    const normals = lighting || (copying && destNormal)
        ? streamOf(memory, source, 'normal', count, 12) : null;
    /** @type {{ offset: number, floats: number, stream: { view: DataView, step: number } }[]} */
    const coordinates = [];
    for (let set = 0; set < (copying ? to.texCoordSets : 0); set++)
    {
        const target = /** @type {any} */ (has(to, `texCoord${set}`));
        const origin = has(from, `texCoord${set}`);
        const floats = origin ? Math.min(floatsOf(target.format), floatsOf(origin.format)) : 0;
        const stream = origin
            ? streamOf(memory, source, `texCoord${set}`, count, floats * 4) : null;
        if (stream)
        {
            coordinates.push({ offset: target.offset, floats, stream });
        }
    }

    // The vertices written into one piece, and what of each is written: the
    // whole run goes to memory at once when that covers every vertex.
    const stride = to.stride;
    const out = new Uint8Array(count * stride);
    const written = new DataView(out.buffer);
    /** @type {[number, number][]} */
    const fields = [[0, to.preTransformed ? 16 : 12]];
    if (destDiffuse && (lighting || copying))
    {
        fields.push([destDiffuse.offset, 4]);
    }
    if (destSpecular && (lighting || copying))
    {
        fields.push([destSpecular.offset, 4]);
    }
    if (copying && destNormal && normals)
    {
        fields.push([destNormal.offset, 12]);
    }
    for (const coordinate of coordinates)
    {
        fields.push([coordinate.offset, coordinate.floats * 4]);
    }

    // Each vertex's share of each world matrix: its weights and what they
    // leave; a vertex that carries none has the first matrix whole. With
    // weights asked of a source that has none, the matrices past the first
    // get no number at all, as an array read past its end gives.
    const shares = new Float64Array(weights + 1).fill(Number.NaN);
    shares[0] = 1;
    let lastRhw = 0;
    for (let k = 0; k < count; k++)
    {
        const at = k * stride;
        const position = k * positions.step;
        const px = positions.view.getFloat32(position, true);
        const py = positions.view.getFloat32(position + 4, true);
        const pz = positions.view.getFloat32(position + 8, true);
        if (weighting)
        {
            let sum = 0;
            for (let index = 0; index < weights; index++)
            {
                const weight = weighting.view.getFloat32(k * weighting.step + index * 4, true);
                shares[index] = weight;
                sum += weight;
            }
            shares[weights] = 1 - sum;
        }

        // The arithmetic in the order it always had, so a vertex comes out
        // the same to the last bit: each matrix's row-vector product, summed
        // into camera space by share, then the projection.
        let c0 = 0;
        let c1 = 0;
        let c2 = 0;
        let c3 = 0;
        for (let index = 0; index <= weights; index++)
        {
            const m = worldViews[index];
            const share = shares[index];
            c0 += share * (px * m[0] + py * m[4] + pz * m[8] + m[12]);
            c1 += share * (px * m[1] + py * m[5] + pz * m[9] + m[13]);
            c2 += share * (px * m[2] + py * m[6] + pz * m[10] + m[14]);
            c3 += share * (px * m[3] + py * m[7] + pz * m[11] + m[15]);
        }
        const p = projection;
        const clip0 = c0 * p[0] + c1 * p[4] + c2 * p[8] + c3 * p[12];
        const clip1 = c0 * p[1] + c1 * p[5] + c2 * p[9] + c3 * p[13];
        const clip2 = c0 * p[2] + c1 * p[6] + c2 * p[10] + c3 * p[14];
        const clip3 = c0 * p[3] + c1 * p[7] + c2 * p[11] + c3 * p[15];
        const rhw = 1 / clip3;
        lastRhw = rhw;
        written.setFloat32(at, vp.x + (1 + clip0 * rhw) * vp.width / 2, true);
        written.setFloat32(at + 4, vp.y + (1 - clip1 * rhw) * vp.height / 2, true);
        written.setFloat32(at + 8, vp.minDepth + clip2 * rhw * depthRange, true);
        if (to.preTransformed)
        {
            written.setFloat32(at + 12, rhw, true);
        }

        if (lighting)
        {
            const camera = [c0, c1, c2, c3];
            const normal = normals === null ? [0, 0, 0]
                : [0, 4, 8].map(axis=>normals.view.getFloat32(k * normals.step + axis, true));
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
                if (colorVertex && which === D3DMCS.COLOR1 && diffuses !== null)
                {
                    return colourOf(diffuses.view.getUint32(k * diffuses.step, true));
                }
                if (colorVertex && which === D3DMCS.COLOR2 && speculars !== null)
                {
                    return colourOf(speculars.view.getUint32(k * speculars.step, true));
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
                written.setUint32(at + destDiffuse.offset,
                    argbOf({ r: lit[0], g: lit[1], b: lit[2], a: cd.a }), true);
            }
            if (destSpecular)
            {
                const high = channels.map((channel, index)=>cs[channel] * specular[index]);
                written.setUint32(at + destSpecular.offset,
                    specularOn ? argbOf({ r: high[0], g: high[1], b: high[2],
                        a: vertexFog ? fogOf(c0, c1, c2) : cs.a }) : 0, true);
            }
        }
        else if (copying)
        {
            if (destDiffuse)
            {
                written.setUint32(at + destDiffuse.offset, diffuses === null ? 0xffffffff
                    : diffuses.view.getUint32(k * diffuses.step, true), true);
            }
            if (destSpecular)
            {
                written.setUint32(at + destSpecular.offset, speculars === null ? 0
                    : speculars.view.getUint32(k * speculars.step, true), true);
            }
        }

        if (copying && destNormal && normals)
        {
            for (let axis = 0; axis < 12; axis += 4)
            {
                // As words, here and below: a NaN's bits do not outlive a number.
                written.setUint32(at + destNormal.offset + axis,
                    normals.view.getUint32(k * normals.step + axis, true), true);
            }
        }
        for (const { offset, floats, stream } of coordinates)
        {
            for (let index = 0; index < floats; index++)
            {
                written.setUint32(at + offset + index * 4,
                    stream.view.getUint32(k * stream.step + index * 4, true), true);
            }
        }
    }

    if (count > 0)
    {
        const base = dest.base + destIndex * stride;
        if (coversVertex(fields, stride))
        {
            memory.into.setBytes(base, out);
        }
        else
        {
            for (let k = 0; k < count; k++)
            {
                for (const [offset, bytes] of fields)
                {
                    const at = k * stride + offset;
                    memory.into.setBytes(base + at, out.subarray(at, at + bytes));
                }
            }
        }
    }
    // A position with no reciprocal w of its own still has one written after
    // it, where the next vertex begins (Wine's ddraw7 test_process_vertices);
    // every vertex but the last has that overwritten by its successor.
    if (!to.preTransformed && count > 0 && destIndex + count < dest.numVertices)
    {
        const rhw = new Uint8Array(4);
        new DataView(rhw.buffer).setFloat32(0, lastRhw, true);
        memory.into.setBytes(dest.base + (destIndex + count) * stride, rhw);
    }
    return D3D_OK;
}

/** @param {string} format a WebGPU float vertex format */
function floatsOf(format){
    return format === 'float32' ? 1 : Number(format.slice(-1));
}
