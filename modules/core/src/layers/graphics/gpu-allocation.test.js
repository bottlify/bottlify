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
 * leave the device where it was. Seeded programs of every API then make and
 * drop resources of every kind: the device's ledger says what the device holds
 * at every step, and nothing is held once the program and its layer are gone.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    FVF_TEXTURED_QUAD, PLACES, RESOURCES, floatBits, layerOn, modernDevice, seeded, texturedQuad,
} from './gpu-programs.fixture.js';
import { trackDevice } from './webgpu/ledger.js';
import { D3DFMT, D3DPOOL, D3D_OK } from './d3d9/constants.js';
import { D3DPT, D3DTA, D3DTOP, D3DTSS } from './d3d8/constants.js';
import { DXGI_FORMAT, S_OK } from './d3d10/constants.js';
import { GL } from './opengl/constants.js';

/** @typedef {Awaited<ReturnType<typeof layerOn>>['guest']} Guest */

/** A DXT1 texture's side: a whole number of blocks, its one level 8 KiB as BC1. */
const SIDE = 128;
const BC1_BYTES = SIDE * SIDE / 2;
const RGBA_BYTES = SIDE * SIDE * 4;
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
 * @param {any} api @param {Guest} guest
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

/**
 * An OpenGL context of the layer: the blocks given by glCompressedTexImage2D,
 * the texture let go of by glDeleteTextures.
 *
 * @param {any} api @param {Guest} guest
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

/**
 * A Direct3D 10 or 11 device of the layer: the blocks given as the texture is made.
 *
 * @param {any} api @param {boolean} eleven @returns {TextureProgram}
 */
function modern(api, eleven){
    const { device, context, swapChain } = modernDevice(api, eleven);
    const ok = (/** @type {number} */ hr)=>assert.equal(hr, S_OK);
    const shown = async()=>{
        swapChain.Present(0, 0);
        await device.idle();
    };
    return {
        async make(){
            /** @type {any} */
            const made = {};
            ok(device.CreateTexture2D({ Width: SIDE, Height: SIDE, MipLevels: 1, ArraySize: 1,
                Format: DXGI_FORMAT.BC1_UNORM, SampleDesc: { Count: 1, Quality: 0 }, Usage: 0,
                BindFlags: 0x8, CPUAccessFlags: 0, MiscFlags: 0 },
            [{ pSysMem: blocks, SysMemPitch: SIDE * 2, SysMemSlicePitch: 0 }], made));
            return made.resource;
        },
        async draw(texture){
            /** @type {any} */
            const view = {};
            ok(device.CreateShaderResourceView(texture, null, view));
            context.PSSetShaderResources(0, [view.view]);
            context.PSSetShaderResources(0, [null]);
            assert.equal(view.view.release(), 0);
            await shown();
        },
        async release(texture){
            assert.equal(texture.release(), 0);
            await shown();
        },
    };
}

/** @type {Record<string, (api: any, guest: Guest) => TextureProgram>} */
const PROGRAMS = {
    'Direct3D 9': (api, guest)=>direct3d(api, guest, 'd3d9'),
    'Direct3D 8': (api, guest)=>direct3d(api, guest, 'd3d8'),
    'Direct3D 10': api=>modern(api, false),
    'Direct3D 11': api=>modern(api, true),
    OpenGL: opengl,
};

