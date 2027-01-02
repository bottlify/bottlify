/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { BufferUsage, ShaderStage, TextureUsage } from '../webgpu/gpu-flags.js';
import { utf8 } from '../../../system/text.js';
import { contentName } from '../../../system/hash.js';
import { ownedBuffer } from '../../../system/buffers.js';
import { relayed } from '../internal/relayed.js';
import { CallRefused } from '../internal/lost-rooms.js';
import { D3DERR_INVALIDCALL } from '../d3d9/constants.js';
import { KeptCommands } from './kept-commands.mjs';
import { RenamedBuffers } from './renamed-buffers.mjs';
import { supportsDepthClamp, clampSteps } from './depth-clamp.mjs';
import { passState } from './pass-adapter.mjs';
import { frontImages } from './front-adapter.mjs';
import { putBytes } from '../../../system/byte-source.js';
import { queryAdapter } from './query-adapter.mjs';
import { imageAdapter, depthFormatOf } from './image-adapter.mjs';

const elementFormats = ['float32', 'float32x2', 'float32x3', 'float32x4', 'unorm8x4',
    'uint8x4', 'sint16x2', 'sint16x4', 'unorm8x4', 'snorm16x2', 'snorm16x4',
    'unorm16x2', 'unorm16x4', null, null, 'float16x2', 'float16x4'];
/** Synchronous WebGPU imports of the standalone Rust device. No D3D command interpretation. */
const topology = ['line-list', 'line-strip', 'triangle-list', 'triangle-strip'];
/** @type {any} */
const format = [undefined, 'uint16', 'uint32'];
const stencilOps = [null, 'keep', 'zero', 'replace', 'increment-clamp', 'decrement-clamp',
    'invert', 'increment-wrap', 'decrement-wrap'];
const blendOps = [null, 'add', 'subtract', 'reverse-subtract', 'min', 'max'];
const compare = [undefined, 'never', 'less', 'equal', 'less-equal', 'greater', 'not-equal',
    'greater-equal', 'always'];
const face = ['none', 'back', 'front'];
const factor = [undefined, 'zero', 'one', 'src', 'one-minus-src', 'src-alpha',
    'one-minus-src-alpha', 'dst-alpha', 'one-minus-dst-alpha', 'dst', 'one-minus-dst',
    'src-alpha-saturated', null, null, 'constant', 'one-minus-constant'];

/**
 * A vertex layout the core made, by stream: of each location where it is, the stream in the low
 * half, and its kind, 255 for none.
 *
 * @param {Uint32Array} pairs @param {Uint32Array} [read]  the locations the shader has, all if left
 */
function attributesOf(pairs, read){
    /** @type {any[][]} */
    const attrs = [[]];
    /** @type {number[]} */
    const streams = [];
    for (let shaderLocation = 0; shaderLocation < pairs.length / 2; shaderLocation++)
    {
        const at = pairs[2 * shaderLocation], kind = pairs[2 * shaderLocation + 1];
        if (kind !== 255 && read?.[shaderLocation] !== 0)
        {
            const stream = at & 65535;
            attrs[stream] ?? streams.push(stream);
            (attrs[stream] ??= []).push({ shaderLocation, offset: at >>> 16,
                format: elementFormats[kind] });
        }
    }
    return { attrs, streams };
}

/** What the thread's devices spent on work that can hold it: how often, and the milliseconds in
 * all and at the worst. The runs of records are the phase profile's: a clock read is made anew. */
const spent = (/** @type {string} */ name)=>({ name, calls: 0, ms: new Float64Array(2) });
const TAKEN = spent('textures taken for a fence');
const TRANSLATED = spent('shaders translated'), PIPELINES = spent('pipelines asked for');
const MODULES = spent('shader modules asked for');
/** The last ten pipelines asked for: of which shaders, how many modules with it, at which frame.
 * One in the midst of play is a hitch, the GPU's process having to build it. @type {string[]} */
const LATELY = [];
const BACK = spent('back buffers read back'), TARGETS = spent('other targets read back');
/** @param {typeof TAKEN} on @param {number} from  when it began */
function spend(on, from){
    const took = performance.now() - from;
    on.calls++;
    on.ms[0] += took;
    on.ms[1] = Math.max(on.ms[1], took);
}
/** What ended a pass before its frame did, how often: each costs a tiled GPU the load and the
 * store of its targets. @type {Map<string, number>} */
const CUTS = new Map();
/** What made each submit past a frame's one, likewise. @type {Map<string, number>} */
const SUBMITS = new Map();
/** @param {Map<string, number>} of */
const tallied = of=>[...of].sort((a, b)=>b[1] - a[1])
    .map(([why, count])=>`${why} ${count}`).join(', ') || 'none';
/** What each device of the thread holds, said when asked. @type {Set<() => string>} */
const HELD = new Set();
/** Their line of a report. */
export const spentLine = ()=>[
    ...[TAKEN, TRANSLATED, MODULES, PIPELINES, BACK, TARGETS].map(
        ({ name, calls, ms: [ms, worst] })=>`${name} ${calls} in ${Math.round(ms)} ms, `
            + `the longest ${worst.toFixed(1)}`),
    `pipelines lately: ${LATELY.join(', ') || 'none'}`,
    `passes ended by: ${tallied(CUTS)}`, `submits for: ${tallied(SUBMITS)}`,
    ...[...HELD].map(held=>held())].join('; ');

/** A target's use: drawn into, and copied from and to. */
const DRAWN_AND_COPIED = TextureUsage.RENDER_ATTACHMENT | TextureUsage.COPY_SRC
    | TextureUsage.COPY_DST;
/** Where the words of a draw are that are no small integers (`DrawWords` in lib.rs): its key, the
 * viewport with its two depths, and the scissor. */
export const DRAW_WORDS = Object.freeze({ key: 0, view: 1, scissor: 7 });
/** An area's, in the order of `merge_dirty`'s. */
const SIDES = ['left', 'top', 'right', 'bottom', 'front', 'back'];
/** Why the core refuses, by its code. */
const REASONS = ['invalid record, resource or state', 'unsupported command or value',
    'batch or resource capacity exceeded', 'unavailable shader'];
const UNAVAILABLE = -4;
const reasonOf = (/** @type {number} */ code)=>REASONS[-code - 1];
const UPLOADS = Object.freeze({ layer: 'graphics', purpose: 'uploads of Direct3D in Rust' });
/** The most arenas a submit fills, 2 MB each, and the submits one is kept unused. */
const ARENAS = 16, SPARE_SUBMITS = 120;
/** What each of the two gathered writes holds at most. */
const LANE = 1 << 18;

/**
 * @param {any} device @param {WebAssembly.Module} compiledModule @param {number} width
 * @param {number} height
 */
