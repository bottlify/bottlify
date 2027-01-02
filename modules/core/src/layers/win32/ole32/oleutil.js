/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the OLE half of ole32 -- the container helpers, the clipboard, the
 * advise holders -- shares: guest memory in the shapes OLE passes it, a
 * stream or a storage driven through its own vtable, the formats a data
 * object offers, a copy of a clipboard handle, and the exports of other
 * libraries ole32 imports.
 *
 * A storage or stream is always called through its vtable here, never
 * reached into, so the program's own implementation and this layer's answer
 * the same calls in the same order -- the order Windows makes them in.
 */

import { GUID_NULL, parseGuid } from '../../../system/guid.js';
import { GuestStream } from '../common/guest-stream.js';
import { wholeAddress } from '../common/pointers.js';
import { statstgLayout } from '../common/statstg.js';
import { utf16z } from '../common/utf16.js';
import { struct } from '../../../system/layout.js';

const S_OK = 0;

/** IUnknown's Release, and the slots of IStream and IStorage called here. */
export const SLOT = Object.freeze({
    QUERY_INTERFACE: 0, ADD_REF: 1, RELEASE: 2,
    STREAM_READ: 3, STREAM_WRITE: 4, STREAM_SEEK: 5,
    STORAGE_CREATE_STREAM: 3, STORAGE_OPEN_STREAM: 4, STORAGE_COMMIT: 9,
    STORAGE_SET_CLASS: 15, STORAGE_STAT: 17,
    DATA_GET: 3, DATA_GET_HERE: 4, DATA_QUERY: 5, DATA_ENUM_FORMATS: 8,
    ENUM_NEXT: 3,
});

/** FORMATETC (objidl.h): ptd a pointer, so 20 bytes at 32 bits and 32 at 64. */
export const FORMATETC = struct([['cfFormat', 'u16'], ['ptd', 'ptr'], ['dwAspect', 'u32'],
    ['lindex', 'i32'], ['tymed', 'u32']]);
/** STGMEDIUM: tymed, the handle or pointer its union holds, pUnkForRelease. */
export const STGMEDIUM = struct([['tymed', 'u32'], ['value', 'ptr'], ['pUnkForRelease', 'ptr']]);
/** OLEVERB (oleidl.h): the verb's name a pointer. */
export const OLEVERB = struct([['lVerb', 'i32'], ['lpszVerbName', 'ptr'], ['fuFlags', 'u32'],
    ['grfAttribs', 'u32']]);
/** STATDATA, an advise connection as IEnumSTATDATA lays it down. */
export const STATDATA = struct([['formatetc', FORMATETC], ['advf', 'u32'], ['pAdvSink', 'ptr'],
    ['dwConnection', 'u32']]);

export const TYMED = Object.freeze({
    NULL: 0, HGLOBAL: 1, FILE: 2, ISTREAM: 4, ISTORAGE: 8, GDI: 16, MFPICT: 32, ENHMF: 64,
});
export const DVASPECT_CONTENT = 1;
export const DATADIR_GET = 1;

/** The predefined clipboard formats whose handle is not an HGLOBAL of bytes. */
export const CF = Object.freeze({
    TEXT: 1, BITMAP: 2, METAFILEPICT: 3, DIB: 8, PALETTE: 9, UNICODETEXT: 13, ENHMETAFILE: 14,
    DSPBITMAP: 0x82, DSPMETAFILEPICT: 0x83, DSPENHMETAFILE: 0x8e,
});

/** OLEINPLACEFRAMEINFO as oleidl.h declares it. */
export const OLEINPLACEFRAMEINFO = struct([['cb', 'u32'], ['fMDIApp', 'u32'],
    ['hwndFrame', 'handle'], ['haccel', 'handle'], ['cAccelEntries', 'u32']]);
/** METAFILEPICT as wingdi.h declares it: hMF a handle, 8 bytes on 8 at 64 bits. */
export const METAFILEPICT = struct([['mm', 'i32'], ['xExt', 'i32'], ['yExt', 'i32'],
    ['hMF', 'handle']]);

/** How many formats a data object's enumerator is read for, at most. */
const MAX_FORMATS = 256;
/** A read through IStream::Read, piece by piece, up to this whole. */
const READ_PIECE = 4096;
const READ_MAX = 1 << 20;

