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
import { E_FAIL, E_INVALIDARG } from '../constants.js';
import { D3D10CreateDevice, D3D11CreateDevice } from '../device.js';
import { createDevice10 } from '../device-rust/device.js';
import { parseEffect } from '../effect.js';
import { NotAnExpression, parseExpression, runExpression } from '../effect-expression.js';
import { effectBinary, expressionBinary } from '../effect-fixtures.js';
import { createEffect, EffectRefused, INVALID } from '../effect-object.js';
import { stateIndexNotTaken } from '../effect-states.js';
import { createResources } from '../resources-rust/resources.js';
import { EFFECT10_32, EFFECT10_64, SOURCE_SHA256 } from './effect.bytes.js';
import { FLOAT, bits, fixture } from './effect.fixture.js';
import { createEffects, placeEffect } from './effect.js';

const HIGH = 2 ** 32;
const NONE = 0xffffffff;
const ROOM = 256 << 10;
const ARG = E_INVALIDARG | 0;
const FAIL = E_FAIL | 0;
const ROOT = 32;

/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */
/** @typedef {ReturnType<typeof harness>} Side */
/** @typedef {ReturnType<typeof open>} Effect */
/** @typedef {{ release: () => number }} Child */
/** @typedef {{ state?: Child, blendFactor?: number[], sampleMask?: number,
 *     stencilRef?: number, views?: Child[], samplers?: Child[], buffers?: Child[],
 *     shader?: Child, view?: Child, resource?: Child }} Bound */
/** @typedef {import('../effect-fixtures.js').FixtureExpression} Expr */
/** @param {number} at @param {number} n @returns {[number, number, number]} */
const span = (at, n)=>[at >>> 0, Math.floor(at / HIGH), n];

test('effect10 has the registered digest and only the shared memory ABI', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.effect10));
    for (const bytes of [EFFECT10_32, EFFECT10_64])
    {
        const module = new WebAssembly.Module(/** @type {BufferSource} */ (bytes));
        assert.deepEqual(WebAssembly.Module.imports(module).map(i=>i.name).sort(),
            ['__memory_base', '__table_base', 'memory']);
    }
});

/** @param {Run} run @param {number} base @param {number} version */
function harness(run, base, version){
    const pool = base + 196621;
    const level = version === 11 ? 0xb000 : 0xa000;
    const owner = createResources(run, { slots: 32, api: version, level, pool, size: 32768 });
    const engine = createDevice10(run, owner, { slots: 32, places: 1 });
    const { api: dev, word: d } = engine;
    const fx = createEffects(run);
    const input = base + 2;
    const out = base + 32768;
    const commands = base + 65536;
    const batch = base + 98304;
    const kept = base + 131072;
    /** @param {number} at @param {number} n */
    const bytes = (at, n)=>new Uint8Array(bufferReaching(run.memory, at + n), at, n);
    /** @param {number} at @param {number} n */
    function words(at, n){
        const data = new DataView(bufferReaching(run.memory, at + n * 4), at, n * 4);
        return Array.from({ length: n }, (_, i)=>data.getUint32(i * 4, true));
    }
    /** @param {number[]} data @param {number} [at] */
    function write(data, at = input){
        bytes(at, 4 * data.length).set(new Uint8Array(Uint32Array.from(data).buffer));
        return span(at, 4 * data.length);
    }
    const views = [bytes(base, ROOM), bytes(d * 4, engine.bytes),
        bytes(owner.word * 4, owner.bytes)];
    /** @param {number} answer @param {() => number} call */
    function refused(answer, call){
        const before = views.map(v=>v.slice());
        for (let i = 0; i < 2; i++)
        {
            assert.equal(call(), answer);
            views.forEach((v, j)=>assert.deepEqual(v, before[j]));
        }
    }
    /** @type {import('../device.js').DeviceRequest11} */
    const request = { wantDevice: true, wantContext: false };
    const options = { run: devicesRun, holds: testHold };
    assert.equal(version === 10 ? D3D10CreateDevice(null, 0, null, 0, 29, request, options)
        : D3D11CreateDevice(null, 1, null, 0, [level], request, options), 0);
    const js = request.device;
    /** @type {Uint8Array[]} */
    const uploads = [];
    const update = js.UpdateSubresource;
    /** @typedef {[Child, number, null, Uint8Array, number, number]} Update */
    js.UpdateSubresource = (/** @type {Update} */ ...args)=>{
        uploads.push(args[3].slice());
        return update(...args);
    };
    /** @param {number} at @param {number} count */
    function refs(at, count){
        for (let i = 0; i < count; i++)
        {
            const [number, op] = words(at + i * 8, 2);
            if (number)
            {
                assert.ok(dev.object_ref(d, number, op) >= 0);
            }
            else
            {
                assert.equal(op, 0);
            }
        }
    }
    return { run, version, fx, d, dev, engine, owner, js, uploads, views, bytes, words,
        write, refused, refs, input, out, commands, batch, kept, pool };
}

/** @param {Side} h @param {Uint8Array} data @param {boolean} [isPool]
 * @param {{ w: number, ref: ReturnType<typeof createEffect> }} [parent]
 * @returns {{ w: number, ref: ReturnType<typeof createEffect>, size: number,
 *     lookup: (role: number, key: number | string, id?: number, semantic?: boolean) => number,
 *     prop: (id: number, op: number, arg?: number) => number,
 *     desc: (id: number, count: number, op?: number, index?: number) => number[] }} */
