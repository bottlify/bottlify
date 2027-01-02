/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { devicesRun, testHold, testScratch } from '../../../cache/testing.fixture.js';
import { deviceRooms } from '../../device-rooms.fixture.js';
import { miscFlagsIn } from '../../seam/d3d11.js';
import { createBackend } from '../../webgpu/backend.js';
import { createFakeDevice } from '../../webgpu/internal/checked-device.fixture.js';
import { convertTexels, isSixteenBit, sixteenBitFromFloats, threeWordsFromFour }
    from '../blocks.js';
import { D3D10_SDK_VERSION, DXGI_ERROR_INVALID_CALL, DXGI_ERROR_WAS_STILL_DRAWING,
    E_INVALIDARG, E_OUTOFMEMORY } from '../constants.js';
import { D3D10CreateDevice, D3D11CreateDevice } from '../device.js';
import { INDEX_FORMAT, MIPS_GENERATED, PULLED_VERTEX_FORMAT, TEXEL_BYTES, VERTEX_FORMAT,
    VERTEX_FORMAT_BYTES, textureStorage } from '../gpuformats.js';
import { createHeldByHolder } from '../held-bytes.js';
import { createResource } from '../resources.js';
import { clearElement, clearTexel } from '../uavclear.js';
import { resolveViewFormat } from '../validity.js';
import { SOURCE_SHA256 } from './resources.bytes.js';
import { createResources } from './resources.js';

const HIGH = 2 ** 32;
const SIZE = 8192;
const ARG = E_INVALIDARG | 0;
const STILL = DXGI_ERROR_WAS_STILL_DRAWING | 0;
const NOWAIT = 0x100000;
const BAD_CALL = DXGI_ERROR_INVALID_CALL | 0;

/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */
/** @typedef {ReturnType<typeof createResource>} Resource */
/** @typedef {ReturnType<typeof import('../resources.js').createView>} View */
/** @typedef {{ data?: Uint8Array | null, rowPitch?: number, depthPitch?: number,
 *     pData?: number, bytes?: number }} Mapping */
/** @param {number} at @param {number} length @returns {[number, number, number]} */
const span = (at, length)=>[at >>> 0, Math.floor(at / HIGH), length];
/** @param {number[]} words */
const floats = words=>[...new Float32Array(new Uint32Array(words).buffer)];
/** @param {number} seed */
const random = seed=>(/** @type {number} */ n)=>{
    seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
    return Math.floor(seed / HIGH * n);
};

/** @param {Run} run @param {number} pool @param {number} api */
function harness(run, pool, api, flags = 0){
    const level = api === 11 ? 0xb000 : 0xa000;
    const owner = createResources(run, { slots: 12, pool, api, size: SIZE, level,
        options: flags });
    const buffer = run.memory.buffer;
    const table = new Uint8Array(buffer, owner.word * 4, owner.bytes);
    const all = new Uint8Array(buffer, pool - 64, SIZE * 2 + 64).fill(0xc9);
    const raw = pool + SIZE + 7;
    const output = raw + 123;
    const box = raw + 250;
    const input = raw + 512;
    const ptr = run.address === 'i64' ? 8 : 4;
    /** @param {number} at @param {number} len */
    const bytes = (at, len)=>new Uint8Array(buffer, at, len);
    /** @param {number} at @param {number[]} values */
    const write = (at, values)=>bytes(at, values.length * 4).set(
        new Uint8Array(new Uint32Array(values).buffer));
    /** @param {number} at @param {number} count */
    const read = (at, count)=>[...new Uint32Array(bytes(at, count * 4).slice().buffer)];
    /** @param {number} at */
    const pointer = at=>read(at, ptr / 4).reduce((n, part, i)=>n + part * HIGH ** i, 0);
    /** @param {number} answer @param {() => number} call */
    function refused(answer, call, clear = false){
        const original = table.slice();
        const expected = all.slice();
        if (clear)
        {
            const start = output - all.byteOffset;
            expected.fill(0, start, start + ptr);
        }
        for (let attempt = 0; attempt < 2; attempt++)
        {
            assert.equal(call(), answer);
            assert.deepEqual(table, original);
            assert.deepEqual(all, expected);
        }
    }
    /** @param {number} dim @param {number[]} words */
    function make(dim, words, base = 0){
        write(raw, words);
        assert.equal(words.length * 4, owner.descBytes(dim));
        const args = span(raw, words.length * 4);
        const size = owner.required(dim, ...args);
        assert.ok(size > 0);
        assert.equal(owner.create(dim, ...args, base, size), 0);
        return owner.lastId();
    }
    /** @param {number} id @param {number} kind @param {number[]} words */
    function view(id, kind, words){
        write(raw, words);
        assert.equal(owner.view(id, kind, ...span(raw, words.length * 4)), 0);
        return owner.lastId();
    }
    /** @param {number} id */
    const drop = id=>assert.equal(owner.reference(id, 2), 0);
    /** @param {number} id */
    function layout(id, index = 0){
        assert.equal(owner.describe(id, 1, index, ...span(raw, owner.layoutBytes)), 0);
        return read(raw, owner.layoutBytes / 4);
    }
    /** @type {Uint8Array[]} */
    const held = [];
    /** @type {import('../device.js').DeviceOptions} */
    const options = {
        run: devicesRun,
        formatsTier1: flags & 8 ? false : undefined,
        holds(name, length){
            const one = testHold(name, length);
            if (name.startsWith('d3d10/resource/'))
            {
                held.push(one.bytes);
            }
            return one;
        },
    };
    /** @type {import('../device.js').DeviceRequest11} */
    const out = { wantDevice: true, wantContext: false };
    const hr = api === 11 ? D3D11CreateDevice(null, 1, null, 0, [level], out, options)
        : D3D10CreateDevice(null, 0, null, 0, D3D10_SDK_VERSION, out, options);
    assert.equal(hr, 0);
    return { owner, pool, ptr, api, table, raw, output, box, input, bytes, read, write, pointer,
        refused, make, view, drop, layout, device: out.device, held };
}

/** @typedef {ReturnType<typeof harness>} Side */

