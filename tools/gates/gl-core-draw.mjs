/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Two paths from identical ring bytes to a WebGPU texture. */
import { createGlContext } from '/src/layers/graphics/opengl/context.js';
import { GL_COMMANDS } from '/src/layers/graphics/opengl/commands.js';
import { createGpuRenderer } from '/src/layers/graphics/opengl/gpu.js';
import { GL } from '/src/layers/graphics/opengl/constants.js';
import { glRun } from '/src/layers/graphics/opengl/run.fixture.js';
import { createBackend } from '/src/layers/graphics/webgpu/backend.js';
import { deviceRooms } from '/src/layers/graphics/device-rooms.fixture.js';
import { portOver } from '/src/layers/memory/pointers.fixture.js';
import { createPlayer, GPU, WIDTH } from '/src/layers/graphics/opengl-core/commands.js';
import { makeOne } from '/src/layers/graphics/opengl/allocation-control.fixture.js';

const SIDE = 64;
const REGION = 128 << 10;
const INPUT = 1024;
const OUTPUT = INPUT + REGION;
const DATA = OUTPUT + REGION;
const SIZE = DATA + 4096;
const PIXELS = SIDE * SIDE * 4;
const TRIANGLE = [-0.8, -0.8, 0, 0, 0.8, -0.8, 1, 0, 0, 0.8, 0.5, 1];
const TEXELS = [0xff0000ff, 0xff00ff00, 0xffff0000, 0xffffffff];

/** @param {any} device @param {Uint8Array} data */
function current(device, data){
    const { scratches, holds, texelCache } = deviceRooms();
    const backend = createBackend(/** @type {any} */ ({ scratches, device, queue: device.queue,
        presentTo: ()=>{} }));
    const faults = /** @type {string[]} */ ([]);
    const divergence = (/** @type {string} */ reason)=>faults.push(reason);
    const renderer = createGpuRenderer(/** @type {any} */ ({ backend, texelCache, divergence,
        createSampler: (/** @type {any} */ d)=>device.createSampler(d) }));
    const gl = /** @type {any} */ (createGlContext(/** @type {any} */ ({ run: glRun, holds,
        gpu: renderer, memory: { guest: portOver(data) }, divergence })));
    gl.attach({ width: SIDE, height: SIDE, doubleBuffered: true, depthBits: 24, stencilBits: 8 });
    gl.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 48, 64, GL.STATIC_DRAW);
    gl.glEnableClientState(GL.VERTEX_ARRAY);
    gl.glEnableClientState(GL.TEXTURE_COORD_ARRAY);
    gl.glVertexPointer(2, GL.FLOAT, 16, 0);
    gl.glTexCoordPointer(2, GL.FLOAT, 16, 8);
    gl.glBindTexture(GL.TEXTURE_2D, 1);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 2, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, 128);
    gl.glEnable(GL.TEXTURE_2D);
    return { gl, renderer, faults };
}

const shader = `
struct Vertex { @builtin(position) pos: vec4f, @location(0) uv: vec2f }
@vertex fn vertex(@location(0) pos: vec2f, @location(1) uv: vec2f) -> Vertex {
    return Vertex(vec4f(pos, 0.5, 1.0), uv);
}
@group(0) @binding(0) var tex: texture_2d<f32>;
@fragment fn fragment(in: Vertex) -> @location(0) vec4f {
    return textureLoad(tex, vec2i(in.uv * vec2f(textureDimensions(tex))), 0);
}`;

