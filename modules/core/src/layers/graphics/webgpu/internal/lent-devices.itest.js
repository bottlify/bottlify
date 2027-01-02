/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The drawing APIs over the run's screen: seeded programs of a Direct3D 8, 9 and 10 device and of
 * an OpenGL context, on a screen that borrows the surface presented and on one that copies every
 * frame. After each step the canvas, its size, what a tool reads of the screen and what the
 * program itself reads back are the same bytes.
 *
 * Between two presents they draw and send off half a frame, change the size of what they draw into
 * (Reset, ResizeBuffers, a window's) and show nothing after it, read the front buffer and the
 * back; a message box comes and goes over the picture, and another process's window; and the
 * device ends, its last picture left standing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roomy } from '../../../cache/testing.fixture.js';
import { deviceRooms } from '../../device-rooms.fixture.js';
import { portOver } from '../../../memory/pointers.fixture.js';
import { bringDrawingApis } from '../../api-code.fixture.js';
import { D3DCLEAR, D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3D_OK } from '../../d3d8/constants.js';
import { createDirect3D8 } from '../../d3d8/device.js';
import { createDirect3D9 } from '../../d3d9/device.js';
import { D3D10_DRIVER_TYPE, D3D10_SDK_VERSION, IID, S_OK } from '../../d3d10/constants.js';
import { D3D10CreateDeviceAndSwapChain } from '../../d3d10/device.js';
import { defaultSwapChainDesc } from '../../d3d10/dxgi.js';
import { GL } from '../../opengl/constants.js';
import { createGlContext } from '../../opengl/context.js';
import { createGpuRenderer } from '../../opengl/gpu.js';
import { glRun } from '../../opengl/run.fixture.js';
import { PART, VEIL, rig, window } from './run-screen.fixture.js';

await bringDrawingApis();

const SEEDS = 40;
const STEPS = 40;
const HEIGHT = 4;
const RAM_BASE = 0x40000000;

/**
 * What a program does with its API: every one waits until the GPU was given it.
 *
 * @typedef {Object} Program
 * @property {(value: number) => void} clear  the whole of what it draws into
 * @property {(value: number) => unknown} write  the same by a copy of its own bytes, no pass
 * @property {() => unknown} present
 * @property {() => unknown} flush  what was drawn is sent off, nothing presented
 * @property {(width: number) => unknown} resize
 * @property {() => Promise<unknown>} read  what it reads of its own pictures
 * @property {() => unknown} settled
 * @property {() => void} end
 */

/** @param {any} backend */
const services = backend=>{
    const ram = new Uint8Array(1 << 20);
    let next = RAM_BASE;
    return { ram, given: { ...deviceRooms(), backend, guest: portOver(ram, {}, 4, RAM_BASE),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        allocate: (/** @type {number} */ bytes)=>{
            const address = next;
            next += bytes + 0x100;
            return address;
        } } };
};
/** @param {any} answer @param {number} [wanted] */
const ok = async(answer, wanted = D3D_OK)=>assert.equal(await answer, wanted);

