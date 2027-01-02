/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import '../../../../../scripts/guest-code/loaded.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bufferReaching, createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { readCompiledEffect } from '../effect-binary.js';
import { readPreshader } from '../preshader.js';
import { EFFECT9_32, EFFECT9_64, SOURCE_SHA256 } from './effect.bytes.js';
import { bits, expression, fixture } from './effect.fixture.js';
import { createEffects, placeEffects } from './effect.js';
import { processAt } from '../../../graphics/seam/wide.fixture.js';
import { reference } from './reference.fixture.js';

const HIGH = 2 ** 32;
const ROOM = 65536;
const CALL = 0x8876086c | 0;
const INVALID = 0x88760b59 | 0;
/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */
/** @typedef {ReturnType<typeof harness>} Harness */
/** @typedef {Awaited<ReturnType<typeof open>>} Side */
/** @typedef {{ id: number, handle: number }} Handle */
/** @param {number} p @returns {[number, number]} */
const split = p=>[p >>> 0, Math.floor(p / HIGH)];
/** @param {number} p @param {number} n @returns {[number, number, number]} */
const span = (p, n)=>[...split(p), n];

test('effect9 uses the registered source and imports only run memory and placement', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.effect9));
    for (const data of [EFFECT9_32, EFFECT9_64])
    {
        const module = new WebAssembly.Module(/** @type {BufferSource} */ (data));
        assert.deepEqual(WebAssembly.Module.imports(module).map(x=>x.name).sort(),
            ['__memory_base', '__table_base', 'memory']);
    }
});

/** @param {Run} run @param {4 | 8} width @param {number} base @param {number} low */
function harness(run, width, base, low){
    const api = createEffects(run);
    const js = reference(width, processAt);
    const { word: w, bytes: size } = placeEffects(run, api, width, 192 << 10);
    const input = base;
    const out = base + 16384;
    const pointers = width === 4 ? low + 8192 : base + 32768;
    /** @param {number} p @param {number} n */
    const bytes = (p, n)=>new Uint8Array(bufferReaching(run.memory, p + n), p, n);
    /** @param {number} p @param {number} n */
    const words = (p, n)=>{
        const view = new DataView(bufferReaching(run.memory, p + n * 4), p, n * 4);
        return Array.from({ length: n }, (_, i)=>view.getUint32(i * 4, true));
    };
    /** @param {number} p @param {number[]} data */
    function write(p, data){
        bytes(p, data.length * 4).set(new Uint8Array(Uint32Array.from(data).buffer));
    }
    /** @param {number} p */
    function ptr(p){
        const [lo, hi = 0] = words(p, width / 4);
        return hi * HIGH + lo;
    }
    /** @param {number} p */
    function text(p){
        const data = bytes(p, 64);
        const end = data.indexOf(0);
        assert.ok(end >= 0);
        return String.fromCharCode(...data.subarray(0, end));
    }
    const views = [bytes(w * 4, size), bytes(base, ROOM), bytes(low, ROOM)];
    /** @param {number} code @param {() => number} call */
    function refused(code, call){
        const before = views.map(v=>v.slice());
        for (let i = 0; i < 2; i++)
        {
            assert.equal(call(), code);
            views.forEach((v, j)=>assert.deepEqual(v, before[j]));
        }
    }
    return { api, w, width, js, bytes, words, write, ptr, text, views, refused, input, out,
        pointers, low };
}

/** @param {Harness} h @param {number} seed @param {number} pool @param {number} shared
 * @param {number} [flags] */
async function open(h, seed, pool, shared, flags = 0){
    const { api, js, w, input, out, refused, bytes, words } = h;
    const { data, vs, target, groups } = fixture(seed);
    const n = data.length;
    const { model, messages } = readCompiledEffect(data, h.width);
    assert.ok(model, messages);
    const call = await js.open(data, shared, flags);
    const source = bytes(input, n);
    source.set(data);
    /** @param {number} length @param {number} [asked] @param {number} [measure] */
    const start = (length, asked = n, measure = 0)=>api.open(w, pool, flags, ...split(js.device),
        ...span(input, length), asked, measure);
    refused(2, ()=>start(n - 1));
    refused(-2, ()=>api.open(w, pool, 0, ...split(js.device), ...span(w * 4, n), n, 0));
    refused(INVALID, ()=>start(n - 4, n - 4));
    for (const offset of [0, 4, target + 4, groups + 8])
    {
        h.write(input + offset, [0xffffffff]);
        assert.equal(readCompiledEffect(source, h.width).model, null);
        refused(INVALID, ()=>start(n));
        source.set(data);
    }
    const required = start(n, n, 1);
    assert.ok(required > 64);
    const e = start(n);
    assert.ok(e > 4);
    source.fill(0xbb);
    refused(CALL, ()=>api.close(w));
    const shader = api.shader(w, e, 0, 0, 0, 0, 0);
    assert.ok(shader > 0);
    refused(3, ()=>api.shader(w, e, shader, 1, ...span(out, 15)));
    assert.equal(api.shader(w, e, shader, 1, ...span(out, 16)), 0);
    const [slot, lo, hi, length] = words(out, 4);
    assert.equal(slot, 91);
    assert.equal(length, vs.length * 4);
    assert.deepEqual(words(lo + hi * HIGH, vs.length), vs);
    /** @param {number} role @param {number | string} key @param {number} [parent]
     * @param {number} [mode] */
    function find(role, key, parent = 0, mode = 1){
        if (typeof key === 'number')
        {
            return api.lookup(w, e, parent, role, 0, key, 0, 0, 0);
        }
        const name = input + 12288;
        bytes(name, key.length).set(Array.from(key, ch=>ch.charCodeAt(0)));
        return api.lookup(w, e, parent, role, mode, 0, ...span(name, key.length));
    }
    const tech = find(5, 'Main');
    assert.equal(api.control(w, e, 6, tech, 0), 0x80004005 | 0);
    assert.equal(api.shader(w, e, shader, 2, ...split(js.shader), 0), 0);
    const valid = await call('ValidateTechnique', js.string('Main'));
    assert.equal(api.control(w, e, 6, tech, 0), valid);
    assert.equal(api.control(w, e, 4, 0, 0), tech);
    assert.equal(api.control(w, e, 7, 0, 0), tech);
    assert.equal(api.control(w, e, 7, tech, 0), find(5, 1));
    assert.equal(api.control(w, e, 7, find(5, 1), 0), 0);
    assert.equal(api.control(w, e, 5, find(2, 0), 0), CALL);
    /** @param {string} name */
    async function parameter(name){
        const id = find(2, name);
        const handle = await call('GetParameterByName', 0, js.string(name));
        assert.ok(id && handle, name);
        assert.equal(find(2, name, 0, 3), flags & (1 << 17) ? 0 : id);
        return { id, handle };
    }
    return { e, call, model, find, parameter, tech };
}

