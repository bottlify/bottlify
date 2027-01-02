/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { FMT, isSupported, keptAsIs, layoutOf } from './formats.js';
import { texelsOf } from '../images-rust/texels.js';
import { PngError, isPng, readPng } from '../../media/internal/png.js';
import { decodeJpeg } from '../../media/internal/jpeg.js';
import { roomDenied } from '../../../system/byte-range.js';
import { PixelPlane, pixelBytes } from '../../media/internal/encoded-image.js';

/** @typedef {import('../../media/internal/encoded-image.js').PixelTarget} PixelTarget */

/**
 * The image files D3DX's texture loaders read, from the files' own
 * specifications: DDS (the DDS_HEADER and DDS_PIXELFORMAT of the DirectX
 * documentation), Truevision TGA 2.0, and the Windows bitmap
 * (BITMAPFILEHEADER and BITMAPINFOHEADER, BITMAPCOREHEADER, with BI_BITFIELDS),
 * PNG (`png.js`) and JPEG (the media layer's decoder).
 */

/** D3DXIMAGE_FILEFORMAT. */
export const IFF = Object.freeze({ BMP: 0, JPG: 1, TGA: 2, PNG: 3, DDS: 4 });

/**
 * @typedef {Object} Level
 * @property {number} width
 * @property {number} height
 * @property {number} format   The D3DFORMAT `data` is in.
 * @property {Uint8Array} data  Rows packed, as layoutOf gives them.
 */

/**
 * @typedef {Object} Image
 * @property {number} fileFormat   IFF.
 * @property {number} width
 * @property {number} height
 * @property {number} format       The D3DFORMAT the file holds its texels in (D3DXIMAGE_INFO's).
 * @property {number} mipLevels    Levels the file holds.
 * @property {Level[]} levels      Largest first; uncompressed ones already in the working form.
 * @property {Level[][]} [faces]   A cube map's six faces, +X, -X, +Y, -Y, +Z, -Z, each its
 *                                 levels as `levels` holds them; `levels` is the first face's.
 * @property {number} [depth]      A volume's slices; `levels` is then empty.
 * @property {Level[][]} [volume]  A volume's levels, each its slices in the file's own
 *                                 format, front first; absent for a format not read.
 */

/** An image this module cannot read: D3DXERR_INVALIDDATA, with the reason. */
export class ImageError extends Error {}

/**
 * DDS levels can borrow their file. Decoded pictures own their BGRA plane.
 *
 * @param {Uint8Array} bytes @param {PixelTarget} [target]
 * @param {number} [ddsSize]  For information only, the file length beside its DDS header.
 * @returns {Image}
 */
export function readImage(bytes, target, ddsSize){
    const text = String.fromCharCode(...bytes.subarray(0, 4));
    if (text === 'DDS ')
    {
        return readDds(viewOf(bytes), ddsSize ?? bytes.length,
            ddsSize === undefined ? bytes : undefined, target instanceof Uint8Array ? undefined
                : target);
    }
    if (text.startsWith('BM'))
    {
        return readBmp(bytes, target);
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8)
    {
        return readJpeg(bytes, target);
    }
    if (isPng(bytes))
    {
        try
        {
            const { width, height, format, bgra } = readPng(bytes, target);
            return { fileFormat: IFF.PNG, width, height,
                format: format === FMT.R8G8B8 ? FMT.X8R8G8B8 : format, mipLevels: 1,
                levels: [{ width, height, format: FMT.A8R8G8B8, data: bgra }] };
        }
        catch (e){
            if (e instanceof PngError)
            {
                throw new ImageError(e.message);
            }
            throw e;
        }
    }
    // TGA has no signature; its header is the test.
    return readTga(bytes, target, ddsSize !== undefined);
}

/**
 * A JPEG, through the media layer's decoder (baseline and progressive), its
 * components made colour the way the JFIF and Adobe conventions say: three
 * are YCbCr unless an Adobe marker says they were not transformed, four are
 * Adobe's inverted CMYK, or YCCK when its transform flag is 2. The format
 * D3DXIMAGE_INFO names is L8 for grey and X8R8G8B8 for the rest, as Windows'
 * D3DX answers.
 *
 * @param {Uint8Array} bytes @param {PixelTarget} [target]
 * @returns {Image}
 */
