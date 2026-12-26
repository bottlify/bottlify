/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate for letting a buffer object's copy on the device go once no draw has read it for long
 * (`gpu.js` `BUFFER_FRAMES`): seeded programs of buffers given, written in part, orphaned, mapped,
 * drawn from as vertices and as indices, deleted and left alone for frames, with copies that go
 * after three frames against ones that never go. What every draw reads on the device and every
 * answer the program gets must be the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { gpuReads } from '../seam/frames-contract.itest.js';
import { glRun } from './run.fixture.js';

const NAMES = 6;
const VERTICES = 64;
const STRIDE = 12;
const STORE = VERTICES * STRIDE;
/** Where the program's memory holds what it gives, and where maps are given to it. */
const GIVEN = 0x1000;
const MAPS = 0x8000;

/** @param {number} seed */
function random(seed){
    let state = seed >>> 0;
    const next = ()=>{
        state = state + 0x6d2b79f5 >>> 0;
        let t = state;
        t = Math.imul(t ^ t >>> 15, t | 1);
        t ^= t + Math.imul(t ^ t >>> 7, t | 61);
        return (t ^ t >>> 14) >>> 0;
    };
    return { below: (/** @type {number} */ count)=>next() % count };
}

/** @param {number} [bufferFrames] */
function rig(bufferFrames){
    const fake = createFakeDevice();
    const reads = gpuReads(fake);
    const backend = createBackend({ scratches: testScratch, device: fake.device,
        queue: fake.queue, presentTo: ()=>{} });
    /** @type {string[]} */
    const losses = [];
    const divergence = (/** @type {string} */ detail, /** @type {string} */ severity = '')=>
        void (severity === 'loss' && losses.push(detail));
    const renderer = createGpuRenderer({ backend, bufferFrames, divergence,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        texelCache: roomy.api.owner('texels'), holds: roomy.api.hold });
    const bytes = new Uint8Array(0x20000);
    let next = MAPS;
    const gl = /** @type {any} */ (createGlContext({ run: glRun, holds: roomy.api.hold,
        gpu: renderer, divergence, memory: { guest: portOver(bytes),
            allocate: (/** @type {number} */ size)=>{
                const at = next;
                next = next + size + 15 & ~15;
                next = next > 0x18000 ? MAPS : next;
                return at;
            }, free: ()=>{} } }));
    gl.attach({ width: 32, height: 32, doubleBuffered: true, depthBits: 24 });
    gl.glEnableClientState(GL.VERTEX_ARRAY);
    const frame = async()=>{
        renderer.present(gl);
        await renderer.settled();
    };
    /** The device's copies of buffer objects that are there now. */
    const copies = ()=>fake.calls.filter(call=>call.op === 'createBuffer'
        && /^gl-buffer/.test(call.descriptor.label ?? '') && !call.createBuffer.destroyed).length;
    return { gl, bytes, fake, reads, losses, frame, copies,
        aged: ()=>/** @type {any} */ (renderer.diagnostics()).buffers };
}

