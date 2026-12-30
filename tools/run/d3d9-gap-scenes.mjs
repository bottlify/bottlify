/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { edge, frame, record, word } from './d3d9-scenes.mjs';
import { toHalf } from '../../modules/core/src/system/floats.js';

/** @param {any} hr */
const ok = hr=>{ if (hr !== 0)
{
    throw new Error('D3D9 fixture HRESULT ' + hr);
} };
/** @param {number} u @param {number} v */
const half = (u, v)=>toHalf(u) | (toHalf(v) << 16);
/** @param {number} kind @param {number} u @param {number} v */
const pair = (kind, u, v)=>kind === 15 ? [half(u, v)]
    : kind === 16 ? [half(u, v), half(0, 1)] : [word(u), word(v)];
const ps = Uint32Array.of(0xffff0200, 0x0200001f, 0x80000000, 0xb00f0000,
    0x0200001f, 0x90000000, 0xa00f0800, 0x03000042, 0x800f0000, 0xb0e40000, 0xa0e40800,
    0x02000001, 0x800f0800, 0x80e40000, 65535);

/** @param {any} device @param {Uint8Array} ram @param {number} base @param {any} rust */
export function gapScenes(device, ram, base, rust){
    const /** @type {any} */ out = {}, /** @type {any} */ lock = {}, /** @type {any} */ shader = {};
    ok(device.CreatePixelShader(ps, shader));
    rust.createPixelShader(5140, ps);
    ok(device.CreateTexture(2, 2, 1, 0, 21, 1, out));
    ok(out.texture.LockRect(0, lock, null, 0));
    const pixels = new Uint8Array(2 * lock.Pitch);
    pixels.set([0, 0, 255, 255, 0, 255, 0, 255]);
    pixels.set([255, 0, 0, 255, 0, 255, 255, 255], lock.Pitch);
    ram.set(pixels, lock.pBits - base);
    ok(out.texture.UnlockRect(0));
    rust.createTexture(5141, 2, 2, 1, 0, 21, 1);
    rust.uploadTexture(5141, 0, pixels, lock.Pitch);
    let next = 5150;
    function scene(/** @type {string} */ name, /** @type {number} */ kind,
        /** @type {any} */ { extra = [], screen = false, secondary = false, pixel = false,
            indexed = false, transformed = false } = {})
    {
        const id = next++;
        /** @type {any} */
        const decl = {};
        /** @type {any[]} */
        const elements = [];
        let offset = 0;
        /** @param {number} Type @param {number} Usage @param {number} words */
        function add(Type, Usage, words, UsageIndex = 0){
            elements.push({ Stream: 0, Offset: offset, Type, Method: 0, Usage, UsageIndex });
            offset += words * 4;
        }
        if (screen)
        {
            add(3, 9, 4);
        }
        else
        {
            add(2, 0, 3);
        }
        for (const usage of extra) add(2, usage, 3);
        if (secondary)
        {
            add(1, 5, 2);
        }
        add(kind, 5, pair(kind, 0, 0).length, Number(secondary));
        ok(device.CreateVertexDeclaration(elements, decl));
        const layout = elements.flatMap(e=>[e.Stream | e.Offset << 16,
            e.Type | e.Usage << 16 | e.UsageIndex << 24]);
        rust.createVertexDeclaration(id, new Uint8Array(Uint32Array.from(layout).buffer));
        const data = [[0, 0], [1, 0], [0, 1], [1, 1]].flatMap(([x, y])=>[
            ...(screen ? [x * edge - 0.5, y * edge - 0.5, 0.1, 1] : [x*2-1, 1-y*2, 0.1]).map(word),
            ...extra.flatMap(()=>[word(0), word(0), word(1)]),
            ...(secondary ? pair(1, 0.75, 0.25) : []),
            ...pair(kind, secondary || transformed ? 0.25 : 0.75, secondary ? 0.75 : 0.25)]);
        const call = indexed
            ? record('DrawIndexedPrimitiveUP', 5, 0, 4, 2, 1, 101, 1, offset, 0x10000, 0x30002,
                ...data)
            : record('DrawPrimitiveUP', 5, 2, 1, offset, ...data);
        return { ...frame(name, record('SetVertexDeclaration', id), record('SetTexture', 0, 5141),
            record('SetTextureStageState', 0, 11, Number(secondary)),
            record('SetTextureStageState', 0, 24, transformed ? 2 : 0),
            ...(transformed ? [record('SetTransform', 16, 1,
                ...[1, 0, 0, 0, 0, 1, 0, 0, 0.5, 0, 1, 0, 0, 0, 0, 1].map(word))] : []),
            record('SetPixelShader', pixel ? 5140 : 0), call, record('SetPixelShader', 0),
            record('SetTexture', 0, 0)), ids: [id, 5141, pixel ? 5140 : 0, 0, 0],
        objects: [decl.declaration, out.texture, pixel ? shader.shader : null, null, null],
        center: secondary ? [0, 0, 255, 255] : [0, 255, 0, 255] };
    }
    function streamed(){
        const data =
            new Uint8Array(Uint32Array.from([[0, 0], [1, 0], [0, 1], [1, 1]].flatMap(([x, y])=>
                [word(x*2-1), word(1-y*2), word(0.1), 0xffff0000, 0])).buffer);
        const /** @type {any} */ decl = {}, /** @type {any} */ vb = {},
            /** @type {any} */ span = {};
        ok(device.CreateVertexBuffer(data.length, 0, 0, 0, vb));
        rust.createVertexBuffer(5130, data.length, 0, 0, 0);
        ok(vb.buffer.Lock(0, data.length, span, 0));
        ram.set(data, span.pBits - base);
        rust.lock(5130, 0, data.length, 0, 0).set(data);
        ok(vb.buffer.Unlock());
        rust.unlock(5130, 0);
        // Same additional, unbound TANGENT stream as the previous negative
        // draw test. Fixed-function processing only consumes POSITION and COLOR.
        ok(device.CreateVertexDeclaration([[0, 0, 2, 0], [0, 12, 4, 10], [1, 0, 10, 6]].map(
            ([Stream, Offset, Type, Usage])=>
                ({ Stream, Offset, Type, Usage, Method: 0, UsageIndex: 0 })), decl));
        rust.createVertexDeclaration(5131, new Uint8Array(Uint32Array.of(
            0, 2, 0xc0000, 0xa0004, 1, 0x6000a).buffer));
        return { ...frame('streamed-unused-tangent', record('SetVertexDeclaration', 5131),
            record('SetStreamSource', 0, 5130, 0, 20), record('DrawPrimitive', 5, 0, 2),
            record('SetStreamSource', 0, 0, 0, 0)), ids: [5131, 5130, 0],
        objects: [decl.declaration, vb.buffer, null], center: [255, 0, 0, 255] };
    }
    return [
        scene('float2-control', 1),
        scene('half2', 15),
        scene('half4', 16),
        scene('half2-count2', 15, { transformed: true }),
        scene('half4-texcoord1', 16, { secondary: true }),
        scene('half2-positiont', 15, { screen: true }),
        scene('half2-indexed', 15, { indexed: true }),
        scene('half4-ps20', 16, { pixel: true }),
        scene('tangent-binormal', 1, { extra: [6, 7] }),
        scene('tess-fog-depth-sample', 1, { extra: [8, 11, 12, 13] }),
        scene('half2-tangent-binormal', 15, { extra: [6, 7] }),
        streamed(),
        scene('float2-repeat', 1),
    ];
}
