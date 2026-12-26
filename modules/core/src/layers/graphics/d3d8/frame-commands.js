/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The commands of one recorded frame, in order, and the records they are kept in.
 *
 * Kept with the frame's arena and written over by a later frame of it: a frame has some hundreds
 * of commands, and an object for each, with a rectangle or an origin beside it, was thrown away
 * as the frame was shown. A draw's record is kept apart, by the arena (`drawCommand`).
 */

/** Objects of one shape, the first `taken` of them the frame's. @template T */
export class Kept {
    /** @type {T[]} */
    #all = [];
    #make;
    #empty;
    taken = 0;

    /**
     * @param {() => T} make
     * @param {(one: T) => void} [empty]  lets go of what one names, once its frame is over
     */
    constructor(make, empty = undefined){
        this.#make = make;
        this.#empty = empty;
    }

    take(){
        return this.#all[this.taken++] ??= this.#make();
    }

    clear(){
        for (; this.taken > 0; this.taken--)
        {
            this.#empty?.(this.#all[this.taken - 1]);
        }
    }
}

/**
 * A pass a frame records: its colour to clear to and its depth attachment with it. Its numbers
 * are fractions as made, so that writing one over is no other shape.
 */
const blankPass = ()=>({ kind: 'pass', target: /** @type {any} */ (null),
    depth: /** @type {any} */ (null), extra: /** @type {any} */ (undefined),
    extraKept: /** @type {any[]} */ ([]),
    clearColor: /** @type {any} */ (undefined), clearValue: /** @type {any} */ (undefined),
    colour: { r: 0.5, g: 0.5, b: 0.5, a: 0.5 }, clear: false,
    clearDepth: /** @type {number | undefined} */ (undefined),
    clearStencil: /** @type {number | undefined} */ (undefined),
    depthStencilAttachment: /** @type {any} */ (undefined), attachment: blankAttachment(),
    readsDepth: false, occlusion: false, targetId: /** @type {string | undefined} */ (undefined) });
const blankAttachment = ()=>({ view: /** @type {any} */ (null),
    depthReadOnly: /** @type {boolean | undefined} */ (undefined),
    depthLoadOp: /** @type {string | undefined} */ (undefined),
    depthStoreOp: /** @type {string | undefined} */ (undefined), depthClearValue: 0.5,
    stencilReadOnly: /** @type {boolean | undefined} */ (undefined),
    stencilLoadOp: /** @type {string | undefined} */ (undefined),
    stencilStoreOp: /** @type {string | undefined} */ (undefined), stencilClearValue: 0 });
/** Holds none of the surfaces it named. @param {ReturnType<typeof blankPass>} pass */
const emptyPass = pass=>{
    pass.target = pass.depth = pass.attachment.view = null;
    pass.extra = pass.depthStencilAttachment = undefined;
    pass.extraKept.fill(null);
};

const blankViewport = ()=>({ kind: 'viewport',
    rect: { x: 0, y: 0, width: 0, height: 0, minDepth: 0.5, maxDepth: 0.5 } });
const blankScissor = ()=>({ kind: 'scissor', rect: { x: 0, y: 0, width: 0, height: 0 } });
const blankCopy = ()=>({ kind: 'copy', source: /** @type {any} */ (null),
    destination: /** @type {any} */ (null), sourceOrigin: { x: 0, y: 0 },
    destinationOrigin: { x: 0, y: 0 }, width: 0, height: 0 });
const blankStretch = ()=>({ kind: 'stretch', source: /** @type {any} */ (null),
    destination: /** @type {any} */ (null), rect: { left: 0, top: 0, right: 0, bottom: 0 },
    destRect: { left: 0, top: 0, right: 0, bottom: 0 }, linear: false,
    build: /** @type {any} */ (null), pipeline: 0 });
const blankUpload = ()=>({ kind: 'upload', surface: /** @type {any} */ (null), format: '',
    mipLevel: 0, width: 0, height: 0, layer: 0, x: 0, y: 0, depth: 0,
    blocks: /** @type {import('../webgpu/internal/astc.js').BlockKind | undefined} */ (undefined),
    key: '' });
/** @param {ReturnType<typeof blankUpload>} upload */
const emptyUpload = upload=>{
    upload.surface = null;
};
/** @param {{ source: any, destination: any }} one */
const emptyBoth = one=>{
    one.source = one.destination = null;
};

/** @typedef {{ left: number, top: number, right: number, bottom: number }} Edges */

/**
 * A level's texels, or a rectangle's of it, on their way to the GPU.
 *
 * @typedef {{ format: string, mipLevel: number, width: number, height: number, layer?: number,
 *     x?: number, y?: number, depth?: number }} Upload
 *     `layer` is a cube's face; `depth` a volume level's slices, one after another; `x` and `y`
 *     where a rectangle of the level goes.
 */

/** @param {Edges} into @param {Edges} from */
const copyEdges = (into, from)=>{
    into.left = from.left;
    into.top = from.top;
    into.right = from.right;
    into.bottom = from.bottom;
};

const blankBinding = ()=>({ stage: 0, binding: 0, texture: /** @type {any} */ (null),
    record: /** @type {any} */ (null), view: /** @type {any} */ (null),
    sampler: /** @type {any} */ (null), placeholder: false });
