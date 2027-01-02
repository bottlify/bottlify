/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The OLE clipboard over user32's: a data object a program puts there with
 * OleSetClipboard, and the data object OleGetClipboard hands any reader.
 *
 * Windows puts the source's formats on the clipboard for rendering later,
 * each rendered when someone pastes it, through a hidden window that takes
 * WM_RENDERFORMAT. Nothing here sends that message, so the formats that are
 * global memory are rendered at once, as OleFlushClipboard would render
 * them: a program reading the clipboard through user32 sees them, and the
 * source is still asked for everything else through OleGetClipboard's
 * object while it is on the clipboard. That object is one per clipboard
 * state (clipboard.c test_consumer_refs): asked again before the clipboard
 * changes, it is the same object; it reaches the source only while the
 * source is the clipboard's, holding a reference from its first such call.
 */

import { publishEnumerator } from './enumerator.js';
import {
    DATADIR_GET, DVASPECT_CONTENT, FORMATETC, SLOT, STGMEDIUM, TYMED, createOleUtil,
} from './oleutil.js';
import { wholeAddress } from '../common/pointers.js';
import { struct, write } from '../../../system/layout.js';
import { bufferPort } from '../../../system/port.js';

const S_OK = 0;
const S_FALSE = 1;
const E_NOTIMPL = 0x80004001 | 0;
const E_FAIL = 0x80004005 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const E_INVALIDARG = 0x80070057 | 0;
const CO_E_NOTINITIALIZED = 0x800401f0 | 0;
const CLIPBRD_E_CANT_OPEN = 0x800401d0 | 0;
const CLIPBRD_E_CANT_EMPTY = 0x800401d1 | 0;
const CLIPBRD_E_CANT_CLOSE = 0x800401d4 | 0;
const DV_E_FORMATETC = 0x80040064 | 0;
const DV_E_TYMED = 0x80040069 | 0;
const DV_E_CLIPFORMAT = 0x8004006a | 0;
const OLE_E_ADVISENOTSUPPORTED = 0x80040003 | 0;
const DATA_S_SAMEFORMATETC = 0x00040130;
const STG_E_MEDIUMFULL = 0x80030070 | 0;

const IID_IDATAOBJECT = '{0000010E-0000-0000-C000-000000000046}';
const IID_IENUMFORMATETC = '{00000103-0000-0000-C000-000000000046}';
/** This layer's classes of the clipboard's data object and its format enumerator. */
const CLSID_CLIPBOARD_DATA = '{7b5b0b8e-1f8c-4b36-9d1c-2a6d4e4b0035}';
const CLSID_FORMAT_ENUMERATOR = '{7b5b0b8e-1f8c-4b36-9d1c-2a6d4e4b0034}';

/** How many formats user32's clipboard is read for, at most. */
const MAX_FORMATS = 256;
/**
 * The two formats OLE adds to user32's clipboard beside the rendered ones:
 * the window of the clipboard's owner, and the source's format list, which
 * clipboard.c test_cf_dataobject lays out: a header, then an entry a format.
 */
const CF_NAME_DATA_OBJECT = 'DataObject';
const CF_NAME_PRIVATE_DATA = 'Ole Private Data';
/** The list's header: 1 in `one`, and in `wide` where its entries are laid out at 64 bits. */
const PRIVATE_HEADER = struct([[null, 'u32'], ['size', 'u32'], ['one', 'u32'], ['count', 'u32'],
    [null, 'u32'], ['wide', 'u32']]);
/** An entry of it: a format, and whether it is the first with its clipboard format. */
const PRIVATE_ENTRY = struct([['format', FORMATETC], ['first', 'u32'], [null, 'u32', 2]]);

/** @typedef {import('./oleutil.js').FormatEtc} FormatEtc */

