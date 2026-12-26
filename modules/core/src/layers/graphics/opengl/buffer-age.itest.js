/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate for where a buffer object's copy on the device lies and how long: small ones share
 * pages (`webgpu/internal/buffer-pages.js`), and those no draw has asked for in `BUFFER_FRAMES`
 * go (`gpu.js`). Seeded programs of buffers given, written in part, orphaned, mapped, drawn from
 * as vertices and as indices, deleted and left alone for frames, with that against copies that
 * each have a buffer and never go. What every draw reads on the device and every answer the
 * program gets must be the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { gpuReads } from '../seam/frames-contract.itest.js';
import { glRun } from './run.fixture.js';

const NAMES = 40;
const STRIDE = 12;
/** The vertices of a store: a small one, one of which a page holds twenty, one with none. */
const SIZES = [64, 4096, 4096, 6000];
/** Where the program's memory holds what it gives, and where maps are given to it. */
const GIVEN = 0x1000;
const MAPS = 0x20000;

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

/** @param {number} [bufferFrames]  none for copies that each have a buffer and never go */
function rig(bufferFrames){
    const fake = createFakeDevice();
    const reads = gpuReads(fake);
    const backend = createBackend({ scratches: testScratch, device: fake.device,
        queue: fake.queue, presentTo: ()=>{} });
    if (bufferFrames === undefined)
    {
        const create = backend.createDynamicBuffer;
        backend.createDynamicBuffer = (/** @type {any} */ descriptor, owner = backend)=>
            create({ ...descriptor, makeRoom: undefined }, owner);
    }
    /** @type {string[]} */
    const losses = [];
    const divergence = (/** @type {string} */ detail, /** @type {string} */ severity = '')=>
        void (severity === 'loss' && losses.push(detail));
    const renderer = createGpuRenderer({ backend, divergence,
        bufferFrames: bufferFrames ?? Infinity,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        texelCache: roomy.api.owner('texels'), holds: roomy.api.hold });
    const bytes = new Uint8Array(0x80000);
    let next = MAPS;
    const context = ()=>/** @type {any} */ (createGlContext({ run: glRun, holds: roomy.api.hold,
        gpu: renderer, divergence, memory: { guest: portOver(bytes),
            allocate: (/** @type {number} */ size)=>{
                const at = next;
                next = next + size + 15 & ~15;
                next = next > 0x60000 ? MAPS : next;
                return at;
            }, free: ()=>{} } }));
    const another = ()=>{
        const made = context();
        made.attach({ width: 32, height: 32, doubleBuffered: true, depthBits: 24 });
        made.glEnableClientState(GL.VERTEX_ARRAY);
        return made;
    };
    const gl = another();
    const frame = async(of = gl)=>{
        renderer.present(of);
        await renderer.settled();
    };
    return { gl, another, bytes, fake, reads, losses, frame,
        figures: ()=>{
            const { buffers, renames } = /** @type {any} */ (renderer.diagnostics());
            return { ...buffers, renames,
                pages: /** @type {any} */ (backend.diagnostics()).bufferPages };
        } };
}

