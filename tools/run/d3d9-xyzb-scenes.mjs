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

/** @param {number} turn @param {number} size @param {number} x @param {number} y  row by row */
const placed = (turn, size, x, y)=>{
    const c = Math.cos(turn) * size, d = Math.sin(turn) * size;
    return [c, d, 0, 0, -d, c, 0, 0, 0, 0, 1, 0, x, y, 0, 1];
};
const bones = [placed(0.2, 0.7, 0, 0), placed(-0.5, 0.9, 0.25, -0.125),
    placed(0.9, 0.5, -0.25, 0.25), placed(0, 1.1, 0.125, 0.25)];
const identity = placed(0, 1, 0, 0);
/** @param {number[]} m @param {number[]} v */
const through = (m, v)=>[0, 1, 2].map(i=>m[i] * v[0] + m[4 + i] * v[1] + m[8 + i] * v[2]
    + m[12 + i] * v[3]);
/** @param {number[][]} terms @param {number[]} shares */
const mixed = (terms, shares)=>[0, 1, 2].map(i=>
    shares.reduce((sum, share, n)=>sum + terms[n][i] * share, 0));
/**
 * Vertices blended of world matrices by their weights, and beside each (`reference`) the same ones
 * blended already: a picture of the second is what the first is to draw.
 *
 * @param {any} rust
 */
export function blendScenes(rust){
    /**
     * @param {string} name @param {number} weights  asked for, 256 none
     * @param {any} [options]  `named`: which matrices each vertex names
     */
    function blended(name, weights, options = {}){
        const { lit, tex, clip, fog, points, named, has = weights, last = 0 } = options;
        const floats = weights === 256 ? 0 : has;
        const fvf = 0x40 | (lit ? 0x10 : 0) | (tex ? 0x100 : 0) | last;
        const used = Math.min(weights === 256 ? 0 : weights, floats);
        const position = 2 * (floats + Number(Boolean(named))) + (floats || named ? 4 : 2);
        /** @param {boolean} already */
        const vertices = already=>corners.flatMap(([x, y], k)=>{
            const own = [0.5, 0.125 * k, 0.25].slice(0, floats);
            const shares = own.slice(0, used);
            shares.push(1 - shares.reduce((sum, w)=>sum + w, 0));
            const normal = [0.3 * x, 0.2 * y, -0.9];
            const which = (named?.[k] ?? [0, 1, 2, 3]).map((/** @type {number} */ b)=>b % 4);
            const made = which.map((/** @type {number} */ b)=>bones[b]);
            // By the inverse transposed: of a turn and a size, the matrix by its size twice.
            const sizes = made.map((/** @type {number[]} */ m)=>m[0] ** 2 + m[1] ** 2);
            const at = already ? mixed(made.map((/** @type {number[]} */ m)=>
                through(m, [x, y, 0.25, 1])), shares) : [x, y, 0.25];
            const facing = already ? mixed(made.map((/** @type {number[]} */ m,
                /** @type {number} */ i)=>[...through(m, [...normal.slice(0, 2), 0, 0]).slice(0, 2)
                .map(n=>n / sizes[i]), normal[2]]), shares) : normal;
            return [...at.map(word), ...(already ? [] : own.map(word)),
                ...(named && !already ? [named[k].reduce((/** @type {number} */ all,
                    /** @type {number} */ b, /** @type {number} */ i)=>all + b * 256 ** i, 0)] : []),
                ...(lit ? facing.map(word) : []), [0xffe44529, 0xff30d699, 0xff275bcf,
                    0xfffbc347][k], ...(tex ? [word(0.75), word(0.25)] : [])];
        });
        const most = Math.max(3, ...(named ?? []).flat());
        /** @param {boolean} already */
        const scene = already=>{
            const data = vertices(already);
            const state = (/** @type {number} */ rs, /** @type {number} */ value)=>
                record('SetRenderState', rs, value);
            return frame(name, record('SetFVF', already ? fvf & 0xfff | 2 : fvf | position),
                ...[2, 3].map(kind=>record('SetTransform', kind, 1, ...identity.map(word))),
                ...Array.from({ length: most + 1 }, (_, i)=>record('SetTransform', 256 + i, 1,
                    ...(already ? identity : bones[i % 4]).map(word))),
                state(151, already ? 0 : weights), state(167, Number(Boolean(named) && !already)),
                ...(lit ? [state(137, 1), state(143, 1),
                    record('SetLight', 0, 1, 3, ...[1, 1, 1, 1, 0, 0, 0, 0, 0.1, 0.1, 0.1, 1,
                        0, 0, 0, 0.3, -0.2, 1, 10, 1, 1, 0, 0, 0, 0].map(word)),
                    record('LightEnable', 0, 1)] : []),
                ...(clip ? [record('SetClipPlane', 0, 1, ...[1, 0.5, 0, 0.25].map(word)),
                    state(152, 1)] : []),
                ...(fog ? [state(28, 1), state(34, 0xff30d699), state(36, 0), state(37, word(0.5)),
                    state(140, 3), state(48, 1)] : []),
                ...(points ? [state(154, word(24)), record('DrawPrimitiveUP', 1, 4, 1,
                    data.length, ...data)] : [draw(data, data.length, weights === 2)]),
                state(151, 0), state(167, 0), record('SetTransform', 256, 1, ...identity.map(word)),
                state(137, 0), state(143, 0), state(152, 0), state(28, 0), state(140, 0),
                state(48, 0), state(154, word(1)));
        };
        return { ...scene(false), reference: scene(true) };
    }
    /**
     * A vertex that only a declaration can say: its elements are of stream 0.
     *
     * @param {string} name @param {number} id @param {number[][]} elements  offset, type, usage
     * and its index @param {number} blend  D3DRS_VERTEXBLEND @param {number[]} vertices
     * @param {number[]} already  position and colour
     */
    function declared(name, id, elements, blend, vertices, already){
        rust.createVertexDeclaration(id, new Uint8Array(Uint32Array.from(elements.flatMap(
            ([offset, type, usage, index])=>[offset << 16, type | usage << 16 | index << 24]))
            .buffer));
        const scene = (/** @type {number[][]} */ format, /** @type {number} */ asked,
            /** @type {number[][]} */ matrices, /** @type {number[]} */ data)=>frame(name, ...format,
            ...[2, 3].map(kind=>record('SetTransform', kind, 1, ...identity.map(word))),
            ...matrices.map((m, i)=>record('SetTransform', 256 + i, 1, ...m.map(word))),
            record('SetRenderState', 151, asked), record('SetRenderState', 170, word(0.25)),
            draw(data, data.length, false), record('SetRenderState', 151, 0),
            record('SetTransform', 256, 1, ...identity.map(word)));
        return { ...scene([record('SetVertexDeclaration', id)], blend, bones, vertices), ids: [id],
            reference: scene([record('SetFVF', 0x42)], 0, bones.map(()=>identity), already) };
    }
    const tint = 0xffe44529;
    const from = (/** @type {number[]} */ [x, y])=>[x * 0.5, y * 0.75, 0.25];
    const to = (/** @type {number[]} */ [x, y])=>[x * 0.75 + 0.25, y * 0.25, 0.5];
    const tweened = corners.map(at=>mixed([from(at), to(at)], [0.75, 0.25]));
    // Each matrix is a bone's again every fourth, and a vertex names it among those.
    const few = [[3, 1, 0, 2], [1, 2, 3, 0], [2, 0, 1, 3], [0, 3, 2, 1]];
    const many = few.map(row=>row.map((b, i)=>b + 4 * (i * 15 + 3)));
    const all = few.map(row=>row.map((b, i)=>b + 252 - 4 * i));
    return [blended('blend/one-weight', 1), blended('blend/two-indexed', 2),
        blended('blend/three', 3), blended('blend/more-than-it-has', 3, { has: 1 }),
        blended('blend/fewer-than-it-has', 1, { has: 3 }), blended('blend/lit', 3, { lit: true }),
        blended('blend/lit-coordinates', 2, { lit: true, tex: true }),
        blended('blend/clipped', 1, { clip: true }), blended('blend/fogged', 2, { fog: true }),
        blended('blend/points', 1, { points: true }),
        blended('blend/by-index', 3, { named: few, last: 0x1000, lit: true }),
        blended('blend/by-index-alone', 256, { named: few, last: 0x1000 }),
        blended('blend/by-index-many', 2, { named: many, last: 0x1000 }),
        blended('blend/by-index-all', 3, { named: all, last: 0x1000, tex: true, lit: true }),
        blended('blend/by-a-colour', 3, { named: few, last: 0x8000 }),
        declared('blend/tweening', 5190, [[0, 2, 0, 0], [12, 2, 0, 1], [24, 4, 10, 0]], 255,
            corners.flatMap(at=>[...from(at).map(word), ...to(at).map(word), tint]),
            tweened.flatMap(at=>[...through(bones[0], [...at, 1]).map(word), tint])),
        // Red is the first weight: 51 and 102 of 255.
        declared('blend/weights-of-a-colour', 5191, [[0, 2, 0, 0], [12, 4, 1, 0], [16, 4, 10, 0]],
            2, corners.flatMap(([x, y])=>[word(x), word(y), word(0.25), 0x00336600, tint]),
            corners.flatMap(([x, y])=>[...mixed(bones.map(m=>through(m, [x, y, 0.25, 1])),
                [0.2, 0.4, 0.4]).map(word), tint]))];
}

