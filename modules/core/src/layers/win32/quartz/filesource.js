/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * File Source (Async.), CLSID_AsyncReader: a file as a stream of bytes a
 * parser pulls from, through the IAsyncReader of the one output pin it has
 * once IFileSourceFilter::Load has named a file.
 *
 * The pin offers the stream's type -- MEDIATYPE_Stream with the subtype the
 * file's first bytes name, the way Windows' check bytes under `Media Type`
 * name an AVI, a WAVE, an MPEG system or elementary stream -- and then the
 * same with no subtype; a type Load was given is offered instead. A sample's
 * times are byte positions in REFERENCE_TIME units, as IAsyncReader defines
 * them: a request reads [start / 10^7, stop / 10^7).
 */

import { describe } from '../common/com-interface.js';
import {
    GUID_NULL, MEDIATYPE_STREAM, mediaType, waitForFilter, wakeFilter,
} from './filter.js';
import { CLSID_ASYNC_READER } from './interfaces.js';
import { utf16z } from '../common/utf16.js';

const S_OK = 0x00000000;
const S_FALSE = 0x00000001;
const E_OUTOFMEMORY = 0x8007000e | 0;
const HRESULT_HANDLE_EOF = 0x80070026 | 0;
const E_FAIL = 0x80004005 | 0;
const E_POINTER = 0x80004003 | 0;
const E_UNEXPECTED = 0x8000ffff | 0;
const E_INVALIDARG = 0x80070057 | 0;
const HRESULT_FILE_NOT_FOUND = 0x80070002 | 0;
const VFW_E_WRONG_STATE = 0x80040227 | 0;
const VFW_E_TIMEOUT = 0x8004022e | 0;
const VFW_E_BUFFER_OVERFLOW = 0x8004020d | 0;
const VFW_E_BADALIGN = 0x8004020e | 0;

export const IID_IFILE_SOURCE_FILTER = '{56A868A6-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IASYNC_READER = '{56A868AA-0AD4-11CE-B03A-0020AF0BA770}';

/** IFileSourceFilter. */
const IFILE_SOURCE_FILTER_SLOTS = [
    'HRESULT Load(LPCOLESTR pszFileName, const AM_MEDIA_TYPE *pmt)',
    'HRESULT GetCurFile(LPOLESTR *ppszFileName, AM_MEDIA_TYPE *pmt)',
];
/** IAsyncReader. SyncRead takes a LONGLONG position: two words. */
const IASYNC_READER_SLOTS = [
    'HRESULT RequestAllocator(IMemAllocator *pPreferred, ALLOCATOR_PROPERTIES *pProps, '
        + 'IMemAllocator **ppActual)',
    'HRESULT Request(IMediaSample *pSample, DWORD_PTR dwUser)',
    'HRESULT WaitForNext(DWORD dwTimeout, IMediaSample **ppSample, DWORD_PTR *pdwUser)',
    'HRESULT SyncReadAligned(IMediaSample *pSample)',
    'HRESULT SyncRead(LONGLONG llPosition, LONG lLength, BYTE *pBuffer)',
    'HRESULT Length(LONGLONG *pTotal, LONGLONG *pAvailable)',
    'HRESULT BeginFlush(void)',
    'HRESULT EndFlush(void)',
];

/** The stream subtypes Windows' check bytes name. */
export const MEDIASUBTYPE = {
    AVI: '{E436EB88-524F-11CE-9F53-0020AF0BA770}',
    WAVE: '{E436EB8B-524F-11CE-9F53-0020AF0BA770}',
    AU: '{E436EB8C-524F-11CE-9F53-0020AF0BA770}',
    AIFF: '{E436EB8D-524F-11CE-9F53-0020AF0BA770}',
    MPEG1_SYSTEM: '{E436EB84-524F-11CE-9F53-0020AF0BA770}',
    MPEG2_PROGRAM: '{E06D8022-DB46-11CF-B4D1-00805F6CBBEA}',
    MPEG1_VIDEO_CD: '{E436EB85-524F-11CE-9F53-0020AF0BA770}',
    MPEG1_VIDEO: '{E436EB86-524F-11CE-9F53-0020AF0BA770}',
    MPEG1_AUDIO: '{E436EB87-524F-11CE-9F53-0020AF0BA770}',
    MIDI: '{2E6E8300-C6F2-11CF-8F54-00A0C92202A5}',
};

