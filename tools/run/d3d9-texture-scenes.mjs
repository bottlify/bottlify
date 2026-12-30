/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { D3DFMT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { edge, frame, record, word } from './d3d9-scenes.mjs';

/** @param {any} hr */
function ok(hr){
    if (hr !== 0)
    {
        throw new Error('D3D9 fixed texture fixture failed, HRESULT ' + hr);
    }
}

/** @param {any} device @param {Uint8Array} ram @param {number} base @param {any} rust */
export function textureScenes(device, ram, base, rust){
    const /** @type {any} */ luma = {}, /** @type {any} */ cube = {},
        /** @type {any} */ volume = {}, /** @type {any} */ decl = {}, /** @type {any} */ lock = {};
    ok(device.CreateTexture(33, 33, 1, 0, D3DFMT.L8, 1, luma));
    ok(device.CreateCubeTexture(4, 1, 0, D3DFMT.A8R8G8B8, 1, cube));
    ok(device.CreateVolumeTexture(4, 4, 4, 1, 0, D3DFMT.A8R8G8B8, 1, volume));
    rust.createTexture(931, 33, 33, 1, 0, D3DFMT.L8, 1);
    rust.createCubeTexture(932, 4, 1, 0, D3DFMT.A8R8G8B8, 1);
    rust.createVolumeTexture(933, 4, 4, 4, 1, 0, D3DFMT.A8R8G8B8, 1);
    ok(device.CreateVertexDeclaration([0, 5].map((Usage, i)=>({ Stream: 0,
        Offset: i*12, Method: 0, Type: 2, Usage, UsageIndex: 0 })), decl));
    rust.createVertexDeclaration(934, new Uint8Array(Uint32Array.of(
        0, 2, 12 << 16, 0x50002).buffer));
    ok(luma.texture.LockRect(0, lock));
    const ramp = new Uint8Array(33*lock.Pitch);
    for (let y = 0; y < 33; y++)
    {
        for (let x = 0; x < 33; x++)
        {
            ramp[y*lock.Pitch + x] = x*255/32;
        }
    }
    ram.set(ramp, lock.pBits - base);
    ok(luma.texture.UnlockRect(0));
    rust.uploadTexture(931, 0, ramp, lock.Pitch);
    for (let face = 0; face < 6; face++)
    {
        ok(cube.texture.LockCubeRect(face, 0, lock));
        const data = new Uint8Array(4*lock.Pitch);
        for (let i = 0; i < 16; i++)
        {
            data.set([40*face, 200-face*30, 80, 255], i*4);
        }
        ram.set(data, lock.pBits - base);
        ok(cube.texture.UnlockCubeRect(face, 0));
        rust.uploadTexture(932, 0, data, lock.Pitch, face);
    }
    ok(volume.texture.LockBox(0, lock));
    const box = new Uint8Array(4*lock.SlicePitch);
    for (let z = 0; z < 4; z++)
    {
        for (let i = 0; i < 16; i++)
        {
            box.set([z*48, i*12, 144, 255], z*lock.SlicePitch + i*4);
        }
    }
    ram.set(box, lock.pBits - base);
    ok(volume.texture.UnlockBox(0));
    rust.uploadTexture(933, 0, box, lock.RowPitch, 0, lock.SlicePitch);
    const points = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
    /** @param {string} name @param {number} id @param {any} texture @param {any} coords */
    const sample = (name, id, texture, coords, explicit = false)=>{
        const data = points.flatMap(([x, y])=>[x, y, 0.5, ...coords(x, y)].map(word));
        const layout = explicit ? record('SetVertexDeclaration', 934)
            : record('SetFVF', data.length === 24 ? 0x10102 : 0x102);
        return { ...frame(name, layout, record('SetTexture', 0, id),
            record('SetTextureStageState', 0, 1, 4), record('SetTextureStageState', 0, 2, 2),
            record('SetTextureStageState', 0, 3, 1), record('SetTextureStageState', 0, 11, 0),
            record('SetSamplerState', 0, 1, 3), record('SetSamplerState', 0, 2, 3),
            record('SetSamplerState', 0, 5, 1), record('SetSamplerState', 0, 6, 1),
            record('SetSamplerState', 0, 7, 0), record('SetSamplerState', 0, 9, 0),
            record('SetSamplerState', 0, 10, 1),
            record('DrawPrimitiveUP', 5, 2, 1, data.length, ...data), record('SetTexture', 0, 0)),
        ids: explicit ? [934, id, 0] : [id, 0],
        objects: explicit ? [decl.declaration, texture, null] : [texture, null] };
    };
    const /** @type {any} */ ps1 = {}, /** @type {any} */ ps2 = {};
    const mov = Uint32Array.of(0xffff0101, 1, 0x800f0000, 0x90e40000, 0xffff);
    const lookup = Uint32Array.of(0xffff0200, 0x0200001f, 0x80000000, 0xb00f0000,
        0x0200001f, 0x90000000, 0xa00f0800,
        0x03000042, 0x800f0800, 0xb0e40000, 0xa0e40800, 0xffff);
    ok(device.CreatePixelShader(mov, ps1));
    ok(device.CreatePixelShader(lookup, ps2));
    rust.createPixelShader(935, mov);
    rust.createPixelShader(936, lookup);
    const diffuse = points.flatMap(([x, y])=>[word(x), word(y), word(0.5), 0xff8030c0]);
    const uv = points.flatMap(([x, y])=>[x, y, 0.5, (x+1)*0.5, (y+1)*0.5].map(word));
    const color = { ...frame('fixed-xyz-ps11', record('SetFVF', 0x42),
        record('SetPixelShader', 935), record('DrawPrimitiveUP', 5, 2, 1, 16, ...diffuse),
        record('SetPixelShader', 0)), ids: [935, 0], objects: [ps1.shader, null] };
    const sampled = { ...frame('fixed-uv-ps20', record('SetFVF', 0x102),
        record('SetPixelShader', 936), record('SetTexture', 0, 931),
        record('DrawPrimitiveUP', 5, 2, 1, 20, ...uv),
        record('SetTexture', 0, 0), record('SetPixelShader', 0)),
    ids: [936, 931, 0, 0], objects: [ps2.shader, luma.texture, null, null] };
    const inputs = [];
    for (const [Type, channels] of /** @type {any[][]} */ ([
        [4, [0xff112233]], [8, [0xff332211]],
        [12, [0x22221111, 0xffff3333]], [3, [word(1), word(0), word(0), word(1)]],
    ]))
    {
        const /** @type {any} */ made = {}, id = 950+Type;
        ok(device.CreateVertexDeclaration([0, 10].map((Usage, i)=>({ Stream: 0,
            Offset: i*12, Method: 0, Type: i ? Type : 2, Usage, UsageIndex: 0 })), made));
        rust.createVertexDeclaration(id, new Uint8Array(Uint32Array.of(
            0, 2, 12 << 16, 0xa0000 | /** @type {any} */ (Type)).buffer));
        const data =
            points.flatMap(
                ([x, y])=>[word(x), word(y), word(0.5), .../** @type {any} */ (channels)]);
        inputs.push({ ...frame('fixed-color-' + Type, record('SetVertexDeclaration', id),
            record('DrawPrimitiveUP', 5, 2, 1, data.length, ...data)),
        ids: [id], objects: [made.declaration] });
    }
    /** @param {number} id @param {number} format @param {any} pixel */
    const map = (id, format, pixel)=>{
        const /** @type {any} */ made = {}, /** @type {any} */ rect = {};
        ok(device.CreateTexture(2, 2, 1, 0, format, 1, made));
        ok(made.texture.LockRect(0, rect));
        const values = new Uint8Array(rect.Pitch*2);
        for (let i = 0; i < 4; i++)
        {
            values.set(pixel(i), (i >> 1)*rect.Pitch + (i & 1)*pixel(i).length);
        }
        ram.set(values, rect.pBits - base);
        ok(made.texture.UnlockRect(0));
        rust.createTexture(id, 2, 2, 1, 0, format, 1);
        rust.uploadTexture(id, 0, values, rect.Pitch);
        return made.texture;
    };
    const du = map(971, D3DFMT.V8U8, ()=>[64, 0]);
    const lum = map(972, D3DFMT.L6V5U5, ()=>[0, 0x40]);
    const rgb = map(973, D3DFMT.A8R8G8B8, (/** @type {any} */ i)=>[40, 100+i*30, 200-i*30, 255]);
    const pair = points.flatMap(([x, y])=>[x, y, 0.5, 0.125, 0.25, 0.625, 0.375].map(word));
    /** @param {number} i @param {number} k @param {number} v */
    const stage = (i, k, v)=>record('SetTextureStageState', i, k, v);
    /** @param {any} op @param {any} texture @param {number} id */
    function bump(op, texture, id){
        return { ...frame('bump-'+op, record('SetFVF', 0x202),
            record('SetTexture', 0, id), record('SetTexture', 1, 973),
            stage(0, 1, op), stage(0, 8, word(0.5)), stage(0, 9, word(-0.5)),
            stage(0, 22, word(0.75)), stage(0, 23, word(0.125)),
            stage(1, 1, 2), stage(1, 2, 2), stage(1, 11, 1),
            record('DrawPrimitiveUP', 5, 2, 1, 28, ...pair),
            stage(1, 1, 1), stage(0, 1, 4), record('SetTexture', 0, 0), record('SetTexture', 1, 0)),
        ids: [id, 973, 0, 0], objects: [texture, rgb, null, null] };
    }
    /** @param {any} slot */
    const lone = slot=>({ ...frame('fixed-only-slot-'+slot, record('SetFVF', 0x202),
        record('SetTexture', slot, 973), stage(0, 1, 2), stage(1, 1, 4),
        stage(1-slot, 2, 6), stage(1-slot, 32, 0xffc08060), stage(1, 11, 1),
        record('DrawPrimitiveUP', 5, 2, 1, 28, ...pair),
        stage(1-slot, 2, 2), stage(1-slot, 32, 0), stage(1, 1, 1), stage(0, 1, 4),
        record('SetTexture', slot, 0)), ids: [973, 0], objects: [rgb, null] });
    /** @param {number} key @param {number} value */
    const rs = (key, value)=>record('SetRenderState', key, value);
    /** @param {any} size */
    const point = size=>record('DrawPrimitiveUP', 1, 1, 1, 16, 0, 0, word(0.5), word(size));
    const perVertex = frame('point-psize', record('SetFVF', 0x22), point(23));
    const scaled = frame('point-scaled', record('SetFVF', 0x22),
        rs(157, 1), rs(158, word(0.25)), rs(160, word(3)), point(0.25),
        rs(157, 0), rs(158, word(1)), rs(160, 0));
    const sprite = { ...frame('point-sprite', record('SetFVF', 0x22),
        record('SetTexture', 0, 973), rs(156, 1), point(45),
        rs(156, 0), record('SetTexture', 0, 0)),
    ids: [973, 0], objects: [rgb, null] };
    const vs = Uint32Array.of(0xfffe0101, 0x1f, 0x80000000, 0x900f0000,
        0x1f, 0x80000005, 0x900f0001, 1, 0xc00f0000, 0x90e40000,
        1, 0xe00f0000, 0x90e40001, 0xffff);
    /** @type {any} */
    const shader = {};
    ok(device.CreateVertexShader(vs, shader));
    rust.createVertexShader(974, vs);
    /** @param {any} useSprite */
    function reverse(useSprite){
        const draw = useSprite
            ? record('DrawPrimitiveUP', 1, 1, 1, 20, 0, 0, word(0.5), 0, 0)
            : record('DrawPrimitiveUP', 5, 2, 1, 20, ...uv);
        return { ...frame('vs-fixed-' + (useSprite ? 'sprite' : 'uv'),
            record('SetFVF', 0x102), record('SetVertexShader', 974),
            record('SetTexture', 0, 973), stage(0, 1, 2), stage(0, 2, 2),
            rs(154, word(45)), rs(156, +useSprite), draw, rs(156, 0), rs(154, word(1)),
            stage(0, 1, 4), record('SetTexture', 0, 0), record('SetVertexShader', 0)),
        ids: [974, 973, 0, 0], objects: [shader.shader, rgb, null, null] };
    }
    const loopVS = Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000,
        0x02000001, 0x800f0000, 0xa0e40000, 0x0200001b, 0xf0e40800, 0xf0e40000,
        0x04000002, 0x800f0000, 0x80e40000, 0xa0e42001, 0xf0e40800, 29,
        0x02000001, 0xc00f0000, 0x90e40000, 0x02000001, 0xd00f0000, 0x80e40000, 0xffff);
    const branchPS = Uint32Array.of(0xffff0201, 0x02000001, 0x800f0000, 0xa0e40000,
        0x01000028, 0xe0e4080f, 0x01000026, 0xf0e4000f,
        0x03000002, 0x800f0000, 0x80e40000, 0xa0e40001, 39,
        42, 0x02000001, 0x800f0000, 0xa0e40002, 43,
        0x02000001, 0x800f0800, 0x80e40000, 0xffff);
    const /** @type {any} */ loop = {}, /** @type {any} */ branch = {};
    ok(device.CreateVertexShader(loopVS, loop));
    ok(device.CreatePixelShader(branchPS, branch));
    rust.createVertexShader(975, loopVS);
    rust.createPixelShader(976, branchPS);
    const draw = record('DrawPrimitiveUP', 5, 2, 1, 12,
        ...points.flatMap(([x, y])=>[x, y, 0.5].map(word)));
    const signedStep = { ...frame('vs-loop-negative-step', record('SetFVF', 2),
        record('SetVertexShader', 975), record('SetVertexShaderConstantI', 0, 1, 1, 2, 10, -3, 0),
        record('SetVertexShaderConstantF', 0, 1, 1, 0, 0, 0, word(1)),
        record('SetVertexShaderConstantF', 8, 1, 1, word(0.75), 0, 0, 0),
        record('SetVertexShaderConstantF', 11, 1, 1, 0, word(0.25), 0, 0), draw,
        record('SetVertexShader', 0)), ids: [975, 0], objects: [loop.shader, null] };
    /** @param {any} b */
    const branchFrame = b=>({ ...frame('ps-if-rep-' + b, record('SetFVF', 2),
        record('SetPixelShader', 976), record('SetPixelShaderConstantI', 15, 1, 1, 3, 0, 0, 0),
        record('SetPixelShaderConstantB', 15, 1, 1, b),
        record('SetPixelShaderConstantF', 0, 1, 3,
            0, 0, 0, word(1), word(0.25), 0, 0, 0, 0, word(1), 0, word(1)),
        draw, record('SetPixelShader', 0)), ids: [976, 0], objects: [branch.shader, null] });
    const /** @type {any} */ sign = {}, /** @type {any} */ gradients = {};
    const sgnVS = Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000,
        0x05000051, 0xa00f0000, word(-0.5), 0, word(0.5), word(12),
        0x05000051, 0xa00f0001, word(1.5), 0, 0, 0,
        0x02000001, 0xc00f0000, 0x90e40000,
        0x04000022, 0x800f0000, 0xa0e40000, 0x80e40001, 0x80e40002,
        0x03000002, 0xd00f0000, 0x80e40000, 0xa0e40001, 0xffff);
    const gradPS = Uint32Array.of(0xffff0300,
        0x0200001f, 0x80000005, 0x900f0000, 0x0200001f, 0x90000000, 0xa00f0800,
        0x05000051, 0xa00f0000, word(0.01), 0, 0, 0,
        0x0500005d, 0x800f0800, 0x90e40000, 0xa0e40800, 0xa0e40000, 0xa0e10000, 0xffff);
    ok(device.CreateVertexShader(sgnVS, sign));
    ok(device.CreatePixelShader(gradPS, gradients));
    rust.createVertexShader(977, sgnVS);
    rust.createPixelShader(978, gradPS);
    const signed = { ...frame('vs-sgn', record('SetFVF', 2), record('SetVertexShader', 977),
        draw, record('SetVertexShader', 0)), ids: [977, 0], objects: [sign.shader, null] };
    const grad = { ...frame('ps-texldd', record('SetFVF', 0x102),
        record('SetPixelShader', 978), record('SetTexture', 0, 973),
        record('DrawPrimitiveUP', 5, 2, 1, 20, ...uv),
        record('SetTexture', 0, 0), record('SetPixelShader', 0)),
    ids: [978, 973, 0, 0], objects: [gradients.shader, rgb, null, null] };
    /** @param {boolean} twice */
    function legacyBump(twice){
        const id = twice ? 980 : 979;
        const code = Uint32Array.of(twice ? 0xffff0103 : 0xffff0101, 66, 0xb00f0000,
            67, 0xb00f0001, 0xb0e40000,
            ...twice ? [66, 0xb00f0002, 67, 0xb00f0003, 0xb0e40002,
                2, 0x800f0000, 0xb0e40001, 0xb0e40003] : [1, 0x800f0000, 0xb0e40001], 65535);
        /** @type {any} */
        const made = {};
        ok(device.CreatePixelShader(code, made));
        rust.createPixelShader(id, code);
        const data = points.flatMap(([x, y])=>[x, y, 0.1, 0, 0, 0.25, 0.25,
            ...twice ? [0, 0, 0.75, 0.25] : []].map(word));
        const count = twice ? 4 : 2;
        const stages = Array.from({ length: count }, (_, n)=>n);
        return { ...frame('ps1-texbem-' + count, record('SetFVF', (count << 8) | 2),
            record('SetPixelShader', id),
            ...stages.map(n=>record('SetTexture', n, n % 2 ? 973 : 971)),
            stage(1, 8, word(0.5)), stage(1, 9, word(-0.5)), stage(3, 8, word(0.5)),
            record('DrawPrimitiveUP', 5, 2, 1, data.length, ...data),
            ...stages.map(n=>record('SetTexture', n, 0)), record('SetPixelShader', 0)),
        ids: [id, ...stages.map(n=>n % 2 ? 973 : 971), ...stages.map(()=>0), 0],
        objects: [made.shader, ...stages.map(n=>n % 2 ? rgb : du),
            ...stages.map(()=>null), null] };
    }
    // Legacy dependent reads. Keep UV0 inside the top-left texel so the
    // signed expansion and the matrix must move the read to another texel.
    function matrixRead(/** @type {any} */ [op, center]){
        const id = 1100 + op;
        const wide = op !== 72;
        const which = wide ? 3 : 2;
        const src = wide ? 0xb0e40000 : 0xb4e40000;
        const code = Uint32Array.of(wide ? 0xffff0102 : 0xffff0101, 66, 0xb00f0000,
            wide ? 73 : 71, 0xb00f0001, src, ...wide ? [73, 0xb00f0002, src] : [],
            op, 0xb00f0000 + which, src, ...op === 76 ? [0xa0e40002] : [],
            1, 0x800f0000, 0xb0e40000 + which, 65535);
        /** @type {any} */
        const made = {};
        ok(device.CreatePixelShader(code, made));
        rust.createPixelShader(id, code);
        const rows = wide ? [0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 1] : [1.25, 0, 0, -1];
        const data = points.flatMap(([x, y])=>[x, y, 0.1, 0.25, 0.25, ...rows].map(word));
        const held = op !== 86;
        return { ...frame('ps1-matrix-' + op, record('SetFVF', wide ? 0xa80402 : 0x302),
            record('SetPixelShader', id), record('SetTexture', 0, 973),
            ...held ? [record('SetTexture', which, 973)] : [],
            ...op === 76 ? [record('SetPixelShaderConstantF', 2, 1, 1, 0, word(1), 0, 0)] : [],
            record('DrawPrimitiveUP', 5, 2, 1, data.length, ...data),
            ...held ? [record('SetTexture', which, 0)] : [],
            record('SetTexture', 0, 0), record('SetPixelShader', 0)),
        center, ids: [id, 973, ...held ? [973, 0] : [], 0, 0],
        objects: [made.shader, rgb, ...held ? [rgb, null] : [], null, null] };
    }
    // Scale and bias after a swizzle so negative values survive UNORM conversion.
    const modifiers = [2, 3, 4, 5, 6, 7, 8].map(mode=>{
        const id = 1200 + mode;
        const code = Uint32Array.of(0xffff0103, 66, 0xb00f0000,
            4, 0x800f0000, 0xb0c60000 + mode * 0x1000000, 0xa0e40000, 0xa0e40001, 65535);
        /** @type {any} */
        const made = {};
        ok(device.CreatePixelShader(code, made));
        rust.createPixelShader(id, code);
        const data = points.flatMap(([x, y])=>[x, y, 0.1, 0.25, 0.25].map(word));
        return { ...frame('ps1-src-' + mode, record('SetFVF', 0x102),
            record('SetPixelShader', id), record('SetTexture', 0, 973),
            record('SetPixelShaderConstantF', 0, 1, 2,
                ...[0.2, 0.2, 0.2, 0, 0.5, 0.5, 0.5, 1].map(word)),
            record('DrawPrimitiveUP', 5, 2, 1, data.length, ...data),
            record('SetTexture', 0, 0), record('SetPixelShader', 0)),
        ids: [id, 973, 0, 0], objects: [made.shader, rgb, null, null] };
    });
    /**
     * One negative component in each viewport, from x at top left to w
     * at bottom right. Green means a surviving fragment, blue a discard.
     *
     * @param {any} major @param {any} mask
     */
    function killMask(major, mask){
        const id = 1300 + major * 16 + mask;
        const code = Uint32Array.of(0xffff0000 + (major << 8),
            0x02000001, 0x800f0000, 0xa0e40000,
            0x01000041, 0x80000000 + (mask << 16),
            0x02000001, 0x800f0800, 0xa0e40001, 65535);
        /** @type {any} */
        const made = {};
        ok(device.CreatePixelShader(code, made));
        rust.createPixelShader(id, code);
        const half = edge / 2;
        const tiles = [0, 1, 2, 3].map(i=>{
            const x = (i & 1) * half, y = (i >> 1) * half;
            const values = [1, 1, 1, 1];
            values[i] = -1;
            return { x, y, commands: [
                record('SetViewport', 1, x, y, half, half, 0, word(1)),
                record('SetPixelShaderConstantF', 0, 1, 2, ...values.map(word), 0, word(1), 0,
                    word(1)),
                draw,
            ], rgba: mask & (1 << i) ? [0, 0, 255, 255] : [0, 255, 0, 255] };
        });
        return { ...frame('ps' + major + '-kill-' + mask, record('SetFVF', 2),
            record('Clear', 0, 0, 1, 0xff0000ff, word(1), 0), record('SetPixelShader', id),
            ...tiles.flatMap(t=>t.commands), record('SetPixelShader', 0)),
        probes: tiles.map(({ x, y, rgba })=>({ x: x + half / 2, y: y + half / 2, rgba })),
        ids: [id, 0], objects: [made.shader, null] };
    }
    // Two rows use only the red channel of the same sampled texel.
    // The second draw at z=0.5 must pass only for a far depth, including w=0.
    /** @type {any} */
    const zPair = {};
    const zCode = Uint32Array.of(0xffff0103, 66, 0xb00f0000,
        71, 0xb00f0001, 0xb0e40000, 84, 0xb00f0002, 0xb0e40000,
        1, 0x800f0000, 0xa0e40000, 65535);
    ok(device.CreatePixelShader(zCode, zPair));
    rust.createPixelShader(1400, zCode);
    /** @param {any} z @param {any} w */
    function matrixDepth(z, w){
        const data = points.flatMap(([x, y])=>[x, y, 0.1, 0.25, 0.25, z, 0, w, 0].map(word));
        return { ...frame('ps13-matrix-depth-' + z + '-' + w,
            record('SetFVF', 0x302), record('SetPixelShader', 1400), record('SetTexture', 0, 973),
            record('SetPixelShaderConstantF', 0, 1, 1, 0, word(1), 0, word(1)),
            record('DrawPrimitiveUP', 5, 2, 1, data.length, ...data),
            record('SetTexture', 0, 0), record('SetPixelShader', 0), record('SetFVF', 2), draw),
        center: w === 0 || z / w > 0.5 ? [255, 255, 255, 255] : [0, 255, 0, 255],
        ids: [1400, 973, 0, 0], objects: [zPair.shader, rgb, null, null] };
    }
    // VS 3.0 reads TEXLDL from s0..s3 (device slots 257..260). The
    // mixed draw reads a different s0 in the fragment stage.
    const yellow = map(1500, D3DFMT.A8R8G8B8, ()=>[0, 255, 255, 0]);
    const cyan = map(1501, D3DFMT.A8R8G8B8, ()=>[255, 255, 0, 255]);
    /** @type {any} */
    const vtfDecl = {};
    ok(device.CreateVertexDeclaration([{ Stream: 0, Offset: 0, Method: 0, Type: 2,
        Usage: 0, UsageIndex: 0 }], vtfDecl));
    rust.createVertexDeclaration(1502, new Uint8Array(Uint32Array.of(0, 2).buffer));
    const vtfVertex = [0, 1, 2, 3].map(n=>{
        /** @type {any} */
        const made = {};
        const code = Uint32Array.of(0xfffe0300, 0x05000051, 0xa00f0000, 0, 0, 0, 0,
            0x0200001f, 0x80000000, 0x900f0000, 0x0200001f, 0x90000000, 0xa00f0800 + n,
            0x0200001f, 0x80000000, 0xe00f0000, 0x0200001f, 0x8000000a, 0xe00f0001,
            0x0300005f, 0xe00f0001, 0xa0000000, 0xa0e40800 + n,
            0x02000001, 0xe00f0000, 0x90e40000, 65535);
        ok(device.CreateVertexShader(code, made));
        rust.createVertexShader(1510 + n, code);
        return made.shader;
    });
    const vtfPixel = [0, 1].map(mixed=>{
        /** @type {any} */
        const made = {};
        const code = Uint32Array.of(0xffff0300, 0x0200001f, 0x8000000a, 0x900f0000,
            ...mixed ? [0x0200001f, 0x90000000, 0xa00f0800,
                0x05000051, 0xa00f0000, word(0.25), word(0.25), 0, 0,
                0x03000042, 0x800f0000, 0xa0e40000, 0xa0e40800,
                0x03000005, 0x800f0800, 0x80e40000, 0x90e40000]
                : [0x02000001, 0x800f0800, 0x90e40000], 65535);
        ok(device.CreatePixelShader(code, made));
        rust.createPixelShader(1520 + mixed, code);
        return made.shader;
    });
    /** @param {any} n @param {any} second @param {any} mixed */
    function vertexFetch(n, second, mixed){
        const id = 1500 + second;
        return { ...frame('vs-texldl-' + n + '-' + second + '-' + mixed,
            record('SetVertexDeclaration', 1502), record('SetVertexShader', 1510 + n),
            record('SetPixelShader', 1520 + mixed), record('SetTexture', 257 + n, id),
            ...mixed ? [record('SetTexture', 0, 973)] : [], draw,
            ...mixed ? [record('SetTexture', 0, 0)] : [], record('SetTexture', 257 + n, 0),
            record('SetPixelShader', 0), record('SetVertexShader', 0), record('SetFVF', 2)),
        ids: [1502, 1510 + n, 1520 + mixed, id, ...mixed ? [973, 0] : [], 0, 0, 0],
        objects: [vtfDecl.declaration, vtfVertex[n], vtfPixel[mixed], second ? cyan : yellow,
            ...mixed ? [rgb, null] : [], null, null, null],
        center: mixed ? [0, 100, 40, 255] : second ? [0, 255, 255, 255] : [255, 255, 0, 0] };
    }
    const /** @type {any} */ depth = {}, depthPS = Uint32Array.of(0xffff0104,
        81, 0xa00f0001, 0, 0, word(1), word(1), 1, 0x800f0005, 0xa0e40000, 0xfffd,
        87, 0x800f0005, 1, 0x800f0000, 0xa0e40001, 0xffff);
    ok(device.CreatePixelShader(depthPS, depth));
    rust.createPixelShader(981, depthPS);
    const depthFrame = { ...frame('ps14-texdepth', record('SetFVF', 2),
        record('SetPixelShader', 981),
        record('SetPixelShaderConstantF', 0, 1, 1, word(0.25), word(1), 0, 0),
        draw, record('SetPixelShader', 0), draw),
    ids: [981, 0], objects: [depth.shader, null] };
    /** @type {any} */
    const pre = {};
    ok(device.CreateVertexDeclaration([9, 1, 12].map((Usage, i)=>({ Stream: 0,
        Offset: i*16, Method: 0, Type: 3, Usage, UsageIndex: 0 })), pre));
    rust.createVertexDeclaration(982, new Uint8Array(Uint32Array.of(
        0, 0x90003, 16 << 16, 0x10003, 32 << 16, 0xc0003).buffer));
    const preData = points.flatMap(([x, y])=>[64+x*48, 64+y*48, 0.5, 1,
        0.25, 0.5, 0.75, 1, 0.5, 0.25, 0.75, 1].map(word));
    const preFrames = [1, 12, 6].map((usage, i)=>{
        const id = 983+i, /** @type {any} */ made = {};
        const code = Uint32Array.of(0xffff0300, 0x0200001f, 0x80000000 | usage,
            0x900f0000, 0x02000001, 0x800f0800, 0x90e40000, 0xffff);
        ok(device.CreatePixelShader(code, made));
        rust.createPixelShader(id, code);
        return { ...frame('positiont-sm3-usage-' + usage, record('SetVertexDeclaration', 982),
            record('SetPixelShader', id), record('DrawPrimitiveUP', 5, 2, 1, 48, ...preData),
            record('SetPixelShader', 0)),
        ids: [982, id, 0], objects: [pre.declaration, made.shader, null] };
    });
    /** @type {any} */
    const nonFinite = {};
    const defPS = Uint32Array.of(0xffff0300,
        0x05000051, 0xa00f0000, 0x7fc00000, 0xff800000, 0x7f800000, word(0.75),
        0x02000001, 0x800f0800, 0xa0ff0000, 0xffff);
    ok(device.CreatePixelShader(defPS, nonFinite));
    rust.createPixelShader(986, defPS);
    const defFrame = { ...frame('nonfinite-def', record('SetFVF', 2),
        record('SetPixelShader', 986), draw, record('SetPixelShader', 0)),
    ids: [986, 0], objects: [nonFinite.shader, null] };
    /** @type {any} */
    const pred = {};
    const predPS = Uint32Array.of(0xffff0300,
        0x05000030, 0xf00f0000, 3, 0, 0, 0,
        0x0301005e, 0xb00f1000, 0xa0e40000, 0xa0e40001,
        0x02000001, 0x800f0000, 0xa0e40001,
        0x01000026, 0xf0e40000,
        0x14000002, 0x800f0000, 0xb0e41000, 0x80e40000, 0xa0e40002,
        0x01000060, 0xbd551000, 39,
        0x02000001, 0x800f0800, 0x80e40000, 0xffff);
    ok(device.CreatePixelShader(predPS, pred));
    rust.createPixelShader(987, predPS);
    const predFrame = { ...frame('predicated-add-breakp', record('SetFVF', 2),
        record('SetPixelShader', 987), record('SetPixelShaderConstantF', 0, 1, 3,
            ...[1, 0, 1, 0, 0.25, 0.5, 0.25, 1, 0.25, 0.25, 0.5, 0].map(word)),
        draw, record('SetPixelShader', 0)),
    ids: [987, 0], objects: [pred.shader, null] };
    const comparisons = [false, true].map((same, i)=>{
        const id = 988 + i;
        /** @type {any} */
        const made = {};
        // IFC compares c0.z and c1.y. BREAKC uses r0.r and c1.w after an add.
        const words = Uint32Array.of(0xffff0300,
            0x05000030, 0xf00f0000, 3, 0, 0, 0,
            0x02050029, 0xa0aa0000, 0xa0550001,
            0x02000001, 0x800f0000, 0xa0e40002, 42,
            0x02000001, 0x800f0000, 0xa0e40003, 43,
            0x01000026, 0xf0e40000,
            0x03000002, 0x800f0000, 0x80e40000, 0xa0e40004,
            0x0203002d, 0x80000000, 0xa0ff0001, 39,
            0x02000001, 0x800f0800, 0x80e40000, 0xffff);
        ok(device.CreatePixelShader(words, made));
        rust.createPixelShader(id, words);
        return { ...frame('ifc-ne-breakc-ge-' + (same ? 'equal' : 'different'), record('SetFVF', 2),
            record('SetPixelShader', id), record('SetPixelShaderConstantF', 0, 1, 5,
                ...[0, 1, same ? 1 : 0, 0, 0, 1, 0, 0.5,
                    0.25, 0.25, 0, 1, 0, 0, 0.5, 1, 0.25, 0.125, 0, 0].map(word)),
            draw, record('SetPixelShader', 0)),
        ids: [id, 0], objects: [made.shader, null] };
    });
    // Read back RT1, including a draw that must leave the entire attachment alone.
    const /** @type {any} */ extra = {}, /** @type {any} */ back = {};
    ok(device.GetRenderTarget(0, back));
    ok(device.CreateRenderTarget(edge, edge, D3DFMT.A8R8G8B8, false, extra));
    rust.createRenderTarget(990, edge, edge, D3DFMT.A8R8G8B8);
    const mrt = [[0], [1], [0, 1], [1]].map((outputs, i)=>{
        const id = 991 + i;
        /** @type {any} */
        const made = {};
        const words = Uint32Array.of(0xffff0300,
            ...outputs.flatMap(n=>[0x02000001, 0x800f0800 + n, 0xa0e40000 + n]), 0xffff);
        ok(device.CreatePixelShader(words, made));
        rust.createPixelShader(id, words);
        return { ...frame('mrt-read-1-shader-' + outputs.join('-') + (i === 3 ? '-default' : ''),
            record('SetFVF', 2),
            record('SetRenderTarget', 1, 990), record('SetPixelShader', id),
            ...(i === 1 ? [record('SetRenderState', 168, 0)] : []),
            record('SetPixelShaderConstantF', 0, 1, 2, ...[1, 0, 0, 1, 0, 1, 0, 1].map(word)),
            draw, record('SetPixelShader', 0), record('SetRenderTarget', 1, 0),
            record('StretchRect', 990, 1, 701, 1, 1, 0, 0, edge, edge, 0, 0, edge, edge)),
        center: outputs.includes(1) ? [0, 255, 0, 255] : [0, 0, 255, 255],
        ids: [990, id, 0, 0, 990, 701],
        objects: [extra.surface, made.shader, null, null, extra.surface, back.surface],
        prepare: ()=>{
            ok(device.ColorFill(extra.surface, null, 0xff0000ff));
            rust.colorFill(990, null, 0xff0000ff);
        } };
    });
    const /** @type {any} */ atiCube={}, /** @type {any} */ atiVolume={},
        /** @type {any} */ atiFlat={};
    const data=Uint8Array.of(17, 17, 0, 0, 0, 0, 0, 0, 1, 243, 36, 73, 146, 36, 73, 146);
    const atiScenes=[];
    ok(device.CreateTexture(4, 4, 1, 0, D3DFMT.ATI2, 1, atiFlat));
    rust.createTexture(8354, 4, 4, 1, 0, D3DFMT.ATI2, 1);
    ok(atiFlat.texture.LockRect(0, lock));
    ram.set(data, lock.pBits-base);
    ok(atiFlat.texture.UnlockRect(0));
    rust.uploadTexture(8354, 0, data, 16);
    atiScenes.push(sample('fixed-ati2-2d', 8354, atiFlat.texture, ()=>[.5, .5]));
    if (device.CreateCubeTexture(4, 1, 0, D3DFMT.ATI2, 1, atiCube)===0)
    {
        rust.createCubeTexture(8355, 4, 1, 0, D3DFMT.ATI2, 1);
        for (let face=0;face<6;face++)
        {
            ok(atiCube.texture.LockCubeRect(face, 0, lock));
            ram.set(data, lock.pBits-base);
            ok(atiCube.texture.UnlockCubeRect(face, 0));
            rust.uploadTexture(8355, 0, data, 16, face);
        }
        atiScenes.push(sample('fixed-ati2-cube', 8355, atiCube.texture, ()=>[.1, -1, .4], true));
    }
    if (device.CreateVolumeTexture(4, 4, 4, 1, 0, D3DFMT.ATI2, 1, atiVolume)===0)
    {
        rust.createVolumeTexture(8356, 4, 4, 4, 1, 0, D3DFMT.ATI2, 1);
        ok(atiVolume.texture.LockBox(0, lock));
        const values=new Uint8Array(64);
        for (let i=0;i<4;i++)values.set(data, 16*i);
        ram.set(values, lock.pBits-base);
        ok(atiVolume.texture.UnlockBox(0));
        rust.uploadTexture(8356, 0, values, 16, 0, 16);
        atiScenes.push(
            sample('fixed-ati2-volume', 8356, atiVolume.texture, ()=>[.125, .375, .625]));
    }
    return [...atiScenes,
        sample('fixed-33x33-L8', 931, luma.texture,
            (/** @type {number} */ x, /** @type {number} */ y)=>[(x+1)*0.5, (y+1)*0.5]),
        sample('fixed-cube-float3', 932, cube.texture, ()=>[0.1, -1, 0.4], true),
        sample('fixed-volume-slice2', 933, volume.texture, ()=>[0.125, 0.375, 0.625]),
        color, sampled, ...inputs, lone(0), lone(1), bump(22, du, 971), bump(23, lum, 972),
        perVertex, scaled, sprite, reverse(false), reverse(true),
        signedStep, branchFrame(0), branchFrame(1), signed, grad,
        legacyBump(false), legacyBump(true), depthFrame, ...preFrames, defFrame, predFrame,
        ...comparisons, ...mrt,
        ...[[72, [170, 130, 40, 255]], [74, [140, 160, 40, 255]],
            [76, [110, 190, 40, 255]], [77, [200, 100, 40, 255]],
            [86, [100, 200, 40, 255]]].map(matrixRead), ...modifiers,
        matrixDepth(0.25, 1), matrixDepth(0.75, 1), matrixDepth(0, 0),
        matrixDepth(1, 0), matrixDepth(-1, 1), matrixDepth(2, 1),
        ...[2, 3].flatMap(major=>Array.from({ length: 15 }, (_, i)=>killMask(major, i + 1))),
        ...[0, 1, 2, 3].map(n=>vertexFetch(n, 0, 0)), vertexFetch(0, 1, 0),
        vertexFetch(0, 1, 1), vertexFetch(3, 1, 1)];
}
