/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deviceRooms } from '../../cache/testing.fixture.js';
import { D3DFMT_INDEX } from '../d3d8/constants.js';
import {
    D3DERR_DEVICELOST, D3DERR_DEVICENOTRESET, D3DERR_DEVICEREMOVED,
    D3DERR_INVALIDCALL as INVALID, D3DFMT, D3DPOOL, D3DRS, D3DRTYPE, D3DSWAPEFFECT,
} from '../d3d9/constants.js';
import { declarationEnd } from '../d3d9/declaration.js';
import { createDirect3D9, D3DCREATE } from '../d3d9/device.js';
import { IDIRECT3DDEVICE9_SLOTS } from '../d3d9/interfaces.js';
import { CONSTANT_FILE } from '../d3d9/shader.js';
import { D3DSBT } from '../d3d9/stateblock.js';
import { D3DPRESENT_PARAMETERS9, D3DPRESENT_PARAMETERS9_64 } from '../seam/structs.js';
import { world } from './memory.fixture.js';

/** @typedef {Awaited<ReturnType<typeof world>>} World */
/** @typedef {Parameters<ReturnType<typeof createDirect3D9>['CreateDevice']>[1]} DeviceOut */
/** @typedef {import('../d3d9/stateblock.js').StateBlock} Block */
/** @typedef {import('../d3d9/declaration.js').VertexElement} Element9 */
/** @typedef {import('../d3d9/declaration.js').VertexDeclaration} Declaration */
/** @typedef {import('../d3d9/shader.js').Shader} Shader */
/** @typedef {{ addRef(): number, release(): number, refCount: number, destroyed: boolean,
 *     counter: { held: number } }} Bound */
/** @typedef {'VertexShader' | 'PixelShader' | 'VertexDeclaration' | 'Texture' | 'Indices'
 *     | 'StreamSource'} Binding */
/** @typedef {{ name: string, width: number, limit: number }} Bank */
const D = Object.fromEntries(IDIRECT3DDEVICE9_SLOTS.map(([name], i)=>[name, i + 3]));
const HIGH = 2 ** 32;
const GUARD = 0xa5;
const BASE = 5;
const DATA = 37;
const special = [0, 0x80000000, 0x7f801234, 0xffc56789, 0xffffffff, 2, 1, 0x7f800000];
const stages = [0, 1, 7, 8, 15, 16, 255, 256, 257, 260, 261, 0xffffffff];

/** @param {Element9[]} elements */
function encode(elements){
    const words = new Uint32Array(2 * elements.length);
    for (const [i, e] of elements.entries())
    {
        words[i * 2] = e.Stream | e.Offset << 16;
        words[i * 2 + 1] = e.Type | e.Method << 8 | e.Usage << 16 | e.UsageIndex << 24;
    }
    return words;
}

/** @param {Uint32Array} words */
function bytes(words){
    return new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
}

/** @param {number} seed */
function random(seed){
    return (limit = HIGH)=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / HIGH * limit);
    };
}