export function createProbeSync(device, compiledModule, width, height,
    /** @type {any} */ options = {})
{
    const refusalAnswer = options.refusalAnswer ?? D3DERR_INVALIDCALL;
    const { core, letGo } = relayed(compiledModule, { gpu: {
        upload: uploadAlone, clear: alone('Clear', clear),
        submit: submitAlone,
        stretch: alone('StretchRect', stretch), clear_rect: alone('Clear', clearRect), refused,
        draw: drawAlone,
        make_buffer: makeBuffer, write_buffer: writeBuffer,
        read_buffer: readBuffer, drop_buffer: dropBuffer, idle_buffer: idleBuffer } });
    options.refused && core.leave_out_refused();
    if (core.reset(width, height) !== 0)
    {
        throw new RangeError('Bad D3D9 probe extent');
    }
    core.auto_depth(Number(options.autoDepth ?? true));
    /** The bytecode of every shader the program created, by its name, for a text to be made before
     * a draw: each once, and kept, as a level come back to creates the same. */
    const programs = new Map();
    /** A shader the program has, which nothing is made for yet. @param {Uint32Array} tokens */
    function knowShader(tokens){
        const name = contentName(tokens);
        programs.has(name) || programs.set(name, tokens);
        sources?.came(name);
        return name;
    }
    /**
     * Translates a program's words, or a transformed vertex without any, in the one way a draw
     * asks for: how long the text is, or why there is none.
     *
     * @param {any} tokens @param {number} decl
     * @param {any[]} how  `[flags]` of a text for every draw, or `[flags, points, requested, fvf]`;
     *     and the kinds of its reads
     */
    function translate(tokens, decl, [[flags, points, requested, fvf], styles]){
        const began = performance.now(), count = tokens?.length;
        tokens && new Uint32Array(core.memory.buffer, core.token_input(), count).set(tokens);
        styles && new Uint32Array(core.memory.buffer, core.style_input(), 16).set(styles);
        const length = !tokens ? core.compile_transformed(decl, requested)
            : points === undefined ? core.compile_shader(count, flags)
                : decl ? core.compile_vertex(count, decl, points, requested)
                    : core.compile_fvf(count, fvf, points, requested);
        spend(TRANSLATED, began);
        return length;
    }
    const textMade = (/** @type {number} */ length)=>
        utf8.decode(new Uint8Array(core.memory.buffer, core.wgsl(), checked(length)));
    /** What a text is made from, as the next run or another build of ours finds it again. */
    // cold: once a text is translated.
    const sourceOf = (/** @type {any} */ program, /** @type {any} */ decl, /** @type {any} */ how)=>
        JSON.stringify([program ?? 0, declarations.get(decl)?.name ?? 0, how]);
    /** @param {string} source  one of `sourceOf`'s, and the uses its lines are marked for */
    function textOf(source){
        const [from, ...uses] = source.split('+');
        // cold: once a recipe of another run is tried.
        const [program, layout, how] = JSON.parse(from);
        const decl = layout && [...declarations].find(([, { name }])=>name === layout)?.[0];
        if (program && !programs.has(program) || decl === undefined)
        {
            return null;
        }
        const length = translate(programs.get(program), decl, how);
        return length > 0 ? uses.reduce(marked, { code: textMade(length), name: from }).code : null;
    }
    const sources = device.sources?.(options.translator ?? '', textOf);
    const start = core.input(), capacity = core.capacity();
    let input = new Uint8Array(core.memory.buffer, start, capacity);
    const com = options.comBindings ? core.com_changes() / 4 : 0;
    const managed = com && core.managed_region ? core.managed_region() / 4 : 0;
    let syncingManaged = false;
    // Only the bounds cross the ABI. Reuse the pending object until the
    // consumer takes it, never retain a caller's rectangle or packet scratch.
    const empty = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity,
        front: Infinity, back: -Infinity };
    const whole = { left: 0, top: 0, right: Infinity, bottom: Infinity };
    let dirtyWords = new Float64Array(core.memory.buffer);
    const areas = core.merged_areas?.() / 8;
    /** @param {number} at @param {any} area @param {any} depth */
    const putArea = (at, area, depth)=>{
        for (let k = 0; k < SIDES.length; k++)
        {
            dirtyWords[areas + at + k] = k < 4 || depth ? area[SIDES[k]] : 0;
        }
    };
    /**
     * @param {number} w @param {number} h @param {any} depth @param {any} faces
     * @param {number} side @param {number} level @param {any} held @param {any} area
     * @param {any} [spare]  a mark nobody reads any more, to be filled again
     */
    function mergeDirty(w, h, depth, faces, side, level, held, area, spare){
        putArea(0, area ?? empty, depth);
        putArea(6, typeof held === 'symbol' ? whole : held ?? empty, depth);
        const ptr = core.merge_dirty(w, h, depth, faces, side, level, +(area != null));
        if (!ptr)
        {
            return null;
        }
        if (ptr === 1)
        {
            return held;
        }
        const at = ptr / 8;
        const mark = held ?? spare ?? {};
        for (let k = 0; k < (depth ? 6 : 4); k++)
        {
            mark[SIDES[k]] = dirtyWords[at + k];
        }
        return mark;
    }
    const objectStart = core.objects();
    const objectCapacity = core.object_capacity();
    let list = new Uint32Array(core.memory.buffer, objectStart, objectCapacity);
    /** The fixed stages among the shaders a draw's pipelines are kept by. */
    const ownStages = {};
    core.lazy_buffers(Number(Boolean(options.readBuffer)));
    const newColor = ()=>device.createTexture({ label: 'target', format: 'bgra8unorm',
        size: [width, height], usage: DRAWN_AND_COPIED | TextureUsage.TEXTURE_BINDING });
    const depthOf = (kind = 75)=>depthFormatOf(core.default_depth_format(kind), kind);
    let defaultZ = depthOf(options.autoDepthFormat || 75);
    const newDepth = ()=>device.createTexture({ format: defaultZ, size: [width, height],
        usage: DRAWN_AND_COPIED | (options.readDepth ? TextureUsage.TEXTURE_BINDING : 0) });
    /** @param {any} z */
    const hasStencil = z=>z?.gpu.format === 'depth24plus-stencil8';
    let texture = newColor(), depth = newDepth();
    let state = new Uint32Array(core.memory.buffer);
    let floats = new Float32Array(core.memory.buffer);
    let words = new Int32Array(core.memory.buffer);
    // Keep room for the full uniform binding at the final dynamic offset.
    // Max float registers + viewport/point or alpha + 16 integer and
    // four packed boolean registers. Only the active prefixes are uploaded.
    const vertexFloats = core.configure_vertex_processing(options.vertexProcessing ?? 0);
    const vsBytes = (256 + 2 + 20 + 6) * 16, highBytes = (vertexFloats - 256) * 16;
    const fixedBytes = (128 + 8*4 + 8*16 + 8*4 + 8*12 + 6*4 + 32*28)*4;
    const groupLayout = device.createBindGroupLayout({ entries: [{ binding: 0,
        visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT,
        buffer: { hasDynamicOffset: true, minBindingSize: fixedBytes } }] });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [groupLayout] });
    /** @param {any} visibility @param {number[]} sizes */
    const registers = (visibility, ...sizes)=>{
        const bind = device.createBindGroupLayout({ entries: sizes.map((size, binding)=>({ binding,
            visibility, buffer: { hasDynamicOffset: true, minBindingSize: size } })) });
        return { bind, sizes, uniform: null, modules: new Map() };
    };
    // Registers past the hardware's are a block of their own, which draws share.
    const vertex = registers(ShaderStage.VERTEX, vsBytes, ...highBytes ? [highBytes] : []);
    const pixel = registers(ShaderStage.FRAGMENT, (225 + 20 + 2 + 4) * 16);
    /** @type {any} */
    let mixedLayout;
    const programLayout = device.createPipelineLayout({
        bindGroupLayouts: [vertex.bind, pixel.bind] });
    const offsets = new Uint32Array(2);
    const pipelines = new Map();
    /** @type {any[]} */
    const resources = [];
    // A submit's uploads, in as many buffers as they need: with one full the next is taken, and
    // neither a submit nor the pass's end is made for it. One of them unused for a while goes.
    /** @type {any[]} */
    const arenas = [];
    /** @type {any} */
    let arena;
    /** @type {any} */
    let group;
    let arenaAt = 0, spare = 0;
    /** @param {number} at */
    function useArena(at){
        if (!arenas[at])
        {
            const buffer = device.createBuffer({ label: 'uploads',
                size: input.byteLength * 2 + Math.max(fixedBytes, vsBytes, highBytes),
                usage: BufferUsage.VERTEX | BufferUsage.INDEX | BufferUsage.UNIFORM
                    | BufferUsage.COPY_DST | BufferUsage.COPY_SRC });
            const bound = (/** @type {any} */ bind, /** @type {number[]} */ sizes)=>
                device.createBindGroup({ layout: bind, entries: sizes.map((size, binding)=>({
                    binding, resource: { buffer, size } })) });
            arenas[at] = { buffer, fixed: bound(groupLayout, [fixedBytes]), blits: new WeakMap(),
                vertex: bound(vertex.bind, vertex.sizes), pixel: bound(pixel.bind, pixel.sizes) };
        }
        const own = arenas[arenaAt = at];
        arena = resources[0] = own.buffer;
        group = own.fixed;
        vertex.uniform = own.vertex;
        pixel.uniform = own.pixel;
    }
    useArena(0);
    /** @type {any} */
    let zeroPoint;
    /** @type {any} */
    let zeroStream;
    // Runs can share an encoder and an upload. Each run gets disjoint
    // offsets until submission. A new write to a consumed vertex/index
    // buffer must stay behind every draw that uses the previous contents.
    const packed = new Uint8Array(ownedBuffer(UPLOADS, input.byteLength * 2));
    const packedWords = new Uint32Array(packed.buffer);
    /**
     * Small uniforms and vertex updates arrive dozens of times a frame.
     * Preserve all bits, including NaNs, without allocating a view per packet.
     *
     * @param {number} ptr @param {number} bytes @param {number} dest
     */
    function pack(ptr, bytes, dest){
        if (bytes <= 65536 && !((ptr | bytes | dest) & 3)
            && ptr + bytes <= state.byteLength)
        {
            const end = (ptr + bytes) >>> 2;
            let out = dest >>> 2;
            for (let i = ptr >>> 2; i < end; i++) packedWords[out++] = state[i];
            return;
        }
        packed.set(new Uint8Array(core.memory.buffer, ptr, bytes), dest);
    }
    const wordEach = ()=>new Uint32Array(core.buffer_slots() + 1);
    // By buffer, the last is the submit whose kept draws read it last.
    const staged = wordEach(), renamed = wordEach(), consumed = wordEach();
    let used = 0, baseOffset = 0, serial = 1;
    /** Where Rust reads which submit is being gathered. */
    const submitWord = core.submit_number() / 4;
    state[submitWord] = serial;
    /** @type {any} */
    const stats = { passes: 0, programmable: 0, draws: 0, uploads: 0, bytes: 0, submits: 0,
        shaderCreates: 0, shaderHits: 0, liveShaders: 0,
        pipelineCreates: 0, pipelineHits: 0, liveImages: 0, textureWrites: 0,
        mipsGenerated: 0, mipPasses: 0,
        stretchCopies: 0, stretchDraws: 0, textureGroups: 0, textureGroupHits: 0,
        bufferWrites: 0, bufferBytes: 0, liveBuffers: 0, stagedWrites: 0, stagedBytes: 0 };
    const { onScreen } = options;
    const front = frontImages(device, stats, onScreen);
    // Encoded at the submit, once all that its passes read is uploaded.
    const encoder = new KeptCommands(device);
    const ahead = new KeptCommands(device);
    const renames = new RenamedBuffers(device, stats, ahead);
    /** @param {any} target */
    function writing(target, discard = false){
        const current = target?.gpu === texture;
        const kept = front.writing(target, discard, encoder);
        if (current)
        {
            texture = target.gpu;
        }
        if (target?.gpu)
        {
            onScreen?.wrote(target.gpu);
        }
        return kept;
    }
    /** @param {any} surface @param {boolean} [discard] */
    function written(surface, discard){
        if (front.shows(surface))
        {
            finishPass('the picture shown is drawn over');
        }
        if (writing(surface, discard))
        {
            images.markRead(surface);
        }
    }
    const drawState = passState(stats);
    /**
     * Draws by what shades a pixel of them: the program's shader or an entry of the fixed
     * stages', and what has the GPU test depth after it.
     *
     * @type {Record<string, number[]>}
     */
    const shades = {};
    const held = ()=>{
        const [draws, soft, own, far] = new Float64Array(core.memory.buffer, core.vertex_sent(), 4);
        return `${images.held()}; ${stats.liveShaders} shader modules; vertex shaders: ${
            draws} draws, ${soft} in software, ${Math.round(own / draws)} B of constants each and ${Math.round(far / draws)} past c255,`
            + ` written up to c${core.highest_written()}; pixel stages: ${
                Object.entries(shades).join('; ')}`;
    };
    HELD.add(held);
    const queries = queryAdapter(device, options);
    const images = imageAdapter(device, core, stats, options, texture, depth, checked, unsigned,
        regenerate, ()=>{
            finishPass('an image copied or made');
            return encoder;
        }, stageTexels);
    /** @param {number} slot @param {any} bytes @param {any} index */
    function makeBuffer(slot, bytes, index){
        sizes[slot] = bytes;
        usages[slot] = BufferUsage.COPY_DST | BufferUsage.COPY_SRC
            | (index ? BufferUsage.INDEX : BufferUsage.VERTEX);
        idled[slot] = 0;
        stats.liveBuffers++;
        refreshViews();
    }
    /** Each storage's, for the buffer it has once something is written or drawn from. */
    const sizes = wordEach(), usages = wordEach();
    /** Whether a storage had one before: written whole again, it takes what another left. */
    const idled = new Uint8Array(4097);
    /** @param {number} slot */
    function bufferOf(slot){
        return resources[slot] ??= (idled[slot] ? renames.taken(sizes[slot], usages[slot]) : null)
            ?? device.createBuffer({ label: usages[slot] & BufferUsage.INDEX ? 'd3d9 indices'
                : 'd3d9 vertices', size: sizes[slot], usage: usages[slot] });
    }
    /**
     * Takes a storage's buffer from it. One a command of the submit being made reads or writes, a
     * copy that fills it as well as a draw, is another's only once that has gone. Bytes gathered
     * for any other are read by nothing.
     *
     * @param {number} slot @param {(buffer: any) => void} free  what becomes of any other
     */
    function leave(slot, free){
        const buffer = resources[slot], lane = laneOf(slot);
        if (consumed[slot] === serial || renamed[slot] === serial || staged[slot] === serial)
        {
            if (lane)
            {
                writeLane(lane);
            }
            renames.retire(buffer);
        }
        else
        {
            if (lane)
            {
                lane.bytes = 0;
            }
            if (buffer)
            {
                free(buffer);
            }
        }
        consumed[slot] = renamed[slot] = staged[slot] = 0;
        resources[slot] = null;
    }
    const giveOut = (/** @type {any} */ buffer)=>renames.release(buffer);
    const destroy = (/** @type {any} */ buffer)=>buffer.destroy();
    /** @param {number} slot */
    function idleBuffer(slot){
        idled[slot] = resources[slot] ? 1 : idled[slot];
        leave(slot, giveOut);
    }
    function refreshViews(){
        if (input.buffer !== core.memory.buffer)
        {
            dirtyWords = new Float64Array(core.memory.buffer);
            state = new Uint32Array(core.memory.buffer);
            floats = new Float32Array(core.memory.buffer);
            words = new Int32Array(core.memory.buffer);
            input = new Uint8Array(core.memory.buffer, start, capacity);
            list = new Uint32Array(core.memory.buffer, objectStart, objectCapacity);
        }
    }
    /** What a buffer's reader is lent: room for the bytes brought, and what puts them over the
     * mirror and answers where the first that differs is, -1 for none (`merge_bytes`). */
    const readStatus = { complete: false, room: core.texel_capacity(), at: core.texels(),
        merge: core.merge_bytes, end: core.merged_end };
    /**
     * @param {number} id @param {number} address @param {number} offset @param {number} size
     * @param {number} ptr @param {number} length @param {number} out
     */
    function readBuffer(id, address, offset, size, ptr, length, out){
        readStatus.complete = false;
        const src = options.readBuffer(id >>> 0, address, offset, size, core.memory.buffer,
            ptr, length, readStatus);
        if (src == null)
        {
            return readStatus.complete ? 2 : 0;
        }
        if (Number.isInteger(src.start) && Number.isInteger(src.end))
        {
            state[out >>> 2] = unsigned(src.start);
            state[(out >>> 2) + 1] = unsigned(src.end);
            return readStatus.complete ? 3 : 1;
        }
        if (!(src instanceof Uint8Array) || src.byteLength !== size)
        {
            throw new RangeError('Bad deferred D3D9 buffer length for ' + (id >>> 0));
        }
        new Uint8Array(core.memory.buffer, ptr + offset, size).set(src);
        return 1;
    }
    // Unused space at the end of the packed upload gathers what a program appends to two buffers
    // in turn, its vertices and its indices, into a write of each. It is copied at the write, as
    // the CPU mirror may change again.
    const scratch = Math.max(0, packed.length - 2 * LANE);
    const lanes = [scratch, scratch + LANE].map(at=>({ at, slot: 0, offset: 0, bytes: 0 }));
    let turn = 0;
    /** @param {typeof lanes[number]} lane */
    function writeLane(lane){
        if (lane.bytes)
        {
            device.queue.writeBuffer(bufferOf(lane.slot), lane.offset, packed.buffer, lane.at,
                lane.bytes);
            stats.bufferWrites++;
            stats.bufferBytes += lane.bytes;
            lane.bytes = 0;
        }
    }
    function writeAppends(){
        writeLane(lanes[0]);
        writeLane(lanes[1]);
    }
    /** The lane that holds a buffer's bytes, if one does. @param {number} slot */
    const laneOf = slot=>(lanes[0].bytes && lanes[0].slot === slot ? lanes[0]
        : lanes[1].bytes && lanes[1].slot === slot ? lanes[1] : null);
    /** @param {number} slot @param {number} offset @param {number} ptr @param {number} bytes */
    function append(slot, offset, ptr, bytes){
        const own = laneOf(slot);
        const lane = own ?? lanes[turn];
        if (!own || offset !== lane.offset + lane.bytes || lane.bytes + bytes > LANE)
        {
            writeLane(lane);
            lane.slot = slot;
            lane.offset = offset;
            // The other's, for the next buffer that has none.
            turn = lane === lanes[0] ? 1 : 0;
        }
        pack(ptr, bytes, lane.at + lane.bytes);
        lane.bytes += bytes;
    }
    /**
     * Bytes for a buffer: Rust says whether a kept draw reads them, and is told what became of
     * the storage where one does (`write_buffer` in buffers.rs).
     *
     * @param {number} slot @param {number} offset @param {number} ptr @param {number} bytes
     * @param {number} free @param {number} below  where what is written now or next begins
     * @param {number} above  and where it ends
     */
    function writeBuffer(slot, offset, ptr, bytes, free, below, above){
        if (free && renamed[slot] === serial)
        {
            // The copy that filled this buffer has yet to run: the write
            // follows it, ahead of every pass as well.
            if (roomFor(bytes))
            {
                stage(ahead, slot, offset, ptr, bytes);
                return 0;
            }
            drain('a write past an arena');
        }
        else if (free && used <= scratch && bytes <= LANE)
        {
            append(slot, offset, ptr, bytes);
            return 0;
        }
        const lane = laneOf(slot);
        if (lane)
        {
            writeLane(lane);
        }
        let became = 0;
        if (!free)
        {
            became = 1;
            if (!rename(slot, below, above))
            {
                // Past what a submit may copy: vertices are updated between two
                // passes, indices, which no kept draw may see written, by a submit.
                if (!(usages[slot] & BufferUsage.INDEX)
                    && roomFor(bytes))
                {
                    finishPass('vertices written past the room for copies');
                    stage(encoder, slot, offset, ptr, bytes);
                    staged[slot] = serial;
                    return 2;
                }
                drain('indices written past the room for copies');
            }
        }
        device.queue.writeBuffer(bufferOf(slot), offset, core.memory.buffer, ptr, bytes);
        stats.bufferWrites++;
        stats.bufferBytes += bytes;
        return became;
    }
    /** Room for more in the packed upload, what is gathered at its end written if it is in the
     * way. @param {number} bytes */
    function roomFor(bytes){
        if (used + bytes > packed.length && bytes <= packed.length)
        {
            nextArena();
        }
        if (used + bytes > scratch)
        {
            writeAppends();
        }
        return bytes <= packed.length;
    }
    /**
     * Arena offsets and dirty ranges are DWORD-aligned.
     *
     * @param {any} commands @param {number} slot @param {number} offset @param {number} ptr
     * @param {number} bytes
     */
    function stage(commands, slot, offset, ptr, bytes){
        pack(ptr, bytes, used);
        commands.copyBufferToBuffer(arena, used, bufferOf(slot), offset, bytes);
        used += bytes;
        stats.stagedWrites++;
        stats.stagedBytes += bytes;
    }
    /**
     * Texels for a level the kept draws read: a copy between two passes, its
     * rows as wide apart as a copy takes them. Past the arena's room they have
     * a buffer of their own: a run being drawn has its offsets in the arena,
     * so nothing is submitted here.
     *
     * @param {any} to @param {any} source @param {any} shape @param {number[]} size
     * @param {number} rowBytes @param {number} rows
     */
    function stageTexels(to, source, shape, size, rowBytes, rows){
        const row = (rowBytes + 255) & ~255, layers = size[2] ?? 1, bytes = row * rows * layers;
        const fits = ((used + 255) & ~255) + bytes <= packed.length;
        const own = fits ? null : device.createBuffer({ label: 'texels', size: bytes,
            usage: BufferUsage.COPY_SRC, mappedAtCreation: true });
        const at = own ? 0 : (used + 255) & ~255;
        if (!own)
        {
            writeAppends();
        }
        const room =
            own ? new Uint8Array(own.getMappedRange()) : packed;
        const pitch = shape.bytesPerRow, slice = pitch * (shape.rowsPerImage ?? rows);
        const begin = shape.offset ?? 0;
        // A layer whole and its rows then moved apart, from the last: a view of each was most of
        // what a frame's texels left for the collector.
        const spreads = pitch <= row && layers === 1;
        for (let z = 0; z < layers; z++)
        {
            if (spreads)
            {
                putBytes(room, at, source, begin, (rows - 1) * pitch + rowBytes);
            }
            for (let y = rows - 1; y >= 0; y--)
            {
                const place = at + (z * rows + y) * row;
                const from = z * slice + y * pitch;
                if (spreads)
                {
                    room.copyWithin(place, at + from, at + from + rowBytes);
                }
                else
                {
                    room.set(source.subarray(begin + from, begin + from + rowBytes), place);
                }
            }
        }
        if (own)
        {
            own.unmap();
            renames.spend(own);
        }
        else
        {
            used = at + bytes;
        }
        finishPass('texels written that a draw reads');
        encoder.copyBufferToTexture({ buffer: own ?? arena, offset: at, bytesPerRow: row,
            rowsPerImage: rows }, { ...to, origin: [...to.origin] }, [...size]);
        stats.stagedWrites++;
        stats.stagedBytes += bytes;
    }
    /**
     * A buffer updated between two passes is copied from no more: the copy
     * runs ahead of them.
     *
     * @param {number} slot @param {number} below @param {number} above
     */
    function rename(slot, below, above){
        const next = staged[slot] === serial ? null
            : renames.rename(bufferOf(slot), below, above);
        if (!next)
        {
            return false;
        }
        renamed[slot] = below > 0 || above < next.size ? serial : 0;
        resources[slot] = next;
        consumed[slot] = 0;
        return true;
    }
    /** @param {number} slot */
    function dropBuffer(slot){
        leave(slot, destroy);
        stats.liveBuffers--;
    }
    /** What the program wrote into targets under locks and is not on the GPU yet: each is
     * taken up once its bytes are lent. @type {{ lent: () => boolean, take: () => void }[]} */
    const owed = [];
    /** Before the core is given work, or asked for what it drew. */
    function settleOwed(){
        for (let k = 0; k < owed.length;)
        {
            if (owed[k].lent())
            {
                // cold: after a lock that wrote into a target.
                owed.splice(k, 1)[0].take();
            }
            else
            {
                k++;
            }
        }
    }
    let passDraws = 0;
    /** @type {any} */
    let pass;
    const paired = new WeakMap();
    /** @param {any} vs @param {any} ps */
    function cacheFor(vs, ps){
        let byPixel = paired.get(vs);
        if (!byPixel)
        {
            paired.set(vs, byPixel = new WeakMap());
        }
        let cache = byPixel.get(ps);
        if (!cache)
        {
            byPixel.set(ps, cache = new Map());
        }
        return cache;
    }
    /** @param {number} bits */
    function stencilFace(bits){
        return bits ? { compare: compare[bits >> 12 & 15], failOp: stencilOps[bits & 15],
            depthFailOp: stencilOps[bits >> 4 & 15], passOp: stencilOps[bits >> 8 & 15] }
            : undefined;
    }
    /** @param {number} bits @param {number} operation */
    function blendPart(bits, operation){
        const src = bits & 15;
        if (src === 12 || src === 13)
        {
            bits = src === 12 ? 0x65 : 0x56;
        }
        return { operation: blendOps[operation],
            srcFactor: operation >= 4 ? 'one' : factor[bits & 15],
            dstFactor: operation >= 4 ? 'one' : factor[bits >> 4 & 15] };
    }
    /**
     * @param {number} key @param {any} stride @param {any} vs @param {any} ps
     * @param {any} variantInfo @param {any} sampled @param {any} targets @param {number} at
     */
    function pipeline(key, stride, vs, ps, variantInfo, sampled, targets, at){
        const cache = vs || ps ? cacheFor(vs ?? ownStages, ps ?? ownStages) : pipelines;
        const stencil = state[at + 56] && hasStencil(targets.z) ? state[at + 50] : 0;
        const stencilReadMask = stencil ? state[at + 51] : 0;
        const stencilWriteMask = stencil ? state[at + 52] : 0;
        const slope = key & 2 ? floats[at + 54] : 0;
        // A WebGPU depthBias step varies by backend and backing format.
        // Keep D3D9's normalized value in both the cache and the shader.
        const exact = targets.z && (key & 2) ? floats[at + 104] : 0;
        // In the pipeline, never by the shader: one that writes depth has the GPU test it late.
        // In whole steps of the format, less than one being one, or each number is a pipeline.
        const all = targets.z?.gpu.format === 'depth16unorm' ? 65536 : 16777216;
        const bias = exact && Math.sign(exact) * Math.max(1, Math.round(Math.abs(exact) * all));
        const clamp = bias !== 0 && slope === 0
            && supportsDepthClamp(device, targets.z.gpu.format, exact);
        const separate = key >> 16 & 255 && state[at + 105] & 65536 ? state[at + 105] : 0;
        const ccw = stencil && state[at + 108] & 65536 ? state[at + 108] : stencil;
        const masks = targets.colors.length > 1 ? state[at + 106] : 0;
        const operation = key >> 16 & 255 ? state[at + 55] : 1;
        // The alpha test is on and can fail, or a device of Direct3D 7 has colour keys.
        const tested = Boolean(options.readDepth) || state[at + 47] !== 0 && state[at + 45] !== 8;
        // A small integer bucket avoids boxing key * 65536 + stride on hits.
        // Stride is checked alongside the other immutable descriptor fields.
        const signature = variantInfo?.signature ?? (!vs && (state[at + 109] & 0xffff4fbe));
        const extra = variantInfo?.streams;
        const prior = cache.get(key);
        for (let item = prior; item; item = item.next)
        {
            if (item.stride !== stride || item.signature !== signature
                || item.targets !== targets.signature
                || item.stencil !== stencil || item.readMask !== stencilReadMask
                || item.writeMask !== stencilWriteMask || item.slope !== slope
                || item.bias !== bias || item.clamp !== clamp || item.separate !== separate
                || item.tested !== tested || item.shape !== state[at + 112]
                || item.ccw !== ccw || item.masks !== masks
                || item.operation !== operation || item.layout !== sampled?.layout)
            {
                continue;
            }
            let matches = true;
            if (extra)
            {
                for (let i = 0; i < extra.length; i++)
                {
                    if (item.streams[i] !== state[at + 60 + (extra[i] - 1) * 3])
                    {
                        matches = false;
                        break;
                    }
                }
            }
            if (matches)
            {
                stats.pipelineHits++;
                return item.pipeline;
            }
        }
        return buildPipeline(key, stride, vs, ps, variantInfo, sampled, targets, at, cache,
            prior, stencil, stencilReadMask, stencilWriteMask, slope, operation,
            bias, clamp, separate, ccw, masks, tested);
    }
    /**
     * Keep descriptor callbacks and their captured locals off the hit path.
     *
     * @param {number} key @param {number} stride @param {any} vs @param {any} ps
     * @param {any} variantInfo @param {any} sampled @param {any} targets @param {number} at
     * @param {any} cache @param {any} prior @param {number} stencil
     * @param {number} stencilReadMask @param {number} stencilWriteMask @param {number} slope
     * @param {number} operation @param {number} bias @param {boolean} clamp
     * @param {number} separate @param {number} ccw @param {number} masks @param {boolean} tested
     */
    function buildPipeline(key, stride, vs, ps, variantInfo, sampled, targets, at, cache,
        prior, stencil, stencilReadMask, stencilWriteMask, slope, operation,
        bias, clamp, separate, ccw, masks, tested)
    {
        const all = targets.z?.gpu.format === 'depth16unorm' ? 65536 : 16777216;
        const screen = (key & 16) !== 0;
        const plain = (key & 0x1000000) !== 0;
        const factors = blendPart(key >> 16, operation);
        const alpha = separate ? blendPart(separate, separate >> 8 & 15) : factors;
        /** @type {any} */
        const signature = !vs && (state[at + 109] & 0xffff4fbe);
        const normal = signature & 16;
        const specular = signature & 128;
        const which = sampled?.fixed;
        const mixed = !vs && !!ps;
        const fixedStage = !vs && !!which;
        const point = !vs && Boolean((key >>> 26 & 3));
        const attributes = variantInfo?.attrs[0] ?? attributesOf(new Uint32Array(
            core.memory.buffer, core.fvf_attributes(key, state[at + 109], Number(!!vs),
                Number(fixedStage || mixed || point)), 26)).attrs[0];
        const baseEntry = vs ? 'vs_main' : normal ? plain ? 'plainNormal' : 'modelNormal'
            : plain ? screen ? 'screenPlain' : 'plain' : screen ? 'screen' : 'model';
        const many = !!which && state[at + 110] > 2;
        const entryPoint = mixed ? 'fixedForPixel' : many && !vs ? 'texturedMany'
            : fixedStage || point ? 'textured'
                : specular ? baseEntry + 'Spec' : baseEntry;
        const buffers = [{ arrayStride: stride, stepMode: (key >>> 26 & 3) ? 'instance' : 'vertex',
            attributes }];
        if (variantInfo)
        {
            for (const stream of variantInfo.streams)
            {
                const bits = state[at + 60 + (stream - 1) * 3];
                buffers.push({ arrayStride: bits & 65535,
                    stepMode: (key >>> 26 & 3) || bits & 65536 ? 'instance' : 'vertex',
                    attributes: variantInfo.attrs[stream] });
            }
        }
        if (stride && variantInfo?.lastOffset >= stride)
        {
            // WebGPU limits each attribute to one stride. Reuse the same
            // resource for the next record, after any secondary streams.
            const first = buffers[0];
            const attrs = first.attributes;
            first.attributes = attrs.filter((/** @type {any} */ a)=>a.offset < stride);
            buffers.push({ arrayStride: stride, stepMode: first.stepMode,
                attributes: attrs.filter((/** @type {any} */ a)=>a.offset >= stride)
                    .map((/** @type {any} */ a)=>({ ...a, offset: a.offset - stride })) });
        }
        if (fixedStage || mixed || point)
        {
            // Alias unused inputs to the first position word. Their values
            // are masked out by the FVF in the fixed-function shader.
            const attrs = buffers[0].attributes = buffers[0].attributes.slice();
            const read = new Set(buffers.flatMap(b=>b.attributes).map(a=>a.shaderLocation));
            for (let loc = 1; loc <= 12; loc++)
            {
                read.has(loc) || attrs.push({ shaderLocation: loc, offset: 0, format: 'float32' });
            }
        }
        if (mixed && !sampled)
        {
            mixedLayout ??= device.createPipelineLayout({
                bindGroupLayouts: [groupLayout, pixel.bind] });
        }
        stats.pipelineCreates++;
        // An attachment can stay bound even if this shader does not
        // write it. WebGPU requires a zero write mask in that case.
        const outputs = ps?.outputs ?? 1;
        const flat = (key & 0x10000000) !== 0;
        const clip = (key & 0x20000000) !== 0;
        const level = many ? 2 : Number((key & 0x40000000) !== 0);
        const entry = which || (ps ? 'ps_main' : !vs ? 'shade'
            : variantInfo?.fog ? 'diffuseFog' : 'diffuse');
        const began = performance.now(), before = MODULES.calls;
        const pixels = nativeShader(ps ?? fixedText(entry, level, many ? state[at + 110] : 0,
            state[at + 112]), flat, clip, tested);
        const built = device.createRenderPipeline({
            layout: sampled?.layout ?? (vs ? programLayout : mixed ? mixedLayout : layout),
            vertex: { module: nativeShader(vs ?? fixedText(entryPoint, level), flat, clip),
                entryPoint, buffers, constants: variantInfo?.order },
            primitive: { topology: (key >> 2 & 3) === 3 ? 'point-list' : topology[key & 3],
                stripIndexFormat: format[key >> 2 & 3],
                cullMode: face[key >> 5 & 3] },
            fragment: { module: pixels,
                entryPoint: entry,
                targets: targets.colors.map(
                    (/** @type {any} */ t, /** @type {number} */ i)=>t && ({ format: t.gpu.format,
                        writeMask: !(outputs & (1 << i)) ? 0
                            : i ? masks >> ((i-1)*4) & 15 : key >> 12 & 15,
                        blend: key >> 16 & 255
                            ? { color: factors, alpha } : undefined })) },
            depthStencil: targets.z ? { format: targets.z.gpu.format,
                depthWriteEnabled: Boolean(key & 2048),
                depthCompare: compare[key >> 7 & 15], depthBiasSlopeScale: slope,
                depthBias: clamp ? Math.sign(bias) * clampSteps : bias,
                depthBiasClamp: clamp ? Math.max(-1, Math.min(1, bias / all)) : 0,
                stencilFront: stencilFace(ccw),
                stencilBack: stencilFace(stencil), stencilReadMask,
                stencilWriteMask } : undefined,
        });
        spend(PIPELINES, began);
        const [by, and] = [vs, ps].map(one=>one?.name.split('"')[1]);
        LATELY.push(`${by ?? entryPoint} with ${and ?? entry} and ${MODULES.calls - before
        } modules at frame ${SUBMITS.get('a frame shown') ?? 0}`) > 10 && LATELY.shift();
        const shade = [entry, key & 0x40000000 && 'chain', pixels.late].filter(Boolean).join(' ');
        built.shade = shades[shade] ??= [0];
        cache.set(key, { stride, signature: variantInfo?.signature ?? signature,
            targets: targets.signature,
            stencil, bias, clamp, separate, ccw, masks, tested, shape: state[at + 112],
            readMask: stencilReadMask, writeMask: stencilWriteMask, slope, operation,
            streams: variantInfo?.streams.map(
                (/** @type {any} */ stream)=>state[at + 60 + (stream - 1) * 3]),
            layout: sampled?.layout, next: prior, pipeline: built });
        return built;
    }
    // A standalone UP draw can borrow more vertices than the command arena
    // holds. Only a validated draw reaches this callback.
    /** @type {any} */
    let directUp;
    function uploadDirectVertices(){
        const { size, copy } = directUp;
        const buffer = device.createBuffer({ size, usage: BufferUsage.VERTEX,
            mappedAtCreation: true });
        directUp.buffer = buffer;
        copy(new Uint8Array(buffer.getMappedRange()));
        buffer.unmap();
        stats.bufferWrites++;
        stats.bufferBytes += size;
    }
    /** @param {number} ptr @param {number} bytes @param {number} offset */
    function upload(ptr, bytes, offset){
        // Rust has validated the entire call. Copy before opening a pass or
        // writing the arena, so an unavailable guest span cannot leave a draw.
        if (directUp)
        {
            uploadDirectVertices();
        }
        // Preserve alignment of every dynamic uniform, including for
        // UP data which may start in the middle of a 256-byte block.
        let dst = used + ((offset - used) & 255);
        if (dst + bytes > packed.length)
        {
            nextArena();
            dst = offset & 255;
        }
        if (dst + bytes > scratch)
        {
            writeAppends();
        }
        baseOffset = dst - offset;
        pack(ptr, bytes, dst);
        used = dst + bytes;
    }
    /** Few, and looked through: a name for each was made at every pass. @type {any[]} */
    const cover = [];
    /** @param {number} w @param {number} h @param {number} kind @param {number} slot */
    function temporary(w, h, kind, slot){
        for (let k = 0; k < cover.length; k++)
        {
            const one = cover[k];
            if (one.w === w && one.h === h && one.kind === kind && one.slot === slot)
            {
                return one;
            }
        }
        const gpu = device.createTexture({ format: kind, size: [w, h],
            usage: slot === -2 ? TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST
                : slot < 0 ? TextureUsage.RENDER_ATTACHMENT : DRAWN_AND_COPIED });
        const item = { w, h, kind, slot, gpu,
            view: gpu.createView({ aspect: slot === -2 ? 'depth-only' : 'all' }) };
        cover.push(item);
        return item;
    }
    /**
     * A draw writing its own INTZ input reads the depth from before the
     * draw. Copy both aspects together, but bind only depth. Repeated slots
     * share one copy. Keep the original group's entries immutable.
     *
     * @param {any} z @param {any} sampled
     */
    function depthSnapshot(z, sampled){
        finishPass('its own depth read');
        const w = Math.max(1, z.gpu.width >> z.level);
        const h = Math.max(1, z.gpu.height >> z.level);
        const { gpu, view } = temporary(w, h, z.gpu.format, -2);
        encoder.copyTextureToTexture({ texture: z.gpu, mipLevel: z.level },
            { texture: gpu }, [w, h]);
        const raw = sampled.rawDepth;
        if (raw.view !== view || raw.parent !== z.parent)
        {
            const entries =
                raw.entries.map(
                    (/** @type {any} */ entry, /** @type {any} */ i)=>sampled.refs[i] === z.parent
                        ? { binding: entry.binding, resource: view } : entry);
            raw.group = device.createBindGroup({ layout: raw.layout, entries });
            raw.view = view;
            raw.parent = z.parent;
        }
        return raw.group;
    }
    function clearTemporary(){
        for (const t of cover)
        {
            t.gpu.destroy();
        }
        cover.length = 0;
    }
    /** @param {any} targets */
    function resize(targets){
        const { colors, z } = targets;
        if (!colors.length || (colors.length === 1 && !z))
        {
            return;
        }
        let w = 0, h = 0;
        for (let k = 0; k < colors.length; k++)
        {
            const t = colors[k];
            if (!t)
            {
                continue;
            }
            w = Math.max(1, w, t.gpu.width >> (t.level ?? 0));
            h = Math.max(1, h, t.gpu.height >> (t.level ?? 0));
        }
        if (z)
        {
            const zw = Math.max(1, z.gpu.width >> (z.level ?? 0));
            const zh = Math.max(1, z.gpu.height >> (z.level ?? 0));
            if (zw < w || zh < h)
            {
                targets.z = temporary(w, h, z.gpu.format, -1);
            }
            else
            {
                w = zw;
                h = zh;
            }
        }
        // WebGPU requires equal pass extents. Widen only smaller slots and
        // copy each subresource's own rectangle back when this pass ends.
        for (let i = 0; i < colors.length; i++)
        {
            const t = colors[i];
            if (!t)
            {
                continue;
            }
            const cw = Math.max(1, t.gpu.width >> (t.level ?? 0));
            const ch = Math.max(1, t.gpu.height >> (t.level ?? 0));
            if (cw === w && ch === h)
            {
                continue;
            }
            stageColor(targets, i, w, h, cw, ch);
        }
    }
    /** A pass's targets with the staged among them, and what goes back at its end.
     * @type {any[]} */
    const wider = [];
    /** @type {any[]} */
    const back = [];
    /**
     * @param {any} targets @param {number} i @param {number} w @param {number} h
     * @param {number} cw @param {number} ch
     */
    function stageColor(targets, i, w, h, cw, ch){
        const t = targets.colors[i];
        const next = temporary(w, h, t.gpu.format, i);
        if (!targets.copies)
        {
            // Keep the original subresources in slots for texture alias checks.
            for (let k = wider.length = 0; k < targets.colors.length; k++)
            {
                wider[k] = targets.colors[k];
            }
            targets.colors = wider;
            targets.copies = back;
        }
        // Said once while the two stay a pair: a kept command holds it, and nobody writes it.
        if (next.copy?.of !== t || next.copy.from.texture !== t.gpu)
        {
            next.copy = { of: t, from: { texture: t.gpu, mipLevel: t.level ?? 0,
                origin: [0, 0, t.face ?? 0] }, into: { texture: next.gpu }, size: [cw, ch] };
        }
        back.push(next.copy);
        targets.colors[i] = next;
    }
    /**
     * A sampled texture cannot be writable in the same WebGPU pass. End the
     * previous pass first, even if resize already staged this color. Its copy
     * back supplies the preceding draw's pixels to the next texture read.
     *
     * @param {any} targets @param {any} refs
     */
    function separateReads(targets, refs){
        for (let i = 0; i < slots.length; i++)
        {
            /** @type {any} */
            const t = slots[i];
            if (!t?.parent)
            {
                continue;
            }
            for (let j = 0; j < refs.length; j += 2)
            {
                if (refs[j] !== t.parent)
                {
                    continue;
                }
                finishPass('its own target read');
                if (targets.colors[i] === t)
                {
                    const w = Math.max(1, t.gpu.width >> t.level);
                    const h = Math.max(1, t.gpu.height >> t.level);
                    stageColor(targets, i, w, h, w, h);
                }
                break;
            }
        }
    }
    /** @param {string} why */
    function finishPass(why){
        if (pass)
        {
            CUTS.set(why, (CUTS.get(why) ?? 0) + 1);
            drawState.begin(null);
            queries.finish(pass);
            if (active?.copies)
            {
                for (const item of active.copies)
                {
                    encoder.copyTextureToTexture(item.into, item.from, item.size);
                }
            }
            pass = null;
        }
    }
    // Encode in the same submission, after any previous render-to-texture
    // writes. Consecutive views cover disjoint subresources of one image.
    /** @type {any} */
    let mips;
    /** @param {any} t @param {any} linear */
    function regenerate(t, linear){
        finishPass('levels made of a level');
        if (!mips)
        {
            const code = utf8.decode(new Uint8Array(core.memory.buffer,
                core.blit(), core.blit_size()));
            const visibility = ShaderStage.FRAGMENT;
            const bind = device.createBindGroupLayout({ entries: [
                { binding: 0, visibility, texture: {} }, { binding: 1, visibility, sampler: {} },
            ] });
            mips = { module: device.createShaderModule({ code }), bind, programs: new Map(),
                layout: device.createPipelineLayout({ bindGroupLayouts: [bind] }), filters: [] };
        }
        let program = mips.programs.get(t.format);
        if (!program)
        {
            program = device.createRenderPipeline({ layout: mips.layout,
                vertex: { module: mips.module, entryPoint: 'mipVertex' },
                fragment: { module: mips.module, entryPoint: 'mipPixel',
                    targets: [{ format: t.format }] } });
            mips.programs.set(t.format, program);
        }
        const filter = linear ? 'linear' : 'nearest';
        const sampler = mips.filters[+linear] ??= device.createSampler({
            minFilter: filter, magFilter: filter });
        const views = t.mipViews ??= [];
        const groups = (t.mipBindings ??= [[], []])[+linear];
        for (let side = 0; side < t.faces; side++)
        {
            const base = side * t.gpuLevels;
            for (let level = 0; level < t.gpuLevels; level++)
            {
                const i = base + level;
                const view = views[i] ??= t.gpu.createView({ dimension: '2d',
                    baseMipLevel: level, mipLevelCount: 1, baseArrayLayer: side,
                    arrayLayerCount: 1 });
                if (!level)
                {
                    continue;
                }
                const binding = groups[i] ??= device.createBindGroup({ layout: mips.bind,
                    entries: [{ binding: 0, resource: views[i - 1] },
                        { binding: 1, resource: sampler }] });
                const step =
                    encoder.beginRenderPass({ label: 'mips:' + t.id + ':' + side + ':' + level,
                        colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }] });
                step.setPipeline(program);
                step.setBindGroup(0, binding);
                step.draw(3);
                step.end();
                stats.mipPasses++;
            }
        }
        stats.mipsGenerated++;
    }
    /** @type {any} */
    let blit;
    /**
     * @param {number} src @param {number} dst @param {any} sx @param {any} sy @param {any} sw
     * @param {any} sh @param {number} dx @param {number} dy @param {number} dw
     * @param {number} dh @param {number} mode @param {number} uniform
     */
    function stretch(src, dst, sx, sy, sw, sh, dx, dy, dw, dh, mode, uniform){
        finishPass('StretchRect');
        releaseBindings();
        let from = images.copySource(src >>> 0);
        // A texture that is no target may have bytes of the program's not sent yet: they go first,
        // or would lie over the copy.
        const to = images.copySource(dst >>> 0);
        // A ring StretchRect bypasses COM's copy and its picture invalidation.
        to.lockedTarget?.pixelsLost();
        if (to.parent?.autoGen)
        {
            to.parent.dirty = true;
        }
        writing(to);
        if (mode & 4)
        {
            from = images.takenOut(from, sx, sy, sw, sh);
            sx = sy = 0;
            mode &= 3;
        }
        const source = from.gpu, target = to.gpu;
        if (mode === 3)
        {
            encoder.copyTextureToTexture({ texture: source, mipLevel: from.level ?? 0,
                origin: [sx, sy, from.face ?? 0] }, { texture: target, mipLevel: to.level ?? 0,
                origin: [dx, dy, to.face ?? 0] }, [sw, sh]);
            stats.stretchCopies++;
            return;
        }
        if (!blit)
        {
            const code = utf8.decode(new Uint8Array(core.memory.buffer,
                core.blit(), core.blit_size()));
            const visibility = ShaderStage.FRAGMENT;
            const bind = device.createBindGroupLayout({ entries: [
                { binding: 0, visibility, texture: {} },
                { binding: 1, visibility, sampler: {} },
                { binding: 2, visibility, buffer: { hasDynamicOffset: true, minBindingSize: 16 } },
            ] });
            blit = { module: device.createShaderModule({ code }), bind,
                programs: new Map(), layout: device.createPipelineLayout({
                    bindGroupLayouts: [bind] }) };
        }
        let program = blit.programs.get(target.format);
        if (!program)
        {
            program = device.createRenderPipeline({ layout: blit.layout,
                vertex: { module: blit.module, entryPoint: 'blitVertex' },
                fragment: { module: blit.module, entryPoint: 'blitPixel',
                    targets: [{ format: target.format }] } });
            blit.programs.set(target.format, program);
        }
        // By the arena too, which a group of these has in it.
        const { blits } = arenas[arenaAt];
        let pairs = blits.get(from.view);
        if (!pairs)
        {
            blits.set(from.view, pairs = []);
        }
        const filter = mode === 2 ? 'linear' : 'nearest';
        const binding = pairs[mode] ??= device.createBindGroup({ layout: blit.bind,
            entries: [{ binding: 0, resource: from.view },
                { binding: 1, resource: device.createSampler({ minFilter: filter,
                    magFilter: filter }) },
                { binding: 2, resource: { buffer: arena, size: 16 } }] });
        const copy = encoder.beginRenderPass({ colorAttachments: [{ view: to.view,
            loadOp: 'load', storeOp: 'store' }] });
        copy.setPipeline(program);
        copy.setScissorRect(dx, dy, dw, dh);
        offsets[0] = uniform + baseOffset;
        copy.setBindGroup(0, binding, offsets, 0);
        copy.draw(3);
        copy.end();
        stats.stretchDraws++;
    }
    // A pass owns the target bindings only until finishPass copies back.
    // Reuse the slots, never cache a surface by handle across submissions.
    /** @type {any} */
    let active;
    /** @type {any} */
    const slots = [null, null, null, null];
    // Remember writes to the original surfaces even if this pass stages
    // smaller MRTs or aliases a currently sampled texture.
    function markTargets(){
        for (let i = 0; i < slots.length; i++)
        {
            const parent = slots[i]?.parent;
            if (parent?.autoGen)
            {
                parent.dirty = true;
            }
        }
    }
    const bound = { colors: slots, z: null, copies: null, id: 0, zId: 0, signature: 0,
        second: 0, third: 0, fourth: 0 };
    function releaseBindings(){
        active = null;
        slots.fill(null);
        bound.colors = slots;
        bound.z = bound.copies = null;
        wider.fill(null);
        back.length = 0;
    }
    /** Each format met, by its number from 1; 0 is a place with no target. @type {Map<any, number>} */
    const formats = new Map([[undefined, 0]]);
    /** Only formats are immutable across target changes: a number of them all, five bits each.
     * @param {any} colors @param {any} z */
    function targetSignature(colors, z){
        let signature = 1;
        for (let i = -1; i < colors.length; i++)
        {
            const kind = (i < 0 ? z : colors[i])?.gpu.format;
            formats.has(kind) || formats.set(kind, formats.size);
            signature = signature * 32 + (formats.get(kind) ?? 0);
        }
        return signature;
    }
    /** @param {number} at */
    function bindings(at){
        const id = state[at], zId = state[at + 4];
        if (active && id === active.id && zId === active.zId
            && state[at + 1] === active.second && state[at + 2] === active.third
            && state[at + 3] === active.fourth)
        {
            return active;
        }
        finishPass('other targets');
        releaseBindings();
        const primary = images.surface(id, false);
        let count = primary.none ? 0 : 1;
        slots[0] = primary.none ? null : primary;
        for (let i = 1; i < 4; i++)
        {
            const handle = state[at + i];
            slots[i] = handle ? images.surface(handle, false) : null;
            if (handle)
            {
                count = i + 1;
            }
        }
        slots.length = count;
        // A Rust draw may bypass COM's draw methods. A later lock must
        // ask for these pixels again, even if an earlier read was cached.
        for (let i = 0; i < count; i++)
        {
            slots[i]?.lockedTarget?.pixelsLost();
        }
        bound.z = images.surface(zId, true);
        bound.signature = targetSignature(slots, bound.z);
        bound.id = id;
        bound.zId = zId;
        bound.second = state[at + 1];
        bound.third = state[at + 2];
        bound.fourth = state[at + 3];
        resize(bound);
        active = bound;
        return active;
    }
    const partials = new Map();
    let fill;
    /**
     * @param {any} flags @param {number} stencil @param {number} x @param {number} y
     * @param {number} w @param {number} h @param {number} uniform @param {number} ptr
     */
    function clearRect(flags, stencil, x, y, w, h, uniform, ptr){
        const targets = bindings(ptr >>> 2);
        if (!targets.z && !targets.colors.length)
        {
            return; // A NULL color target without depth has no WebGPU attachments.
        }
        if (pass && depthAttachment.depthReadOnly)
        {
            finishPass('depth written after it was read alone');
        }
        if (!pass)
        {
            clear(0, 0, 0, 0, 0, 1, 0, ptr);
        }
        const id = targets.signature + '/' + flags;
        let program = partials.get(id);
        if (!program)
        {
            fill ??= device.createShaderModule({ code: [
                '@group(0) @binding(0) var<uniform> data:array<vec4f,6>;',
                '@vertex fn vs(@builtin(vertex_index) n:u32)->@builtin(position) vec4f{',
                'let p=array(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));',
                'return vec4f(p[n],data[1].x,1.0);}',
                'struct Fill { @location(0) a:vec4f, @location(1) b:vec4f,',
                '@location(2) c:vec4f, @location(3) d:vec4f, }',
                '@fragment fn fs()->Fill{return Fill(data[0],data[0],data[0],data[0]);}',
            ].join('\n') });
            const side = flags & 4 && hasStencil(targets.z) ? { passOp: 'replace' } : undefined;
            program = device.createRenderPipeline({ layout,
                vertex: { module: fill, entryPoint: 'vs' },
                fragment: targets.colors.some(Boolean) ? { module: fill, entryPoint: 'fs',
                    targets: targets.colors.map(
                        (/** @type {any} */ t)=>t && ({ format: t.gpu.format,
                            writeMask: flags & 1 ? 15 : 0 })) } : undefined,
                depthStencil: targets.z ? { format: targets.z.gpu.format, depthCompare: 'always',
                    depthWriteEnabled: Boolean(flags & 2), stencilFront: side,
                    stencilBack: side } : undefined });
            partials.set(id, program);
        }
        // A fresh pass restores the full viewport before applying the clear rectangle.
        pass.setPipeline(program);
        pass.setViewport(x, y, w, h, 0, 1);
        pass.setScissorRect(x, y, w, h);
        if (flags & 4)
        {
            pass.setStencilReference(stencil & 255);
        }
        offsets[0] = uniform + baseOffset;
        pass.setBindGroup(0, group, offsets, 0);
        pass.draw(3);
        passDraws++;
        if (flags & 1)
        {
            markTargets();
        }
        drawState.begin(pass);
    }
    // WebGPU converts the dictionary synchronously at beginRenderPass. The
    // four D3D9 colour slots share one clear value, including MRT clears.
    const clearValue = { r: 0, g: 0, b: 0, a: 0 };
    const attachments = Array.from({ length: 4 }, ()=>({ view: null,
        loadOp: 'load', clearValue, storeOp: 'store' }));
    /** @type {any} */
    const depthAttachment = { view: null, depthLoadOp: 'load', depthClearValue: 1,
        depthStoreOp: 'store', stencilLoadOp: 'load', stencilClearValue: 0,
        stencilStoreOp: 'store' };
    /** @type {any} */
    const descriptor = { occlusionQuerySet: undefined, colorAttachments: [],
        depthStencilAttachment: undefined };
    /**
     * @param {number} flags @param {number} r @param {number} g @param {number} b
     * @param {number} a @param {number} z @param {number} stencil @param {number} ptr
     */
    function clear(flags, r, g, b, a, z, stencil, ptr, readOnly = false){
        const targets = bindings(ptr >>> 2);
        if (!targets.z && !targets.colors.length)
        {
            return; // A NULL color target without depth has no WebGPU attachments.
        }
        finishPass('Clear');
        // The first pass of every draw or clear passes here, including
        // partial clears. A staged attachment copies back to the real one.
        for (let i = 0; i < slots.length; i++)
        {
            writing(slots[i], !!(flags & 1) && !targets.copies);
        }
        if (targets.copies && !(flags & 1))
        {
            for (const item of targets.copies)
            {
                encoder.copyTextureToTexture(item.from, item.into, item.size);
            }
        }
        clearValue.r = r;
        clearValue.g = g;
        clearValue.b = b;
        clearValue.a = a;
        /** @type {any} */
        const colors = descriptor.colorAttachments;
        colors.length = targets.colors.length;
        for (let i = 0; i < colors.length; i++)
        {
            const target = targets.colors[i];
            const slot = attachments[i];
            slot.view = target?.view;
            slot.loadOp = flags & 1 ? 'clear' : 'load';
            colors[i] = target ? slot : null;
        }
        descriptor.depthStencilAttachment = targets.z ? depthAttachment : undefined;
        if (targets.z)
        {
            depthAttachment.view = targets.z.view;
            depthAttachment.depthReadOnly = readOnly;
            depthAttachment.stencilReadOnly = readOnly;
            depthAttachment.depthLoadOp = readOnly ? undefined : flags & 2 ? 'clear' : 'load';
            depthAttachment.depthStoreOp = readOnly ? undefined : 'store';
            depthAttachment.depthClearValue = flags & 2 ? z : 1;
            const stencilEnabled = !readOnly && hasStencil(targets.z);
            depthAttachment.stencilLoadOp = stencilEnabled ? flags & 4 ? 'clear' : 'load'
                : undefined;
            depthAttachment.stencilStoreOp = stencilEnabled ? 'store' : undefined;
            depthAttachment.stencilClearValue = stencil & 255;
        }
        descriptor.occlusionQuerySet = queries.start();
        try
        {
            pass = encoder.beginRenderPass(descriptor);
            passDraws = 0;
            stats.passes++;
        }
        finally
        {
            // Do not retain GPU resources after a pass, even on validation failure.
            for (let i = 0; i < colors.length; i++)
            {
                attachments[i].view = null;
            }
            depthAttachment.view = null;
            descriptor.occlusionQuerySet = undefined;
        }
        if (flags & 1)
        {
            markTargets();
        }
        queries.begin(pass);
        drawState.begin(pass);
    }
    const manyStages = new Map();
    /** @param {any} flags */
    function manyStage(flags){
        let which = manyStages.get(flags);
        if (!which)
        {
            const count = flags & 15;
            const kinds = flags >>> 5;
            const fixed =
                (flags & 16 ? 'post_' : '') + (kinds ? 'shadeTyped' : 'shadeMany' + count);
            // The fourth view type is 2D depth, raw or compared.
            const dimensions = [2, 3, 4, 2];
            const reads = Array.from({ length: count }, (_, i)=>
                (dimensions[kinds >> (2*i) & 3] << 8) | i);
            const signature = kinds ? fixed + '/' + flags : fixed;
            which = { fixed, signature, base: 1, reads };
            if (manyStages.size === capacityLimit)
            {
                manyStages.delete(manyStages.keys().next().value);
            }
            manyStages.set(flags, which);
        }
        return which;
    }
    const constantStage = { fixed: 'post_constant', signature: 'post/constant', reads: [] };
    /**
     * `draw`, lost alone where the GPU's side refuses it.
     *
     * @param {number} ptr  its words (`DRAW_WORDS`) @param {number} stride
     * @param {number} startVertex @param {number} index @param {number} type
     * @param {number} count @param {number} uniform
     * @param {number} high  where the vertex registers past the hardware's are
     * @param {number} vs @param {number} ps @param {number} snapshot  its `Bindings`
     * @param {number} pixelOffset @param {number} vb @param {number} ib @param {number} first
     * @param {number} base
     */
    function drawAlone(ptr, stride, startVertex, index, type, count, uniform, high, vs, ps,
        snapshot, pixelOffset, vb, ib, first, base)
    {
        if (unfed)
        {
            return;
        }
        try
        {
            draw(ptr, stride, startVertex, index, type, count, uniform, high, vs, ps, snapshot,
                pixelOffset, vb, ib, first, base);
        }
        catch (e){
            lost('a draw', e);
        }
    }
    /** @type {typeof drawAlone} */
    function draw(ptr, stride, startVertex, index, type, count, uniform, high, vs, ps, snapshot,
        pixelOffset, vb, ib, first, base)
    {
        const from = ptr >>> 2, at = snapshot >>> 2, key = words[from + DRAW_WORDS.key];
        if (vb)
        {
            consumed[vb] = serial;
        }
        else
        {
            startVertex += baseOffset;
        }
        if (ib)
        {
            consumed[ib] = serial;
        }
        else if (type)
        {
            index += baseOffset;
        }
        pixelOffset += baseOffset;
        const targets = bindings(at);
        if (!targets.z && !targets.colors.length)
        {
            return; // A NULL color target without depth has no WebGPU attachments.
        }
        const vertexModule = vs ? vertex.modules.get(vs >>> 0) : undefined;
        const pixelModule = ps ? pixel.modules.get(ps >>> 0) : undefined;
        if ((vs && !vertexModule) || (ps && !pixelModule))
        {
            throw new Error('D3D9 shader handle missing from GPU adapter');
        }
        const vtf = vertexModule?.textured ? vertexModule : null;
        // Linked vertex outputs COLOR0..1 and up to eight TEXCOORDs feed the
        // fixed fragment. Keep its bank flag outside the full 32-bit
        // varying mask (BLENDWEIGHT0 occupies bit 12).
        let sampled = null;
        if (key & 0x80000000)
        {
            sampled = images.binding(constantStage, state, at, groupLayout, vertex.bind, vtf);
        }
        else if (!ps && state[at + 110] > 2)
        {
            const flags = state[at + 110];
            const which = manyStage(flags);
            sampled = images.binding(which, state, at, groupLayout, vs ? vertex.bind : null, vtf);
        }
        else if (!ps && (state[at + 5] || (state[at + 110] && state[at + 6])))
        {
            sampled = images.fixedBinding(state, at, groupLayout, vs ? vertex.bind : null, vtf);
        }
        const post = !!vs && !!sampled;
        // A pre-SM3 program carries the vertex factor and depth into the
        // final color stage. Keep the unmodified SM3 interface and the
        // no-fog pipeline cache independent of the fogged variants.
        const fog = !!state[at + 111] && (!ps || pixelModule.legacy)
            && (!vs || vertexModule.legacy) && !!(vs || ps);
        const requested = post ? (state[at + 110] & 16 ? 0x7ff : 0x40f)
            : pixelModule?.locations ?? 1;
        if ((key & 0x20000000) && (requested & 0x3000))
        {
            throw new Error('D3D9 shader and user clip distances overlap at location 12 or 13');
        }
        const decl = state[at + 49];
        const passthrough = !vs && !!ps && decl && state[at + 109] === 0xffffffff;
        const program = passthrough ? declarations.get(decl).pre ??= { variants: new Map() }
            : vertexModule;
        if (!post && (pixelModule?.textured || vtf))
        {
            // The very same pixel shader can follow either vertex path.
            // Their group-0 layouts differ, so use separate cache identities.
            const info =
                program ? (pixelModule?.textured ? pixelModule : null) : pixelModule.mixed ??= {
                    reads: pixelModule.reads, salt: 1 << 21,
                    signature: 'mixed/' + pixelModule.signature,
                    explicit: pixelModule.explicit };
            sampled = images.binding(info, state, at,
                program ? vertex.bind : groupLayout, pixel.bind, vtf);
        }
        if (sampled && (slots[0]?.parent || slots.length > 1))
        {
            separateReads(targets, sampled.refs);
        }
        const aliasesDepth = sampled?.rawDepth && targets.z?.parent
            && sampled.refs.includes(targets.z.parent);
        const readOnly = !!aliasesDepth && !(key & 2048) && !state[at + 56];
        const before = aliasesDepth && !readOnly ? depthSnapshot(targets.z, sampled) : null;
        // Keep passes below WebKit's stencil reset at indexed draw 511 (see
        // webgpu/internal/long-pass.js). A reference of 0 is what it resets to.
        if (pass && targets.z && depthAttachment.depthReadOnly !== readOnly)
        {
            finishPass('depth read alone, or not');
        }
        if (pass && passDraws >= 480 && drawState.referenced())
        {
            finishPass('480 draws by a stencil reference');
        }
        if (!pass)
        {
            clear(0, 0, 0, 0, 0, 1, 0, snapshot, readOnly);
        }
        const specialized = passthrough || vertexModule?.tokens
            ? variant(program, decl, (key >>> 26 & 3) | (post ? 4 : 0), requested,
                state[at + 109], sampled, fog)
            : !vs && decl ? fixedVariant(decl) : undefined;
        if (vertexModule && !specialized && !vertexModule.shared)
        {
            throw new Error('D3D9 programmable draw needs an active declaration or typed FVF');
        }
        const fragment = pixelModule && (fog || sampled?.style)
            ? pixelVariant(pixelModule, sampled, fog) : pixelModule?.shared;
        const drawn = pipeline(key, stride, specialized?.shared ?? vertexModule?.shared,
            fragment, specialized, sampled, targets, at);
        drawState.setPipeline(drawn);
        drawn.shade[0]++;
        const alphaBlend = state[at + 105];
        if ((key >> 16 & 255) && ((key >> 16 & 15) >= 14 || (key >> 20 & 15) >= 14
            || (alphaBlend & 65536 && ((alphaBlend & 15) >= 14 || (alphaBlend >> 4 & 15) >= 14))))
        {
            drawState.setBlendColour(words, at + 107);
        }
        if (state[at + 56])
        {
            drawState.setStencilReference(words, at + 53);
        }
        if (sampled)
        {
            drawState.setBindGroup(sampled.fixed ? 1 : 2, before ?? sampled.group);
        }
        drawState.setViewport(words, floats, from + DRAW_WORDS.view);
        drawState.setScissorRect(words, from + DRAW_WORDS.scissor);
        offsets[0] = uniform + baseOffset;
        offsets[1] = high + baseOffset;
        drawState.setBindGroup(0, program && !post ? vertex.uniform : group, offsets, 0,
            program && !post ? vertex.sizes.length : 1);
        if (vs || ps)
        {
            offsets[0] = pixelOffset;
            drawState.setBindGroup(post ? 2 : 1, post ? vertex.uniform : pixel.uniform,
                offsets, 0, post ? vertex.sizes.length : 1);
            stats.programmable++;
        }
        // An unused stream zero has no guest offset. The batch upload can
        // start at the uniforms, so applying its negative shift is invalid.
        if (directUp)
        {
            drawState.setVertexBuffer(0, directUp.buffer, 0);
        }
        else
        {
            drawState.setVertexBuffer(0, bufferOf(vb), stride ? startVertex : 0);
        }
        if (specialized)
        {
            let slot = 1;
            const { streams } = specialized;
            for (let k = 0; k < streams.length; k++)
            {
                const stream = streams[k];
                const addr = at + 58 + 3 * (stream - 1);
                if (state[addr] === 0)
                {
                    const zeros = state[addr + 1] > 4
                        ? zeroStream ??=
                            device.createBuffer({ size: 2048, usage: BufferUsage.VERTEX })
                        : zeroPoint ??=
                            device.createBuffer({ size: 4, usage: BufferUsage.VERTEX });
                    drawState.setVertexBuffer(slot++, zeros, 0);
                    continue;
                }
                consumed[state[addr]] = serial;
                drawState.setVertexBuffer(slot++, bufferOf(state[addr]), state[addr + 1]);
            }
            if (stride && specialized.lastOffset >= stride)
            {
                drawState.setVertexBuffer(slot, bufferOf(vb), startVertex + stride);
            }
        }
        if ((key >>> 26 & 3))
        {
            pass.draw(6, count, 0, first);
        }
        else if (type)
        {
            // One place for every list in the arena: a draw says where its own begins.
            drawState.setIndexBuffer(bufferOf(ib), format[type], 0);
            pass.drawIndexed(count, state[at + 57], first + index / (2 * type), base);
        }
        else
        {
            pass.draw(count, 1, first);
        }
        if (slots[0]?.parent || slots.length > 1)
        {
            markTargets();
        }
        passDraws++;
        stats.draws++;
    }
    /** Why a pass does not go on over the next run, in a report's words. */
    function whyNotOn(){
        if (active?.copies)
        {
            return 'targets of unequal sizes';
        }
        if (directUp)
        {
            return 'vertices given outside';
        }
        return queries.full() ? 'a set of counts filled' : 'a texture to refresh';
    }
    function submit(){
        // A pass goes on over the runs of calls, as every pass begun costs a tiled GPU the load
        // and the store of its targets. Arena offsets stay disjoint until submission; what
        // changes, reads, copies or lets go of a target ends the pass itself.
        if (pass && active && !active.copies && !directUp
            && !queries.full() && !(managed && state[managed]))
        {
            return;
        }
        finishPass(whyNotOn());
        releaseBindings();
        if (managed && state[managed])
        {
            const id = state[managed], count = state[managed + 1];
            const rect = { left: state[managed + 2], top: state[managed + 3],
                right: state[managed + 4], bottom: state[managed + 5] };
            for (let level = 0; level < count; level++)
            {
                images.api.invalidateTexture(id, level, 0, rect, true);
            }
            return;
        }
        // One submit a frame: what must see the pixels, a full arena and a
        // write to something the kept draws read each ask for theirs.
        if (queries.full())
        {
            drain('a run\'s end');
        }
    }
    /** What is gathered for the arena goes to it. */
    function writeArena(){
        if (used)
        {
            device.queue.writeBuffer(arena, 0, packed.buffer, 0, used);
            stats.uploads++;
            stats.bytes += used;
        }
        used = baseOffset = 0;
    }
    /** Room for a run's uploads, before any of them is placed. */
    function nextArena(){
        if (arenaAt + 1 === ARENAS)
        {
            drain('arenas all full');
            return;
        }
        writeArena();
        useArena(arenaAt + 1);
    }
    /**
     * Given `carry`, the commands go with a submit of its owner's, who says
     * when it has gone (`settled`).
     *
     * @param {string} why @param {any} [carry]
     */
    function drain(why, carry){
        if (encoder.empty)
        {
            return;
        }
        SUBMITS.set(why, (SUBMITS.get(why) ?? 0) + 1);
        finishPass('the submit');
        releaseBindings();
        writeAppends();
        writeArena();
        queries.resolve(encoder);
        const commands = encoder.encode(ahead);
        if (carry)
        {
            carry(commands);
        }
        else
        {
            // Carried commands use the presenting frame's own notification.
            // A standalone submit must preserve the screen it draws over.
            onScreen?.submitting(null);
            device.queue.submit([commands]);
            settled();
            stats.submits++;
        }
        spare = arenaAt + 1 < arenas.length ? spare + 1 : 0;
        if (spare > SPARE_SUBMITS)
        {
            arenas.pop().buffer.destroy();
            spare = 0;
        }
        useArena(0);
        serial = (serial + 1) >>> 0;
        if (!serial)
        {
            consumed.fill(0);
            staged.fill(0);
            renamed.fill(0);
            serial = 1;
        }
        state[submitWord] = serial;
    }
    // What waited for the submit: counts to read, objects its draws read.
    function settled(){
        queries.submitted();
        images.submitted();
        renames.submitted();
    }
    /** @param {number} result */
    function checked(result){
        if (result < 0)
        {
            throw new CallRefused(reasonOf(result), refusalAnswer);
        }
        return result;
    }
    /** Whether what the draws until the next submit read did not come: they are lost with it. */
    let unfed = false;
    /** @param {number} ptr @param {number} bytes @param {number} offset */
    function uploadAlone(ptr, bytes, offset){
        try
        {
            upload(ptr, bytes, offset);
        }
        catch (e){
            unfed = true;
            lost('the upload of a packet, and its draws', e);
        }
    }
    function submitAlone(){
        unfed = false;
        try
        {
            submit();
        }
        catch (e){
            lost('a submit', e);
        }
    }
    /** An object's number, or none's: the commands that name it are then refused, each alone.
     * @param {(ref: any) => number} identify @param {any} ref */
    function identified(identify, ref){
        try
        {
            return identify(ref);
        }
        catch (e){
            lost('the making of an object', e);
            return 0xffffffff;
        }
    }
    /** A queued command left out of its packet. @param {number} slot @param {number} code */
    function refused(slot, code){
        stats.refused = (stats.refused ?? 0) + 1;
        if (code === UNAVAILABLE)
        {
            reportRefusal(vertex, core.bound_shader(0) >>> 0);
            reportRefusal(pixel, core.bound_shader(1) >>> 0);
            return;
        }
        options.refused(slot, reasonOf(code));
    }
    /**
     * An operation the core has decided on and the GPU's side did not make: it is lost alone, as
     * the state after it is the core's. A trap of the core itself is none of these.
     *
     * @param {string} what @param {any} e
     */
    function lost(what, e){
        if (!options.refused || e instanceof WebAssembly.RuntimeError)
        {
            throw e;
        }
        stats.refused = (stats.refused ?? 0) + 1;
        options.refused(what, String(e?.message ?? e));
    }
    /** Each argument by name: a list of them would be garbage at every call.
     * @param {string} what @param {(...args: any[]) => void} make */
    function alone(what, make){
        return (/** @type {any} */ a, /** @type {any} */ b, /** @type {any} */ c,
            /** @type {any} */ d, /** @type {any} */ m, /** @type {any} */ f,
            /** @type {any} */ g, /** @type {any} */ h, /** @type {any} */ i,
            /** @type {any} */ j, /** @type {any} */ k, /** @type {any} */ l)=>
        {
            try
            {
                make(a, b, c, d, m, f, g, h, i, j, k, l);
            }
            catch (e){
                lost(what, e);
            }
        };
    }
    /**
     * A caller of a direct API can receive INVALIDCALL. A queue whose
     * producer has already returned must instead expose the failed command.
     *
     * @param {any} which @param {number} id @param {any} [rejection]
     */
    function reportRefusal(which, id, rejection){
        const entry = which.modules.get(id);
        if (entry?.failure && !entry.reported)
        {
            entry.reported = true;
            options.shaderRefused?.(rejection ? { ...entry.failure, ...rejection } : entry.failure);
        }
    }
    const mixedRefusal = 0x20000000;
    /** @param {number} result */
    function directResult(result){
        if (result >= 0 && (result & mixedRefusal))
        {
            stats.mixedRefusals = (stats.mixedRefusals ?? 0) + 1;
            return -5; // rejected draw, but COM bindings must still be synchronized
        }
        if (result === UNAVAILABLE)
        {
            stats.refusedShaderDraws = (stats.refusedShaderDraws ?? 0) + 1;
            // Direct calls on a playback device have no return channel.
            // Report the actual bound shader(s) once, even without Present.
            reportRefusal(vertex, core.bound_shader(0) >>> 0);
            reportRefusal(pixel, core.bound_shader(1) >>> 0);
            return -1;
        }
        if (result < 0 && options.refused)
        {
            // Where it is played, no one reads the answer.
            (result !== -1 || options.recordedPackets)
                && refused(new Uint32Array(core.memory.buffer, core.last_command(), 2)[1], result);
            return -1;
        }
        return result === -1 ? result : completed(result);
    }
    /** What a played packet came to, its draws left out told. @param {number} result */
    function played(result){
        const undrawn = core.undrawn();
        if (undrawn > 0)
        {
            stats.undrawn = (stats.undrawn ?? 0) + undrawn;
            options.undrawn?.();
        }
        if (result & 0x40000000)
        {
            // IDs recorded at the first refusal, before later commands
            // in the packet can replace or unbind the failed program.
            const [count, command, slot, offset, vs, ps] =
                new Uint32Array(core.memory.buffer, core.refused_draws(), 6);
            stats.refusedShaderDraws = (stats.refusedShaderDraws ?? 0) + count;
            const refusal = { command, slot, offset };
            reportRefusal(vertex, vs, refusal);
            reportRefusal(pixel, ps, refusal);
            return result & 0x3fffffff;
        }
        return result;
    }
    /** @param {any} result */
    function completed(result){
        if (result < 0)
        {
            const [index, slot, offset] = new Uint32Array(core.memory.buffer,
                core.last_command(), 3);
            throw new Error('D3D9 error ' + result + ' at command ' + index + ', slot ' + slot
                + ', byte ' + offset + (result === UNAVAILABLE ? ' (unavailable shader)' : ''));
        }
        if (result & mixedRefusal)
        {
            stats.mixedRefusals = (stats.mixedRefusals ?? 0) + 1;
            return result & ~mixedRefusal;
        }
        return result;
    }
    /** @param {any} value */
    function unsigned(value){
        if (!Number.isInteger(value) || value < 0 || value > 0xffffffff)
        {
            throw new RangeError('Expected an unsigned DWORD');
        }
        return value;
    }
    // Key pipelines by the stable source record. A compiled pipeline survives
    // eviction of the native module used to build it. Only a pipeline miss
    // needs a module, so unused variants never reach the browser compiler.
    const modules = new Map();
    const native = new Map();
    // Those no shader is of now, the first to go first: a program that makes its shaders again, as
    // it goes from level to level, finds the pipelines of each.
    const retired = new Set();
    const capacityLimit = 64;
    // Every pipeline to come asks for one, in the midst of a frame: as many are kept as the
    // owner gives room for, and past it the one asked for longest ago goes alone.
    const moduleRoom = options.moduleBytes ?? 50 << 20;
    let moduleBytes = 0;
    /** What one takes in the GPU's process (Chrome 159, by modules of 1 to 10 KB of text). */
    const costOf = (/** @type {any} */ shared)=>400_000 + 100 * shared.code.length;
    const letModuleGo = (/** @type {any} */ shared, evicted = 0)=>{
        moduleBytes -= native.delete(shared) ? costOf(shared) : 0;
        stats.moduleEvictions += evicted;
        stats.liveShaders = native.size;
    };
    stats.moduleEvictions = stats.sourceCount = 0;
    /**
     * Rust marks just the inter-stage color fields in each source. Resolve
     * them lazily on pipeline misses, also for shaders registered before
     * the render state changed. Both variants share the native LRU limit.
     *
     * @param {any} code
     */
    // Resolve the portable user-plane path only on clipped pipeline misses.
    // A disabled draw keeps the compact constant ABI and no extra varyings.
    let clipLibrary;
    const fixedTexts = new Map();
    /**
     * What an entry of the fixed stages reaches of their text.
     *
     * @param {string} entry @param {number} level  0, a chain of them 1, more than two reads 2
     * @param {number} [reads]  their kinds @param {number} [shape]  what the stages do
     */
    function fixedText(entry, level, reads = 0, shape = 0){
        const key = [entry, level, reads, shape].join();
        if (!fixedTexts.has(key))
        {
            new Uint8Array(core.memory.buffer, core.token_input(), 64)
                .set(Uint8Array.from(entry, one=>one.charCodeAt(0)));
            const size = checked(core.compile_fixed(level, reads, shape, entry.length));
            fixedTexts.set(key, { code: utf8.decode(
                new Uint8Array(core.memory.buffer, core.wgsl(), size)) });
        }
        return fixedTexts.get(key);
    }
    /**
     * A source with the lines marked for a use it has, kept beside it.
     *
     * @param {any} shared @param {string} use
     */
    const marked = (shared, use)=>shared[use] ??= { name: shared.name && `${shared.name}+${use}`,
        code: use === 'flat' ? shared.code.replaceAll('/*flat*/', '@interpolate(flat) ')
            : shared.code.replaceAll(new RegExp(`/\\*${use}\\s(.*?)\\*/`, 'gs'), '$1')
                + (use === 'clip' ? clipLibrary ??= utf8.decode(new Uint8Array(core.memory.buffer,
                    core.clip_shader(), core.clip_shader_size())) : '') };
    /** @param {any} shared @param {boolean} flat @param {boolean} clip */
    function nativeShader(shared, flat, clip, tested = false){
        shared = tested ? marked(shared, 'tested') : shared;
        shared = clip ? marked(shared, 'clip') : shared;
        shared = flat && shared.code.includes('/*flat*/') ? marked(shared, 'flat') : shared;
        let shader = native.get(shared);
        // Put back last: the order is the order of the asking.
        native.delete(shared);
        if (!shader)
        {
            moduleBytes += costOf(shared);
            for (const one of native.keys())
            {
                moduleBytes > moduleRoom && letModuleGo(one, 1);
            }
            const began = performance.now();
            shader = device.createShaderModule({ code: shared.code, source: shared.name,
                by: options.translator });
            spend(MODULES, began);
            // Either has the GPU test depth after it.
            const said = shared.code.replaceAll(/\/\*[^]*?\*\/|\/\/.*/g, '');
            shader.late = ['discard', 'frag_depth'].filter(word=>said.includes(word)).join(' ');
            stats.shaderCreates++;
        }
        native.set(shared, shader);
        stats.liveShaders = native.size;
        return shader;
    }
    /** @param {string} code */
    function acquire(code, outputs = 1, name = ''){
        let shared = modules.get(code);
        stats[shared ? 'shaderHits' : 'sourceCount']++;
        shared ?? modules.set(code, shared = { refs: 0, code, outputs, name });
        shared.refs++;
        retired.delete(shared);
        return shared;
    }
    /** @param {any} shared */
    function dropNative(shared){
        letModuleGo(shared);
        ['flat', 'tested', 'clip'].forEach(use=>shared[use] && dropNative(shared[use]));
    }
    /** @param {any} shared */
    function drop(shared){
        --shared.refs || retired.add(shared);
        if (retired.size > 1024)
        {
            const [first] = retired;
            retired.delete(first);
            modules.delete(first.code);
            dropNative(first);
        }
    }
    const dropOf = (/** @type {any} */ info)=>drop(info.shared);
    const declarations = new Map();
    const shapes = new Map();
    let nextDeclaration = 0;
    /** @param {number} decl */
    function fixedVariant(decl){
        const shape = declarations.get(decl);
        if (!shape.fixed)
        {
            const fixed = new Uint32Array(core.memory.buffer, core.fixed_attributes(decl), 26);
            const { attrs, streams } = attributesOf(fixed);
            // WebKit can reject overrides unused by the selected vertex entry.
            // Set the absolute channel order only for declared colour inputs.
            const order = { ...fixed[3] !== 255 && { rgbaDiffuse: fixed[3] !== 4 },
                ...fixed[7] !== 255 && { rgbaSpecular: fixed[7] !== 4 } };
            shape.fixed = { attrs, streams, order, signature: shape.bytes };
        }
        return shape.fixed;
    }
    /**
     * @param {any} entry @param {number} decl @param {any} points @param {any} requested
     * @param {number} fvf @param {any} sampled @param {any} fog
     */
    function variant(entry, decl, points, requested, fvf, sampled, fog){
        const shape = decl ? declarations.get(decl).number : -fvf;
        let signature = requested < 4096 ? shape * 32768 + (points | (requested << 3))
            : shape + '/' + points + '/' + requested;
        if (fog)
        {
            signature += '/fog';
            points |= 16;
        }
        if (sampled?.vertexStyle)
        {
            signature += '/vs' + sampled.vertexStyle;
        }
        let info = entry.variants.get(signature);
        if (info)
        {
            return info;
        }
        const styles = sampled?.vertexStyle
            && stylesOf(entry, sampled.refs, sampled.refs.length - 2*entry.reads.length);
        const how = [[0, styles ? points | 8 : points, requested, decl ? 0 : fvf], styles || null];
        const code = textMade(translate(entry.tokens, decl, how));
        const meta = new Uint32Array(core.memory.buffer, core.wgsl_meta(), 72);
        const { attrs, streams } = attributesOf(meta.subarray(40, 72), meta.subarray(24, 40));
        const shared = acquire(code, 1, sourceOf(entry.program, decl, how));
        const lastOffset =
            attrs[0].reduce((max, /** @type {any} */ attr)=>Math.max(max, attr.offset), 0);
        info = { shared, attrs, streams, shape, fog, lastOffset,
            signature: attrs.map(places=>places.map(({ shaderLocation, offset, format: kind })=>
                `${shaderLocation}:${offset}:${kind}`).join()).join('/') };
        entry.variants.set(signature, info);
        return info;
    }
    /** @param {any} entry @param {any} refs @param {number} first */
    function stylesOf(entry, refs, first){
        const styles = Array(16).fill(0);
        for (let i = 0; i < entry.reads.length; i++)
        {
            const slot = entry.reads[i] & 255;
            const bits = refs[first + 2*i+1], boundHere = refs[first + 2*i];
            const dimension = boundHere.kind === (entry.reads[i] >> 8 & 255) ? 0 : boundHere.kind;
            styles[slot] = bits >>> 17 & 127 | (bits & 3 ? 0 : 4) | (bits & 12 ? 0 : 8)
                | (bits & 48 ? 0 : 16) | bits >>> 30 << 12 | boundHere.lod << 7 | dimension << 24;
        }
        return styles;
    }
    /** @param {any} entry @param {any} sampled @param {any} fog */
    function pixelVariant(entry, sampled, fog){
        const style = sampled?.style || '';
        const signature = fog ? 'fog' + style : style;
        const cached = entry.variants.get(signature);
        if (cached)
        {
            return cached.shared;
        }
        const how = [[(style ? 0x10000 : 0) | (fog ? 0x20000 : 0)],
            style ? stylesOf(entry, sampled.refs, 0) : null];
        const shared = acquire(textMade(translate(entry.tokens, 0, how)), entry.shared.outputs,
            sourceOf(entry.program, 0, how));
        entry.variants.set(signature, { shared });
        return shared;
    }
    /** @param {any} which @param {number} id */
    function release(which, id){
        checked(core.release_shader(unsigned(id), Number(which === pixel)));
        const entry = which.modules.get(id);
        which.modules.delete(id);
        entry.shared && drop(entry.shared);
        entry.variants?.forEach(dropOf);
    }
    /** @param {any} which @param {number} id @param {any} tokens @param {number} fvf */
    function create(which, id, tokens, fvf){
        if (!(tokens instanceof Uint32Array) || tokens.length > core.token_limit()
            || tokens[0] >>> 16 !== (which === vertex ? 0xfffe : 0xffff))
        {
            throw new TypeError('Expected D3D9 shader DWORDs for the given stage');
        }
        const length = translate(tokens, 0, [[unsigned(fvf)]]);
        const meta = new Uint32Array(core.memory.buffer, core.wgsl_meta(), 43);
        // The live COM device already validated version, token structure and
        // register limits on Create. Keep unsupported bytecode bindable for
        // state-only use. Standalone compiler clients retain strict errors.
        if (length < 0 && options.deferShaderErrors)
        {
            checked(core.register_unavailable_shader(unsigned(id), Number(which === pixel)));
            const failure = { id, pixel: which === pixel, code: length,
                word: meta[0], opcode: meta[1] };
            which.modules.set(id, { shared: null, variants: null, failure });
            stats.unavailableShaders = (stats.unavailableShaders ?? 0) + 1;
            stats.lastShaderError = failure;
            return;
        }
        if (length <= 0)
        {
            throw new Error('D3D9 compiler error ' + length + ' at word ' + meta[0]
                + ' (opcode ' + meta[1] + ')');
        }
        // The program's words may be another's by then.
        const kept = tokens.slice(), program = knowShader(kept), old = (tokens[0] >>> 8 & 255) < 3;
        const varies = (which === vertex && !fvf) || meta[1] || (which === pixel && old);
        checked(core.register_shader(unsigned(id), Number(which === pixel), meta[0], fvf,
            Number(Boolean(varies)), meta[42]));
        const shared = which === vertex && varies ? null : acquire(textMade(length),
            which === pixel ? meta[3] : 0, sourceOf(program, 0, [[fvf], null]));
        const reads = meta.slice(8, 8 + meta[1]), explicit = meta[41];
        which.modules.set(id, { shared, explicit, locations: meta[40], program, reads,
            legacy: Boolean(varies) && old, textured: meta[1] > 0,
            signature: reads.join(',') + '/' + explicit, tokens: varies ? kept : null,
            variants: varies ? new Map() : null });
    }
    return {
        /** @param {number} id @param {Uint32Array} tokens */
        createVertexShader: (id, tokens, fvf = 0)=>create(vertex, id, tokens, fvf),
        /** @param {number} id @param {Uint32Array} tokens */
        createPixelShader: (id, tokens)=>create(pixel, id, tokens, 0),
        knowShader,
        boundDeclaration: ()=>core.bound_declaration() >>> 0,
        /** @param {any} isPixel */
        boundShader: isPixel=>core.bound_shader(Number(isPixel)) >>> 0,
        /** @param {number} id */
        releaseVertexShader(id){
            release(vertex, id);
        },
        /** @param {number} id */
        releasePixelShader(id){
            release(pixel, id);
        },
        get input(){ return input; },
        /** @param {number} kind @param {number} id @param {number[]} given */
        saveLegacy(kind, id, given){
            new Uint32Array(input.buffer, input.byteOffset, input.length / 4).set(given);
            const result = core.save_legacy(kind, id, given.length);
            refreshViews();
            checked(result);
        },
        /** @param {number} api */
        openLegacy: api=>core.open_legacy(api) >>> 0,
        legacyStride: core.legacy_stride,
        legacyNormals: core.legacy_normals,
        /** @param {number} id @param {number | null} value */
        setImageKey(id, value){
            checked(core.set_image_key(id, +(value !== null), value ?? 0));
        },
        /** @param {any} apply @param {any} objects */
        syncBindings(apply, objects){
            if (!com)
            {
                throw new Error('D3D9 COM tracking disabled');
            }
            syncingManaged = !!managed;
            try
            {
                return apply(state, com, objects);
            }
            finally
            {
                syncingManaged = false;
            }
        },
        get managedRegionApplied(){ return syncingManaged; },
        mergeDirty: core.merge_dirty && mergeDirty,
        get texture(){ drain('its picture asked for'); return texture; },
        depthTexture(id = 0){
            drain('its depth asked for');
            return images.surface(unsigned(id), true).gpu;
        },
        stats,
        validateDevice: core.validate_device,
        processVertices: core.process_vertices,
        numericState: core.numeric_state,
        /** @param {any} lights */
        fixedKeys(lights){
            return new Uint32Array(core.memory.buffer, core.fixed_keys(+lights),
                core.fixed_count(+lights)).slice();
        },
        /** @param {any} bytes */
        captureBlock(bytes){
            if (bytes.length > input.length)
            {
                throw new RangeError('State block exceeds D3D9 packet capacity');
            }
            input.set(bytes);
            checked(core.capture_block(bytes.length));
            bytes.set(input.subarray(0, bytes.length));
        },
        /** @param {number} kind */
        fixedWords(kind, index = 0){
            const ptr = core.fixed_words(kind, index);
            return ptr ? new Uint32Array(core.memory.buffer, ptr, [16, 4, 17, 27][kind]).slice()
                : null;
        },
        softwareProcessing: ()=>Boolean(core.software_processing()),
        /** @param {any} isPixel @param {any} kind @param {number} first @param {number} count */
        constantValues(isPixel, kind, first, count){
            const components = kind === 'B' ? 1 : 4;
            const Type = kind === 'F' ? Float32Array : kind === 'I' ? Int32Array : Uint32Array;
            const ptr = kind === 'F' ? core.constant_words(+isPixel)
                : core.extra_constant_words(+isPixel, +(kind === 'B'));
            if (kind === 'F' && !isPixel && first + count > 256)
            {
                if (first < 0 || count < 0 || first + count > vertexFloats)

                {
                    throw new RangeError('Vertex constant range');
                }
                const low = Math.max(0, 256-first);
                const result = new Uint32Array(count*4);
                if (low)
                {
                    result.set(new Uint32Array(core.memory.buffer, ptr + first*16, low*4));
                }
                const high = core.high_words() + Math.max(0, first-256)*16;
                result.set(new Uint32Array(core.memory.buffer, high, (count-low)*4), low*4);
                return new Float32Array(result.buffer);
            }
            return new Type(core.memory.buffer, ptr + first*components*4, count*components).slice();
        },
        /** @param {number} w @param {number} h */
        reset(w, h, autoDepth = true, extended = false, autoDepthFormat = 75){
            drain('a reset');
            checked(core.reset_state(unsigned(w), unsigned(h), Number(extended)));
            if (!extended)
            {
                core.auto_depth(Number(autoDepth));
            }
            front.reset();
            const nextZ = depthOf(autoDepthFormat || 75);
            if (width !== w || height !== h || nextZ !== defaultZ)
            {
                defaultZ = nextZ;
                width = w;
                height = h;
                onScreen?.overwriting(texture);
                texture.destroy();
                depth.destroy();
                texture = newColor();
                depth = newDepth();
            }
            releaseBindings();
            clearTemporary();
            images.reset(texture, depth);
        },
        ...images.api,
        /** @param {number} id */
        takeTexture(id){
            const began = performance.now();
            images.api.takeTexture(id);
            spend(TAKEN, began);
        },
        /** @param {number} id */
        releaseSurface(id){
            // A texture keeps the underlying image alive even after its
            // surface handle is released. The handle can then be reused.
            if (active && (active.id === id || active.zId === id))
            {
                finishPass('a target let go of');
                releaseBindings();
            }
            images.api.releaseSurface(id);
        },
        ...queries.api,
        /** @param {any} query */
        beginOcclusion(query){
            if (!queries.counts())
            {
                finishPass('an occlusion query');
            }
            queries.change(pass, query, true);
        },
        /** @param {any} query */
        endOcclusion(query){
            queries.change(pass, query, false);
        },
        /** @param {any} query @param {boolean} flush */
        occlusionResult(query, flush){
            if (flush && queries.waits(query))
            {
                drain('a count asked for');
            }
            return queries.api.occlusionResult(query);
        },
        /**
         * A copy of the previous image is a kept command: the write follows it.
         *
         * @param {number} id @param {any} kind @param {number} x @param {number} y
         * @param {number} w @param {number} h @param {any} guest @param {number} address
         * @param {number} pitch
         */
        updateSurface(id, kind, x, y, w, h, guest, address, pitch){
            written(images.peek(id));
            return images.api.updateSurface(id, kind, x, y, w, h, guest, address, pitch);
        },
        takeFrom: images.api.takeFrom,
        /** @param {number} id @param {number[]} rect @param {number} value */
        colorFill(id, rect, value){
            settleOwed();
            written(images.peek(id), !rect);
            return images.api.colorFill(id, rect, value);
        },
        rememberFront: front.remember,
        /** @param {any} owner */
        forgetFront(owner){
            drain('a chain let go of');
            front.forget(owner);
        },
        /** @param {any} owner */
        frontTexture(owner){
            drain('the front buffer read');
            return front.read(owner);
        },
        /**
         * A read targets the subresource bound by COM, not necessarily
         * the most recently presented texture. Submit all earlier draws
         * before asking the backend's reusable readback buffer for it.
         *
         * @param {number} id @param {any} backend @param {number} w @param {number} h
         * @param {any} lockedTarget
         * @param {(pixels: Uint8Array) => void} [consume]  given them where the card left them, to
         *     read and write over till it returns; without it the answer has a copy
         */
        readTarget(id, backend, w, h, lockedTarget, consume){
            settleOwed();
            const began = performance.now();
            // What was drawn goes in the submit of the copy out: the program waits for both.
            const frame = backend.beginFrame({ cut: null });
            drain('a target read back', frame.ahead);
            const t = images.surface(unsigned(id), false);
            if (lockedTarget)
            {
                t.lockedTarget = lockedTarget;
            }
            const gpu = t.gpu;
            const mipLevel = t.level ?? 0;
            const read = frame.snapshot({ texture: gpu, mipLevel, layer: t.face ?? 0,
                format: gpu.format, width: w, height: h }, consume);
            frame.end();
            settled();
            const on = gpu === texture ? BACK : TARGETS;
            return read().then((/** @type {any} */ image)=>{
                spend(on, began);
                return image;
            });
        },
        owed,
        // Snapshot bytes are compact. They go as they are where the program's format is theirs;
        // else Rust converts them by whole rows, laid over what was read of them, as the place
        // the program's thread gave is for one write of all (`pixelsWritten`).
        writeTarget(/** @type {Uint8Array} */ pixels, /** @type {any} */ guest,
            /** @type {number} */ address, /** @type {any} */ { Format, Width, Height })
        {
            const pitch = checked(core.target_pitch(Format, Width, Height, pixels.byteLength));
            if (!pitch)
            {
                guest.setBytes(address, pixels);
                return;
            }
            const stride = pixels.byteLength / Height;
            const room = core.texel_capacity();
            const step = Math.floor(room / stride);
            const storage = new Uint8Array(core.memory.buffer, core.texels(), room);
            const laid = pitch <= stride ? pixels : new Uint8Array(pitch * Height);
            for (let y = 0; y < Height; y += step)
            {
                const rows = Math.min(step, Height - y);
                storage.set(pixels.subarray(y * stride, (y + rows) * stride));
                const at = checked(core.target_pixels(Format, Width, rows, stride * rows));
                laid.set(new Uint8Array(core.memory.buffer, at, rows * pitch), y * pitch);
            }
            guest.setBytes(address, laid.subarray(0, pitch * Height));
        },
        /**
         * @param {any} image @param {any} guest @param {number} address @param {number} wide
         * @param {number} high
         */
        writeFront(image, guest, address, wide, high){
            const room = core.texel_capacity() / 4;
            const storage = new Uint8Array(core.memory.buffer, core.texels(), 4 * room);
            for (let y = 0; y < high; y++)
            {
                const end = image && y < image.height ? Math.min(wide, image.width) : 0;
                for (let x = 0; x < wide; x += room)
                {
                    const pixels = Math.min(room, wide - x);
                    const supplied = Math.min(pixels, Math.max(0, end - x));
                    if (supplied)
                    {
                        const at = (y * image.width + x) * 4;
                        storage.set(image.data.subarray(at, at + supplied * 4));
                    }
                    checked(core.front_pixels(pixels, supplied));
                    guest.setBytes(address + 4 * (y * wide + x), storage.subarray(0, pixels * 4));
                }
            }
        },
        /**
         * Present rotates the backing images, never the COM handles or
         * the currently bound target. No GPU copy is necessary.
         *
         * @param {any} ids
         */
        rotateBackBuffers(ids){
            drain('back buffers turned');
            releaseBindings();
            const first = images.surface(ids[0], false);
            const gpu = first.gpu, view = first.view;
            let previous = first;
            for (let i = 1; i < ids.length; i++)
            {
                const next = images.surface(ids[i], false);
                previous.gpu = next.gpu;
                previous.view = next.view;
                previous = next;
            }
            previous.gpu = gpu;
            previous.view = view;
            texture = first.gpu;
        },
        settled,
        flush(backBuffer = 0, carry = undefined){
            settleOwed();
            drain(carry ? 'a frame shown' : 'a frame kept', carry);
            return backBuffer ? images.surface(unsigned(backBuffer), false).gpu : texture;
        },
        /**
         * @param {number} id @param {number} length @param {number} usage @param {number} fvf
         * @param {number} pool
         */
        createVertexBuffer(id, length, usage, fvf, pool){
            checked(core.create_vertex_buffer(unsigned(id), unsigned(length), unsigned(usage),
                unsigned(fvf), unsigned(pool)));
        },
        /**
         * @param {number} id @param {number} length @param {number} usage
         * @param {any} indexFormat @param {number} pool
         */
        createIndexBuffer(id, length, usage, indexFormat, pool){
            checked(core.create_index_buffer(unsigned(id), unsigned(length), unsigned(usage),
                unsigned(indexFormat), unsigned(pool)));
        },
        /** @param {number} id */
        lock(id, offset = 0, size = 0, flags = 0, address = 0){
            const at = this.lockedAt(id, offset, size, address, flags);
            return new Uint8Array(core.memory.buffer, at, core.locked_size());
        },
        /** As `lock`, but where in `memory` alone: a view of it was made for every unlock.
         * @param {number} id @param {number} offset @param {number} size
         * @param {number} address */
        lockedAt: (id, offset, size, address, flags = 0)=>checked(core.lock(unsigned(id),
            unsigned(offset), unsigned(size), unsigned(flags), address)),
        get memory(){
            return core.memory.buffer;
        },
        /** @param {number} id */
        unlock(id, address = 0){
            checked(core.unlock(unsigned(id), address));
        },
        /** @param {number} id */
        releaseBuffer(id){
            checked(core.release_buffer(unsigned(id)));
        },
        /** @param {number} id @param {number} address */
        addStorage(id, address, initial = false){
            checked(core.add_storage(unsigned(id), address, Number(initial)));
        },
        /** @param {number} id @param {any} data */
        createVertexDeclaration(id, data){
            if (!(data instanceof Uint8Array) || data.length > core.decl_capacity())
            {
                throw new RangeError('Expected packed D3DVERTEXELEMENT9 data');
            }
            new Uint8Array(core.memory.buffer, core.decl_input(), data.length).set(data);
            checked(core.create_declaration(unsigned(id), data.length));
            const bytes = data.join(',');
            let shape = shapes.get(bytes);
            if (!shape)
            {
                shape = { bytes, name: contentName(data), number: ++nextDeclaration, refs: 0 };
                shapes.set(bytes, shape);
            }
            shape.refs++;
            declarations.set(id, shape);
            sources?.came();
        },
        /** @param {number} id */
        releaseVertexDeclaration(id){
            checked(core.release_declaration(unsigned(id)));
            const shape = declarations.get(id);
            declarations.delete(id);
            if (!--shape.refs)
            {
                shapes.delete(shape.bytes);
                shape.pre?.variants.forEach(dropOf);
                for (const program of vertex.modules.values())
                {
                    program.variants?.forEach((/** @type {any} */ item, /** @type {any} */ key)=>{
                        item.shape === shape.number && program.variants.delete(key)
                            && drop(item.shared);
                    });
                }
            }
        },
        /**
         * A caller making an immediate COM call can consume INVALIDCALL.
         * Only a playback device may continue past a refused shader draw.
         *
         * @param {number} length @param {any} size @param {any} copy
         */
        replayUp(length, size, copy){
            settleOwed();
            if (directUp || typeof copy !== 'function'
                || !Number.isSafeInteger(length) || length < 8 || length > input.byteLength
                || !Number.isSafeInteger(size) || size <= 0
                || size > Math.min(device.limits?.maxBufferSize ?? Infinity, 256 << 20))
            {
                return -1;
            }
            directUp = { size, copy, buffer: null };
            try
            {
                const result = core.replay_up(length, size);
                // A temporary buffer must survive submission, even when the
                // normal live encoder would retain several draws for later.
                if (directUp.buffer)
                {
                    drain('vertices given outside');
                }
                return directResult(result);
            }
            finally
            {
                const { buffer } = directUp;
                directUp = null;
                buffer?.destroy();
            }
        },
        /** @param {number} length @param {any} ids */
        replayDirect(length, ids, api = 9){
            settleOwed();
            for (let i=0; i<ids.length; i++)
            {
                list[i] = unsigned(ids[i]);
            }
            const result = core.replay_one(api, length, ids.length);
            return api === 9 || result < 0 ? directResult(result) : played(result);
        },
        /** @param {number} length @param {any} [objectIds] @param {any} [identify] */
        replay(length, objectIds, identify, api = 9){
            settleOwed();
            if (!Number.isInteger(length) || length < 0 || length > input.byteLength)
            {
                throw new RangeError('Bad D3D9 input length');
            }
            if (objectIds === undefined)
            {
                return completed(core.replay(length));
            }
            if (unsigned(objectIds.length) > objectCapacity)
            {
                throw new RangeError('Too many object references');
            }
            for (let i = 0; i < objectIds.length; i++)
            {
                const ref = objectIds[i];
                // Lazy resource creation can grow memory and replace list.
                // Evaluate the destination only after resolving this reference.
                const id = identify ? (ref == null ? 0 : identified(identify, ref)) : ref;
                list[i] = unsigned(id);
            }
            if (!options.recordedPackets && api === 9)
            {
                return completed(core.replay_objects(length, objectIds.length));
            }
            return played(completed(api === 9 ? core.replay_played(length, objectIds.length)
                : core.replay_legacy(api, length, objectIds.length)));
        },
        destroy(){
            drain('its end');
            core.reset(width, height);
            releaseBindings();
            clearTemporary();
            front.reset();
            queries.dispose();
            renames.dispose();
            HELD.delete(held);
            sources?.end();
            images.dispose();
            onScreen?.overwriting(texture);
            texture.destroy();
            depth.destroy();
            zeroPoint?.destroy();
            zeroStream?.destroy();
            arenas.forEach(one=>one.buffer.destroy());
            for (const kept of [declarations, shapes, partials, pipelines, modules, native,
                vertex.modules, pixel.modules]) kept.clear();
            stats.liveShaders = 0;
            letGo();
        },
    };
}
