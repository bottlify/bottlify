/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The AVI Decompressor proposes standard video formats. Only the codec can accept one. */

import {
    FORMAT_VIDEO_INFO, MEDIATYPE_VIDEO, STATE_STOPPED, serialReceiver,
} from './filter.js';
import { ICDECOMPRESSEX } from '../msvfw32/structs.js';
import { RECT } from '../../../system/layout.js';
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
const ICERR_DONTDRAW = 1;
const ICERR_MEMORY = -3;
/** ICM_USER's messages a decompression is made of. */
const ICM = { GET_FORMAT: 0x400a, QUERY: 0x400b, BEGIN: 0x400c, FRAME: 0x400d, END: 0x400e };
const EXTENDED = { [ICM.QUERY]: 0x403d, [ICM.BEGIN]: 0x403c, [ICM.FRAME]: 0x403e,
    [ICM.END]: 0x403f };
const R = RECT.at(4);
/** ICDecompress's dwFlags. */
const ICDECOMPRESS_PREROLL = 0x20000000;
const ICDECOMPRESS_NOTKEYFRAME = 0x08000000;

/** VIDEOINFOHEADER's BITMAPINFOHEADER, at its end. */
const BITMAP_AT = VIDEOINFOHEADER.bmiHeader;
const BITMAP_BYTES = B.SIZE;

