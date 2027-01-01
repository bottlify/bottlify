/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guidBytes } from '../../../system/guid.js';
import { deviceRooms } from '../../cache/testing.fixture.js';
import { driverVersionWords, videoCard } from '../../win32/devices.js';
import { displayModes } from '../../win32/user32/display.js';
import {
    D3DERR_DEVICELOST, D3DERR_DEVICENOTRESET, D3DERR_INVALIDCALL as INVALID,
    D3DFMT as F, D3DUSAGE as U,
} from '../d3d9/constants.js';
import { createDirect3D9, DEVICE_STATE } from '../d3d9/device.js';
import {
    IDIRECT3D9_SLOTS, IDIRECT3D9EX_SLOTS, IDIRECT3DDEVICE9_SLOTS, IDIRECT3DDEVICE9EX_SLOTS,
    IDIRECT3DQUERY9_SLOTS, IDIRECT3DSWAPCHAIN9_SLOTS, IDIRECT3DSWAPCHAIN9EX_SLOTS,
    IID_IDirect3DDevice9, IID_IDirect3DSwapChain9, IID_IDirect3DTexture9,
} from '../d3d9/interfaces.js';
import { createDirect3D9Seam } from '../seam/d3d9.js';
import { D3DPRESENT_PARAMETERS9, D3DPRESENT_PARAMETERS9_64 } from '../seam/structs.js';
import { processAt } from '../seam/wide.fixture.js';
import { world } from './memory.fixture.js';

/** @typedef {Awaited<ReturnType<typeof world>>} World */
/** @typedef {typeof D3DPRESENT_PARAMETERS9 | typeof D3DPRESENT_PARAMETERS9_64} Layout */
/** @typedef {ReturnType<typeof processAt>} Process */
/** @typedef {Parameters<ReturnType<typeof createDirect3D9>['CreateDevice']>[1]} DeviceOut */
/** @typedef {NonNullable<DeviceOut['device']>} Device */
/** @typedef {readonly [string, number, string?][]} Slots */
/** @param {Slots} methods */
const slots = methods=>Object.fromEntries(methods.map(([name], i)=>[name, i + 3]));
const D = slots([...IDIRECT3DDEVICE9_SLOTS, ...IDIRECT3DDEVICE9EX_SLOTS]);
const R = slots([...IDIRECT3D9_SLOTS, ...IDIRECT3D9EX_SLOTS]);
const Q = slots(IDIRECT3DQUERY9_SLOTS);
const C = slots([...IDIRECT3DSWAPCHAIN9_SLOTS, ...IDIRECT3DSWAPCHAIN9EX_SLOTS]);
const HIGH = 2 ** 32;
const GUARD = 0xa5;
const BASE = 5;
const MORE = 173;
const OUT = 237;
const END = 2048;
const SCREEN = { width: 800, height: 600, bitsPerPixel: 32, displayWidth: 800,
    displayHeight: 600 };
const FOCUS = 0x10044;
const ALL = 0xffffffff;

/** @param {number} seed */
function random(seed){
    return (limit = HIGH)=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / HIGH * limit);
    };
}

/** @param {World} env @param {number} expected @param {() => number} call */
function unchanged({ frame, arena }, expected, call){
    const was = frame.slice();
    const before = arena.slice();
    for (let i = 0; i < 2; i++)
    {
        assert.equal(call() >>> 0, expected);
        assert.deepEqual(frame, was);
        assert.deepEqual(arena, before);
    }
}

// One real vtable publisher opposite a Cellar device. Only interface pointers change
// representation. Their identities must agree on every later return.
class Pair {
    /** @param {World} env */
    constructor(env, ex = false, drawsNothing = false, custom = false, hasCursor = true){
        /** @type {World} */
        this.env = env;
        this.ex = ex;
        this.engine = env.engine;
        /** @type {number} */
        this.head = env.engine.head;
        /** @type {World['engine']['native']} */
        this.wasm = env.engine.native;
        /** @type {Uint8Array} */
        this.bytes = env.frame.subarray(0, END);
        /** @type {DataView} */
        this.words = new DataView(this.bytes.buffer, this.bytes.byteOffset, END);
        /** @type {Layout} */
        this.layout = env.hi ? D3DPRESENT_PARAMETERS9_64 : D3DPRESENT_PARAMETERS9;
        const size = env.hi ? 8 : 4;
        /** @type {Process} */
        this.box = processAt(size, env.hi ? HIGH + 0x20000000 : 0x90000000);
        const { publisher, memory, allocate, base } = this.box;
        this.expected = this.box.far.subarray(0, END);
        this.ptr = base + BASE;
        this.more = base + MORE;
        this.out = base + OUT;
        this.now = 0;
        this.covered = false;
        this.rampShown = false;
        this.next = 8192;
        /** @type {number[]} */
        this.moved = [];
        /** @type {Map<object, number>} */
        this.names = new Map();
        const card = custom ? videoCard({ profile: 'sm2', memory: 111 }) : videoCard();
        this.screen = { ...SCREEN };
        const seam = createDirect3D9Seam({ publisher, memory, pointerSize: size, card,
            screen: ()=>this.screen, now: ()=>this.now, refresh: ()=>60,
            ...hasCursor ? { cursor: ()=>{} } : {},
            cursorAt: ()=>({ x: 7, y: 13 }), placeCursor: (x, y)=>this.moved.push(x, y),
            windowClientSize: ()=>({ width: 32, height: 24 }) });
        /** @type {() => number} */
        const limits = ()=>this.wasm.limits9(this.head, 8 | 16 | 32, 0x101, 0x200,
            3, 41, 32, card.memory);
        if (custom)
        {
            const { low, high } = driverVersionWords(card);
            assert.equal(this.wasm.card9(this.head, low, high, card.vendorId,
                card.deviceId, card.subsystemId, card.revision), 0);
            assert.equal(limits(), 0);
        }
        /** @type {import('../webgpu/internal/presenter.js').DisplayGamma} */
        const gamma = { applies: ()=>true, set: (_owner, ramp)=>{
            this.rampShown = ramp !== null;
        } };
        const root = createDirect3D9({ ...deviceRooms(), allocate, drawsNothing,
            ...custom ? {
                maxPointSize: 41, maxUserClipPlanes: 3, maxVolumeExtent: 32,
                vertexShaderVersion: { major: 1, minor: 1 },
                pixelShaderVersion: { major: 2, minor: 0 },
                gamma,
                depthTexture2d: false, depthCube: true, depthPlain: true,
                videoMemory: card.memory, driverFormats: [],
            } : {} });
        if (ex)
        {
            assert.equal(seam.publishRootEx(root, this.out), 0);
        }
        this.root = ex ? memory.guest.ptr(this.out) : seam.publishRoot(root);
        this.parameters();
        const slot = ex ? R.CreateDeviceEx : R.CreateDevice;
        /** @type {(flags?: number, ready?: number, writable?: number) => number} */
        const create = (flags = 64, ready = this.layout.SIZE, writable = 4)=>
            this.wasm.create9(this.head, slot, +ex, 0, 2, FOCUS, flags, 32, 24, 0,
                env.lo, env.hi, ready, 0, 0, 0, this.low(OUT), env.hi, writable) >>> 0;
        unchanged(env, env.engine.needBytes + 4, ()=>create(64, this.layout.SIZE, 3));
        unchanged(env, env.engine.needBytes + this.layout.SIZE,
            ()=>create(64, this.layout.SIZE - 1));
        for (const flags of [0, 0x60, 64])
        {
            this.mirror();
            const args = [0, 2, FOCUS, flags, this.ptr, ...ex ? [0] : [], this.out];
            /** @type {number} */
            const hr = this.call(this.root, slot, args);
            assert.equal(create(flags), hr);
            assert.equal(hr, flags === 64 ? 0 : INVALID);
            assert.deepEqual(this.bytes.subarray(0, OUT), this.expected.subarray(0, OUT));
            if (hr)
            {
                assert.equal(memory.guest.ptr(this.out), 0);
                assert.equal(this.word(OUT), 0);
            }
        }
        this.id = this.word(OUT);
        this.device = memory.guest.ptr(this.out);
        this.ref = /** @type {Device} */ (publisher.objectAt(this.device));
        assert.ok(this.ref && this.id);
        unchanged(env, INVALID, limits);
        const features = 16 | +hasCursor | (drawsNothing ? 4 : 0) | (custom ? 2 : 0);
        assert.equal(this.wasm.profile9(this.head, this.id, 800, 600, 60,
            features, card.memory), 0);
    }

