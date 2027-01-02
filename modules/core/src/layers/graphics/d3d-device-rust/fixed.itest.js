/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deviceRooms } from '../device-rooms.fixture.js';
import { D3DERR_INVALIDCALL as INVALID, D3DFMT, D3DSWAPEFFECT } from '../d3d9/constants.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { IDIRECT3DDEVICE9_SLOTS, IDIRECT3DSTATEBLOCK9_SLOTS } from '../d3d9/interfaces.js';
import { D3DSBT } from '../d3d9/stateblock.js';
import { lightFromDwords, materialOf, putLight, putMaterial } from '../seam/structs.js';
import { createD3DDevices } from './device.js';
import { world } from './memory.fixture.js';

/** @typedef {Awaited<ReturnType<typeof world>>} World */
/** @typedef {Parameters<ReturnType<typeof createDirect3D9>['CreateDevice']>[1]} DeviceOut */
/** @typedef {import('../d3d9/stateblock.js').StateBlock} StateBlock */
/** @typedef {{ id: number, ref: StateBlock }} Block */
/** @typedef {'Transform' | 'Viewport' | 'Material' | 'Light' | 'LightEnable' | 'ClipPlane'
 *     | 'ClipStatus' | 'ScissorRect'} Family */
/** @param {typeof IDIRECT3DDEVICE9_SLOTS} methods */
const slots = methods=>Object.fromEntries(methods.map(([name], index)=>[name, index + 3]));
const D = slots(IDIRECT3DDEVICE9_SLOTS);
const B = slots(IDIRECT3DSTATEBLOCK9_SLOTS);
const sizes = { Transform: 16, Viewport: 6, Material: 17, Light: 26, LightEnable: 1,
    ClipPlane: 4, ClipStatus: 2, ScissorRect: 4 };
const keys = [0, 2, 3, 5, 6, 16, 23, 256, 511, 0x80000000, 0xffffffff];
const special = [0x80000000, 0x7f800000, 0xff800000, 0x7f812345, 0xffc01234, 1, 0x7f7fffff];

/** @param {ArrayLike<number>} numbers */
function floats(numbers){
    return new Uint32Array(Float32Array.from(numbers).buffer);
}

/** @param {World} env @param {number} width @param {number} height @param {number} planes */
function open(env, width, height, planes){
    const root = createDirect3D9({ ...deviceRooms(), maxUserClipPlanes: planes });
    /** @type {DeviceOut} */
    const made = {};
    assert.equal(root.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferWidth: width,
        backBufferHeight: height, backBufferFormat: D3DFMT.X8R8G8B8 }, made), 0);
    assert.ok(made.device);
    assert.equal(env.engine.create(9, 0, 64, env.lo, env.hi, width, height, planes), 0);
    return { root, ref: made.device, id: env.out.getUint32(5, true) };
}

class Pair {
    /** @param {World} env */
    constructor(env, width = 64, height = 48, planes = 6){
        const { root, ref, id } = open(env, width, height, planes);
        this.env = env;
        this.root = root;
        this.ref = ref;
        this.id = id;
        /** @type {Block[]} */
        this.blocks = [];
    }

    /** @param {Family} name @param {number} key @param {Uint32Array} words */
    referenceSet(name, key, words, multiply = false){
        const f = new Float32Array(words.buffer);
        const d = this.ref;
        switch (name)
        {
            case 'Transform':
                return multiply ? d.MultiplyTransform(key, f) : d.SetTransform(key, f);
            case 'Viewport': {
                const viewport = { X: words[0], Y: words[1], Width: words[2], Height: words[3],
                    MinZ: f[4], MaxZ: f[5], MinZWord: words[4], MaxZWord: words[5] };
                return d.SetViewport(viewport);
            }
            case 'ScissorRect':
                return d.SetScissorRect({ left: words[0], top: words[1], right: words[2],
                    bottom: words[3] });
            case 'Material':
                return d.SetMaterial(materialOf(f));
            case 'Light':
                return d.SetLight(key, lightFromDwords(f, words));
            case 'LightEnable':
                return d.LightEnable(key, words[0] !== 0);
            case 'ClipPlane':
                return d.SetClipPlane(key, f);
            case 'ClipStatus':
                return d.SetClipStatus({ ClipUnion: words[0], ClipIntersection: words[1] });
        }
    }

