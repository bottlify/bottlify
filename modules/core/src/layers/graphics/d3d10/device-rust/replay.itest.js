/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { bufferReaching, createMemory } from '@bottlify/cellar';
import { sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { devicesRun, testHold } from '../../../cache/testing.fixture.js';
import { D3D10_SDK_VERSION, E_INVALIDARG } from '../constants.js';
import { D3D10CreateDevice, D3D11CreateDevice } from '../device.js';
import { parseDxbc } from '../dxbc.js';
import { parseEffect } from '../effect.js';
import { createEffect } from '../effect-object.js';
import { SOURCE_SHA256 as EFFECT } from '../effects-rust/effect.bytes.js';
import { fixture } from '../effects-rust/effect.fixture.js';
import { createEffects, placeEffect } from '../effects-rust/effect.js';
import { SOURCE_SHA256 as PASSES } from '../passes-rust/passes.bytes.js';
import { createPasses } from '../passes-rust/passes.js';
import { SOURCE_SHA256 as RESOURCES } from '../resources-rust/resources.bytes.js';
import { createResources } from '../resources-rust/resources.js';
import {
    assemble, cb, dclConstantBuffer, dclOutput, dclResourceStructured, mov, o,
    passThroughVertexShader, ret,
} from '../shader-fixtures.js';
import { linkProgram, translateShader } from '../wgsl.js';
import { SOURCE_SHA256 } from './device.bytes.js';
import { createRecorder10 } from './device.js';

const HIGH = 2 ** 32;
const ALL = HIGH - 1;
const ROOM = 256 << 10;
const ARG = E_INVALIDARG | 0;

/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */
/** @typedef {ReturnType<typeof setup>} Side */
/** @typedef {ReturnType<typeof import('../resources.js').createResource>} Resource */
/** @typedef {ReturnType<typeof import('../resources.js').createView>} View */
/** @typedef {{release: () => number}} Child */
/** @typedef {{left: number, top: number, front: number, right: number, bottom: number,
 *     back: number}} Box */
/** @typedef {{UpdateSubresource: (dst: Resource, sub: number, box: Box, data: Uint8Array,
 *         pitch: number, slice: number) => void, CopyResource: (d: Resource, s: Resource) => void,
 *     CopySubresourceRegion: (dst: Resource, to: number, x: number, y: number, z: number,
 *         src: Resource, from: number, box: Box) => void,
 *     WriteMapped: (dst: Resource, data: Uint8Array) => void,
 *     SetResourceMinLOD: (dst: Resource, lod: number) => void}} Transfers */
/** @typedef {Transfers & Child & {
 *     ExecuteCommandList: (list: Child, restore: boolean) => void,
 *     CSSetUnorderedAccessViews: (start: number, views: View[], counts: number[]) => void,
 *     FinishCommandList: (restore: boolean, result: {list?: Child}) => number
 * }} Deferred */
/** @typedef {[number, number, number]} Span */
/** @param {number} at @param {number} n @returns {Span} */
const span = (at, n)=>[at >>> 0, Math.floor(at / HIGH), n];
const none = span(0, 0);

/** @param {Run} run @param {number} base */
function setup(run, base){
    const pool = base + 245760;
    const owner = createResources(run, { slots: 24, pool, size: 8192, api: 11,
        level: 0xb000, pointerSize: 8 });
    const engine = createRecorder10(run, owner, { slots: 40, places: 2, journal: 32768 });
    const { api: a, word: w } = engine;
    const passes = createPasses(run);
    const fx = createEffects(run);
    const batch = base + 3;
    const input = base + 32769;
    const out = base + 49155;
    const kept = base + 65537;
    const list = base + 98307;
    const cursor = base + 122881;
    const reply = base + 123457;
    const record = base + 131073;
    /** @param {number} at @param {number} n */
    const bytes = (at, n)=>new Uint8Array(bufferReaching(run.memory, at + n), at, n);
    /** @param {number} at @param {number} n */
    function words(at, n){
        const v = new DataView(bufferReaching(run.memory, at + n * 4), at, n * 4);
        return Array.from({ length: n }, (_, j)=>v.getUint32(4 * j, true));
    }
    /** @param {number[]} values @param {number} [at] */
    function write(values, at = input){
        bytes(at, 4 * values.length).set(new Uint8Array(Uint32Array.from(values).buffer));
        return span(at, 4 * values.length);
    }
    const areas = [bytes(base, ROOM), bytes(w * 4, engine.bytes),
        bytes(owner.word * 4, owner.bytes)];
    /** @param {number} result @param {() => number} call */
    function unchanged(result, call){
        const before = areas.map(area=>area.slice());
        for (let i = 0; i < 2; i++)
        {
            assert.equal(call(), result);
            areas.forEach((v, j)=>assert.deepEqual(v, before[j]));
        }
    }
    const last = ()=>a.last_id(w) >>> 0;
    /** @param {number} id */
    const drop = id=>assert.equal(a.object_ref(w, id, 2), 0);
    /** @param {number} id */
    function read(id){
        assert.equal(a.replay_cursor(w, id, ...span(cursor, 40)), 0);
        const row = words(cursor, 10);
        assert.equal(row[0], id);
        if (row[2] < row[4])
        {
            assert.equal(a.pending_batch(w) >>> 0, id);
        }
        return row;
    }
    /** @param {number} id @param {number} index @param {number} [step]
     * @param {Span} [grant] @param {number} [pitch] */
    function commit(id, index, step = 0, grant = none, pitch = 0){
        const row = read(id);
        assert.deepEqual(row.slice(2, 4), [index, step]);
        const call = (phase = 1)=>a.replay(w, id, index, step, phase, ...grant, pitch);
        unchanged(0, ()=>call(0));
        assert.equal(call(), 0, `packet ${index}, step ${step}`);
        unchanged(-4, call);
        const next = read(id);
        assert.deepEqual(next.slice(2, 4), step + 1 < row[5] ? [index, step + 1]
            : [index + 1, 0]);
        assert.equal(a.pending_batch(w) >>> 0, next[2] === next[4] ? 0 : id);
        return row[6];
    }
    /** @param {number} id @param {number} count */
    function ack(id, count){
        assert.deepEqual(read(id).slice(2), [count, 0, count, 0, 0, 0, 0, 0]);
        assert.equal(a.ack(w, id, count), 0);
        unchanged(-4, ()=>a.replay_cursor(w, id, ...span(cursor, 40)));
    }
    /** @param {number} op @param {number[]} data @param {number} [ctx] */
    function send(op, data, ctx = 0){
        const src = write(data);
        const inline = op === 16 ? data[5] : op === 17 ? data[1] : 0;
        const n = ctx || op === 23 ? 0 : a.required(w, 0, op, inline, 0);
        assert.equal(a.checked_command(w, ctx, op, ...src, ...span(batch, n), 0, 0), 0);
        bytes(input, src[2]).fill(0xbd);
        return last();
    }
    /** @param {number} k @param {number[]} data */
    function set(k, data, start = 0, count = 1, extra = 0, ctx = 0){
        const n = !ctx && k >= 35 ? a.required(w, 0, 100 + k, count, extra) : 0;
        assert.equal(a.set_slots(w, ctx, k, start, count, extra, ...write(data),
            ...span(batch, n)), 0);
        return last();
    }
    /** @param {number} dim @param {number[]} data @param {number} offset */
    function make(dim, data, offset){
        const desc = write(data);
        assert.equal(owner.create(dim, ...desc, offset, owner.required(dim, ...desc)), 0);
        return owner.lastId();
    }
    /** @type {Uint8Array[]} */
    const held = [];
    /** @type {import('../device.js').DeviceOptions} */
    const options = {
        run: devicesRun,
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
    const made = { wantDevice: true, wantContext: true };
    assert.equal(D3D11CreateDevice(null, 1, null, 0, [0xb000], made, options), 0);
    /** @type {{context?: Deferred}} */
    const context = {};
    assert.equal(a.create_context(w, 0), made.device.CreateDeferredContext(0, context));
    assert.ok(context.context);
    // cold: one fixture per address width, including the independent JS device.
    return { run, base, batch, input, out, kept, list, reply, record, pool, engine, owner,
        a, w, passes, fx, areas, cursor, bytes, words, write, unchanged, last, drop, read,
        commit, ack, send, set, make, held, js: made.device, immediate: made.context,
        ctx: last(), deferred: context.context };
}

/** @param {Side} h @param {number} seed */
function nested(h, seed){
    const { a, w, bytes, words, owner, js, ctx, deferred: d, write, send, unchanged } = h;
    /** @param {number} n */
    const pick = n=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / HIGH * n);
    };
    /** @type {Resource[]} */
    const buffers = [];
    /** @type {number[]} */
    const ids = [];
    h.held.length = 0;
    for (let i = 0; i < 3; i++)
    {
        const desc = { ByteWidth: 64, Usage: 0, BindFlags: 1, CPUAccessFlags: 0, MiscFlags: 0 };
        /** @type {{resource?: Resource}} */
        const out = {};
        const data = Uint8Array.from({ length: 64 }, ()=>pick(256));
        const shape = write([64, 0, 1, 0, 0, 0]);
        bytes(h.reply, 64).set(data);
        const table = write([...span(h.reply, 64), 64, 64], h.out);
        const initial = [{ pSysMem: data, SysMemPitch: 64, SysMemSlicePitch: 64 }];
        assert.equal(owner.create(1, ...shape, i * 64, 64, ...table, 1),
            js.CreateBuffer(desc, initial, out));
        assert.ok(out.resource);
        ids.push(owner.lastId());
        buffers.push(out.resource);
    }
    assert.equal(h.held.length, 3);
    const versions = [1, 1, 1];
    // JS exposes writes, not the owner's revision number. Count actual calls
    // after they return and take a byte snapshot at each execution boundary.
    /** @type {{op: number, data: Uint8Array[], versions: number[], lod: number[]}[]} */
    const trace = [];
    /** @param {number} op @param {Resource} dst */
    function observe(op, dst){
        const i = buffers.indexOf(dst);
        assert.ok(i >= 0);
        if (op !== 21)
        {
            versions[i]++;
        }
        trace.push({ op, data: h.held.map(v=>v.slice()), versions: versions.slice(),
            lod: buffers.map(v=>js.GetResourceMinLOD(v)) });
    }
    /** @type {Transfers} */
    const calls = js;
    const save = { UpdateSubresource: calls.UpdateSubresource, WriteMapped: calls.WriteMapped,
        CopyResource: calls.CopyResource, CopySubresourceRegion: calls.CopySubresourceRegion,
        SetResourceMinLOD: calls.SetResourceMinLOD };
    calls.UpdateSubresource = (...args)=>{
        save.UpdateSubresource(...args);
        observe(16, args[0]);
    };
    calls.WriteMapped = (...args)=>{
        save.WriteMapped(...args);
        observe(17, args[0]);
    };
    calls.CopyResource = (...args)=>{
        save.CopyResource(...args);
        observe(14, args[0]);
    };
    calls.CopySubresourceRegion = (...args)=>{
        save.CopySubresourceRegion(...args);
        observe(15, args[0]);
    };
    calls.SetResourceMinLOD = (...args)=>{
        save.SetResourceMinLOD(...args);
        observe(21, args[0]);
    };
    const left = 4 * pick(12);
    const box = { left, top: 0, front: 0, right: left + 16, bottom: 1, back: 1 };
    const update = Uint32Array.from({ length: 4 }, ()=>pick(HIGH));
    d.UpdateSubresource(buffers[0], 0, box, new Uint8Array(update.buffer), 16, 16);
    send(16, [ids[0], 0, 16, 16, 1, 16, left, 0, 0, left + 16, 1, 1, ...update], ctx);
    update.fill(0xbb);
    const address = span(h.out, 16);
    assert.equal(owner.mapDeferred(ctx, ids[1], 4, ...address, 512, 64), 0);
    assert.deepEqual(words(h.out, 4), [...span(h.pool + 512, 64), 64]);
    const mapped = Uint8Array.from({ length: 64 }, ()=>pick(256));
    bytes(h.pool + 512, 64).set(mapped);
    d.WriteMapped(buffers[1], mapped);
    write([ids[1], 64]);
    unchanged(4, ()=>owner.unmapDeferred(ctx, ids[1], ...span(h.input + 8, 63), 1));
    assert.equal(owner.unmapDeferred(ctx, ids[1], ...span(h.input + 8, 64)), 0);
    unchanged(2, ()=>a.command(w, ctx, 17, ...span(h.input, 71), ...none, 0, 0));
    assert.deepEqual(bytes(h.pool + 512, 64), mapped);
    assert.equal(a.command(w, ctx, 17, ...span(h.input, 72), ...none, 0, 0), 0);
    assert.equal(owner.unmapDeferred(ctx, ids[1], ...none, 1), 0);
    bytes(h.input, 72).fill(0xab);
    mapped.fill(0xcc);
    bytes(h.pool + 512, 64).fill(0xdd);
    d.CopyResource(buffers[2], buffers[1]);
    send(14, [ids[2], ids[1]], ctx);
    const x = 4 * pick(12);
    d.CopySubresourceRegion(buffers[2], 0, x, 0, 0, buffers[0], 0, box);
    send(15, [ids[2], 0, x, 0, 0, ids[0], 0, 1, left, 0, 0, left + 16, 1, 1], ctx);
    const lod = (pick(120) - 60) / 8;
    d.SetResourceMinLOD(buffers[2], lod);
    send(21, [ids[2], new Uint32Array(Float32Array.of(lod).buffer)[0]], ctx);
    const extra = pick(5);
    for (let i = 0; i < extra; i++)
    {
        const to = pick(3);
        const from = (to + 1 + pick(2)) % 3;
        if (pick(2))
        {
            d.CopyResource(buffers[to], buffers[from]);
            send(14, [ids[to], ids[from]], ctx);
        }
        else
        {
            const offset = 4 * pick(13);
            d.CopySubresourceRegion(buffers[to], 0, offset, 0, 0, buffers[from], 0, box);
            send(15, [ids[to], 0, offset, 0, 0, ids[from], 0, 1, left, 0, 0, left + 16,
                1, 1], ctx);
        }
    }
    let list = 0;
    /** @type {Child | undefined} */
    let object;
    for (let level = 0; level <= 5; level++)
    {
        if (object)
        {
            for (let i = 0; i < (level === 3 ? 2 : 1); i++)
            {
                const restore = pick(2);
                d.ExecuteCommandList(object, !!restore);
                assert.equal(a.execute(w, ctx, list, restore, ...none, 0, 0), 0);
            }
            assert.equal(a.object_ref(w, list, 2), object.release());
        }
        /** @type {{list?: Child}} */
        const result = {};
        const n = a.required(w, ctx, 0, 0, 0);
        assert.ok(n <= 2048);
        assert.equal(a.finish(w, ctx, 0, ...span(h.list + level * 2048, n)),
            d.FinishCommandList(false, result));
        assert.ok(result.list);
        list = h.last();
        object = result.list;
    }
    assert.ok(object);
    for (const restore of [0, 1])
    {
        trace.length = 0;
        const n = a.required(w, 0, 24, list, 0);
        const execute = ()=>a.execute(w, 0, list, restore, ...span(h.batch, n), 0, 0);
        const bad = bytes(h.list + 80, 1);
        bad[0] ^= 1;
        unchanged(-3, execute);
        bad[0] ^= 1;
        assert.equal(execute(), 0);
        const id = h.last();
        h.immediate.ExecuteCommandList(object, !!restore);
        assert.equal(trace.length, 2 * (5 + extra));
        assert.equal(words(h.batch, 4)[3], trace.length);
        const sealed = bytes(h.batch, n).slice();
        unchanged(15, ()=>a.ack(w, id, trace.length));
        unchanged(15, ()=>a.execute(w, 0, list, restore, ...span(h.out, n), 0, 0));
        const late = bytes(h.batch + n - 1, 1);
        late[0] ^= 2;
        unchanged(-3, ()=>a.replay(w, id, 0, 0, 1, ...none, 0));
        late[0] ^= 2;
        for (const [index, entry] of trace.entries())
        {
            if (index === 0 || index === 2)
            {
                assert.equal(owner.hold(ids[2], 0, ...span(h.out, 40)), 0);
                unchanged(8, ()=>a.replay(w, id, index, 0, 1, ...none, 0));
                assert.equal(owner.done(words(h.out, 8)[7]), 0);
            }
            assert.equal(h.commit(id, index), entry.op);
            for (const [i, number] of ids.entries())
            {
                assert.deepEqual(bytes(h.pool + 64 * i, 64), entry.data[i]);
                assert.equal(owner.revision(number), entry.versions[i]);
                assert.equal(owner.minLod(number), entry.lod[i]);
            }
        }
        assert.deepEqual(bytes(h.batch, n), sealed);
        h.ack(id, trace.length);
    }
    Object.assign(calls, save);
    assert.equal(a.object_ref(w, list, 2), object.release());
    for (const [i, number] of ids.entries())
    {
        assert.equal(a.object_ref(w, number, 2), buffers[i].release());
        assert.equal(owner.revision(number), 0);
    }
}

