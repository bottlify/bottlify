/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The frames of the fake device that holds nothing (`createFakeDevice` with `quiet` and `empty`),
 * for a run that measures the engine over it: a standing frame makes no object here. Its passes
 * were half of what a Safari tab's graphics thread held, and were counted as ours.
 *
 * WebGPU lets nobody use an encoder after its submit, a pass after its end or a second pass
 * beside an open one, so each is one object used again. The checks are the recording device's
 * own (`PassRules`), kept where a real device refuses a frame.
 */

import { bufferCopyRefusal, copyRefusal, mappedRefusal } from './copy-rules.fixture.js';

/** The draws by index after which Safari has forgotten a pass's stencil reference. */
const LONGEST_PASS = 510;
/** @type {readonly any[]} */
const NO_ENTRIES = Object.freeze([]);
const NO_DESCRIPTOR = Object.freeze({});
const STENCIL_FORMATS = new Set(['stencil8', 'depth24plus-stencil8', 'depth32float-stencil8']);

/** @param {any} face  whether a stencil face's operations write the stencil */
const writesFace = face=>!!face && ((face.failOp !== undefined && face.failOp !== 'keep')
    || (face.depthFailOp !== undefined && face.depthFailOp !== 'keep')
    || (face.passOp !== undefined && face.passOp !== 'keep'));

/** A side of a command's that is gone, or is the program's yet, as it is submitted.
 * @param {string} what @param {any} one @returns {string | null} */
export const goneRefusal = (what, one)=>(one.destroyed ? `${what}: "${one.descriptor?.label ?? ''}"`
    + ' is destroyed' : one.mapped ? `${what}: "${one.descriptor?.label ?? ''}" is mapped` : null);

/** A size's width, height or layers, given as a dictionary or a sequence.
 * @param {any} size @param {0 | 1 | 2} at */
const sizeAt = (size, at)=>(Array.isArray(size) ? size[at]
    : at === 0 ? size?.width : at === 1 ? size?.height : size?.depthOrArrayLayers) ?? 1;

/**
 * Whether two views of a texture share a subresource: the levels and layers each reaches, as
 * WebGPU defaults them, from its base to the texture's last. @param {any} a @param {any} b
 */
function overlaps(a, b){
    if (a.texture !== b.texture)
    {
        return false;
    }
    const made = a.texture.descriptor ?? NO_DESCRIPTOR;
    const one = a.viewDescriptor ?? NO_DESCRIPTOR;
    const other = b.viewDescriptor ?? NO_DESCRIPTOR;
    const level = one.baseMipLevel ?? 0;
    const itsLevel = other.baseMipLevel ?? 0;
    const layer = one.baseArrayLayer ?? 0;
    const itsLayer = other.baseArrayLayer ?? 0;
    const levels = made.mipLevelCount ?? 1;
    const layers = sizeAt(made.size, 2);
    return level < itsLevel + (other.mipLevelCount ?? levels - itsLevel)
        && itsLevel < level + (one.mipLevelCount ?? levels - level)
        && layer < itsLayer + (other.arrayLayerCount ?? layers - itsLayer)
        && itsLayer < layer + (one.arrayLayerCount ?? layers - layer);
}

/** What of its texture a view is, for a refusal to say. @param {any} view */
function partOf({ texture, viewDescriptor = NO_DESCRIPTOR }){
    const level = viewDescriptor.baseMipLevel ?? 0;
    const levels = viewDescriptor.mipLevelCount ?? (texture.descriptor?.mipLevelCount ?? 1) - level;
    return `${viewDescriptor.aspect ?? 'all'} of ${levels} level${levels === 1 ? '' : 's'} from ${
        level}, layer ${viewDescriptor.baseArrayLayer ?? 0}, ${texture.descriptor?.format}`;
}

/** A list emptied and filled again in the room it has: an array's own `length = 0` lets go of
 * its room, and each frame made it anew. */
class Kept {
    constructor(){
        /** @type {any[]} */
        this.items = [];
        this.count = 0;
    }

    /** @param {any} one */
    push(one){
        this.items[this.count++] = one;
    }

