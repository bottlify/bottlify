/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The common item dialogs, CLSID_FileOpenDialog and CLSID_FileSaveDialog:
 * Vista's file dialogs as COM objects, which a newer program's save and load
 * screens and its launcher make in place of GetOpenFileName.
 *
 * The object keeps everything a program sets on it and reads back; Show, the
 * events and the results are in item-dialog.js.
 */

import { canonicalGuid } from '../../../system/guid.js';
import { partsOf } from '../../../system/signature.js';
import { wholeAddress } from '../common/pointers.js';

const S_OK = 0;
const E_FAIL = 0x80004005 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_POINTER = 0x80004003 | 0;
const E_UNEXPECTED = 0x8000ffff | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;

/** Where comdlg32's code keeps what stands behind these tables (item-dialog.js). */
export const ITEM_DIALOGS = Symbol('itemDialogs');

export const CLSID_FILE_OPEN_DIALOG = '{DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7}';
export const CLSID_FILE_SAVE_DIALOG = '{C0B4E2F3-BA21-4773-8DBA-335EC946EB8B}';
const IID_IMODALWINDOW = '{B4DB1657-70D7-485E-8E3E-6FCB5A5C1802}';
const IID_IFILEDIALOG = '{42F85136-DB7E-439C-85F1-E4075D135FC8}';
const IID_IFILEOPENDIALOG = '{D57C7288-D4AD-4768-BE02-9D969532D960}';
const IID_IFILESAVEDIALOG = '{84BCCD23-5FDE-4CDB-AEA4-AF64B83D78AB}';
const IID_IFILEDIALOG2 = '{61744FC7-85B5-4791-A9B0-272276309B13}';
const IID_IFILEDIALOGCUSTOMIZE = '{E6FDD21A-163F-4975-9C8C-A69F1BA37034}';
const IID_IOLEWINDOW = '{00000114-0000-0000-C000-000000000046}';
const IID_IOBJECTWITHSITE = '{FC4801A3-2BA9-11CF-A229-00AA003D7352}';
const IID_ISERVICEPROVIDER = '{6D5140C1-7436-11CE-8034-00AA006009FA}';
/** The second name Windows publishes IFileDialogCustomize under: the same interface. */
const IID_IFILEDIALOGCUSTOMIZEALT = '{8016B7B3-3D49-4504-A0AA-2A37494E606F}';
/** The dialog is its explorer browser's sink and its view's common-dialog browser. */
const IID_IEXPLORERBROWSEREVENTS = '{361BBDC7-E6EE-4E13-BE58-58E2240C810F}';
const IID_ICOMMDLGBROWSER = '{000214F1-0000-0000-C000-000000000046}';
const IID_ICOMMDLGBROWSER2 = '{10339516-2894-11D2-9039-00C04F8EEB3E}';
const IID_ICOMMDLGBROWSER3 = '{C8AD25A1-3294-41EE-8165-71174BD01C57}';
/**
 * The one service the dialog answers QueryService for: its frame's browser,
 * whose service id the SDK defines as IID_ICommDlgBrowser.
 */
const SID_SEXPLORERBROWSERFRAME = IID_ICOMMDLGBROWSER;
const S_FALSE = 1;
const E_NOTIMPL = 0x80004001 | 0;
const E_NOINTERFACE = 0x80004002 | 0;

/** The options each dialog starts with, as the documentation of SetOptions gives them. */
const FOS_OVERWRITEPROMPT = 0x00000002;
const FOS_NOCHANGEDIR = 0x00000008;
const FOS_PATHMUSTEXIST = 0x00000800;
const FOS_FILEMUSTEXIST = 0x00001000;
const FOS_NOREADONLYRETURN = 0x00008000;
export const OPEN_OPTIONS = FOS_PATHMUSTEXIST | FOS_FILEMUSTEXIST | FOS_NOCHANGEDIR;
export const SAVE_OPTIONS = FOS_OVERWRITEPROMPT | FOS_NOREADONLYRETURN | FOS_PATHMUSTEXIST
    | FOS_NOCHANGEDIR;

/** The FOS_* bits FILEOPENDIALOGOPTIONS leaves undefined, which SetOptions refuses. */
const UNDEFINED_OPTIONS = 0x00000001 | 0x00000010 | 0x00000400 | 0x00080000 | 0x00400000
    | 0x00800000 | 0x01000000 | 0x04000000 | 0x08000000;

