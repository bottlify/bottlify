/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * kept-commands - a submit's commands, kept until everything they read is uploaded.
 *
 * Safari 26 loses a frame's draws when a buffer they read is written after they are encoded, though
 * before their submit. So the adapter gives its commands to this list, in the shape of an encoder,
 * and they are encoded in one go when the uploads of the submit have gone.
 *
 * Numbers lie in one typed array and objects in one list, both kept from a submit to the next: a
 * draw makes nothing for the collector.
 */

const COPY_TEXTURE = 1, COPY_BUFFER = 2, RESOLVE = 3, PASS = 4, END = 5, PIPELINE = 6, STENCIL = 7,
    VIEWPORT = 8, SCISSOR = 9, GROUP = 10, GROUP_AT = 11, VERTICES = 12, INDICES = 13, DRAW = 14,
    DRAW_INDEXED = 15, COUNT = 16, COUNT_END = 17, BLEND = 18,
    COPY_TEXELS = 19;

const DEPTH_FIELDS = /** @type {const} */ (['view', 'depthLoadOp', 'depthStoreOp', 'depthClearValue',
    'depthReadOnly', 'stencilLoadOp', 'stencilStoreOp', 'stencilClearValue', 'stencilReadOnly']);

/** A pass's descriptor of its own: the caller fills one again for every pass. */
class KeptDescriptor {
    constructor(){
        /** @type {string | undefined} */
        this.label = undefined;
        /** @type {any} */
        this.occlusionQuerySet = undefined;
        /** @type {any[]} */
        this.colorAttachments = [];
        /** @type {any} */
        this.depthStencilAttachment = undefined;
        this.colours = Array.from({ length: 4 }, ()=>({ view: /** @type {any} */ (null),
            loadOp: 'load', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }));
        /** @type {any} */
        this.depth = Object.fromEntries(DEPTH_FIELDS.map(name=>[name, undefined]));
    }

    /** @param {any} from */
    take(from){
        this.label = from.label;
        this.occlusionQuerySet = from.occlusionQuerySet;
        const colours = from.colorAttachments;
        this.colorAttachments.length = colours.length;
        for (let i = 0; i < colours.length; i++)
        {
            this.colorAttachments[i] = colours[i] ? this.colour(i, colours[i]) : null;
        }
        const depth = from.depthStencilAttachment;
        this.depthStencilAttachment = depth ? this.depth : undefined;
        if (depth)
        {
            for (let k = 0; k < DEPTH_FIELDS.length; k++)
            {
                const name = DEPTH_FIELDS[k];
                this.depth[name] = depth[name];
            }
        }
    }

    /** @param {number} i @param {any} from */
    colour(i, from){
        const to = this.colours[i];
        const { clearValue } = from;
        to.view = from.view;
        to.loadOp = from.loadOp;
        to.storeOp = from.storeOp;
        to.clearValue.r = clearValue?.r ?? 0;
        to.clearValue.g = clearValue?.g ?? 0;
        to.clearValue.b = clearValue?.b ?? 0;
        to.clearValue.a = clearValue?.a ?? 0;
        return to;
    }

    /** Nothing of the GPU's stays alive for a list that is empty. */
    clear(){
        this.occlusionQuerySet = undefined;
        this.depth.view = null;
        for (let k = 0; k < this.colours.length; k++)
        {
            this.colours[k].view = null;
        }
    }
}

/** One side of a copy, as `take` fills it. */
class KeptPlace {
    constructor(){
        /** @type {any} */
        this.texture = null;
        this.mipLevel = 0;
        this.origin = [0, 0, 0];
    }

    /** @param {{ texture: any, mipLevel?: number, origin?: number[] }} from */
    take({ texture, mipLevel = 0, origin }){
        this.texture = texture;
        this.mipLevel = mipLevel;
        for (let k = 0; k < 3; k++)
        {
            this.origin[k] = origin?.[k] ?? 0;
        }
        return this;
    }
}

/** What a kept copy to a texture is of: the caller fills its own descriptors again. */
class KeptCopy {
    constructor(){
        this.source = new KeptPlace();
        this.target = new KeptPlace();
        /** @type {any} */
        this.texels = { buffer: null, offset: 0, bytesPerRow: 0, rowsPerImage: 0 };
        this.size = [0, 0, 1];
    }

    /** @param {any} to @param {number[]} size */
    into(to, size){
        this.target.take(to);
        for (let k = 0; k < 3; k++)
        {
            this.size[k] = size[k] ?? 1;
        }
        return this;
    }

    clear(){
        this.source.texture = this.target.texture = this.texels.buffer = null;
    }
}

