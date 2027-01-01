/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ByteWindow, GuestSpan } from '../internal/guest-span.js';
import { GL } from './constants.js';
import { FRAGMENT_PROGRAM_BINDING, VERTEX_PROGRAM_BINDING } from './arb-wgsl.js';
import { GL_COMMANDS } from './commands.js';
import { createGlContext } from './context.js';
import { copiedDraws, copiedImages } from './copied-elements.fixture.js';
import { KEPT_SPARE_FRAMES, STILL_FRAMES, createGpuRenderer, describeSnapshot } from './gpu.js';
import { CANONICAL_STRIDE } from './gpu-layout.js';
import { COPY_UNIFORM_FLOATS, UNIFORM } from './wgsl.js';
import { createBackend } from '../webgpu/backend.js';
import { holdReads } from '../webgpu/internal/held-reads.fixture.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { BLOCK_BYTES, blocksToAstc } from '../webgpu/internal/astc.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { glRun } from './run.fixture.js';
import { KEPT_BYTES, KEPT_FRAMES, localKeep } from './kept-ranges.js';
import { bytesMadeIn } from './allocation-by-file.fixture.js';

/**
 * The uniform blocks the draws were given, in the order they were bound: each
 * as the ring holds it once the frame is submitted, since the blocks reach the
 * ring in one write per frame rather than a write each.
 *
 * @param {{ gpu: any }} r
 * @returns {{ buffer: any, bytes: Uint8Array, size: number, binding: number }[]}
 */
function uniformBlocks(r){
    return r.gpu.of('setBindGroup')
        .flatMap((/** @type {any} */ call)=>call.resolved)
        .filter((/** @type {any} */ block)=>/uniforms/.test(block.buffer.descriptor.label))
        .map((/** @type {any} */ block)=>({
            buffer: block.buffer, bytes: block.range, size: block.size, binding: block.binding,
        }));
}

/** Whether a range bound is a draw's fixed block, however much of it: a clear's is shorter.
 * @param {{ binding: number, size: number }} range */
const isFixed = ({ binding, size })=>binding === 0 && size >= UNIFORM.modelView * 4;

/** @param {{ gpu: any }} r */
function lastFixedBlock(r){
    const block = uniformBlocks(r).filter(isFixed).at(-1);
    assert.ok(block);
    return new Float32Array(block.bytes.buffer, block.bytes.byteOffset, block.size / 4);
}

/**
 * A context on a renderer on a backend on a recording device: what the
 * assembled layer builds when it has a GPU, with every call to the device
 * on record.
 *
 * @param {object} [services]  extra renderer services (the dump options)
 * @param {boolean} [kept] @param {object} [fake]  the fake device's options
 */
function rig(services = {}, kept = false, fake = {}){
    const gpu = createFakeDevice(fake);
    /** @type {any[]} */
    const presented = [];
    const backend = createBackend({
        scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: frame=>presented.push({ ...frame }),
    });
    /** @type {string[]} */
    const divergences = [];
    const renderer = createGpuRenderer({
        backend,
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        texelCache: roomy.api.owner('texels'),
        divergence: detail=>divergences.push(detail),
        ...services,
    });
    const bytes = new Uint8Array(0x10000);
    const memory = { guest: portOver(bytes) };
    if (kept)
    {
        memory.guest.contiguous = ()=>null;
        memory.guest.view = ()=>assert.fail('a draw cannot join client frames');
    }
    /** @type {any} */
    const context = createGlContext({ run: glRun, holds: roomy.api.hold,
        memory, gpu: renderer, divergence: d=>divergences.push(d),
        keep: kept ? localKeep(memory.guest, null) : undefined });
    context.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24 });
    context.glMatrixMode(GL.PROJECTION);
    context.glLoadIdentity();
    context.glOrtho(0, 64, 0, 32, -1, 1);
    context.glMatrixMode(GL.MODELVIEW);
    context.glLoadIdentity();
    /** @param {number} at @param {number[]} values */
    const floats = (at, values)=>{
        const view = new DataView(bytes.buffer);
        values.forEach((value, i)=>view.setFloat32(at + i * 4, value, true));
    };
    /** @param {number} at @param {number[]} values */
    const words = (at, values)=>{
        const view = new DataView(bytes.buffer);
        values.forEach((value, i)=>view.setUint32(at + i * 4, value, true));
    };
    /** Swaps, and waits for the replay the swap queued. */
    const swap = async()=>{
        renderer.present(context);
        await renderer.settled();
    };
    return { gpu, backend, renderer, context, presented, divergences, bytes, floats, words,
        guest: memory.guest, swap };
}

/** Three vertices of 60 bytes each: a position and a texture coordinate. */
const STRIDE = 60;
/** @param {ReturnType<typeof rig>} r @param {number} at */
function triangle(r, at){
    for (let i = 0; i < 3; i++)
    {
        r.floats(at + i * STRIDE, [i * 8, i * 4, 0]);
        r.floats(at + i * STRIDE + 12, [i * 0.5, 0]);
    }
}

test('a value written in place after a draw does not change what the cached uniforms compare'
    + ' with', ()=>{
    /** @type {Record<string, (scene: any) => number[]>} */
    const parts = {
        color: scene=>scene.current.color,
        secondary: scene=>scene.current.secondary,
        normal: scene=>scene.current.normal,
        texCoords: scene=>scene.current.texCoords[0],
        'environment colour': scene=>scene.units[0].env.colour,
        'fog colour': scene=>scene.fog.colour,
        'clip plane': scene=>scene.clipPlanes[0],
    };
    for (const [name, listOf] of Object.entries(parts))
    {
        const r = rig();
        const { context, renderer } = r;
        triangle(r, 0x1000);
        context.glEnableClientState(GL.VERTEX_ARRAY);
        context.glVertexPointer(3, GL.FLOAT, STRIDE, 0x1000);
        context.glEnable(GL.FOG);
        context.glEnable(GL.CLIP_PLANE0);
        context.glGenTextures(1);
        context.glBindTexture(GL.TEXTURE_2D, 1);
        context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            0x2000);
        context.glEnable(GL.TEXTURE_2D);
        // The mode that reads the environment colour.
        context.glTexEnvi(GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, GL.BLEND);
        let write = false;
        const { drawArrays } = renderer;
        renderer.drawArrays = (drawn, request, sceneOf)=>drawArrays(drawn, request, ()=>{
            const scene = sceneOf();
            if (write)
            {
                /** @type {any} */ (scene.current).version++;
                /** @type {number[]} */ (listOf(scene))[0] += 0.25;
            }
            return scene;
        });
        const built = ()=>renderer.diagnostics().uniformsBuilt;
        context.glDrawArrays(GL.TRIANGLES, 0, 3);
        context.glDrawArrays(GL.TRIANGLES, 0, 3);
        assert.equal(built(), 1, `${name}: nothing changed`);
        write = true;
        context.glDrawArrays(GL.TRIANGLES, 0, 3);
        assert.equal(built(), 2, `${name}: written in place`);
    }
});

test('showing the back buffer binds only its view and sampler', async()=>{
    const r = rig();
    await r.swap();
    assert.equal(r.presented.length, 1);
    const entries = r.gpu.of('createBindGroup').at(-1).descriptor.entries;
    assert.deepEqual(entries.map((/** @type {any} */ entry)=>entry.binding), [1, 2]);
    assert.equal(entries[1].resource.descriptor.label, 'gl-show');
    assert.equal(uniformBlocks(r).length, 0);
});

test('a settled frame needs no lists for dumps or texture uploads', async()=>{
    const gpu = createFakeDevice({ quiet: true });
    const renderer = createGpuRenderer({
        backend: createBackend({ scratches: testScratch, device: gpu.device,
            queue: gpu.queue, presentTo: ()=>{} }),
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
    });
    const context = createGlContext({ run: glRun, holds: roomy.api.hold,
        memory: { guest: portOver(new Uint8Array(0x10000)) }, gpu: renderer });
    context.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    const frames = 500;
    const run = ()=>{
        for (let k = 0; k < frames; k++)
        {
            renderer.present(context);
        }
    };
    renderer.present(context);
    await renderer.settled();
    run();
    const made = await bytesMadeIn('opengl/gpu.js', run, { windows: 5, interval: 128 });
    assert.equal(renderer.settled(), null);
    assert.ok(made < 480 * frames, `${made / frames} bytes a settled frame`);
});

test('discarded draws do not retain a command and its bindings for each draw', async()=>{
    const r = rig();
    const { context, renderer } = r;
    triangle(r, 0x1000);
    context.glGenBuffersARB(1);
    context.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    context.glBufferDataARB(GL.ARRAY_BUFFER, 3 * STRIDE, 0x1000, GL.STATIC_DRAW);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
    context.glEnable(GL.TEXTURE_2D);
    context.glEnable(GL.RASTERIZER_DISCARD);
    const draws = 500;
    const discard = ()=>{
        for (let i = 0; i < draws; i++)
        {
            context.glDrawArrays(GL.TRIANGLES, 0, 3);
        }
    };
    discard();
    const bytes = await bytesMadeIn('opengl/gpu.js', discard, { windows: 5 });
    assert.equal(context.glGetError(), GL.NO_ERROR);
    assert.equal(renderer.diagnostics().draws, 0);
    context.glDisable(GL.RASTERIZER_DISCARD);
    context.glDrawArrays(GL.TRIANGLES, 0, 3);
    await r.swap();
    assert.equal(renderer.diagnostics().draws, 1);
    assert.ok(bytes < 128 * draws, `${bytes / draws} bytes a discarded draw`);
});

test('a frame of draws and clears leaves nothing a draw or a clear of the renderer\'s own',
    async()=>{
        const gpu = createFakeDevice({ quiet: true });
        const renderer = createGpuRenderer({
            backend: createBackend({ scratches: testScratch, device: gpu.device,
                queue: gpu.queue, presentTo: ()=>{} }),
            createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        });
        /** @type {any} */
        const context = createGlContext({ run: glRun, holds: roomy.api.hold,
            memory: { guest: portOver(new Uint8Array(0x10000)) }, gpu: renderer });
        context.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24 });
        context.glGenBuffersARB(1);
        context.glBindBufferARB(GL.ARRAY_BUFFER, 1);
        context.glBufferDataARB(GL.ARRAY_BUFFER, 3 * STRIDE, 0x1000, GL.STATIC_DRAW);
        context.glEnableClientState(GL.VERTEX_ARRAY);
        context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
        const FRAMES = 20;
        const DRAWS = 200;
        const CLEARS = 100;
        const frames = async()=>{
            for (let frame = 0; frame < FRAMES; frame++)
            {
                for (let n = 0; n < DRAWS; n++)
                {
                    if (n % (DRAWS / CLEARS) === 0)
                    {
                        context.glClear(GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT);
                    }
                    context.glColor4f(n & 1, 0.5, 0.25, 1);
                    context.glDrawArrays(GL.TRIANGLES, 0, 3);
                }
                renderer.present(context);
                await renderer.settled();
            }
        };
        for (let round = 0; round < 5; round++)
        {
            await frames();
        }
        const bytes = await bytesMadeIn('opengl/gpu.js', frames, { windows: 6 });
        // A clear's scope was 64 bytes, a draw's number 12; a frame's replay is what is left.
        const frame = bytes / FRAMES;
        assert.ok(frame < 5000, `${frame} bytes a frame of ${DRAWS} draws, ${CLEARS} clears`);
    });

test('each copy of the framebuffer reads its own place, whichever frame\'s record it fills',
    async()=>{
        const r = rig();
        const { context } = r;
        context.glGenTextures(1);
        context.glBindTexture(GL.TEXTURE_2D, 1);
        context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        context.glCopyTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 0, 0, 32, 32, 0);
        await r.swap();
        for (let frame = 0; frame < 4; frame++)
        {
            r.gpu.reset();
            const asked = Array.from({ length: 1 + (frame & 1) * 3 }, (_, k)=>[frame + k, k, k, 0]);
            for (const [x, y, xoffset, yoffset] of asked)
            {
                context.glCopyTexSubImage2D(GL.TEXTURE_2D, 0, xoffset, yoffset, x, y, 8, 4);
                // Its levels are drawn by copies too, which share one block.
                context.glGenerateMipmap(GL.TEXTURE_2D);
            }
            await r.swap();
            const blocks = uniformBlocks(r).map(({ bytes })=>
                [...new Float32Array(bytes.slice(0, 28).buffer)]);
            for (const place of asked)
            {
                assert.equal(blocks.filter(block=>place.every((value, k)=>block[k] === value)
                    && block[4] === 64 && block[5] === 32).length, 1, `frame ${frame}: ${place}`);
            }
        }
        assert.deepEqual(r.gpu.errors, []);
    });

test('a copy of the framebuffer into a texture makes nothing of its own', async()=>{
    const r = rig();
    const { context } = r;
    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    context.glCopyTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 0, 0, 32, 32, 0);
    const COPIES = 200;
    const copies = async()=>{
        for (let n = 0; n < COPIES; n++)
        {
            context.glCopyTexSubImage2D(GL.TEXTURE_2D, 0, 0, 0, 0, 0, 32, 32);
        }
        await r.swap();
        r.gpu.reset();
    };
    for (let round = 0; round < 20; round++)
    {
        await copies();
    }
    const bytes = await bytesMadeIn('/graphics/opengl/', copies, { windows: 12 });
    // Lists of the arguments, a pipeline's source and key and a pixel transfer's: 2 KB a copy.
    assert.ok(bytes <= COPIES * 300, `${bytes / COPIES} bytes a copy`);
});

test('vertices given by calls, each with a colour, a normal and coordinates of its own, are'
    + ' drawn with them and make no garbage a vertex', async()=>{
    const r = rig();
    const { context } = r;
    const VERTICES = 300;
    const primitive = ()=>{
        context.glBegin(GL.TRIANGLES);
        for (let n = 0; n < VERTICES; n++)
        {
            context.glColor4ub(n & 255, 1, 2, 3);
            context.glNormal3f(n, 0, 1);
            context.glTexCoord2f(n, n + 1);
            context.glMultiTexCoord4fARB(GL.TEXTURE0 + 7, 0, 0, 0, n);
            context.glVertex3f(n, n + 2, 0);
        }
        context.glEnd();
    };
    primitive();
    await r.swap();
    const vertices = new Float32Array(r.gpu.of('writeBuffer')
        .find((/** @type {any} */ call)=>/scratch-vertices/.test(call.buffer.descriptor.label))
        .bytes.buffer);
    for (const n of [0, 1, VERTICES - 1])
    {
        const at = n * CANONICAL_STRIDE / 4;
        assert.deepEqual([...vertices.subarray(at, at + 4)], [n, n + 2, 0, 1]);
        assert.equal(vertices[at + 4], Math.fround((n & 255) / 255));
        assert.deepEqual([...vertices.subarray(at + 12, at + 16)], [n, 0, 1, 0]);
        assert.deepEqual([...vertices.subarray(at + 16, at + 20)], [n, n + 1, 0, 1]);
        assert.deepEqual([...vertices.subarray(at + 44, at + 48)], [0, 0, 0, n]);
    }
    const ten = ()=>{
        for (let n = 0; n < 10; n++)
        {
            primitive();
        }
    };
    for (let round = 0; round < 5; round++)
    {
        ten();
        await r.swap();
    }
    const bytes = await bytesMadeIn('/opengl/context', ten, { windows: 5 });
    assert.ok(bytes < 10 * VERTICES * 24, `${bytes} bytes for ${10 * VERTICES} vertices`);
});

test('a current colour taking turns between draws rebuilds each block and makes no record of'
    + ' the current attributes', async()=>{
    const r = rig();
    const { context } = r;
    triangle(r, 0x1000);
    context.glGenBuffersARB(1);
    context.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    context.glBufferDataARB(GL.ARRAY_BUFFER, 3 * STRIDE, 0x1000, GL.STATIC_DRAW);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
    const draws = ()=>{
        for (let n = 0; n < 500; n++)
        {
            context.glColor4f(n & 1, 0.5, 0.25, 1);
            context.glDrawArrays(GL.TRIANGLES, 0, 3);
        }
    };
    // Warm: what compiling and tiering the loop makes is not the draws'.
    for (let round = 0; round < 12; round++)
    {
        draws();
        await r.swap();
    }
    // The values are written in place: a list for each change was 70 bytes a draw, and a
    // record of the current attributes 80 more.
    const bytes = await bytesMadeIn('opengl/context.js', draws, { windows: 5 });
    assert.ok(bytes < 500 * 40, `${bytes} bytes for 500 draws`);
    await r.swap();
    const before = r.renderer.diagnostics().uniformsBuilt;
    draws();
    await r.swap();
    assert.equal(r.renderer.diagnostics().uniformsBuilt - before, 500,
        'each colour reaches its draw\'s block');
});

test('clears taking turns between masks make no key again', async()=>{
    const r = rig();
    const { context } = r;
    const clears = ()=>{
        for (let n = 0; n < 500; n++)
        {
            context.glClear(GL.COLOR_BUFFER_BIT);
            context.glClear(GL.DEPTH_BUFFER_BIT);
            context.glClear(GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT);
        }
    };
    for (let round = 0; round < 3; round++)
    {
        clears();
        await r.swap();
    }
    // Only the last clear's key was kept: three masks in turn made one at every clear.
    const bytes = await bytesMadeIn('opengl/wgsl.js', clears,
        { windows: 5, idle: ['opengl/wgsl.js'] });
    assert.ok(bytes < 4096, `${bytes} bytes of keys for 1500 clears`);
    await r.swap();
    assert.equal(r.divergences.length, 0, r.divergences.join('; '));
});

test('a draw from a buffer object binds the buffer as it lies, unread here', async()=>{
    const r = rig();
    const { context } = r;
    triangle(r, 0x1000);
    context.glGenBuffersARB(1);
    context.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    context.glBufferDataARB(GL.ARRAY_BUFFER, 3 * STRIDE, 0x1000, GL.STATIC_DRAW);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glEnableClientState(GL.TEXTURE_COORD_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
    context.glTexCoordPointer(2, GL.FLOAT, STRIDE, 12);
    r.words(0x2000, [0, 1, 2]);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    await r.swap();

    const bound = r.gpu.of('setVertexBuffer');
    assert.equal(bound.length, 1, 'one slot: both arrays share the vertex');
    assert.match(bound[0].buffer.descriptor.label, /gl-buffer:1/);
    assert.equal(bound[0].offset, 0);
    const indexed = r.gpu.of('drawIndexed');
    assert.deepEqual(indexed[0].args, [3, 1, 0, 0]);
    assert.equal(r.gpu.of('setIndexBuffer')[0].format, 'uint32');
    const uploads = r.gpu.of('writeBuffer').filter(w=>/gl-buffer:1/.test(w.buffer.descriptor.label));
    assert.equal(uploads.length, 1, 'the buffer object\'s bytes travelled once');
    assert.equal(uploads[0].size, 3 * STRIDE);
    assert.equal(r.renderer.diagnostics().fallbacks, 0);
    assert.equal(r.presented.length, 1);
    assert.match(r.presented[0].surface.label, /gl-shown\[0\]/);
});

test('a buffer object given other sizes keeps one GPU copy while it fits and lets an outgrown or '
    + 'deleted one go once its frame is submitted', async()=>{
    const r = rig();
    const { context } = r;
    triangle(r, 0x1000);
    triangle(r, 0x1000 + 3 * STRIDE);
    context.glGenBuffersARB(1);
    context.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glEnableClientState(GL.TEXTURE_COORD_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
    context.glTexCoordPointer(2, GL.FLOAT, STRIDE, 12);
    r.words(0x2000, [0, 1, 2]);
    const copies = ()=>r.gpu.of('createBuffer')
        .filter(call=>/^gl-buffer:1#/.test(call.descriptor.label)).map(call=>call.createBuffer);
    const destroyed = ()=>new Set(r.gpu.of('destroy').map(call=>call.buffer));
    /** @param {number} size */
    const drawWith = async size=>{
        context.glBufferDataARB(GL.ARRAY_BUFFER, size, 0x1000, GL.STATIC_DRAW);
        context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
        await r.swap();
    };
    await drawWith(3 * STRIDE);
    assert.equal(copies().length, 1);
    await drawWith(6 * STRIDE);
    assert.equal(copies().length, 2, 'outgrown: a second copy');
    await r.swap();
    assert.ok(destroyed().has(copies()[0]), 'and the first one gone once its frame was submitted');
    await drawWith(3 * STRIDE);
    await drawWith(5 * STRIDE);
    assert.equal(copies().length, 2, 'smaller sizes fit the copy there is');
    context.glDeleteBuffersARB([1]);
    await r.swap();
    await r.swap();
    assert.ok(copies().every(copy=>destroyed().has(copy)), 'deleted: every copy gone');
    assert.equal(r.renderer.diagnostics().fallbacks, 0);
});

test('a write into a range a recorded draw read renames; one elsewhere does not', async()=>{
    const r = rig();
    const { context } = r;
    triangle(r, 0x1000);
    triangle(r, 0x1000 + 3 * STRIDE);
    context.glGenBuffersARB(1);
    context.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    context.glBufferDataARB(GL.ARRAY_BUFFER, 6 * STRIDE, 0x1000, GL.STATIC_DRAW);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
    r.words(0x2000, [0, 1, 2]);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);

    // The second triangle, which nothing recorded has read: a range upload.
    context.glBufferSubDataARB(GL.ARRAY_BUFFER, 3 * STRIDE, 3 * STRIDE, 0x1000);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    assert.equal(r.renderer.diagnostics().renames, 0);

    // The first triangle, which the draws above still read: a rename, so
    // those draws keep what they read.
    context.glBufferSubDataARB(GL.ARRAY_BUFFER, 0, 12, 0x1000);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    assert.equal(r.renderer.diagnostics().renames, 1);
    await r.swap();

    const backings = new Set(r.gpu.of('setVertexBuffer').map(call=>call.buffer.id));
    assert.equal(backings.size, 2, 'the draws before the rename bind the retired backing');

    // Once the frame that read the range has been flushed, a write into it
    // is a range upload again.
    context.glBufferSubDataARB(GL.ARRAY_BUFFER, 0, 12, 0x1000);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    assert.equal(r.renderer.diagnostics().renames, 1);
});

test('each draw keeps the client backings it read across a rename', async()=>{
    const r = rig({}, true);
    const { context } = r;
    triangle(r, 0x1000);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0x1000);
    for (let k = 0; k < 4; k++)
    {
        r.words(0x2000, [k % 2, 2, 0]);
        r.floats(0x1000, [k]);
        context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    }
    await r.swap();
    const indices = r.gpu.of('setIndexBuffer');
    const vertices = r.gpu.of('setVertexBuffer');
    assert.equal(indices.length, 4);
    assert.equal(vertices.length, 4);
    for (let k = 0; k < 4; k++)
    {
        assert.equal(indices[k].buffer.bytes[0], k % 2);
        assert.equal(new DataView(vertices[k].buffer.bytes.buffer).getFloat32(0, true), k);
    }
});

test('a kept draw uploads split indices and vertices before its client overwrites them',
    async()=>{
        const r = rig({}, true);
        const first = 0x2ffc;
        triangle(r, first);
        r.context.glEnableClientState(GL.VERTEX_ARRAY);
        r.context.glVertexPointer(3, GL.FLOAT, STRIDE, first - 7 * STRIDE);
        r.words(0x1ffc, [5, 6, 7]);
        const vertices = r.bytes.slice(first, first + 3 * STRIDE);
        const indices = r.bytes.slice(0x1ffc, 0x2008);
        r.context.glDrawElementsBaseVertex(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x1ffc, 2);
        r.bytes.fill(0);
        await r.swap();
        assert.deepEqual(r.gpu.of('drawIndexed')[0].args, [3, 1, 0, -5]);
        assert.deepEqual(r.gpu.of('setIndexBuffer')[0].buffer.bytes, indices);
        assert.deepEqual(r.gpu.of('setVertexBuffer')[0].buffer.bytes.subarray(0,
            vertices.length), vertices);
    });

for (const [name, shorter] of /** @type {[string, number][]} */ ([['their size', 0],
    ['nearly their size, each list of a length of its own', 3]]))
{
    test(`kept client indices let go and kept at another address reuse a device buffer of ${name}`,
        async()=>{
            // A program draws the same surfaces from indices at addresses that move every frame:
            // past the bytes kept, the oldest ranges go and as many come.
            const gpu = createFakeDevice();
            const backend = createBackend({ scratches: testScratch, device: gpu.device,
                queue: gpu.queue, presentTo: ()=>{} });
            const renderer = createGpuRenderer({ backend, texelCache: roomy.api.owner('texels'),
                createSampler: descriptor=>({ kind: 'sampler', descriptor }), divergence: ()=>{} });
            const count = 1 << 16;
            const length = count * 4;
            const ranges = (KEPT_BYTES / length) * 3 / 2;
            const bytes = new Uint8Array(0x10000 + ranges * length);
            const memory = { guest: portOver(bytes) };
            memory.guest.contiguous = ()=>null;
            /** @type {any} */
            const context = createGlContext({ run: glRun, holds: roomy.api.hold, memory,
                gpu: renderer, divergence: ()=>{}, keep: localKeep(memory.guest, null) });
            context.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
            context.glEnableClientState(GL.VERTEX_ARRAY);
            context.glVertexPointer(3, GL.FLOAT, 12, 0x100);
            let kept = 0;
            const create = backend.createDynamicBuffer;
            backend.createDynamicBuffer = (/** @type {any} */ descriptor)=>{
                kept += descriptor.label === 'gl-kept-client-range' ? 1 : 0;
                return create(descriptor);
            };
            for (let n = 0; n < ranges; n++)
            {
                context.glDrawElements(GL.TRIANGLES, count - n * shorter, GL.UNSIGNED_INT,
                    0x10000 + n * length);
                if (n % 16 === 15)
                {
                    renderer.present(context);
                    await renderer.settled();
                }
            }
            renderer.present(context);
            await renderer.settled();
            const made = kept;
            assert.ok(made >= KEPT_BYTES / length && made < ranges,
                `${made} buffers for ${ranges} ranges: those let go were taken again`);
            assert.equal(gpu.of('drawIndexed').length, ranges);
        });
}

test('a client range drawn in every frame is never too old, whatever the device has presented',
    async()=>{
        const gpu = createFakeDevice();
        const backend = createBackend({ scratches: testScratch, device: gpu.device,
            queue: gpu.queue, presentTo: ()=>{} });
        const renderer = createGpuRenderer({ backend, texelCache: roomy.api.owner('texels'),
            createSampler: descriptor=>({ kind: 'sampler', descriptor }), divergence: ()=>{} });
        const memory = { guest: portOver(new Uint8Array(0x20000)) };
        const keep = localKeep(memory.guest, ()=>1);
        /** @type {any} */
        const context = createGlContext({ run: glRun, holds: roomy.api.hold, memory,
            gpu: renderer, divergence: ()=>{}, keep });
        context.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
        context.glEnableClientState(GL.VERTEX_ARRAY);
        context.glVertexPointer(3, GL.FLOAT, 12, 0x100);
        // Swaps the device shows nothing of: a pixel buffer's, or a window's that is gone.
        for (let swap = 0; swap < 3 * KEPT_FRAMES; swap++)
        {
            context.glDrawElements(GL.TRIANGLES, 1024, GL.UNSIGNED_INT, 0x10000);
            keep.frame();
        }
        assert.equal(keep.figures().aged, 0);
    });

test('the device buffers of client ranges no draw reads any more are given back', async()=>{
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{} });
    const renderer = createGpuRenderer({ backend, texelCache: roomy.api.owner('texels'),
        createSampler: descriptor=>({ kind: 'sampler', descriptor }), divergence: ()=>{} });
    const memory = { guest: portOver(new Uint8Array(0x20000)) };
    memory.guest.contiguous = ()=>null;
    const keep = localKeep(memory.guest, null);
    /** @type {any} */
    const context = createGlContext({ run: glRun, holds: roomy.api.hold, memory, gpu: renderer,
        divergence: ()=>{}, keep });
    context.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, 12, 0x100);
    for (let n = 0; n < 8; n++)
    {
        context.glDrawElements(GL.TRIANGLES, 1024 + n * 512, GL.UNSIGNED_INT, 0x10000);
    }
    const held = ()=>gpu.calls.filter(call=>call.op === 'createBuffer'
        && /^gl-kept-client-range/.test(call.descriptor.label ?? '')
        && !call.createBuffer.destroyed).length;
    const swap = async(/** @type {number} */ times)=>{
        for (let k = 0; k < times; k++)
        {
            renderer.present(context);
            keep.frame();
            await renderer.settled();
        }
    };
    await swap(1);
    assert.ok(held() >= 8);
    // Lists of those lengths again, long after: each takes the buffer that waited for it.
    await swap(5 * KEPT_FRAMES);
    for (let n = 0; n < 8; n++)
    {
        context.glDrawElements(GL.TRIANGLES, 1024 + n * 512, GL.UNSIGNED_INT, 0x10000);
    }
    await swap(1);
    assert.equal(gpu.calls.filter(call=>call.op === 'createBuffer'
        && /^gl-kept-client-range/.test(call.descriptor.label ?? '')
        && call.descriptor.size >= 4096).length, 8);
    await swap(KEPT_SPARE_FRAMES + 3 * KEPT_FRAMES);
    assert.equal(held(), 0);
});