for (const [apiName, programOf] of Object.entries(PROGRAMS))
{
    for (const where of PLACES)
    {
        test(`${apiName} drawn on the ${where}: a DXT1 texture asked to stay blocks lands on`
            + ' the GPU as BC1, its bytes the blocks\', and the report says so', async t=>{
            const { api, held, guest, module } = await layerOn(t, where,
                ['texture-compression-bc']);
            const program = programOf(api, guest);
            await program.draw(await program.make());
            assert.deepEqual(held.ofSide(SIDE).map(one=>[one.format, one.bytes]),
                [['bc1-rgba-unorm', BC1_BYTES]], `not RGBA's ${RGBA_BYTES} bytes`);
            // What the device that drew took, not what the program's thread saw.
            assert.deepEqual(/** @type {any} */ (module.diagnostics()).metrics
                .blockCompression, {
                asked: true, deviceHasBc: true, deviceHasAstc: false, on: true, astc: false });
        });

        test(`${apiName} drawn on the ${where}: a texture the program lets go of gives its GPU`
            + ' bytes back, and made and let go of again and again leaves them flat',
        async t=>{
            const { api, held, guest } = await layerOn(t, where, ['texture-compression-bc']);
            const program = programOf(api, guest);
            // A first texture's frames make what any frame needs (targets, depth, the second
            // picture a frame is shown from); the device's bytes are counted from there.
            const first = await program.make();
            await program.draw(first);
            await program.draw(first);
            await program.release(first);
            const before = held.bytes();
            const texture = await program.make();
            await program.draw(texture);
            // OpenGL in Rust makes room for the levels that may come, and cuts it some frames
            // later (`fit_some`).
            const chain = apiName === 'OpenGL' && where === 'graphics worker'
                ? Math.ceil(BC1_BYTES * 4 / 3) + 16 : BC1_BYTES;
            const own = held.bytes() - before;
            assert.ok(own >= BC1_BYTES && own <= chain, `${own} held while the program holds it`);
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
for (const [apiName, programOf] of Object.entries(RESOURCES))
{
    for (const where of PLACES)
    {
        test(`${apiName} drawn on the ${where}: the ledger is what the device holds at every step`
            + ' of a seeded program, and nothing is held after it', { timeout: 120_000 },
        async t=>{
            for (const seed of [1, 2, 3])
            {
                const layer = await layerOn(t, where, ['texture-compression-bc']);
                const { held, gpu, end } = layer;
                const next = seeded(seed * 7919);
                const program = programOf(layer);
                /** @param {string} step */
                const agrees = step=>{
                    const { buffers, textures } = trackDevice(gpu.device).diagnostics();
                    assert.deepEqual({ buffers, textures }, held.all(), `seed ${seed}, ${step}`);
                };
                /** @type {any[]} */
                const live = [];
                await program.show();
                for (let step = 0; step < 120; step++)
                {
                    const choice = next(10);
                    if (choice < 3 || live.length === 0)
                    {
                        live.push(program.make(next));
                    }
                    else if (choice < 6)
                    {
                        program.use(live[next(live.length)], next);
                    }
                    else if (choice < 8)
                    {
                        program.drop(live.splice(next(live.length), 1)[0]);
                    }
                    else if (choice < 9 && next(4) === 0)
                    {
                        program.resize(next);
                    }
                    else
                    {
                        await program.show();
                    }
                    agrees(`step ${step}`);
                }
                // A third of the programs let nothing go: the process just ends.
                if (seed !== 3)
                {
                    live.splice(0).forEach(one=>program.drop(one));
                    await program.show();
                    program.close();
                }
                await end();
                agrees('ended');
                assert.deepEqual(held.named(), [], `seed ${seed}: left on the device`);
            }
        });
    }
}

/**
 * What an OpenGL program gives another shape, whose old surface the device gets back.
 *
 * @type {Record<string, (gl: (name: string, ...args: number[]) => any,
 *     kit: { drawable: { width: number, height: number,
 *     window?: number }, view: DataView, at: number,
 *         context: number }) => void>}
 */
const RESHAPED = {
    'a texture given again at another size': gl=>{
        for (const side of [32, 64, 16])
        {
            gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, side, side, 0, GL.RGBA,
                GL.UNSIGNED_BYTE, 0);
            gl('glBegin', GL.TRIANGLES);
            [0, 1, 2].forEach(k=>gl('glVertex2f', floatBits(k), floatBits(k & 1)));
            gl('glEnd');
        }
    },
    'a window resized': (gl, { drawable, context })=>{
        for (const side of [32, 64, 4])
        {
            drawable.width = drawable.height = side;
            gl('wglMakeCurrent', HDC, context);
            gl('glClear', GL.COLOR_BUFFER_BIT);
        }
    },
    'a window destroyed and another made, its context before it or after': (gl,
        { drawable })=>
    {
        for (const contextFirst of [true, false])
        {
            const before = gl('wglGetCurrentContext');
            gl('wglMakeCurrent', 0, 0);
            if (contextFirst)
            {
                gl('wglDeleteContext', before);
            }
            drawable.window = (drawable.window ?? 0) + 1;
            if (!contextFirst)
            {
                gl('wglDeleteContext', before);
            }
            gl('wglSetPixelFormat', HDC, 1, 0);
            gl('wglMakeCurrent', HDC, gl('wglCreateContext', HDC));
            gl('glClear', GL.COLOR_BUFFER_BIT);
        }
    },
    'a pbuffer destroyed': (gl, { context })=>{
        let pbuffer = 0;
        for (let format = 1; pbuffer === 0 && format < 100; format++)
        {
            pbuffer = gl('wglCreatePbufferARB', HDC, format, 32, 32, 0);
        }
        const dc = gl('wglGetPbufferDCARB', pbuffer);
        assert.notEqual(dc, 0);
        const other = gl('wglCreateContext', dc);
        assert.equal(gl('wglMakeCurrent', dc, other), 1);
        gl('glClear', GL.COLOR_BUFFER_BIT);
        gl('wglMakeCurrent', HDC, context);
        gl('wglDeleteContext', other);
        gl('wglDestroyPbufferARB', pbuffer);
    },
    'a window resized with another context on it': (gl, { drawable, context })=>{
        const other = gl('wglCreateContext', HDC);
        for (const side of [32, 64, 4])
        {
            drawable.width = drawable.height = side;
            gl('wglMakeCurrent', HDC, side === 64 ? other : context);
            gl('glClear', GL.COLOR_BUFFER_BIT);
        }
        gl('wglDeleteContext', other);
    },
    'a framebuffer deleted after what it was drawn into': (gl, { view, at })=>{
        gl('glGenFramebuffersEXT', 1, at);
        gl('glBindFramebufferEXT', GL.FRAMEBUFFER, view.getUint32(at, true));
        gl('glGenRenderbuffersEXT', 1, at + 4);
        gl('glBindRenderbufferEXT', GL.RENDERBUFFER, view.getUint32(at + 4, true));
        gl('glRenderbufferStorageEXT', GL.RENDERBUFFER, GL.DEPTH_COMPONENT24, 32, 32);
        gl('glFramebufferRenderbufferEXT', GL.FRAMEBUFFER, GL.DEPTH_ATTACHMENT,
            GL.RENDERBUFFER, view.getUint32(at + 4, true));
        gl('glGenTextures', 1, at + 8);
        gl('glBindTexture', GL.TEXTURE_2D, view.getUint32(at + 8, true));
        gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 32, 32, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
        gl('glFramebufferTexture2DEXT', GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D,
            view.getUint32(at + 8, true), 0);
        gl('glClear', GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT);
        // Attached to a framebuffer that is not bound, both live on past their names.
        gl('glBindFramebufferEXT', GL.FRAMEBUFFER, 0);
        gl('glDeleteTextures', 1, at + 8);
        gl('glDeleteRenderbuffersEXT', 1, at + 4);
        gl('glDeleteFramebuffersEXT', 1, at);
    },
    'a renderbuffer given new storage, and deleted': (gl, { view, at })=>{
        gl('glGenFramebuffersEXT', 1, at);
        gl('glBindFramebufferEXT', GL.FRAMEBUFFER, view.getUint32(at, true));
        gl('glGenRenderbuffersEXT', 1, at + 4);
        const name = view.getUint32(at + 4, true);
        gl('glBindRenderbufferEXT', GL.RENDERBUFFER, name);
        for (const side of [32, 64, 16])
        {
            gl('glRenderbufferStorageEXT', GL.RENDERBUFFER, GL.RGBA8, side, side);
            gl('glFramebufferRenderbufferEXT', GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0,
                GL.RENDERBUFFER, name);
            gl('glClear', GL.COLOR_BUFFER_BIT);
        }
        gl('glBindFramebufferEXT', GL.FRAMEBUFFER, 0);
        gl('glDeleteFramebuffersEXT', 1, at);
        gl('glDeleteRenderbuffersEXT', 1, at + 4);
    },
};
const HDC = 0x900d;

for (const [where, what] of PLACES.flatMap(place=>Object.keys(RESHAPED)
    .map(shape=>/** @type {const} */ ([place, shape]))))
{
    const does = RESHAPED[what];
    test(`OpenGL drawn on the ${where}: ${what} holds no more of the GPU than before`,
        async t=>{
            const { api, gpu, held, guest, drawable } = await layerOn(t, where, []);
            const table = api.create('opengl', { present: ()=>{} }).table;
            const gl = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
                table[name].handler(args);
            gl('wglSetPixelFormat', HDC, 1, 0);
            const context = gl('wglCreateContext', HDC);
            assert.equal(gl('wglMakeCurrent', HDC, context), 1);
            const at = guest.allocate(0x1000);
            const view = new DataView(guest.whole.buffer);
            gl('glGenTextures', 1, at);
            gl('glBindTexture', GL.TEXTURE_2D, view.getUint32(at, true));
            gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
            gl('glEnable', GL.TEXTURE_2D);
            const shown = async()=>{
                assert.equal(await gl('wglSwapBuffers', HDC), 1);
                await gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, at + 0x100);
            };
            does(gl, { drawable, view, at: at + 16, context });
            /** OpenGL in Rust cuts a texture's room for levels that did not come some frames on
             * (`fit_some`): all it has are looked at in so many. */
            const settled = async()=>{
                for (let frame = 0; frame < (where === 'graphics worker' ? 200 : 2); frame++)
                {
                    await shown();
                }
            };
            await settled();
            const { textures } = held.all();
            for (let cycle = 0; cycle < 4; cycle++)
            {
                does(gl, { drawable, view, at: at + 16, context });
                await shown();
                await shown();
            }
            await settled();
            assert.deepEqual(held.all().textures, textures);
            assert.deepEqual(gpu.errors, []);
        });
}
