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
/** @param {any} words */
const pack = words=>new Uint8Array(Uint32Array.from(words).buffer);
const corners = [[-1, 1], [1, 1], [-1, -1], [1, -1]];
/** @param {number} n @param {number} id @param {number} offset @param {number} stride */
const source = (n, id, offset, stride)=>record('SetStreamSource', n, id, offset, stride);
/** @param {number} n @param {number} f */
const freq = (n, f)=>record('SetStreamSourceFreq', n, f);
const green = [0, 255, 0, 255], blue = [0, 0, 255, 255];

/** @param {any} device @param {Uint8Array} ram @param {number} base @param {any} rust */
export function splitBiasScenes(device, ram, base, rust){
    /** @type {any[]} */
    const scenes = [];
    // Reuse every ID on the next scene after both readers drop their references.
    const pos = 6131, col = 6132, uv = 6133, ib = 6134, decl = 6135, tex = 6136;
    /** @type {any} */
    let drop;
    /**
     * @param {string} name @param {number} type @param {boolean} wide @param {number} bias
     * @param {number} first
     */
    function add(name, type, wide, bias, first, options = {}){
        const { gaps = [2, 3, 4], instance, inverse, flat } = /** @type {any} */ (options);
        const start = first + bias;
        const indices = (type === 4 ? [0, 1, 2, 2, 1, 3] : type === 5 ? [0, 1, 2, 3] : [0, 1, 3, 2])
            .map(i=>i+first);
        /** @type {any} */
        const scene = { ...frame(name,
            record('SetVertexDeclaration', decl), source(0, pos, 4+gaps[0]*16, 16),
            source(1, col, instance ? 0 : gaps[1]*8, 8), source(2, uv, 4+gaps[2]*8, 8),
            ...(instance ? [freq(0, 0x40000002), freq(1, 0x80000001)] : []),
            record('SetIndices', ib), record('SetTexture', 0, tex),
            record('SetRenderState', 9, flat ? 1 : 2),
            record('DrawIndexedPrimitive', type, bias, first, 4, 1, 2),
            record('SetRenderState', 9, 2), record('SetTexture', 0, 0), record('SetIndices', 0),
            ...(instance ? [freq(0, 1), freq(1, 1)] : []),
            source(0, 0, 0, 0), source(1, 0, 0, 0), source(2, 0, 0, 0), record('SetFVF', 0x44)),
        center: inverse ? blue : green,
        ids: [decl, pos, col, uv, ib, tex, 0, 0, 0, 0, 0] };
        scene.prepare = ()=>{
            drop?.();
            /** @param {number} id @param {any} bytes @param {number} [format] */
            const make = (id, bytes, format)=>{
                const /** @type {any} */ out = {}, /** @type {any} */ span = {};
                if (format)
                {
                    ok(device.CreateIndexBuffer(bytes.length, 0, format, 0, out));
                    rust.createIndexBuffer(id, bytes.length, 0, format, 0);
                }
                else
                {
                    ok(device.CreateVertexBuffer(bytes.length, 0, 0, 0, out));
                    rust.createVertexBuffer(id, bytes.length, 0, 0, 0);
                }
                ok(out.buffer.Lock(0, bytes.length, span, 0));
                ram.set(bytes, span.pBits-base);
                rust.lock(id, 0, bytes.length, 0, 0).set(bytes);
                ok(out.buffer.Unlock());
                rust.unlock(id, 0);
                return out.buffer;
            };
            const elements = [[0, 2, 0], [1, 4, 10], [2, 1, 5]];
            const /** @type {any} */ d = {}, /** @type {any} */ image = {},
                /** @type {any} */ pixels = {};
            ok(device.CreateVertexDeclaration(elements.map(([Stream, Type, Usage])=>
                ({ Stream, Offset: 0, Type, Method: 0, Usage, UsageIndex: 0 })), d));
            rust.createVertexDeclaration(decl,
                pack(elements.flatMap(([n, t, u])=>[n, t | (u<<16)])));
            const vertices = make(pos, pack([...Array(1+4*(gaps[0]+start)).fill(0),
                ...corners.flatMap(([x, y])=>[word(x), word(y), word(0.25), 0])]));
            const colors = make(col, pack([...(instance ? [] : Array(2*(gaps[1]+start)).fill(0)),
                ...Array(instance ? 2 : 4).fill([0xffffffff, 0]).flat()]));
            const coords = make(uv, pack([...Array(1+2*(gaps[2]+start)).fill(0),
                ...corners.flatMap(()=>[word(0.75), word(0.25)])]));
            const Index = wide ? Uint32Array : Uint16Array;
            const order =
                make(ib, new Uint8Array(Index.from([23, ...indices, 42]).buffer), wide ? 102 : 101);
            ok(device.CreateTexture(2, 2, 1, 0, 21, 1, image));
            ok(image.texture.LockRect(0, pixels, null, 0));
            const data = new Uint8Array(2*pixels.Pitch);
            data.set([0, 0, 255, 255, ...(inverse ? [255, 0, 0, 255] : [0, 255, 0, 255])]);
            ram.set(data, pixels.pBits-base);
            ok(image.texture.UnlockRect(0));
            rust.createTexture(tex, 2, 2, 1, 0, 21, 1);
            rust.uploadTexture(tex, 0, data, pixels.Pitch);
            scene.objects =
                [d.declaration, vertices, colors, coords, order, image.texture, null, null, null,
                    null, null];
            drop = ()=>{
                for (const o of scene.objects) o?.release();
                rust.releaseTexture(tex);
                rust.releaseVertexDeclaration(decl);
                for (const id of [pos, col, uv, ib]) rust.releaseBuffer(id);
                if (rust.stats.liveBuffers || rust.stats.liveImages)
                {
                    throw new Error('live GPU resources after '+name);
                }
            };
        };
        scenes.push(scene);
    }
    add('plain16', 5, false, 0, 0);
    add('reuse32', 4, true, 1, 0, { inverse: true });
    for (const wide of [false, true])
    {
        const bits = wide ? 32 : 16;
        add('list'+bits, 4, wide, -1, 0);
        add('strip'+bits, 5, wide, -2, 0, { inverse: true });
        add('fan'+bits, 6, wide, -2, 1, { gaps: [4, 2, 3] });
        add('flat'+bits, 5, wide, -2, 0, { flat: true, inverse: true, gaps: [3, 4, 2] });
        add('residual'+bits, 5, wide, -3, 1);
        add('instance'+bits, 5, wide, -2, 0, { instance: true, inverse: true });
        add('no-common'+bits, 4, wide, -1, 1, { gaps: [2, 0, 1] });
    }
    add('reuse16', 5, false, 0, 0, { inverse: true });
    scenes.at(-1).finish = ()=>drop();
    return scenes;
}
