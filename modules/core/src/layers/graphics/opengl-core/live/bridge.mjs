/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** GL wire adapter. The remote worker consumes a transport stream. The direct
 * worker installs local query and memory hooks on the same Rust context. */
import { partOf } from '../../../../system/buffer-now.js';
import { utf8 } from '../../../../system/text.js';
import { putBytes } from '../../../../system/byte-source.js';
import { storeReads } from '../../opengl/context-arrays.js';
import { DEFAULT_VERSION, shadingLanguageVersion, versionString } from '../../opengl/version.js';
import { VIDEO_ADAPTER_NAME } from '../../../win32/devices.js';
import { GL_COMMANDS, KEPT_RECORD_WORDS, RING_WALK, ringTable } from '../../opengl/commands.js';
import { GL_BLOCK, GL_BOUND, GL_POINTERS } from '../../seam/block.js';
import { playedOpengl } from '../../remote/opengl.js';
import { refusedInRust } from '../../webgpu/internal/gpu-work.js';
import { FAR, farther, reach } from './far.mjs';
import { createMemory, ofMemory } from './memory.mjs';
import { createModel } from './model.mjs';

/** What each call reads stores for. @type {Map<string, number>} */
const reads = new Map();
/** The most names made at once (`gen_*` and `reserve_*`). */
const MOST_NAMES = 1 << 20;
/** The buffers it asks for, filled again by the next. @type {number[]} */
const wanted = [];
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
/** GL_PROGRAM_ERROR_STRING_ARB. @param {number} byte */
const wrongAt = byte=>(byte < 0 ? '' : `wrong at byte ${byte}`);
const NO_NAMES = Object.freeze([0]);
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
const same = (/** @type {any} */ value)=>value;
/** The error's word in a context (`renderer.rs`). */
const GL_ERROR = 5800;
/** In a block from `GL_BLOCK.ARRAY_BUFFER`: what is bound, the pointers, and the end of them. */
const BOUND_AT = (GL_BOUND.ACTIVE_UNIT - GL_BLOCK.ARRAY_BUFFER) / 4;
const POINTERS_AT = (GL_POINTERS.AT - GL_BLOCK.ARRAY_BUFFER) / 4;
const TAKEN_WORDS = POINTERS_AT + GL_POINTERS.COUNT * GL_POINTERS.WORDS;
const isNumber = (/** @type {any} */ value)=>typeof value === 'number';
/** @param {number} value */
const hex = value=>(value > 255 ? `0x${value.toString(16)}` : `${value}`);
// Attribute frames are private Rust state. Only hand out opaque snapshots.
const snapshots = new WeakMap();

