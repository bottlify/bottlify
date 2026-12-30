/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { vertex } from './d3d9-scenes.mjs';

export function largeScenes(){
    /** @type {any[]} */
    const out = [];
    /** @param {string} name @param {number} type @param {number} stride @param {number} count */
    function add(name, type, stride, count, bits = 0, first = 0){
        const color = out.length & 1 ? 0xff00ff00 : 0xffff0000;
        const quad = [[0, 0], [128, 0], [0, 128], [128, 128]];
        // Only the final two triangles cover pixels. Exercise the very end
        // of both ranges without forcing thousands of layers of overdraw.
        const n = type === 4 ? count*3 : count+2;
        const reach = bits ? first + 4 : n;
        const data = new Uint32Array(reach*(stride/4));
        /** @type {any} */
        const indices = bits === 16 ? new Uint16Array(n) : bits ? new Uint32Array(n) : null;
        const start = bits ? first : reach - (type === 4 ? 6 : 4);
        /** @param {number} at @param {number} i */
        const point = (at, i)=>data.set(vertex(quad[i][0], quad[i][1], color), at*stride/4);
        const order = type === 4 ? [0, 1, 2, 2, 1, 3] : type === 6 ? [0, 1, 3, 2] : [0, 1, 2, 3];
        if (indices)
        {
            indices.fill(first);
            indices.set(order.map(i=>first+i), n-order.length);
            for (let k=0;k<4;k++) point(start+k, k);
        }
        else
        {
            for (let k=0;k<order.length;k++) point(start+k, order[k]);
            if (type === 6)
            {
                point(0, 0);
            }
        }
        const vertices = new Uint8Array(data.buffer);
        const method = bits ? 'DrawIndexedPrimitiveUP' : 'DrawPrimitiveUP';
        const bytes = vertices.length + (indices?.byteLength ?? 0);
        const args =
            bits ? [type, first, 4, count, new Uint8Array(indices.buffer), bits===16 ? 101 : 102,
                vertices, stride] : [type, count, vertices, stride];
        const center = color === 0xff00ff00 ? [0, 255, 0, 255] : [255, 0, 0, 255];
        out.push({ name, method, args, bytes, center });
    }
    add('inline-before', 5, 256, 4093);
    add('header-overflow', 5, 256, 4094);
    add('wide-stride', 5, 256, 4095);
    add('direct-list', 4, 20, 18000);
    add('direct-list-cap', 4, 20, 65535);
    add('direct-fan', 6, 32, 40000);
    add('indexed16-restart', 5, 20, 2, 16, 65532);
    add('indexed16-minimum', 6, 32, 2, 16, 39000);
    add('indexed32-far', 5, 20, 2, 32, 69000);
    add('indexed32-list-cap', 4, 20, 65535, 32, 70000);
    add('indexed32-fan-cap', 6, 20, 65535, 32, 70000);
    add('inline-after', 4, 20, 2);
    return out;
}
