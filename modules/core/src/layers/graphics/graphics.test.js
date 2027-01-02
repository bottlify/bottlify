/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the layer promises the rest of the build, as opposed to what any one
 * drawing API promises a program. Those are checked in each API's own
 * directory; this is about assembly.
 */

import { bytesPerCall } from '../../../../../tools/fixtures/allocation.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientUncovered, graphicsModule, swapChainShows, uncoveredRegion,
    windowShown,
    windowsAbove }
    from './module.js';
import { createPresenter } from './webgpu/internal/presenter.js';
import { createFakeDevice } from './webgpu/internal/checked-device.fixture.js';
import { FVF } from './webgpu/internal/vertexformat.js';
import { createLogModule } from '../log/module.js';
import { createLogReader } from '../log/reader.js';
import { D3DERR_DEVICELOST, D3DFMT, D3DPOOL, D3DRTYPE, D3DUSAGE, D3D_OK } from './d3d9/constants.js';
import { D3DLOCK, D3DPT, D3DTA, D3DTOP, D3DTSS } from './d3d8/constants.js';
import { IID_IDirectDraw } from './seam/iids.js';
import { devicesRun, testCache, testScratch } from '../cache/testing.fixture.js';
import { graphicsWin32 } from './win32.fixture.js';
import { testLog, testRun } from '../log/testing.fixture.js';
import { withPointers } from '../memory/pointers.fixture.js';
import { bringDrawingApis } from './api-code.fixture.js';
import { bringDirect3D, guestInRun } from './guest-in-run.fixture.js';
import { testSpanSets } from '../../system/byte-spans.fixture.js';

await bringDrawingApis();

/** A host that hands over only what the module declares it requires. */
async function hostWith(/** @type {any} */ memory){
    /** @type {Record<string, any>} */
    const apis = {
        // A dword written as its four bytes, where the memory given writes bytes alone.
        memory: withPointers({ writeU32: (/** @type {number} */ at, /** @type {number} */ value)=>
            memory.writeBytes(at, Uint8Array.of(value, value >>> 8, value >>> 16, value >>> 24)),
        ...memory }),
        // Only the part this layer reaches for: a device context over a surface
        // it owns rather than gdi32 does.
        win32: graphicsWin32(),
        kernel: { pumpMemory: ()=>0, onThreadEnd: ()=>{} },
        bridge: { callGuest: ()=>Promise.resolve(0), callerThread: ()=>null },
        // A run's cache in memory, as every run has: one a host, gone with it.
        cache: (await testCache({ budget: 64 << 20, segmentBytes: 16 << 20 })).api,
        // A log of its own, as every layer is handed one.
        log: await testLog(),
    };
    return /** @type {any} */ ({
        requireApi: (/** @type {string} */ name)=>{
            if (!(name in apis))
            {
                throw new Error(`unexpected requireApi("${name}")`);
            }
            return apis[name];
        },
    });
}

const fakeMemory = ()=>({
    readBytes: ()=>new Uint8Array(0),
    writeBytes: ()=>{},
});

test('a build with no GPU still comes up', async()=>{
    // Building the module graph must not require a device: a console program, a
    // test, or an inspection of the configuration should not pay for one, and a
    // machine without WebGPU has to reach a running engine rather than fail at
    // assembly.
    const api = await graphicsModule.create({}, await hostWith(fakeMemory()));

    assert.equal(api.available(), false);
    assert.ok(api.apis().length > 0, 'the APIs are still enumerable');
    assert.throws(()=>api.backend(), /no GPU device/);

    await graphicsModule.dispose();
});

test('the layer publishes the figures a live view reads into the log, not on request', async()=>{
    // The overlay follows these once a second through the log keeper; the
    // layer copies them into the log's tables as a frame closes, and a device
    // that keeps none is said as not measured rather than as zero draws.
    const logModule = createLogModule();
    const log = await logModule.create({ run: testRun, now: ()=>0 });
    const host = await hostWith(fakeMemory());
    const apis = { log };
    const given = host.requireApi;
    host.requireApi = (/** @type {string} */ name)=>(name === 'log' ? apis.log : given(name));
    await graphicsModule.create({}, host);
    log.endFrame();
    const live = createLogReader({ memory: log.memory() }).live();
    assert.deepEqual(live.graphics, { shown: 0, shownBy: {}, device: null, lastFrame: null,
        worker: null });
    await graphicsModule.dispose();
    await logModule.dispose();
});

test('the backend is built once, on first use', async()=>{
    let built = 0;
    const device = {
        device: {
            createBuffer: ()=>({ destroy(){} }),
            createTexture: ()=>({ destroy(){} }),
            createBindGroupLayout: ()=>({}),
            createCommandEncoder: ()=>({ finish: ()=>({}) }),
        },
        queue: { submit(){}, writeBuffer(){} },
        presentTo: ()=>{
            built++;
        },
    };

    const api = await graphicsModule.create({ device }, await hostWith(fakeMemory()));
    assert.equal(api.available(), true);

    const first = api.backend();
    assert.equal(api.backend(), first, 'a second ask gets the same backend');
    assert.equal(built, 0, 'and nothing was presented merely by asking');

    await graphicsModule.dispose();
});

test('a Direct3D 8 or 9 root drawn here with no device holds no names for texels: it has no '
    + 'renderer to keep any', async()=>{
    const host = await hostWith(fakeMemory());
    const cache = host.requireApi('cache');
    /** @type {string[]} */
    const owned = [];
    const owner = cache.owner;
    cache.owner = (/** @type {string} */ name)=>{
        owned.push(name);
        return owner(name);
    };
    const api = await graphicsModule.create({ allocate: ()=>0x1000 }, host);
    api.create('d3d8');
    api.create('d3d9');
    assert.deepEqual(owned.filter(name=>name === 'texels'), [],
        'no owner for a root drawn on the processor');
    await graphicsModule.dispose();
});

test('a Direct3D 9 object made by the module can write guest memory', async()=>{
    // UpdateSurface, StretchRect and GetRenderTargetData describe their moves
    // and make them only when the device can write guest memory; the seam
    // makes none of them itself. A factory that forgets the writer hands out
    // a device whose every copy succeeds and moves nothing.
    /** @type {{ address: number, bytes: Uint8Array }[]} */
    const writes = [];
    const memory = {
        readBytes: (/** @type {number} */ _address, /** @type {number} */ length)=>
            new Uint8Array(length).fill(7),
        writeBytes: (/** @type {number} */ address, /** @type {Uint8Array} */ bytes)=>
            writes.push({ address, bytes }),
    };
    // Each surface its own block: a copy between two at one address moves nothing.
    let next = 0x1000;
    const api = await graphicsModule.create({ run: devicesRun,
        allocate: (/** @type {number} */ size)=>{
            const at = next;
            next += Math.ceil(size / 0x1000) * 0x1000;
            return at;
        } }, await hostWith(memory));
    const d3d9 = api.create('d3d9');
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d9.CreateDevice({
        backBufferWidth: 4, backBufferHeight: 4, backBufferFormat: 0x16, backBufferCount: 1,
        swapEffect: 1,
    }, out), 0);
    /** @type {{ surface?: any }} */
    const source = {};
    assert.equal(out.device.CreateOffscreenPlainSurface(4, 4, 0x16, 2, source), 0);
    /** @type {{ surface?: any }} */
    const destination = {};
    assert.equal(out.device.CreateOffscreenPlainSurface(4, 4, 0x16, 0, destination), 0);
    assert.equal(out.device.UpdateSurface(source.surface, null, destination.surface, null), 0);
    assert.ok(writes.length > 0, 'the copy wrote guest memory');
    assert.equal(writes[0].bytes[0], 7, 'with the source\'s bytes');
    await graphicsModule.dispose();
});

/** A program's RAM in a run's memory, an address its place there (`guestInRun`). */
async function ramMemory(){
    const { memory, whole, allocate, lent } = await guestInRun();
    return { ...memory, ram: whole, given: { allocate, run: lent.run } };
}

const FVF_TEXTURED_QUAD = FVF.XYZRHW | FVF.DIFFUSE | (1 << FVF.TEXCOUNT_SHIFT);

/** A pre-transformed, textured quad spanning a 4x4 target exactly once. */
function texturedQuad(){
    const stride = 28;
    const corners = [
        [0, 0, 0, 0], [4, 0, 1, 0], [0, 4, 0, 1],
        [0, 4, 0, 1], [4, 0, 1, 0], [4, 4, 1, 1],
    ];
    const out = new Uint8Array(stride * corners.length);
    corners.forEach(([x, y, u, v], index)=>{
        const bytes = new DataView(new ArrayBuffer(stride));
        bytes.setFloat32(0, x, true);
        bytes.setFloat32(4, y, true);
        bytes.setFloat32(8, 0.5, true);
        bytes.setFloat32(12, 1, true);
        bytes.setUint32(16, 0xffffffff, true);
        bytes.setFloat32(20, u, true);
        bytes.setFloat32(24, v, true);
        out.set(new Uint8Array(bytes.buffer), index * stride);
    });
    return out;
}