// Names are paired only on creation or the first return of an implicit declaration.
// All binding and recording decisions on the reference path are the real device's.
class Pair {
    /** @param {World} env */
    constructor(env, ex = false, flags = 0, extended = false, model = 0x300){
        const { engine, frame, lo, hi, out } = env;
        const version = { major: model >>> 8, minor: model & 255 };
        const root = createDirect3D9({ ...deviceRooms(), extendedVertexFloats: extended,
            vertexShaderVersion: version, pixelShaderVersion: version, maxPointSize: 41 });
        /** @type {DeviceOut} */
        const made = {};
        assert.equal(root.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferWidth: 32,
            backBufferHeight: 24, backBufferFormat: D3DFMT.X8R8G8B8 }, made, flags, {}, ex), 0);
        assert.ok(made.device);
        assert.equal(engine.create(9, 0, 41, lo, hi, 32, 24, 6, 4, flags, +ex,
            +extended, model, model), 0);
        this.env = env;
        this.root = root;
        this.ref = made.device;
        this.id = out.getUint32(BASE, true);
        this.data = (frame.byteOffset + DATA) >>> 0;
        this.high = Math.floor((frame.byteOffset + DATA) / HIGH);
        /** @type {Map<Bound, number>} */
        this.names = new Map();
        /** @type {{ ref: Block, number: number }[]} */
        this.blocks = [];
        /** @type {Bank[]} */
        this.banks = [];
        for (const stage of /** @type {const} */ (['vertex', 'pixel']))
        {
            const prefix = stage === 'vertex' ? 'VertexShaderConstant' : 'PixelShaderConstant';
            const sizes = CONSTANT_FILE[stage];
            const extra = extended && stage === 'vertex'
                && (flags & (D3DCREATE.MIXED_VERTEXPROCESSING
                    | D3DCREATE.SOFTWARE_VERTEXPROCESSING)) !== 0;
            this.banks.push({ name: prefix + 'F', width: 4, limit: extra ? 2048 : sizes.floats },
                { name: prefix + 'I', width: 4, limit: sizes.ints },
                { name: prefix + 'B', width: 1, limit: sizes.bools });
        }
    }

    /** @param {Bound | null} value */
    number(value){
        if (!value)
        {
            return 0;
        }
        const id = this.names.get(value);
        assert.ok(id);
        return id;
    }

    /** @param {Bound} value */
    remember(value){
        const id = this.env.out.getUint32(BASE, true);
        assert.ok(id && ![...this.names.values()].includes(id));
        this.names.set(value, id);
        assert.equal(this.env.engine.object(this.id, id, 1), value.addRef());
        this.release(value);
        return id;
    }

    /** @param {Bound} value */
    release(value){
        assert.equal(this.env.engine.object(this.id, this.number(value), 2), value.release());
    }

    counts(){
        const { engine, frame, lo, hi, out } = this.env;
        for (const [ref, id] of this.names)
        {
            frame.fill(GUARD, 0, 16);
            const hr = engine.counts(this.id, id, lo, hi);
            assert.equal(hr, ref.destroyed ? INVALID : 0, 'lifetime ' + id);
            if (ref.destroyed)
            {
                assert.ok(frame.subarray(0, 16).every(byte=>byte === GUARD));
                continue;
            }
            assert.equal(out.getUint32(BASE, true), ref.refCount, 'public ' + id);
            assert.equal(out.getUint32(BASE + 4, true), ref.counter.held, 'bindings ' + id);
        }
        assert.equal(engine.device(this.id, 1), this.ref.addRef());
        assert.equal(engine.device(this.id, 2), this.ref.release());
        assert.equal(engine.recording(this.id), +this.ref.recording);
    }

    /** @param {number} kind @param {number} [pool] */
    resource(kind, pool = D3DPOOL.SYSTEMMEM){
        const { engine, lo, hi } = this.env;
        /** @type {{ buffer?: Bound, texture?: Bound }} */
        const made = {};
        const d = this.ref;
        const format = D3DFMT.A8R8G8B8;
        let hr;
        switch (kind)
        {
            case D3DRTYPE.TEXTURE:
                hr = d.CreateTexture(4, 4, 1, 0, format, pool, made);
                break;
            case D3DRTYPE.CUBETEXTURE:
                hr = d.CreateCubeTexture(4, 1, 0, format, pool, made);
                break;
            case D3DRTYPE.VOLUMETEXTURE:
                hr = d.CreateVolumeTexture(4, 4, 2, 1, 0, format, pool, made);
                break;
            case D3DRTYPE.VERTEXBUFFER:
                hr = d.CreateVertexBuffer(64, 0, 0, pool, made);
                break;
            default:
                hr = d.CreateIndexBuffer(64, 0, D3DFMT_INDEX.INDEX16, pool, made);
        }
        assert.equal(hr, 0);
        const object = made.buffer ?? made.texture;
        assert.ok(object);
        assert.equal(engine.resource(this.id, kind, pool, lo, hi), hr);
        const id = this.remember(object);
        assert.equal(engine.object(this.id, id, 10), kind);
        return object;
    }

    /** @param {string} method @param {Uint32Array} words @param {number} expected
     * @param {Bound | undefined} value */
    create(method, words, expected, value){
        const { engine, frame, lo, hi } = this.env;
        const size = DATA + words.byteLength + 5;
        frame.fill(GUARD, 0, size);
        frame.set(bytes(words), DATA);
        const wanted = frame.slice(0, size);
        assert.equal(engine.device(this.id, D[method], words.length, lo, hi,
            this.data, this.high, words.byteLength), expected, method);
        if (value)
        {
            new DataView(wanted.buffer).setUint32(BASE, this.remember(value), true);
        }
        else if (method.endsWith('Shader'))
        {
            wanted.fill(0, BASE, BASE + 4);
        }
        assert.deepEqual(frame.subarray(0, size), wanted, method);
    }

    /** @param {boolean} vertex @param {number[]} tokens */
    shader(vertex, tokens){
        const words = Uint32Array.from(tokens);
        const method = vertex ? 'CreateVertexShader' : 'CreatePixelShader';
        /** @type {{ shader?: Shader }} */
        const made = {};
        const hr = this.ref[method](words, made);
        this.create(method, words, hr, made.shader);
        if (made.shader)
        {
            this.readBack(made.shader);
        }
        return made.shader;
    }

    /** @param {Element9[]} elements */
    declare(elements){
        /** @type {{ declaration?: Declaration }} */
        const made = {};
        const hr = this.ref.CreateVertexDeclaration(elements, made);
        const words = encode([...elements, declarationEnd()]);
        this.create('CreateVertexDeclaration', words, hr, made.declaration);
        if (made.declaration)
        {
            this.readBack(made.declaration);
        }
        return made.declaration;
    }

    /** @param {Declaration | Shader} value */
    readBack(value){
        const { engine, out, frame, lo, hi } = this.env;
        const number = this.number(value);
        const shader = 'GetFunction' in value;
        const length = shader ? value.tokens.byteLength : 8 * (value.elements.length + 1);
        for (const room of [null, length - 1, length])
        {
            const size = DATA + length + 4;
            frame.fill(GUARD, 0, size);
            out.setUint32(BASE, room ?? 0, true);
            const wanted = frame.slice(0, size);
            /** @type {{ bytes?: number, tokens?: Uint32Array, count?: number,
             *     elements?: Element9[] }} */
            const held = {};
            const hr = shader ? value.GetFunction(held, room)
                : value.GetDeclaration(held, room !== null);
            const count = held.bytes ?? held.count;
            assert.ok(count);
            new DataView(wanted.buffer).setUint32(BASE, count, true);
            if (held.tokens || held.elements)
            {
                wanted.set(bytes(held.tokens ?? encode(held.elements ?? [])), DATA);
            }
            assert.equal(engine.object(this.id, number, 4, lo, hi, 4,
                room === null ? 0 : this.data, room === null ? 0 : this.high, length), hr);
            assert.deepEqual(frame.subarray(0, size), wanted);
        }
    }

    /** @param {Binding} family @param {Bound | null} value */
    bind(family, value, index = 0, offset = 0, stride = 0){
        const name = 'Set' + family;
        const indexed = family === 'Texture' || family === 'StreamSource';
        const expected = Reflect.apply(Reflect.get(this.ref, name), this.ref,
            indexed ? [index, value, offset, stride] : [value]);
        const number = this.number(value);
        assert.equal(this.env.engine.device(this.id, D[name], indexed ? index : number,
            indexed ? number : 0, offset, stride), expected, name);
    }

    /** @param {Binding} family */
    get(family, index = 0){
        const { engine, out, frame, lo, hi } = this.env;
        const name = 'Get' + family;
        const stream = family === 'StreamSource';
        /** @type {{ buffer?: Bound, texture?: Bound, shader?: Shader,
         *     declaration?: Declaration, offset?: number, stride?: number }} */
        const held = {};
        const hr = Reflect.apply(Reflect.get(this.ref, name), this.ref,
            stream || family === 'Texture' ? [index, held] : [held]);
        frame.fill(GUARD, 0, DATA);
        const wanted = frame.slice(0, DATA);
        const result = new DataView(wanted.buffer);
        assert.equal(engine.device(this.id, D[name], index, 0, 0, lo, hi), hr, name);
        const value = held.buffer ?? held.texture ?? held.declaration ?? held.shader ?? null;
        if (hr === 0)
        {
            if (held.declaration && !this.names.has(held.declaration))
            {
                assert.ok(held.declaration.fvf);
                this.remember(held.declaration);
            }
            result.setUint32(BASE, this.number(value), true);
            if (stream)
            {
                result.setUint32(BASE + 4, held.offset ?? 0, true);
                result.setUint32(BASE + 8, held.stride ?? 0, true);
            }
        }
        assert.deepEqual(frame.subarray(0, DATA), wanted, name + ' ' + index);
        if (value)
        {
            assert.equal(out.getUint32(BASE, true), this.number(value));
            // A getter can be the first public reference after a binding kept it alive.
            assert.equal(engine.device(this.id, 1), this.ref.addRef());
            assert.equal(engine.device(this.id, 2), this.ref.release());
            if (held.declaration)
            {
                this.readBack(held.declaration);
            }
            this.release(value);
        }
        return value;
    }

    /** @param {Bank} bank @param {number} start @param {number} count
     * @param {Uint32Array} [words] */
    constants(bank, start, count, words){
        const { engine, lo, hi, frame } = this.env;
        const name = (words ? 'Set' : 'Get') + bank.name;
        /** @type {{ values?: Uint32Array | Int32Array | Float32Array }} */
        const held = {};
        const data = words && (name.endsWith('F') ? new Float32Array(words.buffer)
            : name.endsWith('I') ? new Int32Array(words.buffer) : words);
        const expected = Reflect.apply(Reflect.get(this.ref, name), this.ref,
            data ? [start, data, count] : [start, count, held]);
        const length = words?.byteLength ?? held.values?.byteLength ?? 0;
        const size = length + BASE + 8;
        frame.fill(GUARD, 0, size);
        if (words)
        {
            frame.set(bytes(words), BASE);
        }
        const wanted = frame.slice(0, size);
        if (held.values)
        {
            wanted.set(new Uint8Array(held.values.buffer, held.values.byteOffset, length), BASE);
        }
        assert.equal(engine.device(this.id, D[name], start, count, 0, lo, hi, length),
            expected, name + ' ' + start + ' ' + count);
        assert.deepEqual(frame.subarray(0, size), wanted, name);
    }

    /** @param {number} index @param {number} [setting] */
    frequency(index, setting){
        const { engine, frame, lo, hi } = this.env;
        /** @type {{ frequency?: number }} */
        const held = {};
        const read = setting === undefined;
        const hr = read ? this.ref.GetStreamSourceFreq(index, held)
            : this.ref.SetStreamSourceFreq(index, setting);
        frame.fill(GUARD, 0, DATA);
        const wanted = frame.slice(0, DATA);
        if (held.frequency !== undefined)
        {
            new DataView(wanted.buffer).setUint32(BASE, held.frequency, true);
        }
        assert.equal(engine.device(this.id, read ? D.GetStreamSourceFreq : D.SetStreamSourceFreq,
            index, setting, 0, lo, hi), hr);
        assert.deepEqual(frame.subarray(0, DATA), wanted);
    }

    /** @param {number} value */
    fvf(value){
        assert.equal(this.env.engine.device(this.id, D.SetFVF, value), this.ref.SetFVF(value));
    }

    begin(){
        assert.equal(this.env.engine.device(this.id, D.BeginStateBlock),
            this.ref.BeginStateBlock());
    }

    /** @param {number} [type] */
    make(type){
        const { engine, lo, hi, out } = this.env;
        /** @type {{ block?: Block }} */
        const held = {};
        const expected = type === undefined ? this.ref.EndStateBlock(held)
            : this.ref.CreateStateBlock(type, held);
        out.setUint32(BASE, 0, true);
        assert.equal(engine.device(this.id, type === undefined
            ? D.EndStateBlock : D.CreateStateBlock, type, 0, 0, lo, hi), expected);
        const number = out.getUint32(BASE, true);
        if (held.block)
        {
            assert.ok(number);
            this.blocks.push({ number, ref: held.block });
        }
        else
        {
            assert.equal(number, 0);
        }
    }

    /** @param {number} index @param {'Apply' | 'Capture'} action */
    play(index, action){
        const { number, ref } = this.blocks[index];
        assert.equal(this.env.engine.block(this.id, number, action === 'Apply' ? 5 : 4),
            ref[action](), action);
        this.sweep();
    }

    drop(index = 0){
        const [{ number, ref }] = this.blocks.splice(index, 1);
        assert.equal(this.env.engine.block(this.id, number, 2), ref.release());
    }

    sweep(){
        const { engine, lo, hi, out } = this.env;
        /** @type {{ fvf?: number }} */
        const held = {};
        assert.equal(engine.device(this.id, D.GetFVF, 0, 0, 0, lo, hi), this.ref.GetFVF(held));
        assert.equal(out.getUint32(BASE, true), held.fvf);
        assert.equal(engine.device(this.id, D.GetSoftwareVertexProcessing),
            +this.ref.GetSoftwareVertexProcessing());
        assert.equal(engine.device(this.id, D.GetNPatchMode, 0, 0, 0, lo, hi), 0);
        assert.equal(out.getFloat32(BASE, true), this.ref.GetNPatchMode());
        this.get('VertexDeclaration');
        this.get('VertexShader');
        this.get('PixelShader');
        this.get('Indices');
        for (let i = 0; i < 16; i++)
        {
            this.get('Texture', i);
            this.get('StreamSource', i);
            this.frequency(i);
        }
        for (let i = 256; i <= 260; i++)
        {
            this.get('Texture', i);
        }
        for (const bank of this.banks)
        {
            this.constants(bank, 0, bank.limit);
        }
        this.counts();
    }

    close(){
        while (this.blocks.length)
        {
            this.drop();
        }
        for (const value of this.names.keys())
        {
            if (value.refCount)
            {
                this.release(value);
            }
            assert.equal(value.refCount, 0);
        }
        this.counts();
        assert.equal(this.env.engine.device(this.id, 2), this.ref.release());
        assert.equal(this.ref.refCount, 0);
        this.root.release();
    }
}

