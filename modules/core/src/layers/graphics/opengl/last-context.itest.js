/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a deleted context gives back: its own objects at once, and the group's with the last
 * context of it. A program that makes its context anew at a change of mode, and relies on
 * wglDeleteContext to delete what it made, would otherwise hold both sets until the collector.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { createOpengl } from './exports.js';
import { createGpuRenderer } from './gpu.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { sharedGuest } from '../remote/lending.fixture.js';
import { playedAtOnce } from '../remote/direct3d.js';
import { playedOpengl, recordedOpengl } from '../remote/opengl.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { glRun, storesIn } from './run.fixture.js';

const DRAWABLE = { width: 16, height: 16, doubleBuffered: true, depthBits: 24, key: 'window' };

/** One renderer, the holds not let go of, and what the device holds of what it was asked for. */
const machine = ()=>{
    const gpu = createFakeDevice({ quiet: true });
    const backend = createBackend({ scratches: testScratch, device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 });
    /** @type {Set<any>} */
    const live = new Set();
    /** @param {string} name @param {number} length */
    const holds = (name, length)=>{
        const held = /** @type {any} */ (roomy.api.hold(name, length));
        const release = held.release.bind(held);
        held.release = ()=>{
            live.delete(held);
            release();
        };
        held.label = name;
        live.add(held);
        return held;
    };
    const renderer = createGpuRenderer({ backend, holds,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        texelCache: roomy.api.owner('texels') });
    /** The device's textures and buffers not destroyed. */
    const onDevice = { textures: 0, buffers: 0 };
    for (const [make, kind] of /** @type {const} */ ([['createTexture', 'textures'],
        ['createBuffer', 'buffers']]))
    {
        const made = gpu.device[make].bind(gpu.device);
        gpu.device[make] = (/** @type {any} */ descriptor)=>{
            const object = made(descriptor);
            const { destroy } = object;
            onDevice[kind]++;
            object.destroy = ()=>{
                onDevice[kind] -= object.destroyed ? 0 : 1;
                destroy();
            };
            return object;
        };
    }
    const memory = { guest: portOver(new Uint8Array(0x10000)), allocate: ()=>0x8000,
        free: ()=>{} };
    const context = ()=>{
        const gl = /** @type {any} */ (createGlContext({ run: glRun, holds, memory,
            gpu: renderer }));
        gl.attach(DRAWABLE);
        return gl;
    };
    const swap = async(/** @type {any} */ gl)=>{
        renderer.present(gl);
        await renderer.settled();
    };
    return { context, live, onDevice, renderer, swap, backend, holds, errors: gpu.errors };
};

/** Every kind of object with something in it, each drawn with. @param {any} gl */
const fill = gl=>{
    const [texture] = gl.glGenTextures(1);
    gl.glEnable(GL.TEXTURE_2D);
    for (const name of [0, texture])
    {
        gl.glBindTexture(GL.TEXTURE_2D, name);
        gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
        gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 32, 32, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            new Uint8Array(32 * 32 * 4).fill(0x40));
        triangle(gl);
    }
    const [vertices, mapped] = gl.glGenBuffersARB(2);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, vertices);
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 4096, null, GL.STATIC_DRAW);
    gl.glVertexPointer(3, GL.FLOAT, 0, 0);
    gl.glEnableClientState(GL.VERTEX_ARRAY);
    gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    gl.glDisableClientState(GL.VERTEX_ARRAY);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, mapped);
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 64, null, GL.STATIC_DRAW);
    gl.glMapBufferARB(GL.ARRAY_BUFFER, GL.WRITE_ONLY);
    const list = gl.glGenLists(1);
    gl.glNewList(list, GL.COMPILE);
    gl.glDrawPixels(2, 2, GL.RGBA, GL.UNSIGNED_BYTE, new Uint8Array(16).fill(0xaa));
    gl.glEndList();
    const [framebuffer] = gl.glGenFramebuffers(1);
    const [renderbuffer] = gl.glGenRenderbuffers(1);
    gl.bindFramebuffer(GL.FRAMEBUFFER, framebuffer, false);
    gl.bindRenderbuffer(GL.RENDERBUFFER, renderbuffer, false);
    gl.glRenderbufferStorageMultisample(GL.RENDERBUFFER, 0, GL.RGBA8, 16, 16);
    gl.glFramebufferRenderbuffer(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.RENDERBUFFER,
        renderbuffer);
    gl.glClear(GL.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(GL.FRAMEBUFFER, 0, false);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    return { texture, vertices, list };
};

/** @param {any} gl */
const triangle = gl=>{
    gl.glBegin(GL.TRIANGLES);
    gl.glVertex2f(-1, -1);
    gl.glVertex2f(1, -1);
    gl.glVertex2f(0, 1);
    gl.glEnd();
};

test('a hundred contexts made, filled and deleted leave nothing in the bottle and on the device '
    + 'no more than the first did', async()=>{
    const { context, live, onDevice, swap } = machine();
    /** @type {{ textures: number, buffers: number }[]} */
    const after = [];
    /** @type {number[]} */
    const held = [];
    for (let turn = 0; turn < 100; turn++)
    {
        const gl = context();
        fill(gl);
        await swap(gl);
        gl.flushDevice?.();
        gl.destroy();
        await swap(gl);
        after.push({ ...onDevice });
        held.push(live.size);
    }
    assert.deepEqual([...live].map(({ label })=>label), [], `held by turns: ${held.slice(0, 5)}`);
    assert.equal(storesIn().held, 0);
    assert.ok(after[99].textures <= after[9].textures && after[99].buffers <= after[9].buffers,
        `on the device after ten ${JSON.stringify(after[9])}, after a hundred ${
            JSON.stringify(after[99])}`);
});