test('arrays in client memory are copied by the range the indices reach', async()=>{
    const r = rig();
    const { context } = r;
    triangle(r, 0x1000 + 5 * STRIDE);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0x1000);
    r.words(0x2000, [5, 6, 7]);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    await r.swap();

    const scratch = r.gpu.of('writeBuffer')
        .filter(w=>/gl-scratch-vertices/.test(w.buffer.descriptor.label));
    assert.equal(scratch.length, 1);
    assert.equal(scratch[0].size, 3 * STRIDE, 'vertices five to seven, not zero to seven');
    assert.deepEqual(r.gpu.of('drawIndexed')[0].args, [3, 1, 0, -5],
        'the base vertex takes the copy\'s origin off every index');
});

test('a draw by its record gives the device what the same one of the program\'s memory does',
    async()=>{
        for (let seed = 1; seed <= 4; seed++)
        {
            const [whole, copied] = [rig(), rig()];
            const draws = copiedDraws(seed, 60);
            assert.ok(new Set(draws.map(draw=>draw.runs)).size > 1, 'some have several runs');
            for (const [k, { memory, calls, args, record }] of draws.entries())
            {
                for (const r of [whole, copied])
                {
                    calls.forEach(call=>r.context[call.name](...call.args));
                    r.gpu.calls.length = 0;
                }
                whole.bytes.set(memory);
                whole.context.glDrawElements(...args);
                // The program wrote over all of it before the record is played.
                copied.bytes.fill(0xa5);
                GL_COMMANDS.runCommands(copied.context, new Uint8Array(record.buffer), [],
                    ()=>assert.fail('the record is refused'));
                await Promise.all([whole.swap(), copied.swap()]);
                const [expected, given] = [whole, copied].map(r=>r.gpu.calls.filter(call=>
                    /^(writeBuffer|draw|drawIndexed)$/.test(call.op)).map(call=>[call.op,
                    call.bytes ?? call.args, call.bufferOffset]));
                assert.ok(expected.some(([op])=>op === 'drawIndexed'), `${seed}, ${k} is drawn`);
                assert.deepEqual(given, expected, `seed ${seed}, draw ${k}: ${args}`);
                assert.equal(copied.context.glGetError(), GL.NO_ERROR);
            }
            assert.deepEqual(copied.divergences, []);
        }
    });

test('a small image by its record is the level the same one of the program\'s memory makes', ()=>{
    const [whole, copied] = [rig(), rig()];
    for (const r of [whole, copied])
    {
        r.context.glBindTexture(GL.TEXTURE_2D, 1);
        r.context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 32, 32, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            null);
    }
    const level = (/** @type {any} */ r)=>r.context.glGetTexImage(GL.TEXTURE_2D, 0, GL.RGBA,
        GL.UNSIGNED_BYTE);
    let before = [...level(whole)].join();
    for (const [k, { memory, calls, args, record }] of copiedImages(7, 120).entries())
    {
        for (const r of [whole, copied])
        {
            calls.forEach(call=>r.context[call.name](...call.args));
        }
        whole.bytes.set(memory);
        whole.context.glTexSubImage2D(...args);
        copied.bytes.fill(0xa5);
        // The ring in one view, and in pages apart, which is read by its address.
        const ring = new Uint8Array(record.buffer);
        copied.bytes.set(ring, 0x8000);
        GL_COMMANDS.runCommands(copied.context, k % 2 === 0 ? ring
            : new GuestSpan(copied.guest, 0x8000, ring.length), [],
        ()=>assert.fail('the record is refused'));
        const [expected, given] = [whole, copied].map(r=>[...level(r)].join());
        assert.equal(given, expected, `image ${k}: ${args}`);
        assert.notEqual(expected, before, `image ${k} is given`);
        before = expected;
        assert.equal(copied.context.glGetError(), GL.NO_ERROR);
    }
    assert.deepEqual(copied.divergences, []);
});

test('client arrays apart in memory are each bound where their own copy lies', async()=>{
    const r = rig();
    const { context } = r;
    for (let i = 0; i < 3; i++)
    {
        r.floats(0x1000 + i * 12, [i * 8, i * 4, 0]);
    }
    r.words(0x3000, [0xff0000ff, 0xff00ff00, 0xffff0000]);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glEnableClientState(GL.COLOR_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, 12, 0x1000);
    context.glColorPointer(4, GL.UNSIGNED_BYTE, 4, 0x3000);
    context.glDrawArrays(GL.TRIANGLES, 0, 3);
    await r.swap();
    const bound = r.gpu.of('setVertexBuffer');
    assert.equal(bound.length, 2, 'a slot each');
    // Each slot reads its own bytes where it is bound: the second vertex's x, the first colour.
    const read = (/** @type {any} */ call, /** @type {number} */ from)=>[
        ...call.buffer.bytes.subarray(call.offset + from, call.offset + from + 4)];
    assert.deepEqual(read(bound[0], 12), [0, 0, 0, 0x41], 'x of 8');
    assert.deepEqual(read(bound[1], 0), [0xff, 0, 0, 0xff]);
});

test('a repeated draw from an index buffer hits the scan cache; a rewritten buffer misses',
    async()=>{
        const r = rig();
        const { context } = r;
        triangle(r, 0x1000);
        const [vbo] = context.glGenBuffersARB(1);
        context.glBindBufferARB(GL.ARRAY_BUFFER, vbo);
        context.glBufferDataARB(GL.ARRAY_BUFFER, 3 * STRIDE, 0x1000, GL.STATIC_DRAW);
        context.glEnableClientState(GL.VERTEX_ARRAY);
        context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
        r.words(0x2000, [0, 1, 2]);
        const [ibo] = context.glGenBuffersARB(1);
        context.glBindBufferARB(GL.ELEMENT_ARRAY_BUFFER, ibo);
        context.glBufferDataARB(GL.ELEMENT_ARRAY_BUFFER, 3 * 4, 0x2000, GL.STATIC_DRAW);

        // A static mesh drawn under several lights: the same buffer, the
        // same offset and count, draw after draw.
        context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0);
        context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0);
        await r.swap();
        let diag = r.renderer.diagnostics();
        assert.equal(diag.indexScansBuilt, 1, 'the first draw scans the index buffer');
        assert.equal(diag.indexScansReused, 1, 'the second, unchanged, hits the cache');

        r.words(0x2000, [2, 1, 0]);
        context.glBufferSubDataARB(GL.ELEMENT_ARRAY_BUFFER, 0, 3 * 4, 0x2000);
        context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0);
        await r.swap();
        diag = r.renderer.diagnostics();
        assert.equal(diag.indexScansBuilt, 2, 'a rewritten buffer is scanned again');
        assert.equal(diag.indexScansReused, 1, 'unchanged since the rebuild');
    });

test('two draws under unchanged state whose index ranges are adjacent join into one',
    async()=>{
        const r = rig();
        const { context } = r;
        triangle(r, 0x1000);
        triangle(r, 0x1000 + 3 * STRIDE);
        const [vbo] = context.glGenBuffersARB(1);
        context.glBindBufferARB(GL.ARRAY_BUFFER, vbo);
        context.glBufferDataARB(GL.ARRAY_BUFFER, 6 * STRIDE, 0x1000, GL.STATIC_DRAW);
        context.glEnableClientState(GL.VERTEX_ARRAY);
        context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
        r.words(0x2000, [0, 1, 2, 3, 4, 5]);
        const [ibo] = context.glGenBuffersARB(1);
        context.glBindBufferARB(GL.ELEMENT_ARRAY_BUFFER, ibo);
        context.glBufferDataARB(GL.ELEMENT_ARRAY_BUFFER, 6 * 4, 0x2000, GL.STATIC_DRAW);

        // Two sub-ranges of the same mesh, back to back, under state that
        // never changes between them -- what a surface split across two
        // glDrawElements calls looks like.
        context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0);
        context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 12);
        await r.swap();

        const diag = r.renderer.diagnostics();
        assert.equal(diag.draws, 1, 'one draw call, not two');
        assert.equal(diag.merged, 1);
        const indexed = r.gpu.of('drawIndexed');
        assert.equal(indexed.length, 1, 'the replay issued one drawIndexed');
        assert.deepEqual(indexed[0].args, [6, 1, 0, 0],
            'the joined draw covers both ranges: six indices from the first one\'s offset');
    });

test('a quad drawn in immediate mode is packed canonically as two triangles', async()=>{
    const r = rig();
    const { context } = r;
    context.glColor4f(1, 0, 0, 1);
    context.glBegin(GL.QUADS);
    context.glVertex2f(0, 0);
    context.glVertex2f(8, 0);
    context.glVertex2f(8, 8);
    context.glVertex2f(0, 8);
    context.glEnd();
    await r.swap();

    const scratch = r.gpu.of('writeBuffer')
        .filter(w=>/gl-scratch-vertices/.test(w.buffer.descriptor.label));
    assert.equal(scratch[0].size, 4 * CANONICAL_STRIDE);
    const indices = r.gpu.of('writeBuffer')
        .filter(w=>/gl-scratch-indices/.test(w.buffer.descriptor.label));
    assert.deepEqual([...new Uint32Array(indices[0].bytes.buffer, indices[0].bytes.byteOffset, 6)],
        [0, 1, 2, 0, 2, 3]);
    assert.deepEqual(r.gpu.of('drawIndexed')[0].args, [6, 1, 0, 0]);
});

test('the uniform block carries the matrices, the current colour and the unit constants', async()=>{
    const r = rig();
    const { context } = r;
    context.glColor4f(0.25, 0.5, 0.75, 1);
    context.glEnable(GL.ALPHA_TEST);
    context.glAlphaFunc(GL.GREATER, 0.5);
    context.glBegin(GL.TRIANGLES);
    context.glVertex2f(0, 0);
    context.glVertex2f(8, 0);
    context.glVertex2f(8, 8);
    context.glEnd();
    await r.swap();

    const block = lastFixedBlock(r);
    // An orthographic projection of 0..64 by 0..32: x scales by 2/64.
    assert.equal(block[UNIFORM.modelViewProjection], 2 / 64);
    assert.deepEqual([...block.subarray(UNIFORM.color, UNIFORM.color + 4)], [0.25, 0.5, 0.75, 1]);
    assert.equal(block[UNIFORM.misc], 0.5);
});

test('a matrix changed where it lies between two draws reaches the GPU changed: the modelview,'
    + ' a texture unit\'s, and one a pop brings back', async()=>{
    const r = rig();
    const { context } = r;
    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(4 * 4 * 4).fill(0x80));
    context.glEnable(GL.TEXTURE_2D);
    const draw = ()=>{
        context.glBegin(GL.TRIANGLES);
        context.glTexCoord2f(0, 0);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
    };
    /** Element `at` of the fixed block of each draw, in order. @param {number} at */
    const drawn = at=>uniformBlocks(r).filter(isFixed)
        .map(w=>new Float32Array(w.bytes.buffer, w.bytes.byteOffset, w.size / 4)[at]);
    draw();
    context.glMatrixMode(GL.TEXTURE);
    context.glTranslatef(0.5, 0, 0);
    draw();
    context.glMatrixMode(GL.MODELVIEW);
    context.glPushMatrix();
    context.glTranslatef(3, 0, 0);
    draw();
    context.glPopMatrix();
    draw();
    await r.swap();
    const texture = drawn(UNIFORM.textureMatrix + 12);
    const modelview = drawn(UNIFORM.modelView + 12);
    assert.deepEqual(texture, [0, 0.5, 0.5, 0.5], 'the texture matrix moved for the second draw');
    assert.deepEqual(modelview, [0, 0, 3, 0],
        'the modelview moved for the third and came back with the pop for the fourth');
});

test('draws alternating between two states build the pipeline key of each state once', async()=>{
    const r = rig();
    const { context } = r;
    const draw = ()=>{
        context.glBegin(GL.TRIANGLES);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
    };
    // A game's frame alternates a few states, draw by draw: a pipeline is made for the first
    // draw of each and found again after.
    for (let i = 0; i < 6; i++)
    {
        if (i % 2 === 0)
        {
            context.glEnable(GL.BLEND);
        }
        else
        {
            context.glDisable(GL.BLEND);
        }
        draw();
    }
    await r.swap();
    const diag = r.renderer.diagnostics();
    assert.deepEqual(diag.pipelinePart, { kept: 0, found: 6, made: 2, held: 2 },
        'one made a state, the other draws find theirs');
});

test('a texture environment colour set again unchanged keeps the block; a new one reaches it',
    async()=>{
        const r = rig();
        const { context } = r;
        context.glBindTexture(GL.TEXTURE_2D, 1);
        context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            Uint8Array.of(255, 255, 255, 255));
        context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
        context.glEnable(GL.TEXTURE_2D);
        // The mode that reads the colour: under another a new one changes nothing.
        context.glTexEnvi(GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, GL.BLEND);
        const draw = ()=>{
            context.glBegin(GL.TRIANGLES);
            context.glVertex2f(0, 0);
            context.glVertex2f(8, 0);
            context.glVertex2f(8, 8);
            context.glEnd();
        };
        context.glTexEnvfv(GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, [0.25, 2, -1, 1]);
        draw();
        context.glTexEnvfv(GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, [0.25, 2, -1, 1]);
        draw();
        await r.swap();
        let diag = r.renderer.diagnostics();
        assert.deepEqual([diag.uniformsBuilt, diag.uniformsReused], [1, 1],
            'the same colour, clamped the same, is no change');
        assert.deepEqual(context.glGetTexEnvfv(GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR),
            [0.25, 1, 0, 1]);
        context.glTexEnvfv(GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, [0.5, 0.5, 0.5, 0.5]);
        draw();
        await r.swap();
        diag = r.renderer.diagnostics();
        assert.equal(diag.uniformsBuilt, 2, 'a new colour rebuilds the block');
        const last = lastFixedBlock(r);
        assert.deepEqual([...last.subarray(UNIFORM.envColor, UNIFORM.envColor + 4)],
            [0.5, 0.5, 0.5, 0.5]);
    });

test('two draws with unchanged state share the fixed uniform block; a changed one rebuilds it',
    async()=>{
        const r = rig();
        const { context } = r;
        // From an array with no colours: vertices between glBegin and glEnd carry their own.
        triangle(r, 0x1000);
        context.glEnableClientState(GL.VERTEX_ARRAY);
        context.glVertexPointer(3, GL.FLOAT, STRIDE, 0x1000);
        const draw = ()=>context.glDrawArrays(GL.TRIANGLES, 0, 3);
        context.glColor4f(0.25, 0.5, 0.75, 1);
        draw();
        draw();
        await r.swap();
        let diag = r.renderer.diagnostics();
        assert.equal(diag.uniformsBuilt, 1, 'the first draw builds the block');
        assert.equal(diag.uniformsReused, 1, 'the second, unchanged, reuses it');

        context.glColor4f(0, 1, 0, 1);
        draw();
        await r.swap();
        diag = r.renderer.diagnostics();
        assert.equal(diag.uniformsBuilt, 2, 'a changed current colour rebuilds it');
        assert.equal(diag.uniformsReused, 1, 'unchanged from the rebuild');

        // A matrix reloaded with the same sixteen values is the same matrix:
        // a program drawing a screen's text loads one per glyph.
        const same = Float32Array.from(context.glGetFloatv(GL.MODELVIEW_MATRIX));
        context.glLoadMatrixf(same);
        draw();
        await r.swap();
        diag = r.renderer.diagnostics();
        assert.equal(diag.uniformsBuilt, 2, 'the same matrix reloaded rebuilds nothing');
        assert.equal(diag.uniformsReused, 2, 'and the block is reused');

        const last = lastFixedBlock(r);
        assert.deepEqual([...last.subarray(UNIFORM.color, UNIFORM.color + 4)], [0, 1, 0, 1],
            'the rendered draw record carries the new colour, not a stale reused one');
    });

test('a texture is uploaded once per version, a cube map face by face', async()=>{
    const r = rig();
    const { context } = r;
    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    const texels = new Uint8Array(4 * 4 * 4).fill(0x80);
    context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, texels);
    context.glEnable(GL.TEXTURE_2D);
    const draw = ()=>{
        context.glBegin(GL.TRIANGLES);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
    };
    draw();
    draw();
    await r.swap();
    assert.equal(r.gpu.of('writeTexture').length, 1, 'two draws, one upload');
    context.glTexSubImage2D(GL.TEXTURE_2D, 0, 0, 0, 4, 4, GL.RGBA, GL.UNSIGNED_BYTE, texels);
    draw();
    await r.swap();
    assert.equal(r.gpu.of('writeTexture').length, 2, 'a write brings the copy up to date');

    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_CUBE_MAP, 2);
    context.glTexParameteri(GL.TEXTURE_CUBE_MAP, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    for (let face = 0; face < 6; face++)
    {
        context.glTexImage2D(GL.TEXTURE_CUBE_MAP_POSITIVE_X + face, 0, GL.RGB, 4, 4, 0, GL.RGB,
            GL.UNSIGNED_BYTE, new Uint8Array(4 * 4 * 3));
    }
    context.glDisable(GL.TEXTURE_2D);
    context.glEnable(GL.TEXTURE_CUBE_MAP);
    draw();
    await r.swap();
    const faces = r.gpu.of('writeTexture').slice(2);
    assert.equal(faces.length, 6);
    assert.deepEqual(faces.map(f=>f.destination.origin.z), [0, 1, 2, 3, 4, 5]);
    const cube = r.gpu.of('createTexture').find(t=>/gl-texture:2/.test(t.descriptor.label));
    assert.equal(cube.descriptor.size.depthOrArrayLayers, 6);
    const layout = r.gpu.of('createBindGroupLayout')
        .find(l=>l.descriptor.entries
            .some((/** @type {any} */ e)=>e.texture?.viewDimension === 'cube'));
    assert.equal(layout.descriptor.entries[1].texture.viewDimension, 'cube');
});

test('the surface of a texture has the mip chain its base defines, not every level the program set',
    async()=>{
        // Three 1x1 levels on a 1x1 texture: a surface of three levels is refused,
        // and every frame that sampled it was thrown away whole.
        const r = rig();
        const { context } = r;
        /** @param {number} name @param {[number, number][]} sizes */
        const define = (name, sizes)=>{
            context.glBindTexture(GL.TEXTURE_2D, name);
            // Sampled from its base alone, so even a broken chain is drawn with.
            context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
            sizes.forEach(([width, height], level)=>context.glTexImage2D(GL.TEXTURE_2D, level,
                GL.RGBA, width, height, 0, GL.RGBA, GL.UNSIGNED_BYTE,
                new Uint8Array(width * height * 4)));
            context.glBegin(GL.TRIANGLES);
            context.glVertex2f(0, 0);
            context.glVertex2f(8, 0);
            context.glVertex2f(8, 8);
            context.glEnd();
        };
        context.glGenTextures(3);
        context.glEnable(GL.TEXTURE_2D);
        define(1, [[1, 1], [1, 1], [1, 1]]);
        define(2, [[4, 2], [2, 1], [1, 1]]);
        define(3, [[4, 4], [4, 4], [1, 1]]);
        await r.swap();
        const levels = (/** @type {number} */ name)=>r.gpu.of('createTexture')
            .find(t=>t.descriptor.label === `gl-texture:${name}`).descriptor.mipLevelCount;
        assert.equal(levels(1), 1, 'a 1x1 texture has one level, whatever else was set');
        assert.equal(levels(2), 3, 'a whole chain is kept, to 1x1');
        assert.equal(levels(3), 1, 'a level of the wrong size ends the chain');
        assert.ok(r.gpu.of('writeTexture').every(w=>w.destination.mipLevel < 3));
    });

test('a sampler is read off the texture, not rebuilt from a descriptor every draw', async()=>{
    const r = rig();
    const { context } = r;
    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    const texels = new Uint8Array(4 * 4 * 4).fill(0x80);
    context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, texels);
    context.glEnable(GL.TEXTURE_2D);
    const draw = ()=>{
        context.glBegin(GL.TRIANGLES);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
    };
    // The first draw with this texture builds and caches the sampler; the
    // repeats below are what the test pins.
    draw();
    const stringify = JSON.stringify;
    let calls = 0;
    JSON.stringify = /** @type {typeof JSON.stringify} */ ((value, replacer, space)=>{
        calls++;
        return stringify(value, /** @type {any} */ (replacer), space);
    });
    try
    {
        draw();
        draw();
        draw();
    }
    finally
    {
        JSON.stringify = stringify;
    }
    await r.swap();
    assert.equal(calls, 0,
        'the sampler comes from the texture\'s own cache, not a JSON key built per draw');
});

test('a texture\'s sampler is rebuilt only when its filter or wrap parameters change', async()=>{
    const r = rig();
    const { context } = r;
    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    const texels = new Uint8Array(4 * 4 * 4).fill(0x80);
    context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, texels);
    context.glEnable(GL.TEXTURE_2D);
    const draw = ()=>{
        context.glBegin(GL.TRIANGLES);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
    };
    draw();
    await r.swap();
    // The draw's group: the frame's show pass binds a sampler there too.
    const samplerOf = ()=>r.gpu.of('createBindGroup')
        .map((/** @type {any} */ call)=>call.descriptor.entries
            .find((/** @type {any} */ e)=>e.binding === 2)?.resource)
        .filter((/** @type {any} */ sampler)=>sampler?.descriptor?.label !== 'gl-show')
        .at(-1);
    const first = samplerOf();
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    draw();
    await r.swap();
    const second = samplerOf();
    assert.notEqual(first, second,
        'the parameters version moved, so the cached sampler was not reused');
});

test('a sampled texture\'s id string is built only for a skip filter or a dump', async()=>{
    const r = rig();
    const { context } = r;
    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(4 * 4 * 4).fill(0x80));
    context.glEnable(GL.TEXTURE_2D);
    const draw = ()=>{
        context.glBegin(GL.TRIANGLES);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
    };
    // The first draw creates the GPU texture record, whose label reads the
    // name once; only reads after that are the ones this test pins.
    draw();
    const texture = context.shareGroup.textures.objects.get(1);
    const value = texture.name;
    let reads = 0;
    Object.defineProperty(texture, 'name', {
        get(){
            reads++;
            return value;
        },
        configurable: true,
    });
    draw();
    assert.equal(reads, 0,
        'no skip filter and no dump were asked for: the id string was never built');
});

test('a DXT5 level reaches the upload decoded, its alpha per texel intact', async()=>{
    // The bump map of a per-light interaction program is an rxgb S3TC image:
    // the normal's x lives in the alpha block, so a decode or an upload that
    // conforms alpha to one turns every normal's x into +1 and flips the sign
    // of the half whose light has a negative x. Nothing between
    // glCompressedTexImage2DARB and backend.uploadTexture may do that.
    const r = rig();
    const { context } = r;
    const indices = [0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 2, 3, 4, 5, 6, 7];
    const block = new Uint8Array(16);
    block[0] = 255;
    block[1] = 0;
    for (let i = 0; i < 16; i++)
    {
        const bit = i * 3;
        block[2 + (bit >> 3)] |= (indices[i] & 7) << (bit & 7);
        if ((bit & 7) > 5)
        {
            block[3 + (bit >> 3)] |= (indices[i] & 7) >> (8 - (bit & 7));
        }
    }
    const view = new DataView(block.buffer);
    view.setUint16(8, 0xf800, true);
    view.setUint16(10, 0x001f, true);
    view.setUint32(12, 0, true);
    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    context.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0,
        GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, 4, 4, 0, 16, block);
    assert.equal(context.glGetError(), GL.NO_ERROR, 'the compressed level loaded');
    const level = context.shareGroup.textures.objects.get(1).levels.get(0);
    assert.equal(level.baseFormat, GL.RGBA, 'the level keeps the four components of DXT5');
    assert.equal(level.compressedFormat, GL.COMPRESSED_RGBA_S3TC_DXT5_EXT);
    assert.deepEqual([...level.texels.subarray(3, 4)], [255], 'texel 0: table index 0');
    assert.deepEqual([...level.texels.subarray(7, 8)], [0], 'texel 1: table index 1');
    context.glEnable(GL.TEXTURE_2D);
    context.glBegin(GL.TRIANGLES);
    context.glVertex2f(0, 0);
    context.glVertex2f(8, 0);
    context.glVertex2f(8, 8);
    context.glEnd();
    await r.swap();

    assert.equal(level.compressed, null, 'the blocks let go once the device holds their texels');
    const upload = r.gpu.of('writeTexture').find(w=>w.destination.origin.z === 0
        && w.destination.origin.x === 0);
    assert.ok(upload, 'the level was uploaded');
    assert.equal(upload.bytes[3], 255, 'the uploaded alpha byte is the table value, texel 0');
    assert.equal(upload.bytes[7], 0, 'and texel 1\'s');
    assert.equal(upload.bytes[11], 219, 'and texel 2\'s interpolated value');
    assert.deepEqual([...upload.bytes.subarray(0, 3)], [255, 0, 0],
        'the colour block is untouched by the alpha decode');
});

test('a DXT5 texture with the device compressed and every level kept travels as blocks',
    async()=>{
        const r = rig({ compressedTextures: true });
        const { context } = r;
        const block = new Uint8Array(16).fill(7);
        context.glGenTextures(1);
        context.glBindTexture(GL.TEXTURE_2D, 1);
        context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        context.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0,
            GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, 4, 4, 0, 16, block);
        assert.equal(context.glGetError(), GL.NO_ERROR, 'the compressed level loaded');
        context.glEnable(GL.TEXTURE_2D);
        context.glBegin(GL.TRIANGLES);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
        await r.swap();

        const surface = r.gpu.of('createTexture')
            .find(c=>/gl-texture:1/.test(c.descriptor.label));
        assert.equal(surface.descriptor.format, 'bc3-rgba-unorm', 'the surface itself is BC3');
        assert.equal(surface.descriptor.usage & r.backend.TextureUsage.RENDER_ATTACHMENT, 0,
            'a compressed surface never asks WebGPU for a render attachment usage');
        assert.equal(r.gpu.of('writeTexture').length, 0, 'no decoded, unstaged upload happened');
        // Padded to the copy's row-pitch alignment; the block itself is the
        // first sixteen bytes, unpadded and undecoded.
        const copy = r.gpu.of('copyBufferToTexture')
            .find(c=>c.destination.texture === surface.texture);
        assert.ok(copy, 'copied into the BC surface');
        const { buffer, offset } = copy.source;
        assert.deepEqual([...buffer.bytes.subarray(offset, offset + 16)], new Array(16).fill(7),
            'the sixteen compressed bytes travelled, undecoded, through staging');
        assert.deepEqual(copy.size, { width: 4, height: 4, depthOrArrayLayers: 1 });
    });

