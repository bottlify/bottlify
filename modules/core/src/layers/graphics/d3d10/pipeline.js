/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a device context holds bound -- shaders, their slots, the input
 * assembler's buffers, the output merger's targets and states, the
 * rasterizer's viewports -- and the setters and getters a program reaches
 * it through.
 *
 * Direct3D 10's device and Direct3D 11's immediate context are one holder of
 * it; a deferred context is another, and the command list it records starts
 * from a cleared one. The methods are named as both APIs name them, and take
 * what the device's own methods take: objects, numbers, arrays.
 *
 * Binding an object takes no reference on it (`device.js`): what a slot
 * holds may be gone, and every read goes through `stillAlive`.
 */

import { dropBinding as drop } from './binding.js';
import { isPast, pastSlots } from './slot-calls.js';
import {
    D3D10_DEFAULTS, D3D10_LIMITS, D3D10_PRIMITIVE_TOPOLOGY,
    D3D11_DSV_FLAG, D3D11_KEEP_RENDER_TARGETS_AND_DEPTH_STENCIL, D3D11_KEEP_UNORDERED_ACCESS_VIEWS,
    D3D11_LIMITS, DXGI_FORMAT,
} from './constants.js';

/** A depth format's views that read its stencil; every other view of one reads depth. */
const STENCIL_VIEWS = new Set([DXGI_FORMAT.X24_TYPELESS_G8_UINT,
    DXGI_FORMAT.X32_TYPELESS_G8X24_UINT]);

/**
 * Whether two views reach a subresource in common: a buffer's views reach
 * all of it, a volume's every slice.
 *
 * @param {any} one @param {any} other
 */
function sharesSubresources(one, other){
    if (!one.resource || one.resource !== other.resource)
    {
        return false;
    }
    const a = one.range;
    const b = other.range;
    if (!a || !b)
    {
        return true;
    }
    const levels = a.mip < b.mip + b.levels && b.mip < a.mip + a.levels;
    const volume = one.dimensionName === 'TEXTURE3D' || other.dimensionName === 'TEXTURE3D';
    return levels && (volume || (a.first < b.first + b.count && b.first < a.first + a.count));
}

/**
 * Whether a shader reading through `view` would read what `output` writes:
 * the same subresources, and of a depth view, an aspect it does not keep
 * read-only (test_sample_attached_rtv).
 *
 * @param {any} view  a shader resource view @param {any} output
 * @param {boolean} depth  whether `output` is a depth stencil view
 */
function readsOutput(view, output, depth){
    if (!sharesSubresources(view, output))
    {
        return false;
    }
    if (!depth)
    {
        return true;
    }
    /** @type {{ desc?: any }} */
    const read = {};
    view.GetDesc?.(read);
    /** @type {{ desc?: any }} */
    const written = {};
    output.GetDesc?.(written);
    const flags = written.desc?.Flags ?? 0;
    return STENCIL_VIEWS.has(read.desc?.Format)
        ? (flags & D3D11_DSV_FLAG.READ_ONLY_STENCIL) === 0
        : (flags & D3D11_DSV_FLAG.READ_ONLY_DEPTH) === 0;
}

/**
 * The slots of one kind, and `used`: how many of them anything was ever bound in, from the
 * first. Past it every slot is empty, and nobody looks.
 *
 * @typedef {any[] & { used: number }} Slots
 */

/** @param {number} count @returns {Slots} */
function emptySlots(count){
    return Object.assign(new Array(count).fill(null), { used: 0 });
}

/** @param {Slots} slots @returns {Slots} */
const copySlots = slots=>Object.assign([...slots], { used: slots.used });

/**
 * A binding is not ownership in Direct3D 10, so what a slot holds may already
 * be gone. Direct3D 11's context keeps what it binds alive -- the program's
 * count may reach zero while it is bound, and a getter hands it back
 * (test_state_refcounting) -- which `bound` counts. This is the one place
 * that is decided, and everything that reads a slot goes through it.
 *
 * @param {any} object
 * @returns {any | null}
 */
function stillAlive(object){
    return object && (object.refCount > 0 || object.bound > 0) ? object : null;
}

/**
 * Slots as a draw sees them, renewed in place: what is alive of `slots`, and nothing else.
 *
 * @param {Slots} seen @param {Slots} slots
 */
function renewSlots(seen, slots){
    for (let slot = 0; slot < slots.used; slot++)
    {
        seen[slot] = stillAlive(slots[slot]);
    }
    if (seen.used > slots.used)
    {
        seen.fill(null, slots.used, seen.used);
    }
    seen.used = slots.used;
}

/** The constants a shader reads of one buffer at the most, and of how many a window is made. */
const MOST_CONSTANTS = 4096;
const WINDOW_CONSTANTS = 16;

/**
 * What of each constant buffer a stage sees (`*SetConstantBuffers1`): by slot, its first constant
 * and how many, a buffer bound whole as from its first for the most there are.
 */
