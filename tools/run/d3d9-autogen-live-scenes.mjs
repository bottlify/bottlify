/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { background } from './d3d9-scenes.mjs';

export const cases = [
    { name: 'disabled', create: 2, disabled: true, levels: 1, passes: 0 },
    { name: 'linear', create: 2, levels: 2, passes: 1 },
    { name: 'unchanged', passes: 0 },
    { name: 'set-filter-only', filter: 1, passes: 0 },
    { name: 'point', request: 2, passes: 1 },
    { name: 'point-reuse', passes: 0 },
    { name: 'filter-after-request', request: 1, filter: 3, passes: 1 },
    { name: 'rewrite', rewrite: true, passes: 1 },
    { name: 'rewrite-reuse', passes: 0 },
    { name: 'multiple-levels', create: 16, levels: 5, passes: 4 },
    { name: 'odd-extent', create: 7, height: 3, levels: 3, passes: 2 },
    { name: 'vertical', create: 1, height: 8, levels: 4, passes: 3 },
    { name: 'unit', create: 1, levels: 1, passes: 0 },
    { name: 'bgra-x', create: 8, fmt: 22, levels: 4, passes: 3 },
    { name: 'rgba16-float', create: 8, fmt: 113, target: true, levels: 4, passes: 3 },
    { name: 'cube', create: 4, cube: true, levels: 3, passes: 12 },
    { name: 'cube-reuse', cube: true, passes: 0 },
    { name: 'cube-regenerate', cube: true, request: 2, passes: 12 },
    { name: 'render-target', create: 8, target: true, levels: 4, passes: 3 },
    { name: 'target-reuse', passes: 0 },
    { name: 'target-reclear', target: true, passes: 3 },
    { name: 'target-reclear-reuse', passes: 0 },
    { name: 'target-colorfill', fill: true, passes: 3 },
    { name: 'target-colorfill-reuse', passes: 0 },
    { name: 'target-stretch', stretch: true, passes: 3 },
    { name: 'target-stretch-reuse', passes: 0 },
    { name: 'target-draw', target: true, draw: true, passes: 3 },
    { name: 'target-draw-reuse', passes: 0 },
    { name: 'disabled-filter-request', create: 2, disabled: true, request: 2, levels: 1,
        passes: 0 },
];

/** @param {any} device @param {any} guest */
export function painter(device, guest){
    /** @type {any} */
    let texture;
    return (/** @type {any} */ scene)=>{
        /** @param {any} hr */
        function ok(hr){ if (hr !== 0)
        {
            throw new Error(scene.name+' HRESULT '+hr);
        } }
        const w = scene.create || 2, h = scene.height || w;
        if (scene.create)
        {
            /** @type {any} */
            const out = {};
            const usage = scene.disabled ? 0 : scene.target ? 0x401 : 0x400;
            if (scene.cube)
            {
                ok(device.CreateCubeTexture(w, 0, usage, 21, 1, out));
            }
            else
            {
                ok(device.CreateTexture(w, h, scene.disabled ? 1 : 0, usage, scene.fmt ?? 21,
                    scene.target ? 0 : 1, out));
            }
            texture = out.texture;
            if (texture.levels !== 1)
            {
                throw new Error('Public mip count');
            }
        }
        if (scene.fill || scene.stretch)
        {
            /** @type {any} */
            const to = {};
            ok(device.SetTexture(0, null));
            ok(texture.GetSurfaceLevel(0, to));
            if (scene.fill)
            {
                ok(device.ColorFill(to.surface, null, 0xff0000ff));
            }
            else
            {
                /** @type {any} */
                const from = {};
                ok(device.CreateRenderTarget(8, 8, 21, false, from));
                ok(device.ColorFill(from.surface, null, 0xffff00ff));
                ok(device.StretchRect(from.surface, null, to.surface, null, 1));
                from.surface.release();
            }
            to.surface.release();
        }
        else if (scene.target)
        {
            const /** @type {any} */ surface = {}, /** @type {any} */ back = {};
            ok(device.SetTexture(0, null));
            ok(device.GetRenderTarget(0, back));
            ok(texture.GetSurfaceLevel(0, surface));
            ok(device.SetRenderTarget(0, surface.surface));
            if (scene.draw)
            {
                ok(device.SetFVF(0x42));
                const quad =
                    Float32Array.of(-1, 1, .25, 0, 1, 1, .25, 0, -1, -1, .25, 0, 1, -1, .25, 0);
                const bits = new Uint32Array(quad.buffer);
                for (let i = 3;i<16;i += 4) bits[i] = 0xff00ffff;
                ok(device.BeginScene());
                ok(device.DrawPrimitiveUP(5, 2, new Uint8Array(quad.buffer), 16));
                ok(device.EndScene());
            }
            else
            {
                ok(device.Clear(0, null, 1, scene.create ? 0xffff0000 : 0xff00ff00, 1, 0));
            }
            ok(device.SetRenderTarget(0, back.surface));
            surface.surface.release();
            back.surface.release();
        }
        else if (scene.create || scene.rewrite)
        {
            for (let face = 0; face<(scene.cube ? 6 : 1); face++)
            {
                /** @type {any} */
                const lock = {};
                if (scene.cube)
                {
                    ok(texture.LockCubeRect(face, 0, lock, null, 0));
                }
                else
                {
                    ok(texture.LockRect(0, lock, null, 0));
                }
                for (let y = 0;y<h;y++)
                {
                    const row = guest.view(lock.pBits+y*lock.Pitch, 4*w);
                    for (let x = 0;x<w;x++)
                    {
                        row.set(scene.rewrite ? [255, 0, 0, 255] : x&1 ? [0, 255, 0, 255]
                            : [0, 0, 255, 255], 4*x);
                    }
                }
                if (scene.cube)
                {
                    ok(texture.UnlockCubeRect(face, 0));
                }
                else
                {
                    ok(texture.UnlockRect(0));
                }
            }
        }
        for (let n = 0;n<scene.request;n++) texture.GenerateMipSubLevels();
        if (scene.filter)
        {
            ok(texture.SetAutoGenFilterType(scene.filter));
        }
        ok(device.SetTexture(0, texture));
        ok(device.SetSamplerState(0, 7, 1));
        ok(device.SetSamplerState(0, 9, scene.cube ? 2 : 0));
        ok(device.SetRenderState(22, 1));
        ok(device.SetRenderState(137, 0));
        ok(device.SetRenderState(7, 0));
        ok(device.SetFVF(scene.cube ? 0x10142 : 0x142));
        ok(device.Clear(0, null, 1, background, 1, 0));
        ok(device.BeginScene());
        const stride = scene.cube ? 7 : 6;
        const vertices = new Float32Array(stride*4);
        const packed = new Uint32Array(vertices.buffer);
        for (let i = 0;i<4;i++)
        {
            const uv = scene.cube ? [1, .15, .25] : [i&1 ? 128.25 : .25, .25];
            vertices.set([i&1 ? 1 : -1, i&2 ? -1 : 1, .25, 0, ...uv], stride*i);
            packed[stride*i+3] = 0xffffffff;
        }
        ok(device.DrawPrimitiveUP(5, 2, new Uint8Array(vertices.buffer), 4*stride));
        ok(device.EndScene());
    };
}
