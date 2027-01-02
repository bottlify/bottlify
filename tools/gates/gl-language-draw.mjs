/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two OpenGL contexts on the page's GPU, the engine's in JavaScript and the one in Rust, which
 * draw the same programs of `gl-language-gate.mjs` and hand the pixels back. A page loads this
 * file: what the engine takes is imported from where the page is served it (`tools/jsconfig.json`
 * maps `/src/`).
 */

import { createGlContext } from '/src/layers/graphics/opengl/context.js';
import { createGpuRenderer } from '/src/layers/graphics/opengl/gpu.js';
import { GL } from '/src/layers/graphics/opengl/constants.js';
import { TEX } from '/src/layers/graphics/opengl/formats.js';
import { glRun } from '/src/layers/graphics/opengl/run.fixture.js';
import { createBackend } from '/src/layers/graphics/webgpu/backend.js';
import { namesHeld } from '/src/layers/graphics/opengl-core/live/named-text.fixture.js';
import { deviceRooms } from '/src/layers/graphics/device-rooms.fixture.js';
import { portOver } from '/src/layers/memory/pointers.fixture.js';
import { createRustRoot } from '/src/layers/graphics/opengl-core/live/bridge.mjs';
import { createDevice } from '/src/layers/graphics/opengl-core/live/device.mjs';

const SIDE = 16;
const TEXTURE_2D_ARRAY = 0x8c1a;
const SAMPLER_2D_ARRAY = 0x8dc1;
const SAMPLER_2D_RECT = 0x8b63;
const RGBA_INTEGER = 0x8d99;
const [SHADER_STORAGE_BUFFER, ATOMIC_COUNTER_BUFFER] = [0x90d2, 0x92c0];
const DEPTH_24 = 0x81a6;
const [TEXTURE_COMPARE_MODE, COMPARE_REF_TO_TEXTURE] = [0x884c, 0x884e];

/**
 * The unit each type of sampler reads, one of its own: two types on one are no program to draw.
 * These first have a texture.
 *
 * @type {Map<number, number>}
 */
const UNITS = new Map([[GL.SAMPLER_2D, 1], [GL.SAMPLER_CUBE, 2],
    [GL.SAMPLER_2D_SHADOW, 3], [GL.SAMPLER_1D, 4], [GL.SAMPLER_3D, 5], [SAMPLER_2D_ARRAY, 6],
    [SAMPLER_2D_RECT, 7]]);
/** @param {number} type */
const unitOf = type=>{
    // There are sixteen: the multisample ones and a buffer's share the first, as no program here
    // reads two.
    if (type >= 0x9108 && type <= 0x910d || type === 0x8dc2 || type === 0x8dd0 || type === 0x8dd8)
    {
        return 0;
    }
    const { size } = UNITS;
    UNITS.has(type) || UNITS.set(type, size + 1);
    return /** @type {number} */ (UNITS.get(type));
};
/** Whether a uniform's type is a sampler's. @param {number} type */
const isSampler = type=>type >= 0x8b5d && type <= 0x8b64 || type >= 0x8dc0 && type <= 0x8dc5
    || type >= 0x8dc9 && type <= 0x8dd8 || type >= 0x9108 && type <= 0x910d
    || type >= 0x900c && type <= 0x900f;
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const TEXTURED = [0.5, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, 0.25, 0, 0, 1];

/** Numbers of a seed. @param {number} seed */
const randomOf = seed=>{
    let state = seed >>> 0;
    return ()=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 4294967296;
    };
};

/**
 * @typedef {Object} Side  one of the two contexts
 * @property {any} gl
 * @property {(bytes: Uint8Array) => any} texels  an image as its calls take one
 * @property {(target: number, bytes: Uint8Array) => void} store  fills the bound buffer
 * @property {boolean} [listed]  whether what a display list is asked for is drawn by one
 * @property {() => void} close
 */

/** @param {any} gpu @param {string[]} said @returns {Side} */
function inJavaScript(gpu, said){
    const { scratches, holds, texelCache } = deviceRooms();
    const backend = createBackend(/** @type {any} */ ({ scratches, device: gpu, queue: gpu.queue,
        presentTo: ()=>{} }));
    const divergence = (/** @type {string} */ detail)=>said.push(detail);
    const renderer = createGpuRenderer(/** @type {any} */ ({ backend, texelCache,
        createSampler: (/** @type {any} */ descriptor)=>gpu.createSampler(descriptor),
        divergence }));
    /** @type {any} */
    const gl = createGlContext(/** @type {any} */ ({ run: glRun, holds, gpu: renderer,
        memory: { guest: portOver(new Uint8Array(0x10000)) }, divergence }));
    return { gl,
        texels: (/** @type {Uint8Array} */ bytes)=>bytes,
        store: (/** @type {number} */ target, /** @type {Uint8Array} */ bytes)=>
            gl.glBufferDataARB(target, bytes.length, bytes, GL.STATIC_DRAW),
        close(){
            gl.destroy();
            backend.dispose();
        } };
}

/** The bytes of the run a context in Rust has here: what is given back is given out again. */
function placing(){
    const memory = new WebAssembly.Memory({ initial: 1024, maximum: 32768, shared: true });
    /** @type {Map<number, number>} */
    const sizes = new Map();
    /** @type {Map<number, number[]>} */
    const free = new Map();
    let top = 65536;
    return { memory, place(/** @type {number} */ asked){
        const size = 2 ** Math.ceil(Math.log2(Math.max(asked, 16)));
        let at = free.get(size)?.pop();
        if (at === undefined)
        {
            at = top;
            top += size;
            const lacks = top - memory.buffer.byteLength;
            lacks > 0 && memory.grow(Math.ceil(lacks / 65536));
        }
        sizes.set(at, size);
        return at;
    }, give(/** @type {number} */ at){
        const size = /** @type {number} */ (sizes.get(at));
        free.has(size) ? free.get(size)?.push(at) : free.set(size, [at]);
    } };
}

/** @param {any} gpu @param {WebAssembly.Module} module @param {string[]} said
 * @returns {Side} */
function inRust(gpu, module, said){
    const { scratches } = deviceRooms();
    const backend = createBackend(/** @type {any} */ ({ scratches, device: gpu, queue: gpu.queue,
        presentTo: ()=>{} }));
    // What a call of the program's points at is read from its memory, or comes in its record.
    const program = new Uint8Array(0x10000);
    const root = createRustRoot({ run: placing(), gpuDevice: gpu,
        guest: Object.assign(portOver(program), { pointerSize: 4 }),
        backend: ()=>backend, divergence: (/** @type {string} */ detail)=>said.push(detail) },
    module, createDevice);
    /** @type {any} */
    const gl = root.CreateContext({});
    return { gl, listed: true,
        texels: (/** @type {Uint8Array} */ bytes)=>{
            program.set(bytes, 0x1000);
            return 0x1000;
        },
        store: (/** @type {number} */ target, /** @type {Uint8Array} */ bytes)=>{
            program.set(bytes, 0x1000);
            gl.glBufferDataARB(target, bytes.length, 0x1000, GL.STATIC_DRAW);
        },
        close(){
            root.close();
            backend.dispose();
        } };
}

/**
 * The state a case is drawn with, and the textures: the same calls of either context.
 * @param {Side} side
 */
