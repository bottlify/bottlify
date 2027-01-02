/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a recording GPU is asked to draw, said alike however it was asked: each clear, and each draw
 * by what it reads as its pass runs - its pipeline, its targets, the vertices its counts and its
 * indices name, and what every binding of its groups holds. Where bytes lie, what is bound twice,
 * and how passes and groups are cut are the renderer's own and are not said.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

/** The bindings of the pass that streams vertices out, and the first of its buffers. */
const STREAM_OUT = 9, FIRST_OUT = 5;
/** The bindings of those over the counters alone. */
const COUNTING = 3;
/** The bytes a draw's counts lie in. */
const COUNTS = 256;
/** A module as far as one of its entries needs it, its lines as they may be broken.
 * @param {string} code @param {string} [name]  none of a module of one entry */
const entryOf = (code, name)=>code.split(/(?=@compute)/).filter((part, at)=>at === 0 || !name
    || part.includes(`fn ${name}(`)).join('').replace(/\s+/g, ' ').trim();

/** @param {string} text */
const textHash = text=>createHash('sha256').update(text).digest('hex').slice(0, 12);

/** @param {ArrayLike<number>} bytes  the zeros past the last byte that is none say nothing */
export const hash = bytes=>{
    let end = bytes.length;
    while (end > 0 && bytes[end - 1] === 0)
    {
        end--;
    }
    return end === 0 ? 'zeros' : createHash('sha1').update(Uint8Array.from(
        { length: end }, (_, at)=>bytes[at])).digest('hex').slice(0, 12);
};
/** What the levels and the layers a view has hold now, where the recording GPU keeps them.
 * @param {any} view */
const texelsOf = ({ texture, viewDescriptor: of = {} })=>{
    const held = texture.blocks ?? texture.levels;
    return !held ? 'not kept' : [...held.entries()].filter(([at])=>{
        const [level, layer] = at.split(':').map(Number);
        const [mip, first] = [of.baseMipLevel ?? 0, of.baseArrayLayer ?? 0];
        // A volume's slices are no layers: a view has them all.
        return level >= mip && level < mip + (of.mipLevelCount ?? Infinity)
            && (of.dimension === '3d' || layer >= first
                && layer < first + (of.arrayLayerCount ?? Infinity));
    }).map(([at, bytes])=>`${at}=${hash(bytes)}`).filter(one=>!one.endsWith('=zeros')).sort()
        .join(' ');
};
/** A texture shown, and what is in it. @param {any} texture */
export const shownOf = texture=>`${texture.format} ${texture.width}x${texture.height} ${
    texelsOf({ texture })}`;
/** The sides of the level a view is of. @param {any} view */
const sidesOf = ({ texture, viewDescriptor: of = {} })=>[texture.width, texture.height].map(side=>
    Math.max(1, side >> (of.baseMipLevel ?? 0)));
/** Its text, but of what draws a depth texture's bytes, which each renderer has its own of.
 * @param {any} module */
const codeOf = module=>(module.descriptor.code.includes('fn texelOf(') ? 'depth upload'
    : createHash('sha1').update(module.descriptor.code).digest('hex').slice(0, 12));