/** @param {number} seed @param {number} bufferFrames */
async function play(seed, bufferFrames){
    const { gl, bytes, reads, losses, frame, aged } = rig(bufferFrames);
    const rand = random(seed);
    /** @type {string[]} */
    const answers = [];
    const view = new DataView(bytes.buffer);
    const fill = (/** @type {number} */ at, /** @type {number} */ length)=>{
        for (let k = 0; k < length; k += 4)
        {
            view.setFloat32(at + k, rand.below(2000) / 1000 - 1, true);
        }
    };
    /** Buffers whose store holds vertices, and the last that holds indices. @type {Set<number>} */
    const vertices = new Set();
    /** @type {Set<number>} */
    const indices = new Set();
    const pick = (/** @type {Set<number>} */ set)=>[...set][rand.below(set.size)];
    const INDEXED = [NAMES + 1, NAMES + 2];
    const ops = {
        give: ()=>{
            const name = 1 + rand.below(NAMES);
            fill(GIVEN, STORE);
            gl.glBindBufferARB(GL.ARRAY_BUFFER, name);
            gl.glBufferDataARB(GL.ARRAY_BUFFER, STORE, GIVEN, GL.STATIC_DRAW);
            vertices.add(name);
        },
        indices: ()=>{
            const name = INDEXED[rand.below(2)];
            for (let k = 0; k < 24; k++)
            {
                view.setUint16(GIVEN + k * 2, rand.below(VERTICES), true);
            }
            gl.glBindBufferARB(GL.ELEMENT_ARRAY_BUFFER, name);
            gl.glBufferDataARB(GL.ELEMENT_ARRAY_BUFFER, 48, GIVEN, GL.STATIC_DRAW);
            indices.add(name);
        },
        part: ()=>{
            if (vertices.size > 0)
            {
                const at = rand.below(VERTICES) * STRIDE;
                const length = Math.min(STORE - at, (1 + rand.below(8)) * STRIDE);
                fill(GIVEN, length);
                gl.glBindBufferARB(GL.ARRAY_BUFFER, pick(vertices));
                gl.glBufferSubDataARB(GL.ARRAY_BUFFER, at, length, GIVEN);
            }
        },
        orphan: ()=>{
            if (vertices.size > 0)
            {
                gl.glBindBufferARB(GL.ARRAY_BUFFER, pick(vertices));
                gl.glBufferDataARB(GL.ARRAY_BUFFER, STORE, 0, GL.STREAM_DRAW);
                fill(GIVEN, STORE);
                gl.glBufferSubDataARB(GL.ARRAY_BUFFER, 0, STORE, GIVEN);
            }
        },
        map: ()=>{
            if (vertices.size > 0)
            {
                gl.glBindBufferARB(GL.ARRAY_BUFFER, pick(vertices));
                const at = gl.glMapBufferARB(GL.ARRAY_BUFFER, GL.READ_WRITE);
                fill(at + rand.below(VERTICES) * STRIDE, STRIDE);
                gl.glUnmapBufferARB(GL.ARRAY_BUFFER);
            }
        },
        draw: ()=>{
            if (vertices.size > 0)
            {
                gl.glBindBufferARB(GL.ARRAY_BUFFER, pick(vertices));
                gl.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
                gl.glDrawArrays(GL.TRIANGLES, rand.below(VERTICES - 6), 6);
            }
        },
        drawIndexed: ()=>{
            if (vertices.size > 0 && indices.size > 0)
            {
                gl.glBindBufferARB(GL.ARRAY_BUFFER, pick(vertices));
                gl.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
                gl.glBindBufferARB(GL.ELEMENT_ARRAY_BUFFER, pick(indices));
                gl.glDrawElements(GL.TRIANGLES, 12, GL.UNSIGNED_SHORT, rand.below(7) * 2);
            }
        },
        read: ()=>{
            if (vertices.size > 0)
            {
                gl.glBindBufferARB(GL.ARRAY_BUFFER, pick(vertices));
                answers.push([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 0, STORE)].join('.'));
            }
        },
        remove: ()=>{
            if (vertices.size > 1)
            {
                const name = pick(vertices);
                gl.glDeleteBuffersARB([name]);
                vertices.delete(name);
            }
        },
    };
    const names = /** @type {(keyof typeof ops)[]} */ (['give', 'give', 'indices', 'part', 'part',
        'orphan', 'map', 'draw', 'draw', 'draw', 'drawIndexed', 'drawIndexed', 'read', 'remove']);
    for (let step = 0; step < 160; step++)
    {
        ops[names[rand.below(names.length)]]();
        // A frame now and then, and now and then many with nothing drawn.
        for (let left = rand.below(4) === 0 ? 1 + rand.below(3) * rand.below(4) : 0; left > 0;
            left--)
        {
            await frame();
        }
    }
    await frame();
    answers.push(`error ${gl.glGetError()}`);
    return { reads, answers, losses, aged: aged() };
}

