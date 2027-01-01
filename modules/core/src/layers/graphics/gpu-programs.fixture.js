/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the GPU's gates run on: a device that draws, on the run's own thread or in the
 * graphics worker, what it holds counted, and seeded programs of every API that make, use
 * and drop resources on it.
 */

import assert from 'node:assert/strict';
import { createGraphicsModule } from './module.js';
import { serveGraphics } from './remote/worker.js';
import { linkedGraphics } from './remote/worker.fixture.js';
import { joinGraphicsClient, placeGraphicsClient } from './remote/client-link.js';
import { lendingOver } from './remote/lending.fixture.js';
import { createFakeDevice } from './webgpu/internal/checked-device.fixture.js';
import { textureBytes } from './webgpu/ledger.js';
import { FVF } from './webgpu/internal/vertexformat.js';
import { D3DFMT, D3DPOOL, D3D_OK } from './d3d9/constants.js';
import { D3DPT, D3DTA, D3DTOP, D3DTSS } from './d3d8/constants.js';
import { DXGI_FORMAT, S_OK } from './d3d10/constants.js';
import { SHADER_KIND, SYSTEM_VALUE } from './d3d10/dxbc.js';
import {
    assemble, dclOutput, dclResource, ld, lu, o, passThroughVertexShader, ret, t,
} from './d3d10/shader-fixtures.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from './d3d10/sm4.js';
import { GL } from './opengl/constants.js';
import { graphicsWin32 } from './win32.fixture.js';
import { roomy, testCache } from '../cache/testing.fixture.js';
import { testLog } from '../log/testing.fixture.js';
import { withPointers } from '../memory/pointers.fixture.js';
import { bringDrawingApis } from './api-code.fixture.js';

