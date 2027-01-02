/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Pipelines a draw needs and the GPU has not: asked for all at once, as a driver compiles several
 * side by side, while the renderer goes on. It is handed a stand-in, and from the first submit that
 * draws with one everything for the GPU's queue is kept in its order, until what it waits for is
 * made: no draw is left out and none goes before another.
 * cold: whole, but for a look whether anything is kept at each call for the queue.
 */

const MAP_READ = 1, MAP_WRITE = 2, COPY_SRC = 4;
/** Bytes written behind a submit that waits: past it the program waits too (`room`). */
const MOST_BYTES = 64 << 20;
/** An answer later than this is not waited for: an engine may never give it. */
const LATE_MS = 10_000;
/** A buffer such bytes lie in, and the start of one's: a row of texels is to lie at 256. */
const PIECE = 1 << 20, ALIGNED = 256;
const NOTHING_ASKED = Object.freeze({});
const DESTROY = Symbol('destroy'), MAP = Symbol('mapAsync');

/** A pipeline on its way: what a renderer draws with till `made` is there.
 * @typedef {{ made: any, asked: any, ready: (made: any, before: any) => void }} StandIn */
/** What is kept for the queue: what it waits for, and how it is done, `run` with `of`.
 * @typedef {{ needs: Set<StandIn> | null, run: ((of: any) => void) | null, of: any,
 *     copy: Copy | null }} Kept */
/** A write kept: its bytes' buffer, how many, and the command that puts them where they go.
 * @typedef {{ piece: Piece, bytes: number, into: (encoder: any, from: any) => void }} Copy */
/** @typedef {{ buffer: any, bytes: Uint8Array, used: number, writes: number }} Piece */

/** @param {any} place  a side of a copy, whose maker fills it again */
const placeOf = place=>({ ...place,
    ...place.origin ? { origin: sizeOf(place.origin) } : {} });
/** @param {any} size  a list or an object, as a place and a colour may be */
const sizeOf = size=>(size?.slice ? size.slice() : typeof size === 'object' ? { ...size } : size);
/** @param {any} one  an attachment, by its fields: it may be of a class of its maker's */
const attached = one=>one && { view: one.view, resolveTarget: one.resolveTarget,
    depthSlice: one.depthSlice, loadOp: one.loadOp, storeOp: one.storeOp,
    clearValue: sizeOf(one.clearValue) };
/** @param {any} one */
const depthOf = one=>one && { view: one.view, depthLoadOp: one.depthLoadOp,
    depthStoreOp: one.depthStoreOp, depthClearValue: one.depthClearValue,
    depthReadOnly: one.depthReadOnly, stencilLoadOp: one.stencilLoadOp,
    stencilStoreOp: one.stencilStoreOp, stencilClearValue: one.stencilClearValue,
    stencilReadOnly: one.stencilReadOnly };
/** How a call's arguments are kept, where its caller writes them over.
 * @type {Record<string, (...args: any[]) => any[]>} */
const KEEPS = {
    beginRenderPass: pass=>[{ label: pass.label, occlusionQuerySet: pass.occlusionQuerySet,
        timestampWrites: pass.timestampWrites,
        colorAttachments: Array.from(pass.colorAttachments, attached),
        depthStencilAttachment: depthOf(pass.depthStencilAttachment) ?? undefined }],
    setBindGroup: (slot, group, offsets, from = 0, count = offsets?.length)=>(offsets
        ? [slot, group, Uint32Array.from(offsets.slice(from, from + count)), 0, count]
        : [slot, group]),
    setBlendConstant: colour=>[sizeOf(colour)],
    copyBufferToTexture: (from, to, size)=>[placeOf(from), placeOf(to), sizeOf(size)],
    copyTextureToBuffer: (from, to, size)=>[placeOf(from), placeOf(to), sizeOf(size)],
    copyTextureToTexture: (from, to, size)=>[placeOf(from), placeOf(to), sizeOf(size)],
};
const PASSES = ['beginRenderPass', 'beginComputePass'];
const ON_ENCODER = [...PASSES, 'copyBufferToBuffer', 'copyBufferToTexture', 'copyTextureToBuffer',
    'copyTextureToTexture', 'clearBuffer', 'resolveQuerySet'];
