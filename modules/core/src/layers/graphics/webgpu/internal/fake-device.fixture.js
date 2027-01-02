/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { toHalf } from '../../../../system/floats.js';
import { noteBuffer, ownedBuffer } from '../../../../system/buffers.js';
import {
    bufferCopyRefusal, copyRefusal, mappedRefusal, writeRefusal,
} from './copy-rules.fixture.js';
import { PassRules, createStillFrames, goneRefusal } from './fake-device-still.fixture.js';
import { blockInfo } from './textures.js';

/** The fake GPU's own memory, named for a run whose buffers are listed (`system/buffers.js`). */
const FAKE_TEXTURE = { layer: 'graphics', purpose: 'fake GPU texture' };
const FAKE_BUFFER = { layer: 'graphics', purpose: 'fake GPU buffer' };
const FAKE_WRITE = { layer: 'graphics', purpose: 'fake GPU texture write' };

/** What gives a callback a task of its own: node's, or a page's. @type {(run: any) => unknown} */
const laterTask = globalThis.setImmediate ?? globalThis.setTimeout;

/**
 * A recording stand-in for a WebGPU device and queue.
 *
 * The backend takes its device injected precisely so this can exist: every
 * assertion about what reached the driver is made against the call log here,
 * with no browser and no adapter. It records; it does not simulate. Anything
 * that would need a real GPU to answer is not a question this double can be
 * asked -- which is also why no test may judge a frame by looking at it.
 *
 * The one thing it keeps is bytes: a buffer's, and every level and layer of
 * an eight-bit or a half-float colour texture's (a clear, its top level), as writes and copies
 * move them -- in queue order, so a copy encoded before a submit sees the
 * write the queue took in between. A draw puts nothing in a texture; what a draw would paint is the
 * reference rasteriser's to say.
 */

/** Bytes per pixel of the formats whose texels are kept, by name. */
const KEPT_FORMATS = /** @type {Record<string, number>} */ ({
    bgra8unorm: 4,
    rgba8unorm: 4,
    'bgra8unorm-srgb': 4,
    r16float: 2,
    rg16float: 4,
    rgba16float: 8,
    r32float: 4,
    rg32float: 8,
    rgba32float: 16,
    r8unorm: 1, rg8unorm: 2, r8snorm: 1, rg8snorm: 2, rgba8snorm: 4, 'rgba8unorm-srgb': 4,
    r8uint: 1, rg8uint: 2, rgba8uint: 4, r8sint: 1, rg8sint: 2, rgba8sint: 4, r16uint: 2,
    rg16uint: 4, rgba16uint: 8, r16sint: 2, rg16sint: 4, rgba16sint: 8, r32uint: 4, rg32uint: 8,
    rgba32uint: 16, r32sint: 4, rg32sint: 8, rgba32sint: 16, rgb10a2uint: 4, rgb9e5ufloat: 4,
});

/** A linear colour's channel as sRGB keeps it. @param {number} value */
const encoded = value=>(value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055);

/** GPUBufferUsage's two that let a program map a buffer. */
const MAP_READ = 1;
const MAP_WRITE = 2;

/** The channels a half-float format has, red first. @type {Record<string, number>} */
const HALF_CHANNELS = { r16float: 1, rg16float: 2, rgba16float: 4 };
/** The channels a 32-bit float format has, red first. @type {Record<string, number>} */
const FLOAT_CHANNELS = { r32float: 1, rg32float: 2, rgba32float: 4 };

/**
 * `bytes` filled with `pixel` over and over: the first pixel set, then what is
 * filled copied onto the rest, doubling. A pixel a call, a frame of a game
 * clearing its shadow maps and its HDR targets kept the fake's worker busy
 * for longer than the engine ran, and the engine waited on it.
 *
 * @param {Uint8Array} bytes @param {ArrayLike<number>} pixel
 */
export function fillWith(bytes, pixel){
    const length = bytes.length - bytes.length % pixel.length;
    if (length === 0)
    {
        return;
    }
    bytes.set(pixel, 0);
    for (let filled = pixel.length; filled < length; filled *= 2)
    {
        bytes.copyWithin(filled, 0, Math.min(filled, length - filled));
    }
}

/**
 * WebGPU's validation of what a renderer makes, kept here so that what a real
 * device refuses -- and with a pipeline refused, every frame it is set in --
 * a test refuses too. Each rule is one a program's Direct3D or OpenGL state
 * reached and lost frames on a GPU before this double knew it: a min or max
 * blend with factors not one, a stencil test over a format with no stencil,
 * a vertex format WebGPU has not, a target it does not render into.
 * From the WebGPU specification (vertex formats; texture format capabilities;
 * createRenderPipeline's validation) and its default limits.
 */
const VERTEX_FORMATS = new Set(['uint8', 'uint8x2', 'uint8x4', 'sint8', 'sint8x2', 'sint8x4',
    'unorm8', 'unorm8x2', 'unorm8x4', 'snorm8', 'snorm8x2', 'snorm8x4', 'uint16', 'uint16x2',
    'uint16x4', 'sint16', 'sint16x2', 'sint16x4', 'unorm16', 'unorm16x2', 'unorm16x4', 'snorm16',
    'snorm16x2', 'snorm16x4', 'float16', 'float16x2', 'float16x4', 'float32', 'float32x2',
    'float32x3', 'float32x4', 'uint32', 'uint32x2', 'uint32x3', 'uint32x4', 'sint32', 'sint32x2',
    'sint32x3', 'sint32x4', 'unorm10-10-10-2', 'unorm8x4-bgra']);

/** @param {string} format a vertex format @returns {number} its bytes */
const vertexBytes = format=>{
    if (format === 'unorm10-10-10-2' || format === 'unorm8x4-bgra')
    {
        return 4;
    }
    const [, bits, count] = /(\d+)(?:x(\d))?$/.exec(format) ?? [];
    return Number(bits) / 8 * Number(count ?? 1);
};

/** Colour formats core WebGPU renders into. */
const RENDERABLE = new Set(['r8unorm', 'r8uint', 'r8sint', 'rg8unorm', 'rg8uint', 'rg8sint',
    'rgba8unorm', 'rgba8unorm-srgb', 'rgba8uint', 'rgba8sint', 'bgra8unorm', 'bgra8unorm-srgb',
    'r16uint', 'r16sint', 'r16float', 'rg16uint', 'rg16sint', 'rg16float', 'rgba16uint',
    'rgba16sint', 'rgba16float', 'r32uint', 'r32sint', 'r32float', 'rg32uint', 'rg32sint',
    'rg32float', 'rgba32uint', 'rgba32sint', 'rgba32float', 'rgb10a2uint', 'rgb10a2unorm']);
/**
 * Those it renders into only with `texture-formats-tier1`, rg11b10ufloat with its own feature too.
 */
const TIER1_RENDERABLE = new Set(['r8snorm', 'rg8snorm', 'rgba8snorm', 'r16unorm', 'rg16unorm',
    'rgba16unorm', 'r16snorm', 'rg16snorm', 'rgba16snorm', 'rg11b10ufloat']);
/** Formats a device has only with `texture-formats-tier1`. */
const TIER1_FORMATS = new Set(['r16unorm', 'rg16unorm', 'rgba16unorm', 'r16snorm', 'rg16snorm',
    'rgba16snorm']);
/** Colour formats blended into: core, and the 32-bit floats with `float32-blendable`. */
const BLENDED = new Set(['r8unorm', 'rg8unorm', 'rgba8unorm', 'rgba8unorm-srgb', 'bgra8unorm',
    'bgra8unorm-srgb', 'r16float', 'rg16float', 'rgba16float', 'rgb10a2unorm']);
const TIER1_BLENDED = new Set(['r8snorm', 'rg8snorm', 'rgba8snorm', 'r16unorm', 'rg16unorm',
    'rgba16unorm', 'r16snorm', 'rg16snorm', 'rgba16snorm', 'rg11b10ufloat']);
const FLOAT32 = new Set(['r32float', 'rg32float', 'rgba32float']);
const STENCIL_FORMATS = new Set(['stencil8', 'depth24plus-stencil8', 'depth32float-stencil8']);
/** GPUTextureUsage.RENDER_ATTACHMENT. */
const RENDER_ATTACHMENT = 0x10;

/**
 * Why WebGPU refuses a colour format as a render target on a device with
 * `features`, or null.
 *
 * @param {string} format @param {Set<string>} features
 */
