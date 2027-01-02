/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A draw through a geometry shader, as WebGPU draws it: compute passes and a
 * draw, recorded in the order they run.
 *
 * 1. The vertex shader over every position of the draw (`linkVertexPatches`),
 *    what it wrote kept at the registers the geometry shader reads.
 * 2. The geometry shader, one invocation a primitive and instance of the
 *    shader (`linkGeometry`): the vertices it emits a stream, each kept in its
 *    invocation's places, and how many primitives and vertices it made.
 * 3. The running sums of the primitives (`GEOMETRY_SCAN_WGSL`): each
 *    invocation's first, and the arguments of each stream's draw.
 * 4. The index lists of each stream's primitives (`geometryIndexWgsl`), a
 *    strip made a list.
 * 5. Stream output, where the shader declares one (`streamOutWgsl`), and its
 *    counters moved on.
 * 6. The draw, indexed and indirect, of the rasterized stream's list, its
 *    vertex stage reading the places (`linkGeometryDraw`).
 *
 * A vertex shader's bytecode made a geometry shader to stream out is a stage
 * that passes each primitive on (`passThroughGeometry`).
 *
 * After the tessellator the first pass is the domain shader instead, over
 * every index the tessellator wrote (`linkDomainPositions`), and the
 * geometry shader takes them as a list of its primitives; how many there are
 * is on the GPU, so the passes are sized by the most the tessellator may
 * write and an invocation past what it did write makes nothing.
 *
 * The buffers between the passes are shared by every such draw of a frame,
 * as the tessellator's are (`tessellation.js`).
 */

import {
    COUNTER, COUNTER_BINDING, COUNTER_WGSL, GEOMETRY_INDEX_BINDING, GEOMETRY_SCAN_BINDING,
    GEOMETRY_SCAN_WGSL, STREAM_ARGS_WORDS, STREAM_OUT_BINDING, geometryIndexWgsl, streamOutWgsl,
} from './geometry-wgsl.js';
import {
    DOMAIN_POSITION_BINDING, GEOMETRY_BINDING, GEOMETRY_DRAW_BINDING, STAGE,
    VERTEX_PATCH_BINDING,
} from './wgsl.js';
import { LockFlags } from '../webgpu/internal/buffers.js';
import { LinkedOf, createVertexPasses } from './linked-passes.js';
import { DXGI_FORMAT } from './constants.js';
import { SO_NO_RASTERIZED_STREAM } from './streamout.js';

/** What a uniform binding's offset is a multiple of, at the least a device may ask. */
const UNIFORM_SLOT = 256;
/** A draw's uniforms: the vertex program's (two slots), the shader's, the passes'. */
const SLOT = Object.freeze({ vertex: 0, geometry: 2, scan: 3, list: 4, out: 5 });
const SLOTS = 6;
const SLOT_WORDS = UNIFORM_SLOT / 4;
/** Where a draw's arguments sit in the arguments buffer: a storage binding's alignment. */
const ARGS_SLOT = 256;
/** The stream-output buffers a counter is kept for, at the most. */
const MOST_COUNTERS = 16384;
/** The most bytes one buffer between the passes may take. */
const MOST_BYTES = 1 << 27;
/** Nothing before the pixel shader writes through views here. @type {readonly any[]} */
const NO_VIEWS = Object.freeze([]);
/**
 * The passes before a draw through a geometry shader, and the draw: one, written over by the
 * next, so read before it.
 */
class Passes {
    /** The first `count` are this draw's, in their order. @type {any[]} */
    commands = [];
    count = 0;
    /** The pipelines the draw waits for, the first `waiting`. @type {Promise<any>[]} */
    waits = [];
    waiting = 0;
    /** @type {any} */
    gs = null;
    /** @type {any} */
    stage = null;
    /** What the draw reads, where a stream is rasterized. @type {Passes['list'] | null} */
    drawn = null;
    list = { stream: 0, topology: '', vertices: /** @type {any} */ (null), bytes: 0,
        args: /** @type {any} */ (null), argsAt: 0, indices: /** @type {any} */ (null) };

    /** @param {import('./draw-records.js').DispatchRecord} record */
    add(record){
        this.commands[this.count++] = record;
        return record;
    }
}
const DRAWN_THROUGH = new Passes();

/** After the tessellator nothing is read from the program's streams. */
const NO_STREAMS = Object.freeze({ buffers: [], slots: [] });

/** The vertices of each primitive of a topology, as Direct3D numbers them. */
const TOPOLOGY_VERTICES = Object.freeze(/** @type {Record<number, number>} */ ({
    1: 1, 2: 2, 3: 2, 4: 3, 5: 3, 10: 4, 11: 4, 12: 6, 13: 6,
}));
const STRIPS = Object.freeze([3, 5, 11, 13]);
/** The list the tessellator's primitives are, as Direct3D numbers it. */
const TESSELLATED_TOPOLOGY = Object.freeze(/** @type {Record<string, number>} */ ({
    'point-list': 1, 'line-list': 2, 'triangle-list': 4,
}));
/** A list of primitives of so many vertices, as the draw over them takes it. */
const LIST_TOPOLOGY = Object.freeze(['', 'point-list', 'line-list', 'triangle-list']);

const COMPUTE = STAGE.COMPUTE;
/** @param {number} binding @param {number} visibility @param {string} type */
const entry = (binding, visibility, type)=>({ binding, visibility, buffer: { type } });

const GEOMETRY_ENTRIES = [
    entry(GEOMETRY_BINDING.inputs, COMPUTE, 'read-only-storage'),
    entry(GEOMETRY_BINDING.indices, COMPUTE, 'read-only-storage'),
    entry(GEOMETRY_BINDING.vertices, COMPUTE, 'storage'),
    entry(GEOMETRY_BINDING.starts, COMPUTE, 'storage'),
    entry(GEOMETRY_BINDING.counts, COMPUTE, 'storage'),
    entry(GEOMETRY_BINDING.params, COMPUTE, 'uniform'),
];
/** A geometry shader after the tessellator reads how many indices it wrote too. */
const LIMITED_GEOMETRY_ENTRIES = [...GEOMETRY_ENTRIES,
    entry(GEOMETRY_BINDING.limit, COMPUTE, 'read-only-storage')];
