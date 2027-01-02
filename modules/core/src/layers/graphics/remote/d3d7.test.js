/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { createDirect3D7 } from '../d3d7/device.js';
import { processorFor } from '../d3d7/process.js';
import { sevenServices } from '../d3d9-core/live/seven.mjs';
import { createHere } from '../d3d9-core/live/twin.fixture.mjs';
import { D3D7_COMMANDS } from '../d3d7/commands.js';
import { D3DRENDERSTATE, D3D_OK, DEVICE_IDS } from '../d3d7/constants.js';
import { D3DCLEAR, D3DPT, D3DTA, D3DTOP, D3DTSS } from '../d3d8/constants.js';
import { createDirectDraw } from '../ddraw/objects.js';
import {
    DDCKEY_SRCBLT, DDPF_ALPHAPIXELS, DDPF_RGB, DDSCAPS_3DDEVICE, DDSCAPS_COMPLEX, DDSCAPS_MIPMAP,
    DDSCAPS_OFFSCREENPLAIN, DDSCAPS_SYSTEMMEMORY, DDSCAPS_TEXTURE, DDSCAPS_ZBUFFER, DDSCL_NORMAL,
    DDSD_CAPS, DDSD_HEIGHT, DDSD_LPSURFACE, DDSD_MIPMAPCOUNT, DDSD_PITCH, DDSD_PIXELFORMAT,
    DDSD_WIDTH, DDSD_ZBUFFERBITDEPTH, DDERR_INVALIDPIXELFORMAT,
} from '../ddraw/constants.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { FVF } from '../webgpu/internal/vertexformat.js';
import { playedAtOnce } from './direct3d.js';
import { playedDirect3D7, recordedDirect3D7 } from './d3d7.js';
import { sharedGuest } from './lending.fixture.js';
import { bytesMadeIn } from '../opengl/allocation-by-file.fixture.js';

/**
 * The program's memory as a test writes and reads it: a store waits on the holds
 * over it first, as the program's does.
 *
 * @param {Awaited<ReturnType<typeof sharedGuest>>} shared
 */
const programRam = shared=>({
    /** @param {ArrayLike<number>} values @param {number} at */
    set(values, at){
        shared.writing(at, values.length);
        shared.ram.set(values, at);
    },
    /** @param {number} value @param {number} from @param {number} to */
    fill(value, from, to){
        shared.writing(from, to - from);
        shared.ram.fill(value, from, to);
    },
    /** @param {number} from @param {number} to */
    slice: (from, to)=>shared.ram.slice(from, to),
});

const FVF_TL = FVF.XYZRHW | FVF.DIFFUSE;
const FVF_TL_TEX = FVF_TL | (1 << FVF.TEXCOUNT_SHIFT);
const ARGB32 = Object.freeze({
    size: 0x20, flags: DDPF_RGB | DDPF_ALPHAPIXELS, fourCC: 0, bitCount: 32,
    redMask: 0xff0000, greenMask: 0xff00, blueMask: 0xff, alphaMask: 0xff000000,
});

/**
 * A value as the GPU was asked it, comparable across two runs.
 *
 * @param {any} value @param {number} [depth]
 * @returns {any}
 */
function plain(value, depth = 0){
    if (value === null || typeof value !== 'object')
    {
        return value;
    }
    if (ArrayBuffer.isView(value))
    {
        return [...new Uint8Array(value.buffer, value.byteOffset, value.byteLength)].join(',');
    }
    if (typeof value.id === 'string' && typeof value.kind === 'string' && depth > 0)
    {
        return value.id;
    }
    if (depth > 6)
    {
        return '...';
    }
    if (Array.isArray(value))
    {
        return value.map(item=>plain(item, depth + 1));
    }
    /** @type {Record<string, any>} */
    const out = {};
    for (const key of Object.keys(value).sort())
    {
        if (typeof value[key] !== 'function')
        {
            out[key] = plain(value[key], depth + 1);
        }
    }
    return out;
}

/** Pre-transformed corners: x, y, z, rhw, colour, and a coordinate pair if asked. */
function corners(/** @type {number[][]} */ points, /** @type {boolean} */ textured){
    const stride = textured ? 28 : 20;
    const view = new DataView(new ArrayBuffer(stride * points.length));
    points.forEach(([x, y, u, v], index)=>{
        const at = index * stride;
        view.setFloat32(at, x, true);
        view.setFloat32(at + 4, y, true);
        view.setFloat32(at + 8, 0.5, true);
        view.setFloat32(at + 12, 1, true);
        view.setUint32(at + 16, 0xff102030 + index, true);
        if (textured)
        {
            view.setFloat32(at + 20, u, true);
            view.setFloat32(at + 24, v, true);
        }
    });
    return new Uint8Array(view.buffer);
}

/**
 * Three frames through a Direct3D 7 device on a target with a depth buffer
 * attached, and every call they asked of the GPU: a mip-mapped texture and a
 * colour-keyed one, each written again between frames; vertices by pointer,
 * in a vertex buffer rewritten every frame, and indexed through a pointer; a
 * DirectDraw depth fill; the target read back and written by the program;
 * the target's pixels traded with another surface's, as a flip trades them.
 * With `ring`, every call the command ring carries goes as its records, a
 * run of them between two calls that are not, as a program's routines write
 * them and the host plays them.
 *
 * @param {(ddraw: any, services: any, shared: any) => any} make
 * @param {boolean} [ring]
 * @param {unknown[] | null} [queued]  every frame the device counts, as a graphics worker
 *     counts them (`frameQueued`)
 * @param {boolean} [legacy]  the device as an interface before Direct3D 7 asks for it
 */
