/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Execute buffers run on a legacy device: what the instructions leave in the
 * transformed vertices a draw is handed. The expectations are Wine's ddraw1.c
 * test_lighting, whose colours come from exactly these vertices.
 */

import { testRun } from '../../../system/byte-run.fixture.js';
import { NoRoom, bufferReaching } from '@bottlify/cellar';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceRooms } from '../device-rooms.fixture.js';
import { openProcessor, processorFor } from './process.js';
import { createExecuteBuffer, executeBuffer } from './execute.js';
import { createLegacyDirect3D, createTextureHandles } from './legacy.js';
import { createDirect3D7 } from './device.js';
import { D3DLIGHTSTATE, D3DLIGHT_ACTIVE, D3D_OK, DEVICE_IDS } from './constants.js';
import { createDirectDraw } from '../ddraw/table.fixture.js';
import {
    DDPF_RGB, DDSCAPS_3DDEVICE, DDSCAPS_OFFSCREENPLAIN, DDSCL_NORMAL, DDSD_CAPS, DDSD_HEIGHT,
    DDSD_PIXELFORMAT, DDSD_WIDTH,
} from '../ddraw/constants.js';
import { portOver } from '../../memory/pointers.fixture.js';

const HWND = 0x00010044;
const XRGB32 = Object.freeze({
    size: 0x20, flags: DDPF_RGB, fourCC: 0, bitCount: 32,
    redMask: 0xff0000, greenMask: 0xff00, blueMask: 0xff, alphaMask: 0,
});

/** A device of the first generation over a 64x48 target, whose draws are recorded. */
function fixture(){
    const bytes = new Uint8Array(1 << 16);
    const view = new DataView(bytes.buffer);
    const guest = Object.assign(portOver(bytes), { run: testRun });
    const root = createDirectDraw({ version: 1, screenWidth: 64, screenHeight: 48 });
    root.setCooperativeLevel(HWND, DDSCL_NORMAL);
    const d3d7 = createDirect3D7(root, deviceRooms());
    /** @type {any[][]} */
    const draws = [];
    const watched = {
        ...d3d7,
        /** @param {string} id @param {any} target @param {any} [options] */
        createDevice(id, target, options){
            const made = d3d7.createDevice(id, target, options);
            const inner = made.device;
            const draw = inner.DrawIndexedPrimitive;
            inner.DrawIndexedPrimitive = (/** @type {any[]} */ ...args)=>{
                draws.push(args);
                return draw(...args);
            };
            return made;
        },
    };
    const legacy = createLegacyDirect3D(watched, createTextureHandles());
    const target = root.createSurface({
        flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT,
        caps: DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN, width: 64, height: 48,
        pixelFormat: XRGB32,
    }, { version: 1 }).surface;
    const device = legacy.createDevice(DEVICE_IDS.HAL, target, 1).device;
    const viewport = legacy.createViewport();
    device.addViewport(viewport);
    viewport.setViewport2({ x: 0, y: 0, width: 64, height: 48, clipX: -1, clipY: 1,
        clipWidth: 2, clipHeight: 2, minZ: 0, maxZ: 1 });
    const identity = device.createMatrix();

    const base = 0x1000;
    const buffer = createExecuteBuffer({ caps: 0, size: 1024, data: base });
    /**
     * Four D3DVERTEX at the start of the buffer, with this normal, and the
     * instructions after them: transform, view and projection the identity,
     * then process with `flags` and draw the square.
     *
     * @param {number[]} normal @param {number[]} extra  Instruction bytes before processing.
     * @param {number} [vertexCount]  What D3DEXECUTEDATA says.
     * @param {number | null} [world]  The world matrix's handle; null sets no transform.
     */
    const run = (normal, extra = [], vertexCount = 4, world = identity)=>{
        [[-1, -1], [-1, 1], [1, 1], [1, -1]].forEach(([x, y], k)=>{
            [x, y, 0, ...normal, 0, 0].forEach((value, index)=>
                view.setFloat32(base + k * 32 + index * 4, value, true));
        });
        /** @type {number[]} */
        const stream = [];
        const dword = (/** @type {number} */ value)=>stream.push(value & 0xff,
            value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff);
        for (const type of world === null ? [] : [1, 2, 3])
        {
            stream.push(6, 8, 1, 0);
            dword(type);
            dword(type === 1 ? world : identity);
        }
        stream.push(...extra);
        stream.push(9, 16, 1, 0);
        dword(0);
        dword(0);
        dword(4);
        dword(0);
        stream.push(3, 8, 2, 0, 0, 0, 1, 0, 2, 0, 1, 0, 2, 0, 3, 0, 0, 0, 1, 0);
        stream.push(11, 0, 0, 0);
        bytes.set(stream, base + 128);
        buffer.setExecuteData({ vertexOffset: 0, vertexCount, instructionOffset: 128,
            instructionLength: stream.length, hVertexOffset: 0,
            status: { flags: 0, status: 0, extent: [0, 0, 0, 0] } });
        draws.length = 0;
        device.BeginScene();
        const hr = executeBuffer({ guest, device, buffer, viewport });
        device.EndScene();
        assert.equal(hr, D3D_OK);
        assert.equal(draws.length, 1, 'one draw of the square');
        const [, , vertices] = draws[0];
        return new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength)
            .getUint32(16, true);
    };
    return { device, viewport, legacy, run, identity, guest, bytes, draws, buffer };
}