/** Group 1 of the domain shader run over the tessellator's indices. */
const DOMAIN_POSITION_ENTRIES = [
    ...['points', 'constants', 'domain', 'indices', 'offsets'].map(name=>entry(
        DOMAIN_POSITION_BINDING[/** @type {'points'} */ (name)], COMPUTE, 'read-only-storage')),
    entry(DOMAIN_POSITION_BINDING.params, COMPUTE, 'uniform'),
    entry(DOMAIN_POSITION_BINDING.out, COMPUTE, 'storage'),
    entry(DOMAIN_POSITION_BINDING.count, COMPUTE, 'read-only-storage'),
];
const SCAN_ENTRIES = [
    entry(GEOMETRY_SCAN_BINDING.counts, COMPUTE, 'read-only-storage'),
    entry(GEOMETRY_SCAN_BINDING.offsets, COMPUTE, 'storage'),
    entry(GEOMETRY_SCAN_BINDING.args, COMPUTE, 'storage'),
    entry(GEOMETRY_SCAN_BINDING.params, COMPUTE, 'uniform'),
];
const INDEX_ENTRIES = [
    entry(GEOMETRY_INDEX_BINDING.starts, COMPUTE, 'read-only-storage'),
    entry(GEOMETRY_INDEX_BINDING.counts, COMPUTE, 'read-only-storage'),
    entry(GEOMETRY_INDEX_BINDING.offsets, COMPUTE, 'read-only-storage'),
    entry(GEOMETRY_INDEX_BINDING.indices, COMPUTE, 'storage'),
    entry(GEOMETRY_INDEX_BINDING.params, COMPUTE, 'uniform'),
];
const STREAM_OUT_ENTRIES = [
    entry(STREAM_OUT_BINDING.vertices, COMPUTE, 'read-only-storage'),
    entry(STREAM_OUT_BINDING.indices, COMPUTE, 'read-only-storage'),
    entry(STREAM_OUT_BINDING.args, COMPUTE, 'read-only-storage'),
    entry(STREAM_OUT_BINDING.counters, COMPUTE, 'storage'),
    entry(STREAM_OUT_BINDING.params, COMPUTE, 'uniform'),
    ...[0, 1, 2, 3].map(index=>entry(STREAM_OUT_BINDING.buffers + index, COMPUTE, 'storage')),
];
const COUNTER_ENTRIES = [
    entry(COUNTER_BINDING.counters, COMPUTE, 'storage'),
    entry(COUNTER_BINDING.params, COMPUTE, 'uniform'),
    entry(COUNTER_BINDING.args, COMPUTE, 'storage'),
];
/** Group 2 of the draw: the places its vertices are read from. */
export const GEOMETRY_DRAW_ENTRIES = Object.freeze([
    entry(GEOMETRY_DRAW_BINDING.vertices, STAGE.VERTEX, 'read-only-storage'),
]);

/**
 * The words of each stream-output slot a declaration writes, and its stride.
 *
 * @param {any} gs  the translated shader, for its outputs
 * @param {readonly import('./streamout.js').StreamOutputEntry[]} entries
 * @param {readonly number[] | null} strides
 * @returns {{ writes: import('./geometry-wgsl.js').StreamOutWrite[], strides: number[] }}
 */
export function streamOutWrites(gs, entries, strides){
    /** @type {Map<number, import('./geometry-wgsl.js').StreamOutWrite>} */
    const bySlot = new Map();
    /** @type {number[]} */
    const words = [0, 0, 0, 0];
    for (const declared of entries)
    {
        const slot = declared.OutputSlot;
        let write = bySlot.get(slot);
        if (!write)
        {
            write = { slot, stream: declared.Stream ?? 0, words: [] };
            bySlot.set(slot, write);
        }
        if (declared.SemanticName)
        {
            const name = declared.SemanticName.toUpperCase();
            const element = gs.outputs.find((/** @type {any} */ output)=>
                output.name.toUpperCase() === name && output.index === declared.SemanticIndex
                && (output.stream ?? 0) === (declared.Stream ?? 0));
            if (element)
            {
                const first = [0, 1, 2, 3].find(c=>(element.mask & (1 << c)) !== 0) ?? 0;
                for (let c = 0; c < declared.ComponentCount; c++)
                {
                    write.words.push({ register: element.register,
                        component: Math.min(3, first + declared.StartComponent + c),
                        word: words[slot] + c });
                }
            }
        }
        words[slot] += declared.ComponentCount;
    }
    return {
        writes: [...bySlot.values()],
        strides: words.map((count, slot)=>(strides && strides[slot] ? strides[slot] : count * 4)),
    };
}

/**
 * @typedef {{ key: string, entries: any[] }} LinkedPass  its pipeline's key (`computed`), and
 *     what its shader binds
 * @typedef {{ writes: import('./geometry-wgsl.js').StreamOutWrite[], strides: number[] }} StreamOut
 */

/**
 * A geometry shader's stage and all that is made of it alone: `passes`, its own program by how
 * it is limited (`linkedStage`); `list`, its index lists' pipeline; `so`, what it streams out.
 *
 * @typedef {{ gs: any, stage: import('./wgsl.js').GeometryStage, passes: LinkedPass[],
 *     list: string, so: StreamOut | null, out: string, outDone: string }} StageMade
 */