test('a DXT5 tail mip copies its block-rounded extent, not its own 2x2 or 1x1 size',
    async()=>{
        const r = rig({ compressedTextures: true });
        const { context } = r;
        const block = new Uint8Array(16).fill(7);
        context.glGenTextures(1);
        context.glBindTexture(GL.TEXTURE_2D, 1);
        context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        context.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0,
            GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, 4, 4, 0, 16, block);
        context.glCompressedTexImage2DARB(GL.TEXTURE_2D, 1,
            GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, 2, 2, 0, 16, block);
        context.glCompressedTexImage2DARB(GL.TEXTURE_2D, 2,
            GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, 1, 1, 0, 16, block);
        context.glEnable(GL.TEXTURE_2D);
        context.glBegin(GL.TRIANGLES);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
        await r.swap();

        const surface = r.gpu.of('createTexture')
            .find(c=>/gl-texture:1/.test(c.descriptor.label));
        const copies = r.gpu.of('copyBufferToTexture')
            .filter(c=>c.destination.texture === surface.texture);
        assert.equal(copies.length, 3, 'all three levels travelled through staging');
        const level1 = copies.find(c=>c.destination.mipLevel === 1);
        const level2 = copies.find(c=>c.destination.mipLevel === 2);
        assert.deepEqual(level1.size, { width: 4, height: 4, depthOrArrayLayers: 1 },
            'a 2x2 level\'s copySize is the block it physically occupies');
        assert.deepEqual(level2.size, { width: 4, height: 4, depthOrArrayLayers: 1 },
            'and a 1x1 level\'s likewise');
    });

test('a DXT1 base level narrower than one block decodes, a whole-block one takes the BC path',
    async()=>{
        const narrow = rig({ compressedTextures: true });
        const wide = rig({ compressedTextures: true });
        // Both a 2-wide and a 4-wide base round up to one column of blocks,
        // so both need the same 16 rows-of-blocks worth of compressed bytes.
        const block = new Uint8Array(128).fill(7);
        /** @param {ReturnType<typeof rig>} r @param {number} width */
        const upload = (r, width)=>{
            const { context } = r;
            context.glGenTextures(1);
            context.glBindTexture(GL.TEXTURE_2D, 1);
            context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
            context.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0,
                GL.COMPRESSED_RGBA_S3TC_DXT1_EXT, width, 64, 0, 128, block);
            context.glEnable(GL.TEXTURE_2D);
            context.glBegin(GL.TRIANGLES);
            context.glVertex2f(0, 0);
            context.glVertex2f(8, 0);
            context.glVertex2f(8, 8);
            context.glEnd();
            return r.swap();
        };
        await upload(narrow, 2);
        await upload(wide, 4);

        const narrowSurface = narrow.gpu.of('createTexture')
            .find(c=>/gl-texture:1/.test(c.descriptor.label));
        assert.equal(narrowSurface.descriptor.format, 'rgba8unorm',
            'a 2-wide base is narrower than one block, so WebGPU refuses it as compressed');
        assert.equal(narrow.gpu.of('copyBufferToTexture').length, 0,
            'no staged, undecoded copy happened');
        assert.equal(narrow.gpu.of('writeTexture').length, 1,
            'the level travelled decoded instead');

        const wideSurface = wide.gpu.of('createTexture')
            .find(c=>/gl-texture:1/.test(c.descriptor.label));
        assert.equal(wideSurface.descriptor.format, 'bc1-rgba-unorm',
            'a 4-wide base is a whole block: it still takes the BC path');
        assert.equal(wide.gpu.of('writeTexture').length, 0, 'no decoded, unstaged upload happened');
    });

test('a sub-image write into a kept level falls that texture back to the decoded path',
    async()=>{
        const r = rig({ compressedTextures: true });
        const { context } = r;
        const block = new Uint8Array(16).fill(7);
        context.glGenTextures(1);
        context.glBindTexture(GL.TEXTURE_2D, 1);
        context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        context.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0,
            GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, 4, 4, 0, 16, block);
        context.glTexSubImage2D(GL.TEXTURE_2D, 0, 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE,
            Uint8Array.from([1, 2, 3, 4]));
        context.glEnable(GL.TEXTURE_2D);
        context.glBegin(GL.TRIANGLES);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
        await r.swap();

        const surface = r.gpu.of('createTexture')
            .find(c=>/gl-texture:1/.test(c.descriptor.label));
        assert.equal(surface.descriptor.format, 'rgba8unorm',
            'the rewritten level has no blocks to keep, so the whole texture falls back');
    });

/**
 * Loads one compressed 4x4 level as texture 1, draws a triangle with it and
 * swaps: what a texture's format is settled by.
 *
 * @param {ReturnType<typeof rig>} r @param {number} format @param {Uint8Array} block
 */
const drawCompressed = async(r, format, block)=>{
    const { context } = r;
    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    context.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, format, 4, 4, 0, block.length, block);
    assert.equal(context.glGetError(), GL.NO_ERROR, 'the compressed level loaded');
    context.glEnable(GL.TEXTURE_2D);
    context.glBegin(GL.TRIANGLES);
    context.glVertex2f(0, 0);
    context.glVertex2f(8, 0);
    context.glVertex2f(8, 8);
    context.glEnd();
    await r.swap();
    return r.gpu.of('createTexture').find(c=>/gl-texture:1/.test(c.descriptor.label));
};

/** A four-stop DXT1 block: its first endpoint the greater. */
const FOUR_STOP_DXT1 = Uint8Array.of(0x00, 0xf8, 0x1f, 0x00, 0x1b, 0x6c, 0xb1, 0xe4);

test('on a device with ASTC and no BC a texture of any S3TC format is of ASTC blocks', async()=>{
    const alpha = Uint8Array.of(0x10, 0xf0, 0x88, 0xc6, 0xfa, 0x88, 0xc6, 0xfa);
    const both = new Uint8Array(16);
    both.set(alpha);
    both.set(FOUR_STOP_DXT1, 8);
    for (const [format, kind, block] of
        /** @type {[number, import('../webgpu/internal/astc.js').BlockKind, Uint8Array][]} */ ([
            [GL.COMPRESSED_RGB_S3TC_DXT1_EXT, 'dxt1', FOUR_STOP_DXT1],
            [GL.COMPRESSED_RGBA_S3TC_DXT1_EXT, 'dxt1', FOUR_STOP_DXT1],
            [GL.COMPRESSED_RGBA_S3TC_DXT3_EXT, 'dxt3', both],
            [GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, 'dxt5', both],
        ]))
    {
        const r = rig({ astcTextures: true });
        const surface = await drawCompressed(r, format, block);
        assert.equal(surface.descriptor.format, 'astc-4x4-unorm');
        assert.equal(surface.descriptor.usage & r.backend.TextureUsage.RENDER_ATTACHMENT, 0,
            'a compressed surface never asks for a render attachment');
        assert.equal(r.gpu.of('writeTexture').length, 0, 'nothing went up decoded');
        const words = new Uint32Array(4);
        blocksToAstc(kind, block, 0, words, 0, 1);
        const expected = new Uint8Array(words.buffer);
        const copy = r.gpu.of('copyBufferToTexture').find(c=>
            c.destination.texture === surface.texture);
        assert.ok(copy, 'copied into the ASTC surface');
        const { buffer, offset } = copy.source;
        assert.deepEqual(buffer.bytes.slice(offset, offset + 16), expected,
            `${kind}: the transcoded block travelled through staging`);
        assert.deepEqual(r.renderer.diagnostics().transcoded,
            { levels: 1, blockBytes: BLOCK_BYTES[kind], astcBytes: 16 });
        assert.equal(r.renderer.diagnostics().decoded.levels, 0);
    }
});

test('a DXT1 texture with a texel of a block\'s fourth colour goes up decoded',
    async()=>{
        const fourth = Uint8Array.of(0x1f, 0x00, 0x00, 0xf8, 0x03, 0x00, 0x00, 0x00);
        for (const [format, block] of /** @type {[number, Uint8Array][]} */ ([
            [GL.COMPRESSED_RGBA_S3TC_DXT1_EXT, fourth],
            [GL.COMPRESSED_RGB_S3TC_DXT1_EXT, fourth],
        ]))
        {
            const r = rig({ astcTextures: true });
            const surface = await drawCompressed(r, format, block);
            assert.equal(surface.descriptor.format, 'rgba8unorm');
            assert.equal(r.gpu.of('writeTexture').length, 1, 'the level went up decoded');
            assert.equal(r.renderer.diagnostics().transcoded.levels, 0);
            assert.equal(r.renderer.diagnostics().decoded.levels, 1);
        }
    });

test('a device with BC takes DXT1 as BC1, whatever it says of ASTC', async()=>{
    const r = rig({ compressedTextures: true, astcTextures: true });
    const surface = await drawCompressed(r, GL.COMPRESSED_RGB_S3TC_DXT1_EXT, FOUR_STOP_DXT1);
    assert.equal(surface.descriptor.format, 'bc1-rgba-unorm');
});

test('with the depth test off a draw writes no depth, whatever the depth mask', async()=>{
    // glEnable(GL_DEPTH_TEST): "even if the depth buffer exists and the depth
    // mask is non-zero, the depth buffer is not updated if the depth test is
    // disabled". WebGPU writes under an 'always' compare, so the write has to
    // go off with the test.
    /** @param {boolean} tested */
    const drawWith = async tested=>{
        const r = rig();
        const { context } = r;
        if (tested)
        {
            context.glEnable(GL.DEPTH_TEST);
        }
        context.glDepthMask(1);
        context.glBegin(GL.TRIANGLES);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
        await r.swap();
        return r.gpu.of('createRenderPipeline')[0].descriptor.depthStencil;
    };

    const off = await drawWith(false);
    assert.equal(off.depthCompare, 'always');
    assert.equal(off.depthWriteEnabled, false);
    assert.equal((await drawWith(true)).depthWriteEnabled, true,
        'with the test on, the write is the mask');
});

test('a clear is a triangle under the scissor with the masks in its pipeline', async()=>{
    const r = rig();
    const { context } = r;
    context.glEnable(GL.SCISSOR_TEST);
    context.glScissor(4, 2, 8, 8);
    context.glColorMask(1, 1, 1, 0);
    context.glClearColor(0.5, 0.25, 0, 1);
    context.glClear(GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT);
    await r.swap();

    const draws = r.gpu.of('draw');
    assert.deepEqual(draws[0].args, [3, 1, 0], 'the clear, then the shown copy');
    // GL's box is from the bottom; the target's y runs down: 32 - 2 - 8 = 22.
    assert.deepEqual(r.gpu.of('setScissorRect').map(c=>c.rect).find(rect=>rect[0] === 4),
        [4, 22, 8, 8]);
    const pipeline = r.gpu.of('createRenderPipeline').find(p=>/clear/.test(p.descriptor.label));
    assert.equal(pipeline.descriptor.fragment.targets[0].writeMask, 0x7);
    assert.equal(pipeline.descriptor.depthStencil.depthWriteEnabled, true);
    assert.equal(pipeline.descriptor.depthStencil.stencilWriteMask, 0);
});

test('each clear draws through a pipeline of its own masks, whatever the clear before it',
    async()=>{
        const r = rig();
        const { context } = r;
        const masks = [GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT, GL.COLOR_BUFFER_BIT,
            GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT, GL.COLOR_BUFFER_BIT];
        for (const mask of masks)
        {
            context.glClear(mask);
        }
        await r.swap();
        const writes = r.gpu.of('setPipeline').map((/** @type {any} */ call)=>call.pipeline)
            .filter((/** @type {any} */ pipeline)=>/clear/.test(pipeline.descriptor.label))
            .map((/** @type {any} */ pipeline)=>pipeline.descriptor.depthStencil
                ?.depthWriteEnabled ?? false);
        assert.deepEqual(writes, [true, false, true, false],
            'the depth written only by the clears that clear it');
    });

test('a clear in a later frame takes the place of an indexed draw and is a clear, with none of '
    + 'its indices, vertices or bindings', async()=>{
    const r = rig();
    const { context } = r;
    triangle(r, 0x1000);
    context.glGenBuffersARB(1);
    context.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    context.glBufferDataARB(GL.ARRAY_BUFFER, 3 * STRIDE, 0x1000, GL.STATIC_DRAW);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
    r.words(0x2000, [0, 1, 2]);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    await r.swap();
    const from = r.gpu.calls.length;
    context.glClear(GL.COLOR_BUFFER_BIT);
    await r.swap();

    const frame = r.gpu.calls.slice(from);
    assert.equal(frame.filter(call=>call.op === 'drawIndexed').length, 0);
    assert.equal(frame.filter(call=>call.op === 'setVertexBuffer').length, 0);
    assert.deepEqual(frame.filter(call=>call.op === 'draw').map(call=>call.args),
        [[3, 1, 0], [3, 1, 0]], 'the clear, then the shown copy');
});

test('a draw in a later frame that samples fewer textures than the one before it in its place '
    + 'binds only its own', async()=>{
    /** @param {ReturnType<typeof rig>} r @param {number} units */
    const draw = (r, units)=>{
        const { context } = r;
        for (let unit = 0; unit < 2; unit++)
        {
            context.glActiveTextureARB(GL.TEXTURE0 + unit);
            if (unit < units)
            {
                context.glEnable(GL.TEXTURE_2D);
            }
            else
            {
                context.glDisable(GL.TEXTURE_2D);
            }
        }
        context.glBegin(GL.TRIANGLES);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
    };
    /** @param {ReturnType<typeof rig>} r */
    const textures = r=>{
        r.context.glGenTextures(2);
        for (let unit = 0; unit < 2; unit++)
        {
            r.context.glActiveTextureARB(GL.TEXTURE0 + unit);
            r.context.glBindTexture(GL.TEXTURE_2D, unit + 1);
            r.context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
            r.context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA,
                GL.UNSIGNED_BYTE, new Uint8Array(4 * 4 * 4).fill(0x80));
        }
    };
    /** The entries of the first group the frame from `from` on binds. @param {any} r @param {number} from */
    const bound = (r, from)=>r.gpu.calls.slice(from).find((/** @type {any} */ call)=>
        call.op === 'setBindGroup' && call.index === 0).group.descriptor.entries.length;
    const reused = rig();
    textures(reused);
    draw(reused, 2);
    await reused.swap();
    const from = reused.gpu.calls.length;
    draw(reused, 1);
    await reused.swap();
    const alone = rig();
    textures(alone);
    await alone.swap();
    const fresh = alone.gpu.calls.length;
    draw(alone, 1);
    await alone.swap();
    assert.equal(bound(reused, from), bound(alone, fresh));
    for (const units of [0, 2, 1, 0])
    {
        const start = reused.gpu.calls.length;
        draw(reused, units);
        await reused.swap();
        assert.equal(bound(reused, start), 1 + 2 * units, 'one uniform and a pair per unit');
    }
});

test('a draw in a later frame from fewer arrays than the one before it in its place binds only '
    + 'its own', async()=>{
    /** @param {ReturnType<typeof rig>} r @param {boolean} coloured */
    const draw = (r, coloured)=>{
        const { context } = r;
        context.glEnableClientState(GL.VERTEX_ARRAY);
        context.glBindBufferARB(GL.ARRAY_BUFFER, 1);
        context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
        if (coloured)
        {
            context.glEnableClientState(GL.COLOR_ARRAY);
            context.glBindBufferARB(GL.ARRAY_BUFFER, 2);
            context.glColorPointer(4, GL.UNSIGNED_BYTE, 4, 0);
        }
        else
        {
            context.glDisableClientState(GL.COLOR_ARRAY);
        }
        context.glDrawArrays(GL.TRIANGLES, 0, 3);
    };
    /** @param {ReturnType<typeof rig>} r */
    const buffers = r=>{
        triangle(r, 0x1000);
        r.context.glGenBuffersARB(2);
        r.context.glBindBufferARB(GL.ARRAY_BUFFER, 1);
        r.context.glBufferDataARB(GL.ARRAY_BUFFER, 3 * STRIDE, 0x1000, GL.STATIC_DRAW);
        r.context.glBindBufferARB(GL.ARRAY_BUFFER, 2);
        r.context.glBufferDataARB(GL.ARRAY_BUFFER, 12, 0x1000, GL.STATIC_DRAW);
    };
    /** @param {any} r @param {number} from */
    const slots = (r, from)=>r.gpu.calls.slice(from).filter((/** @type {any} */ call)=>
        call.op === 'setVertexBuffer').map((/** @type {any} */ call)=>call.slot);
    const reused = rig();
    buffers(reused);
    draw(reused, true);
    await reused.swap();
    const from = reused.gpu.calls.length;
    draw(reused, false);
    await reused.swap();
    const alone = rig();
    buffers(alone);
    await alone.swap();
    const fresh = alone.gpu.calls.length;
    draw(alone, false);
    await alone.swap();
    assert.deepEqual(slots(reused, from), slots(alone, fresh));
});

test('a pipeline is built once per state, across frames', async()=>{
    const r = rig();
    const { context } = r;
    const draw = ()=>{
        context.glBegin(GL.TRIANGLES);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
    };
    draw();
    await r.swap();
    context.glEnable(GL.BLEND);
    draw();
    draw();
    await r.swap();
    context.glDisable(GL.BLEND);
    draw();
    await r.swap();
    const diagnostics = r.renderer.diagnostics();
    assert.equal(diagnostics.draws, 4);
    assert.equal(diagnostics.pipelines, 3, 'unblended, blended, and the shown copy');
    assert.equal(r.gpu.count('createRenderPipeline'), 3);
    assert.equal(r.gpu.count('submit'), 3, 'one submit per swap');
    assert.equal(r.presented.length, 3);
    assert.match(r.presented[1].surface.label, /gl-shown\[1\]/, 'the shown copies alternate');
});

test('the viewport is set from the bottom-left box GL keeps, with the depth range', async()=>{
    const r = rig();
    const { context } = r;
    context.glViewport(2, 4, 16, 8);
    context.glDepthRange(0.1, 0.9);
    context.glBegin(GL.TRIANGLES);
    context.glVertex2f(0, 0);
    context.glVertex2f(8, 0);
    context.glVertex2f(8, 8);
    context.glEnd();
    await r.swap();
    const viewport = r.gpu.of('setViewport').map(c=>c.rect).find(rect=>rect[0] === 2);
    assert.deepEqual(viewport, [2, 32 - 4 - 8, 16, 8, 0.1, 0.9]);
});

test('a depth range run backwards is the viewport\'s range with the depth turned round',
    async()=>{
        // GL allows glDepthRange(1, 0); a WebGPU viewport must have its
        // minimum depth at or below its maximum, or the pass is invalid.
        const r = rig();
        const { context } = r;
        context.glDepthRange(0.9, 0.1);
        context.glBegin(GL.TRIANGLES);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
        await r.swap();
        const viewport = r.gpu.of('setViewport').map(c=>c.rect)
            .find(rect=>rect[4] !== 0 || rect[5] !== 1);
        assert.deepEqual(viewport?.slice(4), [0.1, 0.9]);
        const block = lastFixedBlock(r);
        assert.deepEqual([...block.subarray(UNIFORM.clipControl, UNIFORM.clipControl + 3)],
            [1, -0.5, 0.5], 'the vertex stage turns the depth round');

        context.glDepthRange(0.1, 0.9);
        context.glBegin(GL.TRIANGLES);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
        await r.swap();
        const forward = lastFixedBlock(r);
        assert.deepEqual([...forward.subarray(UNIFORM.clipControl, UNIFORM.clipControl + 3)],
            [1, 0.5, 0.5], 'and leaves a forward range alone');
    });

test('glClipControl: the origin turns y round, GL_ZERO_TO_ONE takes z as it is', async()=>{
    const r = rig();
    const { context } = r;
    /** @returns {Promise<number[]>} y's sign, z's and w's factors into z, of the last draw */
    const drawn = async()=>{
        context.glBegin(GL.TRIANGLES);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
        await r.swap();
        return [...lastFixedBlock(r).subarray(UNIFORM.clipControl, UNIFORM.clipControl + 3)];
    };
    assert.deepEqual(context.glGetIntegerv(GL.CLIP_ORIGIN), [GL.LOWER_LEFT]);
    assert.deepEqual(context.glGetIntegerv(GL.CLIP_DEPTH_MODE), [GL.NEGATIVE_ONE_TO_ONE]);
    context.glClipControl(GL.UPPER_LEFT, GL.ZERO_TO_ONE);
    assert.deepEqual(await drawn(), [-1, 1, 0], 'upside down, z as it is');
    context.glDepthRange(1, 0);
    assert.deepEqual(await drawn(), [-1, -1, 1], 'w - z for a backwards range');
    context.glClipControl(GL.LOWER_LEFT, GL.NEGATIVE_ONE_TO_ONE);
    assert.deepEqual(await drawn(), [1, -0.5, 0.5]);
    context.glClipControl(GL.LOWER_LEFT, GL.ZERO_TO_ONE);
    assert.deepEqual(await drawn(), [1, -1, 1], 'the depth mode alone is a change');
    context.glClipControl(GL.UPPER_LEFT + 7, GL.ZERO_TO_ONE);
    assert.equal(context.glGetError(), GL.INVALID_ENUM);
    context.glClipControl(GL.LOWER_LEFT, GL.LOWER_LEFT);
    assert.equal(context.glGetError(), GL.INVALID_ENUM);
    assert.deepEqual(context.glGetIntegerv(GL.CLIP_DEPTH_MODE), [GL.ZERO_TO_ONE],
        'a refused call changes nothing');
    context.glClipControl(GL.UPPER_LEFT, GL.ZERO_TO_ONE);
    context.glPushAttrib(GL.TRANSFORM_BIT);
    context.glClipControl(GL.LOWER_LEFT, GL.NEGATIVE_ONE_TO_ONE);
    context.glPopAttrib();
    assert.deepEqual(context.glGetIntegerv(GL.CLIP_ORIGIN), [GL.UPPER_LEFT],
        'kept by GL_TRANSFORM_BIT');
});

test('a read of depth on the device path is reported, not answered', ()=>{
    const r = rig();
    const { context } = r;
    context.glReadPixels(0, 0, 2, 2, GL.DEPTH_COMPONENT, GL.FLOAT);
    assert.ok(r.divergences.some(d=>/glReadPixels of depth was accepted and read zero/.test(d)));
});

test('the stencil test on the device path is not reported: the depth attachment carries it',
    ()=>{
        const r = rig();
        const { context } = r;
        context.glEnable(GL.STENCIL_TEST);
        assert.equal(r.divergences.some(d=>/stencil buffer/.test(d)), false);
    });

/** @param {ReturnType<typeof rig>} r a triangle, drawn under whatever stencil state is set */
async function drawTriangle(r){
    const { context } = r;
    context.glBegin(GL.TRIANGLES);
    context.glVertex2f(0, 0);
    context.glVertex2f(8, 0);
    context.glVertex2f(8, 8);
    context.glEnd();
    await r.swap();
}

test('GL_EXT_stencil_two_side: a back record set while the two-sided enable is off never '
    + 'reaches a draw -- the scene mirrors the front', async()=>{
    const r = rig();
    const { context } = r;
    context.glEnable(GL.STENCIL_TEST);
    context.glStencilFunc(GL.GEQUAL, 3, 0xff);
    context.glStencilOp(GL.KEEP, GL.KEEP, GL.REPLACE);
    // Selecting the back face and giving it different ops is legal with
    // GL_STENCIL_TEST_TWO_SIDE_EXT off (the selector does not depend on the
    // enable), but a draw's test only ever consults the front while it is
    // off, so this must never be what a pipeline is built from.
    context.glActiveStencilFaceEXT(GL.BACK);
    context.glStencilFunc(GL.ALWAYS, 9, 0xff);
    context.glStencilOp(GL.KEEP, GL.KEEP, GL.INCR_WRAP);
    context.glActiveStencilFaceEXT(GL.FRONT);
    await drawTriangle(r);
    const pipeline = r.gpu.of('createRenderPipeline')
        .find(p=>p.descriptor.depthStencil.stencilFront.compare === 'greater-equal');
    assert.ok(pipeline, 'the front ops reached a pipeline');
    assert.deepEqual(pipeline.descriptor.depthStencil.stencilBack,
        pipeline.descriptor.depthStencil.stencilFront,
        'the back face the draw never enabled must not carry the ops set on GL_BACK');
});

test('GL_EXT_stencil_two_side: the back face set through the selector survives the front\'s '
    + 'calls made before two-sided testing is on', async()=>{
    // A shadow volume's two faces, set as a stencil-shadow renderer sets them:
    // the back through the selector, then the front, and only then the
    // two-sided test and no culling. The front's calls set OpenGL 2.0's back
    // face, not the extension's.
    const r = rig();
    const { context } = r;
    context.glEnable(GL.STENCIL_TEST);
    context.glStencilFunc(GL.ALWAYS, 1, 0xff);
    context.glActiveStencilFaceEXT(GL.BACK);
    context.glStencilOp(GL.KEEP, GL.DECR_WRAP, GL.KEEP);
    context.glActiveStencilFaceEXT(GL.FRONT);
    context.glStencilOp(GL.KEEP, GL.INCR_WRAP, GL.KEEP);
    context.glEnable(GL.STENCIL_TEST_TWO_SIDE_EXT);
    await drawTriangle(r);
    const { depthStencil } = r.gpu.of('createRenderPipeline')
        .find(p=>p.descriptor.depthStencil?.stencilFront?.depthFailOp === 'increment-wrap')
        ?.descriptor ?? assert.fail('no pipeline took the front\'s ops');
    assert.equal(depthStencil.stencilFront.depthFailOp, 'increment-wrap');
    assert.equal(depthStencil.stencilBack.depthFailOp, 'decrement-wrap',
        'the back face took the front\'s increment before');
});

test('GL_EXT_stencil_two_side: a differing reference is not reported when the back face '
    + 'never reads it', async()=>{
    const r = rig();
    const { context } = r;
    context.glEnable(GL.STENCIL_TEST);
    context.glEnable(GL.STENCIL_TEST_TWO_SIDE_EXT);
    context.glStencilFunc(GL.GEQUAL, 5, 0xff);
    context.glActiveStencilFaceEXT(GL.BACK);
    context.glStencilFunc(GL.ALWAYS, 0, 0xff);
    await drawTriangle(r);
    assert.equal(r.divergences.some(d=>/different reference or mask/.test(d)), false,
        'GL_ALWAYS with the default KEEP ops never reads its reference');
});

test('GL_EXT_stencil_two_side: a differing reference the back face does read is reported',
    async()=>{
        const r = rig();
        const { context } = r;
        context.glEnable(GL.STENCIL_TEST);
        context.glEnable(GL.STENCIL_TEST_TWO_SIDE_EXT);
        context.glStencilFunc(GL.GEQUAL, 5, 0xff);
        context.glActiveStencilFaceEXT(GL.BACK);
        context.glStencilFunc(GL.GEQUAL, 9, 0xff);
        await drawTriangle(r);
        assert.ok(r.divergences.some(d=>/different reference or mask/.test(d)));
    });

/**
 * The one view of a single level the copy renders into, and its render pass.
 *
 * @param {ReturnType<typeof rig>} r
 */
