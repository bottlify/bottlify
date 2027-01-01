/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The MPEG Layer-3 decoder Windows installs in the Audio Compression
 * Manager, which a sound engine of the era finds there: it enumerates the
 * drivers, asks for one that lists WAVE_FORMAT_MPEGLAYER3 and decodes its MP3
 * WAVs through a stream. An engine that finds no such driver may refuse to
 * start its sound at all, the uncompressed effects included.
 *
 * A stream decodes in place: each frame from the program's source buffer
 * where it lies, into a region of guest memory the stream owns, and from
 * there into the program's destination. Held between calls, in the guest, is
 * only what the calls leave over: a frame cut at the source's end, frames
 * whose samples did not fit, and the samples of one frame.
 */

import { scanFrames, id3Length } from './mp3.js';
import { resetLayer3, LAYER3_STATE_BYTES } from './layer3.js';

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_MPEGLAYER3 = 0x55;

/** MPEGLAYER3WAVEFORMAT's fields after WAVEFORMATEX, at their offsets in the extension. */
const MPEGLAYER3 = Object.freeze({ wID: 0, fdwFlags: 2, nBlockSize: 6, nFramesPerBlock: 8,
    nCodecDelay: 10, SIZE: 12 });
const MPEGLAYER3_ID_MPEG = 1;
const MPEGLAYER3_FLAG_PADDING_OFF = 2;
/** The decoder delay the Windows codec states for its formats. */
const CODEC_DELAY = 1393;

/** The most samples one frame holds: MPEG-1, two channels. */
const FRAME_SAMPLES = 1152 * 2;
/**
 * A stream's region: one frame's samples, the decoder's state, and room for
 * what a call leaves over; aligned to its size, so it lies whole in one of
 * the guest's 64 KiB frames and its views are the bytes themselves.
 */
const REGION_BYTES = 0x8000;
const STATE_AT = FRAME_SAMPLES * 2;
const PENDING_AT = STATE_AT + LAYER3_STATE_BYTES;

/** Samples per channel a frame carries: MPEG-1 rates, and the halved ones after it. */
/** @param {number} rate */
const samplesPerFrame = rate=>(rate >= 32000 ? 1152 : 576);

/**
 * The formats the driver lists: each rate MPEG audio has, mono and stereo, at
 * a bit rate typical of it.
 *
 * @returns {{ tag: number, channels: number, rate: number, bits: number,
 *     bytes: Uint8Array, name: string }[]}
 */
function listFormats(){
    const formats = [];
    for (const rate of [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000])
    {
        for (const channels of [1, 2])
        {
            const kbps = (rate >= 32000 ? 64 : rate >= 16000 ? 32 : 8) * channels;
            const bytes = new Uint8Array(18 + MPEGLAYER3.SIZE);
            const view = new DataView(bytes.buffer);
            view.setUint16(0, WAVE_FORMAT_MPEGLAYER3, true);
            view.setUint16(2, channels, true);
            view.setUint32(4, rate, true);
            view.setUint32(8, kbps * 1000 / 8, true);
            view.setUint16(12, 1, true);
            view.setUint16(14, 0, true);
            view.setUint16(16, MPEGLAYER3.SIZE, true);
            view.setUint16(18 + MPEGLAYER3.wID, MPEGLAYER3_ID_MPEG, true);
            view.setUint32(18 + MPEGLAYER3.fdwFlags, MPEGLAYER3_FLAG_PADDING_OFF, true);
            view.setUint16(18 + MPEGLAYER3.nBlockSize,
                Math.floor(samplesPerFrame(rate) / 8 * kbps * 1000 / rate), true);
            view.setUint16(18 + MPEGLAYER3.nFramesPerBlock, 1, true);
            view.setUint16(18 + MPEGLAYER3.nCodecDelay, CODEC_DELAY, true);
            formats.push({ tag: WAVE_FORMAT_MPEGLAYER3, channels, rate, bits: 0, bytes,
                name: `${kbps} kBit/s, ${rate} Hz, ${channels === 1 ? 'Mono' : 'Stereo'}` });
        }
    }
    return formats;
}

/**
 * @typedef {Object} Mp3AcmHost
 * @property {(address: number, length: number) => Uint8Array} window
 *           The guest's bytes in place, valid until guest code runs again.
 * @property {(address: number, bytes: Uint8Array) => void} writeBytes
 * @property {(bytes: number, alignment?: number) => number} allocate
 * @property {(address: number) => void} free
 * @property {import('./layer3.js').DecodeLayer3} decode
 * @property {(text: string) => void} [lose]  something the program made that did not happen
 */

/**
 * @param {Mp3AcmHost} host
 * @returns {import('../../win32/msacm32/functions.js').AcmCodec}
 */
