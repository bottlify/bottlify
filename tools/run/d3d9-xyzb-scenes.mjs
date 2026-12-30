/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { frame, record, word } from './d3d9-scenes.mjs';

/** @param {any} hr */
const ok = hr=>{ if (hr !== 0)
{
    throw new Error('D3D9 fixture HRESULT ' + hr);
} };
const corners = [[-1, 1], [1, 1], [-1, -1], [1, -1]];
const white = [255, 255, 255, 255], green = [0, 255, 0, 255], red = [255, 0, 0, 255];
/** @param {any} data @param {number} stride @param {any} indexed */
const draw = (data, stride, indexed)=>indexed
    ? record('DrawIndexedPrimitiveUP', 5, 0, 4, 2, 1, 101, 1, stride, 0x10000, 0x30002, ...data)
    : record('DrawPrimitiveUP', 5, 2, 1, stride, ...data);

/** @param {any} device @param {Uint8Array} ram @param {number} base @param {any} rust */
export function xyzbScenes(device, ram, base, rust){
    const /** @type {any} */ out = {}, /** @type {any} */ lock = {};
    ok(device.CreateTexture(2, 2, 1, 0, 21, 1, out));
    ok(out.texture.LockRect(0, lock, null, 0));
    const pixels = new Uint8Array(2 * lock.Pitch);
    pixels.set([0, 0, 255, 255, 0, 255, 0, 255]);
    pixels.set([255, 0, 0, 255, 0, 255, 255, 255], lock.Pitch);
    ram.set(pixels, lock.pBits - base);
    ok(out.texture.UnlockRect(0));
    rust.createTexture(5141, 2, 2, 1, 0, 21, 1);
    rust.uploadTexture(5141, 0, pixels, lock.Pitch);
    /**
     * @param {string} name @param {any} commands @param {boolean} textured
     * @param {number[]} center @param {any} [ids] @param {any} [objects]
     */
    const render = (name, commands, textured, center, ids = [], objects = [])=>({
        ...frame(name, ...commands.slice(0, -1),
            record('SetTexture', 0, textured ? 5141 : 0), commands.at(-1),
            record('SetTexture', 0, 0)),
        center, ids: [...ids, textured ? 5141 : 0, 0],
        objects: [...objects, textured ? out.texture : null, null],
    });

    /**
     * Keep the stride and all render states equal across the first eight
     * formats, so an incorrectly reused input layout reads a weight or padding.
     *
     * @param {string} name @param {number} n
     */
    function weighted(name, n, flags = 0, options = {}){
        const { tex, lit, indexed, streamed } = /** @type {any} */ (options);
        const fvf = (n ? n*2+4 : 2) | flags | 0x40 | (lit ? 0x10 : 0) | (tex ? 0x100 : 0);
        const stride = 48;
        const data = corners.flatMap(([x, y])=>{
            const v = [word(x), word(y), word(0.25), ...Array(n).fill(word(0.125)),
                ...(lit ? [0, 0, word(-1)] : []), tex ? 0xffffffff : 0xff00ff00,
                ...(tex ? [word(0.75), word(0.25)] : [])];
            return v.concat(Array(stride/4 - v.length).fill(0xff0000ff));
        });
        const commands = [record('SetFVF', fvf)];
        if (lit)
        {
            commands.push(record('SetRenderState', 137, 1), record('LightEnable', 0, 1));
        }
        if (!streamed)
        {
            return render(name, [...commands, draw(data, stride, indexed)], tex, green);
        }
        const /** @type {any} */ vb = {}, /** @type {any} */ span = {};
        const bytes = new Uint8Array(Uint32Array.from(data).buffer);
        ok(device.CreateVertexBuffer(bytes.length, 0, 0, 0, vb));
        rust.createVertexBuffer(5130, bytes.length, 0, 0, 0);
        ok(vb.buffer.Lock(0, bytes.length, span, 0));
        ram.set(bytes, span.pBits - base);
        rust.lock(5130, 0, bytes.length, 0, 0).set(bytes);
        ok(vb.buffer.Unlock());
        rust.unlock(5130, 0);
        return render(name, [...commands, record('SetStreamSource', 0, 5130, 0, stride),
            record('DrawPrimitive', 5, 0, 2)], tex, green, [5130], [vb.buffer]);
    }

    let next = 5150;
    /**
     * @param {any} name @param {any} type @param {any} usage @param {any} offset
     * @param {number} index @param {boolean} indexed
     */
    function absent(name, type, usage, offset, index, indexed){
        /** @type {any} */
        const decl = {};
        const id = next++;
        const elements = [[0, 0, 2, 0, 0], [1, offset, type, usage, index]];
        ok(device.CreateVertexDeclaration(elements.map(
            ([Stream, Offset, Type, Usage, UsageIndex])=>
                ({ Stream, Offset, Type, Usage, Method: 0, UsageIndex })), decl));
        rust.createVertexDeclaration(id, new Uint8Array(Uint32Array.of(
            0, 2, 1 | offset<<16, type | usage<<16 | index<<24).buffer));
        const data = corners.flatMap(([x, y])=>[word(x), word(y), word(0.25)]);
        const center = usage === 5 ? red : usage === 10 && !index ? [0, 0, 0, 0] : white;
        return render((indexed ? 'indexed/' : 'up/') + name, [record('SetVertexDeclaration', id),
            draw(data, 12, indexed)], usage === 5, center, [id], [decl.declaration]);
    }

    const scenes = [
        weighted('xyz-control', 0),
        ...[1, 2, 3, 4, 5].map(n=>weighted('xyzb' + n, n)),
        weighted('xyzb2-ubyte4', 2, 0x1000),
        weighted('xyzb2-d3dcolor', 2, 0x8000),
        weighted('xyzb1-tex', 1, 0, { tex: true }),
        weighted('xyzb4-indexed-tex', 4, 0x1000, { tex: true, indexed: true }),
        weighted('xyzb5-normal', 5, 0, { lit: true }),
        weighted('xyzb3-streamed', 3, 0, { streamed: true }),
        weighted('xyz-repeat', 0),
    ];
    for (const [name, type, usage, offset, index] of /** @type {any[][]} */ ([
        ['color', 4, 10, 0, 0], ['normal', 2, 3, 0, 0],
        ['texcoord', 1, 5, 0, 0], ['color-offset', 4, 10, 4, 0], ['specular', 4, 10, 0, 1],
        ['psize', 0, 4, 0, 0]]))
    {
        for (const indexed of [false,
            true]) scenes.push(absent(name, type, usage, offset, index, indexed));
    }
    return scenes;
}
