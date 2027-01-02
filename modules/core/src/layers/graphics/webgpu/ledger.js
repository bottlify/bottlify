/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a WebGPU device holds: every buffer and texture made on it and not yet
 * let go, counted and weighed, by what holds it and by the label it was made with.
 *
 * The GPU process's memory is the one part of a run nothing else in the
 * engine accounts for, and a run whose GPU process grows by gigabytes is either
 * a game streaming its art in or resources made and never destroyed; the two
 * look the same from outside. Each object is weighed as it is made and taken
 * off when it is destroyed - or, one dropped without destroy(), when the
 * collector takes it, which is when the browser frees it, and named apart.
 *
 * The weight is what the object's texels or bytes come to; a driver's padding
 * and its own copies are not seen. The canvas's own textures are the browser's.
 */

import { blockInfo } from './internal/textures.js';

/** Bytes a texel of the formats no copy lays out, which `blockInfo` does not know. */
const DEPTH_BYTES = /** @type {Record<string, number>} */ ({
    stencil8: 1, depth16unorm: 2, depth24plus: 4, 'depth24plus-stencil8': 4, depth32float: 4,
    'depth32float-stencil8': 5,
});

/**
 * @typedef {{ count: number, bytes: number }} Weight
 * @typedef {'guest texture' | 'render target' | 'swap chain' | 'buffer' | 'staging'
 *     | 'uniform ring' | 'stand-in'} Holder
 */

/** What may hold an object. @type {readonly Holder[]} */
export const GPU_HOLDERS = Object.freeze(['guest texture', 'render target', 'swap chain',
    'buffer', 'staging', 'uniform ring', 'stand-in']);

