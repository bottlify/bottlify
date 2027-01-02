/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTextureFills } from './fill-texture.js';
import { deviceRig } from './device.fixture.js';
import { FMT } from './formats.js';

const D3DERR_INVALIDCALL = 0x8876086c;

/** @param {ReturnType<typeof deviceRig>} r @param {any} [painterOf] */
const fillsOf = (r, painterOf = ()=>null)=>/** @type {any} */ (createTextureFills(r.host,
    painterOf));

test('D3DXFillTexture asks the function for each texel\'s colour at its centre', async()=>{
    const r = deviceRig();
    const tools = fillsOf(r);
    /** @type {number[][]} */
    const asked = [];
    const fill = r.guestFunction(([out, coord, size, data])=>{
        const [u, v] = r.floats(coord, 2);
        asked.push([u, v, ...r.floats(size, 2), data]);
        // Red across, green down, blue a half, alpha one.
        r.putFloats(out, [u, v, 0.5, 1]);
        return 0;
    });
    const texture = r.texture(4, 2, 0, 0, FMT.A8R8G8B8, 1);
    assert.equal(await r.call(tools.D3DXFillTexture, [texture, fill, 0x1234]), 0);
    assert.equal(asked.length, 4 * 2 + 2 * 1 + 1, 'every texel of every level');
    assert.deepEqual(asked[0], [0.125, 0.25, 0.25, 0.5, 0x1234]);
    assert.deepEqual(asked[5], [0.375, 0.75, 0.25, 0.5, 0x1234]);
    assert.deepEqual(asked.at(-1), [0.5, 0.5, 1, 1, 0x1234]);
    const level0 = r.objects.get(r.objects.get(texture).surfaces[0]);
    // B, G, R, A of the texel at (1, 1): u 0.375, v 0.75.
    assert.deepEqual([...r.memory.subarray(level0.data + 20, level0.data + 24)],
        [128, 191, 96, 255]);
    assert.equal(level0.locked, false, 'unlocked again');
});

test('D3DXFillTexture keeps row padding and packs the requested channels only', async()=>{
    const r = deviceRig();
    const tools = fillsOf(r);
    const fill = r.guestFunction(([out, coord])=>{
        const [u, v] = r.floats(coord, 2);
        r.putFloats(out, [u, v, -1, 2]);
        return 0;
    });
    for (const [format, rows] of /** @type {const} */ ([
        [111, [[0, 52, 0, 58], [0, 52, 0, 58]]],
        [112, [[0, 52, 0, 52, 0, 58, 0, 52], [0, 52, 0, 58, 0, 58, 0, 58]]],
        [FMT.A8R8G8B8, [[0, 64, 64, 255, 0, 64, 191, 255],
            [0, 191, 64, 255, 0, 191, 191, 255]]],
    ]))
    {
        const texture = r.texture(2, 2, 1, 0, format, 1);
        const level = r.objects.get(r.objects.get(texture).surfaces[0]);
        level.pitch += 4;
        level.data = r.heap.allocate(level.pitch * 2);
        const image = r.memory.subarray(level.data, level.data + level.pitch * 2);
        image.fill(0xcc);
        assert.equal(await r.call(tools.D3DXFillTexture, [texture, fill, 0]), 0);
        const pad = [0xcc, 0xcc, 0xcc, 0xcc];
        assert.deepEqual([...image], [...rows[0], ...pad, ...rows[1], ...pad]);
    }
});

test('D3DXFillTexture writes float formats from the floats, halves as the library rounds',
    async()=>{
        const r = deviceRig();
        const tools = fillsOf(r);
        const fill = r.guestFunction(([out])=>{
            r.putFloats(out, [1.5, -2, 0.1, 70000]);
            return 0;
        });
        const single = r.texture(1, 1, 1, 0, 116, 1);
        assert.equal(await r.call(tools.D3DXFillTexture, [single, fill, 0]), 0);
        const at = r.objects.get(r.objects.get(single).surfaces[0]).data;
        assert.deepEqual(r.floats(at, 4), [1.5, -2, Math.fround(0.1), 70000]);
        const half = r.texture(1, 1, 1, 0, 113, 1);
        assert.equal(await r.call(tools.D3DXFillTexture, [half, fill, 0]), 0);
        const h = r.objects.get(r.objects.get(half).surfaces[0]).data;
        assert.deepEqual([0, 1, 2, 3].map(i=>r.view.getUint16(h + i * 2, true)),
            [0x3e00, 0xc000, 0x2e66, 0x7c46], '70000 past the half range, as the library keeps it');
        assert.equal(r.call(tools.D3DXFillTexture, [0, fill, 0]), D3DERR_INVALIDCALL);
        assert.equal(r.call(tools.D3DXFillTexture, [half, 0, 0]), D3DERR_INVALIDCALL);
        const odd = r.texture(1, 1, 1, 0, 0x3159564b, 1);
        assert.equal(await r.call(tools.D3DXFillTexture, [odd, fill, 0]), D3DERR_INVALIDCALL);
        assert.equal(r.diverged.at(-1)?.[0], 'D3DXFillTexture');
    });

