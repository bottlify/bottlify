/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The programmable pipeline: a translated vertex and pixel shader, a vertex
 * layout taken from a declaration rather than a format, and the constant
 * files each stage reads.
 *
 * What is decided here and nowhere else:
 *
 * - **A declaration element becomes a vertex attribute** at the location the
 *   translated shader expects it, in the WebGPU format its type is, and the
 *   shader is told the element's shape so it can promote it. The two are
 *   decided together because they have to agree: an attribute delivered as
 *   four unsigned bytes must be read as `vec4<u32>`, or the pipeline fails
 *   to build and the draw silently disappears.
 * - **The vertex stride is the stream's, not the declaration's.** A program
 *   binds a stream at a stride the declaration only has to fit inside, and
 *   an attribute reaching past the stride is refused by the GPU.
 * - **The bind group layouts are fixed by the translation's contract**, so a
 *   pipeline is built once per shader pair and layout, and every draw binds
 *   its blocks into the same groups.
 */

import { KeptBlock } from './kept-block.js';
import { createBuildLog, pipelineDescriptor, pipelineKey, vertexBuffersOf } from './pipeline.js';
import { VERTEX_SAMPLER_BINDING } from '../../d3d9/wgsl.js';

/** @typedef {import('./kept-block.js').UniformBlock} UniformBlock */

/**
 * D3DDECLTYPE -> the WebGPU vertex format, and the shape the shader reads.
 *
 * Two types have no WebGPU counterpart -- the packed ten-bit triples -- and
 * are absent, which refuses a declaration that uses them rather than reading
 * it as something else.
 *
 * @type {Readonly<Record<number, { format: string, components: number,
 *     scalar: 'f32' | 'u32' | 'i32', bgra: boolean, bytes: number }>>}
 */
export const DECLTYPE_ATTRIBUTE = Object.freeze({
    0: { format: 'float32', components: 1, scalar: 'f32', bgra: false, bytes: 4 },
    1: { format: 'float32x2', components: 2, scalar: 'f32', bgra: false, bytes: 8 },
    2: { format: 'float32x3', components: 3, scalar: 'f32', bgra: false, bytes: 12 },
    3: { format: 'float32x4', components: 4, scalar: 'f32', bgra: false, bytes: 16 },
    // A colour is one DWORD of B,G,R,A bytes; the shader puts them back.
    4: { format: 'unorm8x4', components: 4, scalar: 'f32', bgra: true, bytes: 4 },
    5: { format: 'uint8x4', components: 4, scalar: 'u32', bgra: false, bytes: 4 },
    6: { format: 'sint16x2', components: 2, scalar: 'i32', bgra: false, bytes: 4 },
    7: { format: 'sint16x4', components: 4, scalar: 'i32', bgra: false, bytes: 8 },
    8: { format: 'unorm8x4', components: 4, scalar: 'f32', bgra: false, bytes: 4 },
    9: { format: 'snorm16x2', components: 2, scalar: 'f32', bgra: false, bytes: 4 },
    10: { format: 'snorm16x4', components: 4, scalar: 'f32', bgra: false, bytes: 8 },
    11: { format: 'unorm16x2', components: 2, scalar: 'f32', bgra: false, bytes: 4 },
    12: { format: 'unorm16x4', components: 4, scalar: 'f32', bgra: false, bytes: 8 },
    15: { format: 'float16x2', components: 2, scalar: 'f32', bgra: false, bytes: 4 },
    16: { format: 'float16x4', components: 4, scalar: 'f32', bgra: false, bytes: 8 },
});

/**
 * @typedef {Object} VertexElement
 *     One element of a vertex declaration, as the device holds it.
 * @property {number} Stream
 * @property {number} Offset
 * @property {number} Type
 * @property {number} Usage
 * @property {number} UsageIndex
 */

/**
 * @typedef {Object} DeclaredInput
 *     One element the shader wants, and where it is to arrive.
 * @property {number} location
 * @property {number} usage
 * @property {number} usageIndex
 * @property {number} register
 */

