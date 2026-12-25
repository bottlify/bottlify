/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * msacm32 -- the Audio Compression Manager, with the drivers a Windows
 * install has from the start: the PCM converter, Microsoft ADPCM and IMA
 * ADPCM.
 *
 * Sound engines of the era keep their effects ADPCM-compressed and find a
 * decoder by asking the manager: they enumerate the drivers, read each one's
 * details, open the one they want and convert through a stream. A manager
 * with no drivers leaves such an engine with nothing it can play, which is
 * what it does then -- silently. The ADPCM drivers here decode (`codecs.js`);
 * none of them encodes, and a conversion that would need it is refused as
 * Windows refuses one no installed driver can do.
 */

import { guestFields } from '../../../system/port.js';
import {
    MS_COEFFICIENTS, adpcmState, decodeImaBlock, decodeMsBlock,
    imaSamplesPerBlock, msSamplesPerBlock,
} from './codecs.js';
import { struct } from '../../../system/layout.js';
import { namesOf, partsOf } from '../../../system/signature.js';
import { paired } from '../common/text.js';

const MMSYSERR_NOERROR = 0;
const MMSYSERR_INVALHANDLE = 5;
const MMSYSERR_NODRIVER = 6;
const MMSYSERR_NOTSUPPORTED = 8;
const MMSYSERR_INVALFLAG = 10;
const MMSYSERR_INVALPARAM = 11;
/** ACMERR_NOTPOSSIBLE: no driver can perform the requested conversion. */
const ACMERR_NOTPOSSIBLE = 0x200;
const ACMERR_UNPREPARED = 0x200 + 2;

/** The manager reports itself as version 4.0 with no driver-specific build. */
const ACM_VERSION = 0x04000000;

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_ADPCM = 2;
const WAVE_FORMAT_IMA_ADPCM = 0x11;

/** WAVEFORMATEX, and the ADPCM formats' extra fields after it. */
const WAVEFORMATEX = Object.freeze({
    wFormatTag: 0, nChannels: 2, nSamplesPerSec: 4, nAvgBytesPerSec: 8, nBlockAlign: 12,
    wBitsPerSample: 14, cbSize: 16, SIZE: 18, wSamplesPerBlock: 18, wNumCoef: 20, aCoef: 22,
});

/**
 * ACMDRIVERDETAILS as msacm.h declares it, short of its strings, which follow
 * in the entry point's width.
 */
const DRIVER_DETAILS = struct([['cbStruct', 'u32'], ['fccType', 'u32'], ['fccComp', 'u32'],
    ['wMid', 'u16'], ['wPid', 'u16'], ['vdwACM', 'u32'], ['vdwDriver', 'u32'],
    ['fdwSupport', 'u32'], ['cFormatTags', 'u32'], ['cFilterTags', 'u32'], ['hicon', 'handle']]);
const DETAIL_STRINGS = Object.freeze([32, 128, 80, 128, 512]);

/**
 * ACMSTREAMHEADER as msacm.h declares it: the driver's reserved DWORDs are 10
 * in a 32-bit process and 15 in a 64-bit one, so it is declared at each width.
 *
 * @param {number} reserved
 */
const streamHeader = reserved=>struct([['cbStruct', 'u32'], ['fdwStatus', 'u32'],
    ['dwUser', 'ptr'], ['pbSrc', 'ptr'], ['cbSrcLength', 'u32'], ['cbSrcLengthUsed', 'u32'],
    ['dwSrcUser', 'ptr'], ['pbDst', 'ptr'], ['cbDstLength', 'u32'], ['cbDstLengthUsed', 'u32'],
    ['dwDstUser', 'ptr'], ['dwReservedDriver', 'u32', reserved]]);
export const STREAM_HEADER = Object.freeze({ 4: streamHeader(10), 8: streamHeader(15) });
const ACMSTREAMHEADER_STATUSF_DONE = 0x00010000;
const ACMSTREAMHEADER_STATUSF_PREPARED = 0x00020000;
const ACMSTREAMHEADER_STATUSF_INQUEUE = 0x00100000;

const ACMDRIVERDETAILS_SUPPORTF_CODEC = 0x00000001;
const ACMDRIVERDETAILS_SUPPORTF_CONVERTER = 0x00000002;
const ACM_STREAMOPENF_QUERY = 0x00000001;
const ACM_STREAMSIZEF_DESTINATION = 0x00000001;
const ACM_FORMATSUGGESTF_WFORMATTAG = 0x00010000;
const ACM_FORMATSUGGESTF_NCHANNELS = 0x00020000;
const ACM_FORMATSUGGESTF_NSAMPLESPERSEC = 0x00040000;
const ACM_FORMATSUGGESTF_WBITSPERSAMPLE = 0x00080000;

/** acmMetrics' questions this manager answers. */
const METRIC = Object.freeze({
    COUNT_DRIVERS: 1, COUNT_CODECS: 2, COUNT_CONVERTERS: 3, COUNT_FILTERS: 4,
    COUNT_DISABLED: 5, COUNT_HARDWARE: 6, COUNT_LOCAL_DRIVERS: 20, COUNT_LOCAL_CODECS: 21,
    COUNT_LOCAL_CONVERTERS: 22, COUNT_LOCAL_FILTERS: 23, COUNT_LOCAL_DISABLED: 24,
    HARDWARE_WAVE_INPUT: 30, HARDWARE_WAVE_OUTPUT: 31, MAX_SIZE_FORMAT: 50,
    MAX_SIZE_FILTER: 51, DRIVER_SUPPORT: 100, DRIVER_PRIORITY: 101,
});

/** @param {string} text @returns {number} */
const fourcc = text=>[...text.padEnd(4, ' ')].reduce(
    (value, character, index)=>value | (character.charCodeAt(0) << (index * 8)), 0) >>> 0;

/**
 * The installed drivers, in the order Windows enumerates its own.
 *
 * @type {readonly { id: number, tag: number, support: number, short: string,
 *     long: string, comp: string, mid: number, pid: number }[]}
 */
const DRIVERS = Object.freeze([
    { id: 0x41c00001, tag: WAVE_FORMAT_ADPCM, support: ACMDRIVERDETAILS_SUPPORTF_CODEC,
        short: 'MS-ADPCM', long: 'Microsoft ADPCM CODEC', comp: 'msad', mid: 1, pid: 33 },
    { id: 0x41c00002, tag: WAVE_FORMAT_IMA_ADPCM, support: ACMDRIVERDETAILS_SUPPORTF_CODEC,
        short: 'Microsoft IMA ADPCM', long: 'Microsoft IMA ADPCM CODEC', comp: 'imad',
        mid: 1, pid: 34 },
    { id: 0x41c00003, tag: WAVE_FORMAT_PCM, support: ACMDRIVERDETAILS_SUPPORTF_CONVERTER,
        short: 'MS-PCM', long: 'Microsoft PCM Converter', comp: 'pcm ', mid: 1, pid: 38 },
]);

/**
 * ACMFORMATDETAILS as msacm.h declares it, its name in the entry point's
 * width: keyed by whether that is wide.
 *
 * @param {'u8' | 'u16'} unit
 */
const formatDetailsIn = unit=>struct([['cbStruct', 'u32'], ['dwFormatIndex', 'u32'],
    ['dwFormatTag', 'u32'], ['fdwSupport', 'u32'], ['pwfx', 'ptr'], ['cbwfx', 'u32'],
    ['szFormat', unit, FORMAT_NAME_CHARS]]);
const FORMAT_NAME_CHARS = 128;
const FORMAT_DETAILS = Object.freeze({ false: formatDetailsIn('u8'),
    true: formatDetailsIn('u16') });
