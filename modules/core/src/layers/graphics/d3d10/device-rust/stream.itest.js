/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bufferReaching, createMemory } from '@bottlify/cellar';
import { devicesRun, testHold } from '../../../cache/testing.fixture.js';
import { E_INVALIDARG, E_UNEXPECTED } from '../constants.js';
import { D3D11CreateDevice } from '../device.js';
import { parseEffect } from '../effect.js';
import { createEffect } from '../effect-object.js';
import { fixture } from '../effects-rust/effect.fixture.js';
import { createEffects, placeEffect } from '../effects-rust/effect.js';
import { createPasses } from '../passes-rust/passes.js';
import { createResources } from '../resources-rust/resources.js';
import { assemble, passThroughVertexShader, ret } from '../shader-fixtures.js';
import { heldToSlots } from '../slot-calls.js';
import { createStateBlock, stateBlockMask } from '../stateblock.js';
import { createDevice10 } from './device.js';

const HIGH = 2 ** 32;
const ALL = HIGH - 1;
const ROOM = 512 << 10;
const ARG = E_INVALIDARG | 0;

/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */
/** @typedef {ReturnType<typeof setup>} Side */
/** @typedef {{ release: () => number, refCount: number }} Child */
/** @typedef {{ object: Child, id: number }} Pair */
/** @typedef {[number, number, number]} Span */
/** @param {number} at @param {number} n @returns {Span} */
const span = (at, n)=>[at >>> 0, Math.floor(at / HIGH), n];

