/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The AVI Decompressor proposes standard video formats. Only the codec can accept one. */

import {
    FORMAT_VIDEO_INFO, MEDIATYPE_VIDEO, STATE_STOPPED,
} from './filter.js';
import { BITMAPINFOHEADER as B } from '../gdi32/structs.js';
import { VIDEOINFOHEADER } from '../common/media-type.js';
import { MEDIASUBTYPE, MASKS_565 } from './colorspace.js';
import { videoSubtype } from './splitters.js';

const S_OK = 0x00000000;
const S_FALSE = 0x00000001;
const E_OUTOFMEMORY = 0x8007000e | 0;
const E_FAIL = 0x80004005 | 0;
const VFW_E_TYPE_NOT_ACCEPTED = 0x8004022a | 0;
const VFW_E_NOT_CONNECTED = 0x80040209 | 0;
const VFW_S_NO_STOP_TIME = 0x00040270;

const CLSID_AVI_DECOMPRESSOR = '{CF49D4E0-1115-11CE-B03A-0020AF0BA770}';

/** 'vidc', the installable compressors' type for video. */
const ICTYPE_VIDEO = 0x63646976;
const ICMODE_DECOMPRESS = 2;
const ICERR_OK = 0;
/** ICM_USER's messages a decompression is made of. */
const ICM = { GET_FORMAT: 0x400a, QUERY: 0x400b, BEGIN: 0x400c, END: 0x400e };
/** ICDecompress's dwFlags: the frame is not a key frame. */
const ICDECOMPRESS_NOTKEYFRAME = 0x08000000;

/** VIDEOINFOHEADER's BITMAPINFOHEADER, at its end. */
const BITMAP_AT = VIDEOINFOHEADER.bmiHeader;
const BITMAP_BYTES = B.SIZE;

/** IMediaSample's slots a transform reads. */
const SAMPLE = { GetPointer: 3, GetTime: 5, IsSyncPoint: 7, GetActualDataLength: 11 };

const BI_BITFIELDS = 3;
const CANDIDATES = [
    [0x524a4c43, 8], [0x59565955, 16], [0x32595559, 16], // CLJR, UYVY, YUY2
    [0, 32], [0, 24], [BI_BITFIELDS, 16], [0, 16], [0, 8],
];

/** @param {number} width @param {number} height @param {number} bits */
const imageSize = (width, height, bits)=>Math.ceil(width * bits / 32) * 4 * Math.abs(height);

/**
 * The transforms' classes over the filter base, by CLSID.
 *
 * @param {ReturnType<typeof import('./filter.js').createFilterBase>} base
 * @param {import('./filter.js').FilterHost} host
 * @param {import('./filter.js').IcmHost} icm
 * @param {ReturnType<typeof import('./passthru.js').createPassThru>} passThru
 * @returns {Map<string, () => import('../ole32/objects.js').ComClassDefinition>}
 */