/**
 * A Direct3D 9 device over a recording GPU double, with a 4x4 (one block)
 * DXT1 texture created, drawn once and presented -- so what the renderer
 * chose to upload it as can be read off the GPU double afterwards.
 *
 * @param {{ blocks: boolean, compressedTextures?: boolean, createOptions?: any }} options
 *        `blocks`: whether the adapter double reports `texture-compression-bc`.
 *        `createOptions`: passed to `api.create('d3d9', ...)` itself, as
 *        opposed to `compressedTextures`, which is the module's own config.
 * @returns {Promise<{ gpu: any, formatResult: number }>}
 */
async function drawDxtTexture({ blocks, compressedTextures, createOptions }){
    const gpu = createFakeDevice();
    const gpuDevice = /** @type {any} */ (gpu.device);
    gpuDevice.features = new Set(blocks ? ['texture-compression-bc'] : []);
    gpuDevice.createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor });
    const memory = await ramMemory();
    /** @type {any} */
    const config = { device: { device: gpu.device, queue: gpu.queue, presentTo: ()=>{} },
        ...memory.given };
    if (compressedTextures !== undefined)
    {
        config.compressedTextures = compressedTextures;
    }
    const api = await graphicsModule.create(config, await hostWith(memory));
    await bringDirect3D(api);
    const d3d9 = api.create('d3d9', createOptions);
    const formatResult = d3d9.CheckDeviceFormat(0, D3DRTYPE.TEXTURE, D3DFMT.DXT1);

    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d9.CreateDevice({
        swapEffect: 1, backBufferCount: 1, backBufferWidth: 4, backBufferHeight: 4,
        backBufferFormat: D3DFMT.X8R8G8B8,
    }, out), D3D_OK);
    const { device } = out;

    /** @type {{ texture?: any }} */
    const texture = {};
    assert.equal(device.CreateTexture(4, 4, 1, 0, D3DFMT.DXT1, D3DPOOL.MANAGED, texture), D3D_OK,
        'a DXT1 texture is always creatable');
    /** @type {{ pBits?: number }} */
    const locked = {};
    assert.equal(await texture.texture.LockRect(0, locked, null, 0), D3D_OK);
    memory.ram.set(new Uint8Array(8).fill(3), /** @type {number} */ (locked.pBits));
    assert.equal(texture.texture.UnlockRect(0), D3D_OK);

    assert.equal(device.SetTexture(0, texture.texture), D3D_OK);
    device.SetTextureStageState(0, D3DTSS.COLOROP, D3DTOP.SELECTARG1);
    device.SetTextureStageState(0, D3DTSS.COLORARG1, D3DTA.TEXTURE);
    device.SetTextureStageState(0, D3DTSS.ALPHAOP, D3DTOP.SELECTARG1);
    device.SetTextureStageState(0, D3DTSS.ALPHAARG1, D3DTA.TEXTURE);
    assert.equal(device.SetFVF(FVF_TEXTURED_QUAD), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 2, texturedQuad(), 28), D3D_OK);
    assert.equal(device.EndScene(), D3D_OK);
    assert.equal(device.Present(), D3D_OK);
    await device.idle();

    return { gpu, formatResult };
}

test('compressedTextures off decodes a DXT texture to rgba8unorm, whatever the adapter offers',
    async()=>{
        // The way out for a GPU that takes blocks badly: the adapter's own feature
        // bit does not turn them on past the configuration (module.js,
        // `compressedTextures`). But whether the format exists is a different question from how it
        // uploads: a DXT texture is legal on every device of the era, and a
        // device that keeps the flag off decodes it instead of refusing it.
        const { gpu, formatResult } = await drawDxtTexture(
            { blocks: true, compressedTextures: false });
        assert.equal(formatResult, D3D_OK, 'DXT1 is a legal format whatever the flag says');
        const uploaded = gpu.of('createTexture').find((/** @type {any} */ c)=>
            c.descriptor.label === 'texture');
        assert.equal(uploaded.descriptor.format, 'rgba8unorm',
            'the flag is off, so the surface decodes even though the adapter can sample blocks');
        assert.deepEqual(gpu.of('writeTexture').filter((/** @type {any} */ c)=>
            c.destination.texture === uploaded.texture).map((/** @type {any} */ c)=>
            c.bytes.length), [4 * 4 * 4], 'its texels went up, not its blocks');
        await graphicsModule.dispose();
    });

test('the adapter\'s block-compression capability and the configuration together decide'
    + ' BC blocks vs a decode -- never whether DXT exists', async()=>{
    const withBlocks = await drawDxtTexture({ blocks: true, compressedTextures: true });
    assert.equal(withBlocks.formatResult, D3D_OK);
    const bc = withBlocks.gpu.of('createTexture').find((/** @type {any} */ c)=>
        c.descriptor.label === 'texture');
    assert.equal(bc.descriptor.format, 'bc1-rgba-unorm',
        'asked for, and a device whose adapter samples blocks keeps them');
    assert.ok(withBlocks.gpu.of('writeTexture').some((/** @type {any} */ c)=>
        c.destination.texture === bc.texture && c.bytes.every((/** @type {number} */ b)=>b === 3)),
    'the level went as the program wrote it, undecoded');
    await graphicsModule.dispose();

    const withoutFeature = await drawDxtTexture({ blocks: false, compressedTextures: true });
    assert.equal(withoutFeature.formatResult, D3D_OK,
        'still legal: the format never depended on the adapter feature');
    const decoded = withoutFeature.gpu.of('createTexture').find((/** @type {any} */ c)=>
        c.descriptor.label === 'texture');
    assert.equal(decoded.descriptor.format, 'rgba8unorm',
        'asked for, but the adapter cannot sample blocks: the surface decodes');
    await graphicsModule.dispose();
});

test('a DXT texture stays blocks where the adapter takes them, asked or not', async()=>{
    for (const [blocks, format] of /** @type {const} */ ([[true, 'bc1-rgba-unorm'],
        [false, 'rgba8unorm']]))
    {
        const { gpu } = await drawDxtTexture({ blocks });
        assert.equal(gpu.of('createTexture').find((/** @type {any} */ c)=>
            c.descriptor.label === 'texture').descriptor.format, format);
        await graphicsModule.dispose();
    }
});

test('a per-call compressedTextures override cannot turn BC on for a device without the feature',
    async()=>{
        // graphics.create('d3d9', { compressedTextures: true }) is a second,
        // per-call way to ask for BC blocks, independent of the module's own
        // configuration; the device's feature bit has to gate that path too,
        // or a caller can force blocks onto a device that cannot sample them.
        const { gpu, formatResult } = await drawDxtTexture(
            { blocks: false, createOptions: { compressedTextures: true } });
        assert.equal(formatResult, D3D_OK, 'still legal: the format never depended on the feature');
        const decoded = gpu.of('createTexture').find((/** @type {any} */ c)=>
            c.descriptor.label === 'texture');
        assert.equal(decoded.descriptor.format, 'rgba8unorm',
            'the override asked for blocks, but the adapter cannot sample them: it decodes');
        await graphicsModule.dispose();
    });

test('Direct3D 10 is handed block compression as 8 and 9 are, the guest clock and depth clip'
    + ' control', async()=>{
    // A timestamp query a program compares with its own timers reads the
    // guest's clock, as the raster does; block compression is asked for by
    // the configuration and granted by the adapter; unclipped depth needs a
    // device made with depth-clip-control.
    for (const features of [['texture-compression-bc', 'depth-clip-control'], []])
    {
        const gpu = createFakeDevice();
        /** @type {any} */ (gpu.device).features = new Set(features);
        const { memory, lent: { run } } = await guestInRun();
        const api = await graphicsModule.create({
            device: { device: gpu.device, queue: gpu.queue, presentTo: ()=>{} }, run,
            compressedTextures: true,
            guestNow: ()=>1234,
        }, await hostWith(memory));
        await bringDirect3D(api);
        const { options } = api.create('d3d10');
        const granted = features.length > 0;
        assert.equal(options.compressedTextures, granted, 'block compression');
        assert.equal(options.depthClipControl, granted, 'depth clip control');
        assert.equal(options.now(), 1234, 'the guest\'s milliseconds');
        await graphicsModule.dispose();
    }
    const api = await graphicsModule.create({}, await hostWith(fakeMemory()));
    const headless = api.create('d3d10').options;
    assert.equal(headless.compressedTextures, false);
    assert.equal(headless.depthClipControl, false);
    await graphicsModule.dispose();
});