function copyTarget(r){
    const view = r.gpu.of('createView')
        .find(c=>c.view.viewDescriptor.mipLevelCount === 1
            && c.view.viewDescriptor.baseMipLevel !== undefined);
    assert.ok(view, 'the copy made a view of one level');
    const pass = r.gpu.of('beginRenderPass')
        .find(p=>p.descriptor.colorAttachments[0].view === view.view);
    assert.ok(pass, 'the copy is a render pass into that view');
    return { view, pass };
}

/**
 * The copy's uniform block: the source rect, its offset and the source size.
 *
 * @param {ReturnType<typeof rig>} r
 */
function copyUniforms(r){
    const block = uniformBlocks(r)
        .find(w=>/uniforms/.test(w.buffer.descriptor.label)
            && w.size === COPY_UNIFORM_FLOATS * 4);
    assert.ok(block, 'the copy wrote a uniform block');
    const floats = new Float32Array(block.bytes.buffer, block.bytes.byteOffset,
        COPY_UNIFORM_FLOATS);
    return [...floats.subarray(0, 6)];
}

/**
 * The rows of RGBA a queue write gives the device, packed: a write hands
 * them from where they lie, a pitch apart (`layout.bytesPerRow`).
 *
 * @param {any} write @returns {number[]}
 */
const rowsOf = write=>{
    const rowBytes = write.size.width * 4;
    const pitch = write.layout.bytesPerRow ?? rowBytes;
    // The texels begin where the layout says: a caller hands its view and a place in it.
    const from = write.layout.offset ?? 0;
    /** @type {number[]} */
    const rows = [];
    for (let row = 0; row < write.size.height; row++)
    {
        rows.push(...write.bytes.subarray(from + row * pitch, from + row * pitch + rowBytes));
    }
    return rows;
};

/**
 * A texture with an 8x8 RGBA level, drawn once so the define itself is
 * uploaded.
 *
 * @param {ReturnType<typeof rig>} r
 * @returns {Promise<() => void>} draws the triangle again
 */
async function definedTexture(r){
    const { context } = r;
    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 8, 8, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(8 * 8 * 4));
    context.glEnable(GL.TEXTURE_2D);
    const draw = ()=>{
        context.glBegin(GL.TRIANGLES);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
    };
    draw();
    await r.swap();
    return draw;
}

test('a sub-image write uploads only its rectangle, at its own origin', async()=>{
    /** @type {number[]} */
    const held = [];
    /** @type {NonNullable<import('./gpu.js').GpuServices['holds']>} */
    const holds = (name, length)=>{
        const room = roomy.api.hold(name, length);
        held.push(length);
        return { ...room, release(){
            held.push(-length);
            room.release();
        } };
    };
    const r = rig({ holds });
    const { context } = r;
    const draw = await definedTexture(r);

    context.glTexSubImage2D(GL.TEXTURE_2D, 0, 2, 3, 4, 2, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(4 * 2 * 4).fill(9));
    draw();
    await r.swap();

    const uploads = r.gpu.of('writeTexture').filter(w=>w.destination.mipLevel === 0);
    assert.equal(uploads.length, 2, 'the full define, then the rectangle alone');
    const sub = uploads[1];
    assert.deepEqual([sub.destination.origin.x, sub.destination.origin.y], [2, 3]);
    assert.deepEqual(held, [], 'the rows go from where they lie: no room of the cache is held');
    assert.deepEqual(rowsOf(sub), new Array(4 * 2 * 4).fill(9),
        'only the rectangle\'s rows, not the whole level');
});

test('a sub-image write after a draw sampled the texture reaches only the draws after it',
    async()=>{
        // Each draw samples the texels as they stood when it was made. The
        // queue runs a direct write before a frame not yet flushed, so a
        // write after a draw of that frame keeps its place in it.
        const r = rig();
        const { context } = r;
        const draw = await definedTexture(r);
        const order = ()=>r.gpu.calls.map((/** @type {any} */ call)=>call.op)
            .filter((/** @type {string} */ op)=>/^(writeTexture|copyBufferToTexture|draw|submit)$/
                .test(op));
        /** @param {number} value */
        const write = value=>context.glTexSubImage2D(GL.TEXTURE_2D, 0, 0, 0, 2, 2, GL.RGBA,
            GL.UNSIGNED_BYTE, new Uint8Array(2 * 2 * 4).fill(value));
        const before = order().length;

        draw();
        write(1);
        draw();
        await r.swap();
        assert.deepEqual(order().slice(before),
            ['draw', 'copyBufferToTexture', 'draw', 'draw', 'submit'],
            'the write lands between the two draws (the last draw shows the frame)');

        // A new pipeline leaves this frame waiting while the next is recorded.
        context.glEnable(GL.BLEND);
        context.glBlendFunc(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA);
        draw();
        r.renderer.present(context);
        assert.ok(r.renderer.settled() instanceof Promise);
        write(2);
        draw();
        await r.swap();
        assert.deepEqual(order().slice(before + 5),
            ['draw', 'draw', 'submit', 'copyBufferToTexture', 'draw', 'draw', 'submit'],
            'a frame still waiting for the queue does not see the next frame\'s write');

        write(3);
        draw();
        await r.swap();
        assert.deepEqual(order().slice(before + 12), ['writeTexture', 'draw', 'draw', 'submit'],
            'once nothing unflushed samples it, a write goes straight to the queue');
    });

test('a write placed among a frame\'s commands goes straight into cache storage',
    async()=>{
        const cache = roomy.api.owner('texels');
        assert.ok(cache, 'the fixture has to open its cache owner');
        /** @type {number[]} */
        const saved = [];
        /** @type {import('../internal/texel-store.js').TexelCache} */
        const texelCache = { ...cache, fill(key, length, write){
            return cache.space.fill(key, length, into=>{
                write(into);
                saved.push(into.byteLength, into[0]);
            });
        } };
        const r = rig({ texelCache });
        const { context } = r;
        const draw = await definedTexture(r);
        /** Uint8Array copies made while `body` runs. @param {() => void} body */
        const copiesIn = body=>{
            const slice = Uint8Array.prototype.slice;
            let copies = 0;
            Uint8Array.prototype.slice = /** @this {Uint8Array} @param {number} [start] @param {number} [end] */ function(start, end){
                copies++;
                return slice.call(this, start, end);
            };
            try
            {
                body();
            }
            finally
            {
                Uint8Array.prototype.slice = slice;
            }
            return copies;
        };
        /** @param {number} x @param {number} width @param {number} value */
        const write = (x, width, value)=>context.glTexSubImage2D(GL.TEXTURE_2D, 0, x, 0,
            width, 2, GL.RGBA, GL.UNSIGNED_BYTE, new Uint8Array(width * 2 * 4).fill(value));

        draw();
        write(1, 3, 5);
        assert.equal(copiesIn(draw), 0, 'a rectangle packed for the upload is its own already');
        write(0, 8, 6);
        assert.equal(copiesIn(draw), 0, 'whole rows need no intermediate copy');
        assert.deepEqual(saved, [3 * 2 * 4, 5, 8 * 2 * 4, 6]);
        await r.swap();
        // The two share a staging buffer: each copy reads its own bytes, by its offset.
        const staged = r.gpu.of('copyBufferToTexture').slice(-2).map((/** @type {any} */ copy)=>
            copy.source.buffer.bytes[copy.source.offset ?? 0]);
        assert.deepEqual(staged, [5, 6], 'both writes went up, staged, in their order');
    });

test('two overlapping sub-image writes go up in the order written, nothing around them',
    async()=>{
        const r = rig();
        const { context } = r;
        const draw = await definedTexture(r);

        context.glTexSubImage2D(GL.TEXTURE_2D, 0, 1, 1, 3, 3, GL.RGBA, GL.UNSIGNED_BYTE,
            new Uint8Array(3 * 3 * 4).fill(1));
        context.glTexSubImage2D(GL.TEXTURE_2D, 0, 2, 2, 3, 3, GL.RGBA, GL.UNSIGNED_BYTE,
            new Uint8Array(3 * 3 * 4).fill(2));
        draw();
        await r.swap();

        const uploads = r.gpu.of('writeTexture').filter(w=>w.destination.mipLevel === 0);
        // The level's texels were let go after the define: one rectangle
        // around both would send (4,1) and (1,4), which nothing wrote.
        assert.deepEqual(uploads.slice(1).map(w=>[w.destination.origin.x,
            w.destination.origin.y, rowsOf(w).length]), [[1, 1, 36], [2, 2, 36]]);
        assert.deepEqual(rowsOf(uploads[2]), [...new Uint8Array(36).fill(2)],
            'the later write last, whole');
    });

test('a full redefine after a sub-write uploads the whole level again', async()=>{
    const r = rig();
    const { context } = r;
    const draw = await definedTexture(r);

    context.glTexSubImage2D(GL.TEXTURE_2D, 0, 2, 3, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(4).fill(9));
    context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 8, 8, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(8 * 8 * 4));
    draw();
    await r.swap();

    const uploads = r.gpu.of('writeTexture').filter(w=>w.destination.mipLevel === 0);
    assert.equal(uploads.length, 2, 'the original define, then the redefine');
    assert.equal(uploads[1].bytes.length, 8 * 8 * 4, 'the redefine sent the whole level');
});

test('glCopyTexSubImage2D renders the framebuffer rect into a view of the level', async()=>{
    const r = rig();
    const { context } = r;
    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 8, 8, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(8 * 8 * 4));
    context.glTexImage2D(GL.TEXTURE_2D, 1, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(4 * 4 * 4));
    context.glEnable(GL.TEXTURE_2D);
    const draw = ()=>{
        context.glBegin(GL.TRIANGLES);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(8, 8);
        context.glEnd();
    };
    draw();
    // Framebuffer (3,4) 2x2, from the bottom -> level 1 at (1,1).
    context.glCopyTexSubImage2D(GL.TEXTURE_2D, 1, 1, 1, 3, 4, 2, 2);
    draw();
    await r.swap();

    const { view, pass } = copyTarget(r);
    assert.equal(view.view.viewDescriptor.baseMipLevel, 1, 'a view of the level copied into');
    assert.equal(view.view.viewDescriptor.dimension, '2d');
    const scissor = r.gpu.of('setScissorRect').filter(c=>c.pass === pass.pass).map(c=>c.rect);
    assert.ok(scissor.some(rect=>rect.join() === [1, 1, 2, 2].join()),
        `the scissor is the destination rect, got ${JSON.stringify(scissor)}`);
    assert.deepEqual(copyUniforms(r), [3, 4, 1, 1, 64, 32]);
    // The level the copy wrote is uploaded by the first draw alone: the draw
    // after the copy finds it clean and leaves the device's bytes alone.
    const uploads = r.gpu.of('writeTexture').filter(w=>w.destination.mipLevel === 1);
    assert.equal(uploads.length, 1, 'the level was uploaded once, before the copy');
    assert.ok(r.gpu.calls.indexOf(uploads[0]) < r.gpu.calls.indexOf(view),
        'the upload precedes the copy; the later draw uploaded nothing over it');
});

test('glCopyTexImage2D gives a level a shape and copies the framebuffer into it', async()=>{
    const r = rig();
    const { context } = r;
    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    // Framebuffer (2,3) 8x8, from the bottom -> a whole new level.
    context.glCopyTexImage2D(GL.TEXTURE_2D, 0, GL.RGB8, 2, 3, 8, 8, 0);
    context.glEnable(GL.TEXTURE_2D);
    context.glBegin(GL.TRIANGLES);
    context.glVertex2f(0, 0);
    context.glVertex2f(8, 0);
    context.glVertex2f(8, 8);
    context.glEnd();
    await r.swap();

    const { view, pass } = copyTarget(r);
    assert.equal(view.view.viewDescriptor.baseMipLevel, 0);
    const scissor = r.gpu.of('setScissorRect').filter(c=>c.pass === pass.pass).map(c=>c.rect);
    assert.ok(scissor.some(rect=>rect.join() === [0, 0, 8, 8].join()),
        'the scissor covers the whole level');
    assert.deepEqual(copyUniforms(r), [2, 3, 0, 0, 64, 32]);
    // Defined with a shape and no texels, and not marked dirty: the copy, not
    // an upload of these absent texels, is what fills the level.
    const stored = context.shareGroup.textures.objects.get(1).levels.get(0);
    assert.equal(stored.texels, null);
    assert.equal(context.glGetError(), GL.NO_ERROR);
});

// --- ARB programs on the device path ---

/** A vertex program: the MVP transform, an env tint, one coordinate set. */
const VERTEX_PROGRAM = `!!ARBvp1.0
TEMP clip;
PARAM mvp[4] = { state.matrix.mvp };
PARAM tint = program.env[2];
DP4 clip.x, vertex.position, mvp[0];
DP4 clip.y, vertex.position, mvp[1];
DP4 clip.z, vertex.position, mvp[2];
DP4 clip.w, vertex.position, mvp[3];
MOV result.position, clip;
MUL result.color, vertex.color, tint;
MOV result.texcoord[0], vertex.texcoord[0];
END
`;

/** A fragment program: one texture sample scaled by a local parameter. */
const FRAGMENT_PROGRAM = `!!ARBfp1.0
TEMP texel;
PARAM scale = program.local[1];
TEX texel, fragment.texcoord[0], texture[0], 2D;
MUL result.color, texel, scale;
END
`;

/**
 * @param {ReturnType<typeof rig>} r
 * @param {number} at
 * @param {string} text
 */
function putProgram(r, at, text){
    r.bytes.set(new TextEncoder().encode(text), at);
    return text.length;
}

/**
 * Three vertices of 48 bytes: a position, a colour and a texture coordinate,
 * in a buffer object, with both programs loaded, bound and enabled and the
 * fragment program's texture bound but its unit not enabled.
 *
 * @param {ReturnType<typeof rig>} r
 */
function programRig(r){
    const { context } = r;
    for (let i = 0; i < 3; i++)
    {
        r.floats(0x1000 + i * 48, [i * 8, i * 4, 0]);
        r.floats(0x1000 + i * 48 + 12, [1, 0.5, 0.25, 1]);
        r.floats(0x1000 + i * 48 + 28, [i * 0.5, 0]);
    }
    context.glGenBuffersARB(1);
    context.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    context.glBufferDataARB(GL.ARRAY_BUFFER, 3 * 48, 0x1000, GL.STATIC_DRAW);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glEnableClientState(GL.COLOR_ARRAY);
    context.glEnableClientState(GL.TEXTURE_COORD_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, 48, 0);
    context.glColorPointer(4, GL.FLOAT, 48, 12);
    context.glTexCoordPointer(2, GL.FLOAT, 48, 28);
    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(4 * 4 * 4).fill(0x80));
    context.glGenProgramsARB(2);
    context.glBindProgramARB(GL.VERTEX_PROGRAM_ARB, 1);
    context.glProgramStringARB(GL.VERTEX_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
        putProgram(r, 0x3000, VERTEX_PROGRAM), 0x3000);
    context.glBindProgramARB(GL.FRAGMENT_PROGRAM_ARB, 2);
    context.glProgramStringARB(GL.FRAGMENT_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
        putProgram(r, 0x4000, FRAGMENT_PROGRAM), 0x4000);
    assert.equal(context.glGetError(), GL.NO_ERROR);
    context.glProgramEnvParameter4fARB(GL.VERTEX_PROGRAM_ARB, 2, [1, 0.5, 0.25, 1]);
    context.glProgramLocalParameter4fARB(GL.FRAGMENT_PROGRAM_ARB, 1, [0.25, 0.5, 0.75, 1]);
    context.glEnable(GL.VERTEX_PROGRAM_ARB);
    context.glEnable(GL.FRAGMENT_PROGRAM_ARB);
    r.words(0x2000, [0, 1, 2]);
}

test('a program parameter on its way to the GPU keeps a NaN\'s bits', async()=>{
    const r = rig();
    programRig(r);
    // Signalling NaNs: patterns a JavaScript number does not carry.
    const [local, env] = [[0x7f812345, 0xff800001, 0x7fa00000, 0xffffffff],
        [0xff800002, 0x7f800003, 0x7f800004, 0xffbfffff]].map(bits=>new Uint32Array(bits));
    r.context.glProgramLocalParameter4fARB(GL.FRAGMENT_PROGRAM_ARB, 1,
        /** @type {any} */ (new Float32Array(local.buffer)));
    r.context.glProgramEnvParameter4fARB(GL.VERTEX_PROGRAM_ARB, 2,
        /** @type {any} */ (new Float32Array(env.buffer)));
    r.context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    r.renderer.present(r.context);
    await r.renderer.settled();
    const sent = r.gpu.of('writeBuffer').map(({ bytes })=>Buffer.from(bytes));
    for (const given of [local, env])
    {
        assert.ok(sent.some(bytes=>bytes.includes(Buffer.from(given.buffer))),
            [...given].map(word=>word.toString(16)).join());
    }
});