    /** @param {number} offset @returns {number} */
    low(offset){
        return (this.bytes.byteOffset + offset) >>> 0;
    }

    /** @param {number} [offset] @returns {number} */
    word(offset = BASE){
        return this.words.getUint32(offset, true);
    }

    /** @param {number[]} values */
    put(values, start = BASE){
        values.forEach((value, i)=>this.words.setUint32(start + i * 4, value, true));
    }

    parameters(width = 0, height = 0, count = 0, effect = 1, windowed = true){
        this.bytes.fill(GUARD);
        this.put([width, height, 0, count, 0, 0, effect,
            ...this.env.hi ? [0x1234, 0, 0] : [0], +windowed, 1, F.D24S8, 1, 0, 1]);
    }

    mirror(){
        this.expected.set(this.bytes);
    }

    /** @param {number} pointer @param {number} slot @param {number[]} args
     * @returns {number} */
    call(pointer, slot, args){
        /** @type {number} */
        const result = this.box.call(pointer, slot, args);
        assert.equal(typeof result, 'number', `synchronous slot ${slot}`);
        return result >>> 0;
    }

    /** @param {number} slot @param {number[]} [args] @returns {number} */
    state(slot, args = [], ready = ALL, lo = this.env.lo, hi = this.env.hi,
        more = 0, available = ALL)
    {
        const [a = 0, b = 0, c = 0, d = 0, e = 0] = args;
        return this.wasm.state9(this.head, this.id, slot, a, b, c, d, e, lo, hi, ready,
            more, more ? this.env.hi : 0, available) >>> 0;
    }

    /** @param {number} slot @param {number[]} [args] @param {number[]} [words]
     * @returns {number} */
    compare(slot, args = [], words = args, more = 0){
        this.mirror();
        const hr = this.call(this.device, slot, args);
        assert.equal(this.state(slot, words, ALL, this.env.lo, this.env.hi, more), hr,
            `device slot ${slot}`);
        assert.deepEqual(this.bytes, this.expected, `device slot ${slot} bytes`);
        return hr;
    }

    /** @param {number} slot @param {number[]} args @param {number} length */
    retry(slot, args, length){
        const { env } = this;
        const overlap = env.arena.byteOffset - length + 1;
        unchanged(env, INVALID, ()=>this.state(slot, args, 0, overlap, 0));
        unchanged(env, INVALID, ()=>this.state(slot, args, 0, ALL, ALL));
        for (const size of [0, length - 1])
        {
            unchanged(env, this.engine.needBytes + length, ()=>this.state(slot, args, size));
        }
    }

    /** @param {number} pointer */
    number(pointer){
        if (!pointer)
        {
            return 0;
        }
        const id = this.names.get(this.box.publisher.objectAt(pointer));
        assert.ok(id);
        return id;
    }

    /** @param {number} pointer @param {number} number */
    remember(pointer, number){
        const object = this.box.publisher.objectAt(pointer);
        assert.ok(object && number >= 0x80000000);
        if (!this.names.has(object))
        {
            assert.ok(![...this.names.values()].includes(number));
            this.names.set(object, number);
        }
        assert.equal(this.names.get(object), number);
    }

    /** @param {number} slot @param {number[]} [args] */
    get(slot, args = [], face = 0, level = 0){
        this.bytes.fill(GUARD);
        this.mirror();
        const hr = this.call(this.device, slot, [...args, this.ptr]);
        assert.equal(this.state(slot, args), hr);
        const untouched = hr === INVALID && slot === D.GetRenderTarget;
        const pointer = untouched ? 0 : this.box.memory.guest.ptr(this.ptr);
        const view = slot === D.GetRenderTarget || slot === D.GetDepthStencilSurface;
        if (!hr)
        {
            this.remember(pointer, this.word());
            if (view)
            {
                assert.equal(this.word(BASE + 4), face);
                assert.equal(this.word(BASE + 8), level);
            }
        }
        else
        {
            assert.equal(pointer, 0);
            if (untouched)
            {
                assert.deepEqual(this.bytes, this.expected);
            }
            assert.equal(this.word(), untouched ? 0xa5a5a5a5 : 0);
        }
        const end = BASE + (!hr && view ? 12 : 4);
        const after = BASE + (this.env.hi ? 8 : 4);
        assert.ok(this.expected.subarray(0, BASE).every(byte=>byte === GUARD));
        assert.ok(this.expected.subarray(after).every(byte=>byte === GUARD));
        assert.ok(this.bytes.subarray(0, BASE).every(byte=>byte === GUARD));
        assert.ok(this.bytes.subarray(end).every(byte=>byte === GUARD));
        return pointer;
    }

    /** @param {number} pointer */
    release(pointer){
        const number = this.number(pointer);
        assert.equal(this.engine.object(this.id, number, 2), this.call(pointer, 2, []));
    }

    snapshot(){
        const { lo, hi } = this.env;
        const ref = this.ref;
        const cursorState = ref.GetCursor();
        const id = cursorState.surface ? this.names.get(cursorState.surface) : 0;
        const loss = ref.deviceState === DEVICE_STATE.OK ? 0
            : ref.deviceState === DEVICE_STATE.LOST ? D3DERR_DEVICELOST : D3DERR_DEVICENOTRESET;
        assert.equal(this.wasm.inspect9(this.head, this.id, 0, lo, hi, 48), 0);
        const words = Array.from({ length: 12 }, (_, i)=>this.word(BASE + i * 4));
        assert.deepEqual(words.slice(0, 8), [id, 0, 0, cursorState.hotSpot.x, cursorState.hotSpot.y,
            +cursorState.shown, +ref.inScene, +ref.dialogBoxMode]);
        assert.deepEqual(words.slice(8), [+this.covered, loss, ref.refCount, +this.rampShown]);
        assert.equal(this.engine.recording(this.id), +ref.recording);
        this.compare(D.TestCooperativeLevel);
    }

    retainedDevice(){
        const pointer = this.box.memory.guest.ptr(this.ptr);
        assert.equal(this.box.publisher.objectAt(pointer), this.ref);
        assert.equal(this.word(), this.id);
        assert.equal(this.engine.device(this.id, 2), this.call(pointer, 2, []));
    }

    close(){
        assert.equal(this.engine.device(this.id, 2), this.call(this.device, 2, []));
        assert.equal(this.ref.refCount, 0);
        this.call(this.root, 2, []);
        this.box.end();
    }
}