test('a bottle that names its DirectX gets every DirectX up to it, and nothing else', async()=>{
    const directx8 = await graphicsModule.create({ choice: 'directx8' },
        await hostWith(fakeMemory()));
    assert.deepEqual(directx8.apis(), ['ddraw', 'd3d8']);
    assert.deepEqual(Object.keys(directx8.libraries()).sort(), ['D3D8.dll', 'DDRAW.dll']);
    assert.throws(()=>directx8.create('d3d9'), /no such API/);
    assert.throws(()=>directx8.create('opengl'), /no such API/);
    await graphicsModule.dispose();

    const opengl = await graphicsModule.create({ choice: 'opengl' }, await hostWith(fakeMemory()));
    assert.deepEqual(opengl.apis(), ['opengl']);
    assert.deepEqual(Object.keys(opengl.libraries()).sort(), ['GLU32.dll', 'OPENGL32.dll']);
    await graphicsModule.dispose();

    const every = await graphicsModule.create({}, await hostWith(fakeMemory()));
    assert.deepEqual(every.apis().sort(), ['d3d10', 'd3d8', 'd3d9', 'ddraw', 'opengl', 'vulkan'],
        'no choice is every API');
    await graphicsModule.dispose();

    await assert.rejects(graphicsModule.create({ choice: 'glide' }, await hostWith(fakeMemory())),
        /unknown graphics choice "glide"/);
});

test('an API is made by name, and an unknown one says so', async()=>{
    const api = await graphicsModule.create({ run: testRun }, await hostWith(fakeMemory()));

    const ddraw = api.create('ddraw');
    assert.ok(ddraw, 'DirectDraw is one of them');
    assert.throws(()=>api.create('directdraw'), /no such API/,
        'a near-miss name is an error, not a silent null');

    await graphicsModule.dispose();
});

test('a DirectDraw surface\'s pixels are guest memory the configuration hands out', async()=>{
    // A lock hands the program an address it writes through, and the presenter
    // reads the primary back from the same address; neither works on bytes the
    // guest cannot reach.
    /** @type {number[]} */
    const freed = [];
    const api = await graphicsModule.create({
        run: testRun,
        allocate: ()=>0x123000,
        free: (/** @type {number} */ address)=>{
            freed.push(address);
        },
    }, await hostWith(fakeMemory()));
    const ddraw = api.create('ddraw');
    ddraw.setCooperativeLevel(0, 8);
    const created = ddraw.createSurface({ flags: 7, caps: 0x40, width: 4, height: 4 });
    const locked = created.surface.lock();
    assert.equal(locked.surfacePointer, 0x123000);
    created.surface.unlock(null);
    created.surface.release();
    assert.deepEqual(freed, [0x123000], 'and gives them back');
    await graphicsModule.dispose();
});

test('diagnostics report what a program asked for, not what was on offer', async()=>{
    const api = await graphicsModule.create({ run: testRun }, await hostWith(fakeMemory()));
    api.create('ddraw');
    api.create('d3d9');
    api.create('ddraw');

    const diagnostics = graphicsModule.diagnostics();
    const metrics = /** @type {any} */ (diagnostics.metrics);
    assert.equal(diagnostics.status, 'ready');
    assert.deepEqual(metrics.created, ['ddraw', 'd3d9', 'ddraw'],
        'in order, and repeats kept: which API a program settled on is the question');
    assert.equal(/** @type {any} */ (diagnostics).whole().backend, null,
        'nothing was drawn, so there is no backend');

    await graphicsModule.dispose();
    assert.equal(graphicsModule.diagnostics().status, 'created');
});

test('a caller outside the drawing libraries can show a surface', async()=>{
    // Presentation is this layer's own responsibility and was reachable only
    // from inside it: the drawing libraries were handed a way to present and
    // nothing else was. A film a filter graph decoded had nowhere to send its
    // pixels, and asking found nothing to call -- which reads exactly like a
    // decoder that produced nothing.
    const api = await graphicsModule.create({}, await hostWith(fakeMemory()));
    assert.equal(typeof api.present, 'function',
        'the layer that owns presentation offers it');
    await graphicsModule.dispose();
});

test('a frame is not delivered faster than the cap the caller set', async()=>{
    // A guest presents whenever its own loop finishes, which can be far more
    // often than any display shows, and every one of those costs a read of the
    // surface out of guest memory and an upload nobody sees.
    let clock = 0;
    /** @type {(() => void)[]} */
    const armed = [];
    const api = await graphicsModule.create({
        now: ()=>clock,
        /** @param {() => void} tick */
        schedule: tick=>armed.push(tick),
        maxFps: 60,
    }, await hostWith(fakeMemory()));

    const shown = [];
    api.present({ buffer: 0, width: 1, height: 1, pitch: 4, bitCount: 32, palette: null });
    armed.shift()?.();
    shown.push(clock);

    // A second frame a fraction of a refresh later waits for the cap rather
    // than going straight out.
    clock = 4;
    api.present({ buffer: 0, width: 1, height: 1, pitch: 4, bitCount: 32, palette: null });
    armed.shift()?.();
    assert.ok(armed.length > 0 || clock >= 1000 / 60,
        'it was held rather than delivered inside the cap');

    await graphicsModule.dispose();
});

test('the display\'s raster runs on the guest\'s clock when the caller hands one over', async()=>{
    // A program that spins on the vertical blank or the scan line and times
    // the spin with its own timers is comparing two readings of one clock --
    // the guest's -- so the raster has to be on it too; on the host's, the
    // two drift apart whenever the machine runs slower or faster than real
    // time.
    const ram = new Uint8Array(0x1000);
    /** @type {any[]} */
    const published = [];
    let guest = 0;
    const api = await graphicsModule.create({
        run: testRun,
        guestNow: ()=>guest,
        publishInterface: (/** @type {any} */ object)=>{
            published.push(object);
            return 0x100 + published.length * 4;
        },
    }, await hostWith({
        readBytes: (/** @type {number} */ at, /** @type {number} */ n)=>ram.slice(at, at + n),
        writeBytes: (/** @type {number} */ at, /** @type {Uint8Array} */ bytes)=>ram.set(bytes, at),
    }));
    assert.equal(api.libraries()['DDRAW.dll'].DirectDrawCreate.handler([0, 0x800, 0]), 0);
    const adapter = published[0];
    const scanLine = adapter.interfaceFor(IID_IDirectDraw).methods
        .find((/** @type {any} */ method)=>method.name === 'GetScanLine');
    /** @param {number} at @returns {number} the line the raster is on, at that guest time */
    const lineAt = at=>{
        guest = at;
        assert.equal(scanLine.invoke(adapter, [0x900]), 0);
        return new DataView(ram.buffer).getUint32(0x900, true);
    };
    assert.equal(lineAt(0), 0, 'the top of the frame at guest time zero');
    const later = lineAt(1000 / 120);
    assert.ok(later > 100, `half a frame of guest time later the beam is lower (${later})`);
    assert.equal(lineAt(0), 0, 'and it is the guest\'s clock it follows, not the host\'s');
    await graphicsModule.dispose();
});

test('a Direct3D 8 and 9 device made by the module watches its buffers\' writes through the memory'
    + ' layer', async()=>{
    // A buffer's unlock uploads, and a recording sends, the pages the memory
    // layer says were written since (`watchWrites`); a factory that forgets to
    // hand the watch over leaves every device comparing each byte instead,
    // and nothing fails but the time.
    const gpu = createFakeDevice();
    const gpuDevice = /** @type {any} */ (gpu.device);
    gpuDevice.features = new Set();
    gpuDevice.createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor });
    /** @type {number[][]} */
    const watched = [];
    const memory = {
        ...await ramMemory(),
        watchWrites: (/** @type {number} */ address, /** @type {number} */ length)=>{
            watched.push([address, length]);
            return { take: ()=>[], sets: testSpanSets };
        },
    };
    const api = await graphicsModule.create({
        device: { device: gpu.device, queue: gpu.queue, presentTo: ()=>{} },
        ...memory.given,
    }, await hostWith(memory));
    await bringDirect3D(api);
    for (const name of ['d3d8', 'd3d9'])
    {
        /** @type {{ device?: any }} */
        const out = {};
        assert.equal(api.create(name).CreateDevice({
            swapEffect: 1, backBufferCount: 1, backBufferWidth: 4, backBufferHeight: 4,
            backBufferFormat: D3DFMT.X8R8G8B8,
        }, out), D3D_OK);
        /** @type {{ buffer?: any }} */
        const made = {};
        assert.equal(out.device.CreateVertexBuffer(0x1000, 0, 0, D3DPOOL.MANAGED, made), D3D_OK);
        /** @type {{ pBits?: number }} */
        const locked = {};
        assert.equal(made.buffer.Lock(0, 0, locked, 0), D3D_OK);
        assert.equal(made.buffer.Unlock(), D3D_OK);
        assert.ok(watched.some(([address, length])=>address === locked.pBits && length === 0x1000),
            `${name}: the unlocked buffer is watched (${JSON.stringify(watched)})`);
        watched.length = 0;
    }
    await graphicsModule.dispose();
});

