/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOpengl } from '../opengl/exports.js';
import { GL, PFD } from '../opengl/constants.js';
import { TEX } from '../opengl/formats.js';
import { PIXEL_FORMATS } from '../opengl/pixelformat.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { createReceiver, createSender } from './channel.js';
import { CALLS_BYTES, REPLIES_BYTES, createRingMemory } from './ring.js';
import { playedAtOnce } from './direct3d.js';
import { playedOpengl, recordedOpengl } from './opengl.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { sharedGuest } from './lending.fixture.js';
import { glRun } from '../opengl/run.fixture.js';
import { createGpuRenderer } from '../opengl/gpu.js';
import { plain } from './plain.fixture.js';

/** The dword a guest pushes for a GLfloat. @param {number} value */
function floatBits(value){
    const view = new DataView(new ArrayBuffer(4));
    view.setFloat32(0, value, true);
    return view.getUint32(0, true);
}

/** The two dwords a guest pushes for a GLdouble, low word first. @param {number} value */
function doubleBits(value){
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value, true);
    return [view.getUint32(0, true), view.getUint32(4, true)];
}

/**
 * Three frames through OPENGL32's exports on a device, and every call they
 * asked of the GPU, frame by frame: two contexts sharing their objects, a
 * texture from guest memory and redefined in part between frames, a buffer
 * object from guest memory and one written through its mapping, client
 * arrays the program rewrites between frames, client indices, and a
 * primitive in immediate mode.
 *
 * @param {(shared: Awaited<ReturnType<typeof sharedGuest>>) =>
 *     ((factory: any, services: any) => any)} [remote]
 */