function open(h, data, isPool = false, parent){
    const { fx, d, input, out, bytes, words, refused } = h;
    const n = data.length;
    bytes(input, n).set(data);
    const parsed = parseEffect(data);
    assert.ok('effect' in parsed);
    assert.equal(stateIndexNotTaken(parsed.effect), null);
    const ref = createEffect(parsed.effect, { device: h.js, isPool, pool: parent?.ref });
    const pool = parent?.w ?? 0;
    const size = fx.required(d, +isPool, pool, ...span(input, n), n);
    assert.ok(size > 4);
    const { word: w } = placeEffect(h.run, size);
    h.views.push(bytes(w * 4, size).fill(0xdd));
    /** @param {number} room @param {number} length */
    const start = (room, length)=>fx.open(w, room, d, +isPool, pool, ...span(input, length), n);
    refused(2, ()=>start(size, n - 1));
    refused(3, ()=>start(size - 1, n));
    refused(-2, ()=>fx.open(w, size, d, +isPool, pool, ...span(w * 4, n), n));
    assert.equal(start(size, n), 0);
    refused(-3, ()=>start(size, n));
    bytes(input, n).fill(0x9a);
    /** @param {number} role @param {string | number} key */
    function lookup(role, key, id = ROOT, semantic = false){
        if (typeof key === 'number')
        {
            return fx.lookup(w, id, role, 0, key, 0, 0, 0);
        }
        const text = Uint8Array.from(key, c=>c.charCodeAt(0));
        bytes(input, text.length).set(text);
        return fx.lookup(w, id, role, semantic ? 2 : 1, 0, ...span(input, text.length));
    }
    /** @param {number} id @param {number} op */
    const prop = (id, op, arg = 0)=>fx.property(w, id, op, arg);
    /** @param {number} id @param {number} count */
    function desc(id, count, op = 0, index = 0){
        const store = bytes(out - 1, 4 * count + 2).fill(0xcd);
        assert.equal(fx.describe(w, id, op, index, 0, ...span(out, 4 * count)), 0);
        assert.equal(store[0], 0xcd);
        assert.equal(store.at(-1), 0xcd);
        return words(out, count);
    }
    const image = ref.image();
    assert.equal(prop(ROOT, 2), image.length);
    if (image.length)
    {
        refused(3, ()=>fx.image(w, ...span(out, image.length - 1)));
    }
    assert.equal(fx.image(w, ...span(out, image.length)), 0);
    assert.deepEqual(bytes(out, image.length), image);
    return { w, ref, size, lookup, prop, desc };
}

/** @param {Side} h @param {Effect} e */
function close(h, e){
    const { fx, out, refused, bytes, words } = h;
    const n = fx.release_bytes(e.w);
    assert.ok(n >= 4);
    refused(3, ()=>fx.release(e.w, ...span(out, n - 1)));
    assert.equal(fx.release(e.w, ...span(out, n)), 0);
    assert.equal(words(out, 1)[0], e.ref.release());
    h.refs(out + 4, (n - 4) / 8);
    assert.deepEqual(bytes(e.w * 4, e.size), new Uint8Array(e.size));
    refused(-3, ()=>fx.release(e.w, ...span(out, n)));
    h.views.pop();
    h.run.give(e.w * 4);
}

/** @param {Side} h */
function invalid(h){
    const { input, d, bytes, fx, refused } = h;
    const word = Math.ceil(h.commands / 4);
    const original = fixture(1);
    const cut = original.slice(0, original.length - 4);
    const size = new DataView(cut.buffer);
    size.setUint32(24, cut.length, true);
    size.setUint32(40, cut.length - 44, true);
    const badIndex = effectBinary({ objects: [{ name: 'b', type: { name: 'Blend', object: 2 },
        elements: [{ assignments: [{ state: 38, index: 1, constant: [[3, 5]] }] }] }] });
    for (const data of [original.slice(0, 27), cut, badIndex, effectBinary({ version: 1 })])
    {
        const parsed = parseEffect(data);
        assert.ok('error' in parsed || stateIndexNotTaken(parsed.effect));
        bytes(input, data.length).set(data);
        refused(FAIL, ()=>fx.required(d, 0, 0, ...span(input, data.length), data.length));
        refused(FAIL, ()=>fx.open(word, 8192, d, 0, 0, ...span(input, data.length), data.length));
    }
    const child = effectBinary({ sharedObjects: [{ name: 'unknown', type: FLOAT }] });
    const parsedChild = parseEffect(child);
    assert.ok('effect' in parsedChild);
    assert.throws(()=>createEffect(parsedChild.effect, { device: h.js }), EffectRefused);
    bytes(input, child.length).set(child);
    refused(ARG, ()=>fx.required(d, 0, 0, ...span(input, child.length), child.length));
    refused(-2, ()=>fx.required(d, 0, 0, NONE, NONE, 4, 4));
    refused(-2, ()=>fx.required(d, 0, 0, ...span(h.pool, 4), 4));
    refused(-2, ()=>fx.required(d, 0, 0, ...span(d * 4, 4), 4));
}

/** @param {Side} h */
function pooled(h){
    const variables = [{ name: 'weight', semantic: 'Ma\xdf', type: FLOAT, offset: 0 }];
    const buffer = { name: 'shared', size: 16, variables };
    const p = open(h, effectBinary({ buffers: [buffer] }), true);
    const child = open(h, effectBinary({ sharedBuffers: [buffer] }), false, p);
    const id = child.lookup(2, 'weight');
    const v = child.ref.GetVariableByIndex(0);
    assert.equal(v, p.ref.GetVariableByName('weight'));
    assert.equal(child.ref.GetVariableBySemantic('MASS'), v);
    assert.equal(child.lookup(2, 'MASS', ROOT, true), id);
    assert.equal(id, p.lookup(2, 'weight') | 0x40000000);
    assert.equal(child.desc(id, 6)[2], 1);
    assert.deepEqual(child.desc(ROOT, 6), [1, 0, 1, 0, 1, 0]);
    assert.equal(h.fx.values(child.w, id, 1, 1, 0, 1, ...h.write([bits(-7)])),
        v.SetValues('float', [-7], 0, 1));
    assert.equal(h.fx.values(p.w, p.lookup(2, 0), 0, 1, 0, 1, ...span(h.out, 4)), 0);
    const expected = p.ref.GetVariableByIndex(0).GetValues('float', 0, 1);
    assert.equal(h.words(h.out, 1)[0], bits(expected[0]));
    assert.equal(p.prop(ROOT, 5), 2);
    close(h, child);
    assert.equal(p.prop(ROOT, 5), 1);
    close(h, p);
}

/** @param {Side} h */
function lastChild(h){
    const item = { name: 'greeting', type: { name: 'String', object: 1, elements: 2 } };
    const data = effectBinary({ objects: [{ ...item,
        elements: [{ string: 'first' }, { string: 'second' }] }] });
    const p = open(h, data, true);
    const child = open(h, effectBinary({ sharedObjects: [item] }), false, p);
    const shared = child.lookup(2, 0);
    const variable = child.ref.GetVariableByName(item.name);
    assert.equal(variable, p.ref.GetVariableByIndex(0));
    assert.equal(h.fx.release(p.w, ...span(h.out, 4)), 0);
    assert.equal(h.words(h.out, 1)[0], p.ref.release());
    assert.equal(child.lookup(2, item.name), shared);
    const second = child.lookup(4, 1, shared);
    assert.equal(child.prop(second, 0), 1);
    assert.equal(h.fx.values(child.w, second, 0, 6, 0, 2, ...span(h.out, 8)), 0);
    const [offset, missing] = h.words(h.out, 2);
    assert.deepEqual(variable.GetElement(1).GetStrings(0, 2), [{ at: offset }, { text: '' }]);
    assert.equal(missing, NONE - 7);
    assert.equal(new TextDecoder().decode(p.ref.image().slice(offset, offset + 6)), 'second');
    close(h, child);
    assert.deepEqual(h.bytes(p.w * 4, p.size), new Uint8Array(p.size));
    h.refused(-3, ()=>p.prop(ROOT, 0));
    h.views.pop();
    h.run.give(p.w * 4);
}

