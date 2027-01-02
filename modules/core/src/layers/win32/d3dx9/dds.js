/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { pixelBytes } from '../../media/internal/encoded-image.js';
import { texelsOf } from '../images-rust/texels.js';
import { FMT, IFF, isCopyable, isIndexed, isSupported, keptAsIs, layoutOf } from './formats.js';
import { ImageError } from './image-error.js';

/**
 * Direct3D 9's DDS files: DDS_HEADER read and written by one table of what each format's
 * DDS_PIXELFORMAT says, and the levels behind it.
 *
 * As D3DX measures a file: the level count is read whatever the flags say, DDSD_DEPTH alone
 * makes a volume, and a file short of any of its levels is no image.
 */

export const DDS_HEADER_BYTES = 128;
/** A palette after the header: 256 PALETTEENTRY (r, g, b, and the alpha in peFlags). */
export const DDS_PALETTE_BYTES = 256 * 4;
const DDS_MAGIC = 0x20534444;
const DDSD = { CAPS: 0x1, HEIGHT: 0x2, WIDTH: 0x4, PIXELFORMAT: 0x1000, MIPMAPCOUNT: 0x20000,
    DEPTH: 0x800000 };
const DDSCAPS = { ALPHA: 0x2, COMPLEX: 0x8, PALETTE: 0x100, TEXTURE: 0x1000, MIPMAP: 0x400000 };
const DDSCAPS2 = { CUBEMAP: 0x200, ALL_FACES: 0xfc00, VOLUME: 0x200000 };
const DDPF = { ALPHAPIXELS: 0x1, ALPHA: 0x2, FOURCC: 0x4, INDEXED: 0x20, RGB: 0x40,
    LUMINANCE: 0x20000, BUMPLUMINANCE: 0x40000, BUMPDUDV: 0x80000 };

/**
 * By D3DFORMAT: the flags, bits a texel, and the red, green, blue and alpha masks. D3DX names
 * the two of ten bits a channel by each other's masks; every other format is its own number
 * in the four-character code.
 *
 * @type {Map<number, number[]>}
 */
const DESCRIBED = new Map([
    [FMT.R8G8B8, [DDPF.RGB, 24, 0xff0000, 0xff00, 0xff, 0]],
    [FMT.A8R8G8B8, [DDPF.RGB, 32, 0xff0000, 0xff00, 0xff, 0xff000000]],
    [FMT.X8R8G8B8, [DDPF.RGB, 32, 0xff0000, 0xff00, 0xff, 0]],
    [FMT.A8B8G8R8, [DDPF.RGB, 32, 0xff, 0xff00, 0xff0000, 0xff000000]],
    [FMT.X8B8G8R8, [DDPF.RGB, 32, 0xff, 0xff00, 0xff0000, 0]],
    [FMT.R5G6B5, [DDPF.RGB, 16, 0xf800, 0x7e0, 0x1f, 0]],
    [FMT.X1R5G5B5, [DDPF.RGB, 16, 0x7c00, 0x3e0, 0x1f, 0]],
    [FMT.A1R5G5B5, [DDPF.RGB, 16, 0x7c00, 0x3e0, 0x1f, 0x8000]],
    [FMT.A4R4G4B4, [DDPF.RGB, 16, 0xf00, 0xf0, 0xf, 0xf000]],
    [FMT.X4R4G4B4, [DDPF.RGB, 16, 0xf00, 0xf0, 0xf, 0]],
    [FMT.R3G3B2, [DDPF.RGB, 8, 0xe0, 0x1c, 0x3, 0]],
    [FMT.A8R3G3B2, [DDPF.RGB, 16, 0xe0, 0x1c, 0x3, 0xff00]],
    [FMT.A2B10G10R10, [DDPF.RGB, 32, 0x3ff00000, 0xffc00, 0x3ff, 0xc0000000]],
    [FMT.A2R10G10B10, [DDPF.RGB, 32, 0x3ff, 0xffc00, 0x3ff00000, 0xc0000000]],
    [FMT.G16R16, [DDPF.RGB, 32, 0xffff, 0xffff0000, 0, 0]],
    [FMT.A8, [DDPF.ALPHA, 8, 0, 0, 0, 0xff]],
    [FMT.L8, [DDPF.LUMINANCE, 8, 0xff, 0, 0, 0]],
    [FMT.L16, [DDPF.LUMINANCE, 16, 0xffff, 0, 0, 0]],
    [FMT.A8L8, [DDPF.LUMINANCE, 16, 0xff, 0, 0, 0xff00]],
    [FMT.A4L4, [DDPF.LUMINANCE, 8, 0xf, 0, 0, 0xf0]],
    [FMT.V8U8, [DDPF.BUMPDUDV, 16, 0xff, 0xff00, 0, 0]],
    [FMT.V16U16, [DDPF.BUMPDUDV, 32, 0xffff, 0xffff0000, 0, 0]],
    [FMT.Q8W8V8U8, [DDPF.BUMPDUDV, 32, 0xff, 0xff00, 0xff0000, 0xff000000]],
    [FMT.A2W10V10U10, [DDPF.BUMPDUDV, 32, 0x3ff00000, 0xffc00, 0x3ff, 0xc0000000]],
    [FMT.L6V5U5, [DDPF.BUMPLUMINANCE, 16, 0x1f, 0x3e0, 0xfc00, 0]],
    [FMT.X8L8V8U8, [DDPF.BUMPLUMINANCE, 32, 0xff, 0xff00, 0xff0000, 0]],
    [FMT.P8, [DDPF.INDEXED, 8, 0, 0, 0, 0]],
    [FMT.A8P8, [DDPF.INDEXED, 16, 0, 0, 0, 0xff00]],
]);

