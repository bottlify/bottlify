/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { LOCKED_RECT_BYTES, SURFACE, TEXTURE, createDeviceCalls } from './device.js';
import { IFF } from './images.js';
import { readRows, textureWork } from './texture-work.js';
import { FMT, isCompressed, isSupported, layoutOf, levelDecoder } from './pixels.js';
import { wholeAddress } from '../common/pointers.js';
import { visitRecords } from '../../../system/byte-source.js';
import { guestFields, writeRange } from '../../../system/port.js';
import { signed } from '../../../system/signature.js';

/**
 * D3DXSaveTextureToFile, D3DXSaveSurfaceToFile and their InMemory forms: a
 * texture of the program's read through its levels' locks, or a rectangle of
 * a surface through the surface's, and written as an image file.
 *
 * DDS keeps every level as the texture holds it, in its own format: the
 * formats with a documented mask layout described by their masks, the
 * block-compressed ones and every other by their D3DFORMAT as the four-
 * character code, as Direct3D 9's DDS files carry formats that have no masks.
 * BMP and DIB keep the first level, as 24-bit colour, or 32-bit with the
 * alpha beside it for a format that has alpha, in the formats the loaders
 * decode (pixels.js). The other image formats, a cube or volume texture, and
 * a BMP of a format that does not decode are told as divergences and answer
 * E_NOTIMPL.
 */

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_NOTIMPL = 0x80004001;
const E_OUTOFMEMORY = 0x8007000e;
const E_FAIL = 0x80004005;
const D3DLOCK_READONLY = 0x10;
const D3DRTYPE_TEXTURE = 3;
const SURFACE_DESC_BYTES = 32;
const IFF_DIB = 6;

/** DDS_HEADER's flags and caps, and DDS_PIXELFORMAT's. */
const DDSD = { CAPS: 0x1, HEIGHT: 0x2, WIDTH: 0x4, PITCH: 0x8, PIXELFORMAT: 0x1000,
    MIPMAPCOUNT: 0x20000, LINEARSIZE: 0x80000 };
const DDSCAPS = { COMPLEX: 0x8, TEXTURE: 0x1000, MIPMAP: 0x400000 };
const DDPF = { ALPHAPIXELS: 0x1, ALPHA: 0x2, FOURCC: 0x4, RGB: 0x40, LUMINANCE: 0x20000 };

/**
 * The formats a DDS file describes by masks: flags, bits a texel, then the
 * red, green, blue and alpha masks.
 *
 * @type {Map<number, number[]>}
 */
const MASKS = new Map([
    [FMT.A8R8G8B8, [DDPF.RGB | DDPF.ALPHAPIXELS, 32, 0xff0000, 0xff00, 0xff, 0xff000000]],
    [FMT.X8R8G8B8, [DDPF.RGB, 32, 0xff0000, 0xff00, 0xff, 0]],
    [FMT.R8G8B8, [DDPF.RGB, 24, 0xff0000, 0xff00, 0xff, 0]],
    [FMT.R5G6B5, [DDPF.RGB, 16, 0xf800, 0x7e0, 0x1f, 0]],
    [FMT.X1R5G5B5, [DDPF.RGB, 16, 0x7c00, 0x3e0, 0x1f, 0]],
    [FMT.A1R5G5B5, [DDPF.RGB | DDPF.ALPHAPIXELS, 16, 0x7c00, 0x3e0, 0x1f, 0x8000]],
    [FMT.A4R4G4B4, [DDPF.RGB | DDPF.ALPHAPIXELS, 16, 0xf00, 0xf0, 0xf, 0xf000]],
    [FMT.X4R4G4B4, [DDPF.RGB, 16, 0xf00, 0xf0, 0xf, 0]],
    [FMT.A8B8G8R8, [DDPF.RGB | DDPF.ALPHAPIXELS, 32, 0xff, 0xff00, 0xff0000, 0xff000000]],
    [FMT.X8B8G8R8, [DDPF.RGB, 32, 0xff, 0xff00, 0xff0000, 0]],
    [FMT.A8, [DDPF.ALPHA, 8, 0, 0, 0, 0xff]],
    [FMT.L8, [DDPF.LUMINANCE, 8, 0xff, 0, 0, 0]],
    [FMT.A8L8, [DDPF.LUMINANCE | DDPF.ALPHAPIXELS, 16, 0xff, 0, 0, 0xff00]],
]);