/** @param {ReturnType<typeof rig>} r */
function recordPrograms(r, seed = 41){
    const c = r.context;
    const random = ()=>((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
    for (let i = 0; i < 1000; i++)
    {
        c.glLoadIdentity();
        c.glTranslatef(random(), random(), random());
        c.glProgramLocalParameter4fARB(GL.FRAGMENT_PROGRAM_ARB, 1, [random(), random(), i, 1]);
        c.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    }
}

test('a size, a width, a broken or a smooth line the device does not draw is said, once each', ()=>{
    const r = rig();
    const { context, divergences } = r;
    programRig(r);
    context.glDisable(GL.VERTEX_PROGRAM_ARB);
    context.glDisable(GL.FRAGMENT_PROGRAM_ARB);
    const draw = (/** @type {number} */ mode)=>{
        divergences.splice(0);
        context.glDrawElements(mode, mode === GL.LINES ? 2 : 3, GL.UNSIGNED_INT, 0x2000);
        context.glDrawElements(mode, mode === GL.LINES ? 2 : 3, GL.UNSIGNED_INT, 0x2000);
        return divergences.join();
    };
    const MODES = [GL.POINTS, GL.LINES, GL.TRIANGLES];
    assert.deepEqual(MODES.map(draw), ['', '', ''], 'one pixel, whole, not smooth');
    /** @type {[() => void, number, RegExp][]} */
    const asked = [
        [()=>context.glPointSize(4), GL.POINTS, /^points of another size/],
        [()=>context.glEnable(GL.POINT_SMOOTH), GL.POINTS, /^smooth points/],
        [()=>context.glLineWidth(3), GL.LINES, /^lines of another width/],
        [()=>context.glEnable(GL.LINE_STIPPLE), GL.LINES, /^stippled lines/],
        [()=>context.glEnable(GL.LINE_SMOOTH), GL.LINES, /^smooth lines/],
        [()=>context.glEnable(GL.POLYGON_SMOOTH), GL.TRIANGLES, /^smooth polygons/],
    ];
    for (const [set, mode, said] of asked)
    {
        set();
        const heard = MODES.map(draw);
        heard.forEach((text, k)=>(MODES[k] === mode ? assert.match(text, said)
            : assert.equal(text, '', 'said of the primitive it is about')));
    }
    context.glEnable(GL.VERTEX_PROGRAM_ARB);
    context.glProgramStringARB(GL.VERTEX_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
        putProgram(r, 0x3000, '!!ARBvp1.0\nMOV result.position, vertex.position;\n'
            + 'MOV result.pointsize.x, program.env[2].x;\nEND\n'), 0x3000);
    assert.equal(draw(GL.POINTS), '', 'a size a program writes is not used until it is enabled');
    context.glEnable(GL.VERTEX_PROGRAM_POINT_SIZE_ARB);
    assert.match(draw(GL.POINTS), /^points sized by a vertex program/);
});

/**
 * The shader and the fixed block of a draw made after `set`, a vertex and a fragment program's
 * text in place of the rig's where one is given, null for the fixed stage.
 *
 * @param {ReturnType<typeof rig>} r @param {string | null | undefined} vertex
 * @param {string | null | undefined} fragment @param {(context: any) => void} [set]
 */
async function drawnBy(r, vertex, fragment, set = ()=>{}){
    const { context } = r;
    for (const [target, kind, text, at] of /** @type {const} */ ([
        [GL.VERTEX_PROGRAM_ARB, 'vp', vertex, 0x3000],
        [GL.FRAGMENT_PROGRAM_ARB, 'fp', fragment, 0x4000]]))
    {
        context[text === null ? 'glDisable' : 'glEnable'](target);
        if (text)
        {
            context.glProgramStringARB(target, GL.PROGRAM_FORMAT_ASCII_ARB,
                putProgram(r, at, `!!ARB${kind}1.0\n${text}END\n`), at);
        }
    }
    set(context);
    assert.equal(context.glGetError(), GL.NO_ERROR);
    const before = r.gpu.calls.length;
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    await r.swap();
    const calls = r.gpu.calls.slice(before);
    const pipeline = calls.find((/** @type {any} */ call)=>call.op === 'setPipeline').pipeline;
    return { code: /** @type {string} */ (pipeline.descriptor.vertex.module.descriptor.code),
        block: lastFixedBlock({ gpu: { of: ()=>calls.filter((/** @type {any} */ call)=>
            call.op === 'setBindGroup' && call.resolved.some(isFixed)) } }) };
}
const MOVED = 'MOV result.position, vertex.position;\n';
const COLOURED = `${MOVED}MOV result.color, vertex.color;\n`;
const PASSED = 'MOV result.color, fragment.color;\n';

test('fog under a vertex program goes by the coordinate it writes (ARB_vertex_program 3.10)',
    async()=>{
        const r = rig();
        programRig(r);
        const foggy = `${COLOURED}MOV result.fogcoord.x, vertex.position.z;\n`;
        const fogOn = (/** @type {any} */ c)=>c.glEnable(GL.FOG);
        const fixed = await drawnBy(r, foggy, null, fogOn);
        assert.match(fixed.code, /var resultFogCoord = vec4f\(/, 'a vector, as it is written');
        assert.match(fixed.code, /resultFogCoord\.x = /);
        assert.match(fixed.code, /let c = resultFogCoord\.x;\n {4}out\.fog = clamp\(exp\(/);
        const { code } = await drawnBy(r, foggy, 'MOV result.color, fragment.fogcoord;\n');
        assert.match(code, /out\.fogCoord = c;/);
        assert.match(code, /vec4f\(input\.fogCoord, 0\.0, 0\.0, 1\.0\)/, '(f, 0, 0, 1)');
    });

test('a fragment program\'s fog reads the fog state with GL_FOG off'
    + ' (ARB_fragment_program 3.11.4.5.1)', async()=>{
    const r = rig();
    programRig(r);
    const { code, block } = await drawnBy(r, null, `OPTION ARB_fog_linear;\n${PASSED}`, c=>{
        c.glFogf(GL.FOG_START, 2);
        c.glFogf(GL.FOG_END, 9);
        c.glFogfv(GL.FOG_COLOR, [0.25, 0.5, 0.75, 1]);
        c.glFogCoordfEXT(3);
    });
    assert.deepEqual([...block.subarray(UNIFORM.fogParams, UNIFORM.fogParams + 4)],
        [1, 2, 9, 3]);
    assert.deepEqual([...block.subarray(UNIFORM.fogColor, UNIFORM.fogColor + 3)],
        [0.25, 0.5, 0.75]);
    assert.match(code, /let c = abs\(eyePosition\.z/, 'the distance, as the source says');
    // The source alone changes: another pipeline of the same program.
    const given = await drawnBy(r, null, undefined, c=>
        c.glFogf(GL.FOG_COORDINATE_SOURCE, GL.FOG_COORDINATE));
    assert.match(given.code, /let c = uniforms\.fogParams\.w;/);
});

test('the colours of a vertex program are flat, clamped and two-sided as the fixed stage\'s are'
    + ' (2.1 sections 2.14.6 and 2.14.7, ARB_vertex_program 2.14.3.7)', async()=>{
    const r = rig();
    programRig(r);
    const sided = `${MOVED}MOV result.color.front, vertex.color;\n`
        + 'MOV result.color.back, program.env[2];\n';
    const smooth = await drawnBy(r, sided, PASSED);
    assert.doesNotMatch(smooth.code, /interpolate\(flat\)|backColor|facing/,
        'the back colour is dropped, not written over the front one');
    assert.match(smooth.code, /out\.color = clamp\(out\.color, vec4f\(0\.0\), vec4f\(1\.0\)\);/);
    const flat = await drawnBy(r, undefined, undefined, c=>c.glShadeModel(GL.FLAT));
    assert.match(flat.code, /@interpolate\(flat\) color: vec4f/);
    for (const fragment of [undefined, null])
    {
        const { code } = await drawnBy(r, undefined, fragment, c=>
            c.glEnable(GL.VERTEX_PROGRAM_TWO_SIDE_ARB));
        assert.match(code, /@interpolate\(flat\) backColor: vec4f/);
        assert.match(code, /if \(!facing\)\n {4}\{\n {8}input\.color = given\.backColor;/);
        assert.match(code, /out\.backColor = clamp\(out\.backColor/);
    }
    const lit = await drawnBy(r, `${COLOURED}MOV result.color.secondary, vertex.color;\n`, null,
        c=>{
            c.glEnable(GL.LIGHTING);
            c.glLightModelf(GL.LIGHT_MODEL_COLOR_CONTROL, GL.SEPARATE_SPECULAR_COLOR);
        });
    assert.doesNotMatch(lit.code, /input\.secondary\.rgb/, 'no colour sum but GL_COLOR_SUM\'s');
    const summed = await drawnBy(r, undefined, null, c=>c.glEnable(GL.COLOR_SUM));
    assert.match(summed.code, /input\.secondary\.rgb/);
});

test('a position-invariant vertex program is clipped by the user\'s planes, another is not'
    + ' (ARB_vertex_program 2.11)', async()=>{
    const r = rig();
    programRig(r);
    const planes = (/** @type {any} */ c)=>{
        c.glEnable(GL.CLIP_PLANE0);
        c.glClipPlane(GL.CLIP_PLANE0, [0, 1, 0, 0.5]);
    };
    const { code, block } = await drawnBy(r, 'OPTION ARB_position_invariant;\n'
        + 'MOV result.color, vertex.color;\n', null, planes);
    assert.match(code, /out\.clipLow = vec4f\(dot\(eyePosition, uniforms\.clipPlanes\[0\]\)/);
    assert.match(code, /input\.clipLow < vec4f\(0\.0\)/);
    assert.deepEqual([...block.subarray(UNIFORM.clipPlanes, UNIFORM.clipPlanes + 4)],
        [0, 1, 0, 0.5]);
    assert.doesNotMatch((await drawnBy(r, COLOURED, null)).code, /clipLow/);
});

test('programs that use none of the fixed stages\' state pay only the clamp of their colours',
    async()=>{
        const r = rig();
        programRig(r);
        const { code } = await drawnBy(r, undefined, undefined);
        const body = code.slice(code.indexOf('fn vertexMain'));
        const end = body.slice(body.lastIndexOf('out.position ='), body.indexOf('return out;'));
        assert.equal(end.split('\n').slice(1).map(line=>line.trim()).join('\n'),
            'out.color = clamp(out.color, vec4f(0.0), vec4f(1.0));\n'
            + 'out.secondary = clamp(out.secondary, vec4f(0.0), vec4f(1.0));\n');
        assert.doesNotMatch(code, /clipLow|backColor|facing|resultFogCoord/);
    });

test('changing matrices and ARB parameters need no temporary blocks or staging copies',
    async t=>{
        const r = rig();
        programRig(r);
        const sizes = [UNIFORM.floats, 20, 4];
        const made = [0, 0, 0];
        const copied = [0, 0, 0];
        const Float = Float32Array;
        const set = Float.prototype.set;
        globalThis.Float32Array = new Proxy(Float, {
            construct(target, args){
                const result = Reflect.construct(target, args);
                const index = sizes.indexOf(result.length);
                if (index >= 0 && typeof args[0] === 'number')
                {
                    made[index]++;
                }
                return result;
            },
        });
        /** @param {ArrayLike<number>} source @param {number} [offset] */
        Float.prototype.set = function(source, offset){
            const index = sizes.indexOf(source.length);
            if (index >= 0 && source instanceof Float && this.length > UNIFORM.floats)
            {
                copied[index]++;
            }
            set.call(this, source, offset);
        };
        try
        {
            recordPrograms(r);
            await r.swap();
        }
        finally
        {
            globalThis.Float32Array = Float;
            Float.prototype.set = set;
        }
        t.diagnostic(JSON.stringify({ sizes, made, copied }));
        assert.equal(uniformBlocks(r).length, 3000);
        assert.deepEqual({ made, copied }, { made: [0, 0, 0], copied: [0, 0, 0] });
    });

test('a draw under both programs keeps its block where only what the fixed stages read changed',
    async()=>{
        const r = rig();
        programRig(r);
        const { context } = r;
        const draw = ()=>context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
        const built = ()=>r.renderer.diagnostics().uniformsBuilt;
        draw();
        context.glMatrixMode(GL.TEXTURE);
        context.glTranslatef(0.5, 0, 0);
        context.glMatrixMode(GL.MODELVIEW);
        context.glTexEnvfv(GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, [0.5, 0, 0, 1]);
        draw();
        assert.equal(built(), 1, 'no program reads a texture matrix or an environment colour');
        context.glTranslatef(1, 0, 0);
        draw();
        assert.equal(built(), 1, 'the vertex program takes its matrix as parameters');
        context.glEnable(GL.TEXTURE_2D);
        context.glTexEnvi(GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, GL.BLEND);
        context.glDisable(GL.VERTEX_PROGRAM_ARB);
        context.glDisable(GL.FRAGMENT_PROGRAM_ARB);
        draw();
        assert.equal(built(), 2, 'the fixed stages read what the programs\' block left out');
        await r.swap();
        const last = lastFixedBlock(r);
        assert.equal(last[UNIFORM.textureMatrix + 12], 0.5);
        assert.equal(last[UNIFORM.envColor], 0.5);
        assert.equal(last[UNIFORM.modelView + 12], 1);
    });

test('seeded draws fixed, half and wholly under programs, of two contexts in turns, are given'
    + ' what each reads', async()=>{
    const r = rig();
    const second = createGlContext({ run: glRun, holds: roomy.api.hold,
        memory: { guest: portOver(r.bytes) }, gpu: r.renderer,
        divergence: detail=>r.divergences.push(detail) });
    second.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24 });
    let seed = 977;
    const below = (/** @type {number} */ n)=>{
        seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
        return Math.floor(seed / 2 ** 32 * n);
    };
    const eighths = ()=>(1 + below(4)) / 8;
    /** A context, and its state as the test keeps it: matrices that only scale, so a product is
     * one of numbers. @param {any} context
     * @param {boolean} invariant  whether its vertex program reads the product matrix */
    const sideOf = (context, invariant)=>{
        programRig({ ...r, context });
        if (invariant)
        {
            context.glProgramStringARB(GL.VERTEX_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
                putProgram(r, 0x3000, '!!ARBvp1.0\nOPTION ARB_position_invariant;\n'
                    + 'MOV result.color, vertex.color;\nEND\n'), 0x3000);
            assert.equal(context.glGetError(), GL.NO_ERROR);
        }
        context.glEnable(GL.TEXTURE_2D);
        context.glEnable(GL.DEPTH_TEST);
        context.glTexEnvi(GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, GL.BLEND);
        context.glDisableClientState(GL.COLOR_ARRAY);
        const now = { invariant, projection: 1, modelview: 1, texture: 1, env: 0, colour: 1,
            vertex: true, fragment: true, textured: true, blend: true, clip: false, plane: 0,
            lit: false, ambient: 0, tested: false, reference: 0 };
        const scaled = (/** @type {number} */ mode, /** @type {number} */ by)=>{
            context.glMatrixMode(mode);
            context.glLoadIdentity();
            context.glScalef(by, by, by);
        };
        scaled(GL.PROJECTION, 1);
        scaled(GL.MODELVIEW, 1);
        return { context, now, scaled, expected: /** @type {(typeof now)[]} */ ([]) };
    };
    const sides = [sideOf(r.context, false), sideOf(second, true)];
    for (let step = 0; step < 6000; step++)
    {
        const { context, now, scaled, expected } = sides[below(2)];
        const roll = below(15);
        /** @param {'vertex' | 'fragment' | 'textured' | 'clip' | 'lit' | 'tested'} what @param {number} cap */
        const turned = (what, cap)=>{
            now[what] = below(2) === 1;
            context[now[what] ? 'glEnable' : 'glDisable'](cap);
        };
        if (roll === 0)
        {
            scaled(GL.PROJECTION, now.projection = eighths());
        }
        else if (roll === 1)
        {
            scaled(GL.MODELVIEW, now.modelview = eighths());
        }
        else if (roll === 2)
        {
            scaled(GL.TEXTURE, now.texture = eighths());
        }
        else if (roll === 3)
        {
            now.env = eighths();
            context.glTexEnvfv(GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, [now.env, 0, 0, 1]);
        }
        else if (roll === 4)
        {
            now.colour = eighths();
            context.glColor4f(now.colour, 0, 0, 1);
        }
        else if (roll === 5)
        {
            turned('vertex', GL.VERTEX_PROGRAM_ARB);
        }
        else if (roll === 6)
        {
            turned('fragment', GL.FRAGMENT_PROGRAM_ARB);
        }
        else if (roll === 7)
        {
            turned('textured', GL.TEXTURE_2D);
            now.blend = below(2) === 1;
            context.glTexEnvi(GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE,
                now.blend ? GL.BLEND : GL.MODULATE);
        }
        else if (roll === 8)
        {
            turned('clip', GL.CLIP_PLANE0);
            now.plane = eighths();
            context.glClipPlane(GL.CLIP_PLANE0, [0, 0, 0, now.plane]);
        }
        else if (roll === 10)
        {
            turned('tested', GL.ALPHA_TEST);
            now.reference = eighths();
            context.glAlphaFunc(GL.GREATER, now.reference);
        }
        else if (roll === 9)
        {
            turned('lit', GL.LIGHTING);
            now.ambient = eighths();
            context.glLightModelfv(GL.LIGHT_MODEL_AMBIENT, [now.ambient, 0, 0, 1]);
        }
        else
        {
            // Another depth test than the last draw's: two alike would be joined.
            context.glDepthFunc(expected.length % 2 ? GL.LESS : GL.LEQUAL);
            context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
            expected.push({ ...now });
        }
    }
    // Each context's frame is replayed whole, the first's before the second's.
    r.renderer.present(r.context);
    r.renderer.present(second);
    await r.renderer.settled();
    const expected = sides.flatMap(side=>side.expected);
    const { uniformsBuilt, uniformsReused } = r.renderer.diagnostics();
    assert.ok(uniformsBuilt > 100 && uniformsReused > 100, `${uniformsBuilt} ${uniformsReused}`);
    assert.deepEqual(r.divergences, []);
    // The fixed block bound at each draw.
    /** @type {Float32Array[]} */
    const given = [];
    /** @type {any} */
    let block = null;
    for (const call of r.gpu.calls)
    {
        if (call.op === 'setBindGroup')
        {
            block = call.resolved.find(isFixed) ?? block;
        }
        else if (call.op === 'drawIndexed')
        {
            given.push(new Float32Array(block.range.buffer, block.range.byteOffset,
                block.size / 4));
        }
    }
    assert.equal(given.length, expected.length, 'no two draws were joined');
    given.forEach((at, k)=>{
        const { invariant, projection, modelview, texture, env, colour, vertex, fragment, textured,
            blend, clip, plane, lit, ambient, tested, reference } = expected[k];
        const read = [at[UNIFORM.color]];
        const kept = [colour];
        /** @param {boolean} reads @param {number} field @param {number} value */
        const check = (reads, field, value)=>{
            if (reads)
            {
                read.push(at[field]);
                kept.push(value);
            }
        };
        check(!vertex || invariant, UNIFORM.modelViewProjection, projection * modelview);
        check(!vertex, UNIFORM.modelView, modelview);
        check(!vertex && textured, UNIFORM.textureMatrix, texture);
        check(!fragment && textured && blend, UNIFORM.envColor, env);
        check((!vertex || invariant) && clip, UNIFORM.clipPlanes + 3, plane);
        check(!vertex && lit, UNIFORM.lightModelAmbient, ambient);
        check(tested, UNIFORM.misc, reference);
        assert.deepEqual(read, kept, `draw ${k}`);
    });
});

test('a swap submits ready pipelines in order without a pending replay', async()=>{
    const r = rig();
    const { context, renderer } = r;
    context.glClear(GL.COLOR_BUFFER_BIT);
    renderer.present(context);
    const building = renderer.settled();
    assert.ok(building instanceof Promise);
    context.glClear(GL.COLOR_BUFFER_BIT);
    renderer.present(context);
    assert.equal(r.presented.length, 0, 'the second frame waits behind the first');
    await renderer.settled();
    assert.equal(r.presented.length, 2);
    context.glClear(GL.COLOR_BUFFER_BIT);
    renderer.present(context);
    assert.equal(r.presented.length, 3);
    assert.equal(renderer.settled(), null);
    assert.equal(renderer.diagnostics().unflushed, 0);
});

test('a read-back that fails leaves another context\'s recording and query whole', async()=>{
    const r = rig({}, false, { occlusionSamples: ()=>7 });
    const second = /** @type {any} */ (createGlContext({ run: glRun, holds: roomy.api.hold,
        memory: { guest: portOver(r.bytes) }, gpu: r.renderer,
        divergence: detail=>r.divergences.push(detail) }));
    second.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24 });
    programRig(r);
    programRig({ ...r, context: second });
    const draw = (/** @type {any} */ context, /** @type {number} */ k)=>{
        context.glProgramLocalParameter4fARB(GL.FRAGMENT_PROGRAM_ARB, 1, [k, 0, 0, 1]);
        context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    };
    // The pipelines are there, so that a read is submitted as it is asked for.
    draw(r.context, 0);
    await r.swap();
    const reads = holdReads(r.gpu);
    draw(r.context, 1);
    const read = r.context.glReadPixels(0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE);
    await new Promise(setImmediate);
    assert.equal(reads.held.length, 1, 'the read-back is asked for and not come');
    // The other context records meanwhile, under a query.
    const [query] = second.glGenQueries(1);
    second.glBeginQuery(GL.SAMPLES_PASSED, query);
    draw(second, 2);
    second.glEndQuery(GL.SAMPLES_PASSED);
    const { unflushed } = r.renderer.diagnostics();
    reads.held[0].fail();
    await read;
    await new Promise(setImmediate);
    assert.equal(r.renderer.diagnostics().unflushed, unflushed, 'its recording is not let go');
    reads.all();
    const drawn = r.gpu.stats.draws;
    r.renderer.present(second);
    await r.renderer.settled();
    assert.equal(r.gpu.stats.draws, drawn + 2, 'its draw, and the one that shows the frame');
    assert.deepEqual([r.renderer.diagnostics().unflushed, r.renderer.diagnostics().waiting
        .recordings, r.renderer.diagnostics().waiting.bytes], [0, 0, 0]);
    assert.deepEqual(await second.glGetQueryObject(query, GL.QUERY_RESULT), [7]);
});

test('what waits behind a pipeline being compiled is counted, in recordings and in bytes',
    async()=>{
        const r = rig();
        const { context, renderer } = r;
        const waiting = ()=>renderer.diagnostics().waiting;
        assert.deepEqual(waiting(), { recordings: 0, bytes: 0, most: 0, mostBytes: 0 });
        programRig(r);
        const frame = (/** @type {number} */ draws)=>{
            for (let i = 0; i < draws; i++)
            {
                context.glProgramLocalParameter4fARB(GL.FRAGMENT_PROGRAM_ARB, 1, [i, 0, 0, 1]);
                context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
            }
            renderer.present(context);
        };
        frame(1);
        const one = waiting();
        assert.equal(one.recordings, 1);
        assert.ok(one.bytes > 0);
        frame(100);
        const two = waiting();
        assert.equal(two.recordings, 2);
        assert.ok(two.bytes > 10 * one.bytes, `${two.bytes} after ${one.bytes}`);
        await renderer.settled();
        assert.deepEqual(waiting(), { recordings: 0, bytes: 0, most: 2, mostBytes: two.bytes });
        // The pipeline is there: a frame is replayed as it is presented.
        frame(100);
        assert.deepEqual(waiting(), { recordings: 0, bytes: 0, most: 2, mostBytes: two.bytes });
    });

test('a recording replayed is the next frame\'s, and those waiting together are apart', async()=>{
    const r = rig();
    const { context, renderer } = r;
    /** @type {any[]} */
    const sent = [];
    const { beginFrame } = r.backend;
    r.backend.beginFrame = (/** @type {any} */ recording)=>{
        sent.push(recording);
        return beginFrame(recording);
    };
    programRig(r);
    const frame = ()=>{
        context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
        renderer.present(context);
    };
    // The first compiles the pipeline, the second waits behind it.
    frame();
    frame();
    await renderer.settled();
    assert.equal(sent.length, 2);
    assert.notEqual(sent[0], sent[1]);
    const made = new Set(sent);
    for (let i = 0; i < 20; i++)
    {
        frame();
    }
    assert.equal(sent.length, 22);
    assert.ok(sent.every(recording=>made.has(recording)), 'no other was made');
});

test('seeded draws preserve every bound byte across queued swaps', async()=>{
    const r = rig();
    programRig(r);
    const hash = createHash('sha256');
    const submit = r.gpu.queue.submit.bind(r.gpu.queue);
    let count = 0;
    // The next submit may overwrite the first frame's ranges.
    r.gpu.queue.submit = buffers=>{
        submit(buffers);
        const blocks = uniformBlocks(r);
        for (const block of blocks.slice(count))
        {
            // Neither the product, which may be an earlier draw's, nor the fog is read there.
            hash.update(isFixed(block)
                ? block.bytes.subarray(16 * 4, UNIFORM.fogColor * 4) : block.bytes);
        }
        count = blocks.length;
    };
    recordPrograms(r);
    r.renderer.present(r.context);
    recordPrograms(r, 89);
    assert.equal(r.renderer.diagnostics().unflushed, 2);
    await r.swap();
    assert.equal(r.renderer.diagnostics().unflushed, 0);
    assert.equal(count, 6000);
    // Three blocks per draw. Showing the completed frame has none. The fixed one is its
    // head alone, as no program reads the rest (`uniformReads`).
    assert.equal(hash.digest('hex'),
        'c4f2e5a75b3b69fae68f74fecd6318e559ccfcbf3cb73b91dbb13ba7e4e0e520');
});

test('a draw under both programs runs the emitted stages and fills their blocks', async()=>{
    const r = rig();
    programRig(r);
    const { context } = r;
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    await r.swap();

    const modules = r.gpu.of('createShaderModule')
        .filter(m=>/vertexProgram\.params/.test(m.descriptor.code));
    assert.equal(modules.length, 1, 'one module carries the program stages');
    const code = modules[0].descriptor.code;
    assert.match(code, /fn vertexMain\(vertex: VertexIn\) -> VertexOut/,
        'the vertex stage is the emitted one');
    assert.match(code, /fn fragmentMain\(input: VertexOut\)/,
        'and so is the fragment stage');
    assert.match(code, /textureSample\(t0Texture, t0Sampler, s\d+_0\.xy\)/);
    assert.match(code, /struct FragmentProgramUniforms/);

    // The layout carries both program blocks and the sampled unit's texture,
    // bound although its target was never enabled.
    const bindGroupLayouts = r.gpu.of('createBindGroupLayout');
    /** @param {number} binding */
    const withBinding = binding=>bindGroupLayouts.find(l=>l.descriptor.entries
        .some((/** @type {any} */ e)=>e.binding === binding));
    const vertexLayout = withBinding(VERTEX_PROGRAM_BINDING);
    const fragmentLayout = withBinding(FRAGMENT_PROGRAM_BINDING);
    assert.ok(vertexLayout, 'a layout with the vertex program block');
    assert.ok(fragmentLayout, 'a layout with the fragment program block');
    const fixedLayout = withBinding(0);
    assert.equal(vertexLayout, fixedLayout,
        'the vertex block shares the fixed group, the only group its stage reads');
    assert.notEqual(fragmentLayout, fixedLayout,
        'the fragment block gets a group the fragment stage reads alone');
    const fixedBindings = fixedLayout.descriptor.entries
        .map((/** @type {any} */ e)=>e.binding);
    assert.ok(fixedBindings.includes(1) && fixedBindings.includes(2),
        'unit zero samples out of the fixed group');

    // The vertex block: four MVP rows, then the env parameter. An orthographic
    // projection of 0..64 by 0..32 over an identity modelview.
    const vertexBlock = uniformBlocks(r).find(w=>w.size === 20 * 4
        && /uniforms/.test(w.buffer.descriptor.label));
    assert.ok(vertexBlock, 'the vertex program block travelled');
    const vertexFloats = new Float32Array(vertexBlock.bytes.buffer,
        vertexBlock.bytes.byteOffset, 20);
    assert.equal(vertexFloats[0], 2 / 64, 'MVP row zero, x scale');
    assert.equal(vertexFloats[3], -1, 'MVP row zero, translation');
    assert.deepEqual([...vertexFloats.subarray(16, 20)], [1, 0.5, 0.25, 1],
        'the env parameter the program binds');
    const fragmentBlock = uniformBlocks(r).find(w=>w.size === 4 * 4
        && /uniforms/.test(w.buffer.descriptor.label));
    assert.ok(fragmentBlock, 'the fragment program block travelled');
    const fragmentFloats = new Float32Array(fragmentBlock.bytes.buffer,
        fragmentBlock.bytes.byteOffset, 4);
    assert.deepEqual([...fragmentFloats], [0.25, 0.5, 0.75, 1],
        'the local parameter of the bound program object');
    assert.deepEqual(r.gpu.of('drawIndexed')[0].args, [3, 1, 0, 0]);
});

test('the MVP product lies in the context\'s own cell, multiplied out once a change of its'
    + ' matrices, and the fixed block and a program read the same product', async()=>{
    // The vertex program above binds all four rows of state.matrix.mvp; the
    // fixed block's own modelViewProjection uniform needs the same product.
    const r = rig();
    programRig(r);
    const { context } = r;
    const matrices = context.matrices;
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    assert.equal(matrices.mvpVersion, matrices.version, 'multiplied out for the draw');
    const mvp = [...matrices.mvp];
    // Poisoned where it lies: a draw that multiplied it out again would mend it.
    matrices.mvp.fill(7);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    assert.deepEqual([...matrices.mvp], new Array(16).fill(7),
        'a draw with no matrix changed multiplies nothing');
    matrices.mvp.set(mvp);
    await r.swap();
    const blocks = uniformBlocks(r);
    const fixed = blocks.find(isFixed);
    const program = blocks.find(w=>w.size === 5 * 4 * 4);
    assert.ok(fixed && program, 'both blocks went to the GPU');
    const fixedFloats = new Float32Array(fixed.bytes.buffer, fixed.bytes.byteOffset,
        UNIFORM.modelView);
    const rows = new Float32Array(program.bytes.buffer, program.bytes.byteOffset, 16);
    for (let row = 0; row < 4; row++)
    {
        for (let column = 0; column < 4; column++)
        {
            assert.equal(rows[row * 4 + column],
                fixedFloats[UNIFORM.modelViewProjection + column * 4 + row],
                `row ${row}, column ${column} of the same product`);
        }
    }

    context.glTranslatef(1, 0, 0);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    assert.equal(matrices.mvpVersion, matrices.version, 'a moved matrix multiplies it out again');
    assert.notDeepEqual([...matrices.mvp], mvp);
});

test('a repeated draw state generates its source once and reuses it', async()=>{
    // A frame repeats one state for a hundred shadow-volume draws. The
    // pipeline cache already keyed the built pipeline by that state; the
    // source it was built from was emitted again for every draw, which is
    // per-draw work for a state that did not change.
    const r = rig();
    programRig(r);
    const { context } = r;
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    await r.swap();

    const diagnostics = r.renderer.diagnostics();
    // These two draws read the same three indices under the same state --
    // provably the same picture as one draw of six reading them twice over
    // -- so the draw-joining pass below folds them into one; the pipeline is
    // still counted per draw *attempt*, which is what this test is about.
    assert.equal(diagnostics.draws, 1, 'joined into one draw');
    assert.equal(diagnostics.merged, 1);
    assert.equal(diagnostics.prepared, 1, 'the source was generated for the first');
    assert.deepEqual(diagnostics.pipelinePart, { kept: 1, found: 1, made: 1, held: 1 },
        'and the second kept it');
});

test('a changed draw state generates its source again', ()=>{
    const r = rig();
    programRig(r);
    const { context } = r;
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    // A different fixed state -- blending on, with its own factors -- is a
    // different key and its own generation.
    context.glEnable(GL.BLEND);
    context.glBlendFunc(GL.SRC_ALPHA, GL.ONE);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);

    const diagnostics = r.renderer.diagnostics();
    assert.equal(diagnostics.draws, 2, 'both draws ran');
    assert.equal(diagnostics.prepared, 2, 'each state generated its own source');
    assert.equal(diagnostics.preparedReused, 0, 'neither reused the other');
});

test('the vertex block binds in the fixed group, the fragment block in its own', async()=>{
    // The device hands a stage zero for a dynamic uniform block outside the
    // first group the stage reads, and the fixed block is that first group's.
    // So the vertex block binds beside the fixed block, whose binding the
    // vertex stage also reads, and the fragment block binds in a group of its
    // own. The device double records, per bind, the buffer, offset and size a
    // dynamic binding resolves to, and that range holds the block the draw
    // wrote.
    const r = rig();
    programRig(r);
    const { context } = r;
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    await r.swap();

    const binds = r.gpu.of('setBindGroup');
    const vertex = binds.find(b=>b.resolved?.some(
        (/** @type {any} */ x)=>x.binding === VERTEX_PROGRAM_BINDING));
    const fragment = binds.find(b=>b.resolved?.some(
        (/** @type {any} */ x)=>x.binding === FRAGMENT_PROGRAM_BINDING));
    const fixed = binds.find(b=>b.resolved?.some(
        (/** @type {any} */ x)=>x.binding === 0));
    assert.ok(vertex, 'the vertex program block was bound');
    assert.ok(fragment, 'the fragment program block was bound');
    assert.ok(fixed, 'the fixed block was bound');
    assert.equal(vertex.group, fixed.group,
        'the vertex block shares the group the vertex stage already reads');
    assert.notEqual(fragment.group, fixed.group,
        'the fragment block gets a group of its own');

    const vertexRange = vertex.resolved.find(
        (/** @type {any} */ x)=>x.binding === VERTEX_PROGRAM_BINDING).range;
    const vertexFloats = new Float32Array(vertexRange.buffer, vertexRange.byteOffset, 4);
    assert.deepEqual([...vertexFloats], [2 / 64, 0, 0, -1],
        'the bytes at the vertex block\'s offset are the vertex block');

    const fragmentRange = fragment.resolved.find(
        (/** @type {any} */ x)=>x.binding === FRAGMENT_PROGRAM_BINDING).range;
    const fragmentFloats = new Float32Array(fragmentRange.buffer, fragmentRange.byteOffset, 4);
    assert.deepEqual([...fragmentFloats], [0.25, 0.5, 0.75, 1],
        'and the bytes at the fragment block\'s offset are the fragment block');
});

test('the draw path fills a program block in the order the stage declares', async()=>{
    // Derived from Wine wined3d/arb_program_shader.c (wine-5.0): the declared
    // "PARAM C[%d] = { program.env[0..%d] }" run is filled positionally, so
    // the block a draw uploads holds each env parameter at the slot the
    // stage's declaration gave it, not at its env index.
    const r = rig();
    const { context } = r;
    triangle(r, 0x1000);
    context.glGenBuffersARB(1);
    context.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    context.glBufferDataARB(GL.ARRAY_BUFFER, 3 * STRIDE, 0x1000, GL.STATIC_DRAW);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
    context.glGenProgramsARB(1);
    context.glBindProgramARB(GL.VERTEX_PROGRAM_ARB, 1);
    // The three env parameters named in the order the instructions reach
    // them, not in the order of their indices.
    const text = `!!ARBvp1.0
TEMP r0, r1;
DP4 r0.x, vertex.position, program.env[10];
DP4 r0.y, vertex.position, program.env[11];
SUB r1, program.env[4], vertex.position;
MOV result.texcoord[1].x, r0.x;
MOV result.texcoord[1].y, r0.y;
MOV result.position, r1;
END
`;
    context.glProgramStringARB(GL.VERTEX_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
        putProgram(r, 0x3000, text), 0x3000);
    assert.equal(context.glGetError(), GL.NO_ERROR);
    context.glProgramEnvParameter4fARB(GL.VERTEX_PROGRAM_ARB, 4, [4, 4, 4, 4]);
    context.glProgramEnvParameter4fARB(GL.VERTEX_PROGRAM_ARB, 10, [10, 10, 10, 10]);
    context.glProgramEnvParameter4fARB(GL.VERTEX_PROGRAM_ARB, 11, [11, 11, 11, 11]);
    context.glEnable(GL.VERTEX_PROGRAM_ARB);
    context.glDrawArrays(GL.TRIANGLES, 0, 3);
    await r.swap();

    const block = uniformBlocks(r).find(w=>w.size === 12 * 4
        && /uniforms/.test(w.buffer.descriptor.label));
    assert.ok(block, 'the vertex program block travelled');
    const floats = new Float32Array(block.bytes.buffer, block.bytes.byteOffset, 12);
    assert.deepEqual([...floats.subarray(0, 4)], [10, 10, 10, 10],
        'slot zero holds the first-named parameter, env[10]');
    assert.deepEqual([...floats.subarray(4, 8)], [11, 11, 11, 11],
        'slot one the second, env[11]');
    assert.deepEqual([...floats.subarray(8, 12)], [4, 4, 4, 4],
        'and slot two the one named last, env[4]');
});

test('a program block is reused when a redundant env-parameter write repeats the same value',
    async()=>{
        // Doom 3 sets a light's environment parameters before every
        // interaction draw, whether or not they moved since the last one:
        // the cache must tell the two apart by value, not by "a setter ran".
        const r = rig();
        programRig(r);
        const { context } = r;
        context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
        context.glProgramEnvParameter4fARB(GL.VERTEX_PROGRAM_ARB, 2, [1, 0.5, 0.25, 1]);
        context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
        await r.swap();

        let diag = r.renderer.diagnostics();
        assert.equal(diag.programUniformsBuilt, 2, 'the vertex and fragment blocks, built once');
        assert.equal(diag.programUniformsReused, 2,
            'the redundant write repeated the value, so the second draw reused both');

        context.glProgramEnvParameter4fARB(GL.VERTEX_PROGRAM_ARB, 2, [0, 1, 0, 1]);
        context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
        await r.swap();
        diag = r.renderer.diagnostics();
        assert.equal(diag.programUniformsBuilt, 3,
            'the vertex block, whose env parameter actually moved, rebuilt');
        assert.equal(diag.programUniformsReused, 3,
            'the fragment block, untouched, still reused');
    });

test('a program block reading a matrix is reused for the same values loaded again, and'
    + ' rebuilt with the new row when the matrix changes between two draws', async()=>{
    const r = rig();
    programRig(r);
    const { context } = r;
    /** The first row of state.matrix.mvp in the last vertex block drawn. */
    const mvpRow = ()=>{
        const blocks = uniformBlocks(r).filter(w=>w.size === 5 * 4 * 4);
        const last = blocks[blocks.length - 1];
        return [...new Float32Array(last.bytes.buffer, last.bytes.byteOffset, 4)];
    };
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    // A program loading its matrix before every draw, whether or not it moved.
    context.glLoadMatrixf(Float32Array.from(context.glGetFloatv(GL.MODELVIEW_MATRIX)));
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    await r.swap();
    let diag = r.renderer.diagnostics();
    assert.equal(diag.programUniformsBuilt, 2, 'each stage\'s block built once');
    assert.equal(diag.programUniformsReused, 2, 'the same values loaded again reuse both');
    assert.deepEqual(mvpRow(), [2 / 64, 0, 0, -1], 'the first row of the orthographic mvp');

    context.glTranslatef(16, 0, 0);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    await r.swap();
    diag = r.renderer.diagnostics();
    assert.equal(diag.programUniformsBuilt, 3, 'the vertex block, whose matrix moved, rebuilt');
    assert.deepEqual(mvpRow(), [2 / 64, 0, 0, -0.5], 'and it carries the moved matrix');
});

test('a re-specified program is a new pipeline', async()=>{
    const r = rig();
    programRig(r);
    const { context } = r;
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    await r.swap();
    const before = r.renderer.diagnostics().pipelines;
    // The same object with a new string: the key names the version, so the
    // next draw builds a pipeline rather than reusing the stale one.
    const second = `!!ARBfp1.0
TEMP texel;
PARAM scale = program.local[1];
TEX texel, fragment.texcoord[0], texture[0], 2D;
MUL result.color, texel, scale;
MOV result.depth, fragment.position.z;
END
`;
    context.glBindProgramARB(GL.FRAGMENT_PROGRAM_ARB, 2);
    context.glProgramStringARB(GL.FRAGMENT_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
        putProgram(r, 0x4000, second), 0x4000);
    assert.equal(context.glGetError(), GL.NO_ERROR);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    await r.swap();
    assert.equal(r.renderer.diagnostics().pipelines, before + 1,
        'the re-specified program compiled its own pipeline');
    const depths = r.gpu.of('createShaderModule')
        .filter(m=>/frag_depth/.test(m.descriptor.code));
    assert.equal(depths.length, 1, 'and the new stage writes depth');
});

test('a generic attribute array becomes a vertex buffer slot', async()=>{
    const r = rig();
    const { context } = r;
    for (let i = 0; i < 3; i++)
    {
        r.floats(0x1000 + i * 32, [i * 8, i * 4, 0]);
        r.floats(0x1000 + i * 32 + 12, [1, 0, 0, 1]);
    }
    context.glGenBuffersARB(1);
    context.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    context.glBufferDataARB(GL.ARRAY_BUFFER, 3 * 32, 0x1000, GL.STATIC_DRAW);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, 32, 0);
    context.glVertexAttribPointerARB(7, 4, GL.FLOAT, 0, 32, 12);
    context.glEnableVertexAttribArrayARB(7);
    context.glGenProgramsARB(1);
    context.glBindProgramARB(GL.VERTEX_PROGRAM_ARB, 1);
    const text = `!!ARBvp1.0
ATTRIB extra = vertex.attrib[7];
PARAM mvp[4] = { state.matrix.mvp };
TEMP clip;
DP4 clip.x, vertex.position, mvp[0];
DP4 clip.y, vertex.position, mvp[1];
DP4 clip.z, vertex.position, mvp[2];
DP4 clip.w, vertex.position, mvp[3];
MOV result.position, clip;
MOV result.color, extra;
END
`;
    context.glProgramStringARB(GL.VERTEX_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
        putProgram(r, 0x3000, text), 0x3000);
    assert.equal(context.glGetError(), GL.NO_ERROR);
    context.glEnable(GL.VERTEX_PROGRAM_ARB);
    r.words(0x2000, [0, 1, 2]);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    await r.swap();

    const pipeline = r.gpu.of('createRenderPipeline')
        .find(p=>/vp1\./.test(p.descriptor.label));
    assert.ok(pipeline, 'the program draw built a pipeline');
    const attributes = pipeline.descriptor.vertex.buffers
        .flatMap((/** @type {any} */ b)=>b.attributes);
    const generic = attributes.some((/** @type {any} */ a)=>a.offset === 12
        && a.format === 'float32x4');
    assert.ok(generic, 'the generic array is bound as it lies, at its own offset');
    const code = r.gpu.of('createShaderModule')
        .find(m=>/attrib7: vec4<f32>/.test(m.descriptor.code)).descriptor.code;
    assert.match(code, /vertex\.attrib7/, 'and the stage reads it');
    assert.doesNotMatch(code, /vertexProgram\.attribs/,
        'an attribute with an array needs no current-value fallback');
});

test('a program draw on the processor path is reported and draws nothing', ()=>{
    const bytes = new Uint8Array(0x4000);
    /** @type {string[]} */
    const divergences = [];
    /** @type {any} */
    const context = createGlContext({
        run: glRun,
        holds: roomy.api.hold,
        memory: {
            guest: portOver(bytes),
        },
        divergence: d=>divergences.push(d),
    });
    context.attach({ width: 8, height: 8, doubleBuffered: false });
    const text = '!!ARBfp1.0\nMOV result.color, fragment.color;\nEND\n';
    bytes.set(new TextEncoder().encode(text), 0x2000);
    context.glGenProgramsARB(1);
    context.glBindProgramARB(GL.FRAGMENT_PROGRAM_ARB, 1);
    context.glProgramStringARB(GL.FRAGMENT_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
        text.length, 0x2000);
    context.glEnable(GL.FRAGMENT_PROGRAM_ARB);
    context.glBegin(GL.TRIANGLES);
    context.glVertex2f(0, 0);
    context.glVertex2f(4, 0);
    context.glVertex2f(4, 4);
    context.glEnd();
    assert.ok(divergences.some(d=>/draws nothing/.test(d)));
    assert.equal(context.framebuffer.bytes
        .some((/** @type {number} */ b)=>b !== 0), false);
});

// --- the draw dump, the cut, the skip and the probe ---

test('a dumped draw carries its state, its textures and its uniform blocks', async()=>{
    const r = rig({ dumpDraws: true });
    programRig(r);
    const { context } = r;
    context.glEnable(GL.BLEND);
    context.glBlendFunc(GL.ONE, GL.ONE);
    context.glEnable(GL.DEPTH_TEST);
    context.glDepthFunc(GL.EQUAL);
    context.glDepthMask(0);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    await r.swap();

    const dump = r.renderer.diagnostics().lastDump;
    const line = dump.find(text=>text.startsWith('draw 0:'));
    assert.ok(line, 'the draw has a line');
    assert.match(line, /triangle-list count=3 first=0 base=0/);
    assert.match(line, new RegExp(`blend=0x1,0x1`), 'the additive blend, as the enums say');
    assert.match(line, /depth=0x202(?!\+write)/, 'GL_EQUAL, and the depth mask is off');
    assert.match(line, /tex=\[1:t1:4x4\/1:if0x1908\/0x1908:min0x2601\]/,
        'the fragment program samples t1, 4x4 with one level, at binding 1, RGBA, linear');
    const [, load] = /** @type {RegExpExecArray} */ (/vp=p1\.(\d+) fp=p2\.\d+/.exec(line));
    assert.ok(load, 'both programs, by their names and loads');
    assert.match(line, /attrs=\[position@0\+0:float32x3 color@0\+12:float32x4/);
    assert.match(line, /vuni=\[[^\]]*0\.25[^\]]*\]/, 'the vertex block: the MVP, then env[2]');
    assert.match(line, /funi=\[0\.25 0\.5 0\.75 1\]/, 'the fragment block: local[1]');
    const text = dump.find(entry=>entry.startsWith(`== vp1.${load}`));
    assert.ok(text && text.includes('!!ARBvp1.0'), 'the program text is printed once');
    assert.equal(dump.filter(entry=>entry.startsWith(`== vp1.${load}`)).length, 1);
    assert.match(dump[dump.length - 1], /^frame 0: draws=1 clears=0 copies=0 refused=0/);
});

test('a refused program draw is dumped with its reason and what was bound', async()=>{
    const r = rig({ dumpDraws: true });
    const { context } = r;
    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(4 * 4 * 4));
    context.glGenProgramsARB(1);
    context.glBindProgramARB(GL.FRAGMENT_PROGRAM_ARB, 1);
    // A state binding the GPU path has no value for: the stage refuses, the
    // draw is not issued, and the dump says so with the reason.
    const text = '!!ARBfp1.0\nPARAM mat = state.material.ambient;\n'
        + 'MUL result.color, fragment.color, mat;\nEND\n';
    context.glProgramStringARB(GL.FRAGMENT_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
        putProgram(r, 0x4000, text), 0x4000);
    context.glEnable(GL.FRAGMENT_PROGRAM_ARB);
    context.glBegin(GL.TRIANGLES);
    context.glVertex2f(0, 0);
    context.glVertex2f(8, 0);
    context.glVertex2f(8, 8);
    context.glEnd();
    await r.swap();

    assert.equal(r.gpu.count('drawIndexed'), 0, 'nothing was issued');
    assert.equal(r.gpu.count('draw'), 1, 'the shown copy only');
    const dump = r.renderer.diagnostics().lastDump;
    const refused = dump.find(line=>line.startsWith('refused:'));
    assert.ok(refused, 'the refusal has a line');
    assert.match(refused, /state\.material\.ambient/);
    assert.match(refused, /fp=p1\.\d+/, 'the program it came from');
    assert.match(refused, /bound=\[0:t1/, 'and what the units held');
    assert.match(dump[dump.length - 1], /refused=1/);
    assert.ok(r.divergences.some(d=>/refused and drew nothing/.test(d)));
});

test('dump-every writes down every N-th frame, each draw checked against what the GPU was given',
    async()=>{
        const r = rig({ dumpEvery: 2 });
        const { context } = r;
        triangle(r, 0x1000);
        context.glEnableClientState(GL.VERTEX_ARRAY);
        context.glVertexPointer(3, GL.FLOAT, STRIDE, 0x1000);
        context.glGenBuffersARB(1);
        context.glBindBufferARB(GL.ARRAY_BUFFER, 1);
        context.glBufferDataARB(GL.ARRAY_BUFFER, 3 * STRIDE, 0x1000, GL.STATIC_DRAW);
        for (let frame = 0; frame < 4; frame++)
        {
            context.glBindBufferARB(GL.ARRAY_BUFFER, 0);
            context.glVertexPointer(3, GL.FLOAT, STRIDE, 0x1000);
            context.glDrawArrays(GL.TRIANGLES, 0, 3);
            context.glBindBufferARB(GL.ARRAY_BUFFER, 1);
            context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
            context.glDrawArrays(GL.TRIANGLES, 0, 3);
            await r.swap();
        }
        const dumps = /** @type {any[]} */ (r.renderer.diagnostics().dumps);
        assert.deepEqual(dumps.map((/** @type {any} */ one)=>one.frame), [0, 2]);
        const line = String(dumps[1].lines.find((/** @type {string} */ text)=>
            text.startsWith('draw 0:')));
        assert.match(line, /gpu=same$/, 'a client array copied for the draw holds its bytes');
        const fromBuffer = String(dumps[1].lines.find((/** @type {string} */ text)=>
            text.startsWith('draw 1:')));
        assert.match(fromBuffer, /gpu=same$/, 'and a buffer object its store\'s');
        const copied = r.gpu.of('copyBufferToBuffer').map((/** @type {any} */ call)=>call.source);
        assert.ok(copied.length > 0, 'the draw\'s vertices were read back');
        assert.ok(copied.every((/** @type {any} */ buffer)=>(buffer.descriptor.usage
            & r.backend.BufferUsage.COPY_SRC) !== 0), 'from buffers a GPU lets be read back');
    });

test('a dumped draw bound from a kept range the program wrote unseen says the GPU differs',
    async()=>{
        const gpu = createFakeDevice();
        const backend = createBackend({ scratches: testScratch, device: gpu.device,
            queue: gpu.queue, presentTo: ()=>{} });
        const renderer = createGpuRenderer({ backend, texelCache: roomy.api.owner('texels'),
            createSampler: descriptor=>({ kind: 'sampler', descriptor }), dumpEvery: 1 });
        const bytes = new Uint8Array(0x10000);
        const guest = portOver(bytes);
        guest.contiguous = ()=>null;
        // A write watch that misses every write: the kept copy is bound as it was.
        const blind = ()=>({ take: ()=>[] });
        /** @type {any} */
        const context = createGlContext({ run: glRun, holds: roomy.api.hold, memory: { guest },
            gpu: renderer, keep: localKeep(guest, blind) });
        context.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24 });
        const view = new DataView(bytes.buffer);
        const vertices = (/** @type {number} */ scale)=>{
            for (let i = 0; i < 9; i++)
            {
                view.setFloat32(0x1000 + i * 4, i * scale, true);
            }
        };
        vertices(1);
        context.glEnableClientState(GL.VERTEX_ARRAY);
        context.glVertexPointer(3, GL.FLOAT, 12, 0x1000);
        context.glDrawArrays(GL.TRIANGLES, 0, 3);
        renderer.present(context);
        await renderer.settled();
        vertices(2);
        context.glDrawArrays(GL.TRIANGLES, 0, 3);
        renderer.present(context);
        await renderer.settled();

        const [first, second] = /** @type {any[]} */ (renderer.diagnostics().dumps)
            .map((/** @type {any} */ one)=>one.lines.find((/** @type {string} */ text)=>
                text.startsWith('draw 0:')));
        assert.match(first, /gpu=same$/, 'taken at its first draw');
        // Each float doubled changes its two high bytes: every 16-byte block but the
        // first float's, whose zero stays, from the second float on.
        assert.match(second, /gpu=differs\(v0@0x1000\(kept\) 3\/3 blocks of 16 bytes, first at 0\)$/,
            'bound from the copy the watch did not refresh');
    });

