/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The shell32 exports built on its others and on kernel32's: environment
 * strings expanded in place, a folder's path with a subdirectory under it,
 * an item id list for a path, the known folders' lists, the cabinet
 * settings, the system image lists, the change notifications and the
 * helpers of a shell view this build has none of.
 */

import { createAdapter } from '../oleaut32/objects.js';
import { IUNKNOWN_METHODS } from '../ole32/objects.js';
import { describe } from '../common/com-interface.js';
import { wholeAddress } from '../common/pointers.js';
import { VARIANT } from '../common/variant.js';
import { utf16z } from '../common/utf16.js';
import { folderByGuid } from '../common/known-folders.js';
import { paired } from '../common/text.js';
import { asCaller } from '../after-wait.js';

/** @typedef {import('../common/text.js').Text} Text */
/** @typedef {import('../common/text.js').PairedHandler} PairedHandler */

const S_OK = 0;
const E_NOTIMPL = 0x80004001 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const E_NOINTERFACE = 0x80004002 | 0;

const MAX_PATH = 260;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_FILENAME_EXCED_RANGE = 206;
const ERROR_ALREADY_EXISTS = 183;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const CSIDL_FLAG_DONT_VERIFY = 0x4000;
const CSIDL_FLAG_CREATE = 0x8000;
const KF_FLAG_CREATE = 0x8000;
const KF_FLAG_DONT_VERIFY = 0x4000;
const KF_FLAG_DEFAULT_PATH = 0x400;
const KF_FLAG_NOT_PARENT_RELATIVE = 0x200;

/** SHGetNewLinkInfo's flags. */
const SHGNLI_PIDL = 0x1;
const SHGNLI_PREFIXNAME = 0x2;
const SHGNLI_NOUNIQUE = 0x4;
const SHGNLI_NOLNK = 0x8;

/** @param {number} code */
const fromWin32 = code=>((code & 0xffff) | 0x80070000) | 0;

/** CABINETSTATE: its size, then the flags and the defaults ReadCabinetState fills. */
const CABINETSTATE_SIZE = 12;
const CABINETSTATE_VERSION = 2;

/**
 * SHIL_*: the system image lists by index -- large, small, extra large,
 * the system's small, jumbo -- and the icon size of each.
 */
const IMAGE_SIZES = Object.freeze([32, 16, 48, 16, 256]);

const IID_IIMAGELIST = '{46EB5926-582E-4017-9FDF-E8998DAA0950}';
/** IImageList's methods after IUnknown's three. */
const IMAGE_LIST = Object.freeze([
    'HRESULT Add(HBITMAP hbmImage, HBITMAP hbmMask, int *pi)',
    'HRESULT ReplaceIcon(int i, HICON hicon, int *pi)',
    'HRESULT SetOverlayImage(int iImage, int iOverlay)',
    'HRESULT Replace(int i, HBITMAP hbmImage, HBITMAP hbmMask)',
    'HRESULT AddMasked(HBITMAP hbmImage, COLORREF crMask, int *pi)',
    'HRESULT Draw(IMAGELISTDRAWPARAMS *pimldp)',
    'HRESULT Remove(int i)',
    'HRESULT GetIcon(int i, UINT flags, HICON *picon)',
    'HRESULT GetImageInfo(int i, IMAGEINFO *pImageInfo)',
    'HRESULT Copy(int iDst, IUnknown *punkSrc, int iSrc, UINT uFlags)',
    'HRESULT Merge(int i1, IUnknown *punk2, int i2, int dx, int dy, REFIID riid, void **ppv)',
    'HRESULT Clone(REFIID riid, void **ppv)',
    'HRESULT GetImageRect(int i, RECT *prc)',
    'HRESULT GetIconSize(int *cx, int *cy)',
    'HRESULT SetIconSize(int cx, int cy)',
    'HRESULT GetImageCount(int *pi)',
    'HRESULT SetImageCount(UINT uNewCount)',
    'HRESULT SetBkColor(COLORREF clrBk, COLORREF *pclr)',
    'HRESULT GetBkColor(COLORREF *pclr)',
    'HRESULT BeginDrag(int iTrack, int dxHotspot, int dyHotspot)',
    'HRESULT EndDrag(void)',
    'HRESULT DragEnter(HWND hwndLock, int x, int y)',
    'HRESULT DragLeave(HWND hwndLock)',
    'HRESULT DragMove(int x, int y)',
    'HRESULT SetDragCursorImage(IUnknown *punk, int iDrag, int dxHotspot, int dyHotspot)',
    'HRESULT DragShowNolock(BOOL fShow)',
    'HRESULT GetDragImage(POINT *ppt, POINT *pptHotspot, REFIID riid, void **ppv)',
    'HRESULT GetItemFlags(int i, DWORD *dwFlags)',
    'HRESULT GetOverlayImage(int iOverlay, int *piIndex)',
]);

