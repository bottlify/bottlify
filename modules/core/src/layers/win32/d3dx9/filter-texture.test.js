/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NoRoom } from '@bottlify/cellar';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { liesIn } from '../../../system/buffer-now.js';
import { argBytesOf } from '../../../system/signature.js';
import { texelsOf } from '../images-rust/texels.js';
import { deviceRig } from './device.fixture.js';
import { createFilterTexture } from './filter-texture.js';
import { FMT } from './formats.js';
import { D3DX_DEFAULT } from './image-levels.js';

const D3DERR_INVALIDCALL = 0x8876086c;

/** @param {ReturnType<typeof deviceRig>} r */
const filterOf = r=>createFilterTexture(r.host, ()=>assert.fail('no surface is loaded'));

/** A surface's texels, packed. @param {ReturnType<typeof deviceRig>} r @param {number} at */
const bytesOf = (r, at)=>{
    const surface = r.objects.get(at);
    return [...r.memory.subarray(surface.data, surface.data + surface.pitch * surface.height)];
};

test('D3DXFilterTexture makes each level below the source from the one above, a box of two by'
    + ' two', async()=>{
    const r = deviceRig();
    const filter = filterOf(r);
    const texture = r.texture(4, 2, 0, 0, FMT.A8R8G8B8, 1);
    const [top, second, third] = r.objects.get(texture).surfaces;
    r.memory.set([0, 0, 0, 0, 4, 8, 12, 16, 100, 100, 100, 100, 50, 50, 50, 50,
        8, 8, 8, 8, 4, 0, 4, 0, 0, 0, 0, 0, 10, 10, 10, 10], r.objects.get(top).data);
    r.memory.fill(0xee, r.objects.get(third).data, r.objects.get(third).data + 4);
    assert.equal(argBytesOf(filter), 16);
    assert.equal(await r.call(filter, [texture, 0, D3DX_DEFAULT,
        D3DX_DEFAULT]), 0);
    assert.deepEqual(bytesOf(r, second), [4, 4, 6, 6, 40, 40, 40, 40], 'each the mean, rounded');
    assert.deepEqual(bytesOf(r, third), [22, 22, 23, 23], 'from the second, not the first');
    assert.deepEqual(r.calls.filter(c=>c[0] === 'LockRect').map(c=>[c[1], c[4]]),
        [[0, 0x10], [1, 0], [2, 0]], 'the source only read');

    r.memory.fill(0, r.objects.get(third).data, r.objects.get(third).data + 4);
    assert.equal(await r.call(filter, [texture, 0, 1, 5]), 0);
    assert.deepEqual(bytesOf(r, third), [22, 22, 23, 23], 'from level one down');
    assert.deepEqual(bytesOf(r, top).slice(0, 4), [0, 0, 0, 0], 'the source untouched');
});

test('D3DXFilterTexture has the device stretch the levels of a render target, which do not lock',
    async()=>{
        for (const [asked, sampled] of [[3, 2], [D3DX_DEFAULT, 2], [2, 1]])
        {
            const r = deviceRig();
            const filter = filterOf(r);
            const cube = r.cubeTexture(4, 3, 1, FMT.A8R8G8B8, 0);
            assert.equal(await r.call(filter, [cube, 0, 0, asked]), 0);
            const { faces } = r.objects.get(cube);
            assert.deepEqual(r.calls.filter(c=>c[0] === 'StretchRect').map(c=>c.slice(1)),
                faces.flatMap((/** @type {number[]} */ [a, b, c])=>[[a, 0, b, 0, sampled],
                    [b, 0, c, 0, sampled]]));
            assert.ok(!r.calls.some(c=>c[0] === 'LockRect'));
            assert.ok(faces.flat().every((/** @type {number} */ at)=>r.objects.get(at).refs === 1));
            assert.equal(r.objects.get(r.device).refs, 1);
        }
    });

test('D3DXFilterTexture copies a render target\'s levels through memory where no stretch is made',
    async()=>{
        const r = deviceRig();
        const callGuest = r.host.callGuest;
        r.host.callGuest = async call=>(call.entry === 0xe0000 + 34 ? 0x8876086c
            : callGuest(call));
        /** @type {number[][]} */
        const loads = [];
        const filter = createFilterTexture(r.host, args=>{
            loads.push(args);
            return 0;
        });
        const texture = r.texture(4, 4, 2, 1, FMT.A8R8G8B8, 0);
        const [above, below] = r.objects.get(texture).surfaces;
        assert.equal(await r.call(filter, [texture, 0, 0, 2]), 0);
        assert.deepEqual(loads, [[below, 0, 0, above, 0, 0, 2, 0]]);
    });