/** @param {Side} side @param {number} seed */
function program(side, seed){
    const { api, ptr, pool, output, bytes, device, owner, make, read, pointer, held,
        refused, layout } = side;
    const pick = random(seed);
    const dim = 1 + seed % 4;
    const usage = [0, 2, 3, 3, 3][seed % 5];
    const access = [0, 1, 1, 2, 3][seed % 5] << 16;
    const bind = usage === 3 ? 0 : 8;
    const tail = [usage, bind, access, 0];
    const w = 9 + pick(13);
    const h = 3 + pick(6);
    const z = 2 + pick(3);
    const f = pick(2) ? 28 : 61;
    const words = dim === 1 ? [w, ...tail] : dim === 2 ? [w, 3, 2, f, ...tail]
        : dim === 3 ? [w, h, 3, 2, f, 1, 0, ...tail] : [w, h, z, 3, f, ...tail];
    if (api === 11 && dim === 1)
    {
        words.push(0);
    }
    const common = { Usage: usage, BindFlags: bind, CPUAccessFlags: access, MiscFlags: 0 };
    const desc = dim === 1 ? { ...common, ByteWidth: w }
        : { ...common, Width: w, Height: dim >= 3 ? h : undefined,
            Depth: dim === 4 ? z : undefined, Format: f, MipLevels: 3,
            ArraySize: dim === 4 ? undefined : 2,
            SampleDesc: dim === 3 ? { Count: 1, Quality: 0 } : undefined };
    /** @type {{ resource?: Resource }} */
    const out = {};
    held.length = 0;
    const method = dim === 1 ? 'CreateBuffer' : `CreateTexture${dim - 1}D`;
    assert.equal(device[method](desc, null, out), 0);
    const js = out.resource;
    assert.ok(js);
    const id = make(dim, words);
    const size = layout(id)[2];
    const data = bytes(pool, size);
    const total = dim === 1 ? 1 : dim === 4 ? 3 : 6;
    const len = ptr + (api === 11 ? 8 : Math.max(0, dim - 2) * 4);
    assert.equal(owner.mappedBytes(api, dim), len);
    assert.equal(owner.spanBytes, 40);
    let version = 1;
    for (let turn = 0; turn < 18; turn++)
    {
        const mode = turn < 7 ? turn : 1 + pick(5);
        const index = turn === 7 ? total : pick(total);
        const flags = pick(2) * NOWAIT | pick(65536);
        const priority = pick(HIGH);
        js.SetEvictionPriority(priority);
        assert.equal(owner.setPriority(id, priority), 0);
        assert.equal(owner.priority(id), js.GetEvictionPriority());
        if (api === 11)
        {
            const lod = (pick(120) - 30) / 8;
            device.SetResourceMinLOD(js, lod);
            assert.equal(owner.setMinLod(id, lod), 0);
            assert.equal(owner.minLod(id), device.GetResourceMinLOD(js));
        }
        const guard = bytes(output - 1, 42).fill(0x71);
        /** @type {Mapping} */
        const mapped = {};
        const hr = js.Map(index, mode, flags, mapped);
        const call = (n = len)=>owner.map(id, index, mode, flags, ...span(output, n));
        if (hr !== 0)
        {
            assert.equal(hr | 0, ARG);
            assert.equal(mapped.data, null);
            refused(hr | 0, call, api === 11);
        }
        else
        {
            const level = layout(id, index);
            const address = pool + level[3];
            const length = level[6] * level[9];
            const target = bytes(address, length);
            refused(4, ()=>call(len - 1));
            assert.equal(call(), hr);
            assert.equal(pointer(output), address);
            assert.equal(owner.mapped(id, index), mode);
            assert.equal(guard[0], 0x71);
            assert.ok(guard.subarray(len + 1).every(byte=>byte === 0x71));
            if (len >= ptr + 4)
            {
                assert.equal(read(output + ptr, 1)[0], mapped.rowPitch);
            }
            if (len >= ptr + 8)
            {
                assert.equal(read(output + ptr + 4, 1)[0], mapped.depthPitch);
            }
            assert.ok(mapped.data);
            assert.deepEqual(target, mapped.data);
            if (mode !== 1)
            {
                for (let i = 0; i < 13; i++)
                {
                    const at = pick(length);
                    const value = pick(256);
                    target[at] = value;
                    mapped.data[at] = value;
                }
                version++;
            }
            guard.fill(0x71);
            refused(4, ()=>owner.unmap(id, index, ...span(output, 39)));
            assert.equal(js.Unmap(index), undefined);
            assert.equal(owner.unmap(id, index, ...span(output, 40)), 0);
            if (mode === 1)
            {
                assert.ok(guard.every(byte=>byte === 0x71));
            }
            else
            {
                assert.deepEqual(read(output, 10), [...span(address, length), mapped.rowPitch,
                    mapped.depthPitch, mode, version, 0, id, index]);
            }
            assert.equal(owner.mapped(id, index), 0);
        }
        assert.equal(owner.revision(id), version);
        refused(0, ()=>owner.unmap(id, index));
        assert.deepEqual(data, held[0] ?? new Uint8Array(size));
    }
    assert.equal(owner.reference(id, 2), js.release());
}

/** @param {Side} side */
async function readiness(side){
    const { owner, pool, api, ptr, make, output, input, read, bytes, pointer,
        refused, drop } = side;
    const desc = { ByteWidth: 64, Usage: 3, BindFlags: 0, CPUAccessFlags: 0x30000 };
    const id = make(1, api === 11 ? [64, 3, 0, 0x30000, 0, 0] : [64, 3, 0, 0x30000, 0]);
    const data = new Uint8Array(64);
    /** @type {boolean[][]} */
    const written = [];
    /** @type {() => void} */
    let settle = ()=>{};
    /** @type {Promise<void> | null} */
    let pending = new Promise(resolve=>{
        settle = ()=>resolve(undefined);
    });
    let reading = false;
    const js = createResource({ dimension: 1, desc, interfaces: [], retainDevice(){},
        releaseDevice(){}, device: ()=>side.device, storage: {
            retain(){}, letGo(){},
            pending: ()=>pending,
            stillRead: ()=>reading,
            map: ()=>({ data, rowPitch: 64, depthPitch: 64, address: pool, bytes: 64 }),
            unmap: (resource, index, discard, keep)=>written.push([discard, keep]),
        } });
    const answer = span(output, owner.mappedBytes(api, 1));
    const map = (flags = 0)=>owner.map(id, 0, 3, flags, ...answer);
    refused(-2, ()=>owner.map(id, 0, 3, NOWAIT, ...span(pool - 1, 16)));
    refused(-2, ()=>owner.map(id, 0, 3, NOWAIT, ...span(owner.word * 4, 16)));
    refused(-2, ()=>owner.map(id, 0, 3, NOWAIT, output >>> 0, 0xffffffff, 16));
    refused(ARG, ()=>owner.map(id, 0, 3, 0, 0, 0, 0, 0, 0, 11));
    assert.equal(owner.map(id, 0, 1, 0, 0, 0, 0, 0, 0, 10), 0);
    assert.equal(owner.unmap(id, 0), 0);
    assert.equal(owner.beginReadback(id, 0), 0);
    const token = owner.pending(id);
    assert.ok(token > 0);
    refused(7, ()=>owner.beginReadback(id, 0));
    refused(7, map);
    assert.equal(js.Map(0, 3, NOWAIT, {}) | 0, STILL);
    bytes(output, 24).fill(0xdd);
    refused(STILL, ()=>map(NOWAIT), api === 11);
    assert.equal(js.Map(0, 4, NOWAIT, {}) | 0, ARG);
    refused(ARG, ()=>owner.map(id, 0, 4, NOWAIT, ...answer), api === 11);
    /** @type {Mapping} */
    const mapped = {};
    const waiting = js.Map(0, 3, 0, mapped);
    assert.equal(js.pendingReadback(), pending);
    /** @param {number} n */
    const deliver = (n, number = token, at = input)=>owner.readback(id, 0, 0, 0, 0,
        ...span(at, n), 64, 64, number);
    bytes(input, 64).fill(0xa6);
    refused(-4, ()=>deliver(64, token + 1));
    refused(-2, ()=>deliver(64, token, pool));
    refused(6, ()=>deliver(63));
    assert.equal(deliver(64), 0);
    data.set(bytes(input, 64));
    pending = null;
    settle();
    assert.equal(await waiting, map());
    assert.equal(pointer(output), mapped.pData);
    assert.deepEqual(bytes(pool, 64), mapped.data);
    assert.equal(owner.pending(id), 0);
    refused(-4, ()=>deliver(64));
    refused(9, ()=>owner.hold(id, 0, ...span(output, 40)));
    refused(9, ()=>owner.beginReadback(id, 0));
    // The second Map replaces the first. A read alone has no writeback.
    assert.equal(owner.map(id, 0, 1, 0, ...answer), js.Map(0, 1, 0, {}));
    js.Unmap(0);
    assert.equal(owner.unmap(id, 0), 0);
    assert.deepEqual(written, []);
    assert.equal(owner.revision(id), 2);
    reading = true;
    assert.equal(owner.hold(id, 0, ...span(output, 40)), 0);
    const loan = read(output, 10)[7];
    assert.equal(js.Map(0, 3, NOWAIT, {}) | 0, STILL);
    refused(STILL, ()=>map(NOWAIT), api === 11);
    refused(8, map);
    assert.equal(owner.done(loan), 0);
    reading = false;
    assert.equal(map(), js.Map(0, 3, 0, mapped));
    assert.equal(owner.unmap(id, 0), 0);
    js.Unmap(0);
    assert.deepEqual(written, [[false, false]]);
    assert.equal(owner.beginReadback(id, 0), 0);
    const next = owner.pending(id);
    assert.notEqual(next, token);
    refused(-4, ()=>owner.cancelReadback(id, token));
    drop(id);
    assert.equal(js.release(), 0);
    assert.equal(owner.held(0, 1), 64);
    assert.equal(owner.cancelReadback(id, next), 0);
    assert.equal(owner.held(0, 1), 0);
    assert.equal(owner.pending(id), ARG);
    assert.equal(ptr, owner.mappedBytes(10, 1));
}

