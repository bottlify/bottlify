/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GDI+'s codecs as a program lists them (ImageCodecInfo), the raw format
 * each image reports, and which of them can be written.
 *
 * Decoding and the files written are Windows' imaging component's
 * (`windowscodecs/frames.js`, `encode.js`): a decoder is listed for each
 * container it reads, an encoder only where an image can be written.
 */

/** ImageFormat* GUIDs (gdiplusimaging.h), by name. */
export const IMAGE_FORMAT = Object.freeze({
    Undefined: '{B96B3CA9-0728-11D3-9D7B-0000F81EF32E}',
    MemoryBMP: '{B96B3CAA-0728-11D3-9D7B-0000F81EF32E}',
    Bmp: '{B96B3CAB-0728-11D3-9D7B-0000F81EF32E}',
    Emf: '{B96B3CAC-0728-11D3-9D7B-0000F81EF32E}',
    Wmf: '{B96B3CAD-0728-11D3-9D7B-0000F81EF32E}',
    Jpeg: '{B96B3CAE-0728-11D3-9D7B-0000F81EF32E}',
    Png: '{B96B3CAF-0728-11D3-9D7B-0000F81EF32E}',
    Gif: '{B96B3CB0-0728-11D3-9D7B-0000F81EF32E}',
    Tiff: '{B96B3CB1-0728-11D3-9D7B-0000F81EF32E}',
    Exif: '{B96B3CB2-0728-11D3-9D7B-0000F81EF32E}',
    Ico: '{B96B3CB5-0728-11D3-9D7B-0000F81EF32E}',
});

/** ImageCodecFlags. */
const Encoder = 1;
const Decoder = 2;
const SupportBitmap = 4;
const Builtin = 0x10000;

/**
 * @typedef {Object} Codec
 * @property {string} clsid
 * @property {string} format  its ImageFormat GUID
 * @property {string} name  the container's name as WIC names it
 * @property {string} codecName @property {string} description @property {string} extensions
 * @property {string} mime
 * @property {number} flags
 * @property {number[][]} patterns  the signatures, masks all ones
 */

/** @param {string} text */
const ascii = text=>Array.from(text, c=>c.charCodeAt(0));

/** @param {number} n  the codec's place in GDI+'s numbering */
const clsid = n=>`{557CF4${n.toString(16).toUpperCase().padStart(2, '0')}`
    + '-1A04-11D3-9A73-0000F81EF32E}';

/** @type {Codec[]} */
const DECODERS = [
    { clsid: clsid(0), format: IMAGE_FORMAT.Bmp, name: 'Bmp', codecName: 'Built-in BMP Codec',
        description: 'BMP', extensions: '*.BMP;*.DIB;*.RLE', mime: 'image/bmp',
        flags: Decoder | SupportBitmap | Builtin, patterns: [ascii('BM')] },
    { clsid: clsid(1), format: IMAGE_FORMAT.Jpeg, name: 'Jpeg', codecName: 'Built-in JPEG Codec',
        description: 'JPEG', extensions: '*.JPG;*.JPEG;*.JPE;*.JFIF', mime: 'image/jpeg',
        flags: Decoder | SupportBitmap | Builtin, patterns: [[0xff, 0xd8]] },
    { clsid: clsid(2), format: IMAGE_FORMAT.Gif, name: 'Gif', codecName: 'Built-in GIF Codec',
        description: 'GIF', extensions: '*.GIF', mime: 'image/gif',
        flags: Decoder | SupportBitmap | Builtin, patterns: [ascii('GIF87a'), ascii('GIF89a')] },
    { clsid: clsid(5), format: IMAGE_FORMAT.Tiff, name: 'Tiff', codecName: 'Built-in TIFF Codec',
        description: 'TIFF', extensions: '*.TIF;*.TIFF', mime: 'image/tiff',
        flags: Decoder | SupportBitmap | Builtin, patterns: [[0x49, 0x49], [0x4d, 0x4d]] },
    { clsid: clsid(6), format: IMAGE_FORMAT.Png, name: 'Png', codecName: 'Built-in PNG Codec',
        description: 'PNG', extensions: '*.PNG', mime: 'image/png',
        flags: Decoder | SupportBitmap | Builtin,
        patterns: [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]] },
    { clsid: clsid(7), format: IMAGE_FORMAT.Ico, name: 'Ico', codecName: 'Built-in ICO Codec',
        description: 'ICO', extensions: '*.ICO', mime: 'image/x-icon',
        flags: Decoder | SupportBitmap | Builtin, patterns: [[0, 0, 1, 0]] },
];

/** @type {Codec[]} */
const ENCODERS = [
    { ...DECODERS[0], flags: Encoder | SupportBitmap | Builtin },
    { ...DECODERS[1], flags: Encoder | SupportBitmap | Builtin },
    { ...DECODERS[2], flags: Encoder | SupportBitmap | Builtin },
    { ...DECODERS[3], flags: Encoder | SupportBitmap | Builtin },
    { ...DECODERS[4], flags: Encoder | SupportBitmap | Builtin },
];

