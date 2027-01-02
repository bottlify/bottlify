/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Pins connect only while stopped so a streaming thread sees a settled type.
 * The output tries the input's preferences first, then its own offers.
 * An input refuses an unsupported type or a peer that is not an output.
 */

import { deadlineOf } from '@bottlify/cellar';
import { timerAt } from '@bottlify/cellar/advanced';
import { createMemoryAllocator } from './allocator.js';
import { createComObject } from '../ole32/objects.js';
import { AM_MEDIA_TYPE, mediaTypes } from '../common/media-type.js';
import { describe, handlersOf } from '../common/com-interface.js';
import {
    CLSID_MEMORY_ALLOCATOR, IBASE_FILTER_SLOTS, IID_IBASE_FILTER, IID_IMEDIA_FILTER,
    IID_IMEM_ALLOCATOR, IID_IMEM_INPUT_PIN, IID_IPERSIST, IID_IPIN, IMEDIA_FILTER_SLOTS, IPIN_SLOTS,
    FILTER_INFO, MAX_NAME, PIN_INFO, VTABLE,
} from './interfaces.js';
import { pointerWidth } from '../common/pointers.js';
import { utf16z } from '../common/utf16.js';

/**
 * The filter removes a waiter before waking it. A deadline must remove it
 * too, or the next sample will wake a caller that has already returned.
 *
 * @param {(() => void)[]} waiting @param {number} timeout  guest DWORD
 * @returns {Promise<void>}
 */
export const waitForFilter = (waiting, timeout)=>new Promise(resolve=>{
    if ((timeout >>> 0) === 0xffffffff)
    {
        waiting.push(resolve);
        return;
    }
    const wake = ()=>{
        timer.clear();
        resolve();
    };
    const timer = timerAt(deadlineOf(timeout >>> 0), ()=>{
        const index = waiting.indexOf(wake);
        if (index >= 0)
        {
            waiting.splice(index, 1);
            resolve();
        }
    });
    waiting.push(wake);
});

/** @param {(() => void)[]} waiting */
export function wakeFilter(waiting){
    for (const wake of waiting)
    {
        wake();
    }
    waiting.length = 0;
}

const IID_IPERSIST_PROPERTY_BAG = '{37D84F60-42CB-11CE-8135-00AA004BB851}';
const IPERSIST_PROPERTY_BAG_SLOTS = [
    'HRESULT GetClassID(CLSID *pClassID)',
    'HRESULT InitNew(void)',
    'HRESULT Load(IPropertyBag *pPropBag, IErrorLog *pErrorLog)',
    'HRESULT Save(IPropertyBag *pPropBag, BOOL fClearDirty, BOOL fSaveAllProperties)',
];

const S_OK = 0x00000000;
const S_FALSE = 0x00000001;
const E_NOTIMPL = 0x80004001 | 0;
const E_NOINTERFACE = 0x80004002 | 0;
const E_POINTER = 0x80004003 | 0;
const VFW_E_BUFFER_OVERFLOW = 0x8004020d | 0;
const E_UNEXPECTED = 0x8000ffff | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const E_INVALIDARG = 0x80070057 | 0;
const VFW_E_ALREADY_CONNECTED = 0x80040204 | 0;
const VFW_E_INVALID_DIRECTION = 0x80040208 | 0;
const VFW_E_NOT_CONNECTED = 0x80040209 | 0;
const VFW_E_NO_ALLOCATOR = 0x8004020a | 0;
const VFW_E_NOT_FOUND = 0x80040216 | 0;
const VFW_E_NO_ACCEPTABLE_TYPES = 0x80040207 | 0;
const VFW_E_TYPE_NOT_ACCEPTED = 0x8004022a | 0;
const VFW_E_NOT_STOPPED = 0x80040224 | 0;
const VFW_E_WRONG_STATE = 0x80040227 | 0;
const VFW_E_NO_TRANSPORT = 0x80040266 | 0;

const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';
export const IID_IENUM_FILTERS = '{56A86893-0AD4-11CE-B03A-0020AF0BA770}';
const VFW_E_ENUM_OUT_OF_SYNC = 0x80040203 | 0;
const IID_IENUM_PINS = '{56A86892-0AD4-11CE-B03A-0020AF0BA770}';
const IID_IENUM_MEDIA_TYPES = '{89C31040-846B-11CE-97D3-00AA0055595A}';
const IID_IQUALITY_CONTROL = '{56A868A5-0AD4-11CE-B03A-0020AF0BA770}';

/** IMemInputPin. */
const IMEM_INPUT_PIN_SLOTS = [
    'HRESULT GetAllocator(IMemAllocator **ppAllocator)',
    'HRESULT NotifyAllocator(IMemAllocator *pAllocator, BOOL bReadOnly)',
    'HRESULT GetAllocatorRequirements(ALLOCATOR_PROPERTIES *pProps)',
    'HRESULT Receive(IMediaSample *pSample)',
    'HRESULT ReceiveMultiple(IMediaSample **pSamples, long nSamples, long *nSamplesProcessed)',
    'HRESULT ReceiveCanBlock(void)',
];
/** Filter, pin and media type enumerators have the same slots. */
const IENUM_SLOTS = [
    'HRESULT Next(ULONG celt, IUnknown **rgelt, ULONG *pceltFetched)',
    'HRESULT Skip(ULONG celt)',
    'HRESULT Reset(void)',
    'HRESULT Clone(IUnknown **ppEnum)',
];
/** IQualityControl. `Notify` takes a Quality by value: four words and a REFERENCE_TIME. */
const IQUALITY_CONTROL_SLOTS = /** */ ([
    // Quality by value: 24 bytes, a pointer to a copy at 64 bits.
    'HRESULT Notify(IBaseFilter *pSelf, Quality q)',
    'HRESULT SetSink(IQualityControl *piqc)',
]);

export const GUID_NULL = '{00000000-0000-0000-0000-000000000000}';
export const MEDIATYPE_STREAM = '{E436EB83-524F-11CE-9F53-0020AF0BA770}';
export const MEDIATYPE_VIDEO = '{73646976-0000-0010-8000-00AA00389B71}';
export const MEDIATYPE_AUDIO = '{73647561-0000-0010-8000-00AA00389B71}';
export const FORMAT_VIDEO_INFO = '{05589F80-C356-11CE-BF01-00AA0055595A}';
export const FORMAT_WAVE_FORMAT_EX = '{05589F81-C356-11CE-BF01-00AA0055595A}';
export const FORMAT_NONE = '{0F6417D6-C318-11D0-A43F-00A0C9223196}';

/** OAFilterState / FILTER_STATE. */
export const STATE_STOPPED = 0;
const STATE_PAUSED = 1;
const STATE_RUNNING = 2;

const PINDIR_INPUT = 0;
const PINDIR_OUTPUT = 1;

const NAME_BYTES = MAX_NAME * 2;

/** ALLOCATOR_PROPERTIES: four LONGs. */
const PROPERTIES_BYTES = 16;

/** IMemAllocator's slots this calls, IUnknown's three counted. */
const ALLOCATOR = { Commit: 5, Decommit: 6, GetBuffer: 7 };
/** IMediaSample's. */
const SAMPLE = {
    GetPointer: 3, GetSize: 4, SetTime: 6, SetSyncPoint: 8, SetPreroll: 10,
    SetActualDataLength: 12, GetMediaType: 13, SetDiscontinuity: 16, SetMediaTime: 18,
};
/** IMemInputPin::Receive's, and IPin's that travel downstream. */
const RECEIVE = 6;
const RECEIVE_CAN_BLOCK = 8;
const PIN_STREAM = { EndOfStream: 14, BeginFlush: 15, EndFlush: 16, NewSegment: 17 };

