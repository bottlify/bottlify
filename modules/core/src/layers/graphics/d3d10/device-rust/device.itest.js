/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { devicesRun, testHold } from '../../../cache/testing.fixture.js';
import { E_INVALIDARG, IID } from '../constants.js';
import { D3D10CreateDevice, D3D10CreateDevice1, D3D11CreateDevice } from '../device.js';
import { createPasses } from '../passes-rust/passes.js';
import { createResources } from '../resources-rust/resources.js';
import { assemble, passThroughVertexShader, ret } from '../shader-fixtures.js';
import { STATE_BLOCK_MASK_SIZE, createStateBlock, stateBlockMask } from '../stateblock.js';
import { DEVICE10_32, DEVICE10_64, SOURCE_SHA256 } from './device.bytes.js';
import { createDevice10 } from './device.js';

const HIGH = 2 ** 32;
const NONE = 0xffffffff;
const ARG = E_INVALIDARG | 0;
const ROOM = 512 << 10;
const STAGES = ['VS', 'GS', 'PS', 'HS', 'DS', 'CS'];

/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */
/** @typedef {ReturnType<typeof harness>} Side */
/** @typedef {{ release: () => number, refCount: number }} Child */
/** @typedef {{ object: Child, id: number }} Bound */
/** @typedef {{ shader?: Child, buffers?: Child[], views?: Child[], samplers?: Child[],
 *     first?: number[], count?: number[], strides?: number[], offsets?: number[],
 *     buffer?: Child, state?: Child, predicate?: Child, value?: boolean }} Slots */
/** @param {number} at @param {number} bytes @returns {[number, number, number]} */
const span = (at, bytes)=>[at >>> 0, Math.floor(at / HIGH), bytes];
/** @param {number} f */
const bits = f=>new Uint32Array(Float32Array.of(f).buffer)[0];
/** @param {number} seed */
const random = seed=>(/** @type {number} */ n)=>{
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / HIGH * n);
};

test('device10 imports the resource reference directly and matches its source', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.device10));
    for (const bytes of [DEVICE10_32, DEVICE10_64])
    {
        const module = new WebAssembly.Module(/** @type {BufferSource} */ (bytes));
        const imports = WebAssembly.Module.imports(module);
        assert.deepEqual(imports.filter(i=>i.kind === 'function'),
            [{ module: 'env', name: 'reference', kind: 'function' }]);
        assert.deepEqual(imports.map(i=>i.name).sort(),
            ['__memory_base', '__table_base', 'memory', 'reference']);
    }
});

/** @param {Run} run @param {number} base @param {number} version @param {number} level */
function harness(run, base, version, level){
    const pool = base + 400000;
    const owner = createResources(run, { slots: 48, api: version, level, pool, size: 65536 });
    const engine = createDevice10(run, owner, { slots: 64, places: 5, journal: 32768 });
    const { word: w, api: a } = engine;
    const { buffer } = run.memory;
    const table = new Uint8Array(buffer, w * 4, engine.bytes);
    const resources = new Uint8Array(buffer, owner.word * 4, owner.bytes);
    const memory = new Uint8Array(buffer, base, ROOM);
    const input = base + 3;
    const output = base + 2049;
    const batch = base + 4097;
    const list = base + 45057;
    const next = base + 81921;
    /** @param {number} at @param {number} len */
    const bytes = (at, len)=>new Uint8Array(buffer, at, len);
    /** @param {number} at @param {number} count */
    function words(at, count){
        const view = new DataView(buffer, at, count * 4);
        return Array.from({ length: count }, (_, i)=>view.getUint32(i * 4, true));
    }
    /** @param {number[]} values @param {number} [at] */
    function write(values, at = input){
        bytes(at, values.length * 4).set(new Uint8Array(Uint32Array.from(values).buffer));
        return span(at, values.length * 4);
    }
    /** @param {number} answer @param {() => number} call @param {Uint8Array} [other] */
    function refused(answer, call, other){
        const views = other ? [table, resources, memory, other] : [table, resources, memory];
        const before = views.map(view=>view.slice());
        for (let i = 0; i < 2; i++)
        {
            assert.equal(call(), answer);
            views.forEach((view, j)=>assert.deepEqual(view, before[j]));
        }
    }
    /** @type {import('../device.js').DeviceRequest11} */
    const out = { wantDevice: true, wantContext: version === 11 };
    const options = { run: devicesRun, holds: testHold, now: ()=>12345.25 };
    const hr = version === 11 ? D3D11CreateDevice(null, 1, null, 0, [level], out, options)
        : D3D10CreateDevice(null, 0, null, 0, 29, out, options);
    assert.equal(hr, 0);
    const device = out.device;
    const immediate = out.context ?? device;
    /** @type {Map<Child, number>} */
    const numbers = new Map();
    /** @param {Child} object @param {number} [id] */
    function register(object, id = a.last_id(w) >>> 0){
        assert.ok(id);
        assert.ok(object);
        assert.equal(numbers.get(object) ?? id, id);
        numbers.set(object, id);
        return { object, id };
    }
    /** @param {Bound} child */
    function release(child){
        const expected = child.object.release();
        assert.equal(a.object_ref(w, child.id, 2), expected);
        return expected;
    }
    /** @param {Child | null | undefined} object @param {number} actual */
    function observed(object, actual){
        assert.equal(actual, object ? numbers.get(object) : 0);
        if (object)
        {
            release({ object, id: actual });
        }
    }
    /** @param {number} [at] */
    function retire(at = batch){
        const [tag, id, n, count] = words(at, 4);
        assert.equal(tag, 0x44310001);
        assert.ok(n >= 16);
        assert.equal(a.ack(w, id, count), 0);
        assert.equal(a.ack(w, id, count), -4);
    }
    /** @param {number} k @param {number[]} values @param {number} [count]
     * @param {number} [start] @param {number} [ctx] @param {number} [extra] */
    function set(k, values, count = 1, start = 0, ctx = 0, extra = NONE){
        const src = write(values);
        const emit = !ctx && (k === 33 || k >= 35);
        const len = emit ? a.required(w, ctx, 100 + k, count, extra) : 0;
        assert.equal(a.set_slots(w, ctx, k, start, count, extra, ...src,
            ...span(batch, len)), 0);
        if (emit)
        {
            assert.equal(words(batch, 4)[2], len);
            retire();
        }
    }
    /** @param {number} k @param {number} length @param {number} [count]
     * @param {number} [start] @param {number} [ctx] @param {number} [extra] */
    function read(k, length, count = 1, start = 0, ctx = 0, extra = 0){
        const size = length * 4;
        const range = bytes(output - 1, size + 2).fill(0xbd);
        assert.equal(a.read_slots(w, ctx, k, start, count, extra, ...span(output, size)), 0);
        assert.equal(range[0], 0xbd);
        assert.equal(range.at(-1), 0xbd);
        return words(output, length);
    }
    /** @param {number} op @param {number[]} values @param {number} [ctx] */
    function command(op, values, ctx = 0){
        const src = write(values);
        const n = op === 23 || ctx ? 0 : a.required(w, ctx, op, 0, 0);
        assert.equal(a.command(w, ctx, op, ...src, ...span(batch, n), ...clock()), 0);
        if (n)
        {
            assert.equal(words(batch, 4)[2], n);
            retire();
        }
    }
    /** @param {number} [ctx] */
    function clear(ctx = 0){
        command(23, [], ctx);
        if (!ctx)
        {
            immediate.ClearState();
        }
    }
    /** @param {number} offset @param {number} bind @param {number} [size]
     * @param {boolean} [dynamic] @param {number} [misc] */
    function makeBuffer(offset, bind, size = 256, dynamic = false, misc = 0){
        const desc = { ByteWidth: size, Usage: dynamic ? 2 : 0, BindFlags: bind,
            CPUAccessFlags: dynamic ? 0x10000 : 0, MiscFlags: 0, MiscFlags11: misc };
        /** @type {{ resource?: Child }} */
        const made = {};
        const data = [size, desc.Usage, bind, desc.CPUAccessFlags, misc];
        if (version === 11)
        {
            data.push(0);
        }
        assert.equal(device.CreateBuffer(desc, null, made), 0);
        assert.equal(owner.create(1, ...write(data), offset, size), 0);
        assert.ok(made.resource);
        return register(made.resource, owner.lastId());
    }
    return { run, w, a, engine, owner, input, output, batch, list, next, table, resources, pool,
        bytes, words, write, refused, device, immediate, register, release, observed, retire,
        version, level, set, read, command, clear, makeBuffer };
}

/** @returns {[number, number]} nanoseconds at the fixed reference time */
function clock(){
    return [12345250000 >>> 0, Math.floor(12345250000 / HIGH)];
}

