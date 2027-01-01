/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deviceRooms } from '../../cache/testing.fixture.js';
import { displayModes } from '../../win32/user32/display.js';
import { parseDeclaration } from '../d3d8/declaration.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { DirtyLevels } from '../d3d8/dirty-levels.js';
import { D3DERR_INVALIDCALL as INVALID, D3DFMT as F } from '../d3d9/constants.js';
import { elementsOfFvf } from '../d3d9/declaration.js';
import { createDirect3D8Seam } from '../seam/d3d8.js';
import { IDIRECT3D8_SLOTS, IDIRECT3DDEVICE8_SLOTS } from '../seam/vtables.js';
import { processAt } from '../seam/wide.fixture.js';
import { world } from './memory.fixture.js';

/** @typedef {Awaited<ReturnType<typeof world>>} World */
/** @typedef {Parameters<ReturnType<typeof createDirect3D8>['CreateDevice']>[1]} DeviceOut */
/** @typedef {NonNullable<DeviceOut['device']>} Device */
/** @typedef {readonly [string, number, string?][]} Slots */
/** @param {Slots} methods */
const slots = methods=>Object.fromEntries(methods.map(([name], i)=>[name, i + 3]));
const D = slots(IDIRECT3DDEVICE8_SLOTS);
const R = slots(IDIRECT3D8_SLOTS);
const HIGH = 2 ** 32;
const ALL = 0xffffffff;
const BASE = 5;
const MORE = 257;
const OUT = 513;
const END = 2048;
const GUARD = 0xa5;
const CLIENT = { width: 32, height: 24 };
const SCREEN = { width: 800, height: 600, bitsPerPixel: 32, displayWidth: 800,
    displayHeight: 600 };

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

class Pair {
    /** @param {World} env */
    constructor(env){
        this.env = env;
        this.engine = env.engine;
        /** @type {number} */
        this.head = env.engine.head;
        /** @type {World['engine']['native']} */
        this.wasm = env.engine.native;
        /** @type {Uint8Array} */
        this.bytes = env.frame.subarray(0, END);
        /** @type {DataView} */
        this.words = new DataView(this.bytes.buffer, this.bytes.byteOffset, END);
        this.box = processAt(env.hi ? 8 : 4, env.hi ? HIGH + 0x20000000 : 0x90000000);
        const { publisher, memory, allocate, base } = this.box;
        this.expected = this.box.far.subarray(0, END);
        this.ptr = base + BASE;
        this.more = base + MORE;
        this.out = base + OUT;
        const seam = createDirect3D8Seam({ publisher, memory, screen: ()=>SCREEN,
            cursor: ()=>{}, now: ()=>17, refresh: ()=>60,
            windowClientSize: ()=>CLIENT });
        const root = createDirect3D8({ ...deviceRooms(), allocate, guest: memory.guest });
        this.root = seam.publishRoot(root);
        /** @param {number} [ready] @param {number} [writable] @param {number} [out]
         * @returns {number} */
        const create = (ready = 52, writable = 4, out = this.low(OUT))=>
            this.wasm.create8(this.head, 0, 2, 0x10044, 64, 32, 24, env.lo, env.hi,
                ready, out, env.hi, writable) >>> 0;
        this.parameters();
        unchanged(env, env.engine.needBytes + 52, ()=>create(51));
        unchanged(env, env.engine.needBytes + 4, ()=>create(52, 3));
        unchanged(env, INVALID, ()=>create(52, 4, env.lo + 1));
        for (const effect of [0, 4])
        {
            this.parameters(effect);
            this.mirror();
            const hr = this.call(this.root, R.CreateDevice,
                [0, 2, 0x10044, 64, this.ptr, this.out]);
            assert.equal(create(), hr);
            assert.equal(hr, effect ? 0 : INVALID);
            assert.deepEqual(this.bytes.subarray(0, OUT), this.expected.subarray(0, OUT));
            if (hr)
            {
                assert.equal(this.word(OUT), 0);
                assert.equal(memory.guest.ptr(this.out), 0);
            }
        }
        this.id = this.word(OUT);
        this.device = memory.guest.ptr(this.out);
        this.ref = /** @type {Device} */ (publisher.objectAt(this.device));
        assert.ok(this.ref && this.id);
        assert.equal(this.wasm.profile9(this.head, this.id, 800, 600, 60, 17, 256 << 20), 0);
    }

    /** @param {number} offset @returns {number} */
    low(offset){
        return (this.bytes.byteOffset + offset) >>> 0;
    }

    /** @returns {number} */
    word(offset = BASE){
        return this.words.getUint32(offset, true);
    }

    /** @param {number[]} values */
    put(values, start = BASE){
        values.forEach((value, i)=>this.words.setUint32(start + i * 4, value, true));
    }

    parameters(effect = 1){
        this.bytes.fill(GUARD);
        this.put([0, 0, 22, 0, 0, effect, 0, 1, 1, 75, 1, 0, 1]);
    }

    mirror(){
        this.expected.set(this.bytes);
    }

    /** @param {number} ptr @param {number} slot @param {number[]} args */
    call(ptr, slot, args){
        /** @type {number} */
        const hr = this.box.call(ptr, slot, args);
        assert.equal(typeof hr, 'number', `synchronous slot ${slot}`);
        return hr >>> 0;
    }

    /** @param {number} slot @param {number[]} [words] */
    state(slot, words = [], ready = ALL, more = 0, available = ALL,
        lo = this.env.lo, hi = this.env.hi)
    {
        const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = words;
        return this.wasm.state8(this.head, this.id, slot, a, b, c, d, e, f, lo, hi, ready,
            more, more ? this.env.hi : 0, available) >>> 0;
    }

    /** @param {number} slot @param {number[]} [args] @param {number[]} [words] */
    compare(slot, args = [], words = args, more = 0){
        this.mirror();
        const hr = this.call(this.device, slot, args);
        const label = `device8 slot ${slot} with ${words}`;
        assert.equal(this.state(slot, words, ALL, more), hr, label);
        assert.deepEqual(this.bytes, this.expected, label);
        return hr;
    }

    /** @param {number} slot @param {number[]} [words] */
    read(slot, words = []){
        this.bytes.fill(GUARD);
        return this.compare(slot, [...words, this.ptr], words);
    }

    close(){
        this.compare(2);
        this.call(this.root, 2, []);
    }
}

/** @param {Pair} p */
function isolation(p){
    const { env, engine } = p;
    assert.equal(p.id, 1);
    assert.equal(engine.create(9, 0, 64, env.lo, env.hi), 0);
    const other = p.word();
    unchanged(env, INVALID, ()=>engine.device(p.id, 57, 7, 3));
    unchanged(env, INVALID, ()=>p.wasm.state8(p.head, other, 50, 7, 3, 0, 0, 0, 0,
        env.lo, env.hi, 4, 0, 0, 0));
    assert.equal(engine.device(other, 2), 0);
    // The device header starts after the four placement words. Corrupt its recording flag.
    const header = new DataView(env.arena.buffer, env.arena.byteOffset, 36);
    assert.equal(header.getUint32(32, true), 0);
    header.setUint32(32, 2, true);
    unchanged(env, INVALID, ()=>p.state(D.SetRenderState, [7, 1]));
    header.setUint32(32, 0, true);
    p.read(D.GetRenderState, [7]);
    for (const slot of [0, 6, 94, 95, 96, 97])
    {
        unchanged(env, 0x80004001, ()=>p.state(slot));
    }
}