/** @param {Pair} p */
function adapter(p){
    const { env, wasm, head, id } = p;
    const pick = random(0xb16700);
    const formats = Object.values(F);
    const format = ()=>formats[pick(formats.length)];
    /** @param {number} slot @param {number[]} args @param {number[]} words */
    function check(slot, args, words, ordinal = 0){
        p.bytes.fill(GUARD);
        p.mirror();
        const hr = p.call(p.root, slot, [ordinal, ...args]);
        const [a = 0, b = 0, c = 0, d = 0] = words;
        const owner = slot === R.GetDeviceCaps ? 0 : id;
        assert.equal(wasm.adapter9(head, owner, slot, ordinal, a, b, c, d,
            env.lo, env.hi, ALL) >>> 0, hr, `root ${slot} with ${words}`);
        assert.deepEqual(p.bytes, p.expected);
    }
    const modes = displayModes(SCREEN);
    p.put(modes.flatMap(mode=>[mode.width, mode.height, mode.refresh]));
    const modeBytes = modes.length * 12;
    unchanged(env, env.engine.needBytes + modeBytes, ()=>wasm.modes9(head, env.lo, env.hi,
        modes.length, modeBytes - 1));
    assert.equal(wasm.modes9(head, env.lo, env.hi, modes.length, modeBytes), 0);
    for (const slot of [R.GetAdapterCount, R.RegisterSoftwareDevice])
    {
        const hr = p.call(p.root, slot, slot === R.GetAdapterCount ? [] : [0]);
        assert.equal(wasm.adapter9(head, 0, slot, 0, 0, 0, 0, 0, 0, 0, 0), hr);
    }
    unchanged(env, env.engine.needBytes + 1100, ()=>wasm.adapter9(head, 0,
        R.GetAdapterIdentifier, 0, 0, 0, 0, 0, env.lo, env.hi, 1099));
    for (const flags of [0, 2, ALL])
    {
        check(R.GetAdapterIdentifier, [flags, p.ptr], [flags]);
    }
    check(R.GetAdapterIdentifier, [0, p.ptr], [0], 1);
    check(R.GetAdapterDisplayMode, [p.ptr], []);
    if (p.ex)
    {
        p.put([24]);
        p.mirror();
        const slot = R.GetAdapterDisplayModeEx;
        const hr = p.call(p.root, slot, [0, p.ptr, p.more]);
        assert.equal(wasm.adapter9(head, id, slot, 0, p.low(MORE), env.hi, 4, 0,
            env.lo, env.hi, 24) >>> 0, hr);
        assert.deepEqual(p.bytes, p.expected);
    }
    for (const f of [22, 23, 24])
    {
        check(R.GetAdapterModeCount, [f], [f]);
        for (const i of [0, modes.length - 1, modes.length])
        {
            check(R.EnumAdapterModes, [f, i, p.ptr], [f, i]);
            if (p.ex)
            {
                for (const order of [0, 1, 2])
                {
                    p.put([12, f, order], MORE);
                    p.mirror();
                    const count = p.call(p.root, R.GetAdapterModeCountEx, [0, p.more]);
                    assert.equal(wasm.adapter9(head, id, R.GetAdapterModeCountEx, 0,
                        f, 0, order, 0, 0, 0, 0), count);
                    const slot = R.EnumAdapterModesEx;
                    const hr = p.call(p.root, slot, [0, p.more, i, p.ptr]);
                    assert.equal(wasm.adapter9(head, id, slot, 0, f, i, order, 0,
                        env.lo, env.hi, 24) >>> 0, hr);
                    assert.deepEqual(p.bytes, p.expected);
                }
            }
        }
    }
    for (const index of [0, 1])
    {
        check(R.GetDeviceCaps, [4, p.ptr], [4], index);
        check(R.GetAdapterMonitor, [], [], index);
        if (p.ex)
        {
            check(R.GetAdapterLUID, [p.ptr], [], index);
        }
        for (const samples of [0, 1, 4, ALL])
        {
            check(R.CheckDeviceMultiSampleType, [1, 22, 1, samples, p.ptr], [samples], index);
        }
    }
    for (const f of [...formats, ALL])
    {
        for (const kind of [1, 2, 3, 4, 5, 6, 7])
        {
            for (const usage of [0, 1, 2, 0x400, 0x600, 0x10000, 0x20000, 0x40000, 0x80000])
            {
                check(R.CheckDeviceFormat, [1, 22, usage, kind, f], [22, usage, kind, f]);
            }
        }
        for (const display of [0, 21, 22, 23, 24, 35])
        {
            for (const windowed of [0, 1])
            {
                check(R.CheckDeviceType, [1, display, f, windowed], [display, f, windowed]);
            }
        }
    }
    for (let i = 0; i < 250; i++)
    {
        const f = format();
        const b = format();
        const usage = pick(1 << 20);
        const kind = pick(9);
        const display = pick(2) ? format() : 22;
        check(R.CheckDepthStencilMatch, [1, 22, f, b], [f, b]);
        check(R.CheckDeviceFormatConversion, [1, f, b], [f, b]);
        check(R.CheckDeviceFormat, [1, display, usage, kind, f], [display, usage, kind, f]);
    }
    const creation = [D.GetCreationParameters, env.hi ? 24 : 16];
    for (const [slot, size] of [[D.GetDeviceCaps, 304], creation])
    {
        p.retry(slot, [], size);
        p.compare(slot, [p.ptr]);
    }
    const refused = p.call(p.device, D.GetDeviceCaps, [0]);
    unchanged(env, refused, ()=>p.state(D.GetDeviceCaps, [], 0, 0, 0));
    p.compare(D.GetNumberOfSwapChains);
    p.compare(D.GetAvailableTextureMem);
    p.compare(D.EvictManagedResources);
    unchanged(env, INVALID, ()=>wasm.profile9(head, id, 800, 600, 0, 17, 256 << 20));
    for (const time of [NaN, Infinity, -Infinity])
    {
        unchanged(env, INVALID, ()=>wasm.raster9(head, id, 0, time, env.lo, env.hi, 8));
    }
    unchanged(env, p.engine.needBytes + 8,
        ()=>wasm.raster9(head, id, 0, 0.1, env.lo, env.hi, 7));
    const period = 1000 / 60;
    const line = period / 656;
    for (const chain of [0, 1])
    {
        p.compare(D.GetDisplayMode, [chain, p.ptr]);
        for (const time of [0, 0.1, line - 1e-10, line + 1e-10, 15.9, period - 1e-8,
            period, period + 1e-8, 17, -34.56, 89012.321])
        {
            p.now = time;
            p.bytes.fill(GUARD);
            p.mirror();
            const hr = p.call(p.device, D.GetRasterStatus, [chain, p.ptr]);
            assert.equal(wasm.raster9(head, id, chain, time, env.lo, env.hi, 8) >>> 0, hr);
            assert.deepEqual(p.bytes, p.expected);
        }
        if (p.ex)
        {
            for (const size of [0, 24])
            {
                p.put([size]);
                p.compare(D.GetDisplayModeEx, [chain, p.ptr, p.more], [chain], p.low(MORE));
            }
        }
    }
}

/** @param {Pair} p */
function configured(p){
    adapter(p);
    const { env, engine, id } = p;
    for (const [slot, format, usage] of [[D.CreateTexture, F.D16, U.DEPTHSTENCIL],
        [D.CreateTexture, F.INTZ, U.DEPTHSTENCIL], [D.CreateTexture, F.NULL, U.RENDERTARGET],
        [D.CreateCubeTexture, F.D16, U.DEPTHSTENCIL]])
    {
        const cube = slot === D.CreateCubeTexture;
        const args = [...cube ? [8] : [8, 8], 1, usage, format, 0, p.ptr, 0];
        const hr = p.call(p.device, slot, args);
        const make = ()=>engine.makeResource(id, slot, 8, 8, 1, 1, usage, format, 0,
            0, p.low(p.next), env.hi, 4096, env.lo, env.hi);
        if (!cube)
        {
            assert.equal(hr, INVALID);
            unchanged(env, hr, make);
            assert.equal(p.box.memory.guest.ptr(p.ptr), 0);
            continue;
        }
        assert.equal(hr, 0);
        assert.equal(make(), hr);
        const pointer = p.box.memory.guest.ptr(p.ptr);
        p.remember(pointer, p.word());
        p.compare(D.GetAvailableTextureMem);
        p.release(pointer);
    }
    p.release(surface(p, D.CreateOffscreenPlainSurface, 8, 8, F.D16));
    p.bytes.fill(GUARD);
    p.compare(D.SetGammaRamp, [0, 0, p.ptr]);
    // Let Rust consult the installed mode list, with no external refusal hint.
    for (const width of [641, 640])
    {
        p.parameters(width, 480, 1, 1, false);
        p.put([0], BASE + p.layout.EnableAutoDepthStencil);
        const hr = p.compare(D.Reset, [p.ptr], [32, 24, 0]);
        assert.equal(hr, width === 640 ? 0 : INVALID);
        assert.equal(p.rampShown, width === 640);
        p.snapshot();
        rectangles(p);
    }
    p.parameters();
    assert.equal(p.compare(D.Reset, [p.ptr], [32, 24, 0]), 0);
    assert.equal(p.rampShown, false);
    p.snapshot();
}

