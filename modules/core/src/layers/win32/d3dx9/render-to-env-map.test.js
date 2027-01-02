/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRenderToEnvMap } from './render-to-env-map.js';
import { createTextureTools } from './texture-tools.js';
import { deviceRig } from './device.fixture.js';

const D3DERR_INVALIDCALL = 0x8876086c;
const E_NOTIMPL = 0x80004001;
const D3DFMT_A8R8G8B8 = 21;
const D3DFMT_D16 = 80;
const TARGET = 1;

/** @param {4 | 8} pointerSize @param {number[]} [asked]  size, levels, format, depth, its format */
async function setup(pointerSize, asked = [64, 0, D3DFMT_A8R8G8B8, 1, D3DFMT_D16]){
    const r = deviceRig({ pointerSize, caps: { textureCaps: 0x800 } });
    /** @type {number[][]} */
    const filtered = [];
    const maps = createRenderToEnvMap(r.host, { loadSurface: ()=>0,
        checkCube: createTextureTools(r.host).D3DXCheckCubeTextureRequirements.handler,
        filterTexture: args=>{
            filtered.push(args);
            return 0;
        } });
    const out = r.heap.allocate(pointerSize);
    assert.equal(await r.call({ handler: maps.create }, [r.device, ...asked, out]), 0);
    const pointer = r.view.getUint32(out, true);
    const object = maps.objectAt(pointer);
    /** @param {string} name @param {number[]} args */
    const invoke = (name, args = [])=>r.invoke(maps.renderToEnvMap, name, object, args);
    const device = r.objects.get(r.device);
    return { r, maps, pointer, invoke, filtered, device, backBuffer: device.target,
        depth: device.depth };
}

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    test(`the faces of a cube map are drawn one after another, its levels made at the end (${
        pointerSize} bytes a pointer)`, async()=>{
        const { r, pointer, invoke, filtered, device, backBuffer, depth } = await setup(
            pointerSize);
        const cube = r.cubeTexture(64, 0, TARGET, D3DFMT_A8R8G8B8, 0);
        assert.equal(await invoke('End', [1]), D3DERR_INVALIDCALL);
        assert.equal(await invoke('Face', [0, 1]), D3DERR_INVALIDCALL);
        assert.equal(await invoke('BeginCube', [cube]), 0);
        assert.equal(device.target, backBuffer, 'nothing is drawn into before a face');
        assert.equal(await invoke('BeginCube', [cube]), D3DERR_INVALIDCALL);
        for (let face = 0; face < 6; face++)
        {
            assert.equal(await invoke('Face', [face, 1]), 0);
            assert.equal(device.target, r.objects.get(cube).faces[face][0]);
            assert.equal(r.objects.get(device.depth).format, D3DFMT_D16);
        }
        assert.equal(await invoke('Face', [6, 1]), D3DERR_INVALIDCALL);
        assert.equal(await invoke('End', [3]), 0);
        assert.deepEqual([device.target, device.depth], [backBuffer, depth]);
        assert.deepEqual(filtered, [[cube, 0, 0, 3]]);
        assert.equal(r.objects.get(cube).refs, 1);
        for (const [face] of r.objects.get(cube).faces)
        {
            assert.equal(r.objects.get(face).refs, 1);
        }
        assert.equal(await r.method(pointer, 2, []), 0);
        assert.equal(r.objects.get(r.device).refs, 1);
    });
}

test('an object is made for what the device can make, and takes no other cube map', async()=>{
    const { r, invoke } = await setup(4, [0xffffffff, 0xffffffff, 0, 0, 20]);
    const desc = r.heap.allocate(20);
    assert.equal(await invoke('GetDesc', [0]), D3DERR_INVALIDCALL);
    assert.equal(await invoke('GetDesc', [desc]), 0);
    assert.deepEqual([...new Uint32Array(r.memory.buffer, desc, 5)], [256, 9, 21, 0, 20]);
    for (const [edge, format] of [[64, 21], [256, 22]])
    {
        assert.equal(await invoke('BeginCube', [r.cubeTexture(edge, 1, TARGET, format, 0)]),
            D3DERR_INVALIDCALL);
    }
    assert.equal(await invoke('BeginCube', [0]), D3DERR_INVALIDCALL);
});

test('a sphere, a hemisphere and a paraboloid map are refused aloud', async()=>{
    const { r, invoke } = await setup(4);
    for (const [name, count] of /** @type {[string, number][]} */ ([['BeginSphere', 1],
        ['BeginHemisphere', 2], ['BeginParabolic', 2]]))
    {
        assert.equal(await invoke(name, new Array(count).fill(0)), D3DERR_INVALIDCALL);
        assert.equal(await invoke(name, new Array(count).fill(16)), E_NOTIMPL);
    }
    assert.deepEqual(r.diverged.map(([api])=>api), ['BeginSphere', 'BeginHemisphere',
        'BeginParabolic'].map(name=>`ID3DXRenderToEnvMap::${name}`));
});