export function readJpeg(bytes, target){
    let image;
    const plane = new PixelPlane(target);
    try
    {
        image = decodeJpeg(bytes, (n, components)=>plane.input(n, n / components * 4));
    }
    catch (e){
        if (roomDenied(e))
        {
            throw e;
        }
        throw new ImageError(`a JPEG this decoder cannot read: ${/** @type {Error} */ (e).message}`);
    }
    const { width, height, components: n, samples } = image;
    const clamp = (/** @type {number} */ v)=>Math.max(0, Math.min(255, Math.round(v)));
    const ycc = n === 3 ? !image.adobe || image.transform === 1 : n === 4 && image.transform === 2;
    const bgra = plane.pixels;
    for (let i = 0; i < width * height; i++)
    {
        const at = i * n;
        let r;
        let g;
        let b;
        if (n === 1 || n === 2)
        {
            r = g = b = samples[at];
        }
        else if (ycc)
        {
            const y = samples[at];
            const cb = samples[at + 1] - 128;
            const cr = samples[at + 2] - 128;
            r = clamp(y + 1.402 * cr);
            g = clamp(y - 0.344136 * cb - 0.714136 * cr);
            b = clamp(y + 1.772 * cb);
        }
        else
        {
            r = samples[at];
            g = samples[at + 1];
            b = samples[at + 2];
        }
        if (n === 4)
        {
            // Adobe writes CMYK inverted: each byte is 255 less the ink, so the
            // colour is the ink's complement scaled by K's.
            const k = samples[at + 3];
            if (ycc)
            {
                r = 255 - r;
                g = 255 - g;
                b = 255 - b;
            }
            r = clamp(r * k / 255);
            g = clamp(g * k / 255);
            b = clamp(b * k / 255);
        }
        bgra[i * 4] = b;
        bgra[i * 4 + 1] = g;
        bgra[i * 4 + 2] = r;
        bgra[i * 4 + 3] = 255;
    }
    return { fileFormat: IFF.JPG, width, height, format: n === 1 ? FMT.L8 : FMT.X8R8G8B8,
        mipLevels: 1, levels: [{ width, height, format: FMT.A8R8G8B8, data: bgra }] };
}

/** What a true-colour TGA's texels are, by their bits. */
const TGA_FORMATS = new Map([[15, FMT.X1R5G5B5], [16, FMT.A1R5G5B5], [24, FMT.R8G8B8],
    [32, FMT.A8R8G8B8]]);

/** @param {Uint8Array} bytes */
const viewOf = bytes=>new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** DDS_HEADER's dwCaps2: a cube map, and the bits of its six faces. */
const DDSCAPS2_CUBEMAP = 0x200;
const DDSCAPS2_ALL_FACES = 0xfc00;

/** DDS_PIXELFORMAT flags. */
const DDPF = { ALPHAPIXELS: 0x1, ALPHA: 0x2, FOURCC: 0x4, PALETTEINDEXED8: 0x20, RGB: 0x40,
    LUMINANCE: 0x20000, BUMPDUDV: 0x80000 };
/** A palette-indexed DDS: 256 PALETTEENTRY (r, g, b, alpha in peFlags) after the header. */
const DDS_PALETTE_BYTES = 256 * 4;

/**
 * @param {import('../../../system/port.js').GuestFields} view  The DDS file header.
 * @returns {number} the D3DFORMAT, or 0
 */
