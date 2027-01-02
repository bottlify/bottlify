/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { testScratch } from '../../../cache/testing.fixture.js';
import { deviceRooms } from '../../device-rooms.fixture.js';
import { createBackend } from '../../webgpu/backend.js';
import { createFakeDevice } from '../../webgpu/internal/checked-device.fixture.js';
import { E_INVALIDARG } from '../constants.js';
import { D3D11CreateDevice } from '../device.js';
import { createRecorder10 } from '../device-rust/device.js';
import { parseDxbc } from '../dxbc.js';
import { textureStorage, viewFormatOf } from '../gpuformats.js';
import { createResources } from '../resources-rust/resources.js';
import {
    assemble, atomicIadd, dclTemps, dclThreadGroup, dclUavStructured, dclUavTyped,
    immAtomicAlloc, lu, passThroughVertexShader, quadDomainShader, quadHullShader, r as reg, ret, u,
    vThreadID,
} from '../shader-fixtures.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from '../sm4.js';
import { linkHull } from '../wgsl.js';

const HIGH = 2 ** 32;
const ALL = HIGH - 1;
const ARG = E_INVALIDARG | 0;

/** @typedef {import('./batch.itest.js').Side} Side */
/** @typedef {ReturnType<typeof engine>} Engine */
/** @typedef {[number, number, number]} Span */
/** @typedef {ReturnType<typeof import('../resources.js').createResource>} Resource */
/** @typedef {ReturnType<typeof import('../resources.js').createView>} View */
/** @typedef {{release: () => number}} Child */
/** @typedef {{binding: number, resource: {buffer: {bytes: Uint8Array}}}} Entry */
/** @param {number} at @param {number} n @returns {Span} */
const span = (at, n)=>[at >>> 0, Math.floor(at / HIGH), n];
const none = span(0, 0);

const append = assemble({ kind: 5, major: 5, instructions: [
    dclThreadGroup(4, 1, 1), dclUavStructured(0, 4), dclTemps(1),
    immAtomicAlloc(reg(0, 'x'), u(0)), ret(),
] });
const atomic = assemble({ kind: 5, major: 5, instructions: [
    dclThreadGroup(8, 4, 1), dclUavTyped(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.UINT),
    atomicIadd(u(0, 'x'), vThreadID('xyyy'), lu(1)), ret(),
] });

