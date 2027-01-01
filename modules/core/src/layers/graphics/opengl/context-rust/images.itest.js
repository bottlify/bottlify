/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GL } from '../constants.js';
import { readRows } from '../context-pixels.js';
import { numbers } from './context.fixture.js';
import { HIGH, INPUT, setup } from './objects.fixture.js';

/** @typedef {Awaited<ReturnType<typeof setup>>} Rig */
/** @typedef {ReturnType<Rig['context']>} Side */
/** @typedef {ReturnType<typeof driver>} Driver */

const OUT = 4099;
const FRAME = 8195;
const SCRATCH = 9101;
const RECORD = 12291;
const T = GL.TEXTURE_2D;
const ARRAY = 0x8c1a;
const MS = 0x9100;
const RG = 0x8dbd;
const U8 = GL.UNSIGNED_BYTE;
const COLOR = GL.COLOR_BUFFER_BIT;

/** @param {Rig} rig @param {Side} side @param {Side} peer */
function driver(rig, side, peer){
    const { owner, expected, actual, high, low } = rig;
    const directory = new Uint8Array(actual.buffer, rig.root, owner.directoryBytes);
    /** @param {string} name @param {...number} words */
    const raw = (name, ...words)=>owner.state[name](owner.stateRoot, ...words);
    /** @param {string} name @param {...number} words */
    const run = (name, ...words)=>raw(name, side.id, ...words);
    /** @param {number} offset @param {number} size */
    const grant = (offset, size)=>[low + offset, high, size];
    /** @param {Uint8Array | Int32Array | Float32Array} data */
    function send(data){
        const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        actual.set(bytes, INPUT);
        expected.set(bytes, INPUT);
        return grant(INPUT, bytes.length);
    }
    /** @param {string} name @param {number[]} args @param {number} answer
     * @param {boolean} [global] */
    function refuse(name, args, answer, global = false){
        const pages = [directory, side.state, peer.state, actual];
        const before = pages.map(page=>page.slice());
        for (let k = 0; k < 2; k++)
        {
            assert.equal((global ? raw : run)(name, ...args), answer, name);
            pages.forEach((page, i)=>assert.deepEqual(page, before[i], name));
            rig.compare();
        }
    }
    /** @param {string} name @param {number[]} args @param {unknown[]} [values]
     * @param {string} [method] */
    function call(name, args, values = args, method = name){
        const answer = side.js[method](...values);
        assert.equal(run(name, ...args), answer ?? 0, name + ' ' + args);
        side.error(name);
        rig.compare();
    }
    /** @param {string} name @param {number[]} args @param {unknown[]} [values] */
    function read(name, args, values = args){
        const data = side.js[name](...values);
        assert.ok(data === null || data instanceof Uint8Array, name);
        const length = data?.length ?? 0;
        assert.ok(length < 2048);
        expected.fill(0xc3, OUT - 2, OUT + 2048);
        actual.fill(0xc3, OUT - 2, OUT + 2048);
        if (data)
        {
            expected.set(data, OUT);
        }
        assert.equal(run(name, ...args, ...grant(OUT, length)), length, name + ' ' + args);
        side.error(name);
        rig.compare();
        return length;
    }
    /** @param {string} name @param {number[]} args @param {string} [method] */
    function query(name, args, method = name){
        const values = side.js[method](...args) ?? [];
        assert.ok(Array.isArray(values));
        const data = new DataView(expected.buffer, OUT);
        values.forEach((v, k)=>data.setInt32(k * 4, v, true));
        assert.equal(run(name, ...args, ...grant(OUT, 16)), values.length, name + ' ' + args);
        side.error(name);
        rig.compare();
    }
    /** @param {number} name @param {number} [level] */
    const rgba = (name, level = 0)=>read('glGetTextureImage', [name, level, GL.RGBA, U8, 2048]);
    /** @param {number} at @param {number} index */
    const word = (at, index)=>new DataView(actual.buffer, rig.base + at, 128)
        .getUint32(index * 4, true);
    // cold: two actual contexts and their independent oracle bytes for one gate.
    return { rig, side, peer, raw, run, grant, send, refuse, call, read, query, rgba, word };
}