/** @param {Side} h */
function capabilities(h){
    const { a, w, device, immediate, output, words, write, refused } = h;
    assert.equal(a.property(w, 0, 0, 0, 0), device.GetFeatureLevel());
    assert.equal(a.property(w, 0, 1, 0, 0), device.GetCreationFlags());
    if (h.version === 11)
    {
        assert.equal(a.property(w, 0, 2, 0, 0), immediate.GetType());
    }
    for (const latency of [16, 17, 0, 1])
    {
        assert.equal(a.property(w, 0, 14, latency, 0), device.SetMaximumFrameLatency(latency) | 0);
        const answer = { latency: 0 };
        device.GetMaximumFrameLatency(answer);
        assert.equal(a.property(w, 0, 13, 0, 0), answer.latency);
        assert.equal(a.property(w, 0, 12, latency, 0), +device.SetMultithreadProtected(latency));
    }
    for (const level of [0x9100, 0x9000, 0xa001, 0xa100, 0xb000, NONE])
    {
        const hr = D3D10CreateDevice1(null, 0, null, 0, level, 32, {});
        assert.equal(a.validate_ten(0, 0, 0, 32, level), hr | 0);
    }
    for (const flags of [0, 2, 16, 2048])
    {
        const requests = [[0xb100, 0xa100, 0xb000], [0xa000, 63], [0x9300], [],
            [0xa001, 0xa000], [0xc100, 0xb000, 0xafff], [NONE], [0xc000, 0x9100, 0xa100]];
        for (const levels of requests)
        {
            /** @type {import('../device.js').DeviceRequest11} */
            const held = { wantDevice: false, wantContext: false };
            const hr = D3D11CreateDevice(null, 1, null, flags, levels, held);
            assert.equal(a.validate_eleven(w, 0, 1, 0, flags, 0, levels.length, ...write(levels),
                ...span(output, 4)), hr | 0);
            assert.equal(words(output, 1)[0], held.featureLevel);
        }
    }
    for (let f = 0; f <= 101; f++)
    {
        const answer = { support: 0, levels: -1 };
        const status = device.CheckFormatSupport(f, answer);
        assert.equal(a.capability(w, 16, f, 0, 0, ...span(output, 4)), status | 0);
        assert.equal(words(output, 1)[0], answer.support);
        for (const samples of [0, 1, 4, 33])
        {
            write([NONE], output);
            answer.levels = NONE;
            const hr = device.CheckMultisampleQualityLevels(f, samples, answer);
            assert.equal(a.capability(w, 17, f, samples, 0, ...span(output, 4)), hr | 0);
            assert.equal(words(output, 1)[0], answer.levels);
        }
    }
    const sizes = [8, 4, 8, 8, 4, 56, 4, 4, 8, 4, 16, 4, 4, 16, 32, 4, 4, 4, 12, 4];
    const counters = { info: {} };
    device.CheckCounterInfo(counters);
    assert.equal(a.capability(w, 18, 0, 0, 0, ...span(output, 12)), 0);
    assert.deepEqual(words(output, 3), Object.values(counters.info));
    for (const unknown of [19, 0x10000, NONE])
    {
        refused(ARG, ()=>a.capability(w, unknown, 28, 1, 0, ...span(output, 12)));
    }
    for (const [feature, size] of sizes.entries())
    {
        const empty = device.CheckFeatureSupport(feature, new Uint8Array(0));
        refused(empty.hr | 0, ()=>a.check_feature(w, feature, 0, 0, ...span(output, size)));
        for (const f of [28, NONE])
        {
            const data = new Uint8Array(size);
            new DataView(data.buffer).setUint32(0, f, true);
            const result = device.CheckFeatureSupport(feature, data);
            const short = device.CheckFeatureSupport(feature, data.subarray(0, size - 1));
            refused(short.hr | 0, ()=>a.capability(w, feature, f, 0, size - 1,
                ...span(output, size)));
            const call = (/** @type {number} */ len)=>
                a.capability(w, feature, f, 0, size, ...span(output, len));
            const guest = ()=>a.check_feature(w, feature, f, size, ...span(output, size));
            if (result.data)
            {
                refused(3, ()=>call(size - 1));
                assert.equal(call(size), result.hr | 0);
                assert.deepEqual(h.bytes(output, size), result.data);
                h.bytes(output, size).fill(0xbd);
                assert.equal(guest(), result.hr | 0);
                assert.deepEqual(h.bytes(output, size), result.data);
            }
            else
            {
                refused(result.hr | 0, ()=>call(size));
                refused(result.hr | 0, guest);
            }
        }
    }
}

/** @param {Side} h */
function objects(h){
    const { a, w, write, device, register, bytes, words, input, output, refused } = h;
    const vb = h.makeBuffer(0, 1 | 2 | 16);
    const cb = h.makeBuffer(256, 4);
    const cb2 = h.makeBuffer(512, 4);
    const texture = [8, 8, 2, 1, 28, 1, 0, 0, 40 + (h.level === 0xb000 ? 128 : 0), 0, 0];
    const desc = { Width: 8, Height: 8, MipLevels: 2, ArraySize: 1, Format: 28,
        SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags: texture[8],
        CPUAccessFlags: 0, MiscFlags: 0 };
    /** @type {{ resource?: Child, view?: Child, shader?: Child, state?: Child }} */
    const out = {};
    assert.equal(device.CreateTexture2D(desc, null, out), 0);
    assert.equal(h.owner.create(3, ...write(texture), 1024, 512), 0);
    assert.ok(out.resource);
    const target = register(out.resource, h.owner.lastId());
    /** @param {string} method @param {number} kind @param {number} mip */
    function view(method, kind, mip){
        const range = kind === 8 ? { MostDetailedMip: mip, MipLevels: 1 } : { MipSlice: mip };
        const description = { Format: 28, ViewDimension: 4, ...range };
        assert.equal(device[method](target.object, description, out), 0);
        const data = [28, 4, mip, kind === 8 ? 1 : 0, 0];
        if (kind === 8)
        {
            data.push(0);
        }
        assert.equal(h.owner.view(target.id, kind, ...write(data)), 0);
        assert.ok(out.view);
        return register(out.view, h.owner.lastId());
    }
    const srv = view('CreateShaderResourceView', 8, 0);
    const other = view('CreateShaderResourceView', 8, 1);
    const rtv = view('CreateRenderTargetView', 32, 0);
    const uav = h.level === 0xb000 ? view('CreateUnorderedAccessView', 128, 1) : null;
    const sampler = { Filter: 0x15, AddressU: 1, AddressV: 1, AddressW: 3, MaxAnisotropy: 8,
        ComparisonFunc: 6, BorderColor: [1, 1, 1, 1], MinLOD: 0, MaxLOD: 8 };
    const native = [0x15, 1, 1, 3, 0, 8, 6, 1, 1, 1, 1, 0, bits(8)];
    const raw = write(native);
    refused(2, ()=>a.create_state(w, 5, ...span(input, 51)));
    assert.equal(device.CreateSamplerState(sampler, out), a.create_state(w, 5, ...raw));
    assert.ok(out.state);
    const sample = register(out.state);
    native[5] = 100;
    assert.equal(device.CreateSamplerState({ ...sampler, MaxAnisotropy: 100 }, out),
        a.create_state(w, 5, ...write(native)));
    assert.equal(out.state, sample.object);
    assert.equal(a.last_id(w) >>> 0, sample.id);
    h.release(sample);
    assert.equal(a.describe(w, sample.id, 0, ...span(output, 52)), 0);
    assert.deepEqual(words(output, 13), [0x15, 1, 1, 3, 0, 0, 1, 0, 0, 0, 0, 0, bits(8)]);
    const raster = { FillMode: 3, CullMode: 1, ScissorEnable: true };
    assert.equal(device.CreateRasterizerState(raster, out), 0);
    assert.equal(a.create_state(w, 4, ...write([3, 1, 0, 0, 0, 0, 0, 1, 0, 0])), 0);
    assert.ok(out.state);
    const rs = register(out.state);
    const invalid = write([0, 1, 0, 0, 0, 0, 0, 1, 0, 0]);
    const bad = device.CreateRasterizerState({ ...raster, FillMode: 0 }, {});
    refused(bad | 0, ()=>a.create_state(w, 4, ...invalid));
    /** @type {Bound[]} */
    const shaders = [];
    const names = ['Vertex', 'Geometry', 'Pixel', 'Hull', 'Domain', 'Compute'];
    for (const [stage, kind] of [1, 2, 0, 3, 4, 5].entries())
    {
        const code = assemble({ kind, instructions: [ret()], major: stage < 3 ? 4 : 5 });
        const hr = device[`Create${names[stage]}Shader`](code, out);
        bytes(input, code.length).set(code);
        const saved = input + 122880 + stage * 1024;
        const make = (/** @type {number} */ size)=>a.create_shader(w, stage, 0,
            ...span(input, code.length), ...span(saved, size));
        if (hr === 0)
        {
            refused(3, ()=>make(code.length - 1));
            assert.equal(make(code.length), 0);
            assert.ok(out.shader);
            shaders.push(register(out.shader));
            bytes(input, code.length).fill(0);
            assert.deepEqual(bytes(saved, code.length), code);
            const binding = write([a.last_id(w)]);
            const marker = bytes(saved, 1);
            marker[0] ^= 1;
            refused(ARG, ()=>a.set_slots(w, 0, stage * 4, 0, 1, 0, ...binding, 0, 0, 0));
            marker[0] ^= 1;
            refused(-2, ()=>a.read_slots(w, 0, stage * 4, 0, 1, 0, ...span(saved, 4)));
        }
        else
        {
            refused(hr | 0, ()=>make(code.length));
        }
    }
    assert.equal(shaders.length, h.level === 0xb000 ? 6 : 3);
    return { vb, cb, cb2, target, srv, other, rtv, uav, sample, rs, shaders };
}