/** @param {8 | 9} version @returns {(backend: any, width: number) => Program} */
const direct3d = version=>(backend, width)=>{
    const { ram, given } = services(backend);
    const parameters = { swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: width, backBufferHeight: HEIGHT, backBufferFormat: D3DFMT.X8R8G8B8,
        enableAutoDepthStencil: false };
    /** @type {any} */
    const made = {};
    assert.equal((version === 9 ? createDirect3D9 : createDirect3D8)(given)
        .CreateDevice(parameters, made), D3D_OK);
    const { device } = made;
    let across = width;
    /** A surface of the program's own memory, and what is in it. @param {number} format */
    const plain = format=>{
        assert.equal(version === 9 ? device.CreateOffscreenPlainSurface(across, HEIGHT, format,
            D3DPOOL.SYSTEMMEM, made) : device.CreateImageSurface(across, HEIGHT, format, made),
        D3D_OK);
        return made.surface;
    };
    /** @param {any} surface */
    const bytes = surface=>{
        const from = surface.base - RAM_BASE;
        const seen = [...ram.subarray(from, from + across * HEIGHT * 4)]
            .filter((_, at)=>at % 4 === 0);
        surface.release();
        return seen;
    };
    const backBuffer = ()=>{
        assert.equal(version === 9 ? device.GetBackBuffer(0, 0, 0, made)
            : device.GetBackBuffer(0, 0, made), D3D_OK);
        return made.surface;
    };
    const drawn = async()=>{
        const into = plain(D3DFMT.X8R8G8B8);
        const back = backBuffer();
        await ok(version === 9 ? device.GetRenderTargetData(back, into)
            : device.CopyRects(back, null, 0, into, null));
        back.release();
        return bytes(into);
    };
    return {
        clear: value=>void assert.equal(device.Clear(0, null, D3DCLEAR.TARGET,
            0xff000000 + value * 0x10101, 1, 0), D3D_OK),
        async write(value){
            const from = plain(D3DFMT.X8R8G8B8);
            ram.fill(value, from.base - RAM_BASE, from.base - RAM_BASE + across * HEIGHT * 4);
            const back = backBuffer();
            await ok(version === 9 ? device.UpdateSurface(from, null, back, null)
                : device.CopyRects(from, null, 0, back, null));
            back.release();
            from.release();
        },
        present: ()=>ok(device.Present()),
        flush: drawn,
        resize(next){
            across = next;
            parameters.backBufferWidth = next;
            return ok(device.Reset(parameters));
        },
        async read(){
            const into = plain(D3DFMT.A8R8G8B8);
            await ok(version === 9 ? device.GetFrontBufferData(0, into)
                : device.GetFrontBuffer(into));
            return { front: bytes(into), back: await drawn() };
        },
        settled: ()=>device.idle(),
        end: ()=>void assert.equal(device.release(), 0),
    };
};

/** @type {(backend: any, width: number) => Program} */
const direct3d10 = (backend, width)=>{
    const desc = defaultSwapChainDesc();
    desc.bufferDesc.width = width;
    desc.bufferDesc.height = HEIGHT;
    desc.outputWindow = 0x1234;
    /** @type {any} */
    const made = {};
    assert.equal(D3D10CreateDeviceAndSwapChain(null, D3D10_DRIVER_TYPE.HARDWARE, null, 0,
        D3D10_SDK_VERSION, desc, made, made, /** @type {any} */ (services(backend).given)), S_OK);
    const { device, swapChain } = made;
    /** @type {any} */
    let target = null;
    let across = width;
    const buffer = ()=>{
        assert.equal(swapChain.GetBuffer(0, IID.ID3D10Texture2D, made), S_OK);
        return made.buffer;
    };
    const bind = ()=>{
        const back = buffer();
        assert.equal(device.CreateRenderTargetView(back, null, made), S_OK);
        back.release();
        target = made.view;
    };
    bind();
    return {
        clear: value=>device.ClearRenderTargetView(target, [value / 255, value / 255, value / 255,
            1]),
        write(value){
            const back = buffer();
            device.UpdateSubresource(back, 0, null, new Uint8Array(across * HEIGHT * 4).fill(value),
                across * 4, 0);
            back.release();
        },
        present: ()=>ok(swapChain.Present(0, 0), S_OK),
        flush: ()=>device.Flush(),
        resize(next){
            across = next;
            target.release();
            assert.equal(swapChain.ResizeBuffers(1, next, HEIGHT, 0, 0), S_OK);
            bind();
        },
        read: async()=>null,
        settled: ()=>device.idle(),
        end(){
            target.release();
            swapChain.release();
            assert.equal(device.release(), 0);
        },
    };
};

/** @type {(backend: any, width: number) => Program} */
const openGl = (backend, width)=>{
    const { ram, given } = services(backend);
    const renderer = createGpuRenderer({ backend, createSampler: given.createSampler,
        divergence: ()=>{} });
    /** @type {any} */
    const gl = createGlContext(/** @type {any} */ ({ run: glRun, holds: roomy.api.hold,
        memory: { guest: given.guest }, gpu: renderer, divergence: ()=>{} }));
    let across = width;
    const attach = ()=>gl.attach({ width: across, height: HEIGHT, doubleBuffered: true,
        depthBits: 24, key: 'window' });
    attach();
    /** @param {number} buffer */
    const pixels = async buffer=>{
        gl.glReadBuffer(buffer);
        const read = await gl.glReadPixels(0, 0, across, HEIGHT, GL.RGBA, GL.UNSIGNED_BYTE);
        return [...read].filter((_, at)=>at % 4 === 0);
    };
    return {
        clear(value){
            gl.glClearColor(value / 255, value / 255, value / 255, 1);
            gl.glClear(GL.COLOR_BUFFER_BIT);
        },
        write(value){
            ram.fill(value, 0, across * HEIGHT * 4);
            gl.glDrawPixels(across, HEIGHT, GL.RGBA, GL.UNSIGNED_BYTE, RAM_BASE);
        },
        present: ()=>renderer.present(gl),
        flush: ()=>pixels(GL.BACK),
        resize(next){
            across = next;
            attach();
        },
        read: async()=>({ front: await pixels(GL.FRONT), back: await pixels(GL.BACK) }),
        settled: ()=>renderer.settled(),
        end: ()=>renderer.detach(gl),
    };
};