const xyz = { Stream: 0, Offset: 0, Type: 2, Method: 0, Usage: 0, UsageIndex: 0 };

/** @param {Pair} pair */
function programs(pair){
    const end = 0xffff;
    for (const vertex of [false, true])
    {
        const version = vertex ? 0xfffe0300 : 0xffff0300;
        for (const code of [
            [version, end, 0xabcdef],
            [version, 0x0002fffe, end, 0x0000fffe, 0x02000001, 0x800f0000, 0xa0e40000, end],
            [version, 0x05000051, 0xa00f0000, 0x411ffffe, end, 2, 3, end],
            [version, 0x03000001, 0x800f0000, 0xa0e427ff, 0xb0000000, end],
            [version, 0x0200001f, 0x80000000, 0x900f0000, end],
            [version, 0x0200001f, 0x80010000, 0x900f0000, end],
            [version, 0x02000001, 1, 2, end],
            [version, 0x1234, end], [version, 0x7ffffffe, end],
            [version, 0x02000001, 0x800f0000], [version], [0, end],
            [vertex ? 0xffff0200 : 0xfffe0200, end],
            [vertex ? 0xfffe0101 : 0xffff0104, 1, 0x800f0000, 0x90e40000, end],
        ])
        {
            pair.shader(vertex, code);
        }
        for (const model of [0x104, 0x200, 0x201, 0x300, 0x301])
        {
            for (const register of [0xa0000000, 0xf0000000, 0xe0000800])
            {
                for (const index of [0, 7, 8, 15, 16, 31, 32, 223, 224, 255, 256, 2047])
                {
                    const op = model < 0x200 ? 1 : 0x02000001;
                    const shader = pair.shader(vertex, [(version & 0xffff0000) | model, op,
                        0x800f0000, register | index, end]);
                    if (shader)
                    {
                        pair.release(shader);
                    }
                }
            }
        }
    }
    const elements = Array.from({ length: 64 }, (_, UsageIndex)=>({ ...xyz, UsageIndex }));
    for (const list of [[], [xyz], [{ ...xyz, Type: 3, Usage: 9 }], [xyz, xyz],
        [{ ...xyz, Stream: 16 }], [{ ...xyz, Method: 7 }], [{ ...xyz, Usage: 14 }],
        [{ ...xyz, Offset: 2 }], [{ ...xyz, Type: 17 }], elements, [...elements, xyz]])
    {
        const declaration = pair.declare(list);
        if (declaration)
        {
            pair.bind('VertexDeclaration', declaration);
            pair.sweep();
        }
    }
    for (const value of [2, 0, 0x4002, 4, 6, 8, 10, 12, 14, 0x8008, 0x1006,
        0xe4e408fe, 0x900, 0xffffffff, 2, 0x8008])
    {
        pair.fvf(value);
        pair.sweep();
    }
}