/** @param {Side} side */
function renames(side){
    const { owner, pool, api, output, bytes, make, read, pointer, drop, refused, write, raw,
        table } = side;
    const words = api === 11 ? [96, 2, 1, 65536, 0, 0] : [96, 2, 1, 65536, 0];
    const id = make(1, words);
    const data = new Uint8Array(96);
    /** @type {boolean[][]} */
    const writes = [];
    const js = createResource({ dimension: 1, interfaces: [], retainDevice(){},
        releaseDevice(){}, device: ()=>side.device,
        desc: { ByteWidth: 96, Usage: 2, BindFlags: 1, CPUAccessFlags: 65536 },
        storage: {
            retain(){}, letGo(){},
            map: ()=>({ data, rowPitch: 96, depthPitch: 96 }),
            unmap: (resource, index, discard, keep)=>writes.push([discard, keep]),
        } });
    /** @type {Mapping} */
    const mapped = {};
    const report = createHeldByHolder();
    const first = {};
    const second = {};
    report.held(first, 'mapped-buffer', 96);
    const native = span(output, owner.mappedBytes(api, 1));
    const result = span(output, 40);
    assert.equal(owner.map(id, 0, 4, 0, ...native), js.Map(0, 4, 0, mapped));
    bytes(pool, 96).fill(0x33);
    assert.ok(mapped.data);
    mapped.data.fill(0x33);
    refused(-2, ()=>owner.unmap(id, 0, ...span(pool, 40), 1));
    refused(4, ()=>owner.unmap(id, 0, ...span(output, 39), 1));
    assert.equal(owner.unmap(id, 0, ...result, 1), 0);
    js.Unmap(0);
    const loan = read(output, 10)[7];
    assert.ok(loan > 0);
    assert.deepEqual(read(output, 10), [...span(pool, 96), 96, 96, 4, 2, loan, id, 0]);
    assert.equal(owner.hold(id, 0, ...result), 0);
    const other = read(output, 10)[7];
    assert.notEqual(loan, other);
    const rename = (base = 128, capacity = 96)=>owner.map(id, 0, 4, 0, ...native, base, capacity);
    refused(8, ()=>owner.map(id, 0, 5, 0, ...native));
    refused(8, ()=>owner.map(id, 0, 4, 0, ...native));
    refused(-2, ()=>rename(95));
    refused(1, ()=>rename(128, 95));
    refused(-2, ()=>owner.map(id, 0, 5, 0, ...native, 128, 96));
    assert.equal(rename(), js.Map(0, 4, 0, mapped));
    report.held(second, 'mapped-buffer', 96);
    assert.equal(pointer(output), pool + 128);
    assert.deepEqual(bytes(pool + 128, 96), bytes(pool, 96));
    bytes(pool + 128, 27).fill(0xdd);
    mapped.data.fill(0xdd, 0, 27);
    assert.equal(owner.unmap(id, 0), 0);
    js.Unmap(0);
    assert.equal(owner.map(id, 0, 5, 0, ...native), js.Map(0, 5, 0, mapped));
    assert.equal(pointer(output), pool + 128);
    bytes(pool + 157, 30).fill(0x88);
    mapped.data.fill(0x88, 29, 59);
    assert.equal(owner.unmap(id, 0, ...result), 0);
    js.Unmap(0);
    assert.deepEqual(bytes(pool + 128, 96), data);
    assert.deepEqual(writes, [[true, false], [true, false], [false, true]]);
    assert.equal(js.release(), 0);
    assert.deepEqual(read(output, 10), [...span(pool + 128, 96), 96, 96, 5, 4, 0, id, 0]);
    assert.ok(bytes(pool, 96).every(byte=>byte === 0x33));
    assert.equal(owner.done(other), 0);
    refused(-4, ()=>owner.done(other));
    assert.equal(owner.held(0, 1), 192);
    assert.ok(report.line().startsWith(`mapped-buffer ${owner.held(0, 0)}:`));
    write(raw, words);
    refused(-2, ()=>owner.create(1, ...span(raw, words.length * 4), 0, 96));
    assert.equal(owner.done(loan), 0);
    report.letGo(first);
    assert.ok(report.line().startsWith(`mapped-buffer ${owner.held(0, 0)}:`));
    assert.equal(owner.held(0, 1), 96);
    assert.ok(owner.held(0, 2) >= 192);
    assert.equal(owner.hold(id, 0, ...result), 0);
    const active = read(output, 10)[7];
    let last = table.length - 1;
    while (last > 0 && !table[last])
    {
        last--;
    }
    table[last] ^= 1;
    refused(-3, ()=>owner.done(active));
    refused(-3, ()=>owner.map(id, 0, 4, 0, ...native));
    table[last] ^= 1;
    drop(id);
    assert.equal(owner.held(0, 1), 96);
    assert.equal(owner.done(active), 0);
    report.letGo(second);
    assert.equal(owner.held(0, 1), 0);
    refused(ARG, ()=>owner.map(id, 0, 4, 0, ...native));
    const again = make(1, words);
    assert.ok(again > id);
    refused(-4, ()=>owner.done(active));
    drop(again);
}