test('D3DEXECUTEDATA\'s vertex count does not bound what the processing makes and the draw'
    + ' reads (test_execute_buffer_updates)', ()=>{
    const f = fixture();
    assert.equal(f.run([1, 1, 1], [], 0), 0xffffffff);
    assert.equal(f.run([1, 1, 1], [], 1), 0xffffffff);
});

test('a D3DVERTEX processed with no material is white, and one lit takes its light', ()=>{
    const f = fixture();
    // ddraw1.c test_lighting: "Unlit quad with normals" is white.
    assert.equal(f.run([1, 1, 1]), 0xffffffff);

    const material = f.legacy.createMaterial();
    const one = { r: 1, g: 1, b: 1, a: 1 };
    const none = { r: 0, g: 0, b: 0, a: 0 };
    material.setMaterial({ diffuse: one, ambient: one, specular: none, emissive: none,
        power: 0, texture: 0, rampSize: 0 });
    const light = f.legacy.createLight();
    light.setLight({ type: 3, color: { r: 0, g: 0.25, b: 1, a: 1 },
        position: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 }, range: 0,
        falloff: 0, attenuation0: 0, attenuation1: 0, attenuation2: 0, theta: 0, phi: 0,
        flags: D3DLIGHT_ACTIVE }, false);
    assert.equal(f.viewport.addLight(light), D3D_OK);

    // The material and the ambient light arrive by D3DOP_STATELIGHT, as the test sends them.
    const handle = material.getHandle();
    const states = [7, 8, 2, 0,
        D3DLIGHTSTATE.MATERIAL, 0, 0, 0, handle & 0xff, handle >>> 8 & 0xff, 0, 0,
        D3DLIGHTSTATE.AMBIENT, 0, 0, 0, 0x00, 0x20, 0x00, 0xff];
    assert.equal(f.run([0, 0, -1], states) & 0xffffff, 0x0060ff,
        'Lit quad with light: the light\'s green and blue, and the ambient\'s green');
    // A singular world turns the normal aside and lights by 1/sqrt(2) of the
    // light; the world is its handle's matrix, set again after it was bound
    // (ddraw1 test_lighting).
    const world = f.device.createMatrix();
    assert.equal(f.run([0, 0, -1], states, 4, world) & 0xffffff, 0x0060ff);
    f.device.setMatrix(world, [1, 0, 1, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 0, 0.5, 1]);
    assert.equal(f.run([0, 0, -1], states, 4, null) & 0xffffff, 0x004db4,
        'Lit quad with singular world matrix');
});

test('seeded Execute branches, state and transformed vertices agree through both players',
    async()=>{
        const js = fixture(), rust = fixture();
        await openProcessor(rust.guest, assert.fail);
        assert.ok(processorFor(rust.guest));
        let seed = 307;
        const next = ()=>seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        for (let i = 0; i < 128; i++)
        {
            const normal = [next() % 3, next() % 3, next() % 3];
            const extra = new Uint8Array(new Uint32Array([
                0x1180e, 1, next() & 1, 0, 0, 0, 0,
                0x1100c, 1, next() & 1, next() & 1, 32,
                0x10808, 22, next() % 3 + 1,
            ]).buffer);
            assert.equal(rust.run(normal, [...extra]), js.run(normal, [...extra]));
            assert.deepEqual(rust.buffer.getExecuteData(), js.buffer.getExecuteData());
            assert.deepEqual(rust.bytes, js.bytes);
            assert.deepEqual(rust.draws, js.draws);
            assert.equal(rust.device.processingState().renderStates.get(22),
                js.device.processingState().renderStates.get(22));
        }
    });