/** @param {any} device @param {Uint8Array} data */
async function prepare(device, data){
    const objects = /** @type {any[]} */ (Array(512).fill(null));
    const size = [SIDE, SIDE];
    const descriptors = /** @type {any[]} */ ([
        { size: 48, usage: 0x28 }, { size: [2, 2], format: 'rgba8unorm', usage: 6 },
        { size, format: 'rgba8unorm', usage: 17 },
        { size, format: 'depth24plus-stencil8', usage: 16 },
        { size: PIXELS, usage: 9 },
    ]);
    const targets = /** @type {any[]} */ ([]);
    const passes = /** @type {any[]} */ ([]);
    const readbacks = /** @type {any[]} */ ([]);
    const plan = { objects, descriptors, targets, passes, readbacks,
        layouts: [{ offset: 128, bytesPerRow: 8 }], sizes: [[2, 2], size] };
    const play = createPlayer(device, plan, data);
    /** @param {number[]} ops */
    const setup = ops=>play(new Uint32Array(ops), ops.length);
    setup([GPU.BUFFER, 1, 0, GPU.TEXTURE, 3, 1, GPU.TEXTURE, 4, 2,
        GPU.TEXTURE, 5, 3, GPU.BUFFER, 6, 4]);
    targets.push({ texture: objects[3] }, { texture: objects[4] });
    readbacks.push({ buffer: objects[6], bytesPerRow: SIDE * 4 });
    passes.push({ colorAttachments: [{ view: objects[4].createView(), loadOp: 'clear',
        clearValue: [0, 0, 0, 0], storeOp: 'store' }],
    depthStencilAttachment: { view: objects[5].createView(), depthLoadOp: 'clear',
        depthClearValue: 1, depthStoreOp: 'store', stencilLoadOp: 'clear',
        stencilClearValue: 0, stencilStoreOp: 'store' } });
    const group = device.createBindGroupLayout({ entries: [
        { binding: 0, visibility: 2, texture: {} }] });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [group] });
    descriptors[5] = { layout: group,
        entries: [{ binding: 0, resource: objects[3].createView() }] };
    setup([GPU.WRITE, 1, 0, 64, 48, GPU.TEXELS, 0, 0, 0, GPU.BIND, 2, 5]);
    const module = device.createShaderModule({ code: shader });
    const compares = ['never', 'less', 'equal', 'less-equal', 'greater', 'not-equal',
        'greater-equal', 'always'];
    /** Resolve cold combinations before the timed runs. @param {Uint32Array} list
     * @param {number} count */
    async function ready(list, count){
        for (let i = 0; i < count; i += WIDTH[list[i]])
        {
            if (!WIDTH[list[i]])
            {
                throw new Error('bad frame opcode ' + list[i]);
            }
            const id = list[i + 1];
            if (list[i] !== GPU.PIPELINE || objects[id])
            {
                continue;
            }
            const face = { compare: compares[(id >> 4) & 7],
                passOp: id & 128 ? 'replace' : 'keep' };
            descriptors[id] = { layout, vertex: { module, buffers: [{ arrayStride: 16,
                attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' },
                    { shaderLocation: 1, offset: 8, format: 'float32x2' }] }] },
            fragment: { module, targets: [{ format: 'rgba8unorm' }] },
            depthStencil: { format: 'depth24plus-stencil8', stencilFront: face,
                stencilBack: face, depthWriteEnabled: !!(id & 15),
                depthCompare: compares[(id & 15) - 1] ?? 'always' } };
            setup([GPU.COMPILE, id, id]);
            objects[id] = await objects[id];
        }
    }
    /** @param {Uint32Array} list @param {number} count */
    async function pixels(list, count){
        await ready(list, count);
        list.set([GPU.READ, 1, 0, 1, GPU.SUBMIT], count - 1);
        play(list, count + 4);
        const buffer = objects[6];
        await buffer.mapAsync(1);
        const source = new Uint8Array(buffer.getMappedRange());
        const answer = new Uint8Array(PIXELS);
        for (let i = 0; i < PIXELS; i++)
        {
            answer[i] = source[i ^ (SIDE - 1) * SIDE * 4];
        }
        buffer.unmap();
        return answer;
    }
    return { play, pixels, plan };
}

