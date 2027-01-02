/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * DirectDraw's objects over the crate against the JavaScript they took the place of: seeded
 * programs of calls made on both, every answer, every field of every object, every pixel and
 * everything told to others compared after each.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { world } from '../d3d-device-rust/memory.fixture.js';
import { blitRooms, blt, bltFast } from './blit.reference.fixture.js';
import * as dd from './constants.js';
import { createDirectDraw } from './objects.js';
import { createDirectDraw as createReference, pixelFormatForDepth }
    from './objects.reference.fixture.js';
import { bytesPerPixel } from './structs.js';
import { DirectDrawTable } from './table.js';

const BYTES = 1 << 20;
/** A program's addresses, past four gigabytes for one of 64 bits. */
const GUEST = Object.freeze({ 4: 0x91000000, 8: 0x7ff812340000 });
const STEPS = 2500;
const PRIMARY_CHAIN = dd.DDSCAPS_PRIMARYSURFACE | dd.DDSCAPS_FLIP | dd.DDSCAPS_COMPLEX;
const SIZED = dd.DDSD_CAPS | dd.DDSD_WIDTH | dd.DDSD_HEIGHT;
const MIPS = dd.DDSCAPS_TEXTURE | dd.DDSCAPS_MIPMAP | dd.DDSCAPS_COMPLEX;
/** @param {number} bits */
const format = bits=>/** @type {any} */ (pixelFormatForDepth(bits));
const RGB = format(32);
const INDEXED = format(8);
const ARGB = { ...RGB, flags: RGB.flags | dd.DDPF_ALPHAPIXELS, alphaMask: 0xff000000 };
const A1555 = { ...format(16), flags: RGB.flags | dd.DDPF_ALPHAPIXELS, redMask: 0x7c00,
    greenMask: 0x3e0, alphaMask: 0x8000 };
/** @param {number} code */
const blocks = code=>({ ...INDEXED, flags: dd.DDPF_FOURCC, bitCount: 0, fourCC: code });
const DEPTH = { ...INDEXED, flags: dd.DDPF_ZBUFFER, bitCount: 16, greenMask: 0xffff };
const FORMATS = [INDEXED, format(16), A1555, RGB, ARGB, blocks(dd.DXT_CODES[0]),
    blocks(dd.DXT_CODES[4])];
const ROOMS = blitRooms(()=>({ bytes: n=>new Uint8Array(n), release: ()=>{}, shown: ()=>{} }));
/** @type {readonly (keyof typeof GUEST)[]} */
const WIDTHS = [4, 8];

/** @param {number} seed */
function random(seed){
    return (/** @type {number} */ most)=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / 2 ** 32 * most);
    };
}

/** A program's heap, a block it gave back given out again. @param {number} base */
function heap(base){
    let next = 0x1000;
    /** @type {Map<number, number>} */
    const sizes = new Map();
    /** @type {number[]} */
    const spare = [];
    return {
        /** @param {number} bytes */
        allocate(bytes){
            const found = spare.findIndex(at=>(sizes.get(at) ?? 0) >= bytes);
            if (found >= 0)
            {
                return spare.splice(found, 1)[0];
            }
            const size = (bytes + 31) & ~15;
            if (next + size > BYTES - 0x10000)
            {
                return 0;
            }
            const at = base + next;
            next += size;
            sizes.set(at, size);
            return at;
        },
        /** @param {number} at */
        free(at){
            assert.ok(sizes.has(at) && !spare.includes(at), `0x${at.toString(16)} given back`);
            spare.push(at);
            spare.sort((a, b)=>a - b);
        },
    };
}

/** What a blit's caller had checked before it called the JavaScript one. */
const keyedBy = (/** @type {any} */ surface, /** @type {number} */ which)=>
    surface.keyHeld(which);

/** @param {any} s */
function view(s){
    const f = s.pixelFormat;
    const colour = f.flags & dd.DDPF_RGB ? (f.redMask | f.greenMask | f.blueMask) >>> 0 : 0;
    const code = dd.DXT_CODES.indexOf(f.fourCC);
    return { buffer: s.buffer, pitch: s.pitch, width: s.width, height: s.height,
        bytesPerPixel: s.bytesPerPixel, depth: (s.caps & dd.DDSCAPS_ZBUFFER) !== 0,
        depthMask: f.flags & dd.DDPF_ZBUFFER ? f.greenMask || undefined : undefined,
        compressed: /** @type {any} */ (code < 0 ? undefined
            : code === 0 ? 'dxt1' : code < 3 ? 'dxt3' : 'dxt5'),
        keyMask: colour || undefined,
        channels: colour ? { red: f.redMask, green: f.greenMask, blue: f.blueMask,
            alpha: f.flags & dd.DDPF_ALPHAPIXELS ? f.alphaMask : 0 } : undefined };
}