const FACE = { compare: 'always', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' };
/** A pipeline with every field WebGPU has a value for where none is given. @param {any} given */
function pipelineOf({ vertex, fragment, primitive, depthStencil: depth, multisample = {} }){
    const targets = fragment.targets.map((/** @type {any} */ one)=>one && [one.format,
        one.writeMask ?? 15, one.blend ?? null]);
    while (targets.length > 0 && !targets.at(-1))
    {
        targets.pop();
    }
    const stencil = depth?.stencilFront && JSON.stringify([depth.stencilFront, depth.stencilBack])
        !== JSON.stringify([FACE, FACE]);
    return {
        vertex: codeOf(vertex.module), fragment: codeOf(fragment.module), targets,
        buffers: (vertex.buffers ?? []).map((/** @type {any} */ one)=>[one.arrayStride, one.stepMode,
            one.attributes.map((/** @type {any} */ each)=>[each.shaderLocation, each.offset,
                each.format])]),
        primitive: [primitive.topology, primitive.stripIndexFormat ?? null,
            primitive.cullMode ?? 'none',
            (primitive.cullMode ?? 'none') === 'none' && (!stencil || JSON.stringify(
                depth.stencilFront) === JSON.stringify(depth.stencilBack)) ? ''
                : primitive.frontFace ?? 'ccw', primitive.unclippedDepth ?? false],
        depth: depth ? [depth.format, depth.depthWriteEnabled, depth.depthCompare,
            depth.depthBias ?? 0, depth.depthBiasSlopeScale ?? 0, depth.depthBiasClamp ?? 0,
            stencil ? [depth.stencilFront,
                depth.stencilBack, depth.stencilReadMask, depth.stencilWriteMask] : null] : null,
        samples: [multisample.count ?? 1, multisample.mask ?? 0xffffffff,
            multisample.alphaToCoverageEnabled ?? false],
    };
}
/** What WebGPU has for what a sampler's descriptor does not say. */
const SAMPLER = { addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge', magFilter: 'nearest', minFilter: 'nearest',
    mipmapFilter: 'nearest', lodMinClamp: 0, lodMaxClamp: 32, maxAnisotropy: 1, compare: '' };
/** @param {any} given  a sampler's descriptor */
const samplerOf = given=>Object.entries(SAMPLER).map(([name, none])=>{
    const value = given[name] ?? none;
    return typeof value === 'number' ? Math.fround(value) : value;
}).join(',');

/** Whether a compute pass is a shader of the program's, or a clear of what one writes. @param {any} call */
const computes = ({ pipeline })=>/csThreadId|\bvar cleared:/.test(
    pipeline.descriptor.compute.module.descriptor.code);
/** Where its buffers are written. @param {any} call @returns {any[]} */
const writtenRanges = ({ bound: groups })=>groups.flatMap((/** @type {any} */ { group, resolved })=>
    group.descriptor.layout.descriptor.entries.filter((/** @type {any} */ { buffer })=>
        buffer?.type === 'storage').map((/** @type {any} */ { binding })=>
        resolved.find((/** @type {any} */ one)=>one.binding === binding)));
/** Bytes of no meaning, other for each run. @param {Uint8Array} bytes @param {number} turn */
const scribble = (bytes, turn)=>{
    for (let at = 0; at < bytes.length; at++)
    {
        bytes[at] = Math.imul(at + 7, turn * 2 + 1) >>> 3;
    }
};
/** Whether a draw writes through views. @param {any} call */
const writes = ({ bound: groups })=>groups.some((/** @type {any} */ { group })=>
    group.descriptor.layout.descriptor.entries.some((/** @type {any} */ one)=>one.storageTexture
        || one.buffer?.type === 'storage'));
/** What a run leaves in the buffers it writes. @param {any} call
 * @param {(buffer: any) => Uint8Array} bytesOf */
const leaves = (call, bytesOf)=>writtenRanges(call).forEach(({ buffer, offset, size })=>
    scribble(bytesOf(buffer).subarray(offset, offset + size), call.turn));
/** @param {any} group @param {number} binding */
const storedInto = (group, binding)=>!!group.descriptor.layout.descriptor.entries.find(
    (/** @type {any} */ one)=>one.binding === binding).storageTexture;
/** The textures it stores into, and the rest it reads. @param {any} call @param {boolean} stores */
const textured = ({ bound: groups }, stores)=>groups.flatMap((/** @type {any} */ { group })=>{
    const { entries } = group.descriptor.layout.descriptor;
    return group.entries.filter((/** @type {any} */ { binding, resource })=>resource.texture
        && stores === !!entries.find((/** @type {any} */ one)=>one.binding === binding)
            .storageTexture);
});
/** @param {any} call */
const texelsRead = call=>[...textured(call, false), ...textured(call, true)].map(
    (/** @type {any} */ { binding, resource })=>`${binding} ${texelsOf(resource)}`).sort();
/** What it leaves in the textures. @param {any} call */
const texelsWritten = call=>textured(call, true).forEach((/** @type {any} */ { resource })=>{
    const { texture, viewDescriptor: of = {} } = resource;
    const level = of.baseMipLevel ?? 0;
    const [width, height, depth] = [texture.width, texture.height, texture.depthOrArrayLayers ?? 1]
        .map(side=>Math.max(1, side >> level));
    const layers = of.dimension === '3d' ? depth : of.arrayLayerCount ?? 1;
    for (let layer = 0; layer < layers; layer++)
    {
        const at = (of.baseArrayLayer ?? 0) + layer;
        const bytes = new Uint8Array(width * height * texture.bytesPerPixel);
        scribble(bytes, call.turn + layer * 100);
        level === 0 && at === 0 ? texture.bytes.set(bytes)
            : texture.levels?.set(`${level}:${at}`, bytes);
    }
});

/** Whether a compute pass is the core's copy of bytes that are no whole words. @param {any} call */
const copiesBytes = ({ pipeline })=>pipeline.descriptor.compute.module.descriptor.code
    .includes('fn copyBytes(');
/** What that does, which a device that runs no shader leaves undone: as many as its groups reach.
 * @param {any} call @param {(buffer: any) => Uint8Array} bytesOf */
function copyBytes({ bound: [{ resolved }], grid: [groups] }, bytesOf){
    const [from, to, told] = [0, 1, 2].map(at=>resolved.find(
        (/** @type {any} */ { binding })=>binding === at));
    const words = bytesOf(told.buffer).slice(told.offset, told.offset + 16);
    const [left, offset, count, run] = new Uint32Array(words.buffer);
    const first = Math.max(offset, ((offset >>> 2) + run) * 4);
    const last = Math.min(offset + count, ((offset >>> 2) + run + groups * 64) * 4);
    bytesOf(to.buffer).set(bytesOf(from.buffer).slice(left + first - offset, left + last - offset),
        first);
}

/**
 * Says what is drawn from now on.
 *
 * @param {any} gpu  a recording GPU
 * @param {(texture: any) => string | undefined} nameOf  a texture the test made, by its name
 */
export function watchDraws(gpu, nameOf){
    /** @type {any[]} */
    const said = [];
    /** What is to be said of each pass's textures once what comes before it is done.
     * @type {Map<any, (() => void)[]>} */
    const sampled = new Map();
    /** The buffers only the GPU wrote last, by what they held before. @type {Map<any, string>} */
    const made = new Map();
    /** The compute shaders run. */
    let turns = 0;
    /** Which encoder a pass is of: a submit runs its buffers in its own order. */
    const encoders = new Map();
    const createEncoder = gpu.device.createCommandEncoder;
    gpu.device.createCommandEncoder = (/** @type {any} */ descriptor)=>{
        const encoder = createEncoder(descriptor);
        const begin = encoder.beginRenderPass;
        encoder.beginRenderPass = (/** @type {any} */ asked)=>{
            const pass = begin(asked);
            encoders.set(pass, encoder);
            // What its draws sample is there as it begins: no copy is made within a pass.
            encoder.deferred.push(()=>sampled.get(pass)?.forEach(fill=>fill()));
            /** @type {any[]} */
            const groups = [];
            const bind = pass.setBindGroup;
            pass.setBindGroup = (/** @type {number} */ index, /** @type {any[]} */ ...more)=>{
                bind(index, ...more);
                groups[index] = gpu.calls.at(-1);
            };
            for (const name of ['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect'])
            {
                const draw = pass[name];
                pass[name] = (/** @type {any[]} */ ...args)=>{
                    draw(...args);
                    const call = gpu.calls.at(-1);
                    call.bound = groups.filter(Boolean);
                    if (writes(call))
                    {
                        // What its pixel shader writes, as a compute shader does.
                        call.turn = ++turns;
                        encoder.deferred.push(()=>{
                            leaves(call, buffer=>buffer.bytes);
                            texelsWritten(call);
                        });
                    }
                };
            }
            return pass;
        };
        const compute = encoder.beginComputePass;
        encoder.beginComputePass = (/** @type {any} */ asked)=>{
            const pass = compute(asked);
            const told = ()=>{
                const call = gpu.calls.at(-1);
                copiesBytes(call) && encoder.deferred.push(()=>
                    copyBytes(call, buffer=>buffer.bytes));
                if (computes(call))
                {
                    // What it runs writes, as a device would, by how many ran before it.
                    call.turn = ++turns;
                    encoder.deferred.push(()=>{
                        call.texels = texelsRead(call);
                        leaves(call, buffer=>buffer.bytes);
                        texelsWritten(call);
                    });
                }
            };
            for (const name of ['dispatchWorkgroups', 'dispatchWorkgroupsIndirect'])
            {
                const dispatch = pass[name];
                pass[name] = (/** @type {any[]} */ ...args)=>{
                    dispatch(...args);
                    told();
                };
            }
            return pass;
        };
        return encoder;
    };
    /** @param {any} view */
    const viewed = view=>{
        const { texture, viewDescriptor: of = {} } = view;
        const name = nameOf(texture);
        // One the renderer made for itself is as large as it is, whatever it calls it.
        const own = [texture.width, texture.height].join('x');
        return name === undefined ? `own ${of.format ?? texture.format} ${own}`
            : [name, of.format ?? texture.format, of.dimension, of.baseMipLevel ?? 0,
                of.mipLevelCount ?? '*', of.baseArrayLayer ?? 0, of.arrayLayerCount
                    ?? (of.dimension === '3d' ? 1 : '*'),
                of.aspect ?? 'all'].join(':');
    };
    let from = 0;
    /** @type {any[]} */
    let pending = [];
    const submit = gpu.queue.submit;
    gpu.queue.submit = (/** @type {any[]} */ buffers)=>{
        for (; from < gpu.calls.length; from++)
        {
            pending.push(gpu.calls[from]);
        }
        const encoderOf = (/** @type {any} */ call)=>call.encoder ?? encoders.get(call.pass);
        pending.forEach(call=>call.op === 'writeBuffer' && made.delete(call.buffer));
        /** The buffers as the submit's copies leave them on the way. */
        const held = new Map();
        const bytesOf = (/** @type {any} */ buffer)=>{
            const bytes = held.get(buffer) ?? buffer.bytes.slice();
            held.set(buffer, bytes);
            return bytes;
        };
        for (const { encoder } of buffers)
        {
            said.push(...readCalls(pending.filter(call=>encoderOf(call) === encoder), bytesOf,
                viewed, sampled, made, late));
        }
        pending = pending.filter(call=>encoderOf(call)
            && !buffers.some(({ encoder })=>encoder === encoderOf(call)));
        submit(buffers);
        late.splice(0).forEach(fill=>fill());
    };
    /** @type {(() => void)[]} */
    const late = [];
    /** What was said since it was last asked. */
    return ()=>said.splice(0);
}

/**
 * @param {any[]} calls  an encoder's, in order
 * @param {(buffer: any) => Uint8Array} bytesOf @param {(view: any) => string} viewed
 * @param {Map<any, (() => void)[]>} sampled @param {Map<any, string>} made
 * @param {(() => void)[]} late  what is to be said once the submit is made
 */
function readCalls(calls, bytesOf, viewed, sampled, made, late){
    /** The buffers copied into, whose words are known here. */
    const copied = new Set();
    /** @type {any[]} */
    const said = [];
    /** A colour attachment, by what it is a view of. @param {any} one */
    const nameOf = one=>viewed(one.view) + (one.depthSlice ? ` slice ${one.depthSlice}` : '');
    /** @type {any} */
    let now = {};
    /** @param {any} bound @param {number} from @param {number} bytes */
    const part = (bound, from, bytes)=>[...bytesOf(bound.buffer).subarray(bound.offset + from,
        bound.offset + from + bytes)];
    /** @param {readonly number[]} vertices @param {number} instances @param {number} first */
    const streams = (vertices, instances, first)=>(now.pipeline.descriptor.vertex.buffers
        ?? []).map(
        (/** @type {any} */ { arrayStride, stepMode, attributes }, /** @type {number} */ slot)=>{
            const reach = Math.max(...attributes.map((/** @type {any} */ one)=>one.offset + 16));
            const taken = stepMode === 'vertex' ? vertices
                : Array.from({ length: instances }, (_, at)=>first + at);
            return hash(taken.flatMap(at=>{
                const row = part(now.vertices[slot], at * arrayStride, arrayStride || reach);
                return [...row, ...new Array((arrayStride || reach) - row.length).fill(0), 1];
            }));
        });
    /** @param {any} group  the last set at its index */
    const bound = ({ group, resolved })=>Object.fromEntries(group.entries.map(
        (/** @type {any} */ { binding, resource })=>{
            const range = resolved.find((/** @type {any} */ one)=>one.binding === binding);
            return [binding, range ? made.get(range.buffer) ?? hash(bytesOf(range.buffer)
                .subarray(range.offset, range.offset + range.size)) : resource.kind === 'sampler'
                ? samplerOf(resource.descriptor) : viewed(resource)];
        }));
    /** The texels of what is bound, beside the names of it, as the pass begins. @param {any} one */
    const withTexels = one=>{
        const all = sampled.get(now.pass) ?? [];
        sampled.set(now.pass, all);
        now.groups.forEach((/** @type {any} */ { group }, /** @type {number} */ at)=>
            group.entries.forEach((/** @type {any} */ { binding, resource })=>{
                // Of one it writes, how its passes are cut would tell.
                resource.texture && !storedInto(group, binding) && all.push(()=>{
                    one.groups[at][binding] += ` ${texelsOf(resource)}`;
                });
            }));
        return one;
    };
    /** @param {number[]} args @param {readonly number[]} vertices @param {number} instances
     * @param {number} first */
    const draw = (args, vertices, instances, first)=>said.push(withTexels({ draw: args,
        pipeline: pipelineOf(now.pipeline.descriptor), targets: now.targets, depth: now.depth,
        viewport: now.viewport, scissor: now.scissor, stencil: now.stencil, blend: now.blend,
        streams: streams(vertices, instances, first), groups: now.pipeline.descriptor.layout
            .descriptor.bindGroupLayouts.map((/** @type {any} */ _, /** @type {number} */ at)=>
                bound(now.groups[at])) }));
    /** What the vertex shader's pass takes of each stream and of the indices, which it is given
     * whole.
     * @param {any} group @param {any[]} resolved @param {string} code */
    const asTaken = (group, resolved, code)=>{
        const given = (/** @type {number} */ at)=>{
            const { buffer, offset } = resolved.find(({ binding })=>binding === at);
            return { bytes: bytesOf(buffer), offset, made: made.has(buffer) };
        };
        const told = given(2);
        const words = new DataView(told.bytes.buffer, told.bytes.byteOffset + told.offset);
        const [count, points, wide, from, first, base, instance] = [0, 4, 8, 12, 16, 20, 24].map(
            at=>words.getInt32(at, true));
        const { bytes: indices } = given(0);
        const vertices = Array.from({ length: points }, (_, at)=>{
            const place = from + (first + at) * wide;
            return wide === 0 ? first + at : base + (indices[place] ?? 0)
                + (indices[place + 1] ?? 0) * 256;
        });
        group[0] = wide === 0 ? 'none' : hash(vertices.map(at=>at & 255));
        const instances = Array.from({ length: count / points }, (_, at)=>instance + at);
        for (const { binding } of resolved.filter(one=>one.binding > 2))
        {
            const stream = given(binding);
            const at = 32 + (binding - 3) * 16;
            const [start, stride] = [words.getUint32(at, true), words.getUint32(at + 4, true)];
            const steps = new RegExp(`vsAt${binding - 3} = [^;]*startInstance`).test(code);
            const rows = (steps ? instances : vertices).flatMap(row=>[...stream.bytes.subarray(
                start + row * stride, start + row * stride + stride)]);
            group[binding] = stream.made ? group[binding] : hash(rows);
        }
    };
    /** Of the indices a strip may be cut by, those of the draw. @param {any} group
     * @param {any[]} resolved */
    const asCut = (group, resolved)=>{
        const [indices, told] = [1, 5].map(at=>resolved.find(({ binding })=>binding === at));
        const held = bytesOf(told.buffer);
        const words = new DataView(held.buffer, held.byteOffset + told.offset);
        const [points, wide, from, first] = [12, 16, 20, 24].map(at=>words.getInt32(at, true));
        const start = from + first * wide;
        group[1] = made.get(indices.buffer) ?? hash(bytesOf(indices.buffer).subarray(start,
            start + points * wide));
    };
    /** Whether the pass that streams vertices out was told of a buffer in a slot.
     * @param {any[]} resolved @param {number} slot */
    const isBound = (resolved, slot)=>{
        const { buffer, offset } = resolved.find(({ binding })=>binding === 4);
        return bytesOf(buffer)[offset + slot * 16 + 12] === 1;
    };
    /** What a compute pass runs, over how much, and all it reads and writes. @param {any} call */
    const passOf = ({ grid, pipeline, bound: groups })=>{
        const { module, entryPoint } = pipeline.descriptor.compute;
        const one = { dispatch: [...grid, 1, 1].slice(0, 3), targets: [],
            code: textHash(entryOf(module.descriptor.code, entryPoint)),
            groups: groups.map(bound) };
        const { code } = module.descriptor;
        code.includes('fn vertexPatches') && asTaken(one.groups[1], groups[1].resolved,
            code);
        code.includes('fn geometryMain') && asCut(one.groups[1], groups[1].resolved);
        // The tessellator counts, its second word 0, before there is where each patch's begin.
        if (code.includes('fn tessellatePatches'))
        {
            const told = groups[0].resolved.find((/** @type {any} */ of)=>of.binding === 5);
            wordsAt(told, 2)[1] || (one.groups[0][2] = 'unread');
        }
        /** What is written is bound once, or a device refuses the pass. */
        const written = new Set();
        groups.forEach((/** @type {any} */ { group, resolved }, /** @type {number} */ at)=>{
            const { entries } = group.descriptor.layout.descriptor;
            for (const { buffer, binding } of entries)
            {
                const range = resolved.find((/** @type {any} */ of)=>of.binding === binding);
                if (buffer?.type === 'storage')
                {
                    assert.ok(!written.has(range.buffer), `binding ${binding} is written twice`);
                    written.add(range.buffer);
                    // Of one vertices are streamed into, what it held; of the others nothing.
                    const out = entries.length === STREAM_OUT && binding >= FIRST_OUT
                        && isBound(resolved, binding - FIRST_OUT);
                    const into = out ? one.groups[at][binding] : 'made';
                    one.groups[at][binding] = into;
                    // The pass that sets the counters is given a third buffer and leaves it be.
                    (entries.length === COUNTING && binding === 2 && entryPoint !== 'drawAuto')
                        || made.set(range.buffer, into);
                }
            }
            group.entries.forEach((/** @type {any} */ { binding, resource })=>{
                resource.texture && (one.groups[at][binding] += `:${resource.viewDescriptor?.aspect
                    ?? 'all'}`);
            });
        });
        return one;
    };
    /** So many words at a byte of a buffer. @param {any} of @param {number} count */
    const wordsAt = ({ buffer, offset }, count)=>{
        const bytes = bytesOf(buffer).slice(offset, offset + count * 4);
        return [...new Uint32Array(bytes.buffer)];
    };
    /** What a call's shaders leave in buffers. @param {any} call */
    const left = call=>{
        leaves(call, bytesOf);
        writtenRanges(call).forEach((/** @type {any} */ { buffer })=>made.delete(buffer));
    };
    /** A compute shader of the program's: all it is given, and then what it leaves. */
    const runOf = (/** @type {any} */ call)=>{
        const { pipeline, bound: groups, indirect } = call;
        const grid = indirect ? wordsAt(indirect, 3) : call.grid;
        /** @type {any} */
        const one = { dispatch: [...grid, 1, 1].slice(0, 3), targets: [],
            code: textHash(entryOf(pipeline.descriptor.compute.module.descriptor.code)),
            groups: groups.map(bound) };
        writtenRanges(call).forEach(({ buffer }, at, all)=>assert.ok(
            all.findIndex(other=>other.buffer === buffer) === at, 'a buffer is written twice'));
        // Its texels are there once what comes before it is done.
        late.push(()=>{
            // What a clear writes over says nothing.
            one.texels = /\bcleared\b/.test(
                pipeline.descriptor.compute.module.descriptor.code) ? [] : call.texels;
        });
        left(call);
        return one;
    };
    for (const call of calls)
    {
        switch (call.op)
        {
            case 'copyBufferToBuffer':
                made.delete(call.destination);
                copied.add(call.destination);
                bytesOf(call.destination).set(bytesOf(call.source).slice(call.sourceOffset,
                    call.sourceOffset + call.size), call.destinationOffset);
                break;
            case 'copyTextureToBuffer': {
                // What a texture holds then is known once the submit is made: which it is, is said.
                const { texture, mipLevel = 0, origin } = call.source;
                made.set(call.destination.buffer, `${viewed({ texture })} ${mipLevel} ${
                    origin?.z ?? origin?.[2] ?? 0}`);
                break;
            }
            case 'clearBuffer':
                made.delete(call.buffer);
                bytesOf(call.buffer).fill(0, call.offset, call.offset + call.size);
                break;
            case 'beginRenderPass': {
                const { colorAttachments: colours, depthStencilAttachment: depth }
                    = call.descriptor;
                const targets = colours.map((/** @type {any} */ one)=>(one ? nameOf(one)
                    : ''));
                while (targets.at(-1) === '')
                {
                    targets.pop();
                }
                // All of it, where nothing is said.
                const whole = sidesOf((colours.find(Boolean) ?? depth).view);
                now = { targets, depth: depth ? [viewed(depth.view), depth.depthReadOnly ?? false,
                    depth.stencilReadOnly ?? false] : null, viewport: [0, 0, ...whole, 0, 1],
                scissor: [0, 0, ...whole],
                stencil: 0, blend: [0, 0, 0, 0], groups: [], vertices: [], pipeline: null,
                pass: call.pass };
                colours.forEach((/** @type {any} */ one)=>{
                    one?.loadOp === 'clear' && said.push({ clear: nameOf(one),
                        to: Object.values(one.clearValue).map(Math.fround) });
                });
                depth?.depthLoadOp === 'clear' && said.push({ clear: viewed(depth.view),
                    depth: Math.fround(depth.depthClearValue) });
                depth?.stencilLoadOp === 'clear' && said.push({ clear: viewed(depth.view),
                    stencil: depth.stencilClearValue });
                break;
            }
            case 'dispatchWorkgroups':
                if (copiesBytes(call))
                {
                    made.delete(call.bound[0].resolved.find(
                        (/** @type {any} */ { binding })=>binding === 1).buffer);
                    copyBytes(call, bytesOf);
                    break;
                }
                said.push(computes(call) ? runOf(call) : passOf(call));
                break;
            case 'setPipeline':
                now.pipeline = call.pipeline;
                break;
            case 'setBindGroup':
                now.groups[call.index] = call;
                break;
            case 'setVertexBuffer':
                now.vertices[call.slot] = call;
                break;
            case 'setIndexBuffer':
                now.indices = call;
                break;
            case 'setViewport':
                now.viewport = call.rect.map(Math.fround);
                break;
            case 'setScissorRect':
                now.scissor = call.rect;
                break;
            case 'setStencilReference':
                now.stencil = call.reference;
                break;
            case 'setBlendConstant':
                now.blend = Object.values(call.color).map(Math.fround);
                break;
            case 'draw': {
                const [count, instances = 1, first = 0, instance = 0] = call.args;
                draw([count, instances, first, instance], Array.from({ length: count },
                    (_, at)=>first + at), instances, instance);
                call.turn && left(call);
                break;
            }
            case 'drawIndirect':
            case 'drawIndexedIndirect':
                // Each draw's counts may lie apart: where of them its stream's do is said.
                // Those a pass made are not known here, and where they lie is the renderer's own.
                draw([call.op.length, ...copied.has(call.buffer) ? wordsAt(call, call.op
                    === 'drawIndirect' ? 4 : 5) : [call.offset % COUNTS]], [], 0, 0);
                call.turn && left(call);
                break;
            case 'drawIndexed': {
                const [count, instances = 1, first = 0, base = 0, instance = 0] = call.args;
                const wide = now.indices.format === 'uint32';
                const bytes = new Uint8Array(count * (wide ? 4 : 2));
                bytes.set(part(now.indices, first * (wide ? 4 : 2), bytes.length));
                const indices = [...wide ? new Uint32Array(bytes.buffer)
                    : new Uint16Array(bytes.buffer)];
                draw([count, instances, base, instance, ...indices], indices.map(at=>at + base),
                    instances, instance);
                call.turn && left(call);
                break;
            }
            default:
        }
    }
    return said;
}

/**
 * One side's frames with each clear where it is first seen: before the next draw into its texture
 * or that reads it, or, of a colour, at its frame's end. Until then a renderer may make it when it
 * likes, as a draw left out between them may or may not have begun a pass.
 *
 * @param {boolean} [byPasses]  whether what a compute pass reads is seen by it: the JavaScript
 *     makes no clear for those ahead of a geometry shader, and `drawing-edges.itest.js` holds the
 *     core to it
 */
export function clearsAsSeen(byPasses = true){
    /** What waits, by the texture and the aspect. @type {Map<string, any>} */
    const waiting = new Map();
    const textureOf = (/** @type {string} */ view)=>view.split(':')[0];
    /** @param {(key: string) => boolean} which */
    const taken = which=>[...waiting.keys()].filter(which).sort().map(key=>{
        const clear = waiting.get(key);
        waiting.delete(key);
        return clear;
    });
    return (/** @type {any[]} */ frame)=>[...frame.flatMap(one=>{
        if (one.clear)
        {
            waiting.set(`${one.clear}:${one.to ? 'colour'
                : one.stencil === undefined ? 'depth' : 'stencil'}`, one);
            return [];
        }
        // Drawn into, a subresource is seen; read, the whole of its texture may be.
        const seen = new Set([...one.targets, one.depth?.[0] ?? '']);
        const read = new Set(one.groups.flatMap((/** @type {any} */ group)=>Object.values(group))
            .map(textureOf));
        return one.dispatch && !byPasses ? [one] : [...taken(key=>read.has(textureOf(key))
            || seen.has(key.slice(0, key.lastIndexOf(':')))), one];
    }), ...taken(key=>key.endsWith('colour'))];
}
