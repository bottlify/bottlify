/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A RIFF WAVE image, read into PCM the mixer can take.
 *
 * The encodings are those Windows plays with no codec added: PCM of 8 to 32
 * bits and 32-bit float, named by the plain tag or the extensible one; A-law
 * and mu-law; Microsoft's and IMA's ADPCM, by msacm32's block decoders.
 * Anything else is refused, and the refusal is the caller's to report.
 */

import { guestFields } from '../../../system/port.js';
import { adpcmState, decodeImaBlock, decodeMsBlock, imaSamplesPerBlock, MS_COEFFICIENTS,
    msSamplesPerBlock } from '../msacm32/codecs.js';
import { keepBlock } from '../common/kept.js';

/** @typedef {import('../../../system/port.js').GuestFields} Fields */
/** @typedef {import('../common/guest.js').Guest} Guest */

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_ADPCM = 2;
const WAVE_FORMAT_IEEE_FLOAT = 3;
export const WAVE_FORMAT_ALAW = 6;
export const WAVE_FORMAT_MULAW = 7;
const WAVE_FORMAT_IMA_ADPCM = 0x11;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

/**
 * The tail of every KSDATAFORMAT_SUBTYPE GUID that stands for a plain format
 * tag: the tag itself is the GUID's first dword.
 */
const SUBTYPE_TAIL = [0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71];

/** WAVEFORMATEX, and the ADPCM extension that follows it. */
const FORMAT = Object.freeze({
    wFormatTag: 0,
    nChannels: 2,
    nSamplesPerSec: 4,
    nBlockAlign: 12,
    wBitsPerSample: 14,
    size: 16,
    wSamplesPerBlock: 18,
    wNumCoef: 20,
    aCoef: 22,
    /** WAVEFORMATEXTENSIBLE's sub-format GUID, and where the structure ends. */
    SubFormat: 24,
    extensibleSize: 40,
});

/**
 * @typedef {Object} WaveFormat
 * @property {number} sampleRate
 * @property {number} channels
 * @property {number} bitsPerSample
 * @property {boolean} [float]  IEEE float samples, of 32 bits
 */

/** @param {Uint8Array} bytes */
const fields = bytes=>new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/**
 * Only the header and the offsets survive this pass. A guest heap allocation
 * may change the backing store before the samples are read.
 * @param {Fields} image
 */
function describe(image){
    const tag = (/** @type {number} */ at)=>image.getUint32(at, true);
    if (image.byteLength < 12 || tag(0) !== 0x46464952 || tag(8) !== 0x45564157)
    {
        return null;
    }
    let fmt = 0;
    let size = 0;
    let data = 0;
    let length = 0;
    for (let at = 12; at + 8 <= image.byteLength;)
    {
        const requested = tag(at + 4);
        const available = Math.min(requested, image.byteLength - at - 8);
        if (tag(at) === 0x20746d66 && available >= FORMAT.size) // fmt
        {
            fmt = at + 8;
            size = available;
        }
        else if (tag(at) === 0x61746164) // data
        {
            data = at + 8;
            length = available;
        }
        at += 8 + requested + (requested & 1);
    }
    if (!fmt || !data)
    {
        return null;
    }
    const format = {
        sampleRate: tag(fmt + FORMAT.nSamplesPerSec),
        channels: image.getUint16(fmt + FORMAT.nChannels, true),
        bitsPerSample: image.getUint16(fmt + FORMAT.wBitsPerSample, true),
    };
    if (!format.sampleRate || !format.channels)
    {
        return null;
    }
    const code = tagOf(image, fmt, size);
    const bits = format.bitsPerSample;
    if (code === WAVE_FORMAT_PCM ? [8, 16, 24, 32].includes(bits)
        : code === WAVE_FORMAT_IEEE_FLOAT && bits === 32)
    {
        return { format: { ...format, ...code === WAVE_FORMAT_PCM ? {} : { float: true } }, data,
            length, decoder: null };
    }
    const decoder = decoderOf(code, image, fmt, size, length);
    return decoder && { format: { ...format, bitsPerSample: 16 }, data, length: decoder.length,
        decoder };
}