/** @param {Side} side */
function formats(side){
    const { owner, device, output, input, bytes, write, read, refused } = side;
    const pick = random(0xb10c);
    const cases = [
        [0x80000000, 0x7f800000, 0xff800000, 0xff808888],
        [0x3f000000, 0xbf000000, 0x33800000, 0x33000000],
        [0x3f801000, 0x3f803000, 0x477fe000, 0x47800000],
        [0xffffffff, 0x8001, 0x7c01, 0x1234abcd],
        ...Array.from({ length: 10 }, ()=>Array.from({ length: 4 }, ()=>pick(HIGH))),
    ];
    refused(-2, ()=>owner.clearValue(28, 1, 1, ...span(input, 16), ...span(input + 15, 16)));
    refused(4, ()=>owner.clearValue(28, 1, 1, ...span(input, 16), ...span(output, 15)));
    refused(6, ()=>owner.clearValue(28, 1, 1, ...span(input, 15), ...span(output, 16)));
    refused(4, ()=>owner.checkQuality(28, 4, ...span(output, 3)));
    for (let f = 0; f <= 101; f++)
    {
        const vertex = VERTEX_FORMAT[f] ?? PULLED_VERTEX_FORMAT[f];
        assert.equal(owner.vertexBytes(f), VERTEX_FORMAT_BYTES[vertex] ?? 0);
        const index = INDEX_FORMAT[f];
        assert.equal(owner.indexBytes(f), index ? VERTEX_FORMAT_BYTES[index] : 0);
        const storage = textureStorage(f, 0, { compressed: false });
        for (const flags of [0, 1, 2, 4, 8])
        {
            const kept = textureStorage(f, 0, { compressed: !!(flags & 1), astc: !!(flags & 2),
                depth32Stencil: !(flags & 4), formatsTier1: !(flags & 8) });
            assert.equal(owner.texelBytes(owner.storage(f, 0, flags)),
                kept ? TEXEL_BYTES[kept.format] ?? 0 : 0);
        }
        const features = { support: 0xffffffff };
        const status = device.CheckFormatSupport(f, features);
        assert.equal(owner.checkFormat(f, 2, 1, ...span(output, 4)), status | 0);
        assert.equal(read(output, 1)[0], features.support, `format support ${f}`);
        assert.equal(owner.gpuFilter(owner.storage(f, 0, 0)),
            Number(MIPS_GENERATED.test(storage?.format ?? '')));
        for (const swap of [0, 1])
        {
            for (let requested = 0; requested <= 100; requested++)
            {
                assert.equal(owner.viewFormat(f, requested, swap),
                    resolveViewFormat(f, requested, !!swap) ?? 0);
            }
        }
        for (const samples of [0, 1, 2, 4, 8, 32, 33, 0xffffffff])
        {
            const out = { levels: 0x22222222 };
            write(output, [out.levels]);
            const hr = device.CheckMultisampleQualityLevels(f, samples, out);
            assert.equal(owner.checkQuality(f, samples, ...span(output, 4)), hr | 0);
            assert.equal(read(output, 1)[0], out.levels);
        }
        for (const words of cases)
        {
            write(input, words);
            for (const float of [0, 1])
            {
                const values = float ? floats(words) : words;
                const packed = clearElement(f, values, !!float);
                const texel = clearTexel(f, values, !!float);
                for (const shader of [0, 1])
                {
                    const expected = shader && texel ? new Uint8Array(texel.buffer) : packed;
                    const guard = bytes(output - 1, 18).fill(0xc3);
                    const hr = owner.clearValue(f, float, shader, ...span(input, 16),
                        ...span(output, expected?.byteLength ?? 16));
                    assert.equal(hr, expected ? 0 : 12);
                    const whole = new Uint8Array(18).fill(0xc3);
                    if (expected)
                    {
                        whole.set(expected, 1);
                    }
                    assert.deepEqual(guard, whole, `format ${f} float ${float} texel ${shader}`);
                }
            }
            assert.deepEqual(read(input, 4), words);
        }
    }
}

/** @param {Side} side */
function clears(side){
    const { owner, device, input, bytes, write, make, view, pool, held,
        refused, layout } = side;
    const pick = random(0x6711);
    for (const dim of [3, 4])
    {
        for (const f of [10, 24, 26, 28, 30, 35, 41, 58, 61, 65, 87])
        {
            const typeless = f === 30 ? 27 : f;
            const desc = { Width: 7, Height: 5, MipLevels: 2, Format: typeless,
                Usage: 0, BindFlags: 128, CPUAccessFlags: 0, MiscFlags: 0 };
            /** @type {{ resource?: Resource }} */
            const made = {};
            held.length = 0;
            const hr = dim === 3 ? device.CreateTexture2D({ ...desc, ArraySize: 4,
                SampleDesc: { Count: 1, Quality: 0 } }, null, made)
                : device.CreateTexture3D({ ...desc, Depth: 4 }, null, made);
            assert.equal(hr, 0);
            const resource = made.resource;
            assert.ok(resource);
            const id = make(dim, dim === 3 ? [7, 5, 2, 4, typeless, 1, 0, 0, 128, 0, 0]
                : [7, 5, 4, 2, typeless, 0, 128, 0, 0]);
            const size = layout(id)[2];
            const actual = bytes(pool, size);
            for (let pass = 0; pass < 4; pass++)
            {
                const mip = pass >> 1;
                const count = dim === 4 && mip ? 1 : 2;
                const shape = dim === 3 ? 5 : 8;
                const range = dim === 3 ? { FirstArraySlice: 1, ArraySize: count }
                    : { FirstWSlice: 1, WSize: count };
                /** @type {{ view?: View }} */
                const seen = {};
                assert.equal(device.CreateUnorderedAccessView(resource, { Format: f,
                    ViewDimension: shape, MipSlice: mip, ...range }, seen), 0);
                assert.ok(seen.view);
                const v = view(id, 128, [f, shape, mip, 1, count]);
                const float = pass & 1;
                const words = Array.from({ length: 4 }, ()=>pick(HIGH));
                write(input, words);
                const values = float ? floats(words) : words;
                const method = float ? 'ClearUnorderedAccessViewFloat'
                    : 'ClearUnorderedAccessViewUint';
                const before = owner.revision(id);
                const result = clearElement(f, values, !!float) ? 0 : 12;
                refused(6, ()=>owner.clearUav(v, float, ...span(input, 15)));
                refused(-2, ()=>owner.clearUav(v, float, ...span(pool, 16)));
                assert.equal(device[method](seen.view, values), undefined);
                assert.equal(owner.clearUav(v, float, ...span(input, 16)), result);
                assert.equal(owner.revision(id), before + Number(result === 0));
                assert.equal(held.length, 1);
                assert.deepEqual(actual, held[0]);
                assert.equal(owner.reference(v, 2), seen.view.release());
            }
            assert.equal(owner.reference(id, 2), resource.release());
        }
    }
}

/** @param {Side['device']} device @param {number} size */
function staging(device, size){
    /** @type {{ resource?: Resource }} */
    const made = {};
    assert.equal(device.CreateBuffer({ ByteWidth: size, Usage: 3, BindFlags: 0,
        CPUAccessFlags: 0x20000, MiscFlags: 0 }, [{ pSysMem: new Uint8Array(size) }], made), 0);
    assert.ok(made.resource);
    return made.resource;
}

/** @param {Resource} target @param {Uint8Array} expected */
async function compareReadback(target, expected){
    const pending = target.pendingReadback();
    assert.ok(pending);
    await pending;
    /** @type {Mapping} */
    const mapped = {};
    assert.equal(target.Map(0, 1, 0, mapped), 0);
    assert.deepEqual(mapped.data, expected);
    target.Unmap(0);
}