/** @param {Harness} h @param {Side} side */
async function reflection(h, side){
    const { js, width, refused, api, w, out, words, ptr, text } = h;
    const { e, call, find, parameter, tech, model } = side;
    const { guest } = js;
    const j = js.out;
    const names = model.parameters.map(p=>p.name);
    const main = await call('GetTechnique', 0);
    assert.equal(main, await call('guestTechnique', 0));
    assert.equal(main, await call('GetCurrentTechnique'));
    assert.equal(find(2, 'diffuse', 0, 2), find(2, 0));
    assert.equal(find(2, 'groups[2].key'), 0);
    assert.equal(find(2, 'groups[1].key'), find(2, 0, find(3, 1, find(2, 'groups'))));
    assert.equal(find(2, 'tint@Name'), find(4, 'Name', find(2, 0)));
    assert.equal(find(6, 'First', tech), find(6, 0, tech));
    assert.equal(find(4, 'Name', find(6, 0, tech)), find(4, 0, find(6, 0, tech)));
    assert.equal(api.describe(w, e, e, 1, ...span(out, 32)), await call('GetDesc', j));
    assert.equal(text(ptr(out)), guest.cstr(guest.ptr(j), 64));
    assert.deepEqual(words(out + width, 3), [10, 2, 0]);
    const size = width * 2 + 36;
    for (const name of [...names, 'groups[1].label', 'groups[0].key', 'mat[1]', 'tint@Name'])
    {
        const { id, handle } = await parameter(name);
        assert.equal(id, find(2, name));
        assert.equal(api.control(w, e, 8, id, tech), await call('IsParameterUsed', handle, main));
        refused(3, ()=>api.describe(w, e, id, 2, ...span(out, size - 1)));
        assert.equal(api.describe(w, e, id, 2, ...span(out, size)),
            await call('GetParameterDesc', handle, j));
        assert.equal(text(ptr(out)), guest.cstr(guest.ptr(j), 64));
        const semantic = ptr(out + width);
        assert.equal(semantic && text(semantic), guest.ptr(j + width)
            && guest.cstr(guest.ptr(j + width), 64));
        assert.deepEqual(h.bytes(out + 2 * width, 36).slice(),
            guest.snapshot(j + 2 * width, 36), name);
    }
    const pass = await call('GetPass', main, 0);
    for (const [id, role, fn, handle] of /** @type {const} */ ([
        [tech, 5, 'GetTechniqueDesc', main], [find(6, 0, tech), 6, 'GetPassDesc', pass],
    ]))
    {
        h.bytes(out, 32).fill(0xdd);
        guest.fill(j, 0xdd, 32);
        assert.equal(api.describe(w, e, id, role, ...span(out, 32)), await call(fn, handle, j));
        assert.equal(text(ptr(out)), guest.cstr(guest.ptr(j), 64));
        const n = role === 6 ? width : 8;
        assert.deepEqual(h.bytes(out + width, n).slice(), guest.snapshot(j + width, n));
        if (role === 6)
        {
            assert.equal(words(ptr(out + width * 2), 1)[0], guest.u32(guest.ptr(j + width * 2)));
            assert.equal(ptr(out + width * 3), 0);
        }
    }
}


