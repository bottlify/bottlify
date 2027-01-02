/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bufferPort } from '../../../system/port.js';
import { blitRooms, blt, bltFast } from '../ddraw/blit.reference.fixture.js';
import * as dd from '../ddraw/constants.js';
import { createDirectDraw, depthFormatForDepth, pixelFormatForDepth } from '../ddraw/objects.reference.fixture.js';
import {
    SURFACE_DESC, SURFACE_DESC2, readSurfaceDesc, writePixelFormat, writeSurfaceDesc,
} from '../ddraw/structs.js';
import { createDirectDrawState } from './direct-draw.js';
import { world } from './memory.fixture.js';

/** @typedef {Awaited<ReturnType<typeof world>>} World */
/** @typedef {1 | 2 | 4 | 7} Version */
/** @typedef {Version | 3} SurfaceVersion */
/** @typedef {[number, number, number]} Span */
/** @typedef {import('../ddraw/objects.reference.fixture.js').Surface} Surface */
/** @typedef {import('../ddraw/objects.reference.fixture.js').SurfaceRequest} Request */
/** @typedef {import('../ddraw/blit.reference.fixture.js').Rect} Rect */
/** @typedef {import('../ddraw/structs.js').PixelFormatFields} Format */
/** @typedef {{ id: number, js: Surface }} Image */
/** @typedef {{ flags: number, fast?: boolean, x?: number, y?: number, version?: SurfaceVersion,
 *     srcRect?: Rect, destRect?: Rect, clip?: Rect[], fill?: number, rop?: number,
 *     mirror?: number, noFx?: boolean, sk?: number[], dk?: number[] }} Job */

const HIGH = 2 ** 32;
const ALL = 0xffffffff;
const NEED = 0x40000000;
const BAD = dd.DDERR_INVALIDPARAMS;
const ARG = 5;
const OUT = 181;
const SRC = 345;
const DST = 369;
const FX = 401;
const LIST = 509;
const DATA = 1027;
const WORK = 49155;
const FIRST = 4099;
/** Where the table's rows begin, and how many there are in a piece of it. */
const FIRST_ROW = 272;
const PIECE = 64;
const SYS = dd.DDSCAPS_OFFSCREENPLAIN | dd.DDSCAPS_SYSTEMMEMORY;
const SIZED = dd.DDSD_CAPS | dd.DDSD_WIDTH | dd.DDSD_HEIGHT;
const EXCLUSIVE = dd.DDSCL_EXCLUSIVE | dd.DDSCL_FULLSCREEN;
/** @type {Span} */
const NONE = [0, 0, 0];

/** @param {number} bits */
function format(bits){
    const value = pixelFormatForDepth(bits);
    assert.ok(value);
    return value;
}

const INDEX = format(8);
const RGB = format(32);
const ARGB = { ...RGB, flags: RGB.flags | 1, alphaMask: 0xff000000 };
const RGB24 = { ...RGB, bitCount: 24 };
const A1555 = { ...format(16), flags: 65, redMask: 0x7c00, greenMask: 0x3e0,
    alphaMask: 0x8000 };
const FORMATS = [INDEX, format(16), A1555, RGB24, RGB, ARGB,
    { ...A1555, flags: 64, alphaMask: 0 }, { ...RGB, redMask: 255, blueMask: 0xff0000 }];
/** @type {import('../../cache/scratch.js').Scratch} */
const FRESH = { bytes: n=>new Uint8Array(n), release: ()=>{}, shown: ()=>{} };
const ROOMS = blitRooms(()=>FRESH);

/** @param {number} seed */
function random(seed){
    return (n = HIGH)=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / HIGH * n);
    };
}

/** @param {number} left @param {number} top @param {number} right @param {number} bottom */
function rect(left, top, right, bottom){
    return { left, top, right, bottom };
}

/** @param {Format} pixelFormat */
function shape(pixelFormat, width = 8, height = 8, caps = SYS){
    return { flags: SIZED | dd.DDSD_PIXELFORMAT, width, height, caps, pixelFormat };
}

/** @param {number} fourCC */
function dxt(fourCC){
    return { ...INDEX, flags: dd.DDPF_FOURCC, bitCount: 0, fourCC };
}

class Pair {
    /** @param {World} env @param {4 | 8} width */
    constructor(env, width, options = 0, rows = 80){
        this.width = width;
        this.ram = env.frame;
        this.guest = width === 4 && env.hi ? 0x91000000 : env.frame.byteOffset;
        const guestRange = { backing: env.frame.byteOffset, address: this.guest,
            bytes: env.frame.length };
        this.engine = createDirectDrawState(env.run, { rows, pointerSize: width, guestRange });
        this.w = this.engine.native;
        this.h = this.engine.head;
        this.arena = new Uint8Array(env.run.memory.buffer, this.h * 4, this.engine.bytes);
        this.port = bufferPort(this.ram, width);
        this.offset = FIRST;
        this.shows = 0;
        /** @type {number[] | null} */
        this.dcPalette = null;
        this.js = createDirectDraw({
            screenWidth: 13, screenHeight: 9, wide: width === 8, emulated: !!(options & 1),
            onPresent: ()=>this.shows++,
            createDc: attributes=>{
                this.dcPalette = attributes.palette;
                return 0x1004;
            },
            surfaceCountOf: name=>name,
            allocate: bytes=>{
                const at = this.offset;
                this.offset += bytes;
                assert.ok(this.offset < WORK);
                return this.guest + at;
            },
        });
        this.ram.fill(0xa5);
        assert.equal(this.w.dd_bytes(rows), this.arena.length);
        assert.equal(this.w.dd_root(this.h, 0, 0, 7, 13, 9, options, ...this.span(OUT)), 0);
        this.root = this.word();
    }

    /** @param {number} offset @returns {Span} */
    span(offset, ready = ALL){
        const address = this.ram.byteOffset + offset;
        return [address >>> 0, Math.floor(address / HIGH), ready];
    }

    word(at = OUT){
        return this.port.u32(at);
    }

    /** @param {number} at @param {number[]} words */
    put(at, words){
        words.forEach((value, i)=>this.port.set32(at + i * 4, value));
    }

    /** @param {number} hr @param {() => number} call */
    refuse(hr, call){
        const before = this.ram.slice();
        const state = this.arena.slice();
        for (let i = 0; i < 2; i++)
        {
            assert.equal(call() >>> 0, hr);
            assert.deepEqual(this.ram, before);
            assert.deepEqual(this.arena, state);
        }
    }

    /** @param {number} op */
    rootCall(op, a = 0, b = 0, c = 0){
        return this.w.dd_root(this.h, this.root, op, a, b, c, 0, ...this.span(OUT)) >>> 0;
    }

    /** @param {number} [flags] */
    level(flags = dd.DDSCL_NORMAL){
        assert.equal(this.rootCall(1, flags), this.js.setCooperativeLevel(123, flags));
    }

    /** @param {number} id @param {number} op */
    call(id, op, a = 0, b = 0, c = 0, d = 0, at = OUT, ready = ALL){
        return this.w.dd_surface(this.h, id, op, a, b, c, d, ...this.span(at, ready)) >>> 0;
    }

    /** @param {number} id */
    ref(id, op = 0, via = 0){
        return this.w.dd_ref(this.h, id, op, via) >>> 0;
    }

    /** @param {number} id */
    info(id){
        assert.equal(this.call(id, 0), 0);
        return Array.from({ length: 28 }, (_, i)=>this.word(OUT + i * 4));
    }

    /** @param {Image} image */
    check({ id, js }){
        const a = this.info(id);
        const base = js.buffer - this.guest + this.ram.byteOffset;
        assert.deepEqual(a.slice(0, 8), [js.refCount, js.caps, js.caps2, js.width, js.height,
            js.pitch >>> 0, base >>> 0, Math.floor(base / HIGH)]);
        assert.deepEqual(a.slice(9, 17), [Number(js.programMemory), Number(js.implicit),
            js.mipMapCount, js.backBufferCount, Number(js.locked), js.dc ?? 0,
            Number(js.isLost() !== 0), js.uniquenessValue()]);
        assert.equal(a[25], js.version);
        assert.equal(a[26], this.root);
        return a;
    }

    /** @param {SurfaceVersion} version */
    layout(version){
        return (version >= 4 ? SURFACE_DESC2 : SURFACE_DESC).at(this.width);
    }

