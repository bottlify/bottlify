/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bufferReaching, createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { devicesRun, testHold } from '../../../cache/testing.fixture.js';
import { createBlocks } from '../blocks-rust/blocks.js';
import { convertTexels } from '../blocks.js';
import { E_INVALIDARG } from '../constants.js';
import { SOURCE_SHA256 as DEVICE } from '../device-rust/device.bytes.js';
import { createDevice10 } from '../device-rust/device.js';
import { D3D11CreateDevice } from '../device.js';
import { assemble, ret } from '../shader-fixtures.js';
import { SOURCE_SHA256 } from './resources.bytes.js';
import { createResources } from './resources.js';

const HIGH = 2 ** 32;
const ALL = HIGH - 1;
const ROOM = 65536;
const ARG = E_INVALIDARG | 0;

/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */
/** @typedef {ReturnType<typeof setup>} Side */
/** @typedef {ReturnType<typeof import('../resources.js').createResource>} Resource */
/** @typedef {ReturnType<typeof import('../resources.js').createView>} View */
/** @typedef {{ release: () => number }} Child */
/** @typedef {{ left: number, top: number, front: number, right: number,
 *     bottom: number, back: number }} Box */
/** @typedef {{ UpdateSubresource: (dst: Resource, sub: number, box: Box, data: Uint8Array,
 *         pitch: number, slice: number) => void, CopyResource: (d: Resource, s: Resource) => void,
 *     CopySubresourceRegion: (dst: Resource, to: number, x: number, y: number, z: number,
 *         src: Resource, from: number, box: Box) => void,
 *     CSSetUnorderedAccessViews: (start: number, views: View[], counts: number[]) => void,
 *     WriteMapped: (dst: Resource, data: Uint8Array) => void,
 *     SetResourceMinLOD: (dst: Resource, lod: number) => void,
 *     FinishCommandList: (restore: boolean, result: { list?: Child }) => number,
 *     release: () => number }} Deferred */
/** @param {number} at @param {number} n @returns {[number, number, number]} */
const span = (at, n)=>[at >>> 0, Math.floor(at / HIGH), n];