/** @param {Driver} a @param {Driver} b */
function blocks(a, b){
    const [name] = a.side.generate('glGenTextures', 1);
    a.side.call('glBindTexture', [T, name]);
    b.side.call('glBindTexture', [T, name]);
    const upload = 'glCompressedTexImage2DARB';
    const get = 'glGetCompressedTexImageARB';
    const named = 'glGetCompressedTextureImage';
    const sub = 'glCompressedTexSubImage2DARB';
    const formats = [0x83f0, 0x83f1, 0x83f2, 0x83f3, 0x8c4c, 0x8c4d, 0x8c4e, 0x8c4f,
        0x8dbb, 0x8dbc, RG, 0x8dbe, 0x8e8c, 0x8e8d, 0x8e8e, 0x8e8f];
    const modes = [0, 1, 2, 6, 10, 14, 18, 22, 26, 30, 3, 7, 11, 15, 19, 31];
    a.call('glCompressedTexImage1DARB', [GL.TEXTURE_1D]);
    a.call('glCompressedTexSubImage1DARB', [GL.TEXTURE_1D]);
    const prefix = [T, 0, RG, 7, 5, 0, 64];
    const alias = b.side.state.byteOffset - 63;
    a.refuse(upload, [...prefix, ...a.grant(INPUT, 63)], -2);
    a.refuse(upload, [...prefix, alias >>> 0, Math.floor(alias / HIGH), 64], -2);
    a.refuse(upload, [...prefix, -32, -1, 64], -2);
    a.refuse(upload, [0, ...prefix, ...a.grant(INPUT, 64)], -1, true);
    a.side.state[0] ^= 1;
    try
    {
        a.refuse(upload, [...prefix, ...a.grant(INPUT, 64)], -1);
    }
    finally
    {
        a.side.state[0] ^= 1;
    }
    for (let seed = 0; seed < 4; seed++)
    {
        const pick = numbers(0x875a + seed);
        for (const f of formats)
        {
            const small = [0x83f0, 0x83f1, 0x8c4c, 0x8c4d, 0x8dbb, 0x8dbc];
            const stride = small.includes(f) ? 8 : 16;
            const size = stride * 4;
            const bytes = Uint8Array.from({ length: size }, ()=>pick(256));
            for (let i = 0; i < 4; i++)
            {
                if (f >= 0x8e8e)
                {
                    bytes[i * stride] = (bytes[i * stride] & 224) | modes[seed * 4 + i];
                }
                else if (f >= 0x8e8c)
                {
                    bytes[i * stride] = 1 << ((seed * 4 + i) % 8);
                }
            }
            const args = [T, 0, f, 7, 5, 0, size];
            a.call(upload, [...args, ...a.send(bytes)],
                [...args, seed & 1 ? a.rig.base + INPUT : bytes]);
            assert.equal(b.read(get, [T, 0]), size);
            assert.equal(b.read(named, [name, 0, size]), size);
            assert.equal(b.rgba(name), 7 * 5 * 4);
            b.query('glGetTexLevelParameteriv', [T, 0, GL.TEXTURE_COMPRESSED]);
            const box = { x: 4, y: 4, z: 0, width: 3, height: 1, depth: 1 };
            assert.equal(b.read('glGetCompressedTextureSubImage',
                [name, 0, 4, 4, 0, 3, 1, 1, stride], [name, 0, box, stride]), stride);
            const edge = bytes.slice(0, stride);
            const keys = [T, 0, 4, 4, 3, 1, f, stride];
            b.call(sub, [...keys, ...b.send(edge)], [...keys, edge]);
            a.read(get, [T, 0]);
            a.read(named, [name, 0, size]);
            a.rgba(name);
        }
    }
    b.refuse(get, [T, 0, ...b.grant(OUT, 63)], -2);
    b.read(get, [T, 0]);
    b.read(named, [name, 0, 63]);
    const current = a.run('pixelToken', T, 0);
    const pending = a.raw('pixelDevice', current);
    assert.ok(pending > current);
    b.refuse(named, [name, 0, 64, ...b.grant(OUT, 64)], -16);
    const region = [T, 0, 0, 0, 4, 4, 0x8e8f, 16];
    b.refuse(sub, [...region, ...b.grant(INPUT, 16)], -16);
    const supplied = b.side.js[get](T, 0);
    assert.ok(supplied instanceof Uint8Array);
    const retry = b.send(supplied);
    a.refuse('pixelSupply', [pending, ...a.grant(INPUT, 63)], -2, true);
    assert.equal(a.raw('pixelSupply', pending, ...retry), 1);
    assert.equal(b.read(named, [name, 0, 64]), 64);
    const row = supplied.slice(0, 16).reverse();
    b.call(sub, [...region, ...b.send(row)], [...region, row]);
    a.read(get, [T, 0]);
    const patch = Uint8Array.of(0x1f, 0xf8, 0xe0, 7, 0x1b, 0x6c, 0xb1, 0xc6);
    for (const f of [0x83f1, 0x8dbb])
    {
        const blank = new Uint8Array(16);
        const image = [T, 0, f, 8, 4, 0, 16];
        a.call(upload, [...image, ...a.send(blank)], [...image, blank]);
        const keys = [T, 0, 4, 0, 4, 4, f, 8];
        a.side.call('glNewList', [57, GL.COMPILE]);
        a.call(sub, [...keys, ...a.send(patch)], [...keys, a.rig.base + INPUT]);
        a.side.call('glEndList', []);
        a.send(blank);
        b.side.call('glCallList', [57]);
        assert.equal(a.rgba(name), 128);
        b.side.call('glDeleteLists', [57, 1]);
    }
    a.call('glTexParameteri', [T, GL.GENERATE_MIPMAP, 1]);
    const compressed = [T, 0, 0x83f1, 7, 5, 0, 32];
    const tiles = Uint8Array.from({ length: 32 }, (_, i)=>i * 17);
    a.call(upload, [...compressed, ...a.send(tiles)], [...compressed, tiles]);
    assert.equal(b.run('pixelComplete', T), Number(b.side.js.isTextureComplete(T)));
    assert.equal(b.rgba(name, 1), 24);
    assert.equal(b.rgba(name, 2), 4);
    b.read(get, [T, 1]);
    a.call('glTexParameteri', [T, GL.GENERATE_MIPMAP, 0]);
    const change = [T, 0, 0, 0, 4, 4, 0x83f1, 8];
    b.call(sub, [...change, ...b.send(patch)], [...change, patch]);
    a.call('glGenerateMipmap', [T]);
    assert.equal(b.rgba(name, 1), 24);
    assert.equal(b.rgba(name, 2), 4);
    for (const f of formats.slice(0, 4))
    {
        const args = [T, 0, f, 4, 4, 0, GL.RGBA, U8];
        const pixels = Uint8Array.from({ length: 64 }, (_, i)=>i * 13);
        a.call('glTexImage2D', [...args, ...a.send(pixels)], [...args, a.rig.base + INPUT]);
        b.read(get, [T, 0]);
    }
    // Punch-through blocks with zero or one texel contributing to the colour endpoints.
    const imageArgs = [T, 0, 0x83f1, 4, 4, 0, GL.RGBA, U8];
    for (const alpha of [127, 128])
    {
        const texels = new Uint8Array(64);
        texels.set([255, 0, 0, alpha]);
        a.call('glTexImage2D', [...imageArgs, ...a.send(texels)], [...imageArgs, texels]);
        assert.equal(b.read(get, [T, 0]), 8);
    }
    const [cube] = a.side.generate('glGenTextures', 1);
    a.side.call('glBindTexture', [GL.TEXTURE_CUBE_MAP, cube]);
    const first = GL.TEXTURE_CUBE_MAP_POSITIVE_X;
    for (let face = 0; face < 6; face++)
    {
        const keys = [first + face, 0, 0x83f1, 4, 4, 0, 8];
        const tile = new Uint8Array(8).fill(face + 1);
        a.call(upload, [...keys, ...a.send(tile)], [...keys, tile]);
    }
    b.refuse(named, [cube, 0, 48, ...b.grant(OUT, 47)], -2);
    assert.equal(b.read(named, [cube, 0, 48]), 48);
    const middle = [first + 2, 0, 0, 0, 4, 4, 0x83f1, 8];
    a.call(sub, [...middle, ...a.send(patch)], [...middle, patch]);
    for (const depth of [0, 3])
    {
        const box = { x: 0, y: 0, z: 1, width: 4, height: 4, depth };
        const limit = depth * 8;
        assert.equal(b.read('glGetCompressedTextureSubImage',
            [cube, 0, 0, 0, 1, 4, 4, depth, limit], [cube, 0, box, limit]), limit);
    }
    assert.deepEqual(b.rig.actual.slice(OUT, OUT + 24),
        new Uint8Array(24).fill(2, 0, 8).fill(4, 16));
}