/** @param {Pair} p */
function adapter(p){
    const { env, wasm, head, id } = p;
    const modes = displayModes(SCREEN);
    p.put(modes.flatMap(mode=>[mode.width, mode.height, mode.refresh]));
    assert.equal(wasm.modes9(head, env.lo, env.hi, modes.length, modes.length * 12), 0);
    /** @param {number} slot @param {number[]} args @param {number[]} words */
    function check(slot, args, words, ordinal = 0){
        p.bytes.fill(GUARD);
        p.mirror();
        const hr = p.call(p.root, slot, [ordinal, ...args]);
        const [a = 0, b = 0, c = 0, d = 0] = words;
        const owner = slot === R.GetDeviceCaps ? 0 : id;
        assert.equal(wasm.adapter8(head, owner, slot, ordinal, a, b, c, d,
            env.lo, env.hi, ALL) >>> 0, hr, `root8 ${slot} with ${words}`);
        assert.deepEqual(p.bytes, p.expected);
    }
    check(R.GetDeviceCaps, [1, p.ptr], []);
    check(R.GetAdapterDisplayMode, [p.ptr], []);
    check(R.GetAdapterModeCount, [], []);
    for (const ordinal of [0, 1])
    {
        check(R.GetAdapterMonitor, [], [], ordinal);
        check(R.GetAdapterIdentifier, [2, p.ptr], [2], ordinal);
    }
    for (const i of [0, modes.length - 1, modes.length, modes.length * 2 - 1, modes.length * 2])
    {
        check(R.EnumAdapterModes, [i, p.ptr], [i]);
    }
    const pick = random(0x875ab1);
    const formats = Object.values(F);
    for (let i = 0; i < 240; i++)
    {
        const fmt = formats[pick(formats.length)];
        const target = 21 + pick(5);
        const usage = [0, 1, 2, 4, 8, 0x400, 0x200, ALL][pick(8)];
        const kind = 1 + pick(7);
        const args = [target, usage, kind, fmt];
        check(R.CheckDeviceFormat, [1, ...args], args);
        check(R.CheckDeviceType, [1, target, fmt, i & 1], [target, fmt, i & 1]);
        check(R.CheckDepthStencilMatch, [1, 22, fmt, 75], [fmt, 75]);
        check(R.CheckDeviceMultiSampleType, [1, fmt, 1, i % 3], [i % 3]);
    }
    unchanged(env, env.engine.needBytes + 212, ()=>p.state(D.GetDeviceCaps, [], 211));
    for (const slot of [D.GetDeviceCaps, D.GetCreationParameters, D.GetDisplayMode])
    {
        p.read(slot);
    }
    for (const key of [0, 3, 4, ALL])
    {
        p.compare(D.GetInfo, [key, p.ptr, 32]);
    }
}

/** @param {Pair} p */
function states(p){
    const { env } = p;
    const pick = random(0xb88771);
    for (let i = 0; i <= 210; i++)
    {
        p.read(D.GetRenderState, [i]);
    }
    for (let i = 0; i <= 33; i++)
    {
        p.read(D.GetTextureStageState, [0, i]);
        p.read(D.GetTextureStageState, [7, i]);
    }
    p.read(D.ValidateDevice);
    p.read(D.GetMaterial);
    p.read(D.GetViewport);
    p.read(D.GetClipStatus);
    p.compare(D.ApplyStateBlock, [0]);
    p.read(D.EndStateBlock);
    p.read(D.CreateStateBlock, [4]);
    for (const kind of [1, 2, 3, 0])
    {
        if (kind)
        {
            assert.equal(p.read(D.CreateStateBlock, [kind]), 0);
        }
        else
        {
            p.compare(D.BeginStateBlock);
            p.compare(D.BeginStateBlock);
            p.compare(D.ApplyStateBlock, [0]);
            p.read(D.CreateStateBlock, [1]);
        }
        let block = p.word();
        for (let i = 0; i < 80; i++)
        {
            const state = pick(180);
            const stage = pick(9);
            const type = pick(34);
            p.compare(D.SetRenderState, [state, pick()]);
            p.read(D.GetRenderState, [state]);
            p.compare(D.SetTextureStageState, [stage, type, pick()]);
            p.read(D.GetTextureStageState, [stage, type]);
        }
        p.put([1, 2, 20, 17, 0, 0x3f800000]);
        p.compare(D.SetViewport, [p.ptr]);
        p.put([31, 0, 2, 1, 0, 0]);
        p.compare(D.SetViewport, [p.ptr]);
        p.put([1, 2, 3, 4]);
        for (const i of [0, 7, 31, 32])
        {
            p.compare(D.SetClipPlane, [i, p.ptr]);
        }
        p.compare(D.SetClipStatus, [p.ptr]);
        p.put(Array.from({ length: 26 }, (_, i)=>i ? 0x3f000000 + pick(65536) : 3));
        p.compare(D.SetLight, [5, p.ptr]);
        p.compare(D.LightEnable, [6, 1]);
        p.compare(D.SetMaterial, [p.ptr]);
        for (const index of [2, 3, 23, 24, 256, 511, 512])
        {
            p.compare(D.SetTransform, [index, p.ptr]);
        }
        if (!kind)
        {
            unchanged(env, p.engine.needBytes + 4, ()=>p.state(D.EndStateBlock, [], 3));
            assert.equal(p.read(D.EndStateBlock), 0);
            block = p.word();
        }
        for (const op of [D.ApplyStateBlock, D.CaptureStateBlock, D.ApplyStateBlock])
        {
            p.compare(op, [block]);
            for (const state of [7, 10, 30, 40, 47, 153, 164, 165, 173])
            {
                p.read(D.GetRenderState, [state]);
                p.compare(D.SetRenderState, [state, pick()]);
            }
            p.read(D.GetTextureStageState, [3, 13]);
            p.read(D.GetTransform, [256]);
            p.read(D.GetViewport);
            p.read(D.GetMaterial);
            p.read(D.GetClipStatus);
            p.read(D.GetClipPlane, [31]);
            for (const index of [5, 6])
            {
                p.read(D.GetLight, [index]);
                p.read(D.GetLightEnable, [index]);
                p.compare(D.LightEnable, [index, pick(2)]);
            }
        }
        p.compare(D.DeleteStateBlock, [block]);
        p.compare(D.ApplyStateBlock, [block]);
        p.compare(D.DeleteStateBlock, [block]);
    }
    p.read(D.ValidateDevice);
    p.put(Array.from({ length: 16 }, (_, i)=>i % 5 ? 0 : 0x3f800000));
    p.compare(D.MultiplyTransform, [256, p.ptr]);
    p.read(D.GetTransform, [256]);
    unchanged(env, INVALID, ()=>p.state(D.SetMaterial, [], 68, 0, 0, p.head * 4, 0));
    unchanged(env, p.engine.needBytes + 68, ()=>p.state(D.SetMaterial, [], 67));
    p.compare(D.SetMaterial, [p.ptr]);
    p.read(D.GetMaterial);
    p.put(Array.from({ length: 256 }, ()=>pick()));
    p.compare(D.SetPaletteEntries, [37, p.ptr]);
    p.put(Array.from({ length: 256 }, ()=>pick() | 0xff000000));
    p.compare(D.SetPaletteEntries, [37, p.ptr]);
    p.compare(D.SetCurrentTexturePalette, [37]);
    p.read(D.GetCurrentTexturePalette);
    p.read(D.GetPaletteEntries, [37]);
    p.put(Array.from({ length: 384 }, ()=>pick()));
    p.compare(D.SetGammaRamp, [0, p.ptr]);
    p.read(D.GetGammaRamp);
    if (env.hi)
    {
        const { run, place } = env;
        const start = HIGH - 3;
        run.reach(place, start - place - 1, start - place + 1537);
        const span = new Uint8Array(run.memory.buffer, start - 1, 1538);
        span.fill(GUARD);
        unchanged(env, p.engine.needBytes + 1536,
            ()=>p.state(D.GetGammaRamp, [], 1535, 0, 0, start, 0));
        assert.ok(span.every(byte=>byte === GUARD));
        assert.equal(p.state(D.GetGammaRamp, [], 1536, 0, 0, start, 0), 0);
        assert.deepEqual(span, p.expected.subarray(BASE - 1, BASE + 1537));
    }
}

