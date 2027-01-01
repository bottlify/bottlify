/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guidBytes } from '../../../system/guid.js';
import { deviceRooms } from '../../cache/testing.fixture.js';
import { DEVICE_IDS, DDERR_INVALIDPARAMS } from '../d3d7/constants.js';
import { D3DERR_INVALIDCALL as INVALID } from '../d3d9/constants.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { createDirect3D9Seam } from '../seam/d3d9.js';
import { processAt } from '../seam/wide.fixture.js';
import { createD3DDevices } from './device.js';
import { world } from './memory.fixture.js';

/** @typedef {Awaited<ReturnType<typeof world>>} World */
/** @typedef {ReturnType<typeof createD3DDevices>} Engine */
/** @typedef {[number, number, number]} Span */
/** @typedef {ReturnType<typeof processAt>} GuestProcess */
const HIGH = 2 ** 32;
const NEED = 0x40000000;
const ALL = 0xffffffff;
const BASE = 0x90000000;
const ARG = 5;
const OUT = 197;
const DATA = 4096;
const GUARD = 0xa5;

class Guest {
    /** @param {World} env @param {Engine} engine */
    constructor(env, engine){
        this.frame = env.frame;
        this.engine = engine;
        this.h = engine.head;
        this.w = engine.native;
        this.view = new DataView(this.frame.buffer, this.frame.byteOffset, this.frame.length);
        this.arena = new Uint8Array(env.run.memory.buffer, this.h * 4, engine.bytes);
    }

    /** @param {number} offset @returns {Span} */
    span(offset, ready = ALL){
        const at = this.frame.byteOffset + offset;
        return [at >>> 0, Math.floor(at / HIGH), ready];
    }

    /** @param {number[]} words */
    put(words, at = ARG){
        words.forEach((v, i)=>this.view.setUint32(at + 4 * i, v, true));
    }

    word(at = OUT){
        return this.view.getUint32(at, true);
    }

    /** @param {number} hr @param {() => number} call */
    refuse(hr, call){
        const before = this.frame.slice();
        const state = this.arena.slice();
        for (let i = 0; i < 2; i++)
        {
            assert.equal(call() >>> 0, hr);
            assert.deepEqual(this.frame, before);
            assert.deepEqual(this.arena, state);
        }
    }

    /** @param {number[]} words @param {() => number} call */
    expect(words, call, hr = 0){
        const before = this.frame.slice();
        this.put(words);
        const expected = this.frame.slice();
        this.frame.set(before);
        assert.equal(call() >>> 0, hr);
        assert.deepEqual(this.frame, expected);
    }
}