async function framesThrough(make, ring = false, queued = null, legacy = false){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
        now: ()=>0 });
    const shared = await sharedGuest({ ramBytes: 1 << 20 });
    const ram = programRam(shared);
    let next = 0x10000;
    const root = createDirectDraw({ version: 7, screenWidth: 16, screenHeight: 16,
        allocate: bytes=>{
            const at = next;
            next += bytes + 0xfff & ~0xfff;
            return at;
        } });
    root.setCooperativeLevel(0x00010044, DDSCL_NORMAL);
    /** @type {Map<number, () => unknown>} */
    const claims = new Map();
    /** @type {string[]} */
    const refused = [];
    const d3d = make(root, { ...deviceRooms(),
        gpuDevice: Object.assign(gpu.device, { queue: gpu.queue }),
        backend,
        guest: shared.guest,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler',
            id: `sampler-${JSON.stringify(descriptor)}`, descriptor }),
        presenter: {
            claim: (/** @type {number} */ buffer, /** @type {() => unknown} */ show)=>
                claims.set(buffer, show),
            release: (/** @type {number} */ buffer)=>claims.delete(buffer),
        },
        divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
            refused.push(`${api}: ${detail}`),
        frames: queued ? { recorded: ()=>queued.push(null), dropped: ()=>{}, held: ()=>null,
            submitted: (/** @type {number} */ ticket)=>{
                queued[ticket - 1] = 'on the queue';
            } } : undefined,
    }, shared);
    /** The textures the GPU was asked for and let go of. */
    const textures = { made: 0, gone: 0 };
    const countTextures = ()=>{
        textures.made += gpu.of('createTexture').length;
        textures.gone += gpu.of('destroyTexture').length;
    };
    /** @param {any} request */
    const made = request=>{
        const result = root.createSurface(request);
        assert.equal(result.hr, D3D_OK);
        return /** @type {any} */ (result.surface);
    };
    const target = made({ flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT,
        caps: DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN, width: 8, height: 8 });
    const spare = made({ flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT,
        caps: DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN, width: 8, height: 8 });
    const depth = made({ flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_ZBUFFERBITDEPTH,
        caps: DDSCAPS_ZBUFFER, width: 8, height: 8, zBufferBitDepth: 16 });
    assert.equal(target.addAttachedSurface(depth), D3D_OK);
    const mipped = made({
        flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT | DDSD_MIPMAPCOUNT,
        caps: DDSCAPS_TEXTURE | DDSCAPS_COMPLEX | DDSCAPS_MIPMAP,
        width: 4, height: 4, mipMapCount: 3, pixelFormat: ARGB32,
    });
    const levels = [mipped, mipped.mipNext, mipped.mipNext.mipNext];
    levels.forEach((level, index)=>{
        ram.fill(index + 1, level.buffer, level.buffer + level.pitch * level.height);
    });
    const keyed = made({ flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT,
        caps: DDSCAPS_TEXTURE | DDSCAPS_OFFSCREENPLAIN, width: 2, height: 2,
        pixelFormat: ARGB32 });
    ram.fill(0x7f, keyed.buffer, keyed.buffer + 16);
    assert.equal(keyed.setColorKey(DDCKEY_SRCBLT, { low: 0x7f7f7f7f, high: 0x7f7f7f7f }), D3D_OK);

    // Drawn into and sampled in one frame, its top and its second level.
    const drawn = made({ flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT
        | DDSD_MIPMAPCOUNT, caps: DDSCAPS_TEXTURE | DDSCAPS_MIPMAP | DDSCAPS_COMPLEX
        | DDSCAPS_3DDEVICE, width: 4, height: 4, mipMapCount: 2, pixelFormat: ARGB32 });
    ram.fill(0x55, drawn.buffer, drawn.buffer + drawn.pitch * 4);

    const created = d3d.createDevice(DEVICE_IDS.TNLHAL, target, { legacy });
    assert.equal(created.hr, D3D_OK);
    const device = created.device;
    const vb = d3d.createVertexBuffer({ caps: 0, fvf: FVF_TL, numVertices: 4 });
    assert.equal(vb.hr, D3D_OK);
    const indices = 0x80000;
    const ok = (/** @type {number} */ hr)=>assert.equal(hr, D3D_OK);
    /** @type {Uint8Array[]} */
    let records = [];
    /** @type {any[]} */
    let objects = [];
    /** The records written since the last call that is not one, made as one run. */
    const flush = ()=>{
        if (records.length === 0)
        {
            return;
        }
        const run = new Uint8Array(records.reduce((sum, record)=>sum + record.length, 0));
        let at = 0;
        for (const record of records)
        {
            run.set(record, at);
            at += record.length;
        }
        assert.equal(device.commands(run, objects), records.length);
        records = [];
        objects = [];
    };
    /**
     * A call as its record: the arguments, an object's as a pointer, and the
     * copy of what the pointer argument points at.
     *
     * @param {string} name @param {number[]} args @param {any[]} [named]
     * @param {Uint8Array} [copy]
     */
    const ringed = (name, args, named = [], copy = new Uint8Array(0))=>{
        const length = 8 + 4 * args.length + ((copy.length + 3) & ~3);
        const record = new Uint8Array(length);
        const view = new DataView(record.buffer);
        view.setUint32(0, D3D7_COMMANDS.commandSlot(name), true);
        view.setUint32(4, length, true);
        args.forEach((arg, index)=>view.setUint32(8 + 4 * index, arg >>> 0, true));
        record.set(copy, 8 + 4 * args.length);
        records.push(record);
        objects.push(...named);
        return D3D_OK;
    };
    const ONE = 0x3f800000;
    const NONE = { r: 0, g: 0, b: 0, a: 0 };
    const WHITE = { r: 1, g: 1, b: 1, a: 1 };
    ok(device.SetLight(0, { Type: 3, Diffuse: WHITE, Specular: NONE, Ambient: NONE,
        Position: { x: 0, y: 0, z: 0 }, Direction: { x: 0, y: 0.6, z: 0.8 }, Range: 0, Falloff: 0,
        Attenuation0: 0, Attenuation1: 0, Attenuation2: 0, Theta: 0, Phi: 0 }));
    ok(device.LightEnable(0, true));
    ok(device.SetTransform(1, [1, 0, 0, 0, 0, 4, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1]));
    const LIT = new Uint8Array(Float32Array.from([0, 0, 0, 0, 0, -1, 1, 0, 0, 0, 0, -1,
        0, 1, 0, 0, 0, -1]).buffer);
    ok(device.SetTextureStageState(0, D3DTSS.COLOROP, D3DTOP.MODULATE));
    ok(device.SetTextureStageState(0, D3DTSS.COLORARG1, D3DTA.TEXTURE));

    /** @type {string[]} */
    const frames = [];
    let depthRead = new Uint8Array(0);
    /** The whole target as a lock had it: as drawn, then as written and drawn over in part.
     * @type {Uint8Array[]} */
    const colours = [];
    for (let frame = 0; frame < 3; frame++)
    {
        const strip = corners([[0, 0, 0, 0], [8, 0, 1, 0], [0, 8, 0, 1], [8, 8, 1, 1]], true);
        if (ring)
        {
            ringed('BeginScene', []);
            ringed('Clear', [0, 0, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER, 0xff000000 + frame, ONE, 0]);
            ringed('SetTexture', [0, 1], [mipped]);
            ringed('DrawPrimitive', [D3DPT.TRIANGLESTRIP, FVF_TL_TEX, 1, 4, 0], [], strip);
            ringed('SetTexture', [0, 1], [keyed]);
            ringed('SetRenderState', [D3DRENDERSTATE.COLORKEYENABLE, frame & 1]);
            flush();
        }
        else
        {
            ok(device.BeginScene());
            ok(device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER, 0xff000000 + frame, 1,
                0));
            ok(device.SetTexture(0, mipped));
            ok(device.DrawPrimitive(D3DPT.TRIANGLESTRIP, FVF_TL_TEX, strip, 4));
            ok(device.SetTexture(0, keyed));
            ok(device.SetRenderState(D3DRENDERSTATE.COLORKEYENABLE, frame & 1));
        }
        /** @type {{ data?: number }} */
        const lock = {};
        ok(vb.buffer.Lock(0, lock));
        ram.set(corners([[frame, 0], [8, frame], [0, 8], [8, 8]], false),
            /** @type {number} */ (lock.data));
        ok(vb.buffer.Unlock());
        const order = new Uint8Array(Uint16Array.from([0, 1, 2, 2, 1, frame % 4]).buffer);
        ram.set(order, indices);
        if (ring)
        {
            ringed('DrawPrimitiveVB', [D3DPT.TRIANGLESTRIP, 1, 0, 4, 0], [vb.buffer]);
            ringed('DrawIndexedPrimitiveVB', [D3DPT.TRIANGLELIST, 1, 0, 4, 1, 6, 0], [vb.buffer],
                order);
            flush();
        }
        else
        {
            ok(device.DrawPrimitiveVB(D3DPT.TRIANGLESTRIP, vb.buffer, 0, 4));
            ok(device.DrawIndexedPrimitiveVB(D3DPT.TRIANGLELIST, vb.buffer, 0, 4, indices, 6));
        }
        // Part of the buffer, as ProcessVertices writes it, and a draw told
        // the runtime clips it: only that part goes, and the clip with it.
        /** @type {{ data?: number }} */
        const part = {};
        ok(vb.buffer.LockRange(20, 40, 0, part));
        ram.set(corners([[frame + 1, 1], [7, frame + 2]], false), /** @type {number} */ (part.data));
        ok(vb.buffer.Unlock());
        if (ring)
        {
            // What the seam's ProcessVertices tells the buffer, which its
            // draws read until it is told again: this one alone, as above.
            ok(vb.buffer.ClipCodes((frame & 1) !== 0));
            ringed('DrawPrimitiveVB', [D3DPT.TRIANGLESTRIP, 1, 0, 4, 0], [vb.buffer]);
            flush();
            ok(vb.buffer.ClipCodes(false));
        }
        else
        {
            ok(device.DrawPrimitiveVB(D3DPT.TRIANGLESTRIP, vb.buffer, 0, 4, frame & 1));
        }
        ok(device.SetTexture(0, null));
        for (const level of [drawn, drawn.mipNext])
        {
            ok(device.SetRenderTarget(level));
            ok(device.Clear(0, null, D3DCLEAR.TARGET, 0xff800000 + frame, 0, 0));
        }
        ok(device.SetRenderTarget(target));
        ok(device.SetTexture(0, drawn));
        ok(device.DrawPrimitive(D3DPT.TRIANGLESTRIP, FVF_TL_TEX, strip, 4));
        // Lit under a world that scales, which an older interface's device takes otherwise.
        ok(device.DrawPrimitive(D3DPT.TRIANGLELIST, FVF.XYZ | FVF.NORMAL, LIT, 3));
        if (frame === 1)
        {
            depth.depthFilled(null, 0x8000);
        }
        // A texture of this frame alone, let go of within it, and another let go of as the
        // target it is, by the call that sets the next.
        const passing = ['texture', 'target'].map(use=>made({
            flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT,
            caps: DDSCAPS_TEXTURE | (use === 'target' ? DDSCAPS_3DDEVICE : 0),
            width: 2, height: 2, pixelFormat: ARGB32 }));
        ok(device.SetTexture(0, passing[0]));
        ok(device.DrawPrimitive(D3DPT.TRIANGLESTRIP, FVF_TL_TEX, strip, 4));
        ok(device.SetTexture(0, null));
        assert.equal(passing[0].release(), 0);
        ok(device.SetRenderTarget(passing[1]));
        ok(device.Clear(0, null, D3DCLEAR.TARGET, 0xff008000 + frame, 0, 0));
        assert.equal(passing[1].release(), 1, 'the device holds its target');
        ok(device.SetRenderTarget(target));
        assert.ok(passing[1].destroyed);
        if (ring)
        {
            ringed('EndScene', []);
            flush();
        }
        else
        {
            ok(device.EndScene());
        }
        await /** @type {() => unknown} */ (claims.get(target.buffer))();
        if (frame === 2)
        {
            // What was drawn before the swap is still shown from its address.
            await /** @type {() => unknown} */ (claims.get(spare.buffer))();
        }
        await device.idle();
        frames.push(JSON.stringify(plain(gpu.calls)));
        countTextures();
        gpu.reset();

        if (frame === 1)
        {
            // The target is read back before the program reads it, and what
            // it writes goes up before the next draw.
            const whole = ()=>ram.slice(target.buffer,
                target.buffer + target.pitch * target.height);
            await target.pixelsCurrent();
            assert.equal(target.lock(null, 0).hr, D3D_OK);
            colours.push(whole());
            ram.fill(0x5a, target.buffer + target.pitch, target.buffer + 2 * target.pitch);
            ram.set([1, 2, 3, 4], target.buffer);
            assert.equal(target.unlock(null), D3D_OK);
            // A part cleared over it has the program's memory old again: what comes back is what
            // the GPU was given of the write.
            ok(device.BeginScene());
            ok(device.Clear(1, [{ x1: 1, y1: 0, x2: 3, y2: 1 }], D3DCLEAR.TARGET, 0xff204060,
                0, 0));
            ok(device.EndScene());
            await target.pixelsCurrent();
            assert.equal(target.lock(null, 0).hr, D3D_OK);
            colours.push(whole());
            assert.equal(target.unlock(null), D3D_OK);
            // So are the depths it tested against, and what it writes there
            // goes up before the next draw tests them.
            await depth.pixelsCurrent();
            assert.equal(depth.lock(null, 0).hr, D3D_OK);
            depthRead = ram.slice(depth.buffer, depth.buffer + depth.pitch * depth.height);
            ram.fill(0x40, depth.buffer, depth.buffer + depth.pitch);
            assert.equal(depth.unlock(null), D3D_OK);
        }
        ram.fill(0x40 + frame, levels[1].buffer, levels[1].buffer + 16);
        assert.equal(levels[1].lock(null).hr, D3D_OK);
        assert.equal(levels[1].unlock(null), D3D_OK);
        assert.equal(keyed.setColorKey(DDCKEY_SRCBLT, { low: frame, high: frame }), D3D_OK);
        if (frame === 1)
        {
            // As a flip does: the two surfaces trade the addresses of their pixels.
            const front = spare.buffer;
            spare.setBuffer(target.buffer);
            target.setBuffer(front);
        }
    }
    ok(device.SetTexture(0, null));
    // What was let go of goes with a present after it.
    await /** @type {() => unknown} */ (claims.get(target.buffer))();
    await device.idle();
    countTextures();
    assert.equal(vb.buffer.release(), 0);
    assert.equal(device.release(), 0);
    assert.deepEqual(refused, [], 'the device took every call');
    return { frames, ram: ram.slice(target.buffer, target.buffer + 8), claims, depthRead,
        colours, textures };
}