/** @param {Run} run @param {number} base */
function setup(run, base){
    const pool = base + 450000;
    const owner = createResources(run, { slots: 48, api: 11, level: 0xb000, pool, size: 65536 });
    const engine = createDevice10(run, owner, { places: 4, slots: 64, journal: 65536 });
    const { api: a, word: w } = engine;
    const fx = createEffects(run);
    const passes = createPasses(run);
    const input = base + 2;
    const out = base + 16384;
    const kept = base + 32768;
    const inner = base + 65536;
    const outer = base + 131072;
    const batch = base + 196608;
    const record = base + 327680;
    /** @param {number} at @param {number} n */
    const bytes = (at, n)=>new Uint8Array(bufferReaching(run.memory, at + n), at, n);
    /** @param {number} at @param {number} count */
    function words(at, count){
        const view = new DataView(bufferReaching(run.memory, at + count * 4), at, count * 4);
        return Array.from({ length: count }, (_, i)=>view.getUint32(i * 4, true));
    }
    /** @param {number[]} data @param {number} [at] */
    function write(data, at = input){
        bytes(at, 4 * data.length).set(new Uint8Array(Uint32Array.from(data).buffer));
        return span(at, 4 * data.length);
    }
    const views = [bytes(base, ROOM), bytes(w * 4, engine.bytes),
        bytes(owner.word * 4, owner.bytes), bytes(passes.word * 4, passes.bytes)];
    /** @param {number} answer @param {() => number} call */
    function refused(answer, call){
        const before = views.map(v=>v.slice());
        for (let i = 0; i < 2; i++)
        {
            assert.equal(call(), answer);
            views.forEach((v, j)=>assert.deepEqual(v, before[j]));
        }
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
    const js = made.device;
    const immediate = made.context;
    const last = ()=>a.last_id(w) >>> 0;
    /** @param {Pair} item */
    function drop(item){
        assert.equal(a.object_ref(w, item.id, 2), item.object.release());
    }
    /** @param {number} ctx @param {number} op @param {number[]} data */
    function send(ctx, op, data){
        const src = write(data);
        const size = ctx || op === 23 ? 0 : a.required(w, 0, op, 0, 0);
        assert.equal(a.command(w, ctx, op, ...src, ...span(batch, size), 0, 0), 0);
    }
    /** @param {number} ctx @param {number} k @param {number[]} data */
    function set(ctx, k, data, start = 0, count = 1){
        const n = !ctx && (k === 33 || k >= 35) ? a.required(w, ctx, 100 + k, count, 0) : 0;
        const src = write(data);
        assert.equal(a.set_slots(w, ctx, k, start, count, 0, ...src, ...span(batch, n)), 0);
    }
    function ack(){
        const [, id, , count] = words(batch, 4);
        assert.equal(a.ack(w, id, count), 0);
    }
    function clear(){
        send(0, 23, []);
        immediate.ClearState();
    }
    /** @param {number} offset @param {number} bind */
    function buffer(offset, bind, misc = 0, stride = 0){
        const data = new Uint8Array(64);
        const desc = { ByteWidth: 64, Usage: 0, BindFlags: bind, CPUAccessFlags: 0,
            MiscFlags: 0, MiscFlags11: misc, StructureByteStride: stride };
        /** @type {{ resource?: Child }} */
        const result = {};
        held.length = 0;
        assert.equal(js.CreateBuffer(desc, [{ pSysMem: data, SysMemPitch: 64,
            SysMemSlicePitch: 64 }], result), 0);
        assert.ok(result.resource);
        assert.equal(held.length, 1);
        assert.equal(owner.create(1, ...write([64, 0, bind, 0, misc, stride]), offset, 64), 0);
        return { id: owner.lastId(), object: result.resource, expected: held[0],
            actual: bytes(pool + offset, 64) };
    }
    function deferred(){
        /** @type {{ context?: any }} */
        const result = {};
        assert.equal(a.create_context(w, 0), js.CreateDeferredContext(0, result));
        assert.ok(result.context);
        return { id: last(), object: result.context };
    }
    /** @param {number} ctx @param {number} restore @param {number} at */
    function finish(ctx, restore, at){
        const n = a.required(w, ctx, 0, 0, 0);
        assert.equal(a.finish(w, ctx, restore, ...span(at, n)), 0);
        return last();
    }
    /** @param {number} index */
    function packet(index){
        let q = batch + 16;
        for (let i = 0; i < index; i++)
        {
            q += words(q, 1)[0];
        }
        return q;
    }
    // cold: one gate setup per Cellar width.
    return { run, owner, engine, fx, passes, input, out, kept, inner, outer, batch, record,
        a, w, pool, views, bytes, words, write, refused, js, immediate, last, drop, send, set,
        ack, clear, buffer, deferred, finish, packet };
}

/** @param {Side} h @param {number} index @param {number} [step] */
function consume(h, index, step = 0){
    const { owner, batch, out, a, w, words, packet } = h;
    const id = words(batch, 2)[1];
    const dst = span(out, 40);
    assert.equal(a.resource_call(w, id, index, step, ...dst), 0);
    const [op, target, version, src, revision, low, high, n, value] = words(out, 10);
    const q = packet(index);
    const payload = q + 64;
    assert.deepEqual([low, high, n], span(payload, words(q, 3)[2]));
    assert.equal(version, owner.revision(target));
    const args = words(payload, n / 4);
    if (op === 16)
    {
        const box = args[4] ? span(payload + 24, 24) : span(0, 0);
        assert.equal(owner.update(target, args[1], ...box, ...span(payload + 48, args[5]),
            args[2], args[3]), 0);
    }
    else if (op === 14)
    {
        assert.equal(owner.revision(src), revision);
        assert.equal(owner.copyResource(target, src), 0);
    }
    else if (op === 15)
    {
        assert.equal(owner.revision(src), revision);
        const box = args[7] ? span(payload + 32, 24) : span(0, 0);
        assert.equal(owner.copyRegion(target, args[1], args[2], args[3], args[4], src,
            args[6], ...box), 0);
    }
    else if (op === 20)
    {
        assert.equal(owner.copyCount(target, args[1], src, revision), 0);
    }
    else
    {
        assert.ok(op === 25 || op === 26);
        assert.equal(owner.counter(target, op - 24, value), 0);
    }
    assert.equal(owner.revision(target), version + 1);
    assert.equal(a.resource_call(w, id, index, step, ...dst), -4);
}

/** @param {Side} h @param {Span} request @param {Span} [source] */
function recordPass(h, request, source = span(0, 0)){
    const { passes: { api, word }, record, words } = h;
    const n = api.required(word, ...request);
    assert.ok(n > 0 && n < 100000);
    assert.equal(api.record(word, ...request, ...source, ...span(record, n)), 0);
    const [, serial, , count] = words(record, 4);
    return { serial, retire: ()=>assert.equal(api.ack(word, serial, count, 0, 0, 0), 0) };
}

/** @param {Side} h @param {number} seed */
function effect(h, seed){
    const { a, w, fx, js, input, out, kept, inner, batch, words, bytes, write, refused } = h;
    const data = fixture(seed);
    const parsed = parseEffect(data);
    assert.ok('effect' in parsed);
    const ref = createEffect(parsed.effect, { device: js, isPool: false });
    bytes(input, data.length).set(data);
    const source = span(input, data.length);
    const size = fx.required(w, 0, 0, ...source, data.length);
    const { word } = placeEffect(h.run, size);
    h.views.push(bytes(word * 4, size));
    assert.equal(fx.open(word, size, w, 0, 0, ...source, data.length), 0);
    const technique = fx.lookup(word, 32, 6, 0, 0, 0, 0, 0);
    const pass = fx.lookup(word, technique, 7, 0, 0, 0, 0, 0);
    bytes(input, 5).set(Uint8Array.from('which', c=>c.charCodeAt(0)));
    const which = fx.lookup(word, 32, 2, 1, 0, ...span(input, 5));
    assert.equal(fx.values(word, which, 1, 2, 0, 1, ...write([0])),
        ref.GetVariableByName('which').SetValues('int', [0], 0, 1));
    let buffer = 0;
    let made = 0;
    for (let id = fx.pending(word, 0); id; id = fx.pending(word, 0))
    {
        assert.ok(++made <= 8);
        const n = fx.creation(word, id, 0, 0, 0);
        assert.ok(n > 16 && n < 8192);
        assert.equal(fx.creation(word, id, ...span(out, n)), 0);
        const [op, k, length] = words(out, 3);
        const payload = span(out + 16, length);
        if (op === 1)
        {
            assert.equal(h.owner.create(k, ...payload, 0, 224), 0);
            buffer = h.owner.lastId();
        }
        else if (op === 2)
        {
            const dst = span(kept + k * 8192, length);
            assert.equal(a.create_shader(w, k, 0, ...payload, ...dst), 0);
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
    assert.ok(n > 16);
    const commands = span(inner, n);
    assert.equal(fx.apply(word, pass, 0, ...commands),
        ref.GetTechniqueByIndex(0).GetPassByIndex(0).Apply(0));
    js.UpdateSubresource = original;
    const length = a.effect_bytes(w, ...commands);
    assert.ok(length > n);
    const apply = (/** @type {number} */ room)=>
        a.apply_effect(w, 0, ...commands, ...span(batch, room));
    refused(3, ()=>apply(length - 1));
    refused(-2, ()=>a.apply_effect(w, 0, ...commands, ...span(inner, length)));
    refused(2, ()=>a.apply_effect(w, 0, ...span(inner, n - 1), ...span(batch, length)));
    // Damage the last opcode to exercise late refusal.
    let last = 16;
    while (last + 16 + words(inner + last, 2)[1] < n)
    {
        last += 16 + words(inner + last, 2)[1];
    }
    const code = words(inner + last, 1);
    write([199], inner + last);
    refused(-1, ()=>apply(length));
    write(code, inner + last);
    assert.equal(h.owner.hold(buffer, 0, ...span(out, 40)), 0);
    refused(8, ()=>apply(length));
    assert.equal(h.owner.done(words(out, 10)[7]), 0);
    assert.equal(apply(length), 0);
    assert.equal(uploads.length, 1);
    const count = words(batch, 4)[3];
    for (let i = 0; i < count; i++)
    {
        if (words(h.packet(i), 2)[1] === 16)
        {
            consume(h, i);
        }
    }
    assert.deepEqual(bytes(h.pool, 224), uploads[0]);
    assert.equal(h.owner.revision(buffer), 2);
    h.ack();
    /** @type {{shader?: Child, buffers?: Child[]}} */
    const seen = {};
    js.VSGetShader(seen);
    js.PSGetConstantBuffers(3, 1, seen);
    assert.ok(seen.shader && seen.buffers?.[0]);
    assert.equal(a.read_slots(w, 0, 0, 0, 1, 0, ...span(out, 4)), 0);
    const vs = { id: words(out, 1)[0], object: seen.shader };
    assert.equal(a.read_slots(w, 0, 11, 3, 1, 0, ...span(out, 12)), 0);
    assert.deepEqual(words(out, 3), [buffer, 0, 4096]);
    const cb = { id: buffer, object: seen.buffers[0] };
    // The second publication carries setters only. Its deferred context
    // holds the arguments even after the publisher gives up its own references.
    const ctx = h.deferred();
    const clean = fx.apply_bytes(word, pass);
    assert.ok(clean >= 16 && clean < n);
    const setters = span(inner, clean);
    assert.equal(fx.apply(word, pass, 0, ...setters),
        ref.GetTechniqueByIndex(0).GetPassByIndex(0).Apply(0));
    const room = a.effect_bytes(w, ...setters);
    assert.ok(room > clean);
    refused(2, ()=>a.apply_effect(w, ctx.id, ...span(inner, clean - 1), 0, 0, 0));
    assert.equal(a.apply_effect(w, ctx.id, ...setters, 0, 0, 0), 0);
    assert.equal(a.required(w, ctx.id, 0, 0, 0), room);
    bytes(inner, clean).fill(0xdd);
    const list = h.finish(ctx.id, 0, h.outer);
    h.drop(ctx);
    const release = fx.release_bytes(word);
    assert.equal(fx.release(word, ...span(inner, release)), 0);
    assert.equal(words(inner, 1)[0], ref.release());
    const drops = span(inner + 4, release - 4);
    refused(2, ()=>a.effect_refs(w, ...span(inner + 4, release - 5)));
    assert.equal(a.effect_refs(w, ...drops), 0);
    h.clear();
    assert.equal(a.execute(w, 0, list, 1, ...span(batch, room), 0, 0), 0);
    assert.equal(a.object_ref(w, list, 2), 0);
    assert.equal(a.read_slots(w, 0, 0, 0, 1, 0, ...span(out, 4)), 0);
    assert.equal(words(out, 1)[0], 0);
    assert.equal(h.owner.revision(buffer), 2);
    h.ack();
    const duplicate = write([buffer, 2, buffer, 2]);
    refused(ARG, ()=>a.effect_refs(w, ...duplicate));
    h.views.pop();
    h.run.give(word * 4);
    return { vs, cb };
}

/** @param {Side} h @param {Pair} pair */
function references(h, pair){
    const { a, w, out, words } = h;
    assert.equal(a.describe(w, pair.id, ALL, ...span(out, 24)), 0);
    assert.equal(words(out, 2)[1], pair.object.refCount);
}

/** @param {Side} h @param {Pair} buffer */
function clipped(h, buffer){
    const { immediate: js, out, words, a, w, set, refused } = h;
    js.IASetVertexBuffers(31, [buffer.object], [13], [7]);
    set(0, 24, [buffer.id, 13, 7], 31);
    /** @type {{buffers?: (Child | null)[], strides?: number[], offsets?: number[]}} */
    const got = {};
    const get = heldToSlots('IAGetVertexBuffers', (target, [start, count])=>{
        target.IAGetVertexBuffers(start, count, got);
    }, ()=>{});
    for (const [start, count] of [[31, 3], [ALL, ALL], [32, 0]])
    {
        get(js, [start, count]);
        assert.ok(got.buffers);
        const expected = got.buffers.flatMap((object, i)=>[object ? buffer.id : 0,
            got.strides?.[i] ?? 0, got.offsets?.[i] ?? 0]);
        const n = expected.length * 4;
        const read = (/** @type {number} */ size)=>
            a.read_slots(w, 0, 24, start, count, 0, ...span(out, size));
        if (n)
        {
            refused(3, ()=>read(n - 1));
        }
        const guard = h.bytes(out + n, 8).fill(0xbd);
        assert.equal(read(n), 0);
        assert.deepEqual(words(out, n / 4), expected);
        assert.deepEqual(guard, new Uint8Array(8).fill(0xbd));
        if (got.buffers[0])
        {
            h.drop(buffer);
        }
    }
    assert.equal(a.read_slots(w, 0, 35, ALL, ALL, ALL, ...span(out, 73 * 4)), 0);
    assert.deepEqual(words(out, 73), new Array(73).fill(0));
    assert.equal(a.read_slots(w, 0, 3, 13, ALL, 0, ...span(out, 168)), 0);
    assert.deepEqual(words(out, 42), [0, 0, 4096, ...new Array(39).fill(0)]);
    h.clear();
}

/** @param {Side} h @param {Pair} vs @param {Pair} cb @param {number} seed */
function nested(h, vs, cb, seed){
    const { a, w, js, owner, out, batch, inner, outer, write, words, bytes, refused } = h;
    const source = h.buffer(512, 1, 16);
    const copy = h.buffer(640, 1, 16);
    clipped(h, copy);
    let state = Math.imul(seed, 0x9e3779b9);
    /** @param {number} limit */
    function pick(limit){
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / HIGH * limit);
    }
    const ctx = h.deferred();
    const d = ctx.object;
    const c = ctx.id;
    /** @type {{ query?: ReturnType<typeof import('../queries.js').createQueryObject> }} */
    const query = {};
    assert.equal(a.create_query(w, 4, 0, 0, 1),
        js.CreateQuery({ Query: 4, MiscFlags: 0 }, query));
    assert.ok(query.query);
    const stats = { id: h.last(), object: query.query };
    const size = stats.object.GetDataSize();
    const topology = 1 + pick(5);
    d.IASetPrimitiveTopology(topology);
    h.set(c, 27, [topology]);
    /** @type {{previous?: Child | null}} */
    const swapped = {};
    d.SwapDeviceContextState(null, swapped);
    assert.equal(a.swap_context(w, c, 0, 1), 0);
    assert.equal(swapped.previous, null);
    assert.equal(h.last(), 0);
    d.VSSetShader(vs.object);
    h.set(c, 0, [vs.id]);
    d.VSSetConstantBuffers(2, [cb.object]);
    h.set(c, 3, [cb.id, 0, 4096], 2);
    d.Begin(stats.object);
    h.send(c, 12, [stats.id]);
    const start = 4 * (1 + pick(6));
    const data = new Uint32Array(16);
    data.set([3 + pick(40), 1 + pick(4), pick(12), pick(6)], start / 4);
    const original = Array.from(data.subarray(start / 4, start / 4 + 4));
    d.UpdateSubresource(source.object, 0, null, new Uint8Array(data.buffer), 64, 64);
    h.send(c, 16, [source.id, 0, 64, 64, 0, 64, 0, 0, 0, 0, 0, 0, ...data]);
    data.fill(0);
    d.DrawInstancedIndirect(source.object, start);
    h.send(c, 5, [source.id, start, 0]);
    const changed = [original[0] + 1, original[1] + 1, ...original.slice(2)];
    const box = { left: start, top: 0, front: 0, right: start + 8, bottom: 1, back: 1 };
    const update = Uint32Array.from(changed.slice(0, 2));
    d.UpdateSubresource(source.object, 0, box, new Uint8Array(update.buffer), 8, 8);
    h.send(c, 16, [source.id, 0, 8, 8, 1, 8, start, 0, 0, start + 8, 1, 1, ...update]);
    update.fill(0);
    const to = seed & 1 ? start + 4 : start;
    if (to !== start)
    {
        const region = { ...box, right: start + 16 };
        d.CopySubresourceRegion(copy.object, 0, to, 0, 0, source.object, 0, region);
        h.send(c, 15, [copy.id, 0, to, 0, 0, source.id, 0, 1, start, 0, 0, start + 16, 1, 1]);
    }
    else
    {
        d.CopyResource(copy.object, source.object);
        h.send(c, 14, [copy.id, source.id]);
    }
    d.DrawInstancedIndirect(copy.object, to);
    h.send(c, 5, [copy.id, to, 0]);
    d.End(stats.object);
    h.send(c, 13, [stats.id, 0]);
    /** @type {{ list?: Child }} */
    const made = {};
    assert.equal(d.FinishCommandList(false, made), 0);
    assert.ok(made.list);
    const first = { id: h.finish(c, 0, inner), object: made.list };
    const sealed = bytes(inner, words(inner, 3)[2]).slice();
    d.IASetPrimitiveTopology(5);
    h.set(c, 27, [5]);
    for (const restore of [1, seed & 1])
    {
        d.ExecuteCommandList(first.object, !!restore);
        assert.equal(a.execute(w, c, first.id, restore, 0, 0, 0, 0, 0), 0);
        references(h, first);
        assert.equal(a.object_ref(w, source.id, 1), source.object.refCount + 1);
        assert.equal(a.object_ref(w, source.id, 2), source.object.refCount);
        /** @type {{topology?: number}} */
        const after = {};
        d.IAGetPrimitiveTopology(after);
        assert.equal(a.read_slots(w, c, 27, 0, 1, 0, ...span(out, 4)), 0);
        assert.equal(words(out, 1)[0], after.topology);
    }
    h.drop(first);
    references(h, first);
    assert.equal(d.FinishCommandList(false, made), 0);
    assert.ok(made.list);
    const list = { id: h.finish(c, 0, outer), object: made.list };
    assert.equal(words(outer, 3)[2], 16 + 68 + 2 * 100);
    const n = a.required(w, 0, 24, list.id, 0);
    assert.equal(n, 16 + 68 + 2 * (sealed.length - 16));
    const execute = (/** @type {number} */ len)=>
        a.execute(w, ALL, list.id, seed & 1, ...span(batch, len), 0, 0);
    refused(3, ()=>execute(n - 1));
    const damage = bytes(inner + 19, 1);
    damage[0] ^= 1;
    refused(-3, ()=>execute(n));
    refused(-3, ()=>a.object_ref(w, list.id, 2));
    damage[0] ^= 1;
    assert.equal(owner.beginReadback(copy.id, 0), 0);
    refused(7, ()=>execute(n));
    assert.equal(owner.cancelReadback(copy.id, owner.pending(copy.id)), 0);
    assert.equal(owner.hold(copy.id, 0, ...span(out, 40)), 0);
    refused(8, ()=>execute(n));
    assert.equal(owner.done(words(out, 10)[7]), 0);
    assert.equal(execute(n), 0);
    const draw = js.DrawInstancedIndirect;
    /** @type {number[][]} */
    const observed = [];
    /** @param {Child} object @param {number} offset */
    js.DrawInstancedIndirect = (object, offset)=>{
        const host = object === source.object ? source : copy;
        assert.equal(object, host.object);
        const range = host.expected.slice(offset, offset + 16);
        observed.push([...new Uint32Array(range.buffer)]);
        return draw(object, offset);
    };
    try
    {
        h.immediate.ExecuteCommandList(list.object, !!(seed & 1));
    }
    finally
    {
        js.DrawInstancedIndirect = draw;
    }
    assert.deepEqual(observed, [original, changed, original, changed]);
    const [, id, length, count] = words(batch, 4);
    assert.equal(length, n);
    assert.deepEqual(bytes(inner, sealed.length), sealed);
    h.drop(list);
    assert.equal(first.object.refCount, 0);
    refused(ARG, ()=>a.describe(w, first.id, ALL, ...span(out, 24)));
    const selectors = write([0, 0, 1, 0, 8, 2, 0]);
    let draws = 0;
    for (let i = 0; i < count; i++)
    {
        const q = h.packet(i);
        const op = words(q, 2)[1];
        if (op === 16 || op === 14 || op === 15)
        {
            consume(h, i);
            continue;
        }
        if (op !== 5)
        {
            continue;
        }
        const args = observed[draws];
        const resource = draws & 1 ? copy : source;
        const offset = draws & 1 ? to : start;
        const revision = owner.revision(resource.id);
        assert.deepEqual(words(q + 36, 5), [4, ...args]);
        assert.deepEqual(words(h.pool + (draws & 1 ? 640 : 512) + offset, 4), args);
        const link = (/** @type {number} */ len)=>
            a.linked_request(w, id, i, ...selectors, ...span(out, len));
        const needed = link(0);
        assert.equal(needed, 1000);
        if (!draws)
        {
            refused(3, ()=>link(needed - 1));
            refused(-2, ()=>a.linked_request(w, id, i, ...selectors, ...span(h.input, needed)));
        }
        assert.equal(link(needed), 0);
        assert.deepEqual(words(out + 84, 5), [resource.id, revision, 64, offset, 16]);
        assert.deepEqual(words(out + 960, 10), [8, 2, 3, cb.id, 2, 224, 0, 224, 0, 0]);
        const pass = recordPass(h, span(out, needed), span(q + 40, 16));
        assert.deepEqual(words(h.record + 40 * 4, 5), [...args.slice(0, 3), 0, args[3]]);
        assert.equal(a.held(w, resource.id, revision), 1);
        assert.equal(h.passes.api.held(h.passes.word, resource.id, revision), 1);
        pass.retire();
        draws++;
    }
    assert.equal(draws, 4);
    assert.deepEqual(source.actual, source.expected);
    assert.deepEqual(copy.actual, copy.expected);
    refused(1, ()=>a.get_data(w, stats.id, size, 1, ...span(out, size)));
    h.ack();
    /** @type {{data?: Uint8Array | null}} */
    const result = {};
    assert.equal(a.get_data(w, stats.id, size, 0, ...span(out, size)),
        stats.object.GetData(true, size, 0, result));
    assert.ok(result.data);
    assert.deepEqual(bytes(out, size), result.data);
    d.VSSetConstantBuffers(2, [cb.object]);
    h.set(c, 3, [cb.id, 0, 4096], 2);
    for (const restore of [1, 0])
    {
        const status = d.FinishCommandList(!!restore, null);
        assert.equal(status, E_UNEXPECTED);
        assert.equal(a.finish(w, c, restore, 0, 0, 0), status | 0);
        assert.equal(a.object_ref(w, cb.id, 1), cb.object.refCount + 1);
        assert.equal(a.object_ref(w, cb.id, 2), cb.object.refCount);
    }
    d.IASetPrimitiveTopology(4);
    h.set(c, 27, [4]);
    d.ExecuteCommandList(null, false);
    assert.equal(a.execute(w, c, 0, 0, 0, 0, 0, 0, 0), 0);
    /** @type {{ topology?: number }} */
    const empty = {};
    d.IAGetPrimitiveTopology(empty);
    assert.equal(a.read_slots(w, c, 27, 0, 1, 0, ...span(out, 4)), 0);
    assert.equal(words(out, 1)[0], empty.topology);
    h.drop(ctx);
    h.drop(source);
    h.drop(copy);
    h.drop(stats);
}

/** @param {Side} h @param {Pair} vs */
function streamOutput(h, vs){
    const { a, w, js, input, out, kept, batch, bytes, words, write, refused } = h;
    const target = h.buffer(1024, 17);
    const code = passThroughVertexShader();
    const request = new Uint32Array(251);
    request.set([6, 8 | 16 | 64]);
    request[14] = ALL;
    request[33] = 1;
    request.set([1, 16], 46);
    request.set([1, 1], 51);
    request.set([0, 1, 0, 15, 0, 0, 1, 0, 0, 4, 0], 240);
    const declaration = recordPass(h, write([...request]));
    bytes(input, code.length).set(code);
    const length = code.length + request.byteLength;
    const make = (/** @type {number} */ n, at = kept + 25000)=>
        a.create_so_shader(w, h.passes.word, declaration.serial,
            ...span(input, code.length), ...span(at, n));
    refused(-2, ()=>make(length, h.record));
    refused(3, ()=>make(length - 1));
    const corrupt = bytes(h.record + 3073, 1);
    corrupt[0] ^= 1;
    refused(-3, ()=>make(length));
    corrupt[0] ^= 1;
    /** @type {{shader?: Child}} */
    const result = {};
    const entries = [{ Stream: 0, SemanticName: 'SV_POSITION', SemanticIndex: 0,
        StartComponent: 0, ComponentCount: 4, OutputSlot: 0 }];
    assert.equal(make(length),
        js.CreateGeometryShaderWithStreamOutput(code, entries, [16], ALL, result));
    assert.ok(result.shader);
    const gs = { id: h.last(), object: result.shader };
    declaration.retire();
    refused(-4, ()=>make(length, h.outer));
    bytes(h.record, 8192).fill(0xdd);
    js.SOSetTargets([target.object], [12]);
    h.set(0, 33, [target.id, 12]);
    assert.equal(a.pass_request(w, h.last(), 0, ...span(out, 960)), 0);
    const bind = recordPass(h, span(out, 960));
    const [counter, offset, reset] = words(h.record + 384 * 4, 3);
    assert.ok(counter >= 8);
    assert.deepEqual([offset, reset], [12, 1]);
    bind.retire();
    h.ack();
    const mask = new Uint8Array(76);
    assert.equal(stateBlockMask.EnableCapture(mask, 1, 0, 1), 0);
    bytes(input, 76).set(mask);
    assert.equal(a.create_block(w, ...span(input, 76)), 0);
    const block = { object: createStateBlock(js, mask), id: h.last() };
    assert.equal(a.block(w, block.id, 0), block.object.Capture());
    h.clear();
    const size = a.required(w, 0, 133, 4, 0);
    refused(3, ()=>a.apply_block(w, block.id, ...span(batch, size - 1)));
    assert.equal(a.apply_block(w, block.id, ...span(batch, size)), block.object.Apply());
    assert.equal(a.pass_request(w, h.last(), 0, ...span(out, 960)), 0);
    assert.deepEqual(words(out + 256, 4), [target.id, 1, 64, ALL]);
    const append = recordPass(h, span(out, 960));
    assert.deepEqual(words(h.record + 384 * 4, 3), [0, 0, 0]);
    append.retire();
    h.ack();
    h.drop(block);
    js.IASetPrimitiveTopology(4);
    h.set(0, 27, [4]);
    js.VSSetShader(vs.object);
    h.set(0, 0, [vs.id]);
    js.GSSetShader(gs.object);
    h.set(0, 4, [gs.id]);
    js.IASetVertexBuffers(0, [target.object], [16], [0]);
    h.set(0, 24, [target.id, 16, 0]);
    const args = write([3, 1, 0, 0, 0]);
    const n = a.required(w, 0, 1, 0, 0);
    const checked = ()=>a.checked_command(w, 0, 1, ...args, ...span(batch, n), 0, 0);
    refused(-5, checked);
    h.send(0, 1, [3, 1, 0, 0, 0]);
    const alias = h.last();
    assert.equal(words(batch + 48, 1)[0], 1);
    refused(-5, ()=>a.pass_request(w, alias, 0, ...span(out, request.byteLength)));
    refused(-5, ()=>a.resource_call(w, alias, 0, 0, ...span(out, 40)));
    h.ack();
    const ctx = h.deferred();
    const d = ctx.object;
    d.SOSetTargets([target.object], [0]);
    h.set(ctx.id, 33, [target.id, 0]);
    d.IASetVertexBuffers(0, [target.object], [16], [0]);
    h.set(ctx.id, 24, [target.id, 16, 0]);
    d.Draw(3, 0);
    h.send(ctx.id, 1, [3, 1, 0, 0, 0]);
    /** @type {{list?: Child}} */
    const made = {};
    assert.equal(d.FinishCommandList(false, made), 0);
    assert.ok(made.list);
    const bad = { id: h.finish(ctx.id, 0, h.inner), object: made.list };
    const needed = a.required(w, 0, 24, bad.id, 0);
    refused(-5, ()=>a.execute(w, 0, bad.id, 0, ...span(batch, needed), 0, 0));
    d.ExecuteCommandList(bad.object, true);
    assert.equal(a.execute(w, ctx.id, bad.id, 1, 0, 0, 0, 0, 0), 0);
    h.drop(bad);
    assert.equal(a.finish(w, ctx.id, 0, 0, 0, 0), d.FinishCommandList(false, null) | 0);
    assert.equal(bad.object.refCount, 0);
    refused(ARG, ()=>a.describe(w, bad.id, ALL, ...span(out, 24)));
    h.drop(ctx);
    js.IASetVertexBuffers(0, [null], [0], [0]);
    h.set(0, 24, [0, 0, 0]);
    js.Draw(3, 0);
    write([3, 1, 0, 0, 0]);
    assert.equal(checked(), 0);
    const id = h.last();
    h.clear();
    h.drop(gs);
    h.drop(target);
    refused(3, ()=>a.pass_request(w, id, 0, ...span(out, 960)));
    assert.equal(a.pass_request(w, id, 0, ...span(out, request.byteLength)), 0);
    assert.deepEqual(words(out, 10), [1, 88, 4, 3, 1, 0, 0, 0, vs.id, gs.id]);
    assert.deepEqual(words(out + 960, 11), [...request.slice(240)]);
    const draw = recordPass(h, span(out, request.byteLength));
    assert.deepEqual(words(h.record + 23 * 4, 5), [4, 16, 0, 0, 0]);
    draw.retire();
    assert.equal(h.owner.revision(target.id), 1);
    h.ack();
    assert.equal(h.owner.revision(target.id), 0);
}

/** @param {Side} h */
function counters(h){
    const { a, w, js, out, owner, words, write, refused, batch } = h;
    const data = h.buffer(1024, 136, 64, 4);
    const args = h.buffer(1152, 1, 16);
    /** @type {{view?: Child & {hiddenCount: number}}} */
    const made = {};
    assert.equal(js.CreateUnorderedAccessView(data.object, { Format: 0, ViewDimension: 1,
        FirstElement: 0, NumElements: 16, Flags: 2 }, made), 0);
    assert.ok(made.view);
    assert.equal(owner.view(data.id, 128, ...write([0, 1, 0, 16, 2])), 0);
    const view = { id: owner.lastId(), object: made.view };
    const bad = write([args.id, 3, view.id]);
    refused(5, ()=>a.command(w, 0, 20, ...bad, ...span(batch, 256), 0, 0));
    const ctx = h.deferred();
    const c = ctx.id;
    const d = ctx.object;
    d.CSSetUnorderedAccessViews(0, [view.object], [37]);
    h.set(c, 37, [view.id, 37]);
    const recorded = ()=>a.resource_call(w, c, ALL, 0, ...span(out, 40));
    assert.equal(recorded(), 0);
    assert.deepEqual(words(out, 3), [25, view.id, owner.revision(view.id)]);
    assert.equal(owner.counter(view.id, 1, words(out + 32, 1)[0]), 0);
    assert.equal(owner.hiddenCount(view.id), view.object.hiddenCount);
    refused(-4, recorded);
    d.CSSetUnorderedAccessViews(0, [view.object], [ALL]);
    h.set(c, 37, [view.id, ALL]);
    refused(5, recorded);
    d.CopyStructureCount(args.object, 0, view.object);
    h.send(c, 20, [args.id, 0, view.id]);
    d.DrawInstancedIndirect(args.object, 0);
    h.send(c, 5, [args.id, 0, 0]);
    /** @type {{list?: Child}} */
    const list = {};
    assert.equal(d.FinishCommandList(false, list), 0);
    assert.ok(list.list);
    const id = h.finish(c, 0, h.inner);
    const n = a.required(w, 0, 24, id, 0);
    assert.equal(a.execute(w, 0, id, 0, ...span(batch, n), 0, 0), 0);
    h.immediate.ExecuteCommandList(list.list, false);
    const run = h.last();
    const read = (/** @type {number} */ i, size = 40)=>
        a.resource_call(w, run, i, 0, ...span(out, size));
    refused(-4, ()=>read(2));
    refused(3, ()=>read(0, 39));
    consume(h, 0);
    assert.equal(owner.hiddenCount(view.id), view.object.hiddenCount);
    refused(5, ()=>read(1));
    consume(h, 2);
    assert.deepEqual(words(h.packet(3) + 40, 4), [37, 0, 0, 0]);
    assert.equal(words(h.pool + 1152, 1)[0], 37);
    h.ack();
    h.drop({ id, object: list.list });
    const code = assemble({ kind: 5, instructions: [ret()], major: 5 });
    h.bytes(h.input, code.length).set(code);
    /** @type {{ shader?: Child }} */
    const shader = {};
    assert.equal(a.create_shader(w, 5, 0, ...span(h.input, code.length),
        ...span(h.kept + 25000, code.length)), js.CreateComputeShader(code, shader));
    assert.ok(shader.shader);
    const cs = { id: h.last(), object: shader.shader };
    d.CSSetShader(cs.object);
    h.set(c, 20, [cs.id]);
    d.CSSetUnorderedAccessViews(0, [view.object], [ALL]);
    h.set(c, 37, [view.id, ALL]);
    d.Dispatch(1, 1, 1);
    h.send(c, 4, [1, 1, 1]);
    assert.equal(d.FinishCommandList(false, list), 0);
    assert.ok(list.list);
    const dispatch = h.finish(c, 0, h.inner);
    const room = a.required(w, 0, 24, dispatch, 0);
    assert.equal(a.execute(w, 0, dispatch, 0, ...span(batch, room), 0, 0), 0);
    h.immediate.ExecuteCommandList(list.list, false);
    assert.equal(owner.create(1, ...write([64, 0, 4, 0, 0, 0]), 1408, 64), 0);
    const range = owner.lastId();
    assert.equal(owner.create(1, ...write([64, 0, 128, 0, 64, 4]), 1536, 64), 0);
    const counter = owner.lastId();
    const plan = new Uint32Array(32);
    plan.set([0x80000000, 0, 1]);
    plan[8] = cs.id;
    plan[31] = 2;
    const selector = write([...plan, 12, 288, 0, 12, 352, view.id, range, 1, 64, 0, 16,
        12, 416, view.id, counter, 1, 64, 0, 4]);
    const request = span(out, 1080);
    write([2], h.input + 47 * 4);
    refused(-4, ()=>a.linked_request(w, h.last(), 2, ...selector, ...request));
    write([1], h.input + 47 * 4);
    assert.equal(a.linked_request(w, h.last(), 2, ...selector, ...request), 0);
    assert.deepEqual(words(out + 960, 10), [12, 288, 2, data.id, 1, 64, 0, 64, view.id, 0]);
    assert.deepEqual(words(out + 1000, 10), [12, 352, 3, range, 1, 64, 0, 16, view.id, 0]);
    assert.deepEqual(words(out + 1040, 10), [12, 416, 2, counter, 1, 64, 0, 4, view.id, 0]);
    const compute = recordPass(h, request);
    consume(h, 2);
    assert.equal(owner.counter(view.id), 2);
    compute.retire();
    assert.equal(owner.reference(range, 2), 0);
    assert.equal(owner.reference(counter, 2), 0);
    h.ack();
    h.drop({ id: dispatch, object: list.list });
    h.drop(cs);
    d.CopyStructureCount(args.object, 0, view.object);
    h.send(c, 20, [args.id, 0, view.id]);
    d.DrawInstancedIndirect(args.object, 0);
    h.send(c, 5, [args.id, 0, 0]);
    assert.equal(d.FinishCommandList(false, list), 0);
    assert.ok(list.list);
    const pending = h.finish(c, 0, h.inner);
    const len = a.required(w, 0, 24, pending, 0);
    const execute = ()=>a.execute(w, 0, pending, 0, ...span(batch, len), 0, 0);
    refused(14, execute);
    const revision = owner.revision(view.id);
    refused(13, ()=>owner.copyCount(args.id, 0, view.id, revision));
    // A later initial count supersedes the GPU value before this list is executed.
    js.CSSetUnorderedAccessViews(0, [view.object], [9]);
    h.set(0, 37, [view.id, 9]);
    consume(h, 0);
    h.ack();
    assert.equal(execute(), 0);
    h.immediate.ExecuteCommandList(list.list, false);
    consume(h, 0);
    assert.deepEqual(words(h.packet(1) + 40, 4), [9, 0, 0, 0]);
    h.ack();
    h.drop({ id: pending, object: list.list });
    h.drop(ctx);
    h.drop(view);
    h.drop(args);
    h.drop(data);
}

/** @param {Side} h @param {Pair} vs */
function patches(h, vs){
    const { a, w, write, js, kept, input, out, refused, words } = h;
    const vb = h.buffer(2048, 1);
    /** @type {{ shader?: Child, layout?: Child }} */
    const made = {};
    const signature = [7, 0, 0, 0];
    const element = [7, 0, 6, 0, 4, 0, 0];
    const desc = { SemanticName: 'position', SemanticIndex: 0, Format: 6, InputSlot: 0,
        AlignedByteOffset: 4, InputSlotClass: 0, InstanceDataStepRate: 0 };
    assert.equal(a.create_layout(w, 1, 1, ...write([...element, ...signature])),
        js.CreateInputLayout([desc], passThroughVertexShader(), made));
    assert.ok(made.layout);
    const layout = { id: h.last(), object: made.layout };
    js.IASetInputLayout(layout.object);
    h.set(0, 26, [layout.id]);
    js.IASetPrimitiveTopology(35);
    h.set(0, 27, [35]);
    js.IASetVertexBuffers(0, [vb.object], [16], [0]);
    h.set(0, 24, [vb.id, 16, 0]);
    js.VSSetShader(vs.object);
    h.set(0, 0, [vs.id]);
    const plan = new Uint32Array(32);
    plan.set([0x80000001, 1, 0, 0, vs.id]);
    for (const stage of [3, 4])
    {
        const code = assemble({ kind: stage, instructions: [ret()], major: 5 });
        h.bytes(input, code.length).set(code);
        const dst = span(kept + 25000 + (stage - 3) * 1024, code.length);
        const method = stage === 3 ? 'CreateHullShader' : 'CreateDomainShader';
        assert.equal(a.create_shader(w, stage, 0, ...span(input, code.length), ...dst),
            js[method](code, made));
        assert.ok(made.shader);
        const shader = { id: h.last(), object: made.shader };
        js[stage === 3 ? 'HSSetShader' : 'DSSetShader'](shader.object);
        h.set(0, 4 * stage, [shader.id]);
        plan[stage + 3] = shader.id;
        h.drop(shader);
    }
    js.Draw(3, 0);
    h.send(0, 1, [3, 1, 0, 0, 0]);
    const id = h.last();
    h.clear();
    h.drop(layout);
    h.drop(vb);
    plan.set([3, 4, 1, 1, 2, 2, 0, 2], 20);
    const metadata = write([...plan, ...signature]);
    const request = span(out, 1004);
    const build = ()=>a.linked_request(w, id, 0, ...metadata, ...request);
    write([0], input + 24);
    refused(-4, build);
    write([plan[6]], input + 24);
    write([4], input + 80);
    refused(ARG, build);
    write([3], input + 80);
    assert.equal(build(), 0);
    assert.deepEqual(words(out + 156, 7), [...plan.slice(20, 27)]);
    assert.deepEqual(words(out + 212, 5), [1, 1, 0, 2, 1]);
    assert.deepEqual(words(out + 960, 11), [...signature, ...element]);
    const pass = recordPass(h, request);
    assert.equal(words(h.record + 40, 1)[0], 1);
    assert.equal(words(h.record + 144, 1)[0], 1);
    pass.retire();
    h.ack();
    assert.equal(h.owner.revision(vb.id), 0);
}

/** @param {Side} h */
function leases(h){
    const { owner, js, w, a, words, write, out, batch, refused } = h;
    /** @type {{ resource?: Child, view?: Child, views?: (Child | null)[] }} */
    const made = {};
    const desc = { Width: 8, Height: 8, MipLevels: 2, ArraySize: 1, Format: 28,
        SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags: 40,
        CPUAccessFlags: 0, MiscFlags: 0 };
    const input = write([8, 8, 2, 1, 28, 1, 0, 0, 40, 0, 0]);
    assert.equal(owner.create(3, ...input, 4096, 512), js.CreateTexture2D(desc, null, made));
    assert.ok(made.resource);
    const texture = { id: owner.lastId(), object: made.resource };
    const srv = { Format: 28, ViewDimension: 4, MostDetailedMip: 0, MipLevels: 1 };
    assert.equal(js.CreateShaderResourceView(texture.object, srv, made), 0);
    assert.ok(made.view);
    assert.equal(owner.view(texture.id, 8, ...write([28, 4, 0, 1, 0, 0])), 0);
    const read = { id: owner.lastId(), object: made.view };
    js.PSSetShaderResources(0, [read.object]);
    h.set(0, 10, [read.id]);
    assert.equal(owner.hold(texture.id, 0, ...span(out, 40)), 0);
    const ticket = words(out, 10)[7];
    for (const mip of [1, 0])
    {
        const rtv = { Format: 28, ViewDimension: 4, MipSlice: mip };
        assert.equal(js.CreateRenderTargetView(texture.object, rtv, made), 0);
        assert.ok(made.view);
        assert.equal(owner.view(texture.id, 32, ...write([28, 4, mip, 0, 0])), 0);
        const target = { id: owner.lastId(), object: made.view };
        js.OMSetRenderTargets([target.object], null);
        h.set(0, 35, [0, target.id]);
        h.ack();
        js.PSGetShaderResources(0, 1, made);
        assert.equal(a.read_slots(w, 0, 10, 0, 1, 0, ...span(out, 4)), 0);
        assert.equal(made.views?.[0], mip ? read.object : null);
        assert.equal(words(out, 1)[0], mip ? read.id : 0);
        if (mip)
        {
            h.drop(read);
        }
        const args = write([3, 1, 0, 0, 0]);
        const n = a.required(w, 0, 1, 0, 0);
        const draw = ()=>a.command(w, 0, 1, ...args, ...span(batch, n), 0, 0);
        if (!mip)
        {
            refused(8, draw);
            assert.equal(owner.done(ticket), 0);
        }
        assert.equal(draw(), 0);
        js.Draw(3, 0);
        assert.equal(words(batch + 48, 1)[0], 0);
        h.ack();
        h.drop(target);
    }
    h.clear();
    h.drop(read);
    h.drop(texture);
    assert.equal(owner.create(1, ...write([64, 2, 1, 0x10000, 0, 0]), 4096, 64), 0);
    const dynamic = owner.lastId();
    const gpu = write([dynamic, 0, 1]);
    const size = a.required(w, 0, 5, 0, 0);
    refused(-1, ()=>a.checked_command(w, 0, 5, ...gpu, ...span(batch, size), 0, 0));
    assert.equal(owner.map(dynamic, 0, 4, 0, ...span(out, 16)), 0);
    const args = write([dynamic, 0, 0]);
    const n = a.required(w, 0, 5, 0, 0);
    const draw = ()=>a.command(w, 0, 5, ...args, ...span(batch, n), 0, 0);
    refused(9, draw);
    write([4, 3, 2, 1], h.pool + 4096);
    assert.equal(owner.unmap(dynamic, 0), 0);
    assert.equal(draw(), 0);
    assert.deepEqual(words(batch + 56, 4), [4, 3, 2, 1]);
    assert.equal(a.object_ref(w, dynamic, 2), 0);
    h.ack();
    assert.equal(owner.revision(dynamic), 0);
}

for (const width of ['i32', 'i64'])
{
    test(`D3D11 linked FX10, lists, resources and SO in Cellar ${width}`, async()=>{
        const wide = width === 'i64';
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 } });
        try
        {
            assert.equal(run.address, width);
            let base = run.place(ROOM, { name: 'stream' });
            if (wide)
            {
                const far = run.place(HIGH - 65536, { reaching: true });
                run.reach(far, HIGH - far - ROOM, HIGH - far + ROOM);
                base = HIGH - 13;
            }
            const h = setup(run, base);
            for (let seed = 1; seed <= 8; seed++)
            {
                const { vs, cb } = effect(h, seed);
                nested(h, vs, cb, seed);
                if (seed === 1)
                {
                    streamOutput(h, vs);
                    counters(h);
                    patches(h, vs);
                    leases(h);
                }
                h.drop(vs);
                h.drop(cb);
                assert.equal(h.owner.children(), 0);
                assert.equal(h.owner.revision(cb.id), 0);
                assert.equal(h.passes.api.end_frame(h.passes.word), 0);
            }
            h.passes.release();
            h.engine.release();
            h.owner.dispose();
            assert.equal(h.immediate.release(), 0);
            assert.equal(h.js.release(), 0);
        }
        finally
        {
            run.close();
        }
    });
}