/**
 * What a filter pushes downstream: a sample's bytes and what is said of them.
 *
 * @typedef {Object} Outgoing
 * @property {(address: number, length: number) => number | Promise<number>} [write]
 *           Fill the allocator's sample directly. Only S_OK delivers it.
 * @property {import('./allocator.js').Buffer} [inputBuffer]  May hold a reserved output sample.
 * @property {number} [length]  Required capacity for a direct write.
 * @property {(type: MediaType) => number | Promise<number>} [retype]  Told the type the
 *           allocator gave the sample, where the peer changes the connection's on the way: it
 *           is the pin's from then on, `length` read after, and a failure is the delivery's.
 * @property {Uint8Array} [data]  bytes the filter made
 * @property {{ at: number, length: number }} [held]  or bytes in guest memory, a block
 *           the filter holds until the delivery is done, copied from there guest to guest
 * @property {number} [start]   The stream time it starts at, in REFERENCE_TIME; none where absent.
 * @property {number} [stop]
 * @property {boolean} [sync]   A sync point: a key frame, or any sample of uncompressed data.
 * @property {boolean} [discontinuity]
 * @property {boolean} [preroll]
 * @property {{ start: number, stop: number }} [media]  Its media times (a frame
 *           number, a byte offset), as the sample it was made from carried them.
 */

const EMPTY_FORMAT = new Uint8Array(0);

/**
 * A generated proposal fills its caller's format block directly.
 * @typedef {import('../common/media-type.js').MediaType & {
 *     generate?: { bytes: number, write: (at: number) => void,
 *         view?: Pick<DataView, 'getUint16' | 'getUint32' | 'getInt32'> }
 * }} MediaType
 */

/**
 * @typedef {{SysAllocStringLen: {handler: (args: number[]) => number},
 *     SysFreeString: {handler: (args: number[]) => void}}} Strings
 */

/** @typedef {(name: string, args: number[]) => number | Promise<number>} Calls  an API by name */
/**
 * @typedef {Object} Windows
 * @property {Pick<import('../user32/controls.js').ControlHost,
 *     'popup' | 'show' | 'destroy' | 'defWindowProc'> & Partial<Pick<
 *     import('../user32/controls.js').ControlHost, 'move' | 'place' | 'live' | 'send' | 'post'
 *     | 'shown'>>} controls
 * @property {Calls} [user] @property {Calls} [gdi]
 * @property {(definition: { name: string,
 *     procedure: import('../user32/controls.js').ControlProcedure }) => void} register
 */

/**
 * @typedef {Object} FilterHost
 * @property {() => Windows | null} [windows]
 * @property {{ place: (address: number, length: number) => number,
 *     free: (address: number, length: number) => void }} [pinned]
 *           Where a span of the program's lies whole in the run's memory, which stays there
 *           until it is freed, or -1.
 * @property {() => Strings | Promise<Strings>} [strings]
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate  Task memory, CoTaskMemFree's.
 * @property {(address: number) => void} free
 * @property {(entry: number, args: any[], thread: any) => Promise<number>} callGuest
 *           Its arguments numbers, or a quadword by value a bigint in a 64-bit process.
 * @property {() => any} currentThread
 * @property {<T>(thread: any, step: () => T) => T} [answering]  a step as a thread's own
 * @property {(object: import('../ole32/objects.js').ComObject, iid: string) => number} publish
 * @property {(clsid: string, iid: string) => number | Promise<number>} createInstance
 *           A class of this process made for an interface, one reference held; 0 refused.
 * @property {{ deliver: (entry: number, args: any[], done?: (answer: number) => void,
 *     tag?: any) => void }} [notices]
 *           The graph's streaming thread: a sample pushed downstream, an end of
 *           stream, is a call made from it, in order, never from the thread
 *           of the call that started the streaming.
 * @property {() => import('../oleaut32/objects.js').Dispatch
 *     | Promise<import('../oleaut32/objects.js').Dispatch>} [automation]
 * @property {(at: number) => number | Promise<number>} [clearVariant]
 * @property {(api: string, reason: string, severity: 'loss') => void} [divergence]
 * @property {() => Output | null} [openOutput]
 * @property {() => Output | null} [output]  The device with a reader, even while suspended.
 * @property {IcmHost} [icm]  The installable compressors, for the AVI Decompressor.
 * @property {AcmHost} [acm]  The audio compression manager, for the ACM Wrapper.
 */

/** @typedef {(from: number, bytes: number, into: Uint8Array, at: number) => void} CopyInto */

/**
 * @typedef {Object} AudioTrack
 * @property {number[]} balance
 * @property {boolean} paused
 * @property {number} slot
 * @property {() => number} room
 * @property {(bytes: number, copy: CopyInto, at: number) => void} writeMade
 * @property {() => void} reset
 * @property {() => void} close
 */

/** @typedef {{ open: (format: { sampleRate: number, channels: number,
 *     bitsPerSample: number, float: boolean }) => AudioTrack }} Output
 */

/**
 * The installable compressors as the host lends them: msvfw32's own entries,
 * over guest memory.
 *
 * @typedef {Object} IcmHost
 * @property {(type: number, handler: number, input: number, output: number, mode: number)
 *     => number | Promise<number>} locate
 * @property {(hic: number, message: number, first: number, second: number)
 *     => number | Promise<number>} send
 * @property {(hic: number) => number | Promise<number>} close
 * @property {(hic: number, flags: number, format: number, data: number, output: number,
 *     bits: number) => number | Promise<number>} decompress
 */

/**
 * @typedef {Object} AcmHost
 * @property {(name: string, args: number[]) => number | Promise<number>} call
 *           One of msacm32's functions, by name, with its arguments as the program
 *           would pass them.
 */

/**
 * What a class tells the base about one of its pins.
 *
 * @typedef {Object} PinSpec
 * @property {string} name
 * @property {string} [id]         QueryId's answer; the name where absent.
 * @property {'input' | 'output'} direction
 * @property {boolean} [managesAllocator]  Commit and decommit the input pool with the filter.
 * @property {number} [unavailable]  Receive while stopped or flushing.
 * @property {(pin: Pin) => MediaType[] | Promise<MediaType[]>} [types]  In preference order.
 * @property {(pin: Pin, type: MediaType) => boolean | Promise<boolean>} [accepts]
 *           Whether a connection of this type would be taken; every type where
 *           absent. A filter that asks something else (a codec) answers later.
 * @property {(pin: Pin, type: MediaType, peer: number) => number | Promise<number>} [connected]
 *           Told once a connection is made, before Connect or ReceiveConnection
 *           returns; an error undoes it.
 * @property {(pin: Pin) => void | Promise<void>} [disconnected]
 * @property {(pin: Pin, sample: number, thread: any) => number | Promise<number>} [receive]
 *           An input pin's sample, the program's IMediaSample, one reference lent.
 * @property {(pin: Pin) => number | Promise<number>} [endOfStream]
 * @property {(pin: Pin, begin: boolean) => number | Promise<number>} [flush]
 *           An input pin's BeginFlush or EndFlush, after the pin's own state is set.
 * @property {(pin: Pin, start: number, stop: number, rate: number) => number | Promise<number>}
 *     [newSegment]  An input pin's NewSegment.
 * @property {{ buffers: number, size: number, align: number, prefix: number }
 *     | ((pin: Pin) => { buffers: number, size: number, align: number, prefix: number })}
 *     [allocator]  An output pin's buffers, asked of the allocator it connects with;
 *     an output pin with no allocator hands none (a pull pin, as File Source's).
 * @property {(pin: Pin) => import('./allocator.js').Partner} [partner]
 * @property {boolean} [pull]     An input pin that pulls its data through the
 *           peer's IAsyncReader, as a parser's does: it has no IMemInputPin.
 * @property {import('../ole32/objects.js').ComInterfaceDescriptor[]} [interfaces]
 *           What the pin answers beside IPin (and IMemInputPin for an input pin).
 */

