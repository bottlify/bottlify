/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { background, vertex, record } from './d3d9-scenes.mjs';

export function directScenes(){
    /** @type {any[]} */
    const out = [];
    /**
     * @param {string} name @param {number} type @param {boolean | null} wide
     * @param {number} count
     */
    function add(name, type, wide, count, minimum = 0, batched = false){
        const color = out.length & 1 ? 0xff00ff00 : 0xffff0000;
        const quad = [[0, 0], [128, 0], [0, 128], [128, 128]];
        const order = type === 4 ? [0, 1, 2, 2, 1, 3] : type === 6 ? [0, 1, 3, 2] : [0, 1, 2, 3];
        const indices = Array(count).fill(order).flat().map(i=>minimum + i);
        const indexed = wide != null;
        const points = indexed ? [...Array(minimum).fill(0), 0, 1, 2, 3] : indices;
        const vertices =
            new Uint8Array(
                Uint32Array.from(points.flatMap(i=>vertex(quad[i][0], quad[i][1], color))).buffer);
        const Index = wide ? Uint32Array : Uint16Array;
        const data = new Uint8Array(Index.from(indices).buffer);
        const n = count*2;
        const args = indexed ? [type, minimum, 4, n, data, wide ? 102 : 101, vertices, 20]
            : [type, n, vertices, 20];
        const method = indexed ? 'DrawIndexedPrimitiveUP' : 'DrawPrimitiveUP';
        const bytes = vertices.length + (indexed ? data.length : 0);
        const packet = batched ? new Uint8Array(Uint32Array.from(record(method, type, n, 1, 20,
            ...new Uint32Array(vertices.buffer))).buffer) : null;
        const center = color === 0xff00ff00 ? [0, 255, 0, 255] : [255, 0, 0, 255];
        out.push({ name, method, args, packet, bytes, center });
    }
    add('ring-control', 5, null, 1, 0, true);
    add('direct-strip', 5, null, 1);
    add('direct-fan', 6, null, 1);
    add('direct-index16', 5, false, 1, 2);
    add('direct-index32', 6, true, 1, 3);
    add('direct-list-16440', 4, null, 137);
    add('direct-list-120000', 4, null, 1000);
    add('direct-index16-large', 4, false, 1500, 1);
    add('direct-index32-large', 4, true, 750, 3);
    add('ring-after-direct', 5, null, 1, 0, true);
    return out;
}

/** @param {any} device @param {any} scene @param {boolean} live */
export function paint(device, scene, live){
    /** @param {any} hr */
    function ok(hr){ if (hr !== 0)
    {
        throw new Error(scene.name+' HRESULT '+hr);
    } }
    ok(device.SetRenderState(22, 1));
    ok(device.SetRenderState(137, 0));
    ok(device.SetRenderState(7, 0));
    ok(device.SetFVF(0x44));
    ok(device.Clear(0, null, 1, background, 1, 0));
    ok(device.BeginScene());
    if (scene.packet && live)
    {
        if (device.commands(scene.packet, []) !== 1)
        {
            throw new Error('D3D9 ring failed');
        }
    }
    else
    {
        ok(device[scene.method](...scene.args));
    }
    ok(device.EndScene());
}