/** @param {Driver} a @param {Driver} b */
function views(a, b){
    const [spare, root, view, second, copy] = a.side.generate('glGenTextures', 5);
    const filter = GL.TEXTURE_MAG_FILTER;
    a.side.call('glBindTexture', [T, spare]);
    a.call('glTexParameteri', [T, filter, GL.NEAREST]);
    a.side.call('glBindTexture', [ARRAY, root]);
    a.call('glTexStorage3D', [ARRAY, 2, RG, 8, 8, 3]);
    a.call('glTexParameteri', [ARRAY, filter, GL.NEAREST]);
    // The first free settings slot now precedes the source slot.
    a.side.vector('glDeleteTextures', [spare]);
    a.call('glTextureView', [view, T, root, RG, 1, 7, 1, 1]);
    a.side.call('glBindTexture', [T, view]);
    a.query('glGetTexParameteriv', [T, filter]);
    a.call('glTexParameteri', [T, filter, GL.LINEAR]);
    a.query('glGetTexParameteriv', [ARRAY, filter]);
    a.call('glTextureView', [second, T, view, GL.RGBA8, 0, 1, 0, 1]);
    a.call('glTextureView', [second, T, view, RG, 0, 1, 0, 1]);
    b.side.call('glBindTexture', [T, second]);
    b.query('glGetTexParameteriv', [T, filter]);
    for (const q of [0x82db, 0x82dc, 0x82dd, 0x82de, 0x82df, 0x912f])
    {
        b.query('glGetTexParameteriv', [T, q]);
    }
    const bytes = Uint8Array.from({ length: 48 }, (_, i)=>7 * i + 19);
    const args = [ARRAY, 1, 0, 0, 0, 4, 4, 3, RG, 48];
    a.call('glCompressedTexSubImage3DARB', [...args, ...a.send(bytes)], [...args, bytes]);
    assert.equal(b.read('glGetCompressedTexImageARB', [T, 0]), 16);
    const take = 'textureSnapshot';
    const size = b.run('textureSnapshotBytes', 0, T);
    assert.ok(size > 208 && size < 4096);
    assert.equal(b.run(take, 0, T, ...b.grant(RECORD, size)), size);
    const at = RECORD + b.word(RECORD, 5);
    const token = a.run('pixelToken', ARRAY, 1);
    assert.equal(b.word(at, 0), token);
    assert.equal(b.word(at, 1), 48);
    assert.equal(b.word(at, 2), 1);
    assert.equal(b.word(at, 12), 16);
    assert.equal(a.raw('pixelInfo', token, 9), 16);
    b.rig.expected.set(b.rig.actual.subarray(RECORD, RECORD + size), RECORD);
    const box = { x: 0, y: 0, z: 0, width: 4, height: 4, depth: 1 };
    const patch = bytes.slice(0, 16).reverse();
    const prefix = [2, second, 0];
    const keys = [...prefix, 0, 0, 0, 4, 4, 1, RG, 16];
    const sub = 'compressedTextureSubImage';
    b.refuse(sub, [...keys, ...b.grant(INPUT, 15)], -2);
    b.call(sub, [...keys, ...b.send(patch)], [...prefix, box, RG, 16, patch]);
    assert.equal(a.read('glGetCompressedTextureImage', [root, 1, 48]), 48);
    assert.deepEqual(a.rig.actual.slice(OUT + 16, OUT + 32), patch);
    assert.equal(a.rgba(root, 1), 192);
    assert.notEqual(a.run('pixelToken', ARRAY, 1), token);
    const address = a.raw('pixelInfo', token, 1) >>> 0;
    const base = address + HIGH * a.raw('pixelInfo', token, 2);
    assert.deepEqual(new Uint8Array(a.rig.actual.buffer, base, 48), bytes);
    assert.equal(a.raw('imagePlayed', b.word(RECORD, 2)), 1);
    b.side.call('glBindTexture', [ARRAY, copy]);
    const image = [ARRAY, 0, RG, 4, 4, 3, 0, 48];
    b.call('glCompressedTexImage3DARB', [...image, ...b.send(bytes)], [...image, bytes]);
    a.call('glCopyImageSubData', [view, T, 0, 0, 0, 0, copy, ARRAY, 0, 0, 0, 2, 4, 4, 1]);
    b.read('glGetCompressedTexImageARB', [ARRAY, 0]);
    a.side.vector('glDeleteTextures', [root, view]);
    b.read('glGetCompressedTextureImage', [second, 0, 16]);
    b.rgba(second);
    const bad = [T, 0, 1, 0, 3, 4, RG, 16];
    b.call('glCompressedTexSubImage2DARB', [...bad, ...b.send(patch)], [...bad, patch]);
    a.read('glGetCompressedTextureImage', [second, 0, 16]);
}