/** @param {Harness} h @param {Side} side */
async function transfers(h, side){
    const { api, w, width, input, out, pointers, bytes, words, write, js, refused } = h;
    const { e, call, parameter, find } = side;
    const { guest } = js;
    const arg = js.process.allocateFar(512);
    const got = js.out;
    /** @param {string} name @param {number} format @param {string} method
     * @param {number[]} values @param {number} [count] */
    async function roundtrip(name, format, method, values, count = 1){
        const { id, handle } = await parameter(name);
        const size = values.length * 4;
        write(input, values);
        guest.set32s(arg, values);
        const direct = format >= 1 && format <= 3;
        const extra = method.endsWith('Array') || method === 'Value' ? [count] : [];
        const status = await call('Set' + method, handle, direct ? values[0] : arg, ...extra);
        /** @param {number} n */
        const set = n=>api.values(w, e, id, 1, format, 0, count, ...span(input, n));
        if (status === 0)
        {
            refused(2, ()=>set(size - 1));
        }
        assert.equal(set(size), status | 0);
        bytes(out, 160).fill(0xcd);
        guest.fill(got, 0xcd, 160);
        const result = await call('Get' + method, handle, got, ...extra);
        /** @param {number} n */
        const get = n=>api.values(w, e, id, 0, format, 0, count, ...span(out, n));
        if (result === 0)
        {
            refused(3, ()=>get(size - 1));
        }
        assert.equal(get(size), result | 0);
        assert.deepEqual(bytes(out, 160).slice(), guest.snapshot(got, 160), method);
    }
    await roundtrip('flag', 1, 'Bool', [0xfffffffe]);
    await roundtrip('flag', 0, 'Value', [0x80000000], 4);
    await roundtrip('mode', 3, 'Float', [bits(-7.875)]);
    await roundtrip('gain', 2, 'Int', [0x80000000]);
    await roundtrip('tint', 2, 'Int', [0x80405fbd]);
    await roundtrip('mode', 7, 'Vector', [bits(0.5), 0, bits(2), bits(1)]);
    await roundtrip('uv', 8, 'VectorArray', Array.from({ length: 12 }, (_, i)=>bits(i)), 3);
    await roundtrip('uv', 4, 'BoolArray', [0, 1, 7, 0xffffffff, 2, 0], 6);
    await roundtrip('uv', 5, 'IntArray', [1, 2, 0x80000000, 4], 4);
    await roundtrip('uv', 6, 'FloatArray', [bits(-0), 0x7fc00400, bits(0.5)], 3);
    await roundtrip('mat[1]', 9, 'Matrix', Array.from({ length: 16 }, (_, i)=>bits(6 - i)));
    await roundtrip('mat', 12, 'MatrixTransposeArray',
        Array.from({ length: 32 }, (_, i)=>bits(i + 0.125)), 2);
    await roundtrip('tint', 1, 'Bool', [1]);
    const mat = find(2, 'mat');
    const matrix = await parameter('mat');
    const data = Array.from({ length: 32 }, (_, i)=>bits(100 + i));
    const a = pointers + 32;
    const b = pointers + 96;
    write(pointers, [...split(a).slice(0, width / 4), ...split(b).slice(0, width / 4)]);
    write(a, data);
    guest.setPtr(arg, arg + 32);
    guest.setPtr(arg + width, arg + 96);
    guest.set32s(arg + 32, data);
    /** @param {number} set @param {number} n */
    const matrices = (set, n)=>api.values(w, e, mat, set, 14, 0, 2, ...span(pointers, n));
    refused(2, ()=>matrices(1, 159));
    assert.equal(matrices(1, 160),
        await call('SetMatrixTransposePointerArray', matrix.handle, arg, 2));
    bytes(a, 128).fill(0xdd);
    write(pointers + width, split(a + 4).slice(0, width / 4));
    refused(-2, ()=>matrices(0, 160));
    write(pointers + width, split(b).slice(0, width / 4));
    refused(3, ()=>matrices(0, 159));
    assert.equal(matrices(0, 160),
        await call('GetMatrixTransposePointerArray', matrix.handle, arg, 2));
    assert.deepEqual(bytes(a, 128).slice(), guest.snapshot(arg + 32, 128));
    write(input, [bits(-4), bits(8)]);
    guest.set32s(arg, [bits(-4), bits(8)]);
    assert.equal(api.values(w, e, mat, 1, 15, 4, 7, ...span(input, 7)),
        await call('SetRawValue', matrix.handle, arg, 4, 7));
    assert.equal(api.values(w, e, mat, 0, 0, 0, 48, ...span(out, 48)),
        await call('GetValue', matrix.handle, got, 48));
    assert.deepEqual(bytes(out, 48).slice(), guest.snapshot(got, 48));
    assert.equal(words(out, 2)[1], bits(-4));
    refused(CALL, ()=>api.values(w, e, mat, 1, 15, 3, 4, ...span(input, 4)));
    refused(CALL, ()=>api.values(w, e, mat, 0, 0, 0, 47, ...span(out, 48)));
    refused(CALL, ()=>api.values(w, e, mat + 1, 0, 0, 0, 48, ...span(out, 48)));
    refused(-2, ()=>api.values(w, e, mat, 0, 0, 0, 48, ...span(w * 4, 48)));
    refused(-2, ()=>api.values(w, e, mat, 1, 0, 0, 48, 0xfffffff0, 0xffffffff, 48));
    assert.equal(api.values(w, e, 0, 0, 8, 0, 0, 0, 0, 0),
        await call('GetVectorArray', 0, 0, 0));
    const sampler = await parameter('s');
    assert.equal(api.values(w, e, sampler.id, 0, 0, 0, 4, ...span(out, 4)),
        await call('GetValue', sampler.handle, got, 4) | 0);
}

/** @param {Harness} h @param {Side} side @param {Side} peer */
async function blocks(h, side, peer){
    const { api, js, w, input, out, bytes, ptr, text, refused, write, width } = h;
    const { e, call, parameter } = side;
    const named = await parameter('groups[1].label');
    const group = await parameter('groups[1]');
    const gain = await parameter('gain');
    const nested = await peer.parameter('groups[1].label');
    const { guest } = js;
    const arg = js.process.allocateFar(96);
    const size = 4 + width * 2;
    const at = h.pointers;
    write(at, [55, ...split(js.texture).slice(0, width / 4),
        ...split(at + 48).slice(0, width / 4)]);
    bytes(at + 48, 6).set([102, 105, 114, 115, 116, 0]);
    guest.set32(arg, 55);
    guest.setPtr(arg + 4, js.texture);
    guest.setPtr(arg + 4 + width, js.string('first'));
    assert.equal(api.block(w, e, 0, 0), await call('BeginParameterBlock'));
    refused(await call('BeginParameterBlock') | 0, ()=>api.block(w, e, 0, 0));
    refused(2, ()=>api.values(w, e, group.id, 1, 0, 0, size, ...span(at, 53)));
    assert.equal(api.values(w, e, group.id, 1, 0, 0, size, ...span(at, 54)),
        await call('SetValue', group.handle, arg, size));
    write(input, [bits(4)]);
    assert.equal(api.values(w, e, gain.id, 1, 3, 0, 1, ...span(input, 4)),
        await call('SetFloat', gain.handle, bits(4)));
    const block = api.block(w, e, 1, 0);
    const saved = await call('EndParameterBlock');
    assert.ok(block && saved);
    assert.equal(api.block(w, e, 1, 0), await call('EndParameterBlock'));
    bytes(input, 4).set([110, 101, 119, 0]);
    assert.equal(api.values(w, e, named.id, 1, 16, 0, 4, ...span(input, 4)),
        await call('SetString', named.handle, js.string('new')));
    async function read(){
        assert.equal(api.values(w, peer.e, nested.id, 0, 16, 0, 0, ...span(out, width)),
            await peer.call('GetString', nested.handle, js.out));
        assert.equal(text(ptr(out)), guest.cstr(guest.ptr(js.out), 64));
        return text(ptr(out));
    }
    assert.equal(await read(), 'new');
    assert.equal(api.block(w, e, 0, 0), await call('BeginParameterBlock'));
    assert.equal(api.block(w, e, 2, block), await call('ApplyParameterBlock', saved));
    const copy = api.block(w, e, 1, 0);
    const jsCopy = await call('EndParameterBlock');
    assert.equal(await read(), 'first');
    assert.equal(api.block(w, e, 3, block), await call('DeleteParameterBlock', saved));
    refused(await call('ApplyParameterBlock', saved) | 0, ()=>api.block(w, e, 2, block));
    assert.equal(api.block(w, e, 2, copy), await call('ApplyParameterBlock', jsCopy));
    assert.equal(api.block(w, e, 3, copy), await call('DeleteParameterBlock', jsCopy));
    assert.equal(api.values(w, e, group.id, 0, 0, 0, size, ...span(out, size)),
        await call('GetValue', group.handle, js.out, size));
    assert.deepEqual(bytes(out, 4 + width).slice(), guest.snapshot(js.out, 4 + width));
    assert.equal(text(ptr(out + 4 + width)), 'first');
}


