/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { frame, record, word } from './d3d9-scenes.mjs';

/**
 * Identity shaders keep each primitive's provoking color visible, including
 * the mixed fixed/program paths and SM3's explicitly declared color semantic.
 *
 * @param {any} device @param {any} rust
 */
export function flatScenes(device, rust){
    const stages = new Map([[0, null]]);
    /** @param {string} kind @param {number} id @param {Uint32Array} code */
    const create = (kind, id, code)=>{
        const method = 'Create' + kind + 'Shader';
        /** @type {any} */
        const out = {};
        if (device[method](code, out) !== 0)
        {
            throw new Error(method + ' failed');
        }
        rust['create' + kind + 'Shader'](id, code);
        stages.set(id, out.shader);
    };
    const codes = [[0, 0]];
    for (const model of [1, 2, 3])
    {
        const version = model === 1 ? 0x101 : model << 8;
        const dcl = model === 1 ? 31 : 0x0200001f;
        const mov = model === 1 ? 1 : 0x02000001;
        const vs = 0xff003000 + model;
        const ps = vs + 4;
        const pos = model === 3 ? 0xe00f0000 : 0xc00f0000;
        const color = model === 3 ? 0xe00f0001 : 0xd00f0000;
        const decl = model === 3 ? [dcl, 0x80000000, pos, dcl, 0x8000000a, color] : [];
        create('Vertex', vs, Uint32Array.of(0xfffe0000 | version,
            dcl, 0x80000000, 0x900f0000, dcl, 0x8000000a, 0x900f0001, ...decl,
            mov, pos, 0x90e40000, mov, color, 0x90e40001, 65535));
        create('Pixel', ps, Uint32Array.of(0xffff0000 | version,
            ...model === 1 ? [] : [dcl, model === 2 ? 0x80000000 : 0x8000000a, 0x900f0000],
            mov, model === 1 ? 0x800f0000 : 0x800f0800, 0x90e40000, 65535));
        codes.push([vs, ps]);
    }
    const quad = [0xffff0000, 0xff00ff00, 0xff0000ff, 0xffffffff].map((c, i)=>
        [word(i & 2 ? 1 : -1), word(i & 1 ? 1 : -1), 0, c]);
    // The earlier world-view-projection scene leaves all three transforms
    // bound. Fixed-function positions here must cover the same quad as the VS.
    const identity = [256, 2, 3].map(state=>record('SetTransform', state, 1,
        ...[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1].map(word)));
    /** @param {any} vertex @param {any} pixel */
    const make = (vertex, pixel, list = false, shade = 1)=>{
        const ids = [codes[vertex][0], codes[pixel][1], 0, 0];
        const indices = list ? [0, 1, 2, 2, 1, 3] : [0, 1, 2, 3];
        const name = 'shademode-' + shade + '-vs' + vertex + '-ps' + pixel
            + (list ? '-list' : '-strip');
        // Scale the two Wine sample points from 640 x 480 to 128 x 128.
        const probes = shade === 1 ? [[20, 27, 255, 0, 0, 255],
            [100, 93, 0, list ? 0 : 255, list ? 255 : 0, 255]] : [];
        return { probes: probes.map(([x, y, ...rgba])=>({ x, y, rgba })),
            ...frame(name, ...identity, record('SetFVF', 0x42), record('SetRenderState', 9, shade),
                record('SetVertexShader', ids[0]), record('SetPixelShader', ids[1]),
                record('DrawPrimitiveUP', list ? 4 : 5, 2, 1, 16, ...indices.flatMap(i=>quad[i])),
                record('SetPixelShader', 0), record('SetVertexShader', 0),
                record('SetRenderState', 9, 2)), ids, objects: ids.map(id=>stages.get(id)) };
    };
    return [make(0, 0), make(0, 0, true), make(0, 0, false, 3), make(0, 0, false, 2),
        make(1, 1), make(1, 1, true), make(0, 1), make(1, 0), make(2, 2), make(3, 3),
        make(3, 3, false, 2)];
}
