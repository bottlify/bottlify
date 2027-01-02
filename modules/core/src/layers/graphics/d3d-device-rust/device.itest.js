/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deviceRooms } from '../../cache/testing.fixture.js';
import { D3DERR_INVALIDCALL as INVALID, D3DFMT, D3DRS, D3DSWAPEFFECT } from '../d3d9/constants.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { IDIRECT3DDEVICE9_SLOTS, IDIRECT3DSTATEBLOCK9_SLOTS } from '../d3d9/interfaces.js';
import { createReferenceCount } from '../d3d9/resources.js';
import { D3DSAMP, D3DTSS9 } from '../d3d9/samplerstates.js';
import { D3DSBT } from '../d3d9/stateblock.js';
import { D3D_DEVICE_32, D3D_DEVICE_64 } from './device.bytes.js';
import { world } from './memory.fixture.js';

const UNTOUCHED = 0xa5a5a5a5;
const SEEDS = 16;
const TURNS = 400;

/** @param {typeof IDIRECT3DDEVICE9_SLOTS} methods */
const slots = methods=>Object.fromEntries(methods.map(([name], index)=>[name, index + 3]));
const D = slots(IDIRECT3DDEVICE9_SLOTS);
const B = slots(IDIRECT3DSTATEBLOCK9_SLOTS);
const samplers = [...Array.from({ length: 16 }, (_, i)=>i), 256, 257, 258, 259, 260];

/** @typedef {{ name: string, args: number[] }} Cell */
/** @type {Cell[]} */
const cells = [
    ...Object.values(D3DRS).map(state=>({ name: 'RenderState', args: [state] })),
    ...samplers.flatMap(i=>Object.values(D3DSAMP).map(k=>({ name: 'SamplerState', args: [i, k] }))),
    ...Array.from({ length: 8 }, (_, i)=>Object.values(D3DTSS9)
        .map(k=>({ name: 'TextureStageState', args: [i, k] }))).flat(),
];

/** @typedef {Parameters<ReturnType<typeof createDirect3D9>['CreateDevice']>[1]} DeviceOut */
/** @typedef {import('../d3d9/stateblock.js').StateBlock} StateBlock */
/** @typedef {{ id: number, ref: StateBlock }} Block */
/** @typedef {Awaited<ReturnType<typeof world>>} World */

/** @param {DataView} out */
function reset(out){
    for (let i = 0; i < out.byteLength; i += 4)
    {
        out.setUint32(i, UNTOUCHED);
    }
}

/** @param {DataView} out @param {number} value @param {string} label */
function checkOut(out, value, label){
    assert.equal(out.getUint32(5, true), value, label);
    assert.equal(out.getUint32(0), UNTOUCHED);
    assert.equal(out.getUint8(4), 0xa5);
    assert.equal(out.getUint32(9), UNTOUCHED);
    assert.equal(out.getUint32(12), UNTOUCHED);
}