/** @param {Side} side @param {Side['device']} device @param {View} js @param {number} v */
async function countRanges(side, device, js, v){
    const { owner, make, bytes, pool, output, write, refused, drop } = side;
    const count = 0x11223344;
    const gpu = make(1, [6, 0, 1, 0, 0, 0], 160);
    for (const offset of [4, 1, 3, 5])
    {
        const dst = make(1, [6, 3, 0, 0x20000, 0, 0], 128);
        const target = staging(device, 6);
        const guarded = bytes(pool + 126, 10);
        guarded.fill(0xa5, 0, 2);
        guarded.fill(0xa5, 8);
        const expected = new Uint8Array(6);
        const room = Math.min(4, 6 - offset);
        expected.set(Uint8Array.of(0x44, 0x33, 0x22, 0x11).subarray(0, room), offset);
        js.setInitialCount(count);
        assert.equal(device.CopyStructureCount(target, offset, js), undefined);
        await compareReadback(target, expected);
        assert.equal(target.release(), 0);
        assert.equal(owner.counter(v, 1, count), 0);
        const before = owner.revision(dst);
        const cpu = owner.revision(v);
        refused(ARG, ()=>owner.copyCount(gpu, offset, v, cpu));
        refused(ARG, ()=>owner.copyCount(dst, 6, v, cpu));
        refused(ARG, ()=>owner.copyCount(dst, 0xffffffff, v, cpu));
        assert.equal(owner.copyCount(dst, offset, v, cpu), 0);
        const answer = Uint8Array.of(0xa5, 0xa5, ...expected, 0xa5, 0xa5);
        assert.deepEqual(guarded, answer);
        assert.equal(owner.revision(dst), before + 1);
        drop(dst);

        const retry = make(1, [6, 3, 0, 0x20000, 0, 0], 128);
        // A stale CPU value must not supply any byte of the reply.
        assert.equal(owner.counter(v, 1, 0xdeadbeef), 0);
        assert.equal(owner.counter(v, 2), 0);
        const stale = owner.revision(v);
        refused(13, ()=>owner.copyCount(retry, offset, v, stale));
        assert.equal(owner.counter(v, 2), 0);
        const version = owner.revision(v);
        write(output, [count]);
        const reply = (n = room, rev = version, at = output)=>
            owner.copyCount(retry, offset, v, rev, ...span(at, n));
        refused(-4, ()=>reply(room, stale));
        refused(ARG, ()=>owner.copyCount(gpu, offset, v, version));
        refused(13, ()=>owner.copyCount(retry, offset, v, version));
        refused(6, ()=>reply(room - 1));
        refused(-2, ()=>reply(room, version, pool + 128));
        assert.equal(reply(), 0);
        assert.deepEqual(guarded, answer);
        assert.equal(owner.revision(retry), 2);
        assert.equal(owner.hiddenCount(v), 0xdeadbeef);
        if (room < 4)
        {
            assert.equal(reply(4), 0);
            assert.deepEqual(guarded, answer);
            assert.equal(owner.revision(retry), 3);
        }
        assert.equal(owner.counter(v, 1, count), 0);
        refused(-4, reply);
        drop(retry);
    }
    assert.equal(owner.counter(v, 1, count), 0);
    assert.equal(owner.copyCount(gpu, 0, v, owner.revision(v)), 0);
    assert.deepEqual([...bytes(pool + 160, 6)], [0x44, 0x33, 0x22, 0x11, 0, 0]);
    drop(gpu);
}

/** @param {Side} side */
async function bufferClears(side){
    const { owner, output, input, bytes, write, make, view, drop, pool, refused } = side;
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    /** @type {import('../device.js').DeviceRequest11} */
    const out = { wantDevice: true, wantContext: false };
    assert.equal(D3D11CreateDevice(null, 1, null, 0, [0xb000], out,
        { ...deviceRooms(), backend }), 0);
    const device = out.device;
    const target = staging(device, 96);
    for (const [f, misc, stride, flags] of [[39, 32, 4, 1], [0, 64, 12, 4],
        [30, 0, 4, 0], [6, 0, 12, 0], [61, 0, 1, 0]])
    {
        const id = make(1, [96, 0, 128, 0, misc, misc === 64 ? stride : 0]);
        const v = view(id, 128, [f, 1, 2, 3, flags]);
        /** @type {{ resource?: Resource }} */
        const made = {};
        const desc = { ByteWidth: 96, Usage: 0, BindFlags: 128, CPUAccessFlags: 0,
            ...miscFlagsIn(misc), StructureByteStride: misc === 64 ? stride : 0 };
        assert.equal(device.CreateBuffer(desc, [{ pSysMem: new Uint8Array(96) }], made), 0);
        assert.ok(made.resource);
        /** @type {{ view?: View }} */
        const seen = {};
        assert.equal(device.CreateUnorderedAccessView(made.resource, { Format: f,
            ViewDimension: 1, FirstElement: 2, NumElements: 3, Flags: flags }, seen), 0);
        assert.ok(seen.view);
        const values = [0x41200000, 0xfedcba98, 0x12345678, 0x87654321];
        write(input, values);
        const expected = new Uint8Array(96);
        device.ClearUnorderedAccessViewUint(seen.view, values);
        assert.equal(owner.clearUav(v, 0, ...span(input, 16)), 0);
        const one = misc ? new Uint8Array(new Uint32Array([values[0]]).buffer)
            : clearElement(f, values, false);
        assert.ok(one);
        for (let at = 2 * stride; at < 5 * stride; at += one.length)
        {
            expected.set(one, at);
        }
        assert.deepEqual(bytes(pool, 96), expected);
        device.Flush();
        await device.idle();
        device.CopyResource(target, made.resource);
        await compareReadback(target, expected);
        const words = [0x3f000000, 0xbf800000, 0x40000000, 0x3f800000];
        write(input, words);
        const floatsIn = floats(words);
        const converted = misc ? null : clearElement(f, floatsIn, true);
        if (f === 61)
        {
            assert.deepEqual(converted, Uint8Array.of(0x80));
        }
        device.ClearUnorderedAccessViewFloat(seen.view, floatsIn);
        if (converted)
        {
            for (let at = 2 * stride; at < 5 * stride; at += converted.length)
            {
                expected.set(converted, at);
            }
            assert.equal(owner.clearUav(v, 1, ...span(input, 16)), 0);
            assert.deepEqual(bytes(pool, 96), expected);
        }
        else
        {
            refused(12, ()=>owner.clearUav(v, 1, ...span(input, 16)));
        }
        device.Flush();
        await device.idle();
        device.CopyResource(target, made.resource);
        await compareReadback(target, expected);
        if (flags === 4)
        {
            const dst = make(1, [16, 3, 0, 0x20000, 0, 0], 128);
            for (const count of [0xffffffff, 7, 0xfffffffe, 0xffffffff])
            {
                seen.view.setInitialCount(count);
                assert.equal(owner.counter(v, 1, count), 0);
                assert.equal(owner.hiddenCount(v), seen.view.hiddenCount);
                assert.equal(owner.counter(v), Number(seen.view.counterSet));
                assert.equal(owner.copyCount(dst, 4, v, owner.revision(v)), 0);
                assert.equal(side.read(pool + 132, 1)[0], seen.view.hiddenCount);
            }
            const previous = owner.revision(v);
            assert.equal(owner.counter(v, 2), 0);
            const now = owner.revision(v);
            refused(-4, ()=>owner.copyCount(dst, 4, v, previous));
            const aligned = make(1, [16, 0, 1, 0, 0, 0], 160);
            refused(ARG, ()=>owner.copyCount(aligned, 5, v, now));
            drop(aligned);
            refused(13, ()=>owner.copyCount(dst, 4, v, now));
            refused(6, ()=>owner.copyCount(dst, 4, v, now, ...span(output, 3)));
            write(output, [123]);
            assert.equal(owner.copyCount(dst, 4, v, now, ...span(output, 4)), 0);
            assert.deepEqual(side.read(pool + 128, 4), [0, 123, 0, 0]);
            drop(dst);
            await countRanges(side, device, seen.view, v);
        }
        seen.view.release();
        made.resource.release();
        drop(v);
        drop(id);
    }
    assert.equal(target.release(), 0);
    await device.idle();
    assert.deepEqual(gpu.errors, []);
    assert.equal(device.release(), 0);
    await device.idle();
    backend.dispose();
}