    /** @param {Request} request @param {Version} version */
    descriptor(request, version){
        const l = this.layout(version);
        this.ram.fill(0, ARG, ARG + l.SIZE);
        this.put(ARG, [l.SIZE, request.flags, request.height ?? 0, request.width ?? 0,
            request.pitch ?? 0, request.backBufferCount ?? 0,
            request.zBufferBitDepth ?? request.mipMapCount ?? 0]);
        this.port.set32(ARG + l.dwCaps, request.caps);
        if (version >= 4)
        {
            this.port.set32(ARG + l.dwCaps2, request.caps2 ?? 0);
        }
        this.port.setPtr(ARG + l.lpSurface, request.surfacePointer ?? 0);
        writePixelFormat(this.port, ARG + l.ddpfPixelFormat, request.pixelFormat ?? RGB);
        for (const [k, key] of [request.destColorKey, request.srcColorKey].entries())
        {
            if (key)
            {
                this.put(ARG + (k === 0 ? l.ddckCKDestBlt : l.ddckCKSrcBlt), [key.low, key.high]);
            }
        }
        return l;
    }

    /** @param {Request} request @param {Version} [version] @returns {Image} */
    make(request, version = 7, retry = false){
        const layout = this.descriptor(request, version);
        const start = request.surfacePointer ? request.surfacePointer - this.guest : this.offset;
        const made = this.js.createSurface(readSurfaceDesc(this.port, ARG, layout), { version });
        assert.equal(made.hr, 0);
        assert.ok(made.surface);
        const js = made.surface;
        const bytes = js.programMemory ? js.pitch * js.height : this.offset - start;
        const create = (read = ALL, resident = ALL, write = ALL)=>
            this.w.dd_create(this.h, this.root, version, 0, 0, ...this.span(ARG, read),
                ...this.span(start, resident), ...this.span(OUT, write));
        if (retry)
        {
            this.refuse(NEED + layout.SIZE, ()=>create(layout.SIZE - 1));
            this.refuse(NEED + 4, ()=>create(ALL, ALL, 3));
            this.refuse(NEED + bytes, ()=>create(ALL, bytes - 1));
            this.refuse(NEED + bytes, ()=>this.w.dd_create(this.h, this.root, version, 0, 0,
                ...this.span(ARG), ...NONE, ...this.span(OUT)));
        }
        const before = this.ram.slice();
        assert.equal(create() >>> 0, 0);
        const id = this.word();
        assert.equal(this.w.dd_whole(this.h), 1);
        bufferPort(before).set32(OUT, id);
        assert.deepEqual(this.ram, before);
        const image = { id, js };
        this.check(image);
        return image;
    }

    /** @param {Image} image @param {SurfaceVersion} v */
    describe({ id, js }, v){
        const l = this.layout(v);
        const expected = this.ram.slice();
        const port = bufferPort(expected, this.width);
        const src = js.getColorKey(dd.DDCKEY_SRCBLT).key ?? undefined;
        const dest = js.getColorKey(dd.DDCKEY_DESTBLT).key ?? undefined;
        const compressed = (js.pixelFormat.flags & dd.DDPF_FOURCC) !== 0;
        const pitch = js.programMemory ? ALL : js.pitch * Math.ceil(js.height / 4);
        const flags = SIZED | dd.DDSD_PIXELFORMAT | (compressed ? dd.DDSD_LINEARSIZE
            : dd.DDSD_PITCH) | (js.backBufferCount ? dd.DDSD_BACKBUFFERCOUNT : 0)
            | (js.mipMapCount ? dd.DDSD_MIPMAPCOUNT : 0) | (src ? dd.DDSD_CKSRCBLT : 0)
            | (dest ? dd.DDSD_CKDESTBLT : 0);
        writeSurfaceDesc(port, OUT, l, { flags, width: js.width, height: js.height,
            pitch: compressed ? pitch : js.pitch, backBufferCount: js.backBufferCount,
            mipMapCount: js.mipMapCount, caps: js.caps, caps2: js.caps2,
            pixelFormat: js.pixelFormat, surfacePointer: 0,
            srcColorKey: src, destColorKey: dest });
        this.port.set32(OUT, l.SIZE);
        assert.equal(this.w.dd_desc(this.h, id, 0, v, 0, ...this.span(OUT),
            ...NONE, 0), 0);
        assert.deepEqual(this.ram, expected);
    }

    /** @param {Image} image @param {number} which */
    key({ id, js }, which, low = 0, high = low, enabled = true){
        const hr = js.setColorKey(which, enabled ? { low, high } : null);
        assert.equal(this.call(id, 9, which, Number(enabled), low, high), hr);
        const kind = which & ~1;
        const got = js.getColorKey(kind);
        assert.equal(this.call(id, 10, kind), got.hr);
        if (got.key)
        {
            assert.deepEqual([this.word(), this.word(OUT + 4)], [got.key.low, got.key.high]);
        }
        const last = js.lastColorKey(kind);
        if (last)
        {
            assert.equal(this.call(id, 11, kind), 0);
            assert.deepEqual([this.word(), this.word(OUT + 4)], [last.low, last.high]);
        }
    }

    /** @param {Image} from @returns {Image} */
    attached(from, caps = 0, caps2 = 0){
        const found = from.js.getAttachedSurface(caps, caps2);
        this.refuse(NEED + 4, ()=>this.call(from.id, 3, caps, caps2, 0, 0, OUT, 3));
        assert.equal(this.call(from.id, 3, caps, caps2), found.hr);
        assert.ok(found.surface);
        const result = { id: this.word(), js: found.surface };
        this.check(result);
        return result;
    }

    /** @param {Image} image */
    drop({ id, js }){
        assert.equal(this.ref(id, 2), js.release());
        assert.equal(this.w.dd_whole(this.h), 1);
    }
}

/** @param {Pair} p */
function creations(p){
    const { h, w, js } = p;
    const input = shape(RGB);
    const l = p.descriptor(input, 7);
    const create = (outer = 0, at = FIRST, out = OUT)=>w.dd_create(h, p.root, 7, outer, 0,
        ...p.span(ARG), ...p.span(at), ...p.span(out));
    p.refuse(js.createSurface(null, { outer: 1 }).hr, ()=>create(1));
    p.refuse(js.createSurface(null).hr, ()=>create());
    p.level();
    p.refuse(BAD, ()=>create(0, ARG));
    p.refuse(BAD, ()=>create(0, FIRST, FIRST + 1));
    p.refuse(BAD, ()=>create(0, FIRST, ARG + l.SIZE - 3));
    p.port.set32(ARG, l.SIZE - 4);
    p.refuse(js.createSurface(readSurfaceDesc(p.port, ARG, l)).hr, ()=>create());
    const pick = random(0xb107);
    const versions = /** @type {const} */ ([1, 2, 4, 7]);
    const choices = [dd.DDSCAPS_COMPLEX, dd.DDSCAPS_FLIP, dd.DDSCAPS_PRIMARYSURFACE,
        dd.DDSCAPS_FRONTBUFFER, dd.DDSCAPS_BACKBUFFER, dd.DDSCAPS_TEXTURE,
        dd.DDSCAPS_MIPMAP, dd.DDSCAPS_OVERLAY, dd.DDSCAPS_WRITEONLY, dd.DDSCAPS_ZBUFFER,
        dd.DDSCAPS_VIDEOMEMORY, dd.DDSCAPS_SYSTEMMEMORY, dd.DDSCAPS_ALLOCONLOAD];
    let made = 0;
    for (let i = 0; i < 80; i++)
    {
        const version = versions[pick(4)];
        const caps = choices[pick(choices.length)] | choices[pick(choices.length)];
        const caps2 = pick(3) ? 0 : dd.DDSCAPS2_TEXTUREMANAGE;
        const request = { ...shape(FORMATS[pick(FORMATS.length)], pick(6), pick(6), caps),
            caps2, flags: SIZED | dd.DDSD_PIXELFORMAT | (pick(4) ? 0 : dd.DDSD_MIPMAPCOUNT),
            mipMapCount: pick(4) };
        const layout = p.descriptor(request, version);
        const before = p.offset;
        const result = js.createSurface(readSurfaceDesc(p.port, ARG, layout), { version });
        const call = ()=>w.dd_create(h, p.root, version, 0, 0, ...p.span(ARG),
            ...p.span(before), ...p.span(OUT));
        if (result.hr !== 0)
        {
            p.refuse(result.hr, call);
            continue;
        }
        assert.ok(result.surface);
        assert.equal(call(), 0);
        const image = { id: p.word(), js: result.surface };
        p.check(image);
        p.describe(image, version);
        p.drop(image);
        p.refuse(BAD, ()=>p.ref(image.id));
        made++;
    }
    assert.ok(made > 0 && made < 80);
    p.descriptor({ ...input, flags: input.flags | dd.DDSD_CKSRCBLT,
        srcColorKey: { low: 0, high: 1 } }, 7);
    p.refuse(js.createSurface(readSurfaceDesc(p.port, ARG, l)).hr, ()=>create());
    const good = p.make(input, 7, true);
    p.refuse(BAD, ()=>p.call(good.id, 0, 0, 0, 0, 0, good.js.buffer - p.guest));
    p.refuse(BAD, ()=>w.dd_surface(h, good.id, 0, 0, 0, 0, 0, ALL, ALL, ALL));
    p.refuse(BAD, ()=>w.dd_surface(h, good.id, 0, 0, 0, 0, 0, h * 4 - 2, 0, ALL));
    p.arena[0] ^= 1;
    p.refuse(ALL, ()=>p.ref(good.id));
    p.arena[0] ^= 1;
    // Both halves of the base must agree with the end of the original grant.
    const base = (FIRST_ROW + good.id % 16384 * 537 + 26) * 4;
    for (const byte of [base, base + 4])
    {
        p.arena[byte] ^= 1;
        assert.equal(w.dd_whole(h), 0);
        p.arena[byte] ^= 1;
    }
    assert.equal(w.dd_whole(h), 1);
    p.drop(good);
}