/**
 * A recorded Direct3D 7 object whose every call is played at once on its twin, both
 * over the program's memory in a run's memory.
 *
 * @param {any} ddraw @param {any} services
 * @param {Awaited<ReturnType<typeof sharedGuest>>} shared
 */
const loopback = (ddraw, services, shared)=>recordedDirect3D7(ddraw,
    { ...services, holdPages: shared.holdPages },
    playedAtOnce(/** @type {any} */ (playedDirect3D7({ ...deviceRooms(), ...services,
        borrower: shared.borrower, writeBack: shared.raw.setBytes })), shared));

test('only the opted-in recording root requests the small CPU module', async t=>{
    const shared = await sharedGuest({ ramBytes: 1 << 20 });
    const guest = shared.guest;
    const root = createDirectDraw({ version: 7, screenWidth: 16, screenHeight: 16 });
    const services = { ...deviceRooms(), guest, divergence: (api = 'error')=>assert.fail(api) };
    const played = playedDirect3D7({ ...services,
        borrower: shared.borrower, writeBack: shared.raw.setBytes });
    const transport = playedAtOnce(/** @type {any} */ (played), shared);
    const open = (rust = false)=>recordedDirect3D7(root,
        { ...services, rust, holdPages: shared.holdPages }, transport);
    /** @type {any} */
    let done;
    const compiled = new Promise(resolve=>{ done = resolve; });
    const compile = WebAssembly.compile;
    /** @param {Uint8Array<ArrayBuffer>} bytes */
    const compileCPU = bytes=>{
        const answer = compile(bytes);
        done(answer);
        return answer;
    };
    const spy = t.mock.method(WebAssembly, 'compile', compileCPU);
    open();
    assert.equal(processorFor(guest), undefined);
    assert.equal(spy.mock.callCount(), 0);
    open(true);
    const module = await compiled;
    await new Promise(resolve=>setImmediate(resolve));
    const kernel = processorFor(guest);
    assert.ok(kernel);
    open(true);
    assert.equal(processorFor(guest), kernel);
    assert.equal(spy.mock.callCount(), 1);
    assert.ok(WebAssembly.Module.imports(module).every(entry=>entry.module === 'guest'));
    assert.deepEqual(WebAssembly.Module.exports(module).map(e=>e.name).sort(),
        ['execute', 'memory', 'parameters', 'process']);
});

