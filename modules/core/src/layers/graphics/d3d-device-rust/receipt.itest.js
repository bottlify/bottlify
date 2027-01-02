/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bufferPort } from '../../../system/port.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { DEVICE_IDS } from '../d3d7/constants.js';
import { createDirect3D7 } from '../d3d7/device.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { D3DFMT as F, D3DERR_INVALIDCALL as INVALID } from '../d3d9/constants.js';
import { readSurfaceDesc, SURFACE_DESC2 } from '../ddraw/structs.js';
import * as dd from '../ddraw/constants.js';
import { createDirectDraw } from '../ddraw/objects.reference.fixture.js';
import { writeFrontBuffer } from '../d3d9/resources.js';
import { testRun } from '../../../system/byte-run.fixture.js';
import { createLegacyDirect3D, createTextureHandles } from '../d3d7/legacy.js';
import { createExecuteBuffer, executeBuffer } from '../d3d7/execute.js';
import { createDirect3D7Seam } from '../seam/d3d7.js';
import { createLegacyDirect3DSeam } from '../seam/d3dlegacy.js';
import { asked, processAt } from '../seam/wide.fixture.js';
import { TRANSFORMDATA } from '../seam/structs-legacy.js';
import {
    IID_IDirect3DDevice2, IID_IDirect3DDevice3, IID_IDirect3DViewport3, IID_IDirect3DLight,
    IID_IDirect3DTexture2,
} from '../seam/iids.js';
import { createDirectDrawState } from './direct-draw.js';
import { world } from './memory.fixture.js';

/** @typedef {Awaited<ReturnType<typeof world>>} World */
/** @typedef {[number, number, number]} Span */
/** @typedef {ReturnType<typeof import('../d3d9/resources.js').createTexture>} Flat */
/** @typedef {Parameters<ReturnType<typeof createDirect3D9>['CreateDevice']>[1]} Out9 */
/** @typedef {Parameters<ReturnType<typeof createDirect3D8>['CreateDevice']>[1]} Out8 */

const HIGH = 2 ** 32;
const ALL = 0xffffffff;
const NEED = 0x40000000;
const ARG = 5;
const OUT = 261;
const MORE = 517;
const RECORD = 32771;
/** @type {Span} */
const NONE = [0, 0, 0];

class Machine {
    /** @param {World} env */
    constructor(env){
        this.env = env;
        this.h = env.engine.head;
        this.w = env.engine.native;
        this.ram = env.frame;
        this.view = new DataView(this.ram.buffer, this.ram.byteOffset, this.ram.length);
        this.draw = createDirectDrawState(env.run, {
            rows: 24, pointerSize: env.hi ? 8 : 4,
        });
        this.table = new Uint8Array(env.run.memory.buffer, this.draw.head * 4, this.draw.bytes);
        assert.equal(this.w.join7(this.h, this.draw.head), 0);
        assert.ok(!env.hi || this.ram.byteOffset > HIGH);
        this.ram.fill(0xa5);
        this.seed = 0x989d23;
    }

    pick(){
        this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0;
        return this.seed;
    }

    /** @param {number} offset @returns {Span} */
    span(offset, ready = ALL){
        const address = this.ram.byteOffset + offset;
        return [address >>> 0, Math.floor(address / HIGH), ready];
    }

    /** @param {number} at @param {number[]} values */
    put(at, values){
        values.forEach((v, k)=>this.view.setUint32(at + k * 4, v, true));
    }

    word(at = OUT){
        return this.view.getUint32(at, true);
    }

    /** @param {number} expected @param {() => number} call */
    refuse(expected, call){
        const state = this.env.arena.slice();
        const ram = this.ram.slice();
        const table = this.table.slice();
        for (let k = 0; k < 2; k++)
        {
            assert.equal(call() >>> 0, expected);
            assert.deepEqual(this.env.arena, state);
            assert.deepEqual(this.ram, ram);
            assert.deepEqual(this.table, table);
        }
    }

    open(){
        const { h, w } = this;
        const size = w.receipt_bytes(3, LIMIT);
        assert.equal(size, 3 * (LIMIT + 192));
        assert.equal(w.receipt_bytes(65, LIMIT), 0);
        const start = (bytes = size)=>w.receipts(h, EPOCH, 3, LIMIT, ...this.span(QUEUE, bytes));
        this.refuse(NEED + size, ()=>start(size - 1));
        assert.equal(start(), 0);
        this.refuse(INVALID, ()=>start());
    }

    /** @param {number} seq @param {number} id @param {number} kind @param {number} slot
     * @param {number[]} [args] @param {Span} [v] @param {number} [ready]
     * @param {number} [resident] */
    send(seq, id, kind, slot, args = [], v = NONE, ready = LIMIT, resident = ALL){
        const [a = 0, b = 0, c = 0, x = 0, y = 0, z = 0, stride = 0] = args;
        return this.w.submit(this.h, EPOCH, seq, id, kind, slot, a, b, c, x, y, z,
            stride, 0, 1, ...v, ...NONE, resident, ...this.span(RECORD, ready)) >>> 0;
    }

    /** @param {number} seq @param {number} id */
    read(seq, id){
        const { w, h, ram } = this;
        const size = (w.receipt(h, EPOCH, seq, id, ...NONE) >>> 0) - NEED;
        assert.ok(size > 192 && size <= LIMIT + 192);
        const read = (ready = size)=>w.receipt(h, EPOCH, seq, id, ...this.span(COPY, ready));
        this.refuse(NEED + size, ()=>read(size - 1));
        this.refuse(INVALID, ()=>w.receipt(h, EPOCH, seq, id, ...this.span(QUEUE)));
        assert.equal(read(), 0);
        assert.deepEqual([0, 4, 8, 12, 16].map(k=>this.word(COPY + k)),
            [0x44520001, size, EPOCH, seq, id]);
        const saved = ram.slice(COPY, COPY + size);
        ram.fill(0x33, COPY, COPY + size);
        ram.fill(0x77, RECORD, RECORD + LIMIT);
        assert.equal(read(), 0);
        assert.deepEqual(ram.subarray(COPY, COPY + size), saved);
    }