async function framesThrough(remote){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
        now: ()=>0 });
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const bytes = shared.ram;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    let next = 0x20000;
    /** Every swap's replay, as the renderer queued it. @type {(PromiseLike<unknown> | null)[]} */
    const queued = [];
    const opengl = createOpengl({
        run: glRun,
        guest: shared.guest,
        holds: roomy.api.hold,
        scratch: { allocate: size=>{
            const at = next;
            next += size + 15 & ~15;
            return at;
        } },
        screen: ()=>({ width: 16, height: 16 }),
        present: ()=>{},
        backend: ()=>backend,
        createRenderer: createGpuRenderer,
        createSampler: descriptor=>({ kind: 'sampler',
            id: `sampler-${JSON.stringify(descriptor)}`, descriptor }),
        frameQueued: settled=>{
            // An immediate replay is on the queue already.
            queued.push(settled ?? null);
            return null;
        },
        remote: remote && remote(shared),
    });
    const table = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        opengl.table);
    /** @param {string} name @param {number[]} args */
    const gl = (name, ...args)=>table[name].handler(args);

    const contexts = [0x900d, 0x900e].map(hdc=>{
        assert.equal(gl('wglSetPixelFormat', hdc, 1, 0), 1);
        const context = gl('wglCreateContext', hdc);
        assert.notEqual(context, 0);
        return { hdc, context };
    });
    assert.equal(gl('wglShareLists', contexts[0].context, contexts[1].context), 1);
    const [first, second] = contexts;
    assert.equal(gl('wglMakeCurrent', first.hdc, first.context), 1);
    /** @param {number} size */
    const ortho = size=>{
        gl('glMatrixMode', GL.PROJECTION);
        gl('glLoadIdentity');
        const [zl, zh] = doubleBits(0);
        const [sl, sh] = doubleBits(size);
        const [nl, nh] = doubleBits(-1);
        const [fl, fh] = doubleBits(1);
        gl('glOrtho', zl, zh, sl, sh, zl, zh, sl, sh, nl, nh, fl, fh);
        gl('glMatrixMode', GL.MODELVIEW);
        gl('glLoadIdentity');
    };
    ortho(16);

    shared.writing(0x1000, 64);
    for (let i = 0; i < 64; i++)
    {
        bytes[0x1000 + i] = i * 4;
    }
    gl('glGenTextures', 1, 0x3000);
    const texture = view.getUint32(0x3000, true);
    gl('glBindTexture', GL.TEXTURE_2D, texture);
    gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0x1000);

    shared.writing(0x1100, 32);
    [0, 0, 8, 0, 0, 8, 8, 8].forEach((value, i)=>view.setFloat32(0x1100 + i * 4, value, true));
    gl('glGenBuffersARB', 2, 0x3000);
    const vertices = view.getUint32(0x3000, true);
    const colours = view.getUint32(0x3004, true);
    gl('glBindBufferARB', GL.ARRAY_BUFFER, vertices);
    gl('glBufferDataARB', GL.ARRAY_BUFFER, 32, 0x1100, GL.STATIC_DRAW);
    gl('glBindBufferARB', GL.ARRAY_BUFFER, colours);
    gl('glBufferDataARB', GL.ARRAY_BUFFER, 16, 0, GL.DYNAMIC_DRAW);
    const mapped = gl('glMapBufferARB', GL.ARRAY_BUFFER, GL.WRITE_ONLY);
    assert.notEqual(mapped, 0);
    shared.writing(mapped, 16);
    bytes.set([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255], mapped);
    assert.equal(gl('glUnmapBufferARB', GL.ARRAY_BUFFER), 1);
    gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
    shared.writing(0x1200, 24);
    [0, 1, 2, 2, 1, 3].forEach((index, i)=>view.setUint32(0x1200 + i * 4, index, true));

    /** @type {string[]} */
    const frames = [];
    for (let frame = 0; frame < 3; frame++)
    {
        const current = frame === 1 ? second : first;
        assert.equal(gl('wglMakeCurrent', current.hdc, current.context), 1);
        if (frame === 1)
        {
            ortho(16);
        }
        gl('glClearColor', floatBits(frame / 4), floatBits(0), floatBits(0), floatBits(1));
        gl('glClear', GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT);

        // Client arrays the program rewrote since the last frame.
        shared.writing(0x1400, 0x200);
        [0, 0, 4 + frame, 0, 0, 4 + frame].forEach((value, i)=>
            view.setFloat32(0x1400 + i * 4, value, true));
        [0, 0, 1, 0, 0, 1].forEach((value, i)=>view.setFloat32(0x1500 + i * 4, value, true));
        gl('glEnable', GL.TEXTURE_2D);
        gl('glBindTexture', GL.TEXTURE_2D, texture);
        gl('glEnableClientState', GL.VERTEX_ARRAY);
        gl('glEnableClientState', GL.TEXTURE_COORD_ARRAY);
        gl('glVertexPointer', 2, GL.FLOAT, 0, 0x1400);
        gl('glTexCoordPointer', 2, GL.FLOAT, 0, 0x1500);
        gl('glDrawArrays', GL.TRIANGLES, 0, 3);
        gl('glDisableClientState', GL.TEXTURE_COORD_ARRAY);
        gl('glDisable', GL.TEXTURE_2D);

        // A buffer object's vertices and colours, through client indices.
        gl('glEnableClientState', GL.COLOR_ARRAY);
        gl('glBindBufferARB', GL.ARRAY_BUFFER, vertices);
        gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
        gl('glBindBufferARB', GL.ARRAY_BUFFER, colours);
        gl('glColorPointer', 4, GL.UNSIGNED_BYTE, 0, 0);
        gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
        gl('glDrawElements', GL.TRIANGLES, 6, GL.UNSIGNED_INT, 0x1200);
        gl('glDisableClientState', GL.COLOR_ARRAY);
        gl('glDisableClientState', GL.VERTEX_ARRAY);

        gl('glBegin', GL.TRIANGLES);
        gl('glColor3f', floatBits(0), floatBits(0), floatBits(1));
        gl('glVertex2f', floatBits(8), floatBits(8));
        gl('glVertex2f', floatBits(16), floatBits(8));
        gl('glVertex2f', floatBits(8), floatBits(16));
        gl('glEnd');

        assert.equal(await gl('wglSwapBuffers', current.hdc), 1);
        // A renderer elsewhere queues the frame once the swap reaches it.
        while (queued.length <= frame)
        {
            await new Promise(resolve=>setTimeout(resolve, 0));
        }
        await queued[frame];
        // Where in the caller's own memory a write's bytes lay is not asked of the GPU: a
        // played side hands them where the program's memory holds them.
        frames.push(JSON.stringify(plain(gpu.calls.map(call=>(call.op === 'writeBuffer'
            ? { ...call, dataOffset: 0 } : call)))));
        gpu.reset();

        shared.writing(0x1000, 0x10);
        bytes.fill(0xc0 + frame, 0x1000, 0x1010);
        gl('glBindTexture', GL.TEXTURE_2D, texture);
        gl('glTexSubImage2D', GL.TEXTURE_2D, 0, 0, 0, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE, 0x1000);
    }
    assert.equal(gl('wglMakeCurrent', 0, 0), 1);
    return { frames, opengl };
}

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