test('Rust plays D3D7 ring draws with both generations of device and the same memory', async()=>{
    for (const legacy of [false, true])
    {
        const js = await framesThrough(loopback, true, null, legacy);
        let draws = 0;
        /** @type {number[]} */
        const uploads = [];
        let normalize = -1;
        const rust = await framesThrough((ddraw, services, shared)=>{
            const options = sevenServices({ ...services, borrower: shared.borrower,
                writeBack: shared.raw.setBytes }, (gpu = {}, w = 0, h = 0, opts = {})=>{
                const probe = createHere(gpu, w, h, opts);
                const destroy = probe.destroy;
                const { lockedAt } = probe;
                probe.lockedAt = (id = 0, at = 0, n = 0, address = 0, flags = 0)=>{
                    uploads.push(n);
                    return lockedAt(id, at, n, address, flags);
                };
                probe.destroy = ()=>{
                    draws += probe.stats.draws;
                    normalize = probe.numericState(0, 0, 143);
                    destroy();
                };
                return probe;
            });
            return recordedDirect3D7(ddraw, { ...services, holdPages: shared.holdPages },
                playedAtOnce(/** @type {any} */ (playedDirect3D7(options)), shared));
        }, true, null, legacy);
        assert.ok(draws > 0);
        assert.equal(normalize, Number(legacy));
        assert.deepEqual(uploads, [80, 40, 80, 40, 80, 40]);
        assert.equal(rust.frames.length, js.frames.length);
        assert.deepEqual(rust.ram, js.ram);
        assert.deepEqual(rust.depthRead, js.depthRead);
        assert.deepEqual(rust.colours, js.colours);
        assert.deepEqual([...rust.colours[1].slice(0, 3)], [1, 2, 3], 'the write was kept');
        assert.ok(rust.colours[0].some(byte=>byte !== 0), 'what was drawn was read');
        assert.notDeepEqual(rust.colours[1].slice(4, 12), new Uint8Array(8));
        assert.ok(rust.frames.some(frame=>frame.includes('depth-readback')));
    }
});

