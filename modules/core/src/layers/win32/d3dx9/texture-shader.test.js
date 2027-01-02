/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD3dxFunctions } from './functions.js';
import { deviceRig } from './device.fixture.js';
import { FMT } from './formats.js';
import { comment, ctab, reg } from './preshader.fixture.js';
import { freshSpace } from '../../cache/testing.fixture.js';

const [CTAB, FXLC] = [0x42415443, 0x434c5846];
const D3DERR_INVALIDCALL = 0x8876086c;
const D3DXERR_INVALIDDATA = 0x88760b59;
/** ID3DXTextureShader's slots. */
const SLOT = { Release: 2, GetFunction: 3, GetConstantBuffer: 4, GetDesc: 5, GetConstant: 7,
    GetConstantByName: 8, SetVector: 18 };

/** oc0.xyz = position.xyz * tint.xyz; oc0.w = size.x + tint.w */
const PROGRAM = [0x54580100, ...comment(CTAB, ctab([['spare', 0], ['tint', 1]])),
    ...comment(FXLC, [2,
        0x20500003, 2, ...reg(3, 0), ...reg(2, 4), ...reg(4, 0),
        0x20400001, 2, ...reg(3, 4), ...reg(2, 7), ...reg(4, 3)]),
    0x0000ffff];

/** @param {4 | 8} pointerSize @param {number[]} [words] */
function rig(pointerSize, words = PROGRAM){
    const r = deviceRig({ pointerSize });
    const api = /** @type {any} */ (createD3dxFunctions({ ...r.host,
        compiles: freshSpace('d3dx-compiles'), images: freshSpace('d3dx-images') }));
    const code = r.heap.allocate(words.length * 4);
    words.forEach((word, i)=>r.view.setUint32(code + i * 4, word, true));
    const out = r.heap.allocate(8);
    return { r, api, code, out, ptr: r.host.guest.ptr };
}

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    test(`a texture shader fills a texture from its place, its size and its constants (${
        pointerSize * 8} bit)`, async()=>{
        const { r, api, code, out, ptr } = rig(pointerSize);
        assert.equal(await r.call(api.D3DXCreateTextureShader, [code, out]), 0);
        const shader = ptr(out);
        const call = (/** @type {number} */ slot, /** @type {number[]} */ ...args)=>
            r.method(shader, slot, args);

        assert.equal(await call(SLOT.GetConstantBuffer, out), 0);
        const buffer = ptr(out);
        const [data, size] = [await r.method(buffer, 3, []), await r.method(buffer, 4, [])];
        assert.equal(size, 2 * 16);
        const given = r.heap.allocate(16);
        r.putFloats(given, [1, 0.5, 1, 0.25]);
        const name = r.heap.allocate(8);
        r.memory.set([...'tint\0'].map(c=>c.charCodeAt(0)), name);
        assert.equal(await call(SLOT.SetVector, await call(SLOT.GetConstantByName, 0, name),
            given), 0);
        assert.deepEqual(r.floats(data, 8), [0, 0, 0, 0, 1, 0.5, 1, 0.25]);

        const texture = r.texture(2, 1, 1, 0, FMT.A8R8G8B8, 1);
        assert.equal(await r.call(api.D3DXFillTextureTX, [texture, shader]), 0);
        const level = r.objects.get(r.objects.get(texture).surfaces[0]).data;
        assert.deepEqual([...r.memory.subarray(level, level + 8)],
            [0, 64, 64, 191, 0, 64, 191, 191]);
        await r.method(buffer, SLOT.Release, []);

        assert.equal(await call(SLOT.GetFunction, out), 0);
        const held = ptr(out);
        assert.equal(await r.method(held, 4, []), PROGRAM.length * 4);
        await r.method(held, SLOT.Release, []);
        await call(SLOT.Release);
        assert.ok(r.published(held).destroyed, 'the function goes with the last that holds it');
    });
}

test('what is no texture shader is refused, the pointer left alone', async()=>{
    const { r, api, code, out } = rig(4, [0xfffe0200, 0x0000ffff]);
    r.view.setUint32(out, 0xdeadbeef, true);
    const create = api.D3DXCreateTextureShader;
    assert.equal(r.call(create, [code, out]), D3DXERR_INVALIDDATA);
    assert.equal(r.call(create, [0, out]), D3DERR_INVALIDCALL);
    assert.equal(r.call(create, [code, 0]), D3DERR_INVALIDCALL);
    assert.equal(r.view.getUint32(out, true), 0xdeadbeef);
});

test('a fragment linker holds its device, has no fragments and refuses to take any', async()=>{
    const { r, api, code, out, ptr } = rig(4);
    for (const [name, args] of /** @type {[string, number[]][]} */ ([
        ['D3DXCreateFragmentLinker', [r.device, 1024, out]],
        ['D3DXCreateFragmentLinkerEx', [r.device, 1024, 0, out]]]))
    {
        assert.equal(await r.call(api[name], args), 0);
        const linker = ptr(out);
        assert.equal(r.objects.get(r.device).refs, 2);
        assert.equal(await r.method(linker, 4, []), 0);
        assert.equal(await r.method(linker, 8, [code]), 0x80004001);
        assert.match(r.diverged.at(-1)?.[1] ?? '', /fragments/);
        await r.method(linker, 2, []);
        assert.equal(r.objects.get(r.device).refs, 1);
    }
});
