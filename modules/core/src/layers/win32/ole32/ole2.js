/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The OLE 2 helpers a container calls around an embedded object: running
 * it, drawing it, saving and loading it, the registry's word on its class,
 * the format and user type its storage carries, the accelerators of an
 * in-place frame -- and the creation calls, which make an object only where
 * its class has a server in this process.
 *
 * Almost everything here is a sequence of calls on the object's own
 * interfaces, made in the order Windows makes them (as ole32's conformance
 * tests record it), because a server's implementation is the program's and
 * the order is what it sees. Where a call needs a server that is not here --
 * a class registered only as a local server, an object embedded from another
 * application's data, OLE's own static picture classes -- it fails the way
 * Windows fails for a class with no server: REGDB_E_CLASSNOTREG, and the
 * refusal is named once.
 */

import { GUID_NULL, GUID_SIZE, formatGuid, parseGuid } from '../../../system/guid.js';
import { HKEY_CLASSES_ROOT, REG_SZ } from '../advapi32/registry.js';
import { ansiUnit, decodeAnsi, encodeAnsi } from '../kernel32/locale.js';
import { createRefusals } from '../common/refusal.js';
import { argBytesOf } from '../../../system/signature.js';
import { publishEnumerator } from './enumerator.js';
import {
    CF, DVASPECT_CONTENT, FORMATETC, METAFILEPICT, OLEVERB, SLOT, STGMEDIUM, createOleUtil,
    OLEINPLACEFRAMEINFO,
} from './oleutil.js';
import {
    CLSID_PICTURE_DIB, CLSID_PICTURE_ENHMETAFILE, CLSID_PICTURE_METAFILE,
} from './datacache.js';
import { pointerWidth, wholeAddress } from '../common/pointers.js';
import { MSG_LAYOUT } from '../../../system/layout.js';

const S_OK = 0;
const S_FALSE = 1;
const E_NOINTERFACE = 0x80004002 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const E_INVALIDARG = 0x80070057 | 0;
const REGDB_E_KEYMISSING = 0x80040152 | 0;
const REGDB_E_CLASSNOTREG = 0x80040154 | 0;
const REGDB_E_WRITEREGDB = 0x80040151 | 0;
const GMEM_MOVEABLE = 0x0002;
const MM_ANISOTROPIC = 8;
const SM_CXICON = 11;
const SM_CYICON = 12;
const HIMETRIC_PER_INCH = 2540;
const CO_E_CLASSSTRING = 0x800401f3 | 0;
const CO_E_NOTINITIALIZED = 0x800401f0 | 0;
const OLE_S_STATIC = 0x00040001;
const OLE_E_CANT_GETMONIKER = 0x80040009 | 0;
const OLE_E_STATIC = 0x8004000b | 0;
const OLEOBJ_E_NOVERBS = 0x80040180 | 0;
const DV_E_FORMATETC = 0x80040064 | 0;
const DV_E_CLIPFORMAT = 0x8004006a | 0;
const DV_E_NOIVIEWOBJECT = 0x80040073 | 0;
const STG_E_FILENOTFOUND = 0x80030002 | 0;
const STG_E_READFAULT = 0x8003001e | 0;
const CONVERT10_E_OLESTREAM_FMT = 0x800401c2 | 0;
const CONVERT10_E_STG_NO_STD_STREAM = 0x800401c5 | 0;

/** DoDragDrop's loop: IDropSource's and IDropTarget's slots, and what it asks user32. */
const DRAGDROP_S_DROP = 0x00040100;
const DROPEFFECT_NONE = 0;
const DROPSOURCE_QUERY_CONTINUE_DRAG = 3;
const DROPSOURCE_GIVE_FEEDBACK = 4;
const DROPTARGET_DRAG_ENTER = 3;
const DROPTARGET_DRAG_OVER = 4;
const DROPTARGET_DRAG_LEAVE = 5;
const DROPTARGET_DROP = 6;
const DRAG_POINT = 8;
const WS_POPUP = 0x80000000 | 0;
const GA_PARENT = 1;
const QS_ALLINPUT = 0x04ff;
const PM_REMOVE = 1;
const WM_QUIT = 0x0012;
const WM_KEYFIRST = 0x0100;
const WM_KEYLAST = 0x0109;
const WM_MOUSEFIRST = 0x0200;
const WM_MOUSELAST = 0x020e;
const VK_ESCAPE = 0x1b;
/** How long the loop waits for input before asking the source again. */
const DRAG_POLL_MS = 50;
/** grfKeyState: MK_LBUTTON, MK_RBUTTON, MK_SHIFT, MK_CONTROL, MK_MBUTTON, MK_ALT. */
const DRAG_KEYS = [[0x01, 0x01], [0x02, 0x02], [0x10, 0x04], [0x11, 0x08], [0x04, 0x10],
    [0x12, 0x20]];

const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';
const IID_IVIEWOBJECT = '{0000010D-0000-0000-C000-000000000046}';
const IID_IPERSISTSTORAGE = '{0000010A-0000-0000-C000-000000000046}';
const IID_IOLEOBJECT = '{00000112-0000-0000-C000-000000000046}';
const IID_IOLECACHE = '{0000011E-0000-0000-C000-000000000046}';
const IID_IRUNNABLEOBJECT = '{00000126-0000-0000-C000-000000000046}';
const IID_IENUMOLEVERB = '{00000104-0000-0000-C000-000000000046}';
/** This layer's class of a verb enumerator. */
const CLSID_VERB_ENUMERATOR = '{7b5b0b8e-1f8c-4b36-9d1c-2a6d4e4b0033}';

/** IRunnableObject's methods after IUnknown's. */
const RUNNABLE = Object.freeze({ RUN: 4, IS_RUNNING: 5, LOCK_RUNNING: 6, SET_CONTAINED: 7 });
/** IOleObject's SetClientSite and GetMiscStatus; IPersistStorage's; IOleCache::Cache. */
const OLEOBJECT_SET_CLIENT_SITE = 3;
const OLEOBJECT_GET_MISC_STATUS = 22;
const PERSIST = Object.freeze({ GET_CLASS_ID: 3, INIT_NEW: 5, LOAD: 6, SAVE: 7 });
const OLECACHE_CACHE = 3;
const OLECACHE_SET_DATA = 7;
const VIEWOBJECT_DRAW = 3;
/** IOleInPlaceFrame::TranslateAccelerator, after IOleWindow's and IOleInPlaceUIWindow's. */
const FRAME_TRANSLATE_ACCELERATOR = 14;

/** CLSCTX_INPROC_SERVER | CLSCTX_INPROC_HANDLER: where an embedding's object is made. */
const CLSCTX_INPROC = 3;
const OLEMISC_SETCLIENTSITEFIRST = 0x20000;
const OLERENDER = Object.freeze({ NONE: 0, DRAW: 1, FORMAT: 2, ASIS: 3 });
const ADVF_PRIMEFIRST = 2;
const USERCLASSTYPE_FULL = 1;

/** STGM_* of the streams OLE keeps in an object's storage. */
const STGM_READ = 0;
const STGM_READWRITE = 2;
const STGM_SHARE_EXCLUSIVE = 0x10;
const STGM_CREATE = 0x1000;
const COMP_OBJ_STREAM = '\u0001CompObj';
const OLE_STREAM = '\u0001Ole';
/** The \1Ole stream: its version, and the flag SetConvertStg sets. */
const OLE_STREAM_VERSION = 0x02000001;
const OLE_STREAM_HEADER = 20;
const OLESTREAM_CONVERT = 4;

/** OLEVERB: lVerb, lpszVerbName, fuFlags, grfAttribs. */
/** OLEMENUGROUPWIDTHS, six LONGs; the descriptor is the menu and them. */
const MENU_WIDTHS_SIZE = 24;

/** The key messages an accelerator answers, and what an ACCEL entry is. */
const WM_KEYDOWN = 0x100;
const WM_CHAR = 0x102;
const WM_SYSKEYDOWN = 0x104;
const WM_SYSCHAR = 0x106;
const ACCEL_SIZE = 6;
const FVIRTKEY = 0x01;
const FSHIFT = 0x04;
const FCONTROL = 0x08;
const FALT = 0x10;
const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
/** A key message's context code: Alt was down. */
const KF_ALTDOWN_BIT = 0x20000000;

/** The \1CompObj stream's header, and the mark the Unicode half starts with. */
const COMPOBJ_RESERVED = 0xfffe0001;
const COMPOBJ_VERSION = 0x00000a03;
const COMPOBJ_UNICODE_MARKER = 0x71b239f4;
const COMPOBJ_HEADER = 28;

/**
 * A clipboard format as the \1CompObj stream carries it: a predefined one by
 * number, a registered one by name.
 *
 * @typedef {{ id: number } | { name: string } | null} CompObjFormat
 */

/**
 * @typedef {Object} CompObj
 * @property {Uint8Array} clsid
 * @property {string | null} userType
 * @property {CompObjFormat} format
 * @property {string | null} progId
 */

/**
 * The \1CompObj stream ([MS-OLEDS] CompObjStream): the header with the
 * class, the user type, the clipboard format and the ProgID in the ANSI
 * page, then the marker and the same three in UTF-16. An absent string is
 * a length of zero.
 *
 * @param {CompObj} record
 * @returns {Uint8Array}
 */
export function encodeCompObj(record){
    /** @type {number[]} */
    const bytes = [];
    /** @param {number} value */
    const pushDword = value=>{
        bytes.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff,
            (value >>> 24) & 0xff);
    };
    /** @param {string | null} text */
    const ansi = text=>{
        if (text === null)
        {
            pushDword(0);
            return;
        }
        const encoded = encodeAnsi(text);
        pushDword(encoded.length + 1);
        bytes.push(...encoded, 0);
    };
    /** @param {string | null} text */
    const wide = text=>{
        if (text === null)
        {
            pushDword(0);
            return;
        }
        pushDword(text.length + 1);
        for (const unit of `${text}\0`)
        {
            bytes.push(unit.charCodeAt(0) & 0xff, unit.charCodeAt(0) >>> 8);
        }
    };
    /** @param {(text: string | null) => void} named */
    const format = named=>{
        if (record.format === null)
        {
            pushDword(0);
        }
        else if ('id' in record.format)
        {
            pushDword(0xffffffff);
            pushDword(record.format.id);
        }
        else
        {
            named(record.format.name);
        }
    };
    pushDword(COMPOBJ_RESERVED);
    pushDword(COMPOBJ_VERSION);
    pushDword(0xffffffff);
    bytes.push(...record.clsid);
    ansi(record.userType);
    format(ansi);
    ansi(record.progId);
    pushDword(COMPOBJ_UNICODE_MARKER);
    wide(record.userType);
    format(wide);
    wide(record.progId);
    return Uint8Array.from(bytes);
}

