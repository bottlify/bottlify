/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// The device and Rust each get the same operations. Object IDs are intentionally
// different from the ring pointer to exercise replay of a separate object list.
import { D3DLOCK } from '../../modules/core/src/layers/graphics/d3d8/constants.js';
import { frame, record, vertex, word } from './d3d9-scenes.mjs';

const VB = 0xff000001;
const IB = 0xff000002;
const WIDE = 0xff000003;
const DECL = 0xff000004;
const FLOAT = 0xff000005;
/** @param {string} name @param {number[]} ids @param {...any} records */
const order = (name, ids, ...records)=>({ ...frame(name, ...records), ids });
/** @param {number} offset @param {number} stride */
const stream = (offset, stride)=>record('SetStreamSource', 0, 0x81000, offset, stride);
const index = record('SetIndices', 0x82000);
const draw = (start = 0)=>record('DrawPrimitive', 4, start, 1);
const dim = 393216;
/** @param {any} words */
const pack = words=>new Uint8Array(Uint32Array.from(words).buffer);
const red = 0xffe44529;
const green = 0xff30d699;
const blue = 0xff275bcf;
/** @param {number} x @param {number} color */
const geometry = (x, color)=>pack([...vertex(x, 12, color), 0x77,
    ...vertex(x + 43, 42, color), 0x88, ...vertex(x + 18, 117, color), 0x99]);