test('max-draws cuts a frame short and the dump counts the cut', async()=>{
    const r = rig({ dumpDraws: true, maxDraws: 1 });
    const { context } = r;
    context.glEnableClientState(GL.VERTEX_ARRAY);
    triangle(r, 0x1000);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0x1000);
    context.glDrawArrays(GL.TRIANGLES, 0, 3);
    context.glDrawArrays(GL.TRIANGLES, 0, 3);
    context.glDrawArrays(GL.TRIANGLES, 0, 3);
    await r.swap();

    assert.equal(r.gpu.count('draw'), 2, 'the kept draw and the shown copy');
    assert.equal(r.renderer.diagnostics().cut, 2);
    const dump = r.renderer.diagnostics().lastDump;
    assert.match(dump[dump.length - 1], /draws=1.*cut=2/);
});

test('a skipped texture drops the draws that sample it and nothing else', async()=>{
    const r = rig({ dumpDraws: true, skipTexture: 't1' });
    programRig(r);
    const { context } = r;
    // The program draw samples t1 and goes; a plain untextured draw stays.
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    context.glDisable(GL.VERTEX_PROGRAM_ARB);
    context.glDisable(GL.FRAGMENT_PROGRAM_ARB);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    await r.swap();

    assert.equal(r.renderer.diagnostics().skipped, 1);
    assert.equal(r.gpu.count('drawIndexed'), 1, 'only the draw that samples nothing');
    const dump = r.renderer.diagnostics().lastDump;
    assert.equal(dump.filter(line=>line.startsWith('draw ')).length, 1);
});

test('a probed texture reads the target before and after its frame\'s last draws', async()=>{
    const r = rig({ dumpDraws: true, probeTexture: 't1' });
    programRig(r);
    const { context } = r;
    for (let i = 0; i < 6; i++)
    {
        context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    }
    await r.swap();

    const dump = r.renderer.diagnostics().lastDump;
    const line = dump.find(text=>text.startsWith('draw 5:'));
    assert.ok(line, 'the frame\'s last draw sampling the texture is probed');
    assert.match(line, /before=\d+\/\d+\/\d+(,\d+\/\d+\/\d+){6} distinct=\d+/);
    assert.match(line, /after=\d+\/\d+\/\d+(,\d+\/\d+\/\d+){6} distinct=\d+/,
        'the recording device keeps no texels, so both reads are zeroes of the right shape');
    assert.match(line, /census=\[t1:4x4:0x1908:distinct=1\]/,
        'and the draw\'s line carries what its texture holds');
    const copies = r.gpu.of('copyTextureToBuffer');
    assert.equal(copies.length, 8, 'two reads per probed draw, four draws per frame');
    const probed = dump.filter(text=>text.startsWith('draw ') && text.includes('before='));
    assert.deepEqual(probed.map(text=>text.slice(0, 7)),
        ['draw 2:', 'draw 3:', 'draw 4:', 'draw 5:'], 'the last four, not the first');
    const drawn = r.gpu.calls.indexOf(r.gpu.of('drawIndexed')[5]);
    assert.ok(r.gpu.calls.indexOf(copies[6]) < drawn
        && drawn < r.gpu.calls.indexOf(copies[7]),
    'and the probed draw sits between its two reads');
});

test('a probe window names the draws of a frame it reads around', async()=>{
    const r = rig({ dumpDraws: true, probeTexture: 't1@1-2' });
    programRig(r);
    const { context } = r;
    for (let i = 0; i < 6; i++)
    {
        context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    }
    await r.swap();

    const dump = r.renderer.diagnostics().lastDump;
    const probed = dump.filter(text=>text.startsWith('draw ') && text.includes('before='));
    assert.deepEqual(probed.map(text=>text.slice(0, 7)), ['draw 1:', 'draw 2:'],
        'the window, not the frame\'s end, chooses');
    assert.equal(r.gpu.of('copyTextureToBuffer').length, 4);
});

test('a probe reads only while its frame is the newest, so a late replay reads nothing', async()=>{
    // Two frames presented before either is replayed: the first is behind by
    // the time it runs, and a probe there would add two read-backs a frame to
    // a replay already late. Only the second, the one the report reads, is probed.
    const r = rig({ dumpDraws: true, probeTexture: 't1' });
    programRig(r);
    const { context, renderer } = r;
    for (let frame = 0; frame < 2; frame++)
    {
        for (let i = 0; i < 6; i++)
        {
            context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
        }
        renderer.present(context);
    }
    await renderer.settled();
    assert.equal(r.gpu.of('copyTextureToBuffer').length, 8, 'four probed draws, one frame');
});

test('a probe reads its points inside the scissor of the draw, not at fixed places', ()=>{
    // An 8x8 target, blue everywhere but a 2x2 red square at 4,4 -- the
    // rectangle the draw was scissored to. Every point and the grid fall in it.
    const data = new Uint8Array(8 * 8 * 4);
    for (let y = 0; y < 8; y++)
    {
        for (let x = 0; x < 8; x++)
        {
            const at = (y * 8 + x) * 4;
            const inside = x >= 4 && x < 6 && y >= 4 && y < 6;
            data.set(inside ? [0, 0, 255, 255] : [255, 0, 0, 255], at);
        }
    }
    const text = describeSnapshot({ width: 8, height: 8, data },
        { x: 4, y: 4, width: 2, height: 2 });
    assert.equal(text, `${Array(7).fill('255/0/0').join(',')} distinct=1`);
});

test('a program sampling past the fourth unit gets bindings of its own', async()=>{
    const r = rig();
    const { context } = r;
    triangle(r, 0x1000);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glEnableClientState(GL.TEXTURE_COORD_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0x1000);
    context.glTexCoordPointer(2, GL.FLOAT, STRIDE, 0x1000 + 12);
    context.glGenTextures(2);
    for (const [unit, name] of [[4, 1], [6, 2]])
    {
        context.glActiveTextureARB(GL.TEXTURE0 + unit);
        context.glBindTexture(GL.TEXTURE_2D, name);
        context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            new Uint8Array(4 * 4 * 4).fill(0x80));
    }
    assert.equal(context.glGetError(), GL.NO_ERROR, 'both units took their texture');
    context.glGenProgramsARB(1);
    context.glBindProgramARB(GL.FRAGMENT_PROGRAM_ARB, 1);
    const text = `!!ARBfp1.0
TEMP a, b;
TEX a, fragment.texcoord[0], texture[4], 2D;
TEX b, fragment.texcoord[0], texture[6], 2D;
MUL result.color, a, b;
END
`;
    context.glProgramStringARB(GL.FRAGMENT_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
        putProgram(r, 0x4000, text), 0x4000);
    assert.equal(context.glGetError(), GL.NO_ERROR);
    context.glEnable(GL.FRAGMENT_PROGRAM_ARB);
    context.glDrawArrays(GL.TRIANGLES, 0, 3);
    await r.swap();

    const layout = r.gpu.of('createBindGroupLayout')
        .find(l=>l.descriptor.entries.some((/** @type {any} */ e)=>e.binding === 9));
    assert.ok(layout, 'unit four samples at binding 9');
    const bindings = layout.descriptor.entries.map((/** @type {any} */ e)=>e.binding);
    assert.equal(new Set(bindings).size, bindings.length,
        `no two entries share a binding: ${bindings.join(',')}`);
    const entryAt = (/** @type {number} */ binding)=>layout.descriptor.entries
        .find((/** @type {any} */ e)=>e.binding === binding);
    assert.ok(entryAt(9).texture, 'binding 9 is the unit\'s texture');
    assert.ok(entryAt(10).sampler, 'and 10 its sampler');
    assert.ok(entryAt(13).texture && entryAt(14).sampler, 'unit six at its own pair');
    const fragmentLayout = r.gpu.of('createBindGroupLayout')
        .find(l=>l.descriptor.entries
            .some((/** @type {any} */ e)=>e.binding === FRAGMENT_PROGRAM_BINDING));
    assert.ok(fragmentLayout, 'the program block keeps a group of its own, past the units');
    assert.equal(r.gpu.count('draw'), 2, 'the draw and the shown copy were issued');
});

test('a program\'s draw samples what each unit has bound at that draw, however the binding '
    + 'changed since the last', async()=>{
    // The scene reads the units' bindings as the draw asks: a copy of them kept from an
    // earlier draw would sample a texture since unbound.
    const r = rig();
    const { context } = r;
    triangle(r, 0x1000);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glEnableClientState(GL.TEXTURE_COORD_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0x1000);
    context.glTexCoordPointer(2, GL.FLOAT, STRIDE, 0x1000 + 12);
    context.glGenTextures(3);
    for (const [unit, name] of [[1, 3], [0, 2], [0, 1]])
    {
        context.glActiveTextureARB(GL.TEXTURE0 + unit);
        context.glBindTexture(GL.TEXTURE_2D, name);
        context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            new Uint8Array(4 * 4 * 4).fill(0x40 * name));
    }
    context.glGenProgramsARB(1);
    context.glBindProgramARB(GL.FRAGMENT_PROGRAM_ARB, 1);
    const text = `!!ARBfp1.0
TEMP a, b;
TEX a, fragment.texcoord[0], texture[0], 2D;
TEX b, fragment.texcoord[0], texture[1], 2D;
MUL result.color, a, b;
END
`;
    context.glProgramStringARB(GL.FRAGMENT_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
        putProgram(r, 0x4000, text), 0x4000);
    context.glEnable(GL.FRAGMENT_PROGRAM_ARB);
    assert.equal(context.glGetError(), GL.NO_ERROR);
    let seen = 0;
    /** The textures the draw just made sampled on units 0 and 1, by their labels. */
    const draw = async()=>{
        context.glDrawArrays(GL.TRIANGLES, 0, 3);
        await r.swap();
        const calls = r.gpu.of('setBindGroup');
        /** @type {Map<number, string>} */
        const bound = new Map();
        for (const call of calls.slice(seen))
        {
            for (const entry of call.group?.entries ?? [])
            {
                const label = entry.resource?.viewDescriptor?.label;
                if (typeof label === 'string' && label.startsWith('gl-texture:'))
                {
                    bound.set(entry.binding, label);
                }
            }
        }
        seen = calls.length;
        return [bound.get(1) ?? 'none', bound.get(3) ?? 'none'];
    };
    const T = (/** @type {number} */ name)=>`gl-texture:${name}`;
    context.glActiveTextureARB(GL.TEXTURE0);
    assert.deepEqual(await draw(), [T(1), T(3)], 'as bound');
    context.glBindTexture(GL.TEXTURE_2D, 2);
    assert.deepEqual(await draw(), [T(2), T(3)], 'glBindTexture');
    context.glActiveTextureARB(GL.TEXTURE1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glActiveTextureARB(GL.TEXTURE0);
    assert.deepEqual(await draw(), [T(2), T(1)], 'another unit, through the active one');
    context.glPushAttrib(GL.TEXTURE_BIT);
    context.glBindTexture(GL.TEXTURE_2D, 3);
    assert.deepEqual(await draw(), [T(3), T(1)], 'inside a pushed group');
    context.glPopAttrib();
    assert.deepEqual(await draw(), [T(2), T(1)], 'the group restored');
    context.glNewList(1, GL.COMPILE);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glEndList();
    assert.deepEqual(await draw(), [T(2), T(1)], 'a list compiled, not run');
    context.glCallList(1);
    assert.deepEqual(await draw(), [T(1), T(1)], 'the list run');
    context.glBindTextureUnit(1, 3);
    assert.deepEqual(await draw(), [T(1), T(3)], 'glBindTextureUnit');
    const other = /** @type {any} */ (createGlContext({ run: glRun, holds: roomy.api.hold,
        memory: { guest: portOver(r.bytes) }, shareGroup: context.shareGroup }));
    other.glDeleteTextures([3]);
    assert.equal((await draw())[0], T(1), 'another context\'s delete leaves this unit');
    context.glActiveTextureARB(GL.TEXTURE1);
    context.glBindTexture(GL.TEXTURE_2D, 2);
    context.glActiveTextureARB(GL.TEXTURE0);
    assert.deepEqual(await draw(), [T(1), T(2)], 'bound again after it');
    context.glDeleteTextures([1]);
    assert.deepEqual(await draw(), [T(0), T(2)], 'its own delete binds the default texture');
});

test('a ranged draw starts at its first vertex by the base vertex, not in the order', async()=>{
    // The order a mode and count expand to is built once and shared; a range
    // that starts past zero was written into it, and the next draw of the
    // same mode and count read the first one's start.
    const r = rig();
    const { context } = r;
    for (let i = 0; i < 6; i++)
    {
        r.floats(0x1000 + i * STRIDE, [i, i, 0]);
    }
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0x1000);
    context.glDrawArrays(GL.TRIANGLE_FAN, 2, 4);
    context.glDrawArrays(GL.TRIANGLE_FAN, 0, 4);
    await r.swap();
    const draws = r.gpu.of('drawIndexed').map((/** @type {any} */ call)=>call.args);
    assert.deepEqual(draws[0], [6, 1, 0, 0], 'from vertex two, which the copy starts at');
    assert.deepEqual(draws[1], [6, 1, 6, 0], 'its six indices lie after the first\'s');
    const orders = r.gpu.of('writeBuffer')
        .filter(w=>/gl-scratch-indices/.test(w.buffer.descriptor.label))
        .map(w=>[...new Uint32Array(w.bytes.buffer, w.bytes.byteOffset, 6)]);
    assert.ok(orders.length > 0);
    for (const order of orders)
    {
        assert.deepEqual(order, [0, 1, 2, 0, 2, 3], 'the shared order, unwritten by either draw');
    }
});

