/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * URL monikers: the names urlmon gives what a URL locates, and the binding
 * that hands the bytes there to a program's IBindStatusCallback.
 *
 * An ActiveX control that loads its content by URL - Flash Player, a
 * WebBrowser - names even a file on the local disk this way
 * (file:///C|/...), registers its callback in a bind context and binds the
 * moniker to a stream. A `file:` URL, or a plain path, binds to the file the
 * volume holds, through the same stream SHCreateStreamOnFileW opens. Nothing
 * here reaches a network: another scheme is answered as a resource not
 * found, through the callback as urlmon reports a failed download, and said
 * once.
 *
 * A bind the callback asks to be asynchronous (BINDF_ASYNCHRONOUS) answers
 * MK_S_ASYNCHRONOUS once OnStartBinding has been told, and the rest - the
 * progress, the data, OnStopBinding - comes later from the thread's message
 * loop, through a hidden window posted to, as urlmon delivers it: a program
 * sets up its state for the bind after the call returns. A synchronous bind
 * tells the callback everything inside the call and answers the stream.
 */

import { guestBytesEqual } from '../../../system/port.js';
import { pathFromFileUrl } from '../shlwapi/path.js';
import { wholeAddress } from '../common/pointers.js';
import { guidBytes } from '../../../system/guid.js';
import { FORMATETC, STGMEDIUM } from '../ole32/oleutil.js';
import { SECURITY_ATTRIBUTES } from '../common/security-attributes.js';
import { statstgLayout } from '../common/statstg.js';
import { GUID, struct } from '../../../system/layout.js';
import { partsOf } from '../../../system/signature.js';

const S_OK = 0;
const S_FALSE = 1;
const E_NOTIMPL = 0x80004001 | 0;
const E_NOINTERFACE = 0x80004002 | 0;
const E_ABORT = 0x80004004 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const MK_S_ASYNCHRONOUS = 0x000401e8;
const MK_S_REDUCED_TO_SELF = 0x000401e2;
const MK_E_NOINVERSE = 0x800401ec | 0;
const MK_E_UNAVAILABLE = 0x800401e3 | 0;
const INET_E_RESOURCE_NOT_FOUND = 0x800c0005 | 0;
const INET_E_DOWNLOAD_FAILURE = 0x800c0008 | 0;

const CLSID_STD_URL_MONIKER = '{79EAC9E0-BAF9-11CE-8C82-00AA004BA90B}';
const IID_IMONIKER = '{0000000F-0000-0000-C000-000000000046}';
const IID_IPERSIST = '{0000010C-0000-0000-C000-000000000046}';
const IID_IPERSISTSTREAM = '{00000109-0000-0000-C000-000000000046}';
const IID_IASYNCMONIKER = '{79EAC9D3-BAF9-11CE-8C82-00AA004BA90B}';
const IID_IBINDING = '{79EAC9C0-BAF9-11CE-8C82-00AA004BA90B}';
const IID_IBINDSTATUSCALLBACK = '{79EAC9C1-BAF9-11CE-8C82-00AA004BA90B}';
const IID_ISTREAM = '{0000000C-0000-0000-C000-000000000046}';

/** MKSYS_URLMONIKER: what IsSystemMoniker names a URL moniker. */
const MKSYS_URLMONIKER = 6;
/** The object parameter a bind context holds the callback under. */
const BSCB_HOLDER = '_BSCB_Holder_';

const BINDF_ASYNCHRONOUS = 0x1;
const BSCF_FIRSTDATANOTIFICATION = 0x1;
const BSCF_LASTDATANOTIFICATION = 0x4;
const BSCF_DATAFULLYAVAILABLE = 0x8;
const BINDSTATUS_BEGINDOWNLOADDATA = 4;
const BINDSTATUS_ENDDOWNLOADDATA = 6;
const BINDSTATUS_CACHEFILENAMEAVAILABLE = 14;
const TYMED_NULL = 0;
const TYMED_HGLOBAL = 1;
const TYMED_FILE = 2;
const TYMED_ISTREAM = 4;
const TYMED_ISTORAGE = 8;
const DV_E_TYMED = 0x80040069 | 0;
const GMEM_MOVEABLE = 0x2;
const DVASPECT_CONTENT = 1;
const STGM_READ = 0;
const STGM_SHARE_DENY_WRITE = 0x20;
/** BINDINFO as Internet Explorer 6 and later lay it out. */
/** BINDINFO (urlmon.h): its strings, medium, attributes and pUnk at the process's width. */
const BINDINFO = struct([['cbSize', 'u32'], ['szExtraInfo', 'ptr'], ['stgmedData', STGMEDIUM],
    ['grfBindInfoF', 'u32'], ['dwBindVerb', 'u32'], ['szCustomVerb', 'ptr'],
    ['cbstgmedData', 'u32'], ['dwOptions', 'u32'], ['dwOptionsFlags', 'u32'],
    ['dwCodePage', 'u32'], ['securityAttributes', SECURITY_ATTRIBUTES], ['iid', GUID],
    ['pUnk', 'ptr'], ['dwReserved', 'u32']]);
const WM_USER = 0x400;
const WM_NCDESTROY = 0x82;

/** IUnknown's three, then: */
const SLOT = Object.freeze({
    RELEASE: 2,
    // IBindCtx
    REGISTER_OBJECT_PARAM: 9, GET_OBJECT_PARAM: 10, REVOKE_OBJECT_PARAM: 12,
    // IUnknown
    QUERY_INTERFACE: 0, ADD_REF: 1,
    // IBindStatusCallback
    ON_START_BINDING: 3, ON_PROGRESS: 6, ON_STOP_BINDING: 7, GET_BIND_INFO: 8,
    ON_DATA_AVAILABLE: 9,
    // IStream
    STAT: 12,
});

/**
 * A URL as urlmon keeps it: a path of the local disk made a `file:` URL, any
 * other string kept as written; one with no scheme of its own taken relative
 * to the context's, as a link in a page is.
 *
 * @param {string} url @param {string | null} context
 */
export function canonicalUrl(url, context){
    if (/^[a-z]:[\\/]/i.test(url) || url.startsWith('\\\\'))
    {
        return `file:///${url.replace(/\\/g, '/')}`;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || context === null)
    {
        return url;
    }
    const base = context.slice(0, context.lastIndexOf('/') + 1);
    return url.startsWith('/') ? `${base.slice(0, base.indexOf('/', base.indexOf('//') + 2))}${url}`
        : `${base}${url}`;
}

/**
 * The path of the local disk a `file:` URL names, as PathCreateFromUrl reads
 * it (file:///C|/..., file://\C|\... as a program joins one onto a path), or
 * null for another scheme.
 *
 * @param {string} url
 */
export const fileUrlPath = url=>pathFromFileUrl(url, code=>String.fromCharCode(code));

// Constant interface IDs shared by every bind in this realm.
const streamId = guidBytes(IID_ISTREAM);
const callbackId = guidBytes(IID_IBINDSTATUSCALLBACK);
const urlClass = guidBytes(CLSID_STD_URL_MONIKER);
const asyncId = guidBytes(IID_IASYNCMONIKER);

/**
 * @typedef {Object} UrlmonHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => unknown }} heap
 * @property {{ publish: (object: any, interfaceId: string) => number }} vtables
 * @property {(clsid: string, definition: import('../ole32/objects.js').ComClassDefinition)
 *     => any} makeObject  an object of ours, holding one reference
 * @property {(entry: number, args: number[], thread?: unknown) => Promise<number>} call
 *     guest code at `entry`, on the calling thread
 * @property {() => unknown} callerThread
 * @property {(library: string, name: string, args: number[], thread?: unknown)
 *     => number | Promise<number> | null} system  another library's export
 * @property {{ create: (handler: (message: number) => number | Promise<number>,
 *     thread: unknown) => number | Promise<number>,
 *     post: (window: number, message: number) => unknown }} [window]
 *     a hidden window on `thread`, whose posted messages run `handler`
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * @param {UrlmonHost} host
 */
export function createUrlMonikers(host){
    const { guest } = host;
    const P = guest.pointerSize;
    const F = FORMATETC.at(P);
    const M = STGMEDIUM.at(P);
    const B = BINDINFO.at(P);
    const STAT = statstgLayout(P);
    /** A pointer out, where the caller gave one. @param {number} at @param {number} value */
    const pointerOut = (at, value)=>{
        if (at !== 0)
        {
            guest.setPtr(at, value);
        }
    };
    /**
     * @param {number} pointer @param {number} slot @param {number[]} args @param {unknown} thread
     */
    const callMethod = async(pointer, slot, args, thread)=>
        (await host.call(guest.method(pointer, slot), [wholeAddress(pointer), ...args],
            thread)) | 0;
    /** @param {number} pointer @param {unknown} thread */
    const release = (pointer, thread)=>(pointer === 0 ? Promise.resolve(0)
        : callMethod(pointer, SLOT.RELEASE, [], thread));
    /**
     * Guest memory for the length of `body`, zeroed or initialized with text.
     *
     * @template T
     * @param {number} size @param {(at: number) => Promise<T>} body @param {T} failed
     * @param {string} [text]
     */
    const lend = async(size, body, failed, text)=>{
        const at = wholeAddress(host.heap.allocate(size));
        if (at === 0)
        {
            return failed;
        }
        try
        {
            if (text === undefined)
            {
                guest.fill(at, 0, size);
            }
            else
            {
                guest.writeWide(at, text);
            }
            return await body(at);
        }
        finally
        {
            host.heap.free(at);
        }
    };
    /** @param {string} text @param {(at: number) => Promise<number>} body */
    const lendWide = (text, body)=>lend((text.length + 1) * 2, body, E_OUTOFMEMORY, text);
    /** @type {Set<string>} */
    const said = new Set();
    /** @param {string} api @param {string} detail */
    const diverge = (api, detail)=>{
        if (!said.has(`${api}\0${detail}`))
        {
            said.add(`${api}\0${detail}`);
            host.divergence?.(api, detail);
        }
    };

    /** The URL monikers made here, by their IMoniker pointer. @type {Map<number, string>} */
    const urls = new Map();


    /**
     * The callback a bind context holds, as IBindStatusCallback, holding a
     * reference; 0 when it holds none.
     *
     * @param {number} context @param {unknown} thread
     */
    const callbackOf = (context, thread)=>lendWide(BSCB_HOLDER, name=>lend(P, async out=>{
        const hr = await callMethod(context, SLOT.GET_OBJECT_PARAM, [name, out], thread);
        const unknown = hr >= 0 ? guest.ptr(out) : 0;
        if (unknown === 0)
        {
            return 0;
        }
        const found = await lend(16 + P, async at=>{
            guest.setBytes(at, callbackId);
            const answer = await callMethod(unknown, SLOT.QUERY_INTERFACE, [at, at + 16], thread);
            return answer >= 0 ? guest.ptr(at + 16) : 0;
        }, 0);
        await release(unknown, thread);
        return found;
    }, 0));

    /** IBinding: what a callback is handed to abort a bind with. */
    const makeBinding = ()=>{
        const state = { aborted: false };
        const object = createBinding(state);
        return { state, pointer: host.vtables.publish(object, IID_IBINDING) };
    };
    /** @type {(state: { aborted: boolean }) => any} */
    let createBinding = ()=>null;

    /**
     * Opens what a URL names as a stream, holding one reference, or answers
     * why it cannot.
     *
     * @param {string} url @param {unknown} thread
     * @returns {Promise<{ hr: number, stream: number, path: string | null }>}
     */
    const openStream = async(url, thread)=>{
        const path = fileUrlPath(url);
        if (path === null)
        {
            diverge('URL moniker', `${url.split(':')[0]}: is not fetched here: answered as a`
                + ' resource not found');
            return { hr: INET_E_RESOURCE_NOT_FOUND, stream: 0, path };
        }
        const opened = await lendWide(path, name=>lend(P, async out=>{
            const hr = (await host.system('SHLWAPI.dll', 'SHCreateStreamOnFileW',
                [name, STGM_READ | STGM_SHARE_DENY_WRITE, out], thread) ?? E_NOTIMPL) | 0;
            return hr >= 0 ? guest.ptr(out) : 0;
        }, 0));
        return opened === 0 ? { hr: INET_E_RESOURCE_NOT_FOUND, stream: 0, path }
            : { hr: S_OK, stream: opened, path };
    };

    /** @param {number} stream @param {unknown} thread */
    const sizeOf = (stream, thread)=>lend(STAT.SIZE_OF, async at=>{
        // STATFLAG_NONAME: the size alone, no name to free.
        const hr = await callMethod(stream, SLOT.STAT, [at, 1], thread);
        return hr >= 0 ? guest.u32(at + STAT.SIZE) : 0;
    }, 0);

    /**
     * What a bind tells its callback after OnStartBinding: where the file is,
     * the data in one notification, and the end - or, for a URL that could not
     * be opened or a bind aborted, the end alone with why.
     *
     * @param {{ callback: number, binding: { state: { aborted: boolean }, pointer: number },
     *     url: string, opened: { hr: number, stream: number, path: string | null } }} bind
     * @param {unknown} thread
     */
    const finish = async({ callback, binding, url, opened }, thread)=>{
        try
        {
            let hr = binding.state.aborted ? E_ABORT : opened.hr;
            if (hr >= 0)
            {
                const size = await sizeOf(opened.stream, thread);
                const progress = (/** @type {number} */ code, /** @type {string} */ text)=>
                    lendWide(text, at=>callMethod(callback, SLOT.ON_PROGRESS,
                        [size, size, code, at], thread));
                await progress(BINDSTATUS_CACHEFILENAMEAVAILABLE, opened.path ?? url);
                await progress(BINDSTATUS_BEGINDOWNLOADDATA, url);
                await progress(BINDSTATUS_ENDDOWNLOADDATA, url);
                if (!binding.state.aborted)
                {
                    await lend(F.SIZE + M.SIZE, async at=>{
                        // FORMATETC { cfFormat 0, ptd null, dwAspect, lindex -1, tymed },
                        // then STGMEDIUM { tymed, pstm, pUnkForRelease null }.
                        const medium = at + F.SIZE;
                        guest.set32(at + F.dwAspect, DVASPECT_CONTENT);
                        guest.set32(at + F.lindex, -1);
                        guest.set32(at + F.tymed, TYMED_ISTREAM);
                        guest.set32(medium + M.tymed, TYMED_ISTREAM);
                        guest.setPtr(medium + M.value, opened.stream);
                        const flags = BSCF_FIRSTDATANOTIFICATION | BSCF_LASTDATANOTIFICATION
                            | BSCF_DATAFULLYAVAILABLE;
                        return callMethod(callback, SLOT.ON_DATA_AVAILABLE,
                            [flags, size, at, medium], thread);
                    }, 0);
                }
                hr = binding.state.aborted ? E_ABORT : S_OK;
            }
            await callMethod(callback, SLOT.ON_STOP_BINDING, [hr, 0], thread);
        }
        finally
        {
            await release(opened.stream, thread);
            await release(binding.pointer, thread);
            await release(callback, thread);
        }
    };

    /** @typedef {Parameters<typeof finish>[0]} PendingBind */
    /** @typedef {{ hwnd: number, pending: PendingBind[] | null }} Delivery */
    /** @type {WeakMap<object, Delivery>} */
    const threadWindows = new WeakMap();
    /** @type {Map<unknown, Delivery>} */
    const windowsById = new Map();

    // The window handler must not capture the thread or the first bind.
    /** @param {Delivery} window */
    const handlerFor = window=>async(/** @type {number} */ message)=>{
        const thread = host.callerThread();
        const destroyed = message === WM_NCDESTROY;
        if (destroyed)
        {
            window.hwnd = 0;
            if (thread && typeof thread === 'object' && threadWindows.get(thread) === window)
            {
                threadWindows.delete(thread);
            }
            else if (windowsById.get(thread) === window)
            {
                windowsById.delete(thread);
            }
        }
        const due = window.pending;
        if (due && (destroyed || message === WM_USER))
        {
            window.pending = null;
            let failure;
            for (const bind of due)
            {
                if (destroyed)
                {
                    bind.binding.state.aborted = true;
                }
                try
                {
                    await finish(bind, thread);
                }
                catch (e){
                    failure ??= e;
                }
            }
            if (failure)
            {
                throw failure;
            }
        }
        return 0;
    };

    /**
     * @param {unknown} thread @param {PendingBind} bind
     * @returns {Promise<boolean>} false where there is no window to post to
     */
    const later = async(thread, bind)=>{
        if (!host.window)
        {
            return false;
        }
        const object = thread && typeof thread === 'object' ? thread : null;
        let window = object ? threadWindows.get(object) : windowsById.get(thread);
        if (!window?.hwnd)
        {
            window = { hwnd: 0, pending: null };
            window.hwnd = (await host.window.create(handlerFor(window), thread)) >>> 0;
            if (window.hwnd === 0)
            {
                return false;
            }
            if (object)
            {
                threadWindows.set(object, window);
            }
            else
            {
                windowsById.set(thread, window);
            }
        }
        const due = window.pending ??= [];
        due.push(bind);
        const posted = host.window.post(window.hwnd, WM_USER);
        if (posted === 0 || posted === false)
        {
            // This window is gone. Detach first so a delayed message or a
            // reentrant callback cannot take the same binds a second time.
            due.pop();
            window.pending = null;
            if (object)
            {
                threadWindows.delete(object);
            }
            else
            {
                windowsById.delete(thread);
            }
            for (const pending of due)
            {
                await finish(pending, thread);
            }
            return false;
        }
        return true;
    };

    /**
     * IMoniker::BindToStorage on a URL moniker.
     *
     * @param {string} url @param {number[]} args
     */
    const bindToStorage = async(url, [context, , iidAt, out])=>{
        const thread = host.callerThread();
        pointerOut(out, 0);
        if (!guestBytesEqual(guest.foldBytes, iidAt, streamId))
        {
            diverge('IMoniker::BindToStorage', 'a URL moniker binds to a stream alone');
            return E_NOINTERFACE;
        }
        const callback = context === 0 ? 0 : await callbackOf(context, thread);
        if (callback === 0)
        {
            const opened = await openStream(url, thread);
            pointerOut(out, opened.stream);
            return opened.hr;
        }
        // GetBindInfo's DWORD flags, then the BINDINFO at a pointer's alignment.
        const bindFlags = await lend(8 + B.SIZE, async at=>{
            guest.set32(at + 8 + B.cbSize, B.SIZE);
            await callMethod(callback, SLOT.GET_BIND_INFO, [at, at + 8], thread);
            return guest.u32(at);
        }, 0);
        const binding = makeBinding();
        await callMethod(callback, SLOT.ON_START_BINDING, [0, binding.pointer], thread);
        const opened = await openStream(url, thread);
        const bind = { callback, binding, url, opened };
        if ((bindFlags & BINDF_ASYNCHRONOUS) !== 0 && await later(thread, bind))
        {
            return MK_S_ASYNCHRONOUS;
        }
        // Handed to the caller as well, with a reference of its own.
        if (opened.stream !== 0)
        {
            await callMethod(opened.stream, SLOT.ADD_REF, [], thread);
            pointerOut(out, opened.stream);
        }
        await finish(bind, thread);
        return opened.hr;
    };

    /**
     * The IMoniker methods after IUnknown's, in vtable order, of the moniker
     * whose URL `urlOf` answers.
     *
     * @param {() => string} urlOf @param {() => number} self
     * @returns {import('../ole32/objects.js').ComMethod[]}
     */
    const monikerMethods = (urlOf, self)=>{
        /** @type {(sig: string, invoke: (args: number[]) => number | Promise<number>)
         *     => import('../ole32/objects.js').ComMethod} */
        const method = (sig, invoke)=>({ sig, name: partsOf(sig).name,
            invoke: (_, args)=>invoke(args) });
        /** @param {string} sig @param {number} answer */
        const refused = (sig, answer)=>method(sig, ()=>{
            diverge(`IMoniker::${partsOf(sig).name}`, 'a URL moniker does not answer it here');
            return answer;
        });
        return [
            method('HRESULT GetClassID(CLSID *pClassID)', ([out])=>{
                guest.setBytes(out, urlClass);
                return S_OK;
            }),
            method('HRESULT IsDirty(void)', ()=>S_FALSE),
            refused('HRESULT Load(IStream *pStm)', E_NOTIMPL),
            refused('HRESULT Save(IStream *pStm, BOOL fClearDirty)', E_NOTIMPL),
            refused('HRESULT GetSizeMax(ULARGE_INTEGER *pcbSize)', E_NOTIMPL),
            refused('HRESULT BindToObject(IBindCtx *pbc, IMoniker *pmkToLeft, REFIID '
                + 'riidResult, void **ppvResult)', E_NOTIMPL),
            method('HRESULT BindToStorage(IBindCtx *pbc, IMoniker *pmkToLeft, REFIID riid, '
                + 'void **ppvObj)', args=>bindToStorage(urlOf(), args)),
            method('HRESULT Reduce(IBindCtx *pbc, DWORD dwReduceHowFar, IMoniker '
                + '**ppmkToLeft, IMoniker **ppmkReduced)', async([, , , out])=>{
                await callMethod(self(), SLOT.ADD_REF, [], host.callerThread());
                pointerOut(out, self());
                return MK_S_REDUCED_TO_SELF;
            }),
            refused('HRESULT ComposeWith(IMoniker *pmkRight, BOOL fOnlyIfNotGeneric, IMoniker '
                + '**ppmkComposite)', E_NOTIMPL),
            method('HRESULT Enum(BOOL fForward, IEnumMoniker **ppenumMoniker)', ([, out])=>{
                pointerOut(out, 0);
                return S_OK;
            }),
            method('HRESULT IsEqual(IMoniker *pmkOtherMoniker)',
                ([other])=>(urls.get(other) === urlOf() ? S_OK
                    : S_FALSE)),
            method('HRESULT Hash(DWORD *pdwHash)', ([out])=>{
                let hash = 0;
                for (const unit of urlOf())
                {
                    hash = (Math.imul(hash, 31) + unit.charCodeAt(0)) | 0;
                }
                guest.set32(out, hash);
                return S_OK;
            }),
            method('HRESULT IsRunning(IBindCtx *pbc, IMoniker *pmkToLeft, IMoniker '
                + '*pmkNewlyRunning)', ()=>S_FALSE),
            method('HRESULT GetTimeOfLastChange(IBindCtx *pbc, IMoniker *pmkToLeft, FILETIME '
                + '*pFileTime)', ()=>MK_E_UNAVAILABLE),
            method('HRESULT Inverse(IMoniker **ppmk)', ([out])=>{
                pointerOut(out, 0);
                return MK_E_NOINVERSE;
            }),
            refused('HRESULT CommonPrefixWith(IMoniker *pmkOther, IMoniker **ppmkPrefix)',
                E_NOTIMPL),
            refused('HRESULT RelativePathTo(IMoniker *pmkOther, IMoniker **ppmkRelPath)',
                E_NOTIMPL),
            method('HRESULT GetDisplayName(IBindCtx *pbc, IMoniker *pmkToLeft, LPOLESTR '
                + '*ppszDisplayName)', ([, , out])=>{
                const text = urlOf();
                const at = wholeAddress(host.heap.allocate((text.length + 1) * 2));
                pointerOut(out, at);
                if (at === 0)
                {
                    return E_OUTOFMEMORY;
                }
                guest.writeWide(at, text);
                return S_OK;
            }),
            refused('HRESULT ParseDisplayName(IBindCtx *pbc, IMoniker *pmkToLeft, LPOLESTR '
                + 'pszDisplayName, ULONG *pchEaten, IMoniker **ppmkOut)', E_NOTIMPL),
            method('HRESULT IsSystemMoniker(DWORD *pdwMksys)', ([out])=>{
                guest.set32(out, MKSYS_URLMONIKER);
                return S_OK;
            }),
        ];
    };

    /** @param {string} url @returns {Promise<number>} its IMoniker pointer, or 0 */
    const makeMoniker = async url=>{
        let pointer = 0;
        const methods = monikerMethods(()=>url, ()=>pointer);
        const persistMethods = methods.slice(0, 5);
        const object = host.makeObject(CLSID_STD_URL_MONIKER, {
            interfaces: [
                { id: IID_IMONIKER, methods },
                { id: IID_IPERSISTSTREAM, methods: persistMethods },
                { id: IID_IPERSIST, methods: methods.slice(0, 1) },
                { id: IID_IASYNCMONIKER, methods: [] },
            ],
            destroy: ()=>urls.delete(pointer),
        });
        pointer = host.vtables.publish(object, IID_IMONIKER);
        if (pointer !== 0)
        {
            urls.set(pointer, url);
        }
        return pointer;
    };

    createBinding = state=>host.makeObject('{00000000-0000-0000-0000-000000000000}', {
        interfaces: [{ id: IID_IBINDING, methods: [
            { sig: 'HRESULT Abort(void)',
                name: 'Abort', invoke: ()=>{
                    state.aborted = true;
                    return S_OK;
                } },
            { sig: 'HRESULT Suspend(void)',
                name: 'Suspend', invoke: ()=>E_NOTIMPL },
            { sig: 'HRESULT Resume(void)',
                name: 'Resume', invoke: ()=>E_NOTIMPL },
            { sig: 'HRESULT SetPriority(LONG nPriority)',
                name: 'SetPriority', invoke: ()=>S_OK },
            { sig: 'HRESULT GetPriority(LONG *pnPriority)',
                name: 'GetPriority', invoke: (_, [out])=>{
                    guest.set32(out, 0);
                    return S_OK;
                } },
            { sig: 'HRESULT GetBindResult(CLSID *pclsidProtocol, DWORD *pdwResult, LPOLESTR '
                    + '*pszResult, DWORD *pdwReserved)',
            name: 'GetBindResult', invoke: (_, [clsid, result, text])=>{
                if (clsid !== 0)
                {
                    guest.fill(clsid, 0, 16);
                }
                if (result !== 0)
                {
                    guest.set32(result, 0);
                }
                pointerOut(text, 0);
                return S_OK;
            } },
        ] }],
    });

    return {
        CreateURLMoniker: {
            sig: 'HRESULT CreateURLMoniker(IMoniker *pmkContext, LPCWSTR szURL, IMoniker **ppmk)',
            /** @param {number[]} args */
            handler: async([context, urlAt, out])=>{
                if (wholeAddress(urlAt) === 0 || wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                const url = canonicalUrl(guest.wstr(urlAt, 0x8000),
                    urls.get(wholeAddress(context)) ?? null);
                const pointer = await makeMoniker(url);
                guest.setPtr(out, pointer);
                return pointer === 0 ? E_OUTOFMEMORY : S_OK;
            },
        },

        RegisterBindStatusCallback: {
            sig: 'HRESULT RegisterBindStatusCallback(IBindCtx *pbc, IBindStatusCallback *pbsc, '
                + 'IBindStatusCallback **ppbscPrevious, DWORD dwReserved)',
            /** @param {number[]} args */
            handler: async([context, callback, previousOut])=>{
                if (wholeAddress(context) === 0 || wholeAddress(callback) === 0)
                {
                    return E_INVALIDARG;
                }
                const thread = host.callerThread();
                const previous = await callbackOf(context, thread);
                if (wholeAddress(previousOut) !== 0)
                {
                    guest.setPtr(previousOut, previous);
                }
                else
                {
                    await release(previous, thread);
                }
                return lendWide(BSCB_HOLDER, name=>callMethod(context, SLOT.REGISTER_OBJECT_PARAM,
                    [name, callback], thread));
            },
        },

        /**
         * A bind context, as CreateBindCtx makes it, with the callback
         * registered on it as RegisterBindStatusCallback registers one. A
         * format enumerator is not kept, said once: the media a bind offers
         * here are its own.
         */
        CreateAsyncBindCtx: {
            sig: 'HRESULT CreateAsyncBindCtx(DWORD reserved, IBindStatusCallback *pBSCb, '
                + 'IEnumFORMATETC *pEFetc, IBindCtx **ppBC)',
            /** @param {number[]} args */
            handler: async([, callback, formats, out])=>{
                if (wholeAddress(callback) === 0 || wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, 0);
                const thread = host.callerThread();
                const made = await lend(P, async at=>{
                    const hr = (await host.system('ole32.dll', 'CreateBindCtx', [0, at], thread)
                        ?? E_NOTIMPL) | 0;
                    return hr < 0 ? hr : guest.ptr(at);
                }, E_OUTOFMEMORY);
                if (made < 0 || made === 0)
                {
                    return made === 0 ? E_OUTOFMEMORY : made;
                }
                if (wholeAddress(formats) !== 0)
                {
                    diverge('CreateAsyncBindCtx', 'the format enumerator is not kept');
                }
                const hr = await lendWide(BSCB_HOLDER, name=>callMethod(made,
                    SLOT.REGISTER_OBJECT_PARAM, [name, callback], thread));
                if (hr < 0)
                {
                    await release(made, thread);
                    return hr;
                }
                guest.setPtr(out, made);
                return S_OK;
            },
        },

        /**
         * S_OK for a moniker that binds asynchronously - one that answers
         * IMonikerAsync, as a URL moniker does - S_FALSE for another.
         */
        IsAsyncMoniker: {
            sig: 'HRESULT IsAsyncMoniker(IMoniker *pmk)',
            /** @param {number[]} args */
            handler: async([moniker])=>{
                if (wholeAddress(moniker) === 0)
                {
                    return E_INVALIDARG;
                }
                const thread = host.callerThread();
                return lend(16 + P, async at=>{
                    guest.setBytes(at, asyncId);
                    const answer = await callMethod(moniker, SLOT.QUERY_INTERFACE, [at, at + 16],
                        thread);
                    if (answer < 0)
                    {
                        return S_FALSE;
                    }
                    await release(guest.ptr(at + 16), thread);
                    return S_OK;
                }, E_OUTOFMEMORY);
            },
        },

        /**
         * The medium copied with what it holds made the copy's own: an
         * interface given a reference, a global block or a file name copied.
         * A GDI handle or a metafile is refused, said once.
         */
        CopyStgMedium: {
            sig: 'HRESULT CopyStgMedium(const STGMEDIUM *pcstgmedSrc, STGMEDIUM *pstgmedDest)',
            /** @param {number[]} args */
            handler: async([source, target])=>{
                if (wholeAddress(source) === 0 || wholeAddress(target) === 0)
                {
                    return E_INVALIDARG;
                }
                const thread = host.callerThread();
                const kind = guest.u32(source + M.tymed);
                let handle = guest.ptr(source + M.value);
                const forRelease = guest.ptr(source + M.pUnkForRelease);
                if (kind === TYMED_ISTREAM || kind === TYMED_ISTORAGE)
                {
                    if (handle !== 0)
                    {
                        await callMethod(handle, SLOT.ADD_REF, [], thread);
                    }
                }
                else if (kind === TYMED_HGLOBAL && handle !== 0)
                {
                    const kernel32 = async(/** @type {string} */ name, /** @type {number[]} */ args)=>
                        (await host.system('KERNEL32.dll', name, args, thread) ?? 0) >>> 0;
                    const size = await kernel32('GlobalSize', [handle]);
                    const copy = await kernel32('GlobalAlloc', [GMEM_MOVEABLE, size]);
                    if (copy === 0)
                    {
                        return E_OUTOFMEMORY;
                    }
                    const from = await kernel32('GlobalLock', [handle]);
                    const to = await kernel32('GlobalLock', [copy]);
                    guest.copy(to, from, size);
                    await kernel32('GlobalUnlock', [copy]);
                    await kernel32('GlobalUnlock', [handle]);
                    handle = copy;
                }
                else if (kind === TYMED_FILE && handle !== 0)
                {
                    const text = guest.wstr(handle, 0x8000);
                    const copy = wholeAddress(host.heap.allocate((text.length + 1) * 2));
                    if (copy === 0)
                    {
                        return E_OUTOFMEMORY;
                    }
                    guest.writeWide(copy, text);
                    handle = copy;
                }
                else if (kind !== TYMED_NULL)
                {
                    diverge('CopyStgMedium', `a medium of TYMED ${kind} is not copied here`);
                    return DV_E_TYMED;
                }
                if (forRelease !== 0)
                {
                    await callMethod(forRelease, SLOT.ADD_REF, [], thread);
                }
                guest.set32(target + M.tymed, kind);
                guest.setPtr(target + M.value, handle);
                guest.setPtr(target + M.pUnkForRelease, forRelease);
                return S_OK;
            },
        },

        /**
         * Opening a link in the user's browser: there is none to open it in,
         * so the link is taken and said once.
         */
        HlinkSimpleNavigateToMoniker: {
            sig: 'HRESULT HlinkSimpleNavigateToMoniker(IMoniker *pmkTarget, LPCWSTR szLocation, '
                + 'LPCWSTR szTargetFrameName, IUnknown *pUnk, IBindCtx *pbc, '
                + 'IBindStatusCallback *, DWORD grfHLNF, DWORD dwReserved)',
            /** @param {number[]} args */
            handler: ([target])=>{
                const url = urls.get(wholeAddress(target)) ?? 'a moniker not made here';
                diverge('HlinkSimpleNavigateToMoniker', `a link is not opened: ${url}`);
                return S_OK;
            },
        },

        /**
         * A file: URL copied to the file named; another scheme is not
         * fetched here, INET_E_DOWNLOAD_FAILURE, said once. The callback is
         * not told of the copy.
         */
        URLDownloadToFileW: {
            sig: 'HRESULT URLDownloadToFileW(LPUNKNOWN pCaller, LPCWSTR szURL, '
                + 'LPCWSTR szFileName, DWORD dwReserved, LPBINDSTATUSCALLBACK lpfnCB)',
            /** @param {number[]} args */
            handler: async([, urlAt, target])=>{
                if (wholeAddress(urlAt) === 0 || wholeAddress(target) === 0)
                {
                    return E_INVALIDARG;
                }
                const url = canonicalUrl(guest.wstr(urlAt, 0x8000), null);
                const path = fileUrlPath(url);
                if (path === null)
                {
                    diverge('URLDownloadToFileW', `${url.split(':')[0]}: is not fetched here`);
                    return INET_E_DOWNLOAD_FAILURE;
                }
                const copied = await lendWide(path, from=>Promise.resolve(host.system(
                    'KERNEL32.dll', 'CopyFileW', [from, target, 0], host.callerThread()) ?? 0));
                return copied !== 0 ? S_OK : INET_E_DOWNLOAD_FAILURE;
            },
        },

        RevokeBindStatusCallback: {
            sig: 'HRESULT RevokeBindStatusCallback(IBindCtx *pbc, IBindStatusCallback *pbsc)',
            /** @param {number[]} args */
            handler: ([context,
                callback])=>(wholeAddress(context) === 0 || wholeAddress(callback) === 0
                ? E_INVALIDARG
                : lendWide(BSCB_HOLDER, name=>callMethod(context, SLOT.REVOKE_OBJECT_PARAM,
                    [name], host.callerThread()))),
        },
    };
}