const unrenderable = (format, features)=>{
    if (RENDERABLE.has(format))
    {
        return null;
    }
    const tier1 = features.has('texture-formats-tier1');
    if (TIER1_RENDERABLE.has(format) && (tier1 || (format === 'rg11b10ufloat'
        && features.has('rg11b10ufloat-renderable'))))
    {
        return null;
    }
    return `${format} is not a renderable format on this device`;
};

/** WebGPU's default limits on a texture's size, what a device has unless made with more. */
export const DEFAULT_LIMITS = Object.freeze({ maxTextureDimension1D: 8192,
    maxTextureDimension2D: 8192, maxTextureDimension3D: 2048, maxTextureArrayLayers: 256 });

/**
 * Why a texture of this size is past a device's limits, or null.
 *
 * @param {string} dimension
 * @param {{ width: number, height: number, depthOrArrayLayers: number }} size
 * @param {Record<string, number>} limits
 */
function sizeRefusal(dimension, size, limits){
    const [largest, layers] = dimension === '1d'
        ? [limits.maxTextureDimension1D, 1]
        : dimension === '3d'
            ? [limits.maxTextureDimension3D, limits.maxTextureDimension3D]
            : [limits.maxTextureDimension2D, limits.maxTextureArrayLayers];
    if (Math.max(size.width, size.height) > largest || size.depthOrArrayLayers > layers)
    {
        return `${size.width}x${size.height}x${size.depthOrArrayLayers} (${dimension})`
            + ` exceeds the device's ${largest} a side and ${layers} layers`;
    }
    return null;
}

/**
 * A dictionary's members that were given, as WebGPU reads them at the call.
 *
 * @param {any} from @returns {any}
 */
const members = from=>{
    if (!from || typeof from !== 'object')
    {
        return from;
    }
    return Object.fromEntries(Object.entries(from).filter(([, value])=>value !== undefined));
};

/**
 * Why WebGPU refuses a texture descriptor, or null.
 *
 * @param {any} descriptor @param {Set<string>} features
 * @param {Record<string, number>} [limits]
 */
export function textureRefusal(descriptor, features, limits = DEFAULT_LIMITS){
    const { format } = descriptor;
    const size = Array.isArray(descriptor.size)
        ? { width: descriptor.size[0], height: descriptor.size[1] ?? 1,
            depthOrArrayLayers: descriptor.size[2] ?? 1 }
        : { height: 1, depthOrArrayLayers: 1, ...descriptor.size };
    const tooLarge = sizeRefusal(descriptor.dimension ?? '2d', size, limits);
    if (tooLarge)
    {
        return tooLarge;
    }
    if (TIER1_FORMATS.has(format) && !features.has('texture-formats-tier1'))
    {
        return `${format} needs texture-formats-tier1`;
    }
    if (((descriptor.usage ?? 0) & RENDER_ATTACHMENT) !== 0 && !/depth|stencil/.test(format))
    {
        return unrenderable(format, features);
    }
    return null;
}

/**
 * Why WebGPU refuses a render pipeline descriptor, or null.
 *
 * @param {any} descriptor @param {Set<string>} features
 */
export function pipelineRefusal(descriptor, features){
    const buffers = (descriptor.vertex?.buffers ?? []).filter(Boolean);
    if (buffers.length > 8)
    {
        return `${buffers.length} vertex buffers, past the limit of 8`;
    }
    let attributes = 0;
    for (const buffer of buffers)
    {
        const stride = buffer.arrayStride ?? 0;
        if (stride % 4 !== 0 || stride > 2048)
        {
            return `a vertex buffer stride of ${stride}`;
        }
        for (const attribute of buffer.attributes ?? [])
        {
            attributes++;
            if (!VERTEX_FORMATS.has(attribute.format))
            {
                return `vertex format ${attribute.format} does not exist`;
            }
            if (stride > 0 && attribute.offset + vertexBytes(attribute.format) > stride)
            {
                return `a ${attribute.format} at ${attribute.offset} past a stride of ${stride}`;
            }
        }
    }
    if (attributes > 16)
    {
        return `${attributes} vertex attributes, past the limit of 16`;
    }
    const targets = (descriptor.fragment?.targets ?? []).filter(Boolean);
    if (targets.length > 8)
    {
        return `${targets.length} colour targets, past the limit of 8`;
    }
    for (const target of targets)
    {
        const refused = unrenderable(target.format, features);
        if (refused)
        {
            return refused;
        }
        const blend = target.blend;
        if (!blend)
        {
            continue;
        }
        const blended = BLENDED.has(target.format)
            || (TIER1_BLENDED.has(target.format) && features.has('texture-formats-tier1'))
            || (FLOAT32.has(target.format) && features.has('float32-blendable'));
        if (!blended)
        {
            return `${target.format} is not blendable on this device`;
        }
        for (const part of [blend.color, blend.alpha])
        {
            if ((part?.operation === 'min' || part?.operation === 'max')
                && ((part.srcFactor ?? 'one') !== 'one' || (part.dstFactor ?? 'zero') !== 'one'))
            {
                return `a ${part.operation} blend with factors ${part.srcFactor},`
                    + ` ${part.dstFactor}`;
            }
        }
    }
    const depth = descriptor.depthStencil;
    if (depth && !STENCIL_FORMATS.has(depth.format))
    {
        for (const face of [depth.stencilFront, depth.stencilBack])
        {
            if (face && ((face.compare ?? 'always') !== 'always'
                || [face.failOp, face.depthFailOp, face.passOp]
                    .some(op=>(op ?? 'keep') !== 'keep')))
            {
                return `a stencil test over ${depth.format}, which has no stencil`;
            }
        }
    }
    return null;
}

/** A copy's origin as it is at the call, a dictionary or a sequence. @param {any} origin */
const cornerOf = origin=>(Array.isArray(origin) ? [...origin] : { ...origin });

const STORED = /@group\((\d+)\)\s*@binding\((\d+)\)\s*var<storage(?:,\s*(read_write|read))?>/g;

/**
 * Why WebGPU refuses a pipeline for a storage buffer its shaders declare: they write through a
 * binding its layout has for reading alone, or the other way round. A node test sees nothing else
 * of it, and in a browser the frame is lost whole.
 *
 * @param {any} descriptor @returns {string | null}
 */
function storedRefusal({ layout, vertex, fragment, compute }){
    const groups = layout?.descriptor?.bindGroupLayouts;
    for (const stage of groups ? [vertex, fragment, compute] : [])
    {
        for (const [, group, binding, access] of (stage?.module?.descriptor?.code ?? '')
            .matchAll(STORED))
        {
            const type = groups[group]?.descriptor?.entries?.find(
                (/** @type {any} */ one)=>one.binding === Number(binding))?.buffer?.type;
            const wanted = access === 'read_write' ? 'storage' : 'read-only-storage';
            if (type && type !== wanted)
            {
                return `a shader has group ${group} binding ${binding} as ${wanted}, and its`
                    + ` layout as ${type}`;
            }
        }
    }
    return null;
}

/**
 * @param {{ compilationMessages?: Record<string, any[]>,
 *           refusePipeline?: (descriptor: any) => string | null | undefined,
 *           occlusionSamples?: (index: number) => number,
 *           workDone?: boolean, features?: string[], pipelineDelayMs?: number,
 *           quiet?: boolean, empty?: boolean, limits?: Record<string, number>,
 *           programs?: Record<string, (draw: any) => void>,
 *           refuseCopy?: (copy: { source: any, destination: any, size: any }) => string | null }}
 *        [options]
 *        `occlusionSamples` is what the occlusion query at each slot of a query
 *        set resolves to, standing in for the rasteriser; zero when absent.
 *        `workDone` gives the queue an `onSubmittedWorkDone` whose answers the
 *        test decides: the device finishes submits, in order, only when told
 *        to (`finish`). Without it the queue has none, as a double that
 *        cannot say when anything is done should not pretend to.
 *        `features` are the optional features the device says it was made with,
 *        `limits` the limits it was made with past WebGPU's defaults.
 *        `programs` stand in for the rasteriser: by a fragment module's label,
 *        what a draw of it writes into the pass's first attachment, run at submit
 *        with its pipeline, the draw's scissor, its bound textures' levels and its
 *        buffers' bytes.
 *        `refuseCopy` names what a copy into a texture is refused with, if it is.
 *        `quiet` keeps no log of calls and does no more per call than a
 *        device that renders must: what a buffer or texture holds is still
 *        kept, so read-backs answer, but nothing a test would look at. For a
 *        run that measures the engine over it (`--fake-gpu`, the replay of a
 *        capture), where the log's copies and records were a third of the
 *        played side's time.
 *        `empty` keeps no bytes either, but a buffer's while it is mapped: what a
 *        texture and a buffer hold is a GPU's memory, and a run that measures the
 *        tab would count it as the tab's. A read-back answers zeros.
 */