/** @param {Guest} p @param {GuestProcess} box */
function creation(p, box){
    const { w, h, frame } = p;
    const { publisher, memory, allocate, base, far } = box;
    assert.equal(memory.guest.pointerSize, 4);
    const seam = createDirect3D9Seam({ publisher, memory, pointerSize: 4,
        screen: ()=>({ width: 800, height: 600, bitsPerPixel: 32, displayWidth: 800,
            displayHeight: 600 }), windowClientSize: ()=>({ width: 32, height: 24 }) });
    const root = seam.publishRoot(createDirect3D9({ ...deviceRooms(), allocate }));
    const focus = 0x10044;
    const params = [32, 24, 22, 1, 0, 0, 1, 0x10088, 1, 1, 75, 1, 0, 1];
    frame.fill(GUARD);
    p.put(params);
    far.set(frame);
    const create = (ready = 56)=>w.create9(h, 16, 0, 0, 2, focus, 64, 32, 24, 0,
        ...p.span(ARG, ready), 0, 0, 0, ...p.span(OUT, 4));
    p.refuse(NEED + 56, ()=>create(55));
    assert.equal(create(), box.call(root, 16, [0, 2, focus, 64, base + ARG, base + OUT]));
    const id = p.word();
    const device = memory.guest.ptr(base + OUT);
    assert.ok(id && device);
    assert.deepEqual(frame.subarray(0, OUT), far.subarray(0, OUT));
    /** @param {number} slot @param {number} ready */
    const state = (slot, ready)=>w.state9(h, id, slot, 0, 0, 0, 0, 0,
        ...p.span(ARG, ready), 0, 0, 0) >>> 0;
    p.refuse(INVALID, ()=>w.state9(h, id, 9, 0, 0, 0, 0, 0, 0, 0, 32, 0, 0, 0));
    for (const room of [16, 32])
    {
        frame.fill(GUARD);
        far.set(frame);
        p.refuse(NEED + 16, ()=>state(9, 15));
        assert.equal(state(9, room), box.call(device, 9, [base + ARG]));
        assert.deepEqual(frame, far.subarray(0, frame.length));
        assert.deepEqual([0, 4, 8, 12].map(i=>p.word(ARG + i)), [0, 2, focus, 64]);
        assert.ok(frame.subarray(ARG + 16).every(byte=>byte === GUARD));
    }

    params[0] = 47;
    params[7] = 0x100a4;
    params[9] = 0;
    frame.fill(GUARD);
    p.put(params);
    far.set(frame);
    p.refuse(NEED + 56, ()=>state(16, 55));
    assert.equal(state(16, 56), box.call(device, 16, [base + ARG]));
    assert.deepEqual(frame, far.subarray(0, frame.length));
    assert.equal(state(14, 4), box.call(device, 14, [0, base + ARG]));
    const chain = p.word(ARG);
    const ptr = memory.guest.ptr(base + ARG);
    frame.fill(GUARD);
    far.set(frame);
    const present = (ready = 56)=>w.chain9(h, id, chain, 9, 0, ...p.span(ARG, ready), 0, 0, 0);
    p.refuse(NEED + 56, ()=>present(55));
    assert.equal(present(), box.call(ptr, 9, [base + ARG]));
    assert.deepEqual(frame, far.subarray(0, frame.length));
    assert.equal(w.chain9(h, id, chain, 2, 0, 0, 0, 0, 0, 0, 0), box.call(ptr, 2, []));
    assert.equal(state(2, 0), box.call(device, 2, []));
    box.call(root, 2, []);
}

/** @param {Guest} p */
function fullscreen(p){
    const { frame, w, h } = p;
    frame.fill(GUARD);
    p.put([64, 48, 22, 1, 0, 0, 1, 0x10088, 0, 1, 75, 1, 0, 1]);
    p.put([24, 64, 48, 60, 22, 1], ARG + 56);
    const create = (offset = 56, room = 24)=>w.create9(h, 20, 1, 0, 2, 0x10044,
        0x40, 64, 48, 0, ...p.span(ARG, 56), ...p.span(ARG + offset, room), ...p.span(OUT));
    p.refuse(INVALID, ()=>create(55));
    p.refuse(NEED + 24, ()=>create(56, 23));
    assert.equal(create(), 0);
    const id = p.word();
    const reset = (ready = 56)=>w.state9(h, id, 132, 64, 48, 0, 0, 0,
        ...p.span(ARG, ready), ...p.span(ARG + 56, 24));
    const before = frame.slice();
    p.refuse(NEED + 56, ()=>reset(55));
    assert.equal(reset(), 0);
    assert.deepEqual(frame, before);
    assert.equal(p.engine.device(id, 2), 0);
}

