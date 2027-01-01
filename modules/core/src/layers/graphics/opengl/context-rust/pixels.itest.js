/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GL } from '../constants.js';
import { packImage } from '../context-pixels.js';
import { TEX } from '../formats.js';
import { LEGACY } from '../legacy-state.js';
import { numbers } from './context.fixture.js';
import { HIGH, setup } from './objects.fixture.js';

/** @typedef {Awaited<ReturnType<typeof setup>>} Rig */
/** @typedef {ReturnType<Rig['context']>} Side */
/** @typedef {ReturnType<typeof createPixelPair>} Pair */
/** @typedef {import('../objects.js').TextureObject} Texture */
/** @typedef {{textureBoundAt: (unit: number, target: number) => Texture | null,
 *     bufferTextureAt: (unit: number) => Texture | null}} Textures */

const SRC = 4099;
const OUT = 32771;
const FRAME = 62003;
const ROOM = 28000;
const FLAT = GL.TEXTURE_2D;
const ONE = GL.TEXTURE_1D;
const VOL = GL.TEXTURE_3D;
const FACE = GL.TEXTURE_CUBE_MAP_POSITIVE_X;
const CUBE = GL.TEXTURE_CUBE_MAP;
const U8 = GL.UNSIGNED_BYTE;
const RGBA = GL.RGBA;
const PACK = GL.PIXEL_PACK_BUFFER;
const UNPACK = GL.PIXEL_UNPACK_BUFFER;

/** Create the reference and wasm calls once at program setup. @param {Rig} rig */
function createPixelPair(rig){
    const a = rig.context();
    const { expected, actual, base, low, high, owner, covered } = rig;
    const { js, id } = a;
    const textures = /** @type {Textures} */ (/** @type {unknown} */ (a.ref.side));
    const root = owner.pixelRoot;
    const directory = new Uint8Array(actual.buffer, rig.root, owner.directoryBytes);
    assert.equal(root * 4, rig.root);
    const input = [low + SRC, high, ROOM];
    const output = [low + OUT, high, ROOM];
    const frame = [low + FRAME, high, 140];

    /** @param {string} name @param {...number} args */
    function raw(name, ...args){
        covered.add(name);
        return owner.pixels[name](root, ...args);
    }
    /** @param {string} name @param {...number} args */
    const rust = (name, ...args)=>raw(name, id, ...args);

    /** @param {string} name @param {number[]} args @param {number} status
     * @param {boolean} [shared] @param {Side} [peer] */
    function refuse(name, args, status, shared = false, peer){
        const places = [directory, a.state, actual];
        if (peer)
        {
            places.push(peer.state);
        }
        const before = places.map(place=>place.slice());
        for (let trial = 0; trial < 2; trial++)
        {
            assert.equal((shared ? raw : rust)(name, ...args), status, name);
            places.forEach((v, k)=>assert.deepEqual(v, before[k], name));
            rig.compare();
        }
    }

    /** @param {string} name @param {number[]} args @param {string} [method]
     * @param {unknown[]} [values] */
    function call(name, args, method = name, values = args){
        const answer = js[method](...values);
        const label = `${name}(${args})`;
        assert.equal(rust(name, ...args), answer ?? 0, label);
        a.error(label);
        rig.compare();
    }

    /** @param {string} name @param {number[]} args @param {number[]} [ptr] */
    function upload(name, args, ptr = input){
        call(name, [...args, ...ptr], name, [...args, ptr[0] + ptr[1] * HIGH]);
    }

    /** @param {string} method @param {...number} args */
    function scalar(method, ...args){
        const answer = js[method](...args);
        assert.ok(Array.isArray(answer), method);
        return Number(answer[0]);
    }

    /** @param {string} name @param {number[]} args @param {string} [method] */
    function query(name, args, method = name){
        const answer = js[method](...args) ?? [];
        assert.ok(Array.isArray(answer));
        actual.fill(0x43, OUT - 1, OUT + 17);
        expected.fill(0x43, OUT - 1, OUT + 17);
        const view = new DataView(expected.buffer, OUT);
        answer.forEach((value, k)=>{
            if (name.endsWith('fv'))
            {
                view.setFloat32(k * 4, value, true);
            }
            else
            {
                view.setInt32(k * 4, value, true);
            }
        });
        assert.equal(rust(name, ...args, ...output), answer.length, `${name} ${args}`);
        a.error(name);
        rig.compare();
    }

    /** @param {string} name @param {number[]} args @param {unknown} answer
     * @param {number[]} [source] */
    function bytes(name, args, answer, source = []){
        assert.ok(answer === null || answer instanceof Uint8Array, name);
        const length = answer?.length ?? 0;
        assert.ok(length <= ROOM);
        expected.fill(0x9b, OUT - 3, OUT + ROOM + 1);
        actual.fill(0x9b, OUT - 3, OUT + ROOM + 1);
        if (answer)
        {
            expected.set(answer, OUT);
        }
        const label = `${name} ${args}`;
        assert.equal(rust(name, ...args, ...output, ...source), length, label);
        a.error(label);
        rig.compare();
    }

    /** @param {number} target @param {number} level @param {number} [format]
     * @param {number} [type] */
    function read(target, level, format = Number(RGBA), type = Number(U8)){
        const args = [target, level, format, type];
        const answer = js.glGetTexImage(...args);
        let packed = null;
        if (answer instanceof Uint8Array)
        {
            const size = 'glGetTexLevelParameteriv';
            const width = scalar(size, target, level, GL.TEXTURE_WIDTH);
            const height = scalar(size, target, level, GL.TEXTURE_HEIGHT);
            const get = 'glGetIntegerv';
            packed = packImage(answer, width, height, format, type, {
                alignment: scalar(get, GL.PACK_ALIGNMENT),
                rowLength: scalar(get, GL.PACK_ROW_LENGTH),
                skipPixels: scalar(get, GL.PACK_SKIP_PIXELS),
                skipRows: scalar(get, GL.PACK_SKIP_ROWS),
            });
        }
        else if (answer !== null)
        {
            assert.ok(typeof answer === 'object' && 'packed' in answer);
            packed = answer.packed;
        }
        bytes('glGetTexImage', args, packed);
    }

    /** @param {number} target @param {number} [level] */
    function shape(target, level = 0){
        for (const q of [GL.TEXTURE_WIDTH, GL.TEXTURE_HEIGHT, TEX.TEXTURE_DEPTH,
            GL.TEXTURE_INTERNAL_FORMAT, GL.TEXTURE_RED_SIZE, GL.TEXTURE_ALPHA_SIZE,
            TEX.TEXTURE_RED_TYPE, TEX.TEXTURE_DEPTH_SIZE, TEX.TEXTURE_STENCIL_SIZE])
        {
            query('glGetTexLevelParameteriv', [target, level, q]);
        }
    }

    /** @param {number} target */
    function complete(target){
        assert.equal(rust('pixelComplete', target), Number(js.isTextureComplete(target)));
        a.error('completeness');
    }

    /** @param {number} seed */
    function fill(seed){
        const pick = numbers(seed);
        for (let k = SRC; k < SRC + ROOM; k++)
        {
            expected[k] = pick(256);
        }
        actual.set(expected.subarray(SRC, SRC + ROOM), SRC);
    }

    /** @param {number} target @param {number} name */
    const bind = (target, name)=>a.call('glBindTexture', [target, name]);
    /** @param {number} q @param {number} value */
    const store = (q, value)=>a.call('glPixelStorei', [q, value]);

    // cold: one oracle and one wasm context per differential program.
    return {
        rig, a, js, base, low, high, input, output, frame, raw, rust, refuse, call, upload,
        query, bytes, read, shape, complete, fill, bind, store, textures, directory,
    };
}