/** @param {Pair} pair */
function inputs(pair){
    const vs = pair.shader(true, [0xfffe0200, 0xffff]);
    const ps = pair.shader(false, [0xffff0200, 0xffff]);
    const declaration = pair.declare([xyz, { ...xyz, Stream: 1, Usage: 5 }]);
    assert.ok(vs && ps && declaration);
    const vb = pair.resource(D3DRTYPE.VERTEXBUFFER);
    const other = pair.resource(D3DRTYPE.VERTEXBUFFER);
    const ib = pair.resource(D3DRTYPE.INDEXBUFFER);
    const textures = [D3DRTYPE.TEXTURE, D3DRTYPE.CUBETEXTURE, D3DRTYPE.VOLUMETEXTURE]
        .map(kind=>pair.resource(kind));
    // cold: one collection of real JS objects for each differential program.
    return { vs, ps, declaration, vb, other, ib, textures };
}

/** @param {Pair} pair @param {number} n */
function change(pair, n){
    const { engine } = pair.env;
    const segments = n + 0.25;
    const bits = new Uint32Array(Float32Array.of(segments).buffer)[0];
    assert.equal(engine.device(pair.id, D.SetNPatchMode, bits), pair.ref.SetNPatchMode(segments));
    assert.equal(engine.device(pair.id, D.SetSoftwareVertexProcessing, n % 2),
        pair.ref.SetSoftwareVertexProcessing(!!(n % 2)));
    for (const bank of pair.banks)
    {
        const words = Uint32Array.from({ length: bank.width * bank.limit },
            (_, i)=>i < special.length ? special[i] : i * 31 + n);
        pair.constants(bank, 0, bank.limit, words);
    }
}

