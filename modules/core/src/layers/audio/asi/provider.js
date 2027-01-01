/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The MPEG Layer 3 provider a sound library of this era loads beside a program.
 *
 * The library scans a directory for providers, loads each with LoadLibrary and
 * expects its DllMain to register two interfaces -- "ASI codec" and
 * "ASI stream" -- through the library's own RIB entry points, then calls the
 * registered functions directly. Nothing is exported; the tables are the
 * whole contract, down to the numbers: the entry types, the attribute tokens
 * and the data subtypes are what the library compares against, so they are
 * the ones the redistributable decoder registers, not ones chosen here.
 *
 * The decoding happens on the host, in place: the library's fetch callback
 * reads the stream straight into a window in a region of guest memory the
 * stream owns, each frame is decoded from there when its samples are asked
 * for, into the same region, and handed to the program's buffer from there.
 * Nothing of the stream is held outside the guest's memory, and no more of
 * it than one frame's samples, the decoder's state and the window.
 */

import { findFrame, id3Length, newFound, readFrameHeader } from './mp3.js';
import { resetLayer3, LAYER3_STATE_BYTES } from './layer3.js';
import { wholeAddress } from '../../../system/address.js';
import { utf8 } from '../../../system/text.js';

/** The provider's file name, which is how the library finds it. */
export const PROVIDER_LIBRARY = 'Mp3dec.asi';
/** Whose entry points the provider registers through. */
const SOUND_LIBRARY = 'mss32.dll';

/** RIB_ENTRY_TYPE, as the library numbers it. */
const RIB_FUNCTION = 0;
const RIB_ATTRIBUTE = 1;
const RIB_PREFERENCE = 2;

/** RIB_DATA_SUBTYPE. */
const RIB_NONE = 0;
const RIB_DEC = 2;
const RIB_HEX = 3;
const RIB_PERCENT = 5;
const RIB_STRING = 7;

/** Attribute tokens: the codec's. */
export const ATTRIB = Object.freeze({
    NAME: -100,
    VERSION: -101,
    INPUT_FILE_TYPES: 0,
    INPUT_WAVE_TAG: 1,
    OUTPUT_FILE_TYPES: 2,
    MAXIMUM_FRAME_SIZE: 3,
    INPUT_BIT_RATE: 4,
    INPUT_SAMPLE_RATE: 5,
    INPUT_SAMPLE_WIDTH: 6,
    INPUT_CHANNELS: 7,
    OUTPUT_BIT_RATE: 8,
    OUTPUT_SAMPLE_RATE: 9,
    OUTPUT_SAMPLE_WIDTH: 10,
    OUTPUT_CHANNELS: 11,
    POSITION: 12,
    PERCENT_DONE: 13,
    MINIMUM_INPUT_BLOCK_SIZE: 14,
    MPEG_VERSION: 15,
    MPEG_LAYER: 16,
    REQUESTED_SAMPLE_RATE: 17,
    REQUESTED_BIT_WIDTH: 18,
    REQUESTED_CHANNELS: 19,
});

const PROVIDER_NAME = 'MSS MPEG Layer 3 Audio Decoder';
const PROVIDER_VERSION = 0x100;
/** A file-type list is a description and a pattern, each NUL-terminated, then a NUL. */
const INPUT_FILE_TYPES = 'MPEG Layer 3 audio files\0*.MP3\0';
const OUTPUT_FILE_TYPES = 'Raw PCM files\0*.RAW\0';
/** WAVE_FORMAT_MPEGLAYER3. */
const INPUT_WAVE_TAG = 0x55;
const MAXIMUM_FRAME_SIZE = 0x1000;
const OUTPUT_SAMPLE_WIDTH = 16;

const ASI_NOERR = 0;
const DLL_PROCESS_ATTACH = 1;
const DLL_PROCESS_DETACH = 0;

/** A RIB_INTERFACE_ENTRY: type, name, token, subtype. */
const ENTRY_SIZE = 16;
/** Compressed bytes are fetched through the guest at most this many at a time. */
const FETCH_CHUNK = 0x10000;
/** How far into a stream the first frame is looked for before giving up on it. */
const OPEN_PROBE_BYTES = 0x40000;
/** The most samples one frame holds: MPEG-1, two channels. */
const FRAME_SAMPLES = 1152 * 2;
/**
 * A stream's region: one frame's samples, the decoder's state, and a window
 * of the compressed stream - a frame and the next header, and room to search.
 */