/** @param {Pair} p */
function validate(p){
    p.retry(D.ValidateDevice, [], 4);
    const check = ()=>{
        p.bytes.fill(GUARD);
        return p.compare(D.ValidateDevice, [p.ptr]);
    };
    assert.equal(check(), 0);
    const probe = p.call(p.device, D.ValidateDevice, [0]);
    unchanged(p.env, probe, ()=>p.state(D.ValidateDevice, [], 0, 0, 0));
    for (const [key, value] of [[1, 17], [1, 2], [3, 7], [2, 7], [2, 6], [4, 22],
        [4, 25], [27, 15], [27, 5], [1, 26], [3, 2], [26, 7], [1, 1]])
    {
        p.compare(D.SetTextureStageState, [0, key, value]);
        check();
    }
    p.compare(D.SetSamplerState, [7, 5, 0]);
    assert.equal(check(), 0x88760822);
    // A real pixel shader bypasses the broken fixed-function cascade.
    p.put([0xffff0300, 0xffff]);
    p.mirror();
    const hr = p.call(p.device, D.CreatePixelShader, [p.ptr, p.out]);
    assert.equal(hr, 0);
    const { lo, hi } = p.env;
    assert.equal(p.engine.device(p.id, D.CreatePixelShader, 2, p.low(OUT), hi, lo, hi), hr);
    const shader = p.box.memory.guest.ptr(p.out);
    p.remember(shader, p.word(OUT));
    p.compare(D.SetPixelShader, [shader], [p.number(shader)]);
    assert.equal(check(), 0);
    p.compare(D.SetPixelShader, [0]);
    p.release(shader);
    assert.equal(check(), 0x88760822);
    p.compare(D.SetSamplerState, [7, 5, 1]);
    const pick = random(0x513572);
    for (let i = 0; i < 350; i++)
    {
        if (pick(4))
        {
            const key = [1, 2, 3, 4, 5, 6, 26, 27][pick(8)];
            p.compare(D.SetTextureStageState, [pick(3), key, pick(32)]);
        }
        else
        {
            p.compare(D.SetSamplerState, [pick(10), 5 + pick(3), pick(5)]);
        }
        check();
    }
}

/** @param {Pair} p */
function colours(p){
    const pick = random(0xa6a7);
    p.bytes.fill(GUARD);
    p.retry(D.GetGammaRamp, [], 1536);
    p.compare(D.GetGammaRamp, [7, p.ptr]);
    for (const key of [0, ALL, 1000 + pick(65536), 16, ALL])
    {
        p.bytes.fill(GUARD);
        p.compare(D.GetPaletteEntries, [key, p.ptr]);
        p.compare(D.SetCurrentTexturePalette, [key]);
        p.compare(D.GetCurrentTexturePalette, [p.ptr]);
        p.put(Array.from({ length: 256 }, ()=>pick() | 0xff000000));
        p.retry(D.SetPaletteEntries, [key], 1024);
        assert.equal(p.compare(D.SetPaletteEntries, [key, p.ptr]), 0);
        p.bytes[BASE + 1023] = 254;
        unchanged(p.env, INVALID, ()=>p.state(D.SetPaletteEntries, [key]));
        p.compare(D.SetPaletteEntries, [key, p.ptr]);
        p.bytes.fill(GUARD);
        p.retry(D.GetPaletteEntries, [key], 1024);
        p.compare(D.GetPaletteEntries, [key, p.ptr]);
    }
    p.put(Array.from({ length: 384 }, ()=>pick()));
    p.retry(D.SetGammaRamp, [], 1536);
    p.compare(D.SetGammaRamp, [9, ALL, p.ptr]);
    const gamma = p.bytes.slice();
    p.parameters(47, 21);
    p.compare(D.Reset, [p.ptr], [32, 24, 0]);
    p.bytes.fill(GUARD);
    p.compare(D.GetGammaRamp, [0, p.ptr]);
    assert.deepEqual(p.bytes, gamma);
    if (p.env.hi)
    {
        const { run, place } = p.env;
        const start = HIGH - 3;
        run.reach(place, start - place - 1, start - place + 1537);
        const span = new Uint8Array(run.memory.buffer, start - 1, 1538);
        span.fill(GUARD);
        unchanged(p.env, p.engine.needBytes + 1536,
            ()=>p.state(D.GetGammaRamp, [], 1535, start, 0));
        assert.ok(span.every(byte=>byte === GUARD));
        assert.equal(p.state(D.GetGammaRamp, [], 1536, start, 0), 0);
        assert.deepEqual(span, p.expected.subarray(BASE - 1, BASE + 1537));
    }
    p.compare(D.GetCurrentTexturePalette, [p.ptr]);
    p.compare(D.GetPaletteEntries, [ALL, p.ptr]);
    for (const slot of [D.SetGammaRamp, D.GetGammaRamp])
    {
        const hr = p.call(p.device, slot, slot === D.SetGammaRamp ? [1, 2, 0] : [1, 0]);
        unchanged(p.env, hr, ()=>p.state(slot, [], 0, 0, 0));
    }
    // Four distinct keys are already present. An existing key can still be replaced.
    p.put(Array.from({ length: 256 }, ()=>pick() | 0xff000000));
    for (let key = 100; key < 160; key++)
    {
        assert.equal(p.compare(D.SetPaletteEntries, [key, p.ptr]), 0);
    }
    unchanged(p.env, 0x8007000e, ()=>p.state(D.SetPaletteEntries, [160]));
    p.compare(D.SetPaletteEntries, [100, p.ptr]);
    p.bytes.fill(GUARD);
    p.compare(D.GetPaletteEntries, [100, p.ptr]);
}

/** @param {Pair} p @param {number} slot @param {number} w @param {number} h
 * @param {number} format */
function surface(p, slot, w, h, format, usage = 0){
    const plain = slot === D.CreateOffscreenPlainSurface
        || slot === D.CreateOffscreenPlainSurfaceEx;
    const args = plain ? [w, h, format, 2, p.ptr, 0] : [w, h, format, 0, 0, 0, p.ptr, 0];
    if (slot > 118)
    {
        args.push(usage);
    }
    const { lo, hi } = p.env;
    p.bytes.fill(GUARD);
    p.mirror();
    const hr = p.call(p.device, slot, args);
    const make = (ready = 4, out = lo, empty = false)=>p.engine.makeResource(p.id, slot,
        w, h, 1, 1, usage, format, plain ? 2 : 0, 0, empty ? 0 : p.low(p.next),
        empty ? 0 : hi, empty ? 0 : 4096, out, hi, ready);
    if (hr)
    {
        assert.equal(hr, INVALID);
        const early = slot !== D.CreateOffscreenPlainSurfaceEx && (usage & ~0x3800) !== 0;
        if (early)
        {
            unchanged(p.env, hr, ()=>make(0));
            unchanged(p.env, hr, make);
            assert.deepEqual(p.bytes, p.expected);
            assert.ok(p.bytes.every(byte=>byte === GUARD));
            return 0;
        }
        // A device refusal clears one interface pointer, represented by one Rust DWORD.
        const js = p.bytes.slice();
        js.fill(0, BASE, BASE + (hi ? 8 : 4));
        assert.equal(p.box.memory.guest.ptr(p.ptr), 0);
        assert.deepEqual(p.expected, js);
        unchanged(p.env, p.engine.needBytes + 4, ()=>make(3));
        unchanged(p.env, INVALID, ()=>make(0, p.low(p.next - 3)));
        const empty = format === F.UNKNOWN && !usage;
        if (empty)
        {
            unchanged(p.env, p.engine.needBytes + 4, ()=>make(3, lo, true));
        }
        const before = p.env.arena.slice();
        const frame = p.env.frame.slice();
        frame.fill(0, BASE, BASE + 4);
        assert.equal(make(4, lo, empty), hr);
        assert.equal(p.word(), 0);
        assert.deepEqual(p.env.frame, frame);
        assert.deepEqual(p.env.arena, before);
        assert.ok(p.bytes.subarray(BASE + 4).every(byte=>byte === GUARD));
        if (hi)
        {
            js.fill(GUARD, BASE + 4, BASE + 8);
        }
        assert.deepEqual(p.bytes, js);
        unchanged(p.env, hr, make);
        return 0;
    }
    assert.equal(make(), hr);
    p.next += 4096;
    const pointer = p.box.memory.guest.ptr(p.ptr);
    p.remember(pointer, p.word());
    describe(p, pointer);
    return pointer;
}

