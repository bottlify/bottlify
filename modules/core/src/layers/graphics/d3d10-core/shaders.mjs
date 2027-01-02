/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D 10 and 11's shaders by the core in Rust, asked as `d3d10/wgsl.js` is: the same
 * functions, answering the same. A shader's body stays in Rust: what a translation is made of goes
 * with it, and a link reads it again.
 * cold: a shader's making, and a pipeline's.
 */

import { utf8 } from '../../../system/text.js';
import {
    BLEND_FACTOR, BLEND_OP, COMPARE, CULL, STENCIL_OP,
} from '../d3d10/pipeline-names.js';

/** @typedef {import('../d3d10/wgsl.js').TranslatedShader} TranslatedShader */
/** @typedef {import('../d3d10/wgsl.js').BindGroupLayoutEntry} Entry */
/** @typedef {import('../d3d10/wgsl.js').GeometryStage} GeometryStage */
/** @typedef {import('../d3d10/wgsl.js').LinkedHull['stage']} HullStage */
/** @typedef {import('../d3d10/wgsl.js').LinkedProgram} LinkedProgram */
/** @typedef {import('../d3d10/dxbc.js').DxbcContainer} Container */
/** @typedef {import('../d3d10/dxbc.js').SignatureElement} Element */
/** @typedef {NonNullable<Parameters<typeof import('../d3d10/wgsl.js').translateShader>[1]>}
 *     Options */
/** @typedef {NonNullable<Parameters<typeof import('../d3d10/wgsl.js').linkProgram>[2]>} Linking */

/** @typedef {import('../d3d10/pipeline-description.js').PipelineAsked} PipelineAsked */
/** @typedef {import('../d3d10/pipeline-description.js').PipelineMade} PipelineMade */
/** @typedef {import('../d3d10/pipeline-description.js').PipelineRefused} PipelineRefused */

/** What a translation is made of: a program and its options, or a vertex shader that hands its
 * vertices on. @typedef {{ container: () => Container, options: Options }
 *     | { vertices: number, of: Source }} Source */
/** @typedef {TranslatedShader & { source: Source, own: Entry[] }} Translated */
/** The functions of `d3d10/wgsl.js` both have. @typedef {Pick<typeof import('../d3d10/wgsl.js'),
 *     'ownEntries' | 'linkProgram' | 'linkDomain' | 'linkGeometryDraw' | 'linkCompute'
 *     | 'geometryStage' | 'passThroughGeometry' | 'linkGeometry' | 'linkHull'
 *     | 'linkVertexPatches' | 'linkDomainPositions'>} Links */
/**
 * What a renderer asks of either translator. `later`: the same container, asked for again at each
 * link by the one that keeps no body; `source` says a translation is such a one's.
 *
 * @typedef {Links & { translateShader: (container: Container, options?: Options,
 *         later?: () => Container) => TranslatedShader & { source?: Source },
 *     describePipeline?: (asked: PipelineAsked) => PipelineMade | PipelineRefused }} Shaders
 */

const STRUCTURES = /** @type {const} */ (['typed', 'raw', 'structured']);
const BUFFERS = ['uniform', 'storage', 'read-only-storage'];
const SAMPLED = ['float', 'unfilterable-float', 'depth', 'sint', 'uint'];
const DIMENSIONS = ['2d', '2d-array', '3d', 'cube', 'cube-array'];
const FILTERS = ['filtering', 'non-filtering', 'comparison'];
const DOMAINS = /** @type {const} */ (['isoline', 'tri', 'quad']);
/** A target's scalar, as a request numbers it. @type {Record<string, number>} */
const SCALARS = { f32: 0, u32: 1, i32: 2 };

const floatIn = new Float32Array(1);
const floatBits = new Uint32Array(floatIn.buffer);
/** @param {number} value */
const bitsOf = value=>{
    floatIn[0] = value;
    return floatBits[0];
};

/** @param {number} bits */
const floatOf = bits=>{
    floatBits[0] = bits;
    return floatIn[0];
};

/** D3D10_INPUT_PER_INSTANCE_DATA. */
const PER_INSTANCE = 1;
/** The memory the core keeps between two requests: a module's never shrinks, so after a shader that
 * took more the next is asked of a new instance. */
const MOST_BYTES = 4 << 20;
/** The core's instance, which holds nothing between two requests.
 * @typedef {{ core: any, fresh: () => any }} Held */
