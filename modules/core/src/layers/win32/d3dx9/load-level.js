/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * D3DXLoadSurfaceFrom* and D3DXLoadVolumeFrom*: a part of an image, of the program's memory or
 * of another surface brought to the format and size of a part of a surface or a volume, which is
 * locked and written. One mechanism: a volume is locked by a box where a surface has a rectangle.
 */

import { wholeAddress } from '../common/pointers.js';
import { bytesOf, convertLevel, isReadable, isWritable } from './convert-level.js';
import {
    DEVICE, LOCKED_RECT_BYTES, SURFACE, SURFACE_DESC_BYTES, VOLUME, createDeviceCalls,
} from './device.js';
import { FMT, isCompressed, isCopyable, isPaired, layoutOf } from './formats.js';
import { FILTER, keyFor, loadFilter } from './resample.js';
import { createSurfaceAccess } from './surface-access.js';
import { readPlace, textureWork, writePlace } from './texture-work.js';

const D3D_OK = 0;
const E_FAIL = 0x80004005;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_OUTOFMEMORY = 0x8007000e;
const D3DLOCK_READONLY = 0x10;
const D3DTEXF_NONE = 0;
const PALETTE_BYTES = 1024;

/** @typedef {import('../common/image-work.js').Work} Work */
/** @typedef {import('./surface-access.js').GuestMethod} GuestMethod */
/** @typedef {import('./texture-work.js').Place} Place */
/** @typedef {import('./image-source.js').Found} Found */
/** @typedef {{ left: number, top: number, right: number, bottom: number, front: number,
 *     back: number }} Region */
/** @typedef {{ width: number, height: number, depth: number }} Size */
/**
 * A part of a level to read or write.
 *
 * @typedef {{ format: number, region: Region, whole: Size | null, drawn?: boolean }} Area
 *     `whole`: null where only the program knows how far its memory goes.
 */
/** `palette`: the file's own, or null; `paletteAt`: the program's, or 0.
 * @typedef {{ filter: number, colorKey: number, palette?: Uint8Array | null,
 *     paletteAt?: number }} How */
/** @typedef {Object} Origin  Where the texels come from.
 * @property {(method: GuestMethod, scratch: number) => Promise<number | Area>} area
 * @property {(method: GuestMethod, scratch: number, region: Region,
 *     take: (place: Place) => void, drawn: boolean) => Promise<number>} read
 *     Hands over where the region lies.
 * @property {(method: GuestMethod) => Promise<number>} [copyOnDevice]
 *     asked of a copy as it is between two render targets
 */
/**
 * A surface or a volume as the loaders use one.
 *
 * @typedef {Object} Kind
 * @property {boolean} volume
 * @property {number} desc @property {number} lock @property {number} unlock  Slots.
 */

/** @type {Kind} */
const FLAT = { volume: false, desc: SURFACE.GetDesc, lock: SURFACE.LockRect,
    unlock: SURFACE.UnlockRect };
/** @type {Kind} */
const DEEP = { volume: true, desc: VOLUME.GetDesc, lock: VOLUME.LockBox,
    unlock: VOLUME.UnlockBox };

/** @param {Region} region @param {number} format */
const shapeOf = ({ left, top, right, bottom, front, back }, format)=>({ format,
    width: right - left, height: bottom - top, depth: back - front });
/** @param {Region} region */
const isEmpty = ({ left, top, right, bottom, front, back })=>left === right || top === bottom
    || front === back;
/** @param {Size} size @returns {Region} */
const regionOf = ({ width, height, depth })=>({ left: 0, top: 0, right: width, bottom: height,
    front: 0, back: depth });

/** Whether a region is one, and lies in its level. @param {Area} area */
function isWithin({ region: { left, top, right, bottom, front, back }, whole }){
    return left <= right && top <= bottom && front <= back && (!whole || (left >= 0 && top >= 0
        && front >= 0 && right <= whole.width && bottom <= whole.height && back <= whole.depth));
}

/**
 * A region made of whole blocks: grown to them, and no further than its level.
 *
 * @param {Area} area @returns {Region}
 */