const wholeWindows = ()=>({
    first: /** @type {number[]} */ (new Array(D3D10_LIMITS.CONSTANT_BUFFER_SLOTS).fill(0)),
    count: /** @type {number[]} */ (
        new Array(D3D10_LIMITS.CONSTANT_BUFFER_SLOTS).fill(MOST_CONSTANTS)),
    /** Whether a slot has had one of its own since the bindings were last cleared. */
    used: false,
});

/** @param {ReturnType<typeof wholeWindows>} windows */
const copyWindows = ({ first, count, used })=>({ first: [...first], count: [...count], used });

/** The per-stage half of the pipeline, the same for every shader stage. */
function createStage(){
    return {
        shader: /** @type {any} */ (null),
        constantBuffers: emptySlots(D3D10_LIMITS.CONSTANT_BUFFER_SLOTS),
        constantWindows: wholeWindows(),
        shaderResources: emptySlots(D3D10_LIMITS.SHADER_RESOURCE_SLOTS),
        samplers: emptySlots(D3D10_LIMITS.SAMPLER_SLOTS),
    };
}

/**
 * @param {any[]} slots
 * @param {number} startSlot
 * @param {number} count
 * @returns {any[]} the live objects in those slots, each with a new reference
 */
function readSlots(slots, startSlot, count){
    const result = [];
    for (let index = 0; index < count; index++)
    {
        const object = stillAlive(slots[startSlot + index]);
        if (object)
        {
            object.addRef();
        }
        result.push(object ?? null);
    }
    return result;
}

/**
 * Whether each window is whole sixteens of constants, and no more than a shader sees.
 *
 * @param {readonly number[]} first @param {readonly number[]} count
 */
const areWindows = (first, count)=>first.every((from, index)=>from % WINDOW_CONSTANTS === 0
    && count[index] % WINDOW_CONSTANTS === 0 && count[index] <= MOST_CONSTANTS);

/** @param {any} object @returns {any} it, with a reference taken for the caller */
function handedOut(object){
    const alive = stillAlive(object);
    if (alive)
    {
        alive.addRef();
    }
    return alive;
}

/** @type {readonly any[]} */
const NO_RECTS = Object.freeze([]);
/**
 * A pipeline's own rectangles made what a call gives: a program sets them at every pass, and
 * who keeps a pipeline past the call copies them.
 *
 * @param {any[]} own @param {readonly any[]} given
 */
const writeOver = (own, given)=>{
    for (let index = 0; index < given.length; index++)
    {
        own[index] = Object.assign(own[index] ?? {}, given[index]);
    }
    if (own.length !== given.length)
    {
        own.length = given.length;
    }
};
/** The six shader stages, by their two-letter prefix. */
const STAGES = Object.freeze(/** @type {const} */ (['vs', 'hs', 'ds', 'gs', 'ps', 'cs']));

/** Every slot a pixel shader and a compute shader may write through a view. */
const UAV_SLOTS = D3D11_LIMITS.UNORDERED_ACCESS_SLOTS_1;

/** Everything bound, as a fresh context holds it. */
function emptyPipeline(){
    return {
        stages: /** @type {Record<typeof STAGES[number], ReturnType<typeof createStage>>} */ (
            Object.fromEntries(STAGES.map(stage=>[stage, createStage()]))),
        inputLayout: /** @type {any} */ (null),
        vertexBuffers: emptySlots(D3D11_LIMITS.VERTEX_INPUT_SLOTS),
        vertexStrides: /** @type {number[]} */ (new Array(D3D11_LIMITS.VERTEX_INPUT_SLOTS).fill(0)),
        vertexOffsets: /** @type {number[]} */ (new Array(D3D11_LIMITS.VERTEX_INPUT_SLOTS).fill(0)),
        indexBuffer: /** @type {any} */ (null),
        indexFormat: /** @type {number} */ (DXGI_FORMAT.UNKNOWN),
        indexOffset: 0,
        topology: /** @type {number} */ (D3D10_PRIMITIVE_TOPOLOGY.UNDEFINED),
        renderTargets: emptySlots(D3D10_LIMITS.SIMULTANEOUS_RENDER_TARGETS),
        depthStencilView: /** @type {any} */ (null),
        /** What a pixel shader writes through, by slot: the slots past the targets. */
        pixelViews: emptySlots(UAV_SLOTS),
        /** What a compute shader writes through, by slot. */
        computeViews: emptySlots(UAV_SLOTS),
        blendState: /** @type {any} */ (null),
        blendFactor: /** @type {number[]} */ ([...D3D10_DEFAULTS.BLEND_FACTOR]),
        sampleMask: /** @type {number} */ (D3D10_DEFAULTS.SAMPLE_MASK),
        depthStencilState: /** @type {any} */ (null),
        stencilRef: 0,
        rasterizerState: /** @type {any} */ (null),
        /** @type {any[]} */
        viewports: [],
        /** @type {any[]} */
        scissorRects: [],
        streamOutput: emptySlots(D3D10_LIMITS.SO_BUFFER_SLOTS),
        /** @type {number[]} */
        streamOutputOffsets: new Array(D3D10_LIMITS.SO_BUFFER_SLOTS).fill(0),
        predicate: /** @type {any} */ (null),
        predicateValue: false,
    };
}