/** @param {Pair} p */
function chains(p){
    p.level(EXCLUSIVE);
    const chain = { flags: dd.DDSD_CAPS | dd.DDSD_BACKBUFFERCOUNT, backBufferCount: 2,
        caps: dd.DDSCAPS_PRIMARYSURFACE | dd.DDSCAPS_FLIP | dd.DDSCAPS_COMPLEX };
    const front = p.make(chain, 7, true);
    const back = p.attached(front, dd.DDSCAPS_BACKBUFFER);
    const last = p.attached(back);
    const around = p.attached(last, dd.DDSCAPS_FRONTBUFFER);
    assert.equal(around.id, front.id);
    p.drop(around);
    const z = p.make(shape(depthFormatForDepth(32), 13, 9, dd.DDSCAPS_ZBUFFER));
    const extra = p.make(shape(RGB, 13, 9));
    const members = [front, back, last];
    const f = front.js;
    assert.equal(p.rootCall(6), 0);
    assert.equal(p.word(OUT + 4), front.id);
    assert.equal(p.word(OUT + 8), p.js.videoBytes);
    assert.equal(p.rootCall(7, front.id), 0);
    assert.equal(p.word(), back.id);
    assert.equal(p.call(front.id, 1, z.id, 7, 4), f.addAttachedSurface(z.js, '7', '4'));
    assert.equal(p.ref(z.id, 0, 4), 1);
    assert.equal(p.call(front.id, 2, z.id, 4), f.deleteAttachedSurface(z.js, '4'));
    assert.equal(p.call(front.id, 1, extra.id, 7, 7), f.addAttachedSurface(extra.js, '7'));
    assert.equal(p.call(front.id, 2, back.id), f.deleteAttachedSurface(back.js));
    assert.equal(p.call(front.id, 1, extra.id, 4, 4), f.addAttachedSurface(extra.js, '4'));
    p.check(extra);
    p.describe(front, 7);
    assert.equal(p.call(front.id, 2, extra.id, 4), f.deleteAttachedSurface(extra.js, '4'));
    assert.equal(p.call(front.id, 2, z.id, 7), f.deleteAttachedSurface(z.js, '7'));
    for (const [i, image] of members.entries())
    {
        const at = image.js.buffer - p.guest;
        p.ram.fill(31 + i, at, at + image.js.pitch * image.js.height);
    }
    const pick = random(158);
    for (let i = 0; i < 35; i++)
    {
        const target = [null, null, last, back, extra, front][pick(6)];
        const beforeFlip = p.ram.slice(FIRST);
        assert.equal(p.call(front.id, 12, target?.id ?? 0), f.flip(target?.js));
        assert.deepEqual(p.ram.subarray(FIRST), beforeFlip);
        for (const image of members)
        {
            const info = p.check(image);
            assert.equal(info[18], image === front ? p.shows : 0);
        }
    }
    assert.equal(p.call(back.id, 12), back.js.flip());
    assert.equal(p.rootCall(2, 11, 6, 16), p.js.setDisplayMode(11, 6, 16));
    assert.equal(p.call(front.id, 12), f.flip());
    assert.equal(p.call(front.id, 14), f.restore());
    assert.equal(p.rootCall(5), p.js.restoreAllSurfaces());
    assert.equal(p.rootCall(3), p.js.restoreDisplayMode());
    p.js.setWindowInactive(true);
    assert.equal(p.rootCall(4, 1), 0);
    assert.equal(p.rootCall(5), p.js.restoreAllSurfaces());
    p.js.setWindowInactive(false);
    assert.equal(p.rootCall(4), 0);
    assert.equal(p.call(front.id, 14), f.restore());
    for (const image of members)
    {
        p.check(image);
    }
    assert.equal(p.rootCall(5), p.js.restoreAllSurfaces());
    p.level();
    assert.equal(p.call(front.id, 12), f.flip());
    p.drop(last);
    p.drop(front);
    p.check(back);
    p.drop(back);
    p.drop(z);
    p.drop(extra);
    assert.equal(p.rootCall(6), 0);
    assert.equal(p.word(), p.js.surfaceCount);
    assert.equal(p.ref(p.root, 0, 7), p.js.refCount('IDirectDraw7'));
}

/** @param {Pair} p */
function manualChain(p){
    const a = p.make(shape(RGB, 8, 8, SYS | dd.DDSCAPS_FRONTBUFFER), 1);
    const b = p.make(shape(RGB), 1);
    const c = p.make(shape(RGB), 2);
    const z = p.make({ flags: SIZED | dd.DDSD_ZBUFFERBITDEPTH, caps: dd.DDSCAPS_ZBUFFER,
        width: 8, height: 8, zBufferBitDepth: 24 }, 1);
    p.describe(z, 1);
    assert.equal(p.call(b.id, 1, a.id, 1, 1), b.js.addAttachedSurface(a.js, '1'));
    assert.equal(p.check(a)[27], 2);
    assert.equal(p.call(a.id, 12), a.js.flip());
    assert.equal(p.call(a.id, 2, b.id), a.js.deleteAttachedSurface(b.js));
    assert.equal(p.call(b.id, 2, a.id), b.js.deleteAttachedSurface(a.js));
    p.check(a);
    p.check(b);
    for (const other of [c, b, z])
    {
        assert.equal(p.call(a.id, 1, other.id), a.js.addAttachedSurface(other.js));
    }
    assert.equal(p.call(a.id, 2), a.js.deleteAttachedSurface(null));
    for (const image of [a, b, c, z])
    {
        p.check(image);
        p.drop(image);
    }
}

/** @param {Pair} p */
function mipmaps(p){
    const caps = dd.DDSCAPS_TEXTURE | dd.DDSCAPS_MIPMAP | dd.DDSCAPS_COMPLEX;
    const request = { ...shape(INDEX, 16, 4, caps),
        caps2: dd.DDSCAPS2_CUBEMAP | 0x5400 | dd.DDSCAPS2_TEXTUREMANAGE };
    for (const v of /** @type {const} */ ([4, 7]))
    {
        if (v === 7 && p.width === 8)
        {
            p.descriptor(request, v);
            const refused = p.js.createSurface(request, { version: v });
            p.refuse(refused.hr, ()=>p.w.dd_create(p.h, p.root, v, 0, 0, ...p.span(ARG),
                ...p.span(p.offset), ...p.span(OUT)));
            continue;
        }
        const top = p.make(request, v, true);
        const faces = top.js.enumAttachedSurfaces();
        for (const [i, face] of faces.entries())
        {
            assert.equal(p.call(top.id, 4, i), 0);
            p.check({ id: p.word(), js: face });
        }
        const face = p.attached(top, dd.DDSCAPS_TEXTURE, 0x1000);
        assert.equal(p.call(top.id, 18, ALL), top.js.setPriority(ALL));
        assert.equal(p.call(face.id, 18, 12), face.js.setPriority(12));
        let current = top;
        while (current.js.mipNext)
        {
            current = p.attached(current, dd.DDSCAPS_MIPMAP, dd.DDSCAPS2_MIPMAPSUBLEVEL);
            p.describe(current, v);
            p.key(current, 8, 123, 456);
            assert.equal(p.call(current.id, 5), current.js.setPalette(null));
        }
        assert.equal(p.call(top.id, 2, p.info(top.id)[21]),
            top.js.deleteAttachedSurface(top.js.mipNext));
        p.drop(top);
        assert.equal(face.js.destroyed, true);
        p.refuse(BAD, ()=>p.ref(current.id));
        p.refuse(BAD, ()=>p.ref(face.id));
    }
}

