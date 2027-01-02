/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The table of a drawing core in Rust (`table.rs`) played on WebGPU: objects made by description,
 * and a frame's commands in one loop. Nothing here chooses: what is asked is done, in its order. A
 * number names an object; the top bit says whose numbers it is of, the core's or its host's.
 */

import { utf8 } from '../../../system/text.js';
import { NAMES } from './names.mjs';

/** The top bit of a number an object made outside the core has (`adopt`). */
export const MADE_OUTSIDE = 0x80000000;
/** What can be made, by `Kind`. */
export const KIND = Object.freeze({ BUFFER: 0, TEXTURE: 1, VIEW: 2, SAMPLER: 3, SHADER: 4,
    LAYOUT: 5, PIPELINE: 6, COMPUTE: 7, GROUP: 8, COUNTS: 9 });
/** Commands, by `Command`. */
const PASS = 1, END = 2, PIPELINE = 3, GROUP = 4, VERTICES = 5, INDICES = 6, VIEWPORT = 7,
    SCISSOR = 8, BLEND = 9, STENCIL = 10, DRAW = 11, DRAW_INDEXED = 12, DRAW_INDIRECT = 13,
    DRAW_INDEXED_INDIRECT = 14, COUNT = 15, COUNT_END = 16, COMPUTE_PASS = 17, DISPATCH = 18,
    DISPATCH_INDIRECT = 19, COPY_BUFFER = 20, BUFFER_TO_IMAGE = 21, IMAGE_TO_BUFFER = 22,
    IMAGE_TO_IMAGE = 23, RESOLVE_COUNTS = 24, CLEAR_BUFFER = 25;

/** The most colour images a pass has, and offsets a group. */
const COLOURS = 8, OFFSETS = 16;
const LOAD = ['load', 'clear'], STORE = ['store', 'discard'];
/** An aspect of a depth image: there is none of it, it is read only, or it is drawn into. */
const READ_ONLY = 1, DRAWN = 2;
const LAYOUT_BUFFER = 0, LAYOUT_STORAGE = 1, LAYOUT_TEXTURE = 2;

/** What a core gives its player: `done(kind, number, whether)` of what was asked aside, and why
 * not, for its host to say.
 * @typedef {{ memory: WebAssembly.Memory,
 *     done?: (kind: number, number: number, done: number, why?: string) => void }} Core */

/** Words read in order, where a core put them. */
class Words {
    /** @param {Uint32Array} words @param {Float32Array} floats @param {number} at */
    constructor(words, floats, at){
        this.words = words;
        this.floats = floats;
        this.at = at;
    }
    next(){
        return this.words[this.at++];
    }
    float(){
        return this.floats[this.at++];
    }
    /** @param {readonly string[]} names @returns {any} */
    name(names){
        return names[this.next()];
    }
    /** @template T @param {() => T} each */
    list(each){
        return Array.from({ length: this.next() }, each);
    }
}

/** `GPUMapMode.READ`. */
const READ = 1;

/**
 * The functions a core imports as `gpu`, over a device. `connect` gives it the core, before its
 * first call.
 *
 * @param {any} device  a GPUDevice
 * @param {(image: any) => void} [show]  puts a picture where it is seen
 * @param {(texture: any, number: number) => boolean} [leaves]  told of each texture let go of:
 *     whether it is another's too, and not to be destroyed
 */