export class KeptCommands {
    /** @param {any} device */
    constructor(device){
        this.device = device;
        this.numbers = new Float64Array(4096);
        this.count = 0;
        /** @type {any[]} */
        this.objects = [];
        this.held = 0;
        /** @type {KeptDescriptor[]} */
        this.passes = [];
        this.opened = 0;
        /** @type {KeptCopy[]} */
        this.copies = [];
        this.copied = 0;
        this.offset = new Uint32Array(2);
        this.colour = { r: 0, g: 0, b: 0, a: 0 };
    }

    get empty(){
        return this.count === 0;
    }

    /** A command, with room for its numbers. @param {number} op */
    begin(op){
        if (this.count + 8 > this.numbers.length)
        {
            const wider = new Float64Array(this.numbers.length * 2);
            wider.set(this.numbers);
            this.numbers = wider;
        }
        this.numbers[this.count++] = op;
    }

    /** @param {any} object */
    hold(object){
        this.objects[this.held++] = object;
    }

    copy(){
        return this.copies[this.copied++] ??= new KeptCopy();
    }

    /** @param {any} from @param {any} to @param {any} size */
    copyTextureToTexture(from, to, size){
        this.begin(COPY_TEXTURE);
        this.copy().into(to, size).source.take(from);
    }

    /** @param {any} from @param {any} to @param {any} size */
    copyBufferToTexture(from, to, size){
        this.begin(COPY_TEXELS);
        const { texels } = this.copy().into(to, size);
        texels.buffer = from.buffer;
        texels.offset = from.offset;
        texels.bytesPerRow = from.bytesPerRow;
        texels.rowsPerImage = from.rowsPerImage;
    }

    /** @param {any} from @param {number} start @param {any} to @param {number} at
     * @param {number} bytes */
    copyBufferToBuffer(from, start, to, at, bytes){
        this.begin(COPY_BUFFER);
        this.hold(from);
        this.hold(to);
        this.numbers[this.count++] = start;
        this.numbers[this.count++] = at;
        this.numbers[this.count++] = bytes;
    }

    /** @param {any} set @param {number} first @param {number} count @param {any} to
     * @param {number} at */
    resolveQuerySet(set, first, count, to, at){
        this.begin(RESOLVE);
        this.hold(set);
        this.hold(to);
        this.numbers[this.count++] = first;
        this.numbers[this.count++] = count;
        this.numbers[this.count++] = at;
    }

    /** The pass is this list as well: one is open at a time. @param {any} descriptor */
    beginRenderPass(descriptor){
        this.begin(PASS);
        (this.passes[this.opened++] ??= new KeptDescriptor()).take(descriptor);
        return this;
    }

    end(){
        this.begin(END);
    }

    /** @param {any} pipeline */
    setPipeline(pipeline){
        this.begin(PIPELINE);
        this.hold(pipeline);
    }

    /** @param {number} value */
    setStencilReference(value){
        this.begin(STENCIL);
        this.numbers[this.count++] = value;
    }

    /** @param {{ r: number, g: number, b: number, a: number }} colour */
    setBlendConstant(colour){
        this.begin(BLEND);
        // Straight from its fields: a fraction given to a call is an object.
        this.numbers[this.count++] = colour.r;
        this.numbers[this.count++] = colour.g;
        this.numbers[this.count++] = colour.b;
        this.numbers[this.count++] = colour.a;
    }

    /** @param {number} x @param {number} y @param {number} width @param {number} height
     * @param {number} near @param {number} far */
    setViewport(x, y, width, height, near, far){
        this.begin(VIEWPORT);
        this.rectangle(x, y, width, height);
        this.numbers[this.count++] = near;
        this.numbers[this.count++] = far;
    }

    /** @param {number} x @param {number} y @param {number} width @param {number} height */
    setScissorRect(x, y, width, height){
        this.begin(SCISSOR);
        this.rectangle(x, y, width, height);
    }

    /** @param {number} x @param {number} y @param {number} width @param {number} height */
    rectangle(x, y, width, height){
        this.numbers[this.count++] = x;
        this.numbers[this.count++] = y;
        this.numbers[this.count++] = width;
        this.numbers[this.count++] = height;
    }

    /** @param {number} slot @param {any} group @param {Uint32Array} [offsets]  Of these `count`
     *     from `from` are taken now, two at the most.
     * @param {number} [from] @param {number} [count] */
    setBindGroup(slot, group, offsets, from = 0, count = 1){
        this.begin(offsets ? GROUP_AT : GROUP);
        this.hold(group);
        this.numbers[this.count++] = slot;
        if (offsets)
        {
            this.numbers[this.count++] = count;
            this.numbers[this.count++] = offsets[from];
            this.numbers[this.count++] = offsets[from + 1];
        }
    }

    /** @param {number} slot @param {any} buffer @param {number} at */
    setVertexBuffer(slot, buffer, at){
        this.begin(VERTICES);
        this.hold(buffer);
        this.numbers[this.count++] = slot;
        this.numbers[this.count++] = at;
    }