/** SHADER_KIND's. */
const GEOMETRY = 2;
/** A stage that binds and keeps nothing. @type {Omit<Translated, 'source' | 'body'>} */
const NOTHING = Object.freeze({ kind: 0, inputs: [], outputs: [], constantBuffers: [],
    textures: [], samplers: [], uavs: [], sharedMemory: [], temps: 0, indexableTemps: [],
    immediateConstants: [], helpers: [], unsupported: [], threadGroup: [1, 1, 1],
    inputRegisters: 0, outputRegisters: 0, writesDepth: false, own: [] });

/** A name of a semantic, a format or an operator: a character a byte. @param {string} name */
const nameBytes = name=>Uint8Array.from(name, one=>one.charCodeAt(0));

/** A request, written in order as `wire.rs` reads it. */
class Request {
    /** @type {(number | Uint8Array)[]} */
    #parts = [];
    #size = 0;

    /** @param {...number} words */
    words(...words){
        this.#parts.push(...words);
        this.#size += words.length;
        return this;
    }
    /** @param {Uint8Array} bytes */
    bytes(bytes){
        this.#parts.push(bytes.length, bytes);
        this.#size += 1 + Math.ceil(bytes.length / 4);
        return this;
    }
    /** @param {string} text */
    text(text){
        return this.bytes(nameBytes(text));
    }
    /** @template T @param {readonly T[]} all @param {(one: T) => void} each */
    list(all, each){
        this.words(all.length);
        all.forEach(each);
        return this;
    }
    /** @template T @param {T | null | undefined} one @param {(one: T) => void} each */
    option(one, each){
        this.words(one ? 1 : 0);
        if (one)
        {
            each(one);
        }
        return this;
    }

    /** @param {Container} container */
    container({ bytes }){
        if (!bytes)
        {
            throw new Error('a shader is asked for without its bytes');
        }
        return this.bytes(bytes);
    }
    /** @param {Source | null} source @returns {this} */
    shader(source){
        if (!source)
        {
            return this.words(0);
        }
        if ('of' in source)
        {
            return this.words(2, source.vertices).shader(source.of);
        }
        const { container, options } = source;
        this.words(1).container(container());
        for (const slots of [options.multisampled, options.depth, options.stencil])
        {
            this.list(slots ?? [], slot=>this.words(slot));
        }
        this.list(Object.entries(options.samplerBias ?? {}),
            ([slot, bias])=>this.words(Number(slot), bitsOf(bias)));
        this.list(Object.entries(options.constantSizes ?? {}),
            ([slot, size])=>this.words(Number(slot), size));
        this.list(Object.entries(options.uavFormats ?? {}),
            ([slot, format])=>this.words(Number(slot)).text(format));
        return this.option(options.interfaces, all=>this.list(all, one=>
            this.option(one, ({ table, data })=>this.words(table, ...data))));
    }
    /** @param {readonly Element[]} all */
    elements(all){
        return this.list(all, one=>this.text(one.name).words(one.index,
            one.systemValue, one.componentType, one.register, one.mask, one.readWriteMask,
            one.stream ?? 0));
    }
    /** @param {GeometryStage} stage */
    geometry(stage){
        return this.words(stage.inputVertices, stage.outputVertices, stage.maxOut, stage.instances)
            .list(stage.streams, one=>this.words(one))
            .words(stage.inputRegisters, stage.outputRegisters);
    }
    /** @param {HullStage} stage */
    patch(stage){
        return this.words(DOMAINS.indexOf(stage.domain), stage.partitioning, stage.output,
            stage.inputPoints, stage.outputPoints, stage.inputRegisters, stage.outputRegisters,
            stage.constantRegisters);
    }
    /** @param {Linking} linking */
    linking(linking){
        const { vertexPull: pull } = linking;
        /** @param {{ index: number, count: number }} pass */
        const pass = ({ index, count })=>this.words(index, count);
        return this.option(linking.targets, all=>this.list(all, one=>this.words(one)))
            .list(Object.entries(linking.targetScalars ?? {}),
                ([slot, scalar])=>this.words(Number(slot), SCALARS[scalar]))
            .option(linking.depthBias, ({ units, slope, clamp })=>
                this.words(bitsOf(units), bitsOf(slope), bitsOf(clamp)))
            .option(pull, ({ streams, attributes, vertexBase })=>this.words(vertexBase ? 1 : 0)
                .list(streams, ({ stepMode, rate })=>
                    this.words(stepMode === 'vertex' ? 0 : 1, rate))
                .list(attributes, one=>this.text(one.semantic)
                    .words(one.index, one.stream, one.offset).text(one.format)))
            .option(linking.layerPass, pass).option(linking.viewportPass, pass)
            .words(linking.alphaCoverage ? 1 : 0, linking.sampleCount ?? 1)
            .option(linking.earlyDepth, ({ compare, multisampled })=>
                this.text(compare).words(multisampled ? 1 : 0))
            .words(linking.dualSource ? 1 : 0, linking.clipDistances === true ? 1 : 0,
                linking.primitiveIndex ? 1 : 0);
    }

