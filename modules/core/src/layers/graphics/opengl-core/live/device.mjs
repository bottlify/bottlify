/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** WebGPU sink for the Rust GL worker. All GL records have already been decoded.
 * Rust produces WGSL. The browser owns native handles and the device queue. */
import { passEnded, sentEarly } from '../../webgpu/internal/gpu-work.js';
import { pipelineSoon, takesStandIn } from '../../webgpu/late-pipelines.js';
import { utf8 } from '../../../../system/text.js';
import { indexKind } from '../../opengl/kept-ranges.js';
import { FAR, farther } from './far.mjs';
import { ObjectList } from '../../internal/object-list.js';
import { NAMES } from '../../gpu-core/names.mjs';

const compare = ['never', 'less', 'equal', 'less-equal',
    'greater', 'not-equal', 'greater-equal', 'always'];
const blendFactors = ['zero', 'one', 'src', 'one-minus-src', 'src-alpha', 'one-minus-src-alpha',
    'dst-alpha', 'one-minus-dst-alpha', 'dst', 'one-minus-dst', 'src-alpha-saturated', 'constant',
    'one-minus-constant', 'src1', 'one-minus-src1', 'src1-alpha', 'one-minus-src1-alpha'];
const blendOps = [null, 'add', 'min', 'max', 'subtract', 'reverse-subtract'];
/** Bits 8 and 9 of a lone target's: a factor's fifth (`renderer.rs` factors).
 * @param {number} factors @param {number} op */
const component = (factors, op)=>({
    srcFactor: blendFactors[factors & 15 | factors >>> 4 & 16],
    dstFactor: blendFactors[factors >>> 4 & 15 | factors >>> 5 & 16],
    operation: blendOps[op & 7],
});
/** @type {any} */
const operation = { 0: 'zero', 0x150a: 'invert', 0x1e00: 'keep', 0x1e01: 'replace',
    0x1e02: 'increment-clamp', 0x1e03: 'decrement-clamp',
    0x8507: 'increment-wrap', 0x8508: 'decrement-wrap' };
/** @param {any} v */
const addressMode = v=>(v & 7) === 0 ? 'repeat'
    : (v & 7) === 4 ? 'mirror-repeat' : 'clamp-to-edge';
/** @param {any} n */
const round4 = n=>(n+3) & ~3;
const P = 5024;
const R = 4864;
const A = 4880;
const BYTES = 8 << 20;
// What the link of a pipeline answers in (shader.rs link).
/** The first name of the core's own stores (named.rs OWN). */
const SCRATCH = 0xd5c05a00 | 0;
const [TEXTURES_AT, COUNT_AT, KEPT_AT, SLOT_WORDS] = [2560, 2576, 2580, 2598];
const active = new WeakMap();
/** Of a sampled unit's word: a depth is bound there (`texture.rs`). */
const DEPTH_KEY = 1 << 21;
/** And this: it is compared as it is read. */
const COMPARE_KEY = 1 << 22;
/** The numbers a shader reads of one (`texels.rs` numbers), and what it is seen as by its
 * target's (`texture.rs` binding). */
const NUMBERS = ['float', 'uint', 'sint'];
const DEPTHS = 3;
/** Whose memory it is that is asked for, in a report. */
const ROOM = Object.freeze({ name: 'gl' });
const VIEWS = '2d cube 2d 3d 2d-array cube-array 2d 2d 2d-array 2d 2d-array'.split(' ');
/** The frame of commands being made, any context's: an image that is in it has its number
 * (`inFrame`). */
let making = 1;
/** @param {any} services @param {any} s @param {any} f @param {any} wasm @param {any} holder */