/** @param {Pair} p @param {number} pointer */
function describe(p, pointer){
    const { lo, hi } = p.env;
    p.bytes.fill(GUARD);
    p.mirror();
    const hr = p.call(pointer, 12, [p.ptr]);
    assert.equal(hr, 0);
    assert.equal(p.engine.payload(p.id, p.number(pointer), 12, 0, 0, 0, lo, hi), hr);
    assert.deepEqual(p.bytes, p.expected);
}

/** @param {Pair} p @param {number} pointer */
function surfaceOwner(p, pointer, texture = 0, level = 0){
    const { env, id, engine } = p;
    const { lo, hi } = env;
    const number = p.number(pointer);
    const get = (ready = 4, out = lo, high = hi)=>engine.payload(id, number, 11,
        0, level, 0, out, high, ready, 0, 0, 0, ALL, texture ? 1 : 0);
    p.bytes.fill(GUARD);
    p.bytes.set(guidBytes(texture ? IID_IDirect3DTexture9 : IID_IDirect3DDevice9), MORE);
    p.mirror();
    const refused = p.call(pointer, 11, [p.more, 0]);
    assert.equal(refused, INVALID);
    unchanged(env, refused, ()=>get(4, 0, 0));
    unchanged(env, INVALID, ()=>get(0, env.arena.byteOffset - 3, 0));
    unchanged(env, engine.needBytes + 4, ()=>get(3));
    assert.deepEqual(p.bytes, p.expected);
    const refs = p.ref.refCount;
    const hr = p.call(pointer, 11, [p.more, p.ptr]);
    assert.equal(get(), hr);
    assert.equal(hr, 0);
    const returned = p.box.memory.guest.ptr(p.ptr);
    const rust = p.expected.slice();
    rust.fill(GUARD, BASE, BASE + (hi ? 8 : 4));
    new DataView(rust.buffer).setUint32(BASE, texture ? number : id, true);
    assert.deepEqual(p.bytes, rust);
    if (texture)
    {
        const owner = p.box.publisher.objectAt(texture);
        assert.ok(owner);
        assert.equal(p.box.publisher.objectAt(returned), owner);
        assert.equal(engine.object(id, number, 2), p.call(returned, 2, []));
    }
    else
    {
        assert.equal(p.ref.refCount, refs + 1);
        p.retainedDevice();
    }
    assert.equal(p.ref.refCount, refs);
    p.snapshot();
}

/** @param {Pair} p */
function restrict(p){
    p.put([2, 1, 5, 6, 0x3e800000, 0x3f000000]);
    p.compare(D.SetViewport, [p.ptr]);
    p.put([1, 2, 3, 4]);
    p.compare(D.SetScissorRect, [p.ptr]);
}

/** @param {Pair} p */
function rectangles(p, index = -1){
    p.bytes.fill(GUARD);
    p.compare(D.GetViewport, [p.ptr]);
    if (index >= 0)
    {
        const values = index ? [2, 1, 5, 6, 0x3e800000, 0x3f000000]
            : [0, 0, 15, 11, 0, 0x3f800000];
        assert.deepEqual(values.map((_, i)=>p.word(BASE + i * 4)), values);
    }
    p.bytes.fill(GUARD);
    p.compare(D.GetScissorRect, [p.ptr]);
    if (index >= 0)
    {
        const values = index ? [1, 2, 3, 4] : [0, 0, 15, 11];
        assert.deepEqual(values.map((_, i)=>p.word(BASE + i * 4)), values);
    }
}

/** @param {Pair} p */
function targets(p){
    const { env, id, engine } = p;
    const { lo, hi, arena } = env;
    const storage = p.low(p.next);
    const rt = surface(p, D.CreateRenderTarget, 15, 11, F.X8R8G8B8);
    const z = surface(p, D.CreateDepthStencilSurface, 16, 16, F.D16);
    const number = p.number(rt);
    const depth = p.number(z);
    unchanged(env, INVALID, ()=>engine.payload(id, number, 11, 0, 0, 0, storage, hi));
    unchanged(env, INVALID, ()=>engine.payload(id, number, 11, 0, 1, 0, lo, hi));
    surfaceOwner(p, rt);
    surfaceOwner(p, z);
    const back = p.get(D.GetBackBuffer, [0, 0, 2]);
    const backId = p.number(back);
    // The device takes a reference even when there is no place to publish it.
    const empty = p.call(p.device, D.GetBackBuffer, [0, 0, 0, 0]);
    assert.equal(empty, 0);
    assert.equal(p.state(D.GetBackBuffer, [0, 0], 0, 0, 0), empty);
    assert.equal(engine.counts(id, backId, lo, hi), 0);
    assert.equal(p.word(), 2);
    p.release(back);
    assert.equal(engine.create(9, 0, 64, lo, hi), 0);
    const other = p.word();
    unchanged(env, INVALID, ()=>engine.payload(other, number, 11, 0, 0, 0, lo, hi));
    unchanged(env, INVALID, ()=>p.wasm.state9(p.head, other, D.SetRenderTarget,
        0, number, 0, 0, 0, 0, 0, 0, 0, 0, 0));
    unchanged(env, INVALID, ()=>p.wasm.state9(p.head, other, D.SetDepthStencilSurface,
        depth, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0));
    assert.equal(engine.device(other, 2), 0);
    describe(p, back);
    p.retry(D.GetRenderTarget, [0], 12);
    const implicit = p.get(D.GetRenderTarget, [0]);
    assert.equal(p.number(implicit), backId);
    const refused = p.call(p.device, D.GetRenderTarget, [0, 0]);
    unchanged(env, refused, ()=>p.state(D.GetRenderTarget, [0], 0, 0, 0));
    p.release(implicit);
    p.release(back);
    p.get(D.GetBackBuffer, [0, 1, 0]);
    p.get(D.GetBackBuffer, [1, 0, 0]);
    unchanged(env, INVALID, ()=>p.state(D.GetRenderTarget, [4], 0));
    p.get(D.GetRenderTarget, [4]);
    p.retry(D.GetRenderTarget, [1], 4);
    p.get(D.GetRenderTarget, [1]);
    const auto = p.get(D.GetDepthStencilSurface);
    const autoId = p.number(auto);
    surfaceOwner(p, auto);
    p.retry(D.GetDepthStencilSurface, [], 12);
    const sameDepth = p.get(D.GetDepthStencilSurface);
    assert.equal(p.number(sameDepth), autoId);
    p.release(sameDepth);
    p.release(auto);
    p.compare(D.SetDepthStencilSurface, [0]);
    p.retry(D.GetDepthStencilSurface, [], 4);
    p.get(D.GetDepthStencilSurface);
    p.compare(D.SetDepthStencilSurface, [rt], [number]);
    p.compare(D.SetDepthStencilSurface, [z], [depth]);
    p.release(z);
    const heldDepth = p.get(D.GetDepthStencilSurface);
    assert.equal(p.number(heldDepth), depth);
    p.release(heldDepth);
    p.compare(D.SetRenderTarget, [0, 0]);
    p.compare(D.SetRenderTarget, [4, rt], [4, number]);
    for (const index of [1, 2, 3, 0, 0])
    {
        restrict(p);
        assert.equal(p.compare(D.SetRenderTarget, [index, rt], [index, number]), 0);
        rectangles(p, index);
        const returned = p.get(D.GetRenderTarget, [index]);
        assert.equal(p.number(returned), number);
        p.release(returned);
        if (index > 1)
        {
            assert.equal(p.compare(D.SetRenderTarget, [index, 0]), 0);
            rectangles(p, index);
        }
    }
    p.release(rt);
    assert.equal(engine.counts(id, number, lo, hi), 0);
    assert.deepEqual([p.word(), p.word(BASE + 4)], [0, 2]);
    const again = p.get(D.GetRenderTarget, [1]);
    p.compare(D.SetDepthStencilSurface, [again], [number]);
    p.compare(D.SetRenderTarget, [1, 0]);
    p.release(again);
    const old = p.get(D.GetBackBuffer, [0, 0, 0]);
    assert.equal(p.number(old), backId);
    p.compare(D.SetRenderTarget, [0, old], [0, backId]);
    p.release(old);
    unchanged(env, INVALID, ()=>p.state(D.SetRenderTarget, [1, number]));
    assert.equal(engine.counts(id, autoId, lo, hi), 0);
    assert.equal(p.word(), 0);
    // A corrupted target cannot be read, replaced or retired by a reset.
    const words = new Uint32Array(arena.buffer, arena.byteOffset, arena.length / 4);
    const before = words.slice();
    assert.equal(p.state(D.SetRenderTarget, [3, backId]), 0);
    const cell = words.findIndex((value, i)=>value === backId && value !== before[i]);
    assert.ok(cell >= 0);
    words[cell] = depth;
    p.parameters();
    unchanged(env, INVALID, ()=>p.state(D.GetRenderTarget, [3]));
    unchanged(env, INVALID, ()=>p.state(D.SetRenderTarget, [3, 0]));
    unchanged(env, INVALID, ()=>p.state(D.Reset, [32, 24]));
    words[cell] = backId;
    assert.equal(p.state(D.SetRenderTarget, [3, 0]), 0);
    p.snapshot();
    // A level retains the parent texture. The returned identity includes the mip index.
    const args = [16, 8, 3, U.RENDERTARGET, F.A8R8G8B8, 0, p.ptr, 0];
    const hr = p.call(p.device, D.CreateTexture, args);
    assert.equal(hr, 0);
    assert.equal(engine.makeResource(id, D.CreateTexture, 16, 8, 1, 3, U.RENDERTARGET,
        F.A8R8G8B8, 0, 0, p.low(p.next), hi, 4096, lo, hi), hr);
    const texture = p.box.memory.guest.ptr(p.ptr);
    const tex = p.word();
    assert.equal(p.call(texture, 18, [2, p.ptr]), 0);
    assert.equal(engine.payload(id, tex, 18, 0, 2, 0, lo, hi), 0);
    const level = p.box.memory.guest.ptr(p.ptr);
    p.remember(level, tex);
    unchanged(env, INVALID, ()=>engine.payload(id, tex, 11, 0, 3, 0, lo, hi, 3,
        0, 0, 0, ALL, 1));
    surfaceOwner(p, level, texture, 2);
    p.compare(D.SetRenderTarget, [0, level], [0, tex, 0, 2]);
    rectangles(p);
    const same = p.get(D.GetRenderTarget, [0], 0, 2);
    p.release(same);
    unchanged(env, INVALID, ()=>p.state(D.SetRenderTarget, [1, tex, 1, 2]));
    unchanged(env, INVALID, ()=>p.state(D.SetRenderTarget, [1, tex, 0, 3]));
    unchanged(env, INVALID, ()=>p.state(D.GetRenderTarget, [0], 12, p.low(p.next), hi));
    p.release(level);
    assert.equal(engine.object(id, tex, 2), p.call(texture, 2, []));
    p.snapshot();
}

