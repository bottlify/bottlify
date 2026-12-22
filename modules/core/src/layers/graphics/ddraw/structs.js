/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The DirectDraw structures, laid out the way the guest compiled them, at its
 * width: a surface's address in a descriptor is eight bytes in a 64-bit program.
 *
 * Two things make these harder than the user32 structures:
 *
 * - **Almost every field past the first six is a union**, and the name a
 *   program uses depends on what the surface is. `dwZBufferBitDepth` and
 *   `dwRGBBitCount` are the same four bytes; so are `dwMipMapCount`,
 *   `dwRefreshRate` and, in the older layout, a second `dwZBufferBitDepth`.
 *   The aliases are declared as one field, so they share its offset.
 * - **`dwSize` is the version tag.** The two descriptor layouts differ only in
 *   their tail, so a `DDSURFACEDESC2` handed to an interface expecting a
 *   `DDSURFACEDESC` parses perfectly and means something else. DirectDraw
 *   therefore refuses any `dwSize` that is not exactly the layout's own --
 *   not too small, not too large, and specifically not the other layout's
 *   size. That is what `readSurfaceDesc` returning null encodes.
 */

import { read, struct, union, write } from '../../../system/layout.js';
import { DDPF_ZBUFFER, DDSD_CKDESTBLT, DDSD_CKSRCBLT, DDSD_PIXELFORMAT, DDSD_ZBUFFERBITDEPTH }
    from './constants.js';

/** Names one field goes by, each the same four bytes. @param {string[]} names */
const oneOf = (...names)=>/** @type {const} */ ([null,
    union(names.map(name=>/** @type {const} */ ([name, 'u32'])))]);

/** DDCOLORKEY: a low and a high value, inclusive. */
export const COLORKEY = struct([['low', 'u32'], ['high', 'u32']]);

/** DDPIXELFORMAT, five of its eight fields unions. */
const PIXELFORMAT = struct([['dwSize', 'u32'], ['dwFlags', 'u32'], ['dwFourCC', 'u32'],
    oneOf('dwRGBBitCount', 'dwZBufferBitDepth', 'dwAlphaBitDepth', 'dwLuminanceBitCount'),
    oneOf('dwRBitMask', 'dwYBitMask', 'dwStencilBitDepth'),
    oneOf('dwGBitMask', 'dwUBitMask', 'dwZBitMask'),
    oneOf('dwBBitMask', 'dwVBitMask', 'dwStencilBitMask'),
    oneOf('dwRGBAlphaBitMask', 'dwRGBZBitMask')]);
export const DDPIXELFORMAT = PIXELFORMAT.at(4);

/** What both descriptors begin with, up to the counts that differ. */
const DESC_HEAD = /** @type {const} */ ([['dwSize', 'u32'], ['dwFlags', 'u32'],
    ['dwHeight', 'u32'], ['dwWidth', 'u32'], oneOf('lPitch', 'dwLinearSize')]);

/** DDSURFACEDESC: the layout IDirectDraw and IDirectDraw2 take. */
export const SURFACE_DESC = struct([...DESC_HEAD, ['dwBackBufferCount', 'u32'],
    oneOf('dwMipMapCount', 'dwZBufferBitDepth', 'dwRefreshRate'), ['dwAlphaBitDepth', 'u32'],
    ['dwReserved', 'u32'], ['lpSurface', 'ptr'], ['ddckCKDestOverlay', COLORKEY],
    ['ddckCKDestBlt', COLORKEY], ['ddckCKSrcOverlay', COLORKEY], ['ddckCKSrcBlt', COLORKEY],
    ['ddpfPixelFormat', PIXELFORMAT], ['dwCaps', 'u32']]);
export const DDSURFACEDESC = SURFACE_DESC.at(4);

/**
 * DDSURFACEDESC2: the layout IDirectDraw4 and IDirectDraw7 take. Identical up
 * to the capabilities, where DDSCAPS grows into DDSCAPS2 and a texture-stage
 * field follows it.
 */
export const SURFACE_DESC2 = struct([...DESC_HEAD, oneOf('dwBackBufferCount', 'dwDepth'),
    oneOf('dwMipMapCount', 'dwRefreshRate'), ['dwAlphaBitDepth', 'u32'], ['dwReserved', 'u32'],
    ['lpSurface', 'ptr'],
    [null, union([['ddckCKDestOverlay', COLORKEY], ['dwEmptyFaceColor', 'u32']])],
    ['ddckCKDestBlt', COLORKEY], ['ddckCKSrcOverlay', COLORKEY], ['ddckCKSrcBlt', COLORKEY],
    [null, union([['ddpfPixelFormat', PIXELFORMAT], ['dwFVF', 'u32']])], ['dwCaps', 'u32'],
    ['dwCaps2', 'u32'], ['dwCaps3', 'u32'], ['dwCaps4', 'u32'], ['dwTextureStage', 'u32']]);