test('D3DXFilterTexture filters every face of a cube texture and refuses what it cannot',
    async()=>{
        const r = deviceRig();
        const filter = filterOf(r);
        const cube = r.cubeTexture(2, 2, 0, FMT.X8R8G8B8, 1);
        const faces = r.objects.get(cube).faces;
        faces.forEach((/** @type {number[]} */ levels, /** @type {number} */ n)=>
            r.memory.fill(n * 10, r.objects.get(levels[0]).data,
                r.objects.get(levels[0]).data + 16));
        assert.equal(await r.call(filter, [cube, 0, 0, 2]), 0);
        faces.forEach((/** @type {number[]} */ levels, /** @type {number} */ n)=>
            assert.deepEqual(bytesOf(r, levels[1]), [n * 10, n * 10, n * 10, 255],
                `face ${n}, made opaque as X8R8G8B8 is`));
        assert.ok(r.calls.some(c=>c[0] === 'LockRect' && c[1] === 5 && c[2] === 1),
            'the face named before the level');

        const texture = r.texture(2, 2, 2, 0, FMT.A8R8G8B8, 1);
        assert.equal(await r.call(filter, [texture, 0, 2, D3DX_DEFAULT]),
            D3DERR_INVALIDCALL, 'no third level');
        assert.equal(r.call(filter, [texture, 0, 0, 0]), D3DERR_INVALIDCALL,
            'no filter');
        assert.equal(r.call(filter, [texture, 0, 0, 6]), D3DERR_INVALIDCALL);
        assert.equal(r.call(filter, [0, 0, 0, 5]), D3DERR_INVALIDCALL);
        const pairs = r.texture(2, 2, 2, 0, FMT.YUY2, 1);
        assert.equal(await r.call(filter, [pairs, 0, 0, 5]), 0x80004001);
        assert.match(r.diverged.flat().join(' '), /format 844715353 is not one a filter writes/);
    });

test('filter unlocks and releases its plane on refusal or a failed destination write', async()=>{
    const r = deviceRig();
    const run = await trackedRun();
    const guest = r.host.guest;
    const filter = filterOf(r);
    const texture = r.texture(4, 2, 0, 0, FMT.A8R8G8B8, 1);
    const [top, next] = r.objects.get(texture).surfaces;
    const filtered = ()=>r.call(filter, [texture, 0, 0, D3DX_DEFAULT]);
    Object.assign(guest, { run: { ...run, place: ()=>{
        throw new NoRoom('surface', 32, 'not-ready');
    } } });
    assert.equal(await filtered(), 0x8007000e);
    assert.equal(r.objects.get(top).locked, false);
    Object.assign(guest, { run });
    const set = guest.setBytes;
    guest.setBytes = (at, bytes)=>{
        if (at === r.objects.get(next).data)
        {
            assert.ok(liesIn(bytes, run.memory));
            assert.equal(run.count(), 3, 'two planes, and the command of the run\'s texels');
            throw new Error('forced write failure');
        }
        set(at, bytes);
    };
    await assert.rejects(filtered(), /forced write failure/);
    assert.equal(r.objects.get(next).locked, false);
    texelsOf(run).dispose();
    run.close();
});

test('a volume is filtered in all three directions, in any format there is', async()=>{
    for (const pointerSize of /** @type {const} */ ([4, 8]))
    {
        const r = deviceRig({ pointerSize });
        const R32F = 114;
        const volume = r.volumeTexture(2, 2, 2, 2, 0, R32F, 1);
        const [top, next] = r.objects.get(volume).levels.map((/** @type {number} */ at)=>
            r.objects.get(at));
        r.putFloats(top.data, [1, 2, 3, 4, 5, 6, 7, 8]);
        assert.equal(await r.call(filterOf(r), [volume, 0, 0, D3DX_DEFAULT]), 0);
        assert.equal(r.host.guest.f32(next.data), 4.5);
        assert.equal(next.locked, false);
    }
});

test('a texture that does not lock is left as it is, and said', async()=>{
    const r = deviceRig();
    const texture = r.texture(4, 4, 0, 0, FMT.A8R8G8B8, 0);
    r.objects.get(r.objects.get(texture).surfaces[0]).unlockable = true;
    assert.equal(await r.call(filterOf(r), [texture, 0, 0, D3DX_DEFAULT]), 0);
    assert.match(r.diverged.flat().join(' '), /will not lock/);
});