export function createDevice(services, s, f, wasm, holder){
    const { guest, run, gpuDevice: gpu } = services;
    const queue = gpu.queue;
    const backend = services.backend();
    const textures = new Map();
    /**
     * Name-zero objects are context-local, a renderbuffer (bit 16 and its place, one of
     * 65535) is the group's. The encoded mutable 1D and volume mip keys follow their owning
     * texture's slot.
     *
     * @param {number} key
     */
    function imagesFor(key){
        if (!holder)
        {
            return textures;
        }
        const id = key & (1 << 18) ? key & 0x3fff
            : key & (1 << 17) ? (key - (1 << 17)) % 8194 : key;
        return (id > 0 && id < 8192) || (id > 65536 && id < 131071)
            ? holder.group.images : textures;
    }
    /** @param {any} key */
    const imageOf = key=>imagesFor(key).get(key);
    // Only the immediate-mode stream belongs to a single context.
    // Re-read the holder on use: WGL can join a group after attachment.
    const stores = new Map();
    /** By a name as 32 bits with a sign, however it came. @param {number} id */
    const storesFor = id=>holder && id !== immediateName ? holder.group.buffers : stores;
    const pipelines = new Map();
    const samplers = new Map();
    const sampledState = wasm.sampled_state();
    /** By a view's dimension (`missing`). @type {Map<string, any>} */
    const incomplete = new Map();
    /** @type {any} */
    const ringIndices = { copy: null, from: 0 };
    const retired = new ObjectList();
    /** @type {any} */
    let copyScratch = null;
    // Only fully initialized replacements can use an old buffer. Keep the
    // unsubmitted and reusable lists separate, with a bounded spare pool.
    const recycling = new ObjectList();
    const spare = new ObjectList();
    let spareBytes = 0;
    let victim = 0;
    /** @param {number} size @param {any} reuse */
    function bufferOf(size, reuse){
        if (reuse)
        {
            for (let k = spare.count-1; k >= 0; k--)
            {
                if (spare.items[k].size === size)
                {
                    spareBytes -= size;
                    return spare.take(k);
                }
            }
        }
        return gpu.createBuffer({ size, usage: 60 });
    }
    /**
     * A store on the GPU, made as something first reads or writes it: till then it is a size. A
     * program may give the size of one many times over and no bytes. One first written whole,
     * `whole`, may be one used before.
     * @param {number} id @param {boolean} [whole]
     */
    function storeOf(id, whole = false){
        const named = storesFor(id | 0);
        let store = named.get(id | 0);
        if (typeof store === 'number')
        {
            store = bufferOf(store, whole);
            named.set(id | 0, store);
        }
        return store;
    }
    /** What a name had goes once what draws with it is sent. @param {number} id */
    function leaveStore(id){
        const old = storesFor(id | 0).get(id | 0);
        typeof old === 'object' && recycling.push(old);
    }
    const colourFormat = 'rgba8unorm';
    const depthFormat = 'depth24plus-stencil8';
    /** What a pass draws into it as: what of sRGB is written as it is given.
     * @param {string} format */
    const drawnAs = format=>format.replace('-srgb', '');
    /** A drawable with a depth, to draw with or to read. @param {any} item */
    function deepen(item){
        if (!item.depth)
        {
            item.depth = gpu.createTexture({ format: depthFormat, size: [item.width, item.height],
                usage: 20 });
            item.depthView = item.depth.createView();
            item.depthRead = item.depth.createView({ aspect: 'depth-only' });
        }
        return item;
    }
    /**
     * A window or pbuffer is owned by its DC, independently of context share
     * groups. A resize retires it, preserving other contexts' live references.
     *
     * @param {any} key @param {any} width @param {any} height @param {boolean} draw
     */
    function acquire(key, width, height, draw){
        let item = key === undefined ? null : holder.drawables.get(key);
        if (item && (item.width !== width || item.height !== height))
        {
            holder.forget(key);
            item = null;
        }
        if (!item)
        {
            // `swapped`: shown, and its buffers to change places yet (`backOf`).
            item = { key, surface: pictureOf(width, height), front: null, swapped: false, swaps: 0,
                backend, width, height, users: 0, retired: key === undefined };
            if (key !== undefined)
            {
                holder.drawables.set(key, item);
            }
        }
        draw && deepen(item);
        item.users++;
        return item;
    }
    /** @param {number} width @param {number} height @param {string} [label]  for a report */
    const pictureOf = (width, height, label = 'gl-window')=>
        backend.createSurface({ label, format: colourFormat, width, height });
    /**
     * What a window is drawn into. After a swap that is the picture before the one shown
     * (PFD_SWAP_EXCHANGE); a program that clears all of it first cannot tell, and has one picture
     * for both until it once draws over the last or reads it.
     *
     * @param {any} item @param {any} [cleared]
     */
    function backOf(item, cleared){
        const shown = item.surface;
        if (item.swapped && (!cleared || item.front))
        {
            item.surface = item.front ?? pictureOf(item.width, item.height, 'gl-window-second');
            // The one before is gone: the last, this once. Before the first there was none.
            item.front || (item.second = item.swaps) < 2 || commands().copyTextureToTexture(
                { texture: shown.texture }, { texture: item.surface.texture },
                [item.width, item.height]);
            item.front = shown;
        }
        item.swapped = false;
        return item.surface;
    }
    /** What is read of the window read from: its front buffer where that is asked for. */
    const readOf = ()=>(!wasm.reads_front(s.byteOffset) ? backOf(reader)
        : reader.swapped ? reader.surface : reader.front ?? reader.surface);
    /** @param {any} item */
    function release(item){
        if (--item.users || !item.retired)
        {
            return;
        }
        item.depth?.destroy();
        item.backend.destroyTexture(item.surface.texture);
        item.front && item.backend.destroyTexture(item.front.texture);
    }
    /** @param {any} draw */
    function readTarget(draw){
        const readBack = holder?.read;
        return readBack?.key !== undefined && readBack.key !== draw.key
            ? acquire(readBack.key, readBack.width, readBack.height, false) : draw;
    }
    let target = acquire(holder?.drawKey, s[0], s[1], true);
    let reader = readTarget(target);
    let { depthView } = target;
    // Keep virtual offsets in the original CPU arenas. Native buffers
    // are allocated independently on the first draw that needs them.
    /** @type {any} */
    let params = null;
    const paramBase = run.place(BYTES, ROOM);
    const paramBytes = new Uint8Array(run.memory.buffer, paramBase, BYTES);
    /** @type {any} */
    let index = null;
    let indexCapacity = 0;
    const indexOwner = {};
    const indexBase = run.place(BYTES, ROOM);
    const indices = new Uint32Array(run.memory.buffer, indexBase, BYTES/4);
    const indexBytes = new Uint8Array(indices.buffer, indexBase, BYTES);
    wasm.targets(s.byteOffset, paramBase, indexBase);
    const groups = new Map();
    const plan = run.place(wasm.encoder_size(), ROOM);
    // Only opt in on Blink. WebKit (including Chrome on iOS) needs index
    // writes before encoding. Unknown adapters retain the conservative order.
    const batchIndices = /(?:Chrome|Chromium)\//.test(globalThis.navigator?.userAgent ?? '');
    wasm.encoder_init(plan, batchIndices);
    /** @param {string} name */
    const can = name=>gpu.features?.has(name) ?? false;
    wasm.device_can(['rg11b10ufloat-renderable', 'float32-filterable', 'float32-blendable',
        'dual-source-blending', 'texture-compression-bc']
        .reduce((bits, name, k)=>bits | Number(can(name)) << k, 0),
    gpu.limits?.maxTextureDimension2D ?? 8192);
    wasm.attach_buffers(s.byteOffset, plan);
    if (services.inThread)
    {
        wasm.direct_encoder(s.byteOffset, plan);
    }
    let heap = new Uint8Array(run.memory.buffer);
    /** The run's memory seen as far as there, where it has grown. @param {number} to */
    const seen = to=>{
        to > heap.byteLength && (heap = new Uint8Array(run.memory.buffer));
    };
    /** @type {any} */
    let copyPass = null;
    /** @type {any} */
    let copyTarget = null;
    let generation = 1;
    /** @type {any} */
    let encoder = null;
    /** @type {any} */
    let pass = null;
    /** @type {any} */
    let last = null;
    let issued = 0;
    let uploadAt = 0;
    let uploadBytes = 0;
    let closed = false;
    let immediateAt = 0;
    let immediateEnd = 0;
    let immediateSent = 0;
    // The core's `immediate::NAME`, signed: V8 makes an object of a number past 2^31 at each use.
    const immediateName = -1;
    /** @type {any} */
    let error = null;
    const stats = ()=>({ indexHits: wasm.hit_count(plan), submitted: issued, lists,
        // The swap after which the window came to have two pictures (`backOf`), 0 while it has one.
        // The ledger has the bytes of the second, `gl-window-second`.
        secondPictureAt: target.front ? target.second : 0,
        pipelines: pipelines.size, clipped: s[5805], programs: s[5844],
        bufferBytes: wasm.buffer_bytes(plan), images: textures.size
            + (holder?.group.images.size ?? 0),
        buffers: stores.size + (holder?.group.buffers.size ?? 0),
        limitedRasterDraws: wasm.limited_raster_draws(s.byteOffset),
        unsupportedBlits: wasm.unsupported_blits(s.byteOffset), error });
    /** @param {any} event */
    const failed = event=>{
        error ??= event.error.message;
    };
    gpu.addEventListener('uncapturederror', failed);
    // Encode GL in the presenter's command buffer. If another GL context
    // needs this device, finish our frame before it begins its own.
    /** @type {any} */
    let frame = null;
    // JS GL signals fences at replay, before hardware completion. Once a
    // frame has been submitted all earlier names are satisfied. An empty
    // fence has no pending replay and becomes visible on the next microtask.
    // The core finds the last of them in the state, whichever context waits (`sync.rs`).
    let pendingSync = 0;
    const replayedSync = wasm.replayed_word();
    let queuedSync = 0;
    function finishReplay(){
        s[replayedSync] = queuedSync;
        queuedSync = 0;
    }
    function queueReplay(){
        queuedSync || queueMicrotask(finishReplay);
        queuedSync = pendingSync;
    }
    /** @param {number} id */
    function fence(id){
        pendingSync = id;
        frame || queueReplay();
    }
    function commands(){
        if (!frame)
        {
            active.get(gpu)?.();
            frame = backend.beginFrame(frameOptions);
            active.set(gpu, flush);
            encoder = frame.betweenPasses();
        }
        return encoder;
    }
    // A measured list starts a fresh pass. The stencil workaround can
    // split its 512 draws once, so reserve a second WebGPU query slot.
    /** @type {any} */
    let measuring = null;
    /** @type {any[]} */
    const resolves = [];
    const mapping = new Set();
    /** @param {any} ids */
    function resolveList(ids){
        end('a query');
        const { set, count } = measuring;
        measuring = null;
        const size = count*8;
        const resolved = gpu.createBuffer({ size, usage: 512 | 4 });
        const readback = gpu.createBuffer({ size, usage: 9 });
        encoder.resolveQuerySet(set, 0, count, resolved, 0);
        encoder.copyBufferToBuffer(resolved, 0, readback, 0, size);
        retired.push(set);
        retired.push(resolved);
        resolves.push({ ids, readback, count });
    }
    async function readSamples(/** @type {any} */ { ids, readback, count }){
        let first = 0n;
        let second = 0n;
        try
        {
            await readback.mapAsync(1);
            if (closed)
            {
                return;
            }
            const values = new BigUint64Array(readback.getMappedRange(), 0, count);
            first = values[0];
            if (count === 2)
            {
                second = values[1];
            }
            readback.unmap();
        }
        catch (e){
            error ??= String(e);
            if (!closed)
            {
                services.divergence?.(error, 'loss');
            }
        }
        finally
        {
            readback.destroy();
            if (!closed)
            {
                for (const id of ids)
                {
                    if (id)
                    {
                        wasm.query_samples(s.byteOffset, id, first, second);
                    }
                }
            }
        }
    }
    /** A texture goes once no frame has it: this context's with it, another's sent first.
     * @param {any} gone */
    function letGo(gone){
        frame || active.get(gpu)?.();
        frame ? retired.push(gone) : gone.destroy();
    }
    function submitQueries(){
        resolves.length && early('queries');
    }
    /** @param {string} why  for a report, as the pass is one more to load and store */
    function end(why){
        // None is open from here on, whatever the device says of its end.
        const [drawing, copying] = [pass, copyPass];
        pass = last = copyPass = copyTarget = null;
        drawing && passEnded(why);
        copying?.end();
        drawing && measuring && drawing.endOcclusionQuery();
        drawing?.end();
    }
    // WebGPU consumes the descriptors synchronously. Keep their shape stable.
    const color = { view: target.surface.view, loadOp: 'load', storeOp: 'store',
        clearValue: [0, 0, 0, 0] };
    /** @type {any} */
    const z = { view: depthView, depthLoadOp: 'load', depthStoreOp: 'store',
        depthClearValue: 1, depthReadOnly: false,
        stencilLoadOp: 'load', stencilStoreOp: 'store', stencilClearValue: 0 };
    /** @type {any} */
    const render = { colorAttachments: [color], depthStencilAttachment: z };
    const colourPass = render.colorAttachments;
    /** @type {any[]} */
    const none = [];
    let drawingOffscreen = false;
    let targetBits = 7;
    let drawWidth = s[0];
    let drawHeight = s[1];
    /** @param {number} key @param {any[]} [into]  a list its image is put on
     * @param {boolean} [deep]  a depth, to be read */
    function imageView(key, into, deep){
        const flat = key & 0x40000;
        const image = imageOf(key & (flat ? 0x7ffff : 0x3ffff));
        const level = flat ? 0 : key>>20 & 15;
        into?.push(rootOf(image, level));
        return layerView(image, level, flat ? key>>>20 : key>>>24, deep);
    }
    /** Where a level's slice is stored, its image's own or another's, written over by the next. */
    const spot = { image: /** @type {any} */ (null), level: 0, layer: 0 };
    /** @param {any} image @param {number} level @param {number} [layer] */
    function stored(image, level, layer = 0){
        for (let at; (at = image.alias?.[level]); ({ source: image, mip: level } = at))
        {
            layer += at.layer;
        }
        spot.image = image;
        spot.level = level;
        spot.layer = layer;
        return spot;
    }
    /** @param {any} image @param {number} level */
    const rootOf = (image, level)=>stored(image, level).image;
    /** An image's texels are read or written by the commands being made. @param {any} image */
    function note(image){
        commands();
        image.inFrame = making;
    }
    /** The images drawn into, in every frame whose passes do. @type {any[]} */
    const attached = [];
    function noteAttached(){
        for (let k = 0; k < attached.length; k++)
        {
            attached[k].inFrame = making;
        }
    }
    /** A bind group's images are read by this frame. @param {any} bound */
    function noteSampled(bound){
        bound.inFrame = making;
        for (let k = 0; k < bound.images.length; k++)
        {
            bound.images[k].inFrame = making;
        }
    }
    /** @param {any} image @param {number} level @param {number} face @param {boolean} [deep] */
    function layerView(image, level, face, deep = false){
        ({ image, level, layer: face } = stored(image, level, face));
        const one = deep && image.format === depthFormat;
        // Of a volume a pass takes the level, and the slice beside it (`spot`).
        const at = image.solid ? level : (one ? 4096 : 0)+face*16+level;
        return image.attachments[at] ??= image.gpu.createView({
            dimension: image.solid ? '3d' : '2d', aspect: one ? 'depth-only' : 'all',
            baseMipLevel: level,
            mipLevelCount: 1, format: image.format && image.format !== depthFormat
                ? drawnAs(image.format) : undefined,
            baseArrayLayer: image.solid ? 0 : face, arrayLayerCount: 1 });
    }
    /** @param {any} width @param {any} height */
    function resize(width, height){
        // Submit every pass referencing the old attachments before retiring them.
        early('target resized');
        const draw = acquire(holder?.drawKey, width, height, true);
        const readBack = readTarget(draw);
        reader !== target && release(reader);
        release(target);
        target = draw;
        reader = readBack;
        ({ depthView } = target);
        if (!drawingOffscreen)
        {
            z.view = depthView;
            drawWidth = width;
            drawHeight = height;
        }
    }
    /** The names of what the pass's colours are in, six bits each. */
    let targetForms = NAMES.format.indexOf(colourFormat);
    /** @param {any} w @param {number} i @param {number} bits @param {any} offscreen */
    function selectTarget(w, i, bits, offscreen){
        end('another target');
        drawingOffscreen = !!offscreen;
        z.depthReadOnly = false;
        targetBits = bits & 7;
        drawWidth = w[i+2];
        drawHeight = w[i+3];
        attached.length = 0;
        targetForms = w[i+7];
        color.view = offscreen && w[i] ? imageView(w[i], attached) : null;
        z.view = offscreen && w[i+1] ? imageView(w[i+1], attached) : depthView;
        const count = bits>>3;
        for (let k = 1; k < count; k++)
        {
            const entry = colourPass[k] ??= { ...color };
            entry.view = imageView(w[i+3+k], attached);
            entry.loadOp = 'load';
        }
        colourPass.length = count;
        count && (colourPass[0] = color);
        render.colorAttachments = colourPass;
        render.depthStencilAttachment = bits & 6 ? z : undefined;
    }
    /** @type {any} */
    const destination = { view: null, loadOp: 'load', storeOp: 'store' };
    const blitPass = { colorAttachments: [destination] };
    const frameOptions = {};
    function begin(mask = 0){
        if (pass && !mask)
        {
            return pass;
        }
        end('a clear');
        // Another context of the window may have drawn since.
        drawingOffscreen || (color.view = backOf(target, mask & 0x4000).view);
        color.loadOp = mask & 0x4000 ? 'clear' : 'load';
        if (mask & 0x4000)
        {
            const type = clearedAs();
            for (let k = 0; k < 4; k++)
            {
                color.clearValue[k] = type === 'f32' ? f[24+k]
                    : type === 'u32' ? s[24+k] : s[24+k] | 0;
            }
        }
        // Read alone, it is neither loaded nor stored.
        z.depthStoreOp = z.depthReadOnly ? undefined : 'store';
        z.depthLoadOp = z.depthReadOnly ? undefined : mask & 0x100 ? 'clear' : 'load';
        z.depthClearValue = f[22];
        z.stencilLoadOp = mask & 0x400 ? 'clear' : 'load';
        z.stencilClearValue = s[21]&255;
        render.occlusionQuerySet = measuring?.set;
        pass = commands().beginRenderPass(render);
        noteAttached();
        measuring && pass.beginOcclusionQuery(measuring.count++);
        return pass;
    }
    /** The frame's commands go now, for `why` (`gpu-work.js`). @param {string} why */
    function early(why){
        frame && sentEarly(why);
        flush(false, false, why);
    }
    /** @param {boolean | 'exchanged'} present  and of a window of two buffers */
    function flush(present = false, wrap = false, why = present ? 'the frame\'s end' : 'a submit'){
        if (immediateEnd > immediateSent)
        {
            seen(immediateAt + immediateEnd);
            queue.writeBuffer(stores.get(immediateName), immediateSent, heap,
                immediateAt + immediateSent, immediateEnd - immediateSent);
            immediateSent = immediateEnd;
        }
        if (present)
        {
            immediateSent = immediateEnd = 0;
        }
        wasm.submit(plan, wrap);
        transferOffset = 0;
        end(why);
        if (present)
        {
            commands();
            frame.present(backOf(target));
            target.swapped = present === 'exchanged';
            target.swaps++;
        }
        if (frame)
        {
            active.set(gpu, null);
            const made = frame;
            frame = encoder = null;
            making++;
            made.end();
            // By index: an empty list's iterator was half of what a frame left.
            for (let k = 0; k < resolves.length; k++)
            {
                const done = readSamples(resolves[k]);
                mapping.add(done);
                done.finally(()=>mapping.delete(done));
            }
            resolves.length = 0;
        }
        pendingSync !== s[replayedSync] && queueReplay();
        while (recycling.count)
        {
            const b = recycling.pop();
            // Rotate out cold sizes from the loading screen. Only a complete
            // overwrite of an exact-size submitted buffer can consume a spare.
            if (b.size > BYTES)
            {
                b.destroy();
                continue;
            }
            while (spare.count >= 128 || spareBytes+b.size > BYTES)
            {
                const evicted = spare.take(victim++ % spare.count);
                spareBytes -= evicted.size;
                evicted.destroy();
            }
            spare.push(b);
            spareBytes += b.size;
        }
        copyScratch = null;
        while (retired.count)
        {
            retired.pop().destroy();
        }
    }
    /** What numbers the pass's colour is of. @returns {'u32' | 'i32' | 'f32'} */
    const clearedAs = (name = NAMES.format[targetForms & 63])=>(name.endsWith('uint') ? 'u32'
        : name.endsWith('sint') ? 'i32' : 'f32');
    /** The pipelines of clears made by a draw, by what they write. @type {Map<number, any>} */
    const clears = new Map();
    /** @param {number} mask @param {number} channels @param {number} stencil
     * @param {boolean} packed  its colour, or a channel of it */
    function clearPipeline(mask, channels, stencil, packed){
        const key = targetBits | channels << 3 | stencil << 7 | (mask & 0x100) << 7
            | (targetForms & 63) << 16;
        let pipeline = clears.get(key);
        if (!pipeline)
        {
            // The depth is the viewport's, and the colour the number of the instance.
            const type = clearedAs();
            const module = gpu.createShaderModule({ code: `
struct O { @builtin(position) at:vec4f, @location(0) @interpolate(flat) value:u32 }
@vertex fn v(@builtin(vertex_index) n:u32, @builtin(instance_index) i:u32) -> O {
    return O(vec4f(select(-1.,3.,n==1u),select(-1.,3.,n==2u),0.,1.), i);
}
@fragment fn p(o:O) -> @location(0) vec4<${type}> { return ${packed
    ? 'unpack4x8unorm(o.value)' : `vec4<${type}>(bitcast<${type}>(o.value))`}; }` });
            const face = { passOp: 'replace' };
            pipeline = gpu.createRenderPipeline({ layout: 'auto', vertex: { module },
                fragment: { module, targets: targetBits & 1 ? [{
                    format: NAMES.format[targetForms & 63], writeMask: channels }] : none },
                depthStencil: targetBits & 6 ? { format: depthFormat, depthCompare: 'always',
                    depthWriteEnabled: !!(mask & 0x100), stencilFront: face, stencilBack: face,
                    stencilWriteMask: stencil } : undefined });
            clears.set(key, pipeline);
        }
        return pipeline;
    }
    /** @param {number} mask @param {number} channels @param {number} stencil */
    function clear(mask, channels, stencil){
        const x = s[R+4], y = s[R+5], w = s[R+6], h = s[R+7];
        // Among a pass's draws it is a draw of its own: a pass more loads and stores it all.
        if (!pass && !x && !y && w === drawWidth && h === drawHeight
            && (!channels || channels === 15) && (!stencil || stencil === 255))
        {
            begin(mask);
            return;
        }
        const p = begin();
        p.setViewport(0, 0, drawWidth, drawHeight, f[22], f[22]);
        p.setScissorRect(x, y, w, h);
        stencil && p.setStencilReference(s[21]&255);
        const packed = !channels || NAMES.format[targetForms & 63] === colourFormat;
        for (let k = packed ? 3 : 0; k < 4; k++)
        {
            const only = packed ? channels : channels & 1 << k;
            if (packed || only)
            {
                p.setPipeline(clearPipeline(mask, only, stencil, packed));
                p.draw(3, 1, 0, packed ? s[264264] : s[24+k]);
            }
        }
        last = null;
    }
    /** As JavaScript's are, by which a report says what holds them (`webgpu/ledger.js`).
     * @param {any} image */
    const labelOf = image=>`gl-texture:${image.id}`;
    /** @param {any} id */
    function texture(id){
        let t = imageOf(id);
        if (!t)
        {
            t = { id };
            imagesFor(id).set(id, t);
        }
        return t;
    }
    /**
     * Only the root owns a GPUTexture. Rust supplies absolute subresources
     * so aliases never depend on an intermediate view's lifetime.
     *
     * @param {any} w @param {number} i
     */
    function textureView(w, i){
        const t = texture(w[i]);
        const level = w[i+1];
        const { image: source, level: mip, layer } = stored(imageOf(w[i+2]), w[i+3], w[i+4]);
        const count = w[i+5], layers = w[i+6];
        t.alias ??= [];
        t.alias[level] = { source, mip, layer, shown: count ? {
            dimension: layers === 6 ? 'cube' : '2d', baseMipLevel: mip,
            mipLevelCount: count, baseArrayLayer: layer, arrayLayerCount: layers } : null };
        showAlias(t, level);
    }
    /** @param {any} t @param {number} level */
    function showAlias(t, level){
        const { source, shown } = t.alias[level];
        if (shown)
        {
            t.views ??= [];
            t.views[level] = source.gpu.createView(shown);
            level || (t.view = t.views[0]);
        }
    }
    /** Has an image be one a shader may store into: whether it is another from now on.
     * @param {number} key @param {number} mip */
    function storeInto(key, mip){
        const image = rootOf(imageOf(key), mip);
        if (image.gpu.usage & 8)
        {
            return 0;
        }
        resizeChain(image, image.gpu.mipLevelCount, image.gpu.usage | 8);
        for (const t of imagesFor(key).values())
        {
            t.alias?.forEach((/** @type {any} */ one, /** @type {number} */ level)=>
                one.source === image && showAlias(t, level));
        }
        return 1;
    }
    /** A level's image is a place in another's storage from now on. @param {any} w @param {number} i */
    function moveLevel(w, i){
        const t = texture(w[i]);
        const source = imageOf(w[i+1]);
        const mip = w[i+2];
        if (t.gpu || t.alias)
        {
            end('levels in one storage');
            note(source);
            commands().copyTextureToTexture(subresource(t, 0, 0, 0, 0, readPart),
                subresource(source, mip, 0, 0, 0, writePart), [w[i+3], w[i+4], w[i+5]]);
            readPart.texture = writePart.texture = null;
        }
        t.gpu && letGo(t.gpu);
        t.gpu = t.view = null;
        t.alias = [{ source, mip, layer: 0 }];
    }
    /** What a copy or an upload is given, filled again by the next: where it reads from and what it
     * writes, which the backend's `uploadTexture` reads whole. */
    const readPart = { texture: /** @type {any} */ (null), mipLevel: 0, origin: { x: 0, y: 0, z: 0 } };
    const writePart = { texture: /** @type {any} */ (null), mipLevel: 0, origin: { x: 0, y: 0, z: 0 },
        aspect: 'all', format: '', width: 0, height: 0, data: /** @type {any} */ (null),
        offset: 0, bytesPerRow: 0, staging: true };
    const extent = { width: 0, height: 0, depthOrArrayLayers: 1 };
    const rowsOf = { offset: 0, bytesPerRow: 0, rowsPerImage: 0 };
    /**
     * @param {any} t @param {number} level @param {number} x @param {number} y
     * @param {number} deep @param {typeof readPart} part
     */
    function subresource(t, level, x, y, deep, part){
        stored(t, level, deep);
        part.texture = spot.image.gpu;
        part.mipLevel = spot.level;
        part.origin.x = x;
        part.origin.y = y;
        part.origin.z = spot.layer;
        return part;
    }
    /** An image's storage, new. @param {any} t @param {number[]} size @param {number} levels
     * @param {string} format @param {number} usage @param {'2d' | '3d'} [dimension] */
    function keepIn(t, size, levels, format, usage, dimension = '2d'){
        t.format = format;
        t.aspect = format === depthFormat ? 'depth-only' : 'all';
        t.attachments = [];
        t.inFrame = 0;
        t.view = t.views = t.alias = null;
        t.gpu = gpu.createTexture({ format, size, mipLevelCount: levels, dimension, usage,
            viewFormats: [drawnAs(format)], label: labelOf(t) });
    }
    /** What an image is to be in, and used as, by the core's word. @param {number} word
     * @returns {[string, number]} */
    const kept = word=>[NAMES.format[word & 127], word & 128 ? 23 : 7];
    /** @param {any} t @param {number} w @param {number} h @param {boolean} cube
     * @param {number} levels @param {number} word */
    function allocate(t, w, h, cube, levels, word){
        t.gpu && retired.push(t.gpu);
        t.size = [w, h, cube ? 6 : 1];
        keepIn(t, t.size, levels, ...kept(word));
        showWhole(t, levels);
    }
    /** The views of a storage made just now. @param {any} t @param {number} levels */
    function showWhole(t, levels){
        t.levels = levels;
        t.view = t.gpu.createView({ dimension: t.size[2] === 6 ? 'cube' : '2d',
            aspect: t.aspect });
    }
    /** An image's storage with so many levels, those there are copied. @param {any} t
     * @param {number} levels @param {number} [usage] */
    function resizeChain(t, levels, usage = t.gpu.usage){
        const from = t.gpu, whole = t.view && t.size;
        const { dimension, width, height, depthOrArrayLayers: layers } = from;
        end('a texture\'s levels');
        const list = commands();
        keepIn(t, [width, height, layers], levels, t.format, usage, dimension);
        const block = t.format.startsWith('bc') ? 4 : 1;
        for (let mipLevel = 0; mipLevel < Math.min(levels, from.mipLevelCount); mipLevel++)
        {
            list.copyTextureToTexture({ texture: from, mipLevel }, { texture: t.gpu, mipLevel },
                [Math.ceil(Math.max(1, width >> mipLevel) / block) * block,
                    Math.ceil(Math.max(1, height >> mipLevel) / block) * block,
                    dimension === '3d' ? Math.max(1, layers >> mipLevel) : layers]);
        }
        retired.push(from);
        whole && showWhole(t, levels);
        note(t);
    }
    /** What is sampled where there is no whole texture. @param {string} dimension  a view's
     * @param {number} [numbers]  by their place in `NUMBERS` */
    function missing(dimension, numbers = 0){
        let made = incomplete.get(dimension + numbers);
        if (!made)
        {
            // Opaque black, of whole numbers nought, a depth nought as WebGPU makes it.
            const n = dimension.startsWith('cube') ? 6 : 1;
            const [format, usage, aspect] = numbers === DEPTHS ? [depthFormat, 20, 'depth-only']
                : [[colourFormat, 'rgba8uint', 'rgba8sint'][numbers], 6, 'all'];
            const image = gpu.createTexture({ size: [1, 1, n], usage, format,
                dimension: dimension === '3d' ? '3d' : '2d' });
            numbers !== DEPTHS && queue.writeTexture({ texture: image },
                new Uint32Array(n).fill(numbers ? 0 : 0xff000000),
                { bytesPerRow: 4, rowsPerImage: 1 }, [1, 1, n]);
            made = { texture: image, view: image.createView({ dimension, aspect }) };
            incomplete.set(dimension + numbers, made);
        }
        return made;
    }
    /** @param {number} at @param {number} [how]  a depth compared: 1 never to 8 always */
    function sampler(at, how = 0){
        const flags = s[at];
        const least = f[at+2];
        const most = f[at+3];
        const key = how ? `${flags}/${s[at+2]}/${s[at+3]}/${how}`
            : least === 0 && Number.isInteger(most)
                ? (most << 17) | flags : flags + '/' + s[at+2] + '/' + s[at+3];
        let result = samplers.get(key);
        if (!result)
        {
            result = gpu.createSampler({ addressModeU: addressMode(flags>>4),
                addressModeV: addressMode(flags>>7), addressModeW: addressMode(flags>>10),
                maxAnisotropy: !how && (flags & 11) === 11 ? 1 + (flags>>13) : 1,
                compare: how ? compare[how-1] : undefined,
                magFilter: flags & 1 ? 'linear' : 'nearest',
                minFilter: flags & 2 ? 'linear' : 'nearest',
                mipmapFilter: flags & 8 ? 'linear' : 'nearest',
                lodMinClamp: least, lodMaxClamp: most });
            samplers.set(key, result);
        }
        return result;
    }
    /** The samplers of depths, which are not filtered, by how they wrap. @type {any[]} */
    const plain = [];
    /** @param {number} [flags]  a sampler's */
    const nearest = (flags = 0)=>plain[flags >> 4 & 511] ??= gpu.createSampler({
        addressModeU: addressMode(flags>>4), addressModeV: addressMode(flags>>7),
        addressModeW: addressMode(flags>>10), magFilter: 'nearest', minFilter: 'nearest',
        mipmapFilter: 'nearest' });
    /** @param {number} required */
    function scratch(required){
        if (uploadBytes < required)
        {
            uploadAt && run.give(uploadAt);
            uploadAt = run.place(required, ROOM);
            uploadBytes = required;
        }
        return uploadAt;
    }
    /** @param {any} w @param {number} i */
    function writeTexture(w, i){
        const t = imageOf(w[i]);
        const x = w[i+3];
        const y = w[i+4];
        let bytes = w[i+7];
        let data = null;
        // Where they are in the run's memory.
        let place = w[i+6];
        if (w[i+8] === 3)
        {
            place = scratch(bytes);
            wasm.fill_texels(place, x*y, w[i+14], w[i+15], w[i+16], w[i+17], w[i+18]);
        }
        else if (w[i+8])
        {
            const store = w[i+13];
            const prefix = store ? 0 : round4(bytes);
            const at = scratch(prefix+Math.max(x*4, w[i+5])*y);
            const from = store ? w[i+6] : at;
            if (!store)
            {
                guest.snapshot(given(w[i+6]), bytes,
                    new Uint8Array(run.memory.buffer, at, bytes), 0);
            }
            const dst = at+prefix;
            if (w[i+8] === 2)
            {
                wasm.unpack(from, dst, x, y, w[i+9]);
            }
            else if (w[i+8] === 6)
            {
                wasm.unpack_texels(from, dst, x, y, w[i+10], w[i+9], w[i+15], w[i+14], !!w[i+16],
                    w[i+17]);
            }
            else if (w[i+8] > 3)
            {
                wasm.unpack_depth(from, dst, x, y, w[i+9], w[i+15], w[i+14], !!w[i+16],
                    w[i+8] === 5);
            }
            else
            {
                wasm.unpack_colour(from, dst, x, y, w[i+10], w[i+9], w[i+15], w[i+14],
                    !!w[i+16], w[i+17]);
            }
            place = dst;
            bytes = w[i+5]*y;
        }
        else if (!w[i+13])
        {
            data = guest.view(given(w[i+6]), bytes);
            place = 0;
        }
        if (!data && place + bytes > heap.byteLength)
        {
            heap = new Uint8Array(run.memory.buffer);
        }
        subresource(t, w[i+1], w[i+11], w[i+12], w[i+2], writePart);
        writePart.aspect = w[i+8] === 5 ? 'stencil-only' : 'all';
        writePart.width = extent.width = x;
        writePart.height = extent.height = y;
        writePart.bytesPerRow = w[i+5];
        const root = rootOf(t, w[i+1]);
        if (frame && root.inFrame === making)
        {
            // Draws before it in the frame sample the old texels, and the queue would write
            // ahead of them all: it is copied among them.
            end('a texture written');
            writePart.format = writePart.texture.format;
            writePart.data = data ?? heap;
            writePart.offset = place;
            backend.uploadTexture(writePart);
        }
        else
        {
            rowsOf.offset = place;
            rowsOf.bytesPerRow = w[i+5];
            rowsOf.rowsPerImage = Math.ceil(bytes / w[i+5]);
            queue.writeTexture(writePart, data ?? heap, rowsOf, extent);
        }
        writePart.texture = writePart.data = null;
        writePart.aspect = 'all';
    }
    /** A call of the module's in a stack for shaders (`bridge.mjs`). @type {any} */
    const inDeepStack = holder?.deep
        ?? ((/** @type {any} */ call, /** @type {any[]} */ ...args)=>call(...args));
    /** The text of the state's pipeline, what its draws gather put in a place; or of a name that
     * lies behind the place (`named_text.rs`), null while its programs are not there.
     * @param {any} slot @param {number} [name]  its length */
    function translate(slot, name = 0){
        const size = name ? inDeepStack(wasm.text_named, s.byteOffset, slot + SLOT_WORDS*4, name,
            slot) : inDeepStack(wasm.link, s.byteOffset, slot);
        if (size <= 0)
        {
            run.give(slot);
            if (name)
            {
                return null;
            }
            throw new Error('Rust shader link ' + s[60] + '/' + s[61] + ' failed at ' + size);
        }
        const words = new Uint32Array(run.memory.buffer, slot, SLOT_WORDS);
        const [count, lead, text, owner] = words.subarray(COUNT_AT);
        const all = new Uint8Array(run.memory.buffer, text, size + words[SLOT_WORDS-1]).slice();
        wasm.link_over(owner);
        const sampled = [...words.subarray(TEXTURES_AT, COUNT_AT)]
            .map((encoded, unit)=>({ unit, encoded, target: VIEWS[encoded >>> 28] }));
        return { code: utf8.decode(all.subarray(0, size)), source: utf8.decode(all.subarray(size)),
            textures: sampled.filter(one=>one.encoded), bytes: (count + lead)*16,
            written: [...words.subarray(KEPT_AT+1, KEPT_AT+1+words[KEPT_AT])] };
    }
    /** The text of a name, another run's too. @param {string} source */
    function textOf(source){
        const name = utf8.encode(source), slot = run.place(SLOT_WORDS*4 + name.length, ROOM);
        new Uint8Array(run.memory.buffer, slot + SLOT_WORDS*4, name.length).set(name);
        const made = translate(slot, name.length);
        made && run.give(slot);
        return made?.code ?? null;
    }
    const sources = gpu.sources?.(services.translator ?? '', textOf);
    /** @type {any} */
    let pixelLayout;
    /** @param {any} w @param {number} i @param {any} source */
    function snapshotPixels(w, i, source){
        end('pixels read');
        const width = w[i+2], height = w[i+3];
        const image = gpu.createTexture({ format: colourFormat, usage: 6,
            size: [width || 1, height || 1] });
        if (width && height)
        {
            commands().copyTextureToTexture(readImage(source, w[i], w[i+1]),
                { texture: image }, [width, height, 1]);
        }
        const size = w[i+5]*4;
        const table = gpu.createBuffer({ size, usage: 136 });
        seen(w[i+4] + size);
        queue.writeBuffer(table, 0, heap, w[i+4], size);
        writtenHere = gpu.createBindGroup({ layout: pixelLayout, entries: [
            { binding: 0, resource: image.createView() },
            { binding: 1, resource: { buffer: table } },
        ] });
        retired.push(image);
        retired.push(table);
    }
    /** The layout of what a pipeline reads: its uniforms and its textures.
     * @param {any} linked @param {number} visibility */
    function readLayout(linked, visibility){
        /** @type {any[]} */
        const entries = [{ binding: 0, visibility, buffer: { type: 'uniform',
            hasDynamicOffset: true, minBindingSize: linked.bytes } }];
        for (const { unit, encoded, target: targetHere } of linked.textures)
        {
            const [sampleType, type] = encoded & COMPARE_KEY ? ['depth', 'comparison']
                : encoded & DEPTH_KEY ? ['unfilterable-float', 'non-filtering']
                    : [NUMBERS[encoded >>> 26 & 3], 'filtering'];
            entries.push({ binding: 1+2*unit, visibility,
                texture: { viewDimension: targetHere, sampleType } },
            { binding: 2+2*unit, visibility, sampler: { type } });
        }
        return gpu.createBindGroupLayout({ entries });
    }
    /** @param {any} id */
    function createPipeline(id){
        const points = !!(s[P+7]&8);
        let location = 0;
        const buffers = [];
        /** @type {any} */
        const streams = [];
        for (let k = 0; k < 16; k++)
        {
            const a = A+k*8;
            if (!s[a+3])
            {
                continue;
            }
            const size = s[a+3];
            const format = s[a+4] === 0x1401 ? 'unorm8x4'
                : size === 1 ? 'float32' : 'float32x' + size;
            if (s[a+6] === k)
            {
                streams[k] = { arrayStride: s[a+2], attributes: [] };
                if (points || (s[5499] & (1<<k)))
                {
                    streams[k].stepMode = 'instance';
                }
                buffers.push(streams[k]);
            }
            streams[s[a+6]].attributes.push({ shaderLocation: location++,
                offset: s[a+7], format });
        }
        const slot = run.place(SLOT_WORDS*4, ROOM);
        const linked = /** @type {any} */ (translate(slot));
        const module = gpu.createShaderModule({ code: linked.code,
            ...linked.source && { source: linked.source, by: services.translator ?? '' } });
        const group = readLayout(linked, 3);
        /** @param {any} at */
        const face = at=>s[at] ? { compare: compare[s[at]-512],
            failOp: operation[s[at+4]], depthFailOp: operation[s[at+5]],
            passOp: operation[s[at+6]] } : {};
        const colorPlan = s[P];
        const targets = colourPass.map((/** @type {any} */ _, /** @type {number} */ k)=>{
            /** @type {any} */
            const into = { format: NAMES.format[targetForms >> 6*k & 63],
                writeMask: colorPlan >> (4*k) & 15 };
            const ops = s[P+2] >>> (1+6*k);
            const lone = colourPass.length === 1 ? 0x3ff : 255;
            into.blend = colorPlan & 1 << 16+k ? { color: component(s[P+4] >>> 8*k & lone, ops),
                alpha: component(s[P+15] >>> 8*k & lone, ops >>> 3) } : undefined;
            return into;
        });
        // What a copy of pixels reads is a second group too (`snapshotPixels`).
        const written = linked.written.length ? storeLayout(linked.written, 2)
            : s[P+7] & 1024 ? pixelLayout ??= gpu.createBindGroupLayout({ entries: [
                { binding: 0, visibility: 2, texture: {} },
                { binding: 1, visibility: 2, buffer: { type: 'read-only-storage' } }] }) : null;
        // No list of draws is kept here with it: each names it by its number.
        const handle = pipelineSoon(gpu, [], {
            layout: gpu.createPipelineLayout({
                bindGroupLayouts: written ? [group, written] : [group] }),
            vertex: { module, buffers, entryPoint: 'vertexMain' },
            fragment: { module, targets, entryPoint: 'fragmentMain' },
            primitive: {
                topology: points ? 'triangle-list'
                    : ['triangle-list', 'point-list', 'line-list'][s[P+7]&3],
                frontFace: s[P+7]&4 ? 'cw' : 'ccw',
                cullMode: !s[P+3] ? 'none' : s[P+3] === 0x405 ? 'back' : 'front' },
            depthStencil: targetBits & 6 ? { format: depthFormat, depthWriteEnabled: !!(s[P+2] & 1),
                depthCompare: compare[s[P+1]-512], depthBias: s[P+5]|0, depthBiasClamp: f[P+23],
                depthBiasSlopeScale: f[P+6], stencilFront: face(P+8), stencilBack: face(P+16),
                stencilReadMask: s[P+10], stencilWriteMask: s[P+11] } : undefined,
        });
        // Commands begun before one was late take no stand-in for it: those after it do.
        handle.pipeline.made === null && frame && !takesStandIn(encoder)
            && early('a pipeline on its way');
        wasm.layout(plan, id, buffers.length, linked.bytes);
        pipelines.set(id, { group, handle, slot, points, streams: buffers.length,
            constant: s[P+2]>>>25, textures: linked.textures, bytes: linked.bytes, written,
            through: s[P+7] & 139264 });
        return slot;
    }

    const letPipelinesGo = ()=>pipelines.forEach((p, id)=>run.give(p.slot, pipelines.delete(id)));
    /** A bind group a draw is about to use. @param {number} id */
    function groupFor(id){
        const bound = groups.get(id);
        bound.inFrame === making || noteSampled(bound);
        return bound.group;
    }
    const constant = { r: 0, g: 0, b: 0, a: 0 };
    function setConstant(){
        const alpha = last.constant === 2;
        constant.a = f[5819];
        constant.r = alpha ? constant.a : f[5816];
        constant.g = alpha ? constant.a : f[5817];
        constant.b = alpha ? constant.a : f[5818];
        pass.setBlendConstant(constant);
    }
    /** @param {any} p @param {any} id */
    function bind(p, id){
        // The first page holds a list of 512 minimum-size aligned records.
        params ??= gpu.createBuffer({ size: s[5056] || (512*256), usage: 72 });
        const images = [];
        /** @type {any[]} */
        const entries = [{ binding: 0, resource: { buffer: params, size: p.bytes } }];
        for (const { unit, encoded, target: into } of p.textures)
        {
            const name = s[5376+unit];
            if (name === 0xffffffff)
            {
                const deep = encoded & COMPARE_KEY;
                entries.push({ binding: 1+unit*2,
                    resource: missing(into, deep ? DEPTHS : encoded >>> 26 & 3).view },
                { binding: 2+unit*2,
                    resource: deep ? sampler(sampledState + unit*4, 8) : nearest() });
                continue;
            }
            const t = imageOf(name);
            if (!t?.view && !t?.gpu)
            {
                throw new Error('missing GPU storage for complete texture ' + name);
            }
            images.push(t);
            t.alias?.forEach((/** @type {any} */ { source })=>images.push(source));
            const at = sampledState + unit*4;
            const base = s[at+1] & 255;
            // A storage of volumes has no view till a draw asks for one.
            const view = base || !t.view ? (t.views ??= [])[base] ??= t.gpu.createView({
                baseMipLevel: base, aspect: t.aspect, dimension: into }) : t.view;
            entries.push({ binding: 1+unit*2, resource: view },
                { binding: 2+unit*2,
                    resource: encoded & COMPARE_KEY ? sampler(at, s[at+1] >> 8)
                        : encoded & DEPTH_KEY ? nearest(s[at]) : sampler(at) });
        }
        groups.set(id, { group: gpu.createBindGroup({ layout: p.group, entries }), images,
            inFrame: 0 });
    }

    /** The address of an offset from the call's own pointer. @param {number} offset */
    const given = offset=>farther(s[FAR], offset);

    /**
     * Retained offsets name the CPU arena. Growing the GPU buffer resets
     * its upload watermark and keeps these bytes until the next arena wrap.
     *
     * @param {any} w @param {number} i @param {number} first
     * @param {number} mode  how the bytes come: 3 from the program's memory, 4 from there into a
     *     copy the draw changes, which no later one may take for the list
     */
    function retained(w, i, first, mode){
        const address = given(w[i+3]);
        const bytes = w[i+1]*(w[i+2] === 0x1401 ? 1 : w[i+2] === 0x1403 ? 2 : 4);
        const to = indexBase + first*4;
        ringIndices.copy = mode === 2 ? indices : null;
        ringIndices.from = first*4;
        const range = services.keep(indexKind(w[i+2]), address, bytes,
            mode >= 3 ? null : ringIndices);
        let entry = range.buffer;
        if (range.bytes)
        {
            entry ??= services.retainIndices(range);
            seen(entry.address+bytes);
            if (mode >= 3)
            {
                guest.snapshot(address, bytes, heap, to);
            }
            heap.copyWithin(entry.address, to, to+bytes);
        }
        else if (!entry)
        {
            services.unkept?.();
            services.divergence?.('a draw\'s indices at 0x' + address.toString(16)
                + ' were neither handed over nor kept', 'loss');
            return -1;
        }
        else if (mode !== 4 && entry.owner === indexOwner && entry.generation === generation)
        {
            return entry.first;
        }
        else
        {
            seen(entry.address+bytes);
            heap.copyWithin(to, entry.address, entry.address+bytes);
        }
        if (mode === 4)
        {
            // The list lies in its own copy alone from here on.
            entry.owner = null;
            return first;
        }
        entry.owner = indexOwner;
        entry.generation = generation;
        entry.first = first;
        return first;
    }

    /**
     * The list of a draw that was not made: kept where the call was handed it (`leave_elements`).
     *
     * @param {any} w @param {number} i @param {number} bytes @param {number} mode
     */
    function leaveIndices(w, i, bytes, mode){
        if (services.inThread || !services.keep)
        {
            return;
        }
        const address = given(w[i+3]);
        ringIndices.copy = mode === 2 ? indices : null;
        const range = services.keep(indexKind(w[i+2]), address, bytes,
            mode >= 3 ? null : ringIndices);
        if (!range.bytes)
        {
            return;
        }
        const entry = range.buffer ?? services.retainIndices(range);
        heap = new Uint8Array(run.memory.buffer);
        if (mode === 2)
        {
            const from = w.byteOffset + (i+4)*4;
            heap.copyWithin(entry.address, from, from+bytes);
        }
        else
        {
            guest.snapshot(address, bytes, heap, entry.address);
        }
        entry.owner = null;
    }

    const offsets = new Uint32Array(1);
    let lists = 0;

    // A copy observes the old framebuffer even when subsequent draws overwrite it.
    // Read it directly in the shader. Consecutive rectangles share one render pass.
    let frameGroup = /** @type {any} */ (null), frameView = /** @type {any} */ (null);
    /** @param {any} w @param {number} i @param {any} face @param {any} readSource */
    function copy(w, i, face, readSource){
        let t = imageOf(w[i]), level = w[i+1];
        ({ image: t, level, layer: face } = stored(t, level, face));
        note(t);
        if (readSource)
        {
            end('pixels read');
            const x = w[i+2], y = w[i+3], delta = w[i+6];
            commands().copyTextureToTexture(readImage(readSource, x+(delta<<16>>16),
                y+(delta>>16)), { texture: t.gpu, mipLevel: level, origin: [x, y, face] },
            [w[i+4], w[i+5]]);
            return;
        }
        const view = layerView(t, level, face);
        const slice = t.solid ? face : undefined;
        if (copyTarget !== view || destination.depthSlice !== slice)
        {
            end('a copy');
            const from = readOf().view;
            frameView === from || (frameGroup = gpu.createBindGroup({
                layout: transfers.layouts[5], entries: [{ binding: 0, resource: from }] }));
            frameView = from;
            destination.view = view;
            destination.depthSlice = slice;
            copyPass = commands().beginRenderPass(blitPass);
            copyPass.setPipeline(wayOf(5, drawnAs(t.format), w[i+7]));
            copyPass.setBindGroup(0, frameGroup);
            copyTarget = view;
        }
        // firstInstance carries two signed texel offsets, no uniform upload.
        copyPass.setScissorRect(w[i+2], w[i+3], w[i+4], w[i+5]);
        copyPass.draw(3, 1, 0, w[i+6]);
    }

    let transferOffset = 0;
    const transferGroups = new WeakMap();
    /** What `createTransfer` made: the pipelines, and what they bind. @type {any} */
    let transfers;
    /** @param {number} address @param {number} bytes */
    function createTransfer(address, bytes){
        const code = utf8.decode(new Uint8Array(run.memory.buffer, address, bytes).slice());
        const module = gpu.createShaderModule({ code });
        const reads = { binding: 0, visibility: 2, texture: {} };
        const where = { binding: 2, visibility: 2,
            buffer: { hasDynamicOffset: true, minBindingSize: 16 } };
        const loads = { ...reads, texture: { sampleType: 'unfilterable-float' } };
        const colours = [reads, { binding: 1, visibility: 2, sampler: {} }, where];
        // By how it reads, as `framebuffer.rs` has it: the last are of texels one to one and of a
        // volume.
        transfers = { module, ways: new Map(), layouts: [colours, colours, [loads, where],
            [loads, where], [loads, where], [reads], [{ ...loads, texture: { viewDimension: '3d',
                sampleType: 'unfilterable-float' } }, where]].map(entries=>
            gpu.createBindGroupLayout({ entries })),
        samplers: [gpu.createSampler(), gpu.createSampler({
            minFilter: 'linear', magFilter: 'linear' })],
        params: gpu.createBuffer({ size: 65536, usage: 72 }) };
    }
    /** @param {number} how @param {string} format  what it draws into
     * @param {number} solid  whether with an alpha of one */
    function wayOf(how, format, solid){
        const { module, ways, layouts } = transfers;
        const key = how + format + solid;
        let pipeline = ways.get(key);
        if (!pipeline)
        {
            pipeline = gpu.createRenderPipeline({
                layout: gpu.createPipelineLayout({ bindGroupLayouts: [layouts[how]] }),
                vertex: { module, entryPoint: how === 5 ? 'rectangle' : 'v' },
                fragment: { module, entryPoint: 'ppdumcx'[how], constants: { solid },
                    targets: how === 2 ? [] : [{ format }] },
                depthStencil: how === 2 ? { format, depthWriteEnabled: true,
                    depthCompare: 'always' } : undefined });
            ways.set(key, pipeline);
        }
        return pipeline;
    }
    /** The images of a transfer. @type {any[]} */
    const ends = [];
    const deepPass = { colorAttachments: [], depthStencilAttachment: { view: null,
        depthLoadOp: 'load', depthStoreOp: 'store', stencilLoadOp: 'load',
        stencilStoreOp: 'store' } };
    /** @param {any} w @param {number} i @param {number} how  0 nearest, 1 linear, 2 a depth,
     *     3 texel by texel, 4 the mean of four, 6 of eight in a volume */
    function transfer(w, i, how){
        const deep = how === 2;
        end('a copy');
        transferOffset === 65536 && early('transfer parameters full');
        ends.length = 0;
        // The window's colour is filtered, so what is loaded of it is its depth.
        const src = w[i] ? imageView(w[i], ends, how > 1)
            : how > 1 ? deepen(reader).depthRead : readOf().view;
        // A picture drawn elsewhere and laid over all of the window leaves nothing of it.
        const dst = w[i+1] ? imageView(w[i+1], ends) : deep ? depthView : backOf(target,
            !w[i+2] && !w[i+3] && w[i+4] === target.width && w[i+5] === target.height).view;
        destination.depthSlice = w[i+1] && spot.image.solid ? spot.layer : undefined;
        ends.forEach(note);
        let entries = transferGroups.get(src);
        entries || transferGroups.set(src, entries = []);
        const group = entries[how] ??= gpu.createBindGroup({ layout: transfers.layouts[how],
            entries: [
                { binding: 0, resource: src },
                ...how > 1 ? [] : [{ binding: 1, resource: transfers.samplers[how] }],
                { binding: 2, resource: { buffer: transfers.params, size: 16 } },
            ] });
        queue.writeBuffer(transfers.params, transferOffset, heap, (i+6)*4, 16);
        /** @type {any} */ (deep ? deepPass.depthStencilAttachment : destination).view = dst;
        const into = commands().beginRenderPass(deep ? deepPass : blitPass);
        const word = w[i+10];
        into.setPipeline(wayOf(how, deep ? depthFormat : NAMES.format[word & 127], word >> 7));
        into.setBindGroup(0, group, [transferOffset]);
        into.setScissorRect(w[i+2], w[i+3], w[i+4], w[i+5]);
        into.draw(3);
        into.end();
        transferOffset += 256;
    }
    /** @param {number} key @param {any} x @param {any} y */
    function readImage(key, x, y, from = null, part = readPart){
        if (!key)
        {
            const window = from ? backOf(from) : readOf();
            subresource(window, 0, x, y, 0, part).texture = window.texture;
            return part;
        }
        const flat = key & 0x40000;
        const image = imageOf(key & (flat ? 0x7ffff : 0x3ffff));
        const level = flat ? 0 : key>>20 & 15;
        note(rootOf(image, level));
        return subresource(image, level, x, y, flat ? key>>>20 : key>>>24, part);
    }
    /** @param {any} w @param {number} i @param {any} from @param {any} to */
    function copyImage(w, i, from, to){
        end('a copy');
        const source = readImage(from, w[i], w[i+1]);
        readImage(to, w[i+2], w[i+3], target, writePart);
        const size = [w[i+4], w[i+5], w[i+6]];
        const command = commands();
        if (w[i+7])
        {
            // WebGPU forbids copying a subresource onto itself even for
            // disjoint rectangles. Keep the temporary only through submit.
            const format = source.texture.format;
            if (!copyScratch || copyScratch.format !== format || copyScratch.size[0] < size[0]
                || copyScratch.size[1] < size[1] || copyScratch.size[2] < size[2])
            {
                const temp = gpu.createTexture({ format, size, usage: 3 });
                retired.push(temp);
                copyScratch = { format, size, side: { texture: temp } };
            }
            command.copyTextureToTexture(source, copyScratch.side, size);
            command.copyTextureToTexture(copyScratch.side, writePart, size);
        }
        else
        {
            command.copyTextureToTexture(source, writePart, size);
        }
        readPart.texture = writePart.texture = null;
    }
    /**
     * @param {any} x @param {any} top @param {any} width @param {any} height
     * @param {number} pitch @param {number} bytes @param {number} result @param {any} toGuest
     * @param {any} source
     */
    async function read(x, top, width, height, pitch, bytes, result, toGuest, source,
        rows = height)
    {
        let buffer;
        try
        {
            if (bytes)
            {
                end('texels computed');
                buffer = gpu.createBuffer({ size: bytes, usage: 9 });
                commands().copyTextureToBuffer(readImage(source, x, top),
                    { buffer, bytesPerRow: pitch, rowsPerImage: rows },
                    [width, height, bytes / (pitch * rows)]);
                early('pixels read');
                await buffer.mapAsync(1);
            }
            if (closed)
            {
                return null;
            }
            const at = scratch(Math.max(4, bytes+result));
            if (buffer)
            {
                new Uint8Array(run.memory.buffer, at, bytes).set(new Uint8Array(
                    buffer.getMappedRange()));
                buffer.unmap();
            }
            if (!wasm.finish_pixels(s.byteOffset, at, bytes+result))
            {
                return null;
            }
            // Only callers asking for a JS result need an independent copy.
            return result && !toGuest
                ? new Uint8Array(run.memory.buffer, at+bytes, result).slice() : null;
        }
        catch (e){
            if (!closed)
            {
                wasm.cancel_pixels(plan);
            }
            throw e;
        }
        finally
        {
            buffer?.destroy();
        }
    }

    /** What a word says of an image (`glsl_kept.rs`). @param {number} word */
    const shownAs = word=>({ format: NAMES.format[word >> 8 & 127],
        viewDimension: NAMES.viewDimension[word >> 16 & 15] });
    /** The layout of a group of what a stage writes. @param {number[]} words
     * @param {number} visibility */
    const storeLayout = (words, visibility)=>gpu.createBindGroupLayout({
        entries: words.map(word=>({ binding: word & 255, visibility: word >>> 24 || visibility,
            ...word >> 8 & 127
                ? { storageTexture: { ...shownAs(word),
                    access: ['read-only', 'write-only', 'read-write'][word >> 20 & 3] } }
                : { buffer: { type: word >> 20 & 3 ? 'storage' : 'read-only-storage' } } })) });
    /** An image a shader may write, for no key a texel nothing keeps. @param {number} word
     * @param {number} key @param {number} mip @param {number} layers */
    function writableImage(word, key, mip, layers){
        const { format, viewDimension: dimension } = shownAs(word);
        if (!key)
        {
            const sink = gpu.createTexture({ size: [1, 1, 1], format, usage: 8,
                dimension: dimension === '3d' ? '3d' : '2d' });
            retired.push(sink);
            return sink.createView({ dimension });
        }
        const { image, level, layer } = stored(imageOf(key), mip, layers & 0xffff);
        note(image);
        return image.gpu.createView({ format, dimension, baseMipLevel: level, mipLevelCount: 1,
            baseArrayLayer: layer, arrayLayerCount: layers >>> 16 });
    }
    /** One a shader may write, for no name a sink. @param {any} id @param {any} [size] */
    function writable(id, size){
        const old = id ? storeOf(id) : gpu.createBuffer({ size, usage: 128 });
        if ((old.usage & 384) === 384)
        {
            return old;
        }
        retired.push(old);
        if (!id)
        {
            return old;
        }
        const next = gpu.createBuffer({ size: old.size, usage: 444 });
        commands().copyBufferToBuffer(old, 0, next, 0, old.size);
        storesFor(id | 0).set(id | 0, next);
        return next;
    }
    /** What a packet names of them (`glsl_compute.rs` stored).
     * @param {any} w @param {number} at @param {number} count @returns {any[]} */
    const storeEntries = (w, at, count)=>Array.from({ length: count }, (_, k)=>{
        const [word, id, offset, size] = w.subarray(at+4*k, at+4*k+4);
        return { binding: word & 255, resource: word >> 8 & 127
            ? writableImage(word, id, offset, size)
            : { buffer: writable(id, size), offset, size } };
    });
    /** Those of the one draw that waits. @type {any} */
    let writtenHere = null;
    /** What makes a pipeline made, or its draws lost: no program stops for one.
     * @param {(id: number) => number} make @param {number} id */
    function madeOf(make, id){
        try
        {
            return make(id);
        }
        catch (e){
            services.divergence?.(`what a shader is for is not drawn: ${e}`, 'loss');
            // Where its table would be (renderer.rs LOST).
            return 1;
        }
    }
    /** A compute program's pipeline, among those of draws. @param {number} id */
    function createKernel(id){
        const slot = run.place(SLOT_WORDS*4, ROOM);
        const linked = /** @type {any} */ (translate(slot));
        const group = readLayout(linked, 4);
        const written = linked.written.length ? storeLayout(linked.written, 4) : null;
        pipelines.set(id, { ...linked, slot, group, written, handle: {
            pipeline: gpu.createComputePipeline({
                layout: gpu.createPipelineLayout({
                    bindGroupLayouts: written ? [group, written] : [group] }),
                compute: { module: gpu.createShaderModule({ code: linked.code,
                    label: 'gl-rust:compute' }), entryPoint: 'computeMain' } }) } });
        return slot;
    }
    /** @param {any} w @param {number} i @param {number} id @param {number} bound */
    function compute(w, i, id, bound){
        const kernel = pipelines.get(id);
        const grid = w[i+4] ? writable(w[i]) : null;
        const computePass = commands().beginComputePass();
        computePass.setPipeline(kernel.handle.pipeline);
        offsets[0] = w[i+3];
        computePass.setBindGroup(0, groupFor(bound), offsets, 0, 1);
        kernel.written && computePass.setBindGroup(1, writtenHere);
        grid ? computePass.dispatchWorkgroupsIndirect(grid, w[i+1])
            : computePass.dispatchWorkgroups(w[i], w[i+1], w[i+2]);
        computePass.end();
        early('after compute');
    }
    // WebGPU copies whole words. Keep both windows in one scratch buffer
    // so GL's byte ranges work on unaligned addresses and on the same store.
    // The aligned, distinct-buffer case needs neither scratch nor a shader.
    /** @type {any} */
    let byteCopy;
    /** @type {any} */
    let byteStage;
    /** @type {any} */
    let byteGroup;
    /** @type {any} */
    let byteLayout;
    /** @type {any} */
    let byteHeader;
    /**
     * @param {any} id @param {number} to @param {number} length @param {any} sourceId
     * @param {number} from
     */
    function transferBytes(id, to, length, sourceId, from){
        const dst = storeOf(id);
        const src = sourceId ? storeOf(sourceId) : null;
        if (!src && !((from | to | length) & 3))
        {
            return queue.writeBuffer(dst, to, new Uint8Array(run.memory.buffer), from, length);
        }
        if (src && src !== dst && !((from | to | length) & 3))
        {
            const copyHere = gpu.createCommandEncoder();
            copyHere.copyBufferToBuffer(src, from, dst, to, length);
            queue.submit([copyHere.finish()]);
            return;
        }
        if (!byteCopy)
        {
            byteHeader = new Uint32Array(4);
            const module = gpu.createShaderModule({ label: 'gl:byte-copy', code: `
struct Transfer {
    count: u32,
    src: u32,
    dst: u32,
    start: u32,
    words: array<u32>,
}
@group(0) @binding(0) var<storage, read_write> t: Transfer;

@compute @workgroup_size(64)
fn copyBytes(@builtin(global_invocation_id) id: vec3u) {
    let first = id.x * 4u;
    if (first >= t.dst + t.count) { return; }
    let index = t.start + id.x;
    var word = t.words[index];
    for (var j = 0u; j < 4u; j++) {
        let byte = first + j;
        if (byte >= t.dst && byte < t.dst + t.count) {
            let at = byte - t.dst + t.src;
            let value = (t.words[at >> 2u] >> ((at & 3u) * 8u)) & 255u;
            word = (word & ~(255u << (j * 8u))) | (value << (j * 8u));
        }
    }
    t.words[index] = word;
}` });
            byteLayout = gpu.createBindGroupLayout({ entries: [
                { binding: 0, visibility: 4, buffer: { type: 'storage' } }] });
            const layout = gpu.createPipelineLayout({ bindGroupLayouts: [byteLayout] });
            byteCopy = gpu.createComputePipeline({ label: 'gl:byte-copy', layout,
                compute: { module, entryPoint: 'copyBytes' } });
        }
        const srcPad = from & 3, dstPad = to & 3;
        while (length)
        {
            const bytes = Math.min(length, 65536);
            const input = round4(bytes + srcPad), output = round4(bytes + dstPad);
            const start = 16 + input;
            const size = start + output;
            if (!byteStage || byteStage.size < size)
            {
                byteStage?.destroy();
                byteStage = gpu.createBuffer({ size: Math.ceil(size/256)*256, usage: 140 });
                byteGroup = gpu.createBindGroup({ layout: byteLayout,
                    entries: [{ binding: 0, resource: { buffer: byteStage } }] });
            }
            byteHeader[0] = bytes;
            byteHeader[1] = srcPad;
            byteHeader[2] = dstPad;
            byteHeader[3] = input/4;
            queue.writeBuffer(byteStage, 0, byteHeader);
            const copier = gpu.createCommandEncoder();
            if (src)
            {
                copier.copyBufferToBuffer(src, from-srcPad, byteStage, 16, input);
            }
            else
            {
                seen(from-srcPad+input);
                queue.writeBuffer(byteStage, 16, heap, from-srcPad, input);
            }
            // Only boundary words can contain bytes outside GL's interval.
            if (dstPad)
            {
                copier.copyBufferToBuffer(dst, to-dstPad, byteStage, start, 4);
            }
            if ((dstPad + bytes) % 4 && (!dstPad || output > 4))
            {
                copier.copyBufferToBuffer(dst, to-dstPad+output-4, byteStage, start+output-4, 4);
            }
            const step = copier.beginComputePass();
            step.setPipeline(byteCopy);
            step.setBindGroup(0, byteGroup);
            step.dispatchWorkgroups(Math.ceil(output/256));
            step.end();
            copier.copyBufferToBuffer(byteStage, start, dst, to-dstPad, output);
            queue.submit([copier.finish()]);
            length -= bytes;
            from += bytes;
            to += bytes;
        }
    }
    /** @param {any} id @param {number} offset @param {number} count @param {any} size */
    function computeRead(id, offset, count, size){
        if (!count)
        {
            return;
        }
        const revision = wasm.compute_revision(plan, id);
        if (!revision)
        {
            return;
        }
        const source = storeOf(id);
        return (async()=>{
            early('compute read');
            // A partial reply does not refresh the whole CPU mirror. Copy
            // only the aligned window and keep the newer revision on-device.
            const skip = offset & 3;
            const bytes = round4(skip + count);
            const into = gpu.createBuffer({ size: bytes, usage: 9 });
            try
            {
                commands().copyBufferToBuffer(source, offset-skip, into, 0, bytes);
                early('compute read copy');
                await into.mapAsync(1);
                if (closed)
                {
                    return null;
                }
                const data = new Uint8Array(into.getMappedRange(), skip, count);
                const addr = count === size && storesFor(id | 0).get(id | 0) === source
                    ? wasm.compute_received(s.byteOffset, id, revision) >>> 0 : 0;
                // A later dispatch, reallocation or CPU update must not be
                // overwritten by an older snapshot returning from mapAsync.
                if (!addr)
                {
                    return data.slice();
                }
                new Uint8Array(run.memory.buffer, addr, count).set(data);
                into.unmap();
                return new Uint8Array(run.memory.buffer, addr+offset, count);
            }
            finally
            {
                into.destroy();
            }
        })();
    }

    /** @param {any} key @param {number} width @param {number} height */
    async function readDrawable(key, width, height){
        const item = holder.drawables.get(key);
        if (!item || item.width !== width || item.height !== height)
        {
            return null;
        }
        const pitch = Math.ceil(width / 64) * 256, bytes = pitch * height;
        const buffer = gpu.createBuffer({ size: bytes, usage: 9 });
        try
        {
            end('a submit');
            commands().copyTextureToBuffer({ texture: item.surface.texture },
                { buffer, bytesPerRow: pitch }, [width, height]);
            early('samples read');
            await buffer.mapAsync(1);
            if (closed)
            {
                return null;
            }
            const at = run.place(bytes, ROOM);
            try
            {
                const output = new Uint8Array(run.memory.buffer, at, bytes);
                output.set(new Uint8Array(buffer.getMappedRange()));
                buffer.unmap();
                wasm.pack_drawable(at, width, height, pitch);
                return output.slice(0, width * height * 4);
            }
            finally { run.give(at); }
        }
        finally { buffer.destroy(); }
    }
    /** @param {any} width @param {any} height */
    function selectDrawable(width, height){
        if (target.key !== holder?.drawKey || (target.key !== undefined && target.retired))
        {
            resize(width, height);
            return;
        }
        const next = readTarget(target);
        if (reader !== next)
        {
            // The blit group retains the view used for glCopyTex(Sub)Image.
            early('read target changed');
        }
        reader !== target && release(reader);
        reader = next;
    }
    /** After a refusal: no bind group is known to be there, as one may not have been made. */
    const forget = ()=>{
        wasm.forget_groups(s.byteOffset);
        groups.clear();
    };
    return { stats, forget, flush, fence, computeRead, readDrawable, selectDrawable,
        submitQueries, waitQueries: ()=>Promise.all(mapping),
        close(){
            closed = true;
            flush();
            wasm.release_context(s.byteOffset);
            sources?.end();
            letPipelinesGo();
            for (const t of textures.values())
            {
                t.gpu?.destroy();
            }
            for (const black of incomplete.values())
            {
                black?.texture.destroy();
            }
            for (const buffer of spare.items)
            {
                buffer?.destroy();
            }
            for (const store of stores.values())
            {
                store.destroy?.();
            }
            if (uploadAt)
            {
                run.give(uploadAt);
            }
            if (immediateAt)
            {
                run.give(immediateAt);
            }
            run.give(paramBase);
            wasm.release_buffers(plan);
            run.give(plan);
            run.give(indexBase);
            gpu.removeEventListener('uncapturederror', failed);
            index?.destroy();
            params?.destroy();
            byteStage?.destroy();
            transfers?.params.destroy();
            if (reader !== target)
            {
                release(reader);
            }
            release(target);
        },
        /**
         * @param {any} op @param {any} w @param {number} i @param {number} length
         * @param {number} mode
         */
        issue(op, w, i, length, mode){
            switch (op)
            {
                case 1: clear(mode&65535, mode>>16&15, mode>>20&255); break;
                case 95: transferBytes(w[i], w[i+1], w[i+2], w[i+3], w[i+4]); break;
                case 94: compute(w, i, length, mode); break;
                case 97:
                    writtenHere = gpu.createBindGroup({ layout: pipelines.get(mode).written,
                        entries: storeEntries(w, i, length) });
                    break;
                case 93:
                    if (params)
                    {
                        // The Rust list has already drained. Submit commands
                        // using the old groups before releasing their buffer.
                        early('parameters grew');
                        groups.clear();
                        params.destroy();
                        params = null;
                    }
                    params = gpu.createBuffer({ size: length, usage: 72 });
                    break;
                case 5: {
                    const bytes = s[5051]*4;
                    if (bytes > indexCapacity)
                    {
                        if (bytes > BYTES)
                        {
                            throw new Error('invalid Rust index range');
                        }
                        if (index)
                        {
                            // Submit old reads before resetting the upload
                            // watermark. Retained CPU indices are unchanged.
                            sentEarly('index room grew');
                            flush(false, true, 'a submit');
                            index.destroy();
                        }
                        indexCapacity = Math.max(16384, 1 << (32-Math.clz32(bytes-1)));
                        index = gpu.createBuffer({ size: indexCapacity, usage: 24 });
                    }
                    if (!wasm.stage_indices(plan, s[5051]))
                    {
                        early('index room full');
                        if (!wasm.stage_indices(plan, s[5051]))
                        {
                            throw new Error('invalid Rust index range');
                        }
                    }
                    if (mode)
                    {
                        end('a query');
                        measuring = { set: gpu.createQuerySet({ type: 'occlusion', count: 2 }),
                            count: 0 };
                    }
                    const fresh = !pass, cleared = !last;
                    begin();
                    lists++;
                    if (!wasm.encode(plan, s.byteOffset+229376*4, length, fresh, cleared))
                    {
                        throw new Error('invalid Rust draw list');
                    }
                    if (mode)
                    {
                        resolveList(w.slice(mode >>> 2, (mode >>> 2)+3));
                    }
                    break;
                }
                // Rust has resolved names, state changes, pass boundaries, offsets
                // and pending writes. The adapter only addresses native objects.
                case 20: end('a long pass in Safari'); begin(); break;
                case 21:
                    last = pipelines.get(length);
                    pass.setPipeline(last.handle.pipeline);
                    last.constant && setConstant();
                    break;
                case 37:
                    pass && last?.constant && setConstant();
                    break;
                case 22: {
                    const at = i - s.byteOffset/4;
                    pass.setViewport(w[i+8], w[i+9], w[i+10], w[i+11], f[at+6], f[at+7]);
                    break;
                }
                case 23: pass.setScissorRect(w[i+12], w[i+13], w[i+14], w[i+15]); break;
                case 24: pass.setStencilReference(length); break;
                case 25: pass.setVertexBuffer(length, storeOf(w[i]), w[i+1]); break;
                case 26:
                    offsets[0] = w[i+2];
                    pass.setBindGroup(0, groupFor(length), offsets, 0, 1);
                    last.written && pass.setBindGroup(1, writtenHere);
                    // A count only the device knows is in the arguments (`glsl_keep.rs`).
                    mode === 1 ? pass.drawIndexedIndirect(storeOf(SCRATCH + 18), 16)
                        : mode ? pass.drawIndexed(w[i+4], w[mode >>> 2], w[i+3],
                            w[(mode >>> 2)+1] | 0) : pass.drawIndexed(w[i+4], 1, w[i+3]);
                    issued++;
                    break;
                case 33:
                    offsets[0] = w[i+2];
                    pass.setBindGroup(0, groupFor(length), offsets, 0, 1);
                    last.written && pass.setBindGroup(1, writtenHere);
                    // What a geometry shader made (`glsl_geometry.rs` Between).
                    if (last.through)
                    {
                        last.through > 8192 ? pass.drawIndirect(storeOf(SCRATCH + 14), 0)
                            : (pass.setIndexBuffer(storeOf(SCRATCH + 6), 'uint32'),
                            pass.drawIndexedIndirect(storeOf(SCRATCH + 5), 0));
                        break;
                    }
                    mode === 1 ? pass.drawIndirect(storeOf(SCRATCH + 18), last.points ? 36 : 0)
                        : last.points ? pass.draw(6, w[i+4], 0, w[i+3])
                            : pass.draw(w[i+4], mode ? w[mode >>> 2] : 1, w[i+3]);
                    issued++;
                    break;
                case 34:
                    // A zero-count indexed draw still needs a native binding.
                    if (!length && !index)
                    {
                        indexCapacity = 16384;
                        index = gpu.createBuffer({ size: indexCapacity, usage: 24 });
                    }
                    pass.setIndexBuffer(length ? storeOf(length) : index,
                        mode ? 'uint16' : 'uint32');
                    break;
                case 35: {
                    // Grow only on demand. Old draws keep their original native
                    // buffer through submit. The unfinished primitive moves too.
                    immediateAt && early('immediate vertices grew');
                    let address;
                    try
                    {
                        address = run.place(length, ROOM);
                    }
                    catch {
                        return 0;
                    }
                    if (immediateAt)
                    {
                        heap = new Uint8Array(run.memory.buffer);
                        heap.copyWithin(address, immediateAt, immediateAt+mode);
                        run.give(immediateAt);
                        stores.get(immediateName).destroy();
                    }
                    stores.set(immediateName, gpu.createBuffer({ size: length, usage: 40 }));
                    immediateAt = address;
                    immediateEnd = immediateSent = 0;
                    return address;
                }
                case 36: immediateEnd = length; break;
                case 27: queue.writeBuffer(index, length, indexBytes, length, mode); break;
                case 28: queue.writeBuffer(params, length, paramBytes, length, mode); break;
                case 30:
                    leaveStore(w[i]);
                    storesFor(w[i] | 0).set(w[i] | 0, w[i+1]);
                    break;
                case 31:
                    w[i+2]+w[i+3] > heap.byteLength && (heap = new Uint8Array(run.memory.buffer));
                    // A store's size while none is made: `storeOf`.
                    queue.writeBuffer(storeOf(w[i], w[i+3] === storesFor(w[i] | 0).get(w[i] | 0)),
                        w[i+1], heap, w[i+2], w[i+3]);
                    break;
                case 45:
                    // Another context's fence is waited for: whose frame is open goes.
                    mode === 2 ? active.get(gpu)?.()
                        : early(mode ? 'as much waits as may'
                            : 'buffer updated under draws (list)');
                    length && (immediateSent = immediateEnd = 0);
                    break;
                case 44:
                    leaveStore(length);
                    storesFor(length).delete(length);
                    break;
                case 13: return madeOf(s[P+7] & 2048 ? createKernel : createPipeline, mode);
                case 14: bind(pipelines.get(length), mode); break;
                case 15: groups.clear(); mode && letPipelinesGo(); break;
                case 55: createTransfer(i*4+mode, length); break;
                case 56: transfer(w, i, mode); break;
                case 57: copyImage(w, i, length, mode); break;
                case 58: resize(w[i], w[i+1]); break;
                case 51: selectTarget(w, i, length, mode); break;
                case 64: resizeChain(imageOf(length), mode); break;
                case 99: return storeInto(length, mode);
                // What the tessellator was asked for, told as a query is.
                case 100: {
                    const readback = gpu.createBuffer({ size: 8, usage: 9 });
                    commands().copyBufferToBuffer(storeOf(length), 16, readback, 0, 8);
                    resolves.push({ ids: [mode], readback, count: 1 });
                    break;
                }
                case 101: sources?.came(utf8.decode(
                    new Uint8Array(run.memory.buffer, i*4, length).slice())); break;
                case 63: end('a depth read beside its draws'); z.depthReadOnly = !!length; break;
                case 53:
                case 54:
                case 50: {
                    const image = imageOf(length);
                    image?.gpu && letGo(image.gpu);
                    imagesFor(length).delete(length);
                    if (op === 53 && w[i] && w[i+1])
                    {
                        keepIn(texture(length), [w[i], w[i+1]], 1, ...kept(w[i+2]));
                    }
                    break;
                }
                case 16:
                    flush(false, true, 'a submit');
                    if (mode)
                    {
                        immediateSent = immediateEnd = 0;
                    }
                    generation++;
                    break;
                case 18:
                    // The program's own thread lends nothing: its memory is as the call left it.
                    services.inThread ? guest.snapshot(given(w[i+3]), mode, indexBytes, length*4)
                        : retained(w, i, length, 4);
                    break;
                case 17: return retained(w, i, length, mode);
                case 62: leaveIndices(w, i, length, mode); break;
                case 60: textureView(w, i); break;
                case 61: snapshotPixels(w, i, mode); break;
                case 59: {
                    const t = texture(w[i]);
                    t.gpu && letGo(t.gpu);
                    t.solid = mode === 1;
                    keepIn(t, [w[i+1], w[i+2], w[i+3]], w[i+4], ...kept(w[i+5]),
                        t.solid ? '3d' : '2d');
                    break;
                }
                case 65: moveLevel(w, i); break;
                case 40:
                    allocate(texture(w[i]), w[i+1], w[i+2], !!w[i+3], w[i+4], w[i+5]);
                    break;
                case 41: writeTexture(w, i); break;
                case 42: copy(w, i, mode, length); break;
                case 11:
                    flush(mode & 2 ? 'exchanged' : true, !!(mode & 1));
                    mode & 1 && generation++;
                    break;
                case 12: return read(w[i], w[i+1], w[i+2], w[i+3], w[i+4], w[i+5],
                    w[i+6], w[i+7], mode, length === 9 ? w[i+8] : undefined);
                default: throw new Error('bad GPU opcode ' + op);
            }
        },
    };
}