export function createTransforms(base, host, icm, passThru){
    const { guest } = host;
    /**
     * @typedef {Object} DecompressorState
     * @property {number} hic        The codec, open while the input is connected.
     * @property {number} input      The input's BITMAPINFOHEADER, in guest memory.
     * @property {number} output     The output's, in guest memory, while it is connected.
     * @property {boolean} begun
     */

    /** @param {import('./filter.js').Filter} filter @returns {DecompressorState} */
    const stateOf = filter=>filter.state2;

    /** @param {import('./filter.js').MediaType} type */
    const isVideo = type=>type.major === MEDIATYPE_VIDEO && type.formatType === FORMAT_VIDEO_INFO
        && (type.generate?.bytes ?? type.format.length) >= VIDEOINFOHEADER.SIZE;

    /** The codec retains a bitmap through END. Its owner frees the block on disconnect.
     * @param {import('./filter.js').MediaType} type */
    const headerFor = type=>{
        const at = host.allocate(type.generate?.bytes ?? type.format.length);
        if (!at)
        {
            return 0;
        }
        try
        {
            if (type.generate)
            {
                type.generate.write(at);
            }
            else
            {
                guest.setBytes(at, type.format);
            }
            return at + BITMAP_AT;
        }
        catch (e){
            host.free(at);
            throw e;
        }
    };

    /** @param {number} at */
    const freeHeader = at=>host.free(at - BITMAP_AT);

    /** @param {number} at */
    const frameBytes = at=>guest.u32(at + B.biSizeImage) || imageSize(guest.i32(at + B.biWidth),
        guest.i32(at + B.biHeight), guest.u16(at + B.biBitCount));

    /** @param {import('./filter.js').MediaType} type */
    const acceptsInput = async type=>{
        if (!isVideo(type))
        {
            return false;
        }
        const at = headerFor(type);
        if (!at)
        {
            return false;
        }
        try
        {
            const compression = guest.u32(at + B.biCompression);
            if (type.sub !== videoSubtype(compression, guest.u16(at + B.biBitCount)))
            {
                return false;
            }
            const hic = await icm.locate(ICTYPE_VIDEO, 0, at, 0, ICMODE_DECOMPRESS);
            if (!hic)
            {
                return false;
            }
            await icm.close(hic);
            return true;
        }
        finally
        {
            freeHeader(at);
        }
    };

    /** @param {DecompressorState} state */
    const offers = async state=>{
        if (!state.hic)
        {
            return [];
        }
        const width = guest.i32(state.input + B.biWidth);
        const height = Math.abs(guest.i32(state.input + B.biHeight));
        const frameTime = guest.i64(state.input - BITMAP_AT + VIDEOINFOHEADER.AvgTimePerFrame);
        /** @param {number} compression @param {number} bits */
        const proposal = (compression, bits)=>{
            const masked = compression === BI_BITFIELDS && bits === 16;
            const size = imageSize(width, height, bits);
            const bytes = VIDEOINFOHEADER.SIZE + (masked ? 12 : 0);
            return base.mediaType({
                major: MEDIATYPE_VIDEO, formatType: FORMAT_VIDEO_INFO, sampleSize: size,
                sub: masked ? MEDIASUBTYPE.RGB565 : videoSubtype(compression, bits),
                generate: { bytes, write: block=>{
                    guest.fill(block, 0, bytes);
                    guest.set64(block + VIDEOINFOHEADER.AvgTimePerFrame, frameTime);
                    const at = block + BITMAP_AT;
                    guest.set32(at + B.biSize, BITMAP_BYTES);
                    guest.set32(at + B.biWidth, width);
                    guest.set32(at + B.biHeight, height);
                    guest.set16(at + B.biBitCount, bits);
                    guest.set32(at + B.biCompression, compression);
                    guest.set32(at + B.biSizeImage, size);
                    if (masked)
                    {
                        for (let i = 0; i < MASKS_565.length; i++)
                        {
                            guest.set32(at + BITMAP_BYTES + i * 4, MASKS_565[i]);
                        }
                    }
                } },
            });
        };
        const types = CANDIDATES.map(([compression, bits])=>proposal(compression, bits));
        const needed = await icm.send(state.hic, ICM.GET_FORMAT, state.input, 0) | 0;
        const out = needed >= BITMAP_BYTES ? host.allocate(needed) : 0;
        if (out)
        {
            try
            {
                if (await icm.send(state.hic, ICM.GET_FORMAT, state.input, out) === ICERR_OK)
                {
                    types.push(proposal(guest.u32(out + B.biCompression),
                        guest.u16(out + B.biBitCount)));
                }
            }
            finally
            {
                host.free(out);
            }
        }
        return types;
    };

    /** @param {DecompressorState} state @param {import('./filter.js').MediaType} type */
    const query = async(state, type)=>{
        if (!state.hic || !isVideo(type))
        {
            return false;
        }
        const out = headerFor(type);
        if (!out)
        {
            return false;
        }
        try
        {
            return await icm.send(state.hic, ICM.QUERY, state.input, out) === ICERR_OK;
        }
        finally
        {
            freeHeader(out);
        }
    };

    /** Begins the decompression into the output's header. @param {DecompressorState} state */
    const beginInto = async state=>{
        state.begun = await icm.send(state.hic, ICM.BEGIN, state.input, state.output) === ICERR_OK;
        return state.begun ? S_OK : E_FAIL;
    };

    /**
     * Ends a decompression begun.
     *
     * @param {DecompressorState} state
     */
    const end = async state=>{
        if (state.begun)
        {
            state.begun = false;
            await icm.send(state.hic, ICM.END, 0, 0);
        }
    };

    /** @param {import('./filter.js').Filter} filter */
    const outputOf = filter=>filter.pins.find(pin=>pin.spec.direction === 'output');

    /**
     * Decompresses one sample and pushes the frame on, on the thread that
     * pushed the sample.
     *
     * @param {import('./filter.js').Pin} pin @param {number} sample
     */
    const receive = async(pin, sample)=>{
        const state = stateOf(pin.filter);
        const out = outputOf(pin.filter);
        if (!out || out.peer === 0 || state.output === 0 || !out.type)
        {
            return VFW_E_NOT_CONNECTED;
        }
        const scratch = host.allocate(20);
        await base.call(sample, SAMPLE.GetPointer, [scratch]);
        const data = guest.ptr(scratch);
        const length = await base.call(sample, SAMPLE.GetActualDataLength) | 0;
        const timed = await base.call(sample, SAMPLE.GetTime, [scratch + 4, scratch + 12]);
        const sync = await base.call(sample, SAMPLE.IsSyncPoint) === S_OK;
        const start = Number(guest.i64(scratch + 4));
        const stop = Number(guest.i64(scratch + 12));
        host.free(scratch);
        const times = timed === S_OK ? { start, stop }
            : timed === VFW_S_NO_STOP_TIME ? { start } : {};
        // A frame the codec could not make is dropped, as Windows' does.
        let dropped = false;
        /** @type {import('./filter.js').Outgoing} */
        const outgoing = { length: frameBytes(state.output),
            write: async bits=>{
                // The input's header says how much this frame is (biSizeImage), for its call
                // alone: the codec is asked and begun with the connection's own.
                const own = guest.u32(state.input + B.biSizeImage);
                guest.set32(state.input + B.biSizeImage, length >>> 0);
                dropped = (await icm.decompress(state.hic, sync ? 0 : ICDECOMPRESS_NOTKEYFRAME,
                    state.input, data, state.output, bits) | 0) !== ICERR_OK;
                guest.set32(state.input + B.biSizeImage, own);
                return dropped ? S_FALSE : S_OK;
            },
            retype: async type=>{
                if (!isVideo(type) || !await query(state, type))
                {
                    return VFW_E_TYPE_NOT_ACCEPTED;
                }
                const replacement = headerFor(type);
                if (!replacement)
                {
                    return E_OUTOFMEMORY;
                }
                const previous = state.output;
                try
                {
                    await end(state);
                    state.output = replacement;
                    const result = await beginInto(state);
                    if (result !== S_OK)
                    {
                        return result;
                    }
                    outgoing.length = frameBytes(replacement);
                    freeHeader(previous);
                    return S_OK;
                }
                finally
                {
                    if (!state.begun || state.output !== replacement)
                    {
                        state.output = previous;
                        freeHeader(replacement);
                    }
                }
            },
            ...times, sync: true };
        const answer = await base.deliver(out, outgoing, true);
        return dropped ? S_OK : answer;
    };

    const define = base.defineFilter({
        clsid: CLSID_AVI_DECOMPRESSOR,
        state: ()=>({ hic: 0, input: 0, output: 0, begun: false }),
        pins: filter=>[
            {
                name: 'XForm In',
                id: 'In',
                direction: 'input',
                // A type a codec decompresses, which only the codecs can say.
                accepts: (_pin, type)=>acceptsInput(type),
                connected: async(pin, type)=>{
                    const state = stateOf(pin.filter);
                    state.input = headerFor(type);
                    if (!state.input)
                    {
                        return E_OUTOFMEMORY;
                    }
                    try
                    {
                        state.hic = await icm.locate(ICTYPE_VIDEO, 0, state.input, 0,
                            ICMODE_DECOMPRESS) >>> 0;
                        return state.hic ? S_OK : VFW_E_TYPE_NOT_ACCEPTED;
                    }
                    finally
                    {
                        if (!state.hic)
                        {
                            freeHeader(state.input);
                            state.input = 0;
                        }
                    }
                },
                disconnected: async pin=>{
                    const state = stateOf(pin.filter);
                    await end(state);
                    if (state.hic !== 0)
                    {
                        await icm.close(state.hic);
                        state.hic = 0;
                    }
                    if (state.input !== 0)
                    {
                        freeHeader(state.input);
                        state.input = 0;
                    }
                },
                receive,
                endOfStream: pin=>{
                    const out = outputOf(pin.filter);
                    return out ? base.deliverEndOfStream(out, true) : S_OK;
                },
                flush: (pin, begin)=>{
                    const out = outputOf(pin.filter);
                    return out ? base.deliverFlush(out, begin, true) : S_OK;
                },
                newSegment: (pin, start, stop, rate)=>{
                    const out = outputOf(pin.filter);
                    return out ? base.deliverNewSegment(out, start, stop, rate, true) : S_OK;
                },
            },
            {
                name: 'XForm Out',
                id: 'Out',
                direction: 'output',
                types: pin=>offers(stateOf(pin.filter)),
                // A type the connected codec says it can decompress to.
                accepts: (pin, type)=>query(stateOf(pin.filter), type),
                // lSampleSize is defined only for fixed-size samples.
                allocator: pin=>({ buffers: 1, size: pin.type?.fixed ? pin.type.sampleSize : 0,
                    align: 1, prefix: 0 }),
                // A transform passes a seek upstream, to the filter with the stream.
                interfaces: passThru.seekingFaces(()=>filter.pins
                    .find(each=>each.spec.direction === 'input')?.peer ?? 0, VFW_E_NOT_CONNECTED),
                connected: async(pin, type)=>{
                    const state = stateOf(pin.filter);
                    if (!state.hic)
                    {
                        return VFW_E_NOT_CONNECTED;
                    }
                    if (!await query(state, type))
                    {
                        return VFW_E_TYPE_NOT_ACCEPTED;
                    }
                    state.output = headerFor(type);
                    return state.output ? S_OK : E_OUTOFMEMORY;
                },
                disconnected: async pin=>{
                    const state = stateOf(pin.filter);
                    await end(state);
                    if (state.output !== 0)
                    {
                        freeHeader(state.output);
                        state.output = 0;
                    }
                },
            },
        ],
        changed: async(filter, from, to)=>{
            const state = stateOf(filter);
            if (from === STATE_STOPPED && to !== STATE_STOPPED && state.hic !== 0
                && state.output !== 0 && !state.begun)
            {
                return await beginInto(state);
            }
            if (to === STATE_STOPPED)
            {
                await end(state);
            }
            return S_OK;
        },
    });

    return new Map([[CLSID_AVI_DECOMPRESSOR, define]]);
}

