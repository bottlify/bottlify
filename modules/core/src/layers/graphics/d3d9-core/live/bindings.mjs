/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { commandSlot } from '../../d3d9/commands.js';

// Save the COM methods before installing the public wrappers. They have no
// GPU backend. Rust sends only the bindings that survive a batch, renames
// and scene transitions. Pure getters run on the recording side.
export function bindings(device){
    const setters = [];
    function bind(name, call){
        setters[commandSlot(name)] = call;
    }
    const { SetTexture, SetStreamSource, SetRenderTarget, SetFVF, SetIndices,
        SetVertexDeclaration, SetPixelShader, SetVertexShader, SetDepthStencilSurface,
        BeginScene, EndScene } = device;
    bind('SetTexture', (obj, i)=>SetTexture.call(device, i, obj));
    bind('SetRenderTarget', (obj, i)=>SetRenderTarget.call(device, i, obj));
    bind('SetStreamSource', (obj, i, at, stride)=>
        SetStreamSource.call(device, i, obj, at, stride));
    bind('SetIndices', obj=>SetIndices.call(device, obj));
    bind('SetFVF', (_, value)=>SetFVF.call(device, value));
    bind('SetVertexDeclaration', obj=>SetVertexDeclaration.call(device, obj));
    bind('SetVertexShader', obj=>SetVertexShader.call(device, obj));
    bind('SetPixelShader', obj=>SetPixelShader.call(device, obj));
    bind('SetDepthStencilSurface', obj=>SetDepthStencilSurface.call(device, obj));
    bind('BeginScene', ()=>BeginScene.call(device));
    bind('EndScene', ()=>EndScene.call(device));
    bind('Buffer.Rename', (obj, address)=>obj.Rename(address));
    // Reuse two scratch regions. The COM texture merges each into its pending
    // UpdateTexture region synchronously, including repeated marks in one batch.
    const rect = { left: 0, top: 0, right: 0, bottom: 0 };
    const box = { ...rect, front: 0, back: 0 };
    function readArea(area, words, at){
        area.left = words[at];
        area.top = words[at+1];
        area.right = words[at+2];
        area.bottom = words[at+3];
        return area;
    }
    bind('Texture.AddDirtyRect', (obj, at, _b, _c, words)=>
        obj.AddDirtyRect(readArea(rect, words, at)));
    bind('VolumeTexture.AddDirtyBox', (obj, at, _b, _c, words)=>{
        box.front = words[at+4];
        box.back = words[at+5];
        return obj.AddDirtyBox(readArea(box, words, at));
    });

    return function apply(words, head, objects){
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