/** @param {Side} h */
function counters(h){
    const { a, w, ctx, js, owner, write, words, make, unchanged, batch, list, reply } = h;
    const desc = { ByteWidth: 64, Usage: 0, BindFlags: 136, CPUAccessFlags: 0,
        MiscFlags: 0, MiscFlags11: 64, StructureByteStride: 4 };
    /** @type {{resource?: Resource, view?: View, list?: Child}} */
    const made = {};
    assert.equal(js.CreateBuffer(desc, null, made), 0);
    assert.ok(made.resource);
    const data = make(1, [64, 0, 136, 0, 64, 4], 0);
    assert.equal(js.CreateUnorderedAccessView(made.resource, { Format: 0, ViewDimension: 1,
        FirstElement: 0, NumElements: 16, Flags: 2 }, made), 0);
    assert.ok(made.view);
    assert.equal(owner.view(data, 128, ...write([0, 1, 0, 16, 2])), 0);
    const view = owner.lastId();
    const bad = write([view, 17, data, 91]);
    unchanged(ARG, ()=>a.set_slots(w, ctx, 37, 0, 2, 0, ...bad, ...none));
    h.deferred.CSSetUnorderedAccessViews(0, [made.view, made.view], [17, 91]);
    h.set(37, [view, 17, view, 91], 0, 2, 0, ctx);
    assert.equal(owner.hiddenCount(view), made.view.hiddenCount);
    assert.equal(owner.revision(view), 3);
    const n = a.required(w, ctx, 0, 0, 0);
    assert.equal(a.finish(w, ctx, 0, ...span(list, n)),
        h.deferred.FinishCommandList(false, made));
    assert.ok(made.list);
    const inner = h.last();
    assert.equal(a.execute(w, 0, inner, 0, ...span(batch, n), 0, 0), 0);
    const id = h.last();
    h.immediate.ExecuteCommandList(made.list, false);
    assert.equal(a.object_ref(w, inner, 2), made.list.release());
    assert.equal(h.read(id)[5], 2);
    // Simulate one missing hold out of two, then restore the exact count.
    assert.equal(owner.reference(view, 4), 1);
    unchanged(-3, ()=>a.replay(w, id, 0, 0, 1, ...none, 0));
    assert.equal(owner.reference(view, 3), 2);
    unchanged(-4, ()=>a.replay(w, id, 0, 1, 1, ...none, 0));
    h.commit(id, 0);
    assert.equal(owner.hiddenCount(view), 17);
    assert.equal(owner.revision(view), 4);
    unchanged(15, ()=>a.ack(w, id, 1));
    const set = write([view, 63]);
    unchanged(15, ()=>a.set_slots(w, ctx, 37, 0, 1, 0, ...set, ...none));
    h.commit(id, 0, 1);
    assert.equal(owner.hiddenCount(view), made.view.hiddenCount);
    assert.equal(owner.revision(view), 5);
    assert.equal(owner.reference(view, 4), 1);
    unchanged(-3, ()=>a.ack(w, id, 1));
    assert.equal(owner.reference(view, 3), 2);
    h.ack(id, 1);

    const args = make(1, [64, 0, 1, 0, 16, 0], 128);
    const shader = assemble({ kind: 5, instructions: [ret()], major: 5 });
    h.bytes(h.input, shader.length).set(shader);
    assert.equal(a.create_shader(w, 5, 0, ...span(h.input, shader.length),
        ...span(h.kept, shader.length)), 0);
    const cs = h.last();
    h.set(20, [cs], 0, 1, 0, ctx);
    h.set(37, [view, ALL], 0, 1, 0, ctx);
    h.send(20, [args, 0, view], ctx);
    h.send(4, [1, 2, 3], ctx);
    h.send(20, [args, 4, view], ctx);
    const size = a.required(w, ctx, 0, 0, 0);
    assert.equal(a.finish(w, ctx, 0, ...span(list, size)), 0);
    const commands = h.last();
    assert.equal(a.execute(w, 0, commands, 0, ...span(batch, size), 0, 0), 0);
    const run = h.last();
    h.drop(commands);
    h.drop(cs);
    assert.equal(a.object_ref(w, view, 2), made.view.release());
    assert.equal(a.object_ref(w, data, 2), made.resource.release());
    assert.equal(owner.children(), 1);
    h.commit(run, 0);
    h.commit(run, 1);
    unchanged(-2, ()=>a.replay(w, run, 2, 0, 1, ...span(reply, 4), 0));
    h.commit(run, 2);
    assert.deepEqual(words(h.pool + 128, 2), [91, 0]);
    assert.equal(owner.revision(args), 2);
    assert.equal(owner.hold(data, 0, ...span(h.out, 40)), 0);
    unchanged(8, ()=>a.replay(w, run, 3, 0, 1, ...none, 0));
    assert.equal(owner.done(words(h.out, 8)[7]), 0);
    h.commit(run, 3);
    assert.equal(owner.counter(view), 2);
    assert.equal(owner.revision(view), 6);
    assert.equal(owner.revision(data), 1);
    unchanged(13, ()=>a.replay(w, run, 4, 0, 1, ...none, 0));
    unchanged(6, ()=>a.replay(w, run, 4, 0, 1, ...span(reply, 3), 0));
    unchanged(-2, ()=>a.replay(w, run, 4, 0, 1, ...span(h.kept, 4), 0));
    unchanged(15, ()=>a.ack(w, run, 5));
    assert.equal(owner.revision(args), 2);
    assert.equal(owner.revision(view), 6);
    h.commit(run, 4, 0, write([0x98765432], reply));
    assert.deepEqual(words(h.pool + 128, 2), [91, 0x98765432]);
    assert.equal(owner.revision(args), 3);
    assert.equal(owner.revision(view), 6);
    h.ack(run, 5);
    assert.equal(owner.revision(view), 0);
    assert.equal(owner.revision(data), 0);
    h.drop(args);
}