/** @param {number} count */
export const blankBindings = count=>Array.from({ length: count }, blankBinding);

/**
 * The lists of what a frame's draws sample, as many of each length as a frame had of it. Each
 * draw's record kept a list of every length it had ever had, and went on making them for as long
 * as a game's draws changed places.
 */
export class BindingLists {
    /** @type {Kept<ReturnType<typeof blankBindings>>[]} */
    #byLength = [];

    /** A list of `count`, the frame's: the caller writes all of it. @param {number} count */
    take(count){
        while (this.#byLength.length <= count)
        {
            const length = this.#byLength.length;
            this.#byLength.push(new Kept(()=>blankBindings(length)));
        }
        return this.#byLength[count].take();
    }

    clear(){
        for (let length = 0; length < this.#byLength.length; length++)
        {
            this.#byLength[length].clear();
        }
    }
}

export class FrameCommands {
    /** The first `length` are the frame's. @type {any[]} */
    items = [];
    length = 0;
    #passes = new Kept(blankPass, emptyPass);
    #viewports = new Kept(blankViewport);
    #scissors = new Kept(blankScissor);
    #copies = new Kept(blankCopy, emptyBoth);
    #stretches = new Kept(blankStretch, emptyBoth);
    #uploads = new Kept(blankUpload, emptyUpload);

    /** @param {any} command */
    push(command){
        this.items[this.length++] = command;
    }

    /** The last one recorded, if any is. @returns {any} */
    get last(){
        return this.items[this.length - 1];
    }

    /** A pass, holding what an earlier frame's left but no surface: the caller writes it all. */
    pass(){
        const command = this.#passes.take();
        this.push(command);
        return command;
    }

    /**
     * A depth range whose MaxZ is at or below its MinZ draws as if MaxZ were MinZ + 0.001
     * (Wine's d3d9 test_viewport: MinZ = MaxZ = 0 draws at 0.001, MinZ 0.5 and MaxZ 0 at 0.501).
     * WebGPU would refuse a range whose top is under its bottom, and the frame with it.
     *
     * @param {{ x: number, y: number, width: number, height: number, minDepth: number,
     *     maxDepth: number }} from
     */
    viewport({ x, y, width, height, minDepth, maxDepth }){
        const command = this.#viewports.take();
        const { rect } = command;
        rect.x = x;
        rect.y = y;
        rect.width = width;
        rect.height = height;
        rect.minDepth = minDepth;
        rect.maxDepth = maxDepth > minDepth ? maxDepth : minDepth + 0.001;
        this.push(command);
    }

    /**
     * @param {number} x @param {number} y @param {number} width @param {number} height
     * @returns {{ x: number, y: number, width: number, height: number }}  the command's own
     */
    scissor(x, y, width, height){
        const command = this.#scissors.take();
        const { rect } = command;
        rect.x = x;
        rect.y = y;
        rect.width = width;
        rect.height = height;
        this.push(command);
        return rect;
    }

    /**
     * @param {any} source @param {number} left @param {number} top
     * @param {any} destination @param {number} x @param {number} y
     * @param {number} width @param {number} height
     */
    copy(source, left, top, destination, x, y, width, height){
        const command = this.#copies.take();
        command.source = source;
        command.destination = destination;
        command.sourceOrigin.x = left;
        command.sourceOrigin.y = top;
        command.destinationOrigin.x = x;
        command.destinationOrigin.y = y;
        command.width = width;
        command.height = height;
        this.push(command);
    }

    /**
     * @param {any} source @param {Edges} rect @param {any} destination @param {Edges} destRect
     * @param {boolean} linear @param {any} build
     */
    stretch(source, rect, destination, destRect, linear, build){
        const command = this.#stretches.take();
        command.source = source;
        command.destination = destination;
        copyEdges(command.rect, rect);
        copyEdges(command.destRect, destRect);
        command.linear = linear;
        command.build = build;
        command.pipeline = build.index;
        this.push(command);
    }

    /**
     * @param {any} surface @param {Upload} upload  copied
     * @param {import('../webgpu/internal/astc.js').BlockKind | undefined} blocks
     * @param {string} key  its texels' in the store
     */
    upload(surface, upload, blocks, key){
        const command = this.#uploads.take();
        command.surface = surface;
        command.format = upload.format;
        command.mipLevel = upload.mipLevel;
        command.width = upload.width;
        command.height = upload.height;
        command.layer = upload.layer ?? 0;
        command.x = upload.x ?? 0;
        command.y = upload.y ?? 0;
        command.depth = upload.depth ?? 0;
        command.blocks = blocks;
        command.key = key;
        this.push(command);
    }

    /** Emptied, holding none of what the frame's commands named. */
    clear(){
        // Not by its length: that gives the list's storage back, and a new one grew every frame.
        this.items.fill(null, 0, this.length);
        this.length = 0;
        this.#passes.clear();
        this.#viewports.clear();
        this.#scissors.clear();
        this.#copies.clear();
        this.#stretches.clear();
        this.#uploads.clear();
    }

    /** The frame's, in an array of their own. */
    list(){
        return this.items.slice(0, this.length);
    }
}