/** @param {Pair} p */
function reset(p){
    p.parameters();
    unchanged(p.env, p.engine.needBytes + 52, ()=>p.state(D.Reset, [32, 24], 51));
    const hr = p.compare(D.Reset, [p.ptr], [32, 24]);
    p.compare(D.TestCooperativeLevel);
    return hr;
}

/** @param {Pair} p */
function loss(p){
    p.compare(D.BeginStateBlock);
    p.compare(D.SetRenderState, [30, 0xff]);
    assert.equal(reset(p), 0);
    p.read(D.EndStateBlock);
    const block = p.word();
    p.compare(D.ApplyStateBlock, [block]);
    p.read(D.GetRenderState, [30]);
    p.compare(D.DeleteStateBlock, [block]);
    for (const restorable of [true, false])
    {
        p.ref.injectDeviceLoss(restorable);
        assert.equal(p.engine.loss(p.id, +restorable), 0);
        p.compare(D.TestCooperativeLevel);
        reset(p);
    }
}

const DECL = [0x20000000, 0x40020000, ALL];
const VS = [0xfffe0101, 1, 0xc00f0000, 0x90e40000, 0xffff];
const PS = [0xffff0101, 1, 0x800f0000, 0xa0e40000, 0xffff];

/** @param {Pair} p @param {number[]} decl @param {number[]} code */
function shader(p, decl, code, expected = 0){
    const { env, wasm, head, id } = p;
    const slot = decl.length ? D.CreateVertexShader : D.CreatePixelShader;
    const n = decl.length * 4;
    const m = code.length * 4;
    p.bytes.fill(GUARD);
    p.put(decl);
    p.put(code, MORE);
    const make = (ready = n, available = m, writable = 4, out = p.low(OUT))=>
        wasm.program8(head, id, slot, decl.length, n ? env.lo : 0, n ? env.hi : 0,
            ready, code.length, m ? p.low(MORE) : 0, m ? env.hi : 0, available,
            out, env.hi, writable) >>> 0;
    if (n)
    {
        unchanged(env, p.engine.needBytes + n, ()=>make(n - 1));
    }
    if (m)
    {
        unchanged(env, p.engine.needBytes + m, ()=>make(n, m - 1));
    }
    unchanged(env, p.engine.needBytes + 4, ()=>make(n, m, 3));
    unchanged(env, INVALID, ()=>make(n, m, 4, n ? env.lo : p.low(MORE)));
    p.mirror();
    const args = n ? [p.ptr, m ? p.more : 0, p.out, 0] : [p.more, p.out];
    assert.equal(p.call(p.device, slot, args), expected);
    assert.equal(make(), expected);
    assert.deepEqual(p.bytes, p.expected);
    return p.word(OUT);
}

/** @param {Pair} p @param {number} handle @param {number[]} [tokens] */
function elements(p, handle, tokens){
    const { env } = p;
    const entries = tokens ? parseDeclaration(tokens).elements : elementsOfFvf(handle);
    assert.ok(entries);
    const words = entries.flatMap(e=>[e.Stream | e.Offset << 16,
        e.Type | e.Method << 8 | e.Usage << 16 | e.UsageIndex << 24]);
    words.push(255, 17);
    const length = words.length * 4;
    const call = (ready = length)=>p.wasm.elements8(p.head, p.id, handle, env.lo, env.hi, ready);
    p.bytes.fill(GUARD);
    unchanged(env, p.engine.needBytes + length, ()=>call(length - 1));
    p.put(words);
    p.mirror();
    p.bytes.fill(GUARD);
    assert.equal(call(), 0);
    assert.deepEqual(p.bytes, p.expected);
}

/** @param {Pair} p @param {number} slot @param {number} start @param {number} count */
function registers(p, slot, start, count){
    return p.compare(slot, [start, p.ptr, count], [start, count]);
}

/** @param {Pair} p */
function shaders(p){
    const { env } = p;
    const decl = [0x20000000, 0x40020000, 0x50020000, 0x40040005,
        0x82000003, 0x3f800000, 0x40000000, 0, 0, ALL];
    shader(p, [0x20000000, 0x40020001, ALL], VS, INVALID);
    shader(p, [0x20000000, 0x40020000, 0x40020000, ALL], [], INVALID);
    const vs = shader(p, decl, VS);
    const ps = shader(p, [], PS);
    const fixed = shader(p, DECL, []);
    elements(p, vs, decl);
    elements(p, fixed, DECL);
    for (const fvf of [2, 0x144, 0x252, 0x100d2])
    {
        elements(p, fvf);
    }
    for (const [slot, handle] of [[81, vs], [82, vs], [93, ps], [82, fixed]])
    {
        p.bytes.fill(GUARD);
        p.compare(slot, [handle, 0, p.ptr], [handle]);
        const size = p.word();
        if (size && size < 128)
        {
            p.put([size - 1]);
            p.compare(slot, [handle, p.more, p.ptr], [handle], p.low(MORE));
            p.put([size]);
            unchanged(env, p.engine.needBytes + size, ()=>p.state(slot, [handle], 4,
                p.low(MORE), size - 1));
            unchanged(env, INVALID, ()=>p.state(slot, [handle], 4, env.lo + 1));
            p.compare(slot, [handle, p.more, p.ptr], [handle], p.low(MORE));
        }
    }
    unchanged(env, p.engine.needBytes + 16, ()=>p.state(79, [3, 1], 15));
    p.put([0, 1, 2, 3]);
    registers(p, 79, 3, 1);
    p.compare(D.SetVertexShader, [ps]);
    p.compare(D.SetPixelShader, [vs]);
    p.compare(D.SetVertexShader, [vs]);
    p.bytes.fill(GUARD);
    registers(p, 80, 3, 1);
    p.put([7, 8, 9, 10]);
    registers(p, 79, 3, 1);
    p.compare(D.BeginStateBlock);
    p.compare(D.SetVertexShader, [vs]);
    p.compare(D.SetPixelShader, [ps]);
    p.bytes.fill(GUARD);
    registers(p, 80, 3, 1);
    p.read(D.EndStateBlock);
    const block = p.word();
    p.compare(D.ApplyStateBlock, [block]);
    registers(p, 80, 3, 1);
    p.compare(D.SetVertexShader, [vs]);
    registers(p, 80, 3, 1);
    const pick = random(0xb9c16);
    for (const [slot, limit] of [[79, 256], [91, 8]])
    {
        for (const start of [0, 3, limit - 2, limit - 1, limit, ALL])
        {
            p.put(Array.from({ length: 8 }, ()=>pick(0x7f000000)));
            registers(p, slot, start, 2);
            p.bytes.fill(GUARD);
            registers(p, slot + 1, start, 2);
        }
    }
    const up = D.DrawPrimitiveUP;
    const prepare = (count = 1)=>p.wasm.prepare8(p.head, p.id, up, 4, count,
        0, 0, 3, 12, 101, 0, env.lo, env.hi, 36, 0, 0, 0, p.low(OUT), env.hi, 96);
    unchanged(env, p.call(p.device, up, [4, 1, p.ptr, 12]), prepare);
    unchanged(env, p.call(p.device, up, [4, 0, p.ptr, 12]), ()=>prepare(0));
    p.compare(D.BeginScene);
    for (const handle of [vs, fixed, 2, 0x144])
    {
        p.compare(D.SetVertexShader, [handle]);
        draw(p, 72);
    }
    p.compare(D.EndScene);
    p.compare(D.DeleteVertexShader, [vs]);
    p.compare(D.DeleteVertexShader, [vs]);
    p.compare(D.DeletePixelShader, [ps]);
    p.compare(D.ApplyStateBlock, [block]);
    p.read(D.GetVertexShader);
    p.read(D.GetPixelShader);
    p.compare(D.DeleteStateBlock, [block]);
    p.compare(D.DeleteVertexShader, [fixed]);
    p.compare(D.SetVertexShader, [2]);
    p.compare(D.SetPixelShader, [0]);
}