/** @param {Side} side */
function images(side){
    const { owner, pool, device, bytes, read, write, input, output, box, refused, make,
        drop } = side;
    const pick = random(0xb107);
    for (const f of [6, 7, 8, 11, 13, 35, 37, 56, 58, 65])
    {
        const kept = textureStorage(f, 0, { formatsTier1: false });
        assert.ok(kept?.conversion);
        const support = { support: 0 };
        assert.equal(owner.checkFormat(f, 0, 1, ...span(output, 4)),
            device.CheckFormatSupport(f, support) | 0);
        assert.equal(read(output, 1)[0], support.support);
        const gpu = TEXEL_BYTES[kept.format];
        const step = owner.unitBytes(f);
        const row = 5 * gpu;
        const pitch = row + 7;
        const total = 2 * pitch + row;
        const reply = bytes(input, total);
        const tight = new Uint8Array(3 * row);
        reply.fill(0x55);
        for (let y = 0; y < 3; y++)
        {
            const values = Array.from({ length: row / 4 }, ()=>pick(HIGH));
            values[0] = [0xff802222, 0x3f000000, 0xbf000000][y];
            write(input + y * pitch, values);
            tight.set(reply.subarray(y * pitch, y * pitch + row), y * row);
        }
        const expected = isSixteenBit(kept.conversion)
            ? sixteenBitFromFloats(kept.conversion, tight)
            : f === 65 ? tight.filter((_, i)=>i % 4 === 3) : threeWordsFromFour(tight);
        const src = make(3, [5, 3, 1, 1, f, 1, 0, 0, 8, 0, 0]);
        const dst = make(3, [3, 2, 1, 1, f, 1, 0, 3, 0, 0x20000, 0], 256);
        const image = reply.slice();
        write(box, [1, 1, 0, 5, 3, 1]);
        for (const id of [src, dst])
        {
            const same = id === src;
            assert.equal(owner.beginReadback(id, 0), 0);
            const token = owner.pending(id);
            const version = owner.revision(src);
            const area = same ? span(0, 0) : span(box, 24);
            const call = (n = 0, stride = pitch)=>owner.copyFromGpu(id, 0, 0, 0, 0, src, 0,
                ...area, token, version, ...span(n ? input : 0, n), stride);
            refused(16, call);
            refused(-2, ()=>call(total, row - 1));
            refused(6, ()=>call(total - 1));
            assert.equal(call(total), 0);
            refused(-4, ()=>call(total));
            assert.deepEqual(reply, image);
            assert.deepEqual(bytes(pool, 15 * step), expected);
        }
        assert.deepEqual(bytes(pool + 256, 6 * step), Uint8Array.from([
            ...expected.slice(6 * step, 9 * step), ...expected.slice(11 * step, 14 * step),
        ]));
        const out = input + 512;
        const guard = bytes(out - 1, total + 2).fill(0x55);
        const packed = convertTexels(kept.conversion, expected, 5, 3);
        assert.ok(packed);
        const answer = guard.slice();
        for (let y = 0; y < 3; y++)
        {
            answer.set(packed.subarray(y * row, y * row + row), 1 + y * pitch);
        }
        const upload = (length = total, stride = pitch)=>owner.uploadRows(src, 0,
            0, 0, 0, ...span(out, length), stride, 0);
        refused(4, ()=>upload(total - 1));
        refused(-2, ()=>upload(total, row - 1));
        assert.equal(upload(), 0);
        assert.deepEqual(guard, answer);
        assert.deepEqual(bytes(pool, 15 * step), expected);
        drop(src);
        drop(dst);
    }
    const opaque = make(3, [3, 2, 1, 1, 92, 1, 0, 0, 8, 0, 0]);
    bytes(input, 24).fill(0x57);
    assert.equal(owner.update(opaque, 0, 0, 0, 0, ...span(input, 24), 12, 0), 0);
    write(box, [1, 0, 0, 3, 2, 1]);
    assert.equal(owner.uploadRows(opaque, 0, ...span(box, 24), ...span(output, 16), 8, 0), 0);
    assert.ok(read(output, 4).every(word=>word === 0xff575757));
    assert.ok(bytes(pool, 24).every(value=>value === 0x57));
    drop(opaque);
    const bc = make(3, [8, 8, 1, 1, 71, 1, 0, 0, 8, 0, 0]);
    refused(-1, ()=>owner.uploadRows(bc, 0, 0, 0, 0, ...span(output, 32), 16, 0));
    assert.equal(owner.beginReadback(bc, 0), 0);
    const token = owner.pending(bc);
    refused(-1, ()=>owner.copyFromGpu(bc, 0, 0, 0, 0, bc, 0, 0, 0, 0, token, 1));
    assert.equal(owner.cancelReadback(bc, token), 0);
    drop(bc);
}

