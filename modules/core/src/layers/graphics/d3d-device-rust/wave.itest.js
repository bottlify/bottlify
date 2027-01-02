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
import { IID_IDirectDrawSurface7 as IID7 } from '../seam/iids.js';
import { createDirectDrawState } from './direct-draw.js';
import { world } from './memory.fixture.js';

/** @typedef {Awaited<ReturnType<typeof world>>} World */
/** @typedef {[number, number, number]} Span */
/** @typedef {Parameters<ReturnType<typeof createDirect3D9>['CreateDevice']>[1]} Out9 */
/** @typedef {Parameters<ReturnType<typeof createDirect3D8>['CreateDevice']>[1]} Out8 */
/** @typedef {NonNullable<Out9['device']>} Device9 */
/** @typedef {NonNullable<Out8['device']>} Device8 */
/** @typedef {ReturnType<typeof import('../d3d9/resources.js').createTexture>} Flat */
/** @typedef {ReturnType<typeof import('../d3d9/resources.js').createVolumeTexture>} Volume */
/** @typedef {import('../d3d8/device-buffer.js').DeviceBuffer} BufferObject */
/** @typedef {import('../d3d9/resources.js').Surface} Surface */
/** @typedef {import('../ddraw/objects.reference.fixture.js').Surface} DrawSurface */
/** @typedef {NonNullable<Parameters<Volume['GetVolumeLevel']>[1]['volume']>} Slice */

const HIGH = 2 ** 32;
const ALL = 0xffffffff;
const NEED = 0x40000000;
const ARG = 5;
const OUT = 261;
const MORE = 517;
const PAL = 1029;
const DATA = 4099;
const TEMP = 16389;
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

    /** @param {number} id @param {number} slot */
    nine(id, slot, a = 0, b = 0, c = 0, at = ARG, ready = ALL, tail = OUT){
        return this.w.state9(this.h, id, slot, a, b, c, 0, 0,
            ...this.span(at, ready), ...this.span(tail)) >>> 0;
    }

    /** @param {number} id @param {number} slot */
    eight(id, slot, a = 0, b = 0, c = 0, at = ARG, ready = ALL){
        return this.w.state8(this.h, id, slot, a, b, c, 0, 0, 0,
            ...this.span(at, ready), ...this.span(OUT)) >>> 0;
    }

    /** @param {number} id @param {number} slot @param {number} at
     * @param {number} width @param {number} height @param {number} format */
    make(id, slot, at, width, height, format, pool = 2, usage = 0, depth = 1){
        const create = (size = ALL)=>this.w.make_resource(this.h, id, slot, width, height,
            depth, 1, usage, format, pool, 0, ...this.span(at, size), ...this.span(OUT), size);
        const need = create(0) >>> 0;
        assert.ok(need > NEED && need < NEED * 2);
        this.refuse(need, ()=>create(need - NEED - 1));
        assert.equal(create(need - NEED), 0);
        return this.word();
    }
}

/** @param {Machine} m @param {number} id @param {Device8 | Device9} js
 * @param {boolean} eight */
function palettes(m, id, js, eight){
    const key = 0xf0000012;
    const set = (size = 1024)=>eight ? m.eight(id, 66, key, 0, 0, PAL, size)
        : m.nine(id, 71, key, 0, 0, PAL, size);
    for (let k = 0; k < 10; k++)
    {
        const bytes = m.ram.subarray(PAL, PAL + 1024);
        for (let i = 0; i < bytes.length; i++)
        {
            bytes[i] = i % 4 === 3 ? 255 : m.pick() >>> 24;
        }
        if (k === 0)
        {
            m.refuse(NEED + 1024, ()=>set(1023));
        }
        if (k % 3 === 1)
        {
            bytes[1023] = 254;
        }
        const hr = js.SetPaletteEntries(key, bytes);
        assert.equal(hr, k % 3 === 1 ? INVALID : 0);
        assert.equal(set(), hr);
        bytes.fill(0);
        /** @type {{ entries?: Uint8Array }} */
        const out = {};
        assert.equal(eight ? m.eight(id, 67, key, 0, 0, PAL)
            : m.nine(id, 72, key, 0, 0, PAL), js.GetPaletteEntries(key, out));
        assert.deepEqual(bytes, out.entries);
    }
    assert.equal(eight ? m.eight(id, 68, key) : m.nine(id, 73, key),
        js.SetCurrentTexturePalette(key));
}

/** @param {Machine} m @param {number} id @param {Device8} js */
function blocks(m, id, js){
    const { h, w, ram } = m;
    const a = m.make(id, 27, DATA, 8, 8, F.DXT1);
    const b = m.make(id, 27, DATA + 128, 8, 8, F.DXT1);
    /** @type {{ surface?: Surface }} */
    const first = {};
    /** @type {{ surface?: Surface }} */
    const last = {};
    assert.equal(js.CreateImageSurface(8, 8, F.DXT1, first), 0);
    assert.equal(js.CreateImageSurface(8, 8, F.DXT1, last), 0);
    assert.ok(first.surface && last.surface);
    const src = ram.subarray(DATA, DATA + 32);
    const dst = ram.subarray(DATA + 128, DATA + 160);
    const copy = (n = 0, read = 32, write = 32, count = 1, target = b)=>
        w.copy_blocks8(h, id, a, 0, 0, target, 0, 0, count, ...m.span(ARG, n),
            ...m.span(MORE), read, write);
    for (let k = 0; k < 40; k++)
    {
        for (let j = 0; j < src.length; j++)
        {
            src[j] = m.pick() >>> 24;
        }
        const from = m.pick() >>> 30;
        const to = m.pick() >>> 30;
        const x = (from & 1) * 4;
        const y = (from >> 1) * 4;
        m.put(ARG, [x, y, x + 4, y + 4]);
        m.put(MORE, [(to & 1) * 4, (to >> 1) * 4]);
        if (k === 0)
        {
            m.refuse(NEED + 16, ()=>copy(15));
            m.refuse(NEED + 32, ()=>copy(16, 31));
            m.refuse(NEED + 32, ()=>copy(16, 32, 31));
            m.put(ARG + 16, [1, 0, 4, 4]);
            m.put(MORE + 8, [0, 0]);
            m.refuse(INVALID, ()=>copy(32, 32, 32, 2));
        }
        const expected = dst.slice();
        expected.set(src.subarray(from * 8, from * 8 + 8), to * 8);
        const rect = { left: x, top: y, right: x + 4, bottom: y + 4 };
        const point = { x: (to & 1) * 4, y: (to >> 1) * 4 };
        const hr = js.CopyRects(first.surface, [rect], 1, last.surface, [point]);
        assert.equal(hr, 0);
        assert.equal(copy(16), hr);
        assert.deepEqual(dst, expected);
        const before = src.slice();
        assert.equal(copy(16, 32, 32, 1, a), 0);
        before.copyWithin(to * 8, from * 8, from * 8 + 8);
        assert.deepEqual(src, before);
    }
    assert.equal(copy(0, 32, 32, 0), 0);
    assert.deepEqual(src, dst);
    assert.equal(ram[DATA + 160], 0xa5);
    assert.equal(ram[DATA + 32], 0xa5);
    assert.equal(m.env.engine.object(id, a, 2), 0);
    assert.equal(m.env.engine.object(id, b, 2), 0);
}