function ddsFormat(view){
    const flags = view.getUint32(80, true);
    const fourCC = view.getUint32(84, true);
    const bits = view.getUint32(88, true);
    const [r, g, b, a] = [92, 96, 100, 104].map(at=>view.getUint32(at, true));
    if (flags & DDPF.FOURCC)
    {
        // A FourCC field also carries a D3DFORMAT number for the formats FourCC has no name for.
        return fourCC;
    }
    const masks = (/** @type {number[]} */ m)=>r === m[0] && g === m[1] && b === m[2]
        && (a === (m[3] ?? 0));
    if (flags & DDPF.RGB)
    {
        if (bits === 32)
        {
            if (masks([0xff0000, 0xff00, 0xff, 0xff000000]))
            {
                return (flags & DDPF.ALPHAPIXELS) ? FMT.A8R8G8B8 : FMT.X8R8G8B8;
            }
            if (masks([0xff0000, 0xff00, 0xff]))
            {
                return FMT.X8R8G8B8;
            }
            if (masks([0xff, 0xff00, 0xff0000, 0xff000000]))
            {
                return (flags & DDPF.ALPHAPIXELS) ? FMT.A8B8G8R8 : FMT.X8B8G8R8;
            }
            if (masks([0xff, 0xff00, 0xff0000]))
            {
                return FMT.X8B8G8R8;
            }
            if (masks([0xffff, 0xffff0000, 0]))
            {
                return FMT.G16R16;
            }
        }
        if (bits === 24 && masks([0xff0000, 0xff00, 0xff]))
        {
            return FMT.R8G8B8;
        }
        if (bits === 16)
        {
            if (masks([0xf800, 0x7e0, 0x1f]))
            {
                return FMT.R5G6B5;
            }
            if (masks([0x7c00, 0x3e0, 0x1f, 0x8000]))
            {
                return (flags & DDPF.ALPHAPIXELS) ? FMT.A1R5G5B5 : FMT.X1R5G5B5;
            }
            if (masks([0x7c00, 0x3e0, 0x1f]))
            {
                return FMT.X1R5G5B5;
            }
            if (masks([0xf00, 0xf0, 0xf, 0xf000]))
            {
                return (flags & DDPF.ALPHAPIXELS) ? FMT.A4R4G4B4 : FMT.X4R4G4B4;
            }
            if (masks([0xf00, 0xf0, 0xf]))
            {
                return FMT.X4R4G4B4;
            }
        }
    }
    // Signed bump maps, U in the low byte or word.
    if (flags & DDPF.BUMPDUDV)
    {
        if (bits === 16 && masks([0xff, 0xff00, 0]))
        {
            return FMT.V8U8;
        }
        if (bits === 32 && masks([0xff, 0xff00, 0xff0000, 0xff000000]))
        {
            return FMT.Q8W8V8U8;
        }
        if (bits === 32 && masks([0xffff, 0xffff0000, 0]))
        {
            return FMT.V16U16;
        }
    }
    if ((flags & DDPF.LUMINANCE) && bits === 8)
    {
        return FMT.L8;
    }
    if ((flags & DDPF.LUMINANCE) && bits === 16 && (flags & DDPF.ALPHAPIXELS))
    {
        return FMT.A8L8;
    }
    if ((flags & DDPF.LUMINANCE) && bits === 16 && masks([0xffff, 0, 0]))
    {
        return FMT.L16;
    }
    if ((flags & DDPF.ALPHA) && bits === 8)
    {
        return FMT.A8;
    }
    if ((flags & DDPF.PALETTEINDEXED8) && bits === 8)
    {
        return FMT.P8;
    }
    return 0;
}

/**
 * A DDS can need several independent planes. Only an allocator can supply them.
 * @param {import('../../../system/port.js').GuestFields} view
 * @param {number} available  Length of the complete file, including its header.
 * @param {Uint8Array} [bytes]  Omitted for an information query.
 * @param {import('../../media/internal/encoded-image.js').ImageSink} [work]
 * @returns {Image}
 */