test('a dynamic buffer moved onto another of its storages uploads what is written there, not all'
    + ' of it', async()=>{
    // One copy on the GPU serves all of a buffer's storages and holds the
    // storage left after a move: what the storage moved onto holds is stale
    // there, and a draw uploads what it reaches of it. Counted written at
    // every move instead, a 4.5 MB buffer held all frame uploaded all of
    // itself at each unlock.
    const gpu = createFakeDevice();
    const gpuDevice = /** @type {any} */ (gpu.device);
    gpuDevice.features = new Set();
    gpuDevice.createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor });
    /** Each page's writes, counted. @type {Map<number, number>} */
    const writes = new Map();
    const memory = {
        ...await ramMemory(),
        watchWrites: ()=>{
            /** @type {Map<number, number>} */
            const seen = new Map();
            return {
                sets: testSpanSets,
                take: (/** @type {number} */ from, /** @type {number} */ bytes)=>{
                    /** @type {number[]} */
                    const taken = [];
                    for (let page = from >>> 12; page <= (from + bytes - 1) >>> 12; page++)
                    {
                        const count = writes.get(page) ?? 0;
                        if (count !== (seen.get(page) ?? 0))
                        {
                            seen.set(page, count);
                            taken.push(page);
                        }
                    }
                    return taken;
                },
            };
        },
    };
    /** @param {number} address @param {number} length @param {number} value */
    const write = (address, length, value)=>{
        memory.ram.fill(value, address, address + length);
        for (let page = address >>> 12; page <= (address + length - 1) >>> 12; page++)
        {
            writes.set(page, (writes.get(page) ?? 0) + 1);
        }
    };
    const api = await graphicsModule.create({
        device: { device: gpu.device, queue: gpu.queue, presentTo: ()=>{} },
        ...memory.given,
    }, await hostWith(memory));
    await bringDirect3D(api);
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(api.create('d3d9').CreateDevice({
        swapEffect: 1, backBufferCount: 1, backBufferWidth: 4, backBufferHeight: 4,
        backBufferFormat: D3DFMT.X8R8G8B8,
    }, out), D3D_OK);
    const LENGTH = 0x10000;
    /** @type {{ buffer?: any }} */
    const made = {};
    assert.equal(out.device.CreateVertexBuffer(LENGTH, D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, 0,
        D3DPOOL.DEFAULT, made), D3D_OK);
    const buffer = made.buffer;
    /** @type {{ pBits?: number }} */
    const locked = {};
    assert.equal(buffer.Lock(0, 0, locked, D3DLOCK.DISCARD), D3D_OK);
    write(/** @type {number} */ (locked.pBits), LENGTH, 1);
    assert.equal(buffer.Unlock(), D3D_OK);
    const storage = buffer.AddStorage();
    assert.notEqual(storage, 0);
    assert.equal(buffer.Rename(storage), D3D_OK);
    const from = gpu.calls.length;
    assert.equal(buffer.Lock(0, 0, locked, D3DLOCK.NOOVERWRITE), D3D_OK);
    assert.equal(locked.pBits, storage);
    write(storage, 0x1000, 2);
    assert.equal(buffer.Unlock(), D3D_OK);
    assert.equal(out.device.Present(), D3D_OK);
    await out.device.idle();
    const uploaded = gpu.calls.slice(from).filter((/** @type {any} */ call)=>
        call.op === 'writeBuffer' && call.buffer.descriptor?.label?.startsWith('vertices'))
        .reduce((/** @type {number} */ sum, /** @type {any} */ call)=>sum + call.size, 0);
    assert.ok(uploaded <= 0x1000, `a page written, not the buffer (${uploaded} bytes uploaded)`);
    await graphicsModule.dispose();
});

test('a lost GPU loses every Direct3D 8 and 9 device made on it', async()=>{
    // WebGPU says its device is gone by settling device.lost; the devices a
    // program made on it then answer D3DERR_DEVICELOST from
    // TestCooperativeLevel and Present, as they do on a lost display, rather
    // than go on succeeding while nothing reaches the screen. A device made
    // after the loss starts lost.
    const gpu = createFakeDevice();
    const gpuDevice = /** @type {any} */ (gpu.device);
    gpuDevice.features = new Set();
    gpuDevice.createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor });
    /** @type {(info: any) => void} */
    let lose = ()=>{};
    gpuDevice.lost = new Promise(resolve=>{
        lose = resolve;
    });
    const memory = await ramMemory();
    const api = await graphicsModule.create({
        device: { device: gpu.device, queue: gpu.queue, presentTo: ()=>{} }, ...memory.given,
    }, await hostWith(memory));
    await bringDirect3D(api);
    const parameters = {
        swapEffect: 1, backBufferCount: 1, backBufferWidth: 4, backBufferHeight: 4,
        backBufferFormat: D3DFMT.X8R8G8B8,
    };
    /** @param {string} name */
    const deviceOf = name=>{
        /** @type {{ device?: any }} */
        const out = {};
        assert.equal(api.create(name).CreateDevice(parameters, out), D3D_OK);
        return out.device;
    };
    const nine = deviceOf('d3d9');
    const eight = deviceOf('d3d8');
    assert.equal(nine.TestCooperativeLevel(), D3D_OK);
    assert.equal(eight.TestCooperativeLevel(), D3D_OK);

    lose({ reason: 'unknown', message: 'the GPU process went away' });
    await gpuDevice.lost;
    await Promise.resolve();
    assert.equal(nine.TestCooperativeLevel(), D3DERR_DEVICELOST);
    assert.equal(nine.Present(), D3DERR_DEVICELOST);
    assert.equal(eight.TestCooperativeLevel(), D3DERR_DEVICELOST);
    assert.equal(deviceOf('d3d9').TestCooperativeLevel(), D3DERR_DEVICELOST,
        'and one made after it is born lost');
    await graphicsModule.dispose();
});

test('a GPU device the host destroys does not lose the program\'s devices', async()=>{
    // WebGPU settles device.lost with reason "destroyed" when destroy() was
    // called, which is the host ending the run rather than the GPU failing.
    const gpu = createFakeDevice();
    const gpuDevice = /** @type {any} */ (gpu.device);
    gpuDevice.features = new Set();
    gpuDevice.createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor });
    gpuDevice.lost = Promise.resolve({ reason: 'destroyed', message: '' });
    const memory = await ramMemory();
    const api = await graphicsModule.create({
        device: { device: gpu.device, queue: gpu.queue, presentTo: ()=>{} }, ...memory.given,
    }, await hostWith(memory));
    await bringDirect3D(api);
    await gpuDevice.lost;
    await Promise.resolve();
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(api.create('d3d9').CreateDevice({
        swapEffect: 1, backBufferCount: 1, backBufferWidth: 4, backBufferHeight: 4,
        backBufferFormat: D3DFMT.X8R8G8B8,
    }, out), D3D_OK);
    assert.equal(out.device.TestCooperativeLevel(), D3D_OK);
    await graphicsModule.dispose();
});

test('a machine gone from the run\'s GPU device leaves nothing of itself on the device', async()=>{
    // The device is the run's and outlives every process; a reaction on its
    // lost promise cannot be taken back, so one made per machine held each
    // machine, its memory with it, until the run ended. A machine still built
    // on it is lost when it goes; one gone is not reached at all.
    const { setFlagsFromString } = await import('node:v8');
    const { runInNewContext } = await import('node:vm');
    const { createGraphicsModule } = await import('./module.js');
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc');
    const gpu = createFakeDevice();
    const gpuDevice = /** @type {any} */ (gpu.device);
    gpuDevice.features = new Set();
    gpuDevice.createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor });
    /** @type {(info: any) => void} */
    let lose = ()=>{};
    gpuDevice.lost = new Promise(resolve=>{
        lose = resolve;
    });
    /** @type {WeakRef<object>} */
    let memoryOfGone = new WeakRef({});
    await (async()=>{
        const module = createGraphicsModule();
        const memory = await ramMemory();
        memoryOfGone = new WeakRef(memory);
        const gone = await module.create({ device: { device: gpu.device, queue: gpu.queue,
            presentTo: ()=>{} }, ...memory.given }, await hostWith(memory));
        await bringDirect3D(gone);
        // One that draws: its backend asks things of the device too.
        assert.equal(gone.create('d3d9').CreateDevice({ swapEffect: 1, backBufferCount: 1,
            backBufferWidth: 4, backBufferHeight: 4, backBufferFormat: D3DFMT.X8R8G8B8 },
        {}), D3D_OK);
        await module.dispose();
    })();
    const staying = createGraphicsModule();
    const own = await ramMemory();
    const api = await staying.create({
        device: { device: gpu.device, queue: gpu.queue, presentTo: ()=>{} }, ...own.given,
    }, await hostWith(own));
    await bringDirect3D(api);
    await new Promise(done=>setImmediate(done));
    gc();
    // By its presence: a message that shows the memory is the memory's size.
    assert.equal(memoryOfGone.deref() === undefined, true,
        'the gone machine\'s memory is nobody\'s');
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(api.create('d3d9').CreateDevice({
        swapEffect: 1, backBufferCount: 1, backBufferWidth: 4, backBufferHeight: 4,
        backBufferFormat: D3DFMT.X8R8G8B8,
    }, out), D3D_OK);
    lose({ reason: 'unknown', message: 'the GPU process went away' });
    await gpuDevice.lost;
    await Promise.resolve();
    assert.equal(out.device.TestCooperativeLevel(), D3DERR_DEVICELOST,
        'and the one still standing hears the loss');
    await staying.dispose();
});