export const DDSURFACEDESC2 = SURFACE_DESC2.at(4);

/**
 * DDDEVICEIDENTIFIER2, which IDirectDraw7 fills. IDirectDraw4's
 * DDDEVICEIDENTIFIER is the same structure without its last field, so its
 * size is where the WHQL level would start. The strings are fixed arrays of
 * MAX_DDDEVICEID_STRING bytes, not pointers.
 */
export const DDDEVICEIDENTIFIER2 = Object.freeze({
    szDriver: 0x000,
    szDescription: 0x200,
    liDriverVersion: 0x400,
    dwVendorId: 0x408,
    dwDeviceId: 0x40c,
    dwSubSysId: 0x410,
    dwRevision: 0x414,
    guidDeviceIdentifier: 0x418,
    dwWHQLLevel: 0x428,
    SIZE: 0x42c,
});
export const MAX_DDDEVICEID_STRING = 512;

/** @typedef {import('../../../system/port.js').Port} Port */

/**
 * @typedef {Object} PixelFormatFields
 * @property {number} size
 * @property {number} flags
 * @property {number} fourCC
 * @property {number} bitCount     dwRGBBitCount, or whatever the flags call it.
 * @property {number} redMask      Also the Y mask, also the stencil bit depth.
 * @property {number} greenMask    Also the U mask, also the Z mask.
 * @property {number} blueMask     Also the V mask, also the stencil bit mask.
 * @property {number} alphaMask    Also the Z mask of an RGBZ format.
 */

/**
 * @param {Port} port
 * @param {number} address
 * @returns {PixelFormatFields}
 */
export function readPixelFormat(port, address){
    /** @param {number} offset */
    const field = offset=>port.u32(address + offset);
    return {
        size: field(DDPIXELFORMAT.dwSize),
        flags: field(DDPIXELFORMAT.dwFlags),
        fourCC: field(DDPIXELFORMAT.dwFourCC),
        bitCount: field(DDPIXELFORMAT.dwRGBBitCount),
        redMask: field(DDPIXELFORMAT.dwRBitMask),
        greenMask: field(DDPIXELFORMAT.dwGBitMask),
        blueMask: field(DDPIXELFORMAT.dwBBitMask),
        alphaMask: field(DDPIXELFORMAT.dwRGBAlphaBitMask),
    };
}

/**
 * @param {Port} port
 * @param {number} address
 * @param {PixelFormatFields} format
 */
export function writePixelFormat(port, address, format){
    port.set32(address + DDPIXELFORMAT.dwSize, DDPIXELFORMAT.SIZE);
    port.set32(address + DDPIXELFORMAT.dwFlags, format.flags);
    port.set32(address + DDPIXELFORMAT.dwFourCC, format.fourCC);
    port.set32(address + DDPIXELFORMAT.dwRGBBitCount, format.bitCount);
    port.set32(address + DDPIXELFORMAT.dwRBitMask, format.redMask);
    port.set32(address + DDPIXELFORMAT.dwGBitMask, format.greenMask);
    port.set32(address + DDPIXELFORMAT.dwBBitMask, format.blueMask);
    port.set32(address + DDPIXELFORMAT.dwRGBAlphaBitMask, format.alphaMask);
}

/**
 * @typedef {Object} SurfaceDescFields
 * @property {number} flags        dwFlags: which of the rest the caller filled in.
 * @property {number} width
 * @property {number} height
 * @property {number} pitch
 * @property {number} backBufferCount
 * @property {number} mipMapCount  Also the refresh rate, also a Z depth on the older layout.
 * @property {number} [zBufferBitDepth]  The same slot, under the name a depth request uses.
 * @property {number} caps
 * @property {number} caps2        Zero for the older layout, which has no such field.
 * @property {PixelFormatFields} pixelFormat
 * @property {{ low: number, high: number }} [srcColorKey]   Read and written under DDSD_CKSRCBLT.
 * @property {{ low: number, high: number }} [destColorKey]  Read and written under DDSD_CKDESTBLT.
 * @property {number} [surfacePointer]  lpSurface: memory the program hands over, or a lock's.
 */