/** Observe the real renderer's counter renames and ordered texel copies. */
async function observed(){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    /** @type {import('../device.js').DeviceRequest11} */
    const out = { wantDevice: true, wantContext: true };
    assert.equal(D3D11CreateDevice(null, 1, null, 0, [0xb000], out,
        { ...deviceRooms(), backend }), 0);
    const js = out.device;
    const ctx = out.context;
    /** @type {{resource?: Resource, view?: View, shader?: Child}} */
    const made = {};
    assert.equal(js.CreateBuffer({ ByteWidth: 64, Usage: 0, BindFlags: 136, CPUAccessFlags: 0,
        MiscFlags: 0, MiscFlags11: 64, StructureByteStride: 4 }, null, made), 0);
    assert.ok(made.resource);
    const buffer = made.resource;
    assert.equal(js.CreateUnorderedAccessView(buffer, { Format: 0, ViewDimension: 1,
        FirstElement: 2, NumElements: 9, Flags: 2 }, made), 0);
    assert.ok(made.view);
    const view = made.view;
    assert.equal(js.CreateComputeShader(append, made), 0);
    assert.ok(made.shader);
    const cs = made.shader;
    ctx.CSSetShader(cs, null, 0);
    for (const count of [37, ALL, 91])
    {
        ctx.CSSetUnorderedAccessViews(0, [view], [count]);
        ctx.Dispatch(2, 1, 1);
    }
    assert.equal(js.CreateTexture2D({ Width: 8, Height: 4, MipLevels: 1, ArraySize: 1,
        Format: 42, SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags: 128,
        CPUAccessFlags: 0, MiscFlags: 0 }, null, made), 0);
    const image = made.resource;
    assert.equal(js.CreateUnorderedAccessView(image, { Format: 42, ViewDimension: 4,
        MipSlice: 0 }, made), 0);
    assert.equal(js.CreateComputeShader(atomic, made), 0);
    ctx.CSSetShader(made.shader, null, 0);
    ctx.CSSetUnorderedAccessViews(0, [made.view], null);
    ctx.Dispatch(1, 1, 1);
    ctx.Flush();
    await js.idle();
    assert.deepEqual(gpu.errors, []);
    const draws = gpu.of('dispatchWorkgroups');
    assert.equal(draws.length, 4);
    /** @param {number} i @param {number} slot */
    function bound(i, slot){
        const entries = /** @type {Entry[]} */ (draws[i].group.descriptor.entries);
        const entry = entries.find(e=>e.binding === slot);
        assert.ok(entry);
        return entry.resource.buffer;
    }
    assert.equal(bound(0, 416), bound(1, 416));
    assert.notEqual(bound(0, 416), bound(2, 416));
    const counts = [0, 1, 2].map(i=>new DataView(bound(i, 416).bytes.slice().buffer)
        .getUint32(0, true));
    assert.deepEqual(counts, [37, 37, 91]);
    const given = gpu.of('copyTextureToBuffer').at(-1);
    const back = gpu.of('copyBufferToTexture').at(-1);
    assert.ok(gpu.calls.indexOf(given) < gpu.calls.indexOf(draws[3]));
    assert.ok(gpu.calls.indexOf(draws[3]) < gpu.calls.indexOf(back));
    assert.equal(bound(3, 288), given.destination.buffer);
    assert.equal(back.source.buffer, given.destination.buffer);
    const pitch = given.destination.bytesPerRow;
    ctx.ClearState();
    for (const child of [view, buffer, cs, made.view, image, made.shader])
    {
        child.release();
    }
    ctx.release();
    js.release();
    // cold: capture a single independent JS trace per width.
    return { counts, pitch };
}

