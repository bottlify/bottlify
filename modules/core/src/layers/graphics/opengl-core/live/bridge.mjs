/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** GL wire adapter. The remote worker consumes a transport stream. The direct
 * worker installs local query and memory hooks on the same Rust context. */
import { createIndexCopies } from '../../opengl/index-copies.js';
import { utf8 } from '../../../../system/text.js';
import { putBytes } from '../../../../system/byte-source.js';
import { DEFAULT_VERSION, shadingLanguageVersion, versionString } from '../../opengl/version.js';
import { VIDEO_ADAPTER_NAME } from '../../../win32/devices.js';
import { GL_COMMANDS } from '../../opengl/commands.js';
import { playedOpengl } from '../../remote/opengl.js';
import { refusedInRust } from '../../webgpu/internal/gpu-work.js';
import { FAR, farther, reach } from './far.mjs';

// Both the direct context and the Rust recorder own CPU buffer stores.
// Query results reach the recorder through countTold before a waiting
// read completes. afterStores therefore needs no worker fetch for them.
/** @type {any} */
const remoteStores = Object.freeze([]);
const extras =
    { glMap1f: 1067, glMap2f: 1080, glMapGrid1f: 1068, glEvalCoord1f: 1069, glEvalPoint1: 1070,
        glMapGrid2f: 1083, glEvalPoint2: 1084, glAccum: 1085, glEvalMesh2: 1086,
        glEvalCoord2f: 1082, glEvalMesh1: 1071, glIndexi: 1072, glCopyTexSubImage3D: 1073,
        glCallList: 1062, glListBase: 1063, glEdgeFlag: 1087,
        glCompressedTexImage1DARB: 1088, glCompressedTexSubImage1DARB: 1088,
        glLineStipple: 1037, glSampleCoverage: 1039, glMinSampleShading: 1040,
        glViewportArrayv: 1059, glScissorArrayv: 1060, glDepthRangeArrayv: 1061,
        glClipControl: 1056, glTexImage1D: 1057, glTexSubImage1D: 1058,
        glRasterPos2f: 1052, glRasterPos3f: 1053, glRasterPos4f: 1054, glWindowPos3f: 1055,
        glEnablei: 1049, glDisablei: 1050, glColorMaski: 1051,
        glSampleMaski: 1041, glProvokingVertex: 1042, glClampColor: 1074,
        glPatchParameteri: 1075, glPatchParameterfv: 1076, glLogicOp: 1077, glClearAccum: 1078,
        glBlendEquationSeparatei: 1079, glBlendFuncSeparatei: 1081,
        glArrayElement: 1035, glInterleavedArrays: 1036,
        glTexImage2D: 1000, glCompressedTexImage2DARB: 1001, glProgramStringARB: 1002,
        glCopyTexImage2D: 1003, swap: 1005, glReadPixels: 1006,
        resize: 1007, glTexSubImage2D: 1008, glTexCoord4fv: 1009, glVertex4fv: 1020,
        glCompressedTexSubImage2DARB: 1021, glFogCoordfEXT: 1023, glHint: 1024,
        glFogCoordPointerEXT: 1025, glSecondaryColor3fEXT: 1031, glSecondaryColorPointerEXT: 1032 };
/** @type {Record<string, number>} */
const floatFrom = { glLineWidth: 0, glPointSize: 0, glVertex2f: 0, glVertex3f: 0,
    glTexCoord2f: 0, glColor3f: 0, glColor4f: 0, glClearColor: 0,
    glBlendColor: 0, glBlendColorEXT: 0, glPolygonOffset: 0, glPolygonOffsetClamp: 0,
    glPolygonOffsetClampEXT: 0, glNormal3f: 0,
    glMultiTexCoord2f: 1, glMultiTexCoord3f: 1, glMultiTexCoord4f: 1,
    glMultiTexCoord2fARB: 1, glMultiTexCoord3fARB: 1, glMultiTexCoord4fARB: 1,
    glProgramEnvParameter4fARB: 2, glProgramLocalParameter4fARB: 2,
    glTexEnvf: 2, glFogf: 1, glAlphaFunc: 1, glTexGenf: 2, glTexParameterf: 2 };
/** @param {any} name */
const slot = name=>GL_COMMANDS.commandSlot(name);
const known = new Map(Object.keys(GL_COMMANDS.COMMANDS).map(n=>[slot(n), n]));
const drawElements = slot('glDrawElements');
const KB = 1024;
/** Whose memory it is that is asked for, in a report. */
const ROOM = Object.freeze({ name: 'gl' });
/** A context's state past the module's own constants and the stack, which grows down from it. */
export const STATE_AT = 192 * KB;
/** The stack a shader is walked in (shader-language/mod.rs STACK). */
const SHADER_STACK = 1024 * KB;
/** @type {any} */
const packedKinds = { attrib: 0, vertex: 1, texCoord: 2, normal: 3, color: 4, secondary: 5 };
const swapped = ()=>1;
const replaySatisfied = Promise.resolve(0x911c);
/** @type {any[]} */
const noArgs = [];
/** The error's word in a context (`renderer.rs`). */
const GL_ERROR = 5800;
const isNumber = (/** @type {any} */ value)=>typeof value === 'number';
/** @param {number} value */
const hex = value=>(value > 255 ? `0x${value.toString(16)}` : `${value}`);
// Attribute frames are private Rust state. Only hand out opaque snapshots.
const snapshots = new WeakMap();

/** @param {any} value @returns {value is ArrayLike<number> & Iterable<number>} */
const isList = value=>Array.isArray(value) || ArrayBuffer.isView(value);

/** @param {any} services @param {WebAssembly.Module} module @param {any} createDevice */
export function rustPlayer(services, module, createDevice){
    /** @type {any} */
    let root;
    const played = playedOpengl(given=>(root = createRustRoot(given, module, createDevice)),
        services);
    return { ...played, play(/** @type {any} */ call){
        const answer = played.play(call);
        root.settle(call);
        return answer;
    } };
}

/** What is accepted and not all of it done, by what says so (`renderer.rs`, 91).
 * @type {Record<number, string>} */
const DEPARTS = {
    0x1004: 'a sampler reads a texture of other numbers than its own: as a missing one',
    0x1005: 'a draw without a program of GLSL is not made into a target of whole numbers: lost',
    0x0200: 'the accumulation buffer is accepted and empty: glAccum has no effect',
    0xc40: 'selection and feedback modes are accepted and record nothing: a program that picks'
        + ' objects with them finds no hits',
    0x884c: 'a draw sampled a depth texture with its comparison on: the depth is read as a value,'
        + ' not compared',
    0x1003: 'a texture of internal format 0x% is kept in eight bits a channel',
    0x84f9: 'a depth was copied, or given in part, into a texture that has a stencil too: the'
        + ' stencil there is left as it was',
    0x8d40: 'a draw sampled a texture its framebuffer draws into, and sampled black instead',
    0xbf2: 'a colour logic operation was enabled and the fragments were written as they are: the'
        + ' GPU path has no logic operations',
    0x8e52: 'a sample mask (glSampleMaski) left out the first sample: every framebuffer here is'
        + ' drawn with one sample, which the mask does not stop',
};

/** A run's import: it reaches the run's functions through `relay`, emptied as the run ends.
 * Chrome's compiled code can outlive the run with the instance in it (`check-wasm-callers.mjs`).
 * @param {any} relay */
const relayed = relay=>(/** @type {number} */ op, /** @type {number} */ address,
    /** @type {number} */ length, /** @type {number} */ mode)=>relay.emit(op, address, length, mode);
const gone = ()=>0;

/**
 * @param {any} given @param {WebAssembly.Module} module @param {any} createDevice
 * @param {any} [local]
 */