/** @param {Pair} p @param {number} slot */
function draw(p, slot, vb = 0, ib = 0){
    const { env } = p;
    p.read(D.GetVertexShader);
    const vertex = p.word();
    const up = slot >= 72;
    const indexed = !!(slot & 1);
    const prep = (v = 36, i = 6, out = 96, dest = p.low(OUT))=>
        p.wasm.prepare8(p.head, p.id, slot, 4, 1, 0, 0, 3, 12, 101, 0,
            env.lo, env.hi, v, p.low(MORE), env.hi, i, dest, env.hi, out) >>> 0;
    p.bytes.fill(GUARD);
    p.put([0x10000, 2], MORE);
    if (up)
    {
        unchanged(env, p.engine.needBytes + 36, ()=>prep(35));
        unchanged(env, INVALID, ()=>prep(36, 6, 96, env.lo + 1));
        if (indexed)
        {
            unchanged(env, p.engine.needBytes + 6, ()=>prep(36, 5));
        }
    }
    unchanged(env, p.engine.needBytes + 96, ()=>prep(36, 6, 95));
    const args = slot === 70 ? [4, 0, 1] : slot === 71 ? [4, 0, 3, 0, 1]
        : slot === 72 ? [4, 1, p.ptr, 12] : [4, 0, 3, 1, p.more, 101, p.ptr, 12];
    const stage = p.ref.stageProcessing;
    p.mirror();
    const hr = p.call(p.device, slot, args);
    assert.equal(hr, 0);
    assert.equal(prep(), hr);
    const actual = p.bytes.slice();
    p.bytes.fill(GUARD, OUT);
    assert.deepEqual(p.bytes, p.expected);
    const inputs = up && indexed;
    const record = [slot, 4, 3, 0, 0, 3, vb, up || vb ? 12 : 0, ib,
        ib ? 7 : 0, inputs || ib ? 101 : 0, stage.fvf, stage.vertexShader,
        stage.pixelShader, stage.fixedFunctionLayout ? vertex : 0,
        +(up || !!(vb && (!indexed || ib))), up ? env.lo : 0, up ? env.hi : 0,
        up ? 36 : 0, inputs ? p.low(MORE) : 0, inputs ? env.hi : 0, inputs ? 6 : 0,
        vertex, +stage.fixedFunctionVertex];
    p.put(record, OUT);
    assert.deepEqual(actual, p.bytes);
}

/** @typedef {ReturnType<typeof import('../d3d9/resources.js').createTexture>} Flat */
/** @typedef {{ ptr: number, number: number }} ObjectPair */

/** @param {Pair} p @param {ObjectPair} item */
function release(p, item){
    const hr = p.call(item.ptr, 2, []);
    assert.equal(p.engine.object(p.id, item.number, 2), hr);
}

// The guest receives an interface pointer. Its engine identity is one DWORD.
class Resource {
    /** @param {Pair} p @param {number} offset @param {number} slot @param {number[]} args
     * @param {number[]} shape @param {number} size */
    constructor(p, offset, slot, args, shape, size){
        const { env } = p;
        const [w, h, d, mipCount, usage, format, pool, options = 0] = shape;
        this.slot = slot;
        this.at = env.frame.byteOffset + offset;
        this.data = env.frame.subarray(offset, offset + size);
        this.data.fill(GUARD);
        this.size = size;
        this.cube = slot === D.CreateCubeTexture;
        this.volume = slot === D.CreateVolumeTexture;
        this.flat = slot <= D.CreateCubeTexture;
        this.buffer = slot === D.CreateVertexBuffer || slot === D.CreateIndexBuffer;
        p.bytes.fill(GUARD);
        const make = (ready = size, dest = env.lo)=>p.engine.makeResource(p.id, slot,
            w, h, d, mipCount, usage, format, pool, options, p.low(offset), env.hi, size,
            dest, env.hi, 4, ready);
        unchanged(env, p.engine.needBytes + size, ()=>make(size - 1));
        unchanged(env, INVALID, ()=>make(size, p.low(offset)));
        p.mirror();
        const hr = p.call(p.device, slot, [...args, p.ptr]);
        assert.equal(hr, 0, `create ${slot} with ${args}`);
        assert.equal(make(), hr);
        this.number = p.word();
        this.ptr = p.box.memory.guest.ptr(p.ptr);
        assert.ok(this.number && this.ptr);
        assert.ok(this.data.every(b=>b === 0));
        const ref = p.box.publisher.objectAt(this.ptr);
        this.base = this.volume ? 0 : this.flat ? /** @type {Flat} */ (ref).levelBase(0, 0)
            : /** @type {{ base: number }} */ (ref).base;
        assert.ok(this.base || this.volume);
        this.describe(p);
    }

    /** @param {Pair} p */
    describe(p, level = 0){
        const { env } = p;
        const slot = this.flat ? 14 : this.buffer ? 13 : 8;
        const length = this.buffer ? this.slot === 23 ? 24 : 20 : 32;
        const desc = (ready = length)=>p.engine.payload(p.id, this.number, slot,
            0, level, 0, env.lo, env.hi, ready);
        p.bytes.fill(GUARD);
        unchanged(env, p.engine.needBytes + length, ()=>desc(length - 1));
        p.mirror();
        assert.equal(desc(), p.call(this.ptr, slot, this.flat ? [level, p.ptr] : [p.ptr]));
        assert.deepEqual(p.bytes, p.expected);
    }

    /** @param {Pair} p */
    check(p){
        assert.deepEqual(this.data, p.box.memory.readMemory(this.base, this.size));
    }

    /** @param {Pair} p */
    write(p){
        const pick = random(this.slot * 789);
        for (let i = 0; i < this.size; i++)
        {
            this.data[i] = pick(256);
        }
        p.box.memory.writeMemory(this.base, this.data);
    }

    /** @param {Pair} p */
    take(p, face = 0){
        const ref = /** @type {Flat} */ (p.box.publisher.objectAt(this.ptr));
        const r = ref.takeDirtyRegion(face);
        p.bytes.fill(GUARD);
        p.put(r ? [r.left, r.top, r.right, r.bottom, 0, 1] : [0, 0, 0, 0, 0, 0]);
        p.mirror();
        p.bytes.fill(GUARD);
        const { env } = p;
        const take = (ready = 24)=>p.engine.resourceInfo(p.id, this.number, face,
            0, 1, env.lo, env.hi, ready);
        unchanged(env, p.engine.needBytes + 24, ()=>take(23));
        assert.equal(take(), 0);
        assert.deepEqual(p.bytes, p.expected);
    }
}

/** @param {Pair} p @param {number} slot @param {ObjectPair | null} expected */
function binding(p, slot, expected){
    const { env } = p;
    const second = slot === 84 || slot === 86;
    const args = slot === 84 || slot === 60 ? [0, p.ptr] : [p.ptr];
    const other = second ? p.low(MORE) : 0;
    if (second)
    {
        args.push(p.more);
        unchanged(env, p.engine.needBytes + 4, ()=>p.state(slot, [], 4, other, 3));
        unchanged(env, INVALID, ()=>p.state(slot, [], 4, env.lo + 1));
    }
    p.bytes.fill(GUARD);
    p.mirror();
    assert.equal(p.call(p.device, slot, args), 0);
    assert.equal(p.state(slot, [], 4, other), 0);
    assert.equal(p.box.memory.guest.ptr(p.ptr), expected?.ptr ?? 0);
    assert.equal(p.word(), expected?.number ?? 0);
    p.bytes.fill(GUARD, BASE, BASE + 4);
    p.expected.fill(GUARD, BASE, BASE + (env.hi ? 8 : 4));
    assert.deepEqual(p.bytes, p.expected);
    if (expected)
    {
        release(p, expected);
    }
}