/** @param {Side} h */
function engine(h){
    const { run, base, bytes, words, q, api, word, unchanged } = h;
    const pool = base + 196608;
    const owner = createResources(run, { slots: 32, api: 11, level: 0xb000, pool, size: 32768 });
    const dev = createRecorder10(run, owner, { slots: 48, places: 2, journal: 16384 });
    const { api: a, word: w } = dev;
    h.areas.push(bytes(owner.word * 4, owner.bytes), bytes(w * 4, dev.bytes));
    const last = ()=>a.last_id(w) >>> 0;
    const input = base + 69633;
    const batch = base + 81921;
    let kept = base + 122881;
    /** @type {number[]} */
    const ids = [];
    /** @param {number[]} data */
    function write(data){
        bytes(input, data.length * 4).set(new Uint8Array(Uint32Array.from(data).buffer));
        return span(input, data.length * 4);
    }
    /** @param {number} dim @param {number[]} data @param {number} offset */
    function make(dim, data, offset){
        const desc = write(data);
        assert.equal(owner.create(dim, ...desc, offset, owner.required(dim, ...desc)), 0);
        ids.push(owner.lastId());
        return owner.lastId();
    }
    /** @param {number} id @param {number} kind @param {number[]} data */
    function view(id, kind, data){
        assert.equal(owner.view(id, kind, ...write(data)), 0);
        ids.push(owner.lastId());
        return owner.lastId();
    }
    /** @param {number} id */
    function replay(id){
        const call = (phase = 1)=>a.replay(w, id, 0, 0, phase, ...none, 0);
        assert.equal(call(0), 0);
        assert.equal(call(), 0);
        assert.equal(call(), -4);
        assert.equal(a.ack(w, id, 1), 0);
    }
    /** @param {number} k @param {number[]} data */
    function set(k, data){
        const n = k === 37 ? a.required(w, 0, 100 + k, 1, 0) : 0;
        assert.equal(a.set_slots(w, 0, k, 0, 1, 0, ...write(data), ...span(batch, n)), 0);
        if (n)
        {
            replay(last());
        }
    }
    /** @param {number} stage @param {Uint8Array} code */
    function shader(stage, code){
        bytes(input, code.length).set(code);
        assert.equal(a.create_shader(w, stage, 0, ...span(input, code.length),
            ...span(kept, code.length)), 0);
        kept += code.length;
        const id = last();
        ids.push(id);
        set(4 * stage, [id]);
        return id;
    }
    /** @param {number} op @param {number[]} data */
    function send(op, data){
        const size = op === 23 ? 0 : a.required(w, 0, op, 0, 0);
        assert.equal(a.checked_command(w, 0, op, ...write(data), ...span(batch, size), 0, 0), 0);
        return last();
    }
    /** @param {number} id @param {number[]} data */
    function linked(id, data){
        const plan = write(data);
        const n = a.linked_request(w, id, 0, ...plan, ...none);
        assert.ok(n >= 960 && n <= q.byteLength);
        const request = span(q.byteOffset, n);
        assert.equal(a.linked_request(w, id, 0, ...plan, ...request), 0);
        return request;
    }
    /** @param {Span} request @param {number} [at] */
    function record(request, at = h.record){
        const call = (out = none)=>
            api.record_bound(word, owner.word, ...request, ...none, ...out);
        const size = call();
        assert.ok(size > 4032 && size < 32768);
        unchanged(2, ()=>call(span(at, size - 1)));
        unchanged(-2, ()=>call(span(pool, size)));
        unchanged(-2, ()=>call(span(owner.word * 4, size)));
        const guard = bytes(at - 1, size + 2).fill(0xc3);
        assert.equal(call(span(at, size)), 0);
        const result = words(at, words(at, 3)[2]);
        assert.equal(guard[0], 0xc3);
        assert.ok(guard.subarray(1 + result.byteLength).every(b=>b === 0xc3));
        assert.deepEqual(result.subarray(768, 768 + result[5]), q.subarray(0, result[5]));
        return result;
    }
    /** @param {Span} request */
    function refused(request){
        return api.record_bound(word, owner.word, ...request, ...none, ...span(h.record, 32768));
    }
    function finish(){
        send(23, []);
        for (const id of ids.reverse())
        {
            assert.equal(a.object_ref(w, id, 2), 0);
        }
        h.passes.release();
        dev.release();
        owner.dispose();
    }
    // cold: the W10 device, table and fixture addresses live for one gate.
    return { owner, make, view, set, shader, send, replay, linked, record, refused, finish };
}

/** @param {Uint32Array} r @param {number} op */
function commands(r, op){
    const results = [];
    for (let at = r[4]; at < r[2]; at += r[at + 1])
    {
        assert.ok(r[at + 1] > 2 && at + r[at + 1] <= r[2]);
        if (r[at] === 5 && r[at + 2] === op)
        {
            results.push([...r.subarray(at + 3, at + r[at + 1])]);
        }
    }
    return results;
}