test('GDI drawing binds a memory context to the bytes of its bitmap in guest memory', async()=>{
    // A program draws into a DIB section and reads the pixels back through the
    // pointer it was given, so the surface has to be the bytes themselves; a
    // context over a window has no pixels here and is refused, not faked.
    const ram = new Uint8Array(0x1000);
    const api = await graphicsModule.create({ run: testRun }, await hostWith({
        readBytes: (/** @type {number} */ at, /** @type {number} */ n)=>ram.slice(at, at + n),
        writeBytes: ()=>{},
        window: (/** @type {number} */ at, /** @type {number} */ n)=>ram.subarray(at, at + n),
        contiguous: (/** @type {number} */ at, /** @type {number} */ n)=>ram.subarray(at, at + n),
    }));
    const gdi = api.gdiDrawing();
    assert.equal(api.gdiDrawing(), gdi, 'one, not made at each call');
    const bitmap = { width: 4, height: 2, bitCount: 32, bits: 0x100, topDown: true };
    const surface = gdi.surfaceFor({ kind: 'memory' }, bitmap);
    assert.ok(surface);

    const drawing = gdi.create({ objects: { get: ()=>null } });
    drawing.bind(1, surface);
    assert.ok(drawing.setPixel(1, 1, 1, 0x000000ff), 'red, as a COLORREF');
    assert.deepEqual([...ram.subarray(0x100 + 16 + 4, 0x100 + 16 + 8)], [0, 0, 0xff, 0],
        'landed in guest memory, as BGRX');

    assert.equal(gdi.surfaceFor({ kind: 'window' }, { width: 4, height: 2, bitCount: 32 }), null,
        'a build with no heap has no desktop for a window context to draw on');
    assert.equal(gdi.surfaceFor({ kind: 'memory' }, { ...bitmap, bits: 0 }), null,
        'a bitmap with no storage has nothing to draw into');

    // Rows at a stride the program chose, wider than a DIB's: the whole of
    // the last row is reached, not only the DIB's count of bytes.
    const strided = gdi.surfaceFor({ kind: 'memory' },
        { width: 3, height: 3, bitCount: 24, bits: 0x200, topDown: true, pitch: 48 });
    assert.ok(strided);
    drawing.bind(2, strided);
    assert.ok(drawing.setPixel(2, 2, 2, 0x000000ff));
    assert.deepEqual([...ram.subarray(0x200 + 96 + 6, 0x200 + 96 + 9)], [0, 0, 0xff]);
    await graphicsModule.dispose();
});

/**
 * A host whose heap hands out one address after another, and whose window
 * manager answers the composition's questions from a list of top-level
 * windows: handle, rectangle, shown, and its shape (the rectangle).
 *
 * @param {Uint8Array} ram
 * @param {{ hwnd: number, rect: any, shown?: boolean }[]} tops  bottom to top
 */
async function composingHost(ram, tops, apart = false){
    const host = await hostWith({
        readBytes: (/** @type {number} */ at, /** @type {number} */ n)=>ram.slice(at, at + n),
        writeBytes: ()=>{},
        window: (/** @type {number} */ at, /** @type {number} */ n)=>(apart ? ram.slice(at, at + n)
            : ram.subarray(at, at + n)),
        contiguous: (/** @type {number} */ at, /** @type {number} */ n)=>(apart ? null
            : ram.subarray(at, at + n)),
        readInto: (/** @type {number} */ at, /** @type {number} */ n,
            /** @type {Uint8Array} */ into, to = 0)=>into.set(ram.subarray(at, at + n), to),
        writeFrom: (/** @type {number} */ at, /** @type {Uint8Array} */ bytes,
            /** @type {number} */ from, /** @type {number} */ n)=>
            ram.set(bytes.subarray(from, from + n), at),
    });
    let next = 0x1000;
    const win32 = host.requireApi('win32');
    win32.heap = ()=>({ allocate: (/** @type {number} */ bytes)=>{
        const at = next;
        next += (bytes + 15) & ~15;
        return at;
    } });
    win32.windowSurfaceOf = (/** @type {number} */ hwnd)=>{
        const top = tops.find(each=>each.hwnd === hwnd);
        return top ? { hwnd: top.hwnd, rect: top.rect } : null;
    };
    win32.windowSurfaces = ()=>tops.map(each=>({ hwnd: each.hwnd, rect: each.rect,
        shown: each.shown !== false, shape: each.shown === false ? [] : [each.rect] }));
    return host;
}

test('a window context draws on its top-level window\'s own surface, and the screen is composed'
    + ' of the surfaces', async()=>{
    // As with the desktop window manager: each top-level window has pixels of
    // its own, and the screen is the desktop's background with every shown
    // window copied over it, bottom to top. A window over another leaves the
    // one under it untouched, and when it goes the one under it shows again
    // without painting anything.
    const ram = new Uint8Array(0x4000);
    const tops = [
        { hwnd: 0x10, rect: { left: 1, top: 0, right: 7, bottom: 4 }, shown: true },
        { hwnd: 0x20, rect: { left: 4, top: 1, right: 8, bottom: 3 }, shown: true },
    ];
    const host = await composingHost(ram, tops);
    /** @type {(() => void)[]} */
    const armed = [];
    const api = await graphicsModule.create({
        screen: { width: 8, height: 4, bitsPerPixel: 32 },
        now: ()=>0,
        /** @param {() => void} tick */
        schedule: tick=>armed.push(tick),
    }, host);
    const gdi = api.gdiDrawing();
    const bitmap = { width: 8, height: 4, bitCount: 32 };
    /** @param {number} window @param {any} bounds */
    const viewOn = (window, bounds)=>{
        const view = gdi.surfaceFor({ kind: 'window', window, bounds }, bitmap);
        assert.ok(view);
        return view;
    };
    const under = viewOn(0x10, tops[0].rect);
    for (let y = 0; y < 4; y++)
    {
        for (let x = 0; x < 6; x++)
        {
            under.write(x, y, 0x00ff0000);
        }
    }
    // A draw through gdi32 says so; these went straight to the pixels.
    gdi.presentDesktop({ window: 0x10 });
    // The window over it: its client area a pixel in from its corner.
    viewOn(0x20, { left: 5, top: 2, right: 8, bottom: 3 }).write(0, 0, 0x000000ff);
    const background = gdi.surfaceFor({ kind: 'window', window: 0, background: true }, bitmap);
    assert.ok(background);
    background.write(0, 0, 0x0000ff00);
    // A draw through gdi32 says so; these went straight to the pixels.
    gdi.presentDesktop({ window: 0x10 });

    const screen = gdi.desktop();
    assert.ok(screen);
    assert.equal(screen.read(0, 0), 0x0000ff00, 'the background where no window is');
    assert.equal(screen.read(1, 0), 0x00ff0000, 'the lower window');
    assert.equal(screen.read(5, 2), 0x000000ff, 'the upper window\'s client pixel, over it');
    assert.equal(screen.read(4, 1), 0x00000000, 'the upper window\'s own unpainted pixels');

    tops.pop();
    const again = gdi.desktop();
    assert.equal(again?.read(5, 2), 0x00ff0000,
        'the window gone, the one under it shows as it was, nothing painted');

    // A screen context draws on the screen as shown, and it stays there until
    // a window draws: then the screen is composed again over it.
    viewOn(0, null).write(1, 0, 0x00ffffff);
    gdi.presentDesktop({ window: 0 });
    assert.equal(gdi.desktop()?.read(1, 0), 0x00ffffff, 'shown as drawn');
    gdi.presentDesktop({ window: 0x10 });
    assert.equal(gdi.desktop()?.read(1, 0), 0x00ff0000, 'composed over once a window drew');
    armed.shift()?.();
    const metrics = /** @type {any} */ (graphicsModule.diagnostics().metrics);
    assert.ok(metrics.presenter.presents > 0, 'the screen reached the presenter');
    await graphicsModule.dispose();
});

