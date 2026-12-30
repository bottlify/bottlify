/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Byte-for-byte inputs shared by JS runCommands and the Wasm device. */
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { D3DRS } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { D3DPT, D3DFMT_INDEX } from '../../modules/core/src/layers/graphics/d3d8/constants.js';
import { FVF } from '../../modules/core/src/layers/graphics/webgpu/internal/vertexformat.js';

export const edge = 128;
export const background = 0xff172335;
const red = 0xffe44529;
const green = 0xff30d699;
const blue = 0xff275bcf;
const yellow = 0xfffbc347;
/** @param {any} n */
export const word = n=>new Uint32Array(Float32Array.of(n).buffer)[0];
/** @param {string} name @param {...any} args */
export const record = (name, ...args)=>[commandSlot(name), 8 + args.length * 4, ...args];
/** @param {string} name @param {number} n */
const state = (name, n)=>record('SetRenderState', /** @type {any} */ (D3DRS)[name], n);
/** @param {number} x @param {number} y @param {number} w @param {number} h */
const viewport = (x, y, w, h)=>record('SetViewport', 1, x, y, w, h, 0, word(1));
/** @param {number} x @param {number} y @param {number} c */
export const vertex = (x, y, c, z = 0.5, rhw = 1)=>[word(x), word(y), word(z), word(rhw), c];
/**
 * @param {number} l @param {number} t @param {number} r @param {number} b @param {number} color
 * @param {number} [z]
 */
const quad = (l, t, r, b, color, z)=>[...vertex(l, t, color, z), ...vertex(r, t, color, z),
    ...vertex(l, b, color, z), ...vertex(r, b, color, z)];
const triangle = [...vertex(9, 14, red), ...vertex(114, 30, green), ...vertex(52, 118, blue)];
/** @param {number} pt @param {number} count @param {any} vertices */
const up = (pt, count, vertices, stride = 20)=>
    record('DrawPrimitiveUP', pt, count, 1, stride, ...vertices);
/** @param {number} pt @param {number} count @param {any} vertices @param {any} indices */
const indexed = (pt, count, vertices, indices, wide = false)=>{
    const data = wide ? indices : Array.from(new Uint32Array(
        Uint16Array.from(indices.length % 2 ? [...indices, 0] : indices).buffer));
    return record('DrawIndexedPrimitiveUP', pt, 0, vertices.length / 5, count, 1,
        wide ? D3DFMT_INDEX.INDEX32 : D3DFMT_INDEX.INDEX16, 1, 20, ...data, ...vertices);
};
/** @param {number} kind @param {number} sx @param {number} sy @param {number} x @param {number} y */
const transform = (kind, sx, sy, x, y)=>record('SetTransform', kind, 1,
    ...[sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, 1, 0, x, y, 0, 1].map(word));
/** @param {string} name @param {...any} commands */
export const frame = (name, ...commands)=>{
    const all = [viewport(0, 0, edge, edge), state('SCISSORTESTENABLE', 0),
        state('CULLMODE', 1), state('LIGHTING', 0), state('ZENABLE', 1),
        state('ZWRITEENABLE', 1), state('ALPHABLENDENABLE', 0), state('COLORWRITEENABLE', 15),
        record('Clear', 0, 0, 3, background, word(1), 0),
        record('SetFVF', FVF.XYZRHW | FVF.DIFFUSE), record('BeginScene'),
        ...commands, record('EndScene')];
    return { name, calls: all.length, bytes: new Uint8Array(Uint32Array.from(all.flat()).buffer) };
};
const { TRIANGLELIST: list, TRIANGLESTRIP: strip, TRIANGLEFAN: fan } = D3DPT;
/** @param {any} normal */
const lit = (normal, color = true)=>up(list, 1,
    [[-1, -1, red], [1, -1, green], [0, 1, blue]].flatMap(([x, y, c])=>
        [word(x), word(y), word(0.1), ...normal.map(word), ...color ? [c] : []]),
    (3+normal.length+Number(color))*4);
/** @param {any} type */
const light = type=>record('SetLight', 7, 1, type,
    ...[1, 0.75, 0.5, 1, 0, 0, 0, 0, 0.05, 0, 0, 1,
        0, 0, 1, 0, 0, -2, 10, 1, 1, 0.25, 0, 1, 2.5].map(word));
const fogQuad = indexed(list, 2, [[-1, -1, 0.1, 0], [1, -1, 0.25, 255],
    [-1, 1, 0.75, 255], [1, 1, 0.95, 0]].flatMap(([x, y, z, a])=>
    [word(x), word(y), word(z), red, a << 24]), [0, 1, 2, 2, 1, 3]);
