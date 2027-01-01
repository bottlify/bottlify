/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where a Direct3D 8 draw becomes commands on the backend.
 *
 * The device in `device.js` models what a program can observe; this file is
 * what happens underneath when the device has a backend to draw on. Nothing
 * here is reachable through a COM table, and nothing here validates a call --
 * by the time a draw arrives it is legal, and the only questions left are what
 * pipeline it needs, which bytes it reads, and where they are.
 *
 * Draws are recorded, not encoded. A pipeline is compiled asynchronously and a
 * guest call returns synchronously, so the frame is a list of commands that is
 * replayed onto one backend frame once every pipeline it needs exists. That
 * replay is where the backend's own rules are honoured: one encoder and one
 * submit per frame, a fresh pass whenever the target changes, a fresh bind
 * group cache with every pass, and one uniform block per draw rather than one
 * rewritten between draws. The recording captures the buffer *generation* a
 * draw was issued against, because a lock with DISCARD between recording and
 * replay renames the buffer and the draw must still read the old one.
 *
 * Guest memory is the boundary. A locked buffer or texture hands the program an
 * address, the program writes there, and the unlock is when those bytes are
 * read back and handed to the backend under the lock flags the program gave.
 * Nothing here reads guest memory at any other time, and the user-pointer draws
 * take bytes rather than addresses for the same reason.
 *
 * Pixels are the engine's own: a colour target is `bgra8unorm`, so a D3DCOLOR
 * texel is uploaded as it lies in memory and a D3DCOLOR vertex colour is
 * swizzled by the shader. Every other texture format is expanded to that one on
 * upload, in integer arithmetic that is the same on every machine.
 */

import {
    ByteWindow, GuestSpan, putBytes, putRows, sourceFields, viewOf,
} from '../internal/guest-span.js';
import { visitRecords } from '../internal/guest-records.js';
import { wordsOf } from '../internal/buffer-words.js';
import { RESERVE_BYTES, SETTLE_FRAMES, Use } from '../../cache/scratch.js';
import { bufferKind, createHeldBy, inGuestAlone } from '../internal/held-by.js';
import { writeRange } from '../../../system/port.js';
import { floatBits } from '../../../system/floats.js';
import { createFrameHistory } from './frame-history.js';
import { IDENTITY, multiplyMatrices } from './matrix.js';
import { vertexCountOf } from './primitives.js';
import { HashedStates } from './statehash.js';
import {
    LastSampled, NO_ADDRESS_VARIANT, addressVariantOf, createSamplings, lodBiasOf, onesKey,
    putLodBias, textureDimensionOf, variantsKey,
} from './sampling.js';
import { createDynamicVerify } from './verify-dynamic.js';
import {
    COLORWRITEENABLE_ALPHA, COORD_SET_MASK, D3DBLEND, D3DCLEAR, D3DCMP, D3DCULL, D3DFILL, D3DFMT,
    D3DFMT_INDEX, D3DFOG, D3DLOCK, D3DPOOL, D3DPT, D3DRS, D3DSHADE, D3DTA, D3DTADDRESS, D3DTEXF,
    D3DSTENCILOP, D3DTOP, D3DTS, D3DTSS, D3DUSAGE, D3DZB, D3D_OK, FORMAT_INFO, argumentsRead,
    isCompressed, surfaceBytes, surfacePitch,
} from './constants.js';
import { FVF, POSITION_MASK, decodeFvf } from '../webgpu/internal/vertexformat.js';
import { D3DLOCK_NO_DIRTY_UPDATE, levelExtent } from '../d3d9/resources.js';
import { D3DRS as D3DRS9, sampledOnes } from '../d3d9/constants.js';
import { resourceId } from '../webgpu/internal/bindings.js';
import { KeptBlock, UniformBlock } from '../webgpu/internal/kept-block.js';
import {
    constantsStand, createProgramCache, formConstants, keptConstants, layConstants, programKey,
    samplerDimension, shapeKey, vertexLayoutOf,
} from '../webgpu/internal/programmable.js';
import {
    FOG_RANGE_LOCATION, HYBRID_CONSTANTS, HYBRID_LIGHTING, VERTEX_SAMPLER_BINDING, fixedVertexStage,
    translateShader, varyingLocation,
} from '../d3d9/wgsl.js';
import { createShaderUse } from './shader-use.js';
import {
    D3DSAMP, D3DTSS9, D3DVERTEXTEXTURESAMPLER0, SAMPLER_COUNT, SAMPLER_STATE_KEY,
} from '../d3d9/samplerstates.js';
import { D3DDECLUSAGE, MAX_STREAMS } from '../d3d9/declaration.js';
import { firstVertices, hexOf } from './first-vertices.js';
import { LEGACY_STAGES, OPCODE, REGISTER } from '../d3d9/shader.js';
import { createS3tcDecoder, decodeAlphaBlock } from '../../media/internal/s3tc.js';
import { createTexelStore } from '../internal/texel-store.js';
import { depthWriteBuffer } from '../webgpu/internal/depth.js';
import { storedToHalves } from '../d3d9/half.js';
import { passedSamples, reachableArea } from '../webgpu/internal/occlusion.js';
import { Mark } from '../internal/mark.js';
import { drewPast } from '../webgpu/internal/gpu-work.js';
import { DirtyLevels } from './dirty-levels.js';
import { HANDED } from '../internal/handed.js';
import { FrameCommands, blankBindings } from './frame-commands.js';
import { WRITTEN_SPANS, changedSpans, pageMarksOf, writtenSpans }
    from '../webgpu/internal/changed.js';
import {
    CLIP_LOCATION, clipStateOf, fixedFragmentStage, generates, generationOf,
    readsNormal, tailOf, coordinateTransformOf, vertexTailOf,
} from '../webgpu/internal/fixedfunction.js';
import { FOG_SOURCE, fogSourceOf, pipelineKey } from '../webgpu/internal/pipeline.js';
import { ASTC_BLOCKS, hasFourthColour } from '../webgpu/internal/astc.js';
import { ObjectCache } from '../webgpu/internal/object-cache.js';
import { createWordTable } from '../webgpu/internal/word-table.js';
import { createPipelineWaits } from '../webgpu/internal/pipeline-waits.js';
import { COMMAND_BYTES, RECORDING_BYTES } from '../internal/recorded.js';
import { onNow } from '../../cache/scratch.js';
import { createShaderTexts } from '../webgpu/internal/shader-text.js';
import { bitsFloat, fromHalf, toHalf } from '../../../system/floats.js';
import { toBase64 } from '../../../system/base64.js';
import { fnv1a } from '../../../system/hash.js';

/**
 * Direct3D 7's D3DRENDERSTATE_COLORKEYENABLE. Its number is free in Direct3D
 * 8 and 9, which never set it, so only a Direct3D 7 device keys a draw.
 */
const D3DRENDERSTATE_COLORKEYENABLE = 41;

/**
 * The buffer a stream with nothing bound reads from: WebGPU's default
 * largest stride, so any member read at a stride of zero lies inside it.
 */
const ZERO_STREAM_BYTES = 2048;

/** A count no draw of a frame could fall short of: what `occlusion: 'visible'` answers. */
const OCCLUSION_ALL_VISIBLE = 0x00ffffff;

/** A stage state's DWORD, as the D3D8 header lays it out. */
const D3DTA_SELECTMASK = D3DTA.SELECTMASK;

/**
 * The two lighting structures, written here rather than referenced from the
 * device that owns them: the devices already reach this file, and a type that
 * pointed back at one of them would close a cycle the boundary check refuses.
 *
 * @typedef {{ r: number, g: number, b: number, a: number }} ColourValue
 *
 * @typedef {Object} Material  D3DMATERIAL8.
 * @property {ColourValue} Diffuse
 * @property {ColourValue} Ambient
 * @property {ColourValue} Specular
 * @property {ColourValue} Emissive
 * @property {number} Power
 *
 * @typedef {Object} Light  D3DLIGHT8.
 * @property {number} Type          D3DLIGHTTYPE.
 * @property {ColourValue} Diffuse
 * @property {ColourValue} Specular
 * @property {ColourValue} Ambient
 * @property {{ x: number, y: number, z: number }} Position
 * @property {{ x: number, y: number, z: number }} Direction
 *     The direction the light travels, not the direction towards it.
 * @property {number} Range
 * @property {number} Falloff
 * @property {number} Attenuation0
 * @property {number} Attenuation1
 * @property {number} Attenuation2
 * @property {number} Theta         The inner cone's full angle, in radians.
 * @property {number} Phi           The outer cone's.
 * @property {boolean} [Legacy]     A light of Direct3D 1 to 6, which falls off by
 *     the share of its range left rather than by the distance (Wine's ddraw2
 *     and ddraw4 test_specular_lighting).
 */

/**
 * The matrix elements a two-dimensional texture coordinate passes through:
 * Direct3D extends (u, v) with a third component of one, so the coordinate
 * goes through the first two columns of the first three rows, and a program
 * that scrolls a texture puts its offset in the third row. Read from the
 * fourth, every such offset is zero and every sprite sheet shows its first
 * cell -- a picture, not an error.
 */
const PLANAR_ROWS = Object.freeze([0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15]);

/** What those elements hold when the transform moves nothing: the identity, by columns. */
const PLANAR_IDENTITY = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** Textures whose texels a dumping run keeps. Enough to find one, not a heap dump. */
const TEXTURE_DUMP_LIMIT = 96;

/** Distinct cascade truncations a run keeps, so a report names them without a flood. */
const TRUNCATION_SAMPLES = 8;

/** Stages a device has. Every one past the cascade's end is ignored, not an error. */
export const STAGE_COUNT = 8;

// --- pure arithmetic, exported so the byte-exact tests can hold it to account ---

/**
 * A point as a row vector through a matrix, homogeneous coordinate included.
 *
 * @param {ArrayLike<number>} m
 * @param {readonly number[]} point  x, y, z
 * @returns {number[]} x, y, z, w
 */
export function transformPosition(m, point){
    const [x, y, z] = point;
    return [
        x * m[0] + y * m[4] + z * m[8] + m[12],
        x * m[1] + y * m[5] + z * m[9] + m[13],
        x * m[2] + y * m[6] + z * m[10] + m[14],
        x * m[3] + y * m[7] + z * m[11] + m[15],
    ];
}

/** @typedef {import('../internal/guest-span.js').ByteSource} ByteSource */
/** @typedef {import('../internal/guest-span.js').ByteData} ByteData */

/** Indices at an arbitrary byte alignment, used only while the draw is consumed. */
class GuestIndices {
    /** @param {GuestSpan} source @param {number} size */
    constructor(source, size){
        this.source = source;
        this.size = size;
        this.length = Math.floor(source.length / size);
    }
}

/** @typedef {GuestIndices | ArrayLike<number>} IndexOrder */

/**
 * The indices of a span of guest memory, read where they lie.
 *
 * @param {GuestSpan} span @param {number} size  an index's bytes
 * @param {boolean} whole  whether they are all read before anything else of guest memory is,
 *     which ends the window a view of them is
 * @returns {IndexOrder}
 */
function guestOrder(span, size, whole){
    const direct = whole ? span.guest.contiguous(span.address, span.length) : null;
    return direct && direct.byteOffset % size === 0 ? indicesFrom(direct, size)
        : new GuestIndices(span, size);
}

/** @param {IndexOrder} order @param {number} index */
function indexAt(order, index){
    if (order instanceof GuestIndices)
    {
        const { guest, address } = order.source;
        return order.size === 2 ? guest.u16(address + index * 2) : guest.u32(address + index * 4);
    }
    return order[index];
}

/**
 * When both arrays are in guest memory the next index read ends the
 * vertex window. Use scalar reads for interleaved diagnostic access.
 * @param {ByteSource} vertices @param {IndexOrder | null} indices
 */
function drawFields(vertices, indices){
    if (!(vertices instanceof GuestSpan) || !(indices instanceof GuestIndices))
    {
        return sourceFields(vertices);
    }
    const { guest, address } = vertices;
    return {
        getUint8: (/** @type {number} */ at)=>guest.u8(address + at),
        getFloat32: (/** @type {number} */ at)=>guest.f32(address + at),
    };
}

/** @param {ByteSource} source */
function retainedDrawBytes(source){
    const into = new Uint8Array(source.length);
    putBytes(into, 0, source);
    return into;
}

/** @param {ByteSource} source */
function drawText(source){
    if (!(source instanceof GuestSpan))
    {
        return toBase64(source);
    }
    const whole = Math.floor(source.length / 3);
    let text = '';
    visitRecords(source.guest.foldBytes, source.address, whole, 3, bytes=>{
        text += toBase64(bytes);
    });
    if (whole * 3 !== source.length)
    {
        text += toBase64(retainedDrawBytes(source.subarray(whole * 3)));
    }
    return text;
}

/**
 * Where a draw lands on its target, in target pixels.
 *
 * The extent of its vertices, not their coverage: the box the transformed
 * corners span. That is what answers "which draw painted this patch of the
 * frame", and it costs one transform per vertex rather than a rasteriser.
 *
 * A vertex whose clip w is not positive is behind the eye and has no screen
 * position; dividing by it anyway throws the box out to either infinity and
 * swallows every other vertex in it, so those are counted and dropped.
 *
 * @typedef {Object} ScreenDraw
 * @property {ArrayLike<number>} worldViewProjection
 * @property {import('../webgpu/contract.js').ViewportState} viewport
 * @property {boolean} preTransformed  Already in target pixels.
 * @property {ByteSource} vertices     From the first vertex the draw reads.
 * @property {number} stride
 * @property {IndexOrder | null} indices  Relative to that first vertex.
 */

/**
 * Depth is reported beside position, because the far plane is a clip too:
 * a vertex whose clip z exceeds its w is cut away with every triangle it is
 * in, and a surface built to sit exactly on the far plane -- a sky -- is the
 * one this decides frame by frame. `before` counts vertices nearer than the
 * near plane among those in front of the eye, `beyond` those past the far
 * plane, `depth` spans their z/w and `eye` their clip w -- the eye-space
 * distance a vertex is fogged by.
 *
 * @param {ScreenDraw} draw
 * `nearest` lists the clip w of the vertices closest to the eye plane, behind
 * or before it: a triangle with a vertex on that plane is interpolated through
 * a division by nothing, and what it paints is decided by rounding.
 *
 * @returns {{ points: number[][], behind: number, before: number, beyond: number,
 *            depth: [number, number], eye: [number, number], nearest: number[] }}
 */
function screenPositions(draw){
    const { rect } = draw.viewport;
    const bytes = draw.vertices;
    const view = drawFields(bytes, draw.indices);
    const total = draw.indices
        ? draw.indices.length
        : Math.floor(bytes.length / draw.stride);
    /** @type {number[][]} */
    const points = [];
    let behind = 0;
    let before = 0;
    let beyond = 0;
    /** @type {[number, number]} */
    const depth = [Infinity, -Infinity];
    /** @type {[number, number]} */
    const eye = [Infinity, -Infinity];
    /** @type {number[]} */
    const nearest = [];
    for (let index = 0; index < total; index++)
    {
        const at = (draw.indices ? indexAt(draw.indices, index) : index) * draw.stride;
        if (at < 0 || at + 12 > bytes.length)
        {
            continue;
        }
        let x = view.getFloat32(at, true);
        let y = view.getFloat32(at + 4, true);
        if (!draw.preTransformed)
        {
            const clip = transformPosition(draw.worldViewProjection,
                [x, y, view.getFloat32(at + 8, true)]);
            nearest.push(clip[3]);
            if (!(clip[3] > 0))
            {
                behind++;
                continue;
            }
            const z = clip[2] / clip[3];
            if (z < 0)
            {
                before++;
            }
            else if (z > 1)
            {
                beyond++;
            }
            depth[0] = Math.min(depth[0], z);
            depth[1] = Math.max(depth[1], z);
            eye[0] = Math.min(eye[0], clip[3]);
            eye[1] = Math.max(eye[1], clip[3]);
            x = rect.x + (clip[0] / clip[3] * 0.5 + 0.5) * rect.width;
            y = rect.y + (0.5 - clip[1] / clip[3] * 0.5) * rect.height;
        }
        // The vertex it came from rides along: a caller matching a corner
        // against what the vertex carried there cannot recover it otherwise,
        // because vertices behind the eye leave no gap in this list.
        points.push([x, y, at]);
    }
    nearest.sort((left, right)=>Math.abs(left) - Math.abs(right));
    return { points, behind, before, beyond, depth, eye, nearest: nearest.slice(0, 5) };
}

/**
 * The box those positions span, in whole pixels.
 *
 * @param {ScreenDraw} draw
 * @returns {{ x0: number, y0: number, x1: number, y1: number, behind: number,
 *            before: number, beyond: number, depth: [number, number],
 *            eye: [number, number], nearest: number[] } | null}
 */
export function screenExtent(draw){
    const { points, behind, before, beyond, depth, eye, nearest } = screenPositions(draw);
    if (points.length === 0)
    {
        return null;
    }
    return {
        x0: Math.round(Math.min(...points.map(point=>point[0]))),
        y0: Math.round(Math.min(...points.map(point=>point[1]))),
        x1: Math.round(Math.max(...points.map(point=>point[0]))),
        y1: Math.round(Math.max(...points.map(point=>point[1]))),
        behind,
        before,
        beyond,
        depth,
        eye,
        nearest,
    };
}

/**
 * A D3DCOLOR (A8R8G8B8 as one DWORD) as the four floats a shader reads.
 *
 * @param {number} dword @param {{ r: number, g: number, b: number, a: number }} [into]
 * @returns {{ r: number, g: number, b: number, a: number }}
 */
export function colorToFloats(dword, into = { r: 0.5, g: 0.5, b: 0.5, a: 0.5 }){
    into.r = ((dword >>> 16) & 0xff) / 255;
    into.g = ((dword >>> 8) & 0xff) / 255;
    into.b = (dword & 0xff) / 255;
    into.a = (dword >>> 24) / 255;
    return into;
}

/**
 * A point list, which is drawn at its size -- a quad a point -- where WebGPU
 * would draw a pixel. A triangle filled as points (D3DFILL_POINT) is not one,
 * and draws WebGPU's own.
 */
const POINT_QUADS = 'point-quads';

/**
 * The WebGPU topology a primitive type draws as when its vertices come in
 * order, or POINT_QUADS. Fans have no counterpart and are always expanded.
 *
 * @type {Readonly<Record<number, string>>}
 */
const TOPOLOGY = Object.freeze({
    [D3DPT.POINTLIST]: POINT_QUADS,
    [D3DPT.LINELIST]: 'line-list',
    [D3DPT.LINESTRIP]: 'line-strip',
    [D3DPT.TRIANGLELIST]: 'triangle-list',
    [D3DPT.TRIANGLESTRIP]: 'triangle-strip',
});

/**
 * A draw of vertices in order; a point list's as six corners an instance,
 * the instance its point.
 *
 * @param {any} pass @param {{ count: number, first: number, points?: boolean }} command
 */
const drawInOrder = (pass, command)=>(command.points
    ? pass.draw(6, command.count, 0, command.first)
    : pass.draw(command.count, 1, command.first));

/** @type {Readonly<Record<number, string>>} */
const LIST_OF = Object.freeze({
    [D3DPT.LINESTRIP]: 'line-list',
    [D3DPT.TRIANGLESTRIP]: 'triangle-list',
    [D3DPT.TRIANGLEFAN]: 'triangle-list',
});

/**
 * Indices as words, read where their bytes lie: every caller is done with
 * them before the bytes can change. Copied only where they lie off the
 * element's alignment, which a typed view cannot start at.
 *
 * @param {Uint8Array} bytes
 * @param {number} elementBytes  2 or 4
 * @returns {Uint16Array | Uint32Array}
 */
export function indicesFrom(bytes, elementBytes){
    const aligned = bytes.byteOffset % elementBytes === 0 ? bytes : bytes.slice();
    return elementBytes === 2
        ? new Uint16Array(aligned.buffer, aligned.byteOffset, aligned.byteLength >>> 1)
        : new Uint32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength >>> 2);
}

/**
 * The first `count` indices a draw was handed.
 *
 * @param {ByteData} data @param {number} count @param {number} size  an index's
 *     bytes @param {boolean} [whole]  as `guestOrder`'s: points and dumps read vertices between
 * @returns {IndexOrder}
 */
function userOrder(data, count, size, whole = false){
    const bytes = viewOf(data).subarray(0, count * size);
    return bytes instanceof GuestSpan ? guestOrder(bytes, size, whole) : indicesFrom(bytes, size);
}

/**
 * A strip or fan, rewritten as the list it draws.
 *
 * Indexed strips need a strip index format the pipeline does not declare, and
 * fans do not exist at all, so both become lists here. A strip alternates its
 * winding on every odd triangle so that all of them face the same way; the
 * rewrite keeps that, because a cull mode that discards half the strip is not
 * something a test on a list would notice.
 *
 * Each triangle also starts at the vertex Direct3D takes a flat-shaded
 * triangle's colours from, since the list's first vertex is the one flat
 * interpolation reads: a strip triangle's first, and a fan triangle's first
 * after the hub (EXT_provoking_vertex, issue 7, records the latter as
 * DirectX 9's). Rotating a triangle's vertices keeps its winding.
 *
 * @param {number} type
 * @param {IndexOrder} indices  The vertex indices in strip or fan order.
 * @returns {Uint16Array | Uint32Array}
 */
export const listIndices = (type, indices)=>listOf(type, indices, D3DFILL.SOLID);

/**
 * Triangles under D3DRS_FILLMODE WIREFRAME or POINT, rewritten as the lines
 * or points they draw: each triangle's three edges, or its three vertices.
 * WebGPU has no fill mode, so the topology is what carries it.
 *
 * @param {number} type  D3DPT, a triangle type
 * @param {IndexOrder} indices  The vertex indices in the type's order.
 * @param {number} fill  D3DFILL, WIREFRAME or POINT
 * @returns {Uint16Array | Uint32Array}
 */
export const filledIndices = (type, indices, fill)=>listOf(type, indices, fill);

/**
 * The list a draw is rewritten as, in an array of its own: for one made once and kept.
 *
 * @param {number} type @param {IndexOrder} indices @param {number} fill
 */
function listOf(type, indices, fill){
    const length = listLength(type, indices.length, fill);
    const size = listIndexBytes(indices);
    const bytes = new Uint8Array(length * size);
    putList(bytes, 0, size, type, indices, fill);
    return size === 2 ? new Uint16Array(bytes.buffer) : new Uint32Array(bytes.buffer);
}

/**
 * How many indices the list has: a wireframe triangle's three edges are six.
 *
 * @param {number} type @param {number} count @param {number} fill
 */
function listLength(type, count, fill){
    const edges = fill === D3DFILL.WIREFRAME ? 6 : 3;
    switch (type)
    {
        case D3DPT.LINESTRIP: return 2 * Math.max(0, count - 1);
        case D3DPT.TRIANGLESTRIP: case D3DPT.TRIANGLEFAN: return edges * Math.max(0, count - 2);
        case D3DPT.TRIANGLELIST:
            if (fill !== D3DFILL.SOLID)
            {
                return edges * Math.floor(count / 3);
            }
            // As it is already.
            // falls through
        default: throw new Error(`Primitive type ${type} is already a list`);
    }
}

/** An index's bytes in the list: two unless one needs more. @param {IndexOrder} indices */
function listIndexBytes(indices){
    if (indices instanceof Uint16Array || (indices instanceof GuestIndices && indices.size === 2))
    {
        return 2;
    }
    for (let i = 0; i < indices.length; i++)
    {
        if (indexAt(indices, i) > 0xffff)
        {
            return 4;
        }
    }
    return 2;
}

/**
 * The list written a byte at a time where it is drawn from: no array of it, nor a view of the
 * place, is made for a draw.
 *
 * @param {Uint8Array} into @param {number} at @param {number} size  an index's bytes
 * @param {number} type @param {IndexOrder} indices @param {number} fill
 */
function putList(into, at, size, type, indices, fill){
    const count = indices.length;
    const step = size * (fill === D3DFILL.WIREFRAME ? 6 : 3);
    switch (type)
    {
        case D3DPT.LINESTRIP:
            for (let index = 0; index + 1 < count; index++, at += size * 2)
            {
                putIndex(into, at, size, indexAt(indices, index));
                putIndex(into, at + size, size, indexAt(indices, index + 1));
            }
            break;
        case D3DPT.TRIANGLESTRIP:
            for (let index = 0; index + 2 < count; index++, at += step)
            {
                const odd = index & 1;
                putTriangle(into, at, size, fill, indexAt(indices, index),
                    indexAt(indices, index + 1 + odd), indexAt(indices, index + 2 - odd));
            }
            break;
        case D3DPT.TRIANGLEFAN:
            for (let index = 1; index + 1 < count; index++, at += step)
            {
                putTriangle(into, at, size, fill, indexAt(indices, index),
                    indexAt(indices, index + 1), indexAt(indices, 0));
            }
            break;
        default:
            for (let index = 0; index + 2 < count; index += 3, at += step)
            {
                putTriangle(into, at, size, fill, indexAt(indices, index),
                    indexAt(indices, index + 1), indexAt(indices, index + 2));
            }
    }
}

/**
 * @param {Uint8Array} into @param {number} at @param {number} size @param {number} fill
 * @param {number} a @param {number} b @param {number} c
 */
function putTriangle(into, at, size, fill, a, b, c){
    putIndex(into, at, size, a);
    putIndex(into, at + size, size, b);
    if (fill !== D3DFILL.WIREFRAME)
    {
        putIndex(into, at + size * 2, size, c);
        return;
    }
    putIndex(into, at + size * 2, size, b);
    putIndex(into, at + size * 3, size, c);
    putIndex(into, at + size * 4, size, c);
    putIndex(into, at + size * 5, size, a);
}

/** @param {Uint8Array} into @param {number} at @param {number} size @param {number} index */
function putIndex(into, at, size, index){
    into[at] = index;
    into[at + 1] = index >>> 8;
    if (size === 4)
    {
        into[at + 2] = index >>> 16;
        into[at + 3] = index >>> 24;
    }
}

/** @typedef {Uint8Array | import('../../cache/scratch.js').Scratch} TexelRoom */

/**
 * A colour format's expansion of `count` texels to the format the backend
 * samples, into `room` where it is given.
 *
 * @typedef {(pixels: Uint8Array, count: number,
 *     room?: TexelRoom) => Uint8Array} Expansion
 */

/**
 * `length` bytes a converter writes: of `room` where it is given (`expandTexels`),
 * else of their own.
 *
 * @param {TexelRoom | undefined} room @param {number} length
 */
const bytesFor = (room, length)=>(room instanceof Uint8Array ? room
    : room ? room.bytes(length) : new Uint8Array(length));

/** @param {number} value five bits @returns {number} eight */
const five = value=>(value << 3) | (value >>> 2);
/** @param {number} value four bits @returns {number} eight */
const four = value=>(value << 4) | value;
/** @param {number} value six bits @returns {number} eight */
const six = value=>(value << 2) | (value >>> 4);

/**
 * The 16-bit pixel formats that can be stretched as D3DCOLOR. The upload
 * tables and the direct guest conversion must widen channels identically.
 * @type {Readonly<Record<number, (word: number) => number>>}
 */
export const WORD_COLOUR = Object.freeze({
    [D3DFMT.R5G6B5]: word=>0xff000000 | five(word >>> 11) << 16
        | six((word >>> 5) & 0x3f) << 8 | five(word & 0x1f),
    [D3DFMT.X1R5G5B5]: word=>0xff000000 | five((word >>> 10) & 0x1f) << 16
        | five((word >>> 5) & 0x1f) << 8 | five(word & 0x1f),
    [D3DFMT.A1R5G5B5]: word=>((word & 0x8000) ? 0xff000000 : 0)
        | five((word >>> 10) & 0x1f) << 16 | five((word >>> 5) & 0x1f) << 8 | five(word & 0x1f),
    [D3DFMT.A4R4G4B4]: word=>four(word >>> 12) << 24 | four((word >>> 8) & 0xf) << 16
        | four((word >>> 4) & 0xf) << 8 | four(word & 0xf),
    [D3DFMT.X4R4G4B4]: word=>0xff000000 | four((word >>> 8) & 0xf) << 16
        | four((word >>> 4) & 0xf) << 8 | four(word & 0xf),
});

/**
 * A sixteen-bit format's expansion, by a table of every word's four bytes made
 * the first time the format is uploaded: a level is a lookup a texel, where
 * unpacking each word into an array of four and copying it was most of what a
 * 16-bit texture cost to upload.
 *
 * @param {(word: number)=>number} unpack  D3DCOLOR of one little-endian word
 * @returns {Expansion}
 */
function sixteenBit(unpack){
    /** @type {Uint32Array | null} */
    let table = null;
    return (pixels, count, room)=>{
        if (!table)
        {
            table = new Uint32Array(0x10000);
            const bytes = new DataView(table.buffer);
            for (let word = 0; word < 0x10000; word++)
            {
                bytes.setUint32(word * 4, unpack(word), true);
            }
        }
        const out = bytesFor(room, count * 4);
        // Four bytes at a time, in the order they lie: the same on either
        // byte order, since both sides are read and written as one word.
        const into = new Uint32Array(out.buffer, out.byteOffset, count);
        for (let index = 0; index < count; index++)
        {
            into[index] = table[pixels[index * 2] | (pixels[index * 2 + 1] << 8)];
        }
        return out;
    };
}

/**
 * The colour formats this can upload, each expanded to `bgra8unorm`.
 *
 * Five and six bit channels are widened by replicating their top bits into the
 * low ones, which is what maps the top value to 255 rather than to 248; a
 * shift alone darkens every texture by a step nothing else explains.
 *
 * @type {Readonly<Record<number, Expansion>>}
 */
const TEXEL_EXPANSION = Object.freeze({
    [D3DFMT.A8R8G8B8]: pixels=>pixels,
    [D3DFMT.X8R8G8B8]: (pixels, count, room)=>{
        // The fourth byte is undefined in memory and would sample as alpha.
        const out = bytesFor(room, count * 4);
        out.set(pixels.subarray(0, count * 4));
        for (let at = 3; at < out.length; at += 4)
        {
            out[at] = 0xff;
        }
        return out;
    },
    [D3DFMT.R5G6B5]: sixteenBit(WORD_COLOUR[D3DFMT.R5G6B5]),
    [D3DFMT.X1R5G5B5]: sixteenBit(WORD_COLOUR[D3DFMT.X1R5G5B5]),
    [D3DFMT.A1R5G5B5]: sixteenBit(WORD_COLOUR[D3DFMT.A1R5G5B5]),
    [D3DFMT.A4R4G4B4]: sixteenBit(WORD_COLOUR[D3DFMT.A4R4G4B4]),
    [D3DFMT.X4R4G4B4]: sixteenBit(WORD_COLOUR[D3DFMT.X4R4G4B4]),
    // Ten bits a colour channel and two of alpha, kept at eight bits a channel
    // (said where the surface is made, `narrowed`).
    [D3DFMT.A2R10G10B10]: (pixels, count, room)=>{
        const words = new DataView(pixels.buffer, pixels.byteOffset, count * 4);
        const out = bytesFor(room, count * 4);
        for (let index = 0; index < count; index++)
        {
            const word = words.getUint32(index * 4, true);
            out[index * 4] = (word & 0x3ff) >>> 2;
            out[index * 4 + 1] = ((word >>> 10) & 0x3ff) >>> 2;
            out[index * 4 + 2] = ((word >>> 20) & 0x3ff) >>> 2;
            out[index * 4 + 3] = (word >>> 30) * 85;
        }
        return out;
    },
    [D3DFMT.A8]: (pixels, count, room)=>{
        const out = bytesFor(room, count * 4);
        for (let index = 0; index < count; index++)
        {
            out[index * 4] = out[index * 4 + 1] = out[index * 4 + 2] = 0;
            out[index * 4 + 3] = pixels[index];
        }
        return out;
    },
    // Luminance is the colour, replicated across the three channels a
    // `bgra8unorm` texel reads from, and alpha is whatever the format carries
    // or opaque. A font atlas in one of these draws as glyphs, not as the
    // rectangle it is stored in, only because the grey and the coverage each
    // land in the channel the blend and the shader read.
    [D3DFMT.L8]: (pixels, count, room)=>{
        const out = bytesFor(room, count * 4);
        for (let index = 0; index < count; index++)
        {
            const value = pixels[index];
            out[index * 4] = value;
            out[index * 4 + 1] = value;
            out[index * 4 + 2] = value;
            out[index * 4 + 3] = 0xff;
        }
        return out;
    },
    [D3DFMT.A8L8]: (pixels, count, room)=>{
        const out = bytesFor(room, count * 4);
        for (let index = 0; index < count; index++)
        {
            const value = pixels[index * 2];
            out[index * 4] = value;
            out[index * 4 + 1] = value;
            out[index * 4 + 2] = value;
            out[index * 4 + 3] = pixels[index * 2 + 1];
        }
        return out;
    },
    [D3DFMT.A4L4]: (pixels, count, room)=>{
        const out = bytesFor(room, count * 4);
        for (let index = 0; index < count; index++)
        {
            const packed = pixels[index];
            const value = four(packed & 0xf);
            out[index * 4] = value;
            out[index * 4 + 1] = value;
            out[index * 4 + 2] = value;
            out[index * 4 + 3] = four(packed >>> 4);
        }
        return out;
    },
    // The signed formats go to `rgba8snorm`, red first: U and V as they lie,
    // and the channels V8U8 lacks at 1, as Direct3D samples them.
    [D3DFMT.V8U8]: (pixels, count, room)=>{
        const out = bytesFor(room, count * 4);
        for (let index = 0; index < count; index++)
        {
            out[index * 4] = pixels[index * 2];
            out[index * 4 + 1] = pixels[index * 2 + 1];
            out[index * 4 + 2] = 0x7f;
            out[index * 4 + 3] = 0x7f;
        }
        return out;
    },
    [D3DFMT.Q8W8V8U8]: pixels=>pixels,
    // U and V widened from five signed bits, the luminance from six unsigned
    // ones into the positive half, and the alpha L6V5U5 lacks at 1.
    [D3DFMT.L6V5U5]: (pixels, count, room)=>{
        const bytes = bytesFor(room, count * 4);
        const out = new Int8Array(bytes.buffer, bytes.byteOffset, count * 4);
        for (let index = 0; index < count; index++)
        {
            const packed = pixels[index * 2] | (pixels[index * 2 + 1] << 8);
            const u = ((packed & 0x1f) << 27) >> 27;
            const v = (((packed >>> 5) & 0x1f) << 27) >> 27;
            out[index * 4] = Math.max(-127, Math.round(u * 127 / 15));
            out[index * 4 + 1] = Math.max(-127, Math.round(v * 127 / 15));
            out[index * 4 + 2] = Math.round((packed >>> 10) * 127 / 63);
            out[index * 4 + 3] = 0x7f;
        }
        return bytes;
    },
});

/**
 * A texture level's bytes as they lie in guest memory, expanded to the one
 * format the backend samples: a wide format's channels to half floats, every
 * other colour format to `bgra8unorm` or `rgba8snorm`.
 *
 * @param {number} format  D3DFMT
 * @param {Uint8Array} pixels
 * @param {number} count   Texels.
 * @param {boolean} [float32]  whether the device keeps 32-bit floats whole
 * @param {TexelRoom} [room]  where a widened level goes, for
 *     a caller that hands it on before it asks again (an upload to the queue); bytes of their
 *     own if absent. A format taken as it lies is `pixels` themselves either way.
 * @returns {Uint8Array}
 */
export function expandTexels(format, pixels, count, float32 = false, room = undefined){
    const wide = FORMAT_INFO[format]?.wide;
    if (wide?.luminance)
    {
        // Each texel's half made once, straight from where it lies, into its
        // three colour channels and an opaque alpha: one pass, one array.
        const from = new DataView(pixels.buffer, pixels.byteOffset, pixels.byteLength);
        const bytes = bytesFor(room, count * 8);
        const out = new Uint16Array(bytes.buffer, bytes.byteOffset, count * 4);
        for (let index = 0, at = 0; index < count; index++, at += 4)
        {
            const half = wide.stored === 'half' ? from.getUint16(index * 2, true)
                : toHalf(wide.stored === 'float' ? from.getFloat32(index * 4, true)
                    : from.getUint16(index * 2, true) / 0xffff);
            out[at] = half;
            out[at + 1] = half;
            out[at + 2] = half;
            out[at + 3] = HALF_ONE;
        }
        return bytes;
    }
    if (wide)
    {
        const channels = count * wide.channels;
        if (float32 && wide.stored === 'float')
        {
            const into = bytesFor(room, channels * 4);
            writeRange(into, 0, pixels.subarray(0, channels * 4));
            return into;
        }
        return storedToHalves(wide.stored, pixels, channels, bytesFor(room, channels * 2));
    }
    const expand = TEXEL_EXPANSION[format];
    if (!expand)
    {
        throw new Error(`Texture format ${format} cannot be uploaded`);
    }
    return expand(pixels, count, room);
}

/** A buffer lock at least this long sends only the bytes its unlock finds changed. */
const DIFFED_UNLOCK = 0x10000;

/** The WebGPU format every uncompressed colour target and texture is. */
const COLOR_FORMAT = 'bgra8unorm';
/** What a signed format is sampled from: its channels come back -1..1. */
const SIGNED_FORMAT = 'rgba8snorm';
/**
 * What a wide format is drawn into and sampled from, by its channel count:
 * half floats, which every WebGPU device renders, filters and blends. 32-bit
 * floats are rendered too, but filtered and blended only with the optional
 * float32-filterable and float32-blendable features -- and a program of the
 * era filters and blends its HDR targets wherever CheckDeviceFormat lets it.
 * 16-bit fractions exist only behind an optional feature as well. So R32F,
 * G32R32F and A32B32G32R32F keep their 32 bits on a device with both features
 * and are narrowed to half precision on one without; G16R16 and A16B16G16R16
 * are kept as halves of their value (`storedToHalves` says what each loses),
 * each reported once. Half precision is not enough for a depth a shadow map
 * stores in R32F: eleven significant bits step by 0.0005 near 0.7, ten times
 * the bias a program of the era compares that depth with, and every surface
 * shadows itself in stripes.
 *
 * @type {Readonly<Record<number, string>>}
 */
const HALF_FORMAT = Object.freeze({ 1: 'r16float', 2: 'rg16float', 4: 'rgba16float' });
/** 1.0 as a half float: the alpha a luminance format samples as. */
const HALF_ONE = 0x3c00;

/** @param {import('../d3d9/constants.js').WideFormat} wide @returns {number} channels on the GPU */
const keptChannels = wide=>(wide.luminance ? 4 : wide.channels);
/** @type {Readonly<Record<number, string>>} */
const FLOAT_FORMAT = Object.freeze({ 1: 'r32float', 2: 'rg32float', 4: 'rgba32float' });

/**
 * The block-compressed formats, by the D3DFMT they arrive as.
 *
 * These are uploaded as they lie rather than expanded: the blocks are what the
 * program has, the GPU samples them directly, and decompressing on the way
 * through would throw away both the memory saving and the work the program
 * already did to keep them compressed.
 *
 * DXT2 and DXT4 carry colour already multiplied by alpha. The block layout is
 * identical to DXT3 and DXT5 and WebGPU has no separate format for them, so
 * they sample as their unmultiplied siblings; a program that uses them gets a
 * picture whose blending is wrong where alpha is not one, and is told so.
 *
 * @type {Readonly<Record<number, string>>}
 */
const COMPRESSED_FORMAT = Object.freeze({
    [D3DFMT.DXT1]: 'bc1-rgba-unorm',
    [D3DFMT.DXT2]: 'bc2-rgba-unorm',
    [D3DFMT.DXT3]: 'bc2-rgba-unorm',
    [D3DFMT.DXT4]: 'bc3-rgba-unorm',
    [D3DFMT.DXT5]: 'bc3-rgba-unorm',
});

/**
 * The S3TC block kind a DXTn format shares, for the layer's shared decoder
 * (`media/internal/s3tc.js`): the block bits DXTn and S3TC name are
 * identical. DXT2/DXT4 decode as their unmultiplied siblings DXT3/DXT5, the
 * same substitution `COMPRESSED_FORMAT` already makes for the kept-compressed
 * path.
 *
 * @type {Readonly<Record<number, import('../../media/internal/s3tc.js').S3tcKind>>}
 */
const S3TC_OF = Object.freeze({
    [D3DFMT.DXT1]: 'dxt1',
    [D3DFMT.DXT2]: 'dxt3',
    [D3DFMT.DXT3]: 'dxt3',
    [D3DFMT.DXT4]: 'dxt5',
    [D3DFMT.DXT5]: 'dxt5',
});

/** @type {Readonly<Record<number, string>>} */
const DEPTH_FORMAT = Object.freeze({
    [D3DFMT.D16]: 'depth16unorm',
    [D3DFMT.D24X8]: 'depth24plus',
    [D3DFMT.D24S8]: 'depth24plus-stencil8',
    [D3DFMT.INTZ]: 'depth24plus-stencil8',
});

/**
 * Whether a compressed surface of this base size can be created as a BC
 * texture. WebGPU validates a compressed texture's own (base level) size
 * against the block size -- unlike a copy's tail mip, the base level itself
 * does not round up -- so a base narrower or shorter than one block (legal in
 * Direct3D, whose data is one block wide) must decode instead.
 *
 * @param {number} width @param {number} height
 */
const blockAligned = (width, height)=>width % 4 === 0 && height % 4 === 0;

/**
 * ATI1 replicates one channel. ATI2 holds green then red, with blue and alpha
 * opaque. Expand the two BC4 blocks directly into the destination.
 *
 * @param {number} format @param {number} width @param {number} height
 * @param {Uint8Array} out
 */
function atiBlocks(format, width, height, out){
    const two = format === D3DFMT.ATI2;
    const stride = two ? 16 : 8;
    const across = Math.ceil(width / 4);
    const x = new Uint8Array(16);
    const y = new Uint8Array(16);
    const levels = new Uint8Array(8);
    /** @param {Uint8Array} bytes @param {number} first */
    return (bytes, first)=>{
        for (let at = 0; at < bytes.length; at += stride)
        {
            const block = first + at / stride;
            const left = block % across * 4;
            const top = Math.floor(block / across) * 4;
            decodeAlphaBlock(bytes, at, x, levels);
            if (two)
            {
                decodeAlphaBlock(bytes, at + 8, y, levels);
            }
            for (let i = 0; i < 16; i++)
            {
                const col = left + (i & 3);
                const row = top + (i >> 2);
                if (col >= width || row >= height)
                {
                    continue;
                }
                const offset = (row * width + col) * 4;
                out[offset] = two ? 255 : x[i];
                out[offset + 1] = x[i];
                out[offset + 2] = two ? y[i] : x[i];
                out[offset + 3] = two ? 255 : x[i];
            }
        }
    };
}

/** Where a count goes in guest memory when it goes nowhere: no address. */
const NO_BLOCK = -1;
/** Occlusion counts whose times are kept for the report. */
const OCCLUSIONS_TRACED = 64;

/**
 * The sRGB twin a colour surface of a GPU format is also viewed through, for
 * a stage that reads it as sRGB (D3DSAMP_SRGBTEXTURE): the eight-bit and BC
 * formats, the ones Direct3D 9 decodes; none for the rest.
 *
 * @param {string} format
 * @returns {string[]}
 */
export const srgbViewFormats = format=>(
    /^(rgba8unorm|bgra8unorm|bc[1237]-rgba-unorm|astc-4x4-unorm)$/.test(format)
        ? [`${format}-srgb`] : []);

/**
 * @param {number} format  D3DFMT
 * @param {number} width @param {number} height  the surface's base level
 * @param {boolean | 'astc'} compressedTextures  whether the device keeps BC blocks, or ASTC's made
 *           of them; off, every level decodes to `COLOR_FORMAT` regardless of alignment
 * @param {boolean} [float32]  whether the device keeps 32-bit floats whole
 * @returns {string} the WebGPU format a surface of it is created as
 */
export function gpuFormatOf(format, width, height, compressedTextures, float32 = false){
    const info = FORMAT_INFO[format];
    if (!info)
    {
        throw new Error(`Surface format ${format} has no backend counterpart`);
    }
    if (info.signed)
    {
        return SIGNED_FORMAT;
    }
    if (info.wide)
    {
        return (float32 && info.wide.stored === 'float' ? FLOAT_FORMAT : HALF_FORMAT)[
            keptChannels(info.wide)];
    }
    if (!info.depth)
    {
        const compressed = COMPRESSED_FORMAT[format];
        return compressed && compressedTextures && blockAligned(width, height)
            ? compressedTextures === 'astc' ? ASTC_BLOCKS : compressed
            : COLOR_FORMAT;
    }
    const depth = DEPTH_FORMAT[format];
    if (!depth)
    {
        throw new Error(`Depth format ${format} has no backend counterpart`);
    }
    return depth;
}

/** Whether a surface of a format is of blocks. @param {string} format */
const keepsBlocksOf = format=>/^(bc|astc)/.test(format);

/** @param {string} format a WebGPU depth format */
const hasStencil = format=>format.endsWith('stencil8');

/**
 * Where each field of the uniform block begins, counted in floats.
 *
 * This is WGSL's own layout for the struct the generator declares, worked out
 * once here rather than at each `set`: two mat4x4f, two vec2f, ten vec4f, an
 * f32 with three u32 in its padding, six vec4f of texture transform rows, and
 * then the lights, which start at the next multiple of four floats because a
 * uniform array is aligned to sixteen bytes. A field written at the wrong
 * index is read as a different one, and every one of them is a plausible
 * number, so nothing reports it.
 */
export const UNIFORM_AT = Object.freeze({
    worldViewProjection: 0,
    world: 16,
    viewportOffset: 32,
    viewportScale: 34,
    textureFactor: 36,
    fogColor: 40,
    fogFactors: 44,
    materialDiffuse: 48,
    materialAmbient: 52,
    materialSpecular: 56,
    materialEmissive: 60,
    ambient: 64,
    eye: 68,
    alphaRef: 72,
    // Three scalars in the padding after alphaRef: the sampler state of the
    // first three stages, packed as the shader unpacks it; the other five
    // stages' in two rows of their own (`stagesHigh`).
    stage0: 73,
    stage1: 74,
    stage2: 75,
    // Four vec4f rows per stage for every stage, the matrix by columns:
    // (m11, m21, m31, m41) makes u, (m12, m22, m32, m42) makes v -- from
    // (u, v, 1) for a carried set, from (x, y, z, 1) for a generated
    // coordinate, which also takes the third and fourth for a projective
    // divide.
    textureTransforms: 76,
    // World then view: the camera space a generated coordinate is taken in.
    worldView: 204,
    // The inverse transpose of the world matrix, which a lit normal goes
    // through; identity unless the draw is lit.
    normalMatrix: 220,
    // The inverse transpose of world then view, which a normal a coordinate
    // is generated from goes through; identity unless a stage takes one.
    cameraNormalMatrix: 236,
    // A point's size, its minimum and its maximum; then the three coefficients
    // it falls off with the distance by, and the viewport height it is scaled in.
    point: 252,
    pointScale: 256,
    // The sampler state of stages 3 to 7, a word each, in two rows of four.
    stagesHigh: 260,
    lights: 268,
});

/**
 * How many stages the block carries sampler state for: every one. With three,
 * a fourth stage and on sampled with WRAP, linear and its top level only,
 * whatever it was set to.
 */
const SAMPLED_STAGES = STAGE_COUNT;

/** How many stages the block carries a texture transform for: every one. */
const TRANSFORM_STAGES = STAGE_COUNT;

/** The block's own length, before any light is appended. */
export const UNIFORM_FLOATS = UNIFORM_AT.lights;

/** Floats one light occupies: the seven vec4f rows of the shader's `Light`. */
export const LIGHT_FLOATS = 28;

/** @type {Material} the material a block carries when nothing lights it */
const NO_MATERIAL = Object.freeze({
    Diffuse: { r: 0, g: 0, b: 0, a: 0 },
    Ambient: { r: 0, g: 0, b: 0, a: 0 },
    Specular: { r: 0, g: 0, b: 0, a: 0 },
    Emissive: { r: 0, g: 0, b: 0, a: 0 },
    Power: 0,
});

/**
 * One light, written into the block where the shader's array expects it.
 *
 * Two things are computed here rather than per vertex because they are constant
 * for the light: the direction is normalised (a zero-length one stays zero, so
 * the light contributes nothing instead of a not-a-number), and the cone is
 * carried as the cosines of its half-angles.
 *
 * @param {Float32Array} block
 * @param {number} at    the first float of this light's rows
 * @param {Light} light
 */
export function packLight(block, at, light){
    putColour(block, at, light.Diffuse);
    putColour(block, at + 4, light.Specular);
    putColour(block, at + 8, light.Ambient);
    put4(block, at + 12, light.Position.x, light.Position.y, light.Position.z, light.Range);
    const { x, y, z } = light.Direction;
    const length = Math.sqrt(x * x + y * y + z * z);
    if (length > 0)
    {
        put4(block, at + 16, x / length, y / length, z / length, 0);
    }
    else
    {
        put4(block, at + 16, 0, 0, 0, 0);
    }
    put4(block, at + 20, light.Attenuation0, light.Attenuation1, light.Attenuation2,
        light.Legacy === true ? 1 : 0);
    put4(block, at + 24, Math.cos(light.Theta / 2), Math.cos(light.Phi / 2), light.Falloff, 0);
}

/**
 * Four floats into a block, without an array to carry them: a draw packs
 * dozens, and a frame has hundreds of draws.
 *
 * @param {Float32Array} block @param {number} at
 * @param {number} a @param {number} b @param {number} c @param {number} d
 */
function put4(block, at, a, b, c, d){
    block[at] = a;
    block[at + 1] = b;
    block[at + 2] = c;
    block[at + 3] = d;
}

/** @param {Float32Array} block @param {number} at @param {ColourValue} colour */
function putColour(block, at, colour){
    put4(block, at, colour.r, colour.g, colour.b, colour.a);
}

/**
 * A D3DCOLOR into a block, as four floats.
 *
 * @param {Float32Array} block @param {number} at @param {number} dword
 */
function putD3DColor(block, at, dword){
    block[at] = (dword >>> 16 & 0xff) / 255;
    block[at + 1] = (dword >>> 8 & 0xff) / 255;
    block[at + 2] = (dword & 0xff) / 255;
    block[at + 3] = (dword >>> 24 & 0xff) / 255;
}

/**
 * @typedef {Object} UniformValues
 * @property {ArrayLike<number>} worldViewProjection
 * @property {import('../webgpu/contract.js').ViewportState} viewport
 * @property {number} textureFactor  D3DCOLOR
 * @property {number} fogColor       D3DCOLOR
 * @property {number} alphaRef       0..255
 * @property {ArrayLike<number>} [world]   Identity unless the draw is lit.
 * @property {Material} [material]
 * @property {number[]} [fogFactors] Fog start, end and density, as floats.
 * @property {boolean} [affineProjection]
 *     Whether the projection's fourth column is (0, 0, 0, 1), which makes
 *     table fog take the pixel's z rather than its w.
 * @property {ArrayLike<number>} [stages]     Packed sampler state per stage; see `samplerFlagsOf`.
 * @property {ArrayLike<number>[]} [textureTransforms]
 *     Per stage, the sixteen elements in `PLANAR_ROWS` order; identity when absent.
 * @property {ArrayLike<number>} [worldView]  Identity unless a stage generates coordinates.
 * @property {ArrayLike<number>} [normalMatrix]  See `normalMatrixOf`; identity unless lit.
 * @property {ArrayLike<number>} [cameraNormalMatrix]
 *     `normalMatrixOf` world then view; identity unless a stage generates from the normal.
 * @property {number} [ambient]      D3DCOLOR, the scene's own ambient light.
 * @property {readonly number[]} [eye]     Camera position in world space.
 * @property {ArrayLike<number>} [points]
 *     POINTSIZE, POINTSIZE_MIN, POINTSIZE_MAX, then POINTSCALE_A, B, C and the
 *     viewport's height: eight floats.
 * @property {readonly Light[]} [lights]
 * @property {ArrayLike<number>} [stageConstants]
 *     Every stage's D3DTSS_CONSTANT as four floats, eight stages: past the
 *     lights, for a draw whose stages read D3DTA_CONSTANT (`tailOf`).
 * @property {ArrayLike<number>} [bumpEnv]
 *     Every stage's bump matrix (BUMPENVMAT00, 01, 10, 11) and luminance
 *     (BUMPENVLSCALE, BUMPENVLOFFSET, 0, 0), two rows a stage, eight stages:
 *     past the constants, for a draw with a bump stage (`tailOf`).
 * @property {ArrayLike<number>} [clipPlanes]
 *     The enabled user clip planes in the vertex's own space, four floats
 *     each: past the bump rows, for a fixed vertex stage that clips.
 */

/** A state held as a float's bits. @param {RenderModel} model @param {number} state */
const floatState = (model, state)=>bitsFloat(model.renderStates.get(state) ?? 0);

/**
 * A point's size, its minimum and its maximum, as the state holds them, and a zero.
 *
 * @param {ArrayLike<number> & { [index: number]: number }} into @param {number} at
 * @param {RenderModel} model
 */
function putPointLimits(into, at, model){
    into[at] = floatState(model, D3DRS.POINTSIZE);
    into[at + 1] = floatState(model, D3DRS.POINTSIZE_MIN);
    into[at + 2] = floatState(model, D3DRS.POINTSIZE_MAX);
    into[at + 3] = 0;
}

/**
 * What scales a point by its distance, and the viewport's height it is scaled over.
 *
 * @param {ArrayLike<number> & { [index: number]: number }} into @param {number} at
 * @param {RenderModel} model
 */
function putPointScale(into, at, model){
    into[at] = floatState(model, D3DRS.POINTSCALE_A);
    into[at + 1] = floatState(model, D3DRS.POINTSCALE_B);
    into[at + 2] = floatState(model, D3DRS.POINTSCALE_C);
    into[at + 3] = model.viewport.rect.height;
}

/** What a block carries for points when nothing says: one pixel, unscaled. */
const NO_POINTS = Object.freeze([1, 0, 1, 0, 1, 0, 0, 1]);

/*
 * The constants a block is filled from, as floats: a typed array is copied
 * into a block in one move, a frozen array an element at a time -- thirty
 * times slower, and a block takes a dozen of them.
 */
const IDENTITY_FLOATS = new Float32Array(IDENTITY);
const PLANAR_IDENTITY_FLOATS = new Float32Array(PLANAR_IDENTITY);
const NO_POINTS_FLOATS = new Float32Array(NO_POINTS);

/**
 * A value to fill a block from, as floats when it is one of the constants.
 *
 * @param {ArrayLike<number>} values
 */
const asFloats = values=>(values === IDENTITY ? IDENTITY_FLOATS
    : values === PLANAR_IDENTITY ? PLANAR_IDENTITY_FLOATS : values);

/**
 * @param {UniformValues} values
 * @param {(floats: number) => Float32Array} [take]
 *     Where the block's floats come from; a fresh array when not given.
 * @returns {Float32Array}
 */
export function uniformBlock(values, take = floats=>new Float32Array(floats)){
    const at = UNIFORM_AT;
    const lights = values.lights ?? [];
    const tail = UNIFORM_FLOATS + lights.length * LIGHT_FLOATS;
    const bumpAt = tail + (values.stageConstants ? STAGE_CONSTANT_FLOATS : 0);
    const planesAt = bumpAt + (values.bumpEnv ? BUMP_ENV_FLOATS : 0);
    const block = take(planesAt + (values.clipPlanes?.length ?? 0));
    block.set(asFloats(values.worldViewProjection), at.worldViewProjection);
    block.set(asFloats(values.world ?? IDENTITY_FLOATS), at.world);
    block.set(values.viewport.offset, at.viewportOffset);
    block.set(values.viewport.scale, at.viewportScale);
    putD3DColor(block, at.textureFactor, values.textureFactor);
    putD3DColor(block, at.fogColor, values.fogColor);
    // Start, end and density, which is everything the three fog curves need,
    // and which depth table fog runs over; which curve is in force shaped the
    // shader and is not carried here.
    const fog = values.fogFactors ?? [0, 1, 1];
    put4(block, at.fogFactors, fog[0], fog[1], fog[2], values.affineProjection ? 1 : 0);
    const material = values.material ?? NO_MATERIAL;
    putColour(block, at.materialDiffuse, material.Diffuse);
    putColour(block, at.materialAmbient, material.Ambient);
    putColour(block, at.materialSpecular, material.Specular);
    putColour(block, at.materialEmissive, material.Emissive);
    putD3DColor(block, at.ambient, values.ambient ?? 0);
    // The specular power rides in the eye row: it is one float, and a row of
    // its own would cost sixteen bytes to carry four.
    const eye = values.eye ?? [0, 0, 0];
    put4(block, at.eye, eye[0], eye[1], eye[2], material.Power);
    // Only the reference's low byte is compared, whatever else was set.
    block[at.alphaRef] = (values.alphaRef & 0xff) / 255;
    // Raw bit patterns, not colours: the shader reads these fields as u32.
    const stages = values.stages ?? [];
    const words = wordsOf(block.buffer);
    const first = block.byteOffset / 4 + at.stage0;
    const high = block.byteOffset / 4 + at.stagesHigh;
    for (let index = 0; index < SAMPLED_STAGES; index++)
    {
        words[index < 3 ? first + index : high + index - 3] = (stages[index] ?? 0) >>> 0;
    }
    const transforms = values.textureTransforms ?? [];
    for (let index = 0; index < TRANSFORM_STAGES; index++)
    {
        block.set(asFloats(transforms[index] ?? PLANAR_IDENTITY_FLOATS),
            at.textureTransforms + index * 16);
    }
    block.set(asFloats(values.worldView ?? IDENTITY_FLOATS), at.worldView);
    block.set(asFloats(values.normalMatrix ?? IDENTITY_FLOATS), at.normalMatrix);
    block.set(asFloats(values.cameraNormalMatrix ?? IDENTITY_FLOATS), at.cameraNormalMatrix);
    block.set(values.points ?? NO_POINTS_FLOATS, at.point);
    for (let index = 0; index < lights.length; index++)
    {
        packLight(block, at.lights + index * LIGHT_FLOATS, lights[index]);
    }
    if (values.stageConstants)
    {
        block.set(values.stageConstants, tail);
    }
    if (values.bumpEnv)
    {
        block.set(values.bumpEnv, bumpAt);
    }
    if (values.clipPlanes)
    {
        block.set(values.clipPlanes, planesAt);
    }
    return block;
}

/**
 * The user clip planes D3DRS_CLIPPLANEENABLE enables, as bits: none where the
 * device keeps no planes for the renderer, or D3DRS_CLIPPING is off, which
 * turns every clip plane off with the rest of clipping.
 *
 * @param {RenderModel} model
 * @returns {number}
 */
export function clipMaskOf(model){
    if (!model.clipPlanes || (model.renderStates.get(D3DRS9.CLIPPING) ?? 1) === 0)
    {
        return 0;
    }
    return (model.renderStates.get(D3DRS9.CLIPPLANEENABLE) ?? 0) & CLIP_PLANE_BITS;
}

/** The planes a device has: six, as D3DCAPS9.MaxUserClipPlanes claims. */
const CLIP_PLANE_BITS = 0x3f;

/**
 * The enabled planes, in index order, four floats each: as set, or through
 * `matrix` -- each plane times the matrix's rows -- which takes a world plane
 * into the space a vertex is in before the world transform, where its
 * distance needs no transform of the vertex.
 *
 * @param {RenderModel} model @param {number} mask
 * @param {ArrayLike<number> | null} matrix  Row-major, as Direct3D's.
 * @param {Float32Array} [out]  Room for six planes, which the answer is the start of.
 * @returns {Float32Array}
 */
export function clipPlanesOf(model, mask, matrix, out){
    let count = 0;
    for (let bits = mask; bits !== 0; bits &= bits - 1)
    {
        count++;
    }
    const floats = out ? out.subarray(0, count * 4) : new Float32Array(count * 4);
    let at = 0;
    for (let index = 0; index < 6; index++)
    {
        if ((mask & (1 << index)) === 0)
        {
            continue;
        }
        const plane = model.clipPlanes?.get(index) ?? NO_PLANE;
        for (let row = 0; row < 4; row++)
        {
            floats[at + row] = matrix
                ? matrix[row * 4] * plane[0] + matrix[row * 4 + 1] * plane[1]
                    + matrix[row * 4 + 2] * plane[2] + matrix[row * 4 + 3] * plane[3]
                : plane[row];
        }
        at += 4;
    }
    return floats;
}

/** A plane never set: every coefficient zero, which clips nothing. */
const NO_PLANE = Object.freeze([0, 0, 0, 0]);

/** The floats every stage's constant takes past the lights: a row a stage. */
const STAGE_CONSTANT_FLOATS = STAGE_COUNT * 4;

/** The floats every stage's bump matrix and luminance take past the constants: two rows a stage. */
const BUMP_ENV_FLOATS = STAGE_COUNT * 8;

/**
 * Every stage's bump matrix and luminance, as the block's tail carries them.
 *
 * @param {RenderModel} model
 * @returns {Float32Array}
 */
function bumpEnvOf(model){
    const floats = new Float32Array(BUMP_ENV_FLOATS);
    for (let stage = 0; stage < STAGE_COUNT; stage++)
    {
        const states = model.stageStates(stage);
        const get = (/** @type {number} */ state)=>{
            const value = bitsFloat(states.get(state) ?? 0);
            // A state never set reads as whatever its dword was; one that is
            // no number moves nothing.
            return Number.isFinite(value) ? value : 0;
        };
        floats.set([get(D3DTSS.BUMPENVMAT00), get(D3DTSS.BUMPENVMAT01), get(D3DTSS.BUMPENVMAT10),
            get(D3DTSS.BUMPENVMAT11), get(D3DTSS.BUMPENVLSCALE), get(D3DTSS.BUMPENVLOFFSET), 0, 0],
        stage * 8);
    }
    return floats;
}

/**
 * Every stage's D3DTSS_CONSTANT, as the block's tail carries it.
 *
 * @param {RenderModel} model
 * @returns {Float32Array}
 */
function stageConstantsOf(model){
    const floats = new Float32Array(STAGE_CONSTANT_FLOATS);
    for (let stage = 0; stage < STAGE_COUNT; stage++)
    {
        const colour = colorToFloats(model.stageStates(stage).get(D3DTSS9.CONSTANT) ?? 0);
        floats.set([colour.r, colour.g, colour.b, colour.a], stage * 4);
    }
    return floats;
}

const ZEROS = new Uint8Array(4096);
/**
 * Memory that is zero wherever it is read.
 *
 * @type {Pick<import('../../../system/port.js').Port, 'contiguous' | 'snapshot' | 'foldBytes'>}
 */
const NO_TEXELS = {
    contiguous: ()=>null,
    snapshot: (address, length, into = new Uint8Array(length), at = 0)=>into.fill(0, at,
        at + length),
    foldBytes(address, length, take, seed){
        for (let done = 0; done < length; done += ZEROS.length)
        {
            seed = take(seed, done, ZEROS.subarray(0, Math.min(ZEROS.length, length - done)));
        }
        return seed;
    },
};

/** Where `handedTexels` reads a piece of a level, filled again for each. */
const PIECE = new Uint8Array(4096);

/** A copy as WebGPU is told it, filled again for each. */
const COPIED = {
    from: { texture: /** @type {any} */ (null), mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
    to: { texture: /** @type {any} */ (null), mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
    size: { width: 0, height: 0, depthOrArrayLayers: 1 },
};
/** @param {typeof COPIED.from} part @param {any} surface @param {{ x: number, y: number }} at */
const copyPart = (part, surface, at)=>{
    part.texture = surface.texture;
    part.mipLevel = surface.mipLevel ?? 0;
    part.origin.x = at.x;
    part.origin.y = at.y;
    part.origin.z = surface.layer ?? 0;
};
/** @type {Uint8Array} */
const NO_BYTES = new Uint8Array(0);
/** A surface's top left. */
const CORNER = Object.freeze({ x: 0, y: 0 });
/** What a clear of a whole target clears it to, until the pass has it. */
const CLEARED = { r: 0.5, g: 0.5, b: 0.5, a: 0.5 };

/**
 * How many pieces of shader draws a generation holds, of which a frame names many: a piece
 * rebuilt runs the sampler plan, the program's key and the pipeline cache's lookup.
 */
const PIECES_KEPT = 1024;
/** The last arena serial handed out (`createUniformArena`). */
let arenaSerials = 0;
/** The floats a full cache is asked for at the least, 4 KiB. */
const UNIFORM_PIECE = 1 << 10;

/**
 * Where a frame's uniform blocks are laid: one array the frame's draws take
 * their blocks out of in turn, kept from frame to frame. A block is read at
 * replay, after the frame is recorded, so the arena is the recording's until
 * then and goes back to the pool after.
 *
 * Its array is memory held in the run's cache (`hold`, `cache/scratch.js`),
 * one hold a generation: outgrown, the arena holds a larger one and keeps the
 * old until its next `reset`, because the draws recorded so far keep their
 * views of it until their frame replays - a scratch, which lets go of its old
 * room as it grows, would hand the next blocks the bytes those views read.
 *
 * @param {number} floats
 * @param {(name: string, length: number, whole?: boolean, least?: number) =>
 *     import('../../cache/scratch.js').Held} hold
 */
export function createUniformArena(floats, hold){
    /**
     * Of `count` floats, or as many as a full cache has room for in one piece: with a block's
     * alone the draw is drawn, and the next asks again.
     *
     * @param {number} count @param {number} room  the block's
     */
    const generation = (count, room)=>{
        const least = Math.max(room, UNIFORM_PIECE);
        const held = hold('d3d/uniforms', Math.ceil(count / least) * least * 4, false, least * 4);
        // A hold starts on a block of the cache: aligned for floats.
        const made = { held, floats: new Float32Array(held.bytes.buffer, held.bytes.byteOffset,
            held.bytes.length / 4) };
        held.renewed = buffer=>{
            made.floats = onNow(made.floats, buffer);
            made === current && renewBlocks(buffer);
        };
        return made;
    };
    /** The blocks laid in the current one; those of one outgrown go with their frame.
     * @param {ArrayBufferLike} buffer */
    const renewBlocks = buffer=>{
        for (const { blocks: laidOut } of blocks.values())
        {
            for (const block of laidOut)
            {
                block.floats = onNow(block.floats, buffer);
            }
        }
    };
    // A clear or a present needs a frame even when no draw can get uniforms.
    /** @type {ReturnType<typeof generation> | null} */
    let current = null;
    /** The generations outgrown since the last reset, whose views draws may still read. */
    const outgrown = /** @type {ReturnType<typeof generation>[]} */ ([]);
    /**
     * The blocks laid in the generation, by their length: a frame's nth block of a length
     * is the one its nth was the frame before, where one made a draw was its garbage.
     *
     * @type {Map<number, { blocks: UniformBlock[], used: number }>}
     */
    const blocks = new Map();
    /** The floats of the generation laid in blocks, and those this frame has taken. */
    let laid = 0;
    let taken = 0;
    /** What its frames take of late, and what the next generation starts with for it. */
    const use = new Use();
    let wanted = floats;
    /** @param {{ used: number }} one */
    const unuse = one=>{
        one.used = 0;
    };
    return {
        /**
         * Which arena and which of its frames: new at each reset, and never
         * another arena's, so a block kept by it is one this frame took.
         */
        serial: ++arenaSerials,
        /** The frames shown since a recording last took it. */
        idle: 0,
        /**
         * Its frame replayed: the generations it outgrew let go of, and the one it has where
         * its frames take far less of late.
         */
        reset(){
            use.took(taken);
            const most = current ? use.settled(current.floats.length) : -1;
            if (current && most >= 0 && current.floats.length > floats)
            {
                current.held.release();
                current = null;
                blocks.clear();
                laid = 0;
                wanted = Math.max(floats, most);
            }
            this.idle = 0;
            taken = 0;
            blocks.forEach(unuse);
            this.serial = ++arenaSerials;
            for (const old of outgrown)
            {
                old.held.release();
            }
            outgrown.length = 0;
        },
        /** What its frame has taken. */
        bytes: ()=>taken * 4,
        /** Every generation let go of: the device went. */
        release(){
            this.reset();
            current?.held.release();
        },
        /**
         * @param {number} count
         * @param {boolean} [written]  the caller writes every float of the
         *     block, which then need not be cleared of an earlier frame's
         * @returns {UniformBlock}
         */
        block(count, written = false){
            // Blocks are bound at a 256-byte alignment on the GPU side; kept
            // here at a 4-float one, which every field of a block already has.
            const room = Math.ceil(count / 4) * 4;
            let same = blocks.get(count);
            if (!current)
            {
                current = generation(Math.max(wanted, room), room);
            }
            if ((same === undefined || same.used === same.blocks.length)
                && laid + room > current.floats.length)
            {
                // Twice what this frame needs, not twice what is laid: some of that
                // is lengths no draw takes any more.
                const next = generation(Math.max(current.floats.length, 2 * (taken + room)), room);
                outgrown.push(current);
                current = next;
                blocks.clear();
                same = undefined;
                laid = taken = 0;
            }
            if (same === undefined)
            {
                same = { blocks: [], used: 0 };
                blocks.set(count, same);
            }
            if (same.used === same.blocks.length)
            {
                same.blocks.push(new UniformBlock(current.floats.subarray(laid, laid + count)));
                laid += room;
            }
            const block = same.blocks[same.used++];
            // Another block's bytes now, wherever the ring laid the one before.
            block.laying = 0;
            if (!written)
            {
                block.floats.fill(0);
            }
            taken += room;
            return block;
        },
    };
}

/**
 * What a normal is carried into world space by: the inverse transpose of the
 * world matrix, laid out as a matrix is, so a normal times it is the normal
 * the surface has after the world matrix moved it. The whole 4x4 is
 * inverted, not its upper 3x3 -- the two differ only under a non-affine
 * world, where Direct3D lights by the former (Wine's d3d9 lighting_test has
 * such a world leave a lit quad black). A matrix with no inverse gives its
 * adjugate transpose: the cofactors, which the inverse is a scaling of, and a
 * normal's direction is what lighting reads.
 *
 * @param {ArrayLike<number>} m  row-major, as D3DMATRIX
 * @param {Float32Array} [out]
 * @returns {Float32Array}
 */
export function normalMatrixOf(m, out = new Float32Array(16)){
    for (let row = 0; row < 4; row++)
    {
        for (let column = 0; column < 4; column++)
        {
            // Negative zero is the same matrix and a worse one to read.
            out[row * 4 + column] = ((row + column) % 2 === 0 ? 1 : -1) * minorOf(m, row, column)
                || 0;
        }
    }
    const determinant = m[0] * out[0] + m[1] * out[1] + m[2] * out[2] + m[3] * out[3];
    if (determinant !== 0)
    {
        for (let at = 0; at < 16; at++)
        {
            out[at] /= determinant;
        }
    }
    return out;
}

/**
 * What a draw's normal is carried into world space by: the inverse
 * transpose (`normalMatrixOf`), or, for a device of Direct3D 1 to 6, the
 * world matrix's own upper 3x3 -- those versions move a normal as they move a
 * direction, and a singular world still lights (Wine's ddraw1, 2 and 4
 * test_lighting).
 *
 * @param {RenderModel} model @param {ArrayLike<number>} world
 * @param {Float32Array} [out]
 * @returns {Float32Array}
 */
export function normalMatrixFor(model, world, out = new Float32Array(16)){
    if (!model.normalsByWorld)
    {
        return normalMatrixOf(world, out);
    }
    out.fill(0);
    for (let row = 0; row < 3; row++)
    {
        for (let column = 0; column < 3; column++)
        {
            out[row * 4 + column] = world[row * 4 + column];
        }
    }
    out[15] = 1;
    return out;
}

/**
 * For each of the sixteen cells, the nine others outside its row and column,
 * row by row: the 3x3 whose determinant is that cell's minor.
 */
const MINOR_CELLS = (()=>{
    const cells = new Uint8Array(16 * 9);
    let at = 0;
    for (let row = 0; row < 4; row++)
    {
        for (let column = 0; column < 4; column++)
        {
            for (let r = 0; r < 4; r++)
            {
                for (let c = 0; c < 4; c++)
                {
                    if (r !== row && c !== column)
                    {
                        cells[at++] = r * 4 + c;
                    }
                }
            }
        }
    }
    return cells;
})();

/**
 * The determinant of the 3x3 left when a row and a column are struck out,
 * expanded along its first row -- read through a table rather than gathered
 * into an array, which a draw would otherwise make sixteen of.
 *
 * @param {ArrayLike<number>} m @param {number} row @param {number} column
 */
function minorOf(m, row, column){
    const at = (row * 4 + column) * 9;
    const cells = MINOR_CELLS;
    const a = m[cells[at]], b = m[cells[at + 1]], c = m[cells[at + 2]];
    const d = m[cells[at + 3]], e = m[cells[at + 4]], f = m[cells[at + 5]];
    const g = m[cells[at + 6]], h = m[cells[at + 7]], i = m[cells[at + 8]];
    return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
}

/**
 * Where the camera is, in world space, which is where the lighting equation
 * needs it and is not what any matrix holds directly.
 *
 * The view matrix takes world space to camera space, so the camera is the point
 * it sends to the origin: `-translation * inverse(rotation)`. The full inverse
 * of the upper 3x3 is computed rather than its transpose -- the transpose is
 * only the inverse for a matrix with no scale in it, and a view matrix that
 * mirrors or scales would otherwise put the camera somewhere else entirely.
 *
 * @param {ArrayLike<number>} view @param {number[]} [out]
 * @returns {number[]} `out`: x, y, z
 */
export function eyePosition(view, out = [0, 0, 0]){
    const inverse = inverseRotation(view);
    for (let column = 0; column < 3; column++)
    {
        const along = inverse === null ? 0 : view[12] * inverse[column]
            + view[13] * inverse[3 + column] + view[14] * inverse[6 + column];
        // Negating zero gives negative zero, which is the same camera and a
        // worse thing to read in a diagnostic.
        out[column] = along === 0 ? 0 : -along;
    }
    return out;
}

/**
 * The direction towards a viewer infinitely far along the line of sight, in
 * world space: what D3DRS_LOCALVIEWER off lights a highlight by.
 *
 * @param {ArrayLike<number>} view @param {number[]} [out]
 * @returns {number[]} `out`: x, y, z
 */
export function viewerDirection(view, out = [0, 0, 0]){
    // Camera space's (0, 0, -1) -- towards a viewer infinitely far along the
    // line of sight -- through the inverse of the view's rotation, rows as
    // Direct3D multiplies them.
    const inverse = inverseRotation(view);
    out[0] = 0;
    out[1] = 0;
    out[2] = -1;
    if (inverse !== null)
    {
        const length = Math.sqrt(inverse[6] * inverse[6] + inverse[7] * inverse[7]
            + inverse[8] * inverse[8]) || 1;
        for (let k = 0; k < 3; k++)
        {
            out[k] = inverse[6 + k] === 0 ? 0 : -inverse[6 + k] / length;
        }
    }
    return out;
}

/**
 * The inverse of a view matrix's upper three by three, row-major, or null
 * for a singular one.
 *
 * @param {ArrayLike<number>} view
 * @returns {Float64Array | null}  its own, filled again by the next
 */
function inverseRotation(view){
    const a = view[0], b = view[1], c = view[2];
    const d = view[4], e = view[5], f = view[6];
    const g = view[8], h = view[9], i = view[10];
    const out = INVERSE;
    out[0] = e * i - f * h;
    out[3] = f * g - d * i;
    out[6] = d * h - e * g;
    const determinant = a * out[0] + b * out[3] + c * out[6];
    if (determinant === 0)
    {
        return null;
    }
    out[1] = c * h - b * i;
    out[2] = b * f - c * e;
    out[4] = a * i - c * g;
    out[5] = c * d - a * f;
    out[7] = b * g - a * h;
    out[8] = a * e - b * d;
    for (let k = 0; k < 9; k++)
    {
        out[k] /= determinant;
    }
    return out;
}

/** `inverseRotation`'s answer, read before the next is asked for. */
const INVERSE = new Float64Array(9);

/**
 * @typedef {Object} RenderModel
 *     What the renderer reads from the device at the moment of a draw. Every
 *     member is a live view, not a copy: the device owns the state and this is
 *     only how it is reached.
 * @property {Map<number, number>} renderStates
 * @property {(stage: number)=>Map<number, number>} stageStates
 * @property {Map<number, any>} textures
 * @property {{ buffer: any, stride: number, offset?: number }} stream       Stream zero.
 * @property {(index: number) => { buffer: any, stride: number, offset?: number }} [streamAt]
 * @property {Map<number, number>} [streamFrequencies]
 *           D3DSTREAMSOURCE frequencies by stream, Direct3D 9's; none steps by instance.
 *     Any stream by its number, where the API has more than one: a
 *     declaration may read members from streams past zero.
 * @property {{ left: number, top: number, right: number, bottom: number }} [scissor]
 *     The scissor rectangle, where the API has one; D3DRS_SCISSORTESTENABLE
 *     says whether draws are cut to it.
 * @property {any} indices
 * @property {number} [streamZeroBias]  The whole vertices of stream zero's offset the device
 *     folded into the draw's first vertex; absent where it folds none.
 * @property {number} baseVertexIndex
 * @property {import('../webgpu/contract.js').ViewportState} viewport
 * @property {any} renderTarget
 * @property {readonly any[]} [extraTargets]  Direct3D 9's targets at indices 1 to 3,
 *     null where none is bound: empty or absent while only the first is.
 * @property {any} depthStencil
 * @property {Map<number, Float32Array>} transforms
 * @property {Map<number, { light: Light, enabled: boolean }>} lights
 * @property {Map<number, ArrayLike<number>>} [clipPlanes]
 *     SetClipPlane's planes by index, where the device clips by them: world
 *     space for the fixed-function stage, clip space for a vertex shader.
 * @property {number} [lightsVersion]   Raised whenever `lights` changes.
 * @property {number} [materialVersion]
 *     Raised whenever `material` changes, by a device that writes it over in place.
 * @property {import('./draw-marks.js').DrawMarks} [marks]
 *     Raised as the state a draw is prepared from changes, by its kinds, so that the preparation
 *     happens once per change rather than once per draw. The world transform raises none: it
 *     moves between most draws, and whoever keeps a preparation owes it a fresh read on every
 *     one. A device that does not offer them is prepared for on every draw.
 * @property {Material} material
 * @property {boolean} [normalsByWorld]
 *     A device of Direct3D 1 to 6: its normals move by the world matrix itself
 *     (`normalMatrixFor`). Absent, false.
 * @property {boolean} [clipsTransformed]
 *     The draw's pre-transformed vertices came from a vertex buffer the
 *     runtime clips: Direct3D 7's and 6's, transformed by ProcessVertices with
 *     D3DVOP_CLIP (decisions.md A45). Absent, false.
 * @property {any} backBuffer                                What Present shows.
 * @property {{ vertexShader: number, fvf: number, pixelShader: number,
 *              program?: ProgramState | null,
 *              fixedFunctionLayout?: import('../d3d9/declaration.js').FixedFunctionLayout | null
 *            }} stageProcessing
 *     `fixedFunctionLayout` is how the fixed-function stage reads a bound
 *     declaration that no vertex format spells (`fvf` is then zero).
 *     `program` is what a device that makes shader objects hands over: the
 *     parsed shaders, the declaration and the constant files. Absent, a bound
 *     shader is a draw this renderer declines.
 */

/**
 * @typedef {Object} ProgramState
 *     The programmable half of a draw, as the device holds it.
 * @property {import('../d3d9/shader.js').ShaderFacts | null} vertex
 * @property {any} vertexShader   The shader object, for caching by identity.
 * @property {number} vertexId
 * @property {import('../d3d9/shader.js').ShaderFacts | null} pixel
 * @property {any} pixelShader
 * @property {number} pixelId
 * @property {readonly import('../webgpu/internal/programmable.js').VertexElement[] | null}
 *           declaration
 * @property {number} declarationId
 * @property {import('../d3d9/shader.js').ConstantFile} vertexConstants
 * @property {import('../d3d9/shader.js').ConstantFile} pixelConstants
 */

/**
 * Significant digits a dump writes constants with (`app.debug.dumpDigits`):
 * four read at a glance, and a matrix row times a position of a million needs
 * all of them to be checked against another.
 */
export const dumpDigits = { value: 4 };
/** A number of a dump line. @param {number} x */
const brief = x=>String(Number(x.toPrecision(dumpDigits.value)));

/**
 * The float constants a shader reads, as a dump line gives them: each register
 * read by number with its four values, and the first register of each range
 * read through the address register, whose values the line leaves out. A
 * register the shader defines itself is its own and not listed.
 *
 * @param {import('../d3d9/shader.js').ParsedShader | null} shader
 * @param {Float32Array} floats  the stage's constant file
 */
export function describeConstants(shader, floats){
    if (!shader)
    {
        return '-';
    }
    /** @type {Set<number>} */
    const defined = new Set();
    /** @type {Set<number>} */
    const direct = new Set();
    /** @type {Set<number>} */
    const relative = new Set();
    for (const instruction of shader.instructions)
    {
        if (instruction.opcode === OPCODE.DEF && instruction.dest)
        {
            defined.add(instruction.dest.index);
            continue;
        }
        for (const source of instruction.sources)
        {
            if (source.type === REGISTER.CONST)
            {
                (source.relative ? relative : direct).add(source.index);
            }
        }
    }
    const read = [...direct].filter(index=>!defined.has(index)).sort((a, b)=>a - b)
        .map(index=>`c${index}(${Array.from(floats.subarray(index * 4, index * 4 + 4), brief)
            .join(',')})`);
    const ranges = [...relative].sort((a, b)=>a - b).map(index=>`c${index}[a]`);
    return [...read, ...ranges].join(' ') || '-';
}

/**
 * A vertex declaration as a dump line gives it: each element's stream,
 * offset, type and usage with its index.
 *
 * @param {readonly import('../webgpu/internal/programmable.js').VertexElement[] | null} elements
 */
export function describeDeclaration(elements){
    return elements ? elements.map(element=>`${element.Stream}:${element.Offset}`
        + `:t${element.Type}:u${element.Usage}/${element.UsageIndex}`).join(',') : '-';
}

/**
 * A transform as floats, never written into: the identity's own where none is set. As
 * the model's are, so whatever reads them meets one kind of array.
 *
 * @param {RenderModel} model
 * @param {number} type D3DTS
 * @returns {Float32Array}
 */
const transformOf = (model, type)=>model.transforms.get(type) ?? IDENTITY_FLOATS;

/**
 * The lights a draw is lit by: every enabled one, in index order.
 *
 * The order is the index order and not the order they were set, because the
 * shader unrolls one block per light and two draws that enabled the same lights
 * in a different order must not compile two pipelines.
 *
 * @param {RenderModel} model
 * @returns {Light[]}
 */
function enabledLights(model){
    const kept = enabledLightsKept.get(model);
    if (kept && kept.version === model.lightsVersion && model.lightsVersion !== undefined)
    {
        return kept.lights;
    }
    listedCount = 0;
    model.lights.forEach(listEnabled);
    /** @type {Light[]} */
    const lights = kept?.lights.length === listedCount ? kept.lights : new Array(listedCount);
    // By index, in place: a handful of lights, listed again only when one changed.
    for (let count = 0; count < listedCount; count++)
    {
        const index = listedIndices[count];
        let at = count;
        while (at > 0 && listedIndices[at - 1] > index)
        {
            listedIndices[at] = listedIndices[at - 1];
            lights[at] = lights[at - 1];
            at--;
        }
        listedIndices[at] = index;
        lights[at] = /** @type {Light} */ (listedLights[count]);
    }
    listedLights.fill(null, 0, listedCount);
    if (model.lightsVersion !== undefined)
    {
        if (kept)
        {
            kept.version = model.lightsVersion;
            kept.lights = lights;
        }
        else
        {
            enabledLightsKept.set(model, { version: model.lightsVersion, lights });
        }
    }
    return lights;
}

/**
 * The enabled lights of the map `enabledLights` is walking, and their indices:
 * the first `listedCount` of each, kept from call to call rather than emptied,
 * which would give their storage back only to take it again.
 */
/** @type {number[]} */
const listedIndices = [];
/** @type {(Light | null)[]} */
const listedLights = [];
let listedCount = 0;

/** @param {{ light: Light, enabled: boolean }} record @param {number} index */
function listEnabled(record, index){
    if (record.enabled)
    {
        listedIndices[listedCount] = index;
        listedLights[listedCount] = record.light;
        listedCount++;
    }
}

/**
 * The enabled lights of each model as last listed, with the version they
 * were listed at: a draw asks three times, and a frame has hundreds.
 *
 * @type {WeakMap<object, { version: number, lights: Light[] }>}
 */
const enabledLightsKept = new WeakMap();

/**
 * What the vertex stage lights this draw with, or null when it lights nothing.
 *
 * Three things switch lighting off, and only one of them is the render state.
 * A pre-transformed vertex is past the point where lighting happens, and a
 * vertex with no normal has no surface to light -- which Direct3D leaves
 * undefined, and where carrying the vertex colour through is the reading that
 * keeps such a draw looking like it did rather than turning it black.
 *
 * @param {RenderModel} model
 * @param {import('../webgpu/internal/vertexformat.js').VertexLayout} layout
 * @returns {import('../webgpu/internal/pipeline.js').LightingState | null}
 */
function lightingOf(model, layout){
    const rs = (/** @type {string} */ name)=>model.renderStates.get(D3DRS[name]) ?? 0;
    const lit = rs('LIGHTING') !== 0 && !layout.preTransformed;
    if (!lit)
    {
        return null;
    }
    return {
        lights: enabledLights(model).map(light=>light.Type),
        colorVertex: rs('COLORVERTEX') !== 0,
        diffuseSource: rs('DIFFUSEMATERIALSOURCE'),
        ambientSource: rs('AMBIENTMATERIALSOURCE'),
        specularSource: rs('SPECULARMATERIALSOURCE'),
        emissiveSource: rs('EMISSIVEMATERIALSOURCE'),
        localViewer: (model.renderStates.get(D3DRS.LOCALVIEWER) ?? 1) !== 0,
    };
}

/**
 * The block a fixed pixel stage reads behind a vertex shader: the texture
 * factor, the fog, the alpha reference, and each stage's flags and texture
 * transform. The vertex half of the block -- the matrices, the eye, the
 * material and the points -- is the shader's work, and is carried as
 * identity and zero rather than worked out for a stage that never reads it.
 *
 * @param {RenderModel} model
 * @param {(floats: number) => Float32Array} [take]
 * @param {boolean} [mips]
 * @param {import('../webgpu/internal/fixedfunction.js').UniformTail} [tail]
 *     What the block carries past the lights, as the stages' shader declares it.
 * @returns {Float32Array}
 */
export function pixelUniformsOf(model, take, mips = true, tail = undefined){
    const rs = (/** @type {string} */ name)=>model.renderStates.get(D3DRS[name]) ?? 0;
    PIXEL_FOG[0] = bitsFloat(rs('FOGSTART'));
    PIXEL_FOG[1] = bitsFloat(rs('FOGEND'));
    PIXEL_FOG[2] = bitsFloat(rs('FOGDENSITY'));
    return uniformBlock({
        worldViewProjection: IDENTITY,
        viewport: model.viewport,
        textureFactor: rs('TEXTUREFACTOR'),
        fogColor: rs('FOGCOLOR'),
        fogFactors: PIXEL_FOG,
        affineProjection: isAffine(transformOf(model, D3DTS.PROJECTION)),
        alphaRef: rs('ALPHAREF'),
        stages: stageFlags(model, mips),
        textureTransforms: stageTransforms(model),
        ...(tail?.stageConstants ? { stageConstants: stageConstantsOf(model) } : {}),
        ...(tail?.bump ? { bumpEnv: bumpEnvOf(model) } : {}),
    }, take);
}

/** The fog factors, the eye and the points a block is filled from, written over for each. */
const PIXEL_FOG = [0, 1, 1];
const EYE = [0, 0, 0];
const POINTS = new Float32Array(8);
/** @param {RenderModel} model */
const pointValuesOf = model=>{
    putPointLimits(POINTS, 0, model);
    putPointScale(POINTS, 4, model);
    return POINTS;
};

/**
 * @param {RenderModel} model
 * @param {import('../webgpu/internal/pipeline.js').LightingState | null} [lighting]
 * @param {(floats: number) => Float32Array} [take]  Where the block's floats come from.
 * @param {boolean} [mips]  False pins every sample to the top level.
 * @param {import('../webgpu/internal/fixedfunction.js').UniformTail} [tail]
 *     What the block carries past the lights, as the draw's shader declares it.
 * @returns {Float32Array} the block an ordinary draw carries
 */
export function uniformsOf(model, lighting, take, mips = true, tail = undefined){
    const rs = (/** @type {string} */ name)=>model.renderStates.get(D3DRS[name]) ?? 0;
    const world = transformOf(model, D3DTS.WORLD);
    const view = transformOf(model, D3DTS.VIEW);
    const worldView = multiplyMatrices(world, view, WORLD_VIEW);
    const projection = transformOf(model, D3DTS.PROJECTION);
    return uniformBlock({
        worldViewProjection: multiplyMatrices(worldView, projection, WORLD_VIEW_PROJECTION),
        world,
        worldView,
        viewport: model.viewport,
        textureFactor: rs('TEXTUREFACTOR'),
        fogColor: rs('FOGCOLOR'),
        // Held as DWORDs like every other render state, and floats to everyone
        // who uses them. A fog that fades over the wrong distance is the same
        // picture as no fog at all when the range is huge, and a white frame
        // when it is tiny.
        fogFactors: [
            bitsFloat(rs('FOGSTART')),
            bitsFloat(rs('FOGEND')),
            bitsFloat(rs('FOGDENSITY')),
        ],
        affineProjection: isAffine(projection),
        alphaRef: rs('ALPHAREF'),
        stages: stageFlags(model, mips),
        textureTransforms: stageTransforms(model),
        material: model.material,
        ambient: rs('AMBIENT'),
        eye: lighting?.localViewer === false ? viewerDirection(view, EYE) : eyePosition(view, EYE),
        ...(lighting ? { normalMatrix: normalMatrixFor(model, world, NORMAL_MATRIX) } : {}),
        ...(generatesFromNormal(model)
            ? { cameraNormalMatrix: normalMatrixOf(worldView, CAMERA_NORMAL_MATRIX) }
            : {}),
        points: pointValuesOf(model),
        // The shader declares an array exactly as long as the lighting state
        // said, so a block that carried lights it does not know about would be
        // read past its own end.
        lights: lighting ? enabledLights(model) : [],
        ...(tail?.stageConstants ? { stageConstants: stageConstantsOf(model) } : {}),
        ...(tail?.bump ? { bumpEnv: bumpEnvOf(model) } : {}),
        ...(tail?.clipPlanes ? { clipPlanes: clipPlanesOf(model, clipMaskOf(model), world) } : {}),
    }, take);
}

/**
 * The transform of each stage whose flags name a count the matrix runs over
 * (`coordinateTransformOf`), by columns, as the fixed vertex stage reads it; the
 * identity for the rest, which no stage reads.
 *
 * @param {RenderModel} model
 */
const stageTransforms = model=>{
    const transforms = STAGE_TRANSFORMS;
    for (let index = 0; index < TRANSFORM_STAGES; index++)
    {
        const flags = model.stageStates(index)?.get(D3DTSS.TEXTURETRANSFORMFLAGS) ?? 0;
        const matrix = model.transforms.get(D3DTS.TEXTURE0 + index);
        if ((coordinateTransformOf(flags) & 0xff) === 0 || !matrix)
        {
            transforms[index] = PLANAR_IDENTITY_FLOATS;
            continue;
        }
        const rows = transforms[index] = STAGE_ROWS[index];
        for (let k = 0; k < 16; k++)
        {
            rows[k] = matrix[PLANAR_ROWS[k]];
        }
    }
    return transforms;
};

/** `stageTransforms`' list and the rows of its stages, filled again for each block. */
const STAGE_TRANSFORMS = /** @type {Float32Array[]} */ ([]);
const STAGE_ROWS = Array.from({ length: TRANSFORM_STAGES }, ()=>new Float32Array(16));

/**
 * The level of detail a managed texture was set to: the most detailed level a
 * sample reaches, alongside the stage's own MAXMIPLEVEL, whichever is less
 * detailed (Wine's d3d9 maxmip_test).
 *
 * @param {any} texture
 * @returns {number}
 */
const lodOf = texture=>texture?.GetLOD?.() ?? 0;

/** Where D3DSAMP_SRGBTEXTURE lives in a stage's states (`SAMPLER_STATE_KEY`). */
const SRGB_TEXTURE = SAMPLER_STATE_KEY[D3DSAMP.SRGBTEXTURE];

/**
 * Whether sRGB reads and writes are done (`app.debug.srgb`): off, every
 * texel is read and written as stored, as before they were -- a picture that
 * changed with them told from one that did not, on the running program.
 */
export const srgbHonoured = { value: true };

/**
 * Whether a stage samples its texture as sRGB (Direct3D 9's
 * D3DSAMP_SRGBTEXTURE; 8 has no such state): texels decoded to linear before
 * the shader sees them.
 *
 * @param {RenderModel} model @param {number} stage
 */
const readsSrgb = (model, stage)=>(model.stageStates(stage)?.get(SRGB_TEXTURE) ?? 0) !== 0;

/**
 * Whether the target is written as sRGB (D3DRS_SRGBWRITEENABLE): what a draw
 * outputs encoded on the way into a target whose format has an sRGB form.
 *
 * @param {RenderModel} model
 */
const writesSrgb = model=>(model.renderStates.get(D3DRS9.SRGBWRITEENABLE) ?? 0) !== 0;

/**
 * A linear channel in 0..1 as sRGB encodes it.
 *
 * @param {number} linear
 */
const srgbEncode = linear=>(linear <= 0.0031308 ? linear * 12.92
    : 1.055 * linear ** (1 / 2.4) - 0.055);

/**
 * Whether a draw's colour is encoded to sRGB on its way out: asked for, and
 * the target one Direct3D 9 writes as sRGB, an eight-bit one; a
 * floating-point target takes the value as it is.
 *
 * @param {RenderModel} model @param {string | undefined} targetFormat  The GPU format.
 */
const encodesSrgb = (model, targetFormat)=>srgbHonoured.value && writesSrgb(model)
    && targetFormat !== undefined && srgbViewFormats(targetFormat).length > 0;

/** Luminance formats a target can be: one channel kept for all three colours. */
/** @type {ReadonlySet<number>} */
const LUMINANCE_TARGETS = new Set([D3DFMT.L8, D3DFMT.A8L8, D3DFMT.A4L4, D3DFMT.L16]);

/**
 * Whether the target keeps one luminance for the three colours: the GPU's
 * copy is four channels, so a draw writes its red into all three, which is
 * what reading the target back or sampling it gives (Wine's d3d9
 * pixelshader_blending_test, L8).
 *
 * @param {RenderModel} model
 */
const writesLuminance = model=>model.renderTarget !== undefined && model.renderTarget !== null
    && LUMINANCE_TARGETS.has(describe(model.renderTarget).Format);

/**
 * The scissor rectangle where the test is on, for a dump: one that holds nothing draws nothing, and
 * nothing else in the line says so.
 *
 * @param {RenderModel} model
 */
const scissorNoteOf = ({ scissor, renderStates })=>(scissor === undefined
    || !renderStates.get(D3DRS9.SCISSORTESTENABLE) ? ''
    : ` scissor=${scissor.left},${scissor.top}..${scissor.right},${scissor.bottom}`);

/**
 * A draw's sRGB states as a dump writes them: `w` for a target written as
 * sRGB, then each stage sampled as sRGB; nothing when neither: what the
 * program asked, whether or not the target or the texture has an sRGB form.
 *
 * @param {RenderModel} model
 */
const srgbNoteOf = model=>{
    const stages = [];
    for (let stage = 0; stage < SAMPLER_COUNT; stage++)
    {
        if (readsSrgb(model, stage))
        {
            stages.push(stage);
        }
    }
    const write = writesSrgb(model);
    return write || stages.length > 0 ? ` srgb=${write ? 'w' : ''}${stages.join(',')}` : '';
};

/**
 * The view a stage samples a surface through: its sRGB one where the stage
 * reads sRGB and the surface has one, so texels are decoded to linear before
 * they are filtered, as Direct3D 9 hardware decodes them.
 *
 * @param {{ view: any, srgbView?: any }} surface @param {RenderModel} model
 * @param {number} stage
 */
const sampledView = (surface, model, stage)=>(srgbHonoured.value && surface.srgbView
    && readsSrgb(model, stage)
    ? surface.srgbView : surface.view);

/** @param {RenderModel} model @param {boolean} mips */
const stageFlags = (model, mips)=>{
    for (let index = 0; index < SAMPLED_STAGES; index++)
    {
        STAGE_FLAGS[index] = samplerFlagsOf(model.stageStates(index), mips,
            lodOf(model.textures.get(index)));
    }
    return STAGE_FLAGS;
};
/** `stageFlags`' answer, filled again for each block. */
const STAGE_FLAGS = new Uint32Array(SAMPLED_STAGES);

/** Scratch for the two products every draw forms; copied into the block at once. */
const WORLD_VIEW = new Float32Array(16);
const WORLD_VIEW_PROJECTION = new Float32Array(16);
/** Scratch for a lit draw's normal matrix, likewise. */
const NORMAL_MATRIX = new Float32Array(16);
/** Scratch for the camera-space one of a draw generating from the normal. */
const CAMERA_NORMAL_MATRIX = new Float32Array(16);

/**
 * Whether two matrices hold the same bits: equal elements, zeros of the same
 * sign, and no not-a-number (which is never taken to be the same).
 *
 * @param {ArrayLike<number>} a @param {ArrayLike<number>} b
 */
function sameBits(a, b){
    for (let at = 0; at < 16; at++)
    {
        const x = a[at];
        if (x !== b[at] || (x === 0 && 1 / x !== 1 / b[at]))
        {
            return false;
        }
    }
    return true;
}

/**
 * Writes a value where it differs from what is there, zeros of either sign
 * and not-a-number told apart as `Object.is` tells them (which, called here,
 * would box each double it is handed).
 *
 * @param {Float64Array} values @param {number} at @param {number} value
 * @returns {number} 1 when it differed
 */
function keepValue(values, at, value){
    const held = values[at];
    if (held === value ? held !== 0 || 1 / held === 1 / value
        : Number.isNaN(held) && Number.isNaN(value))
    {
        return 0;
    }
    values[at] = value;
    return 1;
}

/**
 * A colour's four channels by `keepValue`, and whether there is one at all.
 *
 * @param {Float64Array} values @param {number} at @param {ColourValue | undefined} colour
 * @returns {number}
 */
function keepColour(values, at, colour){
    if (!colour)
    {
        // No colour is sampled as '-', which no four numbers are.
        return keepValue(values, at + 4, 0) | keepValue(values, at, NaN) | 1;
    }
    return keepValue(values, at + 4, 1) | keepValue(values, at, colour.r)
        | keepValue(values, at + 1, colour.g) | keepValue(values, at + 2, colour.b)
        | keepValue(values, at + 3, colour.a);
}

/**
 * Whether a stage of a cascade generates its coordinates from the normal.
 *
 * @param {readonly { texCoordIndex: number }[]} stages
 */
function readsNormalAnywhere(stages){
    for (let index = 0; index < stages.length; index++)
    {
        if (readsNormal(stages[index].texCoordIndex))
        {
            return true;
        }
    }
    return false;
}

/**
 * Whether a stage the cascade runs generates its coordinates from the
 * vertex normal -- or any stage, for a pixel shader, which reads its stages'
 * coordinates whatever their COLOROP says.
 *
 * @param {RenderModel} model @param {boolean} [everyStage]
 */
function generatesFromNormal(model, everyStage = false){
    for (let stage = 0; stage < STAGE_COUNT; stage++)
    {
        const states = model.stageStates(stage);
        if (!everyStage && (states.get(D3DTSS.COLOROP) ?? 0) === D3DTOP.DISABLE)
        {
            return false;
        }
        if (readsNormal(states.get(D3DTSS.TEXCOORDINDEX) ?? 0))
        {
            return true;
        }
    }
    return false;
}

/** A block's bytes where they lie. @param {Float32Array} floats */
const bytesOfFloats = floats=>new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength);

/** What a preparation's block field holds before its first draw writes one. */
const EMPTY_BLOCK = new UniformBlock(new Float32Array(0));

/**
 * The first stage of a cascade whose operation read a texture where none is
 * bound, and so passed the current colour on instead.
 *
 * @typedef {Object} CascadeTruncation
 * @property {number} stage  the stage
 * @property {'texture'} reason
 * @property {string} detail  the stage's state, for a report to name
 */

/**
 * The stage cascade a draw runs, and which texture each stage samples.
 *
 * The cascade ends at the first stage whose colour operation is off, and
 * nowhere else. An operation that reads the texture argument with nothing
 * bound there passes the current colour or alpha on unchanged, the colour
 * and the alpha each on its own -- untextured geometry drawn with stage zero
 * at its default is its vertex colour and alpha, and a colour taken from the
 * texture factor beside it is still that colour (Wine's d3d8
 * test_fog_interpolation). A coordinate set the vertex does not carry is
 * sampled at zero (texop_test).
 *
 * Only the arguments the two operations actually read count. Stage state
 * persists across draws, so an unread slot holds whatever an earlier draw put
 * there; treating a stale D3DTA_TEXTURE in one as a demand for a texture ends
 * the cascade at a stage that never wanted one, and the draw loses its
 * texturing with the rest of the picture intact.
 *
 * A vertex shader leaves D3DTSS_TEXCOORDINDEX nothing to do: the index and
 * its generation modes belong to fixed-function vertex processing, which a
 * shader replaces, and stage n samples the oTn the shader wrote -- wined3d's
 * fixed-function fragment stage reads its own stage's varying and applies the
 * index only in its fixed-function vertex stage. `shaderCoordinates` says the
 * vertices are a shader's.
 *
 * @param {RenderModel} model
 * @param {import('../webgpu/internal/vertexformat.js').VertexLayout} layout
 * @param {{ shaderCoordinates?: boolean, onesOf?: (texture: any) => number,
 *     comparedOf?: (texture: any) => boolean, stageLimit?: number }} [how]
 *     `stageLimit`: the stages kept, the rest as if disabled
 *     `onesOf` is the channels a texture samples as one that the GPU's texture
 *     lacks (`sampledOnes`); none when absent. `comparedOf` says a texture is a
 *     shadow map, which its stage compares with (dimension 'shadow').
 * @returns {{ stages: import('../webgpu/internal/pipeline.js').StageKey[],
 *             textures: (any | null)[], truncated: CascadeTruncation | null }}
 */
export function stageCascade(model, layout, how = {}){
    const onesOf = how.onesOf ?? (()=>0);
    const comparedOf = how.comparedOf ?? (()=>false);
    /** @type {import('../webgpu/internal/pipeline.js').StageKey[]} */
    const stages = [];
    /** @type {(any | null)[]} */
    const textures = [];
    /** @type {CascadeTruncation | null} */
    let unbound = null;
    const limit = how.stageLimit ?? STAGE_COUNT;
    for (let stage = 0; stage < Math.min(STAGE_COUNT, limit); stage++)
    {
        const states = model.stageStates(stage);
        const get = (/** @type {number} */ state)=>states.get(state) ?? 0;
        const colorOp = get(D3DTSS.COLOROP);
        if (colorOp === D3DTOP.DISABLE)
        {
            break;
        }
        const texCoordIndex = how.shaderCoordinates ? stage : get(D3DTSS.TEXCOORDINDEX);
        const transformFlags = get(D3DTSS.TEXTURETRANSFORMFLAGS);
        const key = {
            colorOp,
            colorArg1: get(D3DTSS.COLORARG1),
            colorArg2: get(D3DTSS.COLORARG2),
            alphaOp: get(D3DTSS.ALPHAOP),
            alphaArg1: get(D3DTSS.ALPHAARG1),
            alphaArg2: get(D3DTSS.ALPHAARG2),
            ...arguments0(get),
            ...bumpOf(get),
            ...resultOf(get),
            texCoordIndex,
            // The count the fixed vertex stage runs the stage's matrix over,
            // and whether the pixel divides by w (`processedCoordinate`).
            transform: coordinateTransformOf(transformFlags),
        };
        const texture = model.textures.get(stage) ?? null;
        if (!texture)
        {
            const colour = readsTexture(key.colorOp, key.colorArg1, key.colorArg2, key.colorArg0);
            const alpha = readsTexture(key.alphaOp, key.alphaArg1, key.alphaArg2, key.alphaArg0);
            if ((colour || alpha) && !unbound)
            {
                unbound = {
                    stage,
                    reason: 'texture',
                    detail: `${key.colorOp}(${key.colorArg1},${key.colorArg2})`
                        + `/${key.alphaOp}(${key.alphaArg1},${key.alphaArg2})`
                        + ` tci=${key.texCoordIndex} sets=${layout.texCoordSets}`,
                };
            }
            if (colour)
            {
                key.colorOp = D3DTOP.SELECTARG1;
                key.colorArg1 = D3DTA.CURRENT;
            }
            if (alpha)
            {
                key.alphaOp = D3DTOP.SELECTARG1;
                key.alphaArg1 = D3DTA.CURRENT;
            }
        }
        const samples = readsTexture(key.colorOp, key.colorArg1, key.colorArg2, key.colorArg0)
            || readsTexture(key.alphaOp, key.alphaArg1, key.alphaArg2, key.alphaArg0);
        // A shadow map is compared through a sampler of its own, which
        // filters and addresses as the stage asks.
        const shadow = samples && comparedOf(texture);
        const dimension = shadow ? 'shadow' : samples ? textureDimensionOf(texture) : '2d';
        const ones = samples && !shadow ? onesOf(texture) : 0;
        const lodBias = samples && !shadow ? lodBiasOf(get(D3DTSS.MIPMAPLODBIAS)) : 0;
        const addressing = samples && !shadow ? addressVariantOf(get, dimension)
            : NO_ADDRESS_VARIANT;
        stages.push(dimension === '2d' && ones === 0 && lodBias === 0
            && addressing === NO_ADDRESS_VARIANT ? key : {
                ...key,
                ...(dimension === '2d' ? {} : { dimension }),
                ...(ones === 0 ? {} : { ones }),
                ...(lodBias === 0 ? {} : { lodBias }),
                ...addressing,
            });
        textures.push(samples ? texture : null);
    }
    // A stage at the end that only passes the current colour and alpha on
    // changes nothing, and draws as no stage at all.
    const passes = (/** @type {import('../webgpu/internal/pipeline.js').StageKey} */ key)=>
        key.colorOp === D3DTOP.SELECTARG1 && (key.colorArg1 & ~D3DTA_SELECTMASK) === 0
        && (key.colorArg1 & D3DTA_SELECTMASK) === D3DTA.CURRENT
        && key.alphaOp === D3DTOP.SELECTARG1 && (key.alphaArg1 & ~D3DTA_SELECTMASK) === 0
        && (key.alphaArg1 & D3DTA_SELECTMASK) === D3DTA.CURRENT;
    while (stages.length > 0 && passes(stages[stages.length - 1]))
    {
        stages.pop();
        textures.pop();
    }
    return { stages, textures, truncated: unbound };
}

/**
 * A bump stage's matrix and luminance, only for a bump stage: they are written
 * into its shader, and a key that carried them always would split pipelines
 * that draw identically.
 *
 * @param {(state: number)=>number} get
 * @returns {{ bump?: number[] }}
 */
function bumpOf(get){
    const op = get(D3DTSS.COLOROP);
    if (op !== D3DTOP.BUMPENVMAP && op !== D3DTOP.BUMPENVMAPLUMINANCE)
    {
        return {};
    }
    return { bump: [bitsFloat(get(D3DTSS.BUMPENVMAT00)), bitsFloat(get(D3DTSS.BUMPENVMAT01)),
        bitsFloat(get(D3DTSS.BUMPENVMAT10)), bitsFloat(get(D3DTSS.BUMPENVMAT11)),
        bitsFloat(get(D3DTSS.BUMPENVLSCALE)), bitsFloat(get(D3DTSS.BUMPENVLOFFSET))] };
}

/**
 * Where a stage writes, only for one that writes the temporary register: a
 * bump stage writes nothing, and every other the current colour unless
 * D3DTSS_RESULTARG says D3DTA_TEMP.
 *
 * @param {(state: number)=>number} get
 * @returns {{ resultArg?: number }}
 */
function resultOf(get){
    const op = get(D3DTSS.COLOROP);
    return op !== D3DTOP.BUMPENVMAP && op !== D3DTOP.BUMPENVMAPLUMINANCE
        && (get(D3DTSS.RESULTARG) & D3DTA_SELECTMASK) === D3DTA.TEMP
        ? { resultArg: D3DTA.TEMP } : {};
}

/**
 * A stage's ARG0 operands, only for an operation that reads one: a key that
 * carried them always would split pipelines that draw identically.
 *
 * @param {(state: number)=>number} get
 * @returns {{ colorArg0?: number, alphaArg0?: number }}
 */
function arguments0(get){
    const three = (/** @type {number} */ op)=>op === D3DTOP.MULTIPLYADD || op === D3DTOP.LERP;
    return {
        ...(three(get(D3DTSS.COLOROP)) ? { colorArg0: get(D3DTSS.COLORARG0) } : {}),
        ...(three(get(D3DTSS.ALPHAOP)) ? { alphaArg0: get(D3DTSS.ALPHAARG0) } : {}),
    };
}

/**
 * Whether an operation reads its stage's texture: through an argument it
 * reads, or by blending by the texture's alpha.
 *
 * @param {number} op @param {number} arg1 @param {number} arg2 @param {number} [arg0]
 */
function readsTexture(op, arg1, arg2, arg0){
    return op === D3DTOP.BLENDTEXTUREALPHA || op === D3DTOP.BLENDTEXTUREALPHAPM
        || op === D3DTOP.BUMPENVMAP || op === D3DTOP.BUMPENVMAPLUMINANCE
        || argumentsRead(op, arg1, arg2, arg0)
            .some(arg=>(arg & D3DTA_SELECTMASK) === D3DTA.TEXTURE);
}

/**
 * The fog mode a draw runs under: the table mode when the program set one,
 * else the vertex mode, and none when fog is disabled or a caller turned it
 * off. Table fog takes precedence at the API's own rule.
 *
 * @param {RenderModel} model
 * @param {boolean} [applied]  False runs the draw as if fog were disabled.
 * @returns {number} D3DFOG; NONE is 0.
 */
export function fogModeOf(model, applied = true){
    return fogOf(model, applied).mode;
}

/**
 * Where a draw's fog factor comes from, and the curve it is computed by.
 *
 * D3DRS_FOGENABLE with both modes NONE is not "no fog": the factor is then
 * the specular alpha, which is how a program that computes its own fog hands
 * it over. Wine's d3d9 test_fog_interpolation draws that case fogged by the
 * interpolated specular alpha, flat shading or not.
 *
 * @param {RenderModel} model
 * @param {boolean} [applied]  False runs the draw as if fog were disabled.
 * @returns {{ source: number, mode: number }} FOG_SOURCE and D3DFOG
 */
export function fogOf(model, applied = true){
    const states = model.renderStates;
    if (!applied || (states.get(D3DRS.FOGENABLE) ?? 0) === 0)
    {
        return NO_FOG;
    }
    const table = states.get(D3DRS.FOGTABLEMODE) ?? 0;
    if (table !== D3DFOG.NONE)
    {
        return fogBy(FOG_SOURCE.TABLE, table);
    }
    const vertex = states.get(D3DRS.FOGVERTEXMODE) ?? 0;
    return vertex !== D3DFOG.NONE ? fogBy(FOG_SOURCE.VERTEX, vertex) : SPECULAR_FOG;
}

const NO_FOG = Object.freeze({ source: FOG_SOURCE.NONE, mode: D3DFOG.NONE });
const SPECULAR_FOG = Object.freeze({ source: FOG_SOURCE.SPECULAR, mode: D3DFOG.NONE });
/** The answers `fogOf` gave, made once each. @type {{ source: number, mode: number }[]} */
const FOGS = [];
/** @param {number} source @param {number} mode */
const fogBy = (source, mode)=>{
    for (let at = 0; at < FOGS.length; at++)
    {
        if (FOGS[at].source === source && FOGS[at].mode === mode)
        {
            return FOGS[at];
        }
    }
    const fog = Object.freeze({ source, mode });
    // A mode is the program's dword, and may be any.
    if (FOGS.length < 16)
    {
        FOGS.push(fog);
    }
    return fog;
};

/**
 * Whether the vertex colours are flat over each primitive: D3DSHADE_FLAT.
 * Gouraud is the default, and Phong, which no device implements, draws as it.
 *
 * @param {RenderModel} model
 */
const isFlatShaded = model=>
    (model.renderStates.get(D3DRS.SHADEMODE) ?? 0) === D3DSHADE.FLAT;

/**
 * Whether a projection is affine -- its fourth column (0, 0, 0, 1) -- which is
 * Direct3D's test for taking table fog over the pixel's z rather than its w.
 *
 * @param {ArrayLike<number>} projection
 */
export const isAffine = projection=>projection[3] === 0 && projection[7] === 0
    && projection[11] === 0 && projection[15] === 1;

/** What a Direct3D 8 ZBIAS step is in depth units, as Direct3D 9's DEPTHBIAS says one. */
const ZBIAS_STEP = -0.000005;

/**
 * The depth bias a draw is made with, in WebGPU's terms: a count of the depth
 * format's smallest steps and a factor of the polygon's slope. Direct3D 9's
 * DEPTHBIAS is in depth units and SLOPESCALEDEPTHBIAS the same factor;
 * Direct3D 8's ZBIAS is a step count from 0 to 16, each step pulling the
 * polygon nearer. A decal laid on a wall leans on it to stay in front:
 * without it the two take turns as the camera moves.
 *
 * Each ZBIAS step is at least one of the format's steps: WebGPU's bias is a
 * whole count of them, and 0.000005 of a 16-bit depth is a third of one, so
 * on D16 a ZBIAS of 1 rounded to no bias at all.
 *
 * @param {any} model @param {string | undefined} depthFormat
 * @param {string | undefined} topology
 * @param {(detail: string) => void} [diverge]
 * @returns {{ depthBias?: number, depthBiasSlopeScale?: number }}
 */
function depthBiasOf(model, depthFormat, topology, diverge){
    if (depthFormat === undefined)
    {
        return {};
    }
    const zbias = (model.renderStates.get(D3DRS.ZBIAS) ?? 0) & 0xff;
    const units = bitsFloat(model.renderStates.get(D3DRS9.DEPTHBIAS) ?? 0);
    const slope = bitsFloat(model.renderStates.get(D3DRS9.SLOPESCALEDEPTHBIAS) ?? 0);
    // WebGPU allows a bias only on triangles.
    if (topology !== undefined && topology !== 'triangle-list'
        && !topology.startsWith('triangle-strip') && topology !== POINT_QUADS)
    {
        if (zbias !== 0 || (Number.isFinite(units) && units !== 0)
            || (Number.isFinite(slope) && slope !== 0))
        {
            diverge?.('a depth bias on lines or points is not made: WebGPU biases triangles'
                + ' alone');
        }
        return {};
    }
    const steps = depthFormat === 'depth16unorm' ? 65536 : 16777216;
    const depthBias = (Number.isFinite(units) ? Math.round(units * steps) : 0)
        - zbias * Math.max(1, Math.round(-ZBIAS_STEP * steps));
    const depthBiasSlopeScale = Number.isFinite(slope) ? slope : 0;
    return {
        ...depthBias !== 0 ? { depthBias } : {},
        ...depthBiasSlopeScale !== 0 ? { depthBiasSlopeScale } : {},
    };
}

/**
 * The render state of a draw, as the pipeline cache keys it.
 *
 * The two paired blend modes are expanded here: they set both factors from one
 * value, and the pipeline table refuses them by name rather than guessing.
 *
 * @param {RenderModel} model
 * @param {Object} shape
 * @param {number} shape.fvf
 * @param {import('../webgpu/internal/vertexformat.js').VertexLayout} [shape.vertexLayout]
 * @param {string} [shape.vertexLayoutKey]
 * @param {string} shape.topology
 * @param {string} shape.targetFormat
 * @param {boolean} [shape.targetHasAlpha]
 *     Whether the target's Direct3D format has an alpha channel at all.
 * @param {(string | null)[]} [shape.extraFormats]  The GPU formats of the
 *     targets bound past the first (`formatsOf`), null where none is.
 * @param {boolean} [shape.noPrimary]  No fragment output at location zero.
 * @param {readonly number[]} [shape.writtenTargets]  The targets past the
 *     first the stage writes (a pixel shader's oC1 to oC3); one it does not
 *     write is left as it is.
 * @param {boolean} [shape.fog]  Whether fog is applied at all; see RendererOptions.
 * @param {string | undefined} shape.depthFormat
 * @param {import('../webgpu/internal/pipeline.js').StageKey[]} shape.stages
 * @param {import('../webgpu/internal/pipeline.js').LightingState | null} [shape.lighting]
 * @param {boolean} [shape.clipping]  Whether the vertices are clipped by the
 *     user planes at all: not a pre-transformed vertex.
 * @param {boolean} [shape.clipDistances]  Whether the device clips by distances.
 * @param {boolean} [shape.clipsBehindEye]  Whether a pre-transformed vertex
 *     with a negative RHW is clipped behind the eye (decisions.md A45).
 * @param {(detail: string) => void} [shape.diverge]  told of a state's value
 *     Direct3D does not define, drawn as the state's default
 * @returns {import('../webgpu/internal/pipeline.js').PipelineState}
 */
export function pipelineStateOf(model, shape){
    const known = knownStates(shape.diverge);
    const rs = (/** @type {string} */ name)=>known(name, model.renderStates.get(D3DRS[name]) ?? 0);
    const rs9 = (/** @type {number} */ state)=>model.renderStates.get(state) ?? 0;
    let srcBlend = rs('SRCBLEND');
    let destBlend = rs('DESTBLEND');
    if (srcBlend === D3DBLEND.BOTHSRCALPHA)
    {
        srcBlend = D3DBLEND.SRCALPHA;
        destBlend = D3DBLEND.INVSRCALPHA;
    }
    else if (srcBlend === D3DBLEND.BOTHINVSRCALPHA)
    {
        srcBlend = D3DBLEND.INVSRCALPHA;
        destBlend = D3DBLEND.SRCALPHA;
    }
    const fog = fogOf(model, shape.fog !== false);
    // Direct3D ties the depth write to the test: with ZENABLE off nothing is
    // written, whatever ZWRITEENABLE says. WebGPU writes under 'always', so
    // the write goes off with the test here, where the API's rule is known.
    const depthTest = shape.depthFormat !== undefined && rs('ZENABLE') !== D3DZB.FALSE;

    return {
        fvf: shape.fvf,
        vertexShader: 0,
        pixelShader: 0,
        targetFormat: shape.targetFormat,
        depthFormat: shape.depthFormat,
        ...(encodesSrgb(model, shape.targetFormat) ? { srgbWrite: true } : {}),
        ...(writesLuminance(model) ? { luminance: true } : {}),
        topology: shape.topology === POINT_QUADS ? 'point-list' : shape.topology,
        depthTest,
        depthWrite: depthTest && rs('ZWRITEENABLE') !== 0,
        depthFunc: rs('ZFUNC'),
        ...depthBiasOf(model, shape.depthFormat, shape.topology, shape.diverge),
        cullMode: rs('CULLMODE'),
        blend: rs('ALPHABLENDENABLE') !== 0,
        srcBlend,
        destBlend,
        blendOp: rs('BLENDOP'),
        // Direct3D 9's states; a Direct3D 8 model never sets them.
        ...(rs9(D3DRS9.SEPARATEALPHABLENDENABLE) !== 0
            ? {
                srcBlendAlpha: known('SRCBLEND', rs9(D3DRS9.SRCBLENDALPHA)),
                destBlendAlpha: known('DESTBLEND', rs9(D3DRS9.DESTBLENDALPHA)),
                blendOpAlpha: known('BLENDOP', rs9(D3DRS9.BLENDOPALPHA)),
            }
            : {}),
        // A target whose format has no alpha channel must not be written with
        // one. Every backend renders into four channels because three-channel
        // targets do not exist, so the channel the program was told is absent
        // is physically there -- and a blend that touches it decides how
        // opaque the presented frame is, which nothing in the picture explains.
        colorWrite: shape.noPrimary ? 0 : rs('COLORWRITEENABLE')
            & (shape.targetHasAlpha === false ? ~COLORWRITEENABLE_ALPHA : ~0),
        ...(shape.extraFormats ? { extraTargets: shape.extraFormats.map((format, index)=>(format
            ? { format, colorWrite: shape.writtenTargets?.includes(index + 1)
                ? rs9(D3DRS9.COLORWRITEENABLE1 + index) & 0xf : 0 }
            : null)) } : {}),
        alphaTest: rs('ALPHATESTENABLE') !== 0,
        alphaFunc: rs('ALPHAFUNC'),
        fogMode: fog.mode,
        fogSource: fog.source,
        stages: shape.stages,
        // Specular is a fragment-stage decision as much as a lighting one: the
        // vertex's specular colour is added after the cascade whether lighting
        // computed it or the program supplied it.
        specularEnable: rs('SPECULARENABLE') !== 0,
        lighting: shape.lighting ?? null,
        normalizeNormals: rs('NORMALIZENORMALS') !== 0,
        flatShading: isFlatShaded(model),
        // Range fog is vertex fog's alone: table fog is the pixel's depth.
        rangeFog: fog.source === FOG_SOURCE.VERTEX && rs('RANGEFOGENABLE') !== 0,
        ...(shape.vertexLayout ? {
            vertexLayout: shape.vertexLayout,
            vertexLayoutKey: shape.vertexLayoutKey,
        } : {}),
        ...(shape.topology === POINT_QUADS ? { points: pointsOf(model) } : {}),
        ...clippingOf(model, shape),
        ...(shape.clipsBehindEye ? { clipsBehindEye: true } : {}),
        ...(shape.depthFormat !== undefined && hasStencil(shape.depthFormat)
            && (model.renderStates.get(STENCIL_RS.ENABLE) ?? 0) !== 0
            ? { stencil: stencilOf(model, shape.diverge) } : {}),
        ...blendConstantOf(model),
    };
}

/**
 * The user clip planes a draw's vertex stage clips by, only for one that
 * clips: the state of every other draw is as it was.
 *
 * @param {RenderModel} model
 * @param {{ clipping?: boolean, clipDistances?: boolean }} shape
 * @returns {{ clipPlanes?: number, clipDistances?: boolean }}
 */
function clippingOf(model, shape){
    const mask = shape.clipping === false ? 0 : clipMaskOf(model);
    if (mask === 0)
    {
        return {};
    }
    return { clipPlanes: mask, ...(shape.clipDistances ? { clipDistances: true } : {}) };
}

/** D3DBLEND_BLENDFACTOR and D3DBLEND_INVBLENDFACTOR, Direct3D 9's alone. */
const CONSTANT_FACTORS = new Set([14, 15]);

/**
 * The colour D3DRS_BLENDFACTOR names, for a blend that reads it. It is a
 * state of the pass in WebGPU, not of the pipeline, so it travels with the
 * draw and stays out of the pipeline's key; a draw that does not read it
 * carries none, and the pass keeps whatever the last one set.
 *
 * @param {any} model
 * @returns {{ blendConstant?: { r: number, g: number, b: number, a: number } }}
 */
function blendConstantOf(model){
    const rs = (/** @type {number} */ state)=>model.renderStates.get(state) ?? 0;
    if (rs(D3DRS.ALPHABLENDENABLE) === 0)
    {
        return {};
    }
    const separate = rs(D3DRS9.SEPARATEALPHABLENDENABLE) !== 0;
    const factors = [rs(D3DRS.SRCBLEND), rs(D3DRS.DESTBLEND),
        ...(separate ? [rs(D3DRS9.SRCBLENDALPHA), rs(D3DRS9.DESTBLENDALPHA)] : [])];
    if (!factors.some(factor=>CONSTANT_FACTORS.has(factor)))
    {
        return {};
    }
    // As WebGPU takes it: 32 bits read out of a state at every draw are an object each time.
    const argb = model.renderStates.get(D3DRS9.BLENDFACTOR) ?? 0xffffffff;
    return { blendConstant: { r: (argb >>> 16 & 0xff) / 255, g: (argb >>> 8 & 0xff) / 255,
        b: (argb & 0xff) / 255, a: (argb >>> 24) / 255 } };
}

/** The stencil render states, the same numbers in Direct3D 8 and 9. */
const STENCIL_RS = Object.freeze({
    ENABLE: 52, FAIL: 53, ZFAIL: 54, PASS: 55, FUNC: 56, REF: 57, MASK: 58, WRITEMASK: 59,
    TWOSIDED: 185, CCW_FAIL: 186, CCW_ZFAIL: 187, CCW_PASS: 188, CCW_FUNC: 189,
});

/**
 * The values each state that names a WebGPU enum may take, and the default a
 * value outside them is drawn as -- what a driver does with a value it does
 * not know, rather than a pipeline that cannot be built and a draw lost.
 * BOTHSRCALPHA and BOTHINVSRCALPHA (12, 13) are expanded before this.
 *
 * @type {Readonly<Record<string, { valid: (value: number) => boolean, fallback: number }>>}
 */
const STATE_DOMAINS = Object.freeze({
    SRCBLEND: { valid: v=>(v >= 1 && v <= 11) || v === 14 || v === 15, fallback: 2 },
    DESTBLEND: { valid: v=>(v >= 1 && v <= 11) || v === 14 || v === 15, fallback: 1 },
    BLENDOP: { valid: v=>v >= 1 && v <= 5, fallback: 1 },
    CULLMODE: { valid: v=>v >= 1 && v <= 3, fallback: 3 },
    ZFUNC: { valid: v=>v >= 1 && v <= 8, fallback: 4 },
    ALPHAFUNC: { valid: v=>v >= 1 && v <= 8, fallback: 8 },
    STENCILFUNC: { valid: v=>v >= 1 && v <= 8, fallback: 8 },
    STENCILOP: { valid: v=>v >= 1 && v <= 8, fallback: 1 },
});

/**
 * A reader of states by their domain: a value outside it is its default, and
 * said (`diverge`).
 *
 * @param {((detail: string) => void) | undefined} diverge
 * @returns {(name: string, value: number) => number}
 */
function knownStates(diverge){
    return (name, value)=>{
        const domain = STATE_DOMAINS[name];
        if (!domain || domain.valid(value >>> 0) || ((name === 'SRCBLEND') && (value === 12
            || value === 13)))
        {
            return value;
        }
        diverge?.(`a ${name} of ${value >>> 0} is not one this device draws: drawn as ${
            domain.fallback}, the state's default`);
        return domain.fallback;
    };
}

/**
 * Whether a draw made with this state may change its depth buffer, the stencil in it too.
 *
 * @param {any} state  A pipeline's.
 */
const writesDepth = ({ depthWrite, stencil })=>depthWrite === true || (!!stencil
    && (stencil.writeMask & 0xff) !== 0 && [stencil.fail, stencil.zfail, stencil.pass,
    stencil.ccwFail, stencil.ccwZfail, stencil.ccwPass].some(op=>op !== D3DSTENCILOP.KEEP));

/**
 * The stencil test the render states ask for. Unset states read as their
 * defaults: KEEP, ALWAYS, masks of all ones and a reference of zero. A
 * function or operation outside Direct3D's is its default, and said.
 *
 * @param {RenderModel} model
 * @param {(detail: string) => void} [diverge]
 * @returns {import('../webgpu/internal/pipeline.js').StencilState}
 */
function stencilOf(model, diverge){
    const known = knownStates(diverge);
    /** @param {number} state @param {number} fallback */
    const rs = (state, fallback)=>(model.renderStates.get(state) ?? fallback) >>> 0;
    /** @param {number} state */
    const func = state=>known('STENCILFUNC', rs(state, 8));
    /** @param {number} state */
    const op = state=>known('STENCILOP', rs(state, 1));
    const twoSided = rs(STENCIL_RS.TWOSIDED, 0) !== 0;
    const front = { func: func(STENCIL_RS.FUNC), fail: op(STENCIL_RS.FAIL),
        zfail: op(STENCIL_RS.ZFAIL), pass: op(STENCIL_RS.PASS) };
    return {
        ...front,
        ccwFunc: twoSided ? func(STENCIL_RS.CCW_FUNC) : front.func,
        ccwFail: twoSided ? op(STENCIL_RS.CCW_FAIL) : front.fail,
        ccwZfail: twoSided ? op(STENCIL_RS.CCW_ZFAIL) : front.zfail,
        ccwPass: twoSided ? op(STENCIL_RS.CCW_PASS) : front.pass,
        readMask: rs(STENCIL_RS.MASK, 0xffffffff),
        writeMask: rs(STENCIL_RS.WRITEMASK, 0xffffffff),
        ref: rs(STENCIL_RS.REF, 0) & 0xff,
    };
}

/**
 * How a point list is drawn: as sprites or not, scaled with distance or not.
 *
 * @param {RenderModel} model
 * @returns {import('../webgpu/internal/pipeline.js').PointState}
 */
function pointsOf(model){
    return {
        sprite: (model.renderStates.get(D3DRS.POINTSPRITEENABLE) ?? 0) !== 0,
        scale: (model.renderStates.get(D3DRS.POINTSCALEENABLE) ?? 0) !== 0,
    };
}

/** @type {Readonly<Record<number, string>>} */
const FILTER = Object.freeze({
    [D3DTEXF.NONE]: 'nearest',
    [D3DTEXF.POINT]: 'nearest',
    [D3DTEXF.LINEAR]: 'linear',
    [D3DTEXF.ANISOTROPIC]: 'linear',
});

/** @type {Readonly<Record<number, string>>} */
const ADDRESS = Object.freeze({
    [D3DTADDRESS.WRAP]: 'repeat',
    [D3DTADDRESS.MIRROR]: 'mirror-repeat',
    [D3DTADDRESS.CLAMP]: 'clamp-to-edge',
    // The two modes WebGPU lacks are clamped by the sampler, and the shader
    // folds a mirror-once coordinate and selects the border colour itself
    // (`addressVariantOf`).
    [D3DTADDRESS.BORDER]: 'clamp-to-edge',
    [D3DTADDRESS.MIRRORONCE]: 'clamp-to-edge',
});

/** GPUShaderStage.FRAGMENT. */
const FRAGMENT_VISIBILITY = 2;

/** D3DSTREAMSOURCE_INDEXEDDATA and _INSTANCEDATA, and the count beside them. */
const STREAMSOURCE_INDEXEDDATA = 0x40000000;
const STREAMSOURCE_INSTANCEDATA = 0x80000000;
const STREAMSOURCE_COUNT = 0x3fffffff;

/**
 * One level from the level above: a triangle over the target, and each pixel
 * the sampler's reading of the source at the pixel's centre, which for a
 * level half the size is the shared corner of the four texels it covers.
 */
const MIP_SHADER = `@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var sourceSampler: sampler;

struct Corner {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) index: u32) -> Corner {
    let corner = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
    var out: Corner;
    out.position = vec4f(corner * 2.0 - 1.0, 0.0, 1.0);
    out.uv = vec2f(corner.x, 1.0 - corner.y);
    return out;
}

@fragment
fn fs_main(in: Corner) -> @location(0) vec4f {
    return textureSampleLevel(source, sourceSampler, in.uv, 0.0);
}
`;

/**
 * A rectangle of one surface drawn over a rectangle of another, at any scale: the viewport
 * is the destination's rectangle, and the uniform block the source's in texture coordinates
 * (left, top, right, bottom).
 */
const STRETCH_SHADER = `@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var sourceSampler: sampler;
@group(0) @binding(2) var<uniform> area: vec4f;

struct Corner {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) index: u32) -> Corner {
    let corner = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
    var out: Corner;
    out.position = vec4f(corner * 2.0 - 1.0, 0.0, 1.0);
    out.uv = mix(area.xy, area.zw, vec2f(corner.x, 1.0 - corner.y));
    return out;
}

@fragment
fn fs_main(in: Corner) -> @location(0) vec4f {
    return textureSampleLevel(source, sourceSampler, in.uv, 0.0);
}
`;

/**
 * @param {Map<number, number>} states  one stage's states
 * @param {boolean} [mips]  False pins every sample to the top level.
 * @param {number} [lod]  The bound texture's own level of detail.
 * @returns {{ magFilter: string, minFilter: string, mipmapFilter: string,
 *             addressModeU: string, addressModeV: string, addressModeW: string,
 *             lodMinClamp: number, lodMaxClamp: number, maxAnisotropy?: number }}
 */
export function samplerDescriptorOf(states, mips = true, lod = 0){
    const get = (/** @type {number} */ state)=>states.get(state) ?? 0;
    const mipFilter = mips ? get(D3DTSS.MIPFILTER) : D3DTEXF.NONE;
    // With no mip filter the texture's own level of detail alone picks the
    // level (Wine's d3d9 maxmip_test).
    const finest = mipFilter === D3DTEXF.NONE ? lod : Math.max(get(D3DTSS.MAXMIPLEVEL), lod);
    return {
        magFilter: FILTER[get(D3DTSS.MAGFILTER)] ?? 'nearest',
        minFilter: FILTER[get(D3DTSS.MINFILTER)] ?? 'nearest',
        mipmapFilter: FILTER[mipFilter] ?? 'nearest',
        addressModeU: ADDRESS[get(D3DTSS.ADDRESSU)] ?? 'repeat',
        addressModeV: ADDRESS[get(D3DTSS.ADDRESSV)] ?? 'repeat',
        addressModeW: ADDRESS[get(D3DTSS.ADDRESSW)] ?? 'repeat',
        // D3DTEXF_NONE for the mip filter means one level alone, however many
        // the texture has: the finest a program allows, which is the nearest
        // it lets any sample come.
        lodMinClamp: finest,
        lodMaxClamp: mipFilter === D3DTEXF.NONE ? finest : LOD_MAX,
        ...anisotropyOf(get(D3DTSS.MINFILTER), get(D3DTSS.MAGFILTER), get(D3DTSS.MAXANISOTROPY),
            mipFilter),
    };
}

/**
 * An anisotropic filter's degree, which a sampler was given only as linear:
 * a floor or a road seen at a glance is blurred to a smear without it.
 * WebGPU filters anisotropically only with every filter linear, so a
 * sampler that asks for it has them so.
 *
 * @param {number} min @param {number} mag @param {number} degree  D3DSAMP_MAXANISOTROPY
 * @param {number} mipFilter
 * @returns {{ maxAnisotropy?: number, minFilter?: string, magFilter?: string,
 *     mipmapFilter?: string }}
 */
function anisotropyOf(min, mag, degree, mipFilter){
    const most = Math.min(16, Math.max(1, degree | 0));
    if ((min !== D3DTEXF.ANISOTROPIC && mag !== D3DTEXF.ANISOTROPIC) || most < 2
        || mipFilter === D3DTEXF.NONE)
    {
        return {};
    }
    return { maxAnisotropy: most, minFilter: 'linear', magFilter: 'linear',
        mipmapFilter: 'linear' };
}

/** WebGPU's own default for the far end of the level range. */
const LOD_MAX = 32;

/**
 * D3DTADDRESS, as the shader's two-bit address mode. Border and mirror-once
 * clamp, and the sample folds the coordinate and selects the border colour
 * (`addressVariantOf`).
 *
 * @type {Readonly<Record<number, number>>}
 */
const ADDRESS_BITS = Object.freeze({
    [D3DTADDRESS.WRAP]: 0,
    [D3DTADDRESS.MIRROR]: 1,
    [D3DTADDRESS.CLAMP]: 2,
    [D3DTADDRESS.BORDER]: 2,
    [D3DTADDRESS.MIRRORONCE]: 2,
});

/**
 * A stage's sampler state packed for the shader, which applies it itself.
 *
 * Every draw samples through one hardware sampler -- linear, repeating,
 * whole mip chain -- and the state a program set per stage is carried in the
 * uniform block instead: address mode per axis (bits 0-3, and 16-17 for a
 * volume's third), point filtering for magnification and minification (bits
 * 4-5), the mip mode (bits 6-7: none, point, linear), the most detailed
 * level allowed (bits 8-15) and the texture's own level of detail (bits
 * 24-31): the one level sampled with no mip filter, where D3DSAMP_MAXMIPLEVEL
 * does not count (Wine's d3d9 maxmip_test).
 * Measured reason: a device was seen to keep one sampler in force for every
 * draw of a run regardless of the group each draw bound, for stretches of
 * frames at a time, so a picture whose sampling depends on which sampler is
 * bound is not a picture the device can be trusted with.
 *
 * @param {Map<number, number>} states  one stage's states
 * @param {boolean} [mips]  False pins every sample to the top level.
 * @param {number} [lod]  The bound texture's own level of detail.
 * @returns {number}
 */
export function samplerFlagsOf(states, mips = true, lod = 0){
    const mipFilter = mips ? states.get(D3DTSS.MIPFILTER) ?? 0 : D3DTEXF.NONE;
    const mipMode = mipFilter === D3DTEXF.LINEAR ? 2 : mipFilter === D3DTEXF.NONE ? 0 : 1;
    const finest = Math.max(0, states.get(D3DTSS.MAXMIPLEVEL) ?? 0, lod);
    return (addressBits(states.get(D3DTSS.ADDRESSU))
        | (addressBits(states.get(D3DTSS.ADDRESSV)) << 2)
        | (pointBit(states.get(D3DTSS.MAGFILTER)) << 4)
        | (pointBit(states.get(D3DTSS.MINFILTER)) << 5)
        | (mipMode << 6)
        | ((Math.min(255, finest) & 0xff) << 8)
        | (addressBits(states.get(D3DTSS.ADDRESSW)) << 16)
        | ((Math.min(255, Math.max(0, lod)) & 0xff) << 24)) >>> 0;
}

/** @param {number | undefined} mode  D3DTADDRESS */
function addressBits(mode){
    return ADDRESS_BITS[mode ?? 0] ?? 0;
}

/** Whether a filter takes the nearest texel. @param {number | undefined} filter  D3DTEXF */
function pointBit(filter){
    return filter === D3DTEXF.LINEAR || filter === D3DTEXF.ANISOTROPIC ? 0 : 1;
}

/** The one sampler every draw samples through; the state is in the shader. */
export const HARDWARE_SAMPLER = Object.freeze({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    lodMinClamp: 0,
    lodMaxClamp: LOD_MAX,
});

/**
 * NOOVERWRITE wins when both are given: the lock is unsynchronised, and what
 * lies outside the locked range is kept rather than discarded.
 *
 * @param {number} flags D3DLOCK
 * @param {any} LockFlags the backend's
 * @returns {number}
 */
const lockFlagsOf = (flags, LockFlags)=>{
    if ((flags & D3DLOCK.NOOVERWRITE) !== 0)
    {
        return LockFlags.NOOVERWRITE;
    }
    if ((flags & D3DLOCK.DISCARD) !== 0)
    {
        return LockFlags.DISCARD;
    }
    return LockFlags.NONE;
};

/** @param {any} surface @returns {import('../d3d9/resources.js').SurfaceDesc} */
const describe = surface=>{
    surface.GetDesc(described);
    const { desc } = described;
    described.desc = undefined;
    return desc;
};
/** What `describe` is answered in, one for all. @type {{ desc?: any }} */
const described = { desc: undefined };

/** @typedef {{ x1: number, y1: number, x2: number, y2: number }} ClearRect */

/**
 * Intersect once with both limits. A device can name just the first few
 * rectangles. No list means all of the viewport under the scissor.
 * @param {readonly ClearRect[] | null} rects @param {number} count
 * @param {RenderModel['viewport']['rect']} view @param {RenderModel['scissor']} scissor
 * @returns {ClearRect[]}
 */
function clearAreas(rects, count, view, scissor){
    const left = Math.max(view.x, scissor?.left ?? -Infinity);
    const top = Math.max(view.y, scissor?.top ?? -Infinity);
    const right = Math.min(view.x + view.width, scissor?.right ?? Infinity);
    const bottom = Math.min(view.y + view.height, scissor?.bottom ?? Infinity);
    const areas = [];
    if (!rects?.length)
    {
        if (right > left && bottom > top)
        {
            areas.push({ x1: left, y1: top, x2: right, y2: bottom });
        }
        return areas;
    }
    for (let at = 0; at < count && at < rects.length; at++)
    {
        const rect = rects[at];
        const x1 = Math.max(left, rect.x1);
        const y1 = Math.max(top, rect.y1);
        const x2 = Math.min(right, rect.x2);
        const y2 = Math.min(bottom, rect.y2);
        if (x2 > x1 && y2 > y1)
        {
            areas.push({ x1, y1, x2, y2 });
        }
    }
    return areas;
}

/** @param {(string | null)[]} formats @param {number} colorWrite */
function clearTargets(formats, colorWrite){
    return formats.map(format=>format ? { format, colorWrite } : null);
}

/** @type {ClearRect[]} */
const NO_AREAS = [];

/** Bytes to the next multiple of four, which every buffer offset here must be. */
const alignUp = (/** @type {number} */ bytes)=>(bytes + 3) & ~3;

/** @param {Uint8Array} bytes @param {number} at @param {number} value */
function vertexWord(bytes, at, value){
    bytes[at] = value;
    bytes[at + 1] = value >>> 8;
    bytes[at + 2] = value >>> 16;
    bytes[at + 3] = value >>> 24;
}

/** The vertex a clear quad is made of: x, y, z, rhw and a D3DCOLOR. */
const CLEAR_FVF = FVF.XYZRHW | FVF.DIFFUSE;
const CLEAR_STRIDE = 20;

/**
 * @typedef {Object} RendererOptions
 * @property {any} backend
 * @property {import('../../../system/port.js').Port} guest
 *     The program's memory: a copy (`snapshot`) where the bytes are kept, in
 *     place (`view`) where they are uploaded before the guest runs again.
 * @property {(address: number, length: number) =>
 *     ((import('../opengl/kept-ranges.js').RangeWatch
 *     & { brought?: (base: number, length: number, out: number[]) => number })
 *     | null)} [watchWrites]
 *     Which pages of a range were written since a look: what a dynamic buffer
 *     uploads, compared against nothing. Absent where nothing can say. `brought`
 *     as `remote/in-place.js` has it.
 *     The same bytes without the copy, for a reader that is done with them
 *     before the guest runs again. Absent, a copy is read.
 * @property {(address: number, length: number, into?: Uint8Array, at?: number) => Uint8Array}
 *     [readHanded]  what of a range is, zeros between
 * @property {Set<(address: number, length: number) => void>} [takers]
 *     Who takes up now what lies in a range that could not be lent.
 * @property {(base: number, length: number) => number} [handed]
 *     How much of a range is there to be read (`remote/in-place.js`, `HANDED`).
 * @property {(base: number, length: number) => void} [tookIn]
 *     Told the range it has copied and reads no more during this call
 *     (`remote/in-place.js`): the program may store there.
 * @property {((descriptor: any)=>any) | null} [createSampler]
 *     The backend has no sampler of its own yet, so one is borrowed from
 *     whoever assembled the device. A textured draw without it is refused
 *     loudly rather than drawn white.
 * @property {() => Record<string, { count: number, bytes: number }>} [textureStorage]
 *     What the device's textures take of the program's memory, by pool, for a report.
 * @property {boolean} [dumpDraws]
 *     Record where every draw of the last frame landed and what state it ran
 *     under. Off by default: it transforms every vertex of every draw a second
 *     time on the processor, which is a cost an ordinary run must not pay.
 * @property {number} [dumpEvery]
 * @property {boolean} [verifyDynamic]
 *     A diagnostic: what each draw reads of a dynamic buffer is compared
 *     with the buffer's copy and the GPU's (`verify-dynamic.js`).
 * @property {{ dumpFrames: number, bufferLocks?: string, skipTexture?: string,
 *     skipShader?: string, occlusion?: string, stageLimit?: number, textureStats?: string,
 *     maxDraws?: number, written?: (lines: string[], frame: number) => void,
 *     snapshot?: string,
 *     snapped?: (id: string, shot: { width: number, height: number, info?: string,
 *         data: Uint8Array,
 *         format: string }) => void,
 *     replayLast?: (cut?: number) => boolean,
 *     shownDraws?: () => { lines: string[], sceneDraws: number },
 *     pick?: (x?: number, y?: number, tolerance?: number, depth?: number)
 *         => Promise<any>,
 *     shaderText?: (id: string) => any }} [liveDump]
 *     Set on a running program to have its next frames with draws written
 *     down as `dumpDraws` writes them; counts down as they are, and the last
 *     of them is handed to `written`.
 *     The same account for every this-many-th presented frame, the last
 *     `DUMPS_KEPT` of them kept: a picture wrong in one frame of a few is
 *     caught with its draws, where the last frame alone misses it. Its first
 *     draws are checked against what the GPU held, as `dumpDraws` checks them;
 *     the texture copies `dumpDraws` keeps are not made.
 * @property {number} [maxDraws]
 *     Record only this many draws of each frame and drop the rest. Negative --
 *     the default -- keeps all of them. A frame dump says which draws could
 *     have painted a region; cutting the frame short is what says which one
 *     did, because the region is either there or not at each cut.
 * @property {(block: number, measurement: number, count: number) => void} [storeCount]
 *     writes a count into its query's block in guest memory, as soon as the GPU has it
 * @property {(sent: Promise<void>) => void} [filled]  given the sending of a recording that
 *     held its fill
 * @property {import('../webgpu/internal/latency.js').FrameBound} [frames]  told of each frame a
 *     present records, and as it is on the queue
 * @property {() => void} [occlusionCounted]  told whenever an occlusion count has come back
 * @property {((api: string, detail: string, severity?: 'loss')=>void) | null} [divergence]
 *     Where "this call succeeded and did not do all of what it promises" goes;
 *     with 'loss', what did not happen at all (a draw dropped).
 * @property {boolean} [fog]
 *     Whether fog is applied at all; on by default. Off, every draw runs the
 *     shader it would run with D3DRS_FOGENABLE clear, which is how a picture
 *     washed towards the fog colour is told apart from one washed by something
 *     else -- two runs then differ by fog and nothing else.
 * @property {boolean} [rectangleBump]  A texbem's offset into a texture whose
 *     sides are not powers of two is in texels, as the driver of the card a
 *     profile shows took it (`GpuProfile.rectangleBump`).
 * @property {'legacy' | 'current'} [driverRules]  Which generation of
 *     drivers a behaviour Direct3D left to them follows where they changed
 *     it (decisions.md A43, A44, A45): 'legacy', the default, the
 *     shader-model-1 era's; 'current', what later drivers and Wine's
 *     conformance tests do.
 * @property {boolean} [nanProbe]  Every pixel a shader made NaN or infinite is
 *     drawn magenta: where a picture goes black on one GPU and not another.
 * @property {boolean} [mips]
 *     Whether a sample may come from a level below the top; on by default.
 *     Off, every texture is sampled at its top level whatever the program
 *     asked, so two runs differ by the mip chain and nothing else.
 * @property {string | null} [probeTexture]
 *     Copy the colour target out right after each dumped draw that samples the
 *     texture with this dump id, inside the frame, and put a few of its pixels
 *     on the draw's line. What a draw painted is otherwise only knowable from
 *     the finished frame, where every later draw has had its say.
 * @property {string | null} [skipTexture]
 *     Drop every draw that samples the texture with this dump id. A draw's
 *     position in a frame moves between runs and its bound texture does not,
 *     so this is what lets the same draw be removed from two runs and the
 *     frames compared -- which is the only way to see what one draw paints.
 * @property {boolean} [compressedTextures]
 * @property {boolean} [astcTextures]  the device samples ASTC and not BC: DXT is kept as blocks of
 *     it, but a texture with a texel of DXT1's fourth colour (`webgpu/internal/astc.js`)
 *     Whether a DXT surface uploads as BC blocks (true, when its base is also
 *     block-aligned) or decodes to `bgra8unorm` (false, the default). Never
 *     whether a DXT surface may be created -- that is the device's to say.
 * @property {boolean} [keepConstantBlocks]  Whether a draw whose uniform block holds the
 *     bits of the last draw's reads that one (the default) or every draw takes blocks of
 *     its own: the gate's second path.
 * @property {import('../internal/sharing.js').Sharing | null} [sharing]  What a Direct3D 9Ex
 *     root shares with the process's others.
 * @property {boolean} [keepSampled]  Whether a shader draw that samples what the last did takes
 *     its answers (`LastSampled`, the default) or works them out: the gate's second path.
 * @property {boolean} [keepStates]  Whether what a draw is prepared by is named again only as
 *     the device's versions of it move, as by default; off, for a gate, at every draw.
 * @property {import('../internal/texel-store.js').TexelCache | null} [texelCache]
 *     The root's names in the run's cache (`channelSpace`), where the texels of an
 *     upload that waits for its frame's replay are kept (`uploadTexels`); none only
 *     where the run's cache is none.
 * @property {(name: string) => import('../../cache/scratch.js').Scratch} [scratches]
 *     Memory the renderer keeps between calls, held in the run's cache: where a level
 *     going to the queue at once is decoded, widened or taken out tight. Required.
 * @property {(name: string, length: number, whole?: boolean, least?: number) =>
 *     import('../../cache/scratch.js').Held} [holds]
 *     Memory the renderer keeps for an object's life, held in the run's cache: its frames'
 *     uniform arenas (`createUniformArena`). Required.
 */

/** D3DUSAGE_DYNAMIC: a buffer the program keeps writing. */
const D3DUSAGE_DYNAMIC = 0x200;

/**
 * What the backend's buffers cost to bring to the GPU, the heaviest first:
 * each write is a trip to the GPU process and its bytes a copy there, and a
 * renderer in a graphics worker has nothing else that says how many of them
 * a frame takes.
 *
 * @param {any} own  the backend's diagnostics
 */
const uploadsOf = own=>({
    uniforms: own.uniforms,
    buffers: (own.buffers ?? []).filter((/** @type {any} */ one)=>one.writes > 0)
        .sort((/** @type {any} */ a, /** @type {any} */ b)=>b.written - a.written)
        .slice(0, 24)
        .map((/** @type {any} */ { id, label, size, writes, written, marked, renames, discards,
            locks })=>({ id, label, size, writes, written, marked, renames, discards, locks })),
});

/** A texture not drawn with yet, or none. */
const SAMPLED_PLAIN = Object.freeze({ ones: 0, compared: false, depthRead: false });
/** @param {number} format @returns {import('./sampling.js').SampledAs} */
const sampledAsFormat = format=>{
    const depthRead = FORMAT_INFO[format]?.driver === 'INTZ';
    return { ones: sampledOnes(format), depthRead,
        compared: FORMAT_INFO[format]?.depth === true && !depthRead };
};

/**
 * @param {RendererOptions} options
 * @returns {any}
 */
export function createRenderer(options){
    const { guest } = options;
    // The device's own view: what it still holds goes back when it goes (`dispose`).
    const backend = options.backend.scope?.() ?? options.backend;
    const keepStates = options.keepStates !== false;
    /** The device's marks where what is made of its state is kept. @param {RenderModel} model */
    const marksOf = model=>(keepStates ? model.marks : undefined);
    const verify = options.verifyDynamic === true
        ? createDynamicVerify(guest) : null;
    // The probe reads the program's memory after the draw did, as the run was lent it.
    const tookIn = verify ? undefined : options.tookIn;
    const { handed, readHanded, takers } = options;
    /** The program's memory as far as a call was handed it, zeros where it was not. @type {typeof NO_TEXELS} */
    const handedTexels = {
        contiguous: ()=>null,
        snapshot: (address, length, into, at = 0)=>
            /** @type {NonNullable<typeof readHanded>} */ (readHanded)(address, length, into, at),
        foldBytes(address, length, take, seed){
            for (let done = 0; done < length; done += PIECE.length)
            {
                const size = Math.min(PIECE.length, length - done);
                handedTexels.snapshot(address + done, size, PIECE);
                // cold: a level's first upload, of which the program has written a part.
                seed = take(seed, done, size === PIECE.length ? PIECE : PIECE.subarray(0, size));
            }
            return seed;
        },
    };
    /** The vertices the draw being verified reads, numbered as stream zero's. @type {{ first: number, count: number } | null} */
    let verifySpan = null;
    /**
     * Each buffer's write watch and the pages it said were written that are
     * not uploaded whole yet (`writtenSpans`): what a draw or an unlock
     * uploads, where the memory read can say what was written, instead of a
     * comparison of every byte against what the buffer holds. Every page is
     * written at the first look, and for a copy on the GPU made anew, since
     * what it holds is not known to match -- a dynamic buffer's, after a move,
     * only stale (`stale`), and its watch counts from then: every draw from it
     * uploads what it reaches of those, and an unlock only what was written. A
     * dynamic buffer moves between storages with one copy on the GPU, which
     * after a move holds the storage left; all of a 4.5 MB buffer counted
     * written at each move, and its unlock uploaded all of it every frame.
     *
     * @type {WeakMap<object, { page: number, offset: number, gpu: any,
     *     watch: { take: (address: number, length: number) => number[] },
     *     dirty: import('../webgpu/internal/changed.js').PageMarks,
     *     stale: import('../webgpu/internal/changed.js').PageMarks | null,
     *     parts: import('../webgpu/internal/changed.js').SentParts | undefined, storages: any[] }>}
     */
    const writtenPages = new WeakMap();
    /** @type {number[]} */
    const lockSpans = [];
    let firstChange = 0;
    let endChange = 0;

    /**
     * Compare each borrowed piece with the matching part of GPU staging.
     * An unlock reports one interval, from the first change to the last.
     *
     * @param {Uint8Array} data @param {number} at @param {Uint8Array} part
     */
    const stageChanges = (data, at, part)=>{
        const was = at === 0 ? data : data.subarray(at, at + part.length);
        const spans = changedSpans(part, was, part.length, lockSpans);
        if (spans.length)
        {
            const start = spans[0];
            const end = spans[spans.length - 1];
            if (endChange === 0)
            {
                firstChange = at + start;
            }
            endChange = at + end;
            const changed = start === 0 && end === part.length ? part : part.subarray(start, end);
            writeRange(data, at + start, changed);
        }
        return data;
    };

    /** Storages of one buffer whose watch is kept: past them a new one is made. */
    const STORAGES_WATCHED = 8;
    /** @param {any[]} storages @param {number} page @param {number} offset @param {any} gpu */
    const storageOf = (storages, page, offset, gpu)=>{
        for (let index = storages.length - 1; index >= 0; index--)
        {
            const one = storages[index];
            if (one.page === page && one.offset === offset && one.gpu === gpu)
            {
                return one;
            }
        }
        return undefined;
    };

    /** @param {any} buffer @param {any} gpu  the copy the bytes go into */
    const writtenOf = (buffer, gpu)=>{
        const base = buffer?.base;
        if (!options.watchWrites || typeof base !== 'number' || !(buffer.length > 0))
        {
            return null;
        }
        const known = writtenPages.get(buffer);
        // Its address by page and place there, small numbers both: an address kept in a field is
        // made on the heap anew each time it is read, once a draw.
        const page = Math.floor(base / 4096);
        const offset = base - page * 4096;
        if (known && known.page === page && known.offset === offset && known.gpu === gpu)
        {
            return known;
        }
        // A dynamic buffer moved: only the draws take what they reach of its new storage.
        const moved = known !== undefined && ((buffer.usage ?? 0) & D3DUSAGE_DYNAMIC) !== 0;
        // It goes round a few storages: the watch over one it was on before serves again.
        const before = moved ? storageOf(known.storages, page, offset, gpu) : undefined;
        const watch = before?.watch ?? options.watchWrites(base, buffer.length);
        if (!watch)
        {
            return null;
        }
        if (moved)
        {
            // Looked at from now: only the look, not the pages, is wanted.
            if (watch.changed)
            {
                watch.changed(base, buffer.length);
            }
            else
            {
                watch.take(base, buffer.length);
            }
        }
        if (before)
        {
            before.dirty.reset(false);
            if (before.stale !== null)
            {
                before.stale.reset(!watch.brought);
            }
            else if (!watch.brought)
            {
                before.stale = pageMarksOf(base, buffer.length, true);
            }
            before.parts?.clear();
            writtenPages.set(buffer, before);
            return before;
        }
        const tracked = { page, offset, gpu, watch,
            // For the calls that take it whole: set after none, the field keeps the number as
            // the object it is, and hands on that one.
            address: /** @type {number | null} */ (null),
            dirty: pageMarksOf(base, buffer.length, !moved),
            // A device told what its calls bring is brought these too (`replay.js` `sentTo`).
            // Made with the first move back onto it, where none is stale yet.
            stale: moved && !watch.brought ? pageMarksOf(base, buffer.length, true) : null,
            /** @type {import('../webgpu/internal/changed.js').SentParts | undefined} */
            parts: undefined,
            /** What was made of each storage of the buffer, the newest last. @type {any} */
            storages: moved ? known.storages : null };
        tracked.address = base;
        // A list of one, for a buffer most often never moved: pushed to, it has room for seventeen.
        tracked.storages ??= [tracked];
        if (moved)
        {
            tracked.storages.push(tracked);
        }
        if (tracked.storages.length > STORAGES_WATCHED)
        {
            tracked.storages.shift();
        }
        writtenPages.set(buffer, tracked);
        return tracked;
    };
    const createSampler = options.createSampler ?? null;
    const keepConstantBlocks = options.keepConstantBlocks !== false;
    const dumpDraws = options.dumpDraws === true;
    const nanProbe = options.nanProbe === true;
    const tableFogOverDepth = options.driverRules === 'current';
    // A pre-transformed vertex with a negative RHW is clipped behind the eye
    // in every draw, as Wine takes the RHW back as w; the drivers of the
    // fixed-function era drew it, and only the runtime's clipping of a
    // processed vertex buffer kept such a vertex off the screen (A45).
    const behindEyeAlways = options.driverRules === 'current';
    const rectangleBump = options.rectangleBump === true;
    const dumpEvery = Math.max(0, Math.floor(options.dumpEvery ?? 0));
    // Asked for on a running program: the next frames with draws are written
    // down as `dumpDraws` writes them, without the texture copies only a run
    // started with `dumpDraws` makes.
    const liveDump = options.liveDump ?? null;
    const fixedMaxDraws = options.maxDraws === undefined ? -1 : options.maxDraws;
    /** Draws kept a frame: what a running program was given, or the device's own. */
    const maxDrawsNow = ()=>((liveDump?.maxDraws ?? -1) >= 0
        ? /** @type {number} */ (liveDump?.maxDraws) : fixedMaxDraws);
    const divergence = options.divergence ?? null;
    /**
     * Where an upload that waits in its frame's order keeps its texels until
     * the frame is let go of (`releaseFrame`): the texels as they stood when
     * it was recorded, the only copy of them, since the guest may write the
     * level again before the replay. An upload that goes to the queue at once
     * reads guest memory, or bytes made for it, and keeps nothing.
     */
    const texelStore = createTexelStore({ cache: options.texelCache ?? null,
        divergence: (detail, severity)=>divergence?.('Direct3D', `an upload's ${detail}`,
            severity) });
    /**
     * Where a level that goes to the queue at once is made on its way (the
     * queue copies it before the upload returns, and the next level is made
     * in the same bytes): taken out tight from its rows, widened, decoded
     * from blocks. Kept between calls in the run's cache, so a texture a
     * program writes every frame costs no room a frame; an upload that waits
     * in its frame's order, or that a dump keeps, makes bytes of its own.
     */
    const { scratches: scratchOf, holds } = options;
    if (!scratchOf || !holds)
    {
        // A device's options say none where the device draws nothing; one
        // that draws is handed the run's.
        throw new TypeError('a renderer is handed its scratches and holds in the run\'s cache');
    }
    const rooms = { rows: scratchOf('d3d/rows'), widened: scratchOf('d3d/widened'),
        decoded: scratchOf('d3d/decoded') };
    const passing = Object.values(rooms);
    /** @param {typeof passing[number]} room */
    const roomShown = room=>room.shown();
    /** The upload whose texels are being read out of the store (`uploadKept`). @type {any} */
    let uploadPlayed = null;
    /** @param {Uint8Array} data */
    const sendPlayed = data=>sendTexels(uploadPlayed.surface, uploadPlayed, data,
        uploadPlayed.blocks, uploadPlayed.y, uploadPlayed.height, true);
    /** The key of the next upload kept in the store: each upload its own. */
    let keptUploads = 0;
    // One id or several, comma-separated: a picture painted by a family of
    // draws is only removed by removing the family.
    const fixedSkips = new Set((options.skipTexture ?? '').split(',').filter(Boolean));
    /** The textures whose draws are dropped: the device's own, or what a running program was given. */
    const skipTextures = ()=>(liveDump?.skipTexture
        ? namedSet(skipTexturesNamed, liveDump.skipTexture) : fixedSkips);
    /** The shaders whose draws are dropped, `vs12,ps40` as a dump names them: a running program's. */
    const skipShaders = ()=>namedSet(skipShadersNamed, liveDump?.skipShader ?? '');
    /**
     * The names a switch's list holds, made again only when the list does: the
     * switches are read at every draw, and a set made for each was 230 bytes
     * a shader draw allocated for a switch nobody had set.
     *
     * @param {{ from: string, names: Set<string> }} named @param {string} list
     */
    const namedSet = (named, list)=>{
        if (named.from !== list)
        {
            named.from = list;
            named.names = new Set(list.split(',').filter(Boolean));
        }
        return named.names;
    };
    const skipTexturesNamed = { from: '', names: new Set() };
    const skipShadersNamed = { from: '', names: new Set() };
    /** How many texture stages a fixed-function draw keeps (`app.debug.stageLimit`), -1 all. */
    const stageLimit = ()=>(typeof liveDump?.stageLimit === 'number' ? liveDump.stageLimit : -1);
    const probeTexture = options.probeTexture ?? null;
    const compressedTextures = options.compressedTextures === true
        || (options.astcTextures === true ? 'astc' : false);
    // A device made with `clip-distances` clips by the distances a vertex
    // stage gives it; every other draws a clipped primitive's fragments and
    // discards the ones a plane cuts away.
    const clipDistances = backend?.hasFeature?.('clip-distances') === true;
    // A 32-bit float surface keeps its 32 bits only where it can still be
    // filtered and blended, as half floats are everywhere.
    const float32 = backend?.hasFeature?.('float32-filterable') === true
        && backend?.hasFeature?.('float32-blendable') === true;
    /**
     * Nothing to add to a surface's description; said once a format, the first
     * time a wide one is kept as less than it is.
     *
     * @param {number} format
     * @returns {{}}
     */
    const narrowed = format=>{
        if (format === D3DFMT.A2R10G10B10)
        {
            divergence?.('Direct3D', 'a surface of A2R10G10B10 is kept at eight bits a colour'
                + ' channel: two of every ten are lost');
            return {};
        }
        const wide = FORMAT_INFO[format]?.wide;
        if (!wide || !divergence || (float32 && wide.stored === 'float'))
        {
            return {};
        }
        const name = Object.entries(D3DFMT).find(([, value])=>value === format)?.[0];
        const kept = HALF_FORMAT[keptChannels(wide)];
        if (wide.stored === 'float')
        {
            divergence('Direct3D', `a surface of ${name} is kept at half precision (${kept})`);
        }
        if (wide.stored === 'unorm16')
        {
            divergence('Direct3D', `a surface of ${name} is kept as half floats (${kept}): eleven`
                + ' significant bits rather than sixteen, and a draw\'s values outside 0..1 are'
                + ' kept until a read-back clamps them');
        }
        return {};
    };
    const fogApplied = options.fog !== false;
    const mipsApplied = options.mips !== false;
    const { LockFlags, BufferUsage, TextureUsage } = backend;
    // A dumping run reads vertex buffers back off the GPU to compare them
    // with what the program wrote, which needs them made as copy sources.
    const dumpCopySource = dumpDraws || dumpEvery > 0 || liveDump !== null
        ? BufferUsage.COPY_SRC : 0;

    /** @type {WeakMap<object, any>} d3d8 surface -> backend surface */
    const surfaces = new WeakMap();
    /**
     * Render targets that are not texture levels whose guest bytes are newer
     * than the GPU's -- written through a lock, or by a move in guest memory
     * that the caller makes after the call that marked them. Flushed at the
     * surface's next use on the GPU, as a texture level's dirty levels are.
     *
     * @type {WeakSet<object>}
     */
    const dirtyTargets = new WeakSet();
    /** @type {WeakMap<object, any>} d3d8 buffer -> { gpu, held } */
    const buffers = new WeakMap();
    /** What was made for each on the GPU and is not given back, for the report. @type {Set<any>} */
    const madeBuffers = new Set();
    /** @type {WeakMap<object, any>} d3d8 texture -> { gpu, dirty, ... } */
    const textures = new WeakMap();
    /**
     * What a bound texture is sampled as, by its format, which it keeps: asked for each sampler
     * of every shader draw, so told by its record whole.
     *
     * @param {any} texture @returns {import('./sampling.js').SampledAs}
     */
    const sampledAsOf = texture=>(texture ? textures.get(texture)?.sampledAs ?? SAMPLED_PLAIN
        : SAMPLED_PLAIN);
    /** The channels it samples as one that its GPU texture lacks. @param {any} texture */
    const onesOfTexture = texture=>sampledAsOf(texture).ones;
    /** @type {WeakMap<object, number>} a level's surface -> which level it is */
    const surfaceLevels = new WeakMap();
    /** @type {WeakMap<object, number>} a cube face's surface -> which face it is */
    const surfaceFaces = new WeakMap();
    /** @type {Map<string, any>} */
    const samplers = new Map();
    /**
     * The texels of each texture as they were last uploaded, when a run asked
     * for them. A rectangle in the picture is either something a draw put
     * there or something already in the texture it sampled, and no amount of
     * per-draw state separates those two -- only the image does.
     *
     * @type {Map<string, any>}
     */
    const uploaded = new Map();
    /**
     * Every live texture record in creation order.
     *
     * `textures` is weak, so it cannot be walked, and a diagnostic that wants
     * to show what a program made needs the list. A record leaves it when the
     * program releases its texture for the last time -- it holds the GPU
     * texture, and a program that streams its textures in and out would keep
     * every one it ever made.
     *
     * @type {Set<any>}
     */
    const roster = new Set();
    /**
     * Records whose texture nobody keeps, waiting for a present that finds them
     * bound on no stage.
     *
     * @type {Set<any>}
     */
    const released = new Set();
    /**
     * Vertex and index buffers the program released for the last time, each
     * with its record, waiting for a present that finds them bound to no
     * stream and not as the indices.
     *
     * @type {Map<any, { gpu: any }>}
     */
    const releasedBuffers = new Map();
    /** What the streams and the indices bind, while `dropBuffers` looks. @type {any[]} */
    const streamsBound = [];
    let nextTextureId = 0;
    /**
     * Textures that make their own levels and whose top level changed since
     * they last made them: the levels are made again before the next draw
     * that samples one.
     *
     * @type {Set<any>}
     */
    const staleMips = new Set();
    /** @param {any} record */
    const markMips = record=>{
        if (record.autogen)
        {
            staleMips.add(record);
        }
    };
    /** @type {Map<string, Promise<any>>} a level-making pipeline per GPU format */
    const mipPipelines = new Map();

    /**
     * The occlusion count a BEGIN opened and replay has reached without its
     * END: it goes on counting across passes and frames until then. Replays
     * run one after another, so one is enough.
     *
     * @type {any}
     */
    let countingQuery = null;
    /**
     * The frame being replayed's occlusion queries: whose count each slot of
     * its set goes to, and the counts it holds a part of. Null in a frame
     * that counts nothing.
     *
     * @type {ReturnType<typeof countedFrame> | null}
     */
    let frameOcclusion = null;
    /** Which count each slot of a frame goes to and the pixels its draw could reach, `used` of
     *  them; and the counts it holds a part of, once each, `touching` of them. */
    const countedFrame = ()=>({ slots: /** @type {any[]} */ ([]),
        areas: /** @type {number[]} */ ([]), used: 0, touched: /** @type {any[]} */ ([]),
        touching: 0 });
    /** Those whose counts are back, for the frames to come. @type {ReturnType<typeof countedFrame>[]} */
    const countedFrames = [];
    /** @param {ReturnType<typeof countedFrame>} frame  its counts told, or none in it */
    const doneCounting = frame=>{
        for (let slot = 0; slot < frame.used; slot++)
        {
            frame.slots[slot] = null;
        }
        for (let index = 0; index < frame.touching; index++)
        {
            frame.touched[index].countedIn = null;
            frame.touched[index] = null;
        }
        frame.used = frame.touching = 0;
        countedFrames.push(frame);
    };
    /**
     * The pixels a draw can touch where replay stands: its target's, narrowed by the
     * viewport and then the scissor (which is recorded cut to the viewport).
     */
    let drawArea = 0;
    let assumedCountReported = false;
    /**
     * The samples a draw passed, as the program is told them (see occlusion.js).
     *
     * @param {number} answered @param {number} area
     */
    const countedSamples = (answered, area)=>{
        const samples = passedSamples(answered, area);
        if (samples !== answered && divergence && !assumedCountReported)
        {
            assumedCountReported = true;
            divergence('Direct3D', 'an occlusion query counts every pixel its draws could'
                + ' cover: the GPU said only that some sample passed, not how many');
        }
        return samples;
    };
    /** @param {any} count  An occlusion count every counter of which is back. */
    const settleOcclusion = count=>{
        count.value = count.total;
        // Into the guest first: a program polling the count in its own code
        // sees it there without the answer crossing back to its thread.
        if (count.block !== NO_BLOCK)
        {
            options.storeCount?.(count.block, count.measurement, count.total);
        }
        count.resolve?.(count.total);
        count.current || spareCounts.push(count);
        options.occlusionCounted?.();
        if (count.endedAt !== null && count.replayedAt !== null)
        {
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
            {
                const origin = typeof performance === 'undefined' ? 0 : performance.timeOrigin;
                const at = timing.occlusions % OCCLUSIONS_TRACED * 3;
                occlusionTimes[at] = origin + count.endedAt;
                occlusionTimes[at + 1] = origin + count.replayedAt;
                occlusionTimes[at + 2] = origin + clock();
            }
            const toReplay = count.replayedAt - count.endedAt;
            const gpu = clock() - count.replayedAt;
            timing.occlusions++;
            timing.occlusionToReplayMs += toReplay;
            timing.worstOcclusionToReplayMs = Math.max(timing.worstOcclusionToReplayMs, toReplay);
            timing.occlusionGpuMs += gpu;
            timing.worstOcclusionGpuMs = Math.max(timing.worstOcclusionGpuMs, gpu);
        }
    };
    /** Counts told and asked for by no query any more, to be written over. @type {any[]} */
    const spareCounts = [];
    /** @returns {any} a count a BEGIN, or an END with no BEGIN, starts */
    const occlusionCount = ()=>{
        const count = spareCounts.pop() ?? {
            /** Its two commands, in whatever frames they are recorded. */
            begin: { kind: 'occlusion', count: /** @type {any} */ (null), begin: true },
            end: { kind: 'occlusion', count: /** @type {any} */ (null), begin: false },
        };
        count.begin.count = count.end.count = count;
        count.total = count.outstanding = 0;
        count.ended = false;
        count.value = count.recording = count.endedAt = count.replayedAt = null;
        count.countedIn = count.settled = count.resolve = null;
        count.block = NO_BLOCK;
        count.measurement = 0;
        // The one its query answers with: not to be written over, told or not.
        count.current = true;
        return count;
    };
    /** When a count is there, for a program that waits for it: made for one that asks.
     * @param {any} count */
    const whenSettled = count=>{
        count.settled ??= new Promise(resolve=>{
            count.resolve = resolve;
        });
        return count.settled;
    };
    /** @type {Map<string, any>} one blank texture per dimension a binding may want */
    const placeholders = new Map();

    /** @type {any} the frame being recorded, or null between frames */
    let recording = null;
    /** @type {Promise<void>} */
    let chain = Promise.resolve();
    /** @type {any} The GPU surface the last present handed over: the front buffer. */
    let front = null;
    /** The commands of the frame most recently replayed, until its arena is taken again. */
    let lastFrame = new FrameCommands();
    /** @type {string[]} one line per draw of the frame being recorded */
    let dump = [];
    /** Shaders whose bytecode a dump has already written. @type {Set<string>} */
    const dumpedShaders = new Set();
    /** Each dumped draw's shaders once, as `vs12 <hex tokens>`. @type {string[]} */
    const shaderBytecode = [];
    /**
     * What of the frame being recorded went to the GPU early: a read-back of a
     * target mid-frame submits what came before it, and its lines with it.
     *
     * @type {string[][]}
     */
    let submittedDump = [];
    /**
     * The same, for the frame most recently presented: its parts, joined when
     * asked for, because each part's GPU-side check is appended when it is
     * replayed, after the present.
     *
     * @type {string[][]}
     */
    let lastDump = [];
    /** @type {{ frame: number, parts: string[][] }[]} the frames `dumpEvery` kept */
    const dumps = [];
    /**
     * A frame's lines whole: its parts in order, each sent to the GPU early
     * marked where it ends, since its draws are numbered from zero again.
     *
     * @param {string[][]} parts
     */
    const joinDump = parts=>parts.flatMap((part, at)=>(at < parts.length - 1
        ? [...part, `-- submitted (${part.length} draws)`] : part));
    /** Whether the draws of the frame being recorded are written down. */
    const dumping = ()=>dumpDraws || (dumpEvery > 0 && counters.frames % dumpEvery === 0)
        || (liveDump !== null && liveDump.dumpFrames > 0);
    /** Draws kept in the frame being recorded, against `maxDraws`. */
    let kept = 0;
    /** Frames whose commands have reached the queue: those numbered below this. */
    let submittedFrames = 0;

    /**
     * Where the replaying side's time goes: how long a recorded frame took to
     * be made into GPU work and put on the queue, and how long a read-back took
     * from being asked to having its bytes -- the wait a program reading its
     * targets back sees, of which the GPU's own part is only some.
     */
    /*
     * An occlusion count's wait is two waits: from its END being recorded to
     * the replay reaching it (the frame has to be submitted, by a present or a
     * flush, and every frame before it played), and from there to the GPU's
     * count coming back. Which is the longer says what an earlier answer needs.
     */
    const timing = { replays: 0, replayMs: 0, worstReplayMs: 0, readBacks: 0, readBackMs: 0,
        worstReadBackMs: 0, worstGpuMs: 0, occlusions: 0,
        occlusionToReplayMs: 0, worstOcclusionToReplayMs: 0, occlusionGpuMs: 0,
        worstOcclusionGpuMs: 0 };
    const clock = ()=>(typeof performance === 'undefined' ? Date.now() : performance.now());
    /**
     * The last occlusion counts settled, each as when its END was recorded,
     * replayed and its count came back, on the clock every thread shares: three numbers a
     * count, in a ring by `timing.occlusions`.
     */
    const occlusionTimes = new Float64Array(OCCLUSIONS_TRACED * 3);
    /** The oldest first. */
    const occlusionTrace = ()=>{
        const traced = [];
        for (let count = Math.max(0, timing.occlusions - OCCLUSIONS_TRACED);
            count < timing.occlusions; count++)
        {
            const at = count % OCCLUSIONS_TRACED * 3;
            traced.push([occlusionTimes[at], occlusionTimes[at + 1], occlusionTimes[at + 2]]);
        }
        return traced;
    };

    /** The counts a present reads directly. @type {import('../figures.js').FrameFigures} */
    const figures = { draws: 0, gpuFrames: 0, gpuMs: 0, last: null };
    const pipelineWaits = createPipelineWaits();
    const counters = {
        // The frames sent in their middle, their recording full (`sendFilled`).
        filled: 0,
        frames: 0,
        clears: 0,
        /**
         * The shapes of the draws a run made: which entry point, and how the
         * buffer ones reached their vertices -- a stream offset that is not
         * whole vertices, a base vertex, a minimum index. What a program draws
         * one way under one setting and another way under another is told
         * apart here.
         */
        shapes: { primitive: 0, indexed: 0, up: 0, indexedUp: 0, offset: 0, offsetPartial: 0,
            baseVertex: 0, maxBaseVertex: 0, minIndex: 0, furtherStreams: 0,
            /** @type {Record<string, number>} stream zero's stride, by count */
            strides: /** @type {Record<string, number>} */ ({}),
            /**
             * Counted by each buffer (`lockedBuffers`) and written here as
             * the diagnostics are read.
             * @type {Record<string, number>}
             */
            lockedDraws: /** @type {Record<string, number>} */ ({}),
            /** Draws from a buffer that is locked as they are made, by its size. @type {Record<string, number>} */
            drawsWhileLocked: /** @type {Record<string, number>} */ ({}),
            /** Unlocks, by buffer size. @type {Record<string, number>} */
            unlocks: /** @type {Record<string, number>} */ ({}),
            /**
             * Draws from an unlocked buffer whose guest memory differs from
             * what its last unlock sent, by its size.
             * @type {Record<string, number>}
             */
            staleDraws: /** @type {Record<string, number>} */ ({}) },
        skipped: {
            vertexShader: 0,
            pixelShader: 0,
            stride: 0,
            indexFormat: 0,
            texture: 0,
            /** A draw through shaders this renderer could not build a pipeline for. */
            program: 0,
            /**
             * A fixed-function draw whose vertex format names no position: a
             * declaration the fixed-function path cannot read as a format.
             */
            layout: 0,
            /**
             * A draw whose further stream is bound at an offset its vertex
             * buffer cannot start at.
             */
            stream: 0,
            /**
             * An instanced draw with a stream stepping once every several
             * instances, which a WebGPU vertex buffer cannot.
             */
            instancing: 0,
        },
        /** Draws that ran through a program rather than the fixed-function pipeline. */
        programmable: 0,
        /** Times a texture that makes its own levels made them again. */
        mipsGenerated: 0,
        /**
         * How often a draw's preparation was built and how often the previous
         * draw's was reused.
         *
         * The reused share is what says whether the state a program sets between
         * its draws is being tracked as coarsely as it changes: a run where it
         * is near zero while the program sets no state between draws is a
         * counter somewhere raised by something that did not change.
         */
        prepared: { built: 0, reused: 0 },
        /** Shader draws that sampled as the draw before: by its sampling, and what it bound. */
        sampled: { samplings: 0, lists: 0 },
        /**
         * Draws through shaders whose whole preparation stood but for the constants, those it was
         * made for, and of these: where only a texture had been written, and where the pieces
         * were the last draw's after all, a state set and set back.
         */
        whole: { kept: 0, made: 0, contents: 0, back: 0 },
        /**
         * Preparations let go of: no frame drew with them for a while, or there
         * were too many. Near `prepared.built`, a program draws with new states all
         * the time, or with more than are kept (`STATES_AT_MOST`).
         */
        preparedDropped: 0,
        /**
         * How many times a draw's state was laid out and named. Once per change
         * of state a draw reads, when the device versions its state; one per
         * draw is a version moved by a set that changed nothing.
         */
        statesNamed: 0,
        streamsNamed: 0,
        /**
         * Draws that ran fewer stages than the program had set up.
         *
         * A cascade cut short draws untextured geometry and reports success,
         * which reads as a texture that vanished while everything around it
         * stayed right. Nothing else in a frame distinguishes that from a draw
         * the program meant to be flat, so it is counted rather than inferred.
         */
        cascade: {
            /** Ended at a stage that reads TEXTURE with nothing bound there. */
            noTexture: 0,
            /** Ended at a stage whose coordinate set the vertex does not carry. */
            noCoordSet: 0,
            /** @type {string[]} The distinct stage states that ended one. */
            truncations: [],
        },
        /** @type {string[]} */
        failures: [],
        /**
         * What lighting a run actually asked for.
         *
         * A picture that is uniformly too dark or too flat cannot be diagnosed
         * from the frame: the question is always whether the program enabled
         * lighting at all, how many lights it had on, what ambient it set, and
         * how many draws carried a normal to be lit by. Reading that off a
         * counter is the difference between finding it and guessing at it.
         */
        lighting: {
            lit: 0,
            unlit: 0,
            /** Lit was refused because the vertex format carried no normal. */
            noNormal: 0,
            /** Lit was refused because the vertices were already transformed. */
            preTransformed: 0,
            /** The largest number of lights any one draw had enabled. */
            mostLights: 0,
            /** Every distinct D3DRS_AMBIENT a draw was made under, in hex. */
            /** @type {Set<string>} */
            ambients: new Set(),
            /** Every distinct light type enabled, by its D3DLIGHT_TYPE. */
            /** @type {Set<number>} */
            types: new Set(),
            /**
             * The numbers themselves, deduplicated.
             *
             * Knowing that five point lights were on says nothing about why a
             * scene is dark: a range of zero, an attenuation that divides the
             * light away, or a black diffuse all count the same and look the
             * same. A handful of the actual structures is what separates them,
             * and a program sets few enough distinct ones for this to be cheap.
             *
             * @type {Set<string>}
             */
            lightValues: new Set(),
            /** @type {Set<string>} */
            materials: new Set(),
            /** Where each draw's world matrix puts it, against the light positions. */
            /** @type {Set<string>} */
            worlds: new Set(),
            /**
             * Fog, split by whether the draw had a distance to fade by.
             *
             * A pre-transformed draw has none, and Direct3D takes its factor
             * from the specular alpha the program supplied instead. A program
             * that leaves fog on while drawing a two-dimensional overlay, and
             * whose specular alpha means something else entirely, gets that
             * overlay painted in fog -- which looks like a rectangle of haze
             * where no haze belongs, and looks like nothing else.
             */
            fog: {
                transformed: 0,
                preTransformed: 0,
                modes: /** @type {Set<number>} */ (new Set()),
                /** @type {Set<string>} */
                settings: new Set(),
                /** @type {Set<string>} */
                depths: new Set(),
                /** @type {Set<string>} */
                screenSpace: new Set(),
            },
        },
    };

    /** Enough of a set of values to tell them apart, and no more. */
    const SAMPLE_LIMIT = 12;

    /** @param {number} value */
    const round = value=>Math.round(value * 1000) / 1000;

    /** @param {any} colour */
    const colourText = colour=>colour
        ? `${round(colour.r)},${round(colour.g)},${round(colour.b)},${round(colour.a)}`
        : '-';

    /**
     * FNV-1a over a block's bytes, as eight hex digits.
     *
     * @param {Float32Array | Uint8Array} block
     */
    const hashOf = block=>{
        const bytes = new Uint8Array(block.buffer, block.byteOffset, block.byteLength);
        return fnv1a(bytes).toString(16).padStart(8, '0');
    };

    /**
     * What is bound to a stage, by format and size.
     *
     * The format is the half of a sprite that decides whether it has a shape
     * at all: a texture whose alpha channel is dropped in the decode draws as
     * the rectangle it is stored in rather than as the thing it depicts, and
     * every other piece of state around it looks correct while it does.
     *
     * @param {any} texture
     */
    const describeTexture = texture=>{
        if (!texture)
        {
            return 'none';
        }
        const entry = textures.get(texture);
        return entry
            ? `${entry.id}:${entry.format}@${entry.width}x${entry.height}`
                // The levels the GPU's copy holds: a chain cut to one is
                // sampled at full size however small it is drawn.
                + `L${entry.gpuLevels ?? entry.levels ?? 1}`
                + `^${entry.uploads || 0}${entry.census ?? ''}`
            : 'untracked';
    };

    /**
     * What a texture's texels actually are, once expanded.
     *
     * A sprite drawn additively is transparent where it is black and a sprite
     * drawn through alpha is transparent where its alpha is low; either way the
     * rectangle it is stored in is only invisible because most of it is one of
     * those. So "how much of this texture is neither" is the difference
     * between a decode that produced a picture and one that produced a slab,
     * and no other piece of state around the draw distinguishes them.
     *
     * @param {Uint8Array} texels  b, g, r, a
     * @returns {string}
     */
    const censusOf = texels=>{
        let opaque = 0;
        let bright = 0;
        for (let at = 0; at < texels.length; at += 4)
        {
            if (texels[at + 3] >= 4)
            {
                opaque++;
            }
            if (Math.max(texels[at], texels[at + 1], texels[at + 2]) >= 8)
            {
                bright++;
            }
        }
        const texelCount = texels.length / 4;
        return `{a>0=${Math.round(opaque / texelCount * 100)}%`
            + ` rgb>0=${Math.round(bright / texelCount * 100)}%`
            + ` [0]=${texels[2]},${texels[1]},${texels[0]},${texels[3]}}`;
    };

    /** @param {Set<string>} into @param {() => string} text  Built only when there is room. */
    const sample = (into, text)=>{
        if (into.size < SAMPLE_LIMIT)
        {
            into.add(text());
        }
    };
    /**
     * How many fogged draws have been examined for the samples below. A set
     * whose values never vary never fills, and examining every draw for it
     * would build a matrix and three strings per draw for the whole run.
     */
    let fogExamined = 0;
    const FOG_EXAMINED_LIMIT = 256;

    /**
     * The fog a draw runs under, as one short string: mode, colour, range
     * and density. Short because it is built per fogged draw, and a frame has
     * a hundred of those.
     *
     * @param {RenderModel} model
     */
    const fogSettingOf = model=>{
        const rs = (/** @type {number} */ state)=>model.renderStates.get(state) ?? 0;
        return `${rs(D3DRS.FOGTABLEMODE) || rs(D3DRS.FOGVERTEXMODE)}`
            + `/${(rs(D3DRS.FOGCOLOR) >>> 0).toString(16).padStart(8, '0')}`
            + `/${round(bitsFloat(rs(D3DRS.FOGSTART)))}`
            + `..${round(bitsFloat(rs(D3DRS.FOGEND)))}`
            + `/${round(bitsFloat(rs(D3DRS.FOGDENSITY)))}`;
    };

    /**
     * The fog settings met, each with its text: a program has a few, and one was written out
     * again at every fogged preparation.
     *
     * @type {{ mode: number, color: number, start: number, end: number, density: number,
     *     source: string, text: string }[]}
     */
    const fogTexts = [];
    /** @param {RenderModel} model @param {string} source  `shaderFogOf`'s, or none */
    const fogTextOf = (model, source)=>{
        const states = model.renderStates;
        const mode = states.get(D3DRS.FOGTABLEMODE) || states.get(D3DRS.FOGVERTEXMODE) || 0;
        const color = states.get(D3DRS.FOGCOLOR) ?? 0;
        const start = states.get(D3DRS.FOGSTART) ?? 0;
        const end = states.get(D3DRS.FOGEND) ?? 0;
        const density = states.get(D3DRS.FOGDENSITY) ?? 0;
        for (let at = 0; at < fogTexts.length; at++)
        {
            const known = fogTexts[at];
            if (known.color === color && known.start === start && known.end === end
                && known.density === density && known.mode === mode && known.source === source)
            {
                return known.text;
            }
        }
        const text = fogSettingOf(model) + source;
        // A fog that moves every frame meets no end of them.
        if (fogTexts.length >= 32)
        {
            fogTexts.length = 0;
        }
        fogTexts.push({ mode, color, start, end, density, source, text });
        return text;
    };

    /**
     * Where a shader draw's fog comes from, for the frame's account: table fog
     * (`/vst`, over the depth), or vertex fog and whether the vertex shader
     * writes oFog (`/vsv+`, `/vsv-`; one that writes none is fogged whole).
     *
     * @param {RenderModel} model
     */
    const shaderFogOf = model=>{
        if (fogOf(model).source === FOG_SOURCE.TABLE)
        {
            return '/vst';
        }
        const vertex = model.stageProcessing.program?.vertex;
        return vertex ? `/vsv${vertex.writesFog ? '+' : '-'}` : '/ps';
    };

    /**
     * @param {RenderModel} model
     * @param {PreparedDraw} prepared
     */
    const countLighting = (model, prepared)=>{
        const layout = prepared.layout;
        const fogMode = (model.renderStates.get(D3DRS.FOGENABLE) ?? 0) !== 0
            ? ((model.renderStates.get(D3DRS.FOGTABLEMODE) ?? 0)
                || (model.renderStates.get(D3DRS.FOGVERTEXMODE) ?? 0))
            : 0;
        if (fogMode !== 0)
        {
            // Read every fogged draw, kept as one short string per frame. The
            // sampled sets below stop at the first few hundred draws of a run,
            // so they describe how a program started and cannot show a setting
            // it changed to later. A scene that washes towards the fog colour
            // and stays there is precisely that, and this is what can see it.
            // A shader draw is marked: its vertex fog is the shader's own, and
            // its table fog is taken over the depth its projection says.
            // Built once a preparation, which starts with none.
            if (!prepared.fogSetting)
            {
                prepared.fogSetting = fogTextOf(model, layout ? '' : shaderFogOf(model));
            }
            // And how many draws ran under each setting: a program fogs its
            // sky, its ground and its interface differently, and a frame that
            // goes wrong is one where a draw ran under another draw's fog --
            // which only a count per setting can show.
            frameStats.foggedBy(prepared.fogSetting);
        }
        if (!layout)
        {
            // A draw through shaders: what its vertex stage lights and how is
            // in the shader, not in the state the rest counts.
            return;
        }
        const lighting = prepared.lighting;
        const tally = counters.lighting;
        if (fogMode !== 0)
        {
            tally.fog.modes.add(fogMode);
            tally.fog[layout.preTransformed ? 'preTransformed' : 'transformed']++;
        }
        // The samples below are text, built per draw, and a frame has hundreds
        // of draws: they are built for the first few hundred fogged draws only.
        if (fogMode !== 0 && fogExamined < FOG_EXAMINED_LIMIT)
        {
            fogExamined++;
            // The numbers, because a fog whose range is the default 0..1 while
            // the world is thousands of units across fogs everything equally
            // and completely -- which is a wall of fog colour, not fog.
            // How fogged this draw comes out, which is the thing a rectangle of
            // haze is evidence of. The eye distance of the model's origin is
            // the last element of its world-view-projection -- w of the point
            // (0,0,0) -- and it stands in for the whole draw closely enough to
            // separate "fogged like its neighbours" from "fogged to a solid
            // block of fog colour", which is the only distinction wanted here.
            sampleFog(model, lighting, tally);
        }
        if (!lighting)
        {
            tally.unlit++;
            if ((model.renderStates.get(D3DRS.LIGHTING) ?? 0) !== 0)
            {
                // Lighting was on and the vertices are past it: the program
                // believes it is lighting this draw.
                tally.preTransformed++;
            }
            return;
        }
        tally.lit++;
        // Lit with a zero normal, which only its ambient and emissive light.
        if (!hasNormal(layout))
        {
            tally.noNormal++;
        }
        tally.mostLights = Math.max(tally.mostLights, lighting.lights.length);
        for (let index = 0; index < lighting.lights.length; index++)
        {
            tally.types.add(lighting.lights[index]);
        }
        // Each sample below is text, and a set whose values repeat never
        // fills: what was sampled last is remembered, so a draw under the
        // same ambient, lights, world or material as the one before builds
        // nothing. Each of them is replaced when it changes, or counted by the
        // device that writes over it.
        const ambient = (model.renderStates.get(D3DRS.AMBIENT) ?? 0) >>> 0;
        if (tally.ambients.size < SAMPLE_LIMIT && ambient !== lastSampled.ambient)
        {
            lastSampled.ambient = ambient;
            tally.ambients.add(ambient.toString(16).padStart(8, '0'));
        }
        const lights = enabledLights(model);
        if ((lights !== lastSampled.lights || model.lightsVersion !== lastSampled.lightsVersion)
            && tally.lightValues.size < SAMPLE_LIMIT)
        {
            lastSampled.lights = lights;
            lastSampled.lightsVersion = model.lightsVersion;
            for (let index = 0; index < lights.length; index++)
            {
                const light = lights[index];
                if (!lightMoved(index, light))
                {
                    continue;
                }
                sampleLight(tally, light);
            }
        }
        // A light lives in world space and a vertex reaches it through the
        // world matrix. A program that leaves the world matrix at identity and
        // puts the model transform in the view matrix -- which is common, and
        // legal -- has its geometry nowhere near its lights, and every
        // attenuated light then falls off to nothing. Comparing the two
        // translations is what tells that apart from a light that is simply
        // dim, and nothing else in a frame does.
        const world = transformOf(model, D3DTS.WORLD);
        if (tally.worlds.size < SAMPLE_LIMIT && sampledWorldMoved(world))
        {
            sampleWorld(tally, world);
        }
        const material = model.material;
        if ((material !== lastSampled.material
            || model.materialVersion !== lastSampled.materialVersion)
            && tally.materials.size < SAMPLE_LIMIT)
        {
            lastSampled.material = material;
            lastSampled.materialVersion = model.materialVersion;
            sampleMaterial(tally, material);
        }
    };

    // The samples' text is built in functions of their own: a closure in
    // `countLighting` would make what it captures at every draw.
    /**
     * @param {RenderModel} model @param {any} lighting
     * @param {typeof counters.lighting} tally
     */
    const sampleFog = (model, lighting, tally)=>{
        const toScreen = multiplyMatrices(
            multiplyMatrices(transformOf(model, D3DTS.WORLD), transformOf(model, D3DTS.VIEW)),
            transformOf(model, D3DTS.PROJECTION));
        const start = bitsFloat(model.renderStates.get(D3DRS.FOGSTART) ?? 0);
        const end = bitsFloat(model.renderStates.get(D3DRS.FOGEND) ?? 0);
        const depth = toScreen[15];
        const amount = end > start
            ? Math.max(0, Math.min(1, (end - depth) / (end - start)))
            : 1;
        sample(tally.fog.depths, ()=>`depth=${round(depth)} amount=${round(amount)}`);
        // A draw whose model origin sits on the camera is a screen-space
        // quad written as ordinary geometry rather than as XYZRHW. It is
        // rectangular by construction, so when one of these is wrong it is
        // wrong in the shape of a rectangle -- and what makes it wrong is
        // never the transform but what it is filled and blended with.
        if (depth <= 1)
        {
            const stage = model.stageStates(0);
            const get = (/** @type {number} */ state)=>stage?.get(state) ?? 0;
            sample(tally.fog.screenSpace, ()=>
                `blend=${(model.renderStates.get(D3DRS.ALPHABLENDENABLE) ?? 0) !== 0}`
                + `/${model.renderStates.get(D3DRS.SRCBLEND) ?? 0}`
                + `,${model.renderStates.get(D3DRS.DESTBLEND) ?? 0}`
                + ` alphaTest=${(model.renderStates.get(D3DRS.ALPHATESTENABLE) ?? 0) !== 0}`
                + ` colorOp=${get(D3DTSS.COLOROP)}`
                + `(${get(D3DTSS.COLORARG1)},${get(D3DTSS.COLORARG2)})`
                + ` alphaOp=${get(D3DTSS.ALPHAOP)}`
                + `(${get(D3DTSS.ALPHAARG1)},${get(D3DTSS.ALPHAARG2)})`
                + ` texture=${describeTexture(model.textures.get(0) ?? null)}`
                // Where this draw's transparency is supposed to come from.
                // A sprite fades by its alpha, and that alpha has three
                // possible sources -- the texture, the vertex, the material
                // -- of which lighting decides which two are even consulted.
                + ` lit=${lighting !== null}`
                + ` alphaFunc=${model.renderStates.get(D3DRS.ALPHAFUNC) ?? 0}`
                + `/${model.renderStates.get(D3DRS.ALPHAREF) ?? 0}`
                + ` materialAlpha=${round(model.material?.Diffuse?.a ?? -1)}`
                + ` diffuseSource=${model.renderStates.get(D3DRS.DIFFUSEMATERIALSOURCE) ?? 0}`
                + ` colorVertex=${(model.renderStates.get(D3DRS.COLORVERTEX) ?? 0) !== 0}`);
        }
        sample(tally.fog.settings, ()=>
            `colour=${((model.renderStates.get(D3DRS.FOGCOLOR) ?? 0) >>> 0)
                .toString(16).padStart(8, '0')}`
            + ` start=${round(bitsFloat(model.renderStates.get(D3DRS.FOGSTART) ?? 0))}`
            + ` end=${round(bitsFloat(model.renderStates.get(D3DRS.FOGEND) ?? 0))}`
            + ` density=${round(bitsFloat(model.renderStates.get(D3DRS.FOGDENSITY) ?? 0))}`);
    };
    /** @param {typeof counters.lighting} tally @param {any} light */
    const sampleLight = (tally, light)=>sample(tally.lightValues, ()=>`type=${light.Type}`
        + ` range=${round(light.Range)}`
        + ` atten=${round(light.Attenuation0)}/${round(light.Attenuation1)}`
        + `/${round(light.Attenuation2)}`
        + ` at=${round(light.Position.x)},${round(light.Position.y)}`
        + `,${round(light.Position.z)}`
        + ` diffuse=${colourText(light.Diffuse)} ambient=${colourText(light.Ambient)}`);
    /** @param {typeof counters.lighting} tally @param {ArrayLike<number>} world */
    const sampleWorld = (tally, world)=>sample(tally.worlds, ()=>`origin=${round(world[12])}`
        + `,${round(world[13])},${round(world[14])}`
        + ` scale=${round(Math.hypot(world[0], world[1], world[2]))}`);
    /** @param {typeof counters.lighting} tally @param {any} material */
    const sampleMaterial = (tally, material)=>sample(tally.materials, ()=>
        `diffuse=${colourText(material?.Diffuse)}`
        + ` ambient=${colourText(material?.Ambient)}`
        + ` emissive=${colourText(material?.Emissive)}`);
    /** @param {{ attributes: readonly { name: string }[] }} layout */
    const hasNormal = layout=>{
        for (let index = 0; index < layout.attributes.length; index++)
        {
            if (layout.attributes[index].name === 'normal')
            {
                return true;
            }
        }
        return false;
    };

    /**
     * Whether the light at a place in the enabled list holds other values
     * than the one sampled there last, of those its sample reads: a program
     * that sets the same light again before every draw makes a new object
     * each time, with nothing new to say.
     *
     * @param {number} slot @param {Light} light
     */
    const lightMoved = (slot, light)=>{
        const need = (slot + 1) * LIGHT_SAMPLE_FLOATS;
        if (need > sampledLightValues.length)
        {
            const grown = new Float64Array(need * 2).fill(NaN);
            grown.set(sampledLightValues);
            sampledLightValues = grown;
        }
        const values = sampledLightValues;
        const at = slot * LIGHT_SAMPLE_FLOATS;
        let moved = 0;
        moved |= keepValue(values, at, light.Type);
        moved |= keepValue(values, at + 1, light.Range);
        moved |= keepValue(values, at + 2, light.Attenuation0);
        moved |= keepValue(values, at + 3, light.Attenuation1);
        moved |= keepValue(values, at + 4, light.Attenuation2);
        moved |= keepValue(values, at + 5, light.Position.x);
        moved |= keepValue(values, at + 6, light.Position.y);
        moved |= keepValue(values, at + 7, light.Position.z);
        moved |= keepColour(values, at + 8, light.Diffuse);
        moved |= keepColour(values, at + 13, light.Ambient);
        return moved !== 0;
    };
    const LIGHT_SAMPLE_FLOATS = 18;
    let sampledLightValues = new Float64Array(8 * LIGHT_SAMPLE_FLOATS).fill(NaN);

    /**
     * Whether the world matrix differs from the one sampled last in what its
     * sample reads: the translation and the length of the first row. The
     * device writes a new world into the matrix it holds, so the object says
     * nothing.
     *
     * @param {ArrayLike<number>} world
     */
    const sampledWorldMoved = world=>(keepValue(sampledWorld, 0, world[0])
        | keepValue(sampledWorld, 1, world[1]) | keepValue(sampledWorld, 2, world[2])
        | keepValue(sampledWorld, 3, world[12]) | keepValue(sampledWorld, 4, world[13])
        | keepValue(sampledWorld, 5, world[14])) !== 0;
    const sampledWorld = new Float64Array(6).fill(NaN);

    /** What `countLighting` sampled last, of each thing it samples. */
    const lastSampled = {
        ambient: -1,
        /** @type {unknown} */
        lights: null,
        lightsVersion: /** @type {number | undefined} */ (undefined),
        /** @type {unknown} */
        material: null,
        materialVersion: /** @type {number | undefined} */ (undefined),
    };

    /**
     * One draw as a line: where it landed and what it ran under.
     *
     * A counter says a frame had sixteen hundred draws and a picture says one
     * patch of it is wrong; neither says which draw painted that patch. This
     * is the join between them, and the screen extent is the only part of it
     * that cannot be read straight off the recorded state.
     *
     * @param {RenderModel} model
     * @param {any} prepared      what `prepare` returned
     * @param {ByteSource} vertices
     * @param {number} stride
     * @param {IndexOrder | null} indices
     */
    const dumpDraw = (model, prepared, vertices, stride, indices)=>{
        const state = prepared.state;
        const geometry = {
            worldViewProjection: prepared.uniforms.floats.subarray(
                UNIFORM_AT.worldViewProjection, UNIFORM_AT.worldViewProjection + 16),
            viewport: model.viewport,
            preTransformed: prepared.layout.preTransformed,
            vertices,
            stride,
            indices,
        };
        const box = screenExtent(geometry);
        const where = box
            ? `${box.x0},${box.y0}..${box.x1},${box.y1}`
                + ` (${box.x1 - box.x0}x${box.y1 - box.y0})`
                + (box.behind > 0 ? ` behind=${box.behind}` : '')
                + (box.before > 0 ? ` before=${box.before}` : '')
                + (box.beyond > 0 ? ` beyond=${box.beyond}` : '')
                + (prepared.layout.preTransformed
                    ? ''
                    : ` depth=${box.depth[0].toFixed(6)}..${box.depth[1].toFixed(6)}`
                        + ` eye=${round(box.eye[0])}..${round(box.eye[1])}`
                        + (box.behind > 0
                            ? ` nearest=${box.nearest.map(w=>w.toPrecision(4)).join(',')}`
                            : ''))
            : 'nowhere';
        // A draw of a handful of quads has its own corners, and the union of
        // them is not one of them: an artefact bounded by one quad of six is
        // invisible in the box and obvious in the list.
        const drawn = indices ? indices.length : Math.floor(vertices.length / stride);
        const texCoord = prepared.layout.attributes.find(
            (/** @type {any} */ entry)=>entry.name === 'texCoord0');
        const view = drawFields(vertices, indices);
        const corners = box && drawn <= 128
            ? ` at=${[...new Set(screenPositions(geometry).points.map(point=>
                `${Math.round(point[0])},${Math.round(point[1])}`
                + (texCoord
                    ? `@${round(view.getFloat32(point[2] + texCoord.offset, true))}`
                        + `,${round(view.getFloat32(point[2] + texCoord.offset + 4, true))}`
                    : '')))].join(' ')}`
            : '';
        // A draw with vertices behind the eye is clipped by the hardware, and
        // what the clipper makes of its attributes cannot be read from any
        // field above -- so such a draw carries its bytes and its transform,
        // for a replay of the one draw on its own.
        const geometry64 = box && box.behind > 0 && drawn <= 128
            ? ` geo=v:${drawText(vertices)};i:${indices
                ? toBase64(new Uint8Array(Uint16Array.from({ length: indices.length },
                    (_, i)=>indexAt(indices, i)).buffer))
                : '-'};m:${Array.from(prepared.uniforms.floats.subarray(
                UNIFORM_AT.worldViewProjection, UNIFORM_AT.worldViewProjection + 16)).join(',')}`
                + `;u:${toBase64(bytesOfFloats(prepared.uniforms.floats))}`
                + `;s:${toBase64(new TextEncoder().encode(JSON.stringify(state)))}`
            : '';
        const cascade = state.stages.map((/** @type {any} */ stage, /** @type {number} */ at)=>
            `${stage.colorOp}(${stage.colorArg1},${stage.colorArg2})`
            + `/${stage.alphaOp}(${stage.alphaArg1},${stage.alphaArg2})`
            + `#${stage.texCoordIndex}`
            + `:${prepared.stageBindings[at]?.placeholder
                ? 'placeholder'
                : describeTexture(prepared.textures[at])}`).join(' ');
        // A draw that lost its texturing is a draw whose cascade ended before
        // the program's stages did, and the state of the stage that ended it is
        // the only thing that says why.
        const cut = prepared.truncated
            ? ` cut=${prepared.truncated.stage}/${prepared.truncated.reason}`
                + `/${prepared.truncated.detail.replace(/ /g, ',')}`
            : '';
        dump.push(`#${dump.length} ${where}${geometry64}`
            + ` fvf=0x${state.fvf.toString(16)} n=${drawn}`
            + (indices ? ` base=${model.baseVertexIndex}` : '')
            + ` lit=${state.lighting ? state.lighting.lights.length : '-'}`
            + ` fog=${fogSourceOf(state) === FOG_SOURCE.NONE ? '-' : fogSettingOf(model)}`
            + ` spec=${state.specularEnable ? 1 : 0}`
            + ` z=${state.depthTest ? state.depthFunc : '-'}/${state.depthWrite ? 1 : 0}`
            // The bias a program leans on to keep a layer in front of the
            // surface it lies on: without it, two coplanar layers take turns
            // as the camera moves by less than a depth unit.
            + `/bias${model.renderStates.get(D3DRS.ZBIAS) ?? 0}`
            + `/${state.depthFormat ?? 'nodepth'}`
            // Which channels the draw may write, and the stencil states in
            // force: a draw that writes no colour is one made for the
            // stencil, and one drawn under a stencil test is what reads it.
            + ` cw=${state.colorWrite}${srgbNoteOf(model)}${scissorNoteOf(model)}`
            + (model.renderStates.get(52) ? ` stencil=${[53, 54, 55, 56, 57, 58, 59]
                .map(index=>((model.renderStates.get(index) ?? 0) >>> 0).toString(16))
                .join('/')}` : '')
            // Whether the program asked for its primitives to be clipped at
            // all: with clipping off, a vertex past the far plane is a depth
            // to clamp, not a triangle to drop.
            + `/clip${model.renderStates.get(D3DRS.CLIPPING) ?? 1}`
            + ` cull=${state.cullMode}`
            + ` blend=${state.blend ? `${state.srcBlend},${state.destBlend}`
                + `${state.blendOp && state.blendOp !== 1 ? `/op${state.blendOp}` : ''}` : '-'}`
            + ` aTest=${state.alphaTest
                ? `${state.alphaFunc}/${model.renderStates.get(D3DRS.ALPHAREF) ?? 0}`
                : '-'}`
            + ` ${transparencyOf(model, prepared, vertices, stride, indices)}`
            // What the draw is lit with and where it is: a picture that
            // changes while every draw's geometry and texture stay the same
            // is one whose material or transform moved, and only these show it.
            + ` mat=${describeMaterial(model.material)}`
            // The whole block the draw was shaded with, as one word: two draws
            // that read the same in every field above and shade differently
            // differ in a field this line does not print, and the word says so.
            + ` u=${hashOf(prepared.uniforms.floats)}`
            + ` wvp=${[0, 5, 10, 12, 13, 14, 15]
                .map(index=>round(prepared.uniforms.floats[UNIFORM_AT.worldViewProjection + index]))
                .join(',')}`
            + ` sampler=${Object.values(samplerDescriptorOf(model.stageStates(0), mipsApplied))
                .join(',')}`
            + ` texXform=${textureTransformOf(model, 0)}`
            // The rectangle the draw was clipped and mapped by. A viewport
            // left set by one draw and inherited by the next puts a hard
            // axis-aligned edge across real geometry, at coordinates that
            // belong to neither draw's own shape.
            // What it drew into. A frame that renders through a chain of
            // targets composites each one as a rectangle on the screen, and a
            // rectangle composited under the wrong alpha is indistinguishable
            // from a draw that painted one -- unless the target is named.
            + ` target=${describeTarget(model)}`
            + ` view=${model.viewport.rect.x},${model.viewport.rect.y}`
            + `+${model.viewport.rect.width}x${model.viewport.rect.height}`
            + `@${round(model.viewport.rect.minDepth)}..${round(model.viewport.rect.maxDepth)}`
            + ` [${cascade}]${cut}${corners}`);
    };

    /**
     * The dump line for a programmable draw. Its vertices go through a
     * vertex shader rather than the fixed-function pipeline `screenExtent`
     * projects with, so there is no screen box to print -- what is
     * ambiguous instead is which shaders and declaration ran, and what each
     * sampler was bound to.
     *
     * @param {RenderModel} model
     * @param {PreparedDraw} prepared
     * @param {number} count
     * @param {Parameters<typeof firstVertices>[4] | null} order  null for vertices no buffer holds
     */
    const dumpProgram = (model, prepared, count, order)=>{
        const program = prepared.program;
        const held = model.stageProcessing.program;
        // Each shader's bytecode once a run, in hex, before the first draw
        // that ran it: a program's own shaders come as bytecode, with no
        // source a report could show.
        for (const [kind, id, tokens] of [
            ['vs', prepared.state.vertexShader, prepared.program?.held?.tokens?.vertex],
            ['ps', prepared.state.pixelShader, prepared.program?.held?.tokens?.pixel]])
        {
            const name = `${kind}${id}`;
            if (tokens && !dumpedShaders.has(name))
            {
                dumpedShaders.add(name);
                shaderBytecode.push(`${name} ${Array.from(tokens, (/** @type {number} */ token)=>
                    (token >>> 0).toString(16).padStart(8, '0')).join('')}`);
            }
        }
        const bound = program.samplerBindings.map((/** @type {any} */ binding)=>
            `#${binding.stage}:${binding.placeholder
                ? 'placeholder'
                : describeTexture(binding.texture)}`).join(' ');
        const state = prepared.state;
        dump.push(`#${dump.length} program n=${count}`
            + ` vs=${state.vertexShader} ps=${state.pixelShader}`
            + ` decl=${held?.declarationId}`
            // A 1.0 to 1.3 pixel shader still reads each stage's transform
            // flags for its projective divide: the flags as the program set them.
            + `${(held?.pixel?.version?.major ?? 2) < 2
                && (held?.pixel?.version?.minor ?? 4) < 4
                ? ` ttf=${Array.from({ length: LEGACY_STAGES }, (_, stage)=>
                    (model.stageStates(stage).get(D3DTSS.TEXTURETRANSFORMFLAGS) ?? 0).toString(16))
                    .join(',')}` : ''}`
            // The fog stage below model 3 runs after the shader too, so a
            // program's draw is another place its numbers can be wrong.
            + ` fog=${fogSourceOf(state) === FOG_SOURCE.NONE
                ? '-' : fogSettingOf(model)}`
            // Blending, the alpha test and the colour mask run after any
            // shader, and without a pixel shader so does the stage cascade:
            // a quad drawn under them can paint nothing at all.
            + ` cw=${state.colorWrite}${srgbNoteOf(model)}${scissorNoteOf(model)}`
            + ` blend=${state.blend ? `${state.srcBlend},${state.destBlend}`
                + `${state.blendOp && state.blendOp !== 1 ? `/op${state.blendOp}` : ''}` : '-'}`
            + ` aTest=${state.alphaTest
                ? `${state.alphaFunc}/${model.renderStates.get(D3DRS.ALPHAREF) ?? 0}` : '-'}`
            // The depth test and the bias a layer leans on to stay in front of the surface it
            // lies on, as a fixed-function draw's line says them: two coplanar layers without
            // it take turns as the camera moves.
            + ` z=${state.depthTest ? state.depthFunc : '-'}/${state.depthWrite ? 1 : 0}`
            + `/bias${bitsFloat(model.renderStates.get(D3DRS9.DEPTHBIAS) ?? 0)}`
            + `,${bitsFloat(model.renderStates.get(D3DRS9.SLOPESCALEDEPTHBIAS) ?? 0)}`
            + ` cull=${model.renderStates.get(D3DRS.CULLMODE) ?? '-'}`
            // As a fixed-function draw's line says them: what a draw under a
            // stencil test reads, and what one made for the stencil writes.
            + (model.renderStates.get(52) ? ` stencil=${[53, 54, 55, 56, 57, 58, 59]
                .map(index=>((model.renderStates.get(index) ?? 0) >>> 0).toString(16))
                .join('/')}` : '')
            + (state.pixelShader === -1 && state.stages
                ? ` stages=${state.stages.map((/** @type {any} */ stage)=>
                    `${stage.colorOp}(${stage.colorArg1},${stage.colorArg2})`
                    + `/${stage.alphaOp}(${stage.alphaArg1},${stage.alphaArg2})`).join(' ')}`
                : '')
            // A fixed vertex stage before a pixel shader makes each stage's
            // coordinates by its index and transform, which no other field
            // of the line shows.
            + (state.vertexShader === -1 ? ` tci=${program.samplerBindings.map(
                (/** @type {any} */ binding)=>`${binding.stage}:`
                + `${(model.stageStates(binding.stage)?.get(D3DTSS.TEXCOORDINDEX) ?? 0)
                    .toString(16)}@${textureTransformOf(model, binding.stage)}`).join(' ')}`
                : '')
            // How each bound stage is filtered and, for a 1.x bump read, the
            // matrix its offsets go through: a reflection broken into blocks
            // is a point-sampled offset map or a matrix far too large.
            + ` smp=${program.samplerBindings.map((/** @type {any} */ binding)=>`${binding.stage}:`
                + Object.values(samplerDescriptorOf(model.stageStates(binding.stage), mipsApplied))
                    .slice(0, 6).join('/')).join(' ')}`
            + bumpMatricesOf(model)
            + ` target=${describeTarget(model)}`
            + ` view=${model.viewport.rect.x},${model.viewport.rect.y}`
            + `+${model.viewport.rect.width}x${model.viewport.rect.height}`
            + ` [${bound}]`
            // What the shaders compute from besides the textures: a picture
            // drawn black under right shaders is a constant, or a vertex
            // element, that reached them as zero.
            + (held ? ` layout=${describeDeclaration(held.declaration)}`
                // Each stream's stride beside it: an element past its stream's
                // stride is read from the vertex's last bytes.
                + ` strides=${Array.from({ length: PROGRAM_STREAMS }, (_, stream)=>
                    strideOf(model, stream)).join('/')}`
                + ` first=${order === null ? '-' // cold: with it.
                    : firstVertices(guest, held.declaration, at=>streamLies(model, at), count,
                        order)}`
                + ` vc=${describeConstants(held.vertexShader?.read?.() ?? null,
                    held.vertexConstants.floats)}`
                + ` pc=${describeConstants(held.pixelShader?.read?.() ?? null,
                    held.pixelConstants.floats)}` : ''));
    };

    /** Where a stream's vertices lie, for a dump. @param {RenderModel} model @param {number} at */
    const streamLies = (model, at)=>{
        const stream = at === 0 ? model.stream : model.streamAt?.(at);
        // cold: a frame dump's.
        return stream && typeof stream.buffer?.base === 'number' ? { base: stream.buffer.base,
            length: stream.buffer.length, stride: stream.stride,
            start: at === 0 ? streamZeroStart(model) : stream.offset ?? 0 } : null;
    };

    /**
     * The bump matrices of the stages that have one, as a dump line gives
     * them, or nothing.
     *
     * @param {RenderModel} model
     */
    const bumpMatricesOf = model=>{
        const stages = [];
        for (let stage = 0; stage < STAGE_COUNT; stage++)
        {
            const states = model.stageStates(stage);
            const matrix = [D3DTSS.BUMPENVMAT00, D3DTSS.BUMPENVMAT01, D3DTSS.BUMPENVMAT10,
                D3DTSS.BUMPENVMAT11].map(state=>bitsFloat(states.get(state) ?? 0));
            if (matrix.some(value=>value !== 0))
            {
                stages.push(`${stage}:${matrix.map(round).join(',')}`);
            }
        }
        return stages.length > 0 ? ` bump=${stages.join(' ')}` : '';
    };

    /**
     * What a draw's colour target is, and whether it is a texture the frame
     * goes on to sample. Anything but the back buffer means the frame is built
     * in more than one place, and each place is a rectangle of its own.
     *
     * @param {RenderModel} model
     * @returns {string}
     */
    const describeTarget = model=>{
        const target = surfaceFor(model.renderTarget);
        const tracked = textures.get(model.renderTarget);
        const name = `s${resourceId(target)}`;
        namedTargets.has(name) || namedTargets.set(name, new WeakRef(target));
        return `s${resourceId(target)}${tracked ? `=${tracked.id}` : ''}`
            + `${model.renderTarget === model.backBuffer ? '' : '!backbuffer'}`;
    };

    /**
     * The texture transform a stage asks for. A program that scrolls or
     * scales a coordinate set through D3DTS_TEXTURE0 samples a different part
     * of its texture than the vertex names -- a sprite sheet's cell is chosen
     * this way -- with every other piece of state around the draw reading the
     * same. So the flags and the matrix are printed whenever either is set,
     * and nothing at all when the stage genuinely wants the coordinate as it
     * lies.
     *
     * @param {RenderModel} model
     * @param {number} stage
     * @returns {string}
     */
    const textureTransformOf = (model, stage)=>{
        const flags = model.stageStates(stage)?.get(D3DTSS.TEXTURETRANSFORMFLAGS) ?? 0;
        const matrix = model.transforms.get(D3DTS.TEXTURE0 + stage);
        if (flags === 0 && !matrix)
        {
            return '-';
        }
        // The matrix by columns, as the block carries it: the u column, then
        // v, w and q -- so a sheet's cell can be read off the first two.
        return `${flags}:${(matrix ? PLANAR_ROWS.map(at=>matrix[at]) : PLANAR_IDENTITY)
            .map(round).join(',')}`;
    };

    /**
     * A material as diffuse, ambient and emissive colours, one short clause.
     *
     * @param {Material | undefined} material
     */
    const describeMaterial = material=>{
        if (!material)
        {
            return '-';
        }
        const colour = (/** @type {ColourValue} */ value)=>
            `${round(value.r)},${round(value.g)},${round(value.b)},${round(value.a)}`;
        return `d(${colour(material.Diffuse)})a(${colour(material.Ambient)})`
            + `e(${colour(material.Emissive)})`;
    };

    /**
     * Where this draw's transparency comes from, and what it samples with.
     *
     * A rectangle that should not be visible is a fragment that should have
     * been transparent and was not, and there are only three places that can
     * come from: the alpha the vertex carries, the alpha the material lends it
     * when the vertex carries none, and the texel the coordinates land on. All
     * three look ordinary in the state and are only distinguished by their
     * values, so the values are what is printed.
     *
     * @param {RenderModel} model
     * @param {any} prepared
     * @param {ByteSource} vertices
     * @param {number} stride
     * @param {IndexOrder | null} indices
     * @returns {string}
     */
    const transparencyOf = (model, prepared, vertices, stride, indices)=>{
        /** @param {string} name */
        const attribute = name=>prepared.layout.attributes.find(
            (/** @type {any} */ entry)=>entry.name === name);
        const diffuse = attribute('diffuse');
        const texCoord = attribute('texCoord0');
        const view = drawFields(vertices, indices);
        let alphaLow = 256, alphaHigh = -1;
        let uLow = Infinity, uHigh = -Infinity, vLow = Infinity, vHigh = -Infinity;
        const total = indices ? indices.length : Math.floor(vertices.length / stride);
        for (let index = 0; index < total; index++)
        {
            const at = (indices ? indexAt(indices, index) : index) * stride;
            if (at < 0 || at + stride > vertices.length)
            {
                continue;
            }
            if (diffuse)
            {
                const alpha = view.getUint8(at + diffuse.offset + 3);
                alphaLow = Math.min(alphaLow, alpha);
                alphaHigh = Math.max(alphaHigh, alpha);
            }
            if (texCoord)
            {
                const u = view.getFloat32(at + texCoord.offset, true);
                const v = view.getFloat32(at + texCoord.offset + 4, true);
                uLow = Math.min(uLow, u);
                uHigh = Math.max(uHigh, u);
                vLow = Math.min(vLow, v);
                vHigh = Math.max(vHigh, v);
            }
        }
        return `alpha=${alphaHigh < 0
            ? `material:${round(model.material?.Diffuse?.a ?? -1)}`
            : `vertex:${alphaLow}..${alphaHigh}`}`
            + ` uv=${texCoord && uLow !== Infinity
                ? `${round(uLow)}..${round(uHigh)},${round(vLow)}..${round(vHigh)}`
                : '-'}`;
    };

    /**
     * The same, for an indexed draw out of a vertex buffer: the indices say
     * which vertices, so the span they reach over is what has to be read back
     * from guest memory to be transformed.
     *
     * @param {RenderModel} model
     * @param {any} prepared
     * @param {IndexOrder} order
     */
    const dumpIndexed = (model, prepared, order)=>{
        const stream = model.stream;
        let most = 0;
        for (let at = 0; at < order.length; at++)
        {
            most = Math.max(most, indexAt(order, at));
        }
        const skipped = streamZeroStart(model) + model.baseVertexIndex * stream.stride;
        const wanted = Math.min((most + 1) * stream.stride, stream.buffer.length - skipped);
        // In place: the dump reads them now and the check keeps a copy of its own.
        const vertices = wanted > 0
            ? new GuestSpan(guest, stream.buffer.base + skipped, wanted)
            : new Uint8Array(0);
        dumpDraw(model, prepared, vertices, stream.stride, order);
        noteDumpVertices(prepared, vertices, skipped, stream.stride);
    };

    /** How many of a frame's dumped draws get their GPU-side vertices checked. */
    const CHECKED_DRAWS = 48;

    /**
     * Keeps the vertices a dumped draw was described from, so that at replay
     * the bytes the GPU actually holds for it can be read back and compared.
     *
     * The dump's positions and coordinates come from guest memory, which is
     * what the program wrote; the picture comes from the GPU's copy, which
     * travelled through a lock ring, a rename and a flush. A draw whose two
     * copies differ is drawn from data nobody described, and nothing but this
     * comparison can say so.
     *
     * @type {(prepared: any, vertices: ByteSource, offset: number, stride: number) => void}
     *     `offset` is where `vertices` begins within the bound buffer.
     */
    const noteDumpVertices = (prepared, vertices, offset, stride)=>{
        // The check reads buffers back, which a dump made readable.
        if (!dumping())
        {
            return;
        }
        const command = recording?.commands.last;
        // The draw just recorded, and only that one: a draw cut by `maxDraws`
        // was never recorded, and the last command then belongs to another.
        // The first draws of a frame only: a frame is a hundred and more, the
        // scene is drawn before its interface, and every range copied is time
        // the run does not spend running the program.
        if (!command || command.kind !== 'draw' || command.check || vertices.length === 0
            || dump.length > CHECKED_DRAWS)
        {
            return;
        }
        command.check = {
            dump: dump.length - 1,
            probe: probeTexture !== null && prepared.textures.some(
                (/** @type {any} */ texture)=>texture && textures.get(texture)?.id === probeTexture),
            // The texture as it is on the device when this draw samples it:
            // nothing else says what the sampler actually read.
            sampled: probeTexture !== null
                ? textures.get(prepared.textures.find((/** @type {any} */ texture)=>
                    texture && textures.get(texture)?.id === probeTexture))?.gpu ?? null
                : null,
            // The command's binding is written over by the draw it is taken
            // for next: the check keeps what this one bound.
            vertices: { gpu: command.vertices.gpu, offset: command.vertices.offset },
            // A pipeline of the same shader under another key, to draw with a
            // pipeline object other than the cached one.
            alternate: probeTexture !== null && recording
                ? buildFor(recording, backend.pipelineFor(
                    { ...prepared.state, colorWrite: prepared.state.colorWrite ^ 8 }))
                : null,
            // The same draw through a fragment shader whose source differs, so
            // the module is compiled afresh; the alpha test it adds passes.
            alternateShader: probeTexture !== null && recording
                ? buildFor(recording, backend.pipelineFor(
                    { ...prepared.state, alphaTest: true, alphaFunc: D3DCMP.GREATEREQUAL }))
                : null,
            // A pre-transformed quad that samples the same texture over the
            // top of the target with plain coordinates: what the texture looks
            // like to a draw with no transform at all.
            quad: probeTexture !== null && recording
                ? buildFor(recording, backend.pipelineFor({
                    fvf: FVF.XYZRHW | FVF.DIFFUSE | (1 << FVF.TEXCOUNT_SHIFT),
                    vertexShader: 0,
                    pixelShader: 0,
                    targetFormat: prepared.state.targetFormat,
                    depthFormat: prepared.state.depthFormat,
                    topology: 'triangle-list',
                    depthTest: false,
                    depthWrite: false,
                    depthFunc: D3DCMP.ALWAYS,
                    cullMode: D3DCULL.NONE,
                    blend: false,
                    srcBlend: D3DBLEND.ONE,
                    destBlend: D3DBLEND.ZERO,
                    blendOp: 1,
                    colorWrite: 0xf,
                    alphaTest: false,
                    alphaFunc: D3DCMP.ALWAYS,
                    fogMode: D3DFOG.NONE,
                    stages: [{
                        colorOp: 2, colorArg1: 2, colorArg2: 1,
                        alphaOp: 2, alphaArg1: 2, alphaArg2: 1, texCoordIndex: 0,
                    }],
                    specularEnable: false,
                    lighting: null,
                }))
                : null,
            bytes: retainedDrawBytes(vertices),
            // The block as recorded, because the arena it lives in is reused
            // before the read-back lands.
            uniforms: bytesOfFloats(prepared.uniforms.floats).slice(),
            offset,
            stride,
            texCoord: prepared.layout.attributes.find(
                (/** @type {any} */ entry)=>entry.name === 'texCoord0')?.offset,
        };
    };

    /** @type {{ target: any, depth: any, width: number, height: number } | null} */
    let probeScratch = null;
    /**
     * A target of the frame's size that the probe's redraws paint into, so a
     * redraw that paints nothing is seen as the clear and not as the frame.
     *
     * @param {any} like  the frame's target
     * @param {any} depth the frame's depth surface, or null
     */
    const probeScratchFor = (like, depth)=>{
        if (!probeScratch || probeScratch.width !== like.width
            || probeScratch.height !== like.height)
        {
            probeScratch = {
                width: like.width,
                height: like.height,
                target: backend.createSurface({
                    width: like.width,
                    height: like.height,
                    format: like.format,
                    label: 'probe-target',
                }),
                depth: depth
                    ? backend.createSurface({
                        width: like.width, height: like.height, format: depth.format,
                        label: 'probe-depth', usage: TextureUsage.RENDER_ATTACHMENT,
                    })
                    : null,
            };
        }
        return probeScratch;
    };

    /** The pass a probe's redraw runs in: the scratch target, cleared, depth cleared. */
    const probePass = (/** @type {any} */ frame, /** @type {any} */ scratch)=>frame.beginPass({
        target: scratch.target,
        clear: true,
        clearValue: { r: 1, g: 0, b: 1, a: 1 },
        depthStencilAttachment: scratch.depth
            ? {
                view: scratch.depth.view,
                depthLoadOp: 'clear',
                depthStoreOp: 'store',
                depthClearValue: 1,
            }
            : undefined,
    });

    /** Where a probe reads the target: a few points, and a grid for how varied it is. */
    const PROBE_POINTS = [[0.5, 0.125], [0.625, 0.2], [0.3125, 0.3125], [0.78, 0.4], [0.5, 0.52],
        [0.15, 0.625], [0.94, 0.17]];

    /**
     * @param {{ width: number, height: number, data: Uint8Array }} shot
     */
    const describeSnapshot = shot=>{
        const at = (/** @type {number} */ x, /** @type {number} */ y)=>{
            const index = (Math.min(shot.height - 1, Math.floor(y * shot.height)) * shot.width
                + Math.min(shot.width - 1, Math.floor(x * shot.width))) * 4;
            return `${shot.data[index + 2]}/${shot.data[index + 1]}/${shot.data[index]}`;
        };
        const seen = new Set();
        for (let y = 0.05; y < 0.62; y += 0.04)
        {
            for (let x = 0.03; x < 0.97; x += 0.03)
            {
                seen.add(at(x, y));
            }
        }
        return `after=${PROBE_POINTS.map(([x, y])=>at(x, y)).join(',')} distinct=${seen.size}`;
    };

    /**
     * The indices a dumped draw reads from the program's own buffer, kept
     * beside its vertices for the same read-back.
     *
     * @param {ByteSource} bytes  What the program wrote, from the draw's start.
     */
    const noteDumpIndices = bytes=>{
        const command = recording?.commands.last;
        if (command?.check && command.indices && !command.check.indices)
        {
            command.check.indices = { buffer: { ...command.indices },
                bytes: retainedDrawBytes(bytes) };
        }
    };

    /**
     * Bytes the GPU holds against bytes the program wrote, as one clause.
     *
     * @param {string} name
     * @param {Uint8Array} program
     * @param {Uint8Array} gpu
     */
    const describeBytes = (name, program, gpu)=>{
        if (gpu.byteLength !== program.byteLength)
        {
            return `${name}=short(${gpu.byteLength}/${program.byteLength})`;
        }
        let differing = 0;
        let first = -1;
        for (let at = 0; at < program.byteLength; at++)
        {
            if (gpu[at] !== program[at])
            {
                differing++;
                if (first < 0)
                {
                    first = at;
                }
            }
        }
        return differing === 0
            ? `${name}=same`
            : `${name}=differs(${differing}/${program.byteLength} bytes, first at ${first})`;
    };

    /**
     * What the GPU held for a dumped draw against what the program wrote,
     * as one short clause for the dump line.
     *
     * @param {{ bytes: Uint8Array, stride: number, texCoord: number | undefined }} check
     * @param {Uint8Array} gpu
     */
    const describeCheck = (check, gpu)=>{
        const program = check.bytes;
        if (gpu.byteLength !== program.byteLength)
        {
            return `gpu=short(${gpu.byteLength}/${program.byteLength})`;
        }
        let differing = 0;
        let first = -1;
        for (let at = 0; at < program.byteLength; at++)
        {
            if (gpu[at] !== program[at])
            {
                differing++;
                if (first < 0)
                {
                    first = at;
                }
            }
        }
        if (differing === 0)
        {
            return 'gpu=same';
        }
        const vertex = Math.floor(first / check.stride);
        let coordinates = '';
        if (check.texCoord !== undefined)
        {
            const at = vertex * check.stride + check.texCoord;
            const wrote = new DataView(program.buffer, program.byteOffset, program.byteLength);
            const held = new DataView(gpu.buffer, gpu.byteOffset, gpu.byteLength);
            coordinates = ` uv@${vertex}=${round(wrote.getFloat32(at, true))}`
                + `,${round(wrote.getFloat32(at + 4, true))}`
                + `->${round(held.getFloat32(at, true))},${round(held.getFloat32(at + 4, true))}`;
        }
        return `gpu=differs(${differing}/${program.byteLength} bytes, first at vertex ${vertex})`
            + coordinates;
    };

    /**
     * Counts a cascade with a stage whose operation read an absent texture,
     * naming the distinct stage states, so a run can tell a layer passed over
     * from one the program meant to texture.
     *
     * @param {{ truncated: CascadeTruncation | null }} cascade
     */
    const reportCascade = cascade=>{
        const truncated = cascade.truncated;
        if (!truncated)
        {
            return;
        }
        counters.cascade[truncated.reason === 'texture' ? 'noTexture' : 'noCoordSet']++;
        frameStats.truncated++;
        const line = `stage ${truncated.stage} ${truncated.reason}: ${truncated.detail}`;
        if (!counters.cascade.truncations.includes(line)
            && counters.cascade.truncations.length < TRUNCATION_SAMPLES)
        {
            counters.cascade.truncations.push(line);
        }
    };

    /**
     * The vertex layout of a declaration the fixed-function stage reads, for a
     * stream of this stride, or null when a member would reach past the vertex.
     *
     * @param {import('../d3d9/declaration.js').FixedFunctionLayout} declared
     * @param {number} stride
     * @param {RenderModel} model  whose further streams' strides it reads
     * @returns {import('../webgpu/internal/vertexformat.js').VertexLayout | null}
     */
    const layoutOfDeclaration = (declared, stride, model)=>{
        const streams = declared.streams.map(stream=>({ stream, stride: strideOf(model, stream) }));
        /** @param {number} stream */
        const own = stream=>(stream === 0 ? stride
            : /** @type {{ stride: number }} */ (streams.find(one=>one.stream === stream)).stride);
        // A stream of stride zero is read at its start for every vertex, and
        // what it holds is only as long as its longest member.
        if (declared.attributes.some(attribute=>own(attribute.stream) !== 0
            && attribute.offset + attribute.bytes > own(attribute.stream)))
        {
            return null;
        }
        return {
            stride,
            attributes: declared.attributes.map((attribute, index)=>({
                name: attribute.name,
                offset: attribute.offset,
                format: attribute.format,
                shaderLocation: index,
                ...(attribute.stream === 0 ? {} : { stream: attribute.stream }),
                ...(attribute.rgba ? { rgba: true } : {}),
            })),
            preTransformed: declared.preTransformed,
            texCoordSets: declared.texCoordSets,
            blendWeights: 0,
            ...(streams.length === 0 ? {} : { streams: stepped({ streams }, model).streams }),
        };
    };

    /**
     * A layout whose further streams say which step once an instance rather
     * than once a vertex: those whose frequency D3DSTREAMSOURCE_INSTANCEDATA
     * marks. Stream zero always steps by vertex; a device that sets no
     * frequency has every stream do so.
     *
     * @template {{ streams?: { stream: number, stride: number, instanced?: boolean }[] }} L
     * @param {L} layout @param {RenderModel} model
     * @returns {L}
     */
    const stepped = (layout, model)=>{
        const frequencies = model.streamFrequencies;
        if (!layout.streams || !frequencies || frequencies.size === 0)
        {
            return layout;
        }
        return {
            ...layout,
            streams: layout.streams.map(one=>(
                ((frequencies.get(one.stream) ?? 1) & STREAMSOURCE_INSTANCEDATA) !== 0
                    ? { ...one, instanced: true }
                    : one)),
        };
    };

    /**
     * How many instances an indexed draw draws: the count stream zero's
     * frequency carries, when D3DSTREAMSOURCE_INDEXEDDATA marks it or a
     * further stream steps by instance (Wine's d3d9 stream_test reads it
     * from stream zero either way); one otherwise. Zero when a stream steps
     * once every several instances, which is not drawn.
     *
     * @param {RenderModel} model
     */
    const instancesOf = model=>{
        const frequencies = model.streamFrequencies;
        if (!frequencies || frequencies.size === 0)
        {
            return 1;
        }
        const streams = marksOf(model)?.streams.version;
        if (streams === undefined || streams !== instancesKept.streams)
        {
            instancesKept.count = instancesNamed(frequencies);
            instancesKept.streams = streams;
        }
        return instancesKept.count;
    };
    /** The last answer of `instancesOf`, and the streams' version it is of: a state block that has
     * the frequencies leaves all sixteen set, and every draw after it asks. */
    const instancesKept = { count: 1, streams: /** @type {number | undefined} */ (undefined) };

    /** @param {Map<number, number>} frequencies */
    const instancesNamed = frequencies=>{
        let instanced = false;
        for (let stream = 1; stream < PROGRAM_STREAMS; stream++)
        {
            const frequency = frequencies.get(stream) ?? 1;
            if ((frequency & STREAMSOURCE_INSTANCEDATA) !== 0)
            {
                if ((frequency & STREAMSOURCE_COUNT) !== 1)
                {
                    return 0;
                }
                instanced = true;
            }
        }
        const zero = frequencies.get(0) ?? 1;
        return instanced || (zero & STREAMSOURCE_INDEXEDDATA) !== 0
            ? Math.max(1, zero & STREAMSOURCE_COUNT)
            : 1;
    };

    /**
     * The stride a further stream is read at: its binding's, or zero with
     * nothing bound -- every vertex then reads the start of a buffer of
     * zeros, which is what a member in an empty stream reads as (Wine's
     * d3d9 test_color_vertex draws such a colour black).
     *
     * @param {RenderModel} model @param {number} stream
     */
    const strideOf = (model, stream)=>{
        const source = model.streamAt?.(stream);
        return source?.buffer ? source.stride : 0;
    };

    /** @type {any} a buffer of zeros for a stream with nothing bound */
    let zeroStream = null;
    /** The buffer of zeros, made at its first use. */
    const zeroBuffer = ()=>(zeroStream ??= backend.createDynamicBuffer({
        size: ZERO_STREAM_BYTES,
        usage: BufferUsage.VERTEX | BufferUsage.COPY_DST,
        label: 'zero-stream',
    }));

    /**
     * How many vertices stream zero's offset was folded into the first
     * vertex as, which a device with offsets does before a buffer draw: the
     * device's own count when it gives one (`streamZeroBias` on the model),
     * for the two must be the same number.
     *
     * @param {RenderModel} model
     */
    const streamZeroBias = model=>(typeof model.streamZeroBias === 'number'
        ? model.streamZeroBias
        : model.stream.stride > 0
            ? Math.floor((model.stream.offset ?? 0) / model.stream.stride) : 0);

    /**
     * Where stream zero's buffer is bound: what is left of its offset past
     * the whole vertices `streamZeroBias` folds into the first vertex, which
     * the device has checked is a multiple of four (Direct3D 8 has no offset
     * and leaves it zero).
     *
     * @param {RenderModel} model
     */
    const streamZeroStart = model=>(model.stream.stride > 0
        ? (model.stream.offset ?? 0) - streamZeroBias(model) * model.stream.stride : 0);

    /**
     * The further streams a layout reads and their strides, for a key: a
     * stride is the pipeline's.
     *
     * @param {{ streams?: readonly { stream: number, stride: number,
     *     instanced?: boolean }[] }} layout
     */
    const streamsKey = layout=>(layout.streams ?? [])
        .map(one=>`|s${one.stream}:${one.stride}${one.instanced ? 'i' : ''}`).join('');

    /**
     * Binds a recorded draw's further streams, after stream zero's.
     *
     * @param {any} pass @param {any} command
     */
    const bindStreams = (pass, command)=>{
        const streams = command.streams;
        if (!streams)
        {
            return;
        }
        for (let index = 0; index < streams.length; index++)
        {
            const bound = streams[index];
            pass.setVertexBuffer(bound.slot, bound.gpu, bound.offset);
        }
    };

    /** What `unsentSpans` found, start and end of each span, flat: filled again by the next. @type {number[]} */
    const UNSENT_SPANS = [];
    /**
     * What the buffer's copy lacks: all the call being played brought of `[low, high)`, taken
     * in while its lends hold (`in-place.js` `brought`), and of `[from, to)` the pages written
     * since they were sent (`writtenSpans`).
     *
     * @param {any} tracked  the buffer's (`writtenOf`)
     * @param {any} source @param {number} from @param {number} to
     * @param {number} [low] @param {number} [high]
     * @returns {number}  how many numbers it wrote into `UNSENT_SPANS`, two a span
     */
    const unsentSpans = (tracked, source, from, to, low = from, high = to)=>{
        let count = tracked.watch.brought?.(tracked.address, source.length, UNSENT_SPANS) ?? 0;
        let found = 0;
        for (let index = 0; index < count; index += 2)
        {
            const start = Math.max(UNSENT_SPANS[index], low) | 0;
            const end = Math.min(UNSENT_SPANS[index + 1], high) | 0;
            if (end > start)
            {
                UNSENT_SPANS[found++] = start;
                UNSENT_SPANS[found++] = end;
                if (tracked.dirty.size > 0)
                {
                    // Sent with this: not again as a page written.
                    writtenSpans(tracked, source.length, start, end);
                }
            }
        }
        count = writtenSpans(tracked, source.length, from, to);
        for (let index = 0; index < count; index++)
        {
            UNSENT_SPANS[found++] = WRITTEN_SPANS[index];
        }
        return found;
    };

    // A draw borrows each segment only until rewrite updates the GPU shadow.
    let drawBase = 0;
    let drawChanged = false;
    /**
     * A part of a buffer out of the guest's memory into its copy.
     *
     * @param {any} source @param {any} gpu @param {number} from @param {number} to
     */
    const takeGuest = (source, gpu, from, to)=>
        gpu.takeIn(from, to - from, guest, source.base + from);
    /** @param {any} gpu @param {number} offset @param {Uint8Array} part */
    const compareDraw = (gpu, offset, part)=>{
        const at = drawBase + offset;
        const spans = changedSpans(part, gpu.bytes(at, part.length), 64, lockSpans);
        for (let index = 0; index < spans.length; index += 2)
        {
            drawChanged = true;
            gpu.rewrite(at + spans[index], part.subarray(spans[index], spans[index + 1]));
        }
        return gpu;
    };

    /**
     * What a draw reaches of a buffer whose writes are watched: the pages written since they
     * were sent, and all the call being played brought.
     *
     * @param {any} source  the guest's buffer @param {any} gpu  its backend buffer
     * @param {any} tracked  its watch (`writtenOf`)
     * @param {number} from @param {number} to  the bytes the draw reaches
     */
    const takeWritten = (source, gpu, tracked, from, to)=>{
        if (tracked.stale !== null && tracked.stale.size > 0)
        {
            tracked.stale.take(tracked.page + Math.floor((tracked.offset + from) / 4096),
                tracked.page + Math.floor((tracked.offset + to - 1) / 4096), tracked.dirty);
        }
        const count = unsentSpans(tracked, source, from, to, 0, source.length);
        if (count > 0)
        {
            const stale = counters.shapes.staleDraws;
            stale[source.length] = (stale[source.length] ?? 0) + 1;
            frameStats.heldDraws++;
        }
        const system = buffers.get(source)?.system;
        for (let index = 0; index < count; index += 2)
        {
            drawBase = UNSENT_SPANS[index];
            if (system)
            {
                sendSystem(source, gpu, drawBase, UNSENT_SPANS[index + 1]);
                continue;
            }
            takeGuest(source, gpu, drawBase, UNSENT_SPANS[index + 1]);
        }
        // One in guest memory alone has no copy here: a later draw of the run may read it again.
        if (count > 0 && !system)
        {
            tookIn?.(tracked.address, source.length);
        }
    };

    /**
     * What a draw reaches of a buffer the device holds no lock on: a dynamic
     * buffer's memory stays the buffer's after the unlock, as a driver's
     * does, and a program may go on writing there: a game that skins its
     * models into one after unlocking it drew every model in the pose of the
     * frame before. What the guest's memory holds now against what was sent:
     * a difference is sent. Four bytes at a time, and only the spans that
     * differ are taken: it runs for every draw from such a buffer. They wait
     * in the buffer's copy for the frame's end, which uploads every buffer
     * written once, before the frame's draws are submitted: a write to the
     * queue at each draw was a trip to the GPU a model, and ordered nothing
     * the one at the end does not.
     *
     * @param {any} source  the guest's buffer @param {any} gpu  its backend buffer
     * @param {number} from @param {number} to  the bytes the draw reaches
     */
    const readLoose = (source, gpu, from, to)=>{
        if (((source.usage ?? 0) & D3DUSAGE_DYNAMIC) === 0)
        {
            return;
        }
        const tracked = writtenOf(source, gpu);
        if (tracked)
        {
            takeWritten(source, gpu, tracked, from, to);
            return;
        }
        // At every draw, however recently the range was compared: with no
        // watch nothing says the program's other threads did not write it since.
        drawBase = from;
        drawChanged = false;
        guest.foldBytes(source.base + from, to - from, compareDraw, gpu);
        if (drawChanged)
        {
            const stale = counters.shapes.staleDraws;
            stale[source.length] = (stale[source.length] ?? 0) + 1;
            frameStats.heldDraws++;
        }
    };

    /**
     * A draw from a buffer the program still holds locked reads what the
     * program has written there so far: the locked part of what it reaches is
     * read from guest memory now and sent before the draw, where it would
     * otherwise wait for the unlock. Direct3D 9 does not allow drawing from a
     * locked buffer, but drivers draw from the memory the lock handed out, and
     * a program that locks its skinning buffer with DISCARD, appends a model's
     * vertices and draws them before it unlocks at the end of the frame relies
     * on that: drawn from the bytes of the unlock before, every model it drew
     * stood in the pose of the frame before. A draw before it that read other
     * bytes there keeps them (`rewrite`).
     *
     * What it reaches past the lock is read as from a buffer held by no lock:
     * after a move onto another storage those pages reach the GPU only with
     * a draw (`writtenOf`), and a lock the host holds for the guest's -- a
     * ring's next batches written in the guest while the draws of the last
     * ones are made -- left a draw of them reading the copy's bytes from
     * before the move.
     *
     * @param {any} source  the guest's buffer @param {any} gpu  its backend buffer
     * @param {number} from @param {number} to  the bytes the draw reaches
     */
    const readHeld = (source, gpu, from, to)=>{
        if (typeof source?.base !== 'number' || to <= from)
        {
            return;
        }
        const entry = buffers.get(source);
        const held = entry?.held;
        const start = held ? Math.max(from, held.offset) : to;
        const end = held ? Math.min(to, held.offset + held.length) : to;
        if (end <= start)
        {
            readLoose(source, gpu, from, to);
            return;
        }
        // A device played after the program went on reads what the draw was lent: the memory
        // beside it may hold what the program stored since.
        const tracked = options.watchWrites ? writtenOf(source, gpu) : null;
        if (tracked && /** @type {any} */ (tracked.watch).brought)
        {
            takeWritten(source, gpu, tracked, from, to);
            return;
        }
        if (from < start)
        {
            readLoose(source, gpu, from, start);
        }
        if (entry.system)
        {
            sendSystem(source, gpu, start, end);
        }
        else
        {
            // Uploaded at the frame's end with the rest, as above.
            takeGuest(source, gpu, start, end);
        }
        if (end < to)
        {
            readLoose(source, gpu, end, to);
        }
    };

    /**
     * Takes in what the call being played brought of a draw's buffers and the draw did not: one
     * not drawn yet (its pipeline is still being made), or one whose indices or vertices the
     * processor read. Left, those pages would count as written since, and a later call would read
     * them where no lend holds them: newer bytes by then, or a frame out on the disk.
     *
     * @param {RenderModel} model
     */
    const takeLeft = model=>{
        if (!options.watchWrites)
        {
            return;
        }
        takeLeftOf(model.indices);
        takeLeftOf(model.stream.buffer);
        for (let stream = 1; model.streamAt && stream < MAX_STREAMS; stream++)
        {
            takeLeftOf(model.streamAt(stream)?.buffer);
        }
    };
    /** @param {any} source */
    const takeLeftOf = source=>{
        if (typeof source?.base !== 'number')
        {
            return;
        }
        const entry = bufferFor(source);
        const tracked = writtenOf(source, entry.gpu);
        const brought = /** @type {any} */ (tracked?.watch)?.brought;
        if (!brought)
        {
            return;
        }
        if (entry.system && !entry.held)
        {
            // Sent at its unlock: brought again for the processor alone.
            brought(tracked.address, source.length, UNSENT_SPANS);
            return;
        }
        takeWritten(source, entry.gpu, tracked, 0, 0);
    };

    /**
     * The vertex buffers a draw binds past stream zero's, slot by slot, or
     * null when one of them cannot be bound as it lies: WebGPU starts a
     * vertex buffer at a multiple of four bytes, and stream zero's offset is
     * folded into the first vertex (`bias` of them), which a further stream
     * has to take back from its own.
     *
     * @param {RenderModel} model
     * @param {readonly { stream: number, stride: number, instanced?: boolean }[] | undefined}
     *        streams
     * @param {number} bias
     * @param {{ first: number, count: number }} [span]
     *     The vertices the draw reaches, numbered as stream zero's are; absent,
     *     every vertex from the stream's offset on.
     * @returns {readonly { slot: number, gpu: any, offset: number }[] | null}
     */
    const streamBindings = (model, streams, bias, span)=>{
        if (!streams || streams.length === 0)
        {
            return NO_STREAM_BINDINGS;
        }
        /** @type {{ slot: number, gpu: any, offset: number }[]} */
        const bound = [];
        for (let index = 0; index < streams.length; index++)
        {
            const { stream, instanced } = streams[index];
            const source = model.streamAt?.(stream);
            if (!source?.buffer)
            {
                bound.push({ slot: index + 1, gpu: zeroBuffer().gpu, offset: 0 });
                continue;
            }
            // Stream zero's first vertex moves the streams that step with it;
            // one stepping by instance starts at its first instance.
            const offset = (source.offset ?? 0) - (instanced ? 0 : bias * source.stride);
            if (offset < 0 || offset % 4 !== 0)
            {
                return null;
            }
            const buffer = bufferFor(source.buffer).gpu;
            // The bytes it reads, as stream zero's are marked: a NOOVERWRITE
            // lock over them before this frame is submitted renames, which an
            // unranged mark never makes it do. A program that keeps vertices
            // from frame to frame in a ring -- a skinning cache -- and writes
            // the next stretch under NOOVERWRITE otherwise overwrote the
            // vertices queued frames still drew from. The span counts the
            // vertices folded in from stream zero's offset, which the binding
            // takes back; counted from the stream's own offset, the range lay
            // that many vertices past what the GPU reads, and after a move
            // onto another storage, where a page reaches the GPU only with a
            // draw that reads it, the GPU drew the stream's bytes of a lap of
            // the ring before. Crysis binds its characters' further streams
            // at offsets into its rings.
            const ranged = span && !instanced;
            const from = ranged ? offset + span.first * source.stride : source.offset ?? 0;
            const to = ranged ? from + span.count * source.stride : buffer.size;
            readHeld(source.buffer, buffer, from, Math.min(to, buffer.size));
            if (verify && verifySpan && !instanced)
            {
                const actual = offset + verifySpan.first * source.stride;
                verify.range(`vb${index + 1}`, source.buffer, buffer, actual,
                    Math.min(actual + verifySpan.count * source.stride, buffer.size),
                    ranged ? { from, to: Math.min(to, buffer.size) } : null, true,
                    { stride: source.stride, offset: source.offset ?? 0 });
            }
            buffer.markRead(from, Math.min(to, buffer.size));
            bound.push({ slot: index + 1, gpu: buffer.gpu, offset });
        }
        return bound;
    };

    /** What a draw reading stream zero alone binds beside it. */
    const NO_STREAM_BINDINGS = Object.freeze(
        /** @type {{ slot: number, gpu: any, offset: number }[]} */ ([]));

    /** A fixed-function draw dropped for want of a format: a loss, each time. */
    const reportLayout = ()=>{
        divergence?.('Direct3D 8',
            'lost: a fixed-function draw over a vertex declaration the fixed-function stage'
            + ' cannot read (blend weights, a colour that is not a D3DCOLOR, or a member'
            + ' past the vertex) is not drawn', 'loss');
    };

    /**
     * Says once that a stage asked for a generation mode Direct3D does not
     * define. The set it names is used regardless, which is the coordinates
     * the vertex carried.
     *
     * @param {import('../webgpu/internal/pipeline.js').StageKey[]} stages
     */
    const reportCoordGeneration = stages=>{
        if (!divergence)
        {
            return;
        }
        if (stages.some(stage=>generationOf(stage.texCoordIndex) !== 0
            && !generates(stage.texCoordIndex)))
        {
            divergence('Direct3D 8',
                'a texture coordinate generation mode past D3DTSS_TCI_SPHEREMAP is accepted'
                + ' and not applied (D3DTSS_TEXCOORDINDEX): the set named in the low bits is'
                + ' sampled as the vertex carries it');
        }
    };

    /** A state's value Direct3D does not define, drawn as its default (`knownStates`). @param {string} detail */
    const stateDiverge = detail=>divergence?.('Direct3D', detail);

    /**
     * Says that a draw asked for cylindrical wrapping (D3DRS_WRAP0..15),
     * which is accepted and not done: a coordinate is interpolated straight
     * across, not the short way round, and a mesh that wraps a texture round
     * itself shows a band where it closes. The reporter deduplicates.
     *
     * @param {RenderModel} model
     */
    const reportWrap = model=>{
        if (!divergence)
        {
            return;
        }
        for (const first of [128, 198])
        {
            for (let index = 0; index < 8; index++)
            {
                if ((model.renderStates.get(first + index) ?? 0) !== 0)
                {
                    divergence('Direct3D', 'cylindrical wrapping (D3DRS_WRAP0..15) is accepted'
                        + ' and not applied: coordinates are interpolated straight across');
                    return;
                }
            }
        }
    };

    /** @param {string} reason */
    const skip = reason=>{
        counters.skipped[/** @type {keyof typeof counters.skipped} */ (reason)]++;
    };

    /**
     * A draw, or a frame's work, that failed and is lost: kept for the
     * diagnostics and said as a loss.
     *
     * @param {any} error
     */
    const failure = error=>{
        const message = String(error && error.message ? error.message : error);
        if (counters.failures.length < 16)
        {
            counters.failures.push(message);
        }
        divergence?.('Direct3D', `lost: ${message}`, 'loss');
    };

    /**
     * The textures a running program's `app.debug.snapshot` names -- `t4414,t754`
     * as a frame dump names them -- read off the GPU at the end of the next
     * frame played, a new one or the last one again (`freeze`), all in that one
     * frame, each top level as the GPU holds it; asked once, then forgotten. A
     * name no texture has is answered at once, empty.
     *
     * @param {{ snapshot?: string, snapped?: (id: string, shot: any) => void }} live
     * @returns {{ id: string, gpu: any }[] | null}
     */
    const snapshotAsked = live=>{
        const ids = (live.snapshot ?? '').split(',').filter(Boolean);
        live.snapshot = '';
        /** @type {{ id: string, gpu: any }[]} */
        const found = [];
        for (const id of ids)
        {
            const gpu = [...roster].find(each=>each.id === id && each.gpu)?.gpu
                ?? namedTargets.get(id)?.deref();
            if (gpu && !gpu.format?.startsWith('depth'))
            {
                found.push({ id, gpu });
            }
            else
            {
                notRead(id, gpu ? 'a depth buffer is not read' : 'no texture or target drawn with'
                    + ' has this name: take a dump first');
            }
        }
        return found.length > 0 ? found : null;
    };
    /** What a dump named of the targets that are no texture. @type {Map<string, WeakRef<any>>} */
    const namedTargets = new Map();
    /** Told in place of the texels: a page left waiting takes it for a program not drawing.
     * @param {string} id @param {string} info */
    const notRead = (id, info)=>liveDump?.snapped?.(id,
        { width: 0, height: 0, format: 'missing', data: new Uint8Array(0), info });
    /** @param {{ id: string, gpu: any }[] | null} asked @param {any} error */
    const snapshotsLost = (asked, error)=>{
        const count = asked?.length ?? 0;
        for (let at = 0; at < count; at++)
        {
            notRead(/** @type {{ id: string }[]} */ (asked)[at].id,
                String(error?.message || error));
        }
    };
    /** @param {{ id: string, gpu: any }[] | null} asked @param {any} error */
    const replayFailed = (asked, error)=>{
        snapshotsLost(asked, error);
        failure(error);
    };
    /**
     * What a played frame's snapshots read handed to the page.
     *
     * @param {{ id: string, gpu: any }[] | null} asked @param {any} shots
     */
    const handSnapshots = (asked, shots)=>{
        if (!asked || !Array.isArray(shots))
        {
            return;
        }
        asked.forEach((one, index)=>{
            if (!shots[index])
            {
                notRead(one.id, 'the GPU gave nothing back');
                return;
            }
            liveDump?.snapped?.(one.id, { ...shots[index], format: one.gpu.format });
        });
    };

    /**
     * A colour target there is none of (D3DFMT NULL), by the size a pass takes from it.
     *
     * @param {number} width @param {number} height
     */
    const noTarget = (width, height)=>({ width, height, label: 'none', format: undefined,
        texture: null, view: null });

    /**
     * Whether nothing a draw does can be seen: no colour target, and no depth buffer beside it.
     *
     * @param {RenderModel} model
     */
    const drawsNowhere = model=>!model.depthStencil && !model.extraTargets?.length
        && surfaceFor(model.renderTarget).view === null;

    /**
     * The one backend texture behind a d3d8 surface, made on first use.
     *
     * A texture's level is a view of the texture's own backend texture: a
     * program draws into `GetSurfaceLevel(n)` and samples the texture, and
     * both have to name the same pixels. Whatever the surface is, its guest
     * bytes are uploaded first if they are newer than what the GPU holds.
     *
     * @param {any} surface a d3d8 surface
     */
    const surfaceFor = surface=>{
        const record = textures.get(surface);
        if (record && FORMAT_INFO[record.format]?.driver === 'NULL')
        {
            const level = surfaceLevels.get(surface) ?? 0;
            return (record.none ??= [])[level] ??= noTarget(levelExtent(record.width, level),
                levelExtent(record.height, level));
        }
        if (record)
        {
            uploadIfDirty(record.texture);
            // A pass attaches one level, and the texture's own view spans
            // them all: even level zero of a chained texture goes through a
            // view of that level alone.
            const level = surfaceLevels.get(surface) ?? 0;
            const face = surfaceFaces.get(surface) ?? 0;
            return level === 0 && record.gpuLevels === 1 && record.faces === 1
                ? record.gpu
                : levelSurfaceOf(record, level, face);
        }
        // A hit is the per-draw case, twice per draw; the description is
        // for making the texture and for a flush, and neither is the common
        // path.
        let made = surfaces.get(surface);
        if (!made)
        {
            const desc = describe(surface);
            const info = FORMAT_INFO[desc.Format];
            if (!info)
            {
                throw new Error(`a ${desc.Width}x${desc.Height} surface of format ${desc.Format}`
                    + ' has no GPU format');
            }
            const depth = info.depth;
            if (info.driver === 'NULL')
            {
                made = noTarget(desc.Width, desc.Height);
                surfaces.set(surface, made);
                return made;
            }
            // ASTC's blocks are a texture's alone: whether DXT1's fourth colour comes is not known.
            const format = gpuFormatOf(desc.Format, desc.Width, desc.Height,
                compressedTextures === true, float32);
            made = backend.createSurface({
                width: desc.Width,
                height: desc.Height,
                format,
                viewFormats: depth ? [] : srgbViewFormats(format),
                label: depth ? 'depth' : 'target',
                ...narrowed(desc.Format),
                // A colour target is copied into as well as out of: a program
                // that blits a decoded frame onto its target, or locks the
                // target and writes it, puts bytes into it that a draw never
                // did.
                // A depth surface is copied whole by StretchRect, and read by
                // the pass that brings its depths out (`readDepth`).
                usage: depth
                    ? TextureUsage.RENDER_ATTACHMENT | TextureUsage.TEXTURE_BINDING
                        | TextureUsage.COPY_SRC | TextureUsage.COPY_DST
                    : TextureUsage.RENDER_ATTACHMENT | TextureUsage.TEXTURE_BINDING
                        | TextureUsage.COPY_SRC | TextureUsage.COPY_DST,
            });
            surfaces.set(surface, made);
        }
        if (dirtyTargets.delete(surface))
        {
            const desc = describe(surface);
            uploadTexels(made, {
                format: made.format,
                mipLevel: 0,
                width: desc.Width,
                height: desc.Height,
            }, true, surface.base, desc.Format, surface.pitch, keepsBlocksOf(made.format));
        }
        return made;
    };

    /**
     * A part of a render target that is no texture's level, taken up now from its bytes: around it
     * those hold nothing, what was drawn there being the GPU's alone.
     *
     * @param {any} surface @param {import('../d3d9/resources.js').SurfaceDesc} desc
     * @param {{ left: number, top: number, right: number, bottom: number }} part
     */
    const targetPart = (surface, desc, { left, top, right, bottom })=>{
        if (FORMAT_INFO[desc.Format].driver)
        {
            return;
        }
        try
        {
            sendFilled();
            const made = surfaceFor(surface);
            const pitch = surface.pitch ?? surfacePitch(desc.Format, desc.Width);
            uploadTexels(made, { format: made.format, mipLevel: 0, width: right - left,
                height: bottom - top, x: left, y: top }, true, surface.base + top * pitch
                + left * FORMAT_INFO[desc.Format].bytesPerPixel, desc.Format, pitch);
        }
        catch (e){
            failure(e);
        }
    };

    /** The GPU copy each offscreen plain surface a stretch drew from was given. */
    const plainSurfaces = new WeakMap();

    /**
     * An offscreen plain surface on the GPU, for a stretch to draw from. Its
     * pixels are its guest bytes and nothing else: each stretch takes up what
     * they hold then, in the frame's order. Null for a format the GPU takes up
     * no copy of (a depth, a four-character code).
     *
     * @param {any} surface
     * @returns {any}
     */
    const plainSurfaceFor = surface=>{
        const desc = describe(surface);
        const info = FORMAT_INFO[desc.Format];
        if (!info || info.depth || (!info.wide && !TEXEL_EXPANSION[desc.Format]
            && !isCompressed(desc.Format)))
        {
            return null;
        }
        let made = plainSurfaces.get(surface);
        if (!made)
        {
            made = backend.createSurface({
                width: desc.Width,
                height: desc.Height,
                format: gpuFormatOf(desc.Format, desc.Width, desc.Height, false, float32),
                label: 'plain',
                ...narrowed(desc.Format),
                usage: TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST,
            });
            plainSurfaces.set(surface, made);
        }
        uploadTexels(made, {
            format: made.format,
            mipLevel: 0,
            width: desc.Width,
            height: desc.Height,
        }, true, surface.base, desc.Format, surface.pitch);
        return made;
    };

    /**
     * A volume texture's levels, taken into care as a texture's surfaces are:
     * each unlock, through the texture or through the level, marks that
     * level for upload unless a managed texture keeps its copy, AddDirtyBox
     * marks them all, and a level handed out is known by what it is a level
     * of, so a copy into it marks it too.
     *
     * @param {any} texture @param {any} entry
     * @param {(level: number) => void} soiled
     * @param {(volume: any) => boolean} keepsCopy
     */
    const trackVolumeLevels = (texture, entry, soiled, keepsCopy)=>{
        const volumeLevel = texture.GetVolumeLevel;
        const unlockBox = texture.UnlockBox;
        const addDirtyBox = texture.AddDirtyBox;
        texture.UnlockBox = (/** @type {number} */ level)=>{
            /** @type {{ volume?: any }} */
            const held = {};
            const keeps = volumeLevel(level, held) === D3D_OK && keepsCopy(held.volume);
            held.volume?.release();
            const hr = unlockBox(level);
            if (hr === D3D_OK && !keeps)
            {
                soiled(level);
            }
            return hr;
        };
        texture.AddDirtyBox = (/** @type {any} */ box)=>{
            const hr = addDirtyBox(box);
            if (hr === D3D_OK)
            {
                for (let level = 0; level < entry.levels; level++)
                {
                    soiled(level);
                }
            }
            return hr;
        };
        const hooked = new WeakSet();
        /** @param {number} level @param {{ volume?: any }} out */
        texture.GetVolumeLevel = (level, out)=>{
            const hr = volumeLevel(level, out);
            const volume = hr === D3D_OK ? out.volume : null;
            if (volume && !hooked.has(volume))
            {
                hooked.add(volume);
                textures.set(volume, entry);
                surfaceLevels.set(volume, level);
                const unlockVolume = volume.UnlockBox;
                volume.UnlockBox = ()=>{
                    const keeps = keepsCopy(volume);
                    const unlocked = unlockVolume();
                    if (unlocked === D3D_OK && !keeps)
                    {
                        soiled(level);
                    }
                    return unlocked;
                };
            }
            return hr;
        };
        /** @type {{ volume?: any }} */
        const top = {};
        if (texture.GetVolumeLevel(0, top) === D3D_OK)
        {
            top.volume.release();
            entry.base = top.volume.base;
            // The top level's: each lies by itself, and one lower is read at the draw to come.
            entry.bytes = top.volume.slicePitch * levelExtent(entry.depth, 0);
        }
    };

    /**
     * A level above the top, or a face of a cube, as a target: the same
     * backend texture through a view of that level of that face alone.
     *
     * @param {any} record @param {number} level @param {number} [face]
     */
    const levelSurfaceOf = (record, level, face = 0)=>{
        const views = record.levelSurfaces ??= new Map();
        const key = face * record.gpuLevels + level;
        let made = views.get(key);
        if (!made)
        {
            const label = `texture:${record.id}:${face > 0 ? `${face}:` : ''}${level}`;
            made = {
                texture: record.gpu.texture,
                view: record.gpu.texture.createView({
                    label, dimension: '2d', baseMipLevel: level, mipLevelCount: 1,
                    baseArrayLayer: face, arrayLayerCount: 1,
                }),
                width: levelExtent(record.width, level),
                height: levelExtent(record.height, level),
                format: record.gpu.format,
                mipLevelCount: 1,
                layers: 1,
                label,
                mipLevel: level,
                layer: face,
            };
            views.set(key, made);
        }
        return made;
    };

    /**
     * Whether a surface's pixels are the GPU's to give: a render target, or a
     * level of a texture, which has a backend texture whichever way it is
     * reached. An offscreen plain surface lives in guest memory and nowhere
     * else, and a depth surface is never copied.
     *
     * @param {any} surface a d3d8 surface
     */
    const onGpu = surface=>{
        const desc = describe(surface);
        return !FORMAT_INFO[desc.Format].depth
            && (textures.has(surface) || (desc.Usage & D3DUSAGE.RENDERTARGET) !== 0);
    };

    /**
     * One level's texels onto the GPU.
     *
     * A level only the guest writes goes straight to the queue, which orders
     * it before the frame's command buffer: enough, and the cheapest path. A
     * level the GPU also writes -- a render-target texture, a level a copy
     * has landed in -- needs its upload in command order, or a frame that
     * clears the level and then blits into it would be replayed as the blit
     * and then the clear; that upload is a frame command, replayed through
     * the staged path on the frame's own encoder.
     *
     * @param {any} surface a backend surface
     * @param {import('./frame-commands.js').Upload} upload  read here, and not kept
     * @param {boolean} ordered @param {number} address @param {number} format
     * @param {number} [pitch] @param {boolean} [keepsBlocks] @param {any} [inspect]
     */
    const uploadTexels = (surface, upload, ordered, address, format, pitch,
        keepsBlocks = false, inspect = null)=>
    {
        const { width, height, mipLevel } = upload;
        const blocks = upload.format === ASTC_BLOCKS ? S3TC_OF[format] : undefined;
        const depth = upload.depth ?? 0;
        const rows = height * (depth || 1);
        const info = FORMAT_INFO[format];
        const wide = info.wide;
        const native = format === D3DFMT.A8R8G8B8 || format === D3DFMT.Q8W8V8U8
            || !!(wide && !wide.luminance && (wide.stored === 'half'
                || (float32 && wide.stored === 'float')));
        const output = native ? info.bytesPerPixel : wide ? keptChannels(wide) * 2 : 4;
        const length = keepsBlocks ? surfaceBytes(format, width, rows) : width * rows * output;
        // A dump outlives even the frame's final replay. Only a captured top level
        // has an independent owner, shared with the upload while the cache takes it.
        const capture = inspect !== null && dumpDraws && mipLevel === 0;
        const save = capture && (uploaded.has(inspect.id) || uploaded.size < TEXTURE_DUMP_LIMIT);
        reading.address = address;
        reading.format = format;
        reading.width = width;
        reading.height = height;
        reading.rows = rows;
        reading.pitch = pitch;
        reading.native = native;
        reading.output = output;
        reading.keepsBlocks = keepsBlocks;
        reading.mipLevel = mipLevel;
        reading.inspect = inspect;
        reading.capture = capture;
        reading.save = save;
        const dumpBytes = save ? new Uint8Array(length) : undefined;
        if (ordered)
        {
            const frame = ensureFrame();
            const key = String(++keptUploads);
            if (dumpBytes)
            {
                texelStore.put(key, readTexels(dumpBytes));
            }
            else
            {
                texelStore.fill(key, length, readTexels);
            }
            frame.texels.push(key);
            frame.bytes += length;
            frame.commands.upload(surface, upload, blocks, key);
            return;
        }
        const top = upload.y ?? 0;
        // Rows of blocks, or of texels, as they lie in guest memory.
        const deep = isCompressed(format) ? 4 : 1;
        const tight = deep === 4 ? surfaceBytes(format, width, 4) : surfacePitch(format, width);
        const stride = pitch ?? tight;
        const lies = (native && stride === width * info.bytesPerPixel)
            || (keepsBlocks && stride === tight);
        if (length <= RESERVE_BYTES || capture || depth > 0
            || (lies && texelsIn.contiguous(address, length)))
        {
            sendTexels(surface, upload, readTexels(dumpBytes), blocks, top, height);
            return;
        }
        // In bands of whole rows: a full cache has room for one where it has none for the level.
        const tall = Math.max(1, Math.floor(RESERVE_BYTES * height / length / deep)) * deep;
        for (let row = 0; row < height; row += tall)
        {
            const part = Math.min(tall, height - row);
            sendTexels(surface, upload, texelsFrom(address + row / deep * stride, format, width,
                part, pitch, native, output, keepsBlocks), blocks, top + row, part);
        }
    };
    /**
     * Where a level's texels are read: the guest's memory, or none. A device played after the
     * program went on reads no level nobody has written: the texture may be gone by then, and its
     * memory another's.
     *
     * @type {Pick<import('../../../system/port.js').Port, 'contiguous' | 'snapshot' | 'foldBytes'>}
     */
    let texelsIn = guest;
    /** The level `uploadTexels` has in hand, for `readTexels`: one at a time, read at once. */
    const reading = { address: 0, format: 0, width: 0, height: 0, rows: 0,
        pitch: /** @type {number | undefined} */ (undefined), native: false, output: 0,
        keepsBlocks: false, mipLevel: 0, inspect: /** @type {any} */ (null), capture: false,
        save: false };
    /** Its texels as the GPU takes them. @param {Uint8Array} [into] */
    const readTexels = into=>{
        const { format, width, height, inspect } = reading;
        const texels = texelsFrom(reading.address, format, width, reading.rows, reading.pitch,
            reading.native, reading.output, reading.keepsBlocks, into);
        // For a dump alone: a game that writes a small level each frame paid for every one.
        if (inspect !== null && dumpDraws && width * height <= 16)
        {
            (inspect.tails ??= {})[reading.mipLevel] = [...texels];
        }
        if (reading.capture)
        {
            inspect.census = censusOf(texels);
            if (reading.save)
            {
                uploaded.set(inspect.id, { id: inspect.id, format, width, height, texels,
                    gpu: inspect.gpu });
            }
        }
        return texels;
    };

    /**
     * What the backend is handed for an upload, filled again for each: it copies what it reads
     * before it returns.
     */
    const sending = { texture: /** @type {any} */ (null), format: '', mipLevel: 0, width: 0,
        height: 0, data: /** @type {Uint8Array | null} */ (null), origin: { x: 0, y: 0, z: 0 },
        depthOrArrayLayers: 1, blocks: /** @type {any} */ (undefined),
        staging: /** @type {boolean | undefined} */ (undefined) };
    /**
     * `tall` rows of an upload onto the queue, from row `top` of the level.
     *
     * @param {any} surface @param {import('./frame-commands.js').Upload} upload
     * @param {Uint8Array} data @param {any} blocks @param {number} top @param {number} tall
     * @param {boolean} [staging]  through a staging buffer whatever the format
     */
    const sendTexels = (surface, upload, data, blocks, top, tall, staging = undefined)=>{
        sending.texture = surface.texture;
        sending.format = upload.format;
        sending.mipLevel = upload.mipLevel;
        sending.width = upload.width;
        sending.height = tall;
        sending.data = data;
        sending.origin.x = upload.x ?? 0;
        sending.origin.y = top;
        sending.origin.z = upload.layer ?? 0;
        sending.depthOrArrayLayers = upload.depth || 1;
        sending.blocks = blocks;
        sending.staging = staging;
        backend.uploadTexture(sending);
        sending.texture = sending.data = null;
    };

    /**
     * What decodes blocks into `out`, given them and the first one's number.
     *
     * @param {number} format @param {number} width @param {number} rows @param {Uint8Array} out
     */
    const blocksInto = (format, width, rows, out)=>(format === D3DFMT.ATI1
        || format === D3DFMT.ATI2 ? atiBlocks(format, width, rows, out)
        : createS3tcDecoder(S3TC_OF[format], width, rows, out, 'bgra').take);

    /**
     * A direct queue upload may use a contiguous guest window. A queued
     * command needs its own pixels. In either case widen or decode disjoint
     * runs directly into the final texels, leaving row padding behind.
     *
     * @param {number} address @param {number} format
     * @param {number} width @param {number} rows
     * @param {number | undefined} pitch @param {boolean} native
     * @param {number} output @param {boolean} keepsBlocks @param {Uint8Array} [into]
     */
    const texelsFrom = (address, format, width, rows, pitch, native, output, keepsBlocks,
        into)=>
    {
        const info = FORMAT_INFO[format];
        if (isCompressed(format))
        {
            const size = surfaceBytes(format, width, rows);
            const across = surfaceBytes(format, width, 4);
            if (pitch !== undefined && pitch !== across)
            {
                // A part of an image, its rows of blocks apart: one after another first.
                const down = size / across;
                const packed = keepsBlocks && into ? into : rooms.rows.bytes(size);
                packRows(address, texelsIn.contiguous(address, (down - 1) * pitch + across),
                    packed, across, pitch, down);
                if (keepsBlocks)
                {
                    return packed;
                }
                const out = into ?? rooms.decoded.bytes(width * rows * 4);
                blocksInto(format, width, rows, out)(packed, 0);
                return out;
            }
            if (keepsBlocks)
            {
                const direct = into ? null : texelsIn.contiguous(address, size);
                if (direct)
                {
                    return direct;
                }
                return texelsIn.snapshot(address, size, into ?? rooms.rows.bytes(size));
            }
            const out = into ?? rooms.decoded.bytes(width * rows * 4);
            const take = blocksInto(format, width, rows, out);
            const block = /** @type {number} */ (info.blockBytes);
            visitRecords(texelsIn.foldBytes, address, size / block, block, take);
            return out;
        }
        const { bytesPerPixel } = info;
        const row = width * bytesPerPixel;
        const stride = pitch ?? surfacePitch(format, width);
        const span = (rows - 1) * stride + row;
        const immediate = native && !into && stride === row;
        if (immediate)
        {
            const direct = texelsIn.contiguous(address, span);
            if (direct)
            {
                return direct;
            }
        }
        const out = into ?? (native ? rooms.rows : rooms.widened).bytes(width * rows * output);
        if (native)
        {
            const whole = immediate ? null : texelsIn.contiguous(address, span);
            packRows(address, whole, out, row, stride, rows);
        }
        else
        {
            widenRows(address, texelsIn.contiguous(address, span), out, format, width, rows, stride,
                output);
        }
        return out;
    };

    /**
     * Rows as they are, without what lies between them.
     *
     * @param {number} address @param {Uint8Array | null} direct  all of them where the guest's
     *     memory holds them in one piece
     * @param {Uint8Array} out @param {number} row @param {number} stride @param {number} rows
     */
    const packRows = (address, direct, out, row, stride, rows)=>{
        if (direct)
        {
            putRows(out, 0, row, direct, 0, stride, row, rows);
            return;
        }
        const chunk = stride === row ? row * rows : row;
        const runs = stride === row ? 1 : rows;
        for (let run = 0; run < runs; run++)
        {
            texelsIn.snapshot(address + run * stride, chunk, out, run * row);
        }
    };

    /**
     * Rows widened to the texels the GPU keeps.
     *
     * @param {number} address @param {Uint8Array | null} direct @param {Uint8Array} out
     * @param {number} format @param {number} width @param {number} rows @param {number} stride
     * @param {number} output
     */
    const widenRows = (address, direct, out, format, width, rows, stride, output)=>{
        const { bytesPerPixel } = FORMAT_INFO[format];
        const row = width * bytesPerPixel;
        widening.out = out;
        widening.format = format;
        widening.texel = bytesPerPixel;
        widening.output = output;
        widening.start = 0;
        const chunk = stride === row ? row * rows : row;
        const runs = stride === row ? 1 : rows;
        for (let run = 0; run < runs; run++)
        {
            const offset = run * stride;
            if (direct)
            {
                widen(runs === 1 ? direct : direct.subarray(offset, offset + row), 0);
            }
            else
            {
                visitRecords(texelsIn.foldBytes, address + offset, chunk / bytesPerPixel,
                    bytesPerPixel, widen);
            }
            widening.start += width;
        }
        widening.out = NO_BYTES;
    };
    /** What `widen` puts a run of texels into and by, and the texel its run begins at: a closure
     * over them was made at each level sent. */
    const widening = { out: NO_BYTES, format: 0, texel: 0, output: 0, start: 0 };
    /** @param {Uint8Array} part @param {number} first */
    const widen = (part, first)=>{
        const { out, output } = widening;
        const at = (widening.start + first) * output;
        const count = part.length / widening.texel;
        const whole = at === 0 && count * output === out.length;
        expandTexels(widening.format, part, count, float32,
            whole ? out : out.subarray(at, at + count * output));
    };

    /** What the backend keeps beside the program's memory for the buffers made now. */
    const shadowsHeld = ()=>{
        const by = createHeldBy();
        for (const { kind, gpu } of madeBuffers)
        {
            const { shadow } = gpu.held;
            shadow > 0 && by.took(kind, shadow);
        }
        return by.line(false);
    };

    /** @param {any} buffer a d3d8 vertex or index buffer */
    const bufferFor = buffer=>buffers.get(buffer) ?? madeBuffer(buffer);
    /** @param {number} size @param {boolean} index @param {boolean} gpuOnly */
    const gpuBufferOf = (size, index, gpuOnly)=>backend.createDynamicBuffer({
        size,
        usage: (index ? BufferUsage.INDEX : BufferUsage.VERTEX) | BufferUsage.COPY_DST
            | dumpCopySource,
        label: index ? 'indices' : 'vertices',
        gpuOnly,
    });
    /** @param {any} buffer */
    const madeBuffer = buffer=>{
        const index = buffer.format !== undefined;
        // Bytes that are guest memory's alone: what a draw's processor reads of them it is sent
        // (`drawn.js` reportProcessorReads), and a strip's restart values are noted as they go
        // up. A buffer with no watch says of a large unlock only by comparing what changed.
        const watched = Boolean(options.watchWrites) && typeof buffer.base === 'number';
        let system = watched && inGuestAlone(buffer);
        let gpu = gpuBufferOf(buffer.length, index, system);
        if (!system && !index && watched && !gpu.roomed())
        {
            // Dynamic vertices the cache has no room to gather the writes of are sent from guest
            // memory too, in more writes: a draw is told what it reads of them all the same.
            // Not indices: the processor reads them of more draws than say so (`drawn.js`).
            backend.releaseDynamicBuffer?.(gpu);
            system = true;
            gpu = gpuBufferOf(buffer.length, index, true);
        }
        const made = {
            system,
            kind: bufferKind(buffer.pool, buffer.usage),
            gpu,
            held: null,
            /** Where such an index buffer names WebGPU's restart value, in order. @type {number[]} */
            restarts: [],
            // A managed or system-memory buffer: what Direct3D first copies
            // where the GPU reads it is the whole of its system copy.
            fresh: buffer.pool === D3DPOOL.MANAGED || buffer.pool === D3DPOOL.SYSTEMMEM,
        };
        buffers.set(buffer, made);
        madeBuffers.add(made);
        return made;
    };

    /** Where the walk of `noteRestarts` begins, in indices. */
    let restartsFrom = 0;
    /**
     * The restart values in a run of 16-bit indices, `length` bytes at `from` of `bytes`, which
     * is `at` bytes into the walk.
     *
     * @param {number[]} restarts @param {number} at @param {Uint8Array} bytes
     * @param {number} [from] @param {number} [length]
     */
    const restartIn16 = (restarts, at, bytes, from = 0, length = bytes.length)=>{
        for (let k = 0; k < length; k += 2)
        {
            if (bytes[from + k] === 0xff && bytes[from + k + 1] === 0xff)
            {
                restarts.push(restartsFrom + (at + k) / 2);
            }
        }
        return restarts;
    };
    /** The same of 32-bit ones. @type {typeof restartIn16} */
    const restartIn32 = (restarts, at, bytes, from = 0, length = bytes.length)=>{
        for (let k = 0; k < length; k += 4)
        {
            if (bytes[from + k] === 0xff && bytes[from + k + 1] === 0xff
                && bytes[from + k + 2] === 0xff && bytes[from + k + 3] === 0xff)
            {
                restarts.push(restartsFrom + (at + k) / 4);
            }
        }
        return restarts;
    };
    /**
     * The restart values among the indices of `[from, to)`, whole ones, as they go up: a strip
     * was looked through for one at every draw.
     *
     * @param {any} buffer @param {number} from @param {number} to
     */
    const noteRestarts = (buffer, from, to)=>{
        const restarts = /** @type {number[]} */ (bufferFor(buffer).restarts);
        const size = buffer.format === D3DFMT_INDEX.INDEX32 ? 4 : 2;
        let left = 0;
        for (let k = 0; k < restarts.length; k++)
        {
            const at = restarts[k] * size;
            if (at < from || at >= to)
            {
                restarts[left++] = restarts[k];
            }
        }
        const others = left;
        if (restarts.length !== left)
        {
            restarts.length = left;
        }
        restartsFrom = from / size;
        guest.foldRuns(buffer.base + from, to - from - (to - from) % size,
            size === 2 ? restartIn16 : restartIn32, restarts);
        if (others > 0 && restarts.length > others)
        {
            restarts.sort((a, b)=>a - b);
        }
    };
    /**
     * Whether an index of `[first, last)` of such a buffer is a restart value.
     *
     * @param {{ restarts: number[] }} entry @param {number} first @param {number} last
     */
    const restartsIn = (entry, first, last)=>{
        const { restarts } = entry;
        let low = 0;
        let high = restarts.length;
        while (low < high)
        {
            const middle = (low + high) >>> 1;
            if (restarts[middle] < first)
            {
                low = middle + 1;
            }
            else
            {
                high = middle;
            }
        }
        return low < restarts.length && restarts[low] < last;
    };
    /**
     * The indices of `[from, from + length)` of a buffer as its draws read them: of a managed
     * one out of guest memory, where the draw being played was sent them.
     *
     * @param {any} buffer @param {number} from @param {number} length @param {number} size
     * @param {boolean} [whole]  as `guestOrder`'s
     */
    const orderOf = (buffer, from, length, size, whole = false)=>{
        const entry = bufferFor(buffer);
        return entry.system
            ? guestOrder(new GuestSpan(guest, buffer.base + from,
                Math.max(0, Math.min(length, buffer.length - from))), size, whole)
            : indicesFrom(entry.gpu.bytes(from, length), size);
    };
    /**
     * Sends `[from, to)` of such a buffer now. The backend's lock is of what is
     * sent and no longer: a draw not yet submitted that reads any of it keeps what it read.
     *
     * @param {any} buffer @param {any} gpu @param {number} from @param {number} to
     */
    const sendSystem = (buffer, gpu, from, to)=>{
        // Whole words, straight from guest memory: no room is asked for on the way.
        const start = from & ~3;
        const end = Math.min(alignUp(to), buffer.length);
        if (buffer.format !== undefined)
        {
            noteRestarts(buffer, start, end);
        }
        gpu.replace(new GuestSpan(guest, buffer.base + start, end - start), 0, end - start,
            start, liveDump?.bufferLocks === 'rename' ? LockFlags.RENAME
                : LockFlags.NOOVERWRITE);
    };

    /**
     * A ring over one dynamic buffer, for bytes that exist only for one draw:
     * user-pointer vertices and expanded index lists. Writes go in with
     * NOOVERWRITE until the ring wraps, and the wrap is a DISCARD -- exactly the
     * contract the backend charges for, and the reason a ring rather than a
     * fresh buffer per draw.
     *
     * @param {string} label @param {number} usage @param {number} size
     */
    const ring = (label, usage, size)=>{
        // Each draw reads only what it wrote, so a wrap keeps nothing.
        let buffer = backend.createDynamicBuffer({ size, usage, label, keep: false });
        let cursor = 0;
        // A buffer nothing has read yet needs no rename to be written at zero.
        let fresh = true;
        /** Where the last write lies: a draw's binding, which `record` copies. */
        const written = { gpu: /** @type {any} */ (null), offset: 0, format: '' };
        /** The room of the next `length` bytes, locked. @param {number} length */
        const open = length=>{
            const aligned = alignUp(length);
            if (aligned > buffer.size)
            {
                backend.releaseDynamicBuffer?.(buffer);
                buffer = backend.createDynamicBuffer({ size: aligned * 2, usage, label,
                    keep: false });
                cursor = 0;
                fresh = true;
            }
            if (cursor + aligned > buffer.size)
            {
                cursor = 0;
            }
            const lock = buffer.lock(cursor, length,
                cursor === 0 && !fresh ? LockFlags.DISCARD : LockFlags.NOOVERWRITE);
            fresh = false;
            return lock;
        };
        /** It written, and where it lies. @param {number} length */
        const close = length=>{
            written.gpu = buffer.gpu;
            written.offset = cursor;
            cursor += alignUp(length);
            return written;
        };
        return {
            /**
             * The first `length` bytes of what a draw was handed, copied where they lie.
             *
             * @param {ByteData} data @param {number} length
             */
            take(data, length){
                const source = data instanceof ByteWindow ? data.source : data;
                const from = data instanceof ByteWindow ? data.from : 0;
                const lock = open(length);
                try
                {
                    putBytes(lock.bytes, lock.offset, source, from,
                        Math.min(length, data.length));
                }
                finally
                {
                    buffer.unlock(lock);
                }
                return close(length);
            },
            /**
             * Two triangles in the draw's own lock. The shared edge is
             * the top right and bottom left of the rectangle.
             * @param {{ x1: number, x2: number, y1: number, y2: number }} area
             * @param {number} z @param {number} color
             */
            clearQuad(area, z, color){
                const length = 6 * CLEAR_STRIDE;
                const lock = open(length);
                try
                {
                    for (let index = 0; index < 6; index++)
                    {
                        const at = lock.offset + index * CLEAR_STRIDE;
                        const right = index === 1 || index === 4 || index === 5;
                        const bottom = index === 2 || index === 3 || index === 5;
                        vertexWord(lock.bytes, at, floatBits(right ? area.x2 : area.x1));
                        vertexWord(lock.bytes, at + 4, floatBits(bottom ? area.y2 : area.y1));
                        vertexWord(lock.bytes, at + 8, floatBits(z));
                        vertexWord(lock.bytes, at + 12, floatBits(1));
                        vertexWord(lock.bytes, at + 16, color);
                    }
                }
                finally
                {
                    buffer.unlock(lock);
                }
                return close(length);
            },
            /**
             * A strip, a fan or a filled list as the list it draws (`putList`).
             *
             * @param {number} type @param {IndexOrder} order @param {number} fill
             */
            list(type, order, fill){
                const indexBytes = listIndexBytes(order);
                const length = listLength(type, order.length, fill);
                const lock = open(length * indexBytes);
                try
                {
                    putList(lock.bytes, lock.offset, indexBytes, type, order, fill);
                }
                finally
                {
                    buffer.unlock(lock);
                }
                written.format = indexBytes === 2 ? 'uint16' : 'uint32';
                return close(length * indexBytes);
            },
            /**
             * The vertices `order` names, one after another; zeros for one past the bytes.
             *
             * @param {ByteSource} bytes @param {IndexOrder} order @param {number} stride
             * @param {number} [base]
             */
            gather(bytes, order, stride, base = 0){
                const length = order.length * stride;
                const lock = open(length);
                try
                {
                    for (let i = 0; i < order.length; i++)
                    {
                        const at = (indexAt(order, i) - base) * stride;
                        const to = lock.offset + i * stride;
                        if (at + stride > bytes.length)
                        {
                            lock.bytes.fill(0, to, to + stride);
                        }
                        putBytes(lock.bytes, to, bytes, at, stride);
                    }
                }
                finally
                {
                    buffer.unlock(lock);
                }
                return close(length);
            },
        };
    };

    const scratchVertices = ring('scratch-vertices',
        BufferUsage.VERTEX | BufferUsage.COPY_DST | dumpCopySource, 1 << 20);
    const scratchIndices = ring('scratch-indices',
        BufferUsage.INDEX | BufferUsage.COPY_DST, 1 << 18);

    /** One sampler for each description. @param {Record<string, any>} descriptor */
    const samplerLike = descriptor=>{
        const key = Object.values(descriptor).join('|');
        const existing = samplers.get(key);
        if (existing)
        {
            return existing;
        }
        if (!createSampler)
        {
            throw new Error(
                'graphics/d3d8: a textured draw needs a sampler factory and none was supplied');
        }
        const made = createSampler({ label: `sampler:${key}`, ...descriptor });
        samplers.set(key, made);
        return made;
    };

    /**
     * The one hardware sampler. What the stage asked for is in the block; the
     * descriptor of the request is kept on the sampler for a probe.
     *
     * @param {Map<number, number>} states
     */
    const samplerFor = states=>{
        const sampler = samplerLike(HARDWARE_SAMPLER);
        // Kept on the object for a probe that wants one just like it.
        sampler.probeDescriptor = samplerDescriptorOf(states, mipsApplied);
        return sampler;
    };

    /**
     * A 1x1 texture for a stage that reads no texture but is declared to have
     * one, of the dimension it is declared with.
     *
     * @param {string} [dimension]  '2d', 'cube' or '3d'.
     */
    const placeholderView = (dimension = '2d')=>{
        let placeholder = placeholders.get(dimension);
        if (!placeholder)
        {
            placeholder = backend.createSurface({
                width: 1,
                height: 1,
                format: COLOR_FORMAT,
                label: dimension === '2d' ? 'placeholder' : `placeholder:${dimension}`,
                usage: TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST
                    | (dumpDraws ? TextureUsage.COPY_SRC : 0),
                ...(dimension === 'cube' ? { layers: 6, dimension: 'cube' } : {}),
                ...(dimension === '3d' ? { depth: 1, dimension: '3d' } : {}),
            });
            placeholders.set(dimension, placeholder);
            // An unbound sampler reads opaque black on Windows (Wine's d3d9
            // unbound_sampler_test answers 0xff000000), not a cleared texel.
            const layers = dimension === 'cube' ? 6 : 1;
            backend.uploadTexture({
                texture: placeholder.texture,
                format: COLOR_FORMAT,
                mipLevel: 0,
                width: 1,
                height: 1,
                data: new Uint8Array(4 * layers).map((_, index)=>(index % 4 === 3 ? 255 : 0)),
                ...(layers > 1 ? { depthOrArrayLayers: layers } : {}),
            });
            if (dumpDraws && dimension === '2d')
            {
                uploaded.set('placeholder', {
                    id: 'placeholder',
                    format: 0,
                    width: 1,
                    height: 1,
                    texels: new Uint8Array([0, 0, 0, 255]),
                    gpu: placeholder,
                });
            }
        }
        return placeholder.view;
    };

    /**
     * One level of a volume texture, all its slices, into the GPU's. A volume
     * is never in blocks and never drawn into, so it is widened like any
     * texture and goes up out of the frame's order.
     *
     * @param {any} record @param {number} place @param {number} level @param {number} width
     * @param {number} height @param {boolean} ordered
     */
    const uploadVolumeLevel = (record, place, level, width, height, ordered)=>{
        if (record.texture.GetVolumeLevel(level, volumeHeld) !== D3D_OK || !volumeHeld.volume)
        {
            return;
        }
        const { volume } = volumeHeld;
        volumeHeld.volume = null;
        volume.release();
        const depth = levelExtent(record.depth, level);
        // Handed over whole or not at all: not, nobody wrote it since the GPU had it.
        const has = handed?.(volume.base, volume.slicePitch * depth) ?? HANDED.ALL;
        if (has === HANDED.NONE && (early || !record.dirtyLevels.unsent(place)))
        {
            return;
        }
        record.dirtyLevels.fresh(place) || neverGiven(record, has);
        texelsIn = has === HANDED.NONE || nobodyWrote(record.dirtyLevels, place, has)
            ? NO_TEXELS : guest;
        uploadTexels(record.gpu, partOf(
            gpuFormatOf(record.format, record.width, record.height, false, float32), level, width,
            height, 0, 0, 0, levelExtent(record.depth, level)), ordered, volume.base,
        record.format);
        tookIn?.(volume.base, volume.slicePitch * depth);
        (record.written ??= new Set()).add(level);
        early && record.dirtyLevels.sent(place);
    };

    /**
     * Whether a level marked by no unlock was written by none, whatever its lock asked: the
     * zeros it was made with, not read where the memory may be somebody else's by now.
     *
     * @param {import('./dirty-levels.js').DirtyLevels} levels @param {number} place
     * @param {number} has  `HANDED`
     */
    const nobodyWrote = (levels, place, has)=>has === HANDED.NONE && levels.fresh(place)
        && levels.unsent(place);

    /** Whether what goes up is taken ahead of the draw that reads it (`takeUpAt`): what nobody
     * handed over yet is left for that draw, which its bytes go with. */
    let early = false;

    /** What a level is asked for into. */
    const volumeHeld = { volume: /** @type {any} */ (null) };

    /**
     * Whether a level to go up has a texel of DXT1's fourth colour, which ASTC's blocks have no
     * place for.
     *
     * @param {any} texture @param {any} record
     */
    const givenFourthColour = (texture, record)=>{
        const { dirtyLevels } = record;
        for (let subresource = texture.kept === false ? -1 : dirtyLevels.next(0); subresource >= 0;
            subresource = dirtyLevels.next(subresource + 1))
        {
            const level = subresource % record.levels;
            const base = texture.levelBase(Math.floor(subresource / record.levels), level);
            const held = surfaceBytes(record.format, levelExtent(record.width, level),
                levelExtent(record.height, level));
            if (!nobodyWrote(dirtyLevels, subresource, handed?.(base, held) ?? HANDED.ALL)
                && hasFourthColour(texelsFrom(base,
                    record.format, levelExtent(record.width, level),
                    levelExtent(record.height, level), undefined, false, 4, true)))
            {
                return true;
            }
        }
        return false;
    };
    /**
     * The same of one whose texels only the GPU has: drawn into the image it is kept in from now.
     *
     * @param {any} record
     */
    // cold: once a texture, on a device of ASTC.
    const redrawnDecoded = record=>{
        const from = [];
        for (let place = 0; place < record.levels * record.faces; place++)
        {
            from.push(levelSurfaceOf(record, place % record.levels,
                Math.floor(place / record.levels)));
        }
        record.gpu = null;
        record.levelSurfaces = undefined;
        record.serial = nextTextureId++;
        record.ordered = true;
        contents.raise();
        createImage(record);
        for (let place = 0; place < from.length; place++)
        {
            const level = place % record.levels;
            stretchOnto(from[place], levelSurfaceOf(record, level, Math.floor(place
                / record.levels)), { left: 0, top: 0, right: levelExtent(record.width, level),
                bottom: levelExtent(record.height, level) });
        }
    };
    /** A texture kept as texels for good: one of blocks goes, and all it held goes up again.
     * @param {any} record */
    const decodedFromNow = record=>{
        record.decoded = true;
        if (record.gpu)
        {
            retiring.push(record.gpu);
            if (record.texture.kept === false)
            {
                redrawnDecoded(record);
                return;
            }
            record.gpu = null;
            record.levelSurfaces = undefined;
            // A preparation found by the texture's number has the view of what went.
            record.serial = nextTextureId++;
            record.dirty = true;
            contents.raise();
            record.dirtyLevels.addAll();
            // The GPU has none of it: read where it lies, whatever was handed over.
            record.anew = true;
        }
    };

    /**
     * Whether each of the rows was handed over, whatever of what lies between them: a copy's are
     * told one by one.
     *
     * @param {number} start @param {number} rows @param {number} stride @param {number} across
     */
    const rowsHanded = (start, rows, stride, across)=>{
        for (let row = 0; row < rows; row++)
        {
            if (/** @type {NonNullable<typeof handed>} */ (handed)(start + row * stride, across)
                !== HANDED.ALL)
            {
                return false;
            }
        }
        return true;
    };
    /**
     * The rows of an upload that were handed over, each run of them alone. A row nobody handed
     * over, its page out on the disk, was not written since the GPU had it and stays as it is
     * there: read, it would go up as zeros.
     *
     * @param {any} record @param {import('./frame-commands.js').Upload} whole  read here
     * @param {boolean} ordered @param {number} start  its first row's
     * @param {number} stride  between rows, of blocks where it is in them
     * @param {number} across  the bytes of a row
     */
    // cold: a texture written in parts, some of its memory out on the disk
    const uploadHanded = (record, whole, ordered, start, stride, across)=>{
        const { width, height, mipLevel } = whole;
        const layer = whole.layer ?? 0;
        const left = whole.x ?? 0;
        const top = whole.y ?? 0;
        const deep = isCompressed(record.format) ? 4 : 1;
        const rows = Math.ceil(height / deep);
        const there = (/** @type {number} */ row)=>
            /** @type {NonNullable<typeof handed>} */ (handed)(start + row * stride, across)
                !== HANDED.NONE;
        for (let row = 0; row < rows;)
        {
            let end = row;
            while (end < rows && there(end))
            {
                end++;
            }
            if (end > row)
            {
                const y = row * deep;
                uploadTexels(record.gpu, partOf(record.gpu.format, mipLevel, width,
                    Math.min(end * deep, height) - y, layer, left, top + y), ordered,
                start + row * stride, record.format, deep === 4 ? undefined : stride,
                keepsBlocksOf(record.gpu.format));
            }
            row = end + 1;
        }
    };
    /**
     * Says once of a texture that the program wrote it and nothing of what it wrote came: it is
     * drawn with as zeros, and what is black for it looks like any other fault.
     *
     * @param {any} record @param {number} has  `HANDED`, of a level the GPU was never given
     */
    const neverGiven = (record, has)=>{
        if (has === HANDED.NONE && !record.saidMissing)
        {
            record.saidMissing = true;
            divergence?.('Direct3D', `${record.id} (${record.width}x${record.height}, format ${
                record.format}) was written and is drawn with, and none of it reached the`
                + ' graphics thread: it is black', 'loss');
        }
    };
    /**
     * A whole level of which not all was handed over. One the GPU was never given is the zeros it
     * was made with but for what was.
     *
     * @param {any} record @param {number} place @param {number} level @param {number} width
     * @param {number} height @param {number} face @param {boolean} ordered
     * @param {number} base @param {number} pitch
     */
    const uploadPartly = (record, place, level, width, height, face, ordered, base, pitch)=>{
        const { format } = record;
        const whole = partOf(record.gpu.format, level, width, height, face, 0, 0);
        if (record.dirtyLevels.unsent(place))
        {
            neverGiven(record, handed?.(base, isCompressed(format)
                ? surfaceBytes(format, width, height) : height * pitch) ?? HANDED.ALL);
            texelsIn = handedTexels;
            uploadTexels(record.gpu, whole, ordered, base, format, pitch,
                keepsBlocksOf(record.gpu.format));
            return;
        }
        const stride = isCompressed(format) ? surfaceBytes(format, width, 4) : pitch;
        uploadHanded(record, whole, ordered, base, stride, isCompressed(format) ? stride
            : width * (FORMAT_INFO[format]?.bytesPerPixel ?? 0));
    };

    /** A texture's own on the GPU. @param {any} record */
    const createImage = record=>{
        const format = gpuFormatOf(record.format, record.width, record.height,
            record.decoded !== true && compressedTextures, float32);
        record.gpu = backend.createSurface({
            width: record.width,
            height: record.height,
            format,
            viewFormats: srgbViewFormats(format),
            ...narrowed(record.format),
            mipLevelCount: record.gpuLevels,
            ...(record.faces === 6 ? { layers: 6, dimension: 'cube' } : {}),
            ...(record.volume ? { depth: record.depth, dimension: '3d' } : {}),
            label: record.faces === 6 ? 'cube' : record.volume ? 'volume' : 'texture',
            // Copied out of as well as into: a dumping run reads a
            // texture back to compare what the device holds against what
            // was handed to it, and a program copies a texture level into
            // a render target. A render-target texture is drawn into too.
            usage: TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST
                | TextureUsage.COPY_SRC
                | (record.ordered ? TextureUsage.RENDER_ATTACHMENT : 0),
        });
    };

    /**
     * One image's rectangle drawn over another's.
     *
     * @param {any} from @param {any} into @param {any} rect @param {any} [destRect]
     * @param {boolean} [linear]
     */
    const stretchOnto = (from, into, rect, destRect = rect, linear = false)=>{
        let pipeline = stretchPipelines.get(into.format);
        if (!pipeline)
        {
            pipeline = stretchPipeline(into.format);
            stretchPipelines.set(into.format, pipeline);
        }
        const frame = ensureFrame();
        frame.commands.stretch(from, rect, into, destRect, linear, buildFor(frame, pipeline));
    };

    /**
     * What an update brings a texture with no storage of its own, a level each, taken up from
     * where it comes from: the source is lent for this call alone.
     *
     * @param {any} record @param {number} place @param {any} move
     * @param {{ left: number, top: number, right: number, bottom: number }} part
     */
    const takeLevel = (record, place, move, part)=>{
        const level = place % record.levels;
        const face = Math.floor(place / record.levels);
        const { format, dirtyLevels } = record;
        const width = levelExtent(record.width, level);
        const height = levelExtent(record.height, level);
        const deep = isCompressed(format) ? 4 : 1;
        const left = Math.floor(part.left / deep) * deep;
        const top = Math.floor(part.top / deep) * deep;
        const across = Math.min(width, Math.ceil(part.right / deep) * deep) - left;
        const rows = Math.min(height, Math.ceil(part.bottom / deep) * deep) - top;
        if (compressedTextures === 'astc' && record.decoded !== true
            && S3TC_OF[format] === 'dxt1' && hasFourthColour(texelsFrom(move.from, format, across,
            rows, move.fromPitch, false, 4, true)))
        {
            decodedFromNow(record);
        }
        record.gpu || createImage(record);
        const gpuFormat = record.gpu.format;
        const keepsBlocks = keepsBlocksOf(gpuFormat);
        const ordered = record.ordered
            || (record.usedIn !== undefined && record.usedIn >= submittedFrames);
        const whole = across === width && rows === height;
        if (!whole && dirtyLevels.unsent(place))
        {
            // The rest of it reads as a level nobody wrote.
            texelsIn = NO_TEXELS;
            try
            {
                uploadTexels(record.gpu, partOf(gpuFormat, level, width, height, face, 0, 0),
                    ordered, 0, format, undefined, keepsBlocks);
            }
            finally
            {
                texelsIn = guest;
            }
        }
        uploadTexels(record.gpu, partOf(gpuFormat, level, across, rows, face, left, top), ordered,
            move.from, format, move.fromPitch, keepsBlocks,
            whole && face === 0 && !keepsBlocks ? record : null);
        dirtyLevels.given(place);
        level === 0 && markMips(record);
        (record.written ??= new Set()).add(level);
    };

    /**
     * The GPU texture behind a d3d8 texture, with level zero uploaded if the
     * program has written it since the last draw that read it.
     *
     * @param {any} texture
     * @param {boolean} [drawn]  a draw reads it; else it goes up ahead of one, which looks again
     */
    const uploadIfDirty = (texture, drawn = true)=>{
        const record = textures.get(texture);
        if (!record)
        {
            throw new Error('graphics/d3d8: a texture from another device was bound');
        }
        if (!record.gpu && FORMAT_INFO[record.format]?.driver === 'NULL')
        {
            // Sampled all the same, it is one empty texel: there is nothing in it to read.
            record.gpu = backend.createSurface({ width: 1, height: 1, format: COLOR_FORMAT,
                label: 'placeholder',
                usage: TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST });
            return record;
        }
        if (compressedTextures === 'astc' && record.dirtyLevels.size > 0
            && record.decoded !== true && S3TC_OF[record.format] === 'dxt1'
            && givenFourthColour(texture, record))
        {
            decodedFromNow(record);
        }
        if (!record.gpu)
        {
            createImage(record);
        }
        if (record.dirtyLevels.size > 0)
        {
            // The queue runs a direct write before any frame not yet
            // submitted, so a level that such a frame's draws already sample
            // would reach them with bytes written after they were drawn.
            // Direct3D gives each draw the texels as they stood when it was
            // made; the upload then keeps its place among the frame's
            // commands instead.
            const ordered = record.ordered
                || (record.usedIn !== undefined && record.usedIn >= submittedFrames);
            frameStats.uploads++;
            record.uploads = (record.uploads || 0) + 1;
            const gpuFormat = record.gpu.format;
            // The base level's size, not each mip's, decides the whole
            // texture's path: WebGPU already refused (and gpuFormatOf already
            // fell back) on the base alone, so every level -- mips round down
            // further still -- follows the same choice.
            const keepsBlocks = keepsBlocksOf(gpuFormat);
            const { dirtyLevels } = record;
            early = !drawn;
            try
            {
                for (let subresource = dirtyLevels.next(0); subresource >= 0;
                    subresource = dirtyLevels.next(subresource + 1))
                {
                    const level = subresource % record.levels;
                    const face = Math.floor(subresource / record.levels);
                    const width = levelExtent(record.width, level);
                    const height = levelExtent(record.height, level);
                    if (record.volume)
                    {
                        texelsIn = guest;
                        uploadVolumeLevel(record, subresource, level, width, height, ordered);
                        continue;
                    }
                    // The level's own storage, made if the program never touched
                    // it: a level it left unwritten is sampled as whatever lies
                    // there, which is what a real device does with such a level.
                    if (texture.kept === false && !dirtyLevels.unsent(subresource))
                    {
                        // Its texels are on the GPU alone, whatever the program says of them.
                        continue;
                    }
                    const base = texture.kept === false ? 0 : texture.levelBase(face, level);
                    const pitch = texture.levelPitch(level);
                    if (early && !record.anew && handed?.(base, isCompressed(record.format)
                        ? surfaceBytes(record.format, width, height) : height * pitch)
                        === HANDED.NONE)
                    {
                        continue;
                    }
                    const part = dirtyLevels.part(subresource);
                    if (part && isCompressed(record.format) && part.bottom > part.top
                        && part.bottom <= height && !dumpDraws)
                    {
                        // Its rows of blocks, whole: what lies above and below them the GPU has.
                        const top = Math.floor(part.top / 4);
                        const rows = Math.ceil(part.bottom / 4) - top;
                        const stride = surfaceBytes(record.format, width, 4);
                        const blocks = partOf(gpuFormat, level, width,
                            Math.min(rows * 4, height - top * 4), face, 0, top * 4);
                        const start = base + top * stride;
                        if (!record.anew && handed && handed(start, rows * stride) < HANDED.ALL)
                        {
                            uploadHanded(record, blocks, ordered, start, stride, stride);
                        }
                        else
                        {
                            uploadTexels(record.gpu, blocks, ordered, start, record.format,
                                undefined, keepsBlocks);
                        }
                        tookIn?.(start, rows * stride);
                        level === 0 && markMips(record);
                        (record.written ??= new Set()).add(level);
                        early && dirtyLevels.sent(subresource);
                        continue;
                    }
                    const texel = FORMAT_INFO[record.format]?.bytesPerPixel ?? 0;
                    // A rectangle's rows alone, read and widened, where all of the
                    // level is not wanted here: a dump takes the whole of it.
                    if (part && !isCompressed(record.format) && part.right > part.left
                        && part.bottom > part.top && texel > 0
                        && part.right <= width && part.bottom <= height
                        && !dumpDraws)
                    {
                        const across = part.right - part.left;
                        const rows = part.bottom - part.top;
                        const start = base + part.top * pitch + part.left * texel;
                        if (!record.anew && handed
                            && handed(start, (rows - 1) * pitch + across * texel)
                            < HANDED.ALL
                            && !rowsHanded(start, rows, pitch, across * texel))
                        {
                            uploadHanded(record, partOf(gpuFormat, level, across, rows, face,
                                part.left, part.top), ordered, start, pitch, across * texel);
                        }
                        else
                        {
                            uploadTexels(record.gpu,
                                partOf(gpuFormat, level, across, rows, face, part.left, part.top),
                                ordered, start, record.format, pitch);
                        }
                        tookIn?.(start, (rows - 1) * pitch + across * texel);
                        if (level === 0)
                        {
                            markMips(record);
                        }
                        (record.written ??= new Set()).add(level);
                        early && dirtyLevels.sent(subresource);
                        continue;
                    }
                    const bytes = isCompressed(record.format)
                        ? surfaceBytes(record.format, width, height) : height * pitch;
                    const has = record.anew || texture.kept === false ? HANDED.ALL
                        : handed?.(base, bytes) ?? HANDED.ALL;
                    texelsIn = texture.kept === false
                        || nobodyWrote(dirtyLevels, subresource, has) ? NO_TEXELS : guest;
                    if (texelsIn === guest && has < HANDED.ALL)
                    {
                        uploadPartly(record, subresource, level, width, height, face, ordered,
                            base, pitch);
                    }
                    else
                    {
                        uploadTexels(record.gpu,
                            partOf(gpuFormat, level, width, height, face, 0, 0),
                            ordered, base, record.format, pitch, keepsBlocks,
                            face === 0 && !keepsBlocks ? record : null);
                    }
                    tookIn?.(base, bytes);
                    if (level === 0)
                    {
                        markMips(record);
                    }
                    (record.written ??= new Set()).add(level);
                    early && dirtyLevels.sent(subresource);
                }
            }
            finally
            {
                texelsIn = guest;
                early = false;
            }
            record.anew = false;
            if (!drawn)
            {
                // Its first draw takes what is written until then, marked or not.
                return record.gpu;
            }
            dirtyLevels.clear();
            record.dirty = false;
        }
        record.usedIn = counters.frames;
        return record.gpu;
    };

    /**
     * The textures with bytes in a range taken up now: what was written there could not be lent,
     * and the program is held only while this is played.
     *
     * @param {number} address @param {number} length
     */
    const takeUpAt = (address, length)=>{
        // cold: only of what could not be lent.
        for (const record of roster)
        {
            if (record.dirtyLevels.size > 0 && record.base < address + length
                && record.base + record.bytes > address && !record.texture.destroyed)
            {
                try
                {
                    uploadIfDirty(record.texture, false);
                }
                catch (e){
                    // Still dirty, and tried again by the draw that samples it.
                    failure(e);
                }
            }
        }
    };
    takers?.add(takeUpAt);

    /** A level, or a rectangle of it, of a texture to go up: one record, filled again. */
    const partGiven = { format: '', mipLevel: 0, width: 0, height: 0, layer: 0, x: 0, y: 0,
        depth: 0 };
    /**
     * @param {string} format @param {number} level @param {number} width @param {number} height
     * @param {number} face @param {number} x @param {number} y
     * @param {number} [depth]  a volume level's slices
     */
    const partOf = (format, level, width, height, face, x, y, depth = 0)=>{
        partGiven.format = format;
        partGiven.mipLevel = level;
        partGiven.width = width;
        partGiven.height = height;
        partGiven.layer = face;
        partGiven.x = x;
        partGiven.y = y;
        partGiven.depth = depth;
        return partGiven;
    };

    // --- recording ---

    /** When the frame whose end on the GPU is waited for was handed over, or -1 (`askBehind`). */
    let behindSince = -1;
    const toldBehind = ()=>{
        const behind = clock() - behindSince;
        behindSince = -1;
        figures.gpuFrames++;
        figures.gpuMs += behind;
        timing.worstGpuMs = Math.max(timing.worstGpuMs, behind);
    };
    const notTold = ()=>{
        behindSince = -1;
    };
    /**
     * A build has one outcome, even when several frames arrive before it.
     * Each command reads that outcome. Only builds still in flight need a
     * place in a frame's wait.
     * @typedef {{ pending: Promise<void> | null, status: string, value: any, reason: unknown,
     *     serial: number, index: number }} Build
     */
    /** @type {WeakMap<object, Build>} */
    const builds = new WeakMap();

    /** @param {Build} build @param {Promise<any>} pipeline */
    const finishBuild = async(build, pipeline)=>{
        try
        {
            build.value = await pipeline;
            build.status = 'fulfilled';
        }
        catch (e){
            build.reason = e;
            build.status = 'rejected';
        }
        build.pending = null;
    };

    /** @param {any} frame @param {Promise<any>} pipeline */
    const buildFor = (frame, pipeline)=>{
        let build = builds.get(pipeline);
        if (!build)
        {
            build = { pending: null, status: 'pending', value: null, reason: null,
                serial: 0, index: 0 };
            builds.set(pipeline, build);
            build.pending = finishBuild(build, pipeline);
        }
        if (build.serial !== frame.arena.serial)
        {
            // Diagnostics number distinct pipelines in order of first use.
            // A later frame can start recording before this one replays.
            build.serial = frame.arena.serial;
            build.index = frame.pipelineCount++;
            if (build.pending)
            {
                (frame.pending ??= []).push(build.pending);
            }
        }
        return build;
    };

    /** Arenas of frames already replayed, for the next recording to take. @type {any[]} */
    const arenas = [];
    /** Every arena made, for their memory to go with the device. @type {any[]} */
    const madeArenas = [];
    /**
     * A frame shown: the rooms and arenas a level's load or a burst of frames left are let go
     * of. What the frames being recorded and replayed hold is in none of them.
     */
    const settleRooms = ()=>{
        passing.forEach(roomShown);
        for (let at = arenas.length - 1; at >= 0; at--)
        {
            if (++arenas[at].idle > SETTLE_FRAMES)
            {
                const [arena] = arenas.splice(at, 1);
                arena.release();
                madeArenas.splice(madeArenas.indexOf(arena), 1);
            }
        }
    };
    const madeArena = ()=>{
        const arena = Object.assign(createUniformArena(1 << 16, holds),
            { draws: /** @type {any[]} */ ([]),
                recording: /** @type {any} */ (null) });
        arena.recording = blankRecording(arena);
        madeArenas.push(arena);
        return arena;
    };
    /**
     * A frame replayed for the last time: its arena for the next recording,
     * and the texels its uploads kept in the store let go of.
     *
     * @param {any} recorded
     */
    const releaseFrame = recorded=>{
        // A draw stays in the arena. Its pipeline belongs to the backend,
        // which may evict it before another frame records as many draws.
        for (let at = 0; at < recorded.commands.length; at++)
        {
            const command = recorded.commands.items[at];
            if (command.build)
            {
                command.build = null;
            }
            if (command.check)
            {
                command.check.alternate = command.check.alternateShader = command.check.quad = null;
            }
        }
        arenas.push(recorded.arena);
        const { texels } = recorded;
        while (texels.length > 0)
        {
            texelStore.drop(texels.pop());
        }
    };

    /**
     * A frame done with, once nobody plays it again: a replay still queued reads its draws and
     * their blocks, which the next recording would write over.
     *
     * @param {any} recorded
     */
    const letGoOfFrame = recorded=>{
        if (recorded.replays > 0)
        {
            recorded.leaving = true;
            return;
        }
        releaseFrame(recorded);
    };
    /** A replay of a frame shown is over: the last lets go of one done with. @param {any} shown */
    const replayOver = shown=>{
        shown.replays--;
        if (shown.leaving && shown.replays === 0)
        {
            shown.leaving = false;
            releaseFrame(shown);
        }
    };
    /** What each frame drew, the one being recorded among them (`frame-history.js`). */
    const frameHistory = createFrameHistory(240, import.meta.BOTTLIFY_DIAGNOSTICS !== false);
    let frameStats = frameHistory.current();
    /** @param {any} surface  drawn into for the first time in the frame, or none */
    const newTarget = surface=>{
        const desc = surface ? describe(surface) : null;
        return frameStats.addTarget(surface, desc ? desc.Width : -1, desc ? desc.Height : -1);
    };
    /**
     * A draw into its target, and through which viewport: a frame drawing
     * four times as much after a small turn of the camera says by these
     * whether it drew more of the picture, a shadow map (one target drawn
     * through a viewport a cascade) or a pass of its own.
     *
     * @param {RenderModel} model
     */
    const countTarget = model=>{
        const surface = model.renderTarget;
        const into = frameStats.targetOf(surface) ?? newTarget(surface);
        into.draws++;
        const { x, y, width, height } = model.viewport.rect;
        into.through(x, y, width, height);
        return into;
    };
    /**
     * The last frame presented, in numbers only (`FrameFigures`): what a live
     * view reads once a frame, where `frameHistory` is a report's.
     *
     * @type {import('../figures.js').LastFrame}
     */
    const presentedFrame = { index: -1, draws: 0, offscreenDraws: 0, offscreenTargets: 0, clears: 0,
        clearColor: -1, viewportX: 0, viewportY: 0, viewportWidth: 0, viewportHeight: 0,
        targetWidth: 0, targetHeight: 0 };
    /** How many frames `dumpEvery` keeps the account of. */
    const DUMPS_KEPT = 120;

    /**
     * What is recorded of a frame, kept with its arena and written over by the next that takes
     * it. Its two ways to be replayed are made with it, not at every present.
     *
     * @param {any} arena
     */
    const blankRecording = arena=>{
        const recorded = {
            arena, commands: new FrameCommands(),
            pending: /** @type {Promise<any>[] | null} */ (null), pipelineCount: 0,
            pass: /** @type {any} */ (null), viewport: /** @type {any} */ (null),
            /** The rectangle last set, null where it is the viewport's.
             * @type {{ x: number, y: number, width: number, height: number } | null} */
            scissor: null,
            /** Its texels' keys in the store, and their bytes. @type {string[]} */
            texels: [], bytes: 0,
            /** The backend's count of what was let go of, as it began. */
            aside: 0,
            drawsTaken: 0, occlusion: false, cut: /** @type {number | undefined} */ (undefined),
            parked: false,
            /** Replays of it still to come, and whether it goes once they are over. */
            replays: 0, leaving: false,
            /** As it was cut: its number (-1 for one not presented), what it shows, what of it is read for a report. */
            index: 0, surface: /** @type {any} */ (null), shots: /** @type {any} */ (null),
            dump: /** @type {string[]} */ ([]), told: /** @type {any} */ (null),
            /** Its ticket (`FrameBound`), 0 for one no present recorded. */
            ticket: 0,
            replayed: ()=>replayRecorded(recorded),
        };
        return recorded;
    };
    const ensureFrame = ()=>{
        if (!recording)
        {
            const arena = arenas.pop() ?? madeArena();
            arena.reset();
            const recorded = arena.recording;
            recorded.commands.clear();
            recorded.pending = recorded.pass = recorded.viewport = recorded.scissor = null;
            recorded.surface = recorded.shots = recorded.told = null;
            recorded.pipelineCount = recorded.bytes = recorded.drawsTaken = recorded.replays = 0;
            recorded.aside = backend.frames?.aside ?? 0;
            recorded.occlusion = recorded.parked = recorded.leaving = false;
            recorded.cut = undefined;
            recording = recorded;
        }
        return recording;
    };
    /**
     * Asked before a draw, a clear or a copy records anything: a recording that holds its fill,
     * as of a program that never presents, is sent in a frame of its own that shows nothing.
     */
    const sendFilled = ()=>{
        if (recording && recording.commands.length * COMMAND_BYTES + recording.arena.bytes()
            + recording.bytes + (backend.frames?.aside ?? 0) - recording.aside > RECORDING_BYTES)
        {
            counters.filled++;
            options.filled?.(renderer.submit());
        }
    };

    /**
     * Depth surfaces of a target's own size, standing in for a depth
     * surface narrower or shorter than the target it is bound with, which
     * WebGPU cannot attach beside it. A depth surface larger than its target
     * is attached as it is, and the pass draws into a colour stand-in of the
     * depth's size (`colourStandIns`). The stand-in is per depth surface and
     * size, whose depths it keeps from pass to pass, and goes with it.
     *
     * @type {WeakMap<object, Map<string, import('../webgpu/contract.js').Surface>>}
     */
    const standInDepths = new WeakMap();
    /**
     * Colour surfaces of a depth surface's size, standing in for a target
     * smaller than the depth surface bound with it. Direct3D draws into the
     * target over the depth's top-left corner and WebGPU attaches only equal
     * sizes: the pass draws into this instead, the target's pixels copied into
     * its corner as the pass opens and back as it closes, and the depth its
     * draws test and write is the one the program bound (Wine's d3d9
     * depth_buffer_test). It holds nothing between passes, so it is any target's of its format
     * and place in the pass, and goes once no pass took it for `STAND_IN_FRAMES`: one a target
     * was a surface of the whole depth's size for each a program made.
     *
     * @type {{ made: import('../webgpu/contract.js').Surface, place: number, usedIn: number }[]}
     */
    let colourStandIns = [];
    const STAND_IN_FRAMES = 60;
    /** The pass `widened` answers with, filled anew for each: one is open at a time. */
    const throughStandIns = { command: /** @type {any} */ ({}), extra: /** @type {any[]} */ ([]) };
    /**
     * Surfaces given up by the device, destroyed once the frame being
     * recorded when they were has been replayed.
     * @type {import('../webgpu/contract.js').Surface[]}
     */
    const retiring = [];
    /** One of them, with what stands in for it. @param {any} made */
    const giveUp = made=>{
        retiring.push(made);
        standInDepths.get(made)?.forEach(standIn=>retiring.push(standIn));
    };

    /**
     * The depth attachment for the model's targets: the bound depth surface
     * when it is at least the target's size, or the target is none; a stand-in
     * of the target's size when it is smaller either way, and none when there is none.
     *
     * @param {RenderModel} model
     * @param {import('../webgpu/contract.js').Surface} target
     */
    const depthFor = (model, target)=>{
        if (!model.depthStencil)
        {
            return null;
        }
        const depth = surfaceFor(model.depthStencil);
        if ((depth.width >= target.width && depth.height >= target.height)
            || (target.view === null && !model.extraTargets?.length))
        {
            return depth;
        }
        let sizes = standInDepths.get(depth);
        if (!sizes)
        {
            sizes = new Map();
            standInDepths.set(depth, sizes);
        }
        const key = `${target.width}x${target.height}`;
        const standing = sizes.get(key);
        if (standing)
        {
            return standing;
        }
        const made = backend.createSurface({
            width: target.width,
            height: target.height,
            format: depth.format,
            label: 'depth-stand-in',
            usage: TextureUsage.RENDER_ATTACHMENT,
        });
        sizes.set(key, made);
        return made;
    };

    /**
     * The GPU surfaces of the targets bound past the first, by index less one,
     * null where none is; null for none at all. A pass's colour targets are of
     * one size: one of another size than the first is not drawn into, and says
     * so (Direct3D 9 asks the same of them).
     *
     * @param {RenderModel} model @param {any} target  The first's surface.
     * @returns {(any | null)[] | null}
     */
    const extraSurfacesOf = (model, target)=>{
        const bound = model.extraTargets;
        if (!bound || bound.length === 0)
        {
            return null;
        }
        if (sizedSurfaces.length !== bound.length)
        {
            sizedSurfaces.length = bound.length;
        }
        for (let index = 0; index < bound.length; index++)
        {
            sizedSurfaces[index] = bound[index]
                ? sizedSurfaceOf(surfaceFor(bound[index]), target, index) : null;
        }
        return sizedSurfaces;
    };
    /** What `extraSurfacesOf` answers, filled again by the next. @type {any[]} */
    const sizedSurfaces = [];
    /** @param {any} made @param {any} target @param {number} index */
    const sizedSurfaceOf = (made, target, index)=>{
        if (made.width === target.width && made.height === target.height)
        {
            return made;
        }
        const detail = `target ${index + 1}, ${made.width}x${made.height}, beside a first of`
            + ` ${target.width}x${target.height}, was not drawn into`;
        if (!unsizedTargets.has(detail))
        {
            unsizedTargets.add(detail);
            divergence?.('Direct3D', detail, 'loss');
        }
        return null;
    };
    /** What `extraSurfacesOf` said already. @type {Set<string>} */
    const unsizedTargets = new Set();

    /**
     * Direct3D 9's targets past the first that are of another size than it,
     * which a clear clears as it clears the first (Wine's d3d9
     * test_clear_different_size_surfaces) and a draw does not reach
     * (`extraSurfacesOf`): each cleared whole by a pass of its own, before the
     * first's, where the clear's areas cover it. One they cover in part is
     * not cleared, and says so.
     *
     * @param {RenderModel} model
     * @param {{ x1: number, y1: number, x2: number, y2: number }[]} areas
     * @param {number} color  D3DCOLOR
     */
    const clearOtherSizes = (model, areas, color)=>{
        const first = surfaceFor(model.renderTarget);
        for (const surface of model.extraTargets ?? [])
        {
            if (!surface)
            {
                continue;
            }
            const made = surfaceFor(surface);
            if (made.width === first.width && made.height === first.height)
            {
                continue;
            }
            if (!areas.some(area=>area.x1 <= 0 && area.y1 <= 0 && area.x2 >= made.width
                && area.y2 >= made.height))
            {
                divergence?.('Direct3D', `a clear of part of a ${made.width}x${made.height}`
                    + ' target beside a first of another size did not clear it', 'loss');
                continue;
            }
            const value = colorToFloats(color);
            const frame = ensureFrame();
            if (FORMAT_INFO[describe(surface).Format]?.alpha !== true)
            {
                value.a = 1;
            }
            frame.commands.push({ kind: 'pass', target: made, depth: null, clearColor: value });
            // The first's pass is opened again by what comes next.
            frame.pass = null;
        }
    };

    /**
     * Whether two passes' extra targets are the same.
     *
     * @param {(any | null)[] | null} a @param {(any | null)[] | null} b
     */
    const sameExtras = (a, b)=>{
        if (a === null || b === null || a.length !== b.length)
        {
            return a === b;
        }
        for (let index = 0; index < a.length; index++)
        {
            if (a[index] !== b[index])
            {
                return false;
            }
        }
        return true;
    };

    /** The levels under a target's first are to be made again. @param {any} surface */
    const drawsInto = surface=>{
        const drawnInto = surface ? textures.get(surface) : undefined;
        if (drawnInto && (surfaceLevels.get(surface) ?? 0) === 0)
        {
            markMips(drawnInto);
        }
    };

    /**
     * @param {RenderModel} model
     * @param {any} [clearColor] @param {number} [clearDepth] @param {number} [clearStencil]
     */
    const beginPass = (model, clearColor, clearDepth, clearStencil)=>{
        const frame = ensureFrame();
        const target = surfaceFor(model.renderTarget);
        drawsInto(model.renderTarget);
        model.extraTargets?.forEach(drawsInto);
        const depth = depthFor(model, target);
        const extra = extraSurfacesOf(model, target);
        const pass = frame.commands.pass();
        pass.target = target;
        pass.depth = depth;
        pass.extra = extra === null ? null : keptExtras(pass.extraKept, extra);
        pass.clearColor = pass.clearValue = undefined;
        pass.clear = clearColor !== undefined;
        if (clearColor !== undefined)
        {
            const { colour } = pass;
            colour.r = clearColor.r;
            colour.g = clearColor.g;
            colour.b = clearColor.b;
            colour.a = clearColor.a;
            pass.clearColor = pass.clearValue = colour;
        }
        pass.clearDepth = clearDepth;
        pass.clearStencil = clearStencil;
        pass.depthStencilAttachment = undefined;
        pass.readsDepth = false;
        pass.targetId = liveDump ? textures.get(model.renderTarget)?.id ?? '' : undefined;
        frame.pass = pass;
        frame.viewport = null;
        frame.scissor = null;
    };

    /** A pass's own list of them. @param {any[]} into @param {any[]} extra */
    const keptExtras = (into, extra)=>{
        if (into.length !== extra.length)
        {
            into.length = extra.length;
        }
        for (let index = 0; index < extra.length; index++)
        {
            into[index] = extra[index];
        }
        return into;
    };

    /** @param {RenderModel} model @param {boolean} readsDepth */
    const ensurePass = (model, readsDepth)=>{
        const frame = ensureFrame();
        const target = surfaceFor(model.renderTarget);
        const depth = depthFor(model, target);
        if (!frame.pass || frame.pass.target !== target || frame.pass.depth !== depth
            || frame.pass.readsDepth !== readsDepth
            || !sameExtras(frame.pass.extra, extraSurfacesOf(model, target)))
        {
            beginPass(model);
            frame.pass.readsDepth = readsDepth;
        }
        return frame;
    };

    /**
     * @typedef {{ targetFormat: any, targetHasAlpha: boolean, depthFormat: any,
     *     extraFormats?: any[] }} TargetFormats
     */
    /**
     * The formats a draw renders into. Asked several times a draw, it gives
     * the same object while the targets and their GPU surfaces are the same.
     *
     * @param {RenderModel} model
     */
    const formatsOf = model=>{
        const target = surfaceFor(model.renderTarget);
        const depth = model.depthStencil ? surfaceFor(model.depthStencil) : undefined;
        const known = lastFormats;
        if (known.formats !== null && known.renderTarget === model.renderTarget
            && known.target === target && known.depth === depth
            && known.extraTargets === model.extraTargets
            && (!model.extraTargets || model.extraTargets.length === 0))
        {
            return known.formats;
        }
        const extra = extraSurfacesOf(model, target);
        const targetHasAlpha = FORMAT_INFO[describe(model.renderTarget).Format].alpha !== false;
        known.formats = null;
        for (let at = 0; at < formatsMade.length && known.formats === null; at++)
        {
            const made = formatsMade[at];
            known.formats = made.targetFormat === target.format
                && made.targetHasAlpha === targetHasAlpha && made.depthFormat === depth?.format
                && sameFormats(made.extraFormats, extra) ? made : null;
        }
        known.renderTarget = model.renderTarget;
        known.target = target;
        known.depth = depth;
        known.extraTargets = model.extraTargets;
        return known.formats ??= makeFormats(target, targetHasAlpha, depth, extra);
    };
    /** Each made once: a game changes among a few all through a frame. @type {TargetFormats[]} */
    const formatsMade = [];
    /** What `formatsOf` was last asked of, and its answer. */
    const lastFormats = { renderTarget: /** @type {any} */ (null),
        target: /** @type {any} */ (null), depth: /** @type {any} */ (null),
        extraTargets: /** @type {any} */ (null), formats: /** @type {TargetFormats | null} */ (null) };
    /** @param {any[] | undefined} formats @param {any[] | null} extra */
    const sameFormats = (formats, extra)=>{
        const count = extra?.length ?? 0;
        if ((formats?.length ?? 0) !== count)
        {
            return false;
        }
        for (let index = 0; index < count; index++)
        {
            if (formats?.[index] !== (extra?.[index]?.format ?? null))
            {
                return false;
            }
        }
        return true;
    };
    /** @param {any} target @param {boolean} targetHasAlpha @param {any} depth @param {any[] | null} extra */
    const makeFormats = (target, targetHasAlpha, depth, extra)=>{
        /** @type {TargetFormats} */
        const made = {
            targetFormat: target.format, targetHasAlpha, depthFormat: depth?.format,
            ...extra ? { extraFormats: extra.map(surface=>surface?.format ?? null) } : {},
        };
        formatsMade.push(made);
        return made;
    };

    /** A viewport over all of 0..1 in depth, one a viewport. @type {WeakMap<object, any>} */
    const wholeDepthOf = new WeakMap();
    /**
     * The model a clear's quad is drawn through: the program's, but with its
     * viewport over all of 0..1 in depth, since a clear writes the depth it
     * was given and the viewport's range does not scale it.
     *
     * @param {RenderModel} model
     * @returns {RenderModel}
     */
    const wholeDepth = model=>{
        const { rect } = model.viewport;
        if (rect.minDepth === 0 && rect.maxDepth === 1)
        {
            return model;
        }
        let viewport = wholeDepthOf.get(model.viewport);
        if (!viewport)
        {
            viewport = { ...model.viewport, rect: { ...rect, minDepth: 0, maxDepth: 1 } };
            wholeDepthOf.set(model.viewport, viewport);
        }
        return { ...model, viewport };
    };

    /**
     * The pass for the model's targets, with the model's viewport applied.
     * Setting the viewport also sets the scissor, so anything that narrows
     * the scissor has to come after this, not before.
     *
     * @param {RenderModel} model
     * @param {boolean} [readsDepth]  The draw samples the depth buffer it is tested against.
     */
    const ensureViewport = (model, readsDepth = false)=>{
        const frame = ensurePass(model, readsDepth);
        if (frame.viewport !== model.viewport)
        {
            frame.commands.viewport(model.viewport.rect);
            frame.viewport = model.viewport;
            frame.scissor = null;
        }
        return frame;
    };

    /**
     * The scissor a draw runs under: under D3DRS_SCISSORTESTENABLE the
     * scissor rectangle cut to the viewport, otherwise the viewport's own, which
     * setting it set. Beside a depth buffer larger than the target a draw ends at the
     * target's edges, its depth too (Wine's d3d9 test_null_format). The recording
     * remembers which is in force (null for the viewport's), to set each once.
     *
     * @param {RenderModel} model
     * @param {any} frame  the recording, with the model's viewport applied
     */
    const ensureScissor = (model, frame)=>{
        const scissor = model.scissor;
        const on = scissor !== undefined
            && (model.renderStates.get(D3DRS9.SCISSORTESTENABLE) ?? 0) !== 0;
        const view = model.viewport.rect;
        const last = frame.scissor;
        const { target, depth } = frame.pass;
        const past = depth !== null && target.view !== null
            && ((depth.width > target.width && view.x + view.width > target.width)
                || (depth.height > target.height && view.y + view.height > target.height));
        if (!on && !past)
        {
            if (last !== null)
            {
                frame.scissor = null;
                frame.commands.scissor(view.x, view.y, view.width, view.height);
            }
            return;
        }
        const x = on ? Math.max(view.x, scissor.left) : view.x;
        const y = on ? Math.max(view.y, scissor.top) : view.y;
        const right = Math.min(view.x + view.width, on ? scissor.right : Infinity,
            past ? target.width : Infinity);
        const bottom = Math.min(view.y + view.height, on ? scissor.bottom : Infinity,
            past ? target.height : Infinity);
        const width = Math.max(0, right - x);
        const height = Math.max(0, bottom - y);
        // Asked at every draw, and mostly the one set: compared before anything is made.
        if (last !== null && last.x === x && last.y === y && last.width === width
            && last.height === height)
        {
            return;
        }
        frame.scissor = frame.commands.scissor(x, y, width, height);
    };

    const programs = createProgramCache({ backend });
    /**
     * A shader's translations, by the shape of the inputs it was translated
     * for; the object itself is the key, so a released shader takes its
     * translations with it.
     *
     * @type {WeakMap<object, Map<string, any>>}
     */
    const translations = new WeakMap();
    const shaderUse = createShaderUse();
    /** @type {Map<string, any>} the fixed vertex stages of hybrids, by declaration and shapes */
    const hybridStages = new Map();
    /** What has been reported once already about a program. */
    const programReports = new Set();

    /**
     * The shaders drawn with by the id a dump names them ('ps585'), for `app.debug.shader`: held
     * weakly, since one the program released would be kept with all that was made of it.
     * @type {Map<string, WeakRef<any>>}
     */
    const liveShaders = new Map();
    const shadersGone = new FinalizationRegistry((/** @type {string} */ id)=>{
        // The number may be another shader's by now.
        if (liveShaders.get(id)?.deref() === undefined)
        {
            liveShaders.delete(id);
        }
    });
    /** @param {string} id @param {any} shader */
    const nameShader = (id, shader)=>{
        if (liveShaders.get(id)?.deref() !== shader)
        {
            liveShaders.set(id, new WeakRef(shader));
            shadersGone.register(shader, id);
        }
    };
    /**
     * A drawn shader's bytecode and every translation made of it, or null.
     *
     * @param {string} id
     */
    const shaderText = id=>{
        const shader = liveShaders.get(id)?.deref();
        if (!shader)
        {
            return null;
        }
        return {
            tokens: Array.from(shader.tokens ?? []),
            translations: [...translations.get(shader) ?? new Map()].map(([tag, made])=>({
                tag, wgsl: made.text.read(), error: made.error ?? null,
            })),
        };
    };

    const shaderTexts = createShaderTexts(detail=>divergence?.('Direct3D', detail, 'loss'));
    /**
     * A shader's translation under `tag`, its WGSL as a text (`shader-text.js`). `make` is
     * asked again for the text alone, long after the draw: it is given the shader, and reads
     * nothing a later draw writes in place.
     *
     * @param {any} shader @param {string} tag @param {(shader: any) => any} make
     */
    const translationOf = (shader, tag, make)=>{
        let held = translations.get(shader);
        if (!held)
        {
            held = new Map();
            translations.set(shader, held);
        }
        let made = held.get(tag);
        if (!made)
        {
            const { wgsl, ...rest } = make(shader);
            made = { ...rest, text: shaderTexts.of(wgsl, shader, one=>make(one).wgsl) };
            held.set(tag, made);
            // 'vs' is read for its interface only and never compiled.
            if (tag !== 'vs')
            {
                shaderUse.translated(tag.startsWith('ps') ? 'pixel' : 'vertex', shader, tag);
            }
        }
        return made;
    };
    /** A vertex shader's translation for what it reads and writes: never drawn with. @param {any} shader */
    const plainTranslationOf = shader=>{
        const made = translationOf(shader, 'vs', one=>translateShader(one.read()));
        made.text.letGo();
        return made;
    };

    /**
     * @param {string} key @param {string} detail
     */
    const reportProgram = (key, detail)=>{
        if (programReports.has(key))
        {
            return;
        }
        programReports.add(key);
        divergence?.('Direct3D', detail);
    };

    /**
     * A real sampler for the program path, one per distinct state. The
     * fixed-function path samples through one hardware sampler and applies
     * the state in its own shader; a translated shader samples as it was
     * written, so the state has to be in the sampler it is given.
     *
     * @param {Map<number, number>} states
     * @param {number} [lod]  The bound texture's own level of detail.
     */
    const programSamplerFor = (states, lod = 0)=>{
        return samplerLike(samplerDescriptorOf(states, mipsApplied, lod));
    };

    /**
     * Whether a texture is a shadow map: made in a depth format, drawn into as
     * the depth buffer, and sampled as the comparison of a reference with the
     * depth it holds.
     *
     * @param {any} texture
     * @returns {boolean}
     */
    const comparedTexture = texture=>sampledAsOf(texture).compared;
    /**
     * Whether a texture is a depth buffer whose depth is read as it is (D3DFMT INTZ).
     *
     * @param {any} texture
     * @returns {boolean}
     */
    const depthReadTexture = texture=>sampledAsOf(texture).depthRead;
    const { samplingOf } = createSamplings({ sampledAsOf,
        keeps: keepStates && options.keepSampled !== false });

    /**
     * The sampler of a depth read as it is: the stage's addressing and no filter, which WebGPU
     * gives no depth; one asked for is said.
     *
     * @param {Map<number, number>} states
     */
    const depthSamplerFor = states=>{
        const { addressModeU, addressModeV } = samplerDescriptorOf(states, false);
        if ([D3DTSS.MAGFILTER, D3DTSS.MINFILTER].some(one=>(states.get(one) ?? 0)
            > D3DTEXF.POINT))
        {
            divergence?.('Direct3D', 'a depth buffer read through a linear filter (INTZ) is'
                + ' read at one point');
        }
        return samplerLike({ addressModeU, addressModeV, magFilter: 'nearest',
            minFilter: 'nearest', mipmapFilter: 'nearest' });
    };

    /**
     * A shadow map's sampler: the stage's filter and addressing, comparing
     * the reference with what the texture holds as Direct3D 9 hardware does,
     * one where it is no further than the depth. A linear filter blends the
     * answers of the texels it reads (percentage-closer filtering).
     *
     * @param {Map<number, number>} states
     */
    const comparisonSamplerFor = states=>{
        return samplerLike({ ...samplerDescriptorOf(states, mipsApplied), compare: 'less-equal' });
    };

    /**
     * A shadow map's depth, as a sampled binding takes it: a view of the depth
     * aspect alone, which a format with stencil needs.
     *
     * @type {WeakMap<object, any>}
     */
    const depthViews = new WeakMap();
    /** @param {any} surface */
    const depthViewOf = surface=>{
        let view = depthViews.get(surface);
        if (!view)
        {
            view = surface.texture.createView({ label: `${surface.label}:depth`,
                aspect: 'depth-only' });
            depthViews.set(surface, view);
        }
        return view;
    };

    /**
     * The view a stage samples a bound texture through: a shadow map's depth
     * aspect, or the texture's own view (`sampledView`).
     *
     * @param {any} texture @param {RenderModel} model @param {number} stage
     */
    const stageViewOf = (texture, model, stage)=>{
        const surface = uploadIfDirty(texture);
        return comparedTexture(texture) || depthReadTexture(texture) ? depthViewOf(surface)
            : sampledView(surface, model, stage);
    };

    /**
     * Numbers name states for as long as the renderer lives and are never
     * reused, so a key made before a table was cleared cannot name a different
     * state after it.
     */
    let nextStateNumber = 0;

    /** A table numbering states laid out as words: equal numbers are equal words. */
    const createNumbering = ()=>createWordTable(()=>nextStateNumber++);

    /**
     * The usages a hybrid's fixed vertex stage carries through: what a pixel
     * shader can read from a fixed-function vertex, and the size a point is
     * drawn at.
     */
    const HYBRID_USAGES = new Set([0, 9, 10, 5, 3, 4]);

    /** The types of the enabled lights in their order, as a number: what shapes the vertex stage
     * the fixed function has before a pixel shader. @param {RenderModel} model */
    const lightTypesOf = model=>{
        const lights = enabledLights(model);
        let types = 1;
        for (let index = 0; index < lights.length; index++)
        {
            types = Math.imul(types, 5) + lights[index].Type | 0;
        }
        return types;
    };

    /**
     * Everything a draw through shaders needs that is not its geometry, or
     * null when no pipeline can be built for it -- counted and reported, not
     * raised, because the program has already been told the call succeeded.
     *
     * @param {RenderModel} model
     * @param {number} stride
     * @param {string} topology
     * @param {ProgramState} program
     */
    const prepareProgram = (model, stride, topology, program)=>{
        if (!program.declaration)
        {
            skip('program');
            reportProgram(`nodecl:${program.vertexId}/${program.pixelId}`,
                `a draw with shaders ${program.vertexId}/${program.pixelId} and no vertex`
                + ' declaration or FVF was not drawn');
            return null;
        }
        if (!program.pixel)
        {
            return prepareMixed(model, stride, topology, program);
        }
        const marks = marksOf(model);
        const made = marks && (marks.programmed + contents.version | 0);
        const whole = programWhole;
        // Most draws of a game change their constants and their place in the buffers alone.
        if (made !== undefined && whole.made === made && whole.stride === stride
            && whole.topology === topology && whole.srgb === srgbHonoured.value)
        {
            counters.whole.kept++;
            counters.prepared.reused++;
        }
        else if (!prepareWhole(model, stride, topology, program, made))
        {
            return null;
        }
        const prepared = throughShaders;
        const { vertex, pixel } = whole;
        const arena = ensureFrame().arena;
        // The fixed function's vertex stage reads the world, which no mark tells.
        const placed = program.vertex ? marks?.placed : undefined;
        if (!constantsStand(program.vertexConstants, vertex, keptVertex, arena, placed))
        {
            if (program.vertex)
            {
                const floats = formVertexConstants(model, program, vertex);
                if (vertex.biasRegister !== undefined)
                {
                    levelBiases(model, floats, vertex.biasRegister, D3DVERTEXTEXTURESAMPLER0);
                }
            }
            else
            {
                formHybridConstants(model, vertex);
            }
            layConstants(program.vertexConstants, vertex, keptVertex, arena, placed);
            prepared.uniforms = keptVertex.blocks[0];
        }
        const states = marks?.states.version;
        if (!constantsStand(program.pixelConstants, pixel, keptPixel, arena, states))
        {
            formPixelConstants(model, program, pixel);
            layConstants(program.pixelConstants, pixel, keptPixel, arena, states);
        }
        return prepared;
    };

    /**
     * What `prepareProgram` keeps from draw to draw while nothing it is of changes: the marks'
     * sum it was made at, and what the constants are formed by. The rest of it is
     * `throughShaders`, which another kind of draw fills for itself (`preparedThrough`).
     */
    const programWhole = { made: /** @type {number | undefined} */ (undefined), stride: 0,
        topology: '', srgb: true, contents: 0,
        vertex: /** @type {any} */ (null), pixel: /** @type {any} */ (null) };

    /**
     * A shader draw's preparation but for its constants, in `throughShaders`: false where it
     * cannot be drawn. A state may be one this frame has drawn with before - a program flips a
     * render state between draws - so the pieces are looked up by its values, as a
     * fixed-function preparation is.
     *
     * @param {RenderModel} model @param {number} stride @param {string} topology
     * @param {ProgramState} program @param {number | undefined} made  the marks' sum
     */
    const prepareWhole = (model, stride, topology, program, made)=>{
        const marks = marksOf(model);
        const whole = programWhole;
        if (whole.made !== undefined && made !== undefined
            && made - whole.made === contents.version - whole.contents)
        {
            // Nothing but a texture written: were they many, each texture would need its mark.
            counters.whole.contents++;
        }
        whole.made = undefined;
        const sampled = marks?.sampled;
        const stands = drawSampled.stands(sampled);
        const sampling = stands && drawSampled.sampling || samplingOf(model, program);
        if (stands)
        {
            counters.sampled.samplings++;
        }
        else
        {
            drawSampled.keepSampling(sampling);
        }
        const last = programPieces;
        const version = marks && (marks.programmed - marks.textures.version | 0);
        let pieces = version !== undefined && last.made !== null
            && last.version === version
            && last.stride === stride && last.topology === topology
            && last.sampling === sampling.key
            ? last.made
            : null;
        if (pieces === null)
        {
            const key = programKeyOf(model, stride, topology, program, sampling.key,
                program.vertex ? 0 : lightTypesOf(model));
            pieces = programPiecesKept.get(key) ?? null;
            if (pieces === null)
            {
                pieces = programPiecesOf(model, stride, topology, program, sampling);
                if (pieces === null)
                {
                    return false;
                }
                counters.prepared.built++;
                reportWrap(model);
                programPiecesKept.set(key, pieces);
            }
            else
            {
                counters.prepared.reused++;
                // Set, and set back between two draws, perhaps.
                counters.whole.back += version !== undefined && pieces === last.made ? 1 : 0;
            }
            last.version = version;
            last.stride = stride;
            last.topology = topology;
            last.sampling = sampling.key;
            last.made = pieces;
        }
        else
        {
            counters.prepared.reused++;
        }
        const { samplerPlan } = pieces;
        let samplerBindings = drawSampled.boundBy(samplerPlan, srgbHonoured.value, lodOf);
        if (samplerBindings !== null)
        {
            counters.sampled.lists++;
        }
        else
        {
            samplerBindings = samplerBindingsOf(model, samplerPlan);
            drawSampled.keepList(samplerBindings, samplerPlan, srgbHonoured.value, lodOf);
        }
        preparedThrough(pieces, keptVertex.blocks, keptPixel.blocks, samplerBindings);
        counters.whole.made++;
        whole.made = made;
        whole.stride = stride;
        whole.topology = topology;
        whole.srgb = srgbHonoured.value;
        whole.contents = contents.version;
        whole.vertex = pieces.vertex;
        whole.pixel = pieces.pixel;
        return true;
    };

    /**
     * The floats a pixel shader reads, formed: its file, and what the renderer adds past it.
     *
     * @param {RenderModel} model @param {ProgramState} program
     * @param {import('../d3d9/wgsl.js').TranslatedShader} pixel
     */
    const formPixelConstants = (model, program, pixel)=>{
        const floats = formConstants(program.pixelConstants, pixel, keptPixel);
        if (pixel.bumpRegister !== undefined)
        {
            bumpMatrices(model, floats, pixel.bumpRegister);
        }
        if (pixel.alphaRegister !== undefined)
        {
            floats[pixel.alphaRegister * 4] =
                ((model.renderStates.get(D3DRS.ALPHAREF) ?? 0) & 0xff) / 255;
        }
        if (pixel.biasRegister !== undefined)
        {
            levelBiases(model, floats, pixel.biasRegister, 0);
        }
    };

    /**
     * A shader draw's preparation, in the one record every such draw fills again:
     * `record` copies what its command keeps of it.
     *
     * @param {any} pieces  what the state's draws share
     * @param {UniformBlock[]} vertex @param {UniformBlock[]} pixel  its stages' constants
     * @param {any[]} bindings  its samplers'
     * @param {(any | null)[]} [sampled]
     */
    const preparedThrough = (pieces, vertex, pixel, bindings, sampled = NO_TEXTURES)=>{
        const prepared = throughShaders;
        // What it held is no draw's to come.
        programWhole.made = undefined;
        prepared.state = pieces.state;
        prepared.uniforms = vertex[0];
        prepared.stageBindings = bindings;
        prepared.fogSetting = '';
        prepared.textures = sampled;
        prepared.truncated = pieces.truncated ?? null;
        const through = prepared.program;
        through.source = pieces.source;
        through.vertexBlocks = vertex;
        through.pixelBlocks = pixel;
        through.samplerBindings = bindings;
        through.held = pieces;
        return prepared;
    };

    /**
     * The textures, views and samplers a shader draw binds, in the list every such draw of as
     * many fills again: `record` copies them into its command.
     *
     * @param {RenderModel} model @param {any[]} samplerPlan
     * @returns {any[]}
     */
    const samplerBindingsOf = (model, samplerPlan)=>{
        for (let index = 0; index < samplerPlan.length; index++)
        {
            const planned = samplerPlan[index];
            const bound = model.textures.get(planned.stage);
            // A texture of another dimension than the shader declared cannot
            // be bound to it: the sampler reads a blank one instead.
            const texture = bound && textureDimensionOf(bound) === planned.dimension
                ? bound
                : null;
            if (bound && !texture)
            {
                reportProgram(`dimension:${planned.stage}:${planned.dimension}`,
                    `sampler s${planned.stage} is declared ${planned.dimension} and a`
                    + ` ${textureDimensionOf(bound)} texture is bound there: it samples nothing`);
            }
            // A binding moves no state version, and a managed texture's own
            // level of detail is part of how it is sampled.
            const lod = lodOf(texture);
            const view = texture ? stageViewOf(texture, model, planned.stage)
                : placeholderView(planned.dimension);
            const sampler = lod === planned.lod || planned.compared
                ? planned.sampler
                : planned.byLod[lod] ??= programSamplerFor(model.stageStates(planned.stage), lod);
            boundTextures[index] = texture;
            boundViews[index] = view;
            boundSamplers[index] = sampler;
        }
        return boundBindings(programBindings, samplerPlan);
    };

    /**
     * `boundTextures`, `boundViews` and `boundSamplers` as the bindings of a plan.
     *
     * @param {any[][]} lists  the lists written over, one of each length
     * @param {any[]} samplerPlan
     * @returns {any[]}
     */
    const boundBindings = (lists, samplerPlan)=>{
        const bindings = bindingListOf(lists, samplerPlan.length);
        for (let index = 0; index < bindings.length; index++)
        {
            const planned = samplerPlan[index];
            const texture = boundTextures[index];
            const bound = bindings[index];
            bound.stage = planned.stage;
            bound.binding = planned.binding;
            bound.texture = texture;
            bound.record = texture ? textures.get(texture) : null;
            bound.view = boundViews[index];
            bound.sampler = boundSamplers[index];
            bound.placeholder = !texture;
        }
        return bindings;
    };
    /**
     * The last shader draw's bindings, and those of the last through one shader and the fixed
     * function: apart, as `drawSampled` answers with the first's while nothing changed.
     * @type {any[][]}
     */
    const programBindings = [];
    /** @type {any[][]} */
    const mixedBindings = [];
    /**
     * The constants the last draw laid, each stage's and the fixed function's block, which a
     * draw of the same bits reads again; off, every draw takes blocks of its own.
     */
    const keptVertex = keptConstants(keepConstantBlocks);
    const keptPixel = keptConstants(keepConstantBlocks);
    const keptFixed = new KeptBlock(keepConstantBlocks);
    const drawSampled = new LastSampled(options.keepSampled !== false);
    /** What `samplerBindingsOf` worked out for each planned sampler of the draw. */
    /** @type {any[]} */
    const boundTextures = [];
    /** @type {any[]} */
    const boundViews = [];
    /** @type {any[]} */
    const boundSamplers = [];

    /**
     * The last shader draw's state-dependent pieces and the state they were
     * made for; see `prepareWhole`.
     *
     * @type {{ version: number | undefined, stride: number, topology: string, sampling: string,
     *          made: any }}
     */
    const programPieces = { version: undefined, stride: 0, topology: '', sampling: '',
        made: null };

    /**
     * The pieces of the states the last frames' shader draws were made with, by
     * `programKeyOf`. They hold no texture, so one not drawn for a while stays: a level has over
     * a thousand, and let go of as they left the view they were built again as it came back.
     *
     * @type {ObjectCache<number, any>}
     */
    const programPiecesKept = new ObjectCache('pieces', { generation: PIECES_KEPT });

    /**
     * What a shader draw's pieces depend on, as a number: the device state
     * beside the textures as `stateNumberOf` names it (kept while
     * the marks of what it names hold still), the two shaders, the
     * declaration, the stride and topology, a 1.x pixel shader's texture
     * dimensions and projections, the stages' textures as `textureShapeOf`
     * has them for the fixed pixel stage, and every stream's stride and
     * frequency, which the vertex layout is read through.
     *
     * @param {RenderModel} model @param {number} stride @param {string} topology
     * @param {ProgramState} program @param {string} samplingKey @param {number} [shape]
     * @returns {number}
     */
    const programKeyOf = (model, stride, topology, program, samplingKey, shape = 0)=>{
        const marks = marksOf(model);
        const version = marks && (marks.states.version + marks.targets.version | 0);
        if (version === undefined || version !== programStateVersion)
        {
            programStateNumber = programStateNumberOf(model);
            programStateVersion = version;
        }
        const words = programWords;
        let at = 0;
        words[at++] = programStateNumber;
        words[at++] = objectSerialOf(program.vertexShader);
        words[at++] = objectSerialOf(program.pixelShader);
        words[at++] = program.declarationId;
        words[at++] = stride;
        words[at++] = topologyIdOf(topology);
        words[at++] = samplingIdOf(samplingKey);
        words[at++] = shape;
        const streams = marks?.streams.version;
        if (streams === undefined || streams !== streamsNumbered)
        {
            streamsNumber = streamsNumberOf(model);
            streamsNumbered = streams;
        }
        words[at++] = strideOf(model, 0);
        words[at++] = streamsNumber;
        return programNumbering(words, at);
    };

    /** Every stream's frequency, and the stride of each past the first. @param {RenderModel} model */
    const streamsNumberOf = model=>{
        counters.streamsNamed++;
        const words = streamWords;
        const frequencies = model.streamFrequencies;
        for (let stream = 0; stream < PROGRAM_STREAMS; stream++)
        {
            words[stream * 2] = stream === 0 ? 0 : strideOf(model, stream);
            words[stream * 2 + 1] = frequencies?.get(stream) ?? 1;
        }
        return streamNumbering(words, words.length);
    };

    /**
     * What a shader draw's pieces are built from beside the shaders, the
     * declaration, the streams and the textures: the render and stage states
     * and the targets' formats. Not the transforms, the material, the lights
     * or the viewport, which a shader draw's blocks read afresh at every draw
     * and its pieces never do: a program that sets its material before every
     * model would otherwise name the whole state again for each, and build its
     * pieces again for every material.
     *
     * @param {RenderModel} model
     * @returns {number}
     */
    const programStateNumberOf = model=>{
        const renderStates = model.renderStates;
        if (!(renderStates instanceof HashedStates))
        {
            return stateNumberOf(model, PROGRAM_PROCESSING);
        }
        const words = programStateWords;
        let at = 0;
        /** @type {HashedStates} */ (renderStates).hashInto(words, at);
        at += 2;
        for (let stage = 0; stage < STAGE_COUNT; stage++)
        {
            const states = model.stageStates(stage);
            if (!(states instanceof HashedStates))
            {
                return stateNumberOf(model, PROGRAM_PROCESSING);
            }
            /** @type {HashedStates} */ (states).hashInto(words, at);
            at += 2;
        }
        counters.statesNamed++;
        const formats = formatsOf(model);
        words[at++] = formatIdOf(formats.targetFormat);
        words[at++] = formats.targetHasAlpha ? 1 : 0;
        words[at++] = formats.depthFormat === undefined ? -1 : formatIdOf(formats.depthFormat);
        words[at++] = extraFormatsIdOf(formats.extraFormats);
        return programStateNumbering(words, at);
    };
    const programStateWords = new Int32Array(2 + STAGE_COUNT * 2 + 4);
    const programStateNumbering = createNumbering();

    /** The streams a declaration may read, as Direct3D 9 has them. */
    const PROGRAM_STREAMS = 16;
    /** A shader draw's state is named apart from any vertex format. */
    const PROGRAM_PROCESSING = Object.freeze({ fvf: 0, fixedFunctionLayout: null });
    const programWords = new Int32Array(10);
    const streamWords = new Int32Array(PROGRAM_STREAMS * 2);
    const streamNumbering = createNumbering();
    let streamsNumber = -1;
    /** The streams' version it is of. @type {number | undefined} */
    let streamsNumbered;
    const programNumbering = createNumbering();
    let programStateNumber = -1;
    /** @type {number | undefined} */
    let programStateVersion;
    /** @type {Map<string, number>} */
    const samplingIds = new Map();
    /** @param {string} key */
    const samplingIdOf = key=>{
        let id = samplingIds.get(key);
        if (id === undefined)
        {
            id = samplingIds.size;
            samplingIds.set(key, id);
        }
        return id;
    };
    /** @type {WeakMap<object, number>} */
    const objectSerials = new WeakMap();
    let nextObjectSerial = 1;
    /** @param {object | null} object  Zero for none. */
    const objectSerialOf = object=>{
        if (!object)
        {
            return 0;
        }
        let serial = objectSerials.get(object);
        if (serial === undefined)
        {
            serial = nextObjectSerial++;
            objectSerials.set(object, serial);
        }
        return serial;
    };

    /**
     * The textures a shader draw's preparation lists for a fixed stage, which
     * it has none of: one list for every such draw, read and never written.
     *
     * @type {any[]}
     */
    const NO_TEXTURES = /** @type {any[]} */ (/** @type {unknown} */ (Object.freeze([])));
    /** @returns {{ source: any, vertexBlocks: UniformBlock[], pixelBlocks: UniformBlock[],
     *     samplerBindings: any[], set: any, held: any }} */
    const blankProgram = ()=>({ source: null, vertexBlocks: [], pixelBlocks: [],
        samplerBindings: [], set: null, held: null });
    /** @type {PreparedDraw} */
    const throughShaders = { version: undefined, stride: 0, topology: '',
        state: /** @type {any} */ (null), uniforms: EMPTY_BLOCK, template: null,
        stageBindings: [], lighting: null, fogSetting: '', layout: null, textures: NO_TEXTURES,
        truncated: null, usedAt: 0, program: blankProgram() };

    /**
     * Each sampler's level-of-detail bias, into the registers a translation
     * reads them from (`biasRegister`): four samplers a register.
     *
     * @param {RenderModel} model @param {Float32Array} floats @param {number} register
     * @param {number} first  The stage the shader's s0 is: 0, or D3DVERTEXTEXTURESAMPLER0.
     */
    const levelBiases = (model, floats, register, first)=>{
        for (let index = 0; index < 16; index++)
        {
            putLodBias(floats, register * 4 + index,
                model.stageStates(first + index).get(D3DTSS.MIPMAPLODBIAS) ?? 0);
        }
    };

    /**
     * Each stage's bump matrix and luminance, into the registers a 1.x pixel
     * shader's translation reads them from.
     *
     * @param {RenderModel} model @param {Float32Array} floats @param {number} register
     */
    const bumpMatrices = (model, floats, register)=>{
        for (let stage = 0; stage < STAGE_COUNT; stage++)
        {
            const states = model.stageStates(stage);
            const read = (/** @type {number} */ state)=>bitsFloat(states.get(state) ?? 0);
            floats.set([
                read(D3DTSS.BUMPENVMAT00), read(D3DTSS.BUMPENVMAT01),
                read(D3DTSS.BUMPENVMAT10), read(D3DTSS.BUMPENVMAT11),
                read(D3DTSS.BUMPENVLSCALE), read(D3DTSS.BUMPENVLOFFSET), 0, 0,
            ], (register + stage * 2) * 4);
        }
    };

    /**
     * The translations, layout, pipeline state and samplers of a shader draw:
     * what `prepareProgram` keeps while the state holds still, or null when
     * the draw cannot be built (reported here).
     *
     * @param {RenderModel} model
     * @param {number} stride
     * @param {string} topology
     * @param {ProgramState} program
     * @param {ReturnType<typeof samplingOf>} sampling
     */
    const programPiecesOf = (model, stride, topology, program, sampling)=>{
        if (!program.declaration)
        {
            return null;
        }
        const pixelShader = /** @type {object} */ (program.pixelShader);
        // The fixed-function fog stage runs after a pixel shader below model 3,
        // so a shader-drawn surface is fogged exactly as a fixed-function one
        // is -- and this device refuses a pixel shader above model 2. Through
        // a vertex shader of the program's own, vertex fog is the amount that
        // shader writes to oFog, whatever mode is set, and table fog the
        // pixel's as ever (the translation carries both to the pixel stage).
        const fixedFog = fogOf(model, fogApplied);
        const fog = program.vertex && fixedFog.source === FOG_SOURCE.SPECULAR
            ? { ...fixedFog, source: FOG_SOURCE.VERTEX } : fixedFog;
        // Flat shading is declared on both sides of the two colour varyings,
        // so every translation of the pair is made for it.
        const flat = isFlatShaded(model);
        const normalizeNormals = (model.renderStates.get(D3DRS.NORMALIZENORMALS) ?? 0) !== 0;
        const rangeFog = fog.source === FOG_SOURCE.VERTEX
            && (model.renderStates.get(D3DRS.RANGEFOGENABLE) ?? 0) !== 0;
        const alphaFunc = (model.renderStates.get(D3DRS.ALPHATESTENABLE) ?? 0) !== 0
            ? model.renderStates.get(D3DRS.ALPHAFUNC) ?? 0 : undefined;
        // The user planes clip a vertex shader's position, and a fixed
        // vertex stage's unless its vertices are pre-transformed; where the
        // device does not clip by distances, the pixel stage discards.
        const transformed = !program.vertex && program.declaration
            .some(element=>element.Usage === D3DDECLUSAGE.POSITIONT);
        const clipping = clippingOf(model, { clipping: !transformed, clipDistances });
        const planes = clipStateOf(clipping);
        const discards = planes !== null && !planes.distances;
        // D3DRS_SRGBWRITEENABLE encodes what the shader writes into a target
        // whose format Direct3D 9 writes as sRGB, the eight-bit ones; a
        // floating-point target takes the value as it is.
        const srgbWrite = encodesSrgb(model, surfaceFor(model.renderTarget).format);
        const luminance = writesLuminance(model);
        const pixel = translationOf(pixelShader,
            `ps|fog${fog.source}/${fog.mode}${flat ? '|flat' : ''}|${sampling.pixelKey}`
                + (alphaFunc === undefined ? '' : `|a${alphaFunc}`) + (nanProbe ? '|nan' : '')
                + (srgbWrite ? '|srgb' : '') + (luminance ? '|lum' : '')
                + (rectangleBump ? '|rb' : '')
                + (discards ? `|k${planes.count}` : ''),
            shader=>translateShader(shader.read(), {
                ...(fog.source === FOG_SOURCE.NONE
                    ? {} : { fog: fog.mode, fogSource: fog.source }),
                flatColours: flat,
                stageDimensions: sampling.stageDimensions,
                projectedBy: sampling.projectedBy,
                ...(sampling.pixelOnes ? { ones: sampling.pixelOnes } : {}),
                ...(sampling.pixelVariants ? { sampling: sampling.pixelVariants } : {}),
                ...(alphaFunc === undefined ? {} : { alphaTest: alphaFunc }),
                ...(srgbWrite ? { srgbWrite } : {}),
                ...(luminance ? { luminance } : {}),
                ...(nanProbe ? { nanProbe } : {}),
                ...(rectangleBump ? { rectangleBump } : {}),
                ...(discards ? { clip: planes } : {}),
            }));
        if (liveDump)
        {
            nameShader(`ps${program.pixelId}`, pixelShader);
            if (program.vertex)
            {
                nameShader(`vs${program.vertexId}`, program.vertexShader);
            }
        }
        if (pixel.error)
        {
            skip('program');
            reportProgram(`ps:${program.pixelId}`,
                `pixel shader ${program.pixelId} was not drawn: ${pixel.error}`);
            return null;
        }
        /** @type {import('../webgpu/internal/programmable.js').DeclaredInput[]} */
        let wanted;
        if (program.vertex)
        {
            const base = plainTranslationOf(program.vertexShader);
            if (base.error)
            {
                skip('program');
                reportProgram(`vs:${program.vertexId}`,
                    `vertex shader ${program.vertexId} was not drawn: ${base.error}`);
                return null;
            }
            wanted = base.inputs;
        }
        else
        {
            // A pre-transformed vertex hands every element to the pixel
            // shader (`fixedVertexStage`).
            const pretransformed = program.declaration
                .some(element=>element.Usage === D3DDECLUSAGE.POSITIONT);
            wanted = program.declaration
                .filter(element=>pretransformed || HYBRID_USAGES.has(element.Usage))
                .map((element, index)=>({
                    location: index, usage: element.Usage, usageIndex: element.UsageIndex,
                    register: index,
                }));
        }
        const laid = vertexLayoutOf(program.declaration, wanted, stride,
            stream=>strideOf(model, stream));
        if (!laid.layout)
        {
            skip('program');
            reportProgram(`decl:${program.declarationId}`,
                `a draw through declaration ${program.declarationId} was not drawn: ${laid.error}`);
            return null;
        }
        const layout = stepped(laid.layout, model);
        const shapes = shapeKey(layout);
        // A varying the pixel stage reads and the vertex shader never writes
        // is zero, as the vertex stage's own output: a fragment input with
        // no vertex output fails the pipeline, where Direct3D reads whatever
        // was left in the register.
        const written = program.vertex
            ? plainTranslationOf(program.vertexShader)
                .outputs
            : wanted
                .filter(element=>element.usage === D3DDECLUSAGE.COLOR
                    || element.usage === D3DDECLUSAGE.TEXCOORD)
                .map(element=>varyingLocation(element.usage, element.usageIndex));
        // A coordinate set the fixed-function stages generate from the vertex
        // in camera space is written by the made vertex stage whatever the
        // declaration carries under that number, since that is what the
        // fixed function hands a pixel shader.
        const generated = program.vertex ? [] : hybridGeneration(model, pixel.reads);
        const carried = program.vertex ? [] : hybridCarried(model, pixel.reads);
        // Where the made vertex stage takes each coordinate from, which the
        // pipeline's key has to say: its state names no stage of a shader draw.
        // The fixed function lights the two colours it hands a pixel shader.
        const hybridLighting = program.vertex ? null : lightingOf(model,
            /** @type {import('../webgpu/internal/vertexformat.js').VertexLayout} */ (
                /** @type {unknown} */ ({ preTransformed: program.declaration
                    .some(element=>element.Usage === D3DDECLUSAGE.POSITIONT) })));
        const specularEnable = (model.renderStates.get(D3DRS.SPECULARENABLE) ?? 0) !== 0;
        const lightingKey = hybridLighting
            ? `|L${hybridLighting.lights.join(',')}/${hybridLighting.colorVertex ? 1 : 0}`
                + `${hybridLighting.diffuseSource}${hybridLighting.ambientSource}`
                + `${hybridLighting.specularSource}${hybridLighting.emissiveSource}`
                + `${hybridLighting.localViewer ? 'l' : ''}${specularEnable ? 's' : ''}`
            : '';
        const hybridKey = program.vertex ? '' : `|g${generated.join(',')}|c${carried.map(
            source=>(source ? `${source.set}t${source.transform}` : '')).join(',')}${lightingKey}`;
        // The fog varyings a vertex shader's translation writes itself, below.
        const fogCarried = program.vertex && fog.source !== FOG_SOURCE.NONE
            ? [varyingLocation(D3DDECLUSAGE.FOG, 0), FOG_RANGE_LOCATION] : [];
        // The clip distances' varyings, which the vertex stage writes itself.
        const clipCarried = discards ? [CLIP_LOCATION, CLIP_LOCATION + 1] : [];
        const missing = pixel.reads.filter(
            (/** @type {number} */ location)=>!written.includes(location)
                && !fogCarried.includes(location) && !clipCarried.includes(location)
                && !generated.some((mode, set)=>mode !== 0
                    && varyingLocation(D3DDECLUSAGE.TEXCOORD, set) === location)
                && !carried.some((source, set)=>source
                    && varyingLocation(D3DDECLUSAGE.TEXCOORD, set) === location));
        const points = topology === POINT_QUADS ? pointsOf(model) : null;
        const pointKey = points ? `|p${points.sprite ? 's' : ''}${points.scale ? 'd' : ''}` : '';
        const clipKey = planes ? `|k${planes.count}${planes.distances ? 'd' : 'v'}` : '';
        const vertex = program.vertex
            ? translationOf(/** @type {object} */ (program.vertexShader),
                `vs:${shapes}|w${missing.join(',')}${flat ? '|flat' : ''}|f${fog.source}`
                    + pointKey
                    + (sampling.vertexOnes ? `|o${onesKey(sampling.vertexOnes)}` : '')
                    + (sampling.vertexVariants ? `|s${variantsKey(sampling.vertexVariants)}` : '')
                    + clipKey + (tableFogOverDepth ? '|zfog' : ''),
                shader=>translateShader(shader.read(),
                    { inputs: layout.shapes, alsoWrite: missing, flatColours: flat,
                        fogSource: fog.source, ...(points ? { points } : {}),
                        ...(tableFogOverDepth ? { tableFogOverDepth } : {}),
                        ...(sampling.vertexOnes ? { ones: sampling.vertexOnes } : {}),
                        ...(sampling.vertexVariants
                            ? { sampling: sampling.vertexVariants } : {}),
                        ...(planes ? { clip: planes } : {}) }))
            : hybridStageFor(
                `${program.declarationId}|${shapes}|w${missing.join(',')}${hybridKey}`
                    + `|f${fog.source}/${fog.mode}${flat ? '|flat' : ''}`
                    + `${normalizeNormals ? '|normalize' : ''}${rangeFog ? '|range' : ''}`
                    + pointKey + clipKey + (behindEyeAlways ? '|eye' : ''),
                wanted, layout.shapes, missing, generated, fog,
                { flatColours: flat, normalizeNormals, rangeFog, ...(points ? { points } : {}),
                    ...(planes ? { clip: planes } : {}), carried,
                    ...(behindEyeAlways ? { clipsBehindEye: true } : {}),
                    ...(hybridLighting ? { lighting: hybridLighting, specularEnable } : {}) });
        if (vertex.error)
        {
            skip('program');
            reportProgram(`vs:${program.vertexId}:${program.declarationId}`,
                `vertex stage of shader ${program.vertexId} was not drawn: ${vertex.error}`);
            return null;
        }
        // A vertex shader's sampler n is D3DVERTEXTEXTURESAMPLER0 + n, bound
        // after the pixel samplers from VERTEX_SAMPLER_BINDING on.
        /** @param {any} entry @param {number} stage @param {number} binding */
        const planOf = (entry, stage, binding)=>{
            const lod = lodOf(model.textures.get(stage));
            return {
                stage,
                binding,
                dimension: samplerDimension(entry.type),
                lod,
                /** Its samplers under a texture of another level of detail, by that. */
                byLod: /** @type {any[]} */ ([]),
                compared: entry.compared === true || entry.depthValue === true,
                sampler: entry.compared === true ? comparisonSamplerFor(model.stageStates(stage))
                    : entry.depthValue === true ? depthSamplerFor(model.stageStates(stage))
                        : programSamplerFor(model.stageStates(stage), lod),
            };
        };
        const samplerPlan = [
            ...pixel.samplers.map((/** @type {any} */ entry, /** @type {number} */ at)=>
                planOf(entry, entry.index, at * 2)),
            ...(vertex.samplers ?? []).map((/** @type {any} */ entry, /** @type {number} */ at)=>
                planOf(entry, D3DVERTEXTEXTURESAMPLER0 + entry.index,
                    VERTEX_SAMPLER_BINDING + at * 2)),
        ];
        const state = {
            ...pipelineStateOf(model, {
                diverge: stateDiverge,
                fvf: 0, topology, ...formatsOf(model), stages: [], lighting: null,
                fog: fogApplied, clipping: !transformed, clipDistances,
                noPrimary: pixel.noPrimary,
                ...(pixel.targets ? { writtenTargets: pixel.targets } : {}),
            }),
            vertexShader: program.vertex ? program.vertexId : -1,
            pixelShader: program.pixelId,
        };
        return {
            pixel,
            vertex,
            samplerPlan,
            state,
            // The bytecode itself, for a frame dump to name what a draw ran.
            tokens: { vertex: /** @type {any} */ (program.vertexShader)?.tokens ?? null,
                pixel: /** @type {any} */ (pixelShader)?.tokens ?? null },
            // The recording the pipeline was asked for in, and its index there: kept with the
            // pieces, where a draw's own preparation is made for it alone.
            pipelineKey: null,
            recordedIn: 0,
            firstDraw: 0,
            source: {
                // The pipeline is cached by this and the state, neither of which
                // names what is bound: what the translations read of it -- a 1.x
                // stage's dimension and projection, the channels a read fills --
                // is said, as the translations are tagged by it, so one
                // translation pair is one pipeline.
                key: `${state.vertexShader}/${state.pixelShader}/${program.declarationId}`
                    + `/${shapes}/${stride}${streamsKey(layout)}${hybridKey}`
                    + (sampling.key === '' ? '' : `|${sampling.key}`) + (srgbWrite ? '|srgb' : ''),
                vertex, pixel, layout,
            },
        };
    };

    /**
     * A vertex shader over the fixed-function pixel stage: the shader's
     * translation as the vertex stage, and a fragment stage made from the
     * stage cascade, fog and alpha test in force, reading what the shader
     * wrote. The pipeline is the programmable one, so the cascade's block
     * travels as the pixel stage's first constant buffer and its textures
     * in the sampler group.
     *
     * @param {RenderModel} model
     * @param {number} stride
     * @param {string} topology
     * @param {ProgramState} program
     * @returns {PreparedDraw | null}
     */
    const prepareMixed = (model, stride, topology, program)=>{
        // Everything but the constants and the textures' views depends on
        // state the device versions, as a pixel shader's draw does (see
        // `prepareProgram`): a program that draws its models through one
        // shader, setting their constants and binding their textures and
        // buffers between draws, changes none of it. Which stages have a
        // texture, and of what dimension, shapes the cascade and is no
        // version's, so it is looked at on every draw.
        const version = marksOf(model)?.stated;
        const shape = textureShapeOf(model);
        const last = mixedPieces;
        let pieces = version !== undefined && last.made !== null
            && last.version === version
            && last.vertexShader === program.vertexShader
            && last.declarationId === program.declarationId
            && last.stride === stride && last.topology === topology && last.shape === shape
            ? last.made
            : null;
        if (pieces === null)
        {
            const key = programKeyOf(model, stride, topology, program, '', shape);
            pieces = mixedPiecesKept.get(key) ?? null;
            if (pieces === null)
            {
                pieces = mixedPiecesOf(model, stride, topology, program);
                if (pieces === null)
                {
                    return null;
                }
                mixedPiecesKept.set(key, pieces);
            }
            else
            {
                counters.prepared.reused++;
            }
            last.version = version;
            last.vertexShader = program.vertexShader;
            last.declarationId = program.declarationId;
            last.stride = stride;
            last.topology = topology;
            last.shape = shape;
            last.made = version === undefined ? null : pieces;
        }
        else
        {
            counters.prepared.reused++;
        }
        reportCascade(pieces);
        const plan = pieces.plan;
        const sampled = pieces.sampled;
        for (let index = 0; index < plan.length; index++)
        {
            const texture = pieces.sampling[index] ? model.textures.get(index) ?? null : null;
            sampled[index] = texture;
            boundTextures[index] = texture;
            boundViews[index] = texture ? stageViewOf(texture, model, index) : placeholderView();
            boundSamplers[index] = plan[index].sampler;
        }
        const samplerBindings = boundBindings(mixedBindings, plan);
        const arena = ensureFrame().arena;
        formVertexConstants(model, program, pieces.vertex);
        const vertexBlocks = layConstants(program.vertexConstants, pieces.vertex, keptVertex,
            arena);
        pixelUniformsOf(model, keptPixel.floats.take, mipsApplied, pieces.tail);
        const pixelBlocks = layConstants(program.pixelConstants, pieces.source.pixel, keptPixel,
            arena);
        return preparedThrough(pieces, vertexBlocks, pixelBlocks, samplerBindings, sampled);
    };

    /**
     * What `prepareMixed` keeps of a draw for its state: the vertex stage, the
     * fragment stage over the cascade, the pipeline state, which stages sample
     * and the samplers they sample with. Null, counted and reported, when the
     * draw cannot be built.
     *
     * @param {RenderModel} model
     * @param {number} stride
     * @param {string} topology
     * @param {ProgramState} program
     */
    const mixedPiecesOf = (model, stride, topology, program)=>{
        const base = plainTranslationOf(program.vertexShader);
        if (base.error)
        {
            skip('program');
            reportProgram(`vs:${program.vertexId}`,
                `vertex shader ${program.vertexId} was not drawn: ${base.error}`);
            return null;
        }
        const declaration = /** @type {readonly import('../webgpu/internal/programmable.js')
            .VertexElement[]} */ (program.declaration);
        const laid = vertexLayoutOf(declaration, base.inputs, stride,
            stream=>strideOf(model, stream));
        if (!laid.layout)
        {
            skip('program');
            reportProgram(`decl:${program.declarationId}`,
                `a draw through declaration ${program.declarationId} was not drawn: ${laid.error}`);
            return null;
        }
        const layout = stepped(laid.layout, model);
        const shapes = shapeKey(layout);
        const flat = isFlatShaded(model);
        // A sprite is every stage's coordinate, whatever the shader writes:
        // the sets the cascade samples are written, and the quad's corner
        // overwrites them.
        const points = topology === POINT_QUADS ? pointsOf(model) : null;
        const spriteSets = points?.sprite
            ? [...new Set(stageCascade(model, {
                texCoordSets: 0, attributes: [], stride, preTransformed: false, blendWeights: 0,
            }, { shaderCoordinates: true }).stages.map(stage=>varyingLocation(D3DDECLUSAGE.TEXCOORD,
                stage.texCoordIndex & COORD_SET_MASK)))]
            : [];
        const planes = clipStateOf(clippingOf(model, { clipDistances }));
        // Table fog over the depth needs the shader's z beside its oFog: the
        // translation carries both as it does for a pixel shader.
        const table = fogOf(model, fogApplied).source === FOG_SOURCE.TABLE;
        /** @type {import('../d3d9/wgsl.js').TranslatedShader} */
        const vertex = translationOf(/** @type {object} */ (program.vertexShader),
            `vs:${shapes}${flat ? '|flat' : ''}${points
                ? `|p${points.sprite ? 's' : ''}w${spriteSets.join(',')}` : ''}`
                + (planes ? `|k${planes.count}${planes.distances ? 'd' : 'v'}` : '')
                + (table ? `|f${FOG_SOURCE.TABLE}${tableFogOverDepth ? '|zfog' : ''}` : ''),
            shader=>translateShader(shader.read(),
                { inputs: layout.shapes, flatColours: flat,
                    ...(points ? { points, alsoWrite: spriteSets } : {}),
                    ...(planes ? { clip: planes } : {}),
                    ...(table ? { fogSource: FOG_SOURCE.TABLE } : {}),
                    ...(table && tableFogOverDepth ? { tableFogOverDepth } : {}) }));
        if (vertex.error)
        {
            skip('program');
            reportProgram(`vs:${program.vertexId}:${program.declarationId}`,
                `vertex stage of shader ${program.vertexId} was not drawn: ${vertex.error}`);
            return null;
        }
        // The cascade ends where the shader stopped writing coordinate sets,
        // as it ends where a vertex format stops carrying them.
        let sets = 0;
        for (const location of vertex.outputs)
        {
            if (location >= 2 && location < 10)
            {
                sets = Math.max(sets, location - 1);
            }
        }
        const cascade = stageCascade(model, {
            texCoordSets: sets, attributes: [], stride, preTransformed: false, blendWeights: 0,
        }, { shaderCoordinates: true, onesOf: onesOfTexture, comparedOf: comparedTexture });
        const state = {
            ...pipelineStateOf(model, {
                diverge: stateDiverge,
                fvf: 0, topology, ...formatsOf(model), stages: cascade.stages, lighting: null,
                fog: fogApplied, clipDistances,
            }),
            vertexShader: program.vertexId,
            pixelShader: -1,
        };
        const pixel = fixedFragmentStage(state, vertex.outputs,
            { tableOverFog: vertex.fogOver === true });
        counters.prepared.built++;
        reportWrap(model);
        return {
            // What the fragment stage's block carries past the cascade's rows.
            tail: tailOf(state),
            // What `record` asks for the pipeline by, once a frame.
            pipelineKey: null,
            recordedIn: 0,
            firstDraw: 0,
            vertex,
            state,
            truncated: cascade.truncated,
            sampling: cascade.textures.map(texture=>texture !== null),
            // The textures the draw being prepared samples, by stage.
            sampled: [],
            plan: cascade.stages.map((stage, index)=>({ stage: index, binding: index * 2,
                sampler: stage.dimension === 'shadow'
                    ? comparisonSamplerFor(model.stageStates(index))
                    : samplerFor(model.stageStates(index)) })),
            source: {
                key: `${state.vertexShader}/ffp/${program.declarationId}/${shapes}/${stride}`
                    + `${streamsKey(layout)}/${pipelineKey(state)}`,
                vertex, pixel, layout,
            },
        };
    };

    /**
     * The last mixed draw's pieces and the state they were made for; see
     * `prepareMixed`.
     *
     * @type {{ version: number | undefined, vertexShader: any, declarationId: number,
     *          stride: number, topology: string, shape: number, made: any }}
     */
    const mixedPieces = { version: undefined, vertexShader: null, declarationId: 0, stride: 0,
        topology: '', shape: 0, made: null };

    /**
     * The pieces of the states the last frames' mixed draws were made with, by
     * `programKeyOf`, kept as `programPiecesKept` is.
     *
     * @type {ObjectCache<number, any>}
     */
    const mixedPiecesKept = new ObjectCache('pieces', { generation: PIECES_KEPT });

    /** What `textureShapeOf` writes for a stage's texture, by its dimension. */
    const DIMENSION_CODES = Object.freeze({ '2d': 1, cube: 2, '3d': 3 });

    /**
     * Which stages have a texture and of what dimension, two bits a stage, and
     * above those whether its texture's green and blue are filled with one:
     * what a cascade is shaped by among the bindings. The channels filled are
     * the last ones (`sampledOnes`), alpha always among them and red never,
     * so those two bits tell every fill apart.
     *
     * @param {RenderModel} model
     * @returns {number}
     */
    const textureShapeOf = model=>{
        let shape = 0;
        for (let stage = 0; stage < STAGE_COUNT; stage++)
        {
            const texture = model.textures.get(stage);
            if (texture)
            {
                shape |= DIMENSION_CODES[textureDimensionOf(texture)] << (stage * 2);
                // A shadow map writes 1, green filled without blue, which no
                // fill is.
                shape |= (comparedTexture(texture) ? 1 : (onesOfTexture(texture) >>> 1) & 3)
                    << (STAGE_COUNT * 2 + stage * 2);
            }
        }
        return shape;
    };

    /**
     * @param {string} key
     * @param {import('../webgpu/internal/programmable.js').DeclaredInput[]} wanted
     * @param {Map<number, import('../d3d9/wgsl.js').InputShape>} shapes
     * @param {number[]} alsoWrite
     * @param {number[]} generated
     * @param {{ source: number, mode: number }} fog  See `fogOf`.
     * @param {{ flatColours: boolean, normalizeNormals: boolean, rangeFog: boolean,
     *     points?: import('../webgpu/internal/pipeline.js').PointState,
     *     clip?: import('../webgpu/internal/fixedfunction.js').ClipState,
     *     carried?: ({ set: number, transform: number } | null)[],
     *     clipsBehindEye?: boolean }} shading
     *     See `fixedVertexStage`.
     */
    const hybridStageFor = (key, wanted, shapes, alsoWrite, generated, fog, shading)=>{
        const existing = hybridStages.get(key);
        if (existing)
        {
            return existing;
        }
        const made = fixedVertexStage(wanted, shapes, alsoWrite, generated, fog.mode, fog.source,
            shading);
        hybridStages.set(key, made);
        return made;
    };

    /**
     * Per coordinate set the pixel shader reads, the generation mode of the
     * stage of that number: zero for a carried set. A pixel shader reads its
     * stages' coordinates whatever their COLOROP says, and a program that
     * draws through one has no reason to enable the stages it samples.
     *
     * @param {RenderModel} model @param {readonly number[]} reads  the pixel stage's varyings
     */
    const hybridGeneration = (model, reads)=>{
        /** @type {number[]} */
        const modes = [];
        for (let stage = 0; stage < STAGE_COUNT; stage++)
        {
            const index = model.stageStates(stage).get(D3DTSS.TEXCOORDINDEX) ?? 0;
            modes.push(reads.includes(varyingLocation(D3DDECLUSAGE.TEXCOORD, stage))
                && generates(index) ? generationOf(index) : 0);
        }
        while (modes.length > 0 && modes[modes.length - 1] === 0)
        {
            modes.pop();
        }
        return modes;
    };

    /**
     * Per coordinate set a pixel shader reads, how the fixed vertex stage
     * makes the stage of that number's coordinate: from the set the stage's
     * TEXCOORDINDEX names, or the coordinate it generates, through what its
     * transform flags ask (`coordinateTransformOf`). Null for a set the pixel shader
     * does not read. A pixel shader reads its stages' coordinates whatever
     * their COLOROP says.
     *
     * @param {RenderModel} model @param {readonly number[]} reads  the pixel stage's varyings
     */
    const hybridCarried = (model, reads)=>{
        /** @type {({ set: number, transform: number } | null)[]} */
        const carried = [];
        for (let stage = 0; stage < TRANSFORM_STAGES; stage++)
        {
            if (!reads.includes(varyingLocation(D3DDECLUSAGE.TEXCOORD, stage)))
            {
                carried.push(null);
                continue;
            }
            const states = model.stageStates(stage);
            const index = states?.get(D3DTSS.TEXCOORDINDEX) ?? 0;
            // By the flags alone: the pieces are kept by the stage states,
            // not the transforms, and a matrix never set is the identity.
            carried.push({ set: index & COORD_SET_MASK,
                transform: coordinateTransformOf(states?.get(D3DTSS.TEXTURETRANSFORMFLAGS) ?? 0) });
        }
        while (carried.length > 0 && carried[carried.length - 1] === null)
        {
            carried.pop();
        }
        return carried;
    };

    /**
     * What a vertex stage's fog runs over: its start, end and density, and whether it is
     * depth rather than w, as the projection says.
     *
     * @param {Float32Array} floats @param {number} at @param {RenderModel} model
     */
    const putFogRange = (floats, at, model)=>{
        const states = model.renderStates;
        put4(floats, at, bitsFloat(states.get(D3DRS.FOGSTART) ?? 0),
            bitsFloat(states.get(D3DRS.FOGEND) ?? 0),
            bitsFloat(states.get(D3DRS.FOGDENSITY) ?? 0),
            isAffine(transformOf(model, D3DTS.PROJECTION)) ? 1 : 0);
    };

    /**
     * The floats a vertex shader reads, formed: its file, and the viewport's
     * scale in the register past it, for the half-pixel move of its position.
     *
     * @param {RenderModel} model @param {ProgramState} program
     * @param {import('../d3d9/wgsl.js').TranslatedShader} vertex
     */
    const formVertexConstants = (model, program, vertex)=>{
        const floats = formConstants(program.vertexConstants, vertex, keptVertex);
        if (vertex.viewportRegister !== undefined)
        {
            floats.set(model.viewport.scale, vertex.viewportRegister * 4);
        }
        if (vertex.pointRegister !== undefined)
        {
            putPointLimits(floats, vertex.pointRegister * 4, model);
        }
        if (vertex.fogRegister !== undefined)
        {
            // What the fixed vertex stage reads for the same: the colour,
            // then the curve's range, as `formHybridConstants` writes them.
            // A curve the shader's oFog does not run (decisions.md A43) runs
            // over the depth, z or w as the fixed projection says, as the
            // fixed function's: a program sets a range in eye units for its
            // shader draws and leaves the projection set for its fixed ones,
            // and Windows takes w through a shader under a perspective
            // projection (Wine's d3d9 test_fog).
            putD3DColor(floats, vertex.fogRegister * 4,
                model.renderStates.get(D3DRS.FOGCOLOR) ?? 0);
            putFogRange(floats, (vertex.fogRegister + 1) * 4, model);
        }
        // The user planes, as set: a vertex shader's are in clip space.
        if (vertex.clipRegister !== undefined)
        {
            floats.set(clipPlanesOf(model, clipMaskOf(model), null, clipScratch),
                vertex.clipRegister * 4);
        }
        return floats;
    };

    /**
     * The constants a hybrid's fixed vertex stage reads: the same
     * world-view-projection the fixed-function block carries, then the
     * viewport's offset and scale, world-view and the stage transforms for a
     * generated coordinate.
     *
     * @param {RenderModel} model
     * @param {import('../d3d9/wgsl.js').TranslatedShader} vertex  The stage, for
     *     how many registers it reads and where its clip planes go.
     */
    const formHybridConstants = (model, vertex)=>{
        const floats = keptVertex.floats.form(vertex.constants * 4);
        const world = transformOf(model, D3DTS.WORLD);
        const view = transformOf(model, D3DTS.VIEW);
        const worldView = multiplyMatrices(world, view, WORLD_VIEW);
        floats.set(multiplyMatrices(worldView, transformOf(model, D3DTS.PROJECTION),
            WORLD_VIEW_PROJECTION), HYBRID_CONSTANTS.MATRIX * 4);
        floats.set(model.viewport.offset, HYBRID_CONSTANTS.VIEWPORT * 4);
        floats.set(model.viewport.scale, HYBRID_CONSTANTS.VIEWPORT * 4 + 2);
        floats.set(worldView, HYBRID_CONSTANTS.WORLD_VIEW * 4);
        if (generatesFromNormal(model, true))
        {
            floats.set(normalMatrixOf(worldView, CAMERA_NORMAL_MATRIX),
                HYBRID_CONSTANTS.CAMERA_NORMAL * 4);
        }
        const transforms = stageTransforms(model);
        for (let index = 0; index < transforms.length; index++)
        {
            floats.set(transforms[index], (HYBRID_CONSTANTS.TRANSFORMS + index * 4) * 4);
        }
        // The fog the fixed vertex stage computes and carries to a fogged
        // pixel shader: its range and colour, beside the transform it already
        // reads.
        const rs = (/** @type {string} */ name)=>model.renderStates.get(D3DRS[name]) ?? 0;
        putFogRange(floats, HYBRID_CONSTANTS.FOG * 4, model);
        putD3DColor(floats, HYBRID_CONSTANTS.FOG_COLOR * 4, rs('FOGCOLOR'));
        putPointLimits(floats, HYBRID_CONSTANTS.POINT * 4, model);
        putPointScale(floats, HYBRID_CONSTANTS.POINT_SCALE * 4, model);
        // The user planes through the world, into the vertex's own space,
        // where the stage takes their distances.
        if (vertex.clipRegister !== undefined)
        {
            floats.set(clipPlanesOf(model, clipMaskOf(model), world, clipScratch),
                vertex.clipRegister * 4);
        }
        // The lighting rows, as the fixed-function block carries the same values.
        if (vertex.lightingRegister !== undefined)
        {
            const at = vertex.lightingRegister * 4;
            floats.set(asFloats(world), at + HYBRID_LIGHTING.WORLD * 4);
            floats.set(asFloats(normalMatrixFor(model, world, NORMAL_MATRIX)),
                at + HYBRID_LIGHTING.NORMAL_MATRIX * 4);
            const material = model.material ?? NO_MATERIAL;
            const colours = at + HYBRID_LIGHTING.MATERIAL * 4;
            putColour(floats, colours, material.Diffuse);
            putColour(floats, colours + 4, material.Ambient);
            putColour(floats, colours + 8, material.Specular);
            putColour(floats, colours + 12, material.Emissive);
            putD3DColor(floats, at + HYBRID_LIGHTING.AMBIENT * 4, rs('AMBIENT'));
            const eye = (model.renderStates.get(D3DRS.LOCALVIEWER) ?? 1) === 0
                ? viewerDirection(view, EYE) : eyePosition(view, EYE);
            put4(floats, at + HYBRID_LIGHTING.EYE * 4, eye[0], eye[1], eye[2], material.Power);
            const lights = enabledLights(model);
            for (let index = 0; index < lights.length; index++)
            {
                const light = lights[index];
                packLight(floats, at + (HYBRID_LIGHTING.LIGHTS
                    + index * HYBRID_LIGHTING.LIGHT_ROWS) * 4, light);
            }
        }
    };

    /**
     * The levels of each texture a draw samples that makes its own and whose
     * top level changed, made again ahead of the draw.
     *
     * @param {any} frame @param {any} prepared
     */
    const regenerateSampled = (frame, prepared)=>{
        for (const binding of prepared.stageBindings)
        {
            const record = binding.texture ? textures.get(binding.texture) : null;
            if (!record || !staleMips.has(record) || !record.gpu)
            {
                continue;
            }
            staleMips.delete(record);
            const format = record.gpu.format;
            let pipeline = mipPipelines.get(format);
            if (!pipeline)
            {
                pipeline = mipPipeline(format);
                mipPipelines.set(format, pipeline);
            }
            const build = buildFor(frame, pipeline);
            frame.commands.push({
                kind: 'mips',
                record,
                build, pipeline: build.index,
                // D3DTEXF_POINT picks a texel of the four; every other filter
                // a program may name is made linearly.
                linear: record.texture.GetAutoGenFilterType?.() !== D3DTEXF.POINT,
            });
            counters.mipsGenerated++;
        }
    };

    /**
     * The pipeline that draws one level from the level above: a triangle over
     * the level, each pixel sampling the four texels above it at their shared
     * corner.
     *
     * @param {string} format
     */
    const mipPipeline = async format=>{
        const layout = backend.createBindGroupLayout({
            label: 'mips',
            entries: [
                { binding: 0, visibility: FRAGMENT_VISIBILITY, texture: {} },
                { binding: 1, visibility: FRAGMENT_VISIBILITY, sampler: {} },
            ],
        });
        const module = await backend.createShaderModule({ label: 'mips', code: MIP_SHADER });
        const gpu = await backend.createRenderPipelineAsync({
            label: `mips:${format}`,
            layout: backend.createPipelineLayout({ label: 'mips', bindGroupLayouts: [layout] }),
            vertex: { module, entryPoint: 'vs_main' },
            fragment: { module, entryPoint: 'fs_main', targets: [{ format }] },
            primitive: { topology: 'triangle-list' },
        });
        return { gpu, layout };
    };

    /** @type {Map<string, any>} */
    const mipSamplers = new Map();
    /** The stretch pipelines, by destination format. @type {Map<string, Promise<any>>} */
    const stretchPipelines = new Map();

    /**
     * A sampler that clamps, filtering as asked: what a level is made through and what a
     * stretch reads with.
     *
     * @param {'linear' | 'nearest'} filter
     */
    const clampedSampler = filter=>{
        let sampler = mipSamplers.get(filter);
        if (!sampler)
        {
            if (!createSampler)
            {
                throw new Error('graphics/d3d8: levels and stretches are made through a sampler,'
                    + ' and this renderer was given no way to make one');
            }
            sampler = createSampler({
                label: `mips:${filter}`, magFilter: filter, minFilter: filter,
                addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge',
            });
            mipSamplers.set(filter, sampler);
        }
        return sampler;
    };

    /**
     * The pipeline that draws a rectangle of one surface over another's, any scale.
     *
     * @param {string} format
     */
    const stretchPipeline = async format=>{
        const layout = backend.createBindGroupLayout({
            label: 'stretch',
            entries: [
                { binding: 0, visibility: FRAGMENT_VISIBILITY, texture: {} },
                { binding: 1, visibility: FRAGMENT_VISIBILITY, sampler: {} },
                { binding: 2, visibility: 1, buffer: { type: 'uniform', hasDynamicOffset: true } },
            ],
        });
        const module = await backend.createShaderModule({ label: 'stretch', code: STRETCH_SHADER });
        const gpu = await backend.createRenderPipelineAsync({
            label: `stretch:${format}`,
            layout: backend.createPipelineLayout({ label: 'stretch', bindGroupLayouts: [layout] }),
            vertex: { module, entryPoint: 'vs_main' },
            fragment: { module, entryPoint: 'fs_main', targets: [{ format }] },
            primitive: { topology: 'triangle-list' },
        });
        return { gpu, layout };
    };

    /** The frame shown last, which a frozen run shows again (`replayLast`). @type {any} */
    let lastShown = null;
    /** Whether a replay of it is on its way, so a slow GPU is not handed a queue of them. */
    let replayingLast = false;

    /**
     * Shows the last frame again with its draws past `cut` passed over (-1
     * none): with the program paused, what a picture is made of can be taken
     * apart on a picture that holds still. False when one is still on its way.
     *
     * @param {number} [cut]
     */
    const replayLast = (cut = -1)=>{
        const shown = lastShown;
        if (shown === null || replayingLast)
        {
            return false;
        }
        replayingLast = true;
        shown.replays++;
        const shotAsked = liveDump?.snapshot ? snapshotAsked(liveDump) : null;
        const played = chain.then(()=>replay(shown, shown.surface,
            shotAsked ? surfacesOf(shotAsked) : null, { cut }))
            .finally(()=>replayOver(shown))
            .then(shots=>handSnapshots(shotAsked, shots))
            .catch(error=>replayFailed(shotAsked, error)); // cold: a paused program's
        chain = played;
        // The next one only once the GPU has drawn this one: a GPU slower than
        // the timer asking for them (SwiftShader, seconds a frame) would be
        // handed replays faster than it draws them, and its queue -- and every
        // read-back and answer queued behind it -- would only grow.
        played.then(()=>backend.workDone?.()).catch(()=>{}).finally(()=>{
            replayingLast = false;
        });
        return true;
    };

    /**
     * Which draw of the last frame painted a pixel of what it showed: the frame
     * is played again cut after fewer and fewer draws and the pixel read back
     * each time, halving to the first count at which it is as the scene leaves
     * it -- before the post-processing at the frame's end, which a cut frame
     * never reaches. The program must be paused, or the frame taken apart is
     * not the one on the screen. The centre (a crosshair) by default.
     *
     * @param {number} [x] @param {number} [y]  the shown surface's pixels
     * @param {number} [tolerance]  how far a channel may differ and be the same pixel
     * @param {number} [depth]  how many of the draws that changed it, latest first
     */
    const pickDraw = async(x, y, tolerance = 6, depth = 4)=>{
        const shown = lastShown;
        if (shown === null)
        {
            throw new Error('pick: no frame has been shown');
        }
        // Held for the whole search: each of its replays is asked for once the one before is read.
        shown.replays++;
        try
        {
            return await pickIn(shown, x, y, tolerance, depth);
        }
        finally
        {
            replayOver(shown);
        }
    };

    /**
     * @param {any} shown @param {number | undefined} x @param {number | undefined} y
     * @param {number} tolerance @param {number} depth
     */
    const pickIn = async(shown, x, y, tolerance, depth)=>{
        const { lines, sceneDraws, scene: read } = shownDraws();
        // A program that draws its scene into a texture and puts it on the
        // screen with a pass at the end is read in that texture, at the place
        // the shown pixel scales to.
        const { width, height } = read;
        const px = Math.min(width - 1, Math.max(0, Math.round(
            (x ?? shown.surface.width / 2) * width / shown.surface.width)));
        const py = Math.min(height - 1, Math.max(0, Math.round(
            (y ?? shown.surface.height / 2) * height / shown.surface.height)));
        /** @param {number} cut @returns {Promise<number[]>} red, green, blue */
        const pixelAt = async cut=>{
            const job = chain.then(()=>replay(shown, shown.surface, read, { cut }));
            chain = job.catch(failure);
            const bytes = /** @type {{ data: Uint8Array }} */ (await job).data;
            const at = (py * width + px) * 4;
            // The shown surface is BGRA.
            return [bytes[at + 2], bytes[at + 1], bytes[at]];
        };
        /**
         * The draw that last changed the pixel among the first `count`: the
         * smallest cut at which it is already as it is after them, less one.
         *
         * @param {number} count @param {number[]} after  the pixel after them
         */
        const lastChange = async(count, after)=>{
            const same = (/** @type {number[]} */ pixel)=>pixel.every(
                (value, channel)=>Math.abs(value - after[channel]) <= tolerance);
            let low = 0;
            let high = count;
            while (high - low > 1)
            {
                const middle = (low + high) >> 1;
                if (same(await pixelAt(middle)))
                {
                    high = middle;
                }
                else
                {
                    low = middle;
                }
            }
            return high - 1;
        };
        const scene = await pixelAt(sceneDraws);
        // The last few draws that changed it, latest first: a fog or a
        // caustics layer blended over an object is the last, and the object
        // is under it.
        /** @type {{ draw: number, after: number[], line: string | null }[]} */
        const changes = [];
        let count = sceneDraws;
        let after = scene;
        while (changes.length < depth && count > 0)
        {
            const draw = await lastChange(count, after);
            changes.push({ draw, after, line: lines[draw] ?? null });
            count = draw;
            after = await pixelAt(draw);
        }
        // The frame as it was, back on the screen.
        await pixelAt(-1);
        return { x: px, y: py, pixel: scene, sceneDraws, draw: changes[0]?.draw ?? -1,
            line: changes[0]?.line ?? null, changes };
    };

    /**
     * The last frame's draws as the cut counts them, one line each -- its
     * shaders, its textures, and whether it drew into a texture rather than
     * what was shown -- and how many come before the run of draws into
     * textures at the frame's end, the post-processing, that a cut frame
     * never reaches.
     */
    const shownDraws = ()=>{
        const byView = new Map([...roster].filter(({ gpu })=>gpu).flatMap(({ gpu, texture })=>
            [gpu.view, gpu.srgbView, depthViews.get(gpu)].map(view=>[view, texture])));
        /** The program's texture a view is of, none for a placeholder's. @param {any} view */
        const textureSeen = view=>byView.get(view) ?? null;
        if (lastShown === null)
        {
            return { lines: [], sceneDraws: 0, scene: null };
        }
        /** @type {string[]} */
        const lines = [];
        /** @type {boolean[]} */
        const intoTexture = [];
        let target = null;
        /** The pass the next draw opens, written on that draw's line: its target and clears. */
        let opened = '';
        /** Draws by the surface they went into, and the last of each. */
        /** @type {Map<any, { count: number, last: number }>} */
        const into = new Map();
        for (const command of lastShown.commands.list())
        {
            if (command.kind === 'pass')
            {
                target = command.target;
                const cleared = `${command.clearColor ? 'c' : ''}`
                    + `${command.clearDepth !== undefined ? 'z' : ''}`
                    + `${command.clearStencil !== undefined ? 's' : ''}`;
                opened = ` pass=s${resourceId(target)}`
                    + `${command.targetId ? `=${command.targetId}` : ''}`
                    + `${command.depth ? `+z${resourceId(command.depth)}` : ''}`
                    + `@${command.target?.width}x${command.target?.height}`
                    + `${cleared ? `/clear:${cleared}` : ''}`;
                continue;
            }
            if (command.kind !== 'draw')
            {
                continue;
            }
            const seen = into.get(target) ?? { count: 0, last: 0 };
            seen.count++;
            seen.last = lines.length;
            into.set(target, seen);
            const bound = (command.program ? command.program.set.resources
                .filter((/** @type {any} */ _, /** @type {number} */ k)=>k % 2 === 0)
                .map(textureSeen)
                : command.stageBindings.map((/** @type {any} */ binding)=>(binding.placeholder
                    ? null : binding.texture))).map((/** @type {any} */ texture)=>
                (texture ? describeTexture(texture) : '-')).join(' ');
            const offscreen = target !== lastShown.surface;
            intoTexture.push(offscreen);
            // The constants as the draw's own blocks hold them: what reached
            // the GPU, not the device's file at some other moment.
            const vertexShader = liveShaders.get(`vs${command.state?.vertexShader}`)?.deref();
            const pixelShader = liveShaders.get(`ps${command.state?.pixelShader}`)?.deref();
            const blocks = command.program
                ? ` vc=${describeConstants(vertexShader?.read?.() ?? null,
                    command.program.vertexBlocks[0]?.floats ?? new Float32Array(0))}`
                    + ` pc=${describeConstants(pixelShader?.read?.() ?? null,
                        command.program.pixelBlocks[0]?.floats ?? new Float32Array(0))}`
                : '';
            lines.push(`#${lines.length} vs=${command.state?.vertexShader ?? '?'}`
                + ` ps=${command.state?.pixelShader ?? '?'}`
                + `${offscreen ? ' !backbuffer' : ''}${opened} [${bound}]`
                // As the device's own line says them: a layer that shows
                // through another is a depth test or a blend, which no other
                // field of a recorded draw shows.
                + `${command.state ? ` cw=${command.state.colorWrite}`
                    + ` blend=${command.state.blend
                        ? `${command.state.srcBlend},${command.state.destBlend}` : '-'}`
                    + ` z=${command.state.depthTest ? command.state.depthFunc : '-'}`
                    + `/${command.state.depthWrite ? 1 : 0}` : ''}${blocks}`);
            opened = '';
        }
        let at = lines.length;
        while (at > 0 && !intoTexture[at - 1])
        {
            at--;
        }
        while (at > 0 && intoTexture[at - 1])
        {
            at--;
        }
        // Where the scene went: the shown surface when draws reached it
        // before the frame's last passes, else the surface most draws went
        // into, to the last of them.
        // Where the scene went: the surface most draws went into, when it is
        // not the shown one -- a program that draws its scene into a texture
        // and puts it on the screen with a few passes at the end.
        const [surface, most] = [...into].sort((a, b)=>b[1].count - a[1].count)[0]
            ?? [lastShown.surface, { count: 0, last: lines.length - 1 }];
        if (surface && surface !== lastShown.surface
            && most.count > (into.get(lastShown.surface)?.count ?? 0))
        {
            return { lines, sceneDraws: most.last + 1, scene: surface };
        }
        return { lines, sceneDraws: at > 0 ? at : lines.length, scene: lastShown.surface };
    };

    /**
     * A recorded stretch: the destination's rectangle drawn from the source's.
     *
     * @param {any} frame @param {any} pipeline @param {any} command
     */
    const replayStretch = (frame, pipeline, command)=>{
        const { source, destination, rect, destRect } = command;
        const pass = frame.beginPass({ target: destination, clear: false, label: 'stretch' });
        pass.setViewport({ x: destRect.left, y: destRect.top,
            width: destRect.right - destRect.left, height: destRect.bottom - destRect.top,
            minDepth: 0, maxDepth: 1 });
        pass.setPipeline(pipeline.gpu);
        const slot = pass.uniforms(Float32Array.of(rect.left / source.width,
            rect.top / source.height, rect.right / source.width, rect.bottom / source.height));
        pass.setBindings(0, pipeline.layout, [
            { binding: 0, resource: source.view },
            { binding: 1, resource: clampedSampler(command.linear ? 'linear' : 'nearest') },
            { binding: 2, resource: slot },
        ]);
        pass.draw(3);
    };

    /**
     * A draw counts for the occlusion query open where it stands: a query of
     * the frame's set around it alone, whose samples go to that query's count
     * once the set comes back. A draw past the set's last query is not
     * counted, and that is reported.
     *
     * @param {any} pass
     * @returns {number | null} the slot the draw counts in
     */
    const beginCounting = pass=>{
        if (!countingQuery || !frameOcclusion)
        {
            return null;
        }
        const slot = pass.beginOcclusionQuery();
        if (slot === null && divergence && !occlusionOverflowReported)
        {
            occlusionOverflowReported = true;
            divergence('Direct3D', 'a frame with more draws inside occlusion queries than'
                + ' WebGPU counts in one frame: the draws past them are not counted');
        }
        return slot;
    };
    /** @param {any} pass @param {number | null} slot */
    const endCounting = (pass, slot)=>{
        const occlusion = frameOcclusion;
        if (slot === null || !occlusion)
        {
            return;
        }
        pass.endOcclusionQuery();
        occlusion.slots[slot] = countingQuery;
        occlusion.areas[slot] = drawArea;
        occlusion.used = slot + 1;
        if (countingQuery.countedIn !== occlusion)
        {
            countingQuery.countedIn = occlusion;
            occlusion.touched[occlusion.touching++] = countingQuery;
            countingQuery.outstanding++;
        }
    };
    let occlusionOverflowReported = false;

    /**
     * Every level of a texture below the top, each from the one above it, in
     * the frame where the draw that samples them stands.
     *
     * @param {any} frame @param {any} pipeline @param {any} command
     */
    function replayMips(frame, pipeline, command){
        const record = command.record;
        const sampler = clampedSampler(command.linear ? 'linear' : 'nearest');
        for (let face = 0; face < record.faces; face++)
        {
            for (let level = 1; level < record.gpuLevels; level++)
            {
                const pass = frame.beginPass({
                    target: levelSurfaceOf(record, level, face),
                    clear: false,
                    label: `mips:${record.id}:${face}:${level}`,
                });
                pass.setPipeline(pipeline.gpu);
                pass.setBindings(0, pipeline.layout, [
                    { binding: 0, resource: levelSurfaceOf(record, level - 1, face).view },
                    { binding: 1, resource: sampler },
                ]);
                pass.draw(3);
            }
        }
    }

    let pastSaid = false;
    /** @param {string} detail */
    const sayPast = detail=>{
        if (!pastSaid)
        {
            pastSaid = true;
            divergence?.('Direct3D', detail);
        }
    };
    /**
     * Whether a draw's indices go past `most`. They are read where the program's own range of
     * them (`MinIndex`, `NumVertices`) does: one that gives a range too short is not found.
     *
     * @param {RenderModel} model @param {number} from @param {number} count
     * @param {number} size  an index's bytes @param {number} most
     */
    const indexPast = (model, from, count, size, most)=>{
        const order = orderOf(model.indices, from,
            Math.min(count * size, model.indices.length - from), size);
        for (let k = 0; k < order.length; k++)
        {
            if (indexAt(order, k) > most)
            {
                return true;
            }
        }
        return false;
    };

    /**
     * The vertices a draw reaches, in one span every draw writes over.
     *
     * @param {number} first @param {number} count
     */
    const spanOf = (first, count)=>{
        scratchSpan.first = first;
        scratchSpan.count = count;
        return scratchSpan;
    };
    const scratchSpan = { first: 0, count: 0 };

    /**
     * Records one draw against the pass the model's targets name.
     *
     * The pipeline is asked for once per prepared state and then named by the
     * index it took in this frame's list: building the cache key is a string
     * per field and a join per stage, which at one a draw is the most expensive
     * thing a draw that changed no state does.
     *
     * @param {RenderModel} model
     * @param {PreparedDraw} prepared
     * @param {any} geometry
     * @param {boolean} [scissored]
     *     False for a draw that sets its own scissor -- a partial clear, cut to
     *     its area already.
     * @param {number} [bias]
     *     The vertices stream zero's offset was folded into the first vertex as.
     * @param {{ first: number, count: number }} [span]
     *     The vertices the draw reaches, for its further streams (`streamBindings`).
     */
    const record = (model, prepared, geometry, scissored = true, bias = 0, span = undefined)=>{
        const cut = maxDrawsNow();
        if ((cut >= 0 && kept >= cut) || drawsNowhere(model))
        {
            return;
        }
        const streams = streamBindings(model,
            prepared.layout?.streams ?? prepared.program?.source?.layout?.streams,
            bias, span);
        if (!streams)
        {
            skip('stream');
            takeLeft(model);
            return;
        }
        const instances = geometry.indices ? instancesOf(model) : 1;
        if (instances === 0)
        {
            skip('instancing');
            divergence?.('Direct3D 9', 'lost: an instanced draw with a stream stepping once'
                + ' every several instances is not drawn: a vertex buffer steps every instance',
            'loss');
            return;
        }
        kept++;
        frameStats.draws++;
        const into = countTarget(model);
        if (model.renderTarget !== model.backBuffer)
        {
            frameStats.offscreenDraws++;
            into.offscreen = true;
        }
        // By index: a loop over the list's iterator made an iterator and a
        // result a stage at every draw, which this function is too large for
        // the compiler to take away.
        const stageBindings = prepared.stageBindings;
        const depthRecord = model.depthStencil ? textures.get(model.depthStencil) : undefined;
        let readsDepth = false;
        for (let index = 0; index < stageBindings.length; index++)
        {
            const binding = stageBindings[index];
            if (binding.placeholder)
            {
                frameStats.placeholder++;
            }
            else
            {
                // A texture is counted once a frame, by its own mark: a set of
                // the views sampled was an add a stage at every draw.
                const sampled = binding.record;
                if (sampled.countedIn !== counters.frames)
                {
                    sampled.countedIn = counters.frames;
                    frameStats.textures++;
                }
                // A preparation served again samples without asking for an
                // upload, and a later write has to know this frame reads it.
                sampled.usedIn = counters.frames;
                readsDepth ||= sampled === depthRecord && depthReadTexture(
                    /** @type {any} */ (binding).texture)
                    && !writesDepth(prepared.state);
            }
        }
        const frame = ensureViewport(model, readsDepth);
        if (scissored)
        {
            ensureScissor(model, frame);
        }
        if (staleMips.size > 0)
        {
            regenerateSampled(frame, prepared);
        }
        // A draw's preparation is of its textures, and the pipeline is its pieces': asked for
        // once per recording.
        const holder = prepared.program?.held
            ?? /** @type {PipelineAsked} */ (prepared.pieces);
        const pool = frame.arena.draws;
        let build;
        if (holder.recordedIn !== frame.arena.serial)
        {
            // By its key at each recording: a pipeline kept here would outlive the cache's
            // letting go of it, and one asked for is one the cache goes on keeping.
            const pipeline = prepared.program
                ? programs.get(prepared.state, prepared.program.source,
                    holder.pipelineKey ??= programKey(prepared.state, prepared.program.source))
                : backend.pipelineFor(prepared.state,
                    holder.pipelineKey ??= pipelineKey(prepared.state));
            build = buildFor(frame, pipeline);
            holder.firstDraw = frame.drawsTaken;
            holder.recordedIn = frame.arena.serial;
        }
        else
        {
            build = pool[holder.firstDraw].build;
        }
        // The draw commands of a frame are kept with its arena and written
        // over by the next frame that takes the arena, which is after this
        // one has replayed: a draw that made an object of its own made the
        // collector run under the frame, and a collection there is a gap in
        // the sound as much as in the picture.
        let command = pool[frame.drawsTaken];
        if (!command)
        {
            command = blankDraw();
            pool.push(command);
        }
        frame.drawsTaken++;
        // Six corners an instance, one instance a point.
        command.points = prepared.state.points !== undefined;
        command.build = build;
        command.pipeline = build.index;
        command.state = prepared.state;
        command.uniforms = prepared.uniforms;
        const bindings = unsampledTargets(model, prepared.stageBindings, prepared.state);
        // A shader draw's are its set alone: the list prepared is the next draw's too.
        command.stageBindings = prepared.program ? NO_TEXTURES : bindings;
        command.program = null;
        if (prepared.program)
        {
            const from = prepared.program;
            const program = command.program = command.ownProgram;
            program.source = from.source;
            copyList(program.vertexBlocks, from.vertexBlocks);
            copyList(program.pixelBlocks, from.pixelBlocks);
            program.set = drawSampled.setOf(bindings, bindingSetOf);
            program.held = from.held;
        }
        // Copied into the command's own bindings: the geometry's are the
        // caller's to write again for its next draw. One kept for each offset
        // an index buffer was drawn from was a map that grew with every
        // offset of a ring of indices (CoD4's of 2 MB), looked up each draw.
        const vertices = command.ownVertices;
        vertices.gpu = geometry.vertices.gpu;
        vertices.offset = geometry.vertices.offset;
        command.vertices = vertices;
        if (geometry.indices)
        {
            const indices = command.ownIndices;
            indices.gpu = geometry.indices.gpu;
            indices.offset = geometry.indices.offset;
            indices.format = geometry.indices.format;
            command.indices = indices;
        }
        else
        {
            command.indices = null;
        }
        command.count = geometry.count;
        command.first = geometry.first;
        command.baseVertex = geometry.baseVertex ?? 0;
        command.streams = streams.length !== 0 ? streams : undefined;
        command.instances = instances !== 1 ? instances : undefined;
        command.check = undefined;
        frame.commands.push(command);
        verify?.attach(frame);
    };

    /**
     * A draw's bindings with any texture it is drawing into put out of reach.
     *
     * Direct3D lets a texture stay bound to a stage while a level of it is the
     * render target or the depth buffer. What such a draw samples is undefined
     * there, and hardware gives a pixel what the target held before the draw:
     * a post effect that blends a glow into the scene copy it reads, texel for
     * pixel, works on every card. WebGPU refuses a pass that samples a texture
     * it renders into, and with it the whole frame's command buffer. So the
     * target is copied, just before the draw, into a snapshot the stage reads
     * instead -- the hardware's answer, at one copy a draw. A depth buffer read as it is
     * (INTZ) is copied for a draw that writes it, and read in place by one that only tests
     * against it. A target with more than one level, and a shadow map, read the placeholder
     * (what an unbound stage reads), and that is said once.
     *
     * @param {RenderModel} model
     * @param {{ view: any, sampler: any, placeholder?: boolean, record?: any,
     *     texture?: any }[]} bindings  a preparation's, which other draws share
     * @param {any} state  the draw's pipeline's
     */
    const unsampledTargets = (model, bindings, state)=>{
        const target = model.renderTarget ? textures.get(model.renderTarget) ?? null : null;
        const depth = model.depthStencil ? textures.get(model.depthStencil) ?? null : null;
        // Direct3D 9's targets past the first are drawn into as the first is.
        const extra = model.extraTargets?.length
            ? model.extraTargets.map(surface=>(surface ? textures.get(surface) ?? null : null))
            : null;
        if (target === null && depth === null && extra === null)
        {
            return bindings;
        }
        let safe = bindings;
        for (let index = 0; index < bindings.length; index++)
        {
            const sampled = bindings[index].record;
            const drawnInto = sampled && (sampled === target || extra?.includes(sampled));
            if (!sampled || (!drawnInto && sampled !== depth))
            {
                continue;
            }
            const depthRead = !drawnInto && depthReadTexture(bindings[index].texture);
            if (depthRead && !writesDepth(state))
            {
                continue;
            }
            if (safe === bindings)
            {
                safe = bindings.slice();
            }
            if ((drawnInto || depthRead) && sampled.gpu && sampled.gpuLevels === 1
                && sampled.faces === 1 && !sampled.volume)
            {
                safe[index] = { ...bindings[index], record: null,
                    view: depthRead ? depthViewOf(targetSnapshot(sampled.gpu))
                        : targetSnapshot(sampled.gpu).view };
                continue;
            }
            safe[index] = { ...bindings[index], record: null, placeholder: true,
                view: placeholderView(textureDimensionOf(bindings[index].texture)) };
            divergence?.('Direct3D', 'lost: a draw samples the texture it draws into, a level'
                + ' of several or a depth buffer: the stage reads the placeholder, as WebGPU'
                + ' draws nothing that does both', 'loss');
        }
        return safe;
    };
    /** One snapshot texture a size and format, reused by every such draw. @type {Map<string, any>} */
    const snapshots = new Map();
    /**
     * A copy of a render target as it stands, recorded at this point of the
     * frame; the encoder closes the pass for it and reopens it loading.
     *
     * @param {any} surface  the target texture's GPU surface
     */
    const targetSnapshot = surface=>{
        const key = `${surface.width}x${surface.height}:${surface.format}`;
        let snapshot = snapshots.get(key);
        if (!snapshot)
        {
            snapshot = backend.createSurface({
                width: surface.width,
                height: surface.height,
                format: surface.format,
                label: 'target-snapshot',
                usage: TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST
                    | (dumpDraws ? TextureUsage.COPY_SRC : 0),
            });
            snapshots.set(key, snapshot);
        }
        ensureFrame().commands.copy(surface, 0, 0, snapshot, 0, 0, surface.width, surface.height);
        return snapshot;
    };

    /**
     * A draw command of the one shape every draw is recorded in, with the
     * vertex and index bindings it binds: its own, written over for every
     * draw it is taken for (`record`).
     */
    const blankDraw = ()=>({
        kind: 'draw', points: false, pipeline: 0, build: null,
        state: /** @type {any} */ (null),
        uniforms: /** @type {any} */ (null), stageBindings: /** @type {any} */ (null),
        program: /** @type {any} */ (null), vertices: /** @type {any} */ (null),
        indices: /** @type {any} */ (null), count: 0, first: 0, baseVertex: 0,
        streams: /** @type {any} */ (undefined), instances: /** @type {number | undefined} */ (undefined),
        check: /** @type {any} */ (undefined),
        ownVertices: { gpu: /** @type {any} */ (null), offset: 0 },
        ownIndices: { gpu: /** @type {any} */ (null), offset: 0, format: '' },
        ownProgram: blankProgram(),
    });
    /**
     * The list of `count` bindings among `lists`, made the first time and written over from
     * then on.
     *
     * @param {any[][]} lists @param {number} count
     */
    const bindingListOf = (lists, count)=>{
        return lists[count] ??= blankBindings(count);
    };
    /** @template T @param {T[]} into @param {readonly T[]} from */
    const copyList = (into, from)=>{
        if (into.length !== from.length)
        {
            into.length = from.length;
        }
        for (let index = 0; index < from.length; index++)
        {
            into[index] = from[index];
        }
    };

    /**
     * What one state of the device prepares to, kept until the state changes.
     *
     * @typedef {Object} PreparedDraw
     * @property {number | undefined} version   The device state this was prepared from.
     * @property {number} stride
     * @property {string} topology
     * @property {import('../webgpu/internal/pipeline.js').PipelineState} state
     * @property {UniformBlock} uniforms        This draw's block: the one field that is per draw.
     * @property {Float32Array | null} template
     *     The block every draw of this state copies, with the two world rows still to write.
     * @property {number | null} [packedLights]
     *     The lights the template's rows hold, by the device's count of their changes.
     * @property {{ view: any, sampler: any, placeholder?: boolean, record?: any,
     *     texture?: any }[]} stageBindings
     * @property {import('../webgpu/internal/pipeline.js').LightingState | null} lighting
     * @property {string} fogSetting            Built on first use; a frame's diagnostics read it.
     * @property {import('../webgpu/internal/vertexformat.js').VertexLayout | null} layout
     * @property {(any | null)[]} textures
     * @property {CascadeTruncation | null} truncated
     * @property {number} usedAt                When a cache last served it (`keptRecently`).
     * @property {PipelineAsked} [pieces]       A fixed-function draw's, shared with others.
     * @property {any} program                  The programmable half, or null.
     */
    /**
     * What a fixed-function draw is prepared of beside which textures it samples: one for all
     * whose states are equal and whose textures are alike to the shader (`piecesKeyOf`).
     *
     * @typedef {FixedShape & PipelineAsked & { usedAt: number }} FixedPieces  `usedAt`: when a
     *     cache last served it (`keptRecently`)
     */
    /**
     * @typedef {Object} FixedShape
     * @property {import('../webgpu/internal/pipeline.js').PipelineState} state
     * @property {Float32Array} template
     * @property {import('../webgpu/internal/pipeline.js').LightingState | null} lighting
     * @property {import('../webgpu/internal/vertexformat.js').VertexLayout} layout
     * @property {boolean[]} samples            By stage, whether it reads its texture.
     * @property {any[]} samplers               By stage.
     * @property {CascadeTruncation | null} truncated
     */
    /**
     * The pipeline draws of one state share, asked for once a recording.
     *
     * @typedef {Object} PipelineAsked
     * @property {string | null} pipelineKey    Its key, once a draw asked for it.
     * @property {number} recordedIn            The recording the index below belongs to, by its
     *     arena's serial.
     * @property {number} firstDraw             The draw that asked for this pipeline.
     */

    /**
     * The preparation of the state the last fixed-function draw ran under, or
     * null when there is none to reuse.
     *
     * Everything in it is derived from device state and from the draw's stride
     * and topology, and nothing from the draw's own vertices -- so while the
     * device's counter and those two agree with what it was built from, it is
     * what this draw would have built again. The world transform is the one
     * state that counter deliberately ignores, and `blockFor` writes it per
     * draw; nothing else derived from the world transform may be kept here.
     *
     * @type {PreparedDraw | null}
     */
    let preparedState = null;
    /**
     * What a texture's top level holds, as the guest left it in memory: the
     * least, the most and the mean of its values -- half floats read as
     * numbers, any other format as its bytes -- and the share that are zero.
     * A texture the program fills on the processor and every draw samples is
     * read here, on a running program, to tell "never written" from "written
     * and read wrongly" (`app.debug.textureStats`).
     *
     * @param {string} id  as a dump names it, `t642`
     * @returns {string}
     */
    const texelStats = id=>{
        const entry = [...roster].find((/** @type {any} */ one)=>one.id === id);
        if (!entry)
        {
            return `texture ${id}: not known`;
        }
        if (entry.texture.kept === false)
        {
            return `texture ${id}: format ${entry.format} ${entry.width}x${entry.height}, its`
                + ' texels the GPU\'s alone: `snapshot` reads them';
        }
        /** @type {{ surface?: any }} */
        const held = {};
        if (entry.texture.GetSurfaceLevel?.(0, held) !== D3D_OK || !held.surface)
        {
            return `texture ${id}: no top level to read`;
        }
        held.surface.release();
        const size = surfaceBytes(entry.format, entry.width, entry.height);
        const half = FORMAT_INFO[entry.format]?.wide?.stored === 'half';
        const step = half ? 2 : 1;
        const count = size / step;
        let least = Infinity;
        let most = -Infinity;
        let sum = 0;
        let zeros = 0;
        visitRecords(guest.foldBytes, held.surface.base, count, step, part=>{
            for (let at = 0; at < part.length; at += step)
            {
                const value = half ? fromHalf(part[at] | part[at + 1] << 8) : part[at];
                least = Math.min(least, value);
                most = Math.max(most, value);
                sum += value;
                zeros += value === 0 ? 1 : 0;
            }
        });
        return `texture ${id}: format ${entry.format} ${entry.width}x${entry.height}`
            + ` at 0x${(held.surface.base >>> 0).toString(16)}, ${count}`
            + ` ${half ? 'halves' : 'bytes'}: least ${least} most ${most}`
            + ` mean ${(sum / Math.max(1, count)).toFixed(4)}`
            + ` zero ${(100 * zeros / Math.max(1, count)).toFixed(1)}%`
            + ` first ${hexOf(guest.snapshot(held.surface.base, Math.min(16, size)))}`;
    };
    /** The cascade cut the prepared states were made under. */
    let preparedLimit = -1;
    /** Raised as a texture is written, has its levels cut otherwise, or is given another place
     * on the GPU: a preparation that stands owes none of them anything. */
    const contents = new Mark();

    /**
     * The preparations of the states the last frames drew with, so that a program
     * that goes from one to another does not build each again on every draw.
     *
     * @type {Map<number, PreparedDraw>}
     */
    const preparedCache = new Map();
    /** By `piecesKeyOf`, kept as `preparedCache` is. @type {Map<number, FixedPieces>} */
    const fixedPiecesKept = new Map();
    /** How many preparations are kept whether they are drawn with or not. */
    const PREPARED_KEPT = 64;
    /** The most either holds, for a program whose every draw is a state of its own. */
    const STATES_AT_MOST = 2048;
    /** A state goes when this many frames, or twice as many, have not drawn with it. */
    const SWEEP_FRAMES = 4;

    /** Raised at each look in a cache of states (`keptRecently`), and what it was at a sweep. */
    let cacheLooks = 0;
    let sweptAt = 0;
    /**
     * What a cache of states keeps under `key`, marked as used now. A mark and
     * not a place in the map's order: an entry taken out and put back at each change of
     * state had the map make its table anew all through a frame.
     *
     * @template {{ usedAt: number }} T @param {Map<number, T>} cache @param {number} key
     * @returns {T | undefined}
     */
    const keptRecently = (cache, key)=>{
        const value = cache.get(key);
        if (value !== undefined)
        {
            value.usedAt = ++cacheLooks;
        }
        return value;
    };

    /**
     * Keeps `value` under `key` for as long as frames draw with it (`sweepStates`).
     *
     * @template {{ usedAt: number }} T @param {Map<number, T>} cache @param {number} key
     * @param {T} value
     */
    const keepState = (cache, key, value)=>{
        if (cache.size >= STATES_AT_MOST)
        {
            counters.preparedDropped += cache.size;
            cache.clear();
        }
        value.usedAt = ++cacheLooks;
        cache.set(key, value);
    };
    /** @param {{ usedAt: number }} value @param {number} key @param {Map<number, any>} cache */
    const dropUnused = (value, key, cache)=>{
        if (value.usedAt <= sweptAt)
        {
            cache.delete(key);
            counters.preparedDropped++;
        }
    };
    /**
     * Every few frames, the states none of them drew with let go of, where a cache holds
     * more than it keeps anyway. By use and not by a number: kept as the last so many, a
     * frame of more states than that found none of them the next time.
     */
    const sweepStates = ()=>{
        if (counters.frames % SWEEP_FRAMES !== 0)
        {
            return;
        }
        if (preparedCache.size > PREPARED_KEPT)
        {
            preparedCache.forEach(dropUnused);
        }
        // Its key has the target's number: a target made each frame leaves an entry each.
        if (fixedPiecesKept.size > PREPARED_KEPT)
        {
            fixedPiecesKept.forEach(dropUnused);
        }
        sweptAt = cacheLooks;
    };

    /**
     * The entries a fixed-function draw binds its group with, made once for
     * the stage bindings of a preparation: the uniform block at binding zero,
     * which the caller writes before each draw, and each stage's view and
     * sampler after it. The group is looked up and made from them at once,
     * so a draw's block written over the last draw's is never read late.
     *
     * @param {{ view: any, sampler: any }[]} stageBindings
     * @returns {{ binding: number, resource: any }[]}
     */
    const bindingEntriesOf = stageBindings=>{
        const held = /** @type {{ groupEntries?: { binding: number, resource: any }[] }} */ (
            /** @type {unknown} */ (stageBindings));
        let entries = held.groupEntries;
        if (entries === undefined)
        {
            entries = [{ binding: 0, resource: null }];
            for (let index = 0; index < stageBindings.length; index++)
            {
                entries.push({ binding: 1 + index * 2, resource: stageBindings[index].view },
                    { binding: 2 + index * 2, resource: stageBindings[index].sampler });
            }
            held.groupEntries = entries;
        }
        return entries;
    };

    /** Where a fixed-function draw's block is given its slot in the ring. */
    const fixedUniformSlot = { buffer: null, offset: 0, size: 0, dynamicOffset: 0 };

    /**
     * A shader draw's textures and samplers as the set its command carries (`Pass.bindSet`).
     *
     * @param {readonly { view: any, sampler: any, binding: number }[]} samplerBindings
     */
    const bindingSetOf = samplerBindings=>{
        while (samplerEntries.length < samplerBindings.length * 2)
        {
            samplerEntries.push({ binding: 0, resource: null });
        }
        for (let index = 0; index < samplerBindings.length; index++)
        {
            const bound = samplerBindings[index];
            const view = samplerEntries[index * 2];
            const sampler = samplerEntries[index * 2 + 1];
            view.binding = bound.binding;
            view.resource = bound.view;
            sampler.binding = bound.binding + 1;
            sampler.resource = bound.sampler;
        }
        return backend.bindingSet(samplerEntries, samplerBindings.length * 2);
    };
    /** @type {{ binding: number, resource: any }[]} */
    const samplerEntries = [];

    /** @type {WeakMap<object, number>} */
    const surfaceIds = new WeakMap();
    let nextSurfaceId = 0;
    /** @param {any} surface @returns {number} */
    const surfaceIdOf = surface=>{
        let id = surfaceIds.get(surface);
        if (id === undefined)
        {
            id = ++nextSurfaceId;
            surfaceIds.set(surface, id);
        }
        return id;
    };

    /**
     * The targets and their formats, the transforms beside the world ones, the
     * material, the types of the enabled lights and the viewport, as a number:
     * equal numbers are equal values. They are laid out as doubles and
     * numbered by their bits, so a program that moves a light or changes its
     * material between draws names the state without a string built for it.
     * A program that flips a render state between draws changes none of them;
     * so, for a device that replaces these objects, or counts what it writes into
     * them (one that offers `marks` and `lightsVersion`),
     * the number is kept while every one of them is the same object and the
     * enabled lights are of the same types.
     *
     * What the lights hold is not in it: a light moves more often than
     * anything else here, and the shader is shaped by the types alone. Its
     * values are packed into the preparation's block by `blockFor`, as the
     * lights stand at the draw.
     *
     * Surface identity is part of it because a Reset rebuilds the implicit
     * surfaces: two states that read alike across one are not the same
     * preparation, because the views they hold are of different things.
     *
     * @param {RenderModel} model
     * @returns {number}
     */
    const slowStateOf = model=>{
        const replaces = model.marks !== undefined && model.lightsVersion !== undefined;
        const lights = enabledLights(model);
        if (replaces && slowHeld && slowSourcesHeld(model) && sameLightTypes(lights))
        {
            return slowNumber;
        }
        const needed = 8 + 17 * model.transforms.size + 17 + 1 + lights.length + 8;
        if (needed > slowFloats.length)
        {
            slowFloats = new Float64Array(Math.max(needed, slowFloats.length * 2));
            slowWords = new Int32Array(slowFloats.buffer);
        }
        const floats = slowFloats;
        let at = 0;
        const formats = formatsOf(model);
        floats[at++] = formatIdOf(formats.targetFormat);
        floats[at++] = formats.targetHasAlpha ? 1 : 0;
        floats[at++] = formats.depthFormat === undefined ? -1 : formatIdOf(formats.depthFormat);
        floats[at++] = surfaceIdOf(surfaceFor(model.renderTarget));
        floats[at++] = model.depthStencil ? surfaceIdOf(surfaceFor(model.depthStencil)) : -1;
        floats[at++] = extraFormatsIdOf(formats.extraFormats);
        slowAt = at;
        model.transforms.forEach(putTransform);
        at = slowAt;
        const material = model.material;
        at = putColourFloats(floats, at, material.Diffuse);
        at = putColourFloats(floats, at, material.Ambient);
        at = putColourFloats(floats, at, material.Specular);
        at = putColourFloats(floats, at, material.Emissive);
        floats[at++] = material.Power;
        floats[at++] = lights.length;
        for (let index = 0; index < lights.length; index++)
        {
            floats[at++] = lights[index].Type;
        }
        const viewport = model.viewport;
        floats[at++] = viewport.rect.x;
        floats[at++] = viewport.rect.y;
        floats[at++] = viewport.rect.width;
        floats[at++] = viewport.rect.height;
        floats[at++] = viewport.offset[0];
        floats[at++] = viewport.offset[1];
        floats[at++] = viewport.scale[0];
        floats[at++] = viewport.scale[1];
        slowNumber = slowNumbering(slowWords, at * 2);
        slowHeld = replaces;
        if (replaces)
        {
            holdSlowSources(model);
        }
        heldLightTypes.length = lights.length;
        for (let index = 0; index < lights.length; index++)
        {
            heldLightTypes[index] = lights[index].Type;
        }
        return slowNumber;
    };

    /** @param {Float64Array} floats @param {number} at @param {ColourValue} colour */
    const putColourFloats = (floats, at, colour)=>{
        floats[at] = colour.r;
        floats[at + 1] = colour.g;
        floats[at + 2] = colour.b;
        floats[at + 3] = colour.a;
        return at + 4;
    };

    /**
     * A transform beside the world ones into the slow state's floats, at
     * `slowAt`: a `forEach` callback made once, where `for...of` over the map
     * would make an array of every entry.
     *
     * @param {ArrayLike<number>} matrix @param {number} type
     */
    const putTransform = (matrix, type)=>{
        if (type >= D3DTS.WORLD && type <= D3DTS.WORLD_LAST)
        {
            return;
        }
        const floats = slowFloats;
        floats[slowAt++] = type;
        for (let index = 0; index < 16; index++)
        {
            floats[slowAt++] = matrix[index];
        }
    };

    /**
     * Whether the objects the slow state was last numbered from are the
     * model's still: its targets, material and viewport, and each transform
     * beside the world ones, in the map's order.
     *
     * @param {RenderModel} model
     */
    const slowSourcesHeld = model=>{
        if (model.renderTarget !== heldTarget || model.depthStencil !== heldDepth
            || model.material !== heldMaterial || model.viewport !== heldViewport
            || model.materialVersion !== heldMaterialVersion
            || model.extraTargets !== heldExtras)
        {
            return false;
        }
        slowAt = 0;
        slowMatch = true;
        model.transforms.forEach(matchTransform);
        return slowMatch && slowAt === heldTransforms.length;
    };

    /** @param {ArrayLike<number>} matrix @param {number} type */
    const matchTransform = (matrix, type)=>{
        if (type >= D3DTS.WORLD && type <= D3DTS.WORLD_LAST)
        {
            return;
        }
        if (heldTransforms[slowAt] !== type || heldTransforms[slowAt + 1] !== matrix)
        {
            slowMatch = false;
        }
        slowAt += 2;
    };

    /** @param {RenderModel} model */
    const holdSlowSources = model=>{
        heldTarget = model.renderTarget;
        heldExtras = model.extraTargets;
        heldDepth = model.depthStencil;
        heldMaterial = model.material;
        heldMaterialVersion = model.materialVersion;
        heldViewport = model.viewport;
        heldTransforms.length = 0;
        model.transforms.forEach(holdTransform);
    };

    /** @param {ArrayLike<number>} matrix @param {number} type */
    const holdTransform = (matrix, type)=>{
        if (type < D3DTS.WORLD || type > D3DTS.WORLD_LAST)
        {
            heldTransforms.push(type, matrix);
        }
    };

    /** @param {readonly Light[]} lights */
    const sameLightTypes = lights=>{
        if (lights.length !== heldLightTypes.length)
        {
            return false;
        }
        for (let index = 0; index < lights.length; index++)
        {
            if (lights[index].Type !== heldLightTypes[index])
            {
                return false;
            }
        }
        return true;
    };

    /**
     * The formats of the targets past the first, as one number: -1 for none.
     *
     * @param {(string | null)[] | undefined} formats
     */
    const extraFormatsIdOf = formats=>(formats
        ? formatIdOf(formats.map(format=>format ?? '-').join('+')) : -1);

    /** @param {string} format */
    const formatIdOf = format=>{
        let id = formatIds.get(format);
        if (id === undefined)
        {
            id = formatIds.size;
            formatIds.set(format, id);
        }
        return id;
    };

    const slowNumbering = createNumbering();
    let slowFloats = new Float64Array(256);
    let slowWords = new Int32Array(slowFloats.buffer);
    /** Where `putTransform` writes next, and where `matchTransform` reads. */
    let slowAt = 0;
    let slowMatch = false;
    let slowNumber = -1;
    let slowHeld = false;
    /** @type {unknown} */
    let heldTarget = null;
    /** @type {unknown} */
    let heldExtras = undefined;
    /** @type {unknown} */
    let heldDepth = null;
    /** @type {unknown} */
    let heldMaterial = null;
    /** @type {number | undefined} */
    let heldMaterialVersion;
    /** @type {unknown} */
    let heldViewport = null;
    /** Type then matrix, for each transform beside the world ones. @type {unknown[]} */
    const heldTransforms = [];
    /** @type {number[]} */
    const heldLightTypes = [];
    /** @type {Map<string, number>} */
    const formatIds = new Map();

    /**
     * A stable number for the device state a preparation is built from: equal
     * numbers are equal values.
     *
     * The device raises a mark on every change, but a counter cannot
     * name a state that comes back: two draws alternating between the same two
     * states raise it twice per pair, so a one-entry cache keyed on it misses on
     * every draw. This is the state itself -- the values, not the fact that they
     * changed -- so a preparation can be kept per distinct state the frame draws
     * with. The world transform is the one state left out, because it moves
     * between most draws and the block is written afresh from it on every one.
     *
     * The render and stage states are laid out as words and numbered with no
     * string built: a program that flips one render state between draws names
     * a state on every draw. Texture bindings and the draw's own shape are not
     * in it: see `preparationKeyOf`, which adds them.
     *
     * @param {RenderModel} model
     * @param {{ fvf: number, fixedFunctionLayout?: { id: number, streams?: number[] } | null }}
     *     processing
     * @returns {number}
     */
    const stateNumberOf = (model, processing)=>{
        counters.statesNamed++;
        const streams = processing.fixedFunctionLayout?.streams ?? NO_STREAMS;
        // Sized once for the words below, so that writing them tests nothing.
        let needed = 4 + streams.length + 2 * model.renderStates.size;
        for (let stage = 0; stage < STAGE_COUNT; stage++)
        {
            needed += 1 + 2 * model.stageStates(stage).size;
        }
        if (needed > stateScratch.length)
        {
            stateScratch = new Int32Array(Math.max(needed, stateScratch.length * 2));
        }
        const words = stateScratch;
        let at = 0;
        words[at++] = slowStateOf(model);
        words[at++] = processing.fvf;
        // A declaration read without a format is told apart by its own id,
        // and by the strides its further streams are bound at.
        words[at++] = processing.fixedFunctionLayout?.id ?? 0;
        for (let index = 0; index < streams.length; index++)
        {
            words[at++] = strideOf(model, streams[index]);
        }
        // Maps that keep a hash of themselves are named by it: two words
        // each, rather than every pair laid out and hashed (`statehash.js`).
        const renderStates = model.renderStates;
        if (renderStates instanceof HashedStates)
        {
            const hashedStates = /** @type {HashedStates} */ (renderStates);
            const mark = at;
            hashedStates.hashInto(words, at);
            at += 2;
            let hashed = true;
            for (let stage = 0; stage < STAGE_COUNT && hashed; stage++)
            {
                const states = model.stageStates(stage);
                hashed = states instanceof HashedStates;
                if (hashed)
                {
                    /** @type {HashedStates} */ (states).hashInto(words, at);
                    at += 2;
                }
            }
            if (hashed)
            {
                return stateNumbering(words, at);
            }
            at = mark;
        }
        words[at++] = model.renderStates.size;
        stateAt = at;
        // Through `forEach` with a callback made once rather than `for...of`,
        // which makes an array of each entry, and a state has some hundreds.
        model.renderStates.forEach(putEntry);
        for (let stage = 0; stage < STAGE_COUNT; stage++)
        {
            const states = model.stageStates(stage);
            stateScratch[stateAt++] = states.size;
            states.forEach(putEntry);
        }
        return stateNumbering(stateScratch, stateAt);
    };

    /** @param {number} value @param {number} state */
    const putEntry = (value, state)=>{
        stateScratch[stateAt++] = state;
        stateScratch[stateAt++] = value;
    };

    /** @type {readonly number[]} */
    const NO_STREAMS = Object.freeze([]);
    let stateScratch = new Int32Array(2048);
    /** Where `putEntry` writes next. */
    let stateAt = 0;
    const stateNumbering = createNumbering();
    let stateKey = -1;
    /** @type {number | undefined} */
    let stateKeyVersion;
    /** The vertex format and declared layout `stateKey` was named with. */
    let stateKeyFvf = 0;
    /** @type {unknown} */
    let stateKeyLayout = null;

    /**
     * Sends what the program wrote in the textures a kept preparation samples since they last
     * went up, as building it did.
     *
     * @param {(any | null)[]} sampled
     */
    const sendOwed = sampled=>{
        for (let stage = 0; stage < sampled.length; stage++)
        {
            const texture = sampled[stage];
            if (texture && textures.get(texture)?.dirtyLevels.size > 0)
            {
                uploadIfDirty(texture);
            }
        }
    };
    /**
     * The whole key, as a number numbered like the state's: the state beside
     * textures, kept while their marks hold still (`stated`) - a
     * program that binds a new texture before most draws changes nothing else
     * between them -- then the draw's own shape and every stage's texture. Not
     * what the texture holds: the preparation has its view, which a rewrite
     * leaves as it is, and `sendOwed` sends the bytes.
     *
     * @param {RenderModel} model
     * @param {{ fvf: number, fixedFunctionLayout?: { id: number, streams?: number[] } | null }}
     *     processing
     * @param {number} stride
     * @param {string} topology
     * @returns {number}
     */
    const preparationKeyOf = (model, processing, stride, topology)=>{
        // The format and the declared layout are in the state's name, and are the shaders' mark.
        const version = marksOf(model)?.stated;
        const layout = processing.fixedFunctionLayout ?? null;
        if (version === undefined || version !== stateKeyVersion
            || processing.fvf !== stateKeyFvf || layout !== stateKeyLayout)
        {
            stateKey = stateNumberOf(model, processing);
            stateKeyVersion = version;
            stateKeyFvf = processing.fvf;
            stateKeyLayout = layout;
        }
        const words = keyWords;
        let at = 0;
        words[at++] = stateKey;
        words[at++] = stride;
        words[at++] = topologyIdOf(topology);
        for (let stage = 0; stage < STAGE_COUNT; stage++)
        {
            const texture = model.textures.get(stage);
            const held = texture ? textures.get(texture) : null;
            words[at++] = held ? held.serial : -1;
            // A managed texture's level of detail is sampled by, and set on
            // the texture where no state counter sees it.
            words[at++] = lodOf(texture);
            // A Direct3D 7 texture's colour key is set on the surface and
            // shapes the shader, and no state counter sees it change.
            if (texture?.colorKey)
            {
                const colorKey = texture.colorKey();
                words[at++] = colorKey === null ? 1 : 2;
                words[at++] = colorKey ?? 0;
            }
            else
            {
                words[at++] = 0;
                words[at++] = 0;
            }
        }
        return keyNumbering(words, at);
    };

    /**
     * What a preparation's pieces depend on, as a number: `preparationKeyOf`, just asked, with
     * what the shader and the block are shaped by in place of which texture it is - its
     * dimension and filled channels (`textureShapeOf`), its level of detail, its colour key.
     *
     * @param {RenderModel} model @param {number} stride @param {string} topology
     * @returns {number}
     */
    const piecesKeyOf = (model, stride, topology)=>{
        const words = keyWords;
        let at = 0;
        words[at++] = stateKey;
        words[at++] = stride;
        words[at++] = topologyIdOf(topology);
        words[at++] = textureShapeOf(model);
        for (let stage = 0; stage < STAGE_COUNT; stage++)
        {
            const texture = model.textures.get(stage);
            words[at++] = lodOf(texture);
            const colorKey = texture?.colorKey?.() ?? null;
            // The key is a texel, expanded as its format is.
            words[at++] = colorKey === null ? -1 : textures.get(texture)?.format ?? -1;
            words[at++] = colorKey ?? 0;
        }
        return piecesNumbering(words, at);
    };
    const piecesNumbering = createNumbering();

    const keyWords = new Int32Array(4 + STAGE_COUNT * 5);
    const keyNumbering = createNumbering();
    /** @type {Map<string, number>} */
    const topologyIds = new Map();
    /** @param {string} topology */
    const topologyIdOf = topology=>{
        let id = topologyIds.get(topology);
        if (id === undefined)
        {
            id = topologyIds.size;
            topologyIds.set(topology, id);
        }
        return id;
    };

    /**
     * This draw's uniform block: the prepared state's block with the fields
     * the world transform reaches written over it, and the lights as they
     * stand, which the state's number leaves out.
     *
     * World then view, its product with the projection and the two normal
     * matrices are formed again only when a matrix they come from holds other
     * bits than the one they were last formed from: a program draws a model
     * in several state changes under one world, and the view and projection
     * hold still for a frame.
     *
     * @param {RenderModel} model
     * @param {PreparedDraw} prepared
     * @returns {UniformBlock}
     */
    const blockFor = (model, prepared)=>{
        const template = /** @type {Float32Array} */ (prepared.template);
        if (prepared.lighting)
        {
            const lights = enabledLights(model);
            // A device that counts its lights' changes writes a light over the one before.
            if (model.lightsVersion === undefined || model.lightsVersion !== prepared.packedLights)
            {
                for (let index = 0; index < lights.length; index++)
                {
                    packLight(template, UNIFORM_AT.lights + index * LIGHT_FLOATS, lights[index]);
                }
                prepared.packedLights = model.lightsVersion ?? null;
            }
        }
        const block = keptFixed.form(template.length, true);
        block.set(template);
        const world = transformOf(model, D3DTS.WORLD);
        const worldMoved = !sameBits(world, formedWorld);
        if (worldMoved || !sameBits(transformOf(model, D3DTS.VIEW), formedView))
        {
            formedWorld.set(world);
            formedView.set(transformOf(model, D3DTS.VIEW));
            multiplyMatrices(formedWorld, formedView, formedWorldView);
            formedProjection.set(transformOf(model, D3DTS.PROJECTION));
            multiplyMatrices(formedWorldView, formedProjection, formedWorldViewProjection);
            normalFormed = worldMoved ? false : normalFormed;
            cameraNormalFormed = false;
        }
        else if (!sameBits(transformOf(model, D3DTS.PROJECTION), formedProjection))
        {
            formedProjection.set(transformOf(model, D3DTS.PROJECTION));
            multiplyMatrices(formedWorldView, formedProjection, formedWorldViewProjection);
        }
        block.set(formedWorldViewProjection, UNIFORM_AT.worldViewProjection);
        block.set(formedWorld, UNIFORM_AT.world);
        // World then view too: vertex fog's depth and a generated coordinate's
        // camera space move with the model as its position does, and a lit
        // normal with the model's own transform.
        block.set(formedWorldView, UNIFORM_AT.worldView);
        if (prepared.lighting)
        {
            if (!normalFormed)
            {
                normalMatrixFor(model, formedWorld, formedNormal);
                normalFormed = true;
            }
            block.set(formedNormal, UNIFORM_AT.normalMatrix);
        }
        if (readsNormalAnywhere(prepared.state.stages))
        {
            if (!cameraNormalFormed)
            {
                normalMatrixOf(formedWorldView, formedCameraNormal);
                cameraNormalFormed = true;
            }
            block.set(formedCameraNormal, UNIFORM_AT.cameraNormalMatrix);
        }
        // The user planes go through this draw's world, as the position does,
        // and are set apart from any state the preparation is named by.
        const mask = prepared.state.clipPlanes ?? 0;
        if (mask !== 0)
        {
            const planes = clipPlanesOf(model, mask, formedWorld, clipScratch);
            block.set(planes, block.length - planes.length);
        }
        return keptFixed.lay(ensureFrame().arena);
    };

    /**
     * What `blockFor` last formed its matrices from, and what it formed. The
     * copies start as not-a-number, which no matrix compares equal to.
     */
    const formedWorld = new Float32Array(16).fill(NaN);
    const formedView = new Float32Array(16).fill(NaN);
    const formedProjection = new Float32Array(16).fill(NaN);
    const formedWorldView = new Float32Array(16);
    const formedWorldViewProjection = new Float32Array(16);
    const formedNormal = new Float32Array(16);
    const formedCameraNormal = new Float32Array(16);
    /** Where a draw's planes are formed before they go into its block: six at most. */
    const clipScratch = new Float32Array(24);
    let normalFormed = false;
    let cameraNormalFormed = false;

    /**
     * Serves a draw from a preparation already built for its state, giving it a
     * block of its own with this draw's world transform written over it.
     *
     * The tallies are per draw even where the state is not: a report that
     * counted states rather than draws would say a frame drew a fraction of
     * what it drew.
     *
     * @param {RenderModel} model
     * @param {PreparedDraw} prepared
     * @returns {PreparedDraw}
     */
    const reuse = (model, prepared)=>{
        counters.prepared.reused++;
        reportCascade(prepared);
        countLighting(model, prepared);
        prepared.uniforms = blockFor(model, prepared);
        return prepared;
    };

    /**
     * Direct3D 7 colour keying: with D3DRENDERSTATE_COLORKEYENABLE on, a
     * stage sampling a texture that has a source colour key is keyed by it
     * (Wine's ddraw7 test_ck_default). The key is the texel it names,
     * expanded as the upload expands the texture, so the shader compares like
     * with like; a compressed or unexpandable format is left unkeyed.
     *
     * @param {RenderModel} model
     * @param {{ stages: import('../webgpu/internal/pipeline.js').StageKey[],
     *     textures: (any | null)[] }} cascade
     */
    const keyStages = (model, cascade)=>{
        if ((model.renderStates.get(D3DRENDERSTATE_COLORKEYENABLE) ?? 0) === 0)
        {
            return;
        }
        keyedStages(cascade);
    };
    /** @param {Parameters<typeof keyStages>[1]} cascade */
    const keyedStages = cascade=>{
        cascade.textures.forEach((texture, index)=>{
            const raw = texture?.colorKey?.() ?? null;
            const held = texture ? textures.get(texture) : undefined;
            const info = held ? FORMAT_INFO[held.format] : undefined;
            if (raw === null || !held || !info || !TEXEL_EXPANSION[held.format])
            {
                return;
            }
            const bytes = new Uint8Array(new Uint32Array([raw >>> 0]).buffer)
                .subarray(0, info.bytesPerPixel);
            const texel = expandTexels(held.format, bytes, 1, float32);
            cascade.stages[index] = {
                ...cascade.stages[index],
                colorKey: (texel[2] << 16) | (texel[1] << 8) | texel[0],
            };
        });
    };

    /** What a draw of the fixed function was prepared at. @param {RenderModel} model */
    const preparedVersion = model=>{
        const marks = marksOf(model);
        return marks && (marks.all + contents.version | 0);
    };

    /**
     * Everything a fixed-function draw needs that is not its geometry, or null
     * when the draw cannot be rendered by what exists -- counted, not raised,
     * because the program has already been told the call succeeded.
     *
     * @param {RenderModel} model
     * @param {number} stride
     * @param {string} topology
     * @returns {PreparedDraw | null}
     */
    const prepareDraw = (model, stride, topology)=>{
        const processing = model.stageProcessing;
        if (processing.program && (processing.vertexShader !== 0 || processing.pixelShader !== 0))
        {
            const through = prepareProgram(model, stride, topology, processing.program);
            const shaders = skipShaders();
            if (through && shaders.size > 0 && (shaders.has(`vs${through.state.vertexShader}`)
                || shaders.has(`ps${through.state.pixelShader}`)))
            {
                skip('program');
                return null;
            }
            if (through && skipTextures().size > 0 && samplesSkipped(through.stageBindings))
            {
                skip('texture');
                return null;
            }
            if (through)
            {
                countLighting(model, through);
            }
            return through;
        }
        if (processing.vertexShader !== 0)
        {
            skip('vertexShader');
            return null;
        }
        if (processing.pixelShader !== 0)
        {
            skip('pixelShader');
            return null;
        }
        // A cascade cut (app.debug.stageLimit) is no state of the program's,
        // so nothing prepared before it changed can be reused.
        if (stageLimit() !== preparedLimit)
        {
            preparedLimit = stageLimit();
            preparedState = null;
            preparedCache.clear();
            fixedPiecesKept.clear();
        }
        const version = preparedVersion(model);
        if (preparedState !== null && version !== undefined && preparedState.version === version
            && preparedState.stride === stride && preparedState.topology === topology)
        {
            return reuse(model, preparedState);
        }
        // The state changed, but it may be one this frame has drawn with
        // before and kept. A program that alternates between a few states is
        // the case a one-entry cache cannot serve.
        const key = preparationKeyOf(model, processing, stride, topology);
        const cached = keptRecently(preparedCache, key);
        if (cached !== undefined)
        {
            // The key names the values, so this is the state that was built.
            // Refreshing the counters lets the next unchanged draw take the
            // cheap path above.
            sendOwed(cached.textures);
            // Drawn with too: a new texture of this state is to find them.
            /** @type {FixedPieces} */ (cached.pieces).usedAt = cached.usedAt;
            cached.version = version;
            cached.stride = stride;
            cached.topology = topology;
            preparedState = cached;
            return reuse(model, cached);
        }
        return builtDraw(model, stride, topology, key);
    };

    /** Whether a draw samples a texture whose draws are dropped (`skipTextures`). @param {PreparedDraw['stageBindings']} bindings */
    const samplesSkipped = bindings=>bindings.some(
        binding=>skipTextures().has(binding.record?.id ?? ''));

    /**
     * A fixed-function draw's preparation of its textures, kept under its key
     * (`preparationKeyOf`). All else of it is its pieces', so a texture not met before costs its
     * bindings and no state looked at again.
     *
     * @param {RenderModel} model @param {number} stride @param {string} topology
     * @param {number} key @returns {PreparedDraw | null}
     */
    const builtDraw = (model, stride, topology, key)=>{
        const piecesKey = piecesKeyOf(model, stride, topology);
        let pieces = keptRecently(fixedPiecesKept, piecesKey) ?? null;
        if (pieces === null)
        {
            pieces = fixedPiecesOf(model, stride, topology);
            if (pieces === null)
            {
                return null;
            }
            keepState(fixedPiecesKept, piecesKey, pieces);
        }
        const { samples, samplers: bound, state, template, lighting, layout, truncated } = pieces;
        /** @type {(any | null)[]} */
        const sampled = [];
        /** @type {PreparedDraw['stageBindings']} */
        const stageBindings = [];
        for (let stage = 0; stage < samples.length; stage++)
        {
            const texture = samples[stage] ? model.textures.get(stage) : null;
            sampled.push(texture);
            stageBindings.push({
                texture,
                record: texture ? textures.get(texture) : null,
                view: texture ? stageViewOf(texture, model, stage) : placeholderView(),
                sampler: bound[stage],
                // Which of those two it was, recorded rather than inferred: a
                // stage bound to the placeholder samples a texture nothing
                // wrote, and every piece of state around it still names the
                // texture the program bound.
                placeholder: !texture,
            });
        }
        if (skipTextures().size > 0 && samplesSkipped(stageBindings))
        {
            skip('texture');
            return null;
        }
        counters.prepared.built++;
        // `layout` and `textures` are the frame dump's, and are handed back
        // rather than worked out again there: both are already in hand and
        // neither can be recovered from the recorded command.
        preparedState = {
            version: preparedVersion(model),
            stride,
            topology,
            state,
            uniforms: EMPTY_BLOCK,
            template,
            packedLights: null,
            stageBindings,
            lighting,
            fogSetting: '',
            layout,
            textures: sampled,
            truncated,
            usedAt: 0,
            pieces,
            program: null,
        };
        reportCascade(preparedState);
        countLighting(model, preparedState);
        preparedState.uniforms = blockFor(model, preparedState);
        keepState(preparedCache, key, preparedState);
        return preparedState;
    };

    /** @param {any} texture */
    const isBound = texture=>texture !== null;
    /** @param {RenderModel} model
     * @param {import('../webgpu/internal/pipeline.js').StageKey[]} stages */
    const samplersOf = (model, stages)=>stages.map((stage, index)=>(stage.dimension === 'shadow'
        ? comparisonSamplerFor(model.stageStates(index)) : samplerFor(model.stageStates(index))));
    /** @param {import('../webgpu/internal/vertexformat.js').VertexLayout} declared
     * @param {number} stride */
    const declaredKeyOf = (declared, stride)=>`d${stride}:${declared.attributes
        .map(attribute=>`${attribute.name}@${attribute.stream ?? 0}.${attribute.offset}`
            + `:${attribute.format}${attribute.rgba ? 'r' : ''}`)
        .join(',')}${streamsKey(declared)}`;

    /**
     * The pieces of the state the model is in, or null for a draw that cannot be rendered.
     *
     * @param {RenderModel} model @param {number} stride @param {string} topology
     * @returns {FixedPieces | null}
     */
    const fixedPiecesOf = (model, stride, topology)=>{
        const processing = model.stageProcessing;
        /** @type {import('../webgpu/internal/vertexformat.js').VertexLayout} */
        let layout;
        /** @type {string | undefined} */
        let vertexLayoutKey;
        if ((processing.fvf & POSITION_MASK) === 0)
        {
            // A declaration no format spells: read through the layout the
            // device worked out from its elements, when the fixed-function
            // stage can read it at all. Otherwise the draw is dropped and
            // counted -- the program was already told it succeeded -- and never
            // raised into the program's thread.
            const declared = processing.fixedFunctionLayout
                ? layoutOfDeclaration(processing.fixedFunctionLayout, stride, model)
                : null;
            if (!declared)
            {
                skip('layout');
                reportLayout();
                return null;
            }
            layout = declared;
            vertexLayoutKey = declaredKeyOf(declared, stride);
        }
        else
        {
            layout = decodeFvf(processing.fvf);
            if (stride < layout.stride)
            {
                skip('stride');
                return null;
            }
            // A stride past the format's own reads each element at its offset
            // and steps over the rest, as Direct3D reads a vertex buffer bound
            // at a wider stride than its format.
            if (stride !== layout.stride)
            {
                layout = { ...layout, stride };
                vertexLayoutKey = `f${processing.fvf.toString(16)}s${stride}`;
            }
        }
        const cascade = stageCascade(model, layout, { onesOf: onesOfTexture,
            comparedOf: comparedTexture,
            ...(stageLimit() < 0 ? {} : { stageLimit: stageLimit() }) });
        keyStages(model, cascade);
        const lighting = lightingOf(model, layout);
        reportCoordGeneration(cascade.stages);
        reportWrap(model);
        const state = pipelineStateOf(model, {
            diverge: stateDiverge,
            fvf: processing.fvf,
            ...(vertexLayoutKey === undefined ? {} : { vertexLayout: layout, vertexLayoutKey }),
            topology,
            ...formatsOf(model),
            stages: cascade.stages,
            lighting,
            fog: fogApplied,
            clipping: !layout.preTransformed,
            clipDistances,
            clipsBehindEye: layout.preTransformed
                && (behindEyeAlways || model.clipsTransformed === true),
        });
        // The template carries whatever world transform and lights this draw had; the
        // block of each draw writes those fields again, here as in every later
        // draw of this state, so one draw and a hundred produce the same bytes.
        return { state, lighting, layout, truncated: cascade.truncated,
            template: uniformsOf(model, lighting, undefined, mipsApplied,
                vertexTailOf(state, layout.preTransformed)),
            samples: cascade.textures.map(isBound), samplers: samplersOf(model, cascade.stages),
            pipelineKey: null, usedAt: 0, recordedIn: 0, firstDraw: 0 };
    };

    /** @type {typeof prepareDraw} */
    const prepare = (model, stride, topology)=>{
        try
        {
            return prepareDraw(model, stride, topology);
        }
        catch (e){
            if (/** @type {any} */ (e)?.name !== 'NoRoom')
            {
                throw e;
            }
            failure(e);
            return null;
        }
    };

    /**
     * Whether a draw reads streams past zero, which a gathered point list
     * cannot follow.
     *
     * @param {PreparedDraw} prepared
     */
    const hasFurtherStreams = prepared=>((prepared.layout?.streams
        ?? prepared.program?.source?.layout?.streams)?.length ?? 0) > 0;

    /** @param {number} format D3DFMT_INDEX @returns {{ gpu: string, bytes: number } | null} */
    const indexFormatOf = format=>(format === D3DFMT_INDEX.INDEX16 ? INDEX16
        : format === D3DFMT_INDEX.INDEX32 ? INDEX32 : null);
    const INDEX16 = Object.freeze({ gpu: 'uint16', bytes: 2 });
    const INDEX32 = Object.freeze({ gpu: 'uint32', bytes: 4 });

    /**
     * Counts a buffer draw's shape (`counters.shapes`).
     *
     * @param {RenderModel} model @param {'primitive' | 'indexed'} kind @param {number} minIndex
     */
    const countShape = (model, kind, minIndex)=>{
        const shapes = counters.shapes;
        shapes[kind]++;
        const { offset = 0, stride } = model.stream;
        if (offset !== 0)
        {
            shapes.offset++;
            if (stride > 0 && offset % stride !== 0)
            {
                shapes.offsetPartial++;
            }
        }
        if (kind === 'indexed' && model.baseVertexIndex !== 0)
        {
            shapes.baseVertex++;
            shapes.maxBaseVertex = Math.max(shapes.maxBaseVertex, model.baseVertexIndex);
        }
        if (minIndex !== 0)
        {
            shapes.minIndex++;
        }
        if (model.streamAt?.(1)?.buffer)
        {
            shapes.furtherStreams++;
        }
        shapes.strides[stride] = (shapes.strides[stride] ?? 0) + 1;
        const source = model.stream.buffer;
        const locked = source ? lockedBuffers.get(source) : undefined;
        if (locked !== undefined)
        {
            locked.draws++;
            if (buffers.get(source)?.held)
            {
                locked.whileLocked++;
            }
        }
    };

    /**
     * Buffers the program has locked for writing, for `countShape`, each with
     * the counts of its size, which a draw from it adds to: a count looked up
     * by size in an object whose keys are sizes of megabytes was a
     * dictionary's read and write at every such draw.
     *
     * @typedef {{ draws: number, whileLocked: number, none: number, nooverwrite: number,
     *     discard: number }} LockCounts
     */
    /** @type {WeakMap<object, LockCounts>} */
    const lockedBuffers = new WeakMap();
    /** The same counts by buffer size. @type {Map<number, LockCounts>} */
    const lockedBySize = new Map();
    const locksByFlags = ()=>{
        /** @type {Record<string, number>} */
        const locks = {};
        for (const [size, counted] of lockedBySize)
        {
            for (const kind of /** @type {const} */ (['none', 'nooverwrite', 'discard']))
            {
                if (counted[kind])
                {
                    locks[`${size}:${kind}`] = counted[kind];
                }
            }
        }
        return locks;
    };
    /**
     * One of those counts by buffer size, for the diagnostics: the sizes a
     * draw was counted for, as the counters were kept before.
     *
     * @param {'draws' | 'whileLocked'} which
     * @returns {Record<string, number>}
     */
    const lockedCounts = which=>{
        /** @type {Record<string, number>} */
        const counts = {};
        for (const [size, counted] of lockedBySize)
        {
            if (counted[which] > 0)
            {
                counts[size] = counted[which];
            }
        }
        return counts;
    };

    /**
     * The geometry a draw hands `record`, which copies it at once: one object
     * every draw fills, where a literal each was garbage.
     *
     * @param {any} vertices @param {any} indices  null for vertices in order
     * @param {number} count @param {number} [first] @param {number} [baseVertex]
     */
    const geometryOf = (vertices, indices, count, first = 0, baseVertex = 0)=>{
        scratchGeometry.vertices = vertices;
        scratchGeometry.indices = indices;
        scratchGeometry.count = count;
        scratchGeometry.first = first;
        scratchGeometry.baseVertex = baseVertex;
        return scratchGeometry;
    };
    /** @type {{ vertices: any, indices: any, count: number, first: number, baseVertex: number }} */
    const scratchGeometry = { vertices: null, indices: null, count: 0, first: 0, baseVertex: 0 };

    /**
     * Stream zero's buffer bound at `start` bytes, in one binding every draw
     * writes over: `record` copies it into the command's own.
     *
     * @param {any} gpu @param {number} start
     */
    const streamBinding = (gpu, start)=>{
        scratchStream.gpu = gpu;
        scratchStream.offset = start;
        return scratchStream;
    };
    const scratchStream = { gpu: /** @type {any} */ (null), offset: 0 };

    /**
     * An index buffer bound at an offset in a format, in one binding every
     * draw writes over, as `streamBinding`'s.
     *
     * @param {any} gpu @param {number} offset @param {string} format
     */
    const indexBinding = (gpu, offset, format)=>{
        scratchIndex.gpu = gpu;
        scratchIndex.offset = offset;
        scratchIndex.format = format;
        return scratchIndex;
    };
    const scratchIndex = { gpu: /** @type {any} */ (null), offset: 0, format: '' };

    /**
     * An indexed point list's vertices in index order: a point is drawn as an
     * instance, and an instance is read in order, never through an index.
     *
     * @param {any} source  the guest's buffer
     * @param {number} base  where its vertex zero lies
     * @param {IndexOrder} order @param {number} stride
     */
    const gatheredPoints = (source, base, order, stride)=>{
        let lowest = Infinity;
        let highest = -1;
        for (let index = 0; index < order.length; index++)
        {
            const at = indexAt(order, index);
            lowest = Math.min(lowest, at);
            highest = Math.max(highest, at);
        }
        const entry = bufferFor(source);
        const from = base + lowest * stride;
        const to = Math.min(base + (highest + 1) * stride, source.length);
        const range = !(to > from) ? new Uint8Array(0)
            : entry.system ? new GuestSpan(guest, source.base + from, to - from)
                : entry.gpu.bytes(from, to - from);
        return scratchVertices.gather(range, order, stride, lowest);
    };

    /**
     * A strip or fan rewritten as a list, written to the scratch ring.
     *
     * @param {any} vertices
     * @param {number} type
     * @param {IndexOrder} indices  in strip or fan order
     * @param {number} baseVertex
     * @param {number} fill  D3DFILL; SOLID rewrites a strip or fan as a list.
     */
    const expandedGeometry = (vertices, type, indices, baseVertex, fill)=>geometryOf(vertices,
        scratchIndices.list(type, indices, fill), listLength(type, indices.length, fill), 0,
        baseVertex);

    /**
     * A draw of vertices in order rewritten as a list: the list depends on
     * nothing but the type, the count and the fill, so each is made once --
     * a program's fans of four, drawn by the hundred every frame, were each
     * rewritten from an array of the numbers counted out again. Never more
     * than a few hundred kept: a count that changes every draw starts over.
     *
     * @type {Map<number, { bytes: Uint8Array, size: number }>}
     */
    const ascendingLists = new Map();

    /**
     * @param {any} vertices
     * @param {number} type
     * @param {number} count
     * @param {number} baseVertex
     * @param {number} fill
     */
    const ascendingGeometry = (vertices, type, count, baseVertex, fill)=>{
        // A type and a fill are each under eight.
        const key = (count * 8 + type) * 8 + fill;
        let list = ascendingLists.get(key);
        if (!list)
        {
            const made = listOf(type, ascending(count), fill);
            if (ascendingLists.size >= 256)
            {
                ascendingLists.clear();
            }
            list = { bytes: new Uint8Array(made.buffer), size: made.BYTES_PER_ELEMENT };
            ascendingLists.set(key, list);
        }
        const indices = scratchIndices.take(list.bytes, list.bytes.length);
        indices.format = list.size === 2 ? 'uint16' : 'uint32';
        return geometryOf(vertices, indices, list.bytes.length / list.size, 0, baseVertex);
    };

    /**
     * Whether a draw from vertices in order is rewritten as a list: a fan
     * always, and a strip under flat shading, whose odd triangles WebGPU
     * would otherwise take their colours from the wrong vertex -- its strip
     * reorders them to keep the winding, and the first vertex is the one flat
     * interpolation reads.
     *
     * @param {RenderModel} model @param {number} type
     */
    const listed = (model, type)=>type === D3DPT.TRIANGLEFAN
        || (type === D3DPT.TRIANGLESTRIP && isFlatShaded(model));

    /**
     * Whether an indexed strip is drawn as one, from the program's own index
     * buffer, rather than rewritten as a list on every draw: a line strip, or
     * a triangle strip not flat-shaded (`listed`), whose indices hold no
     * WebGPU restart value. A strip pipeline with an index format reads
     * 0xFFFF (0xFFFFFFFF) as the end of one strip and the start of another,
     * where Direct3D draws that vertex; a scan of the indices is far cheaper
     * than the rewrite it spares.
     *
     * @param {RenderModel} model @param {number} type
     * @param {{ bytes: number, gpu: string }} format
     * @param {number} from @param {number} length  the draw's indices in their buffer
     */
    const nativeStrip = (model, type, format, from, length)=>{
        // `app.debug.bufferLocks('liststrips')`: every strip rewritten as a
        // list, as before strips were drawn as strips -- a debugging aid.
        if (liveDump?.bufferLocks === 'liststrips')
        {
            return false;
        }
        if (type !== D3DPT.LINESTRIP
            && (type !== D3DPT.TRIANGLESTRIP || isFlatShaded(model)))
        {
            return false;
        }
        const entry = bufferFor(model.indices);
        return entry.system
            ? !restartsIn(entry, from / format.bytes, (from + length) / format.bytes)
            : !indicesFrom(entry.gpu.bytes(from, length), format.bytes)
                .includes(format.bytes === 2 ? 0xffff : 0xffffffff);
    };

    /**
     * The fill mode a draw's triangles are drawn under; anything that is not
     * a triangle is SOLID, as D3DRS_FILLMODE leaves it. WebGPU cannot cull a
     * line or a point, so a culled wireframe also draws its back faces'
     * edges, where Direct3D culls the triangle before it is turned to lines.
     *
     * @param {RenderModel} model @param {number} type
     */
    const fillOf = (model, type)=>{
        if (type !== D3DPT.TRIANGLELIST && type !== D3DPT.TRIANGLESTRIP
            && type !== D3DPT.TRIANGLEFAN)
        {
            return D3DFILL.SOLID;
        }
        const fill = model.renderStates.get(D3DRS.FILLMODE) ?? D3DFILL.SOLID;
        return fill === D3DFILL.POINT || fill === D3DFILL.WIREFRAME ? fill : D3DFILL.SOLID;
    };

    /** @type {Readonly<Record<number, string>>} the topology a fill mode draws triangles as */
    const FILLED = Object.freeze({
        [D3DFILL.POINT]: 'point-list',
        [D3DFILL.WIREFRAME]: 'line-list',
    });

    /** The vertices zero to count, which is what a non-indexed fan is a fan of. */
    const ascending = (/** @type {number} */ count)=>
        Uint32Array.from({ length: count }, (_, index)=>index);

    const renderer = {
        /**
         * The program is about to write into a buffer's storage in guest
         * memory. The backend's lock is taken now, under the same flags, so
         * that a DISCARD renames before any draw recorded after it.
         *
         * @param {any} buffer @param {number} offset @param {number} length
         * @param {number} flags D3DLOCK
         */
        lockBuffer(buffer, offset, length, flags){
            if ((flags & D3DLOCK.READONLY) !== 0)
            {
                return;
            }
            const entry = bufferFor(buffer);
            const kind = (flags & D3DLOCK.NOOVERWRITE) !== 0 ? 'nooverwrite'
                : (flags & D3DLOCK.DISCARD) !== 0 ? 'discard' : 'none';
            let counted = lockedBuffers.get(buffer);
            if (!counted)
            {
                counted = lockedBySize.get(buffer.length);
                if (!counted)
                {
                    counted = { draws: 0, whileLocked: 0, none: 0, nooverwrite: 0, discard: 0 };
                    lockedBySize.set(buffer.length, counted);
                }
                lockedBuffers.set(buffer, counted);
            }
            counted[kind]++;
            verify?.locked(buffer, flags, offset, length);
            // A managed buffer's first lock sends all of it: the first time
            // Direct3D puts its system copy where the GPU reads it, it puts
            // the whole of it, and a program that wrote past the range it
            // locked is drawn with those bytes (Wine's test_max_index16 locks
            // four vertices and writes the 65 536th).
            if (entry.fresh)
            {
                entry.fresh = false;
                offset = 0;
                length = buffer.length;
            }
            // `app.debug.bufferLocks('rename')`: every lock renames, so what a
            // queued draw reads is never written over -- for telling a defect
            // in following what draws read apart from one elsewhere.
            if (entry.system)
            {
                entry.held = { offset, length };
                return;
            }
            entry.held = entry.gpu.lock(offset, length, liveDump?.bufferLocks === 'rename'
                ? LockFlags.RENAME : lockFlagsOf(flags, LockFlags));
        },

        /**
         * A buffer moved onto another of its storages (`storages.js`): its
         * copy on the GPU is renamed as for a DISCARD, so a draw recorded
         * before reads what it was made with, and the draws after take what
         * they read of the new storage out of guest memory (`readHeld`), its
         * pages all unseen. A buffer the device holds locked keeps its copy:
         * the recording lets go of its lock before it moves it.
         *
         * @param {any} buffer
         */
        renameBuffer(buffer){
            verify?.moved(buffer);
            const entry = buffers.get(buffer);
            if (!entry || entry.held)
            {
                return;
            }
            entry.gpu.discard();
        },

        /**
         * The bytes the program wrote are read from guest memory now, and only
         * the locked range: after a DISCARD the rest of the buffer is
         * undefined by contract, and resending it would be the §14.1 traffic.
         * Bytes handed over -- a record's copy -- are the buffer's from its
         * start instead.
         *
         * @param {any} buffer @param {ByteSource} [bytes]
         */
        unlockBuffer(buffer, bytes){
            const unlocks = counters.shapes.unlocks;
            unlocks[buffer.length] = (unlocks[buffer.length] ?? 0) + 1;
            const entry = buffers.get(buffer);
            if (!entry || !entry.held)
            {
                return;
            }
            const held = entry.held;
            // Fill the staging range directly, even when the pages behind
            // the lock do not form one window.
            const tracked = bytes ? null : writtenOf(buffer, entry.gpu);
            if (entry.system)
            {
                // Each part written alone: what lies between may be the program's next
                // lock's, on its way ahead of a device played after it.
                const { offset, length } = held;
                const count = tracked ? unsentSpans(tracked, buffer, offset, offset + length) : 0;
                for (let index = 0; index < count; index += 2)
                {
                    sendSystem(buffer, entry.gpu, UNSENT_SPANS[index], UNSENT_SPANS[index + 1]);
                }
                if (!tracked)
                {
                    sendSystem(buffer, entry.gpu, offset, offset + length);
                }
                entry.held = null;
                return;
            }
            entry.gpu.writeOver(held);
            if (tracked)
            {
                // What was written of the lock's range, as it is: nothing else
                // of it can differ from what the buffer holds, and read by a device
                // played later it may already be what the program wrote after.
                const count = unsentSpans(tracked, buffer, held.offset, held.offset + held.length);
                let first = held.length;
                let last = 0;
                for (let index = 0; index < count; index += 2)
                {
                    const start = UNSENT_SPANS[index];
                    const size = UNSENT_SPANS[index + 1] - start;
                    first = Math.min(first, start - held.offset);
                    last = Math.max(last, start - held.offset + size);
                    guest.snapshot(buffer.base + start, size, held.bytes, start);
                }
                entry.gpu.unlock(held, Math.min(first, last), last);
                entry.held = null;
                return;
            }
            if (held.length < DIFFED_UNLOCK)
            {
                if (bytes)
                {
                    putBytes(held.bytes, held.offset, bytes, held.offset, held.length);
                }
                else
                {
                    guest.snapshot(buffer.base + held.offset, held.length, held.bytes, held.offset);
                }
                entry.gpu.unlock(held);
                entry.held = null;
                return;
            }
            // A large lock sends only what changed against what the buffer
            // holds: Direct3D 7 locks a vertex buffer whole, and a program
            // that appends a model at a time under NOOVERWRITE uploaded the
            // whole buffer at every unlock -- 384 KB, 93,000 times, most of
            // Dungeon Siege's engine thread.
            firstChange = 0;
            endChange = 0;
            if (bytes instanceof GuestSpan)
            {
                bytes.guest.foldBytes(bytes.address + held.offset, held.length, stageChanges,
                    held.data);
            }
            else if (bytes)
            {
                stageChanges(held.data, 0, bytes.subarray(held.offset, held.offset + held.length));
            }
            else
            {
                guest.foldBytes(buffer.base + held.offset, held.length, stageChanges, held.data);
            }
            entry.gpu.unlock(held, firstChange, endChange);
            entry.held = null;
        },

        /**
         * Takes a texture the device created into the renderer's care: from
         * now on an unlock of its top level marks it for upload before the
         * next draw that samples it.
         *
         * @param {any} texture
         * @param {{ width: number, height: number, format: number, levels?: number,
         *           usage?: number, depth?: number, gpuLevels?: number }} desc
         *        `depth` is a volume's; `gpuLevels` more than `levels` for a
         *        texture whose lower levels the device makes.
         */
        trackTexture(texture, desc){
            const levels = desc.levels ?? 1;
            // A cube map's six faces are six layers of one texture; a face's
            // level is a subresource numbered face * levels + level.
            const faces = texture.cube === true ? 6 : 1;
            // The GPU's copy of a texture that makes its own levels holds the
            // whole chain, of which the program sees the top.
            const gpuLevels = desc.gpuLevels ?? levels;
            // A depth texture (a shadow map) is drawn into as the depth
            // buffer and never written by the guest, which cannot lock one of
            // the default pool, whatever usage it was made with.
            const target = ((desc.usage ?? 0) & (D3DUSAGE.RENDERTARGET | D3DUSAGE.DEPTHSTENCIL))
                !== 0 || FORMAT_INFO[desc.format]?.depth === true;
            const entry = {
                gpu: null, dirty: !target, base: 0,
                // Its storage from there, to the byte: another's lies right after it. Counted
                // once, as `takeUpAt` asks every texture thousands of times a level's first frame.
                bytes: 0,
                levels, faces, texture, gpuLevels,
                autogen: gpuLevels > levels,
                volume: texture.volume === true,
                // A render-target texture is written by the GPU as well as
                // by the guest, so its uploads have to keep their place in
                // the frame; see `uploadTexels`. A copy landing in a plain
                // texture turns this on too.
                // So is one whose levels the GPU makes from the top.
                ordered: target || gpuLevels > levels,
                // Every level, until each has been uploaded once: a program
                // fills the chain it asked for, and a chain sampled with a
                // level missing shows the gap at the distance that level
                // covers. Not a render target's: what it holds before it is
                // drawn into is undefined, the program cannot lock it, and
                // the GPU's texture starts out as zeroes; a copy into it marks
                // what it wrote. Crysis made four (2560x1600 down to 320x200)
                // and let them go every frame of a view toward the sea, and
                // 22 MB of zeroes went up for them each frame.
                dirtyLevels: new DirtyLevels(levels * faces),
                serial: nextTextureId,
                id: `t${nextTextureId++}`,
                // The frame whose draws counted it (`frameStats.textures`).
                countedIn: -1,
                sampledAs: sampledAsFormat(desc.format),
                ...desc,
            };
            target || entry.dirtyLevels.addFresh();
            textures.set(texture, entry);
            roster.add(entry);

            // The last release gives the texture's guest storage back. Its GPU
            // texture outlives that for as long as a stage still binds it --
            // a binding holds its texture without a public reference, and a
            // program may release its own and go on drawing -- and goes at the
            // first present that finds it bound nowhere, after that frame's
            // replay.
            if (texture.counter)
            {
                texture.counter.whenZero = ()=>{
                    roster.delete(entry);
                    staleMips.delete(entry);
                    released.add(entry);
                };
                // A state block may keep it past that, and bind it again.
                texture.counter.whenLetGo = ()=>released.add(entry);
            }

            /**
             * @param {number} level
             * @param {{ left: number, top: number, right: number, bottom: number } | null} [part]
             */
            const soiled = (level, part)=>soil(entry, level, part);
            /**
             * Whether an unlock leaves the GPU's copy as it is: a managed
             * texture's does after a read-only lock or one that asked for no
             * dirty update, until AddDirtyRect says otherwise (Wine's d3d8 and
             * d3d9 add_dirty_rect_test). Any other pool's lock writes the
             * texture it draws from.
             *
             * @param {number} flags  D3DLOCK
             */
            const keepsCopy = flags=>texture.pool === D3DPOOL.MANAGED
                && (flags & (D3DLOCK.READONLY | D3DLOCK_NO_DIRTY_UPDATE)) !== 0;
            // A level of detail changes how the texture is sampled, which the
            // prepared state of the draw in hand holds: it is prepared again.
            const setLod = texture.SetLOD;
            if (typeof setLod === 'function')
            {
                texture.SetLOD = (/** @type {number} */ lod)=>{
                    const was = setLod.call(texture, lod);
                    if (texture.GetLOD() !== was)
                    {
                        contents.raise();
                    }
                    return was;
                };
            }
            // Else it goes up at its first draw, with all a level of a game loaded before it.
            if (texture.pool !== D3DPOOL.SYSTEMMEM)
            {
                texture.PreLoad = ()=>{
                    uploadIfDirty(texture, false);
                };
            }
            if (texture.volume === true)
            {
                trackVolumeLevels(texture, entry, soiled,
                    (/** @type {any} */ volume)=>keepsCopy(volume?.lockFlags ?? 0));
                return;
            }
            // An unlock adds to the dirty region the rectangle its lock named, and all of the
            // level for one that named none (Wine's d3d9 add_dirty_rect_test).
            texture.watchUnlocks((/** @type {number} */ place, /** @type {number} */ flags,
                /** @type {{ left: number, top: number, right: number, bottom: number }
                 *     | null} */ rect)=>
            {
                if (!keepsCopy(flags))
                {
                    soiled(place, rect);
                }
            });
            const addDirtyRect = texture.AddDirtyRect;
            if (typeof addDirtyRect === 'function')
            {
                texture.AddDirtyRect = (/** @type {any} */ rect, /** @type {number} */ face = 0)=>{
                    const hr = addDirtyRect.call(texture, rect, face);
                    if (hr === D3D_OK)
                    {
                        for (let level = 0; level < levels; level++)
                        {
                            // The top level's rectangle, as it covers each
                            // level below: rounded outwards.
                            soiled(face * levels + level, rect ? {
                                left: rect.left >> level, top: rect.top >> level,
                                right: Math.min(levelExtent(desc.width, level),
                                    Math.ceil(rect.right / (1 << level))),
                                bottom: Math.min(levelExtent(desc.height, level),
                                    Math.ceil(rect.bottom / (1 << level))),
                            } : undefined);
                        }
                    }
                    return hr;
                };
            }
            // Each level's storage is reachable through the level's own
            // surface too -- one object however many times it is asked for --
            // and a copy names that rather than the texture it belongs to. The
            // surfaces are made on demand, so each is known as it is handed out.
            const surfaceLevel = texture.GetSurfaceLevel;
            const cubeSurface = texture.GetCubeMapSurface;
            /** @param {any} surface @param {number} face @param {number} level */
            const known = (surface, face, level)=>{
                if (surface && !textures.has(surface))
                {
                    textures.set(surface, entry);
                    surfaceLevels.set(surface, level);
                    surfaceFaces.set(surface, face);
                }
            };
            texture.GetSurfaceLevel = (/** @type {number} */ level, /** @type {any} */ out)=>{
                const hr = surfaceLevel.call(texture, level, out);
                known(hr === D3D_OK ? out.surface : null, 0, level);
                return hr;
            };
            if (faces === 6)
            {
                /** @param {number} face @param {number} level @param {any} out */
                texture.GetCubeMapSurface = (face, level, out)=>{
                    const hr = cubeSurface.call(texture, face, level, out);
                    known(hr === D3D_OK ? out.surface : null, face, level);
                    return hr;
                };
            }
            if (entry.autogen)
            {
                texture.GenerateMipSubLevels = ()=>markMips(entry);
            }
            if (texture.kept !== false)
            {
                entry.base = texture.levelBase(0, 0);
                entry.bytes = texture.levelBase(faces - 1, levels - 1) - entry.base
                    + surfaceBytes(desc.format, levelExtent(desc.width, levels - 1),
                        levelExtent(desc.height, levels - 1));
            }
        },

        /**
         * A texture or a render target drawn with as a share's from now on: with the texture
         * the share has, or its own, which the share is given.
         *
         * @param {any} resource @param {import('../internal/sharing.js').Share} share
         */
        share(resource, share){
            const sharing = /** @type {import('../internal/sharing.js').Sharing} */ (
                options.sharing);
            const entry = textures.get(resource);
            const { format } = entry ?? { format: describe(resource).Format };
            const { width, height, levels } = share.size;
            const stored = gpuFormatOf(format, width, height, compressedTextures === true, float32);
            const descriptor = { width, height, format: stored,
                viewFormats: srgbViewFormats(stored),
                ...narrowed(format), mipLevelCount: levels, label: 'shared',
                usage: TextureUsage.RENDER_ATTACHMENT | TextureUsage.TEXTURE_BINDING
                    | TextureUsage.COPY_SRC | TextureUsage.COPY_DST };
            // Made of the backend all the process's devices have: it outlives this one.
            const made = share.texture ?? sharing.backend.createSurface(descriptor).texture;
            const gpu = backend.surfaceOver(sharing.use(share, made), descriptor);
            if (!entry)
            {
                surfaces.set(resource, gpu);
                return;
            }
            // What it holds is the share's, whoever writes it: not what lies in this device's
            // memory, which nothing has written.
            entry.gpu = gpu;
            entry.ordered = true;
            entry.dirty = false;
            entry.dirtyLevels.clear();
        },

        /**
         * Says that something other than a lock has written a texture's top
         * level, which is how a copy between surfaces reaches a texture that is
         * not lockable at all.
         *
         * A resource this renderer does not track is not an error: only a
         * texture is ever uploaded from guest memory, so a copy into anything
         * else has nothing to invalidate.
         *
         * @param {any} resource  A texture, or the surface of its top level.
         * @param {{ left: number, top: number, right: number, bottom: number }} [part]  of it
         */
        markDirty(resource, part){
            const tracked = textures.get(resource);
            if (tracked)
            {
                soil(tracked, (surfaceFaces.get(resource) ?? 0) * tracked.levels
                    + (surfaceLevels.get(resource) ?? 0), part);
                return;
            }
            // A render target that is not a texture level: its bytes go up
            // at its next use on the GPU, in the order of the frame. A plain
            // surface has no GPU copy to bring up to date.
            const desc = describe(resource);
            if ((desc.Usage & D3DUSAGE.RENDERTARGET) === 0 || FORMAT_INFO[desc.Format].depth)
            {
                return;
            }
            if (!part || (part.left === 0 && part.top === 0 && part.right === desc.Width
                && part.bottom === desc.Height))
            {
                dirtyTargets.add(resource);
                return;
            }
            targetPart(resource, desc, part);
        },

        /**
         * The program's last reference to a buffer went: its GPU memory goes back, as a
         * texture's does, once no stream binds it and the frames that drew from it are replayed.
         * A program that loads a level makes and drops buffers by the ten thousand, and each one
         * kept its storage and its staging copy for the rest of the run.
         *
         * @param {any} buffer
         */
        bufferReleased(buffer){
            const made = buffers.get(buffer);
            if (made !== undefined)
            {
                releasedBuffers.set(buffer, made);
            }
        },

        /**
         * An update into a texture with no storage of its own (`LevelsUpdate`).
         *
         * @param {{ count: number, written: any[], moves: any[], parts: any[] }} update
         */
        takeFrom({ count, written, moves, parts }){
            sendFilled();
            for (let k = 0; k < count; k++)
            {
                const into = textures.get(written[k]);
                try
                {
                    takeLevel(into, (surfaceFaces.get(written[k]) ?? 0) * into.levels
                        + (surfaceLevels.get(written[k]) ?? 0), moves[k], parts[k]);
                    into.uploads = (into.uploads || 0) + 1;
                    frameStats.uploads++;
                }
                catch (e){
                    failure(e);
                }
            }
            contents.raise();
        },

        /**
         * `markDirty` of what the call being made wrote itself, a texture's taken up now: in the
         * graphics worker those bytes are lent for this call alone, and the program may write
         * there again before the draw that samples them is played. In the program's own thread the
         * same, though the draw could wait: one rule, and both give the GPU one list of calls.
         *
         * @param {any} resource
         * @param {{ left: number, top: number, right: number, bottom: number }} [part]  of it
         */
        takeUp(resource, part){
            if (!textures.has(resource))
            {
                this.markDirty(resource, part);
            }
            else
            {
                sendFilled();
                const tracked = textures.get(resource);
                const { usedIn } = tracked;
                try
                {
                    // A part of it that waited goes first: between that and this may be what
                    // nobody handed over.
                    if (tracked.dirtyLevels.part((surfaceFaces.get(resource) ?? 0)
                        * tracked.levels + (surfaceLevels.get(resource) ?? 0)) !== null)
                    {
                        uploadIfDirty(resource.container ?? resource);
                        tracked.usedIn = usedIn;
                    }
                    this.markDirty(resource, part);
                    uploadIfDirty(resource.container ?? resource);
                    // No draw has read it for that: the next update need not wait its turn.
                    tracked.usedIn = usedIn;
                }
                catch (e){
                    // Dirty, whichever of the two, and tried again by the draw that samples it.
                    this.markDirty(resource, part);
                    failure(e);
                }
            }
        },

        /**
         * A rectangle of one surface into another, on the GPU, when both live
         * there: a render target's pixels are the GPU's and nothing else has
         * them. Answers false when the copy is not one this can make -- a
         * plain surface on either side, a depth format or two formats the GPU
         * stores differently -- and the caller then moves guest bytes as before.
         * Two levels or faces of one texture are copied as two textures are; a
         * surface onto itself goes by way of another, as WebGPU copies no
         * subresource into itself.
         *
         * @param {any} source
         * @param {{ left: number, top: number, right: number, bottom: number }} rect
         * @param {any} destination @param {{ x: number, y: number }} point
         * @returns {boolean}
         */
        copySurface(source, rect, destination, point){
            sendFilled();
            if (!onGpu(source) || !onGpu(destination))
            {
                return false;
            }
            // DXT1 has two forms on a device of ASTC, and what a copy brings is in no guest memory
            // to be sent again in the other: a texture is of texels from its first copy on.
            for (const surface of compressedTextures === 'astc' ? [source, destination] : [])
            {
                const given = textures.get(surface);
                if (given && given.decoded !== true && S3TC_OF[given.format] === 'dxt1')
                {
                    decodedFromNow(given);
                }
            }
            const from = surfaceFor(source);
            const into = surfaceFor(destination);
            if (from.format !== into.format)
            {
                return false;
            }
            const tracked = textures.get(destination);
            if (tracked)
            {
                // The GPU has written this texture now; its uploads from
                // here on keep their place in the frame.
                tracked.ordered = true;
                if ((surfaceLevels.get(destination) ?? 0) === 0)
                {
                    markMips(tracked);
                }
            }
            const { commands } = ensureFrame();
            const width = rect.right - rect.left;
            const height = rect.bottom - rect.top;
            if (source === destination)
            {
                const between = backend.createSurface({ width, height, format: from.format,
                    label: 'target-snapshot',
                    usage: TextureUsage.COPY_SRC | TextureUsage.COPY_DST });
                commands.copy(from, rect.left, rect.top, between, 0, 0, width, height);
                commands.copy(between, 0, 0, into, point.x, point.y, width, height);
                retiring.push(between);
                return true;
            }
            commands.copy(from, rect.left, rect.top, into, point.x, point.y, width, height);
            return true;
        },

        /**
         * Every managed texture's levels taken up again from guest memory, as
         * EvictManagedResources has the runtime do: what a lock that asked for
         * no dirty update wrote reaches the GPU then (Wine's d3d9
         * add_dirty_rect_test).
         */
        evictManaged(){
            for (const entry of roster)
            {
                if (entry.texture.pool !== D3DPOOL.MANAGED || entry.volume)
                {
                    continue;
                }
                entry.dirtyLevels.addAll();
                entry.dirty = true;
                contents.raise();
            }
        },

        /**
         * One depth surface's depths and stencil into another of the same
         * size and format, on the GPU: StretchRect between depth surfaces.
         *
         * @param {any} source @param {any} destination
         * @returns {boolean}
         */
        copyDepth(source, destination){
            sendFilled();
            const from = surfaceFor(source);
            const into = surfaceFor(destination);
            if (from === into || from.width !== into.width || from.height !== into.height
                || from.format !== into.format)
            {
                return false;
            }
            // WebGPU copies a depth and stencil texture whole, both aspects.
            ensureFrame().commands.copy(from, 0, 0, into, 0, 0, into.width, into.height);
            return true;
        },

        /**
         * The GPU surfaces behind a list of target surfaces moved one place
         * down: each takes the next one's, and the last the first's. A
         * present's flip of a chain's back buffers.
         *
         * @param {readonly any[]} list
         */
        rotateSurfaces(list){
            const behind = list.map(surface=>surfaceFor(surface));
            list.forEach((surface, index)=>surfaces.set(surface,
                behind[(index + 1) % behind.length]));
        },

        /**
         * A rectangle of one surface drawn over a rectangle of another on the GPU, at any
         * scale and between any two colour formats it renders -- StretchRect's stretch,
         * point or linear as the program asked. False when either side is not the GPU's,
         * or both are one texture, and the caller says it cannot.
         *
         * @param {any} source
         * @param {{ left: number, top: number, right: number, bottom: number }} rect
         * @param {any} destination
         * @param {{ left: number, top: number, right: number, bottom: number }} destRect
         * @param {boolean} linear
         * @returns {boolean}
         */
        stretchSurface(source, rect, destination, destRect, linear){
            sendFilled();
            if (!onGpu(destination))
            {
                return false;
            }
            const from = onGpu(source) ? surfaceFor(source) : plainSurfaceFor(source);
            if (!from)
            {
                return false;
            }
            const into = surfaceFor(destination);
            // One subresource on both sides is refused; two levels or faces of
            // one texture are each their own view, read from one, drawn into
            // the other.
            const same = from.texture === into.texture
                && (from.mipLevel ?? 0) === (into.mipLevel ?? 0)
                && (from.layer ?? 0) === (into.layer ?? 0);
            if (same || !from.view)
            {
                return false;
            }
            const tracked = textures.get(destination);
            if (tracked)
            {
                tracked.ordered = true;
                if ((surfaceLevels.get(destination) ?? 0) === 0)
                {
                    markMips(tracked);
                }
            }
            stretchOnto(from, into, rect, destRect, linear);
            return true;
        },

        /**
         * What has been recorded so far goes to the GPU with nothing shown:
         * the frame of a swap chain whose picture has nowhere to go is still
         * drawn, into targets that later draws and reads find as it left them.
         */
        /**
         * An occlusion query, as the device keeps it: the count its last
         * BEGIN opened, and the one its last END closed.
         *
         * @returns {{ open: any, latest: any, block: number, measurement: number }}
         */
        createOcclusionQuery(){
            return { open: null, latest: null, block: NO_BLOCK, measurement: 0 };
        },

        /**
         * Counts the samples of every draw from here to the query's END,
         * in this frame's order; a BEGIN while it counts starts again.
         *
         * @param {{ open: any, latest: any }} query
         */
        beginOcclusion(query){
            query.open = occlusionCount();
            const frame = ensureFrame();
            frame.occlusion = true;
            frame.commands.push(query.open.begin);
        },

        /** @param {{ open: any, latest: any, block: number, measurement: number }} query */
        endOcclusion(query){
            const count = query.open ?? occlusionCount();
            const before = query.latest;
            if (before)
            {
                before.current = false;
                before.value === null || spareCounts.push(before);
            }
            query.open = null;
            query.latest = count;
            // The measurement this END closes, where the device was told it goes.
            count.block = query.block;
            count.measurement = query.measurement;
            query.block = NO_BLOCK;
            const frame = ensureFrame();
            count.recording = frame;
            count.endedAt = clock();
            frame.occlusion = true;
            frame.commands.push(count.end);
        },

        /**
         * Where a query's answer stands: counting still, never asked, done,
         * or on its way. Flushing sends the frame its END was recorded in to
         * the GPU, which is what has to happen before it can come back.
         *
         * @param {{ open: any, latest: any }} query
         * @param {boolean} flush
         * @returns {{ state: 'building' | 'none' } | { state: 'done', value: number }
         *     | { state: 'pending', settled: Promise<number> }}
         */
        occlusionResult(query, flush){
            if (query.open)
            {
                return { state: 'building' };
            }
            const count = query.latest;
            if (!count)
            {
                return { state: 'none' };
            }
            if (count.value !== null)
            {
                return { state: 'done', value: count.value };
            }
            if (liveDump?.occlusion === 'visible')
            {
                // Asked on a running program: every count as if all its
                // samples passed, to see what the program hides by its counts.
                return { state: 'done', value: OCCLUSION_ALL_VISIBLE };
            }
            if (flush && recording && count.recording === recording)
            {
                this.submit();
            }
            return { state: 'pending', settled: whenSettled(count) };
        },

        /**
         * @param {boolean} [presented]  by a present whose picture nobody sees: a frame as any
         * @returns {Promise<void>} settled when this frame has been submitted
         */
        submit(presented = false){
            const recorded = ensureFrame();
            recording = null;
            recorded.cut = backend.markPresent();
            recorded.dump = dump;
            if (dump.length > 0)
            {
                submittedDump.push(dump);
            }
            dump = [];
            kept = 0;
            recorded.index = -1;
            recorded.ticket = presented ? options.frames?.recorded() ?? 0 : 0;
            chain = chain.then(recorded.replayed);
            return chain;
        },

        /**
         * A surface's pixels as the GPU holds them at this point of the
         * frame, for a program that reads its target back.
         *
         * What has been recorded so far is replayed and submitted without a
         * present, and the surface copied out after it: the one case where a
         * frame reaches the queue in more than one piece, and the program
         * asked for exactly that. Rows are four bytes a pixel in the
         * surface's GPU format, blue first.
         *
         * A depth buffer is not read here: its depths are numbers in the
         * program's own depth format, which `readDepth` brings out. Asked of
         * one, the read is lost, said, and answers null; the guest's bytes
         * stay as they were.
         *
         * @param {any} surface a d3d8 surface
         * @param {(pixels: Uint8Array) => void} [consume]
         *     A synchronous reader that needs no copy of them: `data` is empty then.
         * @returns {Promise<{ width: number, height: number, data: Uint8Array } | null>}
         */
        readSurface(surface, consume){
            const gpu = surfaceFor(surface);
            if (gpu?.format && /^(depth|stencil)/.test(gpu.format))
            {
                failure(`a read back of a ${gpu.format} depth buffer into the program's memory`
                    + ' (a lock) is not made: the program reads the bytes it last wrote');
                return Promise.resolve(null);
            }
            return readOut(consume ? { pixelsOf: gpu, consume } : gpu);
        },

        /**
         * A depth surface's depths as the GPU holds them at this point of the
         * frame, 0 to 1 a texel by rows, and its stencil where it has one:
         * what a program that locks its depth buffer reads, once put in its
         * depth format. Null for a surface that is not a depth one, or one of
         * several samples, which is said.
         *
         * @param {any} surface a d3d8 surface
         * @param {(depths: Float32Array, stencils: Uint8Array | null) => void} [consume]
         *     A synchronous reader that needs no independent copy.
         * @returns {Promise<{ width: number, height: number, depths: Float32Array,
         *     stencils: Uint8Array | null, release: () => void } | null | void>}
         */
        readDepth(surface, consume){
            const gpu = surfaceFor(surface);
            if (!gpu?.format || !/^depth/.test(gpu.format) || (gpu.sampleCount ?? 1) > 1)
            {
                failure(`a read back of depths from a ${gpu?.format ?? 'missing'} surface`
                    + `${(gpu?.sampleCount ?? 1) > 1 ? ' of several samples' : ''} is not made`);
                return Promise.resolve(null);
            }
            return readOut({ depthOf: gpu, built: backend.depthPipelines(gpu.format), consume });
        },

        /**
         * A depth surface given depths, 0 to 1 a texel by rows, and a stencil
         * where it has one, at this point of the frame: what a program wrote
         * into its depth buffer through a lock or a blit, drawn into the GPU's
         * copy (`webgpu/internal/depth.js`).
         *
         * @param {any} surface a d3d8 surface
         * @param {number} count
         * @param {(target: ReturnType<typeof depthWriteBuffer>) => void} fill
         */
        writeDepth(surface, count, fill){
            const gpu = surfaceFor(surface);
            if (!gpu?.format || !/^depth/.test(gpu.format) || (gpu.sampleCount ?? 1) > 1
                || count !== gpu.width * gpu.height)
            {
                failure(`depths a program wrote are not drawn into a ${gpu?.format ?? 'missing'}`
                    + ' surface');
                return;
            }
            const target = depthWriteBuffer(gpu.width, count, hasStencil(gpu.format));
            fill(target);
            const frame = ensureFrame();
            const build = buildFor(frame, backend.depthPipelines(gpu.format));
            frame.commands.push({ kind: 'depthWrite', surface: gpu, words: target.words,
                build, pipeline: build.index });
        },

        /**
         * @param {RenderModel} model
         * @param {readonly ClearRect[] | null} rects
         * @param {number} flags D3DCLEAR
         * @param {number} color D3DCOLOR
         * @param {number} z
         * @param {number} stencil
         * @param {number} [count]
         * @param {RenderModel['scissor']} [scissor]  Only a D3D9 Clear under the scissor test.
         */
        clear(model, rects, flags, color, z, stencil, count = rects?.length ?? 0, scissor){
            sendFilled();
            const target = describe(model.renderTarget);
            const rect = model.viewport.rect;
            if ((!rects?.length && !(rect.width > 0 && rect.height > 0)) || drawsNowhere(model))
            {
                return;
            }
            // A depth surface larger than the target is cleared only under
            // the target's corner: a pass's load clear would take all of it.
            const depthDesc = model.depthStencil ? describe(model.depthStencil) : null;
            const widerDepth = depthDesc !== null && (flags & ~D3DCLEAR.TARGET) !== 0
                && (depthDesc.Width > target.Width || depthDesc.Height > target.Height);
            const full = !rects?.length && !scissor && !widerDepth && rect.x <= 0 && rect.y <= 0
                && rect.x + rect.width >= target.Width && rect.y + rect.height >= target.Height;
            const tell = dumping();
            let areas = NO_AREAS;
            if (!full || tell || model.extraTargets?.length)
            {
                areas = clearAreas(rects, count, rect, scissor);
                if (!areas.length)
                {
                    return;
                }
            }
            if (tell)
            {
                // A target drawn into by passes that each write some of its
                // channels keeps the rest from its clear: without the clears a
                // dump cannot say what those channels hold.
                dump.push(`#${dump.length} clear flags=${flags}`
                    + ` color=${(color >>> 0).toString(16).padStart(8, '0')}`
                    + ` z=${round(z)} stencil=${stencil >>> 0}`
                    + ` areas=${areas.map(area=>`${area.x1},${area.y1}-${area.x2},${area.y2}`)
                        .join(';')}`
                    + ` target=${describeTarget(model)}`);
            }
            counters.clears++;
            frameStats.clears++;
            if ((flags & D3DCLEAR.TARGET) !== 0 && model.renderTarget === model.backBuffer)
            {
                frameStats.clearColor = color >>> 0;
            }
            if ((flags & D3DCLEAR.TARGET) !== 0 && model.extraTargets?.length)
            {
                clearOtherSizes(model, areas, color);
            }
            // A viewport may reach past the target: what covers it is all of it.
            if (full || (areas.length === 1 && areas[0].x1 <= 0 && areas[0].y1 <= 0
                && areas[0].x2 >= target.Width && areas[0].y2 >= target.Height && !widerDepth))
            {
                const value = (flags & D3DCLEAR.TARGET) !== 0 ? colorToFloats(color, CLEARED)
                    : undefined;
                // Under D3DRS_SRGBWRITEENABLE the clear's colour is encoded as
                // a draw's is (Wine's d3d9 clear_test: 0x7f clears as 0xbb);
                // the pass clears the target's plain view, so it is encoded
                // here. A partial clear's quad is encoded by its pipeline.
                if (value && encodesSrgb(model, surfaceFor(model.renderTarget).format))
                {
                    value.r = srgbEncode(value.r);
                    value.g = srgbEncode(value.g);
                    value.b = srgbEncode(value.b);
                }
                // A target without alpha has none to clear: the format says the
                // channel is undefined, and a zero there would make the
                // presented frame transparent. One with alpha, whichever format
                // it is, keeps what the clear gives it.
                if (value && FORMAT_INFO[target.Format]?.alpha !== true)
                {
                    value.a = 1;
                }
                beginPass(model, value, (flags & D3DCLEAR.ZBUFFER) !== 0 ? z : undefined,
                    (flags & D3DCLEAR.STENCIL) !== 0 ? stencil : undefined);
                return;
            }
            const depthFormat = formatsOf(model).depthFormat;
            const writesStencil = (flags & D3DCLEAR.STENCIL) !== 0 && depthFormat !== undefined
                && hasStencil(depthFormat);
            if ((flags & (D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER)) === 0 && !writesStencil)
            {
                return;
            }
            // A clear of less than the target is a scissored quad through the
            // ordinary draw path, with the depth test off and the writes
            // chosen by the flags. It writes the depth it was given, which
            // the viewport's depth range does not scale: the quad is drawn
            // over all of 0..1, and the viewport's own range comes back with
            // the next draw.
            const drawn = wholeDepth(model);
            const frame = ensureViewport(drawn);
            const extra = formatsOf(model).extraFormats;
            const colorWrite = (flags & D3DCLEAR.TARGET) !== 0 ? 0xf : 0;
            const state = {
                ...pipelineStateOf(model, {
                    diverge: stateDiverge,
                    fvf: CLEAR_FVF,
                    topology: 'triangle-list',
                    ...formatsOf(model),
                    stages: [],
                }),
                depthTest: false,
                depthWrite: (flags & D3DCLEAR.ZBUFFER) !== 0 && !!model.depthStencil,
                depthFunc: D3DCMP.ALWAYS,
                cullMode: D3DCULL.NONE,
                blend: false,
                srcBlend: D3DBLEND.ONE,
                destBlend: D3DBLEND.ZERO,
                // A target without alpha keeps one there, as a whole clear
                // leaves it: a blend by the destination's alpha reads one.
                colorWrite,
                // Every bound target is cleared, the quad's colour in each
                // (Wine's d3d9 multiple_rendertargets_test).
                ...(extra ? { extraTargets: clearTargets(extra, colorWrite) } : {}),
                alphaTest: false,
                // Its source too: table fog left on by the scene asked the
                // shader for a curve the mode of nothing does not declare,
                // and the frame went with it.
                fogMode: D3DFOG.NONE,
                fogSource: FOG_SOURCE.NONE,
                // A clear is the colour it was given and nothing else: neither
                // the scene's lighting nor its specular pass belongs to it.
                specularEnable: false,
                lighting: null,
                // Clear writes every pixel of its rectangles whatever the
                // stencil holds: it is no draw under the stencil test, and
                // the value it was given replaces the stencil whole.
                stencil: writesStencil ? {
                    func: D3DCMP.ALWAYS, fail: D3DSTENCILOP.KEEP, zfail: D3DSTENCILOP.KEEP,
                    pass: D3DSTENCILOP.REPLACE, ccwFunc: D3DCMP.ALWAYS,
                    ccwFail: D3DSTENCILOP.KEEP, ccwZfail: D3DSTENCILOP.KEEP,
                    ccwPass: D3DSTENCILOP.REPLACE, readMask: 0xff, writeMask: 0xff,
                    ref: stencil & 0xff,
                } : undefined,
            };
            const prepared = /** @type {PreparedDraw} */ ({
                version: undefined,
                stride: CLEAR_STRIDE,
                topology: 'triangle-list',
                state,
                uniforms: new UniformBlock(uniformBlock({
                    worldViewProjection: IDENTITY,
                    viewport: drawn.viewport,
                    textureFactor: 0,
                    fogColor: 0,
                    alphaRef: 0,
                })),
                template: null,
                stageBindings: [],
                lighting: null,
                fogSetting: '',
                layout: null,
                textures: [],
                truncated: null,
                usedAt: 0,
                pieces: { pipelineKey: null, recordedIn: 0, firstDraw: 0 },
                program: null,
            });
            const quadColour = formatsOf(model).targetHasAlpha ? color >>> 0
                : (color | 0xff000000) >>> 0;
            for (const area of areas)
            {
                frame.commands.scissor(area.x1, area.y1, area.x2 - area.x1, area.y2 - area.y1);
                const vertices = scratchVertices.clearQuad(area, z, quadColour);
                record(drawn, prepared, geometryOf(vertices, null, 6), false);
            }
            frame.commands.scissor(rect.x, rect.y, rect.width, rect.height);
            frame.scissor = null;
        },

        /**
         * @param {RenderModel} model
         * @param {number} type
         * @param {number} startVertex
         * @param {number} primitiveCount
         */
        drawPrimitive(model, type, startVertex, primitiveCount){
            sendFilled();
            const stream = model.stream;
            countShape(model, 'primitive', 0);
            const count = vertexCountOf(type, primitiveCount);
            const fill = fillOf(model, type);
            const rewrite = fill !== D3DFILL.SOLID || listed(model, type);
            // A declaration that reads nothing from stream zero draws with it empty: zeros,
            // at a stride of nothing.
            const prepared = prepare(model, stream.buffer ? stream.stride : 0,
                FILLED[fill] ?? (rewrite ? LIST_OF[type] : TOPOLOGY[type]));
            if (!prepared)
            {
                takeLeft(model);
                return;
            }
            const streamBuffer = stream.buffer ? bufferFor(stream.buffer).gpu : null;
            // The bytes this draw reads must survive a later lock of the same
            // buffer in this frame, which is what makes such a lock rename.
            // Stream zero's whole vertices of offset are in the first vertex
            // here, and the binding below starts the buffer at the rest.
            const start = streamBuffer ? streamZeroStart(model) : 0;
            const from = start + startVertex * stream.stride;
            if (streamBuffer)
            {
                readHeld(stream.buffer, streamBuffer, from, from + count * stream.stride);
            }
            if (verify)
            {
                verify.draw(counters.frames, frameStats.draws);
                verifySpan = { first: startVertex, count };
                if (streamBuffer)
                {
                    verify.range('vb0', stream.buffer, streamBuffer, from,
                        Math.min(from + count * stream.stride, streamBuffer.size), null, true);
                }
            }
            streamBuffer?.markRead(from, from + count * stream.stride);
            const source = streamBinding(streamBuffer?.gpu ?? zeroBuffer().gpu, start);
            record(model, prepared, rewrite
                ? ascendingGeometry(source, type, count, startVertex, fill)
                : geometryOf(source, null, count, startVertex),
            true, streamZeroBias(model), spanOf(startVertex, count));
            verifySpan = null;
            if (dumping() && prepared.program)
            {
                dumpProgram(model, prepared, count, { first: startVertex });
            }
            else if (dumping())
            {
                const vertices = new GuestSpan(guest, stream.buffer.base + start
                    + startVertex * stream.stride, count * stream.stride);
                dumpDraw(model, prepared, vertices, stream.stride, null);
                noteDumpVertices(prepared, vertices, startVertex * stream.stride, stream.stride);
            }
        },

        /**
         * @param {RenderModel} model
         * @param {number} type
         * @param {number} startIndex
         * @param {number} primitiveCount
         * @param {number} [minIndex]  the program's hint of the vertices the
         *     indices reach, which says what a later lock must not overwrite
         * @param {number} [numVertices]
         */
        drawIndexedPrimitive(model, type, startIndex, primitiveCount, minIndex, numVertices){
            sendFilled();
            const stream = model.stream;
            countShape(model, 'indexed', minIndex ?? 0);
            const format = indexFormatOf(model.indices.format);
            if (!format)
            {
                skip('indexFormat');
                takeLeft(model);
                return;
            }
            const count = vertexCountOf(type, primitiveCount);
            const fill = fillOf(model, type);
            const byteOffset = startIndex * format.bytes;
            // A dynamic index buffer's indices are read at the draw, as a
            // dynamic vertex buffer's vertices are: what the program wrote
            // there may reach this side only with the draw (`drawsFrom`) -- a
            // move onto another storage of the buffer's (`storages.js`) is
            // made in the ring before the unlock of what was written into it
            // is replayed after the ring's run.
            readHeld(model.indices, bufferFor(model.indices).gpu, byteOffset,
                Math.min(byteOffset + count * format.bytes, model.indices.length));
            // A list drawn solid binds the program's own indices, and so does
            // a strip WebGPU draws as Direct3D does; anything else is rewritten
            // from them.
            const strip = fill === D3DFILL.SOLID
                && nativeStrip(model, type, format, byteOffset, count * format.bytes);
            const list = strip || fill !== D3DFILL.SOLID ? FILLED[fill] : LIST_OF[type];
            const prepared = prepare(model, stream.buffer ? stream.stride : 0,
                strip ? `${TOPOLOGY[type]}/${format.gpu}`
                    : list === undefined ? TOPOLOGY[type] : list);
            if (!prepared)
            {
                takeLeft(model);
                return;
            }
            if (strip || list !== undefined || prepared.state.points)
            {
                takeLeft(model);
            }
            if (!stream.buffer)
            {
                // Nothing read from stream zero (the device allows only that): its zeros,
                // and the program's own indices.
                const indexBuffer = bufferFor(model.indices).gpu;
                indexBuffer.markRead(byteOffset, byteOffset + count * format.bytes);
                const zeros = streamBinding(zeroBuffer().gpu, 0);
                record(model, prepared, list === undefined
                    ? geometryOf(zeros, indexBinding(indexBuffer.gpu, byteOffset, format.gpu),
                        count)
                    : expandedGeometry(zeros, type, orderOf(model.indices, byteOffset,
                        count * format.bytes, format.bytes, true), 0, fill), true, 0);
                return;
            }
            if (prepared.state.points)
            {
                if (hasFurtherStreams(prepared))
                {
                    skip('stream');
                    return;
                }
                const order = orderOf(model.indices, byteOffset, count * format.bytes,
                    format.bytes);
                // The base vertex carries the offset's whole vertices already.
                const base = streamZeroStart(model) + model.baseVertexIndex * stream.stride;
                record(model, prepared, geometryOf(
                    gatheredPoints(stream.buffer, base, order, stream.stride), null, count));
                return;
            }
            const streamBuffer = bufferFor(stream.buffer).gpu;
            const indexBuffer = bufferFor(model.indices).gpu;
            const start = streamZeroStart(model);
            // MinIndex and NumVertices say which vertices the indices reach; a
            // scan of every index to check them cost each indexed draw its
            // index count, and the programs measured gave them right.
            const span = minIndex !== undefined && numVertices !== undefined
                ? spanOf(model.baseVertexIndex + minIndex, numVertices) : undefined;
            if (span)
            {
                const from = start + span.first * stream.stride;
                readHeld(stream.buffer, streamBuffer, from, from + span.count * stream.stride);
                streamBuffer.markRead(from, from + span.count * stream.stride);
            }
            else
            {
                // No range given: every vertex from the stream's start may be read.
                streamBuffer.markRead(start, streamBuffer.size);
            }
            if (span && start + (span.first + span.count - 1) * stream.stride >= streamBuffer.size
                && indexPast(model, byteOffset, count, format.bytes, Math.ceil((streamBuffer.size
                    - start) / stream.stride) - 1 - model.baseVertexIndex))
            {
                drewPast('Direct3D', sayPast);
            }
            if (verify)
            {
                verify.draw(counters.frames, frameStats.draws);
                const indexEnd = Math.min(byteOffset + count * format.bytes, model.indices.length);
                const order = orderOf(model.indices, byteOffset, indexEnd - byteOffset,
                    format.bytes);
                let low = Infinity;
                let high = -1;
                for (let k = 0; k < order.length; k++)
                {
                    low = Math.min(low, indexAt(order, k));
                    high = Math.max(high, indexAt(order, k));
                }
                const more = { minIndex, numVertices, baseVertex: model.baseVertexIndex,
                    low, high, type, list: list !== undefined };
                verify.range('ib', model.indices, indexBuffer, byteOffset, indexEnd, null,
                    list === undefined, more);
                verifySpan = high >= 0
                    ? { first: model.baseVertexIndex + low, count: high - low + 1 } : null;
                if (verifySpan)
                {
                    const actual = start + verifySpan.first * stream.stride;
                    verify.range('vb0', stream.buffer, streamBuffer, actual,
                        Math.min(actual + verifySpan.count * stream.stride, streamBuffer.size),
                        span ? { from: start + span.first * stream.stride,
                            to: start + (span.first + span.count) * stream.stride } : null,
                        true, more);
                }
            }
            indexBuffer.markRead(byteOffset, byteOffset + count * format.bytes);
            const vertices = streamBinding(streamBuffer.gpu, start);
            if (list === undefined)
            {
                record(model, prepared, geometryOf(vertices,
                    indexBinding(indexBuffer.gpu, byteOffset, format.gpu), count, 0,
                    model.baseVertexIndex), true, streamZeroBias(model), span);
                verifySpan = null;
                if (dumping() && prepared.program)
                {
                    dumpProgram(model, prepared, count, { size: format.bytes,
                        first: model.baseVertexIndex, indices: model.indices.base + byteOffset });
                }
                else if (dumping())
                {
                    const bytes = new GuestSpan(guest, model.indices.base + byteOffset,
                        count * format.bytes);
                    dumpIndexed(model, prepared, new GuestIndices(bytes, format.bytes));
                    noteDumpIndices(bytes);
                }
                return;
            }
            // Out of the bytes the list path binds, so that a program's writes
            // after its unlock reach neither.
            record(model, prepared, expandedGeometry(vertices, type, orderOf(model.indices,
                byteOffset, count * format.bytes, format.bytes, true), model.baseVertexIndex,
            fill), true, streamZeroBias(model), span);
            verifySpan = null;
            if (dumping() && prepared.program)
            {
                dumpProgram(model, prepared, count, { size: format.bytes,
                    first: model.baseVertexIndex, indices: model.indices.base + byteOffset });
            }
            else if (dumping())
            {
                dumpIndexed(model, prepared, orderOf(model.indices, byteOffset,
                    count * format.bytes, format.bytes));
            }
        },

        /**
         * @param {RenderModel} model
         * @param {number} type
         * @param {number} primitiveCount
         * @param {ByteData} vertexData
         * @param {number} stride
         */
        drawPrimitiveUp(model, type, primitiveCount, vertexData, stride){
            sendFilled();
            counters.shapes.up++;
            const count = vertexCountOf(type, primitiveCount);
            const fill = fillOf(model, type);
            const rewrite = fill !== D3DFILL.SOLID || listed(model, type);
            const topology = FILLED[fill] ?? (rewrite ? LIST_OF[type] : TOPOLOGY[type]);
            const prepared = prepare(model, stride, topology);
            if (!prepared)
            {
                return;
            }
            const vertices = scratchVertices.take(vertexData, count * stride);
            record(model, prepared, rewrite
                ? ascendingGeometry(vertices, type, count, 0, fill)
                : geometryOf(vertices, null, count));
            if (dumping() && prepared.program)
            {
                dumpProgram(model, prepared, count, null);
            }
            else if (dumping())
            {
                const bytes = viewOf(vertexData).subarray(0, count * stride);
                dumpDraw(model, prepared, bytes, stride, null);
                noteDumpVertices(prepared, bytes, 0, stride);
            }
        },

        /**
         * @param {RenderModel} model
         * @param {number} type
         * @param {number} numVertices
         * @param {number} primitiveCount
         * @param {ByteData} indexData
         * @param {number} indexFormat D3DFMT_INDEX
         * @param {ByteData} vertexData
         * @param {number} stride
         */
        drawIndexedPrimitiveUp(
            model, type, numVertices, primitiveCount, indexData, indexFormat, vertexData, stride,
        )
        {
            sendFilled();
            counters.shapes.indexedUp++;
            const format = indexFormatOf(indexFormat);
            if (!format)
            {
                skip('indexFormat');
                return;
            }
            const count = vertexCountOf(type, primitiveCount);
            const fill = fillOf(model, type);
            const list = fill === D3DFILL.SOLID ? LIST_OF[type] : FILLED[fill];
            const prepared = prepare(model, stride, list === undefined ? TOPOLOGY[type] : list);
            if (!prepared)
            {
                return;
            }
            if (prepared.state.points)
            {
                record(model, prepared, geometryOf(
                    scratchVertices.gather(viewOf(vertexData),
                        userOrder(indexData, count, format.bytes), stride), null, count));
                return;
            }
            const vertices = scratchVertices.take(vertexData, numVertices * stride);
            if (list === undefined)
            {
                const indices = scratchIndices.take(indexData, count * format.bytes);
                indices.format = format.gpu;
                record(model, prepared, geometryOf(vertices, indices, count));
            }
            else
            {
                record(model, prepared, expandedGeometry(vertices, type,
                    userOrder(indexData, count, format.bytes, true), 0, fill));
            }
            if (dumping() && prepared.program)
            {
                dumpProgram(model, prepared, count, null);
            }
            else if (dumping())
            {
                dumpDraw(model, prepared, viewOf(vertexData).subarray(0, numVertices * stride),
                    stride, userOrder(indexData, count, format.bytes));
                noteDumpVertices(prepared, viewOf(vertexData).subarray(0, numVertices * stride), 0,
                    stride);
            }
        },

        /**
         * Hands the recorded frame to the backend once its pipelines exist,
         * and presents the back buffer. Frames replay in the order they were
         * recorded, one at a time, because the backend allows one open frame.
         *
         * @param {RenderModel} model
         * @returns {Promise<void>} settled when this frame has been submitted
         */
        present(model){
            // Before the frame closes: a back buffer the program wrote by
            // hand owes its upload to this frame, not the next.
            const surface = surfaceFor(model.backBuffer);
            front = surface;
            const recorded = ensureFrame();
            recording = null;
            // Before the replay chain, so a rename in the next frame's
            // recording retires this frame's backings against this present.
            recorded.cut = backend.markPresent();
            settleRooms();
            // The dump travels with its frame: the GPU-side check is appended
            // at replay, which happens after another frame may have begun.
            recorded.dump = dump;
            const parts = dump.length > 0 ? [...submittedDump, dump] : submittedDump;
            // A submit adds only dumps with lines. An empty list need not
            // travel with the frame unless a dump was explicitly requested.
            const written = parts.length > 0;
            if (submittedDump.length || dumpDraws)
            {
                submittedDump = [];
            }
            // A frame nobody asked to write down leaves the last one that was:
            // a dump asked for on a running program is read a report later.
            if (written || dumpDraws)
            {
                lastDump = parts;
            }
            /** The last frame a running program asked for, handed over once replayed. */
            let handOver = null;
            if (liveDump !== null && liveDump.dumpFrames > 0 && written)
            {
                liveDump.dumpFrames--;
                handOver = liveDump.dumpFrames === 0 ? parts : null;
            }
            if (dumpEvery > 0 && written && counters.frames % dumpEvery === 0)
            {
                dumps.push({ frame: counters.frames, parts });
                if (dumps.length > DUMPS_KEPT)
                {
                    dumps.shift();
                }
            }
            if (dump.length)
            {
                dump = [];
            }
            kept = 0;
            const shown = describe(model.backBuffer);
            const rect = model.viewport.rect;
            const told = frameHistory.close(counters.frames, model.backBuffer, shown.Width,
                shown.Height, rect, enabledLights(model));
            // Its replay comes later, and says how long it took then.
            recorded.told = told;
            figures.last = presentedFrame;
            presentedFrame.index = told.index;
            presentedFrame.draws = told.draws;
            presentedFrame.offscreenDraws = told.offscreenDraws;
            presentedFrame.offscreenTargets = told.offscreenTargets;
            presentedFrame.clears = told.clears;
            presentedFrame.clearColor = told.clearColor;
            presentedFrame.viewportX = rect.x;
            presentedFrame.viewportY = rect.y;
            presentedFrame.viewportWidth = rect.width;
            presentedFrame.viewportHeight = rect.height;
            presentedFrame.targetWidth = shown.Width;
            presentedFrame.targetHeight = shown.Height;
            frameStats = frameHistory.current();
            const replayed = ++counters.frames;
            sweepStates();
            const shotAsked = liveDump?.snapshot ? snapshotAsked(liveDump) : null;
            if (liveDump)
            {
                if (lastShown?.parked)
                {
                    letGoOfFrame(lastShown);
                }
                lastShown = recorded;
                liveDump.replayLast = replayLast;
                liveDump.shownDraws = shownDraws;
                liveDump.pick = pickDraw;
                liveDump.shaderText = shaderText;
            }
            recorded.surface = surface;
            recorded.shots = shotAsked;
            recorded.index = replayed;
            // The caller can acknowledge the batch before encoding it. Doing
            // that work here parks the program behind a frame it need not wait for.
            recorded.ticket = options.frames?.recorded() ?? 0;
            chain = chain.then(recorded.replayed, failure);
            handOver === null || tellDump(handOver, replayed - 1);
            releasedBuffers.size === 0 || dropBuffers(model);
            released.size === 0 || dropTextures(model);
            retiring.length === 0 || retire();
            return chain;
        },

        /** @returns {Promise<void>} settled when every presented frame has been submitted */
        idle: ()=>chain,

        /**
         * The device is gone: every GPU object it still holds goes back once
         * what it queued is submitted - nothing presents for it again to find
         * them bound nowhere.
         *
         * @returns {Promise<void>}
         */
        dispose(){
            takers?.delete(takeUpAt);
            chain = chain.then(()=>backend.giveBack?.()).catch(failure).then(()=>{
                // Nothing replays after this: the frames' uniform memory goes too.
                for (const arena of madeArenas)
                {
                    arena.release();
                }
                texelStore.clear();
                madeArenas.length = 0;
                arenas.length = 0;
                recording = null;
            });
            return chain;
        },

        /**
         * The picture the last present showed, for GetFrontBuffer: the
         * surface it handed over, read once its frame has reached the queue
         * and before a later one has. The draws recorded since are replayed
         * at the next present, so they are not in it -- unless a read-back of
         * a target (`readSurface`) replayed them early. Four bytes a pixel,
         * blue first; null when nothing was presented.
         *
         * @param {any} [surface]
         *        A d3d8 surface to read in place of what the display shows: a
         *        back buffer a swap chain presented and the display did not.
         * @returns {Promise<{ width: number, height: number, data: Uint8Array } | null>}
         */
        readFront(surface){
            const asked = surface ? surfaceFor(surface) : null;
            const read = chain.then(()=>{
                const shown = asked ?? front;
                if (!shown)
                {
                    return null;
                }
                const frame = backend.beginFrame({ cut: null });
                const reader = frame.snapshot(shown);
                frame.end();
                return reader();
            });
            chain = read.then(()=>undefined, failure);
            return read;
        },

        /**
         * A surface the program can no longer reach: its GPU texture goes
         * now rather than when the collector finds the object. Only a
         * surface this renderer made a texture for on its own is affected;
         * a level of a texture is the texture's and goes with it.
         *
         * @param {any} surface a d3d8 surface
         */
        retire(surface){
            const made = surfaces.get(surface);
            if (made)
            {
                if (front === made)
                {
                    front = null;
                }
                surfaces.delete(surface);
                dirtyTargets.delete(surface);
                // Not now, and not after the frames already queued either:
                // the frame being recorded may hold a pass against it -- a
                // program that resets its device on the WM_SIZE its first
                // frame brought has cleared its old target before the reset
                // -- so it goes after that frame's replay, at its present.
                giveUp(made);
            }
            const plain = plainSurfaces.get(surface);
            if (plain)
            {
                plainSurfaces.delete(surface);
                retiring.push(plain);
            }
        },

        /**
         * The few numbers a live view reads once a frame, without the walk
         * `diagnostics` makes: kept as they happen, handed out as they are.
         *
         * @returns {import('../figures.js').FrameFigures}
         */
        figures: ()=>figures,

        diagnostics(){
            return Object.defineProperty({
                frames: counters.frames,
                draws: figures.draws,
                clears: counters.clears,
                textureStorage: options.textureStorage?.() ?? null,
                shapes: { ...counters.shapes, strides: { ...counters.shapes.strides },
                    locks: locksByFlags(),
                    lockedDraws: lockedCounts('draws'),
                    drawsWhileLocked: lockedCounts('whileLocked'),
                    unlocks: { ...counters.shapes.unlocks },
                    staleDraws: { ...counters.shapes.staleDraws } },
                programmable: counters.programmable,
                mipsGenerated: counters.mipsGenerated,
                prepared: { ...counters.prepared },
                sampled: { ...counters.sampled },
                whole: { ...counters.whole },
                // The shaders' translations alive, and the characters of WGSL they hold.
                shaderTexts: shaderTexts.stats(),
                preparedDropped: counters.preparedDropped + programPiecesKept.gone
                    + mixedPiecesKept.gone,
                pipelineWaits: pipelineWaits.report(),
                ...verify ? { verifyDynamic: verify.figures() } : {},
                // What the uploads waiting for their frames keep, and where.
                keptTexels: texelStore.figures(),
                texelsHeld: texelStore.line(),
                // The copies kept beside the program's own memory, by the buffers' kind.
                shadows: shadowsHeld(),
                statesNamed: counters.statesNamed,
                streamsNamed: counters.streamsNamed,
                programs: programs.stats(),
                shaderUse: shaderUse.report(),
                // The fixed-function pipelines the backend built, and the GPU's
                // own time per pass where the device stamps passes: what a
                // draw that is slow on the GPU, or rebuilt every frame, shows as.
                ...(()=>{
                    const own = backend.diagnostics?.();
                    return own ? { fixedPipelines: own.pipelines, gpuPasses: own.gpuPasses,
                        uploads: uploadsOf(own) } : {};
                })(),
                skipped: { ...counters.skipped },
                filled: counters.filled,
                cascade: {
                    ...counters.cascade,
                    truncations: [...counters.cascade.truncations],
                },
                failures: [...counters.failures],
                lighting: {
                    ...counters.lighting,
                    ambients: [...counters.lighting.ambients],
                    types: [...counters.lighting.types],
                    lightValues: [...counters.lighting.lightValues],
                    materials: [...counters.lighting.materials],
                    worlds: [...counters.lighting.worlds],
                    fog: {
                        ...counters.lighting.fog,
                        modes: [...counters.lighting.fog.modes],
                        settings: [...counters.lighting.fog.settings],
                        depths: [...counters.lighting.fog.depths],
                        screenSpace: [...counters.lighting.fog.screenSpace],
                    },
                },
                recording: recording ? recording.commands.length : 0,
                // Frame by frame, so a picture that is wrong for one frame in
                // fifty can be found: a draw that sampled the placeholder, a
                // cascade cut short, a texture uploaded, how many textures
                // the frame drew with.
                recentFrames: frameHistory.told(),
                timing: { ...timing, gpuFrames: figures.gpuFrames, gpuMs: figures.gpuMs },
                occlusionTrace: occlusionTrace(),
                // Empty unless the build asked for it; see `dumpDraws`.
                lastDump: joinDump(lastDump),
                // The bytecode of the shaders the dumped draws ran, each once.
                shaderBytecode: [...shaderBytecode],
                // The same, every `dumpEvery`-th frame.
                ...(dumpEvery > 0
                    ? { dumps: dumps.map(({ frame, parts })=>({ frame, lines: joinDump(parts) })) }
                    : {}),
                // What the program made, and where its pixels live. Addresses
                // rather than pixels: a reader that can read guest memory can
                // fetch the ones it wants, and every texture at once would be
                // tens of megabytes through a diagnostics call.
                textureRecords: [...roster].map(entry=>({
                    id: entry.id,
                    base: entry.base,
                    width: entry.width,
                    height: entry.height,
                    format: entry.format,
                    bytesPerPixel: FORMAT_INFO[entry.format]
                        ? FORMAT_INFO[entry.format].bytesPerPixel
                        : 0,
                    uploads: entry.uploads || 0,
                    dirty: !!entry.dirty,
                    resident: !!entry.gpu,
                    levels: entry.levels,
                    written: [...(entry.written ?? [])].sort((left, right)=>left - right),
                    tails: entry.tails ?? {},
                })),
                textures: [...uploaded.values()],
            }, 'lastFrame', {
                // What the last frame was made of, for a test that wants to
                // evaluate the same draws on the processor. Not enumerable:
                // its commands hold the live resources they drew with, and a
                // table posted to the page must not walk the device through them.
                value: lastFrame.list(),
            });
        },
    };
    return renderer;

    /**
     * What has been recorded so far replayed and submitted without a present,
     * and a surface read after it (`readSurface`, `readDepth`).
     *
     * @param {any} snapshot  what `replay` reads after the draws
     * @returns {Promise<any>}
     */
    function readOut(snapshot){
        const recorded = ensureFrame();
        recording = null;
        recorded.cut = backend.markPresent();
        recorded.dump = dump;
        // A device that never presents -- Direct3D 7's, whose target the
        // program brings into its memory and blits -- ends its frames here,
        // so a dump a page asked for is counted and handed over here, and
        // what it wrote starts again. One that presents ends them there,
        // and a read in the middle of its frame is part of that frame.
        let handOver = null;
        if (counters.frames === 0)
        {
            const parts = dump.length > 0 ? [...submittedDump, dump] : submittedDump;
            submittedDump = [];
            dump = [];
            kept = 0;
            const written = parts.some(part=>part.length > 0);
            if (written)
            {
                lastDump = parts;
            }
            if (liveDump !== null && liveDump.dumpFrames > 0 && written)
            {
                liveDump.dumpFrames--;
                handOver = liveDump.dumpFrames === 0 ? parts : null;
            }
        }
        const asked = clock();
        const read = chain.then(()=>replay(recorded, null, snapshot));
        read.then(()=>{
            const took = clock() - asked;
            timing.readBacks++;
            timing.readBackMs += took;
            timing.worstReadBackMs = Math.max(timing.worstReadBackMs, took);
        }, ()=>{});
        chain = read.then(()=>undefined, failure);
        if (handOver !== null)
        {
            const lines = handOver;
            chain = chain.then(()=>liveDump?.written?.(joinDump(lines), timing.readBacks));
        }
        return /** @type {Promise<any>} */ (read);
    }

    /**
     * Adds what a frame's occlusion passes counted, come back. It was not waited for: the
     * next frame replays meanwhile, and a count is settled once every frame it counted in has.
     *
     * @param {number[]} samples @param {ReturnType<typeof countedFrame>} occlusion
     */
    function tellCounts(samples, occlusion){
        for (let slot = 0; slot < samples.length; slot++)
        {
            if (occlusion.slots[slot])
            {
                occlusion.slots[slot].total += countedSamples(samples[slot],
                    occlusion.areas[slot]);
            }
        }
        for (let index = 0; index < occlusion.touching; index++)
        {
            const count = occlusion.touched[index];
            // Before it is settled, and may be another's.
            count.countedIn = null;
            occlusion.touched[index] = null;
            count.outstanding--;
            if (count.ended && count.outstanding === 0)
            {
                settleOcclusion(count);
            }
        }
        occlusion.touching = 0;
        doneCounting(occlusion);
    }

    /** A query's BEGIN or END, where replay reaches it. @param {any} command */
    function replayOcclusion({ count, begin }){
        if (begin)
        {
            countingQuery = count;
            return;
        }
        if (countingQuery === count)
        {
            countingQuery = null;
        }
        count.ended = true;
        count.recording = null;
        count.replayedAt = clock();
        if (count.outstanding === 0)
        {
            settleOcclusion(count);
        }
    }

    /**
     * Times how far the GPU runs behind what was handed to it: an answer that needs the GPU -
     * a count, a read back - waits that long. One frame at a time, the next once it is told.
     */
    function askBehind(){
        const done = behindSince < 0 ? backend.workDone?.() : null;
        if (done)
        {
            behindSince = clock();
            done.then(toldBehind, notTold);
        }
    }

    // What only a snapshot or a read back asks for is made in functions of its own: a closure in
    // `replay` has every replay make a context for it.
    /** The readers of the surfaces asked for, one or a list. @param {any} frame @param {any} asked */
    function snapshotsOf(frame, asked){
        if (!Array.isArray(asked))
        {
            return frame.snapshot(asked.pixelsOf ?? asked, asked.consume);
        }
        const readers = asked.map(one=>frame.snapshot(one));
        return ()=>Promise.all(readers.map(reader=>reader()));
    }
    /** What the checked draws read, copied out. @param {any} frame @param {any[]} checks */
    function checksOut(frame, checks){
        return frame.copyOut(checks.flatMap(check=>[
            {
                buffer: check.vertices.gpu,
                offset: check.vertices.offset + check.offset,
                size: check.bytes.byteLength,
            },
            {
                buffer: check.block.buffer,
                offset: check.block.offset + (check.block.dynamicOffset ?? 0),
                size: check.uniforms.byteLength,
            },
            ...(check.indices
                ? [{
                    buffer: check.indices.buffer.gpu,
                    offset: check.indices.buffer.offset,
                    size: check.indices.bytes.byteLength,
                }]
                : []),
        ]));
    }
    /**
     * Each check's words with what the GPU held.
     *
     * @param {string[]} lines @param {any[]} checks @param {Uint8Array[]} held
     */
    async function writeChecks(lines, checks, held){
        let next = 0;
        for (const check of checks)
        {
            lines[check.dump] += ` ${check.bound}`
                + ` ${describeCheck(check, held[next++])}`
                + ` ${describeBytes('ugpu', check.uniforms, held[next++])}`
                + (check.indices
                    ? ` ${describeBytes('igpu', check.indices.bytes, held[next++])}`
                    : '')
                + (check.before
                    ? ` ${describeSnapshot(await check.before()).replace('after=', 'before=')}`
                    : '')
                + (check.snapshot ? ` ${describeSnapshot(await check.snapshot())}` : '')
                + (check.sampledShot
                    ? ` tex${describeSnapshot(await check.sampledShot())
                        .replace('after=', '=')}`
                    : '')
                + (check.again
                    ? ` again${describeSnapshot(await check.again()).replace('after=', '=')}`
                    : '')
                + (check.copy
                    ? ` copy${describeSnapshot(await check.copy()).replace('after=', '=')}`
                    : '')
                + (check.host
                    ? ` host${describeSnapshot(await check.host()).replace('after=', '=')}`
                    : '')
                + (check.quadShot
                    ? ` quad${describeSnapshot(await check.quadShot()).replace('after=', '=')}`
                    : '')
                + (await Promise.all(
                    ['hostidx', 'hostuni', 'newpipe', 'newview', 'newsampler', 'newshader',
                        'mirrorsampler', 'clampsampler', 'smallview']
                        .map(async name=>check[name]
                            ? ` ${name}${describeSnapshot(await check[name]())
                                .replace('after=', '=')}`
                            : ''))).join('');
        }
    }

    /** @param {{ gpu: any }[]} shots */
    function surfacesOf(shots){
        return shots.map(one=>one.gpu);
    }

    /**
     * A recorded frame replayed, and shown where it has a surface, in its turn.
     *
     * @param {ReturnType<typeof blankRecording>} recorded
     */
    function replayRecorded(recorded){
        // Read first: once replayed, it may be another frame's.
        const { index, shots, ticket } = recorded;
        try
        {
            const wait = replay(recorded, recorded.surface, shots ? surfacesOf(shots) : null);
            if (wait)
            {
                return submittedAfter(wait, index, shots, ticket);
            }
            onQueue(index, ticket);
        }
        catch (e){
            snapshotsLost(shots, e);
            options.frames?.dropped(ticket);
            failure(e);
        }
        return undefined;
    }

    /** @param {number} index @param {number} ticket */
    function onQueue(index, ticket){
        submittedFrames = index < 0 ? submittedFrames : index;
        options.frames?.submitted(ticket);
    }

    // What a present does only now and then is in functions of its own, as a replay's is.
    /**
     * A frame's account handed to whoever asked, after its replay, which appends what the GPU
     * was given to each line: a table read a report later may be another device's by then.
     *
     * @param {string[][]} lines @param {number} index  as the frame history numbers it
     */
    function tellDump(lines, index){
        const statsOf = liveDump?.textureStats ?? '';
        chain = chain.then(()=>liveDump?.written?.([...joinDump(lines),
            ...statsOf.split(',').filter(Boolean).map(texelStats)], index));
    }

    /** The buffers the program let go of and binds no more. @param {RenderModel} model */
    function dropBuffers(model){
        streamsBound.length = 0;
        streamsBound.push(model.indices, model.stream?.buffer);
        for (let index = 0; index < MAX_STREAMS && model.streamAt; index++)
        {
            streamsBound.push(model.streamAt(index)?.buffer);
        }
        /** @type {any[]} */
        const gone = [];
        releasedBuffers.forEach((entry, buffer)=>{
            if (!streamsBound.includes(buffer))
            {
                releasedBuffers.delete(buffer);
                buffers.delete(buffer);
                madeBuffers.delete(entry);
                gone.push(entry.gpu);
            }
        });
        streamsBound.length = 0;
        if (gone.length > 0)
        {
            chain = chain.then(()=>gone.forEach(gpu=>backend.releaseDynamicBuffer?.(gpu)))
                .catch(failure);
        }
    }

    /** The textures nobody keeps and it binds no more. @param {RenderModel} model */
    function dropTextures(model){
        const bound = new Set(model.textures.values());
        for (const entry of released)
        {
            if (!bound.has(entry.texture))
            {
                released.delete(entry);
                // Somebody has it still, a state block or the program anew: told as they let go.
                if (entry.gpu && entry.texture.counter?.destroyed !== false)
                {
                    entry.levelSurfaces?.forEach((/** @type {any} */ level)=>
                        standInDepths.get(level)?.forEach(standIn=>retiring.push(standIn)));
                    giveUp(entry.gpu);
                    entry.gpu = null;
                }
            }
        }
    }

    /** What of them the GPU held goes, once every frame recorded so far has been replayed. */
    function retire(){
        const gone = retiring.splice(0);
        chain = chain.then(()=>{
            for (const made of gone)
            {
                if (!options.sharing?.leave(made.texture))
                {
                    backend.destroySurface?.(made);
                }
            }
        }).catch(failure);
    }

    /** @param {Promise<any>} wait @param {number} index @param {any} shots @param {number} ticket */
    async function submittedAfter(wait, index, shots, ticket){
        try
        {
            const pixels = await wait;
            onQueue(index, ticket);
            handSnapshots(shots, pixels);
        }
        catch (e){
            snapshotsLost(shots, e);
            options.frames?.dropped(ticket);
            failure(e);
        }
    }

    /**
     * @param {any} recorded
     * @param {any} surface what to present, or null for a flush
     * @param {any} [snapshot] a backend surface to read back after the replay
     * @param {{ cut: number } | null} [again]  a frame played once already,
     *     shown again with its draws past `cut` passed over: it counts no
     *     occlusion, reads nothing back and gives its arena back to nobody --
     *     the first replay did, and a second would hand it to two recordings
     * @returns {Promise<any> | undefined} pending submission or the snapshot's pixels
     */
    function replay(recorded, surface, snapshot = null, again = null){
        const start = clock();
        const wait = recorded.pending && Promise.all(recorded.pending);
        return wait || snapshot?.depthOf
            ? afterBuild(wait, start, recorded, surface, snapshot, again)
            : play(start, recorded, surface, snapshot, again, null);
    }

    /**
     * @param {Promise<unknown> | null} wait @param {number} start
     * @param {any} recorded @param {any} surface @param {any} snapshot @param {any} again
     */
    async function afterBuild(wait, start, recorded, surface, snapshot, again){
        if (wait)
        {
            await wait;
            recorded.pending = null;
        }
        // A read of depths (`readDepth`) through the pipelines of its format.
        const depthRead = snapshot?.depthOf
            ? await Promise.allSettled([snapshot.built]).then(([made])=>made)
            : null;
        if (depthRead?.status === 'rejected')
        {
            failure(depthRead.reason);
        }
        return play(start, recorded, surface, snapshot, again, depthRead);
    }

    /**
     * @param {number} waitFrom @param {any} recorded @param {any} surface
     * @param {any} snapshot @param {any} again @param {PromiseSettledResult<any> | null} depthRead
     */
    function play(waitFrom, recorded, surface, snapshot, again, depthRead){
        const began = clock();
        pipelineWaits.add(began - waitFrom);
        const frame = backend.beginFrame(recorded);
        // A frame counts when a query is open as it starts or opens in it,
        // and then every pass of it can: a BEGIN may land in any of them.
        const counts = again === null && (countingQuery !== null
            || recorded.occlusion);
        const occlusion = counts ? countedFrames.pop() ?? countedFrame() : null;
        frameOcclusion = occlusion;
        let counted = false;
        /** @type {any[] | null} */
        let checks = null;
        /** @type {(() => Promise<Uint8Array[]>) | null} */
        let read = null;
        /** @type {(() => Promise<any>) | null} */
        let shot = null;
        try
        {
            replayInto(frame, recorded, surface,
                again?.cut ?? -1);
            if (occlusion && occlusion.touching > 0)
            {
                frame.occlusionCounts(tellCounts, failure, occlusion);
                counted = true;
            }
            if (depthRead)
            {
                shot = depthRead.status === 'fulfilled'
                    ? frame.readDepth(snapshot.depthOf, depthRead.value, snapshot.consume)
                    : async()=>null;
            }
            else if (snapshot)
            {
                shot = snapshotsOf(frame, snapshot);
            }
            if (again === null)
            {
                verify?.readBack(recorded, frame);
            }
            // After the draws, so the copies see the buffers as the draws did:
            // a flush at the end of the frame lands before the whole command
            // buffer, draws and copies alike.
            const checked = again === null ? recorded.commands.length : 0;
            for (let index = 0; index < checked; index++)
            {
                // A draw the replay passed over -- its pipeline refused -- bound
                // no block, and there is nothing of it on the GPU to read back.
                const check = recorded.commands.items[index].check;
                if (check?.block)
                {
                    (checks ??= []).push(check);
                }
            }
            if (checks)
            {
                read = checksOut(frame, checks);
            }
        }
        finally
        {
            if (recorded.arena && again === null)
            {
                // The frame a paused run plays again keeps its arena -- its
                // draws and their blocks -- until another frame is shown.
                if (recorded === lastShown)
                {
                    recorded.parked = true;
                }
                else
                {
                    letGoOfFrame(recorded);
                }
            }
            // Ended whatever happened. One object owns the command encoder and
            // one call releases it, so a throw anywhere above -- a command
            // whose buffer never reached the GPU, a depth attachment for a
            // surface that has gone, a bind group the layout refuses -- would
            // otherwise leave the frame open forever. Every later present then
            // fails at `beginFrame` saying a frame is already open, and each
            // failure is swallowed into a ring nobody reads. One bad frame
            // becomes every frame after it, and the only symptom is a picture
            // that stopped changing while the counters keep climbing.
            frame.end();
            if (again === null)
            {
                verify?.submitted(recorded);
            }
            const took = clock() - began;
            timing.replays++;
            timing.replayMs += took;
            timing.worstReplayMs = Math.max(timing.worstReplayMs, took);
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && recorded.told && again === null)
            {
                recorded.told.replayMs = took;
            }
            askBehind();
        }
        lastFrame = recorded.commands;
        if (occlusion && !counted)
        {
            doneCounting(occlusion);
        }
        return read && checks ? readChecks(recorded.dump, checks, read, shot) : shot?.();
    }

    /**
     * @param {string[]} lines @param {any[]} checks
     * @param {() => Promise<Uint8Array[]>} read @param {(() => Promise<any>) | null} shot
     */
    async function readChecks(lines, checks, read, shot){
        const pixels = shot ? await shot() : undefined;
        await writeChecks(lines, checks, await read());
        return pixels;
    }

    /**
     * The stencil reference and blend constant a draw compares with and
     * blends by: states of the pass rather than of the pipeline, so set with
     * each draw that reads them.
     *
     * @param {any} pass @param {any} command
     */
    function referPassState(pass, command){
        const stencil = command.state?.stencil;
        if (stencil)
        {
            pass.setStencilReference(stencil.ref);
        }
        if (command.state?.blendConstant !== undefined)
        {
            pass.setBlendConstant(command.state.blendConstant);
        }
    }

    /**
     * One draw through shaders: its constants into the two stages' groups,
     * its textures into the third, then the geometry.
     *
     * @param {any} pass @param {any} pipeline @param {any} command
     */
    function replayProgram(pass, pipeline, command){
        const program = command.program;
        pass.setPipeline(pipeline.gpu);
        referPassState(pass, command);
        pass.bindBlocks(0, pipeline.bindGroupLayouts[0], program.vertexBlocks);
        pass.bindBlocks(1, pipeline.bindGroupLayouts[1], program.pixelBlocks);
        pass.bindSet(2, pipeline.bindGroupLayouts[2], program.set);
        pass.setVertexBuffer(0, command.vertices.gpu, command.vertices.offset);
        bindStreams(pass, command);
        const slot = beginCounting(pass);
        if (command.indices)
        {
            pass.setIndexBuffer(command.indices.gpu, command.indices.format,
                command.indices.offset);
            pass.drawIndexed(command.count, command.instances ?? 1, command.first,
                command.baseVertex);
        }
        else
        {
            drawInOrder(pass, command);
        }
        endCounting(pass, slot);
        figures.draws++;
        counters.programmable++;
    }

    /**
     * A level of a texture written, to go up at its next use.
     *
     * @param {any} entry @param {number} level
     * @param {{ left: number, top: number, right: number, bottom: number } | null} [part]
     *     of the level alone, read here; absent, all of it
     */
    function soil(entry, level, part){
        entry.dirtyLevels.add(level, part);
        entry.dirty = true;
        contents.raise();
    }

    /** An upload's texels out of the store, onto the queue. @param {any} command */
    function uploadKept(command){
        uploadPlayed = command;
        texelStore.with(command.key, sendPlayed);
        uploadPlayed = null;
    }

    /**
     * A pass for the frame's draws, one its draws can count in when the
     * frame counts.
     *
     * @param {any} frame @param {any} descriptor
     */
    function countingPass(frame, descriptor){
        descriptor.occlusion = frameOcclusion !== null;
        return frame.beginPass(descriptor);
    }

    /**
     * One surface's top-left corner into another's.
     *
     * @param {any} frame @param {any} from @param {any} into
     * @param {any} size  the smaller of the two
     */
    function copyCorner(frame, from, into, size){
        copyPart(COPIED.from, from, CORNER);
        copyPart(COPIED.to, into, CORNER);
        COPIED.size.width = size.width;
        COPIED.size.height = size.height;
        COPIED.size.depthOrArrayLayers = 1;
        frame.copyTexture(COPIED.from, COPIED.to, COPIED.size);
        COPIED.from.texture = COPIED.to.texture = null;
    }

    /**
     * A colour target's stand-in of a depth surface's size.
     *
     * @param {any} target @param {any} depth @param {number} place  which of the pass's it is
     */
    function standInOf(target, depth, place){
        if (target.view === null)
        {
            return noTarget(depth.width, depth.height);
        }
        for (let index = 0; index < colourStandIns.length; index++)
        {
            const one = colourStandIns[index];
            if (one.place === place && one.made.format === target.format
                && one.made.width === depth.width && one.made.height === depth.height)
            {
                one.usedIn = counters.frames;
                return one.made;
            }
        }
        return newStandIn(target.format, depth, place);
    }

    /** One more, and those no pass takes any longer given up.
     * @param {string} format @param {any} depth @param {number} place */
    function newStandIn(format, depth, place){
        colourStandIns = colourStandIns.filter(one=>{
            const used = counters.frames - one.usedIn <= STAND_IN_FRAMES;
            used || retiring.push(one.made);
            return used;
        });
        const made = backend.createSurface({
            width: depth.width,
            height: depth.height,
            format,
            label: 'colour-stand-in',
            usage: TextureUsage.RENDER_ATTACHMENT | TextureUsage.COPY_SRC | TextureUsage.COPY_DST,
        });
        colourStandIns.push({ made, place, usedIn: counters.frames });
        return made;
    }

    /**
     * The pass a command opens, drawing into a colour stand-in when its
     * depth surface is larger than its target (`colourStandIns`). The next
     * command's answer is the same object.
     *
     * @param {any} command
     */
    function widened(command){
        const { target, depth } = command;
        if (!depth || (depth.width === target.width && depth.height === target.height))
        {
            return command;
        }
        const { command: pass, extra } = throughStandIns;
        Object.assign(pass, command);
        pass.target = standInOf(target, depth, 0);
        pass.within = target;
        // Direct3D 9's targets past the first are drawn through stand-ins
        // of their own, given back as the first's is.
        pass.extraWithin = command.extra;
        if (command.extra)
        {
            extra.length = command.extra.length;
            for (let index = 0; index < extra.length; index++)
            {
                const one = command.extra[index];
                extra[index] = one ? standInOf(one, depth, index + 1) : null;
            }
            pass.extra = extra;
        }
        return pass;
    }

    /**
     * A pass through a stand-in must copy every target, including Direct3D
     * 9's targets after the first. A slot between two bound ones may be empty.
     * @param {any} frame @param {any} opened @param {boolean} into
     */
    function copyStandIns(frame, opened, into){
        const count = opened.extra?.length ?? 0;
        for (let index = 0; index <= count; index++)
        {
            const standIn = index ? opened.extra[index - 1] : opened.target;
            const real = index ? opened.extraWithin?.[index - 1] : opened.within;
            if (standIn?.texture && real)
            {
                copyCorner(frame, into ? real : standIn, into ? standIn : real, real);
            }
        }
    }

    /** @param {any} frame @param {any} pass @param {any} opened */
    function giveBack(frame, pass, opened){
        if (pass && opened?.within)
        {
            copyStandIns(frame, opened, false);
        }
    }

    /**
     * After an upload or a copy, reopen the pass loading what was there.
     * The clear belongs only to its first opening.
     * @param {any} frame @param {any} opened @param {boolean} load
     */
    function openPass(frame, opened, load){
        const value = load ? undefined : opened.clearColor;
        if (opened.within && value === undefined)
        {
            copyStandIns(frame, opened, true);
        }
        const depthStencilAttachment = opened.depth ? depthAttachment(opened, load) : undefined;
        if (!opened.extra)
        {
            // The command already names the target and the clear. Hand the
            // backend that command with the attachment for this opening.
            opened.clear = value !== undefined;
            opened.clearValue = value;
            opened.depthStencilAttachment = depthStencilAttachment;
            return countingPass(frame, opened);
        }
        const targets = [opened.target, ...opened.extra];
        return countingPass(frame, value === undefined ? { targets, depthStencilAttachment }
            : { targets, clearValues: new Array(targets.length).fill(value),
                depthStencilAttachment });
    }

    /**
     * @param {any} frame
     * @param {any} recorded @param {any} surface
     * @param {number} [cut]  draws played before the rest are passed over; -1 all
     */
    function replayInto(frame, recorded, surface, cut = -1){
        const droppedShaders = skipShaders();
        /** Draws reached so far, against `cut`. */
        let drawsReached = 0;
        /** @type {any} */
        let pass = null;
        /** @type {any} */
        let opened = null;
        /** @type {any} */
        let viewport = null;
        /** @type {any} */
        let scissor = null;
        const commands = recorded.commands;
        for (let played = 0; played < commands.length; played++)
        {
            const command = commands.items[played];
            if (command.kind === 'occlusion')
            {
                // A frame shown again counts nothing, and its counts may be others' by now.
                frameOcclusion && replayOcclusion(command);
                continue;
            }
            if (command.kind === 'pass')
            {
                giveBack(frame, pass, opened);
                opened = widened(command);
                drawArea = reachableArea(command.target);
                pass = openPass(frame, opened, false);
                continue;
            }
            if (command.kind === 'upload')
            {
                giveBack(frame, pass, opened);
                // The frame holds its uploads' keys until it is let go of: one
                // missing is the frame's texels lost, not an upload to skip.
                if (!texelStore.has(command.key))
                {
                    divergence?.('Direct3D', 'an upload\'s texels were let go of before its'
                        + ' frame was replayed: the level keeps what it held', 'loss');
                }
                // Read where the store keeps them: the staging copy is made
                // before the call returns.
                uploadKept(command);
                pass = null;
                continue;
            }
            if (command.kind === 'mips')
            {
                giveBack(frame, pass, opened);
                const made = command.build;
                if (made.status === 'rejected')
                {
                    failure(made.reason);
                }
                else
                {
                    replayMips(frame, made.value, command);
                }
                pass = null;
                continue;
            }
            if (command.kind === 'stretch')
            {
                giveBack(frame, pass, opened);
                const made = command.build;
                if (made.status === 'rejected')
                {
                    failure(made.reason);
                }
                else
                {
                    replayStretch(frame, made.value, command);
                }
                pass = null;
                continue;
            }
            if (command.kind === 'copy')
            {
                giveBack(frame, pass, opened);
                copyPart(COPIED.from, command.source, command.sourceOrigin);
                copyPart(COPIED.to, command.destination, command.destinationOrigin);
                COPIED.size.width = command.width;
                COPIED.size.height = command.height;
                frame.copyTexture(COPIED.from, COPIED.to, COPIED.size);
                COPIED.from.texture = COPIED.to.texture = null;
                pass = null;
                continue;
            }
            if (command.kind === 'depthWrite')
            {
                giveBack(frame, pass, opened);
                const made = command.build;
                if (made.status === 'rejected')
                {
                    failure(made.reason);
                }
                else
                {
                    frame.writeDepth(command.surface, command.words, made.value);
                }
                pass = null;
                continue;
            }
            if (!pass && opened)
            {
                pass = openPass(frame, opened, true);
                if (viewport)
                {
                    pass.setViewport(viewport);
                }
                if (scissor)
                {
                    pass.setScissor(scissor);
                }
            }
            if (command.kind === 'viewport')
            {
                // Setting the viewport sets the scissor to it, so a pass
                // reopened after this must not bring back an older scissor.
                viewport = command.rect;
                scissor = null;
                drawArea = reachableArea(command.rect);
                pass.setViewport(command.rect);
                continue;
            }
            if (command.kind === 'scissor')
            {
                scissor = command.rect;
                drawArea = reachableArea(command.rect);
                pass.setScissor(command.rect);
                continue;
            }
            if (cut >= 0 && drawsReached++ >= cut)
            {
                continue;
            }
            const outcome = command.build;
            if (outcome.status === 'rejected')
            {
                failure(outcome.reason);
                continue;
            }
            const pipeline = outcome.value;
            if (command.program && droppedShaders.size > 0
                && (droppedShaders.has(`vs${command.state?.vertexShader}`)
                    || droppedShaders.has(`ps${command.state?.pixelShader}`)))
            {
                // A frame played again on a paused program (`freeze`) drops what
                // `skipShader` names too: its draws were recorded before.
                continue;
            }
            if (command.program)
            {
                replayProgram(pass, pipeline, command);
                continue;
            }
            if (command.check?.probe && opened)
            {
                // What the target held before this draw: a draw that seems to
                // paint what was already there painted nothing.
                command.check.before = frame.snapshot(opened.target);
                pass = countingPass(frame, {
                    target: opened.target,
                    clear: false,
                    depthStencilAttachment: opened.depth
                        ? depthAttachment(opened, true)
                        : undefined,
                });
                if (viewport)
                {
                    pass.setViewport(viewport);
                }
                if (scissor)
                {
                    pass.setScissor(scissor);
                }
            }
            pass.setPipeline(pipeline.gpu);
            referPassState(pass, command);
            // Bound at once and kept by nothing, unless a check keeps it.
            const block = command.check
                ? pass.uniforms(command.uniforms)
                : pass.uniforms(command.uniforms, fixedUniformSlot);
            if (command.check)
            {
                command.check.block = block;
                // The objects this draw actually binds, by identity: two draws
                // recorded alike that bind different objects were served by a
                // cache, and only the identities say which one lied.
                command.check.bound = `pipe${resourceId(pipeline.gpu)}`
                    + ` vb${resourceId(command.vertices.gpu)}@${command.vertices.offset}`
                    + `(${command.vertices.gpu.label ?? '?'},${command.vertices.gpu.size ?? '?'})`
                    + (command.indices
                        ? ` ib${resourceId(command.indices.gpu)}@${command.indices.offset}`
                            + `(${command.indices.gpu.label ?? '?'},`
                            + `${command.indices.gpu.size ?? '?'})`
                        : '')
                    + command.stageBindings.map((/** @type {any} */ stage)=>
                        ` tv${resourceId(stage.view)}/sm${resourceId(stage.sampler)}`).join('');
            }
            const entries = bindingEntriesOf(command.stageBindings);
            entries[0].resource = block;
            pass.setBindings(0, pipeline.bindGroupLayout, entries);
            pass.setVertexBuffer(0, command.vertices.gpu, command.vertices.offset);
            bindStreams(pass, command);
            const slot = beginCounting(pass);
            if (command.indices)
            {
                pass.setIndexBuffer(command.indices.gpu, command.indices.format,
                    command.indices.offset);
                pass.drawIndexed(command.count, command.instances ?? 1, command.first,
                    command.baseVertex);
            }
            else
            {
                drawInOrder(pass, command);
            }
            endCounting(pass, slot);
            figures.draws++;
            if (command.check?.probe && opened)
            {
                // The target as this draw left it. The copy closes the pass,
                // so one that keeps what is there is opened for the rest.
                command.check.snapshot = frame.snapshot(opened.target);
                if (command.check.sampled && !keepsBlocksOf(String(command.check.sampled.format)))
                {
                    command.check.sampledShot = frame.snapshot(command.check.sampled);
                }
                const scratch = probeScratchFor(opened.target, opened.depth);
                pass = probePass(frame, scratch);
                if (viewport)
                {
                    pass.setViewport(viewport);
                }
                if (scissor)
                {
                    pass.setScissor(scissor);
                }
                pass.setPipeline(pipeline.gpu);
                referPassState(pass, command);
                pass.setBindings(0, pipeline.bindGroupLayout, entries);
                pass.setVertexBuffer(0, command.vertices.gpu, command.vertices.offset);
                bindStreams(pass, command);
                if (command.indices)
                {
                    pass.setIndexBuffer(command.indices.gpu, command.indices.format,
                        command.indices.offset);
                    pass.drawIndexed(command.count, 1, command.first, command.baseVertex);
                }
                else
                {
                    drawInOrder(pass, command);
                }
                command.check.again = frame.snapshot(scratch.target);
                // The same vertices, twice more: from a fresh buffer the region
                // was copied into on the device, and from one the program's own
                // bytes were written into.
                const check = command.check;
                const length = check.bytes.byteLength;
                const copied = backend.createDynamicBuffer({
                    size: length,
                    usage: BufferUsage.VERTEX | BufferUsage.COPY_DST,
                    label: 'probe-copy',
                });
                const written = backend.createDynamicBuffer({
                    size: length,
                    usage: BufferUsage.VERTEX | BufferUsage.COPY_DST,
                    label: 'probe-host',
                });
                const lock = written.lock(0, length, LockFlags.NOOVERWRITE);
                lock.data.set(check.bytes);
                written.unlock(lock);
                frame.copyBuffer(command.vertices.gpu, command.vertices.offset + check.offset,
                    copied.gpu, 0, length);
                const hostIndices = check.indices
                    ? backend.createDynamicBuffer({
                        size: check.indices.bytes.byteLength,
                        usage: BufferUsage.INDEX | BufferUsage.COPY_DST,
                        label: 'probe-indices',
                    })
                    : null;
                if (hostIndices)
                {
                    const held = hostIndices.lock(0, check.indices.bytes.byteLength,
                        LockFlags.NOOVERWRITE);
                    held.data.set(check.indices.bytes);
                    hostIndices.unlock(held);
                }
                const hostBlock = backend.createDynamicBuffer({
                    size: Math.ceil(check.uniforms.byteLength / 256) * 256,
                    usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST,
                    label: 'probe-block',
                });
                {
                    const held = hostBlock.lock(0, check.uniforms.byteLength,
                        LockFlags.NOOVERWRITE);
                    held.data.set(check.uniforms);
                    hostBlock.unlock(held);
                }
                const alternate = check.alternate?.status === 'fulfilled'
                    ? check.alternate.value
                    : null;
                const stage0 = command.stageBindings[0];
                const freshView = check.sampled
                    ? check.sampled.texture.createView({ label: 'probe-view' })
                    : null;
                const freshSampler = createSampler && stage0?.sampler?.probeDescriptor
                    ? createSampler({ ...stage0.sampler.probeDescriptor, label: 'probe-sampler' })
                    : null;
                /** @type {[string, Record<string, any>][]} */
                const variants = [
                    ['copy', { vertices: copied.gpu }],
                    ['host', { vertices: written.gpu }],
                    ['hostidx', { indices: hostIndices }],
                    ['hostuni', { block:
                        {
                            buffer: hostBlock.gpu,
                            offset: 0,
                            size: check.uniforms.byteLength,
                            dynamicOffset: 0,
                        } }],
                    ['newpipe', { pipeline: alternate }],
                    ['newview', { view: freshView }],
                    ['newsampler', { sampler: freshSampler }],
                    // A control: the same texture through a view of its smallest
                    // level. A draw that still shows the top level is not drawing
                    // with these entries at all.
                    ['smallview', {
                        view: check.sampled && (check.sampled.mipLevelCount ?? 1) > 1
                            ? check.sampled.texture.createView({
                                label: 'probe-small',
                                baseMipLevel: check.sampled.mipLevelCount - 1,
                                mipLevelCount: 1,
                            })
                            : null,
                    }],
                    // Two samplers that must change the picture if the binding
                    // is honoured at all: one mirrors, one clamps and points.
                    ['mirrorsampler', {
                        sampler: createSampler && stage0?.sampler?.probeDescriptor
                            ? createSampler({
                                ...stage0.sampler.probeDescriptor,
                                addressModeU: 'mirror-repeat',
                                addressModeV: 'mirror-repeat',
                                label: 'probe-mirror',
                            })
                            : null,
                    }],
                    ['clampsampler', {
                        sampler: createSampler && stage0?.sampler?.probeDescriptor
                            ? createSampler({
                                ...stage0.sampler.probeDescriptor,
                                magFilter: 'nearest',
                                minFilter: 'nearest',
                                addressModeU: 'clamp-to-edge',
                                addressModeV: 'clamp-to-edge',
                                lodMaxClamp: 0,
                                label: 'probe-clamp',
                            })
                            : null,
                    }],
                    ['newshader', {
                        pipeline: check.alternateShader?.status === 'fulfilled'
                            ? check.alternateShader.value
                            : null,
                    }],
                ];
                for (const [name, variant] of variants)
                {
                    if (Object.values(variant).some(value=>!value))
                    {
                        continue;
                    }
                    const drawPipeline = variant.pipeline ?? pipeline;
                    const drawEntries = entries.map((/** @type {any} */ entry)=>{
                        if (entry.binding === 0 && variant.block)
                        {
                            return { binding: 0, resource: variant.block };
                        }
                        if (entry.binding === 1 && variant.view)
                        {
                            return { binding: 1, resource: variant.view };
                        }
                        if (entry.binding === 2 && variant.sampler)
                        {
                            return { binding: 2, resource: variant.sampler };
                        }
                        return entry;
                    });
                    pass = probePass(frame, scratch);
                    if (viewport)
                    {
                        pass.setViewport(viewport);
                    }
                    pass.setPipeline(drawPipeline.gpu);
                    pass.setBindings(0, drawPipeline.bindGroupLayout, drawEntries);
                    pass.setVertexBuffer(0, variant.vertices ?? command.vertices.gpu,
                        variant.vertices ? 0 : command.vertices.offset);
                    bindStreams(pass, command);
                    if (command.indices)
                    {
                        if (variant.indices)
                        {
                            pass.setIndexBuffer(variant.indices.gpu, command.indices.format, 0);
                        }
                        else
                        {
                            pass.setIndexBuffer(command.indices.gpu, command.indices.format,
                                command.indices.offset);
                        }
                        pass.drawIndexed(command.count, 1, command.first,
                            variant.vertices ? 0 : command.baseVertex);
                    }
                    else
                    {
                        drawInOrder(pass, command);
                    }
                    check[name] = frame.snapshot(scratch.target);
                }
                const quadPipeline = check.quad?.status === 'fulfilled'
                    ? check.quad.value
                    : null;
                if (quadPipeline)
                {
                    const width = opened.target.width;
                    const height = Math.round(opened.target.height * 0.625);
                    const quad = new DataView(new ArrayBuffer(28 * 6));
                    [[0, 0, 0, 0], [width, 0, 1, 0], [0, height, 0, 1],
                        [0, height, 0, 1], [width, 0, 1, 0], [width, height, 1, 1]]
                        .forEach(([x, y, u, v], index)=>{
                            const at = index * 28;
                            quad.setFloat32(at, x, true);
                            quad.setFloat32(at + 4, y, true);
                            quad.setFloat32(at + 8, 0.5, true);
                            quad.setFloat32(at + 12, 1, true);
                            quad.setUint32(at + 16, 0xffffffff, true);
                            quad.setFloat32(at + 20, u, true);
                            quad.setFloat32(at + 24, v, true);
                        });
                    const quadBuffer = backend.createDynamicBuffer({
                        size: quad.byteLength,
                        usage: BufferUsage.VERTEX | BufferUsage.COPY_DST,
                        label: 'probe-quad',
                    });
                    const held = quadBuffer.lock(0, quad.byteLength, LockFlags.NOOVERWRITE);
                    held.data.set(new Uint8Array(quad.buffer));
                    quadBuffer.unlock(held);
                    pass = probePass(frame, scratch);
                    if (viewport)
                    {
                        pass.setViewport(viewport);
                    }
                    pass.setPipeline(quadPipeline.gpu);
                    pass.setBindings(0, quadPipeline.bindGroupLayout, entries.map(
                        (/** @type {any} */ entry)=>entry.binding === 0
                            ? { binding: 0, resource:
                                {
                                    buffer: hostBlock.gpu,
                                    offset: 0,
                                    size: check.uniforms.byteLength,
                                    dynamicOffset: 0,
                                } }
                            : entry));
                    pass.setVertexBuffer(0, quadBuffer.gpu, 0);
                    pass.draw(6, 1, 0);
                    check.quadShot = frame.snapshot(scratch.target);
                }
                pass = countingPass(frame, {
                    target: opened.target,
                    clear: false,
                    depthStencilAttachment: opened.depth
                        ? depthAttachment(opened, true)
                        : undefined,
                });
                if (viewport)
                {
                    pass.setViewport(viewport);
                }
                if (scissor)
                {
                    pass.setScissor(scissor);
                }
            }
        }
        giveBack(frame, pass, opened);
        // The pass kept to be filled again keeps no surface alive past its frame.
        const { command, extra } = throughStandIns;
        command.target = command.within = command.depth = command.extraWithin = null;
        extra.length = 0;
        if (surface)
        {
            frame.present(surface);
        }
    }

    /** @param {any} command a pass command with a depth target @param {boolean} load */
    function depthAttachment(command, load){
        // What is not said is undefined, which WebGPU reads as absent.
        const { attachment } = command;
        const reads = command.readsDepth;
        const depth = load || reads ? undefined : command.clearDepth;
        const stencil = load || reads ? undefined : command.clearStencil;
        const stencilled = hasStencil(command.depth.format);
        attachment.view = command.depth.view;
        attachment.depthReadOnly = reads ? true : undefined;
        attachment.depthLoadOp = reads ? undefined : depth === undefined ? 'load' : 'clear';
        attachment.depthStoreOp = reads ? undefined : 'store';
        attachment.depthClearValue = depth === undefined ? 1 : depth;
        attachment.stencilReadOnly = reads && stencilled ? true : undefined;
        attachment.stencilLoadOp = reads || !stencilled ? undefined
            : stencil === undefined ? 'load' : 'clear';
        attachment.stencilStoreOp = reads || !stencilled ? undefined : 'store';
        attachment.stencilClearValue = stencil === undefined ? 0 : stencil;
        return attachment;
    }
}