/** Why a surface takes no part in a blit. @param {any} s @param {boolean} copies */
function refusal(s, copies){
    if (s.isLost() !== 0)
    {
        return dd.DDERR_SURFACELOST;
    }
    if (s.locked || s.dc !== null)
    {
        return dd.DDERR_SURFACEBUSY;
    }
    return s.bytesPerPixel === 0 && !copies ? dd.DDERR_UNSUPPORTED : 0;
}

/**
 * The blit as DirectDraw's calls made it over the JavaScript: their checks, then the blitter.
 *
 * @param {any} memory @param {any} dest @param {any} from
 * @param {import('./surface.js').BlitRequest} request
 */
function referenceBlit(memory, dest, from, request){
    const { flags, fx, version, fast } = request;
    if (fast && dest.clipper)
    {
        return dd.DDERR_BLTFASTCANTCLIP;
    }
    if (!fast && (flags & (dd.DDBLT_COLORFILL | dd.DDBLT_DEPTHFILL)) === dd.DDBLT_DEPTHFILL
        && (dest.caps & dd.DDSCAPS_ZBUFFER) === 0)
    {
        return dd.DDERR_INVALIDPARAMS;
    }
    const refused = refusal(dest, from !== null) || (from ? refusal(from, true) : 0);
    if (refused !== 0)
    {
        return refused;
    }
    const common = { memory, rooms: ROOMS, dest: view(dest), src: from ? view(from) : undefined,
        srcRect: request.srcRect, flags };
    let hr;
    if (fast)
    {
        hr = bltFast({ ...common, x: request.x ?? 0, y: request.y ?? 0,
            srcColorKey: keyedBy(from, dd.DDCKEY_SRCBLT),
            destColorKey: keyedBy(dest, dd.DDCKEY_DESTBLT) });
    }
    else
    {
        if (dest.clipper && !dest.clipper.listed)
        {
            return dd.DDERR_NOCLIPLIST;
        }
        const held = version >= 4 ? keyedBy(dest, dd.DDCKEY_DESTBLT)
            : from?.lastColorKey(dd.DDCKEY_DESTBLT) ?? undefined;
        const over = [dd.DDBLT_KEYSRCOVERRIDE, dd.DDBLT_KEYDESTOVERRIDE].map(one=>flags & one);
        if (((flags & dd.DDBLT_KEYSRC) !== 0 && (over[0] !== 0 || !from?.keyHeld(8)))
            || ((flags & dd.DDBLT_KEYDEST) !== 0 && (over[1] !== 0 || !dest.keyHeld(2)))
            || ((over[0] | over[1]) !== 0 && !fx))
        {
            return dd.DDERR_INVALIDPARAMS;
        }
        const rects = dest.clipper?.clipList ?? [];
        hr = blt({ ...common, destRect: request.destRect, fxGiven: Boolean(fx),
            clipList: rects.length > 0 ? rects : undefined,
            fx: { fillColor: fx?.fill ?? 0, fillDepth: fx?.fill ?? 0, rop: fx?.rop ?? 0,
                ddfx: fx?.ddfx ?? 0,
                srcColorKey: over[0] ? fx?.source : from ? keyedBy(from, 8) : undefined,
                destColorKey: over[1] ? fx?.dest : held } });
    }
    if (hr === 0)
    {
        dest.changeUniquenessValue();
        dest.present();
    }
    return hr;
}

/** One program's world: the objects over the crate, or the reference. */
class Side {
    /** @type {any[]} every surface, palette and clipper, in the order both made them */
    made = [];
    /** @type {any[]} */
    told = [];
    application = { off: false, times: 0 };
    display = { width: 64, height: 48 };