/** @param {Side} h @param {Engine} e @param {number[]} counts */
function counters(h, e, counts){
    const { owner, set, view, make, shader, send, linked, record, refused, replay } = e;
    const { q, unchanged, api, word } = h;
    const buffer = make(1, [64, 0, 136, 0, 64, 4], 0);
    const uav = view(buffer, 128, [0, 1, 2, 9, 2]);
    const range = make(1, [64, 0, 4, 0, 0, 0], 256);
    const first = make(1, [64, 0, 128, 0, 64, 4], 512);
    const next = make(1, [64, 0, 128, 0, 64, 4], 768);
    const plan = new Uint32Array(32);
    plan.set([0x80000000, 0, 1]);
    plan[8] = shader(5, append);
    plan[31] = 2;
    /** @type {Uint32Array | undefined} */
    let previous;
    for (let i = 0; i < counts.length; i++)
    {
        set(37, [uav, i === 1 ? ALL : counts[i]]);
        assert.equal(owner.hiddenCount(uav), counts[i]);
        const id = send(4, [2, 1, 1]);
        const counter = i === 2 ? next : first;
        const request = linked(id, [...plan, 12, 288, 0,
            12, 352, uav, range, 1, 64, 0, 16, 12, 416, uav, counter, 1, 64, 0, 4]);
        assert.equal(request[2], 1080);
        const at = i === 2 ? h.record + 32768 : h.record;
        const call = ()=>api.record_bound(word, owner.word,
            ...request, ...none, ...span(at, 32768));
        q[264]++;
        unchanged(-4, call);
        q[264]--;
        q[267] = 8;
        unchanged(ARG, call);
        q[267] = 4;
        if (i)
        {
            q[263] = i === 1 ? next : first;
            unchanged(i === 1 ? -4 : -6, call);
            q[263] = counter;
        }
        else
        {
            q[268] = buffer;
            unchanged(-4, ()=>refused(request));
            q[268] = uav;
            const reply = span(h.base + 188416, 40);
            assert.equal(owner.hold(counter, 0, ...reply), 0);
            unchanged(8, call);
            assert.equal(owner.done(h.words(h.base + 188416, 8)[7]), 0);
        }
        const rev = owner.revision(uav);
        const replyAt = h.base + 188416;
        const lookup = (version = rev + 1, n = 16)=>
            api.counter_binding(word, uav, version, ...span(replyAt, n));
        if (i !== 1)
        {
            unchanged(5, ()=>lookup(rev));
        }
        const r = record(request, at);
        assert.deepEqual(commands(r, 27), [[range, 1, 0, uav, 0, 2, 9, 4]]);
        assert.deepEqual(commands(r, 28), [[uav, rev, counter, 1, 0, +(i !== 1),
            i === 1 ? 0 : counts[i]]]);
        assert.deepEqual(commands(r, 21), [[2, 1, 1]]);
        assert.equal(api.held(word, counter, 1), 1);
        replay(id);
        assert.equal(owner.counter(uav), 2);
        assert.equal(owner.revision(uav), rev + 1);
        unchanged(-4, ()=>lookup(rev));
        unchanged(2, ()=>lookup(rev + 1, 15));
        assert.equal(lookup(), 0);
        assert.deepEqual([...h.words(replyAt, 4)], [counter, 1, 0, 4]);
        if (i === 1)
        {
            previous = r;
            continue;
        }
        if (previous)
        {
            assert.equal(api.held(word, first, 1), 1);
            assert.equal(commands(previous, 28)[0][2], first);
            h.ack(previous);
        }
        h.ack(r);
        assert.equal(api.held(word, counter, 1), 0);
        assert.equal(lookup(), 0);
    }
    send(23, []);
}