/** @param {Pair} p @param {number} left @param {number} top */
function move(p, left, top){
    p.moved.length = 0;
    p.bytes.fill(GUARD);
    const hr = p.call(p.device, D.SetCursorPosition, [left, top, 0]);
    p.mirror();
    if (p.moved.length)
    {
        p.expected.set(new Uint8Array(Int32Array.from(p.moved).buffer), BASE);
    }
    assert.equal(p.state(D.SetCursorPosition, [left, top, 1, 7, 13]), hr);
    assert.deepEqual(p.bytes, p.expected);
}

/** @param {Pair} p */
function cursor(p){
    const image = surface(p, D.CreateOffscreenPlainSurface, 16, 8, F.A8R8G8B8);
    surfaceOwner(p, image);
    const odd = surface(p, D.CreateOffscreenPlainSurface, 7, 8, F.A8R8G8B8);
    const rgb = surface(p, D.CreateOffscreenPlainSurface, 8, 8, F.X8R8G8B8);
    p.compare(D.ShowCursor, [1]);
    p.snapshot();
    for (const [pointer, x, y] of [[0, 0, 0], [odd, 2, 1], [image, 16, 0], [image, 3, 7],
        [rgb, 1, 0], [image, 0, 8], [image, 0, 0]])
    {
        p.compare(D.SetCursorProperties, [x, y, pointer], [x, y, p.number(pointer)]);
        p.compare(D.ShowCursor, [1]);
        p.snapshot();
        for (const [left, top] of [[7, 13], [-5, 9]])
        {
            move(p, left, top);
        }
    }
    p.compare(D.ShowCursor, [0]);
    p.compare(D.ShowCursor, [0]);
    p.release(odd);
    p.release(rgb);
    p.release(image);
    p.snapshot();
}

/** @param {Pair} p */
function cursorLifetime(p){
    const { env, id, wasm, head, engine } = p;
    const { lo, hi } = env;
    const placement = p.next;
    const rt = surface(p, D.CreateRenderTarget, 8, 8, F.A8R8G8B8);
    const number = p.number(rt);
    assert.equal(p.compare(D.GetAvailableTextureMem), 255 << 20);
    assert.equal(p.compare(D.SetCursorProperties, [1, 1, rt], [1, 1, number]), 0);
    assert.equal(engine.counts(id, number, lo, hi), 0);
    assert.deepEqual([p.word(), p.word(BASE + 4)], [1, 0]);
    p.release(rt);
    assert.equal(p.compare(D.GetAvailableTextureMem), 256 << 20);
    unchanged(env, INVALID, ()=>engine.counts(id, number, lo, hi));
    p.snapshot();
    assert.equal(p.compare(D.ShowCursor, [1]), 0);
    assert.equal(p.compare(D.ShowCursor, [1]), 1);
    p.snapshot();

    // Reuse the exact storage. The cursor token cannot resolve a new generation.
    p.next = placement;
    const rgb = surface(p, D.CreateRenderTarget, 8, 8, F.X8R8G8B8);
    const replacement = p.number(rgb);
    assert.notEqual(replacement, number);
    p.retry(D.SetCursorPosition, [-5, 9, 1, 7, 13], 8);
    move(p, -5, 9);
    assert.deepEqual(p.moved, [-5, 9]);
    unchanged(env, INVALID, ()=>p.state(D.SetCursorProperties, [1, 1, number]));
    assert.equal(p.compare(D.SetCursorProperties, [1, 1, rgb], [1, 1, replacement]), INVALID);
    p.snapshot();
    p.release(rgb);
    p.parameters();
    assert.equal(p.compare(D.Reset, [p.ptr], [32, 24]), 0);
    p.snapshot();

    const image = surface(p, D.CreateOffscreenPlainSurface, 8, 8, F.A8R8G8B8);
    for (const [width, height] of [[7, 8], [8, 7], [8, 8], [7, 7]])
    {
        p.screen.width = width;
        p.screen.height = height;
        assert.equal(wasm.profile9(head, id, width, height, 60, 17, 256 << 20), 0);
        const hr = p.compare(D.SetCursorProperties, [7, 7, image], [7, 7, p.number(image)]);
        assert.equal(hr, width === 8 && height === 8 ? 0 : INVALID);
        p.snapshot();
    }
    p.release(image);
    p.snapshot();
}

/** @param {Pair} p */
function missingCursor(p){
    const rt = surface(p, D.CreateRenderTarget, 8, 8, F.A8R8G8B8);
    assert.equal(p.compare(D.SetCursorProperties, [1, 1, rt], [1, 1, p.number(rt)]), INVALID);
    p.release(rt);
    assert.equal(p.compare(D.ShowCursor, [1]), 0);
    assert.equal(p.compare(D.ShowCursor, [1]), 0);
    p.snapshot();
}