// The oracle is a real D3D9 device, including its initial presentation parameters and caps.
// Read every state through the public Get methods so an incorrect mask cannot agree with itself.
class Pair {
    /** @param {World} env @param {boolean} depth @param {number} maxPointSize */
    constructor(env, depth, maxPointSize){
        this.env = env;
        const { engine, out, lo, hi } = env;
        const root = createDirect3D9({ ...deviceRooms(), maxPointSize });
        /** @type {DeviceOut} */
        const made = {};
        assert.equal(root.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferWidth: 8,
            backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8,
            enableAutoDepthStencil: depth, autoDepthStencilFormat: D3DFMT.D24S8 }, made), 0);
        assert.ok(made.device);
        this.ref = made.device;
        this.root = root;
        reset(out);
        assert.equal(engine.create(9, +depth, maxPointSize, lo, hi), 0);
        this.id = out.getUint32(5, true);
        assert.ok(this.id && this.id !== UNTOUCHED);
        checkOut(out, this.id, 'device');
        /** @type {Block[]} */
        this.blocks = [];
    }

    /** @param {string} name @param {number[]} args */
    call(name, ...args){
        const { engine, out, lo, hi } = this.env;
        const held = { value: UNTOUCHED };
        const method = Reflect.get(this.ref, name);
        assert.ok(typeof method === 'function');
        const expected = Reflect.apply(method, this.ref, [...args, held]);
        reset(out);
        const hr = engine.device(this.id, D[name], args[0], args[1], args[2], lo, hi);
        const where = `${name}(${args}) on device ${this.id}`;
        assert.equal(hr, expected, where);
        checkOut(out, held.value, where);
        assert.equal(engine.recording(this.id), +this.ref.recording);
        return hr;
    }

    /** @param {number} [kind] @param {boolean} [missing] */
    make(kind, missing = false){
        const { engine, lo, hi, out } = this.env;
        const name = kind === undefined ? 'EndStateBlock' : 'CreateStateBlock';
        /** @type {{ block?: StateBlock } | null} */
        const held = missing ? null : {};
        const expected = Reflect.apply(this.ref[name], this.ref,
            kind === undefined ? [held] : [kind, held]);
        reset(out);
        const hr = engine.device(this.id, D[name], kind, 0, 0, missing ? 0 : lo, missing ? 0 : hi);
        assert.equal(hr, expected, name);
        assert.equal(engine.recording(this.id), +this.ref.recording);
        const id = out.getUint32(5, true);
        checkOut(out, hr ? UNTOUCHED : id, name);
        if (hr === 0)
        {
            assert.ok(id && id !== UNTOUCHED && held?.block);
            assert.ok(!this.blocks.some(block=>block.id === id));
            this.blocks.push({ id, ref: held.block });
        }
        else
        {
            assert.equal(held?.block, undefined);
        }
        return hr;
    }

    /** @param {number} index @param {'Apply' | 'Capture'} action */
    play(index, action){
        const { engine } = this.env;
        const { id, ref } = this.blocks[index];
        assert.equal(engine.block(this.id, id, B[action]), ref[action](), action);
        if (action === 'Apply')
        {
            this.sweep();
        }
    }

    /** @param {number} index */
    drop(index){
        const { engine } = this.env;
        const [{ id, ref }] = this.blocks.splice(index, 1);
        assert.equal(engine.block(this.id, id, 2), ref.release());
        assert.equal(engine.block(this.id, id, 2), ref.release());
        assert.equal(engine.block(this.id, id, B.Apply), INVALID);
    }

    /** @param {number} [write] */
    sweep(write){
        for (const [i, { name, args }] of cells.entries())
        {
            if (write !== undefined)
            {
                assert.equal(this.call('Set' + name, ...args, (write + i) >>> 0), 0);
            }
            assert.equal(this.call('Get' + name, ...args), 0);
        }
    }

    close(){
        while (this.blocks.length)
        {
            this.drop(0);
        }
        assert.equal(this.env.engine.device(this.id, 2), this.ref.release());
        assert.equal(this.env.engine.device(this.id, 2), this.ref.release());
        assert.equal(this.env.engine.recording(this.id), INVALID);
        this.root.release();
    }
}