/** @param {Pair} p */
function palettes(p){
    assert.equal(p.rootCall(2, 13, 9, 8), p.js.setDisplayMode(13, 9, 8));
    const front = p.make({ flags: 1, caps: dd.DDSCAPS_PRIMARYSURFACE });
    const sprite = p.make(shape(INDEX));
    const plain = p.make(shape(RGB));
    const pick = random(93255);
    const { h, w } = p;
    for (const caps of [1, 256, 512, 4, 68, 1028])
    {
        const entries = Array.from({ length: 256 }, ()=>pick());
        p.put(DATA, entries);
        const { hr, palette } = p.js.createPalette(caps, entries);
        assert.ok(palette);
        const n = palette.entries.length;
        const create = (ready = ALL)=>w.dd_palette(h, p.root, 0, caps, 256, 7, 0,
            ...p.span(DATA, ready), ...p.span(OUT));
        p.refuse(NEED + n * 4, ()=>create(n * 4 - 1));
        assert.equal(create(), hr);
        const id = p.word();
        /** @param {number} op */
        const call = (op, start = 0, count = n, ready = ALL)=>w.dd_palette(h, id, op, start,
            count, 0, 0, ...p.span(DATA, ready), ...NONE) >>> 0;
        for (const image of [front, sprite, plain])
        {
            if (caps === 4 && image === sprite)
            {
                const dc = sprite.js.getDC();
                const acquire = (ready = ALL)=>p.call(sprite.id, 15, dc.dc ?? 0, ALL,
                    0, 0, 2300, ready);
                p.refuse(NEED + 1028, ()=>acquire(1027));
                assert.equal(acquire(), dc.hr);
                assert.equal(p.word(2300), n);
                assert.deepEqual(Array.from({ length: n }, (_, j)=>p.word(2304 + j * 4)),
                    p.dcPalette);
            }
            assert.equal(p.call(image.id, 5, id), image.js.setPalette(palette));
            assert.equal(p.ref(id), palette.refCount);
        }
        assert.equal(call(4), 0);
        assert.equal(p.word(DATA), palette.caps);
        assert.equal(p.call(sprite.id, 6), sprite.js.getPalette().hr);
        if (sprite.js.palette)
        {
            assert.equal(p.word(), id);
            assert.equal(p.ref(id, 2), palette.release());
        }
        for (let i = 0; i < 7; i++)
        {
            const first = i === 0 ? 0 : pick(n + 1);
            const count = i === 0 ? n : pick(n - first + 1);
            const values = Array.from({ length: count }, ()=>pick());
            p.put(DATA, values);
            if (count)
            {
                p.refuse(NEED + count * 4, ()=>call(1, first, count, count * 4 - 1));
            }
            assert.equal(call(1, first, count), palette.setEntries(first, values));
            for (const op of [2, 3])
            {
                const expected = p.ram.slice();
                const port = bufferPort(expected);
                const words = op === 2 ? palette.getEntries(0, n).entries : palette.pixels;
                words.forEach((value, j)=>port.set32(DATA + j * 4, value));
                p.refuse(NEED + n * 4, ()=>call(op, 0, n, n * 4 - 1));
                assert.equal(call(op), 0);
                assert.deepEqual(p.ram, expected);
            }
            assert.equal(p.check(front)[18], p.shows);
        }
        p.refuse(palette.setEntries(n, [1]), ()=>call(1, n, 1));
        p.refuse(palette.getEntries(ALL, 2).hr, ()=>call(2, ALL, 2));
        if (caps === 4)
        {
            assert.deepEqual(Array.from({ length: n }, (_, j)=>p.word(2304 + j * 4)),
                p.dcPalette);
            assert.equal(p.call(sprite.id, 16), sprite.js.releaseDC(0));
        }
        if (caps !== 4)
        {
            assert.equal(p.call(sprite.id, 5), sprite.js.setPalette(null));
            assert.equal(p.call(front.id, 5), front.js.setPalette(null));
        }
        const refs = palette.refCount;
        for (let i = 0; i < refs; i++)
        {
            assert.equal(p.ref(id, 2), palette.release());
        }
        assert.equal(palette.destroyed, true);
        assert.equal(p.check(sprite)[19], 0);
        assert.equal(p.check(front)[19], 0);
        p.refuse(BAD, ()=>call(2));
    }
    p.drop(sprite);
    p.drop(front);
    p.drop(plain);
    assert.equal(p.rootCall(3), p.js.restoreDisplayMode());
}

/** @param {Pair} p @param {number} at @param {Rect | undefined} area @returns {Span} */
function rectangle(p, at, area){
    if (!area)
    {
        return NONE;
    }
    p.put(at, [area.left, area.top, area.right, area.bottom]);
    return p.span(at);
}

/** @param {Pair} p */
function locks(p){
    const image = p.make(shape(ARGB, 9, 7));
    const { id, js } = image;
    const { h, w } = p;
    const size = js.pitch * js.height;
    const first = rect(2, 1, 8, 6);
    const second = rect(1, 3, 5, 6);
    const wrong = rect(-1, 2, 8, 6);
    const l = p.layout(7);
    /** @param {Rect | undefined} area */
    function lock(area, flags = 0, retry = false){
        p.ram.fill(0x71, OUT, OUT + 150);
        p.port.set32(OUT, l.SIZE);
        const box = rectangle(p, SRC, area);
        const call = (ready = ALL, resident = ALL, rectReady = ALL)=>w.dd_desc(h, id, 1, 7,
            flags, ...p.span(OUT, ready), box[0], box[1], rectReady, resident);
        if (retry)
        {
            p.refuse(NEED + 16, ()=>call(ALL, ALL, 15));
            p.refuse(NEED + l.SIZE, ()=>call(l.SIZE - 1));
            p.refuse(NEED + size, ()=>call(ALL, size - 1));
            p.refuse(BAD, ()=>w.dd_desc(h, id, 1, 7, flags, ...p.span(OUT),
                ...p.span(OUT + 8), size));
        }
        const before = p.ram.slice();
        const state = p.arena.slice();
        const result = js.lock(area, flags);
        assert.equal(call() >>> 0, result.hr);
        if (result.surfacePointer === null)
        {
            if (result.hr !== dd.DDERR_SURFACELOST)
            {
                bufferPort(before, p.width).setPtr(OUT + l.lpSurface, 0);
            }
            assert.deepEqual(p.arena, state);
            assert.deepEqual(p.ram, before);
        }
        else
        {
            const actual = p.ram.slice();
            p.ram.set(before);
            writeSurfaceDesc(p.port, OUT, l, { flags: SIZED | dd.DDSD_PITCH | dd.DDSD_PIXELFORMAT,
                height: js.height, width: js.width, pitch: result.pitch, backBufferCount: 0,
                mipMapCount: 0, caps: js.caps, caps2: js.caps2, pixelFormat: js.pixelFormat,
                surfacePointer: result.surfacePointer });
            assert.deepEqual(actual, p.ram);
        }
    }
    /** @param {Rect} [area] */
    function unlock(area){
        const box = rectangle(p, SRC, area);
        const call = (ready = ALL)=>w.dd_desc(h, id, 2, 7, 0, ...NONE, box[0], box[1],
            ready, 0);
        if (area)
        {
            p.refuse(NEED + 16, ()=>call(15));
        }
        const hr = js.unlock(area);
        if (hr === 0)
        {
            assert.equal(call(), hr);
        }
        else
        {
            p.refuse(hr, call);
        }
    }
    unlock();
    lock(wrong);
    lock(first, dd.DDLOCK_READONLY, true);
    lock(first);
    lock(second);
    unlock(wrong);
    unlock(first);
    assert.equal(p.check(image)[17], 0);
    const busy = ()=>w.dd_blt(h, id, id, 7, 0, 0, 0, 0, ...NONE, ...NONE, ...NONE,
        ALL, ALL, ...p.span(WORK));
    p.refuse(dd.DDERR_SURFACEBUSY, busy);
    const other = p.make(shape(ARGB, 9, 7));
    p.refuse(dd.DDERR_SURFACEBUSY, ()=>w.dd_blt(h, other.id, id, 7, 1, 0, 0, 0,
        ...NONE, ...NONE, ...NONE, ALL, ALL, ...NONE));
    p.drop(other);
    unlock();
    assert.equal(p.check(image)[17], 1);
    const dc = js.getDC();
    assert.ok(dc.dc);
    p.refuse(NEED + size, ()=>p.call(id, 15, dc.dc ?? 0, size - 1));
    assert.equal(p.call(id, 15, dc.dc, size), dc.hr);
    p.refuse(js.getDC().hr, ()=>p.call(id, 15, 123, size));
    lock(undefined);
    p.refuse(dd.DDERR_SURFACEBUSY, busy);
    assert.equal(p.call(id, 16), js.releaseDC(999));
    lock(rect(2, 1, 2, 1));
    unlock();
    lock(undefined);
    unlock();
    const at = 30000;
    const fields = dd.DDSD_LPSURFACE | dd.DDSD_WIDTH | dd.DDSD_HEIGHT | dd.DDSD_PITCH;
    const request = { flags: fields | dd.DDSD_PIXELFORMAT, pitch: 16, width: 7, height: 6,
        caps: 0, pixelFormat: format(16), surfacePointer: p.guest + at };
    p.descriptor(request, 7);
    const replace = (ready = ALL)=>w.dd_desc(h, id, 3, 7, 0, ...p.span(ARG),
        ...p.span(at, ready), 0);
    p.refuse(NEED + 96, ()=>replace(95));
    assert.equal(replace(), js.setSurfaceDesc(request, 0));
    p.check(image);
    lock(undefined);
    unlock();
    p.drop(image);
    const video = p.make(shape(RGB, 8, 8, dd.DDSCAPS_OFFSCREENPLAIN));
    assert.equal(p.rootCall(2, 10, 10, 16), p.js.setDisplayMode(10, 10, 16));
    p.port.set32(OUT, l.SIZE);
    p.refuse(video.js.lock().hr, ()=>w.dd_desc(h, video.id, 1, 7, 0,
        ...p.span(OUT), ...NONE, ALL));
    assert.equal(p.rootCall(3), p.js.restoreDisplayMode());
    p.drop(video);
}