const REGION_BYTES = 0x8000;
const PCM_AT = 0;
const STATE_AT = FRAME_SAMPLES * 2;
const WINDOW_AT = STATE_AT + LAYER3_STATE_BYTES;
const WINDOW_BYTES = REGION_BYTES - WINDOW_AT;

/**
 * @typedef {Object} TableEntry
 * @property {number} type
 * @property {string} name
 * @property {number | string} token   a function's export name, or an attribute token
 * @property {number} subtype
 */

/** @param {string} name */
const fn = name=>({ type: RIB_FUNCTION, name, token: name, subtype: RIB_NONE });
/** @param {string} name @param {number} token @param {number} subtype */
const attribute = (name, token, subtype)=>({ type: RIB_ATTRIBUTE, name, token, subtype });
/** @param {string} name @param {number} token */
const preference = (name, token)=>({ type: RIB_PREFERENCE, name, token, subtype: RIB_DEC });

/** @type {TableEntry[]} */
const CODEC_TABLE = [
    fn('PROVIDER_query_attribute'),
    attribute('Name', ATTRIB.NAME, RIB_STRING),
    attribute('Version', ATTRIB.VERSION, RIB_HEX),
    attribute('Input file types', ATTRIB.INPUT_FILE_TYPES, RIB_STRING),
    attribute('Input wave tag', ATTRIB.INPUT_WAVE_TAG, RIB_DEC),
    attribute('Output file types', ATTRIB.OUTPUT_FILE_TYPES, RIB_STRING),
    attribute('Maximum frame size', ATTRIB.MAXIMUM_FRAME_SIZE, RIB_DEC),
    fn('ASI_startup'),
    fn('ASI_error'),
    fn('ASI_shutdown'),
];

/** @type {TableEntry[]} */
const STREAM_TABLE = [
    fn('ASI_stream_open'),
    fn('ASI_stream_process'),
    fn('ASI_stream_attribute'),
    fn('ASI_stream_set_preference'),
    fn('ASI_stream_seek'),
    fn('ASI_stream_close'),
    attribute('Input bit rate', ATTRIB.INPUT_BIT_RATE, RIB_DEC),
    attribute('Input sample rate', ATTRIB.INPUT_SAMPLE_RATE, RIB_DEC),
    attribute('Input sample width', ATTRIB.INPUT_SAMPLE_WIDTH, RIB_DEC),
    attribute('Input channels', ATTRIB.INPUT_CHANNELS, RIB_DEC),
    attribute('Output bit rate', ATTRIB.OUTPUT_BIT_RATE, RIB_DEC),
    attribute('Output sample rate', ATTRIB.OUTPUT_SAMPLE_RATE, RIB_DEC),
    attribute('Output sample width', ATTRIB.OUTPUT_SAMPLE_WIDTH, RIB_DEC),
    attribute('Output channels', ATTRIB.OUTPUT_CHANNELS, RIB_DEC),
    attribute('Position', ATTRIB.POSITION, RIB_DEC),
    attribute('Percent done', ATTRIB.PERCENT_DONE, RIB_PERCENT),
    attribute('Minimum input block size', ATTRIB.MINIMUM_INPUT_BLOCK_SIZE, RIB_DEC),
    attribute('MPEG version', ATTRIB.MPEG_VERSION, RIB_DEC),
    attribute('MPEG layer', ATTRIB.MPEG_LAYER, RIB_DEC),
    preference('Requested sample rate', ATTRIB.REQUESTED_SAMPLE_RATE),
    preference('Requested bit width', ATTRIB.REQUESTED_BIT_WIDTH),
    preference('Requested # of channels', ATTRIB.REQUESTED_CHANNELS),
];