/** @typedef {ReturnType<typeof objects>} Fixture */

/** @param {Side} h @param {Fixture} f @param {number} seed */
function program(h, f, seed){
    const { set, read, immediate: js, observed } = h;
    const pick = random(seed);
    for (let turn = 0; turn < 64; turn++)
    {
        const stage = pick(6);
        const prefix = STAGES[stage];
        const k = stage * 4;
        const index = pick(14);
        /** @type {Slots} */
        const out = {};
        switch (pick(10))
        {
            case 0: {
                const shader = pick(3) ? f.shaders[stage] : null;
                js[prefix + 'SetShader'](shader?.object ?? null);
                set(k, [shader?.id ?? 0]);
                js[prefix + 'GetShader'](out);
                observed(out.shader, read(k, 1)[0]);
                break;
            }
            case 1: {
                const child = pick(2) ? f.cb : f.cb2;
                const first = 16 * pick(32);
                const count = 16 * pick(257);
                js[prefix + 'SetConstantBuffers'](index, [child.object], [first], [count]);
                set(k + 3, [child.id, first, count], 1, index);
                js[prefix + 'GetConstantBuffers'](index, 1, out);
                const row = read(k + 3, 3, 1, index);
                observed(out.buffers?.[0], row[0]);
                assert.deepEqual(row.slice(1), [out.first?.[0], out.count?.[0]]);
                break;
            }
            case 2: {
                const start = pick(16);
                js[prefix + 'SetSamplers'](start, [f.sample.object]);
                set(k + 1, [f.sample.id], 1, start);
                js[prefix + 'GetSamplers'](start, 1, out);
                observed(out.samplers?.[0], read(k + 1, 1, 1, start)[0]);
                break;
            }
            case 3: {
                const start = pick(127);
                js[prefix + 'SetShaderResources'](start, [f.srv.object, f.other.object]);
                set(k + 2, [f.srv.id, f.other.id], 2, start);
                js[prefix + 'GetShaderResources'](start, 2, out);
                const ids = read(k + 2, 2, 2, start);
                ids.forEach((id, i)=>observed(out.views?.[i], id));
                break;
            }
            case 4: {
                const slot = pick(32);
                const stride = pick(80);
                const offset = pick(256);
                js.IASetVertexBuffers(slot, [f.vb.object], [stride], [offset]);
                set(24, [f.vb.id, stride, offset], 1, slot);
                js.IAGetVertexBuffers(slot, 1, out);
                const row = read(24, 3, 1, slot);
                observed(out.buffers?.[0], row[0]);
                assert.deepEqual(row.slice(1), [out.strides?.[0], out.offsets?.[0]]);
                break;
            }
            case 5: {
                const topology = pick(65);
                js.IASetPrimitiveTopology(topology);
                set(27, [topology]);
                const answer = { topology: -1 };
                js.IAGetPrimitiveTopology(answer);
                assert.deepEqual(read(27, 1), [answer.topology]);
                break;
            }
            case 6: {
                const bound = pick(2);
                js.OMSetRenderTargets(bound ? [f.rtv.object] : [], null);
                set(35, bound ? [0, f.rtv.id] : [0], bound);
                js.OMGetRenderTargets(1, out);
                observed(out.views?.[0], read(35, 2)[1]);
                break;
            }
            case 7: {
                const offset = pick(16) * 4;
                js.SOSetTargets([f.vb.object], [offset]);
                set(33, [f.vb.id, offset]);
                js.SOGetTargets(2, out);
                const row = read(33, 4, 2);
                observed(out.buffers?.[0], row[0]);
                assert.deepEqual([row[1], row[3]], out.offsets);
                break;
            }
            case 8: {
                js.RSSetState(f.rs.object);
                set(28, [f.rs.id]);
                js.RSGetState(out);
                observed(out.state, read(28, 1)[0]);
                break;
            }
            default:
                h.clear();
        }
    }
    h.clear();
}

/** @param {Side} h @param {Fixture} f */
function hazards(h, f){
    const { a, w, write, input, output, batch, set, read, immediate: js, refused } = h;
    for (const [i, prefix] of STAGES.entries())
    {
        js[prefix + 'SetShaderResources'](126, [f.srv.object, f.other.object]);
        set(4 * i + 2, [f.srv.id, f.other.id], 2, 126);
    }
    const src = write([0, f.rtv.id]);
    const size = a.required(w, 0, 135, 1, NONE);
    refused(3, ()=>a.set_slots(w, 0, 35, 0, 1, NONE, ...src, ...span(batch, size - 1)));
    refused(-2, ()=>a.set_slots(w, 0, 35, 0, 1, NONE, ...src, ...span(input + 7, size)));
    refused(2, ()=>a.set_slots(w, 0, 35, 0, 1, NONE, ...span(input, 7), ...span(batch, size)));
    js.OMSetRenderTargets([f.rtv.object], null);
    set(35, [0, f.rtv.id]);
    for (const [i, prefix] of STAGES.entries())
    {
        /** @type {Slots} */
        const out = {};
        js[prefix + 'GetShaderResources'](126, 2, out);
        const row = read(i * 4 + 2, 2, 2, 126);
        assert.deepEqual(row, [0, f.other.id]);
        row.forEach((v, j)=>h.observed(out.views?.[j], v));
    }
    refused(5, ()=>a.set_slots(w, 0, 2, 127, 2, 0, ...src, 0, 0, 0));
    refused(5, ()=>a.set_slots(w, 0, 35, 0, 1, 1, ...src, 0, 0, 0));
    const window = write([f.cb.id, 1, 4096]);
    refused(5, ()=>a.set_slots(w, 0, 3, 0, 1, 0, ...window, 0, 0, 0));
    refused(3, ()=>a.read_slots(w, 0, 2, 126, 2, 0, ...span(output, 7)));
    for (const address of [w * 4, h.pool, h.owner.word * 4])
    {
        refused(-2, ()=>a.read_slots(w, 0, 2, 126, 2, 0, ...span(address, 8)));
    }
    refused(-2, ()=>a.read_slots(w, 0, 2, 126, 2, 0, NONE, NONE, 8));
    if (f.uav)
    {
        const uav = f.uav;
        js.CSSetUnorderedAccessViews(7, [uav.object], [3]);
        set(37, [uav.id, 3], 1, 7);
        /** @type {Slots & { unordered?: Child[] }} */
        const out = {};
        js.CSGetUnorderedAccessViews(7, 1, out);
        h.observed(out.views?.[0], read(37, 1, 1, 7)[0]);
        js.OMSetRenderTargetsAndUnorderedAccessViews(NONE, [], null, 2, 1, [uav.object], [NONE]);
        set(35, [uav.id, NONE], NONE, 2, 0, 1);
        js.OMGetRenderTargetsAndUnorderedAccessViews(1, 2, 1, out);
        const row = read(35, 3, 1, 2, 0, 1);
        h.observed(out.views?.[0], row[1]);
        h.observed(out.unordered?.[0], row[2]);
        refused(5, ()=>a.set_slots(w, 0, 37, 8, 1, 0, ...window, 0, 0, 0));
        const count = a.required(w, 0, 4, 0, 0);
        assert.equal(a.command(w, 0, 4, ...write([2, 1, 1]), ...span(batch, count), 0, 0), 0);
        assert.equal(h.words(batch + 16, 9)[8] & 1, 1, 'CS reads mip one and writes it');
        h.retire();
    }
    h.clear();
}

