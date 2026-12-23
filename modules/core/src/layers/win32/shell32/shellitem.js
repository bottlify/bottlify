/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Shell items: IShellItem, the object Vista's shell and its file dialogs
 * hand round in place of a bare item id list. An item here is its absolute
 * id list and nothing else -- what it names, its name and its attributes are
 * read from the namespace each time they are asked for, so an item outlives
 * nothing it describes. The same object answers IPersistIDList, which gives
 * the list back, and IShellItemImageFactory, which has no picture to give.
 */

import { createAdapter } from '../oleaut32/objects.js';
import { IUNKNOWN_METHODS } from '../ole32/objects.js';
import { itemsOf, listBytes, parentOf } from './namespace.js';
import { wholeAddress } from '../common/pointers.js';
import { utf16z } from '../common/utf16.js';

const S_OK = 0;
const S_FALSE = 1;
const E_NOTIMPL = 0x80004001 | 0;
const E_NOINTERFACE = 0x80004002 | 0;
const E_FAIL = 0x80004005 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
/** HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND) */
const E_FILE_NOT_FOUND = 0x80070002 | 0;
/** MK_E_NOOBJECT: what BindToHandler answers for a handler the item has not. */
const MK_E_NOOBJECT = 0x800401e5 | 0;

const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';
export const IID_ISHELLITEM = '{43826D1E-E718-42EE-BC55-A1E261C37BFE}';
const IID_IPERSIST = '{0000010C-0000-0000-C000-000000000046}';
const IID_IPERSISTIDLIST = '{1079ACFC-29BD-11D3-8E0D-00C04F6837D5}';
const IID_ISHELLITEMIMAGEFACTORY = '{BCC18B79-BA16-442F-80C4-8A59C30C463B}';
/** CLSID_ShellItem, which IPersist names the object's class as. */
const CLSID_SHELLITEM = '{9AC9FBE1-E0A2-4AD6-B4EE-E212013EA917}';
/** BHID_SFObject: the item bound as the IShellFolder it is. */
const BHID_SFOBJECT = '{3981E224-F559-11D3-8E3A-00C04F6837D5}';

/** SHGDN_INFOLDER and SHGDN_FORPARSING, which a SIGDN carries in its low word. */
const SHGDN_INFOLDER = 0x0001;
const SHGDN_FORPARSING = 0x8000;
const SIGDN_FILESYSPATH = 0x80058000;
const SIGDN_URL = 0x80068000;

const IID_ISHELLITEMARRAY = '{B63EA76D-1F85-456F-A19C-48159EFA858B}';
const IID_IENUMSHELLITEMS = '{70629033-E363-4A28-A567-0DB78006E6D7}';

/**
 * What the file dialogs take from the shell: the item of a path, there or not, and the array
 * of several, each a pointer or 0.
 */
export const ITEMS_OF_PATHS = Symbol('itemsOfPaths');

/** What the desktop is called, as a browser shows it. */
const DESKTOP_NAME = 'Desktop';

/** The longest list read out of guest memory: past it a list is no list. */
const MAX_LIST = 0x10000;

/**
 * @typedef {Object} ShellItemHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate  The heap ILFree frees.
 * @property {(address: number) => void} [free]
 * @property {(object: import('../oleaut32/objects.js').ComAdapter, iid: string) => number} publish
 * @property {(library: string) => Record<string, { handler: (args: number[]) => any }>
 *     | undefined} [library]
 */

/**
 * @typedef {Object} ShellItemNamespace
 * @property {(text: string) => import('./namespace.js').NamespaceItem | null} describe
 * @property {(pointer: number) => string | null | undefined} folderAt
 * @property {(name: string) => { text: string } | null} parse
 * @property {(list: number, riid: number, out: number) => number} bind
 */

/**
 * @typedef {Object} ItemState
 * @property {Uint8Array} list  Its absolute id list, the terminator included.
 */

/**
 * @param {ShellItemHost} host @param {ShellItemNamespace} namespace
 */
