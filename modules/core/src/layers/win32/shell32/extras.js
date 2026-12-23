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

import { signed } from '../../../system/signature.js';
import { createAdapter } from '../oleaut32/objects.js';
import { IUNKNOWN_METHODS } from '../ole32/objects.js';
import { describe } from '../common/com-interface.js';
import { wholeAddress } from '../common/pointers.js';
import { utf16z } from '../common/utf16.js';

const S_OK = 0;
const E_NOTIMPL = 0x80004001 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const E_NOINTERFACE = 0x80004002 | 0;
/** HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND). */
const HR_FILE_NOT_FOUND = 0x80070002 | 0;

const MAX_PATH = 260;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_FILENAME_EXCED_RANGE = 206;
const ERROR_ALREADY_EXISTS = 183;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const CSIDL_FLAG_DONT_VERIFY = 0x4000;
const CSIDL_FLAG_CREATE = 0x8000;
const KF_FLAG_CREATE = 0x8000;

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

/** The known folders this build has, as the CSIDL each is. */
const KNOWN_FOLDERS = Object.freeze({
    '{B4BFCC3A-DB2C-424C-B029-7FE99A87C641}': 0x0000, // FOLDERID_Desktop
    '{FDD39AD0-238F-46AF-ADB4-6C85480369C7}': 0x0005, // FOLDERID_Documents
    '{3EB685DB-65F9-4CF6-A03A-E3EF65729F3D}': 0x001a, // FOLDERID_RoamingAppData
    '{F1B32785-6FBA-4FCF-9D55-7B8E7F157091}': 0x001c, // FOLDERID_LocalAppData
    '{905E63B6-C1BF-494E-B29C-65B732D3D21A}': 0x0026, // FOLDERID_ProgramFiles
    '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}': 0x0025, // FOLDERID_System
    '{F38BF404-1D43-42F2-9305-67DE0B28FC23}': 0x0024, // FOLDERID_Windows
    '{0AC0837C-BBF8-452A-850D-79D08E667CA7}': 0x0011, // FOLDERID_ComputerFolder
    '{625B53C3-AB48-4EC1-BA1F-A1EF4146FC19}': 0x000b, // FOLDERID_StartMenu
    '{A77F5D77-2E2B-44C3-A6A2-ABA601054A51}': 0x0002, // FOLDERID_Programs
    '{B97D20BB-F46A-4C97-BA10-5E3608430854}': 0x0007, // FOLDERID_Startup
    '{1777F761-68AD-4D8A-87BD-30B759FA33DD}': 0x0006, // FOLDERID_Favorites
    '{4BD8D571-6D19-48D3-BE97-422220080E43}': 0x000d, // FOLDERID_Music
    '{33E28130-4E1E-4676-835A-98395C3BC3BB}': 0x0027, // FOLDERID_Pictures
    '{18989B1D-99B5-455B-841C-AB7C74E4DDFC}': 0x000e, // FOLDERID_Videos
    '{FD228CB7-AE11-4AE3-864C-16F3910AB8FE}': 0x0014, // FOLDERID_Fonts
    '{352481E8-33BE-4251-BA85-6007CAEDCF9D}': 0x0020, // FOLDERID_InternetCache
    '{D65231B0-B2F1-4857-A4CE-A8E7C6EA7D27}': 0x0029, // FOLDERID_SystemX86
    '{62AB5D82-FDC1-4DC3-A9DD-070D1D495D97}': 0x0023, // FOLDERID_ProgramData
    '{5E6C858F-0E22-4760-9AFE-EA3317B67173}': 0x0028, // FOLDERID_Profile
    '{F7F1ED05-9F6D-47A2-AAAE-29D317C6F066}': 0x002b, // FOLDERID_ProgramFilesCommon
    '{7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E}': 0x002a, // FOLDERID_ProgramFilesX86
    '{DE974D24-D9C6-4D3E-BF91-F4455120B917}': 0x002c, // FOLDERID_ProgramFilesCommonX86
    '{A4115719-D62E-491D-AA7C-E74B8BE3B067}': 0x0016, // FOLDERID_CommonStartMenu
    '{0139D44E-6AFE-49F2-8690-3DAFCAE6FFB8}': 0x0017, // FOLDERID_CommonPrograms
    '{82A5EA35-D9CD-47C5-9629-E15D2F714E6E}': 0x0018, // FOLDERID_CommonStartup
    '{C4AA340D-F20F-4863-AFEF-F87EF2E6BA25}': 0x0019, // FOLDERID_PublicDesktop
    '{ED4824AF-DCE4-45A8-81E2-FC7965083634}': 0x002e, // FOLDERID_PublicDocuments
});