/** @param {Machine} m @param {number} id @param {Device8 | Device9} js
 * @param {Uint8Array} memory @param {boolean} eight */
function vertices(m, id, js, memory, eight){
    const { h, w, ram } = m;
    const number = m.make(id, eight ? 23 : 26, DATA + 1024, 256, 1, 68);
    /** @type {{ buffer?: BufferObject }} */
    const made = {};
    assert.equal(js.CreateVertexBuffer(256, 0, 68, 2, made), 0);
    const buffer = made.buffer;
    assert.ok(buffer);
    assert.equal(eight ? m.eight(id, 50, 137) : m.nine(id, 57, 137), js.SetRenderState(137, 0));
    if ('SetFVF' in js)
    {
        assert.equal(m.nine(id, 89, 66), js.SetFVF(66));
        assert.equal(m.env.engine.device(id, 100, 0, number, 4, 16),
            js.SetStreamSource(0, buffer, 4, 16));
    }
    else
    {
        assert.equal(m.eight(id, 76, 66), js.SetVertexShader(66));
        assert.equal(m.eight(id, 83, 0, number, 16), js.SetStreamSource(0, buffer, 16));
    }
    const data = ram.subarray(DATA + 1024, DATA + 1280);
    const ref = memory.subarray(buffer.base, buffer.base + data.length);
    const view = new DataView(data.buffer, data.byteOffset, data.length);
    const process = (size = 80, start = 0, scratch = TEMP, read = 256, write = 256)=>
        w.process_vertices(h, id, start, 1, 4, number, 0, 0, read, write,
            ...m.span(scratch, size));
    const drawState = m.table.slice();
    ram.fill(0xd3, TEMP - 1, TEMP + 81);
    for (let turn = 0; turn < 24; turn++)
    {
        data.fill(0x71);
        const start = turn % 3;
        for (let i = 0; i < 6; i++)
        {
            const offset = (eight ? 0 : 4) + i * 16;
            for (let axis = 0; axis < 3; axis++)
            {
                view.setFloat32(offset + axis * 4, (m.pick() >>> 18) / 8192 - 1, true);
            }
            view.setUint32(offset + 12, m.pick(), true);
        }
        ref.set(data);
        if (!turn)
        {
            m.refuse(NEED + 256, ()=>process(80, 0, TEMP, 255));
            m.refuse(NEED + 256, ()=>process(80, 0, TEMP, 256, 255));
            m.refuse(NEED + 80, ()=>process(79));
            m.refuse(INVALID, ()=>process(80, 0, DATA + 1025));
        }
        /** @type {number} */
        const hr = 'SetFVF' in js ? js.ProcessVertices(start, 1, 4, buffer, null, 0)
            : js.ProcessVertices(start, 1, 4, buffer, 0);
        assert.equal(hr, 0);
        assert.equal(process(80, start), hr);
        assert.deepEqual(data, ref);
        assert.equal(ram[TEMP - 1], 0xd3);
        assert.equal(ram[TEMP + 80], 0xd3);
    }
    assert.deepEqual(m.table, drawState);
    assert.equal(eight ? m.eight(id, 83) : m.nine(id, 100), 0);
    assert.equal(m.env.engine.object(id, number, 2), 0);
}

/** @param {Machine} m @param {number} id @param {Device9} js */
function cubeUnlock(m, id, js){
    const { h, w } = m;
    const n = m.make(id, 25, DATA, 8, 8, F.DXT3, 0, 0x200);
    /** @type {{ texture?: Flat }} */
    const made = {};
    assert.equal(js.CreateCubeTexture(8, 1, 0x200, F.DXT3, 0, made), 0);
    const cube = made.texture;
    assert.ok(cube);
    let notices = 0;
    cube.watchUnlocks((place, flags, rect)=>{
        assert.equal(place, 4);
        assert.equal(flags, 0);
        assert.equal(rect, null);
        notices++;
    });
    const unlock = ()=>m.env.engine.payload(id, n, 20, 4);
    const inspect = ()=>w.dirty8(h, id, n, 4, 0, 0, ...m.span(OUT));
    const query = ()=>w.upload89(h, id, n, 0, 0, 0, ...m.span(OUT));
    assert.equal(w.dirty8(h, id, n, 4, 0, 3, ...NONE), 0);
    assert.equal(unlock(), cube.UnlockCubeRect(4, 0));
    assert.equal(notices, 1);
    assert.equal(inspect(), 0);
    assert.equal(m.word(), 1);
    assert.equal(m.word(OUT + 8), 2);
    assert.equal(query(), 0);
    const revision = m.word();
    m.refuse(cube.UnlockCubeRect(4, 0), unlock);
    assert.equal(notices, 2);
    assert.equal(w.upload89(h, id, n, 1, revision, 384, ...m.span(TEMP)), 0);
    assert.equal(inspect(), 0);
    assert.equal(m.word(), 0);
    assert.equal(unlock(), cube.UnlockCubeRect(4, 0));
    assert.equal(notices, 3);
    assert.equal(query(), 0);
    assert.notEqual(m.word(), revision);
    m.refuse(INVALID, ()=>w.upload89(h, id, n, 1, revision, 384, ...m.span(TEMP)));
    assert.equal(m.env.engine.object(id, n, 2), cube.release());
}

/** @param {Machine} m @param {number} id @param {Device8 | Device9} js
 * @param {Uint8Array} memory */