/**
 * Reads either descriptor layout, refusing one whose `dwSize` is not exactly
 * the layout's own.
 *
 * The refusal is the point: the two layouts share their first 0x68 bytes, so a
 * mismatched one would parse into believable values and be wrong only in the
 * tail. Null here is what the caller turns into DDERR_INVALIDPARAMS.
 *
 * @param {Port} port
 * @param {number} address
 * @param {import('../../../system/layout.js').Table} layout  either's, at a width
 * @returns {SurfaceDescFields | null}
 */
export function readSurfaceDesc(port, address, layout){
    if (port.u32(address + layout.dwSize) !== layout.SIZE)
    {
        return null;
    }
    /** @param {number} offset */
    const field = offset=>port.u32(address + offset);
    const flags = field(layout.dwFlags);
    /** @param {number} flag @param {number} offset */
    const keyAt = (flag, offset)=>((flags & flag) !== 0
        ? { low: field(offset), high: field(offset + 4) }
        : undefined);
    return {
        flags,
        width: field(layout.dwWidth),
        height: field(layout.dwHeight),
        pitch: field(layout.lPitch),
        backBufferCount: field(layout.dwBackBufferCount),
        mipMapCount: field(layout.dwMipMapCount),
        zBufferBitDepth: field(layout.dwMipMapCount),
        caps: field(layout.dwCaps),
        caps2: 'dwCaps2' in layout ? field(layout.dwCaps2) : 0,
        pixelFormat: readPixelFormat(port, address + layout.ddpfPixelFormat),
        srcColorKey: keyAt(DDSD_CKSRCBLT, layout.ddckCKSrcBlt),
        destColorKey: keyAt(DDSD_CKDESTBLT, layout.ddckCKDestBlt),
        surfacePointer: Number(read(port, address, layout, 'lpSurface')),
    };
}

/**
 * Fills in a descriptor for GetSurfaceDesc and Lock.
 *
 * `dwSize` is rewritten with the layout's own value rather than left alone:
 * the caller had to set it correctly for the call to be accepted at all, so
 * writing it back cannot surprise anyone, and leaving the field out of the
 * write would make a partially-filled structure indistinguishable from an
 * untouched one.
 *
 * @param {Port} port
 * @param {number} address
 * @param {import('../../../system/layout.js').Table} layout  either's, at a width
 * @param {SurfaceDescFields} desc
 */
export function writeSurfaceDesc(port, address, layout, desc){
    // The older descriptor names a depth buffer's depth in the mip count's place (Wine's
    // ddraw1 test_d32_support), and its flags not the pixel format, filled in all the same
    // (Wine's dsurface zbufferbitdepth_test).
    const depthBits = !('dwCaps2' in layout) && (desc.pixelFormat.flags & DDPF_ZBUFFER) !== 0
        ? desc.pixelFormat.bitCount : 0;
    port.set32(address + layout.dwSize, layout.SIZE);
    port.set32(address + layout.dwFlags,
        depthBits === 0 ? desc.flags
            : (desc.flags & ~DDSD_PIXELFORMAT) | DDSD_ZBUFFERBITDEPTH);
    port.set32(address + layout.dwHeight, desc.height);
    port.set32(address + layout.dwWidth, desc.width);
    port.set32(address + layout.lPitch, desc.pitch);
    port.set32(address + layout.dwBackBufferCount, desc.backBufferCount);
    port.set32(address + layout.dwMipMapCount, depthBits || desc.mipMapCount);
    write(port, address, layout, 'lpSurface', desc.surfacePointer ?? 0);
    port.set32(address + layout.dwCaps, desc.caps);
    if ('dwCaps2' in layout)
    {
        port.set32(address + layout.dwCaps2, desc.caps2);
        port.set32(address + layout.dwTextureStage, 0);
    }
    writePixelFormat(port, address + layout.ddpfPixelFormat, desc.pixelFormat);
    for (const [key, offset] of /** @type {const} */ ([
        [desc.srcColorKey, layout.ddckCKSrcBlt],
        [desc.destColorKey, layout.ddckCKDestBlt],
    ]))
    {
        port.set32(address + offset, key?.low ?? 0);
        port.set32(address + offset + 4, key?.high ?? 0);
    }
}

/**
 * Bytes per pixel for the lock arithmetic. A format that names no bit count --
 * a block-compressed one, say -- has no such number, and answering with a
 * plausible one would put a lock rectangle's origin in the wrong place; zero
 * says so instead.
 *
 * @param {PixelFormatFields} format
 * @returns {number}
 */
export function bytesPerPixel(format){
    return format.bitCount > 0 ? (format.bitCount + 7) >> 3 : 0;
}