/** A context's calls, which the program's arguments come to unlooked at.
 * @typedef {Record<string, (...args: any[]) => any>} Calls */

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
/** A run's marks: how many, and the most pairs there can be (`MARKS`, ring_words.rs). */
const MARKS_BYTES = 4 * (1 + 2 * 1024) + 4;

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
    /** Where the tables of what runs leave lie in the run. @type {Map<any, number>} */
    const tables = new Map();
    /** @param {any} passed  one of `PASSED`, or none left */
    const keepTable = passed=>{
        const table = ringTable(passed), at = run.place(table.length, ROOM);
        new Uint8Array(run.memory.buffer, at, table.length).set(table);
        tables.set(passed, at);
        return at;
    };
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
    // The lists of indices kept (kept_ranges.rs) are this root's, not a context's: whichever drew
    // them last, until the last context goes.
    let lists = 0;
    const namedLists = { kept: 0, handed: 0, written: 0 };
    /** What an instance says of them: how many there are, their bytes, and those gone by their age.
     * @param {any} wasm */
    const figures = wasm=>{
        const at = lists ? run.place(44, ROOM) : 0;
        if (!at)
        {
            return null;
        }
        wasm.kept_figures(lists, at);
        const [ranges, bytes, aged, agedBytes, , , , , ...how]
            = new Uint32Array(run.memory.buffer, at, 11).slice();
        run.give(at);
        [namedLists.kept, namedLists.handed, namedLists.written] = how;
        return { ranges, bytes, aged, agedBytes };
    };
    /** @type {any} */
    let failure = null;
    /** The newest context's figures, of those there are: one gone has given its memory back. */
    const report = ()=>({ rust: [...contexts].at(-1)?.stats(), failure, // cold: a report
        keptRanges: [...contexts].at(-1)?.listed() });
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
        const stateBytes = 1041 * KB + 240;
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
        const holds = createMemory(given, words, ROOM);
        /** @type {any} */
        const waits = twin ? new Map() : null;
        const relay = {
            /**
             * @param {number} op @param {number} address @param {number} length
             * @param {number} mode
             */
            emit(op, address, length, mode){
                // What is told may lie where the memory grew in this very call.
                (address >>> 0) < packets.byteLength
                    || (packets = new Uint32Array(memory.buffer));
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
                        counts.push([packets[address >>> 2], (length >>> 0) + (mode >>> 0)*2**32]);
                        given.occlusionCounted?.();
                    }
                    return 0;
                }
                // Asked before a drawable too: a context copied to, or the last of a group.
                if (ofMemory(op))
                {
                    return holds.issue(op, packets, address >>> 2, length, mode);
                }
                // Of a program that is not drawn, and why.
                if (op === 96)
                {
                    (mode ? given.refused ?? given.divergence : given.divergence)?.(utf8.decode(
                        new Uint8Array(memory.buffer, address, length).slice()), 'loss');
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
                return op === 13 || op === 35 || op === 99 ? answer : 0;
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
        if (!lists && given.lists)
        {
            lists = wasm.kept_open(given.lists.side);
            wasm.kept_share(lists);
        }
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
            alone: 0, on: 0, by: '', given: '', words,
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
        const ours = partOf(memory);
        /** The marks of a run, as `play_ring` has them. */
        const marked = new Uint32Array(memory.buffer, run.place(MARKS_BYTES, ROOM),
            MARKS_BYTES / 4);
        /**
         * Where the core reads a run: where it lies, which its reader holds until play returns, or
         * copied out where that is not our memory.
         *
         * @param {any} records  on the engine's thread a span of the program's memory
         * @param {number} start @param {number} bytes
         */
        const placeOf = (records, start, bytes)=>{
            const lies = records.within ?? records;
            const address = lies.byteOffset + (records.within ? records.place : 0) + start;
            const inPlace = (address & 3) === 0 && ours(lies);
            inPlace || grow(bytes);
            inPlace || putBytes(input, 0, records, start, bytes);
            return inPlace ? address : at;
        };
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
            const calls = mode < 0 ? wasm.play_ring(state, address, length, marked.byteOffset)
                : pagedAt < 0 ? wasm.play(state, address, length, mode)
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
                    grow(64 + (args[count - 1]?.length ?? 0) * 8);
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
        /** The arguments of a call, for `direct`, which has read them before another is made. */
        const taken = new Array(10);
        /** A command as a method, which makes no list of its arguments. @param {number} op */
        const handed = op=>/** @type {(...args: any[]) => any} */ (
            function(a, b, c, d, e, f, g, h, i, j){
                if (arguments.length > taken.length)
                {
                    throw new RangeError(`${arguments.length} arguments of a GL command`);
                }
                taken[0] = a; taken[1] = b; taken[2] = c; taken[3] = d; taken[4] = e;
                taken[5] = f; taken[6] = g; taken[7] = h; taken[8] = i; taken[9] = j;
                return direct(op, taken, arguments.length);
            });
        const drawn = words.subarray(5504, 5513);
        const bound = words.subarray(5513, 5513 + (GL_BOUND.END - GL_BOUND.ACTIVE_UNIT) / 4);
        const pointed = new Int32Array(memory.buffer, wasm.pointed_at(state),
            GL_POINTERS.COUNT * GL_POINTERS.WORDS);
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
            // Only the recorded caller needs a status reply. Its model cannot know whether the
            // device retained native storage, and leaves its error where that looks for it.
            const recorded = typeof destination === 'object' && !twin;
            const offset = destination?.offset ?? destination;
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
         * @param {any} type @param {number} limit @param {number} [to]  where in the program's
         * pixel buffer, if it has one bound @param {any} [box]
         */
        function readTexture(kind, object, level, format, type, limit, to = 0, box){
            returned = null;
            wasm.read_texture(state, kind, object, level, format, type, limit,
                box?.x ?? 0, box?.y ?? 0, box?.z ?? 0, box?.width ?? 0, box?.height ?? 0,
                box?.depth ?? 0, to);
            return returned;
        }
        /**
         * A call handed on as it came, its answer through `of`; what is not given is nought.
         * @param {any} call @param {any} [of] @returns {(...args: any[]) => any}
         */
        const plain = (call, of = same)=>(a, b, c, d, e, f, g, h, i, j, k, l, m, n, o)=>
            of(call(state, a, b, c, d, e, f, g, h, i, j, k, l, m, n, o));
        /** @param {number} n */
        const reply = n=>replies[n];
        /**
         * One of ours that is told first which it is.
         * @param {any} call @param {any} kind @returns {(...args: any[]) => any}
         */
        const led = (call, kind)=>(a, b, c, d, e, f, g)=>call(kind, a, b, c, d, e, f, g);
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
        /** Where the names are put, as many as are made at once. @param {number} n */
        const wordsFor = n=>(grow(n > MOST_NAMES ? 0 : n * 4), input.byteOffset);
        /** @param {number} count */
        function samplerNames(count){
            const address = wordsFor(count);
            return wasm.gen_samplers(state, count, address)
                ? new Uint32Array(run.memory.buffer, address, count).slice() : [];
        }
        /** @param {number} count @param {any} [target] */
        function textureNames(count, target){
            const address = wordsFor(count);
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
                const address = wordsFor(count);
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
            const address = wordsFor(count);
            if (!wasm.reserve_buffers(state, count, address, instantiate))
            {
                return [];
            }
            local || (buffers += count);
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
            const answer = value=>buffered ? undefined : scalar(value);
            const value = read();
            if (value >= -1)
            {
                return answer(value);
            }
            const done = twin ? countWaited(id).done : device.waitQueries();
            return done.then(()=>context.destroyed ? null : answer(read(-1-value)));
        }
        /** @param {any} type */
        const pixelMapType = type=>type === 'us' ? 0x1403 : type === 'ui' ? 0x1405 : 0x1406;
        const takeError = ()=>wasm.error(state, 0, 1);
        /** @param {boolean} named */
        const textureParameter =
            (named, integer = false)=>
                (/** @type {any} */ target, /** @type {string} */ key, /** @type {any} */ values)=>{
                    wasm.set_texture_parameter(state, target, key, named, integer, values.length,
                        values[0], values[1], values[2], values[3])
                        || leftOut(`the texture parameter 0x${Number(key).toString(16)}`);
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
                answer || leftOut('glCopyPixels');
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
                answer || leftOut('glDrawPixels');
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
            glNewList: plain(wasm.new_list),
            glEndList: ()=>wasm.end_list(state),
            glDeleteLists: plain(wasm.delete_lists),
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
            swap(){
                const made = direct(1005, noArgs);
                lists && wasm.kept_frame(lists);
                return made;
            },
            looks: ()=>(lists ? wasm.kept_looks(lists) : 0),
            doubt(){ lists && wasm.kept_doubt(lists); },
            listed: ()=>figures(wasm),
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
                    device = twin ? createModel(given, words, wasm)
                        : createDevice(given, words, floats, wasm, holder);
                }
                wasm.read_drawable_size(state, holder.read?.width ?? 0, holder.read?.height ?? 0);
            },
            /** @param {any} records @param {any} marks  of its lists, to be filled by the model
             * @param {number} [from] @param {number} [to] */
            commands(records, marks, from = 0, to = records.byteLength){
                try
                {
                    // A routine writes no pointer past 4 GiB into the ring.
                    words[FAR] = 0;
                    marked[0] = 0;
                    twin || marks?.putInto(marked);
                    // Rounded up, a run that ends within a word is not whole.
                    const made = execute(Math.ceil((to - from) / 4), -1,
                        placeOf(records, from, to - from));
                    twin && marks?.take(marked);
                    return made;
                }
                catch (e){
                    return abort(e);
                }
            },
            countsKnown: ()=>counts.splice(0),
            countWaited, countTold,
            glGenQueries: (/** @type {any} */ count)=>queryNames(0, count, false),
            /** @param {any} ids */
            glDeleteQueries(ids){
                objectList(
                    (/** @type {any} */ ctx, /** @type {any} */ ptr, /** @type {any} */ n)=>
                        wasm.delete_queries(ctx, ptr, n, nanos()), ids);
                device.submitQueries();
            },
            glIsQuery: (/** @type {any} */ id)=>wasm.is_query(state, id),
            glBeginQueryIndexed: (/** @type {any} */ target, /** @type {any} */ i,
                /** @type {any} */ id)=>wasm.begin_query(state, target, i, id, nanos(), twin),
            glEndQuery: endQuery,
            glEndQueryIndexed: endQuery,
            glGetQueryIndexediv: (/** @type {any} */ target, /** @type {any} */ i,
                /** @type {any} */ key)=>scalar(wasm.query_info(state, target, i, key, true)),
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
            glPopDebugGroup(){ return wasm.pop_debug_group(state, at) ? delivery() : null; },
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
            /** @param {any} id @param {any} flags @param {number} timeout */
            glClientWaitSync(id, flags, timeout){
                const value = wasm.client_wait_sync(state, id, flags, timeout > 0,
                    device.replayed());
                return value === 0x911c ? replaySatisfied : value;
            },
            glFlush(){ direct(1043, noArgs); },
            glFinish(){ direct(1043, noArgs); },
            glRectf: handed(1044),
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
            glLoadTransposeMatrixf: handed(1045),
            glMultTransposeMatrixf: handed(1046),
            glLoadMatrixf: handed(1010),
            glMultMatrixf: handed(1011),
            glTranslatef: handed(1012),
            glScalef: handed(1013),
            glRotatef: handed(1014),
            glColor4fv: handed(1015),
            glLightfv: handed(1027),
            /** @param {any} id @param {any} key @param {any} v */
            glLightf(id, key, v){ return direct(1027, [id, key, [v]]); },
            glLightModelfv: handed(1028),
            /** @param {any} key @param {any} v */
            glLightModelf(key, v){ return direct(1028, [key, [v]]); },
            glMaterialfv: handed(1029),
            /** @param {any} face @param {any} key @param {any} v */
            glMaterialf(face, key, v){ return direct(1029, [face, key, [v]]); },
            glColorMaterial: handed(1030),
            /** @param {any} v */
            glPointSizev(v){ return direct(slot('glPointSize'), v, 1); },
            glPointParameterfv: handed(1038),
            /** @param {any} key @param {any} index */
            glGetMultisamplefv(key, index){
                return replies[wasm.sample_position(state, key, index)];
            },
            glFogfv: handed(1022),
            glNormal3fv: handed(1016),
            glVertex4f: handed(1047),
            glTexCoord3f: handed(1048),
            glTexCoord4f: handed(1017),
            glTexCoord4fv: handed(1017),
            glMultiTexCoord4fvARB: handed(1018),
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
            glTexEnvfv(target, key, values){ return direct(1026, [target, key, values]); },
            glClipPlane: handed(1034),
            /** @param {any} target @param {any} key @param {any} values */
            glTexGenfv(target, key, values){ return direct(1033, [target, key, values]); },
            /** @param {any} target @param {any} id @param {any} ext */
            bindFramebuffer(target, id, ext){ wasm.bind_target(state, false, target, id, ext); },
            /** @param {any} target @param {any} id @param {any} ext */
            bindRenderbuffer(target, id, ext){ wasm.bind_target(state, true, target, id, ext); },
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
            glGenerateMipmap: (/** @type {any} */ target)=>
                void (wasm.mipmap(state, target, false) || leftOut('glGenerateMipmap')),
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
             * @param {any} format @param {any} type @param {any} limit @param {any} [to]
             */
            glReadnPixels: (x, y, width, height, format, type, limit, to = 0)=>
                direct(1006, [x, y, width, height, format, type, to, limit]),
            /** @param {number} count */
            glGenProgramsARB(count){
                const address = wordsFor(count);
                return wasm.reserve_programs(state, count, address)
                    ? new Uint32Array(run.memory.buffer, address, count) : [];
            },
            glIsProgramARB: (/** @type {any} */ name)=>wasm.is_program(state, name),
            /** @param {any} ids */
            glDeleteProgramsARB(ids){
                // Of none too, which is an error within glBegin.
                for (const name of ids.length ? ids : NO_NAMES)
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
            /** @param {any} target @param {any} internal @param {any} key */
            glGetInternalformativ(target, internal, key){
                const n = wasm.internal_format(state, target, internal, key);
                return n === 0 ? noArgs : replies[n] ?? null;
            },
            // The JS renderer checks begin/end but does not force a queue submission.
            glTextureBarrier: ()=>wasm.memory_barrier(state, 0, false),
            glMemoryBarrier: plain(wasm.memory_barrier),
            glDispatchCompute: plain(wasm.dispatch),
            glDispatchComputeIndirect: plain(wasm.dispatch_indirect),
            glMapBufferARB: (/** @type {any} */ target, /** @type {any} */ access)=>
                mappedAt(wasm.map_buffer(state, target, 0, 0, access, true)),
            glMapBufferRange: plain(wasm.map_buffer, mappedAt),
            glFlushMappedBufferRange: plain(wasm.flush_mapped),
            glUnmapBufferARB: (/** @type {any} */ target)=>wasm.unmap_buffer(state, target),
            glBindBufferBase: plain(wasm.bind_indexed_buffer),
            glBindBufferRange: plain(wasm.bind_buffer_range),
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
                for (const name of ids.length ? ids : NO_NAMES)
                {
                    wasm.delete_buffer(state, name);
                }
            },
            glGetBufferParameterivARB: (/** @type {any} */ target, /** @type {any} */ key)=>
                wasm.buffer_info(state, target, key, false) ? info : null,
            /** @param {any} target @param {any} offset @param {number} length @param {any} told */
            glGetBufferSubDataARB(target, offset, length, told){
                const address = wasm.read_buffer(state, target, offset, length) >>> 0;
                if (!address)
                {
                    return null;
                }
                if (told?.id === words[6104])
                {
                    return told.bytes;
                }
                return device?.computeRead?.(words[6104], offset, length, words[6105])
                    ?? new Uint8Array(run.memory.buffer, address, length);
            },

            /** @param {string} name @param {number} first @param {number} access */
            storesAsked(name, first, access){
                reads.has(name) || reads.set(name, storeReads(name));
                const count = twin ? wasm.stores_asked(state, reads.get(name), first, access) : 0;
                wanted.length = 0;
                for (let k = 0; k < count; k++) wanted.push(words[6104 + k]);
                return wanted;
            },
            storeVersion: (/** @type {any} */ id)=>wasm.store_version(state, id),
            /** @param {number} id @param {Uint8Array | null} bytes @param {number} count  its version */
            takeStore(id, bytes, count){
                const to = bytes ? wasm.take_store(state, id, bytes.length, count) >>> 0 : 0;
                to && bytes && new Uint8Array(memory.buffer, to, bytes.length).set(bytes);
            },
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
            glBindSampler: plain(wasm.bind_sampler),
            glBindSamplers: bindList(wasm.bind_samplers),
            /** @param {any} id @param {any} key @param {any} values */
            samplerParameter(id, key, values){
                wasm.sampler_parameter(state, id, key, values.length, values[0], values[1],
                    values[2], values[3]);
            },
            getSamplerParameter: plain(wasm.get_sampler_parameter, reply),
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
            glCopyImageSubData: plain(wasm.copy_image),
            copyTextureSubImage: plain(wasm.copy_named),
            textureSubImage: subImage(false),
            compressedTextureSubImage: subImage(true),
            glGetCompressedTextureImage: led(readBlocks, 1),
            /**
             * @param {any} target @param {any} level @param {any} format @param {any} type
             * @param {any} to
             */
            glGetTexImage(target, level, format, type, to){
                /** @type {any} */
                const answer = readTexture(0, target, level, format, type, 0x7fffffff, to);
                return answer?.then((/** @type {any} */ packed)=>packed && { packed }) ?? null;
            },
            glGetTextureImage: led(readTexture, 2),
            glTexBuffer: plain(wasm.tex_buffer),
            glTextureView: plain(wasm.texture_view),
            glTexImageMultisample: plain(wasm.multisample),
            glTexStorageMultisample: plain(wasm.multisample_storage),
            glTextureStorageMultisample: plain(wasm.multisample_storage_named),
            glTexStorage1D: plain(wasm.storage_1d),
            glBindTextureUnit: plain(wasm.bind_unit),
            glBindTextures: bindList(wasm.bind_units),
            glBindImageTexture: plain(wasm.bind_image_texture),
            glBindImageTextures: bindList(wasm.bind_image_textures),
            textureParameter: textureParameter(true),
            textureParameterI: textureParameter(true, true),
            glGenTextures: (/** @type {any} */ count)=>textureNames(count),
            glDeleteTextures: (/** @type {any} */ ids)=>objectList(wasm.delete_textures, ids),
            glAreTexturesResident: (/** @type {any} */ ids)=>
                objectList(wasm.resident_textures, ids),
            glIsTexture: (/** @type {any} */ name)=>wasm.is_texture(state, name),
            wholeTexture: (/** @type {any} */ target)=>wasm.whole_texture(state, target) >>> 0,
            glGetTexParameterfv: getTexParameter,
            glGetTexParameteriv: getTexParameter,
            getTextureParameter: (/** @type {any} */ name, /** @type {any} */ key)=>
                replies[wasm.get_texture_parameter(state, name, key, true)],
            glGetTexLevelParameteriv: plain(wasm.get_texture_level, reply),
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
            glGenerateTextureMipmap: (/** @type {any} */ name)=>
                void (wasm.mipmap(state, name, true) || leftOut('glGenerateTextureMipmap')),
            glGenFramebuffers: targetNames(false, false),
            glCreateFramebuffers: targetNames(false, true),
            glDeleteFramebuffers: (/** @type {any} */ ids)=>objectList(deleteFrames, ids),
            glIsFramebuffer: (/** @type {any} */ id)=>wasm.is_target(state, false, id),
            glGenRenderbuffers: targetNames(true, false),
            glCreateRenderbuffers: targetNames(true, true),
            glDeleteRenderbuffers: (/** @type {any} */ ids)=>objectList(deleteRenders, ids),
            glIsRenderbuffer: (/** @type {any} */ id)=>wasm.is_target(state, true, id),
            glCheckFramebufferStatus: plain(wasm.framebuffer_status),
            glGetFramebufferAttachmentParameteriv: plain(wasm.attachment_query, reply),
            glGetRenderbufferParameteriv: plain(wasm.render_query, reply),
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
                    case 0x8874: return wrongAt(wasm.query(state, 0x864b));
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
            glGetClipPlane: (/** @type {any} */ id)=>replies[wasm.get_clip(state, id)],
            glGetTexGenfv: plain(wasm.get_tex_gen, reply),
            glGetTexEnvfv: getTexEnv,
            glGetTexEnviv: getTexEnv,
            glIsEnabled: (/** @type {any} */ key)=>wasm.enabled(state, key),
            glIsEnabledi: plain(wasm.enabled_at),
            glGetError: takeError, takeError,
            /** The error glGetError would answer, left where it is. */
            get errorFlag(){ return words[GL_ERROR]; },
            // What the command ring's block is filled from and checked by (`ring_words.rs`).
            get drawSources(){ wasm.mirror_sources(state); return drawn; },
            get boundWords(){ wasm.mirror(state); return bound; },
            get pointerWords(){ wasm.mirror_pointers(state); return pointed; },
            get parametersWritten(){ return words[5803]; },
            get debugHeard(){ return wasm.debug_pointer(state, false) !== 0; },
            /**
             * @param {Int32Array} block @param {number} first  its words, from where they begin
             */
            takeBound(block, first){
                let from = block.byteOffset + 4 * first;
                if (!ours(block))
                {
                    grow(4 * TAKEN_WORDS);
                    for (let k = 0; k < TAKEN_WORDS; k++) view[k] = block[first + k];
                    from = at;
                }
                wasm.take_bound(state, from, BOUND_AT, POINTERS_AT);
            },
            /** @param {any} table  the calls a run leaves to the twin, by slot
             * @param {number} since  `looks` before the ring was last read */
            leaves(table, since){
                lists && wasm.kept_asks(lists, since);
                wasm.leaves(state, tables.get(table) ?? keepTable(table), RING_WALK.length,
                    Array.isArray(table) ? RING_WALK.length : 0, KEPT_RECORD_WORDS);
            },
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
                        wasm.release_context(state);
                    }
                    leave(holder);
                    if (lists && !contexts.size)
                    {
                        figures(wasm);
                        wasm.kept_close(lists);
                        wasm.kept_share(lists = 0);
                    }
                    resources.delete(context);
                    scratch && run.give(scratch);
                    run.give(marked.byteOffset);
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
        };
        // What only hands its arguments on.
        Object.assign(context, /** @type {Calls} */ ({
            clearBufferData: (name, target, internal, from, bytes, format, type, data)=>
                wasm.clear_buffer(state, target, internal, from ?? 0, bytes, format, type,
                    reach(words, data), from === null),
            glClearBufferData: (target, internal, format, type, data)=>
                context.clearBufferData('', target, internal, null, 0, format, type, data),
            glClearBufferSubData: (target, internal, from, bytes, format, type, data)=>
                context.clearBufferData('', target, internal, from, bytes, format, type, data),
            glCreateQueries: (target, count)=>queryNames(target, count, true),
            glBeginQuery: (target, id)=>wasm.begin_query(state, target, 0, id, nanos(), twin),
            glQueryCounter: (id, target)=>wasm.query_counter(state, id, target, nanos(), twin),
            glGetQueryiv: (target, key)=>scalar(wasm.query_info(state, target, 0, key, false)),
            glGetQueryObject: (id, key)=>result(id, key, false),
            queryIntoBuffer: (id, key, offset, wide, signed, buffer)=>
                result(id, key, true, offset, wide, signed, buffer),
            glGetObjectLabel: (kind, name)=>textResult(wasm.get_debug_label(state, kind, name, at)),
            glGetSynciv: (id, key)=>wasm.get_sync(state, id, key, device.replayed()) ? info : null,
            glWaitSync: (id, flags, timeout)=>
                wasm.wait_sync(state, id, flags, timeout === Number.MAX_SAFE_INTEGER),
            glInvalidateBufferData: (id, offset, length)=>
                wasm.invalidate_buffer(state, id, offset !== null, offset, length),
            glInvalidateTexImage: (id, level, box)=>
                wasm.invalidate_texture(state, id, level, box?.x ?? 0, box?.y ?? 0, box?.z ?? 0,
                    box?.width ?? 0, box?.height ?? 0, box?.depth ?? 0),
            glBufferStorage: (target, bytes, data, flags)=>
                wasm.buffer_storage(state, target, bytes, reach(words, data), flags),
            glGetBufferPointervARB: (target, key)=>
                wasm.buffer_info(state, target, key, true) ? [farther(words[FAR], info[0])] : null,
            glGetCompressedTexImageARB: (target, level, offset)=>
                readBlocks(0, target, level, 0x7fffffff, offset),
            glGetCompressedTextureSubImage: (id, level, box, limit, offset)=>
                readBlocks(2, id, level, limit, offset, box),
            getnTexImage: (compressed, target, level, format, type, limit, to)=>
                readTexture(compressed ? 4 : 1, target, level, format, type, limit, to),
            glGetTextureSubImage: (id, level, box, format, type, limit, to)=>
                readTexture(3, id, level, format, type, limit, to, box),
            glCompressedTexImage3DARB: (target, level, format, w, h, d, border, extent, data)=>
                wasm.compressed_volume(state, target, level, format, w, h, d, extent, reach(words,
                    data), false, border, 0, 0, nativeBC),
            glCompressedTexSubImage3DARB: (target, level, x, y, z, w, h, d, format, extent, data)=>
                wasm.compressed_volume(state, target, level, format, w, h, d, extent, reach(words,
                    data), true, x, y, z, nativeBC),
            glTexImage3D: (target, level, internal, w, h, d, border, format, type, pixels)=>
                wasm.image_3d(state, target, level, internal, border, w, h, d, format, type,
                    reach(words, pixels)),
            glTexSubImage3D: (target, level, x, y, z, w, h, d, format, type, pixels)=>
                wasm.sub_image_3d(state, target, level, x, y, z, w, h, d, format, type, reach(words,
                    pixels)),
            glTexBufferRange: (target, internal, buffer, offset, extent)=>
                wasm.tex_buffer(state, target, internal, buffer, false, true, offset, extent),
            glTextureBuffer: (id, internal, buffer, range)=>
                wasm.tex_buffer(state, id, internal, buffer, true, !!range, range?.offset ?? 0,
                    range?.size ?? 0),
            glTexStorage3D: (target, levels, internal, w, h, d)=>
                wasm.storage_3d(state, target, levels, internal, w, h, d, nativeBC, false),
            glTexStorage2D: (target, levels, internal, w, h)=>
                wasm.storage_2d(state, 0, target, levels, internal, w, h, nativeBC),
            textureStorage: (dimensions, id, levels, internal, w, h, d)=>
                dimensions === 3 ? wasm.storage_3d(state, id, levels, internal, w, h, d, nativeBC,
                    true) : wasm.storage_2d(state, dimensions, id, levels, internal, w, h,
                    nativeBC),
            glCreateTextures: (target, count)=>textureNames(count, target),
            isTextureComplete: target=>!!wasm.is_texture_complete(state, target),
            glGetTextureLevelParameter: (name, level, key)=>
                replies[wasm.get_texture_level(state, name, level, key, true)],
            namedFramebuffer: (call, name, read, targeted, args)=>
                namedTarget(read ? 0x8ca8 : 0x8ca9, name, call, targeted, args),
            namedRenderbuffer: (call, name, args)=>namedTarget(0x8d41, name, call, true, args),
            glGetLightfv: (id, key)=>replies[wasm.get_lighting(state, 0, id, key)],
            glGetMaterialfv: (face, key)=>replies[wasm.get_lighting(state, 1, face, key)],
        }));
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
            glProgramParameteri: plain(wasm.glsl_parameter),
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
                deep(wasm.glsl_link, state, id) && given.linked?.();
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
            glAttachShader: plain(wasm.glsl_attach),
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
            glGetUniformSubroutineuiv: plain(wasm.glsl_chosen_subroutine, scalar),
            glGetSubroutineIndex: subroutineSlot(false),
            glGetSubroutineUniformLocation: subroutineSlot(true),
            glGetActiveSubroutineName: subroutineName(false),
            glGetActiveSubroutineUniformName: subroutineName(true),
            /** @param {any} id @param {any} type @param {any} index @param {any} key */
            glGetActiveSubroutineUniformiv: (id, type, index, key)=>
                wordsLeft(wasm.glsl_subroutine_uniform(state, id, type, index, key, at)),
            glGetProgramStageiv: plain(wasm.glsl_stage_info, scalar),
            /** @param {any} id @param {any} iface @param {any} key */
            glGetProgramInterfaceiv: plain(wasm.glsl_interface, scalar),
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
            glShaderStorageBlockBinding: plain(wasm.glsl_storage_binding),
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
        function checkedDraw(ok){ ok || leftOut('a draw of instances, or an indirect one'); }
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
        Object.assign(context, /** @type {Calls} */ ({
            glRenderMode: mode=>wasm.render_mode(state, mode),
            glPrimitiveRestartIndex: index=>wasm.restart_index(state, index),
            drawNumber: index=>wasm.draw_number(state, index),
            drawTransformFeedback: plain(wasm.draw_feedback, checkedDraw),
            glDrawArraysInstanced: (m, f, c, n)=>instances(false, m, c, 0, f, n, 0, 0),
            glDrawArraysInstancedBaseInstance: (m, f, c, n, i)=>
                instances(false, m, c, 0, f, n, 0, i),
            glDrawElementsInstanced: led(instances, true),
            glDrawElementsBaseVertex: (m, c, t, p, b)=>instances(true, m, c, t, p, 1, b, 0),
            glDrawRangeElementsBaseVertex: (m, lo, hi, c, t, p, b)=>
                instances(true, m, c, t, p, 1, b, 0, lo, hi),
            glDrawElementsInstancedBaseVertex: led(instances, true),
            glDrawElementsInstancedBaseInstance: (m, c, t, p, n, i)=>
                instances(true, m, c, t, p, n, 0, i),
            glDrawElementsInstancedBaseVertexBaseInstance: led(instances, true),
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
            glDrawArraysIndirect: (m, p)=>indirect(false, m, 0, p, 1, 0),
            glDrawElementsIndirect: (m, t, p)=>indirect(true, m, t, p, 1, 0),
            glMultiDrawArraysIndirect: (m, p, n, s)=>indirect(false, m, 0, p, n, s),
            glMultiDrawElementsIndirect: led(indirect, true),
            glMultiDrawArraysIndirectCount: (m, p, off, n, s)=>indirect(false, m, 0, p, n, s, off),
            glMultiDrawElementsIndirectCount: (m, t, p, off, n, s)=>
                indirect(true, m, t, p, n, s, off),
        }));
        /** @param {any} generate @param {boolean} [make] */
        const objectNames =
            (generate, make)=>(/** @type {number} */ count, /** @type {any} */ made)=>{
                const address = wordsFor(count);
                return generate(state, count, address, make ?? made)
                    ? new Uint32Array(run.memory.buffer, address, count).slice() : [];
            };
        /** @param {any} key @param {any} i */
        const indexed = (key, i)=>replies[wasm.read_attrib(state, i, key, 4)];
        Object.assign(context, /** @type {Calls} */ ({
            packedAttribute: (kind, i, type, norm, count, word)=>
                wasm.packed_attribute(state, packedKinds[kind], i, type, norm, count, word),
            genProgramPipelines: objectNames(wasm.gen_program_pipelines),
            glDeleteProgramPipelines: ids=>objectList(wasm.delete_program_pipelines, ids),
            glIsProgramPipeline: id=>wasm.is_program_pipeline(state, id),
            glBindProgramPipeline: id=>wasm.bind_program_pipeline(state, id),
            glUseProgramStages: plain(wasm.use_program_stages),
            glActiveShaderProgram: plain(wasm.active_shader_program),
            glValidateProgramPipeline: id=>wasm.validate_pipeline(state, id),
            glGetProgramPipelineInfoLog: id=>textResult(wasm.pipeline_log(state, id, at)),
            glGetProgramPipelineiv: plain(wasm.pipeline_info, scalar),
            glBeginTransformFeedback: plain(wasm.begin_feedback),
            glPauseTransformFeedback: ()=>wasm.pause_feedback(state, true),
            glResumeTransformFeedback: ()=>wasm.pause_feedback(state, false),
            glEndTransformFeedback: ()=>wasm.end_feedback(state),
            glGenTransformFeedbacks: objectNames(wasm.gen_feedback, false),
            glCreateTransformFeedbacks: objectNames(wasm.gen_feedback, true),
            glDeleteTransformFeedbacks: ids=>objectList(wasm.delete_feedback, ids),
            glIsTransformFeedback: id=>wasm.is_feedback(state, id),
            glBindTransformFeedback: plain(wasm.bind_feedback),
            transformFeedbackBuffer: (id, index, name, offset, extent)=>
                wasm.feedback_buffer(state, id, index, name, offset, extent, extent !== null),
            glGetTransformFeedbackiv: plain(wasm.read_feedback, scalar),
            transformFeedbackIndexed: (id, key, index, wide)=>
                scalar(wasm.read_feedback(state, id, key, index, wide ? 2 : 1)),
            glGenVertexArrays: objectNames(wasm.gen_vaos, false),
            glCreateVertexArrays: objectNames(wasm.gen_vaos, true),
            /** @param {any} id */
            glBindVertexArray(id){ wasm.bind_vao(state, id, false); },
            glDeleteVertexArrays: ids=>objectList(wasm.delete_vaos, ids),
            glIsVertexArray: id=>wasm.is_vao(state, id),
            glVertexArrayElementBuffer: plain(wasm.vao_element),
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
            glVertexAttrib4fARB: plain(wasm.set_attrib),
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
            glVertexAttribBinding: plain(wasm.attrib_binding),
            glVertexAttribDivisor: plain(wasm.attrib_divisor),
            glVertexBindingDivisor: (i, d)=>wasm.attrib_divisor(state, i, d, true),
            glBindVertexBuffer: plain(wasm.bind_vertex),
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
            glGetVertexAttribfvARB: plain(wasm.read_attrib, reply),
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
            glIndexPointer: (ty, stride, ptr)=>
                wasm.extra_pointer(state, true, ty, stride, reach(words, ptr)),
            glLockArraysEXT: plain(wasm.lock_arrays),
            glUnlockArraysEXT: ()=>wasm.lock_arrays(state, 0, 0, true),
            glPushAttrib: mask=>direct(1065, [mask]),
            glPopAttrib: ()=>direct(1066, noArgs),
            glPushClientAttrib: mask=>wasm.client_stack(state, mask, false),
            glPopClientAttrib: ()=>wasm.client_stack(state, 0, true),
        }));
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
                context[name] = handed(op);
            }
        }
        for (const name of known.values())
        {
            if (!(name in context))
            {
                context[name] = handed(slot(name));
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
         * After each call played: an error that the next one on its context does not say is the
         * program's own (`raised`) is of a call that is right and cannot be done here, a loss.
         *
         * @param {{ t?: number, m?: string, a?: any[] }} call
         */
        settle(call){
            for (let k = 0; k < holders.length; k++)
            {
                const holder = holders[k];
                // Another context's ring may be played first, for what they share.
                if (holder.alone !== 0 && holder.on === call.t)
                {
                    lose(holder);
                }
                const error = holder.words[GL_ERROR];
                if (error !== 0)
                {
                    holder.words[GL_ERROR] = 0;
                    holder.alone = error;
                    holder.on = call.t;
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
            return true;
        },
        Present(){
            // Swap has already submitted the commands. Only wait if the
            // frame limiter actually holds this ticket.
            const held = given.frameQueued?.();
            return held ? held.then(swapped) : 1;
        },
        ForgetDrawable: forget,
        /** How the lists named by a run's records came out. */
        namedLists(){
            [...contexts].at(-1)?.listed();
            return { ...namedLists };
        },
        // The other side lacks one of the lists.
        unkept(){ [...contexts].at(-1)?.doubt(); },
        diagnostics: report,
        close(){
            given.liveDump?.devices.delete(report);
            for (const context of contexts)
            {
                context.destroy();
            }
            for (const key of drawables.keys()) forget(key);
            leaveStack();
            for (const at of tables.values()) run.give(at);
            tables.clear();
            heapState && run.give(heapState);
            heapState = 0;
        },
    };
}