/** @param {Run} run @param {number} base @param {number} pointerSize */
function setup(run, base, pointerSize){
    const pool = base + 49152;
    const owner = createResources(run, { slots: 24, pool, size: 8192, api: 11,
        level: 0xb000, pointerSize, guestPool: pointerSize === 4 ? 0x90000000 : 0 });
    const engine = createDevice10(run, owner, { slots: 24, places: 2, journal: 8192 });
    const { api: a, word: w } = engine;
    const { api: k, word: r } = owner;
    const batch = base + 3;
    const input = base + 16385;
    const list = base + 24577;
    const request = base + 36864;
    const reply = base + 37889;
    const output = base + 40961;
    assert.equal(request % 4, 0);
    assert.equal(k.request_bytes(), 64);
    /** @param {number} at @param {number} n */
    const bytes = (at, n)=>new Uint8Array(bufferReaching(run.memory, at + n), at, n);
    /** @param {number} at @param {number} count */
    function words(at, count){
        const data = new DataView(bufferReaching(run.memory, at + count * 4), at, count * 4);
        return Array.from({ length: count }, (_, i)=>data.getUint32(i * 4, true));
    }
    /** @param {number[]} values @param {number} [at] */
    function write(values, at = input){
        bytes(at, 4 * values.length).set(new Uint8Array(Uint32Array.from(values).buffer));
        return span(at, 4 * values.length);
    }
    const areas = [bytes(base, ROOM), bytes(w * 4, engine.bytes), bytes(r * 4, owner.bytes)];
    /** @param {number} status @param {() => number} call */
    function unchanged(status, call){
        const before = areas.map(area=>area.slice());
        for (let i = 0; i < 2; i++)
        {
            assert.equal(call(), status);
            areas.forEach((v, j)=>assert.deepEqual(v, before[j]));
        }
    }
    /** @param {number} dim @param {number[]} data @param {number} at */
    function make(dim, data, at){
        const desc = write(data);
        assert.equal(owner.create(dim, ...desc, at, owner.required(dim, ...desc)), 0);
        return owner.lastId();
    }
    /** @param {number} id @param {number} kind @param {number[]} data */
    function view(id, kind, data){
        assert.equal(owner.view(id, kind, ...write(data)), 0);
        return owner.lastId();
    }
    /** @param {number} id */
    const drop = id=>assert.equal(a.object_ref(w, id, 2), 0);
    /** @param {number} op @param {number[]} values @param {number} [ctx] */
    function command(op, values, ctx = 0){
        const inline = op === 16 ? values[5] : op === 17 ? values[1] : 0;
        const n = ctx || op === 23 ? 0 : a.required(w, 0, op, inline, 0);
        const data = write(values);
        assert.equal(a.checked_command(w, ctx, op, ...data, ...span(batch, n), 0, 0),
            0, `checked_command op ${op} context ${ctx}`);
        bytes(input, data[2]).fill(0xbd);
    }
    /** @param {number} [index] @param {number} [step] @param {number} [ctx] */
    function extract(index = 0, step = 0, ctx = 0){
        bytes(request, 64).fill(0);
        const id = ctx || words(batch, 2)[1];
        assert.equal(a.resource_call(w, id, index, step, ...span(request, 64)), 0);
        return words(request, 10);
    }
    const dispatch = ()=>k.reference(r, request / 4, 6);
    /** @param {number} status */
    function refused(status){
        for (const phase of [0, 1])
        {
            write([phase], request + 40);
            unchanged(status, dispatch);
        }
    }
    function commit(){
        const [op, target, version, , , , , , , backing] = words(request, 10);
        write([0], request + 40);
        unchanged(0, dispatch);
        write([1], request + 40);
        const sealed = bytes(request, 64).slice();
        assert.equal(dispatch(), 0, `action ${op}`);
        assert.deepEqual(bytes(request, 64), sealed);
        const after = owner.revision(op >= 25 ? target : backing);
        assert.equal(after, version + Number(op !== 21));
        if (op !== 21)
        {
            refused(-4);
        }
    }
    function ack(){
        const [, id, , count] = words(batch, 4);
        assert.equal(a.ack(w, id, count), 0);
        unchanged(-4, ()=>a.resource_call(w, id, 0, 0, ...span(request, 64)));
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
    // cold: one fixture for the two real owners and their independent JS device.
    return { run, owner, engine, a, w, k, r, batch, list, input, request, reply, output,
        pool, bytes, words, write, unchanged, make, view, drop, command, extract, dispatch,
        refused, commit, ack, held, js: made.device, immediate: made.context };
}

/** @param {Side} h @param {number} seed */
function replay(h, seed){
    const { a, w, owner, js, command, batch, list, bytes, words, extract, pool, output } = h;
    /** @param {number} n */
    const pick = n=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / HIGH * n);
    };
    /** @type {{ context?: Deferred }} */
    const created = {};
    assert.equal(a.create_context(w, 0), js.CreateDeferredContext(0, created));
    const ctx = a.last_id(w) >>> 0;
    const d = created.context;
    assert.ok(d);
    /** @type {number[]} */
    const ids = [];
    /** @type {Resource[]} */
    const resources = [];
    h.held.length = 0;
    for (let i = 0; i < 3; i++)
    {
        const desc = { ByteWidth: 64, Usage: 0, BindFlags: 1, CPUAccessFlags: 0, MiscFlags: 0 };
        /** @type {{resource?: Resource}} */
        const out = {};
        const data = Uint8Array.from({ length: 64 }, ()=>pick(256));
        const initial = [{ pSysMem: data, SysMemPitch: 64, SysMemSlicePitch: 64 }];
        const shape = h.write([64, 0, 1, 0, 0, 0]);
        bytes(h.reply, 64).set(data);
        const table = h.write([...span(h.reply, 64), 64, 64], output);
        const hr = js.CreateBuffer(desc, initial, out);
        assert.equal(owner.create(1, ...shape, i * 64, 64, ...table, 1), hr);
        assert.ok(out.resource);
        resources.push(out.resource);
        ids.push(owner.lastId());
    }
    assert.equal(h.held.length, 3);
    assert.equal(owner.held(3, 0), h.held.length);
    assert.equal(owner.held(3, 1), h.held.reduce((n, v)=>n + v.length, 0));
    const actions = [];
    for (let turn = 0; turn < 10; turn++)
    {
        const i = pick(3);
        const j = (i + 1 + pick(2)) % 3;
        const left = 4 * pick(12);
        const to = 4 * pick(12);
        const box = { left, top: 0, front: 0, right: left + 16, bottom: 1, back: 1 };
        const op = [16, 17, 15, 14, 21][turn < 5 ? turn : pick(5)];
        actions.push(op);
        const data = Uint32Array.from({ length: op === 16 ? 4 : 16 }, ()=>pick(HIGH));
        if (op === 16)
        {
            d.UpdateSubresource(resources[i], 0, box, new Uint8Array(data.buffer), 16, 16);
            command(op, [ids[i], 0, 16, 16, 1, 16, left, 0, 0, left + 16, 1, 1, ...data], ctx);
        }
        else if (op === 17)
        {
            d.WriteMapped(resources[i], new Uint8Array(data.buffer));
            command(op, [ids[i], 64, ...data], ctx);
        }
        else if (op === 15)
        {
            d.CopySubresourceRegion(resources[i], 0, to, 0, 0, resources[j], 0, box);
            command(op, [ids[i], 0, to, 0, 0, ids[j], 0, 1, left, 0, 0, left + 16, 1, 1], ctx);
        }
        else if (op === 14)
        {
            d.CopyResource(resources[i], resources[j]);
            command(op, [ids[i], ids[j]], ctx);
        }
        else
        {
            const lod = (pick(80) - 30) / 8;
            d.SetResourceMinLOD(resources[i], lod);
            command(op, [ids[i], new Uint32Array(Float32Array.of(lod).buffer)[0]], ctx);
        }
        data.fill(0xcc);
    }
    /** @type {{list?: Child}} */
    const made = {};
    const restore = pick(2);
    const length = a.required(w, ctx, 0, 0, 0);
    assert.equal(a.finish(w, ctx, restore, ...span(list, length)),
        d.FinishCommandList(!!restore, made));
    assert.ok(made.list);
    const number = a.last_id(w) >>> 0;
    const sealed = bytes(list, length).slice();
    for (const reset of [0, 1])
    {
        const need = a.required(w, 0, 24, number, 0);
        const execute = (n = need)=>a.execute(w, 0, number, reset, ...span(batch, n), 0, 0);
        h.unchanged(3, ()=>execute(need - 1));
        assert.equal(execute(), 0);
        h.immediate.ExecuteCommandList(made.list, !!reset);
        assert.equal(words(batch, 4)[3], actions.length);
        for (const [index, action] of actions.entries())
        {
            const [op, target] = extract(index);
            assert.equal(op, action);
            if (index === 0)
            {
                h.unchanged(0, h.dispatch);
                assert.equal(owner.hold(target, 0, ...span(output, 40)), 0);
                h.refused(8);
                assert.equal(owner.done(words(output, 8)[7]), 0);
            }
            h.commit();
        }
        h.ack();
        assert.deepEqual(bytes(list, length), sealed);
        for (const [i, id] of ids.entries())
        {
            assert.deepEqual(bytes(pool + 64 * i, 64), h.held[i]);
            assert.equal(owner.minLod(id), js.GetResourceMinLOD(resources[i]));
        }
    }
    assert.equal(a.object_ref(w, number, 2), made.list.release());
    assert.equal(a.object_ref(w, ctx, 2), d.release());
    for (const [i, id] of ids.entries())
    {
        assert.equal(a.object_ref(w, id, 2), resources[i].release());
        assert.equal(owner.revision(id), 0);
    }
    assert.equal(owner.held(3, 0), 0);
    assert.equal(owner.held(3, 1), 0);
}

