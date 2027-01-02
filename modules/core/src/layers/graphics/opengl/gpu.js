/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The GL context's draws, on the GPU.
 *
 * A context records state and hands each draw here with the `Scene` the
 * processor pipeline would have drawn from; this turns it into a backend
 * draw. The frame is recorded as the program draws and replayed when it
 * swaps, because a pipeline compiles asynchronously and a draw cannot wait
 * for one; the replay awaits every pipeline the frame needs and then encodes
 * the whole frame at once, the way the Direct3D renderers do.
 *
 * What is decided here and nowhere else:
 *
 * - **A buffer object is a dynamic backend buffer, and a write into it picks
 *   its own lock flag.** GL promises nothing about a write's relation to the
 *   draws before it, so this tracks which byte ranges each unflushed frame's
 *   draws read: a write that touches none of them travels as a range under
 *   NOOVERWRITE, and one that does renames the buffer so the recorded draws
 *   keep what they read. A rename per write would send the whole buffer per
 *   write, which is the cost this bookkeeping exists to avoid.
 * - **Arrays go to the GPU as they lie when they can.** A vertex buffer's
 *   interleaved vertex is bound as slots and attributes and never read on
 *   the processor; only the index list is, to find the vertex range and to
 *   widen it to a format the GPU takes. Arrays in client memory are copied
 *   by that range into a ring; a vertex assembled on the processor (immediate
 *   mode, a lit draw, a type the GPU cannot read) is packed into the canonical
 *   layout and takes the same road.
 * - **A clear is a draw.** A pass's load operation ignores the scissor, the
 *   colour mask and the depth mask; GL's clear honours all three, and a
 *   triangle over the viewport does too.
 * - **The frame shown is an opaque copy of the back buffer**, alternating
 *   between two surfaces across swaps: a program's destination alpha is its
 *   own scratch and must not decide what the page shows through, and a copy
 *   is never drawn into while the page is still reading it.
 * - **Textures are uploaded from the texels the context decoded**, in one
 *   uncompressed format, when a draw first samples them or after the context
 *   marks them written. What a level holds on the GPU is what the context
 *   holds, except after a copy from the framebuffer, which lives only here.
 */

import { COMMAND_BYTES, RECORDING_BYTES } from '../internal/recorded.js';
import { GL, VIEWPORT_COUNT } from './constants.js';
import { GuestSpan, putBytes, putRows, sourceFields } from '../internal/guest-span.js';
import { FNV_OFFSET, fnv1a } from '../../../system/hash.js';
import { ValueMap } from '../../../system/value-key.js';
import { createBufferReads } from './buffer-reads.js';
import { IDENTITY, invert, multiply, transpose } from './matrix.js';
import { writeNormalMatrix } from './lighting.js';
import { EMPTY_STORE,
    FACE_STRIDE, Level, attachedLevelKey, attachmentImage, attachmentLayers,
    createTextureObject, isTextureComplete, knownOf, levelKey, ownBytes, textureCopies,
    textureEdits, unionRect,
    widenWritten,
} from './objects.js';
import { ASTC_BLOCKS, BLOCK_BYTES } from '../webgpu/internal/astc.js';
import { depthWriteBuffer } from '../webgpu/internal/depth.js';
import { UniformSlot, resourceId } from '../webgpu/internal/bindings.js';
import { ObjectCache } from '../webgpu/internal/object-cache.js';
import { createPipelineWaits } from '../webgpu/internal/pipeline-waits.js';
import { MetSet, createSetsMet } from './sets-met.js';
import { createWordTable } from '../webgpu/internal/word-table.js';
import { Numbers, Part } from '../internal/part.js';
import { ByNumber } from '../internal/by-number.js';
import { Spares } from '../internal/spares.js';
import { SIZED_FORMATS, TEX, gpuStorageOf, sizedFormatOf } from './formats.js';
import { blankStorage, depthSlice, deviceBytes } from './texture-levels.js';
import { compressedBytes, decodeS3tc } from './texture.js';
import { rootKeyOf } from './texture-views.js';
import {
    CANONICAL_LAYOUT, CANONICAL_STRIDE, clientAddress, clientLength, firstClientVertex,
    createLayoutPlanner, drawsGeometryInput,
    expandIndices, geometryOrder, indicesAsTheyLie, instanceElements, isList, lastProvoking,
    lockedFor, LockedReads, packVertices, indexBounds, scanIndices, ScannedIndices, topologyOf,
    vertexRange,
} from './gpu-layout.js';
import { FrameTexels, SMALL_TEXELS } from './frame-texels.js';
import { KEPT_FRAMES, indexKind } from './kept-ranges.js';
import { createGlGeometry } from './gpu-geometry.js';
import { TESS_DRAW_ENTRIES, createGlTessellation } from './gpu-tessellation.js';
import { createGlCompute, createGlMemory } from './gpu-compute.js';
import { IMAGE_FORMATS } from './glsl-storage.js';
import { createTexelStore } from '../internal/texel-store.js';
import { letGoOf } from '../internal/held-bytes.js';
import { HighestIndices } from '../internal/highest-indices.js';
import { drewPast } from '../webgpu/internal/gpu-work.js';
import { createLevelSpill } from './level-spill.js';

/** The formats an image unit binds a texture's storage in: WebGPU's storage formats. */
const IMAGE_STORAGE = new Set(IMAGE_FORMATS.map(([, , format])=>format));

/**
 * The side of a format's block: 4 for a compressed one, which WebGPU copies in whole
 * blocks (a level of 2x2 as its 4x4 block), 1 for any other.
 *
 * @param {string} format
 */
const blockSide = format=>(/^(bc|astc|etc)/.test(format) ? 4 : 1);
/** @param {number} extent @param {number} block  `extent` in whole blocks */
const wholeBlocks = (extent, block)=>Math.ceil(extent / block) * block;
import {
    FRAGMENT_PROGRAM_BINDING, FRAGMENT_PROGRAM_GROUP, VARYING_TEXCOORDS,
    VERTEX_PROGRAM_BINDING, needsOf, samplerBinding, samplerIndex,
} from './arb-wgsl.js';
import {
    BLIT_UNIFORM_FLOATS, CLEAR_UNIFORM_FLOATS, CLIP_PLANES, COPY_UNIFORM_FLOATS, READS, READS_ALL,
    UNIFORM, UNITS,
    blitKey, clearDescriptor, clearKey, copyKey, drawDescriptor, drawKey, generateBlit,
    blendsBySecondSource, generateClear, generateCopy, generateDraw, generateShow,
    lightingStateOf, showDescriptor, showKey, writeLighting,
} from './wgsl.js';
import { MATRIX_STATE as MATRIX_ONLY, packState } from './glsl-state.js';
import {
    GLSL_BLOCK_BINDING, GLSL_COUNTER_BINDING, GLSL_GEOMETRY_BINDING, GLSL_GEOMETRY_DRAW_GROUP,
    GLSL_IMAGE_BINDING, GLSL_STORAGE_BINDING, GLSL_VERTEX_BINDING, feedbackWrites,
    samplerTypeOf, textureLayoutOf,
} from './glsl-wgsl.js';
import { wordsOf } from '../../../system/floats.js';

/**
 * A framebuffer object is drawn upside down -- its first row GL's bottom
 * one, the row a texture made from it holds first -- and the window's back
 * buffer the right way up: `DrawTarget.flipped` says which a target is, and
 * the vertex stage (`uniforms.misc.z`), the viewport and scissor, the front
 * face and every copy between the two follow it.
 */

/** What a texture holds, or a sampler reads, in a divergence's words. */
const KIND_WORDS = /** @type {Record<string, string>} */ ({ float: 'a float',
    sint: 'an integer', uint: 'an unsigned integer', depth: 'a depth (shadow)',
    stencil: 'a stencil' });

/** A texture's TEXTURE_COMPARE_FUNC as a comparison sampler's function. */
const COMPARE_FUNCTIONS = /** @type {Record<number, string>} */ ({
    [GL.NEVER]: 'never', [GL.LESS]: 'less', [GL.EQUAL]: 'equal', [GL.LEQUAL]: 'less-equal',
    [GL.GREATER]: 'greater', [GL.NOTEQUAL]: 'not-equal', [GL.GEQUAL]: 'greater-equal',
    [GL.ALWAYS]: 'always',
});

/**
 * Which of a unit's bindings a GLSL sampler of each shape reads (`Scene`'s
 * `boundTextures`): the shapes a unit has no binding for yet read the
 * incomplete texture.
 *
 * @type {Readonly<Record<string, string>>}
 */
const BOUND_TARGETS = Object.freeze({
    '1D': 'oneD', '2D': 'twoD', Cube: 'cube', '3D': 'threeD', '1DArray': 'oneDArray',
    '2DArray': 'twoDArray', CubeArray: 'cubeArray', '2DRect': 'rectangle',
    '2DMS': 'twoDMultisample', '2DMSArray': 'twoDMultisampleArray', Buffer: 'buffer',
});

/**
 * A uniform block's binding as a draw records it.
 *
 * @typedef {{ binding: number, resource: { buffer: any, offset: number, size: number } }}
 *     UniformBlockBinding
 */

/**
 * The frames a buffer object goes unwritten before a draw's indices over it are not scanned:
 * the frame is taken to read all of it (`readsWhole`).
 */
export const STILL_FRAMES = 60;
/** @type {readonly UniformBlockBinding[]} */
const NO_BLOCKS = Object.freeze([]);
/** The order of a primitive with no vertex. */
const NO_ORDER = new Uint32Array(0);
/** A draw's slots where its vertices come out of passes before it. @type {readonly any[]} */
const NO_SLOTS = Object.freeze([]);

/**
 * A draw state's texture units when the scene enables none: frozen, so a write fails.
 * @type {import('./wgsl.js').DrawState['units']}
 */
/** A unit's generation modes where it generates none. */
const NO_MODES = /** @type {readonly (number | null)[]} */ (Object.freeze([]));
/** @type {readonly import('./pipeline.js').SceneUnit[]} */
const NO_UNITS = [];

/** GL_BLEND_COLOR's initial value, for a scene that names none. */
const NO_BLEND_COLOUR = Object.freeze([0, 0, 0, 0]);
/** A unit's coordinate generation when it generates none. */
const NO_GENERATION = /** @type {(number | null)[]} */ (Object.freeze([null, null, null, null]));


/** The formats every drawable is backed by. */
const COLOUR_FORMAT = 'bgra8unorm';
const SHOW_KEY = showKey(COLOUR_FORMAT);
const SHOW_SHADER = generateShow();
const SHOW_DESCRIPTOR = showDescriptor(COLOUR_FORMAT);
const DEPTH_FORMAT = 'depth24plus-stencil8';
const TEXTURE_FORMAT = 'rgba8unorm';
/** The most a level holds of the run's cache in one piece on its way up: it goes in pieces. */
const UPLOAD_PIECE = 256 << 10;

/** What a state matrix binding reads when there is no matrix behind it. */

/** GPUShaderStage bits. */
const VERTEX_STAGE = 1;
const FRAGMENT_STAGE = 2;
const COMPUTE_STAGE = 4;
/** GL_PRIMITIVES_GENERATED, a query target counted here (`context-queries.js` the rest). */
const PRIMITIVES_GENERATED = 0x8c87;

/** The list a geometry shader's primitives are drawn as, by their vertices. */
const GEOMETRY_TOPOLOGIES = /** @type {('point-list' | 'line-list' | 'triangle-list')[]} */ ([
    'point-list', 'point-list', 'line-list', 'triangle-list']);

/**
 * The list the tessellator's primitives are drawn as.
 *
 * @param {import('./glsl-link-tess.js').TessLayout} layout
 * @returns {'point-list' | 'line-list' | 'triangle-list'}
 */
const tessellatedTopology = layout=>(layout.pointMode ? 'point-list'
    : layout.mode === 'isolines' ? 'line-list' : 'triangle-list');

/**
 * GL filter -> the sampler's filters.
 *
 * @type {Readonly<Record<number, { filter: string, mip: string | null }>>}
 */
const FILTERS = Object.freeze({
    [GL.NEAREST]: { filter: 'nearest', mip: null },
    [GL.LINEAR]: { filter: 'linear', mip: null },
    [GL.NEAREST_MIPMAP_NEAREST]: { filter: 'nearest', mip: 'nearest' },
    [GL.LINEAR_MIPMAP_NEAREST]: { filter: 'linear', mip: 'nearest' },
    [GL.NEAREST_MIPMAP_LINEAR]: { filter: 'nearest', mip: 'linear' },
    [GL.LINEAR_MIPMAP_LINEAR]: { filter: 'linear', mip: 'linear' },
});

/**
 * GL wrap -> the sampler's address mode. A border clamp has no counterpart
 * and clamps to the edge (A186): outside the texture the edge's texels are
 * read where the border colour would be, said when it is sampled.
 *
 * @type {Readonly<Record<number, string>>}
 */
const WRAPS = Object.freeze({
    [GL.REPEAT]: 'repeat',
    [GL.CLAMP]: 'clamp-to-edge',
    [GL.CLAMP_TO_EDGE]: 'clamp-to-edge',
    [GL.CLAMP_TO_BORDER]: 'clamp-to-edge',
    [GL.MIRRORED_REPEAT]: 'mirror-repeat',
});

/** @param {number} value */
const alignUp = value=>(value + 3) & ~3;

/** The base formats with an alpha of their own. @type {Set<number>} */
const HAS_ALPHA = new Set([GL.RGBA, GL.ALPHA, GL.LUMINANCE_ALPHA, GL.INTENSITY]);

/**
 * Where draws land: the window's back buffer, or a framebuffer object's
 * attachments, as views a pass opens on.
 *
 * @typedef {Object} DrawTarget
 * @property {string} key
 * @property {number} width
 * @property {number} height
 * @property {boolean} flipped  rows run up from GL's bottom one: a framebuffer object
 * @property {(any | null)[]} colours  per draw buffer, a view to write or null
 * @property {string[]} formats  per draw buffer, '' where none
 * @property {number[]} masks  per draw buffer, the channels it has (an RGB one no alpha)
 * @property {any | null} depth  the depth-stencil view, or none
 * @property {string} depthFormat  '' where there is none
 * @property {Set<object>} attached  the textures it draws into
 * @property {object | null} depthTexture  the texture its depth-stencil attachment is
 *           a level of, or none
 * @property {number} [number]  what of it a pipeline is made of, once a draw asked (`pipelineOf`)
 */

/**
 * The S3TC format a program uploaded -> the block-compressed format a device
 * that has `texture-compression-bc` samples it as. Both DXT1 variants are the
 * same block layout; WebGPU has one BC1 format for either.
 *
 * @type {Readonly<Record<number, string>>}
 */
const BC_FORMATS = Object.freeze({
    [GL.COMPRESSED_RGB_S3TC_DXT1_EXT]: 'bc1-rgba-unorm',
    [GL.COMPRESSED_RGBA_S3TC_DXT1_EXT]: 'bc1-rgba-unorm',
    [GL.COMPRESSED_RGBA_S3TC_DXT3_EXT]: 'bc2-rgba-unorm',
    [GL.COMPRESSED_RGBA_S3TC_DXT5_EXT]: 'bc3-rgba-unorm',
});
/** The kind of blocks each is, for texels the GPU makes blocks of. */
const BLOCKS_AS = Object.freeze({ 'bc1-rgba-unorm': 'dxt1', 'bc2-rgba-unorm': 'dxt3',
    'bc3-rgba-unorm': 'dxt5' });

/** Whether a device's format is of blocks, which no texels go into. @param {string} format */
const ofBlocksOnly = format=>/^(bc|astc)/.test(format);

/**
 * The kind of block each S3TC format is of, for a device with ASTC and no BC, whose textures are of
 * ASTC's blocks made of them as they go up (`webgpu/internal/astc.js`).
 *
 * @type {Readonly<Record<number, import('../webgpu/internal/astc.js').BlockKind>>}
 */
const S3TC_KINDS = Object.freeze({
    [GL.COMPRESSED_RGB_S3TC_DXT1_EXT]: 'dxt1',
    [GL.COMPRESSED_RGBA_S3TC_DXT1_EXT]: 'dxt1',
    [GL.COMPRESSED_RGBA_S3TC_DXT3_EXT]: 'dxt3',
    [GL.COMPRESSED_RGBA_S3TC_DXT5_EXT]: 'dxt5',
});

/**
 * @typedef {Object} GpuServices
 * @property {any} backend
 * @property {(descriptor: any) => any} createSampler
 * @property {(detail: string, severity?: 'loss') => void} [divergence]
 * @property {() => void} [unkept]  told that a client range a draw was named is not here
 * @property {boolean} [dumpDraws]  describe every draw of the last frame
 * @property {number} [dumpEvery]  the same for every this-many-th frame, the last
 *           `DUMPS_KEPT` of them kept (`diagnostics().dumps`)
 * @property {number} [maxDraws]    stop a frame after this many draws
 * @property {boolean} [keepDraws]  false: what a draw is made of is found again at every draw, the
 *     arm of the gate, and the first thing to try where a program draws wrong
 * @property {string | null} [skipTexture]  drop draws sampling these ids
 * @property {{ dumpFrames: number, skipTexture?: string, snapshot?: string,
 *     written?: (lines: string[], frame: number) => void, devices?: Set<() => any>,
 *     snapped?: (id: string, shot: { width: number, height: number, data: Uint8Array,
 *         format: string, info?: string }) => void } | null} [liveDump]
 *           the graphics worker's switches a running program's page sets
 *           (`app.debug.dumpFrames`, `app.debug.skipTexture`), read at each
 *           frame's end for the next
 * @property {string | null} [probeTexture]  read the target around its draws
 * @property {boolean} [keepBlocks]  an S3TC texture the device takes as BC blocks keeps
 *           its blocks after the upload as well: the reference arm of the gate that
 *           holds letting them go to every answer and upload (`blocks-let-go.test.js`)
 * @property {boolean} [compressedTextures]  the device has `texture-compression-bc`:
 *           an S3TC texture whose every level kept its blocks travels as
 *           blocks instead of the texels the context decoded them into
 * @property {(name: string, length: number) => import('../../cache/scratch.js').Held}
 *     [holds]  memory of the run's cache a spilled level's bytes are taken back into
 * @property {import('../internal/texel-store.js').TexelCache | null} [texelCache]  the
 *           root's names in the run's cache (`channelSpace`), where texels no draw has
 *           needed wait (`spill`)
 * @property {boolean} [astcTextures]  the device has `texture-compression-astc` and
 *           no BC: an S3TC texture whose every level kept its blocks, none of
 *           them with a texel of DXT1's fourth colour, is of ASTC 4x4 blocks
 *           (`webgpu/internal/astc.js`), a byte a texel where decoded it is four
 */

/**
 * One draw's line in a dump: the state it ran under, what it sampled and
 * what its uniform blocks carried. Hex for the GL enumerants, so a line can
 * be read against a call log; decimal for everything a picture depends on
 * the value of.
 */

/** @param {number} value */
const hex = value=>`0x${(value >>> 0).toString(16)}`;

/**
 * @param {{ x: number, y: number, width: number, height: number,
 *           minDepth?: number, maxDepth?: number }} rect
 */
const describeRect = rect=>`[${rect.x},${rect.y} ${rect.width}x${rect.height}`
    + `${rect.minDepth === undefined ? '' : ` d${rect.minDepth}..${rect.maxDepth}`}]`;

/** @typedef {import('./objects.js').SetParameters} SetParameters */
/** @typedef {import('../webgpu/internal/bindings.js').UniformRecording} UniformRecording */

/**
 * `slot` in the record its holder keeps, made once and filled again: a cache's block is
 * written over in place, and a command keeps the place it was given.
 *
 * @param {UniformSlot | null} own @param {UniformSlot} slot @returns {UniformSlot}
 */
const ownSlot = (own, slot)=>(own ?? new UniformSlot(slot.page, slot.at,
    slot.size)).take(slot);

/** Whether two commands' blocks are one place. @param {any} a @param {any} b */
const sameBlock = (a, b)=>a === b || (!!a && !!b && a.same(b));

/**
 * A uniform block as floats, rounded, with the run of zeroes it ends in
 * dropped: what a program bound is at the front of its block, and the tail
 * of a fixed one is fog and padding nobody reads.
 *
 * @param {UniformSlot | null} block
 */
function describeBlock(block){
    if (!block)
    {
        return '-';
    }
    /** @type {number[]} */
    const values = [];
    const floats = block.floats();
    for (let i = 0; i < floats.length; i++)
    {
        values.push(Number.isFinite(floats[i]) ? Number(floats[i].toFixed(4)) : floats[i]);
    }
    while (values.length > 0 && values[values.length - 1] === 0)
    {
        values.pop();
    }
    return `[${values.join(' ')}]`;
}

/**
 * How many draws of one frame a probe reads around: each is two full-target
 * read-backs, and a texture every light samples is in hundreds of draws.
 */
const PROBE_LIMIT = 4;

/** How many frames `dumpEvery` keeps. */
const DUMPS_KEPT = 120;
/** The bytes of a dumped frame's vertices and indices read back, from its first draw on. */
const CHECKED_FRAME_BYTES = 32 << 20;
/** The most of one range a check reads back: a draw from a large buffer reads its start. */
const CHECKED_BYTES = 1 << 18;
/**
 * How many later recordings of other contexts one may stay open beside before it is sent. A
 * choice, not tuned: more holds more frames' releases, fewer adds a submit more often.
 */
const OPEN_CUTS = 8;
/** Bytes of kept ranges' device buffers let go that wait for a range of their size. */
const KEPT_SPARE_BYTES = 8 << 20;
/**
 * And the frames each waits. Lists whose lengths move every frame ask for one of a size now and
 * then: given back sooner, one was made and another destroyed several times a second for ever.
 */
export const KEPT_SPARE_FRAMES = 1200;

/** The bytes a check compares at once: what the program had is kept as a hash a block. */
const CHECK_BLOCK = 16;

/**
 * A range a dumped draw reads, to be read back from the GPU after the frame:
 * where it lies there, and what the program had there at the call, as a hash
 * each `CHECK_BLOCK` bytes - no copy of the bytes is kept.
 *
 * @typedef {{ buffer: any, offset: number, size: number, name: string,
 *     expected: Uint32Array }} CheckedRange
 */

/** @typedef {import('../internal/guest-span.js').ByteSource} ByteSource */

/**
 * What a frame's replay keeps of its probes, checks, counted draws and tessellated draws
 * while it has none, which is nearly always: a list each, made at every replay, was the
 * played side's garbage. `grown` gives a list of its own at the first.
 * @type {any[]}
 */
const NO_ITEMS = /** @type {any[]} */ (/** @type {unknown} */ (Object.freeze([])));
/** @type {Set<number>} */
const NO_PROBES = new Set();
/** The texts a frame that is not dumped has said. @type {Set<string>} */
const NOTHING_DUMPED = new Set();
/** @template T @param {T[]} list @returns {T[]} */
const grown = list=>(list === NO_ITEMS ? [] : list);

/** @param {number} hash @param {number} offset @param {Uint8Array} part */
const foldHash = (hash, offset, part)=>fnv1a(part, hash);

/**
 * The hash of each `CHECK_BLOCK` bytes of a range.
 *
 * @param {ByteSource} bytes
 */
export const blockHashes = bytes=>{
    const hashes = new Uint32Array(Math.ceil(bytes.length / CHECK_BLOCK));
    for (let block = 0; block < hashes.length; block++)
    {
        const from = block * CHECK_BLOCK;
        const part = bytes.subarray(from, from + CHECK_BLOCK);
        hashes[block] = part instanceof GuestSpan
            ? part.guest.foldBytes(part.address, part.length, foldHash, FNV_OFFSET) : fnv1a(part);
    }
    return hashes;
};

/**
 * What the GPU held for a draw's ranges against what the program had at the call,
 * as one clause of its dump line: the blocks of each range that differ, and where the
 * first begins.
 *
 * @param {CheckedRange[]} ranges @param {Uint8Array[]} held
 */
export const describeHeld = (ranges, held)=>{
    /** @type {string[]} */
    const differing = [];
    ranges.forEach((range, k)=>{
        const gpu = blockHashes(held[k]);
        let count = 0;
        let first = -1;
        for (let block = 0; block < range.expected.length; block++)
        {
            if (gpu[block] !== range.expected[block])
            {
                count++;
                first = first < 0 ? block * CHECK_BLOCK : first;
            }
        }
        if (count > 0)
        {
            differing.push(`${range.name} ${count}/${range.expected.length} blocks of`
                + ` ${CHECK_BLOCK} bytes, first at ${first}`);
        }
    });
    return differing.length === 0 ? 'gpu=same' : `gpu=differs(${differing.join('; ')})`;
};

/**
 * Where a snapshot of the target is read: a spread of points across the
 * rectangle the draw was scissored to, and a coarse grid over it for how
 * much variety the whole holds -- a draw's own region, because most draws
 * touch a corner of the frame and fixed screen points would read pixels
 * they never had. A draw that painted nothing has the same points before
 * and after and one colour across the grid; one that painted a lit surface
 * has neither.
 *
 * @param {{ width: number, height: number, data: Uint8Array }} shot
 * @param {{ x: number, y: number, width: number, height: number }} rect
 */
export function describeSnapshot(shot, rect){
    /** @param {number} x @param {number} y */
    const at = (x, y)=>{
        const px = Math.min(shot.width - 1, rect.x + Math.floor(x * Math.max(1, rect.width)));
        const py = Math.min(shot.height - 1, rect.y + Math.floor(y * Math.max(1, rect.height)));
        const index = (py * shot.width + px) * 4;
        return `${shot.data[index + 2]}/${shot.data[index + 1]}/${shot.data[index]}`;
    };
    const points = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75],
        [0.5, 0.125], [0.125, 0.5]];
    /** @type {Set<string>} */
    const seen = new Set();
    for (let y = 0.05; y < 0.95; y += 0.06)
    {
        for (let x = 0.05; x < 0.95; x += 0.06)
        {
            seen.add(at(x, y));
        }
    }
    return `${points.map(([x, y])=>at(x, y)).join(',')} distinct=${seen.size}`;
}

/** The store of no buffer. @type {{ data: Uint8Array, size: number }} */
const NO_STORE = { data: EMPTY_STORE, size: 0 };

/** @returns {boolean} whether a texture is alive in no context */
const nobodys = ()=>false;

/**
 * The device's copy of a texture (`TextureRecord`). One its last user left is filled again.
 */
class TextureCopy
{
    constructor(){
        /** @type {any} */
        this.gpu = null;
        this.users = 0;
        this.standalone = false;
        /** @type {WeakMap<object, any> | undefined} */
        this.aliases = undefined;
        this.width = 0;
        this.height = 0;
        this.levels = 0;
        this.cube = false;
        this.format = '';
        /** @type {ByNumber<any>} */
        this.views = new ByNumber();
        /** @type {number | undefined} */
        this.usedIn = undefined;
        /** @type {import('./formats.js').SizedFormat | undefined} */
        this.sized = undefined;
        /** @type {number | undefined} */
        this.depth = undefined;
        /** @type {string | undefined} */
        this.dimension = undefined;
        /** @type {import('./formats.js').GpuStorage | undefined} */
        this.storage = undefined;
        /** @type {'f' | 'u' | 'i' | undefined} */
        this.kind = undefined;
        this.fitsAt = -1;
        /** @type {any} */
        this.sampleView = undefined;
        /** @type {ByNumber<any>} */
        this.baseViews = new ByNumber();
    }

    /**
     * @param {any} gpu @param {number} width @param {number} height @param {number} levels
     * @param {boolean} cube @param {string} format
     */
    fill(gpu, width, height, levels, cube, format){
        this.gpu = gpu;
        this.users = 0;
        this.standalone = false;
        this.aliases = undefined;
        this.width = width;
        this.height = height;
        this.levels = levels;
        this.cube = cube;
        this.format = format;
        this.views.clear();
        this.usedIn = undefined;
        this.sized = undefined;
        this.depth = undefined;
        this.dimension = undefined;
        this.storage = undefined;
        this.kind = undefined;
        this.fitsAt = -1;
        this.sampleView = undefined;
        this.baseViews.clear();
        return this;
    }
}

/**
 * The lod range a sampler clamps to (3.8.8): GL_TEXTURE_MIN_LOD and
 * GL_TEXTURE_MAX_LOD, and no level past GL_TEXTURE_MAX_LEVEL, each counted
 * from the base level, where the view a draw samples starts. A filter
 * without a mipmap reads the base level alone; WebGPU clamps no lod below
 * zero, so a negative GL_TEXTURE_MIN_LOD is zero.
 *
 * @param {SetParameters} parameters  a texture's, or a sampler object's (3.3),
 *     which has no levels of its own
 * @param {boolean} mipmapped @param {SamplerAsked} asked  where it goes
 */
function lodRange(parameters, mipmapped, asked){
    asked.lodMinClamp = undefined;
    asked.lodMaxClamp = 0;
    if (!mipmapped)
    {
        return;
    }
    const least = Math.max(0, parameters.get(GL.TEXTURE_MIN_LOD) ?? -1000);
    const levels = parameters.has(GL.TEXTURE_MAX_LEVEL)
        ? (parameters.get(GL.TEXTURE_MAX_LEVEL) ?? 1000)
            - (parameters.get(GL.TEXTURE_BASE_LEVEL) ?? 0)
        : 32;
    asked.lodMinClamp = least > 0 ? least : undefined;
    asked.lodMaxClamp = Math.max(least, Math.min(32,
        parameters.get(GL.TEXTURE_MAX_LOD) ?? 1000, levels));
}

/**
 * What a sampler is asked for by. One, filled again for each look and copied for a new sampler.
 *
 * @typedef {{ magFilter: string, minFilter: string, mipmapFilter: string,
 *     maxAnisotropy: number | undefined, lodMinClamp: number | undefined, lodMaxClamp: number,
 *     addressModeU: string, addressModeV: string, addressModeW: string,
 *     compare: string | undefined }} SamplerAsked
 */
/** @returns {SamplerAsked} */
const samplerAsked = ()=>({ magFilter: '', minFilter: '', mipmapFilter: '',
    maxAnisotropy: undefined, lodMinClamp: undefined, lodMaxClamp: 0, addressModeU: '',
    addressModeV: '', addressModeW: '', compare: undefined });

/** @param {SetParameters} parameters @param {number} query */
const wrapOf = (parameters, query)=>WRAPS[parameters.get(query) ?? GL.REPEAT] ?? 'repeat';
/** @param {SetParameters} parameters @param {number} query */
const clampsToBorder = (parameters, query)=>parameters.get(query) === GL.CLAMP_TO_BORDER;
/** A filter's name and its mip's. @param {SetParameters} parameters @param {number} query
 * @param {number} unset */
const filterOf = (parameters, query, unset)=>FILTERS[parameters.get(query) ?? unset]
    ?? FILTERS[GL.LINEAR];

/**
 * What a texture a probed draw samples actually holds: target, size, format
 * and the count of distinct texels of level 0, per face for a cube. A light
 * whose normalisation cube or falloff image arrived empty multiplies every
 * fragment by zero, and only the texels themselves can say so; a census on
 * the draw's own line says it without another run.
 *
 * @param {import('./objects.js').TextureObject} texture
 */
function describeCensus(texture){
    const cube = texture.target === GL.TEXTURE_CUBE_MAP;
    const faces = cube ? 6 : 1;
    const base = texture.levels.get(levelKey(0));
    const shape = base ? `${base.width}x${base.height}` : '?';
    const format = base ? hex(base.internalFormat) : '-';
    /** @type {string[]} */
    const distinct = [];
    for (let face = 0; face < faces; face++)
    {
        const level = texture.levels.get(levelKey(0, face));
        if (!level)
        {
            distinct.push('missing');
            continue;
        }
        const texels = level.texels;
        if (!texels)
        {
            distinct.push('gpu-only');
            continue;
        }
        const words = new Uint32Array(texels.buffer, texels.byteOffset, texels.byteLength >> 2);
        // A census is a diagnostic, not a second upload path: past a megapixel
        // it samples every fourth texel and says so with a tilde.
        const step = words.length > (1 << 20) ? 4 : 1;
        /** @type {Set<number>} */
        const seen = new Set();
        for (let i = 0; i < words.length; i += step)
        {
            seen.add(words[i]);
        }
        distinct.push(`${seen.size}${step > 1 ? '~' : ''}`);
    }
    return `t${texture.name}${cube ? 'c' : ''}:${shape}:${format}:`
        + `distinct=${distinct.join('/')}`;
}

/**
 * A recording's commands and how many: emptied by its count, so that its list stays for the
 * next frame's (a length set to zero let the list go, and each frame grew it again).
 */
class CommandList {
    constructor(){
        /** @type {any[]} */
        this.items = [];
        this.length = 0;
    }

    /** @param {any} command */
    push(command){
        this.items[this.length++] = command;
    }

    pop(){
        const command = this.items[--this.length];
        this.items[this.length] = null;
        return command;
    }

    occluded(){
        for (let at = 0; at < this.length; at++)
        {
            if (this.items[at].occluded)
            {
                return true;
            }
        }
        return false;
    }

    /** @param {(command: any, at: number) => void} visit */
    forEach(visit){
        for (let at = 0; at < this.length; at++)
        {
            visit(this.items[at], at);
        }
    }

    /** Nothing of the commands is held past the replay. */
    clear(){
        this.items.fill(null, 0, this.length);
        this.length = 0;
    }
}

/** What a program that is no GLSL one samples by samplers. @type {readonly any[]} */
const NO_SAMPLERS = Object.freeze([]);
/** The context of a recording kept for the next. */
const NO_CONTEXT = Object.freeze({});

/**
 * @typedef {Object} DrawRequest
 *     A draw by arrays, as the context holds it.
 * @property {number} mode
 * @property {number} first
 * @property {number} count
 * @property {{ bytes: ByteSource | null, from: number, type: number,
 *              buffer: import('./objects.js').BufferObject | null, offset: number,
 *              length?: number, ring?: import('./kept-ranges.js').RingIndices | null }
 *              | null} indices
 *     the indices `bytes` holds from `from`; `bytes` null: client indices taken through
 *     `keep` at `offset`, `length` bytes;
 *     `ring`, as a command ring's draw names them (`kept-ranges.js` RingIndices)
 * @property {readonly import('./gpu-layout.js').ArrayRequest[]} arrays
 * @property {number} [shape]  the same as long as `arrays` differs only in where the arrays
 *     lie, and no other list's: a layout made of it is kept (`createLayoutPlanner`)
 * @property {(address: number, length: number) => ByteSource} read   client memory
 * @property {import('./kept-ranges.js').Keep | null} [keep]  client ranges the
 *     side that draws keeps (`kept-ranges.js`); null where it reads them each draw
 * @property {(name: number) => import('./objects.js').BufferObject | undefined} bufferObject
 * @property {{ first: number, count: number, epoch: number } | null} [lock]
 *     GL_EXT_compiled_vertex_array's locked range, while the arrays are locked
 * @property {number} [baseVertex]  added to every index (glDrawElementsBaseVertex)
 * @property {number} [instances]  how many instances, one when absent
 * @property {number} [baseInstance]  the first per-instance element (GL 4.2)
 * @property {number} [drawID]  which draw of a multi-draw this is (gl_DrawID, 4.6)
 * @property {{ buffer: import('./objects.js').BufferObject, offset: number, stride: number,
 *     most: number }} [captured]  a draw of what transform feedback captured
 *     (glDrawTransformFeedback, `context-transform-feedback.js` Captured): `count` is the
 *     most it may draw, and the device counts how many it does
 */

/**
 * Four floats of a parameter file into a uniform block, element by element: a view of the
 * four made for each parameter of each draw was much of what a frame allocated. Both as words
 * (`wordsOf`), which keeps a NaN's bits.
 *
 * @param {Int32Array} to @param {number} at @param {Int32Array} from @param {number} start
 */
const copyFour = (to, at, from, start)=>{
    to[at] = from[start];
    to[at + 1] = from[start + 1];
    to[at + 2] = from[start + 2];
    to[at + 3] = from[start + 3];
};

/** A draw's numbers where nothing names them: an immediate-mode draw's. */
const NO_DRAW_NUMBERS = Object.freeze({ baseVertex: 0, baseInstance: 0, drawID: 0 });

/**
 * What a draw of a capture takes of the vertices counted on the device, by
 * mode: `floor((n - a) / b) * c` vertices or indices of n, the order of each
 * mode being the same in its first indices whatever the count
 * (`expandMode`).
 *
 * @type {ReadonlyMap<number, readonly number[]>}
 */
export const CAPTURED_SHAPES = new Map([
    [GL.POINTS, [0, 1, 1]], [GL.LINES, [0, 2, 2]], [GL.TRIANGLES, [0, 3, 3]],
    [GL.LINE_STRIP, [1, 1, 2]], [GL.LINE_LOOP, [1, 1, 2]],
    [GL.TRIANGLE_STRIP, [2, 1, 3]], [GL.TRIANGLE_FAN, [2, 1, 3]], [GL.POLYGON, [2, 1, 3]],
    [GL.QUADS, [0, 4, 6]], [GL.QUAD_STRIP, [2, 2, 6]],
]);

/**
 * The frames whose counts may be out at once: each holds a set of queries and the buffers
 * they are read by. A few more than a program is let run ahead (`latency.js`).
 */
const MOST_UNCOUNTED = 8;

/**
 * An occlusion query as the renderer counts it: the samples its draws passed
 * so far, and what to tell once the recording that ended it is counted.
 *
 * @typedef {{ samples: number, finish: () => void }} OcclusionCount
 * @typedef {OcclusionCount & { available: boolean, done: Promise<void> }} CountedQuery
 */

/**
 * @typedef {Object} ClearRequest
 * @property {{ fbo: any, width: number, height: number } | null} [target]  the framebuffer
 *     object cleared, or the window
 * @property {number} mask
 * @property {readonly number[]} colour    0..1
 * @property {number} depth
 * @property {number} stencil
 * @property {readonly (boolean | number)[]} colourMask  each channel written, true or nonzero
 * @property {readonly number[]} [masks]  per draw buffer, the channels cleared (red 1 to
 *     alpha 8) in place of `colourMask`: glClearBuffer's one buffer, or masks set apart
 * @property {boolean} depthMask
 * @property {number} stencilMask
 * @property {import('./raster.js').Box} scissor
 */

/**
 * Whether a stencil face's own test or write ever consults its reference:
 * `GL_ALWAYS` and `GL_NEVER` decide the test without it, and only `GL_REPLACE`
 * among the ops writes it into the buffer. A face for which this is false can
 * be given WebGPU's one shared reference in place of its own without
 * changing a pixel.
 *
 * @param {{ func: number, fail: number, zfail: number, zpass: number }} face
 * @returns {boolean}
 */
function readsStencilReference(face){
    return (face.func !== GL.ALWAYS && face.func !== GL.NEVER)
        || face.fail === GL.REPLACE || face.zfail === GL.REPLACE || face.zpass === GL.REPLACE;
}

/**
 * One image of a copy between images (glCopyImageSubData): a texture's level
 * or a renderbuffer, and the corner of the box in it -- for a cube map, z is
 * the face; for a 1D array, y is the layer.
 *
 * @typedef {{ texture?: import('./objects.js').TextureObject,
 *     renderbuffer?: import('./objects.js').RenderbufferObject, level: number,
 *     x: number, y: number, z: number }} CopiedImage
 */

/** What a program asked a texture to be, for the ledger. @param {any} image  its base level */
const askedOf = image=>(image.compressed ? askedInBlocks : askedPlain)(image.internalFormat);

/** Texts by a number, each made once. @param {(number: number) => string} make */
const madeOnce = make=>{
    /** @type {ByNumber<string>} */
    const made = new ByNumber();
    return (/** @type {number} */ number)=>{
        const known = made.get(number);
        if (known !== undefined)
        {
            return known;
        }
        const text = make(number);
        made.set(number, text);
        return text;
    };
};
const askedPlain = madeOnce(format=>`gl ${hex(format)}`);
const askedInBlocks = madeOnce(format=>`gl ${hex(format)} in blocks`);
const bufferLabel = madeOnce(name=>`gl-buffer:${name}`);
const textureLabel = madeOnce(name=>`gl-texture:${name}`);

/**
 * @param {GpuServices} services
 */
export function createGpuRenderer(services){
    const { backend, createSampler } = services;
    const BufferUsage = backend.BufferUsage;
    const TextureUsage = backend.TextureUsage;
    const liveDump = services.liveDump ?? null;
    /**
     * Where texels and blocks no draw has needed yet wait (`spill`): the
     * device's texel store, over the run's cache where the root has its names
     * there; without them nothing is spilled, as it would be lost.
     */
    const texelStore = createTexelStore({ cache: services.texelCache ?? null,
        divergence: (detail, severity)=>services.divergence?.(`a texture's ${detail}: it draws`
            + ' blank', severity) });
    /**
     * What of a level can wait in the store (`spill`): its texels, and the
     * blocks of an S3TC level kept compressed (a device without them decodes
     * them at the upload).
     */
    const levelSpill = createLevelSpill({ store: texelStore, kinds: ['texels', 'compressed'],
        holds: services.holds, lose: detail=>lose(detail) });
    const [spilledTexels, spilledBlocks] = levelSpill.kinds;
    const readLevel = levelSpill.readLevel;
    /** The key of the next bytes a frame keeps until its replay: each its own. */
    let keptForFrames = 0;
    /**
     * A command's bytes stay in the texel store until replay. Keep the
     * keys on the recording only when it has such a command.
     * @param {Recording} recording @param {string} key @param {number} length
     */
    const keepTexels = (recording, key, length)=>{
        recording.texels = grown(recording.texels);
        recording.texels.push(key);
        recording.bytes += length;
    };
    /** @param {Recording} recording @param {Uint8Array} bytes */
    const keptForReplay = (recording, bytes)=>{
        const key = `frame:${++keptForFrames}`;
        texelStore.put(key, bytes);
        keepTexels(recording, key, bytes.byteLength);
        return key;
    };
    /** The bytes a recording holds. @param {Recording} recording */
    const heldBy = recording=>recording.commands.length * COMMAND_BYTES
        + recording.uniforms.bytes + recording.bytes;
    /** @param {Recording} recording */
    const releaseKept = recording=>{
        if (recording === pending)
        {
            pending = recording.previous;
        }
        else
        {
            let at = pending;
            while (at && at.previous !== recording)
            {
                at = at.previous;
            }
            if (!at)
            {
                // A failed read can arrive after submission released the frame.
                return;
            }
            at.previous = recording.previous;
        }
        recording.previous = null;
        unflushed--;
        if (recording.held >= 0)
        {
            waiting.recordings--;
            waiting.bytes -= recording.held;
        }
        for (let k = 0; k < recording.texels.length; k++)
        {
            texelStore.drop(recording.texels[k]);
        }
        recording.texels = NO_ITEMS;
        recording.small.replayed();
        recording.uniforms.release();
    };
    /**
     * A command's bytes kept for its replay, read in place inside `read`; a
     * key let go of before the replay is the frame's bytes lost, said, and
     * `read` not called.
     *
     * @param {string} key @param {(bytes: Uint8Array) => void} read
     */
    const readKept = (key, read)=>{
        if (!texelStore.has(key))
        {
            lose('a frame\'s texels were let go of before it was replayed: the level keeps what'
                + ' it held');
            return;
        }
        texelStore.with(key, read);
    };
    // Whether this frame is written down, and which textures' draws it drops:
    // what the run asked at its start, or what a page asked of the running
    // program since -- changed at a frame's end, never in the middle of one.
    const fixedDump = services.dumpDraws === true;
    const dumpEvery = Math.max(0, Math.floor(services.dumpEvery ?? 0));
    /** @type {Set<string>} */
    const fixedSkips = new Set((services.skipTexture ?? '').split(',').filter(Boolean));
    /** @param {number} frame  the frame about to be recorded */
    const liveSwitches = frame=>{
        dumpDraws = fixedDump || (liveDump?.dumpFrames ?? 0) > 0
            || (dumpEvery > 0 && frame % dumpEvery === 0);
        skipTextures = liveDump?.skipTexture
            ? new Set(liveDump.skipTexture.split(',').filter(Boolean)) : fixedSkips;
    };
    let dumpDraws = false;
    let skipTextures = fixedSkips;
    liveSwitches(0);
    const maxDraws = services.maxDraws === undefined ? -1 : services.maxDraws;
    /**
     * Which draws a probe reads around: a texture id, optionally followed by
     * `@N` or `@A-B` naming the draw numbers of the frame to read -- a light's
     * draws that no depth or stencil test can kill are a handful of a frame's
     * hundreds, and only reaching those says whether the tests or the
     * arithmetic contribute nothing. Without a window the last four draws
     * sampling the texture are read.
     */
    const probeSpec = (()=>{
        const text = services.probeTexture ?? '';
        if (text === '')
        {
            return null;
        }
        const [id, window] = text.split('@');
        if (window === undefined)
        {
            return { id, from: null, to: null };
        }
        const [a, b] = window.split('-');
        const from = Number(a);
        return { id, from, to: b === undefined ? from : Number(b) };
    })();
    /** The last presented frame's dump; empty unless the build asked for one. */
    /** @type {string[]} */
    let lastDump = [];
    /** The frames `dumpEvery` wrote down, the last `DUMPS_KEPT`. @type {{ frame: number, lines: string[] }[]} */
    const dumps = [];
    /**
     * Whether a dumped draw's vertices and indices are read back from the GPU and
     * compared with what the program had at the call: only where the run asked for
     * dumps at its start, as the buffers it reads are made readable (`COPY_SRC`) then.
     */
    const checking = fixedDump || dumpEvery > 0;
    const CHECK_USAGE = checking ? BufferUsage.COPY_SRC : 0;
    /** @type {Set<string>} */
    const diverged = new Set();
    /** @param {string} detail */
    const diverge = detail=>{
        if (!diverged.has(detail))
        {
            diverged.add(detail);
            services.divergence?.(detail);
        }
    };

    /**
     * @typedef {Object} DrawableSurfaces
     * @property {any} colour     the back buffer every draw lands in
     * @property {DrawTarget | null} front  the other target on a double-buffered drawable
     * @property {any[]} shown    two opaque copies, alternating across swaps
     * @property {number} current
     * @property {any} depth
     * @property {number} width
     * @property {number} height
     * @property {DrawTarget} target  the back buffer as a target
     * @property {number} users  the contexts that draw into it or read it, each use counted
     * @property {boolean} kept  whether they are the window's own, which outlive its contexts
     */
    /** @type {WeakMap<object, DrawableSurfaces>} context -> its drawable's surfaces */
    const drawables = new WeakMap();
    /**
     * The occlusion query each context counts its draws into (glBeginQuery),
     * and what counting needs of it: its samples, summed over the draws
     * recorded while it was active, and `finish`, told once the recording
     * that ended it has been replayed and counted.
     *
     * @type {WeakMap<object, OcclusionCount>}
     */
    const activeQueries = new WeakMap();
    /**
     * The queries counting each context's primitives (PRIMITIVES_GENERATED,
     * TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN), while they count.
     *
     * @type {WeakMap<object, { generated: OcclusionCount | null,
     *     written: OcclusionCount | null }>}
     */
    const feedbackCounts = new WeakMap();
    /**
     * The query each context's rendering is conditional on
     * (glBeginConditionalRender), and whether the condition is inverted.
     *
     * @type {WeakMap<object, { query: CountedQuery, inverted: boolean }>}
     */
    const conditions = new WeakMap();
    /**
     * What a draw or a clear recorded now is conditional on, which its replay waits to have
     * counted. @param {object} context @param {Recording} recording
     */
    const conditionOf = (context, recording)=>{
        const condition = conditions.get(context) ?? null;
        if (condition && !recording.conditions.includes(condition.query))
        {
            recording.conditions = grown(recording.conditions);
            recording.conditions.push(condition.query);
        }
        return condition;
    };
    /**
     * The buffers of each window a context was made current on, by its
     * drawable's key: the window's, whichever context draws.
     *
     * @type {Map<string, DrawableSurfaces>}
     */
    const windows = new Map();
    /**
     * What each context's default framebuffer is read from: its draw
     * drawable's surfaces, or its read DC's (WGL_ARB_make_current_read).
     *
     * @type {WeakMap<object, DrawableSurfaces>}
     */
    const readers = new WeakMap();

    /**
     * @typedef {Object} Recording
     * @property {object} context  whose it is
     * @property {UniformRecording} uniforms
     * @property {CommandList} commands
     * @property {any[]} draws  the draw commands it fills, its own until it is replayed
     * @property {number} drawn  how many of `draws` it filled
     * @property {CommandList} pipelines  each distinct pipeline the frame uses
     * @property {number} id
     * @property {Recording | null} previous
     * @property {string[]} dump     the frame's lines, when one was asked for
     * @property {Set<string>} dumped  the program texts the dump already holds
     * @property {number} checked  the bytes of its draws read back (`CHECKED_FRAME_BYTES`)
     * @property {LockedReads<any> | null} locked  the locked ranges this frame copied
     *     (`lockedFor`), by epoch, slot base and stride
     * @property {number} drawCount
     * @property {number} clears
     * @property {number} copies
     * @property {number} refused
     * @property {number} skipped
     * @property {number} cutDraws
     * @property {(() => void) | null} replayed  told once its replay has run (`fence`)
     * @property {CountedQuery[]} conditions  the queries its draws are conditional on
     * @property {OcclusionCount[] | null} ending  the occlusion queries it ended, finished
     *     once it has been replayed and counted
     * @property {string[]} texels  the keys of what its uploads and depth writes keep in
     *     the store until it is replayed (`keptForReplay`)
     * @property {import('./frame-texels.js').FrameTexels} small  those of its small uploads
     * @property {number} smalls  how many
     * @property {number} bytes  what is kept for it
     * @property {number} held  the bytes it held when it was sent, -1 until then (`waiting`)
     * @property {number} cut  the number of its cut, had since it was opened
     * @property {number} aside  the backend's count of what was let go of, as it was opened
     */
    /** Those open, the one begun first ahead: a context's at most one. A list, as a map
     * emptied at every frame's end is made anew each time. @type {Recording[]} */
    const recordings = [];
    /** @param {object} context @returns {Recording | null}  what it recorded and is not cut off */
    const openOf = context=>{
        for (let k = 0; k < recordings.length; k++)
        {
            if (recordings[k].context === context)
            {
                return recordings[k];
            }
        }
        return null;
    };
    let nextFrame = 1;
    // A cut frame is still in use until submission. Contexts can cut out of
    // order, so link the recordings themselves until each one is submitted.
    /** @type {Recording | null} */
    let pending = null;
    let unflushed = 0;
    /**
     * The recordings sent and not replayed yet, a pipeline of theirs or of one before them
     * being compiled, and the bytes they hold; and the most of each at once. The frames among
     * them are bounded by the frame latency (`webgpu/internal/latency.js`).
     */
    const waiting = { recordings: 0, bytes: 0, most: 0, mostBytes: 0 };
    /** @param {number} frame */
    const isUnflushed = frame=>{
        for (let at = pending; at; at = at.previous)
        {
            if (at.id === frame)
            {
                return true;
            }
        }
        return false;
    };

    /**
     * The pipelines built, those no draw asked for lately let go of: a key names a program by
     * its version, so what was built for one deleted, or given another text, is never asked for.
     *
     * @type {ObjectCache<string, Promise<any>>}
     */
    const pipelines = backend.createCache('pipeline');
    /**
     * A draw's generated source, by the same key its pipeline is cached under, and as long.
     * The pipeline is built from the source once; without this the source was
     * still built for every draw, which is per-draw work for identical state.
     *
     * @type {ObjectCache<string, { generated: ReturnType<typeof generateDraw>, plan: BindPlan }>}
     */
    const generatedDraws = new ObjectCache('pipeline', { frames: backend.frames });
    /** By descriptor's content, as its JSON string was before. @type {ValueMap<any>} */
    const samplers = new ValueMap();
    const stats = {
        frames: 0, pipelines: 0, draws: 0, clears: 0, fallbacks: 0, uploads: 0, renames: 0,
        refused: 0, skipped: 0, cut: 0, filled: 0,
        // Texels and S3TC blocks let go once on the device, in bytes, and
        // levels carried from a texture's old copy to the one that replaced
        // it (`textureFor`).
        letGo: 0, blocksLetGo: 0, carried: 0, imageCopies: 0,
        // Compressed levels a device without their blocks took decoded: the
        // blocks' bytes and the texels' they were uploaded as.
        decoded: { levels: 0, blockBytes: 0, texelBytes: 0 },
        // S3TC levels a device with ASTC and no BC took as ASTC blocks.
        transcoded: { levels: 0, blockBytes: 0, astcBytes: 0 },
        // Levels asked for compressed and given as texels, which the GPU made blocks of.
        encoded: { levels: 0, texelBytes: 0 },
        // Draws a context assembled vertex by vertex rather than handed over
        // as arrays, and their vertices, by why (`noteAssembled`): each one
        // is processor work on the program's thread and again in a worker.
        assembled: { draws: 0, vertices: 0, byReason: /** @type {Record<string, number>} */ ({}) },
        // A draw's source is generated once per distinct state and reused after
        // that, the same shape the Direct3D 8 path counts: a frame of identical
        // shadow-volume draws is one generation, not one per draw.
        prepared: 0, preparedReused: 0,
        // The fixed and per-program-stage uniform blocks, counted the same
        // way: built fresh, or the previous draw's block handed back because
        // nothing it depends on has moved.
        uniformsBuilt: 0, uniformsReused: 0,
        // A draw's arrays laid out: moved, where they had the shape of the draw before.
        layouts: { kept: 0, made: 0 },
        // A draw's pipeline: the last draw's, or found by its state, some of them made for it.
        pipelinePart: { kept: 0, found: 0, made: 0 },
        programUniformsBuilt: 0, programUniformsReused: 0,
        glslUniformsBuilt: 0, glslUniformsReused: 0,
        // Blits between framebuffers, and mipmap levels made on the device.
        blits: 0, mipmaps: 0,
        // An index list's (min, max) scan and widened copy: built fresh, or
        // reused because the buffer it came from has not been written since.
        // Lists not scanned, their draws taken to read their buffers whole (`readsWhole`).
        rangesWhole: 0,
        indexScansBuilt: 0, indexScansReused: 0, keptUploads: 0, keptReused: 0,
        // Frames in which a draw was named a client range this side did not have (`unkept`).
        rangesLacked: 0,
        // Two draws joined into the one draw call their combined range reads
        // exactly as.
        merged: 0,
    };
    const pipelineWaits = createPipelineWaits();

    /**
     * @typedef {Object} BindPlan
     *     A generated module binds a pair per sampled texture and
     *     the fixed and program uniform blocks its stages read.
     * @property {boolean} [textureOnly]  The final copy has no draw state.
     * @property {string} key
     * @property {{ binding: number, cube: boolean, rectangle?: boolean, unit: number,
     *     sampler?: number,
     *     layout?: { viewDimension: string, sampleType: string, multisampled: boolean },
     *     unfilterable?: boolean }[]} textures
     *     `sampler`: a GLSL program's sampler, whose unit is its uniform's value, and
     *     the texture its type reads (`layout`); `unfilterable`: bound as a float
     *     texture no sampler filters
     * @property {boolean} vertexBlock
     * @property {boolean} fragmentBlock
     * @property {boolean} [glsl]  the textures are visible to the vertex stage too
     * @property {number[]} [blocks]  a GLSL program's uniform blocks the stages read
     * @property {boolean} [geometry]  the draw reads what a geometry shader made (group 2)
     * @property {boolean} [tessellation]  the draw's vertex stage is an evaluation shader
     *     reading what the tessellation passes made (group 2)
     * @property {number[]} [storage]  the storage blocks its fragment stage reaches (4.3)
     * @property {number[]} [written]  those it writes
     * @property {number[]} [counters]  the atomic counter buffers it changes (4.2)
     * @property {import('./glsl-wgsl.js').UsedImage[]} [images]  the images it loads and
     *     stores (4.2)
     */
    /** @type {BindPlan} */
    const NO_TEXTURE_PLAN = { key: '|', textures: [], vertexBlock: false, fragmentBlock: false };
    /** @type {BindPlan} */
    const SINGLE_TEXTURE_PLAN = {
        key: '12|', textures: [{ binding: 1, cube: false, unit: 0 }],
        vertexBlock: false, fragmentBlock: false,
    };
    /** @type {BindPlan} */
    const SHOW_PLAN = { ...SINGLE_TEXTURE_PLAN, key: '12|show', textureOnly: true };

    /**
     * @param {import('./wgsl.js').DrawState} state
     * @param {import('./wgsl.js').ProgramStages | null} programs
     * @param {import('./wgsl.js').GlslStages | null} [glsl]
     * @returns {BindPlan}
     */
    const bindPlanOf = (state, programs, glsl = null)=>{
        if (glsl && state.glsl)
        {
            const program = state.glsl.program;
            const textures = glsl.samplers.map(index=>{
                const layout = textureLayoutOf(samplerTypeOf(program.samplers[index]));
                return { binding: samplerBinding(index), cube: layout.viewDimension === 'cube',
                    unit: -1, sampler: index, layout };
            }).sort((a, b)=>a.binding - b.binding);
            const vertexBlock = glsl.vertex !== null;
            const fragmentBlock = glsl.fragment !== null;
            const blocks = glsl.blocks ?? [];
            const geometry = !!glsl.geometry;
            const tessellation = !!glsl.tessellation;
            const storage = glsl.storage ?? [];
            const counters = glsl.counters ?? [];
            const images = glsl.images ?? [];
            const key = `g${textures.map(t=>`${t.binding}${t.layout.viewDimension}`
                + `${t.layout.sampleType}${t.layout.multisampled ? 'm' : ''}`).join(',')}|`
                + `${vertexBlock ? 'v' : ''}${fragmentBlock ? 'f' : ''}|${blocks.join(',')}`
                + `${geometry ? '|gs' : ''}${tessellation ? '|ts' : ''}`
                + `${storage.length + counters.length + images.length > 0
                    ? `|s${storage.join(',')}c${counters.join(',')}`
                    + `i${images.map(i=>`${i.index}${i.access}`).join(',')}` : ''}`;
            return { key, textures, vertexBlock, fragmentBlock, glsl: true, blocks, geometry,
                tessellation, storage, written: glsl.written ?? [], counters, images };
        }
        /** @type {{ binding: number, cube: boolean, rectangle?: boolean, unit: number }[]} */
        const textures = [];
        if (programs?.fragment)
        {
            // A fragment program samples by unit number, and a unit's enable
            // state does not enter into it.
            for (const texture of programs.fragment.textures)
            {
                textures.push({
                    binding: samplerBinding(texture.unit), cube: texture.target === 'CUBE',
                    rectangle: texture.target === 'RECT', unit: texture.unit,
                });
            }
        }
        else
        {
            state.units.forEach((unit, position)=>textures.push(
                { binding: samplerBinding(position), cube: unit.cube, unit: unit.index }));
        }
        textures.sort((a, b)=>a.binding - b.binding);
        const vertexBlock = programs?.vertex != null;
        const fragmentBlock = programs?.fragment != null;
        // Built the same way drawKey is (see wgsl.js): a plain loop rather
        // than `.map().join()`, since this runs on every draw whether or not
        // the plan it names is already in `layouts`.
        let textureKey = '';
        for (let i = 0; i < textures.length; i++)
        {
            if (i > 0)
            {
                textureKey += ',';
            }
            textureKey += `${textures[i].binding}${textures[i].cube ? 'c' : '2'}`;
        }
        const key = `${textureKey}|${vertexBlock ? 'v' : ''}${fragmentBlock ? 'f' : ''}`;
        return { key, textures, vertexBlock, fragmentBlock };
    };

    /** @type {Map<string, { groups: any[], pipeline: any }>} */
    const layouts = new Map();

    /**
     * A plan whose textures include some no sampler filters (`kinds`, one
     * letter a texture as `TextureRecord.kind`): a layout of its own, and a
     * pipeline of its own.
     *
     * @type {Map<string, BindPlan>}
     */
    const plansByKinds = new Map();
    /** @param {BindPlan} plan @param {string} kinds @returns {BindPlan} */
    const planOfKinds = (plan, kinds)=>{
        const key = `${plan.key}~${kinds}`;
        let made = plansByKinds.get(key);
        if (!made)
        {
            made = { ...plan, key, textures: plan.textures.map((texture, k)=>({ ...texture,
                unfilterable: kinds[k] === 'u' })) };
            plansByKinds.set(key, made);
        }
        return made;
    };
    /** @param {BindPlan} plan */
    const layoutFor = plan=>{
        const existing = layouts.get(plan.key);
        if (existing)
        {
            return existing;
        }
        // The fixed block, the sampled textures and the vertex program block
        // share group 0. The vertex stage reads no dynamic uniform block
        // outside group 0, and a stage that reads only some of a group's
        // dynamic uniform bindings is handed zero for its own; the fixed
        // binding is visible to the vertex stage, so it reads group 0 whole.
        // The fragment program block gets a group of its own, which the
        // fragment stage reads alone.
        /** @type {any[]} */
        const fixedEntries = plan.textureOnly ? [] : [{
            binding: 0,
            visibility: VERTEX_STAGE | FRAGMENT_STAGE,
            buffer: { type: 'uniform', hasDynamicOffset: true },
        }];
        for (const texture of plan.textures)
        {
            const visibility = plan.glsl ? VERTEX_STAGE | FRAGMENT_STAGE : FRAGMENT_STAGE;
            const layout = texture.layout;
            const unfilterable = texture.unfilterable
                || (!!layout?.multisampled && layout.sampleType === 'float');
            const sampleType = layout && layout.sampleType !== 'float' ? layout.sampleType
                : unfilterable ? 'unfilterable-float' : undefined;
            fixedEntries.push({
                binding: texture.binding,
                visibility,
                texture: {
                    ...layout ? { viewDimension: layout.viewDimension }
                        : texture.cube ? { viewDimension: 'cube' } : {},
                    ...sampleType ? { sampleType } : {},
                    ...layout?.multisampled ? { multisampled: true } : {},
                },
            });
            fixedEntries.push({
                binding: texture.binding + 1, visibility,
                sampler: layout?.sampleType === 'depth' ? { type: 'comparison' }
                    : texture.unfilterable ? { type: 'non-filtering' } : {},
            });
        }
        if (plan.vertexBlock)
        {
            fixedEntries.push({
                binding: VERTEX_PROGRAM_BINDING,
                visibility: VERTEX_STAGE,
                buffer: { type: 'uniform', hasDynamicOffset: true },
            });
        }
        // A program's uniform blocks are the buffer objects bound to them,
        // at the offsets bound: a group follows the bindings, not the draws.
        for (const block of plan.blocks ?? [])
        {
            fixedEntries.push({
                binding: GLSL_BLOCK_BINDING + block,
                visibility: VERTEX_STAGE | FRAGMENT_STAGE,
                buffer: { type: 'uniform' },
            });
        }
        // What the fragment stage writes: storage, which WebGPU's vertex
        // stage may not see.
        for (const index of plan.storage ?? [])
        {
            fixedEntries.push({ binding: GLSL_STORAGE_BINDING + index,
                visibility: FRAGMENT_STAGE, buffer: { type: 'storage' } });
        }
        for (const binding of plan.counters ?? [])
        {
            fixedEntries.push({ binding: GLSL_COUNTER_BINDING + binding,
                visibility: FRAGMENT_STAGE, buffer: { type: 'storage' } });
        }
        for (const { index, access, format, viewDimension } of plan.images ?? [])
        {
            fixedEntries.push({ binding: GLSL_IMAGE_BINDING + index, visibility: FRAGMENT_STAGE,
                storageTexture: { access, format, viewDimension } });
        }
        /** @type {any[]} */
        const groups = [backend.createBindGroupLayout(
            { label: `gl:${plan.key}#fixed`, entries: fixedEntries })];
        if (plan.fragmentBlock)
        {
            groups.push(backend.createBindGroupLayout({
                label: `gl:${plan.key}#fragment`,
                entries: [{
                    binding: FRAGMENT_PROGRAM_BINDING,
                    visibility: FRAGMENT_STAGE,
                    buffer: { type: 'uniform', hasDynamicOffset: true },
                }],
            }));
        }
        else if (plan.geometry || plan.tessellation)
        {
            groups.push(backend.createBindGroupLayout({ label: `gl:${plan.key}#none`,
                entries: [] }));
        }
        if (plan.geometry)
        {
            // What a geometry shader made, which the draw's vertex stage reads.
            groups.push(backend.createBindGroupLayout({
                label: `gl:${plan.key}#geometry`,
                entries: [{ binding: 0, visibility: VERTEX_STAGE,
                    buffer: { type: 'read-only-storage' } }],
            }));
        }
        else if (plan.tessellation)
        {
            // What the tessellation passes made, which the evaluation shader reads.
            groups.push(backend.createBindGroupLayout({
                label: `gl:${plan.key}#tessellation`, entries: TESS_DRAW_ENTRIES }));
        }
        const made = {
            groups,
            pipeline: backend.createPipelineLayout(
                { label: `gl:${plan.key}`, bindGroupLayouts: groups }),
        };
        layouts.set(plan.key, made);
        return made;
    };

    /**
     * @param {string} key
     * @param {{ code: string, label: string }} source
     * @param {any} descriptor
     * @param {BindPlan} plan
     * @returns {Promise<any>}
     */
    const pipelineFor = (key, source, descriptor, plan)=>pipelines.get(key)
        ?? buildPipeline(key, source, descriptor, plan);

    /**
     * Apart from the look: what the building holds of its call was made at every look.
     * @type {typeof pipelineFor}
     */
    const buildPipeline = (key, source, descriptor, plan)=>{
        stats.pipelines++;
        const layout = layoutFor(plan);
        const building = (async()=>{
            const module = await backend.createShaderModule(source);
            return {
                layout: layout.groups[0],
                groups: layout.groups,
                gpu: await backend.createRenderPipelineAsync({
                    label: source.label,
                    layout: layout.pipeline,
                    vertex: { module, entryPoint: 'vertexMain', buffers: descriptor.vertexBuffers },
                    fragment: { module, entryPoint: 'fragmentMain',
                        targets: descriptor.targets ?? [descriptor.target] },
                    primitive: descriptor.primitive,
                    depthStencil: descriptor.depthStencil,
                    multisample: descriptor.multisample,
                }),
            };
        })();
        building.then(value=>outcomes.set(building, { status: 'fulfilled', value }),
            reason=>outcomes.set(building, { status: 'rejected', reason }));
        pipelines.set(key, building);
        return building;
    };

    /**
     * Each pipeline's outcome once it is built or refused, as `Promise.allSettled` gives it:
     * read by every frame that draws with it, where settling them all again was its garbage.
     * @type {WeakMap<Promise<any>, PromiseSettledResult<any>>}
     */
    const outcomes = new WeakMap();

    /**
     * The generated source of a draw and its bind plan, by the key its pipeline is cached
     * under: they depend on the state alone, and draws are joined by their plan's identity. A
     * refusal is kept too, so a program that cannot be generated says so once.
     *
     * @param {string} key
     * @param {import('./wgsl.js').DrawState} state
     * @returns {{ generated: ReturnType<typeof generateDraw>, plan: BindPlan }}
     */
    const generatedFor = (key, state)=>{
        const existing = generatedDraws.get(key);
        if (existing !== undefined)
        {
            stats.preparedReused++;
            return existing;
        }
        // Read now and not kept: the parts it keeps (a layout's attributes) are never written.
        const generated = generateDraw(state);
        const made = { generated, plan: generated.programs?.error ? /** @type {any} */ (null)
            : bindPlanOf(state, generated.programs, generated.glsl ?? null) };
        generatedDraws.set(key, made);
        stats.prepared++;
        return made;
    };

    /**
     * @typedef {Object} BufferRecord
     * @property {any} gpu    the dynamic buffer
     * @property {number} size
     * @property {ReturnType<typeof createBufferReads>} reads
     * @property {number} writtenIn  the frame it was last written in, or past every (`readsWhole`)
     * @property {number} wholeIn  the recording a draw was last taken to in
     */
    /** @type {WeakMap<import('./objects.js').BufferObject, BufferRecord>} */
    const buffers = new WeakMap();

    /**
     * @typedef {Object} TextureRecord
     * @property {any} gpu    a backend surface
     * @property {number} users  the current copy and each level that still lives here
     * @property {boolean} [standalone]  a single level outside the sampled chain
     * @property {WeakMap<object, TextureRecord>} [aliases]  texture views of this copy
     * @property {number} width
     * @property {number} height
     * @property {number} levels
     * @property {boolean} cube
     * @property {string} format   the surface's own format: `TEXTURE_FORMAT`,
     *           or a BC format when every level travels as blocks
     * @property {ByNumber<any>} views   a level as a target, by level key, once drawn into
     * @property {number} [usedIn]  the last frame whose commands sample or write it
     * @property {import('./formats.js').SizedFormat} [sized]  GL formats can share a device format
     * @property {number} [depth]  a sized texture's depth or layer count
     * @property {string} [dimension]  the surface's dimension
     * @property {import('./formats.js').GpuStorage} [storage]  a sized texture's storage
     * @property {'f' | 'u' | 'i'} [kind]  how a float shader may sample it: filtered, not
     *           filtered (a 32-bit float without float32-filterable, a depth), or not at
     *           all (an integer); a texture of RGBA bytes is 'f'
     * @property {number} fitsAt  the count of texture edits this copy was last found to be
     *           what its texture needs at
     * @property {any} [sampleView]  the view a sampler reads, where it is not the surface's
     * @property {ByNumber<any>} baseViews  the views a draw samples through from a
     *           GL_TEXTURE_BASE_LEVEL above zero, by that level
     */
    /** The records whose last user left. */
    const textureSpares = new Spares(()=>new TextureCopy());
    /** What a texture's copy of texels or blocks is made by, filled again for each. */
    const TEXTURE_SURFACE = { width: 0, height: 0, format: '', mipLevelCount: 1, layers: 1,
        dimension: /** @type {string | undefined} */ (undefined), label: '',
        asked: /** @type {any} */ (undefined), usage: 0 };
    /**
     * The texture a dump's `t5` names, the last one of that name given a GPU
     * texture: what `app.debug.snapshot` reads.
     *
     * @type {ByNumber<import('./objects.js').TextureObject>}
     */
    const byName = new ByNumber();
    /** @type {string[] | null} the ids a snapshot asked for, read at the next frame's end */
    let snapshotWanted = null;

    /**
     * A ring over one dynamic buffer for bytes that exist for one draw. Writes
     * go in under NOOVERWRITE until the ring wraps, and the wrap is a DISCARD.
     *
     * @param {string} label @param {number} usage @param {number} size
     * @param {number} [align]  what each write's offset is a multiple of
     */
    const ring = (label, usage, size, align = 4)=>{
        // Each draw reads only what it wrote, so a wrap keeps nothing.
        let buffer = backend.createDynamicBuffer({ size, usage, label, keep: false });
        let cursor = 0;
        let fresh = true;
        /** Where `writeNow` and `putNow` answer, filled again by each. */
        const now = { gpu: /** @type {any} */ (null), offset: 0 };
        /**
         * @param {number} length
         * @param {ByteSource | Uint8Array[] | ((bytes: Uint8Array) => void)} input
         * @param {{ gpu: any, offset: number } | null} [into]  filled and answered
         * @param {number} [from]  where in `input` its bytes begin
         * @returns {{ gpu: any, offset: number }}
         */
        const put = (length, input, into = null, from = 0)=>{
            const aligned = Math.ceil(length / align) * align;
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
                cursor === 0 && !fresh ? backend.LockFlags.DISCARD : backend.LockFlags.NOOVERWRITE);
            fresh = false;
            try
            {
                if (typeof input === 'function')
                {
                    input(lock.data);
                }
                else
                {
                    // One source, or the pieces it lies in one after another.
                    for (let k = 0, at = 0; at < length; k++)
                    {
                        const part = Array.isArray(input) ? input[k] : input;
                        const bytes = Math.min(length - at, part.length - from);
                        putBytes(lock.bytes, lock.offset + at, part, from, bytes);
                        at += bytes;
                    }
                }
            }
            catch (e){
                buffer.unlock(lock, 0, 0);
                throw e;
            }
            buffer.unlock(lock);
            const offset = cursor;
            cursor += aligned;
            if (!into)
            {
                return { gpu: buffer.gpu, offset };
            }
            into.gpu = buffer.gpu;
            into.offset = offset;
            return into;
        };
        /** @param {ArrayBufferView | GuestSpan} view */
        const bytesOf = view=>(view instanceof GuestSpan || view instanceof Uint8Array
            ? view : new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
        return {
            put,
            /**
             * @param {ArrayBufferView | GuestSpan} view
             * @param {{ gpu: any, offset: number } | null} [into]  filled and answered
             */
            write(view, into = null){
                const bytes = bytesOf(view);
                return put(bytes.length, bytes, into);
            },
            /**
             * As `write`, answered in the ring's one record: for a draw that takes the
             * place into its command's own (`ownIndices`) before the next write.
             * @param {ArrayBufferView | GuestSpan} view
             */
            writeNow(view){
                const bytes = bytesOf(view);
                return put(bytes.length, bytes, now);
            },
            /**
             * As `put`, answered as `writeNow` is.
             * @param {number} length @param {ByteSource | ((bytes: Uint8Array) => void)} input
             * @param {number} [from]
             */
            putNow: (length, input, from = 0)=>put(length, input, now, from),
        };
    };
    // Storage too: what a pass before a geometry shader reads a draw's
    // arrays and indices out of.
    const scratchVertices = ring('gl-scratch-vertices',
        BufferUsage.VERTEX | BufferUsage.STORAGE | BufferUsage.COPY_DST | CHECK_USAGE, 1 << 20);
    const scratchIndices = ring('gl-scratch-indices',
        BufferUsage.INDEX | BufferUsage.STORAGE | BufferUsage.COPY_DST | CHECK_USAGE, 1 << 18);
    // The uniforms of the passes a geometry shader's draw runs, at the
    // offsets a uniform binding may start at.
    // Storage too: the list and the arguments stream output reads after a
    // vertex pass of its own.
    const scratchUniforms = ring('gl-scratch-uniforms',
        BufferUsage.UNIFORM | BufferUsage.STORAGE | BufferUsage.COPY_DST, 1 << 16, 256);
    const glMemory = createGlMemory({
        backend,
        bufferFor: buffer=>bufferFor(buffer),
        textureFor: (texture, recording)=>textureFor(texture, recording),
        lose: detail=>lose(detail),
    });
    const geometryPasses = createGlGeometry({
        backend,
        uniform: view=>scratchUniforms.writeNow(view),
        lose: detail=>lose(detail),
    });
    const tessellationPasses = createGlTessellation({
        backend,
        uniform: view=>scratchUniforms.writeNow(view),
        lose: detail=>lose(detail),
        vertexPass: geometryPasses.vertexPass,
    });

    /** The sampler the shown copy is read through: one texel to one pixel. */
    let showSampler = /** @type {any} */ (null);
    const showSamplerFor = ()=>{
        if (!showSampler)
        {
            showSampler = createSampler({
                label: 'gl-show', magFilter: 'nearest', minFilter: 'nearest',
            });
        }
        return showSampler;
    };

    /**
     * The sampler a texture's filter and wrap parameters describe, read off
     * the texture itself while its parameters version has not moved since
     * the last draw that asked -- a descriptor object, the samplers' key by
     * content (`ValueMap`), is only built again when `glTexParameter*` actually changed
     * something, not once per unit per draw.
     *
     * @type {WeakMap<object,
     *     { version: number, sampler: any, filtered: boolean, compared?: boolean }>}
     */
    const samplerByTexture = new WeakMap();
    /**
     * @param {{ parameters: SetParameters, parametersVersion: number }} texture  the
     *     texture, or the sampler object (3.3) its unit samples it through
     * @param {boolean} [filtered]  false for a texture no sampler may filter,
     *     which is read nearest, the nearest level too
     */
    const samplerFor = (texture, filtered = true, compared = false)=>{
        const cached = samplerByTexture.get(texture);
        if (cached && cached.version === texture.parametersVersion
            && cached.filtered === filtered && cached.compared === compared)
        {
            return cached.sampler;
        }
        return madeSampler(texture, filtered, compared);
    };

    /**
     * `samplerFor` a texture whose parameters changed: apart, since its closures would make
     * a context at every call of `samplerFor`.
     *
     * @param {{ parameters: SetParameters, parametersVersion: number }} texture
     * @param {boolean} filtered @param {boolean} compared
     */
    const madeSampler = (texture, filtered, compared)=>{
        const parameters = texture.parameters;
        const mag = filterOf(parameters, GL.TEXTURE_MAG_FILTER, GL.LINEAR);
        const min = filterOf(parameters, GL.TEXTURE_MIN_FILTER, GL.NEAREST_MIPMAP_LINEAR);
        if (clampsToBorder(parameters, GL.TEXTURE_WRAP_S)
            || clampsToBorder(parameters, GL.TEXTURE_WRAP_T)
            || clampsToBorder(parameters, GL.TEXTURE_WRAP_R))
        {
            diverge('a texture wrapped GL_CLAMP_TO_BORDER is clamped to its edge: outside it the'
                + ' edge\'s texels are read, not the border colour');
        }
        if (!filtered && (mag.filter !== 'nearest' || min.filter !== 'nearest'
            || (min.mip ?? 'nearest') !== 'nearest'))
        {
            diverge('a texture WebGPU does not filter (a 32-bit float without'
                + ' float32-filterable, a depth) was asked a linear filter and is read nearest');
        }
        // Anisotropy (4.6) is WebGPU's with every filter linear: a linear
        // pair takes the levels linearly too, which is a filter that
        // accounts for anisotropy, as the specification leaves it; a nearest
        // one is sampled as asked, which it allows ("should").
        const anisotropy = Math.min(16,
            Math.floor(parameters.get(GL.TEXTURE_MAX_ANISOTROPY) ?? 1));
        const anisotropic = filtered && anisotropy > 1 && mag.filter === 'linear'
            && min.filter === 'linear';
        askedSampler.magFilter = filtered ? mag.filter : 'nearest';
        askedSampler.minFilter = filtered ? min.filter : 'nearest';
        askedSampler.mipmapFilter = anisotropic ? 'linear'
            : filtered ? min.mip ?? 'nearest' : 'nearest';
        askedSampler.maxAnisotropy = anisotropic ? anisotropy : undefined;
        lodRange(parameters, min.mip !== null, askedSampler);
        askedSampler.addressModeU = wrapOf(parameters, GL.TEXTURE_WRAP_S);
        askedSampler.addressModeV = wrapOf(parameters, GL.TEXTURE_WRAP_T);
        askedSampler.addressModeW = wrapOf(parameters, GL.TEXTURE_WRAP_R);
        askedSampler.compare = !compared ? undefined
            : COMPARE_FUNCTIONS[parameters.get(TEX.TEXTURE_COMPARE_FUNC) ?? GL.LEQUAL]
                ?? 'less-equal';
        const sampler = samplers.get(askedSampler) ?? newSampler();
        const kept = samplerByTexture.get(texture);
        if (kept)
        {
            kept.version = texture.parametersVersion;
            kept.sampler = sampler;
            kept.filtered = filtered;
            kept.compared = compared;
        }
        else
        {
            samplerByTexture.set(texture, { version: texture.parametersVersion, sampler, filtered,
                compared });
        }
        return sampler;
    };
    const askedSampler = samplerAsked();
    /** The sampler `askedSampler` describes, made. */
    const newSampler = ()=>{
        const descriptor = /** @type {SamplerAsked} */ (Object.fromEntries(
            Object.entries(askedSampler).filter(([, value])=>value !== undefined)));
        const sampler = createSampler({ label: `gl-sampler:${samplers.size} ${
            descriptor.minFilter}/${descriptor.magFilter}/${descriptor.mipmapFilter} ${
            descriptor.addressModeU}/${descriptor.addressModeV}/${descriptor.addressModeW}`,
        ...descriptor });
        samplers.set(descriptor, sampler);
        return sampler;
    };

    /**
     * The texture a sampled unit reads with nothing complete bound: the
     * incomplete texture's value, one black opaque texel.
     *
     * @type {Map<boolean, import('./objects.js').TextureObject>}
     */
    const incompleteTextures = new Map();
    /** @param {boolean} cube */
    const incompleteTexture = cube=>{
        let texture = incompleteTextures.get(cube);
        if (!texture)
        {
            texture = createTextureObject(0, cube ? GL.TEXTURE_CUBE_MAP : GL.TEXTURE_2D);
            for (let face = 0; face < (cube ? 6 : 1); face++)
            {
                texture.levels.set(levelKey(0, face), new Level({
                    width: 1, height: 1, internalFormat: GL.RGBA8,
                    baseFormat: GL.RGBA, texels: new Uint8Array([0, 0, 0, 255]),
                }));
            }
            incompleteTextures.set(cube, texture);
        }
        return texture;
    };

    /**
     * The incomplete texture of the shape and kind a GLSL sampler declares:
     * a float one black and opaque, an integer one zero, a depth one 1 (a
     * comparison of it passes where LEQUAL would).
     *
     * @type {Map<string, import('./objects.js').TextureObject>}
     */
    const incompleteShapes = new Map();
    /**
     * @param {{ cube: boolean, layout?: { viewDimension: string, sampleType: string,
     *     multisampled: boolean } }} entry
     * @returns {import('./objects.js').TextureObject}
     */
    const incompleteOf = entry=>{
        const layout = entry.layout;
        if (!layout || (layout.sampleType === 'float' && !layout.multisampled
            && (layout.viewDimension === '2d' || layout.viewDimension === 'cube')))
        {
            return incompleteTexture(entry.cube);
        }
        const key = `${layout.viewDimension}:${layout.sampleType}`;
        let texture = incompleteShapes.get(key);
        if (!texture)
        {
            const target = layout.viewDimension === '3d' ? GL.TEXTURE_3D
                : layout.viewDimension === '2d-array' ? TEX.TEXTURE_2D_ARRAY
                    : layout.viewDimension === 'cube-array' ? TEX.TEXTURE_CUBE_MAP_ARRAY
                        : layout.viewDimension === 'cube' ? GL.TEXTURE_CUBE_MAP : GL.TEXTURE_2D;
            // A cube map array has a cube's six faces at the least.
            const layers = target === TEX.TEXTURE_CUBE_MAP_ARRAY ? 6 : 1;
            const internal = layout.sampleType === 'sint' ? TEX.RGBA8I
                : layout.sampleType === 'uint' ? TEX.RGBA8UI
                    : layout.sampleType === 'depth' ? TEX.DEPTH_COMPONENT32F : GL.RGBA8;
            // RGBA8 by its own entry: `sizedFormatOf` keeps it as a legacy
            // level, which goes up as a 2D texture whatever the target, and a
            // 3D or array sampler given that view fails its bind group and
            // with it the frame's every command.
            const sized = SIZED_FORMATS.get(internal);
            const texel = layout.sampleType === 'depth' ? new Uint8Array(new Float32Array([1])
                .buffer) : layout.sampleType === 'float' ? new Uint8Array([0, 0, 0, 255])
                : new Uint8Array(4);
            const data = new Uint8Array(texel.length * layers);
            for (let layer = 0; layer < layers; layer++)
            {
                data.set(texel, layer * texel.length);
            }
            texture = createTextureObject(0, target);
            for (let face = 0; face < (target === GL.TEXTURE_CUBE_MAP ? 6 : 1); face++)
            {
                texture.levels.set(levelKey(0, face), new Level({
                    width: 1, height: 1, depth: layers, internalFormat: internal,
                    baseFormat: sized?.base ?? GL.RGBA, sized, data,
                }));
            }
            incompleteShapes.set(key, texture);
        }
        return texture;
    };

    /**
     * The format of the blocks the GPU makes of a level's texels: of one asked for in an S3TC
     * format and given whole, or there already. None for one written in part since, nor for any
     * of a texture that had to go back to texels once (`plain`) or makes its own levels.
     *
     * @param {import('./objects.js').TextureObject} texture @param {number} key
     * @param {import('./objects.js').TextureLevel | undefined} image
     * @returns {string | undefined}
     */
    const madeFormatOf = (texture, key, image)=>{
        if (!image?.asked || !services.compressedTextures || texture.plain
            || texture.parameters.get(GL.GENERATE_MIPMAP))
        {
            return undefined;
        }
        const format = BC_FORMATS[/** @type {keyof typeof BC_FORMATS} */ (image.compressedFormat)];
        const rect = texture.dirty.get(key);
        return (rect === null
            ? spilledTexels.names.has(image) || ownBytes(image, 'texels') !== null
            : rect === undefined && texture.copy?.format === format) ? format : undefined;
    };

    /**
     * The block format every level of a texture travels as, when the device
     * can sample it and every level still holds the blocks it arrived in, or was
     * given whole as texels a driver compresses (`madeFormatOf`) -- one level
     * rewritten by `glTexSubImage2D` (decoded, never re-compressed) or drawn
     * into falls the whole texture back to `null`, the uncompressed path.
     *
     * @param {import('./objects.js').TextureObject} texture
     * @param {number} levels
     * @param {boolean} cube
     * @returns {string | null}
     */
    const bcFormatOf = (texture, levels, cube)=>{
        if (!services.compressedTextures && !services.astcTextures)
        {
            return null;
        }
        let format = null;
        for (let level = 0; level < levels; level++)
        {
            for (let face = 0; face < (cube ? 6 : 1); face++)
            {
                const key = levelKey(level, face);
                const image = texture.levels.get(key);
                const given = image?.compressed ? BC_FORMATS[image.compressed.format]
                    : madeFormatOf(texture, key, image);
                const mapped = given && !services.compressedTextures ? ASTC_BLOCKS : given;
                if (!mapped || (format !== null && format !== mapped)
                    || (mapped === ASTC_BLOCKS && image?.fourthColour))
                {
                    return null;
                }
                // WebGPU validates a compressed texture's own (base level's)
                // size against the block size -- unlike a copy's, a mip
                // smaller than a block does not round up here; faces of a
                // cube share the base's size, so this rules the whole texture.
                if (level === 0 && image && (image.width % 4 !== 0 || image.height % 4 !== 0))
                {
                    return null;
                }
                format = mapped;
            }
        }
        return format;
    };

    /** @param {TextureRecord} copy */
    const releaseCopy = copy=>{
        if (--copy.users === 0)
        {
            backend.releaseSurface(copy.gpu);
            copy.gpu = null;
            textureSpares.letGo(/** @type {TextureCopy} */ (copy));
        }
    };
    /**
     * The old copy may still be the only home of levels outside the new chain.
     * Its views belong to the old chain and can go as soon as the carries are recorded.
     *
     * @param {import('./objects.js').TextureObject} texture @param {TextureRecord} [next]
     */
    const replaceCopy = (texture, next)=>{
        const old = texture.copy;
        // A guard: no road was found where a copy goes with no edit of its texture beside it.
        textureCopies.raise();
        if (next)
        {
            next.users++;
            texture.copy = next;
        }
        else
        {
            texture.copy = undefined;
        }
        if (old)
        {
            old.views.clear();
            old.baseViews.clear();
            old.sampleView = undefined;
            old.aliases = undefined;
            releaseCopy(old);
        }
    };
    /** What levels say whose blocks the device alone holds: one a format. @type {Map<number, any>} */
    const deviceBlocks = new Map();
    /** @param {number} format */
    const blocksOnDevice = format=>{
        let blocks = deviceBlocks.get(format);
        if (blocks === undefined)
        {
            deviceBlocks.set(format, blocks = Object.freeze({ format, bytes: null }));
        }
        return blocks;
    };
    /** @param {import('./objects.js').TextureLevel} image */
    const releaseHome = image=>{
        const home = image.home;
        if (home)
        {
            const { copy } = home;
            image.home = undefined;
            image.releaseHome = undefined;
            // Kept to be filled again, and names nothing meanwhile.
            home.copy = null;
            home.texture = null;
            releaseCopy(copy);
        }
    };
    /**
     * @param {import('./objects.js').TextureLevel} image @param {TextureRecord} record
     * @param {number} level @param {number} face
     */
    const settle = (image, record, level, face)=>{
        const previous = image.home;
        if (previous?.copy === record)
        {
            previous.level = level;
            previous.face = face;
            return;
        }
        releaseHome(image);
        record.users++;
        image.releaseHome = releaseHome;
        const home = image.spareHome ?? { copy: record, texture: null, format: '', kind: 'f',
            level, face, asData: false };
        image.spareHome = home;
        home.copy = record;
        home.texture = record.gpu.texture;
        home.format = record.format;
        home.kind = record.kind ?? 'f';
        home.level = level;
        home.face = face;
        home.asData = !!record.storage && record.storage.conversion === null
            && !record.storage.depth;
        image.home = home;
    };
    /**
     * A level's extent on the device: its rows, and its layers (an array's, a volume's
     * slices; a 1D array's rows are its layers).
     *
     * @param {import('./objects.js').TextureObject} texture
     * @param {import('./objects.js').TextureLevel} image
     */
    const extentOf = (texture, image)=>(texture.target === TEX.TEXTURE_1D_ARRAY
        ? { rows: 1, layers: image.height }
        : { rows: image.height, layers: texture.target === GL.TEXTURE_CUBE_MAP ? 1
            : image.depth ?? 1 });
    /**
     * Whether a draw renders into `copy`'s levels: a 2D copy of a float format
     * the device renders, not of blocks.
     *
     * @param {TextureRecord} copy
     */
    const drawsInto = copy=>(copy.kind ?? 'f') === 'f' && copy.dimension !== '3d'
        && !ofBlocksOnly(copy.format)
        && (!copy.storage || copy.storage.renderable);
    /**
     * One level of a device texture as a pass draws into it or samples it.
     *
     * @param {any} texture @param {string} format @param {number} level @param {number} face
     * @param {number} width @param {number} height
     */
    const levelSide = (texture, format, level, face, width, height)=>{
        const label = `${texture.label ?? 'gl-texture'}:${level}:${face}`;
        return { texture, format, width, height, label, view: texture.createView({ label,
            dimension: '2d', baseMipLevel: level, mipLevelCount: 1, baseArrayLayer: face,
            arrayLayerCount: 1 }) };
    };
    /**
     * Carries must be recorded before the old sampling copy gives up its surface.
     * An excluded level keeps its home and its pending writes for a later copy.
     *
     * @param {import('./objects.js').TextureObject} texture @param {TextureRecord} record
     * @param {Recording} recording @returns {boolean} whether uploads must follow a carry
     */
    const installCopy = (texture, record, recording)=>{
        let carried = false;
        // By their keys and not by walking the map, which makes a pair for each level.
        const faces = texture.target === GL.TEXTURE_CUBE_MAP ? 6 : 1;
        for (let k = 0; k < faces * record.levels; k++)
        {
            const level = k % record.levels;
            const key = levelKey(level, (k - level) / record.levels);
            const image = texture.levels.get(key);
            if (!image || !holdsLevel(texture, record, image, level))
            {
                continue;
            }
            const home = image.home;
            if (home)
            {
                const { rows, layers } = extentOf(texture, image);
                if (carryHome(image, record, level, (key - level) / FACE_STRIDE, recording,
                    rows, layers))
                {
                    carried = true;
                    continue;
                }
                lose(`a level the device holds alone in ${home.format} cannot be carried into`
                    + ` its texture's copy of ${record.format}: it is uploaded from what this`
                    + ' side holds of it');
                releaseHome(image);
            }
            texture.dirty.set(key, null);
        }
        replaceCopy(texture, record);
        return carried;
    };
    /**
     * A same-format copy preserves every layer. A blit converts texels but cannot
     * replace a compressed level's home, where its blocks are still exact.
     *
     * @param {import('./objects.js').TextureLevel} image @param {TextureRecord} record
     * @param {number} level @param {number} face @param {Recording} recording
     * @param {number} rows @param {number} layers
     */
    const carryHome = (image, record, level, face, recording, rows, layers)=>{
        const home = /** @type {import('./objects.js').LevelHome} */ (image.home);
        const { width, height } = image;
        if (home.format === record.format)
        {
            const block = blockSide(record.format);
            recording.commands.push({ kind: 'carry', from: home.texture, fromLevel: home.level,
                fromFace: home.face, to: record.gpu.texture, level, face, layers,
                width: wholeBlocks(width, block), height: wholeBlocks(rows, block) });
            stats.carried++;
            settle(image, record, level, face);
            return true;
        }
        if (layers !== 1 || home.kind !== 'f' || !drawsInto(record))
        {
            return false;
        }
        const uniforms = recording.uniforms.reserve(BLIT_UNIFORM_FLOATS);
        uniforms.floats().set([0, 0, width, height, 0, 0, width, height,
            width, height, -1, 0, width, height, -1, 0], 0);
        recording.commands.push({
            kind: 'copy', uniforms,
            pipeline: pipelineSlot(recording, pipelineFor(blitKey(record.format),
                generateBlit(), showDescriptor(record.format), SINGLE_TEXTURE_PLAN)),
            target: levelSide(record.gpu.texture, record.format, level, face, width, height),
            source: levelSide(home.texture, home.format, home.level, home.face, width, height),
            sampler: showSamplerFor(), scissor: { x: 0, y: 0, width, height },
        });
        stats.carried++;
        if (!image.compressed)
        {
            settle(image, record, level, face);
        }
        return true;
    };

    /**
     * A level the device holds alone read back where it lies (its `home`), every layer, once
     * what was recorded has run and its writes are there (`applyWrites`): its bytes,
     * `decode`d, or null where it lies in no copy of `format` (null: any).
     *
     * @param {object} context @param {import('./objects.js').TextureObject} texture
     * @param {number} key @param {string | null} format
     * @param {((bytes: Uint8Array) => Uint8Array | null) | null} [decode]
     * @returns {Promise<Uint8Array | null> | null}
     */
    const readSurface = (context, texture, key, format, decode = null)=>{
        const image = texture.levels.get(key);
        if (texture.view || !image || !image.home)
        {
            return null;
        }
        applyWrites(texture, key, image, recordingOf(context));
        const home = image.home;
        if (!home || (format !== null && home.format !== format))
        {
            return null;
        }
        const { rows, layers } = extentOf(texture, image);
        const surfaces = drawables.get(context);
        const recorded = surfaces && openOf(context)
            ? flush(context, surfaces, null) : Promise.resolve(chain);
        /** @type {Uint8Array | null} */
        let bytes = null;
        return queued(recorded.then(async()=>{
            const frame = backend.beginFrame({ cut: null });
            const reads = Array.from({ length: layers }, (_, layer)=>frame.snapshot({
                texture: home.texture, width: image.width, height: rows, format: home.format,
                mipLevel: home.level, layer: home.face + layer }));
            frame.end();
            const slices = await Promise.all(reads.map(read=>read()));
            let whole = slices[0].data;
            if (layers > 1)
            {
                // An array's or a volume's slices, one after another as its data lies.
                whole = new Uint8Array(whole.length * layers);
                slices.forEach(({ data }, layer)=>whole.set(data, layer * data.length));
            }
            bytes = decode ? decode(whole) : whole;
        }).catch(error=>{
            lose(error instanceof Error ? error.message : String(error));
        })).then(()=>bytes);
    };

    /**
     * The writes into a level the device holds alone not sent yet, sent where it lies: by
     * the copy where its chain holds the level (`textureFor`), else into its home in the
     * home's form, or into a surface of its own where the home cannot take them (texels over
     * blocks: carry, then apply). A sized level held converted keeps them for its copy.
     *
     * @param {import('./objects.js').TextureObject} texture @param {number} key
     * @param {import('./objects.js').TextureLevel} image @param {Recording} recording
     */
    const applyWrites = (texture, key, image, recording)=>{
        if (!texture.dirty.has(key) && !image.blockWrites)
        {
            return;
        }
        if (holdsLevel(texture, texture.copy, image, key % FACE_STRIDE)
            && hasBase(texture))
        {
            textureFor(texture, recording);
        }
        const home = image.home;
        const dirty = texture.dirty.has(key);
        if (!home || (!dirty && !image.blockWrites))
        {
            return;
        }
        const ofBlocks = ofBlocksOnly(home.format);
        if (ofBlocks && !image.compressed)
        {
            const own = ownSurfaceOf(texture, image, key, recording);
            settle(image, own, 0, 0);
            return;
        }
        if (image.blockWrites)
        {
            if (ofBlocks)
            {
                sendBlockWrites(image, home.texture, home.format, home.level, home.face,
                    recording, true);
            }
            else
            {
                for (const write of image.blockWrites)
                {
                    const decoded = decodeS3tc(write.bytes, /** @type {number} */ (
                        image.compressedFormat), write.width, write.height);
                    if (decoded)
                    {
                        uploadRows(recording, true, areaRequest(home.texture, TEXTURE_FORMAT,
                            home.level, write.width, write.height, write.x, write.y,
                            home.face), decoded);
                    }
                    letGoOf(write.bytes);
                }
                image.blockWrites = undefined;
            }
        }
        // A level of blocks stays written: its home has its blocks now, and a copy that
        // draws it across from there takes them again.
        if (!dirty || (image.sized && !home.asData) || image.compressed)
        {
            return;
        }
        const rect = /** @type {import('./objects.js').DirtyRect[] | null} */ (
            texture.dirty.get(key));
        texture.dirty.delete(key);
        if (image.sized)
        {
            const { layers } = extentOf(texture, image);
            uploadSizedAreas(recording, true, home.texture, home.format, home.level, home.face,
                image, image.data ?? blankStorage(image.sized, image.width, image.height,
                    image.depth ?? 1), rect, texture.target === TEX.TEXTURE_1D_ARRAY ? 1 : layers,
                texture.target === TEX.TEXTURE_1D_ARRAY);
            return;
        }
        const into = { gpu: { texture: home.texture } };
        const texelsWait = spilledTexels.names.get(image);
        const blocksWait = spilledBlocks.names.get(image);
        if (texelsWait === undefined && blocksWait === undefined)
        {
            uploadHeld(into, recording, true, image, rect, home.level, home.face);
            return;
        }
        uploadWaiting(into, recording, true, image, rect, home.level, home.face, blocksWait,
            texelsWait);
    };

    /**
     * The rectangles of a level to send: the whole level for `null`; each
     * rectangle written apart where the device's copy is the only whole one
     * (texels let go here, or the level drawn or copied into there), since
     * what lies between them is not this side's; else one around them all,
     * from texels held here whole.
     *
     * @param {import('./objects.js').DirtyRect[] | null} rects
     * @param {import('./objects.js').TextureLevel} image
     * @returns {import('./objects.js').DirtyRect[]}
     */
    const areasOf = (rects, image)=>{
        if (rects === null)
        {
            wholeArea.width = image.width;
            wholeArea.height = image.height;
            return wholeAreas;
        }
        if (image.home)
        {
            return rects;
        }
        oneArea[0] = rects.reduce(unionRect);
        return oneArea;
    };
    /** The whole level as `areasOf` answers it, filled again: its callers keep none. */
    const wholeArea = { x: 0, y: 0, width: 0, height: 0 };
    const wholeAreas = [wholeArea];
    /** The one rectangle around a level's written ones, as `areasOf` answers it. */
    const oneArea = [wholeArea];

    /**
     * A level's rectangle to send, one record filled again (`uploadRows` keeps a copy of what
     * it must keep): a level's upload made a request and an origin a rectangle.
     * @param {any} texture @param {string} format @param {number} level @param {number} width
     * @param {number} height @param {number} x @param {number} y @param {number} z
     * @param {number} [layers]
     */
    const areaRequest = (texture, format, level, width, height, x, y, z, layers = 1)=>{
        rectangle.texture = texture;
        rectangle.format = format;
        rectangle.mipLevel = level;
        rectangle.width = width;
        rectangle.height = height;
        rectangle.origin.x = x;
        rectangle.origin.y = y;
        rectangle.origin.z = z;
        rectangle.depthOrArrayLayers = layers;
        rectangle.encode = undefined;
        rectangle.blocks = undefined;
        return rectangle;
    };
    const rectangle = { texture: /** @type {any} */ (null), format: '', mipLevel: 0, width: 0,
        height: 0, origin: { x: 0, y: 0, z: 0 }, depthOrArrayLayers: 1,
        encode: /** @type {string | undefined} */ (undefined),
        blocks: /** @type {import('../webgpu/internal/astc.js').BlockKind | undefined} */ (
            undefined) };
    /**
     * What the device is handed for a part of `request`, one record filled again: the backend
     * copies what it reads before it returns.
     */
    const sending = { texture: /** @type {any} */ (null), format: '', mipLevel: 0, width: 0,
        height: 0, origin: { x: 0, y: 0, z: 0 }, depthOrArrayLayers: 1,
        data: /** @type {Uint8Array | null} */ (null), offset: 0,
        bytesPerRow: /** @type {number | undefined} */ (undefined),
        encode: /** @type {string | undefined} */ (undefined),
        blocks: rectangle.blocks };
    /**
     * `height` rows of `request` from its row `row`, from `offset` in `data`.
     * @param {any} request @param {number} row @param {number} height @param {Uint8Array} data
     * @param {number} offset @param {number | undefined} bytesPerRow
     * @param {number} [layer]  the one of its layers they are of; all of them together without
     */
    const send = (request, row, height, data, offset, bytesPerRow, layer = -1)=>{
        sending.texture = request.texture;
        sending.format = request.format;
        sending.mipLevel = request.mipLevel;
        sending.width = request.width;
        sending.height = height;
        sending.origin.x = request.origin.x;
        sending.origin.y = request.origin.y + row;
        sending.origin.z = request.origin.z + Math.max(0, layer);
        sending.depthOrArrayLayers = layer < 0 ? request.depthOrArrayLayers ?? 1 : 1;
        sending.data = data;
        sending.offset = offset;
        sending.bytesPerRow = bytesPerRow;
        sending.encode = request.encode;
        sending.blocks = request.blocks;
        backend.uploadTexture(sending);
    };

    /**
     * A command that must keep its place among draws writes the rows into
     * the frame's reservation before the program can change them. Immediate
     * writes hand the rows to the queue from where they lie, a pitch apart, so
     * no upload holds a room of its size; only a level of no texels is made,
     * in pieces of rows from one bounded room (`UPLOAD_PIECE`), and one the
     * run's cache has no room for is a loss.
     *
     * @param {Recording} recording
     * @param {boolean} ordered @param {any} request
     * @param {Uint8Array | null | undefined} data
     * @param {number} [from] @param {number} [pitch] @param {number} [rowBytes]
     * @param {number} [rows] @param {boolean} [opaque]
     */
    const uploadRows = (recording, ordered, request, data, from = 0, pitch = data?.byteLength ?? 0,
        rowBytes = pitch, rows = 1, opaque = false)=>
    {
        if (!ordered && data)
        {
            const stride = rows > 1 ? pitch : rowBytes;
            // A last row the source ends within, short of a whole pitch, goes alone.
            const tail = stride > rowBytes && from + rows * stride > data.byteLength ? 1 : 0;
            const height = tail === 1 ? rows - 1 : request.height;
            if (tail === 1)
            {
                send(request, rows - 1, 1, data, from + (rows - 1) * stride, undefined);
            }
            send(request, 0, height, data, from, stride !== rowBytes ? stride : undefined);
            return;
        }
        if (data && rows * rowBytes <= SMALL_TEXELS && recording.small.take(rows * rowBytes))
        {
            uploadSmall(recording, request, data, from, pitch, rowBytes, rows);
            return;
        }
        uploadWritten(recording, ordered, request, data, from, pitch, rowBytes, rows, opaque);
    };
    /**
     * A command of an upload whose texels the frame's own room has (`FrameTexels`), one of a frame
     * before filled again.
     *
     * @param {Recording} recording @param {any} request @param {Uint8Array} data
     * @param {number} from @param {number} pitch @param {number} rowBytes @param {number} rows
     */
    const uploadSmall = (recording, request, data, from, pitch, rowBytes, rows)=>{
        const { small } = recording;
        const room = /** @type {import('./frame-texels.js').Held} */ (small.room);
        putRows(room.bytes, small.at, rowBytes, data, from, pitch, rowBytes, rows);
        recording.bytes += rows * rowBytes;
        recording.smalls++;
        const command = spareUploads.pop() ?? { kind: 'upload', key: '', room: null, upload: {
            texture: null, format: '', mipLevel: 0, width: 0, height: 0, depthOrArrayLayers: 1,
            origin: { x: 0, y: 0, z: 0 }, encode: undefined, blocks: undefined, staging: true,
            data: null, offset: 0 } };
        command.room = room;
        const { upload } = command;
        upload.texture = request.texture;
        upload.format = request.format;
        upload.mipLevel = request.mipLevel;
        upload.width = request.width;
        upload.height = request.height;
        upload.depthOrArrayLayers = request.depthOrArrayLayers ?? 1;
        upload.origin.x = request.origin.x;
        upload.origin.y = request.origin.y;
        upload.origin.z = request.origin.z;
        upload.encode = request.encode;
        upload.blocks = request.blocks;
        upload.offset = small.at;
        recording.commands.push(command);
    };
    /**
     * A room of the run's cache for a piece of a level on its way up, while `work` has it; with
     * none the level is a loss, and the device keeps what it had.
     * @param {{ width: number, height: number }} level @param {number} length
     * @param {(room: Uint8Array) => void} work
     */
    const inPiece = (level, length, work)=>{
        /** @type {import('../../cache/scratch.js').Held | undefined} */
        let held;
        try
        {
            held = services.holds?.('gl/upload', length);
        }
        catch (e){
            if (/** @type {any} */ (e)?.name !== 'NoRoom')
            {
                throw e;
            }
            lose(`a level of ${level.width}x${level.height} found no room in the run's cache`
                + ` for ${length} bytes of texels to go up: the device keeps what it had`);
            return;
        }
        try
        {
            work(held?.bytes ?? new Uint8Array(length));
        }
        finally
        {
            held?.release();
        }
    };
    /**
     * `uploadRows` where the rows are written first, a piece of at most `UPLOAD_PIECE` at a time:
     * each into the frame's reservation, or, of a level of no texels, one room sent again.
     * Apart, so the closures it writes by are made only here.
     * @param {Recording} recording
     * @param {boolean} ordered @param {any} request
     * @param {Uint8Array | null | undefined} data
     * @param {number} from @param {number} pitch @param {number} rowBytes
     * @param {number} rows @param {boolean} opaque
     */
    const uploadWritten = (recording, ordered, request, data, from, pitch, rowBytes, rows,
        opaque)=>
    {
        const layers = request.depthOrArrayLayers ?? 1;
        // A row of a block format is one of blocks, four texels high; before the GPU makes them,
        // one of texels.
        const tall = request.encode === undefined && /^(bc|astc)/.test(request.format) ? 4 : 1;
        const lines = Math.ceil(request.height / tall);
        if (rows === 1 && lines * layers > 1)
        {
            // Bytes that lie together are given as one row.
            rows = lines * layers;
            rowBytes = pitch = rowBytes / rows;
        }
        const pieceRows = Math.max(1, Math.min(lines, Math.floor(UPLOAD_PIECE / rowBytes)));
        /** @param {Uint8Array} into @param {number} row @param {number} count */
        const write = (into, row, count)=>{
            if (data)
            {
                putRows(into, 0, rowBytes, data, from + row * pitch, pitch, rowBytes, count);
                return;
            }
            // Reused cache space can still hold a previous image.
            into.fill(0);
            if (opaque)
            {
                for (let at = 3; at < into.length; at += 4)
                {
                    into[at] = 255;
                }
            }
        };
        /** Each piece; a level that is one goes with all its layers, `layer` -1.
         * @param {(row: number, count: number, y: number, height: number, layer: number)
         *     => void} give */
        const pieces = give=>{
            if (lines * layers * rowBytes <= UPLOAD_PIECE)
            {
                give(0, lines * layers, 0, request.height, -1);
                return;
            }
            for (let layer = 0; layer < layers; layer++)
            {
                for (let row = 0; row < lines; row += pieceRows)
                {
                    const count = Math.min(pieceRows, lines - row);
                    give(layer * lines + row, count, row * tall,
                        Math.min(count * tall, request.height - row * tall), layer);
                }
            }
        };
        if (ordered)
        {
            pieces((row, count, y, height, layer)=>{
                const key = `frame:${++keptForFrames}`;
                const length = count * rowBytes;
                texelStore.fill(key, length, into=>write(into, row, count));
                keepTexels(recording, key, length);
                const { origin } = request;
                recording.commands.push({ kind: 'upload', upload: { ...request, height,
                    depthOrArrayLayers: layer < 0 ? layers : 1, origin: { x: origin.x,
                        y: origin.y + y, z: origin.z + Math.max(0, layer) }, staging: true },
                key, room: null });
            });
            return;
        }
        inPiece(request, Math.min(lines * layers * rowBytes, Math.max(pieceRows * rowBytes,
            UPLOAD_PIECE)), piece=>{
            write(piece, 0, 0);
            pieces((row, count, y, height, layer)=>
                send(request, y, height, piece, 0, undefined, layer));
        });
    };

    /**
     * What the device can hold, as `formats.js` asks it: the WebGPU features
     * this backend was given.
     *
     * @type {import('./formats.js').DeviceFormats}
     */
    const deviceFormats = {
        compressed: services.compressedTextures === true,
        formatsTier1: backend.hasFeature?.('texture-formats-tier1') === true,
        float32Filterable: backend.hasFeature?.('float32-filterable') === true,
        rg11b10Renderable: backend.hasFeature?.('rg11b10ufloat-renderable') === true,
        depth32Stencil: backend.hasFeature?.('depth32float-stencil8') === true,
    };
    /**
     * Where each sized format lives on this device, and where it lives
     * decoded: a compressed base level WebGPU takes only in whole blocks.
     *
     * @type {[Map<object, import('./formats.js').GpuStorage | null>,
     *     Map<object, import('./formats.js').GpuStorage | null>]}
     */
    const storages = [new Map(), new Map()];
    /**
     * @param {import('./formats.js').SizedFormat} sized
     * @param {boolean} blocks  whether blocks may stay blocks
     * @returns {import('./formats.js').GpuStorage | null}
     */
    const storageFor = (sized, blocks)=>{
        const kept = storages[blocks ? 0 : 1];
        let storage = kept.get(sized);
        if (storage === undefined)
        {
            storage = gpuStorageOf(sized, blocks ? deviceFormats
                : { ...deviceFormats, compressed: false });
            kept.set(sized, storage);
        }
        return storage;
    };

    /**
     * The GPU copy of a texture whose levels are kept as a sized format
     * (`texture-levels.js`): a surface in the WebGPU format `formats.js`
     * chose, of three dimensions for a 3D texture and of layers for a cube
     * map or an array (a 1D array is a 2D array one texel high), its levels
     * uploaded from the format's own bytes, a depth format's drawn in by the
     * backend's depth write (WebGPU copies no bytes into a depth texture).
     *
     * @param {import('./objects.js').TextureObject} texture
     * @param {Recording} recording
     * @param {TextureShape} base @param {number} levels
     * @param {number} asked  the count of texture edits those two were found at
     * @returns {TextureRecord}
     */
    const sizedTextureFor = (texture, recording, base, levels, asked)=>{
        const sized = /** @type {import('./formats.js').SizedFormat} */ (base.sized);
        const target = texture.target;
        const cube = target === GL.TEXTURE_CUBE_MAP;
        const solid = target === GL.TEXTURE_3D;
        const oneArray = target === TEX.TEXTURE_1D_ARRAY;
        // A cube map array's faces are a 2D array's layers, sampled as cubes
        // through a view of them (`sampleView`).
        const cubeArray = target === TEX.TEXTURE_CUBE_MAP_ARRAY;
        const twoArray = target === TEX.TEXTURE_2D_ARRAY
            || target === GL.TEXTURE_2D_MULTISAMPLE_ARRAY || cubeArray;
        const baseDepth = base.depth ?? 1;
        const layers = cube ? 6 : twoArray ? baseDepth : oneArray ? base.height : 1;
        const height = oneArray ? 1 : base.height;
        const volume = solid ? baseDepth : 1;
        const storage = storageFor(sized, base.width % 4 === 0 && base.height % 4 === 0);
        if (!storage)
        {
            diverge(`a texture of ${sized.name} has no format on this device and samples as`
                + ' the incomplete texture');
            return textureFor(incompleteTexture(cube), recording);
        }
        const format = storage.format;
        const dimension = solid ? '3d' : cube ? 'cube' : oneArray || twoArray ? '2d-array'
            : undefined;
        let record = texture.copy;
        let carried = false;
        if (!record || record.sized !== sized || record.format !== format
            || record.width !== base.width || record.height !== base.height
            || record.depth !== baseDepth || record.dimension !== dimension
            || record.levels !== levels)
        {
            const blocks = sized.compressed && storage.conversion === null;
            const gpu = backend.createSurface({
                width: base.width, height, format, mipLevelCount: levels, layers,
                depth: volume, dimension, label: textureLabel(texture.name),
                asked: askedOf(base),
                usage: TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST
                    | TextureUsage.COPY_SRC
                    | (storage.renderable && !blocks && !solid
                        ? TextureUsage.RENDER_ATTACHMENT : 0)
                    // An image unit may bind it (4.2).
                    | (IMAGE_STORAGE.has(format) ? TextureUsage.STORAGE_BINDING : 0),
            });
            record = textureSpares.take().fill(gpu, base.width, base.height, levels, cube, format);
            record.sized = sized;
            record.depth = baseDepth;
            record.dimension = dimension;
            record.storage = storage;
            record.kind = storage.sampleType === 'float' ? 'f'
                : storage.sampleType === 'unfilterable-float'
                    || storage.sampleType === 'depth' ? 'u' : 'i';
            // A depth format with a stencil is bound for sampling through its depth alone.
            record.sampleView = storage.depth || cubeArray
                ? gpu.texture.createView({
                    label: `gl-texture:${texture.name}:${cubeArray ? 'cubes' : 'depth'}`,
                    dimension: cubeArray ? 'cube-array' : dimension ?? '2d',
                    aspect: storage.depth ? 'depth-only' : 'all' })
                : null;
            carried = installCopy(texture, record, recording);
            byName.set(texture.name, texture);
        }
        record.fitsAt = asked;
        const ordered = carried
            || (record.usedIn !== undefined && isUnflushed(record.usedIn));
        const count = uploadsFor(texture);
        for (let i = 0; i < count; i++)
        {
            const key = uploadKeys[i];
            const rect = /** @type {import('./objects.js').DirtyRect[] | null} */ (
                texture.dirty.get(key));
            const level = key % FACE_STRIDE;
            const face = (key - level) / FACE_STRIDE;
            const image = /** @type {import('./objects.js').TextureLevel} */ (
                texture.levels.get(key));
            texture.dirty.delete(key);
            stats.uploads++;
            const imageDepth = image.depth ?? 1;
            const data = image.data ?? blankStorage(sized, image.width, image.height, imageDepth);
            if (storage.depth)
            {
                uploadDepth(recording, record, image, level, cube ? face : 0, data, sized,
                    oneArray);
                continue;
            }
            const bytes = deviceBytes(data, sized, storage, image.width, image.height,
                imageDepth);
            if (!bytes)
            {
                lose(`a ${sized.name} level could not be decoded for the device`);
                continue;
            }
            uploadSizedAreas(recording, ordered, record.gpu.texture, format, level,
                cube ? face : 0, image, bytes, sized.compressed ? null : rect,
                solid || twoArray ? imageDepth : 1, oneArray);
        }
        record.usedIn = recording.id;
        return record;
    };

    /**
     * A sized level's rectangles sent from its device bytes, a box slice by slice (a 1D
     * array's rows are its layers): the rest of the level stays what the device drew.
     *
     * @param {Recording} recording @param {boolean} ordered @param {any} into
     * @param {string} format @param {number} level @param {number} layer  the first layer
     * @param {import('./objects.js').TextureLevel} image @param {Uint8Array} bytes
     * @param {import('./objects.js').DirtyRect[] | null} rect  null for the whole level
     * @param {number} slices @param {boolean} oneArray
     */
    const uploadSizedAreas = (recording, ordered, into, format, level, layer, image, bytes,
        rect, slices, oneArray)=>
    {
        const areas = areasOf(rect, image);
        for (let k = 0; k < areas.length; k++)
        {
            const area = areas[k];
            const z = area.z ?? 0;
            const depth = area.depth ?? slices;
            if (area.x === 0 && area.y === 0 && area.width === image.width
                && area.height === image.height && z === 0 && depth === slices)
            {
                uploadRows(recording, ordered, areaRequest(into, format, level, image.width,
                    oneArray ? 1 : image.height, 0, 0, layer, oneArray ? image.height : slices),
                bytes);
                continue;
            }
            const texel = bytes.byteLength / (image.width * image.height * slices);
            const rows = oneArray ? 1 : area.height;
            for (let slice = oneArray ? area.y : z;
                slice < (oneArray ? area.y + area.height : z + depth); slice++)
            {
                const row = oneArray ? slice * image.width
                    : (slice * image.height + area.y) * image.width;
                uploadRows(recording, ordered, areaRequest(into, format, level, area.width, rows,
                    area.x, oneArray ? 0 : area.y, layer + (oneArray || slices > 1 ? slice : 0)),
                bytes, (row + area.x) * texel, image.width * texel, area.width * texel, rows);
            }
        }
    };

    /**
     * A depth level drawn into the device's copy, a slice (an array's layer,
     * a cube's face) at a time.
     *
     * @param {Recording} recording @param {TextureRecord} record
     * @param {import('./objects.js').TextureLevel} image
     * @param {number} level @param {number} face
     * @param {Uint8Array} data @param {import('./formats.js').SizedFormat} sized
     * @param {boolean} oneArray
     */
    const uploadDepth = (recording, record, image, level, face, data, sized, oneArray)=>{
        if (!backend.depthPipelines)
        {
            lose(`a ${sized.name} level was not written: this backend draws no depths in`);
            return;
        }
        const width = image.width;
        const height = oneArray ? 1 : image.height;
        const slices = oneArray ? image.height : image.depth ?? 1;
        const pipeline = pipelineSlot(recording, backend.depthPipelines(record.format));
        for (let slice = 0; slice < slices; slice++)
        {
            const target = depthWriteBuffer(width, width * height, true);
            depthSlice(data, sized, slice, target);
            recording.commands.push({
                kind: 'depth', pipeline,
                surface: { texture: record.gpu.texture, width, height, mipLevel: level,
                    layer: face + slice },
                key: keptForReplay(recording, new Uint8Array(target.words.buffer)),
            });
        }
    };

    /**
     * The dimension a texture view's target samples as (4.3 table 8.21).
     *
     * @param {number} target @returns {string}
     */
    const viewDimensionOf = target=>(target === GL.TEXTURE_CUBE_MAP ? 'cube'
        : target === TEX.TEXTURE_CUBE_MAP_ARRAY ? 'cube-array'
            : target === TEX.TEXTURE_2D_ARRAY || target === TEX.TEXTURE_1D_ARRAY
                || target === GL.TEXTURE_2D_MULTISAMPLE_ARRAY ? '2d-array'
                : target === GL.TEXTURE_3D ? '3d' : '2d');

    /**
     * A texture view's copy (4.3 section 8.18): its root's surface, brought
     * up to date as the root's own, read through a view of the levels and
     * layers the view covers, in the view's dimension. WebGPU views a
     * surface only in its own format, so a view in another of its class
     * reads the root's texels as the root's format, which is said.
     *
     * @param {import('./objects.js').TextureObject} texture
     * @param {Recording} recording
     * @returns {TextureRecord}
     */
    const viewRecordFor = (texture, recording)=>{
        const range = /** @type {NonNullable<typeof texture.view>} */ (texture.view);
        const root = textureFor(range.root, recording);
        const aliases = root.aliases ??= new WeakMap();
        const kept = aliases.get(texture);
        if (kept)
        {
            return kept;
        }
        const dimension = viewDimensionOf(texture.target);
        const levels = Math.min(range.numLevels, root.levels - range.minLevel);
        if (levels <= 0)
        {
            lose('a texture view names levels its original\'s copy on the device does not'
                + ' hold, and samples as incomplete');
            return textureFor(incompleteTexture(dimension === 'cube'), recording);
        }
        const sized = sizedFormatOf(range.internal);
        const asked = sized ? storageFor(sized, true)?.format ?? null : TEXTURE_FORMAT;
        if (asked !== root.format)
        {
            lose(`a texture view in ${asked ?? 'a format this device has none of'} reads its`
                + ` original as ${root.format}: WebGPU reinterprets no surface's format`);
        }
        const layers = dimension === 'cube' ? 6 : dimension === 'cube-array'
            || dimension === '2d-array' ? range.numLayers : 1;
        const view = root.gpu.texture.createView({
            label: `gl-texture:${texture.name}:view`, dimension,
            baseMipLevel: range.minLevel, mipLevelCount: levels,
            baseArrayLayer: range.minLayer, arrayLayerCount: layers,
            aspect: root.storage?.depth ? 'depth-only' : 'all',
        });
        /** @type {TextureRecord} */
        const record = { ...root, levels, cube: dimension === 'cube',
            width: Math.max(1, root.width >> range.minLevel),
            height: Math.max(1, root.height >> range.minLevel), views: new ByNumber(),
            baseViews: new ByNumber(),
            sampleView: view };
        aliases.set(texture, record);
        return record;
    };

    /**
     * The view a draw samples a texture through: from GL_TEXTURE_BASE_LEVEL
     * down (3.8.8), so magnification reads the base level and a lod counts
     * from it, as WebGPU's counts from a view's first level.
     *
     * @param {import('./objects.js').TextureObject} texture @param {TextureRecord} copy
     * @returns {any}
     */
    const sampledView = (texture, copy)=>{
        const first = texture.view ? 0
            : Math.min(knownOf(texture).baseLevel, copy.levels - 1);
        if (first <= 0)
        {
            return copy.sampleView ?? copy.gpu.view;
        }
        let view = copy.baseViews.get(first);
        if (!view)
        {
            const cubeArray = texture.target === TEX.TEXTURE_CUBE_MAP_ARRAY;
            view = copy.gpu.texture.createView({
                label: `gl-texture:${texture.name}:base${first}`,
                dimension: cubeArray ? 'cube-array' : copy.dimension ?? (copy.cube ? 'cube' : '2d'),
                baseMipLevel: first, mipLevelCount: copy.levels - first,
                aspect: copy.storage?.depth ? 'depth-only' : 'all',
            });
            copy.baseViews.set(first, view);
        }
        return view;
    };

    // At equal levels the lowest face wins, found without an iterator or entry pairs, and the
    // search retains no image.
    const choice = { base: 0, rank: Infinity, key: -1 };
    /** @param {unknown} _image @param {number} key */
    const considerLevel = (_image, key)=>{
        const level = key % FACE_STRIDE;
        const rank = level < choice.base ? level + FACE_STRIDE : level;
        if (rank < choice.rank)
        {
            choice.rank = rank;
            choice.key = key;
        }
    };
    /** @param {import('./objects.js').TextureObject} texture @param {number} base */
    const fallbackKey = (texture, base)=>{
        choice.base = base;
        choice.rank = Infinity;
        choice.key = -1;
        texture.levels.forEach(considerLevel);
        return choice.key;
    };

    /** @param {import('./objects.js').TextureObject} texture @param {number} level */
    const levelAt = (texture, level)=>{
        const own = texture.levels.get(levelKey(level));
        if (own || texture.target !== GL.TEXTURE_CUBE_MAP)
        {
            return own;
        }
        const key = fallbackKey(texture, level);
        return key % FACE_STRIDE === level ? texture.levels.get(key) : undefined;
    };

    /** @param {import('./objects.js').TextureObject} texture */
    const hasBase = texture=>{
        const base = texture.parameters.get(GL.TEXTURE_BASE_LEVEL) ?? 0;
        return base < FACE_STRIDE && !!levelAt(texture, base);
    };

    /**
     * An explicit image binding can need a copy even without a sampling base.
     * Prefer the first defined level from the base down, then any lower number.
     *
     * @param {import('./objects.js').TextureObject} texture
     */
    const firstLevelOf = texture=>{
        const base = texture.parameters.get(GL.TEXTURE_BASE_LEVEL) ?? 0;
        if (base < FACE_STRIDE && texture.levels.has(levelKey(base)))
        {
            return base;
        }
        const key = fallbackKey(texture, base);
        return key < 0 ? base : key % FACE_STRIDE;
    };

    /**
     * @typedef {Pick<import('./objects.js').TextureLevel,
     *     'width' | 'height' | 'depth' | 'sized'>} TextureShape
     */
    /** @type {TextureShape} A copy takes only the fields, so the next bind can reuse this. */
    const extrapolated = { width: 0, height: 0 };
    /**
     * A texture loaded from a nonzero base needs a level zero of the right shape,
     * even when the program supplied none or one of a different shape.
     *
     * @param {import('./objects.js').TextureObject} texture @param {number} first
     * @returns {TextureShape}
     */
    const surfaceTopOf = (texture, first)=>{
        const zero = levelAt(texture, 0);
        const base = first > 0 ? levelAt(texture, first) : undefined;
        const rows = texture.target === TEX.TEXTURE_1D_ARRAY;
        const solid = texture.target === GL.TEXTURE_3D;
        if (!base || (zero && zero.sized === base.sized
            && Math.max(1, zero.width >> first) === base.width
            && (rows ? zero.height : Math.max(1, zero.height >> first)) === base.height
            && (solid ? Math.max(1, (zero.depth ?? 1) >> first) : zero.depth ?? 1)
                === (base.depth ?? 1)))
        {
            return /** @type {import('./objects.js').TextureLevel} */ (zero);
        }
        extrapolated.width = base.width << first;
        extrapolated.height = rows ? base.height : base.height << first;
        extrapolated.depth = solid ? (base.depth ?? 1) << first : base.depth;
        extrapolated.sized = base.sized;
        return extrapolated;
    };

    /**
     * The texture the last levels were given to (`levelsGiven`), not yet on the device.
     *
     * @type {{ context: any, texture: import('./objects.js').TextureObject | null,
     *     alive: (texture: import('./objects.js').TextureObject) => boolean }}
     */
    const lastGiven = { context: null, texture: null, alive: nobodys };
    /** What was given last held no longer, nor the context it was given in. */
    const forgetGiven = ()=>{
        lastGiven.context = null;
        lastGiven.texture = null;
        lastGiven.alive = nobodys;
    };
    /** The texture levels were last given to taken to the device, as a draw would. */
    const uploadGiven = ()=>{
        const { context, texture, alive } = lastGiven;
        forgetGiven();
        // One with no base level is incomplete: nothing goes up until it has one.
        if (texture && !texture.view && texture.dirty.size > 0 && alive(texture)
            && hasBase(texture) && recordingInto(context))
        {
            textureFor(texture, recordingOf(context));
        }
    };

    /** Keep the slots across uploads - truncating the array can free its backing store. */
    const uploadKeys = /** @type {number[]} */ ([]);
    let uploadCount = 0;
    /**
     * A level outside the chain can stay dirty for many draws. A shared callback
     * walks the writes in order without an iterator per bind.
     * @this {import('./objects.js').TextureObject}
     * @param {unknown} _rect @param {number} key
     */
    function selectUpload(_rect, key){
        const image = this.levels.get(key);
        if (!image)
        {
            this.dirty.delete(key);
            return;
        }
        const level = key % FACE_STRIDE;
        if (key < (this.target === GL.TEXTURE_CUBE_MAP ? 6 : 1) * FACE_STRIDE
            && holdsLevel(this, this.copy, image, level))
        {
            uploadKeys[uploadCount++] = key;
        }
    }

    /** @param {import('./objects.js').TextureObject} texture */
    const uploadsFor = texture=>{
        uploadCount = 0;
        if (texture.dirty.size)
        {
            texture.dirty.forEach(selectUpload, texture);
        }
        return uploadCount;
    };

    /**
     * @param {import('./objects.js').TextureObject} texture @param {TextureRecord} record
     * @param {Recording} recording @param {boolean} ordered
     * @param {string | null} bcFormat @returns {number}  the levels sent
     */
    const uploadDirty = (texture, record, recording, ordered, bcFormat)=>{
        const sent = uploadsFor(texture);
        for (let i = 0; i < sent; i++)
        {
            const key = uploadKeys[i];
            const rect = /** @type {import('./objects.js').DirtyRect[] | null} */ (
                texture.dirty.get(key));
            const level = key % FACE_STRIDE;
            const face = (key - level) / FACE_STRIDE;
            const image = /** @type {import('./objects.js').TextureLevel} */ (
                texture.levels.get(key));
            texture.dirty.delete(key);
            stats.uploads++;
            // Blocks written into a level drawn into this copy from its home of blocks go
            // there, and the level is drawn again: the home stays the exact one.
            const home = image.home;
            if (!bcFormat && image.compressed && home && home.texture !== record.gpu.texture)
            {
                sendBlockWrites(image, home.texture, home.format, home.level, home.face,
                    recording, true);
                carryHome(image, record, level, face, recording, image.height, 1);
                continue;
            }
            // A level's blocks or texels waiting in the store go up from where
            // they wait, and wait on: taken back, they would be copied out
            // only to be let go of below or held here again.
            const blocksWait = spilledBlocks.names.get(image);
            if (bcFormat && !image.compressed)
            {
                uploadEncoded(record, recording, ordered, image, level, face, bcFormat);
                continue;
            }
            if (bcFormat)
            {
                uploadBlockLevel(record, recording, ordered, image, level, face, bcFormat,
                    blocksWait);
                continue;
            }
            const blockBytes = blocksWait === undefined
                ? image.compressed?.bytes?.byteLength ?? 0 : texelStore.lengthOf(blocksWait);
            if (blockBytes > 0 && rect === null)
            {
                stats.decoded.levels++;
                stats.decoded.blockBytes += blockBytes;
                stats.decoded.texelBytes += image.width * image.height * 4;
            }
            const texelsWait = spilledTexels.names.get(image);
            if (blocksWait === undefined && texelsWait === undefined)
            {
                uploadHeld(record, recording, ordered, image, rect, level, face);
                continue;
            }
            uploadWaiting(record, recording, ordered, image, rect, level, face, blocksWait,
                texelsWait);
        }
        return sent;
    };
    /**
     * A level's rectangles of texels sent. Apart from `uploadDirty`, as the rest of a level's
     * ways are, so that a loop over the levels written captures nothing a level: a closure in
     * it made a context for each.
     * @param {Uint8Array | null | undefined} texels @param {any} record
     * @param {Recording} recording @param {boolean} ordered
     * @param {import('./objects.js').TextureLevel} image
     * @param {import('./objects.js').DirtyRect[] | null} rect
     * @param {number} level @param {number} face
     */
    const uploadAreas = (texels, record, recording, ordered, image, rect, level, face)=>{
        const areas = areasOf(rect, image);
        for (let k = 0; k < areas.length; k++)
        {
            const area = areas[k];
            uploadRows(recording, ordered, areaRequest(record.gpu.texture, TEXTURE_FORMAT,
                level, area.width, area.height, area.x, area.y, face),
            texels, (area.y * image.width + area.x) * 4,
            image.width * 4, area.width * 4, area.height,
            !HAS_ALPHA.has(image.baseFormat));
        }
    };
    /**
     * One of its rectangles (`uploadDecoded`), a band of whole rows of blocks at a time, which is
     * an image of its own. What is written into a level of blocks begins at a block.
     * @param {Uint8Array} blocks @param {any} record @param {Recording} recording
     * @param {boolean} ordered @param {import('./objects.js').TextureLevel} image
     * @param {import('./objects.js').DirtyRect} area @param {number} level @param {number} face
     */
    const sendDecoded = (blocks, record, recording, ordered, image, area, level, face)=>{
        const format = /** @type {number} */ (image.compressedFormat);
        const { width } = image;
        const pitch = width * 4;
        const blockRow = compressedBytes(format, width, 4);
        const bandRows = Math.max(1, Math.floor(UPLOAD_PIECE / (pitch * 4))) * 4;
        const { x, y, width: across, height } = area;
        inPiece(image, Math.min(bandRows, height) * pitch, room=>{
            for (let row = 0; row < height; row += bandRows)
            {
                const rows = Math.min(bandRows, height - row);
                const texels = decodeS3tc(blocks.subarray((y + row) / 4 * blockRow,
                    Math.ceil((y + row + rows) / 4) * blockRow), format, width, rows, room);
                uploadRows(recording, ordered, areaRequest(record.gpu.texture, TEXTURE_FORMAT,
                    level, across, rows, x, y + row, face), texels, x * 4, pitch, across * 4,
                rows);
            }
        });
    };
    /**
     * The rectangles of an S3TC level sent as what its blocks decode to, for a device that takes
     * none.
     * @param {Uint8Array | null | undefined} blocks @param {any} record
     * @param {Recording} recording @param {boolean} ordered
     * @param {import('./objects.js').TextureLevel} image
     * @param {import('./objects.js').DirtyRect[] | null} rect
     * @param {number} level @param {number} face
     */
    const uploadDecoded = (blocks, record, recording, ordered, image, rect, level, face)=>{
        const format = /** @type {number} */ (image.compressedFormat);
        if (!blocks || blocks.byteLength < compressedBytes(format, image.width, image.height))
        {
            uploadAreas(null, record, recording, ordered, image, rect, level, face);
            return;
        }
        const areas = areasOf(rect, image);
        for (let k = 0; k < areas.length; k++)
        {
            sendDecoded(blocks, record, recording, ordered, image, areas[k], level, face);
        }
    };
    /**
     * A level that waits nowhere, sent from the texels held here or from its blocks.
     * @param {any} record @param {Recording} recording @param {boolean} ordered
     * @param {import('./objects.js').TextureLevel} image
     * @param {import('./objects.js').DirtyRect[] | null} rect
     * @param {number} level @param {number} face
     */
    const uploadHeld = (record, recording, ordered, image, rect, level, face)=>{
        if (!image.sized && image.compressed?.bytes)
        {
            uploadDecoded(image.compressed.bytes, record, recording, ordered, image, rect, level,
                face);
            return;
        }
        uploadAreas(image.texels, record, recording, ordered, image, rect, level, face);
    };
    /**
     * A level's texels sent from the store they wait in, or decoded from the blocks waiting
     * there: while its blocks wait, a level's texels are what they decode to, and a write
     * into it holds texels and lets the blocks go.
     * @param {any} record @param {Recording} recording @param {boolean} ordered
     * @param {import('./objects.js').TextureLevel} image
     * @param {import('./objects.js').DirtyRect[] | null} rect
     * @param {number} level @param {number} face
     * @param {string | undefined} blocksWait @param {string | undefined} texelsWait
     */
    const uploadWaiting = (record, recording, ordered, image, rect, level, face, blocksWait,
        texelsWait)=>
    {
        if (blocksWait !== undefined)
        {
            readLevel(blocksWait, ()=>null, blocks=>uploadDecoded(blocks, record, recording,
                ordered, image, rect, level, face));
            return;
        }
        readLevel(texelsWait, ()=>image.texels, texels=>uploadAreas(texels, record, recording,
            ordered, image, rect, level, face));
    };
    /**
     * The rectangles of blocks written into a level the device holds alone, sent into the
     * copy at `level` and `face`: each is the device's once sent (or copied for the frame).
     *
     * @param {import('./objects.js').TextureLevel} image @param {any} into
     * @param {string} format @param {number} level @param {number} face
     * @param {Recording} recording @param {boolean} ordered
     */
    const sendBlockWrites = (image, into, format, level, face, recording, ordered)=>{
        const writes = image.blockWrites;
        image.blockWrites = undefined;
        for (const write of writes ?? [])
        {
            uploadRows(recording, ordered, areaRequest(into, format, level, write.width,
                write.height, write.x, write.y, face), write.bytes);
            letGoOf(write.bytes);
        }
    };
    /**
     * A level's texels sent for the GPU to make blocks of, in pieces of whole rows of blocks.
     *
     * @param {any} record @param {Recording} recording @param {boolean} ordered
     * @param {import('./objects.js').TextureLevel} image @param {number} level
     * @param {number} face @param {string} bcFormat
     */
    const uploadEncoded = (record, recording, ordered, image, level, face, bcFormat)=>{
        stats.encoded.levels++;
        stats.encoded.texelBytes += image.width * image.height * 4;
        const waits = spilledTexels.names.get(image);
        if (waits === undefined)
        {
            encodeTexels(image.texels, record, recording, ordered, image, level, face, bcFormat);
            return;
        }
        encodeWaiting(waits, record, recording, ordered, image, level, face, bcFormat);
    };
    /**
     * `encodeTexels` of texels read where they wait in the store. Apart, as its closure would
     * make a scope for every level sent.
     *
     * @param {string} waits @param {any} record @param {Recording} recording
     * @param {boolean} ordered @param {import('./objects.js').TextureLevel} image
     * @param {number} level @param {number} face @param {string} bcFormat
     */
    const encodeWaiting = (waits, record, recording, ordered, image, level, face, bcFormat)=>
        readLevel(waits, ()=>null, (/** @type {Uint8Array} */ texels)=>
            encodeTexels(texels, record, recording, ordered, image, level, face, bcFormat));
    /**
     * @param {Uint8Array | null} texels @param {any} record @param {Recording} recording
     * @param {boolean} ordered @param {import('./objects.js').TextureLevel} image
     * @param {number} level @param {number} face @param {string} bcFormat
     */
    const encodeTexels = (texels, record, recording, ordered, image, level, face, bcFormat)=>{
        const { width, height } = image;
        const pitch = width * 4;
        const bandRows = Math.max(1, Math.floor(UPLOAD_PIECE / (pitch * 4))) * 4;
        for (let y = 0; y < height; y += bandRows)
        {
            const rows = Math.min(bandRows, height - y);
            const request = areaRequest(record.gpu.texture, bcFormat, level, width, rows, 0, y,
                face);
            request.encode = BLOCKS_AS[/** @type {keyof typeof BLOCKS_AS} */ (bcFormat)];
            uploadRows(recording, ordered, request, texels, y * pitch, pitch, pitch, rows);
        }
    };
    /**
     * A compressed level sent as its blocks: what was written since alone where the device
     * holds the level's blocks, else the level whole, transcoded where the device takes ASTC.
     *
     * @param {any} record @param {Recording} recording @param {boolean} ordered
     * @param {import('./objects.js').TextureLevel} image @param {number} level
     * @param {number} face @param {string} bcFormat @param {string | undefined} blocksWait
     */
    const uploadBlockLevel = (record, recording, ordered, image, level, face, bcFormat,
        blocksWait)=>
    {
        if (image.compressed?.bytes === null)
        {
            sendBlockWrites(image, record.gpu.texture, bcFormat, level, face, recording, ordered);
            return;
        }
        if (blocksWait === undefined)
        {
            sendBlocks(/** @type {Uint8Array} */ (image.compressed?.bytes), record, recording,
                ordered, image, level, face, bcFormat);
            return;
        }
        sendWaitingBlocks(blocksWait, record, recording, ordered, image, level, face, bcFormat);
    };
    /**
     * `sendBlocks` of blocks read where they wait in the store. Apart, as its closure would make
     * a scope for every level sent.
     *
     * @param {string} blocksWait @param {any} record @param {Recording} recording
     * @param {boolean} ordered @param {import('./objects.js').TextureLevel} image
     * @param {number} level @param {number} face @param {string} bcFormat
     */
    const sendWaitingBlocks = (blocksWait, record, recording, ordered, image, level, face,
        bcFormat)=>readLevel(blocksWait, ()=>null, (/** @type {Uint8Array} */ blocks)=>
        sendBlocks(blocks, record, recording, ordered, image, level, face, bcFormat));
    /**
     * @param {Uint8Array} blocks @param {any} record @param {Recording} recording
     * @param {boolean} ordered @param {import('./objects.js').TextureLevel} image
     * @param {number} level @param {number} face @param {string} bcFormat
     */
    const sendBlocks = (blocks, record, recording, ordered, image, level, face, bcFormat)=>{
        const request = areaRequest(record.gpu.texture, bcFormat, level, image.width,
            image.height, 0, 0, face);
        if (bcFormat === ASTC_BLOCKS)
        {
            request.blocks = S3TC_KINDS[/** @type {any} */ (image.compressed).format];
            stats.transcoded.levels++;
            stats.transcoded.blockBytes += blocks.byteLength;
            stats.transcoded.astcBytes += blocks.byteLength / BLOCK_BYTES[request.blocks] * 16;
        }
        uploadRows(recording, ordered, request, blocks);
    };

    /**
     * A sized level can lose precision if a legacy copy becomes its home.
     * Array layers stay constant while a volume's depth halves.
     * @param {number} target @param {TextureShape} base
     * @param {import('./objects.js').TextureLevel} image @param {number} at
     */
    const fitsLevel = (target, base, image, at)=>{
        if (image.width !== Math.max(1, base.width >> at))
        {
            return false;
        }
        const height = Math.max(1, base.height >> at);
        if (!base.sized)
        {
            return !image.sized && image.height === height;
        }
        const depth = base.depth ?? 1;
        return image.sized === base.sized
            && image.height === (target === TEX.TEXTURE_1D_ARRAY ? base.height : height)
            && (image.depth ?? 1) === (target === GL.TEXTURE_3D ? Math.max(1, depth >> at) : depth);
    };

    /**
     * Whether an image of level `at` fits, a cube's any face of it: one that does goes up, and
     * another of another size waits for a copy it fits.
     *
     * @param {import('./objects.js').TextureObject} texture @param {TextureShape} base
     * @param {number} at
     */
    const someFits = (texture, base, at)=>{
        for (let face = 0; face < (texture.target === GL.TEXTURE_CUBE_MAP ? 6 : 1); face++)
        {
            const image = texture.levels.get(levelKey(at, face));
            if (image && fitsLevel(texture.target, base, image, at))
            {
                return true;
            }
        }
        return false;
    };

    /**
     * The copy's dimensions suffice - capturing the base and count in a closure
     * would give every bind a context and keep a replaced base alive.
     * @param {import('./objects.js').TextureObject} texture
     * @param {TextureRecord | null | undefined} copy
     * @param {import('./objects.js').TextureLevel} image @param {number} at
     */
    const holdsLevel = (texture, copy, image, at)=>!!copy && at < copy.levels
        && fitsLevel(texture.target, copy, image, at);

    /**
     * What this side holds of the levels just sent, `uploadKeys`, let go of. A level outside the
     * chain still needs its bytes: only sent levels can let go.
     *
     * @param {import('./objects.js').TextureObject} texture @param {TextureRecord} record
     * @param {number} uploaded @param {number} levels @param {boolean} blocksGo
     */
    const letGoSent = (texture, record, uploaded, levels, blocksGo)=>{
        for (let i = 0; i < uploaded; i++)
        {
            const key = uploadKeys[i];
            const image = /** @type {import('./objects.js').TextureLevel} */ (
                texture.levels.get(key));
            const level = key % FACE_STRIDE;
            const waits = spilledTexels.names.get(image);
            const texels = waits === undefined
                ? ownBytes(image, 'texels')?.byteLength ?? 0
                : texelStore.lengthOf(waits);
            const blocksWait = spilledBlocks.names.get(image);
            const blocks = blocksWait === undefined
                ? ownBytes(image, 'compressed')?.bytes?.byteLength ?? 0
                : texelStore.lengthOf(blocksWait);
            if (level >= levels || !texels && !blocks)
            {
                continue;
            }
            if (texels)
            {
                stats.letGo += texels;
                levelSpill.replace(image, 'texels', null);
                if (blocksGo && image.compressedFormat !== undefined)
                {
                    // The device made blocks of them, and has them alone.
                    levelSpill.replace(image, 'compressed',
                        blocksOnDevice(image.compressedFormat));
                }
            }
            if (blocks)
            {
                stats.blocksLetGo += blocks;
                // As BC the device holds the very blocks: the level stays
                // compressed, its bytes there alone.
                levelSpill.replace(image, 'compressed',
                    blocksGo && image.compressedFormat !== undefined
                        ? blocksOnDevice(image.compressedFormat) : null);
            }
            settle(image, record, level, (key - level) / FACE_STRIDE);
        }
    };
    /**
     * A copy of `levels` levels for a texture of texels or blocks, empty.
     *
     * @param {import('./objects.js').TextureObject} texture @param {TextureShape} base
     * @param {number} levels @param {boolean} cube @param {string} format
     * @param {boolean} blocks @returns {TextureRecord}
     */
    const newCopy = (texture, base, levels, cube, format, blocks)=>{
        TEXTURE_SURFACE.width = base.width;
        TEXTURE_SURFACE.height = base.height;
        TEXTURE_SURFACE.format = format;
        TEXTURE_SURFACE.mipLevelCount = levels;
        TEXTURE_SURFACE.layers = cube ? 6 : 1;
        TEXTURE_SURFACE.dimension = cube ? 'cube' : undefined;
        TEXTURE_SURFACE.label = textureLabel(texture.name);
        TEXTURE_SURFACE.asked = askedOf(base);
        // A target too: a program copies its framebuffer into a level, and that copy is a
        // draw into it - except a BC surface, which WebGPU refuses a render attachment usage
        // on, and which this level shape never needs one for: a copy target is never
        // compressed.
        TEXTURE_SURFACE.usage = TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST
            | TextureUsage.COPY_SRC
            | (blocks ? 0 : TextureUsage.RENDER_ATTACHMENT)
            | (IMAGE_STORAGE.has(format) ? TextureUsage.STORAGE_BINDING : 0);
        return textureSpares.take().fill(backend.createSurface(TEXTURE_SURFACE), base.width,
            base.height, levels, cube, format);
    };

    /**
     * The GPU copy of a texture, uploaded or brought up to date for a command
     * of `recording`.
     *
     * @param {import('./objects.js').TextureObject} texture
     * @param {Recording} recording
     * @returns {TextureRecord}
     */
    const textureFor = (texture, recording)=>{
        if (texture.view)
        {
            return viewRecordFor(texture, recording);
        }
        const held = texture.copy;
        if (held && held.fitsAt === textureEdits && texture.dirty.size === 0)
        {
            held.usedIn = recording.id;
            return held;
        }
        const asked = textureEdits;
        const target = texture.target;
        const first = firstLevelOf(texture);
        const base = surfaceTopOf(texture, first);
        // The device refuses a chain past 1x1. Below the base only levels that fit go up.
        const chain = 32 - Math.clz32(Math.max(1, base.width,
            base.sized && target === TEX.TEXTURE_1D_ARRAY ? 1 : base.height,
            base.sized && target === GL.TEXTURE_3D ? base.depth ?? 1 : 1));
        let levels = Math.min(first, chain);
        while (levels < chain)
        {
            if (!someFits(texture, base, levels))
            {
                break;
            }
            levels++;
        }
        if (base.sized)
        {
            return sizedTextureFor(texture, recording, base, levels, asked);
        }
        const cube = target === GL.TEXTURE_CUBE_MAP;
        const bcFormat = bcFormatOf(texture, levels, cube);
        // BC blocks go once uploaded: the device keeps them exactly, and the
        // rare reader reads them back (`readBlocks`). ASTC's made of them
        // do not give the program's blocks back, so those stay.
        const blocksGo = bcFormat !== null && bcFormat !== ASTC_BLOCKS
            && services.keepBlocks !== true;
        // Whether the levels' texels and blocks are let go of once uploaded (below).
        const letsGo = (!bcFormat || blocksGo) && !fixedDump && probeSpec === null;
        const format = bcFormat ?? TEXTURE_FORMAT;
        let record = texture.copy;
        let carried = false;
        // Once back to texels it stays so: a copy made anew each way would cost more than it saves.
        texture.plain ||= !bcFormat && record !== undefined && record.format.startsWith('bc');
        if (!record || record.storage || record.format !== format || record.cube !== cube
            || record.width !== base.width || record.height !== base.height
            || record.levels !== levels)
        {
            record = newCopy(texture, base, levels, cube, format, !!bcFormat);
            carried = installCopy(texture, record, recording);
        }
        record.fitsAt = asked;
        // The queue runs a direct write before every frame not yet flushed,
        // so one whose commands already use the texture would see texels
        // written after them; the upload then takes its place among the
        // commands of the frame being recorded.
        const ordered = carried
            || (record.usedIn !== undefined && isUnflushed(record.usedIn));
        const uploaded = texture.dirty.size > 0
            ? uploadDirty(texture, record, recording, ordered, bcFormat) : 0;
        record.usedIn = recording.id;
        letsGo && uploaded && letGoSent(texture, record, uploaded, levels, blocksGo);
        return record;
    };

    /**
     * A buffer object's new GPU copy, its whole store to go up: apart, since the store's
     * closure would make a context at every call of `bufferFor`.
     *
     * @param {import('./objects.js').BufferObject} buffer @param {number} capacity
     * @returns {BufferRecord}
     */
    const newBufferRecord = (buffer, capacity)=>{
        const record = buffers.get(buffer) ?? firstBufferRecord(buffer);
        BUFFER_BACKING.label = bufferLabel(buffer.name);
        BUFFER_BACKING.size = capacity;
        BUFFER_BACKING.store = buffer;
        record.gpu = backend.createDynamicBuffer(BUFFER_BACKING);
        BUFFER_BACKING.store = NO_STORE;
        record.size = buffer.size;
        record.reads.clear();
        record.writtenIn = stats.frames;
        record.wholeIn = 0;
        // A fresh backing has the whole store to receive.
        if (buffer.size > 0)
        {
            widenWritten(buffer, 0, buffer.size, true);
        }
        else
        {
            buffer.written = null;
        }
        return record;
    };
    /** What a buffer object's copy is made by, filled again for each. */
    const BUFFER_BACKING = {
        size: 0,
        // Storage too: what a pass before a geometry shader reads an array out of.
        // Indirect and a copy source too: what a dispatch reads its grid from, and what a read
        // of data the device wrote copies back.
        usage: BufferUsage.VERTEX | BufferUsage.INDEX | BufferUsage.UNIFORM
            | BufferUsage.STORAGE | BufferUsage.INDIRECT | BufferUsage.COPY_SRC
            | BufferUsage.COPY_DST,
        label: '',
        // The one copy: a lock's bytes go from it to the queue, with no shadow beside it.
        store: NO_STORE,
    };
    /**
     * The record of a buffer object met first. It stays the object's when the program deletes it
     * and another buffer fills the object.
     *
     * @param {import('./objects.js').BufferObject} buffer @returns {BufferRecord}
     */
    const firstBufferRecord = buffer=>{
        /** @type {BufferRecord} */
        const record = { gpu: null, size: 0, reads: createBufferReads(isUnflushed), writtenIn: 0,
            wholeIn: 0 };
        buffers.set(buffer, record);
        return record;
    };
    /** The record of a buffer object that has a copy on the device.
     * @param {import('./objects.js').BufferObject} buffer @returns {BufferRecord | undefined} */
    const backedRecord = buffer=>{
        const record = buffers.get(buffer);
        return record?.gpu ? record : undefined;
    };

    /**
     * The GPU copy of a buffer object, with what the program wrote since the
     * last draw brought across under the flag its hazards allow.
     *
     * @param {import('./objects.js').BufferObject} buffer
     * @returns {BufferRecord}
     */
    const bufferFor = buffer=>{
        let record = backedRecord(buffer);
        /** @type {number} */
        let capacity = Math.max(4, alignUp(buffer.size));
        if (record && record.size !== buffer.size)
        {
            if (buffer.size <= record.gpu.size)
            {
                // Given another size that still fits: the same backing takes
                // the new contents, which the store marked written.
                record.size = buffer.size;
            }
            else
            {
                // Outgrown: the old backing goes, and the new one has room to
                // grow again -- a program that keeps respecifying a buffer at
                // other sizes made a backing for every size, each kept.
                backend.releaseDynamicBuffer?.(record.gpu);
                capacity = Math.max(4, 2 ** Math.ceil(Math.log2(alignUp(buffer.size))));
                record = undefined;
            }
        }
        if (!record)
        {
            record = newBufferRecord(buffer, capacity);
        }
        const written = buffer.written;
        if (!written)
        {
            return record;
        }
        buffer.written = null;
        const collides = record.reads.overlaps(written.start, written.end);
        // Such a buffer is asked exactly from here on: a rename it may not have needed is one.
        record.writtenIn = collides && isUnflushed(record.wholeIn) ? Infinity
            : Math.max(record.writtenIn, stats.frames);
        if (collides)
        {
            stats.renames++;
            record.reads.clear();
        }
        record.gpu.unlock(record.gpu.lock(written.start, written.end - written.start,
            collides ? backend.LockFlags.RENAME : backend.LockFlags.NOOVERWRITE));
        return record;
    };

    /**
     * A pipeline's place in the frame's list, the replay awaiting each
     * distinct pipeline once rather than once per draw that uses it.
     *
     * @param {Recording} recording @param {Promise<any>} pipeline
     */
    const pipelineSlot = (recording, pipeline)=>{
        let place = pipelinePlaces.get(pipeline);
        if (place === undefined)
        {
            place = { recording: 0, slot: 0 };
            pipelinePlaces.set(pipeline, place);
        }
        if (place.recording !== recording.id)
        {
            place.recording = recording.id;
            place.slot = recording.pipelines.length;
            recording.pipelines.push(pipeline);
        }
        return place.slot;
    };
    /**
     * Each pipeline's place in the recording that used it last: a map of a recording's own
     * was made and grown again each frame. Two recordings taking turns on one list it again.
     *
     * @type {WeakMap<Promise<any>, { recording: number, slot: number }>}
     */
    const pipelinePlaces = new WeakMap();

    /**
     * A draw command more for the recording, of the one shape every draw has (`record`).
     *
     * @param {Recording} recording
     */
    const newDraw = recording=>{
        const command = { kind: 'draw', pipeline: 0, uniforms: null,
            vertexUniforms: null, fragmentUniforms: null, blocks: null, memory: null,
            slots: NO_SLOTS, indices: null, count: 0, first: 0, baseVertex: 0, instances: 1,
            geometry: null, tessellation: null, counted: null, set: /** @type {any} */ (null),
            probeTextures: null, viewport: null,
            scissor: null, stencilReference: 0, target: null, readsDepth: false,
            blendConstant: null, probe: -1, probeDraw: 0, occluded: null, conditioned: null,
            ownIndices: { gpu: null, offset: 0, format: '', count: 0 },
            ownBlocks: /** @type {UniformBlockBinding[]} */ ([]),
            ownUniforms: /** @type {UniformSlot | null} */ (null),
            ownVertexUniforms: /** @type {UniformSlot | null} */ (null),
            ownFragmentUniforms: /** @type {UniformSlot | null} */ (null),
            ownViewport: { x: 0, y: 0, width: 0, height: 0, minDepth: 0, maxDepth: 1 },
            ownScissor: { x: 0, y: 0, width: 0, height: 0 } };
        recording.draws.push(command);
        return command;
    };
    /**
     * A draw's views and samplers are its own until submission, and no longer.
     * @param {any} command
     */
    const releaseBindings = command=>{
        command.set = null;
        command.probeTextures = null;
    };
    /** A merged or skipped draw has no command to replay. @param {Recording} recording */
    const dropDraw = recording=>{
        recording.drawn--;
        releaseBindings(recording.draws[recording.drawn]);
    };
    /** Recordings replayed, their lists and draw commands with them, for the next to fill.
     * @type {Recording[]} */
    const spareRecordings = [];
    /** Copies of replayed recordings, for the next copies to fill. @type {any[]} */
    const spareCopies = [];
    /** And of its small uploads, for the next (`uploadSmall`). @type {any[]} */
    const spareUploads = [];
    /** The pipeline that copies into each format, by what it does with sRGB's curve.
     * @type {Record<'' | 'encoded' | 'decoded', Map<string, any>>} */
    const copyPipelines = { '': new Map(), encoded: new Map(), decoded: new Map() };
    /**
     * The recording most recently presented. A probe is two read-backs a
     * replay waits for, and a replay that has fallen behind the recording
     * must not queue more waiting per frame than the guest -- so probes run
     * only while the frame being replayed is still the newest one, which is
     * also the frame whose dump the report reads.
     */
    /** @type {Recording | null} */
    let newest = null;
    /**
     * A replayed recording, for a later one: nothing reads it after its replay, and one made
     * meanwhile fills its own. One whose replay failed is not kept, as `failed` may come late.
     *
     * @param {Recording} recording
     */
    const freeRecording = recording=>{
        for (let k = 0; k < recording.commands.length
            && (recording.copies > 0 || recording.smalls > 0); k++)
        {
            const command = recording.commands.items[k];
            if (command.kind === 'upload' && command.room !== null)
            {
                command.room = command.upload.texture = null;
                spareUploads.push(command);
            }
            else if (command.own)
            {
                // The textures it named are not held for the next copy.
                command.target = command.source = null;
                spareCopies.push(command);
            }
        }
        recording.commands.clear();
        recording.pipelines.clear();
        for (let k = 0; k < recording.drawn; k++)
        {
            releaseBindings(recording.draws[k]);
        }
        // A context gone is not held for the next, nor is the next taken for the one presented.
        recording.context = NO_CONTEXT;
        recording.replayed = null;
        if (newest === recording)
        {
            newest = null;
        }
        spareRecordings.push(recording);
    };

    /** @param {object} context */
    const recordingOf = context=>{
        let recording = openOf(context);
        if (!recording)
        {
            recording = spareRecordings.pop() ?? /** @type {Recording} */ (
                /** @type {unknown} */ ({ commands: new CommandList(), draws: [],
                    pipelines: new CommandList(), small: new FrameTexels(services.holds) }));
            recording.context = context;
            recording.drawn = 0;
            recording.id = nextFrame++;
            recording.previous = pending;
            recording.dump = NO_ITEMS;
            // The locked ranges this frame copied, by epoch, slot base and stride.
            recording.locked = null;
            recording.dumped = dumpDraws ? new Set() : NOTHING_DUMPED;
            recording.checked = 0;
            recording.drawCount = 0;
            recording.clears = 0;
            recording.copies = 0;
            recording.refused = 0;
            recording.skipped = 0;
            recording.cutDraws = 0;
            /** Told once its replay has run. */
            recording.replayed = null;
            /** What draws on a condition here were conditional on. */
            recording.conditions = NO_ITEMS;
            recording.ending = null;
            recording.texels = NO_ITEMS;
            recording.smalls = 0;
            recording.uniforms = backend.recordUniforms();
            recording.bytes = 0;
            recording.held = -1;
            recording.cut = backend.openRecording();
            recording.aside = backend.frames.aside;
            pending = recording;
            unflushed++;
            recordings.push(recording);
        }
        return recording;
    };

    /** @param {Recording} recording @param {string} line */
    const dumpLine = (recording, line)=>{
        recording.dump = grown(recording.dump);
        recording.dump.push(line);
    };

    /**
     * The programs a draw runs, as the dump names them, with the text of each
     * one the frame has not already printed: a line says which program drew
     * what, and the text is what identifies it against the program's own.
     *
     * @param {Recording} recording
     * @param {import('./pipeline.js').Scene['programs']} programs
     * @returns {string}
     */
    const dumpPrograms = (recording, programs)=>{
        /** @type {string[]} */
        const names = [];
        for (const [kind, program] of /** @type {[string, any][]} */ ([
            ['vp', programs.vertex], ['fp', programs.fragment]]))
        {
            if (!program)
            {
                continue;
            }
            names.push(`${kind}=p${program.name}.${program.version}`);
            const key = `${kind}${program.name}.${program.version}`;
            if (!recording.dumped.has(key))
            {
                if (recording.dumped === NOTHING_DUMPED)
                {
                    // Opened before a dump was asked for.
                    recording.dumped = new Set();
                }
                recording.dumped.add(key);
                dumpLine(recording, `== ${key} ${program.ir.kind} program ==\n${program.text}`);
            }
        }
        return names.length > 0 ? ` ${names.join(' ')}` : '';
    };

    /**
     * What every unit has bound, whether or not it is enabled: the textures a
     * fragment program would sample, which is what a refused draw has to be
     * recognised by.
     *
     * @param {import('./pipeline.js').Scene} scene
     */
    // A bound texture GL leaves out of the draw -- incomplete, so the unit is
    // off -- marked `!`: what a surface meant to be textured is drawn without.
    const dumpBound = scene=>scene.boundTextures.length === 0 ? '' : ` bound=[${
        scene.boundTextures.map((bound, unit)=>
            `${unit}:${bound?.twoD
                ? `t${bound.twoD.name}${isTextureComplete(bound.twoD) ? '' : '!'}` : '-'}`
            + `${bound?.cube ? `c t${bound.cube.name}` : ''}`).join(' ')}]`;

    /**
     * The scene's viewport and scissor as target rectangles: GL measures both
     * from the bottom-left corner and the target from the top-left.
     *
     * @param {import('./pipeline.js').Scene} scene
     * @param {{ width: number, height: number, flipped?: boolean }} target
     */
    const rectangles = (scene, target)=>{
        // The last answer while the scene's boxes stand, whose number is another for a target of
        // another size too; the draws of a frame share it and never change it.
        const from = rectanglesFrom;
        if (services.keepDraws !== false && scene.boxes !== undefined
            && from.scene === scene && from.boxes === scene.boxes)
        {
            return RECTANGLES;
        }
        from.scene = scene;
        from.boxes = scene.boxes;
        return rectanglesOf(scene, target);
    };
    /** What `rectangles` last answered for. */
    const rectanglesFrom = { scene: /** @type {any} */ (null), boxes: /** @type {any} */ (0) };

    /**
     * @param {import('./pipeline.js').Scene} scene
     * @param {{ width: number, height: number, flipped?: boolean }} target
     */
    const rectanglesOf = (scene, target)=>{
        const v = scene.viewport;
        const viewport = RECTANGLES.viewport;
        clampInto(viewport, v[0], target.flipped ? v[1] : target.height - v[1] - v[3], v[2],
            v[3], target);
        const box = scene.scissor;
        clampInto(RECTANGLES.scissor, box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0, target);
        const near = scene.depthRange[0];
        const far = scene.depthRange[1];
        viewport.minDepth = Math.min(near, far);
        viewport.maxDepth = Math.max(near, far);
        return RECTANGLES;
    };

    /**
     * `rectanglesOf`'s answer, written again by each: a draw copies its rectangles into its
     * command's own (`ownRectangles`).
     */
    const RECTANGLES = {
        viewport: { x: 0, y: 0, width: 0, height: 0, minDepth: 0, maxDepth: 1 },
        scissor: { x: 0, y: 0, width: 0, height: 0 },
    };

    /**
     * A draw's rectangles in its command's own records, kept with it until its replay.
     *
     * @param {any} command @param {typeof RECTANGLES} rects
     */
    const ownRectangles = (command, rects)=>{
        const viewport = command.ownViewport;
        viewport.x = rects.viewport.x;
        viewport.y = rects.viewport.y;
        viewport.width = rects.viewport.width;
        viewport.height = rects.viewport.height;
        viewport.minDepth = rects.viewport.minDepth;
        viewport.maxDepth = rects.viewport.maxDepth;
        command.viewport = viewport;
        const scissor = command.ownScissor;
        scissor.x = rects.scissor.x;
        scissor.y = rects.scissor.y;
        scissor.width = rects.scissor.width;
        scissor.height = rects.scissor.height;
        command.scissor = scissor;
    };

    /**
     * A clear's viewport, the whole target, in its command's own record.
     *
     * @param {{ x: number, y: number, width: number, height: number, minDepth: number,
     *     maxDepth: number }} into
     * @param {{ width: number, height: number }} target
     */
    const fullView = (into, target)=>{
        into.x = 0;
        into.y = 0;
        into.width = target.width;
        into.height = target.height;
        into.minDepth = 0;
        into.maxDepth = 1;
        return into;
    };

    /**
     * `clampRect` into a command's own record.
     *
     * @param {{ x: number, y: number, width: number, height: number }} into
     * @param {number} x @param {number} y @param {number} width @param {number} height
     * @param {{ width: number, height: number }} target
     */
    const clampInto = (into, x, y, width, height, target)=>{
        const x0 = Math.max(0, Math.min(target.width, x));
        const y0 = Math.max(0, Math.min(target.height, y));
        into.x = x0;
        into.y = y0;
        into.width = Math.max(x0, Math.min(target.width, x + width)) - x0;
        into.height = Math.max(y0, Math.min(target.height, y + height)) - y0;
        return into;
    };

    /**
     * @param {{ x: number, y: number, width: number, height: number }} rect
     * @param {{ width: number, height: number }} target
     */
    const clampRect = (rect, target)=>{
        const x0 = Math.max(0, Math.min(target.width, rect.x));
        const y0 = Math.max(0, Math.min(target.height, rect.y));
        const x1 = Math.max(x0, Math.min(target.width, rect.x + rect.width));
        const y1 = Math.max(y0, Math.min(target.height, rect.y + rect.height));
        return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    };

    /**
     * @param {import('./pipeline.js').Scene} scene
     * @param {import('./gpu-layout.js').DrawLayout} layout
     * @param {'point-list' | 'line-list' | 'triangle-list'} topology
     * @param {DrawTarget} target
     * @returns {import('./wgsl.js').DrawState}  what it names may be the context's own, filled
     *     again by a later draw: read now, never kept
     */
    const drawStateOf = (scene, layout, topology, target)=>{
        const { operations, fog, programs: { vertex, fragment, glsl } } = scene;
        const mask = operations.colourMask;
        const cullMode = scene.cull ? scene.cull.mode : undefined;
        const colourMask = (mask[0] ? 1 : 0) | (mask[1] ? 2 : 0) | (mask[2] ? 4 : 0)
            | (mask[3] ? 8 : 0);
        const tested = operations.depthTest !== undefined;
        const instanced = layout.slots.some(slot=>slot.divisor > 0);
        return {
            attributes: layout.attributes,
            strides: layout.slots.map(slot=>slot.stride),
            steps: instanced ? layout.slots.map(slot=>(slot.divisor > 0 ? 'i' : 'v')).join('') : '',
            topology,
            targetFormat: target.formats[0] || COLOUR_FORMAT,
            depthFormat: target.depthFormat,
            targets: target.flipped || scene.perBuffer
                ? targetsOf(scene, target, colourMask) : undefined,
            glsl: glsl ? { id: glsl.id, program: glsl.linked,
                subroutines: scene.subroutines ?? null } : null,
            samplerSwizzles: texturesSampled(scene).swizzles,
            twoSide: glsl || vertex ? scene.twoSide : false,
            units: scene.units.slice(0, UNITS).map(unitStateOf),
            colourSum: scene.colourSum,
            fog: fog ? { mode: fog.mode, fromCoordinate: fog.fromCoordinate } : null,
            // What a fragment program after the fixed vertex stage is given with fog off.
            fogCoordinate: !fog && fragment !== null && vertex === null
                && scene.fogState.fromCoordinate,
            alphaFunc: scene.alphaTest ? scene.alphaTest.func : null,
            // The stipple cuts filled primitives only (OpenGL 2.1 section 3.5.2).
            stipple: topology === 'triangle-list' ? scene.polygonStipple?.key ?? '' : '',
            flat: scene.flat,
            blend: scene.blend,
            // The depth buffer is not updated while the test is disabled, whatever the mask;
            // WebGPU would write under 'always'.
            depth: { test: tested, func: operations.depthFunc ?? GL.LESS,
                write: tested && operations.depthWrite },
            stencil: scene.stencil,
            stencilBack: scene.stencilBack,
            cull: cullMode === undefined ? 'none' : cullMode === GL.FRONT ? 'front' : 'back',
            // Drawn upside down, a framebuffer object's triangles turn the other way round.
            frontIsCcw: target.flipped ? !scene.frontIsCcw : scene.frontIsCcw,
            viewportHeight: target.height,
            colourMask,
            depthClamp: depthClampOf(operations),
            polygonOffset: scene.polygonOffset,
            vertexProgram: vertex,
            fragmentProgram: fragment,
            // A vertex program takes the place of the fixed stage, lighting and all.
            lighting: vertex || glsl?.linked.vertex != null ? null
                : lightingStateOf(scene.lighting),
            clip: clipStateOf(scene),
        };
    };

    /** @param {import('./pipeline.js').SceneUnit} unit @returns {import('./wgsl.js').UnitState} */
    const unitStateOf = unit=>{
        const format = unit.baseFormat;
        return { index: unit.index, cube: unit.cube, mode: unit.env.mode,
            combine: unit.env.combine, hasColour: format !== GL.ALPHA,
            hasAlpha: format === GL.RGBA || format === GL.LUMINANCE_ALPHA || format === GL.ALPHA
                || format === GL.INTENSITY,
            intensity: format === GL.INTENSITY, rgbOnly: format === GL.RGB,
            generation: unit.generation ? unit.generation.modes : NO_GENERATION,
            swizzle: unit.swizzle ?? '', rectangle: !!unit.rectangle };
    };

    /**
     * A draw state's colour targets where they are not the window's one alike.
     *
     * @param {import('./pipeline.js').Scene} scene @param {DrawTarget} target
     * @param {number} colourMask
     */
    const targetsOf = (scene, target, colourMask)=>{
        const { perBuffer } = scene;
        return Array.from({ length: target.flipped ? target.formats.length : 1 }, (_, k)=>({
            format: target.flipped ? target.formats[k] : target.formats[0] || COLOUR_FORMAT,
            mask: (perBuffer ? perBuffer.masks[k] : colourMask)
                & (target.flipped ? target.masks[k] : 0xf),
            blend: !perBuffer
                || perBuffer.blend[k] && (target.flipped && perBuffer.functions?.[k] || true),
        }));
    };

    /** The layout of the draw being laid out, the last one while its arrays lie the same. */
    const layoutOf = createLayoutPlanner(stats.layouts);

    /**
     * The textures the last draw's program samples and their swizzles, found again only where the
     * program, a unit it reads, what a unit has bound or a texture is another.
     */
    const sampledBy = { scene: /** @type {any} */ (null), program: /** @type {any} */ (null),
        bound: 0, edits: 0, stands: false,
        /** Complete, null for one the draw cannot sample: a GLSL sampler's by its number, an
         * assembly program's by its unit. @type {(import('./objects.js').TextureObject | null)[]} */
        textures: [],
        /** The unit each GLSL sampler reads. @type {number[]} */
        units: [],
        /** Each texture's swizzle, as `textures` has them. @type {string[]} */
        codes: [],
        swizzles: '', number: 0,
        /** Another where a texture of them is, or may be. */
        turn: 0 };
    const sampledCounts = { kept: 0, found: 0 };

    /** @param {ArrayLike<number>} ints @param {readonly any[]} asked  a program's samplers */
    const readsSameUnits = (ints, asked)=>{
        const { units } = sampledBy;
        let same = true;
        for (let k = 0; same && k < asked.length; k++)
        {
            same = ints[asked[k].leaf.offset + asked[k].element] === units[k];
        }
        return same;
    };

    /**
     * `sampledBy` found again. One bind or a sampler's other unit leaves the rest of the textures
     * as they were.
     *
     * @param {import('./pipeline.js').Scene} scene @param {any} program
     * @param {readonly any[]} asked  a GLSL program's samplers
     */
    const findTextures = (scene, program, asked)=>{
        const { fragment, glsl } = scene.programs;
        sampledCounts.found++;
        const again = sampledBy.stands && program === sampledBy.program
            && scene === sampledBy.scene && textureEdits === sampledBy.edits;
        if (!again)
        {
            sampledBy.scene = scene;
            sampledBy.program = program;
            sampledBy.textures.fill(null);
            sampledBy.codes.fill('');
            sampledBy.stands = services.keepDraws !== false && scene.texturesBound !== undefined;
        }
        sampledBy.bound = scene.texturesBound ?? 0;
        let changed = !again;
        if (glsl)
        {
            for (let k = 0; k < asked.length; k++)
            {
                sampledBy.units[k] = glsl.ints[asked[k].leaf.offset + asked[k].element];
                changed = takeSampled(k, boundToSampler(scene, glsl, k)) || changed;
                // A buffer's texels are read out of it at each draw (`bufferTextureAt`).
                sampledBy.stands &&= boundTargetOf(asked[k]) !== 'buffer';
            }
        }
        else if (fragment)
        {
            const samples = samplesOf(fragment.ir);
            for (let k = 0; k < samples.length; k++)
            {
                changed = takeSampled(samples[k].unit, boundToUnit(scene, samples[k])) || changed;
            }
        }
        if (changed)
        {
            sampledBy.turn = sampledBy.turn + 1 | 0;
            nameSwizzles();
        }
        // Last: a texture asked for the first time may count as an edit.
        sampledBy.edits = textureEdits;
        return sampledBy;
    };

    /**
     * A texture of `sampledBy`; answers whether it is another than was there.
     *
     * @param {number} index @param {import('./objects.js').TextureObject | null} texture
     */
    const takeSampled = (index, texture)=>{
        const held = sampledBy.textures;
        while (held.length <= index)
        {
            held.push(null);
            sampledBy.codes.push('');
        }
        if (held[index] === texture)
        {
            return false;
        }
        held[index] = texture;
        sampledBy.codes[index] = texture ? knownOf(texture).swizzle : '';
        return true;
    };

    /** `sampledBy`'s swizzles put together of its textures' own. */
    const nameSwizzles = ()=>{
        const { codes } = sampledBy;
        let list = '';
        for (let k = 0; k < codes.length; k++)
        {
            if (codes[k] !== '')
            {
                list += `${list ? ',' : ''}${k}:${codes[k]}`;
            }
        }
        sampledBy.swizzles = list;
        sampledBy.number = textNumber(list);
    };

    /**
     * `sampledBy` for a draw's program, a GLSL one or an assembly fragment program: its textures'
     * swizzles (3.3) for the draw's key, `index:code` apart by commas, empty when every one
     * reads its components as they are.
     *
     * @param {import('./pipeline.js').Scene} scene @returns {typeof sampledBy}
     */
    const texturesSampled = scene=>{
        const { fragment, glsl } = scene.programs;
        const program = glsl ?? fragment?.ir ?? null;
        const asked = glsl?.linked.samplers ?? NO_SAMPLERS;
        if (sampledBy.stands && program === sampledBy.program
            && scene === sampledBy.scene && scene.texturesBound === sampledBy.bound
            && textureEdits === sampledBy.edits
            && (!glsl || readsSameUnits(glsl.ints, asked)))
        {
            sampledCounts.kept++;
            return sampledBy;
        }
        return findTextures(scene, program, asked);
    };

    /** What each ARB fragment program samples. @type {WeakMap<object, readonly any[]>} */
    const programSamples = new WeakMap();
    /** @param {import('./arb-program.js').ParsedProgram} ir */
    const samplesOf = ir=>{
        let samples = programSamples.get(ir);
        if (samples === undefined)
        {
            const known = needsOf(ir);
            samples = 'needs' in known ? known.needs.textures.map(({ unit, target })=>({ unit,
                cube: target === 'CUBE', rectangle: target === 'RECT' })) : [];
            programSamples.set(ir, samples);
        }
        return samples;
    };

    /** Whether the device clips by the distances a vertex stage writes. */
    const clipDistances = backend.hasFeature?.('clip-distances') === true;
    const depthClip = backend.hasFeature?.('depth-clip-control') === true;
    /**
     * Whether a draw leaves depth unclipped and clamped (GL_DEPTH_CLAMP): what
     * the device's depth-clip-control does; without it the draw is clipped,
     * and that is said once.
     *
     * @param {{ depthClamp?: boolean }} operations
     */
    const depthClampOf = operations=>{
        if (!operations.depthClamp)
        {
            return false;
        }
        if (!depthClip)
        {
            diverge('GL_DEPTH_CLAMP was enabled on a device without depth-clip-control: depth'
                + ' is clipped at the near and far planes');
            return false;
        }
        return true;
    };

    /**
     * The user clip planes a draw is clipped by: a vertex stage passes on a distance to each
     * enabled one, which the device clips by where it can and the fragment stage discards by
     * otherwise. A vertex program is clipped only where it is position-invariant
     * (ARB_vertex_program, section 2.11); a shader by the distances it writes, or by those of
     * the vertex it writes for them, and one that writes neither leaves them undefined
     * (2.1 section 2.12).
     *
     * @param {import('./pipeline.js').Scene} scene
     * @returns {import('./arb-wgsl.js').ClipState | null}
     */
    const clipStateOf = scene=>{
        const count = Math.min(scene.clipPlanes.length, CLIP_PLANES);
        const { vertex, glsl } = scene.programs;
        if (count === 0 || (vertex && !vertex.ir.positionInvariant))
        {
            return null;
        }
        const linked = glsl?.linked;
        const last = linked?.geometry ?? linked?.tessEvaluation ?? linked?.vertex;
        if (!last)
        {
            return { count, distances: clipDistances };
        }
        const written = last.uses.has('gl_ClipDistance');
        if (!written && !last.uses.has('gl_ClipVertex'))
        {
            return null;
        }
        if (last !== linked?.vertex)
        {
            diverge('a geometry or tessellation shader wrote distances to the user clip planes,'
                + ' and nothing was clipped');
            return null;
        }
        return written ? { count, distances: clipDistances, written: [...scene.clipNumbers] }
            : { count, distances: clipDistances };
    };

    /**
     * The projection-times-modelview product, in the context's own cell,
     * multiplied out again only when a matrix of the context's moved since
     * (`Scene.matrices`).
     *
     * @param {import('./pipeline.js').Scene} scene
     * @returns {Float64Array}
     */
    const mvpFor = scene=>{
        const matrices = scene.matrices;
        if (matrices.mvpVersion !== matrices.version)
        {
            multiply(scene.projection, scene.modelview, matrices.mvp);
            matrices.mvpVersion = matrices.version;
        }
        return matrices.mvp;
    };

    /**
     * `values` copied into the list at `at` of `lists`, made once: what a cache compares
     * later is its own, since the context writes its lists in place.
     *
     * @param {any} lists @param {number | string} at @param {ArrayLike<number>} values
     */
    const keepNumbers = (lists, at, values)=>{
        const own = lists[at] ??= [];
        while (own.length > values.length)
        {
            own.pop();
        }
        for (let i = 0; i < values.length; i++)
        {
            own[i] = values[i];
        }
    };

    /** @param {ArrayLike<number>} a @param {ArrayLike<number>} b */
    const sameNumbers = (a, b)=>{
        if (a === b)
        {
            return true;
        }
        if (a.length !== b.length)
        {
            return false;
        }
        for (let i = 0; i < a.length; i++)
        {
            if (a[i] !== b[i])
            {
                return false;
            }
        }
        return true;
    };

    /** `sameNumbers` of lists of doubles alone: a loop that takes several kinds makes a number of
     * each it reads. @param {Float64Array} a @param {Float64Array} b */
    const sameDoubles = (a, b)=>{
        if (a.length !== b.length)
        {
            return false;
        }
        for (let i = 0; i < a.length; i++)
        {
            if (a[i] !== b[i])
            {
                return false;
            }
        }
        return true;
    };

    /**
     * Whether a scene's active units read into the fixed block what the cache's did: the same
     * units in the same order, each with the same environment colour where `colours` says they
     * are read. A unit generating coordinates is always read as changed.
     *
     * @param {{ unitIndices: number[], unitColours: any[], unitCount: number,
     *     unitsGenerate: boolean }} kept
     * @param {readonly import('./pipeline.js').SceneUnit[]} units @param {boolean} colours
     */
    const sameUnits = (kept, units, colours)=>{
        if (kept.unitsGenerate || kept.unitCount !== units.length)
        {
            return false;
        }
        for (let i = 0; i < units.length; i++)
        {
            const unit = units[i];
            if (unit.index !== kept.unitIndices[i] || unit.generation !== null
                || (colours && !sameDoubles(unit.env.colour, kept.unitColours[i])))
            {
                return false;
            }
        }
        return true;
    };

    /**
     * What `sameUnits` compares of a scene's units, kept in the cache's own lists: the
     * scene's units are filled again by the next draw. The lists keep their room; the count
     * says how much of them is the draw's (a length set each draw made their store again).
     *
     * @param {{ unitIndices: number[], unitColours: any[], unitCount: number,
     *     unitsGenerate: boolean }} kept
     * @param {readonly import('./pipeline.js').SceneUnit[]} units
     */
    const keepUnits = (kept, units)=>{
        kept.unitCount = units.length;
        kept.unitsGenerate = false;
        for (let i = 0; i < units.length; i++)
        {
            kept.unitIndices[i] = units[i].index;
            (kept.unitColours[i] ??= new Float64Array(4)).set(units[i].env.colour);
            kept.unitsGenerate ||= units[i].generation !== null;
        }
    };

    /**
     * Whether the current attributes read as the cache's parts did: the context's record
     * (`currentAttributes`) at the version they were taken at, or the same values.
     * @param {import('./pipeline.js').SceneCurrent} a  the cache's own @param {import('./pipeline.js').SceneCurrent} b
     */
    const sameCurrent = (a, b)=>{
        if (b.version !== undefined && a.version === b.version)
        {
            return true;
        }
        if (!sameDoubles(a.color, b.color) || !sameDoubles(a.secondary, b.secondary)
            || !sameDoubles(a.normal, b.normal) || !sameDoubles(a.fogCoord, b.fogCoord)
            || a.texCoords.length !== b.texCoords.length)
        {
            return false;
        }
        for (let i = 0; i < a.texCoords.length; i++)
        {
            if (!sameDoubles(a.texCoords[i], b.texCoords[i]))
            {
                return false;
            }
        }
        return true;
    };

    /**
     * @param {{ clipPlanes: readonly (readonly number[])[], clipCount: number }} kept
     * @param {readonly (readonly number[])[]} b
     */
    const sameClipPlanes = (kept, b)=>{
        const a = kept.clipPlanes;
        if (kept.clipCount !== b.length)
        {
            return false;
        }
        for (let i = 0; i < b.length; i++)
        {
            if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1] || a[i][2] !== b[i][2]
                || a[i][3] !== b[i][3])
            {
                return false;
            }
        }
        return true;
    };

    /**
     * The values alone: the mode and the coordinate's source are the shader's.
     *
     * @param {{ fogParams: Float64Array, fogColour: Float64Array }} kept
     * @param {import('./pipeline.js').SceneFog} fog
     */
    const sameFog = (kept, fog)=>sameDoubles(kept.fogParams, fog.params)
        && sameDoubles(kept.fogColour, fog.colour);

    /**
     * GL lets the near value be the greater, and maps depth backwards; a
     * WebGPU viewport's range only runs forwards. So the viewport takes the
     * range in order, and the vertex stage turns the depth round in it.
     *
     * @param {import('./pipeline.js').Scene} scene
     * @returns {number} 1, or -1 for a range run backwards
     */
    const depthDirectionOf = scene=>(scene.depthRange[0] > scene.depthRange[1] ? -1 : 1);

    /**
     * The fixed uniform block of the last draw a context recorded, kept only
     * to be reused when nothing it was built from has moved.
     *
     * @type {WeakMap<object, { matrices: object, matrixVersion: number,
     *           mvp: Float64Array, floats: number,
     *           unitIndices: number[], unitColours: any[], unitCount: number,
     *           unitsGenerate: boolean,
     *           current: { color: Float64Array, secondary: Float64Array, normal: Float64Array,
     *               texCoords: Float64Array[], fogCoord: Float64Array,
     *               version: number | undefined },
     *           fogParams: Float64Array, fogColour: Float64Array,
     *           alphaReference: Float64Array,
     *           depthDirection: number, ySign: number, height: number,
     *           upperLeft: boolean, zeroToOne: boolean,
     *           block: UniformSlot, lit: boolean,
     *           clipPlanes: (readonly number[])[], clipCount: number }>}
     */
    const fixedUniformsCache = new WeakMap();

    /**
     * Reloading the same matrices or changing only program parameters leaves
     * the fixed block untouched. Sharing its slot also lets adjacent draws join.
     *
     * @param {UniformRecording} arena @param {object} context
     * @param {import('./pipeline.js').Scene} scene
     * @param {Float64Array} mvp   the projection-times-modelview product, the
     *          draw's own so it is not multiplied out a second time for a
     *          program stage that reads the same matrix (see `stateMatrixRow`)
     * @param {{ flipped: boolean, height: number }} target
     * @param {import('./wgsl.js').UniformReads} [reads]  it is given no more, and keeps the
     *          block it has when only the rest changes
     */
    const uniformsOf = (arena, context, scene, mvp, target, reads = READS_ALL)=>{
        const ySign = target.flipped ? -1 : 1;
        const cached = fixedUniformsCache.get(context);
        // A lit draw's block is built anew: the lighting's values are not compared.
        const { floats, fields } = reads;
        const sameMatrices = cached?.matrices === scene.matrices
            && cached.matrixVersion === scene.matrices.version;
        if (cached && cached.floats >= floats
            && ((fields & READS.product) === 0 || sameMatrices || sameDoubles(cached.mvp, mvp))
            && ((fields & READS.matrices) === 0 || sameMatrices)
            && ((fields & READS.units) === 0
                || sameUnits(cached, scene.units, (fields & READS.colours) !== 0))
            && ((fields & READS.current) === 0 || sameCurrent(cached.current, scene.current))
            && ((fields & READS.fog) === 0 || sameFog(cached, scene.fogState))
            && ((fields & READS.alpha) === 0 || sameDoubles(cached.alphaReference,
                scene.alphaReference))
            && ((fields & READS.clipPlanes) === 0 || sameClipPlanes(cached, scene.clipPlanes))
            && ((fields & READS.lighting) === 0 || (!scene.lighting && !cached.lit))
            && cached.depthDirection === depthDirectionOf(scene) && cached.ySign === ySign
            && cached.height === target.height
            && cached.upperLeft === !!scene.clipControl?.upperLeft
            && cached.zeroToOne === !!scene.clipControl?.zeroToOne && arena.reuse(cached.block))
        {
            stats.uniformsReused++;
            return cached.block;
        }
        stats.uniformsBuilt++;
        const slot = arena.reserve(floats, cached?.block ?? null);
        // Written where the ring holds it: a view of the block made per draw was garbage.
        const block = slot.page.floats;
        const o = slot.at >>> 2;
        block.set(mvp, o + UNIFORM.modelViewProjection);
        if (floats > UNIFORM.modelView)
        {
            block.set(scene.modelview, o + UNIFORM.modelView);
        }
        if (floats > UNIFORM.normalMatrix)
        {
            writeNormalMatrix(scene.modelview, block, o + UNIFORM.normalMatrix, 4);
            block[o + UNIFORM.normalMatrix + 15] = 1;
        }
        const units = floats > UNIFORM.textureMatrix ? scene.units : NO_UNITS;
        for (let u = 0; u < units.length; u++)
        {
            const unit = units[u];
            if (unit.index >= UNITS)
            {
                continue;
            }
            block.set(unit.matrix, o + UNIFORM.textureMatrix + unit.index * 16);
            if (floats > UNIFORM.envColor)
            {
                block.set(unit.env.colour, o + UNIFORM.envColor + unit.index * 4);
            }
            const generation = floats > UNIFORM.planes ? unit.generation : null;
            const modes = generation ? generation.modes : NO_MODES;
            for (let k = 0; k < modes.length; k++)
            {
                const plane = modes[k] === GL.OBJECT_LINEAR ? generation?.objectPlanes[k]
                    : modes[k] === GL.EYE_LINEAR ? generation?.eyePlanes[k] : null;
                if (plane)
                {
                    block.set(plane, o + UNIFORM.planes + (unit.index * 4 + k) * 4);
                }
            }
        }
        const current = scene.current;
        block.set(current.color, o + UNIFORM.color);
        block.set(current.secondary, o + UNIFORM.secondary);
        if (floats > UNIFORM.normal)
        {
            block.set(current.normal, o + UNIFORM.normal);
        }
        const texCoords = current.texCoords;
        const texCoordCount = floats > UNIFORM.texCoord
            ? Math.min(texCoords.length, VARYING_TEXCOORDS) : 0;
        for (let unit = 0; unit < texCoordCount; unit++)
        {
            block.set(texCoords[unit], o + UNIFORM.texCoord + unit * 4);
        }
        // With fog off too: a fragment program's fog option and a vertex program's fog
        // coordinate read them all the same.
        const fog = scene.fogState;
        block.set(fog.colour, o + UNIFORM.fogColor);
        block.set(fog.params, o + UNIFORM.fogParams);
        block.set(current.fogCoord, o + UNIFORM.fogParams + 3);
        block.set(scene.alphaReference, o + UNIFORM.misc);
        const depthDirection = depthDirectionOf(scene);
        block[o + UNIFORM.misc + 2] = ySign;
        block[o + UNIFORM.misc + 3] = target.height;
        const upperLeft = !!scene.clipControl?.upperLeft;
        const zeroToOne = !!scene.clipControl?.zeroToOne;
        // `CLIP_REMAP`'s factors: GL_ZERO_TO_ONE's z is WebGPU's as it is,
        // run backwards (w - z) for a backwards depth range.
        block[o + UNIFORM.clipControl] = upperLeft ? -ySign : ySign;
        // Divided, not chosen between: a whole number or a fraction made a number a draw.
        const range = zeroToOne ? 1 : 2;
        block[o + UNIFORM.clipControl + 1] = depthDirection / range;
        block[o + UNIFORM.clipControl + 2] = (zeroToOne && depthDirection > 0 ? 0 : 1) / range;
        if (floats > UNIFORM.lightModelAmbient && scene.lighting)
        {
            writeLighting(block, scene.lighting, o);
        }
        const clipCount = floats > UNIFORM.clipPlanes
            ? Math.min(scene.clipPlanes.length, CLIP_PLANES) : 0;
        for (let plane = 0; plane < clipCount; plane++)
        {
            block.set(scene.clipPlanes[plane], o + UNIFORM.clipPlanes + plane * 4);
        }
        // The context's entry, written over: it holds what the scene named, never the scene
        // nor its records, which the next draw fills again.
        const kept = cached ?? { matrices: scene.matrices, matrixVersion: 0,
            mvp: new Float64Array(16), floats,
            unitIndices: [], unitColours: [], unitCount: 0, unitsGenerate: false,
            current: { color: new Float64Array(4), secondary: new Float64Array(4),
                normal: new Float64Array(3), texCoords: [], fogCoord: new Float64Array(1),
                version: -1 },
            fogParams: new Float64Array(3), fogColour: new Float64Array(4),
            alphaReference: new Float64Array(1), depthDirection, block: slot,
            lit: false, clipPlanes: [], clipCount: 0, ySign, height: 0, upperLeft, zeroToOne };
        kept.matrices = scene.matrices;
        kept.matrixVersion = scene.matrices.version;
        // Whole, not through `keepNumbers`: its loop takes lists of several kinds, and in a
        // browser's V8 each number it read of this one was an object, 16 a draw.
        kept.mvp.set(mvp);
        kept.floats = floats;
        keepUnits(kept, scene.units);
        const parts = kept.current;
        parts.color.set(current.color);
        parts.secondary.set(current.secondary);
        parts.normal.set(current.normal);
        while (parts.texCoords.length > texCoords.length)
        {
            parts.texCoords.pop();
        }
        for (let unit = 0; unit < texCoords.length; unit++)
        {
            (parts.texCoords[unit] ??= new Float64Array(4)).set(texCoords[unit]);
        }
        parts.fogCoord.set(current.fogCoord);
        parts.version = current.version;
        kept.fogParams.set(fog.params);
        kept.fogColour.set(fog.colour);
        kept.alphaReference.set(scene.alphaReference);
        kept.depthDirection = depthDirection;
        kept.block = slot;
        kept.lit = scene.lighting !== null;
        kept.clipCount = scene.clipPlanes.length;
        for (let plane = 0; plane < kept.clipCount; plane++)
        {
            keepNumbers(kept.clipPlanes, plane, scene.clipPlanes[plane]);
        }
        kept.ySign = ySign;
        kept.height = target.height;
        kept.upperLeft = upperLeft;
        kept.zeroToOne = zeroToOne;
        fixedUniformsCache.set(context, kept);
        return slot;
    };

    /**
     * One row of one state matrix, at draw time: the base matrix from the
     * scene's stacks, through the binding's modifier, down to the row it
     * names, written at `at`. A singular inverse reads as zeros, which is as
     * good an undefined as the specification offers.
     *
     * @param {import('./pipeline.js').Scene} scene
     * @param {import('./arb-wgsl.js').ParamSlot} slot
     * @param {Float64Array} mvp   the draw's own projection-times-modelview product
     * @param {Float32Array} block @param {number} at
     */
    const writeStateMatrixRow = (scene, slot, mvp, block, at)=>{
        let m;
        switch (slot.matrix)
        {
            case 'modelview':
                m = slot.number === 0 ? scene.modelview : IDENTITY;
                break;
            case 'projection':
                m = scene.projection;
                break;
            case 'mvp':
                m = mvp;
                break;
            default:
                m = scene.textureMatrices[slot.number ?? 0] ?? IDENTITY;
                break;
        }
        if (slot.modifier === 'inverse' || slot.modifier === 'invtrans')
        {
            m = invert(m, scene.matrices.inverse);
        }
        if (slot.modifier === 'transpose' || slot.modifier === 'invtrans')
        {
            m = transpose(m, scene.matrices.transposed);
        }
        const row = slot.row ?? 0;
        block[at] = m[row];
        block[at + 1] = m[4 + row];
        block[at + 2] = m[8 + row];
        block[at + 3] = m[12 + row];
    };

    /**
     * A stage's uniform block, kept per `needs` object -- itself already
     * cached per generated draw state (`generatedFor`), so the same `needs`
     * comes back for every draw that shares a pipeline. Reused when the
     * program is the same load, its local and environment files have not
     * changed value since (`localVersion`/`envVersion`, bumped only on an
     * actual write -- see `context-programs.js`), the context's matrices
     * kept their version where a slot reads one, and every generic
     * attribute fallback still reads the same four floats.
     *
     * @type {WeakMap<import('./arb-wgsl.js').StageNeeds, { programName: number,
     *           programVersion: number, envVersion: number, localVersion: number,
     *           matrices: object, matrixVersion: number,
     *           generic: (readonly number[] | null)[], block: UniformSlot }>}
     */
    const programUniformsCache = new WeakMap();

    /**
     * A program stage's uniform block: its materialised parameters in slot
     * order, then the current values of the generic attributes that have no
     * array behind them.
     *
     * @param {import('./arb-wgsl.js').StageNeeds} needs
     * @param {import('./pipeline.js').SceneProgram} program
     * @param {import('./pipeline.js').Scene} scene
     * @param {Float64Array} mvp   the draw's own projection-times-modelview product
     * @param {UniformRecording} arena
     */
    const programUniforms = (arena, needs, program, scene, mvp)=>{
        const cached = programUniformsCache.get(needs);
        if (cached && cached.programName === program.name
            && cached.programVersion === program.version
            && cached.envVersion === program.envVersion
            && cached.localVersion === program.localVersion)
        {
            let same = true;
            for (let i = 0; same && i < needs.params.length; i++)
            {
                const slot = needs.params[i];
                if (slot.source === 'matrix' && (cached.matrices !== scene.matrices
                    || cached.matrixVersion !== scene.matrices.version))
                {
                    same = false;
                }
            }
            for (let i = 0; same && i < needs.genericFallbacks.length; i++)
            {
                const value = scene.genericAttribs[needs.genericFallbacks[i]];
                const previous = cached.generic[i];
                if ((value ?? null) === null && previous === null)
                {
                    continue;
                }
                if (!value || !previous || !sameNumbers(value, previous))
                {
                    same = false;
                }
            }
            if (same && arena.reuse(cached.block))
            {
                stats.programUniformsReused++;
                return cached.block;
            }
        }
        stats.programUniformsBuilt++;
        const parameterCount = Math.max(1, needs.params.length);
        const placed = arena.reserve((parameterCount + needs.genericFallbacks.length) * 4,
            cached?.block ?? null);
        // Written where the slot lies in its page, rather than through a view made for it.
        const block = placed.page.floats;
        const words = wordsOf(block);
        const local = wordsOf(program.local);
        const env = wordsOf(program.env);
        const base = placed.at >>> 2;
        for (let index = 0; index < needs.params.length; index++)
        {
            const slot = needs.params[index];
            const at = (/** @type {number} */ (slot.index)) * 4;
            switch (slot.source)
            {
                case 'local':
                    copyFour(words, base + index * 4, local, at);
                    break;
                case 'env':
                    copyFour(words, base + index * 4, env, at);
                    break;
                case 'constant':
                    block.set(/** @type {readonly number[]} */ (slot.values), base + index * 4);
                    break;
                case 'matrix':
                    writeStateMatrixRow(scene, slot, mvp, block, base + index * 4);
                    break;
                default:
                    break;
            }
        }
        // The cache's entry for these needs is its own, written over in place.
        const kept = cached ?? { programName: 0, programVersion: 0, envVersion: 0,
            localVersion: 0, matrices: scene.matrices, matrixVersion: 0, generic: [],
            block: placed };
        const generic = /** @type {(number[] | null)[]} */ (kept.generic);
        generic.length = needs.genericFallbacks.length;
        for (let k = 0; k < needs.genericFallbacks.length; k++)
        {
            const value = scene.genericAttribs[needs.genericFallbacks[k]];
            if (!value)
            {
                generic[k] = null;
                continue;
            }
            block.set(value, base + (parameterCount + k) * 4);
            const copy = generic[k];
            if (copy && copy.length === value.length)
            {
                for (let i = 0; i < value.length; i++)
                {
                    copy[i] = value[i];
                }
            }
            else
            {
                generic[k] = [...value];
            }
        }
        kept.programName = program.name;
        kept.programVersion = program.version;
        kept.envVersion = program.envVersion;
        kept.localVersion = program.localVersion;
        kept.matrices = scene.matrices;
        kept.matrixVersion = scene.matrices.version;
        kept.block = placed;
        programUniformsCache.set(needs, kept);
        return placed;
    };

    /** @param {string} format */
    const indexBytes = format=>(format === 'uint32' ? 4 : 2);

    /**
     * @param {readonly { gpu: any, offset: number }[]} a
     * @param {readonly { gpu: any, offset: number }[]} b
     */
    const sameSlots = (a, b)=>{
        if (a.length !== b.length)
        {
            return false;
        }
        for (let i = 0; i < a.length; i++)
        {
            if (a[i].gpu !== b[i].gpu || a[i].offset !== b[i].offset)
            {
                return false;
            }
        }
        return true;
    };

    /**
     * @param {readonly UniformBlockBinding[] | undefined} a
     * @param {readonly UniformBlockBinding[] | undefined} b
     */
    const sameBlocks = (a = NO_BLOCKS, b = NO_BLOCKS)=>{
        if (a.length !== b.length)
        {
            return false;
        }
        for (let i = 0; i < a.length; i++)
        {
            if (a[i].binding !== b[i].binding || a[i].resource.buffer !== b[i].resource.buffer
                || a[i].resource.offset !== b[i].resource.offset)
            {
                return false;
            }
        }
        return true;
    };

    /**
     * @param {{ x: number, y: number, width: number, height: number }} a
     * @param {{ x: number, y: number, width: number, height: number }} b
     */
    const matchRect = (a, b)=>a.x === b.x && a.y === b.y && a.width === b.width
        && a.height === b.height;

    /**
     * @param {any} a @param {any} b
     */
    const shareEveryDependency = (a, b)=>a.pipeline === b.pipeline && a.first === 0
        && b.first === 0 && a.baseVertex === b.baseVertex
        && a.indices.format === b.indices.format && a.indices.gpu === b.indices.gpu
        && sameBlock(a.uniforms, b.uniforms) && sameBlock(a.vertexUniforms, b.vertexUniforms)
        && sameBlock(a.fragmentUniforms, b.fragmentUniforms) && sameSlots(a.slots, b.slots)
        && a.set === b.set && sameBlocks(a.blocks, b.blocks)
        && matchRect(a.viewport, b.viewport)
        && matchRect(a.scissor, b.scissor) && a.stencilReference === b.stencilReference
        && a.target === b.target && sameColour(a.blendConstant, b.blendConstant);

    /** @param {any} a @param {any} b */
    const sameColour = (a, b)=>a === b || (!!a && !!b && a.r === b.r && a.g === b.g
        && a.b === b.b && a.a === b.a);

    /**
     * Compute passes recorded in their turn among the draws.
     *
     * @param {Recording} recording
     * @param {{ pipeline: Promise<any>, label: string, groups: object[][], grid: number[] }[]} work
     */
    const dispatchAll = (recording, work)=>{
        for (const pass of work)
        {
            recording.commands.push({ kind: 'dispatch',
                pipeline: pipelineSlot(recording, pass.pipeline), label: pass.label,
                groups: pass.groups, grid: pass.grid });
        }
    };

    /**
     * Joins the draw just pushed into the one before it in the same
     * recording, when the join is provably picture-identical: the same
     * pipeline, bindings and uniform blocks -- the state-version cache above
     * already makes "unchanged" the identical array, not merely an equal
     * one, so this is reference equality, not a byte compare -- the same
     * vertex slots and base vertex, and an index range whose bytes the
     * earlier draw's own are immediately followed by in the scratch ring,
     * with no alignment gap between them, so one draw covering both ranges
     * reads exactly what the two separate ones would, in the same order,
     * touching every pixel exactly as many times as the two draws together
     * would have -- which is what keeps this safe under any blend, stencil
     * or logic-op state, accumulating or not, unlike dropping an exact
     * repeat of the same range outright would be (see `report-perdraw-2.md`,
     * "what did not pay"). Only two indexed draws are considered: every draw
     * this layer's own title issues is `glDrawElements`, and a non-indexed
     * draw carries no such byte adjacency to prove the join safe.
     *
     * @param {Recording} recording
     */
    const joinLastDraw = recording=>{

        const commands = recording.commands;
        if (commands.length < 2)
        {
            return;
        }
        const b = commands.items[commands.length - 1];
        const a = commands.items[commands.length - 2];
        // Instances drawn one after another are not one draw's instances:
        // joined, the second range of each would come before the first's next.
        if (a.kind !== 'draw' || b.kind !== 'draw' || !a.indices || !b.indices
            || a.instances !== 1 || b.instances !== 1 || a.counted || b.counted
            || !shareEveryDependency(a, b)
            || a.occluded !== b.occluded || a.conditioned !== b.conditioned
            || b.indices.offset !== a.indices.offset + a.count * indexBytes(a.indices.format))
        {
            return;
        }
        a.count += b.count;
        commands.pop();
        if (b === recording.draws[recording.drawn - 1])
        {
            dropDraw(recording);
        }
        stats.draws--;
        recording.drawCount--;
        stats.merged++;
    };

    /**
     * What a draw's pipeline comes to, found once for a state and never written again.
     *
     * @typedef {Object} DrawPipeline
     * @property {string} key  its state's, which names its shaders and pipelines
     * @property {ReturnType<typeof generateDraw>} generated
     * @property {BindPlan} plan
     * @property {boolean} writesDepth
     * @property {boolean} nothing  a draw by it reaches no pixel
     * @property {string} diverges  why it draws nothing as a program should not see, or ''
     * @property {string} loses  why it draws nothing though it should, or ''
     * @property {any} pipeline  the one of textures a sampler filters, once it was asked for
     * @property {Map<string, any> | null} byKinds  and those of some no sampler does
     */

    /** Each context's pipeline part, by its scene. @type {WeakMap<object, Part<DrawPipeline>>} */
    const pipelineParts = new WeakMap();
    /** The numbers of the draw being recorded, and those of its state and its layout. */
    const ofDraw = new Numbers();
    const ofState = new Numbers();
    const ofLayout = new Numbers();
    /** Each text a state is told apart by, with a number from 1. @type {Map<string, number>} */
    const texts = new Map();
    /** @param {string} text */
    const numbered = text=>{
        let number = texts.get(text);
        if (number === undefined)
        {
            number = texts.size + 1;
            texts.set(text, number);
        }
        return number;
    };
    /** Asked several times a draw, nearly always of no text: 0. @param {string} text */
    const textNumber = text=>(text === '' ? 0 : numbered(text));
    /** A draw's lighting as a pipeline is made of it, filled again by each that is lit. */
    const LIT = { lights: 0, localViewer: false, normalise: false, separateSpecular: false,
        colourMaterial: 0 };
    let states = 0;
    /** The context's state of a scene as a number, by its values: two contexts' the same. */
    const stateNumbers = createWordTable(()=>states = states + 1 | 0);
    let laidOut = 0;
    const layoutNumbers = createWordTable(()=>laidOut = laidOut + 1 | 0);
    /** The layout numbered last, the planner's own filled again, and its `made` then. */
    let numberedLayout = /** @type {any} */ (null);
    let numberedMade = -1;
    let layoutNumber = 0;

    /** @param {import('./gpu-layout.js').DrawLayout} layout */
    const layoutNumberOf = layout=>{
        if (layout === numberedLayout && (layout.made ?? 0) === numberedMade)
        {
            return layoutNumber;
        }
        ofLayout.count = 0;
        for (let k = 0; k < layout.attributes.length; k++)
        {
            const attribute = layout.attributes[k];
            ofLayout.put(textNumber(attribute.name));
            ofLayout.put(attribute.slot);
            ofLayout.put(attribute.offset);
            ofLayout.put(textNumber(attribute.format));
        }
        ofLayout.put(-1);
        for (let k = 0; k < layout.slots.length; k++)
        {
            ofLayout.put(layout.slots[k].stride);
            ofLayout.put(layout.slots[k].divisor > 0 ? 1 : 0);
        }
        layoutNumber = layoutNumbers(ofLayout.words, ofLayout.count);
        numberedLayout = layout;
        numberedMade = layout.made ?? 0;
        return layoutNumber;
    };

    /** @param {Numbers} to @param {import('./pipeline.js').SceneBlend | null | undefined} blend */
    const putBlend = (to, blend)=>{
        to.put(blend ? 1 : 0);
        if (blend)
        {
            to.put(blend.src);
            to.put(blend.dst);
            to.put(blend.srcAlpha ?? -1);
            to.put(blend.dstAlpha ?? -1);
            to.put(blend.equation ?? -1);
            to.put(blend.equationAlpha ?? -1);
        }
    };
    /** @param {Numbers} to @param {import('./pipeline.js').Scene['stencil']} face */
    const putFace = (to, face)=>{
        to.put(face ? 1 : 0);
        if (face)
        {
            to.put(face.func);
            to.put(face.readMask);
            to.put(face.writeMask);
            to.put(face.fail);
            to.put(face.zfail);
            to.put(face.zpass);
        }
    };

    /**
     * The state of the context alone that a pipeline is made of, all a scene's `version`
     * stands for, as a number.
     *
     * @param {import('./pipeline.js').Scene} scene
     */
    const stateNumberOf = scene=>{
        const { operations, polygonOffset, fog, fogState, alphaTest } = scene;
        ofState.count = 0;
        const mask = operations.colourMask;
        ofState.put((mask[0] ? 1 : 0) | (mask[1] ? 2 : 0) | (mask[2] ? 4 : 0) | (mask[3] ? 8 : 0)
            | (operations.depthTest !== undefined ? 16 : 0) | (operations.depthWrite ? 32 : 0)
            | (operations.depthClamp ? 64 : 0) | (scene.frontIsCcw ? 128 : 0)
            | (scene.flat ? 256 : 0) | (scene.twoSide ? 512 : 0) | (fog ? 1024 : 0)
            | (fogState.fromCoordinate ? 2048 : 0) | (alphaTest ? 4096 : 0)
            | (polygonOffset ? 8192 : 0));
        ofState.put(operations.depthFunc ?? GL.LESS);
        ofState.put(scene.cull ? scene.cull.mode : 0);
        ofState.put(fog ? fog.mode : 0);
        ofState.put(alphaTest ? alphaTest.func : 0);
        putBlend(ofState, scene.blend);
        putFace(ofState, scene.stencil);
        putFace(ofState, scene.stencilBack);
        if (polygonOffset)
        {
            ofState.putFraction(polygonOffset.factor);
            ofState.putFraction(polygonOffset.units);
            ofState.putFraction(polygonOffset.clamp ?? 0);
        }
        for (let k = 0; k < scene.clipPlanes.length; k++)
        {
            ofState.put(scene.clipNumbers[k]);
        }
        return stateNumbers(ofState.words, ofState.count);
    };

    /** A fixed texture stage a pipeline is made of. @param {import('./pipeline.js').SceneUnit} unit */
    const putUnit = unit=>{
        ofDraw.put(unit.index);
        ofDraw.put((unit.cube ? 1 : 0) | (unit.rectangle ? 2 : 0));
        ofDraw.put(unit.baseFormat);
        ofDraw.put(textNumber(unit.swizzle ?? ''));
        const modes = unit.generation ? unit.generation.modes : NO_GENERATION;
        for (let k = 0; k < modes.length; k++)
        {
            ofDraw.put(modes[k] ?? 0);
        }
        ofDraw.put(unit.env.mode);
        if (unit.env.mode === GL.COMBINE)
        {
            const c = unit.env.combine;
            ofDraw.put(c.rgb);
            ofDraw.put(c.alpha);
            ofDraw.putFraction(c.rgbScale);
            ofDraw.putFraction(c.alphaScale);
            for (let k = 0; k < c.sourceRgb.length; k++)
            {
                ofDraw.put(c.sourceRgb[k]);
                ofDraw.put(c.operandRgb[k]);
            }
            for (let k = 0; k < c.sourceAlpha.length; k++)
            {
                ofDraw.put(c.sourceAlpha[k]);
                ofDraw.put(c.operandAlpha[k]);
            }
        }
    };

    /**
     * What of a pipeline's state no version stands for: the fixed stages, the lighting, and
     * the draw buffers' own blending, which most draws through programs have none of.
     *
     * @param {import('./pipeline.js').Scene} scene
     */
    const putRest = scene=>{
        const { perBuffer } = scene;
        if (perBuffer)
        {
            ofDraw.put(perBuffer.masks.length);
            for (let k = 0; k < perBuffer.masks.length; k++)
            {
                ofDraw.put(perBuffer.masks[k]);
                ofDraw.put(perBuffer.blend[k] ? 1 : 0);
                putBlend(ofDraw, perBuffer.functions?.[k]);
            }
        }
        const lighting = lightingStateOf(scene.lighting, LIT);
        if (lighting)
        {
            ofDraw.put(lighting.lights);
            ofDraw.put((lighting.localViewer ? 1 : 0) | (lighting.normalise ? 2 : 0)
                | (lighting.separateSpecular ? 4 : 0));
            ofDraw.put(lighting.colourMaterial);
        }
        const units = Math.min(scene.units.length, UNITS);
        for (let k = 0; k < units; k++)
        {
            putUnit(scene.units[k]);
        }
    };

    /** The draw a pipeline is being made for: read there and held no longer. */
    const making = { scene: /** @type {any} */ (null), layout: /** @type {any} */ (null),
        topology: /** @type {any} */ (''), target: /** @type {any} */ (null) };

    /** @returns {DrawPipeline} */
    const makePipeline = ()=>{
        stats.pipelinePart.made++;
        const { scene, layout, topology, target } = making;
        const state = drawStateOf(scene, layout, topology, target);
        const made = { key: '', generated: /** @type {any} */ (null),
            plan: /** @type {any} */ (null), writesDepth: state.depth.write,
            nothing: !!scene.cull && scene.cull.mode === GL.FRONT_AND_BACK
                && topology === 'triangle-list', diverges: '', loses: '', pipeline: undefined,
            byKinds: /** @type {Map<string, any> | null} */ (null) };
        if (made.nothing)
        {
            return made;
        }
        if (!state.glsl && writesIntegers(state))
        {
            // Only a GLSL program writes integers; the fixed pipeline's and an
            // assembly program's floats in an integer buffer are undefined
            // (section 4.1.8 of 3.0), and WebGPU refuses the pipeline.
            made.diverges = 'a draw without a GLSL program wrote an integer colour buffer, and'
                + ' drew nothing';
            return made;
        }
        if (blendsBySecondSource(state))
        {
            // A dual-source blend (3.3) takes the GLSL program's second output
            // into its one target, on a device that blends by it.
            const reason = !state.glsl ? 'only a GLSL program\'s fragment shader has a second'
                + ' output here'
                : (state.targets?.length ?? 1) > 1 ? 'it has more than one draw buffer'
                    + ' (GL_MAX_DUAL_SOURCE_DRAW_BUFFERS is 1)'
                    : backend.hasFeature?.('dual-source-blending') !== true
                        ? 'the device has no dual-source-blending' : null;
            if (reason)
            {
                made.loses = 'a draw blending by the fragment shader\'s second output'
                    + ` (GL_SRC1_*) was not drawn: ${reason}`;
                return made;
            }
        }
        made.key = drawKey(state);
        const source = generatedFor(made.key, state);
        made.generated = source.generated;
        made.plan = source.plan;
        return made;
    };
    /** The pipelines found lately by a draw's numbers, its state's among them. */
    const drawPipelines = createWordTable(makePipeline);

    /** What of a state the device cannot do as it was asked, said. @param {any} scene */
    const saidOfState = scene=>{
        if (scene.operations.logicOp)
        {
            diverge('a colour logic operation was enabled and the fragments were written as'
                + ' they are: the GPU path has no logic operations');
        }
        if (scene.stencilBack && scene.stencil
            && (scene.stencilBack.readMask !== scene.stencil.readMask
                || scene.stencilBack.writeMask !== scene.stencil.writeMask
                || (scene.stencilBack.reference !== scene.stencil.reference
                    && readsStencilReference(scene.stencilBack))))
        {
            diverge('GL_EXT_stencil_two_side set a different reference or mask on each face:'
                + ' WebGPU has one stencil reference and one read and write mask shared by'
                + ' both, so the front face\'s were applied to the back face\'s test too');
        }
    };

    /**
     * A draw's pipeline: the last draw's of its context while the numbers they bring are the
     * same, else one found or made by them, the state's version read out as its values.
     *
     * @param {import('./pipeline.js').Scene} scene
     * @param {import('./gpu-layout.js').DrawLayout} layout
     * @param {'point-list' | 'line-list' | 'triangle-list'} topology @param {DrawTarget} target
     * @returns {DrawPipeline}
     */
    const pipelineOf = (scene, layout, topology, target)=>{
        let part = pipelineParts.get(scene);
        if (part === undefined)
        {
            part = new Part(stats.pipelinePart, services.keepDraws !== false);
            pipelineParts.set(scene, part);
        }
        const { vertex, fragment, glsl } = scene.programs;
        ofDraw.count = 0;
        ofDraw.put(scene.version ?? 0);
        ofDraw.put(layoutNumberOf(layout));
        ofDraw.put(topology === 'triangle-list' ? 0 : topology === 'line-list' ? 1 : 2);
        ofDraw.put(target.number ??= textNumber(`${target.formats.join()};${target.depthFormat};${
            target.masks.join()};${target.height}${target.flipped ? 'f' : ''}`));
        ofDraw.put(vertex ? vertex.version : 0);
        ofDraw.put(fragment ? fragment.version : 0);
        ofDraw.put(glsl ? glsl.id : 0);
        ofDraw.put(textNumber(scene.subroutines?.key ?? ''));
        ofDraw.put(glsl || fragment ? texturesSampled(scene).number : 0);
        ofDraw.put(textNumber(topology === 'triangle-list' ? scene.polygonStipple?.key ?? '' : ''));
        ofDraw.put((scene.colourSum ? 1 : 0) | (scene.perBuffer ? 2 : 0)
            | (scene.lighting ? 4 : 0));
        ofDraw.put(scene.units.length);
        if (scene.perBuffer || scene.lighting || scene.units.length > 0)
        {
            putRest(scene);
        }
        if (scene.version !== undefined && part.stands(ofDraw))
        {
            return /** @type {DrawPipeline} */ (part.answer);
        }
        saidOfState(scene);
        making.scene = scene;
        making.layout = layout;
        making.topology = topology;
        making.target = target;
        const version = ofDraw.words[0];
        ofDraw.words[0] = stateNumberOf(scene);
        const found = services.keepDraws === false ? makePipeline()
            : drawPipelines(ofDraw.words, ofDraw.count);
        ofDraw.words[0] = version;
        making.scene = making.layout = making.target = null;
        return part.take(ofDraw, found);
    };

    /**
     * The numbers a draw by arrays gives gl_BaseVertex, gl_BaseInstance and
     * gl_DrawID (4.6 section 11.1.3.9): the base vertex an indexed draw names,
     * 0 otherwise, its base instance, and its place in a multi-draw.
     */
    /** @type {{ baseVertex: number, baseInstance: number, drawID: number }} */
    let drawNumbers = NO_DRAW_NUMBERS;
    /** The numbers of the draw being made, filled again by each. */
    const numbersDrawn = { baseVertex: 0, baseInstance: 0, drawID: 0 };

    /**
     * The first vertex of an immediate-mode draw, for the dump line: what the
     * program handed over, before any of it reached the device.
     *
     * @type {any}
     */
    let packedSample = null;

    /**
     * The compute passes a GLSL draw goes through before it is drawn - a geometry shader's,
     * the tessellator's, a vertex capture for transform feedback - dispatched into its
     * recording: what the draw then draws from, or null where it draws nothing.
     *
     * @param {any} d  the draw as `record` has it
     * @returns {{ geometry: any, kept: any, tessellated: any } | null}
     */
    const stagePasses = d=>{
        const { scene, executable, plan, target, writesDepth, key, recording, arena, uniforms, mvp,
            slots, layout, indices, first, baseVertex, count, instances, idBias, passes,
            tessellation, feedback, capture, vpp } = d;
        /**
         * Group 0 of a compute pass: the fixed block, the stage's own,
         * its textures and its uniform blocks, all at offsets of their
         * own (a compute pass binds no dynamic offset).
         *
         * @param {import('./wgsl.js').ComputeStage} stage @param {number} binding
         * @param {number} [bias]
         */
        const computeGroup = (stage, binding, bias = 0)=>{
            // Called only for a draw under a GLSL program.
            const running = /** @type {NonNullable<typeof executable>} */ (executable);
            /** @param {UniformSlot} slot */
            const uniform = slot=>({ buffer: slot.buffer, offset: slot.dynamicOffset,
                size: Math.ceil(slot.size / 16) * 16 });
            /** @type {object[]} */
            const groupLayout = [{ binding: 0, visibility: COMPUTE_STAGE,
                buffer: { type: 'uniform' } }];
            const entries = [{ binding: 0, resource: uniform(uniforms) }];
            let signature = '';
            if (stage.plan)
            {
                groupLayout.push({ binding, visibility: COMPUTE_STAGE,
                    buffer: { type: 'uniform' } });
                entries.push({ binding, resource: uniform(glslUniforms(arena, stage.plan, running,
                    scene, mvp, bias)) });
            }
            for (const index of stage.samplers)
            {
                const textureLayout = textureLayoutOf(samplerTypeOf(
                    running.linked.samplers[index]));
                const entry = { binding: samplerBinding(index), unit: -1, sampler: index,
                    cube: textureLayout.viewDimension === 'cube', layout: textureLayout };
                const texture = sampledTexture(scene, running, plan, target, writesDepth, entry);
                const copy = textureFor(texture, recording);
                const kind = copy.kind ?? 'f';
                const compared = textureLayout.sampleType === 'depth';
                const loaded = textureLayout.sampleType === 'sint'
                    || textureLayout.sampleType === 'uint';
                const unfilterable = kind === 'u' && !compared && !loaded;
                signature += kind;
                groupLayout.push({ binding: entry.binding, visibility: COMPUTE_STAGE, texture: {
                    viewDimension: textureLayout.viewDimension,
                    sampleType: textureLayout.sampleType !== 'float' ? textureLayout.sampleType
                        : unfilterable ? 'unfilterable-float' : 'float',
                    multisampled: textureLayout.multisampled } },
                { binding: entry.binding + 1, visibility: COMPUTE_STAGE, sampler: {
                    type: compared ? 'comparison' : unfilterable ? 'non-filtering'
                        : 'filtering' } });
                entries.push({ binding: entry.binding, resource: sampledView(texture, copy) }, {
                    binding: entry.binding + 1,
                    resource: samplerFor(texture, kind === 'f' || compared || loaded, compared),
                });
            }
            for (const index of stage.blocks)
            {
                groupLayout.push({ binding: GLSL_BLOCK_BINDING + index,
                    visibility: COMPUTE_STAGE, buffer: { type: 'uniform' } });
                entries.push(...uniformBlocksFor(scene, running, [index], recording));
            }
            return { layout: groupLayout, entries, signature };
        };
        /** @type {any} */
        let geometry = null;
        /** @type {any} */
        let kept = null;
        /**
         * A geometry shader's passes, after the tessellator's where it reads
         * what they made.
         *
         * @param {any} [tessellatedBy]  the tessellator's draw (`gpu-tessellation.js`)
         * @returns {boolean} whether the draw goes on
         */
        const geometryPassesOf = (tessellatedBy = null)=>{
            const stages = /** @type {import('./wgsl.js').GeometryPasses} */ (passes);
            const vertexGroup = computeGroup(stages.vertex, GLSL_VERTEX_BINDING, idBias);
            const geometryGroup = computeGroup(stages.geometry, GLSL_GEOMETRY_BINDING);
            const prepared = geometryPasses.prepare({
                key: `${key}|${vertexGroup.signature}|${geometryGroup.signature}`,
                passes: stages, vertexGroup, geometryGroup,
                slots: slots.map((/** @type {any} */ slot, /** @type {number} */ k)=>({
                    gpu: slot.gpu, offset: slot.offset,
                    stride: layout.slots[k]?.stride ?? 0,
                    instance: (layout.slots[k]?.divisor ?? 0) > 0 })),
                indices: indices ? { gpu: indices.gpu, offset: indices.offset,
                    bytes: indices.format === 'uint16' ? 2 : 4 } : null,
                first, baseVertex, positions: count, instances,
                lastProvokes: !!scene.lastProvokes && (scene.flat
                    || !!executable?.linked.varyings.some(
                        (/** @type {any} */ v)=>v.interpolation === 'flat')
                    || !!executable?.linked.fragment?.uses.has('gl_PrimitiveID')),
            }, tessellatedBy);
            if (!prepared)
            {
                return false;
            }
            dispatchAll(recording, prepared.passes);
            geometry = prepared.drawn;
            kept = prepared.kept;
            return true;
        };
        if (passes && !tessellation && !geometryPassesOf())
        {
            return null;
        }
        /** @type {any} */
        let tessellated = null;
        if (tessellation && executable)
        {
            if (scene.feedback && !passes)
            {
                lose('transform feedback captured nothing of a draw through tessellation'
                    + ' shaders: this implementation does not capture what they make');
            }
            const vertexGroup = computeGroup(tessellation.vertex, GLSL_VERTEX_BINDING, idBias);
            const controlGroup = tessellation.control
                ? computeGroup(tessellation.control, GLSL_GEOMETRY_BINDING) : null;
            const prepared = tessellationPasses.prepare({
                key: `tess|${key}|${vertexGroup.signature}|${controlGroup?.signature ?? ''}`,
                passes: tessellation, vertexGroup, controlGroup,
                slots: slots.map((/** @type {any} */ slot, /** @type {number} */ k)=>({
                    gpu: slot.gpu, offset: slot.offset,
                    stride: layout.slots[k]?.stride ?? 0,
                    instance: (layout.slots[k]?.divisor ?? 0) > 0 })),
                indices: indices ? { gpu: indices.gpu, offset: indices.offset,
                    bytes: indices.format === 'uint16' ? 2 : 4 } : null,
                first, baseVertex, positions: count, instances,
                patchVertices: scene.patch?.vertices ?? 3,
                outer: scene.patch?.outer ?? [1, 1, 1, 1],
                inner: scene.patch?.inner ?? [1, 1],
            });
            if (!prepared)
            {
                return null;
            }
            dispatchAll(recording, prepared.passes);
            if (passes)
            {
                // A geometry shader after the tessellator (4.0): its passes
                // read what the evaluation shader makes of every index.
                if (!geometryPassesOf(prepared.drawn))
                {
                    return null;
                }
            }
            else
            {
                tessellated = prepared.drawn;
            }
        }
        if (feedback && !passes && capture && executable)
        {
            const vertexGroup = computeGroup(capture.vertex, GLSL_VERTEX_BINDING, idBias);
            const made = geometryPasses.vertexCapture({
                key: `${key}|capture|${vertexGroup.signature}`, passes: /** @type {any} */ (null),
                vertexGroup, geometryGroup: vertexGroup,
                slots: slots.map((/** @type {any} */ slot, /** @type {number} */ k)=>({
                    gpu: slot.gpu, offset: slot.offset,
                    stride: layout.slots[k]?.stride ?? 0,
                    instance: (layout.slots[k]?.divisor ?? 0) > 0 })),
                indices: indices ? { gpu: indices.gpu, offset: indices.offset,
                    bytes: indices.format === 'uint16' ? 2 : 4 } : null,
                first, baseVertex, positions: count, instances,
            }, capture.vertex.code, capture.inputs, vpp);
            if (made)
            {
                dispatchAll(recording, made.passes);
                kept = made.kept;
            }
        }
        return { geometry, kept, tessellated };
    };

    /** A colour format of integers. */
    const INTEGER_FORMAT = /[su]int$/;
    /**
     * Whether a draw without a GLSL program writes an integer colour buffer.
     *
     * @param {import('./wgsl.js').DrawState} state
     */
    const writesIntegers = state=>{
        if (!state.targets)
        {
            return INTEGER_FORMAT.test(state.targetFormat);
        }
        for (let k = 0; k < state.targets.length; k++)
        {
            if (INTEGER_FORMAT.test(state.targets[k].format))
            {
                return true;
            }
        }
        return false;
    };

    /**
     * The ids of what a draw samples, for the skip filter and the dump.
     *
     * @param {readonly import('./objects.js').TextureObject[]} sampled @param {BindPlan} plan
     */
    const idsOf = (sampled, plan)=>sampled.map((texture, k)=>
        `t${texture.name}${plan.textures[k].cube ? 'c' : ''}`);

    /** Whether the draw being recorded samples its depth-stencil attachment, held read-only. */
    let samplesDepth = false;
    /**
     * Vertex buffers are held until replay. The caller fills its slots at the next draw.
     * @param {any} command @param {readonly { gpu: any, offset: number }[]} slots
     */
    const ownSlots = (command, slots)=>{
        if (slots.length === 0)
        {
            return NO_SLOTS;
        }
        /** @type {{ gpu: any, offset: number }[]} */
        const own = command.slots.length === slots.length && command.slots !== NO_SLOTS
            ? command.slots : new Array(slots.length);
        for (let k = 0; k < slots.length; k++)
        {
            const slot = own[k] ??= { gpu: null, offset: 0 };
            slot.gpu = slots[k].gpu;
            slot.offset = slots[k].offset;
        }
        return own;
    };
    /**
     * A draw's index buffer in its command's own record, as `ownSlots`.
     *
     * @param {any} command
     * @param {{ gpu: any, offset: number, format: string, count: number }} indices
     */
    const ownIndices = (command, indices)=>{
        const own = command.ownIndices;
        own.gpu = indices.gpu;
        own.offset = indices.offset;
        own.format = indices.format;
        own.count = indices.count;
        return own;
    };
    /**
     * The complete texture bound where one binding of a draw's plan reads, or null: found as the
     * draw's pipeline was (`pipelineOf`).
     *
     * @param {import('./pipeline.js').Scene} scene @param {any} executable
     * @param {BindPlan} plan @param {BindPlan['textures'][number]} entry
     * @returns {import('./objects.js').TextureObject | null}
     */
    const boundAt = (scene, executable, plan, entry)=>(entry.sampler !== undefined && executable
        ? sampledBy.textures[entry.sampler]
        : plan.fragmentBlock ? sampledBy.textures[entry.unit ?? 0]
            : scene.units[samplerIndex(entry.binding)]?.texture) ?? null;

    /**
     * The texture one binding of a draw's plan samples, or the incomplete one where the draw
     * cannot sample it.
     *
     * @param {import('./pipeline.js').Scene} scene @param {any} executable
     * @param {BindPlan} plan @param {DrawTarget} target
     * @param {boolean} writesDepth @param {BindPlan['textures'][number]} entry
     */
    const sampledTexture = (scene, executable, plan, target, writesDepth, entry)=>{
        let texture = boundAt(scene, executable, plan, entry)
            ?? (entry.sampler !== undefined && executable ? incompleteOf(entry)
                : incompleteTexture(entry.cube));
        // Sampled while it is drawn into: GL leaves it undefined, and
        // WebGPU refuses the pass. The depth of a draw that writes no depth
        // is only read, which WebGPU allows as a read-only aspect of the
        // attachment, its stencil written still: a deferred light reads the
        // scene's depth while testing against it and marking its stencil.
        if (texture === target.depthTexture && !writesDepth)
        {
            samplesDepth = true;
        }
        else if (target.attached.has(texture))
        {
            // Which one, and what the draw writes of it: whether the
            // program reads what it draws or only holds it attached.
            diverge('a draw sampled a texture its framebuffer draws into, and sampled'
                + ' black instead: ' + (texture === target.depthTexture
                ? 'its depth attachment, which it writes' : 'a colour attachment'));
            texture = incompleteTexture(entry.cube);
        }
        const { baseSized: sized, compares } = knownOf(texture);
        // What the texture holds against what the shader declares: a
        // float sampler reads a float or depth texture, an isampler an
        // int one, a usampler a uint one, a shadow sampler a depth one.
        const holds = sized?.kind === 'int' ? 'sint' : sized?.kind === 'uint' ? 'uint'
            : sized?.kind === 'stencil' ? 'stencil' : sized?.kind === 'depth' ? 'depth'
                : 'float';
        const wanted = entry.layout?.sampleType ?? 'float';
        if (holds !== wanted && !(wanted === 'float' && holds === 'depth'))
        {
            diverge(`a draw sampled ${KIND_WORDS[holds]} texture (${sized?.name ?? 'RGBA'})`
                + ` through ${KIND_WORDS[wanted]} sampler, and sampled the incomplete texture`
                + ' instead');
            texture = incompleteOf(entry);
        }
        else if (wanted === 'float' && holds === 'depth' && entry.layout && compares)
        {
            diverge('a draw sampled a depth texture with its comparison on through a sampler'
                + ' that is not a shadow one: the depth is read as a value');
        }
        else if (sized?.kind === 'depth' && !entry.layout && compares)
        {
            diverge('a draw sampled a depth texture with its comparison on: the depth is'
                + ' read as a value, not compared');
        }
        return texture;
    };

    /** What the last draw's textures were found for, and as what. */
    const setBy = { drawnBy: /** @type {DrawPipeline | null} */ (null),
        target: /** @type {DrawTarget | null} */ (null), recording: -1,
        edits: 0, copies: 0, turn: 0, stands: false, met: /** @type {MetSet | null} */ (null) };
    const setsMet = createSetsMet();
    /** What a set is met by: the numbers of its pipeline, its target and each of its textures. */
    const ofSet = new Numbers();
    /** The one filled where nothing is kept. */
    const setAlone = new MetSet();
    /** Each view and sampler of the set being filled, in the plan's order. */
    const setEntries = /** @type {{ binding: number, resource: any }[]} */ ([]);
    const setCounts = { kept: 0, found: 0, textures: 0 };
    /** What a clear binds of textures. @type {any} */
    let noTextures = null;

    /**
     * The views and samplers a draw binds, as one kept set (`backend.bindingSet`): the last
     * draw's while its textures, target and what the device holds of them are the same, else one
     * met before of the same textures, none of which was edited since.
     *
     * @param {import('./pipeline.js').Scene} scene @param {any} executable
     * @param {DrawPipeline} drawnBy @param {DrawTarget} target @param {Recording} recording
     * @returns {MetSet}
     */
    const setOf = (scene, executable, drawnBy, target, recording)=>{
        const { plan } = drawnBy;
        const by = setBy;
        if (by.met !== null && by.stands && sampledBy.stands && drawnBy === by.drawnBy
            && target === by.target && recording.id === by.recording
            && textureEdits === by.edits && textureCopies.version === by.copies
            && !scene.samplers && by.turn === sampledBy.turn)
        {
            setCounts.kept++;
            return by.met;
        }
        setCounts.found++;
        setsMet.sweep(recording.id);
        // Sampler objects raise no mark.
        const keeps = services.keepDraws !== false && !scene.samplers;
        const met = keeps ? setMet(scene, executable, drawnBy, target) : setAlone;
        by.drawnBy = drawnBy;
        by.target = target;
        by.recording = recording.id;
        // Before the textures are looked at: one found or uploaded there is looked at once more.
        by.edits = textureEdits;
        by.copies = textureCopies.version;
        by.turn = sampledBy.turn;
        // Units of no program raise no mark either.
        by.stands = keeps && (!!executable || !!plan.fragmentBlock);
        by.met = met;
        if (!keeps || met.edits !== textureEdits || met.copies !== textureCopies.version)
        {
            fillSet(met, scene, executable, drawnBy, target, recording);
            met.edits = by.edits;
            met.copies = by.copies;
        }
        else if (met.usedIn !== recording.id)
        {
            for (let k = 0; k < met.textures; k++)
            {
                met.records[k].usedIn = recording.id;
            }
        }
        met.usedIn = recording.id;
        return met;
    };

    /**
     * The set of `setsMet` for a draw's textures, which may be blank or older than they are.
     *
     * @param {import('./pipeline.js').Scene} scene @param {any} executable
     * @param {DrawPipeline} drawnBy @param {DrawTarget} target @returns {MetSet}
     */
    const setMet = (scene, executable, drawnBy, target)=>{
        const { plan } = drawnBy;
        ofSet.count = 0;
        ofSet.put(resourceId(drawnBy));
        ofSet.put(resourceId(target));
        for (let k = 0; k < plan.textures.length; k++)
        {
            const texture = boundAt(scene, executable, plan, plan.textures[k]);
            ofSet.put(texture === null ? 0 : resourceId(texture));
        }
        return setsMet.find(ofSet.words, ofSet.count);
    };

    /**
     * The textures of a draw's plan found on the device, uploaded where they are not there yet,
     * into `met`.
     *
     * @param {MetSet} met @param {import('./pipeline.js').Scene} scene @param {any} executable
     * @param {DrawPipeline} drawnBy @param {DrawTarget} target @param {Recording} recording
     */
    const fillSet = (met, scene, executable, { plan, writesDepth }, target, recording)=>{
        const { length } = plan.textures;
        while (setEntries.length < length * 2)
        {
            setEntries.push({ binding: 0, resource: null });
        }
        let kinds = '';
        met.textures = length;
        samplesDepth = false;
        for (let k = 0; k < length; k++)
        {
            setCounts.textures++;
            const entry = plan.textures[k];
            const texture = sampledTexture(scene, executable, plan, target, writesDepth, entry);
            const copy = textureFor(texture, recording);
            met.records[k] = copy;
            const kind = copy.kind ?? 'f';
            kinds += kind;
            const compared = entry.layout?.sampleType === 'depth';
            // An integer texture is loaded, never sampled: its sampler is a placeholder.
            const loaded = entry.layout?.sampleType === 'sint'
                || entry.layout?.sampleType === 'uint';
            // A unit's sampler object samples in place of the texture's own state.
            const unit = scene.samplers ? unitOf(scene, executable, entry, plan.fragmentBlock)
                : -1;
            const view = setEntries[k * 2];
            view.binding = entry.binding;
            view.resource = sampledView(texture, copy);
            const sampler = setEntries[k * 2 + 1];
            sampler.binding = entry.binding + 1;
            // A comparison filters a depth texture as any other is.
            sampler.resource = samplerFor(scene.samplers?.[unit] ?? texture,
                kind === 'f' || compared || loaded, compared);
        }
        met.readsDepth = samplesDepth;
        // A texture no sampler filters makes the draw a pipeline of its own.
        met.kinds = kinds.includes('u') ? kinds : '';
        met.set = backend.bindingSet(setEntries, length * 2);
    };

    /**
     * Records one draw of a laid-out vertex stream.
     *
     * @param {object} context
     * @param {import('./pipeline.js').Scene} scene
     * @param {import('./gpu-layout.js').DrawLayout} layout
     * @param {{ gpu: any, offset: number }[]} slots
     * @param {{ gpu: any, offset: number, format: string, count: number } | null} indices
     * @param {number} count
     * @param {number} first
     * @param {number} baseVertex
     * @param {'point-list' | 'line-list' | 'triangle-list'} topology
     * @param {number} [instances]  how many instances (glDrawArraysInstanced)
     * @param {number} [idBias]  the program's vertex number of the vertex the
     *     device numbers 0: where the draw put its arrays (gl_VertexID)
     * @param {{ gpu: any, offset: number } | null} [counted]  the arguments the device
     *     wrote for a draw of what transform feedback captured, which it is made by
     */
    const record = (context, scene, layout, slots, indices, count, first, baseVertex, topology,
        instances = 1, idBias = 0, counted = null)=>
    {
        const surfaces = drawables.get(context);
        if (!surfaces)
        {
            return;
        }
        const target = targetOf(surfaces, scene.target ?? null, recordingOf(context));
        if (!target)
        {
            // With attachments and none drawn into, there is nothing to see.
            if (scene.target?.fbo.attachments.size === 0)
            {
                lose('a draw into a framebuffer object with no attachments ran nothing: what its'
                    + ' shaders write elsewhere is lost');
            }
            return;
        }
        const drawnBy = pipelineOf(scene, layout, topology, target);
        if (drawnBy.nothing)
        {
            return;
        }
        if (drawnBy.diverges)
        {
            diverge(drawnBy.diverges);
            return;
        }
        if (drawnBy.loses)
        {
            lose(drawnBy.loses);
            return;
        }
        const { key, generated, plan } = drawnBy;
        scene.unrasterised(topology, generated.programs?.vertex?.writesPointSize
            ?? scene.programs.glsl?.linked.vertex?.uses.has('gl_PointSize') ?? false, diverge);
        const recording = recordingOf(context);
        if (generated.programs?.error)
        {
            lose(`a program draw was refused and drew nothing: ${generated.programs.error}`);
            stats.refused++;
            if (dumpDraws)
            {
                recording.refused++;
                dumpLine(recording, `refused: ${generated.programs.error}`
                    + `${dumpPrograms(recording, scene.programs)}${dumpBound(scene)}`);
            }
            return;
        }
        const executable = scene.programs.glsl;
        const lastVertexStage = executable ? executable.linked.geometry
            ?? executable.linked.tessEvaluation ?? executable.linked.vertex : null;
        if (lastVertexStage?.uses.has('gl_CullDistance'))
        {
            diverge('a program wrote gl_CullDistance, and no primitive was culled by it:'
                + ' WebGPU clips by distances, and culls by none');
        }
        samplesDepth = false;
        // A dump or a filter needs the texture names before the draw can proceed.
        /** @type {import('./objects.js').TextureObject[] | null} */
        const sampled = skipTextures.size > 0 || dumpDraws ? [] : null;
        if (sampled)
        {
            for (let k = 0; k < plan.textures.length; k++)
            {
                sampled.push(sampledTexture(scene, executable, plan, target,
                    drawnBy.writesDepth, plan.textures[k]));
            }
        }
        const ids = sampled ? idsOf(sampled, plan) : null;
        if (ids && skipTextures.size > 0 && ids.some(id=>skipTextures.has(id)))
        {
            stats.skipped++;
            recording.skipped++;
            return;
        }
        if (maxDraws >= 0 && recording.drawCount >= maxDraws)
        {
            stats.cut++;
            recording.cutDraws++;
            return;
        }
        const command = recording.draws[recording.drawn] ?? newDraw(recording);
        recording.drawn++;
        const { set, kinds, readsDepth } = setOf(scene, executable, drawnBy, target, recording);
        command.set = set;
        // The stages before the fragment's may read it too (`stagePasses`).
        samplesDepth = readsDepth;
        const passes = generated.glsl?.geometry ?? null;
        const tessellation = generated.glsl?.tessellation ?? null;
        let pipeline = kinds === '' ? drawnBy.pipeline : drawnBy.byKinds?.get(kinds);
        if (pipeline === undefined)
        {
            const { vertexBuffers, ...descriptor } = drawDescriptor(
                drawStateOf(scene, layout, topology, target));
            // A geometry shader's draw reads its vertices out of what the passes
            // before it made, not out of arrays; so does an evaluation shader's.
            pipeline = pipelineFor(kinds ? `${key}~${kinds}` : key, generated,
                { ...descriptor, vertexBuffers: passes || tessellation ? [] : vertexBuffers },
                kinds ? planOfKinds(plan, kinds) : plan);
            if (kinds === '')
            {
                drawnBy.pipeline = pipeline;
            }
            else
            {
                (drawnBy.byKinds ??= new Map()).set(kinds, pipeline);
            }
        }
        // One draw, one MVP: shared with any program stage that reads the
        // same state matrix, instead of each reader multiplying it out again
        // -- and, when the view and the object are both what the previous
        // draw had, the one that draw already computed.
        const mvp = mvpFor(scene);
        const arena = recording.uniforms;
        const uniforms = uniformsOf(arena, context, scene, mvp, target,
            generated.uniforms);
        const glslStages = generated.glsl ?? null;
        const vertexUniforms = glslStages && executable
            ? glslStages.vertex && glslUniforms(arena, glslStages.vertex, executable,
                scene, mvp, idBias)
            : generated.programs?.vertex && scene.programs.vertex
                ? programUniforms(arena, generated.programs.vertex, scene.programs.vertex,
                    scene, mvp)
                : null;
        const fragmentUniforms = glslStages && executable
            ? glslStages.fragment && glslUniforms(arena, glslStages.fragment, executable,
                scene, mvp)
            : generated.programs?.fragment && scene.programs.fragment
                ? programUniforms(arena, generated.programs.fragment, scene.programs.fragment,
                    scene, mvp)
                : null;
        const blocks = plan.blocks && plan.blocks.length > 0 && executable
            ? uniformBlocksFor(scene, executable, plan.blocks, recording, blocksNow) : NO_BLOCKS;
        const memory = executable && ((plan.storage?.length ?? 0) > 0
            || (plan.counters?.length ?? 0) > 0 || (plan.images?.length ?? 0) > 0)
            ? glMemory.bind(scene, executable, plan, recording, FRAGMENT_STAGE) : null;
        // Transform feedback: what the last pass kept, written into the
        // buffers bound (stream output); without a geometry shader the vertex
        // shader runs as a pass of its own to keep it.
        const session = scene.feedback ?? null;
        const feedback = session && executable ? executable.linked.feedback : null;
        const capture = generated.glsl?.capture ?? null;
        const vpp = topology === 'point-list' ? 1 : topology === 'line-list' ? 2 : 3;
        /** @type {any} */
        let geometry = null;
        /** @type {any} */
        let kept = null;
        /** @type {any} */
        let tessellated = null;
        if (executable && (passes || tessellation || (feedback && capture)))
        {
            const made = stagePasses({ scene, executable, plan, target,
                writesDepth: drawnBy.writesDepth, key, recording,
                arena, uniforms, mvp, slots, layout, indices, first, baseVertex, count,
                instances, idBias, passes, tessellation, feedback, capture, vpp });
            if (!made)
            {
                dropDraw(recording);
                return;
            }
            geometry = made.geometry;
            kept = made.kept;
            tessellated = made.tessellated;
        }
        const counting = feedbackCounts.get(context) ?? null;
        if (counting?.generated && !passes && !tessellation)
        {
            if (counted)
            {
                diverge('a draw of what transform feedback captured was not counted by'
                    + ' GL_PRIMITIVES_GENERATED: its count is the device\'s');
            }
            else
            {
                counting.generated.samples += Math.floor(count / vpp) * instances;
            }
        }
        const tallied = !!kept && (!!counting?.written || (!!counting?.generated && !!passes));
        if (tallied)
        {
            recording.commands.push({ kind: 'clearCounts' });
        }
        if (feedback && session && kept && executable)
        {
            // The most a draw of the capture may later draw: what a geometry
            // shader emits is known only on the device.
            session.most += passes ? Infinity : Math.floor(count / vpp) * vpp * instances;
            const writes = feedbackWrites(executable.linked, passes ? 1 + passes.fields : 2,
                !passes);
            const strides = feedback.strides;
            const targets = session.buffers.map((bound, slot)=>{
                if (!bound)
                {
                    return null;
                }
                const backing = bufferFor(bound.buffer);
                backing.gpu.markRead();
                return { object: bound.buffer, gpu: backing.gpu.gpu,
                    end: bound.offset + bound.size, stride: strides[slot] * 4 };
            });
            dispatchAll(recording, geometryPasses.streamOut(`${executable.id}`, kept, writes,
                targets));
        }
        if (tallied && counting)
        {
            recording.commands.push({ kind: 'tally', written: feedback ? counting.written : null,
                generated: passes ? counting.generated : null,
                args: passes ? kept.args : null });
        }
        if (scene.discard)
        {
            // GL_RASTERIZER_DISCARD: the passes ran, and nothing is drawn.
            dropDraw(recording);
            return;
        }
        stats.draws++;
        recording.drawCount++;
        if (snapshotWanted)
        {
            // An incomplete texture is never given a GPU texture, and it is
            // the one a snapshot is asked for: what the draws bind is named.
            for (const bound of scene.boundTextures)
            {
                for (const one of [bound?.twoD, bound?.cube, bound?.rectangle])
                {
                    if (one)
                    {
                        byName.set(one.name, one);
                    }
                }
            }
        }
        const rects = rectangles(scene, target);
        let probe = -1;
        if (dumpDraws && sampled)
        {
            // Reaching here means `dumpDraws` was true above, so `ids` was built.
            const dumpIds = /** @type {string[]} */ (ids);
            const planned = plan.textures;
            const state = drawStateOf(scene, layout, topology, target);
            dumpLine(recording, `draw ${recording.drawCount - 1}: ${topology}`
                + ` count=${count} first=${first} base=${baseVertex}`
                + ` blend=${state.blend
                    ? `${hex(state.blend.src)},${hex(state.blend.dst)}` : 'off'}`
                + ` depth=${state.depth.test ? hex(state.depth.func) : 'off'}`
                + `${state.depth.write ? '+write' : ''}`
                + ` stencil=${state.stencil
                    ? `${hex(state.stencil.func)},ref${scene.stencil?.reference ?? 0},`
                        + `rm${hex(state.stencil.readMask)},wm${hex(state.stencil.writeMask)},`
                        + `${hex(state.stencil.fail)},${hex(state.stencil.zfail)},`
                        + `${hex(state.stencil.zpass)}`
                        + (state.stencilBack && (state.stencilBack.func !== state.stencil.func
                            || state.stencilBack.fail !== state.stencil.fail
                            || state.stencilBack.zfail !== state.stencil.zfail
                            || state.stencilBack.zpass !== state.stencil.zpass)
                            ? `/back:${hex(state.stencilBack.func)},`
                                + `${hex(state.stencilBack.fail)},${hex(state.stencilBack.zfail)},`
                                + `${hex(state.stencilBack.zpass)}`
                            : '')
                    : 'off'}`
                + ` cull=${state.cull}${state.frontIsCcw ? '/ccw' : '/cw'}`
                + ` mask=${hex(state.colourMask)}`
                + ` offset=${state.polygonOffset
                    ? `${state.polygonOffset.factor},${state.polygonOffset.units}` : '-'}`
                + ` fog=${state.fog ? hex(state.fog.mode) : 'off'}`
                + ` alpha=${state.alphaFunc === null ? 'off' : hex(state.alphaFunc)}`
                + ` vp=${describeRect(rects.viewport)} sc=${describeRect(rects.scissor)}`
                + ` attrs=[${state.attributes.map(a=>`${a.name}@${a.slot}+${a.offset}:${a.format}`)
                    .join(' ')}]`
                + ` units=[${state.units.map(unit=>`${unit.index}${unit.cube ? 'c' : ''}`
                    + `:env${hex(unit.mode)}`
                    + `${unit.mode === GL.COMBINE
                        ? `:c${hex(unit.combine.rgb)}/${hex(unit.combine.alpha)}`
                            + `(${unit.combine.sourceRgb.join('.')}`
                            + `${unit.combine.operandRgb.join('.')})`
                        : ''}`
                    + `:gen[${unit.generation
                        .map(g=>(g === null ? '-' : hex(g))).join('.')}]`).join(' ')}]`
                + ` tex=[${sampled.map((texture, i)=>{
                    const entry = planned[i];
                    const copy = texture.copy;
                    const base = texture.levels.get(levelKey(0));
                    return `${entry.binding}:${dumpIds[i]}`
                        + (copy ? `:${copy.width}x${copy.height}/${copy.levels}` : '')
                        + (base ? `:if${hex(base.internalFormat)}/${hex(base.baseFormat)}` : '')
                        + `:min${hex(texture.parameters.get(GL.TEXTURE_MIN_FILTER) ?? 0)}`;
                }).join(' ')}]`
                + dumpPrograms(recording, scene.programs)
                + dumpBound(scene)
                + (packedSample
                    ? ` v0=[colour ${packedSample.color?.map((/** @type {number} */ v)=>
                        v.toFixed(3)).join(' ')} tc0 ${packedSample.texCoords?.[0]?.map(
                        (/** @type {number} */ v)=>v.toFixed(3)).join(' ')}]`
                    : '')
                + ` uni=${describeBlock(uniforms)}`
                + ` vuni=${describeBlock(vertexUniforms)}`
                + ` funi=${describeBlock(fragmentUniforms)}`);
            // After the push: the program texts a first sight of a program
            // adds are entries of their own, ahead of this line. Every draw
            // sampling the probed texture is a candidate; which of them the
            // replay reads around is decided there, where the frame is whole.
            probe = probeSpec !== null && dumpIds.includes(probeSpec.id)
                ? recording.dump.length - 1 : -1;
        }
        command.pipeline = pipelineSlot(recording, pipeline);
        command.uniforms = command.ownUniforms = ownSlot(command.ownUniforms, uniforms);
        command.vertexUniforms = vertexUniforms
            ? command.ownVertexUniforms = ownSlot(command.ownVertexUniforms, vertexUniforms)
            : null;
        command.fragmentUniforms = fragmentUniforms
            ? command.ownFragmentUniforms = ownSlot(command.ownFragmentUniforms,
                fragmentUniforms)
            : null;
        command.blocks = ownBlocks(command, blocks);
        command.memory = memory?.entries ?? null;
        command.slots = geometry || tessellated ? NO_SLOTS : ownSlots(command, slots);
        command.indices = geometry || tessellated || !indices ? null
            : ownIndices(command, indices);
        command.count = count;
        command.first = first;
        command.baseVertex = baseVertex;
        command.instances = instances;
        command.geometry = geometry;
        command.tessellation = tessellated;
        command.counted = counted;
        command.probeTextures = probe >= 0 ? sampled : null;
        ownRectangles(command, rects);
        command.stencilReference = scene.stencil ? scene.stencil.reference : 0;
        command.target = target;
        command.readsDepth = samplesDepth;
        command.blendConstant = blendConstantOf(scene, target);
        command.probe = probe;
        command.probeDraw = recording.drawCount - 1;
        // The occlusion query counting the samples this draw passes.
        command.occluded = activeQueries.get(context) ?? null;
        command.conditioned = conditionOf(context, recording);
        // A geometry shader choosing each primitive's viewport (4.1) or layer
        // (3.2): the draw once for every viewport, through that one's
        // rectangles, and for every layer of a layered framebuffer, into that
        // one, each with its numbers in the uniforms, keeping the primitives
        // sent there (`geometryDrawStage`). Without layers to choose from,
        // gl_Layer is not read.
        const routes = geometry ? executable?.linked.geometry?.uses : null;
        const viewportAt = routes?.has('gl_ViewportIndex') ? scene.viewportAt ?? null : null;
        const layers = routes?.has('gl_Layer') ? layersOf(scene.target ?? null) : 0;
        if (!viewportAt && layers === 0)
        {
            // Sent nowhere apart: every primitive is drawn, whatever the shader chose.
            routes && uniforms.floats().fill(-1, UNIFORM.route, UNIFORM.route + 2);
            recording.commands.push(command);
        }
        else
        {
            for (let index = 0; index < (viewportAt ? VIEWPORT_COUNT : 1); index++)
            {
                const routed = viewportAt
                    ? rectangles({ ...scene, ...viewportAt(index) }, target) : null;
                // Its own records: `rectangles` writes its answer again at the next draw.
                const own = routed ? { viewport: { ...routed.viewport },
                    scissor: { ...routed.scissor } } : null;
                for (let layer = 0; layer < Math.max(1, layers); layer++)
                {
                    const slot = arena.reserve(UNIFORM.floats);
                    const block = slot.floats();
                    block.set(uniforms.floats());
                    block[UNIFORM.route] = viewportAt ? index : -1;
                    block[UNIFORM.route + 1] = layers > 0 ? layer : -1;
                    recording.commands.push({ ...command, uniforms: slot, ...own,
                        target: layer > 0 ? targetOf(surfaces, scene.target ?? null,
                            recordingOf(context), layer) ?? target : target });
                }
            }
        }
        // A dump or a probe addresses a frame's draws by number to find a
        // specific painter or a specific moment; joining two of them into
        // one would take away exactly the resolution that mode exists for.
        // The picture is identical either way, so only the diagnostic loses
        // anything, and only while it is asked for.
        if (!dumpDraws && !memory)
        {
            joinLastDraw(recording);
        }
        // What the draw wrote is the device's from here: what the program
        // stores into those buffers next reaches it after this draw.
        if (memory?.writes)
        {
            void flush(context, surfaces, null);
        }
    };

    /**
     * The complete texture a unit has bound for the target a fragment program's instruction names,
     * enabled or not. An incomplete one samples (0, 0, 0, 1) in a fragment program, as in a GLSL
     * one (ARB_fragment_program issue 23).
     *
     * @param {import('./pipeline.js').Scene} scene
     * @param {{ unit: number, cube: boolean, rectangle: boolean }} sample
     * @returns {import('./objects.js').TextureObject | null}
     */
    const boundToUnit = (scene, sample)=>{
        const held = scene.boundTextures[sample.unit];
        const texture = sample.cube ? held?.cube : sample.rectangle ? held?.rectangle : held?.twoD;
        return texture && isTextureComplete(texture) ? texture : null;
    };

    /**
     * The texture unit one binding reads: a GLSL sampler's uniform's, the
     * unit a fragment program's instruction named, or on the fixed path the
     * enabled unit at that position.
     *
     * @param {import('./pipeline.js').Scene} scene @param {any} executable
     * @param {{ binding: number, unit?: number, sampler?: number }} entry
     * @param {boolean} programFragment
     * @returns {number}
     */
    const unitOf = (scene, executable, entry, programFragment)=>{
        if (entry.sampler !== undefined && executable)
        {
            const sampler = executable.linked.samplers[entry.sampler];
            return executable.ints[sampler.leaf.offset + sampler.element];
        }
        if (programFragment)
        {
            return entry.unit ?? 0;
        }
        return scene.units[samplerIndex(entry.binding)]?.index ?? 0;
    };

    /** Which of a unit's bindings each sampler reads, by the sampler's own record: its name is
     * put together of its type's. @type {WeakMap<object, string | undefined>} */
    const boundTargets = new WeakMap();
    /** @param {Parameters<typeof samplerTypeOf>[0]} sampler */
    const boundTargetOf = sampler=>{
        if (!boundTargets.has(sampler))
        {
            const type = samplerTypeOf(sampler);
            boundTargets.set(sampler, BOUND_TARGETS[
                `${type.dim}${type.ms ? 'MS' : ''}${type.array ? 'Array' : ''}`]);
        }
        return boundTargets.get(sampler);
    };

    /**
     * The complete texture a GLSL program's sampler reads: what its uniform's unit has bound for
     * the sampler's target.
     *
     * @param {import('./pipeline.js').Scene} scene @param {any} executable @param {number} index
     * @returns {import('./objects.js').TextureObject | null}
     */
    const boundToSampler = (scene, executable, index)=>{
        const sampler = executable.linked.samplers[index];
        const unit = executable.ints[sampler.leaf.offset + sampler.element];
        const held = /** @type {Record<string, any> | undefined} */ (scene.boundTextures[unit]);
        const target = boundTargetOf(sampler);
        const texture = target ? held?.[target] : null;
        return texture && isTextureComplete(texture) ? texture : null;
    };

    /**
     * The buffers a draw's uniform blocks read, at the ranges bound to their binding points
     * (glUniformBlockBinding). A block with no buffer there, or past its end, reads zeros: the
     * specification leaves both undefined.
     *
     * @param {import('./pipeline.js').Scene} scene @param {any} executable
     * @param {number[]} blocks @param {Recording} recording
     * @param {UniformBlockBinding[]} [into]  the list and its records, filled again
     * @returns {UniformBlockBinding[]}
     */
    const uniformBlocksFor = (scene, executable, blocks, recording, into = [])=>{
        cutTo(into, blocks.length);
        for (let k = 0; k < blocks.length; k++)
        {
            const index = blocks[k];
            const block = executable.linked.blocks[index];
            const point = executable.blockBindings?.[index] ?? block.binding;
            const bound = scene.uniformBuffers?.[point] ?? null;
            const size = Math.max(16, Math.ceil(block.size / 16) * 16);
            const backing = bound ? bufferFor(bound.buffer) : null;
            const reads = backing && bound && bound.offset + size <= backing.gpu.size;
            if (reads)
            {
                backing.reads.note(recording.id, bound.offset, bound.offset + size);
            }
            else
            {
                diverge(`uniform block '${block.name}' was read ${bound
                    ? 'past the end of the buffer bound to it' : 'with no buffer bound to its'
                        + ` binding point ${point}`}, and read zeros there`);
            }
            putBlock(into, k, GLSL_BLOCK_BINDING + index,
                reads ? backing.gpu.gpu : zeroBlock(size), reads ? bound.offset : 0, size);
        }
        return into;
    };

    /** The blocks of the draw being recorded (`uniformBlocksFor`), copied into its command. */
    const blocksNow = /** @type {UniformBlockBinding[]} */ ([]);
    /** A list's length, set only where it is another: set at all, its room is made anew.
     * @param {any[]} list @param {number} length */
    const cutTo = (list, length)=>{
        if (list.length > length)
        {
            list.length = length;
        }
    };

    /**
     * @param {UniformBlockBinding[]} into @param {number} k @param {number} binding
     * @param {any} buffer @param {number} offset @param {number} size
     */
    const putBlock = (into, k, binding, buffer, offset, size)=>{
        const one = into[k] ??= { binding, resource: { buffer, offset, size } };
        one.binding = binding;
        one.resource.buffer = buffer;
        one.resource.offset = offset;
        one.resource.size = size;
    };

    /** A command's own copy of a draw's blocks. @param {any} command
     * @param {readonly UniformBlockBinding[]} blocks @returns {readonly UniformBlockBinding[]} */
    const ownBlocks = (command, blocks)=>{
        if (blocks.length === 0)
        {
            return NO_BLOCKS;
        }
        cutTo(command.ownBlocks, blocks.length);
        for (let k = 0; k < blocks.length; k++)
        {
            const { binding, resource } = blocks[k];
            putBlock(command.ownBlocks, k, binding, resource.buffer, resource.offset,
                resource.size);
        }
        return command.ownBlocks;
    };

    /** A buffer of zeros as large as the largest block asked for. @type {any} */
    let zeros = null;
    /** @param {number} size */
    const zeroBlock = size=>{
        if (!zeros || zeros.size < size)
        {
            zeros = backend.createDynamicBuffer({ size: Math.max(size, 256),
                usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST, label: 'gl-zero-block' });
        }
        return zeros.gpu;
    };

    /** Which constant the RGB component needs. @param {number} factor */
    const constantKind = factor=>factor === GL.CONSTANT_COLOR
        || factor === GL.ONE_MINUS_CONSTANT_COLOR
        ? 1 : factor === GL.CONSTANT_ALPHA || factor === GL.ONE_MINUS_CONSTANT_ALPHA ? 2 : 0;

    /**
     * WebGPU has a single pass constant. Only RGB can require that its RGB
     * channels hold GL's alpha. Both kinds use the same alpha component.
     * MIN and MAX ignore their factors.
     *
     * @param {import('./pipeline.js').SceneBlend} blend @param {number} mask
     */
    const constantNeeds = (blend, mask)=>{
        let needs = 0;
        if ((mask & 7) && blend.equation !== GL.MIN && blend.equation !== GL.MAX)
        {
            needs = constantKind(blend.src) | constantKind(blend.dst);
        }
        if ((mask & 8) && blend.equationAlpha !== GL.MIN && blend.equationAlpha !== GL.MAX
            && (constantKind(blend.srcAlpha ?? blend.src)
                || constantKind(blend.dstAlpha ?? blend.dst)))
        {
            needs |= 4;
        }
        return needs;
    };

    /**
     * Use the same GL slots as targetsOf, skipping disabled and missing targets.
     *
     * @param {import('./pipeline.js').Scene} scene @param {DrawTarget} target
     * @returns {{ r: number, g: number, b: number, a: number } | null}
     */
    const blendConstantOf = (scene, target)=>{
        const { blend, perBuffer } = scene;
        if (!blend)
        {
            return null;
        }
        let needs = 0;
        if (target.flipped && perBuffer)
        {
            for (let k = 0; k < target.formats.length; k++)
            {
                const format = target.formats[k];
                if (perBuffer.blend[k] && format && !INTEGER_FORMAT.test(format))
                {
                    needs |= constantNeeds(perBuffer.functions?.[k] ?? blend,
                        perBuffer.masks[k] & target.masks[k]);
                }
            }
        }
        else
        {
            needs = constantNeeds(blend, 0xf);
        }
        if (!needs)
        {
            return null;
        }
        const colours = needs & 1;
        const alphas = needs & 2;
        if (colours && alphas)
        {
            diverge('a blend read both the constant colour and the constant alpha: WebGPU has'
                + ' one constant, and the colour was used for both');
        }
        const [r, g, b, a] = scene.blendColor ?? NO_BLEND_COLOUR;
        return colours || !alphas ? { r, g, b, a } : { r: a, g: a, b: a, a };
    };

    /**
     * What a plan's block was last filled from: the block, the program's values, the matrices
     * and what each draw gives of its own (`gathered`). A record a plan, filled again.
     *
     * @typedef {{ id: number, version: number, matricesOnly: boolean, ranged: boolean,
     *     matrices: object | null, matrixVersion: number, gathered: Float64Array, count: number,
     *     block: UniformSlot | null }} GlslBlock
     */
    /** @type {WeakMap<object, GlslBlock>} */
    const glslBlocks = new WeakMap();
    /** @param {import('./glsl-wgsl.js').BlockPlan} plan @returns {GlslBlock} */
    const newGlslBlock = plan=>({ id: -1, version: -1,
        matricesOnly: plan.state.every(s=>MATRIX_ONLY.test(s.name)),
        ranged: plan.state.some(s=>s.name === 'gl_DepthRange'),
        matrices: null, matrixVersion: 0,
        gathered: new Float64Array(plan.attribs.length * 4 + 6), count: 0, block: null });
    /** What the draw at hand gives of its own, filled again by each. */
    let gathering = new Float64Array(70);

    /**
     * Fills `gathering` with what a stage's block takes from the draw itself: each attribute
     * without an array, four values, then the draw's numbers and the depth range where read.
     *
     * @param {import('./glsl-wgsl.js').BlockPlan} plan @param {boolean} ranged
     * @param {import('./pipeline.js').Scene} scene @param {number} idBias
     * @returns {number} how many values
     */
    const gather = (plan, ranged, scene, idBias)=>{
        const most = plan.attribs.length * 4 + 6;
        if (gathering.length < most)
        {
            gathering = new Float64Array(most);
        }
        let at = 0;
        for (let k = 0; k < plan.attribs.length; k++, at += 4)
        {
            gatherCurrent(scene, plan.attribs[k], at);
        }
        if (plan.idBias !== undefined)
        {
            gathering[at++] = idBias;
            gathering[at++] = drawNumbers.baseVertex;
            gathering[at++] = drawNumbers.baseInstance;
            gathering[at++] = drawNumbers.drawID;
        }
        if (ranged)
        {
            gathering[at++] = scene.depthRange[0];
            gathering[at++] = scene.depthRange[1];
        }
        return at;
    };

    /** Whether `gathering` holds what a block was filled from. @param {GlslBlock} kept
     * @param {number} count */
    const gatheredSame = (kept, count)=>{
        if (kept.count !== count)
        {
            return false;
        }
        for (let k = 0; k < count; k++)
        {
            if (kept.gathered[k] !== gathering[k])
            {
                return false;
            }
        }
        return true;
    };

    /**
     * A GLSL stage's uniform block: the program's uniform values, the state uniforms it reads
     * and what the draw gives of its own (`gather`), kept per plan while all of them stay.
     *
     * @param {UniformRecording} arena
     * @param {import('./glsl-wgsl.js').BlockPlan} plan @param {any} executable
     * @param {import('./pipeline.js').Scene} scene @param {Float64Array} mvp
     * @param {number} [idBias]  what gl_VertexID adds to the device's vertex number
     */
    const glslUniforms = (arena, plan, executable, scene, mvp, idBias = 0)=>{
        let kept = glslBlocks.get(plan);
        if (!kept)
        {
            kept = newGlslBlock(plan);
            glslBlocks.set(plan, kept);
        }
        const count = gather(plan, kept.ranged, scene, idBias);
        if (kept.block && kept.id === executable.id && kept.version === executable.version
            && kept.matricesOnly && (plan.state.length === 0 || kept.matrices === scene.matrices
                && kept.matrixVersion === scene.matrices.version)
            && gatheredSame(kept, count) && arena.reuse(kept.block))
        {
            stats.glslUniformsReused++;
            return kept.block;
        }
        stats.glslUniformsBuilt++;
        const slot = arena.reserve(plan.words, kept.block);
        // Written where the slot lies in its page, rather than through views made for it.
        const { floats, words } = slot.page;
        const base = slot.at >>> 2;
        const store = executable.words;
        const copies = plan.copies;
        for (let k = 0; k < copies.length; k += 3)
        {
            const from = copies[k];
            const into = base + copies[k + 1];
            const length = copies[k + 2];
            for (let i = 0; i < length; i++)
            {
                words[into + i] = store[from + i];
            }
        }
        for (let k = 0; k < plan.state.length; k++)
        {
            packState(plan.state[k].name, /** @type {any} */ (scene), mvp, floats,
                base + plan.state[k].offset);
        }
        for (let k = 0; k < plan.attribs.length; k++)
        {
            // Signed and unsigned inputs carry the same low 32 bits.
            const block = plan.attribs[k].integer ? words : floats;
            const into = base + plan.attribs[k].offset;
            for (let i = 0; i < 4; i++)
            {
                block[into + i] = gathering[k * 4 + i];
            }
        }
        if (plan.idBias !== undefined)
        {
            for (let i = 0; i < 4; i++)
            {
                words[base + plan.idBias + i] = gathering[plan.attribs.length * 4 + i];
            }
        }
        kept.id = executable.id;
        kept.version = executable.version;
        kept.matrices = scene.matrices;
        kept.matrixVersion = scene.matrices.version;
        for (let k = 0; k < count; k++)
        {
            kept.gathered[k] = gathering[k];
        }
        kept.count = count;
        kept.block = slot;
        return slot;
    };

    /**
     * An attribute's current value into `gathering` at `at`: a generic one's, or a conventional
     * attribute's current colour, normal, coordinates or fog coordinate.
     *
     * @param {import('./pipeline.js').Scene} scene
     * @param {{ location: number, builtin: string | null }} attrib @param {number} at
     */
    const gatherCurrent = (scene, attrib, at)=>{
        const { current } = scene;
        const { builtin } = attrib;
        const value = builtin === null ? scene.genericAttribs[attrib.location]
            : builtin === 'gl_Color' ? current.color
                : builtin === 'gl_SecondaryColor' ? current.secondary
                    : builtin === 'gl_Normal' ? current.normal : builtin === 'gl_FogCoord' ? null
                        : current.texCoords[builtin.charCodeAt('gl_MultiTexCoord'.length) - 48];
        gathering[at] = value ? value[0] : builtin === 'gl_FogCoord' ? current.fogCoord[0] : 0;
        gathering[at + 1] = value ? value[1] : 0;
        gathering[at + 2] = value ? value[2] : 0;
        gathering[at + 3] = builtin === 'gl_Normal' ? 0 : value ? value[3] : 1;
    };

    /**
     * The views a framebuffer object draws into, as a target: one for each
     * draw buffer and its depth-stencil attachment, kept while the object
     * and the GPU copies of what it holds stay the same; one target a layer
     * of a layered framebuffer (3.2).
     *
     * @type {WeakMap<object, Map<number, { version: number, records: any[],
     *     target: DrawTarget }>>}
     */
    const fboTargets = new WeakMap();

    /**
     * How many layers a framebuffer draws into: the fewest of its layered
     * attachments', or none when it is not layered (or is the window).
     *
     * @param {{ fbo: any } | null} bound
     * @returns {number}
     */
    const layersOf = bound=>{
        if (!bound)
        {
            return 0;
        }
        let fewest = Infinity;
        for (const attachment of bound.fbo.attachments.values())
        {
            if (attachment.kind === 'texture' && attachment.layered)
            {
                fewest = Math.min(fewest, attachmentLayers(attachment));
            }
        }
        return fewest === Infinity ? 0 : Math.max(1, fewest);
    };

    /**
     * @param {DrawableSurfaces} surfaces
     * @param {{ fbo: any, width: number, height: number } | null} bound
     * @param {Recording} recording
     * @param {number} [layer]  of a layered framebuffer, the one drawn into
     * @returns {DrawTarget | null}
     */
    const targetOf = (surfaces, bound, recording, layer = 0)=>(bound
        ? objectTargetOf(bound, recording, layer) : surfaces.target);

    /** @param {import('./objects.js').FramebufferObject} fbo @param {number} buffer */
    const attachmentOf = (fbo, buffer)=>(buffer === GL.NONE ? undefined
        : fbo.attachments.get(buffer));

    /** @param {import('./objects.js').FramebufferObject} fbo */
    const depthOf = fbo=>fbo.attachments.get(GL.DEPTH_ATTACHMENT)
        ?? fbo.attachments.get(GL.STENCIL_ATTACHMENT);

    /**
     * The view an attachment is drawn into, of a layered one the layer's.
     *
     * @param {any} attachment @param {boolean} depth @param {Recording} recording
     * @param {number} layer
     */
    const viewOf = (attachment, depth, recording, layer)=>(attachment
        ? attachmentView(attachment.layered && layer > 0 ? { ...attachment, face: layer }
            : attachment, recording, depth) : null);

    /**
     * Whether an object draws into the views a target of it was made of: each colour buffer's,
     * then the depth's. Every draw asks, so nothing is made here.
     *
     * @param {readonly any[]} records @param {import('./objects.js').FramebufferObject} fbo
     * @param {Recording} recording @param {number} layer
     */
    const sameViews = (records, fbo, recording, layer)=>{
        const count = fbo.drawBuffers.length;
        for (let k = 0; k < count; k++)
        {
            if (viewOf(attachmentOf(fbo, fbo.drawBuffers[k]), false, recording, layer)
                !== records[k])
            {
                return false;
            }
        }
        return viewOf(depthOf(fbo), true, recording, layer) === records[count];
    };

    /**
     * `targetOf` a framebuffer object: the target kept, or made where what it draws into
     * changed.
     *
     * @param {{ fbo: import('./objects.js').FramebufferObject, width: number,
     *     height: number }} bound
     * @param {Recording} recording @param {number} layer
     * @returns {DrawTarget | null}
     */
    const objectTargetOf = (bound, recording, layer)=>{
        const fbo = bound.fbo;
        let layers = fboTargets.get(fbo);
        const cached = layers?.get(layer);
        if (cached && cached.version === fbo.version
            && sameViews(cached.records, fbo, recording, layer))
        {
            return cached.target;
        }
        if (!layers)
        {
            layers = new Map();
            fboTargets.set(fbo, layers);
        }
        const made = makeObjectTarget(bound, recording, layer);
        if (made)
        {
            layers.set(layer, made);
        }
        return made?.target ?? null;
    };

    /**
     * A framebuffer object's target and the views it is of; null where nothing is drawn into.
     * Apart, as its closures would make a scope at every draw.
     *
     * @param {{ fbo: import('./objects.js').FramebufferObject, width: number,
     *     height: number }} bound
     * @param {Recording} recording @param {number} layer
     * @returns {{ version: number, records: any[], target: DrawTarget } | null}
     */
    const makeObjectTarget = (bound, recording, layer)=>{
        const fbo = bound.fbo;
        const views = fbo.drawBuffers.map((/** @type {number} */ buffer)=>
            viewOf(attachmentOf(fbo, buffer), false, recording, layer));
        const depthAttachment = depthOf(fbo);
        const depth = viewOf(depthAttachment, true, recording, layer);
        const records = [...views, depth];
        while (views.length > 1 && views[views.length - 1] === null)
        {
            views.pop();
        }
        if (views.every((/** @type {any} */ v)=>v === null) && !depth)
        {
            return null;
        }
        /** @type {Set<object>} */
        const attached = new Set();
        for (const attachment of fbo.attachments.values())
        {
            if (attachment.kind === 'texture')
            {
                attached.add(attachment.texture);
            }
        }
        /** @type {DrawTarget} */
        const target = {
            key: `fbo${fbo.name}.${fbo.version}${layer > 0 ? `.l${layer}` : ''}`,
            width: bound.width, height: bound.height, flipped: true,
            colours: views,
            formats: views.map((/** @type {any} */ v)=>(v ? v.format ?? TEXTURE_FORMAT : '')),
            masks: fbo.drawBuffers.slice(0, views.length).map((/** @type {number} */ buffer)=>{
                const attachment = fbo.attachments.get(buffer);
                const image = attachment ? attachmentImage(attachment) : null;
                const base = image ? baseFormatOfImage(attachment) : GL.RGBA;
                return HAS_ALPHA.has(base) ? 0xf : 0x7;
            }),
            depth, depthFormat: depth ? depth.format ?? DEPTH_FORMAT : '', attached,
            depthTexture: depthAttachment?.kind === 'texture' ? depthAttachment.texture : null,
        };
        return { version: fbo.version, records, target };
    };

    /** @param {any} attachment @returns {number} */
    const baseFormatOfImage = attachment=>{
        if (attachment.kind === 'texture')
        {
            return attachment.texture.levels.get(attachedLevelKey(attachment))
                ?.baseFormat ?? GL.RGBA;
        }
        const format = attachment.renderbuffer.internalFormat;
        return format === GL.RGB || format === GL.RGB8 || format === GL.RGB565
            || format === GL.RGB16 ? GL.RGB : GL.RGBA;
    };

    /** The renderbuffer formats of depth or stencil `sizedFormatOf` has no entry for. */
    /** @type {ReadonlySet<number>} */
    const DEPTH_RENDERBUFFER_FORMATS = new Set([GL.STENCIL_INDEX, 0x8d46, 0x8d47, 0x8d48, 0x8d49]);

    /** A renderbuffer's GPU surface, made again when its storage is. */
    /** @type {WeakMap<object, { version: number, surface: any }>} */
    const renderbufferSurfaces = new WeakMap();

    /**
     * The view one attachment is drawn into: a texture level's, or a
     * renderbuffer's surface. A texture level drawn into is the device's
     * from then on, as a level copied from the framebuffer is: when the
     * texture is made again in another shape, it is carried over rather than
     * uploaded blank.
     *
     * @param {any} attachment @param {Recording} recording @param {boolean} depth
     * @returns {any}
     */
    const attachmentView = (attachment, recording, depth)=>{
        if (attachment.kind === 'renderbuffer')
        {
            return renderbufferSurface(attachment.renderbuffer, depth);
        }
        return levelView(attachment.texture, attachment.level, attachment.face, recording);
    };

    /** Its surface goes back: deleted, or given other storage.
     * @param {import('./objects.js').RenderbufferObject} rb */
    const renderbufferGone = rb=>{
        const made = renderbufferSurfaces.get(rb);
        if (made)
        {
            renderbufferSurfaces.delete(rb);
            backend.releaseSurface(made.surface);
        }
    };

    /**
     * A renderbuffer's surface, made again when its storage is. A colour one
     * is a copy's source and destination too (glCopyImageSubData).
     *
     * @param {import('./objects.js').RenderbufferObject} rb @param {boolean} depth
     * @returns {any}
     */
    const renderbufferSurface = (rb, depth)=>{
        let made = renderbufferSurfaces.get(rb);
        if (!made || made.version !== rb.version)
        {
            renderbufferGone(rb);
            made = {
                version: rb.version,
                surface: backend.createSurface({
                    width: Math.max(1, rb.width), height: Math.max(1, rb.height),
                    format: depth ? DEPTH_FORMAT : TEXTURE_FORMAT,
                    label: `gl-renderbuffer:${rb.name}`,
                    usage: depth ? TextureUsage.RENDER_ATTACHMENT
                        : TextureUsage.RENDER_ATTACHMENT | TextureUsage.TEXTURE_BINDING
                            | TextureUsage.COPY_SRC | TextureUsage.COPY_DST,
                }),
            };
            renderbufferSurfaces.set(rb, made);
        }
        return made.surface;
    };

    /**
     * One side of a copy between images as the device holds it: the surface,
     * its format, and where in it the image's box begins; null where the
     * device does not hold it as plain texels (a depth or stencil image,
     * whose formats a device copy refuses; a level past the copy's chain).
     *
     * @param {CopiedImage} image @param {Recording} recording
     * @returns {{ texture: any, format: string, internal: number, converted: boolean,
     *     oneArray: boolean, bytes: number, blocks: boolean } | null}
     */
    const copiedSide = (image, recording)=>{
        if (image.renderbuffer)
        {
            const rb = image.renderbuffer;
            const sized = sizedFormatOf(rb.internalFormat);
            if (sized?.kind === 'depth' || sized?.kind === 'stencil'
                || DEPTH_RENDERBUFFER_FORMATS.has(rb.internalFormat))
            {
                return null;
            }
            return { texture: renderbufferSurface(rb, false).texture, format: TEXTURE_FORMAT,
                internal: rb.internalFormat,
                converted: rb.internalFormat !== GL.RGBA8 && rb.internalFormat !== GL.RGBA,
                oneArray: false, bytes: 4, blocks: false };
        }
        const texture = /** @type {import('./objects.js').TextureObject} */ (image.texture);
        const level = texture.levels.get(levelKey(image.level));
        const held = textureFor(texture, recording);
        if (!level || image.level >= held.levels || held.storage?.depth
            || held.format === DEPTH_FORMAT)
        {
            return null;
        }
        const blocks = blockSide(held.format) > 1;
        return { texture: held.gpu.texture, format: held.format,
            internal: level.internalFormat,
            // A legacy level lives as eight-bit RGBA whatever its format, or
            // as the blocks it was given.
            converted: held.storage ? held.storage.conversion !== null
                : !blocks && level.internalFormat !== GL.RGBA8,
            oneArray: texture.target === TEX.TEXTURE_1D_ARRAY,
            // A block's bytes, which the format table does not give.
            bytes: blocks ? (/^bc[14]-/.test(held.format) ? 8 : 16) : held.storage?.bytes ?? 4,
            blocks };
    };

    /**
     * glCopyImageSubData on the device: the box copied between the two
     * surfaces where both hold their images as their own bits -- neither
     * converted on its way up (a 16-bit normalised level kept as half floats
     * holds other bits than its own) -- texel for texel or block for block:
     * surface to surface in one format, through a buffer across two.
     * Anything else (blocks into texels, a 1D array's layers into rows) is
     * the processor's copy, uploaded.
     *
     * @param {object} context
     * @param {CopiedImage} from @param {CopiedImage} into
     * @param {{ width: number, height: number, depth: number }} size
     * @returns {boolean} whether the device copies it
     */
    const copyImage = (context, from, into, size)=>{
        if (!recordingInto(context))
        {
            return false;
        }
        const recording = recordingOf(context);
        const source = copiedSide(from, recording);
        const target = source && copiedSide(into, recording);
        if (!source || !target || source.oneArray !== target.oneArray)
        {
            return false;
        }
        const same = source.format === target.format;
        if (((source.converted || target.converted) && source.internal !== target.internal)
            || source.bytes !== target.bytes || source.blocks !== target.blocks)
        {
            return false;
        }
        // A compressed surface's levels are whole blocks: a box at a level's
        // edge reaches the block's edge.
        const block = blockSide(source.format);
        const round = (/** @type {number} */ extent)=>wholeBlocks(extent, block);
        // A 1D array's layer is its y.
        const corner = (/** @type {CopiedImage} */ image,
            /** @type {boolean} */ oneArray)=>(oneArray ? { x: image.x, y: 0, z: image.y }
            : { x: image.x, y: image.y, z: image.z });
        recording.commands.push({
            kind: same ? 'image' : 'reinterpret',
            bytes: source.bytes,
            from: { texture: source.texture, mipLevel: from.level,
                origin: corner(from, source.oneArray) },
            to: { texture: target.texture, mipLevel: into.level,
                origin: corner(into, target.oneArray) },
            size: source.oneArray
                ? { width: size.width, height: 1, depthOrArrayLayers: size.height }
                : { width: round(size.width), height: round(size.height),
                    depthOrArrayLayers: size.depth },
        });
        stats.imageCopies++;
        // What the device holds of the levels written is the device's from
        // now on: made again in another shape, they are carried over.
        const written = into.texture;
        if (written)
        {
            const cube = written.target === GL.TEXTURE_CUBE_MAP;
            for (let face = cube ? into.z : 0; face < (cube ? into.z + size.depth : 1); face++)
            {
                const level = written.levels.get(levelKey(into.level, face));
                const copy = written.copy;
                if (level && copy)
                {
                    settle(level, copy, into.level, face);
                }
            }
        }
        return true;
    };

    /**
     * A texture level as a target and a source: a view of it alone.
     *
     * @param {import('./objects.js').TextureObject} texture
     * @param {number} level @param {number} face @param {Recording} recording
     * @returns {any}
     */
    const levelView = (texture, level, face, recording)=>{
        if (texture.view)
        {
            // A view's level is its root's, at the root's level and layer.
            const at = rootKeyOf(texture.target, texture.view, levelKey(level, face));
            const rootLevel = (at?.key ?? 0) % FACE_STRIDE;
            const rootFace = at?.slice ? at.slice.from
                : ((at?.key ?? 0) - rootLevel) / FACE_STRIDE;
            return levelView(texture.view.root, rootLevel, rootFace, recording);
        }
        const key = levelKey(level, face);
        // An array's layer is named where a cube's face is; its level is one.
        const layered = texture.target === TEX.TEXTURE_2D_ARRAY
            || texture.target === GL.TEXTURE_2D_MULTISAMPLE_ARRAY
            || texture.target === TEX.TEXTURE_1D_ARRAY
            || texture.target === TEX.TEXTURE_CUBE_MAP_ARRAY;
        const image = texture.levels.get(layered ? levelKey(level) : key);
        // Extrapolating level 0 for an isolated mip can cost hundreds of MiB.
        const copy = hasBase(texture) ? textureFor(texture, recording) : null;
        const past = !!image && !holdsLevel(texture, copy, image, level);
        if (past && !image.home?.copy.standalone && !rendersInto(image))
        {
            lose(`a level of ${image.sized?.name ?? 'blocks'} past its texture's chain was drawn`
                + ' into: a draw renders into no level of that form, and the level keeps what'
                + ' it held');
        }
        const own = past
            ? ownSurfaceOf(texture, image, layered ? levelKey(level) : key, recording) : null;
        if (own && !copy)
        {
            // When the base returns, even a matching old copy needs this draw carried in.
            replaceCopy(texture);
        }
        const textureRecord = own ?? copy ?? textureFor(texture, recording);
        if (image)
        {
            settle(image, textureRecord, own ? 0 : level, own || layered ? 0 : face);
        }
        if (own)
        {
            level = 0;
            face = layered ? face : 0;
        }
        let view = textureRecord.views.get(own ? face : key);
        if (!view)
        {
            view = {
                texture: textureRecord.gpu.texture,
                view: textureRecord.gpu.texture.createView({
                    label: `gl-texture:${texture.name}:${key}`,
                    dimension: '2d',
                    baseMipLevel: level,
                    mipLevelCount: 1,
                    baseArrayLayer: face,
                    arrayLayerCount: 1,
                }),
                width: image?.width ?? 1,
                height: texture.target === TEX.TEXTURE_1D_ARRAY ? 1 : image?.height ?? 1,
                format: textureRecord.format,
                label: `gl-texture:${texture.name}:${key}`,
            };
            textureRecord.views.set(own ? face : key, view);
        }
        return view;
    };

    /**
     * A level's surface of its own, a target its copy's chain does not hold, made once.
     * Each use takes the level as it is: carried from a home elsewhere, or from this side's
     * bytes where the device holds it nowhere, the writes since over it. A level of a form
     * no draw renders into gets one left empty (`rendersInto`).
     *
     * @param {import('./objects.js').TextureObject} texture
     * @param {import('./objects.js').TextureLevel} image @param {number} key
     * @param {Recording} recording @returns {TextureRecord}
     */
    const ownSurfaceOf = (texture, image, key, recording)=>{
        const { rows, layers } = extentOf(texture, image);
        const home = image.home;
        let own = home?.copy.standalone ? home.copy : undefined;
        if (!own)
        {
            const storage = image.sized ? storageFor(image.sized, false) : null;
            const format = storage?.format ?? TEXTURE_FORMAT;
            own = textureSpares.take().fill(backend.createSurface({ width: image.width,
                height: rows, format, layers, dimension: layers > 1 ? '2d-array' : undefined,
                label: `gl-texture:${texture.name}:own:${key}`, asked: askedOf(image),
                usage: TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST
                    | TextureUsage.COPY_SRC | TextureUsage.RENDER_ATTACHMENT }),
            image.width, rows, 1, false, format);
            own.standalone = true;
            own.storage = storage ?? undefined;
            own.kind = storage && storage.sampleType !== 'float' ? 'u' : 'f';
        }
        if (!rendersInto(image))
        {
            return own;
        }
        // The writes to apply: those since the level went to the device, or all of it.
        let rect = texture.dirty.has(key)
            ? /** @type {import('./objects.js').DirtyRect[] | null} */ (texture.dirty.get(key))
            : undefined;
        if (!home)
        {
            rect = null;
        }
        else if (home.texture !== own.gpu.texture
            && !carryHome(image, own, 0, 0, recording, rows, layers))
        {
            lose(`a level the device holds alone in ${home.format} was drawn into past its`
                + ` texture's chain, in ${own.format}: it is drawn over what this side holds`
                + ' of it');
            releaseHome(image);
            rect = null;
        }
        if (rect === undefined)
        {
            return own;
        }
        texture.dirty.delete(key);
        if (own.storage && image.sized)
        {
            const { sized } = image;
            const bytes = deviceBytes(image.data ?? blankStorage(sized, image.width,
                image.height, image.depth ?? 1), sized, own.storage, image.width, image.height,
            image.depth ?? 1);
            if (!bytes)
            {
                lose(`a ${sized.name} level could not be decoded for the device`);
                return own;
            }
            uploadSizedAreas(recording, true, own.gpu.texture, own.format, 0, 0, image, bytes,
                rect, texture.target === TEX.TEXTURE_1D_ARRAY ? 1 : layers,
                texture.target === TEX.TEXTURE_1D_ARRAY);
            return own;
        }
        const texelsWait = spilledTexels.names.get(image);
        const blocksWait = spilledBlocks.names.get(image);
        if (texelsWait === undefined && blocksWait === undefined)
        {
            uploadHeld(own, recording, true, image, rect, 0, 0);
            return own;
        }
        uploadWaiting(own, recording, true, image, rect, 0, 0, blocksWait, texelsWait);
        return own;
    };
    /**
     * Whether a draw renders into a level of its own form: not blocks, a depth or a format
     * the device does not render.
     *
     * @param {import('./objects.js').TextureLevel} image
     */
    const rendersInto = image=>{
        const storage = image.sized ? storageFor(image.sized, false) : null;
        return !image.compressed && !(storage && (!storage.renderable || storage.depth));
    };

    /** The one list a packed draw names its vertices in. @type {{ gpu: any, offset: number }[]} */
    const packedSlots = [{ gpu: null, offset: 0 }];
    /**
     * Draws `count` vertices of the canonical layout, on the processor's side in `source`.
     *
     * @param {object} context
     * @param {() => import('./pipeline.js').Scene} scene  built when the draw is recorded
     * @param {number} mode
     * @param {Uint8Array[] | ((bytes: Uint8Array) => void)} source @param {number} count
     */
    const drawCanonical = (context, scene, mode, source, count)=>{
        const expanded = count > 0 ? expandIndices(mode, null, count) : NO_ORDER;
        if (expanded?.length === 0)
        {
            // A fan, a strip or a polygon too short for a triangle draws nothing.
            return;
        }
        recordingInto(context);
        scratchVertices.put(count * CANONICAL_STRIDE, source, packedSlots[0]);
        const indices = expanded
            ? boundIndices(scratchIndices.writeNow(expanded), 'uint32', expanded.length) : null;
        record(context, scene(), CANONICAL_LAYOUT, packedSlots, indices,
            expanded ? expanded.length : count, 0, 0, topologyOf(mode));
    };

    /**
     * Draws vertices assembled on the processor, packed into the canonical
     * layout.
     *
     * @param {object} context
     * @param {() => import('./pipeline.js').Scene} scene  built when the draw is recorded
     * @param {number} mode
     * @param {readonly import('./pipeline.js').PipelineVertex[]} vertices
     */
    const drawAssembled = (context, scene, mode, vertices)=>{
        packedSample = dumpDraws ? vertices[0] : null;
        drawCanonical(context, scene, mode, bytes=>packVertices(vertices,
            new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)), vertices.length);
    };

    /**
     * Draws what glBegin and glEnd held, packed as the calls came (`immediate.js`).
     *
     * @param {object} context
     * @param {() => import('./pipeline.js').Scene} scene  built when the draw is recorded
     * @param {number} mode @param {Uint8Array[]} pieces @param {number} count
     */
    const drawImmediate = (context, scene, mode, pieces, count)=>{
        packedSample = null;
        if (dumpDraws && count > 0)
        {
            const [{ buffer, byteOffset }] = pieces;
            const at = new Float32Array(buffer, byteOffset, CANONICAL_STRIDE / 4);
            packedSample = { color: [at[4], at[5], at[6], at[7]],
                texCoords: [[at[16], at[17], at[18], at[19]]] };
        }
        drawCanonical(context, scene, mode, pieces, count);
    };

    /**
     * The `(min, max)` an index list reaches and its GPU-ready widened copy,
     * kept per index buffer object so a static mesh redrawn under several
     * lights -- the census found interaction draws sharing one mesh across
     * up to five -- is scanned once, not once per light. Only an index list
     * that lives in a bound `ELEMENT_ARRAY_BUFFER` is cacheable this way:
     * `buffer.version` (raised on every `glBufferDataARB`, `glBufferSubDataARB`
     * or write-back unmap) is what tells a rewritten buffer from the one
     * already scanned. An index list read from client memory, or one a seam
     * call already dereferenced into its own scratch bytes, carries no such
     * object and is scanned fresh every draw, the way it always was.
     *
     * @type {WeakMap<import('./objects.js').BufferObject, { version: number,
     *           type: number, offset: number, count: number,
     *           scanned: import('./gpu-layout.js').ScannedIndices }>}
     */
    const indexScanCache = new WeakMap();
    const SCANNED = new ScannedIndices();
    /**
     * @param {NonNullable<DrawRequest['indices']>} indices
     * @param {number} count
     * @returns {import('./gpu-layout.js').ScannedIndices}
     */
    const scannedIndicesFor = (indices, count)=>{
        if (!indices.buffer)
        {
            // Read by the draw and kept by none: the one answer, filled again.
            return scanIndices(/** @type {Uint8Array} */ (indices.bytes), indices.type, count,
                SCANNED, indices.from);
        }
        const cached = indexScanCache.get(indices.buffer);
        if (cached && cached.version === indices.buffer.version && cached.type === indices.type
            && cached.offset === indices.offset && cached.count === count)
        {
            stats.indexScansReused++;
            return cached.scanned;
        }
        stats.indexScansBuilt++;
        const scanned = scanIndices(/** @type {Uint8Array} */ (indices.bytes), indices.type,
            count, undefined, indices.from);
        indexScanCache.set(indices.buffer, {
            version: indices.buffer.version, type: indices.type, offset: indices.offset,
            count, scanned,
        });
        return scanned;
    };

    /**
     * Device buffers of kept ranges let go, for the next range of their size (`keptSize`): a
     * program whose indices move every frame lets go of as many ranges as it keeps, and a
     * buffer made for each was a device object and its closures every draw. One taken again
     * is renamed where a draw not yet submitted reads it.
     * @type {any[]}
     */
    const keptSpares = [];
    /**
     * The buffer a kept range is given: its length but for its low bits, an eighth more at
     * most, so that lists whose lengths differ every frame have one another's.
     * @param {number} length
     */
    const keptSize = length=>{
        const step = 1 << Math.max(2, 28 - Math.clz32(length - 1));
        return Math.ceil(length / step) * step;
    };
    let keptSpareBytes = 0;
    /**
     * The spare nearest to `size` from above, half as much again at most: lists whose lengths
     * move every frame would else leave each other's waiting, and a new one made beside them.
     *
     * @param {number} size
     */
    const spareKept = size=>{
        let best = -1;
        for (let index = keptSpares.length - 1; index >= 0; index--)
        {
            const held = keptSpares[index].size;
            if (held >= size && held <= size * 1.5
                && (best < 0 || held < keptSpares[best].size))
            {
                best = index;
            }
        }
        if (best < 0)
        {
            return null;
        }
        const buffer = keptSpares[best];
        keptSpares[best] = keptSpares[keptSpares.length - 1];
        keptSpares.pop();
        keptSpareBytes -= buffer.size;
        return buffer;
    };
    /** @param {import('./kept-ranges.js').KeptRange} entry */
    const letGoOfKept = entry=>{
        const buffer = entry.buffer;
        keptSpares.push(buffer);
        keptSpareBytes += buffer.size;
        while (keptSpareBytes > KEPT_SPARE_BYTES)
        {
            const oldest = keptSpares.shift();
            keptSpareBytes -= oldest.size;
            backend.releaseDynamicBuffer?.(oldest);
        }
        buffer.sparedIn = stats.frames;
    };
    /** Gives back the spares that waited `KEPT_SPARE_FRAMES` for none. */
    const releaseSpares = ()=>{
        // By their places: an iterator would make an object for each.
        let stay = 0;
        for (let index = 0; index < keptSpares.length; index++)
        {
            const buffer = keptSpares[index];
            if (stats.frames - buffer.sparedIn < KEPT_SPARE_FRAMES)
            {
                keptSpares[stay++] = buffer;
                continue;
            }
            keptSpareBytes -= buffer.size;
            backend.releaseDynamicBuffer?.(buffer);
        }
        keptSpares.length = stay;
    };

    /**
     * A kept range can change backing between draws. Write the current
     * binding into the draw's own slot before another draw can rename it.
     * @param {import('./kept-ranges.js').KeptRange} entry
     * @param {{ gpu: any, offset: number }} bound
     */
    const keptCopy = (entry, bound)=>{
        const bytes = entry.bytes;
        if (bytes)
        {
            try
            {
                if (!entry.buffer)
                {
                    const size = keptSize(entry.length);
                    entry.buffer = spareKept(size) ?? backend.createDynamicBuffer({
                        size,
                        usage: BufferUsage.VERTEX | BufferUsage.INDEX | BufferUsage.STORAGE
                            | BufferUsage.COPY_DST | CHECK_USAGE,
                        label: 'gl-kept-client-range', keep: false, gpuOnly: true });
                    entry.drop = letGoOfKept;
                }
                entry.buffer.replace(bytes, entry.at, entry.length);
            }
            catch (e){
                // Failed uploads must be retried even without a new client write.
                entry.stale = true;
                lackedRange();
                throw e;
            }
            entry.stale = false;
            stats.keptUploads++;
        }
        else
        {
            stats.keptReused++;
        }
        return boundKept(entry, bound);
    };
    /**
     * A kept range's copy bound; false where there is none of what it was last handed, which the
     * side that hands them is told of.
     *
     * @param {import('./kept-ranges.js').KeptRange} entry
     * @param {{ gpu: any, offset: number }} bound
     */
    const boundKept = (entry, bound)=>{
        if (!entry.buffer || entry.stale)
        {
            lackedRange();
            return false;
        }
        entry.buffer.markRead();
        bound.gpu = entry.buffer.gpu;
        bound.offset = 0;
        return true;
    };
    /** The frame a range was last found lacking in, said once for all of its draws. */
    let lackedIn = -1;
    const lackedRange = ()=>{
        if (lackedIn !== stats.frames)
        {
            lackedIn = stats.frames;
            stats.rangesLacked++;
            services.unkept?.();
        }
    };

    /**
     * A draw's kept client indices: the range taken where the call was handed it, or
     * bound from the copy kept, with the lowest and highest index it names.
     *
     * @param {DrawRequest} request
     * @returns {ReturnType<typeof indexBounds> | null}
     */
    const keptIndices = request=>{
        const indices = /** @type {NonNullable<DrawRequest['indices']>} */ (request.indices);
        const taken = indices.ring?.taken;
        if (taken)
        {
            return boundKept(taken, indicesNow) ? /** @type {any} */ (taken) : null;
        }
        const entry = /** @type {NonNullable<DrawRequest['keep']>} */ (request.keep)(
            indexKind(indices.type), indices.offset, indices.length ?? 0, indices.ring);
        return takeKept(entry, indices.type, request.count) ? /** @type {any} */ (entry) : null;
    };
    /**
     * A range of indices as `keep` answered it: copied where it was handed, with the bounds of
     * its indices, which last as long as the copy.
     *
     * @param {import('./kept-ranges.js').KeptRange} entry @param {number} type
     * @param {number} count
     */
    const takeKept = (entry, type, count)=>{
        if (entry.bytes)
        {
            indexBounds(entry.bytes, type, count, entry.at, /** @type {any} */ (entry));
        }
        return keptCopy(entry, indicesNow);
    };

    /** The vertices the draw being laid out reaches. */
    const rangeNow = { min: 0, max: 0 };

    /**
     * A range a dumped draw reads, to be checked against the GPU after the frame.
     *
     * @param {CheckedRange[]} checks @param {{ gpu: any, offset: number }} bound
     * @param {ByteSource} expected @param {string} name
     */
    const checkRange = (checks, bound, expected, name)=>{
        const size = Math.min(expected.length, CHECKED_BYTES);
        checks.push({ buffer: bound.gpu, offset: bound.offset, size, name,
            expected: blockHashes(expected.subarray(0, size)) });
        return bound;
    };

    /**
     * Whether a draw's vertices all lie in buffer objects unwritten for `STILL_FRAMES`: what its
     * indices reach is then only asked for to tell a write into those bytes from one beside
     * them, and "all of the buffer" is as right an answer, with nothing scanned.
     *
     * @param {DrawRequest} request @param {readonly import('./gpu-layout.js').DrawSlot[]} slots
     */
    const readsWhole = (request, slots)=>{
        if (!request.indices || request.lock || dumpDraws || slots.length === 0)
        {
            return false;
        }
        for (let k = 0; k < slots.length; k++)
        {
            const slot = slots[k];
            const object = slot.buffer !== 0 && slot.divisor === 0
                ? request.bufferObject(slot.buffer) : null;
            const held = object && !object.written ? backedRecord(object) : undefined;
            if (held === undefined || stats.frames - held.writtenIn < STILL_FRAMES)
            {
                return false;
            }
        }
        stats.rangesWhole++;
        return true;
    };

    const highest = new HighestIndices();
    /**
     * Whether a draw's indices name a vertex that starts past the end of a buffer object it is
     * read from.
     *
     * @param {DrawRequest} request @param {readonly import('./gpu-layout.js').DrawSlot[]} slots
     * @param {number} max  the highest vertex, where the indices were read
     * @param {boolean} whole  they were not
     */
    const indexPast = (request, slots, max, whole)=>{
        let most = Infinity;
        for (let k = 0; k < slots.length; k++)
        {
            const { buffer, divisor, base, stride } = slots[k];
            if (buffer !== 0 && divisor === 0 && stride > 0)
            {
                const { size } = /** @type {any} */ (request.bufferObject(buffer));
                most = Math.min(most, Math.ceil((size - base) / stride) - 1);
            }
        }
        if (!whole)
        {
            return max > most;
        }
        const { buffer, type, offset } = /** @type {NonNullable<DrawRequest['indices']>} */ (
            request.indices);
        const bytes = buffer?.data;
        const size = type === GL.UNSIGNED_INT ? 4 : type === GL.UNSIGNED_SHORT ? 2 : 1;
        return buffer !== null && bytes instanceof Uint8Array
            && highest.past(buffer, buffer.version, stats.frames, bytes, size, offset,
                request.count, most - (request.baseVertex ?? 0));
    };

    /**
     * Where a draw's slot is bound: instanced, a copy of client memory, or its buffer object.
     * @param {object} context @param {DrawRequest} request
     * @param {import('./gpu-layout.js').DrawSlot} slot
     * @param {number} from @param {number} index
     * @param {{ first: number, count: number, epoch: number } | null} lock
     * @param {number} instances @param {number} baseInstance @param {number} min
     * @param {number} max @param {CheckedRange[] | null} checks @param {boolean} whole `readsWhole`
     * @returns {{ gpu: any, offset: number }}
     */
    const slotBound = (context, request, slot, from, index, lock, instances, baseInstance,
        min, max, checks, whole)=>
    {
        if (slot.divisor > 0)
        {
            return instanceSlot(request, slot, instances, baseInstance);
        }
        const read = slot.buffer === 0;
        const at = clientAddress(slot, from);
        const length = clientLength(slot, from, lock ? lock.first + lock.count - 1 : max);
        const name = read && checks ? `v${index}@${hex(at)}` : '';
        if (read && lock)
        {
            const copies = recordingOf(context).locked ??= new LockedReads();
            const kept = copies.get(lock.epoch, slot.base, slot.stride);
            if (kept)
            {
                return checks ? checkRange(checks, kept, request.read(at, length),
                    `${name}(locked)`) : kept;
            }
            const copy = scratchVertices.write(request.read(at, length));
            copies.set(slot.base, slot.stride, copy);
            return checks ? checkRange(checks, copy, request.read(at, length), name)
                : copy;
        }
        if (read && request.keep)
        {
            const entry = request.keep('v', at, length);
            const bound = boundNow(index);
            if (keptCopy(entry, bound))
            {
                return checks ? checkRange(checks, bound, request.read(at, length),
                    entry.bytes ? name : `${name}(kept)`) : bound;
            }
            lose(`a draw's vertices at 0x${at.toString(16)} were neither handed over`
                + ' nor kept');
            return scratchVertices.write(request.read(at, length), bound);
        }
        if (read)
        {
            const bytes = request.read(at, length);
            const copy = scratchVertices.write(bytes, boundNow(index));
            return checks ? checkRange(checks, copy, bytes, name) : copy;
        }
        const object = /** @type {any} */ (request.bufferObject(slot.buffer));
        const gpuBuffer = bufferFor(object);
        const recording = recordingOf(context);
        if (whole)
        {
            gpuBuffer.wholeIn = recording.id;
            gpuBuffer.reads.note(recording.id, 0, object.size);
        }
        else
        {
            gpuBuffer.reads.note(recording.id, slot.base + min * slot.stride,
                slot.base + (max + 1) * slot.stride);
        }
        if (checks)
        {
            const start = slot.base + min * slot.stride;
            const end = Math.min(slot.base + (max + 1) * slot.stride, object.size);
            if (end > start)
            {
                checkRange(checks, { gpu: gpuBuffer.gpu.gpu, offset: start },
                    object.data.subarray(start, end), `v${index}:buffer${object.name}+${start}`);
            }
        }
        // Read at once: the draw's command keeps its own (`ownSlots`).
        const bound = boundNow(index);
        bound.gpu = gpuBuffer.gpu.gpu;
        bound.offset = slot.base;
        return bound;
    };

    /**
     * @param {object} context
     * @param {DrawRequest} request
     * @param {() => import('./pipeline.js').Scene} scene  built when the draw is recorded
     */
    const drawArrays = (context, request, scene)=>{
        if (!recordingInto(context))
        {
            return false;
        }
        numbersDrawn.baseVertex = request.indices ? request.baseVertex ?? 0 : 0;
        numbersDrawn.baseInstance = request.baseInstance ?? 0;
        numbersDrawn.drawID = request.drawID ?? 0;
        drawNumbers = numbersDrawn;
        try
        {
            return drawArraysNumbered(context, request, scene);
        }
        finally
        {
            drawNumbers = NO_DRAW_NUMBERS;
        }
    };

    /** The vertex buffers a draw binds, by their count, as `drawArraysNumbered` fills them. */
    /** @type {{ gpu: any, offset: number }[][]} */
    const slotLists = [];
    /** A buffer object's binding by slot, as `slotBound` answers it. */
    /** @type {{ gpu: any, offset: number }[]} */
    const slotsNow = [];
    /** @param {number} index */
    const boundNow = index=>slotsNow[index] ??= { gpu: null, offset: 0 };
    /** The draw's index buffer, filled again for the next: its command keeps its own. */
    const indicesNow = { gpu: /** @type {any} */ (null), offset: 0, format: '', count: 0 };
    /**
     * @param {{ gpu: any, offset: number }} bound @param {string} format @param {number} count
     */
    const boundIndices = (bound, format, count)=>{
        indicesNow.gpu = bound.gpu;
        indicesNow.offset = bound.offset;
        indicesNow.format = format;
        indicesNow.count = count;
        return indicesNow;
    };

    /**
     * Client indices the device needs in another format than the program's, reordered or of
     * bytes, written straight into the ring. Apart from the draw, which would make a scope for
     * the closure whatever its indices are.
     *
     * @param {GuestSpan} bytes @param {number} start @param {number} type
     * @param {number} given  how many the draw names @param {Uint32Array | null} order
     * @param {CheckedRange[] | null} checks
     */
    const rewrittenIndices = (bytes, start, type, given, order, checks)=>{
        const count = order?.length ?? given;
        const size = count * (order ? 4 : 2);
        const compare = checks && { size: Math.min(size, CHECKED_BYTES),
            expected: /** @type {Uint32Array | null} */ (null) };
        const bound = scratchIndices.putNow(size, into=>{
            if (order)
            {
                const fields = sourceFields(bytes);
                const out = new DataView(into.buffer, into.byteOffset, into.length);
                for (let i = 0; i < count; i++)
                {
                    const at = order[i];
                    const index = type === GL.UNSIGNED_INT
                        ? fields.getUint32(start + at * 4, true)
                        : type === GL.UNSIGNED_SHORT
                            ? fields.getUint16(start + at * 2, true)
                            : fields.getUint8(start + at);
                    out.setUint32(i * 4, index, true);
                }
            }
            else
            {
                const out = new Uint16Array(into.buffer, into.byteOffset, count);
                bytes.guest.foldBytes(bytes.address + start, count, (written, at, part)=>{
                    out.set(part, at);
                    return written + part.length;
                }, 0);
            }
            if (compare)
            {
                compare.expected = blockHashes(into.subarray(0, compare.size));
            }
        });
        if (checks && compare?.expected)
        {
            checks.push({ buffer: bound.gpu, offset: bound.offset, name: 'client indices',
                size: compare.size, expected: compare.expected });
        }
        return boundIndices(bound, order ? 'uint32' : 'uint16', count);
    };

    /** @param {{ interpolation?: string | null }} varying */
    const isFlat = varying=>varying.interpolation === 'flat';

    /**
     * @param {object} context
     * @param {DrawRequest} request
     * @param {() => import('./pipeline.js').Scene} scene
     */
    const drawArraysNumbered = (context, request, scene)=>{
        // Before any refusal: the side that does not draw keeps the same ranges, and knows
        // nothing of the arrays (`keepRing`).
        const keptList = request.indices?.bytes === null ? keptIndices(request) : null;
        const layout = layoutOf(request.arrays, request.shape);
        if (!layout)
        {
            stats.fallbacks++;
            return false;
        }
        if (request.count === 0)
        {
            return true;
        }
        for (let k = 0; k < layout.slots.length; k++)
        {
            const buffer = layout.slots[k].buffer;
            if (buffer !== 0 && !request.bufferObject(buffer))
            {
                return false;
            }
        }
        if (request.indices?.bytes === null && !keptList)
        {
            lose(`a draw's indices at 0x${request.indices.offset.toString(16)} were neither`
                + ' handed over nor kept');
            return true;
        }
        const whole = !keptList && readsWhole(request, layout.slots);
        const source = request.indices?.bytes;
        const split = source instanceof GuestSpan && request.indices
            ? indexBounds(source, request.indices.type, request.count,
                request.indices.from, SCANNED, !whole) : null;
        const scanned = request.indices && !keptList && !split
            ? whole ? scanIndices(/** @type {Uint8Array} */ (request.indices.bytes),
                request.indices.type, request.count, SCANNED, request.indices.from, false)
                : scannedIndicesFor(request.indices, request.count) : null;
        // The client ranges are taken before the draw may be left for what its programs are: the
        // side that does not draw counts them taken, and hands them no more until written.
        const instances = request.instances ?? 1;
        if (instances === 0)
        {
            return true;
        }
        const baseInstance = request.baseInstance ?? 0;
        const { min, max } = vertexRange(request, keptList ?? split ?? scanned,
            rangeNow);
        // A draw inside a locked range reads the whole range, once an epoch
        // and frame: the passes of a surface drawn from it bind that copy.
        const lock = lockedFor(request, min, max);
        const from = firstClientVertex(layout.slots, lock?.first ?? min);
        /**
         * What a dumped draw reads, checked against the GPU after the frame: the
         * program's bytes at the call - its memory as this side reads it, a buffer
         * object's store - beside where the GPU has them.
         *
         * @type {CheckedRange[] | null}
         */
        const checks = dumpDraws && checking
            && recordingOf(context).checked < CHECKED_FRAME_BYTES ? [] : null;
        // Lists of each length, filled again for the next draw: its command keeps its own.
        /** @type {{ gpu: any, offset: number }[]} */
        const slots = slotLists[layout.slots.length] ??= new Array(layout.slots.length);
        for (let index = 0; index < layout.slots.length; index++)
        {
            slots[index] = slotBound(context, request, layout.slots[index], from, index,
                lock, instances, baseInstance, min, max, checks, whole);
        }
        if (request.indices && indexPast(request, layout.slots, max, whole))
        {
            drewPast('OpenGL', diverge);
        }
        const drawn = scene();
        // A geometry shader reads each primitive's vertices whole, adjacent
        // ones included, in the order it takes them.
        const geometryLayout = drawn.programs.glsl?.linked.geometryLayout ?? null;
        const shape = request.captured ? CAPTURED_SHAPES.get(request.mode) ?? null : null;
        if (request.captured && (!shape || geometryLayout || drawn.feedback
            || drawn.programs.glsl?.linked.tessEvaluation))
        {
            // The passes before a draw are laid out for the count it draws.
            return false;
        }
        const glsl = drawn.programs.glsl?.linked ?? null;
        // Patches are read in order, a patch's control points after another's.
        const tessLayout = glsl?.tessEvaluation ? glsl.tessLayout ?? null : null;
        // After the tessellator a geometry shader takes its primitives, which
        // the context checked (`context-arrays.js`).
        if (geometryLayout && !tessLayout
            && !drawsGeometryInput(request.mode, geometryLayout.input))
        {
            diverge(`a draw of mode ${hex(request.mode)} through a geometry shader that takes`
                + ` ${geometryLayout.input} drew nothing`);
            return true;
        }
        // A flat value is the provoking vertex's: GL's last, WebGPU's first,
        // so where a flat value is drawn each primitive is turned round.
        const provoking = !geometryLayout && !tessLayout && drawn.lastProvokes && (drawn.flat
            || !!glsl?.varyings.some(isFlat))
            ? lastProvoking(request.mode, request.count) : null;
        const order = tessLayout ? null : geometryLayout
            ? geometryOrder(request.mode, request.count) : provoking;
        const list = tessLayout ? true : geometryLayout ? order === null : provoking ? false
            : isList(request.mode);
        if (keptList && !indicesAsTheyLie(request.mode, /** @type {number} */ (request.indices?.type),
            /** @type {number} */ (request.indices?.offset), !!drawn.flat, !!drawn.lastProvokes,
            glsl))
        {
            lose('a draw of kept indices needed them reordered, which a kept copy cannot be');
            return true;
        }
        const expanded = list ? null : geometryLayout || provoking
            ? reordered(/** @type {Uint32Array} */ (order), scanned ? scanned.indices : null)
            : /** @type {Uint32Array} */ (expandIndices(request.mode,
                scanned ? scanned.indices : null, request.count));
        if (expanded?.length === 0)
        {
            // Too few vertices for one of its primitives: nothing is drawn.
            return true;
        }
        /** @type {{ gpu: any, offset: number, format: string, count: number } | null} */
        let indices = null;
        if (keptList)
        {
            indicesNow.format = keptList.format;
            indicesNow.count = request.count;
            indices = indicesNow;
            const kept = /** @type {NonNullable<DrawRequest['indices']>} */ (request.indices);
            if (checks)
            {
                checkRange(checks, indices, request.read(kept.offset, kept.length ?? 0),
                    `i@${hex(kept.offset)}(kept)`);
            }
        }
        else if (split && request.indices && source instanceof GuestSpan)
        {
            const { from: start, type } = request.indices;
            const bytes = source;
            const bounds = split;
            if (!expanded && type !== GL.UNSIGNED_BYTE)
            {
                const length = request.count * (bounds.format === 'uint32' ? 4 : 2);
                const bound = scratchIndices.putNow(length, bytes, start);
                indices = boundIndices(bound, bounds.format, request.count);
                if (checks)
                {
                    checkRange(checks, bound, bytes.subarray(start, start + length),
                        'client indices');
                }
            }
            else
            {
                indices = rewrittenIndices(bytes, start, type, request.count, expanded, checks);
            }
        }
        else if (scanned && list)
        {
            indices = boundIndices(scanned.bytes
                ? scratchIndices.putNow(scanned.count * (scanned.format === 'uint32' ? 4 : 2),
                    scanned.bytes, scanned.from)
                : scratchIndices.writeNow(scanned.indices), scanned.format, scanned.count);
            const given = /** @type {NonNullable<DrawRequest['indices']>} */ (request.indices);
            if (checks && given.bytes instanceof Uint8Array)
            {
                // What the GPU has is the indices as scanned, from the scan cache where the
                // buffer is unchanged: a fresh scan of the program's bytes says what it should be.
                const fresh = scanIndices(given.bytes, given.type, request.count, undefined,
                    given.from).indices;
                const name = given.buffer ? `i:buffer${given.buffer.name}+${given.offset}`
                    : `i@${hex(given.offset)}`;
                checkRange(checks, indices, new Uint8Array(fresh.buffer, fresh.byteOffset,
                    fresh.byteLength), name);
            }
        }
        else if (expanded)
        {
            // A range drawn through its mode's order starts at `first`: the
            // base vertex says so, and the order -- shared, cached by mode and
            // count (`expandMode`) -- is not written.
            indices = boundIndices(scratchIndices.writeNow(expanded), 'uint32',
                expanded.length);
        }
        packedSample = null;
        const first = indices ? 0 : request.first - from;
        const baseVertex = (expanded && !request.indices ? request.first : 0) - from
            + (request.indices ? request.baseVertex ?? 0 : 0);
        /** @type {{ gpu: any, offset: number } | null} */
        let counted = null;
        if (request.captured && shape)
        {
            if (request.mode === GL.LINE_LOOP)
            {
                diverge('a line loop of what transform feedback captured was drawn without'
                    + ' its closing line');
            }
            const made = geometryPasses.capturedArgs(request.captured.buffer, {
                offset: request.captured.offset, stride: request.captured.stride,
                most: request.count, shape, instances, first, baseVertex, indexed: !!indices });
            if (!made)
            {
                return false;
            }
            bufferFor(request.captured.buffer).gpu.markRead();
            dispatchAll(recordingOf(context), [made.pass]);
            counted = made.args;
        }
        const recording = recordingOf(context);
        const drawsBefore = recording.drawCount;
        record(context, drawn, layout, slots,
            indices, indices ? indices.count : request.count, first, baseVertex,
            geometryLayout ? GEOMETRY_TOPOLOGIES[geometryLayout.outputVertices]
                : tessLayout ? tessellatedTopology(tessLayout)
                    : topologyOf(request.mode), instances, from, counted);
        if (dumpDraws && !checking && recording.drawCount > drawsBefore)
        {
            recording.dump[recording.dump.length - 1] += ' gpu=not measured (the run asked for'
                + ' no dump at its start, so its buffers cannot be read back)';
        }
        else if (checks && checks.length > 0 && recording.drawCount > drawsBefore)
        {
            // Read back once the frame is replayed, onto the draw's line.
            recording.checked += checks.reduce((sum, range)=>sum + range.size, 0);
            recording.commands.push({ kind: 'check', dump: recording.dump.length - 1,
                ranges: checks, done: false });
        }
        return true;
    };

    /**
     * An order applied to a draw's indices, or the order itself for a draw
     * without them.
     *
     * @param {Uint32Array} order @param {Uint16Array | Uint32Array | null} indices
     * @returns {Uint32Array}
     */
    const reordered = (order, indices)=>{
        if (!indices)
        {
            return order;
        }
        const out = new Uint32Array(order.length);
        for (let i = 0; i < order.length; i++)
        {
            out[i] = indices[order[i]];
        }
        return out;
    };

    /**
     * A per-instance slot's elements as the draw reads them: the buffer in
     * place, moved to the base instance, when one element serves one instance;
     * otherwise each instance's element copied out in turn, so that WebGPU's
     * instance index is GL's instance number and its first instance zero.
     *
     * @param {DrawRequest} request @param {import('./gpu-layout.js').DrawSlot} slot
     * @param {number} instances @param {number} baseInstance
     * @returns {{ gpu: any, offset: number }}
     */
    const instanceSlot = (request, slot, instances, baseInstance)=>{
        const elements = instanceElements(slot, instances, baseInstance);
        const object = slot.buffer !== 0 ? request.bufferObject(slot.buffer) : null;
        if (object && !Array.isArray(elements))
        {
            return { gpu: bufferFor(/** @type {any} */ (object)).gpu.gpu, offset: elements.at };
        }
        if (!Array.isArray(elements))
        {
            return scratchVertices.write(request.read(elements.at, elements.length));
        }
        return scratchVertices.put(instances * slot.stride, out=>{
            if (object)
            {
                out.fill(0);
            }
            elements.forEach((at, i)=>{
                const bytes = object
                    ? object.data.subarray(slot.base + at, Math.min(object.size,
                        slot.base + at + slot.stride))
                    : request.read(slot.base + at, slot.stride);
                putBytes(out, i * slot.stride, bytes, 0, slot.stride);
            });
        });
    };

    /**
     * A level about to be drawn into, as texels: no draw writes blocks, so its texture's copy
     * is made anew and what it held drawn over.
     *
     * @param {import('./objects.js').TextureObject} texture
     * @param {import('./objects.js').TextureLevel} image @param {Recording} recording
     */
    const asTexels = (texture, image, recording)=>{
        if (image.sized || (!image.asked && !image.compressed))
        {
            return;
        }
        image.asked = false;
        textureFor(texture, recording);
        levelSpill.replace(image, 'compressed', null);
    };

    /**
     * A copy of a framebuffer rectangle into a texture level, recorded as a
     * draw into that level; the level's texels on the processor are left as
     * they were, and are not what the GPU holds from here on.
     *
     * @param {object} context
     * @param {import('./objects.js').TextureObject} texture
     * @param {number} level @param {number} face
     * @param {number} xoffset @param {number} yoffset
     * @param {number} x @param {number} y
     * @param {number} width @param {number} height
     */
    const copyToTexture = (context, texture, level, face, xoffset, yoffset, x, y, width,
        height, readFbo = null)=>
    {
        const surfaces = recordingInto(context);
        const layered = texture.target === TEX.TEXTURE_2D_ARRAY
            || texture.target === GL.TEXTURE_2D_MULTISAMPLE_ARRAY
            || texture.target === TEX.TEXTURE_1D_ARRAY
            || texture.target === TEX.TEXTURE_CUBE_MAP_ARRAY;
        const image = texture.levels.get(levelKey(level, layered ? 0 : face));
        if (!surfaces || width <= 0 || height <= 0 || !image)
        {
            return;
        }
        const recording = recordingOf(context);
        const source = sourceOf(readers.get(context) ?? surfaces, readFbo, recording);
        if (!source)
        {
            return;
        }
        asTexels(texture, image, recording);
        const view = levelView(texture, level, face, recording);
        if (source.view === view)
        {
            diverge('a texture level was copied from the framebuffer it is attached to, and'
                + ' nothing was copied');
            return;
        }
        // Bytes are copied as they are, and the GPU reads and writes sRGB by its curve: of a copy
        // where one side alone has it, the shader takes it back.
        const read = !!source.view.format?.endsWith('-srgb');
        const curve = read === view.format.endsWith('-srgb') ? '' : read ? 'encoded' : 'decoded';
        const made = copyPipelines[curve];
        let pipeline = made.get(view.format);
        if (pipeline === undefined)
        {
            pipeline = pipelineFor(copyKey(view.format + curve), generateCopy(curve),
                showDescriptor(view.format), SINGLE_TEXTURE_PLAN);
            made.set(view.format, pipeline);
        }
        // Its slot its own, as a blit's, shared among its targets, is not: `freeDraws` keeps
        // these alone.
        const command = spareCopies.pop() ?? { kind: 'copy', own: true, pipeline: 0,
            uniforms: /** @type {UniformSlot | null} */ (null), target: null, source: null,
            sampler: null, scissor: { x: 0, y: 0, width: 0, height: 0 } };
        const uniforms = recording.uniforms.reserve(COPY_UNIFORM_FLOATS, command.uniforms);
        const block = uniforms.page.floats;
        const o = uniforms.at >>> 2;
        block[o] = x;
        block[o + 1] = y;
        block[o + 2] = xoffset;
        block[o + 3] = yoffset;
        block[o + 4] = source.width;
        block[o + 5] = source.height;
        block[o + 6] = source.flipped ? -1 : 1;
        recording.copies++;
        if (dumpDraws)
        {
            dumpLine(recording, `copy ${recording.copies - 1}:`
                + ` framebuffer[${x},${y} ${width}x${height}]`
                + ` -> t${texture.name} level ${level} face ${face} at [${xoffset},${yoffset}]`);
        }
        command.pipeline = pipelineSlot(recording, pipeline);
        command.uniforms = uniforms;
        command.target = view;
        command.source = source.view;
        command.sampler = showSamplerFor();
        clampInto(command.scissor, xoffset, yoffset, width, height, view);
        recording.commands.push(command);
    };

    /**
     * Surfaces of a size the window has no more, or of a context alone, go back once no
     * context uses them.
     *
     * @param {DrawableSurfaces} surfaces
     */
    const letGoOfUnused = surfaces=>{
        if (surfaces.users > 0 || surfaces.kept)
        {
            return;
        }
        for (const one of [surfaces.colour, surfaces.front?.colours[0], ...surfaces.shown,
            surfaces.depth])
        {
            if (one)
            {
                backend.releaseSurface(one);
            }
        }
    };
    /**
     * What a context draws into (`drawables`) or reads (`readers`) from here on.
     *
     * @param {WeakMap<object, DrawableSurfaces>} by @param {object} context
     * @param {DrawableSurfaces | null} surfaces  null for a context deleted
     */
    const useSurfaces = (by, context, surfaces)=>{
        const before = by.get(context);
        if (surfaces)
        {
            surfaces.users++;
            by.set(context, surfaces);
        }
        else
        {
            by.delete(context);
        }
        if (before)
        {
            before.users--;
            letGoOfUnused(before);
        }
    };

    /**
     * A drawable's colour pair and depth-stencil surface: a window's, found by
     * its key if it has them at this size, made otherwise.
     *
     * @param {{ width: number, height: number, key?: string, doubleBuffered?: boolean }} drawable
     * @returns {DrawableSurfaces}
     */
    const surfacesFor = drawable=>{
        const width = Math.max(1, drawable.width);
        const height = Math.max(1, drawable.height);
        const held = drawable.key === undefined ? undefined : windows.get(drawable.key);
        if (held && held.width === width && held.height === height)
        {
            return held;
        }
        if (held)
        {
            held.kept = false;
            letGoOfUnused(held);
        }
        const usage = TextureUsage.RENDER_ATTACHMENT | TextureUsage.TEXTURE_BINDING
            | TextureUsage.COPY_SRC;
        /** @type {DrawableSurfaces} */
        const surfaces = {
            colour: backend.createSurface({
                width, height, format: COLOUR_FORMAT, label: 'gl-colour', usage,
            }),
            front: null,
            shown: [0, 1].map(index=>backend.createSurface({
                width, height, format: COLOUR_FORMAT, label: `gl-shown[${index}]`, usage,
            })),
            current: 0,
            depth: backend.createSurface({
                width, height, format: DEPTH_FORMAT, label: 'gl-depth',
                usage: TextureUsage.RENDER_ATTACHMENT,
            }),
            width,
            height,
            target: /** @type {any} */ (null),
            users: 0,
            kept: drawable.key !== undefined,
        };
        surfaces.target = {
            key: 'window', width, height, flipped: false, colours: [surfaces.colour],
            formats: [COLOUR_FORMAT], masks: [0xf], depth: surfaces.depth,
            depthFormat: DEPTH_FORMAT, attached: new Set(), depthTexture: null,
        };
        if (drawable.doubleBuffered !== false)
        {
            const front = backend.createSurface({
                width, height, format: COLOUR_FORMAT, label: 'gl-colour-front', usage,
            });
            surfaces.front = { ...surfaces.target, colours: [front] };
        }
        if (drawable.key !== undefined)
        {
            windows.set(drawable.key, surfaces);
        }
        return surfaces;
    };

    /**
     * What a read of the framebuffer reads: the read framebuffer's read
     * buffer, or the window's back buffer. One record, filled again by the next.
     *
     * @param {DrawableSurfaces} surfaces @param {any} readFbo @param {Recording} recording
     * @returns {{ view: any, width: number, height: number, flipped: boolean } | null}
     */
    const sourceOf = (surfaces, readFbo, recording)=>{
        if (!readFbo)
        {
            return sourceIs(surfaces.colour, surfaces.width, surfaces.height, false);
        }
        const attachment = readFbo.attachments.get(readFbo.readBuffer);
        const image = attachment ? attachmentImage(attachment) : null;
        if (!attachment || !image || image.holds !== 'colour')
        {
            return null;
        }
        return sourceIs(attachmentView(attachment, recording, false), image.width, image.height,
            true);
    };
    const sourceNow = { view: /** @type {any} */ (null), width: 0, height: 0, flipped: false };
    /** @param {any} view @param {number} width @param {number} height @param {boolean} flipped */
    const sourceIs = (view, width, height, flipped)=>{
        sourceNow.view = view;
        sourceNow.width = width;
        sourceNow.height = height;
        sourceNow.flipped = flipped;
        return sourceNow;
    };

    /**
     * glBlitFramebuffer's colour: the read framebuffer's rectangle drawn into
     * each of the draw framebuffer's draw buffers' one, scaled and filtered,
     * either one mirrored by its corners' order.
     *
     * @param {object} context
     * @param {{ srcX0: number, srcY0: number, srcX1: number, srcY1: number, dstX0: number,
     *     dstY0: number, dstX1: number, dstY1: number, linear: boolean }} request
     * @param {import('./pipeline.js').Scene} scene  the draw target's, and the read one's
     */
    const blit = (context, request, scene)=>{
        const surfaces = recordingInto(context);
        if (!surfaces)
        {
            return;
        }
        const recording = recordingOf(context);
        const source = sourceOf(readers.get(context) ?? surfaces,
            scene.readFramebuffer ?? null, recording);
        const target = targetOf(surfaces, scene.target ?? null, recording);
        if (!source || !target)
        {
            return;
        }
        const uniforms = recording.uniforms.reserve(BLIT_UNIFORM_FLOATS);
        uniforms.floats().set([request.srcX0, request.srcY0, request.srcX1, request.srcY1,
            request.dstX0, request.dstY0, request.dstX1, request.dstY1,
            source.width, source.height, source.flipped ? -1 : 1, 0,
            target.width, target.height, target.flipped ? -1 : 1, 0], 0);
        const x0 = Math.min(request.dstX0, request.dstX1);
        const x1 = Math.max(request.dstX0, request.dstX1);
        const y0 = Math.min(request.dstY0, request.dstY1);
        const y1 = Math.max(request.dstY0, request.dstY1);
        const scissor = clampRect({ x: x0, y: target.flipped ? y0 : target.height - y1,
            width: x1 - x0, height: y1 - y0 }, target);
        target.colours.forEach((view, k)=>{
            if (!view || view === source.view)
            {
                return;
            }
            const format = target.formats[k];
            const pipeline = pipelineFor(blitKey(format), generateBlit(), showDescriptor(format),
                SINGLE_TEXTURE_PLAN);
            stats.blits++;
            recording.commands.push({
                kind: 'copy', pipeline: pipelineSlot(recording, pipeline), uniforms,
                target: view, source: source.view, scissor,
                sampler: request.linear ? linearSamplerFor() : showSamplerFor(),
            });
        });
    };

    /**
     * glGenerateMipmap on the device: each level below the base level drawn
     * from the one above it, filtered, once the texture's copy holds them
     * all - down to GL_TEXTURE_MAX_LEVEL, of one cube face where `only`
     * names it.
     *
     * @param {object} context @param {import('./objects.js').TextureObject} texture
     * @param {number} [only]
     */
    const generateMipmap = (context, texture, only)=>{
        if (!recordingInto(context))
        {
            return;
        }
        const recording = recordingOf(context);
        const copy = textureFor(texture, recording);
        // The draw renders into the texture's own format: one of blocks, or
        // a sized one the device does not render, takes none.
        if (!drawsInto(copy))
        {
            lose(`glGenerateMipmap of a texture of ${copy.format}: its levels are made by a`
                + ' filtered draw of one 2D level, which this texture does not take');
            return;
        }
        // An array's layers (a cube map array's faces among them) are drawn
        // down one at a time, as a cube map's faces are.
        const top = texture.levels.get(levelKey(0));
        const faces = copy.cube ? 6 : copy.dimension !== '2d-array' ? 1
            : (texture.target === TEX.TEXTURE_1D_ARRAY ? top?.height : top?.depth) ?? 1;
        const pipeline = pipelineFor(blitKey(copy.format), generateBlit(),
            showDescriptor(copy.format), SINGLE_TEXTURE_PLAN);
        const first = texture.parameters.get(GL.TEXTURE_BASE_LEVEL) ?? 0;
        const end = Math.min(copy.levels,
            (texture.parameters.get(GL.TEXTURE_MAX_LEVEL) ?? 1000) + 1);
        for (let face = only ?? 0; face < (only === undefined ? faces : only + 1); face++)
        {
            for (let level = first + 1; level < end; level++)
            {
                const from = levelView(texture, level - 1, face, recording);
                const to = levelView(texture, level, face, recording);
                const uniforms = recording.uniforms.reserve(BLIT_UNIFORM_FLOATS);
                uniforms.floats().set([0, 0, from.width, from.height, 0, 0, to.width, to.height,
                    from.width, from.height, -1, 0, to.width, to.height, -1, 0], 0);
                stats.mipmaps++;
                recording.commands.push({
                    kind: 'copy', pipeline: pipelineSlot(recording, pipeline), uniforms,
                    target: to, source: from, sampler: linearSamplerFor(),
                    scissor: { x: 0, y: 0, width: to.width, height: to.height },
                });
            }
        }
    };

    /** The sampler a filtered blit and a mipmap level read through. */
    let linearSampler = /** @type {any} */ (null);
    const linearSamplerFor = ()=>{
        if (!linearSampler)
        {
            linearSampler = createSampler({ label: 'gl-blit-linear', magFilter: 'linear',
                minFilter: 'linear' });
        }
        return linearSampler;
    };

    /**
     * The keys of the clears made, by their target's formats and then by mask, depth and
     * stencil mask as one number: a frame's clears take turns between targets, and only the
     * last one's key kept made a key again at each turn.
     * @type {Map<string, Map<string, Map<number, string>>>}
     */
    const clearKeys = new Map();
    /**
     * Each target a clear of a framebuffer object writes. Apart from `clear`, as its dump
     * line is: what a callback there reads had every clear make a scope for it.
     *
     * @param {DrawTarget} target @param {ClearRequest} request @param {number} colourMask
     */
    const clearedTargets = (target, request, colourMask)=>target.formats.map((format, k)=>({
        format, mask: bufferMask(request, colourMask, k) & target.masks[k] }));
    /**
     * @param {Recording} recording @param {ClearRequest} request @param {DrawTarget} target
     * @param {number} colourMask @param {boolean} depth @param {number} stencilMask
     */
    const dumpClear = (recording, request, target, colourMask, depth, stencilMask)=>{
        const box = request.scissor;
        dumpLine(recording, `clear ${recording.clears - 1}:`
            + ` colour=[${request.colour.map(v=>Number(v.toFixed(4))).join(' ')}]`
            + ` depth=${request.depth} stencil=${request.stencil}`
            + ` mask=${hex(colourMask)}${depth ? '+depth' : ''}`
            + ` smask=${hex(stencilMask)}`
            + ` sc=${describeRect(clampRect(
                { x: box.x0, y: box.y0, width: box.x1 - box.x0, height: box.y1 - box.y0 },
                target))}`);
    };
    /**
     * @param {object} context
     * @param {ClearRequest} request
     */
    const clear = (context, request)=>{
        const surfaces = recordingInto(context);
        if (!surfaces)
        {
            return;
        }
        const recording = recordingOf(context);
        const target = targetOf(surfaces, request.target ?? null, recording);
        if (!target)
        {
            return;
        }
        const mask = request.mask;
        const colourMask = mask & GL.COLOR_BUFFER_BIT
            ? (request.colourMask[0] ? 1 : 0) | (request.colourMask[1] ? 2 : 0)
                | (request.colourMask[2] ? 4 : 0) | (request.colourMask[3] ? 8 : 0)
            : 0;
        const hasDepth = target.depthFormat !== '';
        const depth = (mask & GL.DEPTH_BUFFER_BIT) !== 0 && request.depthMask && hasDepth;
        const stencilMask = mask & GL.STENCIL_BUFFER_BIT && hasDepth
            ? request.stencilMask & 0xff : 0;
        let drawsColour = false;
        for (let k = 0; k < target.formats.length && !drawsColour; k++)
        {
            drawsColour = (bufferMask(request, colourMask, k) & target.masks[k]) !== 0;
        }
        if (!drawsColour && !depth && stencilMask === 0)
        {
            return;
        }
        const targetFormat = target.formats[0] || COLOUR_FORMAT;
        const firstMask = bufferMask(request, colourMask, 0);
        // A clear made before has its key, not one made again; one of several targets is
        // keyed by each target's mask, and made each time.
        let byFormat = target.flipped ? undefined : clearKeys.get(targetFormat);
        if (!target.flipped && byFormat === undefined)
        {
            byFormat = new Map();
            clearKeys.set(targetFormat, byFormat);
        }
        let byMask = byFormat?.get(target.depthFormat);
        if (byFormat !== undefined && byMask === undefined)
        {
            byMask = new Map();
            byFormat.set(target.depthFormat, byMask);
        }
        const code = firstMask | (depth ? 16 : 0) | stencilMask << 5;
        const known = byMask?.get(code);
        const kept = known === undefined ? undefined : pipelines.get(known);
        const state = kept !== undefined ? null : { targetFormat,
            depthFormat: target.depthFormat, colourMask: firstMask, depth, stencilMask,
            targets: target.flipped ? clearedTargets(target, request, colourMask) : undefined };
        const key = known ?? clearKey(/** @type {any} */ (state));
        byMask?.set(code, key);
        // Its source and descriptor only where the key has no pipeline yet, as `record`'s.
        const pipeline = kept ?? pipelines.get(key) ?? pipelineFor(key,
            generateClear(state?.targets?.length ?? 1), clearDescriptor(/** @type {any} */ (state)),
            NO_TEXTURE_PLAN);
        // The recording's own, as a draw's (`record`), its block written in its own record.
        const command = recording.draws[recording.drawn] ?? newDraw(recording);
        recording.drawn++;
        const uniforms = recording.uniforms.reserve(CLEAR_UNIFORM_FLOATS, command.ownUniforms);
        command.ownUniforms = uniforms;
        const block = uniforms.page.floats;
        const o = uniforms.at >>> 2;
        for (let k = 0; k < 4; k++)
        {
            block[o + k] = request.colour[k];
        }
        block[o + 4] = Math.min(1, Math.max(0, request.depth));
        const box = request.scissor;
        stats.clears++;
        recording.clears++;
        if (dumpDraws)
        {
            dumpClear(recording, request, target, colourMask, depth, stencilMask);
        }
        // The fields a clear has no use for set as a draw without them has them.
        command.pipeline = pipelineSlot(recording, pipeline);
        command.uniforms = uniforms;
        command.vertexUniforms = null;
        command.fragmentUniforms = null;
        command.blocks = null;
        command.memory = null;
        command.set = noTextures ??= backend.bindingSet([], 0);
        command.slots = NO_SLOTS;
        command.indices = null;
        command.count = 3;
        command.first = 0;
        command.baseVertex = 0;
        command.instances = 1;
        command.geometry = null;
        command.tessellation = null;
        command.counted = null;
        command.viewport = fullView(command.ownViewport, target);
        command.scissor = clampInto(command.ownScissor, box.x0, box.y0, box.x1 - box.x0,
            box.y1 - box.y0, target);
        command.stencilReference = request.stencil & 0xff;
        command.target = target;
        command.readsDepth = false;
        command.blendConstant = null;
        command.probe = -1;
        command.probeDraw = 0;
        command.occluded = null;
        command.conditioned = conditionOf(context, recording);
        // A layered framebuffer (3.2) is cleared in every layer.
        const layers = layersOf(request.target ?? null);
        recording.commands.push(command);
        for (let layer = 1; layer < layers; layer++)
        {
            recording.commands.push({ ...command,
                target: targetOf(surfaces, request.target ?? null, recording, layer) ?? target });
        }
    };

    /**
     * Draw buffer k's channels a clear clears.
     *
     * @param {ClearRequest} request @param {number} colourMask @param {number} k
     */
    const bufferMask = (request, colourMask, k)=>(request.mask & GL.COLOR_BUFFER_BIT
        ? request.masks?.[k] ?? colourMask : 0);

    /** @type {Promise<void> | null} The last outstanding replay or read. */
    let chain = null;

    /**
     * Only the last completion releases the queue. An earlier one may
     * already have a read or a frame waiting behind it.
     * @param {Promise<unknown>} work
     */
    const queued = work=>{
        const tail = work.then(()=>{
            if (chain === tail)
            {
                chain = null;
            }
        });
        chain = tail;
        return tail;
    };

    /** @param {Recording} recording @param {unknown} error */
    const failed = (recording, error)=>{
        releaseKept(recording);
        // Counted no further than the frames before it, and whoever waits is answered.
        countLater(recording, NO_ITEMS, NO_ITEMS, null);
        lose(error instanceof Error ? error.message : String(error));
    };

    /** @param {Recording} recording @param {Promise<unknown>} work */
    const waitForFrame = (recording, work)=>{
        waiting.most = Math.max(waiting.most, waiting.recordings);
        waiting.mostBytes = Math.max(waiting.mostBytes, waiting.bytes);
        return queued(work.catch(error=>failed(recording, error)));
    };

    /** @param {Recording} recording @param {any} colour @param {any} shown */
    const presentAfter = (recording, colour, shown)=>
        Promise.resolve(chain).then(()=>replay(recording, colour, shown));

    /** @param {Recording} recording @param {any} colour @param {any} shown */
    const presentFrame = (recording, colour, shown)=>{
        try
        {
            const wait = chain ? presentAfter(recording, colour, shown)
                : replay(recording, colour, shown);
            if (wait)
            {
                waitForFrame(recording, wait);
            }
        }
        catch (e){
            failed(recording, e);
        }
    };

    /**
     * A texture `app.debug.snapshot` names (`t5`, as a dump names it), its top
     * level read off the GPU once the frame just presented is drawn, with what
     * GL holds of it: the levels defined, the filters, the levels sampled and
     * whether it is complete - what a draw that samples a placeholder instead
     * of it (`bound=[0:t5!]`) is decided by.
     *
     * @param {string} id
     */
    const snapshotTexture = id=>{
        const texture = byName.get(Number(id.replace(/^t/, '')));
        const held = texture?.copy ?? undefined;
        const info = texture ? describeTexture(texture) : 'no texture of that name has been drawn';
        if (!texture || !held)
        {
            liveDump?.snapped?.(id, { width: 0, height: 0, format: 'missing',
                data: new Uint8Array(0), info });
            return;
        }
        queued(Promise.resolve(chain).then(async()=>{
            const frame = backend.beginFrame({ cut: null });
            /** @type {() => Promise<any>} */
            let read;
            // Ended whatever the read says: a format with no row pitch to
            // read by (a depth-stencil) threw here, the frame stayed open, and
            // every frame of the program after it was refused and lost.
            try
            {
                read = frame.snapshot(held.gpu);
            }
            finally
            {
                frame.end();
            }
            liveDump?.snapped?.(id, { ...await read(), format: held.format, info });
        }).catch(error=>{
            liveDump?.snapped?.(id, { width: 0, height: 0, format: 'missing',
                data: new Uint8Array(0), info: `${info}; not read: ${error?.message ?? error}` });
        }));
    };

    /**
     * What GL holds of a texture, in a line: each level defined, the filters
     * and the levels it may sample.
     *
     * @param {import('./objects.js').TextureObject} texture
     */
    const describeTexture = texture=>{
        const p = (/** @type {number} */ name)=>texture.parameters.get(name) ?? 0;
        const levels = [...texture.levels].sort(([a], [b])=>a - b)
            .map(([key, image])=>`${key}:${image.width}x${image.height}`
                + `/${hex(image.internalFormat)}`
                + `${image.texels || image.compressed ? '' : '(no texels here)'}`);
        return `target=${hex(texture.target)} levels=[${levels.join(' ')}]`
            + ` min=${hex(p(GL.TEXTURE_MIN_FILTER))} mag=${hex(p(GL.TEXTURE_MAG_FILTER))}`
            + ` base=${p(GL.TEXTURE_BASE_LEVEL)} max=${p(GL.TEXTURE_MAX_LEVEL)}`
            + ` generateMipmap=${p(GL.GENERATE_MIPMAP)}`
            + ` complete=${isTextureComplete(texture)}`;
    };
    /** @type {string[]} */
    const failures = [];
    /**
     * What failed and is lost -- a draw, a frame, what was to be shown: kept
     * for the diagnostics and said as a loss.
     *
     * @param {string} message
     */
    const lose = message=>{
        if (failures.length < 16)
        {
            failures.push(message);
        }
        services.divergence?.(`lost: ${message}`, 'loss');
    };

    // Made apart from `replay`'s loop: a closure there over its command made every pass of
    // the loop a context of its own.
    /** @param {any} command */
    const uploadKept = command=>readKept(command.key,
        (/** @type {any} */ data)=>backend.uploadTexture({ ...command.upload, data }));
    /** @param {any} command  `uploadSmall`'s */
    const uploadHeldSmall = ({ upload, room })=>{
        upload.data = room.bytes;
        backend.uploadTexture(upload);
        upload.data = null;
    };
    /** @param {any} frame @param {any} command @param {any} pipeline */
    const writeDepthKept = (frame, command, pipeline)=>readKept(command.key,
        (/** @type {any} */ words)=>frame.writeDepth(command.surface, words, pipeline));
    /** @param {any} pipeline @param {any[][]} groups */
    const groupsOf = (pipeline, groups)=>groups.map((entries, index)=>({
        layout: pipeline.layouts[index], entries }));

    // A draw's bindings, written over for the next: the backend binds them at once and keeps
    // none (`setBindings`, `uniforms`), and a replay's loop of draws runs whole between its
    // awaits, so every replay shares them (made at each frame, they were its garbage).
    /** @type {any[]} */
    const groupEntries = [];
    /** Each count of them handed in a list of that many: a list cut and grown is made again. */
    /** @type {any[][]} */
    const groupLists = [];
    /** @type {{ binding: number, resource: any }[]} */
    const ownEntries = [];
    const uniformsInto = [0, 1, 2].map(()=>({ buffer: null, offset: 0, size: 0,
        dynamicOffset: 0 }));
    const fragmentEntries = [{ binding: FRAGMENT_PROGRAM_BINDING,
        resource: /** @type {any} */ (null) }];

    const COPY_PASS = { target: /** @type {any} */ (null), clear: false };
    /** A pass of draws as `replay` opens it, written over by the next (the backend keeps none). */
    const DRAWS_PASS = { targets: /** @type {any} */ (null), clear: false, occlusion: false,
        depthTarget: /** @type {any} */ (undefined), depthStencilAttachment: /** @type {any} */ (
            undefined) };
    /** Its depth attachment read-only, and written. */
    const DEPTH_READ = { view: /** @type {any} */ (null), depthReadOnly: true,
        stencilLoadOp: 'load', stencilStoreOp: 'store' };
    const DEPTH_WRITE = { view: /** @type {any} */ (null), depthLoadOp: 'load',
        depthStoreOp: 'store', stencilLoadOp: 'load', stencilStoreOp: 'store' };
    /** @param {number} at @param {number} binding @param {any} resource */
    const bindEntry = (at, binding, resource)=>{
        const entry = ownEntries[at] ??= { binding, resource };
        entry.binding = binding;
        entry.resource = resource;
        groupEntries[at] = entry;
        return at + 1;
    };
    /** @param {any} pass @param {any} layout @param {number} used */
    const bindGroup = (pass, layout, used)=>{
        const group = groupLists[used] ??= new Array(used);
        for (let k = 0; k < used; k++)
        {
            group[k] = groupEntries[k];
        }
        pass.setBindings(0, layout, group);
    };

    /**
     * Both a framebuffer copy and the final opaque copy draw one triangle.
     * WebGPU takes the pass and bindings as dictionaries, consumed by the call.
     * @param {any} frame @param {any} pipeline @param {any} target
     * @param {any} source @param {any} sampler @param {UniformSlot} [block] @param {any} [scissor]
     */
    const copySurface = (frame, pipeline, target, source, sampler, block, scissor)=>{
        COPY_PASS.target = target;
        const into = frame.beginPass(COPY_PASS);
        if (scissor)
        {
            into.setScissor(scissor);
        }
        into.setPipeline(pipeline.gpu);
        // A rectangle needs coordinates. The final triangle covers the
        // whole target, with its coordinates given by the shader alone.
        let used = block ? bindEntry(0, 0, into.uniforms(block, uniformsInto[0])) : 0;
        used = bindEntry(used, 1, source.view);
        used = bindEntry(used, 2, sampler);
        bindGroup(into, pipeline.layout, used);
        into.draw(3, 1, 0);
    };

    /** The pipeline that shows a frame, asked for at each: its description is one. */
    const showPipeline = ()=>pipelineFor(SHOW_KEY, SHOW_SHADER, SHOW_DESCRIPTOR, SHOW_PLAN);

    /**
     * Only a pipeline still building, or made outside pipelineFor, needs a wait.
     * @param {CommandList} listed @param {number} first
     */
    const waitForPipelines = async(listed, first)=>{
        const from = performance.now();
        for (let k = first; k < listed.length; k++)
        {
            const pipeline = listed.items[k];
            if (!outcomes.has(pipeline))
            {
                try
                {
                    outcomes.set(pipeline, { status: 'fulfilled', value: await pipeline });
                }
                catch (e){
                    outcomes.set(pipeline, { status: 'rejected', reason: e });
                }
            }
        }
        pipelineWaits.add(performance.now() - from);
    };

    /**
     * Queue order already serialises ready frames. Only compilation or a
     * readback needs to extend the wait.
     * @param {Recording} recording @param {any} colour  drawn before the swap
     * @param {any} shown  the opaque copy to show, or null for a read
     * @param {any} [read]  a surface to read at the end
     * @returns {Promise<any> | undefined}
     */
    const replay = (recording, colour, shown, read)=>{
        const count = countAwaited(recording);
        if (count)
        {
            return replayAfter(count, recording, colour, shown, read);
        }
        const show = shown ? showPipeline() : null;
        const listed = recording.pipelines;
        if (show)
        {
            listed.push(show);
        }
        for (let k = 0; k < listed.length; k++)
        {
            if (!outcomes.has(listed.items[k]))
            {
                return submitAfter(waitForPipelines(listed, k), recording, colour, shown, show,
                    read);
            }
        }
        return submit(recording, colour, shown, show, read);
    };

    // Apart, as their closures would make a scope for every frame replayed.
    /** @param {Promise<any>} count @param {Recording} recording @param {any} colour
     * @param {any} shown @param {any} read */
    const replayAfter = (count, recording, colour, shown, read)=>
        count.then(()=>replay(recording, colour, shown, read));
    /** @param {Promise<any>} made @param {Recording} recording @param {any} colour
     * @param {any} shown @param {any} show @param {any} read */
    const submitAfter = (made, recording, colour, shown, show, read)=>
        made.then(()=>submit(recording, colour, shown, show, read));

    /**
     * @param {Recording} recording @param {any} colour @param {any} shown
     * @param {any} show @param {any} read
     * @returns {Promise<any> | undefined}
     */
    const submit = (recording, colour, shown, show, read)=>{
        const listed = recording.pipelines;
        /** @type {(() => Promise<any>) | null} */
        let copied = null;
        // Occlusion queries: a slot of the frame's set around every draw a
        // query counts, so that a query may span passes, which WebGPU's
        // cannot; a slot past the set's last is a draw counted as passing.
        const counting = recording.commands.occluded();
        /** @type {[OcclusionCount, number | null][]} */
        let slots = NO_ITEMS;
        /** @type {(() => Promise<number[]>) | null} */
        let counted = null;
        /**
         * The primitives each counted draw wrote and made, read back once
         * the frame is submitted.
         *
         * @type {{ command: any, readBack: () => Promise<Uint8Array[]> }[]}
         */
        let tallies = NO_ITEMS;
        /**
         * The dumped draws' ranges read back (`check`), compared once the frame is
         * submitted.
         *
         * @type {{ command: any, readBack: () => Promise<Uint8Array[]> }[]}
         */
        let checks = NO_ITEMS;
        /**
         * The draws through the tessellator, whose asked room is read back
         * after the frame (`createGlTessellation`'s grow).
         *
         * @type {any[]}
         */
        let tessellatedDraws = NO_ITEMS;
        /** @type {(() => Promise<Uint8Array[]>) | null} */
        let roomRead = null;
        const frame = backend.beginFrame(recording);
        const probing = recording === newest;
        // Which candidates the read-backs go to: the window the probe named,
        // or the frame's last draws sampling the texture. Chosen here, where
        // the frame is whole, rather than at record time, where its end is
        // not known yet.
        /** @type {Set<number>} */
        const probeAt = probing && probeSpec !== null ? new Set() : NO_PROBES;
        if (probing && probeSpec !== null)
        {
            /** @type {number[]} */
            const candidates = [];
            recording.commands.forEach((command, at)=>{
                if (command.probe >= 0 && (probeSpec.from === null
                    || (command.probeDraw >= probeSpec.from
                        && command.probeDraw <= probeSpec.to)))
                {
                    candidates.push(at);
                }
            });
            const chosen = probeSpec.from === null
                ? candidates.slice(-PROBE_LIMIT)
                : candidates.slice(0, PROBE_LIMIT);
            for (const at of chosen)
            {
                probeAt.add(at);
            }
        }
        /**
         * The probed draws' read-backs: what the target held before the draw
         * and after it, resolved once the frame has been submitted.
         *
         * @type {{ dump: number,
         *           rect: { x: number, y: number, width: number, height: number },
         *           command: any,
         *           before: () => Promise<any>,
         *           after: (() => Promise<any>) | null }[]}
         */
        let probes = NO_ITEMS;
        try
        {
            /** @type {any} */
            let pass = null;
            /** @type {DrawTarget | null} */
            let passTarget = null;
            /** Whether the open pass holds its depth-stencil attachment read-only. */
            let passReadsDepth = false;
            /** @type {any} */
            let viewport = null;
            /** @type {any} */
            let scissor = null;
            let stencilReference = -1;
            /** @type {any} */
            let blendConstant = null;
            for (let at = 0; at < recording.commands.length; at++)
            {
                const command = recording.commands.items[at];
                if (command.kind === 'upload')
                {
                    // Read where the store keeps it: the staging copy is made
                    // before the call returns. A staged copy closes the pass
                    // it lands in.
                    command.room === null ? uploadKept(command) : uploadHeldSmall(command);
                    pass = null;
                    continue;
                }
                if (command.kind === 'clearCounts')
                {
                    frame.copyBuffer(geometryPasses.zeros(), 0, geometryPasses.counters(), 0, 8);
                    pass = null;
                    continue;
                }
                if (command.kind === 'check')
                {
                    if (!command.done)
                    {
                        checks = grown(checks);
                        checks.push({ command, readBack: frame.copyOut(command.ranges) });
                    }
                    pass = null;
                    continue;
                }
                if (command.kind === 'tally')
                {
                    tallies = grown(tallies);
                    tallies.push({ command, readBack: frame.copyOut([
                        { buffer: geometryPasses.counters(), offset: 0, size: 4 },
                        ...command.args ? [{ buffer: command.args.buffer,
                            offset: command.args.offset + 20, size: 4 }] : []]) });
                    pass = null;
                    continue;
                }
                if (command.kind === 'image')
                {
                    frame.copyTexture(command.from, command.to, command.size);
                    pass = null;
                    continue;
                }
                if (command.kind === 'reinterpret')
                {
                    frame.copyThroughBuffer(command.from, command.to, command.size,
                        command.bytes);
                    pass = null;
                    continue;
                }
                if (command.kind === 'carry')
                {
                    frame.copyTexture(
                        { texture: command.from, mipLevel: command.fromLevel,
                            origin: { x: 0, y: 0, z: command.fromFace } },
                        { texture: command.to, mipLevel: command.level,
                            origin: { x: 0, y: 0, z: command.face } },
                        { width: command.width, height: command.height,
                            depthOrArrayLayers: command.layers });
                    pass = null;
                    continue;
                }
                const outcome = /** @type {PromiseSettledResult<any>} */ (
                    outcomes.get(listed.items[command.pipeline]));
                if (outcome.status === 'rejected')
                {
                    lose(String(outcome.reason?.message ?? outcome.reason));
                    continue;
                }
                const pipeline = outcome.value;
                if (command.kind === 'dispatch')
                {
                    frame.dispatch({ pipeline: pipeline.gpu, label: command.label,
                        groups: groupsOf(pipeline, command.groups), grid: command.grid });
                    pass = null;
                    continue;
                }
                // Rendered on a condition the query it names did not meet.
                const condition = command.conditioned;
                if (condition && condition.query.available
                    && (condition.query.samples > 0) === condition.inverted)
                {
                    continue;
                }
                if (command.kind === 'depth')
                {
                    // Its words read in place: the write copies them into a buffer.
                    writeDepthKept(frame, command, pipeline);
                    pass = null;
                    continue;
                }
                if (command.kind === 'copy')
                {
                    copySurface(frame, pipeline, command.target, command.source,
                        command.sampler, command.uniforms, command.scissor);
                    pass = null;
                    continue;
                }
                if (probeAt.has(at))
                {
                    // A snapshot closes the pass, so the drawing pass is
                    // reopened over what the target holds.
                    probes = grown(probes);
                    probes.push({ dump: command.probe, rect: command.scissor, command,
                        before: frame.snapshot(colour), after: null });
                    pass = null;
                }
                // A draw can stay in the pass only if its depth access also agrees.
                const drawn = command.target;
                const readsDepth = command.readsDepth === true;
                if (!pass || passTarget !== drawn || passReadsDepth !== readsDepth)
                {
                    passTarget = drawn;
                    passReadsDepth = readsDepth;
                    // The stencil is another aspect, written still: a light marks in it the
                    // pixels it reached while reading the depth.
                    const depth = readsDepth ? DEPTH_READ : DEPTH_WRITE;
                    depth.view = drawn.depth?.view ?? null;
                    DRAWS_PASS.targets = drawn.colours;
                    DRAWS_PASS.occlusion = counting;
                    DRAWS_PASS.depthTarget = drawn.depth ?? undefined;
                    DRAWS_PASS.depthStencilAttachment = drawn.depth ? depth : undefined;
                    pass = frame.beginPass(DRAWS_PASS);
                    viewport = null;
                    scissor = null;
                    stencilReference = -1;
                    blendConstant = null;
                }
                pass.setPipeline(pipeline.gpu);
                if (command.blendConstant && !sameBlendConstant(blendConstant,
                    command.blendConstant))
                {
                    blendConstant = command.blendConstant;
                    pass.setBlendConstant(blendConstant);
                }
                if (!sameRect(viewport, command.viewport))
                {
                    viewport = command.viewport;
                    pass.setViewport(viewport);
                    scissor = null;
                }
                if (!sameRect(scissor, command.scissor))
                {
                    scissor = command.scissor;
                    pass.setScissor(scissor);
                }
                if (stencilReference !== command.stencilReference)
                {
                    stencilReference = command.stencilReference;
                    pass.setStencilReference(stencilReference);
                }
                const own = pass.uniforms(command.uniforms, uniformsInto[0]);
                const ofVertices = command.vertexUniforms
                    ? pass.uniforms(command.vertexUniforms, uniformsInto[1]) : null;
                const blocks = command.blocks ?? NO_BLOCKS;
                const memory = command.memory ?? NO_BLOCKS;
                if (blocks.length === 0 && memory.length === 0)
                {
                    pass.bindSet(0, pipeline.groups[0], command.set, own, 0, ofVertices,
                        VERTEX_PROGRAM_BINDING);
                }
                else
                {
                    let used = bindEntry(0, 0, own);
                    const { resources, words } = command.set;
                    for (let k = 0; k < resources.length; k++)
                    {
                        used = bindEntry(used, words[k * 2], resources[k]);
                    }
                    if (ofVertices)
                    {
                        used = bindEntry(used, VERTEX_PROGRAM_BINDING, ofVertices);
                    }
                    for (let k = 0; k < blocks.length; k++)
                    {
                        groupEntries[used++] = blocks[k];
                    }
                    for (let k = 0; k < memory.length; k++)
                    {
                        groupEntries[used++] = memory[k];
                    }
                    bindGroup(pass, pipeline.groups[0], used);
                }
                if (command.fragmentUniforms)
                {
                    fragmentEntries[0].resource = pass.uniforms(command.fragmentUniforms,
                        uniformsInto[2]);
                    pass.setBindings(FRAGMENT_PROGRAM_GROUP,
                        pipeline.groups[FRAGMENT_PROGRAM_GROUP], fragmentEntries);
                }
                for (let index = 0; index < command.slots.length; index++)
                {
                    pass.setVertexBuffer(index, command.slots[index].gpu,
                        command.slots[index].offset);
                }
                const slot = command.occluded ? pass.beginOcclusionQuery() : null;
                if (command.geometry)
                {
                    if (!command.fragmentUniforms)
                    {
                        pass.setBindings(FRAGMENT_PROGRAM_GROUP,
                            pipeline.groups[FRAGMENT_PROGRAM_GROUP], []);
                    }
                    pass.setBindings(GLSL_GEOMETRY_DRAW_GROUP,
                        pipeline.groups[GLSL_GEOMETRY_DRAW_GROUP], command.geometry.group);
                    pass.setIndexBuffer(command.geometry.indexBuffer.gpu,
                        command.geometry.indexBuffer.format, command.geometry.indexBuffer.offset);
                    pass.drawIndirect(command.geometry.args.gpu, command.geometry.args.offset,
                        true);
                }
                else if (command.tessellation)
                {
                    if (!command.fragmentUniforms)
                    {
                        pass.setBindings(FRAGMENT_PROGRAM_GROUP,
                            pipeline.groups[FRAGMENT_PROGRAM_GROUP], []);
                    }
                    pass.setBindings(GLSL_GEOMETRY_DRAW_GROUP,
                        pipeline.groups[GLSL_GEOMETRY_DRAW_GROUP], command.tessellation.group);
                    pass.drawIndirect(command.tessellation.args.gpu,
                        command.tessellation.args.offset, false);
                    tessellatedDraws = grown(tessellatedDraws);
                    tessellatedDraws.push(command.tessellation);
                }
                else if (command.indices)
                {
                    pass.setIndexBuffer(command.indices.gpu, command.indices.format,
                        command.indices.offset);
                    if (command.counted)
                    {
                        pass.drawIndirect(command.counted.gpu, command.counted.offset, true);
                    }
                    else
                    {
                        pass.drawIndexed(command.count, command.instances, command.first,
                            command.baseVertex);
                    }
                }
                else if (command.counted)
                {
                    pass.drawIndirect(command.counted.gpu, command.counted.offset, false);
                }
                else
                {
                    pass.draw(command.count, command.instances, command.first);
                }
                if (command.occluded)
                {
                    if (slot !== null)
                    {
                        pass.endOcclusionQuery();
                    }
                    slots = grown(slots);
                    slots.push([command.occluded, slot]);
                }
                if (probeAt.has(at))
                {
                    probes[probes.length - 1].after = frame.snapshot(colour);
                    pass = null;
                }
            }
            if (tessellatedDraws.length > 0)
            {
                // Every draw's asked room in one read, after the draws.
                roomRead = frame.copyOut(tessellatedDraws.map(drawn=>({ buffer: drawn.args.gpu,
                    offset: drawn.args.offset + tessellationPasses.askedOffset, size: 8 })));
            }
            if (read)
            {
                copied = frame.snapshot(read);
            }
            if (counting)
            {
                counted = frame.occlusionResults();
            }
            // A frame drawn for a read shows nothing.
            const shownBy = show ? outcomes.get(show) : null;
            if (shownBy?.status === 'fulfilled')
            {
                copySurface(frame, shownBy.value, shown, colour, showSamplerFor());
                frame.present(shown);
            }
            else if (shownBy)
            {
                lose(String(shownBy.reason?.message ?? shownBy.reason));
            }
        }
        finally
        {
            // Ended whatever happened, or every later frame fails at beginFrame.
            frame.end();
            releaseKept(recording);
            recording.replayed?.();
        }
        countLater(recording, tallies, slots, counted);
        if (probes.length || checks.length || roomRead)
        {
            return readResults(recording, probes, checks, tessellatedDraws, roomRead, copied);
        }
        return freedAfter(recording, copied);
    };

    /**
     * The surface read at a recording's end, and the recording freed once that has come: a
     * read that fails is its recording's failure (`failed`), which must be nobody else's then.
     *
     * @param {Recording} recording @param {(() => Promise<any>) | null} copied
     */
    const freedAfter = (recording, copied)=>{
        if (!copied)
        {
            freeRecording(recording);
            return undefined;
        }
        return freedWith(copied(), recording);
    };
    /** Apart, as its closure would make a scope for every frame with nothing copied out.
     * @param {Promise<any>} shot @param {Recording} recording */
    const freedWith = (shot, recording)=>shot.then(read=>{
        freeRecording(recording);
        return read;
    });

    /**
     * Finish draws that need their submitted results before they can be released.
     * @param {Recording} recording @param {any[]} probes
     * @param {{ command: any, readBack: () => Promise<Uint8Array[]> }[]} checks
     * @param {any[]} tessellatedDraws @param {(() => Promise<Uint8Array[]>) | null} roomRead
     * @param {(() => Promise<any>) | null} copied
     */
    const readResults = async(recording, probes, checks, tessellatedDraws, roomRead, copied)=>{
        for (let at = 0; at < probes.length; at++)
        {
            const probe = probes[at];
            const before = await probe.before();
            const after = probe.after ? await probe.after() : null;
            recording.dump[probe.dump] += ` before=${describeSnapshot(before, probe.rect)}`
                + (after ? ` after=${describeSnapshot(after, probe.rect)}` : '')
                + ` census=[${probe.command.probeTextures.map(describeCensus).join(' ')}]`;
        }
        for (let k = 0; k < checks.length; k++)
        {
            const { command, readBack } = checks[k];
            // Once: a frame replayed again (a frozen frame) has its line already.
            command.done = true;
            const held = await readBack().catch(error=>String(error?.message ?? error));
            recording.dump[command.dump] += typeof held === 'string'
                ? ` gpu=not measured (${held})` : ` ${describeHeld(command.ranges, held)}`;
        }
        if (roomRead)
        {
            // Not waited for: the room grows for later draws, and this frame's
            // replay goes on meanwhile.
            const asked = tessellatedDraws.map(drawn=>drawn.asked);
            roomRead().then(results=>tessellationPasses.grow(results.map((bytes, k)=>({
                asked: asked[k], words: new Uint32Array(bytes.buffer, bytes.byteOffset, 2) }))))
                .catch(()=>{});
        }
        return freedAfter(recording, copied);
    };

    /**
     * The frames sent and not counted yet, the first sent first: each settles once its
     * queries are, and none fails.
     *
     * @type {Promise<void>[]}
     */
    const uncounted = [];

    /**
     * What a recording's counts come to, read back beside the frames sent after it, which
     * would leave the GPU idle waiting, and added in the order those were sent.
     *
     * @param {Recording} recording
     * @param {{ command: any, readBack: () => Promise<Uint8Array[]> }[]} tallies
     * @param {[OcclusionCount, number | null][]} slots
     * @param {(() => Promise<number[]>) | null} read
     */
    const countLater = (recording, tallies, slots, read)=>{
        const { ending } = recording;
        if (tallies.length > 0 || slots.length > 0 || ending !== null)
        {
            recording.ending = null;
            uncounted.push(countAfter(uncounted.at(-1), tallies, slots,
                slots.length > 0 ? read : null, ending ?? NO_ITEMS));
        }
    };

    /**
     * A slot past the set counts its draw as passing; a count that never came finishes its
     * queries all the same.
     *
     * @param {Promise<void> | undefined} before
     * @param {{ command: any, readBack: () => Promise<Uint8Array[]> }[]} tallies
     * @param {[OcclusionCount, number | null][]} slots
     * @param {(() => Promise<number[]>) | null} read @param {OcclusionCount[]} ending
     */
    const countAfter = async(before, tallies, slots, read, ending)=>{
        // Both asked for before either is waited for.
        const counting = read?.().catch(error=>{
            lose(`an occlusion query's count did not come: ${error?.message ?? error}`);
            return null;
        });
        const tallied = await Promise.all(tallies.map(({ readBack })=>
            readBack().catch(()=>null)));
        const counts = await counting;
        await before;
        for (const [k, results] of tallied.entries())
        {
            const { written, generated } = tallies[k].command;
            if (written)
            {
                written.samples += sampleWord(results?.[0]);
            }
            if (generated)
            {
                generated.samples += sampleWord(results?.[1]);
            }
        }
        for (const [query, slot] of slots)
        {
            if (slot === null)
            {
                diverge('an occlusion query counted past the frame\'s set of slots, and'
                    + ' those draws were counted as passing');
            }
            query.samples += slot === null ? 1 : counts?.[slot] ?? 0;
        }
        for (const query of ending)
        {
            query.finish();
        }
        uncounted.shift();
    };

    /** @param {Uint8Array | undefined} bytes */
    const sampleWord = bytes=>(bytes ? new DataView(bytes.buffer, bytes.byteOffset, 4)
        .getUint32(0, true) : 0);

    /**
     * The count a recording's replay waits for, or null: one a draw of its is conditional on,
     * or, with `MOST_UNCOUNTED` frames out, the oldest's.
     *
     * @param {Recording} recording @returns {Promise<void> | null}
     */
    const countAwaited = recording=>{
        if (uncounted.length >= MOST_UNCOUNTED)
        {
            return uncounted[0];
        }
        const { conditions: on } = recording;
        for (let k = 0; k < on.length; k++)
        {
            const query = on[k];
            // One ending in this very recording is counted after it.
            if (!query.available && !recording.ending?.includes(query))
            {
                return query.done;
            }
        }
        return null;
    };

    /**
     * Replays what the context recorded so far where `query` ended in it: a recording gone
     * already is only to be counted, and the one open since is no part of it.
     *
     * @param {object} context @param {OcclusionCount} query
     */
    const replayQuery = (context, query)=>{
        const surfaces = drawables.get(context);
        if (surfaces && openOf(context)?.ending?.includes(query))
        {
            void flush(context, surfaces, null);
        }
    };

    /** The cut a recording still open is sent if it was begun before, for `sendLongOpen`. */
    let openSince = 0;
    /** Sends each recording begun before `openSince`, the first begun first. */
    const sendLongOpen = ()=>{
        for (let k = 0; k < recordings.length; k++)
        {
            const { context, cut } = recordings[k];
            const surfaces = drawables.get(context);
            if (surfaces && cut < openSince)
            {
                // Sent through `cutOff`, which looks for those older than this one.
                const since = openSince;
                void flush(context, surfaces, null);
                openSince = since;
                k = -1;
            }
        }
    };

    /**
     * What the context recorded so far, cut off to be replayed. What is let go of waits for
     * the recordings of every context, so one left open for long, by a thread that loads and
     * never swaps, is sent first.
     *
     * @param {object} context
     * @returns {Recording}
     */
    const cutOff = context=>{
        const recording = recordingOf(context);
        for (let k = recordings.indexOf(recording) + 1; k < recordings.length; k++)
        {
            recordings[k - 1] = recordings[k];
        }
        recordings.pop();
        recording.held = heldBy(recording);
        waiting.recordings++;
        waiting.bytes += recording.held;
        openSince = recording.cut - OPEN_CUTS;
        sendLongOpen();
        backend.markPresent(undefined, recording.cut);
        return recording;
    };

    /** The replay of the last recording sent for holding its fill, until `takeFilled`.
     * @type {Promise<any> | null} */
    let filled = null;
    /**
     * The surfaces of a context that draws, clears or copies, null for one with none. Asked
     * before the call records anything: a recording that holds its fill, of a context that
     * never swaps, is sent here.
     *
     * @param {object} context
     * @returns {DrawableSurfaces | null}
     */
    const recordingInto = context=>{
        const surfaces = drawables.get(context) ?? null;
        const open = openOf(context);
        if (surfaces && open && heldBy(open) + backend.frames.aside - open.aside
            > RECORDING_BYTES)
        {
            stats.filled++;
            filled = flush(context, surfaces, null);
        }
        return surfaces;
    };

    /**
     * Replays what the context recorded so far now, in a frame of its own
     * that shows nothing; what it draws next goes into a recording of its
     * own over the result.
     *
     * @param {object} context @param {DrawableSurfaces} surfaces
     * @param {any} read  a surface to copy out at the frame's end, or null
     * @returns {Promise<{ width: number, height: number, data: Uint8Array } | null>}
     */
    const flush = (context, surfaces, read)=>{
        const recording = cutOff(context);
        const colour = surfaces.colour;
        /** @type {{ width: number, height: number, data: Uint8Array } | null} */
        let shot = null;
        return waitForFrame(recording, Promise.resolve(chain).then(async()=>{
            shot = await replay(recording, colour, null, read) ?? null;
        })).then(()=>shot);
    };

    /** @param {any} a @param {any} b */
    const sameBlendConstant = (a, b)=>a !== null && a.r === b.r && a.g === b.g && a.b === b.b
        && a.a === b.a;

    /** @param {any} a @param {any} b */
    const sameRect = (a, b)=>a !== null && a.x === b.x && a.y === b.y && a.width === b.width
        && a.height === b.height && a.minDepth === b.minDepth && a.maxDepth === b.maxDepth;

    /** @param {any} texture */
    const spillIdle = texture=>{
        if (texture.copy === undefined)
        {
            texture.levels?.forEach(spillLevel, texture);
        }
    };
    /** @this {any} @param {any} image */
    function spillLevel(image){
        levelSpill.spill(this, image);
    }

    const computes = createGlCompute({
        backend,
        memory: glMemory,
        wrote: context=>{
            const surfaces = drawables.get(context);
            if (surfaces)
            {
                void flush(context, surfaces, null);
            }
        },
        attached: context=>drawables.has(context),
        recordingOf: context=>recordingOf(context),
        mvpFor,
        // A compute stage has no window to flip into.
        uniformsOf: (context, scene, mvp)=>uniformsOf(scene.arena, context, scene, mvp,
            { flipped: false, height: 1 }).floats(),
        glslUniforms: (plan, executable, scene, mvp)=>glslUniforms(scene.arena, plan,
            executable, scene, mvp).floats(),
        uniform: backend.uniformAddress,
        textureForSampler: (scene, executable, entry)=>boundToSampler(scene, executable,
            entry.sampler) ?? incompleteOf(entry),
        textureFor: (texture, recording)=>textureFor(texture, recording),
        samplerFor: (texture, filtered, compared)=>samplerFor(texture, filtered, compared),
        uniformBlocksFor: (scene, executable, blocks, recording)=>uniformBlocksFor(scene,
            executable, blocks, recording),
        samplerSwizzlesOf: scene=>texturesSampled(scene).swizzles,
        bufferFor: buffer=>bufferFor(buffer),
        dispatchAll: (recording, work)=>dispatchAll(recording, /** @type {any} */ (work)),
        diverge: (detail, severity)=>(severity === 'loss' ? lose(detail) : diverge(detail)),
    });

    const renderer = {
        /**
         * A compute dispatch of the current program (4.3 chapter 19),
         * recorded in its turn among the context's draws.
         *
         * @param {object} context
         * @param {{ grid: [number, number, number] }
         *     | { indirect: { buffer: import('./objects.js').BufferObject, offset: number } }}
         *     request
         * @param {() => import('./pipeline.js').Scene} sceneOf
         * @returns {boolean} whether it was recorded
         */
        dispatchCompute(context, request, sceneOf){
            recordingInto(context);
            return computes.dispatch(context, request,
                { ...sceneOf(), arena: recordingOf(context).uniforms });
        },

        /**
         * A buffer object's bytes as the device holds them, once every
         * command the context recorded so far has run: what a read of a
         * buffer a shader or transform feedback wrote takes. Null where the
         * device has no copy of it.
         *
         * @param {object} context @param {import('./objects.js').BufferObject} buffer
         * @returns {Promise<Uint8Array | null> | null}
         */
        readBuffer(context, buffer){
            const held = backedRecord(buffer);
            const { size } = buffer;
            if (!held || size === 0)
            {
                return null;
            }
            const backing = held.gpu;
            const surfaces = drawables.get(context);
            const recorded = surfaces && openOf(context)
                ? flush(context, surfaces, null) : Promise.resolve(chain);
            /** @type {Uint8Array | null} */
            let bytes = null;
            return queued(recorded.then(async()=>{
                const frame = backend.beginFrame({ cut: null });
                const read = frame.copyOut([{ buffer: backing.gpu, offset: 0, size }]);
                frame.end();
                [bytes] = await read();
            }).catch(error=>{
                lose(error instanceof Error ? error.message : String(error));
            })).then(()=>bytes);
        },
        /**
         * A level's texels as the device holds them, once every command the
         * context recorded so far has run: what a read-back of a level whose
         * texels were let go here, or which the device wrote, answers. RGBA,
         * its rows in the level's order. Null where the device holds the level
         * in no RGBA copy of its shape.
         *
         * @param {object} context @param {import('./objects.js').TextureObject} texture
         * @param {number} key  the level's key (`levelKey`)
         * @returns {Promise<Uint8Array | null> | null}
         */
        readLevel(context, texture, key){
            const image = texture.levels.get(key);
            if (!image)
            {
                return null;
            }
            // A level the device holds as BC blocks: they are read back and decoded, as the
            // blocks the program gave would decode.
            return readSurface(context, texture, key, null, bytes=>(image.home?.format
                .startsWith('bc') ? decodeS3tc(bytes, /** @type {number} */ (
                    image.compressedFormat), image.width, image.height)
                : image.home?.format === TEXTURE_FORMAT ? bytes : null));
        },

        /**
         * The blocks of a level the device holds as BC, read back: the very
         * bytes the program gave, rows of whole blocks. Null where the device
         * holds it in no BC copy, or texels were written into it since.
         *
         * @param {object} context @param {import('./objects.js').TextureObject} texture
         * @param {number} key  the level's key (`levelKey`)
         * @returns {Promise<Uint8Array | null> | null}
         */
        readBlocks(context, texture, key){
            const image = texture.levels.get(key);
            const format = image?.compressed ? image.home?.format : undefined;
            return format?.startsWith('bc') ? readSurface(context, texture, key, format) : null;
        },

        /**
         * A sized level's bytes as the device holds them, where its bytes there are the
         * level's own (`home` `asData`): its data, every slice. Null elsewhere.
         *
         * @param {object} context @param {import('./objects.js').TextureObject} texture
         * @param {number} key  the level's key (`levelKey`)
         * @returns {Promise<Uint8Array | null> | null}
         */
        readData(context, texture, key){
            const image = texture.levels.get(key);
            const home = image?.home;
            return home?.asData && !image?.sized?.compressed
                ? readSurface(context, texture, key, home.format) : null;
        },

        /**
         * A buffer object the program deleted: its GPU copy goes back once the
         * frames that drew from it are submitted.
         *
         * @param {import('./objects.js').BufferObject} buffer
         */
        releaseBuffer(buffer){
            const held = backedRecord(buffer);
            if (held)
            {
                backend.releaseDynamicBuffer?.(held.gpu);
                held.gpu = null;
            }
        },

        /**
         * Backs a context's drawable with a colour pair and a depth-stencil
         * surface of its size. A window's buffers are the window's, as on
         * Windows: every context made current on it draws into and reads the
         * same ones, and they outlive the contexts; a drawable of another
         * size gets new ones.
         *
         * @param {object} context
         * @param {{ width: number, height: number, key?: string,
         *     read?: { width: number, height: number, key?: string } | null }} drawable
         *     `key` names the window; without one the buffers are the context's
         *     alone. `read` is the read DC's drawable, where it is another.
         */
        attach(context, drawable){
            const surfaces = surfacesFor(drawable);
            useSurfaces(drawables, context, surfaces);
            // WGL_ARB_make_current_read: what the default framebuffer is read
            // from is the read DC's window.
            useSurfaces(readers, context, drawable.read ? surfacesFor(drawable.read) : surfaces);
        },

        /** A window or a pbuffer destroyed. @param {string} key */
        forgetDrawable(key){
            const held = windows.get(key);
            if (held)
            {
                windows.delete(key);
                held.kept = false;
                letGoOfUnused(held);
            }
        },

        /** A context deleted: it uses no surfaces more. @param {object} context */
        detach(context){
            useSurfaces(drawables, context, null);
            useSurfaces(readers, context, null);
        },

        /** @param {object} context */
        attached: context=>drawables.has(context),

        /**
         * A texture's levels given or changed by a call (`kernel.levelsGiven`):
         * the texture given before it, now done with, goes to the device, and
         * the levels it let go of are not held here until a draw samples it.
         * Levels given one after another to one texture go up together.
         *
         * @param {object} context @param {import('./objects.js').TextureObject} texture
         * @param {(texture: import('./objects.js').TextureObject) => boolean} alive
         */
        levelsGiven(context, texture, alive){
            if (lastGiven.texture !== texture)
            {
                uploadGiven();
                lastGiven.context = context;
                lastGiven.texture = texture;
                lastGiven.alive = alive;
            }
        },
        uploadGiven,

        /**
         * A texture deleted and referred to by nothing (`kernel.textureGone`): its
         * GPU copy goes back once the frames that drew with it are submitted.
         *
         * @param {import('./objects.js').TextureObject} texture
         */
        textureGone(texture){
            if (lastGiven.texture === texture)
            {
                forgetGiven();
            }
            if (byName.get(texture.name) === texture)
            {
                byName.delete(texture.name);
            }
            replaceCopy(texture);
        },
        renderbufferGone,

        clear,
        blit,
        generateMipmap,
        drawArrays,
        /** @param {string} why @param {number} vertices */
        noteAssembled(why, vertices){
            stats.assembled.draws++;
            stats.assembled.vertices += vertices;
            stats.assembled.byReason[why] = (stats.assembled.byReason[why] ?? 0) + 1;
        },
        draw: drawAssembled,
        drawImmediate,
        copyToTexture,
        takeKept,
        copyImage,

        /**
         * Whether a level's content is the device's alone: its texels or
         * blocks let go once uploaded, or the level drawn or copied into
         * there. What this side holds of it is not what a read-back answers.
         *
         * @param {import('./objects.js').TextureLevel} level @returns {boolean}
         */
        deviceHolds: level=>level.home !== undefined,

        /**
         * The frame recorded since the last swap is replayed and shown; the
         * next one draws into the other colour surface.
         *
         * @param {object} context
         * @returns {boolean} whether a drawable received the frame
         */
        present(context){
            const target = drawables.get(context);
            if (!target)
            {
                return false;
            }
            const recording = cutOff(context);
            newest = recording;
            stats.frames++;
            if (stats.frames % KEPT_FRAMES === 0)
            {
                releaseSpares();
            }
            if (dumpDraws)
            {
                dumpLine(recording, `frame ${stats.frames - 1}: draws=${recording.drawCount}`
                    + ` clears=${recording.clears} copies=${recording.copies}`
                    + ` refused=${recording.refused} skipped=${recording.skipped}`
                    + ` cut=${recording.cutDraws}`
                    + (maxDraws >= 0 ? ` (max-draws ${maxDraws})` : ''));
                lastDump = recording.dump;
                if (dumpEvery > 0 && (stats.frames - 1) % dumpEvery === 0)
                {
                    // The lines themselves: the checks land on them once the frame is replayed.
                    dumps.push({ frame: stats.frames - 1, lines: recording.dump });
                    if (dumps.length > DUMPS_KEPT)
                    {
                        dumps.shift();
                    }
                }
                if (liveDump !== null && liveDump.dumpFrames > 0)
                {
                    liveDump.dumpFrames--;
                    if (liveDump.dumpFrames === 0)
                    {
                        liveDump.written?.(recording.dump, stats.frames - 1);
                    }
                }
            }
            liveSwitches(stats.frames);
            const shown = target.shown[target.current];
            target.current ^= 1;
            // Every double-buffered format promises PFD_SWAP_EXCHANGE.
            // The old front becomes the back. Commands already queued keep
            // their target, so exchange the targets the drawable owns.
            const colour = target.colour;
            if (target.front)
            {
                const back = target.target;
                target.target = target.front;
                target.colour = target.target.colours[0];
                target.front = back;
            }
            presentFrame(recording, colour, shown);
            // Asked, the next frame's draws name what they bind; at its end the
            // textures are read.
            if (snapshotWanted)
            {
                for (const id of snapshotWanted)
                {
                    snapshotTexture(id);
                }
                snapshotWanted = null;
            }
            else if (liveDump?.snapshot)
            {
                snapshotWanted = liveDump.snapshot.split(',').filter(Boolean);
                liveDump.snapshot = '';
            }
            return true;
        },

        /**
         * glReadPixels' colour on the device: what the context drew so far is
         * drawn now, and the read framebuffer's read buffer -- or the window's
         * back buffer -- copied out once it is. Null for a context with no
         * drawable, or a read buffer that is no colour image this renderer
         * reads.
         *
         * @param {object} context
         * @param {{ x: number, y: number, width: number, height: number }} rect
         *     in window coordinates, y up
         * @param {any} readFbo  the read framebuffer object, or null for the window's
         * @param {{ width: number, height: number, key?: string }} [drawable]  another
         *     drawable's colour to read in place of the context's: a pbuffer bound
         *     as a texture (WGL_ARB_render_texture)
         * @returns {Promise<Uint8Array | null> | null} the rectangle as RGBA, its bottom
         *     row first, zero where it lies outside the buffer
         */
        readPixels(context, rect, readFbo, drawable){
            const surfaces = drawables.get(context);
            if (!surfaces)
            {
                return null;
            }
            const recording = recordingOf(context);
            const source = drawable ? sourceOf(surfacesFor(drawable), null, recording)
                : sourceOf(readers.get(context) ?? surfaces, readFbo, recording);
            if (!source)
            {
                return null;
            }
            const attachment = readFbo ? readFbo.attachments.get(readFbo.readBuffer) : null;
            const read = { texture: source.view.texture, width: source.width,
                height: source.height, format: source.view.format,
                mipLevel: attachment?.kind === 'texture' ? attachment.level : 0,
                layer: attachment?.kind === 'texture' ? attachment.face : 0 };
            const { flipped } = source;
            const swapped = read.format === COLOUR_FORMAT;
            if (!swapped && read.format !== TEXTURE_FORMAT)
            {
                return null;
            }
            return flush(context, surfaces, read).then(shot=>{
                if (!shot)
                {
                    return null;
                }
                const { width, height } = rect;
                const out = new Uint8Array(width * height * 4);
                const taken = /** @type {{ width: number, height: number, data: Uint8Array }} */ (shot);
                for (let row = 0; row < height; row++)
                {
                    const y = rect.y + row;
                    if (y < 0 || y >= taken.height)
                    {
                        continue;
                    }
                    const line = flipped ? y : taken.height - 1 - y;
                    for (let column = 0; column < width; column++)
                    {
                        const x = rect.x + column;
                        if (x < 0 || x >= taken.width)
                        {
                            continue;
                        }
                        const from = (line * taken.width + x) * 4;
                        const to = (row * width + column) * 4;
                        out[to] = taken.data[from + (swapped ? 2 : 0)];
                        out[to + 1] = taken.data[from + 1];
                        out[to + 2] = taken.data[from + (swapped ? 0 : 2)];
                        out[to + 3] = taken.data[from + 3];
                    }
                }
                return out;
            });
        },

        /**
         * What glBeginTransformFeedback does: each buffer of the capture
         * written from the start of its range again.
         *
         * @param {object} context
         * @param {NonNullable<import('./pipeline.js').Scene['feedback']>} session
         */
        beginFeedback(context, session){
            const recording = recordingOf(context);
            const set = geometryPasses.begin(session.buffers.map(bound=>(bound
                ? { object: bound.buffer, offset: bound.offset } : null)));
            if (set)
            {
                dispatchAll(recording, [set]);
            }
        },

        /**
         * Counts the context's primitives into `query` (a target's of
         * PRIMITIVES_GENERATED and TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN), or
         * stops counting them (null).
         *
         * @param {object} context @param {number} target @param {OcclusionCount | null} query
         */
        countFeedback(context, target, query){
            const counts = feedbackCounts.get(context) ?? { generated: null, written: null };
            counts[target === PRIMITIVES_GENERATED ? 'generated' : 'written'] = query;
            feedbackCounts.set(context, counts);
        },

        /**
         * A query that counts primitives ended: finished once what was
         * recorded up to here has been replayed and counted.
         *
         * @param {object} context @param {OcclusionCount} query
         */
        endCount(context, query){
            (recordingOf(context).ending ??= []).push(query);
        },

        /**
         * Counts the samples the context's draws pass into `query` until
         * `endQuery` (glBeginQuery of an occlusion target).
         *
         * @param {object} context @param {OcclusionCount} query
         */
        beginQuery(context, query){
            activeQueries.set(context, query);
        },

        /**
         * Makes the context's draws and clears conditional on `query` from
         * here (glBeginConditionalRender), or not (null). A query the
         * recording still open ended is replayed first, so that its count is
         * known when the draws on it are.
         *
         * @param {object} context
         * @param {CountedQuery | null} query
         * @param {boolean} inverted
         */
        condition(context, query, inverted){
            if (!query)
            {
                conditions.delete(context);
                return;
            }
            conditions.set(context, { query, inverted });
            if (!query.available)
            {
                replayQuery(context, query);
            }
        },

        replayQuery,

        /**
         * Replays what the context recorded so far now: a result waited for.
         *
         * @param {object} context
         */
        flushContext(context){
            const surfaces = drawables.get(context);
            if (surfaces && openOf(context))
            {
                void flush(context, surfaces, null);
            }
        },

        /**
         * Ends the context's count: the query is finished once what was
         * recorded up to here has been replayed and counted.
         *
         * @param {object} context @param {OcclusionCount} query
         */
        endQuery(context, query){
            activeQueries.delete(context);
            const recording = recordingOf(context);
            (recording.ending ??= []).push(query);
        },

        /**
         * A fence (glFenceSync): signalled once every command the context
         * recorded before it has been replayed -- what the program gave the
         * calls before it was copied when they were made, so nothing it holds
         * is read after that. `flush` replays what the context recorded so
         * far now rather than at the next swap.
         *
         * @param {object} context
         * @returns {{ signalled: () => boolean, done: Promise<void>, flush: () => void }}
         */
        fence(context){
            const recording = openOf(context);
            let signalled = false;
            /** @type {Promise<void>} */
            const done = (recording
                ? new Promise(resolve=>{
                    const earlier = recording.replayed;
                    recording.replayed = ()=>{
                        earlier?.();
                        resolve(undefined);
                    };
                })
                : Promise.resolve(chain)).then(()=>{
                signalled = true;
            });
            return {
                signalled: ()=>signalled,
                done,
                // Everything the context recorded so far, as glFlush would.
                flush: ()=>{
                    const surfaces = drawables.get(context);
                    if (openOf(context) && surfaces)
                    {
                        void flush(context, surfaces, null);
                    }
                },
            };
        },

        /** Null once all queued replays have run. */
        settled: ()=>chain,

        /**
         * What the call that filled a recording waits for, once: a replay runs when the
         * program's thread yields, and one turn of it may record without end.
         *
         * @returns {Promise<any> | null}
         */
        takeFilled(){
            const wait = filled;
            filled = null;
            return wait;
        },

        /**
         * The texels of the given textures that no draw has needed, and the
         * blocks of those kept compressed, handed to the texel store, which
         * moves them into the run's cache: a level's bytes wait there under a
         * key, and their first reader through the property takes them back as
         * they were (the property is a plain value again), so a write into the
         * level in place, a decode or a read-back meets the same bytes; the
         * first draw's upload of a level it then lets go of reads them in
         * place. Small levels stay: a key costs more.
         * `alive` is every texture alive: the levels waiting there of one not
         * among them, which the program deleted, are let go of.
         *
         * @param {Pick<import('./alive-textures.js').AliveTextures, 'has' | 'forEach'>} alive
         */
        spill(alive){
            if (!texelStore.cached)
            {
                return;
            }
            levelSpill.forget(alive);
            alive.forEach(spillIdle);
        },

        /**
         * What the given textures' levels hold of texels and blocks here, by
         * why: a texture never drawn (no copy on the device yet), a level past
         * what its device copy took, and the rest (a dump or probe keeping
         * them), and the compressed blocks kept, those of undrawn textures
         * apart. Read without taking anything back from the run's cache.
         *
         * @param {{ forEach: (visit: (texture: any) => void) => void }} all
         */
        heldTexels(all){
            const held = { textures: 0, undrawn: 0, undrawnBytes: 0, pastChainBytes: 0,
                keptBytes: 0, blockBytes: 0, undrawnBlockBytes: 0, cachedLevels: 0 };
            all.forEach(texture=>{
                held.textures++;
                const copy = texture.copy;
                for (const [key, image] of texture.levels ?? [])
                {
                    const texels = ownBytes(image, 'texels');
                    const bytes = texels?.byteLength ?? 0;
                    const blocks = ownBytes(image, 'compressed')?.bytes?.byteLength ?? 0;
                    held.blockBytes += blocks;
                    held.undrawnBlockBytes += copy === undefined ? blocks : 0;
                    if (levelSpill.waits(image))
                    {
                        held.cachedLevels++;
                    }
                    if (bytes === 0)
                    {
                        continue;
                    }
                    if (copy === undefined)
                    {
                        held.undrawnBytes += bytes;
                    }
                    else if (key % FACE_STRIDE >= copy.levels)
                    {
                        held.pastChainBytes += bytes;
                    }
                    else
                    {
                        held.keptBytes += bytes;
                    }
                }
                held.undrawn += copy === undefined ? 1 : 0;
            });
            return held;
        },

        diagnostics: ()=>({
            ...stats,
            pipelinePart: { ...stats.pipelinePart, held: drawPipelines.held() },
            texturesPart: { ...sampledCounts },
            setPart: { ...setCounts, held: setsMet.held() },
            pipelineWaits: pipelineWaits.report(),
            // Texels and blocks moved into the run's cache while undrawn, and taken back.
            spills: texelStore.cached ? { ...levelSpill.figures(), store: texelStore.figures() }
                : 'no cache',
            // What the store holds and has done, the frames' bytes kept for their replays
            // among it.
            keptTexels: texelStore.figures(),
            texelsHeld: texelStore.line(),
            resident: pipelines.stats().held,
            samplers: samplers.size,
            keptSpares: { count: keptSpares.length, bytes: keptSpareBytes },
            unflushed,
            waiting: { ...waiting },
            failures: [...failures],
            // Draws through the tessellator, the room its buffers have, and
            // the frames that drew fewer patches than they were given.
            tessellation: tessellationPasses.diagnostics(),
            // Empty unless the build asked for a dump; the probe texts of the
            // frame's draws land on its lines as the replay resolves them.
            lastDump,
            // The same, every `dumpEvery`-th frame.
            dumpEvery,
            ...(dumpEvery > 0
                ? { dumps: dumps.map(({ frame, lines })=>({ frame, lines: lines.slice() })) }
                : {}),
        }),
    };
    // Where this renderer is played in the graphics worker, its figures are asked there
    // (`app.debug.devices`): the recorded side's answer may not cross at a run's end.
    liveDump?.devices?.add(renderer.diagnostics);
    return renderer;
}
