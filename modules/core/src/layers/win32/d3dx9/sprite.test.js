/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SPRITE, createSprites } from './sprite.js';
import { deviceRig } from './device.fixture.js';

const D3DERR_INVALIDCALL = 0x8876086c;

/** @param {4 | 8} [pointerSize] */
async function setup(pointerSize = 4){
    const r = deviceRig({ pointerSize });
    const sprites = createSprites(r.host);
    const out = r.heap.allocate(pointerSize);
    assert.equal(await r.call({ handler: sprites.create }, [r.device, out]), 0);
    const pointer = r.view.getUint32(out, true);
    const object = sprites.objectAt(pointer);
    const texture = r.texture(64, 32, 1, 0, 21, 1);
    const other = r.texture(16, 16, 1, 0, 21, 1);
    r.calls.length = 0;
    /** @param {string} name @param {number[]} args */
    const invoke = (name, args = [])=>r.invoke(sprites.sprite, name, object, args);
    /** @param {number[]} values */
    const floatsAt = values=>{
        const at = r.heap.allocate(values.length * 4);
        r.putFloats(at, values);
        return at;
    };
    /** The vertices of each draw: x, y, z, colour, u, v. */
    const draws = ()=>r.calls.filter(c=>c[0] === 'DrawPrimitiveUP').map(([, type, count, at,
        stride])=>({ type, count, stride, vertices: Array.from({ length: count * 3 }, (_, k)=>[
        ...r.floats(at + k * stride, 3), r.view.getUint32(at + k * stride + 12, true),
        ...r.floats(at + k * stride + 16, 2)]) }));
    const refs = (/** @type {number} */ at)=>r.objects.get(at).refs;
    return { r, sprites, pointer, texture, other, invoke, floatsAt, draws, refs };
}

for (const width of /** @type {const} */ ([4, 8]))
{
    test(`a sprite holds its device to its last Release and its textures to the flush (${width}`
        + ' bytes a pointer)', async()=>{
        const { r, pointer, texture, other, invoke, refs } = await setup(width);
        assert.equal(refs(r.device), 2, 'one more than the program\'s');
        assert.equal(await invoke('Begin', [0]), 0);
        for (const drawn of [texture, texture, other])
        {
            assert.equal(await invoke('Draw', [drawn, 0, 0, 0, 0xffffffff]), 0);
        }
        assert.deepEqual([refs(texture), refs(other)], [3, 2], 'a reference a Draw');
        assert.equal(await invoke('Flush'), 0);
        assert.deepEqual([refs(texture), refs(other)], [1, 1]);
        await invoke('Draw', [texture, 0, 0, 0, 0xffffffff]);
        // Released between Draw and End: nothing is left held.
        assert.equal(await r.method(pointer, 2, []), 0);
        assert.deepEqual([refs(texture), refs(r.device)], [1, 1]);
        const block = [...r.objects.values()].find(o=>o.kind === 'block');
        assert.equal(block.refs, 0, 'the state block too');
    });

    test(`a reset forgets Begin; DO_NOT_ADDREF_TEXTURE takes no reference (${width} bytes a`
        + ' pointer)', async()=>{
        const { texture, invoke, refs } = await setup(width);
        assert.equal(await invoke('OnLostDevice'), 0);
        assert.equal(await invoke('OnLostDevice'), 0);
        assert.equal(await invoke('OnResetDevice'), 0);
        await invoke('Begin', [0]);
        await invoke('Draw', [texture, 0, 0, 0, 0]);
        assert.equal(await invoke('OnResetDevice'), 0);
        assert.equal(refs(texture), 1);
        assert.equal(await invoke('End'), D3DERR_INVALIDCALL);
        assert.equal(await invoke('Begin', [SPRITE.DO_NOT_ADDREF_TEXTURE]), 0);
        await invoke('Draw', [texture, 0, 0, 0, 0]);
        assert.equal(refs(texture), 1);
        assert.equal(await invoke('End'), 0);
        assert.equal(refs(texture), 1);
    });
}