/** @param {Guest} p */
function devices7(p){
    const { w, h, frame } = p;
    assert.equal(w.surface7(h, 0, 0, 32, 24, 0x2000, 0x40, 0, ...p.span(OUT)), 0);
    const target = p.word();
    frame.set(guidBytes(DEVICE_IDS.HAL), ARG);
    assert.equal(w.create7(h, 1, target, ...p.span(ARG), ...p.span(OUT)), 0);
    const id = p.word();
    for (const exec of [0, 1])
    {
        const at = DATA + 128 * exec;
        assert.equal(w.make_buffer7(h, id, exec, 2, exec ? 0 : 0x112, exec ? 64 : 2,
            ...p.span(at, 64), ...p.span(OUT)), 0);
        const n = p.word();
        const length = exec ? 20 : 4;
        const lock = (ready = 32)=>w.buffer7(h, id, n, exec ? 4 : 3, 0x1010,
            ...p.span(ARG, ready), 0, 0, 0);
        p.refuse(DDERR_INVALIDPARAMS, ()=>w.buffer7(h, id, n, exec ? 4 : 3,
            0, 0, 0, length, 0, 0, 0));
        frame.fill(GUARD, 0, OUT);
        p.put([20]);
        p.refuse(NEED + length, ()=>lock(length - 1));
        p.expect(exec ? [20, 7, 2, 64, BASE + at] : [BASE + at], lock);
        assert.equal(w.buffer7(h, id, n, exec ? 5 : 4, 0, 0, 0, 0, 0, 0, 0), 0);
        if (!exec)
        {
            p.expect([0, 0, 0x1010], ()=>w.buffer7(h, id, n, 9, 0, ...p.span(ARG), 0, 0, 0));
            p.expect([BASE + at, 64], ()=>w.buffer7(h, id, n, 3, 0,
                ...p.span(ARG, 4), ...p.span(ARG + 4, 4)));
        }
        assert.equal(w.buffer7(h, id, n, 2, 0, 0, 0, 0, 0, 0, 0), 0);
    }
    assert.equal(w.state7(h, id, 2, 0, 0, 0, 0, 0, 0), 0);
    assert.equal(w.surface7(h, target, 2, 0, 0, 0, 0, 0, 0, 0, 0), 0);
}

/** @param {Guest} p @param {boolean} eight */
function locks(p, eight){
    const { w, h, frame } = p;
    const hwnd = 0x10044;
    if (eight)
    {
        p.put([32, 24, 22, 1, 0, 1, hwnd, 1, 0, 75, 0, 0, 1]);
        const create = (ready = 52)=>w.create8(h, 0, 1, hwnd, 64, 32, 24,
            ...p.span(ARG, ready), ...p.span(OUT, 4));
        p.refuse(NEED + 52, ()=>create(51));
        assert.equal(create(), 0);
    }
    else
    {
        const [low, high] = p.span(OUT);
        assert.equal(p.engine.create(9, 0, 64, low, high), 0);
    }
    const id = p.word();
    if (eight)
    {
        const info = (ready = 32)=>w.state8(h, id, 9, 0, 0, 0, 0, 0, 0,
            ...p.span(ARG, ready), 0, 0, 0);
        frame.fill(GUARD, 0, OUT);
        p.refuse(NEED + 16, ()=>info(15));
        p.expect([0, 1, hwnd, 64], info);
    }
    for (const slot of [26, 23, 24])
    {
        const vb = slot === 26;
        const box = slot === 24;
        const nbytes = box ? 128 : 64;
        const [low, high] = p.span(DATA);
        assert.equal(w.make_resource(h, id, slot - (eight ? 3 : 0), vb ? 64 : 4,
            vb ? 1 : 4, box ? 2 : 1, 1, 0, vb ? 0 : 21, 2, 0, low, high, nbytes,
            ...p.span(OUT, 4), nbytes), 0);
        const number = p.word();
        assert.equal(w.resource_info(h, id, number, 0, 0, 0, ...p.span(ARG, 24)), 0);
        assert.deepEqual([p.word(ARG), p.word(ARG + 4)], [low, high]);
        const lock = vb ? 11 : eight ? 16 : 19;
        const need = vb ? 4 : box ? 12 : 8;
        const issue = (room = 32, first = vb ? 7 : 0, action = lock, packed = 0)=>
            w.payload(h, id, number, action, first, 0, 0x10,
                ...p.span(ARG, room), 0, 0, 0, nbytes, packed, 0);
        frame.fill(GUARD, 0, OUT);
        p.refuse(NEED + need, ()=>issue(need - 1));
        const guest = BASE + DATA;
        const words = vb ? [guest + 7] : box ? [16, 64, guest] : [16, guest];
        p.expect(words, issue);
        if (box)
        {
            p.expect([16, 64, 0], issue, INVALID);
        }
        assert.equal(issue(0, 0, lock + 1), 0);
        if (vb)
        {
            if (eight)
            {
                p.refuse(INVALID, ()=>issue(4, 64));
            }
            else
            {
                p.expect([0], ()=>issue(4, 64), INVALID);
            }
        }
        else if (eight)
        {
            p.expect(words, ()=>issue(need, 0, lock, 2));
            assert.equal(issue(0, 0, lock + 1), 0);
        }
        assert.equal(p.engine.object(id, number, 2), 0);
    }
    if (eight)
    {
        assert.equal(w.state8(h, id, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0), 0);
    }
    else
    {
        assert.equal(p.engine.device(id, 2), 0);
    }
}

