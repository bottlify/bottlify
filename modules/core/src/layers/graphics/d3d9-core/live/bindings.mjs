/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { commandSlot } from '../../d3d9/commands.js';

/**
 * Save the COM methods before installing the public wrappers. They have no
 * GPU backend. Rust sends only the bindings that survive a batch, renames
 * and scene transitions. Pure getters run on the recording side.
 *
 * @param {any} device
 */
export function bindings(device){
    /** @type {any[]} */
    const setters = [];
    /** @param {string} name @param {any} call */
    function bind(name, call){
        setters[commandSlot(name)] = call;
    }
    const { SetTexture, SetStreamSource, SetRenderTarget, SetFVF, SetIndices,
        SetVertexDeclaration, SetPixelShader, SetVertexShader, SetDepthStencilSurface,
        BeginScene, EndScene } = device;
    bind('SetTexture', (/** @type {any} */ obj, /** @type {any} */ i)=>SetTexture.call(device, i, obj));
    bind('SetRenderTarget', (/** @type {any} */ obj, /** @type {any} */ i)=>SetRenderTarget.call(device, i, obj));
    bind('SetStreamSource', (/** @type {any} */ obj, /** @type {any} */ i, /** @type {any} */ at, /** @type {any} */ stride)=>
        SetStreamSource.call(device, i, obj, at, stride));
    bind('SetIndices', (/** @type {any} */ obj)=>SetIndices.call(device, obj));
    bind('SetFVF', (/** @type {any} */ _, /** @type {any} */ value)=>SetFVF.call(device, value));
    bind('SetVertexDeclaration', (/** @type {any} */ obj)=>SetVertexDeclaration.call(device, obj));
    bind('SetVertexShader', (/** @type {any} */ obj)=>SetVertexShader.call(device, obj));
    bind('SetPixelShader', (/** @type {any} */ obj)=>SetPixelShader.call(device, obj));
    bind('SetDepthStencilSurface', (/** @type {any} */ obj)=>SetDepthStencilSurface.call(device, obj));
    bind('BeginScene', ()=>BeginScene.call(device));
    bind('EndScene', ()=>EndScene.call(device));
    bind('Buffer.Rename', (/** @type {any} */ obj, /** @type {number} */ address)=>obj.Rename(address));
    // Reuse two scratch regions. The COM texture merges each into its pending
    // UpdateTexture region synchronously, including repeated marks in one batch.
    const rect = { left: 0, top: 0, right: 0, bottom: 0 };
    const box = { ...rect, front: 0, back: 0 };
    /** @param {any} area @param {any} words @param {number} at */
    function readArea(area, words, at){
        area.left = words[at];
        area.top = words[at+1];
        area.right = words[at+2];
        area.bottom = words[at+3];
        return area;
    }
    bind('Texture.AddDirtyRect', (/** @type {any} */ obj, /** @type {any} */ at, /** @type {any} */ _b, /** @type {any} */ _c, /** @type {any} */ words)=>
        obj.AddDirtyRect(readArea(rect, words, at)));
    bind('VolumeTexture.AddDirtyBox', (/** @type {any} */ obj, /** @type {number} */ at, /** @type {any} */ _b, /** @type {any} */ _c, /** @type {any} */ words)=>{
        box.front = words[at+4];
        box.back = words[at+5];
        return obj.AddDirtyBox(readArea(box, words, at));
    });

    return function apply(/** @type {any} */ words, /** @type {number} */ head, /** @type {any} */ objects){
        const count = words[head];
        const from = head+1;
        const end = from+count*5;
        let held = from;
        try
        {
            // Moving a binding from one slot to another must not drop the last
            // hold on an object that the program has already released.
            for (; held < end; held += 5)
            {
                const index = words[held+1];
                if (index !== 0xffffffff && index >= objects.length)
                {
                    throw new Error('D3D9 COM reference out of bounds');
                }
                if (index !== 0xffffffff)
                {
                    objects[index]?.hold?.();
                }
            }
            for (let at = from; at < end; at += 5)
            {
                const slot = words[at];
                const index = words[at+1];
                const result = setters[slot](index === 0xffffffff ? null : objects[index] ?? null,
                    words[at+2], words[at+3], words[at+4], words);
                if (result !== 0)
                {
                    throw new Error('D3D9 COM slot ' + slot + ' failed with ' + result);
                }
            }
        }
        finally
        {
            for (let at = from; at < held; at += 5)
            {
                const index = words[at+1];
                if (index !== 0xffffffff)
                {
                    objects[index]?.letGo?.();
                }
            }
        }
        return count;
    };
}