/** @param {World} env */
function states(env){
    const first = new Pair(env, false, 8.25);
    const other = new Pair(env, true, 256);
    first.sweep();
    other.sweep();
    // Every write here equals the live default. All three must still belong to the block.
    first.call('BeginStateBlock');
    first.call('SetRenderState', D3DRS.LIGHTING, 1);
    first.call('SetSamplerState', 260, D3DSAMP.MAXANISOTROPY, 1);
    first.call('SetTextureStageState', 4, D3DTSS9.TEXCOORDINDEX, 4);
    assert.equal(first.make(), 0);
    first.sweep(0x70000000);
    first.play(0, 'Apply');
    first.drop(0);
    assert.equal(first.make(), INVALID);
    assert.equal(first.make(1, true), INVALID);
    for (const kind of [0, 4, 0xffffffff])
    {
        assert.equal(first.make(kind), INVALID);
    }
    for (const kind of Object.values(D3DSBT))
    {
        first.sweep(0x80000000);
        assert.equal(first.make(kind), 0);
        first.sweep(0x7fc00000);
        first.play(0, 'Apply');
        first.sweep(0xfffffe00);
        first.play(0, 'Capture');
        first.sweep(0);
        first.play(0, 'Apply');
        first.drop(0);
    }
    assert.equal(first.call('BeginStateBlock'), 0);
    assert.equal(first.call('BeginStateBlock'), INVALID);
    assert.equal(other.call('BeginStateBlock'), 0);
    other.call('SetRenderState', D3DRS.ZENABLE, 0);
    first.sweep(0xf0000000);
    assert.equal(first.make(1), INVALID);
    assert.equal(first.make(undefined, true), INVALID);
    first.sweep();
    assert.equal(first.make(), 0);
    first.play(0, 'Apply');
    assert.equal(other.make(), 0);
    other.sweep();
    other.play(0, 'Apply');
    assert.equal(first.call('BeginStateBlock'), 0);
    first.play(0, 'Capture');
    first.play(0, 'Apply');
    first.call('SetRenderState', D3DRS.ZENABLE, 12);
    first.call('SetRenderState', D3DRS.ZENABLE, 34);
    first.call('SetSamplerState', 256, 13, 0xfedcba98);
    first.call('SetTextureStageState', 7, 32, 0);
    assert.equal(first.make(), 0);
    first.sweep(0);
    first.play(1, 'Apply');
    first.play(1, 'Capture');
    first.sweep(0x40000000);
    first.play(1, 'Apply');
    first.close();
    other.close();
}

/** @param {Pair} pair */
function invalids(pair){
    const { arena } = pair.env;
    const before = arena.slice();
    /** @param {string} name @param {number[]} args */
    const tryBoth = (name, ...args)=>{
        pair.call('Set' + name, ...args, 0xfeedface);
        pair.call('Get' + name, ...args);
    };
    for (let state = 0; state < 256; state++)
    {
        if (!cells.some(cell=>cell.name === 'RenderState' && cell.args[0] === state))
        {
            tryBoth('RenderState', state);
        }
    }
    tryBoth('RenderState', 0xffffffff);
    for (const index of [0, 7, 8, 15, 16, 255, 256, 257, 260, 261, 0x80000000, 0xffffffff])
    {
        for (const kind of [...Array.from({ length: 44 }, (_, i)=>i), 0x101, 0xffffffff])
        {
            if (index >= 8 || !Object.values(D3DTSS9).some(id=>id === kind))
            {
                tryBoth('TextureStageState', index, kind);
            }
            if (!samplers.includes(index) || !Object.values(D3DSAMP).some(id=>id === kind))
            {
                tryBoth('SamplerState', index, kind);
            }
        }
    }
    assert.deepEqual(arena, before);
}

