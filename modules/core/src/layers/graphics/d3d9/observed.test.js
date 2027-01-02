/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Behaviour observed on real programs, pinned as tests: what a buffer lock's flags cost in traffic,
 * which way a matrix multiplies, and where a viewport puts a vertex. Each of these was a picture
 * that came out wrong once, and each is cheap to hold.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { D3DERR_INVALIDCALL, D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3D_OK } from './constants.js';
import { D3DLOCK, D3DPT, D3DTS } from '../d3d8/constants.js';
import { machineHere } from '../remote/drawn-here.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { drawsSeen } from '../webgpu/internal/draws-seen.fixture.js';
import { FVF } from '../webgpu/internal/vertexformat.js';

const RAM_BASE = 0x40000000;
/** x, y, z, rhw and a colour. */
const STRIDE = 20;

/** A device drawn by the core over the recording GPU, and a vertex buffer bound. */
function harness(){
    const gpu = createFakeDevice();
    const here = machineHere({ gpu, base: RAM_BASE });
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    let next = RAM_BASE;
    const d3d = here.createDirect3D9({ backend,
        allocate: (/** @type {number} */ bytes)=>{
            const address = next;
            next += bytes + 0x100;
            return address;
        } });
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d.CreateDevice({
        swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 8,
        backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8, enableAutoDepthStencil: false,
    }, out), D3D_OK);
    const device = out.device;
    /** @type {{ buffer?: any }} */
    const vb = {};
    assert.equal(device.CreateVertexBuffer(STRIDE * 60, 0, 0, D3DPOOL.DEFAULT, vb), D3D_OK);
    device.SetStreamSource(0, vb.buffer, 0, STRIDE);
    device.SetFVF(FVF.XYZRHW | FVF.DIFFUSE);
    return {
        gpu, device, buffer: vb.buffer,
        /**
         * Locks a range, writes a byte pattern there and unlocks.
         *
         * @param {number} offset @param {number} size @param {number} flags @param {number} fill
         */
        write(offset, size, flags, fill){
            /** @type {{ pBits?: number }} */
            const lock = {};
            assert.equal(vb.buffer.Lock(offset, size, lock, flags), D3D_OK);
            const length = size === 0 ? STRIDE * 60 - offset : size;
            here.guest.setBytes(lock.pBits ?? 0, new Uint8Array(length).fill(fill));
            assert.equal(vb.buffer.Unlock(), D3D_OK);
        },
        /** Draws the triangle from `first`, and has what its first vertex is on the GPU and how
         * many bytes went there for it. @param {number} first */
        async draw(first){
            const before = gpu.calls.length;
            device.BeginScene();
            assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, first, 1), D3D_OK);
            device.EndScene();
            assert.equal(device.Present(), D3D_OK);
            await device.idle();
            const [{ streams: [{ buffer, offset }], args }] = drawsSeen(gpu).slice(-1);
            // What no lock touched does not travel; the draw's own constants are another buffer's.
            const sent = gpu.calls.slice(before).filter((/** @type {any} */ call)=>
                call.op === 'writeBuffer' && call.buffer === buffer)
                .reduce((/** @type {number} */ sum, /** @type {any} */ call)=>sum + call.size, 0);
            return { buffer, sent, byte: buffer.bytes[offset + args[2] * STRIDE] };
        },
        release(){
            device.SetStreamSource(0, null, 0, 0);
            vb.buffer.release();
            assert.equal(device.release(), 0);
        },
    };
}