/** @param {Pair} pair */
function blocks(pair){
    const { vs, ps, vb, other, ib, textures, declaration } = inputs(pair);
    const bind = ()=>{
        pair.bind('VertexShader', vs);
        pair.bind('PixelShader', ps);
        pair.bind('VertexDeclaration', declaration);
        pair.bind('Indices', ib);
        pair.bind('StreamSource', vb, 15, 9, 44);
        pair.frequency(15, 0x80000002);
        for (const i of stages)
        {
            pair.bind('Texture', textures[i % 3], i);
        }
    };
    const replace = ()=>{
        pair.fvf(0x144);
        pair.bind('VertexShader', null);
        pair.bind('PixelShader', null);
        pair.bind('StreamSource', other, 15, 31, 12);
        pair.bind('Indices', null);
        pair.frequency(15, 3);
        for (const i of stages)
        {
            pair.bind('Texture', null, i);
        }
    };
    pair.sweep();
    for (const type of [D3DSBT.ALL, D3DSBT.PIXELSTATE, D3DSBT.VERTEXSTATE, 0])
    {
        bind();
        change(pair, 1);
        if (!type)
        {
            pair.begin();
            bind();
            change(pair, 1);
            pair.bind('Texture', textures[2], 260);
            pair.bind('StreamSource', vb, 0, 0x80000001, 0xffffffff);
            pair.bind('StreamSource', null, 0, 0, 0);
            pair.sweep();
        }
        pair.make(type || undefined);
        replace();
        change(pair, 2);
        pair.play(0, 'Apply');
        replace();
        pair.bind('VertexDeclaration', null);
        change(pair, 3);
        pair.play(0, 'Capture');
        bind();
        change(pair, 4);
        pair.play(0, 'Apply');
        pair.drop();
        pair.counts();
    }
    pair.begin();
    pair.bind('VertexDeclaration', null);
    pair.bind('Texture', textures[1], 257);
    pair.bind('Indices', ib);
    pair.bind('VertexShader', vs);
    pair.bind('PixelShader', ps);
    pair.bind('StreamSource', vb, 3, 5, 23);
    pair.make();
    replace();
    for (const value of [vs, ps, ib, vb, textures[1]])
    {
        pair.release(value);
    }
    pair.counts();
    pair.play(0, 'Apply');
    pair.drop();
    pair.sweep();
    pair.bind('StreamSource', null, 3);
    pair.bind('Texture', null, 257);
    replace();
    pair.counts();
}

/** @param {Pair} pair */
function edges(pair){
    for (const index of [0, 1, 15, 16, 0xffffffff])
    {
        for (const value of [0, 1, 0x3fffffff, 0x40000000, 0x80000000, 0xc0000000, 0xffffffff])
        {
            pair.frequency(index, value);
            pair.frequency(index);
        }
        pair.bind('StreamSource', null, index, 42, 43);
        pair.get('StreamSource', index);
    }
    for (const stage of stages)
    {
        pair.bind('Texture', null, stage);
        pair.get('Texture', stage);
    }
    for (const bank of pair.banks)
    {
        const last = bank.limit;
        for (const [start, count] of [[last, 0], [last - 1, 1], [last - 1, 2],
            [last + 1, 0], [0xffffffff, 1], [1, 0xffffffff]])
        {
            const values = new Uint32Array(count <= 2 ? count * bank.width : 0).fill(0xffffffff);
            pair.constants(bank, start, count, values);
            pair.constants(bank, start, count);
        }
    }
}

/** @param {Pair} pair @param {number} seed */
function seeded(pair, seed){
    const pick = random(seed);
    const { vs, ps, vb, other, ib, textures, declaration } = inputs(pair);
    pair.begin();
    for (let turn = 0; turn < 220; turn++)
    {
        const n = pair.blocks.length;
        const index = pick(18);
        const choice = pick(21);
        const present = pick(3) > 0;
        if (choice < 6)
        {
            const bank = pair.banks[choice];
            const start = pick(bank.limit + 2);
            const count = pick(5);
            const data = Uint32Array.from({ length: count * bank.width },
                ()=>pick(3) ? pick() : special[pick(special.length)]);
            pair.constants(bank, start, count, data);
            pair.constants(bank, start, count);
        }
        else if (choice === 6)
        {
            pair.bind('VertexDeclaration', present ? declaration : null);
        }
        else if (choice === 7)
        {
            pair.fvf(pick(2) ? pick() : 0x144);
        }
        else if (choice === 8)
        {
            pair.bind('VertexShader', present ? vs : null);
        }
        else if (choice === 9)
        {
            pair.bind('PixelShader', present ? ps : null);
        }
        else if (choice === 10)
        {
            pair.bind('StreamSource', present ? (pick(2) ? vb : other) : null,
                index, pick(), pick());
            pair.get('StreamSource', index);
        }
        else if (choice === 11)
        {
            pair.bind('Indices', present ? ib : null);
        }
        else if (choice === 12)
        {
            pair.frequency(index, pick());
            pair.frequency(index);
        }
        else if (choice <= 14)
        {
            const stage = stages[pick(stages.length)];
            pair.bind('Texture', present ? textures[pick(textures.length)] : null, stage);
            pair.get('Texture', stage);
        }
        else if (choice === 15)
        {
            pair.begin();
        }
        else if (choice <= 17)
        {
            if (n === 5)
            {
                pair.drop(pick(n));
            }
            pair.make(choice === 16 ? undefined : pick(3) + 1);
        }
        else if (n)
        {
            pair.play(pick(n), choice === 18 ? 'Capture' : 'Apply');
        }
        pair.counts();
    }
    if (pair.ref.recording)
    {
        pair.make();
    }
    pair.sweep();
    for (let index = 0; index < pair.blocks.length; index++)
    {
        pair.play(index, 'Apply');
    }
}