test('a large sprite batch stays one draw across record-aligned guest writes', async()=>{
    const { r, texture, invoke, floatsAt, draws } = await setup();
    assert.equal(await invoke('Begin', [0]), 0);
    const pos = floatsAt([1, 2, 0]);
    for (let i = 0; i < 520; i++)
    {
        r.view.setFloat32(pos, i, true);
        assert.equal(await invoke('Draw', [texture, 0, 0, pos, 0xff000000 + i]), 0);
    }
    assert.equal(await invoke('End'), 0);
    const [draw, ...more] = draws();
    assert.equal(more.length, 0);
    assert.equal(draw.count, 1040);
    for (const i of [0, 389, 390, 519])
    {
        assert.deepEqual(draw.vertices[i * 6], [i, 2, 0, 0xff000000 + i, 0, 0]);
    }
});

test('a batch saves the device\'s state, sets its own once, draws a run of one texture at once'
    + ' and puts the state back', async()=>{
    const { r, texture, other, invoke, floatsAt, draws } = await setup();
    assert.equal(await invoke('Begin', [SPRITE.ALPHABLEND]), 0);
    const names = r.calls.map(c=>c[0]);
    assert.equal(names[0], 'CreateStateBlock');
    const states = new Map(r.calls.filter(c=>c[0] === 'SetRenderState').map(c=>[c[1], c[2]]));
    assert.deepEqual([states.get(27), states.get(15), states.get(22)], [1, 1, 1],
        'blended, alpha tested, culled nowhere');
    assert.deepEqual([states.has(7), states.has(14)], [false, false],
        'the depth states stay the program\'s');
    await invoke('End');
    r.calls.length = 0;
    await invoke('Begin', [0]);
    assert.deepEqual(r.calls.filter(c=>c[0] === 'SetRenderState' && [15, 27].includes(c[1]))
        .map(c=>[c[1], c[2]]), [[15, 1], [27, 0]], 'tested by alpha, blended or not');
    const center = floatsAt([32, 16, 0]);
    const position = floatsAt([100, 50, 0]);
    assert.equal(await invoke('Draw', [texture, 0, center, position, 0xff112233]), 0);
    const rect = r.heap.allocate(16);
    new Int32Array(r.memory.buffer, rect, 4).set([0, 0, 32, 16]);
    assert.equal(await invoke('Draw', [texture, rect, 0, position, 0x80ffffff]), 0);
    await invoke('Draw', [other, 0, 0, 0, 0xffffffff]);
    r.calls.length = 0;
    assert.equal(await invoke('End'), 0);
    assert.ok(!r.calls.some(c=>c[0] === 'SetRenderState'),
        'a state the program set after Begin is what the sprites are drawn under');
    const [first, second] = draws();
    assert.deepEqual([first.type, first.count, first.stride, second.count], [4, 4, 24, 2]);
    assert.deepEqual(first.vertices[0], [68, 34, 0, 0xff112233, 0, 0]);
    assert.deepEqual(first.vertices[4].slice(0, 2), [132, 66]);
    assert.deepEqual(first.vertices[10].slice(4), [0.5, 0.5]);
    assert.deepEqual(r.calls.filter(c=>c[0] === 'SetTexture').map(c=>c[2]), [texture, other]);
    assert.deepEqual(r.calls.slice(-2).map(c=>c[0]), ['Apply', 'Release']);
});

test('Begin maps a unit to a pixel of the viewport, but not in object space', async()=>{
    const { r, invoke } = await setup();
    /** @type {Map<number, number[]>} */
    const transforms = new Map();
    const callGuest = r.host.callGuest;
    r.host.callGuest = call=>{
        if (call.entry === 0xe0000 + 44)
        {
            transforms.set(call.args[1], r.floats(call.args[2], 16));
        }
        return callGuest(call);
    };
    await invoke('Begin', [0]);
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    assert.deepEqual([transforms.get(256), transforms.get(2)], [identity, identity]);
    // D3DXMatrixOrthoOffCenterLH(0.5, 640.5, 480.5, 0.5, 0, 1).
    const expected = [2 / 640, 0, 0, 0, 0, -2 / 480, 0, 0, 0, 0, 1, 0, -641 / 640, 481 / 480, 0, 1];
    transforms.get(3)?.forEach((value, i)=>assert.ok(Math.abs(value - expected[i]) < 1e-6, `${i}`));
    await invoke('End');
    transforms.clear();
    await invoke('Begin', [SPRITE.OBJECTSPACE]);
    assert.equal(transforms.size, 0);
});