/** @param {Side} h */
function semantics(h){
    const names = ['Ma\xdf', 'MASS', 'GROSS', '\xdfS\xdf', '\xe0\xe9\xf6\xf8\xfe',
        '\xb5\xff', '\xd7', '\xf7', '\x80ShadingX\x9f\xdfEnd'];
    const variables = names.map((semantic, i)=>({ name: semantic, semantic, type: FLOAT,
        offset: 4 * i }));
    const e = open(h, effectBinary({ buffers: [{ name: 'b', size: 48, variables }] }));
    const { lookup, ref, prop } = e;
    const cb = lookup(1, 0);
    const buffer = ref.GetConstantBufferByIndex(0);
    const list = names.map((_, i)=>ref.GetVariableByIndex(i));
    assert.equal(ref.GetVariableBySemantic('MASS'), list[0]);
    assert.equal(lookup(2, 'MASS', ROOT, true), lookup(2, 0));
    assert.equal(lookup(2, 'MASS'), lookup(2, 1));
    assert.equal(lookup(2, 'Ma\xdf'), lookup(2, 0));
    assert.equal(lookup(2, 'ma\xdf'), 0);
    for (const key of [...names, 'mass', 'gro\xdf', 'S\xdfSS', '\xc0\xc9\xd6\xd8\xde',
        '\x80SHADINGX\x9fSSEND', 'MAS', 'MASSS', 'SSSS', 'SSSSSS', '\xb5Y', ''])
    {
        const match = ref.GetVariableBySemantic(key);
        const index = list.indexOf(match);
        const expected = index < 0 ? 0 : lookup(2, index);
        assert.equal(buffer.GetMemberBySemantic(key), match);
        assert.equal(buffer.GetType().GetMemberTypeBySemantic(key), match.GetType());
        assert.equal(lookup(2, key, ROOT, true), expected);
        assert.equal(lookup(3, key, cb, true), expected);
        assert.equal(lookup(3, key, prop(cb, 3), true), prop(expected, 3));
    }
    close(h, e);
}

/** @param {Side} h @param {Effect} e */
function reflection(h, e){
    const { prop, lookup, ref, desc, w } = e;
    const { fx, refused, out, bytes, words } = h;
    const cb = lookup(1, 'cb');
    const tint = lookup(2, 'tint');
    const points = lookup(2, 'points');
    const tech = lookup(6, 'Render');
    const pass = lookup(7, 'show', tech);
    assert.deepEqual(desc(ROOT, 6), [0, 1, 0, 14, 0, 1]);
    assert.equal(prop(ROOT, 10) >>> 0, ref.data.version);
    assert.equal(prop(ROOT, 9), h.d);
    assert.equal(lookup(2, 'color0', ROOT, true), tint);
    assert.equal(lookup(2, 0), tint);
    assert.equal(lookup(3, 'tint', cb), tint);
    assert.equal(prop(tint, 4), cb);
    assert.equal(prop(tint, 2, 2), tint);
    assert.equal(prop(tint, 2, 1), 1);
    assert.equal(prop(1, 0), 0);
    assert.equal(lookup(2, 'TINT'), 0);
    assert.equal(ref.GetVariableByName('TINT'), INVALID.variables.variable);
    assert.equal(lookup(7, NONE, tech), 15);
    assert.equal(lookup(4, 2, points), 0);
    const second = lookup(4, 1, points);
    const member = lookup(3, 'position', second, true);
    assert.equal(prop(second, 3), prop(lookup(4, 0, points), 3));
    assert.equal(prop(member, 3), lookup(3, 'x', prop(points, 3)));
    assert.equal(prop(prop(points, 3), 11, 0), prop(member, 7));
    assert.equal(prop(prop(points, 3), 12, 0), prop(member, 8));
    assert.equal(prop(prop(points, 3), 11, 1), -1);
    assert.equal(prop(member, 4), cb);
    assert.equal(desc(member, 6)[4], 144);
    assert.deepEqual(desc(prop(second, 3), 10).slice(1), [5, 0, 0, 1, 0, 0, 4, 4, 16]);
    assert.deepEqual(desc(prop(tint, 3), 10).slice(1), [1, 3, 0, 0, 1, 4, 16, 16, 16]);
    assert.deepEqual(desc(tint, 6).slice(2), [4, 1, 0, 0]);
    const weight = lookup(5, 'weight', tint);
    assert.equal(desc(weight, 6)[2], 2);
    assert.equal(fx.values(w, weight, 0, 1, 0, 1, ...span(out, 4)), 0);
    const annotation = ref.GetVariableByName('tint').GetAnnotationByName('weight');
    assert.equal(words(out, 1)[0], bits(annotation.GetValues('float', 0, 1)[0]));
    const retained = lookup(5, 'note', pass);
    const strings = [lookup(5, 0, cb), lookup(5, 0, tech), retained, lookup(2, 'msg')];
    const offsets = strings.map(id=>{
        assert.equal(fx.values(w, id, 0, 6, 0, 1, ...span(out, 4)), 0);
        return words(out, 1)[0];
    });
    assert.equal(new Set(offsets).size, 4);
    for (const at of offsets)
    {
        assert.equal(new TextDecoder().decode(ref.image().slice(at, at + 8)), 'repeated');
    }
    const v = lookup(2, 'v');
    const shader = ref.GetVariableByName('v');
    for (let i = 0; i < 4; i++)
    {
        /** @type {{ desc?: { InputSignature?: { at: number }, IsInline: boolean,
         *     Bytecode?: { at: number }, BytecodeLength: number, NumInputSignatureEntries: number,
         *     NumOutputSignatureEntries: number } }} */
        const answer = {};
        assert.equal(shader.GetShaderDesc(i, answer), 0);
        const info = answer.desc;
        assert.ok(info);
        assert.deepEqual(desc(v, 7, 3, i), [info.InputSignature?.at ?? NONE,
            +info.IsInline, info.Bytecode?.at ?? NONE, info.BytecodeLength, NONE,
            info.NumInputSignatureEntries, info.NumOutputSignatureEntries]);
    }
    /** @type {{ entry?: { nameAt: number, index: number, systemValue: number,
     *     componentType: number, register: number, mask: number, readWriteMask: number } }} */
    const sig = {};
    assert.equal(shader.GetSignatureElement('inputs', 0, 0, sig), 0);
    const entry = sig.entry;
    assert.ok(entry);
    assert.deepEqual(desc(v, 7, 4), [entry.nameAt, entry.index, entry.systemValue,
        entry.componentType, entry.register, entry.mask, entry.readWriteMask]);
    assert.equal(desc(pass, 2, 1, 6)[0], v);
    const clear = lookup(7, 'clear', tech);
    assert.deepEqual(desc(clear, 2, 1, 8), [9, 0]);
    assert.equal(desc(clear, 2, 1, 7)[0], desc(lookup(7, 'again', tech), 2, 1, 7)[0]);
    assert.equal(desc(tech, 3)[1], 4);
    refused(FAIL, ()=>fx.describe(w, 0, 0, 0, 0, 0, 0, 0));
    refused(ARG, ()=>fx.describe(w, pass, 0, 0, 0, 0, 0, 0));
    refused(3, ()=>fx.describe(w, pass, 0, 0, 0, ...span(out, 39)));
    refused(-2, ()=>fx.image(w, ...span(w * 4 + 8, 24)));
    refused(-2, ()=>fx.values(w, tint, 1, 1, 0, 1, ...span(h.owner.word * 4, 4)));
    refused(-2, ()=>fx.values(w, cb, 0, 0, 0, 1, NONE, NONE, 4));
    refused(FAIL, ()=>fx.values(w, v, 1, 0, 0, 1, ...span(out, 4)));
    const room = bytes(w * 4, e.size);
    room[e.size - 1] ^= 128;
    refused(-3, ()=>fx.describe(w, ROOT, 0, 0, 0, ...span(out, 24)));
    room[e.size - 1] ^= 128;
    return retained;
}