/**
 * Reads a \1CompObj stream back; the Unicode half, where there is one, is
 * what is believed. Null for a stream too short to be one.
 *
 * @param {Uint8Array} bytes
 * @returns {CompObj | null}
 */
export function decodeCompObj(bytes){
    const fields = compObjFields(bytes);
    return fields && { clsid: bytes.slice(12, 12 + GUID_SIZE), ...fields };
}

/**
 * The storage provides the class separately. Only the format and names
 * need to survive disposal of the stream read by the OLE methods.
 * @param {Uint8Array | import('../common/guest-stream.js').GuestStream} bytes
 * @returns {Omit<CompObj, 'clsid'> | null}
 */
function compObjFields(bytes){
    const view = bytes instanceof Uint8Array
        ? new DataView(bytes.buffer, bytes.byteOffset, bytes.length) : bytes.fields();
    if (view.byteLength < COMPOBJ_HEADER)
    {
        return null;
    }
    let at = COMPOBJ_HEADER;
    let broken = false;
    const nextDword = ()=>{
        if (at + 4 > view.byteLength)
        {
            broken = true;
            return 0;
        }
        at += 4;
        return view.getUint32(at - 4, true);
    };
    /** @param {number} unit @returns {string | null} */
    const nextText = unit=>{
        const length = nextDword();
        if (length === 0 || broken)
        {
            return null;
        }
        if (at + length * unit > view.byteLength)
        {
            broken = true;
            return null;
        }
        let text = '';
        for (let index = 0; index < length; index++)
        {
            const code = unit === 1 ? ansiUnit(view.getUint8(at + index))
                : view.getUint16(at + index * 2, true);
            text += String.fromCharCode(code);
        }
        at += length * unit;
        return text.replace(/\0+$/, '');
    };
    /** @param {number} unit @returns {CompObjFormat} */
    const format = unit=>{
        const marker = nextDword();
        if (marker === 0 || broken)
        {
            return null;
        }
        if (marker === 0xffffffff || marker === 0xfffffffe)
        {
            return { id: nextDword() & 0xffff };
        }
        at -= 4;
        const name = nextText(unit);
        return name === null ? null : { name };
    };
    const record = {
        userType: nextText(1),
        format: format(1),
        progId: nextText(1),
    };
    if (broken)
    {
        return null;
    }
    if (nextDword() === COMPOBJ_UNICODE_MARKER && !broken)
    {
        const userType = nextText(2);
        const wideFormat = format(2);
        const progId = nextText(2);
        if (!broken)
        {
            return { userType, format: wideFormat, progId };
        }
    }
    return record;
}

/**
 * OleEnv with the objects made after ole2's table: declared here, not in
 * oleutil.js, which the cache and the handler import.
 *
 * @typedef {import('./oleutil.js').OleEnv & {
 *     dataCaches?: ReturnType<typeof import('./datacache.js').createDataCaches>,
 *     defaultHandlers?: ReturnType<typeof import('./defhandler.js').createDefaultHandlers>,
 * }} Ole2Env
 */

/**
 * Builds the table: name -> { sig, handler }.
 *
 * @param {Ole2Env} env
 */