/**
 * A light of Direct3D 1 to 6, which weighs by the share of its range left: as one of Direct3D 9
 * that is as bright where every vertex lies, all of them as far from it. The core is an older
 * version's from here on.
 *
 * @param {any} rust
 */
export function oldLightScene(rust){
    const full = [1, 1, 1, 1], none = [0, 0, 0, 0], far = Math.sqrt(1 + 1 + 0.25);
    const left = 1 - far / 10;
    const scene = (/** @type {number[]} */ weighs)=>{
        const data = corners.flatMap(([x, y])=>[word(x), word(y), word(0.5), 0, 0, word(-1)]);
        const state = (/** @type {number} */ rs, /** @type {number} */ value)=>
            record('SetRenderState', rs, value);
        return frame('old-light', record('SetFVF', 0x12),
            ...[2, 3, 256].map(kind=>record('SetTransform', kind, 1, ...identity.map(word))),
            state(137, 1), state(143, 1), state(139, 0), record('SetMaterial', 1,
                ...[...full, ...none, ...none, ...none, 0].map(word)),
            record('SetLight', 0, 1, 1, ...[...full, ...none, ...none, 0, 0, 0, 0, 0, 1,
                10, 1, ...weighs, 0, 0].map(word)), record('LightEnable', 0, 1),
            draw(data, 24, false), state(137, 0), state(143, 0), record('LightEnable', 0, 0));
    };
    return { ...scene([0, 0, 1]), reference: scene([1 / left ** 2, 0, 0]),
        prepare: ()=>rust.legacyNormals() };
}