/** @typedef {ReturnType<typeof emptyPipeline>} Pipeline */

/**
 * The hidden counts views are bound with; none named, each keeps its own.
 *
 * @param {readonly any[] | null | undefined} views
 * @param {ArrayLike<number> | null | undefined} counts
 */
export const countsSet = (views, counts)=>{
    const count = views?.length ?? 0;
    for (let index = 0; index < count; index++)
    {
        views?.[index]?.setInitialCount?.(counts?.[index] ?? 0xffffffff);
    }
};

/**
 * The bindings as they stand, apart from the ones a context goes on to
 * change: what a command list starts from (`d3d11/context.js`). The objects
 * are shared, not held.
 *
 * @param {Pipeline} bound
 * @returns {Pipeline}
 */
function copyPipeline(bound){
    return {
        ...bound,
        stages: /** @type {Pipeline['stages']} */ (Object.fromEntries(Object.entries(bound.stages)
            .map(([name, stage])=>[name, { shader: stage.shader,
                constantBuffers: copySlots(stage.constantBuffers),
                constantWindows: copyWindows(stage.constantWindows),
                shaderResources: copySlots(stage.shaderResources),
                samplers: copySlots(stage.samplers) }]))),
        vertexBuffers: copySlots(bound.vertexBuffers),
        vertexStrides: [...bound.vertexStrides],
        vertexOffsets: [...bound.vertexOffsets],
        renderTargets: copySlots(bound.renderTargets),
        pixelViews: copySlots(bound.pixelViews),
        computeViews: copySlots(bound.computeViews),
        blendFactor: [...bound.blendFactor],
        viewports: bound.viewports.map(viewport=>({ ...viewport })),
        scissorRects: bound.scissorRects.map(rect=>({ ...rect })),
        streamOutput: copySlots(bound.streamOutput),
        streamOutputOffsets: [...bound.streamOutputOffsets],
    };
}

/**
 * Every object a pipeline binds, once per binding.
 *
 * @param {Pipeline} bound
 * @returns {any[]}
 */
function bindingsOf(bound){
    return [...Object.values(bound.stages).flatMap(stage=>[stage.shader,
        ...stage.constantBuffers, ...stage.shaderResources, ...stage.samplers]),
    bound.inputLayout, ...bound.vertexBuffers, bound.indexBuffer, ...bound.renderTargets,
    bound.depthStencilView, ...bound.pixelViews, ...bound.computeViews, bound.blendState,
    bound.depthStencilState, bound.rasterizerState, ...bound.streamOutput, bound.predicate]
        .filter(Boolean);
}

/**
 * The bindings as a draw sees them, renewed in place: whatever was released since is nothing.
 *
 * @param {Pipeline} seen @param {Pipeline} bound
 */
function renew(seen, bound){
    // By index: a walk of a frozen array makes an object a stage.
    for (let index = 0; index < STAGES.length; index++)
    {
        const stage = seen.stages[STAGES[index]];
        const from = bound.stages[STAGES[index]];
        stage.shader = stillAlive(from.shader);
        renewSlots(stage.constantBuffers, from.constantBuffers);
        stage.constantWindows = from.constantWindows;
        renewSlots(stage.shaderResources, from.shaderResources);
        renewSlots(stage.samplers, from.samplers);
    }
    renewSlots(seen.vertexBuffers, bound.vertexBuffers);
    renewSlots(seen.renderTargets, bound.renderTargets);
    renewSlots(seen.pixelViews, bound.pixelViews);
    renewSlots(seen.computeViews, bound.computeViews);
    renewSlots(seen.streamOutput, bound.streamOutput);
    seen.inputLayout = stillAlive(bound.inputLayout);
    seen.indexBuffer = stillAlive(bound.indexBuffer);
    seen.depthStencilView = stillAlive(bound.depthStencilView);
    seen.blendState = stillAlive(bound.blendState);
    seen.depthStencilState = stillAlive(bound.depthStencilState);
    seen.rasterizerState = stillAlive(bound.rasterizerState);
    seen.vertexStrides = bound.vertexStrides;
    seen.vertexOffsets = bound.vertexOffsets;
    seen.indexFormat = bound.indexFormat;
    seen.indexOffset = bound.indexOffset;
    seen.topology = bound.topology;
    seen.blendFactor = bound.blendFactor;
    seen.sampleMask = bound.sampleMask;
    seen.stencilRef = bound.stencilRef;
    seen.viewports = bound.viewports;
    seen.scissorRects = bound.scissorRects;
}

/**
 * What a draw is counted by (`queries.js`): its topology, whether it has a vertex and a pixel
 * shader, its first viewport, and the first target alive, or the depth's where there is none.
 *
 * @typedef {{ topology: number, shades: boolean, colours: boolean, viewport: any,
 *     target: any }} DrawFacts
 */