/** @param {import('./linked-passes.js').PassServices} services */
export function createGeometry(services){
    const { backend, BufferUsage, lose, computeFor, computed, idOf, records } = services;
    const { geometryStage, linkDomainPositions, linkGeometry, passThroughGeometry }
        = services.shaders;
    const diverge = services.diverge ?? (()=>{});
    const vertexPass = createVertexPasses(services, { key: 'gs-vs', label: 'd3d11:vs-geometry' });
    /** The domain shader as such a pass, by it, its hull shader and the geometry shader.
     * @type {LinkedOf<LinkedPass & { vertices: number }>} */
    const domainPasses = new LinkedOf();
    /** @type {WeakMap<object, StageMade[]>} a shader's translation -> its stage */
    const stages = new WeakMap();
    /** @type {Record<string, any>} */
    const scratch = {};
    let params = /** @type {any} */ (null);
    let args = /** @type {any} */ (null);
    let counters = /** @type {any} */ (null);
    /** @type {WeakMap<object, number>} stream-output buffer -> its counter */
    const counterOf = new WeakMap();
    let nextCounter = COUNTER.filled;
    let drawn = 0;
    const counted = { draws: 0, invocations: 0, streamedOut: 0, autoDraws: 0, cut: 0 };

    /** @param {string} name @param {number} bytes @param {number} [extra] */
    const scratchOf = (name, bytes, extra = 0)=>{
        let buffer = scratch[name];
        if (!buffer || buffer.size < bytes)
        {
            if (buffer)
            {
                backend.releaseDynamicBuffer(buffer);
            }
            let size = Math.max(256, buffer ? buffer.size : 0);
            while (size < bytes)
            {
                size *= 2;
            }
            buffer = backend.createDynamicBuffer({ label: `d3d11:geometry:${name}`, size,
                usage: BufferUsage.STORAGE | BufferUsage.COPY_SRC | BufferUsage.COPY_DST | extra,
                keep: false, gpuOnly: true });
            scratch[name] = buffer;
        }
        buffer.markRead();
        return buffer;
    };

    /** @param {any} buffer @param {number} bytes @param {number} [offset] */
    const whole = (buffer, bytes, offset = 0)=>({ buffer: buffer.gpu, offset,
        size: Math.max(16, Math.ceil(bytes / 16) * 16) });

    /** The device's counters: each stream's statistics and each buffer's filled size. */
    const countersOf = ()=>{
        if (!counters)
        {
            counters = backend.createDynamicBuffer({ label: 'd3d11:stream-output:counters',
                size: MOST_COUNTERS * 4,
                usage: BufferUsage.STORAGE | BufferUsage.COPY_SRC | BufferUsage.COPY_DST,
                keep: false, gpuOnly: true });
        }
        counters.markRead();
        return counters;
    };

    /** @param {any} buffer the resource @returns {number} its counter, or -1 past the most */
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

    /** A draw's uniforms as words, `SLOT_WORDS` a slot: written for each, sent whole. */
    const drawWords = new Uint32Array(SLOTS * SLOT_WORDS);
    const drawBytes = new Uint8Array(drawWords.buffer);
    /** `drawWords` in slots of `params` no draw of the frame reads: where they begin there. */
    const putParams = ()=>{
        const at = drawn * SLOTS * UNIFORM_SLOT;
        const bytes = SLOTS * UNIFORM_SLOT;
        if (!params || params.size < at + bytes)
        {
            if (params)
            {
                backend.releaseDynamicBuffer(params);
            }
            params = backend.createDynamicBuffer({ label: 'd3d11:geometry:params',
                size: Math.max(4 * bytes, 2 * (at + bytes)),
                usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST, keep: false });
        }
        // Each draw writes a slot no draw of the frame read: in place. The
        // frame's first takes a backing of its own, the last frame's draws
        // reading theirs until it is submitted -- where a lock that may
        // overwrite read bytes renamed the whole buffer at every draw, and
        // a load that drew for minutes before a submit kept every one.
        const lock = params.lock(at, bytes, drawn === 0 ? LockFlags.DISCARD
            : LockFlags.NOOVERWRITE);
        lock.data.set(drawBytes);
        params.unlock(lock);
        params.markRead(at, at + bytes);
        drawn++;
        return at;
    };

    /** Room in `args` for the draw `putParams` was last asked for: where it begins. */
    const argsFor = ()=>{
        const bytes = drawn * ARGS_SLOT;
        if (!args || args.size < bytes)
        {
            if (args)
            {
                backend.releaseDynamicBuffer(args);
            }
            args = backend.createDynamicBuffer({ label: 'd3d11:geometry:args',
                size: Math.max(4096, 2 * bytes),
                usage: BufferUsage.STORAGE | BufferUsage.INDIRECT | BufferUsage.COPY_SRC,
                keep: false, gpuOnly: true });
        }
        args.markRead();
        return (drawn - 1) * ARGS_SLOT;
    };

    /**
     * The geometry stage a shader is, translated once: a vertex shader's
     * bytecode is a stage that passes on primitives of the draw's vertices.
     *
     * @param {any} bound  the stage, its shader translated for what is bound to it
     * @param {number} vertices  the draw's primitive, for a pass-through
     * @returns {StageMade}
     */
    const stageOf = (bound, vertices)=>{
        const { shader } = bound;
        const translated = services.translatedFor(bound);
        let byVertices = stages.get(translated);
        if (byVertices === undefined)
        {
            byVertices = [];
            stages.set(translated, byVertices);
        }
        const at = shader.passThrough ? vertices : 0;
        let made = byVertices[at];
        if (made === undefined)
        {
            const { shader: gs, stage } = shader.passThrough
                ? passThroughGeometry(translated, vertices)
                : { shader: translated, stage: geometryStage(shader.container, translated) };
            const declared = shader.streamOutput ?? null;
            const out = `so:${idOf(shader)}|${stage.inputVertices}`;
            made = { gs, stage, passes: [], out: `${out}|out`, outDone: `${out}|done`,
                list: `gs-list:${stage.streams.length}|${stage.maxOut}|${stage.outputVertices}`,
                so: declared ? streamOutWrites(gs, declared.entries, declared.strides) : null };
            byVertices[at] = made;
        }
        return made;
    };

    /**
     * The geometry shader's own pass: a draw whose count is on the GPU stops at it (`limited`),
     * and an indirect one at its instances too (`instanced`).
     *
     * @param {any} shader @param {StageMade} made @param {boolean} limited
     * @param {boolean} instanced
     * @returns {LinkedPass}
     */
    const linkedStage = (shader, made, limited, instanced)=>{
        const at = limited ? instanced ? 2 : 1 : 0;
        const known = made.passes[at];
        if (known !== undefined && computed(known.key) !== undefined)
        {
            return known;
        }
        const linked = linkGeometry(made.gs, made.stage, limited ? { limited, instanced } : {});
        const key = `gs:${idOf(made.gs)}|${made.stage.inputVertices}${limited ? '|limited' : ''}`
            + `${instanced ? '|instanced' : ''}`;
        computeFor(key, linked.code, 'geometryMain',
            [linked.entries, limited ? LIMITED_GEOMETRY_ENTRIES : GEOMETRY_ENTRIES],
            `d3d11:gs#${idOf(shader)}`, linked.unsupported);
        return made.passes[at] = { key, entries: linked.entries };
    };

    /**
     * The domain shader over every index the tessellator wrote, for the geometry shader.
     *
     * @param {any} stage  the domain stage @param {any} hullShader
     * @param {any} hull  its linked stage
     * @param {any} shader @param {StageMade} made  the geometry shader's
     * @returns {LinkedPass & { vertices: number }}
     */
    const linkedDomain = (stage, hullShader, hull, shader, made)=>{
        const ds = services.translatedFor(stage);
        const { inputVertices, inputRegisters } = made.stage;
        const passes = domainPasses.of(ds, hullShader, shader);
        let at = 0;
        while (at < passes.length && passes[at].vertices !== inputVertices)
        {
            at++;
        }
        if (at < passes.length && computed(passes[at].key) !== undefined)
        {
            return passes[at];
        }
        const linked = linkDomainPositions(ds, stage.shader.container, hullShader.container, hull,
            made.gs.inputs, inputRegisters);
        const key = `gs-ds:${idOf(ds)}|${idOf(hullShader)}|${idOf(shader)}|`
            + `${inputVertices}`;
        computeFor(key, linked.code, 'domainPositions', [linked.entries, DOMAIN_POSITION_ENTRIES],
            `d3d11:ds-geometry#${idOf(ds)}`, linked.unsupported);
        return passes[at] = { key, entries: linked.entries, vertices: inputVertices };
    };

    /**
     * A buffer bound as words, or zeros.
     *
     * @param {import('./draw-records.js').BindingRun} into @param {number} binding
     * @param {any} resource
     */
    const bindWords = (into, binding, resource)=>{
        const backing = resource ? services.backingOf(resource) : null;
        if (!backing || !backing.gpu || backing.gpu.size < 4)
        {
            into.putBuffer(binding, services.placeholder().gpu, 0, 16);
            return;
        }
        backing.gpu.markRead();
        const size = backing.gpu.gpu.size ?? Math.ceil(backing.gpu.size / 4) * 4;
        into.putBuffer(binding, backing.gpu.gpu, 0, size & ~3);
    };

    /**
     * The bytes the largest buffer between the passes takes for a draw of
     * `instances` instances of `points` positions making `prims` primitives
     * each through a stage.
     *
     * @param {import('./wgsl.js').GeometryStage} stage
     * @param {number} instances @param {number} points @param {number} prims
     */
    const largestOf = (stage, instances, points, prims)=>{
        const invocations = instances * prims * stage.instances;
        const streams = stage.streams.length;
        const vpp = stage.outputVertices;
        return Math.max(invocations * streams * stage.maxOut * stage.outputRegisters * 16,
            instances * points * stage.inputRegisters * 16,
            streams * invocations * Math.max(1, stage.maxOut - vpp + 1) * vpp * 4);
    };

    /**
     * A draw cut to some of its instances and, within one instance, some of
     * its primitives: its first vertex or index moved on to the run's first
     * primitive, and the bases the geometry shader numbers its primitives and
     * instances on from (and, for an indirect draw, stops at the count on the
     * GPU by).
     *
     * @param {any} draw  the draw, its counts known (an indirect one as bounded)
     * @param {{ instance: number, instances: number, primitive: number,
     *     primitives: number | null }} cut
     * @param {number} vertices  a primitive's
     */
    const applyCut = (draw, cut, vertices)=>{
        const first = draw.startInstance ?? 0;
        const made = { ...draw, startInstance: first + cut.instance, instanceCount: cut.instances,
            primitiveBase: cut.primitive, instanceBase: cut.instance };
        if (cut.primitives === null)
        {
            return made;
        }
        const count = cut.primitives * vertices;
        return draw.indexCount !== undefined
            ? { ...made, startIndex: (draw.startIndex ?? 0) + cut.primitive * vertices,
                indexCount: count }
            : { ...made, startVertex: (draw.startVertex ?? 0) + cut.primitive * vertices,
                vertexCount: count };
    };

    /**
     * A draw through a geometry shader as draws whose buffers between the
     * passes each fit: its instances apart, and a list's primitives in runs,
     * each run's first primitive its `primitiveBase` so the shader's
     * primitive ids go on where the run before left them. An indirect draw is
     * cut by the most it may draw, each piece stopping at the count the GPU
     * holds. A strip, `DrawAuto` and a draw after the tessellator stay whole
     * (and are said not drawn where they do not fit). Order is kept: the
     * pieces are drawn one after the other as the one draw was.
     *
     * @param {any} pipeline @param {any} draw
     * @returns {any[] | null} null where it fits as it is or cannot be cut
     */
    const pieces = (pipeline, draw)=>{
        const shader = pipeline.stages.gs?.shader;
        const topology = pipeline.topology;
        const vertices = TOPOLOGY_VERTICES[topology] ?? 0;
        // A piece is drawn as it is.
        if (!shader || draw.auto || draw.cut || draw.primitiveBase !== undefined || vertices === 0
            || pipeline.stages.hs?.shader || pipeline.stages.ds?.shader)
        {
            return null;
        }
        const { stage } = stageOf(pipeline.stages.gs, Math.min(3, vertices));
        if (stage.inputVertices !== vertices)
        {
            return null;
        }
        const sized = draw.indirect ? indirectBounds(draw, topology)?.draw : draw;
        if (!sized)
        {
            return null;
        }
        const points = sized.indexCount !== undefined ? sized.indexCount ?? 0
            : sized.vertexCount ?? 0;
        const instances = sized.instanceCount ?? 1;
        const strip = STRIPS.includes(topology);
        const prims = strip ? Math.max(0, points - vertices + 1) : Math.floor(points / vertices);
        if (prims === 0 || largestOf(stage, instances, points, prims) <= MOST_BYTES)
        {
            return null;
        }
        /** @type {{ instance: number, instances: number, primitive: number,
         *     primitives: number | null }[]} */
        const cuts = [];
        if (largestOf(stage, 1, points, prims) <= MOST_BYTES)
        {
            const each = Math.max(1, Math.floor(MOST_BYTES / largestOf(stage, 1, points, prims)));
            for (let at = 0; at < instances; at += each)
            {
                cuts.push({ instance: at, instances: Math.min(each, instances - at), primitive: 0,
                    primitives: null });
            }
        }
        else if (strip)
        {
            return null;
        }
        else
        {
            const run = Math.max(1, Math.floor(MOST_BYTES / largestOf(stage, 1, vertices, 1)));
            for (let instance = 0; instance < instances; instance++)
            {
                for (let at = 0; at < prims; at += run)
                {
                    cuts.push({ instance, instances: 1, primitive: at,
                        primitives: Math.min(run, prims - at) });
                }
            }
        }
        counted.cut++;
        // An indirect draw's counts are known only once bounded, in `prepare`.
        return cuts.map(cut=>(draw.indirect ? { ...draw, cut }
            : applyCut(draw, cut, vertices)));
    };

    /** The most primitives an instance of an indirect draw is sized for, its count unbounded. */
    const MOST_INDIRECT_PRIMITIVES = 16384;

    /**
     * An indirect draw as one of the most it may draw: its count bounded by
     * what the counter copied into it may hold (`CopyStructureCount`), else by
     * MOST_INDIRECT_PRIMITIVES, its instances as the program last wrote them;
     * and the copies of its count and instances into the words the geometry
     * shader stops at. Null where its arguments are on no GPU buffer.
     *
     * @param {any} draw @param {number} topology
     * @returns {{ draw: any, limit: any, copies: object[] } | null}
     */
    const indirectBounds = (draw, topology)=>{
        const { buffer, offset } = draw.indirect;
        const backing = services.backingOf(buffer);
        if (!backing?.gpu)
        {
            return null;
        }
        const indexed = draw.indexCount !== undefined;
        const host = new DataView(backing.bytes.buffer, backing.bytes.byteOffset,
            backing.bytes.byteLength);
        /** @param {number} k */
        const argument = k=>host.getUint32(offset + 4 * k, true);
        /** @param {number} k @returns {number | undefined} */
        const bound = k=>backing.counted?.get(offset + 4 * k);
        const vertices = TOPOLOGY_VERTICES[topology] ?? 3;
        let points = bound(0);
        if (points === undefined)
        {
            points = MOST_INDIRECT_PRIMITIVES * vertices;
            diverge(`an indirect draw through a geometry shader whose count no structure count`
                + ` bounds draws at most ${MOST_INDIRECT_PRIMITIVES} primitives an instance`);
        }
        const instances = Math.max(1, bound(1) ?? argument(1));
        backing.gpu.markRead();
        const limit = scratchOf('indirect-limit', 16);
        const copy = (/** @type {number} */ k, /** @type {number} */ to)=>({ kind: 'copyBuffer',
            source: backing.gpu.gpu, sourceOffset: offset + 4 * k, destination: limit.gpu,
            destinationOffset: to, size: 4 });
        return {
            limit,
            copies: [copy(0, 0), copy(1, 4)],
            draw: indexed
                ? { ...draw, indirect: undefined, indexCount: points, instanceCount: instances,
                    startIndex: argument(2), baseVertex: argument(3) | 0,
                    startInstance: argument(4) }
                : { ...draw, indirect: undefined, vertexCount: points, instanceCount: instances,
                    startVertex: argument(2), startInstance: argument(3) },
        };
    };

    /**
     * The passes before a draw through a geometry shader, or null where the
     * draw makes nothing (said where Direct3D would have made something).
     *
     * @param {any} pipeline the device's state (`PipelineSnapshot`)
     * @param {{ vertexCount: number, startVertex: number, instanceCount?: number,
     *     indexCount?: number, startIndex?: number, baseVertex?: number,
     *     startInstance?: number, indirect?: any, auto?: any, cut?: any,
     *     primitiveBase?: number, instanceBase?: number }} draw
     * @param {any} [tessellated]  the tessellator's passes before it (`tessellation.js`'s
     *     `prepare`), whose indices the geometry shader takes in place of the draw's
     * @returns {Passes | null}  read before the next
     */
    const prepare = (pipeline, draw, tessellated = null)=>{
        const shader = pipeline.stages.gs.shader;
        const vertexShader = pipeline.stages.vs.shader;
        if (!vertexShader)
        {
            return null;
        }
        if (draw.auto || (draw.indirect && tessellated))
        {
            lose(`${draw.auto ? 'DrawAuto' : 'an indirect draw of patches'} through a geometry`
                + ' shader is not drawn: how many primitives it draws is on the GPU, and the'
                + ' passes before it are sized by it');
            return null;
        }
        // An indirect draw: its counts are on the GPU. The passes are sized
        // by the most it may draw and the geometry shader runs for what the
        // arguments hold (`gsLimit`, the count and the instances copied
        // there), the rest of the arguments as the program last wrote them.
        const indirect = draw.indirect ? indirectBounds(draw, pipeline.topology) : null;
        if (draw.indirect && !indirect)
        {
            return null;
        }
        const topology = tessellated ? TESSELLATED_TOPOLOGY[tessellated.topology] ?? 4
            : pipeline.topology;
        const vertices = TOPOLOGY_VERTICES[topology] ?? (topology >= 33 ? topology - 32 : 0);
        if (indirect)
        {
            draw = draw.cut ? applyCut(indirect.draw, draw.cut, vertices) : indirect.draw;
        }
        const made = stageOf(pipeline.stages.gs, Math.min(3, vertices));
        const { gs, stage } = made;
        if (vertices !== stage.inputVertices)
        {
            lose(`a draw of primitives of ${vertices} vertices through a geometry shader that`
                + ` takes ${stage.inputVertices} is not drawn, as Direct3D draws none`);
            return null;
        }
        if (topology === 13)
        {
            lose('a triangle strip with adjacency through a geometry shader is not drawn');
            return null;
        }
        // The tessellator's instances are among its patches already.
        const indexed = !tessellated && draw.indexCount !== undefined;
        const points = tessellated ? tessellated.positions
            : indexed ? draw.indexCount ?? 0 : draw.vertexCount;
        const instances = tessellated ? 1 : draw.instanceCount ?? 1;
        const prims = STRIPS.includes(topology) ? Math.max(0, points - vertices + 1)
            : Math.floor(points / vertices);
        const invocations = instances * prims * stage.instances;
        if (invocations === 0)
        {
            return null;
        }
        const streams = stage.streams.length;
        const register = 16;
        const vpp = stage.outputVertices;
        const placesBytes = invocations * streams * stage.maxOut * stage.outputRegisters
            * register;
        const room = invocations * Math.max(1, stage.maxOut - vpp + 1);
        if (placesBytes > MOST_BYTES || instances * points * stage.inputRegisters * register
            > MOST_BYTES || streams * room * vpp * 4 > MOST_BYTES)
        {
            lose(`a draw of ${invocations} geometry shader invocations is not drawn: what they`
                + ' could make is past the room a buffer between the passes has');
            return null;
        }

        // 1. the vertex shader over every position of the draw, or the domain
        // shader over every index the tessellator wrote
        const domainShader = tessellated ? pipeline.stages.ds.shader : null;
        const domain = tessellated ? linkedDomain(pipeline.stages.ds, pipeline.stages.hs.shader,
            tessellated.hull.stage, shader, made) : null;
        const vertex = domain ? null : vertexPass(pipeline.stages.vs, pipeline.inputLayout,
            pipeline.vertexStrides, { shader, inputs: gs.inputs, registers: stage.inputRegisters,
                vertices: stage.inputVertices });
        if (typeof vertex === 'string')
        {
            lose(`a draw through a geometry shader is not drawn: ${vertex}`);
            return null;
        }
        const layout = vertex?.layout ?? NO_STREAMS;
        const first = /** @type {LinkedPass} */ (domain ?? vertex);
        const vertexPipeline = computed(first.key);
        const indexBytes = indexed ? pipeline.indexFormat === DXGI_FORMAT.R16_UINT ? 2 : 4 : 0;
        drawWords.fill(0);
        const vertexAt = SLOT.vertex * SLOT_WORDS;
        drawWords[vertexAt] = instances * points;
        drawWords[vertexAt + 1] = points;
        drawWords[vertexAt + 2] = indexBytes;
        drawWords[vertexAt + 3] = pipeline.indexOffset ?? 0;
        drawWords[vertexAt + 4] = indexed ? draw.startIndex ?? 0 : draw.startVertex;
        drawWords[vertexAt + 5] = draw.baseVertex ?? 0;
        drawWords[vertexAt + 6] = draw.startInstance ?? 0;
        for (let k = 0; k < layout.slots.length; k++)
        {
            drawWords[vertexAt + 8 + 4 * k] = pipeline.vertexOffsets[layout.slots[k]] ?? 0;
            drawWords[vertexAt + 9 + 4 * k] = layout.buffers[k].arrayStride ?? 0;
        }
        const geometryAt = SLOT.geometry * SLOT_WORDS;
        drawWords[geometryAt] = invocations;
        drawWords[geometryAt + 1] = prims;
        drawWords[geometryAt + 2] = topology;
        drawWords[geometryAt + 3] = points;
        drawWords[geometryAt + 4] = indexBytes;
        drawWords[geometryAt + 5] = pipeline.indexOffset ?? 0;
        drawWords[geometryAt + 6] = indexed ? draw.startIndex ?? 0 : 0;
        drawWords[geometryAt + 7] = draw.primitiveBase ?? 0;
        drawWords[geometryAt + 8] = draw.instanceBase ?? 0;
        const scanAt = SLOT.scan * SLOT_WORDS;
        drawWords[scanAt] = invocations;
        drawWords[scanAt + 1] = room;
        drawWords[scanAt + 2] = vpp;
        const listAt = SLOT.list * SLOT_WORDS;
        drawWords[listAt] = invocations;
        drawWords[listAt + 1] = room;

        // Stream output, where the shader declares one.
        const { so } = made;
        const soBuffers = so ? streamOutOf(pipeline, so, room) : null;
        const at = putParams();
        const argsAt = argsFor();

        const vsBytes = instances * points * stage.inputRegisters * register;
        const vsOut = scratchOf('vertices', vsBytes);
        const places = scratchOf('places', placesBytes);
        const startsBytes = invocations * streams * stage.maxOut * 4;
        const starts = scratchOf('starts', startsBytes);
        const counts = scratchOf('counts', invocations * 32);
        const offsets = scratchOf('offsets', invocations * 16);
        const indicesBytes = streams * room * vpp * 4;
        const indices = scratchOf('indices', indicesBytes, BufferUsage.INDEX);

        const passes = DRAWN_THROUGH;
        passes.count = passes.waiting = 0;
        // The tessellator's first word: the indices it wrote; an indirect
        // draw's count and instances, copied from its arguments.
        const limitGpu = tessellated ? tessellated.args.gpu : indirect ? indirect.limit.gpu : null;
        const limitAt = tessellated ? tessellated.args.offset : 0;
        if (indirect)
        {
            passes.commands[passes.count++] = indirect.copies[0];
            passes.commands[passes.count++] = indirect.copies[1];
        }
        const before = passes.add(records.takeDispatch());
        if (domainShader)
        {
            before.begin('d3d11:ds-geometry',
                'a domain shader run before a geometry shader was skipped', vertexPipeline, true,
                Math.ceil(points / 64));
            services.bindingsFor(pipeline.stages.ds, first.entries, NO_VIEWS, before.own);
            const { group } = /** @type {NonNullable<typeof tessellated>} */ (tessellated);
            before.pass.begin(group.length + 2);
            for (let k = 0; k < group.length; k++)
            {
                before.pass.put(group[k].binding, group[k].resource);
            }
            before.pass.putWhole(DOMAIN_POSITION_BINDING.out, vsOut, vsBytes);
            before.pass.putBuffer(DOMAIN_POSITION_BINDING.count, limitGpu, limitAt, 16);
        }
        else
        {
            before.begin('d3d11:vs-geometry',
                'a vertex shader run before a geometry shader was skipped', vertexPipeline, true,
                Math.ceil((instances * points) / 64));
            services.bindingsFor(pipeline.stages.vs, first.entries, NO_VIEWS, before.own);
            before.pass.begin(3 + layout.slots.length);
            bindWords(before.pass, VERTEX_PATCH_BINDING.indices,
                indexed ? pipeline.indexBuffer : null);
            before.pass.putWhole(VERTEX_PATCH_BINDING.out, vsOut, vsBytes);
            before.pass.putWhole(VERTEX_PATCH_BINDING.params, params,
                32 + 16 * Math.max(1, layout.buffers.length), at + SLOT.vertex * UNIFORM_SLOT);
            for (let k = 0; k < layout.slots.length; k++)
            {
                bindWords(before.pass, VERTEX_PATCH_BINDING.streams + k,
                    pipeline.vertexBuffers[layout.slots[k]]);
            }
        }

        // 2. the geometry shader
        const linked = linkedStage(shader, made, limitGpu !== null, indirect !== null);
        const geometryPipeline = computed(linked.key);
        const run = passes.add(records.takeDispatch()).begin('d3d11:gs',
            'a geometry shader was skipped', geometryPipeline, true, Math.ceil(invocations / 64));
        if (shader.passThrough)
        {
            run.own.begin(0);
        }
        else
        {
            services.bindingsFor(pipeline.stages.gs, linked.entries, NO_VIEWS, run.own);
        }
        run.pass.begin(limitGpu === null ? 6 : 7);
        run.pass.putWhole(GEOMETRY_BINDING.inputs, vsOut, vsBytes);
        bindWords(run.pass, GEOMETRY_BINDING.indices, indexed ? pipeline.indexBuffer : null);
        run.pass.putWhole(GEOMETRY_BINDING.vertices, places, placesBytes);
        run.pass.putWhole(GEOMETRY_BINDING.starts, starts, startsBytes);
        run.pass.putWhole(GEOMETRY_BINDING.counts, counts, invocations * 32);
        run.pass.putWhole(GEOMETRY_BINDING.params, params, 48, at + SLOT.geometry * UNIFORM_SLOT);
        if (limitGpu !== null)
        {
            run.pass.putBuffer(GEOMETRY_BINDING.limit, limitGpu, limitAt, 16);
        }

        // 3-4. the sums and the lists
        const argsBytes = 4 * STREAM_ARGS_WORDS * 4;
        const scan = passes.add(records.takeDispatch()).begin('d3d11:geometry-scan',
            'a geometry shader\'s sums were skipped', computed('gs-scan') ?? computeFor('gs-scan',
                GEOMETRY_SCAN_WGSL, 'scanGeometry', [SCAN_ENTRIES], 'd3d11:geometry-scan'), false);
        scan.pass.begin(4);
        scan.pass.putWhole(GEOMETRY_SCAN_BINDING.counts, counts, invocations * 32);
        scan.pass.putWhole(GEOMETRY_SCAN_BINDING.offsets, offsets, invocations * 16);
        scan.pass.putBuffer(GEOMETRY_SCAN_BINDING.args, args.gpu, argsAt, argsBytes);
        scan.pass.putWhole(GEOMETRY_SCAN_BINDING.params, params, 16,
            at + SLOT.scan * UNIFORM_SLOT);
        const list = passes.add(records.takeDispatch()).begin('d3d11:geometry-list',
            'a geometry shader\'s lists were skipped', computed(made.list) ?? listing(made), false,
            Math.ceil(invocations / 64));
        list.pass.begin(5);
        list.pass.putWhole(GEOMETRY_INDEX_BINDING.starts, starts, startsBytes);
        list.pass.putWhole(GEOMETRY_INDEX_BINDING.counts, counts, invocations * 32);
        list.pass.putWhole(GEOMETRY_INDEX_BINDING.offsets, offsets, invocations * 16);
        list.pass.putWhole(GEOMETRY_INDEX_BINDING.indices, indices, indicesBytes);
        list.pass.putWhole(GEOMETRY_INDEX_BINDING.params, params, 16,
            at + SLOT.list * UNIFORM_SLOT);

        passes.waits[passes.waiting++] = /** @type {Promise<any>} */ (vertexPipeline);
        passes.waits[passes.waiting++] = /** @type {Promise<any>} */ (geometryPipeline);
        for (let k = 0; k < (tessellated?.waits.length ?? 0); k++)
        {
            passes.waits[passes.waiting++] = tessellated.waits[k];
        }
        // 5. stream output
        if (so && soBuffers && so.writes.length > 0)
        {
            const writer = computed(made.out) ?? computeFor(made.out,
                streamOutWgsl(stage, so.writes), 'streamOut', [STREAM_OUT_ENTRIES],
                `d3d11:stream-out#${idOf(shader)}`);
            const done = computed(made.outDone) ?? computeFor(made.outDone,
                streamOutWgsl(stage, so.writes), 'streamOutDone', [STREAM_OUT_ENTRIES],
                `d3d11:stream-out-done#${idOf(shader)}`);
            const writes = passes.add(records.takeDispatch()).begin('d3d11:stream-out',
                'stream output was skipped', writer, false, Math.ceil((room * vpp) / 64));
            const ends = passes.add(records.takeDispatch()).begin('d3d11:stream-out-done',
                'stream output\'s counts were skipped', done, false);
            for (const { pass } of [writes, ends])
            {
                pass.begin(5 + soBuffers.length);
                pass.putWhole(STREAM_OUT_BINDING.vertices, places, placesBytes);
                pass.putWhole(STREAM_OUT_BINDING.indices, indices, indicesBytes);
                pass.putBuffer(STREAM_OUT_BINDING.args, args.gpu, argsAt, argsBytes);
                pass.putWhole(STREAM_OUT_BINDING.counters, countersOf(), MOST_COUNTERS * 4);
                pass.putWhole(STREAM_OUT_BINDING.params, params, 80,
                    at + SLOT.out * UNIFORM_SLOT);
                for (const { binding, resource } of soBuffers)
                {
                    pass.put(binding, resource);
                }
            }
            passes.waits[passes.waiting++] = writer;
            passes.waits[passes.waiting++] = done;
            counted.streamedOut++;
        }
        counted.draws++;
        counted.invocations += invocations;

        // 6. the draw, of the rasterized stream
        const rasterized = shader.passThrough ? 0 : shader.rasterizedStream ?? 0;
        const slot = stage.streams.indexOf(rasterized);
        passes.gs = gs;
        passes.stage = stage;
        passes.drawn = null;
        if (rasterized !== SO_NO_RASTERIZED_STREAM && slot >= 0 && !shader.passThrough)
        {
            const { list: lists } = passes;
            lists.stream = rasterized;
            lists.topology = LIST_TOPOLOGY[vpp];
            lists.vertices = places;
            lists.bytes = placesBytes;
            lists.args = args.gpu;
            lists.argsAt = argsAt + slot * STREAM_ARGS_WORDS * 4;
            lists.indices = indices.gpu;
            passes.drawn = lists;
        }
        return passes;
    };

    /**
     * The words the stream-output pass is given, into `drawWords`, and the buffers it writes, as
     * its group's last bindings.
     *
     * @param {any} pipeline @param {StreamOut} so @param {number} room  its vertices, a stream
     * @returns {{ binding: number, resource: object }[]}
     */
    const streamOutOf = (pipeline, so, room)=>{
        const words = drawWords.subarray(SLOT.out * SLOT_WORDS);
        const buffers = [];
        for (let slot = 0; slot < 4; slot++)
        {
            const buffer = pipeline.streamOutput?.[slot] ?? null;
            const backing = buffer ? services.backingOf(buffer) : null;
            const counter = buffer ? counterFor(buffer) : -1;
            if (buffer && backing?.gpu && counter >= 0)
            {
                backing.gpu.markRead();
                backing.gpuDirty = true;
                const size = (buffer.desc.ByteWidth ?? backing.gpu.size) & ~3;
                words.set([counter, size, so.strides[slot], 1], slot * 4);
                buffers.push({ binding: STREAM_OUT_BINDING.buffers + slot,
                    resource: { buffer: backing.gpu.gpu, offset: 0, size: Math.max(4, size) } });
                continue;
            }
            if (buffer && counter < 0)
            {
                lose('a stream-output buffer past the most this device counts is not written');
            }
            // A buffer of its own: two writable bindings may not share one.
            buffers.push({ binding: STREAM_OUT_BINDING.buffers + slot,
                resource: whole(scratchOf(`unbound-${slot}`, 16), 16) });
        }
        words[16] = room;
        return buffers;
    };

    /** A stage's index lists' pipeline, not built yet. @param {StageMade} made */
    const listing = ({ stage, list })=>computeFor(list, geometryIndexWgsl({
        streams: stage.streams.length, maxOut: stage.maxOut, outputVertices: stage.outputVertices,
    }), 'listGeometry', [INDEX_ENTRIES], 'd3d11:geometry-list');

    /**
     * A bind of stream-output buffers: the filled size of each given an
     * offset is set to it, in its turn among the GPU's work; an offset of
     * -1 appends where the buffer's last stream output ended.
     *
     * @param {readonly any[]} buffers @param {readonly number[]} offsets
     * @returns {any | null} the command that sets them
     */
    const bind = (buffers, offsets)=>{
        drawWords.fill(0);
        let any = false;
        buffers.slice(0, 4).forEach((buffer, slot)=>{
            const offset = offsets[slot] ?? 0;
            const counter = buffer ? counterFor(buffer) : -1;
            if (!buffer || counter < 0 || offset >>> 0 === 0xffffffff)
            {
                return;
            }
            drawWords.set([counter, offset >>> 0, 1, 0], slot * 4);
            any = true;
        });
        if (!any)
        {
            return null;
        }
        const at = putParams();
        const zeros = services.placeholder();
        return {
            kind: 'dispatch', what: 'a stream-output bind\'s offsets were not set', ids: [],
            pipeline: computeFor('so-counter:set', COUNTER_WGSL, 'setFilled', [COUNTER_ENTRIES],
                'd3d11:stream-out-set'),
            label: 'd3d11:stream-out-set',
            groups: [[
                { binding: COUNTER_BINDING.counters, resource: whole(countersOf(),
                    MOST_COUNTERS * 4) },
                { binding: COUNTER_BINDING.params, resource: { buffer: params.gpu,
                    offset: at, size: 64 } },
                { binding: COUNTER_BINDING.args, resource: { buffer: zeros.gpu, offset: 0,
                    size: 16 } },
            ]],
            grid: [1, 1, 1],
        };
    };

    /**
     * The arguments of `DrawAuto`: the vertices stream output last left in
     * the buffer bound at the first vertex slot, after the bytes its offset
     * skips.
     *
     * @param {any} buffer @param {number} stride @param {number} offset
     * @returns {{ command: any, args: { gpu: any, offset: number } } | null}
     */
    const autoArgs = (buffer, stride, offset)=>{
        const counter = buffer ? counterFor(buffer) : -1;
        if (counter < 0)
        {
            return null;
        }
        drawWords.fill(0);
        drawWords.set([counter, stride, offset]);
        const at = putParams();
        const argsAt = argsFor();
        counted.autoDraws++;
        return {
            command: {
                kind: 'dispatch', what: 'DrawAuto\'s count was skipped', ids: [],
                pipeline: computeFor('so-counter:auto', COUNTER_WGSL, 'drawAuto',
                    [COUNTER_ENTRIES], 'd3d11:draw-auto'),
                label: 'd3d11:draw-auto',
                groups: [[
                    { binding: COUNTER_BINDING.counters, resource: whole(countersOf(),
                        MOST_COUNTERS * 4) },
                    { binding: COUNTER_BINDING.params, resource: { buffer: params.gpu,
                        offset: at, size: 64 } },
                    { binding: COUNTER_BINDING.args, resource: { buffer: args.gpu,
                        offset: argsAt, size: 16 } },
                ]],
                grid: [1, 1, 1],
            },
            args: { gpu: args.gpu, offset: argsAt },
        };
    };

    /**
     * A read-back of the streams' statistics where it is recorded, for a
     * query's beginning or end: `words` once the frame holding it is back.
     *
     * @returns {{ command: any, mark: { words: Uint32Array | null, failed: boolean } }}
     */
    const statistics = ()=>{
        const mark = { words: /** @type {Uint32Array | null} */ (null), failed: false };
        return {
            mark,
            command: {
                kind: 'readbackBuffer',
                ranges: [{ buffer: countersOf().gpu, offset: 0, size: COUNTER.filled * 4 }],
                /** @param {Uint8Array[] | null} results */
                deliver(results){
                    // A read-back is delivered once more, empty, after its frame.
                    if (mark.words)
                    {
                        return;
                    }
                    if (!results || !results[0])
                    {
                        mark.failed = true;
                        mark.words = new Uint32Array(COUNTER.filled);
                        return;
                    }
                    const bytes = results[0];
                    mark.words = new Uint32Array(bytes.buffer.slice(bytes.byteOffset,
                        bytes.byteOffset + COUNTER.filled * 4));
                },
            },
        };
    };

    return {
        prepare,
        pieces,
        bind,
        autoArgs,
        statistics,
        /** The frame is recorded: its uniform and argument slots are free again. */
        endFrame(){
            drawn = 0;
        },
        diagnostics: ()=>({ ...counted, counters: nextCounter - COUNTER.filled }),
    };
}