/** Bytes a texel of the formats outside pixels.js that a DDS file may carry. */
const OTHER_BYTES = new Map([[34, 4], [36, 8], [111, 2], [112, 4], [113, 8], [114, 4],
    [115, 8], [116, 16]]);

/** The formats whose BMP keeps their alpha. */
/** @type {Set<number>} */
const HAS_ALPHA = new Set([FMT.A8R8G8B8, FMT.A1R5G5B5, FMT.A4R4G4B4, FMT.A8, FMT.A8L8,
    FMT.A8B8G8R8, FMT.DXT2, FMT.DXT3, FMT.DXT4, FMT.DXT5]);

/**
 * A level's rows, packed: its row bytes and row count.
 *
 * @param {number} format @param {number} width @param {number} height
 * @returns {{ rowBytes: number, rows: number } | null}  Null for a format of unknown size.
 */
function rowsOf(format, width, height){
    if (isSupported(format))
    {
        return layoutOf(format, width, height);
    }
    const bytes = OTHER_BYTES.get(format);
    return bytes === undefined ? null : { rowBytes: width * bytes, rows: height };
}

/**
 * @param {Uint8Array} out @param {number} format
 * @param {{ width: number, height: number, length: number }} top @param {number} count
 */
export function ddsHeader(out, format, top, count){
    out.fill(0, 0, 128);
    const view = new DataView(out.buffer, out.byteOffset, 128);
    const compressed = isCompressed(format);
    const many = count > 1;
    view.setUint32(0, 0x20534444, true);
    view.setUint32(4, 124, true);
    view.setUint32(8, DDSD.CAPS | DDSD.HEIGHT | DDSD.WIDTH | DDSD.PIXELFORMAT
        | (compressed ? DDSD.LINEARSIZE : DDSD.PITCH) | (many ? DDSD.MIPMAPCOUNT : 0), true);
    view.setUint32(12, top.height, true);
    view.setUint32(16, top.width, true);
    const layout = /** @type {{ rowBytes: number, rows: number }} */ (rowsOf(format, top.width,
        top.height));
    view.setUint32(20, compressed ? top.length : layout.rowBytes, true);
    view.setUint32(28, count, true);
    // DDS_PIXELFORMAT, at 76.
    view.setUint32(76, 32, true);
    const masks = MASKS.get(format);
    if (masks)
    {
        const [flags, bits, ...rgba] = masks;
        view.setUint32(80, flags, true);
        view.setUint32(88, bits, true);
        rgba.forEach((mask, i)=>view.setUint32(92 + i * 4, mask >>> 0, true));
    }
    else
    {
        view.setUint32(80, DDPF.FOURCC, true);
        view.setUint32(84, format >>> 0, true);
    }
    view.setUint32(108, DDSCAPS.TEXTURE | (many ? DDSCAPS.COMPLEX | DDSCAPS.MIPMAP : 0), true);
}

/**
 * @param {Uint8Array} out @param {number} width @param {number} height
 * @param {boolean} alpha @param {number} header @param {number} stride
 */
export function bmpHeader(out, width, height, alpha, header, stride){
    const bytes = alpha ? 4 : 3;
    out.fill(0, 0, header + 40);
    const view = new DataView(out.buffer, out.byteOffset, header + 40);
    if (header)
    {
        out.set([0x42, 0x4d]);
        view.setUint32(2, header + 40 + stride * height, true);
        view.setUint32(10, header + 40, true);
    }
    view.setUint32(header, 40, true);
    view.setInt32(header + 4, width, true);
    view.setInt32(header + 8, height, true);
    view.setUint16(header + 12, 1, true);
    view.setUint16(header + 14, bytes * 8, true);
    view.setUint32(header + 20, stride * height, true);
    // 72 dots an inch.
    view.setUint32(header + 24, 2835, true);
    view.setUint32(header + 28, 2835, true);
}

/**
 * @param {Uint8Array} out @param {number} row @param {Uint8Array} bgra
 * @param {number} first @param {number} width @param {boolean} alpha
 * @param {import('../../../system/port.js').GuestFields} [colours]
 */