function setUp({ gl, texels: given, store }){
    gl.attach({ width: SIDE, height: SIDE, doubleBuffered: true, depthBits: 24 });
    const random = randomOf(7);
    const texels = (/** @type {number} */ n)=>Uint8Array.from({ length: n }, ()=>random() * 256);
    const names = gl.glGenTextures(7);
    gl.glActiveTextureARB(GL.TEXTURE0 + unitOf(GL.SAMPLER_2D));
    gl.glBindTexture(GL.TEXTURE_2D, names[0]);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        given(texels(64)));
    gl.glActiveTextureARB(GL.TEXTURE0 + unitOf(GL.SAMPLER_CUBE));
    gl.glBindTexture(GL.TEXTURE_CUBE_MAP, names[1]);
    gl.glTexParameteri(GL.TEXTURE_CUBE_MAP, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    for (let face = 0; face < 6; face++)
    {
        gl.glTexImage2D(GL.TEXTURE_CUBE_MAP_POSITIVE_X + face, 0, GL.RGBA, 2, 2, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, given(texels(16)));
    }
    gl.glActiveTextureARB(GL.TEXTURE0 + unitOf(GL.SAMPLER_2D_SHADOW));
    gl.glBindTexture(GL.TEXTURE_2D, names[2]);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.DEPTH_COMPONENT, 4, 4, 0, GL.DEPTH_COMPONENT,
        GL.UNSIGNED_INT, given(texels(64)));
    // Those whose levels the renderer in Rust keeps apart are given all of them.
    gl.glActiveTextureARB(GL.TEXTURE0 + unitOf(GL.SAMPLER_1D));
    gl.glBindTexture(GL.TEXTURE_1D, names[3]);
    for (let level = 0; level < 4; level++)
    {
        gl.glTexImage1D(GL.TEXTURE_1D, level, GL.RGBA, 8 >> level, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            given(texels(32 >> level)));
    }
    gl.glActiveTextureARB(GL.TEXTURE0 + unitOf(GL.SAMPLER_3D));
    gl.glBindTexture(GL.TEXTURE_3D, names[4]);
    for (let level = 0; level < 3; level++)
    {
        const side = 4 >> level;
        gl.glTexImage3D(GL.TEXTURE_3D, level, GL.RGBA, side, side, side, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, given(texels(4 * side ** 3)));
    }
    gl.glActiveTextureARB(GL.TEXTURE0 + unitOf(SAMPLER_2D_ARRAY));
    gl.glBindTexture(TEXTURE_2D_ARRAY, names[5]);
    for (let level = 0; level < 3; level++)
    {
        const side = 4 >> level;
        gl.glTexImage3D(TEXTURE_2D_ARRAY, level, GL.RGBA, side, side, 3, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, given(texels(12 * side ** 2)));
    }
    gl.glActiveTextureARB(GL.TEXTURE0 + unitOf(SAMPLER_2D_RECT));
    gl.glBindTexture(GL.TEXTURE_RECTANGLE, names[6]);
    gl.glTexImage2D(GL.TEXTURE_RECTANGLE, 0, GL.RGBA, 5, 3, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        given(texels(60)));
    gl.glActiveTextureARB(GL.TEXTURE0);
    const floats = Float32Array.from({ length: 1024 }, ()=>random() * 2 - 0.5);
    const [buffer] = gl.glGenBuffersARB(1);
    gl.glBindBufferARB(GL.UNIFORM_BUFFER, buffer);
    store(GL.UNIFORM_BUFFER, new Uint8Array(floats.buffer));
    gl.glBindBufferBase(GL.UNIFORM_BUFFER, 0, buffer);
    gl.glBindBufferRange(GL.UNIFORM_BUFFER, 1, buffer, 1024, 2048);
    gl.glMatrixMode(GL.PROJECTION);
    gl.glLoadMatrixf([1.5, 0.1, 0, 0, -0.1, 1.25, 0, 0, 0.2, 0, -1.1, -0.1, 0.05, 0.1, 0, 1]);
    gl.glMatrixMode(GL.TEXTURE);
    gl.glLoadMatrixf(TEXTURED);
    gl.glMatrixMode(GL.MODELVIEW);
    gl.glLoadMatrixf([0.8, 0.3, 0.1, 0, -0.3, 0.9, 0, 0, 0, 0.2, 1, 0, 0, 0.1, -0.2, 1]);
    gl.glLightfv(GL.LIGHT0, GL.POSITION, [0.5, 1, 2, 1]);
    gl.glLightfv(GL.LIGHT0, GL.SPECULAR, [0.5, 0.25, 0.75, 1]);
    gl.glLightf(GL.LIGHT0, GL.SPOT_CUTOFF, 40);
    gl.glLightf(GL.LIGHT0, GL.LINEAR_ATTENUATION, 0.5);
    gl.glLightfv(GL.LIGHT0 + 2, GL.POSITION, [1, 1, 1, 0]);
    gl.glLightModelfv(GL.LIGHT_MODEL_AMBIENT, [0.3, 0.4, 0.5, 1]);
    gl.glMaterialfv(GL.FRONT, GL.DIFFUSE, [0.25, 0.5, 0.75, 0.5]);
    gl.glMaterialfv(GL.BACK, GL.EMISSION, [0.25, 0.125, 0.5, 1]);
    gl.glMaterialf(GL.FRONT, GL.SHININESS, 32);
    gl.glFogfv(GL.FOG_COLOR, [0.25, 0.5, 0.125, 1]);
    gl.glFogf(GL.FOG_DENSITY, 0.25);
    gl.glFogf(GL.FOG_START, 1);
    gl.glFogf(GL.FOG_END, 5);
    gl.glClipPlane(GL.CLIP_PLANE0 + 1, [1, 0.25, 0, 0.1]);
    gl.glTexGenfv(GL.S, GL.EYE_PLANE, [0.5, 0.25, 0, 1]);
    gl.glDepthRange(0.25, 0.75);
}

/** A program linked, or null. @param {any} gl @param {any} c */
function link(gl, c){
    const program = gl.glCreateProgram();
    for (const [type, source] of [[GL.VERTEX_SHADER, c.vertex],
        [GL.FRAGMENT_SHADER, c.fragment], [GL.COMPUTE_SHADER, c.compute],
        [GL.GEOMETRY_SHADER, c.geometry], [0x8e88, c.control], [0x8e87, c.evaluation]])
    {
        if (!source)
        {
            continue;
        }
        const shader = gl.glCreateShader(type);
        gl.glShaderSource(shader, [source]);
        gl.glCompileShader(shader);
        gl.glAttachShader(program, shader);
        gl.glDeleteShader(shader);
    }
    for (const [stage, { entry, words }] of Object.entries(c.binary ?? {}))
    {
        const shader = gl.glCreateShader({ vertex: GL.VERTEX_SHADER, geometry: GL.GEOMETRY_SHADER,
            fragment: GL.FRAGMENT_SHADER }[stage]);
        const bytes = new Uint8Array(Uint32Array.from(words).buffer);
        gl.glShaderBinary([shader], GL.SHADER_BINARY_FORMAT_SPIR_V, bytes.length, bytes);
        // The stage has some of the case's constants: what it has none of is an error.
        const given = (c.constants ?? []).filter((/** @type {number[]} */ [id])=>
            (id === 7 || id === 9) === (stage === 'fragment'));
        gl.glSpecializeShader(shader, entry, given.map((/** @type {number[]} */ one)=>one[0]),
            given.map((/** @type {number[]} */ one)=>one[1]));
        gl.glAttachShader(program, shader);
        gl.glDeleteShader(shader);
    }
    gl.glBindAttribLocation(program, 0, 'position');
    c.captured?.names.length && gl.glTransformFeedbackVaryings(program, c.captured.names,
        c.captured.apart ? GL.SEPARATE_ATTRIBS : GL.INTERLEAVED_ATTRIBS);
    gl.glLinkProgram(program);
    return gl.glGetProgramiv(program, GL.LINK_STATUS)[0] ? program : null;
}