function images(m, id, js, memory){
    const { h, w, ram } = m;
    const eight = !('SetFVF' in js);
    const usage = eight ? 0 : 0x400;
    const slot = eight ? 16 : 19;
    const texture = m.make(id, eight ? 20 : 23, DATA, 8, 8, 21, 1, usage);
    const volume = m.make(id, eight ? 21 : 24, DATA + 512, 4, 4, 21, 2, 0, 4);
    /** @type {{ texture?: Flat }} */
    const flat = {};
    /** @type {{ texture?: Volume }} */
    const box = {};
    assert.equal(js.CreateTexture(8, 8, 1, usage, 21, 1, flat), 0);
    assert.equal(js.CreateVolumeTexture(4, 4, 4, 1, 0, 21, 2, box), 0);
    assert.ok(flat.texture && box.texture);
    /** @type {{ volume?: Slice, surface?: Surface }} */
    const level = {};
    assert.equal(flat.texture.GetSurfaceLevel(0, level), 0);
    assert.equal(box.texture.GetVolumeLevel(0, level), 0);
    assert.ok(level.volume && level.surface);
    const query = ()=>w.upload89(h, id, texture, 0, 0, 0, ...m.span(OUT));
    assert.equal(query(), 0);
    const stale = m.word();
    const ptr = m.env.hi ? 8 : 4;
    for (let k = 0; k < 18; k++)
    {
        const isBox = k % 2 !== 0;
        const n = isBox ? volume : texture;
        const x = m.pick() >>> 31;
        const y = m.pick() >>> 31;
        const area = { left: x, top: y, right: x + 2, bottom: y + 2, front: 1, back: 3 };
        m.put(ARG, [x, y, x + 2, y + 2, 1, 3]);
        ram.fill(0x71, OUT, OUT + 20);
        const size = ptr + (isBox ? 8 : ptr);
        const lock = (ready = size, resident = 256)=>w.payload(h, id, n, slot, 0, 0, 0,
            ...m.span(OUT, ready), ...m.span(ARG, 24), resident, 0, 0);
        if (k < 2)
        {
            m.refuse(NEED + size, ()=>lock(size - 1));
            m.refuse(NEED + 256, ()=>lock(size, 255));
        }
        const held = { Pitch: 0, RowPitch: 0, SlicePitch: 0, pBits: 0 };
        /** @type {number | Promise<number>} */
        const hr = isBox ? box.texture.LockBox(0, held, area, 0)
            : flat.texture.LockRect(0, held, area, 0);
        assert.equal(hr, 0);
        assert.equal(lock(), hr);
        const expected = new Uint8Array(20).fill(0x71);
        const view = new DataView(expected.buffer);
        view.setUint32(0, isBox ? held.RowPitch : held.Pitch, true);
        if (isBox)
        {
            view.setUint32(4, held.SlicePitch, true);
        }
        const offset = (isBox ? 512 + 64 + y * 16 : y * 32) + x * 4;
        /** @type {number} */
        const start = isBox ? level.volume.base : level.surface.base;
        /** @type {number} */
        const expectedOffset = held.pBits - start;
        assert.equal(expectedOffset + (isBox ? 512 : 0), offset);
        const [low, high] = m.span(DATA + offset);
        view.setUint32(isBox ? 8 : ptr, low, true);
        if (ptr === 8)
        {
            view.setUint32(12, high, true);
        }
        assert.deepEqual(ram.subarray(OUT, OUT + 20), expected);
        ram[DATA + offset] = memory[held.pBits] = k + 1;
        const begin = DATA + (isBox ? 512 : 0);
        assert.deepEqual(ram.subarray(begin, begin + 256), memory.subarray(start, start + 256));
        /** @type {number} */
        const unlock = isBox ? box.texture.UnlockBox(0) : flat.texture.UnlockRect(0);
        assert.equal(m.env.engine.payload(id, n, slot + 1), unlock);
    }
    const retry = (revision = stale, at = DATA)=>w.lock89(h, id, texture, 0, 0, 0, 1, 0,
        revision, ...m.span(at, 256), ...m.span(OUT), ...NONE);
    m.refuse(INVALID, retry);
    assert.equal(query(), 0);
    const latest = m.word();
    m.refuse(INVALID, ()=>retry(latest, DATA + 1));
    assert.equal(retry(latest), 0);
    assert.equal(m.word(), 32);
    assert.equal(m.env.engine.payload(id, texture, slot + 1), 0);
    if (!('SetFVF' in js))
    {
        assert.equal(query(), 0);
        const before = m.word();
        assert.equal(w.upload89(h, id, texture, 9, before, 256, ...m.span(TEMP)), 0);
        const pixels = ram.slice(DATA, DATA + 256);
        assert.equal(w.profile9(h, id, 8, 8, 60, 16, 256 << 20), 0);
        m.refuse(js.ResourceManagerDiscardBytes(), ()=>m.eight(id, 5, ALL));
        assert.equal(w.profile9(h, id, 8, 8, 60, 0, 256 << 20), 0);
        assert.equal(m.eight(id, 5, ALL), js.ResourceManagerDiscardBytes());
        assert.equal(query(), 0);
        assert.notEqual(m.word(), before);
        assert.equal(m.word(OUT + 4), before);
        m.refuse(INVALID, ()=>w.upload89(h, id, texture, 9, before, 256, ...m.span(TEMP)));
        assert.equal(w.dirty8(h, id, texture, 0, 0, 0, ...m.span(OUT)), 0);
        assert.equal(m.word(OUT + 8), 2);
        assert.deepEqual(ram.subarray(DATA, DATA + 256), pixels);
        assert.equal(m.env.engine.object(id, texture, 2), 0);
        assert.equal(m.env.engine.object(id, volume, 2), 0);
        return 0;
    }
    const upload = (rev = stale, ready = 4096, op = 16, read = 256)=>
        w.upload89(h, id, texture, op, rev, read, ...m.span(TEMP, ready));
    m.refuse(INVALID, ()=>upload());
    assert.equal(query(), 0);
    const revision = m.word();
    const bytes = w.upload89(h, id, texture, 16, revision, 256, ...NONE) - NEED;
    assert.ok(bytes > 256 && bytes < 4096);
    m.refuse(NEED + bytes, ()=>upload(revision, bytes - 1));
    m.refuse(NEED + 256, ()=>upload(revision, bytes, 16, 255));
    assert.equal(upload(revision, bytes), 0);
    assert.equal(m.word(TEMP + 24 + 13 * 4), 4);
    assert.deepEqual(ram.subarray(TEMP + bytes - 256, TEMP + bytes),
        ram.subarray(DATA, DATA + 256));
    assert.equal(query(), 0);
    assert.equal(m.word(OUT + 4), revision);
    assert.equal(m.nine(id, 5), js.EvictManagedResources());
    m.refuse(INVALID, ()=>upload(revision, bytes, 9));
    assert.equal(query(), 0);
    assert.notEqual(m.word(), revision);
    assert.equal(upload(m.word(), bytes, 9), 0);
    assert.equal(m.env.engine.device(id, 65, 0, texture), 0);
    assert.equal(m.env.engine.object(id, texture, 2), 0);
    assert.equal(m.env.engine.object(id, volume, 2), 0);
    return texture;
}

