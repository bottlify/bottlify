/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { D3DRS } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { frame, record, word } from './d3d9-scenes.mjs';

export const width = 640, height = 480;
/** @param {any} device @param {any} rust */
export function clipScenes(device, rust){
    const /** @type {any} */ target = {}, /** @type {any} */ level = {}, /** @type {any} */ back = {};
    if (device.GetRenderTarget(0, back)
        || device.CreateTexture(width, height, 1, 1, 21, 0, target)
        || target.texture.GetSurfaceLevel(0, level))
    {
        throw new Error('D3D9 clip fixture target failed');
    }
    rust.setDefaultSurfaces(701, 702);
    rust.createTexture(5000, width, height, 1, 1, 21, 0);
    rust.getSurfaceLevel(5001, 5000, 0);
    const stages = new Map([[0, null], [701, back.surface], [5001, level.surface]]);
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
        return id;
    };
    const vs = create('Vertex', 0xff004001, Uint32Array.of(0xfffe0200,
        0x0200001f, 0x80000000, 0x900f0000, 0x0200001f, 0x8000000a, 0x900f0001,
        0x02000001, 0xc00f0000, 0x90e40000, 0x02000001, 0xd00f0000, 0x90e40001, 65535));
    const ps = create('Pixel', 0xff004002, Uint32Array.of(0xffff0200,
        0x0200001f, 0x80000000, 0x900f0000, 0x02000001, 0x800f0800, 0x90e40000, 65535));
    /** @param {string} key @param {number} value */
    const state = (key, value)=>record('SetRenderState', /** @type {any} */ (D3DRS)[key], value);
    /** @param {any} value */
    const mask = value=>state('CLIPPLANEENABLE', value);
    /** @param {number} n @param {number} x @param {number} y @param {number} d */
    const plane = (n, x, y, d)=>record('SetClipPlane', n, 1, word(x), word(y), 0, word(d));
    /** @param {number} kind */
    const matrix = (kind, y = 0)=>record('SetTransform', kind, 1,
        ...[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, y, 0, 1].map(word));
    const yellow = 0xfff9e814, blue = 0xff002b7f;
    /** @param {number} color */
    const quad = (color, screen = false)=>record('DrawPrimitiveUP', 5, 2, 1, screen ? 20 : 16,
        ...[0, 1, 2, 3].flatMap(i=>screen
            ? [word(i & 2 ? width : 0), word(i & 1 ? 0 : height), 0, word(1), color]
            : [word(i & 2 ? 1 : -1), word(i & 1 ? 1 : -1), 0, color]));
    const mid = height / 2;
    const center = 0.5 / height;
    /** @param {number} x @param {number} y @param {number} color */
    const point = (x, y, color)=>({ x, y, rgba: [color >> 16 & 255, color >> 8 & 255,
        color & 255, 255] });
    /**
     * Wine visual.c clip_planes: a quarter-pixel offset, both sides of the boundary.
     *
     * @param {number} row
     */
    const probes = (row, below = yellow)=>[1, width-2].flatMap(x=>
        [point(x, row, blue), point(x, row+1, below)]);
    /**
     * @param {string} name @param {number} vertex @param {number} pixel @param {any} checks
     * @param {...any} commands
     */
    const make = (name, vertex, pixel, checks, ...commands)=>{
        const offscreen = name.endsWith('-offscreen');
        const ids = [...offscreen ? [5001] : [], vertex, pixel, 0, 0,
            ...offscreen ? [701, 5001, 701] : []];
        return { ...frame('clip-'+name, matrix(256), matrix(2), matrix(3),
            ...offscreen ? [record('SetRenderTarget', 0, 5001)] : [],
            record('SetViewport', 1, 0, 0, width, height, 0, word(1)),
            record('Clear', 0, 0, 1, 0xffffffff, word(1), 0),
            state('CLIPPING', 1), state('ZENABLE', 0), state('ZWRITEENABLE', 0),
            record('SetFVF', 0x42), record('SetVertexShader', vertex),
            record('SetPixelShader', pixel), plane(0, 0, 1, center),
            mask(0), quad(yellow), mask(1), ...commands,
            mask(0), state('CLIPPING', 1), state('SHADEMODE', 2),
            record('SetVertexShader', 0), record('SetPixelShader', 0),
            ...offscreen ? [record('SetRenderTarget', 0, 701),
                record('StretchRect', 5001, 1, 701, 1, 1, 0, 0, width, height, 0, 0, width, height)]
                : []),
        probes: checks, ids, objects: ids.map(id=>stages.get(id)) };
    };
    return [make('fixed', 0, 0, probes(mid), quad(blue)),
        make('fixed-offscreen', 0, 0, probes(mid), quad(blue)),
        make('vs', vs, 0, probes(mid), quad(blue)),
        make('vs-offscreen', vs, 0, probes(mid), quad(blue)),
        make('ps', 0, ps, probes(mid), quad(blue)),
        make('both', vs, ps, probes(mid), quad(blue)),
        make('world', 0, 0, probes(mid+height/8), matrix(256, 0.25), matrix(2, -0.25), quad(blue)),
        make('vs-ignores-world', vs, 0, probes(mid), matrix(256, 0.25), quad(blue)),
        make('disabled', 0, 0, probes(mid, blue), state('CLIPPING', 0), quad(blue)),
        make('screen', 0, 0, probes(mid, blue), record('SetFVF', 0x44), quad(blue, true)),
        make('high-bits', vs, ps, probes(mid, blue), mask(0x40), quad(blue)),
        make('sparse', 0, 0, [point(1, mid, yellow), point(width-2, mid, blue),
            point(width-2, mid+1, yellow)], plane(5, 1, 0, center), mask(33), quad(blue)),
        make('flat', vs, ps, probes(mid), state('SHADEMODE', 1), quad(blue)),
        ...[0, vs].map(vertex=>make('rewrite-'+Number(!!vertex), vertex, 0, probes(mid),
            plane(0, 0, 1, -2), quad(blue), plane(0, 0, 1, center), quad(blue)))];
}