/** The masks each kind's formats are told apart by, beside the alpha's where it is said. */
const COMPARED = new Map([[DDPF.RGB, 3], [DDPF.BUMPDUDV, 3], [DDPF.BUMPLUMINANCE, 3],
    [DDPF.LUMINANCE, 1], [DDPF.ALPHA, 0], [DDPF.INDEXED, 0]]);

/** Whose fourth mask needs no DDPF_ALPHAPIXELS: for Q8W8V8U8 it is no alpha. */
const isFourthPlain = (/** @type {number} */ format)=>format === FMT.Q8W8V8U8
    || format === FMT.A8;

/** Whether the format has an alpha to D3DX's DDS writer. @param {number} format */
const hasAlpha = format=>format !== FMT.Q8W8V8U8 && (DESCRIBED.get(format)?.[5] ?? 0) !== 0;

/**
 * @param {import('../../../system/port.js').GuestFields} view  The DDS file header.
 * @returns {number} the D3DFORMAT, or 0
 */
function ddsFormat(view){
    const at32 = (/** @type {number} */ at)=>view.getUint32(at, true);
    const flags = at32(80);
    if (flags & DDPF.FOURCC)
    {
        // The field also carries a D3DFORMAT number for the formats without a name of four.
        return isCopyable(at32(84)) ? at32(84) : 0;
    }
    for (const [format, [kind, bits, ...masks]] of DESCRIBED)
    {
        const colours = COMPARED.get(kind) ?? 0;
        const alpha = flags & DDPF.ALPHAPIXELS || isFourthPlain(format) ? at32(104) : 0;
        // D3DX takes an A8L8 said to be of eight bits.
        if (flags & kind && (bits === at32(88) || format === FMT.A8L8 && at32(88) === 8)
            && alpha === masks[3]
            && masks.slice(0, colours).every((mask, i)=>mask === at32(92 + i * 4)))
        {
            return format;
        }
    }
    return 0;
}

/**
 * @typedef {Object} DdsImage  What a header says.
 * @property {number} format
 * @property {number} width
 * @property {number} height
 * @property {number} depth  1 for what is no volume, and a volume of one slice.
 * @property {number} mipLevels
 * @property {boolean} cube
 * @property {boolean} volume
 */