/** @param {Driver} a @param {Driver} b */
function snapshots(a, b){
    const [name] = a.side.generate('glCreateTextures', T, 1);
    a.side.call('glBindTexture', [T, name]);
    a.call('glTexStorage2D', [T, 1, GL.RGBA8, 4, 4]);
    const [sampler] = a.side.generate('glGenSamplers', 1);
    a.side.call('glBindSampler', [0, sampler]);
    const q = GL.TEXTURE_MIN_FILTER;
    b.call('glSamplerParameteri', [sampler, q, GL.LINEAR], [sampler, q, [GL.LINEAR]],
        'samplerParameter');
    a.query('glGetSamplerParameteriv', [sampler, q], 'getSamplerParameter');
    const values = [5, -6, 8, 42];
    const border = GL.TEXTURE_BORDER_COLOR;
    const set = [name, border, GL.INT, 0];
    a.call('textureParameterI', [...set, ...a.send(Int32Array.from(values))],
        [name, border, values]);
    const colour = b.side.js.getTextureParameter(name, border);
    assert.deepEqual(colour, values);
    assert.equal(b.run('textureParameterI', name, border, GL.INT, 1, ...b.grant(OUT, 16)), 4);
    b.rig.expected.set(new Uint8Array(Int32Array.from(values).buffer), OUT);
    b.rig.compare();
    const env = [0x2300, 0x2201];
    const tint = [1, 0.125, 0.5, 0.25];
    a.call('glTexEnvfv', [...env, ...a.send(Float32Array.from(tint))], [...env, tint]);
    a.call('glBindImageTexture', [1, name, 0, 0, 0, GL.READ_ONLY, GL.RGBA8],
        [1, name, 0, false, 0, GL.READ_ONLY, GL.RGBA8]);
    a.side.query('glGetIntegeri_v', [GL.IMAGE_BINDING_NAME, 1]);
    a.side.query('glGetIntegeri_v', [GL.IMAGE_BINDING_LAYERED, 1]);
    b.side.query('glGetIntegeri_v', [GL.IMAGE_BINDING_NAME, 1]);
    const token = a.run('pixelToken', T, 0);
    const take = 'textureSnapshot';
    const size = a.run('textureSnapshotBytes', 0, T);
    assert.ok(size > 208 && size < 4096);
    a.refuse(take, [0, T, ...a.grant(RECORD, size - 1)], -2);
    b.refuse(take, [1, 0, ...b.grant(RECORD, size)], -18);
    const { actual, expected } = a.rig;
    for (const i of [0, 1])
    {
        const at = RECORD + i * 4096;
        const target = i ? 0 : T;
        assert.equal(a.run(take, i, target, ...a.grant(at, size)), size);
        const row = a.word(at, 5);
        assert.equal(a.word(at, 0), 0x474c5401);
        assert.equal(a.word(at, 1), size);
        assert.equal(a.word(at, 2), i + 1);
        assert.equal(a.word(at, 3), i + 1);
        assert.equal(a.word(at, 4), a.side.id);
        assert.equal(a.word(at, 6), 80);
        assert.equal(a.word(at, 7), 1);
        assert.equal(a.word(at, 10), name);
        assert.equal(a.word(at, 12) !== 0, i === 0);
        const settings = a.word(at, 13);
        const envBytes = a.word(at, 14);
        assert.equal(row, 128 + 2 * settings + envBytes);
        const copy = new DataView(actual.buffer, a.rig.base + at + 128, row - 128);
        const lanes = [0, 1, 2, 3];
        assert.deepEqual(lanes.map(k=>copy.getFloat64(176 + 8 * k, true)), colour);
        if (!i)
        {
            assert.deepEqual([copy.getFloat64(settings + 24, true)],
                a.side.js.getSamplerParameter(sampler, q));
            assert.deepEqual(lanes.map(k=>copy.getFloat64(settings * 2 + 8 + k * 8, true)),
                a.side.js.glGetTexEnvfv(...env));
        }
        else
        {
            assert.equal(a.word(at, 19), GL.READ_ONLY);
            assert.equal(a.word(at, 20), GL.RGBA8);
        }
        assert.equal(row + 80, size);
        assert.equal(a.word(at + row, 0), token);
        assert.equal(a.word(at + row, 1), 64);
        assert.equal(a.word(at + row, 4), GL.RGBA8);
        expected.set(actual.subarray(at, at + size), at);
        a.rig.compare();
    }
    a.refuse('imagePlayed', [2], -17, true);
    a.refuse(take, [0, T, ...a.grant(RECORD + size - 1, size)], -2);
    assert.equal(a.raw('pixelRelease', token), 0);
    assert.equal(a.raw('pixelInfo', token, 4), 2);
    const low = a.raw('pixelInfo', token, 1) >>> 0;
    const held = new Uint8Array(actual.buffer, low + HIGH * a.raw('pixelInfo', token, 2), 64);
    const before = held.slice();
    const data = Uint8Array.from([1, 3, 5, 7]);
    const box = { x: 2, y: 1, z: 0, width: 1, height: 1, depth: 1 };
    const prefix = [2, name, 0];
    b.call('textureSubImage', [...prefix, 2, 1, 0, 1, 1, 1, GL.RGBA, U8, ...b.send(data)],
        [...prefix, box, GL.RGBA, U8, data]);
    assert.notEqual(a.run('pixelToken', T, 0), token);
    assert.deepEqual(held, before);
    a.rgba(name);
    b.side.vector('glDeleteTextures', [name]);
    assert.deepEqual(held, before);
    assert.equal(a.raw('imagePlayed', 1), 1);
    a.refuse('imagePlayed', [1], -17, true);
    assert.equal(a.raw('pixelInfo', token, 4), 1);
    assert.equal(a.raw('imagePlayed', 2), 1);
    assert.equal(a.raw('pixelInfo', token, 0), -1);
    a.rig.compare();
}