test('Direct3D 7 frames played from a record ask of the GPU what the device itself asked',
    async()=>{
        const direct = await framesThrough(createDirect3D7);
        const played = await framesThrough(loopback);
        assert.equal(played.frames.length, direct.frames.length);
        assert.ok(direct.frames.every(frame=>frame.includes('drawIndexed')), 'every frame drew');
        played.frames.forEach((frame, index)=>assert.ok(frame === direct.frames[index],
            `frame ${index} asked the same`));
        assert.deepEqual([...played.ram], [...direct.ram],
            'the target read back reached the program\'s bytes alike');
        assert.ok(direct.depthRead.length > 0);
        assert.deepEqual([...played.depthRead], [...direct.depthRead],
            'and the depths read back alike');
        assert.equal(played.claims.size, 0, 'and the addresses drawn into went with the device');
    });

test('a device of an interface before Direct3D 7 is played as one', async()=>{
    const direct = await framesThrough(createDirect3D7, false, null, true);
    const played = await framesThrough(loopback, false, null, true);
    assert.deepEqual(played.frames.map((frame, at)=>frame === direct.frames[at]),
        [true, true, true]);
    assert.notEqual(direct.frames[0], (await framesThrough(createDirect3D7)).frames[0],
        'which draws otherwise');
});

/**
 * Two frames whose draws read bytes sent batches before them: a vertex
 * buffer unlocked, and the target's pixels the program wrote, each followed
 * by calls that read neither - each its own batch when played at once -
 * before the draw that reads it. A twin's memory that let go of them would
 * draw zeros. Each allocation lies in a 64 KiB page of its own, the mirror's
 * grain, so what one holds keeps nothing of another's.
 *
 * @param {(ddraw: any, services: any, shared: any) => any} make
 */