test('a window\'s surface follows its size, keeping what it showed at its corner', async()=>{
    const ram = new Uint8Array(0x4000);
    const tops = [{ hwnd: 0x10, rect: { left: 0, top: 0, right: 2, bottom: 2 }, shown: true }];
    const api = await graphicsModule.create(
        { screen: { width: 8, height: 4, bitsPerPixel: 32 } }, await composingHost(ram, tops));
    const gdi = api.gdiDrawing();
    const bitmap = { width: 8, height: 4, bitCount: 32 };
    const small = gdi.surfaceFor({ kind: 'window', window: 0x10, bounds: tops[0].rect }, bitmap);
    assert.ok(small);
    small.write(1, 1, 0x00ff0000);
    tops[0].rect = { left: 0, top: 0, right: 4, bottom: 3 };
    const large = gdi.surfaceFor({ kind: 'window', window: 0x10, bounds: tops[0].rect }, bitmap);
    assert.ok(large);
    assert.equal(small.bytes.length, 0, 'a view of the old surface reads as detached');
    assert.equal(large.read(1, 1), 0x00ff0000, 'what it showed came along');
    large.write(3, 2, 0x000000ff);
    gdi.presentDesktop({ window: 0x10 });
    assert.equal(gdi.desktop()?.read(3, 2), 0x000000ff);
    await graphicsModule.dispose();
});

for (const lies of ['in one piece', 'in frames apart'])
{
    test(`a primary is its window's client area windowed, and the screen with the windows above it`
    + ` in exclusive mode, the memory ${lies}`, async()=>{
    // Windowed, the picture goes into its window's surface and the screen is
    // composed with it: a dialog over the window stays over the picture. In
    // exclusive mode, the picture is the screen and goes out as it is with
    // nothing over it.
        const ram = new Uint8Array(0x8000);
        const screen = { left: 0, top: 0, right: 8, bottom: 4 };
        const game = { hwnd: '0x10', rect: screen, client: screen, visible: true, child: false,
            parent: null };
        const dialog = { hwnd: '0x20', rect: { left: 2, top: 1, right: 5, bottom: 3 },
            client: { left: 3, top: 2, right: 4, bottom: 3 }, visible: true, child: false,
            parent: '0x10' };
        const tops = [{ hwnd: 0x10, rect: screen, shown: true },
            { hwnd: 0x20, rect: dialog.rect, shown: true }];
        const host = await composingHost(ram, tops, lies === 'in frames apart');
        // A picture asked for whole is a copy of it where its frames lie apart.
        const lent = host.requireApi('memory');
        const windowOf = lent.window;
        /** @type {number[]} */
        const whole = [];
        lent.window = (/** @type {number} */ at, /** @type {number} */ n)=>{
            whole.push(n);
            return windowOf(at, n);
        };
        let windows = [game, dialog];
        host.requireApi('win32').windows = ()=>windows;
        /** @type {(() => void)[]} */
        const armed = [];
        const api = await graphicsModule.create({
            screen: { width: 8, height: 4, bitsPerPixel: 32 },
            now: ()=>0,
            /** @param {() => void} tick */
            schedule: tick=>armed.push(tick),
        }, host);
        const gdi = api.gdiDrawing();
        const bitmap = { width: 8, height: 4, bitCount: 32 };
        // The dialog's pixels, as the window manager painted them.
        const face = gdi.surfaceFor({ kind: 'window', window: 0x20, bounds: dialog.rect }, bitmap);
        assert.ok(face);
        for (let y = 0; y < 2; y++)
        {
            for (let x = 0; x < 3; x++)
            {
                face.write(x, y, 0x00c0c0c0);
            }
        }
        // A 16-bit primary of the screen's size, solid red.
        const primary = { buffer: 0x6000, width: 8, height: 4, pitch: 16, bitCount: 16,
            palette: null };
        for (let at = 0; at < 8 * 4; at++)
        {
            ram[0x6000 + at * 2] = 0x00;
            ram[0x6000 + at * 2 + 1] = 0xf8;
        }
        const shown = ()=>{
            const metrics = /** @type {any} */ (graphicsModule.diagnostics().metrics);
            return metrics.presenter;
        };
        /** @param {any} surface @param {number} window @param {boolean} exclusive */
        const seamPresent = (surface, window, exclusive)=>{
            whole.length = 0;
            api.present(surface, window, exclusive);
            armed.splice(0).forEach(tick=>tick());
            assert.deepEqual(whole, [], 'no picture asked for whole');
        };

        seamPresent(primary, 0x10, false);
        assert.notEqual(shown().lastBuffer, 0x6000, 'the screen was shown, not the primary');
        let composed = gdi.desktop();
        assert.equal(composed?.read(0, 0), 0x00ff0000, 'the primary in its window');
        assert.equal(composed?.read(7, 3), 0x00ff0000);
        assert.equal(composed?.read(2, 1), 0x00c0c0c0, 'the dialog stayed on top');
        assert.equal(composed?.read(4, 2), 0x00c0c0c0);
        assert.equal(composed?.read(5, 2), 0x00ff0000, 'right up to its edge');

        // A windowed primary is the part of the screen its window's client covers.
        windows = [{ ...game, client: { left: 1, top: 1, right: 4, bottom: 3 } }];
        tops.pop();
        const under = gdi.surfaceFor({ kind: 'window', window: 0x10, bounds: screen }, bitmap);
        under?.write(0, 0, 0x00000000);
        seamPresent(primary, 0, false);
        composed = gdi.desktop();
        assert.equal(composed?.read(0, 0), 0x00000000,
            'outside the client area: the window\'s own');
        assert.equal(composed?.read(1, 1), 0x00ff0000, 'inside: the primary');

        // Exclusive mode is the screen whatever the window's client area, and a
        // hidden dialog covers nothing.
        windows = [{ ...game, client: { left: 1, top: 1, right: 4, bottom: 3 } },
            { ...dialog, visible: false }];
        seamPresent(primary, 0x10, true);
        assert.equal(shown().lastBuffer, 0x6000, 'shown as it is');

        // The last flip came while a shown window was over it: the screen is
        // composed, the picture under the window. The window then hides and a
        // paint pass follows: the screen is the flip again.
        windows = [game, { ...dialog, parent: null }];
        tops.push({ hwnd: 0x20, rect: dialog.rect, shown: true });
        seamPresent(primary, 0x10, true);
        assert.notEqual(shown().lastBuffer, 0x6000, 'the dialog over the flip');
        windows = [game, { ...dialog, visible: false }];
        gdi.presentDesktop();
        assert.equal(shown().lastBuffer, 0x6000, 'the flip, without the hidden dialog');
        await graphicsModule.dispose();
    });
}

test('a window\'s surface survives guest memory growing under it', async()=>{
    // A view of guest memory is a view of one buffer, and growing
    // the memory replaces the buffer: every view of the old one empties. The
    // pixels are still at the same guest address, so the surface takes its
    // view again rather than drawing into nothing from then on.
    const memory = new WebAssembly.Memory({ initial: 1 });
    let ram = new Uint8Array(memory.buffer);
    const tops = [{ hwnd: 0x10, rect: { left: 0, top: 0, right: 8, bottom: 4 }, shown: true }];
    const host = await composingHost(ram, tops);
    const lent = host.requireApi('memory');
    lent.window = lent.contiguous = (/** @type {number} */ at, /** @type {number} */ n)=>
        ram.subarray(at, at + n);
    const api = await graphicsModule.create(
        { screen: { width: 8, height: 4, bitsPerPixel: 32 } }, host);
    const gdi = api.gdiDrawing();
    const bitmap = { width: 8, height: 4, bitCount: 32 };
    const first = gdi.surfaceFor({ kind: 'window', window: 0x10, bounds: tops[0].rect }, bitmap);
    first?.write(1, 1, 0x00ff0000);

    // Growing carries the contents over and leaves every old view empty.
    const stale = ram;
    memory.grow(1);
    ram = new Uint8Array(memory.buffer);
    assert.equal(stale.length, 0, 'the old view emptied');
    assert.equal(first?.bytes.length, 0, 'and so does a context\'s, which takes another');
    const again = gdi.surfaceFor({ kind: 'window', window: 0x10, bounds: tops[0].rect }, bitmap);
    assert.ok(again);
    assert.equal(again.read(1, 1), 0x00ff0000, 'the pixel is where it was');
    again.write(2, 1, 0x0000ff00);
    gdi.presentDesktop({ window: 0x10 });
    assert.equal(gdi.desktop()?.read(2, 1), 0x0000ff00, 'and a new one is seen on the screen');
    await graphicsModule.dispose();
});