/** @param {Side} h @param {Effect} e @param {number} seed */
function exerciseValues(h, e, seed){
    const { w, ref, lookup } = e;
    const { out, fx, input, bytes, words, refused, write } = h;
    const cb = lookup(1, 0);
    const buffer = ref.GetConstantBufferByIndex(0);
    /** @param {number} n */
    const pick = n=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / HIGH * n);
    };
    function compare(){
        const expected = buffer.GetRawValue(0, 224);
        assert.equal(fx.values(w, cb, 0, 0, 0, 224, ...span(out, 224)), 0);
        assert.deepEqual(bytes(out, 224), expected);
    }
    compare();
    const matrix = lookup(2, 'm');
    const m = ref.GetVariableByName('m');
    for (const transpose of [true, false])
    {
        const first = pick(2);
        const count = 2 - first;
        const data = Array.from({ length: 16 * count }, ()=>pick(HIGH));
        const fmt = transpose ? 5 : 4;
        const n = data.length * 4;
        const src = write(data);
        refused(2, ()=>fx.values(w, matrix, 1, fmt, first, count, ...span(input, n - 1)));
        assert.equal(fx.values(w, matrix, 1, fmt, first, count, ...src),
            m.SetMatrices(data, first, count, transpose));
        compare();
        bytes(out, n).fill(0x5c);
        refused(3, ()=>fx.values(w, matrix, 0, fmt, first, count, ...span(out, n - 1)));
        assert.equal(fx.values(w, matrix, 0, fmt, first, count, ...span(out, n)), 0);
        /** @type {(number | undefined)[]} */
        const expected = m.GetMatrices(first, count, transpose);
        assert.deepEqual(words(out, data.length), expected.map(v=>v ?? 0x5c5c5c5c));
    }
    const list = lookup(2, 'list');
    const raw = Uint8Array.from({ length: 23 }, ()=>pick(256));
    bytes(input, raw.length).set(raw);
    assert.equal(fx.values(w, list, 1, 0, 57, raw.length, ...span(input, 7)),
        ref.GetVariableByName('list').SetRawValue(raw, 57));
    compare();
    const names = ['tint', 'list', 'which', 'enabled', 'index'];
    for (let turn = 0; turn < 48; turn++)
    {
        const name = names[pick(names.length)];
        const id = lookup(2, name);
        const variable = ref.GetVariableByName(name);
        const width = name === 'tint' ? 4 : 1;
        const first = name === 'list' ? pick(4) : 0;
        const n = name === 'list' ? 1 + pick(4 - first) : 1;
        const format = 1 + pick(3);
        const wanted = 1 + pick(3);
        const kinds = ['raw', 'float', 'int', 'bool'];
        const data = Array.from({ length: n * width }, ()=>format === 1
            ? Math.fround((pick(1200) - 600) / 7) : pick(HIGH) | 0);
        const src = write(format === 1 ? data.map(bits) : data);
        assert.equal(fx.values(w, id, 1, format, first, n, ...src),
            variable.SetValues(kinds[format], data, first, n));
        compare();
        /** @type {number[]} */
        const result = variable.GetValues(kinds[wanted], first, n);
        assert.equal(fx.values(w, id, 0, wanted, first, n, ...span(out, width * n * 4)), 0);
        assert.deepEqual(words(out, width * n), result.map(v=>wanted === 1 ? bits(v) : v >>> 0));
    }
    const tint = lookup(2, 'tint');
    assert.equal(fx.values(w, tint, 0, 2, NONE, 1, ...span(out, 16)), 0);
    assert.deepEqual(words(out, 4), [0, 0, 0, 0]);
    const data = [0, bits(0.25), bits(-1), bits(4)];
    const source = new Uint8Array(Uint32Array.from(data).buffer);
    assert.equal(fx.values(w, tint, 1, 0, 0, 16, ...write(data)),
        ref.GetVariableByName('tint').SetRawValue(source, 0));
    compare();
}