    /** A pass, written as an index over a count. @param {string} pass */
    #pass(pass){
        return this.option(pass, one=>this.words(...one.split('/').map(Number)));
    }
    /** @param {any} face */
    #face(face){
        return this.words(face.StencilFunc, face.StencilFailOp, face.StencilDepthFailOp,
            face.StencilPassOp);
    }
    /** @param {PipelineAsked} asked */
    pipeline(asked){
        const { rasterizer: raster, depthStencil: depth, blend, device } = asked;
        this.list(asked.inputLayout.elements, one=>this.text(one.SemanticName).words(
            one.SemanticIndex ?? 0, one.Format, one.InputSlot, one.AlignedByteOffset,
            one.InputSlotClass === PER_INSTANCE ? 1 : 0, one.InstanceDataStepRate ?? 1))
            .list(asked.strides, stride=>this.words(stride ?? 0))
            .words(asked.indirect ? 1 : 0);
        this.words(asked.targetFormats.length);
        asked.targetFormats.forEach((format, index)=>this.option(format, one=>this.text(one))
            .words(asked.targetWriteMasks[index]));
        this.option(asked.depthFormat, one=>this.text(one))
            .words(asked.depthReadOnly, asked.sampleCount)
            .#pass(asked.layerPass).#pass(asked.viewportPass)
            .option(asked.earlyDepth, one=>this.text(one.split(':')[0])
                .words(one.endsWith(':ms') ? 1 : 0))
            .words(raster.FillMode, raster.CullMode, raster.FrontCounterClockwise ? 1 : 0,
                raster.DepthBias, bitsOf(raster.DepthBiasClamp),
                bitsOf(raster.SlopeScaledDepthBias), raster.DepthClipEnable ? 1 : 0)
            .words(depth.DepthEnable ? 1 : 0, depth.DepthWriteMask, depth.DepthFunc,
                depth.StencilEnable ? 1 : 0, depth.StencilReadMask, depth.StencilWriteMask)
            .#face(depth.FrontFace).#face(depth.BackFace);
        return this.words(blend.alphaToCoverage ? 1 : 0)
            .list(blend.targets, one=>this.words(one.BlendEnable ? 1 : 0, one.BlendOp, one.SrcBlend,
                one.DestBlend, one.BlendOpAlpha, one.SrcBlendAlpha, one.DestBlendAlpha,
                one.RenderTargetWriteMask))
            .words(device.dualSource ? 1 : 0, device.clips ? 1 : 0, device.float32Blending ? 1 : 0,
                device.unclips ? 1 : 0, device.numbers ? 1 : 0);
    }

    /** Sent, and its reply. @param {Held} held @param {string} name */
    ask(held, name){
        const { core } = held;
        const at = core.reserve(this.#size) >>> 0;
        const { buffer } = core.memory;
        const words = new Uint32Array(buffer, at, this.#size);
        let place = 0;
        for (const part of this.#parts)
        {
            if (typeof part === 'number')
            {
                words[place++] = part;
                continue;
            }
            new Uint8Array(buffer, at + place * 4, part.length).set(part);
            place += Math.ceil(part.length / 4);
        }
        const answer = core[name](at, this.#size) >>> 0;
        if (answer === 0)
        {
            throw new Error('a shader whose program is damaged');
        }
        const { buffer: after } = core.memory;
        if (after.byteLength > MOST_BYTES)
        {
            held.core = held.fresh();
        }
        return new Reply(after, answer);
    }
}

/** A reply, read in the order it was written in. */
class Reply {
    #buffer;
    #words;
    #at;

    /** @param {ArrayBuffer} buffer @param {number} at */
    constructor(buffer, at){
        this.#buffer = buffer;
        this.#words = new Uint32Array(buffer);
        this.#at = at / 4;
    }
    word(){
        return this.#words[this.#at++];
    }
    /** @param {number} count */
    some(count){
        const from = this.#at;
        this.#at += count;
        return Array.from(this.#words.subarray(from, this.#at));
    }
    bytes(){
        const length = this.word();
        const bytes = new Uint8Array(this.#buffer, this.#at * 4, length);
        this.#at += Math.ceil(length / 4);
        return bytes;
    }
    text(){
        return utf8.decode(this.bytes());
    }
    /** @template T @param {() => T} each */
    list(each){
        const all = [];
        for (let left = this.word(); left > 0; left--)
        {
            all.push(each());
        }
        return all;
    }
    words(){
        return this.some(this.word());
    }
    texts(){
        return this.list(()=>this.text());
    }

    /** @returns {Entry[]} */
    entries(){
        return this.list(()=>{
            const [binding, visibility, kind] = this.some(3);
            if (kind === 0)
            {
                const [type, least] = this.some(2);
                return { binding, visibility, buffer: { type: BUFFERS[type],
                    ...least ? { minBindingSize: least } : {} } };
            }
            if (kind === 1)
            {
                const [read, dimension] = this.some(2);
                return { binding, visibility, storageTexture: {
                    access: read ? 'read-write' : 'write-only', format: this.text(),
                    viewDimension: DIMENSIONS[dimension] } };
            }
            if (kind === 2)
            {
                const [sampled, dimension, multisampled] = this.some(3);
                return { binding, visibility, texture: { sampleType: SAMPLED[sampled],
                    viewDimension: DIMENSIONS[dimension],
                    ...multisampled ? { multisampled: true } : {} } };
            }
            return { binding, visibility, sampler: { type: FILTERS[this.word()] } };
        });
    }
    module(){
        return { code: this.text(), entries: this.entries(), unsupported: this.texts() };
    }
    /** @template T @param {() => T} each @returns {T | null} */
    option(each){
        return this.word() === 0 ? null : each();
    }
    #part(){
        const [operation, from, to] = this.some(3);
        return { srcFactor: BLEND_FACTOR[from], dstFactor: BLEND_FACTOR[to],
            operation: BLEND_OP[operation] };
    }
    #face(){
        const [compare, fail, depthFail, pass] = this.some(4);
        return { compare: COMPARE[compare], failOp: STENCIL_OP[fail],
            depthFailOp: STENCIL_OP[depthFail], passOp: STENCIL_OP[pass] };
    }
    #depth(){
        const [writes, compare, bias, slope, clamp] = this.some(5);
        const stencil = this.option(()=>{
            const [stencilReadMask, stencilWriteMask] = this.some(2);
            return { stencilReadMask, stencilWriteMask, stencilFront: this.#face(),
                stencilBack: this.#face() };
        });
        return { depthWriteEnabled: writes !== 0, depthCompare: COMPARE[compare], ...stencil,
            depthBias: bias | 0, depthBiasSlopeScale: floatOf(slope),
            depthBiasClamp: floatOf(clamp) };
    }
    /** @param {PipelineAsked} asked @param {string[]} said @returns {PipelineMade} */
    pipeline(asked, said){
        const [vertex, fragment] = [this.text(), this.text()];
        const groups = [this.entries(), this.entries()];
        /** @type {number[]} */
        const slots = [];
        const buffers = this.list(()=>{
            const [slot, arrayStride, instanced] = this.some(3);
            slots.push(slot);
            return { arrayStride, stepMode: instanced ? 'instance' : 'vertex',
                attributes: this.list(()=>{
                    const [shaderLocation, offset] = this.some(2);
                    return { shaderLocation, offset, format: this.text() };
                }) };
        });
        let index = 0;
        const targets = this.list(()=>{
            const format = asked.targetFormats[index++];
            return this.option(()=>{
                const writeMask = this.word();
                const blend = this.option(()=>({ color: this.#part(), alpha: this.#part() }));
                return { format, writeMask, ...blend ? { blend } : {} };
            });
        });
        const [cull, counterClockwise, unclipped, covers] = this.some(4);
        const depth = this.option(()=>this.#depth());
        const { topology } = asked;
        return {
            said, refused: null, vertex, fragment, groups, buffers, slots, targets,
            primitive: { topology, cullMode: CULL[cull],
                frontFace: counterClockwise ? 'ccw' : 'cw',
                ...unclipped ? { unclippedDepth: true } : {},
                ...topology.endsWith('strip') && asked.indexFormat
                    ? { stripIndexFormat: asked.indexFormat } : {} },
            depthStencil: depth && { format: asked.depthFormat, ...depth },
            multisample: { count: asked.sampleCount, mask: asked.sampleMask >>> 0,
                alphaToCoverageEnabled: covers !== 0 },
        };
    }
    /** @returns {HullStage} */
    patch(){
        const [domain, partitioning, output, inputPoints, outputPoints, inputRegisters,
            outputRegisters, constantRegisters] = this.some(8);
        return { domain: DOMAINS[domain], partitioning, output, inputPoints, outputPoints,
            inputRegisters, outputRegisters, constantRegisters };
    }
}

/**
 * A translation as `reply` says it.
 *
 * @param {Container} container @param {Source} source @param {Reply} reply
 * @param {(source: Source) => string} bodyOf
 * @returns {Translated}
 */
function translated(container, source, reply, bodyOf){
    const [temps, inputRegisters, outputRegisters, flags] = reply.some(4);
    /** @param {number} word @param {Record<string, number>} names */
    const said = (word, names)=>Object.fromEntries(Object.entries(names)
        .filter(([, bit])=>(word >>> bit & 1) !== 0).map(([name])=>[name, true]));
    return {
        kind: /** @type {import('../d3d10/dxbc.js').ShaderProgram} */ (container.shader).kind,
        inputs: container.inputs,
        outputs: container.outputs,
        temps,
        inputRegisters,
        outputRegisters,
        writesDepth: (flags & 1) !== 0,
        ...said(flags, { writesMask: 1, readsMask: 2, earlyDepth: 3, rasterizerSamples: 4 }),
        constantBuffers: reply.list(()=>{
            const [slot, size, indexed] = reply.some(3);
            return { slot, size, ...indexed ? { indexed: true } : {} };
        }),
        textures: reply.list(()=>{
            const [slot, dimension, returnType, facts, structure, stride] = reply.some(6);
            return { slot, dimension, returnType, comparison: (facts & 1) !== 0,
                ...said(facts, { multisampled: 1, depth: 2, stencil: 3, sampled: 4 }),
                ...structure === 0 ? {} : { stride,
                    structure: /** @type {'raw' | 'structured'} */ (STRUCTURES[structure]) } };
        }),
        samplers: reply.list(()=>{
            const [slot, facts] = reply.some(2);
            return { slot, comparison: (facts & 1) !== 0, ...said(facts, { nonFiltering: 1 }) };
        }),
        uavs: reply.list(()=>{
            const [slot, structure, dimension, returnType, stride, facts] = reply.some(6);
            const [format, packed] = [reply.text(), reply.text()];
            return { slot, structure: STRUCTURES[structure], dimension, returnType, stride,
                counter: (facts & 1) !== 0, atomic: (facts & 4) !== 0, loaded: (facts & 8) !== 0,
                ...said(facts, { counted: 1, words: 4 }),
                ...format ? { format } : {}, ...packed ? { packed } : {} };
        }),
        sharedMemory: reply.list(()=>{
            const [slot, words, stride, atomic] = reply.some(4);
            return { slot, words, stride, atomic: atomic !== 0 };
        }),
        indexableTemps: reply.list(()=>{
            const [index, size] = reply.some(2);
            return { index, size };
        }),
        immediateConstants: reply.list(()=>reply.some(4)),
        interpolation: Object.fromEntries(reply.list(()=>reply.some(2))),
        threadGroup: reply.words(),
        unboundInterfaces: reply.words(),
        helpers: reply.texts(),
        unsupported: reply.texts(),
        own: reply.entries(),
        // For a dump: a link makes it where it is, and no text of it comes here.
        get body(){
            return bodyOf(source);
        },
        source,
    };
}

/** The functions of `d3d10/wgsl.js` a renderer asks. @param {WebAssembly.Module} module
 * @returns {Shaders} */
export function createShaders(module){
    const fresh = ()=>/** @type {any} */ (new WebAssembly.Instance(module, {}).exports);
    /** @type {Held} */
    const held = { core: fresh(), fresh };
    const ask = ()=>new Request();
    /** @param {TranslatedShader} shader */
    const sourceOf = shader=>/** @type {Translated} */ (shader).source ?? null;

    /** @param {Source} source */
    const bodyOf = source=>ask().shader(source).ask(held, 'shader_body').text();

    /**
     * @param {(request: Request) => Request} first  how the vertices come, and the two shaders
     * @param {Linking} linking @param {(request: Request) => Request} [rest]
     * @returns {LinkedProgram}
     */
    const program = (first, linking, rest = request=>request)=>{
        const reply = rest(first(ask()).linking(linking)).ask(held, 'link_program');
        return {
            vertex: reply.text(),
            fragment: reply.text(),
            groups: [reply.entries(), reply.entries()],
            attributes: reply.list(()=>{
                const location = reply.word();
                const semantic = String.fromCharCode(...reply.bytes());
                const [index, componentType] = reply.some(2);
                return { location, semantic, index, componentType };
            }),
            targets: reply.words(),
            unsupported: reply.texts(), unwritten: reply.texts(),
        };
    };

    return {
        translateShader(container, options = {}, later = ()=>container){
            const source = { container: later, options };
            return translated(container, source, ask().shader(source)
                .ask(held, 'translate_shader'), bodyOf);
        },

        ownEntries: (shader, visibility)=>(/** @type {Translated} */ (shader).own ?? [])
            .map(entry=>({ ...entry, visibility })),

        linkProgram: (vs, ps, linking = {})=>program(request=>request.words(0)
            .shader(sourceOf(vs)).shader(sourceOf(ps)), linking),

        describePipeline(asked){
            const reply = ask().shader(sourceOf(asked.vs)).shader(sourceOf(asked.ps))
                .pipeline(asked).ask(held, 'describe_pipeline');
            const said = reply.texts();
            const refused = reply.word();
            return refused === 0 ? reply.pipeline(asked, said)
                : { said, refused: reply.text(), untranslatable: refused === 1 };
        },

        linkDomain: (ds, _, ps, hull, stage, linking = {})=>program(request=>request.words(1)
            .shader(sourceOf(ds)).shader(sourceOf(ps)), linking,
        request=>request.container(hull).patch(stage)),

        linkGeometryDraw: (gs, stage, stream, ps, linking = {})=>program(request=>request.words(2)
            .shader(sourceOf(gs)).shader(sourceOf(ps)), linking,
        request=>request.words(stream, stage.outputRegisters)),

        linkCompute: cs=>ask().shader(sourceOf(cs)).ask(held, 'link_compute').module(),

        geometryStage(container, gs){
            const reply = ask().container(container).words(gs.inputRegisters, gs.outputRegisters)
                .ask(held, 'geometry_stage');
            const [inputVertices, outputVertices, maxOut, instances] = reply.some(4);
            const streams = reply.words();
            const [inputRegisters, outputRegisters] = reply.some(2);
            return { inputVertices, outputVertices, maxOut, instances, streams, inputRegisters,
                outputRegisters };
        },

        passThroughGeometry(vs, vertices){
            const registers = Math.max(1, vs.outputRegisters);
            const { outputs } = vs;
            const source = { vertices, of: /** @type {Source} */ (sourceOf(vs)) };
            return {
                shader: /** @type {Translated} */ ({ ...NOTHING, kind: GEOMETRY, inputs: outputs,
                    outputs, inputRegisters: registers, outputRegisters: registers, source,
                    get body(){
                        return bodyOf(source);
                    } }),
                stage: { inputVertices: vertices, outputVertices: vertices, maxOut: vertices,
                    instances: 1, streams: [0], inputRegisters: registers,
                    outputRegisters: registers },
            };
        },

        linkGeometry: (gs, stage, { limited, instanced } = {})=>ask().shader(sourceOf(gs))
            .geometry(stage).words(limited ? 1 : 0, instanced ? 1 : 0)
            .ask(held, 'link_geometry').module(),

        linkHull(container){
            const reply = ask().container(container).ask(held, 'link_hull');
            return { ...reply.module(), stage: reply.patch() };
        },

        linkVertexPatches: (vs, inputs, registers, streams)=>{
            const request = ask().shader(sourceOf(vs)).elements(inputs).words(registers);
            return request.list(streams, ({ stepMode, attributes })=>request
                .words(stepMode === 'instance' ? 1 : 0)
                .list(attributes, one=>request.words(one.shaderLocation, one.offset)
                    .text(one.format))).ask(held, 'link_vertex_patches').module();
        },

        linkDomainPositions: (ds, _, hull, stage, inputs, registers)=>ask().shader(sourceOf(ds))
            .container(hull).patch(stage).elements(inputs).words(registers)
            .ask(held, 'link_domain_positions').module(),
    };
}