test('OpenGL frames played from a record ask of the GPU what the contexts themselves asked',
    async()=>{
        const direct = await framesThrough();
        const played = await framesThrough(loopback);
        assert.equal(played.frames.length, direct.frames.length);
        assert.ok(direct.frames.every(frame=>frame.includes('drawIndexed')),
            'every frame drew');
        played.frames.forEach((frame, index)=>assert.ok(frame === direct.frames[index],
            `frame ${index} asked the same`));
    });

test('a recorded context answers the program as a context on a device does', async()=>{
    const { opengl } = await framesThrough(loopback);
    const table = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        opengl.table);
    assert.equal(table.wglMakeCurrent.handler([0x900d, 0x0e000000]), 1);
    assert.equal(table.glGetError.handler([]), GL.NO_ERROR);
    assert.equal(opengl.diagnostics().contexts, 2);
});

/**
 * glReadPixels through OPENGL32's exports on a device: the window's colour
 * filled on the fake device (its top row blue, the rest red, BGRA), a 2x2
 * read across its top edge, and what lands in the program's memory.
 *
 * @param {(shared: Awaited<ReturnType<typeof sharedGuest>>) =>
 *     ((factory: any, services: any) => any)} [remote]
 * @returns {Promise<number[]>}
 */
async function readThrough(remote){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
        now: ()=>0 });
    const shared = await sharedGuest({ ramBytes: 0x10000 });
    const bytes = shared.ram;
    const opengl = createOpengl({
        run: glRun,
        guest: shared.guest,
        holds: roomy.api.hold,
        scratch: { allocate: ()=>0x8000 },
        screen: ()=>({ width: 16, height: 16 }),
        present: ()=>{},
        backend: ()=>backend,
        createRenderer: createGpuRenderer,
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        frameQueued: ()=>null,
        remote: remote && remote(shared),
    });
    const table = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        opengl.table);
    /** @param {string} name @param {number[]} args */
    const gl = (name, ...args)=>table[name].handler(args);
    assert.equal(gl('wglSetPixelFormat', 0x900d, 1, 0), 1);
    assert.equal(gl('wglMakeCurrent', 0x900d, gl('wglCreateContext', 0x900d)), 1);
    gl('glClear', GL.COLOR_BUFFER_BIT);
    // The played side makes the window's surfaces when the context is made current there.
    let colour = null;
    while (!colour)
    {
        colour = gpu.of('createTexture').map((/** @type {any} */ call)=>call.texture)
            .reverse().find((/** @type {any} */ texture)=>/gl-colour/.test(
                texture.descriptor.label ?? ''));
        if (!colour)
        {
            await new Promise(resolve=>setTimeout(resolve, 0));
        }
    }
    for (let at = 0; at < colour.bytes.length; at += 4)
    {
        colour.bytes.set(at < colour.extent.width * 4 ? [255, 0, 0, 255] : [0, 0, 255, 255], at);
    }
    const height = colour.extent.height;
    const answer = gl('glReadPixels', 0, height - 1, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE, 0x4000);
    assert.ok(answer instanceof Promise, 'the call waits for the pixels');
    assert.equal(await answer, 0);
    return [...bytes.subarray(0x4000, 0x4010)];
}

/**
 * An occlusion query around one triangle through OPENGL32's exports on a
 * device that counts no samples, and the result the program reads.
 *
 * @param {(shared: Awaited<ReturnType<typeof sharedGuest>>) =>
 *     ((factory: any, services: any) => any)} [remote]
 * @returns {Promise<number>}
 */