/** @param {Pair} p */
function lossAndReset(p){
    const { env, id, wasm, head } = p;
    const { lo, hi } = env;
    const chain = p.get(D.GetSwapChain, [0]);
    const chainId = p.number(chain);
    p.get(D.GetSwapChain, [1]);
    const invoke = (/** @type {number} */ slot, index = 0, ready = ALL)=>
        wasm.chain9(head, id, chainId, slot, index, lo, hi, ready, 0, 0, 0) >>> 0;
    for (const slot of [1, 2])
    {
        assert.equal(invoke(slot), p.call(chain, slot, []));
    }
    unchanged(env, p.engine.needBytes + 4, ()=>invoke(C.GetDevice, 0, 3));
    assert.equal(invoke(C.GetDevice), p.call(chain, C.GetDevice, [p.ptr]));
    p.retainedDevice();
    p.bytes.fill(GUARD);
    p.mirror();
    assert.equal(invoke(C.GetBackBuffer, 1), p.call(chain, C.GetBackBuffer, [1, 0, p.ptr]));
    assert.deepEqual(p.bytes, p.expected);
    const present = ()=>{
        assert.equal(invoke(C.Present), p.call(chain, C.Present, [0, 0, 0, 0, 0]));
        p.compare(D.Present, [0, 0, 0, 0]);
        if (p.ex)
        {
            p.compare(D.PresentEx, [0, 0, 0, 0, 0]);
        }
    };
    present();
    const readChain = ()=>{
        const getters = [C.GetPresentParameters, C.GetDisplayMode];
        if (p.ex)
        {
            getters.push(C.GetLastPresentCount, C.GetPresentStats, C.GetDisplayModeEx);
        }
        for (const slot of getters)
        {
            p.bytes.fill(GUARD);
            const exMode = slot === C.GetDisplayModeEx;
            if (exMode)
            {
                p.put([24]);
            }
            p.mirror();
            const hr = p.call(chain, slot, exMode ? [p.ptr, 0] : [p.ptr]);
            assert.equal(invoke(slot), hr);
            assert.deepEqual(p.bytes, p.expected);
        }
    };
    unchanged(env, p.engine.needBytes + p.layout.SIZE,
        ()=>invoke(C.GetPresentParameters, 0, p.layout.SIZE - 1));
    readChain();
    const back = p.get(D.GetBackBuffer, [0, 0, 0]);
    const first = p.number(back);
    const container = (device = false)=>{
        p.bytes.set(guidBytes(device ? IID_IDirect3DDevice9 : IID_IDirect3DSwapChain9), MORE);
        p.mirror();
        const get = (ready = 4)=>p.engine.payload(id, first, 11, 0, 0, 0, lo, hi, ready);
        unchanged(env, p.engine.needBytes + 4, ()=>get(3));
        const hr = p.call(back, 11, [p.more, p.ptr]);
        assert.equal(get(), hr);
        assert.equal(hr, 0);
        assert.equal(p.word(), device ? id : chainId);
        if (device)
        {
            p.retainedDevice();
        }
        else
        {
            const pointer = p.box.memory.guest.ptr(p.ptr);
            assert.equal(p.number(pointer), chainId);
            p.release(pointer);
        }
    };
    container();
    unchanged(env, p.engine.needBytes + 4, ()=>invoke(C.GetBackBuffer, 0, 3));
    assert.equal(invoke(C.GetBackBuffer), p.call(chain, C.GetBackBuffer, [0, 1, p.ptr]));
    assert.equal(p.word(), first);
    const held = p.box.memory.guest.ptr(p.ptr);
    assert.equal(p.number(held), first);
    p.release(held);
    const depth = p.get(D.GetDepthStencilSurface);
    const firstDepth = p.number(depth);
    surfaceOwner(p, depth);
    const bind = (length = 3072)=>wasm.backing9(head, id, first, p.low(4096), hi,
        3072, length);
    env.frame.fill(GUARD, 4095, 7169);
    unchanged(env, p.engine.needBytes + 3072, ()=>wasm.backing9(head, id, first,
        0, 0, 0, 0));
    unchanged(env, p.engine.needBytes + 3072, ()=>bind(3071));
    unchanged(env, INVALID, ()=>wasm.backing9(head, id, first, env.arena.byteOffset, 0,
        3072, 3072));
    assert.equal(bind(), 0);
    unchanged(env, INVALID, bind);
    container();
    assert.ok(env.frame.subarray(4096, 7168).every(byte=>byte === 0));
    assert.equal(env.frame[4095], GUARD);
    assert.equal(env.frame[7168], GUARD);
    describe(p, back);
    unchanged(env, INVALID, ()=>p.state(D.GetDeviceCaps, [], 304, p.low(4096), hi));
    const reset = p.ex ? D.ResetEx : D.Reset;
    const attempt = (effect = 1, count = 0)=>{
        p.parameters(41, 12, count, effect);
        unchanged(env, p.engine.needBytes + p.layout.SIZE,
            ()=>p.state(reset, [32, 24], p.layout.SIZE - 1));
        const hr = p.compare(reset, p.ex ? [p.ptr, 0] : [p.ptr], [32, 24, 0]);
        p.snapshot();
        rectangles(p);
        readChain();
        return hr;
    };
    for (const slot of [D.EndScene, D.BeginScene, D.BeginScene, D.EndScene, D.BeginScene])
    {
        p.compare(slot);
        p.snapshot();
    }
    restrict(p);
    p.compare(D.SetDialogBoxMode, [1]);
    p.compare(D.BeginStateBlock);
    p.compare(D.SetRenderState, [7, 42]);
    assert.equal(attempt(3, 2), INVALID);
    assert.equal(attempt(), p.ex ? 0 : INVALID);
    describe(p, back);
    describe(p, depth);
    surfaceOwner(p, depth);
    if (p.ex)
    {
        const replacement = p.get(D.GetRenderTarget, [0]);
        assert.notEqual(p.number(replacement), first);
        p.release(replacement);
        container(true);
    }
    p.release(back);
    p.snapshot();
    if (!p.ex)
    {
        assert.equal(attempt(), INVALID);
    }
    p.release(depth);
    p.snapshot();
    assert.equal(attempt(1, 2), 0);
    unchanged(env, INVALID, ()=>p.engine.object(id, first, 1));
    unchanged(env, INVALID, ()=>p.engine.object(id, firstDepth, 1));
    unchanged(env, INVALID, ()=>p.engine.payload(id, first, 11, 0, 0, 0, lo, hi));
    const fresh = p.get(D.GetDepthStencilSurface);
    assert.notEqual(p.number(fresh), firstDepth);
    surfaceOwner(p, fresh);
    p.release(fresh);
    const second = p.get(D.GetBackBuffer, [0, 1, 0]);
    describe(p, second);
    p.release(second);
    p.compare(D.EndScene);
    p.compare(D.EndScene);
    if (p.ex)
    {
        assert.equal(attempt(5, 30), 0);
        assert.equal(attempt(5, 31), INVALID);
        const last = p.get(D.GetBackBuffer, [0, 29, 0]);
        p.release(last);
        p.parameters(41, 12, 1, 1, false);
        p.put([24, 42, 12, 60, 22, 1], MORE);
        const mode = p.low(MORE);
        unchanged(env, p.engine.needBytes + 24, ()=>p.state(reset, [], ALL, lo, hi, mode, 23));
        unchanged(env, INVALID, ()=>p.state(reset, [], ALL, lo, hi, lo + 1));
        p.compare(reset, [p.ptr, p.more], [32, 24, 1], mode);
    }
    for (const restorable of [false, true])
    {
        p.ref.injectDeviceLoss(restorable);
        assert.equal(p.engine.loss(id, +restorable), 0);
        p.snapshot();
        present();
        if (p.ex)
        {
            p.compare(D.CheckDeviceState, [0]);
        }
        p.parameters(31, 31, 1, 1, false);
        p.compare(D.Reset, [p.ptr], [32, 24, 1]);
        p.snapshot();
        attempt();
    }
    p.release(chain);
}