    /** @param {(options: any) => any} create @param {number} base @param {boolean} wide */
    constructor(create, base, wide){
        const room = heap(base);
        let dc = 0x2000;
        const tell = (/** @type {any[]} */ ...what)=>{
            this.told.push(what);
        };
        this.root = create({ version: 7, wide, screenWidth: 64, screenHeight: 48,
            surfaceCountOf: (/** @type {string} */ key)=>key,
            allocate: room.allocate, free: (/** @type {number} */ at)=>{
                tell('free', at);
                room.free(at);
            },
            textureFormat: (/** @type {any} */ one)=>one.bitCount !== 8,
            screenMode: ()=>this.display,
            registryMode: ()=>({ width: 64, height: 48 }),
            application: { deactivated: ()=>this.application.off,
                deactivations: ()=>this.application.times },
            gamma: { set: (/** @type {any} */ s, /** @type {any} */ ramp)=>
                tell('gamma', this.nameOf(s), ramp && Array.from(ramp.green)) },
            onPresent: (/** @type {any} */ s, /** @type {number} */ window,
                /** @type {boolean} */ held)=>tell('shown', this.nameOf(s), window, held),
            onPrimaryGone: (/** @type {any} */ gone)=>
                tell('primary gone', gone.window, gone.mode.width, gone.mode.height),
            createDc: (/** @type {any} */ attributes)=>{
                dc += 4;
                tell('dc', JSON.stringify(attributes));
                return dc % 28 === 0 ? 0 : dc;
            },
            releaseDc: (/** @type {number} */ handle)=>tell('dc back', handle) });
        this.root.watchPixels({ readBack: ()=>null,
            written: (/** @type {any} */ s)=>tell('written', this.nameOf(s)),
            freed: (/** @type {number} */ at, /** @type {any} */ s)=>
                tell('freed', at, this.nameOf(s)) });
    }

    /**
     * What was told since, sorted: a chain that goes at once is told of from its front here, and
     * was from its back, which no program sees.
     */
    heard(){
        return this.told.splice(0).map(one=>JSON.stringify(one)).sort();
    }

    /** @param {any} object */
    nameOf(object){
        return object === null ? null : this.made.indexOf(object);
    }

    /** What a surface and all that came with it are numbered. @param {any} top */
    take(top){
        /** @param {any} level */
        const levels = level=>{
            for (let next = level; next; next = next.mipNext)
            {
                this.made.push(next);
            }
        };
        levels(top);
        for (const other of top.enumAttachedSurfaces())
        {
            if (!this.made.includes(other) && (other.caps2 & dd.DDSCAPS2_CUBEMAP) !== 0)
            {
                levels(other);
            }
        }
        for (let back = top.flipNext; back; back = back.flipNext)
        {
            this.made.push(back);
        }
    }

    /** @param {any} answer @returns {any} a call's answer, its objects by their numbers */
    plain(answer){
        if (answer === null || typeof answer !== 'object')
        {
            return typeof answer === 'number' ? answer >>> 0 : answer;
        }
        if (Array.isArray(answer))
        {
            return answer.map(one=>this.plain(one));
        }
        if (this.made.includes(answer))
        {
            return `#${this.nameOf(answer)}`;
        }
        return Object.fromEntries(Object.entries(answer).map(([name, one])=>
            [name, name === 'surfacePointer' ? one : this.plain(one)]));
    }

    state(){
        const { root } = this;
        return { all: root.allSurfaces().map((/** @type {any} */ one)=>this.nameOf(one)),
            primary: this.nameOf(root.primarySurface()), bytes: root.videoBytes,
            counts: ['IDirectDraw', 'IDirectDraw2', 'IDirectDraw4', 'IDirectDraw7']
                .map(one=>root.refCount(one)),
            mode: root.ownMode, test: root.testCooperativeLevel(),
            objects: this.made.map(one=>this.fields(one)) };
    }

    /** @param {any} one */
    fields(one){
        if (one.destroyed)
        {
            return 'gone';
        }
        if (one.setEntries)
        {
            return [one.refCount, one.caps, [...one.entries], [...one.pixels]];
        }
        if (one.setHWnd)
        {
            return [one.refCount, one.listed, one.clipList, one.window];
        }
        return [one.refCount, one.caps, one.caps2, one.width, one.height, one.pitch, one.buffer,
            one.backBufferCount, one.mipMapCount, one.implicit, one.programMemory, one.locked,
            one.dc, one.uniquenessValue(), one.version, one.generation,
            { ...one.pixelFormat, size: 0 }, one.isLost(),
            ...[2, 8].flatMap(which=>[one.getColorKey(which), one.lastColorKey(which)]),
            ...['mipNext', 'mipAbove', 'flipNext', 'flipPrev', 'palette', 'clipper']
                .map(name=>this.nameOf(one[name])),
            one.enumAttachedSurfaces().map((/** @type {any} */ other)=>this.nameOf(other))];
    }
}

/** @param {(most: number) => number} pick @param {any} s @param {boolean} [spill] */
function area(pick, s, spill = false){
    if (pick(3) === 0)
    {
        return null;
    }
    const out = spill ? pick(5) - 2 : 0;
    const left = pick(s.width) + out;
    const top = pick(s.height) + out;
    return { left, top, right: left + 1 + pick(s.width - Math.max(left, 0) || 1),
        bottom: top + 1 + pick(s.height - Math.max(top, 0) || 1) };
}