/**
 * @param {import('../../../system/port.js').GuestFields} view
 * @returns {DdsImage}
 */
function headerOf(view){
    const [flags, height, width, depth, mipLevels, caps2] = [8, 12, 16, 24, 28, 112].map(at=>
        view.getUint32(at, true));
    const volume = (flags & DDSD.DEPTH) !== 0;
    const cube = !volume && (caps2 & DDSCAPS2.CUBEMAP) !== 0;
    if (cube && (caps2 & DDSCAPS2.ALL_FACES) !== DDSCAPS2.ALL_FACES)
    {
        throw new ImageError('a cube map without all six faces');
    }
    const format = ddsFormat(view);
    if (format === 0)
    {
        const hex = (/** @type {number} */ at)=>`0x${view.getUint32(76 + at, true).toString(16)}`;
        throw new ImageError('a DDS pixel format this loader does not know (flags '
            + `${hex(4)}, FourCC ${hex(8)}, ${view.getUint32(88, true)} bits, masks ${hex(16)} `
            + `${hex(20)} ${hex(24)} ${hex(28)})`);
    }
    return { format, width, height, depth: volume ? depth || 1 : 1,
        mipLevels: mipLevels || 1, cube, volume };
}

/**
 * Where each level of each face lies behind the header, a face's whole chain before the next
 * face's, a volume's slices one after another.
 *
 * @param {DdsImage} dds
 * @returns {{ face: number, level: number, width: number, height: number, depth: number,
 *     at: number, slice: number }[]}
 */
function levelsIn({ format, width, height, depth, mipLevels, cube }){
    const places = [];
    let at = DDS_HEADER_BYTES + (isIndexed(format) ? DDS_PALETTE_BYTES : 0);
    for (let face = 0; face < (cube ? 6 : 1); face++)
    {
        for (let level = 0; level < mipLevels; level++)
        {
            // `>>> level` would take the level modulo 32.
            const [w, h, d] = [width, height, depth].map(side=>
                Math.max(1, Math.floor(side / 2 ** level)));
            const { rowBytes, rows } = layoutOf(format, w, h);
            const slice = rowBytes * rows;
            places.push({ face, level, width: w, height: h, depth: d, at, slice });
            at += slice * d;
        }
    }
    return places;
}

/**
 * A level of indices through the palette, whose fourth byte Direct3D reads as the entry's
 * alpha (IDirect3DDevice9::SetPaletteEntries).
 *
 * @param {Uint8Array} data @param {Uint8Array} entries
 * @param {import('../../media/internal/encoded-image.js').ImageSink | undefined} work
 */
function throughPalette(data, entries, work){
    const out = pixelBytes(data.length * 4, work);
    data.forEach((index, i)=>{
        out[i * 4] = entries[index * 4 + 2];
        out[i * 4 + 1] = entries[index * 4 + 1];
        out[i * 4 + 2] = entries[index * 4];
        out[i * 4 + 3] = entries[index * 4 + 3];
    });
    return out;
}

/** The most levels a file is taken to have: a side of 32 bits has no more. */
const MOST_LEVELS = 32;

/**
 * A DDS can need several independent planes. Only an allocator can supply them.
 * @param {import('../../../system/port.js').GuestFields} view
 * @param {number} available  Length of the complete file, including its header.
 * @param {Uint8Array} [bytes]  Omitted for an information query.
 * @param {import('../../media/internal/encoded-image.js').ImageSink} [work]
 * @returns {import('./formats.js').Image}
 */