/** @param {Pair} p */
function buffers(p){
    const { env } = p;
    const vb = new Resource(p, 4096, 23, [128, 0, 2, 1], [128, 1, 1, 1, 0, 2, 1], 128);
    const ib = new Resource(p, 8192, 24, [64, 0, 101, 1], [64, 1, 1, 1, 0, 101, 1], 64);
    for (const item of [vb, ib])
    {
        for (const [offset, size, flags] of [[4, 12, 16], [6, 0, 0], [item.size, 1, 0]])
        {
            p.bytes.fill(GUARD);
            const lock = (resident = item.size)=>p.engine.payload(p.id, item.number, 11,
                offset, size, flags, env.lo, env.hi, ALL, 0, 0, 0, resident);
            if (offset < item.size)
            {
                unchanged(env, p.engine.needBytes + (size ? offset + size : item.size),
                    ()=>lock(0));
            }
            p.mirror();
            const hr = p.call(item.ptr, 11, [offset, size, p.ptr, flags]);
            assert.equal(lock(), hr);
            if (!hr)
            {
                assert.equal(p.box.memory.guest.ptr(p.ptr), item.base + offset);
                assert.equal(p.word() + (env.hi ? HIGH * p.word(BASE + 4) : 0), item.at + offset);
                p.bytes.set(p.expected.subarray(BASE, BASE + (env.hi ? 8 : 4)), BASE);
            }
            assert.deepEqual(p.bytes, p.expected);
        }
        item.write(p);
        for (let i = 0; i < 3; i++)
        {
            assert.equal(p.engine.payload(p.id, item.number, 12), p.call(item.ptr, 12, []));
            item.check(p);
        }
    }
    p.compare(D.SetVertexShader, [2]);
    p.compare(D.SetStreamSource, [0, vb.ptr, 12], [0, vb.number, 12]);
    p.compare(D.SetIndices, [ib.ptr, 7], [ib.number, 7]);
    p.read(D.CreateStateBlock, [1]);
    const block = p.word();
    p.compare(D.SetStreamSource, [0, 0, 77]);
    p.compare(D.SetIndices, [0, ALL]);
    binding(p, 84, null);
    binding(p, 86, null);
    p.compare(D.ApplyStateBlock, [block]);
    binding(p, 84, vb);
    binding(p, 86, ib);
    p.compare(D.BeginScene);
    draw(p, 70, vb.number);
    draw(p, 71, vb.number, ib.number);
    draw(p, 72);
    binding(p, 84, null);
    binding(p, 86, ib);
    draw(p, 73);
    binding(p, 86, null);
    p.compare(D.EndScene);
    p.compare(D.DeleteStateBlock, [block]);
    release(p, vb);
    release(p, ib);
}

/** @param {Pair} p @param {Resource} item @param {number[]} rect */
function locks(p, item, rect, face = 0, level = 0, flags = 0, refused = false){
    const { env } = p;
    const prefix = item.cube ? [face, level] : item.flat ? [level] : [];
    const slot = item.flat ? 16 : 9;
    const ptr = item.volume ? 8 : 4;
    const length = rect.length * 4;
    const area = length ? p.low(MORE) : 0;
    p.bytes.fill(GUARD);
    p.put(rect, MORE);
    const lock = (view = 0, ready = length, resident = item.size, input = area)=>
        p.engine.payload(p.id, item.number, slot, face, level, flags,
            env.lo, env.hi, ALL, input, length ? env.hi : 0, ready, resident, view);
    const args = [...prefix, p.ptr, length ? p.more : 0, flags];
    if (length)
    {
        unchanged(env, p.engine.needBytes + length, ()=>lock(2, length - 1));
        unchanged(env, INVALID, ()=>lock(2, length, item.size, env.lo + 1));
    }
    const fail = ()=>{
        p.bytes.fill(GUARD, 0, MORE);
        p.mirror();
        assert.equal(p.call(item.ptr, slot, args), INVALID);
        assert.equal(lock(2), INVALID);
        assert.deepEqual(p.bytes, p.expected);
    };
    if (refused)
    {
        fail();
        return;
    }
    unchanged(env, p.engine.needBytes + item.size, ()=>lock(0, length, item.size - 1));
    if (env.hi)
    {
        unchanged(env, INVALID, ()=>lock(2));
    }
    p.mirror();
    assert.equal(p.call(item.ptr, slot, args), 0);
    assert.equal(lock(), 0);
    const offset = env.hi ? 8 : ptr;
    const bits = p.word(BASE + offset) + (env.hi ? HIGH * p.word(BASE + offset + 4) : 0);
    const reference = new DataView(p.expected.buffer, p.expected.byteOffset).getUint32(
        BASE + ptr, true);
    if (!item.base)
    {
        assert.equal(length, 0);
        item.base = reference;
    }
    assert.equal(bits - item.at, reference - item.base);
    assert.ok(bits >= item.at && bits < item.at + item.size);
    p.bytes.fill(GUARD, BASE + offset, BASE + offset + (env.hi ? 8 : 4));
    p.expected.fill(GUARD, BASE + ptr, BASE + ptr + 4);
    assert.deepEqual(p.bytes, p.expected);
    fail();
    if (item.cube)
    {
        assert.equal(p.call(item.ptr, 15, [face, level, p.out]), 0);
        const surface = p.box.memory.guest.ptr(p.out);
        assert.equal(p.engine.payload(p.id, item.number, 15, face, level, 0,
            p.low(OUT), env.hi, 4), 0);
        assert.equal(p.word(OUT), item.number);
        p.bytes.fill(GUARD);
        p.mirror();
        assert.equal(p.call(surface, 9, [p.ptr, 0, 0]), INVALID);
        assert.equal(p.engine.payload(p.id, item.number, 9, face, level, 0, env.lo,
            env.hi, 8, 0, 0, 0, ALL, 3), INVALID);
        assert.deepEqual(p.bytes, p.expected);
        assert.equal(p.engine.payload(p.id, item.number, 10, face, level, 0, 0,
            0, 0, 0, 0, 0, ALL, 1), p.call(surface, 10, []));
        release(p, { ptr: surface, number: item.number });
    }
    else
    {
        assert.equal(p.engine.payload(p.id, item.number, slot + 1, face, level),
            p.call(item.ptr, slot + 1, prefix));
    }
    assert.equal(p.engine.payload(p.id, item.number, slot + 1, face, level),
        p.call(item.ptr, slot + 1, prefix));
    item.check(p);
}