const IN_PASS = ['end', 'setPipeline', 'setBindGroup', 'setVertexBuffer', 'setIndexBuffer',
    'setViewport', 'setScissorRect', 'setBlendConstant', 'setStencilReference', 'draw',
    'drawIndexed', 'drawIndirect', 'drawIndexedIndirect', 'beginOcclusionQuery',
    'endOcclusionQuery', 'executeBundles', 'dispatchWorkgroups', 'dispatchWorkgroupsIndirect'];

/** Commands encoded while a pipeline of theirs may be on its way, in the shape of an encoder, of
 * its pass and of what it finishes: one pass is open at a time. */
class KeptEncoder {
    /** @param {any} descriptor */
    constructor(descriptor){
        this.descriptor = descriptor;
        /** @type {any} */
        this.finished = undefined;
        /** @type {{ name: string, args: any[] }[]} */
        this.calls = [];
        /** @type {Set<StandIn>} */
        this.needs = new Set();
    }

    /** @param {any} descriptor */
    finish(descriptor){
        this.finished = descriptor;
        return this;
    }

    /** @param {any} device */
    encode(device){
        const encoder = device.createCommandEncoder(this.descriptor);
        let on = encoder;
        for (const { name, args } of this.calls)
        {
            if (PASSES.includes(name))
            {
                on = encoder[name](...args);
                continue;
            }
            on[name](...name === 'setPipeline' ? [args[0].made ?? args[0]] : args);
            on = name === 'end' ? encoder : on;
        }
        return encoder.finish(this.finished);
    }
}
/** A call of it, kept with what it was given. @param {string} name */
const keptCall = name=>{
    const keeps = KEEPS[name] ?? ((/** @type {any[]} */ ...args)=>args);
    /** @type {any} */ (KeptEncoder.prototype)[name] = /** @this {KeptEncoder} */ function(
        /** @type {any[]} */ ...args)
    {
        this.calls.push({ name, args: keeps(...args) });
        name === 'setPipeline' && args[0].made === null && this.needs.add(args[0]);
        return PASSES.includes(name) ? this : undefined;
    };
};
[...ON_ENCODER, ...IN_PASS].forEach(keptCall);

/**
 * A pipeline for draws a renderer keeps in lists and encodes later: where a stand-in is had for it,
 * the one that comes takes its place in what is answered and in the lists.
 *
 * @param {any} device @param {{ objects: any[], held: number }[]} lists @param {any} asked
 * @returns {{ pipeline: any }}
 */
export function pipelineSoon(device, lists, asked){
    const item = { pipeline: /** @type {any} */ (null) };
    const swap = (/** @type {any} */ made, /** @type {any} */ standIn)=>{
        made.shade = standIn.shade;
        item.pipeline = made;
        for (const { objects, held } of lists)
        {
            for (let k = 0; k < held; k++)
            {
                objects[k] === standIn && (objects[k] = made);
            }
        }
    };
    item.pipeline = device.createRenderPipelineSoon?.(asked, swap)
        ?? device.createRenderPipeline(asked);
    return item;
}

/** Whether an encoder may be told to draw with a stand-in: the device's own may not.
 * @param {any} encoder */
export const takesStandIn = encoder=>encoder instanceof KeptEncoder;

/** @param {StandIn} one */
const stillWaits = one=>one.made === null;
/** Rows of blocks in a height of texels. @param {any} texture @param {number} height */
const rowsOf = (texture, height)=>(/^(bc|etc|eac)/.test(texture.format ?? '')
    ? Math.ceil(height / 4) : height);

/**
 * @param {any} device  asked through this from now on
 * @param {{ soon?: (asked: any) => any, most?: number, lateMs?: number, now?: () => number,
 *     failed?: (why: unknown) => void }} [options]  `soon`: a pipeline that is ready, or the
 *     promise of one; `failed`: told of a kept call that threw, its caller having gone on
 */