/** @param {Harness} h @param {Side} side */
function programs(h, side){
    const { api, w, write, words, refused, input, out } = h;
    const { e } = side;
    const cases = [
        fixture(1).fx,
        expression([0x50000004, 2, 0, 1, 0, 0, 1, 4, 0, 4, 0],
            [0.25, 1, 2, -3, 5, 6, 8, 9]),
        expression([0x10000004, 1, 0, 1, 0, 0, 7, 1020,
            0xa0500004, 2, 0, 2, 4, 0, 7, 1020, 0, 4, 0], [1, 2, 3, 4], 2),
        expression([0x10000002, 1, 1, 1, 0, 1, 0, 0, 4, 0], [1, 0, 0, 0, -3, 7]),
    ];
    for (const op of [256, 257, 259, 260, 261, 262, 263, 264, 265, 266, 267, 268])
    {
        cases.push(expression([op * 0x100000 + 4, 1, 0, 1, 0, 0, 4, 0],
            [0.25, -0.5, 0.75, 1]));
    }
    for (const data of cases)
    {
        const n = data.length * 4;
        const program = readPreshader(Uint32Array.from(data));
        const values = program.run(()=>[4]);
        write(input, data);
        /** @param {number} size @param {number} grant */
        const run = (size, grant)=>api.expression(w, e, ...span(input, grant), n,
            4, ...span(out, size));
        refused(2, ()=>run(16, n - 1));
        refused(3, ()=>run(15, n));
        refused(-2, ()=>api.expression(w, e, ...span(input, n), n, 4, ...span(input + 1, 16)));
        write(input + n - 4, [0xffffffff]);
        refused(-1, ()=>run(16, n));
        write(input, data);
        assert.equal(run(16, n), 0);
        assert.deepEqual(words(out, 4), Array.from({ length: 4 }, (_, i)=>bits(values[i] ?? 0)));
    }
}