/**
 * @typedef {Object} FormatEtc
 * @property {number} format  cfFormat
 * @property {number} aspect
 * @property {number} lindex
 * @property {number} tymed
 */

/**
 * What the OLE functions are handed by the rest of ole32.
 *
 * @typedef {Object} OleEnv
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => unknown,
 *              block: (address: number) => { size: number } | null }} heap
 *           Task memory and, being the same heap, a fixed HGLOBAL.
 * @property {() => import('../kernel32/moveable.js').GlobalMemory | undefined} [globalMemory]
 *           kernel32's global family, through which a moveable HGLOBAL's
 *           bytes are found.
 * @property {(object: number, slot: number, args: (number | bigint)[], thread?: unknown)
 *     => Promise<number>} callMethod
 * @property {(object: number, iid: string, thread: unknown) => Promise<number>} queryPointer
 *           QueryInterface: the pointer, which the caller releases, or 0.
 * @property {() => unknown} callerThread
 * @property {<T>(thread: unknown, step: () => T) => T} answering  A step run as its call.
 * @property {() => any} currentThread
 * @property {(clsid: string, definition: import('./objects.js').ComClassDefinition)
 *     => import('./objects.js').ComObject | null} makeObject
 * @property {(object: import('./objects.js').ComObject, iid: string) => number} publish
 * @property {(clsid: string, outer: number, context: number, iid: string, out: number,
 *     thread: unknown) => Promise<number>} createInstance  CoCreateInstance, the GUIDs lent.
 * @property {(medium: number, thread: unknown) => number | Promise<number>} releaseMedium
 *           ReleaseStgMedium.
 * @property {(thread: any) => boolean} oleInitialized
 *           Whether the thread is inside OleInitialize, not only CoInitialize.
 * @property {{ root: (id: number) => any, open: (key: any, path: string) => any,
 *              getValue: (key: any, name: string) => { data: Uint8Array } | null,
 *              subkeys?: (key: any) => string[],
 *              create?: (key: any, path: string) => { key: any },
 *              setValue?: (key: any, name: string, type: number, data: Uint8Array) => void }
 *     | undefined} [hive]
 * @property {((library: string, name: string, args: number[], thread?: unknown)
 *     => number | Promise<number> | null) | undefined} [system]
 *           Another library's export, as ole32's import of it calls it.
 * @property {((api: string, detail: string) => void) | undefined} [divergence]
 * @property {4 | 8} [pointerSize]  8 in a 64-bit process: the STATSTG it is given is wider.
 */