/**
 * The encoding a format chunk names: an extensible one by its sub-format, which
 * is read for PCM and float alone - another encoding's own extension would lie there.
 *
 * @param {Fields} image @param {number} fmt @param {number} size
 */
function tagOf(image, fmt, size){
    const tag = image.getUint16(fmt + FORMAT.wFormatTag, true);
    if (tag !== WAVE_FORMAT_EXTENSIBLE || size < FORMAT.extensibleSize
        || !SUBTYPE_TAIL.every((byte, i)=>image.getUint8(fmt + FORMAT.SubFormat + 4 + i) === byte))
    {
        return tag;
    }
    const sub = image.getUint32(fmt + FORMAT.SubFormat, true);
    return sub === WAVE_FORMAT_PCM || sub === WAVE_FORMAT_IEEE_FLOAT ? sub : tag;
}

/**
 * What expands an encoding to 16-bit samples: the bytes they take, and the run
 * that hands each out in order.
 *
 * @typedef {{ length: number, run: (read: (offset: number, size: number) => Fields,
 *     put: (index: number, sample: number) => void) => void }} Decoder
 */

/**
 * A stream of blocks, each decoded by itself; a short one at the end is not.
 *
 * @param {number} length  the stream's bytes
 * @param {number} block @param {number} total  samples a block gives, every channel's
 * @param {(bytes: Fields, put: (index: number, sample: number) => void) => void} one
 * @returns {Decoder}
 */
function inBlocks(length, block, total, one){
    const blocks = Math.floor(length / block);
    return {
        length: total * blocks * 2,
        run(read, put){
            let base = 0;
            /** @param {number} index @param {number} value */
            const emit = (index, value)=>put(base + index, value);
            for (let i = 0; i < blocks; i++, base += total)
            {
                one(read(i * block, block), emit);
            }
        },
    };
}

/**
 * The decoder of an encoding that is not played as it is, null for one nothing
 * here reads.
 *
 * @param {number} code @param {Fields} view @param {number} at  the format chunk
 * @param {number} size @param {number} length  the samples' bytes
 * @returns {Decoder | null}
 */
function decoderOf(code, view, at, size, length){
    const channels = view.getUint16(at + FORMAT.nChannels, true);
    const block = view.getUint16(at + FORMAT.nBlockAlign, true);
    if (code === WAVE_FORMAT_ADPCM)
    {
        return adpcm(view, at, size, length);
    }
    if (code === WAVE_FORMAT_IMA_ADPCM && channels >= 1 && channels <= 2 && block > 4 * channels)
    {
        const samples = Math.floor(imaSamplesPerBlock(block, channels));
        const state = adpcmState(channels, true);
        return inBlocks(length, block, samples * channels,
            (bytes, put)=>decodeImaBlock(bytes, channels, samples, put, state));
    }
    if ((code === WAVE_FORMAT_ALAW || code === WAVE_FORMAT_MULAW)
        && view.getUint16(at + FORMAT.wBitsPerSample, true) === 8)
    {
        return inBlocks(length, 1, 1,
            (bytes, put)=>put(0, expandG711(bytes.getUint8(0), code === WAVE_FORMAT_ALAW)));
    }
    return null;
}

/**
 * Microsoft ADPCM, by the format's own predictor pairs or, where it names none,
 * the seven standard ones. The selector is one byte: never expand unreachable
 * pairs or reserve output for nibbles missing from the end of a block.
 *
 * @param {Fields} view @param {number} at @param {number} size @param {number} length
 * @returns {Decoder | null}
 */