/** @param {Side} h @param {Effect} e */
function expressions(h, e){
    const { input, out, bytes, fx, refused, words } = h;
    const x = e.lookup(2, 'tint');
    assert.equal(fx.values(e.w, x, 0, 0, 0, 16, ...span(out, 16)), 0);
    const tint = Uint32Array.from(words(out, 4));
    /** @param {Expr} spec @param {boolean} [short] */
    function run(spec, short = false){
        const code = expressionBinary(spec);
        const n = code.length + 4;
        h.write([code.length]);
        bytes(input + 4, code.length).set(code);
        /** @param {number} length @param {number} size @param {number} [target] */
        const call = (length, size, target = out)=>fx.expression(e.w, ...span(input, length),
            ...span(target, size));
        if (short)
        {
            refused(2, ()=>call(n - 1, 64));
            refused(3, ()=>call(n, 63));
            refused(-2, ()=>call(n, 64, input + 1));
        }
        const parsed = parseExpression(code);
        if (spec.code.some(([op])=>op === 0x7ff))
        {
            assert.throws(()=>runExpression(parsed, ()=>null), NotAnExpression);
            refused(-1, ()=>call(n, 64));
            return;
        }
        const answer = runExpression(parsed, name=>name === 'tint' ? tint : null);
        const range = bytes(out - 1, 66).fill(0xa7);
        assert.equal(call(n, 64), 0);
        assert.deepEqual(words(out, 16), [...answer]);
        assert.equal(range[0], 0xa7);
        assert.equal(range[65], 0xa7);
    }
    const literals = Array.from({ length: 64 }, (_, i)=>i + 1);
    run({ literals: literals.slice(0, 17), code: [
        [0x100, 17, false, [[1, 0]], [7, 0]],
        [0x100, 1, false, [[7, 16]], [4, 0]],
    ] }, true);
    assert.equal(words(out, 1)[0], 17);
    for (const width of [0, 1, 15, 16, 17, 63, 64, 65, 65535])
    {
        run({ literals, code: [
            [0x100, width, false, [[1, 0]], [7, 0]],
            [0x100, 16, false, [[7, 48]], [4, 0]],
        ] });
        run({ literals, code: [
            [0x100, width, false, [[1, 0]], [4, 0]],
            [0x100, width, false, [[1, 20]], [7, 62]],
            [0x100, 4, false, [[7, 62]], [4, 5]],
            [0x100, width, false, [[1, 31]], [4, 15]],
            [0x100, 2, false, [[1, 0]], [4, NONE]],
            [0x100, 2, false, [[1, NONE]], [4, 10]],
        ] });
    }
    /** @type {[number, number][]} */
    const operands = Array.from({ length: 18 }, (_, i)=>[1, i]);
    run({ literals: literals.map(bits), code: [
        [0x100, 64, false, [[1, 0]], [7, 0]],
        [0x500, 33, false, [[7, 0], [1, 1]], [4, 0]],
        [0x70e, 1, false, operands, [4, 1]],
        [0x100, 17, false, [[7, 0]], [7, 1]],
        [0x100, 2, false, [[7, 17]], [4, 14]],
    ] });
    run({ code: [] });
    invalidExpressions(h, e);
    const inputs = [{ name: 'tint', register: 1 }];
    run({ inputs, code: [[0x500, 3, false, [[2, 4], [2, 5]], [4, 0]],
        [0x70e, 1, false, [[2, 4], [2, 6], [2, 5], [2, 7]], [4, 1]],
        [0x301, 2, false, [[2, 4], [2, 5], [2, 6]], [4, 2]]] }, true);
    run({ literals: [-3, 5, 1024, 1e30].map(bits), code: [
        [0x108, 4, false, [[1, 0]], [4, 0]],
        [0x109, 4, false, [[1, 0]], [4, 4]],
    ] });
    for (const op of [0x100, 0x101, 0x103, 0x104, 0x105, 0x106, 0x107, 0x108, 0x109,
        0x10a, 0x10b, 0x10c, 0x112, 0x120, 0x121, 0x130, 0x131, 0x132, 0x133, 0x137,
        0x139, 0x13a, 0x7ff])
    {
        run({ literals: [bits(0.5), bits(0.25)], code: [[op, 2, false, [[1, 0]], [4, 0]]] });
    }
    for (const op of [0x200, 0x201, 0x204, 0x205, 0x206, 0x208, 0x210, 0x211, 0x212,
        0x213, 0x214, 0x215, 0x216, 0x219, 0x21a, 0x21d, 0x21e, 0x21f, 0x220, 0x230,
        0x231, 0x233, 0x234, 0x235, 0x236])
    {
        run({ literals: [bits(-1), 0, 33], inputs,
            code: [[op, 3, false, [[1, 0], [2, 5]], [4, 0]]] });
    }
}

/** @param {Side} h @param {Effect} e */
function invalidExpressions(h, e){
    const { bytes, fx, input, out, refused, write } = h;
    const code = expressionBinary({ literals: [42], code: [
        [0x100, 64, false, [[1, 0]], [7, 0]],
        [0x100, 1, false, [[7, 0]], [4, 0]],
    ] });
    const n = code.length + 4;
    write([code.length]);
    const src = bytes(input + 4, code.length);
    src.set(code);
    const call = ()=>fx.expression(e.w, ...span(input, n), ...span(out, 64));
    const view = new DataView(code.buffer, code.byteOffset, code.length);
    const chunk = view.getUint32(40, true);
    const size = view.getUint32(chunk + 4, true);
    const last = chunk + 8 + size - 32;
    // Break only the final MOV. The first would already write to temporary storage.
    for (const [at, value] of [[chunk + 4, size - 4], [last + 8, 1], [last + 12, 9],
        [last + 24, 2], [last, 0x7ff00001]])
    {
        const broken = code.slice();
        new DataView(broken.buffer).setUint32(at, value, true);
        assert.throws(()=>runExpression(parseExpression(broken), ()=>null), NotAnExpression);
        src.set(broken);
        refused(-1, call);
    }
    src.set(code);
    new DataView(src.buffer, src.byteOffset, src.length).setUint32(last + 4, NONE, true);
    refused(-1, call);
    src.set(code);
    assert.equal(call(), 0);
    assert.deepEqual(h.words(out, 16), [...runExpression(parseExpression(code), ()=>null)]);
}

/** @param {Side} h @param {number} offset */
function makeBuffer(h, offset){
    const desc = [224, 0, 4, 0, 0];
    if (h.version === 11)
    {
        desc.push(0);
    }
    assert.equal(h.owner.create(1, ...h.write(desc), offset, 224), 0);
    return h.owner.lastId();
}