/** @param {Driver} a @param {Driver} b */
function queue(a, b){
    const [name] = a.side.generate('glCreateTextures', T, 1);
    a.side.call('glBindTexture', [T, name]);
    b.side.call('glBindTexture', [T, name]);
    a.call('glTexStorage2D', [T, 1, GL.RGBA8, 2, 1]);
    const size = a.run('textureSnapshotBytes', 0, T);
    const token = b.run('pixelToken', T, 0);
    const { actual, expected } = a.rig;
    assert.ok(size > 208 && RECORD + 33 * size <= actual.length);
    /** @param {Driver} owner @param {number} index */
    function issue(owner, index){
        const at = RECORD + index * size;
        assert.equal(owner.run('textureSnapshot', 0, T, ...owner.grant(at, size)), size);
        assert.equal(owner.word(at, 2), index + 1);
        assert.equal(owner.word(at, 4), owner.side.id);
        assert.equal(owner.word(at + owner.word(at, 5), 0), token);
        expected.set(actual.subarray(at, at + size), at);
        owner.rig.compare();
    }
    for (let k = 0; k < 32; k++)
    {
        issue(k % 2 ? a : b, k);
    }
    assert.equal(a.raw('pixelInfo', token, 4), 32);
    a.refuse('textureSnapshot', [0, T, ...a.grant(RECORD + 32 * size, size)], -13);
    b.refuse('imagePlayed', [32], -17, true);
    assert.equal(b.raw('imagePlayed', 1), 1);
    issue(a, 32);
    for (let seq = 2; seq <= 33; seq++)
    {
        assert.equal(b.raw('imagePlayed', seq), 1);
        assert.equal(a.raw('pixelInfo', token, 4), 33 - seq);
    }
    b.rgba(name);
}

