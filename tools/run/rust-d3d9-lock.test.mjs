/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resources } from '../../modules/core/src/layers/graphics/d3d9-core/live/resources.mjs';
import { machine,
    PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { D3DFMT, D3DPOOL,
    D3DERR_INVALIDCALL } from '../../modules/core/src/layers/graphics/d3d9/constants.js';

const format = D3DFMT.A8R8G8B8;
const area = { left: 1, top: 1, right: 3, bottom: 3 };
function fixture(replayed = false){
    const { services } = machine({});
    // In-place playback lends destination rows. The recording has already
    // copied them, and the original source may no longer be valid.
    const guest =
        replayed ? Object.create(services.guest, { copy: { value(){} } }) : services.guest;
    const root =
        createDirect3D9({ ...services, guest, backend: undefined, renderedElsewhere: true });
    /** @type {any} */
    const out = {};
    assert.equal(root.CreateDevice(PARAMETERS, out), 0);
    const { device } = out;
    /** @type {any[]} */
    const reads = [];
    /** @type {any[]} */
    const writes = [];
    const probe = {
        createRenderTarget(){}, setDefaultSurfaces(){}, colorFill(){},
        /** @param {any} bytes @param {any} ram @param {any} at @param {any} desc */
        writeTarget(bytes, ram, at, desc){
            assert.equal(desc.Format, format);
            ram.setBytes(at, bytes);
        },
        /**
         * @param {any} id @param {any} backend @param {number} width @param {number} height
         * @param {any} locked @param {(pixels: Uint8Array) => void} consume
         */
        async readTarget(id, backend, width, height, locked, consume){
            reads.push(id);
            consume(new Uint8Array(width * height * 4).fill(reads.length));
        },
        /**
         * @param {any} id @param {any} f @param {any} x @param {any} y @param {number} w
         * @param {number} h @param {any} ram @param {number} at @param {number} pitch
         */
        updateSurface(id, f, x, y, w, h, ram, at, pitch){
            const first = ram.view(at, 1)[0], last = ram.view(at + (h-1)*pitch + w*4 - 1, 1)[0];
            writes.push({ id, f, x, y, w, h, at, pitch, first, last });
        },
    };
    const store = resources(device, guest, probe, {}, {}, PARAMETERS, replayed);
    /** @type {any} */
    const target = {};
    assert.equal(device.CreateRenderTarget(8, 8, format, true, target), 0);
    const surface = target.surface;
    return { device, guest, reads, writes, surface, id: store.identify(surface) };
}

test('LockRect reads once until a GPU write, respecting readonly and refusing nested locks',
    async()=>{
        const { device, guest, reads, writes, surface, id } = fixture();
        for (const n of [1, 1, 2])
        {
            if (n === 2)
            {
                assert.equal(device.ColorFill(surface, null, 0xff002244), 0);
            }
            /** @type {any} */
            const lock = {};
            assert.equal(await surface.LockRect(lock, area, 0x10), 0);
            assert.equal(guest.view(lock.pBits, 1)[0], n);
            assert.equal(await surface.LockRect({}, area, 0), D3DERR_INVALIDCALL);
            assert.equal(surface.UnlockRect(), 0);
        }
        assert.deepEqual(reads, [id, id]);
        assert.deepEqual(writes, []);
    });

test('UnlockRect uploads the exact guest rectangle and preserves the pitch', async()=>{
    const { guest, writes, surface, id } = fixture();
    /** @type {any} */
    const lock = {};
    assert.equal(await surface.LockRect(lock, area, 0), 0);
    guest.view(lock.pBits, 8).fill(0xa5);
    guest.view(lock.pBits + lock.Pitch, 8).fill(0xb6);
    assert.equal(surface.UnlockRect(), 0);
    assert.deepEqual(writes, [{ id, f: format, x: 1, y: 1, w: 2, h: 2, at: lock.pBits,
        pitch: lock.Pitch, first: 0xa5, last: 0xb6 }]);
});

for (const replayed of [true, false])
{
    test('UpdateSurface uses the ' + (replayed ? 'lent destination' : 'direct source') + ' rows',
        ()=>{
            const { device, guest, writes, surface, id } = fixture(replayed);
            /** @type {any} */
            const out = {};
            assert.equal(device.CreateOffscreenPlainSurface(4, 4, format, D3DPOOL.SYSTEMMEM, out),
                0);
            const source = out.surface;
            const to = surface.base + surface.pitch + 8;
            const from = source.base + source.pitch + 4;
            const at = replayed ? to : from;
            const pitch = replayed ? surface.pitch : source.pitch;
            assert.notEqual(surface.pitch, source.pitch);
            guest.view(at, 8).fill(0x64);
            guest.view(at + pitch, 8).fill(0x75);
            assert.equal(device.UpdateSurface(source, area, surface, { x: 2, y: 1 }), 0);
            assert.deepEqual(writes, [{ id, f: format, x: 2, y: 1, w: 2, h: 2, at, pitch,
                first: 0x64, last: 0x75 }]);
        });
}