/** @param {Harness} h @param {Side} side @param {Side} peer @param {number} seed */
async function passes(h, side, peer, seed){
    const { js, w, api, width, input, out, refused, bytes, words, write } = h;
    const { e, call, parameter, find, tech } = side;
    const { guest } = js;
    const tex = await parameter('tex');
    write(input, split(js.texture));
    assert.equal(api.values(w, e, tex.id, 1, 17, 0, 1, ...span(input, width)),
        await call('SetTexture', tex.handle, js.texture));
    assert.equal(api.values(w, e, tex.id, 0, 17, 0, 1, ...span(out, width)),
        await call('GetTexture', tex.handle, js.out));
    assert.equal(h.ptr(out), guest.ptr(js.out));
    const states = ['Begin', 'BeginPass', 'CommitChanges', 'EndPass', 'End', 'OnLostDevice'];
    /** @param {number} op @param {number} [arg] */
    async function draw(op, arg = 0){
        js.calls.length = 0;
        const proposal = js.proposal();
        guest.set32(js.out, 0xbaad);
        const args = op === 0 ? [js.out, arg] : op === 1 ? [arg] : [];
        const status = await call(states[op], ...args) | 0;
        /** @param {number} n @param {number} [measure] */
        const execute = (n, measure = 0)=>api.draw(w, e, op, arg, ...split(proposal),
            ...span(out, n), measure);
        if (status !== 0)
        {
            assert.deepEqual(js.calls, []);
            refused(status, ()=>execute(8192));
            return;
        }
        const needed = (js.calls.length + 4) * 4;
        const expected = Uint32Array.of(0x39460001, needed, op === 0 ? guest.u32(js.out) : 0,
            op, ...js.calls);
        bytes(out, needed + 4).fill(0xdb);
        refused(needed, ()=>execute(0, 1));
        refused(3, ()=>execute(needed - 1));
        refused(-2, ()=>api.draw(w, e, op, arg, ...split(proposal), ...span(w * 4, needed), 0));
        assert.equal(execute(needed), status);
        assert.deepEqual(bytes(out, needed).slice(), new Uint8Array(expected.buffer), states[op]);
        assert.equal(words(out + needed, 1)[0], 0xdbdbdbdb);
    }
    await draw(1);
    await draw(2);
    await draw(3);
    await draw(4);
    await draw(0, 1);
    await draw(1, 2);
    await draw(1, 1);
    await draw(1, 0);
    await draw(2);
    await draw(3);
    await draw(4);
    const gain = await peer.parameter('gain');
    const gainName = js.string('gain');
    const tint = await parameter('tint');
    const flag = await parameter('flag');
    const vec = js.process.allocateFar(16);
    const pick = ()=>seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    for (const flags of [4, 0, 0, 6, 2, 1])
    {
        const manager = flags === 2 ? 0 : js.manager;
        assert.equal(api.control(w, e, 9, ...split(manager)),
            await call('SetStateManager', manager));
        assert.equal(api.control(w, e, 11, 0, 0), split(manager)[1]);
        await draw(0, flags);
        await draw(1);
        await draw(2);
        for (let i = 0; i < 5; i++)
        {
            const key = pick() % 3;
            if (key === 0)
            {
                const f = bits((pick() | 0) / 0x1000000);
                write(input, [f]);
                assert.equal(api.values(w, peer.e, gain.id, 1, 3, 0, 1, ...span(input, 4)),
                    await peer.call('guestFloat', gainName, f));
            }
            else if (key === 1)
            {
                const values = Array.from({ length: 4 }, ()=>bits(pick() / 0x80000000 - 0.5));
                write(input, values);
                guest.set32s(vec, values);
                assert.equal(api.values(w, e, tint.id, 1, 7, 0, 1, ...span(input, 16)),
                    await call('SetVector', tint.handle, vec));
            }
            else
            {
                const value = pick() & 3;
                write(input, [value]);
                assert.equal(api.values(w, e, flag.id, 1, 1, 0, 1, ...span(input, 4)),
                    await call('SetBool', flag.handle, value));
            }
            await draw(2);
            await draw(2);
        }
        await draw(3);
        await draw(4);
    }
    // Only the owner's flag dirties LightEnable. Both effects see the pooled gain.
    await draw(0, 1);
    await draw(1);
    await draw(2);
    const other = await peer.parameter('flag');
    write(input, [0]);
    assert.equal(api.values(w, e, other.id, 1, 1, 0, 1, ...span(input, 4)),
        await call('SetBool', other.handle, 0));
    await draw(2);
    assert.equal(api.values(w, peer.e, flag.id, 1, 1, 0, 1, ...span(input, 4)),
        await peer.call('SetBool', flag.handle, 0));
    await draw(2);
    assert.ok(js.calls.length > 0);
    await setInt(h, side, gain, 15);
    await draw(2);
    assert.ok(js.calls.length > 0);
    await draw(2);
    await draw(3);
    await draw(4);
    assert.equal(api.control(w, e, 5, find(5, 1), 0),
        await call('SetTechnique', await call('GetTechnique', 1)));
    await draw(0, 1);
    await draw(1);
    await draw(3);
    await draw(4);
    assert.equal(api.control(w, e, 5, tech, 0),
        await call('SetTechnique', await call('GetTechnique', 0)));
    // No texture probe is due when the top-level texture has been cleared.
    write(input, [0, 0]);
    assert.equal(api.values(w, e, tex.id, 1, 17, 0, 1, ...span(input, width)),
        await call('SetTexture', tex.handle, 0));
    await draw(5);
    await draw(0);
    await draw(4);
}

/** @param {Harness} h @param {Side} side */
async function beginBlock(h, side){
    assert.equal(await side.call('BeginParameterBlock'), 0);
    assert.equal(h.api.block(h.w, side.e, 0, 0), 0);
}

/** @param {Harness} h @param {Side} side */
async function endBlock(h, side){
    const handle = await side.call('EndParameterBlock');
    const id = h.api.block(h.w, side.e, 1, 0);
    assert.ok(handle && id > 4);
    return { id, handle };
}

/** @param {Harness} h @param {Side} side @param {Handle} block @param {boolean} empty */
async function replay(h, side, block, empty){
    const status = await side.call('ApplyParameterBlock', block.handle) | 0;
    const apply = ()=>h.api.block(h.w, side.e, 2, block.id);
    assert.equal(status, empty ? CALL : 0);
    if (empty)
    {
        h.refused(status, apply);
    }
    else
    {
        assert.equal(apply(), status);
    }
    assert.equal(h.api.block(h.w, side.e, 3, block.id),
        await side.call('DeleteParameterBlock', block.handle));
}

/** @param {Harness} h @param {Side} side @param {Handle} p @param {number} value */
async function setInt(h, side, p, value){
    const { api, w, input } = h;
    h.write(input, [value]);
    const status = await side.call('SetInt', p.handle, value);
    assert.equal(status, 0);
    h.refused(2, ()=>api.values(w, side.e, p.id, 1, 2, 0, 1, ...span(input, 3)));
    assert.equal(api.values(w, side.e, p.id, 1, 2, 0, 1, ...span(input, 4)), status);
}

/** @param {Harness} h @param {Side} side @param {Handle} p @param {number} value */
async function checkInt(h, side, p, value){
    const { api, w, js, out } = h;
    js.guest.fill(js.out, 0xcc, 8);
    h.bytes(out, 8).fill(0xcc);
    const status = await side.call('GetInt', p.handle, js.out);
    assert.equal(status, 0);
    assert.equal(api.values(w, side.e, p.id, 0, 2, 0, 1, ...span(out, 4)), status);
    assert.deepEqual(h.bytes(out, 8).slice(), js.guest.snapshot(js.out, 8));
    assert.equal(js.guest.u32(js.out), value);
}

/** @param {Harness} h @param {Side} side @param {Handle} p */
async function rejectParameter(h, side, p){
    const { api, w, js, input, out, refused } = h;
    h.write(input, [41]);
    const status = await side.call('SetInt', p.handle, 41) | 0;
    assert.equal(status, CALL);
    refused(status, ()=>api.values(w, side.e, p.id, 1, 2, 0, 1, ...span(input, 4)));
    js.guest.fill(js.out, 0xdb, 64);
    h.bytes(out, 64).fill(0xdb);
    assert.equal(await side.call('GetInt', p.handle, js.out) | 0, CALL);
    refused(CALL, ()=>api.values(w, side.e, p.id, 0, 2, 0, 1, ...span(out, 4)));
    assert.equal(await side.call('GetParameterDesc', p.handle, js.out) | 0, CALL);
    refused(CALL, ()=>api.describe(w, side.e, p.id, 2, ...span(out, 64)));
    assert.deepEqual(h.bytes(out, 64).slice(), js.guest.snapshot(js.out, 64));
}