/** @param {Machine} m @param {number} id @param {Device8 | Device9} js */
function record(m, id, js, texture = 0){
    const { h, w, ram } = m;
    const eight = !('SetFVF' in js);
    const data = ram.subarray(MORE, MORE + 48);
    for (let i = 0; i < data.length; i++)
    {
        data[i] = m.pick() >>> 24;
    }
    const draw = (ready = 180000, length = 48, at = RECORD)=>w.record89(h, id,
        eight ? 72 : 83, 4, 1, 0, 0, 0, 0, 16, 0, 1, ...m.span(MORE, length), ...NONE, ALL,
        ...m.span(at, ready));
    if (eight)
    {
        m.refuse(js.DrawPrimitiveUP(4, 1, data, 16), draw);
        assert.equal(m.eight(id, 34), js.BeginScene());
    }
    const need = draw(0) >>> 0;
    assert.ok(need > NEED + 1024 && need < NEED + 180000);
    m.refuse(need, ()=>draw(need - NEED - 1));
    m.refuse(NEED + 48, ()=>draw(180000, 47));
    m.refuse(INVALID, ()=>draw(180000, 48, MORE + 1));
    const hr = js.DrawPrimitiveUP(4, 1, data, 16);
    assert.equal(hr, 0);
    assert.equal(draw(), hr);
    const length = m.word(RECORD + 4);
    assert.equal(length, need - NEED);
    const fixed = m.word(RECORD + 84);
    const at = RECORD + fixed;
    assert.deepEqual(ram.subarray(at, at + 48), data);
    assert.deepEqual(ram.subarray(at - 1024, at), ram.subarray(PAL, PAL + 1024));
    let found = eight;
    let cursor = at + 48;
    for (let k = 0; k < m.word(RECORD + 80); k++)
    {
        const size = m.word(cursor);
        if (m.word(cursor + 4) === texture)
        {
            const where = RECORD + m.word(cursor + 60);
            assert.equal(where, cursor + size - 256);
            assert.deepEqual(ram.subarray(where, where + 256), ram.subarray(DATA, DATA + 256));
            found = true;
        }
        cursor += size;
    }
    assert.ok(found);
    assert.equal(cursor, RECORD + length);
    const before = ram.slice(RECORD, cursor);
    data.fill(0);
    ram.fill(0xff, PAL, PAL + 1024);
    if (eight)
    {
        assert.equal(m.eight(id, 35), js.EndScene());
        assert.equal(m.eight(id, 66, 0xf0000012, 0, 0, PAL), 0);
    }
    else
    {
        assert.equal(m.nine(id, 71, 0xf0000012, 0, 0, PAL), 0);
        assert.equal(m.env.engine.device(id, 65), 0);
        assert.equal(m.env.engine.counts(id, texture, m.env.lo, m.env.hi), INVALID);
    }
    ram.fill(0xcc, DATA, DATA + 256);
    assert.deepEqual(ram.subarray(RECORD, cursor), before);
}

/** @param {Machine} m @param {number} id */
function navigation(m, id){
    const { h, w, ram } = m;
    const tail = m.env.hi ? 10 : 8;
    const bytes = (tail + 6) * 4;
    ram.fill(0x71, ARG, ARG + 72);
    m.put(ARG, [0, 0, 22, 2, 0, 0, 1]);
    m.put(ARG + (tail === 10 ? 32 : 28), tail === 10 ? [0x10088, 0] : [0x10088]);
    m.put(ARG + tail * 4, [1, 0, 75, 1, 0, 1]);
    const create = (ready = bytes)=>m.nine(id, 13, 8, 8, 0, ARG, ready);
    m.refuse(NEED + bytes, ()=>create(bytes - 1));
    assert.equal(create(), 0);
    const chain = m.word();
    assert.ok(chain);
    const call = (slot = 9, index = 0, ready = ALL)=>w.chain9(h, id, chain, slot, index,
        ...m.span(MORE, ready), ...NONE);
    ram.fill(0x71, MORE, MORE + 72);
    m.refuse(NEED + bytes, ()=>call(9, 0, bytes - 1));
    assert.equal(call(), 0);
    assert.deepEqual(ram.subarray(MORE, MORE + 72), ram.subarray(ARG, ARG + 72));
    m.refuse(INVALID, ()=>call(5, 2));
    assert.equal(call(5, 1), 0);
    const back = m.word(MORE);
    const attach = (n = 256)=>w.backing9(h, id, back, ...m.span(DATA + 2048, n), n);
    m.refuse(NEED + 256, ()=>attach(255));
    assert.equal(attach(), 0);
    const parent = ()=>w.payload(h, id, back, 11, 0, 0, 0, ...m.span(OUT), ...NONE, 0, 0, 0);
    assert.equal(parent(), 0);
    assert.equal(m.word(), chain);
    assert.equal(call(2), 1);
    assert.equal(call(2), 0);
    m.refuse(INVALID, ()=>call(5));
    assert.equal(parent(), 0);
    assert.equal(m.word(), id);
    m.env.engine.device(id, 2);
    assert.equal(m.env.engine.object(id, back, 2), 0);
    assert.equal(w.root89(h, 321, 0, 9), 0);
    assert.equal(w.root89(h, 321, 3, id), 0);
    assert.equal(w.root89(h, 321, 2, 0), 1);
    m.refuse(NEED + 4, ()=>m.nine(id, 6, 0, 0, 0, OUT, 3));
    assert.equal(m.nine(id, 6, 0, 0, 0, OUT), 0);
    assert.equal(m.word(), 321);
    assert.equal(w.root89(h, 321, 2, 0), 1);
}

/** @param {Machine} m @param {number} id @param {Device9} js @param {Uint8Array} memory */
function moves(m, id, js, memory){
    const { w, h, ram } = m;
    const at = DATA + 3000;
    const one = m.make(id, 36, at, 8, 8, 21, 0);
    const two = m.make(id, 36, at + 256, 8, 8, 23, 0);
    /** @type {{ surface?: Surface }} */
    const a = {};
    /** @type {{ surface?: Surface }} */
    const b = {};
    assert.equal(js.CreateOffscreenPlainSurface(8, 8, 21, 0, a), 0);
    assert.equal(js.CreateOffscreenPlainSurface(8, 8, 23, 0, b), 0);
    assert.ok(a.surface && b.surface);
    const data = ram.subarray(at, at + 256);
    for (let k = 0; k < data.length; k++)
    {
        data[k] = m.pick() >>> 24;
    }
    memory.set(data, a.surface.base);
    const stretch = (dst = one, read = 256, write = 256, ready = 16)=>
        w.stretch9(h, id, one, 0, 0, dst, 0, 0, 0, ...m.span(ARG, ready), ...m.span(MORE),
            read, write, ...NONE);
    for (let k = 0; k < 30; k++)
    {
        const left = m.pick() >>> 30;
        const top = m.pick() >>> 30;
        const x = m.pick() >>> 30;
        const y = m.pick() >>> 30;
        const from = { left, top, right: left + 5, bottom: top + 5 };
        const into = { left: x, top: y, right: x + 5, bottom: y + 5 };
        m.put(ARG, [left, top, left + 5, top + 5]);
        m.put(MORE, [x, y, x + 5, y + 5]);
        if (k === 0)
        {
            m.refuse(NEED + 16, ()=>stretch(two, 256, 128, 15));
            m.refuse(NEED + 256, ()=>stretch(two, 255));
            m.refuse(NEED + 128, ()=>stretch(two, 256, 127));
        }
        const target = k % 2 ? a.surface : b.surface;
        const hr = js.StretchRect(a.surface, from, target, into, 0);
        assert.equal(hr, 0);
        assert.equal(stretch(k % 2 ? one : two), hr);
        assert.deepEqual(data, memory.subarray(a.surface.base, a.surface.base + 256));
        assert.deepEqual(ram.subarray(at + 256, at + 384),
            memory.subarray(b.surface.base, b.surface.base + 128));
    }
    assert.equal(m.env.engine.object(id, one, 2), 0);
    assert.equal(m.env.engine.object(id, two, 2), 0);
}