/** @param {Pair} p @param {Resource} item */
function levels(p, item){
    const { env } = p;
    const ref = new DirtyLevels(12);
    ref.addFresh();
    const dirty = (place = 0, action = 0, ready = 28)=>p.wasm.dirty8(p.head, p.id,
        item.number, place >> 1, place & 1, action, env.lo, env.hi, ready) >>> 0;
    /** @param {number} place */
    function check(place){
        const part = ref.part(place);
        const state = part ? 1 : ref.fresh(place) ? 3 : ref.next(place) === place ? 2 : 0;
        p.bytes.fill(GUARD);
        p.put([ref.size, ref.next(place), state | +ref.unsent(place) << 2,
            part?.left ?? 0, part?.top ?? 0, part?.right ?? 0, part?.bottom ?? 0]);
        p.mirror();
        p.bytes.fill(GUARD);
        assert.equal(dirty(place), 0);
        assert.deepEqual(p.bytes, p.expected);
    }
    unchanged(env, p.engine.needBytes + 28, ()=>dirty(0, 0, 27));
    check(0);
    ref.sent(0);
    assert.equal(dirty(0, 1), 0);
    check(0);
    ref.given(0);
    assert.equal(dirty(0, 2), 0);
    check(0);
    ref.clear();
    assert.equal(dirty(0, 3), 0);
    const pick = random(0xbabe);
    for (let i = 0; i < 12; i++)
    {
        const place = pick(12);
        const face = place >> 1;
        const left = pick(3);
        const flags = [0, 16, 0x8000][pick(3)];
        item.take(p, face);
        locks(p, item, [left, 1, 4, 3], face, place & 1, flags);
        if (!flags)
        {
            ref.add(place, { left, top: 1, right: 4, bottom: 3 });
        }
        check(place);
        item.take(p, face);
    }
    ref.addAll();
    assert.equal(dirty(0, 4), 0);
    check(11);
    ref.clear();
    assert.equal(dirty(0, 3), 0);
    cubeCopies(p, item, ref, check);
}

/** @param {Pair} p */
function textures(p){
    const { env } = p;
    for (const [slot, format, cleared] of [[20, 0, 0], [20, 22, 1], [27, 0, 1]])
    {
        p.bytes.fill(GUARD);
        const make = (ready = 4)=>p.engine.makeResource(p.id, slot, 8, 8, 1, 1,
            slot === 20 ? 8 : 0, format, 2, 0, 0, 0, 0, env.lo, env.hi, ready);
        p.mirror();
        const args = slot === 20 ? [8, 8, 1, 8, format, 2, p.ptr] : [8, 8, format, p.ptr];
        if (cleared)
        {
            unchanged(env, p.engine.needBytes + 4, ()=>make(3));
        }
        assert.equal(make(), p.call(p.device, slot, args));
        assert.equal(p.word(), cleared ? 0 : 0xa5a5a5a5);
        if (cleared && env.hi)
        {
            assert.equal(p.box.memory.guest.ptr(p.ptr), 0);
            p.expected.fill(GUARD, BASE + 4, BASE + 8);
        }
        assert.deepEqual(p.bytes, p.expected);
    }
    const cube = new Resource(p, 4096, 22, [8, 2, 0, 22, 1], [8, 8, 1, 2, 0, 22, 1], 1920);
    cube.describe(p, 1);
    for (const slot of [7, 8, 10, 11, 12, 13])
    {
        const args = slot === 7 || slot === 11 ? [ALL] : [];
        const hr = p.call(cube.ptr, slot, args);
        assert.equal(p.engine.payload(p.id, cube.number, slot, args[0] ?? 0), hr);
    }
    locks(p, cube, [0, 0, 9, 8], 4, 0, 0, true);
    locks(p, cube, [], 6, 0, 0, true);
    locks(p, cube, [], 1, 2, 0, true);
    levels(p, cube);
    p.compare(D.SetTexture, [0, cube.ptr], [0, cube.number]);
    binding(p, 60, cube);
    p.compare(D.SetTexture, [0, 0]);
    release(p, cube);
    const volume = new Resource(p, 8192, 21, [4, 4, 4, 1, 0, 22, 1],
        [4, 4, 4, 1, 0, 22, 1], 256);
    locks(p, volume, []);
    locks(p, volume, [1, 1, 3, 3, 1, 3]);
    locks(p, volume, [1, 1, 3, 3, 3, 5], 0, 0, 0, true);
    release(p, volume);
    const src = new Resource(p, 12288, 20, [8, 8, 1, 0, 22, 2], [8, 8, 1, 1, 0, 22, 2], 256);
    const dst = new Resource(p, 16384, 20, [8, 8, 1, 0, 22, 0], [8, 8, 1, 1, 0, 22, 0], 256);
    src.take(p);
    locks(p, src, [1, 2, 4, 6]);
    src.write(p);
    const update = (read = 256, write = 256)=>p.state(29, [src.number, dst.number],
        read, 0, write);
    unchanged(env, p.engine.needBytes + 256, ()=>update(255));
    unchanged(env, p.engine.needBytes + 256, ()=>update(256, 255));
    p.compare(D.UpdateTexture, [src.ptr, dst.ptr], [src.number, dst.number]);
    src.take(p);
    dst.check(p);
    p.put([2, 1, 5, 6]);
    const add = (n = 16)=>p.engine.payload(p.id, src.number, 18, 0, 0, 0, 0, 0, 0,
        env.lo, env.hi, n);
    unchanged(env, p.engine.needBytes + 16, ()=>add(15));
    p.mirror();
    assert.equal(add(), p.call(src.ptr, 18, [p.ptr]));
    assert.deepEqual(p.bytes, p.expected);
    src.take(p);
    release(p, src);
    release(p, dst);
}

/**
 * Both views share one allocation. Even a move to the same address needs both grants.
 * @param {Pair} p @param {Resource} item @param {number} count
 */
function sameStorage(p, item, count, expected = 0, src = item.ptr, dst = item.ptr,
    sf = 0, sl = 0, df = 0, dl = 0)
{
    const { env } = p;
    const { size, number } = item;
    const copy = (read = size, write = size, n = count * 16, m = count * 8,
        rect = env.lo, point = p.low(MORE))=>
        p.wasm.copy_rects8(p.head, p.id, number, sf, sl, number, df, dl, count,
            rect, env.hi, n, point, env.hi, m, read, write) >>> 0;
    if (expected === 0)
    {
        if (count)
        {
            unchanged(env, p.engine.needBytes + count * 16, ()=>copy(size, size, count * 16 - 1));
            unchanged(env, p.engine.needBytes + count * 8,
                ()=>copy(size, size, count * 16, count * 8 - 1));
            unchanged(env, INVALID, ()=>copy(size, size, ALL, ALL, item.at >>> 0));
            unchanged(env, INVALID, ()=>copy(size, size, ALL, ALL, env.lo, env.lo + 1));
        }
        unchanged(env, p.engine.needBytes + size, ()=>copy(size - 1));
        unchanged(env, p.engine.needBytes + size, ()=>copy(size, size - 1));
    }
    else
    {
        unchanged(env, expected, copy);
    }
    p.mirror();
    const args = [src, count ? p.ptr : 0, count, dst, count ? p.more : 0];
    const hr = p.call(p.device, D.CopyRects, args);
    assert.equal(hr, expected);
    assert.equal(copy(), hr);
    assert.deepEqual(p.bytes, p.expected);
    item.check(p);
}

/** @param {Pair} p @param {Resource} cube @param {DirtyLevels} ref
 * @param {(place: number) => void} check */
function cubeCopies(p, cube, ref, check){
    const { env } = p;
    /** @param {number} face @param {number} mip */
    function view(face, mip){
        assert.equal(p.call(cube.ptr, 15, [face, mip, p.out]), 0);
        assert.equal(p.engine.payload(p.id, cube.number, 15, face, mip, 0,
            p.low(OUT), env.hi, 4), 0);
        assert.equal(p.word(OUT), cube.number);
        return p.box.memory.guest.ptr(p.out);
    }
    cube.write(p);
    const top = view(2, 0);
    const lower = view(5, 1);
    cube.take(p, 2);
    cube.take(p, 5);
    sameStorage(p, cube, 0, INVALID, top, lower, 2, 0, 5, 1);
    p.put([1, 2, 4, 5]);
    p.put([1, 0], MORE);
    sameStorage(p, cube, 1, 0, top, lower, 2, 0, 5, 1);
    ref.add(11, { left: 1, top: 0, right: 4, bottom: 3 });
    check(4);
    check(11);
    cube.take(p, 2);
    cube.take(p, 5);
    const other = view(2, 1);
    sameStorage(p, cube, 0, 0, lower, other, 5, 1, 2, 1);
    ref.add(5, { left: 0, top: 0, right: 4, bottom: 4 });
    check(5);
    check(11);
    cube.take(p, 2);
    cube.take(p, 5);
    for (const ptr of [other, lower, top])
    {
        release(p, { ptr, number: cube.number });
    }
}