/**
 * @typedef {Object} ProviderHost
 * @property {(address: number, length: number) => Uint8Array} window
 *           The guest's bytes in place, valid until guest code runs again.
 * @property {(bytes: Uint8Array, address: number) => boolean} [windowStands]
 *           Whether a window taken there may still be used: without it, one is taken each time.
 * @property {(address: number, bytes: Uint8Array) => void} writeMemory
 * @property {(to: number, from: number, length: number) => void} copyMemory
 * @property {(bytes: number, alignment?: number) => number} allocate
 * @property {(address: number) => void} free
 * @property {(entry: number, args: number[], thread: any) => Promise<number>} callGuest
 * @property {() => any} currentThread
 * @property {(library: string, name: string) => number | null} resolveImport
 *           An export's guest address, of the sound library or of this provider.
 * @property {import('./layer3.js').DecodeLayer3} decode
 * @property {(text: string) => void} [warn]
 * @property {(text: string) => void} [lose]  something the program made that did not happen
 */

/**
 * A stream's region over the guest's memory, whole and by its parts.
 *
 * @typedef {{ bytes: Uint8Array, pcm: Int16Array, state: Uint8Array, input: Uint8Array }} Views
 */

/**
 * @typedef {Object} Stream
 * @property {number} handle
 * @property {number} user
 * @property {number} fetch          the library's fetch callback
 * @property {number} totalSize      what the library said at open; advisory, see readOnce
 * @property {number} region         its guest region: samples, decoder, input window
 * @property {Views | null} views    the region as last seen
 * @property {number} base           the stream offset of the window's first byte
 * @property {number} filled         bytes in the window
 * @property {number} scannedAt      where in the window the frame scan resumes
 * @property {boolean} tagChecked    whether an ID3 tag at the front has been looked for
 * @property {number} discard        bytes of the next reads to drop: an ID3 tag's rest
 * @property {boolean} inputDone     the callback had nothing more
 * @property {number} furthest       the furthest stream offset read
 * @property {import('./mp3.js').FrameHeader} first
 * @property {number} frameOffset    the stream offset of the frame whose samples are held
 * @property {number} pcmCount       samples (all channels) held
 * @property {number} pcmAt          the next of them to hand over
 * @property {number} given          samples the request under way was handed
 * @property {number} frames         frames decoded
 * @property {number} silent         of them, decoded as silence
 * @property {boolean} done          nothing more will be decoded
 * @property {Promise<unknown> | null} busy  the request being answered, which the next waits for
 * @property {Map<number, number>} preferences
 */

/** The frame a stream is at, read as it is decoded. */
const FOUND = newFound();

/**
 * @param {ProviderHost} host
 */