    clear(){
        for (let n = 0; n < this.count; n++)
        {
            this.items[n] = null;
        }
        this.count = 0;
    }
}

/**
 * What WebGPU refuses a frame for, of a render pass: each check answers why, or null. Used again
 * by `begin`, and makes nothing but the words of a refusal.
 */
export class PassRules {
    constructor(){
        /** The views this pass writes: a bind group whose view reaches a level and layer of one
         * uses it both ways in one synchronisation scope. */
        this.written = new Kept();
        /** @type {any} */
        this.depth = null;
        this.depthReadOnly = false;
        this.stencilReadOnly = false;
        /** @type {any} the pipeline set */
        this.bound = null;
        /** The vertex slots given a buffer, a bit each. */
        this.slots = 0;
        /** The draws by index so far, and the stencil reference. */
        this.byIndex = 0;
        this.reference = 0;
    }

    /** Lets go of what the pass named. */
    clear(){
        this.written.clear();
        this.depth = null;
        this.bound = null;
        this.slots = this.byIndex = this.reference = 0;
    }

    /** @param {any} descriptor @returns {string | null} */
    begin(descriptor){
        this.clear();
        const depth = descriptor.depthStencilAttachment;
        this.depth = depth?.view ?? null;
        this.depthReadOnly = depth?.depthReadOnly === true;
        this.stencilReadOnly = depth?.stencilReadOnly === true;
        const colours = descriptor.colorAttachments ?? NO_ENTRIES;
        for (let n = 0; n < colours.length; n++)
        {
            // A location left empty is a null, as WebGPU takes it.
            colours[n]?.view?.texture && this.written.push(colours[n].view);
        }
        // A depth attachment read-only in every aspect it has is read, not written, and may be
        // sampled in the same pass; one read-only in its depth alone may be sampled through its
        // depth (a depth-only view), the stencil written still, an aspect being a subresource.
        const readOnly = this.depthReadOnly && (this.stencilReadOnly
            || !STENCIL_FORMATS.has(depth.view?.texture?.format ?? ''));
        if (!readOnly && this.depth?.texture)
        {
            this.written.push(this.depth);
        }
        // A read-only aspect takes no load or store operation.
        if ((this.depthReadOnly && (depth.depthLoadOp || depth.depthStoreOp))
            || (this.stencilReadOnly && (depth.stencilLoadOp || depth.stencilStoreOp)))
        {
            return 'A read-only depth or stencil aspect is given a load or store operation.';
        }
        return this.sizes();
    }

    /** Every attachment one size, as WebGPU refuses the frame otherwise. */
    sizes(){
        let width = 0;
        let height = 0;
        for (let n = 0; n < this.written.count; n++)
        {
            const view = this.written.items[n];
            const size = view.texture.descriptor?.size;
            if (!size)
            {
                continue;
            }
            const level = view.viewDescriptor?.baseMipLevel ?? 0;
            const wide = Math.max(1, sizeAt(size, 0) >> level);
            const high = Math.max(1, sizeAt(size, 1) >> level);
            if (width !== 0 && (wide !== width || high !== height))
            {
                return `Attachments of different sizes (${this.written.items.filter(one=>
                    one?.texture.descriptor?.size).map(one=>{
                    const at = one.viewDescriptor?.baseMipLevel ?? 0;
                    return `${Math.max(1, sizeAt(one.texture.descriptor.size, 0) >> at)}x${
                        Math.max(1, sizeAt(one.texture.descriptor.size, 1) >> at)}`;
                }).join(', ')}) in one pass.`;
            }
            width = wide;
            height = high;
        }
        return null;
    }

    /** @param {any} pipeline @returns {string | null} */
    pipeline(pipeline){
        this.bound = pipeline;
        const stencil = pipeline?.descriptor?.depthStencil;
        const writesStencil = (stencil?.stencilWriteMask ?? 0xffffffff) !== 0
            && (writesFace(stencil?.stencilFront) || writesFace(stencil?.stencilBack));
        return (this.depthReadOnly && stencil?.depthWriteEnabled)
            || (this.stencilReadOnly && writesStencil)
            ? 'The pipeline writes a depth or stencil aspect the pass has read-only.' : null;
    }