for (const rust of [false, true])
{
    test('Execute copies split vertices and keeps completed calls on OOM, Rust=' + rust, async()=>{
        const run = await trackedRun();
        const ram = new Uint8Array(0x3000);
        const guest = Object.assign(portOver(ram), { run });
        if (rust)
        {
            await openProcessor(guest, assert.fail);
            assert.ok(processorFor(guest));
        }
        const copy = guest.snapshot;
        guest.snapshot = (address, length, into)=>{
            assert.ok(into);
            assert.equal(into.buffer, bufferReaching(run.memory, into.byteOffset + length));
            return copy(address, length, into);
        };
        const base = 0xffc;
        const buffer = createExecuteBuffer({ caps: 0, size: 512, data: base });
        ram.fill(7, base, base + 32);
        ram.fill(9, base + 32, base + 64);
        // COPY into vertices zero and three, then a triangle and a line.
        const stream = [
            0x10808, 22, 3, 0x11009, 2, 0, 1, 0, 0x11009, 2, 0x30001, 1, 0,
            0x10803, 0x30000, 0x10000, 0x10402, 0x30000, 11,
        ];
        guest.set32s(base + 128, stream);
        buffer.setExecuteData({ ...buffer.getExecuteData(), instructionOffset: 128,
            instructionLength: stream.length * 4 });
        let count = 0;
        let interrupt = false;
        let cull;
        const device = {
            holds: ()=>true,
            setRenderState: (/** @type {number} */ id, /** @type {number} */ value)=>cull = value,
            through: (/** @type {any} */ viewport, /** @type {() => number} */ play)=>play(),
            drawIndexedPrimitive(/** @type {any[]} */ ...args){
                const vertices = args[2];
                const indices = args[4];
                assert.equal(run.count(), 2);
                assert.equal(vertices.buffer,
                    bufferReaching(run.memory, vertices.byteOffset + 128));
                assert.equal(indices.buffer, bufferReaching(run.memory, indices.byteOffset + 6));
                assert.deepEqual([vertices[0], vertices[32], vertices[64], vertices[96]],
                    [7, 0, 0, 9]);
                assert.deepEqual([...indices], count++ === 0 ? [0, 0, 3, 0, 0, 0] : [0, 0, 3, 0]);
                if (interrupt)
                {
                    throw new Error('interrupted draw');
                }
                return D3D_OK;
            },
        };
        const play = ()=>executeBuffer({ guest, buffer, device, viewport: { data: {} } });
        assert.equal(play(), D3D_OK);
        assert.equal(count, 2);
        assert.equal(run.count(), 0);
        interrupt = true;
        count = 0;
        assert.throws(play, /interrupted draw/);
        assert.equal(run.count(), 0);
        const place = run.place;
        run.place = size=>{
            if (size === 6)
            {
                throw new NoRoom('frame', size, 'after');
            }
            return place(size);
        };
        cull = 0;
        assert.equal(play(), 0x8007000e, 'DDERR_OUTOFMEMORY');
        assert.equal(cull, 3);
        run.close();
    });
}

test('a failed CPU module leaves Execute on JS and reports the failure once', async t=>{
    const f = fixture();
    assert.equal(processorFor(f.guest), undefined);
    const compile = t.mock.method(WebAssembly, 'compile', async()=>{
        throw new Error('module unavailable');
    });
    /** @type {string[]} */
    const reasons = [];
    /** @param {string} api @param {string} reason */
    const tell = (api, reason)=>reasons.push(api + ' ' + reason);
    await openProcessor(f.guest, tell);
    await openProcessor(f.guest, tell);
    assert.equal(compile.mock.callCount(), 1);
    assert.equal(processorFor(f.guest), null);
    assert.equal(f.run([1, 1, 1], [], 1), 0xffffffff);
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], /Direct3D 7.*JavaScript.*module unavailable/);
});