function inBlocks({ format, region, whole }){
    const [across, down] = isCompressed(format) ? [4, 4] : isPaired(format) ? [2, 1] : [1, 1];
    /** @param {number} to @param {number} step @param {number | undefined} most */
    const up = (to, step, most)=>Math.min(Math.ceil(to / step) * step, most ?? Infinity);
    return { ...region, left: Math.floor(region.left / across) * across,
        top: Math.floor(region.top / down) * down,
        right: up(region.right, across, whole?.width),
        bottom: up(region.bottom, down, whole?.height) };
}

/** @param {Region} a @param {Region} b */
const sameRegion = (a, b)=>a.left === b.left && a.top === b.top && a.right === b.right
    && a.bottom === b.bottom;

/**
 * Rows of texels of four bytes moved between a plane of one region and of a smaller one in it.
 *
 * @param {Uint8Array} outer @param {Region} around @param {Uint8Array} inner
 * @param {Region} within @param {boolean} inwards  From the outer to the inner.
 */
function moveRows(outer, around, inner, within, inwards){
    const { width, height, depth } = shapeOf(within, 0);
    const wide = shapeOf(around, 0);
    for (let row = 0; row < height * depth; row++)
    {
        const y = within.top - around.top + row % height;
        const at = ((Math.floor(row / height) * wide.height + y) * wide.width
            + within.left - around.left) * 4;
        const [far, near] = [outer.subarray(at, at + width * 4),
            inner.subarray(row * width * 4, (row + 1) * width * 4)];
        inwards ? near.set(far) : far.set(near);
    }
}

/**
 * @param {import('./image-source.js').TextureHost} host
 * @param {ReturnType<typeof import('./image-source.js').createImageSources>} images
 */