/** ACMFORMATTAGDETAILS. */
const TAG_DETAILS = Object.freeze({
    cbStruct: 0, dwFormatTagIndex: 4, dwFormatTag: 8, cbFormatSize: 12, fdwSupport: 16,
    cStandardFormats: 20, szFormatTag: 24, NAME_CHARS: 48,
});
const ACM_FORMATENUMF_WFORMATTAG = 0x00010000;
const ACM_FORMATENUMF_NCHANNELS = 0x00020000;
const ACM_FORMATENUMF_NSAMPLESPERSEC = 0x00040000;
const ACM_FORMATENUMF_WBITSPERSAMPLE = 0x00080000;
const ACM_FORMATDETAILSF_INDEX = 0x00000000;
const ACM_FORMATTAGDETAILSF_INDEX = 0x00000000;
const ACM_FORMATTAGDETAILSF_FORMATTAG = 0x00000001;
const ACM_FORMATTAGDETAILSF_LARGESTSIZE = 0x00000002;
const ACM_FORMATDETAILSF_FORMAT = 0x00000001;
const WAVE_FORMAT_UNKNOWN = 0;
/** PCMWAVEFORMAT: WAVEFORMATEX short of cbSize, the least a format buffer holds. */
const PCMWAVEFORMAT_SIZE = 16;
/** The bits of acmFormatSuggest's flags that name what the caller fixed. */
const ACM_FORMATSUGGESTF_TYPEMASK = 0x00ff0000;

/** The rates the drivers list a format at, as Windows' own do. */
const STANDARD_RATES = Object.freeze([8000, 11025, 22050, 44100]);

/**
 * One format a driver lists: the WAVEFORMATEX bytes and a name.
 *
 * @typedef {{ tag: number, channels: number, rate: number, bits: number,
 *     bytes: Uint8Array, name: string }} ListedFormat
 */

/**
 * The format of a tag at a rate and channel count, as its driver lays it out.
 *
 * @param {number} tag @param {number} channels @param {number} rate @param {number} bits
 * @returns {ListedFormat}
 */
function listedFormat(tag, channels, rate, bits){
    const perChannel = rate <= 11025 ? 256 : rate <= 22050 ? 512 : 1024;
    const extra = tag === WAVE_FORMAT_ADPCM ? 4 + 7 * 4 : tag === WAVE_FORMAT_IMA_ADPCM ? 2 : 0;
    // PCM is a PCMWAVEFORMAT, which has no cbSize, as Windows' converter lists it.
    const bytes = new Uint8Array(tag === WAVE_FORMAT_PCM ? PCMWAVEFORMAT_SIZE
        : WAVEFORMATEX.SIZE + extra);
    const view = new DataView(bytes.buffer);
    let blockAlign = channels * (bits / 8);
    let samplesPerBlock = 1;
    if (tag === WAVE_FORMAT_IMA_ADPCM)
    {
        blockAlign = perChannel * channels;
        samplesPerBlock = imaSamplesPerBlock(blockAlign, channels);
    }
    else if (tag === WAVE_FORMAT_ADPCM)
    {
        blockAlign = perChannel * channels;
        samplesPerBlock = msSamplesPerBlock(blockAlign, channels);
    }
    view.setUint16(WAVEFORMATEX.wFormatTag, tag, true);
    view.setUint16(WAVEFORMATEX.nChannels, channels, true);
    view.setUint32(WAVEFORMATEX.nSamplesPerSec, rate, true);
    view.setUint32(WAVEFORMATEX.nAvgBytesPerSec,
        Math.floor(rate * blockAlign / samplesPerBlock), true);
    view.setUint16(WAVEFORMATEX.nBlockAlign, blockAlign, true);
    view.setUint16(WAVEFORMATEX.wBitsPerSample, bits, true);
    if (tag !== WAVE_FORMAT_PCM)
    {
        view.setUint16(WAVEFORMATEX.cbSize, extra, true);
    }
    if (extra > 0)
    {
        view.setUint16(WAVEFORMATEX.wSamplesPerBlock, samplesPerBlock, true);
    }
    if (tag === WAVE_FORMAT_ADPCM)
    {
        view.setUint16(WAVEFORMATEX.wNumCoef, MS_COEFFICIENTS.length, true);
        MS_COEFFICIENTS.forEach(([first, second], index)=>{
            view.setInt16(WAVEFORMATEX.aCoef + index * 4, first, true);
            view.setInt16(WAVEFORMATEX.aCoef + index * 4 + 2, second, true);
        });
    }
    const khz = (rate / 1000).toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
    const name = `${khz} kHz, ${bits} Bit, ${channels === 1 ? 'Mono' : 'Stereo'}`;
    return { tag, channels, rate, bits, bytes, name };
}

/**
 * Every format a driver lists, tag by tag: a codec its compressed tag and the
 * PCM it decodes to, the converter PCM alone.
 *
 * @param {typeof DRIVERS[number]} driver
 * @returns {{ tag: number, name: string, formats: ListedFormat[] }[]}
 */
function tagsOf(/** @type {typeof DRIVERS[number] & { codec?: AcmCodec }} */ driver){
    /** @param {number} tag @param {number[]} widths */
    const all = (tag, widths)=>STANDARD_RATES.flatMap(rate=>[1, 2].flatMap(
        channels=>widths.map(bits=>listedFormat(tag, channels, rate, bits))));
    const pcm = { tag: WAVE_FORMAT_PCM, name: 'PCM', formats: all(WAVE_FORMAT_PCM, [8, 16]) };
    if (driver.tag === WAVE_FORMAT_PCM)
    {
        return [pcm];
    }
    if (driver.codec)
    {
        return [pcm,
            { tag: driver.tag, name: driver.codec.tagName, formats: driver.codec.formats }];
    }
    return [pcm, { tag: driver.tag, name: driver.tag === WAVE_FORMAT_ADPCM
        ? 'Microsoft ADPCM' : 'IMA ADPCM', formats: all(driver.tag, [4]) }];
}

/**
 * The largest format any of `drivers` lists, in bytes.
 *
 * @param {(typeof DRIVERS[number] & { codec?: AcmCodec })[]} drivers
 */
function largestFormat(drivers){
    return Math.max(0, ...drivers.flatMap(driver=>tagsOf(driver)
        .flatMap(tag=>tag.formats.map(format=>format.bytes.length))));
}

/**
 * @typedef {Object} WaveFormat
 * @property {number} tag
 * @property {number} channels
 * @property {number} rate
 * @property {number} blockAlign
 * @property {number} bits
 * @property {number} samplesPerBlock
 * @property {number[][]} coefficients
 * @property {number} [averageBytes]
 * @property {Uint8Array} [extra]  The bytes after WAVEFORMATEX, as cbSize counts them.
 */

/**
 * A driver another layer installs: a codec from its own tag to PCM, as
 * Windows installs one for MPEG Layer-3 beside the ADPCM ones.
 *
 * @typedef {Object} AcmCodec
 * @property {number} tag
 * @property {string} short
 * @property {string} long
 * @property {string} comp      the driver's four-character code
 * @property {number} [mid]     its maker's id (mmreg.h's MM_*), as acmDriverDetails gives it
 * @property {number} [pid]     its product's id
 * @property {string} tagName   what acmFormatTagDetails calls its tag
 * @property {ListedFormat[]} formats  its own tag's formats
 * @property {(from: WaveFormat, to: WaveFormat) => boolean} converts
 * @property {(from: WaveFormat, to: WaveFormat) => AcmCodecStream} open
 */