export function readDds(view, available, bytes, work){
    if (view.byteLength < 128 || available < 128)
    {
        throw new ImageError('a DDS file shorter than its header');
    }
    const height = view.getUint32(12, true);
    const width = view.getUint32(16, true);
    const flags = view.getUint32(8, true);
    const mipCount = (flags & 0x20000) ? Math.max(1, view.getUint32(28, true)) : 1;
    const caps2 = view.getUint32(112, true);
    const cube = (caps2 & DDSCAPS2_CUBEMAP) !== 0;
    if (cube && (caps2 & DDSCAPS2_ALL_FACES) !== DDSCAPS2_ALL_FACES)
    {
        // A face left out would be a face of nothing; D3DX's cube textures have six.
        throw new ImageError('a cube map without all six faces');
    }
    const depth = (caps2 & 0x200000) ? view.getUint32(24, true) : 0;
    const format = ddsFormat(view);
    if (format === 0 || format === 0x30315844 /* DX10 */)
    {
        const hex = (/** @type {number} */ at)=>`0x${view.getUint32(76 + at, true).toString(16)}`;
        throw new ImageError('a DDS pixel format this loader does not know (flags '
            + `${hex(4)}, FourCC ${hex(8)}, ${view.getUint32(88, true)} bits, masks ${hex(16)} `
            + `${hex(20)} ${hex(24)} ${hex(28)})`);
    }
    if (depth > 1)
    {
        // Each level is its slices one after another, each slice packed as a
        // 2D level is; kept in the file's format for the volume loader.
        /** @type {Level[][] | undefined} */
        let volume;
        if (isSupported(format))
        {
            volume = [];
            let at = 128;
            for (let level = 0; level < mipCount; level++)
            {
                const w = Math.max(1, width >> level);
                const h = Math.max(1, height >> level);
                const { rowBytes, rows } = layoutOf(format, w, h);
                const size = rowBytes * rows;
                const count = Math.max(1, depth >> level);
                if (at + size * count > available)
                {
                    if (level === 0)
                    {
                        throw new ImageError('a DDS file cut short');
                    }
                    break;
                }
                if (bytes)
                {
                    volume.push(Array.from({ length: count }, (_, z)=>({
                        width: w, height: h, format,
                        data: bytes.subarray(at + z * size, at + (z + 1) * size),
                    })));
                }
                at += size * count;
            }
        }
        return { fileFormat: IFF.DDS, width, height, depth, format, mipLevels: mipCount,
            levels: [], ...(volume ? { volume } : {}) };
    }
    const indexed = format === FMT.P8;
    if (!indexed && !isSupported(format))
    {
        throw new ImageError(`a DDS of format ${format}: not read yet`);
    }
    if (indexed && available < 128 + DDS_PALETTE_BYTES)
    {
        throw new ImageError('a palette-indexed DDS file cut short of its palette');
    }
    const palette = indexed && bytes
        ? bytes.subarray(128, 128 + DDS_PALETTE_BYTES) : null;
    /**
     * A level of indices through the palette, whose fourth byte Direct3D reads as the
     * entry's alpha (IDirect3DDevice9::SetPaletteEntries).
     *
     * @param {Uint8Array} data @returns {Uint8Array}
     */
    const throughPalette = data=>{
        const out = pixelBytes(data.length * 4, work);
        const entries = /** @type {Uint8Array} */ (palette);
        data.forEach((index, i)=>{
            out[i * 4] = entries[index * 4 + 2];
            out[i * 4 + 1] = entries[index * 4 + 1];
            out[i * 4 + 2] = entries[index * 4];
            out[i * 4 + 3] = entries[index * 4 + 3];
        });
        return out;
    };
    /** @type {Level[][]} */
    const faces = [];
    let at = indexed ? 128 + DDS_PALETTE_BYTES : 128;
    for (let face = 0; face < (cube ? 6 : 1); face++)
    {
        /** @type {Level[]} */
        const levels = [];
        for (let level = 0; level < mipCount; level++)
        {
            const w = Math.max(1, width >> level);
            const h = Math.max(1, height >> level);
            const layout = indexed ? { rowBytes: w, rows: h } : layoutOf(format, w, h);
            const size = layout.rowBytes * layout.rows;
            if (at + size > available)
            {
                // A face's levels follow the one before's whole chain, so a cube
                // map cut anywhere has its later faces at unknown places.
                if (level === 0 || cube)
                {
                    throw new ImageError('a DDS file cut short');
                }
                break;
            }
            if (!bytes)
            {
                at += size;
                continue;
            }
            const data = bytes.subarray(at, at + size);
            // A level already in the working form is the file's bytes, not a copy.
            levels.push(keptAsIs(format) || format === FMT.A8R8G8B8 && !indexed
                ? { width: w, height: h, format, data }
                : { width: w, height: h, format: FMT.A8R8G8B8,
                    data: indexed ? throughPalette(data)
                        : texelsOf(work?.run).decode(format, data, w, h, work) });
            at += size;
        }
        faces.push(levels);
    }
    return { fileFormat: IFF.DDS, width, height, format, mipLevels: mipCount,
        levels: faces[0], ...(cube ? { faces } : {}) };
}

