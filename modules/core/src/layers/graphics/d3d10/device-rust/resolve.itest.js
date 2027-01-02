/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bufferReaching, createMemory } from '@bottlify/cellar';
import { sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { testScratch } from '../../../cache/testing.fixture.js';
import { deviceRooms } from '../../device-rooms.fixture.js';
import { createBackend } from '../../webgpu/backend.js';
import { createFakeDevice } from '../../webgpu/internal/checked-device.fixture.js';
import { D3D10_SDK_VERSION, E_INVALIDARG } from '../constants.js';
import { D3D10CreateDevice, D3D11CreateDevice } from '../device.js';
import { createResources } from '../resources-rust/resources.js';
import { SOURCE_SHA256 } from './device.bytes.js';
import { createDevice10 } from './device.js';

const HIGH = 2 ** 32;
const ROOM = 16384;
const SIZE = 156;
const VERSION = 0x44310001;
/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */
/** @typedef {ReturnType<typeof setup>} Side */
/** @typedef {ReturnType<Side['texture']>} Texture */
/** @typedef {ReturnType<typeof import('../resources.js').createResource>} Resource */
/** @typedef {{ calls: [string, unknown[]][], release: () => number }} List */
/** @typedef {{ ResolveSubresource: (dst: Resource, to: number, src: Resource, from: number,
 *     format: number) => void, FinishCommandList: (restore: boolean,
 *     result: { list?: List }) => number, release: () => number }} Deferred */
/** @param {number} at @param {number} n @returns {[number, number, number]} */
const span = (at, n)=>[at >>> 0, Math.floor(at / HIGH), n];

/** @param {Run} run @param {number} base @param {number} api */
function setup(run, base, api){
    const level = api === 11 ? 0xb000 : 0xa000;
    const pool = base + 4096;
    const owner = createResources(run, { slots: 16, level, api, pool, size: 8192 });
    const engine = createDevice10(run, owner, { slots: 8, places: 2, journal: 1024 });
    const { api: a, word: w } = engine;
    const input = base + 2;
    const batch = base + 256;
    const list = base + 512;
    const out = base + 768;
    const reply = base + 1024;
    /** @param {number} at @param {number} n */
    const bytes = (at, n)=>new Uint8Array(bufferReaching(run.memory, at + n), at, n);
    /** @param {number} at @param {number} n */
    function words(at, n){
        const data = new DataView(bufferReaching(run.memory, at + n * 4), at, n * 4);
        return Array.from({ length: n }, (_, i)=>data.getUint32(i * 4, true));
    }
    /** @param {number[]} values */
    function write(values){
        const raw = new Uint8Array(Uint32Array.from(values).buffer);
        bytes(input, raw.length).set(raw);
        return span(input, raw.length);
    }
    const areas = [bytes(base, ROOM), bytes(w * 4, engine.bytes),
        bytes(owner.word * 4, owner.bytes)];
    /** @param {number} status @param {() => number} call */
    function refused(status, call){
        const before = areas.map(area=>area.slice());
        for (let i = 0; i < 2; i++)
        {
            assert.equal(call(), status);
            areas.forEach((area, j)=>assert.deepEqual(area, before[j]));
        }
    }
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    /** @type {import('../device.js').DeviceRequest11} */
    const made = { wantDevice: true, wantContext: api === 11 };
    const options = { ...deviceRooms(), backend };
    assert.equal(api === 11 ? D3D11CreateDevice(null, 1, null, 0, [level], made, options)
        : D3D10CreateDevice(null, 0, null, 0, D3D10_SDK_VERSION, made, options), 0);
    const js = made.device;
    const immediate = made.context ?? js;
    /** @type {{ context?: Deferred }} */
    const deferred = {};
    if (api === 11)
    {
        assert.equal(js.CreateDeferredContext(0, deferred), 0);
        assert.equal(a.create_context(w, 0), 0);
    }
    const ctx = api === 11 ? a.last_id(w) >>> 0 : 0;
    /** @type {Map<number, Resource>} */
    const objects = new Map();
    /** @param {number} format @param {number} samples */
    function texture(format, samples, width = 4, height = 2, levels = 1, bind = 40){
        const usage = bind ? 0 : 3;
        const cpu = bind ? 0 : 0x20000;
        const desc = write([width, height, levels, levels, format, samples, 0,
            usage, bind, cpu, 0]);
        const offset = objects.size * 512;
        /** @type {{ resource?: Resource }} */
        const result = {};
        assert.equal(js.CreateTexture2D({ Width: width, Height: height, MipLevels: levels,
            ArraySize: levels, Format: format, SampleDesc: { Count: samples, Quality: 0 },
            Usage: usage, BindFlags: bind, CPUAccessFlags: cpu, MiscFlags: 0 }, null, result), 0);
        assert.ok(result.resource);
        assert.equal(owner.create(3, ...desc, offset, 512), 0);
        const id = owner.lastId();
        objects.set(id, result.resource);
        // cold: pair each fixture texture with its reference object once.
        return { id, object: result.resource, offset };
    }
    async function close(){
        if (ctx)
        {
            assert.ok(deferred.context);
            assert.equal(a.object_ref(w, ctx, 2), deferred.context.release());
            assert.equal(immediate.release(), 0);
        }
        for (const [id, resource] of objects)
        {
            assert.equal(a.object_ref(w, id, 2), resource.release());
        }
        assert.equal(owner.children(), 0);
        engine.release();
        owner.dispose();
        assert.equal(js.release(), 0);
        await js.idle();
        assert.deepEqual(gpu.errors, []);
        backend.dispose();
    }
    // cold: one pair of devices and a guarded Cellar window per API and memory width.
    return { a, w, owner, js, immediate, deferred, ctx, gpu, texture, close, input, batch,
        list, out, reply, pool, bytes, words, write, refused };
}

/** @param {Side} h @param {Texture} dst @param {Texture} src @param {number} to
 * @param {number} format @param {number} ctx @param {number} seed */
async function record(h, dst, src, to, format, ctx, seed){
    const { a, w, owner, batch, list, out, input, bytes, words, write, refused } = h;
    const v = owner.revision(dst.id);
    const args = [dst.id, to, src.id, 0, format];
    const data = write(args);
    const expected = [140, 19, 20, 21, 2, ...new Uint32Array(11), ...args,
        dst.id, dst.id, v, 320, v, 0x80000000, 2, src.id, src.id, 1, 32, 1, 0x80000002, 1];
    const guard = bytes(batch - 1, SIZE + 2).fill(0x9a);
    assert.equal(a.required(w, 0, 19, 0, 0), SIZE);
    const issue = (room = SIZE, n = 20)=>a.checked_command(w, ctx, 19,
        ...span(input, n), ...span(batch, ctx ? 0 : room), 0, 0);
    refused(2, ()=>issue(SIZE, 19));
    refused(-2, ()=>a.checked_command(w, ctx, 19, ...data, ...span(input + 1, SIZE), 0, 0));
    if (!ctx)
    {
        refused(3, ()=>issue(SIZE - 1));
        assert.equal(owner.hold(dst.id, to, ...span(out, 40)), 0);
        refused(8, issue);
        assert.equal(owner.done(words(out, 8)[7]), 0);
    }
    assert.equal(issue(), 0);
    bytes(input, 20).fill(0xbd);
    const before = h.gpu.count('beginRenderPass');
    if (ctx)
    {
        const context = h.deferred.context;
        assert.ok(context);
        context.ResolveSubresource(dst.object, to, src.object, 0, format);
        /** @type {{ list?: List }} */
        const result = {};
        assert.equal(context.FinishCommandList(false, result), 0);
        assert.ok(result.list);
        assert.equal(result.list.calls.length, 1);
        const [method, saved] = result.list.calls[0];
        assert.equal(method, 'ResolveSubresource');
        assert.equal(saved[0], dst.object);
        assert.equal(saved[2], src.object);
        assert.equal(a.required(w, ctx, 0, 0, 0), SIZE);
        refused(3, ()=>a.finish(w, ctx, 0, ...span(list, SIZE - 1)));
        assert.equal(a.finish(w, ctx, 0, ...span(list, SIZE)), 0);
        const number = a.last_id(w) >>> 0;
        const sealed = [VERSION, number, SIZE, 0, ...expected];
        assert.deepEqual(words(list, SIZE / 4), sealed);
        assert.deepEqual(words(list + 80, 5), [dst.id, saved[1], src.id, saved[3], saved[4]]);
        assert.equal(a.required(w, 0, 24, number, 0), SIZE);
        const execute = (n = SIZE)=>a.execute(w, 0, number, 0, ...span(batch, n), 0, 0);
        refused(3, ()=>execute(SIZE - 1));
        assert.equal(owner.beginReadback(src.id, 0), 0);
        refused(7, execute);
        assert.equal(owner.cancelReadback(src.id, owner.pending(src.id)), 0);
        assert.equal(execute(), 0);
        h.immediate.ExecuteCommandList(result.list, false);
        assert.deepEqual(words(list, SIZE / 4), sealed);
        assert.equal(a.object_ref(w, number, 2), result.list.release());
    }
    else
    {
        h.immediate.ResolveSubresource(dst.object, to, src.object, 0, format);
    }
    const id = a.last_id(w) >>> 0;
    assert.deepEqual(words(batch, SIZE / 4), [VERSION, id, SIZE, 1, ...expected]);
    assert.equal(guard[0], 0x9a);
    assert.equal(guard[SIZE + 1], 0x9a);
    h.js.Flush();
    await h.js.idle();
    const passes = h.gpu.of('beginRenderPass').slice(before);
    assert.equal(passes.length, 1);
    const { descriptor } = passes[0];
    assert.equal(descriptor.label, 'pass:d3d10:resolve');
    const view = descriptor.colorAttachments[0].view.viewDescriptor;
    assert.equal(view.format, format === 29 ? 'rgba8unorm-srgb' : 'rgba8unorm');
    assert.equal(view.baseMipLevel, to % 2);
    assert.equal(view.baseArrayLayer, to >>> 1);
    consume(h, id, dst, src, v, seed);
}

/** @param {Side} h @param {number} id @param {Texture} dst @param {Texture} src
 * @param {number} version @param {number} seed */
function consume(h, id, dst, src, version, seed){
    const { a, w, owner, out, batch, bytes, words, refused, reply, pool } = h;
    const sealed = bytes(batch, SIZE).slice();
    const guard = bytes(out - 1, 42).fill(0x6a);
    const extract = (n = 40)=>a.resource_call(w, id, 0, 0, ...span(out, n));
    refused(3, ()=>extract(39));
    refused(-2, ()=>a.resource_call(w, id, 0, 0, ...span(batch + 80, 40)));
    refused(5, ()=>a.resource_call(w, id, 0, 1, ...span(out, 40)));
    const changed = bytes(batch + 96, 1);
    changed[0] ^= 1;
    refused(-4, extract);
    refused(-3, ()=>a.ack(w, id, 1));
    changed[0] ^= 1;
    assert.equal(extract(), 0);
    assert.equal(guard[0], 0x6a);
    assert.equal(guard[41], 0x6a);
    assert.deepEqual(words(out, 10), [19, dst.id, version, src.id, 1,
        ...span(batch + 80, 20), 0, dst.id]);
    const [, target, v, source, rev, lo, hi] = words(out, 10);
    const [, to, , from, format] = words(lo + hi * HIGH, 5);
    const supply = (n = 0)=>owner.resolve(target, to, source, from, format, v, rev,
        ...span(n ? reply : 0, n), 20);
    const pixels = bytes(reply, 36);
    for (let i = 0; i < pixels.length; i++)
    {
        pixels[i] = (seed + i * 31) & 255;
    }
    const expected = bytes(pool, 8192).slice();
    const offset = dst.offset + (to >>> 1) * 160 + 128;
    expected.set(pixels.subarray(0, 16), offset);
    expected.set(pixels.subarray(20), offset + 16);
    refused(10, supply);
    refused(6, ()=>supply(35));
    assert.equal(supply(36), 0);
    assert.deepEqual(bytes(pool, 8192), expected);
    assert.equal(owner.revision(target), v + 1);
    assert.equal(owner.revision(source), rev);
    refused(-4, extract);
    refused(-4, ()=>supply(36));
    refused(-4, ()=>a.ack(w, id, 0));
    assert.equal(a.held(w, target, v), 1);
    assert.equal(a.held(w, source, rev), 1);
    assert.equal(a.ack(w, id, 1), 0);
    assert.equal(a.held(w, target, v), 0);
    assert.equal(a.held(w, source, rev), 0);
    refused(-4, ()=>a.ack(w, id, 1));
    refused(-4, extract);
    assert.deepEqual(bytes(batch, SIZE), sealed);
}

/** @param {Side} h */
async function program(h){
    const { a, w, owner, texture, write, batch, refused, immediate } = h;
    const sources = [27, 28, 29].map(f=>texture(f, 4));
    const targets = [27, 28, 29].map(f=>texture(f, 1, 8, 4, 2));
    const [ms, linear, srgb] = sources;
    const [plain, unorm, gamma] = targets;
    /** @param {Texture} dst @param {Texture} src @param {number} f */
    function ignored(dst, src, f, to = 1, from = 0){
        const data = write([dst.id, to, src.id, from, f]);
        refused(5, ()=>a.checked_command(w, 0, 19, ...data, ...span(batch, SIZE), 0, 0));
        immediate.ResolveSubresource(dst.object, to, src.object, from, f);
    }
    ignored(plain, texture(28, 1), 28);
    ignored(ms, linear, 28, 0);
    ignored(texture(28, 1, 5, 2), linear, 28, 0);
    ignored(texture(28, 1, 4, 3), linear, 28, 0);
    ignored(texture(28, 1, 4, 2, 1, 0), linear, 28, 0);
    ignored(plain, ms, 28, 4);
    ignored(plain, ms, 28, 1, 1);
    ignored(plain, ms, 27);
    ignored(plain, ms, 87);
    ignored(gamma, linear, 29);
    ignored(unorm, srgb, 29);
    /** @type {{ resource?: Resource }} */
    const line = {};
    assert.equal(h.js.CreateTexture1D({ Width: 4, MipLevels: 1, ArraySize: 1, Format: 28,
        Usage: 0, BindFlags: 8, CPUAccessFlags: 0, MiscFlags: 0 }, null, line), 0);
    assert.ok(line.resource);
    assert.equal(owner.create(2, ...write([4, 1, 1, 28, 0, 8, 0, 0]), 7680, 16), 0);
    const lineId = owner.lastId();
    const wrong = write([lineId, 0, linear.id, 0, 28]);
    const wrongKind = ()=>a.checked_command(w, 0, 19, ...wrong, ...span(batch, SIZE), 0, 0);
    refused(E_INVALIDARG | 0, wrongKind);
    immediate.ResolveSubresource(line.resource, 0, linear.object, 0, 28);
    assert.equal(a.object_ref(w, lineId, 2), line.resource.release());
    h.js.Flush();
    await h.js.idle();
    assert.equal(h.gpu.count('beginRenderPass'), 0);
    // R16_TYPELESS bound for depth has no R16_FLOAT color storage.
    const depth = texture(53, 4, 4, 2, 1, 64);
    const color = texture(54, 1);
    const args = write([color.id, 0, depth.id, 0, 54]);
    refused(-1, ()=>a.checked_command(w, 0, 19, ...args, ...span(batch, SIZE), 0, 0));
    refused(-1, ()=>owner.resolve(color.id, 0, depth.id, 0, 54, 1, 1));
    let seed = 0x1956;
    for (const ctx of h.ctx ? [0, h.ctx] : [0])
    {
        for (const f of [29, 28])
        {
            for (const src of [ms, sources[f - 27]])
            {
                for (const dst of [targets[f - 27], plain])
                {
                    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                    await record(h, dst, src, 1 + 2 * (seed >>> 31), f, ctx, seed);
                }
            }
        }
    }
}

for (const wide of [false, true])
{
    test(`D3D10/11 ResolveSubresource on Cellar memory${wide ? 64 : 32}`, async()=>{
        const dir = 'layers/graphics/d3d10/device-rust/';
        assert.equal(SOURCE_SHA256, sourceDigest({ source: dir + 'lib.rs',
            target: dir + 'device.bytes.js', name: 'DEVICE10' }));
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 } });
        try
        {
            assert.equal(run.address, wide ? 'i64' : 'i32');
            let base = run.place(ROOM, { name: 'resolv' });
            if (wide)
            {
                const far = run.place(HIGH - 65536, { reaching: true });
                run.reach(far, HIGH - far - ROOM, HIGH - far + ROOM);
                base = HIGH - 13;
            }
            for (const api of [10, 11])
            {
                const h = setup(run, base, api);
                await program(h);
                await h.close();
            }
        }
        finally
        {
            run.close();
        }
    });
}