/** @param {Pair} p */
function imageCopies(p){
    const { env } = p;
    const image = new Resource(p, 4096, 27, [4, 4, 21], [4, 4, 1, 1, 0, 21, 2], 64);
    for (const right of [4, 3])
    {
        image.write(p);
        const before = image.data.slice();
        p.put([0, 0, right, 3]);
        p.put([0, 1], MORE);
        sameStorage(p, image, 1);
        for (let y = 1; y < 4; y++)
        {
            const from = right === 4 ? (y - 1) * 16 : 0;
            const end = y * 16 + right * 4;
            assert.deepEqual(image.data.subarray(y * 16, end),
                before.subarray(from, from + right * 4));
            assert.deepEqual(image.data.subarray(end, y * 16 + 16),
                before.subarray(end, y * 16 + 16));
        }
    }
    image.write(p);
    p.put([0, 0, 3, 4]);
    p.put([1, 0], MORE);
    assert.equal(p.call(image.ptr, 9, [p.out, 0, 0]), 0);
    assert.equal(p.engine.payload(p.id, image.number, 9, 0, 0, 0, p.low(OUT), env.hi), 0);
    sameStorage(p, image, 1, INVALID);
    assert.equal(p.engine.payload(p.id, image.number, 10), p.call(image.ptr, 10, []));
    sameStorage(p, image, 1);
    sameStorage(p, image, 0);
    release(p, image);

    // The JS whole move counts pixel rows for block storage. Do not execute it.
    const shape = [4, 4, 1, 1, 0, F.DXT1, 2];
    const a = new Resource(p, 4096, 27, [4, 4, F.DXT1], shape, 8);
    const b = new Resource(p, 8192, 27, [4, 4, F.DXT1], shape, 8);
    a.write(p);
    p.put([0, 0, 4, 4]);
    p.put([0, 0], MORE);
    for (const dest of [a, b])
    {
        for (const count of [0, 1])
        {
            unchanged(env, 0x80004001, ()=>p.wasm.copy_rects8(p.head, p.id,
                a.number, 0, 0, dest.number, 0, 0, count, env.lo, env.hi, 16,
                p.low(MORE), env.hi, 8, 8, 8));
        }
    }
    release(p, a);
    release(p, b);
}

/** @param {Pair} p */
function compressedUpdates(p){
    const { env } = p;
    for (const [from, to] of [[F.DXT1, F.DXT1], [F.DXT5, F.DXT5], [F.DXT1, F.DXT5]])
    {
        const src = new Resource(p, 4096, 20, [8, 8, 2, 0, from, 2],
            [8, 8, 1, 2, 0, from, 2], from === F.DXT1 ? 40 : 80);
        const dst = new Resource(p, 8192, 20, [8, 8, 2, 0, to, 0],
            [8, 8, 1, 2, 0, to, 0], to === F.DXT1 ? 40 : 80);
        src.write(p);
        src.take(p);
        // Cross the column boundary inside the bottom block row. The mip is one block.
        p.put([3, 5, 6, 7]);
        p.mirror();
        assert.equal(p.call(src.ptr, 18, [p.ptr]), 0);
        assert.equal(p.engine.payload(p.id, src.number, 18, 0, 0, 0, 0, 0, 0,
            env.lo, env.hi, 16), 0);
        assert.deepEqual(p.bytes, p.expected);
        const ids = [src.number, dst.number];
        unchanged(env, p.engine.needBytes + src.size,
            ()=>p.state(D.UpdateTexture, ids, src.size - 1));
        unchanged(env, p.engine.needBytes + dst.size,
            ()=>p.state(D.UpdateTexture, ids, src.size, 0, dst.size - 1));
        assert.equal(p.compare(D.UpdateTexture, [src.ptr, dst.ptr], ids), 0);
        src.check(p);
        dst.check(p);
        const split = from === to ? dst.size * 2 / 5 : dst.size;
        assert.ok(dst.data.subarray(0, split).every(byte=>byte === 0));
        if (from === to)
        {
            assert.deepEqual(dst.data.subarray(split), src.data.subarray(split));
        }
        src.take(p);
        release(p, src);
        release(p, dst);
    }
}

/** @param {Pair} p */
function surfaces(p){
    const { env } = p;
    const a = new Resource(p, 4096, 27, [8, 8, 21], [8, 8, 1, 1, 0, 21, 2], 256);
    const b = new Resource(p, 8192, 27, [8, 8, 21], [8, 8, 1, 1, 0, 21, 2], 256);
    locks(p, a, [0, 0, 9, 8], 0, 0, 0, true);
    locks(p, a, [2, 3, 5, 6]);
    a.write(p);
    const copy = (count = 2, n = 32, m = 16, read = 256, write = 256)=>
        p.wasm.copy_rects8(p.head, p.id, a.number, 0, 0, b.number, 0, 0, count, env.lo, env.hi,
            n, p.low(MORE), env.hi, m, read, write) >>> 0;
    for (const x of [7, 3])
    {
        p.put([1, 1, 3, 3, 2, 3, 6, 6]);
        p.put([3, 2, x, 4], MORE);
        unchanged(env, p.engine.needBytes + 32, ()=>copy(2, 31));
        unchanged(env, p.engine.needBytes + 16, ()=>copy(2, 32, 15));
        sameStorage(p, a, 2, x === 3 ? 0 : INVALID);
        if (x === 3)
        {
            unchanged(env, p.engine.needBytes + 256, ()=>copy(2, 32, 16, 255));
            unchanged(env, p.engine.needBytes + 256, ()=>copy(2, 32, 16, 256, 255));
        }
        else
        {
            unchanged(env, INVALID, copy);
        }
        const args = [a.ptr, p.ptr, 2, b.ptr, p.more];
        p.mirror();
        assert.equal(copy(), p.call(p.device, D.CopyRects, args));
        assert.deepEqual(p.bytes, p.expected);
        b.check(p);
    }
    assert.equal(copy(0), p.call(p.device, D.CopyRects, [a.ptr, 0, 0, b.ptr, 0]));
    b.check(p);
    p.compare(D.ShowCursor, [1]);
    p.compare(D.SetCursorProperties, [8, 1, a.ptr], [8, 1, a.number]);
    p.compare(D.SetCursorProperties, [2, 1, a.ptr], [2, 1, a.number]);
    release(p, a);
    release(p, b);
    p.compare(D.ShowCursor, [1]);
    const rt = new Resource(p, 12288, 25, [8, 8, 22, 0, 1], [8, 8, 1, 1, 0, 22, 0, 2], 256);
    const z = new Resource(p, 16384, 26, [4, 4, 75, 0], [4, 4, 1, 1, 0, 75, 0], 64);
    p.compare(D.GetAvailableTextureMem);
    p.compare(D.SetRenderTarget, [rt.ptr, z.ptr], [rt.number, 0, 0, z.number]);
    p.read(D.GetViewport);
    p.compare(D.SetRenderTarget, [rt.ptr, 0], [rt.number]);
    p.read(D.GetViewport);
    p.compare(D.SetRenderTarget, [0, 0]);
    assert.notEqual(reset(p), 0);
    release(p, z);
    release(p, rt);
    p.compare(D.ShowCursor, [0]);
    const target = D.GetRenderTarget;
    unchanged(env, p.engine.needBytes + 12, ()=>p.state(target, [], 11));
    assert.equal(p.call(p.device, target, [p.ptr]), 0);
    assert.equal(p.state(target), 0);
    assert.equal(p.word(), rt.number);
    assert.equal(p.word(BASE + 4) | p.word(BASE + 8), 0);
    release(p, { ptr: p.box.memory.guest.ptr(p.ptr), number: rt.number });
    assert.equal(reset(p), 0);
    p.compare(D.ShowCursor, [1]);
    assert.equal(p.call(p.device, D.GetBackBuffer, [0, 0, p.ptr]), 0);
    assert.equal(p.state(D.GetBackBuffer), 0);
    const back = { ptr: p.box.memory.guest.ptr(p.ptr), number: p.word() };
    assert.notEqual(reset(p), 0);
    release(p, back);
    assert.equal(reset(p), 0);
}