/** IUnknown's slots, as a site's are called. */
const SLOT_QUERY_INTERFACE = 0;
const SLOT_ADD_REF = 1;
const SLOT_RELEASE = 2;
/** How long a dialog's strings may be, in characters. */
const MAX_TEXT = 32767;

/**
 * @typedef {Object} ItemDialogHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate  CoTaskMemAlloc: what the caller frees.
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {(object: number, slot: number, args: number[], thread?: unknown)
 *     => Promise<number>} callMethod
 *     a method of the program's object, on the thread named or the one calling
 * @property {(object: any, interfaceId: string) => number} [publish]  one of an object's pointers
 * @property {(use: (items: any) => any) => any} [behind]  item-dialog.js, once it is here
 * @property {() => unknown} [callerThread]
 */

/**
 * Puts both dialogs where CoCreateInstance will find them.
 *
 * @param {import('../ole32/objects.js').ComRegistry} registry
 * @param {ItemDialogHost} host
 */
export function registerFileDialogClasses(registry, host){
    const { guest } = host;
    /**
     * What stands behind the tables, once its code is here, asked for the thread calling.
     *
     * @param {(items: any, thread: unknown) => any} use
     */
    const behind = use=>{
        const thread = host.callerThread?.();
        return host.behind?.(items=>use(items, thread)) ?? E_FAIL;
    };
    /** COMDLG_FILTERSPEC: a name and a pattern, two wide strings' pointers. */
    const FILTERSPEC_SIZE = 2 * guest.pointerSize;
    /**
     * A wide string in memory the caller frees with CoTaskMemFree.
     *
     * @param {string} text
     */
    const taskString = text=>{
        const at = wholeAddress(host.allocate((text.length + 1) * 2));
        if (at === 0)
        {
            return 0;
        }
        guest.writeWide(at, text);
        return at;
    };

    /**
     * `common` is IFileDialog's own table; `methods` the open or save dialog's, which begins
     * with it.
     *
     * @param {boolean} save
     * @returns {Record<'common' | 'methods', import('../ole32/objects.js').ComMethod[]>}
     */
    const dialogMethods = save=>{
        /**
         * @type {[string, (state: any, args: number[], object: any)
         *     => number | Promise<number>][]}
         */
        const slots = [
            // IModalWindow
            ['HRESULT Show(HWND hwndOwner)', (state, [owner], object)=>behind((items, thread)=>
                items.show(state, owner, ()=>host.publish?.(object, IID_IFILEDIALOG) ?? 0,
                    thread))],
            // IFileDialog
            ['HRESULT SetFileTypes(UINT cFileTypes, const COMDLG_FILTERSPEC *rgFilterSpec)',
                (state, [types, specs])=>{
                // Set once: none given leaves them unset, a second set is refused.
                    if (specs === 0)
                    {
                        return E_INVALIDARG;
                    }
                    if (state.types !== null)
                    {
                        return E_UNEXPECTED;
                    }
                    if (types >>> 0 === 0)
                    {
                        return S_OK;
                    }
                    state.types = Array.from({ length: types >>> 0 }, (_, i)=>({
                        name: guest.optionalText(guest.ptr(specs + i * FILTERSPEC_SIZE), true,
                            MAX_TEXT * 2) ?? '',
                        spec: guest.optionalText(guest.ptr(specs + i * FILTERSPEC_SIZE
                        + guest.pointerSize), true, MAX_TEXT * 2) ?? '',
                    }));
                    return S_OK;
                }],
            ['HRESULT SetFileTypeIndex(UINT iFileType)', (state, [index])=>{
                // One-based, held within the types there are; none set is E_FAIL.
                if (state.types === null)
                {
                    return E_FAIL;
                }
                state.typeIndex = Math.max(1, Math.min(index >>> 0, state.types.length));
                return S_OK;
            }],
            ['HRESULT GetFileTypeIndex(UINT *piFileType)', (state, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                // One-based; 0 until one is chosen, types set or not.
                guest.set32(out, state.typeIndex);
                return S_OK;
            }],
            ['HRESULT Advise(IFileDialogEvents *pfde, DWORD *pdwCookie)', (state, [sink, cookie])=>{
                if (sink === 0 || cookie === 0)
                {
                    return E_INVALIDARG;
                }
                const next = ++state.cookies;
                state.sinks.set(next, sink);
                guest.set32(cookie, next);
                return behind((items, thread)=>items.hold(sink, thread));
            }],
            ['HRESULT Unadvise(DWORD dwCookie)',
                (state, [cookie])=>{
                    const sink = state.sinks.get(cookie >>> 0);
                    state.sinks.delete(cookie >>> 0);
                    return sink === undefined ? E_INVALIDARG
                        : behind((items, thread)=>items.letGo(sink, thread));
                }],
            ['HRESULT SetOptions(FILEOPENDIALOGOPTIONS fos)', (state, [options])=>{
                // A bit FILEOPENDIALOGOPTIONS does not define is refused, and the
                // options stay as they were.
                if ((options & UNDEFINED_OPTIONS) !== 0)
                {
                    return E_INVALIDARG;
                }
                state.options = options >>> 0;
                return S_OK;
            }],
            ['HRESULT GetOptions(FILEOPENDIALOGOPTIONS *pfos)', (state, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, state.options);
                return S_OK;
            }],
            ['HRESULT SetDefaultFolder(IShellItem *psi)',
                (state, [item])=>(item === 0 ? E_INVALIDARG : behind((items, thread)=>
                    items.keepFolder(state, 'defaultFolder', item, thread)))],
            ['HRESULT SetFolder(IShellItem *psi)', (state, [item])=>behind((items, thread)=>
                items.keepFolder(state, 'folder', item, thread))],
            ['HRESULT GetFolder(IShellItem **ppsi)', (state, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, 0);
                return behind(items=>items.folder(state, out));
            }],
            ['HRESULT GetCurrentSelection(IShellItem **ppsi)', (state, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, 0);
                return behind(items=>items.selection(state, out));
            }],
            ['HRESULT SetFileName(LPCWSTR pszName)', (state, [name])=>{
                state.fileName = guest.optionalText(name, true, MAX_TEXT * 2) ?? '';
                return state.standing ? state.standing.setName(state.fileName).then(()=>S_OK)
                    : S_OK;
            }],
            ['HRESULT GetFileName(LPWSTR *pszName)', (state, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                if (state.standing)
                {
                    return state.standing.name().then((/** @type {string} */ text)=>{
                        const typed = taskString(text);
                        guest.setPtr(out, typed);
                        return typed === 0 ? E_OUTOFMEMORY : S_OK;
                    });
                }
                if (state.fileName === null)
                {
                    guest.setPtr(out, 0);
                    return E_FAIL;
                }
                const at = taskString(state.fileName);
                guest.setPtr(out, at);
                return at === 0 ? E_OUTOFMEMORY : S_OK;
            }],
            ['HRESULT SetTitle(LPCWSTR pszTitle)', (state, [text])=>{
                state.title = guest.optionalText(text, true, MAX_TEXT * 2) ?? '';
                return S_OK;
            }],
            ['HRESULT SetOkButtonLabel(LPCWSTR pszText)', (state, [text])=>{
                state.okLabel = guest.optionalText(text, true, MAX_TEXT * 2) ?? '';
                return S_OK;
            }],
            ['HRESULT SetFileNameLabel(LPCWSTR pszLabel)', (state, [text])=>{
                state.nameLabel = guest.optionalText(text, true, MAX_TEXT * 2) ?? '';
                return S_OK;
            }],
            ['HRESULT GetResult(IShellItem **ppsi)',
                (state, [out])=>behind(items=>items.result(state, out))],
            ['HRESULT AddPlace(IShellItem *psi, FDAP fdap)',
                (_state, [item])=>(item === 0 ? E_INVALIDARG : S_OK)],
            ['HRESULT SetDefaultExtension(LPCWSTR pszDefaultExtension)', (state, [text])=>{
                state.extension = guest.optionalText(text, true, MAX_TEXT * 2) ?? '';
                return S_OK;
            }],
            ['HRESULT Close(HRESULT hr)',
                state=>state.standing?.close().then(()=>S_OK) ?? S_OK],
            ['HRESULT SetClientGuid(REFGUID guid)', (state, [guid])=>{
                if (guid === 0)
                {
                    return E_INVALIDARG;
                }
                state.client = guest.guid(guid);
                return S_OK;
            }],
            ['HRESULT ClearClientData(void)', state=>(state.client !== null ? S_OK : E_FAIL)],
            ['HRESULT SetFilter(IShellItemFilter *pFilter)', ()=>S_OK],
        ];
        const tail = save
            ? /** @type {typeof slots} */ ([
                ['HRESULT SetSaveAsItem(IShellItem *psi)',
                    (state, [item])=>(item === 0 ? E_INVALIDARG : behind((items, thread)=>
                        items.saveAs(state, item, thread)))],
                ['HRESULT SetProperties(IPropertyStore *pStore)', ()=>S_OK],
                ['HRESULT SetCollectedProperties(IPropertyDescriptionList *pList, BOOL '
                    + 'fAppendDefault)', ()=>S_OK],
                ['HRESULT GetProperties(IPropertyStore **ppStore)', (_state, [out])=>{
                    if (out !== 0)
                    {
                        guest.setPtr(out, 0);
                    }
                    return E_UNEXPECTED;
                }],
                ['HRESULT ApplyProperties(IShellItem *psi, IPropertyStore *pStore, HWND hwnd, '
                    + 'IFileOperationProgressSink *pSink)', ()=>E_UNEXPECTED],
            ])
            : /** @type {typeof slots} */ ([
                ['HRESULT GetResults(IShellItemArray **ppenum)', (state, [out])=>{
                    if (out === 0)
                    {
                        return E_POINTER;
                    }
                    guest.setPtr(out, 0);
                    return state.results === null ? E_UNEXPECTED
                        : behind(items=>items.array(state.results, out));
                }],
                ['HRESULT GetSelectedItems(IShellItemArray **ppsai)', (state, [out])=>{
                    if (out === 0)
                    {
                        return E_POINTER;
                    }
                    guest.setPtr(out, 0);
                    return state.standing
                        ? behind(items=>items.array(state.standing.picked(), out)) : E_FAIL;
                }],
            ]);
        const methods = [...slots, ...tail].map(([sig, invoke])=>({
            sig, name: partsOf(sig).name,
            invoke: (/** @type {any} */ object, /** @type {number[]} */ args)=>
                invoke(object.state, args, object),
        }));
        return { common: methods.slice(0, slots.length), methods };
    };

    /**
     * IFileDialogCustomize: the controls a program adds to the dialog, kept
     * by id with their state, label, text and items - nothing is shown.
     *
     * @type {import('../ole32/objects.js').ComMethod[]}
     */
    const customize = (()=>{
        /** @param {string} sig @param {(controls: Map<number, any>, args: number[]) => number} act */
        const slot = (sig, act)=>({ sig, name: partsOf(sig).name,
            invoke: (/** @type {any} */ object, /** @type {number[]} */ args)=>
                act(object.state.controls, args) });
        /** @param {string} kind @param {number} words */
        const add = (kind, words)=>(/** @type {Map<number, any>} */ controls,
            /** @type {number[]} */ [id, label])=>
        {
            if (controls.has(id >>> 0))
            {
                return E_UNEXPECTED;
            }
            controls.set(id >>> 0, { kind, state: 3, text: words > 1 ? guest.optionalText(label,
                true, MAX_TEXT * 2) ?? '' : '',
            items: new Map(), selected: -1, checked: 0 });
            return S_OK;
        };
        /** @param {(control: any, args: number[]) => number} act */
        const on = act=>(/** @type {Map<number, any>} */ controls, /** @type {number[]} */ args)=>{
            const control = controls.get(args[0] >>> 0);
            return control ? act(control, args) : E_INVALIDARG;
        };
        return [
            slot('HRESULT EnableOpenDropDown(DWORD dwIDCtl)', add('dropdown', 1)),
            slot('HRESULT AddMenu(DWORD dwIDCtl, LPCWSTR pszLabel)', add('menu', 2)),
            slot('HRESULT AddPushButton(DWORD dwIDCtl, LPCWSTR pszLabel)', add('button', 2)),
            slot('HRESULT AddComboBox(DWORD dwIDCtl)', add('combo', 1)),
            slot('HRESULT AddRadioButtonList(DWORD dwIDCtl)', add('radio', 1)),
            slot('HRESULT AddCheckButton(DWORD dwIDCtl, LPCWSTR pszLabel, BOOL bChecked)',
                (controls, args)=>{
                    const answer = add('check', 2)(controls, args);
                    if (answer === S_OK)
                    {
                        controls.get(args[0] >>> 0).checked = args[2] ? 1 : 0;
                    }
                    return answer;
                }),
            slot('HRESULT AddEditBox(DWORD dwIDCtl, LPCWSTR pszText)', add('edit', 2)),
            slot('HRESULT AddSeparator(DWORD dwIDCtl)', add('separator', 1)),
            slot('HRESULT AddText(DWORD dwIDCtl, LPCWSTR pszText)', add('text', 2)),
            slot('HRESULT SetControlLabel(DWORD dwIDCtl, LPCWSTR pszLabel)',
                on((control, [, label])=>{
                    control.text = guest.optionalText(label, true, MAX_TEXT * 2) ?? '';
                    return S_OK;
                })),
            slot('HRESULT GetControlState(DWORD dwIDCtl, CDCONTROLSTATEF *pdwState)',
                on((control, [, out])=>{
                    guest.set32(out, control.state);
                    return S_OK;
                })),
            slot('HRESULT SetControlState(DWORD dwIDCtl, CDCONTROLSTATEF dwState)',
                on((control, [, value])=>{
                    control.state = value >>> 0;
                    return S_OK;
                })),
            slot('HRESULT GetEditBoxText(DWORD dwIDCtl, WCHAR **ppszText)', on((control, [, out])=>{
                const at = taskString(control.text);
                guest.setPtr(out, at);
                return at === 0 ? E_OUTOFMEMORY : S_OK;
            })),
            slot('HRESULT SetEditBoxText(DWORD dwIDCtl, LPCWSTR pszText)', on((control, [, text])=>{
                control.text = guest.optionalText(text, true, MAX_TEXT * 2) ?? '';
                return S_OK;
            })),
            slot('HRESULT GetCheckButtonState(DWORD dwIDCtl, BOOL *pbChecked)',
                on((control, [, out])=>{
                    guest.set32(out, control.checked);
                    return S_OK;
                })),
            slot('HRESULT SetCheckButtonState(DWORD dwIDCtl, BOOL bChecked)',
                on((control, [, value])=>{
                    control.checked = value ? 1 : 0;
                    return S_OK;
                })),
            slot('HRESULT AddControlItem(DWORD dwIDCtl, DWORD dwIDItem, LPCWSTR pszLabel)',
                on((control, [, item, label])=>{
                    if (control.items.has(item >>> 0))
                    {
                        return E_INVALIDARG;
                    }
                    control.items.set(item >>> 0, { text: guest.optionalText(label, true,
                        MAX_TEXT * 2) ?? '', state: 3 });
                    return S_OK;
                })),
            slot('HRESULT RemoveControlItem(DWORD dwIDCtl, DWORD dwIDItem)',
                on((control, [, item])=>
                    (control.items.delete(item >>> 0) ? S_OK : E_INVALIDARG))),
            slot('HRESULT RemoveAllControlItems(DWORD dwIDCtl)', on(control=>{
                control.items.clear();
                return S_OK;
            })),
            slot('HRESULT GetControlItemState(DWORD dwIDCtl, DWORD dwIDItem, CDCONTROLSTATEF '
                + '*pdwState)', on((control, [, item, out])=>{
                const entry = control.items.get(item >>> 0);
                if (!entry)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, entry.state);
                return S_OK;
            })),
            slot('HRESULT SetControlItemState(DWORD dwIDCtl, DWORD dwIDItem, CDCONTROLSTATEF '
                + 'dwState)', on((control, [, item, value])=>{
                const entry = control.items.get(item >>> 0);
                if (!entry)
                {
                    return E_INVALIDARG;
                }
                entry.state = value >>> 0;
                return S_OK;
            })),
            slot('HRESULT GetSelectedControlItem(DWORD dwIDCtl, DWORD *pdwIDItem)',
                on((control, [, out])=>{
                    if (control.selected < 0)
                    {
                        return E_FAIL;
                    }
                    guest.set32(out, control.selected);
                    return S_OK;
                })),
            slot('HRESULT SetSelectedControlItem(DWORD dwIDCtl, DWORD dwIDItem)',
                on((control, [, item])=>{
                    if (!control.items.has(item >>> 0))
                    {
                        return E_INVALIDARG;
                    }
                    control.selected = item >>> 0;
                    return S_OK;
                })),
            slot('HRESULT StartVisualGroup(DWORD dwIDCtl, LPCWSTR pszLabel)', add('group', 2)),
            slot('HRESULT EndVisualGroup(void)', ()=>S_OK),
            slot('HRESULT MakeProminent(DWORD dwIDCtl)', on(()=>S_OK)),
            slot('HRESULT SetControlItemText(DWORD dwIDCtl, DWORD dwIDItem, LPCWSTR pszLabel)',
                on((control, [, item, label])=>{
                    const entry = control.items.get(item >>> 0);
                    if (!entry)
                    {
                        return E_INVALIDARG;
                    }
                    entry.text = guest.optionalText(label, true, MAX_TEXT * 2) ?? '';
                    return S_OK;
                })),
        ];
    })();
    /** IOleWindow: the dialog's window while it is shown. */
    const oleWindow = [
        { sig: 'HRESULT GetWindow(HWND *phwnd)',
            name: 'GetWindow', invoke: (/** @type {any} */ object,
            /** @type {number[]} */ [out])=>
            {
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, object.state.standing?.hwnd() ?? 0);
                return S_OK;
            } },
        { sig: 'HRESULT ContextSensitiveHelp(BOOL fEnterMode)',
            name: 'ContextSensitiveHelp', invoke: ()=>S_OK },
    ];
    /**
     * The site let go of, and `site` kept in its place, a reference of its own on it.
     *
     * @param {any} state @param {number} site
     */
    const keepSite = async(state, site)=>{
        if (site !== 0)
        {
            await host.callMethod(site, SLOT_ADD_REF, []);
        }
        const before = state.site;
        state.site = site;
        if (before !== 0)
        {
            await host.callMethod(before, SLOT_RELEASE, []);
        }
    };
    /** IObjectWithSite: a site kept, and handed back by the interface asked for. */
    const withSite = [
        { sig: 'HRESULT SetSite(IUnknown *pUnkSite)', name: 'SetSite',
            invoke: async(/** @type {any} */ object, /** @type {number[]} */ [site])=>{
                await keepSite(object.state, site);
                return S_OK;
            } },
        { sig: 'HRESULT GetSite(REFIID riid, void **ppvSite)', name: 'GetSite',
            invoke: (/** @type {any} */ object, /** @type {number[]} */ [iid, out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                guest.setPtr(out, 0);
                return object.state.site === 0 ? E_FAIL
                    : host.callMethod(object.state.site, SLOT_QUERY_INTERFACE, [iid, out]);
            } },
    ];

    /**
     * IServiceProvider: the dialog's frame browser service is the dialog
     * itself, asked by the interface wanted; every other service is
     * E_NOTIMPL, as Windows 8 and later answer.
     */
    const services = [
        { sig: 'HRESULT QueryService(REFGUID guidService, REFIID riid, void **ppvObject)',
            name: 'QueryService', invoke: (/** @type {any} */ object,
            /** @type {number[]} */ [service, wanted, out])=>
            {
                if (out === 0)
                {
                    return E_POINTER;
                }
                guest.setPtr(out, 0);
                if (guidAt(service) !== canonicalGuid(SID_SEXPLORERBROWSERFRAME))
                {
                    return E_NOTIMPL;
                }
                const asked = guidAt(wanted);
                if (asked === null || !host.publish || !object.queryInterface(asked))
                {
                    return E_NOINTERFACE;
                }
                guest.setPtr(out, host.publish(object, asked));
                return S_OK;
            } },
    ];
    /** @param {number} at @returns {string | null} */
    const guidAt = at=>(at === 0 ? null : canonicalGuid(guest.guid(at)));
    /**
     * IExplorerBrowserEvents: the dialog hears its browser's navigation; with
     * no browser shown, nothing is to be done about it.
     */
    const browserEvents = [
        'HRESULT OnNavigationPending(LPCITEMIDLIST pidlFolder)',
        'HRESULT OnViewCreated(IShellView *psv)',
        'HRESULT OnNavigationComplete(LPCITEMIDLIST pidlFolder)',
        'HRESULT OnNavigationFailed(LPCITEMIDLIST pidlFolder)',
    ].map(sig=>({ sig, name: partsOf(sig).name, invoke: ()=>S_OK }));
    /**
     * ICommDlgBrowser3, and the two it extends: what the view asks the dialog
     * - every object included, the default command and menu text the view's
     * own, no filter and no view flags.
     */
    const browser = [
        { sig: 'HRESULT OnDefaultCommand(IShellView *ppshv)',
            name: 'OnDefaultCommand', invoke: ()=>S_FALSE },
        { sig: 'HRESULT OnStateChange(IShellView *ppshv, ULONG uChange)',
            name: 'OnStateChange', invoke: ()=>S_OK },
        { sig: 'HRESULT IncludeObject(IShellView *ppshv, LPCITEMIDLIST pidl)',
            name: 'IncludeObject', invoke: ()=>S_OK },
        { sig: 'HRESULT Notify(IShellView *ppshv, DWORD dwNotifyType)',
            name: 'Notify', invoke: ()=>S_OK },
        { sig: 'HRESULT GetDefaultMenuText(IShellView *ppshv, WCHAR *pszText, int cchMax)',
            name: 'GetDefaultMenuText', invoke: ()=>S_FALSE },
        { sig: 'HRESULT GetViewFlags(DWORD *pdwFlags)',
            name: 'GetViewFlags', invoke: (/** @type {any} */ _object,
            /** @type {number[]} */ [flags])=>
            {
                if (flags === 0)
                {
                    return E_POINTER;
                }
                guest.set32(flags, 0);
                return S_OK;
            } },
        { sig: 'HRESULT OnColumnClicked(IShellView *ppshv, int iColumn)',
            name: 'OnColumnClicked', invoke: ()=>S_OK },
        { sig: 'HRESULT GetCurrentFilter(LPWSTR pszFileSpec, int cchFileSpec)',
            name: 'GetCurrentFilter', invoke: (/** @type {any} */ _object,
            /** @type {number[]} */ [buffer, length])=>
            {
                if (buffer !== 0 && (length | 0) > 0)
                {
                    guest.set16(buffer, 0);
                }
                return S_OK;
            } },
        { sig: 'HRESULT OnPreViewCreated(IShellView *ppshv)',
            name: 'OnPreViewCreated', invoke: ()=>S_OK },
    ];

    for (const save of [false, true])
    {
        const { common, methods } = dialogMethods(save);
        /** IFileDialog2: IFileDialog's, then a cancel button's label and a navigation root. */
        const second = [...common,
            { sig: 'HRESULT SetCancelButtonLabel(LPCWSTR pszLabel)',
                name: 'SetCancelButtonLabel', invoke: ()=>S_OK },
            { sig: 'HRESULT SetNavigationRoot(IShellItem *psi)',
                name: 'SetNavigationRoot', invoke: (/** @type {any} */ _object,
                /** @type {number[]} */ [item])=>(item === 0 ? E_INVALIDARG : S_OK) }];
        registry.registerClass(save ? CLSID_FILE_SAVE_DIALOG : CLSID_FILE_OPEN_DIALOG, ()=>{
            const state = { save, types: null, typeIndex: 0,
                options: save ? SAVE_OPTIONS : OPEN_OPTIONS,
                fileName: null, title: '', okLabel: '', nameLabel: '', extension: '',
                client: null, sinks: new Map(), cookies: 0, controls: new Map(), site: 0,
                folder: '', defaultFolder: '', results: null, standing: null };
            /** What the dialog still holds goes with it: its site, and the sinks never unadvised. */
            const lastRelease = async()=>{
                const thread = host.callerThread?.();
                const held = [...state.sinks.values()];
                state.sinks.clear();
                await (state.site === 0 ? 0 : keepSite(state, 0));
                for (const sink of held)
                {
                    await host.callMethod(sink, SLOT_RELEASE, [], thread);
                }
            };
            return { state, lastRelease, interfaces: [
                { id: save ? IID_IFILESAVEDIALOG : IID_IFILEOPENDIALOG, methods },
                { id: IID_IFILEDIALOG, methods: common },
                { id: IID_IFILEDIALOG2, methods: second },
                { id: IID_IMODALWINDOW, methods: common.slice(0, 1) },
                { id: IID_IFILEDIALOGCUSTOMIZE, methods: customize,
                    also: [IID_IFILEDIALOGCUSTOMIZEALT] },
                { id: IID_IEXPLORERBROWSEREVENTS, methods: browserEvents },
                { id: IID_ICOMMDLGBROWSER3, methods: browser,
                    also: [IID_ICOMMDLGBROWSER, IID_ICOMMDLGBROWSER2] },
                { id: IID_IOLEWINDOW, methods: oleWindow },
                { id: IID_IOBJECTWITHSITE, methods: withSite },
                { id: IID_ISERVICEPROVIDER, methods: services },
            ] };
        });
    }
}