/** Gives every uniform of a program a value of the seed's. @param {any} gl @param {any} c
 * @param {number} program */
function fill(gl, c, program){
    const random = randomOf(c.seed);
    const count = gl.glGetProgramiv(program, GL.ACTIVE_UNIFORMS)[0];
    for (let k = 0; k < count; k++)
    {
        const { name, type, size } = gl.glGetActiveUniform(program, k);
        const at = gl.glGetUniformLocation(program, name);
        // One of the case's own has its unit by its layout.
        if (at < 0 || (c.compute && name === 'own'))
        {
            continue;
        }
        const values = (/** @type {number} */ n)=>Array.from({ length: n * size },
            ()=>random() * 2 - 0.5);
        const whole = (/** @type {number} */ n)=>values(n).map(v=>Math.floor(v * 4));
        const [cols, rows] = /** @type {Record<number, number[]>} */ ({
            [GL.FLOAT_MAT2]: [2, 2], [GL.FLOAT_MAT3]: [3, 3],
            [GL.FLOAT_MAT4]: [4, 4], [GL.FLOAT_MAT2x3]: [2, 3], [GL.FLOAT_MAT4x2]: [4, 2] })[type]
            ?? [0, 0];
        if (name === 'mvp' || (c.binary && name === '_l2'))
        {
            gl.uniformMatrix(at, 1, 0, [0.75, 0.1, 0, 0, -0.1, 0.8, 0, 0, 0, 0, 1, 0, 0.1, 0,
                0, 1], 4, 4);
        }
        else if (isSampler(type))
        {
            gl.uniform(at, size, Array(size).fill(unitOf(type)), 'i', 1);
        }
        else if (cols)
        {
            gl.uniformMatrix(at, size, k & 1, values(cols * rows), cols, rows);
        }
        else if (type === GL.FLOAT || type >= GL.FLOAT_VEC2 && type <= GL.FLOAT_VEC4)
        {
            const n = type === GL.FLOAT ? 1 : type - GL.FLOAT_VEC2 + 2;
            gl.uniform(at, size, values(n), 'f', n);
        }
        else if (type === GL.INT || type >= GL.INT_VEC2 && type <= GL.INT_VEC4)
        {
            const n = type === GL.INT ? 1 : type - GL.INT_VEC2 + 2;
            gl.uniform(at, size, whole(n), 'i', n);
        }
        else if (type === GL.BOOL || type >= GL.BOOL_VEC2 && type <= GL.BOOL_VEC4)
        {
            const n = type === GL.BOOL ? 1 : type - GL.BOOL_VEC2 + 2;
            gl.uniform(at, size, whole(n), 'i', n);
        }
        else if (type === GL.UNSIGNED_INT
            || type >= GL.UNSIGNED_INT_VEC2 && type <= GL.UNSIGNED_INT_VEC4)
        {
            const n = type === GL.UNSIGNED_INT ? 1 : type - GL.UNSIGNED_INT_VEC2 + 2;
            gl.uniform(at, size, whole(n).map(Math.abs), 'u', n);
        }
    }
    // One of a case that writes has its point by its layout.
    const blocks = c.written ? 0 : gl.glGetProgramiv(program, GL.ACTIVE_UNIFORM_BLOCKS)[0];
    for (let k = 0; k < blocks; k++)
    {
        gl.glUniformBlockBinding(program, k, k & 1);
    }
}

/**
 * Binds a texture of a case's own where its sampler reads. @param {Side} side
 * @param {{ sampler: number, internal: number, format: number, type: number, bytes: number[] }} of
 * @returns {() => void} what puts the scene's own back
 */
function bindOwn({ gl, texels }, { sampler, internal, format, type, bytes }){
    const [own] = gl.glGenTextures(1);
    gl.glActiveTextureARB(GL.TEXTURE0 + unitOf(sampler));
    const [before] = gl.glGetIntegerv(GL.TEXTURE_BINDING_2D);
    gl.glBindTexture(GL.TEXTURE_2D, own);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, internal, 4, 4, 0, format, type,
        texels(Uint8Array.from(bytes)));
    gl.glActiveTextureARB(GL.TEXTURE0);
    return ()=>{
        gl.glActiveTextureARB(GL.TEXTURE0 + unitOf(sampler));
        gl.glBindTexture(GL.TEXTURE_2D, before);
        gl.glDeleteTextures([own]);
        gl.glActiveTextureARB(GL.TEXTURE0);
    };
}

/**
 * The same of a map of depths, drawn as a program draws one: each layer or face cleared a row at a
 * time. Of a side that is to (`listed`), `given` by the program instead: whole, by a part after the
 * whole or by a list. @param {Side} side
 * @param {{ sampler: number, target: number, layers: number, given?: string }} of
 */