/** @param {Side} h @param {Effect} e */
function materialize(h, e){
    const { d, dev, fx, out, kept, refused, write, refs } = h;
    const { w, prop, desc } = e;
    let made = 0;
    for (let id = fx.pending(w, 0); id; id = fx.pending(w, 0))
    {
        assert.ok(id > 0 && ++made <= 8);
        const k = prop(id, 1);
        const room = fx.creation(w, id, 0, 0, 0);
        assert.ok(room > 16 && room < 8192);
        const target = out + 16384;
        refused(3, ()=>fx.creation(w, id, ...span(target, room - 1)));
        assert.equal(fx.creation(w, id, ...span(target, room)), 0);
        const [op, kind, n, handle] = h.words(target, 4);
        assert.deepEqual([n, handle], [room - 16, id]);
        const payload = span(target + 16, n);
        let number;
        if (op === 1)
        {
            assert.equal(k, 8);
            assert.equal(prop(id, 5), 224);
            assert.equal(h.owner.create(kind, ...payload, 0, 224), 0);
            number = h.owner.lastId();
        }
        else if (op === 2)
        {
            assert.equal(k, 9);
            const stage = prop(id, 10);
            const size = desc(id, 7, 3)[3];
            const dst = kept + stage * 8192;
            assert.deepEqual([kind, n], [stage, size]);
            assert.ok(size > 0 && size < 8192);
            refused(3, ()=>fx.describe(w, id, 6, 0, 0, ...span(out, size - 1)));
            assert.equal(fx.describe(w, id, 6, 0, 0, ...span(out, size)), 0);
            assert.deepEqual(h.bytes(out, n), h.bytes(target + 16, n));
            assert.equal(dev.create_shader(d, kind, 0, ...payload, ...span(dst, size)), 0);
            number = dev.last_id(d) >>> 0;
        }
        else
        {
            assert.equal(op, 3);
            assert.equal(kind, k === 10 ? 1 : k - 8);
            const size = k === 10 ? 68 : k === 12 ? 40 : 52;
            refused(3, ()=>fx.describe(w, id, 2, 0, 0, ...span(out, size - 1)));
            assert.equal(fx.describe(w, id, 2, 0, 0, ...span(out, size)), 0);
            assert.deepEqual(h.bytes(out, size), h.bytes(target + 16, n));
            assert.equal(dev.create_state(d, kind, ...payload), 0);
            number = dev.last_id(d) >>> 0;
        }
        const src = write([number]);
        refused(3, ()=>fx.bindings(w, id, 2, 0, 1, NONE, ...src, ...span(out, 7)));
        assert.equal(fx.bindings(w, id, 2, 0, 1, NONE, ...src, ...span(out, 8)), 0);
        refs(out, 1);
    }
    return made;
}

/** @param {Side} h @param {Effect} e */
function resources(h, e){
    const { owner, js, write, out, fx, refused, input, refs } = h;
    const { w, lookup, ref } = e;
    /** @type {Bound} */
    const made = {};
    assert.equal(js.CreateTexture2D({ Width: 4, Height: 4, MipLevels: 1, ArraySize: 1,
        Format: 28, SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags: 8,
        CPUAccessFlags: 0, MiscFlags: 0 }, null, made), 0);
    assert.equal(owner.create(3, ...write([4, 4, 1, 1, 28, 1, 0, 0, 8, 0, 0]), 512, 64), 0);
    const texture = owner.lastId();
    assert.ok(made.resource);
    assert.equal(js.CreateShaderResourceView(made.resource, null, made), 0);
    assert.equal(owner.view(texture, 8), 0);
    const view = owner.lastId();
    assert.ok(made.view);
    const tex = lookup(2, 'tex');
    const element = lookup(4, 1, tex);
    const bad = write([view, texture]);
    refused(ARG, ()=>fx.bindings(w, tex, 1, 0, 2, NONE, ...bad, ...span(out, 32)));
    refused(-2, ()=>fx.bindings(w, tex, 1, 0, 2, NONE, ...bad, ...span(input + 7, 32)));
    const src = write([view]);
    refused(2, ()=>fx.bindings(w, element, 1, 0, 1, NONE, ...span(input, 3), ...span(out, 16)));
    const variable = ref.GetVariableByName('tex');
    assert.equal(fx.bindings(w, element, 1, 0, 1, NONE, ...src, ...span(out, 16)),
        variable.GetElement(1).SetViews([made.view], 0));
    assert.deepEqual(h.words(out, 4), [view, 1, 0, 0]);
    refs(out, 2);
    assert.equal(owner.reference(view, 2), made.view.release());
    assert.equal(owner.reference(texture, 2), made.resource.release());
    assert.equal(fx.bindings(w, tex, 0, 0, 2, NONE, 0, 0, 0, ...span(out, 16)), 0);
    assert.deepEqual(h.words(out, 4), [0, 0, view, 1]);
    refs(out, 2);
    const got = variable.GetViews(0, 2);
    assert.equal(got[0], null);
    assert.equal(got[1], made.view);
    assert.equal(owner.reference(view, 2), got[1].release());
    return { view, object: made.view };
}

/** @param {Side} h @param {number} n */
function replay(h, n){
    const { commands, batch, d, dev, owner, words, bytes, uploads } = h;
    let cursor = 16;
    while (cursor < n)
    {
        const [op, size, start, count] = words(commands + cursor, 4);
        const data = commands + cursor + 16;
        assert.ok(size > 0 && cursor + 16 + size <= n);
        if (op === 16)
        {
            const [number, index, pitch, slice, box, len] = words(data, 6);
            assert.deepEqual([index, pitch, slice, box, len], [0, 0, 0, 0, 224]);
            assert.deepEqual(bytes(data + 48, len), uploads.shift());
            const room = dev.required(d, 0, 16, len, 0);
            assert.equal(dev.command(d, 0, 16, ...span(data, size), ...span(batch, room), 0, 0), 0);
            const [, ticket, length, records] = words(batch, 4);
            assert.equal(length, room);
            assert.equal(owner.update(number, 0, 0, 0, 0, ...span(data + 48, len), 0, 0), 0);
            assert.deepEqual(bytes(h.pool, len), bytes(data + 48, len));
            assert.equal(dev.ack(d, ticket, records), 0);
        }
        else
        {
            assert.ok(op >= 100 && op <= 132);
            assert.equal(dev.set_slots(d, 0, op - 100, start, count, 0,
                ...span(data, size), 0, 0, 0), 0);
        }
        cursor += size + 16;
    }
    assert.equal(cursor, n);
    assert.equal(uploads.length, 0);
}

/** @param {Side} h @param {Effect} e @param {number} pass @param {number} i */
function execute(h, e, pass, i){
    const { commands, refused, fx, words, bytes, out } = h;
    const { w, ref, prop } = e;
    const js = ref.GetTechniqueByIndex(0).GetPassByIndex(i);
    const size = fx.apply_bytes(w, pass);
    assert.ok(size >= 16 && size < 32768);
    const serial = prop(ROOT, 8);
    const mask = new Uint8Array(76).fill(0x20);
    bytes(out, 76).set(mask);
    refused(3, ()=>fx.mask(w, pass, ...span(out, 75)));
    assert.equal(fx.mask(w, pass, ...span(out, 76)), js.ComputeStateBlockMask(mask));
    assert.deepEqual(bytes(out, 76), mask);
    refused(3, ()=>fx.apply(w, pass, 0, ...span(commands, size - 1)));
    refused(-2, ()=>fx.apply(w, pass, 0, ...span(h.kept, size)));
    const target = bytes(commands - 1, size + 2).fill(0xa6);
    assert.equal(fx.apply(w, pass, NONE, ...span(commands, size)), js.Apply(NONE));
    assert.equal(target[0], 0xa6);
    assert.equal(target.at(-1), 0xa6);
    assert.deepEqual(words(commands, 4), [0x46580001, size, h.d, serial + 1]);
    const snapshot = target.slice();
    replay(h, size);
    assert.deepEqual(target, snapshot);
    return snapshot;
}