/** @param {Pair} p */
function gamma(p){
    const image = p.make(shape(RGB));
    const { id, js } = image;
    const pick = random(0x1234);
    const ramp = Uint16Array.from({ length: 768 }, ()=>pick(65536));
    const bytes = new Uint8Array(ramp.buffer);
    const output = p.ram.subarray(DATA, DATA + bytes.length);
    for (const op of [19, 20, 19])
    {
        if (op === 20)
        {
            output.set(bytes);
            assert.equal(js.setGammaRamp(i=>ramp[i]), 0);
        }
        p.refuse(NEED + 1536, ()=>p.call(id, op, 0, 0, 0, 0, DATA, 1535));
        assert.equal(p.call(id, op, 0, 0, 0, 0, DATA), 0);
        assert.deepEqual(output, new Uint8Array(js.getGammaRamp().buffer));
        output.fill(0x11);
    }
    p.drop(image);
}

/** @param {Pair} p @param {Surface} js @returns {import('../ddraw/blit.reference.fixture.js').BlitSurface} */
function view(p, js){
    const f = js.pixelFormat;
    const colour = f.flags & dd.DDPF_RGB ? (f.redMask | f.greenMask | f.blueMask) >>> 0 : 0;
    const code = dd.DXT_CODES.indexOf(f.fourCC);
    const compressed = code < 0 ? undefined : code === 0 ? 'dxt1' : code < 3 ? 'dxt3' : 'dxt5';
    return { buffer: js.buffer - p.guest, pitch: js.pitch, width: js.width, height: js.height,
        bytesPerPixel: js.bytesPerPixel, depth: !!(js.caps & dd.DDSCAPS_ZBUFFER),
        depthMask: f.flags & dd.DDPF_ZBUFFER ? f.greenMask || undefined : undefined,
        compressed, keyMask: colour || undefined, channels: colour ? { red: f.redMask,
            green: f.greenMask, blue: f.blueMask, alpha: f.flags & 1 ? f.alphaMask : 0 }
            : undefined };
}

/** @param {Uint8Array} bytes @returns {import('../ddraw/blit.reference.fixture.js').BlitMemory} */
function memoryOver(bytes){
    return {
        windowMemory: (at, n)=>bytes.subarray(at, at + n),
        writeMemory: (at, values, from = 0, n = values.length - from)=>
            bytes.set(values.subarray(from, from + n), at),
    };
}

/** @param {Pair} p @param {Image} dest @param {Image | null} src @param {Job} job */
function compare(p, dest, src, job, retry = false){
    const { flags, x = 0, y = 0, fill = 0, mirror = 0, rop = dd.ROP.SRCCOPY,
        fast = false, srcRect, destRect, version = 7, sk, dk } = job;
    const { h, w } = p;
    const from = rectangle(p, SRC, srcRect);
    const to = rectangle(p, DST, destRect);
    p.put(FX, [fill, rop, mirror, sk?.[0] ?? 0, sk?.[1] ?? 0, dk?.[0] ?? 0, dk?.[1] ?? 0]);
    const fx = fast || job.noFx ? NONE : p.span(FX);
    const call = (read = ALL, write = ALL, work = WORK, ready = ALL, effects = ALL,
        rd = ALL, rs = ALL)=>w.dd_blt(h, dest.id, src?.id ?? 0, version, Number(fast), flags,
        x, y, to[0], to[1], rd, from[0], from[1], rs, fx[0], fx[1], effects,
        read, write, ...p.span(work, ready));
    const expected = p.ram.slice();
    const memory = memoryOver(expected);
    const srcColorKey = sk ? { low: sk[0], high: sk[1] } : src?.js.keyHeld(dd.DDCKEY_SRCBLT);
    const destColorKey = dk ? { low: dk[0], high: dk[1] }
        : version < 4 && !fast ? src?.js.lastColorKey(dd.DDCKEY_DESTBLT) ?? undefined
            : dest.js.keyHeld(dd.DDCKEY_DESTBLT);
    const request = { memory, flags, rooms: ROOMS, srcRect, src: src ? view(p, src.js) : null,
        dest: view(p, dest.js) };
    const hr = fast ? bltFast({ ...request, x, y, srcColorKey, destColorKey })
        : blt({ ...request, destRect, clipList: job.clip, fxGiven: !job.noFx,
            fx: { fillColor: fill, fillDepth: fill, ddfx: mirror, rop,
                srcColorKey, destColorKey } });
    if (hr !== 0)
    {
        p.refuse(hr, call);
        assert.deepEqual(p.ram, expected);
        return hr;
    }
    if (retry)
    {
        if (srcRect)
        {
            p.refuse(NEED + 16, ()=>call(ALL, ALL, WORK, ALL, ALL, ALL, 15));
        }
        if (destRect && !fast)
        {
            p.refuse(NEED + 16, ()=>call(ALL, ALL, WORK, ALL, ALL, 15));
        }
        if (!fast && !job.noFx)
        {
            p.refuse(NEED + 28, ()=>call(ALL, ALL, WORK, ALL, 27));
        }
        if (src)
        {
            const bytes = src.js.pitch * src.js.height;
            p.refuse(NEED + bytes, ()=>call(bytes - 1));
        }
        const n = dest.js.pitch * dest.js.height;
        p.refuse(NEED + n, ()=>call(ALL, n - 1));
        if (src === dest)
        {
            assert.ok(srcRect);
            const bytes = 4 * (srcRect.right - srcRect.left) * (srcRect.bottom - srcRect.top);
            p.refuse(NEED + bytes, ()=>call(ALL, ALL, WORK, bytes - 1));
            p.refuse(BAD, ()=>call(ALL, ALL, SRC));
            p.refuse(BAD, ()=>call(ALL, ALL, dest.js.buffer - p.guest));
        }
    }
    assert.equal(call() >>> 0, hr);
    assert.deepEqual(p.ram.subarray(0, WORK), expected.subarray(0, WORK),
        JSON.stringify({ job, dest: dest.id, src: src?.id }));
    assert.deepEqual(p.ram.subarray(WORK + 1024), expected.subarray(WORK + 1024));
    dest.js.changeUniquenessValue();
    dest.js.present();
    p.check(dest);
    return hr;
}

