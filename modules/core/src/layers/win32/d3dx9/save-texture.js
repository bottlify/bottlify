/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { LOCKED_RECT_BYTES, RTYPE, SURFACE, SURFACE_DESC_BYTES, TEXTURE, UNKNOWN_RELEASE, VOLUME,
    createDeviceCalls } from './device.js';
import { DDS_HEADER_BYTES, DDS_PALETTE_BYTES, ddsHeader } from './dds.js';
import { createSurfaceAccess } from './surface-access.js';
import { readRows, textureWork } from './texture-work.js';
import { FMT, IFF, isCompressed, isCopyable, isIndexed, isSupported, layoutOf } from './formats.js';
import { texelsOf } from '../images-rust/texels.js';
import { guestFields, writeRange } from '../../../system/port.js';
import { partsOf } from '../../../system/signature.js';

/**
 * D3DXSaveTextureToFile, D3DXSaveSurfaceToFile, D3DXSaveVolumeToFile and their InMemory
 * forms: the program's object read through its own locks and written as an image file.
 *
 * DDS keeps every level, face and slice in the object's own format (`dds.js`). BMP, which DIB
 * is the same file as, and TGA keep the first level of the first face or slice, as 24-bit
 * colour, or 32-bit with the alpha beside it for a format that has one. The other image
 * formats, and a BMP or TGA of a format that does not decode, are told as divergences and
 * answer E_NOTIMPL.
 */

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_NOTIMPL = 0x80004001;
const E_OUTOFMEMORY = 0x8007000e;
const E_FAIL = 0x80004005;
const D3DLOCK_READONLY = 0x10;
const MAX_PATH = 260;

const BMP_HEADER_BYTES = 54;
const TGA_HEADER_BYTES = 18;

/** The formats whose BMP and TGA keep their alpha. @type {Set<number>} */
const HAS_ALPHA = new Set([FMT.A8R8G8B8, FMT.A1R5G5B5, FMT.A4R4G4B4, FMT.A8, FMT.A8L8,
    FMT.A8B8G8R8, FMT.DXT1, FMT.DXT2, FMT.DXT3, FMT.DXT4, FMT.DXT5]);

/**
 * @param {Uint8Array} out @param {number} width @param {number} height
 * @param {boolean} alpha @param {number} stride
 */
function bmpHeader(out, width, height, alpha, stride){
    out.fill(0, 0, BMP_HEADER_BYTES);
    const view = new DataView(out.buffer, out.byteOffset, BMP_HEADER_BYTES);
    out.set([0x42, 0x4d]);
    view.setUint32(2, BMP_HEADER_BYTES + stride * height, true);
    view.setUint32(10, BMP_HEADER_BYTES, true);
    view.setUint32(14, 40, true);
    view.setInt32(18, width, true);
    view.setInt32(22, height, true);
    view.setUint16(26, 1, true);
    view.setUint16(28, alpha ? 32 : 24, true);
    view.setUint32(34, stride * height, true);
    // 72 dots an inch.
    view.setUint32(38, 2835, true);
    view.setUint32(42, 2835, true);
}

/**
 * True colour, the first row on top, the alpha's bits counted whether there are any or not.
 *
 * @param {Uint8Array} out @param {number} width @param {number} height
 * @param {boolean} alpha
 */
function tgaHeader(out, width, height, alpha){
    out.fill(0, 0, TGA_HEADER_BYTES);
    const view = new DataView(out.buffer, out.byteOffset, TGA_HEADER_BYTES);
    out[2] = 2;
    view.setUint16(12, width, true);
    view.setUint16(14, height, true);
    out[16] = alpha ? 32 : 24;
    out[17] = alpha ? 0x28 : 0x20;
}

/**
 * The files of one picture: where the pixels begin, a row's bytes, and its order.
 *
 * @type {Map<number, { start: number, stride: (bytes: number) => number, bottomUp: boolean,
 *     header: (out: Uint8Array, width: number, height: number, alpha: boolean,
 *     stride: number) => void }>}
 */
const PICTURES = new Map([
    [IFF.BMP, { start: BMP_HEADER_BYTES, stride: bytes=>(bytes + 3) & ~3, bottomUp: true,
        header: bmpHeader }],
    [IFF.TGA, { start: TGA_HEADER_BYTES, stride: bytes=>bytes, bottomUp: false,
        header: tgaHeader }],
]);