/** @param {(most: number) => number} pick @param {number} base */
function requested(pick, base){
    const size = { width: 1 + pick(24), height: 1 + pick(20) };
    const pixelFormat = FORMATS[pick(FORMATS.length)];
    if (bytesPerPixel(pixelFormat) === 0)
    {
        size.width = 4 * (1 + pick(6));
        size.height = 4 * (1 + pick(5));
    }
    const memory = [0, dd.DDSCAPS_SYSTEMMEMORY, dd.DDSCAPS_VIDEOMEMORY][pick(3)];
    const plain = { flags: SIZED | dd.DDSD_PIXELFORMAT, caps: dd.DDSCAPS_OFFSCREENPLAIN | memory,
        ...size, pixelFormat };
    switch (pick(12))
    {
        case 0:
            return { flags: dd.DDSD_CAPS | dd.DDSD_BACKBUFFERCOUNT, caps: PRIMARY_CHAIN,
                backBufferCount: pick(4) };
        case 1:
            return { flags: dd.DDSD_CAPS, caps: dd.DDSCAPS_PRIMARYSURFACE };
        case 10: case 11:
            return { ...plain, flags: plain.flags | dd.DDSD_BACKBUFFERCOUNT,
                caps: plain.caps | dd.DDSCAPS_FLIP | dd.DDSCAPS_COMPLEX,
                backBufferCount: 1 + pick(3) };
        case 2:
            return { ...plain, caps: MIPS | memory, flags: plain.flags
                | (pick(2) ? dd.DDSD_MIPMAPCOUNT : 0), mipMapCount: 1 + pick(5) };
        case 3:
            return { ...plain, height: size.width, caps: MIPS | memory,
                caps2: dd.DDSCAPS2_CUBEMAP | pick(64) * dd.DDSCAPS2_CUBEMAP_POSITIVEX };
        case 4:
            return { ...plain, caps: dd.DDSCAPS_ZBUFFER | memory, pixelFormat: DEPTH,
                width: 16, height: 16 };
        case 5:
            return { ...plain, caps: dd.DDSCAPS_TEXTURE,
                caps2: dd.DDSCAPS2_TEXTUREMANAGE };
        case 6:
        {
            const row = (bytesPerPixel(pixelFormat) * size.width + 3) & ~3;
            return { ...plain, caps: dd.DDSCAPS_OFFSCREENPLAIN | dd.DDSCAPS_SYSTEMMEMORY,
                flags: plain.flags | dd.DDSD_LPSURFACE | dd.DDSD_PITCH, pitch: row + 4 * pick(4),
                surfacePointer: base + BYTES - 0x10000 + 4 * pick(1024) };
        }
        default:
            return pick(3) ? { ...plain, width: 16, height: 16 } : plain;
    }
}

/**
 * Whether a release would end what another object holds: it is let go of by that one here, and the
 * JavaScript kept what was gone.
 *
 * @param {Side} side @param {any} object
 */
const lastOfHeld = (side, object)=>object.refCount <= side.made.filter(one=>!one.destroyed
    && (one.clipper === object || one.palette === object || one.flipPrev === object
        || (one.enumAttachedSurfaces?.() ?? []).includes(object))).length;

/**
 * A call, the same for both: what it is, and how one side makes it.
 *
 * @param {(most: number) => number} pick @param {Side} side  the reference, to choose by
 * @param {number} base
 * @returns {[string, (side: Side, memory: any) => any]}
 */