export const decoders = ()=>DECODERS;
export const encoders = ()=>ENCODERS;

/** The ImageFormat a container WIC decodes reports. @param {string} name */
export const formatOfContainer = name=>
    /** @type {Record<string, string>} */ (IMAGE_FORMAT)[name] ?? IMAGE_FORMAT.Undefined;

/**
 * ImageCodecInfo: two GUIDs, five string pointers, four DWORDs, two byte
 * pointers - its size at a pointer's width.
 *
 * @param {number} pointer
 */
const codecInfoSize = pointer=>32 + 7 * pointer + 16;

const codecNames = /** @type {const} */ (['codecName', null, 'description', 'extensions', 'mime']);

/** @param {Codec} codec */
function signatureSize(codec){
    let size = 0;
    for (const pattern of codec.patterns)
    {
        size = Math.max(size, pattern.length);
    }
    return size;
}

/**
 * The Size queries need only string lengths and signature widths.
 * @param {Codec[]} codecs @param {4 | 8} pointer
 */
export function codecInfoBytes(codecs, pointer){
    let bytes = codecInfoSize(pointer) * codecs.length;
    for (const codec of codecs)
    {
        for (const name of codecNames)
        {
            if (name)
            {
                bytes += 2 * (codec[name].length + 1);
            }
        }
        bytes += 2 * signatureSize(codec) * codec.patterns.length;
    }
    return bytes;
}

/**
 * The records point to strings, signatures and masks in the caller's own tail.
 * @param {Codec[]} codecs @param {number} base
 * @param {import('../common/guest.js').Guest} guest
 */
export function writeCodecInfos(codecs, base, guest){
    const pointer = guest.pointerSize;
    const record = codecInfoSize(pointer);
    let tail = base + record * codecs.length;
    let at = base;
    for (const codec of codecs)
    {
        guest.setGuid(at, codec.clsid);
        guest.setGuid(at + 16, codec.format);
        let field = at + 32;
        for (const name of codecNames)
        {
            guest.setPtr(field, name ? tail : 0);
            if (name)
            {
                const text = codec[name];
                guest.writeWide(tail, text);
                tail += 2 * (text.length + 1);
            }
            field += pointer;
        }
        const size = signatureSize(codec);
        const length = size * codec.patterns.length;
        guest.set32(field, codec.flags);
        guest.set32(field + 4, 1);
        guest.set32(field + 8, codec.patterns.length);
        guest.set32(field + 12, size);
        guest.setPtr(field + 16, tail);
        guest.setPtr(field + 16 + pointer, tail + length);
        for (const pattern of codec.patterns)
        {
            for (let i = 0; i < size; i++)
            {
                guest.set8(tail + i, pattern[i] ?? 0);
                guest.set8(tail + length + i, i < pattern.length ? 0xff : 0);
            }
            tail += size;
        }
        tail += length;
        at += record;
    }
}

/**
 * A GIF's frame delays (hundredths of a second) and loop count, from its
 * Graphic Control and NETSCAPE2.0 extensions: what GDI+ reports as the
 * PropertyTagFrameDelay and PropertyTagLoopCount of an animation.
 *
 * @param {Uint8Array} bytes @param {number} frameCount
 * @returns {{ delays: Uint32Array, loop: number }}
 */
export function gifTiming(bytes, frameCount){
    const delays = new Uint32Array(frameCount);
    let frame = 0;
    let loop = 1;
    let at = 13;
    if (bytes[10] & 0x80)
    {
        at += 3 << ((bytes[10] & 7) + 1);
    }
    let pending = 0;
    /** Past a run of sub-blocks. */
    const skip = ()=>{
        while (at < bytes.length && bytes[at] !== 0)
        {
            at += bytes[at] + 1;
        }
        at++;
    };
    while (at < bytes.length)
    {
        const kind = bytes[at];
        if (kind === 0x21)
        {
            const label = bytes[at + 1];
            at += 2;
            if (label === 0xf9 && bytes[at] >= 4)
            {
                pending = bytes[at + 2] | bytes[at + 3] << 8;
            }
            else if (label === 0xff && bytes[at] === 11
                && String.fromCharCode(...bytes.subarray(at + 1, at + 12)) === 'NETSCAPE2.0'
                && bytes[at + 12] >= 3)
            {
                loop = bytes[at + 14] | bytes[at + 15] << 8;
            }
            skip();
        }
        else if (kind === 0x2c)
        {
            delays[frame++] = pending;
            pending = 0;
            const flags = bytes[at + 9];
            at += 10;
            if (flags & 0x80)
            {
                at += 3 << ((flags & 7) + 1);
            }
            at++;
            skip();
        }
        else
        {
            break;
        }
    }
    return { delays, loop };
}