test('D3DXFillVolumeTexture asks the function for each texel of each slice', async()=>{
    const r = deviceRig();
    const tools = fillsOf(r);
    /** @type {number[][]} */
    const asked = [];
    const fill = r.guestFunction(([out, coord, size])=>{
        const [u, v, w] = r.floats(coord, 3);
        asked.push([u, v, w, ...r.floats(size, 3)]);
        r.putFloats(out, [u, v, w, 1]);
        return 0;
    });
    const volume = r.volumeTexture(2, 2, 2, 1, 0, FMT.A8R8G8B8, 1);
    assert.equal(await r.call(tools.D3DXFillVolumeTexture, [volume, fill, 0]), 0);
    assert.equal(asked.length, 8);
    assert.deepEqual(asked[7], [0.75, 0.75, 0.75, 0.5, 0.5, 0.5]);
    const level = r.objects.get(r.objects.get(volume).levels[0]);
    // A later fill of the working plane must not alias an earlier slice.
    for (const z of [0, 1])
    {
        const at = level.data + z * level.slicePitch;
        const blue = z === 0 ? 64 : 191;
        assert.deepEqual([...r.memory.subarray(at, at + 16)], [
            blue, 64, 64, 255, blue, 64, 191, 255,
            blue, 191, 64, 255, blue, 191, 191, 255,
        ]);
    }
    assert.equal(level.locked, false, 'unlocked again');
});

test('D3DXFillCubeTexture asks for the point of the cube each texel stands for', async()=>{
    const r = deviceRig();
    /** @type {number[][]} */
    const asked = [];
    const fill = r.guestFunction(([out, coord, size])=>{
        const point = r.floats(coord, 3);
        asked.push([...point, ...r.floats(size, 3)]);
        r.putFloats(out, [...point.map(x=>(x + 1) / 2), 1]);
        return 0;
    });
    const cube = r.cubeTexture(2, 2, 0, FMT.A8R8G8B8, 1);
    assert.equal(await r.call(fillsOf(r).D3DXFillCubeTexture, [cube, fill, 0]), 0);
    assert.equal(asked.length, 6 * 5);
    // The first texel of each face, then the last level's: the face's middle.
    assert.deepEqual([0, 1, 2, 3, 4, 5].map(face=>asked[face * 4]), [
        [1, 0.5, 0.5, 0, 1, 1], [-1, 0.5, -0.5, 0, 1, 1], [-0.5, 1, -0.5, 1, 0, 1],
        [-0.5, -1, 0.5, 1, 0, 1], [-0.5, 0.5, 1, 1, 1, 0], [0.5, 0.5, -1, 1, 1, 0]]);
    assert.deepEqual(asked.at(-1)?.slice(0, 3).map(x=>x + 0), [0, 0, -1]);
    const [top] = r.objects.get(cube).faces[2];
    const { data, locked } = r.objects.get(top);
    assert.deepEqual([...r.memory.subarray(data, data + 4)], [64, 255, 64, 255]);
    assert.equal(locked, false);
});

test('a TX fill asks a texture shader, and none of what is not one', async()=>{
    const r = deviceRig();
    const api = fillsOf(r, (/** @type {number} */ shader)=>(shader !== 0x77 ? null
        : (/** @type {number} */ out, /** @type {number} */ at)=>
            r.putFloats(out, [...r.floats(at, 3), 1])));
    const texture = r.texture(2, 1, 1, 0, FMT.A8R8G8B8, 1);
    assert.equal(r.call(api.D3DXFillTextureTX, [texture, 0x78]), D3DERR_INVALIDCALL);
    assert.equal(r.call(api.D3DXFillTextureTX, [0, 0x77]), D3DERR_INVALIDCALL);
    assert.equal(await r.call(api.D3DXFillTextureTX, [texture, 0x77]), 0);
    const { data } = r.objects.get(r.objects.get(texture).surfaces[0]);
    assert.deepEqual([...r.memory.subarray(data, data + 8)], [0, 128, 64, 255, 0, 128, 191, 255]);
    const volume = r.volumeTexture(1, 1, 2, 1, 0, FMT.A8R8G8B8, 1);
    assert.equal(await r.call(api.D3DXFillVolumeTextureTX, [volume, 0x77]), 0);
    const level = r.objects.get(r.objects.get(volume).levels[0]);
    assert.deepEqual([...r.memory.subarray(level.data, level.data + 8)],
        [64, 128, 128, 255, 191, 128, 128, 255]);
});
