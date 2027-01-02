/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * WIC's decoders: a container's bytes as the frames its decoder hands out,
 * each in the pixel format Windows' decoder gives it, through the readers
 * D3DX and the media layer already have.
 *
 * - BMP: 1, 2, 4 and 8 bits as indexed with the colour table, 16 bits as
 *   555 or 565, 24 as BGR, 32 as BGR or (with an alpha mask) BGRA, RLE as
 *   32bppBGR, other bit fields as BGRA. The resolution is the header's
 *   pixels a metre, 96 dpi when either is zero (Wine's bmpformat test).
 * - PNG: grey and indexed at their own depth, colour as 24bppBGR or
 *   48bppRGB, alpha as 32bppBGRA or 64bppRGBA, a tRNS chunk on grey or
 *   colour as 32bppBGRA; pHYs in metres gives the resolution.
 * - ICO: every image as 32bppBGRA, its AND mask made alpha unless its own
 *   32-bit image carries one.
 * - GIF: every image as 8bppIndexed at its own size, its colour table (the
 *   transparent index alpha 0); the screen's pixel aspect in the resolution.
 * - JPEG: grey as 8bppGray, four components as 32bppCMYK, the rest as 24bppBGR.
 * - TIFF: the first image as 32bppBGRA (the media layer's reader), which is
 *   not the native format Windows gives most TIFFs; a limit in the docs.
 */

import { writeRange } from '../../../system/port.js';
import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { encodedImage, ImageBytes, pixelBytes, PixelPlane }
    from '../../media/internal/encoded-image.js';
import { bitmapPixels } from '../d3dx9/images.js';
import { readPng, readPngPixels } from '../../media/internal/png.js';
import { decodeGifIndexed, isGif } from '../../media/internal/gif.js';
import { isTiff, tiffImages, tiffRow, tiffSamples, tiffTexels }
    from '../../media/internal/tiff.js';
import { decodeJpeg } from '../../media/internal/jpeg.js';
import { GUID } from './layout.js';
import { formatOf, rowByte, rowBytes } from './formats.js';

/** WINCODEC_ERR_* and the HRESULTs the decoders answer with. */
export const WINCODEC = Object.freeze({
    WRONGSTATE: 0x88982f04 | 0,
    VALUEOUTOFRANGE: 0x88982f05 | 0,
    UNKNOWNIMAGEFORMAT: 0x88982f07 | 0,
    NOTINITIALIZED: 0x88982f0c | 0,
    ALREADYLOCKED: 0x88982f0d | 0,
    CODECNOTHUMBNAIL: 0x88982f44 | 0,
    PALETTEUNAVAILABLE: 0x88982f45 | 0,
    CODECTOOMANYSCANLINES: 0x88982f46 | 0,
    SOURCERECTDOESNOTMATCHDIMENSIONS: 0x88982f49 | 0,
    COMPONENTNOTFOUND: 0x88982f50 | 0,
    BADIMAGE: 0x88982f60 | 0,
    BADHEADER: 0x88982f61 | 0,
    FRAMEMISSING: 0x88982f62 | 0,
    STREAMREAD: 0x88982f72 | 0,
    UNSUPPORTEDPIXELFORMAT: 0x88982f80 | 0,
    UNSUPPORTEDOPERATION: 0x88982f81 | 0,
    INSUFFICIENTBUFFER: 0x88982f8c | 0,
    PROPERTYUNEXPECTEDTYPE: 0x88982f8e | 0,
    UNEXPECTEDSIZE: 0x88982f8f | 0,
});

/** A container a decoder here cannot read, with the HRESULT it answers. */
export class CodecError extends Error {
    /** @param {number} hr @param {string} message */
    constructor(hr, message){
        super(message);
        this.hr = hr;
    }
}

/**
 * @typedef {{width: number, height: number, dpiX: number, dpiY: number,
 *     format: import('./formats.js').PixelFormat, pixels: Uint8Array,
 *     storage?: {hold: () => void, drop: () => void, readonly bytes: number},
 *     palette: number[] | null}} DecodedFrame
 * Pixels are packed top-down by rowBytes(format, width). Palette entries are 0xAARRGGBB.
 */

/**
 * @typedef {Object} DecodedImage
 * @property {ImageBytes} [storage]
 * @property {DecodedFrame[]} frames
 * @property {number[] | null} palette  the container's own (a GIF's global table)
 * @property {string | null} [unread]  why a file's later images are not among the frames
 */

/**
 * A container a decoder is made for: its name in wincodec.h, its decoder's
 * CLSID, the file's first bytes that pick it (WICBitmapPattern: pattern and
 * mask) and what its decoder info reports.
 *
 * @typedef {Object} Container
 * @property {string} name
 * @property {string} guid
 * @property {string} decoder
 * @property {string} encoder
 * @property {string} friendly
 * @property {string} mime
 * @property {string} extensions
 * @property {number[][]} patterns
 * @property {boolean} multiframe
 * @property {boolean} animation
 * @property {boolean} lossless
 * @property {((bytes: Uint8Array, storage?: ImageBytes) => DecodedImage) | null} decode
 * @property {boolean} [keeps]  whether a decoder asked what it can do of a file has it from then
 *     on; and such a one has no frames before, where the others are in the wrong state
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * Whether a PNG has a chunk of a type, walking the chunks from the header on.
 *
 * @param {Uint8Array} bytes @param {string} type
 */
function hasChunk(bytes, type){
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let at = 8; at + 8 <= bytes.length;)
    {
        if (String.fromCharCode(...bytes.subarray(at + 4, at + 8)) === type)
        {
            return true;
        }
        at += 12 + view.getUint32(at, false);
    }
    return false;
}

/** The bit depths PNG allows each colour type. */
const PNG_DEPTHS = new Map([[0, [1, 2, 4, 8, 16]], [2, [8, 16]], [3, [1, 2, 4, 8]],
    [4, [8, 16]], [6, [8, 16]]]);

/** @param {string} name */
const pixelFormat = name=>/** @type {import('./formats.js').PixelFormat} */ (formatOf(
    /** @type {Record<string, string>} */ (GUID)[`PixelFormat${name}`]));

/** @param {number} ppm  pixels a metre */
const dpiOf = ppm=>ppm * 0.0254;

/**
 * A frame of BGRA texels in 32bppBGRA.
 *
 * @param {number} width @param {number} height @param {Uint8Array} bgra
 * @returns {DecodedFrame}
 */
const bgraFrame = (width, height, bgra)=>({ width, height, format: pixelFormat('32bppBGRA'),
    pixels: bgra, palette: null, dpiX: 96, dpiY: 96 });

/**
 * A bit-field pixel's channel, scaled to 8 bits.
 *
 * @param {number} value @param {number} mask
 */
function field(value, mask){
    if (mask === 0)
    {
        return -1;
    }
    let shift = 0;
    while (((mask >>> shift) & 1) === 0)
    {
        shift++;
    }
    const max = mask >>> shift;
    return Math.round(((value & mask) >>> shift) * 255 / max);
}

/**
 * A DIB's pixels as BGRA, alpha 255 unless its own 32-bit masks or
 * `keepAlpha` give one.
 *
 * @param {import('../d3dx9/images.js').BitmapPixels} dib @param {boolean} keepAlpha
 * @param {Uint8Array} out
 * @returns {Uint8Array}
 */
function dibBgra(dib, keepAlpha, out){
    const { width, height, bits, rowBytes: stride, pixels, palette, masks } = dib;
    // Packed input ends at the same byte as the output. Each unread
    // pixel needs at most one byte of indices, so a four-byte write
    // cannot reach its index, even on the last row.
    if (bits <= 8)
    {
        const mask = (1 << bits) - 1;
        let to = 0;
        for (let y = 0; y < height; y++)
        {
            for (let bit = 0; bit < width * bits; bit += bits)
            {
                const packed = pixels[y * stride + (bit >> 3)];
                const index = (packed >> (8 - bits - (bit & 7))) & mask;
                const colour = palette[index] ?? 0xff000000;
                out[to++] = colour;
                out[to++] = colour >>> 8;
                out[to++] = colour >>> 16;
                out[to++] = colour >>> 24;
            }
        }
        return out;
    }
    const size = bits / 8;
    for (let y = 0; y < height; y++)
    {
        for (let x = 0; x < width; x++)
        {
            const at = y * stride + x * size;
            let value = 0;
            for (let i = 0; i < size; i++)
            {
                value |= pixels[at + i] << (8 * i);
            }
            value >>>= 0;
            const to = (y * width + x) * 4;
            if (bits === 24)
            {
                out[to] = value;
                out[to + 1] = value >> 8;
                out[to + 2] = value >> 16;
                out[to + 3] = 255;
                continue;
            }
            const alpha = field(value, masks[3]);
            out[to] = field(value, masks[2]);
            out[to + 1] = field(value, masks[1]);
            out[to + 2] = field(value, masks[0]);
            out[to + 3] = keepAlpha && alpha >= 0 ? alpha : 255;
        }
    }
    return out;
}

/** @param {number[]} masks @param {number[]} want */
const masksAre = (masks, want)=>masks.every((m, i)=>(m >>> 0) === (want[i] ?? 0) >>> 0);

/** @param {unknown} e */
function imageError(e){
    return roomDenied(e) || e instanceof CodecError ? e
        : new CodecError(WINCODEC.BADIMAGE, /** @type {Error} */ (e).message);
}

/** @param {number} bits @param {number} compression @param {number[]} masks */
function nativeBmp(bits, compression, masks){
    if (compression === 1 || compression === 2)
    {
        return null;
    }
    if (bits <= 8)
    {
        return `${bits}bppIndexed`;
    }
    if (bits === 24)
    {
        return '24bppBGR';
    }
    if (bits === 16 && masksAre(masks, [0x7c00, 0x3e0, 0x1f]))
    {
        return '16bppBGR555';
    }
    if (bits === 16 && masksAre(masks, [0xf800, 0x7e0, 0x1f]))
    {
        return '16bppBGR565';
    }
    if (bits === 32 && masksAre(masks, [0xff0000, 0xff00, 0xff]))
    {
        return '32bppBGR';
    }
    return bits === 32 && masksAre(masks, [0xff0000, 0xff00, 0xff, 0xff000000])
        ? '32bppBGRA' : null;
}

/** @param {Uint8Array} bytes @param {ImageBytes} [storage] @returns {DecodedImage} */
function decodeBmp(bytes, storage){
    const plane = new PixelPlane(storage);
    let dib;
    try
    {
        dib = bitmapPixels(bytes, {
            allocate: (n, w, h, bits, compression, masks)=>plane.input(n,
                nativeBmp(bits, compression, masks) ? n : w * h * 4),
        });
    }
    catch (e){
        throw imageError(e);
    }
    const [xppm, yppm] = dib.pixelsPerMetre;
    const dpiX = xppm > 0 && yppm > 0 ? dpiOf(xppm) : 96;
    const dpiY = xppm > 0 && yppm > 0 ? dpiOf(yppm) : 96;
    const { width, height, bits, compression, masks } = dib;
    const native = nativeBmp(bits, compression, masks);
    const pixels = native ? dib.pixels : unused(dibBgra(dib, false, plane.pixels));
    const palette = bits <= 8 ? dib.palette.slice(0, 1 << bits) : null;
    return { frames: [{ width, height, format: pixelFormat(native ?? '32bppBGR'),
        pixels, palette, dpiX, dpiY }], palette: null };
}

/** BGRA texels as 32bppBGR's, the fourth byte 0. @param {Uint8Array} bgra */
function unused(bgra){
    for (let i = 3; i < bgra.length; i += 4)
    {
        bgra[i] = 0;
    }
    return bgra;
}

/** Exchange red and blue in an owned RGB or RGBA image.
 * @param {Uint8Array} pixels @param {number} stride
 */
function swapRedBlue(pixels, stride){
    for (let i = 0; i < pixels.length; i += stride)
    {
        const red = pixels[i];
        pixels[i] = pixels[i + 2];
        pixels[i + 2] = red;
    }
    return pixels;
}

/** @param {Uint8Array} bytes @param {ImageBytes} [storage] @returns {DecodedImage} */
function decodePng(bytes, storage){
    if (bytes.length >= 26 && !PNG_DEPTHS.get(bytes[25])?.includes(bytes[24]))
    {
        throw new CodecError(WINCODEC.UNKNOWNIMAGEFORMAT,
            `a PNG of colour type ${bytes[25]} at ${bytes[24]} bits`);
    }
    if (bytes[25] === 3 && !hasChunk(bytes, 'PLTE'))
    {
        throw new CodecError(WINCODEC.UNKNOWNIMAGEFORMAT, 'an indexed PNG with no palette');
    }
    const plane = new PixelPlane(storage);
    let png;
    try
    {
        png = readPngPixels(bytes, (n, w, h, type, bits, key)=>{
            const expand = type === 4 || (type === 0 && bits === 16 && (key?.length ?? 0) >= 2);
            return plane.input(n, expand ? w * h * 4 * (bits / 8) : n);
        });
    }
    catch (e){
        throw imageError(e);
    }
    const { width, height, depth, colour, pixels, transparency } = png;
    const dpi = png.pixelsPerMetre
        ? [dpiOf(png.pixelsPerMetre[0]), dpiOf(png.pixelsPerMetre[1])] : [96, 96];
    /** @param {string} name @param {Uint8Array} data @param {number[] | null} palette */
    const frame = (name, data, palette)=>({ frames: [{ width, height, format: pixelFormat(name),
        pixels: data, palette, dpiX: dpi[0], dpiY: dpi[1] }], palette: null });
    /** Big-endian 16-bit samples as WIC's little-endian ones. */
    const swapped = ()=>{
        for (let i = 0; i < pixels.length; i += 2)
        {
            const high = pixels[i];
            pixels[i] = pixels[i + 1];
            pixels[i + 1] = high;
        }
        return pixels;
    };
    if (colour === 3)
    {
        const table = /** @type {Uint8Array} */ (png.palette);
        const palette = Array.from({ length: table.length / 3 }, (_, i)=>
            (((transparency?.[i] ?? 255) << 24) | table[i * 3] << 16 | table[i * 3 + 1] << 8
                | table[i * 3 + 2]) >>> 0);
        return frame(`${depth}bppIndexed`, pixels, palette);
    }
    if (colour === 0 && transparency && transparency.length >= 2)
    {
        // Grey with a transparent level: indexed by its own depth, a grey
        // palette whose transparent entry has alpha 0; at 16 bits, RGBA.
        const level = transparency[0] << 8 | transparency[1];
        if (depth === 16)
        {
            const out = plane.pixels;
            for (let i = 0; i < width * height; i++)
            {
                const value = pixels[i * 2] << 8 | pixels[i * 2 + 1];
                for (let c = 0; c < 3; c++)
                {
                    out[i * 8 + c * 2] = value;
                    out[i * 8 + c * 2 + 1] = value >> 8;
                }
                const alpha = value === level ? 0 : 0xff;
                out[i * 8 + 6] = alpha;
                out[i * 8 + 7] = alpha;
            }
            return frame('64bppRGBA', out, null);
        }
        const levels = 1 << depth;
        const palette = Array.from({ length: levels }, (_, i)=>{
            const v = Math.round(i * 255 / (levels - 1));
            return ((i === level ? 0 : 0xff000000) | v * 0x010101) >>> 0;
        });
        return frame(`${depth}bppIndexed`, pixels, palette);
    }
    if (colour === 0)
    {
        if (depth === 16)
        {
            return frame('16bppGray', swapped(), null);
        }
        return frame(depth === 1 ? 'BlackWhite' : `${depth}bppGray`, pixels, null);
    }
    if (depth === 16)
    {
        if (colour === 2)
        {
            return frame('48bppRGB', swapped(), null);
        }
        if (colour === 6)
        {
            return frame('64bppRGBA', swapped(), null);
        }
    }
    if (colour === 2)
    {
        return frame('24bppBGR', swapRedBlue(pixels, 3), null);
    }
    if (colour === 6)
    {
        return frame('32bppBGRA', swapRedBlue(pixels, 4), null);
    }
    // Grey and alpha expand from two channels into four. Convert 16-bit
    // samples from big endian while writing the destination.
    const size = depth / 8;
    const out = plane.pixels;
    for (let i = 0; i < width * height; i++)
    {
        const at = i * 2 * size;
        const grey = size === 1 ? pixels[at] : pixels[at] << 8 | pixels[at + 1];
        const alpha = size === 1 ? pixels[at + 1] : pixels[at + 2] << 8 | pixels[at + 3];
        for (let j = 0; j < size; j++)
        {
            const to = i * 4 * size + j;
            out[to] = out[to + size] = out[to + 2 * size] = grey >> (j * 8);
            out[to + 3 * size] = alpha >> (j * 8);
        }
    }
    return frame(depth === 8 ? '32bppBGRA' : '64bppRGBA', out, null);
}

/**
 * A decoder can outlive any one of its frames. Keep the small, validated
 * payload and share one expansion across all live handles to the same image.
 * Asking only for size or palette does not expand pixels.
 *
 * @param {Omit<DecodedFrame, 'pixels'>} info
 * @param {{size: number, load: (into?: Uint8Array) => Uint8Array}} packed
 * @param {ImageBytes} [owner]
 * @returns {DecodedFrame}
 */
function compactFrame(info, packed, owner){
    /** @type {ByteRange | undefined} */
    let expansion;
    let users = 0;
    /** @type {Uint8Array | null} */
    let pixels = null;
    const storage = {
        hold: ()=>{ users++; },
        drop: ()=>{
            if (--users === 0)
            {
                pixels = null;
                expansion?.dispose();
                expansion = undefined;
            }
        },
        get bytes(){
            return packed.size + (pixels?.byteLength ?? 0);
        },
    };
    return {
        ...info, storage,
        get pixels(){
            if (!users)
            {
                if (owner?.run)
                {
                    throw new Error('a compact frame needs a live reader');
                }
                return packed.load();
            }
            if (!pixels && owner?.run)
            {
                expansion ??= new ByteRange(owner.run);
                expansion.reserve(rowBytes(info.format, info.width) * info.height);
            }
            return pixels ??= packed.load(expansion?.bytes);
        },
    };
}

/**
 * @param {Uint8Array} data @param {number} height
 */
function packedIcon(data, height){
    return { size: data.length, load: (/** @type {Uint8Array | undefined} */ into)=>
        iconImage(data, height, into).pixels };
}

/** @param {Uint8Array} bytes @param {ImageBytes} [storage] @returns {DecodedImage} */
function decodeIco(bytes, storage){
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // The header's reserved word and type are not looked at (Wine's icoformat
    // test); a header cut short is a stream that ran out.
    if (bytes.length < 6)
    {
        throw new CodecError(WINCODEC.STREAMREAD, 'an icon cut short of its header');
    }
    const count = view.getUint16(4, true);
    /** @type {DecodedFrame[]} */
    const frames = [];
    /** @type {Uint8Array | undefined} */
    let encoded;
    for (let i = 0; i < count; i++)
    {
        const entry = 6 + i * 16;
        if (entry + 16 > bytes.length)
        {
            throw new CodecError(WINCODEC.BADIMAGE, 'an icon cut short of its directory');
        }
        const size = view.getUint32(entry + 8, true);
        const offset = view.getUint32(entry + 12, true);
        if (offset + size > bytes.length)
        {
            throw new CodecError(WINCODEC.BADIMAGE, 'an icon image past the end of its file');
        }
        const image = bytes.subarray(offset, offset + size);
        const height = bytes[entry + 1] || 256;
        // Validate every directory entry now, preserving Initialize errors.
        const mark = storage?.head ?? -1;
        const frame = iconImage(image, height, storage);
        if (count > 1 && frame.pixels.length >= 1024 && size * 2 <= frame.pixels.length)
        {
            const { width, height: rows, format, palette, dpiX, dpiY } = frame;
            const info = { width, height: rows, format, palette, dpiX, dpiY };
            storage?.rewind(mark);
            encoded = encodedImage(image, encoded, storage);
            frames.push(compactFrame(info, packedIcon(encoded, height), storage));
        }
        else
        {
            frames.push(frame);
        }
    }
    return { frames, palette: null };
}

/**
 * One image of an icon: a PNG, or a DIB whose header counts its AND mask's
 * rows too.
 *
 * @param {Uint8Array} image @param {number} height  the directory's, for a header with none
 * @param {import('../../media/internal/encoded-image.js').PixelTarget} [target]
 * @returns {DecodedFrame}
 */
function iconImage(image, height, target){
    if (PNG_SIGNATURE.every((b, i)=>image[i] === b))
    {
        const decoded = readPng(image, target);
        return bgraFrame(decoded.width, decoded.height, decoded.bgra);
    }
    if (image.length < 40)
    {
        throw new CodecError(WINCODEC.BADIMAGE, 'an icon image cut short');
    }
    const declared = new DataView(image.buffer, image.byteOffset, image.byteLength);
    const rows = Math.abs(declared.getInt32(8, true)) >> 1 || height;
    const plane = new PixelPlane(target);
    let dib;
    try
    {
        dib = bitmapPixels(image, { dib: true, height: rows,
            allocate: (n, w, h)=>plane.input(n, w * h * 4) });
    }
    catch (e){
        throw imageError(e);
    }
    const bits = dib.bits;
    // A 32-bit ICO already has BGRA bytes irrespective of its declared masks.
    const bgra = bits === 32 ? dib.pixels : dibBgra(dib, true, plane.pixels);
    const ownAlpha = bits === 32 && bgra.some((v, i)=>(i & 3) === 3 && v !== 0);
    if (!ownAlpha)
    {
        // The AND mask follows, one bit a pixel, bottom-up, rows of whole dwords.
        const stride = Math.ceil(dib.width / 32) * 4;
        for (let row = 0; row < dib.height; row++)
        {
            const y = dib.height - 1 - row;
            for (let x = 0; x < dib.width; x++)
            {
                const byte = image[dib.end + row * stride + (x >> 3)] ?? 0;
                bgra[(y * dib.width + x) * 4 + 3] = (byte >> (7 - (x & 7))) & 1 ? 0 : 255;
            }
        }
    }
    return bgraFrame(dib.width, dib.height, bgra);
}

/** @param {Uint8Array} bytes @param {ImageBytes} [storage] @returns {DecodedImage} */
function decodeGif(bytes, storage){
    let gif;
    try
    {
        gif = decodeGifIndexed(bytes, false, true, storage);
    }
    catch (e){
        throw imageError(e);
    }
    /** @param {Uint8Array} table @param {number} transparent */
    const coloursOf = (table, transparent)=>Array.from({ length: table.length / 3 }, (_, i)=>
        ((i === transparent ? 0 : 0xff000000) | table[i * 3] << 16 | table[i * 3 + 1] << 8
            | table[i * 3 + 2]) >>> 0);
    // A pixel (aspect + 15) / 64 as wide as it is high is fewer of them an inch.
    const dpiX = gif.aspect ? 96 * 64 / (gif.aspect + 15) : 96;
    // The decoder uses the screen table with the first frame's transparency.
    // WIC and GDI+ replace whole tables on edit.
    const screen = gif.global ?? gif.fallback;
    const transparent = gif.frames[0].transparent;
    const palette = coloursOf(screen, transparent);
    const frames = gif.frames.map(f=>{
        const colours = f.table === screen && f.transparent === transparent
            ? palette : coloursOf(f.table, f.transparent);
        const info = { width: f.width, height: f.height, format: pixelFormat('8bppIndexed'),
            palette: colours, dpiX, dpiY: 96 };
        return f.packed ? compactFrame(info, f.packed, storage)
            : { ...info, pixels: f.indices };
    });
    return { frames, palette };
}

/** @param {Uint8Array} bytes @param {ImageBytes} [storage] @returns {DecodedImage} */
function decodeJpegContainer(bytes, storage){
    const plane = new PixelPlane(storage);
    let image;
    try
    {
        image = decodeJpeg(bytes, (n, count)=>plane.input(n, count === 2 ? n / 2 * 3 : n));
    }
    catch (e){
        throw imageError(e);
    }
    // The decoder owns the interleaved samples. Only two-component images
    // expand: their first component becomes all three BGR channels.
    const { width, height, samples, components, adobe, transform } = image;
    const pixels = plane.pixels;
    const format = components === 1 ? '8bppGray' : components === 4 ? '32bppCMYK' : '24bppBGR';
    if (components === 2)
    {
        for (let i = 0; i < width * height; i++)
        {
            pixels[i * 3] = pixels[i * 3 + 1] = pixels[i * 3 + 2] = samples[i * 2];
        }
    }
    else if (components > 2)
    {
        const cmyk = components === 4;
        const ycc = cmyk ? transform === 2 : !adobe || transform === 1;
        const clamp = (/** @type {number} */ v)=>Math.max(0, Math.min(255, Math.round(v)));
        for (let i = 0; i < pixels.length; i += components)
        {
            let r = pixels[i];
            let g = pixels[i + 1];
            let b = pixels[i + 2];
            if (ycc)
            {
                const y = r;
                const cb = g - 128;
                const cr = b - 128;
                r = clamp(y + 1.402 * cr);
                g = clamp(y - 0.344136 * cb - 0.714136 * cr);
                b = clamp(y + 1.772 * cb);
            }
            if (cmyk)
            {
                // In YCCK the converted channels already name the inks.
                // Adobe stores the other CMYK components inverted.
                pixels[i] = ycc ? r : 255 - r;
                pixels[i + 1] = ycc ? g : 255 - g;
                pixels[i + 2] = ycc ? b : 255 - b;
                pixels[i + 3] = 255 - pixels[i + 3];
            }
            else
            {
                pixels[i] = b;
                pixels[i + 1] = g;
                pixels[i + 2] = r;
            }
        }
    }
    return { frames: [{ width, height, format: pixelFormat(format), pixels,
        palette: null, dpiX: 96, dpiY: 96 }], palette: null };
}

/**
 * The format WIC gives a TIFF's samples as they are, or null for those it widens: a colour of
 * fewer than eight bits, and grey with alpha.
 *
 * @param {import('../../media/internal/tiff.js').TiffImage} image
 */
function nativeTiff({ photometric, samples, depth, associated }){
    const colours = photometric === 2 && samples <= 4 || photometric === 5 && samples === 4;
    if (!colours && samples > 1)
    {
        return null;
    }
    const p = associated ? 'P' : '';
    const names = photometric === 3 ? { 1: '1bppIndexed', 2: '2bppIndexed', 4: '4bppIndexed',
        8: '8bppIndexed' }
        : photometric === 5 ? { 8: '32bppCMYK', 16: '64bppCMYK' }
            : photometric !== 2 ? { 1: 'BlackWhite', 2: '2bppGray', 4: '4bppGray', 8: '8bppGray',
                16: '16bppGray', 32: '32bppGrayFloat' }
                : samples === 3 ? { 8: '24bppBGR', 16: '48bppRGB', 32: '96bppRGBFloat' }
                    : { 8: `32bpp${p}BGRA`, 16: `64bpp${p}RGBA`, 32: `128bpp${p}RGBAFloat` };
    return /** @type {Record<number, string>} */ (names)[depth] ?? null;
}

/**
 * An image of a TIFF's as a frame.
 *
 * @param {Uint8Array} bytes @param {import('../../media/internal/tiff.js').TiffImage} image
 * @param {ImageBytes} [storage] @returns {DecodedFrame}
 */
function tiffFrame(bytes, image, storage){
    const { width, height, photometric, samples, depth, map, dpi } = image;
    const native = nativeTiff(image);
    const info = { width, height, palette: null, dpiX: dpi[0], dpiY: dpi[1] };
    if (native)
    {
        const pixels = pixelBytes(tiffRow(image) * height, storage);
        tiffSamples(bytes, image, pixels);
        if (photometric === 2 && depth === 8)
        {
            swapRedBlue(pixels, samples);
        }
        else if (photometric === 0 && depth <= 16)
        {
            for (let at = 0; at < pixels.length; at++)
            {
                pixels[at] = ~pixels[at];
            }
        }
        const colours = 1 << depth;
        return { ...info, format: pixelFormat(native), pixels,
            palette: photometric === 3 && map ? Array.from({ length: colours }, (_, i)=>
                (0xff000000 | map[i] >> 8 << 16 | map[colours + i] >> 8 << 8
                    | map[2 * colours + i] >> 8) >>> 0) : null };
    }
    const bgra = swapRedBlue(tiffTexels(bytes, image, storage).rgba, 4);
    if (photometric === 3 || photometric === 2 && !image.alpha)
    {
        for (let at = 0; at < width * height; at++)
        {
            bgra.copyWithin(at * 3, at * 4, at * 4 + 3);
        }
        return { ...info, format: pixelFormat('24bppBGR'),
            pixels: bgra.subarray(0, width * height * 3) };
    }
    return { ...info, pixels: bgra,
        format: pixelFormat(image.associated ? '32bppPBGRA' : '32bppBGRA') };
}

/** @param {Uint8Array} bytes @param {ImageBytes} [storage] @returns {DecodedImage} */
function decodeTiffContainer(bytes, storage){
    try
    {
        const { images, unread } = tiffImages(bytes);
        return { frames: images.map(image=>tiffFrame(bytes, image, storage)), palette: null,
            unread };
    }
    catch (e){
        throw imageError(e);
    }
}

/** @param {string} text */
const ascii = text=>Array.from(text, c=>c.charCodeAt(0));

/** @type {Container[]} */
export const CONTAINERS = [
    { name: 'Bmp', friendly: 'BMP Decoder', mime: 'image/bmp', extensions: '.bmp,.dib,.rle',
        patterns: [ascii('BM')], multiframe: false, animation: false, lossless: true,
        decode: decodeBmp },
    { name: 'Png', friendly: 'PNG Decoder', mime: 'image/png', extensions: '.png',
        patterns: [PNG_SIGNATURE], multiframe: false, animation: false, lossless: true,
        decode: decodePng },
    { name: 'Ico', friendly: 'ICO Decoder', mime: 'image/ico,image/x-icon',
        extensions: '.ico,.icon', patterns: [[0, 0, 1, 0]], multiframe: true, animation: false,
        lossless: true, decode: decodeIco },
    { name: 'Jpeg', friendly: 'JPEG Decoder', mime: 'image/jpeg,image/jpe,image/jpg',
        extensions: '.jpeg,.jpe,.jpg,.jfif,.exif', patterns: [[0xff, 0xd8, 0xff]],
        multiframe: false, animation: false, lossless: false, decode: decodeJpegContainer },
    { name: 'Gif', friendly: 'GIF Decoder', mime: 'image/gif', extensions: '.gif',
        patterns: [ascii('GIF87a'), ascii('GIF89a')], multiframe: true, animation: true,
        lossless: false, decode: decodeGif },
    { name: 'Tiff', friendly: 'TIFF Decoder', mime: 'image/tiff,image/tif',
        extensions: '.tiff,.tif', patterns: [[0x49, 0x49, 0x2a, 0], [0x4d, 0x4d, 0, 0x2a]],
        multiframe: true, animation: false, lossless: true, decode: decodeTiffContainer,
        keeps: true },
    { name: 'Dds', friendly: 'DDS Decoder', mime: 'image/vnd.ms-dds', extensions: '.dds',
        patterns: [ascii('DDS ')], multiframe: true, animation: false, lossless: false,
        decode: null },
    { name: 'Wmp', friendly: 'WMPhoto Decoder', mime: 'image/vnd.ms-photo',
        extensions: '.wdp,.jxr', patterns: [[0x49, 0x49, 0xbc, 0x01]], multiframe: false,
        animation: false, lossless: true, decode: null },
].map(c=>Object.freeze({ ...c,
    guid: /** @type {Record<string, string>} */ (GUID)[`ContainerFormat${c.name}`],
    decoder: /** @type {Record<string, string>} */ (GUID)[`CLSID_${c.name}Decoder`],
    encoder: /** @type {Record<string, string>} */ (GUID)[`CLSID_${c.name}Encoder`] }));

/**
 * Decode while the input is borrowed. All planes and encoded payloads
 * belong to this decoder, including any made before a later frame fails.
 * @param {Container} container @param {Uint8Array} bytes
 * @param {import('../../../system/byte-range.js').ByteRun} [run]
 * @param {boolean} [probe] @returns {DecodedImage}
 */
export function decodeContainer(container, bytes, run, probe = false){
    if (!container.decode)
    {
        throw new CodecError(WINCODEC.COMPONENTNOTFOUND, 'no decoder');
    }
    if (!run && !probe)
    {
        return container.decode(bytes);
    }
    const storage = new ImageBytes(run, probe);
    try
    {
        const image = container.decode(bytes, storage);
        image.storage = storage;
        return image;
    }
    catch (e){
        storage.release();
        throw e;
    }
}

/**
 * The container whose patterns a file's first bytes match, or null.
 *
 * @param {Uint8Array} bytes
 * @returns {Container | null}
 */
export function sniff(bytes){
    if (isGif(bytes))
    {
        return /** @type {Container} */ (CONTAINERS.find(c=>c.name === 'Gif'));
    }
    if (isTiff(bytes))
    {
        return /** @type {Container} */ (CONTAINERS.find(c=>c.name === 'Tiff'));
    }
    return CONTAINERS.find(c=>c.patterns.some(p=>p.every((b, i)=>bytes[i] === b))) ?? null;
}

/**
 * A sub-byte crop starting partway through the first byte. Keep the high
 * bits of the final byte and clear the unused low bits of the output.
 *
 * @param {import('./formats.js').PixelRow} input @param {number} shift @param {number} bits
 * @param {Uint8Array} out
 */
export function shiftRow(input, shift, bits, out){
    for (let i = 0; i < out.length; i++)
    {
        const next = i + 1 < input.byteLength ? rowByte(input, i + 1) : 0;
        out[i] = (rowByte(input, i) << shift) | (next >>> (8 - shift));
    }
    if (bits & 7)
    {
        out[out.length - 1] &= 0xff << (8 - (bits & 7));
    }
}

/**
 * A rectangle of a frame's rows, packed: each row of `width` pixels from
 * column `x`, shifted where a pixel is less than a byte.
 *
 * @param {Uint8Array} pixels @param {number} stride @param {number} bpp
 * @param {{ x: number, y: number, width: number, height: number }} rect
 * @returns {Uint8Array}
 */
export function cropRows(pixels, stride, bpp, rect){
    const length = Math.ceil(rect.width * bpp / 8);
    const out = new Uint8Array(length * rect.height);
    if (rect.x === 0 && stride === length)
    {
        const start = rect.y * stride;
        writeRange(out, 0, pixels.subarray(start, start + out.length));
        return out;
    }
    for (let row = 0; row < rect.height; row++)
    {
        const from = (rect.y + row) * stride;
        const bit = rect.x * bpp;
        if ((bit & 7) === 0)
        {
            const at = from + Math.floor(bit / 8);
            writeRange(out, row * length, pixels.subarray(at, at + length));
            continue;
        }
        const start = from + Math.floor(bit / 8);
        const size = Math.ceil(((bit & 7) + rect.width * bpp) / 8);
        shiftRow(pixels.subarray(start, start + size), bit & 7, rect.width * bpp,
            out.subarray(row * length, (row + 1) * length));
    }
    return out;
}
