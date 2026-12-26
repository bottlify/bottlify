/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A draw through a GLSL geometry shader (OpenGL 3.2 section 2.12), as
 * WebGPU draws it: compute passes and an indirect draw, recorded in the order
 * they run -- the shape Direct3D 11's geometry shaders take
 * (`../d3d10/geometry.js`), whose sums, index lists and stream output these
 * passes share.
 *
 * 1. The vertex shader over every position of the draw and instance
 *    (`emitStage`'s `vertexCompute`), what the geometry shader reads of it
 *    kept a register a leaf.
 * 2. The geometry shader, one invocation a primitive and instance
 *    (`geometryMain`): the vertices it emits, each in its invocation's
 *    places, and how many primitives and vertices it made.
 * 3. The running sums of the primitives (`GEOMETRY_SCAN_WGSL`): each
 *    invocation's first, and the draw's arguments.
 * 4. The index list of its primitives (`geometryIndexWgsl`), a strip made a list.
 * 5. Stream output, where transform feedback is active (`streamOutWgsl`).
 * 6. The draw, indexed and indirect, its vertex stage reading the places
 *    (`geometryDrawStage`).
 *
 * The buffers between the passes are shared by every such draw: each
 * draw's passes and its draw run before the next draw's passes, in the order
 * recorded, so one draw's places are read before the next one writes them.
 */

import {
    COUNTER, COUNTER_BINDING, COUNTER_WGSL, GEOMETRY_INDEX_BINDING, GEOMETRY_SCAN_BINDING,
    GEOMETRY_SCAN_WGSL, STREAM_ARGS_WORDS, STREAM_OUT_BINDING, geometryIndexWgsl, streamOutWgsl,
} from '../d3d10/geometry-wgsl.js';
import { GLSL_GEOMETRY_PASS_BINDING, GLSL_VERTEX_PASS_BINDING } from './glsl-wgsl.js';
import { EVALUATION_COMPUTE_BINDING } from './glsl-wgsl-tess.js';

/** The most bytes one buffer between the passes may take: the least a device binds. */
const MOST_BYTES = 1 << 27;
/** A register between the passes: four words. */
const REGISTER = 16;
/** The buffers whose filled size a counter is kept for, at the most. */
const MOST_COUNTERS = 4096;
/** A draw of a capture's arguments: five words, as a storage binding is sized in 16s. */
const CAPTURED_ARGS_BYTES = 32;

/**
 * The arguments of a draw of what transform feedback captured
 * (glDrawTransformFeedback): the vertices a buffer's counter says its
 * capture wrote past `params[0].z` bytes, `params[0].y` bytes each, at most
 * `params[2].w` (what the draw's order was laid out for); of them a draw takes
 * `floor((n - a) / b) * c`, `params[2].xyz` (a list: 0, its vertices a
 * primitive, the same; a strip of triangles 2, 1, 3). `params[1]`: the
 * instances, the first vertex, the base vertex and whether it is indexed.
 */
const CAPTURED_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> counters: array<u32>;
@group(0) @binding(1) var<uniform> params: array<vec4u, 4>;
@group(0) @binding(2) var<storage, read_write> args: array<u32>;

@compute @workgroup_size(1)
fn drawCaptured() {
    let filled = counters[params[0].x];
    let skipped = min(filled, params[0].z);
    let n = min(select(0u, (filled - skipped) / params[0].y, params[0].y != 0u), params[2].w);
    let shape = params[2];
    args[0] = select(0u, (n - shape.x) / shape.y * shape.z, n > shape.x);
    args[1] = params[1].x;
    if (params[1].w != 0u) {
        args[2] = 0u;
        args[3] = params[1].z;
        args[4] = 0u;
    } else {
        args[2] = params[1].y;
        args[3] = 0u;
    }
}
`;

const COMPUTE_STAGE = 4;
/** @param {number} binding @param {string} type */
const entry = (binding, type)=>({ binding, visibility: COMPUTE_STAGE, buffer: { type } });

const GEOMETRY_PASS_ENTRIES = Object.freeze([
    entry(GLSL_GEOMETRY_PASS_BINDING.inputs, 'read-only-storage'),
    entry(GLSL_GEOMETRY_PASS_BINDING.vertices, 'storage'),
    entry(GLSL_GEOMETRY_PASS_BINDING.starts, 'storage'),
    entry(GLSL_GEOMETRY_PASS_BINDING.counts, 'storage'),
    entry(GLSL_GEOMETRY_PASS_BINDING.params, 'uniform'),
]);
/** A geometry shader after the tessellator reads how many indices it wrote too. */
const LIMITED_GEOMETRY_ENTRIES = Object.freeze([...GEOMETRY_PASS_ENTRIES,
    entry(GLSL_GEOMETRY_PASS_BINDING.limit, 'read-only-storage')]);
/** Group 1 of the evaluation shader run over the tessellator's indices. */
const EVALUATION_ENTRIES = Object.freeze([
    ...['points', 'constants', 'domain', 'indices', 'offsets'].map(name=>entry(
        EVALUATION_COMPUTE_BINDING[/** @type {'points'} */ (name)], 'read-only-storage')),
    entry(EVALUATION_COMPUTE_BINDING.params, 'uniform'),
    entry(EVALUATION_COMPUTE_BINDING.out, 'storage'),
    entry(EVALUATION_COMPUTE_BINDING.count, 'read-only-storage'),
]);
const SCAN_ENTRIES = Object.freeze([
    entry(GEOMETRY_SCAN_BINDING.counts, 'read-only-storage'),
    entry(GEOMETRY_SCAN_BINDING.offsets, 'storage'),
    entry(GEOMETRY_SCAN_BINDING.args, 'storage'),
    entry(GEOMETRY_SCAN_BINDING.params, 'uniform'),
]);
const INDEX_ENTRIES = Object.freeze([
    entry(GEOMETRY_INDEX_BINDING.starts, 'read-only-storage'),
    entry(GEOMETRY_INDEX_BINDING.counts, 'read-only-storage'),
    entry(GEOMETRY_INDEX_BINDING.offsets, 'read-only-storage'),
    entry(GEOMETRY_INDEX_BINDING.indices, 'storage'),
    entry(GEOMETRY_INDEX_BINDING.params, 'uniform'),
]);

const STREAM_OUT_ENTRIES = Object.freeze([
    entry(STREAM_OUT_BINDING.vertices, 'read-only-storage'),
    entry(STREAM_OUT_BINDING.indices, 'read-only-storage'),
    entry(STREAM_OUT_BINDING.args, 'read-only-storage'),
    entry(STREAM_OUT_BINDING.counters, 'storage'),
    entry(STREAM_OUT_BINDING.params, 'uniform'),
    ...[0, 1, 2, 3].map(index=>entry(STREAM_OUT_BINDING.buffers + index, 'storage')),
]);
const COUNTER_ENTRIES = Object.freeze([
    entry(COUNTER_BINDING.counters, 'storage'),
    entry(COUNTER_BINDING.params, 'uniform'),
    entry(COUNTER_BINDING.args, 'storage'),
]);

/** @param {number} slots the draw's arrays @returns {object[]} */
const vertexPassEntries = slots=>[
    entry(GLSL_VERTEX_PASS_BINDING.indices, 'read-only-storage'),
    entry(GLSL_VERTEX_PASS_BINDING.out, 'storage'),
    entry(GLSL_VERTEX_PASS_BINDING.params, 'uniform'),
    ...Array.from({ length: slots }, (_, k)=>entry(GLSL_VERTEX_PASS_BINDING.slots + k,
        'read-only-storage')),
];

/**
 * @typedef {Object} GeometryServices
 * @property {any} backend
 * @property {(view: ArrayBufferView) => { gpu: any, offset: number }} uniform
 *     a draw's uniform bytes, written where a uniform binding may start, answered in a
 *     record the next write fills again
 * @property {(detail: string) => void} lose
 */

/**
 * @typedef {Object} ComputeGroup
 * @property {object[]} layout  group 0's layout entries: the fixed block, the
 *     stage's own block, its textures and samplers, its uniform blocks
 * @property {object[]} entries  what is bound there for this draw
 */

/**
 * @typedef {Object} GeometryDraw
 * @property {string} key  what the passes' code is cached by: the draw's program and arrays
 * @property {import('./wgsl.js').GeometryPasses} passes
 * @property {ComputeGroup} vertexGroup
 * @property {ComputeGroup} geometryGroup
 * @property {{ gpu: any, offset: number, stride: number, instance: boolean }[]} slots
 *     the draw's arrays, by slot
 * @property {{ gpu: any, offset: number, bytes: number } | null} indices
 * @property {number} first  the first index read, or the first vertex
 * @property {number} baseVertex  added to each index
 * @property {number} positions  the positions of the draw an instance, in the
 *     order the geometry shader reads them
 * @property {number} instances
 * @property {boolean} [lastProvokes]  a flat value is each primitive's last
 *     vertex's (`geometryIndexWgsl`'s `last`)
 */

/** @param {GeometryServices} services */
export function createGlGeometry(services){
    const { backend } = services;
    const BufferUsage = backend.BufferUsage;
    /** @type {import('../webgpu/internal/object-cache.js').ObjectCache<string,
     *     Promise<{ gpu: any, layouts: any[] }>>} */
    const pipelines = backend.createCache('pipeline');
    /** @type {Record<string, any>} */
    const scratch = {};
    const counted = { draws: 0, invocations: 0, refused: 0, captured: 0, capturedDraws: 0 };

    /**
     * A buffer between the passes, grown as a draw needs: an outgrown one
     * is released as a ring's is, its destruction deferred past the work
     * that may still name it.
     *
     * @param {string} name @param {number} bytes @param {number} [extra]
     */
    const scratchOf = (name, bytes, extra = 0)=>{
        let buffer = scratch[name];
        if (!buffer || buffer.size < bytes)
        {
            if (buffer)
            {
                backend.releaseDynamicBuffer?.(buffer);
            }
            let size = Math.max(256, buffer ? buffer.size : 0);
            while (size < bytes)
            {
                size *= 2;
            }
            buffer = backend.createDynamicBuffer({ label: `gl:geometry:${name}`, size,
                usage: BufferUsage.STORAGE | BufferUsage.COPY_SRC | BufferUsage.COPY_DST | extra,
                keep: false, gpuOnly: true });
            scratch[name] = buffer;
        }
        buffer.markRead();
        return buffer;
    };

    /** @param {any} buffer @param {number} bytes */
    const whole = (buffer, bytes)=>({ buffer: buffer.gpu, offset: 0,
        size: Math.max(16, Math.ceil(bytes / 16) * 16) });

    /** @param {ArrayBufferView} view */
    const uniform = view=>{
        const written = services.uniform(view);
        return { buffer: written.gpu, offset: written.offset,
            size: Math.max(16, Math.ceil(view.byteLength / 16) * 16) };
    };

    /**
     * @param {string} key @param {string} code @param {string} entryPoint
     * @param {readonly (readonly object[])[]} groups @param {string} label
     * @returns {Promise<{ gpu: any, layouts: any[] }>}
     */
    const computeFor = (key, code, entryPoint, groups, label)=>{
        let promise = pipelines.get(key);
        if (!promise)
        {
            promise = (async()=>{
                const module = await backend.createShaderModule({ code, label });
                const layouts = groups.map((entries, index)=>backend.createBindGroupLayout({
                    label: `${label}:${index}`, entries }));
                const gpu = await backend.createComputePipelineAsync({
                    label,
                    layout: backend.createPipelineLayout({ label, bindGroupLayouts: layouts }),
                    compute: { module, entryPoint },
                });
                return { gpu, layouts };
            })();
            pipelines.set(key, promise);
        }
        return promise;
    };

    /**
     * The vertex shader over every position of a draw and instance, what it
     * keeps written into `out`.
     *
     * @param {GeometryDraw} draw @param {string} code @param {number} positions
     * @param {number} perInstance @param {object} out
     */
    const vertexPass = (draw, code, positions, perInstance, out)=>{
        const slots = Math.max(1, draw.slots.length);
        const zeros = scratchOf('zeros', 16);
        const vertexParams = new Uint32Array(8 + 4 * slots);
        vertexParams.set([positions, perInstance, draw.indices ? draw.indices.bytes : 0,
            draw.indices ? draw.indices.offset : 0, draw.first, draw.baseVertex >>> 0, 0, 0]);
        draw.slots.forEach((slot, k)=>{
            vertexParams.set([slot.offset, slot.stride, slot.instance ? 1 : 0, 0], 8 + 4 * k);
        });
        /** @param {any} gpu */
        const words = gpu=>({ buffer: gpu, offset: 0, size: Math.max(4, (gpu.size ?? 4) & ~3) });
        return {
            pipeline: computeFor(`vs|${draw.key}|${slots}`, code, 'vertexCompute',
                [draw.vertexGroup.layout, vertexPassEntries(slots)], 'gl:vs-geometry'),
            label: 'gl:vs-geometry',
            groups: [draw.vertexGroup.entries, [
                { binding: GLSL_VERTEX_PASS_BINDING.indices,
                    resource: draw.indices ? words(draw.indices.gpu) : whole(zeros, 16) },
                { binding: GLSL_VERTEX_PASS_BINDING.out, resource: out },
                { binding: GLSL_VERTEX_PASS_BINDING.params, resource: uniform(vertexParams) },
                ...Array.from({ length: slots }, (_, k)=>({
                    binding: GLSL_VERTEX_PASS_BINDING.slots + k,
                    resource: draw.slots[k] ? words(draw.slots[k].gpu) : whole(zeros, 16) })),
            ]],
            grid: [Math.ceil(positions / 64), 1, 1],
        };
    };

    /**
     * The passes before a draw through a geometry shader, and what its draw
     * binds and reads, or null where it makes nothing. After the tessellator
     * (`tessellated`, its passes recorded already) the first pass is the
     * evaluation shader over every index it may write, and the passes are
     * sized by that most: an invocation past what it did write makes nothing.
     *
     * @param {GeometryDraw} draw
     * @param {{ group: object[], args: { gpu: any, offset: number }, indices: number }
     *     | null} [tessellated]  what the tessellator's passes made (`gpu-tessellation.js`)
     * @returns {{ passes: { pipeline: Promise<any>, label: string, groups: object[][],
     *     grid: number[] }[],
     *     drawn: { group: object[], args: { gpu: any, offset: number },
     *         indexBuffer: { gpu: any, format: string, offset: number } },
     *     kept: { vertices: object, registers: number, indices: object, args: object,
     *         room: number, vpp: number } } | null}
     */
    const prepare = (draw, tessellated = null)=>{
        const { passes } = draw;
        const layout = passes.layout;
        const vertices = layout.inputVertices;
        const vpp = layout.outputVertices;
        const most = Math.max(1, layout.maxVertices);
        const instances = tessellated ? 1 : draw.instances;
        const prims = Math.floor((tessellated ? tessellated.indices : draw.positions) / vertices);
        const invocations = instances * prims * Math.max(1, layout.invocations ?? 1);
        if (invocations === 0)
        {
            return null;
        }
        const positions = instances * prims * vertices;
        const vsBytes = positions * passes.inputs * REGISTER;

        const placesBytes = invocations * most * passes.outputs * REGISTER;
        const room = invocations * Math.max(1, most - vpp + 1);
        const indicesBytes = room * vpp * 4;
        if (vsBytes > MOST_BYTES || placesBytes > MOST_BYTES || indicesBytes > MOST_BYTES)
        {
            counted.refused++;
            services.lose(`a draw of ${invocations} geometry shader invocations was not drawn:`
                + ' what they could make is past the room a buffer between the passes has');
            return null;
        }
        const vsOut = scratchOf('vertices', vsBytes);
        const places = scratchOf('places', placesBytes);
        const startsBytes = invocations * most * 4;
        const starts = scratchOf('starts', startsBytes);
        const counts = scratchOf('counts', invocations * 32);
        const offsets = scratchOf('offsets', invocations * 16);
        const indices = scratchOf('indices', indicesBytes, BufferUsage.INDEX);
        const args = scratchOf('args', 4 * STREAM_ARGS_WORDS * 4, BufferUsage.INDIRECT);

        // The tessellator's first word: the indices it wrote.
        const limit = tessellated ? { buffer: tessellated.args.gpu,
            offset: tessellated.args.offset, size: 16 } : null;
        // 1. the vertex shader over every position, or the evaluation shader
        // over every index the tessellator may write
        /** @type {{ pipeline: Promise<any>, label: string, groups: object[][], grid: number[] }[]} */
        const recorded = [tessellated && limit ? {
            pipeline: computeFor(`te|${draw.key}`, passes.vertex.code, 'evaluationCompute',
                [draw.vertexGroup.layout, EVALUATION_ENTRIES], 'gl:tes-geometry'),
            label: 'gl:tes-geometry',
            groups: [draw.vertexGroup.entries, [...tessellated.group,
                { binding: EVALUATION_COMPUTE_BINDING.out, resource: whole(vsOut, vsBytes) },
                { binding: EVALUATION_COMPUTE_BINDING.count, resource: limit }]],
            grid: [Math.ceil(positions / 64), 1, 1],
        } : vertexPass(draw, passes.vertex.code, positions, prims * vertices,
            whole(vsOut, vsBytes))];

        // 2. the geometry shader
        recorded.push({
            pipeline: computeFor(`gs|${draw.key}`, passes.geometry.code, 'geometryMain',
                [draw.geometryGroup.layout, limit ? LIMITED_GEOMETRY_ENTRIES
                    : GEOMETRY_PASS_ENTRIES], 'gl:gs'),
            label: 'gl:gs',
            groups: [draw.geometryGroup.entries, [
                { binding: GLSL_GEOMETRY_PASS_BINDING.inputs, resource: whole(vsOut, vsBytes) },
                { binding: GLSL_GEOMETRY_PASS_BINDING.vertices,
                    resource: whole(places, placesBytes) },
                { binding: GLSL_GEOMETRY_PASS_BINDING.starts,
                    resource: whole(starts, startsBytes) },
                { binding: GLSL_GEOMETRY_PASS_BINDING.counts,
                    resource: whole(counts, invocations * 32) },
                { binding: GLSL_GEOMETRY_PASS_BINDING.params,
                    resource: uniform(new Uint32Array([invocations, prims, 0, 0])) },
                ...limit ? [{ binding: GLSL_GEOMETRY_PASS_BINDING.limit, resource: limit }] : [],
            ]],
            grid: [Math.ceil(invocations / 64), 1, 1],
        });

        // 3-4. the sums and the list
        const argsResource = whole(args, 4 * STREAM_ARGS_WORDS * 4);
        recorded.push({
            pipeline: computeFor('gs-scan', GEOMETRY_SCAN_WGSL, 'scanGeometry', [SCAN_ENTRIES],
                'gl:geometry-scan'),
            label: 'gl:geometry-scan',
            groups: [[
                { binding: GEOMETRY_SCAN_BINDING.counts,
                    resource: whole(counts, invocations * 32) },
                { binding: GEOMETRY_SCAN_BINDING.offsets,
                    resource: whole(offsets, invocations * 16) },
                { binding: GEOMETRY_SCAN_BINDING.args, resource: argsResource },
                { binding: GEOMETRY_SCAN_BINDING.params,
                    resource: uniform(new Uint32Array([invocations, room, vpp, 0])) },
            ]],
            grid: [1, 1, 1],
        });
        recorded.push({
            pipeline: computeFor(`gs-list:${most}|${vpp}|${draw.lastProvokes ? 'l' : 'f'}`,
                geometryIndexWgsl({ streams: 1, maxOut: most, outputVertices: vpp,
                    last: draw.lastProvokes }), 'listGeometry', [INDEX_ENTRIES],
                'gl:geometry-list'),
            label: 'gl:geometry-list',
            groups: [[
                { binding: GEOMETRY_INDEX_BINDING.starts, resource: whole(starts, startsBytes) },
                { binding: GEOMETRY_INDEX_BINDING.counts,
                    resource: whole(counts, invocations * 32) },
                { binding: GEOMETRY_INDEX_BINDING.offsets,
                    resource: whole(offsets, invocations * 16) },
                { binding: GEOMETRY_INDEX_BINDING.indices, resource: whole(indices, indicesBytes) },
                { binding: GEOMETRY_INDEX_BINDING.params,
                    resource: uniform(new Uint32Array([invocations, room, 0, 0])) },
            ]],
            grid: [Math.ceil(invocations / 64), 1, 1],
        });
        counted.draws++;
        counted.invocations += invocations;
        return {
            passes: recorded,
            drawn: {
                group: [{ binding: 0, resource: whole(places, placesBytes) }],
                args: { gpu: args.gpu, offset: 0 },
                indexBuffer: { gpu: indices.gpu, format: 'uint32', offset: 0 },
            },
            kept: { vertices: whole(places, placesBytes), registers: passes.outputs,
                indices: whole(indices, indicesBytes), args: argsResource, room, vpp },
        };
    };

    // --- transform feedback: stream output into buffer objects ---

    /** The device's counters (`COUNTER`): stream 0's primitives, then buffers' filled bytes. */
    let counters = /** @type {any} */ (null);
    const countersOf = ()=>{
        if (!counters)
        {
            counters = backend.createDynamicBuffer({ label: 'gl:feedback:counters',
                size: MOST_COUNTERS * 4,
                usage: BufferUsage.STORAGE | BufferUsage.COPY_SRC | BufferUsage.COPY_DST,
                keep: false, gpuOnly: true });
        }
        counters.markRead();
        return counters;
    };
    /** @type {WeakMap<object, number>} a buffer object -> its filled size's counter */
    const counterOf = new WeakMap();
    let nextCounter = COUNTER.filled;
    /** @param {object} buffer @returns {number} its counter, or -1 past the most */
    const counterFor = buffer=>{
        let index = counterOf.get(buffer);
        if (index === undefined)
        {
            if (nextCounter >= MOST_COUNTERS)
            {
                return -1;
            }
            index = nextCounter++;
            counterOf.set(buffer, index);
        }
        return index;
    };

    /**
     * What glBeginTransformFeedback does on the device: each buffer's
     * filled size put at the start of its range, in its turn among the
     * GPU's work.
     *
     * @param {({ object: object, offset: number } | null)[]} buffers
     * @returns {{ pipeline: Promise<any>, label: string, groups: object[][],
     *     grid: number[] } | null}
     */
    const begin = buffers=>{
        const words = new Uint32Array(16);
        buffers.slice(0, 4).forEach((buffer, slot)=>{
            const counter = buffer ? counterFor(buffer.object) : -1;
            if (counter >= 0 && buffer)
            {
                words.set([counter, buffer.offset, 1, 0], slot * 4);
            }
        });
        const zeros = scratchOf('zeros', 16);
        return {
            pipeline: computeFor('so-counter:set', COUNTER_WGSL, 'setFilled', [COUNTER_ENTRIES],
                'gl:feedback-begin'),
            label: 'gl:feedback-begin',
            groups: [[
                { binding: COUNTER_BINDING.counters, resource: whole(countersOf(),
                    MOST_COUNTERS * 4) },
                { binding: COUNTER_BINDING.params, resource: uniform(words) },
                { binding: COUNTER_BINDING.args, resource: whole(zeros, 16) },
            ]],
            grid: [1, 1, 1],
        };
    };

    /**
     * The vertex shader over every position of a draw without a geometry
     * shader, keeping what transform feedback captures, and the list stream
     * output reads it by: each position in order, `vpp` a primitive.
     *
     * @param {GeometryDraw} draw  its `passes` unused: the capture's code is `code`
     * @param {string} code @param {number} registers @param {number} vpp
     */
    const vertexCapture = (draw, code, registers, vpp)=>{
        const prims = Math.floor(draw.positions / vpp);
        const positions = draw.instances * prims * vpp;
        if (positions === 0)
        {
            return null;
        }
        const bytes = positions * registers * REGISTER;
        if (bytes > MOST_BYTES)
        {
            services.lose(`a draw of ${positions} positions captured nothing: what transform`
                + ' feedback keeps of it is past the room a buffer between the passes has');
            return null;
        }
        const vsOut = scratchOf('captured', bytes);
        const room = draw.instances * prims;
        const args = new Uint32Array(4 * STREAM_ARGS_WORDS);
        args[5] = room;
        return {
            passes: [vertexPass(draw, code, positions, prims * vpp, whole(vsOut, bytes))],
            kept: { vertices: whole(vsOut, bytes), registers, room, vpp,
                indices: uniform(Uint32Array.from({ length: positions }, (_, k)=>k)),
                args: uniform(args) },
        };
    };

    /**
     * Stream output of what a draw's last pass kept: whole primitives into
     * the capture's buffers, after what each holds, then the counters moved on.
     *
     * @param {string} key  the writes' identity, for the code's cache
     * @param {{ vertices: object, registers: number, indices: object, args: object,
     *     room: number, vpp: number }} kept
     * @param {import('../d3d10/geometry-wgsl.js').StreamOutWrite[]} writes
     * @param {({ object: object, gpu: any, end: number, stride: number } | null)[]} buffers
     */
    const streamOut = (key, kept, writes, buffers)=>{
        const params = new Uint32Array(20);
        /** @type {object[]} */
        const bound = [];
        for (let slot = 0; slot < 4; slot++)
        {
            const buffer = buffers[slot] ?? null;
            const counter = buffer ? counterFor(buffer.object) : -1;
            if (buffer && counter >= 0)
            {
                params.set([counter, buffer.end, buffer.stride, 1], slot * 4);
                bound.push({ binding: STREAM_OUT_BINDING.buffers + slot, resource: {
                    buffer: buffer.gpu, offset: 0, size: Math.max(4, buffer.gpu.size & ~3) } });
            }
            else
            {
                // Two writable bindings may not share a buffer.
                bound.push({ binding: STREAM_OUT_BINDING.buffers + slot,
                    resource: whole(scratchOf(`unbound-${slot}`, 16), 16) });
            }
        }
        params[16] = kept.room;
        const stage = { streams: [0], outputVertices: kept.vpp, outputRegisters: kept.registers };
        const code = streamOutWgsl(stage, writes);
        const cached = `so:${key}|${kept.vpp}|${kept.registers}`;
        const group = [[
            { binding: STREAM_OUT_BINDING.vertices, resource: kept.vertices },
            { binding: STREAM_OUT_BINDING.indices, resource: kept.indices },
            { binding: STREAM_OUT_BINDING.args, resource: kept.args },
            { binding: STREAM_OUT_BINDING.counters, resource: whole(countersOf(),
                MOST_COUNTERS * 4) },
            { binding: STREAM_OUT_BINDING.params, resource: uniform(params) },
            ...bound,
        ]];
        counted.captured++;
        return [
            { pipeline: computeFor(`${cached}|out`, code, 'streamOut', [STREAM_OUT_ENTRIES],
                'gl:stream-out'), label: 'gl:stream-out', groups: group,
            grid: [Math.ceil((kept.room * kept.vpp) / 64), 1, 1] },
            { pipeline: computeFor(`${cached}|done`, code, 'streamOutDone', [STREAM_OUT_ENTRIES],
                'gl:stream-out-done'), label: 'gl:stream-out-done', groups: group,
            grid: [1, 1, 1] },
        ];
    };

    /**
     * The pass writing a draw of a capture's arguments, read where the draw
     * is made (`drawIndirect`): one slot for every such draw, as the passes
     * and the draws run in the order recorded.
     *
     * @param {object} buffer  the capture's first buffer object
     * @param {{ offset: number, stride: number, most: number, shape: readonly number[],
     *     instances: number, first: number, baseVertex: number, indexed: boolean }} draw
     * @returns {{ pass: { pipeline: Promise<any>, label: string, groups: object[][],
     *     grid: number[] }, args: { gpu: any, offset: number } } | null}
     */
    const capturedArgs = (buffer, draw)=>{
        const counter = counterFor(buffer);
        if (counter < 0)
        {
            return null;
        }
        const args = scratchOf('captured', CAPTURED_ARGS_BYTES, BufferUsage.INDIRECT);
        counted.capturedDraws++;
        return {
            pass: {
                pipeline: computeFor('so-counter:captured', CAPTURED_WGSL, 'drawCaptured',
                    [COUNTER_ENTRIES], 'gl:draw-captured'),
                label: 'gl:draw-captured',
                groups: [[
                    { binding: COUNTER_BINDING.counters, resource: whole(countersOf(),
                        MOST_COUNTERS * 4) },
                    { binding: COUNTER_BINDING.params, resource: uniform(new Uint32Array([
                        counter, draw.stride, draw.offset, 0,
                        draw.instances, draw.first, draw.baseVertex >>> 0, draw.indexed ? 1 : 0,
                        draw.shape[0], draw.shape[1], draw.shape[2],
                        Math.min(draw.most, 0xffffffff),
                        0, 0, 0, 0])) },
                    { binding: COUNTER_BINDING.args, resource: whole(args,
                        CAPTURED_ARGS_BYTES) },
                ]],
                grid: [1, 1, 1],
            },
            args: { gpu: args.gpu, offset: 0 },
        };
    };

    return {
        prepare,
        vertexPass,
        vertexCapture,
        begin,
        streamOut,
        capturedArgs,
        /** The counters buffer, whose first two words a draw's queries read. */
        counters: ()=>countersOf().gpu,
        /** Sixteen zero bytes, which a counter is cleared from. */
        zeros: ()=>scratchOf('zeros', 16).gpu,
        diagnostics: ()=>({ ...counted }),
    };
}