/** Internal format, source layout and requested layout. */
const LAYOUTS = [
    [GL.RGB8, GL.BGR, U8, GL.BGRA, GL.UNSIGNED_SHORT],
    [GL.LUMINANCE_ALPHA, GL.RGBA, GL.BYTE, RGBA, GL.FLOAT],
    [GL.INTENSITY, GL.RGB, GL.UNSIGNED_SHORT_5_6_5, RGBA, U8],
    [GL.ALPHA, GL.BGRA, GL.UNSIGNED_INT_8_8_8_8_REV, GL.ALPHA, U8],
    [4, GL.BGRA, GL.UNSIGNED_SHORT_1_5_5_5_REV, RGBA, GL.UNSIGNED_SHORT_4_4_4_4],
    [GL.RGBA16, RGBA, GL.INT, GL.BGR, GL.UNSIGNED_INT],
    [TEX.R8, GL.LUMINANCE, GL.SHORT, RGBA, U8],
    [TEX.RG16, TEX.RG, GL.UNSIGNED_SHORT, TEX.RG, GL.FLOAT],
    [TEX.RG8_SNORM, GL.BGR, GL.BYTE, GL.RGB, GL.SHORT],
    [TEX.RG16I, TEX.BGRA_INTEGER, GL.SHORT, TEX.RGBA_INTEGER, GL.INT],
    [TEX.RGB32UI, TEX.RGB_INTEGER, GL.UNSIGNED_INT, TEX.RGBA_INTEGER, GL.UNSIGNED_INT],
    [TEX.RGBA8UI, TEX.RG_INTEGER, GL.UNSIGNED_INT, TEX.BGRA_INTEGER, U8],
    [TEX.RGBA16F, GL.RGB, GL.UNSIGNED_SHORT, GL.RGBA, TEX.HALF_FLOAT],
    [TEX.R32F, GL.RGB, GL.UNSIGNED_BYTE_3_3_2, GL.RGBA, GL.FLOAT],
    [TEX.SRGB8, GL.BGRA, GL.UNSIGNED_INT_2_10_10_10_REV, GL.RGB,
        GL.UNSIGNED_SHORT_5_6_5_REV],
    [TEX.RGB10_A2UI, TEX.RGBA_INTEGER, U8, TEX.RGBA_INTEGER,
        GL.UNSIGNED_INT_2_10_10_10_REV],
    [TEX.R11F_G11F_B10F, GL.RGB, U8, GL.RGB, TEX.UNSIGNED_INT_10F_11F_11F_REV],
    [TEX.RGB9_E5, GL.BGR, GL.UNSIGNED_SHORT, GL.RGB, TEX.UNSIGNED_INT_5_9_9_9_REV],
    [TEX.COMPRESSED_RG_RGTC2, GL.RGBA, U8, TEX.RG, GL.UNSIGNED_SHORT],
    [TEX.COMPRESSED_RGB_BPTC_UNSIGNED_FLOAT, GL.BGR, U8, RGBA, GL.FLOAT],
    [TEX.DEPTH_COMPONENT16, GL.DEPTH_COMPONENT, GL.UNSIGNED_SHORT,
        GL.DEPTH_COMPONENT, GL.FLOAT],
    [TEX.DEPTH24_STENCIL8, GL.DEPTH_STENCIL, GL.UNSIGNED_INT_24_8, GL.DEPTH_STENCIL,
        TEX.FLOAT_32_UNSIGNED_INT_24_8_REV],
    [TEX.STENCIL_INDEX8, GL.STENCIL_INDEX, U8, GL.STENCIL_INDEX, GL.UNSIGNED_INT],
];

/** Check the stored bytes as well as conversions back into a client layout.
 * @param {Pair} p @param {number} target @param {number} seed @param {number} turn */
function stored(p, target, seed, turn){
    const level = p.textures.textureBoundAt(0, target)?.levels.get(0);
    assert.ok(level);
    const data = level.sized ? level.data : level.texels;
    assert.ok(data);
    const token = p.rust('pixelToken', target, 0);
    assert.ok(token > 0);
    assert.equal(p.raw('pixelInfo', token, 5), level.internalFormat);
    assert.equal(p.raw('pixelInfo', token, 6), level.width);
    assert.equal(p.raw('pixelInfo', token, 7), level.height);
    assert.equal(p.raw('pixelInfo', token, 8), level.depth ?? 1);
    assert.deepEqual(held(p, token), data, `seed ${seed}, turn ${turn}, ${level.internalFormat}`);
}