/** @param {Pair} p */
function vertices(p){
    const src = new Resource(p, 4096, 23, [96, 0, 0, 2], [96, 1, 1, 1, 0, 0, 2], 96);
    const dst = new Resource(p, 8192, 23, [100, 0, 68, 2], [100, 1, 1, 1, 0, 68, 2], 100);
    const source = new DataView(src.data.buffer, src.data.byteOffset, src.size);
    for (let i = 0; i < 4; i++)
    {
        const vertex = [(i & 1) - 0.5, (i >> 1) - 0.5, i / 4, 0, 0, -1];
        vertex.forEach((v, k)=>source.setFloat32(i * 24 + k * 4, v, true));
    }
    p.box.memory.writeMemory(src.base, src.data);
    p.compare(D.SetStreamSource, [0, src.ptr, 24], [0, src.number, 24]);
    p.compare(D.SetVertexShader, [18]);
    const args = [0, 1, 4, dst.number, 0];
    const call = (read = 96, write = 100)=>p.state(74, args, read, 0, write);
    unchanged(p.env, p.engine.needBytes + 96, ()=>call(95));
    unchanged(p.env, p.engine.needBytes + 100, ()=>call(96, 99));
    unchanged(p.env, INVALID, ()=>p.state(74, [0, 0, 1, src.number]));
    const transform = (start = 0, flags = 0)=>{
        dst.write(p);
        p.compare(D.ProcessVertices, [start, 1, 4, dst.ptr, flags],
            [start, 1, 4, dst.number, flags]);
        dst.check(p);
    };
    transform();
    transform(1);
    p.put(Array.from({ length: 26 }, (_, i)=>i === 0 ? 3 : i === 2 ? 0x3f000000
        : i === 1 || i === 18 ? 0x3f800000 : 0));
    p.compare(D.SetLight, [0, p.ptr]);
    p.compare(D.LightEnable, [0, 1]);
    transform();
    assert.equal(new DataView(dst.data.buffer, dst.data.byteOffset).getUint32(36, true),
        0xffff8000);
    p.compare(D.SetRenderState, [137, 0]);
    const fixed = shader(p, [0x20000000, 0x40020000, 0x40020003, ALL], []);
    p.compare(D.SetVertexShader, [fixed]);
    transform(0, 1);
    p.compare(D.DeleteVertexShader, [fixed]);
    p.compare(D.SetStreamSource, [0, 0, 0]);
    release(p, src);
    release(p, dst);
}

/** @param {Pair} p */
function presentation(p){
    const { env, wasm, id, head } = p;
    const raster = (ready = 8)=>wasm.raster9(head, id, 0, 17, env.lo, env.hi, ready);
    p.bytes.fill(GUARD);
    unchanged(env, p.engine.needBytes + 8, ()=>raster(7));
    p.mirror();
    assert.equal(raster(), p.call(p.device, D.GetRasterStatus, [p.ptr]));
    assert.deepEqual(p.bytes, p.expected);
    p.parameters();
    const make = (ready = 52, out = p.low(OUT), size = 4)=>
        p.state(D.CreateAdditionalSwapChain, [32, 24], ready, out, size);
    unchanged(env, p.engine.needBytes + 52, ()=>make(51));
    unchanged(env, p.engine.needBytes + 4, ()=>make(52, p.low(OUT), 3));
    unchanged(env, INVALID, ()=>make(52, env.lo));
    p.mirror();
    assert.equal(p.call(p.device, D.CreateAdditionalSwapChain, [p.ptr, p.out]), 0);
    assert.equal(make(), 0);
    assert.deepEqual(p.bytes.subarray(0, OUT), p.expected.subarray(0, OUT));
    const ptr = p.box.memory.guest.ptr(p.out);
    const number = p.word(OUT);
    const back = (index = 0, ready = 4)=>wasm.chain8(head, id, number, 4,
        index, env.lo, env.hi, ready) >>> 0;
    p.bytes.fill(GUARD);
    p.mirror();
    unchanged(env, p.engine.needBytes + 4, ()=>back(0, 3));
    unchanged(env, p.call(ptr, 4, [1, 0, p.ptr]), ()=>back(1));
    assert.deepEqual(p.bytes, p.expected);
    assert.equal(back(), p.call(ptr, 4, [0, 0, p.ptr]));
    const child = { ptr: p.box.memory.guest.ptr(p.ptr), number: p.word() };
    assert.notEqual(reset(p), 0);
    release(p, { ptr, number });
    unchanged(env, INVALID, back);
    assert.notEqual(reset(p), 0);
    release(p, child);
    assert.equal(reset(p), 0);
    /** @type {number[]} */
    const views = [];
    for (const slot of [32, 33])
    {
        assert.equal(p.call(p.device, slot, [p.ptr]), 0);
        assert.equal(p.state(slot), 0);
        views.push(p.word(), p.word(BASE + 4), p.word(BASE + 8));
        release(p, { ptr: p.box.memory.guest.ptr(p.ptr), number: p.word() });
    }
    const rects = [0, 0, 8, 8, 1, 2, 4, 6];
    const args = [7, 0xff336699, 0x3f800000, 9];
    const clear = (ready = 32, available = 100, dest = p.low(OUT))=>
        p.state(D.Clear, [2, ...args], ready, dest, available);
    p.bytes.fill(GUARD);
    p.put(rects);
    unchanged(env, p.engine.needBytes + 32, ()=>clear(31));
    unchanged(env, p.engine.needBytes + 100, ()=>clear(32, 99));
    unchanged(env, INVALID, ()=>clear(32, 100, env.lo + 4));
    p.mirror();
    assert.equal(clear(), p.call(p.device, D.Clear, [2, p.ptr, ...args]));
    const actual = p.bytes.slice();
    p.bytes.set(p.expected);
    p.put([2, ...args, ...views, 0, 0, 32, 24, 0, 0x3f800000, ...rects], OUT);
    assert.deepEqual(actual, p.bytes);
    p.compare(D.Clear, [2, p.ptr, 0, 0, 0, 0], [2]);
    p.compare(D.GetFrontBuffer, [0]);
    p.compare(D.Present, [0, 0, 0, 0]);
    p.parameters();
    p.put([31, 31, 22, 0, 0, 1, 0, 0]);
    p.compare(D.Reset, [p.ptr], [32, 24]);
    p.compare(D.TestCooperativeLevel);
    assert.equal(reset(p), 0);
}

for (const wide of [false, true])
{
    test(`D3D8 seam, handles, resources and draws in memory${wide ? 64 : 32}`, async t=>{
        const env = await world(wide, { devices: 2, blocks: 12 }, 32768);
        t.after(env.close);
        const p = new Pair(env);
        try
        {
            isolation(p);
            adapter(p);
            states(p);
            assert.equal(reset(p), 0);
            shaders(p);
            buffers(p);
            vertices(p);
            assert.equal(reset(p), 0);
            textures(p);
            imageCopies(p);
            compressedUpdates(p);
            surfaces(p);
            presentation(p);
            loss(p);
            p.close();
        }
        finally
        {
            p.box.end();
        }
    });
}
