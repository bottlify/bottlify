/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The draws and clears a Direct3D 10 or 11 frame records, used again once the frame is over: a
 * draw is some thirty facts, its streams and its bindings, which made anew were three kilobytes
 * each. And the pass they open, one at a time.
 */

import { D3D10_CLEAR } from './constants.js';

/** What one stage of a draw binds, an entry for each binding of its layout in turn. */
export class BindingRun {
    /** What the backend is handed: as many of `#entries` as are bound now. @type {any[]} */
    list = [];
    /** @type {{ binding: number, resource: any }[]} */
    #entries = [];
    /**
     * Each entry's buffer, where it has bound one.
     *
     * @type {{ buffer: any, offset: number, size: number,
     *     dynamicOffset: number | undefined }[]}
     */
    #buffers = [];

    /** How many are put so far. */
    #count = 0;

    /**
     * Begins a draw's: `count` of them follow, and more may. The list is made that long at once,
     * as one cut and grown again is made again.
     *
     * @param {number} count
     */
    begin(count){
        if (this.list.length !== count)
        {
            this.list.length = count;
        }
        this.#count = 0;
    }

    /** Holds nothing that was bound. */
    clear(){
        for (let index = 0; index < this.list.length; index++)
        {
            this.#entries[index].resource = null;
            if (this.#buffers[index])
            {
                this.#buffers[index].buffer = null;
            }
        }
    }

    /** @param {number} binding @param {any} resource  a view, a sampler, or a range of a buffer */
    put(binding, resource){
        const entry = this.#entries[this.#count] ??= { binding: 0, resource: null };
        entry.binding = binding;
        entry.resource = resource;
        this.list[this.#count++] = entry;
    }

    /**
     * `bytes` of a buffer of the backend's, rounded up to what a binding may be.
     *
     * @param {number} binding @param {any} buffer @param {number} bytes @param {number} [offset]
     */
    putWhole(binding, buffer, bytes, offset = 0){
        this.putBuffer(binding, buffer.gpu, offset, Math.max(16, (bytes + 15) & ~15));
    }

    /** @param {number} binding @param {any} buffer @param {number} offset @param {number} size */
    putBuffer(binding, buffer, offset, size){
        const range = this.#rangeOf(buffer, offset, size);
        range.dynamicOffset = undefined;
        this.put(binding, range);
    }

    /**
     * What a shader declares of a constant buffer, from `at`: an offset given with the draw and no
     * part of the group, where the layout takes one.
     *
     * @param {import('./wgsl.js').BindGroupLayoutEntry} entry @param {any} buffer
     * @param {number} at
     */
    putConstants({ binding, buffer: layout }, buffer, at){
        const moves = layout?.hasDynamicOffset === true;
        const range = this.#rangeOf(buffer, moves ? 0 : at, layout?.minBindingSize ?? 16);
        range.dynamicOffset = moves ? at : undefined;
        this.put(binding, range);
    }

    /** @param {any} buffer @param {number} offset @param {number} size */
    #rangeOf(buffer, offset, size){
        const range = this.#buffers[this.#count] ??= { buffer: null, offset: 0, size: 0,
            dynamicOffset: undefined };
        range.buffer = buffer;
        range.offset = offset;
        range.size = size;
        return range;
    }
}

/** Numbers, each once: counted and not cut, so that a list used again is not made again. */
export class IdList {
    /** @type {number[]} */
    #ids = [];
    count = 0;

    /** @param {number} id */
    add(id){
        for (let index = 0; index < this.count; index++)
        {
            if (this.#ids[index] === id)
            {
                return;
            }
        }
        this.#ids[this.count++] = id;
    }

    /** @param {number} index */
    at(index){
        return this.#ids[index];
    }

    clear(){
        this.count = 0;
    }

    /** They as a list of its own. */
    all(){
        return this.#ids.slice(0, this.count);
    }
}

/**
 * A recording's commands: its room is kept from frame to frame, where an array emptied by its
 * length gives it back and grows again by the frame.
 */
export class CommandList {
    /** @type {any[]} */
    #commands = [];
    length = 0;

    /** @param {any} command */
    push(command){
        this.#commands[this.length++] = command;
    }

    /** @param {number} index  below `length` */
    at(index){
        return this.#commands[index];
    }