/**
 * A row of a picture: blue, green, red and, for an alpha, that, from BGRA or indices of a palette.
 *
 * @param {Uint8Array} out @param {number} row @param {number} stride
 * @param {Uint8Array} texels @param {number} first @param {number} width @param {boolean} alpha
 * @param {import('../../../system/port.js').GuestFields} [colours]
 */
function pictureRow(out, row, stride, texels, first, width, alpha, colours){
    if (alpha && !colours)
    {
        writeRange(out, row, texels.subarray(first * 4, (first + width) * 4));
        return;
    }
    const bytes = alpha ? 4 : 3;
    for (let x = 0; x < width; x++)
    {
        const i = first + x;
        const at = row + x * bytes;
        if (colours)
        {
            const entry = colours.getUint32(texels[i] * 4, true);
            out[at] = entry >>> 16;
            out[at + 1] = entry >>> 8;
            out[at + 2] = entry;
            if (alpha)
            {
                out[at + 3] = entry >>> 24;
            }
        }
        else
        {
            out[at] = texels[i * 4];
            out[at + 1] = texels[i * 4 + 1];
            out[at + 2] = texels[i * 4 + 2];
        }
    }
    out.fill(0, row + width * bytes, row + stride);
}

/**
 * What is saved.
 *
 * @typedef {'texture' | 'surface' | 'volume'} Kind
 */