function chosen(pick, side, base){
    const live = side.made.flatMap((one, index)=>(one.destroyed ? [] : [index]));
    /** @param {(one: any) => boolean} [fit] */
    const some = (fit = ()=>true)=>{
        const fits = live.filter(index=>fit(side.made[index]));
        return fits.length > 0 ? fits[pick(fits.length)] : -1;
    };
    const surface = (/** @type {any} */ one)=>Boolean(one.lock);
    const at = some(surface);
    const kind = pick(at < 0 ? 6 : 48);
    const version = [1, 2, 4, 7][pick(4)];
    switch (kind)
    {
        case 0: case 1: case 2:
        {
            // The older descriptor has no second word of caps.
            const asked = { ...requested(pick, base), ...version < 4 ? { caps2: 0 } : {} };
            return [`create ${version} ${JSON.stringify(asked)}`, one=>{
                const got = one.root.createSurface(asked, { version });
                if (got.surface)
                {
                    one.take(got.surface);
                }
                return got;
            }];
        }
        case 3:
        {
            const caps = [dd.DDPCAPS_8BIT, dd.DDPCAPS_8BIT | dd.DDPCAPS_ALLOW256,
                dd.DDPCAPS_4BIT][pick(3)];
            const entries = Array.from({ length: pick(300) }, ()=>pick(2 ** 32));
            return [`palette ${version} ${caps}`, one=>{
                const got = one.root.createPalette(caps, entries, { version });
                if (got.palette)
                {
                    one.made.push(got.palette);
                }
                return got.hr;
            }];
        }
        case 4:
            return ['clipper', one=>{
                one.made.push(one.root.createClipper(0).clipper);
            }];
        case 5:
        {
            const flags = [dd.DDSCL_NORMAL, dd.DDSCL_EXCLUSIVE | dd.DDSCL_FULLSCREEN,
                dd.DDSCL_EXCLUSIVE | dd.DDSCL_FULLSCREEN][pick(3)];
            const putsModeBack = pick(2) === 0;
            return [`level ${flags} ${putsModeBack}`, one=>
                one.root.setCooperativeLevel(7, flags, { putsModeBack })];
        }
        case 6:
        {
            if (pick(4))
            {
                return ['restore all', one=>one.root.restoreAllSurfaces()];
            }
            const mode = /** @type {const} */ ([[64, 48, 32], [64, 48, 16], [32, 48, 8],
                [0, 1, 8], [64, 48, 24]])[pick(5)];
            const back = pick(2);
            return [`mode ${mode} ${back}`, one=>(back ? one.root.restoreDisplayMode()
                : one.root.setDisplayMode(...mode))];
        }
        case 7:
        {
            const what = pick(3) ? 2 * pick(2) + 1 : pick(6);
            return [`activation ${what}`, one=>{
                if (what < 2)
                {
                    one.application.times += what === 0 ? 1 : 0;
                    one.application.off = what === 0;
                }
                else if (what < 4)
                {
                    one.root.setWindowInactive(what === 2);
                }
                else
                {
                    one.display = { width: what === 4 ? 64 : 40, height: 48 };
                }
            }];
        }
        case 8:
            return ['restore all', one=>one.root.restoreAllSurfaces()];
        case 9: case 10:
        {
            const which = some(one=>!lastOfHeld(side, one));
            const key = ['1', '4', '7', 'gamma', 'other'][pick(5)];
            const up = pick(3) === 0;
            return [`${up ? 'add' : 'release'} #${which} ${key}`, one=>{
                const object = one.made[which];
                return !object ? 0 : up ? object.addRef(key) : object.release(key);
            }];
        }
        case 11: case 12:
        {
            const top = some(one=>surface(one) && !one.implicit && !lastOfHeld(side, one));
            return [`let go of #${top}`, one=>one.made[top]?.release()];
        }
        case 13:
        {
            const which = some(one=>Boolean(one.setEntries) && !lastOfHeld(side, one));
            return [`set palette #${at} #${which}`, one=>
                one.made[at].setPalette(one.made[which] ?? null)];
        }
        case 14:
        {
            const which = some(one=>Boolean(one.setHWnd) && !lastOfHeld(side, one));
            return [`set clipper #${at} #${which}`, one=>
                one.made[at].setClipper(pick(1) || which < 0 ? null : one.made[which])];
        }
        case 15:
        {
            const which = some(one=>Boolean(one.setEntries));
            const start = pick(260) - 2;
            const values = Array.from({ length: pick(40) }, ()=>pick(2 ** 32));
            return [`entries #${which} ${start}`, one=>{
                const palette = one.made[which];
                return palette && [palette.setEntries(start, values),
                    palette.getEntries(start + 1, 5)];
            }];
        }
        case 16:
        {
            const which = some(one=>Boolean(one.setHWnd));
            const many = pick(6) === 0 ? 100 + pick(400) : pick(4);
            const rects = pick(5) === 0 ? null : Array.from({ length: many }, ()=>({
                left: pick(20) - 4, top: pick(20) - 4, right: pick(40), bottom: pick(40) }));
            return [`clip #${which} ${JSON.stringify(rects)}`, one=>{
                const clipper = one.made[which];
                return clipper && [clipper.setClipList(rects), clipper.isClipListChanged(),
                    clipper.isClipListChanged()];
            }];
        }
        case 17: case 18:
        {
            const which = [2, 8, 3, 9][pick(4)];
            const low = pick(6) * 0x11111111;
            const key = pick(5) === 0 ? null : { low, high: pick(4) ? low : low + 1 };
            return [`key #${at} ${which} ${JSON.stringify(key)}`, one=>
                one.made[at].setColorKey(which, key)];
        }
        case 19: case 20:
        {
            const rect = area(pick, side.made[at], pick(4) === 0);
            const flags = pick(2) * dd.DDLOCK_READONLY;
            return [`lock #${at} ${JSON.stringify(rect)} ${flags}`, one=>
                one.made[at].lock(rect, flags)];
        }
        case 21: case 22: case 23:
        {
            const locked = some(one=>surface(one) && one.locked);
            return [`unlock #${locked}`, one=>one.made[locked < 0 ? at : locked].unlock()];
        }
        case 24:
            return [`dc #${at}`, one=>one.made[at].getDC()];
        case 25: case 26:
        {
            const held = some(one=>surface(one) && one.dc !== null);
            return [`dc back #${held}`, one=>one.made[held < 0 ? at : held].releaseDC(5)];
        }
        case 27: case 28:
        {
            // Not a level or a face, which goes with its top whoever has it attached.
            const other = some(one=>surface(one) && (!one.implicit || one.mipMapCount === 0));
            const via = ['1', '4', '7', undefined][pick(4)];
            if (other < 0 || (side.made[at].implicit && side.made[at].mipMapCount > 0))
            {
                return ['nothing', ()=>0];
            }
            const depth = some(one=>surface(one) && (one.caps & dd.DDSCAPS_ZBUFFER) !== 0);
            const which = pick(2) && depth >= 0 ? depth : other;
            return [`attach #${at} #${which} ${via}`, one=>
                one.made[at].addAttachedSurface(one.made[which], via)];
        }
        case 29:
        {
            const { made } = side;
            const attached = made[at].enumAttachedSurfaces();
            const other = pick(3) === 0 || attached.length === 0 ? some(surface)
                : made.indexOf(attached[pick(attached.length)]);
            const all = pick(4) === 0;
            const via = ['1', '4', '7', undefined][pick(4)];
            return [`detach #${at} ${all ? 'all' : `#${other}`} ${via}`, one=>
                one.made[at].deleteAttachedSurface(all ? null : one.made[other], via)];
        }
        case 30:
        {
            const caps = [dd.DDSCAPS_BACKBUFFER, dd.DDSCAPS_MIPMAP, dd.DDSCAPS_ZBUFFER,
                0][pick(4)];
            return [`attached #${at} ${caps}`, one=>{
                const got = one.made[at].getAttachedSurface(caps);
                got.surface?.handedAs('4');
                return got;
            }];
        }
        case 31: case 32:
        {
            // Buffers of another size do not trade their memory here, where the JavaScript had one
            // drawn past its end; and the program's own goes with who has it, where it was freed.
            const even = (/** @type {any} */ one)=>{
                for (let next = one; next; next = next.flipNext)
                {
                    if (next.pitch * next.height !== one.pitch * one.height
                        || next.programMemory !== one.programMemory)
                    {
                        return false;
                    }
                }
                return true;
            };
            const front = some(one=>surface(one) && one.flipNext !== null && even(one));
            if (front < 0)
            {
                return ['nothing', ()=>0];
            }
            const other = pick(3) ? -1 : some(surface);
            return [`flip #${front} #${other}`, one=>
                one.made[front].flip(one.made[other] ?? null)];
        }
        case 33:
            return [`restore #${at}`, one=>one.made[at].restore()];
        case 34:
        {
            const value = pick(100);
            return [`priority #${at}`, one=>{
                const s = one.made[at];
                const set = s.setPriority(value);
                s.changeUniquenessValue();
                return [set, s.getPriority(), s.setGammaRamp((/** @type {number} */ i)=>
                    i * value % 65536), [...s.getGammaRamp()]];
            }];
        }
        case 35:
        {
            const own = some(one=>surface(one) && (one.caps & dd.DDSCAPS_SYSTEMMEMORY) !== 0
                && one.bytesPerPixel > 0);
            const which = pick(4) && own >= 0 ? own : at;
            const { pixelFormat, width } = side.made[which];
            const pitch = (bytesPerPixel(pixelFormat) * width + 3) & ~3;
            const asked = { flags: dd.DDSD_LPSURFACE | (pick(2)
                ? dd.DDSD_WIDTH | dd.DDSD_PITCH : 0), width, pitch, caps: 0,
            surfacePointer: base + BYTES - 0x8000 + 4 * pick(1024) };
            // A surface of blocks has no pitch of its own in the program's words.
            return bytesPerPixel(pixelFormat) === 0 ? ['nothing', ()=>0]
                : [`describe #${which} ${JSON.stringify(asked)}`, one=>
                    one.made[which].setSurfaceDesc(asked, 0)];
        }
        default:
        {
            /** @param {any} one */
            const free = one=>surface(one) && !one.locked && one.dc === null && one.isLost() === 0;
            const dest = pick(8) ? some(free) : at;
            const like = some(one=>free(one) && dest >= 0
                && one.bytesPerPixel === side.made[dest].bytesPerPixel);
            return dest < 0 ? ['nothing', ()=>0]
                : blit(pick, side, dest, pick(3) && like >= 0 ? like : some(surface));
        }
    }
}