/** @param {Pair} pair */
function reset(pair){
    const { engine, frame, lo, hi } = pair.env;
    const { ref, id } = pair;
    const layout = hi ? D3DPRESENT_PARAMETERS9_64 : D3DPRESENT_PARAMETERS9;
    const { vb, vs, textures } = inputs(pair);
    const blocker = pair.resource(D3DRTYPE.VERTEXBUFFER, D3DPOOL.DEFAULT);
    pair.bind('StreamSource', blocker, 0, 3, 8);
    pair.bind('VertexShader', vs);
    pair.bind('Texture', textures[0], 257);
    pair.fvf(0x144);
    const implicit = pair.get('VertexDeclaration');
    change(pair, 3);
    for (const key of [D3DRS.ZENABLE, D3DRS.POINTSIZE_MAX, D3DRS.LIGHTING])
    {
        assert.equal(engine.device(id, D.SetRenderState, key, 42), ref.SetRenderState(key, 42));
    }
    const viewport = [2, 1, 25, 16, 0x3e800000, 0x3f000000];
    frame.set(bytes(Uint32Array.from(viewport)), BASE);
    assert.equal(engine.device(id, D.SetViewport, 0, 0, 0, lo, hi),
        ref.SetViewport({ X: 2, Y: 1, Width: 25, Height: 16, MinZ: 0.25, MaxZ: 0.5 }));
    frame.set(bytes(Uint32Array.of(17, 18)), BASE);
    assert.equal(engine.device(id, D.SetClipStatus, 0, 0, 0, lo, hi),
        ref.SetClipStatus({ ClipUnion: 17, ClipIntersection: 18 }));
    pair.make(D3DSBT.ALL);
    const record = ()=>{
        pair.begin();
        pair.bind('StreamSource', vb, 7, 42, 16);
        pair.bind('Texture', textures[2], 7);
        pair.bind('VertexShader', null);
        change(pair, 4);
    };
    const attempt = (swapEffect = 1, backBufferCount = 0, interval = 0, samples = 0)=>{
        const size = layout.SIZE + BASE + 5;
        frame.fill(GUARD, 0, size);
        frame.fill(0, BASE, BASE + layout.SIZE);
        const view = new DataView(frame.buffer, frame.byteOffset + BASE, layout.SIZE);
        view.setUint32(layout.BackBufferWidth, 54, true);
        view.setUint32(layout.BackBufferCount, backBufferCount, true);
        view.setUint32(layout.SwapEffect, swapEffect, true);
        view.setUint32(layout.Windowed, 1, true);
        view.setUint32(layout.PresentationInterval, interval, true);
        view.setUint32(layout.MultiSampleType, samples, true);
        view.setUint32(layout.Flags, 1, true);
        view.setUint32(layout.EnableAutoDepthStencil, 1, true);
        const wanted = frame.slice(0, size);
        const expected = ref.Reset({ swapEffect, backBufferCount, backBufferWidth: 54,
            backBufferHeight: 33, backBufferFormat: D3DFMT.X8R8G8B8, windowed: true,
            enableAutoDepthStencil: true, lockableBackBuffer: true,
            multiSampleType: samples, presentationInterval: interval });
        if (expected === 0)
        {
            wanted.set(bytes(Uint32Array.of(54, 33, D3DFMT.X8R8G8B8, backBufferCount || 1)),
                BASE);
        }
        assert.equal(engine.device(id, D.Reset, 42, 33, 0, lo, hi, layout.SIZE), expected);
        assert.deepEqual(frame.subarray(0, size), wanted);
        assert.equal(engine.device(id, D.TestCooperativeLevel), ref.TestCooperativeLevel());
        pair.sweep();
        /** @type {{ value?: number,
         *     viewport?: { X: number, Y: number, Width: number, Height: number },
         *     depthWords?: [number, number],
         *     status?: { ClipUnion: number, ClipIntersection: number },
         *     rect?: { left: number, top: number, right: number, bottom: number } }} */
        const held = {};
        for (const key of [D3DRS.ZENABLE, D3DRS.POINTSIZE_MAX, D3DRS.LIGHTING])
        {
            assert.equal(engine.device(id, D.GetRenderState, key, 0, 0, lo, hi),
                ref.GetRenderState(key, held));
            assert.equal(pair.env.out.getUint32(BASE, true), held.value);
        }
        assert.equal(engine.device(id, D.GetViewport, 0, 0, 0, lo, hi), ref.GetViewport(held));
        assert.ok(held.viewport && held.depthWords);
        const v = held.viewport;
        assert.deepEqual(frame.subarray(BASE, BASE + 24),
            bytes(Uint32Array.of(v.X, v.Y, v.Width, v.Height, ...held.depthWords)));
        assert.equal(engine.device(id, D.GetScissorRect, 0, 0, 0, lo, hi),
            ref.GetScissorRect(held));
        assert.ok(held.rect);
        const r = held.rect;
        assert.deepEqual(frame.subarray(BASE, BASE + 16),
            bytes(Uint32Array.of(r.left, r.top, r.right, r.bottom)));
        assert.equal(engine.device(id, D.GetClipStatus, 0, 0, 0, lo, hi), ref.GetClipStatus(held));
        assert.ok(held.status);
        assert.deepEqual(frame.subarray(BASE, BASE + 8),
            bytes(Uint32Array.of(held.status.ClipUnion, held.status.ClipIntersection)));
    };
    record();
    attempt(4);
    attempt(3, 2);
    attempt(1, 0, 3);
    attempt(1, 0, 1, 2);
    attempt();
    pair.release(blocker);
    if (!ref.recording)
    {
        record();
    }
    attempt(1, 1, 0x80000000);
    pair.fvf(0x144);
    assert.equal(pair.get('VertexDeclaration'), implicit);
    pair.play(0, 'Apply');
    attempt(5, 4);
    record();
    for (const restorable of [false, true])
    {
        ref.injectDeviceLoss(restorable);
        assert.equal(engine.loss(id, +restorable), 0);
        assert.equal(engine.device(id, D.TestCooperativeLevel), ref.TestCooperativeLevel());
        attempt();
    }
}