/** @param {Pair} p @param {number} seed */
function program(p, seed){
    const { bind, call, store, shape, upload, read, a } = p;
    const pick = numbers(seed);
    p.fill(seed * 19);
    bind(FLAT, 1);
    bind(VOL, 2);
    for (let turn = 0; turn < LAYOUTS.length * 2; turn++)
    {
        const [f, format, ty, into, outType] = LAYOUTS[(seed + turn) % LAYOUTS.length];
        const w = 2 + pick(6);
        const h = 2 + pick(4);
        const volume = turn >= LAYOUTS.length && f !== TEX.STENCIL_INDEX8
            && format !== GL.DEPTH_STENCIL && format !== GL.DEPTH_COMPONENT;
        const target = volume ? VOL : FLAT;
        a.call('glPushClientAttrib', [GL.CLIENT_PIXEL_STORE_BIT]);
        store(GL.UNPACK_ALIGNMENT, 1 << pick(4));
        store(GL.PACK_ALIGNMENT, 1 << pick(4));
        store(GL.UNPACK_ROW_LENGTH, w + pick(4));
        store(GL.PACK_ROW_LENGTH, w + pick(4));
        store(GL.UNPACK_SKIP_ROWS, pick(3));
        store(GL.PACK_SKIP_ROWS, pick(3));
        store(GL.UNPACK_SKIP_PIXELS, pick(3));
        store(GL.PACK_SKIP_PIXELS, pick(3));
        store(GL.UNPACK_SWAP_BYTES, pick(2));
        store(GL.PACK_SWAP_BYTES, pick(2));
        store(TEX.UNPACK_IMAGE_HEIGHT, h + 2);
        store(TEX.PACK_IMAGE_HEIGHT, h + 3);
        store(TEX.UNPACK_SKIP_IMAGES, pick(3));
        store(TEX.PACK_SKIP_IMAGES, pick(3));
        const sizes = volume ? [w, h, 3] : [w, h];
        const dims = volume ? 3 : 2;
        const args = [target, 0, f, ...sizes, 0, format, ty];
        upload(`glTexImage${dims}D`, args);
        stored(p, target, seed, turn);
        shape(target);
        read(target, 0, into, outType);
        const offset = volume ? [1, 1, 1] : [1, 1];
        const box = volume ? [w - 1, h - 1, 2] : [w - 1, h - 1];
        upload(`glTexSubImage${dims}D`, [target, 0, ...offset, ...box, format, ty]);
        stored(p, target, seed, turn);
        read(target, 0, into, outType);
        upload(`glTexSubImage${dims}D`, [target, 0, ...sizes, ...box, format, ty]);
        upload(`glTexImage${dims}D`, [target, 0, f, ...sizes, 0, GL.RGB, 0x8033]);
        stored(p, target, seed, turn);
        read(target, 0, into, outType);
        call('glTexParameteri', [target, GL.TEXTURE_MAG_FILTER, pick(2) ? GL.LINEAR : -1]);
        a.call('glPopClientAttrib', []);
    }
    a.close();
}