    /** A group that samples a view this pass writes. @param {any} group
     * @returns {string | null} */
    group(group){
        const entries = group?.entries ?? NO_ENTRIES;
        for (let e = 0; e < entries.length; e++)
        {
            const resource = entries[e].resource;
            if (!resource?.texture)
            {
                continue;
            }
            const aspect = resource.viewDescriptor?.aspect;
            for (let w = 0; w < this.written.count; w++)
            {
                const view = this.written.items[w];
                if (overlaps(view, resource) && !(view === this.depth
                    && ((this.depthReadOnly && aspect === 'depth-only')
                        || (this.stencilReadOnly && aspect === 'stencil-only'))))
                {
                    return `[Texture "${resource.texture.descriptor?.label ?? ''}"] usage`
                        + ' (TextureBinding|RenderAttachment) includes writable usage and another'
                        + ' usage in the same synchronization scope.'
                        + ` Drawn into: ${partOf(view)}; read at ${entries[e].binding}: ${
                            partOf(resource)}.`;
                }
            }
        }
        return null;
    }

    /** @param {number} slot */
    vertexBuffer(slot){
        this.slots |= 1 << slot;
    }

    /**
     * A draw by index. Stricter than WebGPU: Safari 26 begins a pass anew at its 511th by
     * indices just written, and the stencil reference is 0 from there on.
     *
     * @returns {string | null}
     */
    indexed(){
        this.byIndex++;
        return this.byIndex > LONGEST_PASS && this.reference !== 0
            ? `More than ${LONGEST_PASS} draws by index in a pass with a stencil reference.` : null;
    }

    /** Every vertex slot the pipeline reads has a buffer before the draw.
     * @returns {string | null} */
    draw(){
        const wanted = this.bound?.descriptor?.vertex?.buffers?.length ?? 0;
        for (let slot = 0; slot < wanted; slot++)
        {
            if ((this.slots & 1 << slot) === 0)
            {
                return `Vertex buffer slot ${slot} required by the pipeline was not set.`;
            }
        }
        return null;
    }
}

/** @typedef {{ stats: { draws: number, bindGroups: number, passes: number },
 *     refuse: (message: string) => void }}
 *     Told  what the still frames say to their device */

class StillPass {
    /** @param {StillEncoder} encoder @param {Told} told */
    constructor(encoder, told){
        this.encoder = encoder;
        this.told = told;
        this.rules = new PassRules();
    }

    setViewport(){}
    setScissorRect(){}
    /** @param {number} reference */
    setStencilReference(reference){
        this.rules.reference = reference;
    }

    setBlendConstant(){}
    beginOcclusionQuery(){}
    endOcclusionQuery(){}
    setIndexBuffer(){}
    /** @param {any} pipeline */
    setPipeline(pipeline){
        this.encoder.hold(this.rules.pipeline(pipeline));
    }

    /** @param {number} _index @param {any} group */
    setBindGroup(_index, group){
        this.told.stats.bindGroups++;
        this.encoder.hold(this.rules.group(group));
    }

    /** @param {number} slot */
    setVertexBuffer(slot){
        this.rules.vertexBuffer(slot);
    }

    draw(){
        this.told.stats.draws++;
        this.encoder.hold(this.rules.draw());
    }

    drawIndexed(){
        this.encoder.hold(this.rules.indexed());
        this.draw();
    }

    drawIndirect(){
        this.draw();
    }

    drawIndexedIndirect(){
        this.encoder.hold(this.rules.indexed());
        this.draw();
    }

    end(){
        this.rules.clear();
    }
}

const COMPUTE = Object.freeze({ kind: 'computePass', setPipeline(){}, setBindGroup(){},
    dispatchWorkgroups(){}, dispatchWorkgroupsIndirect(){}, end(){} });

