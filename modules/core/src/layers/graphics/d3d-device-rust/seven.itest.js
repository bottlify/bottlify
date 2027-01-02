/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testRun } from '../../../system/byte-run.fixture.js';
import { guidBytes } from '../../../system/guid.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { createDirectDraw, depthFormatForDepth } from '../ddraw/objects.reference.fixture.js';
import { writePixelFormat } from '../ddraw/structs.js';
import {
    DDCKEY_SRCBLT, DDPF_RGB, DDSCAPS_3DDEVICE, DDSCAPS_OFFSCREENPLAIN, DDSCL_NORMAL,
    DDSD_CAPS, DDSD_HEIGHT, DDSD_PIXELFORMAT, DDSD_WIDTH,
} from '../ddraw/constants.js';
import { DEVICE_IDS, DDERR_INVALIDPARAMS as BAD } from '../d3d7/constants.js';
import { packDepths, unpackDepths } from '../d3d7/depth.js';
import { createDirect3D7, d3dFormatOf } from '../d3d7/device.js';
import { createExecuteBuffer, executeBuffer } from '../d3d7/execute.js';
import { createLegacyDirect3D, createTextureHandles } from '../d3d7/legacy.js';
import { processVertices } from '../d3d7/process.js';
import { loadTexture } from '../d3d7/load.js';
import { createDirect3D7Seam } from '../seam/d3d7.js';
import { IID_IDirect3DDevice7 } from '../seam/iids.js';
import { TEXTURE_FORMATS } from '../seam/texture-formats.js';
import { processAt } from '../seam/wide.fixture.js';
import { decodeFvf } from '../webgpu/internal/vertexformat.js';
import { world } from './memory.fixture.js';

/** @typedef {Awaited<ReturnType<typeof world>>} World */
/** @typedef {[number, number, number]} Span */
const HIGH = 2 ** 32;
const ALL = 0xffffffff;
const NEED = 0x40000000;
const ARG = 5;
const OUT = 517;
const SRC = 4099;
const DST = 8195;
const DRAW = 16387;
const TARGET = DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN;
const PIXEL = { size: 32, flags: DDPF_RGB, fourCC: 0, bitCount: 32, redMask: 0xff0000,
    greenMask: 0xff00, blueMask: 0xff, alphaMask: 0 };
const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** @param {number} seed */
function random(seed){
    return (limit = HIGH)=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / HIGH * limit);
    };
}

class Pair {
    /** @param {World} env */
    constructor(env){
        this.env = env;
        this.h = env.engine.head;
        this.w = env.engine.native;
        this.ram = env.frame;
        this.v = new DataView(this.ram.buffer, this.ram.byteOffset, this.ram.length);
        this.box = processAt(env.hi ? 8 : 4, env.hi ? HIGH + 0x20000000 : 0x90000000);
        const { publisher, memory } = this.box;
        this.seam = createDirect3D7Seam({ publisher, memory });
        this.root = createDirectDraw({ version: 7, screenWidth: 64, screenHeight: 48 });
        this.root.setCooperativeLevel(0x10044, DDSCL_NORMAL);
        this.target = this.root.createSurface({
            flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT,
            caps: TARGET, width: 64, height: 48, pixelFormat: PIXEL,
        }).surface;
        assert.ok(this.target);
        this.api = createDirect3D7(this.root, deviceRooms());
        this.surface = this.image(64, 48, TARGET);
        this.id = this.create(DEVICE_IDS.HAL);
        this.device = this.api.createDevice(DEVICE_IDS.HAL, this.target).device;
        this.ptr = publisher.publish(this.device, this.seam.interfaces.device,
            IID_IDirect3DDevice7);
    }

    /** @param {number} offset @returns {Span} */
    span(offset, ready = ALL){
        const address = this.ram.byteOffset + offset;
        return [address >>> 0, Math.floor(address / HIGH), ready];
    }

    /** @param {number[]} words */
    put(words, at = ARG){
        words.forEach((v, k)=>this.v.setUint32(at + k * 4, v, true));
    }

    /** @param {number[]} values */
    floats(values, at = ARG){
        values.forEach((v, k)=>this.v.setFloat32(at + k * 4, v, true));
    }

    word(at = OUT){
        return this.v.getUint32(at, true);
    }

    /** @param {number} hr @param {() => number} call */
    refuse(hr, call){
        const before = this.ram.slice();
        const arena = this.env.arena.slice();
        for (let k = 0; k < 2; k++)
        {
            assert.equal(call() >>> 0, hr);
            assert.deepEqual(this.ram, before);
            assert.deepEqual(this.env.arena, arena);
        }
    }

    /** @param {number} width @param {number} height @param {number} caps */
    image(width, height, caps, format = DDPF_RGB, flags = 0){
        assert.equal(this.w.surface7(this.h, 0, 0, width, height, caps, format, flags,
            ...this.span(OUT)), 0);
        return this.word();
    }

    /** @param {number} n */
    drop(n){
        return this.w.surface7(this.h, n, 2, 0, 0, 0, 0, 0, 0, 0, 0);
    }

    /** @param {string} guid */
    create(guid, version = 7, target = this.surface){
        this.ram.set(guidBytes(guid), ARG);
        assert.equal(this.w.create7(this.h, version, target, ...this.span(ARG),
            ...this.span(OUT)), 0);
        return this.word();
    }

    /** @param {number} slot */
    state(slot, a = 0, b = 0, c = 0, at = ARG, ready = ALL, id = this.id){
        return this.w.state7(this.h, id, slot, a, b, c, ...this.span(at, ready)) >>> 0;
    }

    /** Compare even the unmodified bytes in the argument window.
     * @param {number} slot @param {number[]} [args] */
    both(slot, args = [], pointer = false){
        const { base, far } = this.box;
        far.set(this.ram.subarray(0, 1024));
        const values = pointer ? [...args, base + ARG] : args;
        const hr = this.box.call(this.ptr, slot, values) >>> 0;
        const [a, b, c] = args;
        assert.equal(this.state(slot, a, b, c), hr, `slot ${slot}, args ${args}`);
        assert.deepEqual(this.ram.subarray(0, 1024), far.subarray(0, 1024), `slot ${slot}`);
        return hr;
    }

    /** @param {number} fvf @param {number} count @param {number} at */
    make(fvf, count, at, id = this.id, caps = 0){
        const bytes = fvf ? decodeFvf(fvf).stride * count : count;
        assert.equal(this.w.make_buffer7(this.h, id, Number(!fvf), caps, fvf, count,
            ...this.span(at, bytes), ...this.span(OUT)), 0);
        return this.word();
    }

    /** @param {number} n @param {number} slot */
    buffer(n, slot, id = this.id, ready = ALL, flags = 0){
        return this.w.buffer7(this.h, id, n, slot, flags, ...this.span(ARG, ready),
            ...this.span(OUT)) >>> 0;
    }
}