/** @param {Pair} p */
function bgr24(p){
    const bgr = p.make(shape(RGB24, 3, 2), 7, true);
    const argb = p.make(shape(ARGB, 3, 2));
    const rgb565 = p.make(shape(format(16), 3, 2));
    const at = bgr.js.buffer - p.guest;
    const pitch = bgr.js.pitch;
    assert.equal(bgr.js.bytesPerPixel, 3);
    assert.equal(pitch, p.width === 8 ? 12 : 16);
    const rows = p.ram.subarray(at, at + 2 * pitch);
    rows.fill(0xd1, 0, pitch);
    rows.fill(0xe2, pitch);
    rows.set([0, 0, 255, 0, 255, 0, 255, 0, 0]);
    rows.set([0x12, 0x34, 0x56, 0, 0, 0, 255, 255, 255], pitch);
    const before = rows.slice();
    const full = rect(0, 0, 3, 2);
    const outside = rect(0, 0, 4, 2);
    const unsupported = dd.DDERR_UNSUPPORTED;
    const fill = dd.DDBLT_COLORFILL;
    assert.equal(compare(p, bgr, null, { flags: fill, fill: 0x102030 }), unsupported);
    assert.equal(compare(p, bgr, null, { flags: fill, noFx: true }), unsupported);
    for (const fast of [false, true])
    {
        const job = { flags: 0, fast, srcRect: full };
        assert.equal(compare(p, bgr, argb, job), unsupported);
        assert.equal(compare(p, bgr, bgr, job), unsupported);
        assert.equal(compare(p, bgr, argb, { ...job, srcRect: outside }), unsupported);
        p.refuse(unsupported, ()=>p.w.dd_blt(p.h, bgr.id, argb.id, 7, Number(fast), 0,
            0, 0, ...NONE, ...NONE, ...NONE, 0, 0, ...NONE));
        assert.deepEqual(rows, before);

        // Make a missed write visible independently on both paths.
        for (const image of [argb, rgb565])
        {
            const start = image.js.buffer - p.guest;
            p.ram.fill(0x71, start, start + image.js.pitch * 2);
            assert.equal(compare(p, image, bgr, job, true), dd.DD_OK);
            assert.deepEqual(rows, before);
        }
        const first = argb.js.buffer - p.guest;
        assert.equal(p.word(first), 0xffff0000);
        assert.equal(p.word(first + argb.js.pitch), 0xff563412);
        const packed = rgb565.js.buffer - p.guest;
        assert.deepEqual(p.ram.slice(packed, packed + 8),
            Uint8Array.of(0, 0xf8, 0xe0, 7, 31, 0, 0x71, 0x71));
    }
    p.key(bgr, dd.DDCKEY_SRCBLT, 0xff0000);
    assert.equal(compare(p, argb, bgr, { flags: dd.DDBLT_KEYSRC }), unsupported);
    assert.equal(compare(p, rgb565, bgr, { flags: dd.DDBLTFAST_SRCCOLORKEY, fast: true }),
        unsupported);
    assert.deepEqual(rows, before);
    p.drop(rgb565);
    p.drop(argb);
    p.drop(bgr);
}

/** @param {Pair} p @param {Image} src @param {Image} dest @param {Image[]} compressed */
function blockEdges(p, src, dest, compressed){
    const at = src.js.buffer - p.guest;
    const dxt1 = compressed[0];
    const first = dxt1.js.buffer - p.guest;
    p.ram.fill(0, at, at + src.js.pitch * src.js.height);
    assert.equal(compare(p, dxt1, src, { flags: 0 }, true), dd.DD_OK);
    assert.equal(p.word(first), 0);
    assert.equal(p.word(first + 4), ALL);

    // Exactly one texel contributes to the colour fit at the alpha threshold.
    p.port.set32(at, 0x80ff0000);
    assert.equal(compare(p, dxt1, src, { flags: 0 }), dd.DD_OK);
    assert.equal(p.word(first), 0xf800f800);
    assert.equal(p.word(first + 4), 0xfffffffc);

    // A flat colour between RGB565 levels has nonzero error and a singular fit.
    const dxt5 = compressed[4];
    const last = dxt5.js.buffer - p.guest;
    const corner = rect(7, 7, 8, 8);
    p.port.set32(at + 7 * src.js.pitch + 28, 0xff123456);
    assert.equal(compare(p, dxt5, src, { flags: 0, srcRect: corner }, true), dd.DD_OK);
    assert.equal(p.word(last + 8), 0x11aa11aa);
    assert.equal(p.word(last + 12), 0);

    const pixel = rect(2, 3, 3, 4);
    const job = { flags: dd.DDBLT_DDFX, mirror: 6, destRect: pixel };
    assert.equal(compare(p, dest, src, job, true), dd.DD_OK);
    assert.equal(p.word(dest.js.buffer - p.guest + 3 * dest.js.pitch + 8), 0x123456);
    assert.equal(compare(p, dest, src, { ...job, destRect: rect(2, 3, 3, 3) }),
        dd.DDERR_INVALIDRECT);
}