async function queryThrough(remote){
    const gpu = createFakeDevice({ occlusionSamples: ()=>7 });
    const backend = createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
        now: ()=>0 });
    const shared = await sharedGuest({ ramBytes: 0x10000 });
    const bytes = shared.ram;
    const opengl = createOpengl({
        run: glRun,
        guest: shared.guest,
        holds: roomy.api.hold,
        scratch: { allocate: ()=>0x8000 },
        screen: ()=>({ width: 16, height: 16 }),
        present: ()=>{},
        backend: ()=>backend,
        createRenderer: createGpuRenderer,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        frameQueued: ()=>null,
        remote: remote && remote(shared),
    });
    const table = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        opengl.table);
    /** @param {string} name @param {number[]} args */
    const gl = (name, ...args)=>table[name].handler(args);
    assert.equal(gl('wglSetPixelFormat', 0x900d, 1, 0), 1);
    assert.equal(gl('wglMakeCurrent', 0x900d, gl('wglCreateContext', 0x900d)), 1);
    gl('glGenQueries', 1, 0x4000);
    const name = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0x4000, true);
    gl('glBeginQuery', GL.SAMPLES_PASSED, name);
    gl('glBegin', GL.TRIANGLES);
    gl('glVertex2f', floatBits(0), floatBits(0));
    gl('glVertex2f', floatBits(1), floatBits(0));
    gl('glVertex2f', floatBits(0), floatBits(1));
    gl('glEnd');
    gl('glEndQuery', GL.SAMPLES_PASSED);
    await gl('glGetQueryObjectuiv', name, 0x8866, 0x4010);
    return new DataView(bytes.buffer, bytes.byteOffset).getUint32(0x4010, true);
}

test('an occlusion query answers what the device counted, wherever the device is', async()=>{
    assert.equal(await queryThrough(), 7);
    assert.equal(await queryThrough(loopback), 7);
    try
    {
        assert.equal(await queryThrough(acrossRings), 7);
    }
    finally
    {
        for (const end of ends.splice(0))
        {
            end();
        }
    }
});

test('glReadPixels on a device writes what was drawn, wherever the device is', async()=>{
    // Bottom row first: the window's top row is the read's bottom one.
    const expected = [0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 0, 0, 0, 0, 0, 0];
    assert.deepEqual(await readThrough(), expected);
    assert.deepEqual(await readThrough(loopback), expected);
    try
    {
        assert.deepEqual(await readThrough(acrossRings), expected);
    }
    finally
    {
        for (const end of ends.splice(0))
        {
            end();
        }
    }
});

/**
 * A texture's level read back through OPENGL32's exports once a draw has put
 * it on the device: uploaded, drawn with, the window swapped, then
 * glGetTexImage into the program's memory.
 *
 * @param {(shared: Awaited<ReturnType<typeof sharedGuest>>) =>
 *     ((factory: any, services: any) => any)} [remote]
 * @returns {Promise<number[]>}
 */
async function texelsThrough(remote){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
        now: ()=>0 });
    const shared = await sharedGuest({ ramBytes: 0x10000 });
    const bytes = shared.ram;
    const opengl = createOpengl({
        run: glRun,
        guest: shared.guest,
        holds: roomy.api.hold,
        scratch: { allocate: ()=>0x8000 },
        screen: ()=>({ width: 16, height: 16 }),
        present: ()=>{},
        backend: ()=>backend,
        createRenderer: createGpuRenderer,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        frameQueued: ()=>null,
        remote: remote && remote(shared),
    });
    const table = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        opengl.table);
    /** @param {string} name @param {number[]} args */
    const gl = (name, ...args)=>table[name].handler(args);
    assert.equal(gl('wglSetPixelFormat', 0x900d, 1, 0), 1);
    assert.equal(gl('wglMakeCurrent', 0x900d, gl('wglCreateContext', 0x900d)), 1);
    gl('glGenTextures', 1, 0x4000);
    const name = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0x4000, true);
    gl('glBindTexture', GL.TEXTURE_2D, name);
    gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    shared.writing(0x6000, 64);
    bytes.set(Uint8Array.from({ length: 64 }, (_, at)=>(at * 7 + 3) & 0xff), 0x6000);
    gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0x6000);
    gl('glEnable', GL.TEXTURE_2D);
    gl('glBegin', GL.TRIANGLES);
    gl('glVertex2f', floatBits(0), floatBits(0));
    gl('glVertex2f', floatBits(1), floatBits(0));
    gl('glVertex2f', floatBits(0), floatBits(1));
    gl('glEnd');
    await gl('wglSwapBuffers', 0x900d);
    await new Promise(resolve=>setTimeout(resolve, 0));
    await gl('glGetTexImage', GL.TEXTURE_2D, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0x7000);
    return [...bytes.subarray(0x7000, 0x7040)];
}