/** @param {Side} h */
function replies(h){
    const { owner, a, w, write, words, bytes, make, pool, reply, unchanged, send, drop } = h;
    const ms = make(3, [4, 2, 1, 1, 27, 4, 0, 0, 40, 0, 0], 0);
    const dst = make(3, [4, 2, 1, 1, 29, 1, 0, 0, 40, 0, 0], 128);
    const id = send(19, [dst, 0, ms, 0, 29]);
    unchanged(3, ()=>a.replay_cursor(w, id, ...span(h.cursor, 39)));
    unchanged(-2, ()=>a.replay_cursor(w, id, ...span(h.batch - 39, 40)));
    const row = h.read(id);
    assert.deepEqual(row.slice(2), [0, 0, 1, 1, 19, ...span(h.batch + 16, 140)]);
    for (const phase of [0, 1])
    {
        const run = (grant = none, pitch = 0)=>a.replay(w, id, 0, 0, phase, ...grant, pitch);
        unchanged(10, ()=>run());
        unchanged(-2, ()=>run(span(reply, 36), 15));
        unchanged(6, ()=>run(span(reply, 35), 20));
        unchanged(-2, ()=>run([ALL, ALL, 36]));
        for (const at of [pool, w * 4, owner.word * 4, h.batch + 155])
        {
            unchanged(-2, ()=>run(span(at, 36), 20));
        }
    }
    unchanged(ARG, ()=>a.replay(w, id, 0, 0, 2, ...none, 0));
    assert.equal(owner.pending(dst), 0);
    assert.equal(owner.beginReadback(dst, 0), 0);
    unchanged(7, ()=>a.replay(w, id, 0, 0, 1, ...none, 0));
    assert.equal(owner.cancelReadback(dst, owner.pending(dst)), 0);
    drop(ms);
    drop(dst);
    assert.equal(owner.children(), 0);
    const pixels = write([1, 2, 3, 4, ALL, 5, 6, 7, 8], reply);
    h.commit(id, 0, 0, pixels, 20);
    assert.deepEqual(words(pool + 128, 8), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(owner.revision(dst), 2);
    assert.equal(owner.revision(ms), 1);
    assert.equal(owner.hold(dst, 0, ...span(h.out, 40)), 0);
    h.ack(id, 1);
    assert.equal(owner.revision(dst), 2);
    assert.equal(owner.done(words(h.out, 8)[7]), 0);
    assert.equal(owner.revision(dst), 0);

    const image = make(3, [4, 4, 3, 1, 61, 1, 0, 0, 40, 0, 1], 0);
    assert.equal(owner.view(image, 8, ...write([61, 4, 0, ALL, 0, 0])), 0);
    const srv = owner.lastId();
    const mips = send(18, [srv]);
    unchanged(11, ()=>a.replay(w, mips, 0, 0, 1, ...none, 0));
    unchanged(6, ()=>a.replay(w, mips, 0, 0, 1, ...span(reply, 4), 0));
    bytes(reply, 5).set([12, 34, 56, 78, 90]);
    h.commit(mips, 0, 0, span(reply, 5));
    assert.deepEqual(bytes(pool + 16, 5), bytes(reply, 5));
    assert.equal(owner.revision(image), 2);
    h.ack(mips, 1);
    drop(srv);
    drop(image);
}

/** @param {Side} h */
function textures(h){
    const { owner, js, make, write, send, commit, ack, bytes, pool } = h;
    h.held.length = 0;
    /** @type {{resource?: Resource, view?: View}} */
    const made = {};
    const desc = { Width: 4, Height: 4, MipLevels: 3, ArraySize: 1, Format: 27,
        SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags: 168,
        CPUAccessFlags: 0, MiscFlags: 1 };
    assert.equal(js.CreateTexture2D(desc, null, made), 0);
    assert.ok(made.resource);
    const image = make(3, [4, 4, 3, 1, 27, 1, 0, 0, 168, 0, 1], 0);
    assert.equal(js.CreateUnorderedAccessView(made.resource,
        { Format: 28, ViewDimension: 4, MipSlice: 0 }, made), 0);
    assert.ok(made.view);
    assert.equal(owner.view(image, 128, ...write([28, 4, 0, 0, 0])), 0);
    const uav = owner.lastId();
    for (const op of [10, 11])
    {
        const values = op === 10 ? [31, 99, 210, 253] : [1, 0.25, 0.5, 0.75];
        const method = op === 10 ? 'ClearUnorderedAccessViewUint'
            : 'ClearUnorderedAccessViewFloat';
        assert.equal(js[method](made.view, values), undefined);
        const bits = op === 10 ? values : new Uint32Array(Float32Array.from(values).buffer);
        const id = send(op, [uav, ...bits]);
        commit(id, 0);
        assert.equal(owner.revision(image), op - 8);
        assert.deepEqual(bytes(pool, 84), h.held[0]);
        ack(id, 1);
    }
    assert.equal(owner.reference(uav, 2), made.view.release());
    assert.equal(js.CreateShaderResourceView(made.resource,
        { Format: 28, ViewDimension: 4, MostDetailedMip: 0, MipLevels: ALL }, made), 0);
    assert.ok(made.view);
    assert.equal(owner.view(image, 8, ...write([28, 4, 0, ALL, 0, 0])), 0);
    const srv = owner.lastId();
    assert.equal(js.GenerateMips(made.view), undefined);
    const id = send(18, [srv]);
    commit(id, 0);
    assert.deepEqual(bytes(pool, 84), h.held[0]);
    assert.equal(owner.revision(image), 4);
    ack(id, 1);
    assert.equal(owner.reference(srv, 2), made.view.release());
    assert.equal(owner.reference(image, 2), made.resource.release());
}

/** @param {Side} h @param {number} seed */
function effect(h, seed){
    const { a, w, fx, js, input, out, kept, list, batch, words, bytes, write, unchanged } = h;
    const data = fixture(seed);
    const parsed = parseEffect(data);
    assert.ok('effect' in parsed);
    const ref = createEffect(parsed.effect, { device: js, isPool: false });
    bytes(input, data.length).set(data);
    const source = span(input, data.length);
    const size = fx.required(w, 0, 0, ...source, data.length);
    assert.ok(size > 4);
    const { word } = placeEffect(h.run, size);
    h.areas.push(bytes(word * 4, size));
    assert.equal(fx.open(word, size, w, 0, 0, ...source, data.length), 0);
    const technique = fx.lookup(word, 32, 6, 0, 0, ...none);
    const pass = fx.lookup(word, technique, 7, 0, 0, ...none);
    bytes(input, 5).set(Uint8Array.from('which', c=>c.charCodeAt(0)));
    const which = fx.lookup(word, 32, 2, 1, 0, ...span(input, 5));
    assert.equal(fx.values(word, which, 1, 2, 0, 1, ...write([0])),
        ref.GetVariableByName('which').SetValues('int', [0], 0, 1));
    let buffer = 0;
    let vs = 0;
    let made = 0;
    for (let id = fx.pending(word, 0); id; id = fx.pending(word, 0))
    {
        assert.ok(++made <= 8);
        const length = fx.creation(word, id, ...none);
        assert.ok(length > 16 && length < 8192);
        assert.equal(fx.creation(word, id, ...span(out, length)), 0);
        const [op, k, n] = words(out, 3);
        const payload = span(out + 16, n);
        if (op === 1)
        {
            assert.equal(h.owner.create(k, ...payload, 0, 224), 0);
            buffer = h.owner.lastId();
        }
        else if (op === 2)
        {
            assert.equal(a.create_shader(w, k, 0, ...payload, ...span(kept + k * 8192, n)), 0);
            if (k === 0)
            {
                vs = h.last();
            }
        }
        else
        {
            assert.equal(a.create_state(w, k, ...payload), 0);
        }
        const src = write([op === 1 ? buffer : h.last()]);
        assert.equal(fx.bindings(word, id, 2, 0, 1, ALL, ...src, ...span(out, 8)), 0);
        assert.equal(a.effect_refs(w, ...span(out, 8)), 0);
    }
    assert.equal(made, 8);
    const original = js.UpdateSubresource;
    /** @type {Uint8Array[]} */
    const uploads = [];
    /** @typedef {[Child, number, null, Uint8Array, number, number]} Update */
    js.UpdateSubresource = (/** @type {Update} */ ...args)=>{
        uploads.push(args[3].slice());
        return original(...args);
    };
    const n = fx.apply_bytes(word, pass);
    const commands = span(list, n);
    assert.equal(fx.apply(word, pass, 0, ...commands),
        ref.GetTechniqueByIndex(0).GetPassByIndex(0).Apply(0));
    js.UpdateSubresource = original;
    assert.equal(uploads.length, 1);
    const length = a.effect_bytes(w, ...commands);
    assert.ok(length > n);
    unchanged(3, ()=>a.apply_effect(w, 0, ...commands, ...span(batch, length - 1)));
    assert.equal(a.apply_effect(w, 0, ...commands, ...span(batch, length)), 0);
    const id = h.last();
    bytes(list, n).fill(0xdd);
    const count = h.read(id)[4];
    assert.ok(count > 1);
    let version = 1;
    for (let i = 0; i < count; i++)
    {
        if (h.read(id)[6] === 16)
        {
            assert.equal(h.owner.hold(buffer, 0, ...span(out, 40)), 0);
            unchanged(8, ()=>a.replay(w, id, i, 0, 1, ...none, 0));
            assert.equal(h.owner.done(words(out, 8)[7]), 0);
            version++;
        }
        h.commit(id, i);
        assert.equal(h.owner.revision(buffer), version);
    }
    assert.equal(version, 2);
    assert.deepEqual(bytes(h.pool, 224), uploads[0]);
    h.ack(id, count);
    const release = fx.release_bytes(word);
    assert.equal(fx.release(word, ...span(list, release)), 0);
    assert.equal(words(list, 1)[0], ref.release());
    assert.equal(a.effect_refs(w, ...span(list + 4, release - 4)), 0);
    h.areas.pop();
    h.run.give(word * 4);
    assert.ok(vs);
    draw(h, vs, buffer, seed);
    h.immediate.ClearState();
    assert.equal(h.owner.revision(buffer), 0);
}

/** @typedef {{memory: WebAssembly.Memory, reserve: (words: number) => number,
 *     translate_shader: (at: number, words: number) => number,
 *     link_program: (at: number, words: number) => number}} Core */
/** @param {Side} h @param {number} id @param {Uint8Array} pixel */
function link(h, id, pixel){
    const { a, w, input, bytes, unchanged } = h;
    const vs = parseDxbc(passThroughVertexShader());
    const ps = parseDxbc(pixel);
    assert.ok(vs && ps);
    const vertex = translateShader(vs);
    const expected = linkProgram(vertex, translateShader(ps));
    const binary = readFileSync(new URL('../../d3d10-core/d3d10.wasm', import.meta.url));
    const module = new WebAssembly.Module(binary);
    const exports = new WebAssembly.Instance(module).exports;
    const core = /** @type {Core} */ (/** @type {unknown} */ (exports));
    const size = a.shader_request(w, id, 0, 0, ...none);
    assert.ok(size > 32 && size < 8192);
    unchanged(5, ()=>a.shader_request(w, id, 0, 1, ...span(input, size)));
    unchanged(ARG, ()=>a.shader_request(w, id, 0, 5, ...span(input, size)));
    unchanged(-2, ()=>a.shader_request(w, id, 0, 0, ...span(h.kept, size)));
    assert.equal(a.shader_request(w, id, 0, 0, ...span(input, size)), 0);
    const first = core.reserve(size / 4) >>> 0;
    new Uint8Array(core.memory.buffer, first, size).set(bytes(input, size));
    const facts = core.translate_shader(first, size / 4) >>> 0;
    assert.ok(facts);
    const registers = new Uint32Array(core.memory.buffer, facts, 3)[1];
    assert.equal(registers, vertex.inputRegisters);
    const n = a.shader_request(w, id, 0, 6, ...none);
    assert.ok(n > pixel.length && n < 8192);
    unchanged(3, ()=>a.shader_request(w, id, 0, 6, ...span(input, n - 1)));
    assert.equal(a.shader_request(w, id, 0, 6, ...span(input, n)), 0);
    // The existing shader core owns a separate wasm32 memory. This test
    // transport copies the request verbatim and returns the raw group words.
    const at = core.reserve(n / 4) >>> 0;
    new Uint8Array(core.memory.buffer, at, n).set(bytes(input, n));
    let pos = core.link_program(at, n / 4) >>> 0;
    assert.ok(pos);
    const words = new Uint32Array(core.memory.buffer);
    for (const text of [expected.vertex, expected.fragment])
    {
        const length = words[pos / 4];
        const src = new Uint8Array(core.memory.buffer, pos + 4, length);
        assert.equal(new TextDecoder().decode(src), text);
        pos += 4 + Math.ceil(length / 4) * 4;
    }
    const groups = Array.from(words.subarray(pos / 4, pos / 4 + 17));
    const entries = expected.groups[1].flatMap(e=>[e.binding, e.visibility, 0,
        e.buffer?.type === 'uniform' ? 0 : 2, e.buffer?.minBindingSize ?? 0]);
    assert.deepEqual(groups, [0, 3, ...entries]);
    assert.deepEqual(groups.slice(2, 7), [3, 2, 0, 0, 32]);
    return [registers, ...groups];
}

/** @param {Side} h @param {number} vs @param {number} buffer @param {number} seed */
function draw(h, vs, buffer, seed){
    const { a, w, set, send, write, bytes, words, input, out, kept, unchanged, owner } = h;
    h.areas.push(bytes(h.passes.word * 4, h.passes.bytes));
    const pixel = assemble({ kind: 0, major: 5,
        outputs: [{ name: 'SV_TARGET', systemValue: 64, register: 0 }],
        instructions: [dclConstantBuffer(3, 2), dclResourceStructured(4, 4), dclOutput(o(0)),
            mov(o(0), cb(3, 1)), ret()] });
    bytes(input, pixel.length).set(pixel);
    const code = span(kept + 25000, pixel.length);
    assert.equal(a.create_shader(w, 2, 0, ...span(input, pixel.length), ...code), 0);
    const ps = h.last();
    set(4, [0]);
    set(8, [ps]);
    const storage = h.make(1, [64, 0, 8, 0, 64, 4], 384);
    assert.equal(owner.view(storage, 8, ...write([0, 1, 2, 9, 0, 0])), 0);
    const srv = owner.lastId();
    set(10, [srv], 4);
    set(27, [4]);
    const vb = h.make(1, [64, 0, 1, 0, 0, 0], 256);
    set(24, [vb, 16, 4]);
    const signature = [7, 0, 0, 0];
    const element = [7, 0, 6, 0, 0, 0, 0];
    assert.equal(a.create_layout(w, 1, 1, ...write([...element, ...signature])), 0);
    const layout = h.last();
    set(26, [layout]);
    const target = h.make(3, [4, 2, 1, 1, 28, 1, 0, 0, 40, 0, 0], 512);
    assert.equal(owner.view(target, 32), 0);
    const view = owner.lastId();
    const om = set(35, [0, view], 0, 1, ALL);
    h.commit(om, 0);
    h.ack(om, 1);
    const viewport = [0, 0, 0x40800000, 0x40000000, 0, 0x3f800000];
    set(29, viewport);
    set(30, [1, 0, 4, 2]);
    const args = h.make(1, [16, 0, 1, 0, 16, 0], 640);
    const data = [3, seed + 1, 0, 7];
    const update = send(16, [args, 0, 16, 16, 0, 16, 0, 0, 0, 0, 0, 0, ...data]);
    h.commit(update, 0);
    h.ack(update, 1);
    const id = send(5, [args, 0, 0]);
    assert.equal(a.create_linkage(w), 0);
    const other = h.last();
    assert.notEqual(other, id);
    assert.equal(a.pending_batch(w) >>> 0, id);
    h.drop(other);
    send(23, []);
    for (const number of [ps, vb, layout, target, view, args, storage, srv])
    {
        h.drop(number);
    }
    const [registers, ...groups] = link(h, id, pixel);
    const selectors = write([vs, ps, ...groups]);
    const size = a.draw_record(w, id, 0, ...selectors, ...none);
    assert.equal(size, 528 * 4 + selectors[2]);
    const build = (room = size)=>a.draw_record(w, id, 0, ...selectors, ...span(out, room));
    unchanged(3, ()=>build(size - 1));
    unchanged(-2, ()=>a.draw_record(w, id, 0, ...selectors, ...span(input + 1, size)));
    const short = span(input, selectors[2] - 1);
    unchanged(2, ()=>a.draw_record(w, id, 0, ...short, ...span(out, size)));
    write([0], input + 4);
    unchanged(-4, build);
    write([ps], input + 4);
    write([1], input + 20);
    unchanged(ARG, build);
    write([2], input + 20);
    write([20], input + 56);
    unchanged(ARG, build);
    write([164], input + 56);
    bytes(out - 1, size + 2).fill(0xa6);
    assert.equal(build(), 0);
    assert.equal(bytes(out - 1, 1)[0], 0xa6);
    assert.equal(bytes(out + size, 1)[0], 0xa6);
    assert.deepEqual(words(out, 11), [0x44520001, size, id, 0, 5, 528, 0, 3, vs, ps, layout]);
    assert.deepEqual(words(out + 56, 12), [4, 11, 3, seed + 1, 0, 0, 7, args, 2, 16, 0, 0]);
    assert.deepEqual(words(out + 192, 7), [1, ...viewport]);
    assert.deepEqual(words(out + 145 * 4, 5), [1, 1, 0, 4, 2]);
    assert.deepEqual(words(out + 210 * 4, 5), [vb, 1, 64, 16, 4]);
    assert.deepEqual(words(out + 370 * 4, 12), [view, target, 1, 32, 28, 0, 0, 1, 4, 2, 1, 0]);
    assert.deepEqual(words(out + 480 * 4, 16),
        [2, 3, 0, 0, buffer, buffer, 2, 224, 2, 0, 32, 32, 0, 0, 0, 0]);
    const range = [srv, storage, 1, 64, 0, 0, 0, 0, 2, 9, 4, 1];
    assert.deepEqual(words(out + 496 * 4, 16), [2, 20, 0, 2, ...range]);
    assert.deepEqual(words(out + 512 * 4, 16), [2, 164, 0, 0, ...range]);
    assert.deepEqual(words(out + 528 * 4, 19), [vs, ps, ...groups]);
    const { api, word } = h.passes;
    const plan = write([registers, 1, 0, 0, ...signature]);
    const request = span(out, 1004);
    assert.equal(a.linked_request(w, id, 0, ...plan, ...request), 0);
    const room = api.required(word, ...request);
    assert.ok(room > 0 && room < 100000);
    const row = h.read(id);
    const packet = row[7] + HIGH * row[8];
    const source = span(packet + 40, words(packet, 10)[9] * 4);
    assert.equal(source[2], 16);
    unchanged(2, ()=>api.record(word, ...request, ...source, ...span(h.record, room - 1)));
    const shortSource = span(packet + 40, 15);
    unchanged(3, ()=>api.record(word, ...request, ...shortSource, ...span(h.record, room)));
    assert.equal(api.record(word, ...request, ...source, ...span(h.record, room)), 0);
    const [, serial, , count] = words(h.record, 4);
    assert.deepEqual(words(h.record + 160, 5), [3, seed + 1, 0, 0, 7]);
    assert.equal(api.held(word, vb, 1), 1);
    unchanged(15, ()=>a.ack(w, id, 1));
    assert.equal(api.ack(word, serial, count, 0, 0, 0), 0);
    assert.equal(api.end_frame(word), 0);
    h.commit(id, 0);
    h.ack(id, 1);
    assert.equal(owner.revision(vb), 0);
    h.areas.pop();
}

/** @param {Side} h */
function indexed(h){
    const { a, w, ctx, owner, write, send, set, bytes, words, unchanged, commit } = h;
    const code = passThroughVertexShader();
    bytes(h.input, code.length).set(code);
    assert.equal(a.create_shader(w, 0, 0, ...span(h.input, code.length),
        ...span(h.kept, code.length)), 0);
    const vs = h.last();
    const ib = h.make(1, [64, 0, 2, 0, 0, 0], 0);
    const src = h.make(1, [32, 0, 1, 0, 0, 0], 128);
    const args = h.make(1, [32, 0, 1, 0, 16, 0], 256);
    const values = [5, 2, 1, ALL - 1, 7];
    set(0, [vs], 0, 1, 0, ctx);
    set(25, [ib, 57, 2], 0, 1, 0, ctx);
    set(27, [4], 0, 1, 0, ctx);
    send(16, [src, 0, 20, 20, 1, 20, 4, 0, 0, 24, 1, 1, ...values], ctx);
    send(14, [args, src], ctx);
    send(6, [args, 4, 0], ctx);
    send(2, values, ctx);
    send(6, [args, 4, 1], ctx);
    send(3, [], ctx);
    const n = a.required(w, ctx, 0, 0, 0);
    assert.ok(n < 32768);
    assert.equal(a.finish(w, ctx, 0, ...span(h.record, n)), 0);
    const list = h.last();
    assert.equal(a.execute(w, 0, list, 0, ...span(h.batch, n), 0, 0), 0);
    const id = h.last();
    for (const number of [list, src, args, ib, vs])
    {
        h.drop(number);
    }
    bytes(h.record, n).fill(0xbd);
    const empty = write([vs, 0, 0, 0]);
    const output = span(h.out, 484 * 4);
    assert.equal(a.held(w, args, 2), 1);
    assert.equal(owner.revision(args), 1);
    assert.equal(a.draw_record(w, id, 5, ...empty, ...output), 0);
    const projected = bytes(h.out, output[2]).slice();
    assert.deepEqual(words(h.out + 64, 15), [...values, args, 2, 32, 4, 0, ib, 1, 64, 57, 2]);
    for (let i = 0; i < 4; i++)
    {
        commit(id, i);
    }
    assert.equal(owner.revision(src), 2);
    assert.equal(owner.hold(args, 0, ...span(h.reply, 40)), 0);
    unchanged(8, ()=>a.replay(w, id, 4, 0, 1, ...none, 0));
    assert.equal(owner.done(words(h.reply, 8)[7]), 0);
    commit(id, 4);
    assert.equal(owner.revision(src), 2);
    assert.equal(owner.revision(args), 2);
    assert.deepEqual(words(h.pool + 256, 8), [0, ...values, 0, 0]);
    for (let index = 5; index < 9; index++)
    {
        assert.equal(a.draw_record(w, id, index, ...empty, ...output), 0);
        if (index === 5)
        {
            assert.deepEqual(bytes(h.out, output[2]), projected);
        }
        assert.deepEqual(words(h.out + 64, 5), index < 7 ? values : [0, 0, 0, 0, 0]);
        assert.deepEqual(words(h.out + 104, 5), [ib, 1, 64, 57, 2]);
        if (index === 7)
        {
            assert.deepEqual(words(h.out + 84, 5), [args, 2, 32, 4, 1]);
        }
        commit(id, index);
    }
    h.ack(id, 9);
    assert.equal(owner.revision(args), 0);
    unchanged(-4, ()=>a.draw_record(w, id, 5, ...empty, ...output));
}

/** @param {Side} h */
function arbitration(h){
    const { owner, a, w, write, make, unchanged, set, send, commit, ack, drop } = h;
    const source = make(1, [64, 0, 1, 0, 0, 0], 0);
    const dst = make(1, [64, 3, 0, 0x20000, 0, 0], 128);
    const copy = send(14, [dst, source]);
    assert.equal(owner.map(dst, 0, 1, 0, ...span(h.out, 16)), 0);
    unchanged(9, ()=>a.replay(w, copy, 0, 0, 1, ...none, 0));
    assert.equal(owner.unmap(dst, 0), 0);
    commit(copy, 0);
    // Replay finished, but the first batch still owns its entire span until ack.
    const pair = write([dst, source]);
    const n = a.required(w, 0, 14, 0, 0);
    unchanged(-2, ()=>a.command(w, 0, 14, ...pair, ...span(h.batch, 256), 0, 0));
    unchanged(-2, ()=>a.checked_command(w, 0, 14, ...pair, ...span(h.batch, n), 0, 0));
    unchanged(-2, ()=>a.checked_command(w, 0, 14, ...pair, ...span(h.batch + n - 1, n), 0, 0));
    const second = span(h.batch + 16384, n);
    assert.equal(a.checked_command(w, 0, 14, ...pair, ...second, 0, 0), 0);
    const next = h.last();
    assert.notEqual(next, copy);
    assert.equal(a.held(w, source, 1), 2);
    assert.equal(owner.revision(dst), 2);
    ack(copy, 1);
    assert.equal(a.held(w, source, 1), 1);
    commit(next, 0);
    assert.equal(owner.revision(dst), 3);
    ack(next, 1);
    assert.equal(a.held(w, source, 1), 0);
    set(24, [source, 16, 0]);
    const so = write([source, 0]);
    assert.equal(a.set_slots(w, 0, 33, 0, 1, 0, ...so, ...span(h.batch, 256)), 0);
    const binding = h.last();
    commit(binding, 0);
    ack(binding, 1);
    const data = write([3, 1, 0, 0, 0]);
    unchanged(-5, ()=>a.command(w, 0, 1, ...data, ...span(h.batch, 8192), 0, 0));
    send(23, []);
    drop(source);
    drop(dst);
    assert.equal(a.finish(w, h.ctx, 0, ...span(h.list, 16)), 0);
    assert.equal(a.execute(w, 0, h.last(), 0, ...span(h.batch, 16), 0, 0), 0);
    ack(h.last(), 0);
    drop(h.words(h.list, 2)[1]);
}

/** @param {Run} run @param {number} base */
function ten(run, base){
    const pool = base + 1024;
    const owner = createResources(run, { slots: 4, pool, size: 512, api: 10, level: 0xa000 });
    const engine = createRecorder10(run, owner, { slots: 4, places: 1, journal: 1024 });
    const { api, word } = engine;
    /** @type {Uint8Array[]} */
    const held = [];
    /** @type {import('../device.js').DeviceRequest11} */
    const made = { wantDevice: true, wantContext: false };
    assert.equal(D3D10CreateDevice(null, 0, null, 0, D3D10_SDK_VERSION, made, {
        run: devicesRun,
        holds(name, length){
            const one = testHold(name, length);
            if (name.startsWith('d3d10/resource/'))
            {
                held.push(one.bytes);
            }
            return one;
        },
    }), 0);
    const js = made.device;
    const all = bufferReaching(run.memory, base + 2048);
    const input = new Uint32Array(all, base, 16);
    const data = Uint32Array.of(42, ALL, 0, 0x87654321);
    const desc = { ByteWidth: 16, Usage: 0, BindFlags: 1, CPUAccessFlags: 0, MiscFlags: 0 };
    /** @type {{resource?: Resource}} */
    const out = {};
    input.set([16, 0, 1, 0, 0]);
    assert.equal(owner.create(1, ...span(base, 20), 0, 16), js.CreateBuffer(desc, null, out));
    assert.ok(out.resource);
    const target = owner.lastId();
    input.set([target, 0, 16, 16, 0, 16, 0, 0, 0, 0, 0, 0, ...data]);
    assert.equal(api.command(word, 0, 16, ...span(base, 64), ...span(base + 257, 256),
        0, 0), 0);
    const batch = api.pending_batch(word) >>> 0;
    assert.equal(batch, api.last_id(word) >>> 0);
    input.fill(0);
    assert.equal(js.UpdateSubresource(out.resource, 0, null, new Uint8Array(data.buffer),
        16, 16), undefined);
    const expected = held[0].slice();
    assert.equal(api.object_ref(word, target, 2), out.resource.release());
    const areas = [new Uint8Array(all, base, 2048), new Uint8Array(all, word * 4, engine.bytes),
        new Uint8Array(all, owner.word * 4, owner.bytes)];
    for (const phase of [0, 1])
    {
        const snapshots = areas.map(area=>area.slice());
        for (let i = 0; i < 2; i++)
        {
            assert.equal(api.replay(word, batch, 0, 0, phase, ...none, 0), phase ? -4 : 0);
            areas.forEach((v, j)=>assert.deepEqual(v, snapshots[j]));
        }
        if (!phase)
        {
            assert.equal(api.replay(word, batch, 0, 0, 1, ...none, 0), 0);
            assert.equal(owner.revision(target), 2);
            assert.deepEqual(new Uint8Array(all, pool, 16), expected);
        }
    }
    assert.equal(api.ack(word, batch, 1), 0);
    assert.equal(owner.revision(target), 0);
    engine.release();
    owner.dispose();
    assert.equal(js.release(), 0);
}

/** A real, irreversible out-of-order owner write ends this isolated run.
 * @param {Run} run @param {number} base */
function stale(run, base){
    const pool = base + 1024;
    const owner = createResources(run, { slots: 4, pool, size: 512, api: 11, level: 0xb000 });
    const engine = createRecorder10(run, owner, { slots: 4, places: 2, journal: 1024 });
    const { api, word } = engine;
    const input = new Uint32Array(bufferReaching(run.memory, base + 128), base, 32);
    input.set([16, 0, 1, 0, 0, 0]);
    for (const offset of [0, 16, 32])
    {
        assert.equal(owner.create(1, ...span(base, 24), offset, 16), 0);
    }
    assert.equal(api.create_context(word, 0), 0);
    const ctx = api.last_id(word) >>> 0;
    for (const pair of [[1, 2], [2, 3]])
    {
        input.set(pair);
        assert.equal(api.command(word, ctx, 14, ...span(base, 8), ...none, 0, 0), 0);
    }
    assert.equal(api.finish(word, ctx, 0, ...span(base + 256, 512)), 0);
    const list = api.last_id(word) >>> 0;
    assert.equal(api.execute(word, 0, list, 0, ...span(base + 2048, 512), 0, 0), 0);
    const id = api.last_id(word) >>> 0;
    assert.equal(owner.update(3, 0, ...none, ...span(base, 16), 16, 16), 0);
    const all = bufferReaching(run.memory, base + 2560);
    const areas = [new Uint8Array(all, base, 2560),
        new Uint8Array(all, word * 4, engine.bytes),
        new Uint8Array(all, owner.word * 4, owner.bytes)];
    const before = areas.map(area=>area.slice());
    for (const phase of [0, 1, 1])
    {
        assert.equal(api.replay(word, id, 0, 0, phase, ...none, 0), -4);
        assert.equal(api.ack(word, id, 2), 15);
        assert.equal(api.close(word), 4);
        areas.forEach((v, j)=>assert.deepEqual(v, before[j]));
    }
}

for (const wide of [false, true])
{
    test(`D3D10/11 engine replay on Cellar memory${wide ? 64 : 32}`, async()=>{
        for (const [folder, name, digest] of [
            ['device', 'device', SOURCE_SHA256], ['resources', 'resources', RESOURCES],
            ['passes', 'passes', PASSES], ['effects', 'effect', EFFECT],
        ])
        {
            const dir = `layers/graphics/d3d10/${folder}-rust/`;
            assert.equal(digest, sourceDigest({ source: dir + 'lib.rs',
                target: dir + name + '.bytes.js', name }));
        }
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 } });
        try
        {
            assert.equal(run.address, wide ? 'i64' : 'i32');
            let base = run.place(ROOM, { name: 'replay' });
            if (wide)
            {
                const far = run.place(HIGH - 65536, { reaching: true });
                run.reach(far, HIGH - far - ROOM, HIGH - far + ROOM);
                base = HIGH - 143;
            }
            const h = setup(run, base);
            assert.equal(h.owner.api.request_bytes(), 64);
            h.unchanged(ARG, ()=>h.a.own_recording(h.w));
            for (let seed = 1; seed <= 8; seed++)
            {
                nested(h, seed);
                if (seed <= 2)
                {
                    effect(h, seed);
                }
                assert.equal(h.owner.children(), 0);
            }
            counters(h);
            replies(h);
            textures(h);
            indexed(h);
            arbitration(h);
            assert.equal(h.owner.children(), 0);
            assert.equal(h.a.object_ref(h.w, h.ctx, 2), h.deferred.release());
            h.passes.release();
            h.engine.release();
            h.owner.dispose();
            assert.equal(h.immediate.release(), 0);
            assert.equal(h.js.release(), 0);
            ten(run, base + 4096 - base % 4);
            stale(run, base + 8192 - base % 4);
        }
        finally
        {
            run.close();
        }
    });
}