/**
 * @typedef {Object} Plane  A level of a face, its slices one after another in the file.
 * @property {number | null} face  Null for what has no faces.
 * @property {number} level
 * @property {number} format @property {number} width @property {number} height
 * @property {number} depth
 * @property {number} rowBytes @property {number} rows
 * @property {number} slice  A slice's bytes.
 */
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
    const { lockedBox, lockedRect, method } = createDeviceCalls(host);
    const { guest } = host;
    const { readThroughCopy } = createSurfaceAccess(host);

    /**
     * A plane cut to the rectangle or the box asked for, or null for one that is not within it.
     * One with nothing in it is.
     *
     * @param {{ width: number, height: number, depth: number }} whole @param {number} area
     * @param {boolean} box
     */
    const cut = (whole, area, box)=>{
        if (area === 0)
        {
            return whole;
        }
        const [left, top, right, bottom, front, back] = Array.from({ length: box ? 6 : 4 },
            (_, i)=>guest.i32(area + i * 4));
        const size = { width: right - left, height: bottom - top, depth: box ? back - front : 1 };
        return left < 0 || top < 0 || right > whole.width || bottom > whole.height
            || size.width < 0 || size.height < 0
            || box && (front < 0 || back > whole.depth || size.depth < 0) ? null : size;
    };

    /**
     * Every plane the file keeps, described before the first lock so that it has one final
     * destination; or the HRESULT that says why there is no file.
     *
     * @param {string} api @param {number} fileFormat @param {any} thread
     * @param {number} source @param {Kind} kind @param {number} area
     * @param {number} scratch
     * @returns {Promise<{ planes: Plane[], cube: boolean, volume: boolean } | number>}
     */
    const describe = async(api, fileFormat, thread, source, kind, area, scratch)=>{
        const dds = fileFormat === IFF.DDS;
        const type = kind === 'texture' ? await method(thread, source, TEXTURE.GetType, []) : 0;
        const cube = type === RTYPE.CUBETEXTURE;
        const volume = kind === 'volume' || type === RTYPE.VOLUMETEXTURE;
        const levels = kind === 'texture' && dds
            ? await method(thread, source, TEXTURE.GetLevelCount, []) : 1;
        /** @type {Plane[]} */
        const planes = [];
        for (let level = 0; level < levels; level++)
        {
            const answer = await (kind === 'texture'
                ? method(thread, source, TEXTURE.GetLevelDesc, [level, scratch])
                : method(thread, source, (kind === 'volume' ? VOLUME : SURFACE).GetDesc,
                    [scratch]));
            if (answer !== D3D_OK)
            {
                return answer;
            }
            const format = guest.u32(scratch);
            const [width, height, depth] = (volume ? [16, 20, 24] : [24, 28]).map(at=>
                guest.u32(scratch + at));
            const size = cut({ width, height, depth: depth ?? 1 }, area, volume);
            if (!size)
            {
                return D3DERR_INVALIDCALL;
            }
            if (!isCopyable(format) || !dds && !isSupported(format) && format !== FMT.P8)
            {
                host.divergence?.(api, `a texture of format ${format} is not written as `
                    + `image file format ${fileFormat}: answered E_NOTIMPL`);
                return E_NOTIMPL;
            }
            const layout = size.width && size.height ? layoutOf(format, size.width, size.height)
                : { rowBytes: 0, rows: 0 };
            planes.push({ face: cube ? 0 : null, level, format, ...size, ...layout,
                depth: dds ? size.depth : Math.min(size.depth, 1),
                slice: layout.rowBytes * layout.rows });
        }
        return !levels ? D3DERR_INVALIDCALL : { cube, volume, planes: cube && dds
            ? [0, 1, 2, 3, 4, 5].flatMap(face=>planes.map(plane=>({ ...plane, face }))) : planes };
    };

    /**
     * The same of a surface that will not lock, one on the device: a copy of it is read.
     *
     * @param {any} thread @param {number} source @param {Kind} kind
     * @param {number[]} which  The face and the level of a texture's surface.
     * @param {number} area @param {number} locked @param {number} refused  The lock's answer.
     * @param {(at: { bits: number, pitch: number, slicePitch: number }) => void} use
     */
    const throughDevice = async(thread, source, kind, which, area, locked, refused, use)=>{
        let surface = source;
        if (kind === 'texture')
        {
            guest.setPtr(locked, 0);
            const got = await method(thread, source, TEXTURE.GetSurfaceLevel, [...which, locked]);
            surface = got === D3D_OK ? guest.ptr(locked) : 0;
        }
        if (surface === 0)
        {
            return refused;
        }
        try
        {
            const read = await readThroughCopy((object, slot, rest)=>method(thread, object, slot,
                rest), surface, area, locked - SURFACE_DESC_BYTES, ()=>
                use({ ...lockedRect(locked), slicePitch: 0 }));
            return read === D3D_OK ? D3D_OK : refused;
        }
        finally
        {
            if (kind === 'texture')
            {
                await method(thread, surface, UNKNOWN_RELEASE, []);
            }
        }
    };

    /**
     * A plane's bytes while the program's object is locked, or the HRESULT of a lock refused.
     *
     * @param {any} thread @param {number} source @param {Kind} kind @param {boolean} volume
     * @param {Plane} plane @param {number} area
     * @param {number} locked  Room for what the lock gives, after one for a D3DSURFACE_DESC.
     * @param {(at: { bits: number, pitch: number, slicePitch: number }) => void} use
     */
    const withPlane = async(thread, source, kind, volume, plane, area, locked, use)=>{
        const slots = kind === 'surface' ? SURFACE : kind === 'volume' ? VOLUME : TEXTURE;
        const lock = 'LockRect' in slots ? slots.LockRect : slots.LockBox;
        const unlock = 'UnlockRect' in slots ? slots.UnlockRect : slots.UnlockBox;
        const which = kind !== 'texture' ? [] : plane.face === null ? [plane.level]
            : [plane.face, plane.level];
        const answer = await method(thread, source, lock, [...which, locked, area,
            D3DLOCK_READONLY]);
        if (answer !== D3D_OK)
        {
            return volume ? answer
                : throughDevice(thread, source, kind, which, area, locked, answer, use);
        }
        try
        {
            use(volume ? lockedBox(locked) : { ...lockedRect(locked), slicePitch: 0 });
        }
        finally
        {
            await method(thread, source, unlock, which);
        }
        return D3D_OK;
    };

    /**
     * A guest target takes a copy directly from the lock. A filesystem write
     * consumes its one contiguous file before the operation releases it.
     * @param {number | Uint8Array} target @param {number} offset
     * @param {number} bits @param {number} pitch
     * @param {{ rowBytes: number, rows: number, slice: number }} plane
     */
    const copyRows = (target, offset, bits, pitch, plane)=>{
        const { rowBytes, rows, slice } = plane;
        if (typeof target !== 'number')
        {
            readRows(guest, bits, pitch, plane, target.subarray(offset, offset + slice));
        }
        else if (pitch === rowBytes)
        {
            guest.copy(target + offset, bits, slice);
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
     * A picture's rows in the file's order. Conversion only needs one pixel or block row.
     *
     * @param {Work} work @param {number | Uint8Array} target
     * @param {number} bits @param {number} pitch @param {Plane} plane
     * @param {{ start: number, stride: number, bottomUp: boolean, alpha: boolean }} into
     * @param {number} palette
     */
    const picture = (work, target, bits, pitch, plane, into, palette)=>{
        const { format, width, height } = plane;
        const { start, stride, bottomUp, alpha } = into;
        if (format === FMT.A8R8G8B8)
        {
            copyRows(target, start, bottomUp ? bits + pitch * (height - 1) : bits,
                bottomUp ? -pitch : pitch, plane);
            return;
        }
        const indexed = format === FMT.P8;
        const step = isCompressed(format) ? 4 : 1;
        const size = width * (indexed ? 1 : 4);
        const block = work.allocate(size * Math.min(height, step));
        const spare = indexed ? null : work.allocate(plane.rowBytes);
        const row = typeof target === 'number' ? work.allocate(stride) : target;
        for (let y = 0; y < height; y += step)
        {
            const lines = Math.min(height - y, step);
            const at = bits + y / step * pitch;
            if (spare)
            {
                const packed = guest.contiguous(at, plane.rowBytes)
                    ?? guest.snapshot(at, plane.rowBytes, spare);
                texelsOf(guest.run).decode(format, packed, width, lines,
                    block.subarray(0, width * lines * 4));
            }
            else
            {
                guest.snapshot(at, size, block);
            }
            const colours = indexed ? guestFields(guest, palette, DDS_PALETTE_BYTES) : undefined;
            for (let line = 0; line < lines; line++)
            {
                const offset = start + (bottomUp ? height - 1 - y - line : y + line) * stride;
                pictureRow(row, typeof target === 'number' ? 0 : offset, stride, block,
                    line * width, width, alpha, colours);
                if (typeof target === 'number')
                {
                    guest.setBytes(target + offset, row);
                }
            }
        }
    };

    /**
     * @param {Work} work @param {string} api @param {number} asked  D3DXIMAGE_FILEFORMAT.
     * @param {number} palette @param {number} source @param {Kind} kind
     * @param {number} area @param {number} out
     * @param {(bytes: Uint8Array) => Promise<number>} [send]
     */
    const encode = async(work, api, asked, palette, source, kind, area, out, send)=>{
        const thread = host.currentThread?.();
        await null;
        const fileFormat = asked === IFF.DIB ? IFF.BMP : asked;
        const dds = fileFormat === IFF.DDS;
        const file = PICTURES.get(fileFormat);
        if (!dds && !file)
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
            const described = await describe(api, fileFormat, thread, source, kind, area, scratch);
            if (typeof described === 'number')
            {
                return described;
            }
            const { planes, cube, volume } = described;
            const [{ width, height, depth, format }] = planes;
            if (isIndexed(format) && !palette)
            {
                host.divergence?.(api, `format ${format} with no palette is not written: answered `
                    + 'D3DERR_INVALIDCALL');
                return D3DERR_INVALIDCALL;
            }
            const alpha = HAS_ALPHA.has(format) || fileFormat === IFF.TGA && format === FMT.P8;
            const stride = file?.stride(width * (alpha ? 4 : 3)) ?? 0;
            const start = file?.start ?? DDS_HEADER_BYTES
                + (isIndexed(format) ? DDS_PALETTE_BYTES : 0);
            const length = start + (file ? stride * height
                : planes.reduce((sum, plane)=>sum + plane.slice * plane.depth, 0));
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
            const header = typeof target === 'number'
                ? work.allocate(file?.start ?? DDS_HEADER_BYTES) : target;
            if (file)
            {
                file.header(header, width, height, alpha, stride);
            }
            else
            {
                ddsHeader(header, { format, width, height, depth, cube,
                    mipLevels: planes.length / (cube ? 6 : 1) });
            }
            if (owned)
            {
                guest.setBytes(owned, header);
            }
            if (!file && isIndexed(format))
            {
                copyRows(target, DDS_HEADER_BYTES, palette, DDS_PALETTE_BYTES,
                    { rowBytes: DDS_PALETTE_BYTES, rows: 1, slice: DDS_PALETTE_BYTES });
            }
            let offset = start;
            for (const plane of planes)
            {
                if (plane.slice === 0 || plane.depth === 0)
                {
                    continue;
                }
                const answer = await withPlane(thread, source, kind, volume,
                    plane, area, scratch + SURFACE_DESC_BYTES, ({ bits, pitch, slicePitch })=>{
                        if (file)
                        {
                            picture(work, target, bits, pitch, plane, { start, stride,
                                bottomUp: file.bottomUp, alpha }, palette);
                            return;
                        }
                        for (let z = 0; z < plane.depth; z++)
                        {
                            copyRows(target, offset, bits + z * slicePitch, pitch, plane);
                            offset += plane.slice;
                        }
                    });
                if (answer !== D3D_OK)
                {
                    return answer;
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

    /** What the exports of a kind end with: its object, its palette, and the part of it kept. */
    const KINDS = /** @type {const} */ ([
        ['Texture', 'texture', 'LPDIRECT3DBASETEXTURE9 pSrcTexture, '
            + 'CONST PALETTEENTRY *pSrcPalette'],
        ['Surface', 'surface', 'LPDIRECT3DSURFACE9 pSrcSurface, CONST PALETTEENTRY *pSrcPalette, '
            + 'CONST RECT *pSrcRect'],
        ['Volume', 'volume', 'LPDIRECT3DVOLUME9 pSrcVolume, CONST PALETTEENTRY *pSrcPalette, '
            + 'CONST D3DBOX *pSrcBox'],
    ]);
    /** @typedef {{ sig: string, handler: (args: number[]) => number | Promise<number> }} Entry */

    /**
     * The file made, then written whole.
     *
     * @param {string} sig @param {Kind} kind @param {import('../common/text.js').Text} text
     * @returns {Entry}
     */
    const toFile = (sig, kind, text)=>({ sig,
        handler: ([file, fileFormat, source, palette, area = 0])=>{
            if (file === 0 || source === 0 || fileFormat > IFF.PFM || !host.callGuest
                || !host.heap)
            {
                return D3DERR_INVALIDCALL;
            }
            const api = partsOf(sig).name;
            const path = text.read(file, MAX_PATH);
            const { writeFile } = host;
            if (!writeFile)
            {
                host.divergence?.(api, `no file can be written here: ${path} answered E_NOTIMPL`);
                return E_NOTIMPL;
            }
            return textureWork(guest, work=>encode(work, api, fileFormat, palette, source, kind,
                area, 0, async bytes=>await writeFile(path, bytes) ? D3D_OK : E_FAIL));
        } });

    /**
     * The file made, in an ID3DXBuffer.
     *
     * @param {string} sig @param {Kind} kind
     * @returns {Entry}
     */
    const toMemory = (sig, kind)=>({ sig,
        handler: ([out, fileFormat, source, palette, area = 0])=>{
            if (out !== 0)
            {
                guest.setPtr(out, 0);
            }
            if (out === 0 || source === 0 || fileFormat > IFF.PFM || !host.callGuest
                || !host.heap)
            {
                return D3DERR_INVALIDCALL;
            }
            return textureWork(guest, work=>encode(work, partsOf(sig).name, fileFormat, palette,
                source, kind, area, out));
        } });

    /** @type {Record<string, Entry>} */
    const exports = {};
    for (const [name, kind, rest] of KINDS)
    {
        const api = `D3DXSave${name}ToFile`;
        const given = `D3DXIMAGE_FILEFORMAT DestFormat, ${rest})`;
        exports[`${api}A`] = toFile(`HRESULT ${api}A(LPCSTR pDestFile, ${given}`, kind, guest.A);
        exports[`${api}W`] = toFile(`HRESULT ${api}W(LPCWSTR pDestFile, ${given}`, kind, guest.W);
        exports[`${api}InMemory`] = toMemory(`HRESULT ${api}InMemory(LPD3DXBUFFER *ppDestBuf, `
            + given, kind);
    }
    return exports;
}
