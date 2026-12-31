/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { frame, record, word } from './d3d9-scenes.mjs';

const quad = record('DrawPrimitiveUP', 5, 2, 1, 28, ...[
    [-1, 1, 0, 0, 1, 1, 0], [1, 1, 1, 1, 1, 1, 0],
    [-1, -1, 0, 0, 0, 0, 1], [1, -1, 1, 1, 0, 0, 1],
].flat().map(word));
/** @param {number} key @param {number} value */
const state = (key, value)=>record('SetRenderState', key, value);
/** @param {number} slot @param {number} key @param {number} value */
const sampler = (slot, key, value)=>record('SetSamplerState', slot, key, value);
/** @param {number} slot @param {number} key @param {number} value */
const stage = (slot, key, value)=>record('SetTextureStageState', slot, key, value);
const identity = [256, 2, 3, 16, 17].map(key=>record('SetTransform', key, 1,
    ...[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1].map(word)));
const shaders = [
    Uint32Array.of(0xffff0200, 0x0200001f, 0x90000000, 0xa00f0800,
        0x0200001f, 0x80000000, 0xb00f0000, 0x05000051, 0xa00f0000, 0, 0, 0, word(1),
        0x02000001, 0x800f0001, 0xa0e40000, 0x03000042, 0x800f0000, 0xb0e40000, 0xa0e40800,
        0x03010042, 0x800f0001, 0xb0e40000, 0xa0e40800, 0x02000001, 0x80020000, 0x80000001,
        0x02000001, 0x800f0800, 0x80e40000, 65535),
    Uint32Array.of(0xffff0104, 66, 0x800f0000, 0xb0e40000, 65535),
    Uint32Array.of(0xffff0101, 66, 0xb00f0000, 1, 0x800f0000, 0xb0e40000, 65535),
];
const pass = Uint32Array.of(0xfffe0200,
    0x0200001f, 0x80000000, 0x900f0000, 0x0200001f, 0x80000005, 0x900f0001,
    0x02000001, 0xc00f0000, 0x90e40000, 0x02000001, 0xe00f0000, 0x90e40001, 65535);
/** @param {any} hr */
const ok = hr=>{ if (hr !== 0)
{
    throw new Error('D3D9 shadow fixture failed, HRESULT ' + hr);
} };

/**
 * Wine visual.c shadow_test. Draw a depth ramp, detach its surface, then
 * sample the texture through the four shader paths in the same order.
 *
 * @param {any} device @param {any} rust
 */
