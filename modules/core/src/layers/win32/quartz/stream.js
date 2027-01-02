/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { writeRecords } from '../../../system/records.js';
/**
 * The streaming half of a filter graph: a source that feeds a filter the
 * program wrote itself.
 *
 * A program that wants a film's frames in a texture rather than in a window
 * builds a renderer on the SDK's base classes, adds it with AddFilter, adds the
 * file with AddSourceFilter and connects the source's pin to the renderer's.
 * On Windows the graph puts a splitter, a decompressor and a colour converter
 * between the two. Here the source's pin already offers what such a renderer
 * accepts -- uncompressed bottom-up RGB24 described by a VIDEOINFOHEADER --
 * because the decoder behind it is the media layer's. What the renderer can
 * observe is the same either way: a connection made through its
 * ReceiveConnection, an allocator handed to NotifyAllocator, and samples
 * arriving through IMemInputPin::Receive on a thread that is not the program's
 * own, then EndOfStream.
 *
 * Every call into the program's objects that is not made on behalf of a call
 * the program is in the middle of goes through one thread, in order: a sample
 * owed by the clock, the end of the stream, a flush for a seek, the releases a
 * torn-down graph owes. That order is what the base classes assume of an
 * upstream pin -- no Receive overlaps another, a flush is not overtaken by the
 * sample before it -- and one queue gives it for nothing.
 *
 * The decoded source sends untimed samples, paced by the film's frame rate
 * against the host clock. A renderer presents each one as it arrives.
 */

import { createComObject } from '../ole32/objects.js';
import { AM_MEDIA_TYPE, mediaTypes, VIDEOINFOHEADER } from '../common/media-type.js';
import { BITMAPINFOHEADER } from '../gdi32/structs.js';
import { write } from '../../../system/layout.js';
import { describe, handlersOf } from '../common/com-interface.js';
import { pointerWidth } from '../common/pointers.js';
import { FORMAT_VIDEO_INFO, MEDIATYPE_VIDEO } from './filter.js';
import { MEDIASUBTYPE } from './colorspace.js';
import {
    CLSID_ASYNC_READER, IBASE_FILTER_SLOTS, IID_IBASE_FILTER, IID_IMEDIA_FILTER,
    IID_IMEDIA_SAMPLE, IID_IMEM_ALLOCATOR, IID_IMEM_INPUT_PIN, IID_IPERSIST, IID_IPIN,
    IMEDIA_FILTER_SLOTS, IMEDIA_SAMPLE_SLOTS, IMEM_ALLOCATOR_SLOTS, IPIN_SLOTS,
    FILTER_INFO, IID_IMEDIA_SEEKING, IID_IREFERENCE_CLOCK, IID_IAM_FILTER_MISC_FLAGS,
    MAX_NAME, PIN_INFO, VTABLE,
} from './interfaces.js';

const S_OK = 0x00000000;
const S_FALSE = 0x00000001;
/** A filter still on its way to the state it was told, as GetState answers. */
const VFW_S_STATE_INTERMEDIATE = 0x00040237;
const VFW_S_CANT_CUE = 0x00040268;
/** IMediaFilter::GetState, IUnknown's three and IPersist's one before it. */
const FILTER_GET_STATE = 7;
const E_OUTOFMEMORY = 0x8007000e;
const E_FAIL = 0x80004005;
const E_NOTIMPL = 0x80004001;
const E_NOINTERFACE = 0x80004002;
const VFW_S_DUPLICATE_NAME = 0x0004022d;
const VFW_E_DUPLICATE_NAME = 0x8004022d;
const E_POINTER = 0x80004003;
const E_UNEXPECTED = 0x8000ffff;
const VFW_E_NOT_FOUND = 0x80040216;
const VFW_E_CANNOT_CONNECT = 0x80040217;
const VFW_E_ALREADY_CONNECTED = 0x80040204;
const VFW_E_INVALID_DIRECTION = 0x80040208;
const VFW_E_NOT_CONNECTED = 0x80040209;
const VFW_E_NO_AUDIO_HARDWARE = 0x80040256;
const VFW_E_NO_TRANSPORT = 0x80040266;
const VFW_E_SAMPLE_TIME_NOT_SET = 0x80040249;
const VFW_E_MEDIA_TIME_NOT_SET = 0x80040251;

const PINDIR_OUTPUT = 1;
const AM_FILTER_MISC_FLAGS_IS_RENDERER = 1;
const AM_SEEKING_RETURN_TIME = 8;
const PIN_NAME = 'Output';

const STATE_STOPPED = 0;
const STATE_PAUSED = 1;
const STATE_RUNNING = 2;
const MERIT_DO_NOT_USE = 0x200000;

/** A REFERENCE_TIME is a hundred nanoseconds. */
const TICKS_PER_SECOND = 10_000_000;

/** The same catch-up budget the window path keeps; see graph.js. */
const FRAMES_PER_TICK = 4;

/**
 * @typedef {import('./clip.js').VideoClip} VideoClip
 * @typedef {import('../ole32/objects.js').ComObject} ComObject
 */

/**
 * @typedef {Object} StreamHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} free
 * @property {(entry: number, args: (number | bigint)[], thread: any) => Promise<number>} callGuest
 * @property {() => any} currentThread
 * @property {(object: ComObject, iid: string) => number} publish
 * @property {(pointer: number) => any} objectAt
 * @property {{ deliver: (entry: number, args: number[], done?: () => void, tag?: any) => void,
 *              drop: (tag: any) => { done?: (answer: number) => void }[] }} notices
 *           The thread calls owed to the program's objects are made on; `drop`
 *           takes back the queued ones of a source that is going.
 */

/**
 * @typedef {Object} Source
 * @property {string} name
 * @property {string} path
 * @property {VideoClip | null} clip
 * @property {ComObject} filter
 * @property {ComObject} pin
 * @property {ComObject} allocator
 * @property {ComObject} sample
 * @property {number} filterState
 * @property {number} width
 * @property {number} height
 * @property {number} stride
 * @property {number} size
 * @property {number} buffer       Guest memory a sample's bytes are in.
 * @property {number} actual
 * @property {boolean} discontinuity
 * @property {number} peer         The renderer's input pin, one reference held; 0 unconnected.
 * @property {number} memInput     Its IMemInputPin, one reference held.
 * @property {boolean} busy        A Receive is queued or running.
 * @property {Promise<void> | null} receiving
 *           Settles when that Receive has returned, for a teardown to wait on.
 * @property {boolean} ended       EndOfStream has been sent.
 * @property {boolean} videoDone   No more pictures, possibly still draining sound.
 * @property {boolean} autoAudio   RenderFile owns the audio track.
 * @property {number} shown
 * @property {number | null} startedAt
 */

