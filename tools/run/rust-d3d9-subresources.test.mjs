/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { resources } from '../../modules/core/src/layers/graphics/d3d9-core/live/resources.mjs';
import { machine, PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { D3DFMT, D3DPOOL, D3DERR_INVALIDCALL } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(guest){
    const { services } = machine({});
    const root = createDirect3D9({ ...services, backend: undefined, renderedElsewhere: true });
    const out = {};
    assert.equal(root.CreateDevice(PARAMETERS, out), 0);
    const device = out.device;
    const invalidated = [];
    const probe = {
        setDefaultSurfaces(){},
        createTexture(){},
        createCubeTexture(){},
        createVolumeTexture(){},
        invalidateTexture(id, level, face = 0){ invalidated.push([id, level, face]); },
    };
    return { device, invalidated, store: resources(device, guest ?? services.guest, probe, {}) };
}
for (const kind of ['Texture', 'CubeTexture', 'VolumeTexture'])
{
    test(kind + ' shares writes between a level and its owner, ignoring managed read locks', ()=>{
        const { device, store, invalidated } = setup();
        const cube = kind === 'CubeTexture', volume = kind === 'VolumeTexture';
        const out = {};
        const dims = cube ? [8] : volume ? [8, 8, 4] : [8, 8];
        assert.equal(device['Create' + kind](...dims, 3, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, out), 0);
        const t = out.texture;
        const id = store.identify(t);
        const level = 1, face = cube ? 4 : 0;
        const method = cube ? 'GetCubeMapSurface' : volume ? 'GetVolumeLevel' : 'GetSurfaceLevel';
        const where = cube ? [face, level] : [level];
        const target = {};
        const draw = ()=>store.readTexture(id, level, face);
        draw();
        for (let i = 0; i < 2; i++)
        {
            assert.equal(t[method](...where, target), 0);
            const part = target.volume ?? target.surface;
            for (const flags of [0x10, 0x8000, 0])
            {
                const lock = {};
                assert.equal(volume ? part.LockBox(lock, null, flags)
                    : part.LockRect(lock, null, flags), 0);
                assert.equal(volume ? part.UnlockBox() : part.UnlockRect(), 0);
                assert.deepEqual(invalidated.splice(0), flags ? [] : [[id, level, face]]);
            }
            part.release();
        }
        const suffix = volume ? 'Box' : cube ? 'CubeRect' : 'Rect';
        for (const flags of [0x8000, 0])
        {
            assert.equal(t['Lock'+suffix](...where, {}, null, flags), 0);
            assert.equal(t['Unlock'+suffix](...where), 0);
            assert.deepEqual(invalidated.splice(0), flags ? [] : [[id, level, face]]);
        }
        assert.equal(volume ? t.AddDirtyBox(null) : t.AddDirtyRect(null, face), 0);
        assert.deepEqual(invalidated, [0, 1, 2].map(n=>[id, n, face]));
    });
}

test('Crysis RGBA16F allows unlocking a texture lock through its level and back', ()=>{
    const { device, store, invalidated } = setup();
    const out = {}, level = {};
    assert.equal(device.CreateTexture(128, 64, 1, 0, D3DFMT.A16B16G16R16F,
        D3DPOOL.MANAGED, out), 0);
    const t = out.texture, id = store.identify(t);
    assert.equal(t.LockRect(0, {}), 0);
    assert.equal(t.GetSurfaceLevel(0, level), 0);
    assert.equal(level.surface.UnlockRect(), 0);
    assert.deepEqual(invalidated.splice(0), [[id, 0, 0]]);
    assert.equal(level.surface.LockRect({}, null, 0), 0);
    assert.equal(t.UnlockRect(0), 0);
    assert.deepEqual(invalidated.splice(0), [[id, 0, 0]]);
    level.surface.release();
});

function live(t){
    const { gpu, services } = machine({});
    for (const key of ['GPUTextureUsage', 'GPUBufferUsage', 'GPUShaderStage'])
    {
        if (!globalThis[key])
        {
            globalThis[key] = {};
            t.after(()=>delete globalThis[key]);
        }
    }
    const writes = [];
    const queue = { ...gpu.queue, writeTexture(dest, src, layout, size){
        const bytes = new Uint8Array(src.buffer ?? src, (src.byteOffset ?? 0) + (layout.offset ?? 0),
            (size[1] - 1) * layout.bytesPerRow + size[0] * 4);
        writes.push({ mip: dest.mipLevel, origin: [...dest.origin], size: size.slice(0, 2),
            stride: layout.bytesPerRow, data: bytes.slice() });
    } };
    const f = rustFactory(services, (device, w, h, settings)=>
        createProbeSync(device, wasm, w, h, settings), ()=>{});
    t.after(f.closeAll);
    const root = f.make({ ...services, backend: {}, gpuDevice: { ...gpu.device, queue } });
    const out = {};
    assert.equal(root.CreateDevice({ ...PARAMETERS }, out), 0);
    const device = out.device;
    function source(format, size){
        const src = {};
        assert.equal(device.CreateOffscreenPlainSurface(size, size, format, D3DPOOL.SYSTEMMEM, src), 0);
        return src.surface;
    }
    return { device, guest: services.guest, writes, source };
}

test('UpdateSurface preserves source pitch and destination origin for a partial GPU update', t=>{
    const { device, guest, writes, source } = live(t);
    const rt = {}, tex = {}, side = {};
    const fmt = D3DFMT.A8R8G8B8;
    const src = source(fmt, 4);
    assert.equal(device.CreateRenderTarget(8, 8, fmt, false, rt), 0);
    assert.equal(device.CreateCubeTexture(8, 2, 0, fmt, D3DPOOL.DEFAULT, tex), 0);
    assert.equal(tex.texture.GetCubeMapSurface(3, 1, side), 0);
    const data = guest.view(src.base, src.pitch * 4);
    const area = { left: 1, top: 1, right: 3, bottom: 3 };
    for (const [dest, face, mip] of [[rt.surface, 0, 0], [side.surface, 3, 1]])
    {
        data.fill(0x12);
        assert.equal(device.UpdateSurface(src, null, dest, null), 0);
        data.fill(0);
        data.fill(0x42, src.pitch + 4, src.pitch + 12);
        data.fill(0x71, 2 * src.pitch + 4, 2 * src.pitch + 12);
        writes.length = 0;
        assert.equal(device.UpdateSurface(src, area, dest, { x: 2, y: 1 }), 0);
        assert.equal(writes.length, 1);
        assert.deepEqual(writes[0].origin, [2, 1, face]);
        assert.equal(writes[0].mip, mip);
        assert.equal(writes[0].stride, src.pitch);
        assert.deepEqual(writes[0].size, [2, 2]);
        assert.equal(writes[0].data[0], 0x42);
        assert.equal(writes[0].data.at(-1), 0x71);
        assert.equal(device.UpdateSurface(src, area, dest, { x: 7, y: 0 }), D3DERR_INVALIDCALL);
        assert.equal(writes.length, 1);
    }
});

test('UpdateSurface writes X8 to the implicit backbuffer and converts R5G6B5 regions', t=>{
    const { device, guest, writes, source } = live(t);
    const back = {}, rt = {};
    assert.equal(device.GetRenderTarget(0, back), 0);
    const x8 = source(D3DFMT.X8R8G8B8, 2);
    guest.view(x8.base, 4).set([1, 2, 3, 0]);
    assert.equal(device.UpdateSurface(x8, null, back.surface, { x: 2, y: 3 }), 0);
    assert.deepEqual(writes.at(-1).origin, [2, 3, 0]);
    assert.deepEqual([...writes.at(-1).data.slice(0, 4)], [1, 2, 3, 255]);
    const src = source(D3DFMT.R5G6B5, 4);
    assert.equal(device.CreateRenderTarget(8, 8, D3DFMT.R5G6B5, false, rt), 0);
    guest.view(src.base + 2, 2).set([0, 0xf8]);
    const rect = { left: 1, top: 0, right: 2, bottom: 1 };
    assert.equal(device.UpdateSurface(src, rect, rt.surface, { x: 6, y: 5 }), 0);
    assert.deepEqual(writes.at(-1).origin, [6, 5, 0]);
    assert.deepEqual([...writes.at(-1).data], [0, 0, 255, 255]);
});

test('Rust checks the visible edge of a compressed mip and rejects bad loans', ()=>{
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>
        [m.name, ()=>assert.fail('unexpected ' + m.name)]));
    const core = new WebAssembly.Instance(wasm, { gpu }).exports;
    assert.equal(core.reset(8, 8), 0);
    const fmt = D3DFMT.DXT1;
    assert.ok(core.create_image(17, 12, 12, 1, 3, 2, 0, fmt, 0, 1) > 0);
    assert.ok(core.surface_level(18, 17, 1, 0) > 0);
    const span = (x, y, w, h, pitch)=>core.surface_update_span(18, fmt, x, y, w, h, pitch);
    assert.equal(span(0, 0, 6, 6, 48), 64);
    assert.equal(span(4, 4, 2, 2, 16), 8);
    assert.equal(span(0, 0, 2, 2, 16), -1);
    assert.equal(span(1, 0, 5, 4, 16), -1);
    assert.equal(span(0, 0, 6, 6, 8), -1);
    assert.equal(span(0, 0, 6, 6, 0xffffffff), -1);
    assert.equal(span(0xffffffff, 0, 4, 4, 8), -1);
});

test('only immediate texture uploads share a bounded span for fragmented reads', ()=>{
    let value = 0;
    const { device, store } = setup({
        view(address, length, pitch, row, scratch){
            const bytes = scratch?.(length) ?? new Uint8Array(length);
            return bytes.fill(++value);
        },
    });
    function texture(width, height){
        const out = {};
        assert.equal(device.CreateTexture(width, height, 1, 0, D3DFMT.A8R8G8B8,
            D3DPOOL.MANAGED, out), 0);
        return store.identify(out.texture);
    }
    const id = texture(8, 8);
    const kept = store.readTexture(id, 0).bytes;
    const upload = (key, w = 0, h = 0)=>store.readTexture(key, 0, 0, 0, 0, w, h, true).bytes;
    const full = upload(id);
    const part = upload(id, 3, 2);
    assert.equal(part.buffer, full.buffer);
    assert.equal(part.length, 8 * 4 + 3 * 4);
    assert.equal(part[0], 3);
    assert.equal(kept[0], 1);
    const large = texture(1024, 512);
    assert.notEqual(upload(large).buffer, upload(large).buffer);
    assert.equal(upload(id).buffer, full.buffer);
});