export function readDds(view, available, bytes, work){
    if (view.byteLength < DDS_HEADER_BYTES || available < DDS_HEADER_BYTES)
    {
        throw new ImageError('a DDS file shorter than its header');
    }
    const dds = headerOf(view);
    const { format, width, height, depth, mipLevels, volume, cube } = dds;
    if (mipLevels > MOST_LEVELS)
    {
        throw new ImageError(`a DDS file of ${mipLevels} levels`);
    }
    const places = levelsIn(dds);
    const last = places[places.length - 1];
    if (last.at + last.slice * last.depth > available)
    {
        throw new ImageError('a DDS file cut short');
    }
    const image = { fileFormat: IFF.DDS, width, height, format, mipLevels,
        ...(volume ? { depth } : {}) };
    /** @type {import('./formats.js').Level[][]} */
    const faces = Array.from({ length: cube ? 6 : 1 }, ()=>[]);
    if (!bytes)
    {
        return { ...image, levels: [], ...(cube ? { faces } : {}) };
    }
    if (!isSupported(format) && format !== FMT.P8)
    {
        throw new ImageError(`a DDS of format ${format}: not read yet`);
    }
    if (volume)
    {
        // Kept in the file's format for the volume loader, each level's slices consecutive.
        return { ...image, levels: [], volume: places.map(({ width: w, height: h, depth: d, at,
            slice })=>Array.from({ length: d }, (_, z)=>({ width: w, height: h, format,
            data: bytes.subarray(at + z * slice, at + (z + 1) * slice) }))) };
    }
    const entries = bytes.subarray(DDS_HEADER_BYTES, DDS_HEADER_BYTES + DDS_PALETTE_BYTES);
    for (const { face, width: w, height: h, at, slice } of places)
    {
        const data = bytes.subarray(at, at + slice);
        // A level already in the working form is the file's bytes, not a copy.
        faces[face].push(keptAsIs(format) || format === FMT.A8R8G8B8
            ? { width: w, height: h, format, data }
            : { width: w, height: h, format: FMT.A8R8G8B8, data: format === FMT.P8
                ? throughPalette(data, entries, work)
                : texelsOf(work?.run).decode(format, data, w, h, work) });
    }
    return { ...image, levels: faces[0], ...(cube ? { faces } : {}) };
}

/**
 * The header as D3DX writes it: no pitch and no linear size, and a level count only for more
 * than one. A volume of one slice is written as a 2D texture.
 *
 * @param {Uint8Array} out @param {Omit<DdsImage, 'volume'>} dds
 */
export function ddsHeader(out, { format, width, height, depth, mipLevels, cube }){
    out.fill(0, 0, DDS_HEADER_BYTES);
    const view = new DataView(out.buffer, out.byteOffset, DDS_HEADER_BYTES);
    const put = (/** @type {number} */ at, /** @type {number} */ value)=>
        view.setUint32(at, value >>> 0, true);
    const many = mipLevels > 1;
    const volume = depth > 1;
    put(0, DDS_MAGIC);
    put(4, 124);
    put(8, DDSD.CAPS | DDSD.HEIGHT | DDSD.WIDTH | DDSD.PIXELFORMAT
        | (many ? DDSD.MIPMAPCOUNT : 0) | (volume ? DDSD.DEPTH : 0));
    put(12, height);
    put(16, width);
    put(24, volume ? depth : 0);
    put(28, many ? mipLevels : 0);
    put(76, 32);
    const described = DESCRIBED.get(format);
    if (described)
    {
        const [kind, bits, ...masks] = described;
        put(80, kind | (hasAlpha(format) && !isFourthPlain(format) ? DDPF.ALPHAPIXELS : 0));
        put(88, bits);
        masks.forEach((mask, i)=>put(92 + i * 4, mask));
    }
    else
    {
        put(80, DDPF.FOURCC);
        put(84, format);
    }
    put(108, DDSCAPS.TEXTURE | (many ? DDSCAPS.COMPLEX | DDSCAPS.MIPMAP : 0)
        | (cube ? DDSCAPS.COMPLEX : 0) | (hasAlpha(format) ? DDSCAPS.ALPHA : 0)
        | (isIndexed(format) ? DDSCAPS.PALETTE : 0));
    put(112, (cube ? DDSCAPS2.CUBEMAP | DDSCAPS2.ALL_FACES : 0) | (volume ? DDSCAPS2.VOLUME : 0));
}