async function lateDraws(make){
    const gpu = createFakeDevice();
    const shared = await sharedGuest({ ramBytes: 4 << 20 });
    const ram = programRam(shared);
    let next = 0x10000;
    const root = createDirectDraw({ version: 7, screenWidth: 16, screenHeight: 16,
        allocate: bytes=>{
            const at = next;
            next += bytes + 0xffff & ~0xffff;
            return at;
        } });
    root.setCooperativeLevel(0x00010044, DDSCL_NORMAL);
    /** @type {Map<number, () => unknown>} */
    const claims = new Map();
    const d3d = make(root, { ...deviceRooms(),
        backend: createBackend({ scratches: testScratch,
            device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
            now: ()=>0 }),
        guest: shared.guest,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler',
            id: `sampler-${JSON.stringify(descriptor)}`, descriptor }),
        presenter: {
            claim: (/** @type {number} */ buffer, /** @type {() => unknown} */ show)=>
                claims.set(buffer, show),
            release: (/** @type {number} */ buffer)=>claims.delete(buffer),
        },
    }, shared);
    const made = root.createSurface({ flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT,
        caps: DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN, width: 8, height: 8 });
    assert.equal(made.hr, D3D_OK);
    const target = /** @type {any} */ (made.surface);
    const created = d3d.createDevice(DEVICE_IDS.TNLHAL, target);
    assert.equal(created.hr, D3D_OK);
    const device = created.device;
    const ok = (/** @type {number} */ hr)=>assert.equal(hr, D3D_OK);
    const vb = d3d.createVertexBuffer({ caps: 0, fvf: FVF_TL, numVertices: 4 });
    assert.equal(vb.hr, D3D_OK);
    /** @type {{ data?: number }} */
    const lock = {};
    ok(vb.buffer.Lock(0, lock));
    ram.set(corners([[0, 0], [8, 1], [1, 8], [7, 7]], false), /** @type {number} */ (lock.data));
    ok(vb.buffer.Unlock());
    const elsewhere = ()=>{
        for (let call = 0; call < 6; call++)
        {
            ok(device.SetRenderState(D3DRENDERSTATE.DITHERENABLE, call & 1));
        }
    };
    /** @type {string[]} */
    const frames = [];
    const frame = async()=>{
        ok(device.BeginScene());
        ok(device.DrawPrimitiveVB(D3DPT.TRIANGLESTRIP, vb.buffer, 0, 4));
        ok(device.EndScene());
        await /** @type {() => unknown} */ (claims.get(target.buffer))();
        await device.idle();
        frames.push(JSON.stringify(plain(gpu.calls)));
        gpu.reset();
    };
    elsewhere();
    await frame();
    await target.pixelsCurrent();
    assert.equal(target.lock(null, 0).hr, D3D_OK);
    ram.fill(0x5a, target.buffer, target.buffer + target.pitch * target.height);
    assert.equal(target.unlock(null), D3D_OK);
    elsewhere();
    await frame();
    assert.equal(vb.buffer.release(), 0);
    assert.equal(device.release(), 0);
    return frames;
}

const RGB16 = Object.freeze({ size: 0x20, flags: DDPF_RGB, fourCC: 0, bitCount: 16,
    redMask: 0xf800, greenMask: 0x7e0, blueMask: 0x1f, alphaMask: 0 });

/**
 * A draw from each of three textures whose rows are longer than their pixels: 16-bit levels down
 * to one pixel, an odd width of 32 bits, and memory of the program's own. What the GPU was
 * asked, and the ranges the device said it took (`tookIn`).
 *
 * @param {(ddraw: any, services: any, shared: any) => any} make
 * @param {number} padding  what the program left past the pixels of each row
 * @param {number} [last]  added to the last row's pixels
 */
async function paddedRows(make, padding, last = 0){
    const gpu = createFakeDevice();
    const shared = await sharedGuest({ ramBytes: 1 << 20 });
    const ram = programRam(shared);
    let next = 0x10000;
    const root = createDirectDraw({ version: 7, screenWidth: 16, screenHeight: 16,
        allocate: bytes=>{
            const at = next;
            next += bytes + 0xfff & ~0xfff;
            return at;
        } });
    root.setCooperativeLevel(0x00010044, DDSCL_NORMAL);
    /** @type {Map<number, () => unknown>} */
    const claims = new Map();
    /** @type {[number, number][]} */
    const taken = [];
    const d3d = make(root, { ...deviceRooms(),
        backend: createBackend({ scratches: testScratch,
            device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
            now: ()=>0 }),
        guest: shared.guest,
        tookIn: (/** @type {number} */ base, /** @type {number} */ length)=>
            taken.push([base, length]),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler',
            id: `sampler-${JSON.stringify(descriptor)}`, descriptor }),
        presenter: {
            claim: (/** @type {number} */ buffer, /** @type {() => unknown} */ show)=>
                claims.set(buffer, show),
            release: (/** @type {number} */ buffer)=>claims.delete(buffer),
        },
    }, shared);
    /** @param {any} request */
    const made = request=>{
        const result = root.createSurface(request);
        assert.equal(result.hr, D3D_OK);
        return /** @type {any} */ (result.surface);
    };
    const target = made({ flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT,
        caps: DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN, width: 8, height: 8 });
    const SIZED = DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT;
    const textures = [
        made({ flags: SIZED | DDSD_MIPMAPCOUNT,
            caps: DDSCAPS_TEXTURE | DDSCAPS_COMPLEX | DDSCAPS_MIPMAP, width: 4, height: 4,
            mipMapCount: 3, pixelFormat: RGB16 }),
        made({ flags: SIZED, caps: DDSCAPS_TEXTURE, width: 3, height: 3, pixelFormat: ARGB32 }),
        made({ flags: SIZED | DDSD_LPSURFACE | DDSD_PITCH,
            caps: DDSCAPS_TEXTURE | DDSCAPS_SYSTEMMEMORY, width: 4, height: 4,
            pixelFormat: ARGB32, surfacePointer: 0x80000, pitch: 64 }),
    ];
    /** @type {any[]} */
    const levels = [];
    for (const texture of textures)
    {
        for (let level = texture; level; level = level.mipNext)
        {
            levels.push(level);
        }
    }
    let value = 1;
    for (const { buffer, pitch, width, height, bytesPerPixel } of levels)
    {
        ram.fill(padding, buffer, buffer + pitch * height);
        for (let row = 0; row < height; row++)
        {
            ram.fill(value++ + (row === height - 1 ? last : 0), buffer + row * pitch,
                buffer + row * pitch + width * bytesPerPixel);
        }
    }
    const { hr, device } = d3d.createDevice(DEVICE_IDS.TNLHAL, target);
    assert.equal(hr, D3D_OK);
    const ok = (/** @type {number} */ answer)=>assert.equal(answer, D3D_OK);
    ok(device.SetTextureStageState(0, D3DTSS.COLOROP, D3DTOP.MODULATE));
    ok(device.SetTextureStageState(0, D3DTSS.COLORARG1, D3DTA.TEXTURE));
    ok(device.SetTextureStageState(0, D3DTSS.MIPFILTER, 3));
    const strip = corners([[0, 0, 0, 0], [8, 0, 1, 0], [0, 8, 0, 1], [8, 8, 1, 1]], true);
    ok(device.BeginScene());
    for (const texture of textures)
    {
        ok(device.SetTexture(0, texture));
        ok(device.DrawPrimitive(D3DPT.TRIANGLESTRIP, FVF_TL_TEX, strip, 4));
    }
    ok(device.EndScene());
    await /** @type {() => unknown} */ (claims.get(target.buffer))();
    await device.idle();
    return { asked: JSON.stringify(plain(gpu.calls)), taken,
        levels: levels.map(({ buffer, pitch, height })=>[buffer, pitch * height]) };
}

