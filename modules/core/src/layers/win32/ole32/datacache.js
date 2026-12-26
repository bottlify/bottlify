/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * CreateDataCache's object: the presentations an embedded object is drawn
 * from while its server is not running, kept in its storage.
 *
 * The cache holds one entry per format it is asked to keep -- a clipboard
 * format, an aspect, a medium -- each with the data it was last given, by
 * SetData, by the running object's notifications, or read from the
 * storage's "\2OlePres000"-numbered streams (or the CONTENTS stream of a
 * static picture class). It answers IOleCache2, IOleCacheControl,
 * IDataObject, IViewObject2 and IPersistStorage, aggregated or not, in the
 * shapes ole2.c's data cache tests record of Windows.
 *
 * Data is kept as the bytes a presentation stream holds -- metafile bits
 * and the picture's extent, an enhanced metafile's bits, a packed DIB, an
 * HGLOBAL's bytes -- and made a handle again each time one is handed out
 * or drawn, through gdi32.
 */

import { partsOf } from '../../../system/signature.js';
import { GUID_NULL } from '../../../system/guid.js';
import {
    FORMATETC, METAFILEPICT, STATDATA, STGMEDIUM, TYMED, DVASPECT_CONTENT,
} from './oleutil.js';
import { publishEnumerator } from './enumerator.js';
import { GuestStream } from '../common/guest-stream.js';
import { wholeAddress } from '../common/pointers.js';
import { BITMAP_LAYOUT } from '../gdi32/structs.js';

const S_OK = 0;
const S_FALSE = 1;
const E_INVALIDARG = 0x80070057 | 0;
const E_POINTER = 0x80004003 | 0;
const E_NOTIMPL = 0x80004001 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const E_ABORT = 0x80004004 | 0;
const E_UNEXPECTED = 0x8000ffff | 0;
const E_FAIL = 0x80004005 | 0;
const OLE_E_BLANK = 0x80040007 | 0;
const OLE_E_NOCONNECTION = 0x80040004 | 0;
const OLE_E_ADVISENOTSUPPORTED = 0x80040003 | 0;
const DV_E_FORMATETC = 0x80040064 | 0;
const DV_E_TYMED = 0x80040069 | 0;
const DV_E_LINDEX = 0x80040068 | 0;
const DV_E_DVASPECT = 0x8004006b | 0;
const CACHE_S_FORMATETC_NOTSUPPORTED = 0x00040170;
const CACHE_S_SAMECACHE = 0x00040171;
const CACHE_E_NOCACHE_UPDATED = 0x80040170 | 0;
const STG_E_FILENOTFOUND = 0x80030002 | 0;

export const IID_IOLECACHE = '{0000011E-0000-0000-C000-000000000046}';
export const IID_IOLECACHE2 = '{00000128-0000-0000-C000-000000000046}';
export const IID_IOLECACHECONTROL = '{00000129-0000-0000-C000-000000000046}';
export const IID_IDATAOBJECT = '{0000010E-0000-0000-C000-000000000046}';
export const IID_IVIEWOBJECT = '{0000010D-0000-0000-C000-000000000046}';
export const IID_IVIEWOBJECT2 = '{00000127-0000-0000-C000-000000000046}';
export const IID_IPERSISTSTORAGE = '{0000010A-0000-0000-C000-000000000046}';
const IID_IADVISESINK = '{0000010F-0000-0000-C000-000000000046}';
const IID_IENUMSTATDATA = '{00000105-0000-0000-C000-000000000046}';
const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';
/** What a cache that is not aggregated answers with one pointer. */
const SHARED = new Set([IID_IUNKNOWN, IID_IOLECACHE, IID_IOLECACHE2]);

const CLSID_DATA_CACHE = '{7b5b0b8e-1f8c-4b36-9d1c-2a6d4e4b003e}';
const CLSID_CACHE_SINK = '{7b5b0b8e-1f8c-4b36-9d1c-2a6d4e4b003f}';
const CLSID_CACHE_ENUMERATOR = '{7b5b0b8e-1f8c-4b36-9d1c-2a6d4e4b0040}';

/** The static picture classes, whose presentation is their CONTENTS stream. */
export const CLSID_PICTURE_METAFILE = '{00000315-0000-0000-C000-000000000046}';
export const CLSID_PICTURE_DIB = '{00000316-0000-0000-C000-000000000046}';
export const CLSID_PICTURE_ENHMETAFILE = '{00000319-0000-0000-C000-000000000046}';

const CF_BITMAP = 2;
const CF_METAFILEPICT = 3;
const CF_DIB = 8;
const CF_ENHMETAFILE = 14;
const DVASPECT_ICON = 4;
const ADVF_PRIMEFIRST = 2;
const ADVF_NODATA = 1;
const DISCARDCACHE_SAVEIFDIRTY = 0;
const UPDFCACHE_ONLYIFBLANK = 0x80000000;
const UPDFCACHE_IFBLANK = 0x10;
const UPDFCACHE_NODATACACHE = 0x1;
const UPDFCACHE_ONSAVECACHE = 0x2;
const UPDFCACHE_ONSTOPCACHE = 0x4;
const UPDFCACHE_NORMALCACHE = 0x8;
const STGM_READ_EXCLUSIVE = 0x10;
const STGM_CREATE_READWRITE_EXCLUSIVE = 0x1012;
const MM_ANISOTROPIC = 8;
const DIB_RGB_COLORS = 0;
const SRCCOPY = 0x00cc0020;
const HIMETRIC_PER_INCH = 2540;
/** The screen's resolution, which a DIB that names none is taken to have. */
const SCREEN_DPI = 96;
/** That resolution in pels per metre, as MulDiv(96, 10000, 254) rounds it. */
const SCREEN_PELS_PER_METRE = 3780;
const CBM_INIT = 4;
const BITMAPINFOHEADER_BYTES = 40;
/** A placeable metafile's header, which a static metafile's CONTENTS starts with. */
const PLACEABLE_HEADER = 22;
const PLACEABLE_KEY = 0x9ac6cdd7;
const BITMAP_FILE_HEADER = 14;
/** The streams a cache's presentations are saved in, numbered from zero. */
const PRESENTATION_PREFIX = '\x02OlePres';
const MAX_PRESENTATIONS = 1000;
const CONTENTS = 'CONTENTS';

/** IAdviseSink's slots, IDataObject's and IOleObject's called here. */
const SLOT = Object.freeze({
    ADD_REF: 1, RELEASE: 2, ON_DATA_CHANGE: 3, ON_VIEW_CHANGE: 4,
    GET_DATA: 3, DADVISE: 9, DUNADVISE: 10,
});

/**
 * One presentation the cache keeps.
 *
 * @typedef {Object} CacheEntry
 * @property {number} id         Its connection.
 * @property {number} format     cfFormat; 0 is any, which only the icon aspect takes.
 * @property {number} aspect
 * @property {number} lindex
 * @property {number} tymed
 * @property {number} advf
 * @property {GuestStream | null} file  The presentation's guest block, or none yet.
 * @property {{ x: number, y: number }} extent  In HIMETRIC; a metafile picture's own.
 * @property {number} stream     The presentation stream it was read from, or -1.
 * @property {number} sink       The running object's connection for it, or 0.
 * @property {boolean} dirty
 */

/**
 * @typedef {Object} DataCacheEnv
 * @property {import('./oleutil.js').OleEnv} ole
 * @property {ReturnType<typeof import('./oleutil.js').createOleUtil>} util
 * @property {(entry: number, args: number[], thread: unknown) => Promise<number>} [callFunction]
 *     A program's function of its own, called: IViewObject::Draw's continue callback.
 */

/**
 * Whether the cache keeps a presentation of `format` in `tymed` for
 * `aspect`, and as what, as ole2.c's test_data_cache_cache has Windows
 * answer: the icon aspect only as a metafile picture, whatever medium was
 * named; format 0 as the whole aspect in the medium named; the pictures in
 * their own media, a bitmap kept as its DIB; anything else in an HGLOBAL,
 * kept but said not to be supported. A static picture class's cache keeps
 * its own format alone, and the icon.
 *
 * @param {number} format @param {number} aspect @param {number} tymed
 * @param {number | null} only  A static class's one format, or null.
 * @returns {{ hr: number, format: number, tymed: number }}
 */