/** @param {Pair} p */
function pixels(p){
    const pick = random(0xf173b1);
    const images = FORMATS.map(f=>p.make(shape(f)));
    const compressed = dd.DXT_CODES.map(code=>p.make(shape(dxt(code))));
    const depth = p.make(shape(depthFormatForDepth(32), 8, 8, dd.DDSCAPS_ZBUFFER));
    const dest = images[4];
    const src = images[5];
    const keyed = p.make({ ...shape(RGB), flags: SIZED | dd.DDSD_PIXELFORMAT | dd.DDSD_CKSRCBLT,
        srcColorKey: { low: 0x12445566, high: 0x12445566 } });
    const full = rect(0, 0, 8, 8);
    const small = rect(1, 2, 6, 6);
    const wrong = rect(0, 0, 9, 8);
    const { h, w } = p;
    for (let i = FIRST; i < p.offset; i++)
    {
        p.ram[i] = pick(256);
    }
    const raw = (flags = 0, fast = 0, source = src.id)=>w.dd_blt(h, dest.id, source, 7,
        fast, flags, 0, 0, ...NONE, ...NONE, ...NONE, ALL, ALL, ...p.span(WORK));
    p.refuse(BAD, ()=>raw(dd.DDBLT_KEYSRC));
    p.refuse(BAD, ()=>raw(dd.DDBLT_KEYDESTOVERRIDE));
    p.refuse(BAD, ()=>raw(dd.DDBLT_KEYSRC | dd.DDBLT_KEYSRCOVERRIDE));
    p.refuse(BAD, ()=>raw(dd.DDBLT_COLORFILL, 0, 0));
    p.refuse(BAD, ()=>raw(0, 1, 0));
    p.describe(keyed, 7);
    const line = rect(0, 0, 6, 1);
    const sourceWords = [0x11445565, 0x33445566, 0x55445567, 0xff445568, 0xee445569, ALL];
    const targetWords = [0x11000011, 0x22000011, 0x33000011, 0x44000011, 0x55000022, 0];
    p.put(keyed.js.buffer - p.guest, sourceWords);
    p.key(dest, dd.DDCKEY_DESTBLT, 0x99000011);
    for (const fast of [true, false])
    {
        p.put(dest.js.buffer - p.guest, targetWords);
        const flags = fast ? 3 : dd.DDBLT_KEYSRC | dd.DDBLT_KEYDEST;
        assert.equal(compare(p, dest, keyed, { flags, fast, srcRect: line, destRect: line }), 0);
    }
    p.put(dest.js.buffer - p.guest, targetWords);
    const overrides = dd.DDBLT_KEYSRCOVERRIDE | dd.DDBLT_KEYDESTOVERRIDE;
    assert.equal(compare(p, dest, keyed, { flags: overrides, srcRect: line, destRect: line,
        sk: [0xff445566, 0x11445568], dk: [0xab000011, 0xfe000022] }, true), 0);
    p.key(keyed, dd.DDCKEY_DESTBLT, 0x22);
    p.key(keyed, dd.DDCKEY_DESTBLT, 0, 0, false);
    p.describe(keyed, 3);
    for (const version of /** @type {const} */ ([2, 3, 4]))
    {
        p.put(dest.js.buffer - p.guest, targetWords);
        compare(p, dest, keyed, { flags: dd.DDBLT_KEYDEST, version });
    }
    p.drop(keyed);
    compare(p, dest, null, { flags: dd.DDBLT_COLORFILL, fill: 0x7f020304 }, true);
    compare(p, depth, null, { flags: dd.DDBLT_DEPTHFILL, destRect: small,
        fill: 0xabcdef01 }, true);
    compare(p, dest, src, { flags: dd.DDBLT_DDFX, mirror: 6, srcRect: small,
        destRect: full }, true);
    compare(p, dest, dest, { flags: dd.DDBLT_DDFX, mirror: 2, srcRect: small,
        destRect: full }, true);
    compare(p, dest, dest, { flags: 0, fast: true, x: 2, y: 3, srcRect: small }, true);
    const pixel = p.word(src.js.buffer - p.guest);
    p.key(src, dd.DDCKEY_SRCBLT, pixel ^ 0xff000000, 55);
    p.key(dest, dd.DDCKEY_DESTBLT, p.word(dest.js.buffer - p.guest));
    p.key(src, dd.DDCKEY_SRCBLT | dd.DDCKEY_COLORSPACE, 1, 2);
    p.key(src, dd.DDCKEY_DESTBLT, p.word(dest.js.buffer - p.guest + 4));
    p.key(src, dd.DDCKEY_DESTBLT, 0, 0, false);
    p.describe(src, 7);
    compare(p, dest, src, { flags: dd.DDBLT_KEYSRC });
    compare(p, dest, src, { flags: dd.DDBLT_KEYDEST, version: 1 });
    compare(p, dest, src, { flags: dd.DDBLTFAST_SRCCOLORKEY | dd.DDBLTFAST_DESTCOLORKEY,
        fast: true });
    for (const flags of [dd.DDBLT_COLORFILL, dd.DDBLT_ROP, dd.DDBLT_DDFX, 0])
    {
        compare(p, dest, src, { flags, srcRect: wrong, mirror: 8, rop: 0x1234 });
    }
    compare(p, dest, src, { flags: 0, fast: true, srcRect: wrong });
    compare(p, dest, src, { flags: 0, fast: true, x: -1 });
    compare(p, dest, src, { flags: 0, destRect: rect(2, 2, 2, 6) });
    compare(p, dest, src, { flags: 0, destRect: rect(3, 5, 1, 2) });
    compare(p, dest, null, { flags: dd.DDBLT_ROP, rop: dd.ROP.BLACKNESS });
    compare(p, dest, src, { flags: dd.DDBLT_ROP, rop: dd.ROP.WHITENESS });
    const clipper = p.js.createClipper(0).clipper;
    assert.ok(clipper);
    assert.equal(w.dd_clip(h, 0, 0, 0, ...p.span(OUT)), 0);
    const clipId = p.word();
    const clip = [rect(-1, 2, 5, 7), rect(3, 1, 7, 5)];
    clip.forEach((box, i)=>rectangle(p, LIST + i * 16, box));
    assert.equal(p.call(dest.id, 7, clipId), dest.js.setClipper(clipper));
    p.refuse(dd.DDERR_NOCLIPLIST, ()=>raw());
    p.refuse(dd.DDERR_BLTFASTCANTCLIP, ()=>raw(0, 1));
    const list = (ready = ALL)=>w.dd_clip(h, clipId, 1, 2, ...p.span(LIST, ready));
    p.refuse(NEED + 32, ()=>list(31));
    assert.equal(list(), clipper.setClipList(clip));
    assert.equal(w.dd_clip(h, clipId, 3, 0, ...NONE), Number(clipper.isClipListChanged()));
    assert.equal(w.dd_clip(h, clipId, 3, 0, ...NONE), Number(clipper.isClipListChanged()));
    assert.equal(w.dd_clip(h, clipId, 2, 0, ...p.span(OUT)), 0);
    assert.deepEqual(p.ram.slice(OUT + 8, OUT + 40), p.ram.slice(LIST, LIST + 32));
    compare(p, dest, src, { flags: dd.DDBLT_DDFX, mirror: 6, clip,
        destRect: rect(-3, -2, 11, 12), srcRect: rect(-1, -1, 9, 10) });
    compare(p, dest, src, { flags: 0, clip, destRect: rect(-10, -4, 0, 0), srcRect: wrong });
    compare(p, dest, null, { flags: dd.DDBLT_COLORFILL, clip, fill: 0xfedcbabe });
    const all = [...images, ...compressed];
    let made = 0;
    for (let i = 0; i < 360; i++)
    {
        const fast = i % 4 === 0;
        const pool = fast ? images : all;
        const target = i % 5 === 1 ? dest : pool[pick(pool.length)];
        const source = pick(4) ? pool[pick(pool.length)] : target;
        if (target === dest && fast)
        {
            continue;
        }
        const clips = target === dest ? clipper.clipList : undefined;
        const left = pick(4);
        const top = pick(4);
        const sourceBox = rect(left, top, 5 + pick(4), 5 + pick(4));
        const destBox = rect(clips ? pick(8) - 5 : pick(4), pick(4), 5 + pick(clips ? 8 : 4),
            5 + pick(4));
        const srcKey = [pick(0x800000), 0x800000 + pick(0x800000)];
        const dstKey = [pick(0x800000), 0x800000 + pick(0x800000)];
        const useSrc = pick(4) === 0;
        const useDst = pick(3) === 0;
        const flags = dd.DDBLT_DDFX | (useSrc ? dd.DDBLT_KEYSRCOVERRIDE : 0)
            | (useDst ? dd.DDBLT_KEYDESTOVERRIDE : 0);
        const hr = compare(p, target, source, { fast, flags: fast ? pick(4) : flags,
            x: pick(left + 1), y: pick(top + 1), destRect: destBox, srcRect: sourceBox,
            mirror: pick(4) * 2, clip: clips, sk: !fast && useSrc ? srcKey : undefined,
            dk: !fast && useDst ? dstKey : undefined });
        made += Number(hr === 0);
    }
    assert.ok(made > 120 && made < 360);
    assert.equal(p.call(dest.id, 7), dest.js.setClipper(null));
    assert.equal(p.call(src.id, 7, clipId), src.js.setClipper(clipper));
    compare(p, dest, src, { flags: 0 });
    compare(p, dest, src, { flags: 0, fast: true });
    assert.equal(p.call(src.id, 7), src.js.setClipper(null));
    assert.equal(w.dd_clip(h, clipId, 4, 99, ...NONE), clipper.setHWnd(99));
    p.refuse(clipper.setClipList(null), list);
    p.refuse(NEED + 16, ()=>w.dd_clip(h, clipId, 5, 1, ...p.span(LIST, 15)));
    assert.equal(w.dd_clip(h, clipId, 5, 1, ...p.span(LIST)), 0);
    assert.equal(p.call(dest.id, 7, clipId), dest.js.setClipper(clipper));
    compare(p, dest, null, { flags: dd.DDBLT_COLORFILL, fill: 0x11111111, clip: [clip[0]] });
    assert.equal(w.dd_clip(h, clipId, 4, 0, ...NONE), clipper.setHWnd(0));
    compare(p, dest, null, { flags: dd.DDBLT_COLORFILL, fill: 0x22222222, clip });
    assert.equal(p.call(dest.id, 7), dest.js.setClipper(null));
    assert.equal(p.ref(clipId, 2), clipper.release());
    compare(p, compressed[0], compressed[2], { flags: 0, fast: true });
    for (const target of compressed)
    {
        p.describe(target, 7);
        const block = ()=>w.dd_blt(h, target.id, dest.id, 7, 0, 0, 0, 0, ...NONE,
            ...NONE, ...NONE, ALL, ALL, ...p.span(WORK, 63));
        p.refuse(NEED + 64, block);
        compare(p, target, dest, { flags: 0 }, true);
        compare(p, dest, target, { flags: 0 }, true);
    }
    blockEdges(p, src, dest, compressed);
    for (const image of [...all, depth])
    {
        p.drop(image);
    }
}

/** @param {Pair} p */
function capacity(p){
    p.level(EXCLUSIVE);
    const live = [];
    const one = shape(RGB, 1, 1);
    // The root has a row of its own.
    while (live.length < PIECE - 2)
    {
        live.push(p.make(one));
    }
    const chain = { flags: dd.DDSD_CAPS | dd.DDSD_BACKBUFFERCOUNT, backBufferCount: 1,
        caps: dd.DDSCAPS_PRIMARYSURFACE | dd.DDSCAPS_FLIP | dd.DDSCAPS_COMPLEX };
    p.descriptor(chain, 7);
    p.refuse(NEED, ()=>p.w.dd_create(p.h, p.root, 7, 0, 0,
        ...p.span(ARG), ...p.span(p.offset), ...p.span(OUT)));
    p.engine.grow();
    // One in either piece.
    const front = p.make(chain, 7, true);
    live.push(front);
    while (live.length < PIECE * 2 - 2)
    {
        live.push(p.make(one));
    }
    p.refuse(NEED, ()=>{
        p.descriptor(one, 7);
        return p.w.dd_create(p.h, p.root, 7, 0, 0, ...p.span(ARG), ...p.span(p.offset),
            ...p.span(OUT));
    });
    live.forEach(image=>p.check(image));
    const pick = random(77);
    while (live.length > 0)
    {
        const [gone] = live.splice(pick(live.length), 1);
        p.drop(gone);
        p.refuse(BAD, ()=>p.ref(gone.id));
    }
    assert.equal(p.rootCall(6), 0);
    assert.equal(p.word(), 0);
}