/**
 * Converts a row-aligned part of a BGRA frame into bottom-up RGB24.
 *
 * @param {Uint8Array} bgra @param {Uint8Array} out
 * @param {number} width @param {number} height @param {number} stride
 * @param {number} [first]  The first output row in this part.
 */
export function packBottomUpRgb24(bgra, out, width, height, stride, first = 0){
    const rows = Math.min(height - first, Math.floor(out.length / stride));
    for (let row = 0; row < rows; row++)
    {
        let to = row * stride;
        let from = (height - 1 - first - row) * width * 4;
        for (let x = 0; x < width; x++, from += 4, to += 3)
        {
            out[to] = bgra[from];
            out[to + 1] = bgra[from + 1];
            out[to + 2] = bgra[from + 2];
        }
        const end = (row + 1) * stride;
        while (to < end)
        {
            out[to++] = 0;
        }
    }
}

/**
 * @param {StreamHost} host
 */
export function createStreaming(host){
    const { guest } = host;
    const { quadword } = pointerWidth(guest.pointerSize);
    /**
     * An out the caller may pass as NULL, a dword or, `set` the port's
     * `setPtr`, a pointer: E_POINTER for none.
     *
     * @param {number} address @param {number} value
     * @param {(at: number, value: number) => void} [set]
     */
    const answerOut = (address, value, set = guest.set32)=>{
        if (address === 0)
        {
            return E_POINTER;
        }
        set(address, value);
        return S_OK;
    };
    /** @param {number} address @param {number} value */
    const answerPointer = (address, value)=>answerOut(address, value, guest.setPtr);

    /**
     * A method of one of the program's objects, called on the thread the
     * program is calling in on.
     *
     * @param {any} thread @param {number} self @param {number} slot
     * @param {(number | bigint)[]} [args]
     */
    const call = async(thread, self, slot, args = [])=>
        (await host.callGuest(guest.method(self, slot), [self, ...args], thread)) >>> 0;

    /**
     * The same, owed from no call in particular: queued on the streaming thread,
     * behind whatever is already owed.
     *
     * @param {number} self @param {number} slot @param {number[]} [args] @param {() => void} [done]
     * @param {any} [tag]
     */
    const later = (self, slot, args = [], done, tag)=>
        host.notices.deliver(guest.method(self, slot), [self, ...args], done, tag);

    /** @param {number} result */
    const failed = result=>(result | 0) < 0;

    /** @param {any} thread @param {number} self @param {number} iid */
    const queryInto = (thread, self, iid)=>{
        guest.setPtr(iid + 16, 0);
        return call(thread, self, VTABLE.QueryInterface, [iid, iid + 16]);
    };

    /** @param {any} thread @param {number} self @param {string} iid @returns {Promise<number>} */
    const queryInterface = async(thread, self, iid)=>{
        const scratch = host.allocate(16 + guest.pointerSize);
        if (!scratch)
        {
            return 0;
        }
        try
        {
            guest.setGuid(scratch, iid);
            const result = await queryInto(thread, self, scratch);
            return failed(result) ? 0 : guest.ptr(scratch + 16);
        }
        finally
        {
            host.free(scratch);
        }
    };

    /**
     * Renderers ask upstream through their pins. Every stream receives a seek.
     * The last stream sets the graph's limit.
     * @param {any} thread @param {number[]} filters @param {number} slot
     * @param {number[]} args @param {boolean} [seconds]
     */
    const seek = async(thread, filters, slot, args, seconds = false)=>{
        const setting = slot === VTABLE.SeekingSetPositions;
        const capabilities = slot === VTABLE.SeekingGetCapabilities;
        const out = args[0];
        if (!filters.length)
        {
            if (capabilities)
            {
                return answerOut(out, 0);
            }
            if (!setting)
            {
                guest.set64(out, 0n);
            }
            return E_NOTIMPL;
        }
        const iid = host.allocate(16 + guest.pointerSize);
        if (!iid)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            guest.setGuid(iid, IID_IMEDIA_SEEKING);
            const current = setting ? guest.i64(out) : 0n;
            const stop = setting ? guest.i64(args[2]) : 0n;
            let latest = null;
            let common = null;
            for (let i = filters.length - 1; i >= 0; --i)
            {
                const hr = await queryInto(thread, filters[i], iid);
                if (hr === E_NOINTERFACE || hr === E_NOTIMPL)
                {
                    continue;
                }
                if (failed(hr))
                {
                    return hr;
                }
                const seeking = guest.ptr(iid + 16);
                if (!seeking)
                {
                    return E_UNEXPECTED;
                }
                try
                {
                    // Each stream starts with the original input unless the caller
                    // requested the preceding filter's adjusted time in place.
                    if (setting && !(args[1] & AM_SEEKING_RETURN_TIME))
                    {
                        guest.set64(out, current);
                    }
                    if (setting && !(args[3] & AM_SEEKING_RETURN_TIME))
                    {
                        guest.set64(args[2], stop);
                    }
                    const result = await call(thread, seeking, slot, args);
                    if (result === E_NOTIMPL)
                    {
                        continue;
                    }
                    if (failed(result))
                    {
                        return result;
                    }
                    if (capabilities)
                    {
                        const mask = guest.u32(out);
                        common = common === null ? mask : common & mask;
                        continue;
                    }
                    const time = guest.i64(out);
                    if (setting || latest === null || time > latest)
                    {
                        latest = time;
                    }
                }
                finally
                {
                    await call(thread, seeking, VTABLE.Release);
                }
            }
            if (capabilities)
            {
                return answerOut(out, common ?? 0);
            }
            if (latest === null)
            {
                if (!setting)
                {
                    guest.set64(out, 0n);
                }
                return E_NOTIMPL;
            }
            if (seconds)
            {
                guest.setF64(out, Number(latest) / TICKS_PER_SECOND);
            }
            else
            {
                guest.set64(out, latest);
            }
            return S_OK;
        }
        finally
        {
            host.free(iid);
        }
    };

    /** The media type a connection is offered, written where the renderer can read it. @param {Source} source */
    const writeMediaType = source=>{
        const T = AM_MEDIA_TYPE.at(guest.pointerSize);
        const V = VIDEOINFOHEADER;
        const at = host.allocate(T.SIZE + V.SIZE);
        const format = at + T.SIZE;
        guest.fill(at, 0, T.SIZE);
        guest.setGuid(at + T.majortype, MEDIATYPE_VIDEO);
        guest.setGuid(at + T.subtype, MEDIASUBTYPE.RGB24);
        guest.set32(at + T.bFixedSizeSamples, 1);
        guest.set32(at + T.lSampleSize, source.size);
        guest.setGuid(at + T.formattype, FORMAT_VIDEO_INFO);
        guest.set32(at + T.cbFormat, V.SIZE);
        guest.setPtr(at + T.pbFormat, format);
        // VIDEOINFOHEADER after it, in the same block: no pointers, one layout.
        guest.fill(format, 0, V.SIZE);
        const fps = source.clip?.fps ?? 0;
        write(guest, format, V, 'AvgTimePerFrame',
            BigInt(fps > 0 ? Math.round(TICKS_PER_SECOND / fps) : 0));
        const B = BITMAPINFOHEADER;
        const bitmap = format + V.bmiHeader;
        guest.set32(bitmap + B.biSize, B.SIZE);
        guest.set32(bitmap + B.biWidth, source.width);
        // Positive: bottom-up, as every uncompressed RGB DIB a decoder hands out.
        guest.set32(bitmap + B.biHeight, source.height);
        guest.set16(bitmap + B.biPlanes, 1);
        guest.set16(bitmap + B.biBitCount, 24);
        guest.set32(bitmap + B.biSizeImage, source.size);
        return at;
    };

    /** @param {Source} source @param {() => void} [done] */
    const disconnect = (source, done)=>{
        if (source.peer === 0)
        {
            done?.();
            return S_FALSE;
        }
        later(source.peer, VTABLE.PinDisconnect);
        later(source.peer, VTABLE.Release);
        later(source.memInput, VTABLE.Release, [], done);
        source.peer = 0;
        source.memInput = 0;
        return S_OK;
    };

    /**
     * What a program's renderer is connected to: our pin, offering RGB24.
     *
     * The renderer copies the media type while it accepts it, so the copy here
     * is gone once ReceiveConnection returns. The allocator is ours -- an output
     * pin may insist on its own -- and is handed over the way CBaseOutputPin
     * hands over the one it decided on.
     *
     * @param {Source} source @param {number} peer @param {any} [thread] @returns {Promise<number>}
     */
    const connect = async(source, peer, thread = host.currentThread())=>{
        if (source.peer !== 0)
        {
            return VFW_E_ALREADY_CONNECTED;
        }
        if (peer === 0)
        {
            return E_POINTER;
        }
        const mediaType = writeMediaType(source);
        const accepted = await call(thread, peer, VTABLE.PinReceiveConnection,
            [host.publish(source.pin, IID_IPIN), mediaType]);
        host.free(mediaType);
        if (failed(accepted))
        {
            return VFW_E_CANNOT_CONNECT;
        }
        const memInput = await queryInterface(thread, peer, IID_IMEM_INPUT_PIN);
        if (memInput === 0)
        {
            await call(thread, peer, VTABLE.PinDisconnect);
            return VFW_E_NO_TRANSPORT;
        }
        await call(thread, peer, VTABLE.AddRef);
        source.peer = peer;
        source.memInput = memInput;
        const notified = await call(thread, memInput, VTABLE.MemNotifyAllocator,
            [host.publish(source.allocator, IID_IMEM_ALLOCATOR), 0]);
        if (failed(notified))
        {
            disconnect(source);
            return notified;
        }
        return S_OK;
    };

    /**
     * Advances a connected source as far as the clock says and sends the
     * newest frame, or the end of the stream. One sample at a time: the next
     * waits for the renderer to have returned from this one.
     *
     * @param {Source} source @param {number} nowMs
     * @param {number | null} [heardMs]  The audio clock, when it is moving.
     * @param {boolean} [drained]  All tracks can finish.
     */
    const feed = (source, nowMs, heardMs = null, drained = true)=>{
        const clip = source.clip;
        if (!clip || source.peer === 0 || source.busy || source.ended)
        {
            return;
        }
        if (source.startedAt === null)
        {
            source.startedAt = nowMs - source.shown * 1000 / clip.fps;
        }
        // A guest presents the sample immediately. Do not advance it by the
        // mixer's prefetch lead or catch up on time spent waiting for audio.
        const position = heardMs ?? (nowMs - source.startedAt);
        if (heardMs !== null)
        {
            source.startedAt = nowMs - heardMs;
        }
        const want = Math.floor(position * clip.fps / 1000) + 1;
        let packed = false;
        let decoded = 0;
        // The picture alone: its sound is a reading of its own, and nothing
        // connected here hears it.
        while (!source.videoDone && source.shown < want && decoded < FRAMES_PER_TICK)
        {
            const what = clip.decode();
            if (what !== 'frame')
            {
                source.videoDone = what === 'end';
                break;
            }
            source.shown++;
            decoded++;
            const frame = clip.frame();
            if (frame)
            {
                // The decoder owns the frame until its next call. Finish all
                // rows in the guest sample while the frame is still valid.
                const { width, height, stride } = source;
                writeRecords(guest, source.buffer, source.size, (chunk, at)=>
                    packBottomUpRgb24(frame, chunk, width, height, stride, at / stride), stride);
                packed = true;
            }
        }
        if (source.shown < want && !source.videoDone && heardMs === null)
        {
            // A stall slows the film rather than throwing frames away.
            source.startedAt = nowMs - source.shown * 1000 / clip.fps;
        }
        if (packed)
        {
            source.actual = source.size;
            source.busy = true;
            /** @type {() => void} */
            let returned = ()=>{};
            source.receiving = new Promise(resolve=>{
                returned = resolve;
            });
            const sample = host.publish(source.sample, IID_IMEDIA_SAMPLE);
            later(source.memInput, VTABLE.MemReceive, [sample],
                ()=>{
                    source.busy = false;
                    source.receiving = null;
                    source.discontinuity = false;
                    returned();
                }, source);
        }
        if (source.videoDone && drained)
        {
            source.ended = true;
            later(source.peer, VTABLE.PinEndOfStream, [], undefined, source);
        }
    };

    /**
     * Back to the start: the decoder reads forward only, so the file is opened
     * again, and the renderer is flushed the way a seek flushes it -- which is
     * also what clears the end of stream it was holding.
     *
     * @param {Source} source @param {VideoClip | null} clip
     */
    const restart = (source, clip)=>{
        source.clip?.close();
        source.clip = clip;
        source.shown = 0;
        source.startedAt = null;
        source.ended = false;
        source.videoDone = false;
        source.discontinuity = true;
        if (source.peer !== 0)
        {
            later(source.peer, VTABLE.PinBeginFlush, [], undefined, source);
            later(source.peer, VTABLE.PinEndFlush, [], undefined, source);
        }
    };

    /** @param {Source} source */
    const close = source=>{
        source.clip?.close();
        source.clip = null;
        // The renderer may hold the last sample to repaint with until it is
        // disconnected, so its bytes go only once that has happened.
        disconnect(source, ()=>host.free(source.buffer));
    };

    /**
     * A source for a clip, with its pin, allocator and one sample.
     *
     * @param {VideoClip} clip @param {string} path @param {string} name
     * @param {() => number} graph  The graph's IFilterGraph, for QueryFilterInfo.
     * @returns {Source}
     */
    const createSource = (clip, path, name, graph)=>{
        const width = clip.width;
        const height = clip.height;
        const stride = (width * 3 + 3) & ~3;
        const size = stride * height;
        /** @type {Source} */
        const source = /** @type {any} */ ({
            path, name, clip, filterState: STATE_STOPPED, width, height, stride, size,
            buffer: host.allocate(size), actual: 0,
            discontinuity: true, peer: 0, memInput: 0, busy: false, receiving: null, ended: false,
            shown: 0, startedAt: null, videoDone: false, autoAudio: false,
        });

        /** @type {Record<string, (state: Source, args: number[]) => number>} */
        const sample = {
            GetPointer: (s, [out])=>answerPointer(out, s.buffer),
            GetSize: s=>s.size,
            // The source paces delivery so the renderer can show each sample on arrival.
            GetTime: ()=>VFW_E_SAMPLE_TIME_NOT_SET,
            SetTime: ()=>S_OK,
            IsSyncPoint: ()=>S_OK,
            SetSyncPoint: ()=>S_OK,
            IsPreroll: ()=>S_FALSE,
            SetPreroll: ()=>S_OK,
            GetActualDataLength: s=>s.actual,
            SetActualDataLength: (s, [length])=>{
                s.actual = Math.min(length >>> 0, s.size);
                return S_OK;
            },
            GetMediaType: (s, [out])=>{
                answerPointer(out, 0);
                return S_FALSE;
            },
            SetMediaType: ()=>S_OK,
            IsDiscontinuity: s=>(s.discontinuity ? S_OK : S_FALSE),
            SetDiscontinuity: (s, [value])=>{
                s.discontinuity = value !== 0;
                return S_OK;
            },
            GetMediaTime: ()=>VFW_E_MEDIA_TIME_NOT_SET,
            SetMediaTime: ()=>S_OK,
        };
        source.sample = createComObject(IID_IMEDIA_SAMPLE, {
            state: source, interfaces: [describe(IID_IMEDIA_SAMPLE, IMEDIA_SAMPLE_SLOTS, sample)],
        });

        /** ALLOCATOR_PROPERTIES: cBuffers, cbBuffer, cbAlign, cbPrefix. @param {Source} s @param {number} out */
        const properties = (s, out)=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            guest.set32s(out, [1, s.size, 1, 0]);
            return S_OK;
        };
        /** @type {Record<string, (state: Source, args: number[]) => number>} */
        const allocator = {
            // One buffer of the frame's size, whatever was asked: the actual
            // properties say so, which is how an allocator answers a request it
            // cannot meet exactly.
            SetProperties: (s, [, actual])=>properties(s, actual),
            GetProperties: (s, [out])=>properties(s, out),
            Commit: ()=>S_OK,
            Decommit: ()=>S_OK,
            GetBuffer: (s, [out])=>{
                s.sample.addRef();
                return answerPointer(out, host.publish(s.sample, IID_IMEDIA_SAMPLE));
            },
            ReleaseBuffer: ()=>S_OK,
        };
        source.allocator = createComObject(IID_IMEM_ALLOCATOR, {
            state: source,
            interfaces: [describe(IID_IMEM_ALLOCATOR, IMEM_ALLOCATOR_SLOTS, allocator)],
        });

        /** @type {Record<string, (state: Source, args: number[]) => number | Promise<number>>} */
        const pin = {
            Connect: (s, [peer])=>connect(s, peer),
            ReceiveConnection: ()=>VFW_E_INVALID_DIRECTION,
            Disconnect: s=>disconnect(s),
            ConnectedTo: (s, [out])=>{
                if (s.peer === 0)
                {
                    answerPointer(out, 0);
                    return VFW_E_NOT_CONNECTED;
                }
                const thread = host.currentThread();
                return call(thread, s.peer, VTABLE.AddRef).then(()=>answerPointer(out, s.peer));
            },
            QueryPinInfo: (s, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                s.filter.addRef();
                const info = PIN_INFO.at(guest.pointerSize);
                guest.fill(out, 0, info.SIZE);
                guest.setPtr(out + info.pFilter, host.publish(s.filter, IID_IBASE_FILTER));
                guest.set32(out + info.dir, PINDIR_OUTPUT);
                guest.writeWide(out + info.achName, PIN_NAME, MAX_NAME);
                return S_OK;
            },
            QueryDirection: (s, [out])=>answerOut(out, PINDIR_OUTPUT),
            QueryAccept: ()=>S_OK,
            EndOfStream: ()=>E_UNEXPECTED,
            BeginFlush: ()=>E_UNEXPECTED,
            EndFlush: ()=>E_UNEXPECTED,
            NewSegment: ()=>S_OK,
        };
        source.pin = createComObject(IID_IPIN, {
            state: source, interfaces: [describe(IID_IPIN, IPIN_SLOTS, pin)],
        });

        /** @type {Record<string, (state: Source, args: number[]) => number>} */
        const filter = {
            GetClassID: (s, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                guest.setGuid(out, CLSID_ASYNC_READER);
                return S_OK;
            },
            Stop: s=>{
                s.filterState = 0;
                return S_OK;
            },
            Pause: s=>{
                s.filterState = 1;
                return S_OK;
            },
            Run: s=>{
                s.filterState = 2;
                return S_OK;
            },
            GetState: (s, [, out])=>answerOut(out, s.filterState),
            SetSyncSource: ()=>S_OK,
            GetSyncSource: (s, [out])=>answerPointer(out, 0),
            FindPin: (s, [id, out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                if (id === 0 || guest.wstr(id, MAX_NAME * 2) !== PIN_NAME)
                {
                    answerPointer(out, 0);
                    return VFW_E_NOT_FOUND;
                }
                s.pin.addRef();
                return answerPointer(out, host.publish(s.pin, IID_IPIN));
            },
            QueryFilterInfo: (s, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                guest.fill(out, 0, filterInfo.SIZE);
                guest.writeWide(out + filterInfo.achName, s.name, MAX_NAME);
                return answerPointer(out + filterInfo.pGraph, graph());
            },
            JoinFilterGraph: ()=>S_OK,
        };
        source.filter = createComObject(CLSID_ASYNC_READER, {
            state: source,
            interfaces: [
                describe(IID_IPERSIST, IMEDIA_FILTER_SLOTS.slice(0, 1),
                    handlersOf(IMEDIA_FILTER_SLOTS.slice(0, 1), filter)),
                describe(IID_IMEDIA_FILTER, IMEDIA_FILTER_SLOTS,
                    handlersOf(IMEDIA_FILTER_SLOTS, filter)),
                describe(IID_IBASE_FILTER, IBASE_FILTER_SLOTS, filter),
            ],
        });
        return source;
    };

    /**
     * A producer can send NewSegment and samples before Pause returns.
     * Visit the receiving filters first, even if they joined the graph last.
     *
     * @param {any} thread @param {number[]} filters @param {number} slot @param {bigint} [start]
     */
    const each = async(thread, filters, slot, start = 0n)=>{
        const args = slot === VTABLE.FilterRun ? quadword(start) : [];
        const count = filters.length;
        if (count === 0)
        {
            return S_OK;
        }
        if (count === 1)
        {
            const answer = await call(thread, filters[0], slot, args);
            return failed(answer) || answer === S_FALSE ? answer : S_OK;
        }
        const info = PIN_INFO.at(guest.pointerSize);
        const out = host.allocate(info.SIZE + count);
        // Stop must reach every filter even when we cannot order them.
        if (!out && slot !== VTABLE.FilterStop)
        {
            return E_OUTOFMEMORY;
        }
        const seen = out + info.SIZE;
        let result = S_OK;
        /** @param {number} pin @param {number} peer */
        const downstream = async(pin, peer)=>{
            const next = await ownerOf(thread, peer, out);
            if (next && guest.u32(out + info.dir) === 0)
            {
                const index = filters.indexOf(next);
                if (index >= 0 && index < count)
                {
                    await visit(index);
                }
            }
        };
        /** @param {number} index @returns {Promise<void>} */
        const visit = async index=>{
            const filter = filters[index];
            if (!filter || (out && guest.u8(seen + index)))
            {
                return;
            }
            if (out)
            {
                guest.set8(seen + index, 1);
                await connections(thread, filter, out, downstream);
            }
            const answer = await call(thread, filter, slot, args);
            // Preserve the first failure or an intermediate state from any renderer.
            result = failed(result) ? result
                : failed(answer) || answer === S_FALSE ? answer : result;
        };
        try
        {
            if (out)
            {
                guest.fill(seen, 0, count);
            }
            for (let i = 0; i < count; i++)
            {
                await visit(i);
            }
            return result;
        }
        finally
        {
            if (out)
            {
                host.free(out);
            }
        }
    };

    /**
     * A paused filter may still be on the way to Run or Stop. A live
     * source that cannot cue takes precedence over a pending transition.
     * @param {number[]} filters @param {number} timeout @param {number} target
     */
    const states = async(filters, timeout, target)=>{
        const thread = host.currentThread();
        const slot = host.allocate(4);
        if (!slot)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            let result = S_OK;
            for (const filter of filters)
            {
                const hr = await call(thread, filter, FILTER_GET_STATE, [timeout >>> 0, slot]);
                if (failed(hr))
                {
                    return hr;
                }
                const state = guest.u32(slot);
                if (hr === S_OK && state !== target && state !== STATE_PAUSED)
                {
                    return E_FAIL;
                }
                if (hr === VFW_S_CANT_CUE)
                {
                    result = hr;
                }
                else if (result === S_OK && (hr === VFW_S_STATE_INTERMEDIATE || state !== target))
                {
                    result = VFW_S_STATE_INTERMEDIATE;
                }
            }
            return result;
        }
        finally
        {
            host.free(slot);
        }
    };

    /**
     * Even S_FALSE supplies a time. Only a failing HRESULT leaves it undefined.
     * @param {any} thread @param {number} clock
     */
    const referenceTime = async(thread, clock)=>{
        const out = host.allocate(8);
        if (!out)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            const hr = await call(thread, clock, VTABLE.ClockGetTime, [out]);
            return failed(hr) ? hr : guest.i64(out);
        }
        finally
        {
            host.free(out);
        }
    };

    /**
     * A filter can supply the graph's time base only while connected.
     * @param {any} thread @param {number[]} filters
     */
    const connectedClock = async(thread, filters)=>{
        for (let i = filters.length - 1; i >= 0; --i)
        {
            const filter = filters[i];
            const clock = await queryInterface(thread, filter, IID_IREFERENCE_CLOCK);
            if (!clock)
            {
                continue;
            }
            const out = host.allocate(guest.pointerSize);
            let connected = false;
            let selected = false;
            try
            {
                if (out)
                {
                    await connections(thread, filter, out, async()=>{ connected = true; });
                    selected = connected;
                }
            }
            finally
            {
                if (out)
                {
                    host.free(out);
                }
                if (!selected)
                {
                    await call(thread, clock, VTABLE.Release);
                }
            }
            if (connected)
            {
                return clock;
            }
        }
        return 0;
    };

    /**
     * Keep the old source alive until every filter has accepted the new one.
     * @param {any} thread @param {number[]} filters @param {number} clock
     * @param {number} before
     */
    const setClock = async(thread, filters, clock, before)=>{
        for (let i = 0; i < filters.length; i++)
        {
            const hr = await call(thread, filters[i], VTABLE.FilterSetSyncSource, [clock]);
            if (failed(hr))
            {
                for (let j = i - 1; j >= 0; j--)
                {
                    await call(thread, filters[j], VTABLE.FilterSetSyncSource, [before]);
                }
                return hr;
            }
        }
        return S_OK;
    };

    const filterInfo = FILTER_INFO.at(guest.pointerSize);

    /** QueryFilterInfo hands out a graph reference along with the name.
     * @param {any} thread @param {number} filter @param {number} at */
    const readName = async(thread, filter, at)=>{
        guest.set16(at + filterInfo.achName, 0);
        guest.setPtr(at + filterInfo.pGraph, 0);
        if (failed(await call(thread, filter, VTABLE.FilterQueryInfo, [at])))
        {
            return false;
        }
        const graph = guest.ptr(at + filterInfo.pGraph);
        if (graph)
        {
            await call(thread, graph, VTABLE.Release);
        }
        return true;
    };

    /** @param {number} a @param {number | string} b */
    const sameName = (a, b)=>{
        for (let offset = 0; offset < MAX_NAME * 2; offset += 2)
        {
            const unit = guest.u16(a + offset);
            const other = typeof b === 'string' ? b.charCodeAt(offset / 2) || 0
                : guest.u16(b + offset);
            if (unit !== other)
            {
                return false;
            }
            if (!unit)
            {
                return true;
            }
        }
        return false;
    };

    /**
     * The filters own their names after JoinFilterGraph. Query them in place
     * so the graph never keeps a caller's string or a second list of names.
     * @param {any} thread @param {number[]} filters @param {Source | null} source
     * @param {number} name @param {number} at
     */
    const named = async(thread, filters, source, name, at)=>{
        for (let i = filters.length - 1; i >= 0; --i)
        {
            const filter = filters[i];
            if (await readName(thread, filter, at) && sameName(name, at + filterInfo.achName))
            {
                return filter;
            }
        }
        return source && sameName(name, source.name) ? source.filter : 0;
    };

    /**
     * @param {number[]} filters @param {Source | null} source
     * @param {number} name @param {number} out
     */
    const findByName = async(filters, source, name, out)=>{
        if (!out)
        {
            return E_POINTER;
        }
        guest.setPtr(out, 0);
        if (!name)
        {
            return E_POINTER;
        }
        const thread = host.currentThread();
        const at = host.allocate(filterInfo.SIZE);
        if (!at)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            const match = await named(thread, filters, source, name, at);
            if (!match)
            {
                return VFW_E_NOT_FOUND;
            }
            if (typeof match === 'number')
            {
                await call(thread, match, VTABLE.AddRef);
                return answerPointer(out, match);
            }
            await match.addRef(IID_IBASE_FILTER);
            return answerPointer(out, host.publish(match, IID_IBASE_FILTER));
        }
        finally
        {
            host.free(at);
        }
    };

    /**
     * @param {number[]} filters @param {Source | null} source @param {number} filter
     * @param {number} graph @param {number} name @param {number} clock
     */
    const join = async(filters, source, filter, graph, name, clock)=>{
        const thread = host.currentThread();
        const scratch = host.allocate(filterInfo.SIZE * 2);
        if (!scratch)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            const generated = scratch + filterInfo.SIZE + filterInfo.achName;
            if (!name)
            {
                await readName(thread, filter, scratch + filterInfo.SIZE);
            }
            let label = name || generated;
            const occupied = guest.u16(label)
                && await named(thread, filters, source, label, scratch);
            if (occupied || !guest.u16(label))
            {
                // Leave room for a space, four decimal digits and the terminator.
                let length = 0;
                while (length < MAX_NAME - 6 && guest.u16(label + length * 2))
                {
                    length++;
                }
                if (length)
                {
                    if (label !== generated)
                    {
                        guest.copy(generated, label, length * 2);
                    }
                    guest.set16(generated + length++ * 2, 32);
                }
                label = generated;
                guest.set16(label + (length + 4) * 2, 0);
                let serial = 0;
                do {
                    if (++serial > 9999)
                    {
                        return VFW_E_DUPLICATE_NAME;
                    }
                    let value = serial;
                    for (let i = 3; i >= 0; --i)
                    {
                        guest.set16(label + (length + i) * 2, 48 + value % 10);
                        value = Math.floor(value / 10);
                    }
                }
                while (await named(thread, filters, source, label, scratch));
            }
            await call(thread, filter, VTABLE.AddRef);
            let accepted = false;
            try
            {
                const joined = await call(thread, filter, VTABLE.FilterJoinGraph, [graph, label]);
                if (failed(joined))
                {
                    return joined;
                }
                if (clock)
                {
                    const sync = await call(thread, filter, VTABLE.FilterSetSyncSource, [clock]);
                    if (failed(sync))
                    {
                        await call(thread, filter, VTABLE.FilterJoinGraph, [0, 0]);
                        return sync;
                    }
                }
                accepted = true;
                return name && occupied ? VFW_S_DUPLICATE_NAME : joined;
            }
            finally
            {
                if (!accepted)
                {
                    await call(thread, filter, VTABLE.Release);
                }
            }
        }
        finally
        {
            host.free(scratch);
        }
    };

    /** Out of the graph, from any thread: queued. @param {number} filter @param {boolean} running */
    const leave = (filter, running)=>{
        if (running)
        {
            later(filter, VTABLE.FilterStop);
        }
        later(filter, VTABLE.FilterJoinGraph, [0, 0]);
        later(filter, VTABLE.Release);
    };

    /**
     * A transform can expose new outputs when its input connects. Enumerate
     * those separately and keep the original cursor alive until the attempt ends.
     * @param {any} thread @param {number} filter @param {number} out
     * @param {(pin: number, filter: number, output: number) => Promise<boolean>} visit
     * @param {number} [output]
     */
    const pinsOf = async(thread, filter, out, visit, output = 0)=>{
        guest.setPtr(out, 0);
        if (failed(await call(thread, filter, VTABLE.FilterEnumPins, [out])))
        {
            return false;
        }
        return visitObjects(thread, guest.ptr(out), out, visit, filter, output);
    };

    /**
     * A renderer has inputs but no output. A filter without exposed pins
     * can still be a destination for the graph's seeking calls.
     * @param {any} thread @param {number[]} filters
     */
    const rendererCount = async(thread, filters)=>{
        if (filters.length < 2)
        {
            return filters.length;
        }
        const out = host.allocate(16 + guest.pointerSize);
        if (!out)
        {
            return E_OUTOFMEMORY;
        }
        let count = 0;
        /** @type {boolean} */
        let input;
        /** @param {number} pin */
        const isOutput = async pin=>{
            if (failed(await call(thread, pin, VTABLE.PinQueryDirection, [out])))
            {
                return false;
            }
            if (guest.u32(out) === PINDIR_OUTPUT)
            {
                return true;
            }
            input = true;
            return false;
        };
        try
        {
            for (const filter of filters)
            {
                guest.setGuid(out, IID_IAM_FILTER_MISC_FLAGS);
                if (!failed(await queryInto(thread, filter, out)) && guest.ptr(out + 16))
                {
                    const misc = guest.ptr(out + 16);
                    try
                    {
                        count += (await call(thread, misc, VTABLE.GetMiscFlags))
                            & AM_FILTER_MISC_FLAGS_IS_RENDERER;
                    }
                    finally
                    {
                        await call(thread, misc, VTABLE.Release);
                    }
                    continue;
                }
                input = false;
                if (await pinsOf(thread, filter, out, isOutput))
                {
                    continue;
                }
                if (!input)
                {
                    guest.setGuid(out, IID_IMEDIA_SEEKING);
                    if (failed(await queryInto(thread, filter, out)) || !guest.ptr(out + 16))
                    {
                        continue;
                    }
                    await call(thread, guest.ptr(out + 16), VTABLE.Release);
                }
                count++;
            }
            return count;
        }
        finally
        {
            host.free(out);
        }
    };

    /**
     * IEnumPins and IEnumMoniker both return one owned interface per Next.
     * @param {any} thread @param {number} list @param {number} out
     * @param {(entry: number, owner: number, output: number) => Promise<boolean>} visit
     * @param {number} owner @param {number} output
     */
    const visitObjects = async(thread, list, out, visit, owner, output)=>{
        if (!list)
        {
            return false;
        }
        try
        {
            for (;;)
            {
                // A renderer's input pin may be made by the asking.
                guest.setPtr(out, 0);
                const entry = await call(thread, list, VTABLE.EnumNext, [1, out, 0]) === S_OK
                    ? guest.ptr(out) : 0;
                if (!entry)
                {
                    break;
                }
                try
                {
                    if (await visit(entry, owner, output))
                    {
                        return true;
                    }
                }
                finally
                {
                    await call(thread, entry, VTABLE.Release);
                }
            }
            return false;
        }
        finally
        {
            await call(thread, list, VTABLE.Release);
        }
    };

    /**
     * @param {any} thread @param {number} filter @param {number} out
     * @param {(pin: number, peer: number) => Promise<void>} visit
     */
    const connections = (thread, filter, out, visit)=>pinsOf(thread, filter, out, async pin=>{
        guest.setPtr(out, 0);
        if (await call(thread, pin, VTABLE.PinConnectedTo, [out]) === S_OK)
        {
            const peer = guest.ptr(out);
            if (peer)
            {
                try
                {
                    await visit(pin, peer);
                }
                finally
                {
                    await call(thread, peer, VTABLE.Release);
                }
            }
        }
        return false;
    });

    /** @param {any} thread @param {number} pin @param {number} direction @param {number} out */
    const available = async(thread, pin, direction, out)=>{
        if (failed(await call(thread, pin, VTABLE.PinQueryDirection, [out]))
            || guest.u32(out) !== direction)
        {
            return false;
        }
        guest.setPtr(out, 0);
        const hr = await call(thread, pin, VTABLE.PinConnectedTo, [out]);
        if (!failed(hr) && guest.ptr(out))
        {
            await call(thread, guest.ptr(out), VTABLE.Release);
        }
        if (hr !== VFW_E_NOT_CONNECTED)
        {
            return false;
        }
        // A leading tilde reserves the pin for an explicit connection.
        const name = out + PIN_INFO.at(guest.pointerSize).achName;
        guest.set16(name, 0);
        await ownerOf(thread, pin, out);
        return guest.u16(name) !== 0x7e;
    };

    /** @param {any} thread @param {number} pin @param {number} out */
    const ownerOf = async(thread, pin, out)=>{
        guest.setPtr(out, 0);
        if (failed(await call(thread, pin, VTABLE.PinQueryPinInfo, [out])))
        {
            return 0;
        }
        const owner = guest.ptr(out + PIN_INFO.at(guest.pointerSize).pFilter);
        if (owner)
        {
            await call(thread, owner, VTABLE.Release);
        }
        return owner;
    };

    const media = mediaTypes(guest, host);
    const T = AM_MEDIA_TYPE.at(guest.pointerSize);

    /**
     * A mapper candidate joins provisionally. Its constructor reference and
     * the graph's reference have different lifetimes on success.
     * @param {any} thread @param {number} graph @param {number} moniker
     * @param {number} out @param {number} from
     * @param {(pin: number, filter: number, output: number) => Promise<boolean>} tryInput
     */
    const tryMoniker = async(thread, graph, moniker, out, from, tryInput)=>{
        const iid = out + guest.pointerSize;
        guest.setGuid(iid, IID_IBASE_FILTER);
        guest.setPtr(out, 0);
        const bound = await call(thread, moniker, VTABLE.MonikerBindToObject, [0, 0, iid, out]);
        const filter = guest.ptr(out);
        if (failed(bound) || !filter)
        {
            return false;
        }
        try
        {
            if (failed(await call(thread, graph, VTABLE.GraphAddFilter, [filter, 0])))
            {
                return false;
            }
            let keep = false;
            try
            {
                keep = await pinsOf(thread, filter, out, tryInput, from);
                return keep;
            }
            finally
            {
                if (!keep)
                {
                    await call(thread, graph, VTABLE.GraphRemoveFilter, [filter]);
                }
            }
        }
        finally
        {
            await call(thread, filter, VTABLE.Release);
        }
    };

    /**
     * AM_MEDIA_TYPE begins with the adjacent major and subtype GUIDs the
     * mapper accepts. Let it read that pair before releasing the offered type.
     * @param {any} thread @param {number} mapper @param {number} type @param {number} out
     */
    const candidates = async(thread, mapper, type, out)=>{
        const unknown = guest.ptr(type + T.pUnk);
        try
        {
            guest.setPtr(out, 0);
            const hr = await call(thread, mapper, VTABLE.MapperEnumMatchingFilters,
                [out, 0, 0, MERIT_DO_NOT_USE + 1, 1, 1, type + T.majortype,
                    0, 0, 0, 1, 0, 0, 0, 0]);
            return failed(hr) ? 0 : guest.ptr(out);
        }
        finally
        {
            media.freeFormat(type);
            host.free(type);
            if (unknown)
            {
                await call(thread, unknown, VTABLE.Release);
            }
        }
    };

    /**
     * @param {any} thread @param {number} graph @param {number} mapper
     * @param {number} out @param {number} from
     * @param {(pin: number, filter: number, output: number) => Promise<boolean>} tryInput
     */
    const registered = async(thread, graph, mapper, out, from, tryInput)=>{
        guest.setPtr(out, 0);
        const hr = await call(thread, from, VTABLE.PinEnumMediaTypes, [out]);
        if (failed(hr))
        {
            return hr;
        }
        /** @param {number} moniker */
        const attempt = moniker=>tryMoniker(thread, graph, moniker, out, from, tryInput);
        const types = guest.ptr(out);
        if (!types)
        {
            return VFW_E_CANNOT_CONNECT;
        }
        try
        {
            while (await call(thread, types, VTABLE.EnumNext, [1, out, 0]) === S_OK)
            {
                const type = guest.ptr(out);
                if (!type)
                {
                    break;
                }
                const list = await candidates(thread, mapper, type, out);
                if (await visitObjects(thread, list, out, attempt, graph, from))
                {
                    return S_OK;
                }
            }
            return VFW_E_CANNOT_CONNECT;
        }
        finally
        {
            await call(thread, types, VTABLE.Release);
        }
    };

    /**
     * Only the links made on this branch belong to the search. An existing
     * connection is never torn down to make room for a different path.
     * @param {any} thread @param {number[]} filters @param {number} from @param {number} into
     * @param {number} [graph] @param {number} [mapper]
     */
    const connectGraph = async(thread, filters, from, into, graph = 0, mapper = 0)=>{
        const direct = await call(thread, from, VTABLE.PinConnect, [into, 0]);
        // Preserve the pin's success status on a direct connection.
        if (!failed(direct) || direct === VFW_E_NOT_CONNECTED
            || direct === VFW_E_NO_AUDIO_HARDWARE)
        {
            return direct;
        }
        const count = filters.length;
        if (!count && !mapper)
        {
            return VFW_E_CANNOT_CONNECT;
        }
        const info = PIN_INFO.at(guest.pointerSize);
        const out = host.allocate(info.SIZE + count);
        if (!out)
        {
            return E_OUTOFMEMORY;
        }
        const used = out + info.SIZE;
        /** @param {number} next @returns {Promise<boolean>} */
        const tryOutput = async next=>{
            if (next === from || !await available(thread, next, PINDIR_OUTPUT, out))
            {
                return false;
            }
            const result = await call(thread, next, VTABLE.PinConnect, [into, 0]);
            return !failed(result) || through(next);
        };
        /** @param {number} input @param {number} filter @param {number} output */
        const tryInput = async(input, filter, output)=>{
            if (input === into || !await available(thread, input, 0, out)
                || failed(await call(thread, output, VTABLE.PinConnect, [input, 0])))
            {
                return false;
            }
            let keep = false;
            try
            {
                keep = await pinsOf(thread, filter, out, tryOutput);
                return keep;
            }
            finally
            {
                if (!keep)
                {
                    await call(thread, input, VTABLE.PinDisconnect);
                    await call(thread, output, VTABLE.PinDisconnect);
                }
            }
        };
        /** @param {number} output @returns {Promise<boolean>} */
        const through = async output=>{
            for (let i = count - 1; i >= 0; --i)
            {
                const filter = filters[i];
                if (!filter || guest.u8(used + i))
                {
                    continue;
                }
                guest.set8(used + i, 1);
                if (await pinsOf(thread, filter, out, tryInput, output))
                {
                    return true;
                }
                guest.set8(used + i, 0);
            }
            return false;
        };
        try
        {
            guest.fill(used, 0, count);
            const first = await ownerOf(thread, from, out);
            const last = await ownerOf(thread, into, out);
            for (let i = 0; i < count; i++)
            {
                if (filters[i] === first || filters[i] === last)
                {
                    guest.set8(used + i, 1);
                }
            }
            if (await through(from))
            {
                return S_OK;
            }
            return mapper ? await registered(thread, graph, mapper, out, from, tryInput)
                : VFW_E_CANNOT_CONNECT;
        }
        finally
        {
            host.free(out);
        }
    };

    /**
     * The source into the first free input of the program's own filters, none where no pin takes
     * it.
     *
     * @param {Source | null} source @param {number[]} filters @param {any} thread
     */
    const renderTo = async(source, filters, thread)=>{
        const out = source ? host.allocate(PIN_INFO.at(guest.pointerSize).SIZE) : 0;
        if (!source || !out)
        {
            return false;
        }
        try
        {
            for (const filter of filters)
            {
                if (await pinsOf(thread, filter, out, async pin=>
                    await available(thread, pin, 0, out)
                        && await connect(source, pin, thread) === S_OK))
                {
                    return true;
                }
            }
            return false;
        }
        finally
        {
            host.free(out);
        }
    };

    /**
     * A running renderer needs a chance to hold its last frame. Even if
     * Pause fails, Stop must still reach the whole graph.
     * @param {any} thread @param {number[]} filters @param {number} state
     */
    const stop = async(thread, filters, state)=>{
        if (state === STATE_RUNNING)
        {
            await each(thread, filters, VTABLE.FilterPause);
        }
        return state === STATE_STOPPED ? S_OK : each(thread, filters, VTABLE.FilterStop);
    };

    /** Connected pins hold their filters alive. @param {any} thread @param {number} filter */
    const disconnectPins = async(thread, filter)=>{
        const out = host.allocate(guest.pointerSize);
        if (!out)
        {
            return;
        }
        try
        {
            await connections(thread, filter, out, async(pin, peer)=>{
                await call(thread, peer, VTABLE.PinDisconnect);
                await call(thread, pin, VTABLE.PinDisconnect);
            });
        }
        finally
        {
            host.free(out);
        }
    };

    /** @param {number} filter @param {number} clock */
    const remove = async(filter, clock)=>{
        const thread = host.currentThread();
        await disconnectPins(thread, filter);
        if (clock)
        {
            await call(thread, filter, VTABLE.FilterSetSyncSource, [0]);
        }
        await call(thread, filter, VTABLE.FilterJoinGraph, [0, 0]);
        await call(thread, filter, VTABLE.Release);
        return S_OK;
    };

    /**
     * A program can free its filters and site as soon as Release returns.
     * Finish outstanding deliveries and release every reference on its caller.
     * @param {Source | null} source @param {number[]} filters @param {number} state
     * @param {number} clock @param {number} site
     */
    const teardown = async(source, filters, state, clock, site)=>{
        const thread = host.currentThread();
        if (source)
        {
            // A sample taken back before it started is one nobody waits for.
            const dropped = host.notices.drop(source);
            if (dropped.some(notice=>notice.done !== undefined))
            {
                source.busy = false;
                source.receiving = null;
            }
            source.clip?.close();
            source.clip = null;
            source.ended = true;
            // A sample on its way into the renderer finishes first, as a
            // streaming thread is waited for when its filter stops.
            await source.receiving;
        }
        await stop(thread, filters, state);
        if (source && source.peer !== 0)
        {
            const { peer, memInput } = source;
            source.peer = 0;
            source.memInput = 0;
            await call(thread, peer, VTABLE.PinDisconnect);
            await call(thread, peer, VTABLE.Release);
            await call(thread, memInput, VTABLE.Release);
        }
        if (source)
        {
            host.free(source.buffer);
        }
        for (const filter of filters)
        {
            await disconnectPins(thread, filter);
        }
        for (const filter of filters)
        {
            if (clock)
            {
                await call(thread, filter, VTABLE.FilterSetSyncSource, [0]);
            }
            await call(thread, filter, VTABLE.FilterJoinGraph, [0, 0]);
            await call(thread, filter, VTABLE.Release);
        }
        if (clock)
        {
            await call(thread, clock, VTABLE.Release);
        }
        if (site)
        {
            await call(thread, site, VTABLE.Release);
        }
    };

    return { createSource, connect, renderTo, feed, restart, close, each, states, join, findByName,
        leave, remove, teardown, connectedClock, referenceTime, setClock, call, later,
        connectGraph, seek, rendererCount, stop };
}