/** @param {Pair} p */
function levels(p){
    const { a, js, call, upload, read, bind, shape, query, bytes, complete, input } = p;
    p.fill(470);
    upload('glTexImage2D', [FLAT, 0, GL.RGB, 3, 5, 0, RGBA, U8]);
    a.call('glActiveTextureARB', [GL.TEXTURE0 + 1]);
    read(FLAT, 0);
    bind(ONE, 2);
    call('glTexParameteri', [ONE, GL.GENERATE_MIPMAP, 1]);
    upload('glTexImage1D', [ONE, 0, GL.RGBA8, 7, 0, RGBA, U8]);
    upload('glTexSubImage1D', [ONE, 0, 3, 2, GL.BGRA, U8]);
    read(ONE, 2);
    complete(ONE);
    bind(FLAT, 3);
    call('glTexParameteri', [FLAT, GL.TEXTURE_BASE_LEVEL, 1]);
    call('glTexParameteri', [FLAT, GL.TEXTURE_MAX_LEVEL, 3]);
    call('glTexParameterf', [FLAT, GL.TEXTURE_LOD_BIAS, -0.5]);
    const swizzle = [GL.BLUE, GL.GREEN, GL.RED, GL.ALPHA];
    const view = new DataView(p.rig.expected.buffer, SRC);
    swizzle.forEach((value, k)=>view.setFloat32(k * 4, value, true));
    p.rig.actual.set(p.rig.expected.subarray(SRC, SRC + 16), SRC);
    call('glTexParameterfv', [FLAT, GL.TEXTURE_SWIZZLE_RGBA, ...input],
        'glTexParameterfv', [FLAT, GL.TEXTURE_SWIZZLE_RGBA, swizzle]);
    query('glGetTexParameteriv', [FLAT, GL.TEXTURE_SWIZZLE_RGBA]);
    query('glGetTexParameterfv', [FLAT, GL.TEXTURE_LOD_BIAS]);
    const border = [-2147483648, 0, 0x40000000, 0x7fffffff];
    border.forEach((value, k)=>view.setInt32(k * 4, value, true));
    p.rig.actual.set(p.rig.expected.subarray(SRC, SRC + 16), SRC);
    const normal = border.map(x=>(2 * x + 1) / 0xffffffff);
    call('glTexParameteriv', [FLAT, GL.TEXTURE_BORDER_COLOR, ...input],
        'glTexParameterfv', [FLAT, GL.TEXTURE_BORDER_COLOR, normal]);
    query('glGetTexParameterfv', [FLAT, GL.TEXTURE_BORDER_COLOR]);
    upload('glTexImage2D', [FLAT, 1, RGBA, 9, 5, 0, RGBA, U8]);
    complete(FLAT);
    call('glGenerateMipmap', [FLAT]);
    complete(FLAT);
    for (let k = 1; k <= 4; k++)
    {
        shape(FLAT, k);
        read(FLAT, k);
    }
    query('glGetTexLevelParameterfv', [FLAT, 2, GL.TEXTURE_WIDTH],
        'glGetTexLevelParameteriv');
    const [frame] = a.generate('glCreateFramebuffers', 1);
    a.call('glBindFramebuffer', [GL.FRAMEBUFFER, frame], 'bindFramebuffer',
        [GL.FRAMEBUFFER, frame, false]);
    a.call('glFramebufferTexture2D', [GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, FLAT, 3, 1],
        'framebufferTexture');
    a.call('glCheckFramebufferStatus', [GL.FRAMEBUFFER]);
    a.call('glBindFramebuffer', [GL.FRAMEBUFFER, 0], 'bindFramebuffer',
        [GL.FRAMEBUFFER, 0, false]);

    bind(CUBE, 4);
    for (let face = 0; face < 6; face++)
    {
        p.fill(face + 100);
        upload('glTexImage2D', [FACE + face, 0, RGBA, 4, 4, 0, GL.BGRA, U8]);
        if (face === 3)
        {
            call('glGenerateMipmap', [CUBE]);
            complete(CUBE);
        }
    }
    call('glGenerateMipmap', [CUBE]);
    complete(CUBE);
    call('glTexParameteri', [CUBE, GL.GENERATE_MIPMAP, 1]);
    upload('glTexSubImage2D', [FACE + 2, 0, 0, 0, 3, 4, RGBA, U8]);
    for (let face = 0; face < 6; face++)
    {
        read(FACE + face, 2);
    }
    for (const size of [383, 384])
    {
        const args = [4, 0, RGBA, U8, size];
        bytes('glGetTextureImage', args, js.glGetTextureImage(...args));
    }
    const box = { x: 1, y: 1, z: 2, width: 3, height: 2, depth: 3 };
    for (const size of [71, 72])
    {
        const args = [4, 0, 1, 1, 2, 3, 2, 3, RGBA, U8, size];
        bytes('glGetTextureSubImage', args, js.glGetTextureSubImage(4, 0, box, RGBA, U8, size));
    }
    const bounded = [FACE + 4, 0, RGBA, U8, 64];
    bytes('glGetnTexImage', bounded, js.getnTexImage(false, ...bounded));
    const clear = 'glClearTexSubImage';
    const region = [4, 0, 1, 1, 2, 3, 2, 3, RGBA, U8];
    const faceToken = p.rust('pixelToken', FACE + 3, 0);
    assert.equal(p.raw('pixelHold', faceToken), 1);
    const before = held(p, faceToken).slice();
    const late = p.raw('pixelDevice', p.rust('pixelToken', FACE + 4, 0));
    assert.ok(late > 0);
    assert.equal(p.rust('pixelNamedToken', 4, 0, 4), late);
    assert.equal(p.rust('pixelNamedToken', 4, 0, 6), 0);
    p.refuse(clear, [...region, ...input], -16);
    const data = js.glGetTexImage(FACE + 4, 0, RGBA, U8);
    assert.ok(data instanceof Uint8Array);
    p.rig.expected.set(data, OUT);
    p.rig.actual.set(data, OUT);
    assert.equal(p.raw('pixelSupply', late, ...p.output), 1);
    p.refuse(clear, [...region, p.low + SRC, p.high, 3], -2);
    call(clear, [...region, ...input], 'clearTexImage',
        [clear, 4, 0, box, RGBA, U8, p.base + SRC]);
    assert.deepEqual(held(p, faceToken), before);
    assert.equal(p.raw('pixelRelease', faceToken), 1);
    for (let face = 0; face < 6; face++)
    {
        read(FACE + face, 0);
    }

    for (const [target, w, h, d] of [[VOL, 5, 3, 5], [TEX.TEXTURE_2D_ARRAY, 5, 3, 4],
        [TEX.TEXTURE_CUBE_MAP_ARRAY, 4, 4, 12]])
    {
        bind(target, target);
        upload('glTexImage3D', [target, 0, GL.RGBA8, w, h, d, 0, RGBA, U8]);
        call('glGenerateMipmap', [target]);
        shape(target, 1);
        read(target, 1);
        read(target, 2);
        complete(target);
    }
    upload('glTexImage3D', [TEX.TEXTURE_CUBE_MAP_ARRAY, 0, RGBA, 4, 4, 5, 0, RGBA, U8]);
    bind(TEX.TEXTURE_1D_ARRAY, 9);
    upload('glTexImage2D', [TEX.TEXTURE_1D_ARRAY, 0, TEX.R8, 8, 5, 0, GL.RED, U8]);
    call('glGenerateMipmap', [TEX.TEXTURE_1D_ARRAY]);
    read(TEX.TEXTURE_1D_ARRAY, 2);
    for (const w of [8, 8193])
    {
        upload('glTexImage2D', [GL.PROXY_TEXTURE_2D, 0, RGBA, w, 5, 0, RGBA, U8]);
        shape(GL.PROXY_TEXTURE_2D);
    }
    bind(GL.TEXTURE_RECTANGLE, 20);
    call('glTexParameteri', [GL.TEXTURE_RECTANGLE, GL.TEXTURE_BASE_LEVEL, 1]);
    call('glGenerateMipmap', [GL.TEXTURE_RECTANGLE]);
    upload('glTexImage2D', [GL.TEXTURE_RECTANGLE, 1, RGBA, 8, 2, 0, RGBA, U8]);
    bind(FLAT, 25);
    for (const f of [GL.COMPRESSED_RGB, GL.COMPRESSED_RGBA])
    {
        upload('glTexImage2D', [FLAT, 0, f, 5, 6, 0, RGBA, U8]);
        shape(FLAT);
        query('glGetTexLevelParameteriv', [FLAT, 0, GL.TEXTURE_COMPRESSED]);
        query('glGetTexLevelParameteriv', [FLAT, 0, GL.TEXTURE_COMPRESSED_IMAGE_SIZE]);
        read(FLAT, 0);
    }
    for (const [target, name, ...sizes] of [[ONE, 21, 8], [FLAT, 22, 8, 4], [VOL, 23, 8, 4, 2]])
    {
        bind(target, name);
        const dims = sizes.length;
        const storage = `glTexStorage${dims}D`;
        call(storage, [target, 5, GL.RGBA8, ...sizes]);
        call(storage, [target, 4, GL.RGBA8, ...sizes]);
        call(storage, [target, 1, GL.RGBA8, ...sizes]);
        upload(`glTexImage${dims}D`, [target, 0, GL.RGBA8, ...sizes, 0, RGBA, U8]);
        query('glGetTexParameteriv', [target, 0x912f]);
        query('glGetTexParameteriv', [target, 0x82df]);
        shape(target, 2);
        read(target, 2);
    }
    upload('glTexSubImage2D', [FLAT, 0, 1, 1, 4, 2, RGBA, U8]);
    read(FLAT, 0);
    call('glClearTexImage', [22, 0, RGBA, U8, 0, 0, 0], 'clearTexImage',
        ['glClearTexImage', 22, 0, null, RGBA, U8, null]);
    read(FLAT, 0);
    a.close();
}

/** @param {Pair} p @param {number} q @param {number} value */
function storeFloat(p, q, value){
    const rounded = Math.round(Math.fround(value));
    p.call('glPixelStoref', [q, value], 'glPixelStorei', [q, rounded]);
}