/** @param {Harness} h @param {Side} a @param {Side} b @param {Side} separate */
async function owners(h, a, b, separate){
    const { api, w, js, input, out, width } = h;
    const mode = await a.parameter('mode');
    const other = await b.parameter('mode');
    const plain = await separate.parameter('mode');
    await setInt(h, b, mode, 37);
    await checkInt(h, a, mode, 37);
    await checkInt(h, b, other, 2);
    await checkInt(h, separate, mode, 37);
    await checkInt(h, separate, plain, 2);
    await setInt(h, a, plain, 11);
    await checkInt(h, separate, plain, 11);
    await rejectParameter(h, separate, { id: separate.find(2, 'mode', 0, 3),
        handle: js.string('mode') });
    await rejectParameter(h, b, { id: a.tech, handle: await a.call('GetTechnique', 0) });
    await rejectParameter(h, b, { id: b.find(2, 'Main', 0, 3), handle: js.string('Main') });
    await rejectParameter(h, separate, { id: mode.id + 4, handle: mode.handle + 4 });

    await beginBlock(h, a);
    await beginBlock(h, separate);
    await setInt(h, separate, mode, 73);
    const saved = await endBlock(h, a);
    const empty = await endBlock(h, separate);
    await rejectParameter(h, b, saved);
    await setInt(h, a, mode, 19);
    await replay(h, separate, empty, true);
    await checkInt(h, a, mode, 19);
    await replay(h, a, saved, false);
    await checkInt(h, separate, mode, 73);
    await checkInt(h, separate, plain, 11);

    // The pool's backing store came from A. Only B records a write through B's handle.
    const gain = await b.parameter('gain');
    const shared = await a.parameter('gain');
    await beginBlock(h, b);
    await setInt(h, a, gain, 17);
    const pooled = await endBlock(h, b);
    await checkInt(h, a, shared, 17);
    await beginBlock(h, a);
    await setInt(h, a, gain, 23);
    await replay(h, a, await endBlock(h, a), true);
    await checkInt(h, b, gain, 23);
    await replay(h, b, pooled, false);
    await checkInt(h, a, shared, 17);
    assert.equal(api.control(w, a.e, 8, gain.id, a.tech),
        await a.call('IsParameterUsed', gain.handle, await a.call('GetTechnique', 0)));

    const tex = await a.parameter('tex');
    h.write(input, split(js.texture));
    assert.equal(api.values(w, separate.e, tex.id, 1, 17, 0, 1, ...span(input, width)),
        await separate.call('SetTexture', tex.handle, js.texture));
    js.addRefs.length = 0;
    assert.equal(api.values(w, b.e, tex.id, 0, 17, 0, 1, ...span(out, width)),
        await b.call('GetTexture', tex.handle, js.out));
    assert.equal(h.ptr(out), js.guest.ptr(js.out));
    assert.equal(h.ptr(out), js.texture);
    assert.deepEqual(js.addRefs, [h.ptr(out)]);
}

/** @param {Harness} h @param {Side} owner @param {Side} caller */
async function foreignTree(h, owner, caller){
    const { api, w, js, out, width } = h;
    const groups = await owner.parameter('groups');
    const element = await owner.parameter('groups[1]');
    const key = await owner.parameter('groups[1].key');
    const tint = await owner.parameter('tint');
    const note = await owner.parameter('tint@Name');
    assert.equal(await caller.call('GetParameterElement', groups.handle, 1), element.handle);
    assert.equal(caller.find(3, 1, groups.id), element.id);
    assert.equal(await caller.call('GetParameter', element.handle, 0), key.handle);
    assert.equal(caller.find(2, 0, element.id), key.id);
    assert.equal(await caller.call('GetParameterByName', element.handle, js.string('key')),
        key.handle);
    assert.equal(caller.find(2, 'key', element.id), key.id);
    assert.equal(await caller.call('GetAnnotation', tint.handle, 0), note.handle);
    assert.equal(caller.find(4, 0, tint.id), note.id);
    for (const p of [groups, element, key, tint, note])
    {
        const status = await caller.call('GetParameterDesc', p.handle, js.out);
        assert.equal(status, 0);
        assert.equal(api.describe(w, caller.e, p.id, 2, ...span(out, 64)), status);
        assert.equal(h.text(h.ptr(out)), js.guest.cstr(js.guest.ptr(js.out), 64));
        assert.deepEqual(h.bytes(out + width * 2, 36).slice(),
            js.guest.snapshot(js.out + width * 2, 36));
    }
    await setInt(h, caller, key, 109);
    await checkInt(h, owner, key, 109);
}