/** @param {number} seed @param {number} [bufferFrames] */
async function play(seed, bufferFrames){
    const { gl, bytes, reads, losses, frame, figures } = rig(bufferFrames);
    const rand = random(seed);
    /** @type {string[]} */
    const answers = [];
    const view = new DataView(bytes.buffer);
    const fill = (/** @type {number} */ at, /** @type {number} */ length)=>{
        const from = rand.below(2000);
        for (let k = 0; k < length; k += 4)
        {
            view.setFloat32(at + k, (from + k * 7) % 2003 / 1000 - 1, true);
        }
    };
    /** Buffers whose store holds vertices, and how many; and those of indices.
     * @type {Map<number, number>} */
    const vertices = new Map();
    /** @type {Set<number>} */
    const indices = new Set();
    const pick = (/** @type {{ size: number, keys: () => Iterable<number> }} */ set)=>
        [...set.keys()][rand.below(set.size)];
    /** One of the buffers bound, and its vertices. */
    const bound = ()=>{
        const name = pick(vertices);
        gl.glBindBufferARB(GL.ARRAY_BUFFER, name);
        return /** @type {number} */ (vertices.get(name));
    };
    const INDEXED = [NAMES + 1, NAMES + 2];
    const ops = {
        give: ()=>{
            const name = 1 + rand.below(NAMES);
            const count = SIZES[rand.below(SIZES.length)];
            fill(GIVEN, count * STRIDE);
            gl.glBindBufferARB(GL.ARRAY_BUFFER, name);
            gl.glBufferDataARB(GL.ARRAY_BUFFER, count * STRIDE, GIVEN, GL.STATIC_DRAW);
            vertices.set(name, count);
        },
        indices: ()=>{
            const name = INDEXED[rand.below(2)];
            for (let k = 0; k < 24; k++)
            {
                view.setUint16(GIVEN + k * 2, rand.below(64), true);
            }
            gl.glBindBufferARB(GL.ELEMENT_ARRAY_BUFFER, name);
            gl.glBufferDataARB(GL.ELEMENT_ARRAY_BUFFER, 48, GIVEN, GL.STATIC_DRAW);
            indices.add(name);
        },
        part: ()=>{
            if (vertices.size > 0)
            {
                const store = bound() * STRIDE;
                const at = rand.below(store / STRIDE) * STRIDE;
                const length = Math.min(store - at, (1 + rand.below(8)) * STRIDE);
                fill(GIVEN, length);
                gl.glBufferSubDataARB(GL.ARRAY_BUFFER, at, length, GIVEN);
            }
        },
        orphan: ()=>{
            if (vertices.size > 0)
            {
                const store = bound() * STRIDE;
                gl.glBufferDataARB(GL.ARRAY_BUFFER, store, 0, GL.STREAM_DRAW);
                fill(GIVEN, store);
                gl.glBufferSubDataARB(GL.ARRAY_BUFFER, 0, store, GIVEN);
            }
        },
        map: ()=>{
            if (vertices.size > 0)
            {
                const count = bound();
                const at = gl.glMapBufferARB(GL.ARRAY_BUFFER, GL.READ_WRITE);
                fill(at + rand.below(count) * STRIDE, STRIDE);
                gl.glUnmapBufferARB(GL.ARRAY_BUFFER);
            }
        },
        draw: ()=>{
            for (let left = Math.min(vertices.size, 1 + rand.below(6)); left > 0; left--)
            {
                const count = bound();
                gl.glVertexPointer(3, GL.FLOAT, STRIDE, rand.below(2) * STRIDE);
                gl.glDrawArrays(GL.TRIANGLES, rand.below(count - 7), 6);
            }
        },
        // The same bytes written and drawn by turns within a frame: each draw has its own.
        writtenBetween: ()=>{
            if (vertices.size > 0)
            {
                bound();
                gl.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
                for (let turn = 0; turn < 3; turn++)
                {
                    fill(GIVEN, 6 * STRIDE);
                    gl.glBufferSubDataARB(GL.ARRAY_BUFFER, 0, 6 * STRIDE, GIVEN);
                    gl.glDrawArrays(GL.TRIANGLES, 0, 6);
                }
            }
        },
        drawIndexed: ()=>{
            if (vertices.size > 0 && indices.size > 0)
            {
                bound();
                gl.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
                gl.glBindBufferARB(GL.ELEMENT_ARRAY_BUFFER, pick(indices));
                gl.glDrawElements(GL.TRIANGLES, 12, GL.UNSIGNED_SHORT, rand.below(7) * 2);
            }
        },
        read: ()=>{
            if (vertices.size > 0)
            {
                const store = bound() * STRIDE;
                answers.push(createHash('sha1').update(gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 0,
                    store)).digest('hex'));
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
    const names = /** @type {(keyof typeof ops)[]} */ (['give', 'give', 'give', 'give', 'indices', 'part', 'part',
        'orphan', 'map', 'draw', 'draw', 'draw', 'writtenBetween', 'drawIndexed',
        'drawIndexed', 'read', 'remove']);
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
    return { reads, answers, losses, figures: figures() };
}

test('copies in shared pages, gone for their age, read as copies each its own that stay',
    { timeout: 240_000 }, async()=>{
        const sum = { gone: 0, again: 0, renames: 0, placed: 0 };
        for (let seed = 1; seed <= 24; seed++)
        {
            const kept = await play(seed);
            const paged = await play(seed, 3);
            assert.ok(kept.reads.length > 20, `seed ${seed}: ${kept.reads.length} draws read`);
            assert.deepEqual(paged.reads, kept.reads, `seed ${seed}`);
            assert.deepEqual(paged.answers, kept.answers, `seed ${seed}`);
            assert.deepEqual([paged.losses, kept.losses], [[], []], `seed ${seed}`);
            assert.deepEqual([kept.figures.gone, kept.figures.pages.placed], [0, 0]);
            const { gone, again, renames, pages: { placed } } = paged.figures;
            sum.gone += gone;
            sum.again += again;
            sum.renames += renames;
            sum.placed += placed;
        }
        // A rename is a store sent again to another part of a page.
        assert.ok(sum.gone > 100 && sum.again > 50 && sum.renames > 50 && sum.placed > 500,
            JSON.stringify(sum));
    });

test('thousands of buffers drawn once go in the end, a part of them looked at each frame, their'
    + ' pages with them, and those still drawn stay', async()=>{
    const { gl, bytes, figures, frame } = rig(30);
    const STORE = 8192;
    const MANY = 2000;
    bytes.fill(1, GIVEN, GIVEN + STORE);
    const draw = (/** @type {number} */ name)=>{
        gl.glBindBufferARB(GL.ARRAY_BUFFER, name);
        gl.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
        gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    };
    for (let name = 1; name <= MANY; name++)
    {
        gl.glBindBufferARB(GL.ARRAY_BUFFER, name);
        gl.glBufferDataARB(GL.ARRAY_BUFFER, STORE, GIVEN, GL.STATIC_DRAW);
        draw(name);
    }
    await frame();
    assert.deepEqual([figures().held, figures().pages.pages], [MANY, 16]);
    // A menu over the scene, of the program's own arrays: nothing ages.
    gl.glBindBufferARB(GL.ARRAY_BUFFER, 0);
    gl.glVertexPointer(3, GL.FLOAT, STRIDE, GIVEN);
    for (let k = 0; k < 200; k++)
    {
        gl.glDrawArrays(GL.TRIANGLES, 0, 3);
        await frame();
    }
    assert.equal(figures().gone, 0);
    let most = 0;
    let before = 0;
    for (let k = 0; k < 200; k++)
    {
        draw(1);
        draw(MANY);
        await frame();
        const { gone } = figures();
        most = Math.max(most, gone - before);
        before = gone;
    }
    assert.deepEqual([figures().held, figures().again], [2, 0]);
    assert.ok(figures().pages.pages <= 3, `${figures().pages.pages} pages for two buffers`);
    assert.ok(most < MANY / 10, `${most} in one frame`);
    draw(2);
    assert.equal(figures().again, 1, 'one that went is made again');
    await frame();
});

test('a copy that goes is there for a recording made before and replayed after', async()=>{
    const { gl, another, bytes, reads, figures, frame } = rig(2);
    const other = another();
    const STORE = 49152;
    bytes.fill(7, GIVEN, GIVEN + STORE);
    /** @param {any} on @param {number} name */
    const draw = (on, name)=>{
        on.glBindBufferARB(GL.ARRAY_BUFFER, name);
        on.glBufferDataARB(GL.ARRAY_BUFFER, STORE, GIVEN, GL.STATIC_DRAW);
        on.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
        on.glDrawArrays(GL.TRIANGLES, 0, 3);
    };
    draw(gl, 1);
    await frame();
    const [expected] = reads.splice(0);
    // Drawn and not shown, while the first context goes on through room after room.
    draw(other, 1);
    bytes.fill(9, GIVEN, GIVEN + STORE);
    for (let name = 2; name < 160; name++)
    {
        draw(gl, name);
        // Fewer frames than have a recording left open sent (`OPEN_CUTS`).
        name % 26 === 0 && await frame();
    }
    reads.length = 0;
    await frame(other);
    assert.equal(reads[0], expected);
    assert.ok(figures().gone > 2, `${figures().gone} went, that one too`);
});

test('a buffer the device wrote keeps its copy, however long nothing draws from it', async()=>{
    const { gl, fake, frame, figures, losses } = rig(3);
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
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 768, GIVEN, GL.STATIC_DRAW);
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
    // The pass that captures reads the vertices as storage, which a page is not for.
    const bound = fake.calls.filter(call=>call.op === 'createBindGroup')
        .flatMap(call=>call.descriptor.entries).map(entry=>entry.resource?.buffer)
        .filter(Boolean);
    assert.ok(bound.some(({ descriptor })=>/^gl-buffer:1/.test(descriptor.label)));
    assert.ok(bound.every(({ descriptor })=>!/pages/.test(descriptor.label)));
    // Rooms come and go: every copy but the device's own gives its place.
    for (let name = 3; name < 200; name++)
    {
        gl.glBindBufferARB(GL.ARRAY_BUFFER, name);
        gl.glBufferDataARB(GL.ARRAY_BUFFER, 49152, GIVEN, GL.STATIC_DRAW);
        gl.glVertexAttribPointerARB(at, 3, GL.FLOAT, 0, STRIDE, 0);
        gl.glDrawArrays(GL.TRIANGLES, 0, 3);
        await frame();
    }
    const { gone, again } = figures();
    assert.ok(gone > 100, `${gone} went`);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, 2);
    gl.glVertexAttribPointerARB(at, 3, GL.FLOAT, 0, 16, 0);
    gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    assert.equal(figures().again, again, 'what the device wrote was there still');
    gl.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    gl.glVertexAttribPointerARB(at, 3, GL.FLOAT, 0, STRIDE, 0);
    gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    assert.equal(figures().again, again + 1, 'and what the program wrote alone was not');
    assert.deepEqual(losses, []);
});
