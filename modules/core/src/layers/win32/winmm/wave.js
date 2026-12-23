/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A RIFF WAVE image, read into PCM the mixer can take.
 *
 * Two encodings are understood: PCM as it is, whether its format chunk says so
 * with the plain tag or the extensible one, and Microsoft's ADPCM, which is
 * what a program of this era ships a compressed sound in and what PlaySound
 * decodes through the audio compression manager. Anything else is refused,
 * and the refusal is the caller's to report.
 */

import { guestFields } from '../../../system/port.js';
import { adpcmState, decodeMsBlock } from '../msacm32/codecs.js';
import { keepBlock } from '../common/kept.js';

/** @typedef {import('../../../system/port.js').GuestFields} Fields */
/** @typedef {import('../common/guest.js').Guest} Guest */

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_ADPCM = 2;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

/**
 * The tail of every KSDATAFORMAT_SUBTYPE GUID that stands for a plain format
 * tag: the tag itself is the GUID's first dword, and PCM's is 1.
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
    const code = image.getUint16(fmt + FORMAT.wFormatTag, true);
    if (code === WAVE_FORMAT_PCM || (code === WAVE_FORMAT_EXTENSIBLE
        && size >= FORMAT.extensibleSize && tag(fmt + FORMAT.SubFormat) === WAVE_FORMAT_PCM
        && SUBTYPE_TAIL.every((byte, i)=>image.getUint8(fmt + FORMAT.SubFormat + 4 + i) === byte)))
    {
        return { format, data, length, decoder: null };
    }
    if (code !== WAVE_FORMAT_ADPCM || size < FORMAT.aCoef)
    {
        return null;
    }
    format.bitsPerSample = 16;
    const decoder = adpcm(image, fmt, size, length);
    return { format, data, length: decoder?.length ?? 0, decoder };
}

/**
 * The selector is one byte. Never expand unreachable predictor pairs or
 * reserve output for nibbles missing from the end of a block.
 * @param {Fields} view @param {number} at @param {number} size @param {number} length
 */
function adpcm(view, at, size, length){
    if (size < FORMAT.aCoef)
    {
        return null;
    }
    const channels = view.getUint16(at + FORMAT.nChannels, true);
    const block = view.getUint16(at + FORMAT.nBlockAlign, true);
    const samples = view.getUint16(at + FORMAT.wSamplesPerBlock, true);
    const count = Math.min(256, view.getUint16(at + FORMAT.wNumCoef, true),
        Math.floor((size - FORMAT.aCoef) / 4));
    if (channels < 1 || channels > 2 || block <= 7 * channels || samples < 2 || !count)
    {
        return null;
    }
    const pairs = [];
    for (let i = 0; i < count; i++)
    {
        const pos = at + FORMAT.aCoef + i * 4;
        pairs.push([view.getInt16(pos, true), view.getInt16(pos + 2, true)]);
    }
    const total = Math.min(samples * channels, 2 * channels + (block - 7 * channels) * 2);
    const blocks = Math.floor(length / block);
    return { channels, block, samples, pairs, blocks, total, length: total * blocks * 2 };
}

/**
 * @typedef {NonNullable<ReturnType<typeof adpcm>>} Decoder
 * @param {Decoder} decoder @param {(offset: number, size: number) => Fields} read
 * @param {(index: number, sample: number) => void} put
 */
function decode(decoder, read, put){
    const { channels, samples, pairs, blocks, total, block } = decoder;
    const state = adpcmState(channels);
    let base = 0;
    /** @param {number} index @param {number} value */
    const emit = (index, value)=>put(base + index, value);
    for (let i = 0; i < blocks; i++)
    {
        decodeMsBlock(read(i * block, block), channels, samples, pairs, emit, state);
        base += total;
    }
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
 * Retain a sound for asynchronous playback. PCM moves guest to guest once.
 * ADPCM is expanded directly into the retained block, with no decoded mirror.
 * @param {Guest} guest
 * @param {{allocate: (size: number) => number, free: (at: number) => void}} heap
 * @param {number} address @param {number} size
 */
export function keepWave(guest, heap, address, size){
    const wave = describe(guestFields(guest, address, size));
    if (!wave)
    {
        return null;
    }
    const { format, length, data, decoder } = wave;
    const from = address + data;
    const at = decoder ? heap.allocate(Math.max(1, length)) : keepBlock(guest, heap, from, length);
    if (!at)
    {
        return null;
    }
    try
    {
        if (decoder)
        {
            decode(decoder, (offset, n)=>guestFields(guest, from + offset, n),
                (i, sample)=>guest.set16(at + i * 2, sample & 0xffff));
        }
        return { at, format, length };
    }
    catch (e){
        heap.free(at);
        throw e;
    }
}

/** @param {Decoder | null} decoder @param {Uint8Array} data */
function decoded(decoder, data){
    const out = new Int16Array((decoder?.length ?? 0) / 2);
    if (decoder)
    {
        decode(decoder, (at, n)=>new DataView(data.buffer, data.byteOffset + at, n),
            (i, sample)=>{ out[i] = sample; });
    }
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