export function shadowScenes(device, rust, size = 1024){
    const /** @type {any} */ target = {}, /** @type {any} */ color = {},
        /** @type {any} */ depth = {};
    ok(device.GetRenderTarget(0, color));
    ok(device.GetDepthStencilSurface(depth));
    ok(device.CreateRenderTarget(size, size, 21, false, target));
    rust.setDefaultSurfaces(701, 702);
    rust.createRenderTarget(4700, size, size, 21);
    const objects = new Map([[0, null], [701, color.surface], [702, depth.surface],
        [4700, target.surface]]);
    for (const [i, tokens] of shaders.entries())
    {
        /** @type {any} */
        const out = {};
        ok(device.CreatePixelShader(tokens, out));
        rust.createPixelShader(4710 + i, tokens);
        objects.set(4710 + i, out.shader);
    }
    /** @type {any} */
    const vs = {};
    ok(device.CreateVertexShader(pass, vs));
    rust.createVertexShader(4713, pass);
    objects.set(4713, vs.shader);
    const /** @type {any} */ white = {}, /** @type {any} */ level = {};
    ok(device.CreateTexture(1, 1, 1, 1, 21, 0, white));
    ok(white.texture.GetSurfaceLevel(0, level));
    rust.createTexture(4701, 1, 1, 1, 1, 21, 0);
    rust.getSurfaceLevel(4702, 4701, 0);
    objects.set(4701, white.texture);
    objects.set(4702, level.surface);
    const scenes = [];
    for (const [name, fmt] of [['D24S8', 75], ['D24X8', 77], ['D16', 80]])
    {
        const /** @type {any} */ texture = {}, /** @type {any} */ surface = {};
        const id = 4800 + /** @type {any} */ (fmt) * 2;
        ok(device.CreateTexture(size, size, 1, 2, fmt, 0, texture));
        ok(texture.texture.GetSurfaceLevel(0, surface));
        rust.createTexture(id, size, size, 1, 2, fmt, 0);
        rust.getSurfaceLevel(id + 1, id, 0);
        objects.set(id, texture.texture);
        objects.set(id + 1, surface.surface);
        /** @param {string} label */
        const make = (label, ps = 0, vertex = 0, projected = false, filter = 1, pair = 0)=>{
            const first = pair === 2 ? 4701 : id;
            const second = pair === 1 ? 4701 : pair ? id : 0;
            const ids = [0, 4702, id + 1, 4700, 0, 701, first, second, ps, vertex, 0, 0, 0, 0, 702];
            const probes = [[80, 16, 0], [112, 48, 1], [112, 80, 1], [80, 112, 2],
                [48, 112, 2], [16, 80, 0], [16, 48, 0], [48, 16, 0]].map(([x, y, code])=>{
                const v = code === 0 || (code === 1 && projected) ? 0 : 255;
                return { x, y, rgba: [v, code === 1 && ps === 4710 ? 0 : v, v, v] };
            });
            return { ...frame('shadow-' + name + '-' + label, ...identity,
                record('SetFVF', 0x20102), state(23, 8), state(28, 0),
                sampler(0, 1, 1), sampler(0, 2, 1), sampler(0, 5, filter),
                sampler(0, 6, filter), sampler(0, 7, 1), sampler(0, 9, 0),
                stage(0, 1, 4), stage(0, 2, 2), stage(0, 3, 1), stage(0, 4, 2),
                stage(0, 5, 2), stage(0, 11, 0), stage(0, 24, 0), stage(1, 1, 1),
                record('SetDepthStencilSurface', 0), record('SetRenderTarget', 0, 4702),
                record('Clear', 0, 0, 1, 0xffffffff, 0, 0),
                record('SetDepthStencilSurface', id + 1), record('SetRenderTarget', 0, 4700),
                record('Clear', 0, 0, 2, 0, 0, 0), quad,
                record('SetDepthStencilSurface', 0), record('SetRenderTarget', 0, 701),
                record('SetTexture', 0, first), record('SetTexture', 1, second),
                stage(1, 1, pair ? 4 : 1), stage(1, 2, 2), stage(1, 3, 1),
                stage(1, 4, pair ? 4 : 1), stage(1, 5, 2), stage(1, 6, 1),
                stage(1, 11, 0), stage(1, 24, 0), sampler(1, 1, 1), sampler(1, 2, 1),
                sampler(1, 5, 1), sampler(1, 6, 1), record('SetPixelShader', ps),
                record('SetVertexShader', vertex), stage(0, 24, projected ? 0x104 : 0), quad,
                record('SetVertexShader', 0), record('SetPixelShader', 0),
                record('SetTexture', 0, 0), record('SetTexture', 1, 0),
                stage(1, 1, 1), stage(1, 4, 1), stage(1, 11, 1),
                record('SetDepthStencilSurface', 702),
                stage(0, 24, 0), state(23, 4)), ids, objects: ids.map(n=>objects.get(n)), probes };
        };
        scenes.push(make('ps20', 4710), make('ps14', 4711), make('ps11', 4712), make('fixed'),
            make('projected', 0, 0, true), make('linear', 0, 0, false, 2), make('post', 0, 4713),
            make('shadow-color', 0, 0, false, 1, 1), make('color-shadow', 0, 0, false, 1, 2),
            make('shadow-shadow', 0, 0, false, 1, 3));
    }
    return scenes;
}
