/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate for what a program's textures cost the GPU, counted on the device
 * that draws them, every texture by its format and size (`webgpu/ledger.js`'s
 * weights), in both places a device draws: on the run's own thread, and the
 * launcher's - the program's process in a worker with no device, its roots
 * played in the graphics worker. A DXT texture asked to stay blocks lands as
 * BC, its bytes the blocks' and not RGBA's; a texture the program lets go of
 * gives its bytes back; and textures made, uploaded and let go of in turn
 * leave the device where it was.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { graphicsModule } from './module.js';
import { serveGraphics } from './remote/worker.js';
import { linkedGraphics } from './remote/worker.fixture.js';
import { joinGraphicsClient, placeGraphicsClient } from './remote/client-link.js';
import { lendingOver } from './remote/lending.fixture.js';
import { createFakeDevice } from './webgpu/internal/fake-device.js';
import { textureBytes } from './webgpu/ledger.js';
import { FVF } from './webgpu/internal/vertexformat.js';
import { D3DFMT, D3DPOOL, D3D_OK } from './d3d9/constants.js';
import { D3DPT, D3DTA, D3DTOP, D3DTSS } from './d3d8/constants.js';
import { GL } from './opengl/constants.js';
import { graphicsWin32 } from './win32.fixture.js';
import { roomy, testCache } from '../cache/testing.fixture.js';
import { testLog } from '../log/testing.fixture.js';
import { withPointers } from '../memory/pointers.fixture.js';

/** A DXT1 texture's side: a whole number of blocks, its one level 8 KiB as BC1. */
const SIDE = 128;
const BC1_BYTES = SIDE * SIDE / 2;
const RGBA_BYTES = SIDE * SIDE * 4;

/**
 * The device's textures as it holds them: each live one by its format and its
 * bytes, weighed as the ledger weighs them.
 *
 * @param {ReturnType<typeof createFakeDevice>} gpu
 */
function heldOn(gpu){
    /** @type {Map<any, { format: string, bytes: number, width: number, height: number }>} */
    const live = new Map();
    const made = gpu.device.createTexture;
    gpu.device.createTexture = (/** @type {any} */ descriptor)=>{
        const texture = made(descriptor);
        const size = descriptor.size;
        live.set(texture, { format: descriptor.format, bytes: textureBytes(descriptor).bytes,
            width: Array.isArray(size) ? size[0] : size.width,
            height: Array.isArray(size) ? size[1] ?? 1 : size.height ?? 1 });
        const destroy = texture.destroy;
        texture.destroy = ()=>{
            live.delete(texture);
            return destroy.call(texture);
        };
        return texture;
    };
    return {
        /** Every live texture's bytes. */
        bytes: ()=>[...live.values()].reduce((sum, one)=>sum + one.bytes, 0),
        /** The live textures `side` texels square: here, the program's. @param {number} side */
        ofSide: side=>[...live.values()].filter(one=>one.width === side && one.height === side),
    };
}

/**
 * The guest's memory in a run's memory, as a process in a space has it: a guest
 * address is a place of the run's memory (a frame table of no moves), the RAM
 * lent to a graphics worker where it lies.
 */
async function guestInRun(){
    const lent = await lendingOver(4 << 20, 0x10000, 8);
    const whole = new Uint8Array(lent.run.memory.buffer);
    // Past the frame table, which lies in the RAM's second 64 KiB.
    let heap = lent.ram.byteOffset + 0x60000;
    const memory = withPointers({
        readBytes: (/** @type {number} */ at, /** @type {number} */ length)=>
            whole.slice(at, at + length),
        window: (/** @type {number} */ at, /** @type {number} */ length)=>
            whole.subarray(at, at + length),
        writeBytes: (/** @type {number} */ at, /** @type {Uint8Array} */ bytes)=>
            whole.set(bytes, at),
        shared: ()=>lent.ram,
        framesAt: ()=>lent.frames,
        ramInRun: ()=>true,
        holdPages: ()=>({ lend: -1 }),
        onGrow: ()=>{},
        adopt: ()=>{},
    });
    return {
        lent, memory, whole,
        /** @param {number} bytes */
        allocate: bytes=>{
            const at = heap;
            heap += (bytes + 0xfff) & ~0xfff;
            return at;
        },
    };
}