/** @param {Side} h @param {Fixture} f */
function blocks(h, f){
    const { a, w, input, output, bytes, refused, device, read, set } = h;
    const mask = new Uint8Array(STATE_BLOCK_MASK_SIZE);
    assert.equal(a.mask_bytes(), mask.length);
    const dst = span(input, mask.length);
    refused(3, ()=>a.mask(w, 0, 0, 0, 0, ...span(input, 75)));
    assert.equal(a.mask(w, 0, 0, 0, 0, ...dst), stateBlockMask.DisableAll(mask));
    for (let t = 1; t <= 24; t++)
    {
        assert.equal(a.mask(w, 1, t, 0, 1, ...dst),
            stateBlockMask.EnableCapture(mask, t, 0, 1));
        assert.deepEqual(bytes(input, 76), mask);
        assert.equal(a.mask(w, 2, t, 0, 0, ...dst), stateBlockMask.GetSetting(mask, t, 0));
    }
    const pick = random(895);
    for (let i = 0; i < 128; i++)
    {
        const t = 1 + pick(25);
        const index = pick(20);
        const n = pick(18);
        const op = pick(2);
        const change = op ? stateBlockMask.EnableCapture : stateBlockMask.DisableCapture;
        assert.equal(a.mask(w, op, t, index, n, ...dst), change(mask, t, index, n) | 0);
        assert.deepEqual(bytes(input, 76), mask);
    }
    const second = bytes(input + 128, 76).fill(0x55);
    for (const [i, combine] of [stateBlockMask.Difference, stateBlockMask.Intersect,
        stateBlockMask.Union].entries())
    {
        const expected = new Uint8Array(76);
        assert.equal(a.combine(w, i, ...dst, ...span(input + 128, 76), ...span(output, 76)),
            combine(mask, second, expected));
        assert.deepEqual(bytes(output, 76), expected);
    }
    assert.equal(a.mask(w, 1, 0, 0, 0, ...dst), stateBlockMask.EnableAll(mask));
    assert.equal(a.mask(w, 0, 20, 0, 1, ...dst), stateBlockMask.DisableCapture(mask, 20, 0, 1));
    const block = createStateBlock(device, mask);
    assert.equal(a.create_block(w, ...dst), 0);
    const id = a.last_id(w) >>> 0;
    device.VSSetConstantBuffers(1, [f.cb.object]);
    set(3, [f.cb.id, 0, 4096], 1, 1);
    device.IASetPrimitiveTopology(2);
    set(27, [2]);
    assert.equal(a.block(w, id, 0), block.Capture());
    h.clear();
    device.IASetPrimitiveTopology(5);
    set(27, [5]);
    assert.equal(a.block(w, id, 1), block.Apply());
    /** @type {Slots & { topology?: number }} */
    const out = {};
    device.IAGetPrimitiveTopology(out);
    device.VSGetConstantBuffers(1, 1, out);
    assert.deepEqual(read(27, 1), [out.topology]);
    h.observed(out.buffers?.[0], read(3, 3, 1, 1)[0]);
    assert.equal(a.block(w, id, 2), block.ReleaseAllDeviceObjects());
    assert.equal(a.object_ref(w, id, 2), block.release());
    h.clear();
}

/** @param {Side} h @param {Fixture} f */
function queries(h, f){
    const { a, w, device, immediate: js, output, read, set, refused } = h;
    js.IASetPrimitiveTopology(4);
    set(27, [4]);
    js.VSSetShader(f.shaders[0].object);
    set(0, [f.shaders[0].id]);
    js.PSSetShader(f.shaders[2].object);
    set(8, [f.shaders[2].id]);
    js.OMSetRenderTargets([f.rtv.object], null);
    set(35, [0, f.rtv.id]);
    js.RSSetViewports([{ TopLeftX: -1, TopLeftY: 2, Width: 7, Height: 10,
        MinDepth: 0, MaxDepth: 1 }]);
    const viewport = [-1, 2, 7, 10].map(v=>h.version === 11 ? bits(v) : v >>> 0);
    set(29, [...viewport, 0, bits(1)]);
    assert.deepEqual(read(29, 7), [1, ...viewport, 0, bits(1)]);
    for (let k = 0; k <= 16; k++)
    {
        const desc = { Query: k, MiscFlags: 0 };
        assert.equal(a.create_query(w, k, 0, 1, 0), device.CreatePredicate(desc, null) | 0);
        /** @type {{ query?: ReturnType<typeof import('../queries.js').createQueryObject> }} */
        const made = {};
        const status = device.CreateQuery(desc, made);
        assert.equal(a.create_query(w, k, 0, 0, 1), status | 0);
        if (status !== 0)
        {
            continue;
        }
        const q = made.query;
        assert.ok(q);
        const item = h.register(q);
        const size = q.GetDataSize();
        const dst = span(output, size);
        /** @type {{ data?: Uint8Array | null }} */
        const answer = {};
        assert.equal(a.describe(w, item.id, NONE, ...span(output, 24)), 0);
        assert.equal(h.words(output, 6)[4], size);
        refused(q.GetData(true, size, 0, answer) | 0,
            ()=>a.get_data(w, item.id, size, 0, ...dst));
        q.Begin();
        h.command(12, [item.id]);
        js.DrawInstanced(15, 3, 0, 0);
        h.command(1, [15, 3, 0, 0, 0]);
        q.End();
        h.command(13, [item.id, 0]);
        refused(ARG, ()=>a.get_data(w, item.id, size + 1, 0, ...dst));
        refused(3, ()=>a.get_data(w, item.id, size, 0, ...span(output, size - 1)));
        assert.equal(a.get_data(w, item.id, size, 0, ...dst),
            q.GetData(true, size, 0, answer));
        assert.ok(answer.data);
        assert.deepEqual(h.bytes(output, size), answer.data);
        if (k === 5)
        {
            js.SetPredication(q, true);
            set(34, [item.id, 1]);
            /** @type {Slots} */
            const held = {};
            js.GetPredication(held);
            const row = read(34, 2);
            h.observed(held.predicate, row[0]);
            assert.equal(!!row[1], held.value);
            js.SetPredication(null, false);
            set(34, [0, 0]);
        }
        h.release(item);
    }
    h.clear();
}

/** @param {Side} h @param {number} batch @param {number} opcode */
function packet(h, batch, opcode){
    let pos = batch + 16;
    const end = batch + h.words(batch, 3)[2];
    while (pos < end)
    {
        const [n, op] = h.words(pos, 2);
        assert.ok(n >= 64 && n <= end - pos);
        if (op === opcode)
        {
            return pos;
        }
        pos += n;
    }
    assert.fail(`missing packet ${opcode}`);
}