/** @param {Driver} a @param {Driver} b */
function raster(a, b){
    const { side, rig, grant, send, refuse, call } = a;
    const frame = side.ref.framebuffer;
    const { expected, actual } = rig;
    const plane = grant(FRAME, 280);
    function capture(){
        expected.set(frame.bytes, FRAME);
        const depth = frame.depth;
        assert.ok(depth);
        expected.set(new Uint8Array(depth.buffer, depth.byteOffset, depth.byteLength), FRAME + 140);
    }
    /** @param {string} name @param {number[]} args @param {unknown[]} [values]
     * @param {string} [method] */
    function paint(name, args, values = args, method = name){
        const result = side.js[method](...values);
        capture();
        assert.equal(a.run(name, ...args, ...plane), result ?? 0, name);
        side.error(name);
        rig.compare();
    }
    capture();
    actual.set(expected.subarray(FRAME, FRAME + 280), FRAME);
    call('glClearColor', [0.25, 0.5, 0.75, 1]);
    call('glClearDepth', [0.875]);
    const both = COLOR | GL.DEPTH_BUFFER_BIT;
    refuse('glClear', [both, 0, 0, 0], -16);
    refuse('glClear', [both, ...grant(FRAME, 279)], -2);
    paint('glClear', [both]);
    paint('glClear', [-1]);
    paint('glClearBufferfi', [GL.DEPTH_STENCIL, 0, 0.75, 91]);
    const colour = [0.125, 0, 0.25, 1];
    side.call('glScissor', [1, 0, 5, 4]);
    side.call('glEnable', [GL.SCISSOR_TEST]);
    side.call('glColorMask', [1, 1, 0, 1]);
    const keys = [GL.COLOR, 0, GL.FLOAT];
    refuse('clearBuffer', [...keys, ...grant(FRAME - 15, 16), ...plane], -2);
    paint('clearBuffer', [...keys, ...send(Float32Array.from(colour))],
        [GL.COLOR, 0, colour, 'float']);
    side.call('glEnable', [GL.LIGHTING]);
    side.call('glEnable', [GL.LIGHT0]);
    call('glRasterPos3f', [0, 0, 0.5]);
    for (const q of [0xb04, 0xb07, 0xb09])
    {
        side.query('glGetDoublev', [q], 'glGetFloatv', 8, true);
    }
    side.call('glDisable', [GL.LIGHTING]);
    call('glRasterPos4f', [0, 0, 2, 1]);
    call('glBitmap', [4, 4, 0, 0, 2, 3]);
    side.check(0xb08);
    call('glRasterPos2f', [0, 0]);
    call('glBitmap', [4, 4, 0, 0, 1.25, -0.5]);
    side.query('glGetDoublev', [0xb07], 'glGetFloatv', 8, true);
    call('glBitmap', [-1, 0, 0, 0, 0, 0]);
    call('glAccum', [0x100, 1]);
    const draw = 'glDrawPixels';
    const args = [4, 3, GL.RGBA, U8];
    refuse(draw, [...args, ...grant(INPUT, 47), ...plane], -2);
    refuse(draw, [...args, ...grant(FRAME - 47, 48), ...plane], -2);
    refuse(draw, [...args, ...grant(INPUT, 48), ...grant(FRAME, 139)], -2);
    side.call('glEnable', [GL.DEPTH_TEST]);
    refuse(draw, [...args, ...grant(INPUT, 48), ...grant(FRAME, 279)], -2);
    const pick = numbers(0x7365);
    for (let k = 0; k < 16; k++)
    {
        const pixels = Uint8Array.from({ length: 48 }, ()=>pick(256));
        const values = [...args, pixels];
        call('glWindowPos3f', [k % 2 ? 5 : 1, k & 2 ? 4 : 0, pick(8) / 8]);
        call('glPixelZoom', [k % 2 ? -1 : 1.5, k & 2 ? -1 : 1]);
        if (k === 3)
        {
            side.call('glDisable', [GL.DEPTH_TEST]);
            side.call('glEnable', [GL.BLEND]);
            side.call('glBlendFunc', [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA]);
            side.call('glColorMask', [1, 1, 1, 1]);
        }
        if (k === 6)
        {
            side.call('glEnable', [GL.COLOR_LOGIC_OP]);
            side.call('glLogicOp', [GL.XOR]);
            side.call('glEnable', [GL.ALPHA_TEST]);
            call('glAlphaFunc', [GL.GREATER, 0.5]);
        }
        if (k === 10)
        {
            side.call('glDisable', [GL.COLOR_LOGIC_OP]);
            side.call('glDisable', [GL.ALPHA_TEST]);
            side.call('glDisable', [GL.BLEND]);
            const map = Float32Array.of(1, 0.75, 0.5, 0);
            call('glPixelMapfv', [0xc76, 4, ...send(map)], [0xc76, 4, rig.base + INPUT]);
            call('glPixelTransferf', [0xd10, 1]);
            call('glPixelTransferf', [0xd14, 0.75]);
        }
        paint(k % 2 ? draw : 'drawClientPixels', [...args, ...send(pixels)], values, draw);
    }
    call('glWindowPos3f', [1, 1, 0]);
    call('glPixelZoom', [1, 1]);
    const copy = [-1, 0, 6, 4, GL.COLOR];
    refuse('glCopyPixels', [...copy, ...grant(SCRATCH, 95), ...plane], -2);
    refuse('glCopyPixels', [...copy, ...grant(FRAME + 139, 96), ...plane], -2);
    expected.set(readRows(frame, -1, 0, 6, 4), SCRATCH);
    paint('glCopyPixels', [...copy, ...grant(SCRATCH, 96)], copy);
    paint('glCopyPixels', [0, 0, 2, 2, GL.DEPTH, 0, 0, 0], [0, 0, 2, 2, GL.DEPTH]);
    // A clipped, reversed device rectangle owns the same converted pixels as the window.
    side.call('glDisable', [GL.SCISSOR_TEST]);
    call('glWindowPos3f', [5, 0, 0.25]);
    call('glPixelZoom', [-1.5, 1.5]);
    const src = Uint8Array.from({ length: 48 }, ()=>pick(256));
    const input = [...args, ...send(src)];
    paint(draw, input, [...args, src]);
    const issue = 'imageDrawPixels';
    const size = a.run(issue, ...input, 0, 0, 0);
    assert.ok(size > 608 && size < 8192);
    refuse(issue, [...input, ...grant(RECORD, size - 1)], -2);
    refuse(issue, [...input, ...grant(INPUT + 47, size)], -2);
    assert.equal(a.run(issue, ...input, ...grant(RECORD, size)), size);
    assert.equal(a.word(RECORD, 3), 6);
    assert.equal(a.word(RECORD, 15), 5);
    assert.equal(a.word(RECORD, 16), 4);
    const pixels = RECORD + a.word(RECORD, 14);
    assert.deepEqual(actual.slice(pixels, RECORD + size), readRows(frame, 0, 0, 5, 4));
    expected.set(actual.subarray(RECORD, RECORD + size), RECORD);
    rig.compare();
    assert.equal(a.raw('imagePlayed', a.word(RECORD, 2)), 1);
    call('glPixelTransferf', [0xd10, 0]);
    call('glPixelTransferf', [0xd14, 1]);
    const [image] = side.generate('glCreateTextures', T, 1);
    side.call('glBindTexture', [T, image]);
    call('glTexStorage2D', [T, 1, GL.RGBA8, 4, 4]);
    const dest = [2, image, 0, 0, 0, 0, 1, 0, 4, 4];
    call('copyTextureSubImage', [...dest, ...plane], dest);
    assert.equal(b.rgba(image), 64);
}