export function latePipelines(device, options = NOTHING_ASKED){
    const { most = MOST_BYTES, lateMs = LATE_MS, now = ()=>performance.now() } = options;
    /** Let go of at the end: a canvas keeps the device, and these with it, past the run. */
    let failed = options.failed ?? null;
    const { queue } = device;
    /** The device's own ways. */
    const own = { createCommandEncoder: device.createCommandEncoder.bind(device),
        createBuffer: device.createBuffer.bind(device), submit: queue.submit.bind(queue) };
    const makeNow = device.createRenderPipeline.bind(device);
    let soon = options.soon ?? device.createRenderPipelineAsync.bind(device);
    /** @type {Set<StandIn>} */
    const waiting = new Set();
    /** In the order they came. Not empty: all that comes for the queue goes behind them.
     * @type {Kept[]} */
    let kept = [];
    /** What is kept is being done: what it does goes straight to the queue. */
    let doing = false;
    /** @type {Piece | null} */
    let piece = null;
    let bytesKept = 0;
    /** Who waits for room. @type {{ come: Promise<void>, go: () => void } | null} */
    let full = null;
    let since = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    /** Pipelines that came late; how often, how long in all and at the longest something was kept
     * for them; the most bytes written meanwhile, the read-backs among it, and the pipelines not
     * waited for to the end. */
    const figures = { late: 0, kept: 0, keptMs: 0, longestMs: 0, mostBytes: 0, reads: 0,
        settled: 0 };

    const behind = ()=>kept.length > 0 && !doing;
    /** @param {Partial<Kept>} one */
    const keep = one=>{
        if (kept.length === 0)
        {
            since = now();
            figures.kept++;
        }
        kept.push({ needs: null, run: null, of: undefined, copy: null, ...one });
    };
    /** @param {(of: any) => void} run @param {any} [of] */
    const inOrder = (run, of)=>(behind() ? keep({ run, of }) : run(of));
    /** @param {any[]} list */
    const encoded = list=>list.map(one=>(one instanceof KeptEncoder ? one.encode(
        { createCommandEncoder: own.createCommandEncoder }) : one));

    /** @param {number} bytes @returns {{ into: Piece, at: number, room: Uint8Array }} */
    const roomFor = bytes=>{
        if (piece === null || piece.used + bytes > piece.bytes.length)
        {
            const size = Math.max(PIECE, Math.ceil(bytes / 4) * 4);
            const buffer = own.createBuffer({ label: 'late writes', size, usage: COPY_SRC,
                mappedAtCreation: true });
            piece = { buffer, bytes: new Uint8Array(buffer.getMappedRange()), used: 0, writes: 0 };
        }
        const into = piece, at = into.used;
        into.used = Math.ceil((at + bytes) / ALIGNED) * ALIGNED;
        into.writes++;
        bytesKept += bytes;
        figures.mostBytes = Math.max(figures.mostBytes, bytesKept);
        return { into, at, room: into.bytes.subarray(at, at + bytes) };
    };
    /** The writes one after another go in commands of one submit. @type {any} */
    let copier = null;
    /** And what they lay in goes after it. @type {any[]} */
    const gone = [];
    const copied = ()=>{
        copier && own.submit([copier.finish()]);
        copier = null;
        gone.forEach(one=>one.destroy());
        gone.length = 0;
    };
    /** Does what is kept, as far as the first submit that still waits. */
    const go = ()=>{
        if (doing)
        {
            return;
        }
        doing = true;
        let at = 0;
        for (; at < kept.length; at++)
        {
            const { needs, run, of, copy } = kept[at];
            if (needs && [...needs].some(stillWaits))
            {
                break;
            }
            try
            {
                if (copy)
                {
                    const { piece: from } = copy;
                    if (from === piece || from.bytes.length > 0)
                    {
                        piece = from === piece ? null : piece;
                        from.bytes = new Uint8Array(0);
                        from.buffer.unmap();
                    }
                    copier ??= own.createCommandEncoder({ label: 'late writes' });
                    copy.into(copier, from.buffer);
                    --from.writes === 0 && gone.push(from.buffer);
                    bytesKept -= copy.bytes;
                }
                else
                {
                    copied();
                    run?.(of);
                }
            }
            catch (e){
                failed?.(e);
            }
        }
        copied();
        kept = kept.slice(at);
        if (at > 0 && kept.length === 0)
        {
            const ms = now() - since;
            figures.keptMs += ms;
            figures.longestMs = Math.max(figures.longestMs, ms);
        }
        doing = false;
        if (full && bytesKept <= most)
        {
            full.go();
            full = null;
        }
    };
    /** @param {StandIn} one @param {any} made  null for one refused: asked for again, it says why */
    const come = (one, made)=>{
        if (one.made !== null)
        {
            return;
        }
        one.made = made ?? makeNow(one.asked);
        waiting.delete(one);
        if (waiting.size === 0 && timer !== null)
        {
            clearTimeout(timer);
            timer = null;
        }
        one.ready(one.made, one);
    };
    /** Nothing is waited for: what is not made yet is made now, and all that is kept goes. */
    const settle = ()=>{
        figures.settled += waiting.size;
        for (const one of [...waiting])
        {
            come(one, null);
        }
        go();
    };

    /**
     * A pipeline for draws not encoded yet: it, or a stand-in until `ready` is given it. An encoder
     * made before it was asked for is the device's own, and takes no stand-in.
     *
     * @param {any} asked @param {(made: any, before: any) => void} ready
     */
    device.createRenderPipelineSoon = (asked, ready)=>{
        const answer = soon(asked);
        if (!(answer instanceof Promise))
        {
            return answer;
        }
        figures.late++;
        /** @type {StandIn} */
        const one = { made: null, asked, ready };
        waiting.add(one);
        if (timer === null)
        {
            timer = setTimeout(()=>{
                timer = null;
                settle();
            }, lateMs);
            /** @type {any} */ (timer).unref?.();
        }
        answer.then(made=>{
            come(one, made);
            go();
        }, ()=>{
            come(one, null);
            go();
        });
        return one;
    };
    device.createCommandEncoder = (/** @type {any} */ descriptor)=>(
        waiting.size > 0 || behind() ? new KeptEncoder(descriptor)
            : own.createCommandEncoder(descriptor));
    /** @param {any} made  destroyed once what is kept before has gone: that may read it */
    const destroyedInOrder = made=>{
        if (made.destroy)
        {
            made[DESTROY] = made.destroy;
            made.destroy = destroyed;
        }
        return made;
    };
    /** @param {any} made */
    const destroyNow = made=>made[DESTROY]();
    /** @this {any} */
    function destroyed(){
        inOrder(destroyNow, this);
    }
    /** @this {any} @param {any[]} args */
    function mapped(...args){
        return behind() ? mappedLater(this, args) : this[MAP](...args);
    }
    /** What a promise of the device's is asked for later. @param {() => Promise<any>} ask */
    const answered = ask=>new Promise((resolve, reject)=>keep({
        run: ()=>void ask().then(resolve, reject) }));
    /** @param {any} buffer @param {any[]} args */
    const mappedLater = (buffer, args)=>{
        figures.reads++;
        return answered(()=>buffer[MAP](...args));
    };
    device.createBuffer = (/** @type {any} */ descriptor)=>{
        const buffer = destroyedInOrder(own.createBuffer(descriptor));
        if ((descriptor.usage & (MAP_READ | MAP_WRITE)) !== 0)
        {
            buffer[MAP] = buffer.mapAsync;
            buffer.mapAsync = mapped;
        }
        return buffer;
    };
    for (const name of ['createTexture', 'createQuerySet'])
    {
        const create = device[name]?.bind(device);
        if (create)
        {
            device[name] = (/** @type {any} */ descriptor)=>destroyedInOrder(create(descriptor));
        }
    }
    const submitted = (/** @type {any[]} */ list)=>own.submit(encoded(list));
    queue.submit = (/** @type {any[]} */ list)=>{
        /** @type {Set<StandIn> | null} */
        let needs = null;
        let ours = false;
        for (let k = 0; k < list.length; k++)
        {
            if (list[k] instanceof KeptEncoder)
            {
                ours = true;
                for (const one of list[k].needs)
                {
                    one.made === null && (needs ??= new Set()).add(one);
                }
            }
        }
        if (needs === null && !behind())
        {
            ours ? submitted(list) : own.submit(list);
            return;
        }
        keep({ needs, run: submitted, of: list.slice() });
    };
    const writeBuffer = queue.writeBuffer.bind(queue);
    queue.writeBuffer = (/** @type {any} */ buffer, /** @type {number} */ at,
        /** @type {any} */ data, /** @type {number} */ from = 0,
        /** @type {number | undefined} */ count = undefined)=>
        (behind() ? writeLater : writeBuffer)(buffer, at, data, from, count);
    const writeLater = (/** @type {any} */ buffer, /** @type {number} */ at,
        /** @type {any} */ data, /** @type {number} */ from, /** @type {number | undefined} */ count)=>
    {
        const unit = data.BYTES_PER_ELEMENT ?? 1;
        const length = count === undefined ? data.byteLength - from * unit : count * unit;
        const { into, at: lies, room } = roomFor(length);
        room.set(new Uint8Array(data.buffer ?? data, (data.byteOffset ?? 0) + from * unit, length));
        keep({ copy: { piece: into, bytes: length, into: (encoder, held)=>
            encoder.copyBufferToBuffer(held, lies, buffer, at, length) } });
    };
    const writeTexture = queue.writeTexture?.bind(queue);
    queue.writeTexture = (/** @type {any} */ to, /** @type {any} */ data, /** @type {any} */ layout,
        /** @type {any} */ size)=>
        (behind() ? texelsLater : writeTexture)(to, data, layout, size);
    const texelsLater = (/** @type {any} */ to, /** @type {any} */ data, /** @type {any} */ layout,
        /** @type {any} */ size)=>
    {
        const rows = rowsOf(to.texture, size.height ?? size[1] ?? 1);
        const layers = size.depthOrArrayLayers ?? size[2] ?? 1;
        const bytes = new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength)
            .subarray(layout.offset ?? 0);
        const pitch = layout.bytesPerRow ?? bytes.length;
        const tall = layout.rowsPerImage ?? rows;
        const wide = Math.ceil(pitch / ALIGNED) * ALIGNED;
        const { into, at: lies, room } = roomFor(wide * rows * layers);
        for (let layer = 0; layer < layers; layer++)
        {
            for (let row = 0; row < rows; row++)
            {
                const start = (layer * tall + row) * pitch;
                room.set(bytes.subarray(start, start + pitch), (layer * rows + row) * wide);
            }
        }
        const place = placeOf(to), whole = sizeOf(size);
        keep({ copy: { piece: into, bytes: room.length, into: (encoder, held)=>
            encoder.copyBufferToTexture({ buffer: held, offset: lies, bytesPerRow: wide,
                rowsPerImage: rows }, place, whole) } });
    };
    const external = queue.copyExternalImageToTexture?.bind(queue);
    if (external)
    {
        queue.copyExternalImageToTexture = (/** @type {any[]} */ ...args)=>{
            // Its picture may be closed as this returns.
            behind() && settle();
            external(...args);
        };
    }
    const workDone = queue.onSubmittedWorkDone?.bind(queue);
    if (workDone)
    {
        queue.onSubmittedWorkDone = ()=>(behind() ? answered(workDone) : workDone());
    }

    /** The queue as it is at this moment, for who shows what is drawn by now. */
    device.directQueue = { submit: submitted, writeBuffer, writeTexture };

    return {
        /** What goes by the queue's order without being a call of it: now, or behind what is kept. */
        inOrder,
        /** Whether what is asked of the queue now is kept. */
        behind,
        /** Null, or what settles once so few bytes are kept that more may be written. */
        room(){
            if (bytesKept <= most)
            {
                return null;
            }
            if (full === null)
            {
                let heard = ()=>{};
                full = { come: new Promise(resolve=>{
                    heard = ()=>resolve(undefined);
                }), go: ()=>heard() };
            }
            return full.come;
        },
        /** Pipelines a draw waits for: what is made ahead of any goes after them. */
        waiting: ()=>waiting.size,
        /** Whether a submit may be kept yet, though none is. */
        waits: ()=>waiting.size > 0 || behind(),
        figures: ()=>({ ...figures, waiting: waiting.size }),
        /** Nothing is waited for from here on. */
        close(){
            settle();
            soon = makeNow;
            failed = null;
        },
    };
}