/** @param {Machine} m @param {number} id @param {boolean} eight */
function reset(m, id, eight){
    const { w, h, ram } = m;
    const tail = eight ? 7 : m.env.hi ? 10 : 8;
    const bytes = 4 * (tail + 6);
    const store = DATA + (eight ? 8000 : 10000);
    ram.fill(0x71, ARG, ARG + 72);
    m.put(ARG, eight ? [0, 0, 22, 0, 0, 1, 0x10090] : [0, 0, 22, 0, 0, 0, 1]);
    if (!eight)
    {
        m.put(ARG + (tail === 10 ? 32 : 28), tail === 10 ? [0x10090, 0] : [0x10090]);
    }
    m.put(ARG + tail * 4, [1, 1, 75, 1, 0, 1]);
    const old = ram.slice(ARG, ARG + 72);
    const resetWith = (resident = 512, ready = bytes, at = store)=>
        w.reset_storage89(h, id, 8, 8, 0, ...m.span(ARG, ready), ...m.span(at, resident));
    m.refuse(NEED + bytes, ()=>resetWith(512, bytes - 1));
    m.refuse(NEED + 512, ()=>resetWith(511));
    m.refuse(INVALID, ()=>resetWith(512, bytes, ARG + 1));
    ram.fill(0xde, store - 1, store + 513);
    assert.equal(resetWith(), 0);
    const view = new DataView(old.buffer);
    view.setUint32(12, 1, true);
    if (!eight)
    {
        view.setUint32(0, 8, true);
        view.setUint32(4, 8, true);
    }
    assert.deepEqual(ram.subarray(ARG, ARG + 72), old);
    assert.equal(ram[store - 1], 0xde);
    assert.equal(ram[store + 512], 0xde);
    assert.ok(ram.subarray(store, store + 512).every(byte=>byte === 0));
    const get = ()=>eight ? m.eight(id, 16, 0, 0, 0, OUT) : m.nine(id, 18, 0, 0, 0, OUT);
    assert.equal(get(), 0);
    const back = m.word();
    const ptr = m.env.hi ? 8 : 4;
    ram.fill(0x71, OUT, OUT + 24);
    const lock = (ready = ptr * 2)=>w.lock89(h, id, back, 0, 0, 0, 0, 0, 1,
        ...m.span(store, 256), ...m.span(OUT, ready), ...NONE);
    m.refuse(NEED + ptr * 2, ()=>lock(ptr * 2 - 1));
    assert.equal(lock(), 0);
    assert.equal(m.word(), 32);
    assert.equal(m.word(OUT + ptr), m.span(store)[0]);
    if (ptr === 8)
    {
        assert.equal(m.word(OUT + 4), 0x71717171);
        assert.equal(m.word(OUT + 12), m.span(store)[1]);
    }
    assert.equal(m.word(OUT + 2 * ptr), 0x71717171);
    ram[store] = 45;
    assert.equal(m.env.engine.payload(id, back, eight ? 10 : 14), 0);
    m.refuse(INVALID, lock);
    if (!eight)
    {
        const dc = (slot = 15, key = 987, ready = ptr)=>w.dc9(h, id, back, 0, 0, slot,
            key, 256, ...m.span(OUT, ready));
        m.refuse(NEED + ptr, ()=>dc(15, 987, ptr - 1));
        assert.equal(dc(), 0);
        assert.equal(m.word(), 987);
        m.refuse(INVALID, dc);
        m.refuse(INVALID, ()=>dc(16, 986));
        assert.equal(dc(16), 0);
    }
    m.put(MORE, [41, 42, 43, 44]);
    const property = (slot = 4, ready = 7)=>w.private89(h, id, back, 0, 0, 0, slot, 0, 7,
        ...m.span(MORE), ...m.span(TEMP, ready), ...m.span(OUT));
    const value = Uint8Array.of(7, 42, 13, 57, 98, 31, 99);
    ram.set(value, TEMP);
    m.refuse(NEED + 7, ()=>property(4, 6));
    assert.equal(property(), 0);
    ram.fill(0, TEMP, TEMP + 7);
    m.put(OUT, [7]);
    m.refuse(NEED + 7, ()=>property(5, 6));
    assert.equal(property(5), 0);
    assert.deepEqual(ram.subarray(TEMP, TEMP + 7), value);
    assert.equal(property(6), 0);
    m.refuse(0x88760866, ()=>property(5));
    const present = (ready = 180000)=>w.record89(h, id, eight ? 15 : 17,
        0, 0, 0, 0, 0, 0, 0, 0, 0, ...NONE, ...NONE, 256, ...m.span(RECORD, ready));
    const needed = present(0) >>> 0;
    assert.ok(needed > NEED && needed < NEED + 180000);
    m.refuse(needed, ()=>present(needed - NEED - 1));
    assert.equal(present(), 0);
    assert.equal(m.word(RECORD + 96), back);
    assert.equal(ram[RECORD + needed - NEED - 256], 45);
    const keep = ram.slice(RECORD, RECORD + needed - NEED);
    assert.equal(resetWith(512, bytes, store + 600) >>> 0, eight ? 0x88760868 : INVALID);
    assert.equal(ram[store], 45);
    assert.equal(m.env.engine.object(id, back, 2), 0);
    assert.equal(resetWith(512, bytes, store + 600), 0);
    assert.equal(get(), 0);
    const replacement = m.word();
    assert.notEqual(replacement, back);
    m.refuse(INVALID, lock);
    assert.equal(m.env.engine.object(id, replacement, 2), 0);
    ram.fill(0xab, store, store + 512);
    assert.deepEqual(ram.subarray(RECORD, RECORD + needed - NEED), keep);
}