export function createMp3Provider(host){
    const { window, windowStands, writeMemory, copyMemory, allocate, free, callGuest, currentThread,
        resolveImport, lose, decode } = host;

    /** Where the strings and tables live, once something needed them. */
    /** @type {{ codec: number, stream: number, names: Map<string, number> } | null} */
    let guestData = null;
    let provider = 0;
    let registered = false;
    /** The last failure, for ASI_error; a guest string once asked for. */
    let lastError = '';
    let errorAt = 0;

    /** @type {Map<number, Stream>} */
    const streams = new Map();
    let nextHandle = 1;
    let opens = 0;
    let failedOpens = 0;
    let samplesOut = 0;
    /**
     * The last few things the library asked, in order, so a stream that fell
     * silent can be read back to the request that ended it.
     *
     * @type {string[]}
     */
    const recent = [];
    /** @param {string} line */
    const note = line=>{
        recent.push(line);
        if (recent.length > 24)
        {
            recent.shift();
        }
    };

    /**
     * Puts the strings and both tables into guest memory.
     *
     * Function tokens are the provider's own export addresses, which exist
     * because the module was synthesised with them; nothing about the tables
     * depends on when this runs, so they are written once, on first need.
     */
    const ensureGuestData = ()=>{
        if (guestData)
        {
            return guestData;
        }
        const texts = ['ASI codec', 'ASI stream', PROVIDER_NAME, INPUT_FILE_TYPES,
            OUTPUT_FILE_TYPES,
            ...new Set([...CODEC_TABLE, ...STREAM_TABLE].map(entry=>entry.name))];
        const tableBytes = (CODEC_TABLE.length + STREAM_TABLE.length) * ENTRY_SIZE;
        const textBytes = texts.reduce((sum, text)=>sum + text.length + 1, 0);
        const base = allocate(tableBytes + textBytes);
        const bytes = new Uint8Array(tableBytes + textBytes);
        const view = new DataView(bytes.buffer);

        /** @type {Map<string, number>} */
        const names = new Map();
        let cursor = tableBytes;
        for (const text of texts)
        {
            names.set(text, base + cursor);
            bytes.set(utf8.encode(text), cursor);
            cursor += text.length + 1;
        }

        /** @param {TableEntry[]} table @param {number} at */
        const writeTable = (table, at)=>{
            table.forEach((entry, index)=>{
                const offset = at + index * ENTRY_SIZE;
                const token = typeof entry.token === 'string'
                    ? resolveImport(PROVIDER_LIBRARY, entry.token) ?? 0
                    : entry.token;
                view.setUint32(offset, entry.type, true);
                view.setUint32(offset + 4, names.get(entry.name) ?? 0, true);
                view.setInt32(offset + 8, token | 0, true);
                view.setUint32(offset + 12, entry.subtype, true);
            });
        };
        writeTable(CODEC_TABLE, 0);
        writeTable(STREAM_TABLE, CODEC_TABLE.length * ENTRY_SIZE);
        writeMemory(base, bytes);
        guestData = { codec: base, stream: base + CODEC_TABLE.length * ENTRY_SIZE, names };
        return guestData;
    };

    /** @param {string} text */
    const fail = text=>{
        lastError = text;
        errorAt = 0;
        host.warn?.(`${PROVIDER_LIBRARY}: ${text}`);
    };

    /**
     * Registers or unregisters both interfaces through the sound library.
     *
     * @param {boolean} up
     * @param {any} thread
     */
    const register = async(up, thread)=>{
        const handleOf = resolveImport(SOUND_LIBRARY, '_RIB_provider_library_handle@0');
        const entry = resolveImport(SOUND_LIBRARY,
            up ? 'RIB_register_interface' : 'RIB_unregister_interface');
        if (handleOf === null || entry === null)
        {
            fail('the sound library has no RIB entry points');
            return;
        }
        const data = ensureGuestData();
        if (up)
        {
            provider = await callGuest(handleOf, [], thread);
        }
        const codecName = /** @type {number} */ (data.names.get('ASI codec'));
        const streamName = /** @type {number} */ (data.names.get('ASI stream'));
        await callGuest(entry, [provider, codecName, CODEC_TABLE.length, data.codec], thread);
        await callGuest(entry, [provider, streamName, STREAM_TABLE.length, data.stream], thread);
        registered = up;
    };

    /**
     * A stream's region as views over the guest's memory, made again where it lies elsewhere
     * than when they were: guest code may run between two uses.
     *
     * @param {Stream} stream @returns {Views}
     */
    const regionOf = stream=>{
        if (stream.views !== null && windowStands?.(stream.views.bytes, stream.region))
        {
            return stream.views;
        }
        const bytes = window(stream.region, REGION_BYTES);
        stream.views = {
            bytes,
            pcm: new Int16Array(bytes.buffer, bytes.byteOffset + PCM_AT, FRAME_SAMPLES),
            state: bytes.subarray(STATE_AT, STATE_AT + LAYER3_STATE_BYTES),
            input: bytes.subarray(WINDOW_AT, REGION_BYTES),
        };
        return stream.views;
    };

    /**
     * Bytes up to the end of the frame being scanned plus the next header: an
     * ID3 tag's header first, then frame by frame. Where the bytes are not a
     * frame the scan has to search, and a frame's worth is asked for.
     *
     * @param {Stream} stream @param {Uint8Array} input
     */
    const askFor = (stream, input)=>{
        const at = stream.scannedAt;
        const held = stream.filled;
        /** @type {number} */
        let end;
        if (!stream.tagChecked)
        {
            end = 10;
        }
        else if (held < at + 4)
        {
            end = at + 4;
        }
        else
        {
            end = readFrameHeader(input, at, FOUND.header) ? at + FOUND.header.length + 4
                : held + MAXIMUM_FRAME_SIZE;
        }
        return Math.min(FETCH_CHUNK, Math.max(1, end - held + stream.discard));
    };

    /**
     * Reads the next piece of the stream through the library's fetch callback,
     * straight into the stream's input window in the guest.
     *
     * The size given at open is not a limit. The library was measured naming
     * its own read buffer there -- four kilobytes for a stream of megabytes --
     * and it answers each read with at most that much, so the stream is read
     * until a read answers nothing. Every read continues from where the last
     * one stopped (an offset of -1): the callback takes a named offset only
     * inside the window it holds, and past that window it was measured
     * copying a negative count -- hundreds of megabytes over the end of the
     * guest's memory.
     *
     * Each read asks for no more than completes the next frame, and the header
     * after it that confirms it, the way the program's own decoder reads: the
     * library keeps a sample's place in its bytes by what has been fetched,
     * and a read far ahead of playback was measured coming back with the
     * sample's first bytes again.
     *
     * @param {Stream} stream @param {any} thread
     */
    const readOnce = async(stream, thread)=>{
        if (stream.inputDone)
        {
            return;
        }
        let { input } = regionOf(stream);
        let ask = askFor(stream, input);
        if (stream.filled + ask > WINDOW_BYTES && stream.scannedAt > 0)
        {
            // What was scanned past is decoded or not audio: the window starts after it.
            input.copyWithin(0, stream.scannedAt, stream.filled);
            stream.base += stream.scannedAt;
            stream.filled -= stream.scannedAt;
            stream.scannedAt = 0;
        }
        ask = Math.min(ask, WINDOW_BYTES - stream.filled);
        const read = (await callGuest(stream.fetch,
            [stream.user, stream.region + WINDOW_AT + stream.filled, ask, -1], thread)) | 0;
        ({ input } = regionOf(stream));
        if (read <= 0)
        {
            stream.inputDone = true;
        }
        else
        {
            const skip = Math.min(stream.discard, read);
            stream.discard -= skip;
            input.copyWithin(stream.filled, stream.filled + skip, stream.filled + read);
            stream.filled += read - skip;
            stream.base += skip;
        }
        stream.furthest = Math.max(stream.furthest, stream.base + stream.filled);
        if (!stream.tagChecked && (stream.filled >= 10 || stream.inputDone))
        {
            stream.tagChecked = true;
            const tag = id3Length(input.subarray(0, stream.filled));
            if (tag > stream.filled)
            {
                stream.discard = tag - stream.filled;
                stream.base += stream.filled;
                stream.filled = 0;
            }
            else
            {
                stream.scannedAt = tag;
            }
        }
    };

    /**
     * The next frame the window holds whole and confirmed, decoded into the
     * stream's samples; false when the window needs more of the stream first.
     *
     * @param {Stream} stream
     */
    const takeFrame = stream=>{
        if (!stream.tagChecked)
        {
            return false;
        }
        const { pcm, state, input } = regionOf(stream);
        if (!findFrame(input, stream.scannedAt, stream.filled, stream.inputDone, FOUND))
        {
            stream.scannedAt = FOUND.next;
            return false;
        }
        const { offset, header } = FOUND;
        if (!decode(state, input, offset, header.length, pcm))
        {
            stream.silent++;
            lose?.('a frame decoded as silence: its main data reaches back past what is held,'
                + ' or its code is broken');
        }
        stream.frames++;
        stream.frameOffset = stream.base + offset;
        stream.scannedAt = FOUND.next;
        stream.pcmCount = header.samples * header.channels;
        stream.pcmAt = 0;
        return true;
    };

    /**
     * Hands over up to `wanted` samples into `buffer`, decoding frames as the
     * window holds them, and counts them (`given`); false when the stream has to be
     * read further before the request can be answered whole.
     *
     * @param {Stream} stream @param {number} buffer @param {number} wanted
     */
    const handOver = (stream, buffer, wanted)=>{
        while (stream.given < wanted)
        {
            if (stream.pcmAt < stream.pcmCount)
            {
                const count = Math.min(wanted - stream.given, stream.pcmCount - stream.pcmAt);
                copyMemory(buffer + stream.given * 2,
                    stream.region + PCM_AT + stream.pcmAt * 2, count * 2);
                stream.pcmAt += count;
                stream.given += count;
                samplesOut += count;
                continue;
            }
            if (stream.done || takeFrame(stream))
            {
                if (stream.done)
                {
                    break;
                }
                continue;
            }
            if (!stream.inputDone)
            {
                return false;
            }
            stream.done = true;
        }
        return true;
    };

    /**
     * What a request is answered: the bytes it was given. One given short ends the stream, and
     * is noted.
     *
     * @param {Stream} stream @param {number} wanted
     */
    const answered = (stream, wanted)=>{
        if (stream.given < wanted)
        {
            note(`process #${stream.handle} asked=${wanted * 2} gave=${stream.given * 2}`
                + ` read=${stream.furthest} frames=${stream.frames} done=${stream.done}`);
        }
        return stream.given * 2;
    };

    /**
     * A request answered past what the window holds: the stream is read on rather than answered
     * short, because a short answer is its end.
     *
     * @param {Stream} stream @param {number} buffer @param {number} wanted
     */
    const readOn = (stream, buffer, wanted)=>{
        const thread = currentThread();
        const before = stream.busy;
        const finish = async()=>{
            if (before !== null)
            {
                stream.given = 0;
            }
            while (!handOver(stream, buffer, wanted))
            {
                await readOnce(stream, thread);
            }
            return answered(stream, wanted);
        };
        // A request made while another is being answered waits its turn, so each takes the
        // samples after the one before.
        const turn = (before ?? Promise.resolve()).then(finish);
        stream.busy = turn;
        return turn.finally(()=>{
            if (stream.busy === turn)
            {
                stream.busy = null;
            }
        });
    };

    /** @param {number} handle */
    const streamOf = handle=>streams.get(handle >>> 0) ?? null;

    /**
     * The stream offset of the frame last decoded - before the first, of the
     * first - for the position the library reads.
     *
     * @param {Stream} stream
     */
    const positionOf = stream=>(stream.frames > 0 ? stream.frameOffset
        : stream.base + stream.scannedAt);

    /**
     * @param {Stream} stream @param {number} attrib
     */
    const streamAttribute = (stream, attrib)=>{
        const first = stream.first;
        switch (attrib | 0)
        {
            case ATTRIB.INPUT_BIT_RATE: return first.bitrate;
            case ATTRIB.INPUT_SAMPLE_RATE: return first.sampleRate;
            case ATTRIB.INPUT_SAMPLE_WIDTH: return OUTPUT_SAMPLE_WIDTH;
            case ATTRIB.INPUT_CHANNELS: return first.channels;
            case ATTRIB.OUTPUT_BIT_RATE:
                return first.sampleRate * first.channels * OUTPUT_SAMPLE_WIDTH;
            case ATTRIB.OUTPUT_SAMPLE_RATE: return first.sampleRate;
            case ATTRIB.OUTPUT_SAMPLE_WIDTH: return OUTPUT_SAMPLE_WIDTH;
            case ATTRIB.OUTPUT_CHANNELS: return first.channels;
            case ATTRIB.POSITION: return positionOf(stream);
            case ATTRIB.PERCENT_DONE: {
                // Against the size given when it is believable, else against
                // what has been read, which is all that is known.
                const whole = Math.max(stream.totalSize, stream.furthest);
                return whole === 0 ? 0
                    : Math.min(100, Math.floor(positionOf(stream) * 100 / whole));
            }
            case ATTRIB.MINIMUM_INPUT_BLOCK_SIZE: return MAXIMUM_FRAME_SIZE;
            case ATTRIB.MPEG_VERSION: return first.version === 2.5 ? 25 : first.version;
            case ATTRIB.MPEG_LAYER: return 3;
            case ATTRIB.REQUESTED_SAMPLE_RATE:
            case ATTRIB.REQUESTED_BIT_WIDTH:
            case ATTRIB.REQUESTED_CHANNELS:
                return stream.preferences.get(attrib | 0) ?? 0;
            default: return 0;
        }
    };

    /** @param {Stream} stream */
    const release = stream=>{
        streams.delete(stream.handle);
        stream.done = true;
        free(stream.region);
    };

    const libraries = {
        [PROVIDER_LIBRARY]: {
            DllMain: {
                sig: 'BOOL DllMain(HINSTANCE, DWORD fdwReason, LPVOID)',
                /** @param {number[]} args */
                handler: ([, reason])=>{
                    const thread = currentThread();
                    if (reason === DLL_PROCESS_ATTACH && !registered)
                    {
                        return register(true, thread).then(()=>1);
                    }
                    if (reason === DLL_PROCESS_DETACH && registered)
                    {
                        return register(false, thread).then(()=>1);
                    }
                    return 1;
                },
            },

            PROVIDER_query_attribute: {
                sig: 'U32 PROVIDER_query_attribute(HATTRIB)',
                /** @param {number[]} args */
                handler: ([attrib])=>{
                    const names = ensureGuestData().names;
                    switch (attrib | 0)
                    {
                        case ATTRIB.NAME: return names.get(PROVIDER_NAME) ?? 0;
                        case ATTRIB.VERSION: return PROVIDER_VERSION;
                        case ATTRIB.INPUT_FILE_TYPES: return names.get(INPUT_FILE_TYPES) ?? 0;
                        case ATTRIB.INPUT_WAVE_TAG: return INPUT_WAVE_TAG;
                        case ATTRIB.OUTPUT_FILE_TYPES: return names.get(OUTPUT_FILE_TYPES) ?? 0;
                        case ATTRIB.MAXIMUM_FRAME_SIZE: return MAXIMUM_FRAME_SIZE;
                        default: return 0;
                    }
                },
            },

            ASI_startup: { sig: 'ASIRESULT ASI_startup(void)', handler: ()=>ASI_NOERR },
            ASI_shutdown: { sig: 'ASIRESULT ASI_shutdown(void)', handler: ()=>ASI_NOERR },

            ASI_error: {
                sig: 'C8 *ASI_error(void)',
                handler: ()=>{
                    if (lastError === '')
                    {
                        return 0;
                    }
                    if (errorAt === 0)
                    {
                        const bytes = utf8.encode(`${lastError}\0`);
                        errorAt = allocate(bytes.length);
                        writeMemory(errorAt, bytes);
                    }
                    return errorAt;
                },
            },

            ASI_stream_open: {
                sig: 'HASISTREAM ASI_stream_open(U32 user, AILASIFETCHCB fetch_CB, U32 total_size)',
                /** @param {number[]} args */
                handler: ([user, fetch, totalSize])=>{
                    const thread = currentThread();
                    opens++;
                    /** @type {Stream} */
                    const stream = {
                        handle: nextHandle++,
                        user: user >>> 0,
                        fetch: fetch >>> 0,
                        totalSize: totalSize >>> 0,
                        // Aligned to its size, so it lies whole in one of the
                        // guest's 64 KiB frames and its views are the bytes themselves.
                        region: allocate(REGION_BYTES, REGION_BYTES),
                        views: null,
                        base: 0,
                        filled: 0,
                        scannedAt: 0,
                        tagChecked: false,
                        discard: 0,
                        inputDone: false,
                        furthest: 0,
                        first: /** @type {any} */ (null),
                        frameOffset: 0,
                        pcmCount: 0,
                        pcmAt: 0,
                        given: 0,
                        frames: 0,
                        silent: 0,
                        done: false,
                        busy: null,
                        preferences: new Map(),
                    };
                    resetLayer3(regionOf(stream).state);
                    return (async()=>{
                        // Enough to find the first frame, which describes the
                        // stream; a stream with none in its first stretch is
                        // not one this provider can play.
                        for (;;)
                        {
                            if (stream.tagChecked)
                            {
                                const { input } = regionOf(stream);
                                const first = newFound();
                                if (findFrame(input, stream.scannedAt, stream.filled,
                                    stream.inputDone, first))
                                {
                                    stream.first = first.header;
                                    stream.scannedAt = first.offset;
                                    break;
                                }
                                stream.scannedAt = first.next;
                            }
                            if (stream.inputDone || stream.furthest >= OPEN_PROBE_BYTES)
                            {
                                failedOpens++;
                                fail('MPEG audio header not found or is badly formatted');
                                note(`open failed after ${stream.furthest} bytes`);
                                free(stream.region);
                                return 0;
                            }
                            await readOnce(stream, thread);
                        }
                        streams.set(stream.handle, stream);
                        note(`open #${stream.handle} size=${stream.totalSize}`
                            + ` read=${stream.furthest} at=${stream.base + stream.scannedAt}`
                            + ` ${stream.first.sampleRate}Hz x${stream.first.channels}`);
                        return stream.handle;
                    })();
                },
            },

            ASI_stream_process: {
                sig: 'S32 ASI_stream_process(HASISTREAM, void *buffer, S32 request_size)',
                /** @param {number[]} args */
                handler: ([handle, buffer, request])=>{
                    const stream = streamOf(handle);
                    if (!stream)
                    {
                        return 0;
                    }
                    const wanted = Math.max(0, Math.floor((request | 0) / 2));
                    if (stream.busy === null)
                    {
                        stream.given = 0;
                        if (handOver(stream, buffer, wanted))
                        {
                            return answered(stream, wanted);
                        }
                    }
                    return readOn(stream, buffer, wanted);
                },
            },

            ASI_stream_seek: {
                sig: 'ASIRESULT ASI_stream_seek(HASISTREAM, S32 stream_offset)',
                /** @param {number[]} args */
                handler: ([handle, offset])=>{
                    const stream = streamOf(handle);
                    if (!stream)
                    {
                        return ASI_NOERR;
                    }
                    resetLayer3(regionOf(stream).state);
                    // -1 asks for the decoder's state to be dropped and nothing else.
                    if ((offset | 0) === -1)
                    {
                        note(`seek #${stream.handle} reset`);
                        return ASI_NOERR;
                    }
                    // The library has moved its own stream to the byte named
                    // and serves from there, the bytes already read again
                    // among them: decoding starts over from that byte, and the
                    // frame there that reaches back before it is silence, as
                    // in any decoder.
                    stream.base = offset >>> 0;
                    stream.filled = 0;
                    stream.scannedAt = 0;
                    stream.tagChecked = true;
                    stream.discard = 0;
                    stream.inputDone = false;
                    stream.done = false;
                    stream.pcmAt = 0;
                    stream.pcmCount = 0;
                    stream.frameOffset = stream.base;
                    note(`seek #${stream.handle} to=${stream.base}`);
                    return ASI_NOERR;
                },
            },

            ASI_stream_close: {
                sig: 'ASIRESULT ASI_stream_close(HASISTREAM)',
                /** @param {number[]} args */
                handler: ([handle])=>{
                    const stream = streamOf(handle);
                    if (stream)
                    {
                        release(stream);
                        note(`close #${stream.handle}`);
                    }
                    return ASI_NOERR;
                },
            },

            ASI_stream_attribute: {
                sig: 'S32 ASI_stream_attribute(HASISTREAM, HATTRIB)',
                /** @param {number[]} args */
                handler: ([handle, attrib])=>{
                    const stream = streamOf(handle);
                    return stream ? streamAttribute(stream, attrib) : 0;
                },
            },

            ASI_stream_set_preference: {
                sig: 'S32 ASI_stream_set_preference(HASISTREAM, HATTRIB, void const *value)',
                /** @param {number[]} args */
                handler: ([handle, which, value])=>{
                    const stream = streamOf(handle);
                    if (!stream)
                    {
                        return 0;
                    }
                    const previous = stream.preferences.get(which | 0) ?? 0;
                    // A Miles of the late nineties passes the value itself -- a rate of
                    // 22050 as 0x5622 -- where a later one passes its address. The low
                    // 64 KiB are never mapped in a Win32 process, so an argument there
                    // is a value and not a pointer.
                    const address = wholeAddress(value);
                    let chosen = address;
                    if (address >= 0x10000)
                    {
                        const bytes = window(address, 4);
                        chosen = (bytes[0] | bytes[1] << 8 | bytes[2] << 16 | bytes[3] << 24);
                    }
                    stream.preferences.set(which | 0, chosen);
                    return previous;
                },
            },
        },
    };

    return {
        libraries,
        /** For whoever is measuring. */
        diagnostics: ()=>({
            registered, provider, opens, failedOpens, open: streams.size, samplesOut,
            lastError, recent: [...recent],
            // Each open stream as it stands: what was read, how far the decoder
            // and the library each got, and what the stream holds in the guest.
            streams: [...streams.values()].map(stream=>({
                handle: stream.handle, size: stream.totalSize, read: stream.furthest,
                inputDone: stream.inputDone, frames: stream.frames, silent: stream.silent,
                rate: stream.first.sampleRate, channels: stream.first.channels,
                done: stream.done, held: REGION_BYTES,
                preferences: Object.fromEntries(stream.preferences),
            })),
        }),
        /** For tests: the streams as the provider holds them. */
        streams: ()=>streams,
    };
}