/** @param {Side} h @param {Fixture} f @param {number} finish @param {number} restore */
function lists(h, f, finish, restore){
    const { device, immediate, a, w, set, read, list, next, batch, refused, words } = h;
    /** @type {{ context?: any, list?: Child }} */
    const made = {};
    assert.equal(a.create_context(w, 0), device.CreateDeferredContext(0, made));
    const d = made.context;
    const ctx = h.register(d);
    assert.equal(a.property(w, ctx.id, 2, 0, 0), d.GetType());
    assert.equal(a.property(w, ctx.id, 3, 0, 0), d.GetContextFlags());
    d.IASetPrimitiveTopology(4);
    set(27, [4], 1, 0, ctx.id);
    d.VSSetConstantBuffers(0, [f.cb.object]);
    set(3, [f.cb.id, 0, 4096], 1, 0, ctx.id);
    const colour = Float32Array.of(1, 0.25, 0.5, 0.75);
    d.ClearRenderTargetView(f.rtv.object, colour);
    h.command(8, [f.rtv.id, ...new Uint32Array(colour.buffer)], ctx.id);
    const data = new Uint8Array(256).fill(91);
    d.UpdateSubresource(f.cb.object, 0, null, data, 256, 256);
    h.command(16, [f.cb.id, 0, 256, 256, 0, 256, 0, 0, 0, 0, 0, 0,
        ...new Uint32Array(data.buffer)], ctx.id);
    d.Draw(12, 4);
    h.command(1, [12, 1, 4, 0, 0], ctx.id);
    colour.fill(0);
    data.fill(0);
    h.bytes(h.input, 512).fill(0);
    const n = a.required(w, ctx.id, 0, 0, 0);
    refused(3, ()=>a.finish(w, ctx.id, finish, ...span(list, n - 1)));
    assert.equal(a.finish(w, ctx.id, finish, ...span(list, n)),
        d.FinishCommandList(!!finish, made));
    assert.ok(made.list);
    const first = h.register(made.list);
    assert.equal(words(list, 4)[2], n);
    const immutable = h.bytes(list, n).slice();
    /** @type {Slots & { topology?: number }} */
    const after = {};
    d.IAGetPrimitiveTopology(after);
    d.VSGetConstantBuffers(0, 1, after);
    assert.equal(read(27, 1, 1, 0, ctx.id)[0], after.topology);
    h.observed(after.buffers?.[0], read(3, 3, 1, 0, ctx.id)[0]);
    d.Draw(9, 2);
    h.command(1, [9, 1, 2, 0, 0], ctx.id);
    const m = a.required(w, ctx.id, 0, 0, 0);
    assert.equal(a.finish(w, ctx.id, 0, ...span(next, m)), d.FinishCommandList(false, made));
    assert.ok(made.list);
    const second = h.register(made.list);
    h.release(ctx);
    const draw = device.Draw;
    const update = device.UpdateSubresource;
    const clear = device.ClearRenderTargetView;
    /** @type {number[]} */
    let drawn = [];
    /** @type {number[]} */
    let cleared = [];
    /** @type {Uint8Array | undefined} */
    let updated;
    device.Draw = (/** @type {number} */ count, /** @type {number} */ start)=>{
        /** @type {Slots & { topology?: number }} */
        const actual = {};
        device.IAGetPrimitiveTopology(actual);
        device.VSGetConstantBuffers(0, 1, actual);
        const child = actual.buffers?.[0];
        assert.ok(!child || child === f.cb.object);
        drawn = [count, start, actual.topology ?? -1, child ? f.cb.id : 0];
        child?.release();
        draw.call(device, count, start);
    };
    device.ClearRenderTargetView = (/** @type {Child} */ view,
        /** @type {Float32Array} */ values)=>
    {
        assert.equal(view, f.rtv.object);
        cleared = [f.rtv.id, ...Array.from(values, bits)];
    };
    device.UpdateSubresource = (/** @type {Child} */ buffer, /** @type {number} */ index,
        /** @type {null} */ box, /** @type {Uint8Array} */ source)=>
    {
        assert.equal(buffer, f.cb.object);
        assert.equal(index, 0);
        assert.equal(box, null);
        updated = source.slice();
    };
    try
    {
        for (const item of [first, second, first])
        {
            immediate.IASetPrimitiveTopology(13);
            set(27, [13]);
            immediate.VSSetConstantBuffers(0, [f.cb2.object]);
            set(3, [f.cb2.id, 0, 4096]);
            const size = a.required(w, 0, 24, item.id, 0);
            const execute = (/** @type {number} */ at, /** @type {number} */ len)=>
                a.execute(w, 0, item.id, restore, ...span(at, len), ...clock());
            refused(3, ()=>execute(batch, size - 1));
            refused(-2, ()=>execute(list, size));
            assert.equal(execute(batch, size), 0);
            immediate.ExecuteCommandList(item.object, !!restore);
            const q = packet(h, batch, 1);
            const args = words(q + 64, 5);
            const request = h.output;
            const id = words(batch, 4)[1];
            let j = 0;
            for (let at = batch + 16; at < q; at += words(at, 1)[0])
            {
                j++;
            }
            assert.equal(a.pass_request(w, id, j, ...span(request, 960)), 0);
            const image = q + 64 + 20;
            const cb = words(image + 145 * 4, 1)[0];
            assert.deepEqual([args[0], args[2], words(request, 3)[2], cb], drawn);
            if (item === first)
            {
                assert.deepEqual(words(packet(h, batch, 8) + 64, 5), cleared);
                assert.deepEqual(h.bytes(packet(h, batch, 16) + 112, 256), updated);
            }
            immediate.IAGetPrimitiveTopology(after);
            immediate.VSGetConstantBuffers(0, 1, after);
            assert.equal(read(27, 1)[0], after.topology);
            h.observed(after.buffers?.[0], read(3, 3)[0]);
            assert.deepEqual(h.bytes(list, n), immutable);
            h.retire();
        }
    }
    finally
    {
        device.Draw = draw;
        device.UpdateSubresource = update;
        device.ClearRenderTargetView = clear;
    }
    const damaged = h.bytes(list + 21, 1);
    damaged[0] ^= 1;
    refused(-3, ()=>a.execute(w, 0, first.id, 0, ...span(batch, n), ...clock()));
    damaged[0] ^= 1;
    h.release(first);
    h.release(second);
    h.clear();
}

/** @param {Side} h @param {Fixture} f */
function consumption(h, f){
    const { a, w, batch, immediate, set, owner, write, words, refused, output } = h;
    const passes = createPasses(h.run);
    const kernel = passes.api;
    const state = passes.word;
    immediate.VSSetShader(f.shaders[0].object);
    set(0, [f.shaders[0].id]);
    immediate.IASetPrimitiveTopology(4);
    set(27, [4]);
    immediate.IASetVertexBuffers(0, [f.vb.object], [8], [4]);
    set(24, [f.vb.id, 8, 4]);
    const src = write([6, 1, 2, 0, 0]);
    const n = a.required(w, 0, 1, 0, 0);
    const draw = (/** @type {number} */ room)=>
        a.command(w, 0, 1, ...src, ...span(batch, room), 0, 0);
    refused(3, ()=>draw(n - 1));
    assert.equal(draw(n), 0);
    immediate.Draw(6, 2);
    const [, id, used, count] = words(batch, 4);
    assert.equal(used, n);
    const snapshot = h.bytes(batch, n).slice();
    const version = owner.revision(f.vb.id);
    assert.equal(a.held(w, f.vb.id, version), 1);
    refused(-4, ()=>a.ack(w, id, count + 1));
    refused(-2, ()=>draw(n));
    h.clear();
    h.bytes(h.input, 256).fill(0xab);
    const request = span(output, kernel.request_words() * 4);
    refused(3, ()=>a.pass_request(w, id, 0, ...span(output, 959)));
    assert.equal(a.pass_request(w, id, 0, ...request), 0);
    assert.deepEqual(words(output, 9).slice(2), [4, 6, 1, 2, 0, 0, f.shaders[0].id]);
    assert.deepEqual(words(output + 320, 5), [f.vb.id, version, 256, 8, 4]);
    const size = kernel.required(state, ...request);
    const at = batch + 160000;
    assert.equal(kernel.record(state, ...request, 0, 0, 0, ...span(at, size)), 0);
    const recorded = words(at, 8);
    assert.equal(kernel.held(state, f.vb.id, version), 1);
    assert.deepEqual(h.bytes(batch, n), snapshot);
    assert.equal(kernel.ack(state, recorded[1], recorded[3], 0, 0, 0), 0);
    assert.equal(a.held(w, f.vb.id, version), 1);
    h.retire();
    assert.equal(a.held(w, f.vb.id, version), 0);
    passes.release();
}

/** @param {Side} h */
function lifetime(h){
    const { immediate, set, observed, read, owner } = h;
    const buf = h.makeBuffer(2048, 4);
    immediate.VSSetConstantBuffers(0, [buf.object]);
    set(3, [buf.id, 0, 4096]);
    assert.equal(h.release(buf), 0);
    /** @type {Slots} */
    const out = {};
    immediate.VSGetConstantBuffers(0, 1, out);
    const actual = read(3, 3);
    assert.equal(actual[0], h.version === 11 ? buf.id : 0);
    observed(out.buffers?.[0], actual[0]);
    h.clear();
    assert.equal(owner.revision(buf.id), 0);
}

/** @param {Side} h */
function contextSwap(h){
    const { a, w, device, immediate, read, set } = h;
    for (const levels of [[NONE], [0x9300, 0xb100], [0xa001], [NONE, h.level]])
    {
        const status = device.CreateDeviceContextState(levels, IID.ID3D11Device, null);
        const src = h.write(levels);
        h.refused(status | 0, ()=>a.create_saved(w, 11, 0, ...src, levels.length));
    }
    /** @type {{ state?: Child, previous?: Child }} */
    const made = {};
    assert.equal(device.CreateDeviceContextState([h.level], IID.ID3D11Device, made), 0);
    assert.equal(a.create_saved(w, 11, 1, ...h.write([h.level]), 1), 0);
    assert.ok(made.state);
    const saved = h.register(made.state);
    immediate.IASetPrimitiveTopology(11);
    set(27, [11]);
    immediate.SwapDeviceContextState(saved.object, made);
    assert.equal(a.swap_saved(w, saved.id, 1), 0);
    assert.ok(made.previous);
    const old = h.register(made.previous);
    const info = { topology: 0 };
    immediate.IAGetPrimitiveTopology(info);
    assert.equal(read(27, 1)[0], info.topology);
    immediate.SwapDeviceContextState(old.object, made);
    assert.equal(a.swap_saved(w, old.id, 1), 0);
    h.observed(made.previous, a.last_id(w) >>> 0);
    immediate.IAGetPrimitiveTopology(info);
    assert.equal(read(27, 1)[0], info.topology);
    h.release(old);
    h.release(saved);
    h.clear();
}