/** IMediaSample's slots this calls on a sample it is handed. */
const SAMPLE = { GetPointer: 3, GetSize: 4, GetTime: 5, SetActualDataLength: 12 };
/** IMemAllocator's. */
const ALLOCATOR = { SetProperties: 3 };

/** A REFERENCE_TIME per byte: IAsyncReader's times are bytes times this. */
const UNITS = 10_000_000;

/**
 * @typedef {Object} OpenFile
 * @property {number} size
 * @property {(offset: number, length: number) => Promise<Uint8Array>} read
 * @property {(offset: number, length: number, put: (part: Uint8Array, at: number) => void)
 *     => number | Promise<number>} [readInto]
 * @property {() => void} close
 */

/**
 * @typedef {Object} FileSourceHost
 * @property {(path: string) => Promise<OpenFile | null>} open  A file of the volume, read only.
 */

/**
 * The subtype a file's first bytes name, GUID_NULL for none.
 *
 * @param {Uint8Array} head
 */
export function streamSubtype(head){
    const text = (/** @type {number} */ at, /** @type {number} */ length)=>
        String.fromCharCode(...head.subarray(at, at + length));
    if (text(0, 4) === 'RIFF' && text(8, 4) === 'AVI ')
    {
        return MEDIASUBTYPE.AVI;
    }
    if (text(0, 4) === 'RIFF' && text(8, 4) === 'WAVE')
    {
        return MEDIASUBTYPE.WAVE;
    }
    if (text(0, 4) === 'RIFF' && text(8, 4) === 'CDXA')
    {
        return MEDIASUBTYPE.MPEG1_VIDEO_CD;
    }
    if (text(0, 4) === '.snd')
    {
        return MEDIASUBTYPE.AU;
    }
    if (text(0, 4) === 'FORM' && (text(8, 4) === 'AIFF' || text(8, 4) === 'AIFC'))
    {
        return MEDIASUBTYPE.AIFF;
    }
    if (text(0, 4) === 'MThd')
    {
        return MEDIASUBTYPE.MIDI;
    }
    if (head[0] === 0 && head[1] === 0 && head[2] === 1)
    {
        if (head[3] === 0xba)
        {
            // A pack header's first bits say which: '01' is MPEG-2's, '0010' MPEG-1's.
            return (head[4] & 0xc0) === 0x40 ? MEDIASUBTYPE.MPEG2_PROGRAM
                : MEDIASUBTYPE.MPEG1_SYSTEM;
        }
        if (head[3] === 0xb3)
        {
            return MEDIASUBTYPE.MPEG1_VIDEO;
        }
    }
    if (text(0, 3) === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0))
    {
        return MEDIASUBTYPE.MPEG1_AUDIO;
    }
    return GUID_NULL;
}

/**
 * File Source's class over the filter base.
 *
 * @param {ReturnType<typeof import('./filter.js').createFilterBase>} base
 * @param {import('./filter.js').FilterHost} host
 * @param {FileSourceHost} files
 */