const acceptance = (format, aspect, tymed, only)=>{
    if (aspect === DVASPECT_ICON)
    {
        return format === 0 || format === CF_METAFILEPICT
            ? { hr: S_OK, format: CF_METAFILEPICT, tymed: TYMED.MFPICT }
            : { hr: DV_E_FORMATETC, format, tymed };
    }
    if (tymed === 0)
    {
        return { hr: DV_E_TYMED, format, tymed };
    }
    if (only !== null)
    {
        return aspect !== DVASPECT_CONTENT ? { hr: DV_E_DVASPECT, format, tymed }
            : format !== only ? { hr: DV_E_FORMATETC, format, tymed }
                : { hr: S_OK, format, tymed };
    }
    if (format === 0)
    {
        return { hr: S_OK, format, tymed };
    }
    const own = { [CF_METAFILEPICT]: TYMED.MFPICT, [CF_BITMAP]: TYMED.GDI, [CF_DIB]: TYMED.HGLOBAL,
        [CF_ENHMETAFILE]: TYMED.ENHMF }[format];
    if (own === tymed)
    {
        return format === CF_BITMAP ? { hr: S_OK, format: CF_DIB, tymed: TYMED.HGLOBAL }
            : { hr: S_OK, format, tymed };
    }
    return tymed === TYMED.HGLOBAL ? { hr: CACHE_S_FORMATETC_NOTSUPPORTED, format, tymed }
        : { hr: DV_E_TYMED, format, tymed };
};

/** A static picture class's one format, or null for any other class. @param {string} clsid */
const staticFormat = clsid=>({ [CLSID_PICTURE_DIB]: CF_DIB,
    [CLSID_PICTURE_METAFILE]: CF_METAFILEPICT,
    [CLSID_PICTURE_ENHMETAFILE]: CF_ENHMETAFILE }[clsid.toUpperCase()] ?? null);