for (const width of ['i32', 'i64'])
{
    test(`D3D10 and D3D11 engine, Cellar ${width}, getters, lists and consumption`, async t=>{
        const wide = width === 'i64';
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 } });
        try
        {
            assert.equal(run.address, width);
            let base = run.place(ROOM, { name: 'trial' });
            if (wide)
            {
                const far = run.place(HIGH - 65536, { reaching: true });
                run.reach(far, HIGH - far - ROOM, HIGH - far + ROOM);
                base = HIGH - 13;
            }
            for (const [version, level] of [[10, 0xa000], [11, 0xa100], [11, 0xb000]])
            {
                const h = harness(run, base, version, level);
                capabilities(h);
                const f = objects(h);
                for (let seed = 1; seed <= 32; seed++)
                {
                    program(h, f, seed);
                }
                hazards(h, f);
                fixedState(h, f);
                pending(h);
                blocks(h, f);
                queries(h, f);
                consumption(h, f);
                generations(h, f);
                multiple(h, f);
                indirect(h);
                lifetime(h);
                if (version === 11)
                {
                    aspects(h);
                    contextSwap(h);
                    for (const finish of [0, 1])
                    {
                        for (const restore of [0, 1])
                        {
                            lists(h, f, finish, restore);
                        }
                    }
                }
                h.table[0] ^= 1;
                h.refused(-3, ()=>h.a.command(h.w, 0, 23, 0, 0, 0, 0, 0, 0, 0, 0));
                h.table[0] ^= 1;
                if (f.uav)
                {
                    h.release(f.uav);
                }
                for (const child of [...f.shaders, f.rs, f.sample, f.rtv, f.other, f.srv,
                    f.target, f.cb2, f.cb, f.vb])
                {
                    assert.equal(h.release(child), 0);
                }
                assert.equal(h.owner.children(), 0);
                h.engine.release();
                h.engine.release();
                assert.equal(h.a.close(h.w), -3);
                h.owner.dispose();
                if (version === 11)
                {
                    assert.equal(h.immediate.release(), 0);
                }
                assert.equal(h.device.release(), 0);
                t.diagnostic(`D3D${version} ${level.toString(16)}, 32 seeds of 64 calls`);
            }
        }
        finally
        {
            run.close();
        }
    });
}

/** @param {Side} h @param {Fixture} f */
function fixedState(h, f){
    const { a, w, device, immediate: js, read, set, write, observed, output } = h;
    /** @type {{ state?: Child, layout?: Child }} */
    const made = {};
    /** @type {Slots & { blendFactor?: number[], sampleMask?: number, stencilRef?: number,
     *     layout?: Child, format?: number, offset?: number }} */
    const out = {};
    const mask = new Array(8).fill(15);
    const desc = { BlendEnable: new Array(8).fill(false), RenderTargetWriteMask: mask };
    const source = write([...new Array(15).fill(0), 0x0f0f0f0f, 0x0f0f0f0f]);
    assert.equal(a.create_state(w, 1, ...source), device.CreateBlendState(desc, made));
    assert.ok(made.state);
    const blend = h.register(made.state);
    const target = { BlendEnable: false, RenderTargetWriteMask: 15 };
    const second = { IndependentBlendEnable: true, RenderTarget: new Array(8).fill(target) };
    const data = [0, 1, ...Array.from({ length: 8 }, ()=>[0, 0, 0, 0, 0, 0, 0, 15]).flat()];
    assert.equal(a.create_state(w, 2, ...write(data)), device.CreateBlendState1(second, made));
    assert.equal(made.state, blend.object);
    assert.equal(a.last_id(w) >>> 0, blend.id);
    h.release(blend);
    assert.equal(a.describe(w, blend.id, 1, ...span(output, 264)), 0);
    assert.deepEqual(h.words(output, 10), [0, 0, 0, 2, 1, 1, 2, 1, 1, 15]);
    const factors = [0.25, 0.5, 1, -0.75];
    js.OMSetBlendState(blend.object, factors, 0x80000001);
    set(31, [blend.id, ...factors.map(bits), 0x80000001]);
    js.OMGetBlendState(out);
    const row = read(31, 6);
    observed(out.state, row[0]);
    assert.deepEqual(row.slice(1), [...(out.blendFactor ?? []).map(bits), out.sampleMask]);
    const depth = { DepthEnable: true, DepthWriteMask: 1, DepthFunc: 3, StencilEnable: false };
    const native = [1, 1, 3, ...new Array(10).fill(0)];
    const hrDepth = device.CreateDepthStencilState(depth, made);
    assert.equal(a.create_state(w, 3, ...write(native)), hrDepth);
    assert.ok(made.state);
    const state = h.register(made.state);
    js.OMSetDepthStencilState(state.object, 67);
    set(32, [state.id, 67]);
    js.OMGetDepthStencilState(out);
    const ds = read(32, 2);
    observed(out.state, ds[0]);
    assert.equal(ds[1], out.stencilRef);
    js.IASetIndexBuffer(f.vb.object, 57, 14);
    set(25, [f.vb.id, 57, 14]);
    js.IAGetIndexBuffer(out);
    const index = read(25, 3);
    observed(out.buffer, index[0]);
    assert.deepEqual(index.slice(1), [out.format, out.offset]);
    const element = { SemanticName: 'position', SemanticIndex: 0, Format: 6, InputSlot: 0,
        AlignedByteOffset: 4, InputSlotClass: 0, InstanceDataStepRate: 0 };
    const code = passThroughVertexShader();
    for (const offset of [1, 4])
    {
        const input = write([7, 0, 6, 0, offset, 0, 0, 7, 0, 0, 0]);
        const hr = device.CreateInputLayout([{ ...element, AlignedByteOffset: offset }], code,
            made);
        assert.equal(a.create_layout(w, 1, 1, ...input), hr | 0);
    }
    assert.ok(made.layout);
    const layout = h.register(made.layout);
    js.IASetInputLayout(layout.object);
    set(26, [layout.id]);
    js.IAGetInputLayout(out);
    observed(out.layout, read(26, 1)[0]);
    shaderIds(h, f, layout);
    const rect = { left: -3, top: 2, right: 7, bottom: 4 };
    js.RSSetScissorRects([rect]);
    set(30, Object.values(rect));
    const scissors = { count: 0, rects: [rect] };
    js.RSGetScissorRects(scissors);
    assert.deepEqual(read(30, 5), [scissors.count, ...Object.values(scissors.rects[0])
        .map(v=>v >>> 0)]);
    h.clear();
    h.release(layout);
    h.release(state);
    h.release(blend);
}

/** @param {Side} h */
function aspects(h){
    const { a, w, device, immediate: js, owner, write, set, read } = h;
    /** @type {{ resource?: Child, view?: Child }} */
    const out = {};
    const desc = { Width: 8, Height: 8, MipLevels: 1, ArraySize: 1, Format: 44,
        SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags: 72,
        CPUAccessFlags: 0, MiscFlags: 0 };
    const src = write([8, 8, 1, 1, 44, 1, 0, 0, 72, 0, 0]);
    assert.equal(owner.create(3, ...src, 4096, 256), device.CreateTexture2D(desc, null, out));
    assert.ok(out.resource);
    const parent = h.register(out.resource, owner.lastId());
    const inputs = [46, 47].map(format=>{
        const srv = { Format: format, ViewDimension: 4, MostDetailedMip: 0, MipLevels: 1 };
        assert.equal(device.CreateShaderResourceView(parent.object, srv, out), 0);
        assert.equal(owner.view(parent.id, 8, ...write([format, 4, 0, 1, 0, 0])), 0);
        assert.ok(out.view);
        return h.register(out.view, owner.lastId());
    });
    for (let flags = 0; flags <= 3; flags++)
    {
        const dsv = { Format: 45, ViewDimension: 3, Flags: flags, MipSlice: 0 };
        assert.equal(device.CreateDepthStencilView(parent.object, dsv, out), 0);
        assert.equal(owner.view(parent.id, 64, ...write([45, 3, flags, 0, 0, 0])), 0);
        assert.ok(out.view);
        const view = h.register(out.view, owner.lastId());
        js.PSSetShaderResources(0, inputs.map(item=>item.object));
        set(10, inputs.map(item=>item.id), 2);
        js.OMSetRenderTargets([], view.object);
        set(35, [view.id], 0);
        /** @type {Slots} */
        const actual = {};
        js.PSGetShaderResources(0, 2, actual);
        read(10, 2, 2).forEach((id, i)=>h.observed(actual.views?.[i], id));
        assert.equal(a.create_context(w, 1), device.CreateDeferredContext(1, {}) | 0);
        h.clear();
        h.release(view);
    }
    inputs.forEach(h.release);
    h.release(parent);
}

/** @param {Side} h */
function pending(h){
    const { a, w, output, batch, refused, write, words } = h;
    assert.equal(a.create_query(w, 7, 0, 1, 1), 0);
    const id = a.last_id(w) >>> 0;
    h.command(12, [id]);
    const end = write([id, 1]);
    const n = a.required(w, 0, 13, 0, 0);
    assert.equal(a.command(w, 0, 13, ...end, ...span(batch, n), 0, 0), 0);
    const dst = span(output, 4);
    refused(1, ()=>a.get_data(w, id, 4, 1, ...dst));
    refused(6, ()=>a.get_data(w, id, 4, 0, ...dst));
    h.retire();
    refused(1, ()=>a.get_data(w, id, 4, 0, ...dst));
    const src = write([0, 0, 0, 0, 0, 0, NONE, NONE, 0, 0, 0, 0, 0, 0, 2, 3]);
    refused(-4, ()=>a.query_reply(w, id, 2, ...src));
    refused(2, ()=>a.query_reply(w, id, 1, ...span(h.input, 63)));
    assert.equal(a.query_reply(w, id, 1, ...src), 0);
    assert.equal(a.get_data(w, id, 4, 0, ...dst), 0);
    assert.equal(words(output, 1)[0], 1);
    assert.equal(a.object_ref(w, id, 2), 0);
}