/** IMediaSample's slots a transform reads. */
const SAMPLE = { GetPointer: 3, GetTime: 5, IsSyncPoint: 7, IsPreroll: 9,
    GetActualDataLength: 11, IsDiscontinuity: 15 };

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
    const X = ICDECOMPRESSEX.at(guest.pointerSize);
    /**
     * @typedef {Object} DecompressorState
     * @property {number} hic        The codec, open while the input is connected.
     * @property {number} input      The input's BITMAPINFOHEADER, in guest memory.
     * @property {number} output     The output's, in guest memory, while it is connected.
     * @property {boolean} begun
     * @property {boolean} gap
     */

    /** @param {import('./filter.js').Filter} filter @returns {DecompressorState} */
    const stateOf = filter=>filter.state2;

    /** @param {import('./filter.js').MediaType} type */
    const isVideo = type=>type.major === MEDIATYPE_VIDEO && type.formatType === FORMAT_VIDEO_INFO
        && (type.generate?.bytes ?? type.format.length) >= VIDEOINFOHEADER.SIZE;

    /** The codec retains a bitmap through END. Its owner frees the block on disconnect.
     * @param {import('./filter.js').MediaType} type */
    const headerFor = type=>{
        // The codec call and its format have the same lifetime. No per-frame allocation.
        const block = host.allocate(X.SIZE + (type.generate?.bytes ?? type.format.length));
        if (!block)
        {
            return 0;
        }
        const at = block + X.SIZE;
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
            host.free(block);
            throw e;
        }
    };

    /** @param {number} at */
    const freeHeader = at=>host.free(at - BITMAP_AT - X.SIZE);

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

    /** @param {number} at */
    const empty = at=>guest.i32(at + R.left) >= guest.i32(at + R.right)
        || guest.i32(at + R.top) >= guest.i32(at + R.bottom);

    /**
     * A nonempty rectangle requires the extended interface from query through end.
     * The other rectangle defaults to the whole bitmap.
     * @param {DecompressorState} state @param {number} message @param {number} output
     * @param {number} [flags] @param {number} [source] @param {number} [destination]
     */
    const codec = async(state, message, output, flags = 0, source = 0, destination = 0)=>{
        const video = output - BITMAP_AT;
        const src = video + VIDEOINFOHEADER.rcSource;
        const dst = video + VIDEOINFOHEADER.rcTarget;
        const wholeSource = empty(src);
        const wholeTarget = empty(dst);
        const { hic, input } = state;
        if (message === ICM.END)
        {
            return icm.send(hic, wholeSource && wholeTarget ? message : EXTENDED[message], 0, 0);
        }
        if (wholeSource && wholeTarget)
        {
            return message === ICM.FRAME
                ? icm.decompress(hic, flags, input, source, output, destination)
                : icm.send(hic, message, input, output);
        }
        const at = video - X.SIZE;
        const x = wholeSource ? 0 : guest.i32(src + R.left);
        const y = wholeSource ? 0 : guest.i32(src + R.top);
        const left = wholeTarget ? 0 : guest.i32(dst + R.left);
        const top = wholeTarget ? 0 : guest.i32(dst + R.top);
        guest.set32(at + X.dwFlags, flags);
        guest.setPtr(at + X.lpbiSrc, input);
        guest.setPtr(at + X.lpSrc, source);
        guest.setPtr(at + X.lpbiDst, output);
        guest.setPtr(at + X.lpDst, destination);
        guest.set32(at + X.xSrc, x);
        guest.set32(at + X.ySrc, y);
        guest.set32(at + X.dxSrc, wholeSource ? guest.i32(input + B.biWidth)
            : guest.i32(src + R.right) - x);
        guest.set32(at + X.dySrc, wholeSource ? Math.abs(guest.i32(input + B.biHeight))
            : guest.i32(src + R.bottom) - y);
        guest.set32(at + X.xDst, left);
        guest.set32(at + X.yDst, top);
        guest.set32(at + X.dxDst, wholeTarget ? guest.i32(output + B.biWidth)
            : guest.i32(dst + R.right) - left);
        guest.set32(at + X.dyDst, wholeTarget ? Math.abs(guest.i32(output + B.biHeight))
            : guest.i32(dst + R.bottom) - top);
        try
        {
            return await icm.send(hic, EXTENDED[message], at, X.SIZE);
        }
        finally
        {
            guest.setPtr(at + X.lpSrc, 0);
            guest.setPtr(at + X.lpDst, 0);
        }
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
            return await codec(state, ICM.QUERY, out) === ICERR_OK;
        }
        finally
        {
            freeHeader(out);
        }
    };

    /** Begins the decompression into the output's header. @param {DecompressorState} state */
    const beginInto = async state=>{
        state.begun = await codec(state, ICM.BEGIN, state.output) === ICERR_OK;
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
            await codec(state, ICM.END, state.output);
        }
    };

    /** @param {import('./filter.js').Pin} pin */
    const isOutput = pin=>pin.spec.direction === 'output';
    /** @param {import('./filter.js').Filter} filter */
    const outputOf = filter=>filter.pins.find(isOutput);

    /** A streaming pin serializes delivery through its codec and one output allocator.
     * @param {import('./filter.js').Filter} filter */
    const receiver = filter=>{
        const state = stateOf(filter);
        let flags = 0;
        let skipped = false;
        let length = 0;
        let data = 0;
        const pointer = [0];
        const times = [0, 0];
        /** @type {import('./filter.js').Outgoing} */
        const outgoing = {
            sync: true,
            write: async bits=>{
                // The input's header says how much this frame is (biSizeImage), for its call
                // alone: the codec is asked and begun with the connection's own.
                const own = guest.u32(state.input + B.biSizeImage);
                guest.set32(state.input + B.biSizeImage, length >>> 0);
                try
                {
                    const result = await codec(state, ICM.FRAME, state.output, flags, data, bits);
                    if (result === ICERR_DONTDRAW)
                    {
                        skipped = true;
                        return S_FALSE;
                    }
                    if ((result | 0) === ICERR_MEMORY)
                    {
                        return E_OUTOFMEMORY;
                    }
                    if (result !== ICERR_OK)
                    {
                        // A damaged reference cannot predict the pictures that follow it.
                        state.gap = true;
                        skipped = true;
                        host.divergence?.('AVI Decompressor', 'the codec lost a frame', 'loss');
                        return S_FALSE;
                    }
                }
                finally
                {
                    guest.set32(state.input + B.biSizeImage, own);
                }
                state.gap = false;
                skipped = !!(flags & ICDECOMPRESS_PREROLL);
                return skipped ? S_FALSE : S_OK;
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
                        if (!state.begun)
                        {
                            await beginInto(state);
                        }
                    }
                }
            },
        };
        /** @param {number} sample */
        const receive = async sample=>{
            const out = outputOf(filter);
            if (!out?.peer || !state.output || !state.input || !out.type)
            {
                return VFW_E_NOT_CONNECTED;
            }
            // The codec may have refused even the old format after a failed change.
            if (!state.begun && await beginInto(state) !== S_OK)
            {
                return E_FAIL;
            }
            const sync = await base.call(sample, SAMPLE.IsSyncPoint) === S_OK;
            const gap = await base.call(sample, SAMPLE.IsDiscontinuity) === S_OK;
            // A delta after a gap has no reference image until a key frame arrives.
            if (!sync && (state.gap || gap))
            {
                state.gap = true;
                return S_OK;
            }
            const preroll = await base.call(sample, SAMPLE.IsPreroll) === S_OK;
            flags = (sync ? 0 : ICDECOMPRESS_NOTKEYFRAME) | (preroll ? ICDECOMPRESS_PREROLL : 0);

            // The input header's spare call record holds the sample's out parameters.
            const scratch = state.input - BITMAP_AT - X.SIZE;
            try
            {
                pointer[0] = scratch;
                const got = await base.call(sample, SAMPLE.GetPointer, pointer);
                if (got !== S_OK)
                {
                    return got;
                }
                data = guest.ptr(scratch);
                length = await base.call(sample, SAMPLE.GetActualDataLength) | 0;
                times[0] = scratch;
                times[1] = scratch + 8;
                const timed = await base.call(sample, SAMPLE.GetTime, times);
                outgoing.start = timed === S_OK || timed === VFW_S_NO_STOP_TIME
                    ? Number(guest.i64(scratch)) : undefined;
                outgoing.stop = timed === S_OK ? Number(guest.i64(scratch + 8)) : undefined;
                outgoing.discontinuity = gap;
                outgoing.length = frameBytes(state.output);
                skipped = false;
                const result = await base.deliver(out, outgoing, true);
                return skipped && result === S_FALSE ? S_OK : result;
            }
            finally
            {
                data = 0;
                times[0] = times[1] = pointer[0] = 0;
                if (state.input === scratch + BITMAP_AT + X.SIZE)
                {
                    guest.fill(scratch, 0, 16);
                }
            }
        };
        return serialReceiver(receive);
    };

    const define = base.defineFilter({
        clsid: CLSID_AVI_DECOMPRESSOR,
        state: ()=>({ hic: 0, input: 0, output: 0, begun: false, gap: false }),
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
                        state.gap = false;
                    }
                    if (state.input !== 0)
                    {
                        freeHeader(state.input);
                        state.input = 0;
                    }
                },
                receive: receiver(filter),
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
                state.gap = false;
                await end(state);
            }
            return S_OK;
        },
    });

    return new Map([[CLSID_AVI_DECOMPRESSOR, define]]);
}