/**
 * @typedef {Object} VertexInputLayout
 * @property {number} stride  Stream zero's.
 * @property {{ shaderLocation: number, offset: number, format: string,
 *     stream?: number }[]} attributes
 * @property {{ stream: number, stride: number }[]} [streams]
 *     The further streams read, each a vertex buffer after stream zero's.
 * @property {Map<number, { components: number, scalar: 'f32' | 'u32' | 'i32', bgra: boolean }>}
 *           shapes   By register, for the inputs the declaration supplies.
 */

/**
 * The vertex layout a declaration gives the inputs a shader declares.
 *
 * Each element is read from its own stream, a vertex buffer per stream at the
 * stride that stream is bound with. An input the declaration has no element
 * for is left out, and the shader reads it as the default vertex; an element
 * past its stream's stride is read from the vertex's last bytes
 * (decisions.md); an element of a type WebGPU cannot deliver, or wider than
 * its stream's stride, refuses the whole layout.
 *
 * @param {readonly VertexElement[]} elements
 * @param {readonly DeclaredInput[]} wanted
 * @param {number} stride  Stream zero's.
 * @param {(stream: number) => number} [strideOf]
 *     A further stream's stride; zero reads every vertex from its start.
 * @returns {{ layout: VertexInputLayout | null, error: string | null }}
 */
export function vertexLayoutOf(elements, wanted, stride, strideOf = ()=>0){
    /** @type {VertexInputLayout} */
    const layout = { stride, attributes: [], shapes: new Map() };
    /** @type {Map<number, number>} */
    const streams = new Map();
    for (const input of wanted)
    {
        const element = elements.find(one=>
            one.Usage === input.usage && one.UsageIndex === input.usageIndex);
        if (!element)
        {
            continue;
        }
        const attribute = DECLTYPE_ATTRIBUTE[element.Type];
        if (!attribute)
        {
            return { layout: null, error: `element type ${element.Type}` };
        }
        const own = element.Stream === 0 ? stride : strideOf(element.Stream);
        if (element.Stream !== 0)
        {
            streams.set(element.Stream, own);
        }
        if (own !== 0 && attribute.bytes > own)
        {
            return { layout: null, error: `element past the stride of ${own}` };
        }
        // One declaration bound over vertices of several strides -- a mesh
        // with fewer coordinate sets than the declaration names -- reads what
        // lies past its vertex from the vertex's last bytes: its last set.
        const offset = own !== 0 && element.Offset + attribute.bytes > own
            ? own - attribute.bytes : element.Offset;
        layout.attributes.push({
            shaderLocation: input.location, offset, format: attribute.format,
            ...(element.Stream === 0 ? {} : { stream: element.Stream }),
        });
        layout.shapes.set(input.register, {
            components: attribute.components, scalar: attribute.scalar, bgra: attribute.bgra,
        });
    }
    if (streams.size > 0)
    {
        layout.streams = [...streams.entries()]
            .sort(([left], [right])=>left - right)
            .map(([stream, own])=>({ stream, stride: own }));
    }
    return { layout, error: null };
}

/**
 * A string that names the shapes a layout supplies, for caching a translation
 * that depends on them.
 *
 * @param {VertexInputLayout} layout
 */
export function shapeKey(layout){
    return [...layout.shapes.entries()]
        .sort((left, right)=>left[0] - right[0])
        .map(([register, shape])=>
            `${register}:${shape.components}${shape.scalar}${shape.bgra ? 'b' : ''}`)
        .join(',');
}

/**
 * The float registers a draw's shader reaches, formed for `layConstants`: the program's (the
 * whole file, where one is read by an address), then zero in the renderer's own, to fill.
 *
 * @param {{ floats: Float32Array }} file
 * @param {{ constants: number, ownConstants: number }} shader  registers its block declares,
 *     and of them the program's, the first
 * @param {KeptConstants} kept  the stage's
 * @returns {Float32Array}
 */
export function formConstants(file, shader, kept){
    const floats = kept.floats.form(Math.max(1, shader.constants) * 4, true);
    const own = Math.min(shader.ownConstants * 4, file.floats.length);
    // The same type, which copies bits; a view of the file is kept for each reach.
    floats.set(leadingFloats(file.floats, own, kept));
    floats.fill(0, own);
    return floats;
}