/** @param {any} memory */
async function hostWith(memory){
    /** @type {Record<string, any>} */
    const apis = {
        memory,
        // Every DC an OpenGL context draws on is one window's.
        win32: graphicsWin32({ gdi: ()=>({ createSurfaceDc: ()=>0, deleteSurfaceDc: ()=>false,
            describeDrawable: ()=>({ key: 'window', width: 4, height: 4 }) }) }),
        kernel: { pumpMemory: ()=>0 },
        bridge: { callGuest: ()=>Promise.resolve(0), callerThread: ()=>null },
        cache: (await testCache({ budget: 64 << 20, segmentBytes: 16 << 20 })).api,
        log: await testLog(),
    };
    return /** @type {any} */ ({ requireApi: (/** @type {string} */ name)=>apis[name] });
}

/**
 * A process joins the graphics worker through its own link. The run opens the
 * device and receives frames on a separate link, as in the launcher.
 *
 * @param {import('node:test').TestContext} t
 * @param {ReturnType<typeof createFakeDevice>} gpu
 * @param {Awaited<ReturnType<typeof lendingOver>>} lent
 */
async function graphicsWorker(t, gpu, lent){
    const linking = linkedGraphics(lent);
    const served = serveGraphics({ postMessage: ()=>assert.fail('expected a counted frame') }, {
        hold: roomy.api.space('gpu-allocation-worker').hold,
        run: linking.run, handlers: linking.handlers,
        gpu: { requestAdapter: async()=>({ features: gpu.device.features, info: {},
            requestDevice: async()=>gpu.device }) },
        canvas: (width, height)=>Object.assign(gpu.canvas, { width, height,
            transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
    });
    /** @type {Awaited<ReturnType<typeof placeGraphicsClient>> | undefined} */
    let place;
    /** @type {ReturnType<typeof joinGraphicsClient> | undefined} */
    let client;
    t.after(async()=>{
        try
        {
            await client?.close();
            await place?.forget();
            place?.release();
        }
        finally
        {
            served.close();
            await linking.close();
            assert.equal(served.scratch().held, 0, 'the worker returned its backend rooms');
        }
    });
    await linking.shows.call('graphics', 'open', [{ frames: 'count' }]);
    place = await placeGraphicsClient(lent.run, linking.shows, 1);
    client = joinGraphicsClient(lent.run, place.at, message=>assert.fail(message));
    return { worker: client, clientLink: client };
}

/**
 * The graphics layer of a program asking for DXT blocks kept, over a device with
 * `features`: drawing on its own thread, or the launcher's way.
 *
 * The layer is disposed when the test ends, failed or not: a test that throws
 * before it would leave the worker's ring and the device's timers open and the
 * run would never end.
 *
 * @param {import('node:test').TestContext} t
 * @param {'engine thread' | 'graphics worker'} where @param {string[]} features
 */
async function layerOn(t, where, features){
    t.after(()=>graphicsModule.dispose());
    const gpu = createFakeDevice({ features });
    Object.assign(gpu.device, { queue: gpu.queue,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const held = heldOn(gpu);
    const guest = await guestInRun();
    const config = where === 'engine thread'
        ? { device: { device: gpu.device, queue: gpu.queue, presentTo: ()=>{} } }
        : await graphicsWorker(t, gpu, guest.lent);
    const api = await graphicsModule.create({ ...config, run: guest.lent.run,
        compressedTextures: true,
        allocate: guest.allocate, free: ()=>{} }, await hostWith(guest.memory));
    return { api, held, guest, gpu };
}

const FVF_TEXTURED_QUAD = FVF.XYZRHW | FVF.DIFFUSE | (1 << FVF.TEXCOUNT_SHIFT);

/** A pre-transformed quad over a 4x4 target, sampling its texture once. */
function texturedQuad(){
    const stride = 28;
    const corners = [[0, 0, 0, 0], [4, 0, 1, 0], [0, 4, 0, 1], [0, 4, 0, 1], [4, 0, 1, 0],
        [4, 4, 1, 1]];
    const out = new DataView(new ArrayBuffer(stride * corners.length));
    corners.forEach(([x, y, u, v], index)=>{
        const at = index * stride;
        [x, y, 0.5, 1].forEach((value, i)=>out.setFloat32(at + i * 4, value, true));
        out.setUint32(at + 16, 0xffffffff, true);
        out.setFloat32(at + 20, u, true);
        out.setFloat32(at + 24, v, true);
    });
    return new Uint8Array(out.buffer);
}

/**
 * @typedef {Object} TextureProgram  What a program does with one DXT1 texture of
 *     SIDE a side: makes it and hands over its blocks, draws with it and shows
 *     the frame, and lets go of it (the frame after shown).
 * @property {() => Promise<any>} make
 * @property {(texture: any) => Promise<void>} draw
 * @property {(texture: any) => Promise<void>} release
 */

/** The DXT1 blocks a program hands over. */
const blocks = new Uint8Array(BC1_BYTES).fill(0x5a);

/**
 * A Direct3D 8 or 9 device of the layer: the blocks written through a lock.
 *
 * @param {any} api @param {Awaited<ReturnType<typeof guestInRun>>} guest
 * @param {'d3d8' | 'd3d9'} name
 * @returns {TextureProgram}
 */
function direct3d(api, guest, name){
    const root = api.create(name);
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(root.CreateDevice({ swapEffect: 1, backBufferCount: 1, backBufferWidth: 4,
        backBufferHeight: 4, backBufferFormat: D3DFMT.X8R8G8B8 }, out, 0), D3D_OK);
    const device = out.device;
    device.SetTextureStageState(0, D3DTSS.COLOROP, D3DTOP.SELECTARG1);
    device.SetTextureStageState(0, D3DTSS.COLORARG1, D3DTA.TEXTURE);
    assert.equal(name === 'd3d9' ? device.SetFVF(FVF_TEXTURED_QUAD)
        : device.SetVertexShader(FVF_TEXTURED_QUAD), D3D_OK);
    /** A frame shown, and every call before it played where the device draws. */
    const shown = async()=>{
        // Into a window that shows it, as the seam says of a program's own.
        assert.equal(device.Present(true), D3D_OK);
        await device.idle();
    };
    return {
        async make(){
            /** @type {{ texture?: any }} */
            const made = {};
            assert.equal(device.CreateTexture(SIDE, SIDE, 1, 0, D3DFMT.DXT1, D3DPOOL.MANAGED,
                made), D3D_OK);
            /** @type {{ pBits?: number }} */
            const locked = {};
            assert.equal(await made.texture.LockRect(0, locked, null, 0), D3D_OK);
            guest.whole.set(blocks, /** @type {number} */ (locked.pBits));
            assert.equal(made.texture.UnlockRect(0), D3D_OK);
            return made.texture;
        },
        async draw(texture){
            assert.equal(device.SetTexture(0, texture), D3D_OK);
            assert.equal(device.BeginScene(), D3D_OK);
            assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 2, texturedQuad(), 28),
                D3D_OK);
            assert.equal(device.EndScene(), D3D_OK);
            assert.equal(device.SetTexture(0, null), D3D_OK);
            await shown();
        },
        async release(texture){
            assert.equal(texture.release(), 0);
            // It leaves the device at the first present that finds it bound nowhere
            // (`d3d8/render.js`).
            await shown();
        },
    };
}

/** The dword a guest pushes for a GLfloat. @param {number} value */
const floatBits = value=>new Uint32Array(Float32Array.of(value).buffer)[0];

/**
 * An OpenGL context of the layer: the blocks given by glCompressedTexImage2D,
 * the texture let go of by glDeleteTextures.
 *
 * @param {any} api @param {Awaited<ReturnType<typeof guestInRun>>} guest
 * @returns {TextureProgram}
 */
function opengl(api, guest){
    // A swap shows the window's frame (the seam's `present` is for GDI's surfaces).
    const table = api.create('opengl', { present: ()=>{} }).table;
    /** @param {string} name @param {number[]} args */
    const gl = (name, ...args)=>table[name].handler(args);
    const hdc = 0x900d;
    assert.equal(gl('wglSetPixelFormat', hdc, 1, 0), 1);
    const context = gl('wglCreateContext', hdc);
    assert.equal(gl('wglMakeCurrent', hdc, context), 1);
    const names = guest.allocate(0x1000);
    const given = guest.allocate(BC1_BYTES);
    guest.whole.set(blocks, given);
    const view = new DataView(guest.whole.buffer);
    /** A frame shown, and every call before it played where the context draws. */
    const shown = async()=>{
        assert.equal(await gl('wglSwapBuffers', hdc), 1);
        await gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, names + 0x100);
    };
    return {
        async make(){
            gl('glGenTextures', 1, names);
            const name = view.getUint32(names, true);
            gl('glBindTexture', GL.TEXTURE_2D, name);
            gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
            gl('glCompressedTexImage2DARB', GL.TEXTURE_2D, 0, GL.COMPRESSED_RGB_S3TC_DXT1_EXT,
                SIDE, SIDE, 0, BC1_BYTES, given);
            return name;
        },
        async draw(name){
            gl('glEnable', GL.TEXTURE_2D);
            gl('glBindTexture', GL.TEXTURE_2D, name);
            gl('glBegin', GL.TRIANGLES);
            for (const [x, y] of [[0, 0], [1, 0], [0, 1]])
            {
                gl('glTexCoord2f', floatBits(x), floatBits(y));
                gl('glVertex2f', floatBits(x), floatBits(y));
            }
            gl('glEnd');
            gl('glBindTexture', GL.TEXTURE_2D, 0);
            await shown();
        },
        async release(name){
            view.setUint32(names, name, true);
            gl('glDeleteTextures', 1, names);
            await shown();
        },
    };
}

/** @type {Record<string, (api: any, guest: Awaited<ReturnType<typeof guestInRun>>) => TextureProgram>} */
const PROGRAMS = {
    'Direct3D 9': (api, guest)=>direct3d(api, guest, 'd3d9'),
    'Direct3D 8': (api, guest)=>direct3d(api, guest, 'd3d8'),
    OpenGL: opengl,
};

/** Where a device draws: the run's own thread, and the launcher's way. */
const PLACES = /** @type {const} */ (['engine thread', 'graphics worker']);

for (const [apiName, programOf] of Object.entries(PROGRAMS))
{
    for (const where of PLACES)
    {
        test(`${apiName} drawn on the ${where}: a DXT1 texture asked to stay blocks lands on`
            + ' the GPU as BC1, its bytes the blocks\', and the report says so', async t=>{
            const { api, held, guest } = await layerOn(t, where, ['texture-compression-bc']);
            const program = programOf(api, guest);
            await program.draw(await program.make());
            assert.deepEqual(held.ofSide(SIDE).map(one=>[one.format, one.bytes]),
                [['bc1-rgba-unorm', BC1_BYTES]], `not RGBA's ${RGBA_BYTES} bytes`);
            // What the device that drew took, not what the program's thread saw.
            assert.deepEqual(/** @type {any} */ (graphicsModule.diagnostics()).metrics
                .blockCompression, {
                asked: true, deviceHasBc: true, deviceHasAstc: false, on: true, astc: false });
        });

        test(`${apiName} drawn on the ${where}: a texture the program lets go of gives its GPU`
            + ' bytes back, and made and let go of again and again leaves them flat',
        async t=>{
            const { api, held, guest } = await layerOn(t, where, ['texture-compression-bc']);
            const program = programOf(api, guest);
            // A first texture's frame makes what any frame needs (targets, depth); the
            // device's bytes are counted from there.
            const first = await program.make();
            await program.draw(first);
            await program.release(first);
            const before = held.bytes();
            const texture = await program.make();
            await program.draw(texture);
            assert.equal(held.bytes(), before + BC1_BYTES, 'held while the program holds it');
            await program.release(texture);
            assert.equal(held.bytes(), before, 'given back once let go of');
            for (let cycle = 0; cycle < 24; cycle++)
            {
                const again = await program.make();
                await program.draw(again);
                await program.release(again);
                assert.equal(held.bytes(), before, `flat after cycle ${cycle}`);
            }
        });
    }
}