/** The labels that say more than the usage does, the first that fits. @type {[RegExp, Holder][]} */
const LABELLED = [
    [/stand-in|placeholder|unbound|:blind|spare|zero|:twin:|depth-floats/, 'stand-in'],
    [/^uniforms#/, 'uniform ring'],
    [/^swapchain|back-buffer|:presented|^gl-(colour|shown|window)|^(layer|desktop|windows|picture) .*process|^composed|^ddraw-primary|^graphics-worker-(frame|newest)/,
        'swap chain'],
    // A GL texture may always be copied into by a draw: its usage says nothing.
    [/^gl-texture:/, 'guest texture'],
];
const RENDER_ATTACHMENT = 0x10;
/** Buffer usages that only carry bytes: a map, a copy, a query's resolve. */
const CARRIES = 0x0001 | 0x0002 | 0x0004 | 0x0008 | 0x0200;

/**
 * What makes an object WebGPU has no destroy() for, by its kind: the collector alone gives it
 * back, and the half a browser's graphics process holds with it. Not the encoders: one is made
 * every frame, and counting it was a twentieth of what a frame leaves.
 */
const COLLECTED = Object.freeze({ createBindGroup: 'bind group', createSampler: 'sampler',
    createBindGroupLayout: 'layout', createPipelineLayout: 'layout',
    createShaderModule: 'shader module', createRenderPipeline: 'pipeline',
    createRenderPipelineAsync: 'pipeline', createComputePipeline: 'pipeline',
    createComputePipelineAsync: 'pipeline' });

/**
 * On an object followed: its weight, and its own methods under ours. There and not in a closure
 * for each, which every buffer and texture made then paid for; nor in the weight, which the
 * registry holds: a method may reach its object, and that would then never be collected.
 */
const HELD = Symbol('held');
/** The same where nothing is named: the bytes, 0 once gone, and the sum of its kind. */
const BYTES = Symbol('bytes');
const KIND = Symbol('kind');
const USAGE = Symbol('usage');
const DESTROY = Symbol('destroy');
/** Its place among those alive (`createAlive`). */
const PLACE = Symbol('place');
const CREATE_VIEW = Symbol('createView');

/**
 * What a write to the queue is for, by what its buffer may be bound as: `buffer objects` as both
 * vertices and indices, as OpenGL's are; `shared` as those and uniforms, an arena of several
 * kinds; `staging` as nothing. `mapped`: the bytes of buffers made mapped, which no write brings.
 *
 * @typedef {'uniforms' | 'indices' | 'vertices' | 'buffer objects' | 'shared' | 'staging'
 *     | 'mapped' | 'textures'} UploadKind
 */
/** @type {readonly UploadKind[]} */
export const UPLOAD_KINDS = Object.freeze(['uniforms', 'indices', 'vertices', 'buffer objects',
    'shared', 'staging', 'mapped', 'textures']);
const INDEX = 0x10;
const VERTEX = 0x20;
const UNIFORM = 0x40;
const STORAGE = 0x80;

/** @param {number} usage  a buffer's @returns {UploadKind} */
export function uploadKindOf(usage){
    const both = (usage & (INDEX | VERTEX)) === (INDEX | VERTEX);
    if ((usage & STORAGE) === 0 && both && (usage & UNIFORM) !== 0)
    {
        return 'shared';
    }
    return both ? 'buffer objects' : (usage & INDEX) !== 0 ? 'indices'
        : (usage & VERTEX) !== 0 ? 'vertices'
            : (usage & (UNIFORM | STORAGE)) !== 0 ? 'uniforms' : 'staging';
}

/**
 * What the program's thread sends the GPU process, by kind: the calls, each a message and a copy
 * of its own there, and their bytes, from the first asking on. Copies on the GPU are none of it.
 *
 * @param {any} device @param {(buffer: any) => number} usageOf
 */
function countUploads(device, usageOf){
    const kinds = /** @type {Record<UploadKind, { calls: number, bytes: number }>} */ (
        // cold: once a device.
        Object.fromEntries(UPLOAD_KINDS.map(kind=>[kind, { calls: 0, bytes: 0 }])));
    const sent = { kinds, submits: 0,
        /** @param {UploadKind} kind @param {number} bytes */
        add: (kind, bytes)=>{
            kinds[kind].calls++;
            kinds[kind].bytes += bytes;
        } };
    const { queue } = device;
    if (!queue?.writeBuffer)
    {
        return sent;
    }
    const writeBuffer = queue.writeBuffer.bind(queue);
    /**
     * @param {any} buffer @param {number} at @param {any} data @param {number} [from]
     * @param {number} [size]
     */
    queue.writeBuffer = (buffer, at, data, from = 0, size = -1)=>{
        // A typed array's offset and size are in its elements.
        const each = data.BYTES_PER_ELEMENT ?? 1;
        const bytes = size < 0 ? data.byteLength - from * each : size * each;
        sent.add(uploadKindOf(usageOf(buffer)), bytes);
        return size < 0 ? writeBuffer(buffer, at, data, from)
            : writeBuffer(buffer, at, data, from, size);
    };
    const writeTexture = queue.writeTexture?.bind(queue);
    /** @param {any} to @param {any} data @param {any} layout @param {any} size */
    queue.writeTexture = (to, data, layout, size)=>{
        sent.add('textures', textureBytes({ size, format: to.texture.format }));
        return writeTexture(to, data, layout, size);
    };
    const submit = queue.submit?.bind(queue);
    queue.submit = (/** @type {any} */ commands)=>{
        sent.submits++;
        return submit(commands);
    };
    return sent;
}

/** How many of the last things made are kept, of each kind. */
const RECENT = 12;
/** The bytes an allocation is noted from. */
const LARGE = 1 << 20;

/**
 * What holds an object made by `descriptor`.
 *
 * @param {any} descriptor @returns {Holder}
 */
export function holderOf(descriptor){
    const label = descriptor.label ?? '';
    for (let k = 0; k < LABELLED.length; k++)
    {
        if (LABELLED[k][0].test(label))
        {
            return LABELLED[k][1];
        }
    }
    const usage = descriptor.usage ?? 0;
    if (descriptor.format !== undefined)
    {
        return (usage & RENDER_ATTACHMENT) !== 0 ? 'render target' : 'guest texture';
    }
    return (usage & ~CARRIES) === 0 ? 'staging' : 'buffer';
}

/**
 * The texture's bytes, every level, layer and sample; a format it does not
 * know throws, as weighing it at a guess would hide it.
 *
 * @param {any} descriptor @returns {number}
 */
export function textureBytes(descriptor){
    const { size, format } = descriptor;
    const list = Array.isArray(size);
    const width = (list ? size[0] : size.width) || 1;
    const height = (list ? size[1] : size.height) || 1;
    const layers = (list ? size[2] : size.depthOrArrayLayers) || 1;
    const depthBytes = DEPTH_BYTES[format];
    const block = depthBytes === undefined ? blockInfo(format) : null;
    const volume = descriptor.dimension === '3d';
    let bytes = 0;
    for (let level = 0; level < (descriptor.mipLevelCount || 1); level++)
    {
        const w = Math.max(1, width >> level);
        const h = Math.max(1, height >> level);
        const image = block === null ? w * h * depthBytes
            : Math.ceil(w / block.blockWidth) * Math.ceil(h / block.blockHeight)
                * block.bytesPerBlock;
        bytes += image * (volume ? Math.max(1, layers >> level) : layers);
    }
    return bytes * (descriptor.sampleCount || 1);
}

/** Each device's ledger. @type {WeakMap<object, ReturnType<typeof openLedger>>} */
const ledgers = new WeakMap();

/**
 * The device's ledger, which counts what is made from the first asking on: one,
 * however many machines of a run share the device.
 *
 * @param {any} device
 * @param {boolean} [named]  whether what is alive is told by name, holder and shape: for a report,
 *     which a shipped bundle does without, as each object made is then a record, its words and an
 *     entry with the collector. Without it the sums are kept - by holder, a texture's by its shape,
 *     a buffer's by its label's words - and what was dropped without a destroy() stays in them.
 */
export function trackDevice(device, named = import.meta.BOTTLIFY_DIAGNOSTICS !== false){
    let ledger = ledgers.get(device);
    if (ledger === undefined)
    {
        ledger = openLedger(device, named);
        ledgers.set(device, ledger);
    }
    return ledger;
}

/** A texture's formats, asked for and given, and its size. @param {any} descriptor */
const shapeOf = ({ asked = '', format, size, mipLevelCount = 1 })=>{
    const [width, height = 1, layers = 1] = Array.isArray(size) ? size
        : [size.width, size.height, size.depthOrArrayLayers];
    const across = `${width}x${height}${layers > 1 ? `x${layers}` : ''}`;
    return `${asked} > ${format} ${across}m${mipLevelCount}`;
};

/** @param {Map<string, Weight>} into @param {string} label @param {number} bytes @param {number} sign */
const weigh = (into, label, bytes, sign)=>{
    let held = into.get(label);
    if (held === undefined)
    {
        held = { count: 0, bytes: 0 };
        into.set(label, held);
    }
    held.count += sign;
    held.bytes += sign * bytes;
    if (held.count === 0)
    {
        into.delete(label);
    }
};

/** @param {Iterable<Weight>} from @returns {Weight} */
const total = from=>{
    const sum = { count: 0, bytes: 0 };
    for (const held of from)
    {
        sum.count += held.count;
        sum.bytes += held.bytes;
    }
    return sum;
};

/** @param {Map<string, Weight>} from @param {number} most  the heaviest first */
const lines = (from, most)=>[...from].sort((a, b)=>b[1].bytes - a[1].bytes).slice(0, most)
    .map(([label, held])=>`${label}: ${held.count} ${(held.bytes / 2 ** 20).toFixed(1)} MB`);

/** @param {Map<string, Weight>} from */
const heaviest = from=>lines(from, 12);

/**
 * The heaviest kinds: labels with their numbers after `#` taken out, so a thousand
 * buffers each labelled by its own size are weighed as the one kind they are.
 *
 * @param {Map<string, Weight>} from
 */
const heaviestKinds = from=>{
    /** @type {Map<string, Weight>} */
    const kinds = new Map();
    for (const [label, held] of from)
    {
        const kind = label.replace(/#\d+/g, '#N');
        const sum = kinds.get(kind) ?? { count: 0, bytes: 0 };
        sum.count += held.count;
        sum.bytes += held.bytes;
        kinds.set(kind, sum);
    }
    return heaviest(kinds);
};

/**
 * The textures alive by what they were asked for (`descriptor.asked`, a program's own format)
 * and what they are, the shapes of each summed: how much lies in a form larger than it came in.
 *
 * @param {Map<string, Weight>} from  by `asked > format size`
 */
const byFormat = from=>{
    /** @type {Map<string, Weight>} */
    const formats = new Map();
    for (const [made, held] of from)
    {
        weigh(formats, made.slice(0, made.lastIndexOf(' ')), held.bytes, 1);
        /** @type {Weight} */ (formats.get(made.slice(0, made.lastIndexOf(' ')))).count
            += held.count - 1;
    }
    return lines(formats, Infinity);
};

/** A buffer's label with the numbers its maker gave it left out. @param {string} label */
const kindOfLabel = label=>{
    const at = label.indexOf('#');
    return at < 0 ? label : label.slice(0, at);
};

/** @param {number} bytes */
const megabytes = bytes=>(bytes / 2 ** 20).toFixed(1);

/**
 * What a device holds on one line, the heaviest first of each: by holder, by format, by shape and
 * by kind of buffer. The canvas's own textures are the browser's, and in none of it.
 *
 * @param {any} held  `diagnostics()` @returns {string | null}
 */
export function describeHeld(held){
    if (!held)
    {
        return null;
    }
    const { buffers, textures, holders, peakBytes } = held;
    const by = Object.entries(holders).filter(([, one])=>one.bytes > 0)
        .sort((a, b)=>b[1].bytes - a[1].bytes)
        .map(([name, one])=>`${name} ${one.count} ${megabytes(one.bytes)}`);
    return `${textures.count} textures ${megabytes(textures.bytes)} MB, ${buffers.count} buffers `
        + `${megabytes(buffers.bytes)} MB, at most ${megabytes(peakBytes)} MB; `
        + `held by: ${by.join(', ')}; formats: ${held.textureFormats.slice(0, 10).join(', ')}; `
        + `shapes: ${held.heaviestShapes.slice(0, 10).join(', ')}; `
        + `buffers: ${held.heaviestBufferKinds.slice(0, 10).join(', ')}`;
}

/** @param {any} one */
const weightOf = one=>one[BYTES] ?? one[HELD]?.bytes ?? 0;
/** @param {any} a @param {any} b */
const heavierFirst = (a, b)=>weightOf(b) - weightOf(a);
/** The least of an object `destroyAll` destroys: the smaller come and go every frame, a weak
 * reference each would be more garbage than the ledger's own, and all are little. Chosen. */
const LISTED = 16 << 10;

/**
 * The large buffers and textures made and not destroyed, for `destroyAll`. Each is held weakly:
 * one let go of without destroy() is the collector's as before, and its place is found empty as
 * the list is about to grow.
 */
function createAlive(){
    /** @type {(WeakRef<any> | null)[]} */
    const refs = [];
    /** Places free to take. @type {number[]} */
    const free = [];
    /** How long the list was left by the last look for empty places. */
    let looked = 1024;
    const sweep = ()=>{
        for (let place = 0; place < refs.length; place++)
        {
            const ref = refs[place];
            if (ref !== null && ref.deref() === undefined)
            {
                refs[place] = null;
                free.push(place);
            }
        }
        looked = Math.max(1024, (refs.length - free.length) * 2);
    };
    return {
        /** @param {any} resource */
        add(resource){
            free.length === 0 && refs.length >= looked && sweep();
            const place = free.pop() ?? refs.length;
            refs[place] = new WeakRef(resource);
            resource[PLACE] = place;
        },
        /** @param {any} resource */
        remove(resource){
            const place = resource[PLACE];
            if (place !== undefined && place >= 0)
            {
                refs[place] = null;
                free.push(place);
                resource[PLACE] = -1;
            }
        },
        // cold: as a device goes.
        list: ()=>refs.map(ref=>ref?.deref()).filter(one=>one !== undefined),
    };
}

/**
 * Wraps the device's own createBuffer and createTexture on the instance: every
 * object made on it goes through them, whoever makes it.
 *
 * @param {any} device @param {boolean} named
 */
function openLedger(device, named){
    /** @type {Map<string, Weight>} */
    const buffers = new Map();
    /** @type {Map<string, Weight>} */
    const textures = new Map();
    /** The textures by `shapeOf`. @type {Map<string, Weight>} */
    const shapes = new Map();
    /** Dropped without destroy() and collected since. @type {Map<string, Weight>} */
    const dropped = new Map();
    const holders = /** @type {Record<Holder, Weight & { peakBytes: number }>} */ (
        Object.fromEntries(GPU_HOLDERS.map(name=>[name, { count: 0, bytes: 0, peakBytes: 0 }])));
    /** The bytes of the buffers and of the textures held, each a sum kept as it changes. */
    const heldBytes = new Float64Array(2);
    /** And how many, where nothing is named. */
    const heldCount = new Float64Array(2);
    let liveBytes = 0;
    let peakBytes = 0;
    const made = { buffers: 0, bufferBytes: 0, textures: 0, textureBytes: 0 };
    /**
     * The last things made, oldest first, in two rings: shaders and pipelines,
     * and allocations of a megabyte or more. A frame's own small buffers come
     * and go every frame and would push both out.
     *
     * @type {{ compiled: string[], allocated: string[] }}
     */
    const recent = { compiled: [], allocated: [] };
    /**
     * @param {'compiled' | 'allocated'} ring @param {string} what @param {any} descriptor
     * @param {string} detail
     */
    const note = (ring, what, descriptor, detail)=>{
        const into = recent[ring];
        into.push(`${what} ${descriptor?.label ?? ''}${detail ? ` (${detail})` : ''}`);
        if (into.length > RECENT)
        {
            into.shift();
        }
    };

    /** Made, and taken by the collector since, of what has no destroy().
     * @type {Record<string, { made: number, taken: number }>} */
    const byCollector = Object.fromEntries(['view', ...Object.values(COLLECTED)].map(kind=>
        [kind, { made: 0, taken: 0 }]));
    const takenBack = new FinalizationRegistry((/** @type {string} */ kind)=>{
        byCollector[kind].taken++;
    });
    /** @param {any} object @param {string} kind */
    const count = (object, kind)=>{
        byCollector[kind].made++;
        takenBack.register(object, kind);
        return object;
    };

    /** @typedef {{ labels: Map<string, Weight>, holder: Holder, label: string,
     *     bytes: number, gone: boolean,
     *     shape: string }} Held */
    /** @param {Held} held */
    const letGo = held=>{
        held.gone = true;
        weigh(held.labels, held.label, held.bytes, -1);
        held.shape && weigh(shapes, held.shape, held.bytes, -1);
        holders[held.holder].count--;
        holders[held.holder].bytes -= held.bytes;
        heldBytes[held.labels === buffers ? 0 : 1] -= held.bytes;
        liveBytes -= held.bytes;
    };
    const collected = new FinalizationRegistry((/** @type {Held} */ held)=>{
        if (!held.gone)
        {
            letGo(held);
            weigh(dropped, held.label, held.bytes, 1);
        }
    });

    /**
     * @param {any} resource @param {Map<string, Weight>} labels @param {any} descriptor
     * @param {string} label @param {number} bytes
     */
    const follow = (resource, labels, descriptor, label, bytes)=>{
        /** @type {Held} */
        const held = { labels, holder: holderOf(descriptor), label, bytes, gone: false,
            shape: labels === textures ? shapeOf(descriptor) : '' };
        weigh(labels, label, bytes, 1);
        held.shape && weigh(shapes, held.shape, bytes, 1);
        const holder = holders[held.holder];
        holder.count++;
        holder.bytes += bytes;
        holder.peakBytes = Math.max(holder.peakBytes, holder.bytes);
        heldBytes[labels === buffers ? 0 : 1] += bytes;
        liveBytes += bytes;
        peakBytes = Math.max(peakBytes, liveBytes);
        collected.register(resource, held, held);
        resource[HELD] = held;
        resource[DESTROY] = resource.destroy;
        resource.destroy = destroyed;
        return resource;
    };
    /** The same where nothing is named. @type {typeof follow} */
    const followBare = (resource, labels, descriptor, label, bytes)=>{
        const kind = kindOf(labels === buffers, descriptor, label);
        weighed(kind, 1, bytes);
        kind.holder.peakBytes = Math.max(kind.holder.peakBytes, kind.holder.bytes);
        resource[BYTES] = bytes;
        resource[KIND] = kind;
        resource[DESTROY] = resource.destroy;
        resource.destroy = destroyedUnnamed;
        return resource;
    };
    const alive = createAlive();
    /** @type {typeof follow} */
    const counted = (resource, labels, descriptor, label, bytes)=>{
        bytes >= LISTED && alive.add(resource);
        return (named ? follow : followBare)(resource, labels, descriptor, label, bytes);
    };
    /** @typedef {Weight & { of: 0 | 1, holder: Weight & { peakBytes: number } }} Kind */
    /** The kinds of each holder, buffers and textures apart. @type {Map<Holder, Map<string, Kind>>[]} */
    const kindsOf = [new Map(), new Map()];
    /** @param {boolean} buffer @param {any} descriptor @param {string} label @returns {Kind} */
    const kindOf = (buffer, descriptor, label)=>{
        const of = buffer ? 0 : 1;
        const name = buffer ? kindOfLabel(label) : shapeOf(descriptor);
        const holder = holderOf(descriptor);
        let kinds = kindsOf[of].get(holder);
        if (kinds === undefined)
        {
            kinds = new Map();
            kindsOf[of].set(holder, kinds);
        }
        let kind = kinds.get(name);
        if (kind === undefined)
        {
            kind = { count: 0, bytes: 0, of, holder: holders[holder] };
            kinds.set(name, kind);
        }
        return kind;
    };
    /** Those alive, whoever holds them, for a report. @param {0 | 1} of */
    const describeKinds = of=>{
        /** @type {Map<string, Weight>} */
        const sums = new Map();
        for (const kinds of kindsOf[of].values())
        {
            for (const [name, kind] of kinds)
            {
                const sum = sums.get(name) ?? { count: 0, bytes: 0 };
                sums.set(name, total([sum, kind]));
            }
        }
        return new Map([...sums].filter(([, sum])=>sum.count > 0));
    };
    /** Each holder's sum, as it is now. */
    const describeHolders = ()=>Object.fromEntries(Object.entries(holders).map(([name, held])=>
        [name, { ...held }]));
    /** @param {Kind} kind @param {1 | -1} one @param {number} bytes */
    const weighed = (kind, one, bytes)=>{
        const change = one * bytes;
        kind.count += one;
        kind.bytes += change;
        kind.holder.count += one;
        kind.holder.bytes += change;
        heldCount[kind.of] += one;
        heldBytes[kind.of] += change;
        liveBytes = heldBytes[0] + heldBytes[1];
        peakBytes = Math.max(peakBytes, liveBytes);
    };
    /** An object's destroy(), where nothing is named. @this {any} */
    function destroyedUnnamed(){
        const bytes = this[BYTES];
        this[BYTES] = 0;
        alive.remove(this);
        if (bytes !== 0)
        {
            weighed(this[KIND], -1, bytes);
        }
        return this[DESTROY]();
    }
    /** An object's destroy(). @this {any} */
    function destroyed(){
        const held = this[HELD];
        alive.remove(this);
        if (!held.gone)
        {
            letGo(held);
            collected.unregister(held);
        }
        return this[DESTROY]();
    }
    /** A texture's createView(). @this {any} @param {any} view */
    function viewed(view){
        return count(this[CREATE_VIEW](view), 'view');
    }

    // cold: once a device.
    const uploads = named ? countUploads(device, buffer=>buffer[USAGE] ?? 0) : null;
    const createBuffer = device.createBuffer.bind(device);
    device.createBuffer = (/** @type {any} */ descriptor)=>{
        const bytes = descriptor.size;
        const buffer = createBuffer(descriptor);
        made.buffers++;
        made.bufferBytes += bytes;
        if (uploads)
        {
            buffer[USAGE] = descriptor.usage;
            descriptor.mappedAtCreation && uploads.add('mapped', bytes);
        }
        if (named && bytes >= LARGE)
        {
            note('allocated', 'buffer', descriptor, `${bytes} bytes`);
        }
        return counted(buffer, buffers, descriptor,
            descriptor.label || `usage 0x${(descriptor.usage ?? 0).toString(16)}`, bytes);
    };
    const createTexture = device.createTexture.bind(device);
    device.createTexture = (/** @type {any} */ descriptor)=>{
        const bytes = textureBytes(descriptor);
        const texture = createTexture(descriptor);
        made.textures++;
        made.textureBytes += bytes;
        if (named && bytes >= LARGE)
        {
            note('allocated', 'texture', descriptor, `${descriptor.format} ${bytes} bytes`);
        }
        if (named && texture.createView)
        {
            texture[CREATE_VIEW] = texture.createView;
            texture.createView = viewed;
        }
        return counted(texture, textures, descriptor, descriptor.label || descriptor.format, bytes);
    };
    for (const [name, kind] of named ? Object.entries(COLLECTED) : [])
    {
        const original = device[name]?.bind(device);
        if (original)
        {
            device[name] = (/** @type {any} */ descriptor)=>{
                const object = original(descriptor);
                if (object instanceof Promise)
                {
                    return object.then(one=>count(one, kind));
                }
                return count(object, kind);
            };
        }
    }

    // What the device was last asked to make, shaders and pipelines among
    // them: a GPU process that crashes takes the device with it and says
    // nothing of why, and what it was compiling or allocating then is the lead.
    for (const name of named ? ['createShaderModule', 'createRenderPipeline',
        'createRenderPipelineAsync', 'createComputePipeline', 'createComputePipelineAsync'] : [])
    {
        const original = device[name]?.bind(device);
        if (original)
        {
            device[name] = (/** @type {any} */ descriptor)=>{
                note('compiled', name.replace(/^create/, ''), descriptor,
                    typeof descriptor?.code === 'string' ? `${descriptor.code.length} chars` : '');
                return original(descriptor);
            };
        }
    }

    return {
        device,
        /** The bytes of the buffers alive now, then of the textures: read, never summed. */
        held: heldBytes,
        /**
         * Destroys the buffers and textures alive (of `LISTED` bytes on), the largest first, as the
         * device is about to go: WebKit's graphics process keeps what was on a device past the
         * device's own destroy(), and past the page. Answers how many there were.
         *
         * @returns {number}
         */
        destroyAll(){
            const all = alive.list().sort(heavierFirst);
            for (const one of all)
            {
                one.destroy();
            }
            return all.length;
        },
        /**
         * The last shaders and pipelines the device was asked to make, then its
         * last large allocations, oldest first in each.
         */
        recent: ()=>[...recent.compiled, ...recent.allocated],
        /**
         * What is alive now, in all, by kind and by what holds it, the heaviest
         * labels and kinds; the most it came to; what was made since the ledger
         * was opened; what was dropped without destroy() and has been collected; and of the
         * kinds with no destroy(), how many the collector has not taken yet (`byCollector`).
         * Without names the bytes and counts alone, what was dropped among them.
         */
        /** @returns {any} */
        diagnostics: ()=>(named ? {
            live: total(Object.values(holders)),
            peakBytes,
            holders: describeHolders(),
            buffers: total(buffers.values()),
            textures: total(textures.values()),
            heaviestBuffers: heaviest(buffers),
            heaviestTextures: heaviest(textures),
            heaviestBufferKinds: heaviestKinds(buffers),
            heaviestTextureKinds: heaviestKinds(textures),
            textureFormats: byFormat(shapes),
            heaviestShapes: lines(shapes, 24),
            made: { ...made },
            // cold: for a report.
            sentByKind: uploads && { submits: uploads.submits, ...Object.fromEntries(
                // cold: the same.
                UPLOAD_KINDS.map(kind=>[kind, { ...uploads.kinds[kind] }])) },
            byCollector: Object.fromEntries(Object.entries(byCollector).map(([kind, one])=>
                [kind, { ...one, alive: one.made - one.taken }])),
            droppedWithoutDestroy: { ...total(dropped.values()), kinds: heaviestKinds(dropped) },
        } : { buffers: { count: heldCount[0], bytes: heldBytes[0] },
            textures: { count: heldCount[1], bytes: heldBytes[1] }, peakBytes,
            holders: describeHolders(),
            textureFormats: byFormat(describeKinds(1)),
            heaviestShapes: lines(describeKinds(1), 24),
            heaviestBufferKinds: heaviest(describeKinds(0)),
            made: { ...made }, names: 'not measured: a shipped bundle keeps none' }),
    };
}