export function createRustRoot(given, module, createDevice, local){
    const { run } = given;
    const contexts = new Set();
    /** The state of the heap the contexts' shaders and programs are on (heap.rs), 0 before one. */
    let heapState = 0;
    /** The stack shaders are walked in, from the first of a frame to the frame's end. */
    let shaderStack = 0;
    const leaveStack = ()=>{
        shaderStack && run.give(shaderStack);
        shaderStack = 0;
    };
    /** Theirs, walked after each call. @type {any[]} */
    const holders = [];
    // The read and draw DCs can belong to different contexts.
    const drawables = new Map();
    /** @param {any} key */
    function forget(key){
        const target = drawables.get(key);
        if (!target)
        {
            return;
        }
        drawables.delete(key);
        target.retired = true;
        if (!target.users)
        {
            target.depth?.destroy();
            target.backend.destroyTexture(target.surface.texture);
        }
    }
    /** @param {any} holder */
    const lose = holder=>{
        const error = `0x${holder.alone.toString(16)}`;
        holder.alone = 0;
        if (refusedInRust(`${holder.by} ${error}`))
        {
            const glsl = holder.glslLog ? `; the GLSL refused last: ${holder.glslLog}` : '';
            given.divergence?.('the OpenGL in Rust refused what is right, and what it was for is'
                + ` not drawn: ${holder.by}${holder.given} ${error}${glsl}`, 'loss');
        }
    };
    /** A command the core could not do: said once by its name, and counted. @param {any} what */
    const leftOut = what=>refusedInRust(`${what} left out`) && given.divergence?.(
        `the OpenGL in Rust left out ${what}: what it was for is not drawn`, 'loss');
    const resources = new WeakMap();
    /** @param {any} holder */
    function leave(holder){
        const group = holder.group;
        group.members.delete(holder);
        if (!group.members.size)
        {
            for (const texture of group.images.values()) texture.gpu?.destroy();
            group.images.clear();
            for (const buffer of group.buffers.values()) buffer.destroy?.();
            group.buffers.clear();
        }
    }
    // Index spans belong to this root, not to whichever context last drew them. Each has its
    // place among them: a set made room anew as they came and went.
    /** @type {any[]} */
    const spans = [];
    const copies = createIndexCopies(run);
    /** @param {any} range */
    const release = range=>{
        copies.rest(range.buffer);
        // The last of them in its place.
        const last = spans.pop();
        last.spot = range.spot;
        last === range || (spans[range.spot] = last);
        range.buffer = range.drop = null;
    };
    given.retainIndices = (/** @type {any} */ range)=>{
        range.buffer = copies.take(range.length);
        range.drop = release;
        range.spot = spans.push(range) - 1;
        return range.buffer;
    };
    /** @type {any} */
    let failure = null;
    /** The newest context's figures, of those there are: one gone has given its memory back. */
    const report = ()=>({ rust: [...contexts].at(-1)?.stats(), failure }); // cold: a report
    given.liveDump?.devices.add(report);
    /** @param {any} e */
    const abort = e=>{
        if (!failure)
        {
            failure = String(e.stack ?? e);
            console.error('OpenGL WASM stopped', failure);
            given.divergence?.(failure, 'loss');
        }
        throw e;
    };
    /** @param {any} options */
    function create(options){
        const version = options?.version ?? DEFAULT_VERSION;
        const core = !!((version.profile | version.flags) & 1);
        const omitCompatibility = core || version.major < 3
            || (version.major === 3 && version.minor < 1);
        const names = options?.extensions ?? [];
        const extensions = omitCompatibility
            ? names.filter((/** @type {any} */ n)=>n !== 'GL_ARB_compatibility') : [...names];
        const memory = run.memory;
        const stateBytes = 1040 * KB + 624;
        const size = STATE_AT + stateBytes + 64 * KB;
        const base = run.place(size, ROOM);
        const state = base + STATE_AT;
        let cap = 64 * KB;
        let at = state + stateBytes;
        let scratch = 0;
        /** @type {any} */
        let device;
        let initialized = false;
        /** @type {any} */
        let returned;
        let buffers = 0;
        const words = new Uint32Array(memory.buffer, state, stateBytes / 4);
        const floats = new Float32Array(memory.buffer, state, stateBytes / 4);
        let packets = new Uint32Array(memory.buffer);
        /** @type {any} */
        let input;
        /** @type {any} */
        let view;
        /** @type {any} */
        let single;
        /** @type {any} */
        let doubles;
        /** @param {any} bytes */
        const grow = bytes=>{
            if (bytes > cap)
            {
                if (scratch)
                {
                    run.give(scratch);
                }
                cap = Math.ceil(bytes / 65536) * 65536;
                scratch = at = run.place(cap, ROOM);
                input = null;
            }
            if (!input)
            {
                input = new Uint8Array(memory.buffer, at, cap);
                view = new Uint32Array(memory.buffer, at, cap / 4);
                single = new Float32Array(memory.buffer, at, cap / 4);
                doubles = new DataView(memory.buffer, at, cap);
            }
        };
        grow(0);
        // Completed wire messages for the recorded twin, drained by GL_COUNTS.
        /** @type {any[]} */
        const counts = [];
        const twin = given.model === true;
        /** @type {any} */
        const waits = twin ? new Map() : null;
        const relay = {
            /**
             * @param {number} op @param {number} address @param {number} length
             * @param {number} mode
             */
            emit(op, address, length, mode){
                if (op === 92)
                {
                    // Snapshot the packed result before Rust releases its scratch space.
                    returned = Promise.resolve(new Uint8Array(memory.buffer, address >>> 0,
                        length).slice());
                    return 0;
                }
                if (op === 91)
                {
                    const target = packets[address >>> 2];
                    const value = packets[(address >>> 2)+1];
                    given.divergence?.(DEPARTS[target]?.replace('%', value.toString(16))
                        ?? `glClampColor(0x${target.toString(16)})`
                        + ` was set to 0x${value.toString(16)}, kept and not done: colours are`
                        + ' clamped as by default');
                    return 0;
                }
                if (op === 90)
                {
                    if (twin ? given.occlusionCounted : !local)
                    {
                        (address >>> 0) < packets.byteLength
                            || (packets = new Uint32Array(memory.buffer));
                        counts.push([packets[address >>> 2], (length >>> 0) + (mode >>> 0)*2**32]);
                        given.occlusionCounted?.();
                    }
                    return 0;
                }
                // Copying current generic values may allocate their CPU storage
                // before the destination has a drawable or a GPU device.
                if (!device && op === 38 && !mode)
                {
                    return run.place(length, ROOM);
                }
                // An unattached last member can release a mapped buffer.
                if (!device && op === 47)
                {
                    given.free?.(farther(mode, length));
                    return 0;
                }
                if (!device && op === 39)
                {
                    run.give(length);
                    return 0;
                }
                // Of a program that is not drawn, and why.
                if (op === 96)
                {
                    given.divergence?.(utf8.decode(new Uint8Array(memory.buffer, address,
                        length).slice()), 'loss');
                    return 0;
                }
                // What walks a shader in a call that was not known to.
                if (op === 98)
                {
                    return deep(wasm.glsl_walk, address);
                }
                const answer = device.issue(op, packets, address >>> 2, length, mode);
                if (op === 12)
                {
                    returned = answer;
                }
                return op === 13 || op === 17 || op === 35 || op === 38 || op === 46
                    ? answer : 0;
            },
        };
        const top = new WebAssembly.Global({ value: 'i32', mutable: true }, state);
        const instance = new WebAssembly.Instance(module, { env: {
            memory, __indirect_function_table: new WebAssembly.Table(
                { initial: 128, element: 'anyfunc' }),
            __memory_base: base, __table_base: 0,
            __stack_pointer: top,
            emit: relayed(relay),
        } });
        const wasm = /** @type {any} */ (instance.exports);
        // A context's objects are its group's, and any member may be the last to have one.
        if (!heapState)
        {
            heapState = run.place(wasm.heap_bytes(), ROOM);
            new Uint8Array(memory.buffer, heapState, wasm.heap_bytes()).fill(0);
        }
        wasm.heap_share(heapState);
        /**
         * A call that walks a shader, in a stack for it: the language refuses one nested deeper
         * than this holds (shader-language/mod.rs STACK).
         *
         * @param {(...args: any[]) => any} call @param {...any} args
         */
        const deep = (call, ...args)=>{
            shaderStack ||= run.place(SHADER_STACK, ROOM);
            const was = top.value;
            top.value = shaderStack + SHADER_STACK;
            try
            {
                return call(...args);
            }
            finally
            {
                top.value = was;
            }
        };
        function initialize(width = 0, height = 0){
            wasm.init(state, width, height);
            wasm.drawable(state, false, 0);
            wasm.context_version(state, version.major, version.minor, extensions.length,
                version.flags, version.profile);
            wasm.texture_profile(state, core);
            wasm.defer_draws(state, !!local);
            initialized = true;
        }
        // Direct WGL checks the group identity and its sticky used flag.
        // On replay shareLists receives the played source, not a model group.
        /** @type {any} */
        const holder = { deep, state, drawables, forget, drawKey: undefined, read: null,
            // The error of the call before this one, not said to be the program's yet.
            alone: 0, by: '', given: '', words,
            // What was wrong with the last shader or program refused.
            glslLog: '',
            init(){ if (!initialized)
            {
                initialize();
            } },
            used: ()=>initialized && wasm.group_used(state),
            group: { textures: { objects: new Map() }, images: new Map(), buffers: new Map(),
                members: new Set(),
                get used(){
                    for (const member of this.members)
                    {
                        if (member.used())
                        {
                            return true;
                        }
                    }
                    return false;
                } } };
        holder.group.members.add(holder);
        function attributeFrame(){
            if (!initialized)
            {
                initialize();
            }
            const n = wasm.attribute_bytes();
            grow(n + 7);
            const address = Math.ceil(at / 8) * 8;
            return new Uint8Array(memory.buffer, address, n);
        }
        wasm.__wasm_apply_data_relocs?.();
        if (words.length !== wasm.context_words())
        {
            run.give(base);
            throw new Error('incompatible Rust GL context size');
        }
        // Wall time inside the synchronous command processor, including WebGPU imports.
        // No per-draw timers or fences. GPU completion may happen after play() returns.
        let playMs = 0;
        /** The whole address of a map just made, 0 for none. @param {number} offset */
        const mappedAt = offset=>offset && farther(words[FAR], offset);
        /** @param {number} length @param {number} mode */
        const execute = (length, mode, address = at, pagedAt = -1)=>{
            if (failure)
            {
                throw new Error(failure);
            }
            if (pagedAt >= 0 ? packets.buffer !== memory.buffer
                : address + length*4 > packets.byteLength)
            {
                packets = new Uint32Array(memory.buffer);
            }
            const started = local ? performance.now() : 0;
            const calls = pagedAt < 0 ? wasm.play(state, address, length, mode)
                : wasm.play_pages(state, address, length*4, pagedAt);
            if (local)
            {
                playMs += performance.now() - started;
            }
            if (calls < 0)
            {
                throw new Error('a run of GL commands that is not whole');
            }
            const left = wasm.take_left_out(state);
            left && leftOut(known.get(left - 1) ?? left - 1);
            return calls;
        };
        /** @param {number} op @param {any} args */
        function direct(op, args, count = args.length){
            try
            {
                // WGL supplies private RGBA bytes, never a guest address. Keep
                // this storage only through the synchronous texture write.
                if (op === 1000 || op === extras.glTexImage1D)
                {
                    const rgba = args[count-1]?.stored;
                    if (rgba)
                    {
                        const height = op === 1000 ? args[4] : 1;
                        const bytes = args[3] * height * 4;
                        if (rgba.byteLength < bytes)
                        {
                            throw new RangeError('short drawable');
                        }
                        const src = run.place(bytes, ROOM);
                        try
                        {
                            new Uint8Array(memory.buffer, src, bytes).set(rgba.subarray(0, bytes));
                            wasm.drawable_image(state, args[0], args[2], args[3], height, src,
                                bytes, given.gpuDevice?.limits?.maxTextureDimension2D ?? 8192);
                        }
                        finally { run.give(src); }
                        return;
                    }
                }
                const name = known.get(op);
                const fp = floatFrom[/** @type {any} */ (name)];
                const double =
                    op === extras.glEvalCoord2f || op === 1031 || op === 1022 || op === 1023
                        || name === 'glClearDepth'
                    || name === 'glDepthRange' || name === 'glOrtho'
                    || name === 'glFrustum' || (op >= 1010 && op <= 1014)
                    || (op >= 1052 && op <= 1055) || op === extras.glIndexi
                    || op === 1045 || op === 1046 || op === 1017 || op === 1048;
                const map = op === extras.glMap1f || op === extras.glMap2f;
                if (map)
                {
                    grow(64 + (args.at(-1)?.length ?? 0) * 8);
                }
                let k = 2;
                view[0] = op;
                words[FAR] = 0;
                for (let i = 0; i < count; i++)
                {
                    /** @type {any} */
                    const value = args[i];
                    if (isList(value))
                    {
                        // Both float and double map exports share the same context method.
                        if (map)
                        {
                            view[k++] = 1; // distinguish packed points from a null pointer
                            for (const point of value)
                            {
                                doubles.setFloat64(k*4, point, true);
                                k += 2;
                            }
                            continue;
                        }
                        // Each viewport consumes four words, including pairs of doubles.
                        if (op >= 1059 && op <= 1061)
                        {
                            const n = Math.min(value.length, op === 1061 ? 32 : 64);
                            for (let j = 0; j < n; j++)
                            {
                                if (op === 1061)
                                {
                                    doubles.setFloat64(k*4, value[j], true);
                                }
                                else if (op === 1059)
                                {
                                    single[k] = value[j];
                                }
                                else
                                {
                                    view[k] = value[j];
                                }
                                k += op === 1061 ? 2 : 1;
                            }
                            continue;
                        }
                        if (double || op === 1038 || op === 1033 || op === 1034
                            || (op >= 1026 && op <= 1029) || (op >= 1015 && op <= 1018))
                        {
                            for (let j = 0; j < value.length; j++)
                            {
                                doubles.setFloat64(k*4, value[j], true);
                                k += 2;
                            }
                            continue;
                        }
                        view[k++] = 0;
                        if (name === 'glColor4ubv')
                        {
                            view[k++] = value[0] | value[1]<<8 | value[2]<<16 | value[3]<<24;
                            continue;
                        }
                        single.set(value, k);
                        k += value.length;
                    }
                    else if ((double && op !== 1022) || (map && (i === 1 || i === 2))
                        || (op === extras.glMap2f && (i === 5 || i === 6))
                        || (op === extras.glMapGrid2f && i !== 0 && i !== 3))
                    {
                        doubles.setFloat64(k*4, value, true);
                        k += 2;
                    }
                    else if (i >= fp || op === extras.glClearAccum || op === 1069
                        || (op === 1068 && i >= 1)
                        || (op === extras.glAccum && i === 1) || op === 1044 || op === 1047
                        || (i === 0 && (op === 1039 || op === 1040)))
                    {
                        single[k] = value;
                        k++;
                    }
                    else
                    {
                        // Of what a call here takes, only its pointer can be past 4 GiB.
                        view[k++] = value >= 2 ** 32 ? reach(words, value) : value;
                    }
                }
                view[1] = k * 4;
                returned = undefined;
                execute(k, local && (name === 'glDrawRangeElements'
                    || name === 'glDrawRangeElementsEXT') ? 4 : 3);
                return returned;
            }
            catch (e){
                return abort(e);
            }
        }
        /**
         * The JS command decoder lends us a vector, sometimes larger than the
         * argument list. Pack only the active scalars before the next record.
         *
         * @param {number} op @param {number} count
         */
        const listed = (op, count)=>(/** @type {any} */ values)=>direct(op, values, count);
        const alphaOp = slot('glAlphaFunc');
        const alphaArgs = [0, 0];
        const replyValues = new Float64Array(words.buffer, words.byteOffset + 6104*4, 16);
        const replies = Array.from({ length: 17 }, (_, n)=>n ? replyValues.subarray(0, n) : null);
        const oneTexture = [0];
        const nativeBC = !!given.gpuDevice?.features?.has('texture-compression-bc');
        /** @param {any} compressed */
        const subImage =
            compressed=>
                (/** @type {any} */ dimensions, /** @type {any} */ id, /** @type {any} */ level,
                    /** @type {any} */ box, /** @type {any} */ format, /** @type {any} */ type,
                    /** @type {any} */ pixels)=>
                    wasm.named_sub_image(state, dimensions, id, level, box.x, box.y, box.z,
                        box.width,
                        box.height, box.depth, format, type, reach(words, pixels), compressed);
        /**
         * @param {number} kind @param {any} object @param {any} level @param {number} limit
         * @param {any} [box]
         */
        function readBlocks(kind, object, level, limit, /** @type {any} */ destination = 0, box){
            returned = null;
            // Only the recorded caller needs a status reply. Its model
            // cannot know whether the device retained native storage.
            const recorded = typeof destination === 'object';
            const offset = recorded ? destination.offset : destination;
            if (recorded)
            {
                takeError();
            }
            wasm.read_blocks(state, kind, object, level, limit, offset,
                box?.x ?? 0, box?.y ?? 0, box?.z ?? 0, box?.width ?? 0, box?.height ?? 0,
                box?.depth ?? 0);
            if (!recorded)
            {
                return returned;
            }
            const bufferName = wasm.query(state, 0x88ed);
            /** @param {any} bytes */
            const finish = bytes=>bytes ?? { error: takeError(), bufferName };
            return returned ? returned.then(finish) : finish(null);
        }
        /**
         * @param {number} kind @param {any} object @param {any} level @param {any} format
         * @param {any} type @param {number} limit @param {any} [box]
         */
        function readTexture(kind, object, level, format, type, limit, box){
            returned = null;
            wasm.read_texture(state, kind, object, level, format, type, limit,
                box?.x ?? 0, box?.y ?? 0, box?.z ?? 0, box?.width ?? 0, box?.height ?? 0,
                box?.depth ?? 0);
            return returned;
        }
        /** @param {any} fn */
        const bindList =
            fn=>(/** @type {any} */ first, /** @type {number} */ count, /** @type {any} */ ids)=>{
                const copy = ids && count > 0 && count <= 16;
                if (copy)
                {
                    view.set(ids);
                }
                fn(state, first, count, copy ? view.byteOffset : 0);
            };
        /** @param {number} count */
        function samplerNames(count){
            const address = input.byteOffset;
            return wasm.gen_samplers(state, count, address)
                ? new Uint32Array(run.memory.buffer, address, count).slice() : [];
        }
        /** @param {number} count @param {any} [target] */
        function textureNames(count, target){
            const address = input.byteOffset;
            const first = target === undefined ? wasm.reserve_textures(state, count, address)
                : wasm.create_textures(state, target, count, address);
            if (count === 1 && first)
            {
                oneTexture[0] = first;
                return oneTexture;
            }
            return first ? new Uint32Array(run.memory.buffer, address, count).slice() : [];
        }
        /** @param {boolean} rb @param {boolean} makeLive */
        function targetNames(rb, makeLive){
            return (/** @type {any} */ count)=>{
                const address = input.byteOffset;
                return wasm.gen_targets(state, rb, makeLive, count, address)
                    ? new Uint32Array(run.memory.buffer, address, count).slice() : [];
            };
        }
        /** @param {any} rb */
        const removeTargets =
            rb=>(/** @type {any} */ ctx, /** @type {any} */ address, /** @type {any} */ count)=>
                wasm.delete_targets(ctx, rb, address, count);
        const deleteFrames = removeTargets(false);
        const deleteRenders = removeTargets(true);
        /** @param {any} fn @param {any} ids */
        function objectList(fn, ids){
            grow(ids.length*4);
            const address = input.byteOffset;
            view.set(ids);
            return fn(state, address, ids.length);
        }
        /**
         * @param {number} target @param {any} name @param {string} call
         * @param {boolean} targeted @param {any} args
         */
        function namedTarget(target, name, call, targeted, args){
            const old = wasm.named_frame_target(state, target, name);
            if (old < 0)
            {
                return null;
            }
            try
            {
                return targeted ? context[call](target, ...args) : context[call](...args);
            }
            finally
            {
                wasm.restore_target(state, target, old);
            }
        }
        const parameter = new Float32Array(words.buffer, words.byteOffset + 6104*4, 4);
        const info = new Uint32Array(words.buffer, words.byteOffset + 6104*4, 1);
        /** @param {any} isLocal */
        const getParameter = isLocal=>(/** @type {any} */ target, /** @type {any} */ index)=>
            wasm.get_parameter(state, target, index, isLocal) ? parameter : null;
        /** @param {any} instantiate */
        const bufferNames = instantiate=>(/** @type {any} */ count)=>{
            const address = input.byteOffset;
            if (!wasm.reserve_buffers(state, count, address, instantiate))
            {
                return [];
            }
            if (!local)
            {
                buffers += count;
            }
            return new Uint32Array(run.memory.buffer, address, count);
        };
        /** @param {any} named */
        const copyStore =
            named=>(/** @type {any} */ read, /** @type {any} */ write, /** @type {any} */ from,
                /** @type {any} */ to, /** @type {any} */ length)=>
                wasm.copy_buffer(state, read, write, from, to, length, named);
        /** @param {any} kind */
        const query = kind=>(/** @type {any} */ key)=>replies[wasm.read_state(state, key, kind)];
        const nanos = ()=>Math.round(performance.now()*1e6);
        /** @param {any} value */
        const scalar = value=>value < 0 ? null : [value];
        /** @param {number} target @param {number} count @param {boolean} make */
        function queryNames(target, count, make){
            if (count > 0 && count <= 1 << 20)
            {
                grow(count*4);
            }
            return wasm.gen_queries(state, target, make, count, at)
                ? view.slice(0, count) : [];
        }
        /** @param {any} target */
        function endQuery(target, index = 0){
            wasm.end_query(state, target, index, nanos());
            device.submitQueries();
        }
        /**
         * The recorder deduplicates polls by object identity. Rust owns the
         * measurement and its lifetime, JS only needs a stable promise per wait.
         *
         * @param {any} name
         */
        function countWaited(name){
            if (!twin || context.destroyed)
            {
                return null;
            }
            const ended = wasm.count_waited(state, name, at) >>> 0;
            if (!ended)
            {
                return null;
            }
            if (!waits.has(ended))
            {
                /** @type {any} */
                const asked =
                    { name, target: view[0], ended, available: false, result: 0, samples: 0 };
                let settle;
                asked.done = new Promise(resolve=>{ settle = resolve; });
                waits.set(ended, { query: asked, settle });
            }
            return waits.get(ended).query;
        }
        /** @param {number} ended @param {any} samples */
        function countTold(ended, samples){
            if (!twin || context.destroyed || ended !== (ended >>> 0))
            {
                return;
            }
            const value = wasm.count_told(state, ended, samples);
            const wait = waits.get(ended);
            if (value >= 0 && wait)
            {
                waits.delete(ended);
                Object.assign(wait.query, { available: true, result: value, samples });
                wait.settle();
            }
        }
        /**
         * @param {any} id @param {any} key @param {boolean} buffered @param {any} [offset]
         * @param {any} [wide] @param {any} [signed] @param {any} [buffer]
         */
        function result(id, key, buffered, offset, wide, signed, buffer){
            // Capture the destination before any asynchronous readback.
            const dst = buffered ? buffer ?? wasm.query(state, 0x9193) : 0;
            const read = (serial = 0)=>wasm.query_result(state, id, key, buffered,
                dst, offset, wide, signed, serial);
            /** @param {any} value */
            const reply = value=>buffered ? undefined : scalar(value);
            const value = read();
            if (value >= -1)
            {
                return reply(value);
            }
            const done = twin ? countWaited(id).done : device.waitQueries();
            return done.then(()=>context.destroyed ? null : reply(read(-1-value)));
        }
        /** @param {any} type */
        const pixelMapType = type=>type === 'us' ? 0x1403 : type === 'ui' ? 0x1405 : 0x1406;
        const takeError = ()=>wasm.error(state, 0, 1);
        /** @param {boolean} named */
        const textureParameter =
            (named, integer = false)=>
                (/** @type {any} */ target, /** @type {string} */ key, /** @type {any} */ values)=>{
                    if (!wasm.set_texture_parameter(state, target, key, named, integer,
                        values.length,
                        values[0], values[1], values[2], values[3]))
                    {
                        throw new Error('Unsupported texture parameter ' + key);
                    }
                };
        /** @param {any} target @param {any} key */
        const getTexParameter = (target, key)=>
            replies[wasm.get_texture_parameter(state, target, key, false)];
        /** @param {any} target @param {any} key */
        const getTexEnv = (target, key)=>replies[wasm.get_tex_env(state, target, key)];
        /** @type {any} */
        const context = {
            prepare(){},
            /**
             * @param {any} width @param {any} height @param {any} _xorig @param {any} _yorig
             * @param {any} xmove @param {any} ymove
             */
            glBitmap(width, height, _xorig, _yorig, xmove, ymove){
                if (wasm.bitmap_move(state, width, height, xmove, ymove))
                {
                    given.divergence?.(
                        'glBitmap advances the raster position without drawing glyphs.');
                }
            },
            /**
             * @param {any} x @param {any} y @param {any} width @param {any} height
             * @param {any} type
             */
            glCopyPixels(x, y, width, height, type){
                const answer = wasm.copy_pixels(state, x, y, width, height, type);
                if (answer === 2)
                {
                    given.divergence?.(
                        'glCopyPixels of depth or stencil was accepted and copied nothing');
                }
                else if (!answer)
                {
                    abort(new Error('Cannot submit GL pixel copy'));
                }
            },
            /**
             * @param {any} width @param {any} height @param {any} format @param {any} _type
             * @param {any} texels
             */
            glDrawPixels(width, height, format, _type, texels){
                // The guest adapter already unpacked the image to RGBA bytes.
                const extent = texels?.byteLength ?? 0;
                if (extent)
                {
                    grow(extent);
                    input.set(texels);
                }
                const answer =
                    wasm.draw_pixels(state, width, height, format, input.byteOffset, extent);
                if (answer === 2)
                {
                    given.divergence?.(
                        `glDrawPixels with format ${format} was accepted and drew nothing`);
                }
                else if (!answer)
                {
                    abort(new Error('Cannot submit GL pixel draw'));
                }
            },
            glGetImagingTable(){ wasm.get_imaging_table(state); },
            /** @param {any} x @param {any} y */
            glPixelZoom(x, y){ wasm.pixel_zoom(state, x, y); },
            /** @param {any} key @param {any} value */
            glPixelTransferf(key, value){
                if (wasm.pixel_transfer(state, key, value))
                {
                    given.divergence?.(
                        'a pixel transfer of indices, stencil or depth was set and is applied'
                        + ' to nothing: only colour is transferred through scale, bias and maps');
                }
            },
            get listOpen(){ return wasm.query(state, 0xb33) !== 0; },
            glGenLists: (/** @type {any} */ count)=>wasm.gen_lists(state, count),
            glNewList: (/** @type {any} */ name, /** @type {any} */ mode)=>
                wasm.new_list(state, name, mode),
            glEndList: ()=>wasm.end_list(state),
            glDeleteLists: (/** @type {any} */ first, /** @type {any} */ count)=>
                wasm.delete_lists(state, first, count),
            glIsList: (/** @type {any} */ name)=>wasm.is_list(state, name),
            /** @param {any} count @param {any} offsets */
            glCallLists(count, offsets){
                // Offsets can be signed, unsigned or floating point.
                const extent = 12 + offsets.length * 8;
                grow(extent);
                view[0] = 1064;
                view[1] = extent;
                view[2] = count;
                for (let i = 0; i < offsets.length; i++)
                {
                    doubles.setFloat64(12 + i*8, offsets[i], true);
                }
                execute(extent/4, 3);
            },
            /** @param {any} key @param {any} value */
            glPixelStorei(key, value){ wasm.pixel_store(state, key, value); },
            /** @param {any} map @param {number} extent @param {any} source */
            glPixelMapfv(map, extent, source, type = 'f'){
                if (typeof source === 'number')
                {
                    wasm.pixel_map(state, map, extent, reach(words, source), pixelMapType(type));
                    return;
                }
                if (extent > source.length)
                {
                    throw new RangeError('pixel map length');
                }
                grow(extent * 8);
                for (let i = 0; i < extent; i++) doubles.setFloat64(i * 8, source[i], true);
                wasm.pixel_map(state, map, extent, view.byteOffset, 0x140a);
            },
            /**
             * @param {any} target @param {any} asked @param {string} type @param {any} address
             * @param {number | null} limit
             */
            glGetMapfv(target, asked, type, address, limit){
                const kind = type === 'd' ? 0x140a : type === 'f' ? 0x1406 : 0x1404;
                const bytes = wasm.get_map(state, target, asked, kind, at,
                    limit === null ? 0xffffffff : Math.max(0, limit));
                // Keep the whole guest pointer. Evaluator queries bypass the pack buffer.
                if (bytes && address)
                {
                    given.guest?.setBytes(address, input, 0, bytes);
                }
            },
            /** @param {any} map @param {any} address */
            glGetPixelMapfv(map, address, type = 'f', limit = null){
                wasm.get_pixel_map(state, map, reach(words, address), pixelMapType(type),
                    limit === null ? 0xffffffff : Math.max(0, limit));
            },
            /** @param {any} source */
            glPolygonStipple(source){
                if (source instanceof Uint32Array)
                {
                    if (source.length !== 32)
                    {
                        throw new RangeError('polygon pattern length');
                    }
                    grow(128);
                    view.set(source);
                    wasm.stipple_words(state, view.byteOffset);
                    return;
                }
                wasm.stipple(state, reach(words, source), false, 0);
            },
            /** @param {any} address */
            glGetPolygonStipple(address, limit = null){
                const bytes = limit === null ? 0xffffffff : Math.max(0, limit);
                wasm.stipple(state, reach(words, address), true, bytes);
            },
            /** @param {any} mode @param {any} count @param {any} type @param {any} address */
            glDrawElements(mode, count, type, address){
                view[0] = drawElements;
                view[1] = 24;
                view[2] = mode;
                view[3] = count;
                view[4] = type;
                view[5] = reach(words, address);
                try
                {
                    execute(6, local ? 4 : 3);
                }
                catch (e){
                    abort(e);
                }
            },
            swap(){ return direct(1005, noArgs); },
            get shareGroup(){ return holder.group; },
            /** @param {any} source */
            shareLists(source){
                const other = resources.get(source);
                if (other.group === holder.group)
                {
                    return;
                }
                other.init();
                holder.init();
                if (!wasm.share_group(state, other.state))
                {
                    throw new Error('OpenGL share group could not be joined');
                }
                leave(holder);
                holder.group = other.group;
                holder.group.members.add(holder);
            },
            /** @param {any} mask @param {any} owner */
            copyAttribs(mask, owner){
                const frame = attributeFrame();
                wasm.copy_attributes(state, frame.byteOffset, mask);
                // Only an immediate copy within this root may borrow scratch.
                if (owner === contexts)
                {
                    return frame;
                }
                const saved = { mask };
                snapshots.set(saved, frame.slice());
                return saved;
            },
            /** @param {any} from @param {any} mask */
            pasteAttribs(from, mask){
                if (!initialized)
                {
                    initialize();
                }
                if (mask !== undefined && contexts.has(from))
                {
                    const image = from.copyAttribs(mask, contexts);
                    wasm.paste_attributes(state, image.byteOffset);
                    return;
                }
                const saved = snapshots.get(from);
                const frame = attributeFrame();
                if (saved?.byteLength !== frame.length)
                {
                    throw new TypeError('Expected a GL attribute snapshot');
                }
                frame.set(saved);
                wasm.paste_attributes(state, frame.byteOffset);
            },
            readDrawable(/** @type {any} */ { key, width, height }){
                if (!device || !drawables.has(key))
                {
                    return null;
                }
                wasm.finish_list(state);
                return device.readDrawable(key, width, height);
            },
            attach(/** @type {any} */ { width, height, key, read, doubleBuffered = true,
                depthBits = 24 })
            {
                holder.drawKey = key;
                holder.read = read?.key !== undefined && read.key !== key ? read : null;
                if (device)
                {
                    direct(1007, [width, height]);
                    // Equal-size drawables still have distinct colour/depth.
                    device.selectDrawable(width, height);
                }
                else
                {
                    if (initialized)
                    {
                        wasm.attach_drawable(state, width, height);
                    }
                    else
                    {
                        initialize(width, height);
                    }
                    wasm.drawable(state, doubleBuffered, depthBits);
                    device = createDevice(given, words, floats, wasm, holder);
                }
                wasm.read_drawable_size(state, holder.read?.width ?? 0, holder.read?.height ?? 0);
            },
            /** @param {any} pieces */
            commands(pieces){
                try
                {
                    let made = 0;
                    // A routine writes no pointer past 4 GiB into the ring.
                    words[FAR] = 0;
                    const { records, base: offset, cuts, cutsAt, marks, marksAt,
                        count } = pieces;
                    for (let k = 0; k < count; k++)
                    {
                        const i = cutsAt + k * 2;
                        const start = offset + cuts[i];
                        const end = offset + cuts[i+1];
                        if (start === end)
                        {
                            continue;
                        }
                        if (start < 0 || end < start || end > records.byteLength
                            || (end - start) % 4)
                        {
                            throw new Error('invalid GL piece');
                        }
                        // The reader holds this batch until play returns. Hand WASM
                        // the original address when it belongs to our linear memory.
                        let address = records.byteOffset + start;
                        // Growing shared memory replaces memory.buffer. The ring
                        // opened by the worker still names the same linear memory.
                        if ((address & 3) || (records.buffer !== given.glRing
                            && records.buffer !== memory.buffer))
                        {
                            grow(end - start);
                            input.set(records.subarray(start, end));
                            address = at;
                        }
                        made += execute((end - start) / 4, marks[marksAt+k], address);
                    }
                    return made;
                }
                catch (e){
                    return abort(e);
                }
            },
            countsKnown: ()=>counts.splice(0),
            countWaited, countTold,
            glGenQueries: (/** @type {any} */ count)=>queryNames(0, count, false),
            glCreateQueries: (/** @type {any} */ target, /** @type {any} */ count)=>
                queryNames(target, count, true),
            /** @param {any} ids */
            glDeleteQueries(ids){
                objectList(
                    (/** @type {any} */ ctx, /** @type {any} */ ptr, /** @type {any} */ n)=>
                        wasm.delete_queries(ctx, ptr, n, nanos()), ids);
                device.submitQueries();
            },
            glIsQuery: (/** @type {any} */ id)=>wasm.is_query(state, id),
            glBeginQuery: (/** @type {any} */ target, /** @type {any} */ id)=>
                wasm.begin_query(state, target, 0, id, nanos(), twin),
            glBeginQueryIndexed: (/** @type {any} */ target, /** @type {any} */ i,
                /** @type {any} */ id)=>wasm.begin_query(state, target, i, id, nanos(), twin),
            glEndQuery: endQuery,
            glEndQueryIndexed: endQuery,
            glQueryCounter: (/** @type {any} */ id, /** @type {any} */ target)=>
                wasm.query_counter(state, id, target, nanos(), twin),
            glGetQueryiv: (/** @type {any} */ target, /** @type {any} */ key)=>
                scalar(wasm.query_info(state, target, 0, key, false)),
            glGetQueryIndexediv: (/** @type {any} */ target, /** @type {any} */ i,
                /** @type {any} */ key)=>scalar(wasm.query_info(state, target, i, key, true)),
            glGetQueryObject: (/** @type {any} */ id, /** @type {any} */ key)=>
                result(id, key, false),
            queryIntoBuffer: (/** @type {any} */ id, /** @type {any} */ key,
                /** @type {any} */ offset, /** @type {any} */ wide, /** @type {any} */ signed,
                /** @type {any} */ buffer)=>
                result(id, key, true, offset, wide, signed, buffer),
            /** @param {any} id @param {any} mode */
            glBeginConditionalRender(id, mode){
                if (wasm.conditional_render(state, id, mode, true))
                {
                    given.divergence?.(
                        'Conditional rendering draws until occlusion readback completes.');
                }
            },
            glEndConditionalRender(){ wasm.conditional_render(state, 0, 0, false); },
            /**
             * @param {any} source @param {any} type @param {any} severity @param {any} ids
             * @param {any} on
             */
            glDebugMessageControl(source, type, severity, ids, on){
                grow(ids.length * 4);
                view.set(ids);
                wasm.debug_control(state, source, type, severity, at, ids.length, on);
            },
            /** @param {any} entry @param {any} param */
            debugMessageCallback(entry, param){ wasm.debug_callback(state, entry, param); },
            debugCallback,
            /**
             * @param {any} source @param {any} type @param {any} id @param {any} severity
             * @param {any} text
             */
            glDebugMessageInsert(source, type, id, severity, text){
                return wasm.debug_message(state, source, type, id, severity,
                    textBytes(text, 20), at) ? delivery() : null;
            },
            /** @param {any} source @param {any} id @param {any} text */
            glPushDebugGroup(source, id, text){
                return wasm.push_debug_group(state, source, id, textBytes(text, 20), at)
                    ? delivery() : null;
            },
            glPopDebugGroup(){
                return wasm.pop_debug_group(state, at) ? delivery() : null;
            },
            /** @param {any} count @param {any} room */
            glGetDebugMessageLog(count, room){
                grow(wasm.debug_log_bytes(state));
                const n = wasm.debug_log(state, count, room ?? 0x7fffffff, at);
                if (n < 0)
                {
                    return null;
                }
                const messages = [];
                for (let i = 0, pos = 0; i < n; i++)
                {
                    messages.push(debugMessage(pos));
                    pos += 5 + Math.ceil(view[pos+4] / 4);
                }
                return messages;
            },
            /** @param {any} kind @param {any} name @param {any} text */
            glObjectLabel(kind, name, text){
                const n = textBytes(text ?? '');
                wasm.set_debug_label(state, kind, name, at, n);
            },
            glGetObjectLabel: (/** @type {any} */ kind, /** @type {any} */ name)=>
                textResult(wasm.get_debug_label(state, kind, name, at)),
            /** @param {any} condition @param {any} flags */
            glFenceSync(condition, flags){
                const id = wasm.fence_sync(state, condition, flags) >>> 0;
                if (id)
                {
                    device.fence(id);
                }
                return id;
            },
            glIsSync: (/** @type {any} */ id)=>wasm.is_sync(state, id),
            glDeleteSync: (/** @type {any} */ id)=>wasm.delete_sync(state, id),
            glGetSynciv: (/** @type {any} */ id, /** @type {any} */ key)=>
                wasm.get_sync(state, id, key, device.replayed()) ? info : null,
            glWaitSync: (/** @type {any} */ id, /** @type {any} */ flags,
                /** @type {number} */ timeout)=>
                wasm.wait_sync(state, id, flags, timeout === Number.MAX_SAFE_INTEGER),
            /** @param {any} id @param {any} flags @param {number} timeout */
            glClientWaitSync(id, flags, timeout){
                const value = wasm.client_wait_sync(state, id, flags, timeout > 0,
                    device.replayed());
                return value === 0x911c ? replaySatisfied : value;
            },
            glFlush(){ direct(1043, noArgs); },
            glFinish(){ direct(1043, noArgs); },
            /** @param {...any} args */
            glRectf(...args){ direct(1044, args); },
            glGetGraphicsResetStatus(){ return wasm.reset_status(state); },
            glClearColorv: listed(slot('glClearColor'), 4),
            glClearDepthv: listed(slot('glClearDepth'), 1),
            glDepthRangev: listed(slot('glDepthRange'), 2),
            /** @param {number} func @param {number[]} values */
            glAlphaFuncv(func, values){
                alphaArgs[0] = func;
                alphaArgs[1] = values[0];
                return direct(alphaOp, alphaArgs);
            },
            glLineWidthv: listed(slot('glLineWidth'), 1),
            glPolygonOffsetv: listed(slot('glPolygonOffset'), 2),
            glPolygonOffsetClampv: listed(slot('glPolygonOffsetClamp'), 3),
            glBlendColorv: listed(slot('glBlendColor'), 4),
            glTranslatefv: listed(1012, 3),
            glScalefv: listed(1013, 3),
            glRotatefv: listed(1014, 4),
            glFrustumv: listed(slot('glFrustum'), 6),
            glOrthov: listed(slot('glOrtho'), 6),
            /** @param {any} m */
            glLoadTransposeMatrixf(m){ return direct(1045, [m]); },
            /** @param {any} m */
            glMultTransposeMatrixf(m){ return direct(1046, [m]); },
            /** @param {any} m */
            glLoadMatrixf(m){ return direct(1010, [m]); },
            /** @param {any} m */
            glMultMatrixf(m){ return direct(1011, [m]); },
            /** @param {...any} args */
            glTranslatef(...args){ return direct(1012, args); },
            /** @param {...any} args */
            glScalef(...args){ return direct(1013, args); },
            /** @param {...any} args */
            glRotatef(...args){ return direct(1014, args); },
            /** @param {any} v */
            glColor4fv(v){ return direct(1015, [v]); },
            /** @param {any} id @param {any} key @param {any} v */
            glLightfv(id, key, v){ return direct(1027, [id, key, v]); },
            /** @param {any} id @param {any} key @param {any} v */
            glLightf(id, key, v){ return direct(1027, [id, key, [v]]); },
            /** @param {any} key @param {any} v */
            glLightModelfv(key, v){ return direct(1028, [key, v]); },
            /** @param {any} key @param {any} v */
            glLightModelf(key, v){ return direct(1028, [key, [v]]); },
            /** @param {any} face @param {any} key @param {any} v */
            glMaterialfv(face, key, v){ return direct(1029, [face, key, v]); },
            /** @param {any} face @param {any} key @param {any} v */
            glMaterialf(face, key, v){ return direct(1029, [face, key, [v]]); },
            /** @param {any} face @param {any} mode */
            glColorMaterial(face, mode){ return direct(1030, [face, mode]); },
            /** @param {any} v */
            glPointSizev(v){ return direct(slot('glPointSize'), v, 1); },
            /** @param {any} key @param {any} v */
            glPointParameterfv(key, v){ return direct(1038, [key, v]); },
            /** @param {any} key @param {any} index */
            glGetMultisamplefv(key, index){
                return replies[wasm.sample_position(state, key, index)];
            },
            /** @param {any} key @param {any} v */
            glFogfv(key, v){ return direct(1022, [key, v]); },
            /** @param {any} v */
            glNormal3fv(v){ return direct(1016, [v]); },
            /** @param {...any} args */
            glVertex4f(...args){ return direct(1047, args); },
            /** @param {...any} args */
            glTexCoord3f(...args){ return direct(1048, args); },
            /** @param {...any} args */
            glTexCoord4f(...args){ return direct(1017, args); },
            /** @param {any} v */
            glTexCoord4fv(v){ return direct(1017, [v]); },
            /** @param {any} unit @param {any} v */
            glMultiTexCoord4fvARB(unit, v){ return direct(1018, [unit, v]); },
            /** @param {...any} args */
            glProgramEnvParameter4fARB(...args){
                return direct(args.length === 3 ? slot('glProgramEnvParameter4fvARB')
                    : slot('glProgramEnvParameter4fARB'), args);
            },
            /** @param {...any} args */
            glProgramLocalParameter4fARB(...args){
                return direct(args.length === 3 ? slot('glProgramLocalParameter4fvARB')
                    : slot('glProgramLocalParameter4fARB'), args);
            },
            /**
             * The direct transport normalises scalar texture calls to vector methods.
             *
             * @param {any} target @param {any} key @param {any} values
             */
            glTexEnvfv(target, key, values){
                return direct(1026, [target, key, values]);
            },
            /** @param {any} id @param {any} v */
            glClipPlane(id, v){ return direct(1034, [id, v]); },
            /** @param {any} target @param {any} key @param {any} values */
            glTexGenfv(target, key, values){
                return direct(1033, [target, key, values]);
            },
            /** @param {any} target @param {any} id @param {any} ext */
            bindFramebuffer(target, id, ext){
                wasm.bind_target(state, false, target, id, ext);
            },
            /** @param {any} target @param {any} id @param {any} ext */
            bindRenderbuffer(target, id, ext){
                wasm.bind_target(state, true, target, id, ext);
            },
            /**
             * @param {any} target @param {any} point @param {any} type @param {any} id
             * @param {any} level
             */
            framebufferTexture(target, point, type, id, level){
                wasm.attach_image(state, target, point, type, id, level, false);
            },
            /** @param {any} target @param {any} point @param {any} type @param {any} id */
            glFramebufferRenderbuffer(target, point, type, id){
                wasm.attach_image(state, target, point, type, id, 0, true);
            },
            /**
             * @param {any} target @param {any} samples @param {any} format @param {any} width
             * @param {any} height
             */
            glRenderbufferStorageMultisample(target, samples, format, width, height){
                wasm.render_storage(state, target, samples, format, width, height);
            },
            /** @param {any} buffer @param {any} index @param {any} values @param {string} kind */
            clearBuffer(buffer, index, values, kind){
                wasm.clear_output(state, buffer, index, kind === 'float' ? 0
                    : kind === 'int' ? 1 : 2, values[0], values[1], values[2], values[3]);
            },
            /** @param {any} buffer @param {any} index @param {any} depth @param {any} stencil */
            glClearBufferfi(buffer, index, depth, stencil){
                wasm.clear_output(state, buffer, index, 3, depth, stencil, 0, 0);
            },
            /** @param {...any} args */
            glBlitFramebuffer(...args){
                wasm.blit_frame(state, ...args);
            },
            /** @param {any} target */
            glGenerateMipmap(target){
                if (!wasm.mipmap(state, target, false))
                {
                    throw new Error('Unsupported GL mipmap format');
                }
            },
            /** @param {any} target @param {any} point @param {any} id @param {any} level */
            glFramebufferTexture(target, point, id, level){
                wasm.attach_level(state, target, point, id, level, 0, true, false);
            },
            /**
             * @param {any} target @param {any} point @param {any} id @param {any} level
             * @param {any} layer
             */
            glFramebufferTextureLayer(target, point, id, level, layer, named = false){
                wasm.attach_level(state, target, point, id, level, layer, false, named);
            },
            /** @param {any} ids @param {any} priorities */
            glPrioritizeTextures(ids, priorities){
                if (!ids || !priorities)
                {
                    return direct(slot('glPrioritizeTextures'), [-1, 0, 0]);
                }
                const n = ids.length;
                const bytes = (5 + 2*n)*4;
                grow(bytes);
                view[0] = slot('glPrioritizeTextures');
                view[1] = bytes;
                view[2] = n;
                view[3] = view[4] = 0;
                view.set(ids, 5);
                single.set(priorities, 5+n);
                execute(bytes/4, 3);
            },
            glTexParameterfv: textureParameter(false),
            texParameterI: textureParameter(false, true),
            /**
             * @param {any} x @param {any} y @param {any} width @param {any} height
             * @param {any} format @param {any} type @param {any} limit
             */
            glReadnPixels(x, y, width, height, format, type, limit){
                return direct(1006, [x, y, width, height, format, type, 0, limit]);
            },
            /** @param {number} count */
            glGenProgramsARB(count){
                const address = input.byteOffset;
                return wasm.reserve_programs(state, count, address)
                    ? new Uint32Array(run.memory.buffer, address, count) : [];
            },
            glIsProgramARB: (/** @type {any} */ name)=>wasm.is_program(state, name),
            /** @param {any} ids */
            glDeleteProgramsARB(ids){
                for (const name of ids)
                {
                    wasm.delete_program(state, name);
                }
            },
            /** @param {any} target @param {any} key */
            glGetProgramivARB(target, key){
                return wasm.program_info(state, target, key) ? info : null;
            },
            /** @param {any} target @param {any} key */
            glGetProgramStringARB(target, key){
                if (!wasm.program_info(state, target, key, true))
                {
                    return null;
                }
                const address = info[0];
                wasm.program_info(state, target, 0x8627);
                return new Uint8Array(run.memory.buffer, address, info[0]);
            },
            glGetProgramEnvParameterfvARB: getParameter(false),
            glGetProgramLocalParameterfvARB: getParameter(true),
            /**
             * @param {any} name @param {any} target @param {any} internal @param {any} offset
             * @param {any} bytes @param {any} format @param {any} type @param {any} data
             */
            clearBufferData(name, target, internal, offset, bytes, format, type, data){
                wasm.clear_buffer(state, target, internal, offset ?? 0, bytes, format, type,
                    reach(words, data), offset === null);
            },
            /**
             * @param {any} target @param {any} internal @param {any} format @param {any} type
             * @param {any} data
             */
            glClearBufferData(target, internal, format, type, data){
                wasm.clear_buffer(state, target, internal, 0, 0, format, type,
                    reach(words, data), true);
            },
            /**
             * @param {any} target @param {any} internal @param {any} offset @param {any} bytes
             * @param {any} format @param {any} type @param {any} data
             */
            glClearBufferSubData(target, internal, offset, bytes, format, type, data){
                wasm.clear_buffer(state, target, internal, offset, bytes, format, type,
                    reach(words, data), false);
            },
            /** @param {any} target @param {any} internal @param {any} key */
            glGetInternalformativ(target, internal, key){
                const n = wasm.internal_format(state, target, internal, key);
                return n === 0 ? noArgs : replies[n] ?? null;
            },
            glInvalidateBufferData: (/** @type {any} */ id, /** @type {any} */ offset,
                /** @type {any} */ length)=>
                wasm.invalidate_buffer(state, id, offset !== null, offset, length),
            glInvalidateTexImage: (/** @type {any} */ id, /** @type {any} */ level,
                /** @type {any} */ box)=>wasm.invalidate_texture(state, id, level,
                box?.x ?? 0, box?.y ?? 0, box?.z ?? 0, box?.width ?? 0, box?.height ?? 0,
                box?.depth ?? 0),
            // The JS renderer checks begin/end but does not force a queue submission.
            glTextureBarrier: ()=>wasm.memory_barrier(state, 0, false),
            glMemoryBarrier: (/** @type {any} */ bits, /** @type {any} */ region)=>
                wasm.memory_barrier(state, bits, region),
            glDispatchCompute: (/** @type {any} */ x, /** @type {any} */ y, /** @type {any} */ z)=>
                wasm.dispatch_compute(state, false, x, y, z),
            glDispatchComputeIndirect: (/** @type {any} */ offset)=>
                wasm.dispatch_compute(state, true, offset, 0, 0),
            glBufferStorage: (/** @type {any} */ target, /** @type {any} */ bytes,
                /** @type {any} */ data, /** @type {any} */ flags)=>
                wasm.buffer_storage(state, target, bytes, reach(words, data), flags),
            glMapBufferARB: (/** @type {any} */ target, /** @type {any} */ access)=>
                mappedAt(wasm.map_buffer(state, target, 0, 0, access, true)),
            glMapBufferRange: (/** @type {any} */ target, /** @type {any} */ offset,
                /** @type {any} */ length, /** @type {any} */ access)=>
                mappedAt(wasm.map_buffer(state, target, offset, length, access, false)),
            glFlushMappedBufferRange: (/** @type {any} */ target, /** @type {any} */ offset,
                /** @type {any} */ length)=>
                wasm.flush_mapped(state, target, offset, length),
            glUnmapBufferARB: (/** @type {any} */ target)=>wasm.unmap_buffer(state, target),
            glBindBufferBase: (/** @type {any} */ target, /** @type {any} */ index,
                /** @type {any} */ name)=>
                wasm.bind_indexed_buffer(state, target, index, name, 0, 0, false),
            glBindBufferRange: (/** @type {any} */ target, /** @type {any} */ index,
                /** @type {any} */ name, /** @type {any} */ offset, /** @type {any} */ extent)=>
                wasm.bind_indexed_buffer(state, target, index, name, offset, extent, true),
            /**
             * @param {any} target @param {any} first @param {number} count @param {any} strings
             * @param {any} ranges
             */
            glBindBuffers(target, first, count, strings, ranges){
                // Rust rejects invalid spans before reading any words. All valid
                // lists fit in the initial input, including both signed arrays.
                if (strings && count > 0 && 3 * count <= view.length)
                {
                    for (let k = 0; k < count; k++)
                    {
                        view[k] = strings[k];
                        if (ranges)
                        {
                            view[count+k] = ranges.offsets[k];
                            view[2*count+k] = ranges.sizes[k];
                        }
                    }
                }
                wasm.bind_indexed_buffers(state, target, first, count,
                    strings ? input.byteOffset : 0, !!ranges);
            },
            glGenBuffersARB: bufferNames(false),
            glCreateBuffers: bufferNames(true),
            glCopyBufferSubData: copyStore(false),
            glCopyNamedBufferSubData: copyStore(true),
            /** @param {string} call @param {any} id @param {any} rest */
            namedBuffer(call, id, rest){
                const target = wasm.named_target(state, id);
                if (!target)
                {
                    return null;
                }
                try
                {
                    if (typeof context[call] !== 'function')
                    {
                        throw new Error('Unsupported named buffer operation ' + call);
                    }
                    return context[call](target, ...rest);
                }
                finally
                {
                    wasm.named_done(state);
                }
            },
            glIsBufferARB: (/** @type {any} */ name)=>wasm.is_buffer(state, name),
            /** @param {any} ids */
            glDeleteBuffersARB(ids){
                for (const name of ids)
                {
                    wasm.delete_buffer(state, name);
                }
            },
            glGetBufferParameterivARB: (/** @type {any} */ target, /** @type {any} */ key)=>
                wasm.buffer_info(state, target, key, false) ? info : null,
            glGetBufferPointervARB: (/** @type {any} */ target, /** @type {any} */ key)=>
                wasm.buffer_info(state, target, key, true)
                    ? [farther(words[FAR], info[0])] : null,
            /** @param {any} target @param {any} offset @param {number} length */
            glGetBufferSubDataARB(target, offset, length){
                const address = wasm.read_buffer(state, target, offset, length) >>> 0;
                if (!address)
                {
                    return null;
                }
                return device?.computeRead?.(words[6104], offset, length, words[6105])
                    ?? new Uint8Array(run.memory.buffer, address, length);
            },

            storesAsked: ()=>remoteStores,
            /**
             * The caller copies this view into a reply before the next GL call.
             *
             * @param {any} id @param {number} length
             */
            bufferStore(id, offset = 0, length){
                const address = wasm.buffer_store(state, id) >>> 0;
                if (!address)
                {
                    return null;
                }
                const extent = info[0];
                length ??= extent;
                // The recorder validates the guest call, including an invalid
                // range. Never read or return a view outside this allocation.
                if (offset < 0 || length < 0 || offset + length > extent)
                {
                    return null;
                }
                return device?.computeRead?.(id, offset, length, extent)
                    ?? new Uint8Array(run.memory.buffer, address + offset, length);
            },
            glGenSamplers: samplerNames,
            glCreateSamplers: samplerNames,
            glDeleteSamplers: (/** @type {any} */ ids)=>objectList(wasm.delete_samplers, ids),
            glIsSampler: (/** @type {any} */ name)=>wasm.is_sampler(state, name),
            glBindSampler: (/** @type {any} */ unit, /** @type {any} */ id)=>
                wasm.bind_sampler(state, unit, id),
            glBindSamplers: bindList(wasm.bind_samplers),
            /** @param {any} id @param {any} key @param {any} values */
            samplerParameter(id, key, values){
                wasm.sampler_parameter(state, id, key, values.length, values[0], values[1],
                    values[2], values[3]);
            },
            getSamplerParameter: (/** @type {any} */ name, /** @type {any} */ key)=>
                replies[wasm.get_sampler_parameter(state, name, key)],
            /**
             * @param {any} _name @param {any} id @param {any} level @param {any} box
             * @param {any} format @param {any} type @param {any} data
             */
            clearTexImage(_name, id, level, box, format, type, data){
                const texelBytes = data && wasm.clear_pixel_size(format, type);
                if (texelBytes)
                {
                    if (data instanceof Uint8Array)
                    {
                        if (data.byteLength < texelBytes)
                        {
                            wasm.error(state, 0x501, 0);
                            return;
                        }
                        input.set(data.subarray(0, texelBytes));
                    }
                    else
                    {
                        given.guest.snapshot(data, texelBytes, input, 0);
                    }
                }
                wasm.clear_texture(state, id, level, format, type, texelBytes ? at : 0, !!box,
                    box?.x ?? 0, box?.y ?? 0, box?.z ?? 0, box?.width ?? 0, box?.height ?? 0,
                    box?.depth ?? 0);
            },
            glCopyImageSubData: (/** @type {any} */ a, /** @type {any} */ ta,
                /** @type {any} */ la, /** @type {any} */ ax, /** @type {any} */ ay,
                /** @type {any} */ az, /** @type {any} */ z, /** @type {any} */ tz,
                /** @type {any} */ lz, /** @type {any} */ zx, /** @type {any} */ zy,
                /** @type {any} */ zz, /** @type {any} */ w, /** @type {any} */ h,
                /** @type {any} */ count)=>
                wasm.copy_image(state, a, ta, la, ax, ay, az, z, tz, lz, zx, zy, zz, w, h, count),
            copyTextureSubImage: (/** @type {any} */ dimensions, /** @type {any} */ id,
                /** @type {any} */ level, /** @type {any} */ dx, /** @type {any} */ dy,
                /** @type {any} */ face, /** @type {any} */ x, /** @type {any} */ y,
                /** @type {any} */ w, /** @type {any} */ h)=>
                wasm.copy_named(state, dimensions, id, level, dx, dy, face, x, y, w, h),
            textureSubImage: subImage(false),
            compressedTextureSubImage: subImage(true),
            glGetCompressedTexImageARB: (/** @type {any} */ target, /** @type {any} */ level,
                /** @type {number} */ offset)=>
                readBlocks(0, target, level, 0x7fffffff, offset),
            glGetCompressedTextureImage: (/** @type {any} */ id, /** @type {any} */ level,
                /** @type {any} */ limit, /** @type {number} */ offset)=>
                readBlocks(1, id, level, limit, offset),
            glGetCompressedTextureSubImage: (/** @type {any} */ id, /** @type {any} */ level,
                /** @type {any} */ box, /** @type {any} */ limit, /** @type {number} */ offset)=>
                readBlocks(2, id, level, limit, offset, box),
            /** @param {any} target @param {any} level @param {any} format @param {any} type */
            glGetTexImage(target, level, format, type){
                /** @type {any} */
                const answer = readTexture(0, target, level, format, type, 0x7fffffff);
                return answer?.then((/** @type {any} */ packed)=>packed && { packed }) ?? null;
            },
            getnTexImage: (/** @type {any} */ compressed, /** @type {any} */ target,
                /** @type {any} */ level, /** @type {any} */ format, /** @type {any} */ type,
                /** @type {any} */ limit)=>
                readTexture(compressed ? 4 : 1, target, level, format, type, limit),
            glGetTextureImage: (/** @type {any} */ id, /** @type {any} */ level,
                /** @type {any} */ format, /** @type {any} */ type, /** @type {any} */ limit)=>
                readTexture(2, id, level, format, type, limit),
            glGetTextureSubImage: (/** @type {any} */ id, /** @type {any} */ level,
                /** @type {any} */ box, /** @type {any} */ format, /** @type {any} */ type,
                /** @type {any} */ limit)=>
                readTexture(3, id, level, format, type, limit, box),
            glCompressedTexImage3DARB: (/** @type {any} */ target, /** @type {any} */ level,
                /** @type {any} */ format, /** @type {any} */ w, /** @type {any} */ h,
                /** @type {any} */ d, /** @type {any} */ border, /** @type {any} */ extent,
                /** @type {any} */ data)=>
                wasm.compressed_volume(state, target, level, format, w, h, d, extent,
                    reach(words, data), false, border, 0, 0, nativeBC),
            glCompressedTexSubImage3DARB: (/** @type {any} */ target, /** @type {any} */ level,
                /** @type {any} */ x, /** @type {any} */ y, /** @type {any} */ z,
                /** @type {any} */ w, /** @type {any} */ h, /** @type {any} */ d,
                /** @type {any} */ format, /** @type {any} */ extent,
                /** @type {any} */ data)=>
                wasm.compressed_volume(state, target, level, format, w, h, d, extent,
                    reach(words, data), true, x, y, z, nativeBC),
            glTexImage3D: (/** @type {any} */ target, /** @type {any} */ level,
                /** @type {any} */ internal, /** @type {any} */ w, /** @type {any} */ h,
                /** @type {any} */ d, /** @type {any} */ border, /** @type {any} */ format,
                /** @type {any} */ type, /** @type {any} */ pixels)=>
                wasm.image_3d(state, target, level, internal, border, w, h, d, format, type,
                    reach(words, pixels)),
            glTexSubImage3D: (/** @type {any} */ target, /** @type {any} */ level,
                /** @type {any} */ x, /** @type {any} */ y, /** @type {any} */ z,
                /** @type {any} */ w, /** @type {any} */ h, /** @type {any} */ d,
                /** @type {any} */ format, /** @type {any} */ type,
                /** @type {any} */ pixels)=>
                wasm.sub_image_3d(state, target, level, x, y, z, w, h, d, format, type,
                    reach(words, pixels)),
            glTexBuffer: (/** @type {any} */ target, /** @type {any} */ internal,
                /** @type {any} */ buffer)=>
                wasm.tex_buffer(state, target, internal, buffer, false, false, 0, 0),
            glTexBufferRange: (/** @type {any} */ target, /** @type {any} */ internal,
                /** @type {any} */ buffer, /** @type {any} */ offset, /** @type {any} */ extent)=>
                wasm.tex_buffer(state, target, internal, buffer, false, true, offset, extent),
            glTextureBuffer: (/** @type {any} */ id, /** @type {any} */ internal,
                /** @type {any} */ buffer, /** @type {any} */ range)=>
                wasm.tex_buffer(state, id, internal, buffer, true, !!range,
                    range?.offset ?? 0, range?.size ?? 0),
            glTextureView: (/** @type {any} */ id, /** @type {any} */ target,
                /** @type {any} */ original, /** @type {any} */ internal, /** @type {any} */ level,
                /** @type {any} */ levels, /** @type {any} */ layer,
                /** @type {any} */ layers)=>
                wasm.texture_view(state, id, target, original, internal, level, levels, layer,
                    layers),
            glTexImageMultisample: (/** @type {any} */ target, /** @type {any} */ samples,
                /** @type {any} */ internal, /** @type {any} */ w, /** @type {any} */ h,
                /** @type {any} */ d, /** @type {any} */ fixed)=>
                wasm.multisample(state, target, samples, internal, w, h, d, fixed, false, false),
            glTexStorageMultisample: (/** @type {any} */ target, /** @type {any} */ samples,
                /** @type {any} */ internal, /** @type {any} */ w, /** @type {any} */ h,
                /** @type {any} */ d, /** @type {any} */ fixed)=>
                wasm.multisample(state, target, samples, internal, w, h, d, fixed, true, false),
            glTextureStorageMultisample: (/** @type {any} */ id, /** @type {any} */ samples,
                /** @type {any} */ internal, /** @type {any} */ w, /** @type {any} */ h,
                /** @type {any} */ d, /** @type {any} */ fixed)=>
                wasm.multisample(state, id, samples, internal, w, h, d, fixed, true, true),
            glTexStorage3D: (/** @type {any} */ target, /** @type {any} */ levels,
                /** @type {any} */ internal, /** @type {any} */ w, /** @type {any} */ h,
                /** @type {any} */ d)=>
                wasm.storage_3d(state, target, levels, internal, w, h, d, nativeBC, false),
            glTexStorage1D: (/** @type {any} */ target, /** @type {any} */ levels,
                /** @type {any} */ internal, /** @type {any} */ w)=>
                wasm.storage_1d(state, target, levels, internal, w),
            glTexStorage2D: (/** @type {any} */ target, /** @type {any} */ levels,
                /** @type {any} */ internal, /** @type {any} */ w, /** @type {any} */ h)=>
                wasm.storage_2d(state, 0, target, levels, internal, w, h, nativeBC),
            textureStorage: (/** @type {number} */ dimensions, /** @type {any} */ id,
                /** @type {any} */ levels, /** @type {any} */ internal, /** @type {any} */ w,
                /** @type {any} */ h, /** @type {any} */ d)=>dimensions === 3
                ? wasm.storage_3d(state, id, levels, internal, w, h, d, nativeBC, true)
                : wasm.storage_2d(state, dimensions, id, levels, internal, w, h, nativeBC),
            glCreateTextures: (/** @type {any} */ target, /** @type {any} */ count)=>
                textureNames(count, target),
            glBindTextureUnit: (/** @type {any} */ unit, /** @type {any} */ id)=>
                wasm.bind_unit(state, unit, id),
            glBindTextures: bindList(wasm.bind_units),
            glBindImageTexture: (/** @type {any} */ unit, /** @type {any} */ id,
                /** @type {any} */ level, /** @type {any} */ layered, /** @type {any} */ layer,
                /** @type {any} */ access, /** @type {any} */ format)=>
                wasm.bind_image_texture(state, unit, id, level, layered, layer, access, format),
            glBindImageTextures: bindList(wasm.bind_image_textures),
            textureParameter: textureParameter(true),
            textureParameterI: textureParameter(true, true),
            glGenTextures: (/** @type {any} */ count)=>textureNames(count),
            glDeleteTextures: (/** @type {any} */ ids)=>objectList(wasm.delete_textures, ids),
            glAreTexturesResident: (/** @type {any} */ ids)=>
                objectList(wasm.resident_textures, ids),
            glIsTexture: (/** @type {any} */ name)=>wasm.is_texture(state, name),
            isTextureComplete: (/** @type {any} */ target)=>
                !!wasm.is_texture_complete(state, target),
            wholeTexture: (/** @type {any} */ target)=>wasm.whole_texture(state, target) >>> 0,
            glGetTexParameterfv: getTexParameter,
            glGetTexParameteriv: getTexParameter,
            getTextureParameter: (/** @type {any} */ name, /** @type {any} */ key)=>
                replies[wasm.get_texture_parameter(state, name, key, true)],
            glGetTexLevelParameteriv: (/** @type {any} */ target, /** @type {any} */ level,
                /** @type {any} */ key)=>
                replies[wasm.get_texture_level(state, target, level, key, false)],
            glGetTextureLevelParameter: (/** @type {any} */ name, /** @type {any} */ level,
                /** @type {any} */ key)=>
                replies[wasm.get_texture_level(state, name, level, key, true)],
            namedFramebuffer: (/** @type {any} */ call, /** @type {any} */ name,
                /** @type {any} */ read, /** @type {any} */ targeted, /** @type {any} */ args)=>
                namedTarget(read ? 0x8ca8 : 0x8ca9, name, call, targeted, args),
            namedRenderbuffer: (/** @type {any} */ call, /** @type {any} */ name,
                /** @type {any} */ args)=>namedTarget(0x8d41, name, call, true, args),
            /**
             * @param {any} name @param {any} point @param {any} id @param {any} level
             * @param {any} layer
             */
            namedFramebufferTexture(name, point, id, level, layer){
                return namedTarget(0x8ca9, name, layer === null
                    ? 'glFramebufferTexture' : 'glFramebufferTextureLayer',
                true, [point, id, level, layer, true]);
            },
            /** @param {any} name @param {number} target */
            glCheckNamedFramebufferStatus(name, target){
                return target === 0x8d40 || target === 0x8ca9 || target === 0x8ca8
                    ? namedTarget(target, name, 'glCheckFramebufferStatus', true, [])
                    : wasm.framebuffer_status(state, target);
            },
            /** @param {any} read @param {any} draw @param {any} args */
            glBlitNamedFramebuffer(read, draw, args){
                return namedTarget(0x8ca8, read, 'namedFramebuffer', false,
                    ['glBlitFramebuffer', draw, false, false, args]);
            },
            /** @param {number} target @param {any} count @param {any} ids @param {any} box */
            glInvalidateFramebuffer(target, count, ids, box){
                const key = target === 0x8ca8 ? 0x8caa
                    : target === 0x8d40 || target === 0x8ca9 ? 0x8ca6 : 0;
                if (!key)
                {
                    wasm.error(state, 0x500, false);
                }
                else if (wasm.read_state(state, key, 1))
                {
                    context.glInvalidateNamedFramebuffer(replyValues[0], count, ids, box);
                }
            },
            /** @param {number} name @param {any} count @param {any} ids @param {any} box */
            glInvalidateNamedFramebuffer(name, count, ids, box){
                grow(ids.length*4);
                const address = input.byteOffset;
                view.set(ids);
                wasm.invalidate_attachments(state, name, count, address, ids.length,
                    box?.width ?? 0, box?.height ?? 0);
            },
            /** @param {any} name */
            glGenerateTextureMipmap(name){
                if (!wasm.mipmap(state, name, true))
                {
                    throw new Error('Unsupported named GL mipmap format');
                }
            },
            glGenFramebuffers: targetNames(false, false),
            glCreateFramebuffers: targetNames(false, true),
            glDeleteFramebuffers: (/** @type {any} */ ids)=>objectList(deleteFrames, ids),
            glIsFramebuffer: (/** @type {any} */ id)=>wasm.is_target(state, false, id),
            glGenRenderbuffers: targetNames(true, false),
            glCreateRenderbuffers: targetNames(true, true),
            glDeleteRenderbuffers: (/** @type {any} */ ids)=>objectList(deleteRenders, ids),
            glIsRenderbuffer: (/** @type {any} */ id)=>wasm.is_target(state, true, id),
            glCheckFramebufferStatus: (/** @type {any} */ target)=>
                wasm.framebuffer_status(state, target),
            glGetFramebufferAttachmentParameteriv: (/** @type {any} */ target,
                /** @type {any} */ point, /** @type {any} */ key)=>
                replies[wasm.attachment_query(state, target, point, key)],
            glGetRenderbufferParameteriv: (/** @type {any} */ target, /** @type {any} */ key)=>
                replies[wasm.render_query(state, target, key)],
            glDrawBuffers: (/** @type {any} */ ids)=>objectList(wasm.draw_buffers, ids),
            // Preserve the ABI's target/name distinction. Rust resolves the object.
            framebufferBoundTo: (/** @type {any} */ target)=>target,
            framebufferNamed: (/** @type {any} */ name)=>name,
            /** @param {string} call @param {any} id @param {any} key @param {any} value */
            framebufferParameter(call, id, key, value){
                const named = call !== 'glFramebufferParameteri';
                wasm.frame_parameter(state, id, named, key, value, true);
            },
            /** @param {string} call @param {any} id @param {any} key */
            getFramebufferParameter(call, id, key){
                const named = call !== 'glGetFramebufferParameteriv';
                return replies[wasm.frame_parameter(state, id, named, key, 0, false)];
            },
            glGetFramebufferParameterivEXT: (/** @type {any} */ name, /** @type {any} */ key)=>
                replies[wasm.frame_parameter(state, name, 2, key, 0, false)],
            /** @param {any} name @param {any} index */
            glGetStringi(name, index){
                return wasm.string_query(state, name, index, true) ? extensions[index] : null;
            },
            /** @param {any} name */
            glGetString(name){
                if (!wasm.string_query(state, name, 0, false))
                {
                    return null;
                }
                switch (name)
                {
                    case 0x1f00: return 'Bottlify Project';
                    case 0x1f01: return VIDEO_ADAPTER_NAME;
                    case 0x1f02: return versionString(version);
                    case 0x1f03: return extensions.join(' ');
                    case 0x8b8c: return shadingLanguageVersion(version);
                    case 0x8874: return '';
                    default: wasm.error(state, 0x500, 0); return null;
                }
            },
            /** @param {any} key @param {string} as */
            getTyped(key, as){
                const kind = as === 'bool' ? 0 : as === 'float' ? 2 : 1;
                const n = wasm.read_typed(state, key, kind);
                return n < 0 ? null : Array.from(replyValues.subarray(0, n));
            },
            glGetBooleanv: query(0), glGetIntegerv: query(1), glGetFloatv: query(2),
            glGetInteger64v: query(3),
            glGetPointerv: (/** @type {any} */ key)=>replies[wasm.read_pointer(state, key)],
            glGetLightfv: (/** @type {any} */ id, /** @type {any} */ key)=>
                replies[wasm.get_lighting(state, 0, id, key)],
            glGetMaterialfv: (/** @type {any} */ face, /** @type {any} */ key)=>
                replies[wasm.get_lighting(state, 1, face, key)],
            glGetClipPlane: (/** @type {any} */ id)=>replies[wasm.get_clip(state, id)],
            glGetTexGenfv: (/** @type {any} */ coord, /** @type {any} */ key)=>
                replies[wasm.get_tex_gen(state, coord, key)],
            glGetTexEnvfv: getTexEnv,
            glGetTexEnviv: getTexEnv,
            glIsEnabled: (/** @type {any} */ key)=>wasm.enabled(state, key),
            glIsEnabledi: (/** @type {any} */ key, /** @type {any} */ i)=>
                wasm.enabled_at(state, key, i),
            glGetError: takeError, takeError,
            /** @param {any} value */
            putError(value){ wasm.error(state, value, 0); },
            errorCause(){},
            // The program's own error, and this context's by the same call (`settle`); one that
            // answers the program itself has it to be asked for.
            raised(){
                if (!local && !twin)
                {
                    takeError();
                    holder.alone = 0;
                }
            },
            flushDevice(){
                if (device)
                {
                    wasm.finish_list(state);
                    device.flush();
                }
            },
            destroy(){
                if (contexts.delete(context))
                {
                    holders.splice(holders.indexOf(holder), 1);
                    if (device)
                    {
                        failure || wasm.finish_list(state);
                        device.close();
                    }
                    else if (initialized)
                    {
                        wasm.release_vaos(state);
                        wasm.release_textures(state);
                    }
                    leave(holder);
                    resources.delete(context);
                    scratch && run.give(scratch);
                    run.give(base);
                    context.destroyed = true;
                    relay.emit = gone;
                    // Release blocked readers without resuming into freed memory.
                    waits?.forEach((/** @type {any} */ wait)=>wait.settle());
                    waits?.clear();
                }
            },
            destroyed: false,
            stats: ()=>({ names: initialized ? wasm.texture_count(state) : 0, buffers, playMs,
                draws: words[62], swaps: words[63],
                ...device?.stats() }),
        };
        // GLSL and debug calls are synchronous. Text uses the same one-byte
        // encoding as the Win32 wrapper. Only the API reply leaves scratch.
        function debugCallback(){
            return { entry: wasm.debug_pointer(state, false),
                parameter: wasm.debug_pointer(state, true) };
        }
        /** @param {number} pos */
        function debugMessage(pos){
            return { source: view[pos], type: view[pos+1], id: view[pos+2], severity: view[pos+3],
                text: textResult(view[pos+4], (pos+5)*4) };
        }
        function delivery(){
            return { ...debugCallback(), message: debugMessage(0) };
        }
        /** Texts one after another in the scratch, a byte a character, and their length together.
         * @param {string[]} values */
        function textsBytes(values, offset = 0){
            const end = values.reduce((sum, one)=>sum + one.length, offset);
            grow(end);
            let to = offset;
            for (const value of values)
            {
                for (let i = 0; i < value.length; i++) input[to++] = value.charCodeAt(i);
            }
            return end - offset;
        }
        /** @param {string} value */
        const textBytes = (value, offset = 0)=>textsBytes([value], offset);
        /** A shader's strings after the length of each, -1 for none. @param {string[]} sources */
        function sourceBytes(sources){
            const bytes = sources ? textsBytes(sources, 4*sources.length) : -1;
            sources?.forEach((one, k)=>{ view[k] = one.length; });
            return bytes;
        }
        /** @param {number} n */
        function textResult(n, offset = 0){
            if (n < 0)
            {
                return null;
            }
            let value = '';
            for (let i = 0; i < n; i += 4096)
            {
                value +=
                    String.fromCharCode(...input.subarray(offset+i, offset+Math.min(i+4096, n)));
            }
            return value;
        }
        /** The words an answer left in the scratch, none below 0. @param {number} n */
        const wordsLeft = n=>n < 0 ? null : Array.from(view.subarray(0, n));
        const glslInfo = new Uint32Array(words.buffer, words.byteOffset + 6104*4, 1);
        const groupSize = new Uint32Array(words.buffer, words.byteOffset + 6104*4, 3);
        /** @param {any} kind */
        const objectQuery =
            kind=>(/** @type {any} */ id, /** @type {number} */ key)=>
                wasm.glsl_query(state, id, kind, key)
                    ? (key === 0x8267 ? groupSize : glslInfo) : null;
        /** A log or a source, of any length.
         * @param {number} id @param {number} kind @param {boolean} source */
        const shaderText = (id, kind, source)=>{
            const length = wasm.glsl_string(state, id, kind, source, 0);
            grow(length);
            return textResult(length < 0 ? length : wasm.glsl_string(state, id, kind, source, at));
        };
        /** @param {any} kind */
        const objectLog = kind=>(/** @type {any} */ id)=>shaderText(id, kind, false);
        /** Keeps what is said of a shader (1) or a program (2) that failed.
         * @param {number} id @param {number} kind @param {number} status */
        const noteLog = (id, kind, status)=>{
            const answered = wasm.glsl_query(state, id, kind, status);
            if (answered && !glslInfo[0] && (kind === 1 || !holder.glslLog))
            {
                holder.glslLog = shaderText(id, kind, false) ?? '';
            }
        };
        /** @param {any} kind */
        const lookupName =
            kind=>(/** @type {any} */ id, /** @type {any} */ name, /** @type {string} */ what)=>{
                const extent = textBytes(name);
                return wasm.glsl_location(state, id, kind === 2 && what === 'index' ? 3 : kind,
                    at, extent);
            };
        /** @param {any} uniform */
        const subroutineSlot =
            uniform=>(/** @type {any} */ id, /** @type {any} */ type, /** @type {any} */ name)=>{
                const n = textBytes(name);
                const place =
                wasm.glsl_subroutine_slot(state, id, type, uniform, at, n);
                return uniform ? place : place >>> 0;
            };
        /** @param {any} uniform */
        const subroutineName =
            uniform=>(/** @type {any} */ id, /** @type {any} */ type, /** @type {any} */ index)=>
                textResult(wasm.glsl_subroutine_name(state, id, type, uniform, index, at));
        /** @param {any} index */
        const resourceLocation =
            index=>(/** @type {any} */ id, /** @type {any} */ iface, /** @type {any} */ name)=>{
                const n = textBytes(name);
                return wasm.glsl_resource_location(state, id, iface, index, at, n);
            };
        /** @param {any} kind */
        const activeName = kind=>(/** @type {any} */ id, /** @type {any} */ index)=>{
            const n = wasm.glsl_entry(state, id, kind, index, at);
            return n ? { name: textResult(n, 8), size: view[1], type: view[0] } : null;
        };
        /** @param {any} id @param {any} location @param {number} limit */
        function getUniform(id, location, limit){
            const answer = wasm.glsl_read(state, id, location, at);
            if (!answer)
            {
                return null;
            }
            const extent = answer & 255;
            if (limit < extent*4)
            {
                wasm.error(state, 0x502, 0);
                return null;
            }
            const kind = answer >>> 8;
            const Type = kind === 0 ? Float32Array : kind === 2 ? Uint32Array : Int32Array;
            const values = new Type(input.buffer, at, extent);
            return kind === 2 ? { values, float: false, unsigned: true }
                : { values, float: kind === 0 };
        }
        /**
         * @param {any} program @param {any} loc @param {any} count @param {any} values
         * @param {string} kind @param {number} cols @param {any} rows @param {boolean} transpose
         */
        function setUniform(program, loc, count, values, kind, cols, rows, transpose){
            const type = kind === 'f' ? 0 : kind === 'i' ? 1 : kind === 'u' ? 2
                : kind === 'd' ? 4 : 255;
            const n = values.length;
            grow((kind === 'd' ? 8 : 4)*n);
            if (kind === 'd')
            {
                for (let i = 0; i < n; i++) doubles.setFloat64(i*8, values[i], true);
            }
            else
            {
                (type === 0 ? single : view).set(values);
            }
            wasm.glsl_write(state, program !== undefined, program, loc, count, type, cols, rows,
                !!transpose, at, kind === 'd' ? 2*n : n);
        }
        Object.assign(context, {
            glCreateShader: (/** @type {any} */ type)=>wasm.glsl_create(state, false, type),
            glCreateProgram: ()=>wasm.glsl_create(state, true, 0),
            glProgramParameteri: (/** @type {any} */ id, /** @type {any} */ key,
                /** @type {any} */ value)=>wasm.glsl_parameter(state, id, key, value),
            glGetProgramBinary: (/** @type {any} */ id)=>wasm.glsl_binary(state, id, false),
            glProgramBinary: (/** @type {any} */ id)=>wasm.glsl_binary(state, id, true),
            glReleaseShaderCompiler: ()=>wasm.glsl_release_compiler(state),
            /** @param {any} stage @param {any} key */
            glGetShaderPrecisionFormat(stage, key){
                if (!wasm.glsl_precision(state, stage, key))
                {
                    return null;
                }
                return { range: [words[6104], words[6105]], precision: words[6106] };
            },
            /** @param {any} ids @param {any} format @param {any} length @param {any} binary */
            glShaderBinary(ids, format, length, binary){
                const offset = ids.length*4;
                const bytes = binary?.byteLength ?? 0;
                grow(offset+bytes);
                view.set(ids);
                if (bytes)
                {
                    putBytes(input, offset, binary);
                }
                wasm.glsl_shader_binary(state, at, ids.length, format, length, bytes);
            },
            /** @param {any} id @param {string} entry @param {any} indices @param {any} values */
            glSpecializeShader(id, entry, indices, values){
                const n = indices.length;
                grow(n*8 + entry.length);
                view.set(indices);
                view.set(values, n);
                textBytes(entry, n*8);
                deep(wasm.glsl_specialize, state, id, at, n, entry.length);
            },
            /** @param {any} type @param {any} sources */
            glCreateShaderProgramv(type, sources){
                const bytes = sourceBytes(sources);
                return deep(wasm.glsl_create_shader_program, state, type, at,
                    sources?.length ?? 0, bytes);
            },
            /** @param {any} id @param {any} sources */
            glShaderSource(id, sources){
                const bytes = sourceBytes(sources);
                wasm.glsl_source(state, id, at, sources?.length ?? 0, bytes);
            },
            glCompileShader(/** @type {number} */ id){
                deep(wasm.glsl_compile, state, id);
                noteLog(id, 1, 0x8b81);
            },
            glLinkProgram(/** @type {number} */ id){
                deep(wasm.glsl_link, state, id);
                noteLog(id, 2, 0x8b82);
            },
            glValidateProgram: (/** @type {any} */ id)=>wasm.glsl_validate(state, id),
            glDeleteShader: (/** @type {any} */ id)=>wasm.glsl_delete(state, id, 1),
            glDeleteProgram: (/** @type {any} */ id)=>wasm.glsl_delete(state, id, 2),
            deleteObjectARB: (/** @type {any} */ id)=>wasm.glsl_delete(state, id, 0),
            glIsShader: (/** @type {any} */ id)=>wasm.glsl_is(state, id, false),
            glIsProgram: (/** @type {any} */ id)=>wasm.glsl_is(state, id, true),
            glGetShaderiv: objectQuery(1), glGetProgramiv: objectQuery(2),
            getObjectParameterARB: objectQuery(0),
            getHandleARB: (/** @type {any} */ key)=>wasm.glsl_handle(state, key),
            glGetShaderSource: (/** @type {any} */ id)=>shaderText(id, 1, true),
            glGetShaderInfoLog: objectLog(1), glGetProgramInfoLog: objectLog(2),
            getInfoLogARB: objectLog(0),
            glAttachShader: (/** @type {any} */ id, /** @type {any} */ shader)=>
                wasm.glsl_attach(state, id, shader, false),
            glDetachShader: (/** @type {any} */ id, /** @type {any} */ shader)=>
                wasm.glsl_attach(state, id, shader, true),
            glGetAttachedShaders: (/** @type {any} */ id)=>
                wordsLeft(wasm.glsl_attached(state, id, at)),
            /** @param {any} id @param {any} index @param {any} name */
            glBindAttribLocation(id, index, name){
                const n = textBytes(name);
                wasm.glsl_bind(state, id, index, at, n);
            },
            /** @param {any} id @param {any} location @param {any} index @param {any} name */
            bindFragData(id, location, index, name){
                const n = textBytes(name);
                wasm.glsl_bind_frag(state, id, location, index, at, n);
            },
            fragData: lookupName(2),
            /** @param {any} type @param {any} indices */
            glUniformSubroutinesuiv(type, indices){
                grow(indices.length * 4);
                view.set(indices);
                wasm.glsl_choose_subroutines(state, type, at, indices.length);
            },
            glGetUniformSubroutineuiv: (/** @type {any} */ type, /** @type {any} */ location)=>
                scalar(wasm.glsl_chosen_subroutine(state, type, location)),
            glGetSubroutineIndex: subroutineSlot(false),
            glGetSubroutineUniformLocation: subroutineSlot(true),
            glGetActiveSubroutineName: subroutineName(false),
            glGetActiveSubroutineUniformName: subroutineName(true),
            /** @param {any} id @param {any} type @param {any} index @param {any} key */
            glGetActiveSubroutineUniformiv: (id, type, index, key)=>
                wordsLeft(wasm.glsl_subroutine_uniform(state, id, type, index, key, at)),
            glGetProgramStageiv: (/** @type {any} */ id, /** @type {any} */ type,
                /** @type {any} */ key)=>scalar(wasm.glsl_stage_info(state, id, type, key)),
            /** @param {any} id @param {any} iface @param {any} key */
            glGetProgramInterfaceiv: (id, iface, key)=>
                scalar(wasm.glsl_interface(state, id, iface, key)),
            /** @param {any} id @param {any} iface @param {any} name */
            glGetProgramResourceIndex(id, iface, name){
                const n = textBytes(name);
                return wasm.glsl_resource_index(state, id, iface, at, n) >>> 0;
            },
            /** @param {any} id @param {any} iface @param {any} index @param {any} extent */
            glGetProgramResourceName(id, iface, index, extent){
                return textResult(wasm.glsl_resource_name(state, id, iface, index, extent, at));
            },
            /**
             * @param {any} id @param {number} iface @param {any} index @param {any} props
             * @param {number} extent
             */
            glGetProgramResourceiv(id, iface, index, props, extent){
                const extra = iface === 0x8c8e || iface === 0x92c0 || iface === 0x92e6
                    ? Math.max(0, Math.min(extent, props.length*64)) : 0;
                grow((props.length + extra) * 4);
                view.set(props);
                const n =
                    wasm.glsl_resource_properties(state, id, iface, index, at, props.length,
                        extent);
                return n < 0 ? null : Array.from(new Int32Array(input.buffer, at, n));
            },
            glGetProgramResourceLocation: resourceLocation(false),
            glGetProgramResourceLocationIndex: resourceLocation(true),
            /** @param {any} id @param {any} strings @param {any} mode */
            glTransformFeedbackVaryings(id, strings, mode){
                const n = textBytes(strings.map((/** @type {string} */ one)=>one + '\0').join(''));
                wasm.glsl_feedback(state, id, mode, strings.length, at, n);
            },
            glGetTransformFeedbackVarying: activeName(2),
            glGetActiveAttrib: activeName(1), glGetActiveUniform: activeName(0),
            /** @param {any} id @param {any} index */
            glGetActiveUniformName(id, index){
                const n = wasm.glsl_entry(state, id, 0, index, at);
                return n ? textResult(n, 8) : null;
            },
            /** @param {any} id @param {any} name */
            glGetUniformBlockIndex(id, name){
                const n = textBytes(name);
                return wasm.glsl_block_index(state, id, at, n) >>> 0;
            },
            /** @param {any} id @param {any} index */
            glGetActiveUniformBlockName(id, index){
                const n = wasm.glsl_block_name(state, id, index, at);
                return n ? textResult(n) : null;
            },
            /** @param {any} id @param {any} index @param {any} key */
            glGetActiveAtomicCounterBufferiv: (id, index, key)=>
                wordsLeft(wasm.glsl_counter_query(state, id, index, key, at) || -1),
            /** @param {any} id @param {any} index @param {any} key */
            glGetActiveUniformBlockiv: (id, index, key)=>
                wordsLeft(wasm.glsl_block_query(state, id, index, key, at) || -1),
            glShaderStorageBlockBinding: (/** @type {any} */ id, /** @type {any} */ index,
                /** @type {any} */ binding)=>
                wasm.glsl_storage_binding(state, id, index, binding),
            /** @param {any} id @param {any} index @param {any} binding */
            glUniformBlockBinding(id, index, binding){
                wasm.glsl_block_binding(state, id, index, binding);
            },
            /** @param {any} id @param {any} strings */
            glGetUniformIndices(id, strings){
                const indices = [];
                // Even an empty list must validate the program.
                for (const name of strings.length ? strings : [''])
                {
                    const n = textBytes(name);
                    const index = wasm.glsl_uniform_index(state, id, at, n);
                    if (index === -2)
                    {
                        return null;
                    }
                    if (strings.length)
                    {
                        indices.push(index >>> 0);
                    }
                }
                return indices;
            },
            /** @param {any} id @param {any} indices @param {any} key */
            glGetActiveUniformsiv(id, indices, key){
                grow(indices.length * 4);
                view.set(indices);
                return wasm.glsl_uniform_properties(state, id, key, at, indices.length)
                    ? Array.from(new Int32Array(input.buffer, at, indices.length)) : null;
            },
            glGetAttribLocation: lookupName(1), glGetUniformLocation: lookupName(0),
            getUniform, getnUniform: getUniform,
            /**
             * @param {any} loc @param {any} count @param {any} values @param {any} kind
             * @param {any} n
             */
            uniform(loc, count, values, kind, n){
                setUniform(undefined, loc, count, values, kind, 1, n, false);
            },
            /**
             * @param {any} loc @param {any} count @param {any} transpose @param {any} values
             * @param {any} cols @param {any} rows
             */
            uniformMatrix(loc, count, transpose, values, cols, rows, kind = 'f'){
                setUniform(undefined, loc, count, values, kind, cols, rows, transpose);
            },
            /**
             * @param {any} id @param {any} loc @param {any} count @param {any} values
             * @param {any} kind @param {any} n @param {any} matrix
             */
            programUniform(id, loc, count, values, kind, n, matrix){
                setUniform(id, loc, count, values, kind, matrix?.cols ?? 1, matrix?.rows ?? n,
                    matrix?.transpose);
            },
        });
        /**
         * The GL arguments are scalar guest values. All stream preparation,
         * command reads and validation stay with the draw in WASM.
         *
         * @param {any} ok
         */
        function checkedDraw(ok){
            if (!ok)
            {
                abort(new Error('Rust GL rejected extended draw'));
            }
        }
        /**
         * @param {boolean} indexed @param {any} mode @param {any} count @param {number} type
         * @param {number} first @param {number} n @param {number} origin @param {number} start
         */
        function instances(indexed, mode, count, type, first, n, origin, start, lo=0, hi=0){
            checkedDraw(wasm.instance_draw(state, indexed, mode, count, type, reach(words, first),
                n, origin, start, lo, hi));
        }
        /**
         * @param {boolean} indexed @param {any} mode @param {number} type @param {any} from
         * @param {number} n @param {number} stride @param {any} [count]
         */
        function indirect(indexed, mode, type, from, n, stride, count){
            checkedDraw(wasm.indirect_draw(state, indexed, mode, type, reach(words, from), n,
                stride, count !== undefined, count));
        }
        Object.assign(context, {
            glRenderMode: (/** @type {any} */ mode)=>wasm.render_mode(state, mode),
            glPrimitiveRestartIndex: (/** @type {any} */ index)=>wasm.restart_index(state, index),
            /** @param {any} index @param {any} draw */
            numberedDraw(index, draw){
                wasm.draw_number(state, index);
                try
                {
                    draw();
                }
                finally { wasm.draw_number(state, 0); }
            },
            drawTransformFeedback: (/** @type {any} */ mode, /** @type {any} */ id,
                /** @type {any} */ stream, /** @type {any} */ n)=>
                checkedDraw(wasm.draw_feedback(state, mode, id, stream, n)),
            glDrawArraysInstanced: (/** @type {any} */ m, /** @type {any} */ f,
                /** @type {any} */ c, /** @type {any} */ n)=>instances(false, m, c, 0, f, n, 0, 0),
            glDrawArraysInstancedBaseInstance: (/** @type {any} */ m, /** @type {any} */ f,
                /** @type {any} */ c, /** @type {any} */ n, /** @type {any} */ i)=>
                instances(false, m, c, 0, f, n, 0, i),
            glDrawElementsInstanced: (/** @type {any} */ m, /** @type {any} */ c,
                /** @type {any} */ t, /** @type {any} */ p, /** @type {any} */ n)=>
                instances(true, m, c, t, p, n, 0, 0),
            glDrawElementsBaseVertex: (/** @type {any} */ m, /** @type {any} */ c,
                /** @type {any} */ t, /** @type {any} */ p, /** @type {any} */ b)=>
                instances(true, m, c, t, p, 1, b, 0),
            glDrawRangeElementsBaseVertex: (/** @type {any} */ m, /** @type {number} */ lo,
                /** @type {number} */ hi, /** @type {any} */ c, /** @type {any} */ t,
                /** @type {any} */ p, /** @type {any} */ b)=>
                instances(true, m, c, t, p, 1, b, 0, lo, hi),
            glDrawElementsInstancedBaseVertex: (/** @type {any} */ m, /** @type {any} */ c,
                /** @type {any} */ t, /** @type {any} */ p, /** @type {any} */ n,
                /** @type {any} */ b)=>
                instances(true, m, c, t, p, n, b, 0),
            glDrawElementsInstancedBaseInstance: (/** @type {any} */ m, /** @type {any} */ c,
                /** @type {any} */ t, /** @type {any} */ p, /** @type {any} */ n,
                /** @type {any} */ i)=>
                instances(true, m, c, t, p, n, 0, i),
            glDrawElementsInstancedBaseVertexBaseInstance: (/** @type {any} */ m,
                /** @type {any} */ c, /** @type {any} */ t, /** @type {any} */ p,
                /** @type {any} */ n, /** @type {any} */ b, /** @type {any} */ i)=>
                instances(true, m, c, t, p, n, b, i),
            /**
             * @param {any} mode @param {any} tally @param {any} type @param {any} pointers
             * @param {number} n @param {any} bases
             */
            glMultiDrawElementsBaseVertex(mode, tally, type, pointers, n, bases){
                if (n < 0)
                {
                    return instances(true, mode, n, type, 0, 0, 0, 0);
                }
                try
                {
                    for (let k=0; k<n; k++)
                    {
                        wasm.draw_number(state, k);
                        instances(true, mode, tally[k], type, pointers[k], 1, bases[k], 0);
                    }
                }
                finally { wasm.draw_number(state, 0); }
            },
            glDrawArraysIndirect: (/** @type {any} */ m, /** @type {any} */ p)=>
                indirect(false, m, 0, p, 1, 0),
            glDrawElementsIndirect: (/** @type {any} */ m, /** @type {any} */ t,
                /** @type {any} */ p)=>indirect(true, m, t, p, 1, 0),
            glMultiDrawArraysIndirect: (/** @type {any} */ m, /** @type {any} */ p,
                /** @type {any} */ n, /** @type {any} */ s)=>indirect(false, m, 0, p, n, s),
            glMultiDrawElementsIndirect: (/** @type {any} */ m, /** @type {any} */ t,
                /** @type {any} */ p, /** @type {any} */ n, /** @type {any} */ s)=>
                indirect(true, m, t, p, n, s),
            glMultiDrawArraysIndirectCount: (/** @type {any} */ m, /** @type {any} */ p,
                /** @type {any} */ off, /** @type {any} */ n, /** @type {any} */ s)=>
                indirect(false, m, 0, p, n, s, off),
            glMultiDrawElementsIndirectCount: (/** @type {any} */ m, /** @type {any} */ t,
                /** @type {any} */ p, /** @type {any} */ off, /** @type {any} */ n,
                /** @type {any} */ s)=>
                indirect(true, m, t, p, n, s, off),
        });
        /** @param {any} generate @param {boolean} [make] */
        const objectNames =
            (generate, make)=>(/** @type {number} */ count, /** @type {any} */ made)=>{
                const address = input.byteOffset;
                return generate(state, count, address, make ?? made)
                    ? new Uint32Array(run.memory.buffer, address, count).slice() : [];
            };
        /** @param {any} key @param {any} i */
        const indexed = (key, i)=>replies[wasm.read_attrib(state, i, key, 4)];
        Object.assign(context, {
            packedAttribute: (/** @type {any} */ kind, /** @type {any} */ i,
                /** @type {any} */ type, /** @type {any} */ norm, /** @type {any} */ count,
                /** @type {any} */ word)=>
                wasm.packed_attribute(state, packedKinds[kind], i, type, norm, count, word),
            genProgramPipelines: objectNames(wasm.gen_program_pipelines),
            glDeleteProgramPipelines: (/** @type {any} */ ids)=>
                objectList(wasm.delete_program_pipelines, ids),
            glIsProgramPipeline: (/** @type {any} */ id)=>wasm.is_program_pipeline(state, id),
            glBindProgramPipeline: (/** @type {any} */ id)=>wasm.bind_program_pipeline(state, id),
            glUseProgramStages: (/** @type {any} */ id, /** @type {any} */ mask,
                /** @type {any} */ program)=>wasm.use_program_stages(state, id, mask, program),
            glActiveShaderProgram: (/** @type {any} */ id, /** @type {any} */ program)=>
                wasm.active_shader_program(state, id, program),
            glValidateProgramPipeline: (/** @type {any} */ id)=>wasm.validate_pipeline(state, id),
            glGetProgramPipelineInfoLog: (/** @type {any} */ id)=>
                textResult(wasm.pipeline_log(state, id, at)),
            glGetProgramPipelineiv: (/** @type {any} */ id, /** @type {any} */ key)=>
                scalar(wasm.pipeline_info(state, id, key)),
            /** @param {any} primitive */
            glBeginTransformFeedback(primitive){
                if (wasm.begin_feedback(state, primitive))

                {
                    given.divergence?.(
                        'Transform feedback began without device capture. Output buffers are'
                            + ' unchanged.');
                }
            },
            glPauseTransformFeedback: ()=>wasm.pause_feedback(state, true),
            glResumeTransformFeedback: ()=>wasm.pause_feedback(state, false),
            glEndTransformFeedback: ()=>wasm.end_feedback(state),
            glGenTransformFeedbacks: objectNames(wasm.gen_feedback, false),
            glCreateTransformFeedbacks: objectNames(wasm.gen_feedback, true),
            glDeleteTransformFeedbacks: (/** @type {any} */ ids)=>
                objectList(wasm.delete_feedback, ids),
            glIsTransformFeedback: (/** @type {any} */ id)=>wasm.is_feedback(state, id),
            glBindTransformFeedback: (/** @type {any} */ target, /** @type {any} */ id)=>
                wasm.bind_feedback(state, target, id),
            transformFeedbackBuffer: (/** @type {any} */ id, /** @type {any} */ index,
                /** @type {any} */ name, /** @type {any} */ offset, /** @type {any} */ extent)=>
                wasm.feedback_buffer(state, id, index, name, offset, extent, extent !== null),
            glGetTransformFeedbackiv: (/** @type {any} */ id, /** @type {any} */ key)=>
                scalar(wasm.read_feedback(state, id, key, 0, 0)),
            transformFeedbackIndexed: (/** @type {any} */ id, /** @type {any} */ key,
                /** @type {any} */ index, /** @type {any} */ wide)=>
                scalar(wasm.read_feedback(state, id, key, index, wide ? 2 : 1)),
            glGenVertexArrays: objectNames(wasm.gen_vaos, false),
            glCreateVertexArrays: objectNames(wasm.gen_vaos, true),
            /** @param {any} id */
            glBindVertexArray(id){ wasm.bind_vao(state, id, false); },
            glDeleteVertexArrays: (/** @type {any} */ ids)=>objectList(wasm.delete_vaos, ids),
            glIsVertexArray: (/** @type {any} */ id)=>wasm.is_vao(state, id),
            glVertexArrayElementBuffer: (/** @type {any} */ id, /** @type {any} */ buffer)=>
                wasm.vao_element(state, id, buffer),
            /** @param {any} call @param {any} id @param {any} args */
            namedVertexArray(call, id, args){
                const old = wasm.bind_vao(state, id, true);
                if (old < 0)
                {
                    return null;
                }
                try
                {
                    return context[call](...args);
                }
                finally { wasm.bind_vao(state, old, false); }
            },
            getVertexArray: (/** @type {any} */ id, /** @type {any} */ key)=>
                replies[wasm.read_vao(state, id, 0, key, 0)],
            getVertexArrayIndexed: (/** @type {any} */ id, /** @type {any} */ i,
                /** @type {any} */ key, /** @type {any} */ wide)=>
                replies[wasm.read_vao(state, id, i, key, wide ? 2 : 1)],
            glVertexAttrib4fARB: (/** @type {any} */ i, /** @type {any} */ x, /** @type {any} */ y,
                /** @type {any} */ z, /** @type {any} */ w)=>wasm.set_attrib(state, i, x, y, z, w),
            /**
             * @param {any} i @param {string} kind @param {number} x @param {number} y
             * @param {number} z @param {any} w
             */
            vertexAttribI(i, kind, x, y, z, w){
                if (kind === 'uint')
                {
                    wasm.set_attrib(state, i, x>>>0, y>>>0, z>>>0, w>>>0);
                }
                else
                {
                    wasm.set_attrib(state, i, x|0, y|0, z|0, w|0);
                }
            },
            /**
             * @param {any} i @param {any} extent @param {any} ty @param {any} stride
             * @param {any} ptr
             */
            glVertexAttribIPointer(i, extent, ty, stride, ptr){
                wasm.attrib_pointer(state, i, extent, ty, 0, stride, reach(words, ptr), 2);
            },
            /**
             * @param {any} i @param {any} extent @param {any} ty @param {any} stride
             * @param {any} ptr
             */
            glVertexAttribLPointer(i, extent, ty, stride, ptr){
                wasm.attrib_pointer(state, i, extent, ty, 0, stride, reach(words, ptr), 1);
            },
            /**
             * @param {any} i @param {any} extent @param {any} ty @param {any} norm
             * @param {any} relative @param {string} kind
             */
            vertexAttribFormat(i, extent, ty, norm, relative, kind){
                wasm.attrib_format(state, i, extent, ty, norm, relative,
                    kind === 'long' ? 1 : kind === 'int' ? 2 : 0);
            },
            glVertexAttribBinding: (/** @type {any} */ i, /** @type {any} */ point)=>
                wasm.attrib_binding(state, i, point),
            glVertexAttribDivisor: (/** @type {any} */ i, /** @type {any} */ d)=>
                wasm.attrib_divisor(state, i, d, false),
            glVertexBindingDivisor: (/** @type {any} */ i, /** @type {any} */ d)=>
                wasm.attrib_divisor(state, i, d, true),
            glBindVertexBuffer: (/** @type {any} */ i, /** @type {any} */ id,
                /** @type {any} */ off, /** @type {any} */ stride)=>
                wasm.bind_vertex(state, i, id, off, stride),
            /**
             * @param {any} first @param {number} count @param {any} ids @param {any} offsets
             * @param {any} strides
             */
            glBindVertexBuffers(first, count, ids, offsets, strides){
                if (ids && count > 0 && count <= 16)
                {
                    for (let k = 0; k < count; k++)
                    {
                        view[k] = ids[k];
                        view[count+k] = offsets[k];
                        view[2*count+k] = strides[k];
                    }
                }
                wasm.bind_vertices(state, first, count, ids ? input.byteOffset : 0);
            },
            glGetVertexAttribfvARB: (/** @type {any} */ i, /** @type {any} */ key)=>
                replies[wasm.read_attrib(state, i, key, 0)],
            getVertexAttribI: (/** @type {any} */ i, /** @type {any} */ key,
                /** @type {string} */ kind)=>
                replies[wasm.read_attrib(state, i, key, kind === 'uint' ? 2 : 1)],
            glGetVertexAttribPointervARB: (/** @type {any} */ i, /** @type {any} */ key)=>
                replies[wasm.read_attrib(state, i, key, 3)],
            glGetIntegeri_v: (/** @type {any} */ key, /** @type {any} */ i)=>
                replies[wasm.read_attrib(state, i, key, 6)],
            glGetInteger64i_v: indexed, glGetFloati_v: indexed,
            glGetBooleani_v: (/** @type {any} */ key, /** @type {any} */ i)=>
                replies[wasm.read_attrib(state, i, key, 5)],
            glEdgeFlagPointer: (/** @type {any} */ stride, /** @type {any} */ ptr)=>
                wasm.extra_pointer(state, false, 0, stride, reach(words, ptr)),
            glIndexPointer: (/** @type {any} */ ty, /** @type {any} */ stride,
                /** @type {any} */ ptr)=>wasm.extra_pointer(state, true, ty, stride,
                reach(words, ptr)),
            glLockArraysEXT: (/** @type {any} */ first, /** @type {any} */ count)=>
                wasm.lock_arrays(state, first, count, false),
            glUnlockArraysEXT: ()=>wasm.lock_arrays(state, 0, 0, true),
            glPushAttrib: (/** @type {any} */ mask)=>direct(1065, [mask]),
            glPopAttrib: ()=>direct(1066, noArgs),
            glPushClientAttrib: (/** @type {any} */ mask)=>wasm.client_stack(state, mask, false),
            glPopClientAttrib: ()=>wasm.client_stack(state, 0, true),
        });
        // Each frame's: a list of its arguments apiece was made for it.
        const sides = [0, 0];
        context.resize = (/** @type {number} */ width, /** @type {number} */ height)=>{
            sides[0] = width;
            sides[1] = height;
            return direct(extras.resize, sides);
        };
        for (const [name, op] of Object.entries(extras))
        {
            if (!(name in context))
            {
                context[name] = (/** @type {any[]} */ ...args)=>direct(op, args);
            }
        }
        for (const name of known.values())
        {
            if (!(name in context))
            {
                context[name] = (/** @type {any[]} */ ...args)=>direct(slot(name), args);
            }
        }
        if (local)
        {
            local(context, options, { words, wasm, state, execute, grow, abort,
                input: ()=>input, direct, replies });
        }
        resources.set(context, holder);
        contexts.add(context);
        holders.push(holder);
        return context;
    }
    return {
        CreateContext: create,
        /**
         * After each call played: an error that the next one does not say is the program's own
         * (`raised`) is of a call that is right and cannot be done here, a loss.
         *
         * @param {{ m?: string, a?: any[] }} call
         */
        settle(call){
            for (let k = 0; k < holders.length; k++)
            {
                const holder = holders[k];
                if (holder.alone !== 0)
                {
                    lose(holder);
                }
                const error = holder.words[GL_ERROR];
                if (error !== 0)
                {
                    holder.words[GL_ERROR] = 0;
                    holder.alone = error;
                    // cold: a refused call
                    holder.by = call.m === 'commands' ? 'a call of the command ring' : call.m;
                    holder.given = call.m === 'commands' ? ''
                        : `(${(call.a ?? []).filter(isNumber).map(hex).join(', ')})`;
                }
            }
        },
        filled(){ return null; },
        /** @param {any} context */
        Swap(context){
            context.swap();
            leaveStack();
            given.keep?.frame();
            return true;
        },
        Present(){
            // Swap has already submitted the commands. Only wait if the
            // frame limiter actually holds this ticket.
            const held = given.frameQueued?.();
            return held ? held.then(swapped) : 1;
        },
        ForgetDrawable: forget,
        diagnostics: report,
        close(){
            given.liveDump?.devices.delete(report);
            for (const context of contexts)
            {
                context.destroy();
            }
            while (spans.length > 0) release(spans[spans.length - 1]);
            copies.close();
            for (const key of drawables.keys()) forget(key);
            leaveStack();
            heapState && run.give(heapState);
            heapState = 0;
        },
    };
}