await bringDrawingApis();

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
        live.set(texture, { format: descriptor.format, bytes: textureBytes(descriptor),
            width: Array.isArray(size) ? size[0] : size.width,
            height: Array.isArray(size) ? size[1] ?? 1 : size.height ?? 1 });
        const destroy = texture.destroy;
        texture.destroy = ()=>{
            live.delete(texture);
            return destroy.call(texture);
        };
        return texture;
    };
    /** The live buffers' sizes. @type {Map<any, number>} */
    const buffers = new Map();
    const madeBuffer = gpu.device.createBuffer;
    gpu.device.createBuffer = (/** @type {any} */ descriptor)=>{
        const buffer = madeBuffer(descriptor);
        buffers.set(buffer, descriptor.size);
        const destroy = buffer.destroy;
        buffer.destroy = ()=>{
            buffers.delete(buffer);
            return destroy.call(buffer);
        };
        return buffer;
    };
    /** @param {Iterable<number>} sizes */
    const sum = sizes=>[...sizes].reduce((all, bytes)=>all + bytes, 0);
    return {
        /** Every live object, as the ledger's report puts it. */
        all: ()=>({
            buffers: { count: buffers.size, bytes: sum(buffers.values()) },
            textures: { count: live.size, bytes: sum([...live.values()].map(one=>one.bytes)) },
        }),
        /** What is alive, by label, for a failure to name. */
        named: ()=>[...buffers.keys(), ...live.keys()].map(one=>one.descriptor.label),
        /** Every live texture's bytes. */
        bytes: ()=>sum([...live.values()].map(one=>one.bytes)),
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
        outsideFrames: (/** @type {() => any} */ wait)=>wait(),
        readBytes: (/** @type {number} */ at, /** @type {number} */ length)=>
            whole.slice(at, at + length),
        window: (/** @type {number} */ at, /** @type {number} */ length)=>
            whole.subarray(at, at + length),
        writeBytes: (/** @type {number} */ at, /** @type {Uint8Array} */ bytes)=>
            whole.set(bytes, at),
        shared: ()=>lent.ram,
        framesAt: ()=>lent.frames,
        frameCount: ()=>0x10000,
        ramStart: ()=>0,
        ramInRun: ()=>true,
        holdPages: ()=>({ lend: -1 }),
        // Not watched: what a draw reads is read at each.
        watchWrites: ()=>null,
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

/**
 * @param {any} memory
 * @param {{ width: number, height: number, window?: number }} drawable  the window's client
 *     area, and its handle
 * @param {{ thread: { id: number } | null }} calling  the program's thread that calls
 */
async function hostWith(memory, drawable, calling){
    /** The pbuffers' DCs. @type {Map<number, any>} */
    const pbuffers = new Map();
    let nextPbufferDc = 0xb000;
    /** @type {Record<string, any>} */
    const apis = {
        memory,
        // Every DC an OpenGL context draws on is one window's; `drawable.window` numbers it.
        win32: graphicsWin32({ gdi: ()=>({ createSurfaceDc: ()=>0,
            deleteSurfaceDc: (/** @type {number} */ hdc)=>pbuffers.delete(hdc),
            createPbufferDc: (/** @type {number} */ width, /** @type {number} */ height)=>{
                const hdc = nextPbufferDc++;
                pbuffers.set(hdc, { key: `pbuffer:${hdc}`, window: 0, width, height });
                return hdc;
            },
            describeDrawable: (/** @type {number} */ hdc)=>pbuffers.get(hdc)
                ?? { key: `window:${drawable.window ?? 0}`, window: 0, ...drawable } }),
        windows: ()=>(drawable.window ? [{ hwnd: `0x${drawable.window.toString(16)}`,
            client: { left: 0, top: 0, right: drawable.width, bottom: drawable.height } }]
            : []) }),
        kernel: { pumpMemory: ()=>0, onThreadEnd: ()=>{} },
        bridge: { callGuest: ()=>Promise.resolve(0), callerThread: ()=>calling.thread },
        cache: (await testCache({ budget: 64 << 20, segmentBytes: 16 << 20 })).api,
        log: await testLog(),
    };
    return /** @type {any} */ ({ requireApi: (/** @type {string} */ name)=>apis[name] });
}

/** How long short sleeps may follow one another in one turn of the event loop. */
const ASLEEP_MS = 2000;

/**
 * Until the function answered is called, a sleep of this thread with no end fails at once,
 * and so do short ones once they add up. The graphics worker reads on this thread: a program
 * asleep for what the worker is to do - room in a full ring - would sleep for good, and no
 * test's timeout could fire.
 */
function neverAsleep(){
    const { wait } = Atomics;
    let since = -1;
    /** @param {Int32Array} words @param {number} index @param {number} value */
    const guarded = (words, index, value, timeout = Infinity)=>{
        if (timeout > 0 && since < 0)
        {
            since = performance.now();
            setImmediate(()=>{
                since = -1;
            });
        }
        if (Atomics.load(words, index) === value && (timeout === Infinity
            || (timeout > 0 && performance.now() - since > ASLEEP_MS)))
        {
            throw new Error('the program waits for the graphics worker, which reads on this'
                + ' same thread here: let it read first (`caughtUp`)');
        }
        return wait(words, index, value, timeout);
    };
    Atomics.wait = /** @type {typeof wait} */ (guarded);
    return ()=>{
        Atomics.wait = wait;
    };
}

/**
 * The graphics worker of a run over `gpu`: the run opens the device and receives frames on
 * a separate link, as in the launcher, and each process joins through its own.
 *
 * @param {ReturnType<typeof createFakeDevice>} gpu
 * @param {Awaited<ReturnType<typeof lendingOver>>} lent
 * @param {'direct3d' | undefined} rust  `graphics.rust`
 */
async function graphicsWorker(gpu, lent, rust){
    const awake = neverAsleep();
    const linking = linkedGraphics(lent);
    const spaces = ['gpu-worker-0', 'gpu-worker-1'].map(name=>roomy.api.space(name));
    const served = serveGraphics({ postMessage: ()=>assert.fail('expected a counted frame') }, {
        // Each root in the run has names of its own in the cache; here a name taken is
        // the other process's.
        hold: (key, length, options)=>spaces[0].hold(key, length, options)
            ?? spaces[1].hold(key, length, options),
        run: linking.run, handlers: linking.handlers,
        gpu: { requestAdapter: async()=>({ features: gpu.device.features, info: {},
            requestDevice: async()=>gpu.device }) },
        canvas: (width, height)=>Object.assign(gpu.canvas, { width, height,
            transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
    });
    await linking.shows.call('graphics', 'open', [{ frames: 'count' }]);
    if (rust)
    {
        await linking.shows.call('graphics', 'rust', [rust]);
    }
    let clients = 0;
    return {
        /** A process joins; `close` as it ends. */
        async join(){
            const place = await placeGraphicsClient(lent.run, linking.shows, ++clients);
            const client = joinGraphicsClient(lent.run, place.at, message=>assert.fail(message));
            return { config: { worker: client, clientLink: client, processId: clients,
                ...rust ? { rust } : {} },
            async close(){
                await client.close();
                await place.forget();
                place.release();
            } };
        },
        async close(){
            awake();
            served.close();
            await linking.close();
            assert.equal(served.scratch().held, 0, 'the worker returned its backend rooms');
        },
    };
}

/** Where a device draws: the run's own thread, and the launcher's way. */
export const PLACES = /** @type {const} */ (['engine thread', 'graphics worker']);
/** And OpenGL's: in the worker in Rust, as where nothing is said, and in JavaScript, as a program
 * with GLSL is; on the run's own thread in JavaScript, as with no Rust to be had, and in Rust. */
export const GL_PLACES = /** @type {const} */ ([...PLACES, 'graphics worker in JavaScript',
    'engine thread in Rust']);

/**
 * A run's one GPU device and the processes that draw on it, each the graphics layer of a
 * program asking for DXT blocks kept: on its own thread, or the launcher's way.
 *
 * What is still open is closed when the test ends, failed or not: a test that throws
 * before it would leave the worker's ring and the device's timers open and the
 * run would never end.
 *
 * @param {import('node:test').TestContext} test @param {typeof GL_PLACES[number]} where
 * @param {Parameters<typeof createFakeDevice>[0]} [options]  the device's
 */
export async function runOn(test, where, options){
    const gpu = createFakeDevice(options);
    Object.assign(gpu.device, { queue: gpu.queue,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const held = heldOn(gpu);
    const guest = await guestInRun();
    const worker = where.startsWith('engine thread') ? null : await graphicsWorker(gpu, guest.lent,
        where === 'graphics worker' ? undefined : 'direct3d');
    /** @type {(() => Promise<void>)[]} */
    const ends = [];
    /** @type {Promise<void> | undefined} */
    let ended;
    const end = ()=>ended ??= (async()=>{
        for (const one of ends)
        {
            await one();
        }
        await worker?.close();
    })();
    test.after(end);
    return {
        gpu, held, guest,
        /** Every process ends, then the worker. */
        end,
        /** A process starts. */
        async process(){
            const joined = await worker?.join();
            const module = createGraphicsModule();
            const drawable = /** @type {{ width: number, height: number, window?: number }} */ (
                { width: 4, height: 4 });
            const calling = { thread: /** @type {{ id: number } | null} */ (null) };
            /** @type {Promise<void> | undefined} */
            let gone;
            const leave = ()=>gone ??= (async()=>{
                await module.dispose();
                await joined?.close();
            })();
            ends.push(leave);
            const api = await module.create({ ...joined?.config ?? { device: {
                device: gpu.device, queue: gpu.queue, presentTo: ()=>{} } },
            run: guest.lent.run, compressedTextures: true,
            allocate: guest.allocate, free: ()=>{} },
            await hostWith(guest.memory, drawable, calling));
            if (where === 'engine thread in Rust')
            {
                await api.bring('OPENGL32.dll');
            }
            return { api, guest, drawable, module, leave,
                /**
                 * Once the worker has read every call made on `library` so far: a question
                 * put in its ring behind them is answered.
                 *
                 * @param {{ diagnostics: () => any }} library  what `api.create` answered
                 */
                async caughtUp(library){
                    library.diagnostics();
                    await api.answered();
                },
                /** The program's thread that makes the calls from here on. @param {number} id */
                onThread(id){
                    calling.thread = { id };
                } };
        },
    };
}

/**
 * A run of one process, over a device with `features`.
 *
 * @param {import('node:test').TestContext} test @param {typeof PLACES[number]} where
 * @param {string[]} features
 */
export async function layerOn(test, where, features){
    const { gpu, held, end, process } = await runOn(test, where, { features });
    return { gpu, held, end, ...await process() };
}

export const FVF_TEXTURED_QUAD = FVF.XYZRHW | FVF.DIFFUSE | (1 << FVF.TEXCOUNT_SHIFT);

/** A pre-transformed quad over a 4x4 target, sampling its texture once. */
export function texturedQuad(){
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
/** The dword a guest pushes for a GLfloat. @param {number} value */
export const floatBits = value=>new Uint32Array(Float32Array.of(value).buffer)[0];

/**
 * @typedef {Object} ResourceProgram  A program that makes and drops resources.
 * @property {(next: (below: number) => number) => any} make  one of a random kind, written
 * @property {(one: any, next: (below: number) => number) => void} use  drawn or copied
 *     with, or given another size
 * @property {(one: any) => void} drop
 * @property {(next: (below: number) => number) => void} resize  the window's buffers
 * @property {() => unknown} present  a frame, not waited for
 * @property {() => Promise<void>} show  a frame, played where the device draws
 * @property {() => void} close  the device let go of
 */

/** @param {any} api @param {'d3d8' | 'd3d9'} name @returns {ResourceProgram} */
function legacyResources(api, name){
    const parameters = (/** @type {number} */ side)=>({ swapEffect: 1, backBufferCount: 1,
        backBufferWidth: side, backBufferHeight: side, backBufferFormat: D3DFMT.X8R8G8B8,
        windowed: true, enableAutoDepthStencil: true, autoDepthStencilFormat: D3DFMT.D24S8 });
    /** @type {{ device?: any }} */
    const out = {};
    const ok = (/** @type {number} */ hr)=>assert.equal(hr, D3D_OK);
    ok(api.create(name).CreateDevice(parameters(4), out, 0));
    const device = out.device;
    /** What a Reset sets back. */
    const setUp = ()=>{
        device.SetTextureStageState(0, D3DTSS.COLOROP, D3DTOP.SELECTARG1);
        device.SetTextureStageState(0, D3DTSS.COLORARG1, D3DTA.TEXTURE);
        ok(name === 'd3d9' ? device.SetFVF(FVF_TEXTURED_QUAD)
            : device.SetVertexShader(FVF_TEXTURED_QUAD));
    };
    setUp();
    /** The default-pool textures held. */
    let targets = 0;
    return {
        make(next){
            /** @type {any} */
            const made = {};
            if (next(3) === 0)
            {
                ok(device.CreateVertexBuffer(256 * (1 + next(64)), 0, 0, D3DPOOL.MANAGED, made));
                return { buffer: made.buffer };
            }
            const side = 4 << next(5);
            const target = next(4) === 0;
            targets += target ? 1 : 0;
            ok(device.CreateTexture(side, side, target ? 1 : 1 + next(3), target ? 1 : 0,
                target ? D3DFMT.X8R8G8B8 : [D3DFMT.DXT1, D3DFMT.A8R8G8B8, D3DFMT.R5G6B5][next(3)],
                target ? D3DPOOL.DEFAULT : D3DPOOL.MANAGED, made));
            return { texture: made.texture, target };
        },
        use(one){
            ok(device.BeginScene());
            if (one.texture)
            {
                ok(device.SetTexture(0, one.texture));
                ok(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 2, texturedQuad(), 28));
                ok(device.SetTexture(0, null));
            }
            else
            {
                ok(name === 'd3d9' ? device.SetStreamSource(0, one.buffer, 0, 28)
                    : device.SetStreamSource(0, one.buffer, 28));
                ok(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 2));
                ok(name === 'd3d9' ? device.SetStreamSource(0, null, 0, 0)
                    : device.SetStreamSource(0, null, 0));
            }
            ok(device.EndScene());
        },
        drop(one){
            targets -= one.target ? 1 : 0;
            assert.equal((one.texture ?? one.buffer).release(), 0);
        },
        resize(next){
            // Refused while a default-pool texture is held, the device lost until one succeeds.
            if (targets === 0)
            {
                ok(device.Reset(parameters(4 << next(4))));
                setUp();
            }
        },
        present: ()=>device.Present(true),
        async show(){
            ok(await device.Present(true));
            await device.idle();
        },
        close(){
            device.release();
        },
    };
}

/** A Direct3D 10 or 11 device of the layer with its swap chain. @param {any} api @param {boolean} eleven */
export function modernDevice(api, eleven){
    const root = api.create('d3d10', { factoryOptions: {
        windowClientSize: ()=>({ width: 4, height: 4 }) } });
    const ok = (/** @type {number} */ hr)=>assert.equal(hr, S_OK);
    /** @type {any} */
    const out = { wantDevice: true, wantContext: true, wantSwapChain: true };
    const desc = { bufferDesc: { width: 4, height: 4, refreshRate: { numerator: 60,
        denominator: 1 }, format: DXGI_FORMAT.R8G8B8A8_UNORM, scanlineOrdering: 0, scaling: 0 },
    sampleDesc: { count: 1, quality: 0 }, bufferUsage: 0x20, bufferCount: 1, outputWindow: 1,
    windowed: true, swapEffect: 0, flags: 0 };
    if (eleven)
    {
        ok(root.CreateDeviceAndSwapChain11(null, 1, null, 0, [0xb000], desc, out));
    }
    else
    {
        const chain = /** @type {any} */ ({});
        ok(root.CreateDeviceAndSwapChain(null, 0, null, 0, 29, desc, chain, out));
        out.swapChain = chain.swapChain;
    }
    return { device: out.device, swapChain: out.swapChain, context: out.context ?? out.device };
}

/** A pixel shader that reads texel zero of the texture at slot 0. */
const texelPixelShader = ()=>assemble({
    kind: SHADER_KIND.PIXEL,
    outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
    instructions: [dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT),
        dclOutput(o(0)), ld(o(0), lu(0), t(0)), ret()],
});

/** A texture's description, one level drawn into and sampled. @param {number} side */
export const modernTarget = side=>({ Width: side, Height: side, MipLevels: 1, ArraySize: 1,
    Format: DXGI_FORMAT.R8G8B8A8_UNORM, SampleDesc: { Count: 1, Quality: 0 }, Usage: 0,
    BindFlags: 0x28, CPUAccessFlags: 0, MiscFlags: 0 });

/**
 * What a Direct3D 10 or 11 program draws with: a triangle into a target of its own, its
 * vertices from the buffer given or its colour from the view given.
 *
 * @param {any} device
 */
export function modernDrawing(device){
    /** @param {string} create @param {any[]} args */
    const made = (create, ...args)=>{
        const out = {};
        assert.equal(device[create](...args, out), S_OK, create);
        return Object.values(out)[0];
    };
    const vs = made('CreateVertexShader', passThroughVertexShader());
    const ps = made('CreatePixelShader', texelPixelShader());
    const layout = made('CreateInputLayout', [{ SemanticName: 'POSITION', SemanticIndex: 0,
        Format: DXGI_FORMAT.R32G32B32A32_FLOAT, InputSlot: 0, AlignedByteOffset: 0,
        InputSlotClass: 0, InstanceDataStepRate: 0 }], passThroughVertexShader());
    const vertices = made('CreateBuffer', { ByteWidth: 48, Usage: 0, BindFlags: 1,
        CPUAccessFlags: 0, MiscFlags: 0 }, null);
    const canvas = made('CreateTexture2D', modernTarget(4), null);
    const target = made('CreateRenderTargetView', canvas, null);
    return {
        made,
        /** @param {any} on  a context @param {{ buffer?: any, sampled?: any }} what */
        draw(on, { buffer = vertices, sampled = null }){
            on.IASetInputLayout(layout);
            on.IASetPrimitiveTopology(4);
            on.IASetVertexBuffers(0, [buffer], [16], [0]);
            on.VSSetShader(vs);
            on.PSSetShader(ps);
            on.PSSetShaderResources(0, [sampled]);
            on.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: 4, Height: 4, MinDepth: 0,
                MaxDepth: 1 }]);
            on.OMSetRenderTargets([target], null);
            on.Draw(3, 0);
            on.ClearState();
        },
        release: ()=>[vs, ps, layout, vertices, target, canvas].forEach(one=>one.release()),
    };
}