/** @param {Side} side */
function delivery(side){
    const { owner, pool, api, input, output, box, make, layout, view, drop, bytes, write,
        refused, pointer, read } = side;
    const id = make(4, [7, 5, 3, 2, 61, 3, 0, 0x30000, 0]);
    const src = make(4, [7, 5, 3, 2, 61, 0, 8, 0, 0], 256);
    const target = bytes(pool, layout(id)[2]);
    const expected = new Uint8Array(target.length);
    write(box, [1, 1, 1, 6, 4, 3]);
    const source = bytes(input, 128);
    source.set(Uint8Array.from({ length: 128 }, (_, i)=>i + 1));
    assert.equal(owner.beginReadback(id, 0), 0);
    const token = owner.pending(id);
    const args = span(box, 24);
    /** @param {number} length */
    const deliver = (length, pitch = 9, at = input)=>owner.readback(id, 0, ...args,
        ...span(at, length), pitch, 31, token);
    refused(7, ()=>owner.copyResource(id, src));
    refused(7, ()=>owner.copyRegion(id, 0, 0, 0, 0, src, 0));
    refused(7, ()=>owner.map(id, 1, 1, 0, ...span(output, 16)));
    refused(3, ()=>owner.readback(id, 0, ...span(box, 23), ...span(input, 54), 9, 31, token));
    refused(6, ()=>deliver(53));
    refused(-2, ()=>deliver(54, 9, box + 23));
    refused(-2, ()=>deliver(54, 0xffffffff));
    assert.equal(deliver(54), 0);
    const check = new Uint8Array(80).fill(0x88);
    for (let z = 0; z < 2; z++)
    {
        for (let y = 0; y < 3; y++)
        {
            const start = z * 31 + y * 9;
            const part = source.subarray(start, start + 5);
            expected.set(part, (z + 1) * 35 + (y + 1) * 7 + 1);
            check.set(part, 1 + z * 37 + y * 8);
        }
    }
    assert.deepEqual(target, expected);
    bytes(output - 1, 80).fill(0x88);
    /** @param {number} length */
    const give = (length, pitch = 8, plane = 37, at = output)=>owner.readRows(id, 0, ...args,
        ...span(at, length), pitch, plane);
    refused(4, ()=>give(57));
    refused(-2, ()=>give(58, 4));
    refused(-2, ()=>give(58, 8, 20));
    refused(-2, ()=>give(58, 8, 37, owner.word * 4));
    assert.equal(give(58), 0);
    assert.deepEqual(bytes(output - 1, 80), check);
    const answer = span(output, 16);
    assert.equal(owner.map(id, 0, 3, 0, ...answer), 0);
    assert.equal(owner.map(id, 1, 2, 0, ...answer), 0);
    assert.equal(pointer(output), pool + 105);
    const watch = input + 160;
    const record = watch + 40;
    write(watch, [5, 47, 46, 58]);
    const split = (n = 204, length = 16, at = record)=>owner.writeSpans(id, 0,
        ...span(watch, length), 2, ...span(at, n));
    refused(-2, split);
    write(watch + 8, [50, 55]);
    refused(5, ()=>split(204, 15));
    refused(4, ()=>split(203));
    refused(-2, ()=>split(204, 16, watch + 15));
    assert.equal(split(), 0);
    assert.deepEqual(read(record, 51), [5,
        ...span(pool + 5, 2), 7, 5, 0, 0, 7, 1, 1,
        ...span(pool + 7, 28), 7, 0, 1, 0, 7, 5, 1,
        ...span(pool + 35, 7), 7, 0, 0, 1, 7, 1, 2,
        ...span(pool + 42, 5), 7, 0, 1, 1, 5, 2, 2,
        ...span(pool + 50, 5), 7, 1, 2, 1, 6, 3, 2]);
    refused(9, ()=>owner.copyResource(id, src));
    assert.equal(owner.unmap(id, 1), 0);
    assert.equal(owner.unmap(id, 0), 0);
    assert.equal(owner.copyResource(id, src), 0);
    assert.ok(target.every(n=>n === 0));
    assert.equal(owner.beginReadback(id, 0), 0);
    const next = owner.pending(id);
    const copy = (n = 0, version = 1, at = input)=>owner.copyFromGpu(id, 0, 4, 3, 0, src, 0,
        ...args, next, version, ...span(n ? at : 0, n), 8, 41);
    refused(16, copy);
    refused(-4, ()=>copy(121, 2));
    refused(6, ()=>copy(120));
    refused(-2, ()=>copy(121, 1, box));
    assert.equal(copy(121), 0);
    refused(-4, ()=>copy(121));
    assert.equal(owner.pending(id), 0);
    expected.fill(0);
    for (let z = 0; z < 2; z++)
    {
        for (let row = 0; row < 2; row++)
        {
            const start = (z + 1) * 41 + (row + 1) * 8 + 1;
            expected.set(source.slice(start, start + 3), z * 35 + (row + 3) * 7 + 4);
        }
    }
    assert.deepEqual(target, expected);
    drop(id);
    drop(src);

    const bc = make(3, [9, 6, 1, 1, 71, 1, 0, 0, 8, 0, 0]);
    write(box, [3, 3, 0, 9, 6, 1]);
    assert.equal(owner.update(bc, 0, ...args, ...span(input, 49), 25, 0), 0);
    assert.equal(owner.readRows(bc, 0, ...args, ...span(output, 48), 24, 0), 0);
    assert.deepEqual(bytes(output, 48), Uint8Array.from([...source.slice(0, 24),
        ...source.slice(25, 49)]));
    drop(bc);

    const ms = make(3, [4, 2, 1, 1, 27, 4, 0, 0, 40, 0, 0]);
    const dst = make(3, [8, 4, 2, 2, 29, 1, 0, 0, 40, 0, 0], 256);
    const srv = view(ms, 8, [29, 6, -1, -1, -1, -1]);
    assert.equal(owner.describe(srv, 2, 0, ...span(output, 48)), 0);
    assert.deepEqual(read(output, 12).slice(9), [29, 0, 0]);
    write(box, [28, 4, 0, 1, 0, 0]);
    refused(ARG, ()=>owner.view(ms, 8, ...args));
    refused(ARG, ()=>owner.view(ms, 8));
    refused(ARG, ()=>owner.copyRegion(dst, 3, 1, 0, 0, ms, 0));
    const resolve = (length = 0, at = input)=>owner.resolve(dst, 3, ms, 0, 29, 1, 1,
        ...span(length ? at : 0, length), 20);
    refused(ARG, ()=>owner.resolve(dst, 3, ms, 0, 28, 1, 1));
    refused(ARG, ()=>owner.resolve(dst, 2, ms, 0, 29, 1, 1));
    refused(ARG, ()=>owner.resolve(dst, 3, ms, 1, 29, 1, 1));
    refused(10, resolve);
    refused(6, ()=>resolve(35));
    refused(-2, ()=>resolve(36, pool));
    assert.equal(resolve(36), 0);
    refused(-4, ()=>resolve(36));
    const full = new Uint8Array(320);
    full.set(source.slice(0, 16), 288);
    full.set(source.slice(20, 36), 304);
    assert.deepEqual(bytes(pool + 256, 320), full);
    drop(srv);
    drop(ms);
    drop(dst);

    const texture = make(3, [8, 4, 4, 3, 61, 1, 0, 0, 40, 0, 1]);
    const chain = view(texture, 8, [61, 5, 1, -1, 1, 2]);
    refused(11, ()=>owner.gpuMips(chain, 1));
    refused(6, ()=>owner.gpuMips(chain, 1, ...span(input, 5)));
    refused(-2, ()=>owner.gpuMips(chain, 1, ...span(pool, 6)));
    assert.equal(owner.gpuMips(chain, 1, ...span(input, 6)), 0);
    refused(-4, ()=>owner.gpuMips(chain, 1, ...span(input, 6)));
    const chainBytes = new Uint8Array(3 * 43);
    chainBytes.set(source.slice(0, 3), 43 + 40);
    chainBytes.set(source.slice(3, 6), 86 + 40);
    assert.deepEqual(bytes(pool, 129), chainBytes);
    drop(chain);
    drop(texture);

    const dc = make(3, [5, 3, 1, 1, 87, 1, 0, 0, 32, 0, api === 11 ? 512 : 32]);
    /** @type {{ resource?: Resource }} */
    const made = {};
    assert.equal(side.device.CreateTexture2D({ Width: 5, Height: 3, MipLevels: 1,
        ArraySize: 1, Format: 87, SampleDesc: { Count: 1, Quality: 0 }, Usage: 0,
        BindFlags: 32, CPUAccessFlags: 0, MiscFlags: 32 }, null, made), 0);
    const js = made.resource;
    assert.ok(js);
    refused(js.CloseDC() | 0, ()=>owner.closeDC(dc));
    const opened = js.OpenDC(false);
    assert.equal(owner.openDC(dc, 0, ...answer), opened.hr | 0);
    assert.equal(read(output, 1)[0], opened.rowPitch);
    assert.equal(pointer(output + side.ptr), pool);
    refused(js.OpenDC(true).hr | 0, ()=>owner.openDC(dc, 1, ...answer));
    assert.ok(opened.data);
    opened.data.fill(0x93, 5, 21);
    bytes(pool, 60).fill(0x93, 5, 21);
    assert.equal(owner.closeDC(dc, ...span(output, 40)), js.CloseDC() | 0);
    assert.deepEqual(bytes(pool, 60), opened.data);
    assert.deepEqual(read(output, 6), [...span(pool, 60), 20, 60, 6]);
    assert.equal(owner.reference(dc, 2), js.release());
    const rect = make(3, [3, 2, 1, 1, 28, 1, 0, 3, 0, 0x30000, 0]);
    refused(ARG, ()=>owner.map(rect, 0, 5, 0, ...answer, 0, 0, 1));
    assert.equal(owner.map(rect, 0, 3, 0, ...answer, 0, 0, 1), 0);
    assert.equal(read(output, 1)[0], 12);
    assert.equal(pointer(output + side.ptr), pool);
    assert.equal(owner.unmap(rect, 0), 0);
    drop(rect);
}