test('the sprite transform moves every corner whole, and a billboard lies across the view',
    async()=>{
        const { texture, invoke, floatsAt, draws } = await setup();
        await invoke('SetTransform', [floatsAt([0, 2, 0, 0, -2, 0, 0, 0, 0, 0, 3, 0, 5, 6, 7, 1])]);
        await invoke('Begin', [SPRITE.OBJECTSPACE]);
        await invoke('Draw', [texture, 0, 0, floatsAt([1, 2, 4]), 0]);
        await invoke('Flush');
        // (x, y, z) -> (5 - 2y, 6 + 2x, 7 + 3z)
        assert.deepEqual(draws()[0].vertices[4].slice(0, 3), [5 - 68, 6 + 130, 19]);
        await invoke('End');
        await invoke('SetTransform', [floatsAt([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])]);
        // A view looking along +X: across it is -Z, up is Y.
        await invoke('SetWorldViewLH', [0,
            floatsAt([0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 0, 1])]);
        await invoke('Begin', [SPRITE.OBJECTSPACE | SPRITE.BILLBOARD]);
        await invoke('Draw', [texture, 0, floatsAt([32, 16, 0]), 0, 0]);
        await invoke('End');
        assert.deepEqual(draws()[1].vertices[0].slice(0, 3), [0, -16, 32]);
        assert.deepEqual(draws()[1].vertices[4].slice(0, 3), [0, 16, -32]);
    });

test('the sort flags order the queue by texture or by depth, equals as they were drawn',
    async()=>{
        const { r, texture, other, invoke, floatsAt, draws } = await setup();
        const queue = [[texture, 0.5, 1], [other, 0.25, 2], [texture, 0.75, 3], [other, 0.5, 4]];
        const more = [texture, 0.5, 5];
        const orders = [[SPRITE.SORT_TEXTURE, [1, 3, 2, 4]],
            [SPRITE.SORT_DEPTH_FRONTTOBACK, [2, 1, 4, 3]],
            [SPRITE.SORT_DEPTH_BACKTOFRONT, [3, 1, 4, 2]], [0, [1, 2, 3, 4]],
            // By texture beside a depth: among those of one depth alone.
            [SPRITE.SORT_DEPTH_FRONTTOBACK | SPRITE.SORT_TEXTURE, [2, 1, 5, 4, 3]]];
        for (const [flags, expected] of /** @type {[number, number[]][]} */ (orders))
        {
            await invoke('Begin', [flags]);
            const both = (flags & SPRITE.SORT_TEXTURE) !== 0 && flags !== SPRITE.SORT_TEXTURE;
            for (const [drawn, z, color] of both ? [...queue, more] : queue)
            {
                await invoke('Draw', [drawn, 0, 0, floatsAt([0, 0, z]), color]);
            }
            r.calls.length = 0;
            await invoke('End');
            assert.deepEqual(draws().flatMap(d=>d.vertices.filter((_, k)=>k % 6 === 0)
                .map(v=>v[3])), expected, `flags ${flags}`);
        }
    });

test('a sprite out of a Begin refuses to draw; DONOTSAVESTATE makes no state block', async()=>{
    const { r, sprites, texture, invoke } = await setup();
    assert.equal(await invoke('Draw', [texture, 0, 0, 0, 0]), D3DERR_INVALIDCALL);
    assert.equal(await invoke('Flush'), D3DERR_INVALIDCALL);
    await invoke('Begin', [SPRITE.DONOTSAVESTATE]);
    assert.equal(await invoke('Begin', [0]), D3DERR_INVALIDCALL);
    await invoke('End');
    assert.equal(r.calls.filter(c=>c[0] === 'CreateStateBlock').length, 0);
    assert.equal(await r.call({ handler: sprites.create }, [0, 16]), D3DERR_INVALIDCALL);
    assert.equal(await r.call({ handler: sprites.create }, [r.device, 0]), D3DERR_INVALIDCALL);
});