const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';
const IID_IPROPERTYSTORE = '{886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99}';
const E_FAIL = 0x80004005 | 0;
/** PROPVARIANT types a store copies as they are: none of them points anywhere. */
const SCALAR_TYPES = Object.freeze(new Set([0, 1, 2, 3, 4, 5, 11, 16, 17, 18, 19, 20, 21, 22,
    23, 64]));
const VT_LPWSTR = 31;
/** A PROPERTYKEY: its format GUID and property id. */
const PROPERTYKEY_BYTES = 20;

/** SIID_MAX_ICONS: the stock icons are numbered from 0 to one below it. */
const SIID_MAX_ICONS = 181;
const SHGSI_ICON = 0x100;
const IID_IIMAGELIST2 = '{192B9D83-50FC-457B-90A0-2B82A8B5DAE1}';

/**
 * @typedef {Object} ExtrasHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} [allocate]
 * @property {(address: number) => void} [free]
 * @property {(library: string) => Record<string, { handler: (args: number[]) => any }>
 *     | undefined} [library]
 * @property {(object: any, iid: string) => number} [publish]
 * @property {(api: string, detail: string) => void} [divergence]
 *
 * @typedef {Object} ExtrasParts
 * @property {Record<string, { handler: (args: number[]) => any }>} table
 *           shell32's own exports, which these call as a program would: read
 *           when a call is made, the table being built when these are.
 * @property {(path: string) => number} listFor  An item id list for a path; 0 for no memory.
 * @property {(path: string) => boolean} exists  Whether the volume has the path.
 * @property {boolean} volume  whether there is one to look in
 * @property {(name: string) => string | null} folderPath  a known folder's, by its name
 * @property {(name: string) => { text: string, attributes: number } | null} parse
 *           What the desktop folder's ParseDisplayName finds for a name.
 */

/**
 * @param {ExtrasHost} host @param {ExtrasParts} parts
 */