/**
 * Where each texel of a TGA's pixels begins in the file, in the file's order: one after
 * another, or unpacked from run-length packets, none of which crosses the end of a row. A
 * file that ends before its last texel is refused, as D3DX refuses it.
 *
 * @param {Uint8Array} bytes @param {number} at @param {{ width: number, height: number,
 *     size: number, packed: boolean }} layout
 * @param {(index: number, at: number) => void} put
 */
function tgaTexels(bytes, at, { width, height, size, packed }, put){
    const count = width * height;
    for (let i = 0; i < count;)
    {
        const head = packed ? bytes[at++] : count - 1;
        const length = packed ? (head & 0x7f) + 1 : count;
        const repeated = packed && (head & 0x80) !== 0;
        const end = at + (repeated ? size : length * size);
        if (!(end <= bytes.length) || (packed && i % width + length > width))
        {
            throw new ImageError('a TGA file cut short, or with a packet longer than its row');
        }
        for (let k = 0; k < length; k++, i++)
        {
            put(i, repeated ? at : at + k * size);
        }
        at = end;
    }
}

/**
 * @param {Uint8Array} bytes @param {PixelTarget} [target]
 * @param {boolean} [described]  Only what the header says is asked: its pixels are not read.
 * @returns {Image}
 */
function readTga(bytes, target, described = false){
    if (bytes.length < 18)
    {
        throw new ImageError('not an image file D3DX reads');
    }
    const view = viewOf(bytes);
    const mapType = bytes[1];
    const type = bytes[2];
    const mapFirst = view.getUint16(3, true);
    const mapLength = view.getUint16(5, true);
    const mapBits = bytes[7];
    const width = view.getUint16(12, true);
    const height = view.getUint16(14, true);
    const depth = bytes[16];
    const descriptor = bytes[17];
    const base = type & ~8;
    if (![1, 2, 3].includes(base) || mapType > 1 || width === 0 || height === 0
        || (base === 1 && (mapType !== 1 || depth !== 8))
        || (base === 2 && !TGA_FORMATS.has(depth))
        || (base === 3 && depth !== 8))
    {
        throw new ImageError('not an image file D3DX reads');
    }
    const format = base === 3 ? FMT.L8 : base === 1 ? FMT.P8
        : /** @type {number} */ (TGA_FORMATS.get(depth));
    const image = { fileFormat: IFF.TGA, width, height, format, mipLevels: 1,
        /** @type {Level[]} */ levels: [] };
    if (described)
    {
        return image;
    }
    const mapAt = 18 + bytes[0];
    const mapEntry = Math.ceil(mapBits / 8);
    const map = bytes.subarray(mapAt, mapAt + mapLength * mapEntry);
    const bgra = new PixelPlane(target).input(width * height * 4);
    const bits = base === 1 ? mapBits : depth;
    /** A colour into the picture. @param {Uint8Array} from @param {number} at @param {number} to */
    const colour = (from, at, to)=>{
        if (bits <= 16)
        {
            const value = from[at] | from[at + 1] << 8;
            bgra[to] = Math.round((value & 31) * 255 / 31);
            bgra[to + 1] = Math.round((value >> 5 & 31) * 255 / 31);
            bgra[to + 2] = Math.round((value >> 10 & 31) * 255 / 31);
            bgra[to + 3] = bits === 16 && !(value & 0x8000) ? 0 : 255;
            return;
        }
        bgra[to] = from[at];
        bgra[to + 1] = from[at + 1];
        bgra[to + 2] = from[at + 2];
        bgra[to + 3] = bits === 32 ? from[at + 3] : 255;
    };
    const layout = { width, height, size: Math.ceil(depth / 8), packed: (type & 8) !== 0 };
    tgaTexels(bytes, mapAt + (mapType ? mapLength * mapEntry : 0), layout, (i, at)=>{
        const fx = i % width;
        const fy = Math.floor(i / width);
        const x = (descriptor & 0x10) !== 0 ? width - 1 - fx : fx;
        const y = (descriptor & 0x20) !== 0 ? fy : height - 1 - fy;
        const to = (y * width + x) * 4;
        if (base === 3)
        {
            bgra.fill(bytes[at], to, to + 3);
            bgra[to + 3] = 255;
            return;
        }
        // An index past either end of the map is no colour: zero.
        const entry = base === 1 ? (bytes[at] - mapFirst) * mapEntry : at;
        const from = base === 1 ? map : bytes;
        if (entry < 0 || entry + mapEntry > from.length)
        {
            bgra.fill(0, to, to + 4);
            return;
        }
        colour(from, entry, to);
    });
    image.levels = [{ width, height, format: FMT.A8R8G8B8, data: bgra }];
    return image;
}

