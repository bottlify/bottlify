/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { D3DFMT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { frame, record, edge, word } from './d3d9-scenes.mjs';

// SM2: position from SHORT2, diffuse and UV from two normalized UBYTE4 vectors.
const vs = Uint32Array.of(0xfffe0200,
    0x0200001f, 0x80000000, 0x900f0000, 0x0200001f, 0x8000000a, 0x900f0001,
    0x0200001f, 0x8001000a, 0x900f0002, 0x02000001, 0xc00f0000, 0x90e40000,
    0x02000001, 0xd00f0000, 0x90e40001, 0x02000001, 0xe00f0000, 0x90e40002, 0xffff);
const ps = Uint32Array.of(0xffff0200,
    0x0200001f, 0x80000000, 0x900f0000, 0x0200001f, 0x80000000, 0xb00f0000,
    0x0200001f, 0x90000000, 0xa00f0800, 0x03000042, 0x800f0000, 0xb0e40000, 0xa0e40800,
    0x03000005, 0x800f0800, 0x80e40000, 0x90e40000, 0xffff);
const draw = record('DrawPrimitiveUP', 5, 2, 1, 12,
    0x0001ffff, 0xffffffff, 0, 0x00010001, 0xffffffff, 0xff,
    0xffffffff, 0xffffffff, 0xff00, 0xffff0001, 0xffffffff, 0xffff);
/** @param {any} hr */
function ok(hr){
    if (hr !== 0)
    {
        throw new Error('D3D9 resource fixture failed, HRESULT ' + hr);
    }
}
/** @param {any} device @param {Uint8Array} ram @param {number} base @param {any} rust */
export function resourceScenes(device, ram, base, rust){
    const /** @type {any} */ vertex = {}, /** @type {any} */ pixel = {},
        /** @type {any} */ decl = {}, /** @type {any} */ tex = {}, /** @type {any} */ surface = {},
        /** @type {any} */ back = {};
    ok(device.CreateVertexShader(vs, vertex));
    ok(device.CreatePixelShader(ps, pixel));
    ok(device.CreateVertexDeclaration([[0, 6, 0, 0], [4, 8, 10, 0], [8, 8, 10, 1]]
        .map(([Offset, Type, Usage, UsageIndex])=>({ Stream: 0, Method: 0, Offset, Type, Usage,
            UsageIndex })), decl));
    ok(device.CreateTexture(4, 4, 1, 0, 21, 1, tex));
    ok(device.GetRenderTarget(0, back));
    ok(device.CreateRenderTarget(32, 32, 21, false, surface));
    rust.setDefaultSurfaces(701, 702);
    rust.createRenderTarget(703, 32, 32, 21);
    rust.createVertexShader(710, vs);
    rust.createPixelShader(711, ps);
    rust.createVertexDeclaration(712, new Uint8Array(Uint32Array.of(
        0, 6, 4 << 16, 0xa0008, 8 << 16, 0x10a0008).buffer));
    rust.createTexture(713, 4, 4, 1, 0, 21, 1);
    /** @type {any} */
    const locked = {};
    ok(tex.texture.LockRect(0, locked, null, 0));
    const data = new Uint8Array(4 * locked.Pitch);
    for (let y = 0; y < 4; y++)
    {
        for (let x = 0; x < 4; x++)
        {
            data.set([x * 80, 255 - y * 60, (x ^ y) * 80, 255], y * locked.Pitch + x * 4);
        }
    }
    ram.set(data, locked.pBits - base);
    ok(tex.texture.UnlockRect(0));
    rust.uploadTexture(713, 0, data, locked.Pitch);
    const /** @type {any} */ point = {}, /** @type {any} */ pointDecl = {};
    const sprites = Uint32Array.of(0xfffe0200,
        0x0200001f, 0x80000000, 0x900f0000, 0x0200001f, 0x8000000a, 0x900f0001,
        0x02000001, 0xc00f0000, 0x90e40000, 0x02000001, 0xd00f0000, 0x90e40001,
        0x02000001, 0xe00f0000, 0xa0e40001, 0x02000001, 0xc0010002, 0xa0000000, 0xffff);
    ok(device.CreateVertexShader(sprites, point));
    ok(device.CreateVertexDeclaration([[0, 2, 0], [12, 4, 10]].map(([Offset, Type, Usage])=>
        ({ Stream: 0, Offset, Type, Usage, UsageIndex: 0, Method: 0 })), pointDecl));
    rust.createVertexShader(714, sprites);
    rust.createVertexDeclaration(715, new Uint8Array(Uint32Array.of(
        0, 2, 12 << 16, 0xa0004).buffer));
    const objects = new Map([[701, back.surface], [703, surface.surface], [710, vertex.shader],
        [711, pixel.shader], [712, decl.declaration], [713, tex.texture],
        [714, point.shader], [715, pointDecl.declaration]]);
    /** @param {string} name @param {number} mode */
    const texture = (name, mode, id = 713)=>({ ...frame(name,
        record('SetVertexShader', 710), record('SetPixelShader', 711),
        record('SetVertexDeclaration', 712), record('SetTexture', 0, id),
        record('SetSamplerState', 0, 1, 3), record('SetSamplerState', 0, 2, 3),
        record('SetSamplerState', 0, 5, mode), record('SetSamplerState', 0, 6, mode),
        record('SetSamplerState', 0, 7, 0), draw, record('SetTexture', 0, 0),
        record('SetPixelShader', 0), record('SetVertexShader', 0)),
    ids: [710, 711, 712, id, 0, 0, 0] });
    // Change the operation without changing GPU bindings. Reset stage 0
    // afterwards since the reference device lives across all scenes.
    const corners = [[-1, 1, 0, 0], [1, 1, 1, 0], [-1, -1, 0, 1], [1, -1, 1, 1]];
    const quad = record('DrawPrimitiveUP', 5, 2, 1, 24,
        ...corners.flatMap(([x, y, u, v])=>[word(x), word(y), word(0.5), 0x7f3090d0,
            word(u), word(v)]));
    /** @param {number} type @param {number} n */
    const set = (type, n)=>record('SetTextureStageState', 0, type, n);
    const fixed = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 19, 20, 21,
        24, 25, 26].map(op=>({ ...frame('color-op-' + op,
        record('SetFVF', 0x142), record('SetTexture', 0, 713),
        record('SetSamplerState', 0, 5, 1), record('SetSamplerState', 0, 6, 1),
        record('SetRenderState', 60, 0x60333399), set(1, op), set(26, 3), quad,
        set(1, 4), set(26, 1), record('SetRenderState', 60, 0xffffffff),
        record('SetTexture', 0, 0)),
    ids: [713, 0] }));
    const packed = [];
    for (const name of ['R5G6B5', 'X1R5G5B5', 'A1R5G5B5', 'A4R4G4B4', 'X4R4G4B4',
        'A8L8', 'A4L4', 'V8U8', 'L6V5U5', 'Q8W8V8U8', 'A2R10G10B10'])
    {
        /** @type {number} */
        const id = 900 + packed.length;
        const /** @type {any} */ made = {}, /** @type {any} */ lock = {};
        const format = /** @type {any} */ (D3DFMT)[name];
        ok(device.CreateTexture(4, 4, 1, 0, format, 1, made));
        ok(made.texture.LockRect(0, lock, null, 0));
        const values = Uint8Array.from({ length: lock.Pitch * 4 }, (_, i)=>(i * 73 + 31) & 255);
        ram.set(values, lock.pBits - base);
        ok(made.texture.UnlockRect(0));
        rust.createTexture(id, 4, 4, 1, 0, format, 1);
        rust.uploadTexture(id, 0, values, lock.Pitch);
        objects.set(id, made.texture);
        packed.push(texture('packed-' + name, 1, id));
    }
    // Switch colour spaces on the same texture and reuse it afterwards.
    // The alpha channel must pass through both transfer functions unchanged.
    for (const [mode, read, write] of [['decode', 2, 0], ['encode', 0, 1],
        ['roundtrip', 1, 1], ['linear-again', 0, 0]])
    {
        const enable =
            [record('SetSamplerState', 0, 11, read), record('SetRenderState', 194, write)];
        const reset = [record('SetSamplerState', 0, 11, 0), record('SetRenderState', 194, 0)];
        packed.push({ ...frame('srgb-fixed-' + mode,
            record('SetFVF', 0x142), record('SetTexture', 0, 713),
            record('SetSamplerState', 0, 5, 1), record('SetSamplerState', 0, 6, 1),
            ...enable, quad, ...reset, record('SetTexture', 0, 0)), ids: [713, 0] });
        packed.push({ ...frame('srgb-ps-' + mode,
            record('SetVertexShader', 710), record('SetPixelShader', 711),
            record('SetVertexDeclaration', 712), record('SetTexture', 0, 713),
            ...enable, draw, ...reset, record('SetTexture', 0, 0),
            record('SetPixelShader', 0), record('SetVertexShader', 0)),
        ids: [710, 711, 712, 713, 0, 0, 0] });
    }
    // ATI locks expose a pixel pitch, but the GPU upload consumes rows of
    // complete blocks. Exercise all eight selectors in both endpoint orders.
    for (const [index, name] of ['ATI1', 'ATI2', 'DXT5'].entries())
    {
        const id = 1320 + index;
        const /** @type {any} */ made = {}, /** @type {any} */ lock = {};
        const format = /** @type {any} */ (D3DFMT)[name];
        const stride = name === 'ATI1' ? 8 : 16;
        const values = new Uint8Array(4 * stride);
        for (let block = 0; block < 4; block++)
        {
            const ends = block & 1 ? [0, 3] : [239, 5];
            const selectors = [0x88, 0xc6, 0xfa, 0x88, 0xc6, 0xfa];
            values.set([...ends, ...selectors], block * stride);
            if (name === 'ATI2')
            {
                values.set([11, 144, ...selectors], block * stride + 8);
            }
            if (name === 'DXT5')
            {
                values.set([255, 255, 0, 0, 0, 0, 0, 0], block * stride + 8);
            }
        }
        ok(device.CreateTexture(8, 8, 1, 0, format, 1, made));
        ok(made.texture.LockRect(0, lock, null, 0));
        ram.set(values, lock.pBits - base);
        ok(made.texture.UnlockRect(0));
        rust.createTexture(id, 8, 8, 1, 0, format, 1);
        rust.uploadTexture(id, 0, values, stride * 2);
        objects.set(id, made.texture);
        packed.push(texture('selectors-' + name, 1, id));
    }
    // Draw the same default-pool texture before and after a subrectangle
    // update. Reuse its view, preserve the border and the source row pitch.
    const updated = [];
    const guest =
        { view: (/** @type {number} */ at, /** @type {number} */ length)=>
            ram.subarray(at - base, at - base + length) };
    for (const [index, format] of [D3DFMT.A8R8G8B8, D3DFMT.R5G6B5, D3DFMT.A8L8].entries())
    {
        const id = 1301 + index * 2;
        const /** @type {any} */ from = {}, /** @type {any} */ to = {},
            /** @type {any} */ level = {};
        ok(device.CreateOffscreenPlainSurface(4, 4, format, 2, from));
        ok(device.CreateTexture(4, 4, 1, 0, format, 0, to));
        ok(to.texture.GetSurfaceLevel(0, level));
        rust.createTexture(id, 4, 4, 1, 0, format, 0);
        rust.getSurfaceLevel(id + 1, id, 0);
        objects.set(id, to.texture);
        const area = { left: 1, top: 0, right: 3, bottom: 3 };
        for (const part of [false, true])
        {
            /** @type {any} */
            const next = texture('update-' + format + (part ? '-part' : '-full'), 1, id);
            next.prepare = ()=>{
                const src = from.surface;
                const bytes = guest.view(src.base, src.pitch * 4);
                for (let i = 0; i < bytes.length; i++)
                {
                    bytes[i] = (i * 73 + (part ? 129 : 51)) & 255;
                }
                /** @type {any} */
                const out = {};
                ok(device.UpdateSurface(src, part ? area : null, level.surface,
                    part ? { x: 2, y: 1 } : null, out));
                const move = out.moves[0];
                rust.updateSurface(id + 1, format, part ? 2 : 0, part ? 1 : 0, part ? 2 : 4,
                    part ? 3 : 4, guest, move.from, move.fromPitch);
            };
            updated.push(next);
        }
    }
    const stretch = { ...frame('stretch-color',
        record('StretchRect', 703, 1, 701, 1, 2, 0, 0, 32, 32, 8, 12, edge - 8, edge - 12)),
    prepare: ()=>{
        ok(device.ColorFill(surface.surface, null, 0xffef6030));
        rust.colorFill(703, null, 0xffef6030);
    },
    ids: [703, 701] };
    const points = { ...frame('point-sprites',
        record('SetVertexShader', 714), record('SetPixelShader', 711),
        record('SetVertexDeclaration', 715), record('SetTexture', 0, 713),
        record('SetVertexShaderConstantF', 0, 1, 2, word(32), 0, 0, 0, 0, 0, 0, 0),
        record('SetRenderState', 156, 1), record('SetSamplerState', 0, 5, 1),
        record('SetSamplerState', 0, 6, 1),
        record('DrawPrimitiveUP', 1, 2, 1, 16, word(-0.5), 0, word(0.5), 0xffffffff,
            word(0.5), 0, word(0.5), 0xff80ffff), record('SetRenderState', 156, 0),
        record('SetTexture', 0, 0), record('SetPixelShader', 0), record('SetVertexShader', 0)),
    ids: [714, 711, 715, 713, 0, 0, 0] };
    const clear = { ...frame('scissored-clear',
        record('SetScissorRect', 1, 13, 18, 45, 50), record('SetRenderState', 174, 1),
        record('SetViewport', 1, 0, 0, 64, 64, 0, word(1)),
        record('Clear', 0, 0, 7, 0xff2266dd, word(1), 32), record('SetRenderState', 174, 0)),
    ids: [] };
    return [texture('short2-point', 1), texture('short2-linear', 2), stretch, points, clear,
        ...packed, ...fixed, ...updated]
        .map(scene=>
            ({ ...scene,
                objects: scene.ids.map((/** @type {any} */ id)=>objects.get(id) ?? null) }));
}