/** @param {any} result */
function ok(result){
    if (result !== 0)
    {
        throw new Error('D3D9 resource fixture failed, HRESULT ' + result);
    }
}
/** @param {any} device @param {Uint8Array} ram @param {number} base @param {any} rust */
export function bufferScenes(device, ram, base, rust){
    const objects = new Map();
    /**
     * @param {number} id @param {number} size @param {number} usage @param {number} fvf
     * @param {number} [indexFormat]
     */
    function create(id, size, usage, fvf, indexFormat){
        /** @type {any} */
        const out = {};
        if (indexFormat)
        {
            ok(device.CreateIndexBuffer(size, usage, indexFormat, 0, out));
            rust.createIndexBuffer(id, size, usage, indexFormat, 0);
        }
        else
        {
            ok(device.CreateVertexBuffer(size, usage, fvf, 0, out));
            rust.createVertexBuffer(id, size, usage, fvf, 0);
        }
        objects.set(id, out.buffer);
    }
    /** @param {number} id @param {number} offset @param {any} data */
    function write(id, offset, data, flags = 0, address = 0){
        const buffer = objects.get(id);
        /** @type {any} */
        const out = {};
        ok(buffer.Lock(offset, data.length, out, flags));
        ram.set(data, out.pBits - base);
        rust.lock(id, offset, data.length, flags, address).set(data);
        ok(buffer.Unlock());
        rust.unlock(id, address);
    }
    /** @param {number} id @param {any} elements */
    function declaration(id, elements){
        /** @type {any} */
        const out = {};
        ok(device.CreateVertexDeclaration(
            elements.map((/** @type {any} */ [Offset, Type, Usage, Stream = 0])=>({
                Stream, Offset, Type, Method: 0, Usage, UsageIndex: 0,
            })), out));
        objects.set(id, out.declaration);
        rust.createVertexDeclaration(id,
            pack(elements.flatMap((/** @type {any} */ [offset, type, usage, slot = 0])=>
                [offset << 16 | slot, type | usage << 16])));
    }

    // Dynamic usage, capacities and first lock extent from the Crysis startup trace.
    create(VB, dim, 520, 322);
    create(IB, 65536, 520, 0, 101);
    create(WIDE, 24, 0, 0, 102);
    create(FLOAT, 60, 0, 0);
    declaration(DECL, [[0, 2, 0], [12, 1, 5]]);
    const vb = objects.get(VB);
    const first = vb.base;
    const second = vb.AddStorage();
    if (!second)
    {
        throw new Error('Missing second dynamic buffer storage');
    }
    rust.addStorage(VB, first, true);
    rust.addStorage(VB, second);
    const initial = new Uint8Array(1968);
    initial.set(geometry(8, red), 8 + 24);
    initial.set(geometry(71, green), 8 + 24 * 4);
    write(VB, 0, initial);
    write(IB, 0, new Uint8Array(Uint16Array.of(0xffff, 3, 4, 5).buffer), D3DLOCK.DISCARD);
    write(WIDE, 0, pack([0xffffffff, 0xffffffff, 1, 2, 3, 0xffffffff]));
    write(FLOAT, 0, pack([-1, -1, 0.5, 0, 0, 1, -1, 0.5, 1, 0, 0, 1, 0.5, 0.5, 1].map(word)));
    ok(vb.Rename(second));
    write(VB, 8, geometry(72, blue), D3DLOCK.DISCARD, second);
    ok(vb.Rename(first));
    const xyz = 8111, diffuse = 8112, split = 8113, order16 = 8114;
    create(xyz, 48, 0, 0);
    create(diffuse, 16, 0, 0);
    create(order16, 8, 0, 0, 101);
    declaration(split, [[0, 2, 0], [0, 4, 10, 1]]);
    write(xyz, 0, pack([-1, -1, 0.1, -1, 1, 0.1, 1, -1, 0.1, 1, 1, 0.1].map(word)));
    write(diffuse, 0, pack([red, green, blue, red]));
    write(order16, 0, new Uint8Array(Uint16Array.of(0, 1, 2, 3).buffer));
    /** @type {any} */
    const scenes = [
        order('stream-offset-start', [VB], stream(8, 24), draw(1)),
        order('index16-negative-base', [IB], index,
            record('DrawIndexedPrimitive', 4, -2, 3, 3, 1, 1)),
        { ...order('index16-overwrite', [], record('DrawIndexedPrimitive', 4, -2, 6, 3, 1, 1)),
            prepare: ()=>write(IB, 2, new Uint8Array(Uint16Array.of(6, 7, 8).buffer)) },
        order('bound-indexed-fan', [], record('DrawIndexedPrimitive', 6, -2, 6, 3, 1, 1)),
        order('bound-fan', [], record('DrawPrimitive', 6, 1, 1)),
        order('index32-positive-base', [VB, WIDE], stream(32, 24), index,
            record('DrawIndexedPrimitive', 4, 2, 1, 3, 2, 1)),
        { ...order('partial-update', [], record('DrawIndexedPrimitive', 4, 2, 1, 3, 2, 1)),
            prepare: ()=>write(VB, 8 + 24 * 4 + 16, pack([red]), D3DLOCK.NOOVERWRITE) },
        order('rename-between-draws', [VB, VB, VB], stream(8, 24), draw(1),
            record('Buffer.Rename', 0x81000, second), draw(),
            record('Buffer.Rename', 0x81000, first)),
        order('xyz-uv-declaration', [FLOAT, DECL], stream(0, 20),
            record('SetVertexDeclaration', 0x88000), draw(),
            record('SetStreamSource', 0, 0, 0, 0), record('SetIndices', 0)),
    ];
    // Independent check for a driver dropping an otherwise valid negative base.
    // These are the same three vertices without an index buffer lookup.
    scenes[1].equivalent = frame('direct-first', draw(1));
    scenes[2].equivalent = frame('direct-updated', draw(4));
    scenes[3].equivalent = frame('direct-fan', record('DrawPrimitive', 6, 4, 1));
    scenes.at(-1).ids.push(0, 0);
    scenes.push(order('fixed-split-streams', [split, xyz, diffuse, order16, 0, 0, 0],
        record('SetVertexDeclaration', 0x88000), stream(0, 12),
        record('SetStreamSource', 1, 0x86000, 0, 4), index,
        record('DrawIndexedPrimitive', 5, 0, 0, 4, 0, 2),
        record('SetStreamSource', 0, 0, 0, 0),
        record('SetStreamSource', 1, 0, 0, 0), record('SetIndices', 0)));
    const /** @type {any} */ shader = {}, shaderId = 8115;
    const pass = Uint32Array.of(0xfffe0101, 31, 0x80000000, 0x900f0000,
        1, 0xc00f0000, 0x90e40000, 65535);
    ok(device.CreateVertexShader(pass, shader));
    rust.createVertexShader(shaderId, pass);
    objects.set(shaderId, shader.shader);
    scenes.push(order('unused-stream-vs-points', [split, xyz, 0, shaderId, 0, 0],
        record('SetVertexDeclaration', 0x88000), stream(0, 12),
        record('SetStreamSource', 1, 0, 0, 0), record('SetVertexShader', shaderId),
        record('SetRenderState', 154, word(18)), record('DrawPrimitive', 1, 0, 1),
        record('SetRenderState', 154, word(1)), record('SetVertexShader', 0),
        record('SetStreamSource', 0, 0, 0, 0)));
    const vs = Uint32Array.of(0xfffe0101, 31, 0x80000000, 0x900f0000,
        31, 0x8000000a, 0x900f0001, 31, 0x80000005, 0x900f0002,
        2, 0xc00f0000, 0x90e40000, 0x90e40002, 1, 0xd00f0000, 0x90e40001, 65535);
    const instanced = 8116, offsets = 8117, /** @type {any} */ obj = {};
    ok(device.CreateVertexShader(vs, obj));
    rust.createVertexShader(instanced, vs);
    objects.set(instanced, obj.shader);
    create(offsets, 48, 0, 0);
    write(offsets, 0, pack([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0].map(word)));
    /** @param {number} n @param {number} v */
    const freq = (n, v)=>record('SetStreamSourceFreq', n, v);
    /** @param {number} n @param {number} id @param {number} step */
    const source = (n, id, step)=>record('SetStreamSource', n, id, 0, step);
    for (const [decl, pos, color, shift, count] of [[8118, 0, 1, 2, 3], [8119, 2, 3, 1, 2]])
    {
        declaration(decl, [[0, 2, 0, pos], [0, 4, 10, color], [0, 2, 5, shift]]);
        scenes.push(order('indexed-stream-' + pos,
            [decl, instanced, xyz, diffuse, offsets, order16, 0, 0, 0, 0, 0],
            record('SetVertexDeclaration', decl), record('SetVertexShader', instanced),
            freq(0, 0x40000000+count), source(pos, xyz, 12),
            freq(color, 0x40000004), source(color, diffuse, 4),
            freq(shift, 0x80000001), source(shift, offsets, 12), index,
            record('DrawIndexedPrimitive', 5, 0, 0, 4, 0, 2),
            freq(0, 1), freq(color, 1), freq(shift, 1),
            source(pos, 0, 0), source(color, 0, 0), source(shift, 0, 0),
            record('SetIndices', 0), record('SetVertexShader', 0)));
    }
    // Wine test_max_index16. WebGPU restarts strips on 0xffff, D3D9
    // consumes the vertex. Probe both triangles to catch a silent restart.
    const corners = 8120, strips = 8121;
    create(corners, 65536 * 20, 0, 0x44);
    create(strips, 20, 0, 0, 101);
    const greenPixel = 0xff00ff00;
    write(corners, 0, pack([...vertex(0, 128, greenPixel), ...vertex(0, 0, greenPixel),
        ...vertex(128, 128, greenPixel)]));
    write(corners, 65534 * 20,
        pack([...vertex(128, 0, greenPixel), ...vertex(128, 0, greenPixel)]));
    write(strips, 0, new Uint8Array(Uint16Array.of(0, 1, 2, 65535, 7, 1, 2, 3, 65535, 8).buffer));
    for (const [start, bias] of [[0, 0], [5, -1]])
    {
        scenes.push({ ...order('strip-max-u16-' + start, [corners, strips, 0, 0],
            stream(0, 20), index,
            record('DrawIndexedPrimitive', 5, bias, 0, 65536, start, 2),
            record('SetStreamSource', 0, 0, 0, 0), record('SetIndices', 0)),
        probes: [[10, 110], [110, 10]].map(([x, y])=>({ x, y, rgba: [0, 255, 0, 255] })) });
    }
    return scenes.map(
        (/** @type {any} */ scene)=>
            ({ ...scene,
                objects: scene.ids.map((/** @type {any} */ id)=>objects.get(id) ?? null) }));
}