/**
 * @typedef {Object} Pin
 * @property {Filter} filter
 * @property {PinSpec} spec
 * @property {import('../ole32/objects.js').ComObject | null} object
 * @property {number} peer         The connected pin, one reference held; 0 unconnected.
 * @property {MediaType | null} type
 * @property {number} dynamic  The last sample-supplied AM_MEDIA_TYPE held by the pin.
 * @property {number} memInput     An output pin's peer's IMemInputPin, one reference held.
 * @property {number} allocator    The connection's allocator, one reference held.
 * @property {boolean} flushing
 * @property {boolean} ended
 * @property {any} state           The class's own.
 */

/**
 * @typedef {Object} Filter
 * @property {string} clsid
 * @property {number} state
 * @property {number} clock        The reference clock, one reference held; 0 none.
 * @property {number} graph        Not held: the graph holds its filters.
 * @property {string} name
 * @property {number} start        Run's tStart.
 * @property {Pin[]} pins
 * @property {import('../ole32/objects.js').ComObject | null} object
 * @property {any} state2          The class's own.
 */

/**
 * What a class tells the base about itself.
 *
 * @typedef {Object} FilterSpec
 * @property {string} clsid
 * @property {(filter: Filter) => PinSpec[]} pins  The pins it starts with.
 * @property {(filter: Filter) => import('../ole32/objects.js').ComInterfaceDescriptor[]} [interfaces]
 * @property {(filter: Filter, from: number, to: number) => number | Promise<number>} [changed]
 *           Told of a state change before it is answered.
 * @property {(filter: Filter) => any} [state]
 * @property {(filter: Filter, timeoutMs: number) => number | Promise<number>} [stateAnswer]
 *           GetState's answer: S_OK where the filter is in its state,
 *           VFW_S_STATE_INTERMEDIATE where it is still on its way after waiting
 *           up to the time given.
 * @property {(filter: Filter) => void} [destroy]
 * @property {boolean} [aggregatable]
 */

/**
 * A media type with every field given, the rest defaulted.
 *
 * @param {Partial<MediaType> & { major: string, sub: string }} fields
 * @returns {MediaType}
 */
export function mediaType(fields){
    return { fixed: true, temporal: false, sampleSize: 1, formatType: GUID_NULL,
        format: EMPTY_FORMAT, ...fields };
}

/**
 * A transform uses one delivery record per pin. Keep simultaneous calls
 * from overwriting the record while the downstream filter has the sample.
 * @param {(sample: number, thread: any) => Promise<number>} receive
 */
export function serialReceiver(receive){
    /** @type {Promise<number> | null} */
    let active = null;
    /** @param {Pin} _pin @param {number} sample @param {any} thread */
    return async(_pin, sample, thread)=>{
        for (let pending = active; pending; pending = active)
        {
            await pending;
        }
        active = receive(sample, thread);
        try
        {
            return await active;
        }
        finally
        {
            active = null;
        }
    };
}

/**
 * The base's classes and helpers over one host.
 *
 * @param {FilterHost} host
 */