/**
 * One conversion through an installed codec, which reads the source and
 * writes the destination where they lie in the guest's memory.
 *
 * @typedef {Object} AcmCodecStream
 * @property {(sourceAt: number, sourceLength: number, destinationAt: number, room: number)
 *     => { consumed: number, produced: number }} convert
 *     As much of the source as fits `room` bytes of output at `destinationAt`.
 * @property {(bytes: number, toDestination: boolean) => number} size
 * @property {() => void} [close]  The stream is closed: what it holds goes back.
 */

/**
 * @param {Object} host
 * @param {import('../common/guest.js').Guest} host.guest
 * @param {(entry: number, args: number[], thread?: any) => Promise<number>} [host.callGuest]
 * @param {() => any} [host.currentThread]
 * @param {(api: string, detail: string) => void} [host.divergence]
 * @param {() => readonly AcmCodec[]} [host.codecs]  Drivers other layers installed.
 */
export function createAcmFunctions(host = /** @type {any} */ ({})){
    const { guest } = host;
    const DETAILS = DRIVER_DETAILS.at(guest.pointerSize);
    const HEADER = STREAM_HEADER[guest.pointerSize].at(guest.pointerSize);
    /** @param {boolean} wide */
    const formatLayout = wide=>FORMAT_DETAILS[`${wide}`].at(guest.pointerSize);

    /**
     * Every driver, Windows' own first and then the installed ones, each of
     * those numbered after them.
     *
     * @returns {(typeof DRIVERS[number] & { codec?: AcmCodec })[]}
     */
    const allDrivers = ()=>[...DRIVERS, ...(host.codecs?.() ?? []).map((codec, index)=>({
        id: 0x41c00004 + index, tag: codec.tag, support: ACMDRIVERDETAILS_SUPPORTF_CODEC,
        short: codec.short, long: codec.long, comp: codec.comp, mid: codec.mid ?? 0,
        pid: codec.pid ?? 0, codec,
    }))];
    /** The installed codec that decodes a tag. @param {number} tag */
    const codecFor = tag=>(host.codecs?.() ?? []).find(codec=>codec.tag === tag) ?? null;

    /**
     * @param {number} address
     * @returns {WaveFormat | null}
     */
    const readFormat = address=>{
        if (!address)
        {
            return null;
        }
        const tag = guest.u16(address + WAVEFORMATEX.wFormatTag);
        const channels = guest.u16(address + WAVEFORMATEX.nChannels);
        const blockAlign = guest.u16(address + WAVEFORMATEX.nBlockAlign);
        const extra = tag === WAVE_FORMAT_PCM ? 0 : guest.u16(address + WAVEFORMATEX.cbSize);
        /** @type {WaveFormat} */
        const format = {
            tag, channels, blockAlign,
            rate: guest.u32(address + WAVEFORMATEX.nSamplesPerSec),
            bits: guest.u16(address + WAVEFORMATEX.wBitsPerSample),
            samplesPerBlock: 0,
            coefficients: [],
            averageBytes: guest.u32(address + WAVEFORMATEX.nAvgBytesPerSec),
            // A copy: the format is kept by the stream it opens.
            extra: extra > 0 ? guest.snapshot(address + WAVEFORMATEX.SIZE, Math.min(extra, 64))
                : new Uint8Array(0),
        };
        if (channels === 0 || channels > 2)
        {
            return format;
        }
        if (tag === WAVE_FORMAT_IMA_ADPCM)
        {
            format.samplesPerBlock = extra >= 2
                ? guest.u16(address + WAVEFORMATEX.wSamplesPerBlock)
                : imaSamplesPerBlock(blockAlign, channels);
        }
        if (tag === WAVE_FORMAT_ADPCM)
        {
            format.samplesPerBlock = extra >= 4 ? guest.u16(address + WAVEFORMATEX.wSamplesPerBlock)
                : msSamplesPerBlock(blockAlign, channels);
            const count = extra >= 4 ? guest.u16(address + WAVEFORMATEX.wNumCoef) : 0;
            if (count > 0 && extra >= 4 + count * 4)
            {
                const at = address + WAVEFORMATEX.aCoef;
                format.coefficients = Array.from({ length: count },
                    (_, index)=>[guest.i16(at + index * 4), guest.i16(at + index * 4 + 2)]);
            }
            else
            {
                format.coefficients = MS_COEFFICIENTS.map(pair=>[...pair]);
            }
        }
        return format;
    };

    /** Opened drivers, by handle. @type {Map<number, ReturnType<typeof allDrivers>[number]>} */
    const opened = new Map();
    let nextDriver = 0x41d00001;
    /**
     * Open conversion streams, by handle.
     *
     * @type {Map<number, { from: WaveFormat, to: WaveFormat,
     *     carry: { position: number, base: number }, codec?: AcmCodecStream }>}
     */
    const streams = new Map();
    let nextStream = 0x41e00001;

    /** A driver named by its id or by an opened handle. @param {number} handle */
    const driverOf = handle=>allDrivers().find(driver=>driver.id === (handle >>> 0))
        ?? opened.get(handle >>> 0) ?? null;

    /** @param {WaveFormat} format */
    const isPcm = format=>format.tag === WAVE_FORMAT_PCM
        && (format.bits === 8 || format.bits === 16)
        && (format.channels === 1 || format.channels === 2);

    /**
     * Whether a driver here can take `from` to `to`: an ADPCM format decoded
     * to 16-bit PCM of its rate and channels, as the codecs do, or PCM to PCM
     * of any width, channel count and rate, as the PCM converter does.
     *
     * @param {WaveFormat} from @param {WaveFormat} to
     */
    const convertible = (from, to)=>{
        if (!isPcm(to) || from.rate === 0 || to.rate === 0)
        {
            return false;
        }
        if (from.tag === WAVE_FORMAT_IMA_ADPCM || from.tag === WAVE_FORMAT_ADPCM)
        {
            return to.bits === 16 && to.channels === from.channels && to.rate === from.rate
                && from.blockAlign > 0 && from.samplesPerBlock > 0;
        }
        const codec = codecFor(from.tag);
        return codec ? codec.converts(from, to) : isPcm(from);
    };

    /** @param {WaveFormat} format */
    const describe = format=>`tag 0x${format.tag.toString(16)} ${format.rate} Hz`
        + ` ${format.bits} bit x${format.channels}`;

    /** Bytes of PCM a block decodes to. @param {WaveFormat} from */
    const blockOutput = from=>from.samplesPerBlock * from.channels * 2;

    /**
     * PCM to PCM: width, channel count and rate, as Windows' PCM converter
     * does it. Two channels become one by adding them, saturated; a change of
     * rate holds a source frame rather than blending two -- output frame j is
     * source frame floor((j + 1/2) * from / to) going down, and the nearest,
     * a tie to the earlier, going up -- so every output sample is one the
     * source had. Frames are counted across calls (`carry`: output frames made
     * and source frames passed so far), so a stream converted a piece at a
     * time joins up.
     *
     * Read where the program's samples lie and written straight to its
     * destination, a sample at a time: the sound is never an array of the host's.
     *
     * @param {number} sourceAt @param {number} destinationAt
     * @param {WaveFormat} from @param {WaveFormat} to
     * @param {number} frames  source frames given
     * @param {number} room  output frames there is room for
     * @param {{ position: number, base: number }} carry
     * @returns {{ produced: number, consumed: number }}  bytes written, source frames used
     */
    const convertPcm = (sourceAt, destinationAt, from, to, frames, room, carry)=>{
        const inStride = from.channels * (from.bits / 8);
        const outBytes = to.bits / 8;
        /** @param {number} frame @param {number} channel */
        const sample = (frame, channel)=>{
            const at = sourceAt + frame * inStride
                + Math.min(channel, from.channels - 1) * (from.bits / 8);
            return from.bits === 16 ? guest.i16(at) : (guest.u8(at) - 128) << 8;
        };
        /** @param {number} at @param {number} value */
        const put = (at, value)=>{
            const whole = Math.max(-32768, Math.min(32767, Math.round(value)));
            if (to.bits === 16)
            {
                guest.set16(at, whole & 0xffff);
            }
            else
            {
                guest.set8(at, (whole >> 8) + 128);
            }
        };
        /**
         * The source frame, counted from the stream's start, output frame j holds.
         *
         * @param {number} j
         */
        const held = from.rate === to.rate ? (/** @type {number} */ j)=>j
            : from.rate > to.rate
                ? (/** @type {number} */ j)=>Math.floor(((2 * j + 1) * from.rate) / (2 * to.rate))
                : (/** @type {number} */ j)=>Math.floor((2 * j * from.rate + to.rate - 1)
                    / (2 * to.rate));
        let made = 0;
        let position = carry.position;
        while (made < room)
        {
            const frame = held(position) - carry.base;
            if (frame >= frames)
            {
                break;
            }
            const source = Math.max(0, frame);
            const left = sample(source, 0);
            const right = sample(source, 1);
            const values = to.channels === 1 && from.channels === 2
                ? [left + right] : to.channels === 2 ? [left, right] : [left];
            values.forEach((value, channel)=>
                put(destinationAt + (made * to.channels + channel) * outBytes, value));
            made++;
            position++;
        }
        // Every frame given is used up unless the room ran out first: then up to
        // the one the next output frame holds.
        const consumed = made < room ? frames
            : Math.max(0, Math.min(frames, held(position) - carry.base));
        carry.position = position;
        carry.base += consumed;
        return { produced: made * to.channels * outBytes, consumed };
    };

    /**
     * Writes a WAVEFORMATEX for 16-bit (or the asked width) PCM.
     *
     * @param {number} address @param {number} room
     * @param {{ channels: number, rate: number, bits: number }} pcm
     */
    const writePcmFormat = (address, room, pcm)=>{
        const bytes = new Uint8Array(WAVEFORMATEX.SIZE);
        const view = new DataView(bytes.buffer);
        const blockAlign = pcm.channels * (pcm.bits / 8);
        view.setUint16(WAVEFORMATEX.wFormatTag, WAVE_FORMAT_PCM, true);
        view.setUint16(WAVEFORMATEX.nChannels, pcm.channels, true);
        view.setUint32(WAVEFORMATEX.nSamplesPerSec, pcm.rate, true);
        view.setUint32(WAVEFORMATEX.nAvgBytesPerSec, pcm.rate * blockAlign, true);
        view.setUint16(WAVEFORMATEX.nBlockAlign, blockAlign, true);
        view.setUint16(WAVEFORMATEX.wBitsPerSample, pcm.bits, true);
        guest.setBytes(address, bytes.subarray(0, Math.min(room, WAVEFORMATEX.SIZE)));
    };

    /**
     * ACMDRIVERDETAILS in the caller's width and no further than it said.
     *
     * @param {number[]} args @param {boolean} wide
     */
    const driverDetails = ([handle, details, flags], wide)=>{
        // Windows writes as much of the structure as its size says, however
        // little: only one too small to hold its own size is refused.
        if (!details || guest.u32(details) < 4)
        {
            return MMSYSERR_INVALPARAM;
        }
        if ((flags >>> 0) !== 0)
        {
            return MMSYSERR_INVALFLAG;
        }
        const driver = driverOf(handle);
        if (!driver)
        {
            return MMSYSERR_INVALHANDLE;
        }
        const room = guest.u32(details);
        const units = wide ? 2 : 1;
        const size = DETAILS.SIZE
            + DETAIL_STRINGS.reduce((sum, length)=>sum + length, 0) * units;
        const bytes = new Uint8Array(size);
        const view = new DataView(bytes.buffer);
        view.setUint32(DETAILS.cbStruct, Math.min(room, size), true);
        view.setUint32(DETAILS.fccType, fourcc('audc'), true);
        view.setUint32(DETAILS.fccComp, fourcc(driver.comp), true);
        view.setUint16(DETAILS.wMid, driver.mid, true);
        view.setUint16(DETAILS.wPid, driver.pid, true);
        view.setUint32(DETAILS.vdwACM, ACM_VERSION, true);
        view.setUint32(DETAILS.vdwDriver, ACM_VERSION, true);
        view.setUint32(DETAILS.fdwSupport, driver.support, true);
        view.setUint32(DETAILS.cFormatTags, driver.tag === WAVE_FORMAT_PCM ? 1 : 2, true);
        let at = DETAILS.SIZE;
        const texts = [driver.short, driver.long, 'Copyright (C) Microsoft Corp.', '', ''];
        texts.forEach((text, index)=>{
            for (let character = 0; character < text.length; character++)
            {
                bytes[at + character * units] = text.charCodeAt(character) & 0xff;
            }
            at += DETAIL_STRINGS[index] * units;
        });
        guest.setBytes(details, bytes.subarray(0, Math.min(room, size)));
        return MMSYSERR_NOERROR;
    };

    /**
     * @param {number} address @param {string} text @param {number} chars @param {boolean} wide
     */
    const writeName = (address, text, chars, wide)=>{
        const units = wide ? 2 : 1;
        const bytes = new Uint8Array(chars * units);
        for (let index = 0; index < Math.min(text.length, chars - 1); index++)
        {
            bytes[index * units] = text.charCodeAt(index) & 0xff;
        }
        guest.setBytes(address, bytes);
    };

    /**
     * Fills an ACMFORMATDETAILS with one listed format, its WAVEFORMATEX
     * where the caller's pwfx points and no further than cbwfx.
     *
     * @param {number} details @param {ListedFormat} format @param {number} index
     * @param {number} support @param {boolean} wide
     */
    const fillFormatDetails = (details, format, index, support, wide)=>{
        const FORMAT = formatLayout(wide);
        guest.set32(details + FORMAT.dwFormatIndex, index);
        guest.set32(details + FORMAT.dwFormatTag, format.tag);
        guest.set32(details + FORMAT.fdwSupport, support);
        const into = guest.ptr(details + FORMAT.pwfx);
        const room = Math.max(guest.u32(details + FORMAT.cbwfx), format.tag === WAVE_FORMAT_PCM
            ? PCMWAVEFORMAT_SIZE : WAVEFORMATEX.SIZE);
        guest.setBytes(into, format.bytes.subarray(0, Math.min(room, format.bytes.length)));
        if (guest.u32(details + FORMAT.cbStruct) > FORMAT.szFormat)
        {
            writeName(details + FORMAT.szFormat, format.name, FORMAT_NAME_CHARS, wide);
        }
    };

    /**
     * acmFormatEnum: the formats of one driver, or of every driver when none
     * is named, that the filter flags let through, each to the program's
     * callback with the details filled.
     *
     * @param {number[]} args @param {boolean} wide
     */
    const formatEnum = ([handle, details, callback, instance, flags], wide)=>{
        const FORMAT = formatLayout(wide);
        if (!details || !callback
            || guest.u32(details + FORMAT.cbStruct) < FORMAT.SIZE
            || guest.ptr(details + FORMAT.pwfx) === 0
            || guest.u32(details + FORMAT.fdwSupport) !== 0)
        {
            return MMSYSERR_INVALPARAM;
        }
        const drivers = (handle >>> 0) === 0 ? allDrivers() : [driverOf(handle)];
        if (drivers.some(driver=>!driver))
        {
            return MMSYSERR_INVALHANDLE;
        }
        if (guest.u32(details + FORMAT.cbwfx)
            < largestFormat(/** @type {ReturnType<typeof allDrivers>} */ (drivers)))
        {
            return MMSYSERR_INVALPARAM;
        }
        const wanted = readFormat(guest.ptr(details + FORMAT.pwfx));
        /** @param {ListedFormat} format */
        const passes = format=>!wanted
            || (((flags & ACM_FORMATENUMF_WFORMATTAG) === 0 || format.tag === wanted.tag)
                && ((flags & ACM_FORMATENUMF_NCHANNELS) === 0
                    || format.channels === wanted.channels)
                && ((flags & ACM_FORMATENUMF_NSAMPLESPERSEC) === 0 || format.rate === wanted.rate)
                && ((flags & ACM_FORMATENUMF_WBITSPERSAMPLE) === 0 || format.bits === wanted.bits));
        const run = host.callGuest;
        if (!run)
        {
            return MMSYSERR_NOERROR;
        }
        const thread = host.currentThread?.();
        return (async()=>{
            for (const driver of /** @type {ReturnType<typeof allDrivers>} */ (drivers))
            {
                for (const tag of tagsOf(driver))
                {
                    for (const [index, format] of tag.formats.entries())
                    {
                        if (!passes(format))
                        {
                            continue;
                        }
                        fillFormatDetails(details, format, index, driver.support, wide);
                        const more = await run(callback,
                            [driver.id, details, instance, driver.support], thread);
                        if ((more | 0) === 0)
                        {
                            return MMSYSERR_NOERROR;
                        }
                    }
                }
            }
            return MMSYSERR_NOERROR;
        })();
    };


    /**
     * acmFormatTagEnum: each tag of one driver, or of every driver when none
     * is named, to the program's callback with ACMFORMATTAGDETAILS filled.
     *
     * @param {number[]} args @param {boolean} wide
     */
    const formatTagEnum = ([handle, details, callback, instance, flags], wide)=>{
        if (!details || !callback
            || guest.u32(details + TAG_DETAILS.cbStruct) < TAG_DETAILS.szFormatTag
                + TAG_DETAILS.NAME_CHARS * (wide ? 2 : 1))
        {
            return MMSYSERR_INVALPARAM;
        }
        if ((flags >>> 0) !== 0)
        {
            return MMSYSERR_INVALFLAG;
        }
        const drivers = (handle >>> 0) === 0 ? allDrivers() : [driverOf(handle)];
        if (drivers.some(driver=>!driver))
        {
            return MMSYSERR_INVALHANDLE;
        }
        const run = host.callGuest;
        if (!run)
        {
            return MMSYSERR_NOERROR;
        }
        const thread = host.currentThread?.();
        return (async()=>{
            for (const driver of /** @type {ReturnType<typeof allDrivers>} */ (drivers))
            {
                for (const [index, tag] of tagsOf(driver).entries())
                {
                    guest.set32(details + TAG_DETAILS.dwFormatTagIndex, index);
                    guest.set32(details + TAG_DETAILS.dwFormatTag, tag.tag);
                    guest.set32(details + TAG_DETAILS.cbFormatSize, Math.max(...tag.formats
                        .map(format=>format.bytes.length)));
                    guest.set32(details + TAG_DETAILS.fdwSupport, driver.support);
                    guest.set32(details + TAG_DETAILS.cStandardFormats, tag.formats.length);
                    writeName(details + TAG_DETAILS.szFormatTag, tag.name, TAG_DETAILS.NAME_CHARS,
                        wide);
                    const more = await run(callback,
                        [driver.id, details, instance, driver.support], thread);
                    if ((more | 0) === 0)
                    {
                        return MMSYSERR_NOERROR;
                    }
                }
            }
            return MMSYSERR_NOERROR;
        })();
    };

    /**
     * acmFormatTagDetails: a driver's tag by index, by tag, or the tag whose
     * format is largest.
     *
     * @param {number[]} args @param {boolean} wide
     */
    const formatTagDetails = ([handle, details, flags], wide)=>{
        if (!details || guest.u32(details + TAG_DETAILS.cbStruct) < TAG_DETAILS.szFormatTag)
        {
            return MMSYSERR_INVALPARAM;
        }
        const tags = ((handle >>> 0) === 0 ? allDrivers() : [driverOf(handle)])
            .flatMap(driver=>(driver ? tagsOf(driver).map(tag=>({ ...tag, driver })) : []));
        const query = flags & 0xf;
        let found;
        if (query === ACM_FORMATTAGDETAILSF_INDEX)
        {
            found = tags[guest.u32(details + TAG_DETAILS.dwFormatTagIndex)];
        }
        else if (query === ACM_FORMATTAGDETAILSF_FORMATTAG)
        {
            found = tags.find(tag=>tag.tag === guest.u32(details + TAG_DETAILS.dwFormatTag));
        }
        else if (query === ACM_FORMATTAGDETAILSF_LARGESTSIZE)
        {
            const asked = guest.u32(details + TAG_DETAILS.dwFormatTag);
            found = tags.filter(tag=>asked === 0 || tag.tag === asked).sort(
                (a, b)=>b.formats[0].bytes.length - a.formats[0].bytes.length)[0];
        }
        else
        {
            return MMSYSERR_INVALFLAG;
        }
        if (!found)
        {
            return ACMERR_NOTPOSSIBLE;
        }
        guest.set32(details + TAG_DETAILS.dwFormatTagIndex, tagsOf(found.driver)
            .findIndex(tag=>tag.tag === found.tag));
        guest.set32(details + TAG_DETAILS.dwFormatTag, found.tag);
        guest.set32(details + TAG_DETAILS.cbFormatSize, found.formats[0].bytes.length);
        guest.set32(details + TAG_DETAILS.fdwSupport, found.driver.support);
        guest.set32(details + TAG_DETAILS.cStandardFormats, found.formats.length);
        if (guest.u32(details + TAG_DETAILS.cbStruct) > TAG_DETAILS.szFormatTag)
        {
            writeName(details + TAG_DETAILS.szFormatTag, found.name, TAG_DETAILS.NAME_CHARS, wide);
        }
        return MMSYSERR_NOERROR;
    };

    /**
     * acmFormatDetails: a driver's format of a tag by index, or the name of
     * the format the caller holds.
     *
     * @param {number[]} args @param {boolean} wide
     */
    const formatDetails = ([handle, details, flags], wide)=>{
        const FORMAT = formatLayout(wide);
        const tag = !details ? 0 : guest.u32(details + FORMAT.dwFormatTag);
        // WAVE_FORMAT_UNKNOWN names no tag to look a format up in.
        if (!details
            || guest.u32(details + FORMAT.cbStruct) < FORMAT.SIZE
            || guest.ptr(details + FORMAT.pwfx) === 0 || tag === WAVE_FORMAT_UNKNOWN
            || guest.u32(details + FORMAT.fdwSupport) !== 0
            || guest.u32(details + FORMAT.cbwfx) < PCMWAVEFORMAT_SIZE)
        {
            return MMSYSERR_INVALPARAM;
        }
        if ((flags & 0xf) === ACM_FORMATDETAILSF_FORMAT
            && (readFormat(guest.ptr(details + FORMAT.pwfx))?.tag ?? 0) === WAVE_FORMAT_UNKNOWN)
        {
            return MMSYSERR_INVALPARAM;
        }
        const listed = ((handle >>> 0) === 0 ? allDrivers() : [driverOf(handle)])
            .flatMap(driver=>(driver ? tagsOf(driver) : []))
            .find(entry=>entry.tag === tag);
        if (!listed)
        {
            return ACMERR_NOTPOSSIBLE;
        }
        if ((flags & 0xf) === ACM_FORMATDETAILSF_INDEX)
        {
            const index = guest.u32(details + FORMAT.dwFormatIndex);
            const format = listed.formats[index];
            if (!format)
            {
                return MMSYSERR_INVALPARAM;
            }
            fillFormatDetails(details, format, index, ACMDRIVERDETAILS_SUPPORTF_CODEC, wide);
            return MMSYSERR_NOERROR;
        }
        if ((flags & 0xf) === ACM_FORMATDETAILSF_FORMAT)
        {
            const held = readFormat(guest.ptr(details + FORMAT.pwfx));
            const format = listed.formats.find(candidate=>held
                && candidate.channels === held.channels
                && candidate.rate === held.rate && candidate.bits === held.bits);
            writeName(details + FORMAT.szFormat, format?.name ?? '',
                FORMAT_NAME_CHARS, wide);
            return format ? MMSYSERR_NOERROR : ACMERR_NOTPOSSIBLE;
        }
        return MMSYSERR_INVALFLAG;
    };

    /**
     * The calls no driver here takes.
     *
     * @param {string[]} signatures  each by its name, or the names of both its spellings
     */
    const unsupported = signatures=>Object.fromEntries(signatures.flatMap(
        sig=>namesOf(partsOf(sig).name).map(name=>[name,
            { sig, handler: ()=>MMSYSERR_NOTSUPPORTED }])));

    /** @type {Record<string, { argBytes?: number, sig?: string, handler: (args: number[]) => any }>} */
    const functions = {
        acmGetVersion: { sig: 'DWORD acmGetVersion(void)', handler: ()=>ACM_VERSION },

        acmMetrics: {
            sig: 'MMRESULT acmMetrics(HACMOBJ hao, UINT uMetric, LPVOID pMetric)',
            handler: ([object, metric, out])=>{
                const named = (object >>> 0) === 0 ? null
                    : driverOf(object) ?? (streams.has(object >>> 0) ? 'stream' : null);
                if ((object >>> 0) !== 0 && named === null)
                {
                    return MMSYSERR_INVALHANDLE;
                }
                if (!out)
                {
                    return MMSYSERR_INVALPARAM;
                }
                const drivers = allDrivers();
                const codecs = drivers.filter(
                    driver=>driver.support & ACMDRIVERDETAILS_SUPPORTF_CODEC);
                /** @type {Record<number, number>} */
                const counts = {
                    [METRIC.COUNT_DRIVERS]: drivers.length,
                    [METRIC.COUNT_CODECS]: codecs.length,
                    [METRIC.COUNT_CONVERTERS]: drivers.length - codecs.length,
                    [METRIC.COUNT_FILTERS]: 0,
                    [METRIC.COUNT_DISABLED]: 0,
                    [METRIC.COUNT_HARDWARE]: 0,
                    [METRIC.COUNT_LOCAL_DRIVERS]: 0,
                    [METRIC.COUNT_LOCAL_CODECS]: 0,
                    [METRIC.COUNT_LOCAL_CONVERTERS]: 0,
                    [METRIC.COUNT_LOCAL_FILTERS]: 0,
                    [METRIC.COUNT_LOCAL_DISABLED]: 0,
                    // The driver's own largest format, or the largest of any.
                    [METRIC.MAX_SIZE_FORMAT]: largestFormat(named && named !== 'stream'
                        ? [named] : drivers),
                    [METRIC.MAX_SIZE_FILTER]: 0,
                };
                if (metric === METRIC.DRIVER_SUPPORT || metric === METRIC.DRIVER_PRIORITY)
                {
                    const driver = driverOf(object);
                    if (!driver)
                    {
                        return MMSYSERR_INVALHANDLE;
                    }
                    guest.set32(out, metric === METRIC.DRIVER_SUPPORT
                        ? driver.support : drivers.findIndex(one=>one.id === driver.id) + 1);
                    return MMSYSERR_NOERROR;
                }
                if (counts[metric] === undefined)
                {
                    return MMSYSERR_NOTSUPPORTED;
                }
                guest.set32(out, counts[metric]);
                return MMSYSERR_NOERROR;
            },
        },

        /**
         * Each driver's id and support flags to the program's callback, which
         * is guest code, until it answers FALSE.
         */
        acmDriverEnum: {
            sig: 'MMRESULT acmDriverEnum(ACMDRIVERENUMCB fnCallback, DWORD_PTR dwInstance, '
                + 'DWORD fdwEnum)',
            handler: ([callback, instance])=>{
                if (!callback)
                {
                    return MMSYSERR_INVALPARAM;
                }
                const run = host.callGuest;
                if (!run)
                {
                    return MMSYSERR_NOERROR;
                }
                const thread = host.currentThread?.();
                return (async()=>{
                    for (const driver of allDrivers())
                    {
                        const more = await run(callback,
                            [driver.id, instance, driver.support], thread);
                        if ((more | 0) === 0)
                        {
                            break;
                        }
                    }
                    return MMSYSERR_NOERROR;
                })();
            },
        },
        acmDriverOpen: {
            sig: 'MMRESULT acmDriverOpen(LPHACMDRIVER phad, HACMDRIVERID hadid, DWORD fdwOpen)',
            handler: ([out, id, flags])=>{
                if (!out)
                {
                    return MMSYSERR_INVALPARAM;
                }
                if ((flags >>> 0) !== 0)
                {
                    return MMSYSERR_INVALFLAG;
                }
                const driver = allDrivers().find(candidate=>candidate.id === (id >>> 0));
                if (!driver)
                {
                    return MMSYSERR_INVALHANDLE;
                }
                const handle = nextDriver++;
                opened.set(handle, driver);
                guest.setPtr(out, handle);
                return MMSYSERR_NOERROR;
            },
        },
        acmDriverClose: {
            sig: 'MMRESULT acmDriverClose(HACMDRIVER had, DWORD fdwClose)',
            handler: ([handle, flags])=>{
                if (!opened.has(handle >>> 0))
                {
                    return MMSYSERR_INVALHANDLE;
                }
                if ((flags >>> 0) !== 0)
                {
                    return MMSYSERR_INVALFLAG;
                }
                opened.delete(handle >>> 0);
                return MMSYSERR_NOERROR;
            },
        },
        acmDriverID: {
            sig: 'MMRESULT acmDriverID(HACMOBJ hao, LPHACMDRIVERID phadid, DWORD fdwDriverID)',
            handler: ([object, out, flags])=>{
                const driver = driverOf(object);
                if (!driver)
                {
                    return MMSYSERR_INVALHANDLE;
                }
                if (!out)
                {
                    return MMSYSERR_INVALPARAM;
                }
                if ((flags >>> 0) !== 0)
                {
                    return MMSYSERR_INVALFLAG;
                }
                guest.setPtr(out, driver.id);
                return MMSYSERR_NOERROR;
            },
        },
        ...unsupported([
            'MMRESULT acmDriverAddA/W(LPHACMDRIVERID phadid, HINSTANCE hinstModule, LPARAM lParam, '
                + 'DWORD dwPriority, DWORD fdwAdd)',
            'LRESULT acmDriverMessage(HACMDRIVER had, UINT uMsg, LPARAM lParam1, LPARAM lParam2)',
            'MMRESULT acmDriverPriority(HACMDRIVERID hadid, DWORD dwPriority, DWORD fdwPriority)',
            'MMRESULT acmDriverRemove(HACMDRIVERID hadid, DWORD fdwRemove)',
            'MMRESULT acmStreamMessage(HACMSTREAM has, UINT uMsg, LPARAM lParam1, LPARAM lParam2)',
            'MMRESULT acmFormatChooseA/W(LPACMFORMATCHOOSEA pafmtc)',
            'MMRESULT acmFilterChooseA/W(LPACMFILTERCHOOSEA pafltrc)',
            'MMRESULT acmFilterDetailsA/W(HACMDRIVER had, LPACMFILTERDETAILSA pafd, '
                + 'DWORD fdwDetails)',
            'MMRESULT acmFilterEnumA/W(HACMDRIVER had, LPACMFILTERDETAILSA pafd, '
                + 'ACMFILTERENUMCBA fnCallback, DWORD_PTR dwInstance, DWORD fdwEnum)',
            'MMRESULT acmFilterTagDetailsA/W(HACMDRIVER had, LPACMFILTERTAGDETAILSA paftd, '
                + 'DWORD fdwDetails)',
            'MMRESULT acmFilterTagEnumA/W(HACMDRIVER had, LPACMFILTERTAGDETAILSA paftd, '
                + 'ACMFILTERTAGENUMCBA fnCallback, DWORD_PTR dwInstance, DWORD fdwEnum)',
        ]),

        /**
         * What the driver would turn the source into, with whatever of the
         * destination the flags say the caller has fixed; with no driver,
         * what the first that can would. Each driver suggests only what it
         * converts: a codec decodes its own format to 16-bit PCM of the same
         * rate and channels (the codecs here decode and do not encode, so PCM
         * given to one is not possible), and only the PCM converter turns PCM
         * into PCM -- a codec asked for its own tag back is not possible.
         */
        acmFormatSuggest: {
            sig: 'MMRESULT acmFormatSuggest(HACMDRIVER had, LPWAVEFORMATEX pwfxSrc, '
                + 'LPWAVEFORMATEX pwfxDst, DWORD cbwfxDst, DWORD fdwSuggest)',
            handler: ([handle, source, destination, room, flags])=>{
                const from = readFormat(source);
                if (!from || !destination)
                {
                    return MMSYSERR_INVALPARAM;
                }
                if (((flags >>> 0) & ~ACM_FORMATSUGGESTF_TYPEMASK) !== 0)
                {
                    return MMSYSERR_INVALFLAG;
                }
                const named = (handle >>> 0) === 0 ? null : driverOf(handle);
                if ((handle >>> 0) !== 0 && !named)
                {
                    return MMSYSERR_INVALHANDLE;
                }
                const candidates = named ? [named] : allDrivers();
                const fixed = readFormat(destination);
                const tag = (flags & ACM_FORMATSUGGESTF_WFORMATTAG) && fixed
                    ? fixed.tag : WAVE_FORMAT_PCM;
                // Room for the largest format of the tag asked for, or of any the
                // driver -- or any driver -- lists when none is; PCM that is PCM
                // already is suggested as itself, and needs only its own room.
                const plainPcm = from.tag === WAVE_FORMAT_PCM && from.channels > 0
                    && from.rate > 0;
                const largest = (flags & ACM_FORMATSUGGESTF_WFORMATTAG)
                    ? Math.max(0, ...candidates.flatMap(driver=>tagsOf(driver))
                        .filter(entry=>entry.tag === tag)
                        .flatMap(entry=>entry.formats.map(format=>format.bytes.length)))
                    : plainPcm ? PCMWAVEFORMAT_SIZE : largestFormat(candidates);
                if (largest === 0)
                {
                    return ACMERR_NOTPOSSIBLE;
                }
                if ((room >>> 0) < largest)
                {
                    return MMSYSERR_INVALPARAM;
                }
                // With no driver named, a source no driver here lists has none to
                // go to at all.
                if (!named && !candidates.some(driver=>tagsOf(driver)
                    .some(entry=>entry.tag === from.tag)))
                {
                    return MMSYSERR_NODRIVER;
                }
                if (tag !== WAVE_FORMAT_PCM || from.channels === 0 || from.rate === 0)
                {
                    return ACMERR_NOTPOSSIBLE;
                }
                const pcm = {
                    channels: (flags & ACM_FORMATSUGGESTF_NCHANNELS) && fixed
                        ? fixed.channels : from.channels,
                    rate: (flags & ACM_FORMATSUGGESTF_NSAMPLESPERSEC) && fixed
                        ? fixed.rate : from.rate,
                    bits: (flags & ACM_FORMATSUGGESTF_WBITSPERSAMPLE) && fixed
                        ? fixed.bits : from.tag === WAVE_FORMAT_PCM ? from.bits : 16,
                };
                // A driver converts from its own tag; the PCM converter's is PCM.
                if (named && named.tag !== from.tag)
                {
                    return ACMERR_NOTPOSSIBLE;
                }
                if (!convertible(from, { ...pcm, tag, blockAlign: 0, samplesPerBlock: 0,
                    coefficients: [] }))
                {
                    return ACMERR_NOTPOSSIBLE;
                }
                writePcmFormat(destination, room, pcm);
                return MMSYSERR_NOERROR;
            },
        },

        acmStreamOpen: {
            sig: 'MMRESULT acmStreamOpen(LPHACMSTREAM phas, HACMDRIVER had, '
                + 'LPWAVEFORMATEX pwfxSrc, LPWAVEFORMATEX pwfxDst, LPWAVEFILTER pwfltr, '
                + 'DWORD_PTR dwCallback, DWORD_PTR dwInstance, DWORD fdwOpen)',
            handler: ([out, , source, destination, filter, , , flags])=>{
                const from = readFormat(source);
                const to = readFormat(destination);
                if (!from || !to || filter !== 0)
                {
                    return MMSYSERR_INVALPARAM;
                }
                if (!convertible(from, to))
                {
                    host.divergence?.('acmStreamOpen', `no driver here converts ${describe(from)}`
                        + ` to ${describe(to)}`);
                    return ACMERR_NOTPOSSIBLE;
                }
                if ((flags & ACM_STREAMOPENF_QUERY) !== 0)
                {
                    return MMSYSERR_NOERROR;
                }
                if (!out)
                {
                    return MMSYSERR_INVALPARAM;
                }
                const handle = nextStream++;
                streams.set(handle, { from, to, carry: { position: 0, base: 0 },
                    codec: codecFor(from.tag)?.open(from, to) });
                guest.setPtr(out, handle);
                return MMSYSERR_NOERROR;
            },
        },
        acmStreamClose: {
            sig: 'MMRESULT acmStreamClose(HACMSTREAM has, DWORD fdwClose)',
            handler: ([handle])=>{
                const stream = streams.get(handle >>> 0);
                if (!stream)
                {
                    return MMSYSERR_INVALHANDLE;
                }
                streams.delete(handle >>> 0);
                stream.codec?.close?.();
                return MMSYSERR_NOERROR;
            },
        },
        /**
         * From the source, what it converts to; from the destination, the
         * source that fills it. ADPCM goes in whole blocks.
         */
        acmStreamSize: {
            sig: 'MMRESULT acmStreamSize(HACMSTREAM has, DWORD cbInput, LPDWORD pdwOutputBytes, '
                + 'DWORD fdwSize)',
            handler: ([handle, input, out, flags])=>{
                const stream = streams.get(handle >>> 0);
                if (!stream)
                {
                    return MMSYSERR_INVALHANDLE;
                }
                if (!out)
                {
                    return MMSYSERR_INVALPARAM;
                }
                const { from, to } = stream;
                const toDestination = (flags & ACM_STREAMSIZEF_DESTINATION) === 0;
                // From the destination, a source that converts into it: a
                // caller sizes its reads by it and feeds that much each time,
                // and one that never reads back cbSrcLengthUsed loses whatever
                // did not fit.
                let size;
                if (stream.codec)
                {
                    size = stream.codec.size(input >>> 0, toDestination);
                }
                else if (from.tag === WAVE_FORMAT_PCM)
                {
                    const inFrame = from.channels * (from.bits / 8);
                    const outFrame = to.channels * (to.bits / 8);
                    size = toDestination
                        ? Math.floor(Math.floor(input / inFrame) * to.rate / from.rate) * outFrame
                        : Math.floor(Math.floor(input / outFrame) * from.rate / to.rate) * inFrame;
                }
                else
                {
                    size = toDestination ? Math.floor(input / from.blockAlign) * blockOutput(from)
                        : Math.floor(input / blockOutput(from)) * from.blockAlign;
                }
                if (size === 0 && !toDestination && from.tag !== WAVE_FORMAT_PCM)
                {
                    // Not one block or frame fits: Windows' codecs say so
                    // rather than hand back a source of nothing.
                    return ACMERR_NOTPOSSIBLE;
                }
                guest.set32(out, size);
                return MMSYSERR_NOERROR;
            },
        },
        acmStreamPrepareHeader: {
            sig: 'MMRESULT acmStreamPrepareHeader(HACMSTREAM has, LPACMSTREAMHEADER pash, DWORD)',
            handler: ([handle, header])=>{
                if (!streams.has(handle >>> 0))
                {
                    return MMSYSERR_INVALHANDLE;
                }
                if (!header || guest.u32(header + HEADER.cbStruct) < HEADER.SIZE)
                {
                    return MMSYSERR_INVALPARAM;
                }
                const status = guest.u32(header + HEADER.fdwStatus);
                guest.set32(header + HEADER.fdwStatus, (status | ACMSTREAMHEADER_STATUSF_PREPARED)
                    & ~(ACMSTREAMHEADER_STATUSF_DONE | ACMSTREAMHEADER_STATUSF_INQUEUE));
                return MMSYSERR_NOERROR;
            },
        },
        acmStreamUnprepareHeader: {
            sig: 'MMRESULT acmStreamUnprepareHeader(HACMSTREAM has, LPACMSTREAMHEADER pash, DWORD)',
            handler: ([handle, header])=>{
                if (!streams.has(handle >>> 0))
                {
                    return MMSYSERR_INVALHANDLE;
                }
                if (!header)
                {
                    return MMSYSERR_INVALPARAM;
                }
                const status = guest.u32(header + HEADER.fdwStatus);
                if ((status & ACMSTREAMHEADER_STATUSF_PREPARED) === 0)
                {
                    return ACMERR_UNPREPARED;
                }
                guest.set32(header + HEADER.fdwStatus, status & ~ACMSTREAMHEADER_STATUSF_PREPARED);
                return MMSYSERR_NOERROR;
            },
        },
        /**
         * As much of the source as fits the destination, ADPCM in whole
         * blocks, done in the call: the header says how much of each was used.
         */
        acmStreamConvert: {
            sig: 'MMRESULT acmStreamConvert(HACMSTREAM has, LPACMSTREAMHEADER pash, '
                + 'DWORD fdwConvert)',
            handler: ([handle, header])=>{
                const stream = streams.get(handle >>> 0);
                if (!stream)
                {
                    return MMSYSERR_INVALHANDLE;
                }
                if (!header)
                {
                    return MMSYSERR_INVALPARAM;
                }
                const status = guest.u32(header + HEADER.fdwStatus);
                if ((status & ACMSTREAMHEADER_STATUSF_PREPARED) === 0)
                {
                    return ACMERR_UNPREPARED;
                }
                const { from, to } = stream;
                const sourceAt = guest.ptr(header + HEADER.pbSrc);
                const sourceLength = guest.u32(header + HEADER.cbSrcLength);
                const destinationAt = guest.ptr(header + HEADER.pbDst);
                const destinationLength = guest.u32(header + HEADER.cbDstLength);
                let used;
                let produced;
                if (stream.codec)
                {
                    const converted = stream.codec.convert(sourceAt, sourceLength, destinationAt,
                        destinationLength);
                    used = converted.consumed;
                    produced = converted.produced;
                }
                else if (from.tag === WAVE_FORMAT_PCM)
                {
                    const inFrame = from.channels * (from.bits / 8);
                    const outFrame = to.channels * (to.bits / 8);
                    const frames = Math.floor(sourceLength / inFrame);
                    const converted = convertPcm(sourceAt, destinationAt, from, to, frames,
                        Math.floor(destinationLength / outFrame), stream.carry);
                    used = converted.consumed * inFrame;
                    produced = converted.produced;
                }
                else
                {
                    const blocks = Math.min(Math.floor(sourceLength / from.blockAlign),
                        Math.floor(destinationLength / blockOutput(from)));
                    used = blocks * from.blockAlign;
                    // Each block read where it lies, each sample written to its place.
                    const perBlock = from.samplesPerBlock * from.channels;
                    const ima = from.tag === WAVE_FORMAT_IMA_ADPCM;
                    const state = adpcmState(from.channels, ima);
                    let base = destinationAt;
                    /** @param {number} index @param {number} sample */
                    const put = (index, sample)=>guest.set16(base + index * 2, sample & 0xffff);
                    for (let block = 0; block < blocks; block++)
                    {
                        const at = sourceAt + block * from.blockAlign;
                        const bytes = guestFields(guest, at, from.blockAlign);
                        if (ima)
                        {
                            decodeImaBlock(bytes, from.channels, from.samplesPerBlock, put, state);
                        }
                        else
                        {
                            decodeMsBlock(bytes, from.channels, from.samplesPerBlock,
                                from.coefficients, put, state);
                        }
                        base += perBlock * 2;
                    }
                    produced = blocks * perBlock * 2;
                }
                guest.set32(header + HEADER.cbSrcLengthUsed, used);
                guest.set32(header + HEADER.cbDstLengthUsed, produced);
                guest.set32(header + HEADER.fdwStatus, (status | ACMSTREAMHEADER_STATUSF_DONE)
                    & ~ACMSTREAMHEADER_STATUSF_INQUEUE);
                return MMSYSERR_NOERROR;
            },
        },
        /** Nothing is ever pending. */
        acmStreamReset: {
            sig: 'MMRESULT acmStreamReset(HACMSTREAM has, DWORD fdwReset)',
            handler: ([handle])=>(streams.has(handle >>> 0)
                ? MMSYSERR_NOERROR : MMSYSERR_INVALHANDLE),
        },
        ...paired(guest, {
            acmDriverDetails: {
                text: true,
                sig: 'MMRESULT acmDriverDetails(HACMDRIVERID hadid, LPACMDRIVERDETAILSA/W padd, '
                    + 'DWORD fdwDetails)',
                handler: (args, text)=>driverDetails(args, text.wide),
            },
            acmFormatEnum: {
                text: true,
                sig: 'MMRESULT acmFormatEnum(HACMDRIVER had, LPACMFORMATDETAILSA/W pafd, '
                    + 'ACMFORMATENUMCBA/W fnCallback, DWORD_PTR dwInstance, DWORD fdwEnum)',
                handler: (args, text)=>formatEnum(args, text.wide),
            },
            acmFormatTagEnum: {
                text: true,
                sig: 'MMRESULT acmFormatTagEnum(HACMDRIVER had, LPACMFORMATTAGDETAILSA/W paftd, '
                    + 'ACMFORMATTAGENUMCBA/W fnCallback, DWORD_PTR dwInstance, DWORD fdwEnum)',
                handler: (args, text)=>formatTagEnum(args, text.wide),
            },
            acmFormatTagDetails: {
                text: true,
                sig: 'MMRESULT acmFormatTagDetails(HACMDRIVER had, '
                    + 'LPACMFORMATTAGDETAILSA/W paftd, DWORD fdwDetails)',
                handler: (args, text)=>formatTagDetails(args, text.wide),
            },
            acmFormatDetails: {
                text: true,
                sig: 'MMRESULT acmFormatDetails(HACMDRIVER had, LPACMFORMATDETAILSA/W pafd, '
                    + 'DWORD fdwDetails)',
                handler: (args, text)=>formatDetails(args, text.wide),
            },
        }),
    };
    return functions;
}