/** @param {Driver} driverSide @param {number} fixed */
function sampleLevel(driverSide, fixed){
    const checks = [[GL.TEXTURE_WIDTH, 7], [GL.TEXTURE_HEIGHT, 5], [GL.TEXTURE_SAMPLES, 4],
        [GL.TEXTURE_FIXED_SAMPLE_LOCATIONS, fixed]];
    for (const [q, value] of checks)
    {
        driverSide.rig.actual.fill(0xc3, OUT, OUT + 4);
        driverSide.rig.expected.fill(0xc3, OUT, OUT + 4);
        driverSide.query('glGetTexLevelParameteriv', [MS, 0, q]);
        assert.equal(driverSide.word(OUT, 0), value, 'multisample query ' + q);
    }
}

/** @param {Driver} a @param {Driver} b */
function frames(a, b){
    const { side, call, rig } = a;
    const [source, other, variable] = side.generate('glCreateTextures', MS, 3);
    side.call('glBindTexture', [MS, source]);
    // Both public multisample entries compare the numeric GLboolean with zero.
    for (const samples of [0, 5, 4])
    {
        call('glTexImageMultisample', [MS, samples, GL.RGBA8, 7, 5, 1, 0]);
    }
    sampleLevel(a, 0);
    const storage = [4, GL.RGBA8, 7, 5, 1];
    for (const fixed of [1, 0])
    {
        call('glTexImageMultisample', [MS, ...storage, fixed]);
        sampleLevel(a, fixed);
    }
    call('glTexStorageMultisample', [MS, ...storage, 1]);
    sampleLevel(a, 1);
    b.call('glTextureStorageMultisample', [other, ...storage, 1]);
    b.call('glTextureStorageMultisample', [variable, ...storage, 0]);
    b.side.call('glBindTexture', [MS, other]);
    sampleLevel(b, 1);
    b.side.call('glBindTexture', [MS, variable]);
    sampleLevel(b, 0);
    const [frame] = side.generate('glGenFramebuffers', 1);
    const target = GL.FRAMEBUFFER;
    const point = GL.COLOR_ATTACHMENT0;
    /** @param {number} expected */
    function status(expected){
        assert.equal(side.call('glCheckFramebufferStatus', [target]), expected);
    }
    side.call('glBindFramebuffer', [target, frame], 'bindFramebuffer', [target, frame, false]);
    status(GL.FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT);
    const rect = [6, 0, 1, 4, -1, 1, 4, 5];
    const args = [...rect, COLOR, GL.NEAREST];
    const blit = 'glBlitFramebuffer';
    call(blit, [...args, 0, 0, 0], args);
    for (const level of [1, 0])
    {
        side.call('glFramebufferTexture2D', [target, point, MS, source, level],
            'framebufferTexture');
        status(level ? GL.FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT : GL.FRAMEBUFFER_COMPLETE);
    }
    const clear = 'imageClear';
    const clearSize = a.run(clear, COLOR, 0, 0, 0);
    assert.ok(clearSize > 608 && clearSize < 8192);
    a.refuse(clear, [COLOR, ...a.grant(RECORD, clearSize - 1)], -2);
    assert.equal(a.run(clear, COLOR, ...a.grant(RECORD, clearSize)), clearSize);
    assert.equal(a.word(RECORD, 3), 5);
    assert.equal(a.word(RECORD, 9), 4);
    assert.equal(a.word(RECORD, 15), COLOR);
    assert.equal(a.word(RECORD + 128, 0), a.run('pixelToken', MS, 0));
    assert.equal(a.word(RECORD + 128, 13), 4);
    assert.equal(a.word(RECORD + 128, 14), 1);
    rig.expected.set(rig.actual.subarray(RECORD, RECORD + clearSize), RECORD);
    rig.compare();
    assert.equal(b.raw('imagePlayed', a.word(RECORD, 2)), 1);
    const [root] = b.side.generate('glCreateTextures', ARRAY, 1);
    b.side.call('glBindTexture', [ARRAY, root]);
    b.call('glTexStorage3D', [ARRAY, 2, GL.RGBA8, 7, 5, 2]);
    const [view] = b.side.generate('glGenTextures', 1);
    b.call('glTextureView', [view, T, root, GL.RGBA8, 0, 1, 1, 1]);
    const attach = 'glFramebufferTexture2D';
    side.call(attach, [target, point + 1, T, view, 0], 'framebufferTexture');
    side.vector('glDrawBuffers', [point, point + 1]);
    status(GL.FRAMEBUFFER_COMPLETE);
    a.refuse(clear, [COLOR, ...a.grant(RECORD, clearSize)], -18);
    assert.equal(a.raw('pixelInfo', a.run('pixelToken', MS, 0), 4), 0);
    side.call(attach, [target, point + 1, T, view, 1], 'framebufferTexture');
    status(GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT);
    side.call('glFramebufferTexture', [target, point + 1, root, 0]);
    status(GL.FRAMEBUFFER_INCOMPLETE_LAYER_TARGETS);
    side.call(attach, [target, point + 1, MS, variable, 0], 'framebufferTexture');
    status(GL.FRAMEBUFFER_COMPLETE);
    a.refuse(clear, [COLOR, ...a.grant(RECORD, clearSize)], -18);
    assert.equal(a.raw('pixelInfo', a.run('pixelToken', MS, 0), 4), 0);
    assert.equal(b.raw('pixelInfo', b.run('pixelToken', MS, 0), 4), 0);
    side.call(attach, [target, point + 1, MS, other, 0], 'framebufferTexture');
    status(GL.FRAMEBUFFER_COMPLETE);
    assert.equal(a.run(clear, COLOR, ...a.grant(RECORD, clearSize)), clearSize);
    assert.equal(a.word(RECORD, 7), 2);
    assert.equal(a.word(RECORD + 128, 0), a.run('pixelToken', MS, 0));
    assert.equal(a.word(RECORD + 208, 0), a.run('pixelNamedToken', other, 0, 0));
    assert.equal(a.word(RECORD + 208, 13), 4);
    assert.equal(a.word(RECORD + 208, 14), 1);
    rig.expected.set(rig.actual.subarray(RECORD, RECORD + clearSize), RECORD);
    rig.compare();
    assert.equal(b.raw('imagePlayed', a.word(RECORD, 2)), 1);
    const draw = GL.DRAW_FRAMEBUFFER;
    side.call('glBindFramebuffer', [draw, 0], 'bindFramebuffer', [draw, 0, false]);
    const named = 'glBlitNamedFramebuffer';
    call(named, [frame, 0, ...args, 0, 0, 0], [frame, 0, args]);
    const bad = [...rect, GL.DEPTH_BUFFER_BIT, GL.LINEAR];
    call(blit, [...bad, 0, 0, 0], bad);
    const bytes = 288;
    a.refuse(blit, [...args, ...a.grant(RECORD, bytes - 1)], -2);
    const token = a.run('pixelToken', MS, 0);
    assert.ok(token > 0);
    side.js[blit](...args);
    assert.equal(a.run(blit, ...args, ...a.grant(RECORD, bytes)), bytes);
    side.error(blit);
    assert.equal(a.word(RECORD, 3), 4);
    assert.equal(a.word(RECORD, 7), 1);
    rect.forEach((value, k)=>assert.equal(a.word(RECORD, 10 + k) | 0, value));
    assert.equal(a.word(RECORD + 128, 0), token);
    assert.equal(a.word(RECORD + 128, 13), 4);
    assert.equal(a.word(RECORD + 128, 14), 1);
    assert.equal(a.word(RECORD + 208, 6), 7);
    rig.expected.set(rig.actual.subarray(RECORD, RECORD + bytes), RECORD);
    rig.compare();
    assert.equal(a.raw('pixelInfo', token, 4), 1);
    assert.equal(b.raw('imagePlayed', a.word(RECORD, 2)), 1);
    assert.equal(a.raw('pixelInfo', token, 4), 0);
}

