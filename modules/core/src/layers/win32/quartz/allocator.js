/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * quartz.dll's memory allocator, CLSID_MemoryAllocator: the IMemAllocator two
 * pins agree on to pass samples, and the IMediaSample/IMediaSample2 each buffer
 * is handed out as.
 *
 * What a program can observe is documented and is what this keeps: properties
 * are set while decommitted and no sample is out; Commit makes the buffers in
 * the program's memory, GetBuffer hands one out (waiting for a release when all
 * are out, unless AM_GBF_NOWAIT), Decommit refuses further buffers and leaves
 * those out valid until they come back, when the memory goes. A sample comes
 * back to the pool on its last Release with its flags, times and media type
 * cleared - its actual length stays, as quartz's does - and a sample's own media
 * type is a copy the sample owns, handed out as another copy in task memory.
 *
 * Every sample handed out is an object of its own over a buffer of the pool:
 * the pool is the buffers, and an object is made each time one leaves it.
 */

import { describe } from '../common/com-interface.js';
import { pointerWidth } from '../common/pointers.js';
import { struct } from '../../../system/layout.js';
import {
    CLSID_MEMORY_ALLOCATOR, IID_IMEDIA_SAMPLE, IID_IMEDIA_SAMPLE2, IID_IMEM_ALLOCATOR,
    IMEDIA_SAMPLE_SLOTS,
    IMEDIA_SAMPLE2_SLOTS, IMEM_ALLOCATOR_SLOTS,
} from './interfaces.js';
import { createComObject } from '../ole32/objects.js';
import { mediaTypes } from '../common/media-type.js';

const S_OK = 0x00000000;
const S_FALSE = 0x00000001;
const E_POINTER = 0x80004003;
const E_INVALIDARG = 0x80070057;
const VFW_E_BADALIGN = 0x8004020e;
const VFW_E_ALREADY_COMMITTED = 0x8004020f;
const VFW_E_BUFFERS_OUTSTANDING = 0x80040210;
const VFW_E_NOT_COMMITTED = 0x80040211;
const VFW_E_SIZENOTSET = 0x80040212;
const VFW_E_TIMEOUT = 0x8004022e;
const VFW_E_SAMPLE_TIME_NOT_SET = 0x80040249;
const VFW_E_MEDIA_TIME_NOT_SET = 0x80040251;
const VFW_E_BUFFER_OVERFLOW = 0x8004020d;
const VFW_S_NO_STOP_TIME = 0x00040270;

/** IMemAllocator::GetBuffer's dwFlags: answer at once rather than wait for a buffer. */
const AM_GBF_NOWAIT = 0x4;

/** AM_SAMPLE2_PROPERTIES::dwSampleFlags. */
const AM_SAMPLE_SPLICEPOINT = 0x1;
const AM_SAMPLE_PREROLL = 0x2;
const AM_SAMPLE_DATADISCONTINUITY = 0x4;
const AM_SAMPLE_TYPECHANGED = 0x8;
const AM_SAMPLE_TIMEVALID = 0x10;
const AM_SAMPLE_STOPVALID = 0x100;

/** ALLOCATOR_PROPERTIES: four LONGs. */
const PROPERTIES = { BUFFERS: 0, SIZE: 4, ALIGN: 8, PREFIX: 12, BYTES: 16 };

/** AM_SAMPLE2_PROPERTIES (strmif.h). */
const AM_SAMPLE2_PROPERTIES = struct([['cbData', 'u32'], ['dwTypeSpecificFlags', 'u32'],
    ['dwSampleFlags', 'u32'], ['lActual', 'i32'], ['tStart', 'i64'], ['tStop', 'i64'],
    ['dwStreamId', 'u32'], ['pMediaType', 'ptr'], ['pbBuffer', 'ptr'], ['cbBuffer', 'i32']]);


/**
 * @typedef {Object} AllocatorHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate  The task heap's, which CoTaskMemFree frees.
 * @property {(address: number) => void} free
 * @property {(object: import('../ole32/objects.js').ComObject, iid: string) => number} publish
 */

/**
 * @typedef {Object} Buffer
 * @property {number} memory   The block's start, as allocated.
 * @property {number} data     Where the sample's bytes begin, past the prefix and aligned.
 * @property {number} actual   Kept from one use of the buffer to the next.
 * @property {number} reserved  A downstream sample held while this buffer is out.
 * @property {() => Promise<void>} [lastRelease]
 */