/**
 * A device-independent bitmap's pixels as it holds them: the rows top-down,
 * each `rowBytes` (unpadded) at the bitmap's own bits a pixel; RLE8 and RLE4
 * expanded to the indices they encode; the colour table as 0xAARRGGBB with
 * alpha 255; the bit fields' masks (red, green, blue, alpha); pixels a metre.
 * WIC's BMP and ICO decoders hand these out in their own format, D3DX's
 * reader makes BGRA of them.
 *
 * @typedef {Object} BitmapPixels
 * @property {number} width
 * @property {number} height
 * @property {number} bits
 * @property {number} compression  BI_RGB 0, BI_RLE8 1, BI_RLE4 2, BI_BITFIELDS 3
 * @property {number[]} masks
 * @property {number[]} palette
 * @property {number} rowBytes
 * @property {Uint8Array} pixels
 * @property {[number, number]} pixelsPerMetre
 * @property {number} headerSize
 * @property {number} end  where the pixels end in `bytes` (an icon's AND mask follows)
 */

/**
 * @param {Uint8Array} bytes  a file, or a DIB from its info header on
 * @param {{ dib?: boolean, height?: number, allocate?: (length: number, width: number,
 *     height: number, bits: number, compression: number, masks: number[]) =>
 *     Uint8Array }} [options]  `dib`: no file header
 *     (an icon's image), its pixels right after the colour table; `height`:
 *     the rows to read, where the header's counts an icon's mask too
 * @returns {BitmapPixels}
 */
