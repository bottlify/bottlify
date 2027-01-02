/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A gate for what a program makes on a Direct3D 10 or 11 device drawn elsewhere, where one side
 * has no room for an object and the other has: the program's answer holds, the loss is said with
 * the call, and every other object is the one it was.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { createDirect3D10 } from '../d3d10/root.js';
import {
    D3D10_BIND, D3D10_CPU_ACCESS, D3D10_MAP, D3D10_USAGE, DXGI_FORMAT, E_OUTOFMEMORY, S_OK,
} from '../d3d10/constants.js';
import { colouredPixelShader } from '../d3d10/shader-fixtures.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { playedAtOnce } from './direct3d.js';
import { playedDirect3D10, recordedDirect3D10 } from './d3d10.js';
import { guestMemory, WIDTHS } from './played-fixtures.js';

const NAME = '{429b8c22-9188-4b0c-8742-acb0bf85c200}';

/** The rooms a device is given, refused while `closed` says so. */
const roomsThatClose = ()=>{
    const rooms = deviceRooms();
    const door = { closed: false };
    return { door, rooms: { ...rooms,
        holds: (/** @type {string} */ name, /** @type {number} */ length)=>{
            if (door.closed && name.startsWith('d3d10/'))
            {
                throw Object.assign(new Error(`no room for ${name}`), { name: 'NoRoom' });
            }
            return rooms.holds(name, length);
        } },
    /** The backend's rooms, a mapped buffer's bytes among them. */
    scratches: (/** @type {string} */ name)=>{
        const scratch = testScratch(name);
        return { shown: ()=>scratch.shown(), release: ()=>scratch.release(), bytes: (/** @type {number} */ length)=>{
            if (door.closed)
            {
                throw Object.assign(new Error(`no room for ${name}`), { name: 'NoRoom' });
            }
            return scratch.bytes(length);
        } };
    } };
};

/** @param {32 | 64} bits @param {10 | 11} version */
async function rig(bits, version){
    const gpu = createFakeDevice({});
    const guest = await guestMemory(bits);
    /** @type {string[]} */
    const losses = [];
    const recorded = roomsThatClose();
    const played = roomsThatClose();
    const twin = playedDirect3D10(createDirect3D10, { ...played.rooms,
        backend: createBackend({ scratches: played.scratches, device: gpu.device, queue: gpu.queue,
            presentTo: ()=>{}, now: ()=>0 }),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        divergence: (_api, detail, severity)=>{
            if (severity === 'loss')
            {
                losses.push(detail);
            }
        },
        borrower: guest.shared.borrower, writeBack: guest.shared.raw.setBytes });
    const root = recordedDirect3D10(createDirect3D10, { ...recorded.rooms, guest: guest.storage,
        holdPages: guest.shared.holdPages }, playedAtOnce(twin, guest.shared));
    /** @type {any} */
    const out = { wantDevice: true, wantContext: true, wantSwapChain: false };
    assert.equal(version === 11
        ? root.CreateDeviceAndSwapChain11(null, 1, null, 0, null, null, out)
        : root.CreateDevice(null, 0, null, 0, 29, out), S_OK);
    return { device: out.device, context: out.context, guest, losses, recorded: recorded.door,
        played: played.door };
}

/** Each kind of object that keeps bytes. @type {Record<string, (device: any, out: any) => number>} */
const MAKES = {
    // One the GPU keeps in another format, whose bytes the device that draws holds.
    CreateTexture2D: (device, out)=>device.CreateTexture2D({ Width: 16, Height: 16, MipLevels: 1,
        ArraySize: 1, Format: DXGI_FORMAT.R16G16B16A16_UNORM, SampleDesc: { Count: 1, Quality: 0 },
        Usage: D3D10_USAGE.DYNAMIC, BindFlags: D3D10_BIND.SHADER_RESOURCE,
        CPUAccessFlags: D3D10_CPU_ACCESS.WRITE, MiscFlags: 0 }, null, out),
    CreateTexture1D: (device, out)=>device.CreateTexture1D({ Width: 16, MipLevels: 1,
        ArraySize: 1, Format: DXGI_FORMAT.R8G8B8A8_UNORM, Usage: D3D10_USAGE.STAGING,
        // One the program only writes holds none on either side.
        BindFlags: 0, CPUAccessFlags: D3D10_CPU_ACCESS.READ, MiscFlags: 0 }, null, out),
    CreateTexture3D: (device, out)=>device.CreateTexture3D({ Width: 4, Height: 4, Depth: 4,
        MipLevels: 1, Format: DXGI_FORMAT.R8G8B8A8_UNORM, Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D10_BIND.SHADER_RESOURCE, CPUAccessFlags: 0, MiscFlags: 0 },
    [{ pSysMem: new Uint8Array(256), SysMemPitch: 16, SysMemSlicePitch: 64 }], out),
    CreateBuffer: (device, out)=>device.CreateBuffer({ ByteWidth: 64, Usage: D3D10_USAGE.DYNAMIC,
        BindFlags: D3D10_BIND.VERTEX_BUFFER, CPUAccessFlags: D3D10_CPU_ACCESS.WRITE,
        MiscFlags: 0 }, null, out),
    CreatePixelShader: (device, out)=>device.CreatePixelShader(colouredPixelShader(), out),
};