function bindDepths({ gl, texels, listed }, { sampler, target, layers, given }){
    const [depth, cube] = [GL.DEPTH_COMPONENT, target === GL.TEXTURE_CUBE_MAP];
    const [own] = gl.glGenTextures(1);
    const [buffer] = gl.glGenFramebuffers(1);
    gl.glActiveTextureARB(GL.TEXTURE0 + unitOf(sampler));
    gl.glBindTexture(target, own);
    gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    gl.glTexParameteri(target, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
    gl.glTexParameteri(target, TEXTURE_COMPARE_MODE, COMPARE_REF_TO_TEXTURE);
    for (let face = 0; face < (cube ? 6 : 0); face++)
    {
        gl.glTexImage2D(GL.TEXTURE_CUBE_MAP_POSITIVE_X + face, 0, DEPTH_24, 4, 4, 0, depth,
            GL.UNSIGNED_INT, null);
    }
    const stencilled = given === 'whole, with stencils';
    const [internal, format, type] = stencilled ? [GL.DEPTH24_STENCIL8, GL.DEPTH_STENCIL,
        GL.UNSIGNED_INT_24_8] : [DEPTH_24, depth, GL.UNSIGNED_INT];
    const own3D = (/** @type {any} */ bytes)=>gl.glTexImage3D(target, 0, internal, 4, 4, layers,
        0, format, type, bytes);
    if (given && listed)
    {
        const value = (/** @type {number} */ k)=>
            ((k >> 2 & 3) + (k >> 4)) % 5 / 5 + 0.1;
        const words = Uint32Array.from({ length: layers * 16 }, (_, k)=>
            (stencilled ? Math.round(value(k) * 0xffffff) * 256 + 9 : value(k) * 0xffffffff));
        const first = given === 'by a part' ? 16 : 0;
        const bytes = ()=>texels(new Uint8Array(words.buffer, first * 4));
        const inList = given === 'by a list';
        first && own3D(texels(new Uint8Array(words.length * 4)));
        inList && gl.glNewList(79, GL.COMPILE);
        first ? gl.glTexSubImage3D(target, 0, 0, 0, 1, 4, 4, layers - 1, format, type, bytes())
            : own3D(bytes());
        if (inList)
        {
            gl.glEndList();
            texels(new Uint8Array(words.length * 4));
            gl.glCallList(79);
            gl.glDeleteLists(79, 1);
        }
        first && gl.glTexSubImage3D(target, 0, 0, 0, 0, 4, 4, 1, format, type,
            texels(new Uint8Array(words.buffer, 0, 64)));
        gl.glActiveTextureARB(GL.TEXTURE0);
        gl.glDeleteFramebuffers([buffer]);
        return ()=>gl.glDeleteTextures([own]);
    }
    cube || own3D(null);
    gl.glActiveTextureARB(GL.TEXTURE0);
    gl.bindFramebuffer(GL.FRAMEBUFFER, buffer, false);
    gl.glDrawBuffer(GL.NONE);
    gl.glEnable(GL.SCISSOR_TEST);
    for (let layer = 0; layer < layers; layer++)
    {
        cube ? gl.framebufferTexture(GL.FRAMEBUFFER, GL.DEPTH_ATTACHMENT,
            GL.TEXTURE_CUBE_MAP_POSITIVE_X + layer, own, 0)
            : gl.glFramebufferTextureLayer(GL.FRAMEBUFFER, GL.DEPTH_ATTACHMENT, own, 0, layer);
        for (let y = 0; y < 4; y++)
        {
            gl.glScissor(0, y, 4, 1);
            gl.glClearDepth((y + layer) % 5 / 5 + 0.1);
            gl.glClear(GL.DEPTH_BUFFER_BIT);
        }
    }
    gl.glDisable(GL.SCISSOR_TEST);
    gl.glClearDepth(1);
    gl.bindFramebuffer(GL.FRAMEBUFFER, 0, false);
    gl.glDeleteFramebuffers([buffer]);
    return ()=>gl.glDeleteTextures([own]);
}

/**
 * The same of a multisample texture, which only a framebuffer fills: a row of it at a time.
 *
 * @param {Side} side @param {{ sampler: number, internal: number, layers: number,
 *     depth: boolean }} of  `layers` of an array, 0 of none
 */
function bindSamples({ gl }, { sampler, internal, layers, depth }){
    const target = layers ? GL.TEXTURE_2D_MULTISAMPLE_ARRAY : GL.TEXTURE_2D_MULTISAMPLE;
    const point = depth ? GL.DEPTH_ATTACHMENT : GL.COLOR_ATTACHMENT0;
    const [own] = gl.glGenTextures(1);
    const [buffer] = gl.glGenFramebuffers(1);
    gl.glActiveTextureARB(GL.TEXTURE0 + unitOf(sampler));
    gl.glBindTexture(target, own);
    gl.glTexImageMultisample(target, 4, internal, 4, 4, layers || 1, 1);
    gl.glActiveTextureARB(GL.TEXTURE0);
    gl.bindFramebuffer(GL.FRAMEBUFFER, buffer, false);
    gl.glEnable(GL.SCISSOR_TEST);
    for (let layer = 0; layer < (layers || 1); layer++)
    {
        layers ? gl.glFramebufferTextureLayer(GL.FRAMEBUFFER, point, own, 0, layer)
            : gl.framebufferTexture(GL.FRAMEBUFFER, point, target, own, 0);
        depth && gl.glDrawBuffer(GL.NONE);
        for (let y = 0; y < 4; y++)
        {
            gl.glScissor(0, y, 4, 1);
            gl.glClearColor(y / 4, layer / 2, 1 - y / 4, 0.5);
            gl.glClearDepth(y / 5 + 0.1);
            gl.glClear(depth ? GL.DEPTH_BUFFER_BIT : GL.COLOR_BUFFER_BIT);
        }
    }
    gl.glDisable(GL.SCISSOR_TEST);
    gl.glClearDepth(1);
    gl.bindFramebuffer(GL.FRAMEBUFFER, 0, false);
    return ()=>{
        gl.glDeleteFramebuffers([buffer]);
        gl.glDeleteTextures([own]);
    };
}

/**
 * The same of a buffer's texels: read from a place past its start, and written again after it.
 *
 * @param {Side} side @param {{ sampler: number, internal: number, bytes: number[],
 *     offset: number }} of
 */
function bindStore({ gl, texels }, { sampler, internal, bytes, offset }){
    const [own] = gl.glGenTextures(1);
    const [buffer] = gl.glGenBuffersARB(1);
    const given = (/** @type {number[]} */ of)=>texels(Uint8Array.from(of));
    gl.glBindBufferARB(GL.TEXTURE_BUFFER, buffer);
    gl.glBufferDataARB(GL.TEXTURE_BUFFER, bytes.length, given(bytes.map(()=>0)), GL.DYNAMIC_DRAW);
    gl.glActiveTextureARB(GL.TEXTURE0 + unitOf(sampler));
    gl.glBindTexture(GL.TEXTURE_BUFFER, own);
    offset ? gl.glTexBufferRange(GL.TEXTURE_BUFFER, internal, buffer, offset, bytes.length - offset)
        : gl.glTexBuffer(GL.TEXTURE_BUFFER, internal, buffer);
    gl.glActiveTextureARB(GL.TEXTURE0);
    // Drawn with what it had, then with what it is given.
    gl.glRectf(-1, -1, 1, 1);
    gl.glBufferSubDataARB(GL.TEXTURE_BUFFER, 0, bytes.length, given(bytes));
    return ()=>{
        gl.glDeleteTextures([own]);
        gl.glDeleteBuffersARB([buffer]);
    };
}

/** Uniform blocks of 16 KB, each with its number in the first of every four.
 * @param {Side} side @param {number} program @param {number} count @returns {() => void} */
function bindBlocks({ gl, store }, program, count){
    const buffers = [...gl.glGenBuffersARB(count)];
    buffers.forEach((buffer, k)=>{
        gl.glBindBufferARB(GL.UNIFORM_BUFFER, buffer);
        store(GL.UNIFORM_BUFFER, new Uint8Array(Uint32Array.from({ length: 4096 }, (_, n)=>
            n * 7 + (n & 3 ? 0 : k) & 255).buffer));
        gl.glUniformBlockBinding(program, gl.glGetUniformBlockIndex(program, `Own${k}`), 6 + k);
        gl.glBindBufferBase(GL.UNIFORM_BUFFER, 6 + k, buffer);
    });
    return ()=>gl.glDeleteBuffersARB(buffers);
}

/**
 * The same of a 1D array: given whole, by a part, and by what the window shows.
 *
 * @param {Side} side @param {{ sampler: number, internal: number, mips: boolean,
 *     made?: boolean, tall?: number }} of  `made`: its levels by glGenerateMipmap; `tall`: of a 2D
 *     array with so many rows a layer
 */
function bindRows({ gl, texels }, { sampler, internal, mips, made, tall }){
    const target = tall ? TEX.TEXTURE_2D_ARRAY : TEX.TEXTURE_1D_ARRAY;
    const [own] = gl.glGenTextures(1);
    const given = (/** @type {number} */ count, /** @type {number} */ step)=>texels(Uint8Array.from(
        { length: count * 4 }, (_, k)=>k * step & 255));
    gl.glActiveTextureARB(GL.TEXTURE0 + unitOf(sampler));
    gl.glBindTexture(target, own);
    gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, mips
        ? GL.NEAREST_MIPMAP_NEAREST : GL.NEAREST);
    gl.glTexParameteri(target, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
    if (tall)
    {
        gl.glTexImage3D(target, 0, internal, 8, tall, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            given(32 * tall, 11));
    }
    const given1D = tall ? 0 : mips && !made ? 4 : 1;
    for (let level = 0; level < given1D; level++)
    {
        const width = 8 >> level;
        gl.glTexImage2D(TEX.TEXTURE_1D_ARRAY, level, internal, width, 4, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, given(width * 4, 7 + level * 4));
    }
    tall || gl.glTexSubImage2D(TEX.TEXTURE_1D_ARRAY, 0, 1, 2, 3, 1, GL.RGBA, GL.UNSIGNED_BYTE,
        given(3, 61));
    // A row of the window a layer.
    tall || gl.glCopyTexSubImage2D(target, 0, 4, 1, 2, 2, 3, 2);
    made && gl.glGenerateMipmap(target);
    gl.glActiveTextureARB(GL.TEXTURE0);
    return ()=>gl.glDeleteTextures([own]);
}

/**
 * Has a case drawn into a texture of whole numbers. @param {any} gl
 * @param {{ internal: number, type: number, signed: boolean }} of
 * @returns {() => void} what shows that texture in the window: the JavaScript gives a program
 *     nothing of such a target by glReadPixels
 */
function aimAt(gl, { internal, type, signed }){
    const [texture] = gl.glGenTextures(1);
    const [buffer] = gl.glGenFramebuffers(1);
    gl.glBindTexture(GL.TEXTURE_2D, texture);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, internal, SIDE, SIDE, 0, RGBA_INTEGER, type, null);
    gl.bindFramebuffer(GL.FRAMEBUFFER, buffer, false);
    gl.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, texture, 0);
    gl.glDisable(GL.DEPTH_TEST);
    return ()=>{
        gl.bindFramebuffer(GL.FRAMEBUFFER, 0, false);
        // Every byte of a number tells in the one shown.
        const shows = link(gl, { vertex: 'void main() { gl_Position = gl_Vertex; }',
            fragment: `#version 130
                uniform ${signed ? 'i' : 'u'}sampler2D of; void main() {
                uvec4 v = uvec4(texelFetch(of, ivec2(gl_FragCoord.xy), 0));
                gl_FragColor = vec4((v ^ v >> 8u ^ v >> 16u ^ v >> 24u) & 255u) / 255.0; }` });
        gl.glUseProgram(shows);
        gl.glRectf(-1, -1, 1, 1);
        gl.glUseProgram(0);
        gl.glDeleteProgram(shows);
        gl.glDeleteFramebuffers([buffer]);
        gl.glBindTexture(GL.TEXTURE_2D, 0);
        gl.glDeleteTextures([texture]);
    };
}