/** @param {Machine} m @param {number} id @param {Device9} js */
function sharing(m, id, js){
    const { env, h, w } = m;
    assert.equal(env.engine.create(9, 0, 64, env.lo, env.hi, 8, 8), 0);
    const second = m.word(ARG);
    const texture = m.make(id, 23, DATA, 8, 8, 21, 0);
    /** @type {{ texture?: Flat }} */
    const made = {};
    assert.equal(js.CreateTexture(8, 8, 1, 0, 21, 0, made), 0);
    assert.ok(made.texture);
    const ptr = env.hi ? 8 : 4;
    const share = (ready = ptr)=>w.share9(h, id, texture, 0, ...m.span(OUT, ready));
    m.refuse(NEED + ptr, ()=>share(ptr - 1));
    assert.equal(share(), 0);
    const key = m.word();
    assert.equal(key, js.ShareResource(made.texture, 8, 8, 21));
    if (env.hi)
    {
        assert.equal(m.word(OUT + 4), 0);
    }
    const open = (ready = 256, width = 8, at = DATA + 512)=>w.open_share9(h, second,
        key, width, 8, 1, 0, 21, 0, ...m.span(at, ready), ...m.span(OUT));
    m.refuse(js.OpenSharedResource(key, 7, 8, 1, 0, 21, {}), ()=>open(256, 7));
    m.refuse(INVALID, ()=>open(256, 8, DATA));
    m.refuse(NEED + 256, ()=>open(255));
    /** @type {{ texture?: Flat }} */
    const other = {};
    assert.equal(open(), js.OpenSharedResource(key, 8, 8, 1, 0, 21, other));
    assert.ok(other.texture);
    const view = m.word();
    assert.notEqual(view, texture);
    assert.equal(env.engine.object(id, texture, 2), made.texture.release());
    assert.equal(open(256, 8, DATA), 0);
    const last = m.word();
    assert.equal(env.engine.object(second, view, 2), other.texture.release());
    assert.equal(env.engine.object(second, last, 2), 0);
    m.refuse(js.OpenSharedResource(key, 8, 8, 1, 0, 21, {}), open);
    assert.equal(env.engine.device(second, 2), 0);
}