/** What the recording side keeps no bytes of, and so never refuses for want of room. */
const KEPT_WHERE_DRAWN = new Set(['CreateTexture3D']);

/** What the recording side holds no room for: all but a shader, which it reads itself. */
const RECORDED_ELSEWHERE = new Set(['CreateTexture1D', 'CreateTexture2D', 'CreateTexture3D',
    'CreateBuffer']);

for (const bits of WIDTHS)
{
    for (const version of /** @type {const} */ ([10, 11]))
    {
        for (const [name, make] of Object.entries(MAKES))
        {
            test(`Direct3D ${version} at ${bits} bits: ${name} with room on one side only`
                + ' answers the program once, is a loss said, and moves no other object',
            async()=>{
                const { device, losses, recorded, played } = await rig(bits, version);
                /** Made, named as a program names what it makes. @param {number} [expected] */
                const made = (expected = S_OK)=>{
                    /** @type {any} */
                    const out = {};
                    assert.equal(make(device, out), expected);
                    const object = out.resource ?? out.shader ?? null;
                    assert.equal(object !== null, expected === S_OK);
                    assert.equal(object?.SetPrivateData(NAME, 0, null) ?? 1, 1);
                    return object;
                };
                /** An object it made is there for the calls after it. @param {any} object */
                const used = object=>{
                    assert.equal(object.SetPrivateData(NAME, 4, new Uint8Array(4)), S_OK);
                    assert.equal(object.addRef(), 2);
                    assert.equal(object.release(), 1);
                };
                const before = made();
                played.closed = true;
                const lost = made();
                assert.ok(losses.length > 0, 'the loss is said by the next call');
                played.closed = false;
                const after = made();
                [before, lost, after].forEach(used);
                assert.equal(lost.release(), 0);
                const said = losses.length;

                if (KEPT_WHERE_DRAWN.has(name))
                {
                    recorded.closed = true;
                    [before, after, made()].forEach(used);
                    assert.equal(losses.length, said);
                    return;
                }
                recorded.closed = true;
                if (RECORDED_ELSEWHERE.has(name))
                {
                    [before, after, made()].forEach(used);
                    assert.equal(losses.length, said, 'nothing it can be refused');
                    if (name === 'CreateBuffer' && version === 10)
                    {
                        assert.equal(await after.Map(0, D3D10_MAP.WRITE_DISCARD, 0, {}), S_OK);
                        after.Unmap(0);
                    }
                    return;
                }
                made(E_OUTOFMEMORY);
                recorded.closed = false;
                const last = made();
                assert.ok(losses.length > said, 'and one made for nobody');
                assert.match(losses.at(-1) ?? '', new RegExp(`${name} refused the program`));
                [before, after, last].forEach(used);
            });
        }
    }
}