/**
 * @typedef {Object} Partner
 * @property {(buffer: Buffer, flags: number) => Promise<number>} acquire
 * @property {(sample: number) => Promise<number>} release
 */

/**
 * @typedef {Object} SampleState
 * @property {AllocatorState} pool
 * @property {Buffer} buffer
 * @property {number} flags
 * @property {number} typeFlags
 * @property {number} stream
 * @property {number} start
 * @property {number} stop
 * @property {number | null} mediaStart
 * @property {number | null} mediaStop
 * @property {number} mediaType  The sample's own AM_MEDIA_TYPE, or 0.
 */

/**
 * @typedef {Object} AllocatorState
 * @property {{ buffers: number, size: number, align: number, prefix: number }} properties
 * @property {boolean} committed
 * @property {Buffer[]} free
 * @property {number} out        Samples handed out and not yet back.
 * @property {(() => void)[]} waiting  GetBuffer calls waiting for a buffer.
 * @property {boolean} gone      The allocator's last reference went.
 */

/**
 * The memory allocator's class.
 *
 * @param {AllocatorHost} host
 * @param {Partner} [partner]
 * @returns {() => import('../ole32/objects.js').ComClassDefinition}
 */
export function createMemoryAllocator(host, partner){
    const { guest } = host;
    const width = pointerWidth(guest.pointerSize);
    const SAMPLE2 = AM_SAMPLE2_PROPERTIES.at(guest.pointerSize);

    const media = mediaTypes(guest, host);
    /**
     * A copy of an AM_MEDIA_TYPE in task memory, its format block copied too,
     * as CreateMediaType makes one: 0 for no memory.
     *
     * @param {number} source
     */
    const copyMediaType = source=>{
        const copy = host.allocate(media.SIZE);
        if (copy && !media.copy(copy, source))
        {
            host.free(copy);
            return 0;
        }
        return copy;
    };

    /** @param {number} type */
    const freeMediaType = type=>{
        if (type === 0)
        {
            return;
        }
        media.freeFormat(type);
        host.free(type);
    };

    /**
     * The buffers' memory goes once the pool is decommitted and every sample is back.
     *
     * @param {AllocatorState} pool
     */
    const settle = pool=>{
        if (!pool.committed && pool.out === 0)
        {
            for (const buffer of pool.free)
            {
                host.free(buffer.memory);
            }
            pool.free = [];
        }
    };

    /** @type {Record<string, (state: SampleState, args: number[]) => number>} */
    const sample = {
        /** HRESULT GetPointer(BYTE **ppBuffer) */
        GetPointer: (state, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            guest.setPtr(out, state.buffer.data);
            return S_OK;
        },
        /** LONG GetSize(void) */
        GetSize: state=>state.pool.properties.size,
        /** HRESULT GetTime(REFERENCE_TIME *pTimeStart, REFERENCE_TIME *pTimeEnd) */
        GetTime: (state, [start, end])=>{
            if (!(state.flags & AM_SAMPLE_TIMEVALID))
            {
                return VFW_E_SAMPLE_TIME_NOT_SET;
            }
            if (start === 0 || end === 0)
            {
                return E_POINTER;
            }
            guest.set64(start, Math.trunc(state.start));
            // With no stop time the end answered is the start's next tick.
            const stopped = (state.flags & AM_SAMPLE_STOPVALID) !== 0;
            guest.set64(end, Math.trunc(stopped ? state.stop : state.start + 1));
            return stopped ? S_OK : VFW_S_NO_STOP_TIME;
        },
        /** HRESULT SetTime(REFERENCE_TIME *pTimeStart, REFERENCE_TIME *pTimeEnd) */
        SetTime: (state, [start, end])=>{
            state.flags &= ~(AM_SAMPLE_TIMEVALID | AM_SAMPLE_STOPVALID);
            if (start !== 0)
            {
                state.start = Number(guest.i64(start));
                state.flags |= AM_SAMPLE_TIMEVALID;
                if (end !== 0)
                {
                    state.stop = Number(guest.i64(end));
                    state.flags |= AM_SAMPLE_STOPVALID;
                }
            }
            return S_OK;
        },
        IsSyncPoint: state=>(state.flags & AM_SAMPLE_SPLICEPOINT ? S_OK : S_FALSE),
        SetSyncPoint: (state, [on])=>setFlag(state, AM_SAMPLE_SPLICEPOINT, on),
        IsPreroll: state=>(state.flags & AM_SAMPLE_PREROLL ? S_OK : S_FALSE),
        SetPreroll: (state, [on])=>setFlag(state, AM_SAMPLE_PREROLL, on),
        /** LONG GetActualDataLength(void) */
        GetActualDataLength: state=>state.buffer.actual,
        /** HRESULT SetActualDataLength(LONG lLen) */
        SetActualDataLength: (state, [length])=>{
            if ((length | 0) < 0 || (length | 0) > state.pool.properties.size)
            {
                return VFW_E_BUFFER_OVERFLOW;
            }
            state.buffer.actual = length | 0;
            return S_OK;
        },
        /** HRESULT GetMediaType(AM_MEDIA_TYPE **ppMediaType) */
        GetMediaType: (state, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            if (!(state.flags & AM_SAMPLE_TYPECHANGED))
            {
                guest.setPtr(out, 0);
                return S_FALSE;
            }
            guest.setPtr(out, copyMediaType(state.mediaType));
            return S_OK;
        },
        /** HRESULT SetMediaType(AM_MEDIA_TYPE *pMediaType) */
        SetMediaType: (state, [type])=>{
            freeMediaType(state.mediaType);
            state.mediaType = 0;
            state.flags &= ~AM_SAMPLE_TYPECHANGED;
            if (type)
            {
                state.mediaType = copyMediaType(type);
                state.flags |= AM_SAMPLE_TYPECHANGED;
            }
            return S_OK;
        },
        IsDiscontinuity: state=>(state.flags & AM_SAMPLE_DATADISCONTINUITY ? S_OK : S_FALSE),
        SetDiscontinuity: (state, [on])=>setFlag(state, AM_SAMPLE_DATADISCONTINUITY, on),
        /** HRESULT GetMediaTime(LONGLONG *pTimeStart, LONGLONG *pTimeEnd) */
        GetMediaTime: (state, [start, end])=>{
            if (state.mediaStart === null || state.mediaStop === null)
            {
                return VFW_E_MEDIA_TIME_NOT_SET;
            }
            if (start === 0 || end === 0)
            {
                return E_POINTER;
            }
            guest.set64(start, Math.trunc(state.mediaStart));
            guest.set64(end, Math.trunc(state.mediaStop));
            return S_OK;
        },
        /** HRESULT SetMediaTime(LONGLONG *pTimeStart, LONGLONG *pTimeEnd) */
        SetMediaTime: (state, [start, end])=>{
            // Both or neither: one alone leaves the media time unset.
            const both = start !== 0 && end !== 0;
            state.mediaStart = both ? Number(guest.i64(start)) : null;
            state.mediaStop = both ? Number(guest.i64(end)) : null;
            return S_OK;
        },
    };

    /** @param {SampleState} state @param {number} flag @param {number} on */
    function setFlag(state, flag, on){
        state.flags = on ? state.flags | flag : state.flags & ~flag;
        return S_OK;
    }

    /** @type {Record<string, (state: SampleState, args: number[]) => number>} */
    const sample2 = {
        /** HRESULT GetProperties(DWORD cbProperties, BYTE *pbProperties) */
        GetProperties: (state, [bytes, out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            const props = new Uint8Array(SAMPLE2.SIZE);
            const view = new DataView(props.buffer);
            view.setUint32(SAMPLE2.cbData, SAMPLE2.SIZE, true);
            view.setUint32(SAMPLE2.dwTypeSpecificFlags, state.typeFlags, true);
            view.setUint32(SAMPLE2.dwSampleFlags, state.flags, true);
            view.setInt32(SAMPLE2.lActual, state.buffer.actual, true);
            view.setBigInt64(SAMPLE2.tStart, BigInt(state.start), true);
            view.setBigInt64(SAMPLE2.tStop, BigInt(state.stop), true);
            view.setUint32(SAMPLE2.dwStreamId, state.stream, true);
            width.set(view, SAMPLE2.pMediaType, state.mediaType);
            width.set(view, SAMPLE2.pbBuffer, state.buffer.data);
            view.setInt32(SAMPLE2.cbBuffer, state.pool.properties.size, true);
            guest.setBytes(out, props.subarray(0, Math.min(bytes >>> 0,
                SAMPLE2.SIZE)));
            return S_OK;
        },
        /** HRESULT SetProperties(DWORD cbProperties, const BYTE *pbProperties) */
        SetProperties: (state, [bytes, from])=>{
            if (from === 0)
            {
                return E_POINTER;
            }
            if ((bytes >>> 0) < SAMPLE2.pMediaType)
            {
                return E_INVALIDARG;
            }
            const at = from;
            state.typeFlags = guest.u32(at + SAMPLE2.dwTypeSpecificFlags);
            // The type-changed flag is SetMediaType's to give or take.
            state.flags = guest.u32(at + SAMPLE2.dwSampleFlags) & ~AM_SAMPLE_TYPECHANGED
                | state.flags & AM_SAMPLE_TYPECHANGED;
            state.buffer.actual = guest.u32(at + SAMPLE2.lActual) | 0;
            state.start = Number(guest.i64(at + SAMPLE2.tStart));
            state.stop = Number(guest.i64(at + SAMPLE2.tStop));
            state.stream = guest.u32(at + SAMPLE2.dwStreamId);
            return S_OK;
        },
    };

    /** @param {Buffer} buffer */
    const releasePartner = async buffer=>{
        const held = buffer.reserved;
        buffer.reserved = 0;
        if (held)
        {
            await partner?.release(held);
        }
    };

    /** @param {AllocatorState} pool @param {Buffer} buffer */
    const recycle = (pool, buffer)=>{
        pool.out--;
        pool.free.push(buffer);
        pool.waiting.shift()?.();
        settle(pool);
    };

    /**
     * Hands a buffer out as a sample with one reference.
     *
     * @param {AllocatorState} pool @param {Buffer} buffer @returns {number} the IMediaSample
     */
    const handOut = (pool, buffer)=>{
        /** @type {SampleState} */
        const state = {
            pool, buffer, flags: 0, typeFlags: 0, stream: 0, start: 0, stop: 0,
            mediaStart: null, mediaStop: null, mediaType: 0,
        };
        const object = createComObject(CLSID_MEMORY_ALLOCATOR, {
            state,
            interfaces: [
                describe(IID_IMEDIA_SAMPLE, IMEDIA_SAMPLE_SLOTS, sample),
                describe(IID_IMEDIA_SAMPLE2, IMEDIA_SAMPLE2_SLOTS,
                    { ...sample, ...sample2 }),
            ],
            lastRelease: buffer.lastRelease,
            // A waiting GetBuffer gets first use of the returned buffer.
            destroy: ()=>{
                freeMediaType(state.mediaType);
                recycle(pool, buffer);
            },
        });
        return host.publish(object, IID_IMEDIA_SAMPLE);
    };

    /**
     * A transform may need the output sample's format before the source fills
     * the input. Count the input as outstanding while waiting for the output.
     * @param {AllocatorState} pool @param {Buffer} buffer @param {Partner} pair
     * @param {number} out @param {number} flags
     */
    const paired = async(pool, buffer, pair, out, flags)=>{
        let given = false;
        try
        {
            const answer = await pair.acquire(buffer, flags);
            if (answer !== S_OK || !pool.committed)
            {
                guest.setPtr(out, 0);
                return answer !== S_OK ? answer : VFW_E_NOT_COMMITTED;
            }
            guest.setPtr(out, handOut(pool, buffer));
            given = true;
            return S_OK;
        }
        finally
        {
            if (!given)
            {
                try
                {
                    await releasePartner(buffer);
                }
                finally
                {
                    recycle(pool, buffer);
                }
            }
        }
    };

    /** @type {Record<string, (state: AllocatorState, args: number[]) => number | Promise<number>>} */
    const allocator = {
        /** HRESULT SetProperties(ALLOCATOR_PROPERTIES *pRequest, ALLOCATOR_PROPERTIES *pActual) */
        SetProperties: (pool, [request, actual])=>{
            if (request === 0 || actual === 0)
            {
                return E_POINTER;
            }
            const buffers = guest.u32(request + PROPERTIES.BUFFERS) | 0;
            const size = guest.u32(request + PROPERTIES.SIZE) | 0;
            const align = guest.u32(request + PROPERTIES.ALIGN) | 0;
            const prefix = guest.u32(request + PROPERTIES.PREFIX) | 0;
            if (align <= 0 || (align & align - 1) !== 0)
            {
                return VFW_E_BADALIGN;
            }
            if (pool.committed)
            {
                return VFW_E_ALREADY_COMMITTED;
            }
            if (pool.out > 0)
            {
                return VFW_E_BUFFERS_OUTSTANDING;
            }
            pool.properties = { buffers, size, align, prefix };
            const answer = new Uint8Array(PROPERTIES.BYTES);
            const view = new DataView(answer.buffer);
            view.setInt32(PROPERTIES.BUFFERS, buffers, true);
            view.setInt32(PROPERTIES.SIZE, size, true);
            view.setInt32(PROPERTIES.ALIGN, align, true);
            view.setInt32(PROPERTIES.PREFIX, prefix, true);
            guest.setBytes(actual, answer);
            return S_OK;
        },
        /** HRESULT GetProperties(ALLOCATOR_PROPERTIES *pProps) */
        GetProperties: (pool, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            const { buffers, size, align, prefix } = pool.properties;
            const answer = new Uint8Array(PROPERTIES.BYTES);
            const view = new DataView(answer.buffer);
            view.setInt32(PROPERTIES.BUFFERS, buffers, true);
            view.setInt32(PROPERTIES.SIZE, size, true);
            view.setInt32(PROPERTIES.ALIGN, align, true);
            view.setInt32(PROPERTIES.PREFIX, prefix, true);
            guest.setBytes(out, answer);
            return S_OK;
        },
        /** HRESULT Commit(void) */
        Commit: pool=>{
            const { buffers, size, align, prefix } = pool.properties;
            if (size <= 0)
            {
                return VFW_E_SIZENOTSET;
            }
            if (pool.committed)
            {
                return S_OK;
            }
            // Buffers made for an earlier commit and back in the pool are kept.
            while (pool.free.length + pool.out < buffers)
            {
                const memory = host.allocate(prefix + size + align);
                const data = Math.ceil((memory + prefix) / align) * align;
                /** @type {Buffer} */
                const buffer = { memory, data, actual: size, reserved: 0 };
                if (partner)
                {
                    buffer.lastRelease = ()=>releasePartner(buffer);
                }
                pool.free.push(buffer);
            }
            pool.committed = true;
            return S_OK;
        },
        /** HRESULT Decommit(void) */
        Decommit: pool=>{
            pool.committed = false;
            // A GetBuffer waiting for a buffer is told the allocator is decommitted.
            for (const next of pool.waiting.splice(0))
            {
                next();
            }
            settle(pool);
            return S_OK;
        },
        /**
         * HRESULT GetBuffer(IMediaSample **ppBuffer, REFERENCE_TIME *pStartTime,
         *                   REFERENCE_TIME *pEndTime, DWORD dwFlags)
         */
        GetBuffer: (pool, [out, , , flags])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            /** @returns {number | Promise<number> | null} */
            const take = ()=>{
                if (!pool.committed)
                {
                    guest.setPtr(out, 0);
                    return VFW_E_NOT_COMMITTED;
                }
                const buffer = pool.free.shift();
                if (!buffer)
                {
                    return null;
                }
                pool.out++;
                if (partner)
                {
                    return paired(pool, buffer, partner, out, flags);
                }
                guest.setPtr(out, handOut(pool, buffer));
                return S_OK;
            };
            const now = take();
            if (now !== null)
            {
                return now;
            }
            if (flags & AM_GBF_NOWAIT)
            {
                guest.setPtr(out, 0);
                return VFW_E_TIMEOUT;
            }
            // Every buffer is out: the caller waits for one to come back.
            return new Promise(resolve=>{
                const retry = ()=>{
                    const answer = take();
                    if (answer === null)
                    {
                        pool.waiting.push(retry);
                        return;
                    }
                    resolve(answer);
                };
                pool.waiting.push(retry);
            });
        },
        /** HRESULT ReleaseBuffer(IMediaSample *pBuffer) */
        ReleaseBuffer: ()=>S_OK,
    };

    return ()=>{
        /** @type {AllocatorState} */
        const pool = {
            properties: { buffers: 0, size: 0, align: 0, prefix: 0 },
            committed: false, free: [], out: 0, waiting: [], gone: false,
        };
        return {
            state: pool,
            aggregatable: true,
            // The allocator going decommits it: samples still out keep their
            // buffers, and the memory goes with the last of them.
            destroy: ()=>{
                pool.gone = true;
                pool.committed = false;
                settle(pool);
            },
            interfaces: [describe(IID_IMEM_ALLOCATOR, IMEM_ALLOCATOR_SLOTS, allocator)],
        };
    };
}