/** @param {any} device */
export async function buildProbe(device){
    const base = glRun.place(SIZE);
    const memory = glRun.memory;
    const state = new Uint32Array(memory.buffer, base, 256);
    state.fill(0);
    state.set([0, 0, GL.LESS, GL.ALWAYS, 0, GL.KEEP, 0, 0, SIDE, SIDE, SIDE, SIDE]);
    const ring = new Uint32Array(memory.buffer, base + INPUT, REGION / 4);
    const list = new Uint32Array(memory.buffer, base + OUTPUT, REGION / 4);
    const data = new Uint8Array(memory.buffer, base + DATA, 4096);
    new Float32Array(memory.buffer, base + DATA + 64, 12).set(TRIANGLE);
    new Uint32Array(memory.buffer, base + DATA + 128, 4).set(TEXELS);
    const { instance } = await WebAssembly.instantiateStreaming(
        fetch('/src/layers/graphics/opengl-core/gl.wasm'), { env: { memory } });
    const lower = /** @type {Function} */ (instance.exports.lower);
    const a = current(device, data);
    const b = await prepare(device, data);
    let used = 0;
    let calls = 0;
    const records = new Uint8Array(memory.buffer, base + INPUT, 0);
    const pieces = { records, base: 0, cuts: new Uint32Array(2), marks: new Uint8Array(1),
        cutsAt: 0, marksAt: 0, count: 1 };
    /** @param {string} name @param {number[]} args */
    function record(name, ...args){
        // Those a program does not give - a draw's vertices, which the guest may carry - are 0.
        for (const { args: most } = GL_COMMANDS.COMMANDS[name]; args.length < most;)
        {
            args.push(0);
        }
        ring[used++] = GL_COMMANDS.commandSlot(name);
        ring[used++] = 8 + args.length * 4;
        ring.set(args, used);
        used += args.length;
        calls++;
    }
    function seal(){
        pieces.records = new Uint8Array(memory.buffer, base + INPUT, used * 4);
        pieces.cuts[1] = used * 4;
    }
    function runA(){
        if (a.gl.commands(pieces, null) !== calls)
        {
            throw new Error('incomplete GL ring');
        }
    }
    function runB(){
        const count = lower(base, base + INPUT, used, base + OUTPUT, REGION / 4);
        if (count < 0)
        {
            throw new Error('rejected ring ' + count + ' ' + ring.slice(0, used));
        }
        return count;
    }

    /** @param {number} draws @param {number} scene */
    function frame(draws, scene){
        used = calls = 0;
        record('glDisable', GL.SCISSOR_TEST);
        record('glClear', GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT | GL.STENCIL_BUFFER_BIT);
        record('glEnable', GL.STENCIL_TEST);
        record('glDepthFunc', GL.LESS);
        record('glStencilFunc', GL.ALWAYS, 1, 255);
        record('glStencilOp', GL.KEEP, GL.KEEP, GL.REPLACE);
        record('glDisable', GL.DEPTH_TEST);
        for (let k = 0; k < draws; k++)
        {
            if (scene === 1)
            {
                record('glEnable', GL.SCISSOR_TEST);
                record('glScissor', -5, 11, 32, 29);
            }
            if (scene === 2 || scene === 3)
            {
                record('glStencilFunc', GL.EQUAL, scene - 2, 255);
            }
            if (scene === 4)
            {
                record('glEnable', GL.DEPTH_TEST);
                record('glDepthFunc', GL.GREATER);
            }
            if (scene === 5)
            {
                record('glEnable', GL.SCISSOR_TEST);
                record('glScissor', k * 11 % 48, k * 7 % 48, 16, 16);
                record('glStencilFunc', GL.ALWAYS, k & 255, 255);
                record(k % 2 ? 'glEnable' : 'glDisable', GL.DEPTH_TEST);
            }
            record('glDrawArrays', GL.TRIANGLES, 0, 3);
        }
        seal();
    }
    /** @param {number} seed */
    function examine(seed){
        used = calls = 0;
        let x = seed;
        const random = ()=>(x = (Math.imul(x, 1664525) + 1013904223) >>> 0) >>> 8;
        const caps = [GL.SCISSOR_TEST, GL.STENCIL_TEST, GL.DEPTH_TEST];
        for (const cap of caps)
        {
            record('glDisable', cap);
        }
        record('glScissor', 0, 0, SIDE, SIDE);
        record('glDepthFunc', GL.LESS);
        record('glStencilFunc', GL.ALWAYS, 0, 255);
        record('glStencilOp', GL.KEEP, GL.KEEP, GL.KEEP);
        for (let i = 0; i < 16; i++)
        {
            switch (random() % 6)
            {
                case 0:
                    record(random() & 1 ? 'glEnable' : 'glDisable', caps[random() % 3]);
                    break;
                case 1:
                    record('glDepthFunc', GL.NEVER + random() % 10);
                    break;
                case 2:
                    record('glStencilFunc', GL.NEVER + random() % 8, random() % 256, 255);
                    break;
                case 3:
                    record('glStencilOp', GL.KEEP, GL.KEEP, random() & 1 ? GL.KEEP : GL.REPLACE);
                    break;
                case 4:
                    record('glScissor', random() % 100 - 30, random() % 80, random() % 64 - 8, 24);
                    break;
                case 5:
                    record('glDrawArrays', GL.TRIANGLES, 0, -1);
            }
        }
        seal();
        runA();
        runB();
        const get = (/** @type {number} */ p)=>a.gl.glGetIntegerv(p);
        const actual = [a.gl.glGetError(), (a.gl.glIsEnabled(GL.DEPTH_TEST) ? 1 : 0)
            | (a.gl.glIsEnabled(GL.STENCIL_TEST) ? 2 : 0)
            | (a.gl.glIsEnabled(GL.SCISSOR_TEST) ? 4 : 0), ...get(GL.DEPTH_FUNC),
        ...get(GL.STENCIL_FUNC), ...get(GL.STENCIL_REF), ...get(GL.STENCIL_PASS_DEPTH_PASS),
        ...get(GL.SCISSOR_BOX)];
        if (actual.length !== 10 || actual.some((v, i)=>(v >>> 0) !== state[i]))
        {
            throw new Error('seed ' + seed + ' A ' + actual + ' B ' + state.slice(0, 10));
        }
        state[0] = 0;
        return actual[0];
    }
    /** @param {number} draws @param {number} scene */
    async function check(draws, scene){
        frame(draws, scene);
        runA();
        const pixels = await a.gl.glReadPixels(0, 0, SIDE, SIDE, GL.RGBA, GL.UNSIGNED_BYTE);
        const count = runB();
        if (scene === 0)
        {
            // Independently written golden list. Exercises the player even if Rust regresses.
            const manual = new Uint32Array([GPU.BEGIN, 0, GPU.VERTEX, 0, 1, 0, GPU.GROUP, 0, 2,
                GPU.PIPELINE, 496, GPU.STENCIL, 1, GPU.SCISSOR, 0, 0, SIDE, SIDE,
                GPU.DRAW, 3, 0, GPU.END, GPU.SUBMIT, 0, 0, 0, 0]);
            const hand = await b.pixels(manual, manual.length - 4);
            if (hand.some((v, i)=>v !== pixels[i]))
            {
                throw new Error('handwritten list differs');
            }
        }
        const rust = await b.pixels(list, count);
        let different = 0;
        let lit = 0;
        let first = -1;
        const colours = new Set();
        for (let i = 0; i < PIXELS; i += 4)
        {
            if (pixels[i + 3])
            {
                lit++;
                colours.add(pixels[i] + 256 * pixels[i+1] + 65536 * pixels[i+2]);
            }
            if (pixels[i] !== rust[i] || pixels[i+1] !== rust[i+1]
                || pixels[i+2] !== rust[i+2] || pixels[i+3] !== rust[i+3])
            {
                different++;
                if (first < 0)
                {
                    first = i;
                }
            }
        }
        const error = a.gl.glGetError();
        if (different || state[0] || error || a.faults.length || pixels.length !== PIXELS
            || (scene === 0 && colours.size !== 4)
            || ((scene === 3 || scene === 4) !== (lit === 0)))
        {
            throw new Error(JSON.stringify({ scene, different, first, lit, colours: colours.size,
                a: [...pixels.slice(first, first + 4)], b: [...rust.slice(first, first + 4)],
                error, rust: state[0], faults: a.faults.slice(0, 3) }));
        }
        return { scene, draws, calls, words: count, different, lit, colours: colours.size };
    }
    /** @param {boolean} rust @param {number} frames */
    async function render(rust, frames){
        const start = performance.now();
        for (let i = 0; i < frames; i++)
        {
            if (rust)
            {
                b.play(list, runB());
            }
            else
            {
                runA();
                a.renderer.present(a.gl);
                await a.renderer.settled();
            }
        }
        const sent = performance.now();
        await device.queue.onSubmittedWorkDone();
        const end = performance.now();
        if (a.gl.glGetError() || state[0] || a.faults.length)
        {
            throw new Error('frame error ' + a.faults.slice(0, 3));
        }
        return { submitted: sent - start, completed: end - start };
    }
    function control(){
        const holder = { made: null };
        const keep = [];
        for (let k = 0; k < 2048; k++)
        {
            makeOne(holder, k);
            keep.push(holder.made);
        }
        return keep.length;
    }
    // Identical loop, with every WebGPU return value pre-existing. No driver wrappers.
    let seen = 0;
    const pass = { setVertexBuffer(){}, setBindGroup(){}, setPipeline(){}, setScissorRect(){},
        setStencilReference(){}, draw(){ seen++; }, end(){} };
    const encoder = { beginRenderPass: ()=>pass, finish: ()=>pass };
    const still = createPlayer({ createCommandEncoder: ()=>encoder, queue: { submit(){} } },
        b.plan, data);
    /** @param {number} frames */
    function isolated(frames){
        seen = 0;
        for (let i = 0; i < frames; i++)
        {
            still(list, runB());
        }
        return seen;
    }
    return { check, examine, render, control, isolated };
}