test('a buffer\'s copy that went for its age is made again as it was: every draw reads the same',
    { timeout: 240_000 }, async()=>{
        let gone = 0;
        let again = 0;
        for (let seed = 1; seed <= 40; seed++)
        {
            const kept = await play(seed, Infinity);
            const aged = await play(seed, 3);
            assert.ok(kept.reads.length > 20, `seed ${seed}: ${kept.reads.length} draws read`);
            assert.deepEqual(aged.reads, kept.reads, `seed ${seed}`);
            assert.deepEqual(aged.answers, kept.answers, `seed ${seed}`);
            assert.deepEqual([aged.losses, kept.losses], [[], []], `seed ${seed}`);
            assert.equal(kept.aged.gone, 0);
            gone += aged.aged.gone;
            again += aged.aged.again;
        }
        assert.ok(gone > 100 && again > 100, `${gone} copies went, ${again} were made again`);
    });

test('thousands of buffers drawn once go in the end, a part of them looked at each frame, and'
    + ' those still drawn stay', async()=>{
    const { gl, bytes, copies, aged, frame } = rig(30);
    bytes.fill(1, GIVEN, GIVEN + STORE);
    const draw = (/** @type {number} */ name)=>{
        gl.glBindBufferARB(GL.ARRAY_BUFFER, name);
        gl.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
        gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    };
    const MANY = 2000;
    for (let name = 1; name <= MANY; name++)
    {
        gl.glBindBufferARB(GL.ARRAY_BUFFER, name);
        gl.glBufferDataARB(GL.ARRAY_BUFFER, STORE, GIVEN, GL.STATIC_DRAW);
        draw(name);
    }
    await frame();
    assert.equal(copies(), MANY);
    let most = 0;
    let before = 0;
    for (let k = 0; k < 200; k++)
    {
        draw(1);
        draw(MANY);
        await frame();
        const { gone } = aged();
        most = Math.max(most, gone - before);
        before = gone;
    }
    assert.equal(copies(), 2);
    assert.equal(aged().held, 2);
    assert.ok(most < MANY / 10, `${most} in one frame`);
});

test('a buffer the device wrote keeps its copy, however long nothing draws from it', async()=>{
    const { gl, frame, copies } = rig(3);
    const program = gl.glCreateProgram();
    const shader = gl.glCreateShader(GL.VERTEX_SHADER);
    gl.glShaderSource(shader, [`#version 130
in vec3 at; out vec4 kept;
void main(){ kept = vec4(at, 1.0) * 2.0; gl_Position = vec4(at, 1.0); }`]);
    gl.glCompileShader(shader);
    gl.glAttachShader(program, shader);
    gl.glTransformFeedbackVaryings(program, ['kept'], 0x8c8c);
    gl.glLinkProgram(program);
    assert.deepEqual(gl.glGetProgramiv(program, GL.LINK_STATUS), [1],
        gl.glGetProgramInfoLog(program));
    gl.glUseProgram(program);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    gl.glBufferDataARB(GL.ARRAY_BUFFER, STORE, GIVEN, GL.STATIC_DRAW);
    const at = gl.glGetAttribLocation(program, 'at');
    gl.glEnableVertexAttribArrayARB(at);
    gl.glVertexAttribPointerARB(at, 3, GL.FLOAT, 0, STRIDE, 0);
    const FEEDBACK = 0x8c8e;
    gl.glBindBufferARB(FEEDBACK, 2);
    gl.glBufferDataARB(FEEDBACK, 256, 0, GL.STATIC_DRAW);
    gl.glBindBufferBase(FEEDBACK, 0, 2);
    gl.glBeginTransformFeedback(GL.TRIANGLES);
    gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    gl.glEndTransformFeedback();
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    await frame();
    assert.equal(copies(), 2);
    for (let k = 0; k < 40; k++)
    {
        await frame();
    }
    assert.equal(copies(), 1, 'the one the program alone wrote went');
});
