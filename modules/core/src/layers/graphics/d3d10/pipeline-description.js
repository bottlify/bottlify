/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The pipeline a draw's state asks for, decided from values alone: which streams the vertex stage
 * reads itself, how the two stages are linked, and every field of the pipeline beside its modules
 * and its layout. It makes nothing on a GPU, so that the core in Rust that answers the same
 * (`d3d10-core/pipeline.rs`) can be held to it.
 * cold: once a pipeline.
 */

import { blendPart } from '../webgpu/internal/blend-part.js';
import {
    D3D10_APPEND_ALIGNED_ELEMENT, D3D10_COMPARISON, D3D10_CULL_MODE, D3D10_DEPTH_WRITE_MASK,
    D3D10_FILL_MODE, D3D10_INPUT_CLASSIFICATION, D3D10_STENCIL_OP, D3D11_DSV_FLAG,
} from './constants.js';
import { SYSTEM_VALUE } from './dxbc.js';
import { PULLED_VERTEX_FORMAT, VERTEX_FORMAT, VERTEX_FORMAT_BYTES } from './gpuformats.js';
import {
    BLEND_FACTOR, BLEND_OP, COMPARE, CULL, DUAL_SOURCE, STENCIL_OP,
} from './pipeline-names.js';

/**
 * What is drawn: `vs` is the stage before the rasterizer, and `fetches` that its vertices come from
 * buffers, by `inputLayout`.
 *
 * @typedef {{ vs: import('./wgsl.js').TranslatedShader, ps: import('./wgsl.js').TranslatedShader,
 *     fetches: boolean, inputLayout: { elements: readonly any[] }, strides: number[],
 *     indirect: boolean, topology: string, indexFormat: string | null }} GeometryAsked
 */
/**
 * What it is drawn into, and the passes of a draw made in several: an index over a count, or ''.
 * `earlyDepth` is an operator, and `:ms` of a multisampled depth, or ''.
 *
 * @typedef {{ targetFormats: (string | null)[], targetWriteMasks: number[],
 *     depthFormat: string | null, depthReadOnly: number, sampleMask: number, sampleCount: number,
 *     layerPass: string, viewportPass: string, earlyDepth: string }} TargetsAsked
 */
/**
 * The descriptions of its states, and what the GPU can do.
 *
 * @typedef {{ rasterizer: any, depthStencil: any,
 *     blend: { alphaToCoverage: boolean, targets: readonly any[] },
 *     device: { dualSource: boolean, clips: boolean, float32Blending: boolean,
 *         unclips: boolean, numbers?: boolean } }} StatesAsked
 * @typedef {GeometryAsked & TargetsAsked & StatesAsked} PipelineAsked
 */
/**
 * `refused` is why there is none, with nothing beside it but `said`, and whether it is the shaders'
 * (`untranslatable`).
 *
 * @typedef {{ said: string[], refused: string, untranslatable: boolean }} PipelineRefused
 * @typedef {{ said: string[], refused: null, vertex: string, fragment: string,
 *     groups: import('./wgsl.js').BindGroupLayoutEntry[][], buffers: any[], slots: number[],
 *     targets: any[], primitive: any, depthStencil: any, multisample: any }} PipelineMade
 */

/** @param {number} a @param {number} b @returns {number} `a` rounded up to a multiple of `b` */
const roundUp = (a, b)=>Math.ceil(a / b) * b;

/**
 * Formats WebGPU blends. An integer target is never blended (Direct3D skips
 * blending for one too), and a 32-bit float one only on a device made with
 * float32-blendable; CheckFormatSupport, which answers before any device
 * draws, does not claim it blendable.
 *
 * @param {string} format @param {boolean} float32  the device blends 32-bit floats
 */
export const blendable = (format, float32)=>!/int$/.test(format)
    && (float32 || !/32float$/.test(format));