/** @param {string} name @param {number} vertexMode @param {number} tableMode */
const fogFrame = (name, vertexMode, tableMode, range = 0, start = 0, end = 1)=>frame(name,
    record('SetFVF', 0xc2), state('FOGENABLE', 1), state('FOGCOLOR', green),
    state('FOGSTART', word(start)), state('FOGEND', word(end)), state('FOGVERTEXMODE', vertexMode),
    state('FOGTABLEMODE', tableMode), state('RANGEFOGENABLE', range), fogQuad,
    state('FOGENABLE', 0), state('RANGEFOGENABLE', 0), state('FOGTABLEMODE', 0),
    state('FOGVERTEXMODE', 0), state('FOGSTART', 0), state('FOGEND', word(1)));
/** @param {any} screen */
const secondary = screen=>up(list, 1, [[-1, -1, red], [1, -1, green], [0, 1, blue]]
    .flatMap(([x, y, c])=>screen
        ? [...vertex((x+1)*60, (1-y)*60, 0xff101010), c]
        : [word(x), word(y), word(0.5), 0, 0, word(-1), 0xff402090, c]),
screen ? 24 : 32);
const material = (r = 0, g = 0, b = 0, power = 0)=>record('SetMaterial', 1,
    ...[1, 1, 1, 1, 1, 1, 1, 1, r, g, b, 0, 0, 0, 0, 0, power].map(word));
/** @param {string} name @param {number} local @param {number} source */
const highlights = (name, local, source, litFace = true)=>frame(name,
    record('SetFVF', 0xd2), state('LIGHTING', 1), state('SPECULARENABLE', 1),
    state('LOCALVIEWER', local), state('SPECULARMATERIALSOURCE', source),
    material(0.35, 0.75, 0.85, litFace ? 4 : 0),
    record('SetLight', 7, 1, 3, ...[0, 0, 0, 1, 0.85, 0.9, 0.75, 1, 0, 0, 0, 0,
        0, 0, 0, 0, 0, litFace ? 1 : -1, 10, 1, 1, 0, 0, 1, 2.5].map(word)),
    record('LightEnable', 7, 1), secondary(false), record('LightEnable', 7, 0),
    material(), state('SPECULARENABLE', 0), state('LOCALVIEWER', 1),
    state('SPECULARMATERIALSOURCE', 2));

/**
 * Binding no texture affects only the channels that sample it. The
 * non-sampling channel and the next combiner still run.
 *
 * @param {number} slot @param {number} key @param {number} value
 */
const tss = (slot, key, value)=>record('SetTextureStageState', slot, key, value);
/** @param {string} name @param {...any} stages */
const noSampler = (name, ...stages)=>frame('unbound-'+name,
    state('TEXTUREFACTOR', 0x7f905530), tss(0, 32, 0x64309024),
    ...stages, up(list, 1, triangle),
    state('TEXTUREFACTOR', 0xffffffff), tss(0, 32, 0),
    tss(0, 1, 4), tss(0, 2, 2), tss(0, 3, 1), tss(0, 4, 2), tss(0, 5, 2),
    tss(0, 6, 1), tss(0, 26, 1), tss(0, 28, 1), tss(1, 1, 1),
    tss(1, 2, 2), tss(1, 3, 1), tss(1, 4, 1), tss(1, 5, 2));