for (const bits of WIDTHS)
{
    test(`Direct3D 11 at ${bits} bits: what a program writes into a buffer drawn where there was no`
        + ' room for it is there once there is', async()=>{
        const { device, context, guest, losses, played } = await rig(bits, 11);
        /** @param {any} desc */
        const buffer = desc=>{
            /** @type {any} */
            const out = {};
            assert.equal(device.CreateBuffer({ ByteWidth: 64, MiscFlags: 0, ...desc }, null, out),
                S_OK);
            return out.resource;
        };
        const staging = buffer({ Usage: D3D10_USAGE.STAGING, BindFlags: 0,
            CPUAccessFlags: D3D10_CPU_ACCESS.READ });
        /** What a copy of the buffer reads. @param {any} from */
        const read = async from=>{
            context.CopyResource(staging, from);
            /** @type {{ pData?: number }} */
            const out = {};
            assert.equal(await staging.Map(0, D3D10_MAP.READ, 0, out), S_OK);
            const bytes = [...guest.load(/** @type {number} */ (out.pData), 64)];
            staging.Unmap(0);
            return bytes;
        };
        for (const opens of ['before the unmap', 'before the next map'])
        {
            played.closed = true;
            const dynamic = buffer({ Usage: D3D10_USAGE.DYNAMIC,
                BindFlags: D3D10_BIND.VERTEX_BUFFER, CPUAccessFlags: D3D10_CPU_ACCESS.WRITE });
            /** @type {{ pData?: number }} */
            const out = {};
            assert.equal(await dynamic.Map(0, D3D10_MAP.WRITE_DISCARD, 0, out), S_OK);
            const written = Uint8Array.from({ length: 64 }, (_, index)=>index + opens.length);
            guest.store(/** @type {number} */ (out.pData), written);
            played.closed = opens !== 'before the unmap';
            dynamic.Unmap(0);
            if (played.closed)
            {
                played.closed = false;
                assert.equal(await dynamic.Map(0, D3D10_MAP.WRITE_NO_OVERWRITE, 0, out), S_OK);
                dynamic.Unmap(0);
            }
            assert.deepEqual(await read(dynamic), [...written], opens);
        }
        assert.ok(losses.length > 0);
        // A read the program waits for is refused where it cannot be made.
        const other = buffer({ Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.VERTEX_BUFFER,
            CPUAccessFlags: 0 });
        played.closed = true;
        const late = buffer({ Usage: D3D10_USAGE.STAGING, BindFlags: 0,
            CPUAccessFlags: D3D10_CPU_ACCESS.READ });
        context.CopyResource(late, other);
        assert.equal(await late.Map(0, D3D10_MAP.READ, 0, {}), E_OUTOFMEMORY);
        played.closed = false;
        assert.equal(await late.Map(0, D3D10_MAP.READ, 0, {}), S_OK);
    });
}

for (const bits of WIDTHS)
{
    test(`Direct3D 11 at ${bits} bits: a call that moves bytes where there is no room for them is a`
        + ' loss said, and the next one with room is made', async()=>{
        const { device, context, losses, played } = await rig(bits, 11);
        /** @param {any} [desc] */
        const texture = (desc = {})=>{
            /** @type {any} */
            const out = {};
            assert.equal(device.CreateTexture2D({ Width: 16, Height: 16, MipLevels: 0,
                ArraySize: 1, Format: DXGI_FORMAT.R8G8B8A8_UNORM,
                SampleDesc: { Count: 1, Quality: 0 }, Usage: D3D10_USAGE.DEFAULT,
                BindFlags: D3D10_BIND.SHADER_RESOURCE, CPUAccessFlags: 0, MiscFlags: 0,
                ...desc }, null, out), S_OK);
            return out.resource;
        };
        const staging = { MipLevels: 1, BindFlags: 0, Usage: D3D10_USAGE.STAGING,
            CPUAccessFlags: D3D10_CPU_ACCESS.READ | D3D10_CPU_ACCESS.WRITE };
        const [from, into, kept] = [texture(), texture(), texture(staging)];
        const texels = new Uint8Array(16 * 16 * 4).fill(7);
        const at = { x: 0, y: 0, z: 0 };
        /** @type {Record<string, () => any>} */
        const calls = {
            UpdateSubresource: ()=>context.UpdateSubresource(from, 0, null, texels, 64, 0),
            CopyResource: ()=>context.CopyResource(into, from),
            CopySubresourceRegion: ()=>context.CopySubresourceRegion(into, 0, at, from, 0, null),
            'a copy into what is mapped': ()=>context.CopySubresourceRegion(texture(staging), 0,
                at, from, 0, null),
            'a copy out of it': ()=>context.CopySubresourceRegion(from, 0, at, kept, 0, null),
        };
        for (const [name, call] of Object.entries(calls))
        {
            played.closed = true;
            await call();
            context.Flush();
            await new Promise(resolve=>setTimeout(resolve));
            played.closed = false;
            const said = losses.length;
            await call();
            context.Flush();
            await new Promise(resolve=>setTimeout(resolve));
            assert.equal(losses.length, said, `${name}: ${losses.slice(said)}`);
        }
        assert.ok(losses.some(one=>/UpdateSubresource/.test(one)), losses.join('; '));
        from.SetPrivateData(NAME, 0, null);
    });
}