/** @param {Side} h */
function refusals(h){
    const { owner, k, r, a, w, pool, batch, request, output, write, words, unchanged } = h;
    const id = h.make(1, [16, 0, 1, 0, 0, 0], 0);
    const values = [0x11223344, 0xfedcba98, 3, 4];
    h.command(16, [id, 0, 16, 16, 0, 16, 0, 0, 0, 0, 0, 0, ...values]);
    const number = words(batch, 2)[1];
    unchanged(3, ()=>a.resource_call(w, number, 0, 0, ...span(request, 39)));
    const original = h.extract();
    assert.deepEqual(original, [16, id, 1, 0, 0, ...span(batch + 80, 64), 0, id]);
    unchanged(-2, ()=>k.reference(r, r, 6));
    unchanged(-2, ()=>k.reference(r, pool / 4, 6));
    unchanged(-2, ()=>k.reference(r, ALL, 6));
    for (const [index, value, result] of [[0, 13, -1], [1, id + 1, ARG], [2, 0, -4],
        [4, 9, ARG], [6, ALL, -2], [7, 47, 6], [7, 63, 6], [7, 65, -2],
        [8, 1, -2], [9, 0, -4], [14, 1, -2], [15, 1, -2]])
    {
        write([value], request + index * 4);
        h.refused(result);
        write([0], request + index * 4);
        write(original, request);
    }
    write([2], request + 40);
    unchanged(-2, h.dispatch);
    for (const at of [r * 4, pool, request - 4, request + 60])
    {
        write(span(at, 64), request + 20);
        h.refused(-2);
    }
    write(original, request);
    const bad = h.bytes(r * 4 + 159, 1);
    bad[0] ^= 1;
    h.refused(-3);
    bad[0] ^= 1;
    assert.equal(owner.beginReadback(id, 0), 0);
    h.refused(7);
    assert.equal(owner.cancelReadback(id, owner.pending(id)), 0);
    assert.equal(owner.hold(id, 0, ...span(output, 40)), 0);
    const loan = words(output, 10);
    h.refused(8);
    assert.equal(owner.done(loan[7]), 0);
    h.commit();
    assert.deepEqual(words(pool, 4), values);
    assert.equal(k.next_upload(r, id), 1);
    h.ack();
    unchanged(17, ()=>k.gpu_written(r, id, 0, 2));
    unchanged(-4, ()=>k.uploaded(r, id, 0, 1));
    assert.equal(owner.hold(id, 0, ...span(output, 40)), 0);
    assert.equal(k.uploaded(r, id, 0, 2), 0);
    unchanged(-4, ()=>k.uploaded(r, id, 0, 2));
    unchanged(8, ()=>k.gpu_written(r, id, 0, 2));
    assert.equal(owner.done(words(output, 8)[7]), 0);
    assert.equal(k.gpu_written(r, id, 0, 2), 0);
    const ticket = owner.pending(id);
    assert.ok(ticket > 0);
    assert.equal(owner.revision(id), 3);
    const dst = h.make(1, [16, 3, 0, 0x20000, 0, 0], 64);
    const copy = write([dst, id]);
    unchanged(7, ()=>a.command(w, 0, 14, ...copy, ...span(batch, 256), 0, 0));
    unchanged(7, ()=>owner.copyResource(dst, id));
    unchanged(7, ()=>owner.cancelReadback(id, ticket));
    const reply = [7, 8, 9, 10];
    write(reply, h.reply);
    const deliver = (n = 16)=>
        owner.readback(id, 0, 0, 0, 0, ...span(h.reply, n), 16, 16, ticket);
    unchanged(6, ()=>deliver(15));
    assert.equal(deliver(), 0);
    unchanged(-4, deliver);
    assert.equal(owner.revision(id), 3);
    assert.equal(k.next_upload(r, id), 0);
    h.command(14, [dst, id]);
    h.extract();
    write([2], request + 16);
    h.refused(-4);
    h.extract();
    assert.equal(owner.map(dst, 0, 1, 0, ...span(output, 16)), 0);
    h.refused(9);
    assert.equal(owner.unmap(dst, 0), 0);
    h.drop(id);
    h.drop(dst);
    assert.equal(owner.children(), 0);
    h.commit();
    assert.deepEqual(words(pool + 64, 4), reply);
    assert.equal(k.next_upload(r, dst), 0);
    assert.equal(owner.held(0, 1), 16);
    assert.equal(owner.held(2, 1), 16);
    h.ack();
    assert.equal(owner.held(0, 1), 0);
    assert.equal(owner.held(2, 1), 0);
    h.refused(-4);
}