/**
 * A target of four layers or of a cube's faces, all drawn into, with a depth of as many.
 *
 * @param {any} gl @param {'array' | 'cube'} kind
 * @returns {() => void} what shows four of them in the window's quarters
 */
function aimAtLayers(gl, kind){
    const cube = kind === 'cube';
    const target = cube ? GL.TEXTURE_CUBE_MAP : TEX.TEXTURE_2D_ARRAY;
    const own = gl.glGenTextures(1)[0];
    gl.glBindTexture(target, own);
    gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    gl.glTexParameteri(target, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
    for (let face = 0; face < (cube ? 6 : 1); face++)
    {
        cube ? gl.glTexImage2D(GL.TEXTURE_CUBE_MAP_POSITIVE_X + face, 0, GL.RGBA8, SIDE, SIDE, 0,
            GL.RGBA, GL.UNSIGNED_BYTE, null)
            : gl.glTexImage3D(target, 0, GL.RGBA8, SIDE, SIDE, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
                null);
    }
    const [buffer] = gl.glGenFramebuffers(1);
    gl.bindFramebuffer(GL.FRAMEBUFFER, buffer, false);
    gl.glFramebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, own, 0);
    gl.glDisable(GL.DEPTH_TEST);
    gl.glClearColor(0.1, 0.2, 0.3, 1);
    gl.glClear(GL.COLOR_BUFFER_BIT);
    return ()=>{
        gl.bindFramebuffer(GL.FRAMEBUFFER, 0, false);
        gl.glViewport(0, 0, SIDE, SIDE);
        gl.glDisable(GL.SCISSOR_TEST);
        const shows = link(gl, { vertex: 'void main() { gl_Position = gl_Vertex; }',
            fragment: `#version 130
                uniform sampler${cube ? 'Cube' : '2DArray'} of; void main() {
                ivec2 at = ivec2(gl_FragCoord.xy); int n = at.x / 8 + at.y / 8 * 2;
                ivec2 to = (at & 7) * 2; ${cube
        ? `vec2 p = (vec2(to) + 0.5) / 8.0 - 1.0;
                gl_FragColor = texture(of, n == 0 ? vec3(1.0, -p.y, -p.x) : n == 1
                    ? vec3(-1.0, -p.y, p.x) : n == 2 ? vec3(p.x, 1.0, p.y)
                    : vec3(p.x, -1.0, -p.y));`
        : 'gl_FragColor = texelFetch(of, ivec3(to, n), 0);'} }` });
        gl.glUseProgram(shows);
        gl.glRectf(-1, -1, 1, 1);
        gl.glUseProgram(0);
        gl.glDeleteProgram(shows);
        gl.glDeleteFramebuffers([buffer]);
        gl.glBindTexture(target, 0);
        gl.glDeleteTextures([own]);
    };
}

/** Sixteen viewports, a sixteenth of the window each, and what else each has of its own.
 * @param {any} gl @param {{ boxes?: boolean, ranges?: boolean }} of @returns {() => void} */
function manyViewports(gl, { boxes, ranges }){
    const each = (/** @type {(k: number) => number[]} */ made)=>
        Array.from({ length: 16 }, (_, k)=>made(k)).flat();
    gl.glViewportArrayv(0, 16, each(k=>[k % 4 * 4, (k >> 2) * 4, 4, 4]));
    if (boxes)
    {
        gl.glScissorArrayv(0, 16, each(k=>[k % 4 * 4 + 1, (k >> 2) * 4, 2, 3]));
        for (let k = 0; k < 16; k += 2)
        {
            gl.glEnablei(GL.SCISSOR_TEST, k);
        }
    }
    if (ranges)
    {
        gl.glDepthRangeArrayv(0, 16, each(k=>(k & 1 ? [0.9, 0.1] : [0, 0.5])));
        gl.glEnable(GL.DEPTH_TEST);
    }
    return ()=>{
        gl.glViewport(0, 0, SIDE, SIDE);
        gl.glScissor(0, 0, SIDE, SIDE);
        gl.glDisable(GL.SCISSOR_TEST);
        gl.glDepthRange(0, 1);
    };
}

/**
 * A buffer a case's fragments write, as storage and as counters. @param {Side} side
 * @returns {() => void} what shows its words in the window
 */
function bindWritten({ gl, store }){
    const [buffer] = gl.glGenBuffersARB(1);
    gl.glBindBufferARB(SHADER_STORAGE_BUFFER, buffer);
    store(SHADER_STORAGE_BUFFER, Uint8Array.from({ length: 1024 }, (_, k)=>k * 7 % 251));
    // Apart, as WebGPU writes no byte through two bindings.
    gl.glBindBufferRange(SHADER_STORAGE_BUFFER, 0, buffer, 0, 512);
    gl.glBindBufferRange(ATOMIC_COUNTER_BUFFER, 0, buffer, 512, 512);
    gl.glBindBufferRange(GL.UNIFORM_BUFFER, 5, buffer, 512, 512);
    return ()=>{
        const shows = link(gl, { vertex: 'void main() { gl_Position = gl_Vertex; }',
            fragment: `#version 430 compatibility
                layout(std430, binding = 0) readonly buffer Kept { uint word[]; }; void main() {
                uint v = word[int(gl_FragCoord.x) + 16 * int(gl_FragCoord.y)];
                gl_FragColor = vec4((uvec4(v) >> uvec4(0u, 8u, 16u, 24u)) & 255u) / 255.0; }` });
        gl.glDisable(GL.DEPTH_TEST);
        gl.glBindBufferBase(SHADER_STORAGE_BUFFER, 0, buffer);
        gl.glUseProgram(shows);
        gl.glRectf(-1, -1, 1, 1);
        gl.glUseProgram(0);
        gl.glDeleteProgram(shows);
        gl.glBindBufferBase(SHADER_STORAGE_BUFFER, 0, 0);
        gl.glBindBufferBase(ATOMIC_COUNTER_BUFFER, 0, 0);
        gl.glBindBufferBase(GL.UNIFORM_BUFFER, 5, 0);
        gl.glDeleteBuffersARB([buffer]);
    };
}