/** @param {Pair} p */
function storeEdges(p){
    const { a, refuse, input, output, frame } = p;
    a.call('glPushClientAttrib', [GL.CLIENT_PIXEL_STORE_BIT]);
    for (const q of [GL.PACK_ALIGNMENT, GL.UNPACK_ALIGNMENT, GL.PACK_SWAP_BYTES,
        GL.UNPACK_LSB_FIRST, GL.PACK_ROW_LENGTH, GL.UNPACK_SKIP_PIXELS,
        TEX.PACK_SKIP_IMAGES, TEX.UNPACK_IMAGE_HEIGHT])
    {
        for (const value of [1, Infinity, NaN, -Infinity, 2 ** 31, 2 ** 32 + 512, 2 ** 64,
            -(2 ** 40), -1.5, -0.5, -0, 0.499999999, 1.5, 7.5])
        {
            storeFloat(p, q, value);
            a.check(q);
            a.query('glGetDoublev', [q], 'glGetFloatv', 8, true);
            a.query('glGetBooleanv', [q], 'glGetBooleanv', 1);
        }
    }
    storeFloat(p, GL.ZOOM_X, NaN);
    a.call('glBegin', [GL.POINTS]);
    storeFloat(p, GL.ZOOM_X, Infinity);
    storeFloat(p, GL.PACK_ALIGNMENT, Infinity);
    storeFloat(p, GL.PACK_SWAP_BYTES, NaN);
    a.call('glEnd', []);
    a.check(GL.PACK_SWAP_BYTES, GL.PACK_ALIGNMENT);
    a.call('glPopClientAttrib', []);
    a.check(GL.PACK_SWAP_BYTES, GL.PACK_ALIGNMENT, GL.PACK_ROW_LENGTH);

    const image = [FLAT, 0, RGBA, 2, 2, 0, RGBA, U8];
    const read = [0, 0, 2, 2, RGBA, U8];
    for (const value of [2 ** 31, 2 ** 32, 2 ** 64, Infinity, NaN])
    {
        storeFloat(p, GL.UNPACK_SKIP_PIXELS, value);
        storeFloat(p, GL.PACK_SKIP_ROWS, value);
        refuse('glTexImage2D', [...image, ...input], -2);
        refuse('glReadPixels', [...read, ...output, ...frame], -2);
    }
    p.store(GL.UNPACK_SKIP_PIXELS, 0);
    p.store(GL.PACK_SKIP_ROWS, 0);
    // At zero height packImage subtracts one stride before allocating the padding.
    const empty = [0, 0, 2, 0, RGBA, U8];
    storeFloat(p, GL.PACK_ROW_LENGTH, 2 ** 32);
    for (const skip of [2 ** 31, 2 ** 32, 2 ** 32 + 512])
    {
        storeFloat(p, GL.PACK_SKIP_PIXELS, skip);
        p.bytes('glReadPixels', empty, p.js.glReadPixels(...empty), [0, 0, 0]);
    }
    p.store(GL.PACK_ROW_LENGTH, 0);
    p.store(GL.PACK_SKIP_PIXELS, 0);
    p.upload('glTexImage2D', image);
    p.read(FLAT, 0);
    a.close();
}

/** @param {Pair} p */
function indexMaps(p){
    const { a, rig, base, js, input, output, rust } = p;
    const view = new DataView(rig.expected.buffer, SRC);
    for (const map of [LEGACY.PIXEL_MAP_I_TO_I, LEGACY.PIXEL_MAP_S_TO_S])
    {
        for (const values of [[2 ** 64, -1.5, 65536.75, 2], [Infinity, -Infinity, NaN, -0],
            [2 ** 32 + 512, -(2 ** 32 + 512), -(2 ** 64), 2 ** 127],
            [2 ** 31, 2 ** 32 - 256, -0.75, 1.75]])
        {
            for (let k = 0; k < values.length; k++)
            {
                view.setFloat32(4 * k, values[k], true);
            }
            rig.actual.set(rig.expected.subarray(SRC, SRC + 16), SRC);
            p.call('glPixelMapfv', [map, 4, ...input], 'glPixelMapfv', [map, 4, base + SRC]);
            for (const type of ['ui', 'us'])
            {
                const count = type === 'ui' ? 16 : 8;
                for (const size of [null, count - 1, count])
                {
                    const name = `glGet${size === null ? '' : 'n'}PixelMap${type}v`;
                    const args = size === null ? [map] : [map, size];
                    rig.expected.fill(0x69, OUT - 1, OUT + 17);
                    rig.actual.fill(0x69, OUT - 1, OUT + 17);
                    js.glGetPixelMapfv(map, base + OUT, type, size);
                    assert.equal(rust(name, ...args, ...output), size === count - 1 ? 0 : count);
                    a.error(name);
                    rig.compare();
                }
            }
        }
    }
    a.close();
}

/** @param {Pair} p */
function releaseMaps(p){
    const { a, rig, directory } = p;
    const peer = createPixelPair(rig);
    const key = LEGACY.PIXEL_MAP_I_TO_I;
    const [frame] = a.generate('glCreateFramebuffers', 1);
    a.call('glBindFramebuffer', [GL.FRAMEBUFFER, frame], 'bindFramebuffer',
        [GL.FRAMEBUFFER, frame, false]);
    // The first table changes only the slot word in the context. Find it by observation.
    const words = new Uint32Array(a.state.buffer, a.state.byteOffset, a.state.byteLength / 4);
    const before = words.slice();
    for (const side of [p, peer])
    {
        side.call('glPixelMapuiv', [key, 4, ...side.input], 'glPixelMapfv',
            [key, 4, side.base + SRC, 'ui']);
    }
    let index = -1;
    for (let k = 0; k < words.length; k++)
    {
        if (words[k] !== before[k])
        {
            assert.equal(index, -1);
            index = k;
        }
    }
    assert.ok(index >= 0);
    const mine = words[index];
    const other = peer.a.state;
    const theirs = new DataView(other.buffer, other.byteOffset).getUint32(index * 4, true);
    assert.ok(mine !== 0 && theirs !== 0 && mine !== theirs);
    const head = rig.owner.word(a.id);
    const shared = directory.slice();
    const intact = other.slice();
    for (const slot of [0xffffffff, theirs])
    {
        words[index] = slot;
        const local = a.state.slice();
        for (let trial = 0; trial < 2; trial++)
        {
            rig.owner.give(a.id);
            assert.equal(rig.owner.word(a.id), head);
            assert.deepEqual(directory, shared);
            assert.deepEqual(a.state, local);
            assert.deepEqual(other, intact);
            rig.compare();
        }
    }
    words[index] = mine;
    a.close();
    assert.equal(rig.owner.word(a.id), 0);
    peer.a.check(key + LEGACY.PIXEL_MAP_SIZE);
    peer.a.close();
}