export function bmpRow(out, row, bgra, first, width, alpha, colours){
    if (alpha)
    {
        const start = first * 4;
        writeRange(out, row, bgra.subarray(start, start + width * 4));
        return;
    }
    for (let x = 0; x < width; x++)
    {
        const i = first + x;
        const at = row + x * 3;
        if (colours)
        {
            const entry = colours.getUint32(bgra[i] * 4, true);
            out[at] = entry >>> 16;
            out[at + 1] = entry >>> 8;
            out[at + 2] = entry;
        }
        else
        {
            out[at] = bgra[i * 4];
            out[at + 1] = bgra[i * 4 + 1];
            out[at + 2] = bgra[i * 4 + 2];
        }
    }
    out.fill(0, row + width * 3, row + ((width * 3 + 3) & ~3));
}

/** @typedef {{ format: number, width: number, height: number,
 *     length: number, rowBytes: number, rows: number }} Level */
/** @typedef {import('./texture-work.js').Work} Work */

/**
 * @typedef {Object} SaveHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any }} [heap]
 * @property {(call: { entry: number, args: number[], thread?: any }) => Promise<number>}
 *     [callGuest]
 * @property {() => any} [currentThread]
 * @property {(path: string, bytes: Uint8Array) => Promise<boolean> | boolean} [writeFile]
 *           A file written whole, created or replaced; false when it could not be.
 */

/**
 * @param {SaveHost} host
 * @param {{ giveBuffer: (out: number, bytes: Uint8Array) => number,
 *     publishBuffer?: (out: number, address: number, size: number) => number }} buffers
 */