/** @param {Side} h @param {Engine} e @param {number} pitch */
function images(h, e, pitch){
    const { q, unchanged } = h;
    const { make, view, linked, send, set, shader, record, replay, refused } = e;
    shader(5, atomic);
    const image = make(3, [8, 4, 1, 1, 42, 1, 0, 0, 128, 0, 0], 1024);
    const uav = view(image, 128, [42, 4, 0, 0, 0]);
    set(37, [uav, ALL]);
    const id = send(4, [1, 1, 1]);
    const request = linked(id, [0, 0, 1, 0, 12, 288, 42]);
    q[246] = 1;
    unchanged(ARG, ()=>refused(request));
    q[246] = 2;
    const r = record(request);
    const copies = commands(r, 26);
    assert.deepEqual(copies, [0, 1].map(back=>[3, back, image, 1, uav, 42, 0, 1, 0, 1,
        8, 4, 3, 4, pitch / 4, 4, 8, 1]));
    assert.deepEqual(commands(r, 10), [[0, 2, 288, 8, image, 1, 0, 0, uav, 42,
        352, 9, image, 1, 0, 16, uav, 42]]);
    assert.deepEqual(commands(r, 6)[0].slice(67, 69), [1, 0]);
    assert.equal(r[r[4] + 2], 26);
    assert.equal(r[r[2] - 19], 26);
    h.ack(r);
    replay(id);

    const multi = make(3, [8, 8, 2, 2, 39, 1, 0, 0, 136, 0, 0], 2048);
    const read = view(multi, 8, [42, 5, 0, 1, 0, 1]);
    const same = view(multi, 8, [42, 5, 1, 1, 1, 1]);
    const write = view(multi, 128, [42, 5, 1, 1, 1]);
    set(37, [write, ALL]);
    set(22, [read]);
    const draw = send(4, [1, 2, 3]);
    const req = linked(draw, [0, 0, 2, 0, 12, 16, 0, 12, 288, 42]);
    q[248] = same;
    unchanged(-6, ()=>refused(req));
    q[248] = read;
    q[259] = 41;
    unchanged(ARG, ()=>refused(req));
    q[259] = 42;
    const result = record(req);
    assert.deepEqual(commands(result, 6)[0].slice(67, 69), [0, 0]);
    assert.equal(result[9], 1);
    const home = textureStorage(39, 136);
    assert.ok(home);
    assert.equal(viewFormatOf(home, 42).reinterpreted, true);
    assert.deepEqual(commands(result, 26).map(c=>c.slice(0, 14)), [
        [1, 0, multi, 1, read, 42, 0, 1, 0, 1, 8, 8, 3, 4],
        [1, 0, multi, 1, write, 42, 1, 1, 1, 1, 4, 4, 3, 4],
        [1, 1, multi, 1, write, 42, 1, 1, 1, 1, 4, 4, 3, 4],
    ]);
    h.ack(result);
    replay(draw);
    send(23, []);

    const depth = make(3, [8, 8, 1, 2, 39, 1, 0, 0, 72, 0, 0], 4096);
    const srv = view(depth, 8, [41, 5, 0, 1, 0, 1]);
    shader(5, atomic);
    set(22, [srv]);
    const depthDraw = send(4, [1, 1, 1]);
    const depthRequest = linked(depthDraw, [0, 0, 1, 0, 12, 16, 0]);
    q[246] = 1;
    const fill = record(depthRequest);
    assert.deepEqual(commands(fill, 26).map(c=>c.slice(0, 14)), [
        [2, 0, depth, 1, srv, 41, 0, 1, 0, 2, 8, 8, 3, 4],
    ]);
    h.ack(fill);
    replay(depthDraw);
    send(23, []);
}

/** @param {Side} h
 * @param {(h: Side, r: Uint32Array, factors: number[][], jobs: boolean, edges: boolean) => void}
 *     complete */
export async function bindingTrials(h, complete){
    const observedCalls = await observed();
    const e = engine(h);
    const vs = e.shader(0, passThroughVertexShader());
    const code = quadHullShader({ factor: 3 });
    const container = parseDxbc(code);
    assert.ok(container);
    const hull = linkHull(container).stage;
    const hs = e.shader(3, code);
    const ds = e.shader(4, quadDomainShader());
    e.set(27, [33]);
    const plan = new Uint32Array(32);
    plan.set([0x80000000, 0, 0, 0, vs, 0, hs, ds]);
    plan.set([hull.inputPoints, hull.outputPoints, hull.inputRegisters,
        hull.outputRegisters, hull.constantRegisters, 2, hull.partitioning, hull.output], 20);
    const draw = e.send(1, [3, 2, 0, 0, 0]);
    e.send(23, []);
    const request = e.linked(draw, [...plan]);
    const r = e.record(request);
    assert.equal(r[10], 6);
    complete(h, r, Array.from({ length: 6 }, ()=>[3, 3, 3, 3, 3, 3]), true, false);
    e.replay(draw);
    counters(h, e, observedCalls.counts);
    images(h, e, observedCalls.pitch);
    e.finish();
}