export function createOle2Functions(env){
    const util = createOleUtil(env);
    const { withScratch, release } = util;
    const { guest } = env;
    const MSG = MSG_LAYOUT.at(guest.pointerSize);
    const F = FORMATETC.at(guest.pointerSize);
    const M = STGMEDIUM.at(guest.pointerSize);
    const V = OLEVERB.at(guest.pointerSize);
    const refuse = createRefusals({ divergence: env.divergence });


    /**
     * A key under HKEY_CLASSES_ROOT, or null.
     *
     * @param {string} path
     */
    const classesKey = path=>{
        const root = env.hive?.root(HKEY_CLASSES_ROOT);
        return root ? env.hive?.open(root, path) ?? null : null;
    };
    /**
     * A string value, as the hive keeps it in the ANSI page; null when absent.
     *
     * @param {any} key @param {string} [name]
     */
    const stringOf = (key, name = '')=>{
        const value = key ? env.hive?.getValue(key, name) : null;
        if (!value)
        {
            return null;
        }
        const end = value.data.indexOf(0);
        return decodeAnsi(end < 0 ? value.data : value.data.subarray(0, end));
    };

    /**
     * The registry's user type of a class in one of its forms: the full
     * name is the class key's own value, the others AuxUserType\<form>,
     * falling back to the full name -- as compobj.c's test_OleRegGetUserType
     * reads them. Null for a class with no key or no name.
     *
     * @param {string} clsid @param {number} form
     */
    const userTypeOf = (clsid, form)=>{
        const key = classesKey(`CLSID\\${clsid}`);
        if (!key)
        {
            return null;
        }
        const aux = form === USERCLASSTYPE_FULL ? null
            : stringOf(classesKey(`CLSID\\${clsid}\\AuxUserType\\${form}`));
        return aux ?? stringOf(key);
    };

    /**
     * The class a class converts to: AutoConvertTo under its key.
     *
     * @param {string} clsid
     * @returns {{ hr: number, guid: string }}
     */
    const autoConvertOf = clsid=>{
        if (!classesKey(`CLSID\\${clsid}`))
        {
            return { hr: REGDB_E_CLASSNOTREG, guid: GUID_NULL };
        }
        const text = stringOf(classesKey(`CLSID\\${clsid}\\AutoConvertTo`));
        if (text === null)
        {
            return { hr: REGDB_E_KEYMISSING, guid: GUID_NULL };
        }
        const bytes = parseGuid(text);
        return bytes ? { hr: S_OK, guid: formatGuid(bytes) } : { hr: CO_E_CLASSSTRING,
            guid: GUID_NULL };
    };

    /**
     * QueryInterface for IRunnableObject, then one of its methods; what an
     * object without one answers otherwise.
     *
     * @param {number} unknown @param {number} slot @param {number[]} args
     * @param {number} without @param {unknown} [thread]  Whose call it is, after a wait.
     */
    const throughRunnable = async(unknown, slot, args, without, thread = env.callerThread())=>{
        const runnable = await env.queryPointer(unknown, IID_IRUNNABLEOBJECT, thread);
        if (runnable === 0)
        {
            return without;
        }
        const answer = (await env.callMethod(runnable, slot, args, thread)) | 0;
        await release(runnable, thread);
        return answer;
    };

    /**
     * \1CompObj written through the storage: its class as Stat says it, the
     * ProgID the registry gives that class, and the rest as asked.
     *
     * @param {number} storage @param {CompObjFormat} format
     * @param {string | null} userType @param {unknown} thread
     */
    const writeCompObj = async(storage, format, userType, thread)=>{
        const stat = await util.storageClass(storage, thread);
        if (stat.hr < 0)
        {
            return stat.hr;
        }
        const progId = stringOf(classesKey(`CLSID\\${stat.clsid}\\ProgID`));
        const opened = await util.openStream(storage, COMP_OBJ_STREAM,
            STGM_CREATE | STGM_SHARE_EXCLUSIVE | STGM_READWRITE, true, thread);
        if (opened.hr < 0)
        {
            return opened.hr;
        }
        const clsid = /** @type {Uint8Array} */ (parseGuid(stat.clsid));
        const hr = await util.writeStream(opened.stream,
            encodeCompObj({ clsid, userType, format, progId }), thread);
        await release(opened.stream, thread);
        return hr < 0 ? hr : S_OK;
    };

    /**
     * \1CompObj read through the storage.
     *
     * @param {number} storage @param {unknown} thread
     * @returns {Promise<{ hr: number, record: Omit<CompObj, 'clsid'> | null }>}
     */
    const readCompObj = async(storage, thread)=>{
        const opened = await util.openStream(storage, COMP_OBJ_STREAM,
            STGM_SHARE_EXCLUSIVE | STGM_READ, false, thread);
        if (opened.hr < 0)
        {
            return { hr: opened.hr, record: null };
        }
        try
        {
            const read = await util.readStream(opened.stream, thread);
            try
            {
                if (read.hr < 0)
                {
                    return { hr: read.hr, record: null };
                }
                const record = compObjFields(read.file);
                return { hr: record ? S_OK : STG_E_READFAULT, record };
            }
            finally
            {
                read.file.dispose();
            }
        }
        finally
        {
            await release(opened.stream, thread);
        }
    };

    /**
     * Only the version and flags matter, even when \1Ole has a large moniker.
     * Keep the word in the same guest block from Read through Seek and Write.
     *
     * @param {number} storage @param {unknown} thread @param {boolean} [convert]
     */
    const convertFlag = async(storage, thread, convert)=>{
        const mode = STGM_SHARE_EXCLUSIVE | (convert === undefined ? STGM_READ : STGM_READWRITE);
        let opened = await util.openStream(storage, OLE_STREAM, mode, false, thread);
        const create = opened.hr === STG_E_FILENOTFOUND && convert !== undefined;
        if (create)
        {
            opened = await util.openStream(storage, OLE_STREAM, STGM_CREATE | mode, true, thread);
        }
        const { hr, stream } = opened;
        if (hr < 0)
        {
            return hr;
        }
        try
        {
            return await withScratch(create ? OLE_STREAM_HEADER : 12, async block=>{
                if (create)
                {
                    guest.set32(block, OLE_STREAM_VERSION);
                    guest.set32(block + 4, convert ? OLESTREAM_CONVERT : 0);
                    const write = (await env.callMethod(stream, SLOT.STREAM_WRITE,
                        [block, OLE_STREAM_HEADER, 0], thread)) | 0;
                    return write < 0 ? write : S_OK;
                }
                const read = (await env.callMethod(stream, SLOT.STREAM_READ,
                    [block, 8, block + 8], thread)) | 0;
                if (read < 0)
                {
                    return read;
                }
                const complete = guest.u32(block + 8) >= 8;
                const flags = complete ? guest.u32(block + 4) : 0;
                if (convert === undefined)
                {
                    return !complete ? STG_E_READFAULT
                        : (flags & OLESTREAM_CONVERT) !== 0 ? S_OK : S_FALSE;
                }
                const wanted = convert ? (flags | OLESTREAM_CONVERT) >>> 0
                    : (flags & ~OLESTREAM_CONVERT) >>> 0;
                if (complete && wanted === flags)
                {
                    return S_OK;
                }
                const seek = (await env.callMethod(stream, SLOT.STREAM_SEEK,
                    [...pointerWidth(env.pointerSize ?? 4).quadword(4), 0, 0], thread)) | 0;
                if (seek < 0)
                {
                    return seek;
                }
                guest.set32(block + 4, wanted);
                const write = (await env.callMethod(stream, SLOT.STREAM_WRITE,
                    [block + 4, 4, 0], thread)) | 0;
                return write < 0 ? write : S_OK;
            }) ?? E_OUTOFMEMORY;
        }
        finally
        {
            await release(stream, thread);
        }
    };

    /**
     * The steps OLE takes on an object it has just made, before it hands it
     * out: asked its status when there is a client site, given the site first
     * if it says OLEMISC_SETCLIENTSITEFIRST, its storage initialised or
     * loaded through IPersistStorage, then given the site.
     *
     * @param {number} unknown @param {number} site
     * @param {(persist: number) => Promise<number>} initialise
     * @param {unknown} thread
     */
    const prepare = async(unknown, site, initialise, thread)=>{
        const object = site !== 0 ? await env.queryPointer(unknown, IID_IOLEOBJECT, thread) : 0;
        try
        {
            let first = false;
            if (object !== 0)
            {
                const status = await withScratch(4, async block=>{
                    const hr = (await env.callMethod(object, OLEOBJECT_GET_MISC_STATUS,
                        [DVASPECT_CONTENT, block], thread)) | 0;
                    return hr < 0 ? 0 : guest.u32(block);
                });
                first = ((status ?? 0) & OLEMISC_SETCLIENTSITEFIRST) !== 0;
                if (first)
                {
                    await env.callMethod(object, OLEOBJECT_SET_CLIENT_SITE, [site], thread);
                }
            }
            const persist = await env.queryPointer(unknown, IID_IPERSISTSTORAGE, thread);
            if (persist === 0)
            {
                return E_NOINTERFACE;
            }
            const hr = await initialise(persist);
            await release(persist, thread);
            if (hr < 0)
            {
                return hr;
            }
            if (object !== 0 && !first)
            {
                await env.callMethod(object, OLEOBJECT_SET_CLIENT_SITE, [site], thread);
            }
            return S_OK;
        }
        finally
        {
            if (object !== 0)
            {
                await release(object, thread);
            }
        }
    };

    /**
     * Makes an object of a class in process, as IUnknown: its pointer or the
     * failure, a class with no server here said once.
     *
     * @param {string} clsid @param {string} api @param {unknown} thread
     * @returns {Promise<{ hr: number, unknown: number }>}
     */
    const makeObject = async(clsid, api, thread, quiet = false)=>{
        const made = await withScratch(8, async block=>{
            const hr = (await env.createInstance(clsid, 0, CLSCTX_INPROC, IID_IUNKNOWN, block,
                thread)) | 0;
            if (hr === REGDB_E_CLASSNOTREG && !quiet)
            {
                util.sayOnce(api, `class ${clsid} has no server in this process`);
            }
            return { hr, unknown: hr < 0 ? 0 : guest.ptr(block) };
        });
        return made ?? { hr: E_OUTOFMEMORY, unknown: 0 };
    };

    /**
     * The object handed out as the interface the caller asked for, and the
     * reference the steps above held let go of.
     *
     * @param {number} unknown @param {number} riid @param {number} out
     * @param {number} hr  How the steps went.
     * @param {unknown} thread
     */
    const handOut = async(unknown, riid, out, hr, thread)=>{
        let answer = hr;
        try
        {
            if (hr >= 0)
            {
                answer = (await env.callMethod(unknown, SLOT.QUERY_INTERFACE,
                    [riid, out], thread)) | 0;
            }
        }
        finally
        {
            await release(unknown, thread);
        }
        if (answer < 0)
        {
            guest.setPtr(out, 0);
        }
        return answer;
    };

    /**
     * The registered numbers of the named formats; none with no user32.
     *
     * @param {string[]} names @param {unknown} thread
     */
    const registered = async(names, thread)=>{
        const numbers = new Set();
        for (const name of names)
        {
            const format = await util.registerFormat(name, thread);
            if (format !== 0)
            {
                numbers.add(format);
            }
        }
        return numbers;
    };

    /** The formats a static object can be made of. */
    /** @type {Set<number>} */
    /** The static picture class of each format a static object is made of. */
    /** @type {Set<number>} */
    const STATIC_FORMATS = new Set([CF.METAFILEPICT, CF.BITMAP, CF.DIB, CF.ENHMETAFILE]);
    /** @type {Map<number, string>} */
    const STATIC_CLASSES = new Map([[CF.DIB, CLSID_PICTURE_DIB], [CF.BITMAP, CLSID_PICTURE_DIB],
        [CF.METAFILEPICT, CLSID_PICTURE_METAFILE], [CF.ENHMETAFILE, CLSID_PICTURE_ENHMETAFILE]]);

    /**
     * Write the static picture's header in the scratch space that held
     * its class and pointer. The cache keeps the actual picture live.
     * @param {number} stream @param {number} cf @param {number} head
     * @param {import('../common/guest-stream.js').GuestStream} file
     * @param {{x:number,y:number}} extent @param {unknown} thread
     */
    const writePicture = async(stream, cf, head, file, extent, thread)=>{
        const at = file.start;
        const size = file.used;
        let length = 22;
        guest.fill(head, 0, length);
        if (cf === CF.DIB || cf === CF.BITMAP)
        {
            const headerSize = size >= 40 ? guest.u32(at) : 40;
            const bits = size >= 40 ? guest.u16(at + 14) : 0;
            const used = size >= 40 ? guest.u32(at + 32) : 0;
            const colours = used || (bits <= 8 && bits > 0 ? 1 << bits : 0);
            length = 14;
            guest.set16(head, 0x4d42);
            guest.set32(head + 2, length + size);
            guest.set32(head + 10, length + headerSize + colours * 4);
        }
        else if (cf === CF.ENHMETAFILE)
        {
            const headerSize = size >= 8 ? guest.u32(at + 4) : 0;
            guest.set32(head, headerSize);
            const first = await util.writeAt(stream, head, 4, thread);
            if (first < 0)
            {
                return first;
            }
            // CONTENTS repeats the header before the complete metafile.
            head = at;
            length = Math.min(headerSize, size);
        }
        else
        {
            guest.set32(head, 0x9ac6cdd7);
            guest.set16(head + 10, Math.round(extent.x * 576 / 2540));
            guest.set16(head + 12, Math.round(extent.y * 576 / 2540));
            guest.set16(head + 14, 576);
            let sum = 0;
            for (let offset = 0; offset < 20; offset += 2)
            {
                sum ^= guest.u16(head + offset);
            }
            guest.set16(head + 20, sum);
        }
        const hr = length ? await util.writeAt(stream, head, length, thread) : S_OK;
        return hr < 0 || !size ? hr : util.writeAt(stream, at, size, thread);
    };

    /**
     * OleCreateStaticFromData's work: the picture asked of the data object
     * kept by a default handler of its static class, the storage made that
     * class's with \1Ole, \1CompObj and CONTENTS.
     *
     * @param {number} data @param {number} cf @param {string} clsid @param {number} formatEtc
     * @param {number} storage @param {number} riid @param {number} out
     */
    const makeStatic = async(data, cf, clsid, formatEtc, storage, riid, out)=>{
        const thread = env.callerThread();
        const handlers = /** @type {NonNullable<typeof env.defaultHandlers>} */ (env.defaultHandlers);
        // The medium, the object's pointer, then its class.
        return await withScratch(M.SIZE + 8 + 16, async block=>{
            const medium = block;
            guest.fill(medium, 0, M.SIZE);
            const got = (await env.callMethod(data, SLOT.DATA_GET, [formatEtc, medium],
                thread)) | 0;
            if (got !== S_OK)
            {
                return got < 0 ? got : DV_E_FORMATETC;
            }
            let transferred = false;
            let unknown = 0;
            try
            {
                const classAt = block + M.SIZE + 8;
                guest.setGuid(classAt, clsid);
                await env.callMethod(storage, SLOT.STORAGE_SET_CLASS, [classAt], thread);
                const slot = block + M.SIZE;
                /** @type {{ picture?: import('./datacache.js').CacheEntry }} */
                const created = {};
                let hr = await handlers.create(clsid, 0, 0, 0, IID_IUNKNOWN, slot, thread, created);
                unknown = hr < 0 ? 0 : guest.ptr(slot);
                if (unknown !== 0)
                {
                    const persist = await env.queryPointer(unknown, IID_IPERSISTSTORAGE, thread);
                    if (!persist)
                    {
                        return E_NOINTERFACE;
                    }
                    try
                    {
                        hr = (await env.callMethod(persist, PERSIST.INIT_NEW,
                            [storage], thread)) | 0;
                    }
                    finally
                    {
                        await release(persist, thread);
                    }
                }
                if (hr >= 0)
                {
                    hr = (await env.answering(thread,
                        ()=>table.WriteFmtUserTypeStg.handler([storage, cf, 0]))) | 0;
                }
                if (hr >= 0)
                {
                    const cache = await env.queryPointer(unknown, IID_IOLECACHE, thread);
                    hr = E_NOINTERFACE;
                    if (cache !== 0)
                    {
                        try
                        {
                            hr = (await env.callMethod(cache, OLECACHE_SET_DATA,
                                [formatEtc, medium, 1], thread)) | 0;
                            transferred = hr === S_OK;
                        }
                        finally
                        {
                            await release(cache, thread);
                        }
                    }
                    if (transferred)
                    {
                        hr = await writeContents(cf, created.picture, slot, storage, thread);
                    }
                }
                const made = unknown;
                unknown = 0;
                return made ? await handOut(made, riid, out, hr, thread) : hr;
            }
            finally
            {
                try
                {
                    if (!transferred)
                    {
                        await env.releaseMedium(medium, thread);
                    }
                }
                finally
                {
                    if (unknown)
                    {
                        await release(unknown, thread);
                    }
                }
            }
        }) ?? E_OUTOFMEMORY;
    };

    /**
     * @param {number} cf @param {import('./datacache.js').CacheEntry | undefined} picture
     * @param {number} head @param {number} storage @param {unknown} thread
     */
    const writeContents = async(cf, picture, head, storage, thread)=>{
        if (!picture?.file)
        {
            return E_OUTOFMEMORY;
        }
        const { file, extent } = picture;
        file.refs++;
        try
        {
            const opened = await util.openStream(storage, 'CONTENTS',
                STGM_CREATE | STGM_SHARE_EXCLUSIVE | STGM_READWRITE, true, thread);
            if (opened.hr < 0)
            {
                return opened.hr;
            }
            try
            {
                const hr = await writePicture(opened.stream, cf, head, file, extent, thread);
                return hr < 0 ? hr : S_OK;
            }
            finally
            {
                await release(opened.stream, thread);
            }
        }
        finally
        {
            file.dispose();
        }
    };

    /**
     * OleQueryCreateFromData's answer: S_OK for data an embedding comes
     * from, OLE_S_STATIC for a picture only, S_FALSE for neither.
     *
     * @param {number} data @param {unknown} thread
     */
    const creatableFrom = async(data, thread)=>{
        const formats = (await util.formatsOf(data, thread)).map(format=>format.format);
        const embeddable = await registered(['Embedded Object', 'Embed Source', 'FileName'],
            thread);
        if (formats.some(format=>embeddable.has(format)))
        {
            return S_OK;
        }
        return formats.some(format=>STATIC_FORMATS.has(format)) ? OLE_S_STATIC : S_FALSE;
    };

    /** @param {number} data @param {unknown} thread */
    const linkableFrom = async(data, thread)=>{
        const formats = (await util.formatsOf(data, thread)).map(format=>format.format);
        const link = await registered(['Link Source'], thread);
        return formats.some(format=>link.has(format)) ? S_OK : S_FALSE;
    };

    /**
     * The command an accelerator table gives a key message, or null: a
     * virtual-key entry for WM_KEYDOWN and WM_SYSKEYDOWN with exactly its
     * Shift, Ctrl and Alt down, a character entry for WM_CHAR and
     * WM_SYSCHAR, Alt as its FALT says.
     *
     * @param {number} table @param {number} count @param {number} message
     * @param {unknown} thread
     * @returns {Promise<number | null>}
     */
    const acceleratorFor = async(table, count, message, thread)=>{
        if (table === 0 || message === 0 || (count | 0) <= 0)
        {
            return null;
        }
        const kind = guest.u32(message + MSG.message);
        const keyMessage = kind === WM_KEYDOWN || kind === WM_SYSKEYDOWN;
        if (!keyMessage && kind !== WM_CHAR && kind !== WM_SYSCHAR)
        {
            return null;
        }
        const key = guest.u32(message + MSG.wParam) & 0xffff;
        const alt = (guest.u32(message + MSG.lParam) & KF_ALTDOWN_BIT) !== 0;
        const entries = await withScratch((count | 0) * ACCEL_SIZE, async block=>{
            const copied = await util.system('USER32.dll', 'CopyAcceleratorTableW',
                [table, block, count | 0], thread);
            if (copied === null)
            {
                util.sayOnce('IsAccelerator', 'no accelerator table can be read here');
            }
            return guest.snapshot(block, Math.max(copied ?? 0, 0) * ACCEL_SIZE);
        });
        if (!entries || entries.length === 0)
        {
            return null;
        }
        /** @param {number} virtualKey */
        const down = async virtualKey=>(((await util.system('USER32.dll', 'GetKeyState',
            [virtualKey], thread)) ?? 0) & 0x8000) !== 0;
        const modifiers = keyMessage
            ? ((await down(VK_SHIFT)) ? FSHIFT : 0) | ((await down(VK_CONTROL)) ? FCONTROL : 0)
                | (alt ? FALT : 0)
            : 0;
        for (let at = 0; at + ACCEL_SIZE <= entries.length; at += ACCEL_SIZE)
        {
            const flags = entries[at];
            const entryKey = entries[at + 2] | (entries[at + 3] << 8);
            const command = entries[at + 4] | (entries[at + 5] << 8);
            if (entryKey !== key)
            {
                continue;
            }
            if ((flags & FVIRTKEY) !== 0)
            {
                if (keyMessage && (flags & (FSHIFT | FCONTROL | FALT)) === modifiers)
                {
                    return command;
                }
            }
            else if (!keyMessage && ((flags & FALT) !== 0) === alt)
            {
                return command;
            }
        }
        return null;
    };

    /**
     * A refusal whose out-parameter, the last argument, is zeroed first: a
     * program reads the pointer as often as the answer.
     *
     * @param {string} sig @param {{ answer: number, why: string }} refusal
     */
    const refuseWithOut = (sig, refusal)=>{
        const refused = refuse(sig, refusal);
        const out = argBytesOf(refused) / 4 - 1;
        return {
            ...refused,
            /** @param {number[]} args */
            handler: args=>{
                if (wholeAddress(args[out]) !== 0)
                {
                    guest.setPtr(args[out], 0);
                }
                return refused.handler();
            },
        };
    };

    /**
     * DoDragDrop's loop, after its argument checks.
     *
     * @param {number} data @param {number} source @param {number} allowed
     * @param {unknown} thread
     * @returns {Promise<{ hr: number, effect: number }>}
     */
    const dragAndDrop = async(data, source, allowed, thread)=>{
        /** @param {string} name @param {number[]} args */
        const user32 = async(name, args)=>
            (await util.system('USER32.dll', name, args, thread)) ?? 0;
        // A point, an effect and a MSG; the strings lent for the window's
        // class and the target's property.
        const block = wholeAddress(env.heap.allocate(DRAG_POINT + 4 + MSG.SIZE));
        const className = util.lendWide('STATIC');
        const property = util.lendWide('OleDropTargetInterface');
        if (block === 0 || className === 0 || property === 0)
        {
            for (const lent of [block, className, property].filter(at=>at !== 0))
            {
                env.heap.free(lent);
            }
            return { hr: E_OUTOFMEMORY, effect: DROPEFFECT_NONE };
        }
        const point = block;
        const effectAt = block + DRAG_POINT;
        const message = effectAt + 4;
        const tracker = (await user32('CreateWindowExW',
            [0, className, 0, WS_POPUP, 0, 0, 0, 0, 0, 0, 0, 0])) >>> 0;
        if (tracker !== 0)
        {
            await user32('SetCapture', [tracker]);
        }
        /** @param {number} vk */
        const down = async vk=>((await user32('GetAsyncKeyState', [vk])) & 0x8000) !== 0;
        const keyState = async()=>{
            let keys = 0;
            for (const [vk, bit] of DRAG_KEYS)
            {
                keys |= (await down(vk)) ? bit : 0;
            }
            return keys;
        };
        /**
         * The target under the point: its window's, or the nearest parent's.
         *
         * @param {number} x @param {number} y
         */
        const targetAt = async(x, y)=>{
            let window = (await user32('WindowFromPoint', [x, y])) >>> 0;
            for (let depth = 0; window !== 0 && depth < 64; depth++)
            {
                const target = wholeAddress(await user32('GetPropW', [window, property]));
                if (target !== 0)
                {
                    return target;
                }
                window = (await user32('GetAncestor', [window, GA_PARENT])) >>> 0;
            }
            return 0;
        };
        const { pair } = pointerWidth(guest.pointerSize);
        /** @param {number} object @param {number} slot @param {(number | bigint)[]} args */
        const call = async(object, slot, args)=>
            (await env.callMethod(object, slot, args, thread)) | 0;
        /**
         * A target's call that answers an effect: it is handed the allowed
         * ones and gives back its own, which the source sees narrowed.
         *
         * @param {number} at @param {number} slot @param {(number | bigint)[]} args
         */
        const ask = async(at, slot, args)=>{
            guest.set32(effectAt, allowed);
            const hr = await call(at, slot, [...args, effectAt]);
            return { hr, effect: guest.u32(effectAt) >>> 0 };
        };
        let target = 0;
        let entered = false;
        let effect = DROPEFFECT_NONE;
        /** A WM_QUIT taken on the way, put back after. @type {number | null} */
        let quit = null;
        try
        {
            for (;;)
            {
                const keys = await keyState();
                const escape = quit !== null || await down(VK_ESCAPE);
                const going = await call(source, DROPSOURCE_QUERY_CONTINUE_DRAG,
                    [escape ? 1 : 0, keys]);
                if (going !== S_OK && going !== DRAGDROP_S_DROP)
                {
                    if (entered)
                    {
                        await call(target, DROPTARGET_DRAG_LEAVE, []);
                    }
                    return { hr: going, effect: DROPEFFECT_NONE };
                }
                guest.fill(point, 0, 8);
                await user32('GetCursorPos', [point]);
                const x = guest.u32(point) | 0;
                const y = guest.u32(point + 4) | 0;
                const under = await targetAt(x, y);
                if (under !== target)
                {
                    if (entered)
                    {
                        await call(target, DROPTARGET_DRAG_LEAVE, []);
                    }
                    target = under;
                    entered = false;
                    effect = DROPEFFECT_NONE;
                    if (target !== 0)
                    {
                        const answer = await ask(target, DROPTARGET_DRAG_ENTER,
                            [data, keys, ...pair(x, y)]);
                        entered = answer.hr >= 0;
                        effect = entered ? answer.effect & allowed : DROPEFFECT_NONE;
                    }
                    await call(source, DROPSOURCE_GIVE_FEEDBACK, [effect]);
                }
                if (going === DRAGDROP_S_DROP)
                {
                    if (!entered)
                    {
                        return { hr: DRAGDROP_S_DROP, effect: DROPEFFECT_NONE };
                    }
                    if (effect === DROPEFFECT_NONE)
                    {
                        await call(target, DROPTARGET_DRAG_LEAVE, []);
                        return { hr: DRAGDROP_S_DROP, effect: DROPEFFECT_NONE };
                    }
                    const dropped = await ask(target, DROPTARGET_DROP,
                        [data, keys, ...pair(x, y)]);
                    return dropped.hr === S_OK
                        ? { hr: DRAGDROP_S_DROP, effect: dropped.effect }
                        : { hr: dropped.hr, effect: dropped.effect };
                }
                if (entered)
                {
                    const answer = await ask(target, DROPTARGET_DRAG_OVER,
                        [keys, ...pair(x, y)]);
                    effect = answer.hr >= 0 ? answer.effect & allowed : DROPEFFECT_NONE;
                    await call(source, DROPSOURCE_GIVE_FEEDBACK, [effect]);
                }
                // What arrived meanwhile: input is the drag's, the rest is
                // the thread's windows' as ever; a WM_QUIT ends the drag as
                // escape would and is put back.
                await user32('MsgWaitForMultipleObjects', [0, 0, 0, DRAG_POLL_MS, QS_ALLINPUT]);
                for (let taken = 0; taken < 100
                    && (await user32('PeekMessageW', [message, 0, 0, 0, PM_REMOVE])) !== 0; taken++)
                {
                    const kind = guest.u32(message + MSG.message);
                    if (kind === WM_QUIT)
                    {
                        quit = guest.i32(message + MSG.wParam);
                    }
                    else if (!(kind >= WM_KEYFIRST && kind <= WM_KEYLAST)
                        && !(kind >= WM_MOUSEFIRST && kind <= WM_MOUSELAST))
                    {
                        await user32('TranslateMessage', [message]);
                        await user32('DispatchMessageW', [message]);
                    }
                }
            }
        }
        finally
        {
            if (tracker !== 0)
            {
                await user32('ReleaseCapture', []);
                await user32('DestroyWindow', [tracker]);
            }
            if (quit !== null)
            {
                await user32('PostQuitMessage', [quit]);
            }
            env.heap.free(block);
            env.heap.free(className);
            env.heap.free(property);
        }
    };

    const table = {
        /**
         * IRunnableObject::Run with no bind context; an object without one
         * is running already (ole2.c test_OleRun).
         */
        OleRun: {
            sig: 'HRESULT OleRun(LPUNKNOWN pUnknown)',
            /** @param {number[]} args */
            handler: ([unknown])=>(wholeAddress(unknown) === 0 ? E_INVALIDARG
                : throughRunnable(wholeAddress(unknown), RUNNABLE.RUN, [0], S_OK)),
        },

        /**
         * NULL is not running; an object without IRunnableObject is (ole2.c
         * test_runnable).
         */
        OleIsRunning: {
            sig: 'BOOL OleIsRunning(LPOLEOBJECT pObject)',
            /** @param {number[]} args */
            handler: async([object])=>(wholeAddress(object) === 0 ? 0
                : ((await throughRunnable(wholeAddress(object), RUNNABLE.IS_RUNNING, [], 1)) !== 0
                    ? 1 : 0)),
        },

        OleLockRunning: {
            sig: 'HRESULT OleLockRunning(LPUNKNOWN pUnknown, BOOL fLock, BOOL fLastUnlockCloses)',
            /** @param {number[]} args */
            handler: ([unknown, lock, closes])=>(wholeAddress(unknown) === 0 ? E_INVALIDARG
                : throughRunnable(wholeAddress(unknown), RUNNABLE.LOCK_RUNNING, [lock, closes],
                    S_OK)),
        },

        /**
         * IRunnableObject::SetContainedObject, as documented; nothing to tell
         * an object without one.
         */
        OleSetContainedObject: {
            sig: 'HRESULT OleSetContainedObject(LPUNKNOWN pUnknown, BOOL fContained)',
            /** @param {number[]} args */
            handler: ([unknown, contained])=>(wholeAddress(unknown) === 0 ? E_INVALIDARG
                : throughRunnable(wholeAddress(unknown), RUNNABLE.SET_CONTAINED, [contained],
                    S_OK)),
        },

        /**
         * IViewObject::Draw of the whole object, no target device; a RECT is
         * a RECTL here, so the bounds go as they came (ole2.c test_OleDraw).
         */
        OleDraw: {
            sig: 'HRESULT OleDraw(LPUNKNOWN pUnk, DWORD dwAspect, HDC hdcDraw, LPCRECT lprcBounds)',
            /** @param {number[]} args */
            handler: async([unknown, aspect, hdc, bounds])=>{
                if (wholeAddress(unknown) === 0)
                {
                    return E_INVALIDARG;
                }
                const thread = env.callerThread();
                const view = await env.queryPointer(wholeAddress(unknown), IID_IVIEWOBJECT, thread);
                if (view === 0)
                {
                    return DV_E_NOIVIEWOBJECT;
                }
                const hr = (await env.callMethod(view, VIEWOBJECT_DRAW,
                    [aspect, -1 >>> 0, 0, 0, 0, hdc, bounds, 0, 0, 0], thread)) | 0;
                await release(view, thread);
                return hr;
            },
        },

        /**
         * The object's class into the storage, then its own Save, then the
         * storage committed; SaveCompleted is the caller's.
         */
        OleSave: {
            sig: 'HRESULT OleSave(LPPERSISTSTORAGE pPS, LPSTORAGE pStg, BOOL fSameAsLoad)',
            /** @param {number[]} args */
            handler: async([persist, storage, same])=>{
                if (wholeAddress(persist) === 0 || wholeAddress(storage) === 0)
                {
                    return E_INVALIDARG;
                }
                const thread = env.callerThread();
                const classed = await withScratch(GUID_SIZE, async block=>{
                    const hr = (await env.callMethod(wholeAddress(persist), PERSIST.GET_CLASS_ID,
                        [block], thread)) | 0;
                    return hr < 0 ? hr
                        : (await env.callMethod(wholeAddress(storage), SLOT.STORAGE_SET_CLASS,
                            [block],
                            thread)) | 0;
                }) ?? E_OUTOFMEMORY;
                if (classed < 0)
                {
                    return classed;
                }
                const saved = (await env.callMethod(wholeAddress(persist), PERSIST.SAVE,
                    [storage, same], thread)) | 0;
                if (saved < 0)
                {
                    return saved;
                }
                return (await env.callMethod(wholeAddress(storage), SLOT.STORAGE_COMMIT, [0],
                    thread)) | 0;
            },
        },

        /**
         * The object made in process, its storage made the class's and
         * initialised new, the site
         * given, and -- to draw or for a format -- run and its cache asked
         * for the presentation, in the order ole2.c test_OleCreate records.
         * A class whose server is not in process has no default handler to
         * stand in for it here, and is refused as unregistered.
         */
        OleCreate: {
            sig: 'HRESULT OleCreate(REFCLSID rclsid, REFIID riid, DWORD renderopt, '
                + 'LPFORMATETC pFormatEtc, LPOLECLIENTSITE pClientSite, LPSTORAGE pStg, '
                + 'LPVOID *ppvObj)',
            /** @param {number[]} args */
            handler: async([rclsid, riid, renderopt, formatEtc, site, storage, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, 0);
                const render = wholeAddress(renderopt);
                if (rclsid === 0 || riid === 0 || wholeAddress(storage) === 0
                    || (render === OLERENDER.FORMAT && wholeAddress(formatEtc) === 0))
                {
                    return E_INVALIDARG;
                }
                const thread = env.callerThread();
                const made = await makeObject(guest.guid(rclsid), 'OleCreate', thread);
                if (made.hr < 0)
                {
                    return made.hr;
                }
                // The storage is the class's from here on, as OleLoad reads
                // it back (ole2.c: the storage's class after OleCreate).
                await env.callMethod(wholeAddress(storage), SLOT.STORAGE_SET_CLASS,
                    [wholeAddress(rclsid)],
                    thread);
                let hr = await prepare(made.unknown, wholeAddress(site), async persist=>
                    (await env.callMethod(persist, PERSIST.INIT_NEW, [storage], thread)) | 0,
                thread);
                if (hr >= 0 && (render === OLERENDER.DRAW || render === OLERENDER.FORMAT))
                {
                    hr = await throughRunnable(made.unknown, RUNNABLE.RUN, [0], S_OK, thread);
                    const cache = hr < 0 ? 0
                        : await env.queryPointer(made.unknown, IID_IOLECACHE, thread);
                    if (cache !== 0)
                    {
                        hr = await withScratch(F.SIZE + 4, async block=>{
                            util.writeFormat(block, { format: 0, aspect: DVASPECT_CONTENT,
                                lindex: -1, tymed: 0 });
                            const format =
                                render === OLERENDER.FORMAT ? wholeAddress(formatEtc) : block;
                            return (await env.callMethod(cache, OLECACHE_CACHE,
                                [format, ADVF_PRIMEFIRST, block + F.SIZE], thread)) | 0;
                        }) ?? E_OUTOFMEMORY;
                        await release(cache, thread);
                    }
                }
                return handOut(made.unknown, wholeAddress(riid), wholeAddress(out), hr, thread);
            },
        },

        /**
         * The storage's class made in process, then loaded from it with the
         * site given around the load as OleCreate gives it (ole2.c
         * test_OleLoad). Windows would put an object of a class with no
         * server in its default handler; here that is the unregistered class.
         */
        OleLoad: {
            sig: 'HRESULT OleLoad(LPSTORAGE pStg, REFIID riid, LPOLECLIENTSITE pClientSite, '
                + 'LPVOID *ppvObj)',
            /** @param {number[]} args */
            handler: async([storage, riid, site, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, 0);
                if (wholeAddress(storage) === 0 || riid === 0)
                {
                    return E_INVALIDARG;
                }
                const thread = env.callerThread();
                const stat = await util.storageClass(wholeAddress(storage), thread);
                if (stat.hr < 0)
                {
                    return stat.hr;
                }
                const clsid = stat.clsid;
                let made = await makeObject(clsid, 'OleLoad', thread, true);
                if (made.hr === REGDB_E_CLASSNOTREG && env.defaultHandlers)
                {
                    // No server in process: the default handler stands for
                    // the object, drawn from the storage's presentations.
                    made = await withScratch(8, async block=>{
                        const hr = await /** @type {NonNullable<typeof env.defaultHandlers>} */ (
                            env.defaultHandlers).create(clsid, 0, 0, 0, IID_IUNKNOWN, block,
                            thread);
                        return { hr, unknown: hr < 0 ? 0 : guest.ptr(block) };
                    }) ?? { hr: E_OUTOFMEMORY, unknown: 0 };
                }
                if (made.hr < 0)
                {
                    return made.hr;
                }
                const hr = await prepare(made.unknown, wholeAddress(site), async persist=>
                    (await env.callMethod(persist, PERSIST.LOAD, [storage], thread)) | 0, thread);
                return handOut(made.unknown, wholeAddress(riid), wholeAddress(out), hr, thread);
            },
        },

        /**
         * The class's name in the form asked for, in task memory; a class
         * with no key is not registered, whatever the form (compobj.c
         * test_OleRegGetUserType).
         */
        OleRegGetUserType: {
            sig: 'HRESULT OleRegGetUserType(REFCLSID clsid, DWORD dwFormOfType, '
                + 'LPOLESTR *pszUserType)',
            /** @param {number[]} args */
            handler: ([rclsid, form, out])=>{
                if (wholeAddress(out) === 0 || rclsid === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, 0);
                const text = userTypeOf(guest.guid(rclsid), form >>> 0);
                if (text === null)
                {
                    return REGDB_E_CLASSNOTREG;
                }
                const block = util.lendWide(text);
                if (block === 0)
                {
                    return E_OUTOFMEMORY;
                }
                guest.setPtr(out, block);
                return S_OK;
            },
        },

        /**
         * MiscStatus\<aspect> under the class's key, or MiscStatus itself, a
         * decimal number; none is zero.
         */
        OleRegGetMiscStatus: {
            sig: 'HRESULT OleRegGetMiscStatus(REFCLSID clsid, DWORD dwAspect, DWORD *pdwStatus)',
            /** @param {number[]} args */
            handler: ([rclsid, aspect, out])=>{
                if (wholeAddress(out) === 0 || rclsid === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, 0);
                const clsid = guest.guid(rclsid);
                if (!classesKey(`CLSID\\${clsid}`))
                {
                    return REGDB_E_CLASSNOTREG;
                }
                const text = stringOf(classesKey(`CLSID\\${clsid}\\MiscStatus\\${aspect >>> 0}`))
                    ?? stringOf(classesKey(`CLSID\\${clsid}\\MiscStatus`));
                guest.set32(out, Number.parseInt(text ?? '0', 10) || 0);
                return S_OK;
            },
        },

        /**
         * The class's Verb\<n> keys, each "name,menu flags,verb attributes",
         * in the order the registry enumerates them; each name is handed out
         * in task memory for the caller to free.
         */
        OleRegEnumVerbs: {
            sig: 'HRESULT OleRegEnumVerbs(REFCLSID clsid, LPENUMOLEVERB *ppenum)',
            /** @param {number[]} args */
            handler: ([rclsid, out])=>{
                if (wholeAddress(out) === 0 || rclsid === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, 0);
                const clsid = guest.guid(rclsid);
                if (!classesKey(`CLSID\\${clsid}`))
                {
                    return REGDB_E_CLASSNOTREG;
                }
                const verbs = classesKey(`CLSID\\${clsid}\\Verb`);
                const names = verbs ? [...(env.hive?.subkeys?.(verbs) ?? [])] : [];
                if (names.length === 0)
                {
                    return OLEOBJ_E_NOVERBS;
                }
                names.sort((left, right)=>left.toUpperCase().localeCompare(right.toUpperCase()));
                const items = names.map(name=>{
                    const [text = '', flags = '0', attributes = '0'] =
                        (stringOf(classesKey(`CLSID\\${clsid}\\Verb\\${name}`)) ?? '').split(',');
                    return { verb: Number.parseInt(name, 10) | 0, text,
                        flags: Number.parseInt(flags, 10) | 0,
                        attributes: Number.parseInt(attributes, 10) | 0 };
                });
                return publishEnumerator(env,
                    { clsid: CLSID_VERB_ENUMERATOR, iid: IID_IENUMOLEVERB, size: V.SIZE },
                    {
                        items,
                        write: (at, item)=>{
                            const name = util.lendWide(item.text);
                            if (name === 0)
                            {
                                return false;
                            }
                            guest.fill(at, 0, V.SIZE);
                            guest.set32(at + V.lVerb, item.verb);
                            guest.setPtr(at + V.lpszVerbName, name);
                            guest.set32(at + V.fuFlags, item.flags);
                            guest.set32(at + V.grfAttribs, item.attributes);
                            return true;
                        },
                    }, wholeAddress(out));
            },
        },

        /**
         * AutoConvertTo under the old class's key: REGDB_E_KEYMISSING when it
         * has none, and CLSID_NULL written on any failure.
         */
        OleGetAutoConvert: {
            sig: 'HRESULT OleGetAutoConvert(REFCLSID clsidOld, LPCLSID pClsidNew)',
            /** @param {number[]} args */
            handler: ([old, out])=>{
                if (wholeAddress(out) === 0 || (old >>> 0) === 0)
                {
                    return E_INVALIDARG;
                }
                const found = autoConvertOf(guest.guid(old));
                guest.setGuid(out, found.guid);
                return found.hr;
            },
        },

        /**
         * The old class's AutoConvertTo value names the new one, which
         * OleGetAutoConvert and OleDoAutoConvert read; a class with no key
         * of its own is not registered.
         */
        OleSetAutoConvert: {
            sig: 'HRESULT OleSetAutoConvert(REFCLSID clsidOld, REFCLSID clsidNew)',
            /** @param {number[]} args */
            handler: ([old, replacement])=>{
                if ((old >>> 0) === 0 || (replacement >>> 0) === 0)
                {
                    return E_INVALIDARG;
                }
                const key = classesKey(`CLSID\\${guest.guid(old)}`);
                if (!key)
                {
                    return REGDB_E_CLASSNOTREG;
                }
                if (!env.hive?.create || !env.hive.setValue)
                {
                    return REGDB_E_WRITEREGDB;
                }
                const made = env.hive.create(key, 'AutoConvertTo').key;
                env.hive.setValue(made, '', REG_SZ, encodeAnsi(`${guest.guid(replacement)}\0`));
                return S_OK;
            },
        },

        /**
         * A METAFILEPICT in movable global memory, anisotropic, over a
         * metafile of the icon. NULL for no icon. The metafile is gdi32's,
         * and the extent is the icon's own size in HIMETRIC at 96 DPI: the
         * label is neither drawn nor measured here, which is said once.
         */
        OleMetafilePictFromIconAndLabel: {
            sig: 'HGLOBAL OleMetafilePictFromIconAndLabel(HICON hIcon, LPOLESTR lpszLabel, '
                + 'LPOLESTR lpszSourceFile, UINT iIconIndex)',
            /** @param {number[]} args */
            handler: async([icon])=>{
                if ((icon >>> 0) === 0)
                {
                    return 0;
                }
                const thread = env.callerThread();
                /** @param {string} library @param {string} name @param {number[]} args */
                const system = async(library, name, args)=>
                    (await util.system(library, name, args, thread)) ?? 0;
                const dc = await system('GDI32.dll', 'CreateMetaFileW', [0]);
                if (!dc)
                {
                    return 0;
                }
                await system('USER32.dll', 'DrawIcon', [dc, 0, 0, icon >>> 0]);
                const metafile = await system('GDI32.dll', 'CloseMetaFile', [dc]);
                const picture = METAFILEPICT.at(env.pointerSize);
                const block = metafile ? await system('KERNEL32.dll', 'GlobalAlloc',
                    [GMEM_MOVEABLE, picture.SIZE]) : 0;
                const at = block ? await system('KERNEL32.dll', 'GlobalLock', [block]) : 0;
                if (!at)
                {
                    if (metafile)
                    {
                        await system('GDI32.dll', 'DeleteMetaFile', [metafile]);
                    }
                    if (block)
                    {
                        await system('KERNEL32.dll', 'GlobalFree', [block]);
                    }
                    return 0;
                }
                const cx = (await system('USER32.dll', 'GetSystemMetrics', [SM_CXICON])) || 32;
                const cy = (await system('USER32.dll', 'GetSystemMetrics', [SM_CYICON])) || 32;
                guest.set32(at + picture.mm, MM_ANISOTROPIC);
                guest.set32(at + picture.xExt, Math.round(cx * HIMETRIC_PER_INCH / 96));
                guest.set32(at + picture.yExt, Math.round(cy * HIMETRIC_PER_INCH / 96));
                guest.setPtr(at + picture.hMF, metafile >>> 0);
                await system('KERNEL32.dll', 'GlobalUnlock', [block]);
                util.sayOnce('OleMetafilePictFromIconAndLabel',
                    'the label is not drawn, and the extent is the icon\'s alone');
                return wholeAddress(block);
            },
        },

        /**
         * The storage's class converted to the one the registry names for it:
         * the class set, \1CompObj written again with the new class's user
         * type and the old format, and the convert flag set in \1Ole. The
         * out-parameter holds the old class until the conversion is made
         * (ole2.c test_OleDoAutoConvert).
         */
        OleDoAutoConvert: {
            sig: 'HRESULT OleDoAutoConvert(LPSTORAGE pStg, LPCLSID pClsidNew)',
            /** @param {number[]} args */
            handler: async([storage, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                if (wholeAddress(storage) === 0)
                {
                    guest.setGuid(out, GUID_NULL);
                    return E_INVALIDARG;
                }
                const thread = env.callerThread();
                const stat = await util.storageClass(wholeAddress(storage), thread);
                if (stat.hr < 0)
                {
                    return stat.hr;
                }
                guest.setGuid(out, stat.clsid);
                const target = autoConvertOf(stat.clsid);
                if (target.hr < 0)
                {
                    return target.hr;
                }
                const old = await readCompObj(wholeAddress(storage), thread);
                const set = await withScratch(GUID_SIZE, async block=>{
                    guest.setGuid(block, target.guid);
                    return (await env.callMethod(wholeAddress(storage), SLOT.STORAGE_SET_CLASS,
                        [block],
                        thread)) | 0;
                }) ?? E_OUTOFMEMORY;
                if (set < 0)
                {
                    return set;
                }
                const written = await writeCompObj(wholeAddress(storage),
                    old.record?.format ?? null,
                    userTypeOf(target.guid, USERCLASSTYPE_FULL), thread);
                if (written < 0)
                {
                    return written;
                }
                const converted = await convertFlag(wholeAddress(storage), thread, true);
                if (converted < 0)
                {
                    return converted;
                }
                guest.setGuid(out, target.guid);
                return S_OK;
            },
        },

        /**
         * \1CompObj, made anew each time (storage32.c test_fmtusertypestg):
         * the storage's class, the user type, the format -- a registered one
         * by its name -- and the class's ProgID.
         */
        WriteFmtUserTypeStg: {
            sig: 'HRESULT WriteFmtUserTypeStg(LPSTORAGE pstg, CLIPFORMAT cf, '
                + 'LPOLESTR lpszUserType)',
            /** @param {number[]} args */
            handler: async([storage, cf, userType])=>{
                if (wholeAddress(storage) === 0)
                {
                    return E_INVALIDARG;
                }
                const thread = env.callerThread();
                const id = cf & 0xffff;
                const name = await util.formatName(id, thread);
                /** @type {CompObjFormat} */
                const format = id === 0 ? null : name !== null ? { name } : { id };
                return writeCompObj(wholeAddress(storage), format,
                    wholeAddress(userType) === 0 ? null : guest.wstr(userType, 1024 * 2),
                    thread);
            },
        },

        /**
         * What WriteFmtUserTypeStg wrote: a registered format registered
         * again by its name, the user type in task memory, NULL for none.
         * A storage without \1CompObj answers what OpenStream answered.
         */
        ReadFmtUserTypeStg: {
            sig: 'HRESULT ReadFmtUserTypeStg(LPSTORAGE pstg, CLIPFORMAT *pcf, '
                + 'LPOLESTR *lplpszUserType)',
            /** @param {number[]} args */
            handler: async([storage, pcf, out])=>{
                if (wholeAddress(pcf) !== 0)
                {
                    guest.set16(pcf, 0);
                }
                if (wholeAddress(out) !== 0)
                {
                    guest.setPtr(out, 0);
                }
                if (wholeAddress(storage) === 0)
                {
                    return E_INVALIDARG;
                }
                const thread = env.callerThread();
                const read = await readCompObj(wholeAddress(storage), thread);
                if (!read.record)
                {
                    return read.hr;
                }
                const { format, userType } = read.record;
                if (wholeAddress(pcf) !== 0 && format !== null)
                {
                    guest.set16(pcf, 'id' in format ? format.id
                        : await util.registerFormat(format.name, thread));
                }
                if (wholeAddress(out) !== 0 && userType !== null)
                {
                    const block = util.lendWide(userType);
                    if (block === 0)
                    {
                        return E_OUTOFMEMORY;
                    }
                    guest.setPtr(out, block);
                }
                return S_OK;
            },
        },

        /**
         * The convert flag in \1Ole, the stream made with its header when the
         * storage has none (storage32.c test_convert).
         */
        SetConvertStg: {
            sig: 'HRESULT SetConvertStg(LPSTORAGE pStg, BOOL fConvert)',
            /** @param {number[]} args */
            handler: ([storage, convert])=>(wholeAddress(storage) === 0 ? E_INVALIDARG
                : convertFlag(wholeAddress(storage), env.callerThread(), convert !== 0)),
        },

        /**
         * S_OK with the convert flag set, S_FALSE without it, and what
         * OpenStream answered for a storage with no \1Ole.
         */
        GetConvertStg: {
            sig: 'HRESULT GetConvertStg(LPSTORAGE pStg)',
            /** @param {number[]} args */
            handler: async([storage])=>{
                if (wholeAddress(storage) === 0)
                {
                    return E_INVALIDARG;
                }
                return convertFlag(wholeAddress(storage), env.callerThread());
            },
        },

        /**
         * Whether the message is one of the table's accelerators, its command
         * written where asked; the table read through user32's
         * CopyAcceleratorTableW, the modifiers through GetKeyState.
         */
        IsAccelerator: {
            sig: 'BOOL IsAccelerator(HACCEL hAccel, int cAccelEntries, LPMSG lpMsg, WORD *lpwCmd)',
            /** @param {number[]} args */
            handler: async([accel, count, message, out])=>{
                const command = await acceleratorFor(accel >>> 0, count | 0, wholeAddress(message),
                    env.callerThread());
                if (command === null)
                {
                    return 0;
                }
                if (wholeAddress(out) !== 0)
                {
                    guest.set16(out, command);
                }
                return 1;
            },
        },

        /**
         * An accelerator of the frame's table goes to the frame's own
         * TranslateAccelerator, whose answer this is; anything else is S_FALSE.
         */
        OleTranslateAccelerator: {
            sig: 'HRESULT OleTranslateAccelerator(LPOLEINPLACEFRAME lpFrame, '
                + 'LPOLEINPLACEFRAMEINFO lpFrameInfo, LPMSG lpmsg)',
            /** @param {number[]} args */
            handler: async([frame, info, message])=>{
                if (wholeAddress(info) === 0 || wholeAddress(message) === 0)
                {
                    return E_INVALIDARG;
                }
                const thread = env.callerThread();
                const at = OLEINPLACEFRAMEINFO.at(guest.pointerSize);
                const command = await acceleratorFor(guest.u32(info + at.haccel),
                    guest.u32(info + at.cAccelEntries), wholeAddress(message), thread);
                if (command === null || wholeAddress(frame) === 0)
                {
                    return S_FALSE;
                }
                return (await env.callMethod(wholeAddress(frame), FRAME_TRANSLATE_ACCELERATOR,
                    [message, command], thread)) | 0;
            },
        },

        /**
         * A global block holding the composite menu and its six group widths,
         * which OleSetMenuDescriptor is handed; NULL for no menu.
         */
        OleCreateMenuDescriptor: {
            sig: 'HOLEMENU OleCreateMenuDescriptor(HMENU hmenuCombined, '
                + 'LPOLEMENUGROUPWIDTHS lpMenuWidths)',
            /** @param {number[]} args */
            handler: ([menu, widths])=>{
                if ((menu >>> 0) === 0)
                {
                    return 0;
                }
                const block = wholeAddress(env.heap.allocate(4 + MENU_WIDTHS_SIZE));
                if (!block)
                {
                    return 0;
                }
                try
                {
                    if (wholeAddress(widths))
                    {
                        guest.copy(block + 4, wholeAddress(widths), MENU_WIDTHS_SIZE);
                    }
                    else
                    {
                        guest.fill(block + 4, 0, MENU_WIDTHS_SIZE);
                    }
                    guest.set32(block, menu);
                    return block;
                }
                catch (e){
                    env.heap.free(block);
                    throw e;
                }
            },
        },

        OleDestroyMenuDescriptor: {
            sig: 'HRESULT OleDestroyMenuDescriptor(HOLEMENU holemenu)',
            /** @param {number[]} args */
            handler: ([descriptor])=>{
                const block = wholeAddress(descriptor);
                if (block && env.heap.block(block))
                {
                    env.heap.free(block);
                }
                return S_OK;
            },
        },

        /**
         * A modal loop on the calling thread, over a hidden window holding
         * the capture: the source says each time round whether the drag
         * goes on, is dropped or is cancelled; the target is the
         * "OleDropTargetInterface" of the window under the cursor or of its
         * nearest parent with one, entered, moved over, left and dropped
         * on, and the source is told the effect it answered narrowed to the
         * ones allowed. A drop on a target answering no allowed effect is
         * a DragLeave instead, with DRAGDROP_S_DROP and no effect; a drop
         * the target took answers DRAGDROP_S_DROP and the target's effect,
         * a failed Drop its error. Input taken while dragging belongs to
         * the drag and is not dispatched. dragdrop.c's call_lists are the
         * sequences, but for the data object's formats Windows reads twice
         * and queries before the loop, to publish them to other processes'
         * targets: no other process takes a drop here, so they are not read.
         */
        DoDragDrop: {
            sig: 'HRESULT DoDragDrop(LPDATAOBJECT pDataObj, LPDROPSOURCE pDropSource, '
                + 'DWORD dwOKEffects, LPDWORD pdwEffect)',
            /** @param {number[]} args */
            handler: async([data, source, allowed, effect])=>{
                if (!env.oleInitialized(env.currentThread()))
                {
                    return CO_E_NOTINITIALIZED;
                }
                if (wholeAddress(data) === 0 || wholeAddress(source) === 0
                    || wholeAddress(effect) === 0)
                {
                    return E_INVALIDARG;
                }
                const thread = env.callerThread();
                const answer = await dragAndDrop(wholeAddress(data), wholeAddress(source),
                    allowed >>> 0, thread);
                guest.set32(effect, answer.effect);
                return answer.hr;
            },
        },

        /**
         * What the data object's formats allow: an embedding ("Embedded
         * Object", "Embed Source", "FileName"), only a static picture, a link
         * ("Link Source"), or nothing.
         */
        OleQueryCreateFromData: {
            sig: 'HRESULT OleQueryCreateFromData(LPDATAOBJECT pSrcDataObject)',
            /** @param {number[]} args */
            handler: ([data])=>(wholeAddress(data) === 0 ? E_INVALIDARG
                : creatableFrom(wholeAddress(data), env.callerThread())),
        },
        OleQueryLinkFromData: {
            sig: 'HRESULT OleQueryLinkFromData(LPDATAOBJECT pSrcDataObject)',
            /** @param {number[]} args */
            handler: ([data])=>(wholeAddress(data) === 0 ? E_INVALIDARG
                : linkableFrom(wholeAddress(data), env.callerThread())),
        },

        /**
         * Data with nothing to embed is refused for its formats (DV_E_FORMATETC),
         * a picture as only static (OLE_E_STATIC); an embedding names another
         * application's server, which is not run here.
         */
        OleCreateFromData: {
            sig: 'HRESULT OleCreateFromData(LPDATAOBJECT pSrcDataObj, REFIID riid, '
                + 'DWORD renderopt, LPFORMATETC pFormatEtc, LPOLECLIENTSITE pClientSite, '
                + 'LPSTORAGE pStg, LPVOID *ppvObj)',
            /** @param {number[]} args */
            handler: async([data, , , , , storage, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, 0);
                if (wholeAddress(data) === 0 || wholeAddress(storage) === 0)
                {
                    return E_INVALIDARG;
                }
                const query = await creatableFrom(wholeAddress(data), env.callerThread());
                if (query === S_FALSE)
                {
                    return DV_E_FORMATETC;
                }
                if (query === OLE_S_STATIC)
                {
                    return OLE_E_STATIC;
                }
                util.sayOnce('OleCreateFromData', 'an embedded object\'s server is not run here');
                return REGDB_E_CLASSNOTREG;
            },
        },

        /**
         * Without "Link Source" there is no moniker to link through; with it,
         * the link's server is another application's.
         */
        OleCreateLinkFromData: {
            sig: 'HRESULT OleCreateLinkFromData(LPDATAOBJECT pSrcDataObj, REFIID riid, '
                + 'DWORD renderopt, LPFORMATETC pFormatEtc, LPOLECLIENTSITE pClientSite, '
                + 'LPSTORAGE pStg, LPVOID *ppvObj)',
            /** @param {number[]} args */
            handler: async([data, , , , , storage, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, 0);
                if (wholeAddress(data) === 0 || wholeAddress(storage) === 0)
                {
                    return E_INVALIDARG;
                }
                if ((await linkableFrom(wholeAddress(data), env.callerThread())) !== S_OK)
                {
                    return OLE_E_CANT_GETMONIKER;
                }
                util.sayOnce('OleCreateLinkFromData', 'a linked object\'s server is not run here');
                return REGDB_E_CLASSNOTREG;
            },
        },

        /**
         * The arguments and the format checked as ole2.c
         * test_OleCreateStaticFromData checks them. The data cache owns
         * the static picture once SetData accepts its medium.
         */
        OleCreateStaticFromData: {
            sig: 'HRESULT OleCreateStaticFromData(LPDATAOBJECT pSrcDataObj, REFIID iid, '
                + 'DWORD renderopt, LPFORMATETC pFormatEtc, LPOLECLIENTSITE pClientSite, '
                + 'LPSTORAGE pStg, LPVOID *ppvObj)',
            /** @param {number[]} args */
            handler: async([data, riid, renderopt, formatEtc, , storage, out])=>{
                if (wholeAddress(out) !== 0)
                {
                    guest.setPtr(out, 0);
                }
                if (wholeAddress(out) === 0 || wholeAddress(storage) === 0
                    || wholeAddress(data) === 0
                    || riid === 0)
                {
                    return E_INVALIDARG;
                }
                if ((renderopt >>> 0) !== OLERENDER.FORMAT || wholeAddress(formatEtc) === 0)
                {
                    util.sayOnce('OleCreateStaticFromData',
                        'only a picture of the format named is made');
                    return wholeAddress(formatEtc) === 0 ? E_INVALIDARG : DV_E_FORMATETC;
                }
                const cf = guest.u16(formatEtc);
                const clsid = STATIC_CLASSES.get(cf);
                if (!clsid || !env.defaultHandlers)
                {
                    return DV_E_CLIPFORMAT;
                }
                return makeStatic(wholeAddress(data), cf, clsid, wholeAddress(formatEtc),
                    wholeAddress(storage),
                    wholeAddress(riid), wholeAddress(out));
            },
        },

        /**
         * A copy of a clipboard handle in its format: the bytes of a global
         * block, a metafile picture with its metafile, an enhanced metafile.
         */
        OleDuplicateData: {
            sig: 'HGLOBAL OleDuplicateData(HANDLE hSrc, CLIPFORMAT cfFormat, UINT uiFlags)',
            /** @param {number[]} args */
            handler: ([handle, format])=>util.duplicate(handle >>> 0, format & 0xffff,
                env.callerThread()),
        },

        OleCreateFromFile: refuseWithOut(
            'HRESULT OleCreateFromFile(REFCLSID rclsid, LPCOLESTR lpszFileName, REFIID riid, '
                + 'DWORD renderopt, LPFORMATETC lpFormatEtc, LPOLECLIENTSITE pClientSite, '
                + 'LPSTORAGE pStg, LPVOID *ppvObj)', { answer: REGDB_E_CLASSNOTREG,
                why: 'an object embedded from a file needs its class\'s server or the packager' }),
        OleCreateLinkToFile: refuseWithOut(
            'HRESULT OleCreateLinkToFile(LPCOLESTR lpszFileName, REFIID riid, DWORD renderopt, '
                + 'LPFORMATETC lpFormatEtc, LPOLECLIENTSITE pClientSite, LPSTORAGE pStg, '
                + 'LPVOID *ppvObj)', { answer: REGDB_E_CLASSNOTREG,
                why: 'a linked object needs its source\'s server' }),
        OleCreateLink: refuseWithOut(
            'HRESULT OleCreateLink(LPMONIKER pmkLinkSrc, REFIID riid, DWORD renderopt, '
                + 'LPFORMATETC lpFormatEtc, LPOLECLIENTSITE pClientSite, LPSTORAGE pStg, '
                + 'LPVOID *ppvObj)', { answer: REGDB_E_CLASSNOTREG,
                why: 'a linked object needs its source\'s server' }),
        /**
         * An aggregated cache is handed out as its inner IUnknown and nothing
         * else (ole2.c test_data_cache).
         */
        CreateDataCache: {
            sig: 'HRESULT CreateDataCache(LPUNKNOWN pUnkOuter, REFCLSID rclsid, REFIID iid, '
                + 'LPVOID *ppv)',
            /** @param {number[]} args */
            handler: ([outer, rclsid, riid, out])=>{
                if (wholeAddress(out) === 0 || riid === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, 0);
                const iid = guest.guid(riid);
                if (wholeAddress(outer) !== 0 && iid !== IID_IUNKNOWN)
                {
                    return E_INVALIDARG;
                }
                const caches = env.dataCaches;
                const object = caches?.create(wholeAddress(outer),
                    rclsid === 0 ? GUID_NULL : guest.guid(rclsid));
                if (!caches || !object)
                {
                    return E_OUTOFMEMORY;
                }
                if (!object.interfaceFor(iid))
                {
                    object.release();
                    return E_NOINTERFACE;
                }
                guest.setPtr(out, env.publish(object, caches.primary(object, iid)));
                return S_OK;
            },
        },

        OleCreateDefaultHandler: {
            sig: 'HRESULT OleCreateDefaultHandler(REFCLSID clsid, LPUNKNOWN pUnkOuter, '
                + 'REFIID riid, LPVOID *lplpObj)',
            /** @param {number[]} args */
            handler: async([rclsid, outer, riid, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, 0);
                if (rclsid === 0 || riid === 0 || !env.defaultHandlers)
                {
                    return E_INVALIDARG;
                }
                return env.defaultHandlers.create(guest.guid(rclsid), wholeAddress(outer), 0, 0,
                    guest.guid(riid),
                    wholeAddress(out), env.callerThread());
            },
        },

        /**
         * The default handler over a server's own class factory: an
         * in-process server made at once unless the flags put it off.
         */
        OleCreateEmbeddingHelper: {
            sig: 'HRESULT OleCreateEmbeddingHelper(REFCLSID clsid, LPUNKNOWN pUnkOuter, '
                + 'DWORD flags, LPCLASSFACTORY pCF, REFIID riid, LPVOID *ppvObj)',
            /** @param {number[]} args */
            handler: async([rclsid, outer, flags, factory, riid, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, 0);
                if (rclsid === 0 || riid === 0 || !env.defaultHandlers)
                {
                    return E_INVALIDARG;
                }
                return env.defaultHandlers.create(guest.guid(rclsid), outer, flags >>> 0,
                    factory, guest.guid(riid), out, env.callerThread());
            },
        },
        // NULL on failure.
        OleGetIconOfClass: refuse('HGLOBAL OleGetIconOfClass(REFCLSID rclsid, LPOLESTR lpszLabel, '
            + 'BOOL fUseTypeAsLabel)', { why: 'no metafile of a class\'s icon is drawn here' }),
        OleConvertIStorageToOLESTREAM: refuse('HRESULT OleConvertIStorageToOLESTREAM('
            + 'LPSTORAGE pstg, LPOLESTREAM lpolestream)', { answer: CONVERT10_E_STG_NO_STD_STREAM,
            why: 'no OLE 1 stream is written from a storage' }),
        OleConvertOLESTREAMToIStorage: refuse('HRESULT OleConvertOLESTREAMToIStorage('
            + 'LPOLESTREAM lpolestream, LPSTORAGE pstg, const DVTARGETDEVICE *ptd)', {
            answer: CONVERT10_E_OLESTREAM_FMT, why: 'no OLE 1 stream is read into a storage' }),
    };
    return table;
}