/** @param {World} env @param {boolean} ex */
function lostReset(env, ex){
    const pair = new Pair(env, ex);
    const { engine, arena, frame, lo, hi } = env;
    const { id, ref } = pair;
    const layout = hi ? D3DPRESENT_PARAMETERS9_64 : D3DPRESENT_PARAMETERS9;
    const mode = { backBufferWidth: 640, backBufferHeight: 480, backBufferCount: 1,
        backBufferFormat: D3DFMT.X8R8G8B8, swapEffect: D3DSWAPEFFECT.DISCARD, windowed: false };
    const vb = pair.resource(D3DRTYPE.VERTEXBUFFER);
    pair.bind('StreamSource', vb, 15, 8, 24);
    pair.make(D3DSBT.ALL);
    pair.begin();
    pair.bind('StreamSource', vb, 0, 4, 12);
    pair.release(vb);
    frame.fill(GUARD);
    frame.fill(0, BASE, BASE + layout.SIZE);
    const view = new DataView(frame.buffer, frame.byteOffset + BASE, layout.SIZE);
    view.setUint32(layout.BackBufferWidth, 641, true);
    view.setUint32(layout.BackBufferHeight, mode.backBufferHeight, true);
    view.setUint32(layout.BackBufferFormat, mode.backBufferFormat, true);
    view.setUint32(layout.BackBufferCount, mode.backBufferCount, true);
    view.setUint32(layout.SwapEffect, mode.swapEffect, true);
    const unmatched = frame.slice();
    /** @param {number} status */
    const cooperative = status=>{
        assert.equal(ref.TestCooperativeLevel(), status);
        assert.equal(engine.device(id, D.TestCooperativeLevel), status);
    };
    const attempt = (refused = 0, ready = layout.SIZE)=>
        engine.device(id, D.Reset, 0, 0, refused, lo, hi, ready);
    for (const lost of [false, true])
    {
        if (lost)
        {
            ref.injectDeviceLoss(false);
            assert.equal(engine.loss(id, 0), 0);
        }
        const state = arena.slice();
        cooperative(lost && !ex ? D3DERR_DEVICELOST : 0);
        // A null pointer never reaches the JS device. Reset() there is a valid call.
        assert.equal(engine.device(id, D.Reset), INVALID);
        assert.deepEqual(arena, state);
        assert.deepEqual(frame, unmatched);
        assert.equal(attempt(1, layout.SIZE - 1), engine.needBytes + layout.SIZE);
        assert.deepEqual(arena, state);
        assert.deepEqual(frame, unmatched);
        assert.equal(ref.RefuseReset(), INVALID);
        assert.equal(attempt(1), INVALID);
        assert.deepEqual(frame, unmatched);
        if (lost || ex)
        {
            assert.deepEqual(arena, state);
        }
        cooperative(ex ? 0 : lost ? D3DERR_DEVICELOST : D3DERR_DEVICENOTRESET);
    }
    view.setUint32(layout.BackBufferWidth, mode.backBufferWidth, true);
    const matched = frame.slice();
    const before = arena.slice();
    const error = ex ? D3DERR_DEVICEREMOVED : D3DERR_DEVICELOST;
    assert.equal(ref.Reset(mode), error);
    assert.equal(attempt(), error);
    assert.deepEqual(arena, before);
    assert.deepEqual(frame, matched);
    cooperative(ex ? 0 : D3DERR_DEVICELOST);
    assert.equal(engine.recording(id), 1);
    ref.injectDeviceLoss(true);
    assert.equal(engine.loss(id, 1), 0);
    cooperative(ex ? 0 : D3DERR_DEVICENOTRESET);
    assert.equal(ref.Reset(mode), 0);
    assert.equal(attempt(), 0);
    assert.deepEqual(frame, matched);
    cooperative(0);
    assert.equal(engine.recording(id), 0);
    pair.sweep();
    pair.play(0, 'Apply');
    pair.close();
}