test('dispose releases this machine\'s backend and leaves the run\'s presenter untouched',
    async()=>{
        // The presenter is a service of the run: a process replacement hands
        // the same one to the next machine. So a machine's dispose takes its
        // backend with it and the canvas, its format and the texture the
        // primary is copied into stay exactly as they were.
        const gpu = createFakeDevice();
        const ram = new Uint8Array(0x10000);
        const presenter = createPresenter({
            scratches: testScratch,
            device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
            now: ()=>0,
        });
        const device = {
            device: gpu.device,
            queue: gpu.queue,
            screen: gpu.screen,
            canvas: gpu.canvas,
            presentTo: (/** @type {any} */ frame)=>presenter.show(frame),
        };
        const host = await hostWith({
            readBytes: (/** @type {number} */ at, /** @type {number} */ n)=>ram.slice(at, at + n),
            writeBytes: ()=>{},
            window: (/** @type {number} */ at, /** @type {number} */ n)=>ram.subarray(at, at + n),
            contiguous: (/** @type {number} */ at, /** @type {number} */ n)=>ram.subarray(at, at + n),
        });
        const api = await graphicsModule.create({ presenter, device }, host);
        assert.equal(presenter.diagnostics().disposed, false);

        api.present({ buffer: 0, width: 1, height: 1, pitch: 4, bitCount: 32, palette: null });
        // The presenter coalesces onto a microtask; let it flush and build the
        // backend, which is what the machine's dispose has to release.
        await new Promise(resolve=>setImmediate(resolve));
        const before = /** @type {any} */ (graphicsModule.diagnostics()).whole();
        assert.ok(before.backend, 'the machine built its backend');
        assert.ok(presenter.diagnostics().presents >= 1, 'the frame went through the presenter');

        await graphicsModule.dispose();
        const after = /** @type {any} */ (graphicsModule.diagnostics().metrics);
        assert.equal(after.backend, null, 'the backend went with the machine');
        assert.equal(presenter.diagnostics().disposed, false,
            'and the run\'s presenter was not the machine\'s to dispose');
        assert.ok(presenter.diagnostics().presents >= 1, 'its counters are untouched');
    });

test('a child\'s machine that goes leaves its parent drawing from its own memory', async()=>{
    // A child started beside its parent is a second machine on the run's
    // presenter, and it goes while the parent stands. What the parent
    // presents afterwards is read from the parent's address space and shown
    // through the parent's backend; the child's went with the child.
    const gpu = createFakeDevice();
    const presenter = createPresenter({
        scratches: testScratch,
        device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
        now: ()=>0,
    });
    const device = {
        device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
        presentTo: (/** @type {any} */ frame)=>presenter.show(frame),
    };
    /** @param {Uint8Array} ram */
    const memoryOf = ram=>({
        readBytes: (/** @type {number} */ at, /** @type {number} */ n)=>ram.slice(at, at + n),
        writeBytes: ()=>{},
        window: (/** @type {number} */ at, /** @type {number} */ n)=>ram.subarray(at, at + n),
        contiguous: (/** @type {number} */ at, /** @type {number} */ n)=>ram.subarray(at, at + n),
    });
    const parentRam = new Uint8Array(0x100);
    parentRam.set([0x56, 0x34, 0x12, 0xff]);
    const childRam = new Uint8Array(0x100);
    childRam.set([0x11, 0x22, 0x33, 0xff]);
    const pixel = { buffer: 0, width: 1, height: 1, pitch: 4, bitCount: 32, palette: null };
    const settled = ()=>new Promise(resolve=>setImmediate(resolve));

    const parent = await graphicsModule.create({ presenter, device },
        await hostWith(memoryOf(parentRam)));
    const child = await graphicsModule.create({ presenter, device },
        await hostWith(memoryOf(childRam)));
    child.present(pixel);
    await settled();
    assert.deepEqual([...gpu.of('writeTexture').at(-1).bytes], [0x11, 0x22, 0x33, 0xff],
        'the child showed its own frame');

    // The child's lifetime ends; the most recently created instance is its.
    await graphicsModule.dispose();
    parent.present(pixel);
    await settled();

    assert.deepEqual([...gpu.of('writeTexture').at(-1).bytes], [0x56, 0x34, 0x12, 0xff],
        'the parent\'s frame came from the parent\'s memory');
    assert.deepEqual(presenter.diagnostics().failures, []);
    assert.equal(presenter.diagnostics().shown, 2);
});

test('a second instance in one realm does not take the first one\'s backend', async()=>{
    // A process replacement runs `create()` again in the same realm, and the
    // plan for two machines in one worker needs two live at once. The backend
    // belongs to the machine that asked for it, so a second create() cannot
    // hand the first one's GPU to an api that was never given a device.
    const gpu = {
        device: {
            createBuffer: ()=>({ destroy(){} }),
            createTexture: ()=>({ destroy(){} }),
            createBindGroupLayout: ()=>({}),
            createCommandEncoder: ()=>({ finish: ()=>({}) }),
        },
        queue: { submit(){}, writeBuffer(){} },
        presentTo: ()=>{},
    };
    const first = await graphicsModule.create({ device: gpu }, await hostWith(fakeMemory()));
    const second = await graphicsModule.create({}, await hostWith(fakeMemory()));

    assert.ok(first.backend(), 'the first builds its own backend');
    assert.throws(()=>second.backend(), /no GPU device/,
        'and the second, which has none, still says so');

    await graphicsModule.dispose();
});

test('a disposed machine answers as a build with graphics disabled', async()=>{
    // A host call that was in flight when the machine was disposed retires
    // afterwards and reaches this layer. A build with `graphics: null` is the
    // stub, and a disposed machine is the same absence: every method refuses
    // the way the stub does rather than dereferencing what disposal took away.
    const api = await graphicsModule.create({}, await hostWith(fakeMemory()));

    await graphicsModule.dispose();

    for (const name of ['backend', 'available', 'adapter', 'present', 'screen',
        'create', 'apis', 'libraries', 'opengl', 'gdiDrawing'])
    {
        assert.throws(()=>api[name](), (/** @type {any} */ error)=>
            error.code === 'NOT_IMPLEMENTED', `graphics.${name} refuses`);
    }
    assert.equal(graphicsModule.diagnostics().status, 'created');
});

test('diagnostics answers for the live instance', async()=>{
    await graphicsModule.create({ run: testRun }, await hostWith(fakeMemory()));
    const second = await graphicsModule.create({ run: testRun }, await hostWith(fakeMemory()));
    second.create('ddraw');

    const diagnostics = graphicsModule.diagnostics();
    assert.equal(diagnostics.status, 'ready');
    assert.deepEqual(diagnostics.metrics?.created, ['ddraw'],
        'the live instance is the one whose request is reported');
    await graphicsModule.dispose();
});

test('the display\'s gamma ramp is the run\'s: a device\'s goes with the machine, GDI\'s stays',
    async()=>{
        const gpu = createFakeDevice();
        const gpuDevice = /** @type {any} */ (gpu.device);
        gpuDevice.features = new Set();
        gpuDevice.createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler',
            descriptor });
        const presenter = createPresenter({
            scratches: testScratch,
            device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
            now: ()=>0,
        });
        const device = {
            device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
            presentTo: (/** @type {any} */ frame)=>presenter.show(frame),
        };
        const memory = await ramMemory();
        const api = await graphicsModule.create({ presenter, device, ...memory.given },
            await hostWith(memory));
        await bringDirect3D(api);
        /** @param {(index: number) => number} entry */
        const rampOf = entry=>{
            const channel = Uint16Array.from({ length: 256 }, (_, index)=>entry(index));
            return { red: channel, green: channel.slice(), blue: channel.slice() };
        };
        const dim = rampOf(index=>(index >> 1) * 257);
        const inverted = rampOf(index=>(255 - index) * 257);

        const gdi = api.gdiDrawing();
        assert.equal(gdi.displayGamma(), null, 'none set: the caller answers the identity');
        gdi.setDisplayGamma(dim);
        assert.deepEqual([...(presenter.gammaRamp()?.green ?? [])], [...dim.green]);

        const d3d9 = api.create('d3d9');
        assert.equal(d3d9.caps.fullscreenGamma, true, 'the presenter draws through a ramp');
        /** @type {{ device?: any }} */
        const out = {};
        assert.equal(d3d9.CreateDevice({
            swapEffect: 1, backBufferCount: 1, backBufferWidth: 4, backBufferHeight: 4,
            backBufferFormat: D3DFMT.X8R8G8B8, windowed: false,
        }, out), D3D_OK);
        out.device.SetGammaRamp(inverted);
        assert.deepEqual([...(gdi.displayGamma()?.red ?? [])], [...inverted.red],
            'the device\'s ramp is the display\'s while it is full-screen');

        await graphicsModule.dispose();
        assert.deepEqual([...(presenter.gammaRamp()?.red ?? [])], [...dim.red],
            'the machine\'s device went with it, and the display keeps its own ramp');

        const headless = await graphicsModule.create({}, await hostWith(fakeMemory()));
        assert.equal(headless.create('d3d9').caps.fullscreenGamma, false,
            'without a canvas no ramp is shown, and none is claimed');
        await graphicsModule.dispose();
    });