/** @param {Side} h */
function uploads(h){
    const { owner, r, k, reply, pool, bytes, words, write, unchanged } = h;
    const desc = write([4, 4, 3, 1, 61, 1, 0, 0, 40, 0, 1]);
    bytes(reply, 16).fill(0xc4);
    const init = write([...span(reply, 16), 4, 16], h.output);
    assert.equal(owner.create(3, ...desc, 0, 21, ...init, 1), 0);
    const id = owner.lastId();
    assert.equal(k.next_upload(r, id), 1);
    assert.equal(owner.update(id, 2, 0, 0, 0, ...span(reply, 1), 1, 1), 0);
    unchanged(-4, ()=>k.uploaded(r, id, 0, 1));
    for (let i = 0; i < 3; i++)
    {
        assert.equal(k.next_upload(r, id), i + 1);
        assert.equal(k.uploaded(r, id, i, 2), 0);
    }
    assert.equal(k.next_upload(r, id), 0);
    unchanged(ARG, ()=>k.gpu_written(r, id, 3, 2));
    unchanged(-4, ()=>k.gpu_written(r, id, 1, 1));
    assert.equal(k.gpu_written(r, id, 1, 2), 0);
    const ticket = owner.pending(id);
    unchanged(-4, ()=>k.gpu_written(r, id, 1, 2));
    unchanged(7, ()=>owner.hold(id, 0, ...span(h.output, 40)));
    const box = write([0, 0, 0, 2, 2, 1]);
    unchanged(ARG, ()=>owner.readback(id, 1, ...box, ...span(reply, 4), 2, 4, ticket));
    bytes(reply, 5).set([1, 2, 0xbc, 3, 4]);
    const supply = (n = 5, rev = 3)=>owner.copyFromGpu(id, 1, 0, 0, 0, id, 1, 0, 0, 0,
        ticket, rev, ...span(reply, n), 3);
    unchanged(-4, ()=>supply(5, 2));
    unchanged(6, ()=>supply(4));
    assert.equal(supply(), 0);
    unchanged(-4, supply);
    assert.equal(owner.revision(id), 3);
    assert.equal(k.next_upload(r, id), 0);
    assert.deepEqual(words(pool, 5), [0xc4c4c4c4, 0xc4c4c4c4, 0xc4c4c4c4, 0xc4c4c4c4,
        0x04030201]);
    assert.equal(bytes(pool + 20, 1)[0], 0xc4);
    assert.equal(k.gpu_written(r, id, 0, 3), 0);
    const final = owner.pending(id);
    h.drop(id);
    assert.equal(owner.held(8, 1), 21);
    assert.equal(owner.cancelReadback(id, final), 0);
    assert.equal(owner.held(8, 1), 0);
    unchanged(-4, ()=>owner.cancelReadback(id, final));
}

