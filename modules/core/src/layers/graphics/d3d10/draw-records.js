/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The draws a Direct3D 10 or 11 frame records, used again once the frame is over: a draw is some
 * thirty facts, its streams and its bindings, which made anew were three kilobytes each.
 */

/** What one stage of a draw binds, an entry for each binding of its layout in turn. */
export class BindingRun {
    /** What the backend is handed: as many of `#entries` as are bound now. @type {any[]} */
    list = [];
    /** @type {{ binding: number, resource: any }[]} */
    #entries = [];
    /**
     * Each entry's buffer, where it has bound one.
     *
     * @type {{ buffer: any, offset: number, size: number }[]}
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

    /** @param {number} binding @param {any} buffer @param {number} offset @param {number} size */
    putBuffer(binding, buffer, offset, size){
        const range = this.#buffers[this.#count] ??= { buffer: null, offset: 0, size: 0 };
        range.buffer = buffer;
        range.offset = offset;
        range.size = size;
        this.put(binding, range);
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
        this.#index.gpu = null;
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
    }
}

export class DrawRecords {
    /** @type {DrawRecord[]} */
    #free = [];
    /** The draws of the frame given back before. */
    #before = 0;

    take(){
        return this.#free.pop() ?? new DrawRecord();
    }

    /**
     * A frame nobody reads any more: its draws go to the next. No more are kept than the larger
     * of the last two had: a frame of a load's five thousand is not held for the scene after it.
     *
     * @param {readonly any[]} commands
     */
    give(commands){
        let draws = 0;
        // The first draw last, so that it is taken first: a frame like the one before finds each
        // record's lists as long as it needs them.
        for (let index = commands.length - 1; index >= 0; index--)
        {
            const command = commands[index];
            if (command instanceof DrawRecord)
            {
                command.clear();
                this.#free.push(command);
                draws++;
            }
        }
        const most = Math.max(draws, this.#before);
        if (this.#free.length > most)
        {
            // The oldest go: the frame's own lie at the end.
            this.#free.splice(0, this.#free.length - most);
        }
        this.#before = draws;
    }
}