/** @param {Machine} m @param {number} nine */
function joined(m, nine){
    const { h, w, ram } = m;
    const { native: d, head: q } = m.draw;
    const bad = dd.DDERR_INVALIDPARAMS;
    assert.equal(d.dd_root(q, 0, 0, 7, 13, 9, 0, ...m.span(OUT)), 0);
    const root = m.word();
    assert.equal(d.dd_root(q, root, 1, dd.DDSCL_NORMAL, 0, 0, 0, ...NONE), 0);
    const width = m.env.hi ? 8 : 4;
    const port = bufferPort(ram, width);
    const layout = SURFACE_DESC2.at(width);
    const model = createDirectDraw({
        version: 7, screenWidth: 13, screenHeight: 9, wide: width === 8,
        surfaceCountOf: (key, own)=>key === IID7 ? '7' : own,
    });
    model.setCooperativeLevel(0x10044, dd.DDSCL_NORMAL);
    const api = createDirect3D7(model, deviceRooms());
    /** @param {number} at @param {boolean} indexed */
    function surface(at, indexed){
        ram.fill(0, ARG, ARG + layout.SIZE);
        m.put(ARG, [layout.SIZE, 0x1007, 8, 8]);
        const target = dd.DDSCAPS_3DDEVICE | dd.DDSCAPS_OFFSCREENPLAIN;
        m.put(ARG + layout.dwCaps, [indexed ? dd.DDSCAPS_TEXTURE : target]);
        m.put(ARG + layout.ddpfPixelFormat, indexed ? [32, 0x60, 0, 8, 0, 0, 0, 0]
            : [32, 64, 0, 32, 0xff0000, 0xff00, 0xff, 0]);
        const size = indexed ? 64 : 256;
        const make = (ready = size)=>d.dd_create(q, root, 4, 0, 0, ...m.span(ARG),
            ...m.span(at, ready), ...m.span(OUT));
        m.refuse(NEED + size, ()=>make(size - 1));
        const ref = model.createSurface(readSurfaceDesc(port, ARG, layout), { version: 4 });
        assert.equal(make(), ref.hr);
        assert.ok(ref.surface);
        // cold: pair the two surface identities for the reference-count comparisons.
        return { id: m.word(), js: ref.surface };
    }
    const source = DATA + 4608;
    const dest = source + 512;
    const { id: target, js: rt } = surface(DATA + 4096, false);
    const { id: a, js: texture } = surface(source, true);
    const { id: b, js: copy } = surface(dest, true);
    assert.equal(d.dd_ref(q, target, 1, 7), rt.addRef(IID7));
    assert.equal(d.dd_ref(q, a, 1, 7), texture.addRef(IID7));
    /** @param {number} n */
    function attach(n){
        ram.fill(0, PAL, PAL + 1024);
        assert.equal(d.dd_palette(q, root, 0, 72, 256, 7, 0, ...m.span(PAL),
            ...m.span(OUT)), 0);
        const pal = m.word();
        assert.equal(d.dd_surface(q, n, 5, pal, 0, 0, 0, ...NONE), 0);
        assert.equal(d.dd_ref(q, pal, 2, 0), 1);
        return pal;
    }
    const from = attach(a);
    const to = attach(b);
    m.put(ARG, [0x84e63de0, 0x11cf46aa, 0x00006f81, 0x6e1520c0]);
    function device(){
        const made = api.createDevice(DEVICE_IDS.HAL, rt);
        assert.equal(made.hr, 0);
        assert.equal(w.create7(h, 7, target, ...m.span(ARG), ...m.span(OUT)), made.hr);
        const id = m.word();
        assert.equal(w.state7(h, id, 35, 0, a, 0, ...NONE), made.device.SetTexture(0, texture));
        // cold: keep the reference device beside its engine ID for this fixture.
        return { id, js: made.device };
    }
    const { id: first, js: one } = device();
    const { id: second, js: two } = device();
    assert.equal(w.state7(h, second, 35, 1, a, 0, ...NONE), two.SetTexture(1, texture));
    /** @param {number} slot @param {number} number @param {DrawSurface} ref */
    function getter(slot, number, ref){
        const get = (ready = 4)=>w.state7(h, first, slot, 0, 0, 0, ...m.span(OUT, ready));
        m.refuse(NEED + 4, ()=>get(3));
        /** @type {{ surface?: DrawSurface }} */
        const out = {};
        const hr = slot === 9 ? one.GetRenderTarget(out) : one.GetTexture(0, out);
        assert.equal(get(), hr);
        assert.equal(m.word(), number);
        assert.equal(out.surface, ref);
        ref.handedAs(IID7);
        assert.equal(d.dd_ref(q, number, 4, 0), ref.refCount);
        const left = ref.release(IID7);
        assert.equal(left, 1);
        assert.equal(w.surface7(h, number, 2, 0, 0, 0, 0, 0, ...NONE), left);
        assert.equal(d.dd_ref(q, number, 0, 7), 1);
        assert.equal(d.dd_ref(q, number, 0, 4), ref.refCount - 1);
    }
    getter(9, target, rt);
    getter(34, a, texture);
    assert.equal(w.state7(h, second, 35, 1, 0, 0, ...NONE), two.SetTexture(1, null));
    ram.fill(0, ARG, ARG + layout.SIZE);
    m.put(ARG, [layout.SIZE, 0x47, 8, 8, 0, 0, 32]);
    m.put(ARG + layout.dwCaps, [dd.DDSCAPS_ZBUFFER]);
    assert.equal(d.dd_create(q, root, 4, 0, 0, ...m.span(ARG),
        ...m.span(dest + 1024, 256), ...m.span(OUT)), 0);
    const depth = m.word();
    const clear = (id = first)=>w.clear7(h, id, 0, 2, 0, 0x3f800000, 0,
        ...NONE, ...m.span(TEMP));
    m.refuse(bad, clear);
    assert.equal(d.dd_surface(q, target, 1, depth, 7, 4, 0, ...NONE), 0);
    assert.equal(d.dd_ref(q, depth, 2, 0), 1);
    assert.equal(clear(), 0);
    assert.equal(m.word(TEMP), target);
    assert.equal(clear(second), 0);
    assert.equal(d.dd_surface(q, target, 2, depth, 7, 0, 0, ...NONE), 0);
    m.refuse(bad, ()=>clear(second));
    m.refuse(bad, ()=>d.dd_ref(q, depth, 4, 0));
    assert.equal(d.dd_ref(q, a, 2, 0), texture.release());
    assert.equal(d.dd_ref(q, target, 2, 0), rt.release());
    getter(34, a, texture);
    getter(9, target, rt);
    assert.equal(d.dd_ref(q, a, 2, 7), texture.release(IID7));
    assert.equal(d.dd_ref(q, target, 2, 7), rt.release(IID7));
    assert.equal(d.dd_ref(q, a, 4, 0), 2);
    m.refuse(2, ()=>d.dd_ref(q, a, 2, 4));
    m.refuse(0, ()=>d.dd_ref(q, a, 3, 7));
    assert.equal(w.state7(h, second, 7, 0, 0, 0, ...m.span(OUT)), 0);
    assert.equal(m.word(), root);
    d.dd_ref(q, root, 2, 7);
    assert.equal(w.state7(h, first, 34, 0, 0, 0, ...m.span(OUT)), 0);
    assert.equal(m.word(), a);
    assert.equal(w.surface7(h, a, 2, 0, 0, 0, 0, 0, ...NONE), 0);
    assert.equal(d.dd_ref(q, a, 4, 0), texture.refCount);
    assert.equal(d.dd_surface(q, a, 9, 8, 1, 3, 3, ...NONE), 0);
    assert.equal(w.colour_key7(h, a, 0, 0, 0, 0, ...m.span(OUT)), 0);
    assert.equal(m.word(OUT + 4), 3);
    assert.equal(w.colour_key7(h, a, 1, 1, 7, 7, ...NONE), 0);
    assert.equal(d.dd_surface(q, a, 10, 8, 0, 0, 0, ...m.span(OUT)), 0);
    assert.equal(m.word(), 7);
    m.refuse(INVALID, ()=>m.nine(nine, 74, 0, 0, 0, source));
    const probe = ()=>w.image_record7(h, first, a, 0, ...NONE, ...m.span(TEMP, 96));
    assert.equal(probe(), 0);
    const epoch = m.word(TEMP + 4);
    assert.equal(m.word(TEMP + 64), from);
    const capture = (bytes = 1184, resident = 64, at = source)=>
        w.image_record7(h, second, a, epoch, ...m.span(at, resident), ...m.span(TEMP, bytes));
    m.refuse(bad, ()=>capture(1184, 64, source + 1));
    m.refuse(NEED + 1184, ()=>capture(1183));
    m.refuse(NEED + 64, ()=>capture(1184, 63));
    for (let turn = 0; turn < 8; turn++)
    {
        const colour = m.pick() & 0xffffff;
        m.put(PAL, [colour]);
        assert.equal(d.dd_palette(q, from, 1, 3, 1, 0, 0, ...m.span(PAL), ...NONE), 0);
        ram.fill(turn + 3, source, source + 64);
        assert.equal(capture(), 0);
        assert.equal(m.word(TEMP + 108), colour);
        assert.deepEqual(ram.subarray(TEMP + 1120, TEMP + 1184),
            ram.subarray(source, source + 64));
        assert.equal(w.image_record7(h, second, b, 0, ...NONE, ...m.span(MORE)), 0);
        m.put(MORE, [b, m.word(MORE + 4), ...m.span(dest, 64)]);
        m.put(ARG, [a, epoch, ...m.span(source, 64)]);
        const load = (ready = 20)=>w.load_granted7(h, first, b, a, 0, ...NONE, ...NONE,
            ...m.span(ARG, ready), ...m.span(MORE));
        if (!turn)
        {
            m.refuse(NEED + 20, ()=>load(19));
            m.put(MORE + 16, [63]);
            m.refuse(NEED + 64, load);
            m.put(MORE + 16, [64]);
        }
        assert.equal(load(), 0);
        assert.equal(d.dd_palette(q, to, 2, 3, 1, 0, 0, ...m.span(OUT), ...NONE), 0);
        assert.equal(m.word(), colour);
        assert.deepEqual(ram.subarray(dest, dest + 64), ram.subarray(source, source + 64));
    }
    assert.equal(d.dd_surface(q, b, 10, 8, 0, 0, 0, ...m.span(OUT)), 0);
    assert.equal(m.word(), 7);
    assert.equal(d.dd_surface(q, a, 23, 0, 0, 0, 0, ...NONE), 0);
    m.refuse(dd.DDERR_SURFACELOST, capture);
    m.refuse(dd.DDERR_SURFACELOST, ()=>w.load7(h, first, b, a, 0, ...NONE, ...NONE));
    assert.equal(d.dd_surface(q, a, 14, 0, 0, 0, 0, ...NONE), 0);
    m.refuse(bad, capture);
    assert.equal(probe(), 0);
    assert.notEqual(m.word(TEMP + 4), epoch);

    const data = dest + 512;
    const buffer = api.createVertexBuffer({ caps: 0, fvf: 2, numVertices: 3 }).buffer;
    assert.ok(buffer);
    const rootRefs = d.dd_ref(q, root, 4, 0);
    assert.equal(w.make_buffer7(h, first, 0, 0, 2, 3, ...m.span(data, 36), ...m.span(OUT)), 0);
    assert.equal(d.dd_ref(q, root, 4, 0), rootRefs + 1);
    const vb = m.word();
    const lock = (id = first)=>w.buffer7(h, id, vb, 3, 0, ...m.span(OUT), ...m.span(MORE));
    m.refuse(bad, ()=>d.dd_surface(q, a, 0, 0, 0, 0, 0, ...m.span(data)));
    assert.equal(lock(), 0);
    assert.equal(m.word(), m.span(data)[0]);
    ram[data] = 97;
    assert.equal(w.buffer7(h, second, vb, 4, 0, ...NONE, ...NONE), 0);
    const left = one.release();
    assert.equal(left, 0);
    assert.equal(w.state7(h, first, 2, 0, 0, 0, ...NONE), left);
    assert.equal(d.dd_ref(q, root, 4, 0), rootRefs);
    assert.equal(d.dd_ref(q, a, 0, 4), texture.refCount);
    assert.equal(d.dd_ref(q, target, 0, 4), rt.refCount);
    m.refuse(bad, lock);
    assert.equal(lock(second), 0);
    assert.equal(m.word(), m.span(data)[0]);
    assert.equal(m.word(MORE), 36);
    if (m.env.hi)
    {
        assert.equal(m.word(OUT + 4), m.span(data)[1]);
    }
    assert.equal(ram[data], 97);
    assert.equal(w.buffer7(h, second, vb, 4, 0, ...NONE, ...NONE), 0);
    const emit = (ready = 32000, grants = 40, bytes = 36, base = data)=>
        w.record7(h, second, 31, 4, vb, 0, 3, 0, 0, ...m.span(base, bytes), ...NONE,
            ...m.span(MORE, grants), ...m.span(RECORD, ready));
    const observe = (ready = 40)=>w.record7(h, second, 31, 4, vb, 0, 3, 0, 0,
        ...m.span(data, 36), ...NONE, ...NONE, ...m.span(MORE, ready));
    m.refuse(NEED + 40, ()=>observe(39));
    assert.equal(observe(), 0);
    assert.equal(m.word(MORE), target);
    assert.equal(m.word(MORE + 20), a);
    m.refuse(NEED + 40, ()=>emit(32000, 39));
    m.refuse(NEED + 36, ()=>emit(32000, 40, 35));
    m.refuse(bad, ()=>emit(32000, 40, 36, data + 1));
    m.put(MORE + 24, [epoch]);
    m.refuse(bad, emit);
    assert.equal(observe(), 0);
    const length = (emit(0) >>> 0) - NEED;
    assert.ok(length > 1200 && length < 32000);
    m.refuse(NEED + length, ()=>emit(length - 1));
    assert.equal(emit(length), 0);
    const end = RECORD + length;
    assert.deepEqual(ram.subarray(end - 36, end), ram.subarray(data, data + 36));
    assert.deepEqual(ram.subarray(end - 120, end - 56), ram.subarray(source, source + 64));
    const snapshot = ram.slice(RECORD, end);
    ram.fill(0, data, data + 36);
    ram.fill(0, source, source + 64);
    assert.equal(w.buffer7(h, second, vb, 2, 0, ...NONE, ...NONE), buffer.release());
    m.refuse(bad, ()=>lock(second));
    assert.equal(d.dd_ref(q, a, 4, 0), 1);
    assert.equal(w.state7(h, second, 35, 0, 0, 0, ...NONE), two.SetTexture(0, null));
    assert.equal(texture.destroyed, true);
    m.refuse(bad, ()=>d.dd_ref(q, a, 4, 0));
    m.refuse(bad, ()=>d.dd_ref(q, from, 4, 0));
    assert.equal(w.state7(h, second, 2, 0, 0, 0, ...NONE), two.release());
    assert.equal(rt.destroyed, true);
    m.refuse(bad, ()=>d.dd_ref(q, target, 4, 0));
    assert.equal(d.dd_ref(q, b, 2, 0), copy.release());
    const make = (ready = 36)=>w.make_root_buffer7(h, root, 0, 2, 3,
        ...m.span(data, ready), ...m.span(OUT));
    m.refuse(NEED + 36, ()=>make(35));
    assert.equal(make(), 0);
    const orphan = m.word();
    assert.notEqual(orphan, vb);
    assert.equal(d.dd_ref(q, root, 2, 0), 1);
    assert.equal(d.dd_ref(q, root, 2, 7), 1);
    const call = (slot = 3)=>w.buffer7(h, 0, orphan, slot, 0, ...m.span(OUT), ...m.span(MORE));
    assert.equal(call(), 0);
    assert.equal(m.word(), m.span(data)[0]);
    assert.equal(call(4), 0);
    assert.equal(call(2), 0);
    m.refuse(bad, call);
    m.refuse(bad, ()=>d.dd_ref(q, root, 4, 0));
    assert.deepEqual(ram.subarray(RECORD, end), snapshot);
}