/** @param {Side} h @param {number} dst @param {number} ms @param {number} version */
function resolveReply(h, dst, ms, version){
    const { owner, pool, reply, request, words, write, bytes, batch, output } = h;
    const descriptor = h.extract();
    assert.deepEqual(descriptor, [19, dst, version, ms, 1, ...span(batch + 80, 20), 0, dst]);
    assert.deepEqual(words(batch + 80, 5), [dst, 0, ms, 0, 29]);
    const sealed = bytes(batch, words(batch, 3)[2]).slice();
    h.refused(10);
    assert.equal(owner.pending(dst), 0);
    for (const at of [pool, request + 4, descriptor[5] + HIGH * descriptor[6]])
    {
        write(span(at, 36), request + 44);
        h.refused(-2);
    }
    const pixels = Array.from({ length: 8 }, (_, i)=>i + 1 + (version - 1) * 8);
    write([...pixels.slice(0, 4), ALL, ...pixels.slice(4)], reply);
    write([...span(reply, 35), 20], request + 44);
    h.refused(6);
    write([...span(reply, 36), 15], request + 44);
    h.refused(-2);
    write([20], request + 56);
    h.commit();
    assert.deepEqual(words(pool + 128, 8), pixels);
    assert.deepEqual(bytes(batch, sealed.length), sealed);
    assert.equal(owner.revision(ms), 1);
    h.ack();
    const guard = bytes(output - 1, 38).fill(0xa6);
    /** @param {number} n */
    const read = n=>owner.readRows(dst, 0, 0, 0, 0, ...span(output, n), 20, 36);
    h.unchanged(4, ()=>read(35));
    assert.equal(read(36), 0);
    assert.deepEqual(words(output, 9),
        [...pixels.slice(0, 4), 0xa6a6a6a6, ...pixels.slice(4)]);
    assert.equal(guard[0], 0xa6);
    assert.equal(guard[37], 0xa6);
}

/** @param {Side} h */
function resolve(h){
    const { a, w, words, bytes, list, batch } = h;
    const ms = h.make(3, [4, 2, 1, 1, 27, 4, 0, 0, 40, 0, 0], 0);
    const dst = h.make(3, [4, 2, 1, 1, 29, 1, 0, 0, 40, 0, 0], 128);
    const args = [dst, 0, ms, 0, 29];
    h.command(19, args);
    resolveReply(h, dst, ms, 1);
    assert.equal(a.create_context(w, 0), 0);
    const ctx = a.last_id(w) >>> 0;
    h.command(19, args, ctx);
    const size = a.required(w, ctx, 0, 0, 0);
    assert.equal(a.finish(w, ctx, 0, ...span(list, size)), 0);
    const number = a.last_id(w) >>> 0;
    const kept = bytes(list, size).slice();
    assert.deepEqual(words(list + 80, 5), args);
    const n = a.required(w, 0, 24, number, 0);
    /** @param {number} room */
    const execute = room=>a.execute(w, 0, number, 0, ...span(batch, room), 0, 0);
    h.unchanged(3, ()=>execute(n - 1));
    assert.equal(execute(n), 0);
    resolveReply(h, dst, ms, 2);
    assert.deepEqual(bytes(list, size), kept);
    h.drop(number);
    h.drop(ctx);
    h.drop(ms);
    h.drop(dst);
}

/** @param {Side} h */
function images(h){
    const { owner, js, pool, reply, request, write, bytes, k, r } = h;
    const image = h.make(3, [4, 4, 3, 1, 61, 1, 0, 0, 40, 0, 1], 0);
    const srv = h.view(image, 8, [61, 4, 0, ALL, 0, 0]);
    h.command(18, [srv]);
    h.extract();
    h.refused(11);
    bytes(reply, 5).set([9, 8, 7, 6, 5]);
    write(span(reply, 4), request + 44);
    h.refused(6);
    write(span(reply, 5), request + 44);
    h.commit();
    assert.deepEqual(bytes(pool + 16, 5), bytes(reply, 5));
    assert.equal(k.next_upload(r, image), 2);
    h.unchanged(-4, ()=>k.uploaded(r, image, 2, 2));
    assert.equal(k.uploaded(r, image, 1, 2), 0);
    assert.equal(k.uploaded(r, image, 2, 2), 0);
    h.ack();
    h.drop(srv);
    h.drop(image);

    h.held.length = 0;
    /** @type {{resource?: Resource}} */
    const made = {};
    const desc = { Width: 4, Height: 4, MipLevels: 3, ArraySize: 1, Format: 27,
        SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags: 168,
        CPUAccessFlags: 0, MiscFlags: 1 };
    assert.equal(js.CreateTexture2D(desc, null, made), 0);
    assert.ok(made.resource);
    const color = h.make(3, [4, 4, 3, 1, 27, 1, 0, 0, 168, 0, 1], 0);
    /** @type {{view?: View}} */
    const seen = {};
    assert.equal(js.CreateUnorderedAccessView(made.resource,
        { Format: 28, ViewDimension: 4, MipSlice: 0 }, seen), 0);
    assert.ok(seen.view);
    const uav = h.view(color, 128, [28, 4, 0, 0, 0]);
    for (const op of [10, 11])
    {
        const values = op === 10 ? [31, 99, 210, 253] : [1, 0.25, 0.5, 0.75];
        const float = op === 11;
        const method = float ? 'ClearUnorderedAccessViewFloat' : 'ClearUnorderedAccessViewUint';
        assert.equal(js[method](seen.view, values), undefined);
        const data = float ? new Uint32Array(Float32Array.from(values).buffer) : values;
        h.command(op, [uav, ...data]);
        h.extract();
        h.commit();
        h.ack();
        assert.equal(h.held.length, 1);
        assert.deepEqual(bytes(pool, 84), h.held[0]);
    }
    assert.equal(owner.reference(uav, 2), seen.view.release());
    /** @type {{view?: View}} */
    const mip = {};
    assert.equal(js.CreateShaderResourceView(made.resource,
        { Format: 28, ViewDimension: 4, MostDetailedMip: 0, MipLevels: ALL }, mip), 0);
    assert.ok(mip.view);
    const chain = h.view(color, 8, [28, 4, 0, ALL, 0, 0]);
    assert.equal(js.GenerateMips(mip.view), undefined);
    h.command(18, [chain]);
    h.extract();
    h.commit();
    h.ack();
    assert.deepEqual(bytes(pool, 84), h.held[0]);
    assert.equal(owner.reference(chain, 2), mip.view.release());
    assert.equal(owner.reference(color, 2), made.resource.release());
}