test('the passes drawn inside one array lock read the locked range once', async()=>{
    // GL_EXT_compiled_vertex_array: a multi-pass surface draws the same
    // arrays once a pass, and was copied once a pass.
    const r = rig();
    const { context } = r;
    triangle(r, 0x1000);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0x1000);
    r.words(0x2000, [0, 1, 2]);
    context.glLockArraysEXT(0, 3);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    context.glUnlockArraysEXT();
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    await r.swap();
    const copies = r.gpu.of('writeBuffer')
        .filter(w=>/gl-scratch-vertices/.test(w.buffer.descriptor.label));
    const bytes = copies.reduce((sum, w)=>sum + w.size, 0);
    assert.equal(bytes, 2 * 3 * STRIDE,
        'once for the two locked passes, once for the unlocked draw');
    const indices = r.gpu.of('drawIndexed').reduce((sum, call)=>sum + call.args[0], 0);
    assert.equal(indices, 9, 'every pass drawn, joined or not');
});

test('each lock of the same arrays reads them again, as the program wrote them between',
    async()=>{
        const r = rig();
        const { context } = r;
        triangle(r, 0x1000);
        context.glEnableClientState(GL.VERTEX_ARRAY);
        context.glVertexPointer(3, GL.FLOAT, STRIDE, 0x1000);
        r.words(0x2000, [0, 1, 2]);
        for (const x of [0, 5, 0])
        {
            r.floats(0x1000, [x, 0, 0]);
            context.glLockArraysEXT(0, 3);
            context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
            context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
            context.glUnlockArraysEXT();
        }
        await r.swap();
        const copies = r.gpu.of('writeBuffer')
            .filter(w=>/gl-scratch-vertices/.test(w.buffer.descriptor.label));
        const scratch = copies[0].buffer;
        const bound = r.gpu.of('setVertexBuffer').filter(call=>call.buffer === scratch)
            .map(call=>new Float32Array(scratch.bytes.buffer, scratch.bytes.byteOffset
                + call.offset, 1)[0]);
        assert.deepEqual(bound, [0, 5, 0], 'each lock\'s passes drew what it found');
        assert.equal(copies.reduce((sum, w)=>sum + w.size, 0), 3 * 3 * STRIDE, 'a copy a lock');
    });

test('each lit draw\'s block holds its own material, where the block lies in the ring',
    async()=>{
        const r = rig();
        const { context } = r;
        context.glEnable(GL.LIGHTING);
        context.glEnable(GL.LIGHT0);
        const draw = (/** @type {number} */ red)=>{
            context.glMaterialfv(GL.FRONT, GL.EMISSION, [red, 0, 0, 1]);
            context.glBegin(GL.TRIANGLES);
            context.glNormal3f(0, 0, 1);
            context.glVertex2f(0, 0);
            context.glVertex2f(8, 0);
            context.glVertex2f(8, 8);
            context.glEnd();
        };
        draw(0.25);
        draw(0.5);
        draw(0.75);
        await r.swap();
        const emissions = uniformBlocks(r).filter(isFixed)
            .map(w=>new Float32Array(w.bytes.buffer, w.bytes.byteOffset, w.size / 4)[
                UNIFORM.material]);
        assert.deepEqual(emissions, [0.25, 0.5, 0.75]);
    });

test('a user clip plane reaches the uniform block, and the shader cuts by it', async()=>{
    // The GPU path drew everything a plane should have cut away.
    const r = rig();
    const { context } = r;
    context.glClipPlane(GL.CLIP_PLANE0, [1, 0, 0, -4]);
    context.glEnable(GL.CLIP_PLANE0);
    context.glBegin(GL.TRIANGLES);
    context.glVertex2f(0, 0);
    context.glVertex2f(8, 0);
    context.glVertex2f(8, 8);
    context.glEnd();
    await r.swap();

    const block = lastFixedBlock(r);
    assert.deepEqual([...block.subarray(UNIFORM.clipPlanes, UNIFORM.clipPlanes + 4)],
        [1, 0, 0, -4], 'the plane in eye space, the modelview being the identity');
    const modules = r.gpu.of('createShaderModule').map((/** @type {any} */ call)=>
        call.descriptor.code);
    assert.ok(modules.some((/** @type {string} */ code)=>/clipLow/.test(code)
        && /discard/.test(code)), 'a device without clip-distances discards what it cuts');
});

/** @param {any} context */
function drawUnswapped(context){
    context.glBegin(GL.TRIANGLES);
    context.glVertex2f(0, 0);
    context.glVertex2f(8, 0);
    context.glVertex2f(8, 8);
    context.glEnd();
}

test('on a device a level\'s texels are let go once uploaded', async()=>{
    const r = rig();
    const { context } = r;
    context.glGenTextures(2);
    context.glEnable(GL.TEXTURE_2D);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    for (const [level, side] of [[0, 4], [1, 2], [2, 1]])
    {
        context.glTexImage2D(GL.TEXTURE_2D, level, GL.RGBA, side, side, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, new Uint8Array(side * side * 4).fill(0x40));
    }
    drawUnswapped(context);
    context.glBindTexture(GL.TEXTURE_2D, 2);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(64).fill(0x40));
    drawUnswapped(context);
    await r.swap();
    const levelsOf = (/** @type {number} */ name)=>
        context.shareGroup.textures.objects.get(name).levels;
    assert.deepEqual([...levelsOf(1).values()].map(level=>level.texels), [null, null, null],
        'the whole chain is on the device and nowhere else');
    assert.equal(levelsOf(2).get(0).texels, null, 'and a base alone');

    // A rectangle written later goes up alone, and is let go after.
    const uploads = r.gpu.of('writeTexture').length;
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexSubImage2D(GL.TEXTURE_2D, 0, 1, 2, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE,
        Uint8Array.from([1, 2, 3, 4]));
    drawUnswapped(context);
    await r.swap();
    const rect = r.gpu.of('writeTexture').slice(uploads);
    assert.equal(rect.length, 1);
    assert.deepEqual(rect[0].destination.origin, { x: 1, y: 2, z: 0 });
    assert.deepEqual(rowsOf(rect[0]), [1, 2, 3, 4]);
    assert.equal(levelsOf(1).get(0).texels, null);
    assert.deepEqual(r.divergences.filter(d=>/let go/.test(d)), []);
});

test('on a device, rectangles written apart in a level let go go up apart: what lies between'
    + ' them is the device\'s', async()=>{
    // A font atlas filled a glyph at a time: one rectangle around two glyphs
    // would send the texels between them, which this side no longer holds.
    const r = rig();
    const { context } = r;
    context.glGenTextures(1);
    context.glEnable(GL.TEXTURE_2D);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 8, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(8 * 4 * 4).fill(0x40));
    drawUnswapped(context);
    await r.swap();
    const uploads = r.gpu.of('writeTexture').length;
    context.glTexSubImage2D(GL.TEXTURE_2D, 0, 0, 0, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(16).fill(1));
    context.glTexSubImage2D(GL.TEXTURE_2D, 0, 5, 1, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(16).fill(2));
    // Inside the first: no upload of its own.
    context.glTexSubImage2D(GL.TEXTURE_2D, 0, 1, 1, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(4).fill(3));
    drawUnswapped(context);
    await r.swap();
    const sent = r.gpu.of('writeTexture').slice(uploads);
    assert.deepEqual(sent.map((/** @type {any} */ w)=>[w.destination.origin, w.size]), [
        [{ x: 0, y: 0, z: 0 }, { width: 2, height: 2, depthOrArrayLayers: 1 }],
        [{ x: 5, y: 1, z: 0 }, { width: 2, height: 2, depthOrArrayLayers: 1 }],
    ]);
    assert.deepEqual(rowsOf(sent[0]), [...new Uint8Array(12).fill(1), 3, 3, 3, 3]);
    assert.deepEqual(rowsOf(sent[1]), [...new Uint8Array(16).fill(2)]);
    assert.deepEqual(r.divergences.filter(d=>/let go/.test(d)), []);
});

test('on a device a DXT level is decoded for each read and a sub-image on it is kept', async()=>{
    const r = rig();
    const { context } = r;
    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    context.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0,
        GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, 4, 4, 0, 16, new Uint8Array(16).fill(7));
    const level = context.shareGroup.textures.objects.get(1).levels.get(0);
    assert.notEqual(level.texels, level.texels, 'decoded when read, never kept');
    context.glEnable(GL.TEXTURE_2D);
    drawUnswapped(context);
    await r.swap();
    assert.deepEqual([level.texels, level.compressed], [null, null],
        'once on the device, neither texels nor blocks are held here');

    context.glTexSubImage2D(GL.TEXTURE_2D, 0, 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE,
        Uint8Array.from([1, 2, 3, 4]));
    context.glTexSubImage2D(GL.TEXTURE_2D, 0, 3, 3, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE,
        Uint8Array.from([5, 6, 7, 8]));
    const uploads = r.gpu.of('writeTexture').length;
    drawUnswapped(context);
    await r.swap();
    const sent = r.gpu.of('writeTexture').slice(uploads);
    assert.deepEqual(sent.map(rowsOf), [[1, 2, 3, 4], [5, 6, 7, 8]],
        'the written texels alone reach the device, over the decoded blocks it holds');
    assert.deepEqual(r.divergences.filter(d=>/let go|lost/.test(d)), []);
});

test('a context whose twin draws keeps no texture data, only its shapes', ()=>{
    /** @type {string[]} */
    const divergences = [];
    /** @type {any} */
    const context = createGlContext({ run: glRun, holds: roomy.api.hold,
        keepTexels: false, divergence: d=>divergences.push(d) });
    context.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    context.glGenTextures(2);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(64).fill(9));
    context.glTexSubImage2D(GL.TEXTURE_2D, 0, 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE,
        Uint8Array.from([1, 2, 3, 4]));
    context.glBindTexture(GL.TEXTURE_2D, 2);
    context.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0,
        GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, 4, 4, 0, 16, new Uint8Array(16).fill(7));
    assert.equal(context.glGetError(), GL.NO_ERROR);
    const levelOf = (/** @type {number} */ name)=>
        context.shareGroup.textures.objects.get(name).levels.get(0);
    assert.equal(levelOf(1).texels, null);
    assert.equal(levelOf(2).texels, null);
    assert.equal(levelOf(2).compressed, null);
    assert.deepEqual([levelOf(2).width, levelOf(2).compressedBytes], [4, 16],
        'what a query asks of the level is still known');

    context.glBindTexture(GL.TEXTURE_2D, 1);
    const read = context.glGetTexImage(GL.TEXTURE_2D, 0, GL.RGBA, GL.UNSIGNED_BYTE);
    assert.deepEqual([...read.subarray(0, 4)], [0, 0, 0, 0]);
    assert.ok(divergences.some(d=>/glGetTexImage .*read black/.test(d)), 'and says so');
});

test('a level let go is carried on the device when its texture is given more levels', async()=>{
    const r = rig();
    const { context } = r;
    context.glGenTextures(1);
    context.glEnable(GL.TEXTURE_2D);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(64).fill(0x40));
    drawUnswapped(context);
    await r.swap();
    /** Every write into a texture, direct or staged, by its mip level. */
    const written = ()=>[...r.gpu.of('writeTexture'), ...r.gpu.of('copyBufferToTexture')]
        .map(w=>w.destination.mipLevel);
    const uploads = written().length;
    context.glTexImage2D(GL.TEXTURE_2D, 1, GL.RGBA, 2, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(16).fill(0x20));
    context.glTexImage2D(GL.TEXTURE_2D, 2, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(4).fill(0x10));
    drawUnswapped(context);
    await r.swap();
    const copies = r.gpu.of('copyTextureToTexture');
    assert.equal(copies.length, 1, 'the base the old copy holds is carried, not lost');
    assert.equal(copies[0].source.mipLevel, 0);
    assert.deepEqual(written().slice(uploads).sort(), [1, 2],
        'the new levels go up from their texels, after the carry');
    assert.deepEqual(r.divergences.filter(d=>/let go/.test(d)), []);
});

test('an instanced draw with a divided array: a slot that steps by instance, moved to the base'
    + ' instance, the indices moved by the base vertex, and no join with the next', async()=>{
    const r = rig();
    const { context } = r;
    triangle(r, 0x1000);
    // Two instances' colours after the vertices, four bytes each.
    r.bytes.set([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255], 0x1000 + 0x200);
    const [name] = context.glGenBuffersARB(1);
    context.glBindBufferARB(GL.ARRAY_BUFFER, name);
    context.glBufferDataARB(GL.ARRAY_BUFFER, 0x210, 0x1000, GL.STATIC_DRAW);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glEnableClientState(GL.COLOR_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
    context.glColorPointer(4, GL.UNSIGNED_BYTE, 4, 0x200);
    context.glVertexAttribDivisor(3, 1);
    r.words(0x2000, [0, 1, 1]);
    context.glDrawElementsInstancedBaseVertexBaseInstance(GL.TRIANGLES, 3, GL.UNSIGNED_INT,
        0x2000, 2, 1, 1);
    context.glDrawElementsInstancedBaseVertexBaseInstance(GL.TRIANGLES, 3, GL.UNSIGNED_INT,
        0x2000, 2, 1, 1);
    assert.equal(context.glGetError(), GL.NO_ERROR);
    await r.swap();

    const indexed = r.gpu.of('drawIndexed');
    assert.deepEqual(indexed.map(d=>d.args), [[3, 2, 0, 1], [3, 2, 3, 1]],
        'two instances each, the second\'s indices after the first\'s, the base vertex as'
            + ' WebGPU\'s, and the draws kept apart');
    const slots = r.gpu.of('setVertexBuffer').slice(0, 2);
    assert.deepEqual(slots.map(s=>s.offset), [0, 0x204],
        'the divided slot starts at the base instance\'s element');
    const [pipeline] = r.gpu.of('createRenderPipeline').map(p=>p.descriptor)
        .filter(d=>d.vertex.buffers.length === 2);
    assert.deepEqual(pipeline.vertex.buffers.map((/** @type {any} */ b)=>b.stepMode),
        ['vertex', 'instance']);
    assert.equal(r.renderer.diagnostics().fallbacks, 0);
});

test('a divisor past one copies each instance\'s element out, and a draw of no instance draws'
    + ' nothing', async()=>{
    const r = rig();
    const { context } = r;
    triangle(r, 0x1000);
    r.bytes.set([10, 0, 0, 255, 20, 0, 0, 255], 0x3000);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glEnableClientState(GL.COLOR_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0x1000);
    context.glColorPointer(4, GL.UNSIGNED_BYTE, 4, 0x3000);
    context.glVertexAttribDivisor(3, 2);
    context.glDrawArraysInstanced(GL.TRIANGLES, 0, 3, 0);
    context.glDrawArraysInstanced(GL.TRIANGLES, 0, 3, 3);
    context.glDrawArraysInstanced(GL.TRIANGLES, 0, 3, -1);
    assert.equal(context.glGetError(), GL.INVALID_VALUE, 'a negative instance count');
    await r.swap();
    const draws = r.gpu.of('draw').filter(d=>d.args[0] === 3 && d.args[1] === 3);
    assert.equal(draws.length, 1, 'only the draw of three instances');
    // Instances 0 and 1 read element 0, instance 2 element 1.
    const colour = r.gpu.of('setVertexBuffer')[1];
    assert.deepEqual([...colour.buffer.bytes.subarray(colour.offset, colour.offset + 12)],
        [10, 0, 0, 255, 10, 0, 0, 255, 20, 0, 0, 255], 'the elements copied out in instance order');
});

/** @param {ReturnType<typeof rig>} r @param {RegExp} label */
function textureLabelled(r, label){
    // The window's back buffer is the one labelled exactly so.
    const whole = new RegExp(`${label.source}$`);
    return r.gpu.of('createTexture').map((/** @type {any} */ call)=>call.texture)
        .reverse().find((/** @type {any} */ texture)=>whole.test(texture.descriptor.label ?? ''));
}

test('glReadPixels on the device draws what was recorded first, then copies the back buffer',
    async()=>{
        const r = rig();
        const { context } = r;
        // The window's colour, BGRA with its top row first: the top row blue,
        // the rest red.
        const colour = textureLabelled(r, /gl-colour/);
        for (let at = 0; at < colour.bytes.length; at += 4)
        {
            colour.bytes.set(at < 64 * 4 ? [255, 0, 0, 255] : [0, 0, 255, 255], at);
        }
        context.glClearColor(1, 0, 0, 1);
        context.glScissor(0, 0, 1, 1);
        context.glEnable(GL.SCISSOR_TEST);
        context.glClear(GL.COLOR_BUFFER_BIT);
        const reading = context.glReadPixels(62, 30, 3, 2, GL.RGBA, GL.UNSIGNED_BYTE);
        assert.ok(reading instanceof Promise, 'the pixels come once the device has drawn them');
        assert.deepEqual([...await reading], [
            255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 0, 0,
            0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 0, 0,
        ], 'GL\'s rows bottom first, RGBA, nothing outside the buffer');
        const order = r.gpu.calls.filter((/** @type {any} */ c)=>c.op === 'draw'
            || c.op === 'copyTextureToBuffer').map((/** @type {any} */ c)=>c.op);
        assert.deepEqual(order, ['draw', 'copyTextureToBuffer'],
            'the clear recorded before the read is drawn before the copy');
        assert.match(r.gpu.of('copyTextureToBuffer')[0].source.texture.descriptor.label,
            /gl-colour/);
        // Drawn already, the clear is not drawn again at the swap.
        await r.swap();
        assert.equal(r.gpu.of('draw').filter((/** @type {any} */ c)=>c.args?.[0] === 3).length,
            2, 'the clear once, and the frame shown');
        assert.deepEqual(r.divergences.filter(d=>/glReadPixels/.test(d)), []);
    });

test('glReadPixels on the device reads a framebuffer object\'s texture the way GL lays it',
    async()=>{
        const r = rig();
        const { context } = r;
        // Two rows: the first given, GL's bottom one, red; the second green.
        r.bytes.set([255, 0, 0, 255, 255, 0, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255], 0x3000);
        context.glGenTextures(1);
        context.glBindTexture(GL.TEXTURE_2D, 1);
        context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 2, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            0x3000);
        context.glGenFramebuffers(1);
        context.bindFramebuffer(GL.FRAMEBUFFER, 1, false);
        context.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, 1, 0);
        assert.deepEqual([...await context.glReadPixels(1, 0, 1, 2, GL.RGBA, GL.UNSIGNED_BYTE)],
            [255, 0, 0, 255, 0, 255, 0, 255]);
        // A level past the first is copied from that level (the fake device
        // keeps the texels of the first alone).
        r.bytes.set([0, 0, 255, 255], 0x3100);
        context.glTexImage2D(GL.TEXTURE_2D, 1, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            0x3100);
        context.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, 1, 1);
        await context.glReadPixels(0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE);
        const copy = r.gpu.of('copyTextureToBuffer').at(-1);
        assert.equal(copy.source.mipLevel, 1);
        assert.deepEqual([copy.size.width, copy.size.height], [1, 1]);
    });

test('a window\'s buffers are the window\'s: another context on it reads what the first drew',
    async()=>{
        const r = rig();
        /** @type {any} */
        const second = createGlContext({ run: glRun, holds: roomy.api.hold, gpu: r.renderer });
        const window = { width: 8, height: 4, doubleBuffered: true, key: 'window:1' };
        r.context.attach(window);
        second.attach(window);
        const colour = textureLabelled(r, /gl-colour/);
        colour.bytes.set([0, 0, 255, 255], 0);
        assert.deepEqual([...await second.glReadPixels(0, 3, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE)],
            [255, 0, 0, 255], 'one colour surface for the window');
        assert.deepEqual([...await r.context.glReadPixels(0, 3, 1, 1, GL.RGBA,
            GL.UNSIGNED_BYTE)], [255, 0, 0, 255], 'and the first context moved onto it');
        assert.equal(r.gpu.of('createTexture').filter((/** @type {any} */ call)=>
            /gl-colour$/.test(call.texture.descriptor.label)).length, 2,
        'the rig\'s own drawable, and the window\'s once');
        // Another size is other buffers.
        second.attach({ ...window, width: 16 });
        assert.notEqual(textureLabelled(r, /gl-colour/), colour);
    });

test('a swap exchanges the buffers: the back one is the old front one after it', async()=>{
    const r = rig();
    const back = textureLabelled(r, /gl-colour/);
    const front = textureLabelled(r, /gl-colour-front/);
    back.bytes.fill(0x40);
    const read = async()=>[...await r.context.glReadPixels(0, 0, 1, 1, GL.RGBA,
        GL.UNSIGNED_BYTE)];
    assert.deepEqual(await read(), [0x40, 0x40, 0x40, 0x40]);
    await r.swap();
    assert.deepEqual(await read(), [0, 0, 0, 0], 'the front one, never drawn');
    assert.equal(r.gpu.of('copyTextureToBuffer').at(-1).source.texture, front);
    // What is drawn now lands in it.
    r.context.glClear(GL.COLOR_BUFFER_BIT);
    await read();
    assert.equal(r.gpu.of('beginRenderPass').at(-1).descriptor.colorAttachments[0].view.texture,
        front);
    await r.swap();
    assert.deepEqual(await read(), [0x40, 0x40, 0x40, 0x40], 'and back again');
    // The frame shown is the one drawn before its swap, whatever is back now.
    const shows = r.gpu.of('createBindGroup').filter((/** @type {any} */ call)=>call.descriptor
        .entries.some((/** @type {any} */ e)=>e.resource?.descriptor?.label === 'gl-show'));
    const shownFrom = shows.map((/** @type {any} */ call)=>call.descriptor.entries
        .find((/** @type {any} */ e)=>e.binding === 1).resource.texture);
    assert.deepEqual(shownFrom.slice(-2), [back, front]);
});

test('a context made current with a read DC reads that window\'s buffers, and draws into its own',
    async()=>{
        const r = rig();
        r.context.attach({ width: 4, height: 4, doubleBuffered: true, key: 'read' });
        const readBack = textureLabelled(r, /gl-colour/);
        readBack.bytes.fill(0x40);
        r.context.attach({ width: 8, height: 8, doubleBuffered: true, key: 'draw',
            read: { width: 4, height: 4, key: 'read' } });
        const drawBack = textureLabelled(r, /gl-colour/);
        assert.notEqual(drawBack, readBack);
        assert.deepEqual([...await r.context.glReadPixels(3, 3, 1, 1, GL.RGBA,
            GL.UNSIGNED_BYTE)], [0x40, 0x40, 0x40, 0x40]);
        r.context.glClear(GL.COLOR_BUFFER_BIT);
        await r.context.glReadPixels(0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE);
        assert.equal(r.gpu.of('beginRenderPass').at(-1).descriptor.colorAttachments[0].view
            .texture, drawBack);
        assert.equal(r.gpu.of('copyTextureToBuffer').at(-1).source.texture, readBack);
    });

test('a context left draws what it recorded, and another reads that drawable as it is',
    async()=>{
        const r = rig();
        const pbuffer = { width: 16, height: 8, doubleBuffered: false, key: 'pbuffer:1' };
        /** @type {any} */
        const drawer = createGlContext({ run: glRun, holds: roomy.api.hold, gpu: r.renderer });
        drawer.attach(pbuffer);
        const colour = textureLabelled(r, /gl-colour/);
        colour.bytes.fill(0x30);
        drawer.glClear(GL.COLOR_BUFFER_BIT);
        const passes = ()=>r.gpu.of('beginRenderPass').filter((/** @type {any} */ call)=>
            call.descriptor.colorAttachments[0]?.view.texture === colour).length;
        await r.renderer.settled();
        assert.equal(passes(), 0, 'recorded, not drawn yet');
        drawer.flushDevice();
        await r.renderer.settled();
        assert.equal(passes(), 1, 'drawn once it is left');
        drawer.flushDevice();
        await r.renderer.settled();
        assert.equal(passes(), 1, 'and nothing twice');
        assert.deepEqual([...(await r.context.readDrawable(pbuffer) ?? [])].slice(0, 4),
            [0x30, 0x30, 0x30, 0x30], 'the other drawable\'s colour, the whole of it');
        assert.equal(r.gpu.of('copyTextureToBuffer').at(-1).source.texture, colour);
    });

test('a single-buffered window keeps its one buffer across a swap', async()=>{
    const r = rig();
    r.context.attach({ width: 4, height: 4, doubleBuffered: false, key: 'single' });
    const only = textureLabelled(r, /gl-colour/);
    only.bytes.fill(0x40);
    await r.swap();
    assert.deepEqual([...await r.context.glReadPixels(0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE)],
        [0x40, 0x40, 0x40, 0x40]);
});

test('blending and colour masks set apart per draw buffer reach each target\'s pipeline state, '
    + 'and glClearBuffer clears one target', async()=>{
    const r = rig();
    const { context } = r;
    const names = context.glGenTextures(2);
    for (const name of names)
    {
        context.glBindTexture(GL.TEXTURE_2D, name);
        context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    }
    context.glGenFramebuffers(1);
    context.bindFramebuffer(GL.FRAMEBUFFER, 1, false);
    names.forEach((/** @type {number} */ name, /** @type {number} */ k)=>
        context.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0 + k, GL.TEXTURE_2D,
            name, 0));
    context.glDrawBuffers([GL.COLOR_ATTACHMENT0, GL.COLOR_ATTACHMENT0 + 1]);
    context.glEnable(GL.BLEND);
    context.glBlendFunc(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA);
    context.glDisablei(GL.BLEND, 1);
    context.glColorMaski(1, 1, 0, 0, 0);
    context.clearBuffer(GL.COLOR, 1, [0, 1, 0, 1], 'float');
    context.glBegin(GL.TRIANGLES);
    context.glVertex2f(0, 0);
    context.glVertex2f(4, 0);
    context.glVertex2f(0, 4);
    context.glEnd();
    await r.swap();
    const targets = r.gpu.of('createRenderPipeline').map((/** @type {any} */ call)=>
        call.descriptor.fragment.targets);
    const drawn = targets.find((/** @type {any[]} */ list)=>list.length === 2 && list[0].blend);
    assert.ok(drawn, 'a pipeline over both targets, the first blending');
    assert.equal(drawn[1].blend, undefined, 'the second does not blend');
    assert.deepEqual([drawn[0].writeMask, drawn[1].writeMask], [0xf, 0x1]);
    const cleared = targets.find((/** @type {any[]} */ list)=>list.length === 2
        && list[0].writeMask === 0);
    assert.ok(cleared, 'the clear writes the first target nothing');
    assert.equal(cleared[1].writeMask, 0x1, 'and the second under its own mask');

    // The other way round: only the second buffer blends, and a pipeline
    // that differs in nothing else is another one.
    context.glDisable(GL.BLEND);
    context.glEnablei(GL.BLEND, 1);
    context.glBegin(GL.TRIANGLES);
    context.glVertex2f(0, 0);
    context.glVertex2f(4, 0);
    context.glVertex2f(0, 4);
    context.glEnd();
    await r.swap();
    const swapped = r.gpu.of('createRenderPipeline').map((/** @type {any} */ call)=>
        call.descriptor.fragment.targets).find((/** @type {any[]} */ list)=>list.length === 2
        && !list[0].blend && list[1].blend);
    assert.ok(swapped, 'a pipeline blending the second target alone');
    assert.deepEqual([swapped[0].writeMask, swapped[1].writeMask], [0xf, 0x1]);

    // Each blending buffer with its own factors (4.0).
    context.glEnable(GL.BLEND);
    context.glBlendFuncSeparatei(1, GL.ONE, GL.ONE, GL.ONE, GL.ONE);
    context.glBlendEquationSeparatei(1, GL.MAX, GL.FUNC_ADD);
    context.glBegin(GL.TRIANGLES);
    context.glVertex2f(0, 0);
    context.glVertex2f(4, 0);
    context.glVertex2f(0, 4);
    context.glEnd();
    await r.swap();
    const own = r.gpu.of('createRenderPipeline').map((/** @type {any} */ call)=>
        call.descriptor.fragment.targets).find((/** @type {any[]} */ list)=>list.length === 2
        && list[1].blend?.color.operation === 'max');
    assert.ok(own, 'the second target blends by its own equation');
    assert.equal(own[0].blend.color.srcFactor, 'src-alpha', 'the first by the unindexed state');
    assert.equal(own[1].blend.alpha.dstFactor, 'one');
    // Other factors alone make another pipeline (min and max take none).
    context.glBlendEquationSeparatei(1, GL.FUNC_ADD, GL.FUNC_ADD);
    context.glBegin(GL.TRIANGLES);
    context.glVertex2f(0, 0);
    context.glVertex2f(4, 0);
    context.glVertex2f(0, 4);
    context.glEnd();
    await r.swap();
    context.glBlendFuncSeparatei(1, GL.ZERO, GL.ONE, GL.ONE, GL.ONE);
    context.glBegin(GL.TRIANGLES);
    context.glVertex2f(0, 0);
    context.glVertex2f(4, 0);
    context.glVertex2f(0, 4);
    context.glEnd();
    await r.swap();
    assert.ok(r.gpu.of('createRenderPipeline').some((/** @type {any} */ call)=>
        call.descriptor.fragment.targets[1]?.blend?.color.srcFactor === 'zero'));
});