/** What a null rasterizer and a null depth-stencil state stand for. */
export const DEFAULT_RASTERIZER = Object.freeze({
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

export const DEFAULT_DEPTH_STENCIL = Object.freeze({
    DepthEnable: true,
    DepthWriteMask: D3D10_DEPTH_WRITE_MASK.ALL,
    DepthFunc: D3D10_COMPARISON.LESS,
    StencilEnable: false,
    StencilReadMask: 0xff,
    StencilWriteMask: 0xff,
    FrontFace: DEFAULT_STENCIL_FACE,
    BackFace: DEFAULT_STENCIL_FACE,
});

/** The normalised depth formats and their bits: a constant depth bias is steps of 2^-bits. */
const UNORM_DEPTH_BITS = Object.freeze(/** @type {Record<string, number>} */ ({
    depth16unorm: 16, depth24plus: 24, 'depth24plus-stencil8': 24,
}));

/**
 * A vertex format's spelling: WebGPU's, or one the vertex stage reads
 * itself (`PULLED_VERTEX_FORMAT`), whose slot is always pulled.
 *
 * @param {number} format
 * @returns {string | undefined}
 */
const vertexFormatOf = format=>VERTEX_FORMAT[format] ?? PULLED_VERTEX_FORMAT[format];

/**
 * The streams the vertex stage reads from storage itself (`VertexPull`), null for none: a stride or
 * an offset WebGPU does not align, a step once every several instances, or any by instance of an
 * indirect draw, whose first instance only the GPU knows. A shader that reads its vertex ID reads
 * the draw's first or base vertex beside them (`vertexBase`).
 *
 * @param {any} inputLayout @param {number[]} strides @param {boolean} indirect
 * @param {readonly any[]} inputs  the vertex shader's
 * @returns {{ pull: import('./wgsl.js').VertexPull, slots: number[] } | null}
 */
export const vertexPullOf = (inputLayout, strides, indirect, inputs)=>{
    const vertexBase = inputs.some((/** @type {any} */ element)=>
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

/** @param {number} a @param {number} b */
const ascending = (a, b)=>a - b;
/** The attribute an element feeds. @param {readonly any[]} attributes @param {any} element */
const attributeOf = (attributes, element)=>attributes.find(one=>
    one.semantic.toUpperCase() === element.SemanticName.toUpperCase()
    && one.index === (element.SemanticIndex ?? 0));
/** An attribute no buffer feeds. @param {readonly any[]} attributes
 * @param {readonly { attributes: any[] }[]} buffers */
const unfedOf = (attributes, buffers)=>attributes.find(attribute=>!buffers.some(buffer=>
    buffer.attributes.some(one=>one.shaderLocation === attribute.location)));
/** @param {Map<number, any>} bySlot @param {number[]} slots */
const inOrder = (bySlot, slots)=>slots.map(slot=>bySlot.get(slot));

/**
 * The vertex buffers of an input layout at a draw's strides, matched by semantic to the shader's
 * attributes, or why there are none. `pulled`: the slots the vertex stage reads itself.
 *
 * @param {any} inputLayout
 * @param {Pick<import('./wgsl.js').LinkedProgram, 'attributes'>} program
 * @param {number[]} strides @param {readonly number[]} pulled
 * @param {(detail: string) => void} diverge
 * @returns {{ buffers: object[], slots: number[] } | string}
 */
export const vertexLayouts = (inputLayout, program, strides, pulled, diverge)=>{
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
        const attribute = attributeOf(program.attributes, element);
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
    const buffers = [...bySlot.values()];
    const unfed = unfedOf(program.attributes, buffers);
    if (unfed)
    {
        return `the input layout has no element for ${unfed.semantic}${unfed.index}`;
    }
    const slots = [...bySlot.keys()].sort(ascending);
    return {
        buffers: inOrder(bySlot, slots),
        slots,
    };
};

/** @param {string} pass */
const passOf = pass=>{
    const [index, count] = pass.split('/').map(Number);
    return { index, count };
};

/** Why a pipeline is not made. */
class Refusal extends Error {}

/** A factor as WebGPU calls it. @param {number} factor @param {boolean} dualSource */
function factorOf(factor, dualSource){
    if (!BLEND_FACTOR[factor] || (DUAL_SOURCE.has(factor) && !dualSource))
    {
        throw new Refusal(`blend factor ${factor} has no counterpart`
            + `${DUAL_SOURCE.has(factor) ? ' without dual-source-blending' : ''}`);
    }
    return BLEND_FACTOR[factor];
}
/** @param {number} operation @param {number} from @param {number} to
 * @param {boolean} dualSource */
const partOf = (operation, from, to, dualSource)=>blendPart(BLEND_OP[operation],
    ()=>factorOf(from, dualSource), ()=>factorOf(to, dualSource));
/** A target's blend, null where it has none. @param {any} target @param {boolean} dualSource */
const blendOf = (target, dualSource)=>(target.BlendEnable
    ? { color: partOf(target.BlendOp, target.SrcBlend, target.DestBlend, dualSource),
        alpha: partOf(target.BlendOpAlpha, target.SrcBlendAlpha, target.DestBlendAlpha,
            dualSource) } : null);

/**
 * A target of the pipeline.
 *
 * @param {PipelineAsked} asked @param {number} index @param {boolean} written
 * @param {boolean} dualSource @param {(detail: string) => void} diverge
 */
function colourTarget(asked, index, written, dualSource, diverge){
    const { targetFormats, targetWriteMasks, blend, device } = asked;
    const format = targetFormats[index];
    if (!format)
    {
        return null;
    }
    const target = blend.targets[index];
    const blended = blendOf(target, dualSource);
    const blends = blendable(format, device.float32Blending);
    if (blended && !blends && !/int$/.test(format))
    {
        diverge(`a ${format} target is drawn unblended: WebGPU blends one only with a`
            + ' device feature');
    }
    return {
        format,
        // A target the shader does not write keeps what it holds.
        writeMask: written ? target.RenderTargetWriteMask & targetWriteMasks[index] : 0,
        ...(blended && blends ? { blend: blended } : {}),
    };
}

/** @param {any} face */
const faceOf = face=>({ compare: COMPARE[face.StencilFunc], failOp: STENCIL_OP[face.StencilFailOp],
    depthFailOp: STENCIL_OP[face.StencilDepthFailOp], passOp: STENCIL_OP[face.StencilPassOp] });

/** @param {PipelineAsked} asked @param {boolean} biased  the fragment stage adds the bias */
function depthStencilOf({ depthFormat, depthReadOnly, depthStencil, rasterizer }, biased){
    if (!depthFormat)
    {
        return null;
    }
    const depthEnabled = depthStencil.DepthEnable;
    return {
        format: depthFormat,
        // A pass over a read-only aspect takes no pipeline
        // that writes it; Direct3D writes nothing there either.
        depthWriteEnabled: depthEnabled
            && depthStencil.DepthWriteMask === D3D10_DEPTH_WRITE_MASK.ALL
            && (depthReadOnly & D3D11_DSV_FLAG.READ_ONLY_DEPTH) === 0,
        depthCompare: depthEnabled ? COMPARE[depthStencil.DepthFunc] : 'always',
        // A format with no stencil makes the stencil test a
        // no-op in Direct3D; WebGPU refuses the pipeline instead.
        ...(depthStencil.StencilEnable && depthFormat.includes('stencil')
            ? {
                stencilFront: faceOf(depthStencil.FrontFace),
                stencilBack: faceOf(depthStencil.BackFace),
                stencilReadMask: depthStencil.StencilReadMask,
                stencilWriteMask: (depthReadOnly & D3D11_DSV_FLAG.READ_ONLY_STENCIL) !== 0
                    ? 0 : depthStencil.StencilWriteMask,
            }
            : {}),
        depthBias: biased ? 0 : rasterizer.DepthBias,
        depthBiasSlopeScale: biased ? 0 : rasterizer.SlopeScaledDepthBias,
        depthBiasClamp: biased ? 0 : rasterizer.DepthBiasClamp,
    };
}

/** How the two stages are linked for a draw. @param {PipelineAsked} asked
 * @param {ReturnType<typeof vertexPullOf>} pulling @param {boolean} dualSource */
function linkingOf(asked, pulling, dualSource){
    const { targetFormats: formats, rasterizer, device } = asked;
    const bound = formats.flatMap((format, index)=>(format ? [index] : []));
    // A constant bias on a normalised depth is n-bit steps in Direct3D;
    // WebGPU leaves its step to the implementation (a 24-bit depth kept as
    // a float steps by the depth's exponent), so the fragment stage adds
    // the whole bias itself.
    const unormBits = UNORM_DEPTH_BITS[asked.depthFormat ?? ''] ?? 0;
    const depthBias = unormBits && rasterizer.DepthBias
        ? { units: rasterizer.DepthBias * 2 ** -unormBits,
            slope: rasterizer.SlopeScaledDepthBias, clamp: rasterizer.DepthBiasClamp }
        : undefined;
    return { targets: bound, depthBias,
        // Each target's scalar, which its output is whatever the shader says.
        targetScalars: Object.fromEntries(bound.map(index=>[index,
            /uint$/.test(formats[index] ?? '') ? 'u32'
                : /sint$/.test(formats[index] ?? '') ? 'i32' : 'f32'])),
        sampleCount: asked.sampleCount,
        alphaCoverage: !!asked.blend.alphaToCoverage && asked.sampleCount === 1,
        clipDistances: device.clips, primitiveIndex: device.numbers,
        ...(asked.layerPass ? { layerPass: passOf(asked.layerPass) } : {}),
        ...(asked.viewportPass ? { viewportPass: passOf(asked.viewportPass) } : {}),
        ...(pulling ? { vertexPull: pulling.pull } : {}),
        ...(dualSource ? { dualSource } : {}),
        ...(asked.earlyDepth ? { earlyDepth: {
            compare: asked.earlyDepth.split(':')[0],
            multisampled: asked.earlyDepth.endsWith(':ms') } } : {}) };
}

/**
 * The pipeline of a draw.
 *
 * @param {PipelineAsked} asked
 * @param {(linking: NonNullable<Parameters<typeof import('./wgsl.js').linkProgram>[2]>) =>
 *     import('./wgsl.js').LinkedProgram} link  links its stages
 * @returns {PipelineMade | PipelineRefused}
 */
export function describePipeline(asked, link){
    /** @type {string[]} */
    const said = [];
    /** @param {string} detail */
    const diverge = detail=>void said.push(detail);
    const { rasterizer, blend, device, topology } = asked;
    const pulling = asked.fetches ? vertexPullOf(asked.inputLayout, asked.strides, asked.indirect,
        asked.vs.inputs) : null;
    // The first target blended by the shader's second output: both
    // outputs go to it (`dualSource` in `linkProgram`).
    const [first] = blend.targets;
    const dualSource = device.dualSource && !!first?.BlendEnable && [first.SrcBlend,
        first.DestBlend, first.SrcBlendAlpha, first.DestBlendAlpha].some(factor=>
        DUAL_SOURCE.has(factor));
    const linking = linkingOf(asked, pulling, dualSource);
    const program = link(linking);
    if (program.unsupported.length > 0)
    {
        return { said, untranslatable: true, refused: 'the shaders cannot be translated:'
            + ` ${program.unsupported.join('; ')}` };
    }
    program.unwritten.forEach(one=>diverge(`the pixel shader reads ${one}, which no stage before it`
        + ' writes: it is zero'));
    // A domain or geometry shader's vertices come from storage, not from buffers.
    const layout = !asked.fetches ? { buffers: [], slots: [] }
        : vertexLayouts(asked.inputLayout, program, asked.strides, pulling?.slots ?? [], diverge);
    if (typeof layout === 'string')
    {
        return { said, untranslatable: false, refused: layout };
    }
    if (rasterizer.FillMode === D3D10_FILL_MODE.WIREFRAME)
    {
        diverge('wireframe fill is drawn solid: the backend has no line rasterisation'
            + ' of a triangle');
    }
    // With clipping off Direct3D 10 clamps depth to the viewport's range,
    // which WebGPU does whether or not it clips.
    const unclipped = !rasterizer.DepthClipEnable && device.unclips;
    if (!rasterizer.DepthClipEnable && !unclipped)
    {
        diverge('depth clipping stays on: turning it off needs a GPU device made with'
            + ' depth-clip-control, which this one was not');
    }
    let targets;
    try
    {
        targets = asked.targetFormats.map((_, index)=>colourTarget(asked, index,
            program.targets.includes(index), dualSource, diverge));
    }
    catch (e){
        if (!(e instanceof Refusal))
        {
            throw e;
        }
        return { said, untranslatable: false, refused: e.message };
    }
    return {
        said, refused: null, vertex: program.vertex, fragment: program.fragment,
        groups: program.groups, buffers: layout.buffers, slots: layout.slots, targets,
        primitive: {
            topology,
            cullMode: CULL[rasterizer.CullMode],
            frontFace: rasterizer.FrontCounterClockwise ? 'ccw' : 'cw',
            ...(unclipped ? { unclippedDepth: true } : {}),
            ...(topology.endsWith('strip') && asked.indexFormat
                ? { stripIndexFormat: asked.indexFormat } : {}),
        },
        depthStencil: depthStencilOf(asked, !!linking.depthBias),
        multisample: {
            count: asked.sampleCount,
            mask: asked.sampleMask >>> 0,
            // One sample covers by alpha in the fragment stage
            // (`linkProgram`'s `alphaCoverage`).
            alphaToCoverageEnabled: !!blend.alphaToCoverage && asked.sampleCount > 1,
        },
    };
}