export function createShellExtras(host, parts){
    const { guest } = host;
    /** A PROPVARIANT, laid out as a VARIANT is. */
    const PV = VARIANT.at(guest.pointerSize);
    /**
     * SHSTOCKICONINFO: cbSize, hIcon (a handle wide, on its own boundary),
     * iSysImageIndex, iIcon, then szPath[MAX_PATH].
     */
    const STOCK = guest.pointerSize === 8 ? { icon: 8, image: 16, index: 20, path: 24 }
        : { icon: 4, image: 8, index: 12, path: 16 };
    const SHSTOCKICONINFO_SIZE = STOCK.path + MAX_PATH * 2;
    const { listFor, exists, parse } = parts;
    /** @param {string} name @param {number[]} args */
    const kernel32 = async(name, args)=>{
        const target = host.library?.('KERNEL32.dll')?.[name];
        if (!target)
        {
            throw new Error(`shell32: KERNEL32.dll!${name} is not there to build on`);
        }
        return /** @type {number} */ (await target.handler(args)) >>> 0;
    };
    /** A DWORD answered through an out-parameter the caller may leave NULL. @param {number} address @param {number} value */
    const answerOut = (address, value)=>{
        if (address !== 0)
        {
            guest.set32(address, value);
        }
    };
    /** An address or a handle, the same way. @param {number} address @param {number} value */
    const answerPtr = (address, value)=>{
        if (address !== 0)
        {
            guest.setPtr(address, value);
        }
    };

    /**
     * A block of guest memory for the length of `body`; `failed` when there
     * is none to be had, which is the call's own out-of-memory answer.
     *
     * @template T
     * @param {number} size @param {(address: number) => Promise<T>} body @param {T} failed
     */
    const scratch = async(size, body, failed)=>{
        const at = host.allocate?.(size) ?? 0;
        if (!at)
        {
            return failed;
        }
        try
        {
            return await body(at);
        }
        finally
        {
            host.free?.(at);
        }
    };

    /**
     * DoEnvironmentSubst: the string expanded into its own buffer when the
     * answer fits, `spare` characters besides, and the length with TRUE; otherwise
     * the buffer as it was and its size with FALSE (Wine's
     * test_DoEnvironmentSubst).
     *
     * @param {number[]} args @param {Text} text @param {number} [spare]
     */
    const doEnvironmentSubst = ([buffer, size], text, spare = 0)=>{
        const room = size >>> 0;
        if ((buffer >>> 0) === 0)
        {
            return room & 0xffff;
        }
        return scratch(0x8000 * text.unit, async at=>{
            const needed = await kernel32(text.wide ? 'ExpandEnvironmentStringsW'
                : 'ExpandEnvironmentStringsA', [buffer, at, 0x8000]);
            if (needed === 0 || needed + spare > room)
            {
                return room & 0xffff;
            }
            guest.copy(buffer, at, needed * text.unit);
            return ((1 << 16) | (needed & 0xffff)) >>> 0;
        }, room & 0xffff);
    };

    /** A directory with those it lies in: 0, or the error. @param {string} path */
    const makeDirectory = async path=>{
        const made = await scratch((path.length + 1) * 2, async at=>{
            guest.W.write(at, path);
            return /** @type {number} */ (
                await parts.table.SHCreateDirectoryExW.handler([0, at, 0])) >>> 0;
        }, ERROR_NOT_ENOUGH_MEMORY);
        return made === ERROR_ALREADY_EXISTS ? 0 : made;
    };

    /**
     * Where a known folder is, or null: this Windows may not have it, and a 32-bit process is
     * told of no 64-bit program folder.
     *
     * @param {import('../common/known-folders.js').KnownFolder} row
     */
    const pathOf = row=>(row.id.endsWith('X64') && guest.pointerSize !== 8 ? null
        : parts.folderPath(row.name));

    /**
     * SHGetFolderPathAndSubDir for either width: the folder's path, the
     * subdirectory under it, verified or made as the CSIDL's flags say.
     *
     * @param {number[]} args @param {Text} text
     */
    const folderPathAndSubDir = async([window, csidl, token, flags, subDir, path], text)=>{
        if ((path >>> 0) === 0)
        {
            return E_INVALIDARG;
        }
        const folder = parts.table[text.wide ? 'SHGetFolderPathW' : 'SHGetFolderPathA'];
        const status = /** @type {number} */ (await folder.handler([window,
            (csidl & ~CSIDL_FLAG_CREATE) | CSIDL_FLAG_DONT_VERIFY, token, flags, path])) | 0;
        if (status < 0)
        {
            return status;
        }
        const base = text.optional(path, 0x8000) ?? '';
        const sub = text.optional(subDir, 0x8000) ?? '';
        const full = sub === '' || sub === '\\' ? base : `${base}\\${sub.replace(/^\\+/, '')}`;
        if (text.length(full) >= MAX_PATH)
        {
            return fromWin32(ERROR_FILENAME_EXCED_RANGE);
        }
        if ((csidl & CSIDL_FLAG_CREATE) !== 0 && !exists(full))
        {
            const made = await makeDirectory(full);
            if (made !== 0)
            {
                return fromWin32(made);
            }
        }
        else if ((csidl & CSIDL_FLAG_DONT_VERIFY) === 0 && !exists(full))
        {
            return fromWin32(ERROR_PATH_NOT_FOUND);
        }
        text.write(path, full);
        return S_OK;
    };

    /**
     * An item id list for a path the volume has, or 0: ILCreateFromPath and
     * SHSimpleIDListFromPath alike.
     *
     * @param {string | null} path
     */
    const listForPath = path=>{
        if (path === null || path === '')
        {
            return 0;
        }
        const found = parse(path);
        return found === null ? 0 : listFor(found.text);
    };

    /** An image list's methods: only its size answers, nothing is drawn into it. */
    /** @type {readonly import('../../bridge/com-seam.js').ComMethodDescription[]} */
    const imageListMethods = Object.freeze([...IUNKNOWN_METHODS,
        ...describe(IID_IIMAGELIST, IMAGE_LIST, {
            GetIconSize: (/** @type {{ size: number }} */ { size }, [cx, cy])=>{
                answerOut(cx, size);
                answerOut(cy, size);
                return S_OK;
            },
        }).methods]);
    /**
     * @type {{ pointer: number, adapter: { addRef: () => number } }[]}
     * The system image lists, made the first time one is asked for.
     */
    const imageLists = [];
    /**
     * A system image list, and a reference for the caller when it is to own
     * one: SHGetImageList hands one out, Shell_GetImageLists does not.
     *
     * @param {number} index @param {boolean} [owned]
     */
    const imageList = (index, owned = false)=>{
        if (imageLists[index] === undefined && host.publish)
        {
            const adapter = createAdapter({ size: IMAGE_SIZES[index] },
                { [IID_IIMAGELIST]: imageListMethods, [IID_IIMAGELIST2]: imageListMethods });
            // The lists are the process's: one reference kept for as long as it runs.
            imageLists[index] = { pointer: host.publish(adapter, IID_IIMAGELIST), adapter };
        }
        const list = imageLists[index];
        if (list && owned)
        {
            list.adapter.addRef();
        }
        return list?.pointer ?? 0;
    };
    let toldImageLists = false;

    /** @type {string | null} What SetCurrentProcessExplicitAppUserModelID named. */
    let appUserModelId = null;

    /**
     * A string in task memory, which the caller frees with CoTaskMemFree; 0
     * when there is none to be had.
     *
     * @param {string} text
     */
    const taskString = async(text, as = asCaller(host))=>{
        const alloc = host.library?.('ole32.dll')?.CoTaskMemAlloc;
        const bytes = utf16z(text);
        const at = alloc ? wholeAddress(await as(()=>alloc.handler([bytes.length]))) : 0;
        if (at)
        {
            guest.setBytes(at, bytes);
        }
        return at;
    };

    /**
     * A property store's methods over the values it was given, by key: a
     * scalar as it was, a string copied, any other type refused.
     */
    /** @type {readonly import('../../bridge/com-seam.js').ComMethodDescription[]} */
    const propertyStoreMethods = Object.freeze([
        ...IUNKNOWN_METHODS,
        { sig: 'HRESULT GetCount(DWORD *cProps)',
            name: 'GetCount', invoke: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                answerOut(out, object.state.values.size);
                return S_OK;
            } },
        { sig: 'HRESULT GetAt(DWORD iProp, PROPERTYKEY *pkey)',
            name: 'GetAt', invoke: (object, [index, key])=>{
                const found = [...object.state.values.values()][index >>> 0];
                if (!found || key === 0)
                {
                    return E_INVALIDARG;
                }
                guest.copy(key, found.at, PROPERTYKEY_BYTES);
                return S_OK;
            } },
        { sig: 'HRESULT GetValue(REFPROPERTYKEY key, PROPVARIANT *pv)',
            name: 'GetValue', invoke: async(object, [key, value])=>{
                if (key === 0 || value === 0)
                {
                    return E_INVALIDARG;
                }
                const found = object.state.values.get(keyOf(key));
                if (found && found.text === undefined)
                {
                    guest.copy(value, found.at + PROPERTYKEY_BYTES, PV.SIZE);
                    return S_OK;
                }
                guest.fill(value, 0, PV.SIZE);
                if (found)
                {
                    guest.set16(value, VT_LPWSTR);
                    guest.setPtr(value + PV.value, await taskString(
                        /** @type {string} */ (found.text)));
                }
                return S_OK;
            } },
        { sig: 'HRESULT SetValue(REFPROPERTYKEY key, REFPROPVARIANT propvar)',
            name: 'SetValue', invoke: (object, [key, value])=>{
                if (key === 0 || value === 0)
                {
                    return E_INVALIDARG;
                }
                const type = guest.u16(value);
                if (type !== VT_LPWSTR && !SCALAR_TYPES.has(type))
                {
                    return E_NOTIMPL;
                }
                // The store keeps the key and the value past the call: in the heap,
                // one block of the two, as a property store's own memory.
                const at = host.allocate?.(PROPERTYKEY_BYTES + PV.SIZE) ?? 0;
                if (at === 0)
                {
                    return E_OUTOFMEMORY;
                }
                guest.copy(at, key, PROPERTYKEY_BYTES);
                guest.copy(at + PROPERTYKEY_BYTES, value, PV.SIZE);
                const values = object.state.values;
                const name = keyOf(key);
                const old = values.get(name);
                if (old)
                {
                    host.free?.(old.at);
                }
                values.set(name, type === VT_LPWSTR
                    ? { at, text: guest.optionalText(guest.ptr(value + PV.value), true, 0x8000)
                        ?? '' }
                    : { at });
                return S_OK;
            } },
        /** The values are kept as they are set. */
        { sig: 'HRESULT Commit(void)', name: 'Commit', invoke: ()=>S_OK },
    ]);
    /** @param {number} key  A PROPERTYKEY: its GUID and property id, as the store's own key. */
    const keyOf = key=>`${guest.guid(key)}/${guest.u32(key + 16)}`;


    /**
     * SHGetNewLinkInfo for either width: the name a shortcut to the target
     * would take in the directory -- its name with " - Shortcut", or
     * "Shortcut to " before it with SHGNLI_PREFIXNAME, then `.lnk` unless
     * SHGNLI_NOLNK, numbered past one that is there unless SHGNLI_NOUNIQUE.
     * A target that is not there has no shortcut (Wine's
     * test_sh_new_link_info); a shortcut's target is copied, not linked to.
     *
     * @type {PairedHandler}
     */
    const newLinkInfo = ([target, directory, out, mustCopy, flags], text)=>{
        answerOut(mustCopy, 0);
        const from = (flags & SHGNLI_PIDL) !== 0 ? null
            : text.optional(target, 0x8000);
        const into = text.optional(directory, 0x8000);
        if (from === null || into === null || (out >>> 0) === 0 || !exists(from))
        {
            return 0;
        }
        const leaf = from.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? from;
        if (/\.lnk$/i.test(leaf))
        {
            answerOut(mustCopy, 1);
        }
        const stem = (flags & SHGNLI_PREFIXNAME) !== 0 ? `Shortcut to ${leaf}`
            : `${leaf} - Shortcut`;
        const extension = (flags & SHGNLI_NOLNK) !== 0 ? '' : '.lnk';
        const base = `${into.replace(/\\+$/, '')}\\${stem}`;
        const unique = (flags & SHGNLI_NOUNIQUE) === 0;
        let name = `${base}${extension}`;
        for (let n = 2; n < 0x10000; n++)
        {
            if (!unique || !exists(name))
            {
                break;
            }
            name = `${base} (${n})${extension}`;
        }
        text.write(out, name);
        return 1;
    };

    /** The notifications registered, by the number SHChangeNotifyRegister answered. */
    const notifications = new Set();
    let nextNotification = 1;

    const functions = paired(guest, {
        DoEnvironmentSubst: {
            text: true,
            sig: 'DWORD DoEnvironmentSubst(LPTSTR pszSrc, UINT cchSrc)',
            handler: (args, text)=>doEnvironmentSubst(args, text),
            A: {
                why: 'documented: the answer has to leave a character of the buffer to spare',
                handler: (args, text)=>doEnvironmentSubst(args, text, 1),
            },
        },

        SHGetFolderPathAndSubDir: {
            text: true,
            sig: 'HRESULT SHGetFolderPathAndSubDir(HWND hwnd, int csidl, HANDLE hToken, DWORD '
                + 'dwFlags, LPCTSTR pszSubDir, LPTSTR pszPath)',
            handler: folderPathAndSubDir,
        },

        /** NULL for a path not there. */
        ILCreateFromPath: {
            text: true,
            bare: 'W',
            sig: 'PIDLIST_ABSOLUTE ILCreateFromPath(PCTSTR pszPath)',
            handler: ([path], text)=>listForPath(text.optional(path, 0x8000)),
        },

        /**
         * The wide spelling, as on every NT: the list of the path, NULL for
         * one not there.
         */
        SHSimpleIDListFromPath: {
            sig: 'PIDLIST_ABSOLUTE SHSimpleIDListFromPath(PCWSTR pszPath)',
            /** @param {number[]} args */
            handler: ([path])=>listForPath(guest.W.optional(path, 0x8000)),
        },

        SHILCreateFromPath: {
            sig: 'HRESULT SHILCreateFromPath(PCWSTR pszPath, PIDLIST_ABSOLUTE *ppidl, '
                + 'DWORD *rgfInOut)',
            /** @param {number[]} args */
            handler: ([path, out, attributes])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                const found = parse(guest.W.optional(path, 0x8000) ?? '');
                answerPtr(out, 0);
                if (found === null)
                {
                    return fromWin32(2);
                }
                const list = listFor(found.text);
                answerPtr(out, list);
                if (wholeAddress(attributes) !== 0)
                {
                    answerOut(attributes, guest.u32(attributes) & found.attributes);
                }
                return list === 0 ? E_OUTOFMEMORY : S_OK;
            },
        },

        /**
         * The desktop folder's ParseDisplayName, the list in ppidl and the
         * attributes asked for in psfgaoOut.
         */
        SHParseDisplayName: {
            sig: 'HRESULT SHParseDisplayName(PCWSTR pszName, IBindCtx *pbc, '
                + 'PIDLIST_ABSOLUTE *ppidl, SFGAOF sfgaoIn, SFGAOF *psfgaoOut)',
            /** @param {number[]} args */
            handler: ([name, , out, wanted, attributesOut])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                answerPtr(out, 0);
                answerOut(attributesOut, 0);
                const text = guest.optionalText(name, true, 0x8000);
                if (text === null)
                {
                    return E_INVALIDARG;
                }
                const found = parse(text);
                if (found === null)
                {
                    return fromWin32(2);
                }
                const list = listFor(found.text);
                answerPtr(out, list);
                answerOut(attributesOut, (found.attributes & wanted) >>> 0);
                return list === 0 ? E_OUTOFMEMORY : S_OK;
            },
        },

        /** A list for a folder with a path or without one, and none for a GUID nobody knows. */
        SHGetKnownFolderIDList: {
            sig: 'HRESULT SHGetKnownFolderIDList(REFKNOWNFOLDERID rfid, DWORD dwFlags, '
                + 'HANDLE hToken, PIDLIST_ABSOLUTE *ppidl)',
            /** @param {number[]} args */
            handler: ([id, , token, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                answerPtr(out, 0);
                if (id === 0)
                {
                    return E_INVALIDARG;
                }
                const row = folderByGuid(guest.guid(id));
                if (row?.csidl)
                {
                    return parts.table.SHGetFolderLocation.handler(
                        [0, row.csidl[0], token, 0, out]);
                }
                const name = row && (row.parsing ?? pathOf(row));
                if (!name)
                {
                    return fromWin32(ERROR_FILE_NOT_FOUND);
                }
                const list = listFor(name);
                answerPtr(out, list);
                return list === 0 ? E_OUTOFMEMORY : S_OK;
            },
        },

        /**
         * The folder's path in task memory, the caller's to CoTaskMemFree, and a null there on
         * any failure. One that is not on the volume is refused, unless the caller asks for it
         * to be made or not looked for; one with no path at all is another error.
         */
        SHGetKnownFolderPath: {
            sig: 'HRESULT SHGetKnownFolderPath(REFKNOWNFOLDERID rfid, DWORD dwFlags, '
                + 'HANDLE hToken, PWSTR *ppszPath)',
            /** @param {number[]} args */
            handler: async([id, flags, , out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                answerPtr(out, 0);
                if (id === 0
                    || (flags & (KF_FLAG_NOT_PARENT_RELATIVE | KF_FLAG_DEFAULT_PATH))
                        === KF_FLAG_NOT_PARENT_RELATIVE)
                {
                    return E_INVALIDARG;
                }
                const row = folderByGuid(guest.guid(id));
                if (row?.parsing)
                {
                    return E_FAIL;
                }
                const path = row && pathOf(row);
                if (!path)
                {
                    return fromWin32(ERROR_FILE_NOT_FOUND);
                }
                if (parts.volume && !exists(path))
                {
                    const made = (flags & KF_FLAG_CREATE) !== 0 ? await makeDirectory(path)
                        : (flags & KF_FLAG_DONT_VERIFY) !== 0 ? 0 : ERROR_FILE_NOT_FOUND;
                    if (made !== 0)
                    {
                        return fromWin32(made);
                    }
                }
                const at = await taskString(path);
                answerPtr(out, at);
                return at ? S_OK : E_OUTOFMEMORY;
            },
        },

        /**
         * The defaults Explorer starts with, no setting having been saved:
         * FALSE, which says so, with the structure filled.
         */
        ReadCabinetState: {
            sig: 'BOOL ReadCabinetState(CABINETSTATE *pcs, int cLength)',
            /** @param {number[]} args */
            handler: ([state, length])=>{
                if (wholeAddress(state) === 0 || (length | 0) < CABINETSTATE_SIZE)
                {
                    return 0;
                }
                const bytes = new Uint8Array(CABINETSTATE_SIZE);
                const view = new DataView(bytes.buffer);
                view.setUint16(0, CABINETSTATE_SIZE, true);
                view.setUint16(2, CABINETSTATE_VERSION, true);
                // fNewWindowMode off, fDontPrettyNames off, fShowCompColor and
                // fShowAllObjects as a fresh install: the menu's full paths
                // off, file names shown with their case.
                view.setUint16(4, 0x0002 | 0x0004, true);
                view.setUint32(8, 0, true);
                guest.setBytes(state, bytes);
                return 0;
            },
        },

        /**
         * The process's system image list of that size, the same object
         * each time. It answers its size; holding no icons, it draws
         * nothing, and a HIMAGELIST call on it is not comctl32's list.
         */
        /**
         * The name the taskbar would group the process's windows under, kept
         * for the getter; one of 128 characters or more, which leaves no room
         * for its terminator in the 128 an ID may take, is E_INVALIDARG.
         */
        SetCurrentProcessExplicitAppUserModelID: {
            sig: 'HRESULT SetCurrentProcessExplicitAppUserModelID(PCWSTR AppID)',
            /** @param {number[]} args */
            handler: ([id])=>{
                const APP_USER_MODEL_ID_MAX = 128;
                const text = guest.optionalText(id, true, 0x8000);
                if (text === null || text.length >= APP_USER_MODEL_ID_MAX)
                {
                    return E_INVALIDARG;
                }
                appUserModelId = text;
                return S_OK;
            },
        },

        /**
         * The name the setter gave, in task memory; E_FAIL with a null until
         * one was (Wine's test_GetCurrentProcessExplicitAppUserModelID).
         */
        GetCurrentProcessExplicitAppUserModelID: {
            sig: 'HRESULT GetCurrentProcessExplicitAppUserModelID(PWSTR *AppID)',
            /** @param {number[]} args */
            handler: async([out])=>{
                answerPtr(out, 0);
                if (appUserModelId === null)
                {
                    return E_FAIL;
                }
                const at = await taskString(appUserModelId);
                answerPtr(out, at);
                return at ? S_OK : E_OUTOFMEMORY;
            },
        },

        /**
         * A property store for the window, through IUnknown or
         * IPropertyStore; any other interface is E_NOINTERFACE with a null
         * (Wine's test_SHGetPropertyStoreForWindow). Nothing reads what is
         * set in it: there is no taskbar to group or label the window by it.
         */
        SHGetPropertyStoreForWindow: {
            sig: 'HRESULT SHGetPropertyStoreForWindow(HWND hwnd, REFIID riid, void **ppv)',
            /** @param {number[]} args */
            handler: ([, riid, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                answerPtr(out, 0);
                const iid = (riid >>> 0) === 0 ? null : guest.guid(riid);
                if (iid !== IID_IUNKNOWN && iid !== IID_IPROPERTYSTORE)
                {
                    return E_NOINTERFACE;
                }
                if (!host.publish)
                {
                    return E_OUTOFMEMORY;
                }
                /** @type {Map<string, { at: number, text?: string }>} */
                const values = new Map();
                const adapter = createAdapter({ values },
                    { [IID_IPROPERTYSTORE]: propertyStoreMethods }, ()=>{
                        // What the store kept goes with it.
                        for (const kept of values.values())
                        {
                            host.free?.(kept.at);
                        }
                        values.clear();
                    });
                const pointer = host.publish(adapter, IID_IPROPERTYSTORE);
                answerPtr(out, pointer);
                return pointer ? S_OK : E_OUTOFMEMORY;
            },
        },

        /**
         * Where a stock icon is: in the shell's library, at the id's own
         * number, that library holding no icons here to number otherwise. No
         * handle and no system image index -- -1 -- for there is no picture;
         * an id out of range is E_INVALIDARG with both indexes -1, as is a
         * structure of any other size (Wine's test_SHGetStockIconInfo).
         */
        SHGetStockIconInfo: {
            sig: 'HRESULT SHGetStockIconInfo(SHSTOCKICONID siid, UINT uFlags, '
                + 'SHSTOCKICONINFO *psii)',
            /** @param {number[]} args */
            handler: async([id, flags, info])=>{
                if (wholeAddress(info) === 0 || guest.u32(info) !== SHSTOCKICONINFO_SIZE)
                {
                    return E_INVALIDARG;
                }
                answerOut(info + STOCK.icon, 0);
                if (guest.pointerSize === 8)
                {
                    answerOut(info + STOCK.icon + 4, 0);
                }
                answerOut(info + STOCK.image, -1);
                answerOut(info + STOCK.index, -1);
                if ((id | 0) < 0 || (id | 0) >= SIID_MAX_ICONS)
                {
                    return E_INVALIDARG;
                }
                if (((flags >>> 0) & SHGSI_ICON) !== 0)
                {
                    host.divergence?.('SHGetStockIconInfo',
                        'the shell\'s library holds no icons: no handle');
                }
                const system = await scratch(MAX_PATH * 2, async at=>{
                    const length = await kernel32('GetSystemDirectoryW', [at, MAX_PATH]);
                    return length > 0 && length < MAX_PATH ? guest.optionalText(at, true,
                        0x8000) : null;
                }, null);
                const path = system === null ? 'shell32.dll' : `${system}\\shell32.dll`;
                guest.writeWide(info + STOCK.path, path.slice(0, MAX_PATH - 1));
                answerOut(info + STOCK.index, id | 0);
                return S_OK;
            },
        },

        SHGetImageList: {
            sig: 'HRESULT SHGetImageList(int iImageList, REFIID riid, void **ppvObj)',
            /** @param {number[]} args */
            handler: ([index, riid, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                answerPtr(out, 0);
                const iid = (riid >>> 0) === 0 ? null : guest.guid(riid);
                if ((index >>> 0) >= IMAGE_SIZES.length)
                {
                    return E_INVALIDARG;
                }
                if (iid !== IID_IIMAGELIST && iid !== IID_IIMAGELIST2)
                {
                    return E_NOINTERFACE;
                }
                const list = imageList(index >>> 0, true);
                if (!list)
                {
                    return E_OUTOFMEMORY;
                }
                if (!toldImageLists)
                {
                    toldImageLists = true;
                    host.divergence?.('SHGetImageList', 'the system image lists hold no icons');
                }
                answerPtr(out, list);
                return S_OK;
            },
        },

        Shell_GetImageLists: {
            sig: 'BOOL Shell_GetImageLists(HIMAGELIST *phiml, HIMAGELIST *phimlSmall)',
            /** @param {number[]} args */
            handler: ([large, small])=>{
                answerPtr(large, imageList(0));
                answerPtr(small, imageList(1));
                return imageList(0) && imageList(1) ? 1 : 0;
            },
        },

        /**
         * A registration, numbered; nothing on this machine changes the shell
         * behind a program's back, so no message ever comes of it.
         */
        SHChangeNotifyRegister: {
            sig: 'ULONG SHChangeNotifyRegister(HWND hwnd, int fSources, LONG fEvents, UINT wMsg, '
                + 'int cEntries, const SHChangeNotifyEntry *pshcne)',
            /** @param {number[]} args */
            handler: ([window, , , , count, entries])=>{
                if ((count | 0) <= 0 || wholeAddress(entries) === 0 || (window >>> 0) === 0)
                {
                    return 0;
                }
                const id = nextNotification++;
                notifications.add(id);
                return id;
            },
        },

        SHChangeNotifyDeregister: {
            sig: 'BOOL SHChangeNotifyDeregister(ULONG ulID)',
            /** @param {number[]} args */
            handler: ([id])=>(notifications.delete(id >>> 0) ? 1 : 0),
        },

        /** There being no notification, there is nothing to lock: NULL. */
        SHChangeNotification_Lock: {
            sig: 'HANDLE SHChangeNotification_Lock(HANDLE hChange, DWORD dwProcId, '
                + 'PIDLIST_ABSOLUTE **pppidl, LONG *plEvent)',
            /** @param {number[]} args */
            handler: ([, , lists, event])=>{
                answerPtr(lists, 0);
                answerOut(event, 0);
                return 0;
            },
        },

        SHChangeNotification_Unlock: {
            sig: 'BOOL SHChangeNotification_Unlock(HANDLE hLock)',
            /** @param {number[]} args */
            handler: ([lock])=>((lock >>> 0) === 0 ? 0 : 1),
        },

        /**
         * There is no Explorer window to open; a folder is required, as it is
         * on Windows, and the call is taken as done.
         */
        SHOpenFolderAndSelectItems: {
            sig: 'HRESULT SHOpenFolderAndSelectItems(PCIDLIST_ABSOLUTE pidlFolder, UINT cidl, '
                + 'PCUITEMID_CHILD_ARRAY apidl, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([folder])=>(wholeAddress(folder) === 0 ? E_INVALIDARG : S_OK),
        },

        /**
         * Limits an edit control to the characters a name in the folder may
         * have. The edit control keeps whatever is typed in it here: E_NOTIMPL.
         */
        SHLimitInputEdit: {
            sig: 'HRESULT SHLimitInputEdit(HWND hwndEdit, IShellFolder *psf)',
            handler: ()=>E_NOTIMPL,
        },

        /** There is no shell view to make: E_NOTIMPL, a null where it would go. */
        SHCreateShellFolderView: {
            sig: 'HRESULT SHCreateShellFolderView(const SFV_CREATE *pcsfv, IShellView **ppsv)',
            /** @param {number[]} args */
            handler: ([create, out])=>{
                answerPtr(out, 0);
                return wholeAddress(create) === 0 || wholeAddress(out) === 0
                    ? E_INVALIDARG : E_NOTIMPL;
            },
        },

        SHGetNewLinkInfo: {
            text: true,
            sig: 'BOOL SHGetNewLinkInfo(LPCTSTR pszLinkTo, LPCTSTR pszDir, LPTSTR pszName, BOOL '
                + '*pfMustCopy, UINT uFlags)',
            handler: newLinkInfo,
        },

        /**
         * Nothing merged: the highest id is the adjustment, as for an empty
         * source menu.
         */
        Shell_MergeMenus: {
            sig: 'UINT Shell_MergeMenus(HMENU hmDst, HMENU hmSrc, UINT uInsert, UINT uIDAdjust, '
                + 'UINT uIDAdjustMax, ULONG uFlags)',
            /** @param {number[]} args */
            handler: ([, , , adjust])=>adjust >>> 0,
        },
    });
    return functions;
}