    /** @param {number} seq @param {number} id */
    done(seq, id, value = 0){
        const close = ()=>this.w.confirm(this.h, EPOCH, seq, id, 0, value, 0);
        assert.equal(close(), 0);
        this.refuse(INVALID, close);
        this.refuse(INVALID, ()=>this.w.receipt(this.h, EPOCH, seq, id, ...this.span(COPY)));
    }
}

const EPOCH = 73;
const LIMIT = 150000;
const COPY = 190001;
const QUEUE = 400001;
const SRC = 4099;
// The execute buffer keeps SRC while the newer devices borrow guest input.
const MODERN = 16387;
const DST = 6205;
const HOM = 8207;
const BUILD = 11001;
const TEX = 14003;
const BAD = dd.DDERR_INVALIDPARAMS;

/** @typedef {ReturnType<typeof processAt>} ReceiptProcess */

/** @param {Machine} m @param {ReceiptProcess} box */
async function older(m, box){
    const { h, w, ram } = m;
    const { base, far, memory, publisher } = box;
    const { native: d, head: q } = m.draw;
    const width = m.env.hi ? 8 : 4;
    const port = bufferPort(ram, width);
    const layout = SURFACE_DESC2.at(width);
    const model = createDirectDraw({ version: 7, screenWidth: 8, screenHeight: 8,
        wide: width === 8, allocate: box.allocateFar });
    model.setCooperativeLevel(0x10044, dd.DDSCL_NORMAL);
    assert.equal(d.dd_root(q, 0, 0, 7, 8, 8, 0, ...m.span(OUT)), 0);
    const root = m.word();
    assert.equal(d.dd_root(q, root, 1, dd.DDSCL_NORMAL, 0, 0, 0, ...NONE), 0);
    const api = createDirect3D7(model, deviceRooms());
    const legacy = createLegacyDirect3D(api, createTextureHandles(), testRun);
    const d3d7 = createDirect3D7Seam({ publisher, memory }).shared;
    const seam = createLegacyDirect3DSeam({ publisher, memory, d3d7 }).objects;
    /** @param {number} at @param {number} caps */
    function surface(at, caps){
        ram.fill(0, ARG, ARG + layout.SIZE);
        m.put(ARG, [layout.SIZE, 0x1007, 8, 8]);
        m.put(ARG + layout.dwCaps, [caps]);
        m.put(ARG + layout.ddpfPixelFormat, [32, 64, 0, 32, 0xff0000, 0xff00, 0xff, 0]);
        const ref = model.createSurface(readSurfaceDesc(port, ARG, layout), { version: 4 });
        assert.equal(d.dd_create(q, root, 4, 0, 0, ...m.span(ARG), ...m.span(at, 256),
            ...m.span(OUT)), ref.hr);
        assert.ok(ref.surface);
        // cold: pair fixture identities, leaving storage with the respective devices.
        return { id: m.word(), js: ref.surface };
    }
    const rt = surface(TEX, dd.DDSCAPS_3DDEVICE | dd.DDSCAPS_OFFSCREENPLAIN);
    const src = surface(TEX + 512, dd.DDSCAPS_TEXTURE);
    const dst = surface(TEX + 1024, dd.DDSCAPS_TEXTURE);
    const from = publisher.publish(src.js, seam.texture, IID_IDirect3DTexture2);
    const to = publisher.publish(dst.js, seam.texture, IID_IDirect3DTexture2);
    for (let k = 0; k < 256; k++)
    {
        ram[TEX + 512 + k] = m.pick() >>> 24;
    }
    far.set(ram.subarray(TEX + 512, TEX + 768), src.js.buffer - base);
    assert.equal(w.old_texture7(h, dst.id, 2, 5, src.id, ...NONE) >>> 0,
        box.call(to, 5, [from]) >>> 0);
    assert.deepEqual(ram.subarray(TEX + 1024, TEX + 1280),
        far.subarray(dst.js.buffer - base, dst.js.buffer - base + 256));

    m.put(ARG, [0x84e63de0, 0x11cf46aa, 0x00006f81, 0x6e1520c0]);
    const device = legacy.createDevice(DEVICE_IDS.HAL, rt.js, 3).device;
    assert.equal(w.create7(h, 3, rt.id, ...m.span(ARG), ...m.span(OUT)), 0);
    const id = m.word();
    const dev = publisher.publish(device, seam.device[3], IID_IDirect3DDevice3);
    const two = asked(box, dev, IID_IDirect3DDevice2);
    const viewport = legacy.createViewport();
    const vp = publisher.publish(viewport, seam.viewport, IID_IDirect3DViewport3);
    const lp = publisher.publish(legacy.createLight(), seam.light, IID_IDirect3DLight);
    /** @param {number} slot */
    function make(slot){
        assert.equal(w.old_root7(h, root, 3, slot, 0, ...m.span(OUT)), 0);
        return m.word();
    }
    const v = make(6);
    const lamp = make(4);
    /** @param {number} n @param {number} slot */
    const object = (n, slot, a = 0, b = 0, at = ARG)=>
        w.old_object7(h, n, 3, slot, a, b, ...m.span(at)) >>> 0;
    /** @param {number} slot */
    const call = (slot, a = 0, b = 0)=>
        w.old_device7(h, id, slot, a, b, 0, ...m.span(ARG)) >>> 0;
    m.put(ARG, [252]);
    m.put(MORE, [252]);
    far.set(ram.subarray(0, 1024));
    m.refuse(NEED + 252, ()=>w.descriptions7(h, id, 3, 3, 0,
        ...m.span(ARG), ...m.span(MORE, 251)));
    assert.equal(w.descriptions7(h, id, 3, 3, 0, ...m.span(ARG), ...m.span(MORE)),
        box.call(dev, 3, [base + ARG, base + MORE]));
    assert.deepEqual(ram.subarray(0, 1024), far.subarray(0, 1024));
    m.put(ARG, [44, 1, 1, 6, 6]);
    [-1, 1, 2, 2, 0, 1].forEach((x, i)=>m.view.setFloat32(ARG + 20 + i * 4, x, true));
    far.set(ram.subarray(0, 1024));
    m.refuse(box.call(vp, 17, [base + ARG]) >>> 0, ()=>object(v, 17));
    assert.equal(call(5, v), box.call(dev, 5, [vp]) >>> 0);
    m.refuse(box.call(dev, 5, [vp]) >>> 0, ()=>call(5, v));
    assert.equal(object(v, 17), box.call(vp, 17, [base + ARG]) >>> 0);
    assert.equal(call(12, v), box.call(dev, 12, [vp]) >>> 0);
    assert.equal(w.via7(h, id, 2, 14, 0, 0, 0, ...m.span(OUT)),
        box.call(two, 14, [base + OUT]));
    assert.equal(m.word(), v);
    assert.equal(object(v, 2), box.call(vp, 2, []));
    assert.equal(call(7, 0, 2), box.call(dev, 7, [0, base + ARG, 2]) >>> 0);
    assert.equal(m.word(ARG), v);
    assert.equal(object(v, 2), box.call(vp, 2, []));
    m.put(ARG, [80, 4, ...Array.from({ length: 17 }, ()=>m.pick() % 3 + 0x3e800000), 1]);
    far.set(ram.subarray(0, 1024));
    assert.equal(object(lamp, 4), box.call(lp, 4, [base + ARG]) >>> 0);
    assert.equal(object(v, 13, lamp), box.call(vp, 13, [lp]) >>> 0);
    m.refuse(box.call(vp, 13, [lp]) >>> 0, ()=>object(v, 13, lamp));
    assert.equal(object(v, 15, 0, 2), box.call(vp, 15, [0, base + ARG, 2]) >>> 0);
    assert.equal(m.word(ARG), lamp);
    assert.equal(object(lamp, 2), box.call(lp, 2, []));
    m.put(ARG, [80, ...Array(19).fill(0)]);
    far.set(ram.subarray(0, 1024));
    assert.equal(object(lamp, 5), box.call(lp, 5, [base + ARG]) >>> 0);
    assert.deepEqual(ram.subarray(0, 1024), far.subarray(0, 1024));
    m.refuse(box.call(vp, 7, [1, base + ARG]) >>> 0, ()=>object(v, 7));
    const layout7 = TRANSFORMDATA.at(width);
    /** @param {number} offset @param {number} address */
    function pointer(offset, address){
        const pos = base + address;
        m.put(ARG + offset, width === 8 ? [pos, Math.floor(pos / HIGH)] : [pos]);
    }
    for (let turn = 0; turn < 12; turn++)
    {
        const flags = 1 + turn % 2;
        const count = 1 + m.pick() % 23;
        m.put(ARG, [layout7.SIZE]);
        pointer(layout7.lpIn, SRC);
        pointer(layout7.lpOut, DST);
        pointer(layout7.lpHOut, HOM);
        m.put(ARG + layout7.dwInSize, [36]);
        m.put(ARG + layout7.dwOutSize, [40]);
        for (let i = 0; i < count; i++)
        {
            const start = SRC + i * 36;
            for (let k = 0; k < 3; k++)
            {
                m.view.setFloat32(start + k * 4, m.pick() % 19 / 4 - 2, true);
            }
            m.put(start + 16, [m.pick(), m.pick(), m.pick(), m.pick()]);
        }
        const bytes = 40 * count - 8;
        const run = (ready = bytes, at = OUT)=>w.transform7(h, id, v, count, flags,
            ...m.span(ARG), ALL, ready, ALL, ...m.span(at));
        if (turn < 2)
        {
            m.refuse(NEED + bytes, ()=>run(bytes - 1));
            m.refuse(BAD, ()=>run(bytes, DST + 1));
        }
        far.set(ram.subarray(0, BUILD));
        assert.equal(run() >>> 0, box.call(vp, 6, [count, base + ARG, flags, base + OUT]) >>> 0);
        assert.deepEqual(ram.subarray(0, BUILD), far.subarray(0, BUILD));
    }

    const mat = make(5);
    const ref = legacy.createMaterial();
    const diffuse = { r: 1, g: 0.25, b: 0.5, a: 1 };
    const black = { r: 0, g: 0, b: 0, a: 0 };
    ref.setMaterial({ diffuse, specular: black, ambient: black, emissive: black,
        power: 0, texture: 0, rampSize: 0 });
    m.put(ARG, [80, 0x3f800000, 0x3e800000, 0x3f000000, 0x3f800000, ...Array(15).fill(0)]);
    assert.equal(object(mat, 3), 0);
    assert.equal(object(mat, 5, id), 0);
    const handle = ref.getHandle(device);
    assert.equal(m.word(ARG), handle);
    assert.equal(object(v, 8, handle), box.call(vp, 8, [handle]));
    assert.equal(object(v, 18, src.id), viewport.setBackgroundDepth(src.js));
    assert.equal(d.dd_ref(q, src.id, 4, 0), src.js.refCount);
    assert.equal(object(v, 19), 0);
    const background = viewport.getBackgroundDepth();
    assert.equal(background.surface, src.js);
    assert.equal(m.word(ARG), src.id);
    assert.equal(m.word(ARG + 4), Number(background.valid));
    assert.equal(d.dd_ref(q, src.id, 2, 4), background.surface.release());
    assert.equal(object(v, 18, 0), viewport.setBackgroundDepth(null));
    let colour = -1;
    const clear = device.inner.Clear;
    /** @param {number} count @param {any} rects @param {number} flags
     * @param {number} argb @param {number} z @param {number} stencil */
    device.inner.Clear = (count, rects, flags, argb, z, stencil)=>{
        colour = argb >>> 0;
        return clear(count, rects, flags, argb, z, stencil);
    };
    m.put(ARG, [0, 0, 8, 8]);
    far.set(ram.subarray(0, 1024));
    const paint = (bytes = 16)=>m.send(1, id, 6, 12, [v, 1, 1], m.span(ARG, bytes));
    m.refuse(NEED + 16, ()=>paint(15));
    assert.equal(paint(), await box.call(vp, 12, [1, base + ARG, 1]));
    assert.equal(m.word(RECORD + m.word(RECORD + 16) + 12), colour);
    const build = (slot = 16)=>w.complete7(h, id, slot, 1, 0x1c4, 0, 0, 0, 0,
        ...m.span(SRC), ...NONE, ALL, ...m.span(BUILD));
    far.set(ram.subarray(SRC, SRC + 32), SRC);
    assert.equal(build(), box.call(dev, 16, [1, 0x1c4, 0]));
    assert.equal(build(18), box.call(dev, 18, [base + SRC]));
    const end = (size = 52)=>m.send(2, id, 5, 20, [], m.span(BUILD, size));
    m.refuse(NEED + 52, ()=>end(51));
    assert.equal(end(), await box.call(dev, 20, [0]));
    const vertex = RECORD + m.word(RECORD + 16) + 20;
    assert.deepEqual(ram.subarray(vertex, vertex + 32), far.subarray(SRC, SRC + 32));
    assert.equal(m.word(RECORD + 24), 1);
    m.put(ARG, [24]);
    far.set(ram.subarray(0, 1024));
    assert.equal(call(4), box.call(dev, 4, [base + ARG]));
    assert.deepEqual(ram.subarray(0, 1024), far.subarray(0, 1024));
    assert.equal(w.image_record7(h, id, dst.id, 0, ...NONE, ...m.span(OUT)), 0);
    const epoch = m.word(OUT + 4);
    m.refuse(BAD, ()=>m.send(3, root, 8, 5, [dst.id, epoch + 1]));
    assert.equal(m.send(3, root, 8, 5, [dst.id, epoch]), 0);
    ram.fill(0, TEX + 1024, TEX + 1280);
    assert.equal(call(6, v), box.call(dev, 6, [vp]));
    assert.equal(object(v, 2), box.call(vp, 2, []));
    assert.equal(object(lamp, 2), box.call(lp, 2, []));
    m.refuse(BAD, ()=>object(lamp, 1));
    m.read(3, root);
    assert.deepEqual(ram.subarray(COPY + 296, COPY + 552),
        far.subarray(dst.js.buffer - base, dst.js.buffer - base + 256));
    m.read(1, id);
    const first = COPY + 192;
    assert.equal(m.word(first + m.word(first + 16) + 12), colour);
    m.done(1, id);
    m.done(2, id);
    m.done(3, root);

    const one = legacy.createDevice(DEVICE_IDS.HAL, rt.js, 1).device;
    m.put(ARG, [0x84e63de0, 0x11cf46aa, 0x00006f81, 0x6e1520c0]);
    assert.equal(w.create7(h, 1, rt.id, ...m.span(ARG), ...m.span(OUT)), 0);
    const old = m.word();
    const view = legacy.createViewport();
    const token = make(6);
    assert.equal(w.old_device7(h, old, 9, token, 0, 0, ...NONE), one.addViewport(view));
    m.put(ARG, [44, 1, 1, 6, 6]);
    [-1, 1, 2, 2, 0, 1].forEach((x, i)=>m.view.setFloat32(ARG + 20 + i * 4, x, true));
    assert.equal(object(token, 17), view.setViewport2({ x: 1, y: 1, width: 6, height: 6,
        clipX: -1, clipY: 1, clipWidth: 2, clipHeight: 2, minZ: 0, maxZ: 1 }));
    assert.equal(w.make_buffer7(h, old, 1, 2, 0, 256, ...m.span(SRC), ...m.span(OUT)), 0);
    const n = m.word();
    const buffer = createExecuteBuffer({ data: SRC, size: 256, caps: 2 });
    const stream = [0x11009, 2, 0, 1, 0, 0x10808, 22, 1, 0x10401, 1,
        0x10808, 22, 2, 0x10401, 1, 11];
    m.put(SRC + 64, stream);
    m.put(ARG, [48, 0, 1, 64, stream.length * 4, 0, 0, 0, 0, 0, 0, 0]);
    buffer.setExecuteData({ vertexOffset: 0, vertexCount: 1, instructionOffset: 64,
        instructionLength: stream.length * 4, hVertexOffset: 0,
        status: { flags: 0, status: 0, extent: [0, 0, 0, 0] } });
    assert.equal(w.buffer7(h, old, n, 6, 0, ...m.span(ARG), ...m.span(OUT)), 0);
    /** @type {number[]} */
    const cull = [];
    /** @type {Uint8Array[]} */
    const points = [];
    const draw = one.inner.DrawPrimitive;
    /** @param {number} type @param {number} fvf @param {Uint8Array} data @param {number} count */
    one.inner.DrawPrimitive = (type, fvf, data, count)=>{
        /** @type {{value?: number}} */
        const out = {};
        assert.equal(one.getRenderState(22, out), 0);
        cull.push(out.value ?? -1);
        points.push(data.slice());
        return draw(type, fvf, data, count);
    };
    const run = (bytes = 256)=>m.send(4, old, 5, 8, [n, token], m.span(SRC, bytes));
    m.refuse(NEED + 256, ()=>run(255));
    const guest = portOver(ram.slice(), {}, width);
    const result = executeBuffer({ device: one, buffer, viewport: view, guest, run: testRun });
    assert.equal(run(), result);
    assert.deepEqual(cull, [1, 2]);
    assert.equal(w.buffer7(h, old, n, 2, 0, ...NONE, ...NONE), buffer.release());
    ram.fill(0, SRC, SRC + 256);
    m.read(4, old);
    assert.equal(m.word(first + 8), 2);
    let at = first + 16 + m.word(first + 12) * 32;
    for (let k = 0; k < cull.length; k++)
    {
        assert.equal(m.word(at + 80 + 22 * 4), cull[k]);
        const data = at + m.word(at + 16) + 20;
        assert.deepEqual(ram.subarray(data, data + 32), points[k]);
        at += m.word(at + 4);
    }
    assert.equal(at, COPY + m.word(COPY + 4));
    m.done(4, old);

    // A VB belongs to the creating root and can be drawn through a second one.
    assert.equal(d.dd_root(q, 0, 0, 7, 8, 8, 0, ...m.span(OUT)), 0);
    const parent = m.word();
    const other = createDirectDraw({ version: 7, screenWidth: 8, screenHeight: 8,
        wide: width === 8, allocate: box.allocateFar });
    const another = createDirect3D7(other, deviceRooms());
    const vb = another.createVertexBuffer({ caps: 0, fvf: 2, numVertices: 3 }).buffer;
    assert.ok(vb);
    const seven = api.createDevice(DEVICE_IDS.HAL, rt.js).device;
    m.put(ARG, [0x84e63de0, 0x11cf46aa, 0x00006f81, 0x6e1520c0]);
    assert.equal(w.create7(h, 7, rt.id, ...m.span(ARG), ...m.span(OUT)), 0);
    const current = m.word();
    assert.equal(w.make_root_buffer7(h, parent, 0, 2, 3,
        ...m.span(DST, 36), ...m.span(OUT)), 0);
    const number = m.word();
    assert.equal(d.dd_ref(q, parent, 2, 0), other.release('IDirectDraw7'));
    /** @type {{data?: number, size?: number}} */
    const output = {};
    assert.equal(w.buffer7(h, current, number, 3, 0, ...m.span(OUT), ...m.span(MORE)),
        vb.Lock(0, output));
    assert.ok(output.data && output.size);
    assert.equal(m.word(MORE), output.size);
    assert.equal(m.word(), m.span(DST)[0]);
    if (width === 8)
    {
        assert.equal(m.word(OUT + 4), m.span(DST)[1]);
    }
    const send = (address = DST, bytes = 36)=>m.send(5, current, 5, 31,
        [4, number, 0, 3], m.span(address, bytes));
    m.refuse(seven.DrawPrimitiveVB(4, vb, 0, 3) >>> 0, ()=>send());
    const saved = far.subarray(output.data - base, output.data - base + output.size);
    for (let k = 0; k < saved.length; k++)
    {
        saved[k] = m.pick() >>> 24;
    }
    ram.set(saved, DST);
    assert.equal(w.buffer7(h, current, number, 4, 0, ...NONE, ...NONE), vb.Unlock());
    m.refuse(BAD, ()=>send(DST + 1));
    m.refuse(NEED + 36, ()=>send(DST, 35));
    assert.equal(send(), seven.DrawPrimitiveVB(4, vb, 0, 3));
    assert.equal(w.buffer7(h, current, number, 2, 0, ...NONE, ...NONE), vb.release());
    assert.equal(other.refCount('IDirectDraw7'), 0);
    m.refuse(BAD, ()=>d.dd_ref(q, parent, 4, 0));
    ram.fill(0, DST, DST + 36);
    m.read(5, current);
    const tail = COPY + m.word(COPY + 4);
    assert.deepEqual(ram.subarray(tail - 36, tail), saved);
    assert.equal(w.retained(h, EPOCH, 5, current, ...m.span(OUT)), 0);
    const holds = Array.from({ length: m.word() }, (_, i)=>m.word(OUT + 4 + 4 * i));
    assert.ok(holds.includes(parent) && holds.includes(root) && holds.includes(number));
    m.done(5, current);

    assert.equal(w.image_record7(h, id, src.id, 0, ...NONE, ...m.span(OUT)), 0);
    const sourceEpoch = m.word(OUT + 4);
    const load = (read = 256, stamp = epoch)=>m.send(6, id, 11, 5,
        [dst.id, src.id, stamp, sourceEpoch], NONE, LIMIT, read);
    m.refuse(BAD, ()=>load(256, epoch + 1));
    m.refuse(NEED + 256, ()=>load(255));
    assert.equal(load(), box.call(to, 5, [from]) >>> 0);
    const pixels = far.subarray(dst.js.buffer - base, dst.js.buffer - base + 256);
    assert.deepEqual(ram.subarray(TEX + 1024, TEX + 1280), pixels);
    ram.fill(0, TEX + 512, TEX + 1280);
    m.read(6, id);
    assert.deepEqual(ram.subarray(COPY + 312, COPY + 568), pixels);
    m.done(6, id);
}