/** @param {Side} h @param {number} id @param {View} view */
function recorded(h, id, view){
    const { a, w, owner, write, request, batch, list } = h;
    /** @type {{ context?: Deferred, list?: Child }} */
    const made = {};
    assert.equal(a.create_context(w, 0), h.js.CreateDeferredContext(0, made));
    const ctx = a.last_id(w) >>> 0;
    assert.ok(made.context);
    made.context.CSSetUnorderedAccessViews(0, [view, view], [17, 91]);
    const src = write([id, 17, id, 91]);
    assert.equal(a.set_slots(w, ctx, 37, 0, 2, 0, ...src, 0, 0, 0), 0);
    for (const step of [0, 1])
    {
        assert.equal(h.extract(ALL, step, ctx)[8], step ? 91 : 17);
        h.commit();
        h.unchanged(-4, ()=>a.resource_call(w, ctx, ALL, step, ...span(request, 64)));
    }
    assert.equal(owner.hiddenCount(id), view.hiddenCount);
    const size = a.required(w, ctx, 0, 0, 0);
    assert.equal(a.finish(w, ctx, 0, ...span(list, size)),
        made.context.FinishCommandList(false, made));
    assert.ok(made.list);
    const number = a.last_id(w) >>> 0;
    const n = a.required(w, 0, 24, number, 0);
    assert.equal(a.execute(w, 0, number, 0, ...span(batch, n), 0, 0), 0);
    h.immediate.ExecuteCommandList(made.list, false);
    for (const step of [0, 1])
    {
        assert.equal(h.extract(0, step)[8], step ? 91 : 17);
        h.commit();
        assert.equal(owner.hiddenCount(id), step ? 91 : 17);
    }
    assert.equal(owner.hiddenCount(id), view.hiddenCount);
    h.ack();
    assert.equal(a.object_ref(w, number, 2), made.list.release());
    assert.equal(a.object_ref(w, ctx, 2), made.context.release());
}

/** @param {Side} h */
function counters(h){
    const { a, w, owner, js, write, request, batch, output, pool, reply, bytes } = h;
    const id = h.make(1, [64, 0, 136, 0, 64, 4], 0);
    const dst = h.make(1, [6, 3, 0, 0x20000, 0, 0], 128);
    const buffer = { ByteWidth: 64, Usage: 0, BindFlags: 136, CPUAccessFlags: 0,
        MiscFlags: 0, MiscFlags11: 64, StructureByteStride: 4 };
    /** @type {{resource?: Resource}} */
    const made = {};
    assert.equal(js.CreateBuffer(buffer, null, made), 0);
    assert.ok(made.resource);
    for (const flags of [2, 4])
    {
        const view = h.view(id, 128, [0, 1, 0, 16, flags]);
        /** @type {{view?: View}} */
        const seen = {};
        assert.equal(js.CreateUnorderedAccessView(made.resource, { Format: 0,
            ViewDimension: 1, FirstElement: 0, NumElements: 16, Flags: flags }, seen), 0);
        assert.ok(seen.view);
        recorded(h, view, seen.view);
        for (const count of [0xfedcba98, ALL, 0x1234])
        {
            h.immediate.CSSetUnorderedAccessViews(0, [seen.view], [count]);
            const n = a.required(w, 0, 137, 1, 0);
            assert.equal(a.set_slots(w, 0, 37, 0, 1, 0, ...write([view, count]),
                ...span(batch, n)), 0);
            if (count === ALL)
            {
                const b = h.words(batch, 2)[1];
                h.unchanged(5, ()=>a.resource_call(w, b, 0, 0, ...span(request, 64)));
            }
            else
            {
                const row = h.extract();
                assert.deepEqual(row.slice(8), [count, id]);
                assert.equal(row[0], 25);
                write([count + 1], request + 32);
                h.refused(ARG);
                h.extract();
                h.commit();
            }
            h.ack();
            assert.equal(owner.hiddenCount(view), seen.view.hiddenCount);
            assert.equal(owner.counter(view), Number(seen.view.counterSet));
        }
        h.command(20, [dst, 4, view]);
        h.extract();
        h.commit();
        h.ack();
        assert.deepEqual([...bytes(pool + 132, 2)], [0x34, 0x12]);
        const code = assemble({ kind: 5, instructions: [ret()], major: 5 });
        bytes(h.input, code.length).set(code);
        assert.equal(a.create_shader(w, 5, 0, ...span(h.input, code.length),
            ...span(output, code.length)), 0);
        const shader = a.last_id(w) >>> 0;
        assert.equal(a.set_slots(w, 0, 20, 0, 1, 0, ...write([shader]), 0, 0, 0), 0);
        h.command(4, [1, 1, 1]);
        assert.equal(h.extract()[0], 26);
        h.commit();
        assert.equal(owner.counter(view), 2);
        h.ack();
        h.command(20, [dst, 4, view]);
        h.extract();
        h.refused(13);
        bytes(reply, 2).set([0xaa, 0xcc]);
        write(span(reply, 1), request + 44);
        h.refused(6);
        write(span(reply, 2), request + 44);
        h.commit();
        assert.deepEqual([...bytes(pool + 132, 2)], [0xaa, 0xcc]);
        assert.equal(owner.hiddenCount(view), seen.view.hiddenCount);
        h.ack();
        h.command(23, []);
        h.immediate.ClearState();
        h.drop(shader);
        assert.equal(owner.reference(view, 2), seen.view.release());
    }
    h.drop(dst);
    assert.equal(owner.reference(id, 2), made.resource.release());
}