export function createLevelLoaders(host, { firstLevelOf, sources }){
    const { lockedBox, lockedRect, method: call } = createDeviceCalls(host);
    const { guest } = host;
    const { onDeviceOf, readThroughCopy, throughCopy, isDrawn } = createSurfaceAccess(host);

    /** A RECT or a D3DBOX the program gives. @param {number} at @param {boolean} volume
     * @returns {Region} */
    const regionAt = (at, volume)=>{
        const [left, top, right, bottom] = [0, 4, 8, 12].map(offset=>guest.u32(at + offset) | 0);
        return { left, top, right, bottom, front: volume ? guest.u32(at + 16) | 0 : 0,
            back: volume ? guest.u32(at + 20) | 0 : 1 };
    };
    /** @param {number} at @param {Region} region */
    const putRegion = (at, { left, top, right, bottom, front, back })=>
        guest.set32s(at, [left, top, right, bottom, front, back]);
    /** @param {number} locked @param {boolean} volume @returns {Place} */
    const placeAt = (locked, volume)=>(volume ? lockedBox(locked)
        : { ...lockedRect(locked), slicePitch: 0 });

    /**
     * What of a surface or a volume is meant: its rectangle or box, or all of it.
     *
     * @param {GuestMethod} method @param {number} scratch @param {Kind} kind
     * @param {number} object @param {number} at
     * @returns {Promise<number | Area>}
     */
    const areaOf = async(method, scratch, kind, object, at)=>{
        const answer = await method(object, kind.desc, [scratch]);
        if (answer !== D3D_OK)
        {
            return answer;
        }
        const size = kind.volume ? 16 : 24;
        const whole = { width: guest.u32(scratch + size), height: guest.u32(scratch + size + 4),
            depth: kind.volume ? guest.u32(scratch + size + 8) : 1 };
        return { format: guest.u32(scratch), whole, drawn: !kind.volume && isDrawn(scratch),
            region: at === 0 ? regionOf(whole) : regionAt(at, kind.volume) };
    };

    /**
     * The texels of the source as the destination has them: read where they lie, or from what
     * was copied out of there where the copy is all there is to do.
     *
     * @param {Work} work @param {Place} place @param {Area} from @param {Region} grown
     * @param {{ format: number, width: number, height: number, depth: number }} to
     * @param {How} how @param {boolean} copied
     */
    const converted = (work, place, { format, region }, grown, to, how, copied)=>{
        const held = readPlace(guest, place, shapeOf(grown, format), work, copied);
        if (copied)
        {
            return held;
        }
        if (sameRegion(grown, region))
        {
            return convertLevel(work, held, shapeOf(region, format), to, how);
        }
        const plain = convertLevel(work, held, shapeOf(grown, format),
            shapeOf(grown, FMT.A8R8G8B8), { ...how, filter: FILTER.NONE });
        const part = shapeOf(region, FMT.A8R8G8B8);
        const inner = work.allocate(bytesOf(part));
        moveRows(plain, grown, inner, region, true);
        return convertLevel(work, inner, part, to, { filter: how.filter });
    };

    /**
     * Texels put over a part of blocks that are locked: what is around them stays.
     *
     * @param {Work} work @param {Place} place @param {Area} to @param {Region} grown
     * @param {Uint8Array} texels  In the working form.
     */
    const mergedInto = (work, place, { format, region }, grown, texels)=>{
        const blocks = shapeOf(grown, format);
        const plain = shapeOf(grown, FMT.A8R8G8B8);
        const all = convertLevel(work, readPlace(guest, place, blocks, work, true), blocks, plain);
        moveRows(all, grown, texels, region, false);
        writePlace(guest, place, blocks, convertLevel(work, all, plain, blocks));
    };

    /**
     * @param {Work} work @param {string} api @param {any} thread  The caller's, taken before
     *     anything is awaited. @param {Kind} kind @param {number} dest
     * @param {number} destAt  Its rectangle or box, or 0. @param {How} asked @param {Origin} origin
     * @returns {Promise<number>}
     */
    const into = async(work, api, thread, kind, dest, destAt, asked, origin)=>{
        // The bridge places a call into the guest below the host call in flight,
        // and this one is in flight only once its handler has returned its promise.
        await null;
        const heap = /** @type {NonNullable<import('./device.js').DeviceHost['heap']>} */ (
            host.heap);
        const scratch = heap.allocate(SURFACE_DESC_BYTES + LOCKED_RECT_BYTES + 24);
        if (scratch === 0)
        {
            return E_OUTOFMEMORY;
        }
        const locked = scratch + SURFACE_DESC_BYTES;
        /** @type {GuestMethod} */
        const method = (object, slot, rest)=>call(thread, object, slot, rest);
        try
        {
            const from = await origin.area(method, scratch);
            const to = await areaOf(method, scratch, kind, dest, destAt);
            if (typeof from === 'number' || typeof to === 'number')
            {
                return typeof from === 'number' ? from : /** @type {number} */ (to);
            }
            const { paletteAt: entries = 0 } = asked;
            const how = { ...asked, palette: asked.palette ?? (entries === 0 ? null
                : guest.snapshot(entries, PALETTE_BYTES, work.allocate(PALETTE_BYTES))),
            colorKey: keyFor(asked.colorKey, from.format, guest.pointerSize) };
            if (from.format === FMT.UNKNOWN)
            {
                return E_FAIL;
            }
            if (!isWithin(from) || !isWithin(to) || (kind.volume && isEmpty(to.region)))
            {
                return D3DERR_INVALIDCALL;
            }
            if (isEmpty(from.region) || isEmpty(to.region))
            {
                return (how.filter & 7) === FILTER.NONE ? D3D_OK : E_FAIL;
            }
            const [taken, given] = [inBlocks(from), inBlocks(to)];
            const whole = sameRegion(given, to.region);
            const size = shapeOf(to.region, to.format);
            const source = shapeOf(from.region, from.format);
            // One format at one size with no key is a copy of the rows, as D3DX makes it.
            const copied = from.format === to.format && source.width === size.width
                && source.height === size.height && source.depth === size.depth && !how.colorKey
                && !(how.filter & (FILTER.SRGB_IN | FILTER.SRGB_OUT)) && whole
                && taken.left === from.region.left && taken.top === from.region.top;
            if (!(copied ? isCopyable(from.format)
                : isReadable(from.format) && isWritable(to.format)))
            {
                host.divergence?.(api, `answered D3DERR_INVALIDCALL: format ${from.format} into `
                    + `format ${to.format} is not a conversion this loader makes`);
                return D3DERR_INVALIDCALL;
            }
            if (copied && from.drawn && to.drawn && origin.copyOnDevice
                && await origin.copyOnDevice(method) === D3D_OK)
            {
                return D3D_OK;
            }
            /** @type {Uint8Array | null} */
            let texels = null;
            const answer = await origin.read(method, scratch, taken, place=>{
                texels = converted(work, place, from, taken,
                    whole ? size : { ...size, format: FMT.A8R8G8B8 }, how, copied);
            }, Boolean(from.drawn));
            if (answer !== D3D_OK || !texels)
            {
                return answer;
            }
            const bytes = texels;
            const regionPlace = whole ? destAt : locked + LOCKED_RECT_BYTES;
            whole || putRegion(regionPlace, given);
            const fill = ()=>{
                const place = placeAt(locked, kind.volume);
                whole ? writePlace(guest, place, size, bytes)
                    : mergedInto(work, place, to, given, bytes);
            };
            const held = await method(dest, kind.lock, [locked, regionPlace, 0]);
            if (held === D3D_OK)
            {
                try
                {
                    fill();
                }
                finally
                {
                    await method(dest, kind.unlock, []);
                }
                return D3D_OK;
            }
            // A render target's surface will not lock: it is written as D3DX writes one, into a
            // surface in system memory which the device copies onto it (UpdateSurface).
            const through = kind.volume || !whole ? held
                : await throughCopy(method, dest, destAt, size, locked, fill);
            if (through !== D3D_OK)
            {
                host.divergence?.(api, `the destination would not lock`
                    + ` (0x${held.toString(16)}) nor take a copy (0x${through.toString(16)})`);
                return held;
            }
            return D3D_OK;
        }
        finally
        {
            heap.free(scratch);
        }
    };

    /**
     * A surface or a volume read through its lock. A render target of the default pool is copied
     * to a surface that locks (`readThroughCopy`), as D3DX does, with no lock tried first, which
     * waits for all that is drawn; one such to another, unchanged, is the device's to copy.
     *
     * @param {string} api @param {Kind} kind @param {number} source @param {number} sourceAt
     * @param {number} dest @param {number} destAt
     * @returns {Origin}
     */
    const fromLevel = (api, kind, source, sourceAt, dest, destAt)=>({
        area: (method, scratch)=>areaOf(method, scratch, kind, source, sourceAt),
        copyOnDevice: method=>onDeviceOf(method, source, device=>method(device,
            DEVICE.StretchRect, [source, sourceAt, dest, destAt, D3DTEXF_NONE])),
        read: async(method, scratch, region, take, drawn)=>{
            const locked = scratch + SURFACE_DESC_BYTES;
            // All of it is asked for by no rectangle, as the program asked.
            const own = sourceAt === 0 || sameRegion(regionAt(sourceAt, kind.volume), region);
            const at = own ? sourceAt : locked + LOCKED_RECT_BYTES;
            own || putRegion(at, region);
            const lock = ()=>method(source, kind.lock, [locked, at, D3DLOCK_READONLY]);
            let answer = drawn ? D3DERR_INVALIDCALL : await lock();
            if (answer !== D3D_OK && !kind.volume)
            {
                const through = await readThroughCopy(method, source, at, scratch,
                    ()=>take(placeAt(locked, false)));
                if (through === D3D_OK)
                {
                    return D3D_OK;
                }
                answer = drawn ? await lock() : answer;
                answer === D3D_OK || host.divergence?.(api, 'the source would not lock'
                    + ` (0x${answer.toString(16)}) nor be copied (0x${through.toString(16)})`);
            }
            if (answer !== D3D_OK)
            {
                return answer;
            }
            try
            {
                take(placeAt(locked, kind.volume));
            }
            finally
            {
                await method(source, kind.unlock, []);
            }
            return D3D_OK;
        },
    });

    /**
     * The program's memory: `bits` is the corner of the whole image, its rows and slices their
     * pitches apart - rows of blocks for a compressed format.
     *
     * @param {number} format @param {Region} region
     * @param {{ bits: number, pitch: number, slicePitch: number }} place
     * @returns {Origin}
     */
    const fromMemory = (format, region, { bits, pitch, slicePitch })=>({
        area: async()=>({ format, region, whole: null }),
        read: async(_method, _scratch, { left, top, front }, take)=>{
            const { rowBytes } = layoutOf(format, Math.abs(left), 1);
            const row = isCompressed(format) ? top / 4 : top;
            take({ pitch, slicePitch, bits: bits + front * slicePitch + row * pitch
                + (left === 0 ? 0 : Math.sign(left) * rowBytes) });
            return D3D_OK;
        },
    });

    /**
     * @param {{ format: number, width: number, height: number, depth: number,
     *     data: Uint8Array }} level
     * @param {Region | null} region
     * @returns {Origin}
     */
    const fromImage = (level, region)=>({
        area: async()=>({ format: level.format, region: region ?? regionOf(level), whole: level }),
        read: async(_method, _scratch, { left, top, front }, take)=>{
            const { rowBytes, rows } = layoutOf(level.format, level.width, level.height);
            const row = isCompressed(level.format) ? top / 4 : top;
            const aside = left === 0 ? 0 : layoutOf(level.format, left, 1).rowBytes;
            take({ pitch: rowBytes, slicePitch: rowBytes * rows,
                held: level.data.subarray(front * rows * rowBytes + row * rowBytes + aside) });
            return D3D_OK;
        },
    });

    /**
     * What every form is asked: false where a pointer it cannot do without is missing, or the
     * filter is none there is.
     *
     * @param {number} filter @param {number} colorKey @param {number} palette
     * @param {number[]} given
     */
    const howOf = (filter, colorKey, palette, ...given)=>{
        const known = loadFilter(filter);
        return known === null || given.some(pointer=>pointer === 0) || !host.callGuest
            || !host.heap ? null : { filter: known, colorKey: colorKey >>> 0,
                paletteAt: palette };
    };

    /** @param {Kind} kind @param {string} api
     * @returns {(args: number[], thread?: any) => any}  `thread`: given past an await. */
    const loadFromLevel = (kind, api)=>(args, thread = host.currentThread?.())=>{
        const [dest, , destAt, source, palette, sourceAt, filter, key] = args.map(wholeAddress);
        const how = howOf(filter, key, palette, dest, source);
        return how ? textureWork(guest, work=>into(work, api, thread, kind, dest, destAt, how,
            fromLevel(api, kind, source, sourceAt, dest, destAt))) : D3DERR_INVALIDCALL;
    };

    /** @param {Kind} kind @param {string} api @returns {(args: number[]) => any} */
    const loadFromMemory = (kind, api)=>args=>{
        const [dest, , destAt, bits, format, pitch, ...rest] = args.map(wholeAddress);
        const [slicePitch, palette, sourceAt, filter, key] = kind.volume ? rest : [0, ...rest];
        const how = howOf(filter, key, palette, dest, bits, sourceAt);
        const thread = host.currentThread?.();
        return how ? textureWork(guest, work=>into(work, api, thread, kind, dest, destAt, how,
            fromMemory(format, regionAt(sourceAt, kind.volume), { bits, pitch, slicePitch })))
            : D3DERR_INVALIDCALL;
    };

    /**
     * @param {Kind} kind @param {string} api
     * @param {(args: number[]) => { given: boolean, found: Found }} parse  The image's source.
     * @param {number} taken  How many arguments name it.
     * @returns {(args: number[]) => any}
     */
    const loadFromImage = (kind, api, parse, taken)=>args=>{
        const whole = args.map(wholeAddress);
        const [dest, , destAt] = whole;
        const { given, found } = parse(whole.slice(3));
        const [sourceAt, filter, key, info] = whole.slice(3 + taken);
        const how = howOf(filter, key, 0, dest);
        if (!how || !given)
        {
            return D3DERR_INVALIDCALL;
        }
        const region = sourceAt === 0 ? null : regionAt(sourceAt, kind.volume);
        const thread = host.currentThread?.();
        return found(bytes=>textureWork(guest, async work=>{
            const image = await firstLevelOf(work, api, bytes, kind.volume);
            if (typeof image === 'number')
            {
                return image;
            }
            return into(work, api, thread, kind, dest, destAt, { ...how,
                palette: image.level.palette ?? null }, {
                ...fromImage(image.level, region),
                area: async(method, scratch)=>{
                    info === 0 || guest.set32s(info, image.info);
                    return fromImage(image.level, region).area(method, scratch);
                },
            });
        }));
    };

    /** @type {Record<string, { sig: string, handler: (args: number[]) => any }>} */
    const exports = {};
    for (const [kind, name, object, part] of /** @type {[Kind, string, string, string][]} */ ([
        [FLAT, 'Surface', 'LPDIRECT3DSURFACE9', 'RECT'],
        [DEEP, 'Volume', 'LPDIRECT3DVOLUME9', 'D3DBOX']]))
    {
        /** @param {string} from @param {string} source @param {string} [palette]
         * @param {string} [info] */
        const signature = (from, source, palette = '', info = '')=>
            `HRESULT D3DXLoad${name}From${from}(${object} pDest${name}, `
            + `const PALETTEENTRY *pDestPalette, const ${part} *pDestRect, ${source}, ${palette}`
            + `const ${part} *pSrcRect, DWORD Filter, D3DCOLOR ColorKey${info})`;
        const SOURCE_PALETTE = 'const PALETTEENTRY *pSrcPalette, ';
        const INFO = ', D3DXIMAGE_INFO *pSrcInfo';
        /** @param {string} from @param {any} made */
        const add = (from, made)=>{
            exports[`D3DXLoad${name}From${from}`] = made;
        };
        const load = loadFromLevel(kind, `D3DXLoad${name}From${name}`);
        add(name, { sig: signature(name, `${object} pSrc${name}`, SOURCE_PALETTE),
            handler: (/** @type {number[]} */ args)=>load(args) });
        add('Memory', { sig: signature('Memory', 'LPCVOID pSrcMemory, D3DFORMAT SrcFormat, '
            + `UINT SrcPitch${kind.volume ? ', UINT SrcSlicePitch' : ''}`, SOURCE_PALETTE),
        handler: loadFromMemory(kind, `D3DXLoad${name}FromMemory`) });
        add('FileInMemory', { sig: signature('FileInMemory', 'LPCVOID pSrcData, UINT SrcDataSize',
            '', INFO), handler: loadFromImage(kind, `D3DXLoad${name}FromFileInMemory`,
            ([data, size])=>({ given: data !== 0 && size !== 0,
                found: use=>use(sources.memory(data, size)) }), 2) });
        for (const [suffix, text, string] of /** @type {const} */ ([['A', guest.A, 'LPCSTR'],
            ['W', guest.W, 'LPCWSTR']]))
        {
            const file = `D3DXLoad${name}FromFile${suffix}`;
            add(`File${suffix}`, { sig: signature(`File${suffix}`, `${string} pSrcFile`, '', INFO),
                handler: loadFromImage(kind, file, ([path])=>({ given: path !== 0,
                    found: use=>sources.file(file, path, text, use) }), 1) });
            const resource = `D3DXLoad${name}FromResource${suffix}`;
            add(`Resource${suffix}`, { sig: signature(`Resource${suffix}`,
                `HMODULE hSrcModule, ${string} pSrcResource`, '', INFO),
            handler: loadFromImage(kind, resource, ([module, id])=>({ given: true,
                found: use=>sources.resource(resource, module, id, text, use) }), 2) });
        }
    }
    return { exports, loadSurface: loadFromLevel(FLAT, 'D3DXLoadSurfaceFromSurface'),
        loadSurfaceFromMemory: exports.D3DXLoadSurfaceFromMemory.handler };
}