/** @param {Pair} p */
function transfers(p){
    const { a, js, call, read, upload, frame, output, low, high, bytes, refuse, rust } = p;
    p.fill(0x7394);
    const { expected, actual } = p.rig;
    const source = a.ref.framebuffer;
    const pick = numbers(127);
    for (let k = 0; k < source.bytes.length; k++)
    {
        source.bytes[k] = pick(256);
    }
    expected.set(source.bytes, FRAME);
    actual.set(source.bytes, FRAME);
    const map = LEGACY.PIXEL_MAP_R_TO_R;
    const floats = new DataView(expected.buffer, SRC);
    [0.25, 0.5, 0.75, 1].forEach((value, i)=>floats.setFloat32(4 * i, value, true));
    actual.set(expected.subarray(SRC, SRC + 16), SRC);
    a.call('glPushAttrib', [GL.PIXEL_MODE_BIT]);
    call('glPixelZoom', [-2, 0.5]);
    call('glPixelTransferi', [LEGACY.MAP_COLOR, 1], 'glPixelTransferf');
    call('glPixelTransferf', [LEGACY.RED_SCALE, 0.5]);
    call('glPixelTransferf', [LEGACY.INDEX_SHIFT, -2.75]);
    call('glPixelTransferf', [GL.ZOOM_X, 1]);
    call('glPixelStoref', [GL.PACK_ALIGNMENT, 3.5], 'glPixelStorei', [GL.PACK_ALIGNMENT, 4]);
    a.check(GL.ZOOM_X, LEGACY.INDEX_SHIFT, LEGACY.MAP_COLOR);
    for (const [q, size] of [[map, 0], [map, 257], [map - 6, 3], [map + 4, 4]])
    {
        call('glPixelMapfv', [q, size, ...p.input], 'glPixelMapfv', [q, size, p.base + SRC]);
    }
    for (const [index, type] of ['f', 'ui', 'us'].entries())
    {
        const name = map + index;
        const n = type === 'us' ? 8 : 16;
        const write = `glPixelMap${type}v`;
        refuse(write, [name, 4, low + SRC, high, n - 1], -2);
        call(write, [name, 4, ...p.input], 'glPixelMapfv', [name, 4, p.base + SRC, type]);
        a.check(name + LEGACY.PIXEL_MAP_SIZE);
        for (const length of [null, n - 1, n])
        {
            const bounded = length === null ? '' : 'n';
            const get = `glGet${bounded}PixelMap${type}v`;
            const args = length === null ? [name] : [name, length];
            js.glGetPixelMapfv(name, p.base + OUT, type, length);
            assert.equal(rust(get, ...args, ...output), length === n - 1 ? 0 : n);
            a.error(get);
            p.rig.compare();
        }
    }
    upload('glTexImage2D', [FLAT, 0, GL.RGB, 4, 3, 0, RGBA, U8]);
    read(FLAT, 0);
    const args = [-2, -1, 11, 8, GL.BGRA, U8];
    refuse('glReadPixels', [...args, ...output, 0, 0, 0], -16);
    refuse('glReadPixels', [...args, ...output, low + FRAME, high, 139], -2);
    refuse('glReadPixels', [...args, low + FRAME - 351, high, 352, ...frame], -2);
    bytes('glReadPixels', args, js.glReadPixels(...args), frame);
    a.call('glPopAttrib', []);
    a.check(GL.ZOOM_X, LEGACY.INDEX_SHIFT, LEGACY.MAP_COLOR);
    a.query('glGetFloatv', [LEGACY.RED_SCALE], 'glGetFloatv', 4, true);
    call('glPixelTransferf', [LEGACY.BLUE_BIAS, 0.25]);
    p.store(GL.PACK_ROW_LENGTH, 13);
    p.store(GL.PACK_SKIP_ROWS, 2);
    p.store(GL.PACK_SKIP_PIXELS, 1);
    p.store(GL.PACK_ALIGNMENT, 8);
    for (const [w, h] of [[0, 3], [3, 0], [0, 0], [-1, 0], [2, -1]])
    {
        const keys = [0, 0, w, h, GL.RGB, U8];
        bytes('glReadPixels', keys, js.glReadPixels(...keys), [0, 0, 0]);
    }
    for (const [format, type] of [[GL.RGB, GL.FLOAT], [GL.LUMINANCE_ALPHA, GL.UNSIGNED_INT],
        [GL.BLUE, GL.UNSIGNED_SHORT], [RGBA, GL.INT], [GL.STENCIL_INDEX, U8], [TEX.RG, U8]])
    {
        const keys = [-3, 2, 9, 5, format, type];
        bytes('glReadPixels', keys, js.glReadPixels(...keys), frame);
    }
    for (const size of [1, 2000])
    {
        const keys = [...args, size];
        bytes('glReadnPixels', keys, js.glReadnPixels(...keys), frame);
    }
    const copy = [FLAT, 0, GL.RGBA, -2, -1, 8, 6, 0];
    call('glCopyTexImage1D', [ONE, 0, RGBA, -1, 3, 5, 0, ...frame],
        'glCopyTexImage2D', [ONE, 0, RGBA, -1, 3, 5, 1, 0]);
    call('glCopyTexSubImage1D', [ONE, 0, 2, 3, 2, 3, ...frame],
        'glCopyTexSubImage2D', [ONE, 0, 2, 0, 3, 2, 3, 1]);
    read(ONE, 0);
    refuse('glCopyTexImage2D', [...copy, 0, 0, 0], -16);
    call('glCopyTexImage2D', [...copy, ...frame], 'glCopyTexImage2D', copy);
    read(FLAT, 0);
    const sub = [FLAT, 0, 2, 2, 3, 2, 4, 3];
    call('glCopyTexSubImage2D', [...sub, ...frame], 'glCopyTexSubImage2D', sub);
    read(FLAT, 0);
    upload('glTexImage3D', [VOL, 0, TEX.RG8, 5, 5, 3, 0, RGBA, U8], [0, 0, 0]);
    const layer = [VOL, 0, 0, 1, 2, -2, 1, 4, 3];
    call('glCopyTexSubImage3D', [...layer, ...frame], 'glCopyTexSubImage3D', layer);
    read(VOL, 0);
    assert.ok(source.depth);
    for (let i = 0; i < source.depth.length; i++)
    {
        source.depth[i] = pick(1024) / 1024;
    }
    const depth = new Uint8Array(source.depth.buffer);
    expected.set(depth, FRAME);
    actual.set(depth, FRAME);
    const keys = [0, -1, 8, 5, GL.DEPTH_COMPONENT, GL.FLOAT];
    bytes('glReadPixels', keys, js.glReadPixels(...keys), frame);
    a.close();
}

/** @param {Pair} p @param {number} token */
function held(p, token){
    const lo = p.raw('pixelInfo', token, 1) >>> 0;
    const hi = p.raw('pixelInfo', token, 2) >>> 0;
    return new Uint8Array(p.rig.actual.buffer, lo + hi * HIGH, p.raw('pixelInfo', token, 0));
}