/** @param {Side} side */
function deferred(side){
    const { owner, pool, output, input, make, pointer, bytes, ptr, refused, drop } = side;
    const id = make(1, [64, 2, 1, 0x10000, 0, 0]);
    const out = span(output, ptr + 8);
    const list = span(input, 64);
    bytes(output, 16).fill(0xcd);
    refused(0x887c0004 | 0, ()=>owner.mapDeferred(3, id, 5, ...out), true);
    refused(ARG, ()=>owner.mapDeferred(3, id, 2, ...out), true);
    refused(1, ()=>owner.mapDeferred(3, id, 4, ...out, 128, 63));
    refused(-2, ()=>owner.mapDeferred(3, id, 4, ...out, 63, 64));
    assert.equal(owner.mapDeferred(3, id, 4, ...out, 128, 64), 0);
    assert.equal(pointer(output), pool + 128);
    bytes(pool + 128, 64).fill(0x3c);
    refused(4, ()=>owner.unmapDeferred(3, id, ...span(input, 63)));
    assert.equal(owner.unmapDeferred(3, id, ...list), 0);
    refused(0x887c0004 | 0, ()=>owner.mapDeferred(4, id, 5, ...out), true);
    assert.equal(owner.mapDeferred(3, id, 5, ...out), 0);
    assert.equal(pointer(output), pool + 128);
    bytes(pool + 128, 32).fill(42);
    assert.ok(bytes(pool, 64).every(byte=>byte === 0));
    refused(6, ()=>owner.writeMapped(id, ...span(input, 63)));
    assert.equal(owner.writeMapped(id, ...list), 0);
    assert.ok(bytes(pool, 64).every(byte=>byte === 0x3c));
    assert.equal(owner.unmapDeferred(3, id, ...list, 1), 0);
    assert.equal(owner.held(0, 1), 64);
    assert.equal(owner.writeMapped(id, ...list), 0);
    assert.deepEqual(bytes(pool, 64), bytes(pool + 128, 64));
    drop(id);
}

/** @param {Side} side */
function fullTable(side){
    const { owner, make, api, pool, output, ptr, drop, refused, bytes, pointer } = side;
    const id = make(2, [3, 1, 13, 61, 3, 0, 0x30000, 0]);
    const out = span(output, owner.mappedBytes(api, 2));
    for (let i = 0; i < 12; i++)
    {
        assert.equal(owner.map(id, i, 3, 0, ...out), 0);
        assert.equal(pointer(output), pool + i * 3);
    }
    bytes(output, ptr + 8).fill(0xc9);
    refused(E_OUTOFMEMORY | 0, ()=>owner.map(id, 12, 3, 0, ...out), api === 11);
    assert.equal(owner.unmap(id, 4), 0);
    assert.equal(owner.map(id, 12, 3, 0, ...out), 0);
    assert.equal(pointer(output), pool + 36);
    drop(id);
    for (let i = 0; i <= 12; i++)
    {
        assert.equal(owner.unmap(id, i), 0);
    }
    assert.equal(owner.held(1, 1), 0);
}

/** @param {Side} side */
async function sharing(side){
    const { owner, device, api, ptr, output, make, pointer, refused, drop } = side;
    const answer = span(output, ptr);
    for (const flags of api === 11 ? [0, 2, 256, 2304] : [0, 2, 16])
    {
        const id = make(3, [4, 4, 1, 1, 28, 1, 0, 0, 40, 0, flags]);
        const desc = { Width: 4, Height: 4, MipLevels: 1, ArraySize: 1, Format: 28,
            SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags: 40, CPUAccessFlags: 0,
            ...api === 11 ? miscFlagsIn(flags) : { MiscFlags: flags } };
        /** @type {{ resource?: Resource }} */
        const made = {};
        assert.equal(device.CreateTexture2D(desc, null, made), 0);
        const js = made.resource;
        assert.ok(js);
        /** @type {{ handle?: number }} */
        const seen = {};
        const hr = js.GetSharedHandle(seen);
        const nt = Number(js.ntShareKey() !== null);
        const key = js.ntShareKey() ?? seen.handle ?? 0;
        if (flags)
        {
            refused(14, ()=>owner.shareKey(id, nt, ...answer));
            assert.ok(key);
            assert.equal(owner.attachShare(id, key), 0);
            refused(BAD_CALL, ()=>owner.attachShare(id, key + 4));
        }
        assert.equal(owner.shareKey(id, 0, ...answer), hr | 0);
        assert.equal(owner.shareKey(id, nt, ...answer), 0);
        assert.equal(pointer(output), key);
        const acquire = (lo = 0, hi = 0)=>owner.syncKey(id, 1, 1, lo, hi);
        assert.equal(acquire(), (await js.AcquireSync(0, 0)) | 0);
        if (flags > 2)
        {
            refused((await js.AcquireSync(0, 0)) | 0, acquire);
            refused(15, ()=>owner.syncKey(id, 2, 1, 7, 1, 250));
            refused(BAD_CALL, ()=>owner.syncKey(id, 2, 2, 7, 1));
            assert.equal(owner.syncKey(id, 1, 2, 7, 1), js.ReleaseSync(HIGH + 7) | 0);
            refused((await js.AcquireSync(7, 0)) | 0, ()=>acquire(7));
            assert.equal(acquire(7, 1), (await js.AcquireSync(HIGH + 7, 0)) | 0);
            assert.equal(owner.syncKey(id, 1, 3, 0, 0), 0);
            refused(0x80, ()=>owner.syncKey(id, 2, 1, 7, 1));
        }
        drop(id);
        js.release();
    }
}

for (const address of ['i32', 'i64'])
{
    test(`D3D resource traffic, map ABI and held versions in Cellar ${address}`, async t=>{
        assert.equal(SOURCE_SHA256, sourceDigest(PARTS.resources));
        const wide = address === 'i64';
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 } });
        const near = run.place(SIZE * 3, { name: 'dxgate' });
        try
        {
            assert.equal(run.address, address);
            if (wide)
            {
                const far = run.place(HIGH - 65536, { reaching: true });
                run.reach(far, HIGH - far - 65536, HIGH - far + 65536);
            }
            const pool = wide ? HIGH - 29 : near + 67;
            for (const api of [10, 11])
            {
                const side = harness(run, pool, api);
                try
                {
                    formats(side);
                    for (let seed = 1; seed <= 40; seed++)
                    {
                        program(side, seed);
                    }
                    await readiness(side);
                    renames(side);
                    delivery(side);
                    fullTable(side);
                    await sharing(side);
                    if (api === 11)
                    {
                        deferred(side);
                        clears(side);
                        await bufferClears(side);
                    }
                    assert.equal(side.owner.children(), 0);
                    assert.equal(side.device.release(), 0);
                    t.diagnostic(`D3D${api}, 40 seeded map programs and 102 format codes`);
                }
                finally
                {
                    side.owner.dispose();
                }
                const guard = side.bytes(side.output, 16).fill(0xdd);
                assert.equal(side.owner.map(1, 0, 1, 0, ...span(side.output, 16)), -3);
                assert.equal(side.owner.done(1), -3);
                assert.ok(guard.every(value=>value === 0xdd));
            }
            const extra = harness(run, pool, 11, 8);
            try
            {
                images(extra);
                assert.equal(extra.device.release(), 0);
            }
            finally
            {
                extra.owner.dispose();
            }
        }
        finally
        {
            run.give(near);
            run.close();
        }
    });
}
