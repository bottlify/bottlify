/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The OLE side of a rich edit: IRichEditOle, which EM_GETOLEINTERFACE hands out, the sites it
 * makes for objects, and the program's IRichEditOleCallback (richole.h; what Windows answers is
 * in Wine's richole and editor tests).
 *
 * Where the objects stand in the text is the formats' to know (`formats.js`): each is one
 * character that follows the text's changes. Here is what each is made of, held counted from
 * when it is inserted until neither the text nor an undo has it (`settle`).
 */

import { createComObject } from '../ole32/objects.js';
import { read, struct, write } from '../../../system/layout.js';

const S_OK = 0;
const S_FALSE = 1;
const E_NOTIMPL = 0x80004001 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const CO_E_RELEASED = 0x800401ff | 0;

const IID_IRICHEDITOLE = '{00020D00-0000-0000-C000-000000000046}';
const IID_IOLEWINDOW = '{00000114-0000-0000-C000-000000000046}';
const IID_IOLECLIENTSITE = '{00000118-0000-0000-C000-000000000046}';
const IID_IOLEINPLACESITE = '{00000119-0000-0000-C000-000000000046}';
const IID_IVIEWOBJECT = '{0000010D-0000-0000-C000-000000000046}';
/** This layer's classes of the two objects. */
const CLSID_RICH_OLE = '{7b5b0b8e-1f8c-4b36-9d1c-2a6d4e4b0061}';
const CLSID_RICH_SITE = '{7b5b0b8e-1f8c-4b36-9d1c-2a6d4e4b0062}';

/** richole.h's REOBJECT. */
const REOBJECT = struct([['cbStruct', 'u32'], ['cp', 'i32'], ['clsid', 'u32', 4],
    ['poleobj', 'ptr'], ['pstg', 'ptr'], ['polesite', 'ptr'], ['cx', 'i32'], ['cy', 'i32'],
    ['dvaspect', 'u32'], ['dwFlags', 'u32'], ['dwUser', 'u32']]);
/** Which object GetObject is asked for, where not by its number. */
const REO_IOB_SELECTION = -1;
const REO_IOB_USE_CP = -2;
/** The place of an object that takes the selection's. */
const REO_CP_SELECTION = -1;
const REO_LINK = 0x80000000;
/** The interfaces GetObject is asked for (REO_GETOBJ_), by their fields. */
const WANTED = Object.freeze(/** @type {const} */ ([['poleobj', 1], ['pstg', 2],
    ['polesite', 4]]));

/** Slots of the program's interfaces. */
const QUERY_INTERFACE = 0;
const ADD_REF = 1;
const RELEASE = 2;
const CALLBACK = Object.freeze({ QUERY_INSERT_OBJECT: 6, DELETE_OBJECT: 7 });
const OLE_OBJECT_GET_EXTENT = 18;
const VIEW_OBJECT_DRAW = 3;

/** A himetric inch, and the screen's. */
const HIMETRIC = 2540;
const DPI = 96;

/**
 * @typedef {{ clsid: string, poleobj: number, pstg: number, polesite: number, cx: number,
 *     cy: number, dvaspect: number, dwFlags: number, dwUser: number }} RichObject
 *     what REOBJECT says of one; its pointers are held counted
 */

/**
 * @typedef {Object} RichOle  one control's
 * @property {any} record
 * @property {import('../ole32/objects.js').ComObject | null} object  its IRichEditOle
 * @property {number} pointer
 * @property {number} callback  the program's IRichEditOleCallback, held counted
 * @property {Set<RichObject>} held  the objects held counted
 * @property {Set<RichObject>} shown  those in the text when last looked at
 * @property {boolean} gone  the control is destroyed; what it handed out outlives it
 */

/**
 * @typedef {Object} RichObjectsHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(object: any, interfaceId: string) => number} publish
 * @property {(object: number, slot: number, args: number[], thread?: any) => any} callMethod
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} release
 * @property {() => any} [callerThread]
 * @property {(api: string, detail: string) => void} [divergence]
 */