/** A separate pair of contexts for selected, unmodified records of a local capture.
 * No drawing: the omitted commands, resources and initial state do not belong to this test. */
export async function projection(){
    const memory = glRun.memory;
    const base = glRun.place(INPUT);
    const state = new Uint32Array(memory.buffer, base, 256);
    state.fill(0);
    state.set([0, 0, GL.LESS, GL.ALWAYS, 0, GL.KEEP, 0, 0, SIDE, SIDE, SIDE, SIDE, GL.TEXTURE0]);
    const { instance } = await WebAssembly.instantiateStreaming(
        fetch('/src/layers/graphics/opengl-core/gl.wasm'), { env: { memory } });
    const lower = /** @type {Function} */ (instance.exports.lower);
    const { holds } = deviceRooms();
    const gl = /** @type {any} */ (createGlContext(/** @type {any} */ ({ run: glRun,
        holds, memory: { guest: portOver(new Uint8Array(4096)) } })));
    gl.attach({ width: SIDE, height: SIDE, doubleBuffered: true, depthBits: 24, stencilBits: 8 });
    const batches = /** @type {any[]} */ ([]);
    let checked = 0;
    let usedUnits = 0;
    let usedArrays = 0;
    let vertex = false;
    const slot = (/** @type {string} */ name)=>GL_COMMANDS.commandSlot(name);
    const active = slot('glActiveTextureARB');
    const attrib = slot('glVertexAttribPointerARB');
    const pointer = slot('glVertexPointer');
    const texture = slot('glBindTexture');
    let unitIndex = 0;
    /** @param {number} index @param {number} actual */
    function equal(index, actual){
        if (typeof actual !== 'number' || (actual >>> 0) !== state[index])
        {
            throw new Error('batch ' + batches.length + ' state ' + index + ' A ' + actual
                + ' B ' + state[index]);
        }
        checked++;
    }
    function compare(){
        const get = (/** @type {number} */ p)=>gl.glGetIntegerv(p)[0];
        equal(0, gl.glGetError());
        equal(2, get(GL.DEPTH_FUNC));
        const box = gl.glGetIntegerv(GL.SCISSOR_BOX);
        for (let k = 0; k < 4; k++)
        {
            equal(6 + k, box[k]);
        }
        equal(12, get(GL.ACTIVE_TEXTURE));
        equal(13, get(GL.ARRAY_BUFFER_BINDING));
        equal(14, get(GL.ELEMENT_ARRAY_BUFFER_BINDING));
        if (vertex)
        {
            equal(16, get(GL.VERTEX_ARRAY_SIZE));
            equal(17, get(GL.VERTEX_ARRAY_TYPE));
            equal(18, get(GL.VERTEX_ARRAY_STRIDE));
            equal(19, gl.glGetPointerv(GL.VERTEX_ARRAY_POINTER)[0]);
            equal(20, get(GL.VERTEX_ARRAY_BUFFER_BINDING));
        }
        for (let i = 0; i < 16; i++)
        {
            const unit = 32 + 2 * i;
            if (usedUnits & (1 << i))
            {
                gl.glActiveTextureARB(GL.TEXTURE0 + i);
                equal(unit, get(GL.TEXTURE_BINDING_2D));
                equal(unit + 1, get(GL.TEXTURE_BINDING_CUBE_MAP));
            }
            const at = 64 + 8 * i;
            if (usedArrays & (1 << i))
            {
                const attr = (/** @type {number} */ p)=>gl.glGetVertexAttribfvARB(i, p)[0];
                equal(at, attr(GL.VERTEX_ATTRIB_ARRAY_SIZE_ARB));
                equal(at + 1, attr(GL.VERTEX_ATTRIB_ARRAY_TYPE_ARB));
                equal(at + 2, attr(GL.VERTEX_ATTRIB_ARRAY_STRIDE_ARB));
                equal(at + 3, gl.glGetVertexAttribPointervARB(i,
                    GL.VERTEX_ATTRIB_ARRAY_POINTER_ARB)[0]);
                equal(at + 4, attr(GL.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING));
                equal(at + 5, attr(GL.VERTEX_ATTRIB_ARRAY_NORMALIZED_ARB));
            }
        }
        gl.glActiveTextureARB(state[12]);
        if (gl.glGetError())
        {
            throw new Error('state query failed');
        }
    }
    /** @param {any} batch */
    function runA(batch){
        if (gl.commands(batch, null) !== batch.calls)
        {
            throw new Error('incomplete state replay');
        }
    }
    /** @param {any} batch */
    function runB(batch){
        const result = lower(base, batch.at, batch.words, batch.at, 0);
        if (result !== 0)
        {
            throw new Error('unexpected state replay result ' + result);
        }
    }
    /** @param {number[]} words @param {number} calls */
    function accept(words, calls){
        // Decide what to query from the input, independently of the Rust output.
        for (let i = 0; i < words.length; i += words[i + 1] / 4)
        {
            const op = words[i];
            if (op === active)
            {
                unitIndex = words[i + 2] - GL.TEXTURE0;
            }
            if (op === texture)
            {
                usedUnits |= 1 << unitIndex;
            }
            if (op === attrib)
            {
                usedArrays |= 1 << words[i + 2];
            }
            vertex ||= op === pointer;
        }
        const size = words.length * 4;
        const at = glRun.place(size);
        new Uint32Array(memory.buffer, at, words.length).set(words);
        const batch = { records: new Uint8Array(memory.buffer, at, size), at, calls,
            words: words.length, base: 0, cuts: new Uint32Array([0, size]),
            marks: new Uint8Array(1),
            cutsAt: 0, marksAt: 0, count: 1 };
        batches.push(batch);
        runA(batch);
        runB(batch);
        compare();
    }
    /** @param {boolean} rust */
    function replay(rust){
        const run = rust ? runB : runA;
        const start = performance.now();
        for (let k = 0; k < batches.length; k++)
        {
            run(batches[k]);
        }
        return performance.now() - start;
    }
    function measure(){
        const js = [];
        const rust = [];
        for (let i = 0; i < 8; i++)
        {
            const first = replay(!!(i % 2));
            const second = replay(!(i % 2));
            compare();
            if (i >= 2)
            {
                js.push(i % 2 ? second : first);
                rust.push(i % 2 ? first : second);
            }
        }
        return { js, rust, checked, batches: batches.length };
    }
    return { accept, measure };
}