test('a level read back answers what was uploaded, wherever the device is', async()=>{
    // The program's side of a graphics worker keeps no texels at all: the
    // read is answered by the side that draws, which reads the device.
    const expected = Array.from({ length: 64 }, (_, at)=>(at * 7 + 3) & 0xff);
    assert.deepEqual(await texelsThrough(), expected);
    assert.deepEqual(await texelsThrough(loopback), expected);
    try
    {
        assert.deepEqual(await texelsThrough(acrossRings), expected);
    }
    finally
    {
        for (const end of ends.splice(0))
        {
            end();
        }
    }
});

/**
 * A recorded OpenGL root whose calls cross a root's rings to their played
 * twin, as they cross to the graphics worker, each side read as its bell rings.
 *
 * @param {Awaited<ReturnType<typeof sharedGuest>>} shared
 */
const acrossRings = shared=>(/** @type {any} */ factory, /** @type {any} */ services)=>{
    const rings = { calls: createRingMemory({ capacity: CALLS_BYTES, align: 8 }),
        replies: createRingMemory({ capacity: REPLIES_BYTES, align: 8 }) };
    const played = playedOpengl(factory, { ...services, borrower: shared.borrower,
        writeBack: shared.raw.setBytes });
    const receiver = createReceiver({ played: /** @type {any} */ (played), rings });
    const sender = createSender({ rings, lending: shared.lent });
    ends.push(()=>{
        sender.close();
        receiver.close();
    });
    return recordedOpengl(factory, services, sender, shared.holdPages);
};
/** @type {(() => void)[]} */
const ends = [];

test('OpenGL frames whose calls cross a root\'s rings draw as the contexts themselves drew, and the'
    + ' renderer\'s account of them comes back', async()=>{
    try
    {
        const direct = await framesThrough();
        const played = await framesThrough(acrossRings);
        // The same calls; where among them a pipeline built in a promise lands, and so
        // the number every GPU object after it gets, is the rings' turns, which lending
        // and the event loop's order move: an object is compared by its kind.
        const asked = (/** @type {string} */ frame)=>JSON.parse(frame)
            .map((/** @type {any} */ call)=>JSON.stringify(call)
                .replace(/"([A-Za-z]+)-\d+"/g, '"$1"')
                .replace(/(createBuffer|createRenderPipeline|createBindGroup|shaderModule|pass)-\d+/g,
                    '$1'))
            .sort();
        played.frames.forEach((frame, index)=>assert.deepEqual(asked(frame),
            asked(direct.frames[index]), `frame ${index} asked the same`));
        // The account is the one the played renderer gave when last asked:
        // it comes back once the question has crossed the ring and the answer
        // crossed back, however long a loaded machine takes to carry them.
        let account = played.opengl.diagnostics();
        while (account.gpu?.frames !== 3)
        {
            await new Promise(resolve=>setTimeout(resolve, 2));
            account = played.opengl.diagnostics();
        }
        assert.equal(account.gpu?.frames, 3);
    }
    finally
    {
        for (const end of ends.splice(0))
        {
            end();
        }
    }
});

test('a batch that filled a recording is given back once it is sent, and where sending failed',
    async()=>{
        for (const settle of ['resolve', 'reject'])
        {
            /** @type {Record<string, (value?: any) => void>} */
            const how = {};
            let sent = /** @type {Promise<void> | null} */ (new Promise((resolve, reject)=>{
                Object.assign(how, { resolve, reject });
            }));
            const { borrower } = await sharedGuest();
            const played = playedOpengl(()=>({ filled: ()=>{
                const now = sent;
                sent = null;
                return now;
            } }), /** @type {any} */ ({ borrower, writeBack: ()=>{} }));
            let given = 0;
            const spent = ()=>played.spent(new ArrayBuffer(8), ()=>{
                given++;
            });
            spent();
            assert.equal(given, 0, 'the ring waits');
            how[settle](new Error('lost'));
            await new Promise(resolve=>{
                setImmediate(resolve);
            });
            assert.equal(given, 1, `${settle}: the ring reads on`);
            spent();
            assert.equal(given, 2, 'and the next batch waits for nothing');
        }
    });

/**
 * A texture drawn into the bitmap of a memory DC, sized or not, given whole and in part, and
 * the bitmap at glFinish: a context there is the engine's own to draw, whatever draws windows.
 *
 * @param {number} internal
 * @param {(shared: Awaited<ReturnType<typeof sharedGuest>>) =>
 *     ((factory: any, services: any) => any)} [remote]
 * @returns {Promise<number[]>}
 */