/** @param {RichObjectsHost} host */
export function createRichObjects(host){
    const { guest } = host;
    const R = REOBJECT.at(guest.pointerSize);

    /** @param {number} object @param {number} slot @param {number[]} args @param {any} thread */
    const call = async(object, slot, args, thread)=>
        (await host.callMethod(object, slot, args, thread)) | 0;
    /** @param {number[]} pointers @param {number} slot @param {any} thread */
    const counted = async(pointers, slot, thread)=>{
        for (const pointer of pointers)
        {
            if (pointer !== 0)
            {
                await call(pointer, slot, [], thread);
            }
        }
    };
    /** @param {RichObject} one */
    const pointersOf = one=>[one.poleobj, one.pstg, one.polesite];

    /**
     * Guest memory for the length of a call.
     *
     * @template T @param {number} bytes @param {(at: number) => Promise<T>} use
     * @param {T} none  what there is no room for answers
     */
    const lent = async(bytes, use, none)=>{
        const at = host.allocate(bytes);
        if (at === 0)
        {
            return none;
        }
        try
        {
            return await use(at);
        }
        finally
        {
            host.release(at);
        }
    };

    /** What a method not done answers, said. @param {string} method */
    const notDone = method=>{
        host.divergence?.(method, 'not implemented: E_NOTIMPL');
        return E_NOTIMPL;
    };

    /**
     * What the text lost since it was last looked at: the program is told of an object no longer
     * in it (IRichEditOleCallback::DeleteObject), and one no undo can bring back is let go of.
     *
     * @param {RichOle} ole @param {any} state  the control's @param {any} thread
     */
    const settle = async(ole, state, thread)=>{
        const shown = new Set(ole.gone ? [] : state.formats.objects());
        const kept = new Set(ole.gone ? [] : [...shown, ...state.formats.objects(
            state.undo?.formats ?? null)]);
        const deleted = [...ole.shown].filter(one=>!shown.has(one));
        const dropped = [...ole.held].filter(one=>!kept.has(one));
        ole.shown = shown;
        ole.held = kept;
        for (const { poleobj } of deleted)
        {
            if (ole.callback !== 0 && poleobj !== 0)
            {
                await call(ole.callback, CALLBACK.DELETE_OBJECT, [poleobj], thread);
            }
        }
        for (const one of dropped)
        {
            await counted(pointersOf(one), RELEASE, thread);
        }
    };

    /**
     * IRichEditOle::InsertObject, once the program's callback has nothing against it: in place
     * of the selection, or at a character.
     *
     * @param {RichOle} ole @param {number} at  the REOBJECT
     */
    const insert = async(ole, at)=>{
        if (at === 0 || read(guest, at, R, 'cbStruct') < R.SIZE)
        {
            return E_INVALIDARG;
        }
        const thread = host.callerThread?.();
        const field = (/** @type {any} */ name)=>Number(read(guest, at, R, name));
        /** @type {RichObject} */
        const one = { clsid: guest.guid(at + R.clsid), poleobj: field('poleobj'),
            pstg: field('pstg'), polesite: field('polesite'), cx: field('cx'), cy: field('cy'),
            dvaspect: field('dvaspect'), dwFlags: field('dwFlags'), dwUser: field('dwUser') };
        const cp = field('cp');
        if (ole.callback !== 0)
        {
            // Told the selection's place whatever place was asked for.
            const allowed = await call(ole.callback, CALLBACK.QUERY_INSERT_OBJECT,
                [at + R.clsid, one.pstg, REO_CP_SELECTION], thread);
            if (allowed !== S_OK)
            {
                return allowed;
            }
        }
        if (one.cx === 0 && one.cy === 0 && one.poleobj !== 0)
        {
            await lent(8, async size=>{
                guest.fill(size, 0, 8);
                if (await call(one.poleobj, OLE_OBJECT_GET_EXTENT, [one.dvaspect, size],
                    thread) >= 0)
                {
                    [one.cx, one.cy] = [guest.i32(size), guest.i32(size + 4)];
                }
            }, undefined);
        }
        await counted(pointersOf(one), ADD_REF, thread);
        ole.held.add(one);
        ole.record.placeObject(one, cp === REO_CP_SELECTION ? null : cp);
        await settle(ole, ole.record.state, thread);
        return S_OK;
    };

    /**
     * Which object is asked for, and where it stands.
     *
     * @param {RichOle} ole @param {number} index @param {number} at  the REOBJECT
     */
    const asked = ({ record }, index, at)=>{
        const placed = record.state.formats.placedObjects();
        if (index === REO_IOB_USE_CP)
        {
            const cp = read(guest, at, R, 'cp');
            return placed.find((/** @type {any} */ one)=>one.at === cp);
        }
        if (index === REO_IOB_SELECTION)
        {
            const [from, to] = record.selection();
            return placed.find((/** @type {any} */ one)=>one.at >= from && one.at < to);
        }
        return placed[index];
    };

    /** @type {(sig: string, body: (ole: RichOle, args: number[]) => any) => any} */
    const method = (sig, body)=>({ sig, name: /** @type {RegExpExecArray} */ (
        /(\w+)\s*\(/.exec(sig))[1],
    invoke: (/** @type {any} */ { state }, /** @type {number[]} */ args)=>
        (state.gone ? CO_E_RELEASED : body(state, args)) });
    /** @param {string} sig @param {string} owner */
    const without = (sig, owner)=>{
        const made = method(sig, ()=>notDone(`${owner}::${made.name}`));
        return made;
    };

    /** IOleWindow's two, for whichever interface of a site. */
    const WINDOW = [
        method('HRESULT GetWindow(HWND *phwnd)', ({ record }, [out])=>{
            if (out === 0)
            {
                return E_INVALIDARG;
            }
            guest.setPtr(out, record.hwnd);
            return S_OK;
        }),
        method('HRESULT ContextSensitiveHelp(BOOL fEnterMode)', ()=>S_OK),
    ];
    const SITE = [
        without('HRESULT SaveObject(void)', 'IOleClientSite'),
        method('HRESULT GetMoniker(DWORD dwAssign, DWORD dwWhichMoniker, IMoniker **ppmk)',
            (_, [, , out])=>{
                if (out !== 0)
                {
                    guest.setPtr(out, 0);
                }
                return notDone('IOleClientSite::GetMoniker');
            }),
        method('HRESULT GetContainer(IOleContainer **ppContainer)', (_, [out])=>{
            if (out !== 0)
            {
                guest.setPtr(out, 0);
            }
            return notDone('IOleClientSite::GetContainer');
        }),
        method('HRESULT ShowObject(void)', ()=>S_OK),
        method('HRESULT OnShowWindow(BOOL fShow)', ()=>S_OK),
        without('HRESULT RequestNewObjectLayout(void)', 'IOleClientSite'),
    ];
    const IN_PLACE = 'IOleInPlaceSite';
    const PLACE_SITE = [
        ...WINDOW,
        // An object is opened in a window of its own, never in the text.
        method('HRESULT CanInPlaceActivate(void)', ()=>S_FALSE),
        without('HRESULT OnInPlaceActivate(void)', IN_PLACE),
        without('HRESULT OnUIActivate(void)', IN_PLACE),
        without('HRESULT GetWindowContext(IOleInPlaceFrame **ppFrame, IOleInPlaceUIWindow **ppDoc, '
            + 'LPRECT lprcPosRect, LPRECT lprcClipRect, LPOLEINPLACEFRAMEINFO lpFrameInfo)',
        IN_PLACE),
        without('HRESULT Scroll(SIZE scrollExtant)', IN_PLACE),
        without('HRESULT OnUIDeactivate(BOOL fUndoable)', IN_PLACE),
        without('HRESULT OnInPlaceDeactivate(void)', IN_PLACE),
        without('HRESULT DiscardUndoState(void)', IN_PLACE),
        without('HRESULT DeactivateAndUndo(void)', IN_PLACE),
        without('HRESULT OnPosRectChange(LPCRECT lprcPosRect)', IN_PLACE),
    ];

    const RICH = 'IRichEditOle';
    const RICH_OLE = [
        method('HRESULT GetClientSite(LPOLECLIENTSITE *lplpolesite)', (ole, [out])=>{
            if (out === 0)
            {
                return E_INVALIDARG;
            }
            const site = createComObject(CLSID_RICH_SITE, { state: ole, interfaces: [
                { id: IID_IOLECLIENTSITE, methods: SITE },
                { id: IID_IOLEINPLACESITE, also: [IID_IOLEWINDOW], methods: PLACE_SITE },
            ] });
            const pointer = host.publish(site, IID_IOLECLIENTSITE);
            guest.setPtr(out, pointer);
            return pointer === 0 ? E_OUTOFMEMORY : S_OK;
        }),
        { sig: 'LONG GetObjectCount(void)', name: 'GetObjectCount',
            invoke: (/** @type {any} */ { state: ole })=>(ole.gone ? 0
                : ole.record.state.formats.objects().length) },
        { sig: 'LONG GetLinkCount(void)', name: 'GetLinkCount',
            invoke: (/** @type {any} */ { state: ole })=>(ole.gone ? 0
                : ole.record.state.formats.objects().filter((/** @type {RichObject} */ one)=>
                    (one.dwFlags & REO_LINK) !== 0).length) },
        method('HRESULT GetObject(LONG iob, REOBJECT *lpreobject, DWORD dwFlags)',
            async(ole, [index, at, wanted])=>{
                const placed = at === 0 || read(guest, at, R, 'cbStruct') < R.SIZE ? undefined
                    : asked(ole, index, at);
                if (!placed)
                {
                    return E_INVALIDARG;
                }
                /** @type {RichObject} */
                const one = placed.object;
                write(guest, at, R, 'cp', placed.at);
                guest.setGuid(at + R.clsid, one.clsid);
                for (const name of /** @type {const} */ (['cx', 'cy', 'dvaspect', 'dwFlags',
                    'dwUser']))
                {
                    write(guest, at, R, name, one[name]);
                }
                for (const [name, flag] of WANTED)
                {
                    write(guest, at, R, name, (wanted & flag) !== 0 ? one[name] : 0);
                }
                await counted(WANTED.filter(([, flag])=>(wanted & flag) !== 0)
                    .map(([name])=>one[name]), ADD_REF, host.callerThread?.());
                return S_OK;
            }),
        method('HRESULT InsertObject(REOBJECT *lpreobject)', (ole, [at])=>insert(ole, at)),
        without('HRESULT ConvertObject(LONG iob, REFCLSID rclsidNew, LPCSTR lpstrUserTypeNew)',
            RICH),
        without('HRESULT ActivateAs(REFCLSID rclsid, REFCLSID rclsidAs)', RICH),
        without('HRESULT SetHostNames(LPCSTR lpstrContainerApp, LPCSTR lpstrContainerObj)', RICH),
        without('HRESULT SetLinkAvailable(LONG iob, BOOL fAvailable)', RICH),
        without('HRESULT SetDvaspect(LONG iob, DWORD dvaspect)', RICH),
        without('HRESULT HandsOffStorage(LONG iob)', RICH),
        without('HRESULT SaveCompleted(LONG iob, LPSTORAGE lpstg)', RICH),
        without('HRESULT InPlaceDeactivate(void)', RICH),
        without('HRESULT ContextSensitiveHelp(BOOL fEnterMode)', RICH),
        method('HRESULT GetClipboardData(CHARRANGE *lpchrg, DWORD reco, '
            + 'LPDATAOBJECT *lplpdataobj)',
        (_, [, , out])=>{
            if (out !== 0)
            {
                guest.setPtr(out, 0);
            }
            return notDone('IRichEditOle::GetClipboardData');
        }),
        without('HRESULT ImportDataObject(LPDATAOBJECT lpdataobj, CLIPFORMAT cf, '
            + 'HGLOBAL hMetaPict)', RICH),
    ];

    /**
     * @param {any} record  what the control tells of itself (`richedit.js`'s `withOle`)
     * @returns {RichOle}
     */
    const make = record=>({ record, object: null, pointer: 0, callback: 0, held: new Set(),
        shown: new Set(), gone: false });

    /**
     * EM_GETOLEINTERFACE: the control's one IRichEditOle, a reference to it the caller's.
     *
     * @param {RichOle} ole @param {number} out
     */
    const handOut = (ole, out)=>{
        if (out === 0)
        {
            return 0;
        }
        if (!ole.object)
        {
            host.divergence?.('EM_GETOLEINTERFACE', 'the Text Object Model (ITextDocument) is not'
                + ' behind it');
            // The control keeps the reference it is made with.
            ole.object = createComObject(CLSID_RICH_OLE, { state: ole,
                interfaces: [{ id: IID_IRICHEDITOLE, methods: RICH_OLE }] });
            ole.pointer = host.publish(ole.object, IID_IRICHEDITOLE);
        }
        guest.setPtr(out, ole.pointer);
        if (ole.pointer === 0)
        {
            return 0;
        }
        ole.object.addRef();
        return 1;
    };

    /** EM_SETOLECALLBACK. @param {RichOle} ole @param {number} callback @param {any} thread */
    const listen = async(ole, callback, thread)=>{
        const before = ole.callback;
        await counted([callback], ADD_REF, thread);
        ole.callback = callback;
        await counted([before], RELEASE, thread);
        return 1;
    };

    /** The control is being destroyed. @param {RichOle} ole @param {any} thread */
    const close = async(ole, thread)=>{
        ole.gone = true;
        await settle(ole, null, thread);
        await counted([ole.callback], RELEASE, thread);
        ole.callback = 0;
        ole.object?.release();
        ole.object = null;
    };

    /**
     * An object drawn by its own IViewObject, its size on the screen from where its character
     * stands.
     *
     * @param {RichObject} one @param {number} hdc @param {{ x: number, y: number }} at
     * @param {any} thread
     */
    const draw = (one, hdc, at, thread)=>lent(16 + guest.pointerSize, async block=>{
        const view = block + 16;
        guest.setGuid(block, IID_IVIEWOBJECT);
        guest.setPtr(view, 0);
        const hr = await call(one.poleobj, QUERY_INTERFACE, [block, view], thread);
        const pointer = hr < 0 ? 0 : guest.ptr(view);
        if (pointer === 0)
        {
            return;
        }
        [at.x, at.y, at.x + Math.round(one.cx * DPI / HIMETRIC),
            at.y + Math.round(one.cy * DPI / HIMETRIC)].forEach((edge, index)=>
            guest.set32(block + index * 4, edge));
        await call(pointer, VIEW_OBJECT_DRAW, [one.dvaspect, -1, 0, 0, 0, hdc, block, 0, 0, 0],
            thread);
        await counted([pointer], RELEASE, thread);
    }, undefined);

    return { make, handOut, listen, settle, close, draw };
}