/** @param {Side} h */
function views(h){
    const { owner, js, immediate, a, w, k, r, batch, output, write, words } = h;
    /** @type {{ resource?: Resource, view?: View }} */
    const out = {};
    for (const f of [19, 44])
    {
        const desc = { Width: 4, Height: 4, MipLevels: 1, ArraySize: 1, Format: f,
            SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags: 72,
            CPUAccessFlags: 0, MiscFlags: 0 };
        assert.equal(js.CreateTexture2D(desc, null, out), 0);
        assert.ok(out.resource);
        const parent = h.make(3, [4, 4, 1, 1, f, 1, 0, 0, 72, 0, 0], 0);
        /** @type {number[]} */
        const ids = [];
        /** @type {View[]} */
        const inputs = [];
        for (const format of [f + 2, f + 3])
        {
            const srv = { Format: format, ViewDimension: 4, MostDetailedMip: 0, MipLevels: 1 };
            assert.equal(js.CreateShaderResourceView(out.resource, srv, out), 0);
            assert.ok(out.view);
            inputs.push(out.view);
            ids.push(h.view(parent, 8, [format, 4, 0, 1, 0, 0]));
        }
        assert.deepEqual(ids.map(id=>k.view_access(r, id, 0, 0)), [1, 2]);
        for (let flags = 0; flags <= 3; flags++)
        {
            const descView = { Format: f + 1, ViewDimension: 3, Flags: flags, MipSlice: 0 };
            assert.equal(js.CreateDepthStencilView(out.resource, descView, out), 0);
            assert.ok(out.view);
            const dsv = h.view(parent, 64, [f + 1, 3, flags, 0, 0, 0]);
            const mask = k.view_access(r, dsv, 0, 0);
            assert.equal(mask, 15 ^ (flags << 2));
            immediate.PSSetShaderResources(0, inputs);
            assert.equal(a.set_slots(w, 0, 10, 0, 2, ALL, ...write(ids), 0, 0, 0), 0);
            immediate.OMSetRenderTargets([], out.view);
            const n = a.required(w, 0, 135, 0, ALL);
            assert.equal(a.set_slots(w, 0, 35, 0, 0, ALL, ...write([dsv]),
                ...span(batch, n)), 0);
            h.ack();
            /** @type {{views?: (View | null)[]}} */
            const actual = {};
            immediate.PSGetShaderResources(0, 2, actual);
            assert.ok(actual.views);
            assert.equal(a.read_slots(w, 0, 10, 0, 2, 0, ...span(output, 8)), 0);
            for (const [i, id] of words(output, 2).entries())
            {
                /** @type {View | null | undefined} */
                const seen = actual.views[i];
                assert.equal(id, seen ? ids[i] : 0);
                assert.equal(id, mask & (4 << i) ? 0 : ids[i]);
                if (seen)
                {
                    assert.equal(seen, inputs[i]);
                    assert.equal(a.object_ref(w, id, 2), seen.release());
                }
            }
            immediate.ClearState();
            h.command(23, []);
            assert.equal(owner.reference(dsv, 2), out.view.release());
        }
        for (const [i, id] of ids.entries())
        {
            assert.equal(owner.reference(id, 2), inputs[i].release());
        }
        assert.equal(owner.reference(parent, 2), out.resource.release());
    }
    const desc = { Width: 4, Height: 4, MipLevels: 2, ArraySize: 13, Format: 27,
        SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags: 8,
        CPUAccessFlags: 0, MiscFlags: 4 };
    assert.equal(js.CreateTexture2D(desc, null, out), 0);
    assert.ok(out.resource);
    const cube = h.make(3, [4, 4, 2, 13, 27, 1, 0, 0, 8, 0, 4], 0);
    const srv = { Format: 29, ViewDimension: 10, MostDetailedMip: 1, MipLevels: ALL,
        First2DArrayFace: 1, NumCubes: ALL };
    assert.equal(js.CreateShaderResourceView(out.resource, srv, out), 0);
    assert.ok(out.view?.range);
    const { mip, levels, first, count } = out.view.range;
    const view = h.view(cube, 8, [29, 10, 1, ALL, 1, ALL]);
    assert.equal(owner.describe(view, 2, 0, ...span(output, owner.rangeBytes)), 0);
    assert.deepEqual(words(output, 6).slice(2), [mip, levels, first, count]);
    for (let i = 0; i < 26; i++)
    {
        assert.equal(k.view_access(r, view, i, 0), i >= 3 ? i % 2 : 0);
    }
    h.unchanged(ARG, ()=>k.view_access(r, view, 26, 0));
    h.unchanged(ARG, ()=>k.view_access(r, view, 3, 1));
    const bad = write([29, 10, 1, ALL, 8, ALL]);
    const hr = js.CreateShaderResourceView(out.resource, { ...srv, First2DArrayFace: 8 }, {});
    assert.equal(hr | 0, ARG);
    h.unchanged(hr | 0, ()=>owner.view(cube, 8, ...bad));
    assert.equal(owner.reference(view, 2), out.view.release());
    assert.equal(owner.reference(cube, 2), out.resource.release());
}