/**
 * Whether a stage's draw reads just what its last draw of the frame did, so that the blocks
 * laid then (`kept.blocks`) stand with nothing formed: the same shader, no constant set since,
 * and the state behind the renderer's own registers as it was.
 *
 * @param {{ sets: number }} file @param {object} shader @param {KeptConstants} kept
 * @param {{ serial: number }} arena @param {number | undefined} state  the state's version
 */
export const constantsStand = (file, shader, kept, arena, state)=>kept.laid.shader === shader
    && state !== undefined && kept.laid.state === state && kept.laid.sets === file.sets
    && kept.laid.file === file && kept.laid.serial === arena.serial;

/**
 * A stage's uniform blocks as its module binds them (`moduleHeader`): the floats formed, then
 * the integers and the booleans, each only where the shader reads one.
 * @param {{ intBits: Float32Array, boolBits: Float32Array, sets: number }} file
 * @param {{ readsInts?: boolean, readsBools?: boolean }} shader
 * @param {KeptConstants} kept
 * @param {Parameters<import('./kept-block.js').KeptBlock['lay']>[0]} arena
 * @param {number} [state]  for `constantsStand`: without it the next draw forms them again
 * @returns {UniformBlock[]}  the stage's one list, filled again by its next draw
 */
export function layConstants(file, shader, kept, arena, state){
    const { blocks, laid } = kept;
    // Till all of them are laid none is: one refused its room leaves another draw's here.
    laid.shader = null;
    let count = 0;
    blocks[count++] = kept.floats.lay(arena);
    if (shader.readsInts)
    {
        kept.ints.form(INT_WORDS, true).set(file.intBits);
        blocks[count++] = kept.ints.lay(arena);
    }
    if (shader.readsBools)
    {
        kept.bools.form(BOOL_WORDS, true).set(file.boolBits);
        blocks[count++] = kept.bools.lay(arena);
    }
    if (blocks.length !== count)
    {
        blocks.length = count;
    }
    laid.shader = kept.floats.keep ? shader : null;
    laid.file = file;
    laid.sets = file.sets;
    laid.state = state;
    laid.serial = arena.serial;
    return blocks;
}

/** Sixteen integer registers of four words, and sixteen booleans of one. */
const INT_WORDS = 64;
const BOOL_WORDS = 16;

/** How many blocks `layConstants` lays for a shader. @param {any} shader */
const blocksOf = shader=>1 + (shader.readsInts ? 1 : 0) + (shader.readsBools ? 1 : 0);

/**
 * A stage's constant blocks as its draws lay them, one after another.
 * @typedef {Object} KeptConstants
 * @property {KeptBlock} floats
 * @property {KeptBlock} ints
 * @property {KeptBlock} bools
 * @property {UniformBlock[]} blocks  what `layConstants` answers
 * @property {{ shader: object | null, file: object | null, sets: number,
 *     state: number | undefined, serial: number }} laid  what the last draw's were laid for:
 *     its shader, the file and its `sets`, the state's version, the arena's frame
 * @property {Float32Array | null} leadingOf  the float file the views below are of
 * @property {Map<number, Float32Array>} leading  views of its first floats, by count
 */

/** @param {boolean} [keep] @returns {KeptConstants} */
export const keptConstants = keep=>({ floats: new KeptBlock(keep), ints: new KeptBlock(keep),
    bools: new KeptBlock(keep), blocks: [],
    laid: { shader: null, file: null, sets: -1, state: undefined, serial: -1 },
    leadingOf: null, leading: new Map() });

/**
 * The first `count` floats of a file, as a view kept from draw to draw: a view made each time
 * was most of what a draw left behind.
 *
 * @param {Float32Array} floats @param {number} count @param {KeptConstants} kept
 */
const leadingFloats = (floats, count, kept)=>{
    if (kept.leadingOf !== floats)
    {
        kept.leadingOf = floats;
        kept.leading.clear();
    }
    let view = kept.leading.get(count);
    if (view === undefined)
    {
        view = floats.subarray(0, count);
        kept.leading.set(count, view);
    }
    return view;
};