export const scenes = [
    frame('clear'),
    noSampler('tfactor', tss(0, 1, 2), tss(0, 2, 3)),
    noSampler('alpha', tss(0, 5, 6)),
    noSampler('constant', tss(0, 1, 3), tss(0, 3, 6), tss(0, 5, 3)),
    noSampler('diffuse-complement', tss(0, 1, 2), tss(0, 2, 16)),
    noSampler('implicit-texture', tss(0, 1, 13), tss(0, 2, 6), tss(0, 5, 3)),
    noSampler('lerp', tss(0, 1, 26), tss(0, 2, 6), tss(0, 26, 35)),
    noSampler('second', tss(1, 1, 7), tss(1, 2, 6), tss(1, 3, 3)),
    noSampler('temp', tss(0, 1, 2), tss(0, 2, 6), tss(0, 28, 5),
        tss(1, 1, 7), tss(1, 2, 5), tss(1, 3, 3)),
    frame('gradient', up(list, 1, triangle)),
    frame('clear-rectangles', record('Clear', 3, 1, 1, green, 0, 0,
        0, 124, 64, 64, 0, 0, 64, 64, 68, 68, 170, 170)),
    frame('clear-scissored', record('SetScissorRect', 1, 31, 36, 76, 80),
        state('SCISSORTESTENABLE', 1),
        record('Clear', 2, 1, 7, green, word(0.25), 27, -5, -5, 65, 64, 68, 68, 125, 125),
        up(strip, 2, quad(8, 8, 99, 114, red, 0.5))),
    frame('clear-srgb', state('SRGBWRITEENABLE', 1),
        record('Clear', 0, 0, 1, 0xff7f0099, 0, 0),
        record('Clear', 1, 1, 1, 0xff00997f, 0, 0, 10, 10, 65, 65),
        state('SRGBWRITEENABLE', 0)),
    frame('outside-scene', record('EndScene'), up(list, 1, triangle), record('BeginScene')),
    frame('perspective', up(list, 1, [...vertex(14, 8, green, 0.5, 0.5),
        ...vertex(117, 52, blue, 0.5, 2), ...vertex(43, 119, red)])),
    frame('index16-padded', indexed(list, 1, triangle, [2, 0, 1])),
    frame('index32', indexed(list, 2, quad(7, 17, 107, 92, yellow), [0, 1, 2, 2, 1, 3], true)),
    frame('depth-blend', up(strip, 2, quad(16, 12, 72, 81, green, 0.25)),
        up(strip, 2, quad(32, 19, 110, 63, red, 0.75)), state('ZWRITEENABLE', 0),
        state('ALPHABLENDENABLE', 1), state('SRCBLEND', 5), state('DESTBLEND', 6),
        up(strip, 2, quad(47, 42, 87, 100, 0x80eaaa10, 0.125))),
    ...[
        ['empty-x', 35, 18, 35, 87],
        ['empty-y', 13, 30, 78, 30],
        ['inverted', 97, 88, 10, 15],
        ['outside', -40, 4, -10, 55],
        ['signed', -30, -1, 41, 90],
    ].map(([label, ...box])=>frame('scissor-'+label,
        up(strip, 2, quad(4, 4, 90, 90, green, 0.8)),
        record('SetScissorRect', 1, ...box), state('SCISSORTESTENABLE', 1),
        record('Clear', 0, 0, 1, blue, 0, 0),
        up(strip, 2, quad(0, 0, edge, 47, red, 0.2)),
        state('SCISSORTESTENABLE', 0), up(strip, 2, quad(100, 100, 112, 112, yellow)))),
    frame('viewport-scissor', viewport(8, 8, 100, 100),
        record('SetScissorRect', 1, 31, 36, 76, 80), state('SCISSORTESTENABLE', 1),
        up(strip, 2, quad(0, 0, edge, edge, red))),
    frame('fan', up(fan, 3, [...vertex(10, 59, red), ...vertex(70, 5, green),
        ...vertex(116, 46, yellow), ...vertex(94, 103, red), ...vertex(31, 111, blue)])),
    frame('indexed-fan', indexed(fan, 2, quad(21, 21, 109, 109, green), [0, 1, 3, 2])),
    fogFrame('fog-specular', 0, 0),
    fogFrame('fog-linear', 3, 0),
    fogFrame('fog-range', 1, 0, 1),
    fogFrame('fog-reverse', 3, 0, 0, 1, 0),
    fogFrame('fog-table', 1, 2),
    fogFrame('fog-step-vertex', 3, 0, 0, 0.5, 0.5),
    fogFrame('fog-step-table', 3, 3, 0, 0.5, 0.5),
    frame('lighting-no-normal', record('SetFVF', 0x42), state('LIGHTING', 1),
        state('AMBIENT', 0xff2255bb), lit([]), state('AMBIENT', 0)),
    frame('ambient-source', record('SetFVF', 0x42), state('LIGHTING', 1),
        state('AMBIENT', 0xff9aff77), state('AMBIENTMATERIALSOURCE', 1), lit([]),
        state('AMBIENT', 0), state('AMBIENTMATERIALSOURCE', 0)),
    ...[3, 1, 2].map(type=>frame('light-'+type, record('SetFVF', 0x52), state('LIGHTING', 1),
        light(type), record('LightEnable', 7, 1), lit([0, 0, 1]), record('LightEnable', 7, 0))),
    frame('normalized-normal', record('SetFVF', 0x12), state('LIGHTING', 1),
        state('NORMALIZENORMALS', 1), light(3), record('LightEnable', 7, 1), lit([0, 0, 2], false),
        state('NORMALIZENORMALS', 0), record('LightEnable', 7, 0)),
    highlights('specular-material', 0, 0),
    highlights('specular-local', 1, 0),
    highlights('specular-color1', 0, 1),
    highlights('specular-color2', 0, 2),
    highlights('specular-unlit-face', 1, 0, false),
    frame('specular-screen', record('SetFVF', 0xc4), state('SPECULARENABLE', 1),
        secondary(true), state('SPECULARENABLE', 0)),
    frame('specular-no-lighting', record('SetFVF', 0xd2), state('SPECULARENABLE', 1),
        secondary(false), state('SPECULARENABLE', 0)),
    frame('emissive-color2', record('SetFVF', 0xd2), state('LIGHTING', 1),
        state('EMISSIVEMATERIALSOURCE', 2), secondary(false), state('EMISSIVEMATERIALSOURCE', 0)),
    frame('fixed-point', record('SetFVF', 2), state('POINTSIZE', word(25)),
        up(1, 2, [-0.5, 0, 0.1, 0.5, 0, 0.1].map(word), 12), state('POINTSIZE', word(1))),
    frame('world-view-projection', record('SetFVF', FVF.XYZ | FVF.DIFFUSE),
        transform(256, 1, 1, -0.25, 0), transform(2, 1, 1, 0, 0.25),
        transform(3, 0.75, 0.5, 0, 0), up(list, 1, [
            word(-1), word(-1), word(0.5), red, word(1), word(-1), word(0.5), green,
            word(0), word(1), word(0.5), blue], 16)),
    frame('lines', up(D3DPT.LINESTRIP, 2, triangle),
        up(D3DPT.LINELIST, 1, [...vertex(20, 92, yellow), ...vertex(87, 21, yellow)])),
    frame('indexed-strip', indexed(strip, 2, quad(8, 24, 97, 88, red), [0, 1, 2, 3])),
    frame('culling', state('CULLMODE', 3), up(list, 1, triangle),
        state('CULLMODE', 2), up(list, 1, [...vertex(13, 14, yellow), ...vertex(103, 44, red),
            ...vertex(65, 110, yellow)])),
    frame('stride-24', state('ZENABLE', 0), up(list, 1, [
        ...vertex(8, 34, green, 0.3), 0xeeeeeeee, ...vertex(89, 11, red, 0.3), 0xffffffff,
        ...vertex(93, 122, blue, 0.3), 0xaaaaaaaa], 24)),
    frame('ordered-clears', up(list, 1, triangle), record('Clear', 0, 0, 1, blue, word(1), 0),
        record('Clear', 0, 0, 2, 0, word(1), 0), state('COLORWRITEENABLE', 3),
        up(strip, 2, quad(13, 14, 82, 72, red))),
    frame('screen-without-color', record('SetFVF', FVF.XYZRHW),
        up(list, 1, triangle.filter((_, i)=>i%5 !== 4), 16)),
    frame('constant-blend', state('ALPHABLENDENABLE', 1), state('SRCBLEND', 14),
        state('DESTBLEND', 15), state('BLENDFACTOR', 0x7f0080ff),
        up(strip, 2, quad(15, 11, 99, 77, 0x80ffc040)),
        state('BLENDFACTOR', 0xff20ffff), up(strip, 2, quad(45, 50, 105, 117, blue))),
    frame('separate-alpha', state('ALPHABLENDENABLE', 1), state('SRCBLEND', 5),
        state('DESTBLEND', 6), state('SEPARATEALPHABLENDENABLE', 1),
        state('SRCBLENDALPHA', 2), state('DESTBLENDALPHA', 1), state('BLENDOPALPHA', 1),
        up(strip, 2, quad(7, 10, 112, 121, 0x80ffaa00)), state('SEPARATEALPHABLENDENABLE', 0)),
    frame('alpha-test', state('ALPHATESTENABLE', 1), state('ALPHAFUNC', 5),
        state('ALPHAREF', 127), up(strip, 2, quad(10, 10, 120, 55, 0x80ff5020)),
        state('ALPHAREF', 128), up(strip, 2, quad(10, 59, 120, 100, 0x80ff5020)),
        state('ALPHATESTENABLE', 0)),
    frame('depth-bias', up(strip, 2, quad(15, 15, 115, 115, blue)),
        state('DEPTHBIAS', word(0.003)), up(strip, 2, quad(5, 5, 65, 65, green)),
        state('DEPTHBIAS', 0)),
    frame('two-sided-stencil', record('Clear', 0, 0, 4, 0, word(1), 0),
        state('STENCILENABLE', 1), state('TWOSIDEDSTENCILMODE', 1),
        state('CCW_STENCILFUNC', 1), state('STENCILFUNC', 8),
        up(list, 1, triangle), up(list, 1, [...vertex(13, 14, yellow), ...vertex(65, 110, yellow),
            ...vertex(103, 44, red)]), state('STENCILENABLE', 0), state('TWOSIDEDSTENCILMODE', 0)),
];