test('a Direct3D 7 texture is read by its surface\'s rows, which may be longer than its pixels',
    async()=>{
        for (const make of [createDirect3D7, loopback])
        {
            const one = await paddedRows(make, 0x11);
            assert.ok(one.asked.includes('draw'));
            assert.ok(one.asked === (await paddedRows(make, 0xee)).asked,
                'what lies past the pixels of a row never reaches the GPU');
            assert.ok(one.asked !== (await paddedRows(make, 0x11, 0x40)).asked,
                'and the last row does');
        }
        const { taken, levels } = await paddedRows(createDirect3D7, 0);
        assert.deepEqual(taken.filter(([base])=>levels.some(([at])=>at === base)), levels,
            'each level said to be taken whole');
    });

test('Direct3D 7 draws played from a record read what was sent batches before them as the'
    + ' device itself reads it', async()=>{
    const direct = await lateDraws(createDirect3D7);
    const played = await lateDraws(loopback);
    assert.ok(direct.every(frame=>frame.includes('draw')), 'every frame drew');
    assert.ok(direct[1].includes('90,90,90,255,90,90,90,255'),
        'the second frame uploaded the pixels the program wrote');
    played.forEach((frame, index)=>assert.ok(frame === direct[index],
        `frame ${index} asked the same`));
});

test('Direct3D 7 frames made from command rings ask of the GPU what the calls asked, on the'
    + ' device and played from a record', async()=>{
    const direct = await framesThrough(createDirect3D7);
    for (const [label, make] of /** @type {const} */ ([['the device', createDirect3D7],
        ['played', loopback]]))
    {
        const ringed = await framesThrough(make, true);
        assert.equal(ringed.frames.length, direct.frames.length);
        ringed.frames.forEach((frame, index)=>assert.ok(frame === direct.frames[index],
            `${label}: frame ${index} asked the same`));
        assert.deepEqual([...ringed.ram], [...direct.ram], `${label}: the target read back alike`);
    }
});

test('a Direct3D 7 device drawn elsewhere counts every frame it puts on the queue', async()=>{
    /** @type {unknown[]} */
    const queued = [];
    await framesThrough(loopback, false, queued);
    /** @type {unknown[]} */
    const direct = [];
    await framesThrough(createDirect3D7, false, direct);
    assert.equal(queued.length, 5,
        'every present: three frames, the second showing two surfaces, and one after');
    assert.equal(direct.length, queued.length, 'as many as the device drawn here counts');
    assert.ok(queued.every(frame=>frame === 'on the queue'), 'each with its submission');
});

test('a texture let go of leaves the GPU, the device drawn here or in a worker', async()=>{
    for (const make of [createDirect3D7, loopback])
    {
        const { textures } = await framesThrough(make);
        assert.ok(textures.gone >= 6, `${textures.gone} gone of ${textures.made}, two a frame`);
    }
});

test('a texture and a depth target bound without a reference are held by none, the device drawn'
    + ' here or in a worker', async()=>{
    // Wine's ddraw2 test_texturemapblend and test_rt_caps.
    /** @type {number[][]} */
    const counts = [];
    for (const make of [createDirect3D7, loopback])
    {
        const gpu = createFakeDevice({ quiet: true });
        const shared = await sharedGuest({ ramBytes: 1 << 20 });
        let next = 0x10000;
        const root = createDirectDraw({ version: 7, screenWidth: 16, screenHeight: 16,
            allocate: bytes=>(next += bytes + 0xfff & ~0xfff) - (bytes + 0xfff & ~0xfff) });
        root.setCooperativeLevel(0x00010044, DDSCL_NORMAL);
        const d3d = make(root, { ...deviceRooms(),
            backend: createBackend({ scratches: testScratch, device: gpu.device,
                queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 }), guest: shared.guest,
            createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
            presenter: { claim(){}, release(){} } }, shared);
        const made = (/** @type {number} */ caps)=>/** @type {any} */ (root.createSurface({
            flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT
                | ((caps & DDSCAPS_ZBUFFER) !== 0 ? DDSD_ZBUFFERBITDEPTH : 0),
            caps, zBufferBitDepth: 16, width: 8, height: 8 }).surface);
        const target = made(DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN);
        const { device } = d3d.createDevice(DEVICE_IDS.TNLHAL, target, { legacy: true });
        const references = (/** @type {any} */ surface)=>{
            surface.addRef();
            return surface.release();
        };
        const [held, unheld, depth] = [DDSCAPS_TEXTURE, DDSCAPS_TEXTURE,
            DDSCAPS_ZBUFFER | DDSCAPS_3DDEVICE]
            .map(made);
        const own = [];
        assert.equal(device.SetTexture(0, held), D3D_OK);
        own.push(references(held));
        assert.equal(device.SetTexture(0, unheld, { unheld: true }), D3D_OK);
        own.push(references(held), references(unheld));
        assert.equal(device.SetRenderTarget(depth, { unheldDepth: true }),
            DDERR_INVALIDPIXELFORMAT);
        own.push(references(depth));
        await device.idle?.();
        counts.push(own);
    }
    assert.deepEqual(counts, [[2, 1, 1, 1], [2, 1, 1, 1]]);
});