/**
 * A context's bindings and the methods over them.
 *
 * @param {{ diverge: (detail: string) => void, uavSlots?: number, keepsBound?: boolean,
 *     keepsRasterizer?: boolean }}
 *     services  where what is accepted and not done is said, how many view slots
 *     the device's level gives a stage that writes (8 or 64), whether the
 *     context keeps what it binds alive - Direct3D 11's does - and whether it
 *     keeps its rasterizer state alive alone, as Direct3D 10's device does
 */
export function createPipelineState(services){
    const { diverge } = services;
    const uavSlots = services.uavSlots ?? D3D11_LIMITS.UNORDERED_ACCESS_SLOTS;
    const keeps = services.keepsBound === true;
    const keepsRasterizer = !keeps && services.keepsRasterizer === true;
    let pipeline = emptyPipeline();
    /** What `snapshot` hands out where a binding may be gone. */
    const seen = emptyPipeline();
    /** @type {DrawFacts} What `counted` hands out. */
    const facts = { topology: 0, shades: false, colours: false, viewport: null, target: null };

    /** @param {any} object */
    const hold = object=>{
        if (object)
        {
            object.bound = (object.bound ?? 0) + 1;
        }
    };
    /**
     * A slot's new object in place of its old one: what a context that keeps
     * its bindings alive holds and lets go of.
     *
     * @param {any} old @param {any} value @returns {any} the value
     */
    const swap = (old, value)=>{
        if (keeps && old !== value)
        {
            hold(value);
            drop(old);
        }
        return value;
    };
    /**
     * Every object a pipeline binds, each handed to `each`.
     *
     * @param {Pipeline} bound @param {(object: any) => void} each
     */
    const everyBinding = (bound, each)=>{
        for (const stage of Object.values(bound.stages))
        {
            [stage.shader, ...stage.constantBuffers, ...stage.shaderResources,
                ...stage.samplers].forEach(each);
        }
        [bound.inputLayout, ...bound.vertexBuffers, bound.indexBuffer, ...bound.renderTargets,
            bound.depthStencilView, ...bound.pixelViews, ...bound.computeViews,
            bound.blendState, bound.depthStencilState, bound.rasterizerState,
            ...bound.streamOutput, bound.predicate].forEach(each);
    };
    /**
     * @param {any[] & { used?: number }} slots
     * @param {number} startSlot
     * @param {ArrayLike<any>} values  read here and not kept: a command ring's
     *     words may be handed over as they lie
     * @param {any} [absent]  What an unsupplied entry means: no object, or zero.
     */
    const writeSlots = (slots, startSlot, values, absent = null)=>{
        const count = Math.min(values.length, slots.length - startSlot);
        if (slots.used !== undefined && count > 0)
        {
            slots.used = Math.max(slots.used, startSlot + count);
        }
        if (keeps && absent === null && count > 1)
        {
            // Object ranges are arrays. Acquire all incoming references
            // before a displaced binding can drop to zero. Numeric ranges
            // can be ring views and must still be consumed just once.
            for (let index = 0; index < count; index++)
            {
                hold(values[index]);
            }
            for (let index = 0; index < count; index++)
            {
                const slot = startSlot + index;
                const old = slots[slot];
                slots[slot] = values[index] ?? null;
                drop(old);
            }
            return;
        }
        for (let index = 0; index < count; index++)
        {
            const slot = startSlot + index;
            slots[slot] = absent === null ? swap(slots[slot], values[index] ?? null)
                : values[index] ?? absent;
        }
    };

    /**
     * Whether a setter's run lies past its slots, which is said: the call then does nothing, as
     * the runtime drops it whole.
     *
     * @param {string} name @param {any[]} slots @param {number} start
     * @param {ArrayLike<any> | null | undefined} values
     */
    const past = (name, slots, start, values)=>{
        const over = isPast(start, values?.length ?? 0, slots.length);
        if (over)
        {
            diverge(pastSlots(name));
        }
        return over;
    };

    /**
     * Bind the incoming range first. Moving a binding to another slot must
     * not release the object and its private data between the two writes. The slots left are
     * those the next range of as many is bound into.
     *
     * @param {any[]} old @param {readonly any[]} values @param {number} [start]
     */
    const replaced = (old, values, start = 0)=>{
        const slots = leftSlots[old.length] ?? emptySlots(old.length);
        leftSlots[old.length] = null;
        writeSlots(slots, start, values);
        if (keeps)
        {
            old.forEach(drop);
        }
        old.fill(null);
        /** @type {Slots} */ (old).used = 0;
        leftSlots[old.length] = /** @type {Slots} */ (old);
        return slots;
    };
    /** By how many they are: a map would be made anew as they come and go. @type {(Slots | null)[]} */
    const leftSlots = [];

    /**
     * Whether a shader resource view reads what is bound as a target: a
     * subresource is not read by a shader while it is drawn into -- the
     * runtime sets such a view as none, or unbinds it from every stage when
     * the target is bound, with a warning -- and WebGPU refuses a pass that
     * samples what it renders into, and with it the frame.
     *
     * @param {any} view
     */
    const readsTarget = view=>{
        const { renderTargets, depthStencilView } = pipeline;
        for (let slot = 0; slot < renderTargets.used; slot++)
        {
            if (renderTargets[slot] && readsOutput(view, renderTargets[slot], false))
            {
                return true;
            }
        }
        return !!depthStencilView && readsOutput(view, depthStencilView, true);
    };
    /** Whether any of the views does. @param {readonly any[]} views */
    const anyReadsTarget = views=>{
        for (let index = 0; index < views.length; index++)
        {
            if (views[index] && readsTarget(views[index]))
            {
                return true;
            }
        }
        return false;
    };
    /** A view a stage is given: none for one of what is bound as a target. @param {any} view */
    const viewGiven = view=>{
        if (view && readsTarget(view))
        {
            diverge('a shader resource of a resource bound as a target is set as'
                + ' none, as the runtime forces it to');
            return null;
        }
        return view;
    };

    /** Every stage's shader resources over a target, unbound, and said once. */
    const unbindTargetsFromStages = ()=>{
        for (let index = 0; index < STAGES.length; index++)
        {
            const slots = pipeline.stages[STAGES[index]].shaderResources;
            for (let slot = 0; slot < slots.length; slot++)
            {
                if (slots[slot] && readsTarget(slots[slot]))
                {
                    slots[slot] = swap(slots[slot], null);
                    diverge('a shader resource bound as a target is unbound from the shader'
                        + ' stages, as the runtime does');
                }
            }
        }
    };

    /** @param {typeof STAGES[number]} stage @param {string} prefix */
    const stageMethods = (stage, prefix)=>{
        // Each name once, not at every call.
        const setBuffers = `${prefix}SetConstantBuffers`;
        const setResources = `${prefix}SetShaderResources`;
        const setSamplers = `${prefix}SetSamplers`;
        return {
            /** @param {any} shader */
            [`${prefix}SetShader`](shader){
                pipeline.stages[stage].shader = swap(pipeline.stages[stage].shader, shader ?? null);
            },
            /** @param {{ shader?: any }} out */
            [`${prefix}GetShader`](out){
                out.shader = handedOut(pipeline.stages[stage].shader);
            },
            /**
             * @param {number} startSlot @param {readonly any[]} buffers
             * @param {readonly number[] | null} [first]  each one's first constant, and
             * @param {readonly number[] | null} [count]  how many: one without the other, or a
             *     window no shader can see, and the runtime drops the call
             *     (test_constant_buffer_offset)
             */
            [setBuffers](startSlot, buffers, first = null, count = null){
                const { constantBuffers: slots, constantWindows: windows } = pipeline.stages[stage];
                if ((first === null) !== (count === null)
                    || (first !== null && count !== null && !areWindows(first, count))
                    || past(setBuffers, slots, startSlot, buffers))
                {
                    return;
                }
                writeSlots(slots, startSlot, buffers);
                if (first === null && !windows.used)
                {
                    return;
                }
                windows.used = true;
                for (let index = 0; index < buffers.length; index++)
                {
                    windows.first[startSlot + index] = first?.[index] ?? 0;
                    windows.count[startSlot + index] = count?.[index] ?? MOST_CONSTANTS;
                }
            },
            /**
             * @param {number} startSlot @param {number} count
             * @param {{ buffers?: any[], first?: number[], count?: number[] }} out
             */
            [`${prefix}GetConstantBuffers`](startSlot, count, out){
                const { constantBuffers: slots, constantWindows: windows } = pipeline.stages[stage];
                out.buffers = readSlots(slots, startSlot, count);
                out.first = windows.first.slice(startSlot, startSlot + count);
                out.count = windows.count.slice(startSlot, startSlot + count);
            },
            /** @param {number} startSlot @param {readonly any[]} views */
            [setResources](startSlot, views){
                const slots = pipeline.stages[stage].shaderResources;
                if (!views || past(setResources, slots, startSlot, views))
                {
                    return;
                }
                // A view of what is bound as a target is set as none, as the
                // runtime forces it to.
                writeSlots(slots, startSlot, anyReadsTarget(views) ? views.map(viewGiven) : views);
            },
            /** @param {number} startSlot @param {number} count @param {{ views?: any[] }} out */
            [`${prefix}GetShaderResources`](startSlot, count, out){
                out.views = readSlots(pipeline.stages[stage].shaderResources, startSlot, count);
            },
            /** @param {number} startSlot @param {readonly any[]} samplers */
            [setSamplers](startSlot, samplers){
                const slots = pipeline.stages[stage].samplers;
                if (!past(setSamplers, slots, startSlot, samplers))
                {
                    writeSlots(slots, startSlot, samplers);
                }
            },
            /** @param {number} startSlot @param {number} count @param {{ samplers?: any[] }} out */
            [`${prefix}GetSamplers`](startSlot, count, out){
                out.samplers = readSlots(pipeline.stages[stage].samplers, startSlot, count);
            },
        };
    };

    const methods = {
        ...stageMethods('vs', 'VS'),
        ...stageMethods('hs', 'HS'),
        ...stageMethods('ds', 'DS'),
        ...stageMethods('gs', 'GS'),
        ...stageMethods('ps', 'PS'),
        ...stageMethods('cs', 'CS'),

        // --- input assembler ---

        /** @param {any} layout */
        IASetInputLayout(layout){
            pipeline.inputLayout = swap(pipeline.inputLayout, layout ?? null);
        },
        /** @param {{ layout?: any }} out */
        IAGetInputLayout(out){
            out.layout = handedOut(pipeline.inputLayout);
        },
        /**
         * @param {number} startSlot
         * @param {readonly any[]} buffers
         * @param {ArrayLike<number>} strides
         * @param {ArrayLike<number>} offsets
         */
        IASetVertexBuffers(startSlot, buffers, strides, offsets){
            if (past('IASetVertexBuffers', pipeline.vertexBuffers, startSlot, buffers))
            {
                return;
            }
            writeSlots(pipeline.vertexBuffers, startSlot, buffers);
            writeSlots(pipeline.vertexStrides, startSlot, strides ?? [], 0);
            writeSlots(pipeline.vertexOffsets, startSlot, offsets ?? [], 0);
        },
        /**
         * @param {number} startSlot
         * @param {number} count
         * @param {{ buffers?: any[], strides?: number[], offsets?: number[] }} out
         */
        IAGetVertexBuffers(startSlot, count, out){
            out.buffers = readSlots(pipeline.vertexBuffers, startSlot, count);
            // One for each buffer answered, nought for a slot that is not there.
            out.strides = out.buffers.map((_, index)=>pipeline.vertexStrides[startSlot + index]
                ?? 0);
            out.offsets = out.buffers.map((_, index)=>pipeline.vertexOffsets[startSlot + index]
                ?? 0);
        },
        /** @param {any} buffer @param {number} format @param {number} offset */
        IASetIndexBuffer(buffer, format, offset){
            pipeline.indexBuffer = swap(pipeline.indexBuffer, buffer ?? null);
            pipeline.indexFormat = format;
            pipeline.indexOffset = offset;
        },
        /** @param {{ buffer?: any, format?: number, offset?: number }} out */
        IAGetIndexBuffer(out){
            out.buffer = handedOut(pipeline.indexBuffer);
            out.format = pipeline.indexFormat;
            out.offset = pipeline.indexOffset;
        },
        /** @param {number} topology */
        IASetPrimitiveTopology(topology){
            pipeline.topology = topology;
        },
        /** @param {{ topology?: number }} out */
        IAGetPrimitiveTopology(out){
            out.topology = pipeline.topology;
        },

        // --- rasterizer ---

        /** @param {any} state */
        RSSetState(state){
            const old = pipeline.rasterizerState;
            pipeline.rasterizerState = swap(old, state ?? null);
            if (keepsRasterizer && old !== pipeline.rasterizerState)
            {
                hold(pipeline.rasterizerState);
                drop(old);
            }
        },
        /** @param {{ state?: any }} out */
        RSGetState(out){
            out.state = handedOut(pipeline.rasterizerState);
        },
        /** @param {readonly any[]} viewports */
        RSSetViewports(viewports){
            if (isPast(0, viewports?.length ?? 0, D3D10_LIMITS.VIEWPORT_AND_SCISSOR_SLOTS))
            {
                diverge(pastSlots('RSSetViewports'));
                return;
            }
            writeOver(pipeline.viewports, viewports ?? NO_RECTS);
        },
        /** @param {{ count?: number, viewports?: any[] }} out */
        RSGetViewports(out){
            out.count = pipeline.viewports.length;
            out.viewports = pipeline.viewports.map(viewport=>({ ...viewport }));
        },
        /** @param {readonly any[]} rects */
        RSSetScissorRects(rects){
            if (isPast(0, rects?.length ?? 0, D3D10_LIMITS.VIEWPORT_AND_SCISSOR_SLOTS))
            {
                diverge(pastSlots('RSSetScissorRects'));
                return;
            }
            writeOver(pipeline.scissorRects, rects ?? NO_RECTS);
        },
        /** @param {{ count?: number, rects?: any[] }} out */
        RSGetScissorRects(out){
            out.count = pipeline.scissorRects.length;
            out.rects = pipeline.scissorRects.map(rect=>({ ...rect }));
        },

        // --- output merger ---

        /** @param {readonly any[]} renderTargetViews @param {any} depthStencilView */
        OMSetRenderTargets(renderTargetViews, depthStencilView){
            if (past('OMSetRenderTargets', pipeline.renderTargets, 0, renderTargetViews))
            {
                return;
            }
            pipeline.renderTargets = replaced(pipeline.renderTargets, renderTargetViews ?? []);
            pipeline.depthStencilView = swap(pipeline.depthStencilView, depthStencilView ?? null);
            unbindTargetsFromStages();
        },
        /** @param {number} count @param {{ views?: any[], depthStencilView?: any }} out */
        OMGetRenderTargets(count, out){
            out.views = readSlots(pipeline.renderTargets, 0, count);
            out.depthStencilView = handedOut(pipeline.depthStencilView);
        },
        /**
         * Targets, and the views a pixel shader writes through from slot
         * `start` -- either half kept as it is by its own sentinel count.
         * A view slot overlapping a target, or past the level's slots, makes
         * the call do nothing, as the runtime drops it.
         *
         * @param {number} targetCount  D3D11_KEEP_RENDER_TARGETS_AND_DEPTH_STENCIL keeps them
         * @param {readonly any[]} renderTargetViews @param {any} depthStencilView
         * @param {number} start @param {number} viewCount  D3D11_KEEP_UNORDERED_ACCESS_VIEWS
         *     keeps them
         * @param {readonly any[]} views @param {readonly number[]} initialCounts
         */
        OMSetRenderTargetsAndUnorderedAccessViews(targetCount, renderTargetViews,
            depthStencilView, start, viewCount, views, initialCounts)
        {
            const keepTargets = targetCount === D3D11_KEEP_RENDER_TARGETS_AND_DEPTH_STENCIL;
            const keepViews = viewCount === D3D11_KEEP_UNORDERED_ACCESS_VIEWS;
            if (!keepViews && (start + viewCount > uavSlots
                || (!keepTargets && viewCount > 0 && start < targetCount)))
            {
                diverge('OMSetRenderTargetsAndUnorderedAccessViews with views over the targets'
                    + ' or past the slots is ignored');
                return;
            }
            if (!keepTargets && past('OMSetRenderTargetsAndUnorderedAccessViews',
                pipeline.renderTargets, 0, renderTargetViews))
            {
                return;
            }
            if (!keepTargets)
            {
                pipeline.renderTargets = replaced(pipeline.renderTargets,
                    renderTargetViews ?? []);
                pipeline.depthStencilView = swap(pipeline.depthStencilView,
                    depthStencilView ?? null);
                unbindTargetsFromStages();
            }
            if (!keepViews)
            {
                pipeline.pixelViews = replaced(pipeline.pixelViews, views ?? [], start);
                countsSet(views, initialCounts);
            }
        },
        /**
         * @param {number} targetCount @param {number} start @param {number} viewCount
         * @param {{ views?: any[], depthStencilView?: any, unordered?: any[] }} out
         */
        OMGetRenderTargetsAndUnorderedAccessViews(targetCount, start, viewCount, out){
            out.views = readSlots(pipeline.renderTargets, 0, targetCount);
            out.depthStencilView = handedOut(pipeline.depthStencilView);
            out.unordered = readSlots(pipeline.pixelViews, start, viewCount);
        },
        /**
         * A null blend factor is not "all zero": it means the default, which is
         * white, and a program that passes null and then reads the factor back
         * sees ones.
         *
         * @param {any} state
         * @param {ArrayLike<number> | null} blendFactor  copied, so it may be a
         *     command ring's floats as they lie
         * @param {number} sampleMask
         */
        OMSetBlendState(state, blendFactor, sampleMask){
            pipeline.blendState = swap(pipeline.blendState, state ?? null);
            pipeline.blendFactor = blendFactor
                ? Array.from(blendFactor)
                : [...D3D10_DEFAULTS.BLEND_FACTOR];
            pipeline.sampleMask = sampleMask >>> 0;
        },
        /** @param {{ state?: any, blendFactor?: number[], sampleMask?: number }} out */
        OMGetBlendState(out){
            out.state = handedOut(pipeline.blendState);
            out.blendFactor = [...pipeline.blendFactor];
            out.sampleMask = pipeline.sampleMask;
        },
        /** @param {any} state @param {number} stencilRef */
        OMSetDepthStencilState(state, stencilRef){
            pipeline.depthStencilState = swap(pipeline.depthStencilState, state ?? null);
            pipeline.stencilRef = stencilRef;
        },
        /** @param {{ state?: any, stencilRef?: number }} out */
        OMGetDepthStencilState(out){
            out.state = handedOut(pipeline.depthStencilState);
            out.stencilRef = pipeline.stencilRef;
        },

        // --- what a compute shader writes through ---

        /**
         * @param {number} start @param {readonly any[]} views
         * @param {readonly number[]} initialCounts  an append view's count, or ~0 to keep it
         */
        CSSetUnorderedAccessViews(start, views, initialCounts){
            if (start + (views?.length ?? 0) > uavSlots)
            {
                diverge('CSSetUnorderedAccessViews past the slots is ignored');
                return;
            }
            writeSlots(pipeline.computeViews, start, views ?? []);
            countsSet(views, initialCounts);
        },
        /** @param {number} start @param {number} count @param {{ views?: any[] }} out */
        CSGetUnorderedAccessViews(start, count, out){
            out.views = readSlots(pipeline.computeViews, start, count);
        },

        // --- stream output and predication ---

        /** @param {readonly any[]} buffers @param {readonly number[]} offsets */
        SOSetTargets(buffers, offsets){
            if (past('SOSetTargets', pipeline.streamOutput, 0, buffers))
            {
                return;
            }
            pipeline.streamOutput = replaced(pipeline.streamOutput, buffers ?? []);
            pipeline.streamOutputOffsets.fill(0);
            writeSlots(pipeline.streamOutputOffsets, 0, offsets ?? [], 0);
        },
        /** @param {number} count @param {{ buffers?: any[], offsets?: number[] }} out */
        SOGetTargets(count, out){
            out.buffers = readSlots(pipeline.streamOutput, 0, count);
            // Where a bound buffer's writing goes on from is the GPU's to know:
            // the runtime answers ~0 for it, and zero for an empty slot
            // (d3d10core.c test_clear_state).
            out.offsets = pipeline.streamOutput.slice(0, count)
                .map(buffer=>(buffer ? 0xffffffff : 0));
        },
        /** @param {any} predicate @param {boolean} value */
        SetPredication(predicate, value){
            if (predicate)
            {
                diverge('predication is recorded and never consulted: every draw runs');
            }
            pipeline.predicate = swap(pipeline.predicate, predicate ?? null);
            pipeline.predicateValue = !!value;
        },
        /** @param {{ predicate?: any, value?: boolean }} out */
        GetPredication(out){
            out.predicate = handedOut(pipeline.predicate);
            out.value = pipeline.predicateValue;
        },
    };

    return {
        methods,
        /** The bindings as they stand, for the device's own reads. */
        get pipeline(){
            return pipeline;
        },
        /**
         * Everything bound, with anything released since read as nothing: the one moment a draw
         * looks at the pipeline. It is the draw's while it runs and no longer: the next binding
         * or snapshot writes over it.
         *
         * A context that keeps its bindings alive has none released, so it hands out the
         * bindings themselves; any other renews one view of them, kept for all its draws.
         *
         * @returns {import('./render.js').PipelineSnapshot}
         */
        snapshot(){
            if (!keeps)
            {
                renew(seen, pipeline);
                return seen;
            }
            return pipeline;
        },
        /**
         * What a draw is counted by, and no more: a count is read for each binding looked at.
         * The draw's while it runs, as a snapshot is.
         *
         * @returns {DrawFacts}
         */
        counted(){
            facts.topology = pipeline.topology;
            facts.shades = stillAlive(pipeline.stages.vs.shader) !== null;
            facts.colours = stillAlive(pipeline.stages.ps.shader) !== null;
            facts.viewport = pipeline.viewports[0];
            facts.target = null;
            const { renderTargets } = pipeline;
            for (let slot = 0; slot < renderTargets.used && facts.target === null; slot++)
            {
                facts.target = stillAlive(renderTargets[slot]);
            }
            facts.target ??= stillAlive(pipeline.depthStencilView);
            return facts;
        },
        /**
         * Everything a program set goes back to the value a fresh device holds:
         * no bindings, no viewports at all -- not one covering the target -- a
         * white blend factor, a full sample mask, and an undefined topology.
         */
        clear(){
            if (keeps)
            {
                everyBinding(pipeline, drop);
            }
            if (keepsRasterizer)
            {
                drop(pipeline.rasterizerState);
            }
            pipeline = emptyPipeline();
        },
        /** A copy of what is bound, a reference taken of each object: what a command list starts
         * from. */
        copy(){
            // cold: a command list's start.
            bindingsOf(pipeline).forEach(object=>object.addRef());
            return copyPipeline(pipeline);
        },
        /** @param {Pipeline} copied  what `copy` gave, its references with it */
        dropCopy(copied){
            // cold: a command list's start.
            bindingsOf(copied).forEach(object=>object.release());
        },
        /**
         * The bindings put in place of the ones there, which are handed back
         * still held: a context state keeps what its pipeline binds alive
         * while the context is on another (test_device_context_state).
         *
         * @param {Pipeline | null} next  null for bindings of nothing
         * @returns {Pipeline} the ones there were
         */
        exchange(next){
            const previous = pipeline;
            pipeline = next ?? emptyPipeline();
            return previous;
        },
        /** @param {Pipeline} kept bindings a context state let go of: its holds go too */
        letGo(kept){
            if (keeps)
            {
                everyBinding(kept, drop);
            }
            else if (keepsRasterizer)
            {
                drop(kept.rasterizerState);
            }
        },
        /** @param {Pipeline} copied  bound in the place of what is, and still the list's */
        restore(copied){
            const kept = copyPipeline(copied);
            if (keeps)
            {
                everyBinding(kept, hold);
                everyBinding(pipeline, drop);
            }
            else if (keepsRasterizer)
            {
                hold(kept.rasterizerState);
                drop(pipeline.rasterizerState);
            }
            pipeline = kept;
        },
        /** The context is gone. */
        dispose(){
            this.clear();
        },
    };
}