/**
 * @param {(most: number) => number} pick @param {Side} side @param {number} at
 * @param {number} other
 * @returns {[string, (side: Side, memory: any) => any]}
 */
function blit(pick, side, at, other){
    const dest = side.made[at];
    const source = side.made[other];
    const fills = pick(4) === 0;
    const fast = !fills && pick(3) === 0;
    const value = ()=>pick(6) * 0x11111111;
    const keys = [dd.DDBLT_KEYSRC, dd.DDBLT_KEYDEST, dd.DDBLT_KEYSRCOVERRIDE,
        dd.DDBLT_KEYDESTOVERRIDE];
    const low = value();
    const depth = (dest.caps & dd.DDSCAPS_ZBUFFER) !== 0;
    const srcRect = area(pick, source, pick(8) === 0);
    const destRect = fast ? null : area(pick, dest, pick(3) === 0);
    /** @type {import('./surface.js').BlitRequest} */
    const asked = { version: /** @type {any} */ ([1, 2, 3, 4, 7][pick(5)]), fast, srcRect, destRect,
        x: pick(10) - 1, y: pick(10) - 1,
        flags: fast ? pick(4) : fills ? [depth ? dd.DDBLT_DEPTHFILL : dd.DDBLT_COLORFILL,
            dd.DDBLT_ROP][pick(2)] : (pick(3) ? 0 : keys[pick(4)]) | (pick(4) ? 0 : dd.DDBLT_DDFX),
        fx: fast || pick(20) === 0 ? null : { fill: pick(2 ** 32),
            rop: fills ? [dd.ROP.BLACKNESS, dd.ROP.WHITENESS][pick(2)] : dd.ROP.SRCCOPY,
            ddfx: pick(4) * 2, source: { low, high: low + pick(3) * 0x11111111 },
            dest: { low, high: low } } };
    return [`blit #${at} ${fills ? '' : `#${other} `}${JSON.stringify(asked)}`, (one, memory)=>{
        const from = fills ? null : one.made[other];
        return memory.reference ? referenceBlit(memory, one.made[at], from, asked)
            : one.made[at].blit(memory, from, asked);
    }];
}