function adpcm(view, at, size, length){
    const channels = view.getUint16(at + FORMAT.nChannels, true);
    const block = view.getUint16(at + FORMAT.nBlockAlign, true);
    if (channels < 1 || channels > 2 || block <= 7 * channels)
    {
        return null;
    }
    const samples = size >= FORMAT.wNumCoef ? view.getUint16(at + FORMAT.wSamplesPerBlock, true)
        : Math.floor(msSamplesPerBlock(block, channels));
    const count = size < FORMAT.aCoef ? 0 : Math.min(256,
        view.getUint16(at + FORMAT.wNumCoef, true), Math.floor((size - FORMAT.aCoef) / 4));
    if (samples < 2)
    {
        return null;
    }
    const pairs = count === 0 ? MS_COEFFICIENTS : Array.from({ length: count }, (_, i)=>
        [0, 2].map(half=>view.getInt16(at + FORMAT.aCoef + i * 4 + half, true)));
    const total = Math.min(samples * channels, 2 * channels + (block - 7 * channels) * 2);
    const state = adpcmState(channels);
    return inBlocks(length, block, total,
        (bytes, put)=>decodeMsBlock(bytes, channels, samples, pairs, put, state));
}

/**
 * One G.711 byte as the 16-bit sample it stands for: A-law's or mu-law's
 * eight-bit logarithmic code expanded (ITU-T G.711), which the mapper does
 * for a stream of either before the device sees it.
 *
 * @param {number} byte @param {boolean} alaw
 */
export function expandG711(byte, alaw){
    if (alaw)
    {
        const code = byte ^ 0x55;
        const exponent = (code >> 4) & 7;
        const mantissa = code & 0x0f;
        const magnitude = exponent === 0 ? (mantissa << 4) + 8
            : ((mantissa << 4) + 0x108) << (exponent - 1);
        return (code & 0x80) !== 0 ? magnitude : -magnitude;
    }
    const code = ~byte & 0xff;
    const exponent = (code >> 4) & 7;
    const magnitude = ((((code & 0x0f) << 3) + 0x84) << exponent) - 0x84;
    return (code & 0x80) !== 0 ? -magnitude : magnitude;
}

/**
 * Retain a sound for asynchronous playback: samples in one block of the heap,
 * the caller's to free. PCM moves guest to guest once, and what is encoded is
 * expanded straight into the block. An image that is a heap block of its own
 * (`owned`, a file read for this) is taken over: PCM is played where it lies in
 * it, and the image given back otherwise. Null for what is not read.
 *
 * @param {Guest} guest
 * @param {{allocate: (size: number) => number, free: (at: number) => void}} heap
 * @param {number} address @param {number} size @param {boolean} [owned]
 * @returns {{ block: number, at: number, length: number, format: WaveFormat } | null}
 */
export function keepWave(guest, heap, address, size, owned = false){
    let block = 0;
    let kept = false;
    try
    {
        const wave = describe(guestFields(guest, address, size));
        if (!wave)
        {
            return null;
        }
        const { format, length, data, decoder } = wave;
        const from = address + data;
        if (!decoder && owned)
        {
            kept = true;
            return { block: address, at: from, format, length };
        }
        block = decoder ? heap.allocate(Math.max(1, length)) : keepBlock(guest, heap, from, length);
        if (!block)
        {
            return null;
        }
        const at = block;
        decoder?.run((offset, n)=>guestFields(guest, from + offset, n),
            (i, sample)=>guest.set16(at + i * 2, sample & 0xffff));
        kept = true;
        return { block, at, format, length };
    }
    finally
    {
        if (!kept && block)
        {
            heap.free(block);
        }
        if (owned && (!kept || block))
        {
            heap.free(address);
        }
    }
}

/** @param {Decoder | null} decoder @param {Uint8Array} data */
function decoded(decoder, data){
    const out = new Int16Array((decoder?.length ?? 0) / 2);
    decoder?.run((at, n)=>new DataView(data.buffer, data.byteOffset + at, n),
        (i, sample)=>{ out[i] = sample; });
    return new Uint8Array(out.buffer);
}

/** @param {Uint8Array} bytes */
export function parseWave(bytes){
    const wave = describe(fields(bytes));
    if (!wave)
    {
        return null;
    }
    const { format, data, decoder, length } = wave;
    const pcm = decoder ? decoded(decoder, bytes.subarray(data))
        : bytes.subarray(data, data + length);
    return { format, pcm };
}

/** @param {Uint8Array} fmt @param {Uint8Array} data */
export function decodeAdpcm(fmt, data){
    return decoded(adpcm(fields(fmt), 0, fmt.length, data.length), data);
}