export function createPlayer(device, show, leaves = ()=>false){
    /** @type {any[]} */
    const own = [];
    /** @type {any[]} */
    const given = [];
    /** @type {Core | null} */
    let core = null;
    let words = new Uint32Array(0);
    let floats = new Float32Array(0);
    /** The memory's words: it may have grown since. */
    const look = ()=>{
        const { buffer } = /** @type {Core} */ (core).memory;
        if (words.buffer !== buffer)
        {
            words = new Uint32Array(buffer);
            floats = new Float32Array(buffer);
        }
    };
    /** @param {number} number @returns {any} */
    const named = number=>(number >>> 31 === 0 ? own[number] : given[number & 0x7fffffff]);

    /** @param {Words} from */
    const entry = from=>{
        const [binding, visibility, kind] = [from.next(), from.next(), from.next()];
        const [a, b, c] = [from.next(), from.next(), from.next()];
        return kind === LAYOUT_BUFFER ? { binding, visibility, buffer: {
            type: NAMES.bufferBinding[a], minBindingSize: b, hasDynamicOffset: c !== 0 } }
            : kind === LAYOUT_STORAGE ? { binding, visibility, storageTexture: {
                access: NAMES.access[a], viewDimension: NAMES.viewDimension[b],
                format: NAMES.format[c] } }
                : kind === LAYOUT_TEXTURE ? { binding, visibility, texture: {
                    sampleType: NAMES.sampled[a], viewDimension: NAMES.viewDimension[b],
                    multisampled: c !== 0 } }
                    : { binding, visibility, sampler: { type: NAMES.samplerBinding[a] } };
    };
    /** @param {Words} from */
    const blendPart = from=>({ operation: from.name(NAMES.blendOp),
        srcFactor: from.name(NAMES.blendFactor), dstFactor: from.name(NAMES.blendFactor) });
    /** @param {Words} from */
    const target = from=>{
        const format = from.name(NAMES.format);
        const writeMask = from.next();
        const blends = from.next() !== 0;
        const blend = { color: blendPart(from), alpha: blendPart(from) };
        return format ? { format, writeMask, ...blends ? { blend } : {} } : null;
    };
    /** @param {Words} from */
    const face = from=>({ compare: from.name(NAMES.compare), failOp: from.name(NAMES.stencilOp),
        depthFailOp: from.name(NAMES.stencilOp), passOp: from.name(NAMES.stencilOp) });
    /** @param {Words} from */
    const depthState = from=>{
        const format = from.name(NAMES.format);
        const state = { format, depthWriteEnabled: from.next() !== 0,
            depthCompare: from.name(NAMES.compare), stencilFront: face(from),
            stencilBack: face(from), stencilReadMask: from.next(), stencilWriteMask: from.next(),
            depthBias: from.next() | 0, depthBiasSlopeScale: from.float(),
            depthBiasClamp: from.float() };
        return format ? { depthStencil: state } : {};
    };
    /** @param {Words} from */
    const pipelineLayout = from=>device.createPipelineLayout({
        bindGroupLayouts: from.list(()=>named(from.next())) });
    /** @param {Words} from */
    const pipeline = from=>{
        const layout = pipelineLayout(from);
        const vertex = { module: named(from.next()) };
        const fragment = named(from.next());
        const buffers = from.list(()=>({ arrayStride: from.next(),
            stepMode: from.next() === 0 ? 'vertex' : 'instance',
            attributes: from.list(()=>({ shaderLocation: from.next(), offset: from.next(),
                format: from.name(NAMES.vertexFormat) })) }));
        const targets = from.list(()=>target(from));
        const topology = from.name(NAMES.topology);
        const strip = from.name(NAMES.indexFormat);
        const primitive = { topology, ...strip ? { stripIndexFormat: strip } : {},
            cullMode: from.name(NAMES.cull), frontFace: from.next() === 0 ? 'cw' : 'ccw',
            unclippedDepth: from.next() !== 0 };
        return { layout, vertex: { ...vertex, buffers },
            ...fragment ? { fragment: { module: fragment, targets } } : {}, primitive,
            ...depthState(from), multisample: { count: from.next(), mask: from.next(),
                alphaToCoverageEnabled: from.next() !== 0 } };
    };
    /** @param {Words} from */
    const compute = from=>({ layout: pipelineLayout(from),
        compute: { module: named(from.next()) } });
    /** The core told of what it asked for and went on without. @param {number} kind
     * @param {number} number @param {Error} [refused] */
    const tell = (kind, number, refused)=>
        /** @type {Core} */ (core).done?.(kind, number, refused ? 0 : 1, refused?.message);

    /** How each kind is made, by its number. @type {((from: Words) => any)[]} */
    const makers = [
        from=>device.createBuffer({ size: from.next(), usage: from.next() }),
        from=>device.createTexture({ format: from.name(NAMES.format),
            dimension: from.next() === 3 ? '3d' : '2d', size: [from.next(), from.next(),
                from.next()], mipLevelCount: from.next(), sampleCount: from.next(),
            usage: from.next(), viewFormats: from.list(()=>from.name(NAMES.format)) }),
        from=>named(from.next()).createView({ format: from.name(NAMES.format) || undefined,
            dimension: from.name(NAMES.viewDimension), baseMipLevel: from.next(),
            mipLevelCount: from.next(), baseArrayLayer: from.next(), arrayLayerCount: from.next(),
            aspect: from.name(NAMES.aspect) }),
        from=>device.createSampler({ addressModeU: from.name(NAMES.address),
            addressModeV: from.name(NAMES.address), addressModeW: from.name(NAMES.address),
            magFilter: from.name(NAMES.filter), minFilter: from.name(NAMES.filter),
            mipmapFilter: from.name(NAMES.filter), lodMinClamp: from.float(),
            lodMaxClamp: from.float(), compare: from.name(NAMES.compare) || undefined,
            maxAnisotropy: from.next() }),
        from=>device.createShaderModule({ code: utf8.decode(
            new Uint8Array(words.buffer, from.next(), from.next())) }),
        from=>device.createBindGroupLayout({ entries: from.list(()=>entry(from)) }),
        from=>device.createRenderPipeline(pipeline(from)),
        from=>device.createComputePipeline(compute(from)),
        from=>device.createBindGroup({ layout: named(from.next()), entries: from.list(()=>{
            const [binding, isBuffer] = [from.next(), from.next() !== 0];
            const [object, offset, size] = [named(from.next()), from.next(), from.next()];
            return { binding, resource: isBuffer
                ? { buffer: object, offset, size: size || undefined } : object };
        }) }),
        from=>device.createQuerySet({ type: 'occlusion', count: from.next() }),
    ];

    // What a frame's commands are played with, written over: a draw makes nothing.
    const offsets = new Uint32Array(OFFSETS);
    const blend = { r: 0, g: 0, b: 0, a: 0 };
    const colours = Array.from({ length: COLOURS }, ()=>({ view: /** @type {any} */ (null),
        resolveTarget: /** @type {any} */ (undefined), loadOp: 'load', storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 }, depthSlice: /** @type {any} */ (undefined) }));
    const depth = { view: /** @type {any} */ (null), depthLoadOp: /** @type {any} */ (undefined),
        depthStoreOp: /** @type {any} */ (undefined), depthClearValue: 0, depthReadOnly: false,
        stencilLoadOp: /** @type {any} */ (undefined),
        stencilStoreOp: /** @type {any} */ (undefined), stencilClearValue: 0,
        stencilReadOnly: false };
    const pass = { colorAttachments: /** @type {any[]} */ ([]),
        depthStencilAttachment: /** @type {any} */ (undefined),
        occlusionQuerySet: /** @type {any} */ (undefined) };
    const texels = { buffer: /** @type {any} */ (null), offset: 0, bytesPerRow: 0,
        rowsPerImage: 0 };
    const places = [0, 1].map(()=>({ texture: /** @type {any} */ (null), mipLevel: 0,
        origin: [0, 0, 0], aspect: 'all' }));
    const size = [0, 0, 0];

    /** A texture's place, its six words at `i`. @param {number} which @param {number} i */
    const placed = (which, i)=>{
        const place = places[which];
        place.texture = named(words[i]);
        place.mipLevel = words[i + 1];
        place.origin[0] = words[i + 2];
        place.origin[1] = words[i + 3];
        place.origin[2] = words[i + 4];
        place.aspect = NAMES.aspect[words[i + 5]];
        return place;
    };
    /** How texels lie, its three words at `i`. @param {any} buffer @param {number} i */
    const laid = (buffer, i)=>{
        texels.buffer = buffer;
        texels.offset = words[i];
        texels.bytesPerRow = words[i + 1];
        texels.rowsPerImage = words[i + 2];
        return texels;
    };
    /** @param {number} i */
    const sized = i=>{
        size[0] = words[i];
        size[1] = words[i + 1];
        size[2] = words[i + 2];
        return size;
    };
    /** A pass's images, its words from `i` on; answers where they end. @param {number} i */
    const images = i=>{
        pass.occlusionQuerySet = named(words[i]);
        const count = words[i + 1];
        pass.colorAttachments.length = count;
        i += 2;
        for (let at = 0; at < count; at++, i += 9)
        {
            const colour = colours[at];
            colour.view = named(words[i]);
            colour.resolveTarget = named(words[i + 1]);
            colour.loadOp = LOAD[words[i + 2]];
            colour.storeOp = STORE[words[i + 3]];
            colour.clearValue.r = floats[i + 4];
            colour.clearValue.g = floats[i + 5];
            colour.clearValue.b = floats[i + 6];
            colour.clearValue.a = floats[i + 7];
            colour.depthSlice = words[i + 8] === 0 ? undefined : words[i + 8] - 1;
            pass.colorAttachments[at] = colour.view ? colour : null;
        }
        depth.view = named(words[i]);
        pass.depthStencilAttachment = depth.view ? depth : undefined;
        const [depthIs, stencilIs] = [words[i + 1], words[i + 5]];
        depth.depthReadOnly = depthIs === READ_ONLY;
        depth.depthLoadOp = depthIs === DRAWN ? LOAD[words[i + 2]] : undefined;
        depth.depthStoreOp = depthIs === DRAWN ? STORE[words[i + 3]] : undefined;
        depth.depthClearValue = floats[i + 4];
        depth.stencilReadOnly = stencilIs === READ_ONLY;
        depth.stencilLoadOp = stencilIs === DRAWN ? LOAD[words[i + 6]] : undefined;
        depth.stencilStoreOp = stencilIs === DRAWN ? STORE[words[i + 7]] : undefined;
        depth.stencilClearValue = words[i + 8];
        return i + 9;
    };

    /** The commands from `i` to `end`, encoded. @param {any} encoder @param {number} i
     * @param {number} end */
    const play = (encoder, i, end)=>{
        /** @type {any} */
        let into = null;
        while (i < end)
        {
            switch (words[i++])
            {
                case PASS:
                    i = images(i);
                    into = encoder.beginRenderPass(pass);
                    break;
                case END:
                    into.end();
                    break;
                case PIPELINE:
                    into.setPipeline(named(words[i++]));
                    break;
                case GROUP: {
                    const count = words[i + 2];
                    for (let at = 0; at < count; at++)
                    {
                        offsets[at] = words[i + 3 + at];
                    }
                    into.setBindGroup(words[i], named(words[i + 1]), offsets, 0, count);
                    i += 3 + count;
                    break;
                }
                case VERTICES:
                    into.setVertexBuffer(words[i], named(words[i + 1]), words[i + 2], words[i + 3]);
                    i += 4;
                    break;
                case INDICES:
                    into.setIndexBuffer(named(words[i]), NAMES.indexFormat[words[i + 1]],
                        words[i + 2], words[i + 3]);
                    i += 4;
                    break;
                case VIEWPORT:
                    into.setViewport(floats[i], floats[i + 1], floats[i + 2], floats[i + 3],
                        floats[i + 4], floats[i + 5]);
                    i += 6;
                    break;
                case SCISSOR:
                    into.setScissorRect(words[i], words[i + 1], words[i + 2], words[i + 3]);
                    i += 4;
                    break;
                case BLEND:
                    blend.r = floats[i];
                    blend.g = floats[i + 1];
                    blend.b = floats[i + 2];
                    blend.a = floats[i + 3];
                    into.setBlendConstant(blend);
                    i += 4;
                    break;
                case STENCIL:
                    into.setStencilReference(words[i++]);
                    break;
                case DRAW:
                    into.draw(words[i], words[i + 1], words[i + 2], words[i + 3]);
                    i += 4;
                    break;
                case DRAW_INDEXED:
                    into.drawIndexed(words[i], words[i + 1], words[i + 2], words[i + 3] | 0,
                        words[i + 4]);
                    i += 5;
                    break;
                case DRAW_INDIRECT:
                    into.drawIndirect(named(words[i]), words[i + 1]);
                    i += 2;
                    break;
                case DRAW_INDEXED_INDIRECT:
                    into.drawIndexedIndirect(named(words[i]), words[i + 1]);
                    i += 2;
                    break;
                case COUNT:
                    into.beginOcclusionQuery(words[i++]);
                    break;
                case COUNT_END:
                    into.endOcclusionQuery();
                    break;
                case COMPUTE_PASS:
                    into = encoder.beginComputePass();
                    break;
                case DISPATCH:
                    into.dispatchWorkgroups(words[i], words[i + 1], words[i + 2]);
                    i += 3;
                    break;
                case DISPATCH_INDIRECT:
                    into.dispatchWorkgroupsIndirect(named(words[i]), words[i + 1]);
                    i += 2;
                    break;
                case COPY_BUFFER:
                    encoder.copyBufferToBuffer(named(words[i]), words[i + 1], named(words[i + 2]),
                        words[i + 3], words[i + 4]);
                    i += 5;
                    break;
                case BUFFER_TO_IMAGE:
                    encoder.copyBufferToTexture(laid(named(words[i]), i + 1), placed(0, i + 4),
                        sized(i + 10));
                    i += 13;
                    break;
                case IMAGE_TO_BUFFER:
                    encoder.copyTextureToBuffer(placed(0, i + 4), laid(named(words[i]), i + 1),
                        sized(i + 10));
                    i += 13;
                    break;
                case IMAGE_TO_IMAGE:
                    encoder.copyTextureToTexture(placed(0, i), placed(1, i + 6), sized(i + 12));
                    i += 15;
                    break;
                case RESOLVE_COUNTS:
                    encoder.resolveQuerySet(named(words[i]), words[i + 1], words[i + 2],
                        named(words[i + 3]), words[i + 4]);
                    i += 5;
                    break;
                case CLEAR_BUFFER:
                    encoder.clearBuffer(named(words[i]), words[i + 1], words[i + 2]);
                    i += 3;
                    break;
                default:
                    throw new Error(`gpu-core: no command ${words[i - 1]} at word ${i - 1}`);
            }
        }
    };

    return {
        /** What the core imports as `gpu`. */
        table: {
            /** @param {number} kind @param {number} number @param {number} at */
            make(kind, number, at){
                look();
                own[number] = makers[kind](new Words(words, floats, at >>> 2));
            },
            /** A pipeline made aside: `done` says when it can be named, or that it never can.
             * @param {number} kind @param {number} number @param {number} at */
            compile(kind, number, at){
                look();
                const from = new Words(words, floats, at >>> 2);
                const made = kind === KIND.COMPUTE
                    ? device.createComputePipelineAsync(compute(from))
                    : device.createRenderPipelineAsync(pipeline(from));
                made.then((/** @type {any} */ object)=>{
                    own[number] = object;
                    tell(kind, number);
                }, (/** @type {Error} */ why)=>tell(kind, number, why));
            },
            /** @param {number} number */
            show(number){
                show?.(named(number));
            },
            /** A mapped buffer's bytes into the core's memory, whenever they come.
             * @param {number} number @param {number} offset @param {number} at
             * @param {number} bytes */
            read(number, offset, at, bytes){
                const buffer = named(number);
                buffer.mapAsync(READ, offset, bytes).then(()=>{
                    look();
                    new Uint8Array(words.buffer, at >>> 0, bytes)
                        .set(new Uint8Array(buffer.getMappedRange(offset, bytes)));
                    buffer.unmap();
                    tell(KIND.BUFFER, number);
                }, (/** @type {Error} */ why)=>tell(KIND.BUFFER, number, why));
            },
            /** @param {number} _ @param {number} number */
            drop(_, number){
                const one = named(number);
                // A buffer, a texture and a set of counts have it; the others are let go of alone.
                leaves(one, number) || one.destroy?.();
                (number >>> 31 === 0 ? own : given)[number & 0x7fffffff] = undefined;
            },
            /** @param {number} number @param {number} offset @param {number} at
             * @param {number} bytes */
            write(number, offset, at, bytes){
                look();
                device.queue.writeBuffer(named(number), offset, words.buffer, at >>> 0, bytes);
            },
            /** @param {number} where @param {number} at @param {number} bytes */
            write_image(where, at, bytes){
                look();
                const i = where >>> 2;
                device.queue.writeTexture(placed(0, i), new Uint8Array(words.buffer, at >>> 0,
                    bytes), laid(undefined, i + 6), sized(i + 9));
            },
            /** @param {number} at @param {number} count */
            run(at, count){
                look();
                const encoder = device.createCommandEncoder();
                play(encoder, at >>> 2, (at >>> 2) + count);
                device.queue.submit([encoder.finish()]);
            },
        },
        /** @param {Core} of  the core's exports */
        connect(of){
            core = of;
        },
        /**
         * An object made outside the core, by the number its maker gives it: below 2^31, and the
         * core's with the top bit set. None lets go of it, and destroys nothing.
         *
         * @param {number} number @param {any} object @returns {number}  as the core names it
         */
        adopt(number, object){
            given[number] = object ?? undefined;
            return (number | MADE_OUTSIDE) >>> 0;
        },
        /** The object a number names. */
        named,
        /** Lets go of all it made. */
        close(){
            own.splice(0).forEach(one=>leaves(one, 0) || one?.destroy?.());
            given.splice(0).forEach(one=>leaves(one, 0));
        },
    };
}