/** @param {Pair} p */
function buffers(p){
    const { a, js, input, output, base, low, high, call, query, bytes, rust, raw, refuse } = p;
    const buffer = GL.TEXTURE_BUFFER;
    p.fill(913);
    p.bind(FLAT, 5);
    p.bind(buffer, 7);
    a.call('glBindBufferARB', [UNPACK, 12]);
    const usage = GL.DYNAMIC_DRAW;
    refuse('glBufferDataARB', [UNPACK, 512, low + SRC, high, 511, usage], -2);
    call('glBufferDataARB', [UNPACK, 512, ...input, usage], 'glBufferDataARB',
        [UNPACK, 512, base + SRC, usage]);
    const args = [FLAT, 0, RGBA, 4, 3, 0, RGBA, U8];
    p.upload('glTexImage2D', args, [17, 0, 0]);
    p.read(FLAT, 0);
    const token = rust('pixelToken', UNPACK, 0);
    assert.ok(token > 0);
    assert.equal(raw('pixelHold', token), 1);
    const old = held(p, token);
    const saved = old.slice();
    assert.deepEqual(saved, p.rig.expected.slice(SRC, SRC + 512));
    assert.equal(raw('pixelDevice', token), 0);
    call('glTexBuffer', [buffer, TEX.RGB32UI, 12]);
    assert.equal(rust('pixelToken', buffer, 0), token);
    const range = 'glTexBufferRange';
    for (const [offset, size] of [[1, 84], [4, 0], [8, 505], [8, 84]])
    {
        call(range, [buffer, TEX.RGB32UI, 12, offset, 0, size, 0], range,
            [buffer, TEX.RGB32UI, 12, offset, size]);
    }
    function compareBuffer(){
        for (const q of [GL.TEXTURE_BUFFER_OFFSET, GL.TEXTURE_BUFFER_SIZE, GL.TEXTURE_WIDTH,
            GL.TEXTURE_BUFFER_DATA_STORE_BINDING, GL.TEXTURE_INTERNAL_FORMAT])
        {
            query('glGetTexLevelParameteriv', [buffer, 0, q]);
        }
        const data = p.textures.bufferTextureAt(0)?.levels.get(0)?.data;
        assert.ok(data);
        bytes('pixelBufferImage', [], data);
    }
    compareBuffer();
    call('glBufferSubDataARB', [UNPACK, 9, 0, 40, low + SRC + 256, high, 40],
        'glBufferSubDataARB', [UNPACK, 9, 40, base + SRC + 256]);
    assert.notEqual(rust('pixelToken', buffer, 0), token);
    compareBuffer();
    assert.deepEqual(old, saved);
    assert.equal(raw('pixelRelease', token), 1);
    assert.equal(raw('pixelRelease', token), 0);
    const pending = raw('pixelDevice', rust('pixelToken', UNPACK, 0));
    assert.ok(pending > token);
    refuse('glTexImage2D', [...args, 17, 0, 0], -16);
    refuse('pixelBufferImage', output, -16);
    refuse('glGetBufferSubDataARB', [UNPACK, 2, 0, 24, ...output], -16);
    refuse('pixelHold', [pending], -16, true);
    p.fill(914);
    js.glBufferSubDataARB(UNPACK, 0, 512, base + SRC);
    assert.equal(raw('pixelSupply', pending, low + SRC, high, 512), 1);
    p.upload('glTexImage2D', args, [17, 0, 0]);
    compareBuffer();
    p.read(FLAT, 0);
    p.upload('glTexSubImage2D', [FLAT, 0, 2, 1, 2, 2, RGBA, U8], [13, 0, 0]);
    p.read(FLAT, 0);
    a.call('glBindBufferARB', [PACK, 12]);
    const map = LEGACY.PIXEL_MAP_G_TO_G;
    call('glPixelMapusv', [map, 4, 0, 0, 0], 'glPixelMapfv', [map, 4, 0, 'us']);
    js.glGetPixelMapfv(map, 37, 'us', null);
    assert.equal(rust('glGetPixelMapusv', map, 37, 0, 0), 8);
    a.error('pack buffer map');
    call('glPixelMapusv', [map, 4, 506, 0, 0], 'glPixelMapfv', [map, 4, 506, 'us']);
    // The local texture reader returns a byte array. Install its result in
    // the oracle's buffer to compare the Rust PBO destination including guards.
    const texels = js.glGetTexImage(FLAT, 0, RGBA, U8);
    assert.ok(texels instanceof Uint8Array);
    js.glBufferSubDataARB(PACK, 71, texels.length, texels);
    const current = rust('pixelToken', PACK, 0);
    assert.equal(raw('pixelHold', current), 1);
    const snapshot = held(p, current).slice();
    assert.equal(rust('glGetTexImage', FLAT, 0, RGBA, U8, 71, 0, 0), 48);
    a.error('pack buffer image');
    assert.deepEqual(held(p, current), snapshot);
    assert.equal(raw('pixelRelease', current), 1);
    const read = [-1, 3, 7, 3, RGBA, U8];
    const frame = js.glReadPixels(...read);
    assert.ok(frame instanceof Uint8Array);
    const plane = a.ref.framebuffer.bytes;
    p.rig.expected.set(plane, FRAME);
    p.rig.actual.set(plane, FRAME);
    refuse('glReadPixels', [...read, 0, 0, 0, 0, 0, 0], -16);
    js.glBufferSubDataARB(PACK, 0, frame.length, frame);
    assert.equal(rust('glReadPixels', ...read, 0, 0, 0, ...p.frame), frame.length);
    a.error('pack buffer framebuffer');
    const get = 'glGetBufferSubDataARB';
    refuse(get, [PACK, 0, 0, 512, low + OUT, high, 511], -2);
    bytes(get, [PACK, 0, 0, 512], js.glGetBufferSubDataARB(PACK, 0, 512));
    call('glTexBuffer', [buffer, GL.RGBA16, 12]);
    compareBuffer();
    for (const offset of [465, HIGH])
    {
        const hi = Math.floor(offset / HIGH);
        assert.equal(rust('glGetTexImage', FLAT, 0, RGBA, U8, offset >>> 0, hi, 0), 0);
        assert.equal(p.rig.owner.kernel.glGetError(a.id), GL.INVALID_OPERATION);
        assert.equal(rust('glTexImage2D', ...args, offset >>> 0, hi, 0), 0);
        assert.equal(p.rig.owner.kernel.glGetError(a.id), GL.INVALID_OPERATION);
    }
    bytes(get, [PACK, 0, 0, 512], js.glGetBufferSubDataARB(PACK, 0, 512));
    a.call('glBindBufferARB', [PACK, 0]);
    a.call('glBindBufferARB', [UNPACK, 0]);
    p.read(FLAT, 0);
    const currentStore = rust('pixelToken', buffer, 0);
    const heldBytes = held(p, currentStore).slice();
    assert.equal(raw('pixelHold', currentStore), 1);
    call(range, [buffer, TEX.R8, 12, 0, 1, 1, 0], range, [buffer, TEX.R8, 12, HIGH, 1]);
    a.vector('glDeleteBuffersARB', [12]);
    query('glGetTexLevelParameteriv', [buffer, 0, GL.TEXTURE_BUFFER_SIZE]);
    assert.equal(rust('pixelBufferImage', ...output), 0);
    assert.equal(rust('pixelToken', buffer, 0), 0);
    a.call('glBindBufferARB', [UNPACK, 12]);
    call('glBufferDataARB', [UNPACK, 32, ...input, usage], 'glBufferDataARB',
        [UNPACK, 32, base + SRC, usage]);
    assert.notEqual(rust('pixelToken', buffer, 0), currentStore);
    compareBuffer();
    assert.deepEqual(held(p, currentStore), heldBytes);
    assert.equal(raw('pixelRelease', currentStore), 1);
    a.close();
}