/** @param {Side} h */
function conversion(h){
    const { k, r, owner, pool, output, bytes, words } = h;
    const blocks = createBlocks(h.run);
    try
    {
        const id = h.make(3, [8, 8, 2, 1, 70, 1, 0, 0, 8, 0, 0], 0);
        const data = [0x001ff800, 0xe4e4e4e4];
        h.command(16, [id, 1, 8, 8, 0, 8, 0, 0, 0, 0, 0, 0, ...data]);
        h.extract();
        h.commit();
        h.ack();
        assert.equal(k.next_upload(r, id), 2);
        assert.equal(owner.describe(id, 1, 1, ...span(output, owner.layoutBytes)), 0);
        const format = words(output, 18)[17];
        assert.equal(format, 71);
        assert.equal(owner.hold(id, 1, ...span(output, 40)), 0);
        const [lo, hi, size, pitch, , , revision, ticket] = words(output, 10);
        assert.deepEqual([lo, hi, size], span(pool + 32, 8));
        const convert = (n = 64)=>blocks.convert(format, 0, 4, 4, lo, hi, size, pitch,
            ...span(h.reply, n), 16);
        h.unchanged(2, ()=>convert(63));
        assert.equal(convert(), 0);
        assert.deepEqual(bytes(h.reply, 64),
            convertTexels('bc1', new Uint8Array(Uint32Array.from(data).buffer), 4, 4));
        assert.equal(k.uploaded(r, id, 1, revision), 0);
        h.drop(id);
        assert.equal(owner.held(6, 1), 40);
        assert.equal(owner.done(ticket), 0);
        assert.equal(owner.held(6, 1), 0);
        h.unchanged(-4, ()=>owner.done(ticket));
    }
    finally
    {
        blocks.release();
    }
}

for (const wide of [false, true])
{
    test(`D3D11 device resource actions on Cellar memory${wide ? 64 : 32}`, async()=>{
        assert.equal(SOURCE_SHA256, sourceDigest(PARTS.resources));
        assert.equal(DEVICE, sourceDigest({ source: 'layers/graphics/d3d10/device-rust/lib.rs',
            target: 'layers/graphics/d3d10/device-rust/device.bytes.js', name: 'DEVICE10' }));
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 } });
        try
        {
            assert.equal(run.address, wide ? 'i64' : 'i32');
            let base = run.place(ROOM, { name: 'actres' });
            if (wide)
            {
                const far = run.place(HIGH - 65536, { reaching: true });
                run.reach(far, HIGH - far - ROOM, HIGH - far + ROOM);
                base = HIGH - 104;
            }
            for (const size of wide ? [4, 8] : [4])
            {
                const h = setup(run, base, size);
                refusals(h);
                uploads(h);
                resolve(h);
                images(h);
                counters(h);
                views(h);
                conversion(h);
                for (let seed = 1; seed <= 8; seed++)
                {
                    replay(h, seed);
                    assert.equal(h.owner.children(), 0);
                }
                h.engine.release();
                h.owner.dispose();
                assert.equal(h.immediate.release(), 0);
                assert.equal(h.js.release(), 0);
            }
        }
        finally
        {
            run.close();
        }
    });
}
