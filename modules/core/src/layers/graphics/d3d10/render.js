/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a Direct3D 10 device draws with.
 *
 * The device in `device.js` decides what is legal; this decides what the GPU
 * is told. Between the two is a record: every clear and draw is written down
 * with the whole state it depends on, and a present -- or a flush, which shows
 * nothing -- replays the record onto one backend frame once every pipeline it
 * needs has been built. The replay is
 * where the backend's rules are honoured -- one encoder, one submit, a pass per
 * change of target -- and the record is what a test reads back to know what was
 * drawn.
 *
 * Every resource keeps a host copy of its bytes. That is what a map hands out
 * and an unmap reads back, what a copy between resources moves, and what an
 * upload sends. A resource the GPU wrote -- a render target, or one the GPU
 * copied or filtered into -- has no host copy worth reading, so a copy out of
 * one is recorded for the GPU to make in its turn, and one into a staging
 * resource is read back after the frame that holds it is submitted.
 *
 * What this cut does not do is stated where it is decided, each as a divergence
 * that names the call: wireframe fill, geometry shaders, stream output,
 * predication, and multisampling.
 */

import { createHeldByHolder, heldKind } from './held-bytes.js';
import { ByteWindow, GuestSpan, noteRead, putBytes, putRows, viewOf as spanOf }
    from '../internal/guest-span.js';
import { verifyGuestRange } from '../../../system/port.js';
import {
    D3D10_BIND, D3D10_CPU_ACCESS, D3D10_MAP,
    D3D10_BLEND, D3D10_BLEND_OP, D3D10_CLEAR, D3D10_COMPARISON, D3D10_CULL_MODE,
    D3D10_DEPTH_WRITE_MASK, D3D10_FILL_MODE, D3D10_FILTER, D3D10_FILTER_ANISOTROPIC_BIT,
    D3D10_FILTER_COMPARISON_BIT, D3D10_INPUT_CLASSIFICATION, D3D10_PRIMITIVE_TOPOLOGY,
    D3D10_RESOURCE_DIMENSION, D3D10_RESOURCE_MISC, D3D10_STENCIL_OP, D3D10_TEXTURE_ADDRESS,
    D3D10_USAGE,
    D3D10_APPEND_ALIGNED_ELEMENT, D3D11_BIND_UNORDERED_ACCESS, D3D11_BUFFER_UAV_FLAG,
    D3D11_DSV_FLAG, D3D11_RESOURCE_MISC, D3D_FEATURE_LEVEL, DXGI_FORMAT, FORMAT_INFO, formatPitch,
} from './constants.js';
import { channelsOf, clearElement, clearTexel } from './uavclear.js';
import { SO_NO_RASTERIZED_STREAM } from './streamout.js';

/** The most bytes a constant buffer has: 4096 registers of sixteen. */
const MOST_CONSTANT_BYTES = 65536;

/** A stage that writes through no views. @type {readonly any[]} */
const NO_VIEWS = Object.freeze([]);
/** The strides of a draw that fetches no vertex. @type {number[]} */
const NO_STRIDES = [];
/** What the last look at a mapped resource found changed (`guestWritten`). */
const CHANGED = { start: 0, end: 0 };
/** Of a draw with no stage before the rasterizer. */
const NO_FACTS = Object.freeze({ positioned: false, layered: false, routed: false });
/** What each group a draw binds is said to be of. */
const STAGE_LABELS = Object.freeze(['d3d10:vs', 'd3d10:ps', 'd3d10:ds', 'd3d10:undefined']);

/**
 * The most bytes an input element reads past its slot's stride: a 32-bit
 * four-component element at the largest aligned offset an element may have.
 */
const UNBOUND_ATTRIBUTE_BYTES = 2048 + 16;
import { blocksToAstc, hasFourthColour } from '../webgpu/internal/astc.js';
import { wordsOf as wordsIn } from '../internal/buffer-words.js';
import { convertTexels, convertedTexelBytes, isSixteenBit, isThreeWords, programTexelBytes,
    sixteenBitFromFloats, threeWordsFromFour }
    from './blocks.js';
import {
    INDEX_FORMAT, PULLED_VERTEX_FORMAT, TEXEL_BYTES, VERTEX_FORMAT, VERTEX_FORMAT_BYTES,
    copyCompatible,
    MIPS_GENERATED, gpuRenderable, isDepthFormat, resolvable, textureStorage, viewFormatOf,
} from './gpuformats.js';
import { levelExtent } from './validity.js';
import {
    BindingRun, CommandList, DrawRecords, IdList, PassRequest, WaitingClears,
} from './draw-records.js';
import { blendPart } from '../webgpu/internal/blend-part.js';
import { passedSamples, reachableArea } from '../webgpu/internal/occlusion.js';
import { createShaderTexts } from '../webgpu/internal/shader-text.js';
import {
    BINDING, BUFFER_VIEW_FORMATS, GEOMETRY_DRAW_BINDING,
    NO_PIXEL_SHADER, PACKED_TEXELS, STAGE, STORAGE_TEXTURE_FORMAT,
    constantsAtOffsets, layoutKey, RETURN, normalized,
} from './wgsl.js';
import * as inJavaScript from './wgsl.js';
import { DOMAIN_ENTRIES, FIRST_PATCH_LIST, createTessellation } from './tessellation.js';
import { GEOMETRY_DRAW_ENTRIES, createGeometry } from './geometry.js';
import { createDrawState, createPipelineKeys, keptState } from './pipeline-key.js';
import { LockFlags } from '../webgpu/internal/buffers.js';
import { textureBreach } from '../webgpu/features.js';
import { WRITTEN_SPANS, pageMarksOf, writtenSpans } from '../webgpu/internal/changed.js';
import { createWordTable } from '../webgpu/internal/word-table.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from './sm4.js';
import { SYSTEM_VALUE } from './dxbc.js';

/** @typedef {import('../webgpu/internal/shader-text.js').ShaderText} ShaderText */
/** What translates and links a device's shaders: `wgsl.js`, or the core in Rust that answers the
 * same (`d3d10-core/shaders.mjs`). @typedef {import('../d3d10-core/shaders.mjs').Shaders} Shaders */
/** The text of a translation that keeps none: its links make it. @type {ShaderText} */
const NO_TEXT = Object.freeze({ name: '', read: ()=>'', hold: ()=>'', letGo: ()=>{} });

/**
 * The shapes WGSL has a depth texture of, which a float texture over a depth
 * buffer is declared as (`variantOf`): two-dimensional, an array of them, a
 * cube and an array of cubes.
 */
const DEPTH_DIMENSIONS = new Set([RESOURCE_DIMENSION.TEXTURE2D, RESOURCE_DIMENSION.TEXTURE2DARRAY,
    RESOURCE_DIMENSION.TEXTURECUBE, RESOURCE_DIMENSION.TEXTURECUBEARRAY]);

/**
 * @typedef {Object} RenderServices
 * @property {any} backend  The WebGPU backend (`webgpu/backend.js`), or null to keep
 *                          every resource's bytes without a GPU behind them.
 * @property {import('../internal/sharing.js').Sharing} [sharing]  What the root shares with
 *     the process's others.
 * @property {(descriptor: object) => any} createSampler
 * @property {(api: string, detail: string, severity?: 'loss') => void} [divergence]
 * @property {import('../webgpu/internal/latency.js').FrameBound} [frames]  counts what is presented
 * @property {() => void} [occlusionCounted]  told whenever an occlusion count is known
 * @property {Shaders} [shaders]  What translates and links, where it is not `wgsl.js`.
 * @property {boolean} [compressedTextures]  Whether the GPU samples BC blocks as they are;
 *                                          without it they are decoded on the processor.
 * @property {boolean} [astcTextures]  Whether it samples ASTC and not BC: BC1 to BC3 are kept as
 *     ASTC's blocks.
 * @property {boolean} [depthClipControl]  Whether the GPU device was made with
 *     depth-clip-control, which leaving depth unclipped needs.
 * @property {boolean} [formatsTier1]  Without a backend: whether the GPU behind the
 *     device has texture-formats-tier1 (with one, the backend says).
 * @property {boolean} [rg11b10Renderable]  Likewise, rg11b10ufloat-renderable.
 * @property {GuestStorage} [guest]  Where a resource the program maps keeps the bytes a
 *     map hands out: guest memory, so a map is an address and no copy.
 * @property {(name: string, length: number, whole?: boolean, least?: number)
 *     => import('../../cache/scratch.js').Held} [holds]
 *     Where each resource's bytes are held for its life (`backingOf`): the run's cache
 *     (`cache/scratch.js` `hold`). Required.
 * @property {'recorded' | 'played'} [side]  Of a device drawn elsewhere (`remote/d3d10.js`), which
 *     of the two this one is: the program's, or the one that draws. Absent, it is both.
 * @property {number} [featureLevel]  The device's D3D_FEATURE_LEVEL (10_0 without one).
 * @property {{ dumpFrames: number, written?: (lines: string[], frame: number) => void }} [liveDump]
 *     Frames to write down from now on, on asking (`app.debug.dumpFrames`): each draw,
 *     clear and dispatch a line, the frame handed over when the count runs out.
 */

/**
 * Guest memory for the bytes of the resources a program maps, and how they
 * are read and written: the program's own memory, or the copy of it a
 * played device keeps of what it was sent (`remote/replay.js`).
 *
 * @typedef {Object} GuestStorage
 * @property {(bytes: number) => number} allocate  an address, 0 when there is no room
 * @property {(address: number) => void} [free]
 * @property {import('../../../system/port.js').Port} memory  the memory those bytes lie in: an unmap
 *     reads directly into the resource's retained storage
 * @property {import('../../../system/port.js').Port} [unseen]  the same memory for bytes the
 *     device that draws reads out of it later, by a call that says so: a recording tells it nothing
 * @property {(address: number, length: number) => boolean} [reading]  a recording's: whether a
 *     call made reads the range in place and is not played yet
 * @property {(address: number) => void} [keeps]  a recording's: the bytes a call hands over there
 *     are taken here, and the device that draws does not read them
 * @property {() => void} [playedFirst]  has the call being made return only once it is played
 * @property {(address: number, length: number) => ({ take: (address: number,
 *     length: number) => number[] } | null)} [watchWrites]
 *     the pages of a range written since the last look, where the engine says
 */

/** @type {Readonly<Record<number, string>>} */
const TOPOLOGY = Object.freeze({
    [D3D10_PRIMITIVE_TOPOLOGY.POINTLIST]: 'point-list',
    [D3D10_PRIMITIVE_TOPOLOGY.LINELIST]: 'line-list',
    [D3D10_PRIMITIVE_TOPOLOGY.LINESTRIP]: 'line-strip',
    [D3D10_PRIMITIVE_TOPOLOGY.TRIANGLELIST]: 'triangle-list',
    [D3D10_PRIMITIVE_TOPOLOGY.TRIANGLESTRIP]: 'triangle-strip',
});

/** @type {Readonly<Record<number, string>>} */
const COMPARE = Object.freeze({
    [D3D10_COMPARISON.NEVER]: 'never',
    [D3D10_COMPARISON.LESS]: 'less',
    [D3D10_COMPARISON.EQUAL]: 'equal',
    [D3D10_COMPARISON.LESS_EQUAL]: 'less-equal',
    [D3D10_COMPARISON.GREATER]: 'greater',
    [D3D10_COMPARISON.NOT_EQUAL]: 'not-equal',
    [D3D10_COMPARISON.GREATER_EQUAL]: 'greater-equal',
    [D3D10_COMPARISON.ALWAYS]: 'always',
});

/**
 * The formats of the typeless families a depth buffer is of: a copy between one of these and a
 * depth buffer moves bytes, which WebGPU makes in neither direction.
 */
const DEPTH_FAMILIES = new Set([DXGI_FORMAT.R32_TYPELESS, DXGI_FORMAT.R32_FLOAT,
    DXGI_FORMAT.R32_UINT, DXGI_FORMAT.R32_SINT, DXGI_FORMAT.R16_TYPELESS, DXGI_FORMAT.R16_FLOAT,
    DXGI_FORMAT.R16_UNORM, DXGI_FORMAT.R16_UINT, DXGI_FORMAT.R16_SNORM, DXGI_FORMAT.R16_SINT,
    DXGI_FORMAT.R24G8_TYPELESS, DXGI_FORMAT.R32G8X24_TYPELESS]);

/** The most a texel upload takes of the bottle at a time, on its way to the GPU. */
const PASSING_BYTES = 4 << 20;
/** What a fill's room is made of: whole elements, of three dwords too. */
const FILL_BYTES = 12288;

/** The formats whose fourth byte is unused, kept on the GPU as an alpha of one. */
const X8_FORMATS = new Set([DXGI_FORMAT.B8G8R8X8_UNORM, DXGI_FORMAT.B8G8R8X8_UNORM_SRGB,
    DXGI_FORMAT.B8G8R8X8_TYPELESS]);

/** The most vec4 registers a constant buffer binds (D3D11_REQ_CONSTANT_BUFFER_ELEMENT_COUNT). */
const MAX_CONSTANTS = 4096;

/** The WGSL operator a fragment's depth passes a test by, against the buffer's. */
const COMPARE_OPERATOR = Object.freeze(/** @type {Record<number, string>} */ ({
    [D3D10_COMPARISON.LESS]: '<',
    [D3D10_COMPARISON.EQUAL]: '==',
    [D3D10_COMPARISON.LESS_EQUAL]: '<=',
    [D3D10_COMPARISON.GREATER]: '>',
    [D3D10_COMPARISON.NOT_EQUAL]: '!=',
    [D3D10_COMPARISON.GREATER_EQUAL]: '>=',
}));

/** @type {Readonly<Record<number, string>>} */
const STENCIL_OP = Object.freeze({
    [D3D10_STENCIL_OP.KEEP]: 'keep',
    [D3D10_STENCIL_OP.ZERO]: 'zero',
    [D3D10_STENCIL_OP.REPLACE]: 'replace',
    [D3D10_STENCIL_OP.INCR_SAT]: 'increment-clamp',
    [D3D10_STENCIL_OP.DECR_SAT]: 'decrement-clamp',
    [D3D10_STENCIL_OP.INVERT]: 'invert',
    [D3D10_STENCIL_OP.INCR]: 'increment-wrap',
    [D3D10_STENCIL_OP.DECR]: 'decrement-wrap',
});

/**
 * The dual-source factors blend by the pixel shader's second output, which
 * a device has only with its dual-source-blending feature; without it a
 * state that names one is refused at draw time by name.
 *
 * @type {Readonly<Record<number, string>>}
 */
const BLEND_FACTOR = Object.freeze({
    [D3D10_BLEND.ZERO]: 'zero',
    [D3D10_BLEND.ONE]: 'one',
    [D3D10_BLEND.SRC_COLOR]: 'src',
    [D3D10_BLEND.INV_SRC_COLOR]: 'one-minus-src',
    [D3D10_BLEND.SRC_ALPHA]: 'src-alpha',
    [D3D10_BLEND.INV_SRC_ALPHA]: 'one-minus-src-alpha',
    [D3D10_BLEND.DEST_ALPHA]: 'dst-alpha',
    [D3D10_BLEND.INV_DEST_ALPHA]: 'one-minus-dst-alpha',
    [D3D10_BLEND.DEST_COLOR]: 'dst',
    [D3D10_BLEND.INV_DEST_COLOR]: 'one-minus-dst',
    [D3D10_BLEND.SRC_ALPHA_SAT]: 'src-alpha-saturated',
    [D3D10_BLEND.BLEND_FACTOR]: 'constant',
    [D3D10_BLEND.INV_BLEND_FACTOR]: 'one-minus-constant',
    [D3D10_BLEND.SRC1_COLOR]: 'src1',
    [D3D10_BLEND.INV_SRC1_COLOR]: 'one-minus-src1',
    [D3D10_BLEND.SRC1_ALPHA]: 'src1-alpha',
    [D3D10_BLEND.INV_SRC1_ALPHA]: 'one-minus-src1-alpha',
});

/**
 * The factors that blend by the pixel shader's second output.
 *
 * @type {ReadonlySet<number>}
 */
const DUAL_SOURCE = new Set([D3D10_BLEND.SRC1_COLOR, D3D10_BLEND.INV_SRC1_COLOR,
    D3D10_BLEND.SRC1_ALPHA, D3D10_BLEND.INV_SRC1_ALPHA]);

/** @type {Readonly<Record<number, string>>} */
const BLEND_OP = Object.freeze({
    [D3D10_BLEND_OP.ADD]: 'add',
    [D3D10_BLEND_OP.SUBTRACT]: 'subtract',
    [D3D10_BLEND_OP.REV_SUBTRACT]: 'reverse-subtract',
    [D3D10_BLEND_OP.MIN]: 'min',
    [D3D10_BLEND_OP.MAX]: 'max',
});

/** @type {Readonly<Record<number, string>>} */
const CULL = Object.freeze({
    [D3D10_CULL_MODE.NONE]: 'none',
    [D3D10_CULL_MODE.FRONT]: 'front',
    [D3D10_CULL_MODE.BACK]: 'back',
});

/** @type {Readonly<Record<number, string>>} */
const ADDRESS = Object.freeze({
    [D3D10_TEXTURE_ADDRESS.WRAP]: 'repeat',
    [D3D10_TEXTURE_ADDRESS.MIRROR]: 'mirror-repeat',
    [D3D10_TEXTURE_ADDRESS.CLAMP]: 'clamp-to-edge',
    // Border and mirror-once have no counterpart; the nearest is clamping.
    [D3D10_TEXTURE_ADDRESS.BORDER]: 'clamp-to-edge',
    [D3D10_TEXTURE_ADDRESS.MIRROR_ONCE]: 'clamp-to-edge',
});

/**
 * Formats WebGPU blends. An integer target is never blended (Direct3D skips
 * blending for one too), and a 32-bit float one only on a device made with
 * float32-blendable; CheckFormatSupport, which answers before any device
 * draws, does not claim it blendable.
 *
 * @param {string} format @param {boolean} float32  the device blends 32-bit floats
 */
const blendable = (format, float32)=>!/int$/.test(format)
    && (float32 || !/32float$/.test(format));

/** The state a null rasterizer, depth-stencil or blend state stands for. */
/** What a draw with no input layout bound is fed by: nothing. */
const NO_INPUT_LAYOUT = Object.freeze({ elements: Object.freeze([]) });

const DEFAULT_RASTERIZER = Object.freeze({
    FillMode: D3D10_FILL_MODE.SOLID,
    CullMode: D3D10_CULL_MODE.BACK,
    FrontCounterClockwise: false,
    DepthBias: 0,
    DepthBiasClamp: 0,
    SlopeScaledDepthBias: 0,
    DepthClipEnable: true,
    ScissorEnable: false,
    MultisampleEnable: false,
    AntialiasedLineEnable: false,
});

const DEFAULT_STENCIL_FACE = Object.freeze({
    StencilFailOp: D3D10_STENCIL_OP.KEEP,
    StencilDepthFailOp: D3D10_STENCIL_OP.KEEP,
    StencilPassOp: D3D10_STENCIL_OP.KEEP,
    StencilFunc: D3D10_COMPARISON.ALWAYS,
});

const DEFAULT_DEPTH_STENCIL = Object.freeze({
    DepthEnable: true,
    DepthWriteMask: D3D10_DEPTH_WRITE_MASK.ALL,
    DepthFunc: D3D10_COMPARISON.LESS,
    StencilEnable: false,
    StencilReadMask: 0xff,
    StencilWriteMask: 0xff,
    FrontFace: DEFAULT_STENCIL_FACE,
    BackFace: DEFAULT_STENCIL_FACE,
});

const DEFAULT_BLEND = Object.freeze({
    AlphaToCoverageEnable: false,
    BlendEnable: Object.freeze([false, false, false, false, false, false, false, false]),
    SrcBlend: D3D10_BLEND.ONE,
    DestBlend: D3D10_BLEND.ZERO,
    BlendOp: D3D10_BLEND_OP.ADD,
    SrcBlendAlpha: D3D10_BLEND.ONE,
    DestBlendAlpha: D3D10_BLEND.ZERO,
    BlendOpAlpha: D3D10_BLEND_OP.ADD,
    RenderTargetWriteMask: Object.freeze([0xf, 0xf, 0xf, 0xf, 0xf, 0xf, 0xf, 0xf]),
});

/**
 * D3D10_SUBRESOURCE_DATA: the bytes a resource starts with, one per subresource.
 *
 * @typedef {Object} SubresourceData
 * @property {import('../internal/guest-span.js').ByteSource | null} pSysMem
 * @property {number} [SysMemPitch]
 * @property {number} [SysMemSlicePitch]
 */

/**
 * D3D10_BOX: half-open on every axis.
 *
 * @typedef {Object} Box
 * @property {number} left
 * @property {number} top
 * @property {number} front
 * @property {number} right
 * @property {number} bottom
 * @property {number} back
 */

/**
 * @typedef {Object} StageBindings
 * @property {any} shader
 * @property {any[]} constantBuffers
 * @property {any[]} shaderResources
 * @property {any[]} samplers
 */

/**
 * The whole pipeline as a draw sees it, with every binding that has since
 * been released already read as nothing.
 *
 * @typedef {Object} PipelineSnapshot
 * @property {{ vs: StageBindings, hs: StageBindings, ds: StageBindings, gs: StageBindings,
 *     ps: StageBindings, cs: StageBindings }} stages
 * @property {any} inputLayout
 * @property {any[] & { used?: number }} vertexBuffers  `used`: one past the last ever bound
 * @property {number[]} vertexStrides
 * @property {number[]} vertexOffsets
 * @property {any} indexBuffer
 * @property {number} indexFormat
 * @property {number} indexOffset
 * @property {number} topology
 * @property {any[] & { used?: number }} renderTargets
 * @property {any} depthStencilView
 * @property {any[]} [pixelViews]    what a pixel shader writes through, by slot
 * @property {any[]} [computeViews]  what a compute shader writes through, by slot
 * @property {any} blendState
 * @property {number[]} blendFactor
 * @property {number} sampleMask
 * @property {any} depthStencilState
 * @property {number} stencilRef
 * @property {any} rasterizerState
 * @property {any[]} viewports
 * @property {any[]} scissorRects
 * @property {any[]} [streamOutput]  The stream-output buffers, by slot.
 */

/** A per-draw account of what the backend was asked, for a test to evaluate. */
/**
 * @typedef {Object} DrawRecord
 * @property {'draw'} kind
 * @property {number} vertexCount
 * @property {number} startVertex
 * @property {number} instanceCount
 * @property {number} startInstance
 * @property {number} stencilRef
 * @property {number | null} indexCount   Null for a non-indexed draw.
 * @property {number} startIndex
 * @property {number} baseVertex
 * @property {{ gpu: any, offset: number, stride: number }[]} vertexBuffers
 * @property {{ gpu: any, format: string, offset: number } | null} indexBuffer
 * @property {readonly object[]} layout   The input elements.
 * @property {{ x: number, y: number, width: number, height: number,
 *              minDepth: number, maxDepth: number }} viewport
 * @property {string} topology
 */

/**
 * @typedef {Object} ClearRecord
 * @property {'clear'} kind
 * @property {number[]} color
 */

/**
 * A triangle over the whole target, sampling the level above at the middle of
 * each target texel; of a volume, for the slice its instance names.
 */
const mipShader = (/** @type {boolean} */ volume)=>[
    `@group(0) @binding(0) var source: texture_${volume ? '3d' : '2d'}<f32>;`,
    '@group(0) @binding(1) var linear: sampler;',
    'struct Out { @builtin(position) position: vec4<f32>, @location(0) uv: vec2<f32>,',
    '    @location(1) @interpolate(flat) slice: u32 };',
    '@vertex fn vertexMain(@builtin(vertex_index) index: u32,',
    '    @builtin(instance_index) slice: u32) -> Out {',
    '    let uv = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));',
    '    var out: Out;',
    '    out.slice = slice;',
    '    out.position = vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), 0.0, 1.0);',
    '    out.uv = uv;',
    '    return out;',
    '}',
    '@fragment fn fragmentMain(in: Out) -> @location(0) vec4<f32> {',
    ...(volume ? [
        '    let slices = f32(max(1u, textureDimensions(source).z / 2u));',
        '    let at = vec3<f32>(in.uv, (f32(in.slice) + 0.5) / slices);',
    ] : ['    let at = in.uv;']),
    '    return textureSampleLevel(source, linear, at, 0.0);',
    '}',
].join('\n');

/**
 * A resolve: every pixel the average of its four samples, read through a view
 * in the format the resolve names -- an sRGB one decodes each sample before
 * the average and encodes the result, as Direct3D resolves in that format's
 * space -- and drawn into the one-sample destination.
 */
const RESOLVE_SHADER = [
    '@group(0) @binding(0) var source: texture_multisampled_2d<f32>;',
    '@vertex fn vertexMain(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {',
    '    let uv = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));',
    '    return vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), 0.0, 1.0);',
    '}',
    '@fragment fn fragmentMain(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {',
    '    let at = vec2<i32>(position.xy);',
    '    return (textureLoad(source, at, 0) + textureLoad(source, at, 1)',
    '        + textureLoad(source, at, 2) + textureLoad(source, at, 3)) * 0.25;',
    '}',
].join('\n');

/** A texture's top level drawn into a target of another format, texel for texel. */
const COPY_SHADER = [
    '@group(0) @binding(0) var source: texture_2d<f32>;',
    '@vertex fn vertexMain(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {',
    '    let uv = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));',
    '    return vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), 0.0, 1.0);',
    '}',
    '@fragment fn fragmentMain(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {',
    '    return textureLoad(source, vec2<i32>(position.xy), 0);',
    '}',
].join('\n');

/**
 * The formats a canvas is configured in, by the format a back buffer is kept
 * in: its own where a canvas takes it, the linear twin of an sRGB one -- the
 * same bytes, shown as they are -- and half floats for ten bits a channel.
 *
 * @type {Readonly<Record<string, string>>}
 */
const CANVAS_FORMAT = Object.freeze({
    rgba8unorm: 'rgba8unorm',
    bgra8unorm: 'bgra8unorm',
    rgba16float: 'rgba16float',
    'rgba8unorm-srgb': 'rgba8unorm',
    'bgra8unorm-srgb': 'bgra8unorm',
    rgb10a2unorm: 'rgba16float',
});

/**
 * @param {number} a
 * @param {number} b
 * @returns {number} `a` rounded up to a multiple of `b`
 */
const roundUp = (a, b)=>Math.ceil(a / b) * b;

/** The normalised depth formats and their bits: a constant depth bias is steps of 2^-bits. */
const UNORM_DEPTH_BITS = Object.freeze(/** @type {Record<string, number>} */ ({
    depth16unorm: 16, depth24plus: 24, 'depth24plus-stencil8': 24,
}));

/**
 * The depth formats read back by a compute pass (`depthReadback`), and
 * whether each keeps a stencil beside its depth.
 *
 * @type {Readonly<Record<string, { stencil: boolean }>>}
 */
const DEPTH_READBACK = Object.freeze({
    depth32float: { stencil: false },
    depth16unorm: { stencil: false },
    'depth24plus-stencil8': { stencil: true },
    'depth32float-stencil8': { stencil: true },
});

/**
 * The draw that writes a depth texture from the words Direct3D keeps for its
 * format (the layouts `depthReadbackShader` writes), word 0 the level's
 * width: `depthMain` writes each texel's depth, `stencilMain` (with the
 * override `bit`) is kept where that bit of the texel's stencil is set.
 *
 * @param {string} format
 * @returns {string}
 */
const depthWriteShader = format=>{
    const depth = {
        depth32float: 'bitcast<f32>(words[1u + i])',
        depth16unorm: normalized(
            'f32(extractBits(words[1u + i / 2u], (i & 1u) * 16u, 16u))', 16),
        'depth24plus-stencil8': 'f32(words[1u + i] & 0xffffffu) / 16777215.0',
        'depth32float-stencil8': 'bitcast<f32>(words[1u + 2u * i])',
    }[format];
    const stencil = {
        'depth24plus-stencil8': 'words[1u + i] >> 24u',
        'depth32float-stencil8': 'words[2u + 2u * i] & 0xffu',
    }[/** @type {string} */ (format)] ?? '0u';
    return [
        '@group(0) @binding(0) var<storage, read> words: array<u32>;',
        'override bit: u32 = 0u;',
        '@vertex fn vertexMain(@builtin(vertex_index) v: u32) -> @builtin(position) vec4<f32> {',
        '    let xy = vec2<f32>(f32((v << 1u) & 2u), f32(v & 2u));',
        '    return vec4<f32>(xy * 2.0 - 1.0, 0.0, 1.0);',
        '}',
        'fn texelOf(position: vec4<f32>) -> u32 {',
        '    return u32(position.y) * words[0] + u32(position.x);',
        '}',
        '@fragment fn depthMain(@builtin(position) position: vec4<f32>)'
            + ' -> @builtin(frag_depth) f32 {',
        '    let i = texelOf(position);',
        `    return ${depth};`,
        '}',
        '@fragment fn stencilMain(@builtin(position) position: vec4<f32>) {',
        '    let i = texelOf(position);',
        `    if (((${stencil}) & (1u << bit)) == 0u) { discard; }`,
        '}',
    ].join('\n');
};

/**
 * The pass that writes a depth texture's texels as the words Direct3D keeps
 * them in, one invocation a word: D32_FLOAT the float; D16_UNORM two texels
 * of 16 bits; D24_UNORM_S8_UINT the depth in the low 24 bits and the stencil
 * in the high 8; D32_FLOAT_S8X24_UINT the float, then the stencil in the
 * next word's low 8 bits.
 *
 * @param {string} format
 * @returns {string}
 */
const depthReadbackShader = format=>{
    const stencil = DEPTH_READBACK[format]?.stencil === true;
    const word = {
        depth32float: 'words[w] = bitcast<u32>(depthAt(w));',
        depth16unorm: ['let low = u32(round(depthAt(2u * w) * 65535.0));',
            'var high = 0u;',
            'if (2u * w + 1u < texels) { high = u32(round(depthAt(2u * w + 1u) * 65535.0)); }',
            'words[w] = low | (high << 16u);'].join('\n    '),
        'depth24plus-stencil8': 'words[w] = (u32(round(depthAt(w) * 16777215.0)) & 0xffffffu)'
            + ' | (stencilAt(w) << 24u);',
        'depth32float-stencil8': 'words[w] = select(bitcast<u32>(depthAt(w / 2u)),'
            + ' stencilAt(w / 2u), (w & 1u) == 1u);',
    }[format];
    return [
        '@group(0) @binding(0) var depthTexture: texture_depth_2d;',
        ...(stencil ? ['@group(0) @binding(1) var stencilTexture: texture_2d<u32>;'] : []),
        '@group(0) @binding(2) var<storage, read_write> words: array<u32>;',
        'fn depthAt(i: u32) -> f32 {',
        '    let size = textureDimensions(depthTexture);',
        '    return textureLoad(depthTexture, vec2u(i % size.x, i / size.x), 0);',
        '}',
        ...(stencil ? ['fn stencilAt(i: u32) -> u32 {',
            '    let size = textureDimensions(stencilTexture);',
            '    return textureLoad(stencilTexture, vec2u(i % size.x, i / size.x), 0).x & 0xffu;',
            '}'] : []),
        '@compute @workgroup_size(64)',
        'fn computeMain(@builtin(global_invocation_id) id: vec3u) {',
        '    let size = textureDimensions(depthTexture);',
        '    let texels = size.x * size.y;',
        '    let w = id.x;',
        '    if (w >= arrayLength(&words)) { return; }',
        `    let bound = ${format === 'depth16unorm' ? '2u * w' : format === 'depth32float-stencil8'
            ? 'w / 2u' : 'w'};`,
        '    if (bound >= texels) { return; }',
        `    ${word}`,
        '}',
    ].join('\n');
};

/**
 * The pass that fills a depth texture's float twin (`depthFloatOf`) at one
 * level, every slice: each texel's depth as the red of an r32float texel.
 * Direct3D reads D16 and D24 through a UNORM view and D32 through a FLOAT
 * one as that same number in .r; the stencil plane stays behind.
 */
const DEPTH_FLOAT_SHADER = [
    '@group(0) @binding(0) var depthTexture: texture_depth_2d_array;',
    '@group(0) @binding(1) var floats: texture_storage_2d_array<r32float, write>;',
    '@compute @workgroup_size(8, 8)',
    'fn computeMain(@builtin(global_invocation_id) id: vec3u) {',
    '    let size = textureDimensions(depthTexture);',
    '    if (id.x >= size.x || id.y >= size.y) { return; }',
    '    let depth = textureLoad(depthTexture, id.xy, id.z, 0);',
    '    textureStore(floats, id.xy, id.z, vec4<f32>(depth, 0.0, 0.0, 1.0));',
    '}',
].join('\n');

/** The next backing's number: one count for all devices, as one may open another's texture. */
let nextBacking = 1;

/** Whether another device may open the resource. @param {any} desc */
const isShared = desc=>(((desc.MiscFlags ?? 0)
    & (D3D10_RESOURCE_MISC.SHARED | D3D10_RESOURCE_MISC.SHARED_KEYEDMUTEX)) !== 0);

/**
 * A twin one operation goes through, and what of it.
 *
 * @typedef {{ backing: any, twin: any, mip: number, levels: number, first: number, count: number,
 *     written: boolean, whole: boolean }} TwinUse
 */

/** The twins of one operation, each part of one once. Its records are filled again. */
class TwinUses {
    /** @type {TwinUse[]} */
    uses = [];
    count = 0;
    /** The operation is being recorded: its twins are owed their bytes back. */
    held = false;

    /**
     * @param {any} backing @param {any} twin
     * @param {{ mip: number, levels: number, first: number, count: number }} range
     * @param {boolean} written
     * @param {boolean} [whole]  the operation writes every texel of the range,
     *     so the twin need not be given the texture's bytes first
     */
    add(backing, twin, { mip, levels, first, count }, written, whole = false){
        for (let index = 0; index < this.count; index++)
        {
            const known = this.uses[index];
            if (known.twin === twin && known.mip === mip && known.levels === levels
                && known.first === first && known.count === count)
            {
                known.written ||= written;
                known.whole &&= whole;
                return;
            }
        }
        const use = this.uses[this.count++] ??= { backing, twin, mip, levels, first, count, written,
            whole };
        use.backing = backing;
        use.twin = twin;
        use.mip = mip;
        use.levels = levels;
        use.first = first;
        use.count = count;
        use.written = written;
        use.whole = whole;
    }
}

/** @param {{ x: number, y: number, z: number }} groups */
const gridOf = ({ x, y, z })=>[x, y, z];

/**
 * How many units, blocks or texels, a copy moves along one side: those from `start` to `end`,
 * as far as the destination has room past `into`, each side counted in its own.
 *
 * @param {number} edge @param {number} toEdge  a unit's edge, the source's and the destination's
 * @param {number} start @param {number} end @param {number} room @param {number} into
 */
const unitsCopied = (edge, toEdge, start, end, room, into)=>Math.min(Math.ceil(end / edge)
    - Math.floor(start / edge), Math.ceil(room / toEdge) - Math.floor(into / toEdge));

/**
 * @param {RenderServices} services
 */
export function createRenderer(services){
    const { createSampler } = services;
    /** @type {Shaders} */
    const shaders = services.shaders ?? inJavaScript;
    const { linkCompute, linkDomain, linkGeometryDraw, linkProgram, ownEntries, translateShader }
        = shaders;
    // The device's own view: what it still holds goes back when it goes (`dispose`).
    const backend = services.backend?.scope() ?? null;
    const divergence = services.divergence ?? null;
    const BufferUsage = backend ? backend.BufferUsage : null;
    const TextureUsage = backend ? backend.TextureUsage : null;
    const compressed = services.compressedTextures ?? false;
    // From level 11_0 a viewport's corner left or above the target is
    // floored to a whole pixel, which moves its far corner with it
    // (test_negative_viewports).
    const flooredCorners = (services.featureLevel ?? D3D_FEATURE_LEVEL.LEVEL_10_0)
        >= D3D_FEATURE_LEVEL.LEVEL_11_0;
    /** @param {number} corner */
    const cornerOf = corner=>(flooredCorners && corner < 0 ? Math.floor(corner) : corner);
    /** What a texture's GPU format is chosen with: the device's block and depth features. */
    const formatOptions = { compressed, astc: services.astcTextures === true,
        depth32Stencil: backend ? backend.hasFeature?.('depth32float-stencil8') === true : true,
        formatsTier1: backend ? backend.hasFeature?.('texture-formats-tier1') === true
            : services.formatsTier1 ?? true,
        rg11b10Renderable: backend ? backend.hasFeature?.('rg11b10ufloat-renderable') === true
            : services.rg11b10Renderable ?? true,
        // A 16-bit normalised texture samples unfiltered alone, which a
        // shader's filtering sampler cannot bind; a 32-bit float filters.
        sixteenBitStandIn: backend ? backend.hasFeature?.('float32-filterable') === true : false };

    /** The same for a texture kept as texels whatever blocks the device samples. */
    const TEXEL_OPTIONS = { ...formatOptions, compressed: false, astc: false };

    /** Whether a 3D texture may keep BC blocks (texture-compression-bc-sliced-3d). */
    const compressedVolumes = backend
        ? backend.hasFeature?.('texture-compression-bc-sliced-3d') === true : compressed;

    /** Whether the device blends 32-bit float targets (float32-blendable). */
    const float32Blending = backend ? backend.hasFeature?.('float32-blendable') === true : false;

    /**
     * Whether a depth texture a shader reads as floats is read through an
     * r32float twin (`depthFloatOf`): only where the device filters 32-bit
     * floats, so the twin binds where the shader declares a filtered float
     * texture. Without it the shader declares a depth texture there
     * (`variantOf`), read at its nearest texel.
     */
    const depthFloats = backend ? backend.hasFeature?.('float32-filterable') === true : false;

    /** Said once per distinct detail, so a loop of draws does not flood. */
    const reported = new Set();
    /** @param {string} detail */
    const diverge = detail=>{
        if (!divergence || reported.has(detail))
        {
            return;
        }
        reported.add(detail);
        divergence('Direct3D 10', detail);
    };
    /**
     * What a program made that is not drawn, uploaded or made: a loss, said
     * each time (the journal counts the repeats).
     *
     * @param {string} detail
     */
    const lose = detail=>divergence?.('Direct3D 10', `lost: ${detail}`, 'loss');

    /** @type {WeakMap<object, any>} resource -> backing */
    const backings = new WeakMap();
    /**
     * Where a resource's bytes are held: memory of the run's cache, zero as new memory is.
     * They go back with its GPU objects (`retire`): when its last holder went - not at the
     * program's last reference, which a view or a share's other device outlives - and the
     * frames it may lie in are done, a read-back in flight with them. The collector is the
     * net below that (`Held.until`), and the owner's going (the root, the process) takes the rest.
     */
    const holds = services.holds;
    if (!holds)
    {
        // A device's options say none where the device draws nothing; one
        // that draws is handed the run's.
        throw new TypeError('a renderer is handed its holds in the run\'s cache');
    }
    /**
     * What keeps a resource's GPU objects alive, one count of its backing each: every
     * object over it the program can reach (the resource, its views, a share's
     * other devices' objects) and its swap chain.
     *
     * @type {WeakSet<object>}
     */
    const holders = new WeakSet();
    /**
     * Let go of since the last submit: a holder's count of a backing, or a buffer
     * or texture of the renderer's own. The commands recorded before may read them, so they
     * go once those are submitted.
     *
     * @type {{ backing?: any, buffer?: any, maker?: any, texture?: any }[]}
     */
    let leaving = [];
    /** @param {any} backing  one nothing holds and no frame to come reads */
    const retire = backing=>{
        const { maker, gpu, twins, mirrors, standIns } = backing;
        backing.forget();
        if (gpu)
        {
            maker.destroyDynamicBuffer(gpu);
        }
        for (const { texture } of [backing, backing.presented ?? {}, backing.depthFloats ?? {},
            ...twins?.values() ?? [], ...standIns?.values() ?? []])
        {
            if (texture && !services.sharing?.leave(texture))
            {
                maker.destroyTexture(texture);
            }
        }
        for (const { words, uniform } of mirrors?.values() ?? [])
        {
            maker.destroyDynamicBuffer(words);
            maker.destroyDynamicBuffer(uniform);
        }
    };
    /** @param {typeof leaving[number]} one */
    const settleOne = ({ backing, buffer, maker, texture })=>{
        if (buffer)
        {
            (maker ?? backend).releaseDynamicBuffer(buffer);
        }
        else if (texture)
        {
            backend.destroyTexture(texture);
        }
        else if (--backing.holders === 0)
        {
            retire(backing);
        }
    };
    /** @param {readonly (typeof leaving[number])[]} list */
    const settleLeft = list=>{
        for (const one of list)
        {
            // One that cannot be destroyed neither keeps the rest nor ends the frames after it.
            try
            {
                settleOne(one);
            }
            catch (e){
                lose(`an object let go of is not destroyed: ${
                    /** @type {any} */ (e)?.message ?? e}`);
            }
        }
    };
    /** Frames handed over and not done yet. */
    let replaying = 0;
    /** @param {typeof leaving[number]} one */
    const leave = one=>{
        // With nothing recorded or under way it goes now: a program that makes and drops
        // resources in one turn of its own never lets a promise's run.
        if (one.backing && recording.length === 0 && replaying === 0)
        {
            settleLeft([one]);
            return;
        }
        leaving.push(one);
        if (recording.length === 0)
        {
            const list = leaving;
            leaving = [];
            chain = chain.then(()=>settleLeft(list));
        }
    };
    /** @type {WeakMap<object, any>} view -> GPU texture view */
    const views = new WeakMap();
    /**
     * The uniforms describing buffer views, by what they say (format, first
     * element, element count, element size): written once and never again, so
     * every view saying the same reads one. A uniform to a view was a GPU
     * buffer of sixteen bytes for each view a program made, and one that makes
     * views by the frame held tens of thousands of them.
     *
     * @type {import('../webgpu/internal/object-cache.js').ObjectCache<string, any>}
     */
    const bufferViews = backend?.createCache('uniform', {
        letGo: (/** @type {any} */ buffer)=>leave({ buffer }) });
    /** @type {WeakMap<object, any>} sampler state -> GPU sampler */
    const samplers = new WeakMap();
    /** The same states as point samplers, for the depth a shader reads. @type {WeakMap<object, any>} */
    const pointSamplers = new WeakMap();
    /** @type {WeakMap<object, any>} shader -> translation */
    const translations = new WeakMap();
    /** @type {WeakMap<object, Map<string, any>>} shader -> its variants, by `variantOf` */
    const variantTranslations = new WeakMap();
    /** @type {WeakMap<object, any[]>} translation -> what it binds, by `entriesOf` */
    const stageEntries = new WeakMap();
    /** @type {import('../webgpu/internal/object-cache.js').ObjectCache<string, Promise<any>>} */
    const pipelines = backend?.createCache('pipeline');
    /** @type {import('../webgpu/internal/object-cache.js').ObjectCache<string, any>} */
    const layouts = backend?.createCache('layout');
    /** @type {any} */
    let placeholders = null;

    /**
     * Occlusion counters: what an occlusion query of the device counts into.
     * A draw recorded while any is open is counted on the GPU, into every one
     * open; a counter is settled once it has ended and every submission that
     * holds its draws has delivered its counts.
     *
     * @typedef {{ samples: number, outstanding: number, ended: boolean,
     *             settled: boolean, failed: boolean }} OcclusionCounter
     */
    /** @type {Set<OcclusionCounter>} */
    const occluding = new Set();
    /** @type {Set<OcclusionCounter>} the counters the recording's draws count into */
    let recordingCounters = new Set();
    /** @param {OcclusionCounter} counter */
    const settle = counter=>{
        counter.settled = counter.ended && counter.outstanding === 0;
        if (counter.settled)
        {
            services.occlusionCounted?.();
        }
    };

    /** The commands recorded since the last present. */
    let recording = new CommandList();
    /**
     * Commands ever recorded, and how many of those have been handed to the
     * GPU: what a query ended after some of them waits on.
     */
    let recordedCount = 0;
    let handedOver = 0;
    /** How many of them are on the GPU's queue: a write made now comes after those alone. */
    let queued = 0;
    /** @param {any} command */
    const record = command=>{
        recording.push(command);
        recordedCount++;
    };
    /** @type {Promise<void>} */
    let chain = Promise.resolve();
    /** The commands of the last frame replayed. */
    let lastFrame = new CommandList();
    /** Whether it was shown, or a part of a frame submitted before its end. */
    let lastShown = false;
    /** A command as a test reads it, without the promise a draw carries. @param {any} command */
    const withoutPromise = command=>{
        const copy = { ...command };
        delete copy.pipeline;
        return copy;
    };
    /** Whether a count the GPU gave only as some or none has been reported. */
    let assumedCountReported = false;
    /**
     * A clear that has not yet met a pass: WebGPU clears an attachment as a
     * pass begins, so a clear waits for the next pass on its target, and a
     * frame that only clears opens a pass for it at the end.
     */
    const pendingClears = new WaitingClears();

    /**
     * What became of each pipeline a command waits for, once: nearly every draw's was built
     * frames before.
     *
     * @type {WeakMap<Promise<any>, PromiseSettledResult<any>>}
     */
    const settledPipelines = new WeakMap();
    /** @param {any} command @returns {any} */
    const settledOf = command=>settledPipelines.get(command.pipeline);

    /** Whether a clear waits for a pass on a texture, by its backing's id. @param {number} id */
    const clearWaits = id=>{
        for (let index = 0; index < pendingClears.count; index++)
        {
            if (pendingClears.at(index).target.key.startsWith(`${id}:`))
            {
                return true;
            }
        }
        return false;
    };

    const liveDump = services.liveDump ?? null;
    /**
     * The frame being written down (`liveDump`), a line a draw, clear and
     * dispatch, or null while nobody asked; and what names each shader and
     * texture in it, numbered as first seen.
     *
     * @type {string[] | null}
     */
    let dumpLines = null;
    /** @type {WeakMap<object, string>} */
    const dumpNames = new WeakMap();
    let dumpNamed = 0;
    /** @param {any} object @param {string} kind */
    const dumpName = (object, kind)=>{
        if (!object)
        {
            return '-';
        }
        let name = dumpNames.get(object);
        if (!name)
        {
            name = `${kind}${++dumpNamed}`;
            dumpNames.set(object, name);
        }
        return name;
    };
    /** A view in a dump line: its texture, format and size. @param {any} view */
    const dumpView = view=>{
        if (!view)
        {
            return '-';
        }
        const { resource } = view;
        const backing = resource ? backingOf(resource) : null;
        const level = backing?.layout?.levels?.[0];
        return `${dumpName(resource, 't')}:${backing?.layout?.format ?? '?'}`
            + `:${level?.width ?? '?'}x${level?.height ?? '?'}${dumpContent(backing)}`;
    };
    /**
     * How much of a resource's host copy is not zero, sampled at 4096 points:
     * a texture sampled black because it never got its texels shows `nz=0`; one whose
     * texels only the GPU has says so.
     * A target drawn on the GPU alone shows its host copy, not its drawing.
     *
     * @param {any} backing
     */
    const dumpContent = backing=>{
        if (!backing?.size || backing.layout.format?.startsWith('depth'))
        {
            return '';
        }
        if (backing.unkept)
        {
            return ':on the GPU';
        }
        if (!backing.looked)
        {
            return ':nz=0%';
        }
        const { bytes } = backing;
        const points = Math.min(4096, bytes.length);
        let set = 0;
        for (let point = 0; point < points; point++)
        {
            set += bytes[Math.floor(point * bytes.length / points)] !== 0 ? 1 : 0;
        }
        return `:nz=${Math.round(set * 100 / points)}%`;
    };
    /**
     * The first eight floats of each constant buffer a stage reads, so a dump
     * shows the factors a pass is scaled by.
     *
     * @param {any} stage
     */
    const dumpConstants = stage=>(stage?.constantBuffers ?? []).flatMap(
        (/** @type {any} */ buffer, /** @type {number} */ slot)=>{
            const bytes = buffer && backingOf(buffer).looked ? backingOf(buffer).bytes : null;
            if (!bytes)
            {
                return [];
            }
            const floats = new Float32Array(bytes.slice(0, Math.min(8, bytes.length >> 2) * 4)
                .buffer);
            return [` cb${slot}=${[...floats].map(value=>+value.toPrecision(4)).join(',')}`];
        }).join('');
    /** The shaders a dump has written out, so each is written once. */
    let dumpShown = /** @type {WeakSet<object>} */ (new WeakSet());
    /**
     * A shader's WGSL body the first time a dump names it, as lines before
     * the draw's, so a dump says what a pass computes as well as what it reads.
     *
     * @param {any} shader @param {string} kind
     */
    const dumpShader = (shader, kind)=>{
        if (!shader || dumpShown.has(shader) || !dumpLines)
        {
            return;
        }
        dumpShown.add(shader);
        const made = /** @type {import('./wgsl.js').TranslatedShader} */ (translationOf(shader));
        dumpLines.push(`shader ${dumpName(shader, kind)}: in ${made.inputs.map(
            input=>`${input.name}${input.index}@v${input.register}`).join(' ')} out ${
            made.outputs.map(output=>`${output.name}${output.index}@o${output.register}`)
                .join(' ')}\n${made.body.replaceAll(RETURN, '    return;')}`);
    };
    /**
     * The first sixteen floats a draw's vertices start at in each bound
     * vertex buffer the program maps; the GPU alone has the others'.
     *
     * @param {PipelineSnapshot} pipeline @param {number} first
     */
    const dumpVertices = (pipeline, first)=>pipeline.vertexBuffers.flatMap((buffer, slot)=>{
        const bytes = buffer && backingOf(buffer).looked ? backingOf(buffer).bytes : null;
        if (!bytes)
        {
            return buffer && backingOf(buffer).unkept ? [` vb${slot}=on the GPU`] : [];
        }
        const from = Math.min(bytes.length, (pipeline.vertexOffsets[slot] ?? 0)
            + first * (pipeline.vertexStrides[slot] ?? 0));
        const end = Math.min(bytes.length, from + 64);
        const floats = new Float32Array(bytes.slice(from, from + ((end - from) & ~3)).buffer);
        return [` vb${slot}=${[...floats].map(value=>+value.toPrecision(4)).join(',')}`];
    }).join('');
    const dumpStarts = ()=>{
        dumpLines = null;
        if (liveDump !== null && liveDump.dumpFrames > 0)
        {
            dumpShown = new WeakSet();
            dumpLines = [];
        }
    };

    const counters = {
        // A frame's replay, and how much of it waited on its pipelines: where
        // the time from a present to the queue goes.
        replayMs: 0,
        pipelineWaitMs: 0,
        frames: 0,
        draws: 0,
        clears: 0,
        dispatches: 0,
        skipped: {
            noViewport: 0,
            noTarget: 0,
            noShader: 0,
            untranslatable: 0,
            pipeline: 0,
            /** A draw whose vertices carry no position: nothing to rasterize, as on Direct3D. */
            unpositioned: 0,
            /**
             * A draw with a geometry shader bound, or one through the
             * tessellator Direct3D would not draw or that cannot be drawn.
             */
            stage: 0,
        },
        /** @type {string[]} */
        failures: [],
    };

    // --- resources ---

    /**
     * @typedef {Object} LevelGeometry
     * @property {number} offset      Into the slice, in bytes.
     * @property {number} rowPitch    Bytes per row of blocks.
     * @property {number} depthPitch
     * @property {number} width       Texels.
     * @property {number} height
     * @property {number} depth
     * @property {number} rows        Rows of blocks.
     */

    /**
     * @typedef {Object} ResourceLayout
     * @property {string | null} format  The GPU texture's format, or null for a buffer.
     * @property {import('./gpuformats.js').TextureStorage | null} storage
     * @property {import('./gpuformats.js').GpuFormatOptions} options  what `storage` was chosen by
     * @property {number} texelBytes     Bytes per block: per texel, but for a compressed format.
     * @property {number} blockEdge      Texels along a block's side.
     * @property {LevelGeometry[]} levels
     * @property {number} sliceBytes     One array slice, every level of it.
     * @property {number} slices
     * @property {boolean} [opaque]  A format whose fourth byte is unused (B8G8R8X8): the
     *     GPU keeps it as an alpha of one, which sampling and blending read.
     */

    /**
     * How a resource's bytes are laid out on the host: in the program's own
     * format, rows of blocks, every level of a slice back to back and then the
     * next slice, as the subresource numbering counts. That is the layout a
     * map hands out, whatever the GPU keeps.
     *
     * @param {any} resource
     * @returns {ResourceLayout}
     */
    const layoutOf = resource=>{
        const desc = resource.desc;
        if (resource.dimension === D3D10_RESOURCE_DIMENSION.BUFFER)
        {
            return {
                format: null,
                storage: null,
                options: formatOptions,
                texelBytes: 1,
                blockEdge: 1,
                levels: [{
                    offset: 0, rowPitch: desc.ByteWidth, depthPitch: desc.ByteWidth,
                    width: desc.ByteWidth, height: 1, depth: 1, rows: 1,
                }],
                sliceBytes: desc.ByteWidth,
                slices: 1,
            };
        }
        // A volume of BC blocks needs its own feature, which an adapter with
        // BC may still lack: without it the volume is decoded on the way in.
        // What another device shares is not made again for its fourth colour (`decodedFromNow`).
        const options = resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D
            ? compressedVolumes ? formatOptions : TEXEL_OPTIONS
            : formatOptions.astc && isShared(desc) ? TEXEL_OPTIONS : formatOptions;
        const storage = textureStorage(desc.Format, desc.BindFlags, options);
        // What is written into a 16-bit normalised target kept in floats keeps
        // the float a draw or a shader wrote: held to the format's range and
        // rounded to its codes only when it is read back.
        if (isSixteenBit(storage?.conversion)
            && (desc.BindFlags & (D3D10_BIND.RENDER_TARGET | D3D11_BIND_UNORDERED_ACCESS)) !== 0)
        {
            diverge(`a ${storage?.conversion} target is kept in ${storage?.format}, which`
                + ' this GPU filters: what is drawn into it is not held to its range'
                + ' nor rounded to sixteen bits until it is read back');
        }
        const info = FORMAT_INFO[desc.Format];
        const levels = [];
        let offset = 0;
        for (let level = 0; level < desc.MipLevels; level++)
        {
            const width = levelExtent(desc.Width, level);
            const height = resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE1D
                ? 1
                : levelExtent(desc.Height, level);
            const depth = resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D
                ? levelExtent(desc.Depth, level)
                : 1;
            const { rowPitch, rows } = formatPitch(desc.Format, width, height);
            const depthPitch = rowPitch * rows;
            levels.push({ offset, rowPitch, depthPitch, width, height, depth, rows });
            offset += depthPitch * depth;
        }
        return {
            format: storage ? storage.format : null,
            storage,
            options,
            ...(X8_FORMATS.has(desc.Format) ? { opaque: true } : {}),
            texelBytes: info ? info.bytesPerPixel : 4,
            blockEdge: info ? info.blockEdge : 1,
            levels,
            sliceBytes: offset,
            slices: resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D
                ? 1
                : desc.ArraySize,
        };
    };


    /**
     * The guest memory a resource the program may map keeps the bytes a map
     * hands out in -- a dynamic or staging resource with CPU access -- and the
     * watch over the program's writes there; null for any other, or where
     * there is no guest memory to have.
     *
     * A dynamic buffer may be given more storages (`addStorage`), which the
     * guest's map moves it between for a DISCARD while the ring holds the
     * unmap of the one before (`seam/d3d10-inguest.js`): `base` and `tracked`
     * are the storage it is on.
     *
     * @param {any} desc @param {number} length
     * @returns {{ base: number, length: number, tracked: any,
     *     storages: { base: number, tracked: any }[] } | null}
     */
    const guestStorageOf = (desc, length)=>{
        const guest = services.guest;
        if (!guest || (desc.CPUAccessFlags ?? 0) === 0 || length === 0
            || (desc.Usage !== D3D10_USAGE.DYNAMIC && desc.Usage !== D3D10_USAGE.STAGING))
        {
            return null;
        }
        const storage = storageOf(length);
        if (!storage)
        {
            return null;
        }
        const { memory, unseen = memory } = /** @type {GuestStorage} */ (guest);
        (writtenAlone(desc) ? unseen : memory).fill(storage.base, 0, length);
        return { ...storage, length, storages: [storage] };
    };

    /**
     * Whether a resource is one the program fills and copies out of, and never reads: its bytes
     * stay where it writes them (`lent`), and a copy takes them from there.
     *
     * @param {any} desc
     */
    const writtenAlone = desc=>desc.Usage === D3D10_USAGE.STAGING
        && desc.CPUAccessFlags === D3D10_CPU_ACCESS.WRITE;

    /**
     * A span of guest memory for a resource's bytes, and the watch over the
     * program's writes there.
     *
     * @param {number} length
     * @returns {{ base: number, tracked: any } | null}
     */
    const storageOf = length=>{
        const guest = /** @type {GuestStorage} */ (services.guest);
        const base = guest.allocate(length);
        if (!base)
        {
            return null;
        }
        const watch = guest.watchWrites?.(base, length) ?? null;
        return { base, tracked: watch ? { watch, dirty: pageMarksOf(base, length) } : null };
    };

    /** Bytes of a resource where the program writes them.
     * @param {any} backing @param {number} at @param {number} length */
    const spanIn = (backing, at, length)=>new GuestSpan(
        /** @type {GuestStorage} */ (services.guest).memory, backing.guest.base + at, length);

    /**
     * What a map of a guest-backed subresource hands out: its address, after
     * the host's newer bytes, if any, are written there.
     *
     * @param {any} backing @param {number} at  the subresource's offset in the resource
     */
    const guestMapped = (backing, at)=>{
        const guest = /** @type {GuestStorage} */ (services.guest);
        if (backing.hostNewer)
        {
            backing.hostNewer = false;
            guest.memory.setBytes(backing.guest.base, backing.bytes);
            // What was just written is the host's, not the program's.
            if (backing.guest.tracked)
            {
                writtenSpans(backing.guest.tracked, backing.guest.length, 0, backing.guest.length);
            }
        }
        return backing.guest.base + at;
    };

    /**
     * Room for bytes on their way, `rows` of them at a time: as many as `PASSING_BYTES` holds, or
     * as the bottle has room for in one piece, down to one.
     *
     * @param {number} rows @param {number} rowBytes
     */
    const passingRoom = (rows, rowBytes)=>holds('d3d10/passing',
        Math.min(rows, Math.max(1, Math.floor(PASSING_BYTES / rowBytes))) * rowBytes, true,
        rowBytes);

    /**
     * First bytes put where a map finds them: a resource kept in the program's memory alone.
     *
     * @param {any} backing @param {number} at  the subresource's offset in the resource
     * @param {LevelGeometry} geometry @param {import('../internal/guest-span.js').ByteSource} data
     * @param {number} pitch @param {number} slicePitch
     */
    const guestGiven = (backing, at, geometry, data, pitch, slicePitch)=>{
        const { memory, unseen = memory, keeps } = /** @type {GuestStorage} */ (services.guest);
        const into = backing.lent ? unseen : memory;
        if (backing.lent && data instanceof GuestSpan)
        {
            keeps?.(data.address);
        }
        const { rowPitch, depthPitch } = geometry;
        const room = passingRoom(geometry.rows, rowPitch);
        const most = Math.floor(room.bytes.length / rowPitch);
        try
        {
            for (let z = 0; z < geometry.depth; z++)
            {
                for (let row = 0; row < geometry.rows; row += most)
                {
                    const rows = Math.min(most, geometry.rows - row);
                    putRows(room.bytes, 0, rowPitch, data, z * slicePitch + row * pitch, pitch,
                        rowPitch, rows);
                    into.setBytes(backing.guest.base + at + z * depthPitch + row * rowPitch,
                        room.bytes, 0, rows * rowPitch);
                }
            }
        }
        finally
        {
            room.release();
        }
        const { tracked, length } = backing.guest;
        // These are no writes of the program's.
        tracked && writtenSpans(tracked, length, 0, length);
    };

    /**
     * What the program wrote of `[at, at + length)` of a resource kept in its memory since it was
     * last looked at: start and end of each span, in the resource. All of it with no watch.
     *
     * @param {any} backing @param {number} at @param {number} length
     * @returns {number}  how many numbers it left in `WRITTEN_SPANS`
     */
    const guestSpans = (backing, at, length)=>{
        const { tracked } = backing.guest;
        if (tracked)
        {
            return writtenSpans(tracked, backing.guest.length, at, at + length);
        }
        WRITTEN_SPANS[0] = at;
        WRITTEN_SPANS[1] = at + length;
        return 2;
    };

    /**
     * What the program wrote into a buffer, put into the backend's copy under a lock of it: a
     * rename that the lock makes first sends what that copy held.
     *
     * @param {any} backing @param {number} flags  LockFlags
     */
    const takeWritten = (backing, flags)=>{
        const count = guestSpans(backing, 0, backing.size);
        if (count === 0)
        {
            return;
        }
        const guest = /** @type {GuestStorage} */ (services.guest);
        const { bytes } = backing;
        const start = WRITTEN_SPANS[0];
        const lock = backing.gpu.lock(start, WRITTEN_SPANS[count - 1] - start, flags);
        for (let index = 0; index < count; index += 2)
        {
            const from = WRITTEN_SPANS[index];
            guest.memory.snapshot(backing.guest.base + from, WRITTEN_SPANS[index + 1] - from,
                bytes, from);
        }
        backing.gpu.unlock(lock);
    };

    /**
     * The whole of a mapped buffer as a deferred context's map left it, put where its command
     * list plays: where a map finds it, and in the copy its uploads go from.
     *
     * @param {any} backing @param {import('../internal/guest-span.js').ByteSource} data
     * @param {number} pitch
     */
    const writeMapped = (backing, data, pitch)=>{
        if (backing.inGuest)
        {
            guestGiven(backing, 0, backing.layout.levels[0], data, pitch, pitch);
            return;
        }
        const { bytes } = backing;
        const lock = backing.gpu.lock(0, backing.size, LockFlags.NONE);
        putBytes(bytes, 0, data, 0, backing.size);
        backing.gpu.unlock(lock);
        backing.hostNewer = true;
    };

    /**
     * What the program wrote into a texture's subresource, sent out of its memory: a span is the
     * end of a row, whole rows and the start of one.
     *
     * @param {any} resource @param {number} subresource @param {number} at @param {number} length
     */
    const sendWritten = (resource, subresource, at, length)=>{
        const backing = backingOf(resource);
        const { layout } = backing;
        const { level } = subresourceOf(resource, subresource);
        const { rowPitch, depthPitch, rows } = layout.levels[level];
        const edge = layout.blockEdge;
        const spans = WRITTEN_SPANS.slice(0, guestSpans(backing, at, length));
        const { memory } = /** @type {GuestStorage} */ (services.guest);
        for (let index = 0; index < spans.length; index += 2)
        {
            const end = spans[index + 1] - at;
            for (let from = spans[index] - at; from < end;)
            {
                const z = Math.floor(from / depthPitch);
                const row = Math.floor((from % depthPitch) / rowPitch);
                const into = from % rowPitch;
                // Whole rows of this slice, or what there is of one.
                const whole = into === 0 ? Math.min(rows - row, Math.floor((end - from) / rowPitch))
                    : 0;
                const taken = whole > 0 ? whole * rowPitch : Math.min(rowPitch - into, end - from);
                sendPassing(resource, subresource, {
                    left: into / layout.texelBytes * edge, top: row * edge, front: z,
                    right: (whole > 0 ? rowPitch : into + taken) / layout.texelBytes * edge,
                    bottom: (row + Math.max(whole, 1)) * edge, back: z + 1,
                }, new GuestSpan(memory, backing.guest.base + at + from, taken), rowPitch, 0);
                from += taken;
            }
        }
    };

    /**
     * The bytes the program wrote into a guest-backed subresource taken into
     * the host's: the pages written since the last look where the engine
     * watches, all of the subresource otherwise.
     *
     * @param {any} backing
     * @param {number} at @param {number} length  the subresource, in the resource
     * @returns {{ start: number, end: number } | null}  what changed, in the resource: read
     *     before the next call
     */
    const guestWritten = (backing, at, length)=>{
        const guest = /** @type {GuestStorage} */ (services.guest);
        const { base, tracked } = backing.guest;
        if (!tracked)
        {
            guest.memory.snapshot(base + at, length, backing.bytes.subarray(at, at + length));
            CHANGED.start = at;
            CHANGED.end = at + length;
            return CHANGED;
        }
        const count = writtenSpans(tracked, backing.guest.length, at, at + length);
        if (count === 0)
        {
            return null;
        }
        // Each span copied once, from where the program wrote it.
        for (let index = 0; index < count; index += 2)
        {
            const start = WRITTEN_SPANS[index];
            const end = WRITTEN_SPANS[index + 1];
            guest.memory.snapshot(base + start, end - start, backing.bytes.subarray(start, end));
        }
        CHANGED.start = WRITTEN_SPANS[0];
        CHANGED.end = WRITTEN_SPANS[count - 1];
        return CHANGED;
    };

    /**
     * A resource's bytes, the program's alone until now (`lent`), taken into the device's own:
     * something else is to write it, and the program never reads what that is.
     *
     * @param {any} backing
     */
    const keepHere = backing=>{
        if (!backing.lent)
        {
            return;
        }
        backing.lent = false;
        const { memory } = /** @type {GuestStorage} */ (services.guest);
        const { base, length, tracked } = backing.guest;
        // What it writes from here on is told from what is taken now.
        tracked && writtenSpans(tracked, length, 0, length);
        if (services.side === 'recorded')
        {
            noteRead(new GuestSpan(memory, base, length));
            return;
        }
        backing.inGuest = false;
        putBytes(backing.bytes, 0, spanIn(backing, 0, length));
    };

    /**
     * What a copy out of a resource whose bytes are the program's alone reads there: lent, by a
     * recording, for the one that makes the copy.
     *
     * @param {any} source @param {number} subresource @param {Box | null} box  null for all of it
     */
    const noteCopied = (source, subresource, box)=>{
        const backing = backingOf(source);
        if (!backing.lent || services.side !== 'recorded')
        {
            return;
        }
        const { memory } = /** @type {GuestStorage} */ (services.guest);
        const at = backing.guest.base + startOf(source, subresource);
        const geometry = levelOf(source, subresource);
        if (box === null)
        {
            noteRead(new GuestSpan(memory, at, geometry.depthPitch * geometry.depth));
            return;
        }
        if (source.dimension === D3D10_RESOURCE_DIMENSION.BUFFER)
        {
            const end = Math.min(box.right, backing.size);
            end > box.left && noteRead(new GuestSpan(memory, at + box.left, end - box.left));
            return;
        }
        const region = blocksOf(backing.layout, geometry, box);
        const { rowPitch, depthPitch } = geometry;
        const first = region.front * depthPitch + region.top * rowPitch + region.left;
        const end = (region.front + region.depth - 1) * depthPitch
            + (region.top + region.rows - 1) * rowPitch + region.left + region.rowBytes;
        if (region.depth > 0 && region.rows > 0 && end > first)
        {
            noteRead(new GuestSpan(memory, at + first, end - first));
        }
    };

    /**
     * What a buffer's GPU copy may be used as: everything a binding may make it.
     *
     * @param {any} desc
     */
    const bufferUsageOf = desc=>{
        const usage = /** @type {any} */ (BufferUsage);
        // Storage for every buffer: a draw through the tessellator reads its
        // vertex and index buffers as words, in a compute pass.
        return usage.VERTEX | usage.INDEX | usage.UNIFORM | usage.COPY_DST | usage.COPY_SRC
            | usage.STORAGE
            | ((desc.MiscFlags11 ?? 0) & D3D11_RESOURCE_MISC.DRAWINDIRECT_ARGS ? usage.INDIRECT
                : 0);
    };

    /**
     * A GPU texture, or null where the device refuses the description on
     * the spot - a format a feature it lacks gates - which is said and the
     * texture kept in memory, as one of a format with no GPU counterpart.
     *
     * @param {any} descriptor @param {any} maker  the backend whose end it goes with
     */
    const madeTexture = (descriptor, maker)=>{
        // Direct3D 11 holds 2048 array layers and 16384 texels a side;
        // WebGPU's devices from 256 layers and 8192.
        const past = textureBreach(descriptor.size, descriptor.dimension ?? '2d',
            name=>backend?.limit?.(name));
        if (past)
        {
            lose(`a ${descriptor.format} texture of ${past} cannot be made on this device; it is`
                + ' kept in memory and never drawn with');
            return null;
        }
        try
        {
            return maker.createTexture(descriptor);
        }
        catch (e){
            lose(`a ${descriptor.format} texture cannot be made on this device: ${
                /** @type {any} */ (e)?.message ?? e}; it is kept in memory and never drawn with`);
            return null;
        }
    };

    /**
     * The GPU texture a resource is kept in, by its layout and size.
     *
     * @param {any} resource @param {any} backing @param {number} usage
     */
    const textureFor = (resource, backing, usage)=>{
        const { layout, made } = backing;
        const viewFormats = layout.storage ? layout.storage.viewFormats : [];
        return madeTexture({
            label: resource.backBufferIndex === undefined
                ? `d3d10:texture${resource.dimension - 1}d:${layout.format}`
                : 'd3d10:back-buffer',
            size: made.size,
            mipLevelCount: made.mipLevelCount,
            sampleCount: backing.sampleCount,
            // A one-dimensional texture is one row of a two-dimensional
            // one: WebGPU's own has neither mip levels nor array layers.
            dimension: made.dimension,
            format: layout.format,
            ...(viewFormats.length > 0 ? { viewFormats } : {}),
            usage,
        }, backing.maker);
    };

    /** The surface a swap chain shows: the whole of level zero. @param {any} backing */
    const surfaceOver = backing=>({
        texture: backing.texture,
        view: backing.texture.createView({ label: 'd3d10:target' }),
        width: backing.made.size.width,
        height: backing.made.size.height,
        format: backing.layout.format,
        mipLevelCount: backing.made.mipLevelCount,
        label: `d3d10:${backing.layout.format}`,
    });

    /** The bytes held now by what holds them (`heldKind`), for the report. */
    const heldBy = createHeldByHolder();

    /**
     * What keeps a resource's bytes and its GPU objects, made at the first ask. That is apart:
     * the closures of a backing cost every ask a scope in JavaScriptCore, were they made here.
     *
     * @param {any} resource
     * @param {boolean} [given]  the program is giving it first bytes
     */
    const backingOf = (resource, given = false)=>backings.get(resource)
        ?? backingMade(resource, given);

    /** @param {any} resource @param {boolean} given */
    const backingMade = (resource, given)=>{
        const desc = resource.desc;
        const layout = layoutOf(resource);
        const length = layout.sliceBytes * layout.slices;
        /** @type {import('../../cache/scratch.js').Held | null} */
        let held = null;
        let forgotten = false;
        /** Those of a buffer the program maps: the backend's copy, which its uploads go from. */
        let mapped = /** @type {Uint8Array | null} */ (null);
        const kind = heldKind(resource, layout, given);
        /** @type {any} */
        const backing = {
            id: nextBacking++, layout, gpu: null, texture: null, surface: null,
            size: length,
            /** Whether its bytes are held yet: a dump looks without holding them. */
            get looked(){
                return held !== null || mapped !== null;
            },
            /** The program's copy of its bytes, held from the first look at them. */
            get bytes(){
                if (this.shared)
                {
                    return mapped ??= this.gpu.bytes(0, length);
                }
                if (this.lent)
                {
                    keepHere(this);
                }
                if (!held)
                {
                    if (forgotten)
                    {
                        lose('the bytes of a resource the program let go of are read again:'
                            + ' they are zeros');
                    }
                    held = holds(`d3d10/resource/${kind}`, length);
                    held.until(this);
                    heldBy.held(this, kind, length);
                }
                return held.bytes;
            },
            /** The buffer on the GPU is another, its copy with it. @param {any} gpu */
            moveTo(gpu){
                this.gpu = gpu;
                mapped = null;
            },
            /** Its bytes back to the bottle: nothing reaches them any more. */
            forget(){
                mapped = null;
                if (held)
                {
                    held.release();
                    heldBy.letGo(this);
                }
                held = null;
                forgotten = true;
            },
            sampleCount: desc.SampleDesc ? desc.SampleDesc.Count : 1,
            guest: guestStorageOf(desc, length),
            // Whether the host bytes hold what the guest's do not: written here
            // since the guest's were, so a map writes them there first.
            hostNewer: false,
            // A shared texture outlives the device it was made on.
            maker: isShared(desc) ? services.sharing?.backend ?? services.backend : backend,
            holders: 0,
        };
        const buffer = resource.dimension === D3D10_RESOURCE_DIMENSION.BUFFER;
        const elsewhere = services.side === 'recorded';
        backing.unkept = buffer ? (elsewhere || !!backend) && !keptBuffer(resource)
            : elsewhere && !mappable(resource);
        // The program's writes alone, read where it made them by a copy out of it, on every side;
        // until something is copied into it (`keepHere`).
        backing.lent = backing.guest !== null && writtenAlone(desc);
        // What a program maps lies in its memory: a recorded device keeps no other copy.
        backing.inGuest = backing.lent || (elsewhere && backing.guest !== null);
        if (!backend)
        {
            backings.set(resource, backing);
            return backing;
        }
        if (resource.dimension === D3D10_RESOURCE_DIMENSION.BUFFER)
        {
            if (desc.Usage !== D3D10_USAGE.STAGING)
            {
                backing.gpu = backing.maker.createDynamicBuffer({
                    label: `d3d10:buffer#${desc.ByteWidth}`,
                    size: desc.ByteWidth,
                    usage: bufferUsageOf(desc),
                    ...(backing.unkept ? { gpuOnly: true } : {}),
                });
                backing.shared = backing.guest !== null;
            }
        }
        else if (layout.format && desc.Usage !== D3D10_USAGE.STAGING)
        {
            let usage = TextureUsage.COPY_DST | TextureUsage.COPY_SRC;
            // WebGPU makes a multisampled texture only as something to draw
            // into, whatever else the program binds it as.
            // A format this GPU does not draw into is made without it, so it can
            // still be sampled and copied, and a draw into it is lost.
            backing.drawable = gpuRenderable(layout.format, formatOptions);
            // A view written through that WebGPU cannot store into is cleared
            // by drawing.
            const unstorable = (desc.BindFlags & D3D11_BIND_UNORDERED_ACCESS) !== 0
                && !storableFormats().has(layout.format);
            if (((desc.BindFlags & (D3D10_BIND.RENDER_TARGET | D3D10_BIND.DEPTH_STENCIL)) !== 0
                || backing.sampleCount > 1 || unstorable) && backing.drawable)
            {
                usage |= TextureUsage.RENDER_ATTACHMENT;
            }
            // A depth texture is read by a shader to be read back
            // (`depthReadback`): WebGPU copies none with stencil out.
            // A multisampled texture is read by the shader that resolves it
            // (ResolveSubresource), whatever the program binds it as.
            if ((desc.BindFlags & D3D10_BIND.SHADER_RESOURCE) !== 0
                || (layout.storage?.depth && backing.sampleCount === 1)
                || backing.sampleCount > 1)
            {
                usage |= TextureUsage.TEXTURE_BINDING;
            }
            // A view a shader writes through is a storage texture, of a
            // format WebGPU stores into and of one sample.
            backing.storable = (desc.BindFlags & D3D11_BIND_UNORDERED_ACCESS) !== 0
                && backing.sampleCount === 1 && storableFormats().has(layout.format);
            if (backing.storable)
            {
                usage |= TextureUsage.STORAGE_BINDING;
            }
            // Another API may draw into one shared, and sample it (`internal/sharing.js`).
            if (isShared(desc) && backing.sampleCount === 1 && !layout.storage?.depth)
            {
                usage |= TextureUsage.TEXTURE_BINDING
                    | (backing.drawable ? TextureUsage.RENDER_ATTACHMENT : 0);
            }
            const size = {
                width: desc.Width,
                height: resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE1D
                    ? 1
                    : desc.Height,
                depthOrArrayLayers: resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D
                    ? desc.Depth
                    : desc.ArraySize,
            };
            backing.made = { size, mipLevelCount: desc.MipLevels,
                dimension: resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D ? '3d' : '2d',
                layers: resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D
                    ? 1 : desc.ArraySize };
            const shared = resource.share && services.sharing?.use(resource.share);
            backing.usage = usage;
            backing.texture = shared || textureFor(resource, backing, usage);
            // Which subresources were sent: one of ASTC's that was not holds no block.
            backing.sent = layout.storage?.blocks
                ? new Uint8Array(desc.MipLevels * layout.slices) : null;
            if (!backing.texture)
            {
                backing.storable = false;
                backings.set(resource, backing);
                return backing;
            }
            // What the GPU keeps as the program gave it is not kept here too: the GPU's copy is
            // the only one, as a drawn target's is (`gpuDirty`).
            const storage = /** @type {import('./gpuformats.js').TextureStorage} */ (layout.storage);
            // A texture written through a map lies in the program's memory, and goes up from there.
            const elsewhereKept = !mappable(resource)
                || (desc.Usage === D3D10_USAGE.DYNAMIC && backing.guest !== null);
            if (elsewhereKept && !storage.depth && !storage.conversion && !layout.opaque
                && backing.sampleCount === 1 && !DEPTH_FAMILIES.has(desc.Format))
            {
                backing.unkept = true;
                backing.gpuDirty = true;
                backing.inGuest = backing.guest !== null;
            }
            backing.surface = surfaceOver(backing);
        }
        else if (desc.Usage !== D3D10_USAGE.STAGING)
        {
            lose(`a texture in format ${desc.Format} cannot be backed on this device;`
                + ' it is kept in memory and never drawn with');
        }
        backings.set(resource, backing);
        return backing;
    };

    /**
     * A texture of a typeless family in another format of it with texels of
     * the same size: Direct3D reads and writes one memory through views of
     * any format in the family, WebGPU views a texture only as its own
     * format or its sRGB twin. A view of another type (an R32_UINT render
     * target over a texture an R32_FLOAT one also draws into) goes through
     * a twin texture of its format, given the texture's bytes before an
     * operation through it and giving them back after (`twinUses`), so the
     * texture itself always holds what the program last wrote.
     *
     * @param {any} backing @param {number} viewFormat  the view's DXGI format
     * @returns {any | null}  null where the view's format is the texture's own,
     *     or the bytes cannot be carried between the two
     */
    const twinOf = (backing, viewFormat)=>{
        const own = textureStorage(viewFormat, 0, backing.layout.options);
        const format = own?.format;
        const storage = backing.layout.storage;
        if (!format || !backing.texture || !backing.made || format === backing.layout.format
            || storage?.viewFormats.includes(format) || backing.sampleCount !== 1
            || storage?.depth || storage?.conversion || own.conversion
            || !(TEXEL_BYTES[format] > 0) || TEXEL_BYTES[format] !== TEXEL_BYTES[storage.format])
        {
            return null;
        }
        backing.twins ??= new Map();
        let twin = backing.twins.get(format);
        if (!twin)
        {
            const drawable = gpuRenderable(format, formatOptions);
            const storable = storableFormats().has(format);
            const texture = madeTexture({
                label: `d3d10:twin:${format}`,
                size: backing.made.size,
                mipLevelCount: backing.made.mipLevelCount,
                dimension: backing.made.dimension,
                format,
                usage: TextureUsage.COPY_DST | TextureUsage.COPY_SRC
                    | TextureUsage.TEXTURE_BINDING
                    | (drawable ? TextureUsage.RENDER_ATTACHMENT : 0)
                    | (storable ? TextureUsage.STORAGE_BINDING : 0),
            }, backing.maker);
            if (!texture)
            {
                return null;
            }
            twin = { id: nextBacking++, texture, format, drawable, storable,
                texelBytes: TEXEL_BYTES[format], copies: [] };
            backing.twins.set(format, twin);
        }
        return twin;
    };

    /**
     * The twins an operation being recorded goes through: given the
     * texture's bytes before it, and those it writes giving them back after.
     */
    let twinUses = new TwinUses();
    /** Lists let go of, for the next: a draw through a twin, or a frame's dozens, needs one. */
    const spareUses = /** @type {TwinUses[]} */ ([]);
    /** The uses found from here on are another operation's. */
    const forgetTwins = ()=>{
        if (twinUses.count === 0)
        {
            return;
        }
        if (twinUses.held)
        {
            // One around it still gives its own back.
            twinUses = spareUses.pop() ?? new TwinUses();
        }
        twinUses.count = 0;
    };

    /**
     * The copies between a texture and its twins over the levels and slices
     * of each use, one way.
     *
     * @param {boolean} back  from the twins into the textures
     */
    const syncTwins = back=>{
        for (let index = 0; index < twinUses.count; index++)
        {
            const use = twinUses.uses[index];
            if (back ? !use.written : use.whole)
            {
                continue;
            }
            const { backing, twin } = use;
            if (twin.depth)
            {
                fillDepthFloats(backing, twin);
                continue;
            }
            if (twin.words)
            {
                const level = backing.layout.levels[use.mip];
                record({ kind: 'texelWords', ids: [backing.id], toBuffer: !back,
                    texture: { texture: backing.texture, mipLevel: use.mip,
                        origin: { x: 0, y: 0, z: use.first } },
                    buffer: { buffer: twin.words.gpu, bytesPerRow: twin.rowWords * 4,
                        rowsPerImage: level.height },
                    size: { width: level.width, height: level.height,
                        depthOrArrayLayers: use.count } });
                if (back)
                {
                    wroteOnGpu(backing);
                }
                continue;
            }
            for (let mip = use.mip; mip < use.mip + use.levels; mip++)
            {
                record(twinCopyOf(backing, twin, use, mip, back));
            }
            if (back)
            {
                wroteOnGpu(backing);
            }
        }
    };

    /**
     * Records `operation` with the twins it goes through given the texture's
     * bytes before it and giving them back after.
     *
     * @template T
     * @param {() => T} resolve  what finds the views, and so the twins
     * @param {(resolved: T) => void} operation  what records the operation
     */
    const throughTwins = (resolve, operation)=>{
        forgetTwins();
        const resolved = resolve();
        const uses = heldTwins();
        operation(resolved);
        giveTwins(uses);
    };
    /** Gives the twins found their textures' bytes, and keeps them for `giveTwins`. */
    const heldTwins = ()=>{
        const uses = twinUses;
        uses.held = true;
        syncTwins(false);
        return uses;
    };
    /** @param {TwinUses} uses  what `heldTwins` answered: their bytes go back */
    const giveTwins = uses=>{
        if (twinUses !== uses)
        {
            twinUses.count = 0;
            spareUses.push(twinUses);
            twinUses = uses;
        }
        syncTwins(true);
        uses.held = false;
        uses.count = 0;
    };

    /**
     * The command that copies a level between a texture and its twin, the same each time: a
     * program that draws through a twin does at each frame.
     *
     * @param {any} backing @param {any} twin @param {TwinUse} use @param {number} mip
     * @param {boolean} back
     */
    const twinCopyOf = (backing, twin, use, mip, back)=>{
        const is3D = backing.made.dimension === '3d';
        const layers = is3D ? backing.layout.levels[mip].depth : use.count;
        const first = is3D ? 0 : use.first;
        /** @type {any[]} */
        const kept = twin.copies;
        for (let index = 0; index < kept.length; index++)
        {
            const one = kept[index];
            if (one.back === back && one.home.mipLevel === mip && one.home.origin.z === first
                && one.size.depthOrArrayLayers === layers && one.home.texture === backing.texture)
            {
                return one;
            }
        }
        const level = backing.layout.levels[mip];
        const home = { texture: backing.texture, mipLevel: mip, origin: { x: 0, y: 0, z: first } };
        const away = { texture: twin.texture, mipLevel: mip, origin: { x: 0, y: 0, z: first } };
        const made = { kind: 'reinterpret', ids: [backing.id, twin.id], back, home,
            source: back ? away : home, destination: back ? home : away,
            size: { width: level.width, height: level.height, depthOrArrayLayers: layers },
            texelBytes: twin.texelBytes };
        kept.push(made);
        return made;
    };

    /**
     * The command about to be recorded reads or writes this texture: until it is on the GPU's
     * queue, the program's own writes there are recorded behind it (`orderedTexels`).
     *
     * @param {any} backing
     */
    const touch = backing=>{
        backing.touched = recordedCount + 1;
    };

    /**
     * The GPU's copy of a texture changed: what the host keeps of it is
     * behind (`gpuDirty`), and a twin filled from it before is stale
     * (`writes`, which `fillDepthFloats` compares).
     *
     * @param {any} backing
     */
    const wroteOnGpu = backing=>{
        backing.gpuDirty = true;
        rewritten(backing);
    };
    /** @param {any} backing  a texture whose GPU texels were just written */
    const rewritten = backing=>{
        touch(backing);
        backing.writes = (backing.writes ?? 0) + 1;
    };

    /**
     * A depth texture read where a shader declares a float texture: the
     * view of one channel Direct3D reads a depth buffer through (R32_FLOAT
     * over D32, R24_UNORM_X8 over D24S8, R16_UNORM over D16), sampled,
     * filtered or loaded as any float texture. WebGPU binds a depth texture
     * only as a depth one and filters it only when it compares, so the draw
     * reads an r32float twin of the texture instead, which a compute pass
     * fills from the depth (`fillDepthFloats`) before a read that follows a
     * write into it. It is only read: nothing goes back.
     *
     * @param {any} gpu  the depth view (`viewOf`) @param {any} view  the program's view
     * @returns {any | null}  the twin's view, in `viewOf`'s shape, or null where
     *     there is none to read (a multisampled or stencil view, no twin made)
     */
    const depthFloatOf = (gpu, view)=>{
        if (!depthFloats || gpu.multisampled || gpu.stencil || !gpu.backing.made)
        {
            return null;
        }
        const backing = gpu.backing;
        if (gpu.floats === undefined)
        {
            if (backing.depthFloats === undefined)
            {
                const texture = madeTexture({
                    label: 'd3d10:depth-floats',
                    size: backing.made.size,
                    mipLevelCount: backing.made.mipLevelCount,
                    dimension: '2d',
                    format: 'r32float',
                    usage: TextureUsage.TEXTURE_BINDING | TextureUsage.STORAGE_BINDING,
                }, backing.maker);
                backing.depthFloats = texture ? { id: nextBacking++, texture, depth: true,
                    filled: -1, fills: [] } : null;
            }
            const twin = backing.depthFloats;
            gpu.floats = twin ? { ...gpu, sampleType: sampleTypeOf('r32float', undefined), twin,
                view: twin.texture.createView({
                    label: 'd3d10:view:depth-floats',
                    format: 'r32float',
                    dimension: gpu.dimension,
                    baseMipLevel: view.range.mip,
                    mipLevelCount: view.range.levels,
                    baseArrayLayer: view.range.first,
                    arrayLayerCount: view.range.count,
                }) } : null;
        }
        if (gpu.floats)
        {
            twinUses.add(backing, gpu.floats.twin, view.range, false);
        }
        return gpu.floats;
    };

    /**
     * Records the passes that copy a depth texture's every level and slice
     * into its float twin, where the texture was written since the last.
     *
     * @param {any} backing @param {any} twin
     */
    const fillDepthFloats = (backing, twin)=>{
        const writes = backing.writes ?? 0;
        if (twin.filled === writes)
        {
            return;
        }
        twin.filled = writes;
        const layers = backing.made.size.depthOrArrayLayers ?? 1;
        const pipeline = computePipelineFor('depth-floats', DEPTH_FLOAT_SHADER,
            [{ binding: 0, visibility: STAGE.COMPUTE,
                texture: { sampleType: 'depth', viewDimension: '2d-array' } },
            { binding: 1, visibility: STAGE.COMPUTE, storageTexture: { access: 'write-only',
                format: 'r32float', viewDimension: '2d-array' } }],
            'd3d10:depth-floats');
        for (let mip = 0; mip < backing.made.mipLevelCount; mip++)
        {
            const level = backing.layout.levels[mip];
            /** @param {any} texture @param {object} aspect */
            const slices = (texture, aspect)=>texture.createView({ label: 'd3d10:depth-floats',
                dimension: '2d-array', ...aspect, baseMipLevel: mip, mipLevelCount: 1,
                baseArrayLayer: 0, arrayLayerCount: layers });
            twin.fills[mip] ??= [{ binding: 0, resource: slices(backing.texture,
                { aspect: 'depth-only' }) }, { binding: 1, resource: slices(twin.texture, {}) }];
            record({
                kind: 'dispatch',
                what: 'a depth texture read as floats was not copied into the texture read',
                ids: [backing.id],
                pipeline,
                entries: twin.fills[mip],
                grid: [Math.ceil(level.width / 8), Math.ceil(level.height / 8), layers],
            });
        }
    };

    /**
     * Work that needs room in the bottle, where none left is this call's loss.
     *
     * @param {string} what  the call, for who reads the loss @param {() => void} run
     * @returns {boolean}  whether it was done
     */
    const asLoss = (what, run)=>{
        try
        {
            run();
            return true;
        }
        catch (e){
            lostToRoom(what, e);
            return false;
        }
    };

    /**
     * A call that found no room is lost, and said; any other failure goes on.
     *
     * @param {string} what @param {unknown} e
     */
    const lostToRoom = (what, e)=>{
        if (/** @type {any} */ (e)?.name !== 'NoRoom')
        {
            throw e;
        }
        lose(`${what} does nothing: ${e}`);
    };

    /**
     * Whether a resource has its bytes, held now if nothing looked at them before: for a call that
     * writes or reads them.
     *
     * @param {any} resource @param {string} what  the call
     */
    const hasBytes = (resource, what)=>backings.get(resource)?.looked === true
        || holdsBytes(resource, what);
    /** Apart, as the closure is the first look's alone. @param {any} resource @param {string} what */
    const holdsBytes = (resource, what)=>asLoss(what, ()=>void backingOf(resource).bytes);

    /**
     * @param {any} resource
     * @param {number} subresource
     * @returns {{ level: number, slice: number }}
     */
    const subresourceOf = (resource, subresource)=>{
        const levels = resource.desc.MipLevels;
        return { level: subresource % levels, slice: Math.floor(subresource / levels) };
    };

    /** @param {any} resource @param {number} subresource @returns {LevelGeometry} */
    const levelOf = (resource, subresource)=>
        backingOf(resource).layout.levels[subresource % resource.desc.MipLevels];
    /** Where a subresource is in its resource's bytes. @param {any} resource @param {number} subresource */
    const startOf = (resource, subresource)=>
        Math.floor(subresource / resource.desc.MipLevels) * backingOf(resource).layout.sliceBytes
            + levelOf(resource, subresource).offset;

    /**
     * @param {any} resource
     * @param {number} subresource
     * @returns {{ bytes: Uint8Array, rowPitch: number, depthPitch: number,
     *             level: LevelGeometry }}
     */
    const subresourceBytes = (resource, subresource)=>{
        const backing = backingOf(resource);
        const geometry = levelOf(resource, subresource);
        const at = startOf(resource, subresource);
        const length = geometry.depthPitch * geometry.depth;
        return {
            bytes: backing.lent ? spanIn(backing, at, length)
                : backing.bytes.subarray(at, at + length),
            rowPitch: geometry.rowPitch,
            depthPitch: geometry.depthPitch,
            level: geometry,
        };
    };

    /**
     * Every texel of a level's slices in a texture's own bytes set to one
     * texel's bytes: an array's layers, or a volume's depth slices.
     *
     * @param {any} resource
     * @param {{ mip: number, first: number, count: number }} range
     * @param {Uint8Array} element
     */
    const clearHeld = (resource, range, element)=>{
        const { layout, bytes } = backingOf(resource);
        const geometry = layout.levels[range.mip];
        const volume = resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D;
        for (let slice = range.first; slice < range.first + range.count; slice++)
        {
            const base = volume ? geometry.offset + slice * geometry.depthPitch
                : slice * layout.sliceBytes + geometry.offset;
            for (let row = 0; row < geometry.height; row++)
            {
                const start = base + row * geometry.rowPitch;
                for (let x = 0; x < geometry.width; x++)
                {
                    bytes.set(element, start + x * element.length);
                }
            }
        }
    };

    /**
     * A box in texels as the host layout counts it: whole blocks, a row in
     * bytes, and clipped to the level it lies in.
     *
     * @param {ResourceLayout} layout
     * @param {LevelGeometry} geometry
     * @param {Box} box
     */
    const blocksOf = (layout, geometry, box)=>{
        const edge = layout.blockEdge;
        const left = Math.floor(box.left / edge);
        const top = Math.floor(box.top / edge);
        const columns = Math.ceil(Math.min(box.right, geometry.width) / edge) - left;
        return {
            left: left * layout.texelBytes,
            top,
            front: box.front,
            rowBytes: Math.max(0, columns) * layout.texelBytes,
            rows: Math.max(0, Math.ceil(Math.min(box.bottom, geometry.height) / edge) - top),
            depth: Math.max(0, Math.min(box.back, geometry.depth) - box.front),
        };
    };

    /**
     * A subresource's host bytes as the GPU texture holds them: as they are,
     * or converted where the texture keeps another format.
     *
     * @param {ResourceLayout} layout
     * @param {LevelGeometry} geometry
     * @param {Uint8Array} bytes
     * @returns {{ data: Uint8Array, bytesPerRow: number } | null}
     */
    const texelsForGpu = (layout, geometry, bytes)=>{
        const conversion = layout.storage && !layout.storage.blocks ? layout.storage.conversion
            : null;
        if (!conversion && layout.opaque)
        {
            const data = bytes.slice();
            for (let at = 3; at < data.length; at += 4)
            {
                data[at] = 0xff;
            }
            return { data, bytesPerRow: geometry.rowPitch };
        }
        if (!conversion)
        {
            return { data: bytes, bytesPerRow: geometry.rowPitch };
        }
        const bytesPerRow = geometry.width * convertedTexelBytes(conversion);
        // A slice is converted into bytes of the call's own, which the upload
        // copies before it returns; a level of one slice goes up in them as
        // they are, and only a volume's slices are gathered into one run.
        /** @type {Uint8Array | null} */
        let data = null;
        for (let z = 0; z < geometry.depth; z++)
        {
            const converted = convertTexels(conversion,
                bytes.subarray(z * geometry.depthPitch, (z + 1) * geometry.depthPitch),
                geometry.width, geometry.height);
            if (!converted)
            {
                return null;
            }
            if (geometry.depth === 1)
            {
                return { data: converted, bytesPerRow };
            }
            data ??= new Uint8Array(converted.length * geometry.depth);
            data.set(converted, z * converted.length);
        }
        return data ? { data, bytesPerRow } : null;
    };

    /**
     * Sends a subresource's host bytes to the GPU: all of them, or the box a
     * program wrote -- the rest of a level the GPU drew into is newer on the
     * GPU than on the host, and must not be overwritten with it.
     *
     * A buffer sends the range given, or the box's, or all of it.
     *
     * @param {any} resource
     * @param {number} subresource
     * @param {number} [flags]  A LockFlags value for a buffer.
     * @param {Box | null} [box]
     * @param {{ start: number, end: number } | null} [range]  a buffer's bytes that changed
     * @param {boolean} [fromGuest]  the bytes were just taken from the guest's: the two agree
     */
    const upload = (resource, subresource, flags = LockFlags.NONE, box = null,
        range = /** @type {{ start: number, end: number } | null} */ (null), fromGuest = false)=>
    {
        const backing = backingOf(resource);
        if (backing.guest && !fromGuest)
        {
            backing.hostNewer = true;
        }
        if (backing.gpu)
        {
            const start = range ? range.start : box ? Math.max(0, box.left) : 0;
            const end = range ? range.end
                : box ? Math.min(backing.size, box.right) : backing.size;
            if (end <= start)
            {
                return;
            }
            if (gpuWritten(resource))
            {
                orderedWrite(backing, start, end);
                return;
            }
            const lock = backing.gpu.lock(start, end - start, flags);
            lock.put(backing.bytes, start, end);
            backing.gpu.unlock(lock);
            return;
        }
        if (!backing.texture)
        {
            return;
        }
        if (backing.sampleCount > 1)
        {
            lose('bytes a program gives a multisampled texture are kept but not uploaded:'
                + ' WebGPU writes one only by drawing');
            return;
        }
        if (backing.layout.storage.depth)
        {
            // WebGPU copies into no depth format with a stencil, nor into a
            // 32-bit float depth: the texture is written by drawing.
            depthUpload(resource, subresource);
            return;
        }
        const { level, slice } = subresourceOf(resource, subresource);
        const geometry = backing.layout.levels[level];
        const held = subresourceBytes(resource, subresource);
        const { sent } = backing;
        const whole = sent?.[subresource] === 0;
        if (sent)
        {
            sent[subresource] = 1;
            if (backing.layout.storage.blocks === 'dxt1' && hasFourthColour(held.bytes))
            {
                decodedFromNow(resource, backing);
                return;
            }
        }
        const layout = backing.layout;
        const is3D = resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D;
        let texels;
        let area = { x: 0, y: 0, z: 0, width: geometry.width, height: geometry.height,
            depth: geometry.depth };
        if (box && !whole && (!layout.storage.conversion || layout.storage.blocks))
        {
            const region = blocksOf(layout, geometry, box);
            const edge = layout.blockEdge;
            const x = Math.floor(box.left / edge) * edge;
            const y = Math.floor(box.top / edge) * edge;
            area = {
                x, y, z: region.front,
                width: Math.min(box.right, geometry.width) - x,
                height: Math.min(box.bottom, geometry.height) - y,
                depth: region.depth,
            };
            const data = new Uint8Array(region.rowBytes * region.rows * region.depth);
            for (let z = 0; z < region.depth; z++)
            {
                for (let row = 0; row < region.rows; row++)
                {
                    const from = (region.front + z) * held.depthPitch
                        + (region.top + row) * held.rowPitch + region.left;
                    data.set(held.bytes.subarray(from, from + region.rowBytes),
                        (z * region.rows + row) * region.rowBytes);
                }
            }
            texels = { data, bytesPerRow: region.rowBytes };
        }
        else
        {
            texels = texelsForGpu(layout, geometry, held.bytes);
        }
        if (!texels || area.width <= 0 || area.height <= 0 || area.depth <= 0)
        {
            return;
        }
        sendArea(backing, level, { x: area.x, y: area.y, z: is3D ? area.z : slice }, area, texels);
    };

    /**
     * The levels of a texture of ASTC's blocks a view reads that nothing was written into: sent
     * as the zeros they hold, since zeros are no block of ASTC's as they are one of BC's.
     *
     * @param {any} resource @param {any} backing
     * @param {{ mip: number, levels: number, first: number, count: number }} range
     */
    const sendUnsent = (resource, backing, range)=>{
        const levels = backing.layout.levels.length;
        for (let slice = range.first; slice < range.first + range.count; slice++)
        {
            for (let level = range.mip; level < range.mip + range.levels; level++)
            {
                if (backing.sent?.[slice * levels + level] === 0)
                {
                    upload(resource, slice * levels + level);
                }
            }
        }
    };

    /**
     * A BC1 texture of ASTC's blocks kept as texels for good, given a fourth colour, which has no
     * place there: made again, and all it was sent goes up again out of its bytes here.
     *
     * @param {any} resource @param {any} backing
     */
    const decodedFromNow = (resource, backing)=>{
        const { sent } = backing;
        const { desc } = resource;
        const storage = /** @type {import('./gpuformats.js').TextureStorage} */ (
            textureStorage(desc.Format, desc.BindFlags, TEXEL_OPTIONS));
        const was = backing.texture;
        backing.sent = null;
        backing.levelViews = undefined;
        backing.layout = { ...backing.layout, options: TEXEL_OPTIONS, storage,
            format: storage.format };
        backing.texture = textureFor(resource, backing, backing.usage);
        // What was recorded reads it yet.
        leave({ texture: was });
        if (!backing.texture)
        {
            return;
        }
        backing.surface = surfaceOver(backing);
        for (let index = 0; index < sent.length; index++)
        {
            sent[index] === 1 && upload(resource, index);
        }
    };

    /** The edge of the blocks the GPU holds a texture in, 1 of texels. @param {ResourceLayout} layout */
    const gpuEdge = ({ storage, blockEdge })=>(storage?.conversion && !storage.blocks ? 1
        : blockEdge);

    /**
     * Texels as the GPU holds them, into one area of a level: at once, or in their turn where
     * commands recorded before read or write the texture.
     *
     * @param {any} backing @param {number} mipLevel @param {{ x: number, y: number, z: number }}
     *     origin @param {{ width: number, height: number, depth: number }} area
     * @param {{ data: Uint8Array, bytesPerRow: number }} texels
     */
    const sendArea = (backing, mipLevel, origin, area, texels)=>{
        const { layout } = backing;
        // What lands behind a frame (`behindFrame`) is written before the next is begun.
        if (!landing && (backing.touched ?? 0) > queued)
        {
            orderedTexels(backing, mipLevel, origin, area, texels);
            return;
        }
        try
        {
            backend.uploadTexture({
                texture: backing.texture,
                format: layout.format,
                width: area.width,
                height: area.height,
                depthOrArrayLayers: area.depth,
                mipLevel,
                origin,
                bytesPerRow: texels.bytesPerRow,
                data: texels.data,
                // Blocks go through a staging buffer, the path they arrive by.
                staging: gpuEdge(layout) > 1,
                blocks: layout.storage.blocks,
            });
        }
        catch (e){
            lose(`a ${backing.layout.format} texture is not uploaded:`
                + ` ${e && /** @type {any} */ (e).message || e}`);
        }
    };

    /**
     * The program's bytes into a box of a texture whose bytes are the GPU's alone: through room
     * held for the passing, some rows at a time.
     *
     * @param {any} resource @param {number} subresource @param {Box | null} box
     * @param {import('../internal/guest-span.js').ByteSource} data
     * @param {number} rowPitch @param {number} slicePitch
     */
    const sendPassing = (resource, subresource, box, data, rowPitch, slicePitch)=>{
        const backing = backingOf(resource);
        const { layout } = backing;
        if (!backing.texture)
        {
            // A recorded device's: the one that plays the call reads the bytes.
            noteRead(data);
            return;
        }
        const { level, slice } = subresourceOf(resource, subresource);
        const geometry = layout.levels[level];
        const region = blocksOf(layout, geometry, box ?? { left: 0, top: 0, front: 0,
            right: geometry.width, bottom: geometry.height, back: geometry.depth });
        const { rowBytes } = region;
        if (rowBytes === 0 || region.rows === 0 || region.depth === 0)
        {
            return;
        }
        const edge = layout.blockEdge;
        const is3D = resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D;
        const x = region.left / layout.texelBytes * edge;
        const width = Math.min(x + rowBytes / layout.texelBytes * edge, geometry.width) - x;
        const room = passingRoom(region.rows, rowBytes);
        const most = Math.floor(room.bytes.length / rowBytes);
        try
        {
            for (let z = 0; z < region.depth; z++)
            {
                for (let row = 0; row < region.rows; row += most)
                {
                    const rows = Math.min(most, region.rows - row);
                    putRows(room.bytes, 0, rowBytes, data, z * slicePitch + row * rowPitch,
                        rowPitch, rowBytes, rows);
                    const y = (region.top + row) * edge;
                    sendArea(backing, level, { x, y, z: is3D ? region.front + z : slice },
                        { width, height: Math.min(y + rows * edge, geometry.height) - y, depth: 1 },
                        { data: room.bytes, bytesPerRow: rowBytes });
                }
            }
        }
        finally
        {
            room.release();
        }
    };

    /** How many bytes a subresource has. @param {any} resource @param {number} subresource */
    const lengthOf = (resource, subresource)=>{
        const geometry = levelOf(resource, subresource);
        return geometry.depthPitch * geometry.depth;
    };

    /** Whether a copy not played yet reads a range of a resource where the program writes it.
     * @param {any} backing @param {number} address @param {number} length */
    const stillRead = (backing, address, length)=>backing.lent === true
        && services.guest?.reading?.(address, length) === true;

    /** What a map answers, read before the next. */
    const MAPPED = { data: /** @type {Uint8Array | null} */ (null), rowPitch: 0,
        depthPitch: 0, address: /** @type {number | undefined} */ (0), bytes: 0 };
    /**
     * A map of a resource kept in the program's memory alone.
     *
     * @param {any} resource @param {any} backing @param {number} subresource
     */
    const mapInGuest = (resource, backing, subresource)=>{
        backing.guest ??= guestStorageOf(resource.desc, backing.size);
        if (!backing.guest)
        {
            return null;
        }
        const geometry = levelOf(resource, subresource);
        MAPPED.data = null;
        MAPPED.rowPitch = geometry.rowPitch;
        MAPPED.depthPitch = geometry.depthPitch;
        const address = backing.guest.base + startOf(resource, subresource);
        MAPPED.address = address;
        MAPPED.bytes = lengthOf(resource, subresource);
        // As on Windows, a map waits until a copy out of it was made.
        if (stillRead(backing, address, MAPPED.bytes))
        {
            services.guest?.playedFirst?.();
        }
        return MAPPED;
    };

    /**
     * What was written in one: sent to the GPU, or read alone, on a recorded device, so that the
     * one that draws is lent it.
     *
     * @param {any} resource @param {any} backing @param {number} subresource
     */
    const unmapInGuest = (resource, backing, subresource)=>{
        if (backing.lent)
        {
            // Read by the copy that takes it.
            return;
        }
        const at = startOf(resource, subresource);
        const length = lengthOf(resource, subresource);
        if (backing.texture)
        {
            unmapTexture(resource, subresource, at, length);
            return;
        }
        const count = guestSpans(backing, at, length);
        for (let index = 0; index < count; index += 2)
        {
            const from = WRITTEN_SPANS[index];
            verifyGuestRange(/** @type {GuestStorage} */ (services.guest).memory,
                backing.guest.base + from, WRITTEN_SPANS[index + 1] - from);
        }
    };

    /**
     * Apart, as the closure would be made at a buffer's every unmap too.
     *
     * @param {any} resource @param {number} subresource @param {number} at @param {number} length
     */
    const unmapTexture = (resource, subresource, at, length)=>
        asLoss('Unmap', ()=>sendWritten(resource, subresource, at, length));

    /** Whether what runs now is a frame's end (`behindFrame`). */
    let landing = false;
    /**
     * Work of the processor's on bytes that are not there before the frame is done: made at its
     * end, after its read-backs, and before the next frame is begun.
     *
     * @param {any} destination  what it writes @param {any} source  what it reads
     * @param {() => void} run
     * @param {{ release: () => void } | null} [room]  what it works in, let go of after it, or
     *     where the frame was lost
     */
    const behindFrame = (destination, source, run, room = null)=>{
        const to = backingOf(destination);
        const from = backingOf(source);
        // A map of the source after this may write what the copy has yet to read.
        const waits = [waitingOn(to), ...from.readback ? [waitingOn(from)] : []];
        let delivered = false;
        if (to.gpu || to.texture)
        {
            // What is written there after this comes after it.
            wroteOnGpu(to);
        }
        record({ kind: 'behind',
            /** @param {any} done  null where the frame was lost */
            deliver(done){
                if (delivered)
                {
                    return;
                }
                delivered = true;
                landing = true;
                try
                {
                    done && asLoss('a copy', run);
                }
                finally
                {
                    landing = false;
                    room?.release();
                    waits.forEach(waiting=>waiting.arrive());
                }
            } });
        submit(null);
    };

    /**
     * Texels the program wrote into a texture that commands recorded before read or write: sent
     * in their turn, through a buffer of their own, as a buffer's bytes are (`orderedWrite`).
     *
     * @param {any} backing @param {number} mipLevel @param {{ x: number, y: number, z: number }}
     *     origin @param {{ width: number, height: number, depth: number }} area
     * @param {{ data: Uint8Array, bytesPerRow: number }} texels
     */
    const orderedTexels = (backing, mipLevel, origin, area, texels)=>{
        const { blocks } = backing.layout.storage;
        const edge = gpuEdge(backing.layout);
        const rows = Math.ceil(area.height / edge);
        const columns = Math.ceil(area.width / edge);
        const bytesPerRow = roundUp(blocks ? columns * 16 : texels.bytesPerRow, 256);
        const size = bytesPerRow * rows * area.depth;
        const staged = backend.createDynamicBuffer({ label: 'd3d10:ordered-texels', size,
            usage: BufferUsage.COPY_SRC | BufferUsage.COPY_DST, keep: false });
        const lock = staged.lock(0, size, LockFlags.DISCARD);
        if (blocks)
        {
            for (let row = 0; row < rows * area.depth; row++)
            {
                blocksToAstc(blocks, texels.data, row * texels.bytesPerRow,
                    wordsIn(lock.data.buffer), (lock.data.byteOffset + row * bytesPerRow) / 4,
                    columns);
            }
        }
        else
        {
            putRows(lock.data, 0, bytesPerRow, texels.data, 0, texels.bytesPerRow,
                texels.bytesPerRow, rows * area.depth);
        }
        staged.unlock(lock);
        staged.markRead();
        rewritten(backing);
        record({ kind: 'copyBufferToTexture', ids: [backing.id],
            source: { buffer: staged.gpu, bytesPerRow, rowsPerImage: rows },
            destination: { texture: backing.texture, mipLevel, origin },
            size: { width: roundUp(area.width, edge), height: rows * edge,
                depthOrArrayLayers: area.depth },
            release: staged });
    };

    /**
     * Whether the GPU's copy of a resource may be newer than the host's: one
     * a draw can write, and one the GPU copied or filtered into.
     *
     * @param {any} resource
     */
    const gpuWritten = resource=>(resource.desc.BindFlags
        & (D3D10_BIND.RENDER_TARGET | D3D10_BIND.DEPTH_STENCIL | D3D11_BIND_UNORDERED_ACCESS
            | D3D10_BIND.STREAM_OUTPUT)) !== 0
        || backingOf(resource).gpuDirty === true;

    /**
     * Bytes the program gave a buffer the GPU writes, sent in their turn
     * among the GPU's own work: through a buffer of their own and a copy
     * recorded where the write was made. Written in place before the frame,
     * as other buffers are, they would land under what earlier dispatches
     * and copies of the same frame write; renamed, the rename's copy of the
     * rest would be taken before those ran.
     *
     * ponytail: whole words; the bytes around an unaligned range are the
     * host's, which may be older than the GPU's.
     *
     * @param {any} backing @param {number} start @param {number} end
     */
    const orderedWrite = (backing, start, end)=>{
        const from = start & ~3;
        const size = Math.min(backing.gpu.size, backing.size, Math.ceil(end / 4) * 4) - from;
        if (size > 0)
        {
            orderedBytes(backing, from, backing.bytes, from, size);
        }
    };

    /**
     * @param {any} backing @param {number} at  a whole word
     * @param {import('../internal/guest-span.js').ByteSource} data @param {number} from
     * @param {number} length  up to a whole word, or the buffer's end
     */
    const orderedBytes = (backing, at, data, from, length)=>{
        const size = roundUp(length, 4);
        const staged = backend.createDynamicBuffer({
            label: 'd3d10:ordered-write', size, usage: BufferUsage.COPY_SRC | BufferUsage.COPY_DST,
            keep: false, gpuOnly: true,
        });
        staged.replace(data, from, length);
        staged.markRead();
        record({ kind: 'copyBuffer', source: staged.gpu, sourceOffset: 0,
            destination: backing.gpu.gpu, destinationOffset: at, size, release: staged });
    };

    /**
     * The program's bytes into a buffer whose bytes are the GPU's alone, read where they lie.
     *
     * @param {any} resource @param {number} start
     * @param {import('../internal/guest-span.js').ByteSource} data @param {number} from
     * @param {number} length @param {boolean} [fresh]  nothing recorded names the buffer yet
     */
    const sendBytes = (resource, start, data, from, length, fresh = false)=>{
        const backing = backingOf(resource);
        if (!backing.gpu)
        {
            // A recorded device's: the one that plays the call reads the bytes.
            noteRead(data);
            return;
        }
        const end = start + length;
        if (length <= 0)
        {
            return;
        }
        if (!(data instanceof GuestSpan || data instanceof Uint8Array)
            || (start & 3) !== 0 || ((end & 3) !== 0 && end !== backing.size))
        {
            const room = holds('d3d10/passing', length, true);
            putBytes(room.bytes, 0, data, from, length);
            mergeBehind(resource, resource, start, length, ()=>room.bytes, room);
            return;
        }
        if (!fresh && gpuWritten(resource))
        {
            orderedBytes(backing, start, data, from, length);
            return;
        }
        backing.gpu.replace(data, from, length, start);
    };

    /**
     * Bytes into a buffer on the GPU at the frame's end, any number of them at any place: the
     * words they begin and end in are read back for the bytes beside them, as the GPU writes whole
     * words alone.
     *
     * @param {any} destination @param {any} source  what `bytesOf` answers out of
     * @param {number} start @param {number} length
     * @param {() => Uint8Array | null} bytesOf
     * @param {{ release: () => void } | null} [held]  `behindFrame`'s room
     */
    const mergeBehind = (destination, source, start, length, bytesOf, held)=>{
        const to = backingOf(destination);
        const first = start & ~3;
        const last = (start + length - 1) & ~3;
        /** @type {Uint8Array[] | null} */
        let around = null;
        to.gpu.markRead();
        record({
            kind: 'readbackBuffer',
            ranges: [first, last].map(offset=>({ buffer: to.gpu.gpu, offset, size: 4 })),
            /** @param {Uint8Array[] | null} results */
            deliver(results){
                around ??= results;
            },
        });
        behindFrame(destination, source, ()=>{
            const bytes = bytesOf();
            if (!bytes || !around)
            {
                return;
            }
            const room = holds('d3d10/passing', last + 4 - first, true);
            try
            {
                putBytes(room.bytes, last - first, around[1]);
                putBytes(room.bytes, 0, around[0]);
                putBytes(room.bytes, start - first, bytes, 0, length);
                if (!to.unkept)
                {
                    putBytes(to.bytes, start, bytes, 0, length);
                }
                to.gpu.land(first, room.bytes, last + 4 - first);
            }
            finally
            {
                room.release();
            }
        }, held);
    };

    /**
     * One element over and over from `start` to `end` of a buffer, in its turn.
     *
     * @param {any} resource @param {number} start @param {number} end @param {Uint8Array} element
     */
    const fillBytes = (resource, start, end, element)=>{
        const room = passingRoom(Math.ceil((end - start) / FILL_BYTES), FILL_BYTES);
        const most = Math.min(end - start, room.bytes.length);
        try
        {
            for (let at = 0; at < most; at++)
            {
                room.bytes[at] = element[at % element.length];
            }
            for (let at = start; at < end; at += most)
            {
                sendBytes(resource, at, room.bytes, 0, Math.min(most, end - at));
            }
        }
        finally
        {
            room.release();
        }
    };

    /**
     * Whether bytes held here too share a word with some only the GPU wrote: as it takes whole
     * words, those beside them would go up as they were before it wrote.
     *
     * @param {any} resource @param {number} start @param {number} length
     */
    const besideGpu = (resource, start, length)=>((start | length) & 3) !== 0
        && !backingOf(resource).unkept && gpuWritten(resource);

    /**
     * A copy between buffers: the GPU's where both are there and it is of whole words, else
     * through the processor, once the bytes a frame under way brings either are there.
     *
     * @param {any} destination @param {number} offset
     * @param {any} source @param {Box | null} box
     */
    const bufferCopy = (destination, offset, source, box)=>{
        const from = backingOf(source);
        const to = backingOf(destination);
        const left = box ? box.left : 0;
        const size = Math.min((box ? box.right : from.size) - left, to.size - offset,
            from.size - left);
        if (size <= 0)
        {
            return;
        }
        if (from.gpu && (from.unkept || gpuWritten(source)))
        {
            if (gpuBufferCopy(destination, to, offset, from, left, size))
            {
                return;
            }
            bufferMerged(destination, offset, source, left, size);
            return;
        }
        bufferCopyHere(destination, offset, source, left, size);
    };

    /**
     * A copy of no whole words out of what the GPU wrote: read back, then merged.
     *
     * @param {any} destination @param {number} offset @param {any} source @param {number} left
     * @param {number} size
     */
    const bufferMerged = (destination, offset, source, left, size)=>{
        const from = backingOf(source);
        /** @type {Uint8Array[] | null} */
        let read = null;
        from.gpu.markRead();
        record({ kind: 'readbackBuffer', ranges: [{ buffer: from.gpu.gpu, offset: left, size }],
            /** @param {Uint8Array[] | null} results */
            deliver(results){
                read ??= results;
            } });
        mergeBehind(destination, source, offset, size, ()=>read && read[0]);
    };

    /**
     * A copy by the processor.
     *
     * @param {any} destination @param {number} offset @param {any} source @param {number} left
     * @param {number} size
     */
    const bufferCopyHere = (destination, offset, source, left, size)=>{
        const from = backingOf(source);
        const to = backingOf(destination);
        asLoss('a copy', ()=>{
            const given = from.lent ? spanIn(from, 0, from.size) : from.bytes;
            /** @param {import('../internal/guest-span.js').ByteSource} bytes @param {number} at */
            const put = (bytes, at)=>{
                if (to.unkept)
                {
                    sendBytes(destination, offset, bytes, at, size);
                    return;
                }
                putBytes(to.bytes, offset, bytes, at, size);
                upload(destination, 0, LockFlags.NONE, null, { start: offset, end: offset + size });
            };
            if (!from.readback && !to.readback && !besideGpu(destination, offset, size))
            {
                put(given, left);
                return;
            }
            // The bytes a frame under way brings come first. The program may write the source
            // meanwhile, unless it waits for it too.
            const room = from.readback ? null : holds('d3d10/passing', size, true);
            if (room)
            {
                putBytes(room.bytes, 0, given, left, size);
            }
            const bytesOf = ()=>(room ? room.bytes : from.bytes.subarray(left, left + size));
            if (to.gpu)
            {
                mergeBehind(destination, source, offset, size, bytesOf, room);
                return;
            }
            behindFrame(destination, source, ()=>put(bytesOf(), 0), room);
        });
    };

    /** Whether the GPU keeps a compressed format as its blocks. @param {ResourceLayout} layout */
    const blocksKept = layout=>layout.blockEdge > 1 && !layout.storage?.conversion;

    /**
     * Whether a level of this texture can be read back as it is: texels the
     * GPU keeps in the program's own layout, one sample each. A depth format
     * or one converted on the way to the GPU cannot be.
     *
     * @param {any} backing
     */
    const readable = backing=>{
        const storage = backing.layout.storage;
        return !!storage && (!storage.conversion || programTexelBytes(storage.conversion) > 0)
            && !storage.depth && (TEXEL_BYTES[storage.format] > 0 || blocksKept(backing.layout))
            && backing.sampleCount === 1;
    };

    /**
     * The bytes a texel of a texture that can be read back comes back as to
     * the program: its own, A8's one (the alpha of the RGBA it is kept as),
     * or a 16-bit normalised format's (its codes, of the floats kept).
     *
     * @param {any} backing
     */
    const programTexel = backing=>(blocksKept(backing.layout) ? backing.layout.texelBytes
        : backing.layout.storage.conversion
            ? programTexelBytes(backing.layout.storage.conversion)
            : TEXEL_BYTES[backing.layout.storage.format]);

    /**
     * A read back's delivery given the image as the program's texels.
     *
     * @param {any} backing
     * @param {(image: { width: number, height: number, data: Uint8Array } | null) => void} deliver
     * @returns {(image: { width: number, height: number, data: Uint8Array } | null) => void}
     */
    const asProgramTexels = (backing, deliver)=>{
        if (blocksKept(backing.layout))
        {
            // As many columns and rows as there are blocks.
            const edge = backing.layout.blockEdge;
            return image=>deliver(image ? { ...image, width: Math.ceil(image.width / edge),
                height: Math.ceil(image.height / edge) } : null);
        }
        const conversion = backing.layout.storage.conversion;
        if (isSixteenBit(conversion))
        {
            return image=>deliver(image ? { ...image,
                data: sixteenBitFromFloats(conversion, image.data) } : null);
        }
        if (isThreeWords(conversion))
        {
            return image=>deliver(image ? { ...image, data: threeWordsFromFour(image.data) }
                : null);
        }
        if (conversion !== 'a8')
        {
            return deliver;
        }
        return image=>{
            if (!image)
            {
                deliver(null);
                return;
            }
            const data = new Uint8Array(image.data.length >> 2);
            for (let at = 0; at < data.length; at++)
            {
                data[at] = image.data[at * 4 + 3];
            }
            deliver({ ...image, data });
        };
    };

    /**
     * @param {any} view
     * @returns {any} the GPU view a shader or a pass sees the resource through
     */
    const viewOf = view=>{
        let gpu = views.get(view);
        if (gpu && gpu.of === gpu.backing.texture)
        {
            touch(gpu.backing);
            if (gpu.twin)
            {
                twinUses.add(gpu.backing, gpu.twin, view.range, false);
            }
            return gpu;
        }
        const { resource } = view;
        const backing = backingOf(resource);
        if (!backing.texture)
        {
            return null;
        }
        backing.sent && sendUnsent(resource, backing, view.range);
        /** @type {{ desc?: any }} */
        const described = {};
        view.GetDesc(described);
        const desc = described.desc;
        const shape = view.dimensionName ?? '';
        const isCube = shape === 'TEXTURECUBE';
        const array = shape.endsWith('ARRAY') || isCube;
        let chosen = viewFormatOf(backing.layout.storage, desc.Format, backing.layout.options);
        const twin = chosen.reinterpreted ? twinOf(backing, desc.Format) : null;
        if (twin)
        {
            chosen = { format: twin.format, reinterpreted: false };
        }
        else if (chosen.reinterpreted)
        {
            diverge(`a view of a typeless texture as format ${desc.Format} reads it as`
                + ` ${chosen.format}: its bytes cannot be carried into a texture of that format`);
        }
        const dimension = resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D
            ? '3d'
            : isCube ? 'cube' : shape === 'TEXTURECUBEARRAY' ? 'cube-array'
                : array ? '2d-array' : '2d';
        const created = (twin ? twin.texture : backing.texture).createView({
            label: `d3d10:view:${chosen.format ?? chosen.aspect}`,
            ...(chosen.format ? { format: chosen.format } : {}),
            ...(chosen.aspect ? { aspect: chosen.aspect } : {}),
            dimension,
            baseMipLevel: view.range.mip,
            mipLevelCount: view.range.levels,
            baseArrayLayer: resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D
                ? 0
                : view.range.first,
            arrayLayerCount: resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D
                ? 1
                : view.range.count,
        });
        gpu = { view: created, sampleType: sampleTypeOf(chosen.format, chosen.aspect), dimension,
            multisampled: backing.sampleCount > 1, backing, twin, of: backing.texture,
            stencil: chosen.aspect === 'stencil-only' };
        views.set(view, gpu);
        touch(backing);
        if (twin)
        {
            twinUses.add(backing, twin, view.range, false);
        }
        return gpu;
    };

    /** @param {any} state a sampler state object */
    const isComparisonSampler = state=>(stateDesc(state).Filter
        & D3D10_FILTER_COMPARISON_BIT) !== 0;

    /** @param {any} state a sampler state object */
    const samplerOf = (state, nearest = false)=>(nearest ? pointSamplers : samplers).get(state)
        ?? madeSampler(state, nearest);
    /** Apart from the look each draw makes. @param {any} state @param {boolean} nearest */
    const madeSampler = (state, nearest)=>{
        const kept = nearest ? pointSamplers : samplers;
        /** @type {{ desc?: any }} */
        const held = {};
        state.GetDesc(held);
        const desc = held.desc;
        const filter = desc.Filter;
        const anisotropic = (filter & D3D10_FILTER_ANISOTROPIC_BIT) !== 0;
        const comparison = (filter & D3D10_FILTER_COMPARISON_BIT) !== 0;
        // The filter word is three bits: mip in bit 0, magnification in bit 2,
        // minification in bit 4; anisotropy implies linear on all three.
        const linear = (/** @type {number} */ bit)=>(!nearest && (anisotropic || (filter & bit)
            !== 0) ? 'linear' : 'nearest');
        if (nearest && (anisotropic || (filter & 0x15) !== 0))
        {
            diverge('a depth texture read through a filtering sampler is read at its nearest'
                + ' texel: WebGPU filters depth only when it compares it');
        }
        const gpu = createSampler({
            label: `d3d10:sampler:${filter.toString(16)}`,
            addressModeU: ADDRESS[desc.AddressU] ?? 'repeat',
            addressModeV: ADDRESS[desc.AddressV] ?? 'repeat',
            addressModeW: ADDRESS[desc.AddressW] ?? 'repeat',
            magFilter: linear(0x4),
            minFilter: linear(0x10),
            mipmapFilter: linear(0x1),
            // Direct3D takes a MaxLOD under the MinLOD; WebGPU refuses it.
            lodMinClamp: Math.min(32, Math.max(0, desc.MinLOD)),
            lodMaxClamp: Math.max(Math.min(32, Math.max(0, desc.MinLOD)),
                Math.min(32, desc.MaxLOD)),
            maxAnisotropy: anisotropic && !nearest ? Math.max(1, desc.MaxAnisotropy) : 1,
            ...(comparison ? { compare: COMPARE[desc.ComparisonFunc] ?? 'never' } : {}),
        });
        if (filter === D3D10_FILTER.TEXT_1BIT)
        {
            diverge('a text-filtering sampler is used as a point sampler');
        }
        kept.set(state, gpu);
        return gpu;
    };

    /** Zeros a slot with nothing bound is read from, grown as draws need more. @type {any} */
    let zeros = null;
    /**
     * At least `bytes` of zeros as a vertex buffer. WebGPU creates a buffer
     * zeroed, and nothing ever writes this one.
     *
     * @param {number} bytes
     */
    const zeroVertices = bytes=>{
        if (!zeros || zeros.size < bytes)
        {
            if (zeros)
            {
                leave({ buffer: zeros });
            }
            zeros = backend.createDynamicBuffer({
                label: 'd3d10:unbound-vertices',
                size: Math.max(bytes, 4096),
                usage: BufferUsage.VERTEX | BufferUsage.COPY_DST,
            });
        }
        return zeros.gpu;
    };

    /**
     * What an unbound slot reads as: zeros, black, and a point sampler -- a
     * texture of the type and shape the shader declared, because WebGPU binds
     * nothing else there.
     */
    const placeholdersOf = ()=>placeholders ??= placeholdersMade();
    const placeholdersMade = ()=>{
        // As many constants as a buffer can hold, so that any declaration
        // reads zeros where nothing is bound.
        const buffer = backend.createDynamicBuffer({
            label: 'd3d10:unbound-constants',
            size: MOST_CONSTANT_BYTES,
            usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST,
        });
        // An unbound buffer view: its zeroed uniform above says no elements.
        const storage = backend.createDynamicBuffer({
            label: 'd3d10:unbound-buffer-view',
            size: 16,
            usage: BufferUsage.STORAGE | BufferUsage.COPY_DST,
        });
        // What a dispatch writes through where no view is bound: apart from
        // the buffer above, which a dispatch may read in the same pass.
        const writable = backend.createDynamicBuffer({
            label: 'd3d10:unbound-uav',
            size: 16,
            usage: BufferUsage.STORAGE | BufferUsage.COPY_DST,
        });
        /** @type {Map<string, any>} */
        const storageTextures = new Map();
        /** @type {Map<string, any>} */
        const textures = new Map();
        /** @type {Record<string, string>} */
        const formats = {
            float: 'rgba8unorm', 'unfilterable-float': 'rgba8unorm', depth: 'depth32float',
            uint: 'rgba8uint', sint: 'rgba8sint',
        };
        return {
            buffer,
            storage,
            writable,
            /** @param {{ format: string, viewDimension: string }} kind */
            storageTexture(kind){
                const key = `${kind.format}:${kind.viewDimension}`;
                let view = storageTextures.get(key);
                if (!view)
                {
                    view = backend.createTexture({
                        label: `d3d10:unbound-uav:${key}`,
                        size: { width: 1, height: 1, depthOrArrayLayers: 1 },
                        dimension: kind.viewDimension === '3d' ? '3d' : '2d',
                        format: kind.format,
                        usage: TextureUsage.STORAGE_BINDING,
                    }).createView({ label: `d3d10:unbound-uav:${key}`,
                        dimension: kind.viewDimension });
                    storageTextures.set(key, view);
                }
                return view;
            },
            /** @param {{ sampleType: string, viewDimension: string }} kind */
            view(kind){
                const key = `${kind.sampleType}:${kind.viewDimension}`;
                let view = textures.get(key);
                if (!view)
                {
                    const cube = kind.viewDimension.startsWith('cube');
                    const texture = backend.createTexture({
                        label: `d3d10:unbound-texture:${key}`,
                        size: { width: 1, height: 1, depthOrArrayLayers: cube ? 6 : 1 },
                        dimension: kind.viewDimension === '1d' || kind.viewDimension === '3d'
                            ? kind.viewDimension
                            : '2d',
                        format: formats[kind.sampleType] ?? 'rgba8unorm',
                        usage: TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST,
                    });
                    view = texture.createView({
                        label: `d3d10:unbound-texture:${key}`, dimension: kind.viewDimension,
                    });
                    textures.set(key, view);
                }
                return view;
            },
            sampler: createSampler({ label: 'd3d10:unbound-sampler' }),
            comparison: createSampler({ label: 'd3d10:unbound-comparison', compare: 'never' }),
        };
    };

    /**
     * A buffer bound through a shader resource view: its bytes as storage at
     * the view's texture binding, and at its view binding a uniform of the
     * view's format, first element, element count and element size, which the
     * shader decodes the element with.
     *
     * @param {any} stage
     * @param {import('./wgsl.js').BindGroupLayoutEntry} entry
     * @param {any} fallback
     */
    const bufferViewBinding = (stage, entry, fallback)=>{
        const isView = entry.binding >= BINDING.BUFFER_VIEW;
        const slot = entry.binding - (isView ? BINDING.BUFFER_VIEW : BINDING.TEXTURE);
        const view = stage.shaderResources[slot] ?? null;
        const backing = view?.dimensionName === 'BUFFER' ? backingOf(view.resource) : null;
        /** @type {{ desc?: any }} */
        const described = {};
        view?.GetDesc(described);
        const format = described.desc?.Format ?? 0;
        // A raw or structured view is read by words, whatever its format says.
        const decodable = backing?.gpu && (BUFFER_VIEW_FORMATS.has(format)
            || format === DXGI_FORMAT.UNKNOWN || format === DXGI_FORMAT.R32_TYPELESS);
        if (!isView && view && !decodable)
        {
            diverge(backing?.gpu
                ? `a buffer view of format ${format} is read as zeros: no decoding is kept for it`
                : 'a texture view bound where the shader reads a buffer is read as zeros');
        }
        if (!decodable)
        {
            return {
                binding: entry.binding,
                resource: { buffer: (isView ? fallback.buffer : fallback.storage).gpu,
                    offset: 0, size: 16 },
            };
        }
        if (!isView)
        {
            backing.gpu.markRead();
            return {
                binding: entry.binding,
                resource: { buffer: backing.gpu.gpu, offset: 0,
                    size: Math.ceil(view.resource.desc.ByteWidth / 4) * 4 },
            };
        }
        return { binding: entry.binding,
            resource: { buffer: viewUniformOf(view, described.desc), offset: 0, size: 16 } };
    };

    /**
     * The uniform a shader reads a buffer view through: its format, first
     * element, element count and element size.
     *
     * @param {any} view @param {any} desc
     */
    const viewUniformOf = (view, desc)=>{
        const elementBytes = desc.elementBytes ?? FORMAT_INFO[desc.Format]?.bytesPerPixel ?? 4;
        const said = `${desc.Format}:${desc.ElementOffset ?? 0}:${desc.ElementWidth ?? 0}`
            + `:${elementBytes}`;
        let uniform = bufferViews.get(said);
        if (!uniform)
        {
            uniform = backend.createDynamicBuffer({
                label: 'd3d10:buffer-view',
                size: 16,
                usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST,
            });
            const lock = uniform.lock(0, 16, LockFlags.NONE);
            const words = new DataView(lock.data.buffer, lock.data.byteOffset, 16);
            words.setUint32(0, desc.Format, true);
            words.setUint32(4, desc.ElementOffset ?? 0, true);
            words.setUint32(8, desc.ElementWidth ?? 0, true);
            words.setUint32(12, elementBytes, true);
            uniform.unlock(lock);
            bufferViews.set(said, uniform);
        }
        return uniform.gpu;
    };

    /**
     * The sample type a view of this format binds as.
     *
     * @param {string | undefined} format
     * @param {string | undefined} aspect
     * @returns {string}
     */
    const sampleTypeOf = (format, aspect)=>{
        if (aspect === 'depth-only' || (format && isDepthFormat(format)))
        {
            return 'depth';
        }
        if (aspect === 'stencil-only' || /uint$/.test(format ?? ''))
        {
            return 'uint';
        }
        if (/sint$/.test(format ?? ''))
        {
            return 'sint';
        }
        // A 32-bit float is filtered only on a device with the feature for it.
        return /32float/.test(format ?? '') && backend?.hasFeature?.('float32-filterable') !== true
            ? 'unfilterable-float' : 'float';
    };

    /** @type {Record<string, string[]>} what each layout sample type accepts */
    const ACCEPTS = {
        float: ['float'],
        'unfilterable-float': ['float', 'unfilterable-float', 'depth'],
        depth: ['depth'],
        uint: ['uint'],
        sint: ['sint'],
    };

    // --- shaders and pipelines ---

    const shaderTexts = createShaderTexts(detail=>lose(detail));
    /** A shader's container when it is asked for, the shader held weakly as by its text.
     * @param {any} shader */
    const containerLater = shader=>{
        const from = new WeakRef(shader);
        return ()=>{
            const still = from.deref();
            if (!still)
            {
                const detail = 'a shader is linked after it is gone: what it was for is not drawn';
                lose(detail);
                throw new Error(detail);
            }
            return still.container;
        };
    };
    /**
     * A shader's translation whose body is a text let go of (`shader-text.js`): read by a link,
     * it is kept while links read it.
     *
     * @param {any} shader @param {Parameters<typeof translateShader>[1]} [options]
     * @returns {import('./wgsl.js').TranslatedShader & { text: ShaderText }}
     */
    const textOnDemand = (shader, options)=>{
        const translated = translateShader(shader.container, options, containerLater(shader));
        return translated.source ? Object.assign(translated, { text: NO_TEXT })
            : withText(shader, translated, options);
    };
    /** @param {any} shader @param {import('./wgsl.js').TranslatedShader} translated
     * @param {Parameters<typeof translateShader>[1]} [options] */
    const withText = (shader, { body, ...rest }, options)=>{
        const text = shaderTexts.of(body, shader, one=>
            translateShader(one.container, options).body);
        text.hold();
        return { ...rest, text, get body(){
            return text.hold();
        } };
    };

    /**
     * @param {any} shader a shader object holding a parsed container, or null
     *     for the pixel stage of a draw that binds none
     * @param {string} [variant]  What the textures bound make of it (`variantOf`).
     */
    const translationOf = (shader, variant = '')=>{
        if (!shader)
        {
            return NO_PIXEL_SHADER;
        }
        if (variant)
        {
            let variants = variantTranslations.get(shader);
            if (!variants)
            {
                variants = new Map();
                variantTranslations.set(shader, variants);
            }
            let made = variants.get(variant);
            if (!made)
            {
                const [multisampled, depth, biases, stored, stencil, sizes] = variant.split('|');
                /** @param {string} slots */
                const list = slots=>(slots ? slots.split(',').map(Number) : []);
                made = textOnDemand(shader, {
                    multisampled: list(multisampled), depth: list(depth), stencil: list(stencil),
                    samplerBias: Object.fromEntries((biases ?? '').split(',').filter(Boolean)
                        .map(pair=>pair.split(':').map(Number))),
                    uavFormats: Object.fromEntries((stored ?? '').split(',').filter(Boolean)
                        .map(pair=>pair.split(':')).map(([slot, format])=>[Number(slot), format])),
                    constantSizes: Object.fromEntries((sizes ?? '').split(',').filter(Boolean)
                        .map(pair=>pair.split(':').map(Number))),
                });
                variants.set(variant, made);
            }
            return made;
        }
        let translation = translations.get(shader);
        if (!translation)
        {
            translation = textOnDemand(shader);
            translations.set(shader, translation);
        }
        return translation;
    };

    /**
     * What a stage of a draw binds for its shader. Read once a translation: linking the
     * stages for it at every draw wrote both shaders' whole text to throw it away.
     *
     * @param {any} shader @param {string} variant @param {number} visibility
     * @returns {any[]}
     */
    const entriesOf = (shader, variant, visibility)=>{
        const translation = translationOf(shader, variant);
        let entries = stageEntries.get(translation);
        if (!entries)
        {
            entries = constantsAtOffsets(ownEntries(translation, visibility), offsetsAStage);
            stageEntries.set(translation, entries);
        }
        return entries;
    };

    /**
     * What the views a stage binds make of its shader's translation, as a
     * key: the slots where it declares a multisampled texture and the view is
     * of one with several samples, read by sample; and, after a bar, the
     * slots where it declares a float texture and the view is of a depth
     * buffer, declared as a depth texture -- a shadow map, a depth read back
     * -- which a float texture's binding does not take, on a device that
     * filters no 32-bit float (one that does reads a float twin of the
     * depth there, `depthFloatOf`). Empty for nearly
     * every draw, and found from the few textures the shader declares.
     *
     * @param {any} stage
     * @returns {string}
     */
    const variantOf = (stage, written = NO_VIEWS)=>{
        if (!stage.shader)
        {
            return '';
        }
        // By index throughout: asked twice a draw, and a walk by `of` makes an iterator.
        variantLength = 0;
        const declares = translationOf(stage.shader);
        const { textures, uavs, constantBuffers } = declares;
        for (let index = 0; index < textures.length; index++)
        {
            const texture = textures[index];
            const view = stage.shaderResources[texture.slot];
            const gpu = view ? viewOf(view) : null;
            if (!gpu)
            {
                continue;
            }
            if (texture.dimension === RESOURCE_DIMENSION.TEXTURE2DMS && gpu.multisampled)
            {
                varies(VARIES.MULTISAMPLED, texture.slot, 0);
            }
            else if (gpu.sampleType === 'depth' && !gpu.multisampled && !depthFloats
                && texture.returnType !== RETURN_TYPE.UINT
                && texture.returnType !== RETURN_TYPE.SINT
                && DEPTH_DIMENSIONS.has(texture.dimension))
            {
                varies(VARIES.DEPTH, texture.slot, 0);
            }
            else if (gpu.stencil)
            {
                varies(VARIES.STENCIL, texture.slot, 0);
            }
        }
        // A sampler with a MipLODBias: WebGPU's have none, so the shader adds it.
        for (let index = 0; index < declares.samplers.length; index++)
        {
            const state = stage.samplers[declares.samplers[index].slot];
            const bias = state ? stateDesc(state).MipLODBias ?? 0 : 0;
            if (bias)
            {
                variantFloat[0] = bias;
                varies(VARIES.BIAS, declares.samplers[index].slot, variantFloatWord[0]);
            }
        }
        // The formats of the views a pixel shader writes through, which its
        // storage textures are declared as.
        for (let slot = 0; uavs.length > 0 && slot < written.length; slot++)
        {
            const format = storageFormatOf(written[slot]);
            if (format !== null)
            {
                let number = storedFormats.indexOf(format);
                number = number < 0 ? storedFormats.push(format) - 1 : number;
                varies(VARIES.STORED, slot, number);
            }
        }
        // A constant buffer read at a computed register reaches as far as
        // the buffer bound, past what the shader declares (test_cb_relative_addressing).
        for (let index = 0; index < constantBuffers.length; index++)
        {
            const declared = constantBuffers[index];
            const buffer = declared.indexed ? stage.constantBuffers[declared.slot] : null;
            const { first, count } = stage.constantWindows;
            const registers = buffer ? Math.min(MAX_CONSTANTS, count[declared.slot],
                Math.ceil(buffer.desc.ByteWidth / 16) - first[declared.slot]) : 0;
            if (registers > declared.size)
            {
                varies(VARIES.REACH, declared.slot, registers);
            }
        }
        return variantLength === 0 ? '' : variantNamed(variantWords, variantLength);
    };

    /** What a variant's word says of a slot, in the order its key lists them. */
    const VARIES = { MULTISAMPLED: 0, DEPTH: 1, BIAS: 2, STORED: 3, STENCIL: 4, REACH: 5 };
    /** Two words for each thing a stage may say: its textures, samplers, views and buffers. */
    const variantWords = new Int32Array(2 * (128 + 16 + 64 + 14));
    let variantLength = 0;
    const variantFloat = new Float32Array(1);
    const variantFloatWord = new Int32Array(variantFloat.buffer);
    /** The storage formats variants have named, each by its place. @type {string[]} */
    const storedFormats = [];
    /** @param {number} what  `VARIES` @param {number} slot @param {number} value */
    const varies = (what, slot, value)=>{
        variantWords[variantLength++] = what << 16 | slot;
        variantWords[variantLength++] = value;
    };
    /** A variant's key of its words, made for those not met before. */
    const variantNamed = createWordTable((words, length)=>{
        /** @type {(number | string)[][]} */
        const lists = [[], [], [], [], [], []];
        for (let at = 0; at < length; at += 2)
        {
            const what = words[at] >>> 16;
            const slot = words[at] & 0xffff;
            variantFloatWord[0] = words[at + 1];
            lists[what].push(what === VARIES.BIAS ? `${slot}:${variantFloat[0]}`
                : what === VARIES.STORED ? `${slot}:${storedFormats[words[at + 1]]}`
                    : what === VARIES.REACH ? `${slot}:${words[at + 1]}` : slot);
        }
        return lists.map(list=>list.join(',')).join('|');
    });

    /** @param {import('./wgsl.js').BindGroupLayoutEntry[]} entries @param {string} label */
    const layoutFor = (entries, label)=>{
        const key = layoutKey(entries);
        let layout = layouts.get(key);
        if (!layout)
        {
            layout = backend.createBindGroupLayout({ label, entries });
            layouts.set(key, layout);
        }
        return layout;
    };

    /**
     * A vertex format's spelling: WebGPU's, or one the vertex stage reads
     * itself (`PULLED_VERTEX_FORMAT`), whose slot is always pulled.
     *
     * @param {number} format
     * @returns {string | undefined}
     */
    const vertexFormatOf = format=>VERTEX_FORMAT[format] ?? PULLED_VERTEX_FORMAT[format];

    /**
     * The streams of an input layout the vertex stage reads from storage
     * itself (`VertexPull`): those WebGPU does not fetch as vertex buffers -
     * a stride or an element offset it does not align (Direct3D steps a
     * stream of bytes one by one), or per-instance data stepping once every
     * several instances, or any per-instance data of an indirect draw, whose
     * first instance only the GPU knows. Null where every stream is a vertex
     * buffer.
     *
     * A vertex shader that reads its vertex ID reads the draw's first or
     * base vertex beside them (`vertexBase`).
     *
     * @param {any} inputLayout @param {number[]} strides @param {boolean} indirect
     * @param {any} shader  the vertex shader
     * @returns {{ pull: import('./wgsl.js').VertexPull, slots: number[] } | null}
     */
    const vertexPullOf = (inputLayout, strides, indirect, shader)=>{
        const vertexBase = (shader?.container?.inputs ?? []).some((/** @type {any} */ element)=>
            element.systemValue === SYSTEM_VALUE.VERTEX_ID);
        /** @type {Map<number, number>} */
        const cursor = new Map();
        const placed = inputLayout.elements.map((/** @type {any} */ element)=>{
            const format = vertexFormatOf(element.Format);
            const slot = element.InputSlot;
            const offset = element.AlignedByteOffset === D3D10_APPEND_ALIGNED_ELEMENT
                ? roundUp(cursor.get(slot) ?? 0, 4)
                : element.AlignedByteOffset;
            cursor.set(slot, offset + (format ? VERTEX_FORMAT_BYTES[format] : 0));
            const perInstance = element.InputSlotClass
                === D3D10_INPUT_CLASSIFICATION.PER_INSTANCE_DATA;
            return { element, format, slot, offset, perInstance,
                rate: perInstance ? element.InstanceDataStepRate ?? 1 : 1 };
        });
        /** @type {number[]} */
        const slots = [];
        for (const { element, format, slot, offset, rate, perInstance } of placed)
        {
            const bytes = VERTEX_FORMAT_BYTES[format] ?? 4;
            if (format && !slots.includes(slot) && ((strides[slot] ?? 0) % 4 !== 0
                || offset % Math.min(4, bytes) !== 0 || rate > 1 || (indirect && perInstance)
                || PULLED_VERTEX_FORMAT[element.Format]))
            {
                slots.push(slot);
            }
        }
        if (slots.length === 0 && !vertexBase)
        {
            return null;
        }
        slots.sort((a, b)=>a - b);
        const streams = slots.map(slot=>{
            const first = placed.find((/** @type {any} */ one)=>one.slot === slot);
            return { stepMode: /** @type {'vertex' | 'instance'} */ (first.perInstance
                ? 'instance' : 'vertex'), rate: first.rate };
        });
        const attributes = placed.filter((/** @type {any} */ one)=>slots.includes(one.slot))
            .map((/** @type {any} */ one)=>({ semantic: one.element.SemanticName,
                index: one.element.SemanticIndex ?? 0, stream: slots.indexOf(one.slot),
                offset: one.offset, format: one.format }));
        return { pull: { streams, attributes, ...(vertexBase ? { vertexBase } : {}) }, slots };
    };

    /**
     * The vertex buffer layouts an input layout describes at the strides a
     * draw binds, matched by semantic to the shader's attributes.
     *
     * @param {any} inputLayout
     * @param {import('./wgsl.js').LinkedProgram} program
     * @param {number[]} strides
     * @param {readonly number[]} [pulled]  slots the vertex stage reads itself
     * @returns {{ buffers: object[], slots: number[] } | string}
     */
    const vertexLayouts = (inputLayout, program, strides, pulled = [])=>{
        /** @type {Map<number, { arrayStride: number, stepMode: string, attributes: object[] }>} */
        const bySlot = new Map();
        /** @type {Map<number, number>} the next append-aligned offset per slot */
        const cursor = new Map();
        for (const element of inputLayout.elements)
        {
            const format = vertexFormatOf(element.Format);
            if (!format)
            {
                return `input element format ${element.Format} has no vertex spelling`;
            }
            const slot = element.InputSlot;
            const offset = element.AlignedByteOffset === D3D10_APPEND_ALIGNED_ELEMENT
                ? roundUp(cursor.get(slot) ?? 0, 4)
                : element.AlignedByteOffset;
            cursor.set(slot, offset + VERTEX_FORMAT_BYTES[format]);
            if (pulled.includes(slot))
            {
                continue;
            }
            const attribute = program.attributes.find(candidate=>
                candidate.semantic.toUpperCase() === element.SemanticName.toUpperCase()
                && candidate.index === (element.SemanticIndex ?? 0));
            if (!attribute)
            {
                // The shader never reads it; a vertex format is still consumed
                // from the stream, which the cursor above accounts for.
                continue;
            }
            let buffer = bySlot.get(slot);
            if (!buffer)
            {
                const perInstance = element.InputSlotClass
                    === D3D10_INPUT_CLASSIFICATION.PER_INSTANCE_DATA;
                const stepRate = perInstance ? element.InstanceDataStepRate ?? 1 : 1;
                if (stepRate > 1)
                {
                    diverge('per-instance data stepping once every several instances steps'
                        + ' every instance: WebGPU steps an instance buffer by one');
                }
                buffer = {
                    // A rate of zero feeds every instance the same element,
                    // which a stride of zero is.
                    arrayStride: stepRate === 0 ? 0 : strides[slot] ?? 0,
                    stepMode: perInstance ? 'instance' : 'vertex',
                    attributes: [],
                };
                bySlot.set(slot, buffer);
            }
            buffer.attributes.push({ shaderLocation: attribute.location, offset, format });
        }
        for (const attribute of program.attributes)
        {
            const bound = [...bySlot.values()].some(buffer=>buffer.attributes.some(
                (/** @type {any} */ entry)=>entry.shaderLocation === attribute.location));
            if (!bound)
            {
                return 'the input layout has no element for'
                    + ` ${attribute.semantic}${attribute.index}`;
            }
        }
        const slots = [...bySlot.keys()].sort((a, b)=>a - b);
        return {
            buffers: slots.map(slot=>bySlot.get(slot) ?? { attributes: [] }),
            slots,
        };
    };

    const keys = createPipelineKeys();
    const { idOf } = keys;
    /** The draws of the frame being recorded, used again once it is over. */
    const drawRecords = new DrawRecords();
    const PASS = new PassRequest();
    /**
     * The targets of the pass open, by slot: each one's key, '' for none. Kept from frame to frame
     * and not cut (`passSlots` says how many), as a list grown again is made again.
     *
     * @type {string[]}
     */
    const passTargets = [];
    /** The frame being replayed and the pass open in it, one at a time. @type {any} */
    let frame = null;
    /** @type {any} */
    let pass = null;
    /** @type {any} */
    let passDepth = null;
    let passSlots = 0;
    let passStencil = 0;
    /** Whether its draws count samples. */
    let countingPass = false;
    /** The first turn of a frame that is over, and by it the others. @type {FrameTurn | null} */
    let turnFree = null;
    /** The factor it blends by. A frame's own would be copied as the frame first wrote it. */
    const passBlend = [0, 0, 0, 0];
    /** The same as a pass takes it, written over: WebGPU reads it at the call. */
    const BLEND = { r: 0.5, g: 0.5, b: 0.5, a: 0.5 };
    /** The slices a clear is of. @type {any[]} */
    const CLEARED = [];
    /** Records a clear of one slice. @param {any} target @param {ArrayLike<number>} color */
    const clearTarget = (target, color)=>{
        wroteOnGpu(target.backing);
        const command = drawRecords.takeClear();
        command.target = target;
        for (let channel = 0; channel < 4; channel++)
        {
            command.color[channel] = color[channel];
        }
        // A format whose view has no alpha of its own is kept opaque.
        if ((target.writeMask & 0x8) === 0 && target.writeMask !== 0)
        {
            command.color[3] = 1;
        }
        record(command);
    };
    /** What a draw's targets are found in: read into its record before the next. @type {any[]} */
    const boundTargets = [];
    /** @type {WeakMap<object, { positioned: boolean, layered: boolean, routed: boolean }>} */
    const rasterFacts = new WeakMap();
    /** What the stage before the rasterizer says of its vertices. @param {any} shader */
    const rasterFactsOf = shader=>{
        let facts = rasterFacts.get(shader);
        if (!facts)
        {
            const outputs = shader.container?.outputs ?? [];
            const writes = (/** @type {number} */ value)=>outputs.some(
                (/** @type {any} */ element)=>element.systemValue === value);
            facts = { positioned: writes(SYSTEM_VALUE.POSITION),
                layered: writes(SYSTEM_VALUE.RENDER_TARGET_ARRAY_INDEX),
                routed: writes(SYSTEM_VALUE.VIEWPORT_ARRAY_INDEX) };
            rasterFacts.set(shader, facts);
        }
        return facts;
    };
    /** The state of the draw being recorded, filled anew at each: a draw keeps none of it. */
    const drawState = createDrawState();
    /** What a geometry shader made of the draw being recorded; one kept copies it (`keptState`). */
    const DRAWN_GEOMETRY = { shader: /** @type {any} */ (null), gs: /** @type {any} */ (null),
        stage: /** @type {any} */ (null), stream: 0 };

    /** @param {any} state @returns {any} */
    const stateDesc = state=>{
        let desc = stateDescs.get(state);
        if (desc === undefined)
        {
            /** @type {{ desc?: any }} */
            const held = {};
            state.GetDesc(held);
            ({ desc } = held);
            stateDescs.set(state, desc);
        }
        return desc;
    };
    /** What each state or view was made as, for good. @type {WeakMap<object, any>} */
    const stateDescs = new WeakMap();

    /**
     * Every target's blend, from a blend state of either version: a 10.0 one
     * shares its factors among targets, a 10.1 one may not.
     *
     * @param {any} state
     * @returns {{ alphaToCoverage: boolean, targets: any[] }}
     */
    const blendTargetsOf = state=>{
        if (!state)
        {
            return {
                alphaToCoverage: false,
                targets: DEFAULT_BLEND.BlendEnable.map((_, index)=>({
                    ...DEFAULT_BLEND, BlendEnable: false,
                    RenderTargetWriteMask: DEFAULT_BLEND.RenderTargetWriteMask[index],
                })),
            };
        }
        /** @type {{ desc?: any }} */
        const held = {};
        state.GetDesc1(held);
        return {
            alphaToCoverage: held.desc.AlphaToCoverageEnable, targets: held.desc.RenderTarget,
        };
    };

    /**
     * @param {any} state the draw's captured state
     * @returns {Promise<any>}
     */
    const buildPipeline = async state=>{
        const vs = translationOf(state.vertexShader, state.vsVariant);
        const ps = translationOf(state.pixelShader, state.psVariant);
        /** @type {(string | null)[]} */
        const formats = state.targetFormats;
        const bound = formats.flatMap((format, index)=>(format ? [index] : []));
        const rasterizer = state.rasterizerState
            ? stateDesc(state.rasterizerState)
            : DEFAULT_RASTERIZER;
        // A constant bias on a normalised depth is n-bit steps in Direct3D;
        // WebGPU leaves its step to the implementation (a 24-bit depth kept as
        // a float steps by the depth's exponent), so the fragment stage adds
        // the whole bias itself.
        const unormBits = UNORM_DEPTH_BITS[state.depthFormat ?? ''] ?? 0;
        const emulatedBias = unormBits && rasterizer.DepthBias
            ? { units: rasterizer.DepthBias * 2 ** -unormBits,
                slope: rasterizer.SlopeScaledDepthBias, clamp: rasterizer.DepthBiasClamp }
            : undefined;
        const pulling = state.hullShader || state.geometry ? null
            : vertexPullOf(state.inputLayout, state.strides, state.indirect, state.vertexShader);
        const [layerIndex, layerCount] = (state.layerPass || '').split('/').map(Number);
        // The first target blended by the shader's second output: both
        // outputs go to it (`dualSource` in `linkProgram`).
        const firstBlend = blendTargetsOf(state.blendState).targets[0];
        const dualSource = backend.hasFeature?.('dual-source-blending') === true
            && !!firstBlend?.BlendEnable && [firstBlend.SrcBlend, firstBlend.DestBlend,
            firstBlend.SrcBlendAlpha, firstBlend.DestBlendAlpha].some(factor=>
            DUAL_SOURCE.has(factor));
        // Each target's scalar, which its output is whatever the shader says.
        const targetScalars = Object.fromEntries(bound.map(index=>[index,
            /uint$/.test(formats[index] ?? '') ? 'u32'
                : /sint$/.test(formats[index] ?? '') ? 'i32' : 'f32']));
        const linking = { targets: bound, targetScalars, depthBias: emulatedBias,
            sampleCount: state.sampleCount,
            alphaCoverage: !!blendTargetsOf(state.blendState).alphaToCoverage
                && state.sampleCount === 1,
            clipDistances: backend.hasFeature?.('clip-distances') === true,
            ...(state.layerPass ? { layerPass: { index: layerIndex, count: layerCount } } : {}),
            ...(state.viewportPass ? { viewportPass: { index: Number(state.viewportPass
                .split('/')[0]), count: Number(state.viewportPass.split('/')[1]) } } : {}),
            ...(pulling ? { vertexPull: pulling.pull } : {}),
            ...(dualSource ? { dualSource } : {}),
            ...(state.earlyDepth ? { earlyDepth: {
                compare: state.earlyDepth.split(':')[0],
                multisampled: state.earlyDepth.endsWith(':ms') } } : {}) };
        const program = state.hullShader
            ? linkDomain(vs, state.vertexShader.container, ps, state.hullShader.container,
                tessellationOf().hullOf(state.hullShader).stage, linking)
            : state.geometry
                ? linkGeometryDraw(state.geometry.gs, state.geometry.stage, state.geometry.stream,
                    ps, linking)
                : linkProgram(vs, ps, linking);
        if (program.unsupported.length > 0)
        {
            throw Object.assign(new Error('the shaders cannot be translated:'
                + ` ${program.unsupported.join('; ')}`), { untranslatable: true });
        }
        // A domain or geometry shader's vertices come from storage, not from buffers.
        const layout = state.hullShader || state.geometry ? { buffers: [], slots: [] }
            : vertexLayouts(state.inputLayout, program, state.strides, pulling?.slots);
        if (typeof layout === 'string')
        {
            throw new Error(layout);
        }
        const depthStencil = state.depthStencilState
            ? stateDesc(state.depthStencilState)
            : DEFAULT_DEPTH_STENCIL;
        const blend = blendTargetsOf(state.blendState);
        if (rasterizer.FillMode === D3D10_FILL_MODE.WIREFRAME)
        {
            diverge('wireframe fill is drawn solid: the backend has no line rasterisation'
                + ' of a triangle');
        }
        // With clipping off Direct3D 10 clamps depth to the viewport's range,
        // which WebGPU does whether or not it clips.
        const unclipped = !rasterizer.DepthClipEnable && services.depthClipControl === true;
        if (!rasterizer.DepthClipEnable && !unclipped)
        {
            diverge('depth clipping stays on: turning it off needs a GPU device made with'
                + ' depth-clip-control, which this one was not');
        }
        /**
         * @param {string | null} format
         * @param {number} index
         * @returns {object | null}
         */
        const colourTarget = (format, index)=>{
            if (!format)
            {
                return null;
            }
            const target = blend.targets[index];
            /** @param {number} factor */
            const factorOf = factor=>{
                if (!BLEND_FACTOR[factor] || (DUAL_SOURCE.has(factor) && !dualSource))
                {
                    throw new Error(`blend factor ${factor} has no counterpart`
                        + `${DUAL_SOURCE.has(factor) ? ' without dual-source-blending' : ''}`);
                }
                return BLEND_FACTOR[factor];
            };
            /** @param {number} operation @param {number} from @param {number} to */
            const part = (operation, from, to)=>blendPart(BLEND_OP[operation],
                ()=>factorOf(from), ()=>factorOf(to));
            const blended = target.BlendEnable
                ? { color: part(target.BlendOp, target.SrcBlend, target.DestBlend),
                    alpha: part(target.BlendOpAlpha, target.SrcBlendAlpha, target.DestBlendAlpha) }
                : null;
            if (target.BlendEnable && !blendable(format, float32Blending) && !/int$/.test(format))
            {
                diverge(`a ${format} target is drawn unblended: WebGPU blends one only with a`
                    + ' device feature');
            }
            return {
                format,
                // A target the shader does not write keeps what it holds.
                writeMask: program.targets.includes(index)
                    ? target.RenderTargetWriteMask & state.targetWriteMasks[index]
                    : 0,
                ...(blended && blendable(format, float32Blending) ? { blend: blended } : {}),
            };
        };
        const colourTargets = formats.map(colourTarget);

        const [vertexModule, fragmentModule] = await Promise.all([
            backend.createShaderModule({ code: program.vertex, label: `d3d10:vs#${idOf(vs)}` }),
            backend.createShaderModule({ code: program.fragment, label: `d3d10:ps#${idOf(ps)}` }),
        ]);
        // Direct3D binds 128 resources to a stage; a GPU binds as many
        // textures as its limit, 16 at least. A stage reading more cannot be
        // drawn there, and is said so before the device refuses the layout
        // and with it the frame.
        const most = backend.limit?.('maxSampledTexturesPerShaderStage') ?? null;
        program.groups.forEach((entries, index)=>{
            const textures = entries.filter(entry=>entry.texture).length;
            if (most !== null && textures > most)
            {
                throw new Error(`its ${['vertex', 'pixel'][index] ?? 'domain'} shader reads`
                    + ` ${textures} textures, past the ${most} this GPU binds to one stage`);
            }
        });
        // As `entriesOf` binds them: the constants of both stages at offsets.
        const groupLayouts = [...program.groups.map((/** @type {any[]} */ entries)=>
            constantsAtOffsets(entries, offsetsAStage)),
        ...(state.hullShader ? [/** @type {any[]} */(DOMAIN_ENTRIES)]
            : state.geometry ? [/** @type {any[]} */(GEOMETRY_DRAW_ENTRIES)] : [])]
            .map((entries, index)=>layoutFor(entries, `d3d10:${['vs', 'ps', 'ds'][index]}`));
        const pipelineLayout = backend.createPipelineLayout({
            label: 'd3d10', bindGroupLayouts: groupLayouts,
        });

        /** @param {string} which */
        const face = which=>({
            compare: COMPARE[depthStencil[which].StencilFunc],
            failOp: STENCIL_OP[depthStencil[which].StencilFailOp],
            depthFailOp: STENCIL_OP[depthStencil[which].StencilDepthFailOp],
            passOp: STENCIL_OP[depthStencil[which].StencilPassOp],
        });
        const depthEnabled = depthStencil.DepthEnable;
        // Built off the device's queue: a pipeline made synchronously is
        // compiled in turn with every other, and a frame of a few new ones
        // waited on all of them; made asynchronously they compile side by
        // side, and one the device refuses is this draw's loss alone.
        const gpu = await backend.createRenderPipelineAsync({
            label: `d3d10:${keys.textOf(state)}`,
            layout: pipelineLayout,
            vertex: { module: vertexModule, entryPoint: 'vertexMain', buffers: layout.buffers },
            fragment: {
                module: fragmentModule,
                entryPoint: 'fragmentMain',
                targets: colourTargets,
            },
            primitive: {
                topology: state.topology,
                cullMode: CULL[rasterizer.CullMode],
                frontFace: rasterizer.FrontCounterClockwise ? 'ccw' : 'cw',
                ...(unclipped ? { unclippedDepth: true } : {}),
                ...(state.topology.endsWith('strip') && state.indexFormat
                    ? { stripIndexFormat: state.indexFormat }
                    : {}),
            },
            ...(state.depthFormat
                ? {
                    depthStencil: {
                        format: state.depthFormat,
                        // A pass over a read-only aspect takes no pipeline
                        // that writes it; Direct3D writes nothing there either.
                        depthWriteEnabled: depthEnabled
                            && depthStencil.DepthWriteMask === D3D10_DEPTH_WRITE_MASK.ALL
                            && (state.depthReadOnly & D3D11_DSV_FLAG.READ_ONLY_DEPTH) === 0,
                        depthCompare: depthEnabled ? COMPARE[depthStencil.DepthFunc] : 'always',
                        // A format with no stencil makes the stencil test a
                        // no-op in Direct3D; WebGPU refuses the pipeline instead.
                        ...(depthStencil.StencilEnable && state.depthFormat.includes('stencil')
                            ? {
                                stencilFront: face('FrontFace'),
                                stencilBack: face('BackFace'),
                                stencilReadMask: depthStencil.StencilReadMask,
                                stencilWriteMask: (state.depthReadOnly
                                    & D3D11_DSV_FLAG.READ_ONLY_STENCIL) !== 0
                                    ? 0 : depthStencil.StencilWriteMask,
                            }
                            : {}),
                        depthBias: emulatedBias ? 0 : rasterizer.DepthBias,
                        depthBiasSlopeScale: emulatedBias ? 0 : rasterizer.SlopeScaledDepthBias,
                        depthBiasClamp: emulatedBias ? 0 : rasterizer.DepthBiasClamp,
                    },
                }
                : {}),
            multisample: {
                count: state.sampleCount,
                mask: state.sampleMask >>> 0,
                // One sample covers by alpha in the fragment stage
                // (`linkProgram`'s `alphaCoverage`).
                alphaToCoverageEnabled: !!blend.alphaToCoverage && state.sampleCount > 1,
            },
        });
        return {
            gpu, groupLayouts, slots: layout.slots,
            steps: layout.buffers.map((/** @type {any} */ buffer)=>buffer.stepMode),
            strides: layout.buffers.map((/** @type {any} */ buffer)=>buffer.arrayStride ?? 0),
        };
    };

    /**
     * @param {import('./pipeline-key.js').DrawState} state
     * @param {import('./pipeline-key.js').PipelineKey} key  the state's
     */
    const pipelineFor = (state, key)=>{
        let promise = pipelines.get(key.text);
        if (!promise)
        {
            // Built over turns, in which the next draws fill the state again.
            promise = buildPipeline(keptState(state));
            pipelines.set(key.text, promise);
            // The last pipelines made, by key: a count that grows every frame
            // is a key that changes every frame, and these say which part.
            recentKeys.push(key.text);
            if (recentKeys.length > 16)
            {
                recentKeys.shift();
            }
        }
        return promise;
    };
    /** @type {string[]} */
    const recentKeys = [];

    // --- recording ---

    /** @type {WeakMap<object, any>} render target or depth stencil view -> target */
    const targets = new WeakMap();

    /**
     * What a pass draws into through a render target or depth stencil view:
     * the one level and slice the view names, as a surface of its own. Two
     * views of one subresource share its key, which is what a clear through
     * one and a draw through the other agree on.
     *
     * @param {any} view a render target or depth stencil view
     * @returns {any | null}
     */
    const targetOf = view=>{
        if (!view)
        {
            return null;
        }
        let target = targets.get(view);
        if (!target)
        {
            /** @type {{ desc?: any }} */
            const described = {};
            view.GetDesc(described);
            target = layerTarget(view.resource, described.desc, view.range.mip,
                view.range.first);
            if (target)
            {
                targets.set(view, target);
            }
        }
        if (target?.twin)
        {
            twinUses.add(target.backing, target.twin, { mip: target.mipLevel, levels: 1,
                first: target.layer, count: 1 }, true);
        }
        return target;
    };

    /** A view's targets past its first layer, by layer. @type {WeakMap<object, Map<number, any>>} */
    const layerTargets = new WeakMap();
    /**
     * A render target or depth stencil view's layer `layer` of those it
     * names, as a surface a pass draws into; null past them.
     *
     * @param {any} view @param {number} layer
     */
    const targetAtLayer = (view, layer)=>{
        if (!view || layer === 0)
        {
            return targetOf(view);
        }
        if (!view.range || layer >= view.range.count)
        {
            return null;
        }
        let byLayer = layerTargets.get(view);
        if (!byLayer)
        {
            byLayer = new Map();
            layerTargets.set(view, byLayer);
        }
        let target = byLayer.get(layer);
        if (target === undefined)
        {
            /** @type {{ desc?: any }} */
            const described = {};
            view.GetDesc(described);
            target = layerTarget(view.resource, described.desc, view.range.mip,
                view.range.first + layer);
            byLayer.set(layer, target);
        }
        if (target?.twin)
        {
            twinUses.add(target.backing, target.twin, { mip: target.mipLevel, levels: 1,
                first: target.layer, count: 1 }, true);
        }
        return target;
    };

    /**
     * How many layers a draw's targets have to send primitives to: the
     * most any bound array view names; a volume's view names W slices.
     *
     * @param {PipelineSnapshot} pipeline
     */
    const layersOf = pipeline=>Math.max(1, ...[...pipeline.renderTargets,
        pipeline.depthStencilView].map(view=>view?.range?.count ?? 1));

    /**
     * One level and slice of a texture as a surface a pass draws into, by
     * the format a view names: a render target's or depth stencil view's,
     * or a slice an unordered-access clear draws its value into.
     *
     * @param {any} resource @param {any} desc  the view's description
     * @param {number} mip @param {number} layer
     * @returns {any | null}
     */
    const layerTarget = (resource, desc, mip, layer)=>{
        const held = { resource };
        const backing = backingOf(held.resource);
        if (!backing.texture)
        {
            return null;
        }
        if (!backing.drawable)
        {
            lose(`a draw into a ${backing.layout.format} target: this GPU draws into none`
                + ' (texture-formats-tier1 or rg11b10ufloat-renderable missing)');
            return null;
        }
        // A slice of a volume is drawn into through a view of the volume
        // whole, the attachment naming the slice (WebGPU's depthSlice).
        const volume = held.resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D;
        const chosen = viewFormatOf(backing.layout.storage, desc.Format, formatOptions);
        const twin = chosen.reinterpreted ? twinOf(backing, desc.Format) : null;
        if (twin && !twin.drawable)
        {
            lose(`a draw into a ${twin.format} view: this GPU draws into none`);
            return null;
        }
        const format = twin ? twin.format : chosen.format ?? backing.layout.format;
        const texture = twin ? twin.texture : backing.texture;
        const width = levelExtent(held.resource.desc.Width, mip);
        const height = held.resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE1D
            ? 1
            : levelExtent(held.resource.desc.Height, mip);
        return {
            key: `${twin ? twin.id : backing.id}:${mip}:${layer}`,
            layer,
            mipLevel: mip,
            backing,
            twin,
            texture,
            format,
            sampleCount: backing.sampleCount,
            // What a draw writes, when the format keeps less than the texture
            // does: B8G8R8X8's unused byte stays the alpha of one it reads as.
            writeMask: desc.Format === DXGI_FORMAT.A8_UNORM ? 0x8
                : X8_FORMATS.has(desc.Format) ? 0x7 : 0xf,
            // A depth view's D3D11_DSV_FLAG bits: the aspects it leaves unwritten.
            readOnly: (desc.Flags ?? 0)
                & (D3D11_DSV_FLAG.READ_ONLY_DEPTH | D3D11_DSV_FLAG.READ_ONLY_STENCIL),
            surface: {
                texture,
                view: texture.createView({
                    label: `d3d10:target:${format}`,
                    format,
                    dimension: volume ? '3d' : '2d',
                    baseMipLevel: mip,
                    mipLevelCount: 1,
                    ...(volume ? {} : { baseArrayLayer: layer, arrayLayerCount: 1 }),
                }),
                ...(volume ? { depthSlice: layer } : {}),
                width,
                height,
                format,
                mipLevel: mip,
                label: `d3d10:${format}`,
            },
        };
    };

    /**
     * Early depth tests for a draw whose pixel shader asks for them and writes
     * through views (`[earlydepthstencil]`): WebGPU has none to ask for and
     * runs the shader before tests it may make after, so the shader tests
     * itself against the depth buffer, attached read-only and bound to it
     * (`earlyDepth` in `linkProgram`). Exact while the draw writes no depth,
     * which is how a pass that collects fragments draws; one that writes
     * depth tests after the shader. Null where the shader tests nothing.
     *
     * @param {any} state @param {any} depth @param {PipelineSnapshot} pipeline
     * @returns {{ target: any, view: any, key: string } | null}
     */
    const earlyDepthOf = (state, depth, pipeline)=>{
        const ps = state.pixelShader ? translationOf(state.pixelShader, state.psVariant) : null;
        if (!ps?.earlyDepth || ps.uavs.length === 0)
        {
            return null;
        }
        const tests = pipeline.depthStencilState ? stateDesc(pipeline.depthStencilState)
            : DEFAULT_DEPTH_STENCIL;
        const compare = COMPARE_OPERATOR[tests.DepthFunc];
        if (!tests.DepthEnable || !compare)
        {
            return null;
        }
        const sampled = depth.texture && (depth.texture.usage === undefined
            || (depth.texture.usage & TextureUsage.TEXTURE_BINDING) !== 0);
        if (tests.DepthWriteMask !== 0 && (depth.readOnly & D3D11_DSV_FLAG.READ_ONLY_DEPTH) === 0
            || !sampled)
        {
            diverge('a pixel shader that asks for early depth tests is tested after it runs:'
                + ' what it writes through views is written by fragments the test rejects');
            return null;
        }
        depth.early ??= {
            target: { ...depth, readOnly: depth.readOnly | D3D11_DSV_FLAG.READ_ONLY_DEPTH },
            view: depth.texture.createView({ label: 'd3d10:early-depth', aspect: 'depth-only',
                dimension: '2d', baseMipLevel: depth.mipLevel, mipLevelCount: 1,
                baseArrayLayer: depth.layer, arrayLayerCount: 1 }),
        };
        return { ...depth.early, key: `${compare}:${depth.sampleCount > 1 ? 'ms' : '1'}` };
    };

    /** The target nothing reads, as large as a draw has needed. @type {any} */
    let blind = null;
    /**
     * A target for a draw that has none: Direct3D rasterizes a pass with no
     * render target and no depth buffer for what its pixel shader writes
     * through views, over the viewport; WebGPU draws into at least one
     * attachment, so it draws into this one, written by no channel.
     *
     * @param {number} least @param {number} lowest  its sides, at least
     */
    const blindTarget = (least, lowest)=>{
        if (!blind || blind.surface.width < least || blind.surface.height < lowest)
        {
            const width = Math.max(least, blind?.surface.width ?? 0);
            const height = Math.max(lowest, blind?.surface.height ?? 0);
            if (blind)
            {
                leave({ texture: blind.texture });
            }
            const key = `${width}x${height}`;
            const texture = backend.createTexture({ label: `d3d10:blind:${key}`,
                size: { width, height, depthOrArrayLayers: 1 }, format: 'r8unorm',
                usage: TextureUsage.RENDER_ATTACHMENT });
            blind = {
                key: `blind:${key}`, layer: 0, texture, format: 'r8unorm', sampleCount: 1,
                writeMask: 0, readOnly: 0,
                surface: { texture, view: texture.createView({ label: 'd3d10:blind' }),
                    width, height, format: 'r8unorm', mipLevel: 0, label: 'd3d10:blind' },
            };
        }
        return blind;
    };

    /** Where each stream a vertex stage reads itself starts, by draw. @type {any} */
    let pullParams = null;
    /**
     * The words of the last draw's stream parameters an indirect draw's
     * arguments go into, and the byte of the arguments each takes.
     * @type {{ buffer: any, offset: number, from: number }[]}
     */
    let pulledFirst = [];
    /** @type {{ args: any, zero: any } | null} */
    let indirectScratch = null;
    /**
     * An indirect draw's arguments as WebGPU draws them: copied, the first
     * instance zero - Direct3D's instance ID counts from zero, and a device
     * draws from another first instance only with indirect-first-instance -
     * and the first instance copied into the streams the vertex stage reads
     * itself, which count from it.
     *
     * @param {{ gpu: any, offset: number }} indirect  the program's arguments
     * @param {boolean} indexed
     * @returns {{ gpu: any, offset: number }}  the arguments drawn with
     */
    const indirectOf = (indirect, indexed)=>{
        indirectScratch ??= {
            args: backend.createDynamicBuffer({ label: 'd3d10:indirect-args', size: 20,
                usage: BufferUsage.INDIRECT | BufferUsage.COPY_DST, gpuOnly: true }),
            zero: backend.createDynamicBuffer({ label: 'd3d10:zero-word', size: 4,
                usage: BufferUsage.COPY_SRC | BufferUsage.COPY_DST, gpuOnly: true }),
        };
        const words = indexed ? 5 : 4;
        const first = (words - 1) * 4;
        const args = indirectScratch.args.gpu;
        record({ kind: 'copyBuffer', source: indirect.gpu, sourceOffset: indirect.offset,
            destination: args, destinationOffset: 0, size: words * 4 });
        record({ kind: 'copyBuffer', source: indirectScratch.zero.gpu, sourceOffset: 0,
            destination: args, destinationOffset: first, size: 4 });
        for (const word of pulledFirst)
        {
            record({ kind: 'copyBuffer', source: indirect.gpu,
                sourceOffset: indirect.offset + word.from, destination: word.buffer,
                destinationOffset: word.offset, size: 4 });
        }
        return { gpu: args, offset: 0 };
    };
    /**
     * The bindings of the streams a draw's vertex stage reads itself: each
     * vertex buffer whole, and where its elements start (a per-instance
     * stream's from the first instance, which the instance index does not
     * count), its stride and its length.
     *
     * @param {{ pull: import('./wgsl.js').VertexPull, slots: number[] }} pulling
     * @param {PipelineSnapshot} pipeline @param {any} draw
     * @returns {{ binding: number, resource: any }[]}
     */
    const pulledBindings = (pulling, pipeline, draw)=>{
        const streams = pulling.slots.length;
        const bytes = 16 * Math.max(1, streams + (pulling.pull.vertexBase ? 1 : 0));
        pullParams ??= backend.createDynamicBuffer({ label: 'd3d10:vertex-pull',
            size: 16 * 32, usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST, keep: false });
        const lock = pullParams.lock(0, bytes, LockFlags.DISCARD);
        const words = new Uint32Array(bytes / 4);
        /** @type {{ binding: number, resource: any }[]} */
        const entries = [];
        pulling.slots.forEach((slot, k)=>{
            const resource = pipeline.vertexBuffers[slot];
            const backing = resource ? backingOf(resource) : null;
            const binding = BINDING.VERTEX_PULL + k;
            if (!backing?.gpu)
            {
                entries.push({ binding, resource: { buffer: placeholdersOf().storage.gpu,
                    offset: 0, size: 16 } });
                return;
            }
            backing.gpu.markRead();
            // An indirect draw's first instance is copied in from its
            // arguments (`indirectOf`).
            words.set([pipeline.vertexOffsets[slot], pipeline.vertexStrides[slot] ?? 0,
                resource.desc.ByteWidth, draw.indirect ? 0 : draw.startInstance ?? 0], k * 4);
            entries.push({ binding, resource: { buffer: backing.gpu.gpu } });
        });
        const indexed = draw.indexCount !== undefined;
        if (pulling.pull.vertexBase && !draw.indirect)
        {
            words[streams * 4] = (indexed ? draw.baseVertex ?? 0 : draw.startVertex ?? 0) >>> 0;
        }
        lock.data.set(new Uint8Array(words.buffer));
        pullParams.unlock(lock);
        pullParams.markRead();
        // What an indirect draw's arguments put there: each per-instance
        // stream's first instance, and the first or base vertex.
        const first = indexed ? 16 : 12;
        pulledFirst = [...pulling.pull.streams.flatMap((stream, k)=>(stream.stepMode
            === 'instance' ? [{ buffer: pullParams.gpu, offset: k * 16 + 12, from: first }] : [])),
        ...(pulling.pull.vertexBase ? [{ buffer: pullParams.gpu, offset: streams * 16,
            from: indexed ? 12 : 8 }] : [])];
        entries.push({ binding: BINDING.VERTEX_PULL_PARAMS,
            resource: { buffer: pullParams.gpu, offset: 0, size: bytes } });
        return entries;
    };

    /** @type {ReturnType<typeof createGeometry> | null} */
    let geometryPasses = null;
    /** What draws through a geometry shader and stream output are recorded with. */
    const geometryOf = ()=>{
        geometryPasses ??= createGeometry({
            shaders, backend, BufferUsage, records: drawRecords, lose, diverge, computeFor,
            computed, idOf, translationOf,
            bindingsFor: (stage, entries, uavs, run)=>bindingsFor(stage, entries, uavs, run),
            vertexLayouts: (inputLayout, program, strides)=>
                vertexLayouts(inputLayout, program, strides),
            backingOf: resource=>backingOf(resource),
            placeholder: ()=>placeholdersOf().storage,
        });
        return geometryPasses;
    };

    /** @type {ReturnType<typeof createTessellation> | null} */
    let tessellation = null;
    /** What draws through the tessellator are recorded with, made at the first. */
    const tessellationOf = ()=>{
        tessellation ??= createTessellation({
            shaders, backend, BufferUsage, records: drawRecords, lose, computeFor, computed, idOf,
            translationOf,
            bindingsFor: (stage, entries, uavs, run)=>bindingsFor(stage, entries, uavs, run),
            vertexLayouts: (inputLayout, program, strides)=>
                vertexLayouts(inputLayout, program, strides),
            backingOf: resource=>backingOf(resource),
            placeholder: ()=>placeholdersOf().storage,
        });
        return tessellation;
    };

    /**
     * What a shader reads as an empty texture says of the view bound: a
     * buffer's, where the shader declares a texture, or a texture's in a
     * format or shape the device did not make.
     *
     * @param {any} view
     */
    const unbackedView = view=>{
        const { resource } = view;
        /** @type {{ desc?: any }} */
        const described = {};
        view.GetDesc(described);
        const format = described.desc?.Format ?? 'unknown';
        return resource?.dimension === D3D10_RESOURCE_DIMENSION.BUFFER
            ? `a buffer's view (format ${format}) bound where the shader reads a texture is read`
                + ' as an empty texture'
            : `a texture this device did not make (view format ${format},`
                + ` ${view.dimensionName ?? 'unknown shape'}) is read as an empty texture`;
    };

    /**
     * How many constant buffers of a stage are bound at an offset: a pipeline's two share what
     * the GPU allows it.
     */
    const offsetsAStage = Math.floor(
        (backend?.limit?.('maxDynamicUniformBuffersPerPipelineLayout') ?? 8) / 2);
    /** Those laid in the frame being recorded, held until it is replayed. @type {any} */
    let laidUniforms = null;
    /** Which recording they are of: the object is another's once it is given back. */
    let laidIn = 0;
    /**
     * A constant buffer's bytes among the frame's uniforms, laid again where they changed since:
     * bound as themselves, a buffer a DISCARD moves was a new group at every draw. Zeros past the
     * buffer's end, as Direct3D reads there.
     *
     * @param {any} backing @param {number} declared  the bytes the shader's declaration reads
     * @param {number} [from] @param {number} [seen]  the window it is bound through, in bytes
     */
    const laidConstants = (backing, declared, from = 0, seen = backing.size)=>{
        laidUniforms ??= backend.recordUniforms();
        const { gpu } = backing;
        const laid = backing.laid ??= { slot: null, laidIn: -1, changes: 0, size: 0, from: 0,
            seen: 0 };
        if (laid.laidIn === laidIn && laid.changes === gpu.changes && laid.size >= declared
            && laid.from === from && laid.seen === seen)
        {
            return laid.slot;
        }
        laid.slot = laidUniforms.reserve(declared >>> 2, laid.slot);
        gpu.copyInto(Math.max(0, Math.min(backing.size - from, seen, declared)),
            laid.slot.page.bytes, laid.slot.at, from);
        laid.laidIn = laidIn;
        laid.changes = gpu.changes;
        laid.size = declared;
        laid.from = from;
        laid.seen = seen;
        return laid.slot;
    };

    /**
     * A stage's constant buffer: laid among the frame's uniforms, or itself where its layout
     * takes no offset, a shader reads a window that lies whole in it, or the GPU wrote it.
     *
     * @param {any} stage @param {import('./wgsl.js').BindGroupLayoutEntry} entry
     * @param {any} fallback @param {BindingRun} run
     */
    const bindConstants = (stage, entry, fallback, run)=>{
        const { hasDynamicOffset, minBindingSize: declared = 16 } =
            /** @type {NonNullable<typeof entry.buffer>} */ (entry.buffer);
        const buffer = stage.constantBuffers[entry.binding] ?? null;
        const backing = buffer ? backingOf(buffer) : null;
        if (!backing?.gpu)
        {
            run.putConstants(entry, fallback.buffer.gpu, 0);
            return;
        }
        const from = stage.constantWindows.first[entry.binding] * 16;
        const seen = stage.constantWindows.count[entry.binding] * 16;
        const windowed = from > 0 || seen < MAX_CONSTANTS * 16;
        const whole = declared <= seen && from + declared <= backing.gpu.size;
        if (!gpuWritten(buffer) && (windowed ? !whole : hasDynamicOffset))
        {
            const slot = laidConstants(backing, declared, from, seen);
            run.putConstants(entry, slot.buffer, slot.dynamicOffset);
            return;
        }
        if (backing.gpu.size < from + declared)
        {
            roomFor(buffer, backing, from + declared);
        }
        if (declared > seen)
        {
            diverge('a window of a constant buffer the GPU wrote, smaller than the shader'
                + ' declares, is read past its end');
        }
        // A write before the frame is submitted renames what this draw reads (UpdateSubresource
        // between draws), as a vertex buffer's does.
        backing.gpu.markRead(from, from + declared);
        run.putConstants(entry, backing.gpu.gpu, from);
    };

    /**
     * The bind group entries of one stage, from what the device has bound.
     *
     * @param {any} stage  The device's per-stage bindings.
     * @param {import('./wgsl.js').BindGroupLayoutEntry[]} entries
     * @param {readonly any[]} [uavs]  What the stage writes through, by slot.
     * @param {BindingRun} [run]  the draw's own, cleared: what holds them, else one for this call
     * @returns {any[]}
     */
    const bindingsFor = (stage, entries, uavs = NO_VIEWS, run = new BindingRun())=>{
        const fallback = placeholdersOf();
        run.begin(entries.length);
        for (let index = 0; index < entries.length; index++)
        {
            const entry = entries[index];
            if (entry.binding >= BINDING.UAV)
            {
                run.put(entry.binding, uavBinding(uavs, entry, fallback).resource);
                continue;
            }
            if (entry.buffer && entry.binding >= BINDING.TEXTURE)
            {
                run.put(entry.binding, bufferViewBinding(stage, entry, fallback).resource);
                continue;
            }
            if (entry.buffer)
            {
                bindConstants(stage, entry, fallback, run);
                continue;
            }
            if (entry.texture)
            {
                const view = stage.shaderResources[entry.binding - BINDING.TEXTURE];
                const own = view ? viewOf(view) : null;
                if (view && !own)
                {
                    diverge(unbackedView(view));
                }
                const gpu = own?.sampleType === 'depth' && entry.texture.sampleType !== 'depth'
                    ? depthFloatOf(own, view) ?? own : own;
                if (gpu && !(ACCEPTS[entry.texture.sampleType] ?? []).includes(gpu.sampleType))
                {
                    diverge(`a ${gpu.sampleType} texture bound where the shader reads a`
                        + ` ${entry.texture.sampleType} one is read as an empty texture`);
                    run.put(entry.binding, fallback.view(entry.texture));
                    continue;
                }
                // WebGPU refuses the whole bind group over a view of another
                // shape, where Direct3D leaves only that read undefined.
                if (gpu && gpu.multisampled !== (entry.texture.multisampled === true))
                {
                    diverge(`a ${gpu.multisampled ? 'multisampled' : 'one-sample'} texture bound`
                        + ' where the shader reads the other kind is read as an empty texture');
                    run.put(entry.binding, fallback.view(entry.texture));
                    continue;
                }
                if (gpu && gpu.dimension !== entry.texture.viewDimension)
                {
                    diverge(`a ${gpu.dimension} view bound where the shader reads a`
                        + ` ${entry.texture.viewDimension} one is read as an empty texture`);
                    run.put(entry.binding, fallback.view(entry.texture));
                    continue;
                }
                if (gpu)
                {
                    reads.add(gpu.backing.id);
                }
                run.put(entry.binding, gpu ? gpu.view : fallback.view(entry.texture));
                continue;
            }
            const sampler = stage.samplers[entry.binding - BINDING.SAMPLER];
            const comparison = entry.sampler?.type === 'comparison';
            if (sampler && comparison !== isComparisonSampler(sampler))
            {
                diverge('a sampler bound where the shader declares the other kind, comparison'
                    + ' or not, is replaced by a point sampler of the declared kind');
            }
            const nearest = entry.sampler?.type === 'non-filtering';
            run.put(entry.binding, sampler && comparison === isComparisonSampler(sampler)
                ? samplerOf(sampler, nearest)
                : comparison ? fallback.comparison : fallback.sampler);
        }
        return run.list;
    };

    /**
     * A constant buffer bound where a shader declares more constants than it
     * holds: Direct3D reads zeros past its end, and WebGPU binds no fewer
     * bytes than the declaration reads, refusing the whole frame otherwise.
     * Its GPU copy grows to the declaration's size, the bytes past the
     * buffer's zeros, once; later draws bind it as it is.
     *
     * @param {any} buffer @param {any} backing @param {number} declared
     */
    const roomFor = (buffer, backing, declared)=>{
        const was = backing.gpu;
        const { bytes } = backing;
        backing.moveTo(backing.maker.createDynamicBuffer({
            label: `d3d10:buffer#${buffer.desc.ByteWidth}+`,
            size: declared,
            usage: bufferUsageOf(buffer.desc),
        }));
        const lock = backing.gpu.lock(0, backing.size, LockFlags.NONE);
        putBytes(lock.data, 0, bytes);
        backing.gpu.unlock(lock);
        if (gpuWritten(buffer))
        {
            // The bytes here are older than those the GPU put in the copy outgrown.
            record({ kind: 'copyBuffer', ids: [backing.id], source: was.gpu, sourceOffset: 0,
                destination: backing.gpu.gpu, destinationOffset: 0, size: backing.size });
        }
        leave({ buffer: was, maker: backing.maker });
    };

    /** Whether the program can map a resource. @param {any} resource */
    const mappable = ({ desc })=>desc.CPUAccessFlags !== 0;

    /**
     * Whether a buffer's bytes are held here too: what the program maps, a constant buffer, which
     * is written whole and may be bound past its end, and the arguments of an indirect draw, which
     * are read here.
     *
     * @param {any} resource
     */
    const keptBuffer = resource=>mappable(resource)
        || (resource.desc.BindFlags & D3D10_BIND.CONSTANT_BUFFER) !== 0
        || holdsArguments(resource);
    /** Whether a buffer was made to hold an indirect call's arguments. @param {any} resource */
    const holdsArguments = ({ desc })=>
        ((desc.MiscFlags11 ?? 0) & D3D11_RESOURCE_MISC.DRAWINDIRECT_ARGS) !== 0;

    /**
     * Whether a copy is the played device's alone, on the recorded one: a staging resource that is
     * copied into out of one the GPU may have written. What it holds from then on is the played
     * device's to say (`playedHolds`, which both sides mark, and a map of it asks there).
     *
     * @param {any} destination @param {any} source
     */
    const playedCopy = (destination, source)=>{
        if (!services.side)
        {
            return false;
        }
        const recorded = services.side === 'recorded';
        const to = backingOf(destination);
        const from = backingOf(source);
        // What the recorded one keeps no bytes of is written, and read, by the played one.
        if (destination.desc.Usage !== D3D10_USAGE.STAGING)
        {
            return recorded && (to.unkept || from.unkept || from.inGuest);
        }
        if (!to.guest && mappable(source) && !source.playedHolds && !destination.playedHolds)
        {
            return false;
        }
        destination.playedHolds = true;
        to.hostNewer &&= !recorded;
        return recorded;
    };

    /** How many bytes of a buffer an update of `box` writes: none of an empty one.
     * @param {any} backing @param {Box | null} box */
    const bytesUpdated = ({ size }, box)=>(!box ? size
        : box.top === 0 && box.front === 0 && box.bottom > 0 && box.back > 0
            ? Math.max(0, Math.min(box.right, size) - box.left) : 0);

    /**
     * The program's bytes into a resource whose bytes are held here too, and up from there.
     *
     * @param {any} resource @param {number} subresource @param {Box | null} box
     * @param {import('../internal/guest-span.js').ByteSource} lies @param {number} from
     * @param {number} rowPitch @param {number} depthPitch
     */
    const updateHeld = (resource, subresource, box, lies, from, rowPitch, depthPitch)=>{
        if (resource.dimension === D3D10_RESOURCE_DIMENSION.BUFFER)
        {
            const backing = backingOf(resource);
            const left = box ? box.left : 0;
            const length = bytesUpdated(backing, box);
            putRows(backing.bytes, left, length, lies, from, rowPitch, length, 1);
            if (length > 0)
            {
                upload(resource, 0, LockFlags.NONE, box);
            }
            return;
        }
        const held = subresourceBytes(resource, subresource);
        const geometry = held.level;
        const region = blocksOf(backingOf(resource).layout, geometry, box ?? {
            left: 0, top: 0, front: 0,
            right: geometry.width, bottom: geometry.height, back: geometry.depth,
        });
        // A pitch is the program's to the byte: zero reads every row,
        // or slice, from the same bytes, as Direct3D does
        // (test_copy_subresource_region's UpdateSubresource1).
        const pitch = rowPitch;
        const slicePitch = depthPitch;
        for (let z = 0; z < region.depth; z++)
        {
            const to = (region.front + z) * held.depthPitch
                + region.top * held.rowPitch + region.left;
            putRows(held.bytes, to, held.rowPitch, lies, from + z * slicePitch, pitch,
                region.rowBytes, region.rows);
        }
        upload(resource, subresource, LockFlags.NONE, box);
    };

    /**
     * `length` of the program's bytes in room of their own, for a write behind the frame.
     *
     * @param {import('../internal/guest-span.js').ByteSource} lies @param {number} from
     * @param {number} length
     */
    const setAside = (lies, from, length)=>{
        const room = holds('d3d10/passing', length, true);
        putBytes(room.bytes, 0, lies, from, length);
        return room;
    };
    /**
     * `updateHeld` of a buffer once every copy made before is in its bytes: one still on its way
     * would land over these. Of the words they share with bytes the GPU wrote, only their own.
     *
     * @param {any} resource @param {Box | null} box
     * @param {import('../internal/guest-span.js').ByteSource} lies @param {number} from
     */
    const updateBuffer = (resource, box, lies, from)=>asLoss('UpdateSubresource', ()=>{
        const length = bytesUpdated(backingOf(resource), box);
        const room = setAside(lies, from, length);
        mergeBehind(resource, resource, box ? box.left : 0, length, ()=>room.bytes,
            room);
    });
    /**
     * `updateHeld` of a texture once every copy made before is in its bytes.
     *
     * @param {any} resource @param {number} subresource @param {Box | null} box
     * @param {import('../internal/guest-span.js').ByteSource} lies @param {number} from
     * @param {number} rowPitch @param {number} depthPitch
     */
    const updateTexture = (resource, subresource, box, lies, from, rowPitch, depthPitch)=>
        asLoss('UpdateSubresource', ()=>{
            const room = setAside(lies, from, lies.byteLength - from);
            behindFrame(resource, resource, ()=>updateHeld(resource, subresource, box,
                room.bytes, 0, rowPitch, depthPitch), room);
        });

    /**
     * One level and layer (or depth slice) of a texture as a read back takes it.
     *
     * @param {any} backing @param {number} mipLevel @param {number} layer
     */
    const levelSurface = (backing, mipLevel, layer)=>{
        const { width, height } = backing.layout.levels[mipLevel];
        const { format } = backing.layout.storage;
        return { texture: backing.texture, mipLevel, layer, width, height,
            ...(blocksKept(backing.layout) ? { format }
                : { bytesPerTexel: TEXEL_BYTES[format] }) };
    };

    /**
     * A copy the processor makes: a subresource's bytes into another, by the box.
     *
     * @param {any} destination @param {number} destinationSubresource
     * @param {{ x: number, y: number, z: number }} at
     * @param {{ layout: ResourceLayout, level: LevelGeometry, bytes: Uint8Array, rowPitch: number,
     *     depthPitch: number }} from
     * @param {Box | null} box
     */
    const copyRows = (destination, destinationSubresource, at, from, box)=>{
        const to = backingOf(destination);
        const { level } = subresourceOf(destination, destinationSubresource);
        const toLevel = to.layout.levels[level];
        const region = blocksOf(from.layout, from.level, box ?? {
            left: 0, top: 0, front: 0,
            right: from.level.width, bottom: from.level.height, back: from.level.depth,
        });
        // Blocks of a compressed format and texels of an uncompressed one
        // as big move one for one: each side is counted in its own.
        const place = blocksOf(to.layout, toLevel, {
            left: at.x, top: at.y, front: at.z,
            right: toLevel.width, bottom: toLevel.height, back: toLevel.depth,
        });
        const rowBytes = Math.min(region.rowBytes, place.rowBytes);
        const rows = Math.min(region.rows, place.rows);
        const depth = Math.min(region.depth, place.depth);
        const edge = to.layout.blockEdge;
        const into = {
            left: at.x, top: at.y, front: at.z,
            right: (place.left / to.layout.texelBytes + rowBytes / from.layout.texelBytes) * edge,
            bottom: (place.top + rows) * edge,
            back: at.z + depth,
        };
        const first = region.front * from.depthPitch + region.top * from.rowPitch + region.left;
        if (to.unkept)
        {
            sendPassing(destination, destinationSubresource, into, from.bytes.subarray(first),
                from.rowPitch, from.depthPitch);
            return;
        }
        const held = subresourceBytes(destination, destinationSubresource);
        for (let z = 0; z < depth; z++)
        {
            putRows(held.bytes, (place.front + z) * held.depthPitch + place.top * held.rowPitch
                + place.left, held.rowPitch, from.bytes, first + z * from.depthPitch,
            from.rowPitch, rowBytes, rows);
        }
        upload(destination, destinationSubresource, LockFlags.NONE, into);
    };

    /**
     * A copy the GPU cannot make out of a texture whose bytes are its alone: read back, and
     * made by the processor at the frame's end.
     *
     * @param {any} destination @param {number} destinationSubresource
     * @param {{ x: number, y: number, z: number }} at
     * @param {any} source @param {number} sourceSubresource @param {Box | null} box
     */
    const carriedCopy = (destination, destinationSubresource, at, source, sourceSubresource,
        box)=>
    {
        const from = backingOf(source);
        const { level, slice } = subresourceOf(source, sourceSubresource);
        const geometry = from.layout.levels[level];
        const is3D = source.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D;
        const front = box ? box.front : 0;
        const back = box ? Math.min(box.back, geometry.depth) : geometry.depth;
        /** @type {({ data: Uint8Array } | null)[]} */
        const images = [];
        touch(from);
        for (let z = front; z < back; z++)
        {
            record({ kind: 'readback', sourceId: from.id,
                surface: levelSurface(from, level, is3D ? z : slice),
                /** @param {{ data: Uint8Array } | null} image */
                deliver(image){
                    images[z - front] ??= image;
                } });
        }
        behindFrame(destination, source, ()=>images.forEach((image, z)=>{
            if (image)
            {
                copyRows(destination, destinationSubresource, { ...at, z: at.z + z },
                    { layout: from.layout, level: { ...geometry, depth: 1 }, bytes: image.data,
                        rowPitch: geometry.rowPitch, depthPitch: geometry.depthPitch },
                    box && { ...box, front: 0, back: 1 });
            }
        }));
    };

    /**
     * A copy made by the GPU, recorded in its turn: see copySubresourceRegion.
     *
     * @param {any} destination
     * @param {number} destinationSubresource
     * @param {{ x: number, y: number, z: number }} at
     * @param {any} source
     * @param {number} sourceSubresource
     * @param {Box | null} box
     * @returns {boolean} whether the GPU makes it
     */
    const gpuCopy = (destination, destinationSubresource, at, source, sourceSubresource, box)=>{
        const from = backingOf(source);
        const to = backingOf(destination);
        touch(from);
        // One depth texture into another of its format: WebGPU copies a depth
        // subresource whole, which is the only copy Direct3D makes of one.
        if (from.texture && from.layout.storage.depth && to.texture
            && to.layout.storage?.format === from.layout.storage.format
            && to.sampleCount === from.sampleCount && !box && !at.x && !at.y && !at.z)
        {
            const src = subresourceOf(source, sourceSubresource);
            const dst = subresourceOf(destination, destinationSubresource);
            const level = from.layout.levels[src.level];
            record({
                kind: 'copyTexture',
                sourceId: from.id,
                destinationId: to.id,
                source: { texture: from.texture, mipLevel: src.level,
                    origin: { x: 0, y: 0, z: src.slice } },
                destination: { texture: to.texture, mipLevel: dst.level,
                    origin: { x: 0, y: 0, z: dst.slice } },
                size: { width: level.width, height: level.height, depthOrArrayLayers: 1 },
            });
            wroteOnGpu(to);
            return true;
        }
        if (from.texture && from.layout.storage.depth && from.sampleCount === 1
            && destination.desc.Usage === D3D10_USAGE.STAGING
            && source.dimension !== D3D10_RESOURCE_DIMENSION.TEXTURE3D)
        {
            return depthReadback(destination, destinationSubresource, at, source,
                sourceSubresource, box);
        }
        // A multisampled texture is copied only whole, into another of its
        // sample count: there is no reading one back.
        if (!from.texture || from.layout.storage.depth
            || (from.sampleCount !== 1 && (box || at.x !== 0 || at.y !== 0
                || to.sampleCount !== from.sampleCount)))
        {
            return false;
        }
        const is3D = source.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D;
        const src = subresourceOf(source, sourceSubresource);
        const dst = subresourceOf(destination, destinationSubresource);
        const fromLevel = from.layout.levels[src.level];
        const toLevel = to.layout.levels[dst.level];
        const region = box ?? {
            left: 0, top: 0, front: 0,
            right: fromLevel.width, bottom: fromLevel.height, back: fromLevel.depth,
        };
        // Blocks and texels as wide move one for one, each side counted in its own; blocks are
        // copied whole, the last of a level past its edge.
        const edge = from.layout.blockEdge;
        const toEdge = to.layout.blockEdge;
        const columns = unitsCopied(edge, toEdge, region.left,
            Math.min(region.right, fromLevel.width), toLevel.width, at.x);
        const rows = unitsCopied(edge, toEdge, region.top,
            Math.min(region.bottom, fromLevel.height), toLevel.height, at.y);
        const whole = blocksKept(from.layout);
        const size = {
            width: whole ? columns * edge
                : Math.min(columns * edge, fromLevel.width - region.left),
            height: whole ? rows * edge
                : Math.min(rows * edge, fromLevel.height - region.top),
            depthOrArrayLayers: Math.min(Math.min(region.back, fromLevel.depth) - region.front,
                toLevel.depth - at.z),
        };
        if (size.width <= 0 || size.height <= 0 || size.depthOrArrayLayers <= 0)
        {
            return true;
        }
        if (to.texture)
        {
            if (!copyCompatible(from.layout.format, to.layout.format)
                || to.layout.storage.depth || to.sampleCount !== from.sampleCount)
            {
                return false;
            }
            record({
                kind: 'copyTexture',
                sourceId: from.id,
                destinationId: to.id,
                source: {
                    texture: from.texture, mipLevel: src.level,
                    origin: { x: region.left, y: region.top, z: is3D ? region.front : src.slice },
                },
                destination: {
                    texture: to.texture, mipLevel: dst.level,
                    origin: { x: at.x, y: at.y,
                        z: destination.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D ? at.z
                            : dst.slice },
                },
                size,
            });
            wroteOnGpu(to);
            return true;
        }
        // A staging resource: the level comes back whole, and the box is
        // placed where the program asked.
        if (destination.desc.Usage !== D3D10_USAGE.STAGING || !readable(from))
        {
            return false;
        }
        const texel = programTexel(from);
        const surfaceOf = (/** @type {number} */ layer)=>levelSurface(from, src.level, layer);
        // A block's rows and columns are what its bytes lie in.
        const inBlocks = { at: { x: at.x / toEdge, y: at.y / toEdge },
            region: { left: region.left / edge, top: region.top / edge },
            size: { width: columns, height: rows } };
        // A volume comes back a depth slice at a time.
        if (is3D)
        {
            for (let z = 0; z < size.depthOrArrayLayers; z++)
            {
                record({
                    kind: 'readback',
                    sourceId: from.id,
                    surface: surfaceOf(region.front + z),
                    deliver: asProgramTexels(from, stagingDelivery(destination,
                        destinationSubresource, inBlocks.at, inBlocks.region, inBlocks.size,
                        texel, at.z + z)),
                });
            }
            return true;
        }
        record({
            kind: 'readback',
            sourceId: from.id,
            surface: surfaceOf(src.slice),
            deliver: asProgramTexels(from, stagingDelivery(destination, destinationSubresource,
                inBlocks.at, inBlocks.region, inBlocks.size, texel)),
        });
        return true;
    };

    /**
     * What a map of a staging resource waits for till the bytes a command brings it are there.
     *
     * @param {any} to @returns {{ promise: Promise<void>, sequence: number, delivered: boolean,
     *     arrive: () => void }}
     */
    const waitingOn = to=>{
        /** @type {(value?: any) => void} */
        let resolve = ()=>{};
        /** @type {Promise<void>} */
        const promise = new Promise(done=>{
            resolve = done;
        });
        const waiting = {
            promise, sequence: recordedCount + 1, delivered: false,
            arrive(){
                // Without room for them no bytes came: the guest's stay.
                if (to.guest && to.looked)
                {
                    to.hostNewer = true;
                }
                if (to.readback === waiting)
                {
                    to.readback = null;
                }
                resolve();
            },
        };
        to.readback = waiting;
        return waiting;
    };

    /**
     * What a read back into a staging resource does when its image arrives:
     * the box placed where the program asked, and a map that waits for it
     * let go.
     *
     * @param {any} destination @param {number} destinationSubresource
     * @param {{ x: number, y: number }} at @param {{ left: number, top: number }} region
     * @param {{ width: number, height: number }} size @param {number} texel
     * @returns {(image: { width: number, height: number, data: Uint8Array } | null) => void}
     */
    const stagingDelivery = (destination, destinationSubresource, at, region, size, texel,
        slice = 0)=>
    {
        const to = backingOf(destination);
        const waiting = waitingOn(to);
        return image=>{
            if (waiting.delivered)
            {
                return;
            }
            waiting.delivered = true;
            if (image && hasBytes(destination, 'a read back'))
            {
                const into = subresourceBytes(destination, destinationSubresource);
                for (let row = 0; row < size.height; row++)
                {
                    const start = ((region.top + row) * image.width + region.left) * texel;
                    into.bytes.set(image.data.subarray(start, start + size.width * texel),
                        slice * into.depthPitch + (at.y + row) * into.rowPitch + at.x * texel);
                }
            }
            else if (!image)
            {
                diverge('a read back that did not arrive leaves the staging resource as it'
                    + ' was');
            }
            waiting.arrive();
        };
    };

    /**
     * One level of one slice of a texture, as a pass draws into it or a shader reads it: one view
     * for the texture's life, so that what is done each frame - levels made, a target resolved -
     * makes no view and no bind group, which only the browser's collector gives back.
     *
     * @param {any} backing @param {number} level @param {number | null} slice  null of a volume
     * @param {string} [format]  the texture's own by default
     * @param {string} [aspect]
     */
    const levelView = (backing, level, slice, format, aspect = 'all')=>{
        const kept = backing.levelViews ??= new Map();
        const key = `${level}:${slice}:${format}:${aspect}`;
        let view = kept.get(key);
        if (!view)
        {
            view = backing.texture.createView({ label: `d3d10:level:${level}`, format, aspect,
                baseMipLevel: level, mipLevelCount: 1, ...slice === null ? { dimension: '3d' }
                    : { dimension: '2d', baseArrayLayer: slice, arrayLayerCount: 1 } });
            kept.set(key, view);
        }
        return view;
    };

    /**
     * A depth texture's level and slice read back into a staging resource:
     * WebGPU copies no depth with stencil, and no 24-bit depth, out of a
     * texture, so a compute pass loads every texel and writes the words
     * Direct3D keeps for its format (`DEPTH_READBACK`), which come back as a
     * read back's image does.
     *
     * @param {any} destination @param {number} destinationSubresource
     * @param {{ x: number, y: number, z: number }} at
     * @param {any} source @param {number} sourceSubresource @param {Box | null} box
     * @returns {boolean}
     */
    const depthReadback = (destination, destinationSubresource, at, source,
        sourceSubresource, box)=>
    {
        const from = backingOf(source);
        const format = from.layout.storage.format;
        const shape = DEPTH_READBACK[format];
        if (!shape)
        {
            return false;
        }
        const src = subresourceOf(source, sourceSubresource);
        const dst = subresourceOf(destination, destinationSubresource);
        const level = from.layout.levels[src.level];
        const toLevel = backingOf(destination).layout.levels[dst.level];
        const region = box ?? { left: 0, top: 0, right: level.width, bottom: level.height };
        const size = {
            width: Math.min(Math.min(region.right, level.width) - region.left,
                toLevel.width - at.x),
            height: Math.min(Math.min(region.bottom, level.height) - region.top,
                toLevel.height - at.y),
        };
        if (size.width <= 0 || size.height <= 0)
        {
            return true;
        }
        const texel = TEXEL_BYTES[format];
        const bytes = Math.ceil((level.width * level.height * texel) / 4) * 4;
        const out = backend.createDynamicBuffer({ label: 'd3d10:depth-readback',
            size: Math.max(16, bytes),
            usage: BufferUsage.STORAGE | BufferUsage.COPY_SRC, keep: false, gpuOnly: true });
        out.markRead();
        /** @param {string} aspect */
        const view = aspect=>levelView(from, src.level, src.slice, undefined, aspect);
        const entries = [{ binding: 0, resource: view('depth-only') },
            ...(shape.stencil ? [{ binding: 1, resource: view('stencil-only') }] : []),
            { binding: 2, resource: { buffer: out.gpu, offset: 0, size: Math.max(16, bytes) } }];
        record({
            kind: 'dispatch',
            what: 'a depth texture\'s read back was skipped',
            ids: [from.id],
            pipeline: computePipelineFor(`depth-readback:${format}`, depthReadbackShader(format),
                [{ binding: 0, visibility: STAGE.COMPUTE,
                    texture: { sampleType: 'depth', viewDimension: '2d' } },
                ...(shape.stencil ? [{ binding: 1, visibility: STAGE.COMPUTE,
                    texture: { sampleType: 'uint', viewDimension: '2d' } }] : []),
                { binding: 2, visibility: STAGE.COMPUTE, buffer: { type: 'storage' } }],
                'd3d10:depth-readback'),
            entries,
            grid: [Math.ceil(bytes / 4 / 64), 1, 1],
        });
        const deliver = stagingDelivery(destination, destinationSubresource, at, region, size,
            texel);
        record({
            kind: 'readbackBuffer',
            ranges: [{ buffer: out.gpu, offset: 0, size: bytes }],
            /** @param {Uint8Array[] | null} results */
            deliver(results){
                deliver(results ? { width: level.width, height: level.height,
                    data: results[0] } : null);
            },
        });
        backend.releaseDynamicBuffer(out);
        return true;
    };

    /**
     * Bytes a program gives a depth texture's level and slice, drawn into it:
     * a pass over the depth alone in which a triangle over the whole level
     * writes each texel's depth from the words Direct3D keeps for the format
     * (`depthWriteShader`), and, for a format with a stencil, eight more draws
     * that each write one bit of the stencil where it is set, the stencil
     * cleared to zero first. WebGPU copies into no depth with a stencil and
     * into no 32-bit float depth.
     *
     * @param {any} resource @param {number} subresource
     */
    const depthUpload = (resource, subresource)=>{
        const backing = backingOf(resource);
        const format = backing.layout.storage.format;
        if (!DEPTH_READBACK[format] || !backing.texture || backing.sampleCount !== 1)
        {
            lose(`bytes a program gives a ${format} texture are kept but not uploaded`);
            return;
        }
        const { level, slice } = subresourceOf(resource, subresource);
        const geometry = backing.layout.levels[level];
        const held = subresourceBytes(resource, subresource);
        const texel = TEXEL_BYTES[format];
        // Word 0 is the level's width; the texels follow, packed by rows.
        const words = new Uint32Array(1 + Math.ceil((geometry.width * geometry.height * texel)
            / 4));
        const packed = new Uint8Array(words.buffer, 4);
        for (let row = 0; row < geometry.height; row++)
        {
            packed.set(held.bytes.subarray(row * held.rowPitch,
                row * held.rowPitch + geometry.width * texel), row * geometry.width * texel);
        }
        words[0] = geometry.width;
        const buffer = backend.createDynamicBuffer({ label: 'd3d10:depth-upload',
            size: words.byteLength, usage: BufferUsage.STORAGE | BufferUsage.COPY_DST,
            keep: false });
        const lock = buffer.lock(0, words.byteLength, LockFlags.NONE);
        lock.data.set(new Uint8Array(words.buffer));
        buffer.unlock(lock);
        buffer.markRead();
        const stencil = DEPTH_READBACK[format].stencil;
        record({
            kind: 'depthWrite',
            what: 'bytes a program gave a depth texture were not drawn into it',
            ids: [backing.id],
            pipeline: depthWritePipelines(format),
            stencil,
            view: levelView(backing, level, slice),
            surface: { width: geometry.width, height: geometry.height, format,
                label: 'd3d10:depth-upload' },
            entries: [{ binding: 0, resource: { buffer: buffer.gpu, offset: 0,
                size: words.byteLength } }],
        });
        rewritten(backing);
        backend.releaseDynamicBuffer(buffer);
    };

    /**
     * The pipelines a depth upload draws with, built once a format: the depth
     * one, then for a format with a stencil one for each of its eight bits.
     *
     * @param {string} format
     * @returns {Promise<{ depth: any, bits: any[], layout: any }>}
     */
    const depthWritePipelines = format=>{
        const key = `depth-write:${format}`;
        let promise = pipelines.get(key);
        if (!promise)
        {
            promise = (async()=>{
                const label = `d3d10:depth-write:${format}`;
                const module = await backend.createShaderModule({
                    code: depthWriteShader(format), label });
                const layout = layoutFor([{ binding: 0, visibility: STAGE.FRAGMENT,
                    buffer: { type: 'read-only-storage' } }], label);
                const pipelineLayout = backend.createPipelineLayout({ label,
                    bindGroupLayouts: [layout] });
                const stencil = DEPTH_READBACK[format].stencil;
                const face = { compare: 'always', failOp: 'keep', depthFailOp: 'keep',
                    passOp: 'replace' };
                /** @param {string} entryPoint @param {number} bit -1 for the depth */
                const make = (entryPoint, bit)=>backend.createRenderPipelineAsync({
                    label: `${label}:${bit}`,
                    layout: pipelineLayout,
                    vertex: { module, entryPoint: 'vertexMain' },
                    fragment: { module, entryPoint, targets: [],
                        ...(bit >= 0 ? { constants: { bit } } : {}) },
                    primitive: { topology: 'triangle-list' },
                    depthStencil: {
                        format,
                        depthWriteEnabled: bit < 0,
                        depthCompare: 'always',
                        ...(stencil ? { stencilFront: face, stencilBack: face,
                            stencilReadMask: 0xff, stencilWriteMask: bit < 0 ? 0 : 1 << bit }
                            : {}),
                    },
                });
                return {
                    depth: await make('depthMain', -1),
                    bits: stencil ? await Promise.all(Array.from({ length: 8 },
                        (_, bit)=>make('stencilMain', bit))) : [],
                    layout,
                };
            })();
            pipelines.set(key, promise);
        }
        return promise;
    };

    /**
     * A copy out of a buffer the GPU may have written: into one it keeps,
     * by the GPU, in whole words; into a staging one, as a read back that
     * a map of it waits for.
     *
     * @param {any} destination @param {any} to @param {number} offset
     * @param {any} from @param {number} left @param {number} size
     * @returns {boolean} whether the GPU makes it
     */
    const gpuBufferCopy = (destination, to, offset, from, left, size)=>{
        if (to.gpu)
        {
            if (((left | offset | size) & 3) !== 0)
            {
                return false;
            }
            from.gpu.markRead();
            record({ kind: 'copyBuffer', source: from.gpu.gpu, sourceOffset: left,
                destination: to.gpu.gpu, destinationOffset: offset, size });
            wroteOnGpu(to);
            return true;
        }
        if (destination.desc.Usage !== D3D10_USAGE.STAGING)
        {
            return false;
        }
        bufferReadInto(destination, to, offset, from, left, size);
        return true;
    };

    /**
     * @param {any} destination @param {any} to @param {number} offset
     * @param {any} from @param {number} left @param {number} size
     */
    const bufferReadInto = (destination, to, offset, from, left, size)=>{
        const waiting = waitingOn(to);
        from.gpu.markRead();
        record({
            kind: 'readbackBuffer',
            ranges: [{ buffer: from.gpu.gpu, offset: left, size }],
            /** @param {Uint8Array[] | null} results */
            deliver(results){
                if (waiting.delivered)
                {
                    return;
                }
                waiting.delivered = true;
                if (results && hasBytes(destination, 'a read back'))
                {
                    to.bytes.set(results[0], offset);
                }
                else if (!results)
                {
                    diverge('a read back that did not arrive leaves the staging buffer as it was');
                }
                waiting.arrive();
            },
        });
    };

    /**
     * The pipeline that draws a level from the one above.
     *
     * @param {string} format @param {'2d' | '3d'} dimension
     */
    const mipPipelineFor = (format, dimension)=>{
        const key = `mips:${dimension}:${format}`;
        let built = pipelines.get(key);
        if (!built)
        {
            built = (async()=>{
                const module = await backend.createShaderModule({
                    code: mipShader(dimension === '3d'), label: 'd3d10:mips',
                });
                const layout = layoutFor([
                    { binding: 0, visibility: STAGE.FRAGMENT,
                        texture: { sampleType: 'float', viewDimension: dimension } },
                    { binding: 1, visibility: STAGE.FRAGMENT, sampler: { type: 'filtering' } },
                ], `d3d10:mips:${dimension}`);
                const gpu = await backend.createRenderPipelineAsync({
                    label: `d3d10:mips:${format}`,
                    layout: backend.createPipelineLayout({
                        label: 'd3d10:mips', bindGroupLayouts: [layout],
                    }),
                    vertex: { module, entryPoint: 'vertexMain', buffers: [] },
                    fragment: { module, entryPoint: 'fragmentMain', targets: [{ format }] },
                    primitive: { topology: 'triangle-list' },
                });
                return { gpu, layout };
            })();
            pipelines.set(key, built);
        }
        return built;
    };

    /** @type {any} */
    let mipSampler = null;

    /**
     * Every level below the top drawn from the one above by the GPU, one
     * slice at a time: a linear sample at the middle of each two-by-two
     * block, or a volume's of two slices, is its average.
     *
     * @param {any} resource
     * @param {any} backing
     * @param {{ mip: number, levels: number, first: number, count: number }} range  the
     *     view's levels and slices
     */
    const recordMips = (resource, backing, range)=>{
        mipSampler = mipSampler ?? createSampler({
            label: 'd3d10:mips', magFilter: 'linear', minFilter: 'linear',
        });
        const format = backing.layout.format;
        const volume = resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D;
        const dimension = volume ? '3d' : '2d';
        const steps = [];
        for (let slice = range.first; slice < range.first + (volume ? 1 : range.count); slice++)
        {
            for (let level = range.mip + 1; level < range.mip + range.levels; level++)
            {
                const geometry = backing.layout.levels[level];
                const layer = volume ? null : slice;
                const target = levelView(backing, level, layer, format);
                const entries = [
                    { binding: 0, resource: levelView(backing, level - 1, layer, format) },
                    { binding: 1, resource: mipSampler },
                ];
                for (let depthSlice = 0; depthSlice < (volume ? geometry.depth : 1); depthSlice++)
                {
                    steps.push({
                        surface: {
                            texture: backing.texture,
                            view: target,
                            ...volume ? { depthSlice } : {},
                            width: geometry.width,
                            height: geometry.height,
                            format,
                            label: `d3d10:mips:${level}`,
                        },
                        entries,
                    });
                }
            }
        }
        record({ kind: 'blit', ids: [backing.id], what: 'mips were not generated',
            pipeline: mipPipelineFor(format, dimension), steps });
        wroteOnGpu(backing);
    };

    /**
     * The pipeline that draws a whole texture into a target of `format`: by
     * averaging its four samples, or by reading its one.
     *
     * @param {'resolve' | 'copy'} kind
     * @param {string} format
     */
    const blitPipelineFor = (kind, format)=>{
        const key = `blit:${kind}:${format}`;
        let built = pipelines.get(key);
        if (!built)
        {
            built = (async()=>{
                const module = await backend.createShaderModule({
                    code: kind === 'resolve' ? RESOLVE_SHADER : COPY_SHADER,
                    label: `d3d10:${kind}`,
                });
                const layout = layoutFor([
                    { binding: 0, visibility: STAGE.FRAGMENT, texture: kind === 'resolve'
                        ? { sampleType: 'unfilterable-float', viewDimension: '2d',
                            multisampled: true }
                        : { sampleType: 'unfilterable-float', viewDimension: '2d' } },
                ], `d3d10:${kind}`);
                const gpu = await backend.createRenderPipelineAsync({
                    label: `d3d10:${kind}:${format}`,
                    layout: backend.createPipelineLayout({
                        label: `d3d10:${kind}`, bindGroupLayouts: [layout],
                    }),
                    vertex: { module, entryPoint: 'vertexMain', buffers: [] },
                    fragment: { module, entryPoint: 'fragmentMain', targets: [{ format }] },
                    primitive: { topology: 'triangle-list' },
                });
                return { gpu, layout };
            })();
            pipelines.set(key, built);
        }
        return built;
    };

    /**
     * Records the top level of a texture drawn into one level and slice of
     * another: a multisampled one resolved, a one-sample one copied through
     * the shader where the two formats are not ones the GPU copies between.
     *
     * @param {any} from          The backing drawn from.
     * @param {any} to            The one-sample backing drawn into.
     * @param {number} level
     * @param {number} slice
     * @param {string} format     The WebGPU format the source is read in.
     * @param {string} [written]  The one the target is written in; the same by default.
     */
    const recordBlit = (from, to, level, slice, format, written = format)=>{
        const kind = from.sampleCount > 1 ? 'resolve' : 'copy';
        const geometry = to.layout.levels[level];
        record({
            kind: 'blit',
            ids: [from.id, to.id],
            what: kind === 'resolve'
                ? 'a multisampled texture was not resolved'
                : 'a texture was not drawn into another',
            pipeline: blitPipelineFor(kind, written),
            steps: [{
                surface: {
                    texture: to.texture,
                    view: levelView(to, level, slice, written),
                    width: geometry.width,
                    height: geometry.height,
                    format: written,
                    label: `d3d10:${kind}`,
                },
                entries: [{ binding: 0, resource: levelView(from, 0, 0, format) }],
            }],
        });
        wroteOnGpu(to);
    };

    /**
     * What a back buffer is shown as when it cannot be shown as it is: a
     * one-sample texture in a format a canvas takes, filled before each
     * present. Its own format is kept where the two differ only by sRGB, so
     * the bytes shown are the bytes drawn.
     *
     * @param {any} backing
     * @param {string} shown  The canvas format.
     */
    const presentedOf = (backing, shown)=>{
        if (!backing.presented)
        {
            const own = backing.layout.format;
            const twin = own !== shown && copyCompatible(own, shown);
            const texture = backing.maker.createTexture({
                label: `d3d10:presented:${shown}`,
                size: { width: backing.surface.width, height: backing.surface.height,
                    depthOrArrayLayers: 1 },
                format: shown,
                ...(twin ? { viewFormats: [own] } : {}),
                usage: TextureUsage.RENDER_ATTACHMENT | TextureUsage.TEXTURE_BINDING
                    | TextureUsage.COPY_SRC | TextureUsage.COPY_DST,
            });
            backing.presented = {
                id: nextBacking++,
                texture,
                written: twin || own === shown ? own : shown,
                layout: { levels: [{ width: backing.surface.width,
                    height: backing.surface.height }] },
                surface: { ...backing.surface, texture, format: shown,
                    view: texture.createView({ label: 'd3d10:presented' }) },
            };
        }
        return backing.presented;
    };

    // --- targets and depth buffers of different sizes ---

    /** The copies back out of the stand-ins the last draw recorded, which the next may drop. */
    let lastStandIns = /** @type {{ copies: any[], key: string } | null} */ (null);

    /**
     * A colour target of the depth buffer's size that a draw renders into in
     * a target's place. It goes with the depth buffer.
     *
     * @param {any} entry @param {number} slot @param {any} depth
     */
    const standInOf = (entry, slot, depth)=>{
        const key = `${entry.format}:${slot}:${depth.surface.width}x${depth.surface.height}`;
        const standIns = depth.backing.standIns ??= new Map();
        let standIn = standIns.get(key);
        if (!standIn)
        {
            const texture = depth.backing.maker.createTexture({
                label: `d3d10:stand-in:${key}`,
                size: { width: depth.surface.width, height: depth.surface.height,
                    depthOrArrayLayers: 1 },
                format: entry.format,
                usage: TextureUsage.RENDER_ATTACHMENT | TextureUsage.COPY_SRC
                    | TextureUsage.COPY_DST,
            });
            standIn = {
                // By the depth buffer it is of: another's of the same size is another texture.
                key: `stand-in:${depth.backing.id}:${key}`,
                backing: { id: nextBacking++ },
                layer: 0,
                texture,
                format: entry.format,
                sampleCount: 1,
                writeMask: entry.writeMask,
                surface: {
                    texture,
                    view: texture.createView({ label: `d3d10:stand-in:${key}` }),
                    width: depth.surface.width,
                    height: depth.surface.height,
                    format: entry.format,
                    mipLevel: 0,
                    label: `d3d10:stand-in:${entry.format}`,
                },
            };
            standIns.set(key, standIn);
        }
        return standIn;
    };

    /**
     * Records the copies of the targets' overlap with the depth buffer into
     * their stand-ins -- none where the draw before used the same and its
     * copies back are the last thing recorded, which are dropped instead --
     * and returns the copies back out, for after the draw.
     *
     * @param {any[]} colour @param {any[]} standing @param {any} depth
     */
    const standInsIn = (colour, standing, depth)=>{
        /** @param {any} from @param {any} to @param {any} entry */
        const copy = (from, to, entry)=>({
            kind: 'copyTexture',
            key: `${entry.key}>${standing[colour.indexOf(entry)].key}`,
            sourceId: from.backing.id,
            destinationId: to.backing.id,
            source: { texture: from.texture, mipLevel: from.surface.mipLevel ?? 0,
                origin: { x: 0, y: 0, z: from.layer ?? 0 } },
            destination: { texture: to.texture, mipLevel: to.surface.mipLevel ?? 0,
                origin: { x: 0, y: 0, z: to.layer ?? 0 } },
            size: { width: Math.min(entry.surface.width, depth.surface.width),
                height: Math.min(entry.surface.height, depth.surface.height),
                depthOrArrayLayers: 1 },
        });
        const present = colour.filter(entry=>entry);
        const out = present.map(entry=>copy(standing[colour.indexOf(entry)], entry, entry));
        const key = out.map(one=>one.key).join('|');
        const last = lastStandIns;
        if (last && last.key === key && recording.length >= last.copies.length
            && last.copies.every((one, index)=>recording.at(recording.length
                - last.copies.length + index) === one))
        {
            recording.cut(recording.length - last.copies.length);
            recordedCount -= last.copies.length;
        }
        else
        {
            present.forEach(entry=>record(copy(entry, standing[colour.indexOf(entry)], entry)));
        }
        return out;
    };

    /**
     * A list made `count` long, where it is not: setting a length costs as much where it is.
     *
     * @param {any[]} list @param {number} count
     */
    const sized = (list, count)=>{
        if (list.length !== count)
        {
            list.length = count;
        }
    };

    /** The first there is of a draw's targets, by slot. @param {readonly any[]} list */
    const firstOf = list=>{
        for (let slot = 0; slot < list.length; slot++)
        {
            if (list[slot])
            {
                return list[slot];
            }
        }
        return null;
    };

    /** The counters open are of this recording too, once each. */
    const countsHere = ()=>{
        for (const counter of occluding)
        {
            if (!recordingCounters.has(counter))
            {
                recordingCounters.add(counter);
                counter.outstanding++;
            }
        }
    };

    /**
     * The stand-ins of a draw's targets, as large as its depth buffer.
     *
     * @param {any[]} colour @param {any} depth
     */
    const standInsOf = (colour, depth)=>colour.map((entry, slot)=>entry
        && standInOf(entry, slot, depth));

    /**
     * A draw's pipeline once those of the passes before it are there.
     *
     * @param {Promise<any>} pipeline @param {Promise<any>[]} waits @param {number} count
     */
    const behindPasses = (pipeline, waits, count)=>{
        // All built, as at nearly every draw, it waits for itself alone.
        for (let index = 0; index < count; index++)
        {
            if (settledPipelines.get(waits[index])?.status !== 'fulfilled')
            {
                return Promise.all([pipeline, ...waits.slice(0, count)]).then(([one])=>one);
            }
        }
        return pipeline;
    };

    /** What a pass of several groups is run with, written over: the backend keeps none of it. */
    const WORK = { pipeline: /** @type {any} */ (null),
        groups: /** @type {{ layout: any, entries: any[] }[]} */ ([]),
        grid: /** @type {any} */ (null), label: '' };
    /** Its lists of groups, by their length. @type {(typeof WORK)['groups'][]} */
    const WORK_GROUPS = [];
    /** @param {any[]} each  a pass's layouts @param {any[][]} entries  what each group binds */
    const workGroups = (each, entries)=>{
        const groups = WORK_GROUPS[each.length] ??= Array.from(each,
            ()=>({ layout: null, entries: [] }));
        for (let slot = 0; slot < each.length; slot++)
        {
            groups[slot].layout = each[slot];
            groups[slot].entries = entries[slot];
        }
        return groups;
    };

    /**
     * A draw into the targets' layer `layerPass` names, or into their first where its primitives
     * name none; through the viewport `viewportPass` names where they name one.
     *
     * @param {PipelineSnapshot} pipeline @param {any} draw
     * @param {any} geometry  what its geometry shader made (`geometry.js`)
     * @param {{ index: number, count: number } | null} layerPass
     * @param {{ index: number, count: number } | null} viewportPass
     */
    const rasterize = (pipeline, draw, geometry, layerPass, viewportPass)=>{
        const geometryShader = pipeline.stages.gs?.shader ?? null;
        const drawnGeometry = geometryShader && !geometryShader.passThrough
            ? geometry.drawn : null;
        // Every bound render target, by slot, and the depth target: the
        // first of them sizes the pass, and a draw with a depth target and
        // no colour one draws depth alone.
        let depth = targetAtLayer(pipeline.depthStencilView, layerPass?.index ?? 0);
        const bound = boundTargets;
        // Past those ever bound there is nothing.
        sized(bound, pipeline.renderTargets.used ?? pipeline.renderTargets.length);
        /** The first target, else the depth: what sizes the pass. @type {any} */
        let sizing = null;
        for (let slot = 0; slot < bound.length; slot++)
        {
            bound[slot] = targetAtLayer(pipeline.renderTargets[slot],
                layerPass?.index ?? 0);
            sizing ??= bound[slot];
        }
        // With neither, a pixel shader that writes through views draws over
        // the viewport alone.
        const field = pipeline.viewports[0];
        if (!sizing && !depth && field && field.Width > 0
            && field.Height > 0 && (pipeline.pixelViews ?? []).some(view=>view))
        {
            sizing = blindTarget(Math.min(16384, Math.ceil(field.TopLeftX + field.Width)),
                Math.min(16384, Math.ceil(field.TopLeftY + field.Height)));
            bound[0] = sizing;
        }
        sizing ??= depth;
        if (!sizing)
        {
            counters.skipped.noTarget++;
            return;
        }
        /** One slot past the last drawn into. */
        let slots = 0;
        for (let slot = 0; slot < bound.length; slot++)
        {
            const entry = bound[slot];
            if (entry && (entry.surface.width !== sizing.surface.width
                || entry.surface.height !== sizing.surface.height))
            {
                lose('a render target of another size than the first is not drawn into:'
                    + ' the targets of a pass are one size');
                bound[slot] = null;
            }
            else if (entry)
            {
                slots = slot + 1;
            }
        }
        const colour = bound;
        sized(colour, slots);
        // Direct3D draws where the targets and the depth buffer overlap,
        // whatever their sizes; WebGPU takes attachments of one size. A
        // depth buffer the draw neither tests nor writes is left out; one
        // it does is drawn with stand-ins of the depth buffer's size for
        // the colour targets, their overlap copied in and back out.
        /** @type {any[] | null} */
        let standIns = null;
        const first = firstOf(colour);
        if (depth && first && (depth.surface.width !== first.surface.width
            || depth.surface.height !== first.surface.height))
        {
            const tests = pipeline.depthStencilState
                ? stateDesc(pipeline.depthStencilState)
                : DEFAULT_DEPTH_STENCIL;
            if (!tests.DepthEnable && !tests.StencilEnable)
            {
                depth = null;
            }
            else if (first.sampleCount > 1)
            {
                lose('a multisampled draw with a depth buffer of another size than its'
                    + ' targets is skipped');
                return;
            }
            else
            {
                standIns = standInsOf(colour, depth);
            }
        }
        const target = standIns ? firstOf(standIns) : first;
        const viewport = pipeline.viewports[viewportPass?.index ?? 0];
        if (!viewport || !(viewport.Width > 0) || !(viewport.Height > 0))
        {
            counters.skipped.noViewport++;
            return;
        }
        // Without a pixel shader the draw still runs: it writes depth and
        // stencil and no render target, as a depth-only pass expects.
        if (!pipeline.stages.vs.shader)
        {
            counters.skipped.noShader++;
            return;
        }
        // Through the tessellator: compute passes, then a draw of the
        // domain shader over what they made (`tessellation.js`).
        const tessellating = !drawnGeometry && (pipeline.stages.hs?.shader
            || pipeline.stages.ds?.shader || pipeline.topology >= FIRST_PATCH_LIST);
        const tessellated = tessellating ? tessellationOf().prepare(pipeline, draw) : null;
        if (tessellating && !tessellated)
        {
            counters.skipped.stage++;
            return;
        }
        const topology = drawnGeometry ? drawnGeometry.topology
            : tessellated ? tessellated.topology : TOPOLOGY[pipeline.topology];
        if (!topology)
        {
            diverge(`primitive topology ${pipeline.topology} cannot be drawn`);
            return;
        }
        const indexFormat = INDEX_FORMAT[pipeline.indexFormat] ?? null;
        const state = drawState;
        state.vertexShader = tessellated ? pipeline.stages.ds.shader
            : pipeline.stages.vs.shader;
        state.hullShader = tessellated ? pipeline.stages.hs.shader : null;
        state.pixelShader = pipeline.stages.ps.shader;
        // No layout feeds no attribute: the draw runs on what the
        // vertex shader makes of its system values alone.
        state.inputLayout = tessellated || drawnGeometry ? NO_INPUT_LAYOUT
            : pipeline.inputLayout ?? NO_INPUT_LAYOUT;
        state.blendState = pipeline.blendState;
        state.depthStencilState = pipeline.depthStencilState;
        state.rasterizerState = pipeline.rasterizerState;
        state.topology = topology;
        sized(state.targetFormats, colour.length);
        sized(state.targetWriteMasks, colour.length);
        for (let slot = 0; slot < colour.length; slot++)
        {
            state.targetFormats[slot] = colour[slot] ? colour[slot].format : null;
            state.targetWriteMasks[slot] = colour[slot] ? colour[slot].writeMask : 0;
        }
        state.depthFormat = depth ? depth.format : null;
        state.depthReadOnly = depth?.readOnly ?? 0;
        state.sampleMask = pipeline.sampleMask;
        state.sampleCount = sizing.sampleCount;
        state.strides = tessellated || drawnGeometry ? NO_STRIDES : pipeline.vertexStrides;
        state.indexFormat = draw.indexCount === undefined || tessellated || drawnGeometry
            ? null : indexFormat;
        state.layerPass = layerPass ? `${layerPass.index}/${layerPass.count}` : '';
        state.viewportPass = viewportPass
            ? `${viewportPass.index}/${viewportPass.count}` : '';
        // An indirect draw's first instance is on the GPU: its
        // per-instance streams are read by the vertex stage from there.
        state.indirect = !!draw.indirect && !tessellated && !drawnGeometry;
        state.geometry = null;
        if (drawnGeometry)
        {
            state.geometry = DRAWN_GEOMETRY;
            state.geometry.shader = geometryShader;
            state.geometry.gs = geometry.gs;
            state.geometry.stage = geometry.stage;
            state.geometry.stream = drawnGeometry.stream;
        }
        state.vsVariant = variantOf(tessellated ? pipeline.stages.ds
            : pipeline.stages.vs);
        state.psVariant = variantOf(pipeline.stages.ps, pipeline.pixelViews ?? NO_VIEWS);
        state.earlyDepth = '';
        const early = !tessellated && !drawnGeometry && depth
            ? earlyDepthOf(state, depth, pipeline) : null;
        if (early)
        {
            depth = early.target;
            state.depthReadOnly = early.target.readOnly;
            state.earlyDepth = early.key;
        }
        const rasterizer = pipeline.rasterizerState
            ? stateDesc(pipeline.rasterizerState)
            : DEFAULT_RASTERIZER;
        const scissorRect = pipeline.scissorRects[viewportPass?.index ?? 0];
        // A viewport past the scissor rectangles set has an empty one.
        if (rasterizer.ScissorEnable && viewportPass && !scissorRect)
        {
            return;
        }
        const scissor = rasterizer.ScissorEnable && scissorRect ? scissorRect : null;
        const key = keys.of(state);
        if (key.pulling === undefined)
        {
            key.pulling = tessellated || drawnGeometry ? null
                : vertexPullOf(state.inputLayout, state.strides, state.indirect,
                    state.vertexShader);
        }
        const { pulling } = key;
        const command = drawRecords.take();
        const { vertexBuffers } = pipeline;
        const streams = vertexBuffers.used ?? vertexBuffers.length;
        for (let slot = 0; slot < streams; slot++)
        {
            const buffer = vertexBuffers[slot];
            const gpu = buffer ? backingOf(buffer).gpu : null;
            // The bytes this draw reads have to survive a later write into
            // the same buffer, which is what makes such a write rename.
            gpu?.markRead();
            if (!drawnGeometry)
            {
                command.stream(slot, gpu?.gpu ?? null, pipeline.vertexOffsets[slot],
                    pipeline.vertexStrides[slot]);
            }
        }
        const indexBacking = pipeline.indexBuffer ? backingOf(pipeline.indexBuffer) : null;
        if (indexBacking && indexBacking.gpu && pipeline.indexBuffer)
        {
            indexBacking.gpu.markRead();
        }
        // Counts the GPU reads from a buffer it wrote: the instances then
        // start where the arguments say, which needs the device feature
        // that lets them.
        const argumentBuffer = draw.indirect ? backingOf(draw.indirect.buffer) : null;
        argumentBuffer?.gpu.markRead();
        const asked = argumentBuffer
            ? { gpu: argumentBuffer.gpu.gpu, offset: /** @type {any} */ (draw.indirect).offset }
            : null;
        counters.draws++;
        if (occluding.size > 0)
        {
            countsHere();
        }
        const copiedOut = standIns ? standInsIn(colour, standIns,
            /** @type {any} */ (depth)) : null;
        // What the GPU draws into is newer there than the host's bytes.
        for (let slot = 0; slot <= colour.length; slot++)
        {
            const drawn = slot < colour.length ? colour[slot] : depth;
            if (drawn?.backing)
            {
                drawn.backing.gpuDirty = true;
            }
        }
        const drawStage = tessellated ? pipeline.stages.ds : pipeline.stages.vs;
        reads = command.reads;
        // A geometry shader's vertices come from storage: no stage reads them here.
        if (!drawnGeometry)
        {
            bindingsFor(drawStage, entriesOf(state.vertexShader, state.vsVariant, STAGE.VERTEX),
                NO_VIEWS, command.vertexStage);
        }
        else
        {
            command.vertexStage.begin(0);
        }
        if (pulling)
        {
            for (const { binding, resource } of pulledBindings(pulling, pipeline, draw))
            {
                command.vertexStage.put(binding, resource);
            }
        }
        bindingsFor(pipeline.stages.ps, entriesOf(state.pixelShader, state.psVariant,
            STAGE.FRAGMENT), pipeline.pixelViews ?? NO_VIEWS, command.pixelStage);
        if (early)
        {
            command.pixelStage.put(BINDING.EARLY_DEPTH, early.view);
        }
        if (drawnGeometry)
        {
            command.madeStage.begin(1);
            command.madeStage.putWhole(GEOMETRY_DRAW_BINDING.vertices, drawnGeometry.vertices,
                drawnGeometry.bytes);
        }
        command.bind(tessellated?.group, drawnGeometry ? command.madeStage.list : null);
        syncTwins(false);
        tessellated?.commands.forEach(record);
        if (!pulling)
        {
            pulledFirst.length = 0;
        }
        const indirect = asked && state.indirect
            ? indirectOf(asked, draw.indexCount !== undefined) : asked ?? draw.auto ?? null;
        // Not drawn when a pass before it could not be built: its
        // arguments would be whatever the buffer last held.
        command.pipeline = tessellated || drawnGeometry
            ? behindPasses(pipelineFor(state, key), (tessellated ?? geometry).waits,
                tessellated ? tessellated.waits.length : geometry.waiting)
            : pipelineFor(state, key);
        command.target = target;
        command.into(standIns ?? colour);
        command.depth = depth;
        reads = passReads;
        reads.clear();
        if (drawnGeometry)
        {
            command.indices(drawnGeometry.indices, 'uint32', 0);
        }
        else if (indexBacking?.gpu && indexFormat)
        {
            command.indices(indexBacking.gpu.gpu, indexFormat, pipeline.indexOffset);
        }
        command.layout = state.inputLayout.elements;
        const area = command.viewport;
        area.x = cornerOf(viewport.TopLeftX);
        area.y = cornerOf(viewport.TopLeftY);
        area.width = viewport.Width;
        area.height = viewport.Height;
        area.minDepth = viewport.MinDepth;
        area.maxDepth = viewport.MaxDepth;
        if (standIns && first && depth)
        {
            // Nothing is drawn past the overlap, which is what is copied back.
            const right = Math.min(first.surface.width, depth.surface.width);
            const bottom = Math.min(first.surface.height, depth.surface.height);
            command.cut(scissor ? scissor.left : 0, scissor ? scissor.top : 0,
                scissor ? Math.min(scissor.right, right) : right,
                scissor ? Math.min(scissor.bottom, bottom) : bottom);
        }
        else if (scissor)
        {
            command.cut(scissor.left, scissor.top, scissor.right, scissor.bottom);
        }
        command.topology = topology;
        const made = tessellated || drawnGeometry;
        command.vertexCount = made ? 0 : draw.vertexCount;
        command.startVertex = made ? 0 : draw.startVertex;
        command.instanceCount = made ? 1 : draw.instanceCount ?? 1;
        command.startInstance = made ? 0 : draw.startInstance ?? 0;
        command.stencilRef = pipeline.stencilRef;
        for (let channel = 0; channel < 4; channel++)
        {
            command.blendFactor[channel] = pipeline.blendFactor[channel];
        }
        command.occlusion = occluding.size > 0 ? [...occluding] : null;
        command.indexCount = drawnGeometry ? 0 : tessellated ? null : draw.indexCount ?? null;
        command.startIndex = drawnGeometry ? 0 : draw.startIndex ?? 0;
        command.baseVertex = drawnGeometry ? 0 : draw.baseVertex ?? 0;
        command.indirect = tessellated ? tessellated.args : indirect;
        if (drawnGeometry)
        {
            command.counted(drawnGeometry.args, drawnGeometry.argsAt);
        }
        record(command);
        if (copiedOut)
        {
            copiedOut.forEach(record);
            lastStandIns = { copies: copiedOut,
                key: copiedOut.map(copy=>copy.key).join('|') };
        }
        syncTwins(true);
        forgetTwins();
        // Counted once the draw is recorded: a read of a depth
        // twin before it, in it, was filled with what it tests
        // against (`fillDepthFloats`); one after it is filled again.
        for (let slot = 0; slot < colour.length; slot++)
        {
            if (colour[slot]?.backing)
            {
                rewritten(colour[slot].backing);
            }
        }
        if (depth?.backing && (depth.readOnly & D3D11_DSV_FLAG.READ_ONLY_DEPTH) === 0)
        {
            rewritten(depth.backing);
        }
    };

    // --- compute and unordered access ---

    /** @type {Set<string> | null} */
    let storable = null;
    /** The texture formats a storage texture may be made in on this device. */
    const storableFormats = ()=>{
        storable ??= new Set(Object.values(STORAGE_TEXTURE_FORMAT).filter(format=>
            format !== 'bgra8unorm' || backend?.hasFeature?.('bgra8unorm-storage')));
        return storable;
    };

    /** @type {WeakMap<object, Map<string, any>>} compute shader -> translation, by its views' formats */
    const computeTranslations = new WeakMap();
    /** @type {WeakMap<object, any>} translation -> its linked module */
    const linkedComputes = new WeakMap();
    /** @type {WeakMap<object, Map<string, any>>} unordered-access view -> storage texture views */
    const storageViews = new WeakMap();
    /** @type {WeakMap<object, any>} unordered-access view -> its counter's buffer */
    const counterBuffers = new WeakMap();

    /**
     * The format a typed view over a texture is written in as packed words
     * (`PACKED_TEXELS`, `wordsOf`) where WebGPU stores into none of its own:
     * the words are the texture's bytes, so a view of the same texel size
     * packs them as its own format reads, whatever the texture's.
     *
     * @param {any} view @param {number} dxgi  the view's format
     * @returns {string | null}
     */
    const packedFormatOf = (view, dxgi)=>{
        const format = textureStorage(dxgi, 0, { ...formatOptions, formatsTier1: true })?.format;
        const backing = backingOf(view.resource);
        return format && PACKED_TEXELS[format] && backing.texture && backing.sampleCount === 1
            && !backing.layout.storage?.conversion
            && TEXEL_BYTES[backing.layout.format] === PACKED_TEXELS[format].bytes
            ? format : null;
    };

    /**
     * The storage format a typed view over a texture writes in; null for a view of a buffer, for
     * none, and, said, where WebGPU has none.
     *
     * @param {any} view
     * @returns {string | null}
     */
    const storageFormatOf = view=>{
        if (!view || view.dimensionName === 'BUFFER')
        {
            return null;
        }
        const dxgi = stateDesc(view).Format;
        const format = /** @type {Record<number, string>} */ (STORAGE_TEXTURE_FORMAT)[dxgi]
            || packedFormatOf(view, dxgi);
        if (!format)
        {
            // Which format, so the loss the translation then reports
            // names what a shader wrote into.
            diverge(`a typed unordered-access view of ${dxgiNameOf(dxgi)} has no WebGPU storage`
                + ' format');
        }
        return format;
    };
    /** @param {number} dxgi */
    const dxgiNameOf = dxgi=>Object.keys(DXGI_FORMAT).find(
        name=>/** @type {Record<string, number>} */ (DXGI_FORMAT)[name] === dxgi) ?? dxgi;

    /**
     * `storageFormatOf` each view bound, by slot: what a compute shader's translation declares
     * its storage textures as.
     *
     * @param {readonly any[]} bound
     * @returns {Record<number, string>}
     */
    const uavFormatsOf = bound=>{
        /** @type {Record<number, string>} */
        const formats = {};
        bound.forEach((view, slot)=>{
            const format = storageFormatOf(view);
            if (format !== null)
            {
                formats[slot] = format;
            }
        });
        return formats;
    };

    /**
     * @param {any} shader @param {Record<number, string>} formats @param {string} key
     * @returns {{ translation: any, linked: { text: ShaderText, entries: any[],
     *     unsupported: string[] } }}
     */
    const computeOf = (shader, formats, key)=>{
        let variants = computeTranslations.get(shader);
        if (!variants)
        {
            variants = new Map();
            computeTranslations.set(shader, variants);
        }
        let translation = variants.get(key);
        if (!translation)
        {
            translation = textOnDemand(shader, { uavFormats: formats });
            variants.set(key, translation);
        }
        return { translation, linked: linkedComputes.get(translation)
            ?? computeLinked(shader, formats, translation) };
    };
    /**
     * Apart from the look each dispatch makes.
     *
     * @param {any} shader @param {Record<number, string>} formats @param {any} translation
     */
    const computeLinked = (shader, formats, translation)=>{
        const { code, ...rest } = linkCompute(translation);
        const linked = { ...rest, text: shaderTexts.of(code, shader, one=>
            linkCompute(translateShader(one.container, { uavFormats: formats })).code) };
        linkedComputes.set(translation, linked);
        translation.text.letGo();
        return linked;
    };

    /**
     * A compute pipeline over the groups laid out as `groups` declare, built once for
     * its key; it refuses to build what the translator could not translate.
     *
     * @param {string} key @param {string | ShaderText} code @param {string} entryPoint
     * @param {any[][]} groups @param {string} label @param {string[]} [unsupported]
     * @returns {Promise<{ gpu: any, layouts: any[], layout: any }>}  `layout`: the first
     */
    const computeFor = (key, code, entryPoint, groups, label, unsupported = [])=>
        pipelines.get(key) ?? builtCompute(key, code, entryPoint, groups, label, unsupported);
    /** Apart from the look each dispatch makes. @type {typeof computeFor} */
    const builtCompute = (key, code, entryPoint, groups, label, unsupported = [])=>
        pipelines.set(key, (async()=>{
            if (unsupported.length > 0)
            {
                throw Object.assign(new Error(`the ${label} program cannot be translated:`
                    + ` ${unsupported.join('; ')}`), { untranslatable: true });
            }
            const module = await backend.createShaderModule(
                typeof code === 'string' ? { code, label } : { text: code, label });
            const made = groups.map((entries, index)=>layoutFor(entries, `${label}:${index}`));
            const gpu = await backend.createComputePipelineAsync({
                label,
                layout: backend.createPipelineLayout({ label, bindGroupLayouts: made }),
                compute: { module, entryPoint },
            });
            return { gpu, layouts: made, layout: made[0] };
        })());

    /** The pipeline of `computeFor` there is already: asked at each draw, before anything is made
     * for one. @param {string} key @returns {Promise<any> | undefined} */
    const computed = key=>pipelines.get(key);

    /**
     * The same over one group, a compute shader's or the renderer's own.
     *
     * @param {string} key @param {string | ShaderText} code @param {any[]} entries
     * @param {string} label
     * @param {string[]} [unsupported]
     */
    const computePipelineFor = (key, code, entries, label, unsupported)=>
        computeFor(key, code, 'computeMain', [entries], label, unsupported);

    /**
     * A storage texture view of the level and slices an unordered-access
     * view names, in the shape the shader declared; null where the texture
     * is not stored into in that format.
     *
     * @param {any} view @param {{ format: string, viewDimension: string }} kind
     */
    const storageViewOf = (view, kind)=>{
        const resource = view.resource;
        const backing = backingOf(resource);
        const twin = backing.layout.format !== kind.format
            ? twinOf(backing, stateDesc(view).Format) : null;
        if (twin ? twin.format !== kind.format || !twin.storable
            : !backing.storable || backing.layout.format !== kind.format)
        {
            return null;
        }
        if (twin)
        {
            twinUses.add(backing, twin, { mip: view.range.mip, levels: 1, first: view.range.first,
                count: view.range.count }, true);
        }
        const key = `${kind.format}:${kind.viewDimension}`;
        let shapes = storageViews.get(view);
        if (!shapes)
        {
            shapes = new Map();
            storageViews.set(view, shapes);
        }
        let gpu = shapes.get(key);
        if (!gpu)
        {
            const is3D = resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D;
            gpu = (twin ? twin.texture : backing.texture).createView({
                label: `d3d10:uav:${kind.format}`,
                format: kind.format,
                dimension: kind.viewDimension,
                baseMipLevel: view.range.mip,
                mipLevelCount: 1,
                ...(is3D ? {} : { baseArrayLayer: view.range.first,
                    arrayLayerCount: kind.viewDimension === '2d' ? 1 : view.range.count }),
            });
            shapes.set(key, gpu);
        }
        touch(backing);
        return { gpu, backing };
    };

    /**
     * The buffer an append or counter view's hidden count is kept in on the
     * GPU, the count a binding gave it written there first. The write
     * renames the buffer, so dispatches recorded before it count on the
     * one they were given.
     *
     * @param {any} view
     */
    const counterOf = view=>{
        let counter = counterBuffers.get(view);
        if (!counter)
        {
            counter = backend.createDynamicBuffer({
                label: 'd3d10:uav-counter', size: 4,
                usage: BufferUsage.STORAGE | BufferUsage.COPY_SRC | BufferUsage.COPY_DST,
            });
            counterBuffers.set(view, counter);
            view.counterSet = true;
        }
        if (view.counterSet)
        {
            view.counterSet = false;
            const lock = counter.lock(0, 4, LockFlags.DISCARD);
            new DataView(lock.data.buffer, lock.data.byteOffset, 4)
                .setUint32(0, view.hiddenCount >>> 0, true);
            counter.unlock(lock);
        }
        counter.markRead();
        return counter.gpu;
    };

    /**
     * A typed texture view a shader makes atomics on, or writes in a format
     * packed there (`PACKED_TEXELS`), as its texels' bytes in a buffer, rows
     * padded as a copy lays them out (`words` in the translator: WebGPU has
     * no atomics on a storage texture). It is a twin: given the texels before
     * the operation and giving them back after. Null where a texel is not a
     * word, a half or a byte.
     *
     * @param {any} view
     * @returns {{ words: any, uniform: any, rowWords: number } | null}
     */
    const wordsOf = view=>{
        const backing = backingOf(view.resource);
        const level = backing.layout.levels[view.range.mip];
        const texel = TEXEL_BYTES[backing.layout.format];
        if (!backing.texture || backing.sampleCount !== 1 || !level
            || ![1, 2, 4].includes(texel) || backing.layout.storage?.conversion)
        {
            return null;
        }
        const { mip, first, count } = view.range;
        backing.mirrors ??= new Map();
        const key = `${mip}:${first}:${count}`;
        let mirror = backing.mirrors.get(key);
        if (!mirror)
        {
            // Rows as a copy lays them out: a multiple of 256 bytes.
            const rowWords = Math.ceil(level.width * texel / 256) * 64;
            const words = backing.maker.createDynamicBuffer({ label: 'd3d10:uav-words',
                size: rowWords * 4 * level.height * count,
                usage: BufferUsage.STORAGE | BufferUsage.COPY_SRC | BufferUsage.COPY_DST });
            const uniform = backing.maker.createDynamicBuffer({ label: 'd3d10:uav-words-view',
                size: 16,
                usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST });
            const lock = uniform.lock(0, 16, LockFlags.DISCARD);
            lock.data.set(new Uint8Array(new Uint32Array([rowWords * 4 / texel, level.height,
                level.width, count]).buffer));
            uniform.unlock(lock);
            mirror = { id: nextBacking++, words, uniform, rowWords };
            backing.mirrors.set(key, mirror);
        }
        twinUses.add(backing, mirror, { mip, levels: 1, first, count }, true);
        mirror.words.markRead();
        mirror.uniform.markRead();
        wroteOnGpu(backing);
        writes.add(backing.id);
        return mirror;
    };

    /** The backings the bindings being made write, by id. @type {Set<number>} */
    let writes = new Set();
    /**
     * The textures the bindings being made read through views, by backing
     * id: a clear still waiting for a pass on one is made before the read.
     */
    let reads = new IdList();
    /** What bindings made for no draw's record read: a compute or a geometry pass's. */
    const passReads = reads;

    /**
     * A binding of what a shader writes through: the view's buffer or
     * storage texture, the uniform describing a buffer view, or its counter.
     * Nothing bound reads as zeros and drops what is written.
     *
     * @param {readonly any[]} bound @param {any} entry @param {any} fallback
     */
    const uavBinding = (bound, entry, fallback)=>{
        if (entry.binding >= BINDING.UAV_COUNTER)
        {
            const view = bound[entry.binding - BINDING.UAV_COUNTER];
            return { binding: entry.binding, resource: view
                ? { buffer: counterOf(view), offset: 0, size: 4 }
                : { buffer: fallback.writable.gpu, offset: 0, size: 4 } };
        }
        if (entry.binding >= BINDING.UAV_VIEW)
        {
            const view = bound[entry.binding - BINDING.UAV_VIEW];
            const mirror = view && view.dimensionName !== 'BUFFER' ? wordsOf(view) : null;
            return { binding: entry.binding, resource: view?.dimensionName === 'BUFFER'
                ? { buffer: viewUniformOf(view, stateDesc(view)), offset: 0, size: 16 }
                : { buffer: mirror ? mirror.uniform.gpu : fallback.buffer.gpu, offset: 0,
                    size: 16 } };
        }
        const view = bound[entry.binding - BINDING.UAV] ?? null;
        if (entry.storageTexture)
        {
            const made = view && view.dimensionName !== 'BUFFER'
                ? storageViewOf(view, entry.storageTexture)
                : null;
            if (view && !made)
            {
                diverge('a texture a shader writes in a format WebGPU does not store, or views'
                    + ' in another, is written into nothing');
            }
            if (made)
            {
                wroteOnGpu(made.backing);
                writes.add(made.backing.id);
            }
            return { binding: entry.binding,
                resource: made ? made.gpu : fallback.storageTexture(entry.storageTexture) };
        }
        const mirror = view && view.dimensionName !== 'BUFFER' ? wordsOf(view) : null;
        if (mirror)
        {
            return { binding: entry.binding, resource: { buffer: mirror.words.gpu, offset: 0,
                size: mirror.words.size } };
        }
        const resource = view?.dimensionName === 'BUFFER' ? view.resource : null;
        const backing = resource ? backingOf(resource) : null;
        if (!backing?.gpu)
        {
            if (view)
            {
                diverge('a texture bound where the shader writes a buffer is written into'
                    + ' nothing');
            }
            return { binding: entry.binding,
                resource: { buffer: fallback.writable.gpu, offset: 0, size: 16 } };
        }
        backing.gpu.markRead();
        wroteOnGpu(backing);
        writes.add(backing.id);
        return { binding: entry.binding, resource: { buffer: backing.gpu.gpu, offset: 0,
            size: Math.ceil(resource.desc.ByteWidth / 4) * 4 } };
    };

    /** The WGSL a storage texture of this format and shape is cleared with. */
    const CLEAR_SHADER = (/** @type {string} */ format, /** @type {string} */ shape)=>{
        const scalar = /uint$/.test(format) ? 'u32' : /sint$/.test(format) ? 'i32' : 'f32';
        const flat = shape === '3d';
        return [
            `@group(0) @binding(0) var cleared: texture_storage_${shape.replace('-', '_')}`
                + `<${format}, write>;`,
            '@group(0) @binding(1) var<uniform> value: vec4<u32>;',
            '@compute @workgroup_size(8, 8, 1)',
            'fn computeMain(@builtin(global_invocation_id) id: vec3<u32>) {',
            '    let size = textureDimensions(cleared);',
            `    if (id.x >= size.x || id.y >= size.y${flat ? ' || id.z >= size.z' : ''})`
                + ' { return; }',
            `    textureStore(cleared, ${flat ? 'id' : 'id.xy, id.z'},`
                + ` bitcast<vec4<${scalar}>>(value));`,
            '}',
        ].join('\n');
    };

    /**
     * A clear of a storage texture's level and slices, as a dispatch over
     * it in its turn.
     *
     * @param {any} view @param {any} resource @param {any} backing
     * @param {Uint32Array} texel
     */
    const clearStorage = (view, resource, backing, texel)=>{
        const is3D = resource.dimension === D3D10_RESOURCE_DIMENSION.TEXTURE3D;
        const shape = is3D ? '3d' : '2d-array';
        const format = backing.layout.format;
        const made = storageViewOf(view, { format, viewDimension: shape });
        if (!made)
        {
            return false;
        }
        const entries = [
            { binding: 0, visibility: STAGE.COMPUTE,
                storageTexture: { access: 'write-only', format, viewDimension: shape } },
            { binding: 1, visibility: STAGE.COMPUTE, buffer: { type: 'uniform' } },
        ];
        const uniform = backend.createDynamicBuffer({
            label: 'd3d10:uav-clear', size: 16,
            usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST, keep: false,
        });
        const lock = uniform.lock(0, 16, LockFlags.DISCARD);
        lock.data.set(new Uint8Array(texel.buffer));
        uniform.unlock(lock);
        uniform.markRead();
        const level = backing.layout.levels[view.range.mip];
        wroteOnGpu(backing);
        record({
            kind: 'dispatch',
            what: 'an unordered-access view was not cleared',
            ids: [backing.id],
            pipeline: computePipelineFor(`clear:${format}:${shape}`, CLEAR_SHADER(format, shape),
                entries, `d3d10:uav-clear:${format}`),
            entries: [{ binding: 0, resource: made.gpu },
                { binding: 1, resource: { buffer: uniform.gpu, offset: 0, size: 16 } }],
            grid: [Math.ceil(level.width / 8), Math.ceil(level.height / 8),
                is3D ? level.depth : view.range.count],
            release: uniform,
        });
        return true;
    };

    /**
     * Whether a resource's bytes here are the program's, whatever was copied into it: blocks the
     * GPU holds in another form, which nothing draws into. A copy the GPU made of one would leave
     * the destination's behind.
     *
     * @param {any} resource
     */
    const bytesHere = resource=>{
        const { layout } = backingOf(resource);
        return layout.blockEdge > 1 && !!layout.storage?.conversion;
    };

    /**
     * A copy of a texture's bytes by the processor.
     *
     * @param {any} destination @param {number} destinationSubresource
     * @param {{ x: number, y: number, z: number }} at
     * @param {any} source @param {number} sourceSubresource @param {Box | null} box
     */
    const copyHere = (destination, destinationSubresource, at, source, sourceSubresource, box)=>{
        const layout = backingOf(source).layout;
        /** @param {ReturnType<typeof subresourceBytes>} from */
        const copy = from=>copyRows(destination, destinationSubresource, at,
            { ...from, layout }, box);
        if (backingOf(source).readback)
        {
            // The bytes a frame under way brings the source come first.
            behindFrame(destination, source,
                ()=>copy(subresourceBytes(source, sourceSubresource)));
            return;
        }
        asLoss('a copy', ()=>{
            const from = subresourceBytes(source, sourceSubresource);
            if (!backingOf(destination).readback)
            {
                copy(from);
                return;
            }
            // Those of the destination do too, and the program may write the source meanwhile.
            const room = holds('d3d10/passing', from.bytes.length, true);
            putBytes(room.bytes, 0, from.bytes);
            behindFrame(destination, source, ()=>copy({ ...from, bytes: room.bytes }),
                room);
        });
    };

    /** @param {any} resource @param {number} start @param {number} end @param {Uint8Array} element */
    const clearedUnkept = (resource, start, end, element)=>asLoss(
        'a clear of an unordered access view', ()=>fillBytes(resource, start, end, element));

    /** @param {any} backing */
    const guestMappedSoon = backing=>Promise.resolve().then(()=>void guestMapped(backing, 0));

    return {
        /**
         * The storage a resource made shared keeps, for another device's
         * renderer to take as its object's own (`internal/sharing.js`).
         *
         * @param {any} resource
         */
        shareBacking(resource){
            return backingOf(resource);
        },

        /**
         * A resource opened over a share: its storage is the share's, bytes,
         * GPU texture and what the guest maps alike.
         *
         * @param {any} resource @param {any} backing
         */
        adoptBacking(resource, backing){
            backings.set(resource, backing);
            this.retain(resource, resource);
        },

        /**
         * `holder` keeps the resource's GPU objects alive until it lets go (`letGo`).
         *
         * @param {any} resource @param {object} holder
         */
        retain(resource, holder){
            const backing = backings.get(resource);
            if (backing && !holders.has(holder))
            {
                holders.add(holder);
                backing.holders++;
            }
        },

        /** @param {any} resource @param {object} holder */
        letGo(resource, holder){
            if (!holders.delete(holder))
            {
                return;
            }
            leave({ backing: backings.get(resource) });
            const counter = counterBuffers.get(holder);
            if (counter)
            {
                counterBuffers.delete(holder);
                leave({ buffer: counter });
            }
        },

        /**
         * The device is gone: what it holds itself on the GPU goes back once
         * what it queued is submitted; what it recorded and did not is dropped.
         */
        dispose(){
            if (backend)
            {
                chain = chain.then(()=>backend.giveBack());
            }
        },

        /**
         * The program's last reference to a resource is gone: its guest
         * memory goes back. A view still holding it keeps what the GPU has;
         * one that hands it out again (GetResource) maps it into new memory.
         *
         * @param {any} resource
         */
        resourceReleased(resource){
            const backing = backings.get(resource);
            if (backing?.guest)
            {
                for (const storage of backing.guest.storages)
                {
                    services.guest?.free?.(storage.base);
                }
                backing.guest = null;
                backing.lent = false;
                backing.guestReleased = true;
                // Where it lay went; the device that draws has what it held.
                resource.playedHolds ||= services.side !== undefined
                    && resource.desc.Usage === D3D10_USAGE.STAGING;
            }
        },

        /**
         * Where a resource keeps the bytes a map hands out in guest memory.
         *
         * @param {any} resource
         * @returns {{ base: number, length: number } | null}
         */
        guestOf(resource){
            return backings.get(resource)?.guest ?? null;
        },

        /**
         * @param {any} resource
         * @param {SubresourceData[] | null} initialData
         */
        resourceCreated(resource, initialData){
            const backing = backingOf(resource, initialData !== null);
            if (resource.refCount > 0)
            {
                this.retain(resource, resource);
            }
            // What a program maps has its bytes from the start, or is not made. The rest may never
            // be looked at: a render target's stay with the GPU.
            if (mappable(resource) && !backing.inGuest)
            {
                void backing.bytes;
            }
            if (!initialData)
            {
                return;
            }
            const levels = resource.desc.MipLevels ?? 1;
            const slices = backing.layout.slices;
            for (let index = 0; index < levels * slices && index < initialData.length; index++)
            {
                const source = initialData[index];
                if (!source || !source.pSysMem)
                {
                    continue;
                }
                if (backing.lent && services.side === 'played')
                {
                    // Where the program's device put them.
                    continue;
                }
                if (backing.inGuest)
                {
                    const { slice } = subresourceOf(resource, index);
                    const geometry = backing.layout.levels[index % levels];
                    const pitch = source.SysMemPitch || geometry.rowPitch;
                    guestGiven(backing, slice * backing.layout.sliceBytes + geometry.offset,
                        geometry, source.pSysMem, pitch,
                        source.SysMemSlicePitch || pitch * geometry.rows);
                    if (!backing.unkept || !backing.texture)
                    {
                        continue;
                    }
                }
                if (backing.unkept && resource.dimension === D3D10_RESOURCE_DIMENSION.BUFFER)
                {
                    sendBytes(resource, 0, source.pSysMem, 0, resource.desc.ByteWidth, true);
                    continue;
                }
                if (backing.unkept)
                {
                    const { rowPitch, rows } = backing.layout.levels[index % levels];
                    const pitch = source.SysMemPitch || rowPitch;
                    sendPassing(resource, index, null, source.pSysMem, pitch,
                        source.SysMemSlicePitch || pitch * rows);
                    continue;
                }
                const held = subresourceBytes(resource, index);
                const geometry = held.level;
                const pitch = source.SysMemPitch || held.rowPitch;
                const slicePitch = source.SysMemSlicePitch || pitch * geometry.rows;
                for (let z = 0; z < geometry.depth; z++)
                {
                    putRows(held.bytes, z * held.depthPitch, held.rowPitch, source.pSysMem,
                        z * slicePitch, pitch, held.rowPitch, geometry.rows);
                }
                upload(resource, index, LockFlags.DISCARD);
            }
        },

        /**
         * @param {any} resource
         * @param {number} subresource
         * @returns {{ data: Uint8Array | null, rowPitch: number, depthPitch: number,
         *     address?: number, bytes?: number } | null}
         *     none where there is no room for its bytes
         */
        map(resource, subresource){
            const backing = backingOf(resource);
            if (backing.inGuest)
            {
                return mapInGuest(resource, backing, subresource);
            }
            if (!hasBytes(resource, 'Map'))
            {
                return null;
            }
            if (backing.guestReleased && !backing.guest)
            {
                backing.guest = guestStorageOf(resource.desc, backing.size);
                backing.hostNewer = backing.guest !== null;
            }
            const geometry = levelOf(resource, subresource);
            MAPPED.rowPitch = geometry.rowPitch;
            MAPPED.depthPitch = geometry.depthPitch;
            // A buffer's bytes are asked for by their address where the program has them: a view
            // of them is an object at each of a frame's maps.
            MAPPED.data = backing.guest && !backing.texture && !backing.lent ? null
                : subresourceBytes(resource, subresource).bytes;
            MAPPED.address = backing.guest
                ? guestMapped(backing, startOf(resource, subresource)) : undefined;
            MAPPED.bytes = lengthOf(resource, subresource);
            return MAPPED;
        },

        /**
         * @param {any} resource
         * @param {number} subresource
         * @param {boolean} discard   The program gave the old contents up.
         * @param {boolean} noOverwrite  The program promises it touched nothing in flight.
         */
        unmap(resource, subresource, discard, noOverwrite){
            const flags = discard ? LockFlags.DISCARD
                : noOverwrite ? LockFlags.NOOVERWRITE : LockFlags.NONE;
            const backing = backingOf(resource);
            if (!backing.guest)
            {
                upload(resource, subresource, flags);
                return;
            }
            if (backing.inGuest)
            {
                unmapInGuest(resource, backing, subresource);
                return;
            }
            if (!hasBytes(resource, 'Unmap'))
            {
                return;
            }
            if (backing.shared)
            {
                takeWritten(backing, flags);
                return;
            }
            const geometry = levelOf(resource, subresource);
            const changed = guestWritten(backing, startOf(resource, subresource),
                geometry.depthPitch * geometry.depth);
            if (changed)
            {
                upload(resource, subresource, flags, null,
                    resource.dimension === D3D10_RESOURCE_DIMENSION.BUFFER ? changed : null, true);
            }
        },

        /**
         * Another storage for a guest-backed buffer, which the guest's map
         * may move it onto for a DISCARD (`seam/d3d10-inguest.js`).
         *
         * @param {any} resource
         * @returns {number} its address, or 0 for none
         */
        addStorage(resource){
            const backing = backingOf(resource);
            // Only with a watch: an unmap from a storage the buffer moved onto
            // sends the pages written there, and the GPU keeps the rest as a
            // DISCARD's rename carries it. Without one it would send all of a
            // storage that holds only what was written since the move.
            const storage = backing.guest?.tracked ? storageOf(backing.guest.length) : null;
            if (!storage)
            {
                return 0;
            }
            backing.guest.storages.push(storage);
            return storage.base;
        },

        /**
         * An unmap the guest made of a buffer on one of its storages: the
         * buffer is on that storage from here on, and what the program wrote
         * there goes to the GPU as an unmap's would.
         *
         * @param {any} resource
         * @param {number} base  the storage
         * @param {boolean} discard @param {boolean} noOverwrite
         */
        unmapStorage(resource, base, discard, noOverwrite){
            const backing = backingOf(resource);
            const storages = backing.guest?.storages ?? NO_VIEWS;
            let index = 0;
            while (index < storages.length && storages[index].base !== base)
            {
                index++;
            }
            const storage = storages[index];
            if (!storage)
            {
                return;
            }
            backing.guest.base = storage.base;
            backing.guest.tracked = storage.tracked;
            this.unmap(resource, 0, discard, noOverwrite);
        },

        /**
         * @param {any} resource
         * @param {number} subresource
         * @param {Box | null} box
         * @param {import('../internal/guest-span.js').ByteData} data
         * @param {number} rowPitch
         * @param {number} depthPitch
         */
        updateSubresource(resource, subresource, box, data, rowPitch, depthPitch){
            const backing = backingOf(resource);
            // A ring's bytes go on from where they lie in it.
            const part = data instanceof ByteWindow;
            const lies = part ? data.source : data;
            const from = part ? data.from : 0;
            const mapped = backing.guest && (backing.inGuest || backing.shared);
            if (mapped || backing.unkept)
            {
                try
                {
                    if (mapped)
                    {
                        writeMapped(backing, spanOf(data), rowPitch);
                    }
                    else if (resource.dimension === D3D10_RESOURCE_DIMENSION.BUFFER)
                    {
                        const left = box ? box.left : 0;
                        sendBytes(resource, left, lies, from,
                            (box ? box.right : resource.desc.ByteWidth) - left);
                    }
                    else
                    {
                        sendPassing(resource, subresource, box, spanOf(data), rowPitch,
                            depthPitch);
                    }
                }
                catch (e){
                    lostToRoom(mapped ? 'a write mapped on a deferred context'
                        : 'UpdateSubresource', e);
                }
                return;
            }
            if (!hasBytes(resource, 'UpdateSubresource'))
            {
                return;
            }
            const buffer = resource.dimension === D3D10_RESOURCE_DIMENSION.BUFFER;
            const taken = buffer ? bytesUpdated(backing, box) : 0;
            if (buffer ? taken === 0 || !(backing.readback
                || besideGpu(resource, box ? box.left : 0, taken)) : !backing.readback)
            {
                updateHeld(resource, subresource, box, lies, from, rowPitch, depthPitch);
                return;
            }
            buffer ? updateBuffer(resource, box, lies, from)
                : updateTexture(resource, subresource, box, spanOf(data), 0, rowPitch, depthPitch);
        },

        /**
         * A copy out of what the GPU may have written is made by the GPU, in
         * its turn among the draws: into a texture it keeps, as a texture
         * copy; into a staging resource, as a read back once the frame that
         * holds it has been submitted, which a map of that resource waits
         * for. Anything else moves the host bytes the program wrote.
         *
         * @param {any} destination
         * @param {number} destinationSubresource
         * @param {{ x: number, y: number, z: number }} at
         * @param {any} source
         * @param {number} sourceSubresource
         * @param {Box | null} box
         */
        copySubresourceRegion(destination, destinationSubresource, at, source, sourceSubresource,
            box)
        {
            keepHere(backingOf(destination));
            noteCopied(source, sourceSubresource, box);
            if (playedCopy(destination, source))
            {
                return;
            }
            if (source.dimension === D3D10_RESOURCE_DIMENSION.BUFFER)
            {
                bufferCopy(destination, at.x, source, box);
                return;
            }
            if (backend && gpuWritten(source) && !bytesHere(source))
            {
                if (gpuCopy(destination, destinationSubresource, at, source, sourceSubresource,
                    box))
                {
                    return;
                }
                if (backingOf(source).unkept)
                {
                    carriedCopy(destination, destinationSubresource, at, source,
                        sourceSubresource, box);
                    return;
                }
                diverge('a copy out of a resource the GPU wrote that the GPU cannot copy or'
                    + ' read back moves the bytes the program last wrote, not what the GPU made');
            }
            copyHere(destination, destinationSubresource, at, source, sourceSubresource, box);
        },

        /**
         * @param {any} destination
         * @param {any} source
         */
        copyResource(destination, source){
            const from = backingOf(source);
            const to = backingOf(destination);
            const count = (source.desc.MipLevels ?? 1) * from.layout.slices;
            keepHere(to);
            for (let index = 0; index < count; index++)
            {
                noteCopied(source, index, null);
            }
            if (playedCopy(destination, source))
            {
                return;
            }
            if (to.unkept || from.unkept || from.lent || from.readback || to.readback
                || (backend && gpuWritten(source)))
            {
                for (let index = 0; index < count; index++)
                {
                    this.copySubresourceRegion(destination, index, { x: 0, y: 0, z: 0 },
                        source, index, null);
                }
                return;
            }
            if (!hasBytes(source, 'a copy') || !hasBytes(destination, 'a copy'))
            {
                return;
            }
            to.bytes.set(from.bytes.subarray(0, Math.min(from.size, to.size)));
            for (let index = 0; index < count; index++)
            {
                upload(destination, index);
            }
        },

        /**
         * A box filter down the chain, on the host, for the formats whose texels
         * are four bytes of eight bits each.
         *
         * @param {any} resource
         * @param {{ mip: number, levels: number, first: number, count: number } | null}
         *     [range]  the view's levels and slices; the whole resource for none
         * @returns {boolean} whether the levels were generated
         */
        generateMips(resource, range = null){
            const backing = backingOf(resource);
            // The view's levels and slices: from its most detailed level down.
            const span = range ?? { mip: 0, levels: backing.layout.levels.length, first: 0,
                count: backing.layout.slices };
            const format = backing.layout.format ?? '';
            if (backend && backing.texture && gpuWritten(resource)
                && MIPS_GENERATED.test(format) && backing.sampleCount === 1)
            {
                recordMips(resource, backing, span);
                return true;
            }
            if (backing.layout.texelBytes !== 4 || backing.layout.storage?.conversion
                || !(format.startsWith('rgba8') || format.startsWith('bgra8')))
            {
                diverge(`GenerateMips on a ${backing.layout.format} texture is not generated:`
                    + ' only eight-bit four-channel formats are filtered');
                return false;
            }
            // What the host holds is what the GPU holds until a draw or a copy
            // there has written the resource.
            if (gpuWritten(resource) && backing.gpuDirty)
            {
                diverge('GenerateMips filters the bytes the program last wrote into level zero,'
                    + ' not what the GPU drew there');
            }
            if (!hasBytes(resource, 'GenerateMips'))
            {
                return false;
            }
            for (let slice = span.first; slice < span.first + span.count; slice++)
            {
                for (let level = span.mip + 1; level < span.mip + span.levels; level++)
                {
                    const first = slice * resource.desc.MipLevels;
                    const upper = subresourceBytes(resource, first + level - 1);
                    const lower = subresourceBytes(resource, first + level);
                    // A volume's level halves its depth as well: a 2x2x2 box.
                    const deep = (upper.level.depth ?? 1) > 1;
                    const corners = deep
                        ? [0, 1].flatMap(dz=>[[0, 0, dz], [1, 0, dz], [0, 1, dz], [1, 1, dz]])
                        : [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0]];
                    for (let z = 0; z < (lower.level.depth ?? 1); z++)
                    {
                        for (let y = 0; y < lower.level.height; y++)
                        {
                            for (let x = 0; x < lower.level.width; x++)
                            {
                                for (let channel = 0; channel < 4; channel++)
                                {
                                    let sum = 0;
                                    for (const [dx, dy, dz] of corners)
                                    {
                                        const sx = Math.min(upper.level.width - 1, x * 2 + dx);
                                        const sy = Math.min(upper.level.height - 1, y * 2 + dy);
                                        const sz = Math.min((upper.level.depth ?? 1) - 1,
                                            z * 2 + dz);
                                        sum += upper.bytes[sz * upper.depthPitch
                                            + sy * upper.rowPitch + sx * 4 + channel];
                                    }
                                    lower.bytes[z * lower.depthPitch + y * lower.rowPitch + x * 4
                                        + channel] = Math.floor((sum + corners.length / 2)
                                        / corners.length);
                                }
                            }
                        }
                    }
                    upload(resource, slice * resource.desc.MipLevels + level);
                }
            }
            return true;
        },

        /**
         * @param {any} view a render target view
         * @param {ArrayLike<number>} color
         */
        clearRenderTargetView(view, color){
            if (!backend)
            {
                return;
            }
            dumpLines?.push(`clear ${dumpView(view)} colour=${Array.from(color).join(',')}`);
            // A clear writes every texel of every slice the view names.
            const count = view?.range?.count ?? 1;
            for (let layer = 0; layer < count; layer++)
            {
                CLEARED[layer] = targetAtLayer(view, layer);
            }
            // Each target's twin was asked for as one drawn into: a clear needs nothing carried in.
            forgetTwins();
            for (let layer = 0; layer < count; layer++)
            {
                const target = CLEARED[layer];
                if (target?.twin)
                {
                    twinUses.add(target.backing, target.twin, { mip: target.mipLevel,
                        levels: 1, first: target.layer, count: 1 }, true, true);
                }
            }
            if (CLEARED[0])
            {
                syncTwins(false);
                counters.clears++;
                for (let layer = 0; layer < count; layer++)
                {
                    clearTarget(CLEARED[layer], color);
                }
                syncTwins(true);
            }
            else
            {
                counters.skipped.noTarget++;
            }
            CLEARED.fill(null, 0, count);
            forgetTwins();
        },

        /**
         * @param {any} view a depth stencil view
         * @param {number} flags
         * @param {number} depth
         * @param {number} stencil
         */
        clearDepthStencilView(view, flags, depth, stencil){
            if (!backend)
            {
                return;
            }
            const target = targetOf(view);
            if (!target)
            {
                counters.skipped.noTarget++;
                return;
            }
            counters.clears++;
            wroteOnGpu(target.backing);
            record(drawRecords.takeDepthClear().of(target, flags, depth, stencil));
        },

        /**
         * Whether the GPU may have written a buffer's bytes since the host's:
         * an indirect call's arguments then come from the GPU's copy.
         *
         * @param {any} resource
         */
        gpuArguments(resource){
            // WebGPU takes them only out of a buffer made for them, or refuses the whole frame.
            return !!backend && gpuWritten(resource) && !!backingOf(resource).gpu
                && holdsArguments(resource);
        },

        /**
         * The bytes the device keeps of a buffer, as the processor last made
         * them: what an indirect call's arguments are read from.
         *
         * @param {any} resource
         * @returns {Uint8Array | null}  null where they are not here: said where it draws
         */
        bufferBytes(resource){
            const backing = backingOf(resource);
            if (backing.unkept || (backing.gpu && gpuWritten(resource)))
            {
                if (backend)
                {
                    lose('an indirect call does nothing: its arguments are in a buffer made'
                        + ' without DRAWINDIRECT_ARGS, whose bytes only the GPU has');
                }
                return null;
            }
            if (backing.guest && backing.shared && hasBytes(resource, 'an indirect call'))
            {
                takeWritten(backing, LockFlags.NOOVERWRITE);
            }
            else if (backing.guest && !backing.inGuest)
            {
                guestWritten(backing, 0, backing.size);
            }
            return !backing.inGuest && hasBytes(resource, 'an indirect call') ? backing.bytes
                : null;
        },

        /**
         * A compute shader's run over a grid of groups, or over the grid a
         * buffer holds at an offset, which the GPU reads.
         *
         * @param {PipelineSnapshot} pipeline
         * @param {{ x: number, y: number, z: number } | { buffer: any, offset: number }} groups
         */
        dispatch(pipeline, groups){
            if (!backend)
            {
                return;
            }
            dumpLines?.push(`dispatch ${dumpName(pipeline.stages.cs.shader, 'cs')}`
                + ` groups=${Array.isArray(groups) ? groups.join('x') : 'indirect'}`);
            const shader = pipeline.stages.cs.shader;
            if (!shader)
            {
                counters.skipped.noShader++;
                return;
            }
            const written = pipeline.computeViews ?? NO_VIEWS;
            const formats = uavFormatsOf(written);
            const key = Object.entries(formats).map(entry=>entry.join(':')).join(',');
            const { linked } = computeOf(shader, formats, key);
            writes = new Set();
            reads.clear();
            forgetTwins();
            const entries = bindingsFor(pipeline.stages.cs, linked.entries, written);
            const indirect = 'buffer' in groups ? backingOf(groups.buffer) : null;
            indirect?.gpu.markRead();
            counters.dispatches++;
            const uses = heldTwins();
            record({
                kind: 'dispatch',
                what: 'a dispatch was skipped',
                ids: [...writes, ...reads.all()],
                pipeline: computePipelineFor(`cs:${idOf(shader)}|${key}`, linked.text,
                    linked.entries, `d3d10:cs#${idOf(shader)}`, linked.unsupported),
                entries,
                grid: indirect
                    ? { buffer: indirect.gpu.gpu, offset: /** @type {any} */ (groups).offset }
                    : gridOf(/** @type {any} */ (groups)),
            });
            giveTwins(uses);
        },

        /**
         * A clear of everything an unordered-access view reaches, in its
         * turn: a buffer's elements written as the bytes the clear makes of
         * the values, a texture's by a dispatch over it.
         *
         * @param {any} view an unordered-access view
         * @param {number[]} values @param {boolean} float
         */
        clearUnorderedAccessView(view, values, float){
            const resource = view.resource;
            const backing = backingOf(resource);
            const desc = stateDesc(view);
            const onHost = view.dimensionName === 'BUFFER' ? !!backend && !backing.unkept
                : !backing.texture;
            if (onHost && !hasBytes(resource, 'a clear of an unordered access view'))
            {
                return;
            }
            if (view.dimensionName !== 'BUFFER' && !backing.texture)
            {
                // A texture the GPU cannot keep lives in its bytes alone, so
                // that is where it is cleared (test_clear_image_unordered_access_view).
                const element = clearElement(desc.Format, values, float);
                if (element && element.length === backing.layout.texelBytes)
                {
                    clearHeld(resource, view.range, element);
                }
                else
                {
                    diverge(`a ${float ? 'Float' : 'Uint'} clear of a texture view in format`
                        + ` ${desc.Format} writes nothing`);
                }
                return;
            }
            if (!backend)
            {
                return;
            }
            if (view.dimensionName === 'BUFFER')
            {
                const words = (desc.Flags & D3D11_BUFFER_UAV_FLAG.RAW) !== 0
                    || desc.Format === DXGI_FORMAT.UNKNOWN;
                const element = words
                    ? float ? null : new Uint8Array(new Uint32Array([values[0] >>> 0]).buffer)
                    : clearElement(desc.Format, values, float);
                if (!element)
                {
                    diverge(`a ${float ? 'Float' : 'Uint'} clear of a buffer view in format`
                        + ` ${desc.Format} writes nothing`);
                    return;
                }
                const start = desc.FirstElement * desc.elementBytes;
                const end = start + desc.NumElements * desc.elementBytes;
                if (backing.unkept)
                {
                    clearedUnkept(resource, start, end, element);
                    return;
                }
                for (let at = start; at < end; at += element.length)
                {
                    backing.bytes.set(element.subarray(0, Math.min(element.length, end - at)), at);
                }
                upload(resource, 0, LockFlags.NONE, null, { start, end });
                return;
            }
            const texel = clearTexel(desc.Format, values, float);
            if (texel && backing.texture && !backing.storable && backing.drawable
                && resource.dimension !== D3D10_RESOURCE_DIMENSION.TEXTURE3D)
            {
                // Cleared as a render target is: each slice by a pass's clear,
                // the value as the texel's floats or integers.
                const type = channelsOf(desc.Format)?.type;
                const integer = type === 'UINT' || type === 'SINT';
                const colour = [...texel].map(bits=>(integer ? bits | 0
                    : new Float32Array(new Uint32Array([bits]).buffer)[0]));
                for (let layer = view.range.first; layer < view.range.first + view.range.count;
                    layer++)
                {
                    throughTwins(()=>{
                        const target = layerTarget(resource, desc, view.range.mip, layer);
                        if (target?.twin)
                        {
                            twinUses.add(backing, target.twin, { mip: view.range.mip, levels: 1,
                                first: layer, count: 1 }, true, true);
                        }
                        return target;
                    }, target=>{
                        if (target)
                        {
                            wroteOnGpu(backing);
                            record({ kind: 'clear', target, color: colour });
                        }
                    });
                }
                return;
            }
            // Neither stored into nor drawn into here: the texel's bytes copied
            // into each slice, in their turn.
            const element = clearElement(desc.Format, values, float);
            if (element && backing.texture && !backing.storable
                && !backing.layout.storage?.conversion
                && element.length === TEXEL_BYTES[backing.layout.format])
            {
                const level = backing.layout.levels[view.range.mip];
                const bytesPerRow = roundUp(level.width * element.length, 256);
                const size = bytesPerRow * level.height;
                const staged = backend.createDynamicBuffer({ label: 'd3d10:uav-clear-texels',
                    size, usage: BufferUsage.COPY_SRC | BufferUsage.COPY_DST, keep: false });
                const lock = staged.lock(0, size, LockFlags.DISCARD);
                for (let row = 0; row < level.height; row++)
                {
                    for (let x = 0; x < level.width; x++)
                    {
                        lock.data.set(element, row * bytesPerRow + x * element.length);
                    }
                }
                staged.unlock(lock);
                staged.markRead();
                wroteOnGpu(backing);
                const last = view.range.first + view.range.count - 1;
                for (let layer = view.range.first; layer <= last; layer++)
                {
                    record({ kind: 'copyBufferToTexture', ids: [backing.id],
                        source: { buffer: staged.gpu, bytesPerRow, rowsPerImage: level.height },
                        destination: { texture: backing.texture, mipLevel: view.range.mip,
                            origin: { x: 0, y: 0, z: layer } },
                        size: { width: level.width, height: level.height, depthOrArrayLayers: 1 },
                        ...(layer === last ? { release: staged } : {}) });
                }
                return;
            }
            if (!texel || !backing.texture || !clearStorage(view, resource, backing, texel))
            {
                diverge(`a ${float ? 'Float' : 'Uint'} clear of a texture view in format`
                    + ` ${desc.Format} writes nothing`);
            }
        },

        /**
         * An append or counter view's hidden count, copied by the GPU into a
         * buffer at an offset.
         *
         * @param {any} destination @param {number} offset @param {any} view
         */
        copyStructureCount(destination, offset, view){
            keepHere(backingOf(destination));
            if (!backend)
            {
                return;
            }
            // The count is a buffer of one word on the GPU, copied as any
            // buffer the GPU wrote is: into a buffer it keeps, or read back
            // into a staging one.
            const counted = { gpu: { gpu: counterOf(view), markRead(){} } };
            const room = Math.min(4, backingOf(destination).size - offset);
            if (room > 0
                && !gpuBufferCopy(destination, backingOf(destination), offset, counted, 0, room))
            {
                diverge('a structure count copied to an unaligned offset is not copied');
                return;
            }
            // The most the count may be, where it went: what sizes the passes
            // before an indirect draw through a geometry shader (`geometry.js`).
            const into = backingOf(destination);
            (into.counted ??= new Map()).set(offset, stateDesc(view).NumElements ?? 0);
        },

        /**
         * @param {PipelineSnapshot} pipeline
         * @param {{ vertexCount: number, startVertex: number, instanceCount?: number,
         *           indexCount?: number, startIndex?: number, baseVertex?: number,
         *           startInstance?: number, indirect?: { buffer: any, offset: number },
         *           auto?: { gpu: any, offset: number } }} draw  `auto`: the arguments
         *     `DrawAuto` counted on the GPU
         */
        draw(pipeline, draw){
            if (!backend)
            {
                return;
            }
            if (draw.indexCount !== undefined && pipeline.indexOffset
                % (INDEX_FORMAT[pipeline.indexFormat] === 'uint32' ? 4 : 2) !== 0)
            {
                // Direct3D's rule, which its debug layer says and the API answers nothing for.
                lose(`a draw's indices begin at byte ${pipeline.indexOffset}, inside an index of`
                    + ` ${INDEX_FORMAT[pipeline.indexFormat]}`);
                counters.skipped.stage++;
                return;
            }
            // A draw through a geometry shader whose passes' buffers would not
            // hold it is drawn as pieces that each fit, one after the other.
            if (pipeline.stages.gs?.shader && !pipeline.stages.gs.shader.passThrough)
            {
                const parts = geometryOf().pieces(pipeline, draw);
                if (parts !== null)
                {
                    for (const part of parts)
                    {
                        this.draw(pipeline, part);
                    }
                    return;
                }
            }
            if (dumpLines)
            {
                const viewport = pipeline.viewports?.[0];
                const { vs, gs, ps } = pipeline.stages;
                const count = draw.indexCount !== undefined ? `indexed ${draw.indexCount}`
                    : draw.vertexCount ?? 'auto';
                dumpShader(vs?.shader, 'vs');
                dumpShader(gs?.shader, 'gs');
                dumpShader(ps?.shader, 'ps');
                dumpLines.push(`draw ${count} x${draw.instanceCount ?? 1}`
                    + ` topology=${pipeline.topology} vs=${dumpName(vs?.shader, 'vs')}`
                    + ` gs=${dumpName(gs?.shader, 'gs')} ps=${dumpName(ps?.shader, 'ps')}`
                    + ` rt=[${pipeline.renderTargets.map(dumpView).join(' ')
                        .replace(/( -)+$/, '')}]`
                    + ` ds=${dumpView(pipeline.depthStencilView)}`
                    + ` srv=[${(ps?.shaderResources ?? []).flatMap((/** @type {any} */ view,
                        /** @type {number} */ slot)=>(view ? [`${slot}:${dumpView(view)}`] : []))
                        .join(' ')}]`
                    + ` vp=${viewport ? `${viewport.TopLeftX},${viewport.TopLeftY}`
                        + `+${viewport.Width}x${viewport.Height}` : '-'}`
                    + ` blend=${pipeline.blendState ? blendTargetsOf(pipeline.blendState).targets
                        .slice(0, Math.max(1, pipeline.renderTargets.reduce(
                            (/** @type {number} */ bound, /** @type {any} */ view,
                                /** @type {number} */ slot)=>(view ? slot + 1 : bound), 0)))
                        .map((/** @type {any} */ target)=>`${target.BlendEnable
                            ? `${target.SrcBlend}/${target.DestBlend}/${target.BlendOp}`
                            + `,${target.SrcBlendAlpha}/${target.DestBlendAlpha}`
                            + `/${target.BlendOpAlpha}` : 'off'}:m${target.RenderTargetWriteMask}`)
                        .join(' ') + ` factor=${[...pipeline.blendFactor].join(',')}`
                        : 'default'}${dumpConstants(ps)}${dumpConstants(vs).replace(/ cb/g, ' vcb')}`
                    + dumpVertices(pipeline, draw.indexCount !== undefined ? draw.baseVertex ?? 0
                        : draw.startVertex ?? 0));
            }
            forgetTwins();
            // A geometry shader runs, and streams out, whether or not the draw
            // then rasterizes anything (`geometry.js`); a vertex shader's
            // bytecode made one to stream out draws as if none were bound.
            const geometryShader = pipeline.stages.gs?.shader ?? null;
            /** @type {any} */
            let geometry = null;
            if (geometryShader)
            {
                // After the tessellator the geometry shader takes what the
                // domain shader makes of each index it wrote (`geometry.js`).
                const tessellated = pipeline.stages.hs?.shader || pipeline.stages.ds?.shader
                    || pipeline.topology >= FIRST_PATCH_LIST
                    ? tessellationOf().prepare(pipeline, draw) : undefined;
                if (tessellated === null)
                {
                    counters.skipped.stage++;
                    return;
                }
                geometry = geometryOf().prepare(pipeline, draw, tessellated);
                syncTwins(false);
                if (geometry)
                {
                    tessellated?.commands.forEach(record);
                }
                for (let index = 0; index < (geometry?.count ?? 0); index++)
                {
                    record(geometry.commands[index]);
                }
                if (geometryShader.passThrough
                    ? geometryShader.rasterizedStream === SO_NO_RASTERIZED_STREAM
                    : !geometry?.drawn)
                {
                    return;
                }
            }
            const drawnGeometry = geometryShader && !geometryShader.passThrough
                ? geometry.drawn : null;
            // The stage before the rasterizer writes no position: there is
            // nothing to place, and Direct3D draws nothing - what a program
            // that streams out of a vertex shader's bytecode, its pixel shader
            // and depth off, does to have none (D3D10's way to turn the
            // rasterizer off). Its stream output has been made above.
            const rasterStage = drawnGeometry ? geometryShader
                : pipeline.stages.ds?.shader ?? pipeline.stages.vs.shader;
            const facts = rasterStage ? rasterFactsOf(rasterStage) : NO_FACTS;
            if (rasterStage && !facts.positioned)
            {
                counters.skipped.unpositioned++;
                if (pipeline.stages.ps?.shader)
                {
                    diverge('a draw whose vertices carry no SV_Position is not rasterized, its'
                        + ' pixel shader bound or not');
                }
                return;
            }
            // Primitives a shader sends to layers of array targets are drawn
            // once a layer, each keeping its own (`linkProgram`'s `layerPass`).
            const layers = facts.layered ? layersOf(pipeline) : 1;
            // And those it sends to viewports, once a viewport.
            const viewports = facts.routed ? Math.max(1, pipeline.viewports.length) : 1;
            for (let layer = 0; layer < layers; layer++)
            {
                for (let index = 0; index < viewports; index++)
                {
                    rasterize(pipeline, draw, geometry,
                        layers > 1 ? { index: layer, count: layers } : null,
                        facts.routed ? { index, count: viewports } : null);
                }
            }
        },

        /**
         * Replays what was recorded onto one frame and shows the back buffer.
         *
         * @param {any} backBuffer the swap chain's buffer zero
         * @returns {Promise<void>} settled when the frame has been submitted
         */
        present(backBuffer){
            if (!backend)
            {
                counters.frames++;
                return chain;
            }
            counters.frames++;
            shaderTexts.frameShown();
            if (dumpLines && liveDump)
            {
                dumpLines.push(`frame ${counters.frames - 1}: presents back buffer`
                    + ` ${dumpName(backBuffer, 't')}:${backingOf(backBuffer).layout.format}`);
                liveDump.dumpFrames--;
                if (liveDump.dumpFrames <= 0)
                {
                    liveDump.written?.(dumpLines, counters.frames - 1);
                }
            }
            dumpStarts();
            geometryPasses?.endFrame();
            const room = tessellation?.endFrame();
            if (room)
            {
                record(room);
            }
            const backing = backingOf(backBuffer);
            const own = backing.layout.format;
            const shown = CANVAS_FORMAT[own] ?? own;
            if (!backing.texture || (backing.sampleCount === 1 && shown === own))
            {
                return submit(backing.surface, services.frames?.recorded());
            }
            // A canvas takes no sRGB, ten-bit or multisampled frame: the back
            // buffer is resolved, copied or drawn into one it takes.
            touch(backing);
            const presented = presentedOf(backing, shown);
            if (backing.sampleCount === 1 && copyCompatible(own, shown))
            {
                record({
                    kind: 'copyTexture',
                    sourceId: backing.id,
                    destinationId: presented.id,
                    source: { texture: backing.texture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
                    destination: { texture: presented.texture, mipLevel: 0,
                        origin: { x: 0, y: 0, z: 0 } },
                    size: { width: backing.surface.width, height: backing.surface.height,
                        depthOrArrayLayers: 1 },
                });
            }
            else
            {
                recordBlit(backing, presented, 0, 0, own, presented.written);
            }
            return submit(presented.surface, services.frames?.recorded());
        },

        /**
         * The resolve of a multisampled subresource into a one-sample one,
         * in the format given, which both resources have to be viewable as.
         *
         * @param {any} destination
         * @param {number} destinationSubresource
         * @param {any} source
         * @param {number} sourceSubresource
         * @param {number} format  The DXGI format the samples are averaged in.
         */
        resolve(destination, destinationSubresource, source, sourceSubresource, format){
            if (!backend)
            {
                return;
            }
            void sourceSubresource;
            const from = backingOf(source);
            const to = backingOf(destination);
            if (!from.texture || !to.texture)
            {
                return;
            }
            const read = viewFormatOf(from.layout.storage, format, formatOptions);
            const written = viewFormatOf(to.layout.storage, format, formatOptions);
            if (!read.format || read.reinterpreted || written.reinterpreted
                || read.format !== written.format || !resolvable(read.format))
            {
                lose(`a resolve in format ${format} is not made: the GPU views the two`
                    + ` textures as ${read.format ?? read.aspect} and`
                    + ` ${written.format ?? written.aspect}`);
                return;
            }
            const { level, slice } = subresourceOf(destination, destinationSubresource);
            recordBlit(from, to, level, slice, read.format);
        },

        /**
         * A counter the draws recorded from now on count their samples into,
         * or null without a GPU to count them.
         *
         * @returns {OcclusionCounter | null}
         */
        /**
         * Stream-output buffers are bound: each given an offset is filled to
         * it from here on, among the GPU's work in its turn.
         *
         * @param {readonly any[]} buffers @param {readonly number[]} offsets
         */
        streamTargets(buffers, offsets){
            if (!backend)
            {
                return;
            }
            const command = geometryOf().bind(buffers, offsets);
            if (command)
            {
                record(command);
            }
        },

        /**
         * `DrawAuto`: a draw of the vertices stream output last left in the
         * buffer at the first vertex slot, counted on the GPU.
         *
         * @param {any} pipeline the device's state
         */
        drawAuto(pipeline){
            if (!backend)
            {
                return;
            }
            const buffer = pipeline.vertexBuffers[0] ?? null;
            const made = buffer && pipeline.vertexStrides[0]
                ? geometryOf().autoArgs(buffer, pipeline.vertexStrides[0],
                    pipeline.vertexOffsets[0] ?? 0)
                : null;
            if (!made)
            {
                return;
            }
            record(made.command);
            this.draw(pipeline, { vertexCount: 0, startVertex: 0, auto: made.args });
        },

        /**
         * A read-back of the streams' statistics where this is recorded, for a
         * stream-output query: its `words` once the frame holding it is back,
         * null without a GPU.
         *
         * @returns {{ words: Uint32Array | null, failed: boolean } | null}
         */
        streamStatistics(){
            if (!backend)
            {
                return null;
            }
            const made = geometryOf().statistics();
            record(made.command);
            return made.mark;
        },

        beginOcclusion(){
            if (!backend)
            {
                return null;
            }
            /** @type {OcclusionCounter} */
            const counter = {
                samples: 0, outstanding: 0, ended: false, settled: false, failed: false,
            };
            occluding.add(counter);
            return counter;
        },

        /** @param {OcclusionCounter} counter */
        endOcclusion(counter){
            occluding.delete(counter);
            counter.ended = true;
            settle(counter);
        },

        /**
         * Hands what has been recorded to the GPU without showing anything:
         * the next present starts from what is left, which is nothing.
         *
         * @returns {Promise<void>} settled when it has been submitted
         */
        flush(){
            if (!backend || recording.length === 0)
            {
                handedOver = recordedCount;
                return chain;
            }
            return submit(null);
        },

        /**
         * Whether a map would wait for a copy out of the subresource that is not made yet.
         *
         * @param {any} resource @param {number} subresource
         */
        stillRead(resource, subresource){
            const backing = backings.get(resource);
            return backing?.lent === true && stillRead(backing,
                backing.guest.base + startOf(resource, subresource),
                lengthOf(resource, subresource));
        },

        /**
         * The read back a map of this resource has to wait for, sent to the
         * GPU if it has not been: null when there is none.
         *
         * @param {any} resource @param {number} [mapType]  the map that asks
         * @returns {Promise<void> | null}
         */
        pendingReadback(resource, mapType){
            const backing = backings.get(resource);
            const waiting = backing?.readback ?? null;
            if (!waiting)
            {
                // Bytes that came before this map: a played device's writes during a call go
                // nowhere, so these are written after it, and the program waits for them.
                return services.side === 'played' && backing?.hostNewer && backing.guest
                    && (mapType === D3D10_MAP.READ || mapType === D3D10_MAP.READ_WRITE
                        || resource.playedHolds)
                    ? guestMappedSoon(backing) : null;
            }
            if (waiting.sequence > handedOver)
            {
                this.flush();
            }
            return waiting.promise;
        },

        /**
         * The GPU's copy of a texture's first subresource read back into its
         * own host bytes, for a caller that hands those bytes to the
         * processor: sent to the GPU now, and settled when the bytes are
         * there. Null when the host bytes are already what the GPU holds, or
         * the texture is one that cannot be read back.
         *
         * @param {any} resource
         * @returns {Promise<void> | null}
         */
        readBack(resource){
            if (!backend || !gpuWritten(resource))
            {
                return null;
            }
            const backing = backingOf(resource);
            if (!backing.texture || !readable(backing))
            {
                return null;
            }
            touch(backing);
            const level = backing.layout.levels[0];
            const texel = programTexel(backing);
            /** @type {() => void} */
            let arrive = ()=>{};
            const arrived = new Promise(done=>{
                arrive = ()=>done(undefined);
            });
            let delivered = false;
            record({
                kind: 'readback',
                sourceId: backing.id,
                surface: {
                    texture: backing.texture, mipLevel: 0, layer: 0,
                    width: level.width, height: level.height,
                    bytesPerTexel: TEXEL_BYTES[backing.layout.storage.format],
                },
                deliver: asProgramTexels(backing, image=>{
                    if (delivered)
                    {
                        return;
                    }
                    delivered = true;
                    if (image && hasBytes(resource, 'a read back'))
                    {
                        const into = subresourceBytes(resource, 0);
                        for (let row = 0; row < level.height; row++)
                        {
                            const start = row * image.width * texel;
                            into.bytes.set(image.data.subarray(start, start + level.width * texel),
                                row * into.rowPitch);
                        }
                    }
                    else
                    {
                        diverge('a read back that did not arrive leaves the pixels a device'
                            + ' context is opened over as they were');
                    }
                    arrive();
                }),
            });
            this.flush();
            return arrived;
        },

        /** @returns {number} commands recorded so far */
        recorded: ()=>recordedCount,

        /** @returns {number} commands handed to the GPU so far */
        submitted: ()=>handedOver,

        idle: ()=>chain,

        /** @returns {any} */
        diagnostics(){
            const frameShown = lastFrame;
            // lastFrame is not enumerable: its commands hold live resources,
            // and a table posted to the page must not walk the device.
            return Object.defineProperty({
                frames: counters.frames,
                draws: counters.draws,
                clears: counters.clears,
                dispatches: counters.dispatches,
                skipped: { ...counters.skipped },
                failures: [...counters.failures],
                pipelines: pipelines?.stats().held ?? 0,
                recentPipelineKeys: [...recentKeys],
                replayMs: Math.round(counters.replayMs),
                pipelineWaitMs: Math.round(counters.pipelineWaitMs),
                shaders: backend?.shaderStats?.() ?? null,
                shaderTexts: shaderTexts.stats(),
                tessellation: tessellation ? tessellation.diagnostics() : null,
                geometry: geometryPasses ? geometryPasses.diagnostics() : null,
                held: heldBy.line(),
            }, 'lastFrame', { get: ()=>frameShown.all().map(withoutPromise) });
        },
    };

    /**
     * The recording so far, onto one backend frame in its turn.
     *
     * @param {any} surface  What the frame shows, or null for a flush.
     * @param {number} [ticket]  what the run counts a presented one by
     * @returns {Promise<void>}
     */
    function submit(surface, ticket = 0){
        const turn = turnFree ?? frameTurn();
        turnFree = turn.next;
        turn.next = null;
        const spare = turn.recorded;
        turn.recorded = recording;
        recording = spare;
        turn.surface = surface;
        turn.ticket = ticket;
        turn.upTo = recordedCount;
        turn.uniforms = laidUniforms;
        laidUniforms = null;
        laidIn++;
        turn.left = NO_VIEWS;
        // A frame that lets nothing go, or counts nothing, as most, leaves the list to the next.
        if (leaving.length > 0)
        {
            turn.left = leaving;
            leaving = [];
        }
        handedOver = recordedCount;
        turn.counting = null;
        if (recordingCounters.size > 0)
        {
            turn.counting = recordingCounters;
            recordingCounters = new Set();
        }
        turn.cut = backend.markPresent();
        replaying++;
        chain = chain.then(turn.play);
        return chain;
    }

    /** A frame on its way to the GPU, used again for one after it is over. */
    function frameTurn(){
        const turn = {
            recorded: new CommandList(),
            /** @type {any} */
            surface: null,
            /** The commands ever recorded up to its end. */
            upTo: 0,
            ticket: 0,
            /** The backend's cut it was queued as. */
            cut: 0,
            /** @type {any} */
            uniforms: null,
            /** What was let go of while it was recorded. @type {readonly any[]} */
            left: NO_VIEWS,
            /** @type {Set<OcclusionCounter> | null} */
            counting: null,
            /** @type {any} */
            next: null,
            began: 0,
            /** Its replay, and what follows: never refused. */
            play: ()=>played(turn),
            done: ()=>frameOver(turn, null),
            /** @param {any} failure */
            failed: failure=>frameOver(turn, failure ?? 'no reason given'),
        };
        return turn;
    }

    /** @typedef {ReturnType<typeof frameTurn>} FrameTurn */

    /**
     * Replays a frame at once where nothing of it is waited for, as in most.
     *
     * @param {FrameTurn} turn @returns {Promise<void> | void}
     */
    function played(turn){
        turn.began = performance.now();
        /** @type {Promise<void> | null} */
        let wait;
        try
        {
            const waited = pipelinesOf(turn.recorded);
            wait = waited ? replayAfter(waited, turn) : replay(turn);
        }
        catch (e){
            turn.failed(e);
            return undefined;
        }
        return wait ? wait.then(turn.done, turn.failed) : turn.done();
    }

    /** @param {Promise<void>} waited @param {FrameTurn} turn */
    async function replayAfter(waited, turn){
        await waited;
        counters.pipelineWaitMs += performance.now() - turn.began;
        await replay(turn);
    }

    /**
     * What a frame held goes back, whether it was drawn or lost.
     *
     * @param {FrameTurn} turn @param {any} failure  null where there was none
     */
    function frameOver(turn, failure){
        const { recorded, counting, uniforms, left } = turn;
        queued = turn.upTo;
        counters.replayMs += performance.now() - turn.began;
        try
        {
            if (failure !== null)
            {
                const why = String(failure.message || failure);
                counters.failures.push(why);
                divergence?.('Direct3D 10', `lost a frame: ${why}`, 'loss');
            }
            if (counting)
            {
                countedOver(counting, failure !== null);
            }
            // A read back that never arrived leaves the host bytes as they
            // were, rather than a map waiting for ever.
            for (let index = 0; index < recorded.length; index++)
            {
                recorded.at(index).deliver?.(null);
            }
        }
        catch (e){
            lose(`a frame's end: ${/** @type {any} */ (e)?.message ?? e}`);
        }
        finally
        {
            replaying--;
            uniforms?.release();
            settleLeft(left);
        }
        if (turn.ticket !== 0)
        {
            const { frames } = services;
            failure === null ? frames?.submitted(turn.ticket) : frames?.dropped(turn.ticket);
        }
        if (failure === null)
        {
            // The frame before it is nobody's any more: its draws go to the next.
            const before = lastFrame;
            drawRecords.give(before, lastShown);
            before.clear();
            lastFrame = recorded;
            lastShown = !!turn.surface;
            turn.recorded = before;
        }
        else
        {
            recorded.clear();
        }
        turn.surface = turn.uniforms = null;
        turn.left = NO_VIEWS;
        turn.counting = null;
        turn.next = turnFree;
        turnFree = turn;
    }

    /** Apart, as few frames count. @param {Set<OcclusionCounter>} counting @param {boolean} lost */
    function countedOver(counting, lost){
        for (const counter of counting)
        {
            counter.failed ||= lost;
            counter.outstanding--;
            settle(counter);
        }
    }

    /** Waits for pipelines, each kept as it came out. @param {Promise<any>[]} asked */
    async function settlePipelines(asked){
        const settled = await Promise.allSettled(asked);
        settled.forEach((one, index)=>settledPipelines.set(asked[index], one));
    }
    /**
     * The wait for a recording's pipelines that are not settled, null where all are.
     *
     * @param {CommandList} recorded
     */
    function pipelinesOf(recorded){
        /** @type {Set<Promise<any>> | null} */
        let waited = null;
        for (let index = 0; index < recorded.length; index++)
        {
            const { pipeline } = recorded.at(index);
            if (pipeline && !settledPipelines.has(pipeline))
            {
                (waited ??= new Set()).add(pipeline);
            }
        }
        return waited && settlePipelines([...waited]);
    }
    function closePass(){
        pass = null;
        passDepth = null;
    }

    /** Whether the pass open is over these targets. @param {any[]} targetList */
    function passIsOver(targetList){
        if (passSlots !== targetList.length)
        {
            return false;
        }
        for (let slot = 0; slot < targetList.length; slot++)
        {
            if (passTargets[slot] !== (targetList[slot]?.key ?? ''))
            {
                return false;
            }
        }
        return true;
    }

    /**
     * A pass over these colour targets, by slot, and this depth target;
     * the one open already when it is the same. A clear still waiting on
     * any of them is made by the pass's load.
     *
     * @param {any[]} targetList
     * @param {any} depth
     */
    function passFor(targetList, depth){
        return pass && passDepth === depth && passIsOver(targetList)
            ? pass : openPass(targetList, depth);
    }

    /** @param {any[]} targetList @param {any} depth @returns {any} */
    function openPass(targetList, depth){
        // A clear still waiting for a depth buffer this pass attaches
        // read-only is made first, by a pass of the depth buffer alone.
        const waiting = depth?.readOnly ? pendingClears.get(depth.key) : undefined;
        if (waiting?.target && !waiting.color && !waiting.target.readOnly)
        {
            closePass();
            passFor([], waiting.target);
            closePass();
        }
        PASS.begin(targetList.length, countingPass);
        for (let slot = 0; slot < targetList.length; slot++)
        {
            const entry = targetList[slot];
            const clear = entry ? pendingClears.get(entry.key) : undefined;
            PASS.put(slot, entry ? entry.surface : null, clear?.color ?? null);
            if (clear?.color)
            {
                pendingClears.delete(entry.key);
            }
        }
        const depthClear = depth ? pendingClears.get(depth.key) ?? null : null;
        if (depth)
        {
            pendingClears.delete(depth.key);
        }
        // A read-only aspect is attached as one, which WebGPU gives no
        // load or store: a clear still waiting for it cannot be made.
        const readOnlyDepth = depth ? (depth.readOnly & D3D11_DSV_FLAG.READ_ONLY_DEPTH) !== 0
            : false;
        const readOnlyStencil = depth
            ? (depth.readOnly & D3D11_DSV_FLAG.READ_ONLY_STENCIL) !== 0 : false;
        if (depthClear && ((readOnlyDepth && (depthClear.flags & D3D10_CLEAR.DEPTH))
            || (readOnlyStencil && (depthClear.flags & D3D10_CLEAR.STENCIL))))
        {
            lose('a clear of a depth buffer drawn through a read-only view is not made');
        }
        if (depth)
        {
            PASS.depth(depth.surface, depth.format.endsWith('stencil8'), readOnlyDepth,
                readOnlyStencil, depthClear);
        }
        pass = frame.beginPass(PASS);
        PASS.clear();
        passSlots = targetList.length;
        for (let slot = 0; slot < targetList.length; slot++)
        {
            passTargets[slot] = targetList[slot]?.key ?? '';
        }
        passDepth = depth;
        // What a new pass compares against, and blends by, until a draw
        // says otherwise.
        passStencil = 0;
        passBlend.fill(0);
        return pass;
    }

    /**
     * A clear still waiting for a pass on a texture a copy is about to
     * read or write happens first, in a pass of its own.
     *
     * @param {number} id  The backing's.
     */
    function settleClears(id){
        for (let index = 0; index < pendingClears.count;)
        {
            const clear = pendingClears.at(index);
            if (clear.target.key.startsWith(`${id}:`))
            {
                // A depth clear is made by a pass over the depth alone.
                closePass();
                passFor(clear.color ? [clear.target] : [], clear.color ? null : clear.target);
            }
            // The pass took it off, and the next is where it was.
            index += pendingClears.at(index) === clear ? 1 : 0;
        }
        closePass();
    }

    /**
     * A recording onto one frame of the backend, whose pipelines are all settled.
     *
     * @param {FrameTurn} turn
     * @returns {Promise<void> | null}  what the GPU has yet to answer, where something was asked
     */
    function replay({ recorded, surface, cut }){
        frame = backend.beginFrame({ cut });
        /** What waits for the frame's bytes. @type {{ read: any, command: any }[] | null} */
        let readers = null;
        countingPass = false;
        for (let index = 0; index < recorded.length && !countingPass; index++)
        {
            countingPass = !!recorded.at(index).occlusion;
        }
        /** @type {{ slot: number, counters: OcclusionCounter[], area: number }[] | null} */
        const counted = countingPass ? [] : null;
        /** @type {(() => Promise<number[]>) | null} */
        let readCounts = null;
        pass = passDepth = null;
        passSlots = 0;
        passStencil = 0;
        try
        {
            for (let position = 0; position < recorded.length; position++)
            {
                const command = recorded.at(position);
                if (command.kind === 'clear')
                {
                    closePass();
                    pendingClears.set(command);
                    continue;
                }
                if (command.kind === 'copyTexture')
                {
                    settleClears(command.sourceId);
                    settleClears(command.destinationId);
                    frame.copyTexture(command.source, command.destination, command.size);
                    continue;
                }
                if (command.kind === 'readback')
                {
                    settleClears(command.sourceId);
                    (readers ??= []).push({ read: frame.snapshot(command.surface), command });
                    continue;
                }
                if (command.kind === 'behind')
                {
                    (readers ??= []).push({ read: null, command });
                    continue;
                }
                if (command.kind === 'readbackBuffer')
                {
                    closePass();
                    (readers ??= []).push({ read: frame.copyOut(command.ranges), command });
                    continue;
                }
                if (command.kind === 'reinterpret')
                {
                    command.ids.forEach(settleClears);
                    frame.copyThroughBuffer(command.source, command.destination, command.size,
                        command.texelBytes);
                    continue;
                }
                if (command.kind === 'texelWords')
                {
                    command.ids.forEach(settleClears);
                    if (command.toBuffer)
                    {
                        frame.copyTextureToBuffer(command.texture, command.buffer, command.size);
                    }
                    else
                    {
                        frame.encodeCopy(command.buffer, command.texture, command.size);
                    }
                    continue;
                }
                if (command.kind === 'copyBufferToTexture')
                {
                    command.ids.forEach(settleClears);
                    frame.encodeCopy(command.source, command.destination, command.size);
                    continue;
                }
                if (command.kind === 'copyBuffer')
                {
                    closePass();
                    frame.copyBuffer(command.source, command.sourceOffset, command.destination,
                        command.destinationOffset, command.size);
                    continue;
                }
                if (command.kind === 'dispatch')
                {
                    command.ids.forEach(settleClears);
                    // The backend ends the open render pass for the compute
                    // one: the next draw opens another.
                    closePass();
                    const built = settledOf(command);
                    if (built.status === 'rejected')
                    {
                        counters.skipped[built.reason?.untranslatable ? 'untranslatable'
                            : 'pipeline']++;
                        lose(`${command.what}: ${built.reason && built.reason.message
                            || built.reason}`);
                        continue;
                    }
                    if (command.groups)
                    {
                        WORK.pipeline = built.value.gpu;
                        WORK.groups = workGroups(built.value.layouts, command.groups);
                        WORK.grid = command.grid;
                        WORK.label = command.label;
                        frame.dispatch(WORK);
                        continue;
                    }
                    frame.dispatch({ pipeline: built.value.gpu, layout: built.value.layout,
                        entries: command.entries, grid: command.grid, label: 'd3d10:cs' });
                    continue;
                }
                if (command.kind === 'depthWrite')
                {
                    command.ids.forEach(settleClears);
                    const built = settledOf(command);
                    if (built.status === 'rejected')
                    {
                        lose(`${command.what}: ${built.reason && built.reason.message
                            || built.reason}`);
                        continue;
                    }
                    const drawn = frame.beginPass({ targets: [], clearValues: [],
                        depthTarget: command.surface,
                        depthStencilAttachment: {
                            view: command.view, depthLoadOp: 'load', depthStoreOp: 'store',
                            ...(command.stencil ? { stencilLoadOp: 'clear', stencilStoreOp: 'store',
                                stencilClearValue: 0 } : {}),
                        } });
                    drawn.setPipeline(built.value.depth);
                    drawn.setBindings(0, built.value.layout, command.entries, 'd3d10:depth-write');
                    drawn.draw(3, 1, 0, 0);
                    if (built.value.bits.length > 0)
                    {
                        drawn.setStencilReference(0xff);
                        for (const pipeline of built.value.bits)
                        {
                            drawn.setPipeline(pipeline);
                            drawn.setBindings(0, built.value.layout, command.entries,
                                'd3d10:depth-write');
                            drawn.draw(3, 1, 0, 0);
                        }
                    }
                    closePass();
                    continue;
                }
                if (command.kind === 'blit')
                {
                    command.ids.forEach(settleClears);
                    const built = settledOf(command);
                    if (built.status === 'rejected')
                    {
                        lose(`${command.what}: ${built.reason && built.reason.message
                            || built.reason}`);
                        continue;
                    }
                    for (const step of command.steps)
                    {
                        const blitPass = frame.beginPass({ target: step.surface });
                        blitPass.setPipeline(built.value.gpu);
                        blitPass.setBindings(0, built.value.layout, step.entries,
                            step.surface.label);
                        blitPass.draw(3, 1, 0, step.surface.depthSlice ?? 0);
                    }
                    closePass();
                    continue;
                }
                if (command.kind === 'clearDepth')
                {
                    closePass();
                    pendingClears.setDepth(command);
                    continue;
                }
                // A texture the draw reads that a clear still waits on is
                // cleared first: the clear meets no pass of the draw's.
                for (let index = 0; index < command.reads.count; index++)
                {
                    if (clearWaits(command.reads.at(index)))
                    {
                        settleClears(command.reads.at(index));
                    }
                }
                const settled = settledOf(command);
                if (settled.status === 'rejected')
                {
                    counters.skipped[settled.reason?.untranslatable
                        ? 'untranslatable'
                        : 'pipeline']++;
                    lose(`a draw was skipped: ${settled.reason && settled.reason.message
                        || settled.reason}`);
                    continue;
                }
                const pipeline = settled.value;
                const current = passFor(command.targets, command.depth);
                current.setPipeline(pipeline.gpu);
                current.setViewport(command.viewport);
                if (command.scissor)
                {
                    current.setScissor(command.scissor);
                }
                for (let index = 0; index < pipeline.groupLayouts.length; index++)
                {
                    current.setBindings(index, pipeline.groupLayouts[index],
                        command.groups[index], STAGE_LABELS[index]);
                }
                if (passStencil !== command.stencilRef)
                {
                    current.setStencilReference(command.stencilRef);
                    passStencil = command.stencilRef;
                }
                const { blendFactor } = command;
                if (passBlend[0] !== blendFactor[0] || passBlend[1] !== blendFactor[1]
                    || passBlend[2] !== blendFactor[2] || passBlend[3] !== blendFactor[3])
                {
                    for (let channel = 0; channel < 4; channel++)
                    {
                        passBlend[channel] = blendFactor[channel];
                    }
                    BLEND.r = passBlend[0];
                    BLEND.g = passBlend[1];
                    BLEND.b = passBlend[2];
                    BLEND.a = passBlend[3];
                    current.setBlendConstant(BLEND);
                }
                for (let index = 0; index < pipeline.slots.length; index++)
                {
                    const slot = pipeline.slots[index];
                    const buffer = command.vertexBuffers[slot];
                    const instanced = pipeline.steps[index] === 'instance';
                    if (buffer)
                    {
                        // SV_InstanceID counts from zero whatever the first
                        // instance, where WebGPU's instance index counts from
                        // it: the per-instance streams start there instead.
                        const skipped = instanced ? command.startInstance * buffer.stride : 0;
                        current.setVertexBuffer(index, buffer.gpu, buffer.offset + skipped);
                        continue;
                    }
                    // A slot the layout reads and nothing is bound to reads
                    // zeros in Direct3D; WebGPU refuses the frame over a slot
                    // left empty, so zeros enough for every element the draw
                    // reads are bound there.
                    const stride = pipeline.strides[index] ?? 0;
                    const elements = instanced ? command.instanceCount
                        : command.indexCount === null ? command.startVertex + command.vertexCount
                            : 0;
                    current.setVertexBuffer(index,
                        zeroVertices(stride * elements + UNBOUND_ATTRIBUTE_BYTES), 0);
                }
                if (command.indexCount !== null)
                {
                    if (!command.indexBuffer)
                    {
                        lose('an indexed draw with no index buffer is skipped');
                        continue;
                    }
                    current.setIndexBuffer(command.indexBuffer.gpu, command.indexBuffer.format,
                        command.indexBuffer.offset);
                }
                const slot = command.occlusion ? current.beginOcclusionQuery() : null;
                if (command.indirect)
                {
                    current.drawIndirect(command.indirect.gpu, command.indirect.offset,
                        command.indexCount !== null);
                }
                else if (command.indexCount !== null)
                {
                    current.drawIndexed(command.indexCount, command.instanceCount,
                        command.startIndex, command.baseVertex, 0);
                }
                else
                {
                    current.draw(command.vertexCount, command.instanceCount,
                        command.startVertex, 0);
                }
                if (slot !== null)
                {
                    current.endOcclusionQuery();
                    counted?.push({ slot, counters: command.occlusion,
                        area: reachableArea(command.viewport, command.scissor ?? null) });
                }
                else if (command.occlusion)
                {
                    // Every slot of the frame's set is spent: this draw's
                    // samples go uncounted, and its queries cannot answer.
                    for (const counter of command.occlusion)
                    {
                        counter.failed = true;
                    }
                }
            }
            // A clear that met no draw still has to happen before the frame
            // is shown: a program that only clears expects to see the colour.
            for (let index = 0; index < pendingClears.count;)
            {
                const clear = pendingClears.at(index);
                if (clear.color && recorded.includes(clear))
                {
                    closePass();
                    passFor([clear.target], null);
                }
                index += pendingClears.at(index) === clear ? 1 : 0;
            }
            if (surface)
            {
                frame.present(surface);
            }
            if (countingPass)
            {
                readCounts = frame.occlusionResults();
            }
        }
        finally
        {
            // One object owns the encoder and one call releases it; a throw
            // above must not leave the frame open for every present after.
            frame.end();
            pass = passDepth = frame = null;
            for (let index = 0; index < recorded.length; index++)
            {
                const { release } = recorded.at(index);
                if (release)
                {
                    backend.releaseDynamicBuffer(release);
                }
            }
        }
        return readers || readCounts
            ? handOn(readers ?? NO_VIEWS, readCounts, counted ?? NO_VIEWS) : null;
    }

    /**
     * What a frame asked the GPU for, handed on as it comes.
     *
     * @param {readonly { read: (() => Promise<any>) | null, command: any }[]} readers
     * @param {(() => Promise<number[]>) | null} readCounts
     * @param {readonly { slot: number, counters: OcclusionCounter[], area: number }[]} counted
     */
    async function handOn(readers, readCounts, counted){
        for (const reader of readers)
        {
            reader.command.deliver(reader.read ? await reader.read() : true);
        }
        if (readCounts)
        {
            const values = await readCounts();
            for (const { slot, counters: into, area } of counted)
            {
                const answered = values[slot] ?? 0;
                const samples = passedSamples(answered, area);
                if (samples !== answered && !assumedCountReported)
                {
                    assumedCountReported = true;
                    diverge('an occlusion query counts every pixel its draws could cover:'
                        + ' the GPU said only that some sample passed, not how many');
                }
                for (const counter of into)
                {
                    counter.samples += samples;
                }
            }
        }
    }
}