/** @param {OleEnv} env */
export function createOleUtil(env){
    const STATSTG = statstgLayout(env.pointerSize);
    const PICTURE = METAFILEPICT.at(env.pointerSize);
    const { guest } = env;

    /**
     * Bytes in a block of the heap: a string a callee reads, or a string the
     * caller frees with CoTaskMemFree. 0 when nothing fits.
     *
     * @param {Uint8Array | string} bytes
     */
    const lend = bytes=>{
        const size = typeof bytes === 'string' ? (bytes.length + 1) * 2 : bytes.length;
        const block = wholeAddress(env.heap.allocate(Math.max(size, 4)));
        if (block === 0)
        {
            return 0;
        }
        try
        {
            if (typeof bytes === 'string')
            {
                guest.writeWide(block, bytes);
            }
            else
            {
                guest.setBytes(block, bytes);
            }
            return block;
        }
        catch (e){
            env.heap.free(block);
            throw e;
        }
    };
    /** @param {string} text */
    const lendWide = text=>lend(text);
    /** @param {string} guid */
    const lendGuid = guid=>lend(/** @type {Uint8Array} */ (parseGuid(guid)));

    /**
     * An export of another library, as ole32's import of it calls it; null
     * when it is not there, or no library is reachable.
     *
     * @param {string} library @param {string} name @param {number[]} args
     * @param {unknown} [thread]
     * @returns {Promise<number | null>}
     */
    const system = async(library, name, args, thread)=>{
        const answer = env.system?.(library, name, args, thread);
        if (answer === null || answer === undefined)
        {
            return null;
        }
        // An address past 4 GiB (GlobalLock's) whole, a dword as the signed one it is.
        const value = await answer;
        return value >= 2 ** 32 ? value : value | 0;
    };

    /** The formats said once to be beyond copying. @type {Set<string>} */
    const said = new Set();
    /** @param {string} api @param {string} detail */
    const sayOnce = (api, detail)=>{
        if (!said.has(`${api}\n${detail}`))
        {
            said.add(`${api}\n${detail}`);
            env.divergence?.(api, detail);
        }
    };

    /**
     * A registered clipboard format's number, RegisterClipboardFormatW's;
     * 0 with no user32 to ask.
     *
     * @param {string} name @param {unknown} thread
     */
    const registerFormat = async(name, thread)=>{
        const block = lendWide(name);
        if (block === 0)
        {
            return 0;
        }
        try
        {
            const format = await system('USER32.dll', 'RegisterClipboardFormatW', [block], thread);
            return (format ?? 0) & 0xffff;
        }
        finally
        {
            env.heap.free(block);
        }
    };

    /**
     * A registered format's name, GetClipboardFormatNameW's; null for a
     * predefined one or one user32 does not know.
     *
     * @param {number} format @param {unknown} thread
     */
    const formatName = async(format, thread)=>{
        if (format < 0xc000)
        {
            return null;
        }
        const room = 256;
        const block = wholeAddress(env.heap.allocate(room * 2));
        if (block === 0)
        {
            return null;
        }
        try
        {
            const length = await system('USER32.dll', 'GetClipboardFormatNameW',
                [format, block, room], thread);
            return length ? guest.wstr(block, length * 2) : null;
        }
        finally
        {
            env.heap.free(block);
        }
    };

    /**
     * Calls a method with a scratch block for what it writes out, which is
     * zeroed first and freed after: `use` reads what it needs from it.
     *
     * @template T
     * @param {number} bytes @param {(block: number) => Promise<T>} use
     * @returns {Promise<T | null>} null when there was no memory for it
     */
    const withScratch = async(bytes, use)=>{
        const block = wholeAddress(env.heap.allocate(bytes));
        if (block === 0)
        {
            return null;
        }
        try
        {
            guest.fill(block, 0, bytes);
            return await use(block);
        }
        finally
        {
            env.heap.free(block);
        }
    };

    /** @param {number} object @param {unknown} thread */
    const release = (object, thread)=>env.callMethod(object, SLOT.RELEASE, [], thread);

    /**
     * IStorage::Stat with STATFLAG_NONAME: the storage's CLSID, or the
     * failure.
     *
     * @param {number} storage @param {unknown} thread
     * @returns {Promise<{ hr: number, clsid: string }>}
     */
    const storageClass = async(storage, thread)=>(await withScratch(STATSTG.SIZE_OF, async block=>{
        const hr = (await env.callMethod(storage, SLOT.STORAGE_STAT, [block, 1], thread)) | 0;
        return { hr, clsid: guest.guid(block + STATSTG.CLSID) };
    })) ?? { hr: 0x8007000e | 0, clsid: GUID_NULL };

    /**
     * Opens (or, with `create`, creates) a stream of a storage by name.
     *
     * @param {number} storage @param {string} name @param {number} mode
     * @param {boolean} create @param {unknown} thread
     * @returns {Promise<{ hr: number, stream: number }>}
     */
    const openStream = async(storage, name, mode, create, thread)=>{
        // Keep the output pointer aligned at the start of the same loan.
        const out = wholeAddress(env.heap.allocate(guest.pointerSize + (name.length + 1) * 2));
        if (out === 0)
        {
            return { hr: 0x8007000e | 0, stream: 0 };
        }
        try
        {
            const text = out + guest.pointerSize;
            guest.setPtr(out, 0);
            guest.writeWide(text, name);
            const hr = (await env.callMethod(storage,
                create ? SLOT.STORAGE_CREATE_STREAM : SLOT.STORAGE_OPEN_STREAM,
                create ? [text, mode, 0, 0, out] : [text, 0, mode, 0, out], thread)) | 0;
            return { hr, stream: hr < 0 ? 0 : guest.ptr(out) };
        }
        finally
        {
            env.heap.free(out);
        }
    };

    /**
     * Everything a stream has from its position on, read through its Read.
     *
     * @param {number} stream @param {unknown} thread
     * Caller transfers the file to its cache entry or disposes it after decoding.
     * @returns {Promise<{ hr: number, file: GuestStream }>}
     */
    const readStream = async(stream, thread)=>{
        const file = new GuestStream(guest, env.heap, 4);
        try
        {
            let hr = S_OK;
            while (file.used < READ_MAX)
            {
                if (!file.reserve(file.used + READ_PIECE))
                {
                    hr = 0x8007000e | 0;
                    break;
                }
                guest.set32(file.base, 0);
                hr = (await env.callMethod(stream, SLOT.STREAM_READ,
                    [file.start + file.used, READ_PIECE, file.base], thread)) | 0;
                const count = hr < 0 ? 0 : Math.min(guest.u32(file.base), READ_PIECE);
                file.used += count;
                if (hr < 0 || count < READ_PIECE)
                {
                    break;
                }
            }
            file.finish();
            return { hr: hr < 0 ? hr : S_OK, file };
        }
        catch (e){
            file.dispose();
            throw e;
        }
    };

    /**
     * @param {number} stream @param {number} address @param {number} size
     * @param {unknown} thread
     */
    const writeAt = async(stream, address, size, thread)=>
        (await env.callMethod(stream, SLOT.STREAM_WRITE, [address, size, 0], thread)) | 0;

    /**
     * One Write even for a header and payload held separately. All parts
     * are consumed before the method call is allowed to suspend.
     *
     * @param {number} stream @param {Uint8Array | Uint8Array[]} bytes @param {unknown} thread
     * @returns {Promise<number>} the HRESULT
     */
    const writeStream = async(stream, bytes, thread)=>{
        const size = Array.isArray(bytes) ? bytes.reduce((n, part)=>n + part.length, 0)
            : bytes.length;
        const block = Array.isArray(bytes)
            ? wholeAddress(env.heap.allocate(Math.max(size, 4))) : lend(bytes);
        if (block === 0)
        {
            return 0x8007000e | 0;
        }
        try
        {
            if (Array.isArray(bytes))
            {
                let at = block;
                for (const part of bytes)
                {
                    if (part.length)
                    {
                        guest.setBytes(at, part);
                        at += part.length;
                    }
                }
            }
            return await writeAt(stream, block, size, thread);
        }
        finally
        {
            env.heap.free(block);
        }
    };

    const F = FORMATETC.at(guest.pointerSize);
    /** @param {number} at @returns {FormatEtc} */
    const readFormat = at=>({
        format: guest.u16(at + F.cfFormat), aspect: guest.u32(at + F.dwAspect),
        lindex: guest.i32(at + F.lindex), tymed: guest.u32(at + F.tymed),
    });
    /** @param {number} at @param {FormatEtc} format  Without a target device. */
    const writeFormat = (at, format)=>{
        guest.fill(at, 0, F.SIZE);
        guest.set16(at + F.cfFormat, format.format);
        guest.set32(at + F.dwAspect, format.aspect);
        guest.set32(at + F.lindex, format.lindex);
        guest.set32(at + F.tymed, format.tymed);
    };

    const P = guest.pointerSize;

    /**
     * What a data object offers through EnumFormatEtc(DATADIR_GET), as far
     * as its enumerator answers; none when it has no enumerator.
     *
     * The scratch holds the enumerator's pointer, Next's count, then the
     * FORMATETC it fills.
     *
     * @param {number} data @param {unknown} thread
     * @returns {Promise<FormatEtc[]>}
     */
    const formatsOf = async(data, thread)=>(await withScratch(2 * P + F.SIZE,
        async block=>{
            const hr = (await env.callMethod(data, SLOT.DATA_ENUM_FORMATS, [DATADIR_GET, block],
                thread)) | 0;
            const enumerator = guest.ptr(block);
            const fetched = block + P;
            const format = block + 2 * P;
            if (hr < 0 || enumerator === 0)
            {
                return [];
            }
            /** @type {FormatEtc[]} */
            const formats = [];
            while (formats.length < MAX_FORMATS)
            {
                guest.set32(fetched, 0);
                const next = (await env.callMethod(enumerator, SLOT.ENUM_NEXT,
                    [1, format, fetched], thread)) | 0;
                if (next !== S_OK || guest.u32(fetched) !== 1)
                {
                    break;
                }
                formats.push(readFormat(format));
                // A target device is the callee's to have allocated and
                // the caller's to free.
                const device = guest.ptr(format + F.ptd);
                if (device !== 0)
                {
                    env.heap.free(device);
                }
            }
            await release(enumerator, thread);
            return formats;
        })) ?? [];

    /**
     * The medium a clipboard format comes in: the GDI and metafile handles
     * as themselves, everything else as an HGLOBAL of bytes.
     *
     * @param {number} format
     */
    const tymedOf = format=>{
        switch (format)
        {
            case CF.BITMAP: case CF.DSPBITMAP: case CF.PALETTE:
                return TYMED.GDI;
            case CF.METAFILEPICT: case CF.DSPMETAFILEPICT:
                return TYMED.MFPICT;
            case CF.ENHMETAFILE: case CF.DSPENHMETAFILE:
                return TYMED.ENHMF;
            default:
                return TYMED.HGLOBAL;
        }
    };

    /**
     * Where an HGLOBAL's bytes are and how many: a moveable handle's block
     * through kernel32's global family, a fixed one itself; null for a handle
     * that is neither.
     *
     * @param {number} handle
     * @returns {{ at: number, size: number } | null}
     */
    const globalBytes = handle=>{
        const memory = env.globalMemory?.();
        const at = memory?.isHandle(handle >>> 0) ? memory.pointer(handle >>> 0) : handle >>> 0;
        if (at === 0)
        {
            return memory?.has(handle >>> 0) ? { at: 0, size: 0 } : null;
        }
        const block = env.heap.block(at);
        return block ? { at, size: block.size } : null;
    };

    /**
     * A copy of an HGLOBAL's bytes in a block of its own; 0 for a handle
     * that is no block, or no memory.
     *
     * @param {number} handle
     */
    const copyGlobal = handle=>{
        const bytes = globalBytes(handle);
        if (!bytes)
        {
            return 0;
        }
        const copy = wholeAddress(env.heap.allocate(Math.max(bytes.size, 1)));
        if (copy !== 0 && bytes.size !== 0)
        {
            guest.copy(copy, bytes.at, bytes.size);
        }
        return copy;
    };

    /**
     * OleDuplicateData's copy of a clipboard handle: the bytes of an HGLOBAL,
     * a metafile picture with its metafile copied, an enhanced metafile;
     * 0 for what cannot be copied, which a bitmap and a palette cannot here.
     *
     * @param {number} handle @param {number} format @param {unknown} thread
     * @returns {Promise<number>}
     */
    const duplicate = async(handle, format, thread)=>{
        if ((handle >>> 0) === 0)
        {
            return 0;
        }
        switch (tymedOf(format))
        {
            case TYMED.GDI:
                sayOnce('OleDuplicateData', `format ${format}: a GDI object is not copied`);
                return 0;
            case TYMED.ENHMF:
            {
                const copy = await system('GDI32.dll', 'CopyEnhMetaFileW', [handle, 0], thread);
                if (copy === null)
                {
                    sayOnce('OleDuplicateData', 'an enhanced metafile is not copied');
                }
                return (copy ?? 0) >>> 0;
            }
            case TYMED.MFPICT:
            {
                const picture = globalBytes(handle);
                if (!picture || picture.size < PICTURE.SIZE)
                {
                    return 0;
                }
                const metafile = await system('GDI32.dll', 'CopyMetaFileW',
                    [guest.u32(picture.at + PICTURE.hMF), 0], thread);
                if (!metafile)
                {
                    if (metafile === null)
                    {
                        sayOnce('OleDuplicateData', 'a metafile picture is not copied');
                    }
                    return 0;
                }
                const copy = copyGlobal(handle);
                if (copy !== 0)
                {
                    guest.setPtr(copy + PICTURE.hMF, metafile >>> 0);
                }
                return copy;
            }
            default:
                return copyGlobal(handle);
        }
    };

    return {
        utf16z, lend,
        lendWide, lendGuid, system, sayOnce, registerFormat, formatName, withScratch, release,
        globalBytes, storageClass, openStream, readStream, writeStream, writeAt, readFormat,
        writeFormat, formatsOf, tymedOf, copyGlobal, duplicate,
    };
}
