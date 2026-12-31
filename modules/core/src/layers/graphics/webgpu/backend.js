/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { errorText } from '../../../system/error-text.js';
import { createOcclusionRooms } from './internal/occlusion-rooms.js';
import { createDeviceAnswers } from './internal/device-answers.js';
import { textureBytes } from './ledger.js';
import { LockFlags, createCarries, createDynamicBuffer } from './internal/buffers.js';
import {
    createBindingCache, createGoneResources, createUniformPool, dynamicOffsetsOf, ownsItsViews,
} from './internal/bindings.js';
import { BlocksBound, createBindingSets } from './internal/binding-sets.js';
import { ABSENT_PROFILER, createProfiler } from './internal/profiler.js';
import { createGpuTimer } from './internal/gputime.js';
import { createShaderCache } from './internal/shaders.js';
import { createBlockEncoder } from './internal/block-encoder.js';
import { blockInfo, createTextureUploader } from './internal/textures.js';
import { checkExtent, fullTarget, viewportState } from './internal/viewport.js';
import { createPipelineCache, pipelineDescriptor } from './internal/pipeline.js';
import { generateFixedFunction } from './internal/fixedfunction.js';
import { decodeFvf } from './internal/vertexformat.js';
import { ObjectCache } from './internal/object-cache.js';
import { createUploads } from './internal/uploads.js';
import { Cuts, scopeOf } from './internal/scope.js';
import {
    DEPTH_WRITE_SHADER, depthHasStencil, depthReadGrid, depthReadShader, depthReadValues,
} from './internal/depth.js';

/**
 * The rendering backend every guest-facing graphics API sits on.
 *
 * The device and the queue arrive injected and nothing here reads a global, so
 * the whole thing runs in a test against a recording double. See `contract.js`
 * for the semantics; the shapes of the failures each part guards against are
 * documented where the guard lives.
 *
 * The frame is the important structure. A frame owns the only command encoder,
 * and ending it is the only path to `queue.submit` -- there is no submit on the
 * backend, on the frame, or on a pass, so submitting twice in a frame is not
 * something a caller can express by mistake. Switching render targets opens a
 * new pass on that same encoder.
 */

/** WebGPU's `GPUBufferUsage` bits, spelled out so nothing here reads a global. */
const BufferUsage = {
    MAP_READ: 0x0001,
    MAP_WRITE: 0x0002,
    COPY_SRC: 0x0004,
    COPY_DST: 0x0008,
    INDEX: 0x0010,
    VERTEX: 0x0020,
    UNIFORM: 0x0040,
    STORAGE: 0x0080,
    INDIRECT: 0x0100,
    QUERY_RESOLVE: 0x0200,
};

/** @type {number[]} */
const NO_COUNTS = [];
const NO_PIXELS = new Uint8Array(0);
/** The most occlusion queries a frame counts: WebGPU's own limit on one set. */
const OCCLUSION_CAPACITY = 4096;

// WebGPU takes a descriptor. A label for each slot in the frame history
// lets a refusal name its frame without making a string at every submit.
const RING = 600;
const FRAME_LABELS = Array.from({ length: RING }, (_, slot)=>({ label: 'frame#' + slot }));

/** `GPUMapMode` bits, likewise. */
const MapMode = {
    READ: 0x0001,
};

/**
 * The buffer belongs to this read. Only a synchronous consumer may use
 * the mapped bytes. Any result kept by the caller must own its storage.
 *
 * @template T
 * @param {ReturnType<typeof createDeviceAnswers>} answers
 * @param {any} staging @param {(bytes: Uint8Array) => T} consume
 */
async function mappedRead(answers, staging, consume){
    try
    {
        await answers.of(staging.mapAsync(MapMode.READ), 'what is read back');
        try
        {
            return consume(new Uint8Array(staging.getMappedRange()));
        }
        finally
        {
            staging.unmap();
        }
    }
    finally
    {
        staging.destroy();
    }
}

/** `GPUShaderStage` bits, likewise. */
const STAGE_FRAGMENT = 0x2;
const STAGE_COMPUTE = 0x4;

/** `GPUTextureUsage` bits, likewise. */
const TextureUsage = {
    COPY_SRC: 0x01,
    COPY_DST: 0x02,
    TEXTURE_BINDING: 0x04,
    STORAGE_BINDING: 0x08,
    RENDER_ATTACHMENT: 0x10,
};

/**
 * Clearing a render-target chain to a transparent black loses contribution on
 * every hop when the result is alpha-blended again on sampling, and the blend
 * arithmetic stays perfectly correct while the image fades to nothing. Opaque
 * is therefore the default; a transparent clear has to be asked for by name.
 */
const OPAQUE_BLACK = { r: 0, g: 0, b: 0, a: 1 };

/** What the report says of long passes while there was none. */
const NOT_ASKED = 'not asked: no pass was so long';
/** The most draws by index a pass with a stencil reference has where the browser forgets it. */
const SHORT_PASS = 480;
/** A group bound with no dynamic offsets. @type {number[]} */
const NO_OFFSETS = /** @type {any} */ (Object.freeze([]));

/**
 * Whether a group's dynamic offsets are the ones it is bound at.
 *
 * @param {number[]} held @param {number[] | undefined} offsets
 */
function sameOffsets(held, offsets){
    if (!offsets)
    {
        return held.length === 0;
    }
    if (held.length !== offsets.length)
    {
        return false;
    }
    for (let at = 0; at < held.length; at++)
    {
        if (held[at] !== offsets[at])
        {
            return false;
        }
    }
    return true;
}

/** The frames shown by which the buffer of `copyThroughBuffer` is judged: two seconds at 60. */
const BETWEEN_FRAMES = 120;

/**
 * @param {import('./contract.js').BackendOptions} options
 * @returns {any}
 */