    /** @param {Family} name @param {ArrayLike<number>} input */
    set(name, input, key = 0, multiply = false){
        const { engine, frame, lo, hi } = this.env;
        const words = Uint32Array.from(input);
        assert.equal(words.length, sizes[name]);
        const method = name === 'LightEnable' ? name : (multiply ? 'Multiply' : 'Set') + name;
        const expected = this.referenceSet(name, key, words, multiply);
        frame.fill(0xa5);
        frame.set(new Uint8Array(words.buffer), 5);
        const before = frame.slice();
        const hr = engine.device(this.id, D[method], key, words[0], 0, lo, hi, words.byteLength);
        assert.equal(hr, expected, method + '(' + key + ')');
        assert.deepEqual(frame, before);
        this.get(name, key);
        if (name === 'Light' || name === 'LightEnable')
        {
            this.get(name === 'Light' ? 'LightEnable' : 'Light', key);
        }
        return hr;
    }

    /** @param {Family} name @param {number} key @param {Uint32Array} words */
    referenceGet(name, key, words){
        const f = new Float32Array(words.buffer);
        const d = this.ref;
        /** @type {{ matrix?: ArrayLike<number>, plane?: Float32Array, enabled?: number,
         *     light?: ReturnType<typeof lightFromDwords>, material?: ReturnType<typeof materialOf>,
         *     status?: { ClipUnion: number, ClipIntersection: number },
         *     rect?: { left: number, top: number, right: number, bottom: number },
         *     viewport?: { X: number, Y: number, Width: number, Height: number },
         *     depthWords?: [number, number] }} */
        const held = {};
        let hr;
        switch (name)
        {
            case 'Transform':
                hr = d.GetTransform(key, held);
                assert.ok(held.matrix);
                f.set(held.matrix);
                break;
            case 'ClipPlane':
                hr = d.GetClipPlane(key, held);
                if (!hr)
                {
                    assert.ok(held.plane);
                    f.set(held.plane);
                }
                break;
            case 'ClipStatus':
                hr = d.GetClipStatus(held);
                assert.ok(held.status);
                words.set([held.status.ClipUnion, held.status.ClipIntersection]);
                break;
            case 'Light':
                hr = d.GetLight(key, held);
                if (!hr)
                {
                    assert.ok(held.light);
                    putLight(f, words, held.light);
                }
                break;
            case 'LightEnable':
                hr = d.GetLightEnable(key, held);
                words[0] = held.enabled ?? 0;
                break;
            case 'Material':
                hr = d.GetMaterial(held);
                assert.ok(held.material);
                putMaterial(f, held.material);
                break;
            case 'Viewport':
                hr = d.GetViewport(held);
                assert.ok(held.viewport && held.depthWords);
                words.set([held.viewport.X, held.viewport.Y, held.viewport.Width,
                    held.viewport.Height, ...held.depthWords]);
                break;
            case 'ScissorRect':
                hr = d.GetScissorRect(held);
                assert.ok(held.rect);
                words.set([held.rect.left, held.rect.top, held.rect.right, held.rect.bottom]);
                break;
        }
        return hr;
    }

    /** @param {Family} name */
    get(name, key = 0){
        const { engine, frame, lo, hi } = this.env;
        const words = new Uint32Array(sizes[name]);
        const expected = this.referenceGet(name, key, words);
        frame.fill(0xa5);
        const bytes = frame.slice();
        if (!expected)
        {
            bytes.set(new Uint8Array(words.buffer), 5);
        }
        const label = 'Get' + name + '(' + key + ')';
        const hr = engine.device(this.id, D['Get' + name], key, 0, 0, lo, hi, words.byteLength);
        assert.equal(hr, expected, label);
        assert.deepEqual(frame, bytes, label);
        return hr;
    }

    sweep(){
        this.get('Viewport');
        this.get('ScissorRect');
        this.get('Material');
        this.get('ClipStatus');
        for (const key of keys)
        {
            this.get('Transform', key);
            this.get('Light', key);
            this.get('LightEnable', key);
            this.get('ClipPlane', key);
        }
    }

    begin(){
        assert.equal(this.env.engine.device(this.id, D.BeginStateBlock),
            this.ref.BeginStateBlock());
    }

    /** @param {number} [kind] */
    make(kind){
        const { engine, lo, hi, frame, out } = this.env;
        /** @type {{ block?: StateBlock }} */
        const held = {};
        const end = kind === undefined;
        const expected = end ? this.ref.EndStateBlock(held) : this.ref.CreateStateBlock(kind, held);
        frame.fill(0xa5);
        const slot = end ? D.EndStateBlock : D.CreateStateBlock;
        assert.equal(engine.device(this.id, slot, kind, 0, 0, lo, hi), expected);
        if (expected)
        {
            assert.ok(frame.every(x=>x === 0xa5));
            return;
        }
        assert.ok(held.block);
        this.blocks.push({ id: out.getUint32(5, true), ref: held.block });
    }