/** @param {Pair} p */
function devices(p){
    const { w, h, id, surface, box } = p;
    const target = p.target;
    const make = (ready = 16, writable = 4, at = OUT, image = surface)=>
        w.create7(h, 7, image, ...p.span(ARG, ready), ...p.span(at, writable));
    p.refuse(NEED + 16, ()=>make(15));
    p.refuse(NEED + 4, ()=>make(16, 3));
    p.refuse(BAD, ()=>make(15, 3, ARG + 15));
    p.refuse(BAD, ()=>make(16, 4, OUT, id));
    p.refuse(BAD, ()=>w.state7(h, surface, 5, 0, 0, 0, 0, 0, 0));
    p.refuse(BAD, ()=>w.state7(h, id, 3, 0, 0, 0, h * 4 - 235, 0, ALL));
    p.refuse(BAD, ()=>w.state7(h, id, 3, 0, 0, 0, ALL, ALL, 0));
    const header = new DataView(p.env.arena.buffer, p.env.arena.byteOffset);
    // The first row starts after the four header words. An impossible recording
    // flag must make even a scalar setter refuse without damaging the placement.
    header.setUint32(36, 2, true);
    p.refuse(BAD, ()=>p.state(20, 7, 42));
    header.setUint32(36, 0, true);
    p.refuse(NEED + 236, ()=>p.state(3, 0, 0, 0, ARG, 235));
    p.both(3, [], true);
    if (p.env.hi)
    {
        const { run, place } = p.env;
        const start = HIGH - 129;
        run.reach(place, start - 1 - place, start + 237 - place);
        const cross = new Uint8Array(run.memory.buffer, start - 1, 238);
        cross.fill(0x71);
        p.refuse(NEED + 236, ()=>w.state7(h, id, 3, 0, 0, 0, start, 0, 235));
        assert.ok(cross.every(byte=>byte === 0x71));
        assert.equal(w.state7(h, id, 3, 0, 0, 0, start, 0, 236), 0);
        assert.deepEqual(cross.subarray(1, 237), box.far.subarray(ARG, ARG + 236));
        assert.equal(cross[0] + cross[237], 0xe2);
        // A whole 4 GiB level can ask for more bytes without touching unreached pages.
        const level = p.image(1, 65536, 0x1000);
        p.refuse(NEED, ()=>w.pixels7(h, level, 65536, 1, 0, 0, place, 0, 1));
        assert.equal(p.drop(level), 0);
    }
    let order = 0;
    for (const guid of Object.values(DEVICE_IDS))
    {
        const { device, hr } = p.api.createDevice(guid, target);
        p.ram.set(guidBytes(guid), ARG);
        assert.equal(make() >>> 0, hr);
        if (!device)
        {
            continue;
        }
        const other = p.word();
        const ptr = box.publisher.publish(device, p.seam.interfaces.device, IID_IDirect3DDevice7);
        p.put([0], ARG);
        assert.equal(box.call(ptr, 3, [box.base + ARG]), 0);
        assert.equal(p.state(3, 0, 0, 0, ARG, ALL, other), 0);
        assert.deepEqual(p.ram.subarray(ARG, ARG + 236), box.far.subarray(ARG, ARG + 236));
        assert.equal(w.enumerate7(h, 0, 3, order++, ...p.span(OUT)), 0);
        assert.deepEqual(p.ram.subarray(OUT, OUT + 236), box.far.subarray(ARG, ARG + 236));
        assert.equal(p.state(2, 0, 0, 0, ARG, ALL, other), device.release());
        p.refuse(BAD, ()=>p.state(5, 0, 0, 0, ARG, ALL, other));
    }
    p.refuse(1, ()=>w.enumerate7(h, 0, 3, order, ...p.span(OUT)));
    p.refuse(BAD, ()=>w.enumerate7(h, surface, 4, 0, ...p.span(OUT)));
    p.refuse(NEED + 32, ()=>w.enumerate7(h, id, 4, 0, ...p.span(OUT, 31)));
    for (const slot of [4, 6])
    {
        const formats = slot === 4 ? TEXTURE_FORMATS : [16, 32].map(depthFormatForDepth);
        const owner = slot === 4 ? id : 0;
        for (const [index, format] of formats.entries())
        {
            writePixelFormat(box.memory.guest, box.base + ARG, format);
            assert.equal(w.enumerate7(h, owner, slot, index, ...p.span(ARG)), 0);
            assert.deepEqual(p.ram.subarray(ARG, ARG + 32), box.far.subarray(ARG, ARG + 32));
            assert.equal(w.format7(h, ...p.span(ARG), ...p.span(OUT)), 0);
            assert.equal(p.word(), d3dFormatOf(format));
        }
        p.refuse(1, ()=>w.enumerate7(h, owner, slot, formats.length, ...p.span(OUT)));
    }
    p.refuse(BAD, ()=>w.format7(h, ...p.span(ARG), ...p.span(ARG + 31)));
    p.ram.set(guidBytes(DEVICE_IDS.HAL), ARG);
    p.ram[ARG + 15] ^= 1;
    p.refuse(0x887600ff, ()=>make());
    const [lo, hi] = p.span(OUT);
    assert.equal(p.env.engine.create(9, 0, 64, lo, hi), 0);
    const nine = p.word();
    p.refuse(BAD, ()=>p.state(5, 0, 0, 0, ARG, ALL, nine));
    p.refuse(0x8876086c, ()=>p.env.engine.device(id, 57, 7, 42));
    assert.equal(p.env.engine.device(nine, 2), 0);
    for (const [caps, format, flags, hr] of [[0, 64, 0, 100], [TARGET, 32, 0, 572],
        [TARGET, 32, 1, 145], [TARGET | 2048, 64, 0, 747], [TARGET | 0x20000, 64, 0, 100]])
    {
        const n = p.image(12, 16, caps, format, flags);
        p.ram.set(guidBytes(DEVICE_IDS.HAL), ARG);
        p.refuse(0x88760000 + hr, ()=>make(16, 4, OUT, n));
        assert.equal(p.drop(n), 0);
    }
    const texture = p.image(16, 16, 0x1000);
    const depth = p.image(16, 16, TARGET | 0x20000);
    assert.equal(p.state(8, depth), 0x88760091);
    assert.equal(p.state(9), 0);
    assert.equal(p.word(ARG), depth);
    assert.equal(p.drop(depth), 2);
    assert.equal(p.state(8, surface), 0);
    assert.equal(p.drop(depth), 0);
    assert.equal(p.state(35, 7, texture), 0);
    assert.equal(p.drop(texture), 1);
    assert.equal(p.state(34, 7), 0);
    assert.equal(p.word(ARG), texture);
    assert.equal(p.drop(texture), 1);
    assert.equal(p.state(35, 7, surface), 0);
    assert.equal(p.state(34, 7), 0);
    assert.equal(p.word(ARG), 0);
    p.refuse(BAD, ()=>p.state(35, 7, texture));
    assert.equal(p.state(9), 0);
    assert.equal(p.word(ARG), surface);
    assert.equal(p.drop(surface), 2);
    for (const slot of [6, 5, 5, 6, 6, 24])
    {
        p.both(slot, slot === 24 ? [0] : []);
    }
    p.both(48, [1, 0, 0]);
}