test('the table takes 16384 objects, grown by pieces as they are made, and says once what it has no'
    + ' room for; a number let go of is another\'s place', async t=>{
    const env = await world(false, { devices: 1, blocks: 1 }, 65536);
    t.after(env.close);
    /** @type {string[][]} */
    const said = [];
    const table = new DirectDrawTable(env.run, { pointerSize: 4, scratches: ()=>({
        bytes: ()=>assert.fail('no blit here'), release: ()=>{}, shown: ()=>{} }),
    divergence: (api, detail, severity)=>said.push([api, detail, String(severity)]) });
    const root = createDirectDraw({ table });
    /** @type {any[]} */
    const made = [];
    for (let clipper; (clipper = root.createClipper(0).clipper) !== null;)
    {
        made.push(clipper);
    }
    assert.equal(made.length, 16383, 'the root is one of them');
    assert.equal(root.createClipper(0).hr, dd.DDERR_OUTOFMEMORY);
    assert.deepEqual(said, [['DirectDraw',
        'no room for what was asked beside 16384 objects of 16384', 'loss']]);
    made[77].release();
    const again = root.createClipper(0).clipper;
    assert.ok(again);
    assert.equal(again.id % 16384, made[77].id % 16384);
    assert.notEqual(again.id, made[77].id);
    assert.equal(made[77].refCount, 0, 'the one gone answers for nothing of the other\'s');
    table.dispose();
});