/**
 * How many arguments a function declares, those with a default among them, which its `length`
 * does not count; as many as there may be for a rest of them or a method of the recording's own,
 * which sends all it is given or throws (`replay.js`).
 *
 * @param {Function} fn
 */
function declaredBy(fn){
    const text = fn.toString().replace(/\/\*.*?\*\//gs, '');
    if (text.includes('[native code]'))
    {
        return Infinity;
    }
    let [depth, count, at] = [0, 0, text.indexOf('(')];
    for (let any = false; ; at++)
    {
        const one = text[at];
        depth += '([{'.includes(one) ? 1 : ')]}'.includes(one) ? -1 : 0;
        if (depth === 0)
        {
            return text.slice(0, at).includes('...') ? Infinity : count + (any ? 1 : 0);
        }
        if (one === ',' && depth === 1)
        {
            count++;
            any = false;
        }
        else if (depth > 1 || /\w/.test(one))
        {
            any = true;
        }
    }
}

test('no method of a Direct3D 7 object drawn in a worker takes fewer arguments than its own',
    async()=>{
        assert.deepEqual([(/** @type {any} */ a, b = {}, c = [1, 2])=>[a, b, c], ()=>0,
            (/** @type {any[]} */ ...all)=>all].map(declaredBy), [3, 0, Infinity]);
        const [here, there] = await Promise.all([createDirect3D7, loopback].map(async make=>{
            const gpu = createFakeDevice({ quiet: true });
            const shared = await sharedGuest({ ramBytes: 1 << 20 });
            const root = createDirectDraw({ version: 7, allocate: ()=>0x10000 });
            root.setCooperativeLevel(0x00010044, DDSCL_NORMAL);
            const d3d = make(root, { ...deviceRooms(),
                backend: createBackend({ scratches: testScratch, device: gpu.device,
                    queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 }), guest: shared.guest,
                createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
                presenter: { claim(){}, release(){} } }, shared);
            const target = root.createSurface({ flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT,
                caps: DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN, width: 8, height: 8 }).surface;
            return { d3d, device: d3d.createDevice(DEVICE_IDS.TNLHAL, target, {}).device,
                buffer: d3d.createVertexBuffer({ caps: 0, fvf: FVF_TL, numVertices: 4 }).buffer };
        }));
        /** @type {string[]} */
        const own = [];
        for (const [what, object] of Object.entries(here))
        {
            for (const [name, method] of Object.entries(object))
            {
                const other = /** @type {any} */ (there)[what][name];
                if (typeof method === 'function' && typeof other === 'function')
                {
                    const taken = declaredBy(other);
                    assert.ok(taken >= declaredBy(method),
                        `${what}.${name}: ${taken} of ${declaredBy(method)}`);
                    own.push(...taken === Infinity ? [] : [name]);
                }
            }
        }
        assert.ok(['SetTexture', 'SetRenderTarget', 'Clear', 'DrawPrimitive', 'createDevice']
            .every(name=>own.includes(name)), `those declared again were compared: ${own}`);
    });

test('a draw that reads surfaces described before compares them and makes nothing', async()=>{
    // Each was written out as a string at every draw, a texture's with its levels.
    const gpu = createFakeDevice({ quiet: true });
    const backend = createBackend({ scratches: testScratch, device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 });
    const shared = await sharedGuest({ ramBytes: 1 << 20 });
    let next = 0x10000;
    const root = createDirectDraw({ version: 7, screenWidth: 16, screenHeight: 16,
        allocate: bytes=>{
            const at = next;
            next += bytes + 0xfff & ~0xfff;
            return at;
        } });
    root.setCooperativeLevel(0x00010044, DDSCL_NORMAL);
    const d3d = loopback(root, { ...deviceRooms(), backend, guest: shared.guest,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        presenter: { claim(){}, release(){} } }, shared);
    /** @param {any} request */
    const made = request=>/** @type {any} */ (root.createSurface(request).surface);
    const target = made({ flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT,
        caps: DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN, width: 8, height: 8 });
    const texture = made({
        flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT | DDSD_MIPMAPCOUNT,
        caps: DDSCAPS_TEXTURE | DDSCAPS_COMPLEX | DDSCAPS_MIPMAP,
        width: 4, height: 4, mipMapCount: 3, pixelFormat: ARGB32 });
    const { device } = d3d.createDevice(DEVICE_IDS.TNLHAL, target, {});
    assert.equal(device.SetTexture(0, texture), D3D_OK);
    const strip = corners([[0, 0, 0, 0], [8, 0, 1, 0], [0, 8, 0, 1], [8, 8, 1, 1]], true);
    // Enough of them that one object the sampler meets, told as its whole step of some 4 KB,
    // is a byte or two a draw: over 200 it was past the limit.
    const draws = 2000;
    const frame = async()=>{
        device.BeginScene();
        for (let draw = 0; draw < draws; draw++)
        {
            device.DrawPrimitive(D3DPT.TRIANGLESTRIP, FVF_TL_TEX, strip, 4);
        }
        device.EndScene();
        await device.idle?.();
    };
    for (let warm = 0; warm < 3; warm++)
    {
        await frame();
    }
    const bytes = await bytesMadeIn('remote/d3d7.js', frame, { windows: 5 });
    assert.ok(bytes / draws < 16, `${bytes / draws} bytes a draw`);
});