async function bitmapThrough(internal, remote){
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const bytes = shared.ram;
    /** @type {string[]} */
    const lost = [];
    const SIDE = 4;
    const surface = { width: SIDE, height: SIDE, bitCount: 32, pitch: SIDE * 4, topDown: true,
        bytes: new Uint8Array(SIDE * SIDE * 4).fill(0xcd), offset: 0 };
    let next = 0x20000;
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    const opengl = createOpengl({ run: glRun, guest: shared.guest, holds: roomy.api.hold,
        scratch: { allocate: size=>(next += size + 15 & ~15) - (size + 15 & ~15) },
        screen: ()=>({ width: 16, height: 16 }), present: ()=>{}, backend: ()=>backend,
        createRenderer: createGpuRenderer,
        createSampler: descriptor=>({ kind: 'sampler', descriptor }), frameQueued: ()=>null,
        describeDrawable: hdc=>(hdc === 0x20 ? { key: 'dc:0x20', width: SIDE, height: SIDE,
            memory: true } : { key: 'window', width: 16, height: 16 }),
        bitmapSurface: hdc=>(hdc === 0x20 ? { bitmap: 0x100, surface } : null),
        divergence: (_, detail, severity)=>void (severity === 'loss' && lost.push(detail)),
        remote: remote && remote(shared) });
    const table = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        opengl.table);
    /** @param {string} name @param {number[]} args */
    const gl = (name, ...args)=>table[name].handler(args);
    const format = 1 + PIXEL_FORMATS.findIndex(one=>
        (one.dwFlags & PFD.DRAW_TO_BITMAP) !== 0 && one.cColorBits === 32);
    assert.equal(gl('wglSetPixelFormat', 0x20, format, 0), 1);
    const onBitmap = gl('wglCreateContext', 0x20);
    assert.equal(gl('wglMakeCurrent', 0x20, onBitmap), 1);
    shared.writing(0x1000, 0x100);
    await gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, 0x10c0);
    assert.deepEqual([...bytes.subarray(0x10c0, 0x10c3)], [0xcd, 0xcd, 0xcd],
        'its buffer starts as the bitmap');
    bytes.fill(0xff, 0x1000, 0x1040);
    for (let k = 0; k < 16; k++)
    {
        bytes.set([200, 100, 50, 255], 0x1000 + k * 4);
    }
    bytes.set([10, 20, 30, 255], 0x1080);
    gl('glBindTexture', GL.TEXTURE_2D, 1);
    gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
    gl('glTexImage2D', GL.TEXTURE_2D, 0, internal, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0x1000);
    gl('glTexSubImage2D', GL.TEXTURE_2D, 0, 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, 0x1080);
    gl('glEnable', GL.TEXTURE_2D);
    const word = (/** @type {number} */ value)=>new Uint32Array(Float32Array.of(value).buffer)[0];
    gl('glBegin', GL.QUADS);
    for (const [x, y] of [[0, 0], [1, 0], [1, 1], [0, 1]])
    {
        gl('glTexCoord2f', word(x), word(y));
        gl('glVertex2f', word(x * 2 - 1), word(y * 2 - 1));
    }
    gl('glEnd');
    await gl('glFinish');
    assert.equal(await gl('glGetError'), GL.NO_ERROR);
    // Shared with a window's, whose textures the worker alone has the texels of: said.
    assert.equal(gl('wglSetPixelFormat', 0x900d, 1, 0), 1);
    const inWindow = gl('wglCreateContext', 0x900d);
    lost.length = 0;
    assert.equal(gl('wglShareLists', onBitmap, inWindow), 1);
    assert.equal(lost.length, remote ? 1 : 0, lost.join('; '));
    return [...surface.bytes];
}

for (const [name, internal] of Object.entries({ RGBA: GL.RGBA, RGBA8: GL.RGBA8,
    RGBA16F: TEX.RGBA16F }))
{
    test(`a ${name} texture is drawn into a memory DC's bitmap wherever the windows are drawn`,
        async()=>{
            const here = await bitmapThrough(internal);
            // The rectangle at the texture's first corner, the bitmap's last row.
            assert.deepEqual(here.slice(48, 56), [30, 20, 10, 255, 50, 100, 200, 255]);
            assert.deepEqual(await bitmapThrough(internal, loopback), here);
        });
}