    /** @param {number} index @param {'Capture' | 'Apply'} action */
    play(index, action){
        const { id, ref } = this.blocks[index];
        assert.equal(this.env.engine.block(this.id, id, B[action]), ref[action](), action);
        this.sweep();
    }

    drop(index = 0){
        const [{ id, ref }] = this.blocks.splice(index, 1);
        assert.equal(this.env.engine.block(this.id, id, 2), ref.release());
    }

    close(){
        while (this.blocks.length)
        {
            this.drop();
        }
        assert.equal(this.env.engine.device(this.id, 2), this.ref.release());
        this.root.release();
    }
}

/** @param {Pair} pair @param {number} value */
function change(pair, value){
    const data = floats(Array.from({ length: 26 }, (_, i)=>(i * 3 - value) / 7));
    pair.set('Viewport', [0xffffffff, 0, value, 23, 0x7f812345, data[1]]);
    pair.set('ScissorRect', [0x80000000, 0xffffffff, value, 5]);
    pair.set('Material', data.slice(0, 17));
    pair.set('ClipPlane', data.slice(0, 4), 0xffffffff);
    pair.set('Transform', data.slice(0, 16), 256);
    pair.set('Light', data, 0xffffffff);
    pair.set('LightEnable', [value % 2], 0xffffffff);
    pair.set('ClipStatus', [value, ~value]);
}

/** @param {World} env */
function blocks(env){
    const pair = new Pair(env);
    const other = new Pair(env, 83, 9, 0);
    pair.sweep();
    other.sweep();
    // A matrix nobody set comes back as the identity it was.
    pair.make(D3DSBT.ALL);
    [2, 3, 16, 23, 256].forEach(type=>
        pair.set('Transform', floats(new Array(16).fill(type)), type));
    pair.play(0, 'Apply');
    pair.sweep();
    pair.drop();
    assert.equal(other.set('ClipPlane', [1, 2, 3, 4]), INVALID);
    assert.equal(pair.set('Viewport', [1, 2, 0, 1, 0, 0]), INVALID);
    pair.make(D3DSBT.ALL);
    change(pair, 1);
    pair.play(0, 'Capture');
    change(pair, 2);
    // Later transform and light keys stay out. Even unwritten planes were named at creation.
    pair.set('ClipPlane', [1, 2, 3, 4], 0);
    pair.play(0, 'Apply');
    pair.drop();
    for (const kind of Object.values(D3DSBT))
    {
        change(pair, 3);
        pair.make(kind);
        change(pair, 4);
        pair.play(0, 'Apply');
        change(pair, 5);
        pair.play(0, 'Capture');
        change(pair, 6);
        pair.play(0, 'Apply');
        pair.drop();
    }
    pair.begin();
    other.begin();
    change(pair, 7);
    change(other, 8);
    assert.equal(pair.set('Viewport', [1, 2, 1, 0, 0, 0]), INVALID);
    pair.set('LightEnable', [-1], 3);
    pair.set('LightEnable', [0], 5);
    pair.set('Light', new Uint32Array(26), 5);
    pair.set('Light', new Uint32Array(26), 6);
    pair.make();
    other.make();
    pair.set('Light', new Uint32Array(26).fill(42), 3);
    pair.set('LightEnable', [1], 6);
    pair.play(0, 'Apply');
    other.play(0, 'Apply');
    pair.sweep();
    pair.play(0, 'Capture');
    change(pair, 11);
    pair.play(0, 'Apply');
    pair.begin();
    pair.set('LightEnable', [1], 511);
    pair.set('Transform', new Uint32Array(16), 511);
    pair.make();
    pair.play(1, 'Capture');
    pair.set('Light', new Uint32Array(26).fill(57), 511);
    pair.set('Transform', new Uint32Array(16), 511);
    pair.play(1, 'Apply');
    other.close();
    pair.close();
}