    /** @param {any} command */
    includes(command){
        for (let index = 0; index < this.length; index++)
        {
            if (this.#commands[index] === command)
            {
                return true;
            }
        }
        return false;
    }

    /** Leaves the first `length`, holding none of the rest. @param {number} length */
    cut(length){
        this.#commands.fill(null, length, this.length);
        this.length = length;
    }

    /** Emptied for another frame; the room of one far larger than this, a load's, goes. */
    clear(){
        if (this.#commands.length > 64 && this.#commands.length > this.length * 4)
        {
            this.#commands.length = this.length * 2;
        }
        this.cut(0);
    }

    /** They as an array of its own. */
    all(){
        return this.#commands.slice(0, this.length);
    }
}

/** The passes before a draw name no texture whose clear waits. @type {readonly number[]} */
const NO_IDS = Object.freeze([]);

/**
 * A compute pass before a draw: what its shader binds and what the pass itself does, group by
 * group, and how many thread groups it runs.
 */
export class DispatchRecord {
    kind = 'dispatch';
    ids = NO_IDS;
    /** What is lost where it is not run, as a sentence begins. */
    what = '';
    label = '';
    /** @type {any} */
    pipeline = null;
    /** The shader's own bindings, and the pass's. */
    own = new BindingRun();
    pass = new BindingRun();
    /** The first groups of its layout. @type {any[][]} */
    groups = [];
    grid = [1, 1, 1];

    /**
     * @param {string} label @param {string} what @param {any} pipeline
     * @param {boolean} shaded  whether its first group is a shader's of the program's
     * @param {number} [groups]  the thread groups, in one row
     */
    begin(label, what, pipeline, shaded, groups = 1){
        this.label = label;
        this.what = what;
        this.pipeline = pipeline;
        this.grid[0] = groups;
        const count = shaded ? 2 : 1;
        if (this.groups.length !== count)
        {
            this.groups.length = count;
        }
        this.groups[0] = this.own.list;
        this.groups[count - 1] = this.pass.list;
        return this;
    }

    clear(){
        this.pipeline = null;
        this.own.clear();
        this.pass.clear();
    }
}

export class DrawRecord {
    kind = 'draw';
    /** @type {Promise<any> | null} */
    pipeline = null;
    /** @type {any} */
    target = null;
    /** @type {any[]} */
    targets = [];
    /** @type {any} */
    depth = null;
    /** What each stage binds, in the order of the pipeline's layouts. @type {(any[] | null)[]} */
    groups = [];
    vertexStage = new BindingRun();
    pixelStage = new BindingRun();
    /** What a draw of what a geometry shader made reads it from. */
    madeStage = new BindingRun();
    /** The textures it reads, by their backing's id. */
    reads = new IdList();
    /** @type {({ gpu: any, offset: number, stride: number } | null)[]} */
    vertexBuffers = [];
    /** @type {{ gpu: any, offset: number, stride: number }[]} */
    #streams = [];
    /** One slot past the last with a stream. */
    #bound = 0;
    /** @type {{ gpu: any, format: string, offset: number } | null} */
    indexBuffer = null;
    #index = { gpu: /** @type {any} */ (null), format: '', offset: 0 };
    /** @type {any} */
    layout = null;
    viewport = { x: 0, y: 0, width: 0, height: 0, minDepth: 0, maxDepth: 1 };
    /** @type {{ x: number, y: number, width: number, height: number } | null} */
    scissor = null;
    #box = { x: 0, y: 0, width: 0, height: 0 };
    /** @type {any} */
    topology = null;
    vertexCount = 0;
    startVertex = 0;
    instanceCount = 1;
    startInstance = 0;
    stencilRef = 0;
    blendFactor = [0, 0, 0, 0];
    /** @type {any[] | null} */
    occlusion = null;
    /** @type {number | null} */
    indexCount = null;
    startIndex = 0;
    baseVertex = 0;
    /** @type {{ gpu: any, offset: number } | null} */
    indirect = null;
    #arguments = { gpu: /** @type {any} */ (null), offset: 0 };

    /**
     * @param {number} slot @param {any} gpu  null where the slot has none
     * @param {number} offset @param {number} stride
     */
    stream(slot, gpu, offset, stride){
        if (!gpu)
        {
            this.vertexBuffers[slot] = null;
            return;
        }
        this.#bound = Math.max(this.#bound, slot + 1);
        const stream = this.#streams[slot] ??= { gpu: null, offset: 0, stride: 0 };
        stream.gpu = gpu;
        stream.offset = offset;
        stream.stride = stride;
        this.vertexBuffers[slot] = stream;
    }

    /** @param {any} gpu @param {string} format @param {number} offset */
    indices(gpu, format, offset){
        const index = this.#index;
        index.gpu = gpu;
        index.format = format;
        index.offset = offset;
        this.indexBuffer = index;
    }

    /** Its counts are the GPU's, in `gpu` at `offset`. @param {any} gpu @param {number} offset */
    counted(gpu, offset){
        this.#arguments.gpu = gpu;
        this.#arguments.offset = offset;
        this.indirect = this.#arguments;
    }

    /** @param {number} left @param {number} top @param {number} right @param {number} bottom */
    cut(left, top, right, bottom){
        const box = this.#box;
        box.x = left;
        box.y = top;
        box.width = right - left;
        box.height = bottom - top;
        this.scissor = box;
    }

    /** Its colour targets, by slot. @param {readonly any[]} drawn */
    into(drawn){
        if (this.targets.length !== drawn.length)
        {
            this.targets.length = drawn.length;
        }
        for (let slot = 0; slot < drawn.length; slot++)
        {
            this.targets[slot] = drawn[slot];
        }
    }

    /**
     * What its stages bind, and past them what a tessellator's or a geometry shader's draw does.
     *
     * @param {any[] | null} [tessellated] @param {any[] | null} [geometry]
     */
    bind(tessellated = null, geometry = null){
        const { groups } = this;
        const count = 2 + (tessellated ? 1 : 0) + (geometry ? 1 : 0);
        if (groups.length !== count)
        {
            groups.length = count;
        }
        groups[0] = this.vertexStage.list;
        groups[1] = this.pixelStage.list;
        if (tessellated)
        {
            groups[2] = tessellated;
        }
        if (geometry)
        {
            groups[groups.length - 1] = geometry;
        }
    }

    /** Holds nothing of the frame it was in: neither the GPU's objects nor the program's. */
    clear(){
        this.pipeline = this.target = this.depth = this.layout = this.topology = null;
        this.indexBuffer = this.scissor = this.occlusion = this.indirect = null;
        this.#index.gpu = this.#arguments.gpu = null;
        // A slot at a time and not cut: a list cut and grown again is made again.
        for (let slot = 0; slot < this.#bound; slot++)
        {
            this.vertexBuffers[slot] = null;
            if (this.#streams[slot])
            {
                this.#streams[slot].gpu = null;
            }
        }
        this.#bound = 0;
        for (let slot = 0; slot < this.targets.length; slot++)
        {
            this.targets[slot] = null;
        }
        // The first two are lists of its own.
        for (let index = 2; index < this.groups.length; index++)
        {
            this.groups[index] = null;
        }
        this.reads.clear();
        this.vertexStage.clear();
        this.pixelStage.clear();
        this.madeStage.clear();
    }
}

/** A clear of a colour target. */
export class ClearRecord {
    kind = 'clear';
    /** @type {any} */
    target = null;
    color = [0, 0, 0, 0];

    clear(){
        this.target = null;
    }
}

/** A clear of a depth target, or of a half of it. */
export class DepthClearRecord {
    kind = 'clearDepth';
    /** @type {any} */
    target = null;
    flags = 0;
    // A fraction from the start, so that the field holds the number and not an object of it.
    depth = 0.5;
    stencil = 0;

    /**
     * @param {any} target @param {number} flags @param {number} depth @param {number} stencil
     */
    of(target, flags, depth, stencil){
        this.target = target;
        this.flags = flags;
        this.depth = depth;
        this.stencil = stencil;
        return this;
    }

    clear(){
        this.target = null;
    }
}

/** The frames a record lies unused before it goes. */
const IDLE_FRAMES = 16;

/**
 * The records of one kind nobody holds. What was not taken in `IDLE_FRAMES` frames goes: a load's
 * five thousand draws are not held for the scene after it, and the frames a program has under way
 * at once, however many, each find theirs.
 *
 * @template {{ clear: () => void }} T
 */
class Spares {
    /** @type {T[]} */
    #free = [];
    /** How many of the list there are: one popped and pushed gives its room back and grows. */
    #count = 0;
    /** The fewest that lay here since the last went, and the frames since. */
    #idle = 0;
    #frames = 0;

    take(){
        if (this.#count === 0)
        {
            this.#idle = 0;
            return undefined;
        }
        const record = this.#free[--this.#count];
        /** @type {any[]} */ (this.#free)[this.#count] = null;
        this.#idle = Math.min(this.#idle, this.#count);
        return record;
    }

    /** @param {T} record */
    give(record){
        record.clear();
        this.#free[this.#count++] = record;
    }

    /** A frame is over. */
    settle(){
        if (++this.#frames < IDLE_FRAMES)
        {
            return;
        }
        // The oldest go: the frame's own lie at the end.
        if (this.#idle > 0)
        {
            this.#free.splice(0, this.#idle);
            this.#count -= this.#idle;
        }
        this.#idle = this.#count;
        this.#frames = 0;
    }
}

export class DrawRecords {
    /** @type {Spares<DrawRecord>} */
    #draws = new Spares();
    /** @type {Spares<ClearRecord>} */
    #clears = new Spares();
    /** @type {Spares<DepthClearRecord>} */
    #depthClears = new Spares();
    /** @type {Spares<DispatchRecord>} */
    #dispatches = new Spares();

    take(){
        return this.#draws.take() ?? new DrawRecord();
    }

    takeClear(){
        return this.#clears.take() ?? new ClearRecord();
    }

    takeDepthClear(){
        return this.#depthClears.take() ?? new DepthClearRecord();
    }

    takeDispatch(){
        return this.#dispatches.take() ?? new DispatchRecord();
    }

    /**
     * What was submitted and nobody reads any more: its draws and clears go to the next.
     *
     * @param {CommandList | readonly any[]} commands
     * @param {boolean} [shown]  whether a frame ended with it
     */
    give(commands, shown = true){
        // The first draw last, so that it is taken first: a frame like the one before finds each
        // record's lists as long as it needs them.
        for (let index = commands.length - 1; index >= 0; index--)
        {
            const command = commands.at(index);
            if (command instanceof DrawRecord)
            {
                this.#draws.give(command);
            }
            else if (command instanceof ClearRecord)
            {
                this.#clears.give(command);
            }
            else if (command instanceof DepthClearRecord)
            {
                this.#depthClears.give(command);
            }
            else if (command instanceof DispatchRecord)
            {
                this.#dispatches.give(command);
            }
        }
        if (shown)
        {
            this.#draws.settle();
            this.#clears.settle();
            this.#depthClears.settle();
            this.#dispatches.settle();
        }
    }
}

/** What a pass is opened with, filled again for each: the backend reads it and keeps none of it. */
export class PassRequest {
    /** The surfaces by slot, null for a slot with none. @type {any[]} */
    targets = [];
    /** What each is cleared to, null where it is loaded. @type {any[]} */
    clearValues = [];
    /** @type {any} */
    depthTarget = undefined;
    /** @type {any} */
    depthStencilAttachment = undefined;
    occlusion = false;
    /** @type {{ r: number, g: number, b: number, a: number }[]} */
    #colors = [];
    #attachment = {
        /** @type {any} */
        view: null,
        /** @type {boolean | undefined} */
        depthReadOnly: undefined,
        /** @type {string | undefined} */
        depthLoadOp: undefined,
        /** @type {string | undefined} */
        depthStoreOp: undefined,
        // A fraction from the start, so that the field holds the number and not an object of it.
        depthClearValue: 0.5,
        /** @type {boolean | undefined} */
        stencilReadOnly: undefined,
        /** @type {string | undefined} */
        stencilLoadOp: undefined,
        /** @type {string | undefined} */
        stencilStoreOp: undefined,
        /** @type {number | undefined} */
        stencilClearValue: undefined,
    };

    /** @param {number} count  its slots @param {boolean} occlusion */
    begin(count, occlusion){
        if (this.targets.length !== count)
        {
            this.targets.length = this.clearValues.length = count;
        }
        this.occlusion = occlusion;
        this.depthTarget = this.depthStencilAttachment = undefined;
    }

    /** @param {number} slot @param {any} surface @param {number[] | null} color */
    put(slot, surface, color){
        this.targets[slot] = surface;
        this.clearValues[slot] = null;
        if (color)
        {
            const value = this.#colors[slot] ??= { r: 0, g: 0, b: 0, a: 0 };
            value.r = color[0];
            value.g = color[1];
            value.b = color[2];
            value.a = color[3];
            this.clearValues[slot] = value;
        }
    }

    /**
     * Its depth buffer. An aspect that is read-only is attached as one, which WebGPU gives no load
     * or store; one no clear waits for is loaded.
     *
     * @param {any} surface @param {boolean} stencil  whether its format has one
     * @param {boolean} readDepth @param {boolean} readStencil  which are read-only
     * @param {{ flags: number, depth: number, stencil: number } | null} clear  the one that waits
     */
    depth(surface, stencil, readDepth, readStencil, clear){
        const attachment = this.#attachment;
        const clearsDepth = clear !== null && (clear.flags & D3D10_CLEAR.DEPTH) !== 0;
        const clearsStencil = clear !== null && (clear.flags & D3D10_CLEAR.STENCIL) !== 0;
        attachment.view = surface.view;
        attachment.depthReadOnly = readDepth ? true : undefined;
        attachment.depthLoadOp = readDepth ? undefined : clearsDepth ? 'clear' : 'load';
        attachment.depthStoreOp = readDepth ? undefined : 'store';
        attachment.depthClearValue = clearsDepth ? clear.depth : 1;
        const written = stencil && !readStencil;
        attachment.stencilReadOnly = stencil && readStencil ? true : undefined;
        attachment.stencilLoadOp = !written ? undefined : clearsStencil ? 'clear' : 'load';
        attachment.stencilStoreOp = written ? 'store' : undefined;
        attachment.stencilClearValue = !written ? undefined : clearsStencil ? clear.stencil : 0;
        this.depthTarget = surface;
        this.depthStencilAttachment = attachment;
    }

    /** Holds nothing of the pass opened. */
    clear(){
        this.targets.fill(null);
        this.clearValues.fill(null);
        this.#attachment.view = null;
        this.depthTarget = this.depthStencilAttachment = undefined;
    }
}

/**
 * The clears that wait for a pass on their target, by its key: a handful, looked through one by
 * one. A Map emptied and filled at every pass made its table anew each time.
 */
export class WaitingClears {
    /** @type {any[]} */
    #clears = [];
    /** Its own of a depth target: one waits past the frame it is of. @type {Spares<any>} */
    #depths = new Spares();
    count = 0;

    /** @param {string} key */
    #find(key){
        for (let index = 0; index < this.count; index++)
        {
            if (this.#clears[index].target.key === key)
            {
                return index;
            }
        }
        return -1;
    }

    /** @param {number} index @returns {any} undefined past the last */
    at(index){
        return index < this.count ? this.#clears[index] : undefined;
    }

    /** @param {string} key @returns {any} */
    get(key){
        const index = this.#find(key);
        return index < 0 ? undefined : this.#clears[index];
    }

    /** Waits, in place of one on the same target. @param {any} clear */
    set(clear){
        const index = this.#find(clear.target.key);
        this.#clears[index < 0 ? this.count++ : index] = clear;
    }

    /**
     * A clear of a depth target waits. Two of one half each add up; a later one of a half
     * replaces the earlier value of that half.
     *
     * @param {DepthClearRecord} clear  copied
     */
    setDepth({ target, flags, depth, stencil }){
        const waiting = this.get(target.key) ?? (this.#depths.take() ?? new DepthClearRecord())
            .of(target, 0, 1, 0);
        this.set(waiting.of(target, waiting.flags | flags,
            flags & D3D10_CLEAR.DEPTH ? depth : waiting.depth,
            flags & D3D10_CLEAR.STENCIL ? stencil : waiting.stencil));
    }

    /** The clear taken off is read before the next waits. @param {string} key */
    delete(key){
        const index = this.#find(key);
        if (index >= 0)
        {
            const clear = this.#clears[index];
            if (clear instanceof DepthClearRecord)
            {
                this.#depths.give(clear);
            }
            this.#clears.copyWithin(index, index + 1, this.count);
            this.#clears[--this.count] = null;
        }
    }
}