export function createFakeDevice(options = {}){
    const quiet = options.quiet === true;
    const empty = options.empty === true;
    /**
     * What a renderer asked of the device, counted however quiet: draws, bind
     * groups set, and what the queue was handed to copy.
     */
    const stats = { draws: 0, bindGroups: 0, writes: 0, written: 0, textureWrites: 0,
        texels: 0, submits: 0, passes: 0 };
    /** @type {any[]} */
    const calls = [];
    if (quiet)
    {
        // Every site below logs through this; quiet, it keeps nothing.
        calls.push = ()=>0;
    }
    /** Submits made, and how many of them the device has finished. */
    const work = { submitted: 0, finished: 0 };
    /** @type {{ mark: number, resolve: () => void }[]} answers owed, oldest first */
    const workWaiters = [];
    const messages = /** @type {Record<string, any[]>} */ (options.compilationMessages || {});
    /**
     * What a real device would have reported as validation errors, oldest
     * first: the one rule kept here is the one a draw breaks without any other
     * sign, a texture sampled in a pass that also renders into it, which makes
     * the encoder's whole command buffer invalid and its submit do nothing.
     * Each is also dispatched as an `uncapturederror`, as a device does.
     *
     * @type {string[]}
     */
    const errors = [];
    /** @type {((event: any) => void)[]} */
    const errorListeners = [];
    /**
     * The indices that draws encoded and not submitted read, by their encoder: from and to a byte
     * of a buffer. A write into them is what WebGPU allows and Safari 26 loses the frame's draws
     * over: it holds the new indices to what an earlier frame's draw of the same range was proven
     * against. One beside them it has right (webkit-probe/index-order.html). No device refuses
     * it, so it throws: whoever does it is red, whether or not the test looks at `errors`.
     *
     * @type {Map<any, { encoder: any, from: number, to: number }[]>}
     */
    const indexed = new Map();
    /** @param {any} buffer @param {string} op @param {number} [from] @param {number} [bytes] */
    const beforeDraws = (buffer, op, from = 0, bytes = Infinity)=>{
        if (indexed.get(buffer)?.some(read=>read.from < from + bytes && from < read.to))
        {
            throw new Error(`${op}: "${buffer.descriptor?.label}" is written after a draw that`
                + ' reads its indices is encoded, before its submit');
        }
    };
    /** @param {string} message */
    const refuse = message=>{
        errors.push(message);
        if (scopes.length > 0)
        {
            scopes[scopes.length - 1] ??= { message };
            return;
        }
        heard({ error: { message } });
    };
    /** @param {any} event  an `uncapturederror` */
    const heard = event=>{
        for (const listener of errorListeners)
        {
            listener(event);
        }
    };
    /** The error scopes pushed, each the first error it caught. @type {any[]} */
    const scopes = [];
    let nextId = 0;
    /** The optional features the device was made with. */
    const features = new Set(options.features ?? []);
    /** The limits the device was made with: WebGPU's defaults unless a test raises them. */
    const limits = Object.freeze({ ...DEFAULT_LIMITS, ...options.limits });

    /** @param {string} kind @param {any} extra @returns {any} */
    const object = (kind, extra = {})=>({ kind, id: `${kind}-${nextId++}`, ...extra });

    /**
     * The bytes a layout says its shader reads at a binding, 0 for none said. @param {any} layout
     * @param {number} binding
     */
    const leastSize = (layout, binding)=>layout?.descriptor?.entries?.find(
        (/** @type {any} */ one)=>one.binding === binding)?.buffer?.minBindingSize ?? 0;

    /** A GPUExtent3D's layers (or depth). @param {any} size @returns {{ layers: number }} */
    const extentOf3 = size=>({ layers: (Array.isArray(size) ? size[2]
        : size?.depthOrArrayLayers) ?? 1 });
    /**
     * A GPUExtent3D as WebGPU takes it, a dictionary or a sequence, as the
     * dictionary.
     *
     * @param {any} size @returns {{ width: number, height: number }}
     */
    const extentOf = size=>(Array.isArray(size)
        ? { width: size[0], height: size[1] ?? 1 }
        : { width: size.width, height: size.height ?? 1 });

    /**
     * A texture's texels kept from now on, all zero: `bytes` its top level, and
     * every other level and layer made as a copy first reaches it.
     *
     * @param {any} texture @param {{ width: number, height: number }} extent
     * @param {number} bytesPerPixel
     */
    const keepTexels = (texture, extent, bytesPerPixel)=>{
        texture.extent = { width: extent.width, height: extent.height };
        if (empty)
        {
            return;
        }
        texture.bytes = new Uint8Array(ownedBuffer(FAKE_TEXTURE,
            extent.width * extent.height * bytesPerPixel));
        texture.bytesPerPixel = bytesPerPixel;
        /** @type {Map<string, Uint8Array>} */
        texture.levels = new Map([['0:0', texture.bytes]]);
    };

    /** @param {any} asked  the caller's to fill again, as a browser reads it at the call */
    const createTexture = asked=>{
        // Quiet, the least a copy may be: what it makes is counted as its caller's.
        const descriptor = quiet ? { ...asked } : members(asked);
        if (!Array.isArray(asked.size))
        {
            descriptor.size = { ...asked.size };
        }
        const textureRefused = textureRefusal(descriptor, features, limits);
        if (textureRefused)
        {
            refuse(`createTexture: ${textureRefused}`);
        }
        // What a GPUTexture says of itself, read by whoever decides how to use one.
        const texture = object('texture', { descriptor, usage: descriptor.usage ?? 0,
            label: descriptor.label ?? '', format: descriptor.format,
            sampleCount: descriptor.sampleCount ?? 1, mipLevelCount: descriptor.mipLevelCount ?? 1,
            dimension: descriptor.dimension ?? '2d',
            depthOrArrayLayers: extentOf3(descriptor.size).layers, ...extentOf(descriptor.size) });
        const kept = KEPT_FORMATS[descriptor.format];
        const block = /^(bc\d|astc-)/.test(descriptor.format) ? blockInfo(descriptor.format) : null;
        if (block)
        {
            // A compressed texture keeps its blocks for every level and layer,
            // each as the physical size rounded up to whole blocks lays it out.
            texture.extent = extentOf(descriptor.size);
            texture.block = block;
            /** @type {Map<string, Uint8Array>} */
            texture.blocks = new Map();
        }
        else if (kept)
        {
            keepTexels(texture, extentOf(descriptor.size), kept);
        }
        texture.createView = (/** @type {any} */ asks)=>{
            const viewDescriptor = quiet ? asks && { ...asks } : members(asks);
            // WebGPU: a view's levels and layers lie within its texture's.
            const levels = (viewDescriptor?.baseMipLevel ?? 0)
                + (viewDescriptor?.mipLevelCount ?? 1);
            const layers = (viewDescriptor?.baseArrayLayer ?? 0)
                + (viewDescriptor?.arrayLayerCount ?? 1);
            if (levels > (descriptor.mipLevelCount ?? 1) || (descriptor.dimension !== '3d'
                && layers > (extentOf3(descriptor.size).layers)))
            {
                refuse(`a view of levels to ${levels} and layers to ${layers} of`
                    + ` "${descriptor.label ?? ''}", which has ${descriptor.mipLevelCount ?? 1}`
                    + ` and ${extentOf3(descriptor.size).layers}`);
            }
            const view = object('view', { texture, viewDescriptor });
            calls.push({ op: 'createView', texture, view });
            return view;
        };
        // A destroyed texture's memory goes at once, as a device's does,
        // whoever still holds the object.
        texture.destroy = ()=>{
            calls.push({ op: 'destroyTexture', texture });
            texture.destroyed = true;
            texture.bytes = null;
            texture.levels?.clear();
        };
        calls.push({ op: 'createTexture', texture, descriptor });
        return texture;
    };

    /**
     * A row-by-row move between the kept bytes of textures and buffers, a
     * texture's at the level and layer it names.
     *
     * @param {{ texture?: any, buffer?: any, origin?: any, mipLevel?: number,
     *           offset?: number, bytesPerRow?: number }} from
     * @param {{ texture?: any, buffer?: any, origin?: any, mipLevel?: number,
     *           offset?: number, bytesPerRow?: number }} to
     * @param {{ width: number, height: number }} size
     */
    const moveTexels = (from, to, size)=>{
        const extent = extentOf(size);
        if (empty)
        {
            return;
        }
        /** @param {any} side */
        const rowOf = side=>{
            if (side.texture?.blocks)
            {
                return blockRowOf(side);
            }
            if (side.texture)
            {
                const texture = side.texture;
                if (!texture.bytes)
                {
                    return null;
                }
                const level = side.mipLevel ?? 0;
                const pitch = Math.max(1, texture.extent.width >> level) * texture.bytesPerPixel;
                const z = side.origin?.z ?? side.origin?.[2] ?? 0;
                const bytes = levelBytes(texture, level, z);
                const x = side.origin?.x ?? side.origin?.[0] ?? 0;
                const y = side.origin?.y ?? side.origin?.[1] ?? 0;
                return { bytes, pitch, at: y * pitch + x * texture.bytesPerPixel,
                    bytesPerPixel: texture.bytesPerPixel };
            }
            if (!side.buffer.bytes)
            {
                refuse('a copy names a destroyed buffer');
                return null;
            }
            return { bytes: side.buffer.bytes, pitch: side.bytesPerRow ?? 0,
                at: side.offset ?? 0, bytesPerPixel: 0 };
        };
        /** One layer moved. @param {any} one @param {any} other */
        const moveLayer = (one, other)=>{
            const source = rowOf(one);
            const destination = rowOf(other);
            if (!source || !destination)
            {
                return;
            }
            const { width, height } = extent;
            const block = /** @type {any} */ (source).block
                ?? /** @type {any} */ (destination).block;
            const rows = block ? Math.ceil(height / 4) : height;
            const rowBytes = block ? Math.ceil(width / 4) * block.bytesPerBlock
                : width * (source.bytesPerPixel || destination.bytesPerPixel);
            for (let row = 0; row < rows; row++)
            {
                const start = source.at + row * source.pitch;
                destination.bytes.set(source.bytes.subarray(start, start + rowBytes),
                    destination.at + row * destination.pitch);
            }
        };
        // Every layer of a copy of several (an array's, a volume's slices), as the
        // device copies them: a buffer's images one after another.
        const { layers } = extentOf3(size);
        if (layers === 1)
        {
            moveLayer(from, to);
            return;
        }
        /** @param {any} side @param {number} k */
        const layerOf = (side, k)=>{
            if (side.texture)
            {
                const z = side.origin?.z ?? side.origin?.[2] ?? 0;
                return { ...side, origin: { ...side.origin, z: z+k } };
            }
            const images = side.rowsPerImage ?? (from.texture?.blocks || to.texture?.blocks
                ? Math.ceil(extent.height / 4) : extent.height);
            return { ...side, offset: (side.offset ?? 0) + k * images * (side.bytesPerRow ?? 0) };
        };
        for (let k = 0; k < layers; k++)
        {
            moveLayer(layerOf(from, k), layerOf(to, k));
        }
    };

    /**
     * A colour texture's bytes at one level and layer, made zero when first reached.
     * The top level makes no key: an upload through the fake allocates nothing.
     *
     * @param {any} texture @param {number} level @param {number} layer @returns {Uint8Array}
     */
    const levelBytes = (texture, level, layer)=>{
        let bytes = level === 0 && layer === 0 ? texture.bytes
            : texture.levels.get(`${level}:${layer}`);
        if (!bytes)
        {
            bytes = new Uint8Array(Math.max(1, texture.extent.width >> level)
                * Math.max(1, texture.extent.height >> level) * texture.bytesPerPixel);
            texture.levels.set(`${level}:${layer}`, bytes);
        }
        return bytes;
    };

    /**
     * One level and layer of a texture a view names, as a program reads or writes it
     * (`options.programs`): its texels, or a compressed texture's blocks.
     *
     * @param {any} view
     */
    const levelOfView = view=>{
        const { texture } = view;
        const level = view.viewDescriptor?.baseMipLevel ?? 0;
        const layer = view.viewDescriptor?.baseArrayLayer ?? 0;
        return { format: texture.format, level, layer,
            width: Math.max(1, texture.extent.width >> level),
            height: Math.max(1, texture.extent.height >> level),
            bytes: texture.blocks ? blockRowOf({ texture, mipLevel: level,
                origin: { z: layer } })?.bytes ?? null
                : texture.levels ? levelBytes(texture, level, layer) : null };
    };

    /**
     * Where a copy reads or writes a compressed texture's blocks: its level's
     * and layer's grid of whole blocks, made zero when first reached.
     *
     * @param {{ texture: any, origin?: any, mipLevel?: number }} side
     */
    const blockRowOf = side=>{
        const { texture } = side;
        if (texture.destroyed)
        {
            return null;
        }
        const level = side.mipLevel ?? 0;
        const layer = side.origin?.z ?? side.origin?.[2] ?? 0;
        const columns = Math.ceil(Math.max(1, texture.extent.width >> level) / 4);
        const blockRows = Math.ceil(Math.max(1, texture.extent.height >> level) / 4);
        const pitch = columns * texture.block.bytesPerBlock;
        const key = `${level}:${layer}`;
        let bytes = texture.blocks.get(key);
        if (!bytes)
        {
            bytes = new Uint8Array(pitch * blockRows);
            texture.blocks.set(key, bytes);
        }
        return { bytes, pitch, block: texture.block, bytesPerPixel: 0,
            at: Math.floor((side.origin?.y ?? side.origin?.[1] ?? 0) / 4) * pitch
                + Math.floor((side.origin?.x ?? side.origin?.[0] ?? 0) / 4)
                    * texture.block.bytesPerBlock };
    };

    /**
     * The buffers of a group, each where its bytes begin with the offsets it is set by.
     *
     * @param {any} group @param {ArrayLike<number> | undefined} offsets
     */
    const rangesOf = (group, offsets)=>{
        const dynamic =/** @type {any[]} */ (group?.entries ?? [])
            .filter(entry=>entry.resource && entry.resource.buffer)
            .sort((left, right)=>left.binding - right.binding);
        /**
         * Those the layout takes an offset for; every one where a test's layout says nothing.
         */
        const moved = group?.descriptor?.layout?.descriptor?.entries
            ?.filter((/** @type {any} */ one)=>one.buffer?.hasDynamicOffset)
            .map((/** @type {any} */ one)=>one.binding);
        if (moved && moved.length !== (offsets?.length ?? 0))
        {
            refuse(`setBindGroup: ${offsets?.length ?? 0} offsets for a layout of`
                + ` ${moved.length}`);
        }
        let offsetAt = 0;
        return dynamic.map(entry=>{
            const resource = entry.resource;
            const offset = offsets === undefined || moved?.includes(entry.binding) === false ? 0
                : offsets[offsetAt++];
            const at = offset + (resource.offset ?? 0);
            const size = resource.size === undefined
                ? resource.buffer.descriptor.size : resource.size;
            // Read when asked, not now: the bytes reach the buffer at the
            // frame's submit, after the draws that name them are recorded.
            return {
                binding: entry.binding, buffer: resource.buffer, offset: at, size,
                get range(){
                    return resource.buffer.bytes
                        ? resource.buffer.bytes.slice(at, at + size) : null;
                },
            };
        });
    };
    /**
     * @param {any} given  read at the call, as WebGPU reads it: the caller may write it over
     * @param {(() => void)[]} deferred  the encoder's, run at submit
     * @param {any} encoder
     */
    const beginRenderPass = (given, deferred, encoder)=>{
        const descriptor = quiet ? given : passDictionary(given);
        const pass = object('pass', { descriptor });
        const rules = new PassRules();
        /**
         * The first thing a device refuses the whole command buffer for. @param {string | null} why
         */
        const hold = why=>{
            if (why !== null && !encoder.invalid)
            {
                encoder.invalid = true;
                refuse(why);
            }
        };
        hold(rules.begin(descriptor));
        for (const attachment of descriptor.colorAttachments ?? [])
        {
            // A location left empty is a null, as WebGPU takes it.
            const texture = attachment?.view?.texture;
            if (attachment?.loadOp === 'clear' && texture?.bytes)
            {
                const asked = attachment.clearValue ?? { r: 0, g: 0, b: 0, a: 1 };
                const value = texture.format.endsWith('-srgb') ? { r: encoded(asked.r),
                    g: encoded(asked.g), b: encoded(asked.b), a: asked.a } : asked;
                /** @param {number} channel */
                const byte = channel=>Math.round(Math.max(0, Math.min(1, channel)) * 255);
                const halves = HALF_CHANNELS[texture.format];
                const floats = FLOAT_CHANNELS[texture.format];
                const pixel = halves
                    ? new Uint8Array(Uint16Array.from([value.r, value.g, value.b, value.a]
                        .slice(0, halves), toHalf).buffer)
                    : floats
                        ? new Uint8Array(Float32Array.from([value.r, value.g, value.b, value.a]
                            .slice(0, floats)).buffer)
                        : /^rgba32[us]int$/.test(texture.format)
                            ? new Uint8Array(Int32Array.of(value.r, value.g, value.b, value.a)
                                .buffer)
                            : texture.format.startsWith('bgra8unorm')
                                ? [byte(value.b), byte(value.g), byte(value.r), byte(value.a)]
                                : [byte(value.r), byte(value.g), byte(value.b), byte(value.a)];
                const view = attachment.view;
                deferred.push(()=>fillWith(levelBytes(texture,
                    view.viewDescriptor?.baseMipLevel ?? 0,
                    view.viewDescriptor?.baseArrayLayer ?? 0), pixel));
            }
        }
        /** @type {(op: string, args: any) => void} */
        const record = quiet ? ()=>{} : (op, args)=>{
            calls.push({ op, pass, ...args });
        };
        pass.setViewport = (/** @type {number[]} */ ...rect)=>record('setViewport', { rect });
        pass.setScissorRect = (/** @type {number[]} */ ...rect)=>{
            scissor = rect;
            record('setScissorRect', { rect });
        };
        pass.setStencilReference = (/** @type {number} */ reference)=>{
            rules.reference = reference;
            record('setStencilReference', { reference });
        };
        pass.setBlendConstant = (/** @type {any} */ color)=>
            record('setBlendConstant', { color: { ...color } });
        /** Whether a query of the pass is open: they do not nest, and end before it does. */
        let asking = false;
        pass.beginOcclusionQuery = (/** @type {number} */ index)=>{
            hold(asking ? 'beginOcclusionQuery: the query before is open' : null);
            asking = true;
            record('beginOcclusionQuery', { index });
        };
        pass.endOcclusionQuery = ()=>{
            hold(asking ? null : 'endOcclusionQuery: no query is open');
            asking = false;
            record('endOcclusionQuery', {});
        };
        /** The pipeline set, and the vertex slots given a buffer. @type {any} */
        let bound = null;
        /** The scissor and the groups set, for a program the test runs (`options.programs`). */
        let scissor = /** @type {number[] | null} */ (null);
        /** @type {any[]} */
        const groups = [];
        /**
         * A draw of a pipeline whose fragment module the test gave a program for, run at
         * submit over the pass's first attachment: the device's rasteriser stands in.
         * @param {number[]} args
         */
        const run = args=>{
            const program = options.programs?.[bound?.descriptor?.fragment?.module
                ?.descriptor?.label];
            const view = descriptor.colorAttachments?.[0]?.view;
            if (!program || !view?.texture?.extent)
            {
                return;
            }
            const rect = scissor;
            const set = [...groups];
            const pipeline = bound;
            deferred.push(()=>program({ args, pipeline, scissor: rect, target: levelOfView(view),
                bindings: set.flatMap(({ group, resolved })=>(group?.entries ?? []).map(
                    (/** @type {any} */ entry)=>({ binding: entry.binding,
                        texture: entry.resource?.texture?.extent
                            ? levelOfView(entry.resource) : null,
                        bytes: resolved.find((/** @type {any} */ one)=>
                            one.binding === entry.binding)?.range ?? null,
                        resource: entry.resource }))) }));
        };
        pass.setPipeline = (/** @type {any} */ pipeline)=>{
            bound = pipeline;
            hold(rules.pipeline(pipeline));
            record('setPipeline', { pipeline });
        };
        const slotsSet = ()=>hold(rules.draw());
        // A dynamic binding resolves to the byte range the shader would read:
        // the offsets arrive in binding order, and the resource names the
        // buffer and the block's declared size. Recording that, not only the
        // call, is what lets a test check the bytes a draw was given -- as the
        // buffer holds them once the frame is submitted.
        /**
         * @param {number} index
         * @param {any} group
         * @param {number[] | Uint32Array | undefined} list @param {number} [from]
         * @param {number} [count]
         */
        pass.setBindGroup = (index, group, list, from = 0, count = list?.length)=>{
            stats.bindGroups++;
            hold(rules.group(group));
            if (quiet)
            {
                return;
            }
            // All of a list, or the part of a typed array that is named.
            const offsets = list?.slice(from, from + (count ?? 0));
            const resolved = rangesOf(group, offsets);
            groups[index] = { group, resolved };
            // Copied, as a device copies them: the caller may write the
            // same array again for its next draw.
            record('setBindGroup', { index, group, offsets: offsets && [...offsets], resolved });
        };
        /** @param {number} slot @param {any} buffer @param {number} offset */
        pass.setVertexBuffer = (slot, buffer, offset)=>{
            rules.vertexBuffer(slot);
            record('setVertexBuffer', { slot, buffer, offset });
        };
        /** @type {any} */
        let indices = null;
        let indicesAt = 0;
        let indexBytes = 2;
        /** What a draw reads: all from the binding on where the GPU says how much. */
        const reads = (first = 0, count = Infinity)=>{
            const from = indicesAt + first * indexBytes;
            const read = { encoder, from, to: from + count * indexBytes };
            const had = indexed.get(indices);
            had ? had.push(read) : indexed.set(indices, [read]);
        };
        /** @param {any} buffer @param {string} format @param {number} offset */
        const setIndices = (buffer, format, offset)=>{
            indices = buffer;
            indicesAt = offset ?? 0;
            indexBytes = format === 'uint32' ? 4 : 2;
            record('setIndexBuffer', { buffer, format, offset });
        };
        pass.setIndexBuffer = setIndices;
        pass.draw = (/** @type {number[]} */ ...args)=>{
            stats.draws++;
            slotsSet();
            record('draw', { args });
            run(args);
        };
        pass.drawIndexed = (/** @type {number[]} */ ...args)=>{
            stats.draws++;
            slotsSet();
            hold(rules.indexed());
            reads(args[2], args[0]);
            record('drawIndexed', { args });
        };
        pass.drawIndirect = (/** @type {any} */ buffer, /** @type {number} */ offset)=>{
            stats.draws++;
            slotsSet();
            record('drawIndirect', { buffer, offset });
        };
        pass.drawIndexedIndirect = (/** @type {any} */ buffer, /** @type {number} */ offset)=>{
            stats.draws++;
            slotsSet();
            hold(rules.indexed());
            reads();
            record('drawIndexedIndirect', { buffer, offset });
        };
        pass.end = ()=>{
            hold(asking ? 'end: an occlusion query of the pass is open' : null);
            record('endPass', {});
        };
        if (quiet)
        {
            // What a draw sets, checked as above and logged nowhere: a run measuring the
            // engine's garbage over this device sees none of the device's.
            pass.setViewport = ()=>{};
            pass.setScissorRect = ()=>{};
            pass.setStencilReference = (/** @type {number} */ reference)=>{
                rules.reference = reference;
            };
            pass.setBlendConstant = ()=>{};
            pass.setVertexBuffer = (/** @type {number} */ slot)=>{
                rules.vertexBuffer(slot);
            };
            pass.setIndexBuffer = ()=>{};
            pass.draw = ()=>{
                stats.draws++;
                slotsSet();
            };
            pass.drawIndexed = ()=>{
                stats.draws++;
                slotsSet();
                hold(rules.indexed());
            };
        }
        stats.passes++;
        calls.push({ op: 'beginRenderPass', pass, descriptor });
        return pass;
    };

    /**
     * A pass descriptor as WebGPU converts it at the call: a copy, its attachments
     * and their clear values copied, a member given as `undefined` not given.
     * @param {any} given
     */
    const passDictionary = given=>{
        const descriptor = members(given);
        if (Array.isArray(given.colorAttachments))
        {
            descriptor.colorAttachments = given.colorAttachments.map((/** @type {any} */ from)=>{
                const attachment = members(from);
                if (attachment?.clearValue)
                {
                    attachment.clearValue = Array.isArray(from.clearValue)
                        ? [...from.clearValue] : { ...from.clearValue };
                }
                return attachment;
            });
        }
        if (given.depthStencilAttachment)
        {
            descriptor.depthStencilAttachment = members(given.depthStencilAttachment);
        }
        return descriptor;
    };

    /** @param {any} descriptor */
    const createCommandEncoder = (descriptor = {})=>{
        const encoder = object('encoder', { descriptor });
        // A copy lands when its command buffer is submitted, not when it is
        // encoded: a write the queue takes between the two is seen by the copy,
        // which is the ordering a read-back at the end of a frame relies on.
        /** @type {(() => void)[]} */
        const deferred = [];
        /** For a gate that reads something in the order the submit runs it (`gpuReads`). */
        encoder.deferred = deferred;
        /** What its copies name, asked at submit whether it is there and not mapped.
         * @type {[string, any][]} */
        encoder.named = [];
        /** The first thing the whole command buffer is refused for. @param {string | null} why */
        const hold = why=>{
            if (why !== null && !encoder.invalid)
            {
                encoder.invalid = true;
                refuse(why);
            }
        };
        /** @param {string} what @param {any} from @param {any} to @param {string | null} why */
        const copied = (what, from, to, why)=>{
            hold(why ?? mappedRefusal(from, what) ?? mappedRefusal(to, what));
            encoder.named.push([what, from], [what, to]);
        };
        /** The render pass not ended yet: only its own commands may be encoded. @type {any} */
        let open = null;
        const closed = (/** @type {string} */ what)=>{
            if (open)
            {
                refuse(`${what}: the encoder's render pass is not ended`);
            }
        };
        encoder.beginRenderPass = (/** @type {any} */ passDescriptor)=>{
            closed('beginRenderPass');
            const pass = beginRenderPass(passDescriptor, deferred, encoder);
            const { end } = pass;
            pass.end = ()=>{
                open = null;
                end();
            };
            open = pass;
            return pass;
        };
        /** @param {any} from @param {any} to @param {any} extent */
        encoder.copyBufferToTexture = (from, to, extent)=>{
            closed('copyBufferToTexture');
            // The dictionaries are read at the call, as a browser reads them: the caller may
            // fill them again for its next copy.
            const source = { ...from };
            const destination = { ...to, ...to.origin ? { origin: cornerOf(to.origin) } : {} };
            const size = Array.isArray(extent) ? [...extent] : { ...extent };
            copied('copyBufferToTexture', source.buffer, destination.texture,
                options.refuseCopy?.({ source, destination, size })
                    ?? copyRefusal(source, destination, size));
            deferred.push(()=>moveTexels(source, destination, size));
            calls.push({ op: 'copyBufferToTexture', encoder, source, destination, size });
        };
        /** A compute pass: its pipeline, its group, and its grid, recorded. @param {any} label */
        encoder.beginComputePass = label=>{
            closed('beginComputePass');
            const pass = object('computePass', { descriptor: label });
            /** @type {any} */
            let pipeline = null;
            /** @type {any} */
            let group = null;
            /** @type {any[]} every group, by its number */
            const groups = [];
            /** @type {any[]} the same, each with where its buffers begin */
            const ranges = [];
            /** @type {number[]} the first group's dynamic offsets, as they were bound */
            let offsets = [];
            pass.setPipeline = (/** @type {any} */ next)=>{
                pipeline = next;
            };
            pass.setBindGroup = (/** @type {number} */ index, /** @type {any} */ next,
                /** @type {number[]} */ list = [], from = 0, count = list.length - from)=>
            {
                const at = [...list.slice(from, from + count)];
                for (const { resource } of next?.descriptor?.entries ?? [])
                {
                    hold(mappedRefusal(resource?.buffer, 'a compute pass'));
                }
                groups[index] = next;
                ranges[index] = { group: next, resolved: rangesOf(next, at) };
                offsets = index === 0 ? at : offsets;
                group = groups[0] ?? next;
            };
            pass.dispatchWorkgroups = (/** @type {number[]} */ ...grid)=>{
                const program = options.programs?.[pipeline?.descriptor?.label];
                if (program && !empty)
                {
                    const bound = { group: groups[0], offsets };
                    deferred.push(()=>program(bound));
                }
                calls.push({ op: 'dispatchWorkgroups', encoder, pipeline, group,
                    groups: [...groups], bound: [...ranges], grid });
            };
            /** @param {any} buffer @param {number} offset */
            pass.dispatchWorkgroupsIndirect = (buffer, offset)=>{
                if (!(buffer?.usage & 0x100))
                {
                    refuse('dispatchWorkgroupsIndirect: the buffer has no INDIRECT usage');
                }
                calls.push({ op: 'dispatchWorkgroups', encoder, pipeline, group,
                    groups: [...groups], bound: [...ranges], grid: [],
                    indirect: { buffer, offset } });
            };
            pass.end = ()=>{};
            return pass;
        };
        /**
         * @param {any} source @param {number} sourceOffset @param {any} destination
         * @param {number} destinationOffset @param {number} size
         */
        encoder.copyBufferToBuffer = (source, sourceOffset, destination, destinationOffset, size)=>{
            beforeDraws(destination, 'copyBufferToBuffer');
            copied('copyBufferToBuffer', source, destination,
                bufferCopyRefusal(source, sourceOffset, destination, destinationOffset, size));
            deferred.push(()=>{
                if (empty)
                {
                    return;
                }
                destination.bytes.set(source.bytes.subarray(sourceOffset, sourceOffset + size),
                    destinationOffset);
            });
            calls.push({ op: 'copyBufferToBuffer', encoder, source, sourceOffset,
                destination, destinationOffset, size });
        };
        /** @param {any} buffer @param {number} offset @param {number} size */
        encoder.clearBuffer = (buffer, offset = 0, size = buffer.size - offset)=>{
            closed('clearBuffer');
            hold(mappedRefusal(buffer, 'clearBuffer'));
            if (offset % 4 !== 0 || size % 4 !== 0 || offset + size > buffer.size)
            {
                refuse(`clearBuffer: ${size} bytes at ${offset} of ${buffer.size}`);
            }
            encoder.named.push(['clearBuffer', buffer]);
            deferred.push(()=>void (empty || buffer.bytes.fill(0, offset, offset + size)));
            calls.push({ op: 'clearBuffer', encoder, buffer, offset, size });
        };
        /** @param {any} from @param {any} to @param {any} extent */
        encoder.copyTextureToBuffer = (from, to, extent)=>{
            // Read at the call, as WebGPU does: the caller may write them over for its next.
            const source = { ...from, origin: from.origin && cornerOf(from.origin) };
            const destination = { ...to };
            const size = Array.isArray(extent) ? [...extent] : { ...extent };
            copied('copyTextureToBuffer', source.texture, destination.buffer,
                copyRefusal(source, destination, size));
            deferred.push(()=>moveTexels(source, destination, size));
            calls.push({ op: 'copyTextureToBuffer', encoder, source, destination, size });
        };
        /**
         * @param {any} querySet @param {number} firstQuery @param {number} queryCount
         * @param {any} destination @param {number} at
         */
        encoder.resolveQuerySet = (querySet, firstQuery, queryCount, destination, at)=>{
            const destinationOffset = at;
            encoder.named.push(['resolveQuerySet', destination]);
            deferred.push(()=>{
                if (empty)
                {
                    return;
                }
                const view = new DataView(destination.bytes.buffer);
                for (let index = 0; index < queryCount; index++)
                {
                    view.setBigUint64(destinationOffset + index * 8,
                        BigInt(options.occlusionSamples?.(firstQuery + index) ?? 0), true);
                }
            });
            calls.push({ op: 'resolveQuerySet', encoder, querySet, firstQuery, queryCount,
                destination, destinationOffset });
        };
        /** @param {any} from @param {any} to @param {any} extent */
        encoder.copyTextureToTexture = (from, to, extent)=>{
            // Read at the call, as `copyBufferToTexture`'s.
            const source = { ...from, ...from.origin ? { origin: cornerOf(from.origin) } : {} };
            const destination = { ...to, ...to.origin ? { origin: cornerOf(to.origin) } : {} };
            const size = Array.isArray(extent) ? [...extent] : { ...extent };
            copied('copyTextureToTexture', source.texture, destination.texture,
                copyRefusal(source, destination, size));
            deferred.push(()=>moveTexels(source, destination, size));
            calls.push({ op: 'copyTextureToTexture', encoder, source, destination, size });
        };
        encoder.finish = ()=>{
            const buffer = object('commandBuffer', { encoder, deferred });
            calls.push({ op: 'finish', encoder, buffer });
            return buffer;
        };
        calls.push({ op: 'createCommandEncoder', encoder, descriptor });
        return encoder;
    };

    /** @param {any} descriptor */
    const createShaderModule = descriptor=>{
        const module = object('shaderModule', { descriptor });
        module.getCompilationInfo = async()=>{
            calls.push({ op: 'getCompilationInfo', module });
            return { messages: messages[descriptor.label] || [] };
        };
        calls.push({ op: 'createShaderModule', module, descriptor });
        return module;
    };

    /** @param {string} op */
    const recorder = op=>(/** @type {any} */ descriptor)=>{
        const made = object(op, { descriptor });
        calls.push({ op, [op]: made, descriptor });
        return made;
    };

    /**
     * A buffer holds its bytes, so that what a queue wrote and an encoder
     * copied can be mapped and read back the way a real one is.
     *
     * @param {any} descriptor
     */
    const createBuffer = descriptor=>{
        const mappable = (descriptor.usage & (MAP_READ | MAP_WRITE)) !== 0;
        const buffer =
            object('createBuffer', { descriptor, size: descriptor.size, usage: descriptor.usage,
                bytes: !empty || mappable || descriptor.mappedAtCreation
                    ? new Uint8Array(ownedBuffer(FAKE_BUFFER, descriptor.size)) : null });
        // In a task of its own, as a browser's: what is chained to one map is over before a map
        // asked for after it has settled.
        buffer.mapAsync = ()=>{
            calls.push({ op: 'mapAsync', buffer });
            return new Promise(resolve=>laterTask(resolve));
        };
        // A part asked for is that part alone, as a device gives it; only one read is ever a part.
        buffer.getMappedRange = (/** @type {number} */ from = 0, /** @type {number} */ bytes = 0)=>
            (bytes === 0 ? buffer.bytes.buffer : buffer.bytes.buffer.slice(from, from + bytes));
        // A range handed out is detached, as a browser does: its memory goes at once or on to what
        // the buffer keeps. Only let go of, it would wait for a collection no browser needs.
        const detach = (/** @type {boolean} */ keeps)=>{
            const bytes = buffer.bytes?.buffer.transfer(keeps ? undefined : 0);
            buffer.bytes = keeps && bytes ? new Uint8Array(bytes) : null;
        };
        let initial = descriptor.mappedAtCreation;
        buffer.mapped = Boolean(initial);
        buffer.unmap = ()=>{
            buffer.mapped = false;
            detach(!empty || mappable);
            if (initial)
            {
                initial = false;
                stats.writes++;
                stats.written += descriptor.size;
                if (!quiet)
                {
                    // Initial staging bytes stay unchanged until submission.
                    calls.push({ op: 'unmap', buffer, size: descriptor.size, bytes: buffer.bytes });
                }
            }
        };
        // A destroyed buffer's memory goes at once, as a device's does.
        buffer.destroy = ()=>{
            calls.push({ op: 'destroy', buffer });
            buffer.destroyed = true;
            // Bytes the log was told of stay readable there.
            if (quiet || initial)
            {
                detach(false);
            }
            buffer.bytes = null;
        };
        calls.push({ op: 'createBuffer', createBuffer: buffer, descriptor });
        return buffer;
    };

    const device = {
        calls,
        features,
        limits,
        /** @param {string} type @param {(event: any) => void} listener */
        addEventListener(type, listener){
            if (type === 'uncapturederror')
            {
                errorListeners.push(listener);
            }
        },
        /** @param {string} type @param {(event: any) => void} listener */
        removeEventListener(type, listener){
            const at = type === 'uncapturederror' ? errorListeners.indexOf(listener) : -1;
            at < 0 || errorListeners.splice(at, 1);
        },
        dispatchEvent: heard,
        pushErrorScope: ()=>{
            scopes.push(null);
        },
        popErrorScope: async()=>scopes.pop(),
        createTexture,
        createCommandEncoder,
        createShaderModule,
        createBuffer,
        createBindGroupLayout: recorder('createBindGroupLayout'),
        /** @param {any} descriptor */
        createQuerySet: descriptor=>{
            const querySet = object('createQuerySet', { descriptor });
            querySet.destroy = ()=>{
                calls.push({ op: 'destroyQuerySet', querySet });
            };
            calls.push({ op: 'createQuerySet', createQuerySet: querySet, descriptor });
            return querySet;
        },
        createPipelineLayout: recorder('createPipelineLayout'),
        /** @param {any} asked */
        createBindGroup: asked=>{
            // Read at the call, as a browser reads it: the caller fills it and its list again.
            const descriptor = quiet ? { ...asked } : members(asked);
            descriptor.entries = asked.entries?.map(
                (/** @type {any} */ entry)=>({ ...entry, resource: entry.resource?.buffer
                    ? { ...entry.resource } : entry.resource }));
            // WebGPU's rule a renderer has to keep: a buffer binding is no
            // smaller than its layout says the shader reads. A real device
            // refuses the frame the group is used in; this one refuses the
            // call, so a test cannot pass over it. Nor does a group lack a
            // binding of its layout or bring another.
            const wanted = descriptor.layout?.descriptor?.entries;
            const given = descriptor.entries ?? [];
            if (wanted && (given.length !== wanted.length || wanted.some(
                (/** @type {any} */ one)=>!given.some((/** @type {any} */ entry)=>
                    entry?.binding === one.binding))))
            {
                throw new Error(`a group of ${descriptor.layout.descriptor.label ?? 'a layout'}`
                    + ` binds [${given.map(
                        (/** @type {any} */ entry)=>entry?.binding)}] where it takes`
                    + ` [${wanted.map((/** @type {any} */ one)=>one.binding)}]`);
            }
            for (const entry of descriptor.entries ?? [])
            {
                const buffer = entry.resource?.buffer;
                const declared = buffer ? leastSize(descriptor.layout, entry.binding) : 0;
                const size = entry.resource?.size
                    ?? (buffer ? (buffer.descriptor?.size ?? 0) - (entry.resource.offset ?? 0) : 0);
                if (buffer && size < declared)
                {
                    throw new Error(`a buffer bound with size ${size} at binding ${entry.binding}`
                        + ` is too small: the layout reads ${declared}`);
                }
            }
            const group = object('createBindGroup', {
                descriptor, entries: descriptor.entries,
            });
            calls.push({ op: 'createBindGroup', createBindGroup: group, descriptor });
            return group;
        },
        /** @param {any} descriptor */
        createRenderPipeline: descriptor=>{
            const refused = pipelineRefusal(descriptor, features) ?? storedRefusal(descriptor);
            if (refused)
            {
                refuse(`createRenderPipeline: ${refused}`);
            }
            return recorder('createRenderPipeline')(descriptor);
        },
        /** @param {any} descriptor */
        createComputePipeline: descriptor=>{
            const refused = storedRefusal(descriptor);
            refused && refuse(`createComputePipeline: ${refused}`);
            const made = object('createComputePipeline', { descriptor });
            calls.push({ op: 'createComputePipeline', createComputePipeline: made, descriptor });
            return made;
        },
        /** @param {any} descriptor */
        createComputePipelineAsync: async descriptor=>device.createComputePipeline(descriptor),
        // Recorded under the same name, so a test counts pipelines one way.
        // `options.refusePipeline` names the validation message a descriptor
        // is refused with, for a test of a build that fails;
        // `options.pipelineDelayMs` how long a build takes, as a GPU that
        // compiles the pipeline's shaders does.
        /** @param {any} descriptor */
        createRenderPipelineAsync: descriptor=>{
            const refused = options.refusePipeline?.(descriptor)
                ?? pipelineRefusal(descriptor, features) ?? storedRefusal(descriptor);
            if (refused)
            {
                return Promise.reject(new Error(refused));
            }
            const made = recorder('createRenderPipeline')(descriptor);
            return (options.pipelineDelayMs ?? 0) > 0
                ? new Promise(resolve=>setTimeout(()=>resolve(made), options.pipelineDelayMs))
                : Promise.resolve(made);
        },
    };

    /** @param {any[]} buffers @returns {string | null} */
    const submitRefusal = buffers=>{
        for (const { encoder } of buffers)
        {
            if (encoder?.invalid)
            {
                return '[Invalid CommandBuffer] is invalid.';
            }
            for (const [what, one] of encoder?.named ?? [])
            {
                const why = goneRefusal(what, one);
                if (why !== null)
                {
                    return why;
                }
            }
        }
        return null;
    };

    /** Bytes handed to `writeTexture`, as the side of a copy; one object, filled again. */
    const side = { bytes: 0, offset: 0, bytesPerRow: undefined, rowsPerImage: undefined };
    /** @param {any} data @param {any} layout */
    const handed = (data, layout)=>{
        side.bytes = data.byteLength;
        side.offset = layout.offset;
        side.bytesPerRow = layout.bytesPerRow;
        side.rowsPerImage = layout.rowsPerImage;
        return side;
    };

    const queue = {
        /**
         * The copy matters: the backend hands over a live view on its shadow copy,
         * and a later write through that view must not rewrite history here.
         *
         * @param {any} buffer @param {number} bufferOffset @param {any} data
         * @param {number} [dataOffset] @param {number} [size]
         */
        writeBuffer(buffer, bufferOffset, data, dataOffset = 0, size = undefined){
            const unit = data.BYTES_PER_ELEMENT ?? 1;
            const sourceAt = dataOffset * unit;
            const length = size === undefined ? data.byteLength - sourceAt : size * unit;
            stats.writes++;
            stats.written += length;
            const broken = writeRefusal(buffer, bufferOffset, length);
            if (broken !== null)
            {
                refuse(broken);
                return;
            }
            beforeDraws(buffer, 'writeBuffer', bufferOffset, length);
            if (quiet && !buffer.bytes)
            {
                return;
            }
            const source = ArrayBuffer.isView(data)
                ? new Uint8Array(data.buffer, data.byteOffset + sourceAt, length)
                : new Uint8Array(data, sourceAt, length);
            const bytes = quiet ? source : source.slice();
            buffer.bytes?.set(bytes, bufferOffset);
            if (quiet)
            {
                return;
            }
            calls.push({
                op: 'writeBuffer',
                buffer,
                bufferOffset,
                dataOffset,
                size: length,
                bytes,
            });
        },
        /**
         * @param {any} destination @param {any} data @param {any} layout @param {any} size
         */
        writeTexture(destination, data, layout, size){
            stats.textureWrites++;
            stats.texels += data.byteLength;
            const source = ArrayBuffer.isView(data)
                ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                : new Uint8Array(data);
            const broken = copyRefusal(handed(data, layout), destination, size);
            if (broken !== null)
            {
                refuse(broken);
                return;
            }
            moveTexels({ buffer: { bytes: source }, offset: layout.offset ?? 0,
                bytesPerRow: layout.bytesPerRow }, destination, size);
            if (quiet)
            {
                return;
            }
            // The rows alone, which is what a device copies: the caller may hand the run's memory.
            const from = layout.offset ?? 0;
            const { height } = extentOf(size);
            const rows = (layout.rowsPerImage ?? height) * extentOf3(size).layers;
            const bytes = source.slice(from, layout.bytesPerRow === undefined ? undefined
                : from + layout.bytesPerRow * rows);
            noteBuffer(FAKE_WRITE, bytes.buffer);
            // As a device copies what it is handed: a caller fills its records again.
            calls.push({
                op: 'writeTexture',
                destination: { ...destination, ...(destination.origin
                    ? { origin: cornerOf(destination.origin) } : {}) },
                // Counted in what is kept; where the caller had them is `from`.
                layout: { ...layout, ...layout.offset === undefined ? {} : { offset: 0 } },
                from,
                size: Array.isArray(size) ? [...size] : { ...size },
                bytes,
            });
        },
        /** @param {any[]} buffers */
        submit(buffers){
            stats.submits++;
            for (const [buffer, reads] of indexed)
            {
                const left = reads.filter(({ encoder })=>
                    !buffers.some(({ encoder: sent })=>sent === encoder));
                left.length > 0 ? indexed.set(buffer, left) : indexed.delete(buffer);
            }
            // One command buffer refused, for what it encoded or for an object gone or mapped
            // since, takes the whole submit with it: none of its copies or clears lands.
            const why = submitRefusal(buffers);
            why !== null && refuse(why);
            for (const buffer of why === null ? buffers : [])
            {
                for (const copy of buffer.deferred ?? [])
                {
                    copy();
                }
            }
            // As it is now: the list is the caller's, filled again for its next submit.
            calls.push({ op: 'submit', buffers: buffers.slice() });
            work.submitted++;
        },
    };
    if (options.workDone)
    {
        // Settled once every submit made before the call is finished.
        /** @type {any} */ (queue).onSubmittedWorkDone = ()=>new Promise(resolve=>{
            const mark = work.submitted;
            if (work.finished >= mark)
            {
                resolve(undefined);
                return;
            }
            workWaiters.push({ mark, resolve: ()=>resolve(undefined) });
        });
    }

    /**
     * The canvas the presenter configures and copies into. Recorded like the
     * device, so "the canvas was configured once" is a count and not a claim:
     * a presenter handed to two machine lifetimes must configure it on the
     * first frame of the run and never again.
     */
    const screenTexture = object('canvasTexture');
    screenTexture.createView = (/** @type {any} */ viewDescriptor)=>{
        const view = object('view', { texture: screenTexture, viewDescriptor });
        calls.push({ op: 'createView', texture: screenTexture, view });
        return view;
    };
    const canvas = { width: 0, height: 0, getContext: ()=>screen };
    const screen = {
        canvas,
        /** @param {any} descriptor */
        configure(descriptor){
            calls.push({ op: 'configure', descriptor });
            screenTexture.format = descriptor.format;
        },
        getCurrentTexture(){
            calls.push({ op: 'getCurrentTexture' });
            // In a kept format, the canvas keeps its texels too, so what
            // reached the screen can be read: a new size starts a new picture.
            const kept = KEPT_FORMATS[screenTexture.format];
            const extent = screenTexture.extent;
            if (kept && (extent?.width !== canvas.width || extent?.height !== canvas.height))
            {
                keepTexels(screenTexture, { width: canvas.width, height: canvas.height }, kept);
            }
            return screenTexture;
        },
    };

    if (quiet && empty)
    {
        // A standing frame of a run that measures makes nothing here.
        const still = createStillFrames({ stats, refuse });
        device.createCommandEncoder = still.createCommandEncoder;
        const { writeBuffer } = queue;
        queue.writeBuffer = (buffer, bufferOffset, data, dataOffset = 0, size = undefined)=>{
            if (buffer.bytes || buffer.destroyed)
            {
                writeBuffer(buffer, bufferOffset, data, dataOffset, size);
                return;
            }
            const unit = data.BYTES_PER_ELEMENT ?? 1;
            const length = size === undefined ? data.byteLength - dataOffset * unit : size * unit;
            stats.writes++;
            stats.written += length;
            const broken = writeRefusal(buffer, bufferOffset, length);
            broken !== null && refuse(broken);
        };
        queue.writeTexture = (destination, data, layout, size)=>{
            stats.textureWrites++;
            stats.texels += data.byteLength;
            const broken = copyRefusal(handed(data, layout), destination, size);
            broken !== null && refuse(broken);
        };
        queue.submit = buffers=>{
            stats.submits++;
            still.submitted(buffers);
            work.submitted++;
        };
        const whole = screenTexture.createView();
        const { createView } = screenTexture;
        screenTexture.createView = (/** @type {any} */ viewDescriptor)=>
            (viewDescriptor === undefined ? whole : createView(viewDescriptor));
        screen.getCurrentTexture = ()=>screenTexture;
    }

    // As a browser's has it, for a renderer given the device alone.
    /** @type {any} */ (device).queue = queue;
    return {
        device,
        queue,
        calls,
        stats,
        errors,
        screen,
        canvas,
        /** @param {string} op @returns {any[]} */
        of: op=>calls.filter(call=>call.op === op),
        /** @param {string} op @returns {number} */
        count: op=>calls.filter(call=>call.op === op).length,
        reset(){
            calls.length = 0;
        },
        /**
         * The device finishes the oldest `count` submits it has not finished
         * yet, or every one of them, and answers whoever asked after them.
         *
         * @param {number} [count]
         */
        finish(count = Infinity){
            work.finished = Math.min(work.submitted, work.finished + count);
            while (workWaiters.length > 0 && workWaiters[0].mark <= work.finished)
            {
                /** @type {typeof workWaiters[number]} */ (workWaiters.shift()).resolve();
            }
        },
        /** Submits the device has not finished. */
        unfinished: ()=>work.submitted - work.finished,
    };
}