/** @param {Pair} p */
function overlapping(p){
    const base = 32769;
    const flags = SIZED | dd.DDSD_PIXELFORMAT | dd.DDSD_PITCH | dd.DDSD_LPSURFACE;
    const user = { ...shape(RGB), flags, pitch: 36, surfacePointer: p.guest + base };
    const a = p.make(user, 7, true);
    const b = p.make({ ...user, surfacePointer: user.surfacePointer + 5, pitch: 40 });
    const pick = random(400);
    for (let i = 0; i < 330; i++)
    {
        p.ram[base + i] = pick(256);
    }
    compare(p, b, a, { flags: dd.DDBLT_DDFX, mirror: 4, srcRect: rect(0, 0, 6, 7) }, true);
    compare(p, a, b, { flags: 0, fast: true, srcRect: rect(1, 1, 6, 7) }, true);
    // Rows of two strides part as they go down: no one order of them keeps what is read.
    const apart = p.make({ ...user, surfacePointer: user.surfacePointer + 5, pitch: 76,
        height: 4 });
    for (let i = 0; i < 36; i++)
    {
        const [dest, src] = [[apart, a], [a, apart], [a, b], [a, a]][i % 4];
        const width = 3 + pick(6);
        const height = 2 + pick(3);
        const [left, top] = [pick(9 - width), pick(src.js.height + 1 - height)];
        compare(p, dest, src, { flags: 0, fast: true, x: pick(9 - width),
            y: pick(dest.js.height + 1 - height),
            srcRect: rect(left, top, left + width, top + height) });
    }
    p.drop(apart);
    const negative = { ...user, pitch: -36, surfacePointer: user.surfacePointer + 7 * 36 };
    const replacement = { ...negative, caps: 0, flags: flags & ~dd.DDSD_CAPS };
    p.descriptor(replacement, 7);
    const hr = a.js.setSurfaceDesc(replacement, 0);
    assert.equal(hr, BAD);
    p.refuse(hr, ()=>p.w.dd_desc(p.h, a.id, 3, 7, 0, ...p.span(ARG), ...p.span(base), 0));
    p.check(a);
    // A corrupted sign can keep exactly the same byte count.
    const arena = bufferPort(p.arena);
    const stride = (FIRST_ROW + a.id % 16384 * 537 + 25) * 4;
    assert.equal(arena.u32(stride), 36);
    arena.set32(stride, -36);
    assert.equal(p.w.dd_whole(p.h), 0);
    arena.set32(stride, 36);
    p.drop(a);
    p.drop(b);
    p.descriptor(negative, 7);
    const direct = p.js.createSurface(negative);
    assert.equal(direct.hr, BAD);
    p.refuse(direct.hr, ()=>p.w.dd_create(p.h, p.root, 7, 0, 0,
        ...p.span(ARG), ...p.span(base), ...p.span(OUT)));
    for (const version of /** @type {const} */ ([4, 7]))
    {
        const layout = p.descriptor(negative, version);
        const request = readSurfaceDesc(p.port, ARG, layout);
        assert.ok(request);
        assert.equal(request.pitch, -36 >>> 0);
        const refused = p.js.createSurface(request, { version });
        assert.equal(refused.hr, BAD);
        assert.equal(refused.surface, null);
        p.refuse(refused.hr, ()=>p.w.dd_create(p.h, p.root, version, 0, 0,
            ...p.span(ARG), ...p.span(base), ...p.span(OUT)));
    }
}

/** @param {Pair} p */
function signedPitch(p){
    p.level();
    const at = 25000;
    const pitch = 36;
    const flags = SIZED | dd.DDSD_PIXELFORMAT | dd.DDSD_PITCH | dd.DDSD_LPSURFACE;
    const request = { ...shape(RGB), flags, pitch: -pitch,
        surfacePointer: p.guest + at + pitch * 7 };
    const layout = p.descriptor(request, 7);
    const { h, w } = p;
    const create = (resident = ALL)=>w.dd_create(h, p.root, 7, 0, 0,
        ...p.span(ARG), ...p.span(at, resident), ...p.span(OUT));
    p.port.setPtr(ARG + layout.lpSurface, p.guest + at);
    p.refuse(BAD, create);
    p.port.setPtr(ARG + layout.lpSurface, request.surfacePointer);
    p.refuse(NEED + pitch * 8, ()=>create(pitch * 8 - 1));
    assert.equal(create(), 0);
    const id = p.word();
    const info = p.info(id);
    assert.equal(info[5], -pitch >>> 0);
    assert.equal(info[6] + HIGH * info[7], p.ram.byteOffset + at + pitch * 7);
    const pick = random(753);
    const before = p.ram.subarray(at, at + pitch * 8);
    for (let i = 0; i < before.length; i++)
    {
        before[i] = pick(256);
    }
    // blit.js requires forward spans. Reverse whole rows, including their guards, at both ends.
    /** @param {Uint8Array} rows */
    const reverse = rows=>rows.map((_, i)=>rows[(7 - Math.floor(i / pitch)) * pitch + i % pitch]);
    const oracle = reverse(before);
    const surface = { buffer: 0, pitch, width: 8, height: 8, bytesPerPixel: 4 };
    const srcRect = rect(1, 2, 7, 7);
    const hr = blt({ memory: memoryOver(oracle), rooms: ROOMS, src: surface, dest: surface,
        srcRect, flags: dd.DDBLT_DDFX, fx: { ddfx: 2 } });
    p.put(FX, [0, 0, 2, 0, 0, 0, 0]);
    const from = rectangle(p, SRC, srcRect);
    const call = (ready = ALL)=>w.dd_blt(h, id, id, 7, 0, dd.DDBLT_DDFX, 0, 0,
        ...NONE, ...from, ...p.span(FX), ALL, ALL, ...p.span(WORK, ready));
    p.refuse(NEED + 120, ()=>call(119));
    assert.equal(call(), hr);
    assert.deepEqual(before, reverse(oracle));
    // Moved within itself up, down and aside: which row is read first goes by the stride's sign.
    for (const [x, y] of [[1, 0], [1, 3], [0, 2], [2, 2], [1, 1]])
    {
        const moved = reverse(before);
        assert.equal(bltFast({ memory: memoryOver(moved), rooms: ROOMS, src: surface, dest: surface,
            srcRect, x, y, flags: 0 }), 0);
        assert.equal(w.dd_blt(h, id, id, 7, 1, 0, x, y, ...NONE, ...from, ...NONE, ALL, ALL,
            ...p.span(WORK)), 0);
        assert.deepEqual(before, reverse(moved), `to ${x}, ${y}`);
    }
    assert.equal(p.ref(id, 2), 0);
}

for (const wide of [false, true])
{
    test(`DirectDraw descriptors, lifetimes and all pixels in memory${wide ? 64 : 32}`, async t=>{
        const env = await world(wide, { devices: 1, blocks: 1 }, 65536);
        t.after(env.close);
        for (const width of /** @type {const} */ ([4, 8]))
        {
            if (!wide && width === 8)
            {
                continue;
            }
            const p = new Pair(env, width);
            try
            {
                assert.equal(p.span(OUT)[1], Number(wide));
                creations(p);
                chains(p);
                manualChain(p);
                mipmaps(p);
                p.shows = 0;
                palettes(p);
                locks(p);
                gamma(p);
                pixels(p);
                bgr24(p);
                overlapping(p);
                assert.equal(p.rootCall(6), 0);
                assert.equal(p.word(), 0);
                assert.equal(p.ref(p.root, 2), p.js.release());
            }
            finally
            {
                p.engine.dispose();
            }
            const signed = new Pair(env, width, 2, 4);
            try
            {
                capacity(signed);
                signedPitch(signed);
            }
            finally
            {
                signed.engine.dispose();
            }
        }
    });
}