/** @param {any} api @param {boolean} eleven @returns {ResourceProgram} */
function modernResources(api, eleven){
    const { device, swapChain, context } = modernDevice(api, eleven);
    const drawing = modernDrawing(device);
    const { made, draw } = drawing;
    const deferred = eleven ? made('CreateDeferredContext', 0) : null;
    /** Command lists finished and not played yet. @type {any[]} */
    const lists = [];
    return {
        make(next){
            if (next(3) === 0)
            {
                return { resource: made('CreateBuffer', { ByteWidth: 16 * (3 + next(300)),
                    Usage: 0, BindFlags: 1, CPUAccessFlags: 0, MiscFlags: 0 }, null) };
            }
            const target = next(3) === 0;
            const desc = modernTarget(4 << next(5));
            const resource = made('CreateTexture2D', target ? desc
                : { ...desc, MipLevels: 1 + next(3), BindFlags: 0x8 }, null);
            const views = [made('CreateShaderResourceView', resource, null)];
            if (target)
            {
                views.push(made('CreateRenderTargetView', resource, null));
            }
            // Some let the texture go and keep the views, which keep it alive.
            const early = next(3) === 0;
            if (early)
            {
                assert.equal(resource.release(), 0);
            }
            return { resource: early ? null : resource, views };
        },
        use(one, next){
            if (lists.length > 0 && next(2) === 0)
            {
                const list = lists.shift();
                context.ExecuteCommandList(list, next(2) === 0);
                assert.equal(list.release(), 0);
            }
            // Recorded apart now and then: what it names may be let go of before it plays.
            const on = deferred && next(3) === 0 ? deferred : context;
            if (one.views?.[1] && next(2) === 0)
            {
                on.ClearRenderTargetView(one.views[1], [0, next(2), 0, 1]);
            }
            if (one.resource && next(3) === 0)
            {
                const { ByteWidth, Width } = one.resource.desc;
                on.UpdateSubresource(one.resource, 0, null,
                    new Uint8Array(ByteWidth ?? Width * Width * 4), Width ? Width * 4 : 0, 0);
            }
            draw(on, one.views ? { sampled: one.views[0] } : { buffer: one.resource });
            if (on !== context)
            {
                /** @type {any} */
                const finished = {};
                assert.equal(on.FinishCommandList(false, finished), S_OK);
                lists.push(finished.list);
            }
        },
        drop(one){
            one.resource?.release();
            one.views?.forEach((/** @type {any} */ view)=>view.release());
        },
        resize(next){
            assert.equal(swapChain.ResizeBuffers(1, 4 << next(4), 4 << next(4), 0, 0), S_OK);
        },
        present: ()=>swapChain.Present(0, 0),
        async show(){
            swapChain.Present(0, 0);
            await device.idle();
        },
        close(){
            lists.splice(0).forEach(list=>list.release());
            deferred?.release();
            drawing.release();
            context.ClearState();
            swapChain.release();
            if (eleven)
            {
                context.release();
            }
            device.release();
        },
    };
}