/**
 * A texture a case's fragments have as an image of unit 1, sampled by a draw before theirs: its
 * storage is made for sampling alone.
 *
 * @param {Side} side @param {ImageCase} of
 * @returns {() => void} what shows the level's layer in the window
 */
function bindImage({ gl, texels }, of){
    const { internal, numbers = '', depth = 0, solid = false, line = false, level = 0,
        layered = false, layer = 0, kept = false, hidden = false } = of;
    const target = line ? depth ? 0x8c18 : 0x0de0 : solid ? GL.TEXTURE_3D
        : depth ? TEX.TEXTURE_2D_ARRAY : GL.TEXTURE_2D;
    const [own] = gl.glGenTextures(1);
    const side = SIDE << level;
    const [format, type] = [numbers ? RGBA_INTEGER : GL.RGBA,
        numbers === 'i' ? GL.BYTE : GL.UNSIGNED_BYTE];
    gl.glActiveTextureARB(GL.TEXTURE0 + 3);
    gl.glBindTexture(target, own);
    gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, level ? GL.NEAREST_MIPMAP_NEAREST
        : GL.NEAREST);
    gl.glTexParameteri(target, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
    gl.glTexParameteri(target, GL.TEXTURE_MAX_LEVEL, level);
    if (kept)
    {
        gl.glTexStorage2D(target, level + 1, internal, side, side);
    }
    for (let k = 0; k <= level; k++)
    {
        const wide = side >> k, deep = solid ? Math.max(1, depth >> k) : depth || 1;
        const high = line ? 1 : wide;
        const given = texels(Uint8Array.from({ length: wide * high * deep * 4 },
            (_, n)=>(n * 7 + k * 40) % 120));
        line && !depth ? gl.glTexImage1D(target, k, internal, wide, 0, format, type, given)
            : line ? gl.glTexImage2D(target, k, internal, wide, depth, 0, format, type, given)
                : depth ? gl.glTexImage3D(target, k, internal, wide, wide, deep, 0, format,
                    type, given)
                    : kept ? gl.glTexSubImage2D(target, k, 0, 0, wide, wide, format, type, given)
                        : gl.glTexImage2D(target, k, internal, wide, wide, 0, format, type, given);
    }
    const shows = link(gl, { vertex: 'void main() { gl_Position = gl_Vertex; }',
        fragment: `#version 130
            uniform ${numbers}sampler${solid ? '3D' : `${line ? 1 : 2}D${depth ? 'Array' : ''}`} of;
            uniform int layer; void main() {
            ${line ? 'int at = int(gl_FragCoord.x)' : 'ivec2 at = ivec2(gl_FragCoord.xy)'};
            gl_FragColor = ${numbers ? 'vec4' : ''}(texelFetch(of, ${depth
    ? `ivec${line ? 2 : 3}(at, layer)` : 'at'}, ${level}))${numbers ? ' / 127.0' : ''}; }` });
    const show = ()=>{
        gl.glDisable(GL.DEPTH_TEST);
        gl.glUseProgram(shows);
        gl.uniform(gl.glGetUniformLocation(shows, 'of'), 1, [3], 'i', 1);
        gl.uniform(gl.glGetUniformLocation(shows, 'layer'), 1, [layer], 'i', 1);
        gl.glRectf(-1, -1, 1, 1);
    };
    const used = gl.glGetIntegerv(GL.CURRENT_PROGRAM)[0];
    show();
    gl.glUseProgram(used);
    gl.glBindImageTexture(1, own, level, layered, layered ? 0 : layer, GL.READ_WRITE, internal);
    gl.glActiveTextureARB(GL.TEXTURE0);
    return ()=>{
        hidden || show();
        gl.glUseProgram(0);
        gl.glDeleteProgram(shows);
        gl.glBindImageTexture(1, 0, 0, false, 0, GL.READ_ONLY, GL.RGBA8);
        gl.glDeleteTextures([own]);
    };
}

/**
 * @typedef {{ internal: number, numbers?: '' | 'i' | 'u', depth?: number, solid?: boolean,
 *     line?: boolean,
 *     level?: number, layered?: boolean, layer?: number, kept?: boolean, hidden?: boolean
 *     }} ImageCase  `kept`: by glTexStorage2D; `hidden`: the case's own colours are looked at;
 *     `layer`: the one bound, or shown where all are
 */

/** @param {any} gl @param {boolean | undefined} points @param {number} corner  an attribute */
function triangles(gl, points, corner){
    gl.glBegin(points ? GL.POINTS : GL.TRIANGLES);
    // A triangle facing away after one that faces.
    for (const [x, y] of [[-0.9, -0.9], [0.9, -0.8], [0.1, 0.9], [-0.9, 0.2], [-0.2, 0.9],
        [-0.8, 0.9]].flatMap((one, k, all)=>(k < 3 ? [one] : [all[8 - k]])))
    {
        gl.glColor4f(x / 2 + 0.5, y / 2 + 0.5, 0.25, 0.75);
        gl.glSecondaryColor3fEXT(y / 2 + 0.5, 0.5, x / 2 + 0.5);
        gl.glNormal3f(x, y, 0.5);
        gl.glFogCoordfEXT(x + 1);
        gl.glMultiTexCoord4fARB(GL.TEXTURE0, x, y, 0.5, 1);
        gl.glMultiTexCoord4fARB(GL.TEXTURE0 + 1, y, x, 0.25, 1);
        corner > 0 && gl.glVertexAttrib4fARB(corner, x / 2 + 0.5, y / 2 + 0.5, 0, 1);
        gl.glVertex4f(x, y, (x + y) / 4, 1);
    }
    gl.glEnd();
}

/** What a program draws of arrays of its own: a place apiece, a tint, two whole numbers. The places
 * go round the window, a triangle of every three. */
const FLOATS = Float32Array.from({ length: 24 * 2 }, (_, k)=>
    Math.sin((k >> 1) * 2.4 + (k & 1) * 1.57) * 0.6);
const TINTS = Uint8Array.from({ length: 24 * 4 }, (_, k)=>k * 53 & 255);
const WHOLES = Int32Array.from({ length: 24 * 2 }, (_, k)=>k * 7 % 5 - 2);
const STRIP = Uint16Array.of(0, 1, 2, 3, 0xffff, 4, 5, 6, 7, 2);

/**
 * Draws of arrays and, of a side that is to (`listed`), by a list called when the arrays it was
 * made from hold something else. @param {Side} side @param {number} program
 * @param {{ what: string, divided?: number, restarts?: boolean, mode?: number, count?: number,
 *     last?: boolean }} of  `last`: a primitive's flat values are its last vertex's
 */