/** @param {Pair} p */
function retries(p){
    const { rig, a, raw, rust, low, high, input, output, upload, read, refuse } = p;
    const other = rig.context();
    assert.equal(a.rust('shareLists', other.id), 1);
    other.ref.shareLists(a.ref);
    p.fill(5);
    p.bind(FLAT, 45);
    other.call('glBindTexture', [FLAT, 45]);
    const image = [FLAT, 0, RGBA, 4, 4, 0, RGBA, U8];
    const get = [FLAT, 0, RGBA, U8];
    upload('glTexImage2D', image);
    const token = rust('pixelToken', FLAT, 0);
    assert.equal(raw('pixelToken', other.id, FLAT, 0), token);
    assert.equal(raw('pixelHold', token), 1);
    const original = held(p, token);
    const expected = original.slice();
    assert.equal(raw('pixelInfo', token, 4), 1);
    const peer = rig.owner.word(other.id) * 4;
    a.refuse('glGetIntegerv', [GL.PACK_ALIGNMENT, original.byteOffset, 0, 4], -2);
    a.refuse('reserveImmediate', [original.byteOffset, 0, 64], -2);
    a.call('glBegin', [GL.POINTS]);
    upload('glTexImage2D', image);
    a.call('glEnd', []);
    a.js.glTexParameteri(FLAT, GL.TEXTURE_MAG_FILTER, -1);
    assert.equal(rust('glTexParameteri', FLAT, GL.TEXTURE_MAG_FILTER, -1), 0);
    upload('glTexImage2D', [FLAT, 0, RGBA, -1, 4, 0, RGBA, U8]);
    assert.equal(rust('pixelToken', FLAT, 0), token);
    for (const grant of [[low + SRC, high, 63], [low + SRC, high, -1], [peer - 63, 0, 64],
        [rig.root - 63, 0, 64], [original.byteOffset, 0, 64], [-7, -1, 64]])
    {
        refuse('glTexImage2D', [...image, ...grant], -2, false, other);
        refuse('glGetTexImage', [...get, ...grant], -2, false, other);
    }
    refuse('glTexStorage2D', [FLAT, 11, GL.RGBA8, 1024, 1024], -13);
    refuse('glTexImage2D', [FLAT, 0, RGBA, 1024, 1024, 0, RGBA, U8, 0, 0, 0], -13);
    p.store(GL.UNPACK_ROW_LENGTH, 0x7fffffff);
    p.store(TEX.UNPACK_IMAGE_HEIGHT, 0x7fffffff);
    p.store(TEX.UNPACK_SKIP_IMAGES, 0x7fffffff);
    refuse('glTexImage3D', [VOL, 0, TEX.RGBA32F, 2, 2, 2, 0, RGBA, GL.FLOAT, ...input], -2);
    p.store(GL.UNPACK_ROW_LENGTH, 0);
    p.store(TEX.UNPACK_IMAGE_HEIGHT, 0);
    p.store(TEX.UNPACK_SKIP_IMAGES, 0);
    p.fill(6);
    upload('glTexImage2D', image, [low + SRC, high, 64]);
    assert.deepEqual(original, expected);
    read(FLAT, 0);
    const current = rust('pixelToken', FLAT, 0);
    const pending = raw('pixelDevice', current);
    assert.ok(pending > current);
    assert.equal(raw('pixelInfo', pending, 3), 1);
    assert.equal(raw('pixelSupply', current, ...input), 0);
    refuse('pixelSupply', [pending, low + SRC, high, 63], -2, true);
    refuse('pixelSupply', [pending, peer, 0, 64], -2, true, other);
    refuse('glGetTexImage', [...get, ...output], -16);
    refuse('glGenerateMipmap', [FLAT], -16);
    const sub = [FLAT, 0, 1, 0, 2, 1, RGBA, U8];
    refuse('glTexSubImage2D', [...sub, ...input], -16);
    p.fill(7);
    a.js.glTexImage2D(...image, p.base + SRC);
    assert.equal(raw('pixelSupply', pending, low + SRC, high, 64), 1);
    assert.equal(raw('pixelSupply', pending, ...input), 0);
    read(FLAT, 0);
    p.call('glGenerateMipmap', [FLAT]);
    read(FLAT, 2);
    upload('glTexSubImage2D', sub);
    read(FLAT, 0);
    const words = new DataView(a.state.buffer, a.state.byteOffset, a.state.byteLength);
    const layout = words.getUint32(0, true);
    words.setUint32(0, 0, true);
    refuse('glTexImage2D', [...image, ...input], -1);
    words.setUint32(0, layout, true);
    a.vector('glDeleteTextures', [45]);
    p.bind(FLAT, 45);
    p.shape(FLAT);
    a.close();
    other.close();
    assert.deepEqual(original, expected);
    assert.equal(raw('pixelRelease', token), 1);
    assert.equal(raw('pixelInfo', token, 0), -1);
}

for (const high of [0, 1])
{
    test(`memory${high ? 64 : 32} GL texture stores, conversions and pixel readback`, async()=>{
        const rig = await setup(high);
        levels(createPixelPair(rig));
        transfers(createPixelPair(rig));
        indexMaps(createPixelPair(rig));
        storeEdges(createPixelPair(rig));
        releaseMaps(createPixelPair(rig));
        buffers(createPixelPair(rig));
        retries(createPixelPair(rig));
        for (let seed = 1; seed <= 8; seed++)
        {
            program(createPixelPair(rig), seed);
        }
        assert.deepEqual(Object.keys(rig.owner.pixels).filter(k=>!rig.covered.has(k)), []);
        rig.close();
    });
}