export function createMp3AcmCodec(host){
    const { window, writeBytes, allocate, free, decode } = host;
    return {
        tag: WAVE_FORMAT_MPEGLAYER3,
        short: 'MPEG Layer-3 Codec',
        long: 'MPEG Layer-3 Codec (decode only)',
        comp: 'l3ac',
        // MM_FRAUNHOFER_IIS and MM_FHGIIS_MPEGLAYER3_DECODE: Windows' codec is theirs.
        mid: 0xac,
        pid: 9,
        tagName: 'MPEG Layer-3',
        formats: listFormats(),
        // As the Windows codec: decode only, to 16-bit PCM of the stream's
        // own rate and channels.
        converts: (from, to)=>to.tag === WAVE_FORMAT_PCM && to.bits === 16
            && from.rate > 0 && to.rate === from.rate && to.channels === from.channels
            && (from.channels === 1 || from.channels === 2),
        open(from){
            const frameOutput = samplesPerFrame(from.rate) * from.channels * 2;
            // A frame's size, from the format's block size or its byte rate.
            const declared = from.extra && from.extra.length >= MPEGLAYER3.SIZE
                ? new DataView(from.extra.buffer, from.extra.byteOffset)
                    .getUint16(MPEGLAYER3.nBlockSize, true) : 0;
            const frameBytes = Math.max(1, declared || Math.floor(
                samplesPerFrame(from.rate) * (from.averageBytes ?? 0) / from.rate) || 1);

            const region = allocate(REGION_BYTES, REGION_BYTES);
            resetLayer3(window(region + STATE_AT, LAYER3_STATE_BYTES));
            /** Where what a call leaves over is held, how much room that has, and how much is there. */
            let pendingAt = region + PENDING_AT;
            let pendingRoom = REGION_BYTES - PENDING_AT;
            let pendingLength = 0;
            /** The last frame's samples in the region, in bytes, and how many are handed over. */
            let samplesLength = 0;
            let samplesGiven = 0;
            /** Bytes of an ID3 tag at the stream's front still to drop; -1 before the first call. */
            let tag = -1;

            /** @param {number} length */
            const holdRoom = length=>{
                if (length <= pendingRoom)
                {
                    return;
                }
                // ponytail: grows to the most a caller hands in beyond its
                // destination's room, and stays so until the stream closes.
                const room = 2 ** Math.ceil(Math.log2(length));
                const grown = allocate(room);
                writeBytes(grown, window(pendingAt, pendingLength));
                if (pendingAt !== region + PENDING_AT)
                {
                    free(pendingAt);
                }
                pendingAt = grown;
                pendingRoom = room;
            };

            return {
                // As the Windows codec: every byte handed in is taken, a cut
                // frame waits here for the rest of itself, and decoded samples
                // that do not fit the room wait for the next call. A streaming
                // caller that never reads cbSrcLengthUsed refills from where
                // its file read left off, and bytes handed back to it are lost.
                convert(sourceAt, sourceLength, destinationAt, room){
                    let produced = 0;
                    /** What the last frame decoded still holds, as the room allows. */
                    const handOver = ()=>{
                        const count = Math.min(samplesLength - samplesGiven, room - produced);
                        if (count > 0)
                        {
                            writeBytes(destinationAt + produced,
                                window(region + samplesGiven, count));
                            samplesGiven += count;
                            produced += count;
                        }
                    };
                    handOver();

                    if (tag < 0)
                    {
                        tag = id3Length(window(sourceAt, Math.min(sourceLength, 10)));
                    }
                    const skip = Math.min(tag, sourceLength);
                    tag -= skip;
                    // The source where it lies, unless something waits from
                    // before it: then the source goes after that.
                    let workAt = sourceAt + skip;
                    let workLength = sourceLength - skip;
                    if (pendingLength > 0)
                    {
                        holdRoom(pendingLength + workLength);
                        writeBytes(pendingAt + pendingLength, window(workAt, workLength));
                        pendingLength += workLength;
                        workAt = pendingAt;
                        workLength = pendingLength;
                    }
                    const work = window(workAt, workLength);
                    const { frames, next } = scanFrames(work, 0, workLength, true);
                    let used = frames.length > 0 ? 0 : next;
                    for (const { offset, header } of frames)
                    {
                        if (produced >= room)
                        {
                            break;
                        }
                        const pcm = window(region, FRAME_SAMPLES * 2);
                        if (!decode(window(region + STATE_AT, LAYER3_STATE_BYTES),
                            work, offset, header.length,
                            new Int16Array(pcm.buffer, pcm.byteOffset, FRAME_SAMPLES)))
                        {
                            host.lose?.('a frame decoded as silence: its main data reaches back'
                                + ' past what is held, or its code is broken');
                        }
                        samplesLength = header.samples * header.channels * 2;
                        samplesGiven = 0;
                        handOver();
                        used = offset + header.length;
                    }
                    // What is left of the work waits for the next call.
                    const left = workLength - used;
                    if (workAt !== pendingAt)
                    {
                        holdRoom(left);
                    }
                    writeBytes(pendingAt, window(workAt + used, left));
                    pendingLength = left;
                    return { consumed: sourceLength, produced };
                },
                // From the source, room for every frame it can start; from the
                // destination, the whole frames that fit in it. A caller that
                // feeds the source it was told every time decodes no more than
                // its room, so nothing waits here for a call that never comes:
                // rounded up, each call left part of a frame behind and a line
                // lost its last tenth.
                size: (bytes, toDestination)=>(toDestination
                    ? Math.ceil(bytes / frameBytes) * frameOutput
                    : Math.floor(bytes / frameOutput) * frameBytes),
                close(){
                    if (pendingAt !== region + PENDING_AT)
                    {
                        free(pendingAt);
                    }
                    free(region);
                },
            };
        },
    };
}
