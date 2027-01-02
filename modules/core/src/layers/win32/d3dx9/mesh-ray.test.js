/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMeshRays } from './mesh-ray.js';
import { deviceRig } from './device.fixture.js';
import { argBytesOf } from '../../../system/signature.js';

const D3DERR_INVALIDCALL = 0x8876086c;
const UNTOUCHED = 0xdeadbeef;

/** Three triangles across the z axis, at 3, at 1 and at 2, the last of another attribute. */
const STACK = { declaration: [[0, 4, 2, 0, 0, 0]], stride: 20, vertices: 9,
    indices: [0, 1, 2, 3, 4, 5, 6, 7, 8], ranges: [[4, 0, 2, 0, 6], [9, 2, 1, 6, 3]] };

/** @param {4 | 8} pointerSize @param {Record<string, any>} [spec] */
function rig(pointerSize, spec = {}){
    const r = deviceRig({ pointerSize });
    /** @type {Uint8Array[]} */
    const given = [];
    const api = /** @type {any} */ (createMeshRays(r.host, { giveBuffer: (out, bytes)=>{
        given.push(Uint8Array.from(bytes));
        r.host.guest.setPtr(out, 0x1230);
        return 0;
    } }));
    const mesh = r.mesh({ ...STACK, ...spec });
    const { vertexData } = r.objects.get(mesh);
    [3, 1, 2].forEach((z, face)=>[[-1, -1], [3, -1], [-1, 3]].forEach(([x, y], k)=>
        r.putFloats(vertexData + (face * 3 + k) * 20, [1e9, x, y, z, 1e9])));
    const at = r.heap.allocate(96);
    const [from, towards, hit, face, u, v, far, hits, count] = [0, 12, 24, 28, 32, 36, 40, 48, 56]
        .map(offset=>at + offset);
    r.putFloats(from, [0, 1, 0]);
    r.putFloats(towards, [0, 0, 1]);
    for (let i = hit; i < at + 96; i += 4)
    {
        r.view.setUint32(i, UNTOUCHED, true);
    }
    /** @param {number} p */
    const word = p=>r.view.getUint32(p, true);
    return { r, api, mesh, given, from, towards, hit, outs: [hit, face, u, v, far, hits, count],
        read: ()=>({ hit: word(hit), face: word(face), at: r.floats(u, 3), count: word(count),
            hits: r.host.guest.ptr(hits) }), word, face, u };
}

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    for (const options of [0, 1])
    {
        test(`a ray meets a mesh: the nearest face, and every one in their order (${
            pointerSize * 8} bit, options ${options})`, async()=>{
            const { r, api, mesh, given, from, towards, outs, read } = rig(pointerSize,
                { options });
            assert.equal(argBytesOf(api.D3DXIntersect), 40);
            assert.equal(await r.call(api.D3DXIntersect, [mesh, from, towards, ...outs]), 0);
            assert.deepEqual(read(), { hit: 1, face: 1, at: [0.25, 0.5, 1], count: 3,
                hits: 0x1230 });
            const view = new DataView(given[0].buffer);
            assert.equal(given[0].length, 48);
            assert.deepEqual([0, 1, 2].map(i=>[view.getUint32(i * 16, true),
                ...[4, 8, 12].map(k=>view.getFloat32(i * 16 + k, true))]),
            [[0, 0.25, 0.5, 3], [1, 0.25, 0.5, 1], [2, 0.25, 0.5, 2]]);
            assert.equal(r.objects.get(mesh).locks, 0, 'every lock undone');
        });
    }
}

test('a subset is the first range of its attribute, its faces numbered in the mesh', async()=>{
    const { r, api, mesh, from, towards, outs, read, given } = rig(4);
    assert.equal(argBytesOf(api.D3DXIntersectSubset), 44);
    assert.equal(await r.call(api.D3DXIntersectSubset, [mesh, 9, from, towards, ...outs]), 0);
    assert.deepEqual(read(), { hit: 1, face: 2, at: [0.25, 0.5, 2], count: 1, hits: 0x1230 });
    assert.equal(given[0].length, 16);
    const other = rig(4);
    assert.equal(await other.r.call(other.api.D3DXIntersectSubset, [other.mesh, 5, other.from,
        other.towards, ...other.outs]), 0);
    assert.deepEqual([other.read().hit, other.read().count], [0, UNTOUCHED],
        'no such attribute: no hit, and no count either');
    const bare = rig(4, { ranges: [] });
    assert.equal(await bare.r.call(bare.api.D3DXIntersectSubset, [bare.mesh, 0, bare.from,
        bare.towards, ...bare.outs]), D3DERR_INVALIDCALL, 'no attribute table');
});

test('a ray that meets nothing says so and leaves the place alone', async()=>{
    const { r, api, mesh, from, towards, outs, read, given, word, face, u } = rig(4);
    r.putFloats(towards, [0, 0, -1]);
    assert.equal(await r.call(api.D3DXIntersect, [mesh, from, towards, ...outs]), 0);
    assert.deepEqual([read().hit, read().count, read().hits], [0, 0, 0]);
    assert.deepEqual([word(face), word(u)], [UNTOUCHED, UNTOUCHED]);
    assert.equal(given.length, 0);
});

test('only the hit is asked for; a mesh, a ray and the hit there have to be', async()=>{
    const { r, api, mesh, from, towards, hit, word } = rig(4);
    const none = [0, 0, 0, 0, 0, 0];
    assert.equal(await r.call(api.D3DXIntersect, [mesh, from, towards, hit, ...none]), 0);
    assert.equal(word(hit), 1);
    for (const args of [[0, from, towards, hit], [mesh, 0, towards, hit], [mesh, from, 0, hit],
        [mesh, from, towards, 0]])
    {
        assert.equal(await r.call(api.D3DXIntersect, [...args, ...none]), D3DERR_INVALIDCALL);
    }
});

test('a position has to be there, and of three floats', async()=>{
    for (const declaration of [[[0, 4, 2, 0, 3, 0]], [[0, 4, 3, 0, 0, 0]]])
    {
        const { r, api, mesh, from, towards, outs } = rig(4, { declaration });
        assert.equal(await r.call(api.D3DXIntersect, [mesh, from, towards, ...outs]),
            D3DERR_INVALIDCALL);
        assert.equal(r.objects.get(mesh).locks, 0);
    }
});

test('a face past the mesh\'s vertices is refused, and the locks undone', async()=>{
    const { r, api, mesh, from, towards, outs } = rig(4, { indices: [0, 1, 9] });
    assert.equal(await r.call(api.D3DXIntersect, [mesh, from, towards, ...outs]),
        D3DERR_INVALIDCALL);
    assert.equal(r.objects.get(mesh).locks, 0);
});