/**
 * @param {any} api @param {Awaited<ReturnType<typeof guestInRun>>} guest
 * @param {{ width: number, height: number }} drawable
 * @returns {ResourceProgram}
 */
function openglResources(api, guest, drawable){
    const table = api.create('opengl', { present: ()=>{} }).table;
    /** @param {string} name @param {number[]} args */
    const gl = (name, ...args)=>table[name].handler(args);
    const hdc = 0x900d;
    gl('wglSetPixelFormat', hdc, 1, 0);
    const context = gl('wglCreateContext', hdc);
    assert.equal(gl('wglMakeCurrent', hdc, context), 1);
    const names = guest.allocate(0x1000);
    const given = guest.allocate(0x10000);
    const view = new DataView(guest.whole.buffer);
    /** @param {string} generate */
    const named = generate=>{
        gl(generate, 1, names);
        return view.getUint32(names, true);
    };
    /** @param {any} one @param {(below: number) => number} next */
    const fill = (one, next)=>{
        if (one.buffer)
        {
            gl('glBindBufferARB', GL.ARRAY_BUFFER, one.buffer);
            gl('glBufferDataARB', GL.ARRAY_BUFFER, 256 * (1 + next(64)), given, GL.STATIC_DRAW);
            return;
        }
        const side = 4 << next(5);
        gl('glBindTexture', GL.TEXTURE_2D, one.texture);
        gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, side, side, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            given);
    };
    return {
        make(next){
            const one = next(3) === 0 ? { buffer: named('glGenBuffersARB') }
                : { texture: named('glGenTextures') };
            fill(one, next);
            return one;
        },
        use(one, next){
            // Given again at another size now and then, as a driver gives it new memory.
            if (next(3) === 0)
            {
                fill(one, next);
            }
            if (one.buffer)
            {
                gl('glBindBufferARB', GL.ARRAY_BUFFER, one.buffer);
                gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
                gl('glEnableClientState', GL.VERTEX_ARRAY);
                gl('glDrawArrays', GL.TRIANGLES, 0, 3);
                gl('glDisableClientState', GL.VERTEX_ARRAY);
                gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
                return;
            }
            gl('glEnable', GL.TEXTURE_2D);
            gl('glBindTexture', GL.TEXTURE_2D, one.texture);
            gl('glBegin', GL.TRIANGLES);
            for (const [x, y] of [[0, 0], [1, 0], [0, 1]])
            {
                gl('glTexCoord2f', floatBits(x), floatBits(y));
                gl('glVertex2f', floatBits(x), floatBits(y));
            }
            gl('glEnd');
            gl('glDisable', GL.TEXTURE_2D);
        },
        drop(one){
            view.setUint32(names, one.texture ?? one.buffer, true);
            gl(one.texture ? 'glDeleteTextures' : 'glDeleteBuffersARB', 1, names);
        },
        resize(next){
            drawable.width = drawable.height = 4 << next(4);
            gl('wglMakeCurrent', hdc, context);
        },
        present: ()=>gl('wglSwapBuffers', hdc),
        async show(){
            assert.equal(await gl('wglSwapBuffers', hdc), 1);
            await gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, names + 0x100);
        },
        close(){
            gl('wglMakeCurrent', 0, 0);
            gl('wglDeleteContext', context);
        },
    };
}
/** @type {Record<string, (layer: { api: any, guest: Awaited<ReturnType<typeof guestInRun>>,
 *     drawable: { width: number, height: number } }) => ResourceProgram>} */
export const RESOURCES = {
    'Direct3D 8': ({ api })=>legacyResources(api, 'd3d8'),
    'Direct3D 9': ({ api })=>legacyResources(api, 'd3d9'),
    'Direct3D 10': ({ api })=>modernResources(api, false),
    'Direct3D 11': ({ api })=>modernResources(api, true),
    OpenGL: ({ api, guest, drawable })=>openglResources(api, guest, drawable),
};

/** @param {number} seed @returns {(below: number) => number} */
export const seeded = seed=>below=>{
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * below);
};