/** @param {Harness} h @param {Side} side */
async function emptyTransfers(h, side){
    const { w, api, js, input, out, width, refused } = h;
    // At 4 GiB the low address word is zero, but the pointer is present.
    const present = out >= HIGH ? HIGH : input;
    const { e, call, parameter } = side;
    const mode = await parameter('mode');
    const gain = await parameter('gain');
    const label = await parameter('Name');
    const uv = await parameter('uv');
    const mat = await parameter('mat');
    const arrays = /** @type {const} */ ([
        [4, 'BoolArray'], [5, 'IntArray'], [6, 'FloatArray'],
    ]);
    const shaped = /** @type {const} */ ([
        [8, 'VectorArray', uv], [11, 'MatrixArray', mat], [12, 'MatrixTransposeArray', mat],
        [13, 'MatrixPointerArray', mat], [14, 'MatrixTransposePointerArray', mat],
    ]);
    /** @param {string} value */
    async function labelIs(value){
        assert.equal(api.values(w, e, label.id, 0, 16, 0, 0, ...span(out, width)),
            await call('GetString', label.handle, js.out));
        assert.ok(h.ptr(out) && js.guest.ptr(js.out));
        assert.equal(h.text(h.ptr(out)), js.guest.cstr(js.guest.ptr(js.out), 64));
        assert.equal(h.text(h.ptr(out)), value);
    }
    for (const recording of [false, true])
    {
        await setInt(h, side, mode, 29);
        h.bytes(input, 3).set([111, 108, 100]);
        assert.equal(api.values(w, e, label.id, 1, 16, 0, 3, ...span(input, 3)),
            await call('SetString', label.handle, js.string('old')));
        if (recording)
        {
            await beginBlock(h, side);
        }
        h.bytes(out, 16).fill(0x9d);
        js.guest.fill(js.out, 0x9d, 16);
        for (const [format, name] of arrays)
        {
            const result = await call('Get' + name, gain.handle, 0, 0) | 0;
            assert.equal(result, CALL);
            refused(result, ()=>api.values(w, e, gain.id, 0, format, 0, 0, 0, 0, 0));
            const empty = await call('Get' + name, gain.handle, js.out, 0);
            assert.equal(empty, 0);
            refused(empty, ()=>api.values(w, e, gain.id, 0, format, 0, 0, ...span(out, 0)));
        }
        for (const [format, name] of shaped)
        {
            const result = await call('Get' + name, 0, 0, 0);
            assert.equal(result, 0);
            refused(result, ()=>api.values(w, e, 0, 0, format, 0, 0, 0, 0, 0));
        }
        assert.deepEqual(h.bytes(out, 16).slice(), js.guest.snapshot(js.out, 16));
        for (const count of [0, 3])
        {
            const raw = await call('SetRawValue', mode.handle, 0, 0, count) | 0;
            assert.equal(raw, CALL);
            refused(raw, ()=>api.values(w, e, mode.id, 1, 15, 0, count, 0, 0, 0));
        }
        const status = await call('SetString', label.handle, 0) | 0;
        assert.equal(status, CALL);
        refused(status, ()=>api.values(w, e, label.id, 1, 16, 0, 0, 0, 0, 0));
        await labelIs('old');
        await checkInt(h, side, mode, 29);
        if (recording)
        {
            await replay(h, side, await endBlock(h, side), true);
            await beginBlock(h, side);
        }
        // Zero components still touch the store on successful setters.
        for (const [format, name] of arrays)
        {
            const result = await call('Set' + name, gain.handle, 0, 0);
            assert.equal(result, 0);
            assert.equal(api.values(w, e, gain.id, 1, format, 0, 0, 0, 0, 0), result);
        }
        for (const [format, name, p] of shaped)
        {
            const result = await call('Set' + name, p.handle, 0, 0);
            assert.equal(result, 0);
            assert.equal(api.values(w, e, p.id, 1, format, 0, 0, 0, 0, 0), result);
        }
        assert.equal(api.values(w, e, mode.id, 1, 15, 0, 0, ...span(present, 0)),
            await call('SetRawValue', mode.handle, js.out, 0, 0));
        assert.equal(api.values(w, e, label.id, 1, 16, 0, 0, ...span(present, 0)),
            await call('SetString', label.handle, js.string('')));
        await labelIs('');
        if (recording)
        {
            const saved = await endBlock(h, side);
            await setInt(h, side, mode, 31);
            h.bytes(input, 1)[0] = 120;
            assert.equal(api.values(w, e, label.id, 1, 16, 0, 1, ...span(input, 1)),
                await call('SetString', label.handle, js.string('x')));
            await replay(h, side, saved, false);
            await labelIs('');
            await checkInt(h, side, mode, 29);
        }
    }
}

/** @param {Harness} h @param {number} seed */
async function exercise(h, seed){
    const { api, w, js, refused } = h;
    const pool = api.pool(w);
    const shared = await js.pool();
    const a = await open(h, seed, pool, shared);
    const b = await open(h, seed + 1, pool, shared);
    assert.equal(api.control(w, pool, 0, 0, 0), 3);
    assert.equal(api.control(w, a.e, 3, 0, 0), pool);
    await reflection(h, a);
    await transfers(h, a);
    await blocks(h, a, b);
    programs(h, a);
    await passes(h, a, b, seed);
    const local = await a.parameter('Name');
    const value = 'clone state';
    h.bytes(h.input, value.length).set(Array.from(value, c=>c.charCodeAt(0)));
    const set = api.values(w, a.e, local.id, 1, 16, 0, value.length,
        ...span(h.input, value.length));
    assert.equal(set, await a.call('SetString', local.handle, js.string(value)));
    assert.equal(await a.call('CloneEffect', js.device, js.out), 0);
    const cloneCall = js.methodsOf(js.guest.ptr(js.out));
    const clone = api.clone_effect(w, a.e, ...split(js.device));
    assert.ok(clone > 4);
    const label = api.lookup(w, clone, 0, 2, 0, 9, 0, 0, 0);
    const name = await cloneCall('GetParameter', 0, 9);
    assert.equal(api.values(w, clone, label, 0, 16, 0, 0, ...span(h.out, h.width)),
        await cloneCall('GetString', name, js.out));
    assert.equal(h.text(h.ptr(h.out)), js.guest.cstr(js.guest.ptr(js.out), 64));
    assert.equal(h.text(h.ptr(h.out)), value);
    const state = h.views[0];
    state[a.e + 4] ^= 1;
    refused(-3, ()=>api.control(w, a.e, 4, 0, 0));
    state[a.e + 4] ^= 1;
    assert.equal(api.control(w, clone, 2, 0, 0), 0);
    assert.equal(await cloneCall('releaseEffect'), 0);
    const separate = await open(h, seed + 2, 0, 0, 1 << 17);
    await owners(h, a, b, separate);
    await foreignTree(h, a, separate);
    await emptyTransfers(h, separate);
    const retired = await a.parameter('gain');
    assert.equal(api.control(w, a.e, 2, 0, 0), 0);
    assert.equal(await a.call('releaseEffect'), 0);
    refused(-3, ()=>api.control(w, a.e, 4, 0, 0));
    await rejectParameter(h, separate, retired);
    await rejectParameter(h, b, retired);
    const surviving = await b.parameter('gain');
    await checkInt(h, separate, surviving, 17);
    await setInt(h, separate, surviving, 43);
    await checkInt(h, b, surviving, 43);
    assert.equal(api.control(w, separate.e, 2, 0, 0), 0);
    assert.equal(await separate.call('releaseEffect'), 0);
    const original = b.find(2, 'groups[1].label');
    assert.equal(api.values(w, b.e, original, 0, 16, 0, 0, ...span(h.out, h.width)), 0);
    assert.equal(h.text(h.ptr(h.out)), 'first');
    assert.equal(api.control(w, pool, 2, 0, 0), 1);
    assert.equal(api.control(w, b.e, 2, 0, 0), 0);
    assert.equal(api.close(w), 0);
    refused(-3, ()=>api.pool(w));
}