/** @param {Pair} p */
function states(p){
    const pick = random(0x73c0ffee);
    for (let k = 0; k < 161; k++)
    {
        p.both(21, [k], true);
    }
    for (let stage = 0; stage <= 8; stage++)
    {
        for (let k = 0; k <= 25; k++)
        {
            p.both(36, [stage, k], true);
        }
    }
    p.both(38, [], true);
    for (const [type, value] of [[16, 5], [16, 3], [16, 4], [16, 1], [1, 17], [1, 2],
        [2, 5], [2, 2], [4, 22], [4, 3], [6, 6], [6, 1], [18, 0], [18, 1]])
    {
        p.both(37, [0, type, value]);
        p.both(36, [0, type], true);
        p.both(38, [], true);
    }
    p.both(17, [], true);
    p.both(15, [], true);
    p.both(28, [], true);
    p.both(23, [], true);
    p.both(42, [0], true);
    for (const key of [0, 1, 2, 3, 4, 5, 6, 7, 16, 23, 24, 256, ALL])
    {
        p.both(12, [key], true);
    }
    for (let run = 0; run < 10; run++)
    {
        p.both(22);
        p.both(22);
        for (let step = 0; step < 20; step++)
        {
            const state = pick(160);
            p.both(20, [state, pick()]);
            p.both(21, [state], true);
            const stage = pick(9);
            const key = pick(26);
            p.both(37, [stage, key, pick()]);
            p.both(36, [stage, key], true);
        }
        p.both(37, [1, 12, 3]);
        p.floats(I.map(v=>v + (pick(7) - 3) / 32));
        p.both(11, [1], true);
        p.both(14, [1], true);
        p.both(12, [1], true);
        p.both(39, [1]);
        p.both(40, [1]);
        p.both(42, [1], true);
        p.refuse(NEED + 4, ()=>p.state(23, 0, 0, 0, ARG, 3));
        p.both(23, [], true);
        const block = p.word(ARG);
        p.both(39, [block]);
        p.both(12, [1], true);
        p.both(36, [1, 13], true);
        p.both(36, [1, 14], true);
        p.both(40, [block]);
        p.both(41, [block]);
        p.both(41, [block]);
        p.both(42, [1 + run % 3], true);
        const saved = p.word(ARG);
        p.both(20, [22, pick()]);
        p.floats(I);
        p.both(11, [1], true);
        p.both(39, [saved]);
        p.both(21, [22], true);
        p.both(12, [1], true);
        p.both(41, [saved]);
    }
    for (const [x, y, width, height] of [[0, 0, 0, 1], [ALL, 2, 3, 4], [0, 0, 64, 49],
        [3, 4, 61, 44]])
    {
        p.put([x, y, width, height, 0x3f800000, 0]);
        p.both(13, [], true);
        p.both(15, [], true);
    }
    p.put([7, ALL, 1, 2, 3, 4, 5, 6]);
    p.both(27, [], true);
    p.both(28, [], true);
    for (const i of [0, 5, 6, 31, 32, ALL])
    {
        p.floats([2, -1, 0.5, 0.25]);
        p.both(46, [i], true);
        p.both(47, [i], true);
    }
    for (const i of [0, 1, 2, 3, 4, 5, 6])
    {
        p.floats(I);
        p.both(11, [i], true);
    }
    p.both(20, [152, 33]);
    p.floats([0, 0, 0, 1, 0, 0, -2, 0, 0, 0.4, 0.2, 0.5]);
    p.floats([0, 1, 0.5, 0.1], 101);
    const spheres = (r = 16, to = OUT, visibility = 0)=>p.w.spheres7(p.h, p.id, 4,
        visibility, ...p.span(ARG), ...p.span(101, r), ...p.span(to)) >>> 0;
    p.refuse(BAD, ()=>spheres(15, ARG + 47));
    p.refuse(NEED + 16, ()=>spheres(15));
    p.box.far.set(p.ram.subarray(0, 1024));
    const { base } = p.box;
    assert.equal(spheres(), p.box.call(p.ptr, 33, [base + ARG, base + 101, 4, 0, base + OUT]));
    assert.deepEqual(p.ram.subarray(0, 1024), p.box.far.subarray(0, 1024));
    const view = new DataView(p.box.far.buffer);
    const f = (/** @type {number} */ at)=>view.getFloat32(at, true);
    const centers = Array.from({ length: 4 }, (_, i)=>[0, 4, 8].map(j=>f(ARG + i * 12 + j)));
    /** @type {{ results?: number[] }} */
    const out = {};
    assert.equal(spheres(16, OUT, 1), p.device.ComputeSphereVisibility(centers,
        [101, 105, 109, 113].map(f), out, true));
    assert.deepEqual([0, 4, 8, 12].map(i=>p.word(OUT + i)), out.results);
}

/** @param {Pair} p */
function lights(p){
    for (const index of [ALL, 7, 0, 301])
    {
        p.both(45, [index], true);
        p.both(19, [index], true);
        p.both(44, [index, 0]);
        p.both(19, [index], true);
        p.both(45, [index], true);
        p.both(44, [index, 1]);
        p.both(45, [index], true);
        const type = index === 7 ? 1 : index === 301 ? 2 : 3;
        for (const [kind, attenuation] of [[0, 1], [4, 0], [1, -1], [3, -1], [type, 0.5]])
        {
            p.put([kind]);
            p.floats([0.3, 0.2, 0.4, 1, 0.1, 0.4, 0.9, 0, 0.125, 0, 0, 1,
                0, 0, 2, 0, 0, -1, 6, 1.5, attenuation, 0.5, 0.1, 0.1, 1.8], ARG + 4);
            p.both(18, [index], true);
            p.both(19, [index], true);
        }
    }
    for (const power of [3.25, 0])
    {
        p.floats([0.4, 0.3, 0.2, 0.75, 0.1, 0.2, 0.4, 0.5,
            1, 0.25, 0, 0.6, 0.125, 0, 0.2, 0, power]);
        p.refuse(NEED + 68, ()=>p.state(16, 0, 0, 0, ARG, 67));
        p.both(16, [], true);
        p.both(17, [], true);
    }
}

/** @param {Pair} p */
function buffers(p){
    const { w, h, id } = p;
    const desc = { caps: 0x800, fvf: 0x112, numVertices: 8 };
    for (const [fvf, n] of [[0, 1], [2, 0], [2, 65537]])
    {
        const { hr } = p.api.createVertexBuffer({ ...desc, fvf, numVertices: n });
        p.refuse(hr, ()=>w.make_buffer7(h, id, 0, 0, fvf, n, ...p.span(SRC), ...p.span(OUT)));
    }
    const make = (ready = 256, at = OUT)=>w.make_buffer7(h, id, 0, desc.caps, 0x112, 8,
        ...p.span(SRC, ready), ...p.span(at));
    p.refuse(BAD, ()=>make(0, SRC - 3));
    p.refuse(NEED + 256, ()=>make(255));
    assert.equal(make(), 0);
    const n = p.word();
    const { buffer } = p.api.createVertexBuffer(desc);
    assert.ok(buffer);
    p.refuse(BAD, ()=>make());
    p.refuse(BAD, ()=>p.state(15, 0, 0, 0, SRC - 23));
    p.refuse(BAD, ()=>w.buffer7(h, id, n, 3, 0, ...p.span(ARG), ...p.span(ARG + 3)));
    const width = p.env.hi ? 8 : 4;
    p.refuse(NEED + width, ()=>p.buffer(n, 3, id, width - 1));
    p.refuse(NEED + 4, ()=>w.buffer7(h, id, n, 3, 0, ...p.span(ARG), ...p.span(OUT, 3)));
    for (const flags of [0x3010, 0x2000])
    {
        assert.equal(p.buffer(n, 3, id, ALL, flags), buffer.Lock(flags, {}));
        assert.equal(p.word(ARG), p.span(SRC)[0]);
        if (width === 8)
        {
            assert.equal(p.word(ARG + 4), p.span(SRC)[1]);
        }
        assert.equal(p.word(), buffer.length);
    }
    assert.equal(p.buffer(n, 9), 0);
    assert.deepEqual([p.word(ARG), p.word(ARG + 4), p.word(ARG + 8)], [1, 0, 0x1010]);
    const draw = ()=>w.prepare7(h, id, 31, 4, n, 2, 3, 0, 0, 0, 0, ALL,
        0, 0, 0, ...p.span(DRAW));
    p.refuse(p.device.DrawPrimitiveVB(4, buffer, 2, 3), draw);
    assert.equal(p.buffer(n, 4), buffer.Unlock());
    assert.equal(p.buffer(n, 4), buffer.Unlock());
    assert.equal(p.buffer(n, 7), buffer.Optimize());
    p.put([123]);
    assert.equal(p.buffer(n, 6), 0);
    assert.deepEqual([0, 4, 8, 12].map(i=>p.word(ARG + i)), [123, buffer.caps, 0x112, 8]);
    assert.equal(draw() >>> 0, p.device.DrawPrimitiveVB(4, buffer, 2, 3));
    assert.equal(p.buffer(n, 1), buffer.addRef());
    assert.equal(p.buffer(n, 2), buffer.release());
    assert.equal(p.buffer(n, 2), buffer.release());
    p.refuse(BAD, ()=>p.buffer(n, 3));
    const next = p.make(2, 65536, SRC);
    assert.notEqual(next, n);
    p.refuse(BAD, ()=>p.buffer(n, 6));
    const other = p.create(DEVICE_IDS.RGB);
    p.refuse(BAD, ()=>p.buffer(next, 3, other));
    p.refuse(BAD, ()=>w.process7(h, other, next, 1, 0, 1, next, 1, 0, 0, 0, ALL, ALL));
    assert.equal(p.state(2, 0, 0, 0, ARG, ALL, other), 0);
    p.refuse(BAD, ()=>w.process7(h, id, next, 0, 0, 1, next, 1, 0, 0, 0, ALL, ALL));
    assert.equal(p.buffer(next, 2), 0);
}