/** @param {Side} h */
function indirect(h){
    const { a, w, write, words, batch, list, owner, output, refused } = h;
    const buffer = h.makeBuffer(8192, 1);
    const args = [47, 3, 5, NONE, 4];
    const data = [...args, ...new Array(59).fill(0)];
    const image = new Uint8Array(Uint32Array.from(data).buffer);
    h.device.UpdateSubresource(buffer.object, 0, null, image, 256, 256);
    assert.equal(owner.update(buffer.id, 0, 0, 0, 0, ...write(data), 256, 256), 0);
    const revision = owner.revision(buffer.id);
    const n = a.required(w, 0, 6, 0, 0);
    const dst = span(batch, n);
    const bad = write([buffer.id, 2, 0]);
    refused(5, ()=>a.command(w, 0, 6, ...bad, ...dst, 0, 0));
    const src = write([buffer.id, 0, 0]);
    refused(2, ()=>a.command(w, 0, 6, ...span(h.input, 11), ...dst, 0, 0));
    assert.equal(a.command(w, 0, 6, ...src, ...dst, 0, 0), 0);
    const id = words(batch, 2)[1];
    assert.deepEqual(words(batch + 56, 5), args);
    assert.equal(a.pass_request(w, id, 0, ...span(output, 960)), 0);
    assert.deepEqual(words(output + 84, 4), [buffer.id, revision, 256, 0]);
    assert.equal(a.command(w, 0, 6, ...src, ...span(list, n), 0, 0), 0);
    assert.equal(a.held(w, buffer.id, revision), 2);
    assert.equal(h.release(buffer), 0);
    h.retire(list);
    assert.equal(owner.revision(buffer.id), revision);
    const damaged = h.bytes(batch + 57, 1);
    damaged[0] ^= 128;
    refused(-3, ()=>a.ack(w, id, 1));
    damaged[0] ^= 128;
    h.retire();
    assert.equal(owner.revision(buffer.id), 0);
}

/**
 * @param {Side} h
 * @param {{word: number, api: import('../passes-rust/passes.js').Passes}} passes
 * @param {Uint32Array} expected @param {number[][]} held
 * @param {number[]} [args]
 */
function consume(h, passes, expected, held, args){
    const { a, w, batch, output, bytes, words, refused } = h;
    const { api, word } = passes;
    const state = bytes(word * 4, api.room_bytes());
    const [, id, length, count] = words(batch, 4);
    assert.equal(count, 1);
    const original = bytes(batch, length).slice();
    const prefix = span(output, expected.byteLength);
    const source = args ? span(batch + 56, args.length * 4) : span(0, 0);
    refused(ARG, ()=>a.pass_request(w, id, 1, ...prefix));
    refused(3, ()=>a.pass_request(w, id, 0, ...span(output, expected.byteLength - 1)));
    assert.equal(a.pass_request(w, id, 0, ...prefix), 0);
    assert.deepEqual(words(output, 240), Array.from(expected));
    const size = api.required(word, ...prefix);
    assert.ok(size > 0);
    const dst = batch + 160000;
    const record = (/** @type {number} */ n)=>
        api.record(word, ...prefix, ...source, ...span(dst, n));
    if (args)
    {
        const short = span(batch + 56, source[2] - 1);
        refused(3, ()=>api.record(word, ...prefix, ...short, ...span(dst, size)), state);
    }
    refused(2, ()=>record(size - 1), state);
    assert.equal(record(size), 0);
    const [, serial, , commands, , requestWords] = words(dst, 6);
    assert.equal(requestWords, expected.length);
    bytes(output, expected.byteLength).fill(0xdd);
    assert.deepEqual(words(dst + 768 * 4, requestWords), Array.from(expected));
    if (args)
    {
        assert.deepEqual(words(dst + 48 * 4, args.length), args);
    }
    for (const [resource, revision] of held)
    {
        assert.equal(a.held(w, resource, revision), 1);
        assert.equal(api.held(word, resource, revision), 1);
        assert.equal(api.held(word, resource, revision + 1), 0);
    }
    const ack = (/** @type {number} */ n)=>api.ack(word, serial, n, 0, 0, 0);
    refused(-4, ()=>ack(commands + 1), state);
    assert.equal(ack(commands), 0);
    refused(-4, ()=>ack(commands), state);
    for (const [resource, revision] of held)
    {
        assert.equal(api.held(word, resource, revision), 0);
        assert.equal(a.held(w, resource, revision), 1);
    }
    assert.deepEqual(bytes(batch, length), original);
    h.retire();
    for (const [resource, revision] of held)
    {
        assert.equal(a.held(w, resource, revision), 0);
    }
}

/** @param {Side} h @param {Fixture} f */
function generations(h, f){
    const { a, w, immediate: js, owner, output, batch, set, write, words, refused } = h;
    const passes = createPasses(h.run);
    const vb = h.makeBuffer(12288, 1, 512, true);
    const ib = h.makeBuffer(13312, 2, 384);
    const so = h.makeBuffer(14336, 16, 768);
    const misc = h.version === 11 ? 16 : 0;
    const indirectBuffer = h.makeBuffer(15360, 1, 320, false, misc);
    const targets = [so.id, 28, 0, 44, 0, 0, f.vb.id, NONE];
    const soRow = [so.id, owner.revision(so.id), 768];
    const lastRow = [f.vb.id, owner.revision(f.vb.id), 256];
    const soWords = [...soRow, 28, 0, 0, 0, 44, 0, 0, 0, 0, ...lastRow, NONE];
    const size = a.required(w, 0, 133, 4, NONE);
    const slots = write(targets);
    const bind = (/** @type {number} */ n)=>
        a.set_slots(w, 0, 33, 0, 4, NONE, ...slots, ...span(batch, n));
    refused(3, ()=>bind(size - 1));
    assert.equal(bind(size), 0);
    js.SOSetTargets([so.object, null, null, f.vb.object], [28, 44, 0, NONE]);
    const expected = new Uint32Array(240);
    expected[0] = 3;
    expected.set(soWords, 64);
    consume(h, passes, expected, [soRow, lastRow]);

    const mapping = span(output, 16);
    assert.equal(owner.map(vb.id, 0, 4, 0, ...mapping), 0);
    h.bytes(h.pool + 12288, 512).fill(0x71);
    assert.equal(owner.unmap(vb.id, 0), 0);
    assert.equal(owner.hold(vb.id, 0, ...span(output, owner.spanBytes)), 0);
    const loan = words(output, 10);
    const revision = owner.revision(vb.id);
    assert.deepEqual(loan.slice(0, 3), span(h.pool + 12288, 512));
    assert.deepEqual(loan.slice(6), [revision, loan[7], vb.id, 0]);
    assert.ok(loan[7] && revision > 1 && revision !== vb.id);
    const vbRow = [vb.id, revision, 512];
    const ibRow = [ib.id, owner.revision(ib.id), 384];
    js.IASetVertexBuffers(0, [vb.object, null], [24, 28], [16, 32]);
    set(24, [vb.id, 24, 16, 0, 28, 32], 2);
    js.IASetVertexBuffers(31, [vb.object], [36], [64]);
    set(24, [vb.id, 36, 64], 1, 31);
    js.IASetIndexBuffer(ib.object, 57, 14);
    set(25, [ib.id, 57, 14]);
    js.IASetPrimitiveTopology(4);
    set(27, [4]);
    js.VSSetShader(f.shaders[0].object);
    set(0, [f.shaders[0].id]);
    const flags = h.level === 0xb000 ? 16 : 0;
    const payload = [9, 2, 5, NONE, 8];
    const n = a.required(w, 0, 2, 0, 0);
    assert.equal(a.command(w, 0, 2, ...write(payload), ...span(batch, n), 0, 0), 0);
    expected.set([1, flags | 1, 4, ...payload, f.shaders[0].id]);
    expected.set([...ibRow, 57, 14], 16);
    expected.set([...vbRow, 24, 16, 0, 0, 0, 28, 32], 80);
    expected.set([...vbRow, 36, 64], 235);
    refused(8, ()=>owner.map(vb.id, 0, 4, 0, ...mapping));
    assert.equal(owner.map(vb.id, 0, 4, 0, ...mapping, 16384, 512), 0);
    h.bytes(h.pool + 16384, 512).fill(0x93);
    assert.equal(owner.unmap(vb.id, 0), 0);
    const renamed = owner.revision(vb.id);
    assert.equal(renamed, revision + 1);
    assert.equal(a.held(w, vb.id, renamed), 0);
    assert.deepEqual(h.bytes(h.pool + 12288, 512), new Uint8Array(512).fill(0x71));
    consume(h, passes, expected, [vbRow, ibRow, soRow, lastRow]);
    assert.equal(owner.done(loan[7]), 0);
    refused(-4, ()=>owner.done(loan[7]));

    const current = [vb.id, renamed, 512];
    expected[81] = renamed;
    expected[236] = renamed;
    const data = new Uint32Array(80);
    data.set(payload, 3);
    const bytes = new Uint8Array(data.buffer);
    h.device.UpdateSubresource(indirectBuffer.object, 0, null, bytes, 320, 320);
    assert.equal(owner.update(indirectBuffer.id, 0, 0, 0, 0, ...write(Array.from(data)),
        320, 320), 0);
    const argRow = [indirectBuffer.id, owner.revision(indirectBuffer.id), 320];
    const ops = flags ? [3, 5, 6, 4, 7] : [3, 5, 6];
    for (const op of ops)
    {
        const dispatch = op === 4 || op === 7;
        if (dispatch)
        {
            js.CSSetShader(f.shaders[5].object);
            set(20, [f.shaders[5].id]);
            expected[12] = f.shaders[5].id;
        }
        const args = op >= 5 ? payload.slice(0, op === 7 ? 3 : op === 5 ? 4 : 5) : undefined;
        const input = args ? [indirectBuffer.id, 12, 0] : dispatch ? [2, 7, 3] : [];
        const room = a.required(w, 0, op, 0, 0);
        assert.equal(a.command(w, 0, op, ...write(input), ...span(batch, room), 0, 0), 0);
        expected[0] = dispatch ? 2 : op === 3 ? 4 : 1;
        expected[1] = flags | (args ? 2 : 0) | (op === 6 ? 1 : 0);
        expected.fill(0, 3, 8);
        const held = [current, ibRow, soRow, lastRow];
        if (args)
        {
            expected.set([...argRow, 12, misc], 21);
            held.push(argRow);
        }
        else
        {
            expected.fill(0, 21, 26);
            expected.set(input, 3);
        }
        consume(h, passes, expected, held, args);
        if (misc && args)
        {
            const gpu = write([indirectBuffer.id, 12, 1]);
            assert.equal(a.command(w, 0, op, ...gpu, ...span(batch, room), 0, 0), 0);
            assert.deepEqual(words(batch + 52, 6), [0, 0, 0, 0, 0, 0]);
            expected[1] = flags | 4 | (op === 6 ? 1 : 0);
            consume(h, passes, expected, held);
        }
    }
    h.clear();
    for (const child of [so, ib, vb, indirectBuffer])
    {
        assert.equal(h.release(child), 0);
        assert.equal(owner.revision(child.id), 0);
    }
    passes.release();
}