for (const wide of [false, true])
{
    test(`D3D7/8/9 joined engine, memory${wide ? 64 : 32}`, async t=>{
        const env = await world(wide, { devices: 4, blocks: 4 }, 262144);
        const m = new Machine(env);
        t.after(()=>{
            m.draw.dispose();
            env.close();
        });
        const memory = new Uint8Array(1 << 20);
        const guest = portOver(memory);
        let next = 512;
        /** @param {number} size */
        function allocate(size){
            const base = next;
            next += size;
            assert.ok(next <= memory.length);
            return base;
        }
        const options = { swapEffect: 1, backBufferWidth: 8, backBufferHeight: 8,
            backBufferFormat: F.X8R8G8B8, windowed: true };
        /** @type {Out8} */
        const a = {};
        /** @type {Out9} */
        const b = {};
        const root8 = createDirect3D8({ ...deviceRooms(), guest, allocate });
        const root9 = createDirect3D9({ ...deviceRooms(), guest, allocate });
        assert.equal(root8.CreateDevice({ ...options }, a, 64), 0);
        assert.equal(root9.CreateDevice({ ...options }, b, 64), 0);
        assert.ok(a.device && b.device);
        m.put(ARG, [8, 8, 22, 1, 0, 1, 0, 1, 0, 75, 0, 0, 1]);
        assert.equal(m.w.create8(m.h, 0, 2, 0, 64, 8, 8, ...m.span(ARG), ...m.span(OUT)), 0);
        const eight = m.word();
        assert.equal(env.engine.create(9, 0, 64, env.lo, env.hi, 8, 8), 0);
        const nine = m.word(ARG);
        palettes(m, eight, a.device, true);
        blocks(m, eight, a.device);
        images(m, eight, a.device, memory);
        vertices(m, eight, a.device, memory, true);
        record(m, eight, a.device);
        palettes(m, nine, b.device, false);
        cubeUnlock(m, nine, b.device);
        vertices(m, nine, b.device, memory, false);
        record(m, nine, b.device, images(m, nine, b.device, memory));
        moves(m, nine, b.device, memory);
        navigation(m, nine);
        reset(m, eight, true);
        reset(m, nine, false);
        sharing(m, nine, b.device);
        joined(m, nine);
        assert.equal(env.engine.device(nine, 2), 0);
        assert.equal(m.w.root89(m.h, 321, 2, 0) >>> 0, INVALID);
        assert.equal(m.eight(eight, 2), 0);
    });
}