for (const high of [0, 1])
{
    for (const program of [blocks, views, snapshots, queue, raster, frames])
    {
        test('GL image ' + program.name + ' memory' + (high ? 64 : 32), async t=>{
            const rig = await setup(high);
            const a = rig.context();
            const b = rig.context();
            /** @type {unknown[]} */
            const errors = [];
            let done = false;
            try
            {
                assert.equal(a.rust('shareLists', b.id), 1);
                b.ref.shareLists(a.ref);
                for (const [name, entry] of Object.entries(rig.owner.images))
                {
                    assert.equal(entry, rig.owner.state[name], name);
                }
                assert.equal(Object.keys(rig.owner.images).length, 33);
                program(driver(rig, a, b), driver(rig, b, a));
                rig.compare();
                done = true;
            }
            finally
            {
                for (const close of [()=>a.close(), ()=>b.close(), drain, ()=>rig.close()])
                {
                    try
                    {
                        close();
                    }
                    catch (e){
                        errors.push(e);
                    }
                }
                if (!done)
                {
                    for (const e of errors)
                    {
                        t.diagnostic('GL image cleanup failed after assertion: ' + String(e));
                    }
                }
            }
            if (errors.length)
            {
                throw new AggregateError(errors, 'GL image cleanup failed');
            }

            function drain(){
                if (!done)
                {
                    for (let seq = 1; seq <= 33; seq++)
                    {
                        rig.owner.images.imagePlayed(rig.owner.stateRoot, seq);
                    }
                }
            }
        });
    }
}
