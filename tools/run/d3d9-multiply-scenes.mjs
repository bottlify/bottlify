/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { background } from './d3d9-scenes.mjs';

export function multiplyScenes(){
    return [
        { name: 'control', id: 256, control: true },
        { name: 'world', id: 256 },
        { name: 'view', id: 2 },
        { name: 'projection', id: 3 },
        { name: 'world-recording', id: 256, block: true },
        { name: 'texture-control', id: 16, control: true, texture: true },
        { name: 'texture', id: 16, texture: true },
    ].map(row=>
        ({ ...row, center: row.texture && row.control ? [255, 0, 0, 255] : [0, 255, 0, 255] }));
}

/** @param {any} device @param {any} scene @param {any} guest */
export function paint(device, scene, guest){
    /** @param {any} hr */
    function ok(hr){ if (hr !== 0)
    {
        throw new Error(scene.name+' HRESULT '+hr);
    } }
    const identity = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
    const scale = identity.slice(), move = identity.slice();
    scale[0] = .5;
    move[scene.texture ? 8 : 12] = .5;
    for (const id of [256, 2, 3, 16])
        ok(device.SetTransform(id, identity));
    if (!scene.texture)

    {
        ok(device.SetTransform(scene.id, scale));
    }
    if (!scene.control)
    {
        if (scene.block)
        {
            ok(device.BeginStateBlock());
        }
        ok(device.MultiplyTransform(scene.id, move));
        if (scene.block)
        {
            /** @type {any} */
            const out = {};
            ok(device.EndStateBlock(out));
            ok(out.block.Apply());
        }
    }
    /** @type {any} */
    const made = {};
    if (scene.texture)
    {
        ok(device.CreateTexture(2, 2, 1, 0, 21, 1, made));
        /** @type {any} */
        const lock = {};
        ok(made.texture.LockRect(0, lock, null, 0));
        for (let y=0;y<2;y++)
            guest.view(lock.pBits+y*lock.Pitch, 8).set([0, 0, 255, 255, 0, 255, 0, 255]);
        ok(made.texture.UnlockRect(0));
    }
    ok(device.SetTexture(0, made.texture ?? null));
    ok(device.SetTextureStageState(0, 24, scene.texture ? 2 : 0));
    ok(device.SetRenderState(22, 1));
    ok(device.SetRenderState(137, 0));
    ok(device.SetRenderState(7, 0));
    ok(device.SetFVF(0x142));
    ok(device.Clear(0, null, 1, background, 1, 0));
    ok(device.BeginScene());
    const vertices = new Float32Array(24);
    const packed = new Uint32Array(vertices.buffer);
    for (let i=0;i<4;i++)
    {
        vertices.set([i&1 ? 1 : -1, i&2 ? -1 : 1, .25, 0, .25, .25], 6*i);
        packed[6*i+3] = scene.texture ? 0xffffffff : 0xff00ff00;
    }
    ok(device.DrawPrimitiveUP(5, 2, new Uint8Array(vertices.buffer), 24));
    ok(device.EndScene());
}