class StillEncoder {
    /** @param {Told} told */
    constructor(told){
        this.kind = 'encoder';
        this.told = told;
        this.invalid = false;
        this.pass = new StillPass(this, told);
        /** What its copies name, asked at submit whether it is there yet and not mapped: three
         * places each, the copy and its two sides. */
        this.named = new Kept();
        /** What it is finished as. */
        this.commands = { kind: 'commandBuffer', encoder: this };
    }

    /** @param {string} why @param {any} one @param {any} other */
    name(why, one, other){
        this.named.push(why);
        this.named.push(one);
        this.named.push(other);
    }

    /** The first thing a device refuses the whole command buffer for. @param {string | null} why */
    hold(why){
        if (why !== null && !this.invalid)
        {
            this.invalid = true;
            this.told.refuse(why);
        }
    }

    /** @param {any} descriptor */
    beginRenderPass(descriptor){
        this.told.stats.passes++;
        this.hold(this.pass.rules.begin(descriptor));
        return this.pass;
    }

    beginComputePass(){
        return COMPUTE;
    }

    /**
     * @param {any} source @param {number} from @param {any} destination @param {number} to
     * @param {number} size
     */
    copyBufferToBuffer(source, from, destination, to, size){
        this.hold(bufferCopyRefusal(source, from, destination, to, size)
            ?? mappedRefusal(source, 'copyBufferToBuffer')
            ?? mappedRefusal(destination, 'copyBufferToBuffer'));
        this.name('copyBufferToBuffer', source, destination);
    }

    /** @param {any} _set @param {number} _first @param {number} _count @param {any} destination */
    resolveQuerySet(_set, _first, _count, destination){
        this.name('resolveQuerySet', destination, destination);
    }

    /** @param {any} source @param {any} destination @param {any} size */
    copyBufferToTexture(source, destination, size){
        this.copied(source, destination, size, 'copyBufferToTexture');
    }

    /** @param {any} source @param {any} destination @param {any} size */
    copyTextureToBuffer(source, destination, size){
        this.copied(source, destination, size, 'copyTextureToBuffer');
    }

    /** @param {any} source @param {any} destination @param {any} size */
    copyTextureToTexture(source, destination, size){
        this.copied(source, destination, size, 'copyTextureToTexture');
    }

    /** @param {any} source @param {any} destination @param {any} size @param {string} what */
    copied(source, destination, size, what){
        const from = source.texture ?? source.buffer;
        const to = destination.texture ?? destination.buffer;
        this.hold(copyRefusal(source, destination, size) ?? mappedRefusal(from, what)
            ?? mappedRefusal(to, what));
        this.name(what, from, to);
    }

    finish(){
        return this.commands;
    }

    /** Why its commands are refused as they are submitted, or null. @returns {string | null} */
    refusal(){
        if (this.invalid)
        {
            return '[Invalid CommandBuffer] is invalid.';
        }
        const { items, count } = this.named;
        for (let n = 0; n < count; n += 3)
        {
            const why = goneRefusal(items[n], items[n + 1]) ?? goneRefusal(items[n], items[n + 2]);
            if (why !== null)
            {
                return why;
            }
        }
        return null;
    }

    /** Its commands are taken, and it holds nothing more. */
    submitted(){
        this.named.clear();
        this.pass.rules.clear();
        this.invalid = false;
    }
}

/**
 * The encoders of a still device.
 *
 * @param {Told} told
 * @returns {{ createCommandEncoder: () => any, submitted: (buffers: any[]) => void }}
 */
export function createStillFrames(told){
    /** Encoders whose commands were taken, to be handed out again. @type {StillEncoder[]} */
    const spare = [];
    return {
        createCommandEncoder: ()=>spare.pop() ?? new StillEncoder(told),
        submitted(buffers){
            // One that is refused takes the whole submit with it.
            let why = null;
            for (let n = 0; n < buffers.length && why === null; n++)
            {
                why = buffers[n].encoder.refusal();
            }
            why !== null && told.refuse(why);
            for (let n = 0; n < buffers.length; n++)
            {
                buffers[n].encoder.submitted();
                spare.push(buffers[n].encoder);
            }
        },
    };
}