function arraysDrawn({ gl, texels, listed }, program, of){
    const { what, divided = 0, restarts, mode = 4, count = 9, last } = of;
    last && gl.glProvokingVertex(GL.LAST_VERTEX_CONVENTION);
    const ELEMENTS = GL.ELEMENT_ARRAY_BUFFER;
    const made = [FLOATS, TINTS, WHOLES, STRIP].map((values, k)=>{
        const target = k === 3 ? ELEMENTS : GL.ARRAY_BUFFER;
        const [buffer] = gl.glGenBuffersARB(1);
        gl.glBindBufferARB(target, buffer);
        gl.glBufferDataARB(target, values.byteLength, texels(new Uint8Array(values.buffer)),
            GL.STATIC_DRAW);
        return { target, buffer, bytes: values.byteLength };
    });
    // A module's input has its location for a name.
    const places = [['place', '_a0'], ['tinted', '_a3'], ['whole']].map(names=>
        Math.max(...names.map(name=>gl.glGetAttribLocation(program, name))));
    places.forEach((at, k)=>{
        if (at < 0)
        {
            return;
        }
        gl.glBindBufferARB(GL.ARRAY_BUFFER, made[k].buffer);
        k === 2 ? gl.glVertexAttribIPointer(at, 2, GL.INT, 8, 0)
            : gl.glVertexAttribPointerARB(at, k ? 4 : 2, k ? GL.UNSIGNED_BYTE : GL.FLOAT, k, 0, 0);
        gl.glEnableVertexAttribArrayARB(at);
        k === 1 && gl.glVertexAttribDivisor(at, divided);
    });
    restarts && gl.glEnable(GL.PRIMITIVE_RESTART_FIXED_INDEX);
    const short = GL.UNSIGNED_SHORT;
    /** @type {Record<string, () => void>} */
    const ways = {
        mode: ()=>gl.glDrawArrays(mode, 2, count),
        'a mode by indices': ()=>gl.glDrawElements(mode, count, short, 0),
        'instances of a mode': ()=>gl.glDrawArraysInstanced(mode, 2, count, 3),
        range: ()=>gl.glDrawArrays(GL.TRIANGLES, 3, 9),
        instances: ()=>gl.glDrawArraysInstanced(GL.TRIANGLES, 3, 6, 5),
        'based instances': ()=>gl.glDrawArraysInstancedBaseInstance(GL.TRIANGLES, 0, 6, 4, 2),
        indices: ()=>gl.glDrawElements(GL.TRIANGLE_STRIP, restarts ? 10 : 4, short, 0),
        'moved indices': ()=>gl.glDrawElementsBaseVertex(GL.TRIANGLES, 3, short, 2, 9),
        'instances of indices': ()=>gl.glDrawElementsInstancedBaseVertexBaseInstance(
            GL.TRIANGLE_STRIP, 10, short, 0, 3, 4, 1),
    };
    listed && gl.glNewList(77, GL.COMPILE);
    const counted = gl.glGetUniformLocation(program, 'counted');
    counted < 0 || gl.uniform(counted, 1, [3, 1], 'u', 2);
    ways[what]();
    if (listed)
    {
        gl.glEndList();
        counted < 0 || gl.uniform(counted, 1, [0, 0], 'u', 2);
        for (const { target, buffer, bytes } of made)
        {
            gl.glBindBufferARB(target, buffer);
            gl.glBufferDataARB(target, bytes, texels(new Uint8Array(bytes)), GL.STATIC_DRAW);
        }
        places.forEach(at=>at < 0 || gl.glDisableVertexAttribArrayARB(at));
        gl.glDisable(GL.PRIMITIVE_RESTART_FIXED_INDEX);
        gl.glCallList(77);
        gl.glDeleteLists(77, 1);
    }
    places.forEach(at=>{
        if (at >= 0)
        {
            gl.glDisableVertexAttribArrayARB(at);
            gl.glVertexAttribDivisor(at, 0);
        }
    });
    gl.glDisable(GL.PRIMITIVE_RESTART_FIXED_INDEX);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, 0);
    gl.glBindBufferARB(ELEMENTS, 0);
    gl.glDeleteBuffersARB(made.map(({ buffer })=>buffer));
}

/**
 * A draw whose vertices are kept, and the window drawn by another program from what was: a place
 * of four floats and a colour of three. @param {Side} side @param {any} c
 */
function capturedDrawn({ gl, texels, listed }, { captured }){
    const { mode, count, stride, apart, indexed, times = 1, room, last, seen, recalled } = captured;
    const TARGET = GL.TRANSFORM_FEEDBACK_BUFFER;
    const first = [...gl.glGenBuffersARB(apart ? 4 : 3)];
    /** @param {number} target @param {number} buffer @param {any} values */
    const given = (target, buffer, values)=>{
        gl.glBindBufferARB(target, buffer);
        gl.glBufferDataARB(target, values.byteLength, texels(new Uint8Array(values.buffer)),
            GL.STATIC_DRAW);
    };
    given(GL.ARRAY_BUFFER, first[0], FLOATS);
    given(GL.ELEMENT_ARRAY_BUFFER, first[1], STRIP);
    const into = first.slice(2);
    // What is skipped keeps this, which as a place is the window's middle.
    for (const buffer of into)
    {
        given(GL.ARRAY_BUFFER, buffer, new Float32Array(1024).fill(0.25));
    }
    into.forEach((buffer, k)=>gl.glBindBufferRange(TARGET, k, buffer, 32, room ?? 2048));
    gl.glBindBufferARB(GL.ARRAY_BUFFER, first[0]);
    gl.glVertexAttribPointerARB(0, 2, GL.FLOAT, 0, 0, 0);
    gl.glEnableVertexAttribArrayARB(0);
    gl.glProvokingVertex(last ? GL.LAST_VERTEX_CONVENTION : GL.FIRST_VERTEX_CONVENTION);
    gl.glShadeModel(last ? GL.FLAT : GL.SMOOTH);
    if (captured.direct)
    {
        gl.glDisable(GL.DEPTH_TEST);
        gl.glDrawArraysInstanced(mode, 2, count, times);
        gl.glDrawArrays(mode, 9, count);
        gl.glDisableVertexAttribArrayARB(0);
        gl.glDeleteBuffersARB(first);
        return;
    }
    seen || gl.glEnable(GL.RASTERIZER_DISCARD);
    const made = captured.made ?? (mode === GL.POINTS ? GL.POINTS
        : mode <= GL.LINE_STRIP ? GL.LINES : GL.TRIANGLES);
    gl.glBeginTransformFeedback(made);
    indexed ? gl.glDrawElements(mode, count, GL.UNSIGNED_SHORT, 0)
        : gl.glDrawArraysInstanced(mode, 2, count, times);
    // Another after it, past what the first left.
    gl.glDrawArrays(mode, 9, count);
    gl.glEndTransformFeedback();
    if (captured.again)
    {
        // What was kept goes through the same program into the array it came from first.
        gl.glBindBufferBase(TARGET, 0, first[0]);
        given(GL.ARRAY_BUFFER, first[0], new Float32Array(1024));
        gl.glBindBufferRange(TARGET, 0, first[0], 32, 2048);
        gl.glBindBufferARB(GL.ARRAY_BUFFER, into[0]);
        gl.glVertexAttribPointerARB(0, 2, GL.FLOAT, 0, stride, 32);
        gl.glVertexAttribPointerARB(3, 1, GL.FLOAT, 0, stride, 32 + 24);
        gl.glEnableVertexAttribArrayARB(3);
        gl.glBeginTransformFeedback(made);
        recalled === undefined ? gl.glDrawArrays(made, 0, 18)
            : listed === undefined ? gl.glDrawArraysInstanced(made, 0, captured.has, times)
                : gl.drawTransformFeedback(made, 0, 0, times);
        gl.glEndTransformFeedback();
        gl.glDisableVertexAttribArrayARB(3);
        into[0] = first[0];
    }
    gl.glDisable(GL.RASTERIZER_DISCARD);
    into.forEach((/** @type {any} */ _, /** @type {number} */ k)=>gl.glBindBufferBase(TARGET, k, 0));
    const shows = link(gl, { vertex: `#version 330
            layout(location = 0) in vec4 place; layout(location = 1) in vec3 tint; out vec3 seen;
            void main() { gl_Position = place; seen = tint; }`,
    fragment: `#version 330
            in vec3 seen; out vec4 shown; void main() { shown = vec4(seen, 1.0); }` });
    gl.glUseProgram(shows);
    gl.glShadeModel(GL.SMOOTH);
    gl.glDisable(GL.DEPTH_TEST);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, into[0]);
    gl.glVertexAttribPointerARB(0, 4, GL.FLOAT, 0, stride, 32);
    apart && gl.glBindBufferARB(GL.ARRAY_BUFFER, into[1]);
    gl.glVertexAttribPointerARB(1, 3, GL.FLOAT, 0, apart ? 12 : stride,
        apart ? 32 : 20 + stride);
    gl.glEnableVertexAttribArrayARB(1);
    recalled === undefined ? gl.glDrawArrays(made, 0, 48)
        : gl.drawTransformFeedback(recalled, 0, 0, 1);
    gl.glDisableVertexAttribArrayARB(0);
    gl.glDisableVertexAttribArrayARB(1);
    gl.glUseProgram(0);
    gl.glDeleteProgram(shows);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, 0);
    gl.glBindBufferARB(GL.ELEMENT_ARRAY_BUFFER, 0);
    gl.glDeleteBuffersARB(first);
}