test('in exclusive mode a control inside the program window is over the primary', ()=>{
    // A name typed into an edit box over a full-screen picture: GDI paints the
    // screen itself, so the box shows; counted under the picture it stayed black.
    const screen = { left: 0, top: 0, right: 640, bottom: 480 };
    const game = { hwnd: '0x10', rect: screen, client: screen, visible: true, parent: null };
    const edit = { hwnd: '0x11', rect: { left: 100, top: 100, right: 300, bottom: 120 },
        client: { left: 100, top: 100, right: 300, bottom: 120 }, visible: true,
        child: true, parent: '0x10' };
    const area = (/** @type {any[]} */ rects)=>rects.reduce(
        (sum, r)=>sum + (r.right - r.left) * (r.bottom - r.top), 0);
    assert.equal(area(uncoveredRegion([game, edit], 0x10, true, screen) ?? []),
        640 * 480 - 200 * 20);
    assert.equal(area(uncoveredRegion([game, edit], 0x10, false, screen) ?? []), 640 * 480,
        'windowed, the child is inside the picture as before');
});

test('a hidden cooperative window leaves the picture to the program\'s topmost shown window', ()=>{
    // A launcher sets the cooperative level on its menu dialog, hides it and
    // runs the game in a full-screen window of its own: the flips are the
    // screen. Counted from the hidden dialog, the game's window was over the
    // whole picture and the screen kept the menu.
    const screen = { left: 0, top: 0, right: 640, bottom: 480 };
    const dialog = { hwnd: '0x16', rect: screen, client: screen, visible: false, parent: null };
    const button = { hwnd: '0x1a', rect: { left: 70, top: 180, right: 226, bottom: 206 },
        client: { left: 70, top: 180, right: 226, bottom: 206 }, visible: true,
        child: true, parent: '0x16' };
    const game = { hwnd: '0x8e', rect: screen, client: screen, visible: true, parent: null };
    assert.deepEqual(uncoveredRegion([dialog, button, game], 0x16, true, screen), [screen]);
    const shownDialog = { ...dialog, visible: true };
    assert.deepEqual(uncoveredRegion([shownDialog, button, game], 0x16, true, screen), [],
        'a shown cooperative window under the game window is covered as before');
});

test('a swap chain\'s window that has the screen shows its frame with the windows over it laid'
    + ' over it, not its own surface', ()=>{
    // A box over a DXGI picture that had the screen stood on the window's own
    // surface, black, where the frame was; full screen, it was not seen at all.
    const size = { width: 1280, height: 720 };
    const whole = { left: 0, top: 0, right: 1280, bottom: 720 };
    const game = { hwnd: '0x36', rect: whole, client: whole, visible: true, parent: null };
    const box = { hwnd: '0x50', rect: { left: 100, top: 100, right: 300, bottom: 200 },
        client: { left: 103, top: 122, right: 297, bottom: 197 }, visible: true, parent: null };
    for (const fullscreen of [false, true])
    {
        const into = { window: 0x36, fullscreen };
        assert.equal(swapChainShows([game], into, size), 'frame', 'nothing over it');
        assert.equal(swapChainShows([game, box], into, size), 'veil', 'a box over it');
        assert.equal(swapChainShows([box, game], into, size), 'frame', 'a box under it');
        assert.equal(swapChainShows([{ ...game, visible: false }, box], into, size), 'desktop',
            'its window hidden');
    }
    // A windowed one smaller than the screen: the desktop, its ceiling.
    const small = { ...game, client: { left: 100, top: 100, right: 900, bottom: 600 } };
    assert.equal(swapChainShows([small], { window: 0x36, fullscreen: false }, size), 'frame');
    assert.equal(swapChainShows([small, box], { window: 0x36, fullscreen: false }, size),
        'desktop');
});

test('a device\'s window holds the screen only while it is shown, it and what it is inside',
    ()=>{
        // A WinForms title's device is made on its form before the form shows;
        // the box it then put up was laid over a frame never drawn.
        const whole = { left: 0, top: 0, right: 640, bottom: 480 };
        const form = { hwnd: '0x40', rect: whole, client: whole, visible: false, parent: null };
        const panel = { hwnd: '0x44', rect: whole, client: whole, visible: true, child: true,
            parent: '0x40' };
        assert.equal(windowShown([form, panel], 0x40), false, 'a hidden form');
        assert.equal(windowShown([form, panel], 0x44), false, 'a shown child of a hidden form');
        assert.equal(windowShown([{ ...form, visible: true }, panel], 0x44), true);
        assert.equal(windowShown([form], 0x99), false, 'no such window');
    });

test('a device\'s window is the picture while nothing over it reaches its client', ()=>{
    // 3DMark 11's demo presents a windowed swap chain into a window the size
    // of the screen; the desktop composed at each paint put the window's own
    // surface, black, over every frame but the moment after a present.
    const size = { width: 1280, height: 720 };
    const whole = { left: 0, top: 0, right: 1280, bottom: 720 };
    const gui = { hwnd: '0x32', rect: { left: -32000, top: -32000, right: -31130, bottom: -31458 },
        client: { left: -31997, top: -31978, right: -31997, bottom: -31978 }, visible: true,
        parent: null };
    const demo = { hwnd: '0x36', rect: whole, client: whole, visible: true, parent: null };
    assert.equal(clientUncovered([gui, demo], 0x36, size), true);
    assert.equal(clientUncovered([demo, gui], 0x36, size), true,
        'a minimised window over it is off the screen');
    const dialog = { hwnd: '0x50', rect: { left: 100, top: 100, right: 300, bottom: 200 },
        client: { left: 103, top: 122, right: 297, bottom: 197 }, visible: true, parent: null };
    assert.equal(clientUncovered([demo, dialog], 0x36, size), false, 'a window over it shows');
    assert.equal(clientUncovered([dialog, demo], 0x36, size), true, 'one under it does not');
    assert.equal(clientUncovered([gui, { ...demo, visible: false }], 0x36, size), false);
    // A windowed game smaller than the screen: its window repainting its frame
    // at a click composed the desktop over the frame, its own surface white.
    const small = { ...demo, client: { left: 100, top: 100, right: 900, bottom: 600 } };
    assert.equal(clientUncovered([gui, small], 0x36, size), true,
        'a window smaller than the screen, nothing over it');
    assert.equal(clientUncovered([small, dialog], 0x36, size), false, 'a window over its client');
    const aside = { ...dialog, rect: { left: 950, top: 100, right: 1200, bottom: 200 } };
    assert.equal(clientUncovered([small, aside], 0x36, size), true,
        'one over the desktop beside it is not over the picture');
    assert.equal(clientUncovered([gui, demo], 0x99, size), false, 'no such window');
    const pane = { hwnd: '0x40', rect: whole, client: whole, visible: true, child: true,
        parent: '0x36' };
    assert.equal(clientUncovered([gui, demo, pane], 0x40, size), true,
        'a child window filling it, its top-level window topmost');
});

test('the list the window manager hands out until a window changes is looked through once, and the'
    + ' next one anew', async()=>{
    const size = { width: 1280, height: 720 };
    const whole = Object.freeze({ left: 0, top: 0, right: 1280, bottom: 720 });
    const windowOf = (/** @type {number} */ hwnd, visible = true)=>Object.freeze({
        hwnd: `0x${hwnd.toString(16)}`, rect: whole, client: whole, visible, parent: null });
    const list = Object.freeze([1, 2, 3, 4, 5, 6].map(hwnd=>windowOf(hwnd)));
    const ask = (/** @type {any} */ windows)=>clientUncovered(windows, 6, size);
    assert.equal(ask(list), true);
    assert.equal(ask(Object.freeze([...list, windowOf(7)])), false);
    assert.equal(ask(Object.freeze([...list, windowOf(7, false)])), true);
    assert.equal(ask(list), true);
    // One that can change is looked through each time.
    const open = [...list];
    assert.equal(ask(open), true);
    open.push(windowOf(8));
    assert.equal(ask(open), false);
    const bytes = await bytesPerCall(()=>ask(list));
    assert.ok(bytes < 200, `${bytes.toFixed(0)} bytes a call, 200 at most`);
});

test('the windows over a window that has the screen are the shown top-levels above it', ()=>{
    const screen = { left: 0, top: 0, right: 640, bottom: 480 };
    const under = { hwnd: '0x9', rect: screen, client: screen, visible: true, parent: null };
    const game = { hwnd: '0x10', rect: screen, client: screen, visible: true, parent: null };
    const button = { hwnd: '0x11', rect: { left: 10, top: 10, right: 50, bottom: 30 },
        client: { left: 10, top: 10, right: 50, bottom: 30 }, visible: true, child: true,
        parent: '0x10' };
    const box = { hwnd: '0x12', rect: { left: 500, top: 400, right: 800, bottom: 520 },
        client: { left: 500, top: 400, right: 800, bottom: 520 }, visible: true, parent: null };
    const hidden = { ...box, hwnd: '0x13', visible: false };
    assert.deepEqual(windowsAbove([under, game, button, box, hidden], 0x10, screen),
        [{ left: 500, top: 400, right: 640, bottom: 480 }],
        'the box, on the screen; not the one under, the child inside, the hidden one');
    assert.deepEqual(windowsAbove([under, game, button, box], 0x11, screen).length, 1,
        'a child stands for its top-level window');
    assert.deepEqual(windowsAbove([game, box], 0x77, screen), [], 'a window not listed');
});