/** @param {DataCacheEnv} context */
export function createDataCaches(context){
    const { ole: env, util } = context;
    const { release, system, sayOnce } = util;
    const { guest } = env;
    const F = FORMATETC.at(guest.pointerSize);
    const M = STGMEDIUM.at(guest.pointerSize);
    const D = STATDATA.at(guest.pointerSize);
    const PICTURE = METAFILEPICT.at(guest.pointerSize);
    const BITMAP = BITMAP_LAYOUT.at(guest.pointerSize);
    // Adopted blocks keep GlobalFree's bookkeeping until their last reader.
    const adoptedHeap = {
        allocate: env.heap.allocate,
        /** @param {number} at */
        free(at){
            const memory = env.globalMemory?.();
            return memory ? memory.global.free(at) : env.heap.free(at);
        },
    };
    /**
     * An entry's FORMATETC laid down at `at`, with no target device.
     *
     * @param {number} at @param {CacheEntry} entry
     */
    const putFormat = (at, entry)=>util.writeFormat(at, { format: entry.format,
        aspect: entry.aspect, lindex: entry.lindex, tymed: entry.tymed });
    /**
     * A STGMEDIUM of ours: nothing for the program to release it with.
     *
     * @param {number} at @param {number} tymed @param {number} handle
     */
    const putMedium = (at, tymed, handle)=>{
        guest.set32(at + M.tymed, tymed);
        guest.setPtr(at + M.value, handle);
        guest.setPtr(at + M.pUnkForRelease, 0);
    };
    /** The entry a program's FORMATETC names. @param {CacheState} state @param {number} at */
    const entryAt = (state, at)=>{
        const asked = util.readFormat(at);
        return findEntry(state, asked.format, asked.aspect, asked.lindex);
    };
    /** @param {unknown} thread @param {string} library @param {string} name @param {number[]} args */
    const gdi = async(thread, library, name, args)=>
        (await system(library, name, args, thread)) ?? 0;

    /**
     * The bits belong to this conversion until GDI has read them. Another
     * request on this cache can finish while this one is still waiting.
     * @param {GuestStream} file @param {unknown} thread @param {boolean} enhanced
     */
    const metafileOf = async(file, thread, enhanced)=>{
        const at = file.start;
        file.refs++;
        try
        {
            if (!enhanced)
            {
                return await gdi(thread, 'GDI32.dll', 'SetMetaFileBitsEx', [file.used, at]);
            }
            let metafile = await gdi(thread, 'GDI32.dll', 'SetEnhMetaFileBits', [file.used, at]);
            if (!metafile)
            {
                // An enhanced presentation can contain Windows metafile records.
                metafile = await gdi(thread, 'GDI32.dll', 'SetWinMetaFileBits',
                    [file.used, at, 0, 0]);
            }
            return wholeAddress(metafile);
        }
        finally
        {
            file.dispose();
        }
    };

    /**
     * A presentation's bytes made a handle of its medium again.
     *
     * @param {CacheEntry} entry @param {unknown} thread
     * @returns {Promise<number>} the handle, or 0
     */
    const handleOf = async(entry, thread)=>{
        const file = entry.file;
        if (!file)
        {
            return 0;
        }
        if (entry.tymed === TYMED.MFPICT)
        {
            const metafile = await metafileOf(file, thread, false);
            if (!metafile)
            {
                return 0;
            }
            const picture = env.heap.allocate(PICTURE.SIZE);
            if (picture === 0)
            {
                return 0;
            }
            guest.fill(picture, 0, PICTURE.SIZE);
            guest.set32(picture + PICTURE.mm, MM_ANISOTROPIC);
            guest.set32(picture + PICTURE.xExt, entry.extent.x);
            guest.set32(picture + PICTURE.yExt, entry.extent.y);
            guest.setIptr(picture + PICTURE.hMF, metafile);
            return picture;
        }
        if (entry.tymed === TYMED.ENHMF)
        {
            return metafileOf(file, thread, true);
        }
        if (entry.tymed === TYMED.GDI)
        {
            sayOnce('IDataObject::GetData', 'a cached bitmap is not handed out as a GDI object');
            return 0;
        }
        const block = env.heap.allocate(Math.max(file.used, 1));
        if (block === 0)
        {
            return 0;
        }
        try
        {
            if (file.used)
            {
                guest.copy(block, file.start, file.used);
            }
            // Supply screen resolution only in the caller's copy. The cache
            // retains the exact bytes that SetData or Load supplied.
            if (entry.format === CF_DIB && file.used >= BITMAPINFOHEADER_BYTES
                && (!guest.u32(block + 24) || !guest.u32(block + 28)))
            {
                guest.set32(block + 24, SCREEN_PELS_PER_METRE);
                guest.set32(block + 28, SCREEN_PELS_PER_METRE);
            }
            return block;
        }
        catch (e){
            env.heap.free(block);
            throw e;
        }
    };

    /**
     * A packed DIB made a device-dependent bitmap of the screen's.
     *
     * @param {GuestStream} file @param {unknown} thread
     */
    const bitmapOf = async(file, thread)=>{
        if (file.used < BITMAPINFOHEADER_BYTES)
        {
            return 0;
        }
        const info = file.start;
        const headerSize = guest.u32(info);
        const bits = guest.u16(info + 14);
        const used = guest.u32(info + 32);
        const colours = used || (bits <= 8 ? 1 << bits : 0);
        file.refs++;
        try
        {
            const dc = await gdi(thread, 'USER32.dll', 'GetDC', [0]);
            try
            {
                const bitmap = await gdi(thread, 'GDI32.dll', 'CreateDIBitmap', [dc, info, CBM_INIT,
                    info + headerSize + colours * 4, info, DIB_RGB_COLORS]);
                return wholeAddress(bitmap);
            }
            finally
            {
                await gdi(thread, 'USER32.dll', 'ReleaseDC', [0, dc]);
            }
        }
        finally
        {
            file.dispose();
        }
    };

    /**
     * Reserve an OlePres header before the payload for Save.
     * @param {number} size
     */
    const allocatePresentation = size=>{
        const file = new GuestStream(guest, env.heap, 40);
        if (!file.reserve(Math.max(size, 1)))
        {
            return null;
        }
        file.used = size;
        return file;
    };

    /**
     * A bitmap's bits as a 32-bit packed DIB.
     *
     * @param {number} bitmap @param {unknown} thread
     * @returns {Promise<GuestStream | null>}
     */
    const dibOf = async(bitmap, thread)=>{
        const dimensions = await util.withScratch(BITMAP.SIZE, async about=>{
            if (!await gdi(thread, 'GDI32.dll', 'GetObjectW', [bitmap, BITMAP.SIZE, about]))
            {
                return null;
            }
            return { width: guest.i32(about + BITMAP.bmWidth),
                height: guest.i32(about + BITMAP.bmHeight) };
        });
        if (!dimensions)
        {
            return null;
        }
        const { width, height } = dimensions;
        const size = width * height * 4;
        const length = BITMAPINFOHEADER_BYTES + size;
        if (width <= 0 || height <= 0 || length > 0xffffffff)
        {
            return null;
        }
        const file = allocatePresentation(length);
        if (!file)
        {
            return null;
        }
        try
        {
            const info = file.start;
            guest.fill(info, 0, BITMAPINFOHEADER_BYTES);
            const buffer = info + BITMAPINFOHEADER_BYTES;
            guest.set32(info, BITMAPINFOHEADER_BYTES);
            guest.set32(info + 4, width);
            guest.set32(info + 8, height);
            guest.set16(info + 12, 1);
            guest.set16(info + 14, 32);
            guest.set32(info + 20, size);
            const dc = await gdi(thread, 'USER32.dll', 'GetDC', [0]);
            if (!dc)
            {
                file.dispose();
                return null;
            }
            let rows;
            try
            {
                rows = await gdi(thread, 'GDI32.dll', 'GetDIBits',
                    [dc, bitmap, 0, height, buffer, info, DIB_RGB_COLORS]);
            }
            finally
            {
                await gdi(thread, 'USER32.dll', 'ReleaseDC', [0, dc]);
            }
            if (rows !== height)
            {
                file.dispose();
                return null;
            }
            return file;
        }
        catch (e){
            file.dispose();
            throw e;
        }
    };

    /** @param {number} handle @param {string} name @param {unknown} thread */
    const metafileBits = async(handle, name, thread)=>{
        const size = await gdi(thread, 'GDI32.dll', name, [handle, 0, 0]);
        const file = size > 0 ? allocatePresentation(size) : null;
        if (!file)
        {
            return null;
        }
        try
        {
            const written = await gdi(thread, 'GDI32.dll', name, [handle, size, file.start]);
            if (written !== size)
            {
                file.dispose();
                return null;
            }
            return file;
        }
        catch (e){
            file.dispose();
            throw e;
        }
    };

    /**
     * A medium of the program's read as a presentation's bytes; null when
     * the medium does not hold what the entry keeps.
     *
     * @param {CacheEntry} entry @param {number} medium @param {unknown} thread
     * @param {boolean} [transfer] Whether the caller gives up its HGLOBAL.
     */
    const bytesOf = async(entry, medium, thread, transfer = false)=>{
        const tymed = guest.u32(medium + M.tymed);
        const handle = guest.ptr(medium + M.value);
        if (entry.format === CF_DIB && tymed === TYMED.GDI && handle !== 0)
        {
            const dib = await dibOf(handle, thread);
            return dib ? { file: dib, extent: dibExtent(dib) } : null;
        }
        if (tymed !== entry.tymed || handle === 0)
        {
            return null;
        }
        if (tymed === TYMED.MFPICT)
        {
            // The METAFILEPICT is an HGLOBAL's bytes, a moveable one's block.
            const picture = util.globalBytes(handle);
            if (!picture || picture.size < PICTURE.SIZE)
            {
                return null;
            }
            const metafile = guest.u32(picture.at + PICTURE.hMF);
            const extent = { x: guest.i32(picture.at + PICTURE.xExt),
                y: guest.i32(picture.at + PICTURE.yExt) };
            const file = await metafileBits(metafile, 'GetMetaFileBitsEx', thread);
            return file ? { file, extent } : null;
        }
        if (tymed === TYMED.ENHMF)
        {
            const file = await metafileBits(handle, 'GetEnhMetaFileBits', thread);
            if (!file)
            {
                return null;
            }
            const at = file.start;
            const extent = file.used >= 40
                ? { x: guest.i32(at + 32) - guest.i32(at + 24),
                    y: guest.i32(at + 36) - guest.i32(at + 28) }
                : { x: 0, y: 0 };
            return { file, extent };
        }
        if (tymed === TYMED.GDI)
        {
            sayOnce('IOleCache::SetData', 'a bitmap is kept without its bits');
            const file = allocatePresentation(0);
            return file ? { file, extent: { x: 0, y: 0 } } : null;
        }
        const bytes = util.globalBytes(handle);
        // Only a fixed HGLOBAL without a release callback belongs to the
        // cache outright. Borrowed and movable media may change on return.
        if (transfer && tymed === TYMED.HGLOBAL && bytes?.at === handle
            && !guest.ptr(medium + M.pUnkForRelease) && !env.globalMemory?.()?.isHandle(handle))
        {
            const file = new GuestStream(guest, adoptedHeap, 0, handle, bytes.size);
            return { file, extent: dibExtent(file), adopted: true };
        }
        const file = allocatePresentation(bytes?.size ?? 0);
        if (!file)
        {
            return null;
        }
        try
        {
            if (bytes?.size)
            {
                guest.copy(file.start, bytes.at, bytes.size);
            }
            return { file, extent: dibExtent(file) };
        }
        catch (e){
            file.dispose();
            throw e;
        }
    };

    /**
     * A packed DIB's size in HIMETRIC: from its resolution, or the screen's
     * 96 DPI when it names none.
     *
     * @param {GuestStream} file
     */
    const dibExtent = file=>{
        if (file.used < BITMAPINFOHEADER_BYTES)
        {
            return { x: 0, y: 0 };
        }
        const at = file.start;
        const width = guest.i32(at + 4);
        const height = Math.abs(guest.i32(at + 8));
        const xpm = guest.i32(at + 24);
        const ypm = guest.i32(at + 28);
        // Without both resolutions the screen's is taken for both, as an
        // integer division of its DPI (ole2.c test_data_cache_dib_contents_stream).
        if (xpm <= 0 || ypm <= 0)
        {
            return { x: Math.trunc(width * HIMETRIC_PER_INCH / SCREEN_DPI),
                y: Math.trunc(height * HIMETRIC_PER_INCH / SCREEN_DPI) };
        }
        // Pels per metre to HIMETRIC: 100 000 hundredths of a millimetre a metre.
        return { x: Math.round(width * 100000 / xpm), y: Math.round(height * 100000 / ypm) };
    };

    /**
     * A presentation stream's bytes, as ole2.c writes one: the format (-1
     * and a predefined one, a length and a registered one's name, or 0),
     * the target device's size, then aspect, lindex, advf, a reserved word,
     * the extent, the data's size and the data.
     *
     * @param {CacheEntry} entry @param {string | null} name
     * @param {number} stream @param {unknown} thread
     */
    const writePresentation = async(entry, name, stream, thread)=>{
        const file = entry.file;
        // A registered name has one byte per character and its NUL. Keep the
        // existing byte encoding, including one byte for a surrogate pair.
        let prefix = entry.format === 0 ? 4 : entry.format < 0xc000 ? 8 : 0;
        if (name !== null)
        {
            prefix = 5;
            for (let i = 0; i < name.length; i++)
            {
                if (/** @type {number} */ (name.codePointAt(i)) > 0xffff)
                {
                    i++;
                }
                prefix++;
            }
        }
        const size = prefix + 32;
        // Don't overwrite a header that an outer Write may still be reading.
        const together = file && file.refs === 1 && file.start - file.base >= size;
        const head = together ? file.start - size : wholeAddress(env.heap.allocate(size));
        if (!head)
        {
            return E_OUTOFMEMORY;
        }
        if (file)
        {
            file.refs++;
        }
        try
        {
            guest.fill(head, 0, size);
            if (name !== null)
            {
                guest.set32(head, prefix - 4);
                let at = head + 4;
                for (const character of name)
                {
                    guest.set8(at++, character.charCodeAt(0));
                }
            }
            else if (prefix === 8)
            {
                guest.set32(head, 0xffffffff);
                guest.set32(head + 4, entry.format);
            }
            const at = head + prefix;
            guest.set32(at, 4);
            guest.set32(at + 4, entry.aspect);
            guest.set32(at + 8, entry.lindex);
            guest.set32(at + 12, entry.advf);
            guest.set32(at + 20, entry.extent.x);
            guest.set32(at + 24, entry.extent.y);
            guest.set32(at + 28, file?.used ?? 0);
            if (together)
            {
                return await util.writeAt(stream, head, size + file.used, thread);
            }
            const hr = await util.writeAt(stream, head, size, thread);
            return hr < 0 || !file?.used ? hr
                : await util.writeAt(stream, file.start, file.used, thread);
        }
        finally
        {
            file?.dispose();
            if (!together)
            {
                env.heap.free(head);
            }
        }
    };

    /** @param {CacheEntry} entry @param {GuestStream | null} file */
    const replaceData = (entry, file)=>{
        entry.file?.dispose();
        entry.file = file;
    };

    /**
     * A presentation stream read back; null when it is not one.
     *
     * @param {import('../common/guest-stream.js').GuestStream} file @param {unknown} thread
     */
    const readPresentation = async(file, thread)=>{
        const base = file.start;
        if (file.used < 4)
        {
            return null;
        }
        const marker = guest.u32(base);
        let at = 4;
        let named = null;
        let format = 0;
        if (marker === 0xffffffff || marker === 0xfffffffe)
        {
            if (file.used < 8)
            {
                return null;
            }
            format = guest.u16(base + at);
            at += 4;
        }
        else if (marker !== 0)
        {
            if (at + marker > file.used)
            {
                return null;
            }
            named = '';
            for (let i = 0; i < marker; i++)
            {
                const code = guest.u8(base + at + i);
                if (!code)
                {
                    break;
                }
                named += String.fromCharCode(code);
            }
            at += marker;
        }
        if (at + 4 > file.used)
        {
            return null;
        }
        const device = guest.u32(base + at);
        at += Math.max(device, 4);
        if (at + 28 > file.used)
        {
            return null;
        }
        const aspect = guest.u32(base + at);
        const lindex = guest.i32(base + at + 4);
        const advf = guest.u32(base + at + 8);
        const x = guest.i32(base + at + 16);
        const y = guest.i32(base + at + 20);
        const size = guest.u32(base + at + 24);
        file.trim(at + 28, size);
        if (named !== null)
        {
            format = await util.registerFormat(named, thread);
        }
        return { format, aspect, lindex, advf, extent: { x, y } };
    };

    /**
     * The medium a presentation of `format` is kept in, for a stream that
     * names a format and no medium.
     *
     * @param {number} format @param {number} aspect
     */
    const tymedFor = (format, aspect)=>{
        if (aspect === DVASPECT_ICON)
        {
            return TYMED.MFPICT;
        }
        return { [CF_METAFILEPICT]: TYMED.MFPICT, [CF_BITMAP]: TYMED.HGLOBAL,
            [CF_DIB]: TYMED.HGLOBAL, [CF_ENHMETAFILE]: TYMED.ENHMF }[format] ?? TYMED.HGLOBAL;
    };

    /**
     * @typedef {Object} CacheState
     * @property {number} outer     The aggregating unknown, or 0.
     * @property {any} object       This cache's own.
     * @property {string} clsid
     * @property {CacheEntry[]} entries
     * @property {number} next      The next connection.
     * @property {number} storage   Held after InitNew or Load, until HandsOffStorage.
     * @property {boolean} dirty
     * @property {{ aspects: number, advf: number, sink: number }} view
     * @property {number} running   The running object's IDataObject, held, or 0.
     * @property {number} sinkPointer  The cache's IAdviseSink, made when it runs.
     * @property {boolean} closed
     * @property {boolean} loadedFromStorage
     */

    /**
     * Tells the view sink the aspect changed, if it watches it.
     *
     * @param {CacheState} state @param {number} aspect @param {unknown} thread
     */
    const viewChanged = async(state, aspect, thread)=>{
        if (state.view.sink !== 0 && (state.view.aspects & aspect) !== 0)
        {
            await env.callMethod(state.view.sink, SLOT.ON_VIEW_CHANGE, [aspect, -1], thread);
        }
    };

    /**
     * The entry a FORMATETC names: its format (any format for the icon),
     * its aspect and its lindex.
     *
     * @param {CacheState} state @param {number} format @param {number} aspect
     * @param {number} lindex
     */
    const findEntry = (state, format, aspect, lindex)=>{
        const wanted = format === CF_BITMAP ? CF_DIB
            : aspect === DVASPECT_ICON && format === 0 ? CF_METAFILEPICT : format;
        return state.entries.find(entry=>entry.aspect === aspect && entry.lindex === lindex
            && entry.format === wanted);
    };

    /**
     * Transfer the stream to the entry after validating its header. A
     * malformed stream or failed callback holds no placement.
     * @param {CacheState} state @param {number} stream @param {unknown} thread
     * @param {number} index @param {CacheEntry} [entry]
     */
    const loadEntry = async(state, stream, thread, index, entry)=>{
        try
        {
            const { file, hr } = await util.readStream(stream, thread);
            try
            {
                if (hr < 0 || state.closed
                    || (entry && (entry.file || !state.entries.includes(entry))))
                {
                    return;
                }
                if (entry && index === Number.MAX_SAFE_INTEGER)
                {
                    replaceData(entry, null);
                    fromContents(state, entry, file);
                }
                else
                {
                    const image = await readPresentation(file, thread);
                    if (!image || state.closed
                        || (entry && (entry.file || !state.entries.includes(entry))))
                    {
                        return;
                    }
                    entry ??= addEntry(state, image.format, image.aspect, image.lindex,
                        tymedFor(image.format, image.aspect), image.advf);
                    replaceData(entry, null);
                    entry.extent = image.extent;
                    entry.stream = index;
                }
                entry.file = file;
            }
            finally
            {
                if (entry?.file !== file)
                {
                    file.dispose();
                }
            }
        }
        finally
        {
            await release(stream, thread);
        }
    };

    /**
     * An entry's data, read again from the storage if it was dropped and
     * the storage is still held.
     *
     * @param {CacheState} state @param {CacheEntry} entry @param {unknown} thread
     */
    const ensureData = async(state, entry, thread)=>{
        if (entry.file || entry.stream < 0 || state.storage === 0)
        {
            return Boolean(entry.file);
        }
        const name = entry.stream === Number.MAX_SAFE_INTEGER ? CONTENTS
            : presentationName(entry.stream);
        const opened = await util.openStream(state.storage, name, STGM_READ_EXCLUSIVE, false,
            thread);
        if (opened.hr < 0)
        {
            return null;
        }
        await loadEntry(state, opened.stream, thread, entry.stream, entry);
        return Boolean(entry.file);
    };

    /** @param {number} index */
    const presentationName = index=>`${PRESENTATION_PREFIX}${String(index).padStart(3, '0')}`;

    /**
     * A static picture's CONTENTS: a packed DIB behind its file header, or
     * a metafile's or enhanced metafile's bits.
     *
     * @param {CacheState} state @param {CacheEntry} entry
     * @param {import('../common/guest-stream.js').GuestStream} file
     */
    const fromContents = (state, entry, file)=>{
        const at = file.start;
        if (state.clsid === CLSID_PICTURE_DIB)
        {
            if (file.used > BITMAP_FILE_HEADER && guest.u16(at) === 0x4d42)
            {
                file.trim(BITMAP_FILE_HEADER);
            }
            entry.extent = dibExtent(file);
            return;
        }
        if (state.clsid === CLSID_PICTURE_ENHMETAFILE && file.used >= 4)
        {
            // The size of its header, a copy of the header, then the metafile.
            const headerSize = guest.u32(at);
            file.trim(4 + headerSize);
            return;
        }
        if (state.clsid === CLSID_PICTURE_METAFILE && file.used >= PLACEABLE_HEADER
            && guest.u32(at) === PLACEABLE_KEY)
        {
            const units = guest.u16(at + 14) || 1;
            entry.extent = { x: Math.round((guest.i16(at + 10) - guest.i16(at + 6))
                * HIMETRIC_PER_INCH / units), y: Math.round((guest.i16(at + 12)
                - guest.i16(at + 8)) * HIMETRIC_PER_INCH / units) };
            file.trim(PLACEABLE_HEADER);
        }
    };

    /**
     * Gives the running object an advise for an entry, as the cache keeps
     * every entry current while it runs.
     *
     * @param {CacheState} state @param {CacheEntry} entry @param {unknown} thread
     */
    const adviseRunning = async(state, entry, thread)=>{
        if (state.running === 0)
        {
            return;
        }
        const sink = sinkFor(state);
        await util.withScratch(F.SIZE + 4, async block=>{
            putFormat(block, entry);
            guest.set32(block + F.SIZE, 0);
            const hr = (await env.callMethod(state.running, SLOT.DADVISE,
                [block, entry.advf, sink, block + F.SIZE], thread)) | 0;
            entry.sink = hr < 0 ? 0 : guest.u32(block + F.SIZE) || -1;
            return hr;
        });
    };

    /**
     * Takes back the running object's advise for an entry.
     *
     * @param {CacheState} state @param {CacheEntry} entry @param {unknown} thread
     */
    const unadviseRunning = async(state, entry, thread)=>{
        if (state.running !== 0 && entry.sink !== 0)
        {
            await env.callMethod(state.running, SLOT.DUNADVISE, [entry.sink >>> 0], thread);
        }
        entry.sink = 0;
    };

    /**
     * The cache's own IAdviseSink, which the running object tells of new
     * data: what it is given becomes the entry's.
     *
     * @param {CacheState} state
     */
    const sinkFor = state=>{
        if (state.sinkPointer !== 0)
        {
            return state.sinkPointer;
        }
        const unsupported = (/** @type {string} */ sig)=>
            ({ sig, name: partsOf(sig).name, invoke: ()=>S_OK });
        const object = env.makeObject(CLSID_CACHE_SINK, {
            owned: true,
            interfaces: [{ id: IID_IADVISESINK, methods: [
                { sig: 'VOID OnDataChange(FORMATETC *pFormatetc, STGMEDIUM *pStgmed)',
                    name: 'OnDataChange', invoke: async(_self, [format, medium])=>{
                        const thread = env.callerThread();
                        const entry = format === 0 ? undefined : entryAt(state, format);
                        if (entry && medium !== 0)
                        {
                            const read = await bytesOf(entry, medium, thread);
                            if (read && (state.closed || !state.entries.includes(entry)))
                            {
                                read.file.dispose();
                                return S_OK;
                            }
                            if (read)
                            {
                                replaceData(entry, read.file);
                                entry.extent = read.extent;
                                entry.dirty = true;
                                state.dirty = true;
                                await viewChanged(state, entry.aspect, thread);
                            }
                        }
                        return S_OK;
                    } },
                unsupported('VOID OnViewChange(DWORD dwAspect, LONG lindex)'),
                unsupported('VOID OnRename(IMoniker *pmk)'),
                unsupported('VOID OnSave(void)'),
                unsupported('VOID OnClose(void)'),
            ] }],
        });
        state.sinkPointer = object ? env.publish(object, IID_IADVISESINK) : 0;
        return state.sinkPointer;
    };

    /**
     * The running object let go of, with every advise it was given.
     *
     * @param {CacheState} state @param {unknown} thread
     */
    const stopRunning = async(state, thread)=>{
        if (state.running === 0)
        {
            return;
        }
        for (const entry of state.entries)
        {
            await unadviseRunning(state, entry, thread);
        }
        const running = state.running;
        state.running = 0;
        await release(running, thread);
    };

    /**
     * Writes a medium for an entry into the program's STGMEDIUM.
     *
     * @param {CacheEntry} entry @param {number} medium @param {unknown} thread
     */
    const answerMedium = async(entry, medium, thread)=>{
        const handle = await handleOf(entry, thread);
        if (handle === 0)
        {
            return entry.tymed === TYMED.GDI ? OLE_E_BLANK : E_OUTOFMEMORY;
        }
        putMedium(medium, entry.tymed, handle);
        return S_OK;
    };

    /**
     * Adds an entry, or finds the one there is.
     *
     * @param {CacheState} state @param {number} format @param {number} aspect
     * @param {number} lindex @param {number} tymed @param {number} advf
     */
    const addEntry = (state, format, aspect, lindex, tymed, advf)=>{
        /** @type {CacheEntry} */
        const entry = { id: state.next++,
            format: aspect === DVASPECT_ICON ? CF_METAFILEPICT : format,
            aspect, lindex, tymed, advf, file: null, extent: { x: 0, y: 0 }, stream: -1, sink: 0,
            dirty: false };
        state.entries.push(entry);
        return entry;
    };

    /** @param {any} object @returns {CacheState} */
    const stateOf = object=>object.state;

    /** @type {import('./objects.js').ComMethod[]} */
    const OLE_CACHE_METHODS = [
        { sig: 'HRESULT Cache(FORMATETC *pformatetc, DWORD advf, DWORD *pdwConnection)',
            name: 'Cache', invoke: async(object, [format, advf, out])=>{
                const state = stateOf(object);
                if (format === 0 || out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, 0);
                const { format: cf, aspect, lindex, tymed } = util.readFormat(format);
                if (lindex !== -1)
                {
                    return DV_E_LINDEX;
                }
                const accepted = acceptance(cf, aspect, tymed, staticFormat(state.clsid));
                if (accepted.hr < 0)
                {
                    return accepted.hr;
                }
                const existing = findEntry(state, accepted.format, aspect, lindex);
                if (existing)
                {
                    guest.set32(out, existing.id);
                    return CACHE_S_SAMECACHE;
                }
                const entry = addEntry(state, accepted.format, aspect, lindex, accepted.tymed,
                    advf >>> 0);
                guest.set32(out, entry.id);
                await adviseRunning(state, entry, env.callerThread());
                return accepted.hr;
            } },
        { sig: 'HRESULT Uncache(DWORD dwConnection)',
            name: 'Uncache', invoke: async(object, [connection])=>{
                const state = stateOf(object);
                const at = state.entries.findIndex(entry=>entry.id === (connection >>> 0));
                if (at < 0)
                {
                    return OLE_E_NOCONNECTION;
                }
                const [entry] = state.entries.splice(at, 1);
                replaceData(entry, null);
                await unadviseRunning(state, entry, env.callerThread());
                state.dirty = true;
                return S_OK;
            } },
        { sig: 'HRESULT EnumCache(IEnumSTATDATA **ppenumSTATDATA)',
            name: 'EnumCache', invoke: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                // A DIB is offered as a bitmap too, under the same connection.
                const items = stateOf(object).entries.flatMap(entry=>(entry.format === CF_DIB
                    ? [entry, { ...entry, format: CF_BITMAP, tymed: TYMED.GDI }] : [entry]));
                return publishEnumerator(env, { clsid: CLSID_CACHE_ENUMERATOR,
                    iid: IID_IENUMSTATDATA,
                    size: D.SIZE }, {
                    items,
                    write: (at, entry)=>{
                        putFormat(at + D.formatetc, entry);
                        guest.set32(at + D.advf, entry.advf);
                        guest.setPtr(at + D.pAdvSink, 0);
                        guest.set32(at + D.dwConnection, entry.id);
                        return true;
                    },
                }, out);
            } },
        { sig: 'HRESULT InitCache(IDataObject *pDataObject)',
            name: 'InitCache', invoke: async(object, [data])=>{
                const state = stateOf(object);
                if (data === 0)
                {
                    return E_INVALIDARG;
                }
                return updateFrom(state, data, UPDFCACHE_NORMALCACHE | UPDFCACHE_IFBLANK,
                    env.callerThread());
            } },
        { sig: 'HRESULT SetData(FORMATETC *pformatetc, STGMEDIUM *pmedium, BOOL fRelease)',
            name: 'SetData', invoke: async(object, [format, medium, takeIt])=>{
                const state = stateOf(object);
                if (format === 0 || medium === 0)
                {
                    return E_INVALIDARG;
                }
                const thread = env.callerThread();
                const entry = entryAt(state, format);
                if (!entry)
                {
                    return OLE_E_BLANK;
                }
                const read = await bytesOf(entry, medium, thread, Boolean(takeIt));
                if (!read)
                {
                    return DV_E_TYMED;
                }
                if (state.closed || !state.entries.includes(entry))
                {
                // A failed SetData leaves ownership with its caller.
                    if (!('adopted' in read))
                    {
                        read.file.dispose();
                    }
                    return OLE_E_BLANK;
                }
                replaceData(entry, read.file);
                entry.extent = read.extent;
                entry.dirty = true;
                state.dirty = true;
                if (takeIt && !('adopted' in read))
                {
                    await env.releaseMedium(medium, thread);
                }
                await viewChanged(state, entry.aspect, thread);
                return S_OK;
            } },
        // IOleCache2
        { sig: 'HRESULT UpdateCache(LPDATAOBJECT pDataObject, DWORD grfUpdf, LPVOID pReserved)',
            name: 'UpdateCache', invoke: async(object, [data, flags])=>{
                const state = stateOf(object);
                if (data === 0)
                {
                    return E_INVALIDARG;
                }
                return updateFrom(state, data, flags >>> 0, env.callerThread());
            } },
        { sig: 'HRESULT DiscardCache(DWORD dwDiscardOptions)',
            name: 'DiscardCache', invoke: async(object, [options])=>{
                const state = stateOf(object);
                const thread = env.callerThread();
                if ((options >>> 0) === DISCARDCACHE_SAVEIFDIRTY && state.dirty
                    && state.storage !== 0)
                {
                    const hr = await save(state, state.storage, thread);
                    if (hr < 0)
                    {
                        return hr;
                    }
                }
                for (const entry of state.entries)
                {
                // What the storage holds can be read again while it is held.
                    replaceData(entry, null);
                }
                return S_OK;
            } },
    ];

    /**
     * IOleCache2::UpdateCache's work, which InitCache shares: each entry the
     * flags name taken from the data object, CACHE_E_NOCACHE_UPDATED when
     * none was.
     *
     * @param {CacheState} state @param {number} data @param {number} flags @param {unknown} thread
     */
    const updateFrom = async(state, data, flags, thread)=>{
        let updated = 0;
        let tried = 0;
        for (const entry of state.entries)
        {
            if ((flags & (UPDFCACHE_ONLYIFBLANK | UPDFCACHE_IFBLANK)) !== 0
                && entry.file)
            {
                if ((flags & UPDFCACHE_ONLYIFBLANK) !== 0)
                {
                    continue;
                }
            }
            const wants = (entry.advf & ADVF_NODATA) !== 0 ? (flags & UPDFCACHE_NODATACACHE) !== 0
                : (flags & (UPDFCACHE_NORMALCACHE | UPDFCACHE_ONSAVECACHE | UPDFCACHE_ONSTOPCACHE
                    | UPDFCACHE_IFBLANK)) !== 0 || flags === 0;
            if (!wants)
            {
                continue;
            }
            tried++;
            const hr = await util.withScratch(F.SIZE + M.SIZE, async block=>{
                const medium = block + F.SIZE;
                putFormat(block, entry);
                guest.fill(medium, 0, M.SIZE);
                const got = (await env.callMethod(data, SLOT.GET_DATA, [block, medium],
                    thread)) | 0;
                if (got !== S_OK)
                {
                    return got;
                }
                const read = await bytesOf(entry, medium, thread, true);
                if (!read || !('adopted' in read))
                {
                    try
                    {
                        await env.releaseMedium(medium, thread);
                    }
                    catch (e){
                        read?.file.dispose();
                        throw e;
                    }
                }
                if (!read)
                {
                    return DV_E_FORMATETC;
                }
                if (state.closed || !state.entries.includes(entry))
                {
                    // GetData handed us ownership even if the entry went away.
                    read.file.dispose();
                    return OLE_E_BLANK;
                }
                replaceData(entry, read.file);
                entry.extent = read.extent;
                entry.dirty = true;
                return S_OK;
            }) ?? E_OUTOFMEMORY;
            if (hr === S_OK)
            {
                updated++;
                state.dirty = true;
            }
        }
        return updated > 0 || tried === 0 && state.entries.length === 0 ? (updated > 0 ? S_OK
            : CACHE_E_NOCACHE_UPDATED) : CACHE_E_NOCACHE_UPDATED;
    };

    /** @type {import('./objects.js').ComMethod[]} */
    const CACHE_CONTROL_METHODS = [
        { sig: 'HRESULT OnRun(IDataObject *pDataObject)',
            name: 'OnRun', invoke: async(object, [data])=>{
                const state = stateOf(object);
                if (data === 0)
                {
                    return E_INVALIDARG;
                }
                if (state.running !== 0)
                {
                    return S_OK;
                }
                const thread = env.callerThread();
                await env.callMethod(data, SLOT.ADD_REF, [], thread);
                state.running = data;
                for (const entry of state.entries)
                {
                    await adviseRunning(state, entry, thread);
                }
                return S_OK;
            } },
        { sig: 'HRESULT OnStop(void)',
            name: 'OnStop', invoke: async object=>{
                await stopRunning(stateOf(object), env.callerThread());
                return S_OK;
            } },
    ];

    /** @type {import('./objects.js').ComMethod[]} */
    const DATA_OBJECT_METHODS = [
        { sig: 'HRESULT GetData(FORMATETC *pformatetcIn, STGMEDIUM *pmedium)',
            name: 'GetData', invoke: async(object, [format, medium])=>{
                const state = stateOf(object);
                if (format === 0 || medium === 0)
                {
                    return E_INVALIDARG;
                }
                const thread = env.callerThread();
                const entry = entryAt(state, format);
                if (!entry || !(await ensureData(state, entry, thread)))
                {
                    return OLE_E_BLANK;
                }
                if (entry.format === CF_DIB && util.readFormat(format).format === CF_BITMAP)
                {
                    const bitmap = await bitmapOf(/** @type {GuestStream} */ (entry.file), thread);
                    if (bitmap === 0)
                    {
                        return E_OUTOFMEMORY;
                    }
                    putMedium(medium, TYMED.GDI, bitmap);
                    return S_OK;
                }
                return answerMedium(entry, medium, thread);
            } },
        { sig: 'HRESULT GetDataHere(FORMATETC *pformatetc, STGMEDIUM *pmedium)',
            name: 'GetDataHere', invoke: ()=>E_NOTIMPL },
        { sig: 'HRESULT QueryGetData(FORMATETC *pformatetc)',
            name: 'QueryGetData', invoke: async(object, [format])=>{
                const state = stateOf(object);
                if (format === 0)
                {
                    return E_INVALIDARG;
                }
                const entry = entryAt(state, format);
                return entry && await ensureData(state, entry, env.callerThread()) ? S_OK : S_FALSE;
            } },
        { sig: 'HRESULT GetCanonicalFormatEtc(FORMATETC *pformatectIn, FORMATETC *pformatetcOut)',
            name: 'GetCanonicalFormatEtc', invoke: ()=>E_NOTIMPL },
        { sig: 'HRESULT SetData(FORMATETC *pformatetc, STGMEDIUM *pmedium, BOOL fRelease)',
            name: 'SetData', invoke: (object, args)=>
                OLE_CACHE_METHODS[4].invoke?.(object, args) ?? E_NOTIMPL },
        { sig: 'HRESULT EnumFormatEtc(DWORD dwDirection, IEnumFORMATETC **ppenumFormatEtc)',
            name: 'EnumFormatEtc', invoke: ()=>E_NOTIMPL },
        { sig: 'HRESULT DAdvise(FORMATETC *pformatetc, DWORD advf, IAdviseSink *pAdvSink, DWORD '
                + '*pdwConnection)',
        name: 'DAdvise', invoke: ()=>OLE_E_ADVISENOTSUPPORTED },
        { sig: 'HRESULT DUnadvise(DWORD dwConnection)',
            name: 'DUnadvise', invoke: ()=>OLE_E_NOCONNECTION },
        { sig: 'HRESULT EnumDAdvise(IEnumSTATDATA **ppenumAdvise)',
            name: 'EnumDAdvise', invoke: ()=>OLE_E_ADVISENOTSUPPORTED },
    ];

    /**
     * IViewObject::Draw: the entry of the aspect drawn into the bounds, the
     * program's continue callback asked first.
     *
     * @param {any} object @param {number[]} args
     */
    const draw = async(object, [aspect, lindex, , , , dc, bounds, , proceed, argument])=>{
        const state = stateOf(object);
        const thread = env.callerThread();
        const entry = state.entries.find(candidate=>candidate.aspect === (aspect >>> 0)
            && (candidate.lindex === (lindex | 0) || (lindex | 0) === -1)
            && candidate.tymed !== TYMED.HGLOBAL || candidate.aspect === (aspect >>> 0)
            && candidate.format === CF_DIB);
        if (!entry || !(await ensureData(state, entry, thread)))
        {
            return OLE_E_BLANK;
        }
        if (bounds === 0)
        {
            return E_INVALIDARG;
        }
        if (proceed !== 0 && context.callFunction)
        {
            const goOn = await context.callFunction(proceed, [argument], thread);
            if (goOn === 0)
            {
                return E_ABORT;
            }
        }
        const left = guest.i32(bounds);
        const top = guest.i32(bounds + 4);
        const right = guest.i32(bounds + 8);
        const bottom = guest.i32(bounds + 12);
        const file = entry.file;
        if (!file)
        {
            return OLE_E_BLANK;
        }
        file.refs++;
        try
        {
            if (entry.tymed === TYMED.MFPICT)
            {
                const metafile = await metafileOf(file, thread, false);
                if (!metafile)
                {
                    return OLE_E_BLANK;
                }
                const saved = await gdi(thread, 'GDI32.dll', 'SaveDC', [dc]);
                await gdi(thread, 'GDI32.dll', 'SetMapMode', [dc, MM_ANISOTROPIC]);
                await gdi(thread, 'GDI32.dll', 'SetWindowOrgEx', [dc, 0, 0, 0]);
                await gdi(thread, 'GDI32.dll', 'SetWindowExtEx',
                    [dc, entry.extent.x || 1, entry.extent.y || 1, 0]);
                await gdi(thread, 'GDI32.dll', 'SetViewportOrgEx', [dc, left, top, 0]);
                await gdi(thread, 'GDI32.dll', 'SetViewportExtEx',
                    [dc, right - left, bottom - top, 0]);
                const played = await gdi(thread, 'GDI32.dll', 'PlayMetaFile', [dc, metafile]);
                await gdi(thread, 'GDI32.dll', 'RestoreDC', [dc, saved]);
                await gdi(thread, 'GDI32.dll', 'DeleteMetaFile', [metafile]);
                return played ? S_OK : E_UNEXPECTED;
            }
            if (entry.tymed === TYMED.ENHMF)
            {
                const metafile = await handleOf(entry, thread);
                if (!metafile)
                {
                    return OLE_E_BLANK;
                }
                const played = await gdi(thread, 'GDI32.dll', 'PlayEnhMetaFile',
                    [dc, metafile, wholeAddress(bounds)]);
                await gdi(thread, 'GDI32.dll', 'DeleteEnhMetaFile', [metafile]);
                return played ? S_OK : E_UNEXPECTED;
            }
            if (entry.format === CF_DIB || entry.format === CF_BITMAP)
            {
                const info = file.start;
                const headerSize = file.used < BITMAPINFOHEADER_BYTES ? 0 : guest.u32(info);
                if (![12, BITMAPINFOHEADER_BYTES, 108, 124].includes(headerSize))
                {
                    return E_FAIL;
                }
                const bits = guest.u16(info + 14);
                const used = guest.u32(info + 32);
                const colours = used || (bits <= 8 ? 1 << bits : 0);
                const width = guest.i32(info + 4);
                const height = Math.abs(guest.i32(info + 8));
                await gdi(thread, 'GDI32.dll', 'StretchDIBits', [dc, left, top, right - left,
                    bottom - top, 0, 0, width, height, info + headerSize + colours * 4, info,
                    DIB_RGB_COLORS, SRCCOPY]);
                return S_OK;
            }
            return OLE_E_BLANK;
        }
        finally
        {
            file.dispose();
        }
    };

    /** @type {import('./objects.js').ComMethod[]} */
    const VIEW_OBJECT_METHODS = [
        { sig: 'HRESULT Draw(DWORD dwDrawAspect, LONG lindex, void *pvAspect, DVTARGETDEVICE '
                + '*ptd, HDC hdcTargetDev, HDC hdcDraw, LPCRECTL lprcBounds, LPCRECTL '
                + 'lprcWBounds, LPVOID pfnContinue, ULONG_PTR dwContinue)',
        name: 'Draw', invoke: draw },
        { sig: 'HRESULT GetColorSet(DWORD dwDrawAspect, LONG lindex, void *pvAspect, '
                + 'DVTARGETDEVICE *ptd, HDC hicTargetDev, LOGPALETTE **ppColorSet)',
        name: 'GetColorSet', invoke: ()=>E_NOTIMPL },
        { sig: 'HRESULT Freeze(DWORD dwDrawAspect, LONG lindex, void *pvAspect, DWORD '
                + '*pdwFreeze)',
        name: 'Freeze', invoke: (object, [aspect, , , out])=>{
            const state = stateOf(object);
            if (out !== 0)
            {
                guest.set32(out, 0);
            }
            return state.entries.some(entry=>entry.aspect === (aspect >>> 0)) ? S_OK : OLE_E_BLANK;
        } },
        { sig: 'HRESULT Unfreeze(DWORD dwFreeze)',
            name: 'Unfreeze', invoke: ()=>S_OK },
        { sig: 'HRESULT SetAdvise(DWORD aspects, DWORD advf, IAdviseSink *pAdvSink)',
            name: 'SetAdvise', invoke: async(object, [aspects, advf, sink])=>{
                const state = stateOf(object);
                const thread = env.callerThread();
                const previous = state.view.sink;
                if (sink !== 0)
                {
                    await env.callMethod(sink, SLOT.ADD_REF, [], thread);
                }
                state.view = { aspects: aspects >>> 0, advf: advf >>> 0, sink: sink };
                if (previous !== 0)
                {
                    await release(previous, thread);
                }
                if (sink !== 0 && (advf & ADVF_PRIMEFIRST) !== 0)
                {
                    await env.callMethod(sink, SLOT.ON_VIEW_CHANGE, [aspects >>> 0, -1],
                        thread);
                }
                return S_OK;
            } },
        { sig: 'HRESULT GetAdvise(DWORD *pAspects, DWORD *pAdvf, IAdviseSink **ppAdvSink)',
            name: 'GetAdvise', invoke: async(object, [aspects, advf, sink])=>{
                const state = stateOf(object);
                if (aspects !== 0)
                {
                    guest.set32(aspects, state.view.aspects);
                }
                if (advf !== 0)
                {
                    guest.set32(advf, state.view.advf);
                }
                if (sink !== 0)
                {
                    guest.setPtr(sink, state.view.sink);
                    if (state.view.sink !== 0)
                    {
                        await env.callMethod(state.view.sink, SLOT.ADD_REF, [], env.callerThread());
                    }
                }
                return S_OK;
            } },
        // IViewObject2
        { sig: 'HRESULT GetExtent(DWORD dwDrawAspect, LONG lindex, DVTARGETDEVICE *ptd, LPSIZEL '
                + 'lpsizel)',
        name: 'GetExtent', invoke: async(object, [aspect, lindex, , out])=>{
            const state = stateOf(object);
            if (out === 0)
            {
                return E_INVALIDARG;
            }
            const entry = state.entries.find(candidate=>candidate.aspect === (aspect >>> 0)
                && ((lindex | 0) === -1 || candidate.lindex === (lindex | 0)));
            if (!entry || !(await ensureData(state, entry, env.callerThread())))
            {
                return OLE_E_BLANK;
            }
            guest.set32s(out, [entry.extent.x, entry.extent.y]);
            return S_OK;
        } },
    ];

    /**
     * Writes every entry with data to the storage, numbered in order; a
     * static picture's one entry goes to CONTENTS instead.
     *
     * @param {CacheState} state @param {number} storage @param {unknown} thread
     */
    const save = async(state, storage, thread)=>{
        let index = 0;
        for (const entry of state.entries)
        {
            await ensureData(state, entry, thread);
        }
        for (const entry of state.entries)
        {
            const format = entry.format >= 0xc000
                ? await util.formatName(entry.format, thread) : null;
            const name = presentationName(index);
            const opened = await util.openStream(storage, name, STGM_CREATE_READWRITE_EXCLUSIVE,
                true, thread);
            if (opened.hr < 0)
            {
                return opened.hr;
            }
            try
            {
                // OpenStream may have called back into the cache.
                const hr = await writePresentation(entry, format, opened.stream, thread);
                if (hr < 0)
                {
                    return hr;
                }
            }
            finally
            {
                await release(opened.stream, thread);
            }
            entry.stream = index;
            entry.dirty = false;
            index++;
        }
        return S_OK;
    };

    /**
     * Reads the storage's presentations: its CONTENTS for a static picture,
     * then every numbered stream until one is missing.
     *
     * @param {CacheState} state @param {number} storage @param {unknown} thread
     */
    const load = async(state, storage, thread)=>{
        const stat = await util.storageClass(storage, thread);
        state.clsid = stat.hr < 0 ? GUID_NULL : stat.clsid;
        const picture = { [CLSID_PICTURE_DIB]: [CF_DIB, TYMED.HGLOBAL],
            [CLSID_PICTURE_METAFILE]: [CF_METAFILEPICT, TYMED.MFPICT],
            [CLSID_PICTURE_ENHMETAFILE]: [CF_ENHMETAFILE, TYMED.ENHMF] }[state.clsid];
        if (picture)
        {
            const opened = await util.openStream(storage, CONTENTS, STGM_READ_EXCLUSIVE, false,
                thread);
            if (opened.hr >= 0)
            {
                const old = state.entries.find(entry=>entry.id === 1);
                if (old)
                {
                    replaceData(old, null);
                }
                // The class's own entry is connection 1, whatever the cache
                // was made for.
                state.entries = state.entries.filter(entry=>entry.id !== 1);
                /** @type {CacheEntry} */
                const entry = { id: 1, format: picture[0], aspect: DVASPECT_CONTENT, lindex: -1,
                    tymed: picture[1], advf: 0, file: null, extent: { x: 0, y: 0 },
                    stream: Number.MAX_SAFE_INTEGER, sink: 0, dirty: false };
                state.entries.unshift(entry);
                await loadEntry(state, opened.stream, thread, entry.stream, entry);
            }
        }
        for (let index = 0; index < MAX_PRESENTATIONS; index++)
        {
            const opened = await util.openStream(storage, presentationName(index),
                STGM_READ_EXCLUSIVE, false, thread);
            if (opened.hr < 0)
            {
                if (opened.hr !== STG_E_FILENOTFOUND)
                {
                    return opened.hr;
                }
                break;
            }
            await loadEntry(state, opened.stream, thread, index);
        }
        return S_OK;
    };

    /**
     * Holds a storage in place of the one held.
     *
     * @param {CacheState} state @param {number} storage @param {unknown} thread
     */
    const holdStorage = async(state, storage, thread)=>{
        if (storage !== 0)
        {
            await env.callMethod(storage, SLOT.ADD_REF, [], thread);
        }
        const previous = state.storage;
        state.storage = storage;
        if (previous !== 0)
        {
            await release(previous, thread);
        }
    };

    /** @type {import('./objects.js').ComMethod[]} */
    const PERSIST_STORAGE_METHODS = [
        { sig: 'HRESULT GetClassID(CLSID *pClassID)',
            name: 'GetClassID', invoke: (object, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                guest.setGuid(out, stateOf(object).clsid);
                return S_OK;
            } },
        { sig: 'HRESULT IsDirty(void)',
            name: 'IsDirty', invoke: object=>(stateOf(object).dirty ? S_OK : S_FALSE) },
        { sig: 'HRESULT InitNew(IStorage *pStg)',
            name: 'InitNew', invoke: async(object, [storage])=>{
                const state = stateOf(object);
                if (storage === 0)
                {
                    return E_POINTER;
                }
                await holdStorage(state, storage, env.callerThread());
                state.dirty = true;
                return S_OK;
            } },
        { sig: 'HRESULT Load(IStorage *pStg)',
            name: 'Load', invoke: async(object, [storage])=>{
                const state = stateOf(object);
                if (storage === 0)
                {
                    return E_POINTER;
                }
                const thread = env.callerThread();
                const hr = await load(state, storage, thread);
                if (hr < 0)
                {
                    return hr;
                }
                await holdStorage(state, storage, thread);
                state.dirty = false;
                return S_OK;
            } },
        { sig: 'HRESULT Save(IStorage *pStgSave, BOOL fSameAsLoad)',
            name: 'Save', invoke: async(object, [storage])=>{
                const state = stateOf(object);
                if (storage === 0)
                {
                    return E_POINTER;
                }
                return save(state, storage, env.callerThread());
            } },
        { sig: 'HRESULT SaveCompleted(IStorage *pStgNew)',
            name: 'SaveCompleted', invoke: async(object, [storage])=>{
                const state = stateOf(object);
                if (storage !== 0)
                {
                    await holdStorage(state, storage, env.callerThread());
                }
                state.dirty = false;
                return S_OK;
            } },
        { sig: 'HRESULT HandsOffStorage(void)',
            name: 'HandsOffStorage', invoke: async object=>{
                const state = stateOf(object);
                const thread = env.callerThread();
                // What was read stays; nothing more is read.
                for (const entry of state.entries)
                {
                    if (!entry.file)
                    {
                        await ensureData(state, entry, thread);
                    }
                    entry.stream = -1;
                }
                await holdStorage(state, 0, thread);
                return S_OK;
            } },
    ];

    /** The interfaces of the cache itself, which the default handler has too and sends on. */
    const CACHE_INTERFACES = Object.entries({
        [IID_IOLECACHE]: OLE_CACHE_METHODS.slice(0, 5),
        [IID_IVIEWOBJECT]: VIEW_OBJECT_METHODS.slice(0, 6),
        [IID_IOLECACHE2]: OLE_CACHE_METHODS,
        [IID_IOLECACHECONTROL]: CACHE_CONTROL_METHODS,
        [IID_IVIEWOBJECT2]: VIEW_OBJECT_METHODS,
    }).map(([id, methods])=>({ id, methods }));

    return {
        interfaces: CACHE_INTERFACES,

        /**
         * A data cache, its one count the caller's: the inner IUnknown when
         * aggregated, which the outer object holds.
         *
         * @param {number} outer @param {string} clsid
         * @param {{ picture?: CacheEntry }} [created] Borrowed while the handler lives.
         */
        create(outer, clsid, created){
            /** @type {CacheState} */
            // Connection 1 is a static picture class's own entry, made
            // with the cache; what is cached after starts at 2.
            const state = { outer, object: null, clsid, entries: [], next: 2, storage: 0,
                dirty: false, view: { aspects: 0, advf: 0, sink: 0 }, running: 0, sinkPointer: 0,
                loadedFromStorage: false, closed: false };
            const object = env.makeObject(CLSID_DATA_CACHE, {
                state,
                interfaces: [
                    ...CACHE_INTERFACES,
                    { id: IID_IDATAOBJECT, methods: DATA_OBJECT_METHODS },
                    { id: IID_IPERSISTSTORAGE, methods: PERSIST_STORAGE_METHODS },
                ],
                lastRelease: async()=>{
                    state.closed = true;
                    for (const entry of state.entries)
                    {
                        replaceData(entry, null);
                    }
                    const thread = env.callerThread();
                    await stopRunning(state, thread);
                    await holdStorage(state, 0, thread);
                    if (state.view.sink !== 0)
                    {
                        const sink = state.view.sink;
                        state.view.sink = 0;
                        await release(sink, thread);
                    }
                },
            });
            state.object = object;
            const only = staticFormat(clsid);
            if (only !== null)
            {
                state.entries.push({ id: 1, format: only, aspect: DVASPECT_CONTENT, lindex: -1,
                    tymed: { [CF_DIB]: TYMED.HGLOBAL, [CF_METAFILEPICT]: TYMED.MFPICT,
                        [CF_ENHMETAFILE]: TYMED.ENHMF }[only] ?? TYMED.HGLOBAL, advf: 0, file: null,
                    extent: { x: 0, y: 0 }, stream: -1, sink: 0, dirty: false });
            }
            if (object && created)
            {
                created.picture = state.entries[0];
            }
            if (object && outer === 0)
            {
                // Not aggregated, the cache is one pointer for IUnknown,
                // IOleCache and IOleCache2 (ole2.c test_data_cache).
                const own = object.interfaceFor.bind(object);
                /** @type {any} */
                let shared = null;
                object.interfaceFor = (/** @type {string} */ id)=>{
                    if (!SHARED.has(id.toUpperCase()))
                    {
                        return own(id);
                    }
                    const found = own(IID_IOLECACHE2);
                    // One record, so one pointer, whichever of the three is asked.
                    shared ??= found ? Object.freeze({ ...found, sharedWith: IID_IOLECACHE2 })
                        : null;
                    return found ? shared : null;
                };
            }
            return object;
        },

        /** The interface a cache is handed out as, for `iid`: one of the three is the second. */
        /** @param {any} object @param {string} iid */
        primary: (object, iid)=>(object.state.outer === 0 && SHARED.has(iid.toUpperCase())
            ? IID_IOLECACHE2 : iid),
        IID_IUNKNOWN,
    };
}