/** @param {World} env */
function matrices(env){
    const pair = new Pair(env);
    const left = floats([0, 1, 2, -3, 1, 2, 3, 4, 0.1, 0.2, 0.3, 0.4, -1, 0, 0, 1]);
    const right = floats([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1]);
    pair.set('Transform', right, 256);
    pair.begin();
    pair.set('Transform', right, 256);
    pair.set('Transform', left, 256, true);
    pair.set('Transform', left, 3, true);
    pair.make();
    pair.play(0, 'Apply');
    pair.set('Transform', floats(new Array(16).fill(1)), 2);
    const cancellation = [2 ** 28, 1, -(2 ** 28), 0, ...new Array(12).fill(0)];
    pair.set('Transform', floats(cancellation), 2, true);
    for (const name of /** @type {const} */ (['Transform', 'ClipPlane', 'Material', 'Light']))
    {
        const words = Uint32Array.from({ length: sizes[name] }, (_, i)=>special[i % 7]);
        pair.set(name, words, 0x80000000);
        words[3] = 0xffc089ab;
        pair.set(name, words, 0x80000000);
        pair.begin();
        pair.set(name, words, 0x80000000);
        pair.make();
        pair.play(1, 'Apply');
        pair.drop(1);
    }
    for (const value of special)
    {
        const matrix = left.slice();
        matrix[1] = value;
        pair.set('Transform', right, 0);
        pair.set('Transform', matrix, 0, true);
        pair.set('Transform', matrix, 0);
        pair.set('Transform', right, 0, true);
    }
    pair.close();
}

/** @param {World} env @param {number} seed */
function program(env, seed){
    /** @param {number} n */
    const pick = n=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / 2 ** 32 * n);
    };
    const devices = [new Pair(env, 17, 31, 2), new Pair(env, 29, 11, 6)];
    const families = /** @type {Family[]} */ (Object.keys(sizes));
    for (let step = 0; step < 300; step++)
    {
        const pair = devices[pick(2)];
        const action = pick(20);
        const index = pick(pair.blocks.length);
        if (action < 12)
        {
            const key = keys[pick(keys.length)];
            const name = action === 0 ? 'Transform' : families[pick(families.length)];
            const words = floats(Array.from({ length: sizes[name] }, ()=>pick(1000) / 73 - 5));
            if (name !== 'Transform' && !pick(3))
            {
                words[pick(words.length)] = special[pick(special.length)];
            }
            if (name === 'Viewport' && !pick(5))
            {
                words[2 + pick(2)] = 0;
            }
            if (name === 'LightEnable')
            {
                words[0] = pick(2) ? 0 : 0xffffffff;
            }
            pair.set(name, words, key, action === 0);
        }
        else if (action === 12)
        {
            pair.begin();
        }
        else if (action <= 15)
        {
            if (pair.blocks.length === 5)
            {
                pair.drop(index);
            }
            pair.make(action === 13 ? pick(3) + 1 : undefined);
        }
        else if (pair.blocks.length)
        {
            pair.play(index, action < 18 ? 'Apply' : 'Capture');
        }
        assert.equal(env.engine.recording(pair.id), +pair.ref.recording);
    }
    for (const pair of devices)
    {
        if (pair.ref.recording)
        {
            pair.make();
        }
        pair.sweep();
        for (let i = 0; i < pair.blocks.length; i++)
        {
            pair.play(i, 'Apply');
        }
        pair.close();
    }
}