    /** @param {any} buffer @param {string} format @param {number} at */
    setIndexBuffer(buffer, format, at){
        this.begin(INDICES);
        this.hold(buffer);
        this.hold(format);
        this.numbers[this.count++] = at;
    }

    /** @param {number} vertices @param {number} instances @param {number} first
     * @param {number} firstInstance */
    draw(vertices, instances = 1, first = 0, firstInstance = 0){
        this.begin(DRAW);
        this.rectangle(vertices, instances, first, firstInstance);
    }

    /** @param {number} indices @param {number} instances @param {number} first
     * @param {number} base */
    drawIndexed(indices, instances = 1, first = 0, base = 0){
        this.begin(DRAW_INDEXED);
        this.rectangle(indices, instances, first, base);
    }

    /** @param {number} index */
    beginOcclusionQuery(index){
        this.begin(COUNT);
        this.numbers[this.count++] = index;
    }

    endOcclusionQuery(){
        this.begin(COUNT_END);
    }

    /**
     * The commands encoded in the order they were given, and the list empty again.
     *
     * @param {KeptCommands} before  Others, encoded ahead of them.
     */
    encode(before){
        try
        {
            const encoder = this.device.createCommandEncoder();
            before.replay(encoder);
            this.replay(encoder);
            return encoder.finish();
        }
        finally
        {
            before.clear();
            this.clear();
        }
    }

    clear(){
        this.objects.fill(null, 0, this.held);
        for (let i = 0; i < this.opened; i++)
        {
            this.passes[i].clear();
        }
        for (let i = 0; i < this.copied; i++)
        {
            this.copies[i].clear();
        }
        this.count = this.held = this.opened = this.copied = 0;
    }

    /** @param {any} encoder */
    replay(encoder){
        const { numbers: n, objects: o, offset } = this;
        let pass, copy, i = 0, k = 0, p = 0, c = 0;
        while (i < this.count)
        {
            switch (n[i++])
            {
                case COPY_TEXTURE:
                    copy = this.copies[c++];
                    encoder.copyTextureToTexture(copy.source, copy.target, copy.size);
                    break;
                case COPY_TEXELS:
                    copy = this.copies[c++];
                    encoder.copyBufferToTexture(copy.texels, copy.target, copy.size);
                    break;
                case COPY_BUFFER:
                    encoder.copyBufferToBuffer(o[k], n[i], o[k + 1], n[i + 1], n[i + 2]);
                    k += 2;
                    i += 3;
                    break;
                case RESOLVE:
                    encoder.resolveQuerySet(o[k], n[i], n[i + 1], o[k + 1], n[i + 2]);
                    k += 2;
                    i += 3;
                    break;
                case PASS:
                    pass = encoder.beginRenderPass(this.passes[p++]);
                    break;
                case END:
                    pass.end();
                    break;
                case PIPELINE:
                    pass.setPipeline(o[k++]);
                    break;
                case STENCIL:
                    pass.setStencilReference(n[i++]);
                    break;
                case BLEND:
                    this.colour.r = n[i];
                    this.colour.g = n[i + 1];
                    this.colour.b = n[i + 2];
                    this.colour.a = n[i + 3];
                    pass.setBlendConstant(this.colour);
                    i += 4;
                    break;
                case VIEWPORT:
                    pass.setViewport(n[i], n[i + 1], n[i + 2], n[i + 3], n[i + 4], n[i + 5]);
                    i += 6;
                    break;
                case SCISSOR:
                    pass.setScissorRect(n[i], n[i + 1], n[i + 2], n[i + 3]);
                    i += 4;
                    break;
                case GROUP:
                    pass.setBindGroup(n[i++], o[k++]);
                    break;
                case GROUP_AT:
                    offset[0] = n[i + 2];
                    offset[1] = n[i + 3];
                    pass.setBindGroup(n[i], o[k++], offset, 0, n[i + 1]);
                    i += 4;
                    break;
                case VERTICES:
                    pass.setVertexBuffer(n[i], o[k++], n[i + 1]);
                    i += 2;
                    break;
                case INDICES:
                    pass.setIndexBuffer(o[k], o[k + 1], n[i++]);
                    k += 2;
                    break;
                case DRAW:
                    pass.draw(n[i], n[i + 1], n[i + 2], n[i + 3]);
                    i += 4;
                    break;
                case DRAW_INDEXED:
                    pass.drawIndexed(n[i], n[i + 1], n[i + 2], n[i + 3]);
                    i += 4;
                    break;
                case COUNT:
                    pass.beginOcclusionQuery(n[i++]);
                    break;
                case COUNT_END:
                    pass.endOcclusionQuery();
                    break;
                default:
                    throw new Error(`Kept command ${n[i - 1]} at ${i - 1}`);
            }
        }
    }
}