/** @param {Pair} p */
function cpuVertices(p){
    const { w, h, id, ram } = p;
    const pick = random(0x71fea9);
    const formats = [0x112, 0x1e2, 0x000602d6, 0x000d02fa, 0xe4e408dc, 0x4002, 2, 0xfc2];
    const targets = [0x1c4, 0x212, 0x000302c4, 0xc2, 0xff4, 0x1e2, 2];
    for (let turn = 0; turn < 56; turn++)
    {
        const fvf = formats[turn % formats.length];
        const format = targets[turn % targets.length];
        const from = decodeFvf(fvf);
        const to = decodeFvf(format);
        const n = 1 + pick(6);
        const count = n + 2;
        const strided = turn % 3 === 1;
        const start = strided ? 12000 : SRC;
        const src = strided ? 0 : p.make(fvf, count, SRC);
        const dest = p.make(format, count, DST);
        const op = turn % 5 === 0 ? 1 : 0x405;
        const flags = turn % 4 === 0 ? 1 : 0;
        for (const [key, value] of [[137, 1], [143, pick(2)], [142, pick(2)], [151, pick(4)],
            [29, 1], [28, 1], [48, pick(2)], [140, turn % 4], [36, 0], [37, 0x40000000],
            [38, 0x3f000000], [139, pick()], [141, pick(2)], [145, pick(3)], [146, pick(3)],
            [147, pick(3)], [148, pick(3)]])
        {
            p.both(20, [key, value]);
        }
        p.put([3, 4, 51, 40, 0x3e000000, turn % 2 ? 0 : 0x3f800000]);
        p.both(13, [], true);
        for (let i = 1; i <= 6; i++)
        {
            const m = I.map(v=>v + (pick(17) - 8) / 64);
            if (i === 1 && turn % 9 === 0)
            {
                m.splice(0, 4, 0, 0, 0, 0);
            }
            p.floats(m);
            p.both(11, [i], true);
        }
        const data = Array.from({ length: count * from.stride / 4 }, ()=>(pick(61) - 30) / 32);
        p.floats(data, start);
        const first = start + from.stride;
        if (strided)
        {
            const entries = ['position', 'normal', 'diffuse', 'specular',
                ...Array.from({ length: from.texCoordSets }, (_, i)=>`texCoord${i}`)];
            entries.forEach((name, i)=>{
                const attr = from.attributes.find(a=>a.name === name);
                const [lo, hi] = p.span(first + (attr?.offset ?? 0));
                p.put([lo, hi, from.stride, ALL], 2048 + i * 16);
            });
        }
        ram.fill(0xa7, DST - 1, DST + count * to.stride + 1);
        const expected = ram.slice();
        const guest = portOver(expected, {}, p.env.hi ? 8 : 4);
        const hr = processVertices({
            memory: { from: guest, into: guest }, vertexOp: op, count: n, flags,
            dest: { base: DST, stride: to.stride, fvf: format, numVertices: count }, destIndex: 1,
            state: p.device.processingState(),
            source: { fvf, addressOf(name, k){
                const attr = from.attributes.find(a=>a.name === name);
                return attr ? first + k * from.stride + attr.offset : null;
            } },
        });
        const process = (read = ALL, write = ALL, owner = id, offset = 1)=>
            w.process7(h, owner, dest, op, offset, n, src, strided ? fvf : 1, flags,
                .../** @type {Span} */ (strided ? p.span(2048, read) : [0, 0, read]), write);
        if (turn < 3)
        {
            p.refuse(BAD, ()=>process(ALL, ALL, dest));
            p.refuse(BAD, ()=>process(ALL, ALL, id, ALL));
            const length = strided ? (4 + from.texCoordSets) * 16 : (n + 1) * from.stride;
            p.refuse(NEED + length, ()=>process(length - 1));
            const end = (n + 1) * to.stride + (to.preTransformed ? 0 : 4);
            p.refuse(NEED + end, ()=>process(ALL, end - 1));
            if (strided)
            {
                const addr = p.word(2048);
                p.put([p.span(DST)[0]], 2048);
                p.refuse(BAD, ()=>process());
                p.put([addr], 2048);
            }
        }
        assert.equal(process() >>> 0, hr);
        assert.deepEqual(ram, expected, `vertex run ${turn}, ${fvf} to ${format}`);
        assert.equal(p.buffer(dest, 9), 0);
        assert.deepEqual([p.word(ARG), p.word(ARG + 4), p.word(ARG + 8)],
            [0, Number((op & 4) !== 0), 0]);
        assert.equal(p.buffer(dest, 2), 0);
        if (src)
        {
            assert.equal(p.buffer(src, 2), 0);
        }
    }
    const n = p.make(0x112, 8, SRC);
    const snapshot = ram.slice();
    const guest = portOver(snapshot, {}, p.env.hi ? 8 : 4);
    const expected = processVertices({
        memory: { from: guest, into: guest }, vertexOp: 1, count: 6, flags: 0,
        dest: { base: SRC, stride: 32, fvf: 0x112, numVertices: 8 }, destIndex: 1,
        state: p.device.processingState(),
        source: { fvf: 0x112, addressOf(name, i){
            const entry = decodeFvf(0x112).attributes.find(a=>a.name === name);
            return entry ? SRC + i * 32 + entry.offset : null;
        } },
    });
    assert.equal(w.process7(h, id, n, 1, 1, 6, n, 0, 0, 0, 0, ALL, ALL) >>> 0, expected);
    assert.deepEqual(ram, snapshot);
    assert.equal(p.buffer(n, 2), 0);
}

/** @param {Pair} p */
function legacyDefaults(p){
    const { w, h } = p;
    const root = createLegacyDirect3D(p.api, createTextureHandles(), testRun);
    for (const version of /** @type {const} */ ([1, 2, 3]))
    {
        const id = p.create(DEVICE_IDS.RGB, version);
        const ref = root.createDevice(DEVICE_IDS.RGB, p.target, version).device;
        const state = (/** @type {number} */ slot, a = 0, b = 0)=>
            p.state(slot, a, b, 0, ARG, ALL, id);
        for (const k of [1, 3, 5, 6, 7, 17, 18, 21, 29, 41, 43, 44, 45, 46, 49, 137, 142, 143])
        {
            /** @type {{ value?: number }} */
            const out = {};
            assert.equal(state(21, k), ref.getRenderState(k, out));
            assert.equal(p.word(ARG), out.value);
        }
        for (const k of [1, 2, 3, 4, 5, 6, 7, 8])
        {
            /** @type {{ value?: number }} */
            const out = {};
            assert.equal(w.legacy7(h, id, 2, k, 0, ...p.span(ARG)), ref.getLightState(k, out));
            assert.equal(p.word(ARG), out.value);
        }
        for (const [k, v] of [[5, 1], [6, 1], [17, 3], [18, 6], [21, 4], [21, 8], [142, 0]])
        {
            assert.equal(state(20, k, v), ref.setRenderState(k, v));
            for (const key of [1, 2, 3, 4, 5, 6, 16, 17, 18])
            {
                /** @type {{ value?: number }} */
                const out = {};
                assert.equal(state(36, 0, key), ref.inner.GetTextureStageState(0, key, out));
                assert.equal(p.word(ARG), out.value);
            }
        }
        assert.equal(state(2), ref.release());
    }
}