/** @param {Side} h @param {Effect} e @param {ReturnType<typeof resources>} tex
 * @param {boolean} cleared */
function observe(h, e, tex, cleared){
    const { d, dev, js, words, out, fx } = h;
    const { w, lookup, ref, desc } = e;
    const pass = lookup(7, 0, lookup(6, 0));
    /** @param {number} id @param {number} [index] */
    function number(id, index = 0){
        assert.equal(fx.bindings(w, id, 0, index, 1, NONE, 0, 0, 0, ...span(out, 8)), 0);
        const [result, op] = words(out, 2);
        assert.equal(op, result ? 1 : 0);
        h.refs(out, 1);
        if (result)
        {
            assert.ok(dev.object_ref(d, result, 2) >= 1);
        }
        return result;
    }
    /** @param {number} k @param {number} start @param {number} count @param {number} n */
    function read(k, start, count, n){
        assert.equal(dev.read_slots(d, 0, k, start, count, 0, ...span(out, n * 4)), 0);
        return words(out, n);
    }
    /** @param {Child | null | undefined} object @param {number} id */
    function drop(object, id){
        if (object)
        {
            assert.equal(dev.object_ref(d, id, 2), object.release());
        }
        else
        {
            assert.equal(id, 0);
        }
    }
    /** @type {Bound} */
    const answer = {};
    for (const [name, k, method] of /** @type {const} */ ([
        ['r', 28, 'RSGetState'], ['b', 31, 'OMGetBlendState'], ['d', 32, 'OMGetDepthStencilState'],
    ]))
    {
        js[method](answer);
        const id = number(lookup(2, name));
        assert.equal(answer.state, ref.GetVariableByName(name).shape.slots[0].made);
        const more = k === 31 ? [...(answer.blendFactor ?? []).map(bits), answer.sampleMask]
            : k === 32 ? [answer.stencilRef] : [];
        assert.deepEqual(read(k, 0, 1, more.length + 1), [id, ...more]);
        drop(answer.state, id);
    }
    const show = ref.GetTechniqueByIndex(0).GetPassByIndex(0);
    /** @type {{ desc?: { variable: { shape: { slots: { made: Child | null }[] } },
     *     index: number } }} */
    const shader = {};
    for (const [state, k, method] of /** @type {const} */ ([
        [6, 0, 'VSGetShader'], [7, 8, 'PSGetShader'], [8, 4, 'GSGetShader'],
    ]))
    {
        assert.equal(show.GetShaderDesc(state, shader), 0);
        assert.ok(shader.desc);
        const [id, index] = desc(pass, 2, 1, state);
        assert.equal(index, shader.desc.index);
        const unset = state === 7 && cleared;
        const expected = unset ? 0 : number(id, index);
        js[method](answer);
        assert.equal(answer.shader, unset ? null : shader.desc.variable.shape.slots[index].made);
        assert.deepEqual(read(k, 0, 1, 1), [expected]);
        drop(answer.shader, expected);
    }
    js.PSGetShaderResources(2, 4, answer);
    assert.deepEqual(read(10, 2, 4, 4), [0, tex.view, 0, tex.view]);
    assert.deepEqual(answer.views, [null, tex.object, null, tex.object]);
    drop(answer.views?.[1], tex.view);
    drop(answer.views?.[3], tex.view);
    js.PSGetSamplers(1, 1, answer);
    const sampler = number(lookup(2, 's'));
    assert.deepEqual(read(9, 1, 1, 1), [sampler]);
    assert.equal(answer.samplers?.[0], ref.GetVariableByName('s').shape.slots[0].made);
    drop(answer.samplers?.[0], sampler);
    js.PSGetConstantBuffers(3, 1, answer);
    const cb = number(lookup(1, 0));
    assert.deepEqual(read(11, 3, 1, 3), [cb, 0, 4096]);
    const buffer = ref.buffers()[0];
    assert.equal(answer.buffers?.[0], buffer.override ?? buffer.gpu);
    drop(answer.buffers?.[0], cb);
    js.GSGetConstantBuffers(7, 1, answer);
    assert.deepEqual(read(7, 7, 1, 3), [cb, 0, 4096]);
    assert.equal(answer.buffers?.[0], buffer.override ?? buffer.gpu);
    drop(answer.buffers?.[0], cb);
}

/** @param {Effect} e */
function backingStores(e){
    const { ref, lookup, desc } = e;
    /** @param {string} name */
    const store = name=>ref.GetVariableByName(name).shape.slots[0].desc;
    const r = store('r');
    assert.deepEqual(desc(lookup(2, 'r'), 10, 2), [r.FillMode, r.CullMode,
        +r.FrontCounterClockwise, r.DepthBias >>> 0, bits(r.DepthBiasClamp),
        bits(r.SlopeScaledDepthBias), +r.DepthClipEnable, +r.ScissorEnable,
        +r.MultisampleEnable, +r.AntialiasedLineEnable]);
    const s = store('s');
    assert.deepEqual(desc(lookup(2, 's'), 13, 2), [s.Filter, s.AddressU, s.AddressV, s.AddressW,
        bits(s.MipLODBias), s.MaxAnisotropy, s.ComparisonFunc, ...s.BorderColor.map(bits),
        bits(s.MinLOD), bits(s.MaxLOD)]);
    const b = store('b');
    const masks = new Uint32Array(Uint8Array.from(b.RenderTargetWriteMask).buffer);
    assert.deepEqual(desc(lookup(2, 'b'), 17, 2), [+b.AlphaToCoverageEnable,
        ...b.BlendEnable.map(Number), b.SrcBlend, b.DestBlend, b.BlendOp, b.SrcBlendAlpha,
        b.DestBlendAlpha, b.BlendOpAlpha, ...masks]);
    const d = store('d');
    assert.deepEqual(desc(lookup(2, 'd'), 13, 2), [+d.DepthEnable, d.DepthWriteMask, d.DepthFunc,
        +d.StencilEnable, d.StencilReadMask | d.StencilWriteMask << 8,
        ...Object.values(d.FrontFace), ...Object.values(d.BackFace)]);
}