/**
 * The view a sampler declared as `type` binds: a WGSL texture type, or the
 * fixed stage's own '2d', 'cube' or '3d'.
 *
 * @param {string} type
 * @returns {string}
 */
export function samplerDimension(type){
    if (type === 'texture_cube<f32>' || type === 'cube')
    {
        return 'cube';
    }
    return type === 'texture_3d<f32>' || type === '3d' ? '3d' : '2d';
}

/**
 * What a translated shader's sampler binds: its dimension (`samplerDimension`),
 * or 'shadow' for a shadow map's, a depth texture and a comparison sampler
 * (`compared`, or the fixed stage's own 'shadow'), or 'depth' for a depth texture read as
 * it is, which no sampler filters (`depthValue`).
 *
 * @param {{ type: string, compared?: boolean, depthValue?: boolean }} entry
 * @returns {string}
 */
const samplerBindingOf = entry=>(entry.compared === true || entry.type === 'shadow'
    ? 'shadow' : entry.depthValue === true ? 'depth' : samplerDimension(entry.type));

/**
 * A sampler group's texture and sampler entries for one binding kind
 * (`samplerBindingOf`).
 *
 * @param {string} kind
 */
const samplerLayoutOf = kind=>(kind === 'shadow'
    ? { texture: { sampleType: 'depth' }, sampler: { type: 'comparison' } }
    : kind === 'depth'
        ? { texture: { sampleType: 'unfilterable-float' }, sampler: { type: 'non-filtering' } }
        : { texture: kind === '2d' ? {} : { viewDimension: kind }, sampler: {} });

/** GPUShaderStage bits. */
const VERTEX_STAGE = 1;
const FRAGMENT_STAGE = 2;

/**
 * The key a program's pipeline is cached under: the state's, and the program's.
 *
 * @param {import('./pipeline.js').PipelineState} state @param {ProgramSource} program
 */
export const programKey = (state, program)=>`${pipelineKey(state)}|${program.key}`;

/**
 * Builds and caches programmable pipelines through the backend's own entry
 * points.
 *
 * @param {Object} options
 * @param {any} options.backend
 * @returns {{ get: (state: import('./pipeline.js').PipelineState, program: ProgramSource,
 *             key?: string) => Promise<any>, stats: () => { built: number, reused: number,
 *             buildMs: number, latest: string[], churn: any[] } }}
 */