/** @param {Pair} p */
function execution(p){
    const { w, h, ram } = p;
    const id = p.create(DEVICE_IDS.HAL, 1);
    const legacy = createLegacyDirect3D(p.api, createTextureHandles(), testRun);
    const device = legacy.createDevice(DEVICE_IDS.HAL, p.target, 1).device;
    const port = legacy.createViewport();
    const old = (/** @type {number} */ op, key = 0, value = 0, ready = ALL)=>
        w.legacy7(h, id, op, key, value, ...p.span(ARG, ready)) >>> 0;
    assert.equal(device.addViewport(port), 0);
    assert.equal(old(30), 0);
    const viewport = p.word(ARG);
    assert.equal(old(32, viewport), port.getViewport2().hr);
    assert.equal(old(36), device.getCurrentViewport().hr);
    assert.equal(old(34, 0, 2), 0);
    assert.equal(p.word(ARG), viewport);
    assert.equal(old(34, viewport, 1), device.nextViewport(port, 1).hr);
    p.put([44, 1, 2, 50, 36]);
    p.floats([3, 5, 0, 0, 0, 0], ARG + 20);
    assert.equal(old(40, viewport), port.setViewport({ x: 1, y: 2, width: 50, height: 36,
        scaleX: 3, scaleY: 5, maxX: 0, maxY: 0, minZ: 0, maxZ: 0 }));
    const scaled = port.getViewport().viewport;
    assert.ok(scaled);
    assert.equal(old(41, viewport), 0);
    assert.deepEqual([5, 6, 7, 8, 9, 10].map(i=>p.v.getFloat32(ARG + i * 4, true)),
        [scaled.scaleX, scaled.scaleY, scaled.maxX, scaled.maxY, 0, 1].map(Math.fround));
    const transform = port.transformMatrix().matrix;
    assert.ok(transform);
    p.refuse(NEED + 64, ()=>old(42, viewport, 0, 63));
    assert.equal(old(42, viewport), 0);
    assert.deepEqual(ram.subarray(ARG, ARG + 64),
        new Uint8Array(Float32Array.from(transform).buffer));
    const bounds = { x: 2, y: 1, width: 52, height: 39, clipX: -1, clipY: 1,
        clipWidth: 3, clipHeight: 2, minZ: -1, maxZ: 1 };
    p.put([44, 2, 1, 52, 39]);
    p.floats([-1, 1, 3, 2, -1, 1], ARG + 20);
    const rect = ram.slice(ARG, ARG + 44);
    assert.equal(old(31, viewport), port.setViewport2(bounds));
    ram.fill(0xcc, ARG, ARG + 44);
    assert.equal(old(32, viewport), 0);
    assert.deepEqual(ram.subarray(ARG, ARG + 44), rect);
    for (let k = 1; k <= 3; k++)
    {
        assert.equal(old(10), 0);
        assert.equal(p.word(ARG), device.createMatrix());
    }
    const matrix = [...I];
    matrix[12] = 0.125;
    p.floats(matrix);
    assert.equal(old(11, 2), device.setMatrix(2, matrix));
    assert.equal(old(11, 9), device.setMatrix(9, matrix));
    assert.equal(old(14, 1, 1), device.bindMatrix(1, 1));
    const one = { r: 1, g: 1, b: 1, a: 1 };
    const none = { r: 0, g: 0, b: 0, a: 0 };
    const material = legacy.createMaterial();
    material.setMaterial({ diffuse: one, ambient: one, specular: none, emissive: none,
        power: 0, texture: 0, rampSize: 0 });
    assert.equal(old(20), 0);
    const handle = material.getHandle();
    assert.equal(p.word(ARG), handle);
    p.floats([...Array(8).fill(1), ...Array(11).fill(0)]);
    assert.equal(old(21, handle), 0);
    assert.equal(old(43, viewport, 0), port.setBackground(0));
    assert.equal(old(43, viewport, handle), port.setBackground(handle));
    assert.equal(old(44, viewport), 0);
    const background = port.getBackground();
    assert.deepEqual([p.word(ARG), p.word(ARG + 4)],
        [background.handle, Number(background.valid)]);
    const light = legacy.createLight();
    light.setLight({ type: 3, color: { r: 0, g: 0.25, b: 1, a: 1 },
        position: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 }, range: 0,
        falloff: 0, attenuation0: 0, attenuation1: 0, attenuation2: 0, theta: 0, phi: 0,
        flags: 1 }, false);
    p.put([76, 3]);
    p.floats([0, 0.25, 1, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0], ARG + 8);
    assert.equal(old(37, viewport, 5), port.addLight(light));
    assert.equal(old(37, viewport, 5), port.addLight(light));
    assert.equal(old(45, viewport, 4), 0);
    assert.equal(p.word(ARG), 5);
    assert.equal(old(45, viewport, 1), port.nextLight(light, 1).hr);
    const size = 1024;
    const n = p.make(0, size, SRC, id, 2);
    const buffer = createExecuteBuffer({ data: SRC, size, caps: 2 });
    const width = p.env.hi ? 8 : 4;
    p.refuse(BAD, ()=>p.buffer(n, 4));
    p.refuse(NEED + 16 + width, ()=>p.buffer(n, 4, id, 15 + width));
    p.put([0xad]);
    assert.equal(p.buffer(n, 4, id), buffer.lock().hr);
    assert.deepEqual([0, 4, 8, 12, 16].map(k=>p.word(ARG + k)),
        [0xad, 7, 2, size, p.span(SRC)[0]]);
    if (width === 8)
    {
        assert.equal(p.word(ARG + 20), 1);
    }
    const run = (ready = ALL, resident = size, token = viewport, measure = 0, at = DRAW)=>
        w.execute7(h, id, n, token, resident, measure, ...p.span(at, ready), 0) >>> 0;
    const bytes = ram.slice();
    const guest = portOver(bytes, {}, width);
    const js = ()=>executeBuffer({ device, buffer, viewport: port, guest, run: testRun });
    p.refuse(buffer.lock().hr, ()=>p.buffer(n, 4, id));
    p.refuse(js(), ()=>run());
    assert.equal(p.buffer(n, 5, id), buffer.unlock());
    p.refuse(buffer.unlock(), ()=>p.buffer(n, 5, id));
    p.refuse(BAD, ()=>run(ALL, size, viewport + 1));
    p.refuse(BAD, ()=>run(ALL, size, viewport, 0, SRC - 15));
    p.put([47]);
    p.refuse(BAD, ()=>p.buffer(n, 6, id));
    p.put([48, 0, 0, 128, 24, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal(p.buffer(n, 6, id), 0);
    for (const op of [0x10408, 0x10809, 0x10c0c, 0x1100e, 0x10203, 0x10805, 12])
    {
        p.put([0x10808, 22, 3, op, 0, 0, 0, 0], SRC + 128);
        p.refuse(BAD, ()=>run());
    }

    /** @type {number[]} */
    const commands = [];
    /** @param {number} type @param {number} fvf @param {Uint8Array} vertices
     * @param {number} count @param {Uint8Array} [indices] */
    const record = (type, fvf, vertices, count, indices)=>{
        commands.push(...new Uint8Array(new Uint32Array([type, fvf, count,
            (indices?.length ?? 0) / 2, 0]).buffer), ...vertices, ...(indices ?? []));
    };
    const inner = device.inner;
    const draw = inner.DrawPrimitive;
    const indexed = inner.DrawIndexedPrimitive;
    /** @param {number} type @param {number} fvf @param {Uint8Array} data @param {number} count */
    inner.DrawPrimitive = (type, fvf, data, count)=>{
        record(type, fvf, data, count);
        return draw(type, fvf, data, count);
    };
    /** @param {number} type @param {number} fvf @param {Uint8Array} data
     * @param {number} count @param {Uint8Array} indices @param {number} total */
    inner.DrawIndexedPrimitive = (type, fvf, data, count, indices, total)=>{
        record(type, fvf, data, count, indices);
        return indexed(type, fvf, data, count, indices, total);
    };
    const pick = random(0x70037);
    for (let turn = 0; turn < 48; turn++)
    {
        commands.length = 0;
        for (let i = 0; i < 4; i++)
        {
            p.floats([pick(9) / 4 - 1, pick(7) / 4, 0.5, 0, 0, -1, 0.25, 1], SRC + 32 * i);
        }
        const status = pick();
        const stream = [
            0x1180e, 3, status, pick(), pick(), pick(), pick(),
            0x1100c, 1, pick(2), pick(2), 32,
            0x10808, 22, pick(3) + 1,
            0x10804, 3, 2, 0x10c05, 1, 2, 3, 0x10806, 1, 1,
            0x20807, 1, turn % 3 ? handle : 0, 2, pick(),
            0x11009, pick(3), 0, 4, 0,
            0x20803, 0x10000, 0x10002, 0x20001, 0x20003,
            0x10401, turn % 4 === 0 ? 0x30002 : 0x10002,
            0x1080d, 4, 9, 0x104ff, 5, 0x11009, 2, 0x20000, 2, 0,
            0x10402, 0x30001, 0x1100c, 0, 0, 0, 0,
            0x10808, 22, 999, 11,
        ];
        p.put(stream, SRC + 128);
        const data = [48, 0, 1, 128, stream.length * 4, 0x4321, 0, 0, 0, 0, 0, 0];
        p.put(data);
        buffer.setExecuteData({ vertexOffset: 0, vertexCount: 1, instructionOffset: 128,
            instructionLength: stream.length * 4, hVertexOffset: 0x4321,
            status: { flags: 0, status: 0, extent: [0, 0, 0, 0] } });
        assert.equal(p.buffer(n, 6, id), 0);
        bytes.set(ram.subarray(SRC, SRC + size), SRC);
        const hr = js();
        const length = 16 + 128 + commands.length;
        const expected = new Uint8Array(length);
        expected.set(new Uint8Array(new Uint32Array([length, 0, hr ? 2 : 3, 4]).buffer));
        expected.set(commands.slice(-132, -4), 16);
        expected.set(commands, 144);
        if (!turn)
        {
            p.refuse(NEED + size, ()=>run(ALL, size - 1));
            p.refuse(NEED + 8, ()=>run(7, size, viewport, 1));
            p.refuse(NEED + length, ()=>run(length - 1));
        }
        assert.equal(run(8, size, viewport, 1), 0);
        assert.equal(p.word(DRAW), length);
        ram.fill(0x9a, DRAW - 1, DRAW + length + 1);
        assert.equal(run(length), hr);
        assert.deepEqual(ram.subarray(DRAW, DRAW + length), expected, `execute ${turn}`);
        assert.equal(ram[DRAW - 1] + ram[DRAW + length], 0x134);
        assert.deepEqual(ram.subarray(SRC, SRC + size), bytes.subarray(SRC, SRC + size));
        const result = buffer.getExecuteData().status;
        assert.equal(p.buffer(n, 7, id), 0);
        assert.deepEqual(Array.from({ length: 12 }, (_, i)=>p.word(ARG + i * 4)),
            [...data.slice(0, 6), result.flags, result.status, ...result.extent].map(v=>v >>> 0));
        assert.equal(old(12, 1), 0);
        assert.deepEqual(ram.subarray(ARG, ARG + 64), new Uint8Array(device.getMatrix(1).buffer));
        assert.equal(p.state(21, 22, 0, 0, ARG, ALL, id), 0);
        assert.equal(p.word(ARG), device.processingState().renderStates.get(22));
        p.put([24]);
        assert.equal(old(3), 0);
        const stats = device.getStats();
        assert.deepEqual([4, 8, 12, 16, 20].map(i=>p.word(ARG + i)),
            [stats.triangles, stats.lines, stats.points, 0, stats.vertices]);
    }
    // A single WORD can name vertex 65535. Everything before it is a zero gap.
    commands.length = 0;
    p.put([0x11009, 2, 0xffff0000, ALL, 0, 0x10401, 0xffff0001, 11], SRC + 128);
    bytes.set(ram.subarray(SRC, SRC + size), SRC);
    assert.equal(js(), 0);
    const last = 16 + 65535 * 32;
    const large = new Uint8Array(last + 32 + commands.length);
    large.set(new Uint8Array(new Uint32Array([large.length, 0, 1, 65536]).buffer));
    large.set(bytes.subarray(SRC, SRC + 32), last);
    large.set(commands, last + 32);
    assert.equal(run(8, size, viewport, 1), 0);
    assert.equal(p.word(DRAW), large.length);
    const storage = p.env.run;
    const room = storage.place(large.length + 2, { name: 'verts' });
    try
    {
        const output = new Uint8Array(storage.memory.buffer, room, large.length + 2);
        output.fill(0x74);
        const submit = (available = large.length)=>w.execute7(h, id, n, viewport, size, 0,
            (room + 1) >>> 0, Math.floor((room + 1) / HIGH), available, 0);
        const before = output.slice();
        p.refuse(NEED + large.length, ()=>submit(large.length - 1));
        assert.deepEqual(output, before);
        assert.equal(submit(), 0);
        assert.deepEqual(output.subarray(1, large.length + 1), large);
        assert.equal(output[0] + output[large.length + 1], 0xe8);
    }
    finally
    {
        storage.give(room);
    }
    const a = p.image(2, 2, 0x1000);
    const b = p.image(2, 2, 0x1000);
    const handleOf = (/** @type {number} */ image, swap = 0, ready = 4)=>
        w.surface7(h, image, swap ? 4 : 3, swap, 0, 0, 0, 0, ...p.span(OUT, ready));
    const handles = legacy.textures;
    const first = { width: 2, height: 2, pitch: 8, bytesPerPixel: 4, buffer: DST,
        getColorKey: ()=>({ key: null }) };
    let changes = 0;
    const second = { ...first, buffer: DST + 16, changeUniquenessValue: ()=>changes++ };
    p.refuse(handles.swap(first, second), ()=>handleOf(a, b));
    p.refuse(NEED + 4, ()=>handleOf(a, 0, 3));
    for (const [image, object] of /** @type {const} */ ([[a, first], [b, second], [a, first]]))
    {
        assert.equal(handleOf(image), 0);
        assert.equal(p.word(), handles.handleOf(object));
    }
    assert.equal(handleOf(a, b), handles.swap(first, second));
    assert.equal(w.pixels7(h, a, 8, 4, 0, 0, ...p.span(DST)), 0);
    assert.equal(w.pixels7(h, b, 8, 4, 0, 0, ...p.span(DST + 16)), 0);
    ram.fill(0x71, DST, DST + 16);
    ram.fill(0xc3, DST + 16, DST + 32);
    const load = [0x1080a, handles.existing(second), handles.existing(first), 11];
    p.put(load, SRC + 128);
    bytes.set(ram.subarray(SRC, DST + 32), SRC);
    assert.equal(js(), 0);
    p.refuse(NEED + 16, ()=>run(15));
    assert.equal(run(16), 0);
    assert.deepEqual(ram.subarray(DST, DST + 32), bytes.subarray(DST, DST + 32));
    assert.equal(w.colour_key7(h, b, 0, 0, 0, 0, ...p.span(OUT)), 0);
    assert.equal(p.word(OUT + 12), changes);
    assert.equal(p.state(20, 1, handles.existing(first), 0, ARG, ALL, id), 0);
    assert.equal(p.state(34, 0, 0, 0, ARG, ALL, id), 0);
    assert.equal(p.word(ARG), a);
    assert.equal(p.drop(a), 1);
    assert.equal(p.drop(a), 0);
    assert.equal(p.drop(b), 0);

    const issue = (/** @type {number} */ op, arg = 4, ready = 256, at = DRAW, from = 96)=>
        w.immediate7(h, id, op, arg, 0x1c4, 0, 3, ...p.span(ARG, from), ...p.span(at, ready));
    p.refuse(device.end(), ()=>issue(5));
    for (const index of [false, true])
    {
        commands.length = 0;
        const data = ram.slice(SRC, SRC + 96);
        ram.set(data, ARG);
        if (index)
        {
            p.refuse(NEED + 96, ()=>issue(2, 4, 256, DRAW, 95));
            assert.equal(issue(2), device.beginIndexed(4, 0x1c4, data, 0));
            for (const i of [1, 2, 0x10000])
            {
                assert.equal(issue(4, i), device.index(i));
            }
        }
        else
        {
            assert.equal(issue(1), device.begin(4, 0x1c4, 0));
            p.refuse(device.begin(4, 0x1c4, 0), ()=>issue(1));
            p.refuse(NEED + 52, ()=>issue(3, 4, 51));
            for (let i = 0; i < 96; i += 32)
            {
                const vertex = data.subarray(i, i + 32);
                ram.set(vertex, ARG);
                assert.equal(issue(3), device.vertex(vertex));
            }
        }
        const length = index ? 122 : 116;
        p.refuse(NEED + length, ()=>issue(5, 0, length - 1, DST));
        assert.equal(issue(5, 0, length, DST), device.end());
        assert.deepEqual(ram.subarray(DST, DST + length), Uint8Array.from(commands));
    }
    assert.equal(issue(1), device.begin(4, 0x1c4, 0));
    ram.fill(0x5a, ARG, ARG + 32);
    assert.equal(issue(3), device.vertex(ram.slice(ARG, ARG + 32)));
    ram.fill(0xab, DST, DST + 52);
    const untouched = ram.slice(DST, DST + 52);
    p.refuse(NEED + 52, ()=>issue(5, 0, 51, DST));
    assert.equal(issue(5, 0, 52, DST) >>> 0, device.end() >>> 0);
    assert.deepEqual(ram.subarray(DST, DST + 52), untouched);
    p.refuse(device.end(), ()=>issue(5));
    assert.equal(old(39, viewport, 5), port.deleteLight(light));
    assert.equal(old(13, 1), device.deleteMatrix(1));
    assert.equal(old(13, 1), device.deleteMatrix(1));
    assert.equal(p.buffer(n, 2, id), buffer.release());
    assert.equal(p.state(2, 0, 0, 0, ARG, ALL, id), device.release());
    material.release();
    light.release();
    port.release();
}

/** @param {Pair} p */
function draws(p){
    const { w, h, id, ram } = p;
    const pick = random(712);
    const vb = p.make(0x112, 12, DST);
    for (let i = 0; i < 384; i++)
    {
        ram[DST + i] = ram[SRC + i] = pick(256);
    }
    const indices = [1, 0, 0, 0, 2, 0, 3, 0, 4, 0, 5, 0];
    ram.set(indices, OUT);
    const [low, high] = p.span(SRC);
    p.put([low, high, 32, 192, low + 12, high, 32, 180,
        0, 0, 0, 0, 0, 0, 0, 0, low + 24, high, 32, 168], 2048);
    const vertices = ram.slice(SRC, SRC + 192);
    for (const slot of [25, 26, 29, 30, 31, 32])
    {
        const indexed = slot % 2 === 0;
        const source = slot >= 31 ? vb : 0x112;
        const at = slot === 29 || slot === 30 ? 2048 : SRC;
        const length = 20 + vertices.length + (indexed ? 12 : 0);
        const prepare = (writable = length, available = 12, out = DRAW)=>
            w.prepare7(h, id, slot, 4, source, 0, 6, indexed ? 6 : 0, 0,
                ...p.span(at), ...p.span(OUT, available), ...p.span(out, writable));
        p.refuse(NEED + length, ()=>prepare(length - 1));
        if (indexed)
        {
            p.refuse(NEED + 12, ()=>prepare(length, 11));
            p.refuse(BAD, ()=>prepare(length, 12, OUT + 11));
        }
        const hr = indexed ? p.device.DrawIndexedPrimitive(4, 0x112, vertices, 6,
            Uint8Array.from(indices), 6) : p.device.DrawPrimitive(4, 0x112, vertices, 6);
        assert.equal(prepare() >>> 0, hr);
        const expected = new Uint8Array(length);
        expected.set(new Uint8Array(new Uint32Array([4, 0x112, 6, indexed ? 6 : 0, 0]).buffer));
        expected.set(vertices, 20);
        if (indexed)
        {
            expected.set(indices, 212);
        }
        assert.deepEqual(ram.subarray(DRAW, DRAW + length), expected);
    }
    assert.equal(p.buffer(vb, 2), 0);
    const clear = (flags = 1, bytes = 80)=>w.clear7(h, id, 2, flags, 0xffaa5511, 0, 7,
        ...p.span(SRC), ...p.span(DRAW, bytes));
    p.refuse(p.device.Clear(2, null, 2, 0, 0, 7), ()=>clear(2));
    p.refuse(NEED + 80, ()=>clear(1, 79));
    assert.equal(clear(), p.device.Clear(2, null, 1, 0xffaa5511, 0, 7));
    p.both(15, [], true);
    assert.deepEqual([0, 4, 8, 12, 16, 20].map(i=>p.word(DRAW + i)),
        [p.surface, 2, 1, 0xffaa5511, 0, 7]);
    assert.deepEqual(ram.subarray(DRAW + 24, DRAW + 48), ram.subarray(ARG, ARG + 24));
    assert.deepEqual(ram.subarray(DRAW + 48, DRAW + 80), vertices.subarray(0, 32));
}

/** @param {Pair} p */
function images(p){
    const { w, h, id, ram } = p;
    const src = p.image(8, 8, 0x1000);
    const mip = p.image(4, 4, 0x1000);
    const dst = p.image(4, 4, 0x1000);
    const attach = (ready = 96)=>w.pixels7(h, mip, 20, 4, 0, 4, ...p.span(SRC, ready));
    p.refuse(NEED + 96, ()=>attach(95));
    assert.equal(attach(), 0);
    assert.equal(w.pixels7(h, src, 32, 4, mip, 4, ...p.span(SRC + 128)), 0);
    assert.equal(w.pixels7(h, dst, 20, 4, 0, 4, ...p.span(DST)), 0);
    const key = (/** @type {number} */ n, set = 0)=>w.colour_key7(h, n, set, 1, 8, 13,
        ...p.span(OUT));
    assert.equal(key(src, 1), 0);
    const pick = random(732);
    for (let i = 0; i < 400; i++)
    {
        ram[SRC + i] = pick(256);
    }
    ram.fill(0xcc, DST, DST + 96);
    p.put([0, 0, 1, 2, 7, 7]);
    const load = (ready = 16)=>w.load7(h, id, dst, src, 0, ...p.span(ARG),
        ...p.span(ARG + 8, ready));
    p.refuse(NEED + 16, ()=>load(15));
    const bytes = ram.slice();
    const guest = portOver(bytes, {}, p.env.hi ? 8 : 4);
    const level = { width: 4, height: 4, pitch: 20, bytesPerPixel: 4, buffer: SRC };
    const source = { ...level, width: 8, height: 8, pitch: 32, mipNext: level,
        buffer: SRC + 128, getColorKey: ()=>({ key: { low: 8, high: 13 } }) };
    let changes = 0;
    const dest = { ...level, buffer: DST, changeUniquenessValue: ()=>changes++,
        setColorKey: (/** @type {number} */ flags, /** @type {unknown} */ value)=>{
            assert.equal(flags, DDCKEY_SRCBLT);
            assert.deepEqual(value, { low: 8, high: 13 });
        } };
    const hr = loadTexture({ guest, dest, src: source, destPoint: { x: 0, y: 0 },
        srcRect: { left: 1, top: 2, right: 7, bottom: 7 } });
    bytes.set(bytes.subarray(SRC + 384, SRC + 400), DST + 80);
    assert.equal(load() >>> 0, hr);
    assert.deepEqual(ram, bytes);
    assert.equal(key(dst), 0);
    assert.deepEqual([0, 4, 8, 12].map(i=>p.word(OUT + i)), [1, 8, 13, changes]);
    p.put([0, 0, 0, 0, 9, 8]);
    p.refuse(BAD, ()=>load());
    for (const n of [src, mip, dst])
    {
        assert.equal(p.drop(n), 0);
    }

    for (const unit of [1, 2, 3, 4])
    {
        const layout = { width: 7, height: 5, pitch: 7 * unit + 3, bytesPerPixel: unit };
        const format = { bitCount: unit * 8, greenMask: unit === 4 ? 0xffffff00 : 0,
            blueMask: unit === 4 ? 255 : 0 };
        const depths = Float32Array.from({ length: 35 }, ()=>pick(1024) / 1000);
        const stencils = Uint8Array.from({ length: 35 }, ()=>pick(256));
        ram.set(new Uint8Array(depths.buffer), SRC);
        ram.set(stencils, OUT);
        const rows = ram.slice(DST, DST + layout.pitch * 5);
        packDepths(rows, layout, format, depths, stencils);
        const convert = (pack = 1, ready = 140)=>w.depth7(h, pack, 7, 5, layout.pitch, unit,
            format.bitCount, format.greenMask, format.blueMask, ...p.span(DST),
            ...p.span(SRC, ready), ...p.span(OUT));
        p.refuse(NEED + 140, ()=>convert(1, 139));
        assert.equal(convert(), 0);
        assert.deepEqual(ram.subarray(DST, DST + rows.length), rows);
        const answer = { depths: new Float32Array(35), stencils: new Uint32Array(35) };
        unpackDepths(rows, layout, format, answer);
        assert.equal(convert(0), 0);
        assert.deepEqual(ram.subarray(SRC, SRC + 140), new Uint8Array(answer.depths.buffer));
        assert.deepEqual(ram.subarray(OUT, OUT + 140), new Uint8Array(answer.stencils.buffer));
    }
}

/** @param {Pair} p */
function sharedHandles(p){
    const { w, h, ram } = p;
    const shared = createTextureHandles();
    const first = createLegacyDirect3D(p.api, shared, testRun);
    const root = createDirectDraw({ version: 7, screenWidth: 64, screenHeight: 48 });
    root.setCooperativeLevel(0x10044, DDSCL_NORMAL);
    const target = root.createSurface({
        flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT,
        caps: TARGET, width: 64, height: 48, pixelFormat: PIXEL,
    }).surface;
    assert.ok(target);
    const surface = p.image(64, 48, TARGET);
    const other = createLegacyDirect3D(createDirect3D7(root, deviceRooms()), shared, testRun);
    const a = p.create(DEVICE_IDS.HAL, 1);
    const b = p.create(DEVICE_IDS.HAL, 2, surface);
    const one = first.createDevice(DEVICE_IDS.HAL, p.target, 1).device;
    const two = other.createDevice(DEVICE_IDS.HAL, target, 2).device;
    /** @param {number} id @param {number} op */
    const call = (id, op, token = 0, value = 0, room = ALL)=>
        w.legacy7(h, id, op, token, value, ...p.span(ARG, room)) >>> 0;
    /** @param {number} id @param {number} op @param {number} expected */
    const issue = (id, op, expected, token = 0)=>{
        p.refuse(NEED + 4, ()=>call(id, op, token, 0, 3));
        assert.equal(call(id, op, token), 0);
        assert.equal(p.word(ARG), expected);
    };
    const key = one.createMatrix();
    issue(a, 10, key);
    /** @param {number} id @param {typeof one} device */
    const read = (id, device)=>{
        const matrix = device.getMatrix(key);
        assert.ok(matrix);
        ram.fill(0x71, ARG, ARG + 64);
        p.refuse(NEED + 64, ()=>call(id, 12, key, 0, 63));
        assert.equal(call(id, 12, key), 0);
        assert.deepEqual(ram.subarray(ARG, ARG + 64), new Uint8Array(matrix.buffer));
    };
    const data = [...I];
    data[0] = 2;
    p.floats(data);
    assert.equal(call(a, 11, key), one.setMatrix(key, data));
    read(b, two);
    data[13] = -12.5;
    p.floats(data);
    assert.equal(call(b, 11, key), two.setMatrix(key, data));
    read(a, one);
    const material = first.createMaterial();
    const src = material.getHandle(one);
    issue(a, 20, src);
    const port = other.createViewport();
    assert.equal(call(b, 30), 0);
    const viewport = p.word(ARG);
    assert.equal(call(b, 43, viewport, src), port.setBackground(src));
    const alias = material.getHandle(two);
    issue(b, 24, alias, src);
    issue(b, 24, alias, src);
    issue(a, 24, src, alias);
    const white = { r: 1, g: 1, b: 1, a: 1 };
    p.floats([...Array(16).fill(1), 2.5]);
    p.put([7, 9], ARG + 68);
    const bytes = ram.slice(ARG, ARG + 76);
    assert.equal(call(b, 21, alias), material.setMaterial({ diffuse: white, ambient: white,
        specular: white, emissive: white, power: 2.5, texture: 7, rampSize: 9 }));
    ram.fill(0x85, ARG, ARG + 76);
    assert.equal(call(a, 22, src), 0);
    assert.deepEqual(ram.subarray(ARG, ARG + 76), bytes);
    assert.equal(p.state(2, 0, 0, 0, ARG, ALL, a), one.release());
    read(b, two);
    const saved = two.createMatrix();
    issue(b, 10, saved);
    const c = p.create(DEVICE_IDS.HAL, 3);
    const three = first.createDevice(DEVICE_IDS.HAL, p.target, 3).device;
    p.refuse(BAD, ()=>call(a, 12, key));
    read(c, three);
    assert.equal(call(c, 22, src), 0);
    assert.deepEqual(ram.subarray(ARG, ARG + 76), bytes);
    issue(c, 10, three.createMatrix());
    issue(c, 24, material.getHandle(three), src);
    assert.equal(call(c, 13, key), three.deleteMatrix(key));
    assert.equal(two.getMatrix(key), null);
    p.refuse(two.deleteMatrix(key), ()=>call(b, 13, key));
    assert.equal(call(c, 23, alias), material.release());
    for (const token of [src, alias])
    {
        p.refuse(port.setBackground(token), ()=>call(b, 43, viewport, token));
    }
    const fresh = other.createMaterial();
    issue(b, 20, fresh.getHandle(two));
    assert.equal(call(b, 23, p.word(ARG)), fresh.release());
    port.release();
    assert.equal(p.state(2, 0, 0, 0, ARG, ALL, b), two.release());
    assert.equal(p.state(2, 0, 0, 0, ARG, ALL, c), three.release());
    const after = p.create(DEVICE_IDS.HAL, 2, surface);
    const next = other.createDevice(DEVICE_IDS.HAL, target, 2).device;
    issue(after, 10, next.createMatrix());
    assert.equal(call(after, 12, saved), 0);
    const kept = next.getMatrix(saved);
    assert.ok(kept);
    assert.deepEqual(ram.subarray(ARG, ARG + 64), new Uint8Array(kept.buffer));
    const last = other.createMaterial();
    issue(after, 20, last.getHandle(next));
    assert.equal(call(after, 23, p.word(ARG)), last.release());
    assert.equal(p.state(2, 0, 0, 0, ARG, ALL, after), next.release());
    assert.equal(p.drop(surface), target.release());
    assert.equal(root.release('IDirectDraw7'), 0);
}

for (const wide of [false, true])
{
    test(`D3D7 process handles survive device reuse in memory${wide ? 64 : 32}`, async t=>{
        const env = await world(wide, { devices: 3, blocks: 1 }, 65536);
        t.after(env.close);
        const p = new Pair(env);
        t.after(()=>p.box.end());
        sharedHandles(p);
        assert.equal(p.state(2), p.device.release());
        assert.equal(p.drop(p.surface), p.target.release());
        assert.equal(p.root.release('IDirectDraw7'), 0);
    });

    test(`D3D7 state, CPU vertices and execute output in memory${wide ? 64 : 32}`, async t=>{
        const env = await world(wide, { devices: 2, blocks: 4 }, 1 << 20);
        t.after(env.close);
        const p = new Pair(env);
        t.after(()=>p.box.end());
        devices(p);
        states(p);
        lights(p);
        buffers(p);
        cpuVertices(p);
        draws(p);
        legacyDefaults(p);
        execution(p);
        images(p);
        assert.equal(p.state(2), p.device.release());
        assert.equal(p.drop(p.surface), p.target.release());
        assert.equal(p.root.release('IDirectDraw7'), 0);
        p.refuse(BAD, ()=>p.state(5));
    });
}
