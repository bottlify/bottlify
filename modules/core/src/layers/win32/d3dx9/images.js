/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { readDds } from './dds.js';
import { FMT, IFF } from './formats.js';
import { ImageError } from './image-error.js';
import { PngError, isPng, readPng } from '../../media/internal/png.js';
import { decodeJpeg } from '../../media/internal/jpeg.js';
import { roomDenied } from '../../../system/byte-range.js';
import { PixelPlane } from '../../media/internal/encoded-image.js';

/** @typedef {import('../../media/internal/encoded-image.js').PixelTarget} PixelTarget */

/**
 * The image files D3DX's texture loaders read, from the files' own
 * specifications: DDS (`dds.js`), Truevision TGA 2.0, and the Windows bitmap
 * (BITMAPFILEHEADER and BITMAPINFOHEADER, BITMAPCOREHEADER, with BI_BITFIELDS),
 * PNG (`png.js`) and JPEG (the media layer's decoder).
 */

/** @typedef {import('./formats.js').Level} Level */
/** @typedef {import('./formats.js').Image} Image */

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
            ddsSize === undefined ? bytes : undefined);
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
    // The map's size counts into the header's whether the file says it has a map or not.
    const mapSize = mapLength * Math.ceil(mapBits / 8);
    if (![1, 2, 3].includes(base) || mapType > 1 || width === 0 || height === 0
        || 18 + bytes[0] + mapSize > bytes.length
        || (mapType === 1 && (mapSize === 0 || ![15, 16, 24, 32].includes(mapBits)))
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
    const map = bytes.subarray(mapAt, mapAt + mapSize);
    // A picture of colours stays in the file's own bits; indices become the colours they name.
    const native = base !== 1;
    const size = Math.ceil(depth / 8);
    const step = native ? size : 4;
    const data = new PixelPlane(target).input(width * height * step);
    const layout = { width, height, size, packed: (type & 8) !== 0 };
    tgaTexels(bytes, mapAt + (mapType ? mapSize : 0), layout, (i, at)=>{
        const fx = i % width;
        const fy = Math.floor(i / width);
        const x = (descriptor & 0x10) !== 0 ? width - 1 - fx : fx;
        const y = (descriptor & 0x20) !== 0 ? fy : height - 1 - fy;
        const to = (y * width + x) * step;
        if (native)
        {
            for (let k = 0; k < size; k++)
            {
                data[to + k] = bytes[at + k];
            }
            return;
        }
        const entry = (bytes[at] - mapFirst) * mapEntry;
        if (entry < 0 || entry + mapEntry > map.length)
        {
            // An index past either end of the map is white.
            data.fill(255, to, to + 4);
            return;
        }
        mapColour(map, entry, mapBits, data, to);
    });
    image.levels = [{ width, height, format: native ? format : FMT.A8R8G8B8, data }];
    return image;
}

/**
 * An entry of a TGA's colour map in the working form: five bits are eight with their own highest
 * below them.
 *
 * @param {Uint8Array} map @param {number} at @param {number} bits
 * @param {Uint8Array} out @param {number} to
 */
function mapColour(map, at, bits, out, to){
    if (bits <= 16)
    {
        const value = map[at] | map[at + 1] << 8;
        for (let k = 0; k < 3; k++)
        {
            const five = value >> k * 5 & 31;
            out[to + k] = five << 3 | five >> 2;
        }
        out[to + 3] = bits === 16 && !(value & 0x8000) ? 0 : 255;
        return;
    }
    out[to] = map[at];
    out[to + 1] = map[at + 1];
    out[to + 2] = map[at + 2];
    out[to + 3] = bits === 32 ? map[at + 3] : 255;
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