export function createProgramCache({ backend }){
    /** @type {import('./object-cache.js').ObjectCache<string, Promise<any>>} */
    const pipelines = backend.createCache('pipeline');
    /**
     * The samplers' dimensions and how many constant blocks each stage binds -> the three
     * group layouts and the pipeline layout.
     *
     * @type {import('./object-cache.js').ObjectCache<string, any>}
     */
    const layouts = backend.createCache('layout');
    const log = createBuildLog();

    /**
     * @param {readonly string[]} dimensions  Each pixel sampler's: '2d', 'cube', '3d' or
     *     'shadow' (`samplerBindingOf`).
     * @param {readonly string[]} [vertexDimensions]  Each vertex sampler's, bound
     *     from VERTEX_SAMPLER_BINDING on.
     * @param {number} [vertexBlocks] @param {number} [pixelBlocks]  constant blocks (`blocksOf`)
     */
    const layoutsFor = (dimensions, vertexDimensions = [], vertexBlocks = 1, pixelBlocks = 1)=>{
        const key = `${vertexBlocks}${pixelBlocks}|${dimensions.join(',')}`
            + (vertexDimensions.length > 0 ? `|v${vertexDimensions.join(',')}` : '');
        const samplerCount = dimensions.length;
        const existing = layouts.get(key);
        if (existing)
        {
            return existing;
        }
        /** @param {number} visibility @param {number} count */
        const constants = (visibility, count)=>backend.createBindGroupLayout({
            label: `constants:${visibility}`,
            entries: Array.from({ length: count }, (_, binding)=>({
                binding, visibility, buffer: { type: 'uniform', hasDynamicOffset: true },
            })),
        });
        /** @type {any[]} */
        const samplerEntries = [];
        for (let index = 0; index < samplerCount; index++)
        {
            const kind = samplerLayoutOf(dimensions[index]);
            samplerEntries.push({ binding: index * 2, visibility: FRAGMENT_STAGE,
                texture: kind.texture });
            samplerEntries.push(
                { binding: index * 2 + 1, visibility: FRAGMENT_STAGE, sampler: kind.sampler });
        }
        vertexDimensions.forEach((dimension, index)=>{
            // A vertex texture is read at a level, never filtered between texels'
            // derivatives, so it binds as a plain sampled texture like the rest.
            const kind = samplerLayoutOf(dimension);
            samplerEntries.push({ binding: VERTEX_SAMPLER_BINDING + index * 2,
                visibility: VERTEX_STAGE, texture: kind.texture });
            samplerEntries.push({ binding: VERTEX_SAMPLER_BINDING + index * 2 + 1,
                visibility: VERTEX_STAGE, sampler: kind.sampler });
        });
        const groups = [
            constants(VERTEX_STAGE, vertexBlocks),
            constants(FRAGMENT_STAGE, pixelBlocks),
            backend.createBindGroupLayout(
                { label: `samplers:${key}`, entries: samplerEntries }),
        ];
        const made = {
            groups,
            pipeline: backend.createPipelineLayout({
                label: `programmable:${key}`,
                bindGroupLayouts: groups,
            }),
        };
        layouts.set(key, made);
        return made;
    };

    /**
     * Apart from the look above, which every draw makes: the closure would cost it a scope.
     *
     * @param {import('./pipeline.js').PipelineState} state
     * @param {ProgramSource} program @param {string} key
     */
    const build = (state, program, key)=>{
        const building = (async()=>{
            const [vertexModule, pixelModule] = await Promise.all([
                backend.createShaderModule({ code: program.vertex.wgsl,
                    text: program.vertex.text, label: `vs:${program.key}` }),
                backend.createShaderModule({ code: program.pixel.wgsl,
                    text: program.pixel.text, label: `ps:${program.key}` }),
            ]);
            const descriptor = pipelineDescriptor(state, null);
            const bound = layoutsFor(program.pixel.samplers.map(samplerBindingOf),
                (program.vertex.samplers ?? []).map(samplerBindingOf),
                blocksOf(program.vertex), blocksOf(program.pixel));
            return {
                bindGroupLayouts: bound.groups,
                gpu: await backend.createRenderPipelineAsync({
                    label: `programmable:${program.key}`,
                    layout: bound.pipeline,
                    vertex: {
                        module: vertexModule,
                        entryPoint: program.vertex.entry,
                        buffers: vertexBuffersOf(program.layout.stride,
                            program.layout.attributes, program.layout.streams,
                            Boolean(state.points)),
                    },
                    fragment: {
                        module: pixelModule,
                        entryPoint: program.pixel.entry,
                        targets: descriptor.targets,
                    },
                    primitive: descriptor.primitive,
                    depthStencil: descriptor.depthStencil,
                    multisample: descriptor.multisample,
                }),
            };
        })();
        log.built(key, building);
        pipelines.set(key, building);
        return building;
    };

    return {
        /**
         * @param {import('./pipeline.js').PipelineState} state
         * @param {ProgramSource} program
         * @param {string} [key]  their `programKey`, for a caller that keeps it
         */
        get(state, program, key = programKey(state, program)){
            const existing = pipelines.get(key);
            if (existing)
            {
                return existing;
            }
            return build(state, program, key);
        },
        stats: ()=>({ built: pipelines.made, reused: pipelines.found, ...log.stats() }),
    };
}

/**
 * @typedef {{ entry: string, wgsl?: string, text?: import('./shader-text.js').ShaderText }}
 *     StageSource  its code, held or by a text that is let go of
 */

/**
 * @typedef {Object} ProgramSource
 *     What a programmable pipeline is built from.
 * @property {string} key   Names the shader pair and the layout, for the cache.
 * @property {StageSource & { samplers?: { index: number, type: string }[] }} vertex
 * @property {StageSource & { samplers: { index: number, type: string }[] }} pixel
 * @property {VertexInputLayout} layout
 */