/** @param {Pair} p */
function extended(p){
    const { env, id, head, wasm } = p;
    for (const value of [-8, -7, 7, 8, 0, 1, 30, 31, 65535, 65536, ALL])
    {
        p.compare(D.SetGPUThreadPriority, [value]);
        p.compare(D.GetGPUThreadPriority, [p.ptr]);
        p.compare(D.SetMaximumFrameLatency, [value]);
        p.compare(D.GetMaximumFrameLatency, [p.ptr]);
        p.compare(D.CheckResourceResidency, [0, value], [value]);
        p.compare(D.WaitForVBlank, [value]);
    }
    for (const covered of [true, false])
    {
        p.ref.occlude(covered);
        p.covered = covered;
        assert.equal(wasm.occlude9(head, id, +covered), 0);
        p.snapshot();
        p.compare(D.CheckDeviceState, [0]);
        p.compare(D.CheckDeviceState, [FOCUS]);
        p.compare(D.PresentEx, [0, 0, 0, 0, 0]);
    }
    p.retry(D.GetGPUThreadPriority, [], 4);
    p.compare(D.GetGPUThreadPriority, [p.ptr]);
    p.retry(D.GetMaximumFrameLatency, [], 4);
    p.compare(D.GetMaximumFrameLatency, [p.ptr]);
    p.put([24]);
    unchanged(env, INVALID, ()=>p.state(D.GetDisplayModeEx, [], 0, env.lo, env.hi, env.lo + 23));
    unchanged(env, p.engine.needBytes + 4, ()=>p.state(D.GetDisplayModeEx, [], 24,
        env.lo, env.hi, p.low(MORE), 3));
    p.compare(D.GetDisplayModeEx, [0, p.ptr, p.more], [0], p.low(MORE));
    for (const slot of [D.CreateRenderTargetEx, D.CreateOffscreenPlainSurfaceEx,
        D.CreateDepthStencilSurfaceEx])
    {
        const format = slot === D.CreateDepthStencilSurfaceEx ? F.D16 : F.X8R8G8B8;
        assert.equal(surface(p, slot, 8, 8, format, 1), 0);
        assert.equal(surface(p, slot, 8, 8, F.UNKNOWN, 1), 0);
        assert.equal(surface(p, slot, 8, 8, F.UNKNOWN), 0);
        const pointer = surface(p, slot, 8, 8, format, 0x3800);
        assert.ok(pointer);
        surfaceOwner(p, pointer);
        p.release(pointer);
    }
    p.snapshot();
}

/** @param {Pair} p */
function queries(p){
    const { env, id, wasm, head } = p;
    const { lo, hi } = env;
    const pick = random(0xbadc0de);
    for (const type of [4, 7, 8, 9, 10, 12, 18, ALL])
    {
        const hr = p.call(p.device, D.CreateQuery, [type, 0]);
        unchanged(env, hr, ()=>p.state(D.CreateQuery, [type], 0, 0, 0));
        if (hr)
        {
            p.compare(D.CreateQuery, [type, p.ptr]);
            continue;
        }
        p.retry(D.CreateQuery, [type], 4);
        const pointer = p.get(D.CreateQuery, [type]);
        const number = p.number(pointer);
        const query = (/** @type {number} */ slot, a = 0, flags = 0, ready = ALL)=>
            wasm.query9(head, id, number, slot, a, flags, lo, hi, ready) >>> 0;
        for (const slot of [Q.GetType, Q.GetDataSize, 1, 2])
        {
            assert.equal(query(slot), p.call(pointer, slot, []));
        }
        unchanged(env, p.engine.needBytes + 4, ()=>query(Q.GetDevice, 0, 0, 3));
        assert.equal(query(Q.GetDevice), p.call(pointer, Q.GetDevice, [p.ptr]));
        p.retainedDevice();
        const length = type === 9 ? 8 : 4;
        unchanged(env, p.engine.needBytes + length, ()=>query(Q.GetData, 8, 0, length - 1));
        unchanged(env, INVALID, ()=>wasm.query9(head, id, number, Q.GetData, 8, 0,
            env.arena.byteOffset - length + 1, 0, 0));
        let phase = 0;
        for (let turn = 0; turn < 75; turn++)
        {
            if (turn)
            {
                const flags = turn < 5 ? [0, 2, 3, 1, 0][turn] : pick();
                const issueResult = p.call(pointer, Q.Issue, [flags]);
                assert.equal(query(Q.Issue, flags), issueResult);
                if (!issueResult)
                {
                    phase = flags & 2 ? 1 : 2;
                }
            }
            if (turn === 1)
            {
                p.parameters(19, 17);
                assert.equal(p.compare(D.Reset, [p.ptr], [32, 24, 0]), 0);
                p.snapshot();
            }
            const ref = p.box.publisher.objectAt(pointer);
            assert.equal(wasm.inspect9(head, id, number, lo, hi, 12), 0);
            assert.equal(p.word(), ref.measurement);
            assert.equal(p.word(BASE + 4), phase);
            assert.equal(p.word(BASE + 8), 0);
            const probe = p.call(pointer, Q.GetData, [0, 4, 0]);
            const result = wasm.query9(head, id, number, Q.GetData, 4, 0, 0, 0, 0);
            assert.equal(result >>> 0, probe);
            for (const size of [0, 1, 2, 3, 4, 5, 7, 8, 16])
            {
                const flush = pick(2);
                p.bytes.fill(GUARD);
                p.mirror();
                const expected = p.call(pointer, Q.GetData, [p.ptr, size, flush]);
                assert.equal(query(Q.GetData, size, flush), expected);
                assert.deepEqual(p.bytes, p.expected);
            }
        }
        assert.equal(query(2), p.call(pointer, 2, []));
        unchanged(env, INVALID, ()=>query(Q.GetData, 8));
        p.snapshot();
    }
    // A renderer's late completion cannot answer a later END.
    assert.equal(wasm.profile9(head, id, 800, 600, 60, 9, 256 << 20), 0);
    const pointer = p.get(D.CreateQuery, [9]);
    const number = p.number(pointer);
    const issue = ()=>wasm.query9(head, id, number, Q.Issue, 1, 0, 0, 0, 0);
    const poll = (flush = 0)=>wasm.query9(head, id, number, Q.GetData, 8, flush, lo, hi, 8);
    assert.equal(issue(), p.call(pointer, Q.Issue, [1]));
    assert.equal(issue(), p.call(pointer, Q.Issue, [1]));
    unchanged(env, INVALID, ()=>wasm.counted9(head, id, number, 1, 42, 0));
    unchanged(env, 1, ()=>poll());
    unchanged(env, 0x30000000, ()=>poll(1));
    assert.equal(wasm.counted9(head, id, number, 2, 9, 1), 0);
    unchanged(env, INVALID, ()=>wasm.counted9(head, id, number, 2, 42, 0));
    unchanged(env, p.engine.needBytes + 8, ()=>wasm.query9(head, id, number,
        Q.GetData, 8, 1, lo, hi, 7));
    assert.equal(poll(1), 0);
    assert.deepEqual([p.word(), p.word(BASE + 4)], [ALL, 0]);
    p.release(pointer);
}

for (const wide of [false, true])
{
    const width = wide ? 'memory64' : 'memory32';
    for (const ex of [false, true])
    {
        const api = ex ? '9Ex' : '9';
        const programs = { adapter, targets, lossAndReset, queries,
            ...ex ? { extended }
                : { configured, validate, colours, cursor, cursorLifetime, missingCursor } };
        for (const [label, run] of Object.entries(programs))
        {
            test(`${width} D3D${api} through the published seam - ${label}`, async t=>{
                const env = await world(wide, { devices: 2, blocks: 2 }, 65536);
                t.after(env.close);
                const pair = new Pair(env, ex, ex, run === configured, run !== missingCursor);
                run(pair);
                pair.close();
            });
        }
    }
}