/** @param {World} env */
function spans({ engine, arena, frame, run, lo, hi, out }){
    const direct = createD3DDevices(run, { devices: 1, blocks: 1 });
    const baseline = new Uint8Array(run.memory.buffer, direct.head * 4, direct.bytes);
    const start = engine.head * 4;
    const end = run.memory.buffer.byteLength;
    assert.equal(engine.needBytes, 0x40000000);
    assert.equal(engine.create(9, 0, 64, lo, hi, 0, 40), INVALID);
    assert.equal(engine.create(9, 0, 64, lo, hi, 50, 40, 33), INVALID);
    assert.deepEqual(arena, baseline);

    /**
     * Compare a retry with a second instance making a single call from the same state.
     * @param {number} length
     * @param {(e: typeof engine, low: number, high: number, ready: number) => number} call
     * @param {boolean} [nullable]
     */
    function retry(length, call, nullable = false){
        frame.fill(0x35);
        const before = frame.slice();
        assert.equal(call(engine, 0, 0, 0), nullable ? 0 : INVALID);
        for (const at of [start - length + 1, start, start + engine.bytes - 1, end - length + 1])
        {
            assert.equal(call(engine, at >>> 0, Math.floor(at / 2 ** 32), length), INVALID);
        }
        assert.equal(call(engine, 0xffffffff, 0xffffffff, length), INVALID);
        assert.equal(call(engine, lo, hi + 1, length), INVALID);
        assert.deepEqual(arena, baseline);
        for (const ready of [0, length - 1])
        {
            assert.equal(call(engine, lo, hi, ready), engine.needBytes + length);
            assert.deepEqual(arena, baseline);
            assert.deepEqual(frame, before);
        }
        assert.equal(call(direct, lo, hi, length), 0);
        const expected = frame.slice();
        frame.set(before);
        assert.equal(call(engine, lo, hi, length), 0);
        assert.deepEqual(arena, baseline);
        assert.deepEqual(frame, expected);
    }

    retry(4, (e, l, h, n)=>e.create(9, 0, 64, l, h, 640, 480, 6, n));
    const id = out.getUint32(5, true);
    /** @param {string} method @param {number} length */
    function invoke(method, length, a = 0, b = 0, nullable = false){
        retry(length, (e, l, h, n)=>e.device(id, D[method], a, b, 0, l, h, n), nullable);
    }
    assert.equal(engine.device(id, D.GetLightEnable), INVALID);
    for (const e of [direct, engine])
    {
        assert.equal(e.device(id, D.LightEnable, 0, 1), 0);
        assert.equal(e.device(id, D.BeginStateBlock), 0);
    }
    invoke('GetRenderState', 4, 7, 0, true);
    invoke('GetSamplerState', 4, 0, 1, true);
    invoke('GetTextureStageState', 4, 0, 1, true);
    for (const [family, size] of Object.entries(sizes))
    {
        const enable = family === 'LightEnable';
        if (!enable)
        {
            invoke('Set' + family, size * 4);
        }
        invoke('Get' + family, size * 4, 0, 0, enable);
    }
    invoke('MultiplyTransform', 64);
    const pending = arena.slice();
    frame.fill(0);
    assert.equal(engine.device(id, D.SetViewport, 0, 0, 0, lo, hi, 24), INVALID);
    assert.deepEqual(arena, pending);
    invoke('EndStateBlock', 4);
    const saved = out.getUint32(5, true);
    retry(4, (e, l, h, n)=>e.block(id, saved, B.GetDevice, l, h, n));
    for (const e of [direct, engine])
    {
        assert.equal(e.block(id, saved, B.Apply), 0);
        assert.equal(e.block(id, saved, 2), 0);
    }
    invoke('CreateStateBlock', 4, D3DSBT.ALL);
    direct.dispose();
}

/** @param {World} env */
function capacity({ engine, arena, frame, out, lo, hi }){
    const full = 0x8007000e;
    for (const name of ['Transform', 'Light'])
    {
        assert.equal(engine.create(9, 0, 64, lo, hi), 0);
        const id = out.getUint32(5, true);
        const slot = D['Set' + name];
        frame.fill(0x23);
        assert.equal(engine.device(id, D.BeginStateBlock), 0);
        assert.equal(engine.device(id, D.SetRenderState, 7, 42), 0);
        assert.equal(engine.device(id, D.SetTransform, 0xffffffff, 0, 0, lo, hi), 0);
        assert.equal(engine.device(id, D.LightEnable, 0xffffffff, 1), 0);
        assert.equal(engine.device(id, D.EndStateBlock, 0, 0, 0, lo, hi), 0);
        const saved = out.getUint32(5, true);
        const count = name === 'Transform' ? 512 : 256;
        for (let i = 0; i < count; i++)
        {
            assert.equal(engine.device(id, slot, i, 0, 0, lo, hi), 0);
        }
        const before = arena.slice();
        assert.equal(engine.device(id, slot, count, 0, 0, lo, hi), full);
        assert.equal(engine.block(id, saved, B.Apply), full);
        assert.deepEqual(arena, before);
        assert.equal(engine.device(id, slot, count - 1, 0, 0, lo, hi), 0);
        assert.equal(engine.block(id, saved, 2), 0);
        assert.equal(engine.device(id, 2), 0);
    }
}

for (const wide of [false, true])
{
    const width = wide ? 'memory64' : 'memory32';
    for (const [label, check] of Object.entries({ spans, capacity }))
    {
        test(width + ' D3D9 fixed function ' + label, async t=>{
            const env = await world(wide, { devices: 1, blocks: 1 });
            t.after(env.close);
            check(env);
        });
    }
    for (const [label, check] of Object.entries({ blocks, matrices }))
    {
        test(width + ' D3D9 fixed function ' + label, async t=>{
            const env = await world(wide);
            t.after(env.close);
            check(env);
        });
    }
    test(width + ' D3D9 fixed function seeded programs', async t=>{
        const env = await world(wide);
        t.after(env.close);
        for (let seed = 1; seed <= 12; seed++)
        {
            try
            {
                program(env, seed);
            }
            catch (e){
                throw new Error('D3D9 fixed function seed ' + seed, { cause: e });
            }
        }
    });
}