/** @param {World} env */
function blockLifetime(env){
    const { engine, arena, frame, out, lo, hi } = env;
    const pair = new Pair(env);
    const { id, ref } = pair;
    const vb = pair.resource(D3DRTYPE.VERTEXBUFFER);
    const texture = pair.resource(D3DRTYPE.TEXTURE);
    pair.bind('StreamSource', vb, 0, 0, 12);
    pair.bind('Texture', texture, 0);
    pair.make(D3DSBT.ALL);
    pair.begin();
    pair.bind('StreamSource', vb, 15, 4, 24);
    pair.bind('Texture', texture, 260);
    pair.frequency(15, 0x80000002);
    pair.make();
    pair.release(vb);
    pair.release(texture);
    assert.equal(engine.device(id, 2), ref.release());
    assert.equal(ref.refCount, 2);
    pair.drop();
    assert.equal(ref.refCount, 1);
    const { number } = pair.blocks[0];
    // The only remaining device reference belongs to this block.
    const state = arena.slice();
    const before = frame.slice();
    assert.equal(engine.device(id, 2), INVALID);
    assert.equal(engine.block(id, number, 3, lo, hi, 3), engine.needBytes + 4);
    assert.deepEqual(frame, before);
    assert.deepEqual(arena, state);
    assert.equal(engine.block(id, number, 3, lo, hi), 0);
    assert.equal(out.getUint32(BASE, true), id);
    assert.equal(ref.addRef(), 2);
    pair.play(0, 'Apply');
    pair.play(0, 'Capture');
    assert.equal(pair.get('Texture', 260), texture);
    assert.equal(pair.get('StreamSource', 15), vb);
    pair.begin();
    pair.bind('Texture', texture, 260);
    pair.bind('StreamSource', vb, 15, 8, 16);
    pair.counts();
    assert.equal(engine.device(id, 2), ref.release());
    assert.equal(ref.refCount, 1);
    pair.drop();
    assert.equal(ref.refCount, 0);
    assert.ok(ref.destroyed && vb.destroyed && texture.destroyed);
    assert.equal(engine.recording(id), INVALID);
    assert.equal(engine.block(id, number, 5), INVALID);
    pair.root.release();
}

for (const wide of [false, true])
{
    const width = wide ? 'memory64' : 'memory32';
    test(`${width} shader and declaration validation, function bytes and cached FVF`, async t=>{
        const env = await world(wide, undefined, 65536);
        t.after(env.close);
        for (const model of [0x200, 0x300])
        {
            const pair = new Pair(env, false, D3DCREATE.MIXED_VERTEXPROCESSING,
                model === 0x300, model);
            programs(pair);
            pair.close();
        }
    });

    test(`${width} repeated shader and declaration creation reuses released pages`, async t=>{
        const env = await world(wide, { devices: 1, blocks: 1 }, 16384);
        t.after(env.close);
        const pair = new Pair(env);
        pair.make(D3DSBT.ALL);
        // A 2048-word shader fills 64 pages. Alternate exact reuse and a request that
        // must skip the live declaration. Together the cycles exceed the entire store.
        for (let i = 0; i < 33; i++)
        {
            const comment = Array.from({ length: 2045 }, (_, j)=>i * 2048 + j);
            const vs = pair.shader(true, [0xfffe0300, comment.length << 16 | 0xfffe,
                ...comment, 0xffff]);
            assert.ok(vs);
            const declaration = pair.declare([{ ...xyz, Offset: 4 * i }]);
            assert.ok(declaration);
            const old = pair.number(vs);
            pair.release(vs);
            assert.ok(vs.destroyed);
            if (i % 2)
            {
                comment.push(0xfeedface);
            }
            const ps = pair.shader(false, [0xffff0300, comment.length << 16 | 0xfffe,
                ...comment, 0xffff]);
            assert.ok(ps);
            assert.notEqual(pair.number(ps), old);
            assert.equal(env.engine.object(pair.id, old, 1), INVALID);
            pair.readBack(declaration);
            pair.release(declaration);
            pair.readBack(ps);
            pair.release(ps);
            assert.ok(declaration.destroyed && ps.destroyed);
        }
        pair.play(0, 'Apply');
        pair.close();
    });

    test(`${width} recorded and predefined registers, bindings and object survival`, async t=>{
        const env = await world(wide, undefined, 65536);
        t.after(env.close);
        for (const flags of [0, D3DCREATE.MIXED_VERTEXPROCESSING])
        {
            const pair = new Pair(env, false, flags, true);
            edges(pair);
            pair.begin();
            edges(pair);
            pair.make();
            pair.play(0, 'Apply');
            pair.drop();
            blocks(pair);
            pair.close();
        }
    });

    test(`${width} Reset during recording, device loss and state blocks across Reset`, async t=>{
        const env = await world(wide, undefined, 65536);
        t.after(env.close);
        for (const ex of [false, true])
        {
            const pair = new Pair(env, ex, D3DCREATE.MIXED_VERTEXPROCESSING, true);
            reset(pair);
            pair.close();
        }
    });

    test(`${width} null, unmatched and valid fullscreen Reset on lost D3D9 and Ex`, async t=>{
        const env = await world(wide, undefined, 65536);
        t.after(env.close);
        lostReset(env, false);
        lostReset(env, true);
    });

    test(`${width} saved blocks own the device through its last Release`, async t=>{
        const env = await world(wide, undefined, 65536);
        t.after(env.close);
        blockLifetime(env);
    });

    test(`${width} seeded D3D9 programs against the JS device and its state blocks`, async t=>{
        const env = await world(wide, undefined, 65536);
        t.after(env.close);
        for (let seed = 1; seed <= 12; seed++)
        {
            try
            {
                const pair = new Pair(env, false, seed % 2 ? D3DCREATE.SOFTWARE_VERTEXPROCESSING
                    : 0, true);
                seeded(pair, seed * 7919);
                pair.close();
            }
            catch (e){
                throw new Error('D3D9 binding program ' + seed, { cause: e });
            }
        }
    });
}