export function bitmapPixels(bytes, options = {}){
    const view = viewOf(bytes);
    const base = options.dib ? 0 : 14;
    if (bytes.length < base + 12)
    {
        throw new ImageError('a bitmap cut short of its header');
    }
    const headerSize = view.getUint32(base, true);
    const core = headerSize === 12;
    if (!core && (headerSize < 40 || bytes.length < base + 40))
    {
        throw new ImageError(`a bitmap header of ${headerSize} bytes`);
    }
    const width = core ? view.getUint16(base + 4, true) : view.getInt32(base + 4, true);
    const signedHeight = core ? view.getInt16(base + 6, true) : view.getInt32(base + 8, true);
    const bits = view.getUint16(base + (core ? 10 : 14), true);
    const compression = core ? 0 : view.getUint32(base + 16, true);
    const height = options.height ?? Math.abs(signedHeight);
    if (width <= 0 || height === 0 || ![1, 2, 4, 8, 16, 24, 32].includes(bits)
        || ![0, 1, 2, 3].includes(compression) || (compression === 1 && bits !== 8)
        || (compression === 2 && bits !== 4) || (compression === 3 && bits !== 16 && bits !== 32))
    {
        throw new ImageError(`a bitmap of ${bits} bits and compression ${compression}`);
    }
    const masksAt = base + 40;
    const bitfields = compression === 3 && headerSize === 40 ? 12 : 0;
    const entry = core ? 3 : 4;
    const colours = bits > 8 ? (core ? 0 : view.getUint32(base + 32, true))
        : core ? 1 << bits : (view.getUint32(base + 32, true) || 1 << bits);
    const paletteAt = base + headerSize + bitfields;
    /** @type {number[]} */
    const palette = [];
    for (let i = 0; i < Math.min(colours, 256) && paletteAt + i * entry + 3 <= bytes.length; i++)
    {
        const p = paletteAt + i * entry;
        palette.push((0xff000000 | bytes[p + 2] << 16 | bytes[p + 1] << 8 | bytes[p]) >>> 0);
    }
    let masks = bits === 16 ? [0x7c00, 0x3e0, 0x1f, 0] : [0xff0000, 0xff00, 0xff, 0];
    if (compression === 3)
    {
        // After a 40-byte header, or inside a V4 or V5 one at the same place.
        masks = [view.getUint32(masksAt, true), view.getUint32(masksAt + 4, true),
            view.getUint32(masksAt + 8, true),
            headerSize >= 56 ? view.getUint32(masksAt + 12, true) : 0];
    }
    const dataAt = options.dib ? paletteAt + colours * entry : view.getUint32(10, true);
    const ppm = /** @type {[number, number]} */ (core ? [0, 0]
        : [view.getInt32(base + 24, true), view.getInt32(base + 28, true)]);
    const rowBytes = Math.ceil(width * bits / 8);
    const length = rowBytes * height;
    const pixels = options.allocate
        ? options.allocate(length, width, height, bits, compression, masks)
        : new Uint8Array(length);
    /** @param {number} row  in the file's order @returns {number} the row top-down */
    const place = row=>(signedHeight > 0 ? height - 1 - row : row);
    let end;
    if (compression === 1 || compression === 2)
    {
        pixels.fill(0);
        end = expandRle(bytes, dataAt, width, height, bits, (x, row, index)=>{
            const y = place(row);
            const bit = x * bits;
            pixels[y * rowBytes + (bit >> 3)] |= index << (8 - bits - (bit & 7));
        });
    }
    else
    {
        const stride = Math.ceil(width * bits / 32) * 4;
        for (let row = 0; row < height; row++)
        {
            const line = dataAt + row * stride;
            if (line + rowBytes > bytes.length)
            {
                throw new ImageError('a bitmap cut short');
            }
            pixels.set(bytes.subarray(line, line + rowBytes), place(row) * rowBytes);
        }
        end = dataAt + stride * height;
    }
    return { width, height, bits, compression, masks, palette, rowBytes, pixels,
        pixelsPerMetre: ppm, headerSize, end };
}

/**
 * RLE8 or RLE4 run by run, each index handed to `put` at its column and row
 * (rows in the file's order, bottom-up for a bitmap of positive height);
 * texels a run never reaches stay index 0. Where the runs end.
 *
 * @param {Uint8Array} bytes @param {number} at @param {number} width @param {number} height
 * @param {number} bits @param {(x: number, row: number, index: number) => void} put
 */
function expandRle(bytes, at, width, height, bits, put){
    let x = 0;
    let row = 0;
    /** @param {number} index */
    const emit = index=>{
        if (x < width && row < height)
        {
            put(x, row, index);
        }
        x++;
    };
    while (at + 1 < bytes.length && row < height)
    {
        const count = bytes[at];
        const value = bytes[at + 1];
        at += 2;
        if (count > 0)
        {
            for (let i = 0; i < count; i++)
            {
                emit(bits === 8 ? value : (i & 1 ? value & 0xf : value >> 4));
            }
            continue;
        }
        if (value === 0)
        {
            x = 0;
            row++;
        }
        else if (value === 1)
        {
            break;
        }
        else if (value === 2)
        {
            x += bytes[at] ?? 0;
            row += bytes[at + 1] ?? 0;
            at += 2;
        }
        else
        {
            const length = bits === 8 ? value : Math.ceil(value / 2);
            for (let i = 0; i < value; i++)
            {
                emit(bits === 8 ? bytes[at + i] : (i & 1 ? bytes[at + (i >> 1)] & 0xf
                    : bytes[at + (i >> 1)] >> 4));
            }
            at += length + (length & 1);
        }
    }
    return at;
}