test('a context deleted while another shares its objects takes none of them, and the last one all',
    async()=>{
        const { context, live, onDevice, swap, errors } = machine();
        const [first, second, later] = [context(), context(), context()];
        second.shareLists(first);
        const { texture, vertices, list } = fill(first);
        await swap(first);
        // Beside the room of a context's own immediate vertices.
        const shared = ()=>[...live].map(({ label })=>label).filter(name=>name !== 'gl/immediate')
            .sort();
        const before = shared();
        assert.deepEqual(before, ['gl/lists']);
        const { held } = storesIn();
        assert.equal(held, 2);
        first.flushDevice?.();
        first.destroy();
        assert.deepEqual(shared(), before, 'the list\'s bytes stand');
        assert.equal(storesIn().held, held, 'and the shared stores');
        // The second draws with them, and a third joins the group.
        later.shareLists(second);
        for (const gl of [second, later])
        {
            gl.glEnable(GL.TEXTURE_2D);
            gl.glBindTexture(GL.TEXTURE_2D, texture);
            assert.equal(gl.glIsTexture(texture), GL.TRUE);
            triangle(gl);
            gl.glBindBufferARB(GL.ARRAY_BUFFER, vertices);
            assert.equal(gl.glGetBufferParameterivARB(GL.ARRAY_BUFFER, GL.BUFFER_SIZE)[0], 4096);
            gl.glCallList(list);
            assert.equal(gl.glGetError(), GL.NO_ERROR);
        }
        await swap(second);
        second.destroy();
        assert.deepEqual(shared(), before, 'one shares them still');
        // Drawn with and not on the queue yet: what the frame reads goes after it.
        triangle(later);
        later.flushDevice?.();
        later.destroy();
        assert.equal(live.size, 0);
        await swap(later);
        assert.deepEqual(errors, [], 'no frame read what was gone');
        // Names begin anew in the next context.
        /** @type {number[]} */
        const textures = [];
        for (let turn = 0; turn < 3; turn++)
        {
            const next = context();
            assert.equal(fill(next).texture, 1);
            await swap(next);
            textures.push(onDevice.textures);
            next.flushDevice?.();
            next.destroy();
        }
        assert.equal(textures[2], textures[0], 'what it makes lies where the last one\'s lay');
    });

/**
 * A recorded OpenGL root whose every call is played at once on its twin, both over the
 * program's memory in a run's memory.
 *
 * @param {Awaited<ReturnType<typeof sharedGuest>>} shared
 */
const loopback = shared=>(/** @type {any} */ factory, /** @type {any} */ services)=>
    recordedOpengl(factory, services, playedAtOnce(/** @type {any} */ (playedOpengl(factory,
        { ...services, borrower: shared.borrower, writeBack: shared.raw.setBytes })),
    shared), shared.holdPages);

test('through OPENGL32 and the side that draws, a context deleted and made anew holds one set',
    async()=>{
        for (const remote of [undefined, loopback])
        {
            const { onDevice, backend, live, holds } = machine();
            const shared = await sharedGuest({ ramBytes: 0x40000 });
            const free = /** @type {number[]} */ ([]);
            let next = 0x20000;
            const opengl = createOpengl({
                run: glRun,
                guest: shared.guest,
                holds,
                scratch: { allocate: ()=>{
                    next += 0x100;
                    return free.pop() ?? next;
                }, free: at=>free.push(at) },
                screen: ()=>({ width: 16, height: 16 }),
                present: ()=>{},
                backend: ()=>backend,
                createRenderer: createGpuRenderer,
                createSampler: descriptor=>({ kind: 'sampler', descriptor }),
                remote: remote?.(shared),
            });
            const table = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
                opengl.table);
            const gl = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
                table[name].handler(args);
            assert.equal(gl('wglSetPixelFormat', 0x900d, 1, 0), 1);
            /** @type {number[]} */
            const after = [];
            for (let turn = 0; turn < 20; turn++)
            {
                const context = gl('wglCreateContext', 0x900d);
                assert.equal(gl('wglMakeCurrent', 0x900d, context), 1);
                for (const name of [1, 2, 3])
                {
                    gl('glBindTexture', GL.TEXTURE_2D, name);
                    gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
                    gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 16, 16, 0, GL.RGBA,
                        GL.UNSIGNED_BYTE, 0x1000);
                    gl('glEnable', GL.TEXTURE_2D);
                    gl('glBegin', GL.TRIANGLES);
                    [[0, 0], [1, 0], [0, 1]].forEach(([x, y])=>gl('glVertex2i', x, y));
                    gl('glEnd');
                }
                await gl('wglSwapBuffers', 0x900d);
                assert.equal(gl('wglDeleteContext', context), 1);
                await new Promise(resolve=>setImmediate(resolve));
                after.push(onDevice.textures);
            }
            assert.ok(after[19] <= after[2],
                `${remote ? 'played' : 'direct'}: textures by turns ${after}`);
            assert.deepEqual([...live].filter(({ label })=>label !== 'gl/immediate'), []);
        }
    });