export function createTextureSaver(host, buffers){
    const { lockedRect, method } = createDeviceCalls(host);
    const { guest } = host;

    /**
     * A level's or a surface's area as an image file can keep it: its rows'
     * layout, or the HRESULT that says why not.
     *
     * @param {string} api @param {number} fileFormat @param {number} format
     * @param {number} width @param {number} height
     * @returns {{ rowBytes: number, rows: number } | number}
     */
    const layoutFor = (api, fileFormat, format, width, height)=>{
        if (format === FMT.P8 && fileFormat !== IFF.DDS)
        {
            return { rowBytes: width, rows: height };
        }
        const layout = rowsOf(format, width, height);
        if (!layout || (fileFormat !== IFF.DDS && !isSupported(format)))
        {
            host.divergence?.(api, `a texture of format ${format} is not written as `
                + `image file format ${fileFormat}: answered E_NOTIMPL`);
            return E_NOTIMPL;
        }
        return layout;
    };

    /**
     * Describe every level first so DDS has one final destination before the
     * first lock. A surface has one level at the requested rectangle.
     * @param {string} api @param {number} fileFormat @param {any} thread
     * @param {number} source @param {boolean} surface @param {number} rect
     * @param {number} scratch @returns {Promise<Level[] | number>}
     */
    const describe = async(api, fileFormat, thread, source, surface, rect, scratch)=>{
        if (!surface && await method(thread, source, TEXTURE.GetType, []) !== D3DRTYPE_TEXTURE)
        {
            host.divergence?.(api, 'a cube or volume texture is not written: answered E_NOTIMPL');
            return E_NOTIMPL;
        }
        const count = !surface && fileFormat === IFF.DDS
            ? await method(thread, source, TEXTURE.GetLevelCount, []) : 1;
        /** @type {Level[]} */
        const levels = [];
        for (let level = 0; level < count; level++)
        {
            const answer = surface ? await method(thread, source, SURFACE.GetDesc, [scratch])
                : await method(thread, source, TEXTURE.GetLevelDesc, [level, scratch]);
            if (answer !== D3D_OK)
            {
                return answer;
            }
            const format = guest.u32(scratch);
            let width = guest.u32(scratch + 24);
            let height = guest.u32(scratch + 28);
            if (surface && rect)
            {
                const [left, top, right, bottom] = [0, 4, 8, 12].map(at=>guest.u32(rect + at) | 0);
                if (left < 0 || top < 0 || right > width || bottom > height
                    || right <= left || bottom <= top)
                {
                    return D3DERR_INVALIDCALL;
                }
                width = right - left;
                height = bottom - top;
            }
            const layout = layoutFor(api, fileFormat, format, width, height);
            if (typeof layout === 'number')
            {
                return layout;
            }
            const length = layout.rowBytes * layout.rows;
            if (!width || !height || !Number.isSafeInteger(length)
                || (level && levels[0].format !== format))
            {
                return D3DERR_INVALIDCALL;
            }
            levels.push({ width, height, format, length, ...layout });
        }
        return count ? levels : D3DERR_INVALIDCALL;
    };

    /**
     * A guest target takes a copy directly from the lock. A filesystem write
     * consumes its one contiguous file before the operation releases it.
     * @param {number | Uint8Array} target @param {number} offset
     * @param {number} bits @param {number} pitch @param {Level} layout
     */
    const copyRows = (target, offset, bits, pitch, layout)=>{
        const { rowBytes, rows, length } = layout;
        if (typeof target !== 'number')
        {
            readRows(guest, bits, pitch, layout, target.subarray(offset, offset + length));
        }
        else if (pitch === rowBytes)
        {
            guest.copy(target + offset, bits, length);
        }
        else
        {
            for (let row = 0; row < rows; row++)
            {
                guest.copy(target + offset + row * rowBytes, bits + row * pitch, rowBytes);
            }
        }
    };

    /**
     * The BMP rows in file order. Conversion only needs one pixel or block row.
     * @param {Work} work @param {number | Uint8Array} target @param {number} start
     * @param {number} bits @param {number} pitch @param {Level} level
     * @param {boolean} alpha @param {number} stride @param {number} palette
     */
    const bitmap = (work, target, start, bits, pitch, level, alpha, stride, palette)=>{
        const { format, width, height } = level;
        if (format === FMT.A8R8G8B8)
        {
            copyRows(target, start, bits + pitch * (height - 1), -pitch, level);
            return;
        }
        const indexed = format === FMT.P8;
        const step = isCompressed(format) ? 4 : 1;
        const size = width * (indexed ? 1 : 4);
        const block = work.allocate(size * Math.min(height, step));
        const decoder = indexed ? null
            : levelDecoder(format, width, Math.min(height, step), block);
        const row = typeof target === 'number' ? work.allocate(stride) : target;
        for (let y = 0; y < height; y += step)
        {
            const lines = Math.min(height - y, step);
            const at = bits + y / step * pitch;
            if (decoder)
            {
                visitRecords(guest.foldBytes, at, level.rowBytes / decoder.size,
                    decoder.size, decoder.take);
            }
            else
            {
                guest.snapshot(at, size, block);
            }
            const colours = indexed ? guestFields(guest, palette, 1024) : undefined;
            for (let line = 0; line < lines; line++)
            {
                const offset = start + (height - 1 - y - line) * stride;
                bmpRow(row, typeof target === 'number' ? 0 : offset, block, line * width,
                    width, alpha, colours);
                if (typeof target === 'number')
                {
                    guest.setBytes(target + offset, row);
                }
            }
        }
    };

    /**
     * @param {Work} work @param {string} api @param {number} fileFormat
     * @param {number} palette @param {number} source @param {boolean} surface
     * @param {number} rect @param {number} out
     * @param {(bytes: Uint8Array) => Promise<number>} [send]
     */
    const encode = async(work, api, fileFormat, palette, source, surface, rect, out, send)=>{
        const thread = host.currentThread?.();
        await null;
        const dds = fileFormat === IFF.DDS;
        if (!dds && fileFormat !== IFF.BMP && fileFormat !== IFF_DIB)
        {
            host.divergence?.(api, `image file format ${fileFormat} is not written: answered `
                + 'E_NOTIMPL');
            return E_NOTIMPL;
        }
        const heap = /** @type {NonNullable<SaveHost['heap']>} */ (host.heap);
        const scratch = heap.allocate(SURFACE_DESC_BYTES + LOCKED_RECT_BYTES);
        if (!scratch)
        {
            return E_OUTOFMEMORY;
        }
        let owned = 0;
        try
        {
            const levels = await describe(api, fileFormat, thread, source, surface, rect, scratch);
            if (typeof levels === 'number')
            {
                return levels;
            }
            const [top] = levels;
            const { width, height, format } = top;
            if (!dds && format === FMT.P8 && !palette)
            {
                return D3DERR_INVALIDCALL;
            }
            const alpha = HAS_ALPHA.has(format);
            const stride = Math.ceil(width * (alpha ? 4 : 3) / 4) * 4;
            const start = dds ? 128 : fileFormat === IFF_DIB ? 40 : 54;
            const length = start + (dds ? levels.reduce((sum, level)=>sum + level.length, 0)
                : stride * height);
            if (!Number.isSafeInteger(length) || length > 0xffffffff)
            {
                return E_OUTOFMEMORY;
            }
            if (out && buffers.publishBuffer)
            {
                owned = heap.allocate(length);
                if (!owned)
                {
                    return E_OUTOFMEMORY;
                }
            }
            const target = owned || work.allocate(length);
            const header = typeof target === 'number' ? work.allocate(start) : target;
            if (dds)
            {
                ddsHeader(header, format, top, levels.length);
            }
            else
            {
                bmpHeader(header, width, height, alpha, start - 40, stride);
            }
            if (owned)
            {
                guest.setBytes(owned, header);
            }
            const locked = scratch + SURFACE_DESC_BYTES;
            let offset = start;
            for (let i = 0; i < levels.length; i++)
            {
                const answer = surface ? await method(thread, source, SURFACE.LockRect,
                    [locked, rect, D3DLOCK_READONLY]) : await method(thread, source,
                    TEXTURE.LockRect, [i, locked, 0, D3DLOCK_READONLY]);
                if (answer !== D3D_OK)
                {
                    return answer;
                }
                try
                {
                    const { bits, pitch } = lockedRect(locked);
                    if (dds)
                    {
                        copyRows(target, offset, bits, pitch, levels[i]);
                        offset += levels[i].length;
                    }
                    else
                    {
                        bitmap(work, target, start, bits, pitch, top, alpha, stride, palette);
                    }
                }
                finally
                {
                    await method(thread, source, surface ? SURFACE.UnlockRect : TEXTURE.UnlockRect,
                        surface ? [] : [i]);
                }
            }
            if (typeof target === 'number')
            {
                const publish = /** @type {NonNullable<typeof buffers.publishBuffer>} */ (
                    buffers.publishBuffer);
                owned = 0;
                return publish(out, target, length);
            }
            return send ? await send(target) : buffers.giveBuffer(out, target);
        }
        finally
        {
            if (owned)
            {
                heap.free(owned);
            }
            heap.free(scratch);
        }
    };

    /**
     * A file's name, at most MAX_PATH characters.
     *
     * @param {number} at @param {boolean} wide
     */
    const pathAt = (at, wide)=>guest.text(at, wide, wide ? 520 : 260);

    /**
     * D3DXSaveTextureToFile and D3DXSaveSurfaceToFile: the file made, then written whole.
     *
     * @param {string} api @param {boolean} wide @param {boolean} surface
     * @returns {{ argBytes?: number, sig?: string, handler: (args: number[]) => number |
     *     Promise<number> }}
     */
    const toFile = (api, wide, surface)=>({
        argBytes: surface ? 20 : 16,
        handler: ([file, fileFormat, source, palette, rect])=>{
            if (!wholeAddress(file) || !wholeAddress(source) || !host.callGuest || !host.heap)
            {
                return D3DERR_INVALIDCALL;
            }
            const path = pathAt(file, wide);
            const { writeFile } = host;
            if (!writeFile)
            {
                host.divergence?.(api, `no file can be written here: ${path} answered E_NOTIMPL`);
                return E_NOTIMPL;
            }
            return textureWork(guest, work=>encode(work, api, fileFormat >>> 0,
                wholeAddress(palette), wholeAddress(source), surface, wholeAddress(rect), 0,
                async bytes=>await writeFile(path, bytes) ? D3D_OK : E_FAIL));
        },
    });

    /**
     * D3DXSaveTextureToFileInMemory and D3DXSaveSurfaceToFileInMemory: the file
     * made, in an ID3DXBuffer.
     *
     * @param {string} api @param {boolean} surface
     * @returns {{ argBytes?: number, sig?: string, handler: (args: number[]) => number |
     *     Promise<number> }}
     */
    const toMemory = (api, surface)=>({
        argBytes: surface ? 20 : 16,
        handler: ([out, fileFormat, source, palette, rect])=>{
            if (wholeAddress(out))
            {
                guest.setPtr(out, 0);
            }
            if (!wholeAddress(out) || !wholeAddress(source) || !host.callGuest || !host.heap)
            {
                return D3DERR_INVALIDCALL;
            }
            return textureWork(guest, work=>encode(work, api, fileFormat >>> 0,
                wholeAddress(palette), wholeAddress(source), surface, wholeAddress(rect),
                wholeAddress(out)));
        },
    });

    return {
        /**
         * HRESULT D3DXSaveTextureToFileA(LPCSTR pDestFile,
         *     D3DXIMAGE_FILEFORMAT DestFormat, LPDIRECT3DBASETEXTURE9 pSrcTexture,
         *     CONST PALETTEENTRY *pSrcPalette)
         */
        D3DXSaveTextureToFileA: signed(
            'HRESULT D3DXSaveTextureToFileA(LPCSTR pDestFile, '
                + 'D3DXIMAGE_FILEFORMAT DestFormat, LPDIRECT3DBASETEXTURE9 pSrcTexture, '
                + 'CONST PALETTEENTRY *pSrcPalette)',
            toFile('D3DXSaveTextureToFileA', false, false)),
        /** The same, the name wide. */
        D3DXSaveTextureToFileW: signed(
            'HRESULT D3DXSaveTextureToFileW(LPCSTR pDestFile, '
                + 'D3DXIMAGE_FILEFORMAT DestFormat, LPDIRECT3DBASETEXTURE9 pSrcTexture, '
                + 'CONST PALETTEENTRY *pSrcPalette)',
            toFile('D3DXSaveTextureToFileW', true, false)),

        /**
         * HRESULT D3DXSaveTextureToFileInMemory(LPD3DXBUFFER *ppDestBuf,
         *     D3DXIMAGE_FILEFORMAT DestFormat, LPDIRECT3DBASETEXTURE9 pSrcTexture,
         *     CONST PALETTEENTRY *pSrcPalette)
         */
        D3DXSaveTextureToFileInMemory: signed(
            'HRESULT D3DXSaveTextureToFileInMemory(LPD3DXBUFFER *ppDestBuf, '
                + 'D3DXIMAGE_FILEFORMAT DestFormat, LPDIRECT3DBASETEXTURE9 pSrcTexture, '
                + 'CONST PALETTEENTRY *pSrcPalette)',
            toMemory('D3DXSaveTextureToFileInMemory', false)),

        /**
         * HRESULT D3DXSaveSurfaceToFileA(LPCSTR pDestFile, D3DXIMAGE_FILEFORMAT DestFormat,
         *     LPDIRECT3DSURFACE9 pSrcSurface, CONST PALETTEENTRY *pSrcPalette,
         *     CONST RECT *pSrcRect)
         *
         * The surface's rectangle, the whole surface for a null one, as one level.
         */
        D3DXSaveSurfaceToFileA: signed(
            'HRESULT D3DXSaveSurfaceToFileA(LPCSTR pDestFile, '
                + 'D3DXIMAGE_FILEFORMAT DestFormat, LPDIRECT3DSURFACE9 pSrcSurface, '
                + 'CONST PALETTEENTRY *pSrcPalette, CONST RECT *pSrcRect)',
            toFile('D3DXSaveSurfaceToFileA', false, true)),
        /** The same, the name wide. */
        D3DXSaveSurfaceToFileW: signed(
            'HRESULT D3DXSaveSurfaceToFileW(LPCSTR pDestFile, '
                + 'D3DXIMAGE_FILEFORMAT DestFormat, LPDIRECT3DSURFACE9 pSrcSurface, '
                + 'CONST PALETTEENTRY *pSrcPalette, CONST RECT *pSrcRect)',
            toFile('D3DXSaveSurfaceToFileW', true, true)),
        /**
         * HRESULT D3DXSaveSurfaceToFileInMemory(LPD3DXBUFFER *ppDestBuf,
         *     D3DXIMAGE_FILEFORMAT DestFormat, LPDIRECT3DSURFACE9 pSrcSurface,
         *     CONST PALETTEENTRY *pSrcPalette, CONST RECT *pSrcRect)
         */
        D3DXSaveSurfaceToFileInMemory: signed(
            'HRESULT D3DXSaveSurfaceToFileInMemory(LPD3DXBUFFER *ppDestBuf, '
                + 'D3DXIMAGE_FILEFORMAT DestFormat, LPDIRECT3DSURFACE9 pSrcSurface, '
                + 'CONST PALETTEENTRY *pSrcPalette, CONST RECT *pSrcRect)',
            toMemory('D3DXSaveSurfaceToFileInMemory', true)),
    };
}