for (const wide of [false, true])
{
    for (const width of WIDTHS)
    {
        for (const where of ['in place', 'apart'])
        {
            test(`DirectDraw's objects over the crate do what the JavaScript did: ${width * 8} bits`
                + `, a memory of ${wide ? 64 : 32}, pixels ${where}`, async t=>{
                const env = await world(wide, { devices: 1, blocks: 1 }, 65536);
                t.after(env.close);
                const places = new Map();
                const table = new DirectDrawTable(env.run, { pointerSize: width,
                    scratches: name=>({
                        bytes(length){
                            const held = places.get(name);
                            if (held && held.length >= length)
                            {
                                return held.subarray(0, length);
                            }
                            const room = new Uint8Array(env.run.memory.buffer,
                                env.run.place(length), length).fill(0x77);
                            places.set(name, room);
                            return room;
                        },
                        release: ()=>{},
                        shown: ()=>{},
                    }) });
                const base = GUEST[width];
                const place = env.run.place(BYTES);
                const ram = new Uint8Array(env.run.memory.buffer, place, BYTES);
                const expected = new Uint8Array(BYTES);
                const pick = random(0xd1ec7d + width + Number(wide) * 99);
                for (let i = 0; i < BYTES; i++)
                {
                    expected[i] = pick(7) * 0x11;
                }
                ram.set(expected);
                let lent = 0;
                const memory = {
                    liesAt: (/** @type {number} */ address)=>(where === 'apart' ? -1
                        : place + address - base),
                    lend: (/** @type {number} */ address, /** @type {number} */ length)=>(
                        where === 'apart' ? null : {
                            bytes: ram.subarray(address - base, address - base + length),
                            close: ()=>{
                                lent++;
                            } }),
                    snapshot: (/** @type {number} */ address, /** @type {number} */ length,
                        /** @type {Uint8Array} */ into, at = 0)=>
                        into.set(ram.subarray(address - base, address - base + length), at),
                    setBytes: (/** @type {number} */ address, /** @type {Uint8Array} */ bytes,
                        from = 0, length = bytes.length - from)=>
                        ram.set(bytes.subarray(from, from + length), address - base),
                };
                const reference = { reference: true,
                    windowMemory: (/** @type {number} */ address, /** @type {number} */ length)=>
                        expected.subarray(address - base, address - base + length),
                    writeMemory: (/** @type {number} */ address, /** @type {Uint8Array} */ bytes,
                        from = 0, length = bytes.length - from)=>
                        expected.set(bytes.subarray(from, from + length), address - base) };
                const ours = new Side(options=>createDirectDraw({ table, ...options }), base,
                    width === 8);
                const theirs = new Side(createReference, base, width === 8);
                /** @type {Record<string, number>} */
                const did = {};
                /** @type {string[]} */
                const last = [];
                for (let step = 0; step < STEPS; step++)
                {
                    const [name, call] = chosen(pick, theirs, base);
                    last.push(name);
                    const message = `step ${step}: ${last.slice(-4).reverse().join('\n  after ')}`;
                    const answer = theirs.plain(call(theirs, reference));
                    assert.deepEqual(ours.plain(call(ours, memory)), answer, message);
                    assert.deepEqual(ours.heard(), theirs.heard(), message);
                    assert.deepEqual(ours.state(), theirs.state(), message);
                    assert.equal(table.native.dd_whole(table.head), 1, message);
                    if (name.startsWith('blit'))
                    {
                        assert.ok(Buffer.compare(ram, expected) === 0, message);
                    }
                    const word = name.split(' ')[0];
                    const ok = (Array.isArray(answer) ? answer[0] : answer?.hr ?? answer) === 0;
                    did[ok ? `${word} made` : word] = (did[ok ? `${word} made` : word] ?? 0) + 1;
                }
                for (const word of ['create', 'blit', 'flip', 'lock', 'unlock', 'attach', 'detach',
                    'attached', 'dc', 'restore', 'key', 'describe', 'entries', 'clip'])
                {
                    assert.ok(did[`${word} made`] > 3, `${word}: ${JSON.stringify(did)}`);
                }
                assert.equal(lent > 0, where !== 'apart');
                // All of it let go of: nothing is left in the table, nor in the program's memory.
                for (const side of [theirs, ours])
                {
                    for (const one of side.made)
                    {
                        for (const key of ['1', '2', '4', '7', 'gamma', 'other'])
                        {
                            for (let n = 0; n < 40 && !one.destroyed; n++)
                            {
                                one.release(key);
                            }
                        }
                    }
                    side.root.release();
                }
                assert.deepEqual(ours.heard(), theirs.heard());
                assert.equal(ours.root.destroyed, theirs.root.destroyed);
                assert.equal(table.objects.size, 0);
                table.dispose();
            });
        }
    }
}