export function createFileSource(base, host, files){
    const { guest } = host;

    /**
     * @typedef {Object} SourceState
     * @property {string | null} path
     * @property {import('./filter.js').MediaType | null} given
     * @property {string} subtype
     * @property {OpenFile | null} file
     * @property {(number | bigint)[]} done
     *           Sample, cookie and result for each uncollected read.
     * @property {boolean} flushing
     * @property {(() => void)[]} waiting
     * @property {number} align   What RequestAllocator settled: a request starts and
     *           ends on a multiple of it.
     */

    /**
     * A file can hand out pieces as they arrive. A reader exposing only
     * `read` is asked for at most 64 KiB at a time.
     *
     * @param {OpenFile} file @param {number} start @param {number} length @param {number} buffer
     */
    const readInto = async(file, start, length, buffer)=>{
        if (file.readInto)
        {
            return file.readInto(start, length, (part, at)=>guest.setBytes(buffer + at, part));
        }
        let done = 0;
        while (done < length)
        {
            const count = Math.min(0x10000, length - done);
            const bytes = await file.read(start + done, count);
            guest.setBytes(buffer + done, bytes);
            done += bytes.length;
            if (bytes.length < count)
            {
                break;
            }
        }
        return done;
    };

    /**
     * Reads the requested part of a sample that exists in the file. The
     * file can also end earlier than the size reported when it was opened.
     *
     * @param {OpenFile} file @param {number} sample
     */
    const fill = async(file, sample, align = 1, request = false)=>{
        const slot = host.allocate(16);
        if (!slot)
        {
            return E_OUTOFMEMORY;
        }
        let start;
        let wanted;
        let length;
        let buffer = 0;
        try
        {
            const timed = await base.call(sample, SAMPLE.GetTime, [slot, slot + 8]);
            if ((timed | 0) < 0)
            {
                return timed | 0;
            }
            start = Math.floor(Number(guest.i64(slot)) / UNITS);
            const stop = Math.floor(Number(guest.i64(slot + 8)) / UNITS);
            wanted = stop - start;
            if (start < 0 || wanted < 0)
            {
                return E_INVALIDARG;
            }
            if (start % align !== 0 || wanted % align !== 0)
            {
                return VFW_E_BADALIGN;
            }
            // At EOF there is no operation for WaitForNext to collect.
            if (request && wanted && start >= file.size)
            {
                return HRESULT_HANDLE_EOF;
            }
            length = Math.max(0, Math.min(stop, file.size) - start);
            if (length)
            {
                if (length > (await base.call(sample, SAMPLE.GetSize) | 0))
                {
                    return VFW_E_BUFFER_OVERFLOW;
                }
                guest.setPtr(slot, 0);
                const got = await base.call(sample, SAMPLE.GetPointer, [slot]);
                buffer = guest.ptr(slot);
                if ((got | 0) < 0 || !buffer)
                {
                    return (got | 0) < 0 ? got | 0 : E_POINTER;
                }
            }
        }
        finally
        {
            host.free(slot);
        }
        const count = length ? await readInto(file, start, length, buffer) : 0;
        const answer = await base.call(sample, SAMPLE.SetActualDataLength, [count]);
        if ((answer | 0) < 0)
        {
            return answer | 0;
        }
        // An asynchronous read completes with the bytes left in the file.
        return !length || count === (request ? length : wanted) ? S_OK : S_FALSE;
    };

    /** @param {import('./filter.js').Pin} pin @returns {SourceState} */
    const sourceOf = pin=>pin.filter.state2;

    /** @type {Record<string, (pin: import('./filter.js').Pin, args: number[]) => number | Promise<number>>} */
    const reader = {
        /**
         * HRESULT RequestAllocator(IMemAllocator *pPreferred, ALLOCATOR_PROPERTIES *pProps,
         *                          IMemAllocator **ppActual)
         */
        RequestAllocator: async(pin, [preferred, props, out])=>{
            if (props === 0 || out === 0)
            {
                return E_POINTER;
            }
            // Any alignment is taken: a read lands where the sample's buffer is.
            if ((guest.u32(props + 8) | 0) <= 0)
            {
                guest.set32(props + 8, 1);
            }
            let allocator = preferred;
            if (allocator !== 0)
            {
                await base.addRef(allocator);
            }
            else
            {
                allocator = await host.createInstance('{1E651CC0-B199-11D0-8212-00C04FC32C45}',
                    '{56A8689C-0AD4-11CE-B03A-0020AF0BA770}');
            }
            if (allocator === 0)
            {
                return E_FAIL;
            }
            const actual = host.allocate(16);
            const set = await base.call(allocator, ALLOCATOR.SetProperties, [props, actual]);
            host.free(actual);
            if ((set | 0) < 0)
            {
                await base.release(allocator);
                guest.setPtr(out, 0);
                return set === VFW_E_BADALIGN ? VFW_E_BADALIGN : set;
            }
            sourceOf(pin).align = Math.max(1, guest.u32(props + 8) | 0);
            guest.setPtr(out, allocator);
            return S_OK;
        },
        /** HRESULT Request(IMediaSample *pSample, DWORD_PTR dwUser) */
        Request: async(pin, [sample, user])=>{
            const source = sourceOf(pin);
            if (sample === 0)
            {
                return E_POINTER;
            }
            if (source.flushing)
            {
                return VFW_E_WRONG_STATE;
            }
            if (!source.file)
            {
                return E_UNEXPECTED;
            }
            const answer = await fill(source.file, sample, source.align, true);
            if (answer === VFW_E_BADALIGN || answer === HRESULT_HANDLE_EOF
                || answer === E_OUTOFMEMORY)
            {
                return answer;
            }
            await base.addRef(sample);
            source.done.push(sample, user, answer);
            source.waiting.shift()?.();
            return S_OK;
        },
        /** HRESULT WaitForNext(DWORD dwTimeout, IMediaSample **ppSample, DWORD_PTR *pdwUser) */
        WaitForNext: async(pin, [timeout, out, user])=>{
            const source = sourceOf(pin);
            if (out === 0 || user === 0)
            {
                return E_POINTER;
            }
            if (source.done.length === 0 && !source.flushing && timeout !== 0)
            {
                await waitForFilter(source.waiting, timeout);
            }
            if (!source.done.length)
            {
                guest.setPtr(out, 0);
                guest.setPtr(user, 0);
                return source.flushing ? VFW_E_WRONG_STATE : VFW_E_TIMEOUT;
            }
            const sample = Number(source.done.shift());
            guest.setPtr(out, sample);
            guest.setIptr(user, source.done.shift() ?? 0);
            const answer = Number(source.done.shift());
            await base.release(sample);
            return source.flushing ? VFW_E_WRONG_STATE : answer;
        },
        /** HRESULT SyncReadAligned(IMediaSample *pSample) */
        SyncReadAligned: (pin, [sample])=>{
            const source = sourceOf(pin);
            if (sample === 0)
            {
                return E_POINTER;
            }
            return source.file ? fill(source.file, sample, source.align) : E_UNEXPECTED;
        },
        /** HRESULT SyncRead(LONGLONG llPosition, LONG lLength, BYTE *pBuffer) */
        SyncRead: async(pin, [low, high, length, buffer])=>{
            const source = sourceOf(pin);
            if (!source.file)
            {
                return E_UNEXPECTED;
            }
            if ((length | 0) < 0 || (high | 0) < 0)
            {
                return E_INVALIDARG;
            }
            const position = (high | 0) * 0x1_0000_0000 + (low >>> 0);
            const count = Math.max(0, Math.min(length | 0, source.file.size - position));
            if (count && !buffer)
            {
                return E_POINTER;
            }
            const actual = count ? await readInto(source.file, position, count, buffer) : 0;
            return actual === (length | 0) ? S_OK : S_FALSE;
        },
        /** HRESULT Length(LONGLONG *pTotal, LONGLONG *pAvailable) */
        Length: (pin, [total, available])=>{
            const source = sourceOf(pin);
            if (total === 0 || available === 0)
            {
                return E_POINTER;
            }
            const size = source.file?.size ?? 0;
            guest.set64(total, size);
            guest.set64(available, size);
            return S_OK;
        },
        BeginFlush: pin=>{
            const source = sourceOf(pin);
            source.flushing = true;
            wakeFilter(source.waiting);
            return S_OK;
        },
        EndFlush: pin=>{
            sourceOf(pin).flushing = false;
            return S_OK;
        },
    };

    /**
     * The second offer leaves the choice of subtype to the parser.
     *
     * @param {SourceState} source
     */
    const offered = source=>[
        source.given ?? mediaType({ major: MEDIATYPE_STREAM, sub: source.subtype }),
        mediaType({ major: MEDIATYPE_STREAM, sub: GUID_NULL }),
    ];

    /** @type {import('./filter.js').PinSpec} */
    const outputPin = {
        name: 'Output',
        direction: 'output',
        types: pin=>offered(sourceOf(pin)),
        // A byte reader need not recognise the format its parser understands.
        accepts: (pin, type)=>{
            const source = sourceOf(pin);
            return type.major === (source.given?.major ?? MEDIATYPE_STREAM)
                && (type.sub !== GUID_NULL || (source.given?.sub ?? source.subtype) === GUID_NULL);
        },
        interfaces: [describe(IID_IASYNC_READER, IASYNC_READER_SLOTS, reader)],
    };

    /** @type {Record<string, (filter: import('./filter.js').Filter, args: number[]) => number | Promise<number>>} */
    const fileSource = {
        /** HRESULT Load(LPCOLESTR pszFileName, const AM_MEDIA_TYPE *pmt) */
        Load: async(filter, [name, given])=>{
            /** @type {SourceState} */
            const source = filter.state2;
            if (name === 0)
            {
                return E_POINTER;
            }
            if (source.path !== null)
            {
                return E_UNEXPECTED;
            }
            const path = guest.wstr(name, 32767 * 2);
            const file = await files.open(path);
            if (!file)
            {
                return HRESULT_FILE_NOT_FOUND;
            }
            source.path = path;
            source.file = file;
            source.given = given === 0 ? null : base.readMediaType(given);
            source.subtype = streamSubtype(await file.read(0, Math.min(file.size, 16)));
            filter.pins.push(base.makePin(filter, outputPin));
            return S_OK;
        },
        /** HRESULT GetCurFile(LPOLESTR *ppszFileName, AM_MEDIA_TYPE *pmt) */
        GetCurFile: (filter, [nameOut, typeOut])=>{
            /** @type {SourceState} */
            const source = filter.state2;
            if (nameOut === 0)
            {
                return E_POINTER;
            }
            // Before Load there is no file and no type, and that is the answer.
            if (source.path === null)
            {
                guest.setPtr(nameOut, 0);
                if (typeOut !== 0)
                {
                    guest.fill(typeOut, 0, 0x48);
                }
                return S_OK;
            }
            const text = utf16z(source.path);
            const at = host.allocate(text.length);
            guest.setBytes(at, text);
            guest.setPtr(nameOut, at);
            if (typeOut !== 0)
            {
                base.writeMediaType(typeOut, offered(source)[0]);
            }
            return S_OK;
        },
    };

    return base.defineFilter({
        clsid: CLSID_ASYNC_READER,
        /** @returns {SourceState} */
        state: ()=>({ path: null, given: null, subtype: GUID_NULL, file: null, done: [],
            flushing: false, waiting: [], align: 1 }),
        // The pin comes with the file Load names.
        pins: ()=>[],
        interfaces: ()=>[describe(IID_IFILE_SOURCE_FILTER, IFILE_SOURCE_FILTER_SLOTS, fileSource)],
        destroy: filter=>{
            /** @type {SourceState} */
            const source = filter.state2;
            source.flushing = true;
            wakeFilter(source.waiting);
            for (let i = 0; i < source.done.length; i += 3)
            {
                void base.release(Number(source.done[i]));
            }
            source.done.length = 0;
            source.file?.close();
            source.file = null;
        },
    });
}