/** @param {import('./oleutil.js').OleEnv} env */
export function createClipboardFunctions(env){
    const util = createOleUtil(env);
    const { release } = util;
    const { guest } = env;
    const F = FORMATETC.at(guest.pointerSize);
    const M = STGMEDIUM.at(guest.pointerSize);
    const HEADER = PRIVATE_HEADER.at(guest.pointerSize);
    const ENTRY = PRIVATE_ENTRY.at(guest.pointerSize);

    /** @param {string} name @param {number[]} args @param {unknown} thread */
    const user32 = (name, args, thread)=>util.system('USER32.dll', name, args, thread);

    /**
     * The clipboard as OLE keeps it: the source on it, the formats it
     * offered, the thread that put it there, and which state it is in.
     */
    const board = {
        source: 0,
        /** @type {FormatEtc[]} */
        formats: [],
        /** @type {any} */
        owner: null,
        version: 0,
        /** @type {{ object: import('./objects.js').ComObject, version: number } | null} */
        reader: null,
    };

    /**
     * The formats on user32's clipboard, each in the medium it comes in.
     *
     * @param {unknown} thread
     * @returns {Promise<FormatEtc[]>}
     */
    const clipboardFormats = async thread=>{
        if (((await user32('OpenClipboard', [0], thread)) ?? 0) === 0)
        {
            return [];
        }
        // OLE's own formats describe the others, and are not offered.
        const own = [await util.registerFormat(CF_NAME_DATA_OBJECT, thread),
            await util.registerFormat(CF_NAME_PRIVATE_DATA, thread)];
        /** @type {FormatEtc[]} */
        const formats = [];
        let format = 0;
        while (formats.length < MAX_FORMATS)
        {
            format = ((await user32('EnumClipboardFormats', [format], thread)) ?? 0) >>> 0;
            if (format === 0)
            {
                break;
            }
            if (own.includes(format))
            {
                continue;
            }
            formats.push({ format, aspect: DVASPECT_CONTENT, lindex: -1,
                tymed: util.tymedOf(format) });
        }
        await user32('CloseClipboard', [], thread);
        return formats;
    };

    /**
     * Renders the source's global-memory formats onto the open clipboard,
     * each a block of its own the clipboard then owns.
     *
     * @param {number} data @param {FormatEtc[]} formats @param {unknown} thread
     */
    const render = async(data, formats, thread)=>{
        for (const format of formats)
        {
            if (util.tymedOf(format.format) !== TYMED.HGLOBAL
                || (format.tymed & TYMED.HGLOBAL) === 0 || format.aspect !== DVASPECT_CONTENT)
            {
                continue;
            }
            await util.withScratch(F.SIZE + M.SIZE, async block=>{
                const medium = block + F.SIZE;
                util.writeFormat(block, { format: format.format, aspect: DVASPECT_CONTENT,
                    lindex: -1, tymed: TYMED.HGLOBAL });
                const hr = (await env.callMethod(data, SLOT.DATA_GET, [block, medium], thread)) | 0;
                if (hr < 0)
                {
                    return;
                }
                let handle = 0;
                const value = guest.ptr(medium + M.value);
                const owner = guest.ptr(medium + M.pUnkForRelease);
                if (guest.u32(medium + M.tymed) === TYMED.HGLOBAL)
                {
                    // A medium someone else releases is theirs: the clipboard
                    // takes a copy.
                    handle = owner === 0 ? value : util.copyGlobal(value);
                }
                if (owner !== 0 || handle === 0)
                {
                    await env.releaseMedium(medium, thread);
                }
                if (handle !== 0
                    && ((await user32('SetClipboardData', [format.format, handle], thread)) ?? 0)
                        === 0)
                {
                    env.heap.free(handle);
                }
            });
        }
    };

    /**
     * Puts OLE's own formats on the open clipboard: the owner's window --
     * none, the clipboard being opened without one -- and the list of the
     * source's formats.
     *
     * @param {FormatEtc[]} formats @param {unknown} thread
     */
    const publishOwn = async(formats, thread)=>{
        const owner = await util.registerFormat(CF_NAME_DATA_OBJECT, thread);
        const listed = await util.registerFormat(CF_NAME_PRIVATE_DATA, thread);
        const size = HEADER.SIZE + formats.length * ENTRY.SIZE;
        /** @type {[number, Uint8Array][]} */
        const blocks = [[owner, new Uint8Array(guest.pointerSize)], [listed, new Uint8Array(size)]];
        const list = bufferPort(blocks[1][1], guest.pointerSize);
        write(list, 0, HEADER, 'size', size);
        write(list, 0, HEADER, 'one', 1);
        write(list, 0, HEADER, 'count', formats.length);
        write(list, 0, HEADER, 'wide', guest.pointerSize === 8 ? 1 : 0);
        formats.forEach((format, index)=>{
            const at = HEADER.SIZE + index * ENTRY.SIZE;
            write(list, at, F, 'cfFormat', format.format & 0xffff);
            write(list, at, F, 'dwAspect', format.aspect);
            write(list, at, F, 'lindex', format.lindex);
            write(list, at, F, 'tymed', format.tymed);
            const first = formats.findIndex(other=>other.format === format.format) === index;
            write(list, at, ENTRY, 'first', first ? 1 : 0);
        });
        for (const [format, bytes] of blocks)
        {
            const handle = format === 0 ? 0 : util.lend(bytes);
            if (handle !== 0
                && ((await user32('SetClipboardData', [format, handle], thread)) ?? 0) === 0)
            {
                env.heap.free(handle);
            }
        }
    };

    /**
     * Lets go of the source, as a flush or a new clipboard does; the reader
     * of the old state keeps what it took.
     *
     * @param {unknown} thread
     */
    const drop = async thread=>{
        const previous = board.source;
        board.source = 0;
        board.formats = [];
        board.owner = null;
        board.version++;
        if (previous !== 0)
        {
            await release(previous, thread);
        }
    };

    /**
     * The clipboard's data object for the state it is in now.
     *
     * @param {FormatEtc[]} formats @param {number} source
     */
    const makeReader = (formats, source)=>{
        const state = { source, held: 0 };
        /** The source while it is the clipboard's, held from the first call that needs it. */
        const delegate = async(/** @type {unknown} */ thread)=>{
            if (state.held !== 0)
            {
                return state.held;
            }
            if (state.source !== 0 && state.source === board.source)
            {
                await env.callMethod(state.source, SLOT.ADD_REF, [], thread);
                state.held = state.source;
                return state.held;
            }
            state.source = 0;
            return 0;
        };
        /**
         * A format checked as QueryGetData checks it, against what this state
         * offers: the answer, and the format found. The medium is not
         * looked at (clipboard.c test_get_clipboard: TYMED_FILE of a global
         * format is S_OK); GetData looks at it.
         *
         * @param {number} at
         * @returns {{ hr: number, wanted: FormatEtc, offered?: FormatEtc }}
         */
        const check = at=>{
            const wanted = util.readFormat(at);
            const offered = formats.find(format=>format.format === wanted.format);
            if (wanted.lindex !== -1 || wanted.aspect !== DVASPECT_CONTENT)
            {
                return { hr: DV_E_FORMATETC, wanted };
            }
            if (wanted.format === 0 || !offered)
            {
                return { hr: DV_E_CLIPFORMAT, wanted };
            }
            return { hr: S_OK, wanted, offered };
        };
        /**
         * GetData's and GetDataHere's check: QueryGetData's, a format not
         * offered being DV_E_FORMATETC, then the medium.
         *
         * @param {number} at
         */
        const checkMedium = at=>{
            const { hr, wanted, offered } = check(at);
            if (hr < 0 || !offered)
            {
                return { hr: hr === DV_E_CLIPFORMAT ? DV_E_FORMATETC : hr, wanted };
            }
            return { hr: (offered.tymed & wanted.tymed) === 0 ? DV_E_TYMED : S_OK, wanted };
        };
        /**
         * The clipboard's own handle of a format, read through user32.
         *
         * @param {number} format @param {unknown} thread
         * @returns {Promise<number>} the handle, or a failure below zero
         */
        const clipboardHandle = async(format, thread)=>{
            const opened = await user32('OpenClipboard', [0], thread);
            if (opened === null)
            {
                return DV_E_FORMATETC;
            }
            if (opened === 0)
            {
                return CLIPBRD_E_CANT_OPEN;
            }
            const handle = ((await user32('GetClipboardData', [format], thread)) ?? 0) >>> 0;
            await user32('CloseClipboard', [], thread);
            return handle === 0 ? DV_E_FORMATETC : handle;
        };
        return env.makeObject(CLSID_CLIPBOARD_DATA, {
            interfaces: [{
                id: IID_IDATAOBJECT,
                methods: [
                    {
                        sig: 'HRESULT GetData(FORMATETC *pformatetcIn, STGMEDIUM *pmedium)',
                        name: 'GetData',
                        invoke: async(_self, [format, medium])=>{
                            if (format === 0 || medium === 0)
                            {
                                return E_INVALIDARG;
                            }
                            guest.fill(medium, 0, M.SIZE);
                            const thread = env.callerThread();
                            const source_ = await delegate(thread);
                            if (source_ !== 0)
                            {
                                // The source is asked whatever the format; what
                                // it refuses is answered as the formats it
                                // offered say (clipboard.c test_get_clipboard:
                                // CF_RIFF, TYMED_FILE), and otherwise as it did.
                                const hr = (await env.callMethod(source_, SLOT.DATA_GET,
                                    [format, medium], thread)) | 0;
                                const offered = hr < 0 ? checkMedium(format).hr
                                    : S_OK;
                                return offered < 0 ? offered : hr;
                            }
                            const { hr, wanted } = checkMedium(format);
                            if (hr < 0)
                            {
                                return hr;
                            }
                            const handle = await clipboardHandle(wanted.format, thread);
                            if (handle < 0)
                            {
                                return handle;
                            }
                            const copy = await util.duplicate(handle, wanted.format, thread);
                            if (copy === 0)
                            {
                                const tymed = util.tymedOf(wanted.format);
                                return tymed === TYMED.HGLOBAL ? E_OUTOFMEMORY : DV_E_FORMATETC;
                            }
                            guest.set32(medium + M.tymed, util.tymedOf(wanted.format));
                            write(guest, medium, M, 'value', copy);
                            return S_OK;
                        },
                    },
                    {
                        sig: 'HRESULT GetDataHere(FORMATETC *pformatetc, STGMEDIUM *pmedium)',
                        name: 'GetDataHere',
                        invoke: async(_self, [format, medium])=>{
                            if (format === 0 || medium === 0)
                            {
                                return E_INVALIDARG;
                            }
                            const thread = env.callerThread();
                            const source_ = await delegate(thread);
                            if (source_ !== 0)
                            {
                                return (await env.callMethod(source_, SLOT.DATA_GET_HERE,
                                    [format, medium], thread)) | 0;
                            }
                            const { hr, wanted } = checkMedium(format);
                            if (hr < 0)
                            {
                                return hr;
                            }
                            const target = guest.ptr(medium + M.value);
                            if (guest.u32(medium + M.tymed) !== TYMED.HGLOBAL
                                || util.tymedOf(wanted.format) !== TYMED.HGLOBAL)
                            {
                                return DV_E_TYMED;
                            }
                            const handle = await clipboardHandle(wanted.format, thread);
                            if (handle < 0)
                            {
                                return handle;
                            }
                            const from = util.globalBytes(handle);
                            const to = util.globalBytes(target);
                            if ((from?.size ?? 0) > (to?.size ?? 0))
                            {
                                return STG_E_MEDIUMFULL;
                            }
                            if (from && to && from.size !== 0)
                            {
                                guest.copy(to.at, from.at, from.size);
                            }
                            return S_OK;
                        },
                    },
                    {
                        sig: 'HRESULT QueryGetData(FORMATETC *pformatetc)',
                        name: 'QueryGetData',
                        invoke: (_self, [format])=>(format === 0 ? E_INVALIDARG
                            : check(format).hr),
                    },
                    {
                        sig: 'HRESULT GetCanonicalFormatEtc(FORMATETC *pformatectIn, FORMATETC '
                            + '*pformatetcOut)',
                        name: 'GetCanonicalFormatEtc',
                        invoke: (_self, [format, out])=>{
                            if (format === 0 || out === 0)
                            {
                                return E_INVALIDARG;
                            }
                            guest.copy(out, format, F.SIZE);
                            guest.setPtr(out + F.ptd, 0);
                            return DATA_S_SAMEFORMATETC;
                        },
                    },
                    { sig: 'HRESULT SetData(FORMATETC *pformatetc, STGMEDIUM *pmedium, BOOL '
                            + 'fRelease)',
                    name: 'SetData', invoke: ()=>E_NOTIMPL },
                    {
                        sig: 'HRESULT EnumFormatEtc(DWORD dwDirection, IEnumFORMATETC '
                            + '**ppenumFormatEtc)',
                        name: 'EnumFormatEtc',
                        invoke: (_self, [direction, out])=>{
                            if (out === 0)
                            {
                                return E_INVALIDARG;
                            }
                            guest.setPtr(out, 0);
                            if ((direction >>> 0) !== DATADIR_GET)
                            {
                                return E_NOTIMPL;
                            }
                            return publishEnumerator(env, { clsid: CLSID_FORMAT_ENUMERATOR,
                                iid: IID_IENUMFORMATETC, size: F.SIZE }, {
                                items: formats,
                                write: (at, item)=>{
                                    util.writeFormat(at, item);
                                    return true;
                                },
                            }, out);
                        },
                    },
                    { sig: 'HRESULT DAdvise(FORMATETC *pformatetc, DWORD advf, IAdviseSink '
                            + '*pAdvSink, DWORD *pdwConnection)',
                    name: 'DAdvise', invoke: ()=>OLE_E_ADVISENOTSUPPORTED },
                    { sig: 'HRESULT DUnadvise(DWORD dwConnection)',
                        name: 'DUnadvise', invoke: ()=>OLE_E_ADVISENOTSUPPORTED },
                    { sig: 'HRESULT EnumDAdvise(IEnumSTATDATA **ppenumAdvise)',
                        name: 'EnumDAdvise', invoke: ()=>OLE_E_ADVISENOTSUPPORTED },
                ],
            }],
            // The source is let go of inside the last Release, waited for.
            lastRelease: async()=>{
                const held = state.held;
                state.held = 0;
                if (held !== 0)
                {
                    await release(held, env.callerThread());
                }
            },
            destroy: ()=>{
                if (state.held !== 0)
                {
                    void release(state.held, env.callerThread());
                }
            },
        });
    };

    const table = {
        /**
         * Only inside OleInitialize (clipboard.c test_set_clipboard). The
         * clipboard is emptied and the source, held with a reference, put on
         * it with its global-memory formats rendered; NULL leaves it empty.
         */
        OleSetClipboard: {
            sig: 'HRESULT OleSetClipboard(LPDATAOBJECT pDataObj)',
            /** @param {number[]} args */
            handler: async([data])=>{
                if (!env.oleInitialized(env.currentThread()))
                {
                    return CO_E_NOTINITIALIZED;
                }
                const thread = env.callerThread();
                const opened = await user32('OpenClipboard', [0], thread);
                if (opened === 0)
                {
                    return CLIPBRD_E_CANT_OPEN;
                }
                if (opened === null)
                {
                    util.sayOnce('OleSetClipboard', 'no user32 clipboard: the data object is'
                        + ' this process\'s alone');
                }
                else if (((await user32('EmptyClipboard', [], thread)) ?? 0) === 0)
                {
                    await user32('CloseClipboard', [], thread);
                    return CLIPBRD_E_CANT_EMPTY;
                }
                await drop(thread);
                if (wholeAddress(data) !== 0)
                {
                    await env.callMethod(wholeAddress(data), SLOT.ADD_REF, [], thread);
                    board.source = wholeAddress(data);
                    board.owner = thread;
                    board.formats = await util.formatsOf(wholeAddress(data), thread);
                    if (opened !== null)
                    {
                        await render(wholeAddress(data), board.formats, thread);
                        await publishOwn(board.formats, thread);
                    }
                }
                if (opened !== null && ((await user32('CloseClipboard', [], thread)) ?? 0) === 0)
                {
                    return CLIPBRD_E_CANT_CLOSE;
                }
                return S_OK;
            },
        },

        /**
         * The clipboard's data object, whether COM is initialised or not
         * (test_get_clipboard_uninitialized); the same one until the
         * clipboard changes.
         */
        OleGetClipboard: {
            sig: 'HRESULT OleGetClipboard(LPDATAOBJECT *ppDataObj)',
            /** @param {number[]} args */
            handler: async([out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, 0);
                let object = board.reader?.version === board.version
                    && !board.reader.object.destroyed ? board.reader.object : null;
                if (object)
                {
                    object.addRef();
                }
                else
                {
                    const formats = board.source !== 0 ? [...board.formats]
                        : await clipboardFormats(env.callerThread());
                    object = makeReader(formats, board.source);
                    if (!object)
                    {
                        return E_OUTOFMEMORY;
                    }
                    board.reader = { object, version: board.version };
                }
                const pointer = env.publish(object, IID_IDATAOBJECT);
                if (pointer === 0)
                {
                    object.release();
                    return E_OUTOFMEMORY;
                }
                guest.setPtr(out, pointer);
                return S_OK;
            },
        },

        /**
         * The source's formats stay on the clipboard as they were rendered
         * and the source is let go of; a thread outside any apartment is
         * refused (test_get_clipboard_uninitialized).
         */
        OleFlushClipboard: {
            sig: 'HRESULT OleFlushClipboard(void)',
            handler: async()=>{
                if (!env.currentThread()?.ole32)
                {
                    return E_FAIL;
                }
                if (board.source !== 0)
                {
                    await drop(env.callerThread());
                }
                return S_OK;
            },
        },

        OleIsCurrentClipboard: {
            sig: 'HRESULT OleIsCurrentClipboard(LPDATAOBJECT pDataObject)',
            /** @param {number[]} args */
            handler: ([data])=>(wholeAddress(data) !== 0 && wholeAddress(data) === board.source
                ? S_OK : S_FALSE),
        },
    };

    return {
        table,
        /**
         * The last OleUninitialize of the thread that put the source on the
         * clipboard: the source goes, its rendered formats stay.
         *
         * @param {any} thread
         * @returns {Promise<unknown> | null}
         */
        uninitialize: thread=>(board.source !== 0 && board.owner === thread
            ? drop(env.callerThread()) : null),
    };
}