/** @param {Machine} m */
async function modern(m){
    const { env, h, w, ram } = m;
    const memory = new Uint8Array(1 << 20);
    const guest = portOver(memory);
    let next = 512;
    /** @param {number} size */
    function allocate(size){
        const base = next;
        next += size;
        return base;
    }
    const options = { swapEffect: 1, backBufferWidth: 8, backBufferHeight: 8,
        backBufferCount: 2, backBufferFormat: F.X8R8G8B8, windowed: true };
    /** @type {Out8} */
    const a = {};
    /** @type {Out9} */
    const b = {};
    const root8 = createDirect3D8({ ...deviceRooms(), guest, allocate });
    const root9 = createDirect3D9({ ...deviceRooms(), guest, allocate });
    assert.equal(root8.CreateDevice({ ...options }, a, 64), 0);
    assert.equal(root9.CreateDevice({ ...options }, b, 64), 0);
    assert.ok(a.device && b.device);
    const js = b.device;
    m.put(ARG, [8, 8, 22, 2, 0, 1, 0, 1, 0, 75, 0, 0, 1]);
    assert.equal(w.create8(h, 0, 2, 0, 64, 8, 8, ...m.span(ARG), ...m.span(OUT)), 0);
    const eight = m.word();
    assert.equal(env.engine.create(9, 0, 64, env.lo, env.hi, 8, 8), 0);
    const nine = m.word(ARG);
    ram.fill(0, ARG, ARG + 64);
    m.put(ARG, [8, 8, 22, 2, 0, 0, 1]);
    m.put(ARG + (env.hi ? 40 : 32), [1, 0, 75, 1, 0, 1]);
    assert.equal(w.reset_storage89(h, nine, 8, 8, 0, ...m.span(ARG),
        ...m.span(20003, 512)), 0);
    /** @param {number} slot */
    const state = (slot, x = 0, y = 0)=>w.state9(h, nine, slot, x, y, 0, 0, 0,
        ...m.span(OUT), ...NONE) >>> 0;
    /** @type {number[]} */
    const buffers = [];
    for (let k = 0; k < 2; k++)
    {
        assert.equal(state(18, 0, k), js.GetBackBuffer(0, k, 0, {}));
        buffers.push(m.word());
    }
    assert.notEqual(buffers[0], buffers[1]);
    const present = (ready = LIMIT)=>m.send(7, eight, 1, 15, [], NONE, ready);
    const need = present(0);
    assert.ok(need > NEED && need < NEED + LIMIT);
    m.refuse(need, ()=>present(need - NEED - 1));
    assert.equal(present(), await a.device.Present());
    m.refuse(INVALID, ()=>present());
    m.refuse(INVALID, ()=>m.send(9, nine, 1, 17));
    assert.equal(m.send(8, nine, 1, 17), await js.Present());
    assert.equal(state(89, 4), js.SetFVF(4));
    const vertices = ram.subarray(MODERN, MODERN + 48);
    for (let k = 0; k < vertices.length; k++)
    {
        vertices[k] = m.pick() >>> 24;
    }
    const original = vertices.slice();
    const draw = (length = 48)=>m.send(9, nine, 1, 83, [4, 1, 0, 0, 0, 0, 16],
        m.span(MODERN, length));
    m.refuse(NEED + 48, ()=>draw(47));
    assert.equal(draw(), js.DrawPrimitiveUP(4, 1, vertices, 16));
    vertices.fill(0);
    m.refuse(0x8007000e, ()=>m.send(10, nine, 1, 17));
    m.refuse(INVALID, ()=>w.confirm(h, EPOCH, 8, nine, 0, 0, 0));
    m.refuse(INVALID, ()=>w.confirm(h, EPOCH + 1, 7, eight, 0, 0, 0));
    m.refuse(INVALID, ()=>w.confirm(h, EPOCH, 7, nine, 0, 0, 0));
    m.refuse(INVALID, ()=>w.receipt(h, EPOCH, 7, nine, ...m.span(COPY)));
    m.read(7, eight);
    assert.equal(m.word(COPY + 56), 1);
    m.done(7, eight);
    m.read(8, nine);
    assert.deepEqual([52, 56, 60, 64, 72, 76].map(k=>m.word(COPY + k)),
        [1, 1, 2, 1, ...buffers]);
    m.done(8, nine);
    m.read(9, nine);
    const at = COPY + 192 + m.word(COPY + 192 + 84);
    assert.deepEqual(ram.subarray(at, at + 48), original);
    m.done(9, nine);

    let count = -1;
    const pending = { state: 'pending' };
    const counted = { state: 'done', value: m.pick() & 65535 };
    Object.assign(js, { countedBy: { createOcclusionQuery: ()=>1, endOcclusion(){},
        occlusionResult: ()=>count < 0 ? pending : counted } });
    /** @type {{query?: any}} */
    const out = {};
    assert.equal(w.profile9(h, nine, 800, 600, 60, 9, 256 << 20), 0);
    assert.equal(state(118, 9), js.CreateQuery(9, out));
    const query = m.word();
    const poll = ()=>w.query9(h, nine, query, 7, 4, 0, ...m.span(OUT, 4));
    m.refuse(NEED + 24, ()=>m.send(10, nine, 4, 6, [query, 1], NONE, 23));
    assert.equal(m.send(10, nine, 4, 6, [query, 1]), out.query.Issue(1));
    assert.equal(m.send(11, nine, 4, 6, [query, 1]), out.query.Issue(1));
    m.done(10, nine, 314);
    m.refuse(await out.query.GetData({}, 4), poll);
    count = counted.value;
    m.done(11, nine, count);
    /** @type {{value?: number}} */
    const answer = {};
    assert.equal(poll(), await out.query.GetData(answer, 4));
    assert.equal(m.word(), answer.value);

    /** @type {{surface?: import('../d3d9/resources.js').Surface}} */
    const image = {};
    assert.equal(w.make_resource(h, nine, 36, 8, 8, 1, 1, 0, 21, 2, 0,
        ...m.span(DST, 256), ...m.span(OUT), 256), js.CreateOffscreenPlainSurface(
        8, 8, 21, 2, image));
    assert.ok(image.surface);
    const surface = m.word();
    const data = ram.subarray(MODERN, MODERN + 120);
    for (let k = 0; k < data.length; k++)
    {
        data[k] = m.pick() >>> 24;
    }
    assert.equal(m.send(12, nine, 7, 33, [surface]), 0);
    m.refuse(INVALID, ()=>w.confirm(h, EPOCH, 12, nine, 0, 0, 0));
    const finish = (ready = 120, resident = 256)=>w.confirm_pixels(h, EPOCH, 12, nine,
        6, 5, ...m.span(MODERN, ready), resident);
    m.refuse(NEED + 120, ()=>finish(119));
    m.refuse(NEED + 256, ()=>finish(120, 255));
    assert.equal(finish(), 0);
    writeFrontBuffer(image.surface, { width: 6, height: 5, data }, guest);
    const expected = memory.slice(image.surface.base, image.surface.base + 256);
    assert.deepEqual(ram.subarray(DST, DST + 256), expected);
    m.refuse(INVALID, ()=>finish());
    assert.equal(w.upload89(h, nine, surface, 0, 0, ALL, ...m.span(OUT)), 0);
    const rev = m.word();
    m.refuse(INVALID, ()=>m.send(13, nine, 2, 1, [surface, rev + 1]));
    assert.equal(m.send(13, nine, 2, 1, [surface, rev]), 0);
    assert.equal(m.send(14, nine, 10, 2, [surface]), image.surface.release());
    ram.fill(0x6a, DST, DST + 256);
    m.read(13, nine);
    const end = COPY + m.word(COPY + 4);
    assert.deepEqual(ram.subarray(end - 256, end), expected);
    m.done(13, nine);
    m.done(14, nine);
    assert.equal(w.receipt(h, EPOCH, 0, 0, ...m.span(OUT)), 0);
    assert.deepEqual([0, 4, 8, 12, 16, 20].map(k=>m.word(OUT + k)), [EPOCH, 14, 14, 0, 0, 0]);

    /** @type {{swapChain?: any}} */
    const extra = {};
    m.put(ARG, [5, 4, 22, 2, 0, 1, 0, 1, 0, 75, 0, 0, 1]);
    const child = { ...options, backBufferWidth: 5, backBufferHeight: 4 };
    assert.equal(w.state8(h, eight, 13, 8, 8, 0, 0, 0, 0, ...m.span(ARG), ...m.span(OUT)),
        a.device.CreateAdditionalSwapChain(child, extra));
    const chain = m.word();
    assert.equal(m.send(15, eight, 1, 3, [chain]), await extra.swapChain.Present());
    const release = (ready = 40)=>m.send(16, eight, 10, 2, [chain], NONE, ready);
    m.refuse(NEED + 40, ()=>release(39));
    assert.equal(release(), extra.swapChain.release());
    m.read(15, eight);
    assert.equal(m.word(COPY + 52), extra.swapChain.presentCount);
    assert.equal(m.word(COPY + 56), 0);
    const params = COPY + 192 + (24 + 15 + m.word(COPY + 192 + 68)) * 4;
    assert.deepEqual([0, 4, 8, 12].map(k=>m.word(params + k)), [5, 4, 22, 2]);
    m.refuse(NEED + 16, ()=>w.retained(h, EPOCH, 16, eight, ...m.span(OUT, 15)));
    assert.equal(w.retained(h, EPOCH, 16, eight, ...m.span(OUT)), 0);
    assert.deepEqual([4, 8, 12].map(k=>m.word(OUT + k)).sort(),
        [chain, m.word(COPY + 72), m.word(COPY + 76)].sort());
    m.done(15, eight);
    m.done(16, eight);
    const ramp = ram.subarray(MODERN, MODERN + 1536);
    for (let k = 0; k < ramp.length; k++)
    {
        ramp[k] = m.pick() >>> 24;
    }
    const gamma = (size = 1536)=>m.send(17, eight, 9, 18, [], m.span(MODERN, size));
    m.refuse(NEED + 1536, ()=>gamma(1535));
    a.device.SetGammaRamp(ramp);
    assert.equal(gamma(), 0);
    ramp.fill(0);
    /** @type {{ramp?: import('../d3d9/device.js').GammaRamp}} */
    const result = {};
    a.device.GetGammaRamp(result);
    assert.ok(result.ramp);
    m.read(17, eight);
    const { red, green, blue } = result.ramp;
    const words = Uint16Array.from([...red, ...green, ...blue]);
    assert.deepEqual(ram.subarray(COPY + 224, COPY + 1760), new Uint8Array(words.buffer));
    m.done(17, eight);
    assert.equal(m.send(18, eight, 10, 2), a.device.release());
    m.read(18, eight);
    assert.equal(m.word(COPY + 192 + 20), 0);
    m.done(18, eight);

    /** @type {{surface?: import('../d3d9/resources.js').Surface}} */
    const sys = {};
    /** @type {{surface?: import('../d3d9/resources.js').Surface}} */
    const video = {};
    assert.equal(w.make_resource(h, nine, 36, 8, 8, 1, 1, 0, 21, 2, 0,
        ...m.span(MODERN, 256), ...m.span(OUT), 256), js.CreateOffscreenPlainSurface(
        8, 8, 21, 2, sys));
    const from = m.word();
    assert.equal(w.make_resource(h, nine, 36, 8, 8, 1, 1, 0, 21, 0, 0,
        ...m.span(DST, 256), ...m.span(OUT), 256), js.CreateOffscreenPlainSurface(
        8, 8, 21, 0, video));
    const to = m.word();
    assert.ok(sys.surface && video.surface);
    const src = sys.surface;
    const dest = video.surface;
    const lock = { Pitch: 0, pBits: 0 };
    assert.equal(w.upload89(h, nine, from, 0, 0, ALL, ...m.span(OUT)), 0);
    const stamp = m.word();
    assert.equal(env.engine.payload(nine, from, 13, 0, 0, 0, env.lo, env.hi),
        await src.LockRect(lock));
    assert.equal(m.word(ARG), lock.Pitch);
    assert.equal(m.word(ARG + (env.hi ? 8 : 4)), m.span(MODERN)[0]);
    if (env.hi)
    {
        assert.equal(m.word(ARG + 12), m.span(MODERN)[1]);
    }
    for (let k = 0; k < 256; k++)
    {
        ram[MODERN + k] = m.pick() >>> 24;
        memory[lock.pBits + k] = ram[MODERN + k];
    }
    const unlock = (ready = LIMIT, generation = stamp)=>m.send(19, nine, 13, 14,
        [from, 0, 0, 0, generation], NONE, ready);
    const size = unlock(0) - NEED;
    assert.ok(size > 256 && size <= LIMIT);
    m.refuse(NEED + size, ()=>unlock(size - 1));
    m.refuse(INVALID, ()=>unlock(LIMIT, stamp + 1));
    assert.equal(unlock(), src.UnlockRect());
    const pixels = memory.slice(src.base, src.base + 256);
    const copy = (resident = 256)=>m.send(20, nine, 12, 30, [from, 0, 0, to],
        NONE, LIMIT, resident);
    m.refuse(NEED + 256, ()=>copy(255));
    assert.equal(copy(), js.UpdateSurface(src, null, dest, null));
    assert.deepEqual(ram.subarray(DST, DST + 256), memory.subarray(dest.base, dest.base + 256));
    const rect = { left: 1, top: 2, right: 7, bottom: 5 };
    const argb = m.pick();
    m.put(ARG, Object.values(rect));
    const fill = (bytes = 16)=>m.send(21, nine, 12, 35, [to, 0, 0, argb], m.span(ARG, bytes));
    m.refuse(NEED + 16, ()=>fill(15));
    assert.equal(fill(), js.ColorFill(dest, rect, argb));
    const filled = memory.slice(dest.base, dest.base + 256);
    assert.deepEqual(ram.subarray(DST, DST + 256), filled);
    ram.fill(0, MODERN, MODERN + 256);
    ram.fill(0, DST, DST + 256);
    for (let seq = 19; seq <= 21; seq++)
    {
        m.read(seq, nine);
        const tail = COPY + m.word(COPY + 4);
        assert.deepEqual(ram.subarray(tail - 256, tail), seq === 21 ? filled : pixels);
        m.done(seq, nine);
    }

    /** @type {{texture?: Flat}} */
    const made = {};
    assert.equal(w.make_resource(h, nine, 23, 8, 8, 1, 1, 0, 21, 0, 0,
        ...m.span(HOM, 256), ...m.span(OUT), 256), js.CreateTexture(8, 8, 1, 0, 21, 0, made));
    assert.ok(made.texture);
    const texture = m.word();
    const bind = (bytes = 72)=>m.send(22, nine, 14, 65, [1, texture], NONE, bytes);
    m.refuse(NEED + 72, ()=>bind(71));
    assert.equal(bind(), js.SetTexture(1, made.texture));
    assert.equal(m.send(23, nine, 10, 2, [texture]), made.texture.release());
    assert.equal(m.send(24, nine, 14, 65, [1, 0]), js.SetTexture(1, null));
    m.read(22, nine);
    assert.deepEqual([0, 1, 5, 6, 7].map(k=>m.word(COPY + 232 + k * 4)),
        [0, texture, 1, 1, 1]);
    m.done(22, nine);
    m.read(23, nine);
    assert.deepEqual([2, 4, 5].map(k=>m.word(COPY + 192 + k * 4)), [0, 1, 1]);
    m.done(23, nine);
    m.read(24, nine);
    assert.deepEqual([0, 1, 2, 3, 4].map(k=>m.word(COPY + 232 + k * 4)),
        [texture, 0, 0, 0, 0]);
    m.done(24, nine);
    m.refuse(INVALID, ()=>m.send(25, nine, 14, 65, [1, texture]));
}

for (const wide of [false, true])
{
    test(`D3D immutable receipts and legacy vtables, memory${wide ? 64 : 32}`, async t=>{
        const env = await world(wide, { devices: 6, blocks: 4 }, 1 << 20);
        const box = processAt(wide ? 8 : 4, env.frame.byteOffset);
        const m = new Machine(env);
        t.after(()=>{
            box.end();
            m.draw.dispose();
            env.close();
        });
        m.open();
        await older(m, box);
        await modern(m);
    });
}