/**
 * The 64-bit program folders, a 64-bit process's own: "not supported" in a 32-bit process, on
 * whichever Windows (KNOWNFOLDERID, Microsoft's).
 */
const KNOWN_FOLDERS_64 = Object.freeze({
    '{6D809377-6AF0-444B-8957-A3773F02200E}': 0x0026, // FOLDERID_ProgramFilesX64
    '{6365D5A7-0F0D-45E5-87F6-0DA56B6A4F7D}': 0x002b, // FOLDERID_ProgramFilesCommonX64
});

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
 * @property {(name: string) => { text: string, attributes: number } | null} parse
 *           What the desktop folder's ParseDisplayName finds for a name.
 */

/** @param {number} value */
const dwordBytes = value=>{
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
    return bytes;
};

/**
 * @param {ExtrasHost} host @param {ExtrasParts} parts
 */
export function createShellExtras(host, parts){
    const { guest } = host;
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
    /**
     * The CSIDL a known folder is here: E_INVALIDARG for one this build has not.
     *
     * @param {number} id  a KNOWNFOLDERID's address
     * @returns {{ hr: number, csidl: number }}
     */
    const knownFolder = id=>{
        const name = guest.guid(id);
        const wide = /** @type {Record<string, number>} */ (KNOWN_FOLDERS_64)[name];
        if (wide !== undefined)
        {
            return { hr: guest.pointerSize === 8 ? S_OK : HR_FILE_NOT_FOUND, csidl: wide };
        }
        const csidl = /** @type {Record<string, number>} */ (KNOWN_FOLDERS)[name];
        return csidl === undefined ? { hr: E_INVALIDARG, csidl: 0 } : { hr: S_OK, csidl };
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
     * DoEnvironmentSubst for either width: the string expanded into its own
     * buffer when the answer fits -- with a character to spare in the ANSI
     * spelling, as Windows documents -- and the length with TRUE; otherwise
     * the buffer as it was and its size with FALSE (Wine's
     * test_DoEnvironmentSubst).
     *
     * @param {boolean} isWide
     */
    const doEnvironmentSubst = isWide=>({
        argBytes: 8,
        /** @param {number[]} args */
        handler: async([buffer, size])=>{
            const room = size >>> 0;
            const unit = isWide ? 2 : 1;
            if ((buffer >>> 0) === 0)
            {
                return room & 0xffff;
            }
            return scratch(0x8000 * unit, async at=>{
                const needed = await kernel32(isWide ? 'ExpandEnvironmentStringsW'
                    : 'ExpandEnvironmentStringsA', [buffer, at, 0x8000]);
                const fits = needed !== 0 && (isWide ? needed <= room : needed < room);
                if (!fits)
                {
                    return room & 0xffff;
                }
                guest.copy(buffer, at, needed * unit);
                return ((1 << 16) | (needed & 0xffff)) >>> 0;
            }, room & 0xffff);
        },
    });

    /**
     * SHGetFolderPathAndSubDir for either width: the folder's path, the
     * subdirectory under it, verified or made as the CSIDL's flags say.
     *
     * @param {boolean} isWide
     */
    const folderPathAndSubDir = isWide=>({
        argBytes: 24,
        /** @param {number[]} args */
        handler: async([window, csidl, token, flags, subDir, path])=>{
            if ((path >>> 0) === 0)
            {
                return E_INVALIDARG;
            }
            const folder = parts.table[isWide ? 'SHGetFolderPathW' : 'SHGetFolderPathA'];
            const status = /** @type {number} */ (await folder.handler([window,
                (csidl & ~CSIDL_FLAG_CREATE) | CSIDL_FLAG_DONT_VERIFY, token, flags, path])) | 0;
            if (status < 0)
            {
                return status;
            }
            const base = guest.optionalText(path, isWide, 0x8000) ?? '';
            const sub = guest.optionalText(subDir, isWide, 0x8000) ?? '';
            const full = sub === '' || sub === '\\' ? base : `${base}\\${sub.replace(/^\\+/, '')}`;
            if (full.length >= MAX_PATH)
            {
                return fromWin32(ERROR_FILENAME_EXCED_RANGE);
            }
            if ((csidl & CSIDL_FLAG_CREATE) !== 0 && !exists(full))
            {
                const made = await scratch(utf16z(full).length, async at=>{
                    guest.writeWide(at, full);
                    return /** @type {number} */ (
                        await parts.table.SHCreateDirectoryExW.handler([0, at, 0])) >>> 0;
                }, ERROR_NOT_ENOUGH_MEMORY);
                if (made !== 0 && made !== ERROR_ALREADY_EXISTS)
                {
                    return fromWin32(made);
                }
            }
            else if ((csidl & CSIDL_FLAG_DONT_VERIFY) === 0 && !exists(full))
            {
                return fromWin32(ERROR_PATH_NOT_FOUND);
            }
            guest.setBytes(path, isWide ? utf16z(full)
                : Uint8Array.from(`${full}\0`, c=>c.charCodeAt(0) & 0xff));
            return S_OK;
        },
    });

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
    const taskString = async text=>{
        const alloc = host.library?.('ole32.dll')?.CoTaskMemAlloc;
        const bytes = utf16z(text);
        const at = alloc ? wholeAddress(await alloc.handler([bytes.length])) : 0;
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
                const bytes = new Uint8Array(16);
                if (found?.text !== undefined)
                {
                    bytes.set(dwordBytes(VT_LPWSTR), 0);
                    bytes.set(dwordBytes(await taskString(found.text)), 8);
                }
                else if (found)
                {
                    guest.copy(value, found.at + PROPERTYKEY_BYTES, 16);
                    return S_OK;
                }
                guest.setBytes(value, bytes);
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
                const at = host.allocate?.(PROPERTYKEY_BYTES + 16) ?? 0;
                if (at === 0)
                {
                    return E_OUTOFMEMORY;
                }
                guest.copy(at, key, PROPERTYKEY_BYTES);
                guest.copy(at + PROPERTYKEY_BYTES, value, 16);
                const values = object.state.values;
                const name = keyOf(key);
                const old = values.get(name);
                if (old)
                {
                    host.free?.(old.at);
                }
                values.set(name, type === VT_LPWSTR
                    ? { at, text: guest.optionalText(guest.ptr(value + 8), true, 0x8000) ?? '' }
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
     * @param {boolean} isWide
     */
    const newLinkInfo = isWide=>({
        argBytes: 20,
        /** @param {number[]} args */
        handler: ([target, directory, out, mustCopy, flags])=>{
            answerOut(mustCopy, 0);
            const from = (flags & SHGNLI_PIDL) !== 0 ? null
                : guest.optionalText(target, isWide, 0x8000);
            const into = guest.optionalText(directory, isWide, 0x8000);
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
            guest.setBytes(out, isWide ? utf16z(name)
                : Uint8Array.from(`${name}\0`, c=>c.charCodeAt(0) & 0xff));
            return 1;
        },
    });

    /** The notifications registered, by the number SHChangeNotifyRegister answered. */
    const notifications = new Set();
    let nextNotification = 1;

    const functions = {
        DoEnvironmentSubstA: doEnvironmentSubst(false),
        DoEnvironmentSubstW: doEnvironmentSubst(true),

        SHGetFolderPathAndSubDirA: signed(
            'HRESULT SHGetFolderPathAndSubDirA(HWND hwnd, int csidl, HANDLE hToken, '
            + 'DWORD dwFlags, LPCSTR pszSubDir, LPSTR pszPath)',
            folderPathAndSubDir(false)),
        SHGetFolderPathAndSubDirW: signed(
            'HRESULT SHGetFolderPathAndSubDirW(HWND hwnd, int csidl, HANDLE hToken, '
            + 'DWORD dwFlags, LPCSTR pszSubDir, LPSTR pszPath)',
            folderPathAndSubDir(true)),

        /** NULL for a path not there. */
        ILCreateFromPathA: {
            sig: 'PIDLIST_ABSOLUTE ILCreateFromPathA(PCSTR pszPath)',
            /** @param {number[]} args */
            handler: ([path])=>listForPath(guest.optionalText(path, false, 0x8000)),
        },
        ILCreateFromPathW: {
            sig: 'PIDLIST_ABSOLUTE ILCreateFromPathW(PCSTR pszPath)',
            /** @param {number[]} args */
            handler: ([path])=>listForPath(guest.optionalText(path, true, 0x8000)),
        },

        /**
         * The wide spelling, as on every NT: the list of the path, NULL for
         * one not there.
         */
        SHSimpleIDListFromPath: {
            sig: 'PIDLIST_ABSOLUTE SHSimpleIDListFromPath(PCWSTR pszPath)',
            /** @param {number[]} args */
            handler: ([path])=>listForPath(guest.optionalText(path, true, 0x8000)),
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
                const found = parse(guest.optionalText(path, true, 0x8000) ?? '');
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

        /**
         * The CSIDL's list for a known folder this build has; E_INVALIDARG
         * for one it has not.
         */
        SHGetKnownFolderIDList: {
            sig: 'HRESULT SHGetKnownFolderIDList(REFKNOWNFOLDERID rfid, DWORD dwFlags, '
                + 'HANDLE hToken, PIDLIST_ABSOLUTE *ppidl)',
            /** @param {number[]} args */
            handler: ([id, , token, out])=>{
                if (wholeAddress(out) === 0 || (id >>> 0) === 0)
                {
                    return E_INVALIDARG;
                }
                const { hr, csidl } = knownFolder(id);
                if (hr !== S_OK)
                {
                    answerPtr(out, 0);
                    return hr;
                }
                return parts.table.SHGetFolderLocation.handler([0, csidl, token, 0, out]);
            },
        },

        /**
         * The folder's path in task memory, the caller's to CoTaskMemFree;
         * KF_FLAG_CREATE makes it. A null where it would go on any failure.
         */
        SHGetKnownFolderPath: {
            sig: 'HRESULT SHGetKnownFolderPath(REFKNOWNFOLDERID rfid, DWORD dwFlags, '
                + 'HANDLE hToken, PWSTR *ppszPath)',
            /** @param {number[]} args */
            handler: async([id, flags, token, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                answerPtr(out, 0);
                const folder = (id >>> 0) === 0 ? { hr: E_INVALIDARG, csidl: 0 }
                    : knownFolder(id);
                if (folder.hr !== S_OK)
                {
                    return folder.hr;
                }
                const create = ((flags >>> 0) & KF_FLAG_CREATE) !== 0 ? CSIDL_FLAG_CREATE : 0;
                const found = await scratch(MAX_PATH * 2, async at=>{
                    const hr = /** @type {number} */ (await parts.table.SHGetFolderPathW.handler(
                        [0, folder.csidl | create, token, 0, at])) | 0;
                    return hr < 0 ? { hr, path: null } : { hr: S_OK, path: guest.optionalText(at,
                        true, 0x8000) };
                }, { hr: E_OUTOFMEMORY, path: null });
                if (found.path === null)
                {
                    return found.hr;
                }
                const at = await taskString(found.path);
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

        SHGetNewLinkInfoA: signed(
            'BOOL SHGetNewLinkInfoA(LPCSTR pszLinkTo, LPCSTR pszDir, LPSTR pszName, '
            + 'BOOL *pfMustCopy, UINT uFlags)',
            newLinkInfo(false)),
        SHGetNewLinkInfoW: signed(
            'BOOL SHGetNewLinkInfoW(LPCSTR pszLinkTo, LPCSTR pszDir, LPSTR pszName, '
            + 'BOOL *pfMustCopy, UINT uFlags)',
            newLinkInfo(true)),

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
    };
    // The name without a spelling is the wide one, as on every NT shell.
    return { ...functions, ILCreateFromPath: functions.ILCreateFromPathW };
}