/** @param {World} env @param {number} seed */
function program(env, seed){
    let state = seed * 7919;
    const next = ()=>(state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
    /** @param {number} count */
    const pick = count=>Math.floor(next() / 2 ** 32 * count);
    const pairs = [new Pair(env, false, 32), new Pair(env, true, 127.5)];
    for (let step = 0; step < TURNS; step++)
    {
        const pair = pairs[pick(2)];
        const { blocks } = pair;
        const roll = pick(20);
        const index = pick(blocks.length);
        if (roll < 12)
        {
            const { name, args } = cells[pick(cells.length)];
            const values = pick(6) === 0 ? args.map(next) : args;
            if (roll < 9)
            {
                const value = pick(4) ? next() : [0, 1, 0xffffffff][pick(3)];
                pair.call('Set' + name, ...values, value);
            }
            pair.call('Get' + name, ...values);
        }
        else if (roll === 12)
        {
            pair.call('BeginStateBlock');
        }
        else if (roll === 13 || roll === 14)
        {
            if (blocks.length === 5)
            {
                pair.drop(index);
            }
            pair.make(roll === 13 ? undefined : pick(5), pick(8) === 0);
        }
        else if (blocks.length)
        {
            if (roll === 15)
            {
                pair.drop(index);
            }
            else
            {
                pair.play(index, roll < 18 ? 'Capture' : 'Apply');
            }
        }
        assert.equal(env.engine.recording(pair.id), +pair.ref.recording);
    }
    for (const pair of pairs)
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

for (const wide of [false, true])
{
    const width = wide ? 'memory64' : 'memory32';
    test(`${width} defaults, recording, capture, predefined masks and independent devices`,
        async t=>{
            const env = await world(wide);
            t.after(env.close);
            states(env);
            t.diagnostic(`${cells.length} cells, ${env.engine.bytes} bytes for 2 devices and`
                + ` 12 blocks, ${(wide ? D3D_DEVICE_64 : D3D_DEVICE_32).length} wasm bytes`);
        });

    test(`${width} invalid keys and ${SEEDS} seeded pairs of ${TURNS} steps`,
        async t=>{
            const env = await world(wide);
            t.after(env.close);
            const pair = new Pair(env, true, 64);
            invalids(pair);
            pair.call('BeginStateBlock');
            invalids(pair);
            pair.make();
            pair.sweep(0x80000000);
            pair.play(0, 'Apply');
            pair.close();
            for (let seed = 1; seed <= SEEDS; seed++)
            {
                try
                {
                    program(env, seed);
                }
                catch (e){
                    throw new Error(`D3D9 program ${seed}`, { cause: e });
                }
            }
        });
}

const ONE = { devices: 1, blocks: 1 };

/** @param {World} env */
function cycle(env){
    const pair = new Pair(env, false, 64);
    const { engine, arena, lo, hi, out } = env;
    const { id } = pair;
    assert.equal(pair.make(D3DSBT.ALL), 0);
    const first = pair.blocks[0];
    pair.drop(0);
    // A create/release pair leaves the JS device unchanged. Exercise every intervening Rust
    // generation without constructing 65,535 unobserved JS copies of every shader register.
    let previous = first.id;
    for (let i = 1; i < 65536; i++)
    {
        assert.equal(engine.device(id, D.CreateStateBlock, D3DSBT.ALL, 0, 0, lo, hi), 0);
        const current = out.getUint32(5, true);
        assert.notEqual(current, previous);
        assert.equal(engine.block(id, previous, B.Apply), INVALID);
        assert.equal(engine.block(id, current, 2), 0);
        previous = current;
    }
    pair.call('SetRenderState', D3DRS.ZENABLE, 42);
    assert.equal(pair.make(D3DSBT.ALL), 0);
    const next = pair.blocks[0];
    assert.notEqual(first.ref, next.ref);
    assert.equal(first.ref.destroyed, true);
    assert.notEqual(first.id, next.id);
    pair.call('SetRenderState', D3DRS.ZENABLE, 17);
    const before = arena.slice();
    for (const slot of [1, 2, B.GetDevice, B.Capture, B.Apply])
    {
        assert.equal(engine.block(id, first.id, slot, env.lo, env.hi), INVALID);
    }
    assert.deepEqual(arena, before);
    pair.call('GetRenderState', D3DRS.ZENABLE);
    pair.play(0, 'Apply');
    pair.close();
}

/** @param {World} env */
function retryEnd(env){
    const { engine, lo, hi, arena, out } = env;
    const pair = new Pair(env, false, 64);
    const { id } = pair;
    assert.equal(pair.make(D3DSBT.ALL), 0);
    const held = pair.blocks[0];
    pair.call('BeginStateBlock');
    pair.call('SetRenderState', D3DRS.ZENABLE, 42);
    const pending = arena.slice();
    // JS has no capacity limit. Leave its recording open until Rust can complete End.
    for (let i = 0; i < 2; i++)
    {
        assert.equal(engine.device(id, D.EndStateBlock, 0, 0, 0, lo, hi), 0x8007000e);
        checkOut(out, UNTOUCHED, 'full');
        assert.equal(engine.recording(id), +pair.ref.recording);
        assert.deepEqual(arena, pending);
    }
    pair.drop(0);
    assert.equal(pair.make(), 0);
    assert.notEqual(pair.blocks[0].id, held.id);
    pair.call('GetRenderState', D3DRS.ZENABLE);
    pair.play(0, 'Apply');
    pair.close();
}

/** @param {World} env */
function overlap(env){
    const { engine, arena, out } = env;
    const pair = new Pair(env, false, 64);
    pair.call('GetRenderState', D3DRS.ZENABLE);
    checkOut(out, 0, 'no depth');
    const before = arena.slice();
    const first = engine.head * 4;
    for (const at of [first, first + 1, first + engine.bytes - 4])
    {
        assert.equal(engine.device(pair.id, D.GetRenderState, D3DRS.ZENABLE, 0, 0, at), INVALID);
        assert.deepEqual(arena, before);
    }
    pair.call('GetRenderState', D3DRS.ZENABLE);
    pair.close();
}

/**
 * Locate the single word changed by AddRef without repeating Rust's layout in the gate.
 * Seed both counts just before the crossing instead of calling AddRef billions of times.
 * @param {World} env @param {import('../d3d9/resources.js').ReferenceCount} counter
 * @param {(slot: number) => number} call
 */
function crossings({ arena, out }, counter, call){
    const words = new Uint32Array(arena.buffer, arena.byteOffset, arena.byteLength / 4);
    const before = words.slice();
    assert.equal(call(1), counter.addRef());
    const index = words.findIndex((value, i)=>before[i] !== value);
    assert.ok(index >= 0);
    assert.equal(words[index], 2);
    assert.equal(call(2), counter.release());
    assert.deepEqual(words, before);
    counter.place({ address: out.byteOffset, read: ()=>out.getUint32(0, true),
        write: value=>out.setUint32(0, value, true) });
    /** @param {number} count */
    const seed = count=>{
        words[index] = count;
        out.setUint32(0, count, true);
    };
    for (const count of [0x80000000, 0x80004001, 0x8007000e, INVALID, 0xffffffff])
    {
        seed(count - 1);
        assert.equal(call(1), counter.addRef());
        assert.equal(words[index], count);
        assert.equal(call(2), counter.release());
        assert.equal(words[index], count - 1);
        seed(count + 1);
        assert.equal(call(2), counter.release());
        assert.equal(words[index], counter.value);
    }
    seed(0xffffffff);
    assert.equal(call(1), counter.addRef());
    assert.equal(call(2), counter.release());
    assert.equal(call(1), counter.addRef());
    assert.equal(words[index], 1);
    counter.place(null);
    return index;
}

/** @param {World} env */
function counts(env){
    const { engine, arena, out, lo, hi } = env;
    const pair = new Pair(env, false, 64);
    const { id, ref } = pair;
    const words = new Uint32Array(arena.buffer, arena.byteOffset, arena.byteLength / 4);
    const index = crossings(env, ref.counter, slot=>engine.device(id, slot));
    // GetDevice takes a reference. Its count can have the exact bits of E_OUTOFMEMORY.
    words[index] = 0x8007000c;
    assert.equal(pair.make(D3DSBT.ALL), 0);
    const saved = pair.blocks[0].id;
    assert.equal(words[index], 0x8007000d);
    assert.equal(engine.block(id, saved, B.GetDevice, lo, hi), 0);
    assert.equal(out.getUint32(5, true), id);
    assert.equal(words[index], 0x8007000e);
    words[index] = ref.refCount;
    // The block's Count is private. Exercise the same Count class used by explicitCount
    // with its first-reference callback, and compare ordinary calls on the block itself.
    const counter = createReferenceCount({ onFirstRef: ()=>ref.addRef() });
    crossings(env, counter, slot=>engine.block(id, saved, slot));
    assert.equal(words[index], ref.refCount);
    assert.equal(engine.device(id, 2), ref.release());
    assert.equal(engine.block(id, saved, 1), pair.blocks[0].ref.addRef());
    assert.equal(engine.block(id, saved, 2), pair.blocks[0].ref.release());
    pair.close();
}

for (const wide of [false, true])
{
    const width = wide ? 'memory64' : 'memory32';
    for (const [label, check] of Object.entries({ counts, retryEnd, overlap, cycle }))
    {
        test(`${width} one device and one block - ${label}`, async t=>{
            const env = await world(wide, ONE);
            t.after(env.close);
            check(env);
        });
    }
}