export function createBackend(options){
    const { device, queue, presentTo, onScreen = null } = options;
    const now = import.meta.BOTTLIFY_DIAGNOSTICS === false ? ()=>0
        : options.now === undefined ? ()=>performance.now() : options.now;
    // A measurement nothing draws by, left out of a production bundle.
    const profiler = import.meta.BOTTLIFY_DIAGNOSTICS !== false
        ? createProfiler({ now, frameHistory: options.frameHistory }) : ABSENT_PROFILER;
    // The GPU's own time per pass, where the device can stamp it.
    const gpuTimer = createGpuTimer({ device, run: options.run,
        enabled: import.meta.BOTTLIFY_DIAGNOSTICS !== false });
    const answers = createDeviceAnswers({ device, say: options.late,
        after: options.answersLateAfter });
    const occlusionRooms = createOcclusionRooms({ device, usage: BufferUsage, answers,
        most: OCCLUSION_CAPACITY });
    const shaders = createShaderCache({ device, answers });
    /** @param {any} descriptor @returns {Promise<any>} */
    const renderPipeline = descriptor=>answers.of(device.createRenderPipelineAsync(descriptor),
        `the pipeline ${descriptor.label ?? ''}`);
    /** @param {any} descriptor @returns {Promise<any>} */
    const computePipeline = descriptor=>answers.of(
        /** @type {any} */ (device).createComputePipelineAsync(descriptor),
        `the compute pipeline ${descriptor.label ?? ''}`);
    /** The most draws by index of a pass with a stencil reference, till the device has shown
     * that it keeps one through more: asked as the first such pass comes. */
    let shortPass = options.shortPass ?? SHORT_PASS;
    /** What it answered, for the report. */
    let longPass = NOT_ASKED;
    let begunAgain = 0;
    const askLongPass = ()=>{
        longPass = 'not answered yet';
        // Loaded here: most programs have no such pass.
        void import('./internal/long-pass.js').then(({ keepsLongPass })=>
            keepsLongPass(device, queue, answers)).then(answer=>{
            longPass = answer;
            shortPass = answer === 'kept' ? Infinity : shortPass;
        }, e=>{
            longPass = `not measured: ${errorText(e)}`;
        });
    };
    /** Every cache of GPU objects by state there is, for the report. @type {Set<ObjectCache<any, any>>} */
    const caches = new Set();
    /** Every owner's cuts, by which the caches they share turn. */
    const everyone = new Cuts(null);
    /**
     * @param {import('./internal/object-cache.js').CachedKind} kind
     * @param {{ letGo?: (value: any) => void }} [how]
     * @param {{ frames: Cuts }} [owner]  whose frames ask of it
     * @returns {ObjectCache<any, any>}
     */
    const createCache = (kind, how, owner)=>{
        const made = new ObjectCache(kind, { ...how, frames: owner?.frames ?? everyone });
        caches.add(made);
        return made;
    };
    /** What `depthPipelines` built, by format. */
    const depthPipelines = createCache('pipeline');
    /** @param {string} format */
    const buildDepthPipelines = async format=>{
        const stencil = depthHasStencil(format);
        const label = `depth:${format}`;
        const readLayout = device.createBindGroupLayout({ label: `${label}:read`, entries: [
            { binding: 0, visibility: STAGE_COMPUTE,
                texture: { sampleType: 'depth', viewDimension: '2d' } },
            ...(stencil ? [{ binding: 1, visibility: STAGE_COMPUTE,
                texture: { sampleType: 'uint', viewDimension: '2d' } }] : []),
            { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        ] });
        const readModule = await shaders.build({ code: depthReadShader(stencil),
            label: `${label}:read` });
        const read = await computePipeline({
            label: `${label}:read`,
            layout: device.createPipelineLayout({ label: `${label}:read`,
                bindGroupLayouts: [readLayout] }),
            compute: { module: readModule, entryPoint: 'computeMain' },
        });
        const writeLayout = device.createBindGroupLayout({ label: `${label}:write`, entries: [
            { binding: 0, visibility: STAGE_FRAGMENT, buffer: { type: 'read-only-storage' } },
        ] });
        const writeModule = await shaders.build({ code: DEPTH_WRITE_SHADER,
            label: `${label}:write` });
        const writePipelineLayout = device.createPipelineLayout({ label: `${label}:write`,
            bindGroupLayouts: [writeLayout] });
        const face = { compare: 'always', failOp: 'keep', depthFailOp: 'keep', passOp: 'replace' };
        /** @param {string} entryPoint @param {number} bit -1 for the depth */
        const make = (entryPoint, bit)=>renderPipeline({
            label: `${label}:write:${bit}`,
            layout: writePipelineLayout,
            vertex: { module: writeModule, entryPoint: 'vertexMain' },
            fragment: { module: writeModule, entryPoint, targets: [],
                ...(bit >= 0 ? { constants: { bit } } : {}) },
            primitive: { topology: 'triangle-list' },
            depthStencil: {
                format,
                depthWriteEnabled: bit < 0,
                depthCompare: 'always',
                ...(stencil ? { stencilFront: face, stencilBack: face, stencilReadMask: 0xff,
                    stencilWriteMask: bit < 0 ? 0 : 1 << bit } : {}),
            },
        });
        return {
            stencil,
            read: { gpu: read, layout: readLayout },
            write: {
                depth: await make('depthMain', -1),
                bits: stencil
                    ? await Promise.all(Array.from({ length: 8 },
                        (_, bit)=>make('stencilMain', bit)))
                    : [],
                layout: writeLayout,
            },
        };
    };
    const scratches = options.scratches;
    const uniforms = createUniformPool({
        device,
        queue,
        // Readable back, so a frame's dump can compare the block a draw was
        // shaded with against the one recorded for it; the flag costs nothing.
        usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST | BufferUsage.COPY_SRC,
        staging: scratches?.('webgpu/uniforms'),
        nextPage: scratches && (()=>scratches('webgpu/uniforms')),
    });
    // For the backend's life: a group names a layout, a texture view, a
    // sampler and the uniform ring, none of which changes per draw, so the
    // same group serves the same draw in every frame. A group per draw per
    // frame was a descriptor churn the device did not always keep up with.
    const cache = createBindingCache({ device, frames: everyone });
    const sets = createBindingSets({ frames: everyone });
    /** What was bound and is destroyed. */
    const goneResources = createGoneResources([cache, sets]);
    /**
     * A set's group for this layout and these blocks (`Pass.bindSet`), in the order the draws
     * that list their entries have them.
     *
     * @param {number} index @param {any} layout
     * @param {import('./internal/binding-sets.js').BindingSet} set
     * @param {any} first @param {number} firstAt @param {any} second @param {number} secondAt
     */
    const findSet = (index, layout, set, first, firstAt, second, secondAt)=>{
        const { length } = set.resources;
        while (setEntries.length < length + 2)
        {
            setEntries.push({ binding: 0, resource: null });
        }
        let count = 0;
        if (first !== null)
        {
            setEntries[count].binding = firstAt;
            setEntries[count++].resource = first;
        }
        set.entriesInto(setEntries, count);
        count += length;
        if (second !== null)
        {
            setEntries[count].binding = secondAt;
            setEntries[count++].resource = second;
        }
        const before = cache.created();
        set.keep(layout, first, second, cache.get(layout, setEntries, undefined, index, count));
        profiler.countBindGroup(cache.created() > before);
    };
    /** What `findSet` finds a group by, as many as the longest had. @type {{ binding: number, resource: any }[]} */
    const setEntries = [];
    /**
     * Blocks as the entries of their group, each given its slot in the uniform ring: one list
     * of each length, written over, as the group is found from them at once.
     *
     * @type {{ binding: number, resource: any }[][]}
     */
    const blockEntryLists = [];
    /** @param {readonly any[]} blocks */
    const blockEntries = blocks=>{
        const entries = blockEntryLists[blocks.length] ??= blocks.map((_, binding)=>({ binding,
            resource: { buffer: null, offset: 0, size: 0, dynamicOffset: 0 } }));
        for (let binding = 0; binding < blocks.length; binding++)
        {
            profiler.countUniformBlock();
            uniforms.allocate(blocks[binding], entries[binding].resource);
        }
        return entries;
    };
    const ONE_OFFSET = [0];
    const TWO_OFFSETS = [0, 0];
    /**
     * The dynamic offsets of the group being bound, handed on at once: an
     * array of each count, written over (`dynamicOffsetsOf`).
     *
     * @type {number[][]}
     */
    const bindOffsets = [];
    /**
     * The offsets a pass bound last at each slot, by slot and count: one list of each, the
     * open pass's, written over (`Pass.setBindings`).
     * @type {number[][][]}
     */
    const keptOffsets = [];

    /**
     * A pipeline per distinct state, built once.
     *
     * The layout is explicit and shared: every fixed-function shader declares
     * the same uniform block at binding zero and its textures from binding one
     * upward, so a layout per stage count is all that is needed, and an
     * automatic layout -- which drops a binding the generated shader happened
     * not to use -- is never reached.
     */
    const fixedFunctionLayouts = createCache('layout');

    /**
     * @param {readonly string[]} dimensions  Each stage's texture: '2d', 'cube', '3d' or
     *     'shadow' (a depth texture compared). A binding of one kind does not take a
     *     view of another.
     */
    const layoutForStages = dimensions=>{
        const key = dimensions.join(',');
        const stageCount = dimensions.length;
        const existing = fixedFunctionLayouts.get(key);
        if (existing)
        {
            return existing;
        }
        /** @type {any[]} */
        const entries = [
            // The block is bound at a dynamic offset into the uniform ring,
            // so the group that carries it never names a per-draw buffer.
            { binding: 0, visibility: 3, buffer: { type: 'uniform', hasDynamicOffset: true } },
        ];
        for (let index = 0; index < stageCount; index++)
        {
            // A shadow map is a depth texture read through a comparison sampler.
            const shadow = dimensions[index] === 'shadow';
            entries.push({ binding: 1 + index * 2, visibility: 2,
                texture: shadow ? { sampleType: 'depth' }
                    : dimensions[index] === '2d' ? {} : { viewDimension: dimensions[index] } });
            entries.push({ binding: 2 + index * 2, visibility: 2,
                sampler: shadow ? { type: 'comparison' } : {} });
        }
        const group = device.createBindGroupLayout({
            label: `fixed-function:${key}`,
            entries,
        });
        const made = {
            group,
            pipeline: device.createPipelineLayout({
                label: `fixed-function:${key}`,
                bindGroupLayouts: [group],
            }),
        };
        fixedFunctionLayouts.set(key, made);
        return made;
    };

    const pipelines = createPipelineCache({
        cache: createCache('pipeline'),
        build: async state=>{
            // A vertex shader means the caller owns the module; fixed function
            // means this builds one from the state, which is the only reason
            // the vertex format has to be decoded here at all.
            if (state.vertexShader !== 0)
            {
                throw new Error(
                    'A bound vertex shader must be translated before it reaches the backend');
            }
            const layout = state.vertexLayout ?? decodeFvf(state.fvf);
            const generated = generateFixedFunction(state, layout);
            const module = await shaders.build(generated);
            const descriptor = pipelineDescriptor(state, layout);
            const layouts = layoutForStages(
                state.stages.map(stage=>stage.dimension ?? '2d'));

            return {
                bindGroupLayout: layouts.group,
                vertexLayout: layout,
                gpu: await renderPipeline({
                    label: generated.label,
                    layout: layouts.pipeline,
                    vertex: {
                        module,
                        entryPoint: 'vertexMain',
                        buffers: descriptor.vertexBuffers,
                    },
                    fragment: {
                        module,
                        entryPoint: 'fragmentMain',
                        targets: descriptor.targets,
                    },
                    primitive: descriptor.primitive,
                    depthStencil: descriptor.depthStencil,
                    multisample: descriptor.multisample,
                }),
            };
        },
    });

    /** One for every dynamic buffer. @param {string} label @param {number} bytes */
    const bufferUploaded = (label, bytes)=>profiler.bufferUpload(label, bytes);

    /** Each dynamic buffer's owner, whose frames its backings are numbered by.
     * @type {Map<any, any>} */
    const dynamicBuffers = new Map();
    /** Buffers and textures let go of, the first `dyingCount`, each destroyed once its owner's
     * cut `at` is submitted. @type {{ gpu: any, at: number, owner?: any }[]} */
    const dying = [];
    let dyingCount = 0;
    /** @param {{ gpu: any, at: number, owner?: any }} one @param {any} owner */
    const dies = (one, owner)=>{
        one.owner = owner;
        dying[dyingCount++] = one;
    };
    /** The copies of the renames made before the frame open now (`sendUploads`): they go with its
     * submit, or before it where a buffer is written or destroyed first. @type {any} */
    let carriedFirst = null;
    /** @type {any[]} */
    const carriedAlone = [null];
    const settleCarried = ()=>{
        if (carriedFirst)
        {
            carriedAlone[0] = carriedFirst;
            carriedFirst = null;
            queue.submit(carriedAlone);
            carriedAlone[0] = null;
            profiler.count('submits');
        }
    };
    /** The queue as dynamic buffers write by it: a write stands over what was carried before it. */
    const settledQueue = {
        /** @type {(gpu: any, at: number, bytes: any, from: number, size: number) => void} */
        writeBuffer(gpu, at, bytes, from, size){
            settleCarried();
            queue.writeBuffer(gpu, at, bytes, from, size);
        },
    };
    /** A buffer about to be destroyed: no copy still to go names it. @param {any} gpu */
    const forgetCarries = gpu=>{
        settleCarried();
        carries.forget(gpu);
    };
    /** Destroys what is let go of and no frame still to come reads. */
    const sweep = ()=>{
        for (let i = dyingCount - 1; i >= 0; i--)
        {
            const { gpu, at, owner } = dying[i];
            if (at < owner.frames.submits)
            {
                dying[i] = dying[--dyingCount];
                dying[dyingCount] = /** @type {any} */ (null);
                forgetCarries(gpu);
                uploads.wrote(gpu);
                onScreen?.overwriting(gpu);
                goneResources.add(gpu);
                gpu.destroy();
            }
        }
    };
    // Only the buffers with work at the frame's end are visited there: a run makes a
    // buffer for every buffer object it ever creates.
    /**
     * The buffers touched since the last frame's end, each once (its `touched`), and those
     * still retiring after it: a list kept, where a set emptied and filled every frame
     * made its table again.
     *
     * @type {any[]}
     */
    const touchedBuffers = [];
    let touchedCount = 0;
    /**
     * What a frame writes into the copies dynamic buffers keep on the processor
     * (`createDynamicBuffer`'s `copied`): this one so far, the most one wrote, all of them,
     * and how many wrote any. Against `shadowBytes`, what of the copies is used.
     */
    const copied = { frame: 0, most: 0, total: 0, frames: 0, sameOver: 0, sameOverBytes: 0 };
    const dynamicHeld = ()=>{
        const held = { buffers: 0, bytes: 0, shadowBytes: 0, spares: 0, spareBytes: 0,
            sparesFreed: 0, copied: { ...copied } };
        for (const buffer of dynamicBuffers.keys())
        {
            const { capacity, shadow, spares, sparesFreed } = buffer.held;
            held.buffers++;
            held.bytes += capacity;
            held.shadowBytes += shadow;
            held.spares += spares;
            held.spareBytes += spares * capacity;
            held.sparesFreed += sparesFreed;
        }
        return held;
    };
    const touched = (/** @type {any} */ buffer)=>{
        if (!buffer.touched)
        {
            buffer.touched = true;
            touchedBuffers[touchedCount++] = buffer;
        }
    };
    const carries = createCarries(device);
    /** What each dynamic buffer is made with. */
    const bufferMaker = { device, queue: settledQueue, onUpload: bufferUploaded, carry: carries.add,
        copied, touched };
    /**
     * The bytes the touched buffers owe the GPU, sent; then the contents renames kept, copied old
     * backing to new, which leave those bytes alone.
     *
     * @returns {any}  the copies' commands, to go ahead of the frame's draws, if any
     */
    const sendUploads = ()=>{
        for (let at = 0; at < touchedCount; at++)
        {
            touchedBuffers[at].flush();
        }
        return carries.finish();
    };
    const blockEncoder = createBlockEncoder(device);
    /** The texture uploads made between frames, and how many bytes of them are under way. */
    const uploads = createUploads({ device, queue, atMost: options.uploadsAtMost,
        ends: answers.counted('the end of the uploads'),
        room: options.scratches?.('webgpu/uploads'),
        // Read by the pass that makes blocks of texels too, with their head.
        usage: BufferUsage.COPY_SRC | BufferUsage.COPY_DST | BufferUsage.STORAGE
            | BufferUsage.UNIFORM,
        blocksUsage: BufferUsage.COPY_SRC | BufferUsage.STORAGE,
        onLetGo: blockEncoder.forget, encodeBlocks: blockEncoder.encode,
        onOver: texture=>onScreen?.overwriting(texture) });
    /** A texture is written in a frame, by other means than an upload. @param {any} texture */
    const wrote = texture=>{
        uploads.wrote(texture);
        onScreen?.wrote(texture);
    };
    /**
     * When each surface was last written, and when each frame was presented.
     *
     * A presented surface is not copied by the page instantly, and the frame
     * after it draws into the same texture -- with one back buffer, literally
     * the same one. If a write to that surface is submitted before the page has
     * copied it, what reaches the canvas is the next frame's cleared target
     * rather than the frame that was presented, which is a dark frame with a
     * perfectly correct draw record. Nothing else in this layer can see that,
     * because everything else is right.
     *
     * @type {{ index: number, label: string, at: number }[]}
     */
    const surfaceWrites = [];
    /** @type {{ index: number, label: string, at: number }[]} */
    const presentLog = [];
    /**
     * A record more for `ring`, the oldest one filled again once it holds `RING`: a pass
     * begun made one each.
     *
     * @param {{ index: number, label: string, at: number }[]} ring
     * @param {number} index @param {string} label
     */
    const remember = (ring, index, label)=>{
        const entry = ring.length >= RING ? /** @type {any} */ (ring.shift())
            : { index: 0, label: '', at: 0 };
        entry.index = index;
        entry.label = label;
        entry.at = now();
        ring.push(entry);
    };
    /** @type {any} */
    let openFrame = null;
    /** What `presentTo` is handed, read before it returns and filled again by the next frame. */
    const shownFrame = { surface: /** @type {any} */ (null), frameIndex: 0, at: 0 };
    /** `shownFrame` while its surface lives, else null. @type {any} */
    let lastPresented = null;
    /** What a submit is handed, alone or after the frame's carries: the queue reads the list
     * before it returns. @type {any[]} */
    const oneList = [null];
    /** @type {any[]} */
    const carriedList = [null, null];
    /** @type {any[]} */
    const twiceCarriedList = [null, null, null];
    let frameIndex = 0;
    /**
     * The staging buffer of the last snapshot to finish, kept for the next
     * one of the same size. A program that reads its target back every frame
     * would otherwise allocate and free a surface's worth of mappable memory
     * every frame; a second snapshot in flight while this one is busy gets a
     * buffer of its own, and whichever finishes second gives its buffer up.
     *
     * @type {{ buffer: any, size: number } | null}
     */
    let spareStaging = null;
    // Read by a snapshot that is still in flight when `dispose()` runs: its
    // buffer must be destroyed on arrival rather than parked into
    // `spareStaging`, which nothing will ever drain again.
    let disposed = false;
    /** @type {Set<import('../../cache/scratch.js').Scratch> | undefined} */
    let depthReads;

    /** Whether a frame is being encoded, whose uploads keep their place among its draws. */
    const inFrame = ()=>openFrame !== null && !openFrame.ended;
    const uploadTexture = createTextureUploader({
        queue: {
            writeTexture(destination, data, layout, size){
                uploads.ahead();
                uploads.wrote(destination.texture);
                onScreen?.overwriting(destination.texture);
                queue.writeTexture(destination, data, layout, size);
            },
        },
        onUpload: record=>{
            profiler.textureUpload(record);
            uploads.handed(record.bytes, inFrame());
        },
        staging: bytes=>uploads.staging(bytes, inFrame()),
        encodeBlocks: (staging, request, columns, rows, pitch, outPitch)=>{
            const blocks = uploads.blocks(rows * outPitch);
            blockEncoder.head(staging, request, columns, rows, pitch, outPitch);
            if (inFrame())
            {
                uploads.seal();
                blockEncoder.encode(openFrame.betweenPasses(), staging.buffer, staging.offset,
                    blocks, columns, rows);
            }
            uploads.pass(staging.buffer, staging.offset, blocks, columns, rows);
            return blocks;
        },
        // In a frame a copy keeps its place among the draws; between frames it goes ahead of
        // the next.
        encodeCopy: (source, destination, size, direct)=>{
            if (inFrame())
            {
                uploads.seal();
                openFrame.encodeCopy(source, destination, size);
                uploads.copy(source, destination, size, direct, true);
                return;
            }
            // It goes in a submit of its own, which no frame tells of.
            onScreen?.overwriting(destination.texture);
            uploads.copy(source, destination, size, direct);
        },
    });

    /** @param {any} descriptor */
    const createTexture = descriptor=>{
        const texture = ownsItsViews(device.createTexture(descriptor));
        profiler.count('surfacesCreated');
        return texture;
    };

    /** A surface's texture and view as they are asked for, read at the call and filled again. */
    const EXTENT = { width: 0, height: 0, depthOrArrayLayers: 1 };
    const TEXTURE = { label: '', dimension: /** @type {string | undefined} */ (undefined),
        size: EXTENT, mipLevelCount: 1, format: '', usage: 0,
        viewFormats: /** @type {readonly string[] | undefined} */ (undefined),
        asked: /** @type {string | undefined} */ (undefined) };
    const VIEW = { label: '', format: /** @type {string | undefined} */ (undefined),
        dimension: /** @type {string | undefined} */ (undefined) };
    /**
     * A surface over a texture there is already, as `createSurface` describes one.
     *
     * @param {any} texture @param {any} descriptor
     * @returns {import('./contract.js').Surface}
     */
    const surfaceOver = (texture, descriptor)=>{
        const { label = 'surface', mipLevelCount = 1 } = descriptor;
        VIEW.label = label;
        VIEW.format = undefined;
        VIEW.dimension = descriptor.dimension;
        const view = texture.createView(VIEW);
        // The same texels read through their sRGB twin, decoded to linear
        // before filtering: what a sampler asked to read sRGB is given.
        let srgbView;
        for (let index = 0; index < (descriptor.viewFormats?.length ?? 0); index++)
        {
            const format = descriptor.viewFormats[index];
            if (srgbView === undefined && format.endsWith('-srgb'))
            {
                VIEW.label = `${label}-srgb`;
                VIEW.format = format;
                srgbView = texture.createView(VIEW);
            }
        }
        return {
            texture,
            view,
            srgbView,
            width: descriptor.width,
            height: descriptor.height,
            format: descriptor.format,
            mipLevelCount,
            layers: descriptor.dimension === '3d' ? descriptor.depth ?? 1 : descriptor.layers ?? 1,
            label,
        };
    };

    /**
     * @param {any} descriptor
     * @returns {import('./contract.js').Surface}
     */
    const createSurface = descriptor=>{
        // A cube map is six layers of one texture and a view that says so; a
        // sampler given a plain 2D view of it reads one face and the shader
        // that declared a cube fails to bind. A volume is a texture of three
        // dimensions, its depth where the layers would be.
        const volume = descriptor.dimension === '3d';
        TEXTURE.label = descriptor.label === undefined ? 'surface' : descriptor.label;
        TEXTURE.dimension = volume ? '3d' : undefined;
        EXTENT.width = descriptor.width;
        EXTENT.height = descriptor.height;
        EXTENT.depthOrArrayLayers = (volume ? descriptor.depth : descriptor.layers) ?? 1;
        // The whole chain a program supplies, so a sampler can filter
        // between levels: a far surface sampled from its top level alone
        // aliases, and aliasing moves with every fraction of a texel the
        // camera moves.
        TEXTURE.mipLevelCount = descriptor.mipLevelCount ?? 1;
        TEXTURE.format = descriptor.format;
        TEXTURE.usage = descriptor.usage ?? TextureUsage.RENDER_ATTACHMENT
            | TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_SRC;
        TEXTURE.viewFormats = descriptor.viewFormats?.length ? descriptor.viewFormats
            : undefined;
        // For the ledger alone; WebGPU reads no such member.
        TEXTURE.asked = descriptor.asked;
        const texture = createTexture(TEXTURE);
        return surfaceOver(texture, descriptor);
    };

    /**
     * The colour attachments a pass descriptor names. One `target` is the
     * common case; `targets` lists several by location, a null leaving that
     * location empty, with `clearValues` saying per target whether it is
     * cleared, and to what. A pass with no colour target at all draws depth
     * alone and takes its size from `depthTarget`. Written into `PASS`, read as it begins.
     * @param {any} descriptor
     * @returns {any}  the target the pass is sized by
     */
    const colourAttachmentsOf = descriptor=>{
        const many = descriptor.targets !== undefined;
        const count = many ? descriptor.targets.length : 1;
        let sizing = null;
        for (let index = 0; index < count; index++)
        {
            const target = many ? descriptor.targets[index] : descriptor.target;
            if (target && !sizing)
            {
                sizing = target;
            }
            else if (target && (target.width !== sizing.width
                || target.height !== sizing.height))
            {
                throw new Error('The colour targets of one pass must be one size');
            }
        }
        sizing ??= descriptor.depthTarget;
        if (!sizing)
        {
            throw new Error('A pass with no target cannot be sized');
        }
        const attachments = PASS.colorAttachments;
        attachments.length = count;
        for (let index = 0; index < count; index++)
        {
            const target = many ? descriptor.targets[index] : descriptor.target;
            // None there, or one that holds nothing (Direct3D 9's NULL format).
            if (!target || target.view === null)
            {
                attachments[index] = null;
                continue;
            }
            const clearValue = many
                ? descriptor.clearValues?.[index] ?? null
                : descriptor.clear
                    ? descriptor.clearValue ?? OPAQUE_BLACK
                    : null;
            const attachment = attachments[index] = passAttachments[index] ??= {
                view: null, depthSlice: undefined, loadOp: '', storeOp: 'store',
                clearValue: OPAQUE_BLACK };
            attachment.view = target.view;
            wrote(target.texture);
            // A slice of a volume is drawn into through a view of it whole.
            attachment.depthSlice = target.depthSlice;
            attachment.loadOp = clearValue ? 'clear' : 'load';
            attachment.clearValue = clearValue ?? descriptor.clearValue ?? OPAQUE_BLACK;
        }
        return sizing;
    };
    /** What a compute pass is begun with, written over for each. */
    const COMPUTE = { label: '' };
    /** Each location's colour attachment, written over by the next pass. @type {any[]} */
    const passAttachments = [];
    /**
     * The pass descriptor the encoder is handed, written over by the next: an absent
     * member is `undefined`, which WebGPU reads as not given.
     * @type {any}
     */
    const PASS = { label: '', colorAttachments: /** @type {any[]} */ ([]),
        depthStencilAttachment: undefined, occlusionQuerySet: undefined,
        timestampWrites: undefined };

    /** What a pass begun again is given, written over each time: its blend colour and its time. */
    const BLEND_AGAIN = { r: 0.5, g: 0.5, b: 0.5, a: 0.5 };
    const TIME_AGAIN = { querySet: /** @type {any} */ (null), endOfPassWriteIndex: 1 };
    /** The depth attachment of a pass begun again: what the part before it left. */
    const DEPTH_AGAIN = { view: /** @type {any} */ (null), depthReadOnly: false,
        stencilReadOnly: false, depthLoadOp: /** @type {string | undefined} */ (undefined),
        depthStoreOp: /** @type {string | undefined} */ (undefined),
        stencilLoadOp: /** @type {string | undefined} */ (undefined),
        stencilStoreOp: /** @type {string | undefined} */ (undefined) };

    /**
     * An open pass: what each slot and group holds now, so that the same set again is no
     * call into the browser. A class, its methods made once: as an object of closures, a
     * pass made each of them again, and a frame opens many.
     */
    class Pass {
        constructor(){
            /** @type {any} */
            this.raw = null;
            /** @type {any} */
            this.target = null;
            /** @type {{ set: any, used: number, joined?: number[] } | null} */
            this.occlusion = null;
            /** @type {any} */
            this.viewportNow = null;
            this.x = this.y = this.width = this.height = this.minDepth = this.maxDepth = 0;
            /** @type {any} */
            this.pipeline = null;
            /** @type {any[]} */
            this.vertexBound = [];
            /** @type {number[]} */
            this.vertexOffsets = [];
            /** @type {any} */
            this.indexBound = null;
            this.indexFormat = '';
            this.indexOffset = 0;
            /** Where a draw's indices begin, by `setIndexBuffer`: bound no sooner than it draws. */
            /** @type {any} */
            this.indices = null;
            this.indicesFormat = '';
            this.indicesOffset = 0;
            /** The colour it blends by, no number until it is given one. */
            this.blendNow = new Float64Array(4).fill(NaN);
            /** @type {any[]} */
            this.groupsBound = [];
            /** @type {number[][]} */
            this.groupOffsets = [];
            /** @type {BlocksBound[]} */
            this.blocksBound = [];
            /** What it was begun in, for `beginAgain`. @type {any} */
            this.encoder = null;
            /** The draws by index since it was begun, or begun again. */
            this.indexed = 0;
            /** The occlusion query open, by its slot, -1 for none. */
            this.query = -1;
            this.reference = 0;
            /** What the browser was given last: the viewport's six and the scissor's four. */
            this.view = [0, 0, 0, 0, 0, 1];
            this.clip = [0, 0, 0, 0];
        }

        /**
         * A pass begun: one is open at a time, and its lists, made anew for each, were most
         * of what a pass made. Not to be kept past the next.
         *
         * @param {any} raw @param {any} target
         * @param {{ set: any, used: number, joined?: number[] } | null} occlusion
         * @param {any} encoder
         */
        opened(raw, target, occlusion, encoder){
            this.encoder = encoder;
            this.indexed = 0;
            this.query = -1;
            this.reference = 0;
            this.raw = raw;
            this.target = target;
            this.occlusion = occlusion;
            this.viewportNow = null;
            this.blendNow.fill(NaN);
            return this;
        }

        /**
         * A scissor rectangle kept on the attachment. The viewport may reach
         * past the target, the scissor may not: one past it invalidates the
         * encoder, and a negative origin is refused before it gets there --
         * either way the frame is lost rather than the part off the target.
         *
         * @param {{ x: number, y: number, width: number, height: number }} rect
         */
        scissor(rect){
            const target = this.target;
            const x0 = Math.min(Math.max(Math.floor(rect.x), 0), target.width);
            const y0 = Math.min(Math.max(Math.floor(rect.y), 0), target.height);
            const x1 = Math.min(Math.max(Math.ceil(rect.x + rect.width), x0), target.width);
            const y1 = Math.min(Math.max(Math.ceil(rect.y + rect.height), y0), target.height);
            const { clip } = this;
            clip[0] = x0;
            clip[1] = y0;
            clip[2] = x1 - x0;
            clip[3] = y1 - y0;
            this.raw.setScissorRect(x0, y0, x1 - x0, y1 - y0);
        }

        /**
         * The pass ended and another begun over what it left, all state as it was: before a
         * draw past the most that Safari keeps the stencil reference for (`long-pass.js`).
         * Every setter of this class keeps what it sets for here: the gate in
         * `long-pass.test.js` is red for one that does not.
         */
        beginAgain(){
            const { query, occlusion } = this;
            query >= 0 && this.raw.endOcclusionQuery();
            this.raw.end();
            const colours = PASS.colorAttachments;
            for (let at = 0; at < colours.length; at++)
            {
                if (colours[at])
                {
                    colours[at].loadOp = 'load';
                }
            }
            const depth = PASS.depthStencilAttachment;
            if (depth)
            {
                DEPTH_AGAIN.view = depth.view;
                DEPTH_AGAIN.depthReadOnly = depth.depthReadOnly ?? false;
                DEPTH_AGAIN.stencilReadOnly = depth.stencilReadOnly ?? false;
                DEPTH_AGAIN.depthLoadOp = depth.depthLoadOp && 'load';
                DEPTH_AGAIN.depthStoreOp = depth.depthStoreOp;
                DEPTH_AGAIN.stencilLoadOp = depth.stencilLoadOp && 'load';
                DEPTH_AGAIN.stencilStoreOp = depth.stencilStoreOp;
                PASS.depthStencilAttachment = DEPTH_AGAIN;
            }
            if (PASS.timestampWrites)
            {
                // Its time is from the first part's beginning to the last one's end.
                TIME_AGAIN.querySet = PASS.timestampWrites.querySet;
                TIME_AGAIN.endOfPassWriteIndex = PASS.timestampWrites.endOfPassWriteIndex;
                PASS.timestampWrites = TIME_AGAIN;
            }
            const raw = this.raw = this.encoder.beginRenderPass(PASS);
            profiler.count('passes');
            begunAgain++;
            this.indexed = 0;
            const { view, clip } = this;
            raw.setViewport(view[0], view[1], view[2], view[3], view[4], view[5]);
            raw.setScissorRect(clip[0], clip[1], clip[2], clip[3]);
            raw.setStencilReference(this.reference);
            const blend = this.blendNow;
            // No number: it was given none, and has the zeros a new pass has.
            if (!Number.isNaN(blend[0]))
            {
                BLEND_AGAIN.r = blend[0];
                BLEND_AGAIN.g = blend[1];
                BLEND_AGAIN.b = blend[2];
                BLEND_AGAIN.a = blend[3];
                raw.setBlendConstant(BLEND_AGAIN);
            }
            this.pipeline && raw.setPipeline(this.pipeline);
            for (let at = 0; at < this.groupsBound.length; at++)
            {
                const group = this.groupsBound[at];
                const offsets = this.groupOffsets[at];
                group && (offsets === NO_OFFSETS ? raw.setBindGroup(at, group)
                    : raw.setBindGroup(at, group, offsets));
            }
            for (let at = 0; at < this.vertexBound.length; at++)
            {
                this.vertexBound[at]
                    && raw.setVertexBuffer(at, this.vertexBound[at], this.vertexOffsets[at]);
            }
            this.indexBound
                && raw.setIndexBuffer(this.indexBound, this.indexFormat, this.indexOffset);
            if (query >= 0 && occlusion)
            {
                // Counted on in a slot of its own, and added to the first (`occlusionResults`).
                (occlusion.joined ??= []).push(query, occlusion.used);
                raw.beginOcclusionQuery(occlusion.used++);
            }
        }

        /** A draw by index is next. */
        counted(){
            // A reference of 0 is what a pass begun anew has, so nothing is lost.
            if (this.indexed >= shortPass && this.reference !== 0)
            {
                if (longPass === NOT_ASKED)
                {
                    askLongPass();
                }
                // Not where the pass throws away what its next part draws over: from here on
                // it is stored. Nor in a query with no slot left to go on in.
                if (!discards(PASS.depthStencilAttachment)
                    && (this.query < 0 || (this.occlusion?.used ?? 0) < OCCLUSION_CAPACITY))
                {
                    this.beginAgain();
                }
            }
            this.indexed++;
        }

        get viewport(){
            return this.viewportNow ?? viewportState(this);
        }

        /**
         * A replay already carries the vertex constants. Save the hardware
         * coordinates and derive the pair only when a caller asks for it.
         * @param {import('./contract.js').ViewportRect} rect
         */
        setViewport(rect){
            checkExtent(rect);
            this.viewportNow = null;
            this.x = rect.x;
            this.y = rect.y;
            this.width = rect.width;
            this.height = rect.height;
            this.minDepth = rect.minDepth ?? 0;
            this.maxDepth = rect.maxDepth ?? 1;
            this.applyViewport(this);
        }

        /** @param {Required<import('./contract.js').ViewportRect>} held */
        applyViewport(held){
            // WebGPU refuses a depth range outside 0..1, and the refusal
            // takes the frame's whole command buffer with it. Direct3D
            // takes a MaxZ past one and the depth buffer clamps what it
            // writes, which the range held to 0..1 writes too.
            const { view } = this;
            view[0] = held.x;
            view[1] = held.y;
            view[2] = held.width;
            view[3] = held.height;
            view[4] = Math.min(1, Math.max(0, held.minDepth));
            view[5] = Math.min(1, Math.max(0, held.maxDepth));
            this.raw.setViewport(view[0], view[1], view[2], view[3], view[4], view[5]);
            this.scissor(held);
        }

        /** @param {{ x: number, y: number, width: number, height: number }} rect */
        setScissor(rect){
            this.scissor(rect);
        }

        /**
         * The value a stencil test compares against and a replace writes.
         * Dynamic state rather than part of the pipeline, which is what
         * lets a shadow pass count up and down without a pipeline each.
         *
         * @param {number} reference
         */
        setStencilReference(reference){
            this.reference = reference;
            this.raw.setStencilReference(reference);
        }

        /**
         * The colour a pipeline's constant blend factor stands for. Dynamic
         * state like the stencil reference, and black at the start of
         * every pass until set.
         *
         * @param {{ r: number, g: number, b: number, a: number }} color
         */
        setBlendConstant(color){
            const blend = this.blendNow;
            if (blend[0] === color.r && blend[1] === color.g && blend[2] === color.b
                && blend[3] === color.a)
            {
                return;
            }
            blend[0] = color.r;
            blend[1] = color.g;
            blend[2] = color.b;
            blend[3] = color.a;
            this.raw.setBlendConstant(color);
        }

        /**
         * Starts counting the samples that pass the depth and stencil
         * tests, in the next slot of the frame's set. Queries do not nest
         * and cannot span passes; a frame that has used every slot counts
         * no more, and says so with null.
         *
         * @returns {number | null} the slot, for `frame.occlusionResults`
         */
        beginOcclusionQuery(){
            if (!this.occlusion)
            {
                throw new Error('This pass was not opened for occlusion queries');
            }
            if (this.occlusion.used >= OCCLUSION_CAPACITY)
            {
                return null;
            }
            const index = this.occlusion.used++;
            this.query = index;
            this.raw.beginOcclusionQuery(index);
            return index;
        }

        endOcclusionQuery(){
            this.query = -1;
            this.raw.endOcclusionQuery();
        }

        /** @param {any} next */
        setPipeline(next){
            if (next === this.pipeline)
            {
                return;
            }
            this.pipeline = next;
            this.raw.setPipeline(next);
        }

        /**
         * @param {number} index
         * @param {any} layout an explicit bind-group layout
         * @param {any[]} entries
         * @param {string} [label]
         */
        setBindings(index, layout, entries, label){
            const before = cache.created();
            const group = cache.get(layout, entries, label, index);
            profiler.countBindGroup(cache.created() > before);
            this.putGroup(index, group, dynamicOffsetsOf(entries, bindOffsets));
            return group;
        }

        /**
         * A group of uniform blocks alone, at the bindings from 0 on. The blocks bound there
         * last cost a look at each: a block's bits are not written again within its frame.
         *
         * @param {number} index @param {any} layout
         * @param {readonly import('./internal/kept-block.js').UniformBlock[]} blocks
         */
        bindBlocks(index, layout, blocks){
            const held = this.blocksBound[index] ??= new BlocksBound();
            if (held.holds(layout, blocks, this.groupsBound[index]))
            {
                return;
            }
            held.keep(layout, blocks, this.setBindings(index, layout, blockEntries(blocks)));
        }

        /**
         * A kept set of textures and up to two uniform blocks as one group, no texture compared.
         *
         * @param {number} index @param {any} layout
         * @param {import('./internal/binding-sets.js').BindingSet} set
         * @param {import('./internal/bindings.js').UniformSlot | null} [first]
         * @param {number} [firstAt]
         * @param {import('./internal/bindings.js').UniformSlot | null} [second]
         * @param {number} [secondAt]
         */
        bindSet(index, layout, set, first = null, firstAt = 0, second = null, secondAt = 0){
            if (!set.holds(layout, first, second))
            {
                findSet(index, layout, set, first, firstAt, second, secondAt);
            }
            let offsets;
            if (second !== null)
            {
                offsets = TWO_OFFSETS;
                offsets[0] = /** @type {any} */ (first).dynamicOffset;
                offsets[1] = second.dynamicOffset;
            }
            else if (first !== null)
            {
                offsets = ONE_OFFSET;
                offsets[0] = first.dynamicOffset;
            }
            this.putGroup(index, set.group, offsets);
        }

        /**
         * @param {number} index @param {any} group
         * @param {number[] | undefined} offsets  copied: setBindGroup keeps none of it
         */
        putGroup(index, group, offsets){
            const held = this.groupOffsets[index] ?? NO_OFFSETS;
            if (this.groupsBound[index] === group && sameOffsets(held, offsets))
            {
                return;
            }
            this.groupsBound[index] = group;
            this.blocksBound[index]?.forget();
            if (offsets)
            {
                // The backend's own list of the slot and count, written over: draws that
                // take turns between counts on one slot made a copy at every change.
                const kept = (keptOffsets[index] ??= [])[offsets.length]
                    ??= new Array(offsets.length).fill(0);
                for (let at = 0; at < offsets.length; at++)
                {
                    kept[at] = offsets[at];
                }
                this.groupOffsets[index] = kept;
                this.raw.setBindGroup(index, group, offsets);
            }
            else
            {
                this.groupOffsets[index] = NO_OFFSETS;
                this.raw.setBindGroup(index, group);
            }
        }

        /**
         * A uniform block at its own offset in the ring: one rewritten between
         * draws would show every draw in the pass the last write.
         *
         * @param {ArrayBufferView | import('./internal/bindings.js').UniformSlot
         *     | import('./internal/kept-block.js').UniformBlock} block
         * @param {{ buffer: any, offset: number, size: number, dynamicOffset: number }} [into]
         *     Where the slot is written, for a caller that binds it at
         *     once and keeps nothing; an object of its own otherwise.
         */
        uniforms(block, into){
            profiler.countUniformBlock();
            return uniforms.allocate(block, into);
        }

        /** @param {number} slot @param {any} buffer @param {number} [offset] */
        setVertexBuffer(slot, buffer, offset = 0){
            // A dynamic buffer answers its live backing, so a rename is
            // another object and binds again.
            const gpu = buffer.gpu === undefined ? buffer : buffer.gpu;
            if (this.vertexBound[slot] === gpu && this.vertexOffsets[slot] === offset)
            {
                return;
            }
            this.vertexBound[slot] = gpu;
            this.vertexOffsets[slot] = offset;
            this.raw.setVertexBuffer(slot, gpu, offset);
        }

        /** @param {any} buffer @param {string} format @param {number} [offset] */
        setIndexBuffer(buffer, format, offset = 0){
            // A draw counts in indices: a place inside one would be cut to the one before.
            if (offset % (format === 'uint32' ? 4 : 2) !== 0)
            {
                throw new RangeError(`indices of ${format} at byte ${offset}, inside an index`);
            }
            this.indices = buffer.gpu === undefined ? buffer : buffer.gpu;
            this.indicesFormat = format;
            this.indicesOffset = offset;
        }

        /** Binds the draw's index buffer where it is another. @param {number} offset */
        bindIndices(offset){
            if (this.indexBound !== this.indices || this.indexFormat !== this.indicesFormat
                || this.indexOffset !== offset)
            {
                this.indexBound = this.indices;
                this.indexFormat = this.indicesFormat;
                this.indexOffset = offset;
                this.raw.setIndexBuffer(this.indices, this.indicesFormat, offset);
            }
        }

        /**
         * The arguments given, up to the last one given: the API's own defaults stand
         * for any left out. Told by what is undefined, not by `arguments`, which is an
         * object made at every draw.
         *
         * @param {number} count @param {number} [instances] @param {number} [first]
         * @param {number} [firstInstance]
         */
        draw(count, instances, first, firstInstance){
            profiler.countDraw();
            if (firstInstance !== undefined)
            {
                this.raw.draw(count, instances, first, firstInstance);
            }
            else if (first !== undefined)
            {
                this.raw.draw(count, instances, first);
            }
            else if (instances !== undefined)
            {
                this.raw.draw(count, instances);
            }
            else
            {
                this.raw.draw(count);
            }
        }

        /**
         * The buffer is bound from its start and the draw says where its indices begin: draws
         * out of one buffer, a ring or a level's, each bound it anew for its place alone.
         *
         * @param {number} count @param {number} [instances] @param {number} [first]
         * @param {number} [baseVertex] @param {number} [firstInstance]
         */
        drawIndexed(count, instances = 1, first = 0, baseVertex = 0, firstInstance = 0){
            profiler.countDraw();
            this.counted();
            this.bindIndices(0);
            const from = first + this.indicesOffset / (this.indicesFormat === 'uint32' ? 4 : 2);
            if (firstInstance !== 0)
            {
                this.raw.drawIndexed(count, instances, from, baseVertex, firstInstance);
            }
            else
            {
                this.raw.drawIndexed(count, instances, from, baseVertex);
            }
        }

        /**
         * A draw whose counts the GPU reads from a buffer at an offset:
         * four words, five for an indexed one.
         *
         * @param {any} buffer @param {number} offset @param {boolean} indexed
         */
        drawIndirect(buffer, offset, indexed){
            profiler.countDraw();
            if (indexed)
            {
                this.counted();
                // Its first index is the GPU's to read: the buffer is bound at its place.
                this.bindIndices(this.indicesOffset);
                this.raw.drawIndexedIndirect(buffer, offset);
            }
            else
            {
                this.raw.drawIndirect(buffer, offset);
            }
        }

        end(){
            // Left open by a draw that threw inside it. The GPU refuses a pass that ends so, and
            // the frame's whole submit with it, other devices' uploads among it.
            this.query >= 0 && this.endOcclusionQuery();
            this.raw.end();
            // Bound to nothing, and good for no call; what it drew into may still be asked.
            this.raw = this.occlusion = this.pipeline = this.indexBound = this.indices = null;
            this.encoder = null;
            this.vertexBound.fill(null);
            this.groupsBound.fill(null);
            this.indexFormat = '';
            this.indexOffset = 0;
        }
    }
    /** The one pass, open or ended. */
    const thePass = new Pass();

    /** Each target's whole viewport, made again only when its size is another. */
    const wholeViewports = new WeakMap();
    /** @param {any} target */
    const wholeViewportOf = target=>{
        let viewport = wholeViewports.get(target);
        if (viewport === undefined || viewport.rect.width !== target.width
            || viewport.rect.height !== target.height)
        {
            viewport = fullTarget(target);
            wholeViewports.set(target, viewport);
        }
        return viewport;
    };

    /** A pass's label by its target's, made once: a string made at every pass was garbage. */
    const passLabels = new Map();
    /** @param {string} label @returns {string} */
    const passLabelOf = label=>{
        let passLabel = passLabels.get(label);
        if (passLabel === undefined)
        {
            passLabel = `pass:${label}`;
            passLabels.set(label, passLabel);
        }
        return passLabel;
    };

    /** @param {any} depth */
    const discards = depth=>depth?.depthStoreOp === 'discard'
        || depth?.stencilStoreOp === 'discard';
    /**
     * A depth attachment nobody wants after the pass is stored all the same once passes are
     * begun again: the next part draws over it.
     *
     * @param {any} depth
     */
    const storedDepth = depth=>{
        if (longPass === NOT_ASKED || shortPass === Infinity || !discards(depth))
        {
            return depth;
        }
        return { ...depth, ...depth.depthStoreOp ? { depthStoreOp: 'store' } : {},
            ...depth.stencilStoreOp ? { stencilStoreOp: 'store' } : {} };
    };

    /**
     * @param {any} encoder
     * @param {any} descriptor
     * @param {{ set: any, used: number, joined?: number[] } | null} [occlusion]  The frame's query
     *     set, for a pass opened with `occlusion: true`.
     * @param {ReturnType<ReturnType<typeof createGpuTimer>['frame']>} [timing]  The
     *     frame's pass timing, where the device stamps passes.
     * @returns {any}
     */
    function beginPass(encoder, descriptor, occlusion = null, timing = null){
        const target = colourAttachmentsOf(descriptor);
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
        {
            const targets = descriptor.targets;
            for (let at = 0; at < (targets ? targets.length : 1); at++)
            {
                const written = targets ? targets[at] : descriptor.target;
                if (written)
                {
                    remember(surfaceWrites, frameIndex, written.label ?? 'surface');
                }
            }
        }
        const passLabel = descriptor.label ?? passLabelOf(target.label);
        // Named by its surface and size, which is what tells a shadow map
        // from the scene and a downsample from the picture.
        const timestampWrites = timing?.pass(passLabel, target.width, target.height);
        PASS.label = passLabel;
        PASS.depthStencilAttachment = storedDepth(descriptor.depthStencilAttachment);
        PASS.occlusionQuerySet = occlusion ? occlusion.set : undefined;
        PASS.timestampWrites = timestampWrites ?? undefined;
        const raw = encoder.beginRenderPass(PASS);
        profiler.count('passes');

        const pass = thePass.opened(raw, target, occlusion, encoder);

        // A successful target change resets both halves of the viewport to the
        // new target, so a small viewport left over from a downscale pass cannot
        // stay latched on the passes that follow it.
        pass.viewportNow = wholeViewportOf(target);
        pass.applyViewport(pass.viewportNow.rect);
        return pass;
    }

    /**
     * Gives a texture's memory back to the GPU now. A texture nothing refers
     * to goes when the collector gets to it, and the GPU's memory is not what
     * the collector watches: a device reset a few times a second, each
     * leaving a screen-sized target and depth behind, is out of it long
     * before then.
     *
     * @param {any} texture
     */
    const destroyTexture = texture=>{
        uploads.flush();
        uploads.wrote(texture);
        onScreen?.overwriting(texture);
        goneResources.add(texture);
        texture.destroy();
        profiler.count('surfacesDestroyed');
    };

    /**
     * A buffer's backings to `take`, the buffer no longer counted; none where it was let go of
     * before.
     *
     * @param {any} buffer @param {(backing: { gpu: any, at: number }) => void} take
     */
    const letGoOf = (buffer, take)=>{
        if (!dynamicBuffers.delete(buffer))
        {
            return;
        }
        if (buffer.touched)
        {
            buffer.touched = false;
            const at = touchedBuffers.indexOf(buffer);
            touchedBuffers.copyWithin(at, at + 1, touchedCount);
            touchedBuffers[--touchedCount] = null;
        }
        profiler.count('buffersReleased');
        buffer.release(take);
    };
    /** Whose backings die now (`releaseDynamicBuffer`). @type {any} */
    let dyingOwner;
    /** @param {{ gpu: any, at: number }} backing */
    const backingDies = backing=>dies(backing, dyingOwner);
    /** @param {{ gpu: any }} backing */
    const backingGone = ({ gpu })=>{
        forgetCarries(gpu);
        goneResources.add(gpu);
        gpu.destroy();
    };

    // The open frame's own: there is one at a time, and an object with its twenty calls made
    // for each was a frame's largest garbage. What a call hands out to be read after `end`
    // keeps what it reads itself.
    /** @type {any} */
    let encoder = null;
    /** @type {any} */
    let timing = null;
    /** @type {any} */
    let currentPass = null;
    /** @type {any} */
    let presenting = null;
    /** The cut it replays, as `beginFrame` takes it, and whose. @type {number | null | undefined} */
    let replaying = null;
    /** @type {any} */
    let replayed = null;
    /** What is destroyed once it is submitted. @type {any[]} */
    const stagingBuffers = [];
    /**
     * The buffer texels go through from one format to another (`copyThroughBuffer`): copies run
     * in order, so one serves all of them. `most`: the largest asked for in the `frames` shown
     * since that was last judged.
     */
    const between = { buffer: /** @type {any} */ (null), size: 0, most: 0, frames: 0 };
    /** Where in it a copy's texels lie, filled again by each: a copy reads it as it is made. */
    const BETWEEN = { buffer: /** @type {any} */ (null), offset: 0, bytesPerRow: 0,
        rowsPerImage: 0 };
    /** A frame shown: the buffer let go of where it is over twice what was asked for of late. */
    const judgeBetween = ()=>{
        if (between.size === 0 || ++between.frames < BETWEEN_FRAMES)
        {
            return;
        }
        if (between.size > 2 * between.most)
        {
            between.buffer.destroy();
            between.buffer = null;
            between.size = 0;
        }
        between.frames = between.most = 0;
    };
    /** What it counts occlusion in, `used` slots of it so far; null while no pass of it does. */
    let occlusion = /** @type {typeof COUNTED | null} */ (null);
    const COUNTED = { set: /** @type {any} */ (null), used: 0,
        joined: /** @type {number[] | undefined} */ (undefined) };
    /** Who asked what they counted, told where it lies at the end.
     * @type {{ room: import('./internal/occlusion-rooms.js').Room | null,
     *     joined?: number[] } | null} */
    let occlusionAsked = null;
    /** Who is told what they counted once it is read, and with what (`occlusionCounts`).
     * @type {import('./internal/occlusion-rooms.js').Told | null} */
    let countsTo = null;
    /** @type {import('./internal/occlusion-rooms.js').Failed | null} */
    let countsFailed = null;
    /** @type {any} */
    let countsBy = null;

    const closeCurrentPass = ()=>{
        if (!currentPass)
        {
            return;
        }
        currentPass.end();
        currentPass = null;
    };

    const frame = {
        index: 0,
        ended: true,
        stagingBuffers,

        /** The frame's encoder with no pass open, for a pass of the caller's own. */
        betweenPasses(){
            closeCurrentPass();
            return encoder;
        },

        /** @param {any} source @param {any} destination @param {any} size */
        encodeCopy(source, destination, size){
            // A copy cannot be recorded inside a render pass, and the
            // encoder is shared, so an upload mid-frame closes the pass
            // it interrupted rather than corrupting the recording.
            closeCurrentPass();
            onScreen?.wrote(destination.texture);
            encoder.copyBufferToTexture(source, destination, size);
        },

        /**
         * A texture's texels into a buffer, outside any pass.
         *
         * @param {any} source @param {any} destination @param {any} size
         */
        copyTextureToBuffer(source, destination, size){
            closeCurrentPass();
            encoder.copyTextureToBuffer(source, destination, size);
        },

        /**
         * A region of one texture into another, outside any pass.
         * The two must share a format; the copy is what a program
         * that reads its own render target back into a texture asks
         * for, and a draw between the two would see the old texels.
         *
         * @param {any} source @param {any} destination @param {any} size
         */
        copyTexture(source, destination, size){
            closeCurrentPass();
            wrote(destination.texture);
            encoder.copyTextureToTexture(source, destination, size);
        },

        /**
         * A region of one texture into another of a different format
         * with texels of the same size, byte for byte: WebGPU copies
         * texture to texture only within one format, but a buffer
         * between the two carries bytes of any.
         *
         * @param {any} source @param {any} destination @param {any} size
         * @param {number} texelBytes
         */
        copyThroughBuffer(source, destination, size, texelBytes){
            closeCurrentPass();
            const bytesPerRow = Math.ceil(size.width * texelBytes / 256) * 256;
            const bytes = bytesPerRow * size.height * (size.depthOrArrayLayers ?? 1);
            if (bytes > between.size)
            {
                if (between.buffer)
                {
                    stagingBuffers.push(between.buffer);
                }
                between.buffer = device.createBuffer({ label: 'reinterpreted', size: bytes,
                    usage: BufferUsage.COPY_SRC | BufferUsage.COPY_DST });
                between.size = bytes;
            }
            between.most = Math.max(between.most, bytes);
            BETWEEN.buffer = between.buffer;
            BETWEEN.bytesPerRow = bytesPerRow;
            BETWEEN.rowsPerImage = size.height;
            encoder.copyTextureToBuffer(source, BETWEEN, size);
            wrote(destination.texture);
            encoder.copyBufferToTexture(BETWEEN, destination, size);
            BETWEEN.buffer = null;
        },

        /**
         * A compute shader run over a grid of thread groups, in a
         * compute pass of its own between the frame's render passes,
         * its one group bound as the shader declared it, or its
         * groups (`groups`, numbered by their places).
         *
         * The grid is three numbers, or the buffer and offset the GPU
         * reads three words of it from.
         *
         * @param {{ pipeline: any, layout?: any, entries?: any[], label?: string,
         *     groups?: { layout: any, entries: any[] }[],
         *     grid: number[] | { buffer: any, offset: number } }} work
         */
        dispatch(work){
            closeCurrentPass();
            uploads.ran();
            COMPUTE.label = work.label ?? 'dispatch';
            const pass = /** @type {any} */ (encoder)
                .beginComputePass(COMPUTE);
            pass.setPipeline(work.pipeline);
            for (let slot = 0; slot < (work.groups?.length ?? 0); slot++)
            {
                const { layout, entries } = /** @type {NonNullable<typeof work.groups>} */ (
                    work.groups)[slot];
                pass.setBindGroup(slot, cache.get(layout, entries, work.label));
            }
            if (!work.groups)
            {
                pass.setBindGroup(0, cache.get(work.layout, work.entries ?? [], work.label));
            }
            if (Array.isArray(work.grid))
            {
                pass.dispatchWorkgroups(work.grid[0], work.grid[1], work.grid[2]);
            }
            else
            {
                pass.dispatchWorkgroupsIndirect(work.grid.buffer, work.grid.offset);
            }
            pass.end();
        },

        /**
         * One buffer range into another, outside any pass.
         *
         * @param {any} source @param {number} sourceOffset
         * @param {any} destination @param {number} destinationOffset
         * @param {number} size
         */
        copyBuffer(source, sourceOffset, destination, destinationOffset, size){
            closeCurrentPass();
            encoder.copyBufferToBuffer(source, sourceOffset, destination,
                destinationOffset, size);
        },

        /**
         * Ranges of buffers, brought back to the processor once this
         * frame has been submitted.
         *
         * What a draw read is what the GPU holds, and that is not
         * necessarily what the program wrote: the bytes travel through
         * a shadow, a rename and a flush, and a gap in any of them is
         * invisible from the recorded command. This is the one way to
         * put the two side by side. Diagnostic only -- it closes the
         * pass in progress, and every range of a frame shares one
         * staging buffer and one map, because a map per range costs a
         * round trip each.
         *
         * @param {{ buffer: any, offset: number, size: number }[]} ranges
         * @returns {() => Promise<Uint8Array[]>} to call after `end`
         */
        copyOut(ranges){
            closeCurrentPass();
            // Copies are in whole words at word offsets; each read takes
            // in the bytes around its range and hands back the range.
            let total = 0;
            const placed = ranges.map(range=>{
                const from = range.offset & ~3;
                const length = (range.offset + range.size - from + 3) & ~3;
                const at = total;
                total += length;
                return { ...range, from, length, at };
            });
            const staging = device.createBuffer({
                label: 'copy-out',
                size: Math.max(total, 4),
                usage: BufferUsage.MAP_READ | BufferUsage.COPY_DST,
            });
            for (const range of placed)
            {
                encoder.copyBufferToBuffer(
                    range.buffer, range.from, staging, range.at, range.length);
            }
            return ()=>mappedRead(answers, staging, mapped=>placed.map(range=>mapped.slice(
                range.at + range.offset - range.from,
                range.at + range.offset - range.from + range.size)));
        },

        /** @param {any} descriptor @returns {any} */
        beginPass(descriptor){
            if (frame.ended)
            {
                throw new Error('This frame has already ended');
            }
            closeCurrentPass();
            profiler.phaseBegin('passes');
            if (descriptor.occlusion && !occlusion)
            {
                occlusion = COUNTED;
                occlusion.set = occlusionRooms.set();
                occlusion.used = 0;
                occlusion.joined = undefined;
            }
            currentPass = beginPass(encoder, descriptor,
                descriptor.occlusion ? occlusion : null, timing);
            profiler.phaseEnd('passes');
            return currentPass;
        },

        /**
         * What every occlusion query of the frame counted, by slot, in a list
         * the next frame that takes its room writes over: for
         * a reader after `end`: the set is resolved and copied out as
         * the frame's last commands.
         *
         * @returns {() => Promise<number[]>}
         */
        occlusionResults(){
            // Asked of a frame while later ones are recorded: the request keeps the room.
            const asked = occlusionAsked ??= { room: null };
            return ()=>new Promise((resolve, reject)=>(asked.room
                ? occlusionRooms.read(asked.room, asked.joined, resolve, reject) : resolve([])));
        },

        /**
         * `occlusionResults` for who reads them at every frame: `told` the counts and `by`, or
         * `failed`, functions its caller keeps, once this frame's have come back.
         *
         * @param {import('./internal/occlusion-rooms.js').Told} told
         * @param {import('./internal/occlusion-rooms.js').Failed} failed @param {any} by
         */
        occlusionCounts(told, failed, by){
            countsTo = told;
            countsFailed = failed;
            countsBy = by;
        },

        /**
         * The target's pixels at this point of the frame, for a reader after `end`: the pass is
         * closed for the copy. `consume` is given them where the card left them, to read and
         * write over till it returns, and `data` is empty: a copy a frame was 60 MB a second.
         *
         * @param {import('./contract.js').Surface & { bytesPerTexel?: number }} surface
         * @param {(pixels: Uint8Array) => void} [consume]
         * @returns {() => Promise<{ width: number, height: number, data: Uint8Array }>}
         */
        snapshot(surface, consume){
            closeCurrentPass();
            // A compressed surface is read as its blocks: rows of
            // whole blocks over its physical size.
            const info = surface.format ? blockInfo(surface.format) : null;
            const compressed = info?.compressed === true;
            const columns = compressed
                ? Math.ceil(surface.width / /** @type {any} */ (info).blockWidth)
                : surface.width;
            const rows = compressed
                ? Math.ceil(surface.height / /** @type {any} */ (info).blockHeight)
                : surface.height;
            const texel = surface.bytesPerTexel ?? (info ? info.bytesPerBlock : 4);
            const bytesPerRow = Math.ceil(columns * texel / 256) * 256;
            const size = bytesPerRow * rows;
            let staging;
            if (spareStaging && spareStaging.size === size)
            {
                staging = spareStaging.buffer;
                spareStaging = null;
            }
            else
            {
                staging = device.createBuffer({
                    label: 'snapshot',
                    size,
                    usage: BufferUsage.MAP_READ | BufferUsage.COPY_DST,
                });
            }
            encoder.copyTextureToBuffer(
                { texture: surface.texture, mipLevel: surface.mipLevel ?? 0,
                    origin: { x: 0, y: 0, z: surface.layer ?? 0 } },
                { buffer: staging, bytesPerRow, rowsPerImage: rows },
                { width: compressed ? columns * /** @type {any} */ (info).blockWidth
                    : surface.width,
                height: compressed ? rows * /** @type {any} */ (info).blockHeight
                    : surface.height,
                depthOrArrayLayers: 1 });
            return async()=>{
                await answers.of(staging.mapAsync(MapMode.READ), 'what is read back');
                const mapped = new Uint8Array(staging.getMappedRange());
                const rowBytes = columns * texel;
                // The rows closed up where they lie, what is written there being this side's
                // alone: a view for each row was the most a read-back made.
                if (rowBytes < bytesPerRow)
                {
                    for (let row = 1; row < rows; row++)
                    {
                        mapped.copyWithin(row * rowBytes, row * bytesPerRow,
                            row * bytesPerRow + rowBytes);
                    }
                }
                let data = NO_PIXELS;
                try
                {
                    if (consume)
                    {
                        // cold: a whole picture read back, for which the program waits.
                        consume(mapped.subarray(0, rowBytes * rows));
                    }
                    else
                    {
                        data = mapped.slice(0, rowBytes * rows);
                    }
                }
                finally
                {
                    staging.unmap();
                    // A snapshot that was in flight when `dispose()` ran has
                    // nowhere left to park a buffer: `spareStaging` will never
                    // be drained again once this instance is closed.
                    if (disposed || spareStaging)
                    {
                        staging.destroy();
                    }
                    else
                    {
                        spareStaging = { buffer: staging, size };
                    }
                }
                return { width: surface.width, height: surface.height, data };
            };
        },

        /**
         * Read depths and optional stencil after frame submission.
         * @param {import('./contract.js').Surface} surface
         * @param {any} built  what `depthPipelines` built for its format
         * @param {(depths: Float32Array, stencils: Uint8Array | null) => void} [consume]
         *     Packs the result synchronously, before the mapping ends.
         * @returns {() => Promise<void | { width: number, height: number,
         *     depths: Float32Array, stencils: Uint8Array | null, release: () => void }>}
         */
        readDepth(surface, built, consume){
            closeCurrentPass();
            const count = surface.width * surface.height;
            const size = Math.max(16, count * 4 * (built.stencil ? 2 : 1));
            const words = device.createBuffer({ label: 'depth-read', size,
                usage: BufferUsage.STORAGE | BufferUsage.COPY_SRC });
            stagingBuffers.push(words);
            /** @param {string} aspect */
            const view = aspect=>surface.texture.createView({ label: `depth-read:${aspect}`,
                dimension: '2d', aspect, baseMipLevel: surface.mipLevel ?? 0,
                mipLevelCount: 1, baseArrayLayer: surface.layer ?? 0, arrayLayerCount: 1 });
            // A group of its own, not the cache's: its views are new
            // every read, and a cached group would be kept for nothing.
            const group = device.createBindGroup({ label: 'depth-read',
                layout: built.read.layout, entries: [
                    { binding: 0, resource: view('depth-only') },
                    ...(built.stencil ? [{ binding: 1, resource: view('stencil-only') }]
                        : []),
                    { binding: 2, resource: { buffer: words, offset: 0, size } },
                ] });
            const pass = /** @type {any} */ (encoder).beginComputePass({
                label: 'depth-read' });
            pass.setPipeline(built.read.gpu);
            pass.setBindGroup(0, group);
            const grid = depthReadGrid(count);
            pass.dispatchWorkgroups(grid[0], grid[1], grid[2]);
            pass.end();
            const staging = device.createBuffer({ label: 'depth-readback', size,
                usage: BufferUsage.MAP_READ | BufferUsage.COPY_DST });
            encoder.copyBufferToBuffer(words, 0, staging, 0, size);
            return ()=>mappedRead(answers, staging, bytes=>{
                if (consume)
                {
                    const values = depthReadValues(bytes, count, built.stencil);
                    consume(values.depths, values.stencils);
                    return;
                }
                if (disposed)
                {
                    throw new Error('depth read after backend disposal');
                }
                // A retained result has its own lifetime. Another
                // read must never overwrite a view still in use.
                const scratch = options.scratches?.('webgpu/depth-read');
                try
                {
                    const values = depthReadValues(bytes, count, built.stencil, true,
                        scratch);
                    if (scratch)
                    {
                        (depthReads ??= new Set()).add(scratch);
                    }
                    return { width: surface.width, height: surface.height, ...values,
                        release(){
                            if (scratch && depthReads?.delete(scratch))
                            {
                                scratch.release();
                            }
                        } };
                }
                catch (e){
                    scratch?.release();
                    throw e;
                }
            });
        },

        /**
         * A depth surface given depths, and a stencil where it has one,
         * at this point of the frame: drawn into it by a pass of its
         * own, the stencil cleared and then written a bit at a time.
         *
         * @param {import('./contract.js').Surface} surface
         * @param {Uint32Array} words  as `depthWriteBuffer` makes them
         * @param {any} built  what `depthPipelines` built for its format
         */
        writeDepth(surface, words, built){
            closeCurrentPass();
            const buffer = device.createBuffer({ label: 'depth-write',
                size: Math.max(16, words.byteLength),
                usage: BufferUsage.STORAGE | BufferUsage.COPY_DST });
            queue.writeBuffer(buffer, 0, words);
            stagingBuffers.push(buffer);
            const group = device.createBindGroup({ label: 'depth-write',
                layout: built.write.layout, entries: [
                    { binding: 0, resource: { buffer, offset: 0,
                        size: Math.max(16, words.byteLength) } },
                ] });
            const pass = encoder.beginRenderPass({
                label: 'depth-write',
                colorAttachments: [],
                depthStencilAttachment: {
                    view: surface.texture.createView({ label: 'depth-write',
                        dimension: '2d', baseMipLevel: surface.mipLevel ?? 0,
                        mipLevelCount: 1, baseArrayLayer: surface.layer ?? 0,
                        arrayLayerCount: 1 }),
                    depthLoadOp: 'load',
                    depthStoreOp: 'store',
                    ...(built.stencil ? { stencilLoadOp: 'clear', stencilStoreOp: 'store',
                        stencilClearValue: 0 } : {}),
                },
            });
            pass.setPipeline(built.write.depth);
            pass.setBindGroup(0, group);
            pass.draw(3, 1, 0, 0);
            if (built.write.bits.length > 0)
            {
                pass.setStencilReference(0xff);
                for (const pipeline of built.write.bits)
                {
                    pass.setPipeline(pipeline);
                    pass.draw(3, 1, 0, 0);
                }
            }
            pass.end();
        },

        /**
         * Commands another device over this GPU encoded, which run ahead of the frame's own and
         * go in its submit.
         *
         * @param {any} commands  A finished command buffer.
         */
        ahead(commands){
            settleCarried();
            carriedFirst = commands;
        },

        /** @param {import('./contract.js').Surface} surface */
        present(surface){
            if (frame.ended)
            {
                throw new Error('This frame has already ended');
            }
            presenting = surface;
        },

        /**
         * The one path to the queue. Everything dirty is uploaded, the
         * encoder is finished, and the result is submitted exactly once.
         */
        end(){
            if (frame.ended)
            {
                throw new Error('This frame has already ended');
            }
            frame.ended = true;
            closeCurrentPass();

            const room = occlusion && occlusion.used > 0 && (occlusionAsked || countsTo)
                ? occlusionRooms.resolve(encoder, occlusion.used) : null;
            const joined = occlusion?.joined;
            if (occlusionAsked)
            {
                occlusionAsked.room = room;
                occlusionAsked.joined = joined;
            }

            timing?.resolve(encoder);
            profiler.phaseBegin('uploads');
            // What came while the frame was encoded: little, its recording being whole before.
            const carried = sendUploads();
            uniforms.flush();
            profiler.phaseEnd('uploads');

            profiler.phaseBegin('submit');
            if (!disposed)
            {
                uploads.seal();
                uploads.ask();
                const commands = encoder.finish(FRAME_LABELS[frame.index % RING]);
                const list = carried && carriedFirst ? twiceCarriedList
                    : carried || carriedFirst ? carriedList : oneList;
                let last = 0;
                if (carriedFirst)
                {
                    list[last++] = carriedFirst;
                    carriedFirst = null;
                }
                if (carried)
                {
                    list[last++] = carried;
                }
                list[last] = commands;
                onScreen?.submitting(presenting !== null);
                queue.submit(list);
                list.fill(null);
                uploads.submitted();
            }
            if (countsTo)
            {
                const told = countsTo;
                const failed = /** @type {import('./internal/occlusion-rooms.js').Failed} */ (
                    countsFailed);
                const by = countsBy;
                countsTo = countsFailed = countsBy = null;
                room ? occlusionRooms.read(room, joined, told, failed, by) : told(NO_COUNTS, by);
            }
            timing?.settle();
            profiler.count('submits');
            profiler.phaseEnd('submit');

            // Safe once the copies that read them are submitted, not
            // before: a draw of a later frame never touches these, so
            // there is no reader left to wait on.
            while (stagingBuffers.length > 0)
            {
                stagingBuffers.pop().destroy();
            }

            // Counted by the cut and not by the submit: a frame that
            // replays no recording, or one sent ahead of its present,
            // would otherwise count as a frame its recording has not
            // reached, and hand back a backing a later frame's draws
            // still read. Cuts are replayed in the order they are made.
            const cutAt = typeof replaying === 'number' ? replayed.timeOf(replaying) : 0;
            if (typeof replaying === 'number')
            {
                replayed.submitted(replaying, presenting !== null);
            }
            else if (replaying === undefined)
            {
                replayed.submittedAll();
                if (presenting !== null)
                {
                    // A caller that records into its frames has none open past one.
                    replayed.submitted(replayed.mark(), true);
                }
            }
            sweep();
            let retiring = 0;
            for (let at = 0; at < touchedCount; at++)
            {
                const buffer = touchedBuffers[at];
                buffer.endFrame();
                if (buffer.retiring)
                {
                    touchedBuffers[retiring++] = buffer;
                }
                else
                {
                    buffer.touched = false;
                }
            }
            touchedBuffers.fill(null, retiring, touchedCount);
            touchedCount = retiring;
            uniforms.endFrame();
            if (copied.frame > 0)
            {
                copied.most = Math.max(copied.most, copied.frame);
                copied.total += copied.frame;
                copied.frames++;
                copied.frame = 0;
            }

            // Nothing of the ended frame is held until the next, which showing this one
            // may begin.
            const shown = presenting;
            const { index } = frame;
            openFrame = null;
            encoder = timing = presenting = replayed = occlusion = occlusionAsked = null;
            if (shown)
            {
                uniforms.shown();
                judgeBetween();
                profiler.phaseBegin('present');
                shownFrame.surface = shown;
                shownFrame.frameIndex = index;
                shownFrame.at = cutAt;
                lastPresented = shownFrame;
                if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
                {
                    remember(presentLog, index, shown.label ?? 'surface');
                }
                profiler.count('presents');
                presentTo(lastPresented);
                profiler.phaseEnd('present');
            }
            profiler.endFrame();
        },
    };

    const backend = {
        frames: everyone,
        recordUniforms: uniforms.recording,
        uniformAddress: uniforms.address,
        LockFlags,
        BufferUsage,
        TextureUsage,
        createCache,
        /** An owner's cache, gone with it. @param {ObjectCache<any, any>} gone */
        dropCache: gone=>caches.delete(gone),
        createTexture,
        destroyTexture,
        createSurface,
        surfaceOver,

        /**
         * Whether the device was made with an optional feature: what a
         * renderer may then ask of it, where it has another way otherwise.
         *
         * @param {string} name
         */
        hasFeature(name){
            return device.features?.has?.(name) === true;
        },

        /**
         * A limit the device was made with (`maxTextureArrayLayers`, ...), or
         * null where the device does not say: what a renderer checks a
         * description against before the device refuses it, and with it the
         * frame it was made in.
         *
         * @param {string} name
         * @returns {number | null}
         */
        limit(name){
            const value = device.limits?.[name];
            return typeof value === 'number' ? value : null;
        },

        /**
         * What has been recorded so far is cut off and queued for replay as one frame, at a
         * present, a flush or a read-back. Renames after this retire backings that belong to
         * the next cut, so the owner's every dynamic buffer counts it.
         *
         * @param {any} owner  the scope that recorded it
         * @param {number} [cut]  what `openRecording` numbered it
         * @param {number} [time]  when, which the frame shown of it says (`presentTo`)
         * @returns {number} the cut, which the frame that replays it names to `beginFrame`
         */
        markPresent({ frames }, cut, time){
            return frames.mark(cut, time);
        },

        /** A recording begun beside others (`Cuts.open`). @param {any} owner */
        openRecording({ frames }){
            return frames.open();
        },

        /**
         * @param {any} descriptor
         * @returns {any}
         */
        createSwapChain(descriptor){
            const count = descriptor.count === undefined ? 2 : descriptor.count;
            /** @type {import('./contract.js').Surface[]} */
            const surfaces = [];
            for (let index = 0; index < count; index++)
            {
                surfaces.push(createSurface({
                    ...descriptor,
                    label: `${descriptor.label === undefined ? 'swapchain' : descriptor.label}`
                        + `[${index}]`,
                }));
            }
            let next = 0;
            return {
                surfaces,
                acquire(){
                    const surface = surfaces[next];
                    next = (next + 1) % surfaces.length;
                    return surface;
                },
            };
        },

        /**
         * @param {any} descriptor @param {any} owner  the scope that makes it
         * @returns {any}
         */
        createDynamicBuffer(descriptor, owner){
            const buffer = createDynamicBuffer(descriptor, bufferMaker,
                descriptor.gpuOnly || descriptor.store ? undefined
                    : options.scratches?.('webgpu/dynamic-buffer'), owner.frames);
            dynamicBuffers.set(buffer, owner);
            return buffer;
        },

        /**
         * A dynamic buffer its owner is done with -- a buffer object deleted or
         * given another size, a ring outgrown: its GPU memory goes back once
         * the frames that read it are submitted, where it was held for the
         * rest of the run. Those are its owner's frames, whichever scope around
         * that one lets go of it: a process's end does of its devices'.
         *
         * @param {any} buffer
         */
        releaseDynamicBuffer(buffer){
            const owner = dynamicBuffers.get(buffer);
            dyingOwner = owner;
            letGoOf(buffer, backingDies);
            dyingOwner = undefined;
            if (owner !== undefined)
            {
                owner.frames.aside += buffer.size;
            }
        },

        /** The same, now: for an owner that knows no frame to come reads it. @param {any} buffer */
        destroyDynamicBuffer(buffer){
            letGoOf(buffer, backingGone);
        },
        /**
         * A surface its owner is done with - a texture the program deleted: its
         * GPU memory goes back once the frames recorded so far, which may still
         * read it, are submitted, as a released dynamic buffer's does.
         *
         * @param {any} surface @param {any} owner  the scope that let go of it
         */
        releaseSurface(surface, owner){
            dies({ gpu: surface.texture, at: owner.frames.presents }, owner);
            owner.frames.aside += surface.width ? textureBytes({ format: surface.format,
                size: [surface.width, surface.height, surface.layers],
                mipLevelCount: surface.mipLevelCount }) : 0;
            profiler.count('surfacesReleased');
        },

        /**
         * An owner's end (`scope.js`): it records nothing more, so what it let
         * go of waits only for the cuts marked so far, and goes now where all
         * of them are submitted. No frame of its own comes to find it.
         *
         * @param {any} owner
         */
        ownerEnded(owner){
            owner.frames.abandon();
            uploads.flush();
            for (let i = 0; i < dyingCount; i++)
            {
                const entry = dying[i];
                if (owner === entry.owner
                    || Object.prototype.isPrototypeOf.call(owner, entry.owner))
                {
                    // An owner within ends with it.
                    entry.owner.frames.abandon();
                    entry.at = Math.min(entry.at, entry.owner.frames.presents - 1);
                    if (lastPresented?.surface.texture === entry.gpu)
                    {
                        lastPresented = shownFrame.surface = null;
                    }
                }
            }
            sweep();
        },

        /** @param {any} descriptor */
        createBindGroupLayout(descriptor){
            return device.createBindGroupLayout(descriptor);
        },

        /** @param {any} descriptor */
        createPipelineLayout(descriptor){
            return device.createPipelineLayout(descriptor);
        },

        /**
         * The layout is required, 'auto' refused by name: it drops a binding the shader did not
         * use, and every draw whose group has it silently disappears. There is no synchronous
         * call: it compiles on the GPU process's own thread while all else asked of it waits,
         * and one refused comes back invalid and fails every command buffer it is set on. This
         * one is resolved once valid, and rejected with the validation message.
         *
         * @param {any} descriptor
         */
        createRenderPipelineAsync(descriptor){
            if (!descriptor.layout || typeof descriptor.layout !== 'object')
            {
                return Promise.reject(
                    new Error('A render pipeline needs an explicit pipeline layout'));
            }
            return renderPipeline(descriptor);
        },

        /**
         * A compute pipeline, resolved once valid and rejected with the
         * validation message otherwise, on an explicit layout as a render
         * pipeline is.
         *
         * @param {any} descriptor
         */
        createComputePipelineAsync(descriptor){
            if (!descriptor.layout || typeof descriptor.layout !== 'object')
            {
                return Promise.reject(
                    new Error('A compute pipeline needs an explicit pipeline layout'));
            }
            return computePipeline(descriptor);
        },

        /** @param {Parameters<typeof shaders.build>[0]} request */
        createShaderModule(request){
            return shaders.build(request);
        },

        /**
         * What a depth texture of this format is read and written through
         * (`internal/depth.js`), built once a format: the compute pipeline of
         * the read, and the depth pipeline of the write with, for a format
         * with a stencil, one for each of its eight bits.
         *
         * @param {string} format a WebGPU depth format
         * @returns {Promise<{ stencil: boolean, read: { gpu: any, layout: any },
         *     write: { depth: any, bits: any[], layout: any } }>}
         */
        depthPipelines(format){
            let made = depthPipelines.get(format);
            if (!made)
            {
                made = buildDepthPipelines(format);
                depthPipelines.set(format, made);
            }
            return made;
        },

        /**
         * The pipeline a draw's state describes, built once per distinct state.
         *
         * Asynchronous because compiling the shader is, and a caller has to
         * await it before the draw -- which is the one place the cost of this
         * design shows. Two draws with the same state in one frame share the
         * promise rather than compiling twice.
         *
         * @param {import('./internal/pipeline.js').PipelineState} state
         * @param {string} [key]  the state's `pipelineKey`, for a caller that keeps it
         * @returns {Promise<any>}
         */
        pipelineFor(state, key){
            return pipelines.get(state, key);
        },

        uploadTexture,

        /**
         * A device may report a refusal late. Once a label has been used
         * twice, name the latest frame it could mean and keep the label.
         * @param {string} message
         */
        describeRefusal(message){
            return message.replace(/frame#(\d+)\b/g, (label, slot)=>{
                const last = frameIndex - 1;
                const index = last - (last - Number(slot)) % RING;
                return index >= RING ? label + ' (last frame ' + index + ')' : label;
            });
        },

        /**
         * @param {{ cut?: number | null }} [options]  The cut (`markPresent`)
         *     whose recording this frame replays: once it is submitted, the
         *     backings retired while it was recorded are free. Null for a
         *     frame that replays no recording (a read of what is shown).
         *     Absent for a caller that records into the frame directly, so
         *     that every cut its owner marked before it is on the queue when it ends.
         * @param {any} [owner]  the scope whose frame it is
         * @returns {any} the frame, which owns the only encoder there will be
         */
        beginFrame({ cut } = {}, { frames } = whole){
            if (openFrame && !openFrame.ended)
            {
                throw new Error('A frame is already open');
            }
            if (disposed)
            {
                // Its frames that waited for their pipelines name what went with it.
                throw new Error('the process has ended');
            }
            profiler.beginFrame();
            // Before any draw is encoded: Safari 26 holds indices written between a draw's
            // encoding and its submit to what an earlier frame's draw of the same range was
            // proven against, and loses every draw of the buffer where they reach further.
            profiler.phaseBegin('uploads');
            settleCarried();
            uploads.flush();
            carriedFirst = sendUploads();
            profiler.phaseEnd('uploads');
            encoder = device.createCommandEncoder(FRAME_LABELS[frameIndex % RING]);
            timing = gpuTimer.frame();
            currentPass = null;
            presenting = null;
            replaying = cut;
            replayed = frames;
            occlusion = null;
            occlusionAsked = null;
            frame.index = frameIndex++;
            frame.ended = false;
            openFrame = frame;
            return frame;
        },

        /**
         * Exactly the object the last frame handed to `presentTo`, the one every frame
         * fills: a reader keeps what it reads of it. A diagnostic
         * read-back that copies a render target directly bypasses the
         * composition the user actually sees and can report a black frame while
         * the canvas shows a correct one, so there is one frame to read and this
         * is it.
         *
         * @returns {import('./contract.js').PresentedFrame | null}
         */
        /**
         * Settled when the GPU has done everything submitted so far, or null
         * where the queue cannot say.
         *
         * @returns {Promise<void> | null}
         */
        workDone(){
            return typeof queue.onSubmittedWorkDone === 'function'
                ? queue.onSubmittedWorkDone() : null;
        },

        /** Null, or what settles once the uploads under way are few enough to go on (`uploads.js`). */
        uploadRoom: uploads.room,
        /** Asks made of the device at every frame, said when owed for long. */
        counted: answers.counted,
        uploadFigures: uploads.figures,

        lastPresented(){
            return lastPresented;
        },

        /**
         * A view of this backend for an owner that ends before it does
         * (`scope.js`): what the owner made through it goes back at its end.
         * Of the object it is called on, which may be a view itself (the
         * graphics worker's of each process, which says whose frames end).
         *
         * @this {any}
         */
        scope(){
            return scopeOf(this);
        },

        /** @returns {any} */
        /**
         * What the dynamic buffers hold, summed: the live backings, the copies
         * kept on the processor, the spare backings a rename left, and the
         * spares given back.
         */
        dynamicHeld,

        /** What the shader modules cost: built, reused, and the compiler's time. */
        shaderStats: ()=>shaders.stats(),

        /** Whether the device keeps a long pass whole, and how many were begun again. */
        longPasses: ()=>`${longPass}, ${begunAgain} passes begun again`,

        /** The caches of GPU objects by state (`object-cache.js`), summed by kind. */
        cached(){
            /** @type {Record<string, ReturnType<ObjectCache<any, any>['stats']>>} */
            const kinds = {};
            for (const kept of caches)
            {
                const one = kept.stats();
                const sum = kinds[kept.kind];
                kinds[kept.kind] = sum ? { held: sum.held + one.held, made: sum.made + one.made,
                    found: sum.found + one.found, letGo: sum.letGo + one.letGo,
                    turns: sum.turns + one.turns } : one;
            }
            return kinds;
        },

        /**
         * The set of `count` textures and samplers a draw binds together, for its command to
         * carry and `Pass.bindSet` to bind: the same one for the same list.
         *
         * @param {{ binding: number, resource: any }[]} entries  the caller's to write over
         * @param {number} [count]
         */
        bindingSet: (entries, count)=>sets.of(entries, count),

        /** The bind groups made, found again, held and let go of (`createBindingCache`). */
        bindGroups: ()=>cache.stats(),

        diagnostics({ frames } = whole){
            const snapshot = profiler.snapshot();
            return {
                ...snapshot,
                shaders: shaders.stats(),
                shaderMessages: shaders.messages(),
                pipelines: pipelines.stats(),
                cached: this.cached(),
                bindGroups: cache.stats(),
                gpuPasses: gpuTimer.stats(),
                longPass: this.longPasses(),
                uniforms: uniforms.stats(),
                buffers: [...dynamicBuffers.keys()].map(buffer=>buffer.diagnostics()),
                dynamic: dynamicHeld(),
                frameOpen: !!(openFrame && !openFrame.ended),
                // Cuts marked and not yet submitted: a number that only grows
                // is a cut no frame will replay, and every backing retired
                // since is held for it.
                unsubmittedCuts: frames.cuts.length,
                pendingTextureCopies: uploads.waitingCopies(),
                // Read against the page's own record of when it copied each
                // frame: a write to a surface timed before that copy is the
                // ordering violation, and it can be named frame by frame.
                // Copies: the records are filled again as the rings come round.
                surfaceWrites: surfaceWrites.map(one=>({ ...one })),
                presents: presentLog.map(one=>({ ...one })),
            };
        },

        dispose(){
            // Pictures presented outlive what drew them.
            onScreen?.overwriting();
            disposed = true;
            carriedFirst = null;
            gpuTimer.dispose();
            answers.dispose();
            depthReads?.forEach(room=>room.release());
            depthReads?.clear();
            uniforms.release();
            // What its owners did not give back; no frame comes to give back the rest.
            whole.giveBack();
            dying.forEach(one=>one?.gpu.destroy());
            dying.length = dyingCount = 0;
            touchedBuffers.fill(null, 0, touchedCount);
            touchedCount = 0;
            // Staged between frames but never encoded: their buffers are not on
            // any frame's list, so dropping the queue without destroying them
            // first would leak one per queued copy.
            uploads.dispose();
            occlusionRooms.close();
            spareStaging?.buffer.destroy();
            spareStaging = null;
            between.buffer?.destroy();
            between.buffer = null;
            between.size = 0;
            caches.forEach(kept=>kept.clear());
            caches.clear();
            // A frame opened and never ended -- a fault mid-frame, the machine
            // rebuilt -- already has its copies' staging buffers on its list;
            // `end()` is what normally destroys them, so an ended-less frame
            // has to have this do it instead.
            stagingBuffers.splice(0).forEach(staging=>staging.destroy());
            openFrame = null;
            lastPresented = shownFrame.surface = null;
        },
    };
    const whole = scopeOf(backend);
    return whole;
}
