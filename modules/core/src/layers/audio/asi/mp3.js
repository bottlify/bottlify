/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * MPEG Layer 3 streams: where the frames are.
 *
 * The decoder (`layer3.js`) is given one whole frame at a time, so a stream has
 * to be cut at frame boundaries before anything can decode it; the cut is
 * made here, from the headers alone.
 */

import { byteOf } from '../../../system/byte-source.js';

/** @typedef {import('../../../system/byte-source.js').ByteSource} Source */

/** Kilobits per second by header index, for layer III. */
const BITRATES_MPEG1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BITRATES_MPEG2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

/** Sample rates by header index, per MPEG version (1, 2, 2.5). */
const RATES = {
    1: [44100, 48000, 32000],
    2: [22050, 24000, 16000],
    2.5: [11025, 12000, 8000],
};

const LAYER_III = 1;
const CHANNEL_MODE_MONO = 3;

/**
 * @typedef {Object} FrameHeader
 * @property {number} version      1, 2 or 2.5
 * @property {number} bitrate      bits per second
 * @property {number} sampleRate
 * @property {number} channels
 * @property {number} length       whole frame, header included, in bytes
 * @property {number} samples      per channel
 */

/** A header to read others into. @returns {FrameHeader} */
// cold: one a reader
const newHeader = ()=>({ version: 1, bitrate: 0, sampleRate: 0, length: 0, samples: 0,
    channels: 0 });

/**
 * Reads the header at `at` into `header`: false where the bytes there are not a layer III frame.
 *
 * @param {Source} bytes @param {number} at @param {FrameHeader} header
 */
export function readFrameHeader(bytes, at, header){
    if (at + 4 > bytes.length || byteOf(bytes, at) !== 0xff)
    {
        return false;
    }
    const flags = byteOf(bytes, at + 1);
    if ((flags & 0xe0) !== 0xe0)
    {
        return false;
    }
    const rates = byteOf(bytes, at + 2);
    const versionBits = (flags >> 3) & 3;
    const layer = (flags >> 1) & 3;
    const bitrateIndex = rates >> 4;
    const rateIndex = (rates >> 2) & 3;
    const padding = (rates >> 1) & 1;
    const mode = byteOf(bytes, at + 3) >> 6;
    if (versionBits === 1 || layer !== LAYER_III || bitrateIndex === 0 || bitrateIndex === 15
        || rateIndex === 3)
    {
        return false;
    }
    header.version = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 2.5;
    header.bitrate = (versionBits === 3 ? BITRATES_MPEG1 : BITRATES_MPEG2)[bitrateIndex] * 1000;
    header.sampleRate = (versionBits === 3 ? RATES[1] : versionBits === 2 ? RATES[2]
        : RATES[2.5])[rateIndex];
    // Layer III has 1152 samples a frame in MPEG-1 and half that afterwards;
    // the slot count follows, which is what the length formula says.
    header.samples = versionBits === 3 ? 1152 : 576;
    header.length = Math.floor((header.samples / 8) * header.bitrate / header.sampleRate)
        + padding;
    header.channels = mode === CHANNEL_MODE_MONO ? 1 : 2;
    return true;
}

/**
 * The header at `at`, or null when the bytes there are not a layer III frame.
 *
 * @param {Source} bytes
 * @param {number} at
 * @returns {FrameHeader | null}
 */
export function parseFrameHeader(bytes, at){
    const header = newHeader();
    return readFrameHeader(bytes, at, header) ? header : null;
}

/**
 * How many bytes of ID3v2 tag stand at the front, zero when none.
 *
 * @param {Source} bytes
 */
export function id3Length(bytes){
    if (bytes.length < 10 || byteOf(bytes, 0) !== 0x49 || byteOf(bytes, 1) !== 0x44
        || byteOf(bytes, 2) !== 0x33)
    {
        return 0;
    }
    const size = ((byteOf(bytes, 6) & 0x7f) << 21) | ((byteOf(bytes, 7) & 0x7f) << 14)
        | ((byteOf(bytes, 8) & 0x7f) << 7) | (byteOf(bytes, 9) & 0x7f);
    const footer = (byteOf(bytes, 5) & 0x10) !== 0 ? 10 : 0;
    return 10 + size + footer;
}

/**
 * @typedef {Object} Frame
 * @property {number} offset   where the frame starts in the stream
 * @property {FrameHeader} header
 */

/**
 * A frame found (`findFrame`): where it starts and its header, and `next`, where the bytes after it
 * are - or, where none was found, where to look on from once more bytes are in.
 *
 * @typedef {{ offset: number, next: number, header: FrameHeader }} Found
 */

/** @returns {Found} */
// cold: one a reader
export const newFound = ()=>({ offset: 0, next: 0, header: newHeader() });

/** The header that confirms the one before it, which nobody keeps. */
const AFTER = newHeader();

/**
 * The first frame that can be confirmed between `from` and `end`, into `found`: false for none.
 *
 * A frame is believed only when the frame it says follows it is a frame too,
 * or the stream ends there: a sync pattern also occurs inside audio data, and
 * a false frame would carry the cut off the grid for the rest of the file. So
 * the last frame of a partial buffer waits for the bytes after it.
 *
 * @param {Source} bytes
 * @param {number} from
 * @param {number} end       how much of `bytes` is filled in
 * @param {boolean} complete whether `end` is the end of the stream
 * @param {Found} found
 */
export function findFrame(bytes, from, end, complete, found){
    let at = from;
    for (; at + 4 <= end; at++)
    {
        if (!readFrameHeader(bytes, at, found.header))
        {
            continue;
        }
        const next = at + found.header.length;
        if (next + 4 > end)
        {
            // Cannot see past it yet. Complete streams take it when it fits.
            if (!complete || next > end)
            {
                break;
            }
        }
        else if (!readFrameHeader(bytes, next, AFTER))
        {
            continue;
        }
        found.offset = at;
        found.next = next;
        return true;
    }
    found.next = at;
    return false;
}

/**
 * The frames that can be confirmed between `from` and `end` (`findFrame`), and where to
 * resume scanning once more bytes are in.
 *
 * @param {Source} bytes @param {number} from @param {number} end @param {boolean} complete
 * @returns {{ frames: Frame[], next: number }}
 */
export function scanFrames(bytes, from, end, complete){
    /** @type {Frame[]} */
    const frames = [];
    let found = newFound();
    while (findFrame(bytes, from, end, complete, found))
    {
        frames.push(found);
        from = found.next;
        found = newFound();
    }
    return { frames, next: found.next };
}

/**
 * Every frame in a whole stream, in order.
 *
 * @param {Source} bytes
 * @returns {Frame[]}
 */
export function splitFrames(bytes){
    return scanFrames(bytes, id3Length(bytes), bytes.length, true).frames;
}