export function createShellItems(host, namespace){
    const { guest } = host;
    /** A DWORD answered through an out-parameter the caller may leave NULL. @param {number} at @param {number} value */
    const answerOut = (at, value)=>{
        if (at !== 0)
        {
            guest.set32(at, value);
        }
    };
    /** An address or a handle, the same way. @param {number} at @param {number} value */
    const answerPtr = (at, value)=>{
        if (at !== 0)
        {
            guest.setPtr(at, value);
        }
    };

    /**
     * A list's bytes as guest memory has them, its terminator included, or
     * null for a list that does not end.
     *
     * @param {number} at
     * @returns {Uint8Array | null}
     */
    const listAt = at=>{
        let length = 0;
        for (let cb = guest.u32(at) & 0xffff; cb !== 0; cb = guest.u32(at + length) & 0xffff)
        {
            length += cb;
            if (length > MAX_LIST)
            {
                return null;
            }
        }
        return guest.snapshot(at, length + 2);
    };

    /** @param {Uint8Array} first @param {Uint8Array} second  Two lists as one. */
    const joined = (first, second)=>{
        const bytes = new Uint8Array(first.length - 2 + second.length);
        bytes.set(first.subarray(0, first.length - 2));
        bytes.set(second, first.length - 2);
        return bytes;
    };

    const DESKTOP = Uint8Array.of(0, 0);

    /**
     * A list put where the program can free it with ILFree; 0 when there is
     * no memory.
     *
     * @param {Uint8Array} bytes
     */
    const placed = bytes=>{
        const at = wholeAddress(host.allocate(bytes.length));
        if (at)
        {
            guest.setBytes(at, bytes);
        }
        return at;
    };

    /**
     * What `body` makes of a list put in guest memory for the length of it.
     *
     * @template T @param {Uint8Array} bytes @param {(at: number) => T} body @param {T} failed
     */
    const withList = (bytes, body, failed)=>{
        const at = placed(bytes);
        if (!at)
        {
            return failed;
        }
        try
        {
            return body(at);
        }
        finally
        {
            host.free?.(at);
        }
    };

    /** @param {Uint8Array} list  Its last item's text; undefined for the desktop. */
    const textOf = list=>withList(list, at=>itemsOf(guest, at).at(-1), undefined);

    /** @param {string} text */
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
     * The items handed out, by pointer, so one handed back -- to Compare, to
     * SHGetIDListFromObject -- is known for what it is.
     *
     * @type {Map<number, import('../oleaut32/objects.js').ComAdapter>}
     */
    const handedOut = new Map();

    /** @param {number} pointer @returns {ItemState | null} */
    const itemAt = pointer=>{
        const object = handedOut.get(wholeAddress(pointer));
        return object && !object.destroyed ? object.state : null;
    };

    /**
     * An item for a list, as the interface asked for, into `out`.
     *
     * @param {Uint8Array} list @param {string | null} iid @param {number} out
     */
    const handOut = (list, iid, out)=>{
        answerPtr(out, 0);
        if (iid === null || !INTERFACES[iid])
        {
            return E_NOINTERFACE;
        }
        const object = createAdapter(/** @type {ItemState} */ ({ list }), INTERFACES);
        const pointer = host.publish(object, iid === IID_IUNKNOWN ? IID_ISHELLITEM : iid);
        if (!pointer)
        {
            return E_OUTOFMEMORY;
        }
        handedOut.set(pointer, object);
        answerPtr(out, pointer);
        return S_OK;
    };

    /** @param {number} riid */
    const iidAt = riid=>(riid === 0 ? null : guest.guid(riid));

    /**
     * The name a SIGDN asks for: for parsing, the item's path (or, in its
     * folder, its own name); otherwise what a browser shows; as a URL, the
     * file: URL of its path. Null for a name the item has not.
     *
     * @param {Uint8Array} list @param {number} sigdn
     * @returns {string | null}
     */
    const nameOf = (list, sigdn)=>{
        const text = textOf(list);
        // An item outlives its file, and may name one still to be made: a path is its own name.
        const item = text === undefined ? null : namespace.describe(text)
            ?? (/^[A-Za-z]:\\/.test(text) ? { text, name: text.slice(text.lastIndexOf('\\') + 1) }
                : null);
        if (text !== undefined && !item)
        {
            return null;
        }
        const path = item && !item.text.startsWith('::') ? item.text : null;
        if (sigdn === SIGDN_FILESYSPATH || sigdn === SIGDN_URL)
        {
            if (path === null)
            {
                return null;
            }
            return sigdn === SIGDN_URL ? `file:///${path.replace(/\\/g, '/')}` : path;
        }
        if ((sigdn & SHGDN_FORPARSING) !== 0 && (sigdn & SHGDN_INFOLDER) === 0)
        {
            return item ? item.text : DESKTOP_NAME;
        }
        return item ? item.name : DESKTOP_NAME;
    };

    /**
     * The list of the folder an item is in: its list less its last item, or
     * for a list of one, the folder that item's text is in. Null for the
     * desktop, which is in nothing.
     *
     * @param {Uint8Array} list
     * @returns {Uint8Array | null}
     */
    const parentList = list=>{
        const texts = withList(list, at=>itemsOf(guest, at), /** @type {string[]} */ ([]));
        if (texts.length === 0)
        {
            return null;
        }
        if (texts.length > 1)
        {
            let end = 0;
            for (let n = 0; n < texts.length - 1; n++)
            {
                end += list[end] | list[end + 1] << 8;
            }
            const parent = new Uint8Array(end + 2);
            parent.set(list.subarray(0, end));
            return parent;
        }
        const folder = parentOf(texts[0]);
        return folder === undefined ? null : folder === null ? DESKTOP : listBytes(folder);
    };

    /** @type {import('../../bridge/com-seam.js').ComMethodDescription[]} */
    const itemMethods = [
        ...IUNKNOWN_METHODS,
        /**
         * BHID_SFObject binds a folder as its IShellFolder; no other handler
         * is had here: MK_E_NOOBJECT.
         */
        { sig: 'HRESULT BindToHandler(IBindCtx *pbc, REFGUID bhid, REFIID riid, void **ppv)',
            name: 'BindToHandler', invoke: (object, [, bhid, riid, out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                answerPtr(out, 0);
                if (iidAt(bhid) !== BHID_SFOBJECT)
                {
                    return MK_E_NOOBJECT;
                }
                return withList(object.state.list, at=>namespace.bind(at, riid, out),
                    E_OUTOFMEMORY);
            } },
        /** The desktop has none. */
        { sig: 'HRESULT GetParent(IShellItem **ppsi)',
            name: 'GetParent', invoke: (object, [out])=>{
                answerPtr(out, 0);
                const parent = parentList(object.state.list);
                return parent === null ? E_FAIL : handOut(parent, IID_ISHELLITEM, out);
            } },
        /** In task memory. */
        { sig: 'HRESULT GetDisplayName(SIGDN sigdnName, LPWSTR *ppszName)',
            name: 'GetDisplayName', invoke: async(object, [sigdn, out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                answerPtr(out, 0);
                const name = nameOf(object.state.list, sigdn >>> 0);
                if (name === null)
                {
                    return E_INVALIDARG;
                }
                const at = await taskString(name);
                answerPtr(out, at);
                return at ? S_OK : E_OUTOFMEMORY;
            } },
        /**
         * The item's attributes within the mask; S_FALSE when not every one
         * asked for is set.
         */
        { sig: 'HRESULT GetAttributes(SFGAOF sfgaoMask, SFGAOF *psfgaoAttribs)',
            name: 'GetAttributes', invoke: (object, [mask, out])=>{
                const text = textOf(object.state.list);
                const item = text === undefined ? null : namespace.describe(text);
                if (text !== undefined && !item)
                {
                    answerOut(out, 0);
                    return E_FAIL;
                }
                const attributes = ((item?.attributes ?? 0) & mask) >>> 0;
                answerOut(out, attributes);
                return attributes === (mask >>> 0) ? S_OK : S_FALSE;
            } },
        /**
         * By what the two name, without regard to case: S_OK and 0 for the
         * same item, S_FALSE and the order otherwise.
         */
        { sig: 'HRESULT Compare(IShellItem *psi, SICHINTF hint, int *piOrder)',
            name: 'Compare', invoke: (object, [other, , out])=>{
                const theirs = itemAt(other);
                if (!theirs || out === 0)
                {
                    return E_INVALIDARG;
                }
                const rank = (/** @type {Uint8Array} */ list)=>(textOf(list) ?? '').toLowerCase();
                const [a, b] = [rank(object.state.list), rank(theirs.list)];
                const order = a < b ? -1 : a > b ? 1 : 0;
                answerOut(out, order);
                return order === 0 ? S_OK : S_FALSE;
            } },
    ];

    /** @type {import('../../bridge/com-seam.js').ComMethodDescription[]} */
    const persistMethods = [
        ...IUNKNOWN_METHODS,
        { sig: 'HRESULT GetClassID(CLSID *pClassID)',
            name: 'GetClassID', invoke: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setGuid(out, CLSID_SHELLITEM);
                return S_OK;
            } },
        /** The item becomes the list's. */
        { sig: 'HRESULT SetIDList(PCIDLIST_ABSOLUTE pidl)',
            name: 'SetIDList', invoke: (object, [pidl])=>{
                const list = pidl === 0 ? null : listAt(pidl);
                if (list === null)
                {
                    return E_INVALIDARG;
                }
                object.state.list = list;
                return S_OK;
            } },
        /** A copy, the caller's to ILFree. */
        { sig: 'HRESULT GetIDList(PIDLIST_ABSOLUTE *ppidl)',
            name: 'GetIDList', invoke: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                const at = placed(object.state.list);
                answerPtr(out, at);
                return at ? S_OK : E_OUTOFMEMORY;
            } },
    ];

    /** @type {import('../../bridge/com-seam.js').ComMethodDescription[]} */
    const imageMethods = [
        ...IUNKNOWN_METHODS,
        /**
         * The size travels by value, two words. There is no picture of any
         * item to scale: E_NOTIMPL and no bitmap.
         */
        { sig: 'HRESULT GetImage(SIZE size, SIIGBF flags, HBITMAP *phbm)',
            name: 'GetImage', invoke: (object, [, , , out])=>{
                answerOut(out, 0);
                return E_NOTIMPL;
            } },
    ];

    /** @type {Record<string, any[]>} */
    const INTERFACES = {
        [IID_ISHELLITEM]: itemMethods,
        [IID_IUNKNOWN]: itemMethods,
        [IID_IPERSIST]: persistMethods,
        [IID_IPERSISTIDLIST]: persistMethods,
        [IID_ISHELLITEMIMAGEFACTORY]: imageMethods,
    };

    /** @param {string} path @returns {number} an IShellItem, or 0 */
    const itemOfPath = path=>{
        const object = createAdapter(/** @type {ItemState} */ ({ list: listBytes(path) }),
            INTERFACES);
        const pointer = host.publish(object, IID_ISHELLITEM);
        if (pointer)
        {
            handedOut.set(pointer, object);
        }
        return pointer;
    };

    /**
     * The next items of an enumeration into `out`, and how many.
     *
     * @param {{ paths: string[], at: number }} state @param {number} count @param {number} out
     * @param {number} fetched
     */
    const nextItems = (state, count, out, fetched)=>{
        const taken = state.paths.slice(state.at, state.at + (count >>> 0));
        taken.forEach((path, index)=>guest.setPtr(out + index * guest.pointerSize,
            itemOfPath(path)));
        state.at += taken.length;
        answerOut(fetched, taken.length);
        return taken.length === (count >>> 0) ? S_OK : S_FALSE;
    };

    /** @param {string[]} paths @param {number} at @returns {number} an IEnumShellItems, or 0 */
    const enumerationOf = (paths, at)=>host.publish(createAdapter({ paths, at },
        { [IID_IUNKNOWN]: enumMethods, [IID_IENUMSHELLITEMS]: enumMethods }), IID_IENUMSHELLITEMS);

    /** @type {import('../../bridge/com-seam.js').ComMethodDescription[]} */
    const enumMethods = [
        ...IUNKNOWN_METHODS,
        { sig: 'HRESULT Next(ULONG celt, IShellItem **rgelt, ULONG *pceltFetched)', name: 'Next',
            invoke: (object, [count, out, fetched])=>(wholeAddress(out) === 0 ? E_INVALIDARG
                : nextItems(object.state, count, wholeAddress(out), fetched)) },
        { sig: 'HRESULT Skip(ULONG celt)', name: 'Skip', invoke: (object, [count])=>{
            const { state } = object;
            const wanted = state.at + (count >>> 0);
            state.at = Math.min(wanted, state.paths.length);
            return state.at === wanted ? S_OK : S_FALSE;
        } },
        { sig: 'HRESULT Reset(void)', name: 'Reset', invoke: object=>{
            object.state.at = 0;
            return S_OK;
        } },
        { sig: 'HRESULT Clone(IEnumShellItems **ppenum)', name: 'Clone', invoke: (object, [out])=>
            pointerOut(out, enumerationOf(object.state.paths, object.state.at)) },
    ];

    /** Answers a new object's pointer. @param {number} out @param {number} pointer */
    const pointerOut = (out, pointer)=>{
        if (wholeAddress(out) === 0)
        {
            return E_INVALIDARG;
        }
        guest.setPtr(wholeAddress(out), pointer);
        return pointer === 0 ? E_OUTOFMEMORY : S_OK;
    };

    /** @param {string} sig @param {string} name */
    const notHeld = (sig, name)=>({ sig, name, invoke: (/** @type {any} */ _object,
        /** @type {number[]} */ args)=>
    {
        pointerOut(args[args.length - 1], 0);
        return E_NOTIMPL;
    } });

    /** @type {import('../../bridge/com-seam.js').ComMethodDescription[]} */
    const arrayMethods = [
        ...IUNKNOWN_METHODS,
        notHeld('HRESULT BindToHandler(IBindCtx *pbc, REFGUID bhid, REFIID riid, void **ppvOut)',
            'BindToHandler'),
        notHeld('HRESULT GetPropertyStore(GETPROPERTYSTOREFLAGS flags, REFIID riid, void **ppv)',
            'GetPropertyStore'),
        notHeld('HRESULT GetPropertyDescriptionList(REFPROPERTYKEY keyType, REFIID riid, '
            + 'void **ppv)', 'GetPropertyDescriptionList'),
        /** What all the items have, or any with SIATTRIBFLAGS_OR. */
        { sig: 'HRESULT GetAttributes(SIATTRIBFLAGS AttribFlags, SFGAOF sfgaoMask, '
            + 'SFGAOF *psfgaoAttribs)', name: 'GetAttributes', invoke: (object, [how, mask, out])=>{
            const each = object.state.paths.map((/** @type {string} */ path)=>
                namespace.describe(path)?.attributes ?? 0);
            const found = (each.reduce((/** @type {number} */ all, /** @type {number} */ one)=>
                ((how & 0xf) === 2 ? all | one : all & one), (how & 0xf) === 2 ? 0 : -1)
                & mask) >>> 0;
            answerOut(out, found);
            return found === (mask >>> 0) ? S_OK : S_FALSE;
        } },
        { sig: 'HRESULT GetCount(DWORD *pdwNumItems)', name: 'GetCount', invoke: (object, [out])=>{
            answerOut(out, object.state.paths.length);
            return wholeAddress(out) === 0 ? E_INVALIDARG : S_OK;
        } },
        { sig: 'HRESULT GetItemAt(DWORD dwIndex, IShellItem **ppsi)', name: 'GetItemAt',
            invoke: (object, [index, out])=>{
                const path = object.state.paths[index >>> 0];
                return path === undefined ? E_INVALIDARG : pointerOut(out, itemOfPath(path));
            } },
        { sig: 'HRESULT EnumItems(IEnumShellItems **ppenumShellItems)', name: 'EnumItems',
            invoke: (object, [out])=>pointerOut(out, enumerationOf(object.state.paths, 0)) },
    ];

    /**
     * The list a parsing name finds: a full path the namespace has, or one of
     * its `::` names. A relative name is no parsing name.
     *
     * @param {string} name
     * @returns {Uint8Array | null}
     */
    const parsed = name=>{
        if (!/^([A-Za-z]:\\|\\\\|::)/.test(name))
        {
            return null;
        }
        const found = namespace.parse(name);
        return found ? listBytes(found.text) : null;
    };

    return {
        [ITEMS_OF_PATHS]: { item: itemOfPath,
            array: (/** @type {string[]} */ paths)=>host.publish(createAdapter({ paths },
                { [IID_IUNKNOWN]: arrayMethods, [IID_ISHELLITEMARRAY]: arrayMethods }),
            IID_ISHELLITEMARRAY) },

        /**
         * The child's list under its parent: the parent's list when one is
         * given, else the folder's own, else the child's list is absolute.
         */
        SHCreateShellItem: {
            sig: 'HRESULT SHCreateShellItem(PCIDLIST_ABSOLUTE pidlParent, '
                + 'IShellFolder *psfParent, PCUITEMID_CHILD pidl, IShellItem **ppsi)',
            /** @param {number[]} args */
            handler: ([parent, folder, child, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                answerPtr(out, 0);
                const own = wholeAddress(child) === 0 ? null : listAt(child);
                if (own === null)
                {
                    return E_INVALIDARG;
                }
                if (wholeAddress(parent) !== 0)
                {
                    const above = listAt(parent);
                    return above === null ? E_INVALIDARG
                        : handOut(joined(above, own), IID_ISHELLITEM, out);
                }
                if (wholeAddress(folder) !== 0)
                {
                    const text = namespace.folderAt(folder);
                    if (text === undefined)
                    {
                        return E_INVALIDARG;
                    }
                    return handOut(joined(text === null ? DESKTOP : listBytes(text), own),
                        IID_ISHELLITEM, out);
                }
                return handOut(own, IID_ISHELLITEM, out);
            },
        },

        SHCreateItemFromIDList: {
            sig: 'HRESULT SHCreateItemFromIDList(PCIDLIST_ABSOLUTE pidl, REFIID riid, void **ppv)',
            /** @param {number[]} args */
            handler: ([pidl, riid, out])=>{
                answerPtr(out, 0);
                const list = wholeAddress(pidl) === 0 ? null : listAt(pidl);
                return list === null || wholeAddress(out) === 0 ? E_INVALIDARG
                    : handOut(list, iidAt(riid), out);
            },
        },

        /**
         * A full path the volume has, or a `::` name; anything else is not
         * found (Wine's test_SHCreateShellItem).
         */
        SHCreateItemFromParsingName: {
            sig: 'HRESULT SHCreateItemFromParsingName(PCWSTR pszPath, IBindCtx *pbc, '
                + 'REFIID riid, void **ppv)',
            /** @param {number[]} args */
            handler: ([name, , riid, out])=>{
                answerPtr(out, 0);
                const text = wholeAddress(name) === 0 ? null
                    : guest.wstr(name, 0x8000) ?? null;
                if (text === null || wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                const list = parsed(text);
                return list === null ? E_FILE_NOT_FOUND : handOut(list, iidAt(riid), out);
            },
        },

        /**
         * The item a name is in the parent's folder: the parent must be a
         * folder on the volume, and the name there.
         */
        SHCreateItemFromRelativeName: {
            sig: 'HRESULT SHCreateItemFromRelativeName(IShellItem *psiParent, PCWSTR pszName, '
                + 'IBindCtx *pbc, REFIID riid, void **ppv)',
            /** @param {number[]} args */
            handler: ([parent, name, , riid, out])=>{
                answerPtr(out, 0);
                const above = itemAt(parent);
                const text = wholeAddress(name) === 0 ? null
                    : guest.wstr(name, 0x8000) ?? null;
                if (!above || text === null || wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                const folder = nameOf(above.list, SIGDN_FILESYSPATH);
                const list = folder === null ? null
                    : parsed(`${folder.replace(/\\$/, '')}\\${text}`);
                return list === null ? E_FILE_NOT_FOUND : handOut(list, iidAt(riid), out);
            },
        },

        /**
         * The list of an item or a folder this shell handed out; another
         * object's is not known here: E_NOINTERFACE.
         */
        SHGetIDListFromObject: {
            sig: 'HRESULT SHGetIDListFromObject(IUnknown *punk, PIDLIST_ABSOLUTE *ppidl)',
            /** @param {number[]} args */
            handler: ([object, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                answerPtr(out, 0);
                if (wholeAddress(object) === 0)
                {
                    return E_NOINTERFACE;
                }
                const item = itemAt(object);
                const folder = item ? undefined : namespace.folderAt(object);
                const list = item ? item.list
                    : folder === undefined ? null : folder === null ? DESKTOP : listBytes(folder);
                if (list === null)
                {
                    return E_NOINTERFACE;
                }
                const at = placed(list);
                answerPtr(out, at);
                return at ? S_OK : E_OUTOFMEMORY;
            },
        },

        SHGetItemFromObject: {
            sig: 'HRESULT SHGetItemFromObject(IUnknown *punk, REFIID riid, void **ppv)',
            /** @param {number[]} args */
            handler: ([object, riid, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                answerPtr(out, 0);
                const item = itemAt(object);
                const folder = item ? undefined : namespace.folderAt(object);
                const list = item ? item.list
                    : folder === undefined ? null : folder === null ? DESKTOP : listBytes(folder);
                return list === null ? E_NOINTERFACE : handOut(list, iidAt(riid), out);
            },
        },
    };
}