test('a lock sends its range at most, NOOVERWRITE renames nothing, DISCARD does', async()=>{
    const h = harness();
    h.write(0, 0, 0, 0x11);
    const whole = await h.draw(0);
    assert.equal(whole.byte, 0x11);
    assert.ok(whole.sent <= STRIDE * 60);
    // The promise not to touch what a pending draw reads: into the live buffer.
    h.write(STRIDE * 3, STRIDE * 3, D3DLOCK.NOOVERWRITE, 0x22);
    const added = await h.draw(3);
    assert.deepEqual([added.byte, added.sent], [0x22, STRIDE * 3]);
    assert.equal(added.buffer, whole.buffer, 'nothing was renamed');
    // The rest is undefined from here: what is carried is what was written since.
    h.write(0, STRIDE * 3, D3DLOCK.DISCARD, 0x33);
    const renamed = await h.draw(0);
    assert.deepEqual([renamed.byte, renamed.sent], [0x33, STRIDE * 3]);
    // A plain lock once the frame that read the buffer is over: nothing pending reads it.
    h.write(STRIDE * 6, STRIDE * 3, 0, 0x44);
    const last = await h.draw(6);
    assert.equal(last.byte, 0x44);
    assert.ok(last.sent <= STRIDE * 6, `${last.sent} bytes`);
    assert.equal(last.buffer, renamed.buffer);
    h.release();
});

test('a lock of zero bytes is the whole buffer, and one past the end is refused untouched', ()=>{
    const h = harness();
    /** @type {{ pBits?: number }} */
    const lock = {};
    assert.equal(h.buffer.Lock(STRIDE * 60, 4, lock, 0), D3DERR_INVALIDCALL);
    assert.equal(lock.pBits, undefined, 'the caller\'s pointer is left alone');
    assert.equal(h.buffer.Lock(0, STRIDE * 60 + 1, lock, 0), D3DERR_INVALIDCALL, 'too long');
    assert.equal(h.buffer.Lock(STRIDE, 0, lock, D3DLOCK.NOOVERWRITE), D3D_OK,
        'zero means to the end, and NOOVERWRITE is accepted');
    assert.equal(h.buffer.Unlock(), D3D_OK);
    h.release();
});

/** The constants the fixed stages had for the last draw: world by view by projection, a row after
 * another, then the viewport's offset and scale. @param {any} gpu */
function constantsOf(gpu){
    const { group, offsets } = gpu.of('setBindGroup').filter((/** @type {any} */ call)=>
        call.index === 0).at(-1);
    const { buffer } = group.entries[0].resource;
    return [...new Float32Array(buffer.bytes.slice(offsets[0], offsets[0] + 80).buffer)];
}

test('a matrix multiplies row-vector style: translate then project', async()=>{
    const { gpu, device } = harness();
    // A point is a row, and the world is applied first: the place moved to is divided by its depth.
    const translate = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 3, 4, 5, 1];
    const project = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0];
    assert.equal(device.SetTransform(D3DTS.WORLD, translate), D3D_OK);
    assert.equal(device.SetTransform(D3DTS.PROJECTION, project), D3D_OK);
    device.SetFVF(FVF.XYZ);
    device.BeginScene();
    assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(36), 12), D3D_OK);
    device.EndScene();
    await device.idle();
    const m = constantsOf(gpu);
    const at = [0, 1, 2, 3].map(i=>m[i] + m[4 + i] + m[8 + i] + m[12 + i]);
    assert.deepEqual(at, [4, 5, 6, 6], 'the point 1, 1, 1');
});

test('the viewport places a vertex: the whole target is the identity, a corner is not', async()=>{
    const { gpu, device } = harness();
    /** @param {any} viewport @param {number[][]} points  in pixels */
    const clip = async(viewport, points)=>{
        assert.equal(device.SetViewport({ MinZ: 0, MaxZ: 1, ...viewport }), D3D_OK);
        device.BeginScene();
        assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(60), STRIDE),
            D3D_OK);
        device.EndScene();
        await device.idle();
        const [offsetX, offsetY, scaleX, scaleY] = constantsOf(gpu).slice(16);
        return points.map(([x, y])=>[(x + offsetX) * scaleX - 1, (y + offsetY) * scaleY + 1]);
    };
    assert.deepEqual(await clip({ X: 0, Y: 0, Width: 8, Height: 8 }, [[0, 0], [8, 8], [4, 4]]),
        [[-1, 1], [1, -1], [0, 0]]);
    assert.deepEqual(await clip({ X: 6, Y: 4, Width: 2, Height: 4 }, [[6, 4], [7, 6]]),
        [[-1, 1], [0, 0]], 'its origin is its top left, and its centre the clip origin');
});