/** @param {Side} h @param {Fixture} f */
function multiple(h, f){
    const { a, w, write, read, set, batch, output, immediate: js, refused, owner } = h;
    const first = h.makeBuffer(18432, 1);
    const second = h.makeBuffer(18944, 1);
    const strong = h.version === 11;
    const pins = strong ? 1 : 0;
    js.IASetVertexBuffers(2, [first.object, second.object], [8, 24], [0, 4]);
    set(24, [first.id, 8, 0, second.id, 24, 4], 2, 2);
    for (const id of [first.id, second.id])
    {
        assert.equal(owner.reference(id, 3), pins + 1);
        assert.equal(owner.reference(id, 4), pins);
    }
    const original = a.last_id(w);
    const attempt = (/** @type {number} */ n)=>
        a.set_slots(w, 0, 24, 2, 2, NONE, ...span(h.input, n), 0, 0, 0);
    for (const bad of [f.srv.id, NONE, 0x7fffffff, f.rs.id])
    {
        write([second.id, 12, 4, bad, 20, 8]);
        refused(ARG, ()=>attempt(24));
    }
    write([second.id, 12, 4, first.id, 20, 8]);
    refused(2, ()=>attempt(23));
    refused(3, ()=>a.read_slots(w, 0, 24, 2, 2, 0, ...span(output, 23)));
    assert.equal(a.last_id(w), original);
    assert.equal(attempt(24), 0);
    js.IASetVertexBuffers(2, [second.object, first.object], [12, 20], [4, 8]);
    const n = a.required(w, 0, 1, 0, 0);
    assert.equal(a.command(w, 0, 1, ...write([3, 1, 0, 0, 0]), ...span(batch, n), 0, 0), 0);
    for (const child of [first, second])
    {
        assert.equal(h.release(child), 0);
        assert.equal(owner.revision(child.id), 1);
        assert.equal(a.held(w, child.id, 1), 1);
        assert.equal(owner.reference(child.id, 3), pins + 2);
        assert.equal(owner.reference(child.id, 4), pins + 1);
    }
    /** @type {Slots} */
    const out = {};
    js.IAGetVertexBuffers(2, 2, out);
    const seen = read(24, 6, 2, 2);
    assert.deepEqual(seen, [strong ? second.id : 0, 12, 4, strong ? first.id : 0, 20, 8]);
    h.observed(out.buffers?.[0], seen[0]);
    h.observed(out.buffers?.[1], seen[3]);
    const id = h.words(batch, 2)[1];
    assert.equal(a.pass_request(w, id, 0, ...span(output, 960)), 0);
    assert.deepEqual(h.words(output + 360, 10),
        [second.id, 1, 256, 12, 4, first.id, 1, 256, 20, 8]);
    h.retire();
    assert.equal(owner.revision(first.id), pins);
    assert.equal(owner.revision(second.id), pins);
    if (strong)
    {
        // Each object now lives on exactly one binding. Acquire both before dropping either.
        js.IASetVertexBuffers(2, [first.object, second.object], [4, 8], [0, 0]);
        set(24, [first.id, 4, 0, second.id, 8, 0], 2, 2);
        js.IAGetVertexBuffers(2, 2, out);
        const swapped = read(24, 6, 2, 2);
        assert.deepEqual(swapped, [first.id, 4, 0, second.id, 8, 0]);
        h.observed(out.buffers?.[0], swapped[0]);
        h.observed(out.buffers?.[1], swapped[3]);
    }
    h.clear();
    assert.equal(owner.revision(first.id), 0);
    assert.equal(owner.revision(second.id), 0);
    write([f.vb.id, 4, 0, first.id, 8, 0]);
    refused(ARG, ()=>attempt(24));
}

/** @param {Side} h @param {Fixture} f @param {Bound} layout */
function shaderIds(h, f, layout){
    const { a, w, write, read, set, batch, output, immediate: js, refused } = h;
    const ids = f.shaders.map(child=>child.id);
    for (const [i, child] of f.shaders.entries())
    {
        const name = STAGES[i];
        js[name + 'SetShader'](child.object);
        set(4 * i, [child.id]);
        const wrong = ids[(i + 1) % ids.length];
        for (const id of [NONE, 0x80000000, 0x7fffffff, f.vb.id, layout.id, wrong])
        {
            const src = write([id]);
            refused(ARG, ()=>a.set_slots(w, 0, 4 * i, 0, 1, NONE, ...src, 0, 0, 0));
        }
        /** @type {Slots} */
        const out = {};
        js[name + 'GetShader'](out);
        h.observed(out.shader, read(4 * i, 1)[0]);
    }
    js.IASetPrimitiveTopology(4);
    set(27, [4]);
    const src = write([6, 1, 0, 0, 0]);
    const n = a.required(w, 0, 1, 0, 0);
    assert.equal(a.command(w, 0, 1, ...src, ...span(batch, n), 0, 0), 0);
    const id = h.words(batch, 2)[1];
    for (const [i, name] of STAGES.entries())
    {
        js[name + 'SetShader'](null);
        set(4 * i, [0]);
    }
    assert.equal(a.pass_request(w, id, 0, ...span(output, 960)), 0);
    const expected = new Uint32Array(240);
    expected.set([1, h.level === 0xb000 ? 16 : 0, 4, 6, 1]);
    // The pixel shader stays in the draw image. The pass request skips it.
    expected.set([ids[0], ids[1], ids[3] ?? 0, ids[4] ?? 0, ids[5] ?? 0, layout.id], 8);
    expected.set([f.vb.id, h.owner.revision(f.vb.id), 256, 57, 14], 16);
    assert.deepEqual(h.words(output, 240), Array.from(expected));
    const image = batch + 16 + 64 + 20;
    for (const [i, shader] of ids.entries())
    {
        assert.equal(h.words(image + 159 * 4 * i, 1)[0], shader);
    }
    h.retire();
}