/** @param {Side} h @param {Effect} e @param {number} pass @param {number} seed */
function application(h, e, pass, seed){
    const { w, prop, lookup, ref, desc } = e;
    const { js, fx, d, out, refused, write, commands, words, bytes } = h;
    const cb = lookup(1, 0);
    const tech = lookup(6, 0);
    const depth = lookup(2, 'd');
    const which = lookup(2, 'which');
    const tint = lookup(2, 'tint');
    const tex = resources(h, e);
    assert.equal(fx.values(w, which, 1, 2, 0, 1, ...write([0])),
        ref.GetVariableByName('which').SetValues('int', [0], 0, 1));
    refused(4, ()=>fx.apply(w, pass, 0, ...span(commands, 4096)));
    assert.equal(materialize(h, e), 8);
    backingStores(e);
    const lookupVertex = lookup(2, 'v');
    refused(0x8876086c | 0, ()=>fx.bindings(w, lookupVertex, 0, 0, 1, 2,
        0, 0, 0, ...span(out, 8)));
    const zero = desc(depth, 13, 2);
    assert.equal(zero[3], 0);
    const mask = new Uint8Array(76);
    bytes(out, 76).fill(0);
    assert.equal(fx.mask(w, tech, ...span(out, 76)),
        ref.GetTechniqueByIndex(0).ComputeStateBlockMask(mask));
    assert.deepEqual(bytes(out, 76), mask);
    assert.equal(fx.bindings(w, cb, 0, 0, 1, NONE, 0, 0, 0, ...span(out, 8)), 0);
    const [gpu] = words(out, 2);
    h.refs(out, 1);
    assert.equal(h.owner.hold(gpu, 0, ...span(out, 40)), 0);
    const ticket = words(out, 10)[7];
    refused(-4, ()=>fx.apply_bytes(w, pass));
    refused(-4, ()=>fx.apply(w, pass, 0, ...span(commands, 4096)));
    assert.equal(h.owner.done(ticket), 0);
    assert.equal(h.dev.object_ref(d, gpu, 2), 1);
    const first = execute(h, e, pass, 0);
    observe(h, e, tex, false);
    const shaderBytes = bytes(h.kept, 1);
    shaderBytes[0] ^= 1;
    refused(-3, ()=>fx.apply(w, pass, 0, ...span(commands, 4096)));
    shaderBytes[0] ^= 1;
    const second = execute(h, e, pass, 0);
    observe(h, e, tex, false);
    assert.equal(first.length - second.length, 64 + 224);
    assert.equal(prop(cb, 6), 0);
    const previous = bytes(commands - 1, second.length);
    assert.equal(fx.values(w, tint, 1, 1, 0, 1, ...write([bits(seed), 0, 0, bits(1)])),
        ref.GetVariableByName('tint').SetValues('float', [seed, 0, 0, 1], 0, 1));
    assert.deepEqual(previous, second);
    assert.equal(prop(cb, 6), 1);
    refused(4, ()=>fx.apply(w, pass, 0, ...span(commands, 4096)));
    assert.equal(fx.pending(w, 0), depth);
    assert.equal(desc(depth, 13, 2)[3], NONE);
    assert.equal(materialize(h, e), 1);
    backingStores(e);
    for (const index of [1, 9, 0])
    {
        assert.equal(fx.values(w, which, 1, 2, 0, 1, ...write([index])),
            ref.GetVariableByName('which').SetValues('int', [index], 0, 1));
        const valuesNow = desc(pass, 10);
        assert.equal(valuesNow[4], index);
        assert.deepEqual(valuesNow.slice(5), [0xabcdef, bits(-seed / 2), bits(-0), bits(-0),
            bits(-0.5)]);
        execute(h, e, pass, 0);
        observe(h, e, tex, false);
        execute(h, e, lookup(7, 1, tech), 1);
        observe(h, e, tex, true);
    }
    const user = makeBuffer(h, 1024);
    /** @type {Bound} */
    const made = {};
    assert.equal(js.CreateBuffer({ ByteWidth: 224, Usage: 0, BindFlags: 4, CPUAccessFlags: 0,
        MiscFlags: 0 }, null, made), 0);
    assert.ok(made.resource);
    for (const id of [user, 0])
    {
        const src = write([id]);
        assert.equal(fx.bindings(w, cb, 1, 0, 1, NONE, ...src, ...span(out, 16)),
            ref.GetConstantBufferByIndex(0).SetConstantBuffer(id ? made.resource : null));
        h.refs(out, 2);
        if (id)
        {
            assert.equal(fx.values(w, which, 1, 2, 0, 1, ...write([1])),
                ref.GetVariableByName('which').SetValues('int', [1], 0, 1));
        }
        execute(h, e, pass, 0);
        assert.equal(prop(cb, 6), Number(!!id));
        observe(h, e, tex, false);
    }
    assert.equal(h.owner.reference(user, 2), made.resource.release());
    assert.equal(execute(h, e, lookup(7, 2, tech), 2).length, 18);
    assert.deepEqual(words(commands, 2), [0x46580001, 16]);
    observe(h, e, tex, false);
    js.ClearState();
    assert.equal(h.dev.command(d, 0, 23, 0, 0, 0, 0, 0, 0, 0, 0), 0);
}

/** @param {Side} h @param {number} seed */
function program(h, seed){
    const e = open(h, fixture(seed, seed === 9));
    const { prop, ref, lookup, desc, w } = e;
    const retained = reflection(h, e);
    const tech = lookup(6, 0);
    const pass = lookup(7, 0, tech);
    exerciseValues(h, e, seed);
    if (seed === 1)
    {
        expressions(h, e);
    }
    application(h, e, pass, seed);
    assert.equal(prop(ROOT, 6), ref.Optimize());
    assert.equal(prop(ROOT, 3), +ref.IsOptimized());
    assert.equal(lookup(6, 'Render'), 14);
    assert.equal(lookup(7, 'show', tech), 15);
    assert.equal(lookup(7, 0, tech), pass);
    assert.equal(lookup(5, 0, pass), 0);
    assert.equal(prop(retained, 0), 1);
    assert.deepEqual(desc(pass, 10).slice(0, 2), [NONE, 0]);
    assert.deepEqual(desc(lookup(2, 'v'), 7, 3).slice(2), [NONE, 0, NONE, 0, 0]);
    assert.equal(prop(ROOT, 7), ref.addRef());
    assert.equal(h.fx.release(w, ...span(h.out, 4)), 0);
    assert.equal(h.words(h.out, 1)[0], ref.release());
    close(h, e);
    assert.equal(h.owner.children(), 0);
}

for (const width of ['i32', 'i64'])
{
    test(`effect10, FX10 programs through both W6 devices, Cellar ${width}`, async()=>{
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
            for (const version of [10, 11])
            {
                const h = harness(run, base, version);
                invalid(h);
                pooled(h);
                lastChild(h);
                semantics(h);
                for (let seed = 1; seed <= 9; seed++)
                {
                    program(h, seed);
                }
                h.engine.release();
                h.owner.dispose();
                assert.equal(h.js.release(), 0);
            }
        }
        finally
        {
            run.close();
        }
    });
}