/** A case's pixels, RGBA from the bottom row. @param {Side} side @param {any} asked */
async function drawn(side, asked){
    const { gl } = side;
    const c = asked.direct && !side.listed ? { ...asked, fragment: asked.direct,
        captured: asked.captured && { ...asked.captured, names: [], direct: true } } : asked;
    gl.glUseProgram(0);
    const program = link(gl, c);
    if (program === null)
    {
        return { linked: false, pixels: null };
    }
    gl.glUseProgram(program);
    fill(gl, c, program);
    const unbind = c.texture ? bindOwn(side, c.texture)
        : c.samples ? bindSamples(side, c.samples)
            : c.blocks ? bindBlocks(side, program, c.blocks)
                : c.store ? bindStore(side, c.store) : c.rows ? bindRows(side, c.rows)
                    : c.depths ? bindDepths(side, c.depths) : null;
    const on = (/** @type {number} */ what, /** @type {any} */ yes)=>
        (yes ? gl.glEnable(what) : gl.glDisable(what));
    on(GL.VERTEX_PROGRAM_TWO_SIDE_ARB, c.twoSide);
    on(GL.VERTEX_PROGRAM_POINT_SIZE_ARB, c.points);
    on(GL.CLIP_PLANE0 + 1, c.clipped);
    on(GL.FOG, c.fog);
    gl.glShadeModel(c.flat ? GL.FLAT : GL.SMOOTH);
    // By the last, as is the default, the JavaScript takes the first of what glBegin draws.
    gl.glProvokingVertex(GL.FIRST_VERTEX_CONVENTION);
    gl.glMatrixMode(GL.TEXTURE);
    // The fixed vertices' coordinates go through it: the JavaScript has only switched-on units' do.
    gl.glLoadMatrixf(c.vertex ? TEXTURED : IDENTITY);
    gl.glClearColor(0.25, 0.5, 0.75, 0.5);
    gl.glEnable(GL.DEPTH_TEST);
    gl.glDepthFunc(GL.LEQUAL);
    gl.glClear(GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT);
    const image = c.image ? bindImage(side, c.image) : null;
    const show = c.layers ? aimAtLayers(gl, c.layers)
        : c.target ? aimAt(gl, c.target) : c.written ? bindWritten(side) : image;
    const { takes, culled, outer = [1, 1, 1, 1], inner = [1, 1] } = c.patches ?? {};
    if (takes)
    {
        gl.glPatchParameteri(0x8e72, takes);
        gl.glPatchParameterfv(0x8e73, inner);
        gl.glPatchParameterfv(0x8e74, outer);
    }
    on(GL.CULL_FACE, culled);
    const unsplit = c.viewports && manyViewports(gl, c.viewports);
    const corner = gl.glGetAttribLocation(program, 'corner');
    const listed = c.listed && side.listed;
    // What the draws make and what is captured of it, as the program's queries are told.
    const counted = (c.captured || c.geometry || c.evaluation) && !c.byList;
    const queries = counted ? [...gl.glGenQueries(2)] : [];
    queries.forEach((/** @type {number} */ id, k)=>gl.glBeginQuery(0x8c87 + k, id));
    listed && gl.glNewList(78, GL.COMPILE);
    // A draw through a geometry shader is by a list where the case is of one.
    const how = (c.geometry || c.evaluation) && !c.byList ? { ...side, listed: false } : side;
    c.compute ? gl.glDispatchCompute(4, 4, 1)
        : c.expected ? gl.glRectf(-1, -1, 1, 1) : c.arrays ? arraysDrawn(how, program, c.arrays)
            : c.captured ? capturedDrawn(side, c) : triangles(gl, c.points, corner);
    if (listed)
    {
        gl.glEndList();
        corner > 0 && gl.glVertexAttrib4fARB(corner, 0, 0, 0, 0);
        gl.glCallList(78);
        gl.glDeleteLists(78, 1);
    }
    queries.forEach((/** @type {number} */ _, k)=>gl.glEndQuery(0x8c87 + k));
    unsplit?.();
    show?.();
    const pixels = [...await gl.glReadPixels(0, 0, SIDE, SIDE, GL.RGBA, GL.UNSIGNED_BYTE)];
    unbind?.();
    gl.glUseProgram(0);
    gl.glDeleteProgram(program);
    /** @type {number[]} */
    const primitives = [];
    for (const id of queries)
    {
        primitives.push(Number(await gl.glGetQueryObject(id, 0x8866)));
    }
    counted && gl.glDeleteQueries(queries);
    return { linked: true, pixels, primitives: primitives.join() };
}

/**
 * @param {any} gpu  a GPUDevice
 * @param {any[]} cases
 * @returns {Promise<{ results: any[], named: Record<string, number> }>}
 */
export async function drawBoth(gpu, cases){
    const module = await WebAssembly.compileStreaming(
        fetch('/src/layers/graphics/opengl-core/live/renderer.wasm'));
    /** @type {string[][]} */
    const said = [[], []];
    const names = namesHeld(gpu);
    const sides = [inJavaScript(gpu, said[0]), inRust(gpu, module, said[1])];
    sides.forEach(side=>{
        setUp(side);
        if (side.gl.glGetError() !== 0)
        {
            throw new Error('the scene was not set up');
        }
    });
    const results = [];
    for (const c of cases)
    {
        /** @type {any[]} */
        const answers = [null, null];
        // What the Rust says it does not draw is not asked of the JavaScript, whose own way of it
        // may take the page's device.
        for (const k of [1, 0])
        {
            if (answers[1]?.said.length > 0 || (k === 0 && (c.expected || c.alone)))
            {
                break;
            }
            const { gl } = sides[k];
            gpu.pushErrorScope('validation');
            const silent = `${c.name}: nothing came back of ${k ? 'Rust' : 'JavaScript'}`;
            const answer = await Promise.race([drawn(sides[k], c),
                new Promise((_, no)=>setTimeout(()=>no(new Error(silent)), 20000))]);
            const refused = await gpu.popErrorScope();
            answers[k] = { ...answer, error: gl.glGetError(), said: said[k].splice(0),
                refused: refused?.message ?? null };
        }
        results.push(answers);
    }
    sides.forEach(({ close })=>close());
    names.held();
    return { results, named: names.counts };
}