/** @param {Harness} h @param {number} place */
function shortage(h, place){
    const { api, width, input, bytes, views, js, refused } = h;
    const w = place / 4;
    const { data, target } = fixture(5);
    new DataView(data.buffer).setUint32(target + 16, 3, true);
    const parsed = readCompiledEffect(data, width);
    assert.ok(parsed.model);
    assert.match(parsed.messages, /kind 3 is not read/);
    const grant = api.bytes(0);
    views.push(bytes(place, ROOM * 2));
    bytes(input, data.length).set(data);
    assert.equal(api.init(w, grant, width), 0);
    /** @param {number} measure */
    const start = measure=>api.open(w, 0, 2048 | 1 << 17, ...split(js.device),
        ...span(input, data.length), data.length, measure);
    const size = start(1);
    assert.ok(size > 4 && size + 512 < ROOM - 64);
    refused(4, ()=>start(0));
    assert.equal(api.extend(w, grant + size - 4), 0);
    refused(4, ()=>start(0));
    assert.equal(api.extend(w, grant + size), 0);
    const e = start(0);
    assert.ok(e > 4);
    assert.equal(api.control(w, e, 19, 0, 0), parsed.messages.split('\n').length);
    const id = api.lookup(w, e, 0, 2, 0, 0, 0, 0, 0);
    bytes(input, 4).set([116, 105, 110, 116]);
    assert.equal(api.lookup(w, e, 0, 2, 3, 0, ...span(input, 4)), 0);
    assert.equal(api.lookup(w, e, 0, 2, 1, 0, ...span(input, 4)), id);
    assert.equal(api.describe(w, e, id, 2, ...span(h.out, 64)), 0);
    assert.equal(h.text(h.ptr(h.out)), 'tint');
    assert.equal(Math.floor(h.ptr(h.out) / HIGH), Math.floor(place / HIGH));
    refused(CALL, ()=>api.clone_effect(w, e, ...split(js.device)));
    refused(4, ()=>api.block(w, e, 0, 0));
    assert.equal(api.extend(w, grant + size + 128), 0);
    assert.equal(api.block(w, e, 0, 0), 0);
    const set = ()=>api.values(w, e, id, 1, 7, 0, 1, ...span(input, 16));
    refused(4, set);
    assert.equal(api.extend(w, grant + size + 512), 0);
    assert.equal(set(), 0);
    assert.ok(api.block(w, e, 1, 0) > 4);
    assert.equal(api.control(w, e, 2, 0, 0), 0);
    assert.equal(api.close(w), 0);

    // Only the owner records. A short reservation must stop the foreign setter too.
    const pair = grant + 2 * size;
    assert.ok(pair + 512 <= ROOM * 2);
    bytes(input, data.length).set(data);
    assert.equal(api.init(w, pair + 128, width), 0);
    const owner = start(0);
    const caller = start(0);
    assert.ok(owner > 4 && caller > owner);
    const mode = api.lookup(w, owner, 0, 2, 0, 2, 0, 0, 0);
    assert.equal(api.block(w, owner, 0, 0), 0);
    h.write(input, [37]);
    const foreign = ()=>api.values(w, caller, mode, 1, 2, 0, 1, ...span(input, 4));
    refused(4, foreign);
    assert.equal(api.extend(w, pair + 512), 0);
    assert.equal(foreign(), 0);
    const saved = api.block(w, owner, 1, 0);
    assert.ok(saved > 4);
    h.write(input, [11]);
    assert.equal(foreign(), 0);
    assert.equal(api.block(w, owner, 2, saved), 0);
    assert.equal(api.values(w, owner, mode, 0, 2, 0, 1, ...span(h.out, 4)), 0);
    assert.deepEqual(h.words(h.out, 1), [37]);
    assert.equal(api.control(w, caller, 2, 0, 0), 0);
    assert.equal(api.control(w, owner, 2, 0, 0), 0);
    assert.equal(api.close(w), 0);
    views.pop();
}

for (const address of ['i32', 'i64'])
{
    test(`effect9 in Cellar ${address}, both guest pointer sizes`, async()=>{
        const wide = address === 'i64';
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 } });
        try
        {
            assert.equal(run.address, address);
            const low = run.place(ROOM, { name: 'trial' });
            const extra = run.place(ROOM * 2, { name: 'trial' });
            let base = low;
            if (wide)
            {
                const far = run.place(HIGH - ROOM, { reaching: true });
                run.reach(far, HIGH - far - ROOM, HIGH - far + 3 * ROOM);
                base = HIGH - 13;
            }
            for (const width of /** @type {const} */ ([4, 8]))
            {
                const h = harness(run, width, base, low);
                try
                {
                    shortage(h, wide && width === 8 ? HIGH + ROOM : extra);
                    await exercise(h, width + (wide ? 11 : 0));
                }
                finally
                {
                    h.js.process.end();
                    run.give(h.w * 4);
                }
            }
        }
        finally
        {
            run.close();
        }
    });
}