/**
 * RT_BITMAP already contains the DIB. Read its own header and palette
 * instead of constructing a BMP file around the entire resource.
 * @param {Uint8Array} bytes @param {PixelTarget} [target] @param {boolean} [dib]
 * @returns {Image}
 */
export function readBmp(bytes, target, dib = false){
    const view = viewOf(bytes);
    const base = dib ? 0 : 14;
    const headerSize = bytes.length >= base + 4 ? view.getUint32(base, true) : 0;
    const core = headerSize === 12;
    if ((!core && headerSize < 40) || bytes.length < base + headerSize)
    {
        throw new ImageError('a bitmap shorter than its header');
    }
    const declaredBits = view.getUint16(base + (core ? 10 : 14), true);
    const declaredCompression = core ? 0 : view.getUint32(base + 16, true);
    if (![1, 4, 8, 16, 24, 32].includes(declaredBits) || ![0, 3].includes(declaredCompression))
    {
        throw new ImageError(`a bitmap D3DX's loader here does not read (${declaredBits} bits, `
            + `compression ${declaredCompression})`);
    }
    const plane = new PixelPlane(target);
    const { width, height, bits, masks, palette, rowBytes, pixels, end } = bitmapPixels(bytes, {
        dib, allocate: (length, w, h)=>plane.input(length, w * h * 4),
    });
    if (!dib && end > bytes.length)
    {
        // D3DX wants the last row's padding too.
        throw new ImageError('a bitmap cut short of its last row');
    }
    /** @param {number} value @param {number} mask */
    const channel = (value, mask)=>{
        if (mask === 0)
        {
            return 255;
        }
        const shift = Math.clz32(0) - Math.clz32(mask & -mask) - 1;
        const top = mask >>> shift;
        return Math.round(((value & mask) >>> shift) * 255 / top);
    };
    const rows = viewOf(pixels);
    // The top-down packed rows end at the last output byte.
    const bgra = plane.pixels;
    for (let y = 0; y < height; y++)
    {
        const line = y * rowBytes;
        for (let x = 0; x < width; x++)
        {
            const to = (y * width + x) * 4;
            if (bits <= 8)
            {
                const byte = pixels[line + Math.floor(x * bits / 8)];
                const index = byte >> (8 - bits - (x * bits) % 8) & ((1 << bits) - 1);
                const colour = palette[Math.min(index, palette.length - 1)] ?? 0;
                bgra[to] = colour;
                bgra[to + 1] = colour >>> 8;
                bgra[to + 2] = colour >>> 16;
                bgra[to + 3] = 255;
            }
            else if (bits === 24)
            {
                const p = line + x * 3;
                bgra[to] = pixels[p];
                bgra[to + 1] = pixels[p + 1];
                bgra[to + 2] = pixels[p + 2];
                bgra[to + 3] = 255;
            }
            else
            {
                const value = bits === 16 ? rows.getUint16(line + x * 2, true)
                    : rows.getUint32(line + x * 4, true);
                bgra[to] = channel(value, masks[2]);
                bgra[to + 1] = channel(value, masks[1]);
                bgra[to + 2] = channel(value, masks[0]);
                bgra[to + 3] = channel(value, masks[3]);
            }
        }
    }
    const format = bits <= 8 ? FMT.P8 : bits === 24 ? FMT.R8G8B8
        : bits === 16 ? (masks[1] === 0x7e0 ? FMT.R5G6B5 : FMT.X1R5G5B5)
            : masks[3] ? FMT.A8R8G8B8 : FMT.X8R8G8B8;
    return { fileFormat: IFF.BMP, width, height, format, mipLevels: 1,
        levels: [{ width, height, format: FMT.A8R8G8B8, data: bgra }] };
}