export function createFilterBase(host){
    const { guest } = host;

    /**
     * @param {number} self @param {number} slot @param {(number | bigint)[]} [args]
     * @param {any} [thread] The caller before a wait that can switch threads.
     */
    const call = async(self, slot, args, thread = host.currentThread())=>
        (await host.callGuest(guest.method(self, slot), args ? [self, ...args] : [self],
            thread)) >>> 0;

    /** @param {number} result */
    const failed = result=>(result | 0) < 0;

    /**
     * @param {number} self @param {string} iid @param {boolean} [streaming]
     * @returns {Promise<number>}
     */
    const queryInterface = async(self, iid, streaming = false)=>{
        const scratch = host.allocate(16 + guest.pointerSize);
        if (!scratch)
        {
            return 0;
        }
        try
        {
            guest.setGuid(scratch, iid);
            guest.setPtr(scratch + 16, 0);
            const invoke = streaming ? callStreaming : call;
            const result = await invoke(self, VTABLE.QueryInterface, [scratch, scratch + 16]);
            return failed(result) ? 0 : guest.ptr(scratch + 16);
        }
        finally
        {
            host.free(scratch);
        }
    };

    /** @param {number} pointer */
    const addRef = pointer=>call(pointer, VTABLE.AddRef);
    /** @param {number} pointer */
    const release = pointer=>call(pointer, VTABLE.Release);

    /**
     * A method of an object called from the streaming thread, in order with
     * every other call made from it; what it answers. With no streaming thread
     * (a host that gives none) it is called as any other.
     *
     * @param {number} self @param {number} slot @param {(number | bigint)[]} [args]
     * @param {any} [tag]
     * @returns {Promise<number>}
     */
    const callStreaming = (self, slot, args = [], tag)=>{
        if (!host.notices)
        {
            return call(self, slot, args);
        }
        const notices = host.notices;
        return new Promise(resolve=>notices.deliver(guest.method(self, slot), [self, ...args],
            answer=>resolve(answer >>> 0), tag));
    };

    const quad = pointerWidth(guest.pointerSize).quadword;

    /**
     * How a delivery is called: from the streaming thread, for a filter that
     * streams on its own (a parser); on the calling thread, for one that
     * passes on what it is given inside its own Receive (a transform), whose
     * caller is the streaming thread already.
     *
     * @param {Pin} pin @param {boolean} direct
     * @returns {(self: number, slot: number, args?: (number | bigint)[]) => Promise<number>}
     */
    const caller = (pin, direct)=>(direct ? call
        : (self, slot, args = [])=>callStreaming(self, slot, args, pin.filter));

    /**
     * GetMediaType gives the caller an owned block. Keep it as the pin's
     * type until replacement or disconnection, including a split format.
     * @param {Pin} pin @param {number} sample @param {number[]} pointer
     * @param {ReturnType<typeof caller>} invoke
     * @param {NonNullable<Outgoing['retype']>} retype
     */
    const checkType = async(pin, sample, pointer, invoke, retype)=>{
        const scratch = pointer[0];
        guest.setPtr(scratch, 0);
        const answer = await invoke(sample, SAMPLE.GetMediaType, pointer);
        if (failed(answer))
        {
            return answer;
        }
        const at = answer === S_OK ? guest.ptr(scratch) : 0;
        if (!at)
        {
            return S_OK;
        }
        let dispose = at;
        try
        {
            /** @type {MediaType} */
            const type = media.read(at, false);
            const bytes = guest.u32(at + layout.cbFormat);
            const block = guest.ptr(at + layout.pbFormat);
            if (bytes && block)
            {
                type.generate = {
                    bytes,
                    write: target=>guest.copy(target, block, bytes),
                    view: {
                        getUint16: offset=>guest.u16(block + offset),
                        getUint32: offset=>guest.u32(block + offset),
                        getInt32: offset=>guest.i32(block + offset),
                    },
                };
            }
            const result = await retype(type);
            if (!failed(result))
            {
                dispose = pin.dynamic;
                pin.dynamic = at;
                pin.type = type;
            }
            return result;
        }
        finally
        {
            if (dispose)
            {
                deleteMediaType(dispose);
            }
        }
    };

    /**
     * The downstream allocator can change the format as it hands out a sample.
     * On success the caller owns the sample written to scratch.
     * @param {Pin} pin @param {number} scratch @param {number} flags
     * @param {ReturnType<typeof caller>} invoke @param {Outgoing['retype']} retype
     * @param {Outgoing['inputBuffer']} [input]
     */
    const acquire = async(pin, scratch, flags, invoke, retype, input)=>{
        let media = input?.reserved ?? 0;
        if (input && media)
        {
            input.reserved = 0;
        }
        else
        {
            guest.setPtr(scratch, 0);
            const got = await invoke(pin.allocator, ALLOCATOR.GetBuffer, [scratch, 0, 0, flags]);
            if (failed(got))
            {
                return got;
            }
            media = guest.ptr(scratch);
            if (!media)
            {
                return E_UNEXPECTED;
            }
        }
        let accepted = false;
        try
        {
            if (retype)
            {
                const result = await checkType(pin, media, [scratch], invoke, retype);
                if (failed(result))
                {
                    return result;
                }
            }
            guest.setPtr(scratch, media);
            accepted = true;
            return S_OK;
        }
        finally
        {
            if (!accepted)
            {
                await invoke(media, VTABLE.Release);
            }
        }
    };

    /**
     * Pushes one sample out of an output pin, as the base classes' output pin
     * delivers one: a buffer from the connection's allocator, the bytes and
     * what is said of them written into it, IMemInputPin::Receive on the peer,
     * and the buffer let go. What Receive answered is the answer: S_FALSE or a
     * failure tells the filter to stop pushing.
     *
     * @param {Pin} pin @param {Outgoing} sample
     * @param {boolean} [direct]  On the calling thread rather than the streaming thread.
     * @returns {Promise<number>}
     */
    const deliver = async(pin, sample, direct = false)=>{
        if (pin.peer === 0 || pin.memInput === 0 || pin.allocator === 0)
        {
            return VFW_E_NOT_CONNECTED;
        }
        const invoke = caller(pin, direct);
        const scratch = host.allocate(24);
        if (!scratch)
        {
            return E_OUTOFMEMORY;
        }
        let media = 0;
        try
        {
            const got = await acquire(pin, scratch, 0, invoke, sample.retype, sample.inputBuffer);
            if (failed(got))
            {
                return got;
            }
            media = guest.ptr(scratch);
            guest.setPtr(scratch + 4, 0);
            const pointer = await invoke(media, SAMPLE.GetPointer, [scratch + 4]);
            if (failed(pointer))
            {
                return pointer;
            }
            const capacity = await invoke(media, SAMPLE.GetSize, []) | 0;
            const buffer = guest.ptr(scratch + 4);
            const length = sample.write ? sample.length ?? 0
                : sample.held?.length ?? sample.data?.length ?? 0;
            const size = buffer === 0 ? 0 : Math.max(0, Math.min(length, capacity));
            if (sample.write)
            {
                if (size !== length)
                {
                    return buffer === 0 ? E_POINTER : VFW_E_BUFFER_OVERFLOW;
                }
                if (size)
                {
                    const written = await sample.write(buffer, size);
                    if (written !== S_OK)
                    {
                        return written;
                    }
                }
            }
            else if (sample.held)
            {
                guest.copy(buffer, sample.held.at, size);
            }
            else if (sample.data)
            {
                guest.setBytes(buffer, sample.data.subarray(0, size));
            }
            // Its answer is nobody's: a sample of the peer's own may refuse, and is delivered.
            await invoke(media, SAMPLE.SetActualDataLength, [size]);
            if (sample.start !== undefined)
            {
                guest.set64(scratch + 8, Math.trunc(sample.start));
                guest.set64(scratch + 16, Math.trunc(sample.stop ?? sample.start));
                await invoke(media, SAMPLE.SetTime,
                    [scratch + 8, sample.stop === undefined ? 0 : scratch + 16]);
            }
            if (sample.media)
            {
                guest.set64(scratch + 8, Math.trunc(sample.media.start));
                guest.set64(scratch + 16, Math.trunc(sample.media.stop));
                await invoke(media, SAMPLE.SetMediaTime, [scratch + 8, scratch + 16]);
            }
            await invoke(media, SAMPLE.SetSyncPoint, [sample.sync ? 1 : 0]);
            await invoke(media, SAMPLE.SetDiscontinuity, [sample.discontinuity ? 1 : 0]);
            if (sample.preroll)
            {
                await invoke(media, SAMPLE.SetPreroll, [1]);
            }
            return await invoke(pin.memInput, RECEIVE, [media]);
        }
        finally
        {
            host.free(scratch);
            if (media)
            {
                await invoke(media, VTABLE.Release);
            }
        }
    };

    /**
     * The end of an output pin's stream, told to its peer from the streaming
     * thread after every sample before it.
     *
     * @param {Pin} pin @param {boolean} [direct]
     */
    const deliverEndOfStream = (pin, direct = false)=>(pin.peer === 0 ? Promise.resolve(S_OK)
        : caller(pin, direct)(pin.peer, PIN_STREAM.EndOfStream));

    /**
     * A new segment told downstream: the stream times that follow start at
     * `start` of the media and run to `stop`, at `rate`.
     *
     * @param {Pin} pin @param {number} start @param {number} stop @param {number} [rate]
     * @param {boolean} [direct]
     */
    const deliverNewSegment = (pin, start, stop, rate = 1, direct = false)=>{
        if (pin.peer === 0)
        {
            return Promise.resolve(S_OK);
        }
        const double = new DataView(new ArrayBuffer(8));
        double.setFloat64(0, rate, true);
        return caller(pin, direct)(pin.peer, PIN_STREAM.NewSegment, [
            BigInt(Math.trunc(start)), BigInt(Math.trunc(stop)), double.getBigUint64(0, true),
        ].flatMap(quad));
    };

    /**
     * A flush told downstream, around the work a seek does while nothing flows.
     *
     * @param {Pin} pin @param {boolean} begin @param {boolean} [direct]
     */
    const deliverFlush = (pin, begin, direct = false)=>(pin.peer === 0 ? Promise.resolve(S_OK)
        : caller(pin, direct)(pin.peer, begin ? PIN_STREAM.BeginFlush : PIN_STREAM.EndFlush));

    const media = mediaTypes(guest, host);
    const layout = AM_MEDIA_TYPE.at(guest.pointerSize);
    const readMediaType = media.read;
    /**
     * Writes a media type into an AM_MEDIA_TYPE the caller has, its format block
     * in task memory the caller frees, as CopyMediaType fills one.
     *
     * @param {number} address @param {MediaType} type
     */
    const writeMediaType = (address, type)=>{
        if (!media.write(address, type))
        {
            return false;
        }
        if (type.generate)
        {
            if (!media.reserve(address, type.generate.bytes))
            {
                return false;
            }
            try
            {
                type.generate.write(guest.ptr(address + layout.pbFormat));
            }
            catch (e){
                media.freeFormat(address);
                throw e;
            }
        }
        return true;
    };

    /** A media type in a block of task memory of its own, as CreateMediaType makes one. @param {MediaType} type */
    const createMediaType = type=>{
        const at = host.allocate(media.SIZE);
        if (!at)
        {
            return 0;
        }
        let written = false;
        try
        {
            written = writeMediaType(at, type);
            return written ? at : 0;
        }
        finally
        {
            if (!written)
            {
                host.free(at);
            }
        }
    };

    /** @param {number} address the AM_MEDIA_TYPE, freed with its block */
    const deleteMediaType = address=>{
        media.freeFormat(address);
        host.free(address);
    };

    /**
     * Whether a type a caller gave fits one the pin offers: GUID_NULL in the
     * caller's major, subtype or format type is any, as a partial type is.
     *
     * @param {MediaType} given @param {MediaType} offered
     */
    const fits = (given, offered)=>(given.major === GUID_NULL || given.major === offered.major)
        && (given.sub === GUID_NULL || given.sub === offered.sub)
        && (given.formatType === GUID_NULL || given.formatType === offered.formatType);

    /** @param {MediaType} type */
    const partial = type=>type.major === GUID_NULL || type.formatType === GUID_NULL;

    /** @param {Pin} pin @param {MediaType} type */
    const pinAccepts = async(pin, type)=>(pin.spec.accepts ? pin.spec.accepts(pin, type)
        : (await pin.spec.types?.(pin) ?? []).some(offered=>fits(type, offered)));

    /** @typedef {{ length: number, at: (index: number) => any, version?: number }} Items */
    /**
     * The owner keeps the list alive. A graph can change underneath it,
     * so its enumerators must check the version before touching an entry.
     *
     * @param {string} iid @param {() => Items | Promise<Items>} source
     * @param {(item: any) => number | Promise<number>} give @param {Items} items
     * @param {number} [position]
     * @param {import('../ole32/objects.js').ComObject | null} [owner]
     * @returns {number}
     */
    const enumerator = (iid, source, give, items, position = 0, owner)=>{
        const state = { position, items, version: items.version };
        // The list releases its owner directly, so it holds the inner unknown
        // even when an outer object controls the public interfaces.
        void owner?.addRef();
        /** @type {Record<string, (s: typeof state, args: number[]) => number | Promise<number>>} */
        const methods = {
            Next: async(s, [count, out, fetched])=>{
                if (s.version !== s.items.version)
                {
                    return VFW_E_ENUM_OUT_OF_SYNC;
                }
                if (out === 0)
                {
                    return E_POINTER;
                }
                // More than one asked for needs a count to say how many came.
                if ((count >>> 0) > 1 && fetched === 0)
                {
                    return E_INVALIDARG;
                }
                let given = 0;
                while (given < (count >>> 0) && s.position < s.items.length)
                {
                    const item = await give(s.items.at(s.position));
                    if (!item)
                    {
                        if (fetched)
                        {
                            guest.set32(fetched, given);
                        }
                        return E_OUTOFMEMORY;
                    }
                    guest.setPtr(out + given * guest.pointerSize, item);
                    s.position++;
                    given++;
                }
                if (fetched !== 0)
                {
                    guest.set32(fetched, given);
                }
                return given === (count >>> 0) ? S_OK : S_FALSE;
            },
            Skip: (s, [count])=>{
                if (s.version !== s.items.version)
                {
                    return VFW_E_ENUM_OUT_OF_SYNC;
                }
                if (iid === IID_IENUM_FILTERS && s.position === s.items.length)
                {
                    return E_INVALIDARG;
                }
                const next = s.position + (count >>> 0);
                if (next > s.items.length)
                {
                    // IEnumPins lets the caller retry with a smaller count.
                    if (iid !== IID_IENUM_PINS)
                    {
                        s.position = s.items.length;
                    }
                    return S_FALSE;
                }
                s.position = next;
                return S_OK;
            },
            Reset: async s=>{
                s.items = await source();
                s.version = s.items.version;
                s.position = 0;
                return S_OK;
            },
            Clone: (s, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                if (s.version !== s.items.version)
                {
                    return VFW_E_ENUM_OUT_OF_SYNC;
                }
                guest.setPtr(out, enumerator(iid, source, give, s.items, s.position, owner));
                return S_OK;
            },
        };
        return host.publish(createComObject(iid, {
            state, interfaces: [describe(iid, IENUM_SLOTS, methods)],
            destroy: ()=>{ owner?.release(); },
        }), iid);
    };

    /** A pin's IPin, without a reference: what it hands itself to a peer as. @param {Pin} pin */
    const pinPointer = pin=>host.publish(/** @type {any} */ (pin.object), IID_IPIN);

    /**
     * A pin handed to a caller who owns what it is given: one reference more,
     * on the filter, as every pin's are.
     *
     * @param {Pin} pin
     */
    const handPin = pin=>{
        void /** @type {any} */ (pin.filter.object)?.addRef(IID_IBASE_FILTER);
        return pinPointer(pin);
    };

    /** The filter's IBaseFilter with a reference for its taker. @param {Filter} filter */
    const handFilter = filter=>{
        void /** @type {any} */ (filter.object)?.addRef(IID_IBASE_FILTER);
        return host.publish(/** @type {any} */ (filter.object), IID_IBASE_FILTER);
    };

    /**
     * An output pin's allocator for a connection: the input pin's where it has
     * one, else a memory allocator of this process; sized by what the output
     * pin asks, NotifyAllocator told the result.
     *
     * @param {Pin} pin @returns {Promise<number>}
     */
    const decideAllocator = async pin=>{
        const want = typeof pin.spec.allocator === 'function'
            ? pin.spec.allocator(pin) : /** @type {any} */ (pin.spec.allocator);
        const props = host.allocate(PROPERTIES_BYTES * 2);
        const request = new Uint8Array(PROPERTIES_BYTES);
        const view = new DataView(request.buffer);
        view.setInt32(0, want.buffers, true);
        view.setInt32(4, want.size, true);
        view.setInt32(8, want.align, true);
        view.setInt32(12, want.prefix, true);
        guest.setBytes(props, request);
        const slot = host.allocate(guest.pointerSize);
        guest.setPtr(slot, 0);
        let allocator = 0;
        if (!failed(await call(pin.memInput, 3, [slot])))
        {
            allocator = guest.ptr(slot);
        }
        if (allocator === 0)
        {
            allocator = await host.createInstance(CLSID_MEMORY_ALLOCATOR,
                IID_IMEM_ALLOCATOR);
        }
        host.free(slot);
        if (allocator === 0)
        {
            host.free(props);
            return VFW_E_NO_ALLOCATOR;
        }
        const set = await call(allocator, 3, [props, props + PROPERTIES_BYTES]);
        host.free(props);
        if (failed(set))
        {
            await release(allocator);
            return set;
        }
        const told = await call(pin.memInput, 4, [allocator, 0]);
        if (failed(told))
        {
            await release(allocator);
            return told;
        }
        pin.allocator = allocator;
        return S_OK;
    };

    /** @param {Pin} pin */
    const dropConnection = async pin=>{
        const { peer, memInput, allocator } = pin;
        pin.peer = 0;
        pin.memInput = 0;
        pin.allocator = 0;
        pin.type = null;
        if (pin.dynamic)
        {
            deleteMediaType(pin.dynamic);
            pin.dynamic = 0;
        }
        if (allocator && pin.spec.direction === 'output')
        {
            await call(allocator, ALLOCATOR.Decommit);
        }
        for (const pointer of [allocator, memInput, peer])
        {
            if (pointer !== 0)
            {
                await release(pointer);
            }
        }
        await pin.spec.disconnected?.(pin);
    };

    /**
     * ReceiveConnection can ask the connector for its peer and proposed type.
     * @param {Pin} pin @param {number} peer @param {MediaType} type
     * @param {number} given  The caller's complete type, or zero for an offer.
     */
    const tryType = async(pin, peer, type, given)=>{
        if (!await pinAccepts(pin, type))
        {
            return VFW_E_TYPE_NOT_ACCEPTED;
        }
        const at = given || createMediaType(type);
        if (!at)
        {
            return E_OUTOFMEMORY;
        }
        let accepted = false;
        try
        {
            await addRef(peer);
            pin.peer = peer;
            pin.type = type;
            const answer = await call(peer, VTABLE.PinReceiveConnection, [pinPointer(pin), at]);
            // The peer can refuse this type for lack of memory and accept the next.
            accepted = !failed(answer);
            return accepted ? S_OK : VFW_E_TYPE_NOT_ACCEPTED;
        }
        finally
        {
            if (!given)
            {
                deleteMediaType(at);
            }
            if (!accepted && pin.peer === peer && pin.type === type)
            {
                pin.peer = 0;
                pin.type = null;
                await release(peer);
            }
        }
    };

    /** @param {number} peer @returns {Promise<MediaType[] | null>} null if scratch was refused */
    const peerTypes = async peer=>{
        const { pointerSize } = guest;
        const slot = host.allocate(pointerSize * 2);
        if (!slot)
        {
            return null;
        }
        /** @type {MediaType[]} */
        const types = [];
        let enumTypes = 0;
        try
        {
            guest.setPtr(slot, 0);
            if (!failed(await call(peer, VTABLE.PinEnumMediaTypes, [slot])))
            {
                enumTypes = guest.ptr(slot);
            }
            if (!enumTypes)
            {
                return types;
            }
            while (await call(enumTypes, 3, [1, slot + pointerSize, 0]) === S_OK)
            {
                const at = guest.ptr(slot + pointerSize);
                try
                {
                    types.push(readMediaType(at));
                }
                finally
                {
                    deleteMediaType(at);
                }
            }
            return types;
        }
        finally
        {
            host.free(slot);
            if (enumTypes)
            {
                await release(enumTypes);
            }
        }
    };

    /** @type {Record<string, (pin: Pin, args: number[]) => number | Promise<number>>} */
    const pinMethods = {
        /** HRESULT Connect(IPin *pReceivePin, const AM_MEDIA_TYPE *pmt) */
        Connect: async(pin, [peer, given])=>{
            if (peer === 0)
            {
                return E_POINTER;
            }
            if (pin.spec.direction !== 'output')
            {
                return E_UNEXPECTED;
            }
            if (pin.peer !== 0)
            {
                return VFW_E_ALREADY_CONNECTED;
            }
            if (pin.filter.state !== STATE_STOPPED)
            {
                return VFW_E_NOT_STOPPED;
            }
            const wanted = given === 0 ? null : readMediaType(given);
            const complete = wanted !== null && !partial(wanted);
            const candidates = complete ? [wanted] : await peerTypes(peer);
            if (!candidates)
            {
                return E_OUTOFMEMORY;
            }
            if (!complete)
            {
                candidates.push(...await pin.spec.types?.(pin) ?? []);
            }
            for (const type of candidates)
            {
                if (wanted && !complete && !fits(wanted, type))
                {
                    continue;
                }
                const answer = await tryType(pin, peer, type, complete ? given : 0);
                if (answer === E_OUTOFMEMORY)
                {
                    return answer;
                }
                if (answer !== S_OK)
                {
                    continue;
                }
                if (pin.spec.allocator)
                {
                    pin.memInput = await queryInterface(peer, IID_IMEM_INPUT_PIN);
                    const decided = pin.memInput === 0 ? VFW_E_NO_TRANSPORT
                        : await decideAllocator(pin);
                    if (failed(decided))
                    {
                        await call(peer, VTABLE.PinDisconnect);
                        await dropConnection(pin);
                        return decided;
                    }
                }
                const told = await pin.spec.connected?.(pin, type, peer) ?? S_OK;
                if (failed(told))
                {
                    await call(peer, VTABLE.PinDisconnect);
                    await dropConnection(pin);
                    return told;
                }
                return S_OK;
            }
            return complete ? VFW_E_TYPE_NOT_ACCEPTED : VFW_E_NO_ACCEPTABLE_TYPES;
        },
        /** HRESULT ReceiveConnection(IPin *pConnector, const AM_MEDIA_TYPE *pmt) */
        ReceiveConnection: async(pin, [peer, given])=>{
            if (peer === 0 || given === 0)
            {
                return E_POINTER;
            }
            if (pin.spec.direction !== 'input')
            {
                return E_UNEXPECTED;
            }
            if (pin.peer !== 0)
            {
                return VFW_E_ALREADY_CONNECTED;
            }
            if (pin.filter.state !== STATE_STOPPED)
            {
                return VFW_E_NOT_STOPPED;
            }
            const type = readMediaType(given);
            if (!await pinAccepts(pin, type))
            {
                return VFW_E_TYPE_NOT_ACCEPTED;
            }
            const slot = host.allocate(4);
            await call(peer, VTABLE.PinQueryDirection, [slot]);
            const direction = guest.u32(slot);
            host.free(slot);
            if (direction !== PINDIR_OUTPUT)
            {
                return VFW_E_INVALID_DIRECTION;
            }
            await addRef(peer);
            pin.peer = peer;
            pin.type = type;
            const told = await pin.spec.connected?.(pin, type, peer) ?? S_OK;
            if (failed(told))
            {
                await dropConnection(pin);
                return told;
            }
            return S_OK;
        },
        Disconnect: async pin=>{
            if (pin.filter.state !== STATE_STOPPED)
            {
                return VFW_E_NOT_STOPPED;
            }
            if (pin.peer === 0)
            {
                return S_FALSE;
            }
            await dropConnection(pin);
            return S_OK;
        },
        /** HRESULT ConnectedTo(IPin **pPin) */
        ConnectedTo: async(pin, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            guest.setPtr(out, pin.peer);
            if (pin.peer === 0)
            {
                return VFW_E_NOT_CONNECTED;
            }
            await addRef(pin.peer);
            return S_OK;
        },
        /** HRESULT ConnectionMediaType(AM_MEDIA_TYPE *pmt) */
        ConnectionMediaType: (pin, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            if (!pin.type)
            {
                guest.fill(out, 0, media.SIZE);
                return VFW_E_NOT_CONNECTED;
            }
            return writeMediaType(out, pin.type) ? S_OK : E_OUTOFMEMORY;
        },
        /** HRESULT QueryPinInfo(PIN_INFO *pInfo) */
        QueryPinInfo: (pin, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            const info = PIN_INFO.at(guest.pointerSize);
            guest.setPtr(out + info.pFilter, handFilter(pin.filter));
            guest.set32(out + info.dir,
                pin.spec.direction === 'output' ? PINDIR_OUTPUT : PINDIR_INPUT);
            guest.fill(out + info.achName, 0, NAME_BYTES);
            guest.writeWide(out + info.achName, pin.spec.name, MAX_NAME);
            return S_OK;
        },
        /** HRESULT QueryDirection(PIN_DIRECTION *pPinDir) */
        QueryDirection: (pin, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            guest.setPtr(out, pin.spec.direction === 'output' ? PINDIR_OUTPUT : PINDIR_INPUT);
            return S_OK;
        },
        /** HRESULT QueryId(LPWSTR *Id) */
        QueryId: (pin, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            const text = utf16z(pin.spec.id ?? pin.spec.name);
            const at = host.allocate(text.length);
            if (at === 0)
            {
                return E_OUTOFMEMORY;
            }
            guest.setBytes(at, text);
            guest.setPtr(out, at);
            return S_OK;
        },
        /** HRESULT QueryAccept(const AM_MEDIA_TYPE *pmt) */
        QueryAccept: async(pin, [given])=>{
            if (given === 0)
            {
                return E_POINTER;
            }
            return await pinAccepts(pin, readMediaType(given)) ? S_OK : S_FALSE;
        },
        /** HRESULT EnumMediaTypes(IEnumMediaTypes **ppEnum) */
        EnumMediaTypes: async(pin, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            const source = ()=>pin.spec.types?.(pin) ?? [];
            guest.setPtr(out, enumerator(IID_IENUM_MEDIA_TYPES, source, createMediaType,
                await source()));
            return S_OK;
        },
        QueryInternalConnections: ()=>E_NOTIMPL,
        EndOfStream: async pin=>{
            if (pin.spec.direction !== 'input')
            {
                return E_UNEXPECTED;
            }
            if (pin.flushing)
            {
                return S_FALSE;
            }
            pin.ended = true;
            return await pin.spec.endOfStream?.(pin) ?? S_OK;
        },
        BeginFlush: pin=>{
            if (pin.spec.direction !== 'input')
            {
                return E_UNEXPECTED;
            }
            pin.flushing = true;
            return pin.spec.flush?.(pin, true) ?? S_OK;
        },
        EndFlush: pin=>{
            if (pin.spec.direction !== 'input')
            {
                return E_UNEXPECTED;
            }
            pin.flushing = false;
            pin.ended = false;
            return pin.spec.flush?.(pin, false) ?? S_OK;
        },
        /**
         * HRESULT NewSegment(REFERENCE_TIME tStart, REFERENCE_TIME tStop, double dRate)
         */
        NewSegment: (pin, [startLow, startHigh, stopLow, stopHigh, rateLow, rateHigh])=>{
            if (pin.spec.direction !== 'input')
            {
                return E_UNEXPECTED;
            }
            const rate = new DataView(new ArrayBuffer(8));
            rate.setUint32(0, rateLow >>> 0, true);
            rate.setUint32(4, rateHigh >>> 0, true);
            return pin.spec.newSegment?.(pin,
                (startLow >>> 0) + (startHigh | 0) * 0x1_0000_0000,
                (stopLow >>> 0) + (stopHigh | 0) * 0x1_0000_0000, rate.getFloat64(0, true)) ?? S_OK;
        },
    };

    /**
     * Run can wake a paused Receive on the graph's thread. Every sample
     * method still belongs to the thread that entered the pin.
     * @param {Pin} pin @param {number} sample @param {any} thread
     */
    const receive = (pin, sample, thread)=>{
        if (sample === 0)
        {
            return E_POINTER;
        }
        if (pin.filter.state === STATE_STOPPED)
        {
            return pin.spec.unavailable ?? VFW_E_WRONG_STATE;
        }
        if (pin.flushing)
        {
            return pin.spec.unavailable ?? S_FALSE;
        }
        return pin.spec.receive?.(pin, sample, thread) ?? S_OK;
    };

    /** @type {Record<string, (pin: Pin, args: number[]) => number | Promise<number>>} */
    const memInputMethods = {
        /** HRESULT GetAllocator(IMemAllocator **ppAllocator) */
        GetAllocator: async(pin, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            if (pin.allocator === 0)
            {
                if (pin.spec.partner)
                {
                    const define = createMemoryAllocator(host, pin.spec.partner(pin));
                    pin.allocator = host.publish(createComObject(CLSID_MEMORY_ALLOCATOR,
                        define()), IID_IMEM_ALLOCATOR);
                }
                else
                {
                    pin.allocator = await host.createInstance(CLSID_MEMORY_ALLOCATOR,
                        IID_IMEM_ALLOCATOR);
                }
            }
            guest.setPtr(out, pin.allocator);
            if (pin.allocator === 0)
            {
                return VFW_E_NO_ALLOCATOR;
            }
            await addRef(pin.allocator);
            return S_OK;
        },
        /** HRESULT NotifyAllocator(IMemAllocator *pAllocator, BOOL bReadOnly) */
        NotifyAllocator: async(pin, [allocator])=>{
            if (allocator === 0)
            {
                return E_POINTER;
            }
            if (pin.allocator !== allocator)
            {
                await addRef(allocator);
                if (pin.allocator !== 0)
                {
                    await release(pin.allocator);
                }
                pin.allocator = allocator;
            }
            return S_OK;
        },
        GetAllocatorRequirements: ()=>E_NOTIMPL,
        /** HRESULT Receive(IMediaSample *pSample) */
        Receive: (pin, [sample])=>receive(pin, sample, host.currentThread()),
        /** HRESULT ReceiveMultiple(IMediaSample **pSamples, long nSamples, long *nSamplesProcessed) */
        ReceiveMultiple: async(pin, [samples, count, processed])=>{
            const thread = host.currentThread();
            let done = 0;
            let answer = S_OK;
            for (; done < (count | 0); done++)
            {
                answer = await receive(pin, guest.ptr(samples + done * guest.pointerSize), thread);
                if (answer !== S_OK)
                {
                    break;
                }
            }
            if (processed !== 0)
            {
                guest.set32(processed, done);
            }
            return answer;
        },
        ReceiveCanBlock: async pin=>{
            // A transform with a reserved output can wait only at its receiver.
            if (pin.spec.partner)
            {
                for (const out of pin.filter.pins)
                {
                    if (out.memInput && await call(out.memInput, RECEIVE_CAN_BLOCK) !== S_FALSE)
                    {
                        return S_OK;
                    }
                }
                return S_FALSE;
            }
            return S_OK;
        },
    };

    /** @type {Record<string, (filter: Filter, args: number[], object: any) => number | Promise<number>>} */
    const filterMethods = {
        /** HRESULT GetClassID(CLSID *pClassID) */
        GetClassID: (filter, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            guest.setGuid(out, filter.clsid);
            return S_OK;
        },
        Stop: filter=>changeState(filter, STATE_STOPPED),
        Pause: filter=>changeState(filter, STATE_PAUSED),
        /** HRESULT Run(REFERENCE_TIME tStart) */
        Run: (filter, [low, high])=>{
            filter.start = (high | 0) * 0x1_0000_0000 + (low >>> 0);
            return changeState(filter, STATE_RUNNING);
        },
        /**
         * HRESULT GetState(DWORD dwMilliSecsTimeout, FILTER_STATE *State)
         *
         * The class answers whether it has reached the state (a renderer
         * paused with no sample has not: VFW_S_STATE_INTERMEDIATE).
         */
        GetState: async(filter, [timeout, out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            const answer = await filterClass.get(filter.clsid)?.stateAnswer?.(filter, timeout >>> 0)
                ?? S_OK;
            guest.set32(out, filter.state);
            return answer;
        },
        /** HRESULT SetSyncSource(IReferenceClock *pClock) */
        SetSyncSource: async(filter, [clock])=>{
            if (clock !== 0)
            {
                await addRef(clock);
            }
            const before = filter.clock;
            filter.clock = clock;
            if (before !== 0)
            {
                await release(before);
            }
            return S_OK;
        },
        /** HRESULT GetSyncSource(IReferenceClock **pClock) */
        GetSyncSource: async(filter, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            guest.setPtr(out, filter.clock);
            if (filter.clock !== 0)
            {
                await addRef(filter.clock);
            }
            return S_OK;
        },
        /** HRESULT EnumPins(IEnumPins **ppEnum) */
        EnumPins: (filter, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            const source = ()=>[...filter.pins];
            guest.setPtr(out, enumerator(IID_IENUM_PINS, source, handPin, source(), 0,
                filter.object));
            return S_OK;
        },
        /** HRESULT FindPin(LPCWSTR Id, IPin **ppPin) */
        FindPin: (filter, [id, out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            const wanted = guest.wstr(id, NAME_BYTES * 4);
            const pin = filter.pins.find(each=>(each.spec.id ?? each.spec.name) === wanted);
            guest.setPtr(out, pin ? handPin(pin) : 0);
            return pin ? S_OK : VFW_E_NOT_FOUND;
        },
        /** HRESULT QueryFilterInfo(FILTER_INFO *pInfo) */
        QueryFilterInfo: async(filter, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            const info = FILTER_INFO.at(guest.pointerSize);
            guest.fill(out + info.achName, 0, NAME_BYTES);
            guest.writeWide(out + info.achName, filter.name, MAX_NAME);
            guest.setPtr(out + info.pGraph, filter.graph);
            if (filter.graph !== 0)
            {
                await addRef(filter.graph);
            }
            return S_OK;
        },
        /** HRESULT JoinFilterGraph(IFilterGraph *pGraph, LPCWSTR pName) */
        JoinFilterGraph: (filter, [graph, name])=>{
            filter.graph = graph;
            filter.name = name === 0 ? '' : guest.wstr(name,
                NAME_BYTES);
            return S_OK;
        },
        QueryVendorInfo: ()=>E_NOTIMPL,
    };

    /** @param {Pin} pin */
    const managesPool = pin=>pin.allocator && (pin.spec.direction === 'output'
        || pin.spec.managesAllocator);

    /** @param {Filter} filter @param {number} count @param {any} thread */
    const decommit = async(filter, count, thread)=>{
        for (let i = 0; i < count; i++)
        {
            const pin = filter.pins[i];
            if (managesPool(pin))
            {
                await call(pin.allocator, ALLOCATOR.Decommit, undefined, thread);
            }
        }
    };

    /**
     * A filter can start pushing samples as soon as it leaves stopped. Its
     * output allocators must all be ready before it starts.
     * @param {Filter} filter @param {number} to
     */
    async function changeState(filter, to){
        const from = filter.state;
        // Stop may wait for a delivery to return on a different guest stack.
        const thread = host.currentThread();
        let ready = 0;
        try
        {
            if (from === STATE_STOPPED && to !== STATE_STOPPED)
            {
                for (; ready < filter.pins.length; ready++)
                {
                    const pin = filter.pins[ready];
                    if (managesPool(pin))
                    {
                        const result = await call(pin.allocator, ALLOCATOR.Commit,
                            undefined, thread);
                        if (failed(result))
                        {
                            return result;
                        }
                    }
                }
            }
            const spec = filterClass.get(filter.clsid);
            const answer = await spec?.changed?.(filter, from, to) ?? S_OK;
            if (failed(answer))
            {
                return answer;
            }
            ready = 0;
            filter.state = to;
            if (to === STATE_STOPPED)
            {
                for (const pin of filter.pins)
                {
                    pin.ended = false;
                    pin.flushing = false;
                }
                if (from !== STATE_STOPPED)
                {
                    await decommit(filter, filter.pins.length, thread);
                }
            }
            return answer;
        }
        finally
        {
            if (ready)
            {
                await decommit(filter, ready, thread);
            }
        }
    }

    /** @type {Map<string, FilterSpec>} */
    const filterClass = new Map();

    /** IQualityControl, which a pin answers and does nothing with: no quality is kept. */
    const qualityControl = describe(IID_IQUALITY_CONTROL, IQUALITY_CONTROL_SLOTS,
        { Notify: ()=>S_OK, SetSink: ()=>S_OK });

    /**
     * A pin of a filter, its COM object made.
     *
     * @param {Filter} filter @param {PinSpec} spec
     * @returns {Pin}
     */
    const makePin = (filter, spec)=>{
        /** @type {Pin} */
        const pin = { filter, spec, object: null, peer: 0, type: null, dynamic: 0,
            memInput: 0, allocator: 0,
            flushing: false, ended: false, state: null };
        // A pin is part of its filter: its references are the filter's, as
        // DirectShow's pins count on their filter, and it lives as long as the
        // filter does. Its QueryInterface answers its own interfaces.
        /** @type {import('../ole32/objects.js').Aggregation} */
        const shared = {
            outer: 0,
            call: async(slot, args)=>{
                const owner = /** @type {any} */ (filter.object);
                if (slot === 1)
                {
                    return owner ? await owner.addRef(IID_IBASE_FILTER) : 1;
                }
                if (slot === 2)
                {
                    return owner ? owner.release() : 0;
                }
                const [riid, out] = args;
                if (out === 0)
                {
                    return E_POINTER;
                }
                // The pin's identity is its IPin: an IUnknown of its own would
                // count apart from the filter, which a pin must not.
                const asked = guest.guid(riid);
                const id = asked === IID_IUNKNOWN ? IID_IPIN : asked;
                const record = /** @type {any} */ (pin.object).interfaceFor(id);
                if (!record)
                {
                    guest.setPtr(out, 0);
                    return E_NOINTERFACE;
                }
                guest.setPtr(out, host.publish(/** @type {any} */ (pin.object),
                    id));
                if (owner)
                {
                    await owner.addRef(IID_IBASE_FILTER);
                }
                return S_OK;
            },
        };
        pin.object = createComObject(filter.clsid, {
            state: pin,
            owned: true,
            interfaces: [
                describe(IID_IPIN, IPIN_SLOTS, pinMethods),
                qualityControl,
                ...spec.direction === 'input' && !spec.pull
                    ? [describe(IID_IMEM_INPUT_PIN, IMEM_INPUT_PIN_SLOTS, memInputMethods)] : [],
                ...spec.interfaces ?? [],
            ],
        }, shared);
        return pin;
    };

    /**
     * A filter class, ready for a COM registry.
     *
     * @param {FilterSpec} spec
     * @returns {() => import('../ole32/objects.js').ComClassDefinition}
     */
    const defineFilter = spec=>{
        filterClass.set(spec.clsid, spec);
        return ()=>{
            /** @type {Filter} */
            const filter = { clsid: spec.clsid, state: STATE_STOPPED, clock: 0, graph: 0, name: '',
                start: 0, pins: [], object: null, state2: null };
            filter.state2 = spec.state?.(filter) ?? null;
            filter.pins = spec.pins(filter).map(each=>makePin(filter, each));
            return {
                state: filter,
                aggregatable: spec.aggregatable ?? true,
                interfaces: [
                    describe(IID_IBASE_FILTER, IBASE_FILTER_SLOTS, ownMethods),
                    describe(IID_IMEDIA_FILTER, IMEDIA_FILTER_SLOTS,
                        handlersOf(IMEDIA_FILTER_SLOTS, ownMethods)),
                    describe(IID_IPERSIST, IMEDIA_FILTER_SLOTS.slice(0, 1),
                        handlersOf(IMEDIA_FILTER_SLOTS.slice(0, 1), ownMethods)),
                    ...spec.interfaces?.(filter) ?? [],
                ],
                destroy: ()=>{
                    spec.destroy?.(filter);
                    for (const pin of filter.pins)
                    {
                        if (pin.peer !== 0 || pin.allocator !== 0)
                        {
                            void dropConnection(pin);
                        }
                    }
                    if (filter.clock !== 0)
                    {
                        void release(filter.clock);
                        filter.clock = 0;
                    }
                },
            };
        };
    };

    /**
     * The filter's methods, each keeping the object it was called on: a pin
     * hands out its filter, and a pin is reached only through a call on the
     * filter (EnumPins, FindPin), so the filter's object is known by then.
     *
     * @type {Record<string, (filter: Filter, args: number[], object: any) =>
     *     number | Promise<number>>}
     */
    const ownMethods = Object.fromEntries(Object.entries(filterMethods).map(([name, method])=>{
        /** @param {Filter} filter @param {number[]} args @param {any} object */
        const keeping = (filter, args, object)=>{
            filter.object ??= object;
            return method(filter, args, object);
        };
        return [name, keeping];
    }));

    /** @param {import('../common/com-interface.js').Method<Filter>} [load] */
    const persistBag = load=>describe(IID_IPERSIST_PROPERTY_BAG, IPERSIST_PROPERTY_BAG_SLOTS, {
        GetClassID: filterMethods.GetClassID,
        InitNew: ()=>S_OK,
        Load: load ?? (()=>E_NOTIMPL),
        Save: ()=>E_NOTIMPL,
    });

    return {
        defineFilter, enumerator, makePin, persistBag, mediaType, readMediaType, writeMediaType,
        createMediaType,
        deleteMediaType, call, queryInterface, addRef, release, qualityControl,
        changeState, STATE_STOPPED, STATE_PAUSED, STATE_RUNNING, callStreaming, checkType, acquire,
        deliver,
        dropConnection, quad, deliverEndOfStream, deliverNewSegment, deliverFlush,
    };
}