/** @type {Record<string, (backend: any, width: number) => Program>} */
const APIS = { 'Direct3D 8': direct3d(8), 'Direct3D 9': direct3d(9), 'Direct3D 10': direct3d10,
    OpenGL: openGl };

/**
 * A program's steps on one screen, and what is seen after each.
 *
 * @param {boolean} borrows @param {(backend: any, width: number) => Program} make
 * @param {number} seed
 */
async function play(borrows, make, seed){
    let state = seed * 7919;
    const below = (/** @type {number} */ n)=>{
        state = Math.imul(state, 1664525) + 1013904223 >>> 0;
        return Math.floor(state / 2 ** 32 * n);
    };
    const r = rig(borrows);
    r.place([window(1)]);
    const program = make(r.backend, 8);
    const other = r.surface('other', 8);
    /** @type {string[]} */
    const lines = [];
    /** @type {Record<string, number>} */
    const taken = {};
    /** @type {Record<string, () => unknown>} */
    const steps = {
        frame(){
            program.clear(1 + below(250));
            return program.present();
        },
        half(){
            program.clear(1 + below(250));
            return program.flush();
        },
        async written(){
            await program.write(1 + below(250));
            return program.flush();
        },
        // Cleared and not sent off: it goes with whatever is next.
        begun: ()=>program.clear(1 + below(250)),
        resize: ()=>program.resize([8, 6, 10][below(3)]),
        read: ()=>program.read(),
        veil: ()=>r.screen.veil(1, { width: 8, height: HEIGHT }, [PART],
            VEIL.map(byte=>byte ^ below(8))),
        unveil: ()=>r.screen.unveil(1),
        place: ()=>r.place([[window(1)], [window(2, PART), window(1)], [window(2)]][below(3)]),
        other: ()=>r.frame(2, [[other, 1 + below(250)]], other),
    };
    /** @type {[string, number][]} */
    const often = [['frame', 30], ['half', 10], ['written', 8], ['begun', 5], ['resize', 12],
        ['read', 8], ['veil', 8], ['unveil', 5], ['place', 7], ['other', 7]];
    /** @param {string} name @param {unknown} answer */
    const saw = async(name, answer)=>{
        const told = await answer;
        await program.settled();
        r.task();
        taken[name] = (taken[name] ?? 0) + 1;
        lines.push(JSON.stringify([name, told ?? null, r.seen()]));
    };
    for (let step = 0; step < STEPS; step++)
    {
        let roll = below(100);
        const [name] = often.find(([, share])=>(roll -= share) < 0) ?? often[0];
        await saw(name, steps[name]());
    }
    // What stood on the screen as its device ended stands on.
    await saw('end', program.end());
    await saw('veil', steps.veil());
    await saw('unveil', steps.unveil());
    assert.deepEqual(r.gpu.errors, []);
    return { lines, taken, kept: r.screen.figures().kept };
}

for (const [api, make] of Object.entries(APIS))
{
    test(`${api}: whatever it does between two presents, its size changed and nothing shown after`
        + ' among it, is seen and read as if every frame were copied', async()=>{
        const copies = { borrowing: 0, copying: 0 };
        /** @type {Set<string>} */
        const met = new Set();
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            const borrowing = await play(true, make, seed);
            const copying = await play(false, make, seed);
            borrowing.lines.forEach((line, at)=>assert.equal(line, copying.lines[at],
                `seed ${seed}, step ${at}`));
            copies.borrowing += borrowing.kept;
            copies.copying += copying.kept;
            Object.keys(borrowing.taken).forEach(name=>met.add(name));
        }
        assert.equal(met.size, 11, `${[...met]}`);
        // Or it compared two screens that copy, or one whose surface nothing spoils.
        assert.ok(copies.borrowing > SEEDS && copies.borrowing < copies.copying * 0.9,
            JSON.stringify(copies));
    });
}