/** @param {Guest} p @param {number} offset */
function unreachableLock(p, offset){
    const { w, h, engine } = p;
    const [out, upper] = p.span(OUT);
    assert.equal(engine.create(9, 0, 64, out, upper), 0);
    const id = p.word();
    const [low, high] = p.span(offset);
    assert.equal(engine.makeResource(id, 26, 64, 1, 1, 1, 0, 0, 2, 0,
        low, high, 64, out, upper), 0);
    const n = p.word();
    const issue = (size = 64)=>w.payload(h, id, n, 11, 0, size, 0,
        ...p.span(ARG, 4), 0, 0, 0, 64, 0, 0);
    p.refuse(INVALID, issue);
    if (offset !== DATA)
    {
        p.expect([0xffffffe0], ()=>issue(32));
        assert.equal(engine.payload(id, n, 12), 0);
    }
    assert.equal(engine.object(id, n, 2), 0);
    assert.equal(engine.device(id, 2), 0);
}

test('x86 D3D7/8/9 guest structures and locks in real memory64', async t=>{
    const env = await world(true, { devices: 1, blocks: 1 }, 65536);
    try
    {
        const { run, frame } = env;
        assert.equal(run.address, 'i64');
        assert.ok(frame.byteOffset > HIGH);
        const box = processAt(4, BASE);
        t.after(()=>box.end());
        const options = { devices: 1, blocks: 1, pointerSize: /** @type {const} */ (4) };
        const guestRange = { backing: frame.byteOffset, address: BASE, bytes: frame.length };
        const engine = createD3DDevices(run, { ...options, guestRange });
        try
        {
            const p = new Guest(env, engine);
            const { w, h } = p;
            p.refuse(ALL, ()=>w.open_guest(h, engine.bytes, 1, 1, 5, 0, 0, 0, 0, 0, 0));
            p.refuse(ALL, ()=>w.open_guest(h, engine.bytes, 1, 1, 4,
                env.lo, env.hi, 0xffffffe0, 0, 33, 0));
            p.refuse(ALL, ()=>w.open_guest(h, engine.bytes, 1, 1, 4,
                env.lo, env.hi, 0, 0, 32, 0));
            // The other owner in the very same memory still uses the original x64 ABI.
            const native = new Guest(env, env.engine);
            assert.equal(env.engine.create(9, 0, 64, env.lo, env.hi), 0);
            const id = p.word(ARG);
            const original = (room = 24)=>native.w.state9(native.h, id, 9, 0, 0, 0, 0, 0,
                ...p.span(ARG, room), 0, 0, 0);
            native.refuse(NEED + 24, ()=>original(16));
            creation(p, box);
            fullscreen(p);
            devices7(p);
            locks(p, true);
            locks(p, false);
            frame.fill(GUARD);
            native.expect([0, 1, 0, 0, 0], original);
            assert.equal(env.engine.device(id, 2), 0);
        }
        finally
        {
            engine.dispose();
        }
        const identity = createD3DDevices(run, options);
        try
        {
            unreachableLock(new Guest(env, identity), DATA);
        }
        finally
        {
            identity.dispose();
        }
        const edge = createD3DDevices(run, { ...options,
            guestRange: { backing: frame.byteOffset, address: HIGH - 8192, bytes: 8192 } });
        try
        {
            unreachableLock(new Guest(env, edge), 8192 - 32);
        }
        finally
        {
            edge.dispose();
        }
    }
    finally
    {
        env.close();
    }
});