test('a unit\'s sampler object samples its texture in place of the texture\'s own state', async()=>{
    /** @type {any[]} */
    const made = [];
    const r = rig({ createSampler: (/** @type {any} */ descriptor)=>{
        made.push(descriptor);
        return { kind: 'sampler', descriptor };
    } });
    const { context } = r;
    r.bytes.set([255, 0, 0, 255], 0x3000);
    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0x3000);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
    context.glEnable(GL.TEXTURE_2D);
    const [sampler] = context.glGenSamplers(1);
    context.samplerParameter(sampler, GL.TEXTURE_MIN_FILTER, [GL.LINEAR]);
    context.samplerParameter(sampler, GL.TEXTURE_WRAP_T, [GL.CLAMP_TO_EDGE]);
    const draw = async()=>{
        context.glBegin(GL.TRIANGLES);
        context.glTexCoord2f(0, 0);
        context.glVertex2f(0, 0);
        context.glVertex2f(8, 0);
        context.glVertex2f(0, 8);
        context.glEnd();
        await r.swap();
    };
    // The sampler the frame's last draw bound, not the last one made: a
    // descriptor already made is reused.
    const last = ()=>{
        /** @param {any} group */
        const samplerIn = group=>r.gpu.calls.find((/** @type {any} */ c)=>
            c.op === 'createBindGroup' && c.createBindGroup === group)?.descriptor.entries
            .map((/** @type {any} */ e)=>e.resource).find((/** @type {any} */ x)=>
                x?.kind === 'sampler' && /gl-sampler/.test(x.descriptor.label ?? ''));
        const sets = r.gpu.of('setBindGroup');
        for (let k = sets.length - 1; k >= 0; k--)
        {
            const found = samplerIn(sets[k].group);
            if (found)
            {
                return found.descriptor;
            }
        }
        return null;
    };
    await draw();
    assert.deepEqual([last().minFilter, last().addressModeV], ['nearest', 'repeat'],
        'the texture\'s own');
    context.glBindSampler(0, sampler);
    await draw();
    assert.deepEqual([last().minFilter, last().magFilter, last().addressModeV],
        ['linear', 'linear', 'clamp-to-edge'], 'the sampler\'s, every parameter of it');
    context.glBindSampler(0, 0);
    context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_WRAP_T, GL.MIRRORED_REPEAT);
    await draw();
    assert.equal(last().addressModeV, 'mirror-repeat', 'the texture\'s again');
    // The unit the texture is on is the sampler's: unit 1 alone enabled.
    context.glDisable(GL.TEXTURE_2D);
    context.glActiveTextureARB(GL.TEXTURE0 + 1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glEnable(GL.TEXTURE_2D);
    context.glBindSampler(1, sampler);
    await draw();
    assert.equal(last().addressModeV, 'clamp-to-edge', 'unit 1\'s sampler');
});

test('a split unaligned client strip is reordered into the final index ring', async()=>{
    const r = rig();
    triangle(r, 0x3000);
    r.context.glEnableClientState(GL.VERTEX_ARRAY);
    r.context.glVertexPointer(3, GL.FLOAT, STRIDE, 0x3000);
    r.bytes.set([2, 0, 0, 0, 1, 0, 2, 0], 4095);
    r.context.glDrawElements(GL.TRIANGLE_STRIP, 4, GL.UNSIGNED_SHORT, 4095);
    r.bytes.fill(0);
    await r.swap();
    const bound = r.gpu.of('setIndexBuffer')[0];
    const buffer = bound.buffer.bytes;
    assert.deepEqual([...new Uint32Array(buffer.buffer, buffer.byteOffset + bound.offset, 6)],
        [2, 0, 1, 1, 0, 2]);
    assert.deepEqual(r.gpu.of('drawIndexed')[0].args, [6, 1, 0, 0]);
});

test('indices handed as a part of a source reach the GPU from where the part begins', async()=>{
    const r = rig();
    const { context } = r;
    triangle(r, 0x3000);
    const [vertices, elements] = context.glGenBuffersARB(2);
    context.glBindBufferARB(GL.ARRAY_BUFFER, vertices);
    context.glBufferDataARB(GL.ARRAY_BUFFER, STRIDE * 3, 0x3000, GL.STATIC_DRAW);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
    const guest = portOver(r.bytes);
    guest.view = ()=>assert.fail('an index list must not join ring frames');
    // Each source holds other bytes before and after the part: read from 0, they are wrong.
    const records = Uint8Array.of(9, 9, 9, 9, 9, 9, 2, 0, 0, 0, 1, 0, 9, 9);
    const restarted = new Uint8Array(24).fill(9);
    r.bytes.set([9, 9, 9, 9, 9, 2, 0, 0, 0, 1, 0, 9], 4090);
    /** @type {[string, () => void, number[]][]} */
    const draws = [
        ['records', ()=>context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_SHORT,
            new ByteWindow(records, 6, 6)), [2, 0, 1]],
        ['guest memory across a page', ()=>context.glDrawElements(GL.TRIANGLES, 3,
            GL.UNSIGNED_SHORT, new ByteWindow(new GuestSpan(guest, 4090, 12), 5, 6)), [2, 0, 1]],
        ['a strip, reordered', ()=>context.glDrawElements(GL.TRIANGLE_STRIP, 3,
            GL.UNSIGNED_SHORT, new ByteWindow(records, 6, 6)), [2, 0, 1]],
        ['a ring\'s copy named by address, kept by none', ()=>context.glDrawElements(
            GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, { at: 0x5000, copy: records, from: 6 }),
        [2, 0, 1]],
        ['runs between restart indices', ()=>{
            restarted.set([2, 0, 0, 0, 1, 0, 0xff, 0xff, 1, 0, 0, 0, 2, 0], 6);
            context.glEnable(GL.PRIMITIVE_RESTART_FIXED_INDEX);
            context.glDrawElements(GL.TRIANGLES, 7, GL.UNSIGNED_SHORT,
                new ByteWindow(restarted, 6, 14));
            context.glDisable(GL.PRIMITIVE_RESTART_FIXED_INDEX);
        }, [2, 0, 1, 1, 0, 2]],
        ['an element buffer\'s store at an offset', ()=>{
            context.glBindBufferARB(GL.ELEMENT_ARRAY_BUFFER, elements);
            context.glBufferDataARB(GL.ELEMENT_ARRAY_BUFFER, 16, 0, GL.STATIC_DRAW);
            context.glBufferSubDataARB(GL.ELEMENT_ARRAY_BUFFER, 6, 6,
                new ByteWindow(records, 6, 6));
            context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 6);
        }, [2, 0, 1]],
        // A driver reads them wherever they lie.
        ['a store at a place inside an index', ()=>{
            context.glBufferSubDataARB(GL.ELEMENT_ARRAY_BUFFER, 7, 6,
                new ByteWindow(records, 6, 6));
            context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 7);
        }, [2, 0, 1]],
        ['a store of words at a place inside one', ()=>{
            context.glBufferDataARB(GL.ELEMENT_ARRAY_BUFFER, 20, 0, GL.STATIC_DRAW);
            context.glBufferSubDataARB(GL.ELEMENT_ARRAY_BUFFER, 5, 12,
                Uint8Array.of(2, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0));
            context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 5);
        }, [2, 0, 1]],
    ];
    for (const [name, draw, expected] of draws)
    {
        r.gpu.calls.length = 0;
        draw();
        assert.equal(context.glGetError(), GL.NO_ERROR, name);
        await r.swap();
        // Each draw's three indices, one after another.
        /** @type {any} */
        let bound = null;
        const given = r.gpu.calls.flatMap((/** @type {any} */ call)=>{
            bound = call.op === 'setIndexBuffer' ? call : bound;
            if (call.op !== 'drawIndexed')
            {
                return [];
            }
            const buffer = bound.buffer.bytes;
            const of = bound.format === 'uint32' ? Uint32Array : Uint16Array;
            return [...new of(buffer.buffer, buffer.byteOffset + bound.offset
                + call.args[2] * of.BYTES_PER_ELEMENT, 3)];
        });
        assert.deepEqual(given, expected, name);
    }
    assert.deepEqual(r.divergences, []);
});

test('split byte indices in a command ring widen before reuse of the ring', async()=>{
    const r = rig();
    const { context } = r;
    triangle(r, 0x3000);
    const [name] = context.glGenBuffersARB(1);
    context.glBindBufferARB(GL.ARRAY_BUFFER, name);
    context.glBufferDataARB(GL.ARRAY_BUFFER, STRIDE * 3, 0x3000, GL.STATIC_DRAW);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
    const guest = portOver(r.bytes);
    guest.view = ()=>assert.fail('an index list must not join ring frames');
    r.bytes.set([2, 0, 1], 4095);
    assert.equal(context.ringIndices('glDrawElements', 3, GL.UNSIGNED_BYTE, 3), true);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_BYTE, new GuestSpan(guest, 4095, 3));
    r.bytes.fill(0);
    await r.swap();
    const bound = r.gpu.of('setIndexBuffer')[0];
    const buffer = bound.buffer.bytes;
    assert.deepEqual([...new Uint16Array(buffer.buffer, buffer.byteOffset + bound.offset, 3)],
        [2, 0, 1]);
    assert.deepEqual(r.gpu.of('drawIndexed')[0].args, [3, 1, 0, 0]);
    assert.deepEqual(r.divergences, []);
});

// Texels held here whole (a run dumping its draws keeps them): the rectangles written apart
// go up as one around them all.
test('rectangles written apart in a level held here go up as one around them', async()=>{
    const r = rig({ dumpDraws: true });
    const { context } = r;
    const draw = await definedTexture(r);
    const uploads = r.gpu.of('writeTexture').length;
    context.glTexSubImage2D(GL.TEXTURE_2D, 0, 1, 1, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(16).fill(5));
    context.glTexSubImage2D(GL.TEXTURE_2D, 0, 4, 5, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(16).fill(6));
    draw();
    await r.swap();
    const sent = r.gpu.of('writeTexture').slice(uploads);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].destination.origin, { x: 1, y: 1, z: 0 });
    assert.deepEqual([sent[0].size.width, sent[0].size.height], [5, 6]);
    const rows = rowsOf(sent[0]);
    assert.deepEqual(rows.slice(0, 4), [5, 5, 5, 5]);
    assert.deepEqual(rows.slice(-4), [6, 6, 6, 6]);
});

/**
 * Draws under two-sided stencil testing in a process that inlines no call, as a scene's
 * builder is too large to be: the least the back face's reads made in four windows.
 */
const BACK_FACE_PROGRAM = `
import { Session } from 'node:inspector/promises';
const at = path=>import(new URL(path, ${JSON.stringify(import.meta.url)}).href);
const { GL } = await at('./constants.js');
const { createGlContext } = await at('./context.js');
const { createGpuRenderer } = await at('./gpu.js');
const { glRun } = await at('./run.fixture.js');
const { createBackend } = await at('../webgpu/backend.js');
const { createFakeDevice } = await at('../webgpu/internal/fake-device.fixture.js');
const { roomy, testScratch } = await at('../../cache/testing.fixture.js');
const { portOver } = await at('../../memory/pointers.fixture.js');
const gpu = createFakeDevice({ quiet: true });
const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
    presentTo: ()=>{} });
const renderer = createGpuRenderer({ backend, createSampler: descriptor=>({ descriptor }),
    texelCache: roomy.api.owner('texels'), divergence: ()=>{} });
const context = createGlContext({ run: glRun, holds: roomy.api.hold,
    memory: { guest: portOver(new Uint8Array(0x10000)) }, gpu: renderer, divergence: ()=>{} });
context.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
context.glEnableClientState(GL.VERTEX_ARRAY);
context.glVertexPointer(3, GL.FLOAT, 12, 0x1000);
context.glEnable(GL.STENCIL_TEST);
context.glEnable(GL.STENCIL_TEST_TWO_SIDE_EXT);
context.glActiveStencilFaceEXT(GL.BACK);
context.glStencilOp(GL.KEEP, GL.INCR_WRAP, GL.KEEP);
context.glActiveStencilFaceEXT(GL.FRONT);
context.glStencilOp(GL.KEEP, GL.DECR_WRAP, GL.KEEP);
const draws = ()=>{
    for (let n = 0; n < 500; n++)
    {
        context.glColor4f(n & 1, 0, 0, 1);
        context.glDrawArrays(GL.TRIANGLES, 0, 3);
    }
};
const frame = async()=>{
    draws();
    renderer.present(context);
    await renderer.settled();
};
for (let round = 0; round < 10; round++) await frame();
const session = new Session();
session.connect();
await session.post('HeapProfiler.enable');
let least = Infinity;
for (let window = 0; window < 4; window++)
{
    await session.post('HeapProfiler.startSampling', { samplingInterval: 256,
        includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
    draws();
    const { profile } = await session.post('HeapProfiler.stopSampling');
    renderer.present(context);
    await renderer.settled();
    let bytes = 0;
    const walk = node=>{
        bytes += node.callFrame.url.endsWith('/context-scene.js')
            && ['backOf', 'stencilBack'].includes(node.callFrame.functionName) ? node.selfSize : 0;
        node.children.forEach(walk);
    };
    walk(profile.head);
    least = Math.min(least, bytes);
}
console.log(least);
`;

test('the back face of two-sided stencil testing is read at every scene with no number boxed',
    async()=>{
        const { execFileSync } = await import('node:child_process');
        const out = execFileSync(process.execPath, ['--max-inlined-bytecode-size=0',
            '--input-type=module', '-e', BACK_FACE_PROGRAM], { encoding: 'utf8' });
        const bytes = Number(out.trim().split('\n').at(-1));
        // A mask of all ones is no small integer: read as itself and answered from a call,
        // it was a number made at every scene, 14 to 18 KB here in every window.
        assert.ok(bytes < 4096, `${bytes} bytes for 500 scenes`);
    });

/** Three triangles, each blended its own way: three pipelines new to the frame. @param {any} gl */
const threeBlends = gl=>{
    gl.glEnable(GL.BLEND);
    for (const factor of [GL.ONE, GL.SRC_ALPHA, GL.DST_COLOR])
    {
        gl.glBlendFunc(factor, GL.ONE);
        gl.glBegin(GL.TRIANGLES);
        gl.glVertex2f(0, 0);
        gl.glVertex2f(8, 0);
        gl.glVertex2f(8, 8);
        gl.glEnd();
    }
};

test('the pipelines new to a frame are made side by side, and the frame waits for them, counted',
    async()=>{
        const r = rig({}, false, { pipelineDelayMs: 20 });
        const make = r.gpu.device.createRenderPipelineAsync;
        let [making, most] = [0, 0];
        r.gpu.device.createRenderPipelineAsync = async(/** @type {any} */ descriptor)=>{
            most = Math.max(most, ++making);
            const made = await make(descriptor);
            making--;
            return made;
        };
        threeBlends(r.context);
        await r.swap();
        assert.ok(most >= 3, `${most} at once`);
        assert.equal(r.gpu.count('draw'), 4, 'the three and the one that shows the frame');
        const { pipelineWaits } = r.renderer.diagnostics();
        assert.equal(pipelineWaits.frames, 1);
        assert.ok(pipelineWaits.worst >= 15 && pipelineWaits.ms >= pipelineWaits.worst,
            JSON.stringify(pipelineWaits));
        threeBlends(r.context);
        await r.swap();
        assert.equal(r.renderer.diagnostics().pipelineWaits.frames, 1, 'made already: no wait');
    });

test('a pipeline the device refuses costs its own draw, said, and not the frame', async()=>{
    const r = rig({}, false, { refusePipeline: (/** @type {any} */ descriptor)=>(descriptor.fragment.targets[0].blend
        ?.color.srcFactor === 'src-alpha' ? 'no such blend here' : null) });
    threeBlends(r.context);
    await r.swap();
    assert.equal(r.gpu.count('draw'), 3, 'two of the three, and the one that shows the frame');
    assert.ok(r.divergences.some(text=>text.includes('no such blend here')),
        r.divergences.join());
    assert.equal(r.presented.length, 1);
});

test('frames of two contexts shown while a pipeline compiles go in the order they were recorded, '
    + 'one pipeline of both made once, and a read, a query and a context gone wait for nothing '
    + 'that waits for them', { timeout: 10000 }, async()=>{
    const r = rig({}, false, { occlusionSamples: ()=>7 });
    const make = r.gpu.device.createRenderPipelineAsync;
    // The later asked for, the sooner made: only the renderer keeps the order.
    let delay = 90;
    r.gpu.device.createRenderPipelineAsync = async(/** @type {any} */ descriptor)=>{
        await new Promise(resolve=>setTimeout(resolve, delay = Math.max(0, delay - 15)));
        return make(descriptor);
    };
    const second = /** @type {any} */ (createGlContext({ run: glRun, holds: roomy.api.hold,
        memory: { guest: portOver(r.bytes) }, gpu: r.renderer,
        divergence: d=>r.divergences.push(d) }));
    second.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24 });
    const draw = (/** @type {any} */ gl, /** @type {number} */ factor)=>{
        gl.glEnable(GL.BLEND);
        gl.glBlendFunc(factor, GL.ONE);
        gl.glBegin(GL.TRIANGLES);
        [[0, 0], [8, 0], [8, 8]].forEach(([x, y])=>gl.glVertex2f(x, y));
        gl.glEnd();
    };
    const factors = [[r.context, GL.ONE, 'one'], [second, GL.SRC_ALPHA, 'src-alpha'],
        [r.context, GL.DST_COLOR, 'dst'], [second, GL.ONE, 'one'],
        [r.context, GL.SRC_ALPHA, 'src-alpha']];
    for (const [gl, factor] of factors)
    {
        draw(gl, factor);
        r.renderer.present(gl);
    }
    const [query] = second.glGenQueries(1);
    second.glBeginQuery(GL.SAMPLES_PASSED, query);
    draw(second, GL.DST_COLOR);
    second.glEndQuery(GL.SAMPLES_PASSED);
    const counted = second.glGetQueryObject(query, GL.QUERY_RESULT);
    draw(r.context, GL.ONE_MINUS_SRC_ALPHA);
    const read = r.context.glReadPixels(0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE);
    // Gone with its frames still waiting: theirs are drawn, and nobody hangs.
    second.destroy();
    assert.equal((await read).length, 4);
    assert.deepEqual(await counted, [7]);
    await r.renderer.settled();
    const blended = r.gpu.calls.filter((/** @type {any} */ call)=>call.op === 'setPipeline')
        .map((/** @type {any} */ call)=>call.pipeline.descriptor.fragment.targets[0].blend
            ?.color.srcFactor).filter(Boolean);
    assert.deepEqual(blended, [...factors.map(([, , name])=>name), 'dst', 'one-minus-src-alpha']);
    const made = r.gpu.of('createRenderPipeline').map(p=>p.descriptor.label);
    assert.equal(new Set(made).size, made.length, 'each made once');
    assert.deepEqual(r.divergences, []);
});

test('the device lost while pipelines compile ends the wait', { timeout: 10000 }, async()=>{
    const r = rig();
    const lost = ()=>Promise.reject(new Error('the device was lost'));
    /** @type {((made: Promise<any>) => void)[]} */
    const compiling = [];
    r.gpu.device.createRenderPipelineAsync = ()=>new Promise(resolve=>{ compiling.push(resolve); });
    threeBlends(r.context);
    r.renderer.present(r.context);
    await new Promise(resolve=>setTimeout(resolve, 5));
    assert.ok(compiling.length >= 3);
    r.gpu.device.createRenderPipelineAsync = lost;
    compiling.forEach(settle=>settle(lost()));
    await r.renderer.settled();
    assert.ok(r.divergences.some(text=>text.includes('the device was lost')));
    assert.equal(r.renderer.diagnostics().waiting.recordings, 0);
});

test('an index list over a buffer unwritten for long is not scanned, a write into it is still '
    + 'behind the draws before, and from then on it is scanned again', async()=>{
    const r = rig();
    const { context } = r;
    triangle(r, 0x1000);
    triangle(r, 0x1000 + 3 * STRIDE);
    context.glGenBuffersARB(1);
    context.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    context.glBufferDataARB(GL.ARRAY_BUFFER, 6 * STRIDE, 0x1000, GL.STATIC_DRAW);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
    r.words(0x2000, [0, 1, 2]);
    r.floats(0x3000, [9]);
    const draw = ()=>context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000);
    const write = ()=>context.glBufferSubDataARB(GL.ARRAY_BUFFER, 3 * STRIDE, 4, 0x3000);
    const figures = ()=>{
        const { renames, rangesWhole } = r.renderer.diagnostics();
        return { renames, rangesWhole };
    };
    const frames = async(/** @type {number} */ count)=>{
        for (let frame = 0; frame < count; frame++)
        {
            draw();
            await r.swap();
        }
    };
    await frames(STILL_FRAMES);
    assert.deepEqual(figures(), { renames: 0, rangesWhole: 0 }, 'written not long ago');
    await frames(1);
    assert.deepEqual(figures(), { renames: 0, rangesWhole: 1 });
    // Into vertices no draw read, but none was looked for: the draw keeps the bytes it had.
    r.gpu.calls.length = 0;
    draw();
    write();
    draw();
    await r.swap();
    assert.deepEqual(figures(), { renames: 1, rangesWhole: 2 });
    const bound = r.gpu.of('setVertexBuffer').slice(0, 2).map((/** @type {any} */ { buffer })=>
        new Float32Array(buffer.bytes.slice(3 * STRIDE, 3 * STRIDE + 4).buffer)[0]);
    assert.notEqual(bound[0], 9, 'the draw before the write');
    assert.equal(bound[1], 9, 'the draw behind it');
    // Caught once, it is asked exactly from here on, however long it stands.
    await frames(2 * STILL_FRAMES);
    draw();
    write();
    draw();
    await r.swap();
    assert.deepEqual(figures(), { renames: 1, rangesWhole: 2 });
});

test('buffers written now and then over hundreds of frames: every draw has the vertices its '
    + 'buffer held at the call', async()=>{
    let whole = 0;
    let renames = 0;
    for (let seed = 1; seed <= 6; seed++)
    {
        let state = seed * 7919;
        const next = (/** @type {number} */ below)=>{
            state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0;
            return (state >>> 9) % below;
        };
        const r = rig();
        const { context } = r;
        const VERTICES = 24;
        const held = [1, 2, 3].map(name=>new Float32Array(VERTICES * 3).fill(name));
        context.glGenBuffersARB(3);
        context.glEnableClientState(GL.VERTEX_ARRAY);
        held.forEach((values, k)=>{
            r.floats(0x4000, [...values]);
            context.glBindBufferARB(GL.ARRAY_BUFFER, k + 1);
            context.glBufferDataARB(GL.ARRAY_BUFFER, VERTICES * 12, 0x4000, GL.STATIC_DRAW);
        });
        for (let frame = 0; frame < 5 * STILL_FRAMES; frame++)
        {
            /** @type {number[][]} */
            const expected = [];
            r.gpu.calls.length = 0;
            for (let step = 0; step < 5; step++)
            {
                const k = next(3);
                context.glBindBufferARB(GL.ARRAY_BUFFER, k + 1);
                context.glVertexPointer(3, GL.FLOAT, 12, 0);
                // The first is never let stand, the others now and then written.
                if (next(k === 0 ? 4 : 400) === 0)
                {
                    const at = next(VERTICES);
                    held[k][at * 3] = frame + step / 8;
                    r.floats(0x3000, [held[k][at * 3]]);
                    context.glBufferSubDataARB(GL.ARRAY_BUFFER, at * 12, 4, 0x3000);
                }
                const indices = [0, 1, 2].map(()=>next(VERTICES));
                r.words(0x2000 + step * 16, indices);
                context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 0x2000 + step * 16);
                // Merged draws are told apart by their vertices, not by their number.
                expected.push(...indices.map(index=>
                    [...held[k].subarray(index * 3, index * 3 + 3)]));
            }
            await r.swap();
            /** @type {number[][]} */
            const drawn = [];
            /** @type {any} */
            let vertex = null;
            /** @type {any} */
            let index = null;
            for (const call of r.gpu.calls)
            {
                vertex = call.op === 'setVertexBuffer' ? call : vertex;
                index = call.op === 'setIndexBuffer' ? call : index;
                if (call.op === 'drawIndexed')
                {
                    const [count, , first = 0, base = 0] = call.args;
                    const from = index.offset + first * 4;
                    const list = new Uint32Array(index.buffer.bytes.slice(from,
                        from + count * 4).buffer);
                    const at = vertex.offset;
                    drawn.push(...[...list].map(one=>[...new Float32Array(vertex.buffer.bytes.slice(
                        at + (one + base) * 12, at + (one + base) * 12 + 12).buffer)]));
                }
            }
            assert.deepEqual(drawn, expected, `seed ${seed}, frame ${frame}`);
        }
        const stats = r.renderer.diagnostics();
        whole += stats.rangesWhole;
        renames += stats.renames;
    }
    assert.ok(whole > 1000 && renames > 50, `${whole} read whole, ${renames} renamed`);
});

test('a draw with an index past the end of its buffer object is told of, its indices read for the'
    + ' draw or, long unwritten, for this alone', async()=>{
    for (const still of [false, true])
    {
        for (const [last, base, told] of [[2, 0, 0], [3, 0, 1], [2, 1, 1]])
        {
            const r = rig();
            const { context } = r;
            /** @param {number} target @param {number} bytes @param {number} from */
            const put = (target, bytes, from)=>{
                const [name] = context.glGenBuffersARB(1);
                context.glBindBufferARB(target, name);
                context.glBufferDataARB(target, bytes, from, GL.STATIC_DRAW);
            };
            triangle(r, 0x1000);
            put(GL.ARRAY_BUFFER, 3 * STRIDE, 0x1000);
            context.glEnableClientState(GL.VERTEX_ARRAY);
            context.glVertexPointer(3, GL.FLOAT, STRIDE, 0);
            // The buffer's end names a vertex far past: no draw reaches it.
            r.words(0x2000, [0, 1, 2, 0, 1, last, 999]);
            put(GL.ELEMENT_ARRAY_BUFFER, 28, 0x2000);
            const draw = async()=>{
                context.glDrawElementsBaseVertex(GL.TRIANGLES, 3, GL.UNSIGNED_INT, 12, base);
                await r.swap();
            };
            if (still)
            {
                context.glDrawArrays(GL.TRIANGLES, 0, 3);
                for (let k = 0; k <= STILL_FRAMES; k++)
                {
                    await r.swap();
                }
                await draw();
                assert.ok(r.renderer.diagnostics().rangesWhole > 0, 'its indices are not read');
            }
            await draw();
            assert.equal(r.divergences.filter(said=>/index past the end/.test(said)).length,
                told, `last ${last}, base ${base}, still ${still}`);
        }
    }
});
